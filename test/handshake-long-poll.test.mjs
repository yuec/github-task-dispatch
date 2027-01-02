import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
import * as handshakeEvents from '../src/shared/handshake-events.mjs';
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
  let exited = false;
  let exitInfo = '';
  const pending = new Map();

  const rejectAllPending = (err) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(err);
    }
  };

  proc.once('exit', (code, signal) => {
    exited = true;
    exitInfo = `code=${code ?? 'null'}, signal=${signal ?? 'null'}`;
    if (pending.size > 0) {
      rejectAllPending(new Error(`MCP server exited early (${exitInfo}): ${stderr}`));
    }
  });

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
        const entry = pending.get(msg.id);
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  const rpc = (id, method, params = {}, { timeoutMs = 15_000 } = {}) =>
    new Promise((resolve, reject) => {
      if (exited || proc.exitCode !== null || proc.signalCode !== null) {
        reject(
          new Error(
            `MCP server already exited (${exitInfo || `code=${proc.exitCode ?? 'null'}, signal=${proc.signalCode ?? 'null'}`}): ${stderr}`
          )
        );
        return;
      }
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP RPC timeout on ${method}: ${stderr}`));
      }, timeoutMs);
      pending.set(id, { timer, resolve, reject });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (err) => {
        if (err && pending.has(id)) {
          clearTimeout(timer);
          pending.delete(id);
          reject(err);
        }
      });
    });

  return {
    proc,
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
      if (pending.size > 0) {
        rejectAllPending(new Error('MCP stdio client closed while RPC was pending'));
      }
      if (exited || proc.exitCode !== null || proc.signalCode !== null) {
        return;
      }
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
    const waitPromise = client.rpc(
      3,
      'tools/call',
      {
        name: 'ui_action',
        arguments: {
          action: 'ui_wait_handshake',
          params: {
            action: 'identify',
            nonce: 'pane_cross_proc_1',
            waitTimeoutMs: 20_000,
          },
        },
      },
      { timeoutMs: 25_000 }
    );

    // Best-effort scheduling yield so the server typically enters ui_wait_handshake before the CLI runs;
    // correctness does not rely on this delay (initialMatch and postCheck re-query SQLite), and deterministic
    // polling fallback coverage lives in the dedicated direct-disk-write tests below.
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

// --- Deterministic .handshake.seq polling fallback & client exit-guard tests (#471) ---

function requirePollerCount() {
  assert.equal(
    typeof handshakeEvents.getHandshakePollerCount,
    'function',
    'handshake-events.mjs must export getHandshakePollerCount()'
  );
  return handshakeEvents.getHandshakePollerCount();
}

function createNoopFsWatch() {
  let callback = null;
  let watcher = null;
  const fsWatchFn = (_dir, _opts, cb) => {
    callback = cb;
    watcher = {
      closed: false,
      on() {},
      close() {
        this.closed = true;
      },
    };
    return watcher;
  };
  return {
    fsWatchFn,
    emitFs(eventType, filename) {
      if (typeof callback === 'function') callback(eventType, filename);
    },
    getWatcher: () => watcher,
  };
}

function atomicWriteSeqFile(dir, content) {
  const seqPath = path.join(dir, HANDSHAKE_SIGNAL_FILENAME);
  const tmpPath = path.join(
    dir,
    `${HANDSHAKE_SIGNAL_FILENAME}.manual.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
  );
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, seqPath);
  return seqPath;
}

function overwriteSeqInPlace(seqPath, content) {
  const fd = fs.openSync(seqPath, 'r+');
  try {
    const buf = Buffer.from(content, 'utf8');
    fs.writeSync(fd, buf, 0, buf.length, 0);
    fs.ftruncateSync(fd, buf.length);
  } finally {
    fs.closeSync(fd);
  }
}

async function waitForCondition(predicate, timeoutMs = 1500, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(predicate());
}

function createRecordedPollWatchSignalsFn({ getCoordinator, pollIntervalMs = 20 }) {
  const transitions = [];
  let innerWatcher = null;
  const watchSignalsFn = ({ db, onSignal }) => {
    innerWatcher = watchHandshakeSignals({
      db,
      onSignal: (info) => {
        const coordinator = getCoordinator();
        const closedBefore = innerWatcher ? innerWatcher.isClosed() : null;
        const activeBefore = coordinator.hasActiveWait();
        const pollersBefore = requirePollerCount();
        onSignal(info);
        transitions.push({
          source: info?.source,
          closedBefore,
          closedAfter: innerWatcher ? innerWatcher.isClosed() : null,
          activeBefore,
          activeAfter: coordinator.hasActiveWait(),
          pollersBefore,
          pollersAfter: requirePollerCount(),
        });
      },
      fsWatchFn: createNoopFsWatch().fsWatchFn,
      pollIntervalMs,
    });
    return innerWatcher;
  };
  return {
    watchSignalsFn,
    transitions,
    getWatcher: () => innerWatcher,
  };
}

test('Handshake wait 9: silent no-op fs.watch still wakes watchHandshakeSignals and coordinator via .handshake.seq polling', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-poll-e2e-');
  let handle = null;
  try {
    assert.equal(
      handshakeEvents.DEFAULT_HANDSHAKE_POLL_INTERVAL_MS,
      150,
      'DEFAULT_HANDSHAKE_POLL_INTERVAL_MS must be 150'
    );
    assert.equal(requirePollerCount(), 0);

    const noop = createNoopFsWatch();
    const events = [];
    handle = watchHandshakeSignals({
      dataDir: env.dir,
      fsWatchFn: noop.fsWatchFn,
      pollIntervalMs: 20,
      onSignal: (info) => events.push(info),
    });
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: 1 });
    assert.equal(requirePollerCount(), 1);

    // Bypass emitHandshakeSignal completely and write .handshake.seq directly on disk.
    atomicWriteSeqFile(env.dir, 'manual-seq-1\n');
    const wokeDirect = await waitForCondition(() => events.length >= 1, 1000);
    assert.equal(wokeDirect, true, 'polling fallback must detect direct atomic .handshake.seq write');
    assert.equal(events[0].source, 'poll');
    assert.equal(events[0].dataDir, env.dir);
    assert.equal(events[0].filename, HANDSHAKE_SIGNAL_FILENAME);

    handle.close();
    handle = null;
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
    assert.equal(requirePollerCount(), 0);

    // End-to-end through createHandshakeWaitCoordinator with silent fs.watch.
    let coordinator;
    const pollProbe = createRecordedPollWatchSignalsFn({
      getCoordinator: () => coordinator,
      pollIntervalMs: 20,
    });
    coordinator = createHandshakeWaitCoordinator({
      stateRuntime: makeMockStateRuntime(),
      getDb: () => env.db,
      getConfig: () => JSON.parse(fs.readFileSync(env.cfgPath, 'utf8')),
      watchSignalsFn: pollProbe.watchSignalsFn,
    });
    const waitPromise = coordinator.waitForHandshake({
      action: 'identify',
      nonce: 'pane_poll_e2e_1',
      waitTimeoutMs: 1500,
    });
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: 1 });
    assert.equal(requirePollerCount(), 1);

    env.db.setKv(
      'identify_nonces',
      {
        pane_poll_e2e_1: {
          nonce: 'pane_poll_e2e_1',
          conversationId: 'conv-poll-e2e-1',
          identifiedAt: Date.now(),
        },
      },
      Date.now()
    );
    atomicWriteSeqFile(env.dir, 'manual-seq-2\n');

    const res = await waitPromise;
    assert.equal(res.structuredContent.matched, true);
    assert.equal(res.structuredContent.timedOut, false);
    assert.equal(res.structuredContent.conversationId, 'conv-poll-e2e-1');
    assert.equal(pollProbe.transitions.length, 1, 'wait must settle via poll onSignal callback before timeout');
    assert.deepEqual(pollProbe.transitions[0], {
      source: 'poll',
      closedBefore: false,
      closedAfter: true,
      activeBefore: true,
      activeAfter: false,
      pollersBefore: 1,
      pollersAfter: 0,
    });
    assert.equal(pollProbe.getWatcher()?.isClosed(), true);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
    assert.equal(requirePollerCount(), 0);
  } finally {
    if (handle) handle.close();
    cancelAllActiveHandshakeWaits('test-cleanup');
    env.cleanup();
  }
});

test('Handshake wait 10: polling keeps running after watcher error event or synchronous fsWatchFn throw', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-poll-fserr-');
  let handleA = null;
  let handleB = null;
  try {
    // 10a. watcher.on('error') closes watcher, leaving { listeners: 1, watchers: 0 } while pollTimer stays active.
    const errorHandlers = [];
    const eventsA = [];
    handleA = watchHandshakeSignals({
      dataDir: env.dir,
      pollIntervalMs: 20,
      fsWatchFn: () => ({
        on(evt, fn) {
          if (evt === 'error') errorHandlers.push(fn);
        },
        close() {},
      }),
      onSignal: (info) => eventsA.push(info),
    });
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: 1 });
    assert.equal(requirePollerCount(), 1);
    assert.equal(errorHandlers.length, 1);

    errorHandlers[0](new Error('FSEvents stream dropped'));
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: 0 });
    assert.equal(requirePollerCount(), 1);

    atomicWriteSeqFile(env.dir, 'after-watcher-error\n');
    const wokeA = await waitForCondition(() => eventsA.length >= 1, 1000);
    assert.equal(wokeA, true, 'pollTimer must still wake after watcher error event');
    assert.equal(eventsA[0].source, 'poll');

    handleA.close();
    handleA = null;
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
    assert.equal(requirePollerCount(), 0);

    // 10b. Synchronous fsWatchFn throw still starts pollTimer outside the fs.watch try block.
    const eventsB = [];
    assert.doesNotThrow(() => {
      handleB = watchHandshakeSignals({
        dataDir: env.dir,
        pollIntervalMs: 20,
        fsWatchFn: () => {
          throw new Error('EMFILE simulated watch failure');
        },
        onSignal: (info) => eventsB.push(info),
      });
    });
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: 0 });
    assert.equal(requirePollerCount(), 1);

    atomicWriteSeqFile(env.dir, 'after-watch-throw\n');
    const wokeB = await waitForCondition(() => eventsB.length >= 1, 1000);
    assert.equal(wokeB, true, 'pollTimer must still wake after synchronous fsWatchFn throw');
    assert.equal(eventsB[0].source, 'poll');

    handleB.close();
    handleB = null;
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
    assert.equal(requirePollerCount(), 0);
  } finally {
    if (handleA) handleA.close();
    if (handleB) handleB.close();
    env.cleanup();
  }
});

test('Handshake wait 11: polling signature matrix covers ENOENT, in-place overwrite, same-content rename, unlink reset, and FS event non-suppression', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-poll-sig-');
  let handle = null;
  try {
    const seqPath = path.join(env.dir, HANDSHAKE_SIGNAL_FILENAME);
    const noop = createNoopFsWatch();
    const events = [];
    handle = watchHandshakeSignals({
      dataDir: env.dir,
      fsWatchFn: noop.fsWatchFn,
      pollIntervalMs: 20,
      onSignal: (info) => events.push(info),
    });
    assert.equal(requirePollerCount(), 1);

    // 1. Initial ENOENT -> silent (no trigger)
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(events.length, 0);

    // 2. ENOENT -> write 'aaaa' triggers once
    fs.writeFileSync(seqPath, 'aaaa', { encoding: 'utf8', mode: 0o600 });
    const ino1 = fs.statSync(seqPath, { bigint: true }).ino;
    assert.equal(await waitForCondition(() => events.filter((e) => e.source === 'poll').length === 1, 1000), true);

    // 3. In-place overwrite, same inode & same length, different content ('aaaa' -> 'bbbb') triggers
    overwriteSeqInPlace(seqPath, 'bbbb');
    const ino2 = fs.statSync(seqPath, { bigint: true }).ino;
    assert.equal(ino2, ino1, 'in-place overwrite test must preserve inode');
    assert.equal(await waitForCondition(() => events.filter((e) => e.source === 'poll').length === 2, 1000), true);

    // 4. Atomic renameSync with identical content 'bbbb' but new inode triggers
    atomicWriteSeqFile(env.dir, 'bbbb');
    const ino3 = fs.statSync(seqPath, { bigint: true }).ino;
    assert.notEqual(ino3, ino2, 'atomic rename test must produce a new inode');
    assert.equal(await waitForCondition(() => events.filter((e) => e.source === 'poll').length === 3, 1000), true);

    // 5. unlinkSync must NOT trigger and must reset baseline so recreating 'bbbb' triggers again
    fs.unlinkSync(seqPath);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(events.filter((e) => e.source === 'poll').length, 3, 'unlinkSync must not emit poll signal');

    atomicWriteSeqFile(env.dir, 'bbbb');
    assert.equal(
      await waitForCondition(() => events.filter((e) => e.source === 'poll').length === 4, 1000),
      true,
      'recreating .handshake.seq after unlinkSync must trigger even with identical content'
    );

    // 6. fs.watch callback must NOT update lastSeqSignature or swallow the subsequent poll notification
    atomicWriteSeqFile(env.dir, 'cccc');
    noop.emitFs('rename', HANDSHAKE_SIGNAL_FILENAME);
    assert.equal(events.some((e) => e.source === 'fs'), true);
    assert.equal(
      await waitForCondition(() => events.filter((e) => e.source === 'poll').length === 5, 1000),
      true,
      'fs.watch callback must not suppress polling notification'
    );

    handle.close();
    handle = null;
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
    assert.equal(requirePollerCount(), 0);
  } finally {
    if (handle) handle.close();
    env.cleanup();
  }
});

test('Handshake wait 12: polling is fully disabled for fsWatchFn: null and invalid/non-positive pollIntervalMs values', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-poll-off-');
  const handles = [];
  try {
    const cases = [
      { label: 'fsWatchFn: null with pollIntervalMs: 20', fsWatchFn: null, pollIntervalMs: 20, watchers: 0 },
      { label: 'pollIntervalMs: 0', fsWatchFn: createNoopFsWatch().fsWatchFn, pollIntervalMs: 0, watchers: 1 },
      { label: 'pollIntervalMs: -1', fsWatchFn: createNoopFsWatch().fsWatchFn, pollIntervalMs: -1, watchers: 1 },
      { label: 'pollIntervalMs: null', fsWatchFn: createNoopFsWatch().fsWatchFn, pollIntervalMs: null, watchers: 1 },
      { label: 'pollIntervalMs: false', fsWatchFn: createNoopFsWatch().fsWatchFn, pollIntervalMs: false, watchers: 1 },
      { label: 'pollIntervalMs: NaN', fsWatchFn: createNoopFsWatch().fsWatchFn, pollIntervalMs: Number.NaN, watchers: 1 },
      {
        label: 'pollIntervalMs: Infinity',
        fsWatchFn: createNoopFsWatch().fsWatchFn,
        pollIntervalMs: Number.POSITIVE_INFINITY,
        watchers: 1,
      },
      { label: 'pollIntervalMs: empty string', fsWatchFn: createNoopFsWatch().fsWatchFn, pollIntervalMs: '', watchers: 1 },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const tc = cases[i];
      let readCalls = 0;
      const signals = [];
      const h = watchHandshakeSignals({
        dataDir: env.dir,
        fsWatchFn: tc.fsWatchFn,
        pollIntervalMs: tc.pollIntervalMs,
        readSignalSignatureFn: () => {
          readCalls += 1;
          return { ok: true, sig: `sig-${readCalls}` };
        },
        onSignal: (info) => signals.push(info),
      });
      handles.push(h);

      assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: tc.watchers }, tc.label);
      assert.equal(requirePollerCount(), 0, `${tc.label}: poller count must be 0`);

      atomicWriteSeqFile(env.dir, `disabled-${i}\n`);
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(readCalls, 0, `${tc.label}: must make 0 readSignalSignatureFn calls`);
      assert.equal(signals.length, 0, `${tc.label}: must emit 0 signals`);

      h.close();
      handles.pop();
      assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 }, tc.label);
      assert.equal(requirePollerCount(), 0, tc.label);
    }
  } finally {
    while (handles.length > 0) handles.pop().close();
    env.cleanup();
  }
});

test('Handshake wait 13: non-ENOENT read errors preserve baseline on poll ticks and fall back to null on baseline failure', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-poll-err-');
  let handleA = null;
  let handleB = null;
  try {
    // 13a. Transient EACCES/EIO during poll ticks preserve lastSeqSignature without throwing or spurious triggers.
    const sequenceA = [
      () => ({ ok: true, sig: 'sig-1' }),
      () => {
        throw Object.assign(new Error('EACCES denied'), { code: 'EACCES' });
      },
      () => {
        throw Object.assign(new Error('EIO read error'), { code: 'EIO' });
      },
      () => ({ ok: true, sig: 'sig-1' }),
      () => ({ ok: true, sig: 'sig-2' }),
    ];
    let idxA = 0;
    const eventsA = [];
    handleA = watchHandshakeSignals({
      dataDir: env.dir,
      fsWatchFn: createNoopFsWatch().fsWatchFn,
      pollIntervalMs: 20,
      readSignalSignatureFn: () => {
        const step = sequenceA[Math.min(idxA, sequenceA.length - 1)];
        idxA += 1;
        return step();
      },
      onSignal: (info) => eventsA.push(info),
    });
    assert.equal(requirePollerCount(), 1);
    assert.equal(await waitForCondition(() => idxA >= 5 && eventsA.length >= 1, 1500), true);
    assert.equal(eventsA.length, 1, 'same sig-1 after EACCES/EIO must not spuriously trigger');
    assert.equal(eventsA[0].source, 'poll');
    handleA.close();
    handleA = null;
    assert.equal(requirePollerCount(), 0);

    // 13b. Baseline non-ENOENT error falls back to lastSeqSignature = null and fires on first readable signal.
    const sequenceB = [
      () => {
        throw Object.assign(new Error('EACCES baseline'), { code: 'EACCES' });
      },
      () => ({ ok: true, sig: 'sig-after-baseline-err' }),
    ];
    let idxB = 0;
    const eventsB = [];
    assert.doesNotThrow(() => {
      handleB = watchHandshakeSignals({
        dataDir: env.dir,
        fsWatchFn: createNoopFsWatch().fsWatchFn,
        pollIntervalMs: 20,
        readSignalSignatureFn: () => {
          const step = sequenceB[Math.min(idxB, sequenceB.length - 1)];
          idxB += 1;
          return step();
        },
        onSignal: (info) => eventsB.push(info),
      });
    });
    assert.equal(requirePollerCount(), 1);
    assert.equal(await waitForCondition(() => eventsB.length >= 1, 1000), true);
    assert.equal(eventsB[0].source, 'poll');
    handleB.close();
    handleB = null;
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
    assert.equal(requirePollerCount(), 0);
  } finally {
    if (handleA) handleA.close();
    if (handleB) handleB.close();
    env.cleanup();
  }
});

test('Handshake wait 14: poll-triggered onSignal getConfig() throw settles as reason error with zero handle leaks', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-poll-cfgerr-');
  try {
    let failConfig = false;
    let configThrows = 0;
    let coordinator;
    const pollProbe = createRecordedPollWatchSignalsFn({
      getCoordinator: () => coordinator,
      pollIntervalMs: 20,
    });
    coordinator = createHandshakeWaitCoordinator({
      stateRuntime: makeMockStateRuntime(),
      getDb: () => env.db,
      getConfig: () => {
        if (failConfig) {
          configThrows += 1;
          throw new Error('corrupt config during poll');
        }
        return JSON.parse(fs.readFileSync(env.cfgPath, 'utf8'));
      },
      watchSignalsFn: pollProbe.watchSignalsFn,
    });

    const waitPromise = coordinator.waitForHandshake({
      action: 'bind',
      subscriptionId: env.subId,
      waitTimeoutMs: 1500,
    });
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: 1 });
    assert.equal(requirePollerCount(), 1);

    failConfig = true;
    atomicWriteSeqFile(env.dir, 'trigger-config-error\n');

    const res = await waitPromise;
    assert.equal(res.structuredContent.matched, false);
    assert.equal(res.structuredContent.cancelled, true);
    assert.equal(res.structuredContent.reason, 'error');
    assert.match(res.structuredContent.error, /corrupt config during poll/);
    assert.equal(configThrows, 1, 'getConfig throw must happen once inside poll callback, not timeout recheck');
    assert.equal(pollProbe.transitions.length, 1, 'poll callback must settle coordinator wait before timeout');
    assert.deepEqual(pollProbe.transitions[0], {
      source: 'poll',
      closedBefore: false,
      closedAfter: true,
      activeBefore: true,
      activeAfter: false,
      pollersBefore: 1,
      pollersAfter: 0,
    });
    assert.equal(pollProbe.getWatcher()?.isClosed(), true);
    assert.equal(coordinator.hasActiveWait(), false);
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
    assert.equal(requirePollerCount(), 0);
  } finally {
    cancelAllActiveHandshakeWaits('test-cleanup');
    env.cleanup();
  }
});

test('Handshake wait 15: startMcpStdioClient rejects pending RPC immediately when child process exits early', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-early-exit-');
  const client = startMcpStdioClient({ dataDir: env.dir });
  try {
    await client.init();
    const t0 = Date.now();
    const pendingRpc = client.rpc(
      99,
      'tools/call',
      {
        name: 'ui_action',
        arguments: {
          action: 'ui_wait_handshake',
          params: {
            action: 'identify',
            nonce: 'pane_early_exit_1',
            waitTimeoutMs: 20_000,
          },
        },
      },
      { timeoutMs: 25_000 }
    );
    await new Promise((r) => setTimeout(r, 50));
    client.proc.kill('SIGKILL');
    await assert.rejects(pendingRpc, /exited early/i);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2000, `Pending RPC must reject immediately on early child exit, took ${elapsed}ms`);
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('Handshake wait 16: idempotent close, undefined pollIntervalMs fallback to 150ms, >256-byte and non-regular .handshake.seq handling', async () => {
  const env = makeTempHandshakeEnv('gtd-hs-poll-bounds-');
  let handle = null;
  const origSetInterval = globalThis.setInterval;
  try {
    // 16a. Multiple close() calls are idempotent and prevent further readSignalSignatureFn or onSignal calls.
    let readCalls = 0;
    const signals = [];
    handle = watchHandshakeSignals({
      dataDir: env.dir,
      fsWatchFn: createNoopFsWatch().fsWatchFn,
      pollIntervalMs: 20,
      readSignalSignatureFn: () => {
        readCalls += 1;
        return { ok: true, sig: `sig-${readCalls}` };
      },
      onSignal: (info) => signals.push(info),
    });
    assert.equal(requirePollerCount(), 1);
    handle.close();
    assert.doesNotThrow(() => {
      handle.close();
      handle.close();
    });
    handle = null;
    const callsAfterClose = readCalls;
    const signalsAfterClose = signals.length;
    atomicWriteSeqFile(env.dir, 'after-close\n');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(readCalls, callsAfterClose, 'no readSignalSignatureFn calls after close()');
    assert.equal(signals.length, signalsAfterClose, 'no onSignal calls after close()');
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
    assert.equal(requirePollerCount(), 0);

    // 16b. pollIntervalMs: undefined falls back to DEFAULT_HANDSHAKE_POLL_INTERVAL_MS (150).
    assert.equal(handshakeEvents.DEFAULT_HANDSHAKE_POLL_INTERVAL_MS, 150);
    const capturedDelays = [];
    globalThis.setInterval = (fn, delay, ...args) => {
      capturedDelays.push(delay);
      return origSetInterval(fn, delay, ...args);
    };
    try {
      handle = watchHandshakeSignals({
        dataDir: env.dir,
        fsWatchFn: createNoopFsWatch().fsWatchFn,
        pollIntervalMs: undefined,
        onSignal: () => {},
      });
    } finally {
      globalThis.setInterval = origSetInterval;
    }
    assert.equal(requirePollerCount(), 1);
    assert.deepEqual(capturedDelays, [150], 'undefined pollIntervalMs must schedule 150ms interval');
    handle.close();
    handle = null;
    assert.equal(requirePollerCount(), 0);

    // 16c. >256-byte file still computes a valid stat signature and triggers on change without error.
    const seqPath = atomicWriteSeqFile(env.dir, 'x'.repeat(512));
    const bigEvents = [];
    handle = watchHandshakeSignals({
      dataDir: env.dir,
      fsWatchFn: createNoopFsWatch().fsWatchFn,
      pollIntervalMs: 20,
      onSignal: (info) => bigEvents.push(info),
    });
    assert.equal(requirePollerCount(), 1);
    atomicWriteSeqFile(env.dir, 'y'.repeat(600));
    assert.equal(await waitForCondition(() => bigEvents.length >= 1, 1000), true);
    assert.equal(bigEvents[0].source, 'poll');
    handle.close();
    handle = null;

    // 16d. Non-regular file (directory at .handshake.seq) does not error and detects replacement by regular file.
    fs.unlinkSync(seqPath);
    fs.mkdirSync(seqPath);
    const dirEvents = [];
    assert.doesNotThrow(() => {
      handle = watchHandshakeSignals({
        dataDir: env.dir,
        fsWatchFn: createNoopFsWatch().fsWatchFn,
        pollIntervalMs: 20,
        onSignal: (info) => dirEvents.push(info),
      });
    });
    assert.equal(requirePollerCount(), 1);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(dirEvents.length, 0);
    fs.rmdirSync(seqPath);
    atomicWriteSeqFile(env.dir, 'regular-again\n');
    assert.equal(await waitForCondition(() => dirEvents.length >= 1, 1000), true);
    assert.equal(dirEvents[0].source, 'poll');
    handle.close();
    handle = null;
    assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
    assert.equal(requirePollerCount(), 0);
  } finally {
    globalThis.setInterval = origSetInterval;
    if (handle) handle.close();
    env.cleanup();
  }
});

test(
  'Handshake wait 17: writerless FIFO at .handshake.seq never blocks registration or polling and recovers cleanly in timed child process',
  { skip: process.platform === 'win32' },
  async () => {
    const handshakeEventsUrl = pathToFileURL(
      path.join(PROJECT_ROOT, 'src/shared/handshake-events.mjs')
    ).href;
    const childScript = `
      import assert from 'node:assert/strict';
      import { execFileSync } from 'node:child_process';
      import fs from 'node:fs';
      import os from 'node:os';
      import path from 'node:path';
      import {
        HANDSHAKE_SIGNAL_FILENAME,
        getHandshakePollerCount,
        getHandshakeWatcherStats,
        watchHandshakeSignals,
      } from ${JSON.stringify(handshakeEventsUrl)};

      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-hs-fifo-child-'));
      let readSyncCalls = 0;
      const origReadSync = fs.readSync.bind(fs);
      fs.readSync = (...args) => {
        readSyncCalls += 1;
        return origReadSync(...args);
      };

      const atomicWrite = (dir, content) => {
        const seqPath = path.join(dir, HANDSHAKE_SIGNAL_FILENAME);
        const tmpPath = path.join(dir, HANDSHAKE_SIGNAL_FILENAME + '.tmp.' + Math.random().toString(36).slice(2, 8));
        fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmpPath, seqPath);
        return seqPath;
      };

      const waitUntil = async (pred, timeoutMs = 1000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (pred()) return true;
          await new Promise((r) => setTimeout(r, 10));
        }
        return Boolean(pred());
      };

      try {
        // 17a. Pre-existing writerless FIFO before registration (with default 150ms and 20ms poll intervals).
        const dirA = path.join(root, 'pre-fifo');
        fs.mkdirSync(dirA, { recursive: true });
        const seqA = path.join(dirA, HANDSHAKE_SIGNAL_FILENAME);
        execFileSync('mkfifo', [seqA]);

        const defaultHandle = watchHandshakeSignals({
          dataDir: dirA,
          fsWatchFn: () => null,
          onSignal: () => {},
        });
        assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: 0 });
        assert.equal(getHandshakePollerCount(), 1);
        assert.equal(readSyncCalls, 0);
        defaultHandle.close();
        assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
        assert.equal(getHandshakePollerCount(), 0);

        const eventsA = [];
        const handleA = watchHandshakeSignals({
          dataDir: dirA,
          fsWatchFn: () => null,
          pollIntervalMs: 20,
          onSignal: (info) => eventsA.push(info),
        });
        assert.deepEqual(getHandshakeWatcherStats(), { listeners: 1, watchers: 0 });
        assert.equal(getHandshakePollerCount(), 1);
        await new Promise((r) => setTimeout(r, 70));
        assert.equal(eventsA.length, 0);
        assert.equal(readSyncCalls, 0, 'FIFO baseline and poll ticks must read metadata only');

        atomicWrite(dirA, 'regular-after-pre-fifo\\n');
        assert.equal(await waitUntil(() => eventsA.some((e) => e.source === 'poll')), true);
        assert.ok(readSyncCalls >= 1);
        handleA.close();
        assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
        assert.equal(getHandshakePollerCount(), 0);

        // 17b. Regular file replaced at runtime by writerless FIFO, then restored to regular file, then closed.
        const dirB = path.join(root, 'runtime-fifo');
        fs.mkdirSync(dirB, { recursive: true });
        const seqB = atomicWrite(dirB, 'initial-regular\\n');
        const eventsB = [];
        const handleB = watchHandshakeSignals({
          dataDir: dirB,
          fsWatchFn: () => null,
          pollIntervalMs: 20,
          onSignal: (info) => eventsB.push(info),
        });
        assert.equal(getHandshakePollerCount(), 1);

        const tmpFifo = path.join(dirB, '.handshake.seq.fifo.tmp');
        execFileSync('mkfifo', [tmpFifo]);
        fs.renameSync(tmpFifo, seqB);
        readSyncCalls = 0;

        await new Promise((r) => setTimeout(r, 80));
        assert.equal(readSyncCalls, 0, 'runtime writerless FIFO must never call readSync or block event loop');

        const countBeforeRestore = eventsB.length;
        atomicWrite(dirB, 'restored-regular\\n');
        assert.equal(await waitUntil(() => eventsB.length > countBeforeRestore), true);
        assert.equal(eventsB[eventsB.length - 1].source, 'poll');
        assert.ok(readSyncCalls >= 1);

        handleB.close();
        assert.deepEqual(getHandshakeWatcherStats(), { listeners: 0, watchers: 0 });
        assert.equal(getHandshakePollerCount(), 0);
      } finally {
        fs.readSync = origReadSync;
        fs.rmSync(root, { recursive: true, force: true });
      }
    `;

    const timeoutMs = 2500;
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
        cwd: PROJECT_ROOT,
        env: buildIsolatedEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      child.stdout.on('data', (d) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, timedOut, stdout, stderr });
      });
    });

    assert.equal(
      result.timedOut,
      false,
      `FIFO child test timed out after ${timeoutMs}ms (stdout=${result.stdout}, stderr=${result.stderr})`
    );
    assert.equal(
      result.code,
      0,
      `FIFO child test failed (code=${result.code}, signal=${result.signal}, stderr=${result.stderr})`
    );
  }
);
