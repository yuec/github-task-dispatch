import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_HANDSHAKE_WAIT_TIMEOUT_MS,
  MAX_HANDSHAKE_WAIT_TIMEOUT_MS,
  cancelAllActiveHandshakeWaits,
  createHandshakeWaitCoordinator,
  resolveHandshakeWaitTimeoutMs,
} from '../src/server/actions/handshake-wait.mjs';
import { registerRoleActions } from '../src/server/actions/role.mjs';
import { createDefaultConfig, saveConfig, upsertRepo, upsertSubscription } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import {
  HANDSHAKE_EVENT_NAME,
  HANDSHAKE_SIGNAL_FILENAME,
  emitHandshakeSignal,
  getHandshakeWatcherStats,
  handshakeEmitter,
  watchHandshakeSignals,
} from '../src/shared/handshake-events.mjs';
import { opBindConversation, opIdentifyWindow } from '../src/shared/operations/session.mjs';
import {
  buildIsolatedEnv,
  createMockHostAdapter,
  installHostEnvIsolationHooks,
} from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempHandshakeEnv(prefix = 'gtd-handshake-lp-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const db = new DispatchDb(dbPath);
  let cfg = createDefaultConfig();
  cfg = upsertRepo(cfg, {
    repo: 'acme/demo',
    alias: 'demo',
    localPath: '/tmp/acme-demo',
    enabled: true,
  }).config;
  const subRes = upsertSubscription(cfg, {
    id: 'sub:acme__demo:control',
    repo: 'acme/demo',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    routeMode: 'per-role',
    conversationId: '',
    model: 'inherit',
    enabled: true,
  });
  cfg = subRes.config;
  saveConfig(cfg, cfgPath);

  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;

  return {
    dir,
    dbPath,
    cfgPath,
    db,
    subId: subRes.subscription.id,
    cleanup() {
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
      try {
        db.close();
      } catch (err) {
        assert.ok(err);
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeMockStateRuntime() {
  return {
    extractCallConversationId: (extra, argConvId = '') =>
      String(argConvId || extra?._meta?.conversationId || '').trim(),
    resolveConversationTitles: async () => ({}),
    buildStateForCall: async (_db, cfg, _extra, overrides = {}) => ({
      config: cfg,
      currentConversationId: overrides.currentConversationId || '',
      identifiedSession: overrides.identifiedSession || null,
      lastBindEvent: _db.getKv('last_bind_event', null),
      conversationTitles: overrides.conversationTitles || {},
    }),
  };
}

function startMcpStdioClient({ dataDir, extraEnv = {} }) {
  const proc = spawn(process.execPath, [path.join(PROJECT_ROOT, 'src/server/mcp-server.mjs')], {
    cwd: PROJECT_ROOT,
    env: buildIsolatedEnv({
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      ...extraEnv,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let stderr = '';
  const pending = new Map();

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    while (true) {
      const idx = buf.indexOf('\n');
      if (idx < 0) break;
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP RPC timeout on ${method}: ${stderr}`));
      }, 15_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  return {
    rpc,
    async init() {
      const res = await rpc(1, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'handshake-test', version: '1.0.0' },
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
      return res;
    },
    async close() {
      if (!proc.killed && proc.exitCode === null) {
        try {
          proc.kill('SIGTERM');
        } catch (err) {
          if (err?.code !== 'ESRCH') throw err;
        }
      }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 1000);
        proc.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    },
  };
}

test('Handshake wait 1: pre-emitted identify/bind events hit SQLite immediately without hanging', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-early-');
  try {
    const coordinator = createHandshakeWaitCoordinator({
      stateRuntime: makeMockStateRuntime(),
      getDb: () => env.db,
      getConfig: () => JSON.parse(fs.readFileSync(env.cfgPath, 'utf8')),
    });

    await opIdentifyWindow(env.db, {
      conversationId: 'conv-early-id',
      nonce: 'pane_early_1',
      configPath: env.cfgPath,
    });
    assert.equal(fs.existsSync(path.join(env.dir, HANDSHAKE_SIGNAL_FILENAME)), true);

    const t0 = Date.now();
    const idRes = await coordinator.waitForHandshake({
      action: 'identify',
      nonce: 'pane_early_1',
      waitTimeoutMs: 20_000,
    });
    const elapsed = Date.now() - t0;
    const idPayload = idRes.structuredContent;
    assert.equal(idPayload.matched, true);
    assert.equal(idPayload.timedOut, false);
    assert.equal(idPayload.conversationId, 'conv-early-id');
    assert.equal(idPayload.state.currentConversationId, 'conv-early-id');
    assert.ok(elapsed < 250, `Pre-recorded identify must resolve immediately, took ${elapsed}ms`);

    const bindStart = Date.now();
    await opBindConversation(env.db, JSON.parse(fs.readFileSync(env.cfgPath, 'utf8')), {
      subscriptionId: env.subId,
      conversationId: 'conv-early-bind',
      windowMode: 'bound',
      hostAdapter: createMockHostAdapter(),
      env: buildIsolatedEnv(),
      configPath: env.cfgPath,
    });
    const bindRes = await coordinator.waitForHandshake({
      action: 'bind',
      subscriptionId: env.subId,
      prevConvId: '',
      startedAt: bindStart,
      waitTimeoutMs: 20_000,
    });
    const bindPayload = bindRes.structuredContent;
    assert.equal(bindPayload.matched, true);
    assert.equal(bindPayload.timedOut, false);
    assert.equal(bindPayload.conversationId, 'conv-early-bind');
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
  } finally {
    env.cleanup();
  }
});

test('Handshake wait 2: in-process EventEmitter wakes identify and bind waits in milliseconds', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-emitter-');
  try {
    const coordinator = createHandshakeWaitCoordinator({
      stateRuntime: makeMockStateRuntime(),
      getDb: () => env.db,
      getConfig: () => JSON.parse(fs.readFileSync(env.cfgPath, 'utf8')),
      // Disable fs.watch inside this test to prove in-process EventEmitter alone wakes immediately.
      watchSignalsFn: ({ db, onSignal }) =>
        watchHandshakeSignals({ db, onSignal, fsWatchFn: null }),
    });

    const t0 = Date.now();
    const idWaitPromise = coordinator.waitForHandshake({
      action: 'identify',
      nonce: 'pane_inproc_1',
      waitTimeoutMs: 20_000,
    });
    assert.equal(coordinator.hasActiveWait(), true);
    assert.equal(handshakeEmitter.listenerCount(HANDSHAKE_EVENT_NAME), 1);

    setTimeout(() => {
      void opIdentifyWindow(env.db, {
        conversationId: 'conv-inproc-id',
        nonce: 'pane_inproc_1',
        configPath: env.cfgPath,
      });
    }, 20);

    const idRes = await idWaitPromise;
    const idElapsed = Date.now() - t0;
    assert.equal(idRes.structuredContent.matched, true);
    assert.equal(idRes.structuredContent.conversationId, 'conv-inproc-id');
    assert.ok(idElapsed < 500, `In-process EventEmitter wake took ${idElapsed}ms`);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });

    const bindStart = Date.now();
    const bindWaitPromise = coordinator.waitForHandshake({
      action: 'bind',
      subscriptionId: env.subId,
      prevConvId: '',
      startedAt: bindStart,
      waitTimeoutMs: 20_000,
    });
    setTimeout(() => {
      void opBindConversation(env.db, JSON.parse(fs.readFileSync(env.cfgPath, 'utf8')), {
        subscriptionId: env.subId,
        conversationId: 'conv-inproc-bind',
        windowMode: 'bound',
        hostAdapter: createMockHostAdapter(),
        env: buildIsolatedEnv(),
        configPath: env.cfgPath,
      });
    }, 20);

    const bindRes = await bindWaitPromise;
    assert.equal(bindRes.structuredContent.matched, true);
    assert.equal(bindRes.structuredContent.conversationId, 'conv-inproc-bind');
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
  } finally {
    env.cleanup();
  }
});

test('Handshake wait 3: cross-process atomic .handshake.seq update wakes stdio MCP ui_wait_handshake', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-xproc-');
  const client = startMcpStdioClient({ dataDir: env.dir });
  try {
    await client.init();

    // Verify strict 5 MCP tools and <= 30 char names
    const listRes = await client.rpc(2, 'tools/list', {});
    const toolNames = (listRes.result?.tools || []).map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'open_task_dispatch',
      'ui_action',
      'ui_channel_action',
      'ui_get_state',
      'window_handshake',
    ]);
    for (const name of toolNames) {
      assert.ok(name.length <= 30, `MCP tool name too long: ${name}`);
    }

    const t0 = Date.now();
    const waitPromise = client.rpc(3, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_wait_handshake',
        params: {
          action: 'identify',
          nonce: 'pane_cross_proc_1',
          waitTimeoutMs: 20_000,
        },
      },
    });

    // Give MCP server a brief moment to enter ui_wait_handshake and arm fs.watch on dataDir
    await new Promise((r) => setTimeout(r, 120));

    // Execute CLI identify in a separate child process so only .handshake.seq triggers wake-up
    const cliCode = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          path.join(PROJECT_ROOT, 'bin/dispatch.mjs'),
          'window',
          'identify',
          '--conversation',
          'conv-cross-proc-1',
          '--nonce',
          'pane_cross_proc_1',
        ],
        {
          cwd: PROJECT_ROOT,
          env: buildIsolatedEnv({
            GITHUB_TASK_DISPATCH_DATA_DIR: env.dir,
          }),
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      let stderr = '';
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code !== 0) reject(new Error(`CLI exited with ${code}: ${stderr}`));
        else resolve(code);
      });
    });
    assert.equal(cliCode, 0);

    const waitRes = await waitPromise;
    const elapsed = Date.now() - t0;
    const payload = waitRes.result?.structuredContent;
    assert.equal(payload?.matched, true);
    assert.equal(payload?.timedOut, false);
    assert.equal(payload?.conversationId, 'conv-cross-proc-1');
    assert.equal(payload?.state?.currentConversationId, 'conv-cross-proc-1');
    assert.ok(elapsed < 5000, `Cross-process .handshake.seq wake took ${elapsed}ms`);
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('Handshake wait 4: waitTimeoutMs expiry re-checks SQLite to converge even if fs.watch drops events, and clamps max timeout', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-timeout-');
  try {
    assert.equal(resolveHandshakeWaitTimeoutMs(undefined), DEFAULT_HANDSHAKE_WAIT_TIMEOUT_MS);
    assert.equal(resolveHandshakeWaitTimeoutMs(999_999), MAX_HANDSHAKE_WAIT_TIMEOUT_MS);
    assert.equal(resolveHandshakeWaitTimeoutMs(-5), 0);

    const coordinator = createHandshakeWaitCoordinator({
      stateRuntime: makeMockStateRuntime(),
      getDb: () => env.db,
      getConfig: () => JSON.parse(fs.readFileSync(env.cfgPath, 'utf8')),
      // Simulate dropped fs.watch + missed EventEmitter signal
      watchSignalsFn: () => ({ close: () => {}, isClosed: () => true }),
    });

    // 1. Natural timeout with still-missing SQLite record -> { matched: false, timedOut: true, state }
    const missRes = await coordinator.waitForHandshake({
      action: 'identify',
      nonce: 'pane_miss_timeout',
      waitTimeoutMs: 40,
    });
    assert.equal(missRes.structuredContent.matched, false);
    assert.equal(missRes.structuredContent.timedOut, true);
    assert.ok(missRes.structuredContent.state?.config);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });

    // 2. DB updated silently (no signal emitted) before waitTimeoutMs expires -> final re-check converges!
    const waitPromise = coordinator.waitForHandshake({
      action: 'identify',
      nonce: 'pane_silent_db_1',
      waitTimeoutMs: 80,
    });
    setTimeout(() => {
      env.db.setKv(
        'identify_nonces',
        {
          pane_silent_db_1: {
            nonce: 'pane_silent_db_1',
            conversationId: 'conv-silent-db',
            identifiedAt: Date.now(),
          },
        },
        Date.now()
      );
    }, 20);
    const hitRes = await waitPromise;
    assert.equal(hitRes.structuredContent.matched, true);
    assert.equal(hitRes.structuredContent.timedOut, false);
    assert.equal(hitRes.structuredContent.conversationId, 'conv-silent-db');
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
  } finally {
    env.cleanup();
  }
});

test('Handshake wait 5: single-active replacement, AbortSignal, and shutdown leave zero dangling listeners or watchers', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-cleanup-');
  try {
    const coordinator = createHandshakeWaitCoordinator({
      stateRuntime: makeMockStateRuntime(),
      getDb: () => env.db,
      getConfig: () => JSON.parse(fs.readFileSync(env.cfgPath, 'utf8')),
    });

    const wait1 = coordinator.waitForHandshake({
      action: 'identify',
      nonce: 'pane_single_1',
      waitTimeoutMs: 20_000,
    });
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: 1 });

    // Starting wait2 with the same nonce supersedes wait1 cleanly without leaking listeners/watchers
    const ac2 = new AbortController();
    const wait2 = coordinator.waitForHandshake(
      {
        action: 'identify',
        nonce: 'pane_single_1',
        waitTimeoutMs: 20_000,
      },
      { signal: ac2.signal }
    );
    const res1 = await wait1;
    assert.equal(res1.structuredContent.matched, false);
    assert.equal(res1.structuredContent.cancelled, true);
    assert.equal(res1.structuredContent.reason, 'superseded');
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: 1 });

    // Abort wait2 -> drops to 0 listeners and 0 watchers immediately
    ac2.abort();
    const res2 = await wait2;
    assert.equal(res2.structuredContent.matched, false);
    assert.equal(res2.structuredContent.cancelled, true);
    assert.equal(res2.structuredContent.reason, 'aborted');
    assert.equal(coordinator.hasActiveWait(), false);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });

    // Global server shutdown cleanup cancels all active waits across buckets cleanly
    const wait3 = coordinator.waitForHandshake({
      action: 'bind',
      subscriptionId: env.subId,
      waitTimeoutMs: 20_000,
    });
    const wait4 = coordinator.waitForHandshake({
      action: 'identify',
      nonce: 'pane_shutdown_2',
      waitTimeoutMs: 20_000,
    });
    assert.equal(coordinator.getActiveWaitCount(), 2);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 2, watchers: 2 });
    cancelAllActiveHandshakeWaits('shutdown');
    const [res3, res4] = await Promise.all([wait3, wait4]);
    assert.equal(res3.structuredContent.cancelled, true);
    assert.equal(res3.structuredContent.reason, 'shutdown');
    assert.equal(res4.structuredContent.cancelled, true);
    assert.equal(res4.structuredContent.reason, 'shutdown');
    assert.equal(coordinator.getActiveWaitCount(), 0);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });

    // Direct signal module sanity: emitHandshakeSignal works even for :memory: DB without throwing
    const memDb = new DispatchDb(':memory:');
    try {
      const memSig = emitHandshakeSignal({ db: memDb, kind: 'identify', conversationId: 'conv-mem' });
      assert.equal(memSig.emitted, true);
    } finally {
      memDb.close();
    }
  } finally {
    env.cleanup();
  }
});

test('Handshake wait 6: checkMatchSync errors in onSignal, postSubscribeMatch, and setTimeout converge cleanly with zero handle leaks', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-error-');
  try {
    // 6a. Error during onSignal (triggered synchronously by emitHandshakeSignal) must not throw into emitter and must clean up handles
    let failConfig = false;
    const coordinator1 = createHandshakeWaitCoordinator({
      stateRuntime: makeMockStateRuntime(),
      getDb: () => env.db,
      getConfig: () => {
        if (failConfig) throw new Error('corrupt config during signal');
        return JSON.parse(fs.readFileSync(env.cfgPath, 'utf8'));
      },
    });
    const waitOnSignal = coordinator1.waitForHandshake({
      action: 'bind',
      subscriptionId: env.subId,
      waitTimeoutMs: 20_000,
    });
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: 1 });
    failConfig = true;
    assert.doesNotThrow(() => {
      emitHandshakeSignal({ db: env.db, kind: 'bind', subscriptionId: env.subId });
    });
    const resSignalErr = await waitOnSignal;
    assert.equal(resSignalErr.structuredContent.matched, false);
    assert.equal(resSignalErr.structuredContent.cancelled, true);
    assert.equal(resSignalErr.structuredContent.reason, 'error');
    assert.match(resSignalErr.structuredContent.error, /corrupt config during signal/);
    assert.equal(coordinator1.hasActiveWait(), false);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });

    // 6b. Error during postSubscribeMatch (2nd checkMatchSync right after watchSignalsFn) must clean up watcher & abort listener
    let configCalls = 0;
    const ac = new AbortController();
    const coordinator2 = createHandshakeWaitCoordinator({
      stateRuntime: makeMockStateRuntime(),
      getDb: () => env.db,
      getConfig: () => {
        configCalls += 1;
        if (configCalls === 2) throw new Error('SQLITE_BUSY post-subscribe');
        return JSON.parse(fs.readFileSync(env.cfgPath, 'utf8'));
      },
    });
    const resPostErr = await coordinator2.waitForHandshake(
      {
        action: 'bind',
        subscriptionId: env.subId,
        waitTimeoutMs: 20_000,
      },
      { signal: ac.signal }
    );
    assert.equal(resPostErr.structuredContent.matched, false);
    assert.equal(resPostErr.structuredContent.cancelled, true);
    assert.equal(resPostErr.structuredContent.reason, 'error');
    assert.match(resPostErr.structuredContent.error, /SQLITE_BUSY post-subscribe/);
    assert.equal(coordinator2.hasActiveWait(), false);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });

    // 6c. Error during setTimeout final re-check must settle cleanly without crashing process
    let timeoutCalls = 0;
    const coordinator3 = createHandshakeWaitCoordinator({
      stateRuntime: makeMockStateRuntime(),
      getDb: () => env.db,
      getConfig: () => {
        timeoutCalls += 1;
        if (timeoutCalls >= 3) throw new Error('timeout recheck IO error');
        return JSON.parse(fs.readFileSync(env.cfgPath, 'utf8'));
      },
    });
    const resTimeoutErr = await coordinator3.waitForHandshake({
      action: 'bind',
      subscriptionId: env.subId,
      waitTimeoutMs: 30,
    });
    assert.equal(resTimeoutErr.structuredContent.matched, false);
    assert.equal(resTimeoutErr.structuredContent.cancelled, true);
    assert.equal(resTimeoutErr.structuredContent.reason, 'error');
    assert.match(resTimeoutErr.structuredContent.error, /timeout recheck IO error/);
    assert.equal(coordinator3.hasActiveWait(), false);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
  } finally {
    env.cleanup();
  }
});

test('Handshake wait 7: ui_bind_conversation in role actions writes last_bind_event and wakes ui_wait_handshake', async () => {
  closeSharedDb();
  const env = makeTempHandshakeEnv('gtd-hs-role-bind-');
  try {
    const actions = new Map();
    const registerUiAction = (name, _meta, handler) => {
      actions.set(name, handler);
    };
    const mockRuntime = {
      ...makeMockStateRuntime(),
      resolveCallConversationIdentity: () => ({ convId: 'conv-caller-ui' }),
      detectWorkspaceContext: async () => ({
        localPath: '/tmp/acme-demo',
        repo: 'acme/demo',
        hasFactoryConfig: false,
        factoryConfigPath: '',
      }),
    };
    registerRoleActions(registerUiAction, {
      hostAdapter: { id: 'claude', resolveProjectId: async () => '' },
      stateRuntime: mockRuntime,
    });

    const waitHandler = actions.get('ui_wait_handshake');
    const bindHandler = actions.get('ui_bind_conversation');
    assert.equal(typeof waitHandler, 'function');
    assert.equal(typeof bindHandler, 'function');

    const startedAt = Date.now();
    const waitPromise = waitHandler(
      {
        action: 'bind',
        subscriptionId: env.subId,
        prevConvId: '',
        startedAt,
        waitTimeoutMs: 20_000,
      },
      {}
    );
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: 1 });

    const bindRes = await bindHandler(
      {
        subscriptionId: env.subId,
        conversationId: 'conv-role-direct-bind',
        windowMode: 'bound',
      },
      {}
    );
    assert.equal(bindRes.structuredContent.boundConversationId, 'conv-role-direct-bind');

    const waitRes = await waitPromise;
    assert.equal(waitRes.structuredContent.matched, true);
    assert.equal(waitRes.structuredContent.timedOut, false);
    assert.equal(waitRes.structuredContent.conversationId, 'conv-role-direct-bind');
    assert.equal(
      waitRes.structuredContent.lastBindEvent?.conversationId,
      'conv-role-direct-bind'
    );
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
  } finally {
    cancelAllActiveHandshakeWaits('test-cleanup');
    closeSharedDb();
    env.cleanup();
  }
});

test('Handshake wait 8: bucketed concurrency isolates different nonces and identify/bind targets while superseding only matching keys', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-buckets-');
  try {
    let cfg = JSON.parse(fs.readFileSync(env.cfgPath, 'utf8'));
    cfg = upsertSubscription(cfg, {
      id: 'sub:acme__demo:worker-pool',
      repo: 'acme/demo',
      name: 'Worker',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'pool',
      poolMembers: [
        { memberId: 'Worker-A', label: 'Worker-A', conversationId: '', windowMode: 'bound', enabled: true },
        { memberId: 'Worker-B', label: 'Worker-B', conversationId: '', windowMode: 'bound', enabled: true },
      ],
      model: 'inherit',
      enabled: true,
    }).config;
    saveConfig(cfg, env.cfgPath);

    const coordinator = createHandshakeWaitCoordinator({
      stateRuntime: makeMockStateRuntime(),
      getDb: () => env.db,
      getConfig: () => JSON.parse(fs.readFileSync(env.cfgPath, 'utf8')),
    });

    // 1. Concurrent identify waits with different nonces must not cancel each other
    const idWaitA = coordinator.waitForHandshake({
      action: 'identify',
      nonce: 'pane_bucket_a',
      waitTimeoutMs: 20_000,
    });
    const idWaitB = coordinator.waitForHandshake({
      action: 'identify',
      nonce: 'pane_bucket_b',
      waitTimeoutMs: 20_000,
    });
    assert.equal(coordinator.getActiveWaitCount(), 2);
    assert.equal(coordinator.hasActiveWait('identify:pane_bucket_a'), true);
    assert.equal(coordinator.hasActiveWait('identify:pane_bucket_b'), true);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 2, watchers: 2 });

    await opIdentifyWindow(env.db, {
      conversationId: 'conv-bucket-b',
      nonce: 'pane_bucket_b',
      configPath: env.cfgPath,
    });
    const idResB = await idWaitB;
    assert.equal(idResB.structuredContent.matched, true);
    assert.equal(idResB.structuredContent.cancelled, false);
    assert.equal(idResB.structuredContent.conversationId, 'conv-bucket-b');
    assert.equal(coordinator.getActiveWaitCount(), 1);
    assert.equal(coordinator.hasActiveWait('identify:pane_bucket_a'), true);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: 1 });

    await opIdentifyWindow(env.db, {
      conversationId: 'conv-bucket-a',
      nonce: 'pane_bucket_a',
      configPath: env.cfgPath,
    });
    const idResA = await idWaitA;
    assert.equal(idResA.structuredContent.matched, true);
    assert.equal(idResA.structuredContent.cancelled, false);
    assert.equal(idResA.structuredContent.conversationId, 'conv-bucket-a');
    assert.equal(coordinator.getActiveWaitCount(), 0);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });

    // 2. Concurrent identify + bind(role) + bind(pool member) coexist; same bind key supersedes only that bucket
    const bindStartedAt = Date.now();
    const mixIdentifyWait = coordinator.waitForHandshake({
      action: 'identify',
      nonce: 'pane_bucket_mix',
      waitTimeoutMs: 20_000,
    });
    const bindRoleWaitOld = coordinator.waitForHandshake({
      action: 'bind',
      subscriptionId: env.subId,
      prevConvId: '',
      startedAt: bindStartedAt,
      waitTimeoutMs: 20_000,
    });
    const bindMemberWait = coordinator.waitForHandshake({
      action: 'bind',
      subscriptionId: 'sub:acme__demo:worker-pool',
      memberId: 'Worker-A',
      prevConvId: '',
      startedAt: bindStartedAt,
      waitTimeoutMs: 20_000,
    });
    assert.equal(coordinator.getActiveWaitCount(), 3);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 3, watchers: 3 });

    // Replace ONLY bind:${env.subId}: with a newer request
    const bindRoleWaitNew = coordinator.waitForHandshake({
      action: 'bind',
      subscriptionId: env.subId,
      prevConvId: '',
      startedAt: bindStartedAt,
      waitTimeoutMs: 20_000,
    });
    const bindRoleOldRes = await bindRoleWaitOld;
    assert.equal(bindRoleOldRes.structuredContent.matched, false);
    assert.equal(bindRoleOldRes.structuredContent.cancelled, true);
    assert.equal(bindRoleOldRes.structuredContent.reason, 'superseded');
    assert.equal(coordinator.getActiveWaitCount(), 3);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 3, watchers: 3 });

    // Remaining identify + bindRoleNew + bindMemberWait all resolve independently
    await opIdentifyWindow(env.db, {
      conversationId: 'conv-mix-id',
      nonce: 'pane_bucket_mix',
      configPath: env.cfgPath,
    });
    const mixIdRes = await mixIdentifyWait;
    assert.equal(mixIdRes.structuredContent.matched, true);
    assert.equal(mixIdRes.structuredContent.conversationId, 'conv-mix-id');

    await opBindConversation(env.db, JSON.parse(fs.readFileSync(env.cfgPath, 'utf8')), {
      subscriptionId: env.subId,
      conversationId: 'conv-role-bucket',
      windowMode: 'bound',
      hostAdapter: createMockHostAdapter(),
      env: buildIsolatedEnv(),
      configPath: env.cfgPath,
    });
    const bindRoleNewRes = await bindRoleWaitNew;
    assert.equal(bindRoleNewRes.structuredContent.matched, true);
    assert.equal(bindRoleNewRes.structuredContent.conversationId, 'conv-role-bucket');

    await opBindConversation(env.db, JSON.parse(fs.readFileSync(env.cfgPath, 'utf8')), {
      subscriptionId: 'sub:acme__demo:worker-pool',
      memberId: 'Worker-A',
      conversationId: 'conv-member-bucket',
      windowMode: 'bound',
      hostAdapter: createMockHostAdapter(),
      env: buildIsolatedEnv(),
      configPath: env.cfgPath,
    });
    const bindMemberRes = await bindMemberWait;
    assert.equal(bindMemberRes.structuredContent.matched, true);
    assert.equal(bindMemberRes.structuredContent.conversationId, 'conv-member-bucket');
    assert.equal(coordinator.getActiveWaitCount(), 0);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
  } finally {
    cancelAllActiveHandshakeWaits('test-cleanup');
    env.cleanup();
  }
});
