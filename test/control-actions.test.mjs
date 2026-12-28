import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createControlServer } from '../src/control/server.mjs';
import { registerControlActions } from '../src/server/actions/control.mjs';
import { watchManagedSidecar } from '../src/server/managed-sidecar.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { decodePairingCode } from '../src/shared/cluster/pairing.mjs';
import { loadConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import { acquireManagedSidecarLock, releaseManagedSidecarLock } from '../src/shared/hosts/sidecar-launcher.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const MCP_SERVER_PATH = path.join(WORKTREE_ROOT, 'src/server/mcp-server.mjs');
const CONTROL_ACTIONS = [
  'ui_control_server_toggle',
  'ui_control_pair_create',
  'ui_control_pair_accept',
  'ui_control_peers_list',
  'ui_control_peers_revoke',
];

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isSidecarDaemonPid(pid) {
  if (process.platform === 'win32') return true;
  try {
    const cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim();
    if (!cmd) return false;
    return cmd.includes('daemon.mjs');
  } catch {
    return false;
  }
}

async function stopSidecarFromLock(dataDir) {
  if (!dataDir) return { stopped: false, reason: 'missing_data_dir' };
  const lockPath = path.join(dataDir, 'sidecar.lock');
  if (!fs.existsSync(lockPath)) return { stopped: false, reason: 'no_lock' };
  let lockMeta = null;
  try {
    lockMeta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return { stopped: false, reason: 'invalid_json' };
  }
  if (!lockMeta || typeof lockMeta !== 'object') {
    return { stopped: false, reason: 'invalid_lock' };
  }
  const pid = Number(lockMeta.pid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return { stopped: false, reason: 'invalid_pid' };
  }
  if (typeof lockMeta.dataDir !== 'string' || !lockMeta.dataDir.trim()) {
    return { stopped: false, reason: 'missing_lock_data_dir' };
  }
  if (path.resolve(lockMeta.dataDir) !== path.resolve(dataDir)) {
    return { stopped: false, reason: 'data_dir_mismatch' };
  }
  const startedAt = Number(lockMeta.startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) {
    return { stopped: false, reason: 'missing_started_at' };
  }
  if (!isPidAlive(pid)) return { stopped: false, reason: 'not_alive', pid };
  if (!isSidecarDaemonPid(pid)) {
    return { stopped: false, reason: 'not_sidecar_process', pid };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if (err?.code === 'ESRCH') return { stopped: false, reason: 'not_alive', pid };
    throw err;
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 25));
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (err) {
      if (err?.code !== 'ESRCH') throw err;
    }
    const killDeadline = Date.now() + 1000;
    while (Date.now() < killDeadline && isPidAlive(pid)) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  assert.equal(isPidAlive(pid), false, `Managed daemon.mjs PID ${pid} for ${dataDir} must exit on cleanup`);
  return { stopped: true, pid };
}

const cleanupStacks = new WeakMap();

function onCleanup(t, fn) {
  let stack = cleanupStacks.get(t);
  if (!stack) {
    stack = [];
    cleanupStacks.set(t, stack);
    // Node's t.after runs in FIFO registration order; drain a per-test stack in LIFO
    // order so MCP clients and Sidecar locks stop before temporary directories are removed.
    t.after(async () => {
      while (stack.length > 0) {
        const cb = stack.pop();
        await cb();
      }
    });
  }
  stack.push(fn);
}

function makeTmpDir(t, prefix = 'gtd-ctrl-act-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onCleanup(t, async () => {
    await stopSidecarFromLock(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function parseToolPayload(rpcResponse) {
  assert.ok(rpcResponse && typeof rpcResponse === 'object', 'Expected RPC response');
  const result = rpcResponse.result ?? rpcResponse;
  const text = result?.content?.[0]?.text || '';
  let body = result?.structuredContent ?? null;
  if (!body && text) {
    try { body = JSON.parse(text); } catch { body = null; }
  }
  return { raw: result, text, body };
}

function startMcpStdioClient(t, { dataDir, hostId = 'antigravity', extraEnv = {} }) {
  const child = spawn(process.execPath, [MCP_SERVER_PATH], {
    cwd: WORKTREE_ROOT,
    env: {
      ...process.env,
      GTD_HOST_ID: hostId,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
      GTD_NO_SIDECAR_AUTOSTART: '1',
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  const pending = new Map();
  let nextId = 1;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });

  let closePromise = null;
  const close = () => {
    if (!closePromise) {
      closePromise = (async () => {
        await new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch (err) { assert.match(String(err?.code || err), /ESRCH|EPERM/); }
            resolve();
          }, 1500);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
          try { child.stdin.end(); child.kill('SIGTERM'); } catch { resolve(); }
        });
        await stopSidecarFromLock(dataDir);
      })();
    }
    return closePromise;
  };
  onCleanup(t, close);

  const rpc = (method, params = {}, timeoutMs = 15_000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout: ${method}`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  return {
    rpc,
    close,
    async init() {
      const res = await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'control-actions-test', version: '1.0.0' },
      });
      assert.ok(res.result, 'Expected initialize result');
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      return res;
    },
  };
}

function createInProcessControlRegistry(t, { dataDir, hostId = 'codex', startManagedSidecar, detachThinClient, listInterfacesFn } = {}) {
  closeSharedDb();
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  onCleanup(t, () => {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const hostAdapter = getHostAdapter(hostId);
  const sidecarWatch = { health: (_db, _cfg, cur) => cur, check: async () => {}, begin: () => {}, close: () => {} };
  const stateRuntime = createStateRuntime({ hostAdapter, sidecarWatch, slackOAuthManager: { getStatus: () => ({ status: 'idle' }) } });
  const handlers = new Map();
  registerControlActions(
    (name, meta, handler) => handlers.set(name, { meta, handler }),
    { hostAdapter, startManagedSidecar, stateRuntime, detachThinClient, listInterfacesFn }
  );
  const callAction = async (name, params = {}) => {
    const entry = handlers.get(name);
    assert.ok(entry, `Missing action ${name}`);
    const parsed = (await import('zod')).z.object(entry.meta.inputSchema || {}).parse(params);
    return parseToolPayload(await entry.handler(parsed, {}));
  };
  return { handlers, callAction, stateRuntime, hostAdapter };
}

async function createCenterServer(t, { repos = [], clusterId = 'cluster-act-01', epoch = 1 } = {}) {
  const centerDir = makeTmpDir(t, 'gtd-center-');
  const db = new DispatchDb(path.join(centerDir, 'dispatch.db'));
  onCleanup(t, () => db.close());
  const center = loadOrCreateNodeIdentity(centerDir);
  db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId, nowMs: Date.now() });
  if (epoch > 1) {
    db.conn.prepare('UPDATE cluster_state SET control_epoch = ? WHERE id = 1').run(epoch);
  }
  const configPath = path.join(centerDir, 'config.json');
  saveConfig({ version: 1, repos, subscriptions: [] }, configPath);
  const srv = await createControlServer({ db, identity: center, clusterId, host: '127.0.0.1', port: 0, configPath });
  onCleanup(t, () => srv.close());
  return { centerDir, db, center, configPath, srv };
}

test('AC-1 & AC-5: ui_control_server_toggle validates inputs, rejects standalone/native conflicts, handles EADDRINUSE, and prevents Thin Client lock-in', async (t) => {
  const dataDir = makeTmpDir(t, 'gtd-toggle-');
  const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
  onCleanup(t, () => db.close());
  const { callAction } = createInProcessControlRegistry(t, { dataDir, hostId: 'antigravity' });

  // AC-5: invalid parameters fail closed
  await assert.rejects(() => callAction('ui_control_server_toggle', { enabled: true, scope: 'local', host: '0.0.0.0' }), /Conflicting scope/);
  await assert.rejects(() => callAction('ui_control_server_toggle', { enabled: true, scope: 'lan', host: '127.0.0.1' }), /Conflicting scope/);
  await assert.rejects(() => callAction('ui_control_server_toggle', { enabled: true, scope: 'lan', host: '[::1]' }), /Conflicting scope/);
  await assert.rejects(() => callAction('ui_control_server_toggle', { enabled: true, scope: 'local', host: '[::]' }), /Conflicting scope/);
  await assert.rejects(() => callAction('ui_control_server_toggle', { enabled: true, host: 'https://127.0.0.1' }), /Invalid host/);
  await assert.rejects(() => callAction('ui_control_server_toggle', { enabled: true, host: '127.0.0.1%eth0' }), /Invalid host/);
  await assert.rejects(() => callAction('ui_control_server_toggle', { enabled: true, host: '[127.0.0.1]' }), /Invalid host/);
  await assert.rejects(() => callAction('ui_control_server_toggle', { enabled: true, host: '[::1' }), /Invalid host/);
  await assert.rejects(() => callAction('ui_control_server_toggle', { enabled: true, host: 'fe80::1%' }), /Invalid host/);
  await assert.rejects(() => callAction('ui_control_server_toggle', { enabled: true, port: 70_000 }), /Invalid port/);
  await assert.rejects(() => callAction('ui_control_server_toggle', { enabled: true, displayName: 'bad\u00b7name' }), /Invalid displayName/);
  await assert.rejects(() => callAction('ui_control_server_toggle', { enabled: true, displayName: 'bad\nname' }), /Invalid displayName/);
  await assert.rejects(() => callAction('ui_control_server_toggle', { enabled: true, displayName: 'x'.repeat(129) }), /exceeds 128/);

  // BLCK-1: bracketed IPv6 hosts normalize to unwrapped bindable addresses in config.json
  for (const [scope, rawHost, expectedHost] of [['local', '[::1]', '::1'], ['lan', '[::]', '::']]) {
    const normRes = await callAction('ui_control_server_toggle', { enabled: true, scope, host: rawHost });
    assert.equal(normRes.body?.code, 'SIDECAR_NOT_RUNNING');
    assert.equal(loadConfig(path.join(dataDir, 'config.json')).controlServer.host, expectedHost);
    const v6Srv = await createControlServer({
      db, identity: loadOrCreateNodeIdentity(dataDir), clusterId: db.getClusterState().clusterId, host: expectedHost, port: 0,
      configPath: path.join(dataDir, 'config.json'),
    });
    assert.ok(v6Srv.port > 0);
    await v6Srv.close();
  }

  // AC-5: native-sidecar without alive sidecar fails fast (< 2s) with SIDECAR_NOT_RUNNING
  const t0 = Date.now();
  const notRunning = await callAction('ui_control_server_toggle', { enabled: true, scope: 'local' });
  assert.ok(Date.now() - t0 < 2000, 'native-sidecar must not hang for 10s');
  assert.equal(notRunning.body?.ok, false);
  assert.equal(notRunning.body?.code, 'SIDECAR_NOT_RUNNING');
  assert.equal(notRunning.body?.configSaved, true);
  assert.equal(loadConfig(path.join(dataDir, 'config.json')).controlServer.enabled, true);

  // enabled: false with dead sidecar returns immediately with controlRuntime: null
  const disabledImmediate = await callAction('ui_control_server_toggle', { enabled: false });
  assert.equal(disabledImmediate.body?.ok, true);
  assert.equal(disabledImmediate.body?.controlRuntime, null);

  // AC-5: standalone-control lock rejects disable and host/port mismatch immediately
  const lockPath = path.join(dataDir, 'sidecar.lock');
  const lockHandle = acquireManagedSidecarLock(lockPath, { pid: process.pid, dataDir, mode: 'standalone-control' });
  onCleanup(t, () => releaseManagedSidecarLock(lockHandle));
  db.setKv('control_runtime', {
    listening: true, url: 'https://127.0.0.1:4444', host: '127.0.0.1', port: 4444,
    pid: process.pid, mode: 'standalone-control', displayName: 'Standalone', updatedAt: Date.now(), lastError: '',
  });
  const stopStandalone = await callAction('ui_control_server_toggle', { enabled: false });
  assert.equal(stopStandalone.body?.ok, false);
  assert.equal(stopStandalone.body?.code, 'STANDALONE_CONTROL_ACTIVE');
  const mismatchStandalone = await callAction('ui_control_server_toggle', { enabled: true, scope: 'lan' });
  assert.equal(mismatchStandalone.body?.ok, false);
  assert.equal(mismatchStandalone.body?.code, 'STANDALONE_CONTROL_ACTIVE');
  releaseManagedSidecarLock(lockHandle);

  // AC-1: Thin Client (online) -> Control Center clears manualUrl & expectedPubKeyFp while keeping discoveryMode & registryUrl
  const upstreamCenter = await createCenterServer(t, { repos: [] });
  const clientIdentity = loadOrCreateNodeIdentity(dataDir);
  upstreamCenter.db.conn.prepare(
    `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
     VALUES (?, ?, ?, 'Toggle Client', ?, 'local', ?, NULL)`
  ).run(clientIdentity.nodeId, clientIdentity.pubKeyPem, clientIdentity.pubKeyFp, upstreamCenter.db.getClusterState().clusterId, Date.now());
  saveConfig({
    version: 1, dispatchEnabled: false, repos: [], subscriptions: [],
    controlClient: { discoveryMode: 'manual', manualUrl: upstreamCenter.srv.url, expectedPubKeyFp: upstreamCenter.center.pubKeyFp, registryUrl: 'https://registry.example.com' },
  }, path.join(dataDir, 'config.json'));

  const mcp = startMcpStdioClient(t, { dataDir, hostId: 'codex' });
  await mcp.init();
  const initialState = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
  assert.equal(initialState.body?.connectionState, 'online', 'Thin Client must be online before toggling to Control Center');
  const toggleOn = parseToolPayload(await mcp.rpc('tools/call', {
    name: 'ui_action',
    arguments: { action: 'ui_control_server_toggle', params: { enabled: true, scope: 'local' } },
  }, 15_000));
  assert.notEqual(toggleOn.raw?.isError, true, toggleOn.text);
  assert.equal(toggleOn.body?.ok, true);
  assert.equal(toggleOn.body?.wasThinClient, true);
  assert.equal(toggleOn.body?.clearedStaleControlClient, true);
  assert.equal(toggleOn.body?.controlRuntime?.listening, true);
  assert.equal(toggleOn.body?.controlRuntime?.host, '127.0.0.1');
  assert.ok(toggleOn.body?.controlRuntime?.port > 0);
  assert.equal(toggleOn.body?.state?.controlServer?.enabled, true);
  assert.equal(toggleOn.body?.state?.controlRuntime?.listening, true);
  const afterOnCfg = loadConfig(path.join(dataDir, 'config.json'));
  assert.equal(afterOnCfg.controlClient.manualUrl, '');
  assert.equal(afterOnCfg.controlClient.expectedPubKeyFp, '');
  assert.equal(afterOnCfg.controlClient.discoveryMode, 'manual');
  assert.equal(afterOnCfg.controlClient.registryUrl, 'https://registry.example.com');

  // Stop after Thin Client -> Control Center switch must stay in standalone (never drop into control_offline)
  const toggleOff = parseToolPayload(await mcp.rpc('tools/call', {
    name: 'ui_action',
    arguments: { action: 'ui_control_server_toggle', params: { enabled: false } },
  }, 15_000));
  assert.equal(toggleOff.body?.ok, true);
  assert.equal(toggleOff.body?.controlRuntime, null);
  assert.notEqual(toggleOff.body?.state?.controlMode, 'thin-client');

  // AC-5: fixed port conflict -> CONTROL_START_FAILED
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const occupiedPort = blocker.address().port;
  onCleanup(t, () => new Promise((resolve) => blocker.close(() => resolve())));
  const conflictRes = parseToolPayload(await mcp.rpc('tools/call', {
    name: 'ui_action',
    arguments: { action: 'ui_control_server_toggle', params: { enabled: true, scope: 'local', port: occupiedPort } },
  }, 15_000));
  assert.equal(conflictRes.body?.ok, false);
  assert.equal(conflictRes.body?.code, 'CONTROL_START_FAILED');
  assert.ok(conflictRes.body?.error, 'Expected bind failure error');

  const toggleLockPath = path.join(dataDir, 'sidecar.lock');
  assert.equal(fs.existsSync(toggleLockPath), true, 'Expected sidecar.lock from managed sidecar');
  const toggleSidecarPid = Number(JSON.parse(fs.readFileSync(toggleLockPath, 'utf8')).pid);
  assert.ok(Number.isInteger(toggleSidecarPid) && toggleSidecarPid !== process.pid);
  assert.equal(isPidAlive(toggleSidecarPid), true);
  await mcp.close();
  assert.equal(isPidAlive(toggleSidecarPid), false, 'Managed daemon.mjs from gtd-toggle-* must be terminated on close');

  // AC-1: stale control_runtime (updatedAt < toggleStartedAt) is ignored until fresh updatedAt >= toggleStartedAt
  const staleDir = makeTmpDir(t, 'gtd-stale-rt-');
  const staleDb = new DispatchDb(path.join(staleDir, 'dispatch.db'));
  onCleanup(t, () => staleDb.close());
  const staleLock = acquireManagedSidecarLock(path.join(staleDir, 'sidecar.lock'), { pid: process.pid, dataDir: staleDir, mode: 'host-managed' });
  onCleanup(t, () => releaseManagedSidecarLock(staleLock));
  const staleAt = Date.now() - 5000;
  staleDb.setKv('control_runtime', {
    listening: true, url: 'https://0.0.0.0:9999', host: '0.0.0.0', port: 9999,
    pid: process.pid, mode: 'host-managed', displayName: 'Stale Host', updatedAt: staleAt, lastError: '',
  });
  const staleCtrl = createInProcessControlRegistry(t, { dataDir: staleDir, hostId: 'codex' });
  setTimeout(() => {
    staleDb.setKv('control_runtime', {
      listening: true, url: 'https://0.0.0.0:45678', host: '0.0.0.0', port: 45678,
      pid: process.pid, mode: 'host-managed', displayName: 'LAN Custom', updatedAt: Date.now() + 10, lastError: '',
    });
  }, 120);
  const lanToggle = await staleCtrl.callAction('ui_control_server_toggle', { enabled: true, scope: 'lan', displayName: 'LAN Custom' });
  assert.equal(lanToggle.body?.ok, true);
  assert.equal(lanToggle.body?.controlRuntime?.host, '0.0.0.0');
  assert.equal(lanToggle.body?.controlRuntime?.port, 45678);
  assert.ok(lanToggle.body?.controlRuntime?.updatedAt > staleAt);
});

test('AC-1: managed-sidecar.mjs allows panel-managed auto-start when dispatchEnabled=false and controlServer.enabled=true', async (t) => {
  const dataDir = makeTmpDir(t, 'gtd-managed-sc-');
  const prevDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  const prevNoAuto = process.env.GTD_NO_SIDECAR_AUTOSTART;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  delete process.env.GTD_NO_SIDECAR_AUTOSTART;
  onCleanup(t, () => {
    if (prevDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDir;
    if (prevNoAuto === undefined) delete process.env.GTD_NO_SIDECAR_AUTOSTART;
    else process.env.GTD_NO_SIDECAR_AUTOSTART = prevNoAuto;
  });

  const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
  onCleanup(t, () => db.close());
  let startCount = 0;
  const watch = watchManagedSidecar(getHostAdapter('codex'), async () => { startCount += 1; });
  onCleanup(t, () => watch.close());

  saveConfig({ version: 1, dispatchEnabled: false, controlServer: { enabled: false }, repos: [], subscriptions: [] }, path.join(dataDir, 'config.json'));
  await watch.check();
  assert.equal(startCount, 0, 'Must not start when both dispatchEnabled and controlServer.enabled are false');

  saveConfig({ version: 1, dispatchEnabled: false, controlServer: { enabled: true }, repos: [], subscriptions: [] }, path.join(dataDir, 'config.json'));
  await watch.check();
  assert.equal(startCount, 1, 'Must auto-start managed Sidecar when controlServer.enabled is true even if dispatchEnabled is false');
  assert.equal(watch.health(db, loadConfig(path.join(dataDir, 'config.json')), { running: false, status: 'not_started' }).status, 'starting');
});

test('AC-2 & AC-6: ui_control_pair_create handles non-wildcard, wildcard LAN candidates, NO_LAN_CANDIDATE_URL, and explicit URL validation', async (t) => {
  const dataDir = makeTmpDir(t, 'gtd-pair-create-');
  const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
  onCleanup(t, () => db.close());
  let mockIfaces = {};
  const { callAction } = createInProcessControlRegistry(t, { dataDir, hostId: 'codex', listInterfacesFn: () => mockIfaces });

  const notListening = await callAction('ui_control_pair_create', {});
  assert.equal(notListening.body?.ok, false);
  assert.equal(notListening.body?.code, 'CONTROL_NOT_LISTENING');

  // Non-wildcard listener returns candidateUrls: [] and ~5min TTL
  db.setKv('control_runtime', { listening: true, url: 'https://127.0.0.1:8443', host: '127.0.0.1', port: 8443, displayName: 'Local Ctrl', updatedAt: Date.now() });
  const beforeCreateMs = Date.now();
  const localCreate = await callAction('ui_control_pair_create', {});
  assert.equal(localCreate.body?.ok, true);
  assert.deepEqual(localCreate.body?.candidateUrls, []);
  assert.equal(localCreate.body?.url, 'https://127.0.0.1:8443');
  assert.ok(localCreate.body.expiresAt >= beforeCreateMs + 290_000 && localCreate.body.expiresAt <= beforeCreateMs + 310_000);
  const decodedLocal = decodePairingCode(localCreate.body?.pairingCode);
  assert.equal(decodedLocal.displayName, 'Local Ctrl');

  // Wildcard without LAN interfaces -> NO_LAN_CANDIDATE_URL (no voucher inserted)
  db.setKv('control_runtime', { listening: true, url: 'https://0.0.0.0:9443', host: '0.0.0.0', port: 9443, displayName: 'LAN Ctrl', updatedAt: Date.now() });
  const beforeCount = db.conn.prepare('SELECT COUNT(*) AS cnt FROM pairing_vouchers').get().cnt;
  const noLan = await callAction('ui_control_pair_create', {});
  assert.equal(noLan.body?.ok, false);
  assert.equal(noLan.body?.code, 'NO_LAN_CANDIDATE_URL');
  assert.deepEqual(noLan.body?.candidateUrls, []);
  assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM pairing_vouchers').get().cnt, beforeCount);

  // Wildcard with LAN interface returns candidateUrls and picks first
  mockIfaces = {
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en0: [{ address: '192.168.50.10', family: 'IPv4', internal: false }],
  };
  const lanCreate = await callAction('ui_control_pair_create', {});
  assert.equal(lanCreate.body?.ok, true);
  assert.deepEqual(lanCreate.body?.candidateUrls, ['https://192.168.50.10:9443']);
  assert.equal(lanCreate.body?.url, 'https://192.168.50.10:9443');

  // Explicit URL validation rejects non-root path and wildcard host
  await assert.rejects(() => callAction('ui_control_pair_create', { url: 'https://192.168.50.10:9443/sub' }), /non-root path/);
  await assert.rejects(() => callAction('ui_control_pair_create', { url: 'https://0.0.0.0:9443' }), /wildcard/);
});

test('AC-3, AC-6 & AC-8: ui_control_pair_accept covers fresh host, >100 repos chunking, 0-repo probe, 2-step confirmMissingRepos, revocation fail-closed, and secret redaction', async (t) => {
  const centerEnv = await createCenterServer(t, {
    repos: [{ repo: 'org/shared-repo', scopeKey: 'github.com|default|org/shared-repo', enabled: true }],
    epoch: 2,
  });

  // Helper to create pairing codes from Center DB without clobbering client env
  const createCode = async () => {
    const prev = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    closeSharedDb();
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = centerEnv.centerDir;
    try {
      const res = createInProcessControlRegistry(t, { dataDir: centerEnv.centerDir, hostId: 'codex' });
      centerEnv.db.setKv('control_runtime', { listening: true, url: centerEnv.srv.url, host: '127.0.0.1', port: centerEnv.srv.port, displayName: 'Center One', updatedAt: Date.now() });
      return await res.callAction('ui_control_pair_create', {});
    } finally {
      closeSharedDb();
      if (prev === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prev;
    }
  };

  // 1. Fresh client without identity/node.key + >100 repos (105 repos) chunking + MISSING_REPOS_ON_CENTER -> confirmMissingRepos
  const clientDir = makeTmpDir(t, 'gtd-client-fresh-');
  const repos105 = [{ repo: 'org/shared-repo', enabled: true }];
  for (let i = 1; i <= 104; i += 1) repos105.push({ repo: `org/missing-${i}`, enabled: true });
  saveConfig({
    version: 1, dispatchEnabled: false, controlServer: { enabled: true, host: '127.0.0.1', port: 0 },
    controlClient: { discoveryMode: 'manual', manualUrl: '', expectedPubKeyFp: '' },
    repos: repos105, subscriptions: [],
  }, path.join(clientDir, 'config.json'));

  const voucher1 = await createCode();
  const { callAction: clientCall } = createInProcessControlRegistry(t, { dataDir: clientDir, hostId: 'codex' });

  // Mutual exclusion & secret redaction check
  await assert.rejects(
    () => clientCall('ui_control_pair_accept', { pairingCode: voucher1.body.pairingCode, url: centerEnv.srv.url }),
    (err) => !String(err.message).includes(voucher1.body.pairingToken) && !String(err.message).includes(voucher1.body.pairingCode)
  );
  assert.equal(fs.existsSync(path.join(clientDir, 'identity', 'node.key')), false, 'Validation must fail before creating identity');

  // Step 1: pair_accept succeeds on /v1/pair/accept, chunks 105 repos (100+5) on /v1/scopes/check, returns MISSING_REPOS_ON_CENTER with non-secret url & pubKeyFp without saving controlClient
  const step1 = await clientCall('ui_control_pair_accept', { pairingCode: voucher1.body.pairingCode, displayName: 'Client Box' });
  assert.equal(fs.existsSync(path.join(clientDir, 'identity', 'node.key')), true, 'Fresh host identity must be initialized');
  assert.equal(fs.existsSync(path.join(clientDir, 'dispatch.db')), false, 'Thin Client pairing must not create dispatch.db');
  assert.equal(step1.body?.ok, false);
  assert.equal(step1.body?.code, 'MISSING_REPOS_ON_CENTER');
  assert.equal(step1.body?.pairingAccepted, true);
  assert.equal(step1.body?.centerNodeId, centerEnv.center.nodeId);
  assert.equal(step1.body?.controlEpoch, 2);
  assert.equal(step1.body?.centerDisplayName, 'Center One');
  assert.equal(step1.body?.url, centerEnv.srv.url);
  assert.equal(step1.body?.pubKeyFp, centerEnv.center.pubKeyFp);
  assert.equal(step1.body?.missingCount, 104);
  assert.equal(JSON.stringify(step1.body).includes(voucher1.body.pairingToken), false, 'MISSING_REPOS_ON_CENTER must not leak pairingToken');
  assert.equal(loadConfig(path.join(clientDir, 'config.json')).controlClient.manualUrl, '', 'Must not write controlClient before confirmation');

  // AC-6: confirmMissingRepos with stale controlEpoch fails closed without writing controlClient
  const staleConfirm = await clientCall('ui_control_pair_accept', {
    url: centerEnv.srv.url, pubKeyFp: centerEnv.center.pubKeyFp, confirmMissingRepos: true, controlEpoch: 1,
  });
  assert.equal(staleConfirm.body?.ok, false);
  assert.equal(staleConfirm.body?.code, 'STALE_CONTROL_EPOCH');
  assert.equal(loadConfig(path.join(clientDir, 'config.json')).controlClient.manualUrl, '');

  // Step 2: confirmMissingRepos with { url, pubKeyFp, confirmMissingRepos: true, controlEpoch } only (no pairingCode) completes switch
  const step2 = await clientCall('ui_control_pair_accept', {
    url: step1.body.url, pubKeyFp: step1.body.pubKeyFp, confirmMissingRepos: true, controlEpoch: step1.body.controlEpoch,
  });
  assert.equal(fs.existsSync(path.join(clientDir, 'dispatch.db')), false, 'Thin Client confirmMissingRepos must not create dispatch.db');
  assert.equal(step2.body?.ok, true);
  assert.equal(step2.body?.confirmedMissingRepos, true);
  assert.equal(step2.body?.state?.controlMode, 'thin-client');
  const savedClientCfg = loadConfig(path.join(clientDir, 'config.json'));
  assert.equal(savedClientCfg.controlClient.manualUrl, centerEnv.srv.url);
  assert.equal(savedClientCfg.controlClient.expectedPubKeyFp, centerEnv.center.pubKeyFp);
  assert.equal(savedClientCfg.controlClient.discoveryMode, 'manual');
  assert.equal(savedClientCfg.controlServer.enabled, false);

  // AC-6: revoked peer calling confirmMissingRepos: true fails closed with PEER_REVOKED and does not overwrite config
  const clientIdentity = loadOrCreateNodeIdentity(clientDir);
  centerEnv.db.revokePeerAndRotateSalt(clientIdentity.nodeId);
  saveConfig({ ...savedClientCfg, controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '' } }, path.join(clientDir, 'config.json'));
  const revokedConfirm = await clientCall('ui_control_pair_accept', {
    url: centerEnv.srv.url, pubKeyFp: centerEnv.center.pubKeyFp, confirmMissingRepos: true, controlEpoch: 2,
  });
  assert.equal(revokedConfirm.body?.ok, false);
  assert.equal(revokedConfirm.body?.code, 'PEER_REVOKED');
  assert.equal(loadConfig(path.join(clientDir, 'config.json')).controlClient.manualUrl, '');

  // SCOPES_CHECK_FAILED / non-2xx after pairingAccepted=true returns url & pubKeyFp without pairingToken
  const failScopesDir = makeTmpDir(t, 'gtd-client-scope-fail-');
  saveConfig({ version: 1, dispatchEnabled: false, repos: [{ repo: 'org/shared-repo', enabled: true }], subscriptions: [] }, path.join(failScopesDir, 'config.json'));
  const voucherFailScopes = await createCode();
  const { callAction: failScopesCall } = createInProcessControlRegistry(t, { dataDir: failScopesDir, hostId: 'codex' });
  const centerCfgPath = path.join(centerEnv.centerDir, 'config.json');
  const origCenterCfg = fs.readFileSync(centerCfgPath, 'utf8');
  fs.writeFileSync(centerCfgPath, '{not-valid-json', 'utf8');
  let scopeFailRes;
  try {
    scopeFailRes = await failScopesCall('ui_control_pair_accept', { pairingCode: voucherFailScopes.body.pairingCode });
  } finally {
    fs.writeFileSync(centerCfgPath, origCenterCfg, 'utf8');
  }
  assert.equal(scopeFailRes.body?.ok, false);
  assert.equal(scopeFailRes.body?.pairingAccepted, true);
  assert.equal(scopeFailRes.body?.url, centerEnv.srv.url);
  assert.equal(scopeFailRes.body?.pubKeyFp, centerEnv.center.pubKeyFp);
  assert.equal(JSON.stringify(scopeFailRes.body).includes(voucherFailScopes.body.pairingToken), false);

  // AC-8: 0-repo client completes [] trust probe cleanly & reports standaloneControlActive when standalone-control holds sidecar.lock
  const zeroDir = makeTmpDir(t, 'gtd-client-zero-');
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(zeroDir, 'config.json'));
  const voucher2 = await createCode();
  const zeroLock = acquireManagedSidecarLock(path.join(zeroDir, 'sidecar.lock'), { pid: process.pid, dataDir: zeroDir, mode: 'standalone-control' });
  onCleanup(t, () => releaseManagedSidecarLock(zeroLock));
  const zeroCall = createInProcessControlRegistry(t, { dataDir: zeroDir, hostId: 'codex' }).callAction;
  const zeroRes = await zeroCall('ui_control_pair_accept', { pairingCode: voucher2.body.pairingCode });
  assert.equal(zeroRes.body?.ok, true);
  assert.equal(fs.existsSync(path.join(zeroDir, 'dispatch.db')), false, '0-repo Thin Client pairing must not create dispatch.db');
  assert.equal(zeroRes.body?.missingCount, 0);
  assert.equal(zeroRes.body?.standaloneControlActive, true);
  assert.equal(loadConfig(path.join(zeroDir, 'config.json')).controlClient.manualUrl, centerEnv.srv.url);

  // Pre-check invalid local repo fails BEFORE consuming voucher
  const badRepoDir = makeTmpDir(t, 'gtd-client-badrepo-');
  fs.writeFileSync(path.join(badRepoDir, 'config.json'), JSON.stringify({ version: 1, repos: [{ repo: 'invalid-slug-without-slash', enabled: true }], subscriptions: [] }));
  const voucher3 = await createCode();
  const badCall = createInProcessControlRegistry(t, { dataDir: badRepoDir, hostId: 'codex' }).callAction;
  await assert.rejects(() => badCall('ui_control_pair_accept', { pairingCode: voucher3.body.pairingCode }));
  const voucherRow = centerEnv.db.conn.prepare('SELECT consumed_at FROM pairing_vouchers WHERE voucher_id = ?').get(voucher3.body.voucherId);
  assert.equal(voucherRow.consumed_at, null, 'One-time voucher must remain unconsumed when local repo validation fails');
});

test('AC-4, AC-6 & AC-8: peers list/revoke, state.mjs secret-free projection, CONTROL_OFFLINE gate, and 5-tool stdio MCP smoke', async (t) => {
  const dataDir = makeTmpDir(t, 'gtd-peers-state-');
  const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
  onCleanup(t, () => db.close());
  const localId = loadOrCreateNodeIdentity(dataDir);
  const cluster = db.initOrGetClusterState({ clusterId: 'cluster-peers-1', centerNodeId: localId.nodeId });
  const peerA = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-peer-a-'));
  const peerB = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-peer-b-'));
  const now = Date.now();
  for (const [peer, name, loc] of [[peerA, 'Peer A', 'local'], [peerB, 'Peer B', 'lan']]) {
    db.conn.prepare(
      `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
    ).run(peer.nodeId, peer.pubKeyPem, peer.pubKeyFp, name, cluster.clusterId, loc, now);
  }
  db.setKv('control_runtime', {
    listening: true, url: 'https://127.0.0.1:8443', host: '127.0.0.1', port: 8443,
    pid: process.pid, mode: 'host-managed', nodeId: localId.nodeId, pubKeyFp: localId.pubKeyFp,
    displayName: 'Center', updatedAt: now, lastError: '',
    privKeyPem: 'SECRET-SHOULD-NOT-LEAK', pairingToken: 'SECRET-TOKEN', clusterSalt: cluster.clusterSalt,
  });

  const { callAction, stateRuntime } = createInProcessControlRegistry(t, { dataDir, hostId: 'codex' });
  const listRes = await callAction('ui_control_peers_list', {});
  assert.equal(listRes.body?.ok, true);
  assert.equal(listRes.body?.count, 2);
  for (const p of listRes.body.peers) {
    assert.equal('pubKeyPem' in p, false, 'pubKeyPem must never be exposed');
    assert.ok(p.nodeId && p.pubKeyFp && p.locality);
  }

  // Self-revocation and invalid nodeId rejected
  await assert.rejects(() => callAction('ui_control_peers_revoke', { nodeId: 'bad-id' }), /Invalid nodeId/);
  await assert.rejects(() => callAction('ui_control_peers_revoke', { nodeId: localId.nodeId }), /Self-revocation/);
  await assert.rejects(() => callAction('ui_control_peers_revoke', { nodeId: 'node:0000000000000000' }), /not found/);

  const stateBefore = stateRuntime.buildUiState(db, loadConfig(path.join(dataDir, 'config.json')), {});
  assert.equal(stateBefore.pairedPeersCount, 2);
  const stateJson = JSON.stringify(stateBefore);
  assert.equal(stateJson.includes(cluster.clusterSalt), false, 'state must not leak clusterSalt');
  assert.equal(stateJson.includes('SECRET-SHOULD-NOT-LEAK'), false, 'state must not leak private keys');
  assert.equal(stateJson.includes('SECRET-TOKEN'), false, 'state must not leak pairingToken');

  // Revoke peerA -> pairedPeersCount decrements by 1; second revoke is idempotent without rotating saltEpoch again
  const rev1 = await callAction('ui_control_peers_revoke', { nodeId: peerA.nodeId });
  assert.equal(rev1.body?.ok, true);
  assert.equal(rev1.body?.status, 'revoked');
  assert.equal(rev1.body?.saltEpoch, 2);
  assert.equal(rev1.body?.state?.pairedPeersCount, 1);

  const rev2 = await callAction('ui_control_peers_revoke', { nodeId: peerA.nodeId });
  assert.equal(rev2.body?.ok, true);
  assert.equal(rev2.body?.status, 'already_revoked');
  assert.equal(rev2.body?.saltEpoch, undefined, 'already_revoked must not rotate saltEpoch');

  // AC-7 & AC-8: stdio MCP 5-tool smoke & CONTROL_OFFLINE gate for all 5 ui_control_* actions
  const offlineDir = makeTmpDir(t, 'gtd-offline-mcp-');
  saveConfig({
    version: 1, dispatchEnabled: false, repos: [], subscriptions: [],
    controlClient: { discoveryMode: 'manual', manualUrl: 'https://127.0.0.1:1', expectedPubKeyFp: 'b'.repeat(64) },
  }, path.join(offlineDir, 'config.json'));
  const mcp = startMcpStdioClient(t, { dataDir: offlineDir, hostId: 'codex' });
  await mcp.init();
  const toolsList = await mcp.rpc('tools/list', {});
  const tools = toolsList?.result?.tools || [];
  assert.equal(tools.length, 5, 'Strictly 5 MCP tools must be registered');
  for (const tool of tools) {
    assert.ok(tool.name.length <= 30, `MCP tool "${tool.name}" exceeds 30 chars`);
  }
  for (const action of CONTROL_ACTIONS) {
    const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action, params: {} } }));
    assert.equal(res.body?.code, 'CONTROL_OFFLINE', `${action} must be rejected when control_offline`);
    assert.equal(res.body?.ok, false);
  }
});

test('BLCK-2 & BLCK-4: discoveryMode=lan switch detaches UDP discovery & module state, and startManagedSidecar cancels race timer', async (t) => {
  // BLCK-4: startManagedSidecar race must cancel its 10s Timeout handle immediately
  const raceDir = makeTmpDir(t, 'gtd-race-timer-');
  const raceDb = new DispatchDb(path.join(raceDir, 'dispatch.db'));
  onCleanup(t, () => raceDb.close());
  let detachedCount = 0;
  const { callAction } = createInProcessControlRegistry(t, {
    dataDir: raceDir, hostId: 'codex',
    detachThinClient: async () => { detachedCount += 1; },
    startManagedSidecar: async (db) => {
      db.setKv('control_runtime', {
        listening: true, url: 'https://127.0.0.1:44444', host: '127.0.0.1', port: 44444,
        pid: process.pid, mode: 'host-managed', displayName: 'Fast', updatedAt: Date.now() + 5, lastError: '',
      });
    },
  });
  saveConfig({
    version: 1, dispatchEnabled: false, repos: [], subscriptions: [],
    controlClient: { discoveryMode: 'lan', manualUrl: 'https://127.0.0.1:1', expectedPubKeyFp: 'a'.repeat(64) },
  }, path.join(raceDir, 'config.json'));
  const timeoutsBefore = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const raceRes = await callAction('ui_control_server_toggle', { enabled: true, scope: 'local', displayName: 'Fast' });
  assert.equal(raceRes.body?.ok, true);
  assert.equal(detachedCount, 1, 'detachThinClient must be awaited when switching from Thin Client');
  const timeoutsAfter = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  assert.equal(timeoutsAfter <= timeoutsBefore, true, 'Promise.race delay timer must be cancelled immediately');

  // BLCK-2: stdio MCP with discoveryMode=lan releases UDP discovery socket & clears activeThinClient state
  const probeSock = dgram.createSocket({ type: 'udp4', reuseAddr: false });
  await new Promise((resolve) => probeSock.bind(0, '0.0.0.0', resolve));
  const lanPort = probeSock.address().port;
  await new Promise((resolve) => probeSock.close(resolve));

  const tryBindExclusive = () =>
    new Promise((resolve) => {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: false });
      s.once('error', (err) => { try { s.close(); } catch { resolve(err.code || 'ERR'); return; } resolve(err.code || 'ERR'); });
      s.bind(lanPort, '0.0.0.0', () => s.close(() => resolve('OK')));
    });

  const center = await createCenterServer(t, { repos: [] });
  const mcpDir = makeTmpDir(t, 'gtd-lan-detach-');
  const clientIdentity = loadOrCreateNodeIdentity(mcpDir);
  center.db.conn.prepare(
    `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
     VALUES (?, ?, ?, 'LAN Toggle Client', ?, 'local', ?, NULL)`
  ).run(clientIdentity.nodeId, clientIdentity.pubKeyPem, clientIdentity.pubKeyFp, center.db.getClusterState().clusterId, Date.now());
  const lanClientCfg = { discoveryMode: 'lan', manualUrl: center.srv.url, expectedPubKeyFp: center.center.pubKeyFp, registryUrl: 'https://reg.example.com' };
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [], controlClient: lanClientCfg }, path.join(mcpDir, 'config.json'));

  const mcp = startMcpStdioClient(t, { dataDir: mcpDir, hostId: 'codex', extraEnv: { GITHUB_TASK_DISPATCH_LAN_PORT: String(lanPort) } });
  await mcp.init();
  const s1 = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
  assert.equal(s1.body?.connectionState, 'online');
  assert.equal(await tryBindExclusive(), 'EADDRINUSE', 'LAN discovery UDP socket must be active while Thin Client is running');

  const toggled = parseToolPayload(await mcp.rpc('tools/call', {
    name: 'ui_action', arguments: { action: 'ui_control_server_toggle', params: { enabled: true, scope: 'local' } },
  }, 15_000));
  assert.equal(toggled.body?.ok, true);
  assert.equal(toggled.body?.wasThinClient, true);
  assert.equal(await tryBindExclusive(), 'OK', 'LAN discovery UDP socket must be closed after toggling to Control Center');

  // Re-applying identical controlClient config must spin up a fresh ControlClient instead of returning stopped cache
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [], controlClient: lanClientCfg }, path.join(mcpDir, 'config.json'));
  const s2 = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
  assert.equal(s2.body?.connectionState, 'online');

  const lanLockPath = path.join(mcpDir, 'sidecar.lock');
  assert.equal(fs.existsSync(lanLockPath), true, 'Expected sidecar.lock from managed sidecar');
  const lanSidecarPid = Number(JSON.parse(fs.readFileSync(lanLockPath, 'utf8')).pid);
  assert.ok(Number.isInteger(lanSidecarPid) && lanSidecarPid !== process.pid);
  assert.equal(isPidAlive(lanSidecarPid), true);
  await mcp.close();
  assert.equal(isPidAlive(lanSidecarPid), false, 'Managed daemon.mjs from gtd-lan-detach-* must be terminated on close');
});

test('AC-4: stopSidecarFromLock guards incomplete/foreign locks and onCleanup stops MCP + daemon.mjs before removing tmpDir on abnormal exit', async (t) => {
  const externalChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  onCleanup(t, () => {
    if (isPidAlive(externalChild.pid)) {
      try {
        externalChild.kill('SIGKILL');
      } catch (err) {
        if (err?.code !== 'ESRCH') throw err;
      }
    }
  });
  assert.ok(Number.isInteger(externalChild.pid) && isPidAlive(externalChild.pid));

  // 1. Incomplete or foreign lock metadata must never signal an unrelated PID
  const guardDir = makeTmpDir(t, 'gtd-lock-guard-');
  const lockPath = path.join(guardDir, 'sidecar.lock');
  for (const [label, meta, expectedReason] of [
    ['missing dataDir', { pid: externalChild.pid, startedAt: Date.now() }, 'missing_lock_data_dir'],
    ['missing startedAt', { pid: externalChild.pid, dataDir: guardDir }, 'missing_started_at'],
    ['mismatched dataDir', { pid: externalChild.pid, dataDir: path.join(guardDir, 'other'), startedAt: Date.now() }, 'data_dir_mismatch'],
    ['non-daemon process', { pid: externalChild.pid, dataDir: guardDir, startedAt: Date.now() }, 'not_sidecar_process'],
  ]) {
    fs.writeFileSync(lockPath, JSON.stringify(meta));
    const res = await stopSidecarFromLock(guardDir);
    assert.equal(res.stopped, false, `Expected stopSidecarFromLock to reject ${label}`);
    assert.equal(res.reason, expectedReason);
    assert.equal(isPidAlive(externalChild.pid), true, `External PID must remain alive for ${label}`);
  }
  fs.rmSync(lockPath, { force: true });

  // 2. LIFO cleanup stops MCP & managed daemon.mjs before deleting dataDir even when a test fails before mcp.close()
  const scriptDir = makeTmpDir(t, 'gtd-lifo-fault-');
  const pidRecordFile = path.join(scriptDir, 'daemon-pid.txt');
  const workDir = path.join(scriptDir, 'work-data');
  const faultScript = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import test from 'node:test';
    import { spawn } from 'node:child_process';
    const workDir = ${JSON.stringify(workDir)};
    const pidRecordFile = ${JSON.stringify(pidRecordFile)};
    const mcpPath = ${JSON.stringify(MCP_SERVER_PATH)};
    const daemonPath = ${JSON.stringify(path.join(WORKTREE_ROOT, 'src/sidecar/daemon.mjs'))};
    const isAlive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
    const stack = [];
    const addCleanup = (t, fn) => {
      if (stack.length === 0) t.after(async () => { while (stack.length) await stack.pop()(); });
      stack.push(fn);
    };
    test('fault before close', async (t) => {
      fs.mkdirSync(workDir, { recursive: true });
      addCleanup(t, async () => { fs.rmSync(workDir, { recursive: true, force: true }); });
      const mcp = spawn(process.execPath, [mcpPath], {
        env: { ...process.env, GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_DATA_DIR: workDir, GTD_NO_SIDECAR_AUTOSTART: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const daemon = spawn(process.execPath, [daemonPath], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_DATA_DIR: workDir },
      });
      daemon.unref();
      const lockPath = path.join(workDir, 'sidecar.lock');
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(lockPath) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      assert.equal(fs.existsSync(lockPath), true);
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      fs.writeFileSync(pidRecordFile, String(lock.pid));
      addCleanup(t, async () => {
        try { mcp.kill('SIGTERM'); } catch (err) { if (err?.code !== 'ESRCH') throw err; }
        const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        assert.equal(path.resolve(meta.dataDir), path.resolve(workDir));
        process.kill(meta.pid, 'SIGTERM');
        const d = Date.now() + 2000;
        while (Date.now() < d && isAlive(meta.pid)) await new Promise((r) => setTimeout(r, 25));
      });
      assert.fail('Simulated assertion failure before explicit close');
    });
  `;
  const faultFile = path.join(scriptDir, 'fault.test.mjs');
  fs.writeFileSync(faultFile, faultScript, 'utf8');
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const childRun = await new Promise((resolve) => {
    const p = spawn(process.execPath, ['--test', faultFile], { cwd: WORKTREE_ROOT, env: childEnv, stdio: 'ignore' });
    p.once('exit', (code) => resolve(code));
  });
  assert.notEqual(childRun, 0, 'Fault-injected subtest must exit non-zero');
  const leakedPid = Number(fs.readFileSync(pidRecordFile, 'utf8').trim());
  assert.ok(Number.isInteger(leakedPid) && leakedPid > 0);
  assert.equal(isPidAlive(leakedPid), false, 'daemon.mjs must be dead after LIFO cleanup on abnormal exit');
  assert.equal(fs.existsSync(workDir), false, 'workDir must be deleted after stopping daemon.mjs');
  assert.equal(isPidAlive(externalChild.pid), true, 'External unrelated process must remain untouched');
});
