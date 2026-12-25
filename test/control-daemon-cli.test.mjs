import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { CLI_COMMANDS } from '../src/cli/run-cli.mjs';
import { COMMAND_HELP } from '../src/cli/help.mjs';
import {
  applyGlobalConfigPatch,
  createDefaultConfig,
  loadConfig,
  normalizeConfig,
  saveConfig,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { assertNoActiveSidecarLock } from '../src/shared/db/prune-orphans.mjs';
import {
  acquireManagedSidecarLock,
  isProcessAlive,
  readSidecarLockMetadata,
  releaseManagedSidecarLock,
} from '../src/shared/hosts/sidecar-launcher.mjs';
import { startDaemonProcess } from '../src/sidecar/daemon.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const BIN_PATH = path.join(WORKTREE_ROOT, 'bin', 'dispatch.mjs');
const CONTROL_HOST_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/sidecar/control-host.mjs')).href;
const CONTROL_DAEMON_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/control/daemon.mjs')).href;
const CLUSTER_IDENTITY_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/shared/cluster/identity.mjs')).href;
const CLUSTER_ENVELOPE_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/shared/cluster/envelope.mjs')).href;
const CONTROL_TLS_PIN_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/control/tls-pin.mjs')).href;

const EXPECTED_CONTROL_COMMANDS = [
  'control init',
  'control pair create',
  'control pair accept',
  'control peers list',
  'control peers revoke',
  'control daemon start',
  'control daemon stop',
  'control daemon status',
];

function makeTmpDir(t, prefix = 'gtd-ctrl-cli-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeProcess(pid = process.pid) {
  const listeners = new Map();
  const exitCodes = [];
  return {
    pid,
    exitCodes,
    on(event, handler) {
      const list = listeners.get(event) || [];
      list.push(handler);
      listeners.set(event, list);
    },
    off(event, handler) {
      const list = listeners.get(event) || [];
      listeners.set(event, list.filter((fn) => fn !== handler));
    },
    exit(code = 0) {
      exitCodes.push(code);
    },
    emitSignal(signal) {
      const list = listeners.get(signal) || [];
      for (const fn of list) fn(signal);
    },
  };
}

function makeStubRunner() {
  const state = { started: 0, stopped: 0, lastStopOpts: null };
  return {
    state,
    runner: {
      start() {
        state.started += 1;
      },
      async stop(opts) {
        state.stopped += 1;
        state.lastStopOpts = opts;
      },
    },
  };
}

function runCliSubprocess(args, { dataDir, env = {}, timeout = 20_000 } = {}) {
  const cleanEnv = { ...process.env };
  for (const key of [
    'ANTIGRAVITY_CONVERSATION_ID',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
    'GTD_CONVERSATION_ID',
    'MCP_CONVERSATION_ID',
    'GTD_HOST',
    'PLUGIN_DATA',
  ]) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) {
      delete cleanEnv[key];
    }
  }
  const result = spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: WORKTREE_ROOT,
    env: {
      ...cleanEnv,
      ...(dataDir ? { GITHUB_TASK_DISPATCH_DATA_DIR: dataDir } : {}),
      GITHUB_TASK_DISPATCH_GH_BIN: '/nonexistent/gh',
      GTD_NO_SIDECAR_AUTOSTART: '1',
      ...env,
    },
    encoding: 'utf8',
    timeout,
  });
  const parseJsonSafe = (raw) => {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch (err) {
      return { __raw: trimmed, __parseError: String(err?.message || err) };
    }
  };
  return {
    status: result.status,
    signal: result.signal,
    error: result.error || null,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    json: parseJsonSafe(result.stdout),
    errJson: parseJsonSafe(result.stderr),
  };
}

function makeDaemonServerDir(t, prefix = 'gtd-cli-srv-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  writeControlConfig(dir, {
    enabled: false,
    host: '127.0.0.1',
    port: 0,
    displayName: '',
  });
  const trackedPids = new Set();
  t.after(() => {
    try {
      const lockPath = path.join(dir, 'sidecar.lock');
      const holder = readSidecarLockMetadata(lockPath);
      if (holder?.pid) trackedPids.add(holder.pid);
      if (fs.existsSync(lockPath) || [...trackedPids].some((p) => p !== process.pid && isProcessAlive(p))) {
        runCliSubprocess(['control', 'daemon', 'stop', '--data-dir', dir], {
          dataDir: dir,
          timeout: 10_000,
        });
      }
      const afterHolder = readSidecarLockMetadata(lockPath);
      if (afterHolder?.pid) trackedPids.add(afterHolder.pid);
      for (const pid of trackedPids) {
        if (pid && pid !== process.pid && isProcessAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch (err) {
            if (err?.code !== 'ESRCH') {
              throw err;
            }
          }
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    dir,
    trackPid(pid) {
      if (Number.isInteger(pid) && pid > 0) trackedPids.add(pid);
    },
  };
}

function writeControlConfig(
  dataDir,
  controlServer,
  controlClient = {
    discoveryMode: 'disabled',
    manualUrl: '',
    expectedPubKeyFp: '',
    registryUrl: '',
  }
) {
  const cfgPath = path.join(dataDir, 'config.json');
  const cfg = createDefaultConfig();
  cfg.dispatchEnabled = false;
  cfg.controlServer = controlServer;
  cfg.controlClient = controlClient;
  saveConfig(cfg, cfgPath);
  return cfgPath;
}

function signGetRequest(envelopeMod, { reqPath, sender, center, controlEpoch = 1, nonce }) {
  return envelopeMod.signEnvelope({
    method: 'GET',
    path: reqPath,
    rawBody: Buffer.alloc(0),
    senderNodeId: sender.nodeId,
    targetNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    controlEpoch,
    privKeyPem: sender.privKeyPem,
    tsMs: Date.now(),
    nonce: nonce || crypto.randomBytes(16).toString('hex'),
  });
}

function countLines(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  return text ? text.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
}

function walkSourceFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSourceFiles(full));
    else if (/\.(mjs|js|ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('sidecar-lock: supports mode metadata, mutually excludes host/standalone, reclaims dead PID, and blocks prune-orphans', (t) => {
  const dir = makeTmpDir(t, 'gtd-lock-mode-');
  const lockPath = path.join(dir, 'sidecar.lock');

  const hostLock = acquireManagedSidecarLock(lockPath, {
    pid: 41001,
    dataDir: dir,
    mode: 'host-managed',
    isPidAlive: (p) => p === 41001,
  });
  assert.equal(hostLock.acquired, true);
  const hostMeta = readSidecarLockMetadata(lockPath);
  assert.equal(hostMeta?.pid, 41001);
  assert.equal(hostMeta?.mode, 'host-managed');
  assert.equal(fs.statSync(lockPath).mode & 0o777, 0o600);

  const deniedStandalone = acquireManagedSidecarLock(lockPath, {
    pid: 41002,
    dataDir: dir,
    mode: 'standalone-control',
    isPidAlive: (p) => p === 41001,
  });
  assert.equal(deniedStandalone.acquired, false);
  assert.equal(deniedStandalone.holder?.pid, 41001);
  assert.equal(deniedStandalone.holder?.mode, 'host-managed');

  assert.throws(
    () =>
      acquireManagedSidecarLock(path.join(dir, 'bad-mode.lock'), {
        pid: 41003,
        dataDir: dir,
        mode: 'invalid-mode',
        isPidAlive: () => false,
      }),
    /mode|host-managed|standalone-control/i
  );

  // Dead PID reclaim switches mode cleanly to standalone-control
  const reclaimed = acquireManagedSidecarLock(lockPath, {
    pid: 41002,
    dataDir: dir,
    mode: 'standalone-control',
    isPidAlive: () => false,
  });
  assert.equal(reclaimed.acquired, true);
  assert.equal(readSidecarLockMetadata(lockPath)?.mode, 'standalone-control');

  // Reverse contention: host-managed cannot enter while standalone-control is live
  const deniedHost = acquireManagedSidecarLock(lockPath, {
    pid: 41004,
    dataDir: dir,
    mode: 'host-managed',
    isPidAlive: (p) => p === 41002,
  });
  assert.equal(deniedHost.acquired, false);
  assert.equal(deniedHost.holder?.pid, 41002);
  assert.equal(deniedHost.holder?.mode, 'standalone-control');

  // db prune-orphans --apply guard blocks when standalone-control holds sidecar.lock
  assert.throws(
    () => assertNoActiveSidecarLock(dir, { isPidAlive: (p) => p === 41002 }),
    /41002|active|sidecar/i
  );

  assert.equal(fs.existsSync(path.join(dir, 'control.lock')), false);
  assert.equal(releaseManagedSidecarLock(reclaimed), true);
  assert.equal(fs.existsSync(lockPath), false);
});

test('config: persists controlServer with opt-in default false and normalizes patches', (t) => {
  const dir = makeTmpDir(t, 'gtd-cfg-ctrl-');
  const cfgPath = path.join(dir, 'config.json');

  const defaults = createDefaultConfig();
  assert.deepEqual(defaults.controlServer, {
    enabled: false,
    host: '127.0.0.1',
    port: 0,
    displayName: '',
  });

  // Legacy config.json without controlServer defaults cleanly to opt-in disabled
  fs.writeFileSync(cfgPath, JSON.stringify({ version: 1, dispatchEnabled: false }), 'utf8');
  const loadedLegacy = loadConfig(cfgPath);
  assert.deepEqual(loadedLegacy.controlServer, {
    enabled: false,
    host: '127.0.0.1',
    port: 0,
    displayName: '',
  });

  // normalizeConfig keeps valid overrides and normalizes invalid fields safely
  const custom = normalizeConfig({
    controlServer: { enabled: true, host: '::1', port: 8443, displayName: 'Primary Hub' },
  });
  assert.deepEqual(custom.controlServer, {
    enabled: true,
    host: '::1',
    port: 8443,
    displayName: 'Primary Hub',
  });

  const clamped = normalizeConfig({
    controlServer: { enabled: false, host: '   ', port: 99999, displayName: '  Node A  ' },
  });
  assert.equal(clamped.controlServer.enabled, false);
  assert.equal(clamped.controlServer.host, '127.0.0.1');
  assert.equal(clamped.controlServer.port, 0);
  assert.equal(clamped.controlServer.displayName, 'Node A');

  // applyGlobalConfigPatch merges controlServer without losing sibling fields
  const patched = applyGlobalConfigPatch(defaults, {
    dispatchEnabled: true,
    controlServer: { enabled: true, displayName: 'Workstation' },
  });
  assert.equal(patched.dispatchEnabled, true);
  assert.deepEqual(patched.controlServer, {
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    displayName: 'Workstation',
  });

  saveConfig(patched, cfgPath);
  const reloaded = loadConfig(cfgPath);
  assert.deepEqual(reloaded.controlServer, patched.controlServer);
});

test('control-host: default enabled=false listens on zero ports; enabled=true starts HTTPS server and writes/clears control_runtime', async (t) => {
  const [controlHostMod, tlsPinMod] = await Promise.all([
    import(CONTROL_HOST_URL),
    import(CONTROL_TLS_PIN_URL),
  ]);
  assert.equal(typeof controlHostMod.createControlHost, 'function');

  // 1. Default disabled: zero listening ports, no DB open on stop, and no control_runtime written
  const disabledDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-host-off-'));
  const disabledCfgPath = writeControlConfig(disabledDir, {
    enabled: false,
    host: '127.0.0.1',
    port: 0,
    displayName: '',
  });
  const disabledDb = new DispatchDb(path.join(disabledDir, 'dispatch.db'));
  let disabledDbReads = 0;
  let offHost = null;
  t.after(async () => {
    try {
      await offHost?.stop();
    } finally {
      try {
        disabledDb.close();
      } finally {
        fs.rmSync(disabledDir, { recursive: true, force: true });
      }
    }
  });

  offHost = controlHostMod.createControlHost({
    getDbFn: () => {
      disabledDbReads += 1;
      return disabledDb;
    },
    getDataDirFn: () => disabledDir,
    loadConfigFn: () => loadConfig(disabledCfgPath),
    mode: 'host-managed',
  });
  const offRes = await offHost.start();
  assert.equal(offRes.started, false);
  assert.equal(offHost.getStatus(), null);
  assert.equal(disabledDbReads, 0);
  await offHost.stop();
  assert.equal(disabledDbReads, 0);
  assert.equal(disabledDb.getKv('control_runtime', null), null);
  assert.equal(fs.existsSync(path.join(disabledDir, 'endpoint.json')), false);
  assert.equal(fs.existsSync(path.join(disabledDir, 'control-endpoints')), false);

  // 2. Opt-in enabled: starts HTTPS server, stores control_runtime in kv_store, clears on stop
  const enabledDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-host-on-'));
  const enabledCfgPath = writeControlConfig(enabledDir, {
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    displayName: 'Host Managed',
  });
  const enabledDb = new DispatchDb(path.join(enabledDir, 'dispatch.db'));
  let onHost = null;
  t.after(async () => {
    try {
      await onHost?.stop();
    } finally {
      try {
        enabledDb.close();
      } finally {
        fs.rmSync(enabledDir, { recursive: true, force: true });
      }
    }
  });

  onHost = controlHostMod.createControlHost({
    getDbFn: () => enabledDb,
    getDataDirFn: () => enabledDir,
    loadConfigFn: () => loadConfig(enabledCfgPath),
    mode: 'host-managed',
  });

  const onRes = await onHost.start();
  assert.equal(onRes.started, true);
  const runtime = enabledDb.getKv('control_runtime', null);
  assert.ok(runtime, 'expected kv_store.control_runtime to be persisted');
  assert.match(runtime.url, /^https:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(runtime.host, '127.0.0.1');
  assert.ok(runtime.port > 0);
  assert.equal(runtime.pid, process.pid);
  assert.equal(runtime.mode, 'host-managed');
  assert.match(runtime.pubKeyFp, /^[0-9a-f]{64}$/);
  assert.ok(runtime.instanceBootId);
  assert.equal(typeof runtime.startedAt, 'number');
  assert.equal(fs.existsSync(path.join(enabledDir, 'endpoint.json')), false);
  assert.equal(fs.existsSync(path.join(enabledDir, 'control-endpoints')), false);

  const health = await tlsPinMod.pinnedHttpsRequest({
    url: runtime.url,
    expectedPubKeyFp: runtime.pubKeyFp,
    method: 'GET',
    path: '/v1/health',
  });
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.proto, 1);
  assert.equal(health.body.instanceBootId, runtime.instanceBootId);

  await onHost.stop();
  assert.equal(enabledDb.getKv('control_runtime', null), null);
});

test('daemon: host-managed Sidecar and standalone Control Daemon strictly reject dual-active via CONTROL_ALREADY_RUNNING', async (t) => {
  const controlDaemonMod = await import(CONTROL_DAEMON_URL);
  assert.equal(typeof controlDaemonMod.startControlDaemon, 'function');

  // Case A: host-managed holds sidecar.lock -> standalone start fails closed with CONTROL_ALREADY_RUNNING
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mutex-host-'));
  const hostCfgPath = writeControlConfig(hostDir, {
    enabled: false,
    host: '127.0.0.1',
    port: 0,
    displayName: '',
  });
  const hostLockPath = path.join(hostDir, 'sidecar.lock');
  const liveHostLock = acquireManagedSidecarLock(hostLockPath, {
    pid: process.pid,
    dataDir: hostDir,
    mode: 'host-managed',
    isPidAlive: () => true,
  });
  assert.equal(liveHostLock.acquired, true);
  t.after(() => {
    try {
      releaseManagedSidecarLock(liveHostLock);
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });

  const deniedStandalone = await controlDaemonMod.startControlDaemon({
    dataDir: hostDir,
    configPath: hostCfgPath,
    acquireLockFn: (lp = hostLockPath) =>
      acquireManagedSidecarLock(lp, {
        pid: process.pid + 1000,
        dataDir: hostDir,
        mode: 'standalone-control',
        isPidAlive: (p) => p === process.pid,
      }),
    createRunnerFn: () => makeStubRunner().runner,
    processObj: makeFakeProcess(process.pid + 1000),
  });
  assert.equal(deniedStandalone.started, false);
  assert.equal(deniedStandalone.code, 'CONTROL_ALREADY_RUNNING');
  assert.equal(deniedStandalone.pid, process.pid);
  assert.equal(deniedStandalone.mode, 'host-managed');

  // Case B: standalone Control Daemon holds sidecar.lock -> host-managed Sidecar fails closed
  const standaloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mutex-ctrl-'));
  const standaloneCfgPath = writeControlConfig(standaloneDir, {
    enabled: false,
    host: '127.0.0.1',
    port: 0,
    displayName: '',
  });
  const standaloneDb = new DispatchDb(path.join(standaloneDir, 'dispatch.db'));
  let startedStandalone = null;
  t.after(async () => {
    try {
      await startedStandalone?.stop?.('TEST_CLEANUP');
    } finally {
      try {
        standaloneDb.close();
      } finally {
        fs.rmSync(standaloneDir, { recursive: true, force: true });
      }
    }
  });
  const stub = makeStubRunner();
  const fakeProc = makeFakeProcess(process.pid);

  startedStandalone = await controlDaemonMod.startControlDaemon({
    dataDir: standaloneDir,
    configPath: standaloneCfgPath,
    getDbFn: () => standaloneDb,
    loadConfigFn: () => loadConfig(standaloneCfgPath),
    createRunnerFn: () => stub.runner,
    processObj: fakeProc,
  });
  assert.equal(startedStandalone.started, true);
  assert.equal(startedStandalone.mode, 'standalone-control');
  assert.equal(stub.state.started, 1);
  assert.equal(readSidecarLockMetadata(path.join(standaloneDir, 'sidecar.lock'))?.mode, 'standalone-control');
  assert.equal(fs.existsSync(path.join(standaloneDir, 'control.lock')), false);
  assert.equal(standaloneDb.getKv('control_runtime', null)?.mode, 'standalone-control');

  const deniedHost = startDaemonProcess({
    env: { GTD_HOST_ID: 'antigravity', GITHUB_TASK_DISPATCH_DATA_DIR: standaloneDir },
    getDataDirFn: () => standaloneDir,
    acquireLockFn: () =>
      acquireManagedSidecarLock(path.join(standaloneDir, 'sidecar.lock'), {
        pid: process.pid + 2000,
        dataDir: standaloneDir,
        mode: 'host-managed',
        isPidAlive: (p) => p === process.pid,
      }),
    createRunnerFn: () => {
      throw new Error('must not start a second runner while standalone daemon owns sidecar.lock');
    },
    processObj: makeFakeProcess(process.pid + 2000),
  });
  assert.equal(deniedHost.started, false);
  assert.equal(deniedHost.code, 'CONTROL_ALREADY_RUNNING');
  assert.equal(deniedHost.pid, process.pid);
  assert.equal(deniedHost.mode, 'standalone-control');

  await startedStandalone.stop('SIGTERM');
  assert.equal(stub.state.stopped, 1);
  assert.equal(standaloneDb.getKv('control_runtime', null), null);
  assert.equal(fs.existsSync(path.join(standaloneDir, 'sidecar.lock')), false);

  // Case C: startDaemonProcess default acquireLockFn acquires sidecar.lock with mode='host-managed'
  // and blocks when another live standalone-control process already owns sidecar.lock
  const defaultLockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-default-lock-'));
  const defaultLockDb = new DispatchDb(path.join(defaultLockDir, 'dispatch.db'));
  let defaultHostProc = null;
  let blockerChild = null;
  t.after(async () => {
    try {
      if (blockerChild?.pid && isProcessAlive(blockerChild.pid)) {
        try {
          process.kill(blockerChild.pid, 'SIGKILL');
        } catch (killErr) {
          if (killErr?.code !== 'ESRCH') {
            throw killErr;
          }
        }
      }
      await defaultHostProc?.controlHost?.stop?.();
      await defaultHostProc?.runner?.stop?.({ closeDb: false, writeStoppedHeartbeat: false });
      releaseManagedSidecarLock(defaultHostProc?.daemonLock);
    } finally {
      try {
        defaultLockDb.close();
      } finally {
        fs.rmSync(defaultLockDir, { recursive: true, force: true });
      }
    }
  });
  const defaultHostStub = makeStubRunner();
  defaultHostProc = startDaemonProcess({
    env: { GTD_HOST_ID: 'antigravity', GITHUB_TASK_DISPATCH_DATA_DIR: defaultLockDir },
    resolveHostFn: () => ({ id: 'antigravity', capabilities: { sidecarHost: 'none' } }),
    isPausedFn: () => false,
    getDataDirFn: () => defaultLockDir,
    createRunnerFn: () => defaultHostStub.runner,
    createControlHostFn: () => ({ start: async () => ({ started: false }), stop: async () => {} }),
    getDbFn: () => defaultLockDb,
    processObj: makeFakeProcess(process.pid),
  });
  assert.equal(defaultHostProc.started, true);
  assert.equal(readSidecarLockMetadata(path.join(defaultLockDir, 'sidecar.lock'))?.mode, 'host-managed');
  assert.equal(releaseManagedSidecarLock(defaultHostProc.daemonLock), true);
  await defaultHostProc.runner.stop({ closeDb: false, writeStoppedHeartbeat: false });
  defaultHostProc = null;

  blockerChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    blockerChild.once('error', reject);
    blockerChild.once('spawn', resolve);
  });
  const blockerLock = acquireManagedSidecarLock(path.join(defaultLockDir, 'sidecar.lock'), {
    pid: blockerChild.pid,
    dataDir: defaultLockDir,
    mode: 'standalone-control',
  });
  assert.equal(blockerLock.acquired, true);
  const blockedFakeProc = makeFakeProcess(process.pid);
  const blockedDefaultRes = startDaemonProcess({
    env: { GTD_HOST_ID: 'antigravity', GITHUB_TASK_DISPATCH_DATA_DIR: defaultLockDir },
    resolveHostFn: () => ({ id: 'antigravity', capabilities: { sidecarHost: 'none' } }),
    getDataDirFn: () => defaultLockDir,
    createRunnerFn: () => {
      throw new Error('must not create runner when standalone-control lock is held');
    },
    processObj: blockedFakeProc,
  });
  assert.equal(blockedDefaultRes.started, false);
  assert.equal(blockedDefaultRes.code, 'CONTROL_ALREADY_RUNNING');
  assert.equal(blockedDefaultRes.pid, blockerChild.pid);
  assert.equal(blockedDefaultRes.mode, 'standalone-control');
  assert.deepEqual(blockedFakeProc.exitCodes, [0]);
  blockerChild.kill('SIGKILL');
  releaseManagedSidecarLock(blockerLock);
});

test('cli: full isolated loop init -> daemon start/status -> pair create/accept -> state/salt -> peers list/revoke -> daemon stop', async (t) => {
  for (const cmd of EXPECTED_CONTROL_COMMANDS) {
    assert.equal(CLI_COMMANDS.includes(cmd), true, `CLI_COMMANDS missing "${cmd}"`);
  }

  const [identityMod, envelopeMod, tlsPinMod] = await Promise.all([
    import(CLUSTER_IDENTITY_URL),
    import(CLUSTER_ENVELOPE_URL),
    import(CONTROL_TLS_PIN_URL),
  ]);

  const { dir: serverDir, trackPid } = makeDaemonServerDir(t, 'gtd-cli-srv-');
  const clientDir = makeTmpDir(t, 'gtd-cli-cli-');

  // 1. control init (idempotent across repeated calls)
  const init1 = runCliSubprocess(['control', 'init', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(init1.status, 0, init1.stderr);
  assert.match(init1.json.nodeId, /^node:[0-9a-f]{16}$/);
  assert.match(init1.json.pubKeyFp, /^[0-9a-f]{64}$/);
  assert.ok(init1.json.clusterId);
  assert.equal(init1.json.controlEpoch, 1);

  const init2 = runCliSubprocess(['control', 'init', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(init2.status, 0, init2.stderr);
  assert.deepEqual(init2.json, init1.json);

  // 2. control daemon start & status
  const startRes = runCliSubprocess(['control', 'daemon', 'start', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(startRes.status, 0, startRes.stderr);

  const statusRes = runCliSubprocess(['control', 'daemon', 'status', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(statusRes.status, 0, statusRes.stderr);
  trackPid(statusRes.json.pid);
  assert.equal(statusRes.json.running, true);
  assert.equal(statusRes.json.mode, 'standalone-control');
  assert.equal(statusRes.json.pubKeyFp, init1.json.pubKeyFp);
  assert.match(statusRes.json.url, /^https:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(Number.isInteger(statusRes.json.pid) && statusRes.json.pid > 0);
  assert.equal(fs.existsSync(path.join(serverDir, 'endpoint.json')), false);
  assert.equal(fs.existsSync(path.join(serverDir, 'control-endpoints')), false);
  assert.equal(fs.existsSync(path.join(serverDir, 'control.lock')), false);

  // Starting again while live must fail closed with CONTROL_ALREADY_RUNNING
  const dupStart = runCliSubprocess(['control', 'daemon', 'start', '--data-dir', serverDir], { dataDir: serverDir });
  assert.notEqual(dupStart.status, 0);
  assert.match(`${dupStart.stderr}\n${dupStart.stdout}`, /CONTROL_ALREADY_RUNNING/);
  assert.match(`${dupStart.stderr}\n${dupStart.stdout}`, new RegExp(String(statusRes.json.pid)));
  assert.match(`${dupStart.stderr}\n${dupStart.stdout}`, /standalone-control/);

  // 3. control pair create auto-discovers runtime URL from kv_store['control_runtime']
  const voucher1 = runCliSubprocess(['control', 'pair', 'create', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(voucher1.status, 0, voucher1.stderr);
  assert.ok(voucher1.json.voucherId);
  assert.equal(voucher1.json.url, statusRes.json.url);
  assert.equal(voucher1.json.pubKeyFp, init1.json.pubKeyFp);
  assert.ok(voucher1.json.pairingToken);
  assert.equal(typeof voucher1.json.expiresAt, 'number');

  // Repeating pair create must not disturb existing identity or cluster_state
  const voucher2 = runCliSubprocess(['control', 'pair', 'create', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(voucher2.status, 0, voucher2.stderr);
  assert.notEqual(voucher2.json.voucherId, voucher1.json.voucherId);
  const initCheck = runCliSubprocess(['control', 'init', '--data-dir', serverDir], { dataDir: serverDir });
  assert.deepEqual(initCheck.json, init1.json);

  // 4. control pair accept from isolated Thin Client dataDir
  const acceptRes = runCliSubprocess(
    [
      'control',
      'pair',
      'accept',
      '--data-dir',
      clientDir,
      '--url',
      voucher1.json.url,
      '--voucher-id',
      voucher1.json.voucherId,
      '--token',
      voucher1.json.pairingToken,
      '--pub-key-fp',
      voucher1.json.pubKeyFp,
    ],
    { dataDir: clientDir }
  );
  assert.equal(acceptRes.status, 0, acceptRes.stderr);

  const clientId = identityMod.loadOrCreateNodeIdentity(clientDir);
  const center = { nodeId: init1.json.nodeId, pubKeyFp: init1.json.pubKeyFp };

  // 5. Paired client accesses /v1/state and /v1/cluster/salt via pinnedHttpsRequest
  const stateRes = await tlsPinMod.pinnedHttpsRequest({
    url: statusRes.json.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
    envelope: signGetRequest(envelopeMod, { reqPath: '/v1/state', sender: clientId, center }),
  });
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.body.centerNodeId, center.nodeId);

  const saltRes = await tlsPinMod.pinnedHttpsRequest({
    url: statusRes.json.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/cluster/salt',
    envelope: signGetRequest(envelopeMod, { reqPath: '/v1/cluster/salt', sender: clientId, center }),
  });
  assert.equal(saltRes.status, 200);
  const oldSaltEpoch = saltRes.body.saltEpoch;
  const oldSalt = saltRes.body.clusterSalt;
  assert.ok(oldSalt);

  // 6. control peers list shows paired peer
  const peersList = runCliSubprocess(['control', 'peers', 'list', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(peersList.status, 0, peersList.stderr);
  const peerRows = Array.isArray(peersList.json) ? peersList.json : peersList.json?.peers || [];
  assert.ok(peerRows.some((p) => (p.nodeId || p.node_id) === clientId.nodeId));

  // 7. control peers revoke bumps saltEpoch + 1 and rotates clusterSalt
  const revokeRes = runCliSubprocess(
    ['control', 'peers', 'revoke', '--data-dir', serverDir, '--node-id', clientId.nodeId],
    { dataDir: serverDir }
  );
  assert.equal(revokeRes.status, 0, revokeRes.stderr);

  const serverDb = new DispatchDb(path.join(serverDir, 'dispatch.db'));
  try {
    const cs = serverDb.conn.prepare('SELECT salt_epoch, cluster_salt FROM cluster_state WHERE id = 1').get();
    assert.equal(cs.salt_epoch, oldSaltEpoch + 1);
    assert.notEqual(cs.cluster_salt, oldSalt);
  } finally {
    serverDb.close();
  }

  // Revoked peer is immediately rejected on subsequent signed requests
  const stateAfter = await tlsPinMod.pinnedHttpsRequest({
    url: statusRes.json.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
    envelope: signGetRequest(envelopeMod, { reqPath: '/v1/state', sender: clientId, center }),
  });
  assert.equal(stateAfter.status, 403);
  assert.equal(stateAfter.body?.code || stateAfter.body?.error, 'PEER_REVOKED');

  const saltAfter = await tlsPinMod.pinnedHttpsRequest({
    url: statusRes.json.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/cluster/salt',
    envelope: signGetRequest(envelopeMod, { reqPath: '/v1/cluster/salt', sender: clientId, center }),
  });
  assert.equal(saltAfter.status, 403);
  assert.equal(saltAfter.body?.code || saltAfter.body?.error, 'PEER_REVOKED');

  // 8. control daemon stop gracefully removes sidecar.lock and clears control_runtime
  const stopRes = runCliSubprocess(['control', 'daemon', 'stop', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(stopRes.status, 0, stopRes.stderr);
  assert.equal(fs.existsSync(path.join(serverDir, 'sidecar.lock')), false);

  const dbAfterStop = new DispatchDb(path.join(serverDir, 'dispatch.db'));
  try {
    assert.equal(dbAfterStop.getKv('control_runtime', null), null);
  } finally {
    dbAfterStop.close();
  }

  const statusAfterStop = runCliSubprocess(['control', 'daemon', 'status', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(statusAfterStop.status, 0, statusAfterStop.stderr);
  assert.equal(statusAfterStop.json.running, false);
});

test('cli: pair accept rejects wrong fingerprint, wrong token, and expired voucher without persisting peer; daemon reclaims dead lock', (t) => {
  const { dir: serverDir, trackPid } = makeDaemonServerDir(t, 'gtd-cli-neg-srv-');
  const clientDir = makeTmpDir(t, 'gtd-cli-neg-cli-');

  assert.equal(runCliSubprocess(['control', 'init', '--data-dir', serverDir], { dataDir: serverDir }).status, 0);
  const startRes = runCliSubprocess(['control', 'daemon', 'start', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(startRes.status, 0, startRes.stderr);
  trackPid(startRes.json?.pid);

  const voucher = runCliSubprocess(['control', 'pair', 'create', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(voucher.status, 0, voucher.stderr);

  // Wrong pubKeyFp
  const wrongFp = '0'.repeat(64);
  const badFpRes = runCliSubprocess(
    [
      'control',
      'pair',
      'accept',
      '--data-dir',
      clientDir,
      '--url',
      voucher.json.url,
      '--voucher-id',
      voucher.json.voucherId,
      '--token',
      voucher.json.pairingToken,
      '--pub-key-fp',
      wrongFp,
    ],
    { dataDir: clientDir }
  );
  assert.notEqual(badFpRes.status, 0);

  // Wrong pairingToken
  const badTokRes = runCliSubprocess(
    [
      'control',
      'pair',
      'accept',
      '--data-dir',
      clientDir,
      '--url',
      voucher.json.url,
      '--voucher-id',
      voucher.json.voucherId,
      '--token',
      'f'.repeat(64),
      '--pub-key-fp',
      voucher.json.pubKeyFp,
    ],
    { dataDir: clientDir }
  );
  assert.notEqual(badTokRes.status, 0);

  // Expired voucher with real token
  const expiredVoucher = runCliSubprocess(['control', 'pair', 'create', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(expiredVoucher.status, 0, expiredVoucher.stderr);
  const srvDb = new DispatchDb(path.join(serverDir, 'dispatch.db'));
  try {
    srvDb.conn
      .prepare('UPDATE pairing_vouchers SET expires_at = ? WHERE voucher_id = ?')
      .run(Date.now() - 10_000, expiredVoucher.json.voucherId);
  } finally {
    srvDb.close();
  }
  const expRes = runCliSubprocess(
    [
      'control',
      'pair',
      'accept',
      '--data-dir',
      clientDir,
      '--url',
      expiredVoucher.json.url,
      '--voucher-id',
      expiredVoucher.json.voucherId,
      '--token',
      expiredVoucher.json.pairingToken,
      '--pub-key-fp',
      expiredVoucher.json.pubKeyFp,
    ],
    { dataDir: clientDir }
  );
  assert.notEqual(expRes.status, 0);

  const checkDb = new DispatchDb(path.join(serverDir, 'dispatch.db'));
  try {
    assert.equal(checkDb.conn.prepare('SELECT COUNT(*) AS cnt FROM trusted_peers').get().cnt, 0);
  } finally {
    checkDb.close();
  }

  // Stop daemon, plant stale lock with a confirmed-dead PID and host-managed mode, verify reclaim
  assert.equal(runCliSubprocess(['control', 'daemon', 'stop', '--data-dir', serverDir], { dataDir: serverDir }).status, 0);
  const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  const deadPid = deadChild.pid;
  assert.ok(deadPid && !isProcessAlive(deadPid));
  fs.writeFileSync(
    path.join(serverDir, 'sidecar.lock'),
    JSON.stringify({ pid: deadPid, startedAt: Date.now() - 60_000, dataDir: serverDir, mode: 'host-managed' }),
    { encoding: 'utf8', mode: 0o600 }
  );

  const reclaimStart = runCliSubprocess(['control', 'daemon', 'start', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(reclaimStart.status, 0, reclaimStart.stderr);
  trackPid(reclaimStart.json?.pid);
  const reclaimStatus = runCliSubprocess(['control', 'daemon', 'status', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(reclaimStatus.status, 0, reclaimStatus.stderr);
  assert.equal(reclaimStatus.json.running, true);
  assert.equal(reclaimStatus.json.mode, 'standalone-control');
  assert.notEqual(reclaimStatus.json.pid, deadPid);
  trackPid(reclaimStatus.json.pid);

  const reclaimStop = runCliSubprocess(['control', 'daemon', 'stop', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(reclaimStop.status, 0, reclaimStop.stderr);
  assert.equal(fs.existsSync(path.join(serverDir, 'sidecar.lock')), false);
  assert.equal(isProcessAlive(reclaimStatus.json.pid), false);
});

test('cli & daemon: fail-closed validation rejects invalid --port, empty --host, and unknown flags without spawning', async (t) => {
  const { dir: serverDir } = makeDaemonServerDir(t, 'gtd-cli-invalid-');
  const controlDaemonMod = await import(CONTROL_DAEMON_URL);

  for (const args of [
    ['control', 'daemon', 'start', '--data-dir', serverDir, '--port', '99999'],
    ['control', 'daemon', 'start', '--data-dir', serverDir, '--port', '-5'],
    ['control', 'daemon', 'start', '--data-dir', serverDir, '--port', '1.5'],
    ['control', 'daemon', 'start', '--data-dir', serverDir, '--port', 'abc'],
    ['control', 'daemon', 'start', '--data-dir', serverDir, '--port', ''],
    ['control', 'daemon', 'start', '--data-dir', serverDir, '--host', ''],
    ['control', 'daemon', 'start', '--data-dir', serverDir, '--host', '   '],
    ['control', 'daemon', 'start', '--data-dir', serverDir, '--unknown-flag', 'x'],
    ['control', 'init', '--data-dir', serverDir, '--unknown-flag', 'x'],
    ['control', 'init', '--data-dir', serverDir, 'unexpected-pos'],
  ]) {
    const res = runCliSubprocess(args, { dataDir: serverDir });
    assert.notEqual(res.status, 0, `expected failure for ${args.join(' ')}`);
    assert.equal(fs.existsSync(path.join(serverDir, 'sidecar.lock')), false);
  }

  const statusRes = runCliSubprocess(['control', 'daemon', 'status', '--data-dir', serverDir], { dataDir: serverDir });
  assert.equal(statusRes.status, 0, statusRes.stderr);
  assert.equal(statusRes.json.running, false);

  assert.throws(() => controlDaemonMod.parseDaemonCliArgs(['--port', '99999']), /0 and 65535/);
  assert.throws(() => controlDaemonMod.parseDaemonCliArgs(['--port', '-5']), /0 and 65535/);
  assert.throws(() => controlDaemonMod.parseDaemonCliArgs(['--host', '']), /non-empty host/);
  assert.throws(() => controlDaemonMod.parseDaemonCliArgs(['--unknown', '1']), /Unknown argument/);
  await assert.rejects(
    () => controlDaemonMod.startControlDaemon({ dataDir: serverDir, port: 99999 }),
    /0 and 65535/
  );
  await assert.rejects(
    () => controlDaemonMod.startControlDaemon({ dataDir: serverDir, host: '' }),
    /non-empty host/
  );
  assert.equal(fs.existsSync(path.join(serverDir, 'sidecar.lock')), false);

  // When waitForDaemonReady times out, handleDaemonStart sends SIGTERM and calls unref()
  const { runControlCliCommand } = await import(pathToFileURL(path.join(WORKTREE_ROOT, 'src/cli/control.mjs')).href);
  let spawnedChild = null;
  let unrefCalled = false;
  await assert.rejects(
    () =>
      runControlCliCommand('control daemon start', {
        flags: { 'data-dir': serverDir },
        _readyTimeoutMs: 60,
        _spawnFn: () => {
          const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
            detached: true,
            stdio: 'ignore',
          });
          const origUnref = child.unref.bind(child);
          child.unref = () => {
            unrefCalled = true;
            return origUnref();
          };
          spawnedChild = child;
          return child;
        },
      }),
    /Timed out waiting for control daemon/
  );
  assert.equal(unrefCalled, true);
  assert.ok(spawnedChild?.pid);
  // Give OS a brief moment to reap SIGTERM'd child
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(isProcessAlive(spawnedChild.pid), false);
});

test('structural: line budgets, help docs, new modules, zero control.lock, and zero endpoint.json persistence', () => {
  const newFiles = [
    'src/control/daemon.mjs',
    'src/sidecar/control-host.mjs',
    'src/cli/control.mjs',
    'src/cli/commands.mjs',
  ];
  for (const rel of newFiles) {
    const full = path.join(WORKTREE_ROOT, rel);
    assert.equal(fs.existsSync(full), true, `missing expected module ${rel}`);
    assert.ok(countLines(full) <= 800, `${rel} exceeds 800-line new file limit`);
  }

  assert.ok(countLines(path.join(WORKTREE_ROOT, 'src/sidecar/daemon.mjs')) <= 1051);
  assert.ok(countLines(path.join(WORKTREE_ROOT, 'src/cli/run-cli.mjs')) <= 1533);
  assert.ok(countLines(path.join(WORKTREE_ROOT, 'src/shared/config.mjs')) <= 1435);

  assert.ok(COMMAND_HELP.control, 'COMMAND_HELP.control missing');
  for (const rel of ['src/sidecar/control-host.mjs', 'src/control/daemon.mjs', 'src/cli/control.mjs']) {
    const text = fs.readFileSync(path.join(WORKTREE_ROOT, rel), 'utf8');
    assert.equal(text.includes('control.lock'), false, `${rel} must not use control.lock`);
    assert.equal(text.includes('endpoint.json'), false, `${rel} must not persist endpoint.json`);
    assert.equal(text.includes('control-endpoints'), false, `${rel} must not use control-endpoints/`);
  }

  for (const full of walkSourceFiles(path.join(WORKTREE_ROOT, 'src'))) {
    const rel = path.relative(WORKTREE_ROOT, full);
    const text = fs.readFileSync(full, 'utf8');
    assert.equal(text.includes('control.lock'), false, `${rel} must not reference control.lock`);
  }
});
