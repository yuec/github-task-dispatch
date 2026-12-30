import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { createControlServer } from '../src/control/server.mjs';
import { registerControlActions } from '../src/server/actions/control.mjs';
import { registerSidecarActions } from '../src/server/actions/sidecar.mjs';
import { watchManagedSidecar } from '../src/server/managed-sidecar.mjs';
import { createManagedSidecarLifecycle } from '../src/server/sidecar-lifecycle.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { handleThinClientSelfRevoke } from '../src/server/thin-client-self-revoke.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { loadConfig, saveConfig, withConfigLock } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb, getSharedDb } from '../src/shared/db.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import {
  acquireManagedSidecarLock,
  releaseManagedSidecarLock,
  setSidecarLifecyclePaused,
  setSidecarPaused,
  sidecarLifecyclePaused,
  sidecarPaused,
  stopManagedSidecarWithWait,
} from '../src/shared/hosts/sidecar-launcher.mjs';
import { buildIsolatedEnv, installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';
import {
  DAEMON_SCRIPT_PATH,
  WORKTREE_ROOT,
  isPidAlive,
  makeTmpDir,
  onCleanup,
  registerOwnedSidecar,
  startMcpStdioClient,
} from './helpers/sidecar-cleanup.mjs';

installHostEnvIsolationHooks(test);

const MIDDLE_DOT = '\u00b7';
const TEST_REGISTRY_URL = 'https://registry.example.test';
const TEST_FP = 'c'.repeat(64);
const TEST_UNREACHABLE_URL = 'https://127.0.0.1:1';
const TEST_REPO_SHARED = 'org/shared-repo';
const TEST_SCOPE_SHARED = 'github.com|default|org/shared-repo';
const TEST_SCOPE_MAPPINGS = [
  {
    clusterId: 'cluster-slice3',
    remoteScopeKey: TEST_SCOPE_SHARED,
    localScopeKey: 'github.com|acct-b|org/shared-repo',
  },
];
const TARGET_SOURCE_FILES = [
  'src/server/actions/control.mjs',
  'src/server/actions/sidecar.mjs',
  'src/server/managed-sidecar.mjs',
  'src/server/sidecar-lifecycle.mjs',
  'src/server/thin-client-sidecar-stop.mjs',
  'src/server/thin-client-sidecar-stop-worker.mjs',
  'src/server/mcp-server.mjs',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred, { timeoutMs = 8000, intervalMs = 25, message = 'condition timed out' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await sleep(intervalMs);
  }
  const finalVal = await pred();
  assert.ok(finalVal, message);
  return finalVal;
}

function parseToolPayload(rpcResponse) {
  assert.ok(rpcResponse && typeof rpcResponse === 'object', 'Expected RPC response');
  const result = rpcResponse.result ?? rpcResponse;
  const text = result?.content?.[0]?.text || '';
  let body = result?.structuredContent ?? null;
  if (!body && text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { raw: result, text, body };
}

function countLines(text) {
  return text ? text.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
}

function useDataDir(t, dataDir) {
  closeSharedDb();
  const prev = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  onCleanup(t, () => {
    closeSharedDb();
    if (prev === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prev;
  });
}

function createActionHarness(
  t,
  {
    dataDir,
    hostId = 'codex',
    sidecarWatch = null,
    startManagedSidecar = undefined,
    detachThinClient = undefined,
    listInterfacesFn = undefined,
  }
) {
  useDataDir(t, dataDir);
  const hostAdapter = getHostAdapter(hostId);
  const effectiveWatch = sidecarWatch || {
    health: (_db, _cfg, cur) => cur,
    check: async () => {},
    begin: () => {},
    close: () => {},
  };
  const stateRuntime = createStateRuntime({
    hostAdapter,
    sidecarWatch: effectiveWatch,
    slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
  });
  const handlers = new Map();
  const register = (name, meta, handler) => handlers.set(name, { meta, handler });
  registerControlActions(register, {
    hostAdapter,
    startManagedSidecar,
    stateRuntime,
    detachThinClient,
    listInterfacesFn,
  });
  registerSidecarActions(register, {
    hostAdapter,
    sidecarWatch: effectiveWatch,
    startManagedSidecar,
    stateRuntime,
  });
  const callAction = async (name, params = {}, extraArgs = undefined) => {
    const entry = handlers.get(name);
    assert.ok(entry, `Missing registered action: ${name}`);
    const parsed = z.object(entry.meta.inputSchema || {}).parse(params);
    return parseToolPayload(await entry.handler(parsed, {}, extraArgs));
  };
  return { handlers, callAction, stateRuntime, hostAdapter, sidecarWatch: effectiveWatch };
}

async function expectActionRejected(fn, pattern, label) {
  let resolved = null;
  let threw = null;
  try {
    resolved = await fn();
  } catch (err) {
    threw = err;
  }
  if (threw) {
    if (pattern) assert.match(String(threw?.message || threw), pattern, `${label}: unexpected error`);
    return { threw, resolved: null };
  }
  const rejected = resolved?.raw?.isError === true || resolved?.body?.ok === false;
  assert.equal(rejected, true, `${label}: expected rejection or ok=false, got ${JSON.stringify(resolved?.body)}`);
  if (pattern) {
    const detail = `${resolved?.body?.code || ''} ${resolved?.body?.error || ''} ${resolved?.body?.hint || ''} ${resolved?.text || ''}`;
    assert.match(detail, pattern, `${label}: unexpected rejection message`);
  }
  return { threw: null, resolved };
}

async function createCenterServer(t, { repos = [], clusterId = 'cluster-slice3', epoch = 1 } = {}) {
  const centerDir = makeTmpDir(t, 'gtd-s3-center-');
  const db = new DispatchDb(path.join(centerDir, 'dispatch.db'));
  onCleanup(t, () => db.close());
  const center = loadOrCreateNodeIdentity(centerDir);
  db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId, nowMs: Date.now() });
  if (epoch > 1) {
    db.conn.prepare('UPDATE cluster_state SET control_epoch = ? WHERE id = 1').run(epoch);
  }
  const configPath = path.join(centerDir, 'config.json');
  saveConfig({ version: 1, repos, subscriptions: [] }, configPath);
  const srv = await createControlServer({
    db,
    identity: center,
    clusterId,
    host: '127.0.0.1',
    port: 0,
    configPath,
  });
  onCleanup(t, () => srv.close());

  const createPairingCode = async () => {
    const prev = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    closeSharedDb();
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = centerDir;
    try {
      const hostAdapter = getHostAdapter('codex');
      const stateRuntime = createStateRuntime({
        hostAdapter,
        sidecarWatch: { health: (_d, _c, cur) => cur, check: async () => {}, begin: () => {}, close: () => {} },
        slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
      });
      const handlers = new Map();
      registerControlActions(
        (name, meta, handler) => handlers.set(name, { meta, handler }),
        { hostAdapter, stateRuntime }
      );
      db.setKv('control_runtime', {
        listening: true,
        url: srv.url,
        host: '127.0.0.1',
        port: srv.port,
        displayName: 'Slice3 Center',
        updatedAt: Date.now(),
      });
      const entry = handlers.get('ui_control_pair_create');
      const parsed = z.object(entry.meta.inputSchema || {}).parse({});
      const res = parseToolPayload(await entry.handler(parsed, {}));
      assert.equal(res.body?.ok, true, `Failed creating pairing code: ${res.text}`);
      return res.body;
    } finally {
      closeSharedDb();
      if (prev === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prev;
    }
  };

  return { centerDir, db, center, configPath, srv, createPairingCode };
}

function readHeartbeat(dataDir) {
  const dbPath = path.join(dataDir, 'dispatch.db');
  if (!fs.existsSync(dbPath)) return null;
  const db = new DispatchDb(dbPath);
  try {
    return db.getKv('sidecar_heartbeat', null);
  } finally {
    db.close();
  }
}

async function startRealHostManagedDaemon(t, dataDir, { nodeArgs = [], hostId = 'codex' } = {}) {
  const child = spawn(process.execPath, [...nodeArgs, DAEMON_SCRIPT_PATH, '--data-dir', dataDir], {
    cwd: WORKTREE_ROOT,
    env: buildIsolatedEnv({
      GTD_HOST_ID: hostId,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
    }),
    stdio: 'ignore',
  });
  registerOwnedSidecar(t, { dataDir, pid: child.pid });
  onCleanup(t, async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGTERM');
    } catch (err) {
      if (err?.code !== 'ESRCH') throw err;
    }
    const exited = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (!exited && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch (err) {
        if (err?.code !== 'ESRCH') throw err;
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  });
  const lockPath = path.join(dataDir, 'sidecar.lock');
  await waitFor(
    () => {
      if (!fs.existsSync(lockPath)) return false;
      const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const hb = readHeartbeat(dataDir);
      return (
        Number(meta?.pid) === child.pid &&
        meta?.mode === 'host-managed' &&
        hb?.running === true &&
        Number(hb?.pid) === child.pid &&
        Number(hb?.lastTickAt || 0) > 0
      );
    },
    { timeoutMs: 8000, message: `host-managed daemon ${child.pid} did not acquire lock and heartbeat` }
  );
  return { child, pid: child.pid, lockPath };
}

async function startStandaloneTrapProcess(t, dataDir) {
  const signalLog = path.join(dataDir, 'standalone-signals.log');
  const script = `
    const fs = require('node:fs');
    const logPath = process.argv[1];
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGUSR1', 'SIGUSR2']) {
      process.on(sig, () => fs.appendFileSync(logPath, sig + '\\n'));
    }
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['-e', script, signalLog], { stdio: 'ignore' });
  onCleanup(t, async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch (err) {
      if (err?.code !== 'ESRCH') throw err;
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  });
  const lockPath = path.join(dataDir, 'sidecar.lock');
  const lockHandle = acquireManagedSidecarLock(lockPath, {
    pid: child.pid,
    dataDir,
    startedAt: Date.now(),
    mode: 'standalone-control',
  });
  onCleanup(t, () => releaseManagedSidecarLock(lockHandle));
  const readSignals = () =>
    fs.existsSync(signalLog) ? fs.readFileSync(signalLog, 'utf8').trim().split('\n').filter(Boolean) : [];
  return { child, pid: child.pid, lockPath, signalLog, readSignals };
}

test('AC-Pos-1: ui_control_pair_accept atomically disables local dispatch, preserves registryUrl, awaits detach before stopping host-managed Sidecar, and avoids sidecar.paused', async (t) => {
  const center = await createCenterServer(t, {
    repos: [{ repo: TEST_REPO_SHARED, scopeKey: TEST_SCOPE_SHARED, enabled: true }],
  });
  const clientDir = makeTmpDir(t, 'gtd-s3-pair-stop-');
  saveConfig(
    {
      version: 1,
      dispatchEnabled: true,
      pollIntervalSec: 300,
      controlServer: { enabled: true, host: '127.0.0.1', port: 0, displayName: 'Old Local' },
      controlClient: {
        discoveryMode: 'manual',
        manualUrl: '',
        expectedPubKeyFp: '',
        registryUrl: TEST_REGISTRY_URL,
        remoteDispatchEnabled: false,
        scopeMappings: TEST_SCOPE_MAPPINGS,
      },
      repos: [{ repo: TEST_REPO_SHARED, enabled: true }],
      subscriptions: [],
    },
    path.join(clientDir, 'config.json')
  );

  const daemon = await startRealHostManagedDaemon(t, clientDir);
  const voucher = await center.createPairingCode();

  let detachCalls = 0;
  let daemonAliveDuringDetach = false;
  let cfgDuringDetach = null;
  const { callAction } = createActionHarness(t, {
    dataDir: clientDir,
    hostId: 'codex',
    detachThinClient: async () => {
      detachCalls += 1;
      daemonAliveDuringDetach = isPidAlive(daemon.pid);
      cfgDuringDetach = loadConfig(path.join(clientDir, 'config.json'));
    },
  });

  const pairRes = await callAction('ui_control_pair_accept', { pairingCode: voucher.pairingCode });
  assert.equal(pairRes.body?.ok, true, pairRes.text);
  assert.equal(detachCalls, 1, 'detachThinClient must be awaited after config lock exit');
  assert.equal(cfgDuringDetach?.dispatchEnabled, false, 'config.json must already disable dispatchEnabled before detach');
  assert.equal(cfgDuringDetach?.controlServer?.enabled, false, 'config.json must disable controlServer before detach');
  assert.equal(cfgDuringDetach?.controlClient?.manualUrl, center.srv.url);
  assert.equal(daemonAliveDuringDetach, true, 'detachThinClient must run before stopManagedSidecarWithWait');

  assert.equal(pairRes.body?.localDispatchDisabled, true);
  assert.deepEqual(
    {
      attempted: pairRes.body?.localSidecarStop?.attempted,
      stopped: pairRes.body?.localSidecarStop?.stopped,
      reason: pairRes.body?.localSidecarStop?.reason,
      pid: pairRes.body?.localSidecarStop?.pid,
    },
    { attempted: true, stopped: true, reason: 'stopped', pid: daemon.pid }
  );

  const savedCfg = loadConfig(path.join(clientDir, 'config.json'));
  assert.equal(savedCfg.dispatchEnabled, false);
  assert.equal(savedCfg.controlServer.enabled, false);
  assert.equal(savedCfg.controlClient.discoveryMode, 'manual');
  assert.equal(savedCfg.controlClient.manualUrl, center.srv.url);
  assert.equal(savedCfg.controlClient.expectedPubKeyFp, center.center.pubKeyFp);
  assert.equal(savedCfg.controlClient.registryUrl, TEST_REGISTRY_URL);
  assert.equal(savedCfg.controlClient.remoteDispatchEnabled, false);
  assert.deepEqual(savedCfg.controlClient.scopeMappings, TEST_SCOPE_MAPPINGS);
  assert.equal(sidecarPaused(clientDir), false, 'pairing must not write sidecar.paused');
  assert.equal(isPidAlive(daemon.pid), false, 'host-managed Sidecar must exit after pair accept');
  assert.equal(fs.existsSync(daemon.lockPath), false, 'sidecar.lock must be gone after exit');

  const hbAfterStop = readHeartbeat(clientDir);
  await sleep(250);
  const hbLater = readHeartbeat(clientDir);
  assert.equal(hbLater?.running, false);
  assert.equal(hbLater?.updatedAt, hbAfterStop?.updatedAt, 'stopped Sidecar must not emit further heartbeats');

  // Re-pairing when dispatchEnabled is already false reports localDispatchDisabled=false and no_lock stop receipt.
  center.db.revokePeerAndRotateSalt(pairRes.body.nodeId);
  const voucher2 = await center.createPairingCode();
  const rePairRes = await callAction('ui_control_pair_accept', { pairingCode: voucher2.pairingCode });
  assert.equal(rePairRes.body?.ok, true, rePairRes.text);
  assert.equal(rePairRes.body?.localDispatchDisabled, false);
  assert.equal(rePairRes.body?.localSidecarStop?.attempted, false);
  assert.equal(rePairRes.body?.localSidecarStop?.stopped, false);
  assert.equal(rePairRes.body?.localSidecarStop?.reason, 'no_lock');
  assert.equal(rePairRes.body?.localSidecarStop?.pid, undefined);
});

test('AC-Pos-2: Thin Client MCP Server restart asynchronously stops orphaned host-managed Sidecar via SIGTERM without blocking initialize or writing sidecar.paused', async (t) => {
  // 2a: Real daemon.mjs stopped via SIGTERM (not its own 3s thin_client_mode watcher).
  const dirReal = makeTmpDir(t, 'gtd-s3-orphan-real-');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    path.join(dirReal, 'config.json')
  );
  const realDaemon = await startRealHostManagedDaemon(t, dirReal);
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      repos: [],
      subscriptions: [],
      controlClient: { discoveryMode: 'manual', manualUrl: TEST_UNREACHABLE_URL, expectedPubKeyFp: TEST_FP },
    },
    path.join(dirReal, 'config.json')
  );
  const mcpReal = startMcpStdioClient(t, { dataDir: dirReal, hostId: 'codex' });
  const initStart = Date.now();
  await mcpReal.init();
  assert.ok(Date.now() - initStart < 3000, 'Thin Client MCP initialize must stay responsive');
  await waitFor(() => !isPidAlive(realDaemon.pid), {
    timeoutMs: 2500,
    message: 'Thin Client MCP Server must stop orphaned host-managed Sidecar before daemon 3s watcher',
  });
  const stoppedHb = readHeartbeat(dirReal);
  assert.equal(stoppedHb?.running, false);
  assert.equal(stoppedHb?.stoppedReason, 'SIGTERM', 'orphan must be stopped by MCP SIGTERM, not thin_client_mode watcher');
  assert.equal(sidecarPaused(dirReal), false, 'orphan cleanup must not write sidecar.paused');
  await mcpReal.close();

  // 2b: Preloaded daemon delays SIGTERM exit by 1500ms to prove initialize does not block on cleanup.
  const dirSlow = makeTmpDir(t, 'gtd-s3-orphan-slow-');
  const sigtermMarker = path.join(dirSlow, 'sigterm-seen.txt');
  const preloadPath = path.join(dirSlow, 'delay-sigterm.mjs');
  fs.writeFileSync(
    preloadPath,
    [
      `import fs from 'node:fs';`,
      `const marker = ${JSON.stringify(sigtermMarker)};`,
      `const origOn = process.on.bind(process);`,
      `process.on = (ev, handler) => {`,
      `  if (ev === 'SIGTERM') {`,
      `    return origOn(ev, () => {`,
      `      fs.writeFileSync(marker, String(Date.now()));`,
      `      setTimeout(() => handler('SIGTERM'), 1500);`,
      `    });`,
      `  }`,
      `  return origOn(ev, handler);`,
      `};`,
    ].join('\n'),
    'utf8'
  );
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    path.join(dirSlow, 'config.json')
  );
  const slowDaemon = await startRealHostManagedDaemon(t, dirSlow, { nodeArgs: ['--import', preloadPath] });
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      repos: [],
      subscriptions: [],
      controlClient: { discoveryMode: 'manual', manualUrl: TEST_UNREACHABLE_URL, expectedPubKeyFp: TEST_FP },
    },
    path.join(dirSlow, 'config.json')
  );
  const mcpSlow = startMcpStdioClient(t, { dataDir: dirSlow, hostId: 'codex' });
  const slowInitStart = Date.now();
  await mcpSlow.init();
  const slowInitElapsed = Date.now() - slowInitStart;
  assert.ok(slowInitElapsed < 1200, `Thin Client initialize must not wait for slow Sidecar stop (${slowInitElapsed}ms)`);
  assert.equal(isPidAlive(slowDaemon.pid), true, 'slow orphaned Sidecar should still be exiting when initialize returns');
  await waitFor(() => fs.existsSync(sigtermMarker) && !isPidAlive(slowDaemon.pid), {
    timeoutMs: 6000,
    message: 'slow orphaned Sidecar must receive SIGTERM and exit asynchronously in background',
  });
  assert.equal(sidecarPaused(dirSlow), false);
  await mcpSlow.close();
});

test('AC-Pos-3 & AC-Bnd-2: sidecarWatch stops launching after peer window pairs, blocks post-lock race, and health() never reports starting/retrying in Thin Client mode', async (t) => {
  const center = await createCenterServer(t, { repos: [] });
  const dataDir = makeTmpDir(t, 'gtd-s3-watch-');
  const prevNoAuto = process.env.GTD_NO_SIDECAR_AUTOSTART;
  delete process.env.GTD_NO_SIDECAR_AUTOSTART;
  onCleanup(t, () => {
    if (prevNoAuto === undefined) delete process.env.GTD_NO_SIDECAR_AUTOSTART;
    else process.env.GTD_NO_SIDECAR_AUTOSTART = prevNoAuto;
  });

  saveConfig(
    { version: 1, dispatchEnabled: true, controlServer: { enabled: false }, repos: [], subscriptions: [] },
    path.join(dataDir, 'config.json')
  );
  const { callAction } = createActionHarness(t, { dataDir, hostId: 'codex' });
  let startCount = 0;
  const watch = watchManagedSidecar(getHostAdapter('codex'), async () => {
    startCount += 1;
  });
  onCleanup(t, () => watch.close());

  // Window B completes pairing.
  const voucher = await center.createPairingCode();
  const db = getSharedDb();
  const pairRes = await callAction('ui_control_pair_accept', { pairingCode: voucher.pairingCode });
  assert.equal(pairRes.body?.ok, true, pairRes.text);

  // Window A polls after Window B paired.
  await watch.check();
  assert.equal(startCount, 0, 'sidecarWatch must not start local Sidecar after pairing');

  // External hot-edit flips dispatchEnabled back to true while pairing remains intact.
  const hotCfg = {
    ...loadConfig(path.join(dataDir, 'config.json')),
    dispatchEnabled: true,
  };
  saveConfig(hotCfg, path.join(dataDir, 'config.json'));
  db.setKv('codex_sidecar_attempt', { at: Date.now() - 6000, failures: 1, retryAt: Date.now() + 20_000 });
  await watch.check();
  assert.equal(startCount, 0, 'sidecarWatch must fail closed even when dispatchEnabled is hot-edited true on Thin Client');

  const currentHealth = { running: false, status: 'not_started' };
  const reportedHealth = watch.health(db, hotCfg, currentHealth);
  assert.deepEqual(reportedHealth, currentHealth, 'health() must return current unchanged in Thin Client mode');

  // Post-lock race: config transitions to Thin Client between pre-lock check and post-lock check inside tryAcquireLock.
  saveConfig(
    {
      version: 1,
      dispatchEnabled: true,
      controlServer: { enabled: false },
      controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '' },
      repos: [],
      subscriptions: [],
    },
    path.join(dataDir, 'config.json')
  );
  db.setKv('codex_sidecar_attempt', null);
  const origTryAcquire = db.tryAcquireLock.bind(db);
  db.tryAcquireLock = (...lockArgs) => {
    const acquired = origTryAcquire(...lockArgs);
    if (acquired) {
      saveConfig(hotCfg, path.join(dataDir, 'config.json'));
    }
    return acquired;
  };
  try {
    await watch.check();
  } finally {
    db.tryAcquireLock = origTryAcquire;
  }
  assert.equal(startCount, 0, 'post-lock recheck inside sidecarWatch.check() must block Thin Client launch');
});

test('AC-Neg-1: standalone-control lock receives 0 signals from pair_accept, orphan cleanup, and Thin Client MCP boot', async (t) => {
  const center = await createCenterServer(t, { repos: [] });
  const dataDir = makeTmpDir(t, 'gtd-s3-standalone-');
  saveConfig(
    { version: 1, dispatchEnabled: true, repos: [], subscriptions: [] },
    path.join(dataDir, 'config.json')
  );
  const trap = await startStandaloneTrapProcess(t, dataDir);
  const voucher = await center.createPairingCode();
  const { callAction } = createActionHarness(t, { dataDir, hostId: 'codex' });

  const pairRes = await callAction('ui_control_pair_accept', { pairingCode: voucher.pairingCode });
  assert.equal(pairRes.body?.ok, true, pairRes.text);
  assert.equal(pairRes.body?.standaloneControlActive, true);
  assert.ok(String(pairRes.body?.hint || '').trim().length > 0, 'standaloneControlActive must include hint');
  assert.equal(pairRes.body?.localSidecarStop?.attempted, false);
  assert.equal(pairRes.body?.localSidecarStop?.stopped, false);
  assert.equal(pairRes.body?.localSidecarStop?.reason, 'mode_skipped');
  assert.equal(pairRes.body?.localSidecarStop?.pid, trap.pid);
  assert.equal(isPidAlive(trap.pid), true);
  assert.deepEqual(trap.readSignals(), [], 'ui_control_pair_accept must send 0 signals to standalone-control');

  const lifecycle = createManagedSidecarLifecycle({
    hostAdapter: getHostAdapter('codex'),
    pluginRoot: WORKTREE_ROOT,
  });
  assert.equal(typeof lifecycle.stopOrphanedManagedSidecarOnThinClient, 'function');
  await lifecycle.stopOrphanedManagedSidecarOnThinClient();
  assert.equal(isPidAlive(trap.pid), true);
  assert.deepEqual(trap.readSignals(), [], 'stopOrphanedManagedSidecarOnThinClient must send 0 signals to standalone-control');
  assert.equal(sidecarPaused(dataDir), false);

  const mcp = startMcpStdioClient(t, { dataDir, hostId: 'codex' });
  await mcp.init();
  await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} });
  await sleep(300);
  assert.equal(isPidAlive(trap.pid), true);
  assert.deepEqual(trap.readSignals(), [], 'Thin Client MCP boot must send 0 signals to standalone-control');
  assert.equal(sidecarPaused(dataDir), false);
  await mcp.close();
});

test('AC-Neg-2 & AC-Neg-5: MISSING_REPOS_ON_CENTER keeps Sidecar and dispatchEnabled untouched; confirmMissingRepos stops Sidecar; 0-repo client creates no dispatch.db', async (t) => {
  const center = await createCenterServer(t, {
    repos: [{ repo: TEST_REPO_SHARED, scopeKey: TEST_SCOPE_SHARED, enabled: true }],
    epoch: 2,
  });

  // Neg-2: MISSING_REPOS_ON_CENTER early return keeps daemon alive and config untouched.
  const missDir = makeTmpDir(t, 'gtd-s3-missing-');
  saveConfig(
    {
      version: 1,
      dispatchEnabled: true,
      pollIntervalSec: 300,
      controlClient: { discoveryMode: 'manual', manualUrl: '', expectedPubKeyFp: '', registryUrl: TEST_REGISTRY_URL },
      repos: [
        { repo: TEST_REPO_SHARED, enabled: true },
        { repo: 'org/only-local-repo', enabled: true },
      ],
      subscriptions: [],
    },
    path.join(missDir, 'config.json')
  );
  const daemon = await startRealHostManagedDaemon(t, missDir);
  const voucher = await center.createPairingCode();
  const { callAction } = createActionHarness(t, { dataDir: missDir, hostId: 'codex' });

  const step1 = await callAction('ui_control_pair_accept', { pairingCode: voucher.pairingCode });
  assert.equal(step1.body?.ok, false);
  assert.equal(step1.body?.code, 'MISSING_REPOS_ON_CENTER');
  assert.equal(step1.body?.pairingAccepted, true);
  assert.equal(isPidAlive(daemon.pid), true, 'MISSING_REPOS_ON_CENTER must not stop running Sidecar');
  const midCfg = loadConfig(path.join(missDir, 'config.json'));
  assert.equal(midCfg.dispatchEnabled, true, 'MISSING_REPOS_ON_CENTER must not rewrite dispatchEnabled');
  assert.equal(midCfg.controlClient.manualUrl, '');
  assert.equal(sidecarPaused(missDir), false);

  // Confirm step disables dispatch and stops daemon cleanly.
  const step2 = await callAction('ui_control_pair_accept', {
    url: step1.body.url,
    pubKeyFp: step1.body.pubKeyFp,
    confirmMissingRepos: true,
    controlEpoch: step1.body.controlEpoch,
  });
  assert.equal(step2.body?.ok, true, step2.text);
  assert.equal(step2.body?.localDispatchDisabled, true);
  assert.equal(step2.body?.localSidecarStop?.stopped, true);
  assert.equal(isPidAlive(daemon.pid), false);
  assert.equal(loadConfig(path.join(missDir, 'config.json')).dispatchEnabled, false);
  assert.equal(loadConfig(path.join(missDir, 'config.json')).controlClient.registryUrl, TEST_REGISTRY_URL);
  assert.equal(sidecarPaused(missDir), false);

  // resumeAfterPair contract stays intact when Center later configures the missing repo.
  const resumeDir = makeTmpDir(t, 'gtd-s3-resume-');
  saveConfig(
    {
      version: 1,
      dispatchEnabled: true,
      pollIntervalSec: 300,
      repos: [
        { repo: TEST_REPO_SHARED, enabled: true },
        { repo: 'org/added-later', enabled: true },
      ],
      subscriptions: [],
    },
    path.join(resumeDir, 'config.json')
  );
  const resumeDaemon = await startRealHostManagedDaemon(t, resumeDir);
  const resumeVoucher = await center.createPairingCode();
  const resumeHarness = createActionHarness(t, { dataDir: resumeDir, hostId: 'codex' });
  const resumeStep1 = await resumeHarness.callAction('ui_control_pair_accept', { pairingCode: resumeVoucher.pairingCode });
  assert.equal(resumeStep1.body?.code, 'MISSING_REPOS_ON_CENTER');
  assert.equal(isPidAlive(resumeDaemon.pid), true, 'MISSING_REPOS_ON_CENTER must leave daemon alive before resumeAfterPair');
  saveConfig(
    {
      version: 1,
      repos: [
        { repo: TEST_REPO_SHARED, scopeKey: TEST_SCOPE_SHARED, enabled: true },
        { repo: 'org/added-later', scopeKey: 'github.com|default|org/added-later', enabled: true },
      ],
      subscriptions: [],
    },
    center.configPath
  );
  const resumeStep2 = await resumeHarness.callAction('ui_control_pair_accept', {
    url: resumeStep1.body.url,
    pubKeyFp: resumeStep1.body.pubKeyFp,
    resumeAfterPair: true,
    controlEpoch: resumeStep1.body.controlEpoch,
  });
  assert.equal(resumeStep2.body?.ok, true, resumeStep2.text);
  assert.equal(resumeStep2.body?.localDispatchDisabled, true);
  assert.equal(resumeStep2.body?.localSidecarStop?.stopped, true);
  assert.equal(isPidAlive(resumeDaemon.pid), false);
  assert.equal(sidecarPaused(resumeDir), false);

  // Neg-5: 0-repo client completes pairing without creating dispatch.db.
  const zeroDir = makeTmpDir(t, 'gtd-s3-zero-db-');
  saveConfig(
    { version: 1, dispatchEnabled: true, repos: [], subscriptions: [] },
    path.join(zeroDir, 'config.json')
  );
  const zeroVoucher = await center.createPairingCode();
  const zeroHarness = createActionHarness(t, { dataDir: zeroDir, hostId: 'codex' });
  const zeroRes = await zeroHarness.callAction('ui_control_pair_accept', { pairingCode: zeroVoucher.pairingCode });
  assert.equal(zeroRes.body?.ok, true, zeroRes.text);
  assert.equal(zeroRes.body?.missingCount, 0);
  assert.equal(zeroRes.body?.localDispatchDisabled, true);
  assert.equal(zeroRes.body?.localSidecarStop?.attempted, false);
  assert.equal(zeroRes.body?.localSidecarStop?.stopped, false);
  assert.equal(zeroRes.body?.localSidecarStop?.reason, 'no_lock');
  assert.equal(fs.existsSync(path.join(zeroDir, 'dispatch.db')), false, '0-repo pair_accept must not create dispatch.db');
  assert.equal(sidecarPaused(zeroDir), false);
});

test('AC-Neg-3 & ui_save_config: rejects controlServer+controlClient conflict, rejects Thin Client dispatchEnabled=true, stops Sidecar on transition, and honors preSavedConfig', async (t) => {
  // 3a: Conflict config rejected (full and half-paired).
  const conflictDir = makeTmpDir(t, 'gtd-s3-conflict-');
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      controlServer: { enabled: true, host: '127.0.0.1', port: 0, displayName: 'Center' },
      controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '' },
      repos: [],
      subscriptions: [],
    },
    path.join(conflictDir, 'config.json')
  );
  let checkCalls = 0;
  const conflictHarness = createActionHarness(t, {
    dataDir: conflictDir,
    sidecarWatch: { health: (_d, _c, cur) => cur, check: async () => { checkCalls += 1; }, begin: () => {}, close: () => {} },
  });
  await expectActionRejected(
    () =>
      conflictHarness.callAction('ui_save_config', {
        controlClient: { manualUrl: TEST_UNREACHABLE_URL, expectedPubKeyFp: TEST_FP },
      }),
    /ui_control_pair_accept|controlServer/i,
    'full pairing conflict'
  );
  await expectActionRejected(
    () =>
      conflictHarness.callAction('ui_save_config', {
        controlClient: { manualUrl: TEST_UNREACHABLE_URL },
      }),
    /ui_control_pair_accept|controlServer/i,
    'half-paired conflict'
  );
  assert.equal(checkCalls, 0);
  assert.equal(loadConfig(path.join(conflictDir, 'config.json')).controlClient.manualUrl, '');

  // 3b: Direct ui_save_config({ dispatchEnabled: true }) in Thin Client mode rejected without clearing sidecar.paused.
  const thinDir = makeTmpDir(t, 'gtd-s3-save-thin-');
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      controlServer: { enabled: false },
      controlClient: { discoveryMode: 'manual', manualUrl: TEST_UNREACHABLE_URL, expectedPubKeyFp: TEST_FP },
      repos: [],
      subscriptions: [],
    },
    path.join(thinDir, 'config.json')
  );
  setSidecarPaused(thinDir, true);
  let thinCheckCalls = 0;
  const thinHarness = createActionHarness(t, {
    dataDir: thinDir,
    sidecarWatch: { health: (_d, _c, cur) => cur, check: async () => { thinCheckCalls += 1; }, begin: () => {}, close: () => {} },
  });
  await expectActionRejected(
    () => thinHarness.callAction('ui_save_config', { dispatchEnabled: true }),
    /thin.?client|control|dispatch/i,
    'ui_save_config dispatchEnabled=true on Thin Client'
  );
  assert.equal(thinCheckCalls, 0);
  assert.equal(loadConfig(path.join(thinDir, 'config.json')).dispatchEnabled, false);
  assert.equal(sidecarPaused(thinDir), true, 'rejected save must not clear sidecar.paused');

  // 3c: Transition non-Thin-Client -> Thin Client via ui_save_config forces dispatchEnabled=false and stops host-managed Sidecar.
  const transDir = makeTmpDir(t, 'gtd-s3-save-trans-');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, controlServer: { enabled: false }, repos: [], subscriptions: [] },
    path.join(transDir, 'config.json')
  );
  const daemon = await startRealHostManagedDaemon(t, transDir);
  let transCheckCalls = 0;
  const transHarness = createActionHarness(t, {
    dataDir: transDir,
    sidecarWatch: { health: (_d, _c, cur) => cur, check: async () => { transCheckCalls += 1; }, begin: () => {}, close: () => {} },
  });
  const transRes = await transHarness.callAction('ui_save_config', {
    controlClient: { discoveryMode: 'manual', manualUrl: TEST_UNREACHABLE_URL, expectedPubKeyFp: TEST_FP },
  });
  assert.notEqual(transRes.raw?.isError, true, transRes.text);
  assert.equal(transCheckCalls, 0, 'transition into Thin Client must not call sidecarWatch.check()');
  assert.equal(loadConfig(path.join(transDir, 'config.json')).dispatchEnabled, false);
  assert.equal(isPidAlive(daemon.pid), false, 'transition into Thin Client must stop host-managed Sidecar');
  assert.equal(sidecarPaused(transDir), false, 'transition into Thin Client must not write sidecar.paused');

  // 3c-ii: Transition non-Thin-Client -> Thin Client via ui_save_config sends 0 signals to standalone-control.
  const transStandaloneDir = makeTmpDir(t, 'gtd-s3-save-standalone-');
  saveConfig(
    { version: 1, dispatchEnabled: true, controlServer: { enabled: false }, repos: [], subscriptions: [] },
    path.join(transStandaloneDir, 'config.json')
  );
  const transTrap = await startStandaloneTrapProcess(t, transStandaloneDir);
  let transStandaloneCheckCalls = 0;
  const transStandaloneHarness = createActionHarness(t, {
    dataDir: transStandaloneDir,
    sidecarWatch: { health: (_d, _c, cur) => cur, check: async () => { transStandaloneCheckCalls += 1; }, begin: () => {}, close: () => {} },
  });
  const transStandaloneRes = await transStandaloneHarness.callAction('ui_save_config', {
    controlClient: { discoveryMode: 'manual', manualUrl: TEST_UNREACHABLE_URL, expectedPubKeyFp: TEST_FP },
  });
  assert.notEqual(transStandaloneRes.raw?.isError, true, transStandaloneRes.text);
  assert.equal(transStandaloneCheckCalls, 0);
  assert.equal(loadConfig(path.join(transStandaloneDir, 'config.json')).dispatchEnabled, false);
  assert.equal(isPidAlive(transTrap.pid), true);
  assert.deepEqual(transTrap.readSignals(), [], 'ui_save_config transition must send 0 signals to standalone-control');

  // 3d: preSavedConfig governs Thin Client -> standalone return (and vice versa).
  const preDir = makeTmpDir(t, 'gtd-s3-presaved-');
  const standaloneSaved = saveConfig(
    {
      version: 1,
      dispatchEnabled: true,
      controlServer: { enabled: false },
      controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '' },
      repos: [],
      subscriptions: [],
    },
    path.join(preDir, 'config.json')
  );
  let preCheckCalls = 0;
  const preHarness = createActionHarness(t, {
    dataDir: preDir,
    sidecarWatch: { health: (_d, _c, cur) => cur, check: async () => { preCheckCalls += 1; }, begin: () => {}, close: () => {} },
  });
  const backRes = await preHarness.callAction(
    'ui_save_config',
    { controlClient: { manualUrl: '', expectedPubKeyFp: '' }, dispatchEnabled: true },
    { preSavedConfig: standaloneSaved, savedAtMs: Date.now() }
  );
  assert.notEqual(backRes.raw?.isError, true, backRes.text);
  assert.equal(preCheckCalls, 1, 'preSavedConfig standalone with dispatchEnabled=true must check sidecarWatch');
});

test('AC-Neg-4 & lifecycle: startManagedSidecar, ui_check_health(startSidecar), and MCP ui_save_config refuse Thin Client without clearing sidecar.paused; orphan cleanup respects panelManagedSidecar', async (t) => {
  const thinDir = makeTmpDir(t, 'gtd-s3-start-block-');
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      controlServer: { enabled: false },
      controlClient: { discoveryMode: 'manual', manualUrl: TEST_UNREACHABLE_URL, expectedPubKeyFp: TEST_FP },
      repos: [],
      subscriptions: [],
    },
    path.join(thinDir, 'config.json')
  );
  setSidecarPaused(thinDir, true);
  useDataDir(t, thinDir);
  const db = getSharedDb();

  const codexLifecycle = createManagedSidecarLifecycle({
    hostAdapter: getHostAdapter('codex'),
    pluginRoot: WORKTREE_ROOT,
  });
  await assert.rejects(() => codexLifecycle.startManagedSidecar(db, true));
  assert.equal(sidecarPaused(thinDir), true, 'startManagedSidecar(manual=true) must not clear sidecar.paused in Thin Client mode');
  await assert.rejects(() => codexLifecycle.startManagedSidecar(db, false));
  assert.equal(sidecarPaused(thinDir), true);
  assert.equal(fs.existsSync(path.join(thinDir, 'sidecar.lock')), false);

  let startCalls = 0;
  const harness = createActionHarness(t, {
    dataDir: thinDir,
    startManagedSidecar: async () => {
      startCalls += 1;
    },
  });
  await expectActionRejected(
    () => harness.callAction('ui_check_health', { startSidecar: true }),
    /thin.?client|control|sidecar/i,
    'ui_check_health({ startSidecar: true }) on Thin Client'
  );
  assert.equal(startCalls, 0);
  assert.equal(sidecarPaused(thinDir), true);

  // MCP stdio ui_save_config({ dispatchEnabled: true }) in Thin Client mode is rejected and keeps sidecar.paused.
  const mcp = startMcpStdioClient(t, { dataDir: thinDir, hostId: 'codex' });
  await mcp.init();
  const mcpSave = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_save_config', params: { dispatchEnabled: true } },
    })
  );
  assert.equal(mcpSave.body?.ok, false);
  assert.equal(sidecarPaused(thinDir), true);
  assert.equal(loadConfig(path.join(thinDir, 'config.json')).dispatchEnabled, false);
  await mcp.close();

  // stopOrphanedManagedSidecarOnThinClient is a no-op when panelManagedSidecar === false.
  const agDir = makeTmpDir(t, 'gtd-s3-non-panel-');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    path.join(agDir, 'config.json')
  );
  const agDaemon = await startRealHostManagedDaemon(t, agDir);
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      repos: [],
      subscriptions: [],
      controlClient: { discoveryMode: 'manual', manualUrl: TEST_UNREACHABLE_URL, expectedPubKeyFp: TEST_FP },
    },
    path.join(agDir, 'config.json')
  );
  useDataDir(t, agDir);
  const agLifecycle = createManagedSidecarLifecycle({
    hostAdapter: getHostAdapter('antigravity'),
    pluginRoot: WORKTREE_ROOT,
  });
  assert.equal(agLifecycle.panelManagedSidecar, false);
  assert.equal(typeof agLifecycle.stopOrphanedManagedSidecarOnThinClient, 'function');
  await agLifecycle.stopOrphanedManagedSidecarOnThinClient();
  assert.equal(isPidAlive(agDaemon.pid), true, 'non-panel-managed host must not stop host-managed Sidecar');
  assert.equal(sidecarPaused(agDir), false);

  // stopOrphanedManagedSidecarOnThinClient refuses standalone config and stops orphaned host-managed Sidecar only when Thin Client & panelManagedSidecar === true.
  const codexOrphanDir = makeTmpDir(t, 'gtd-s3-panel-orphan-');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    path.join(codexOrphanDir, 'config.json')
  );
  const codexOrphanDaemon = await startRealHostManagedDaemon(t, codexOrphanDir);
  useDataDir(t, codexOrphanDir);
  const codexOrphanLifecycle = createManagedSidecarLifecycle({
    hostAdapter: getHostAdapter('codex'),
    pluginRoot: WORKTREE_ROOT,
  });
  assert.equal(codexOrphanLifecycle.panelManagedSidecar, true);
  assert.equal(typeof codexOrphanLifecycle.stopOrphanedManagedSidecarOnThinClient, 'function');
  const standaloneSkipRes = await codexOrphanLifecycle.stopOrphanedManagedSidecarOnThinClient();
  assert.equal(standaloneSkipRes?.stopped, false);
  assert.equal(standaloneSkipRes?.reason, 'config_changed');
  assert.equal(isPidAlive(codexOrphanDaemon.pid), true, 'standalone config must never be stopped by Thin Client orphan cleanup');

  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      repos: [],
      subscriptions: [],
      controlClient: { discoveryMode: 'manual', manualUrl: TEST_UNREACHABLE_URL, expectedPubKeyFp: TEST_FP },
    },
    path.join(codexOrphanDir, 'config.json')
  );
  await codexOrphanLifecycle.stopOrphanedManagedSidecarOnThinClient();
  assert.equal(isPidAlive(codexOrphanDaemon.pid), false, 'panel-managed host must stop orphaned host-managed Sidecar');
  assert.equal(sidecarPaused(codexOrphanDir), false);

  // prepareManagedSidecarLifecycle reuses stopManagedSidecarWithWait.
  const lifecycleSrc = fs.readFileSync(path.join(WORKTREE_ROOT, 'src/server/sidecar-lifecycle.mjs'), 'utf8');
  assert.match(lifecycleSrc, /stopManagedSidecarWithWait/);
});

test('AC-Bnd-1 & Gates: pair_accept -> self_revoke -> re-enable dispatchEnabled=true starts standalone Sidecar; mcp-server.mjs <= 800 lines and zero U+00B7', async (t) => {
  const center = await createCenterServer(t, { repos: [] });
  const dataDir = makeTmpDir(t, 'gtd-s3-roundtrip-');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    path.join(dataDir, 'config.json')
  );
  const initialDaemon = await startRealHostManagedDaemon(t, dataDir);
  const voucher = await center.createPairingCode();
  const harness = createActionHarness(t, { dataDir, hostId: 'codex' });

  const pairRes = await harness.callAction('ui_control_pair_accept', { pairingCode: voucher.pairingCode });
  assert.equal(pairRes.body?.ok, true, pairRes.text);
  assert.equal(isPidAlive(initialDaemon.pid), false);
  assert.equal(sidecarPaused(dataDir), false);

  const revokeRes = parseToolPayload(
    await handleThinClientSelfRevoke({
      args: {},
      extra: {},
      cfg: loadConfig(path.join(dataDir, 'config.json')),
      hostAdapter: getHostAdapter('codex'),
      stateRuntime: harness.stateRuntime,
    })
  );
  assert.equal(revokeRes.body?.ok, true, revokeRes.text);
  assert.equal(loadConfig(path.join(dataDir, 'config.json')).controlClient.manualUrl, '');
  assert.equal(sidecarPaused(dataDir), false, 'self-revoke must leave sidecar.paused absent');

  const saveRes = await harness.callAction('ui_save_config', { dispatchEnabled: true });
  assert.notEqual(saveRes.raw?.isError, true, saveRes.text);
  assert.equal(loadConfig(path.join(dataDir, 'config.json')).dispatchEnabled, true);

  const lifecycle = createManagedSidecarLifecycle({
    hostAdapter: getHostAdapter('codex'),
    pluginRoot: WORKTREE_ROOT,
  });
  await lifecycle.startManagedSidecar(getSharedDb(), false);
  const lockMeta = JSON.parse(fs.readFileSync(path.join(dataDir, 'sidecar.lock'), 'utf8'));
  registerOwnedSidecar(t, { dataDir, pid: Number(lockMeta?.pid) });
  assert.ok(Number.isInteger(lockMeta?.pid) && lockMeta.pid !== initialDaemon.pid);
  assert.equal(isPidAlive(lockMeta.pid), true, 'standalone Sidecar must restart with manual=false after self-revoke');
  const stopRes = await stopManagedSidecarWithWait({ dataDir, skipModes: ['standalone-control'] });
  assert.equal(stopRes.stopped, true, `restarted standalone Sidecar must stop cleanly: ${JSON.stringify(stopRes)}`);
  assert.equal(isPidAlive(lockMeta.pid), false);

  // Gate checks: mcp-server.mjs <= 800 lines & zero U+00B7 across target source files.
  const mcpServerText = fs.readFileSync(path.join(WORKTREE_ROOT, 'src/server/mcp-server.mjs'), 'utf8');
  const mcpServerLines = countLines(mcpServerText);
  assert.ok(mcpServerLines <= 800, `src/server/mcp-server.mjs has ${mcpServerLines} lines (must be <= 800)`);
  for (const rel of TARGET_SOURCE_FILES) {
    const content = fs.readFileSync(path.join(WORKTREE_ROOT, rel), 'utf8');
    assert.equal(content.includes(MIDDLE_DOT), false, `${rel} must not contain U+00B7`);
  }
});

test('Judge-1 (AC-Neg-3): concurrent ui_save_config under withConfigLock switching to Center rejects without writing pairing fields or touching Sidecar', async (t) => {
  const center = await createCenterServer(t, { repos: [] });
  const dataDir = makeTmpDir(t, 'gtd-s3-j1-conc-');
  const cfgPath = path.join(dataDir, 'config.json');
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      controlServer: { enabled: false },
      repos: [],
      subscriptions: [],
    },
    cfgPath
  );

  const mcp = startMcpStdioClient(t, {
    dataDir,
    hostId: 'codex',
    extraEnv: { GTD_NO_SIDECAR_AUTOSTART: '0' },
  });
  await mcp.init();
  const voucher = await center.createPairingCode();
  const pairRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_pair_accept', params: { pairingCode: voucher.pairingCode } },
    })
  );
  assert.equal(pairRes.body?.ok, true, pairRes.text);
  await waitFor(
    () =>
      mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }).then((r) => {
        return parseToolPayload(r).body?.connectionState === 'online';
      }),
    { timeoutMs: 8000, message: 'Thin Client MCP must come online' }
  );

  // Hold withConfigLock while issuing ui_save_config with controlClient pairing fields; switch to Center inside lock.
  let rpcPromise = null;
  await withConfigLock(
    async () => {
      rpcPromise = mcp.rpc('tools/call', {
        name: 'ui_action',
        arguments: {
          action: 'ui_save_config',
          params: {
            controlClient: {
              manualUrl: 'https://127.0.0.1:49999',
              expectedPubKeyFp: 'd'.repeat(64),
            },
          },
        },
      });
      await sleep(120);
      saveConfig(
        {
          ...loadConfig(cfgPath),
          controlServer: { enabled: true, host: '127.0.0.1', port: 0, displayName: 'Center Concurrent' },
          controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '' },
        },
        cfgPath
      );
    },
    { configPath: cfgPath, timeoutMs: 8000 }
  );

  const concRes = parseToolPayload(await rpcPromise);
  assert.equal(concRes.raw?.isError, true, `Expected isError=true on concurrent Center conflict: ${concRes.text}`);
  assert.match(concRes.text, /controlServer\.enabled|ui_control_pair_accept/i);

  const afterConc = loadConfig(cfgPath);
  assert.equal(afterConc.controlServer?.enabled, true, 'Center mode must remain enabled');
  assert.equal(afterConc.controlClient?.manualUrl, '', 'rejected concurrent save must not write manualUrl');
  assert.equal(afterConc.controlClient?.expectedPubKeyFp, '', 'rejected concurrent save must not write expectedPubKeyFp');
  assert.equal(fs.existsSync(path.join(dataDir, 'sidecar.lock')), false, 'rejected concurrent save must not start Sidecar');

  // Non-concurrent control after Center switch behaves identically.
  const seqRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_config',
        params: {
          controlClient: {
            manualUrl: 'https://127.0.0.1:49998',
            expectedPubKeyFp: 'e'.repeat(64),
          },
        },
      },
    })
  );
  assert.equal(seqRes.raw?.isError, true, `Expected isError=true on sequential Center conflict: ${seqRes.text}`);
  const afterSeq = loadConfig(cfgPath);
  assert.equal(afterSeq.controlServer?.enabled, true);
  assert.equal(afterSeq.controlClient?.manualUrl, '');
  assert.equal(afterSeq.controlClient?.expectedPubKeyFp, '');
  await mcp.close();
});

test('Judge-2 (AC-Neg-4): online Thin Client MCP rejects ui_check_health({ startSidecar: true }) while keeping normal health checks ok', async (t) => {
  const center = await createCenterServer(t, { repos: [] });
  const dataDir = makeTmpDir(t, 'gtd-s3-j2-health-');
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      controlServer: { enabled: false },
      repos: [],
      subscriptions: [],
    },
    path.join(dataDir, 'config.json')
  );

  const mcp = startMcpStdioClient(t, {
    dataDir,
    hostId: 'codex',
    extraEnv: { GTD_NO_SIDECAR_AUTOSTART: '0' },
  });
  await mcp.init();
  const voucher = await center.createPairingCode();
  const pairRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_pair_accept', params: { pairingCode: voucher.pairingCode } },
    })
  );
  assert.equal(pairRes.body?.ok, true, pairRes.text);
  setSidecarPaused(dataDir, true);
  await waitFor(
    () =>
      mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }).then((r) => {
        return parseToolPayload(r).body?.connectionState === 'online';
      }),
    { timeoutMs: 8000, message: 'Thin Client MCP must come online for ui_check_health tests' }
  );

  // Positive control 1: empty params
  const healthEmpty = parseToolPayload(
    await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_check_health', params: {} } })
  );
  assert.notEqual(healthEmpty.raw?.isError, true, healthEmpty.text);
  assert.equal(healthEmpty.body?.ok, true);
  assert.equal(healthEmpty.body?.connectionState, 'online');

  // Positive control 2: startSidecar: false
  const healthFalse = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_check_health', params: { startSidecar: false } },
    })
  );
  assert.notEqual(healthFalse.raw?.isError, true, healthFalse.text);
  assert.equal(healthFalse.body?.ok, true);
  assert.equal(healthFalse.body?.connectionState, 'online');

  // Negative: startSidecar: true must fail with isError=true without clearing sidecar.paused or starting Sidecar
  const healthStart = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_check_health', params: { startSidecar: true } },
    })
  );
  assert.equal(healthStart.raw?.isError, true, `online ui_check_health({ startSidecar: true }) must reject: ${healthStart.text}`);
  assert.match(healthStart.text, /Thin Client|禁止启动/);
  assert.equal(sidecarPaused(dataDir), true, 'rejected startSidecar must preserve sidecar.paused');
  assert.equal(fs.existsSync(path.join(dataDir, 'sidecar.lock')), false, 'rejected startSidecar must not start Sidecar');
  await mcp.close();
});

test('Judge-3 (AC-Bnd-1): pair -> close last MCP -> restart as Thin Client -> self-revoke -> enable dispatch auto-recovers standalone Sidecar, preserves manual pause & multi-window', async (t) => {
  const center = await createCenterServer(t, { repos: [] });
  const dataDir = makeTmpDir(t, 'gtd-s3-j3-restart-');
  const cfgPath = path.join(dataDir, 'config.json');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    cfgPath
  );

  // 1. Start standalone MCP #1 and wait for real host-managed Sidecar PID #1 + heartbeat.
  const mcp1 = startMcpStdioClient(t, {
    dataDir,
    hostId: 'codex',
    extraEnv: { GTD_NO_SIDECAR_AUTOSTART: '0' },
  });
  await mcp1.init();
  const lockPath = path.join(dataDir, 'sidecar.lock');
  const pid1 = await waitFor(
    () => {
      if (!fs.existsSync(lockPath)) return 0;
      const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const hb = readHeartbeat(dataDir);
      return Number(meta?.pid) > 0 && isPidAlive(meta.pid) && hb?.running === true && Number(hb?.lastTickAt || 0) > 0
        ? Number(meta.pid)
        : 0;
    },
    { timeoutMs: 8000, message: 'standalone MCP #1 did not start initial Sidecar' }
  );

  // 2. Pair via MCP #1 stdio -> old Sidecar exits.
  const voucher1 = await center.createPairingCode();
  const pairRes = parseToolPayload(
    await mcp1.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_pair_accept', params: { pairingCode: voucher1.pairingCode } },
    })
  );
  assert.equal(pairRes.body?.ok, true, pairRes.text);
  assert.equal(pairRes.body?.localSidecarStop?.stopped, true);
  assert.equal(isPidAlive(pid1), false);
  assert.equal(sidecarPaused(dataDir), false);

  // 3. Close last MCP #1 -> sidecar.lifecycle.paused is written.
  await mcp1.close();
  assert.equal(sidecarLifecyclePaused(dataDir), true, 'closing last MCP must set sidecar.lifecycle.paused');

  // 4. Restart MCP #2 in Thin Client mode on the same dataDir -> self-revoke -> enable dispatchEnabled=true.
  const mcp2 = startMcpStdioClient(t, {
    dataDir,
    hostId: 'codex',
    extraEnv: { GTD_NO_SIDECAR_AUTOSTART: '0' },
  });
  await mcp2.init();
  assert.equal(sidecarLifecyclePaused(dataDir), true, 'Thin Client boot keeps sidecar.lifecycle.paused until standalone return');

  const revokeRes = parseToolPayload(
    await mcp2.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_self_revoke', params: {} },
    })
  );
  assert.equal(revokeRes.body?.ok, true, revokeRes.text);
  assert.equal(loadConfig(cfgPath).controlClient?.manualUrl, '');
  assert.equal(sidecarLifecyclePaused(dataDir), false, 'self-revoke must clear stale sidecar.lifecycle.paused');
  assert.equal(sidecarPaused(dataDir), false);

  const enableRes = parseToolPayload(
    await mcp2.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_save_config', params: { dispatchEnabled: true } },
    })
  );
  assert.notEqual(enableRes.raw?.isError, true, enableRes.text);
  assert.equal(loadConfig(cfgPath).dispatchEnabled, true);

  // Verify standalone Sidecar recovers automatically via MCP lifecycle (no manual startManagedSidecar call).
  const pid2 = await waitFor(
    () => {
      if (!fs.existsSync(lockPath)) return 0;
      const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const hb = readHeartbeat(dataDir);
      return Number(meta?.pid) > 0 &&
        Number(meta.pid) !== pid1 &&
        isPidAlive(meta.pid) &&
        hb?.running === true &&
        Number(hb?.pid) === Number(meta.pid) &&
        Number(hb?.lastTickAt || 0) > 0
        ? Number(meta.pid)
        : 0;
    },
    { timeoutMs: 8000, message: 'standalone Sidecar must recover automatically via stdio after Thin Client restart + self-revoke' }
  );

  // Multi-window check: pair again, close MCP #2, start two Thin Client MCPs (#3 & #4),
  // #3 returns to standalone and starts pid3, #4 observes standalone state; closing #3 keeps pid3 alive; closing #4 stops pid3.
  const voucher2 = await center.createPairingCode();
  const pair2Res = parseToolPayload(
    await mcp2.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_pair_accept', params: { pairingCode: voucher2.pairingCode } },
    })
  );
  assert.equal(pair2Res.body?.ok, true, pair2Res.text);
  assert.equal(isPidAlive(pid2), false);
  await mcp2.close();
  assert.equal(sidecarLifecyclePaused(dataDir), true);

  const mcp3 = startMcpStdioClient(t, { dataDir, hostId: 'codex', extraEnv: { GTD_NO_SIDECAR_AUTOSTART: '0' } });
  const mcp4 = startMcpStdioClient(t, { dataDir, hostId: 'codex', extraEnv: { GTD_NO_SIDECAR_AUTOSTART: '0' } });
  await mcp3.init();
  await mcp4.init();

  const rev3 = parseToolPayload(await mcp3.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } }));
  assert.equal(rev3.body?.ok, true, rev3.text);
  // Window #4 observes standalone state and joins owner set.
  const state4 = parseToolPayload(await mcp4.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
  assert.notEqual(state4.body?.controlMode, 'thin-client');
  assert.equal(state4.body?.config?.controlClient?.manualUrl, '');
  await mcp3.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_save_config', params: { dispatchEnabled: true } } });

  const pid3 = await waitFor(
    () => {
      if (!fs.existsSync(lockPath)) return 0;
      const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      return Number(meta?.pid) > 0 && isPidAlive(meta.pid) ? Number(meta.pid) : 0;
    },
    { timeoutMs: 8000, message: 'multi-window standalone Sidecar did not start' }
  );

  await mcp3.close();
  await sleep(300);
  assert.equal(isPidAlive(pid3), true, 'closing one owner while #4 remains open must keep Sidecar alive');
  assert.equal(sidecarLifecyclePaused(dataDir), false, 'non-last owner exit must not set sidecar.lifecycle.paused');

  await mcp4.close();
  await waitFor(() => !isPidAlive(pid3), { timeoutMs: 6000, message: 'closing last owner #4 must stop Sidecar' });
  assert.equal(sidecarLifecyclePaused(dataDir), true);

  // Manual user pause (sidecar.paused) must still block auto-start across Thin Client restart + self-revoke.
  const manualDir = makeTmpDir(t, 'gtd-s3-j3-manual-pause-');
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      controlServer: { enabled: false },
      controlClient: { discoveryMode: 'manual', manualUrl: center.srv.url, expectedPubKeyFp: center.center.pubKeyFp },
      repos: [],
      subscriptions: [],
    },
    path.join(manualDir, 'config.json')
  );
  setSidecarLifecyclePaused(manualDir, true);
  setSidecarPaused(manualDir, true);
  const mcpManual = startMcpStdioClient(t, {
    dataDir: manualDir,
    hostId: 'codex',
    extraEnv: { GTD_NO_SIDECAR_AUTOSTART: '0' },
  });
  await mcpManual.init();
  await mcpManual.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } });
  await mcpManual.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_save_config', params: { dispatchEnabled: true } } });
  await sleep(600);
  assert.equal(sidecarLifecyclePaused(manualDir), false, 'lifecycle pause cleared on standalone return');
  assert.equal(sidecarPaused(manualDir), true, 'manual sidecar.paused must stay preserved');
  assert.equal(fs.existsSync(path.join(manualDir, 'sidecar.lock')), false, 'manual pause must keep Sidecar stopped');
  await mcpManual.close();
});

test('Judge-4 (AC-Pos-1): ui_control_pair_accept reconciles verified host-managed Sidecar that self-exits during detach without masking spoofed or standalone locks', async (t) => {
  const center = await createCenterServer(t, { repos: [] });

  // 4a: Verified host-managed daemon exits via thin_client_mode during a 3.5s detachThinClient -> attempted=false, stopped=true, reason='already_exited'.
  const exitDir = makeTmpDir(t, 'gtd-s3-j4-self-exit-');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    path.join(exitDir, 'config.json')
  );
  const daemon = await startRealHostManagedDaemon(t, exitDir);
  const voucher = await center.createPairingCode();
  const harness = createActionHarness(t, {
    dataDir: exitDir,
    hostId: 'codex',
    detachThinClient: async () => {
      await sleep(3600);
    },
  });
  const pairRes = await harness.callAction('ui_control_pair_accept', { pairingCode: voucher.pairingCode });
  assert.equal(pairRes.body?.ok, true, pairRes.text);
  assert.equal(isPidAlive(daemon.pid), false, 'daemon should have self-exited during 3.6s detach');
  assert.equal(pairRes.body?.localSidecarStop?.attempted, false, 'truthful attempted=false when stop ran after self-exit');
  assert.equal(pairRes.body?.localSidecarStop?.stopped, true, 'verified pre-pair instance that self-exited must report stopped=true');
  assert.equal(pairRes.body?.localSidecarStop?.reason, 'already_exited');
  assert.equal(pairRes.body?.localSidecarStop?.pid, daemon.pid);

  // 4b: Spoofed non-sidecar live process in sidecar.lock must NOT be reported as stopped=true (negative control).
  const spoofDir = makeTmpDir(t, 'gtd-s3-j4-spoof-');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    path.join(spoofDir, 'config.json')
  );
  const spoofChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
  onCleanup(t, async () => {
    if (spoofChild.exitCode === null && spoofChild.signalCode === null) {
      try {
        process.kill(spoofChild.pid, 'SIGKILL');
      } catch (err) {
        if (err?.code !== 'ESRCH') throw err;
      }
    }
  });
  const spoofLock = acquireManagedSidecarLock(path.join(spoofDir, 'sidecar.lock'), {
    pid: spoofChild.pid,
    dataDir: spoofDir,
    startedAt: Date.now(),
    mode: 'host-managed',
  });
  onCleanup(t, () => releaseManagedSidecarLock(spoofLock));
  const spoofVoucher = await center.createPairingCode();
  const spoofHarness = createActionHarness(t, { dataDir: spoofDir, hostId: 'codex' });
  const spoofRes = await spoofHarness.callAction('ui_control_pair_accept', { pairingCode: spoofVoucher.pairingCode });
  assert.equal(spoofRes.body?.ok, true, spoofRes.text);
  assert.equal(spoofRes.body?.localSidecarStop?.stopped, false, 'spoofed non-sidecar process must not report stopped=true');
  assert.equal(spoofRes.body?.localSidecarStop?.reason, 'not_sidecar_process');
  assert.equal(isPidAlive(spoofChild.pid), true, 'spoofed process must receive 0 signals');
});

function isProcessExitedOrZombie(pid) {
  if (!isPidAlive(pid)) return true;
  if (process.platform === 'win32') return false;
  try {
    const stat = execFileSync('ps', ['-p', String(pid), '-o', 'stat='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return stat.startsWith('Z');
  } catch {
    return true;
  }
}

function writePauseAfterPairLockPreload(dir, { configPath, markerPath }) {
  const preloadPath = path.join(dir, 'pause-after-pair-lock.mjs');
  const lockPath = path.join(path.dirname(configPath), '.config.lock');
  fs.writeFileSync(
    preloadPath,
    [
      `import fs from 'node:fs';`,
      `import module from 'node:module';`,
      `const isDaemon = process.argv.some((a) => String(a || '').includes('daemon.mjs'));`,
      `if (!isDaemon) {`,
      `  const cfgPath = ${JSON.stringify(configPath)};`,
      `  const lockPath = ${JSON.stringify(lockPath)};`,
      `  const markerPath = ${JSON.stringify(markerPath)};`,
      `  let pausedOnce = false;`,
      `  const origRmSync = fs.rmSync.bind(fs);`,
      `  fs.rmSync = (target, opts) => {`,
      `    const res = origRmSync(target, opts);`,
      `    if (!pausedOnce && String(target) === lockPath && fs.existsSync(cfgPath)) {`,
      `      try {`,
      `        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));`,
      `        if (String(parsed?.controlClient?.manualUrl || '').trim()) {`,
      `          pausedOnce = true;`,
      `          fs.writeFileSync(markerPath, String(process.pid));`,
      `          process.kill(process.pid, 'SIGSTOP');`,
      `        }`,
      `      } catch {}`,
      `    }`,
      `    return res;`,
      `  };`,
      `  module.syncBuiltinESMExports();`,
      `}`,
    ].join('\n'),
    'utf8'
  );
  return preloadPath;
}

test('Judge-5a: concurrent B self-revoke + dispatchEnabled=true after A releases .config.lock keeps B PID/lock/heartbeat alive when A started with live host-managed Sidecar', async (t) => {
  const center = await createCenterServer(t, { repos: [] });
  const dataDir = makeTmpDir(t, 'gtd-s3-j5a-conc-');
  const cfgPath = path.join(dataDir, 'config.json');
  const lockPath = path.join(dataDir, 'sidecar.lock');
  const markerPath = path.join(dataDir, 'mcp-a-paused.txt');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    cfgPath
  );

  const preloadPath = writePauseAfterPairLockPreload(dataDir, { configPath: cfgPath, markerPath });
  const baseNodeOpts = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
  const mcpA = startMcpStdioClient(t, {
    dataDir,
    hostId: 'codex',
    extraEnv: {
      GTD_NO_SIDECAR_AUTOSTART: '0',
      NODE_OPTIONS: `${baseNodeOpts}--import ${pathToFileURL(preloadPath).href}`,
    },
  });
  onCleanup(t, () => {
    try {
      process.kill(mcpA.pid, 'SIGCONT');
    } catch (err) {
      if (err?.code !== 'ESRCH') throw err;
    }
  });
  await mcpA.init();

  const pidA = await waitFor(
    () => {
      if (!fs.existsSync(lockPath)) return 0;
      const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const hb = readHeartbeat(dataDir);
      return Number(meta?.pid) > 0 && isPidAlive(meta.pid) && hb?.running === true && Number(hb?.lastTickAt || 0) > 0
        ? Number(meta.pid)
        : 0;
    },
    { timeoutMs: 8000, message: 'Window A must start initial host-managed Sidecar' }
  );

  const voucher = await center.createPairingCode();
  const pairAPromise = mcpA.rpc('tools/call', {
    name: 'ui_action',
    arguments: { action: 'ui_control_pair_accept', params: { pairingCode: voucher.pairingCode } },
  });

  await waitFor(() => fs.existsSync(markerPath), {
    timeoutMs: 8000,
    message: 'Window A must pause right after saving config and releasing .config.lock',
  });

  // Wait for initial PID A to exit via thin_client_mode and lock to clear (allowing POSIX zombie while mcpA is SIGSTOPped).
  await waitFor(
    () =>
      isProcessExitedOrZombie(pidA) &&
      !fs.existsSync(lockPath) &&
      readHeartbeat(dataDir)?.stoppedReason === 'thin_client_mode',
    {
      timeoutMs: 8000,
      message: 'Original Sidecar PID A should self-exit before Window B revokes',
    }
  );

  // Window B opens on the same dataDir, revokes Thin Client pairing, and re-enables dispatch.
  const mcpB = startMcpStdioClient(t, {
    dataDir,
    hostId: 'codex',
    extraEnv: { GTD_NO_SIDECAR_AUTOSTART: '0' },
  });
  await mcpB.init();

  const revB = parseToolPayload(
    await mcpB.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_self_revoke', params: {} },
    })
  );
  assert.equal(revB.body?.ok, true, revB.text);
  assert.equal(loadConfig(cfgPath).controlClient?.manualUrl, '');

  const saveB = parseToolPayload(
    await mcpB.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_save_config', params: { dispatchEnabled: true } },
    })
  );
  assert.notEqual(saveB.raw?.isError, true, saveB.text);

  const pidB = await waitFor(
    () => {
      if (!fs.existsSync(lockPath)) return 0;
      const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const hb = readHeartbeat(dataDir);
      return Number(meta?.pid) > 0 &&
        Number(meta.pid) !== pidA &&
        isPidAlive(meta.pid) &&
        hb?.running === true &&
        Number(hb?.pid) === Number(meta.pid) &&
        Number(hb?.lastTickAt || 0) > 0
        ? Number(meta.pid)
        : 0;
    },
    { timeoutMs: 8000, message: 'Window B must start new Sidecar PID B with live heartbeat' }
  );

  // Resume Window A and verify A neither signals B nor claims B as cleanup target.
  process.kill(mcpA.pid, 'SIGCONT');
  const pairARes = parseToolPayload(await pairAPromise);
  assert.equal(pairARes.body?.ok, true, pairARes.text);
  assert.equal(pairARes.body?.localSidecarStop?.attempted, false);
  assert.equal(pairARes.body?.localSidecarStop?.stopped, true);
  assert.equal(pairARes.body?.localSidecarStop?.reason, 'already_exited');
  assert.equal(pairARes.body?.localSidecarStop?.pid, pidA);
  assert.notEqual(pairARes.body?.localSidecarStop?.pid, pidB);

  await sleep(300);
  assert.equal(isPidAlive(pidB), true, 'Window B Sidecar PID must stay alive after Window A resumes');
  const lockAfter = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(Number(lockAfter?.pid), pidB, 'sidecar.lock must continue pointing to Window B PID');
  const hbAfter = readHeartbeat(dataDir);
  assert.equal(hbAfter?.running, true);
  assert.equal(Number(hbAfter?.pid), pidB);
  const cfgAfter = loadConfig(cfgPath);
  assert.equal(cfgAfter.dispatchEnabled, true);
  assert.equal(cfgAfter.controlClient?.manualUrl, '');

  await mcpB.close();
  await mcpA.close();
});

test('Judge-5b: concurrent B self-revoke + dispatchEnabled=true after A releases .config.lock keeps B PID/lock/heartbeat alive when A started with no_lock', async (t) => {
  const center = await createCenterServer(t, { repos: [] });
  const dataDir = makeTmpDir(t, 'gtd-s3-j5b-nolock-');
  const cfgPath = path.join(dataDir, 'config.json');
  const lockPath = path.join(dataDir, 'sidecar.lock');
  const markerPath = path.join(dataDir, 'mcp-a-nolock-paused.txt');
  saveConfig(
    { version: 1, dispatchEnabled: false, pollIntervalSec: 300, repos: [], subscriptions: [] },
    cfgPath
  );

  const preloadPath = writePauseAfterPairLockPreload(dataDir, { configPath: cfgPath, markerPath });
  const baseNodeOpts = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
  const mcpA = startMcpStdioClient(t, {
    dataDir,
    hostId: 'codex',
    extraEnv: {
      GTD_NO_SIDECAR_AUTOSTART: '0',
      NODE_OPTIONS: `${baseNodeOpts}--import ${pathToFileURL(preloadPath).href}`,
    },
  });
  onCleanup(t, () => {
    try {
      process.kill(mcpA.pid, 'SIGCONT');
    } catch (err) {
      if (err?.code !== 'ESRCH') throw err;
    }
  });
  await mcpA.init();
  assert.equal(fs.existsSync(lockPath), false, 'initial state must have no sidecar.lock');

  const voucher = await center.createPairingCode();
  const pairAPromise = mcpA.rpc('tools/call', {
    name: 'ui_action',
    arguments: { action: 'ui_control_pair_accept', params: { pairingCode: voucher.pairingCode } },
  });

  await waitFor(() => fs.existsSync(markerPath), {
    timeoutMs: 8000,
    message: 'Window A must pause right after releasing .config.lock',
  });

  const mcpB = startMcpStdioClient(t, {
    dataDir,
    hostId: 'codex',
    extraEnv: { GTD_NO_SIDECAR_AUTOSTART: '0' },
  });
  await mcpB.init();

  const revB = parseToolPayload(
    await mcpB.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_self_revoke', params: {} },
    })
  );
  assert.equal(revB.body?.ok, true, revB.text);
  const saveB = parseToolPayload(
    await mcpB.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_save_config', params: { dispatchEnabled: true } },
    })
  );
  assert.notEqual(saveB.raw?.isError, true, saveB.text);

  const pidB = await waitFor(
    () => {
      if (!fs.existsSync(lockPath)) return 0;
      const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const hb = readHeartbeat(dataDir);
      return Number(meta?.pid) > 0 &&
        isPidAlive(meta.pid) &&
        hb?.running === true &&
        Number(hb?.pid) === Number(meta.pid) &&
        Number(hb?.lastTickAt || 0) > 0
        ? Number(meta.pid)
        : 0;
    },
    { timeoutMs: 8000, message: 'Window B must start new Sidecar PID B from no-lock initial state' }
  );

  process.kill(mcpA.pid, 'SIGCONT');
  const pairARes = parseToolPayload(await pairAPromise);
  assert.equal(pairARes.body?.ok, true, pairARes.text);
  assert.equal(pairARes.body?.localSidecarStop?.attempted, false);
  assert.equal(pairARes.body?.localSidecarStop?.stopped, false);
  assert.equal(pairARes.body?.localSidecarStop?.reason, 'config_changed');
  assert.equal(pairARes.body?.localSidecarStop?.pid, undefined);

  await sleep(300);
  assert.equal(isPidAlive(pidB), true, 'Window B Sidecar PID must remain alive');
  const lockAfter = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(Number(lockAfter?.pid), pidB);
  const hbAfter = readHeartbeat(dataDir);
  assert.equal(hbAfter?.running, true);
  assert.equal(Number(hbAfter?.pid), pidB);
  const cfgAfter = loadConfig(cfgPath);
  assert.equal(cfgAfter.dispatchEnabled, true);
  assert.equal(cfgAfter.controlClient?.manualUrl, '');

  await mcpB.close();
  await mcpA.close();
});

test('Judge-5c: delayed detachThinClient with real Sidecar replacement protects replacement PID (even on same-center re-pair) and keeps standalone-control 0 signals', async (t) => {
  const center = await createCenterServer(t, { repos: [] });

  // 5c-1: Old daemonA self-exits during detachThinClient; B revokes, starts daemonB, and even if config is re-paired to same Center,
  // expectedInstance prevents old pair_accept from signaling daemonB.
  const dir1 = makeTmpDir(t, 'gtd-s3-j5c-replace-');
  const cfgPath1 = path.join(dir1, 'config.json');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    cfgPath1
  );
  const daemonA = await startRealHostManagedDaemon(t, dir1);
  let daemonB = null;
  const voucher1 = await center.createPairingCode();
  const harness1 = createActionHarness(t, {
    dataDir: dir1,
    hostId: 'codex',
    detachThinClient: async () => {
      await waitFor(() => !isPidAlive(daemonA.pid) && !fs.existsSync(daemonA.lockPath), {
        timeoutMs: 6000,
        message: 'daemonA should self-exit during detachThinClient',
      });
      // Simulate Window B revoking, starting daemonB, and even another window re-pairing to same Center.
      const cur = loadConfig(cfgPath1);
      saveConfig(
        {
          ...cur,
          dispatchEnabled: true,
          controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '' },
        },
        cfgPath1
      );
      daemonB = await startRealHostManagedDaemon(t, dir1);
      saveConfig(cur, cfgPath1);
    },
  });
  const res1 = await harness1.callAction('ui_control_pair_accept', { pairingCode: voucher1.pairingCode });
  assert.equal(res1.body?.ok, true, res1.text);
  assert.ok(daemonB && daemonB.pid !== daemonA.pid);
  assert.equal(isPidAlive(daemonB.pid), true, 'replacement daemonB must receive 0 signals due to expectedInstance');
  assert.equal(res1.body?.localSidecarStop?.attempted, false);
  assert.equal(res1.body?.localSidecarStop?.stopped, true);
  assert.equal(res1.body?.localSidecarStop?.reason, 'already_exited');
  assert.equal(res1.body?.localSidecarStop?.pid, daemonA.pid);

  // 5c-2: standalone-control active during detachThinClient; B revokes and starts daemonC -> 0 signals to both standalone-control and daemonC.
  const dir2 = makeTmpDir(t, 'gtd-s3-j5c-standalone-');
  const cfgPath2 = path.join(dir2, 'config.json');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    cfgPath2
  );
  const trap = await startStandaloneTrapProcess(t, dir2);
  const voucher2 = await center.createPairingCode();
  const harness2 = createActionHarness(t, {
    dataDir: dir2,
    hostId: 'codex',
    detachThinClient: async () => {
      const cur = loadConfig(cfgPath2);
      saveConfig(
        {
          ...cur,
          dispatchEnabled: true,
          controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '' },
        },
        cfgPath2
      );
    },
  });
  const res2 = await harness2.callAction('ui_control_pair_accept', { pairingCode: voucher2.pairingCode });
  assert.equal(res2.body?.ok, true, res2.text);
  assert.equal(res2.body?.standaloneControlActive, true);
  assert.equal(res2.body?.localSidecarStop?.attempted, false);
  assert.equal(res2.body?.localSidecarStop?.stopped, false);
  assert.equal(res2.body?.localSidecarStop?.reason, 'mode_skipped');
  assert.equal(res2.body?.localSidecarStop?.pid, trap.pid);
  assert.equal(isPidAlive(trap.pid), true);
  assert.deepEqual(trap.readSignals(), []);
});

function writePauseAfterConnectPreload(dir, { markerPath, signalLogPath }) {
  const preloadPath = path.join(dir, 'pause-after-connect.mjs');
  const mcpModUrl = import.meta.resolve('@modelcontextprotocol/sdk/server/mcp.js');
  fs.writeFileSync(
    preloadPath,
    [
      `import fs from 'node:fs';`,
      `import { McpServer } from ${JSON.stringify(mcpModUrl)};`,
      `const isDaemon = process.argv.some((a) => String(a || '').includes('daemon.mjs'));`,
      `if (!isDaemon) {`,
      `  const markerPath = ${JSON.stringify(markerPath)};`,
      `  const signalLogPath = ${JSON.stringify(signalLogPath)};`,
      `  const origKill = process.kill.bind(process);`,
      `  process.kill = (pid, sig = 'SIGTERM') => {`,
      `    if (Number(pid) !== process.pid && sig !== 0 && sig !== '0') {`,
      `      fs.appendFileSync(signalLogPath, JSON.stringify({ pid: Number(pid), sig: String(sig) }) + '\\n');`,
      `    }`,
      `    return origKill(pid, sig);`,
      `  };`,
      `  let pausedOnce = false;`,
      `  const origConnect = McpServer.prototype.connect;`,
      `  McpServer.prototype.connect = async function (...connectArgs) {`,
      `    const res = await origConnect.apply(this, connectArgs);`,
      `    if (!pausedOnce) {`,
      `      pausedOnce = true;`,
      `      fs.writeFileSync(markerPath, String(process.pid));`,
      `      origKill(process.pid, 'SIGSTOP');`,
      `    }`,
      `    return res;`,
      `  };`,
      `}`,
    ].join('\n'),
    'utf8'
  );
  return preloadPath;
}

function readLoggedKillSignals(signalLogPath) {
  if (!fs.existsSync(signalLogPath)) return [];
  return fs
    .readFileSync(signalLogPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('Judge-6a: Thin Client boot cleanup pausing right after McpServer.connect keeps B standalone Sidecar PID/lock/heartbeat alive (0 signals) + normal-order control', async (t) => {
  const center = await createCenterServer(t, { repos: [] });

  // 6a-1: Concurrent race — A reads Thin Client bootCfg, pauses right after McpServer.connect;
  // B self-revokes and enables dispatch -> pidB starts; A resumes and must send 0 signals to pidB.
  const dataDir = makeTmpDir(t, 'gtd-s3-j6a-race-');
  const cfgPath = path.join(dataDir, 'config.json');
  const lockPath = path.join(dataDir, 'sidecar.lock');
  const markerPath = path.join(dataDir, 'mcp-a-connect-paused.txt');
  const signalLogPath = path.join(dataDir, 'mcp-a-signals.jsonl');
  saveConfig(
    { version: 1, dispatchEnabled: false, pollIntervalSec: 300, repos: [], subscriptions: [] },
    cfgPath
  );

  const mcpB = startMcpStdioClient(t, {
    dataDir,
    hostId: 'codex',
    extraEnv: { GTD_NO_SIDECAR_AUTOSTART: '0' },
  });
  await mcpB.init();
  const voucher = await center.createPairingCode();
  const pairB = parseToolPayload(
    await mcpB.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_pair_accept', params: { pairingCode: voucher.pairingCode } },
    })
  );
  assert.equal(pairB.body?.ok, true, pairB.text);
  assert.equal(fs.existsSync(lockPath), false, 'initial Thin Client state must have no sidecar.lock');

  const preloadPath = writePauseAfterConnectPreload(dataDir, { markerPath, signalLogPath });
  const baseNodeOpts = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
  const mcpA = startMcpStdioClient(t, {
    dataDir,
    hostId: 'codex',
    extraEnv: {
      GTD_NO_SIDECAR_AUTOSTART: '0',
      NODE_OPTIONS: `${baseNodeOpts}--import ${pathToFileURL(preloadPath).href}`,
    },
  });
  onCleanup(t, () => {
    try {
      process.kill(mcpA.pid, 'SIGCONT');
    } catch (err) {
      if (err?.code !== 'ESRCH') throw err;
    }
  });

  await waitFor(() => fs.existsSync(markerPath), {
    timeoutMs: 8000,
    message: 'Window A must pause right after McpServer.connect completes',
  });
  assert.equal(fs.existsSync(lockPath), false, 'still no sidecar.lock while A is paused');

  const revB = parseToolPayload(
    await mcpB.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_self_revoke', params: {} },
    })
  );
  assert.equal(revB.body?.ok, true, revB.text);
  const saveB = parseToolPayload(
    await mcpB.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_save_config', params: { dispatchEnabled: true } },
    })
  );
  assert.notEqual(saveB.raw?.isError, true, saveB.text);

  const pidB = await waitFor(
    () => {
      if (!fs.existsSync(lockPath)) return 0;
      const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const hb = readHeartbeat(dataDir);
      return Number(meta?.pid) > 0 &&
        isPidAlive(meta.pid) &&
        hb?.running === true &&
        Number(hb?.pid) === Number(meta.pid) &&
        Number(hb?.lastTickAt || 0) > 0
        ? Number(meta.pid)
        : 0;
    },
    { timeoutMs: 8000, message: 'Window B must start standalone Sidecar pidB with live heartbeat' }
  );

  // Resume Window A and complete initialize.
  process.kill(mcpA.pid, 'SIGCONT');
  await mcpA.init();
  await sleep(600);

  assert.equal(isPidAlive(pidB), true, 'Window B Sidecar pidB must stay alive after Window A resumes');
  const lockAfter = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(Number(lockAfter?.pid), pidB, 'sidecar.lock must continue pointing to pidB');
  const hbAfter = readHeartbeat(dataDir);
  assert.equal(hbAfter?.running, true);
  assert.equal(Number(hbAfter?.pid), pidB);
  const cfgAfter = loadConfig(cfgPath);
  assert.equal(cfgAfter.dispatchEnabled, true);
  assert.equal(cfgAfter.controlClient?.manualUrl, '');
  const signalsToB = readLoggedKillSignals(signalLogPath).filter((s) => s.pid === pidB);
  assert.deepEqual(signalsToB, [], 'Window A must send 0 signals to Window B Sidecar pidB');

  process.kill(mcpA.pid, 'SIGTERM');
  await waitFor(() => !isPidAlive(mcpA.pid), { timeoutMs: 4000, message: 'Window A must exit on SIGTERM' });
  await sleep(300);
  assert.equal(isPidAlive(pidB), true, 'closing A while B stays open keeps pidB alive');
  await mcpB.close();
  await waitFor(() => !isPidAlive(pidB), { timeoutMs: 6000, message: 'closing last owner B stops pidB' });

  // 6a-2: Normal-order control — A completes initialize before B revokes & enables dispatch.
  const ctrlDir = makeTmpDir(t, 'gtd-s3-j6a-ctrl-');
  const ctrlCfgPath = path.join(ctrlDir, 'config.json');
  const ctrlLockPath = path.join(ctrlDir, 'sidecar.lock');
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      pollIntervalSec: 300,
      repos: [],
      subscriptions: [],
      controlClient: { discoveryMode: 'manual', manualUrl: center.srv.url, expectedPubKeyFp: center.center.pubKeyFp },
    },
    ctrlCfgPath
  );
  const ctrlMcpA = startMcpStdioClient(t, {
    dataDir: ctrlDir,
    hostId: 'codex',
    extraEnv: { GTD_NO_SIDECAR_AUTOSTART: '0' },
  });
  const ctrlMcpB = startMcpStdioClient(t, {
    dataDir: ctrlDir,
    hostId: 'codex',
    extraEnv: { GTD_NO_SIDECAR_AUTOSTART: '0' },
  });
  await ctrlMcpA.init();
  await ctrlMcpB.init();
  const ctrlRev = parseToolPayload(
    await ctrlMcpB.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_self_revoke', params: {} },
    })
  );
  assert.equal(ctrlRev.body?.ok, true, ctrlRev.text);
  await ctrlMcpB.rpc('tools/call', {
    name: 'ui_action',
    arguments: { action: 'ui_save_config', params: { dispatchEnabled: true } },
  });
  const ctrlPidB = await waitFor(
    () => {
      if (!fs.existsSync(ctrlLockPath)) return 0;
      const meta = JSON.parse(fs.readFileSync(ctrlLockPath, 'utf8'));
      const hb = readHeartbeat(ctrlDir);
      return Number(meta?.pid) > 0 &&
        isPidAlive(meta.pid) &&
        hb?.running === true &&
        Number(hb?.pid) === Number(meta.pid) &&
        Number(hb?.lastTickAt || 0) > 0
        ? Number(meta.pid)
        : 0;
    },
    { timeoutMs: 8000, message: 'normal-order control Sidecar did not start' }
  );
  await sleep(400);
  assert.equal(isPidAlive(ctrlPidB), true);
  assert.equal(Number(JSON.parse(fs.readFileSync(ctrlLockPath, 'utf8')).pid), ctrlPidB);
  assert.equal(readHeartbeat(ctrlDir)?.running, true);
  await ctrlMcpA.close();
  await ctrlMcpB.close();
});

test('Judge-6b: Thin Client boot cleanup protects replacement PID (even on same-center re-pair) and pairing changes during McpServer.connect', async (t) => {
  const center1 = await createCenterServer(t, { repos: [] });
  const center2 = await createCenterServer(t, { repos: [], clusterId: 'cluster-slice3-other' });

  // 6b-1: Initial orphaned host-managed daemonA exists at boot; during McpServer.connect, daemonA exits,
  // replacement daemonB starts, and config is re-paired to SAME Center 1 -> expectedInstance prevents A from signaling daemonB.
  const replaceDir = makeTmpDir(t, 'gtd-s3-j6b-replace-');
  const replaceCfgPath = path.join(replaceDir, 'config.json');
  const replaceMarker = path.join(replaceDir, 'mcp-a-replace-paused.txt');
  const replaceSignalLog = path.join(replaceDir, 'mcp-a-replace-signals.jsonl');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    replaceCfgPath
  );
  const daemonA = await startRealHostManagedDaemon(t, replaceDir);
  const center1ThinCfg = {
    version: 1,
    dispatchEnabled: false,
    pollIntervalSec: 300,
    repos: [],
    subscriptions: [],
    controlClient: { discoveryMode: 'manual', manualUrl: center1.srv.url, expectedPubKeyFp: center1.center.pubKeyFp },
  };
  saveConfig(center1ThinCfg, replaceCfgPath);

  const preloadReplace = writePauseAfterConnectPreload(replaceDir, {
    markerPath: replaceMarker,
    signalLogPath: replaceSignalLog,
  });
  const baseNodeOpts = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
  const mcpReplace = startMcpStdioClient(t, {
    dataDir: replaceDir,
    hostId: 'codex',
    extraEnv: {
      GTD_NO_SIDECAR_AUTOSTART: '0',
      NODE_OPTIONS: `${baseNodeOpts}--import ${pathToFileURL(preloadReplace).href}`,
    },
  });
  onCleanup(t, () => {
    try {
      process.kill(mcpReplace.pid, 'SIGCONT');
    } catch (err) {
      if (err?.code !== 'ESRCH') throw err;
    }
  });
  await waitFor(() => fs.existsSync(replaceMarker), {
    timeoutMs: 8000,
    message: 'mcpReplace must pause right after McpServer.connect',
  });

  await waitFor(() => !isPidAlive(daemonA.pid) && !fs.existsSync(daemonA.lockPath), {
    timeoutMs: 6000,
    message: 'daemonA must exit via thin_client_mode before daemonB starts',
  });
  saveConfig(
    {
      version: 1,
      dispatchEnabled: true,
      pollIntervalSec: 300,
      repos: [],
      subscriptions: [],
      controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '' },
    },
    replaceCfgPath
  );
  const daemonB = await startRealHostManagedDaemon(t, replaceDir);
  // Re-apply Center 1 pairing so config ownership still matches Center 1, testing expectedInstance pinning.
  saveConfig(center1ThinCfg, replaceCfgPath);

  process.kill(mcpReplace.pid, 'SIGCONT');
  await mcpReplace.init();
  await sleep(400);
  const replaceSignals = readLoggedKillSignals(replaceSignalLog);
  assert.deepEqual(
    replaceSignals.filter((s) => s.pid === daemonB.pid),
    [],
    'replacement daemonB must receive 0 signals from Window A boot cleanup even on same-center re-pair'
  );
  await mcpReplace.close();

  // 6b-2: Pairing changes to Center 2 during McpServer.connect while old orphaned daemonC is still alive ->
  // ownsThinClientPairing detects Center 2 !== Center 1 and sends 0 signals.
  const rebindDir = makeTmpDir(t, 'gtd-s3-j6b-rebind-');
  const rebindCfgPath = path.join(rebindDir, 'config.json');
  const rebindMarker = path.join(rebindDir, 'mcp-a-rebind-paused.txt');
  const rebindSignalLog = path.join(rebindDir, 'mcp-a-rebind-signals.jsonl');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    rebindCfgPath
  );
  const daemonC = await startRealHostManagedDaemon(t, rebindDir);
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      pollIntervalSec: 300,
      repos: [],
      subscriptions: [],
      controlClient: { discoveryMode: 'manual', manualUrl: center1.srv.url, expectedPubKeyFp: center1.center.pubKeyFp },
    },
    rebindCfgPath
  );
  const preloadRebind = writePauseAfterConnectPreload(rebindDir, {
    markerPath: rebindMarker,
    signalLogPath: rebindSignalLog,
  });
  const mcpRebind = startMcpStdioClient(t, {
    dataDir: rebindDir,
    hostId: 'codex',
    extraEnv: {
      GTD_NO_SIDECAR_AUTOSTART: '0',
      NODE_OPTIONS: `${baseNodeOpts}--import ${pathToFileURL(preloadRebind).href}`,
    },
  });
  onCleanup(t, () => {
    try {
      process.kill(mcpRebind.pid, 'SIGCONT');
    } catch (err) {
      if (err?.code !== 'ESRCH') throw err;
    }
  });
  await waitFor(() => fs.existsSync(rebindMarker), {
    timeoutMs: 8000,
    message: 'mcpRebind must pause right after McpServer.connect',
  });

  // Switch pairing from Center 1 to Center 2 before Window A resumes.
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      pollIntervalSec: 300,
      repos: [],
      subscriptions: [],
      controlClient: { discoveryMode: 'manual', manualUrl: center2.srv.url, expectedPubKeyFp: center2.center.pubKeyFp },
    },
    rebindCfgPath
  );

  process.kill(mcpRebind.pid, 'SIGCONT');
  await mcpRebind.init();
  await sleep(400);
  const rebindSignals = readLoggedKillSignals(rebindSignalLog);
  assert.deepEqual(
    rebindSignals.filter((s) => s.pid === daemonC.pid),
    [],
    'stale boot cleanup for Center 1 must send 0 signals when pairing changed to Center 2'
  );
  await mcpRebind.close();
});

test('Judge-6c: stopOrphanedManagedSidecarOnThinClient re-verifies config ownership before SIGKILL escalation', async (t) => {
  const dir = makeTmpDir(t, 'gtd-s3-j6c-sigkill-');
  const cfgPath = path.join(dir, 'config.json');
  const sigtermMarker = path.join(dir, 'sigterm-seen.txt');
  const sigkillLog = path.join(dir, 'sigkill-guard.txt');
  const preloadPath = path.join(dir, 'ignore-sigterm-once.mjs');
  fs.writeFileSync(
    preloadPath,
    [
      `import fs from 'node:fs';`,
      `const marker = ${JSON.stringify(sigtermMarker)};`,
      `const origOn = process.on.bind(process);`,
      `process.on = (ev, handler) => {`,
      `  if (ev === 'SIGTERM') {`,
      `    return origOn(ev, () => {`,
      `      fs.writeFileSync(marker, String(Date.now()));`,
      `    });`,
      `  }`,
      `  return origOn(ev, handler);`,
      `};`,
    ].join('\n'),
    'utf8'
  );
  saveConfig({ version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] }, cfgPath);
  const slowDaemon = await startRealHostManagedDaemon(t, dir, { nodeArgs: ['--import', preloadPath] });

  const thinCfg = {
    version: 1,
    dispatchEnabled: false,
    pollIntervalSec: 300,
    repos: [],
    subscriptions: [],
    controlClient: { discoveryMode: 'manual', manualUrl: TEST_UNREACHABLE_URL, expectedPubKeyFp: TEST_FP },
  };
  saveConfig(thinCfg, cfgPath);

  useDataDir(t, dir);
  const lifecycle = createManagedSidecarLifecycle({
    hostAdapter: getHostAdapter('codex'),
    pluginRoot: WORKTREE_ROOT,
  });
  const preSnapshot = lifecycle.captureThinClientBootSnapshot();
  assert.equal(preSnapshot?.verifiedInstance, null, 'boot snapshot must not perform synchronous ps verification');
  assert.equal(preSnapshot?.candidateInstance?.pid, slowDaemon.pid);

  const stopPromise = lifecycle.stopOrphanedManagedSidecarOnThinClient({
    expectedPairing: thinCfg.controlClient,
    preSnapshot,
    timeoutMs: 600,
  });

  await waitFor(() => fs.existsSync(sigtermMarker), {
    timeoutMs: 4000,
    message: 'slowDaemon must receive initial SIGTERM',
  });

  // Switch config back to standalone BEFORE SIGKILL escalation fires.
  await withConfigLock(
    async () => {
      saveConfig(
        {
          version: 1,
          dispatchEnabled: true,
          pollIntervalSec: 300,
          repos: [],
          subscriptions: [],
          controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '' },
        },
        cfgPath
      );
      fs.writeFileSync(sigkillLog, 'switched');
    },
    { configPath: cfgPath, timeoutMs: 4000 }
  );

  const stopRes = await stopPromise;
  assert.equal(stopRes?.stopped, false);
  assert.equal(stopRes?.reason, 'config_changed', `SIGKILL escalation must abort when config switched back to standalone: ${JSON.stringify(stopRes)}`);
  assert.equal(isPidAlive(slowDaemon.pid), true, 'slowDaemon must NOT receive SIGKILL after config changed to standalone');
});

function writeIgnoreSigtermPreload(dir, markerPath) {
  const preloadPath = path.join(dir, 'ignore-sigterm.mjs');
  fs.writeFileSync(
    preloadPath,
    [
      `import fs from 'node:fs';`,
      `const marker = ${JSON.stringify(markerPath)};`,
      `const origOn = process.on.bind(process);`,
      `process.on = (ev, handler) => {`,
      `  if (ev === 'SIGTERM') {`,
      `    return origOn(ev, () => {`,
      `      fs.writeFileSync(marker, String(Date.now()));`,
      `    });`,
      `  }`,
      `  return origOn(ev, handler);`,
      `};`,
    ].join('\n'),
    'utf8'
  );
  return preloadPath;
}

function createGatedPsWrapper(t, { dir, targetPid, gateOccurrence }) {
  const realPs = fs.existsSync('/bin/ps') ? '/bin/ps' : execFileSync('which', ['ps'], { encoding: 'utf8' }).trim();
  const wrapperBinDir = path.join(dir, 'ps-wrapper-bin');
  fs.mkdirSync(wrapperBinDir, { recursive: true });
  const countFile = path.join(dir, `ps-count-${gateOccurrence}.txt`);
  const enteredFile = path.join(dir, `ps-entered-${gateOccurrence}.txt`);
  const releaseFile = path.join(dir, `ps-release-${gateOccurrence}.txt`);
  const wrapperPath = path.join(wrapperBinDir, 'ps');
  // Linux inspects /proc/<pid>/cmdline first and only invokes `ps -p <pid> -o lstart=` unconditionally;
  // macOS always invokes `ps -ww -p <pid> -o command=` first.
  const matchCondition =
    process.platform === 'linux'
      ? 'if [ "$1" = "-p" ] && [ "$2" = "$TARGET_PID" ] && [ "$3" = "-o" ] && [ "$4" = "lstart=" ]; then'
      : 'if [ "$1" = "-ww" ] && [ "$2" = "-p" ] && [ "$3" = "$TARGET_PID" ] && [ "$4" = "-o" ] && [ "$5" = "command=" ]; then';
  fs.writeFileSync(
    wrapperPath,
    [
      '#!/bin/sh',
      `TARGET_PID=${JSON.stringify(String(targetPid))}`,
      `GATE_OCC=${JSON.stringify(String(gateOccurrence))}`,
      `COUNT_FILE=${JSON.stringify(countFile)}`,
      `ENTERED_FILE=${JSON.stringify(enteredFile)}`,
      `RELEASE_FILE=${JSON.stringify(releaseFile)}`,
      `REAL_PS=${JSON.stringify(realPs)}`,
      matchCondition,
      '  count=0',
      '  if [ -f "$COUNT_FILE" ]; then',
      '    count=$(cat "$COUNT_FILE")',
      '  fi',
      '  count=$((count + 1))',
      '  printf "%s\\n" "$count" > "$COUNT_FILE"',
      '  if [ "$count" = "$GATE_OCC" ]; then',
      '    : > "$ENTERED_FILE"',
      '    while [ ! -f "$RELEASE_FILE" ]; do',
      '      sleep 0.05',
      '    done',
      '  fi',
      'fi',
      'exec "$REAL_PS" "$@"',
    ].join('\n'),
    { mode: 0o755 }
  );
  onCleanup(t, () => {
    try {
      fs.writeFileSync(releaseFile, 'cleanup\n');
    } catch (err) {
      assert.equal(err?.code, 'ENOENT');
    }
  });
  return { wrapperBinDir, countFile, enteredFile, releaseFile };
}

test('AC-r2: slow 1st/2nd ps queries never block MCP initialize/tools/list or main event loop and cleanly stop orphaned Sidecar after release', { skip: process.platform === 'win32' }, async (t) => {
  // r2-1: Gate the 1st target ps query during real Thin Client MCP stdio boot; enter gate BEFORE initialize + tools/list.
  const dir1 = makeTmpDir(t, 'gtd-s3-r2-ps1-');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    path.join(dir1, 'config.json')
  );
  const daemon1 = await startRealHostManagedDaemon(t, dir1);
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      repos: [],
      subscriptions: [],
      controlClient: { discoveryMode: 'manual', manualUrl: TEST_UNREACHABLE_URL, expectedPubKeyFp: TEST_FP },
    },
    path.join(dir1, 'config.json')
  );
  const gate1 = createGatedPsWrapper(t, { dir: dir1, targetPid: daemon1.pid, gateOccurrence: 1 });
  const mcp1 = startMcpStdioClient(t, {
    dataDir: dir1,
    hostId: 'codex',
    extraEnv: { PATH: `${gate1.wrapperBinDir}:${process.env.PATH || ''}` },
  });
  try {
    await waitFor(() => fs.existsSync(gate1.enteredFile), {
      timeoutMs: 6000,
      message: 'background worker must enter gated 1st ps query',
    });
    assert.equal(fs.existsSync(gate1.releaseFile), false);
    assert.equal(isPidAlive(daemon1.pid), true, 'orphaned Sidecar stays alive while 1st ps query is gated');
    await mcp1.init();
    const tools1 = await mcp1.rpc('tools/list', {});
    assert.equal(tools1?.result?.tools?.length, 5, 'tools/list must return 5 tools while 1st ps query is gated');
    assert.equal(fs.existsSync(gate1.releaseFile), false, 'MCP initialize + tools/list must succeed BEFORE releasing gated 1st ps query');
    assert.equal(isPidAlive(daemon1.pid), true, 'orphaned Sidecar stays alive until gated 1st ps query is released');
  } finally {
    if (!fs.existsSync(gate1.releaseFile)) {
      fs.writeFileSync(gate1.releaseFile, 'release\n');
    }
  }
  await waitFor(() => !isPidAlive(daemon1.pid), {
    timeoutMs: 4000,
    message: 'orphaned Sidecar must be stopped by SIGTERM after releasing 1st ps query',
  });
  assert.equal(Number(fs.readFileSync(gate1.countFile, 'utf8').trim()), 1);
  assert.equal(readHeartbeat(dir1)?.stoppedReason, 'SIGTERM');
  assert.equal(sidecarPaused(dir1), false);
  await mcp1.close();

  // r2-2: Gate the 2nd target ps query during SIGKILL escalation on real MCP stdio boot; enter gate BEFORE initialize + tools/list.
  const dir2 = makeTmpDir(t, 'gtd-s3-r2-ps2-mcp-');
  saveConfig(
    { version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] },
    path.join(dir2, 'config.json')
  );
  const daemon2 = await startRealHostManagedDaemon(t, dir2);
  // Pause the verified live daemon with SIGSTOP so neither SIGTERM nor its 3s thin_client_mode loop exits before 5s SIGKILL escalation.
  process.kill(daemon2.pid, 'SIGSTOP');
  onCleanup(t, () => {
    try {
      process.kill(daemon2.pid, 'SIGCONT');
    } catch (err) {
      if (err?.code !== 'ESRCH') throw err;
    }
  });
  saveConfig(
    {
      version: 1,
      dispatchEnabled: false,
      repos: [],
      subscriptions: [],
      controlClient: { discoveryMode: 'manual', manualUrl: TEST_UNREACHABLE_URL, expectedPubKeyFp: TEST_FP },
    },
    path.join(dir2, 'config.json')
  );
  const gate2 = createGatedPsWrapper(t, { dir: dir2, targetPid: daemon2.pid, gateOccurrence: 2 });
  const mcp2 = startMcpStdioClient(t, {
    dataDir: dir2,
    hostId: 'codex',
    extraEnv: { PATH: `${gate2.wrapperBinDir}:${process.env.PATH || ''}` },
  });
  try {
    await waitFor(() => fs.existsSync(gate2.enteredFile), {
      timeoutMs: 12000,
      message: 'real MCP stdio SIGKILL escalation must enter gated 2nd ps query',
    });
    assert.equal(fs.existsSync(gate2.releaseFile), false);
    assert.equal(isPidAlive(daemon2.pid), true, 'daemon2 stays alive while 2nd ps query is gated');
    await mcp2.init();
    const tools2 = await mcp2.rpc('tools/list', {});
    assert.equal(tools2?.result?.tools?.length, 5, 'tools/list must return 5 tools while 2nd ps query is gated');
    assert.equal(fs.existsSync(gate2.releaseFile), false, 'MCP initialize + tools/list must succeed BEFORE releasing gated 2nd ps query');
    assert.equal(isPidAlive(daemon2.pid), true, 'daemon2 stays alive until gated 2nd ps query is released');
  } finally {
    if (!fs.existsSync(gate2.releaseFile)) {
      fs.writeFileSync(gate2.releaseFile, 'release\n');
    }
  }
  await waitFor(() => !isPidAlive(daemon2.pid), {
    timeoutMs: 4000,
    message: 'orphaned Sidecar must exit by SIGKILL after releasing gated 2nd ps query',
  });
  assert.equal(Number(fs.readFileSync(gate2.countFile, 'utf8').trim()), 2);
  assert.equal(sidecarPaused(dir2), false);
  await mcp2.close();

  // r2-3: Deterministic slow 2nd target ps query during SIGKILL escalation also verifies return receipt and main event loop.
  const dir2b = makeTmpDir(t, 'gtd-s3-r2-ps2-kill-');
  const cfgPath2b = path.join(dir2b, 'config.json');
  const sigtermMarker2b = path.join(dir2b, 'sigterm-seen.txt');
  const preload2b = writeIgnoreSigtermPreload(dir2b, sigtermMarker2b);
  saveConfig({ version: 1, dispatchEnabled: true, pollIntervalSec: 300, repos: [], subscriptions: [] }, cfgPath2b);
  const daemon2b = await startRealHostManagedDaemon(t, dir2b, { nodeArgs: ['--import', preload2b] });
  const thinCfg2b = {
    version: 1,
    dispatchEnabled: false,
    pollIntervalSec: 300,
    repos: [],
    subscriptions: [],
    controlClient: { discoveryMode: 'manual', manualUrl: TEST_UNREACHABLE_URL, expectedPubKeyFp: TEST_FP },
  };
  saveConfig(thinCfg2b, cfgPath2b);

  const gate2b = createGatedPsWrapper(t, { dir: dir2b, targetPid: daemon2b.pid, gateOccurrence: 2 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${gate2b.wrapperBinDir}:${prevPath || ''}`;
  onCleanup(t, () => {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  });

  useDataDir(t, dir2b);
  const lifecycle2b = createManagedSidecarLifecycle({
    hostAdapter: getHostAdapter('codex'),
    pluginRoot: WORKTREE_ROOT,
  });
  const snap2b = lifecycle2b.captureThinClientBootSnapshot();
  assert.equal(snap2b?.verifiedInstance, null);
  assert.equal(snap2b?.candidateInstance?.pid, daemon2b.pid);

  const stopPromise2b = lifecycle2b.stopOrphanedManagedSidecarOnThinClient({
    expectedPairing: thinCfg2b.controlClient,
    preSnapshot: snap2b,
    timeoutMs: 300,
  });
  try {
    await waitFor(() => fs.existsSync(sigtermMarker2b) && fs.existsSync(gate2b.enteredFile), {
      timeoutMs: 4000,
      message: 'SIGKILL escalation must enter gated 2nd ps query',
    });
    assert.equal(fs.existsSync(gate2b.releaseFile), false);
    assert.equal(isPidAlive(daemon2b.pid), true, 'daemon2b stays alive while 2nd ps query is gated');
    const tickStart = Date.now();
    await sleep(20);
    assert.ok(Date.now() - tickStart < 200, 'main event loop must remain unblocked while 2nd ps query is gated');
  } finally {
    if (!fs.existsSync(gate2b.releaseFile)) {
      fs.writeFileSync(gate2b.releaseFile, 'release\n');
    }
  }
  const stopRes2b = await stopPromise2b;
  assert.equal(stopRes2b?.stopped, true, `expected stopped after releasing 2nd ps: ${JSON.stringify(stopRes2b)}`);
  assert.equal(stopRes2b?.reason, 'stopped');
  assert.equal(isPidAlive(daemon2b.pid), false);
  assert.equal(sidecarPaused(dir2b), false);
});
