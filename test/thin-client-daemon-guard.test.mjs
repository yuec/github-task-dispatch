import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import * as discoveryConfigMod from '../src/shared/cluster/discovery-config.mjs';
import * as clientStateMod from '../src/server/client-state.mjs';
import { loadConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { setSidecarPaused, sidecarPaused } from '../src/shared/hosts/sidecar-launcher.mjs';
import * as sidecarCtlMod from '../src/shared/hosts/sidecar-ctl.mjs';
import { createSidecarRunner, startDaemonProcess } from '../src/sidecar/daemon.mjs';
import { startControlDaemon } from '../src/control/daemon.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const THIN_CLIENT_GUARD_URL = pathToFileURL(
  path.join(WORKTREE_ROOT, 'src/sidecar/thin-client-guard.mjs')
).href;
const CODEX_SIDECAR_CTL = path.join(WORKTREE_ROOT, 'adapters/codex/sidecar-ctl.mjs');
const CONTROL_DAEMON_SCRIPT = path.join(WORKTREE_ROOT, 'src/control/daemon.mjs');
const MIDDLE_DOT = '\u00b7';
const TEST_FP = 'a'.repeat(64);
const TEST_URL = 'https://center.example.test:9443';
const SCOPE_A = 'github.com|acct-a|acme/app';

const countLines = (text) => (text ? text.replace(/\r?\n$/, '').split(/\r?\n/).length : 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeTmpDir(t, prefix = 'gtd-tc-guard-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(pred, { timeoutMs = 2000, intervalMs = 15, message = 'timed out' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(intervalMs);
  }
  assert.equal(Boolean(pred()), true, message);
}

function makeFakeProcess(pid = process.pid) {
  const listeners = new Map();
  const exitCodes = [];
  return {
    pid,
    exitCode: undefined,
    exitCodes,
    on(event, handler) {
      listeners.set(event, [...(listeners.get(event) || []), handler]);
    },
    off(event, handler) {
      listeners.set(event, (listeners.get(event) || []).filter((fn) => fn !== handler));
    },
    exit(code = 0) {
      exitCodes.push(code);
      this.exitCode = code;
    },
    emitSignal(signal) {
      for (const fn of [...(listeners.get(signal) || [])]) fn(signal);
    },
  };
}

function makeLocalConfig(dataDir, { withChannel = true, withRepo = true } = {}) {
  return {
    version: 3,
    dispatchEnabled: true,
    pollIntervalSec: 10,
    channelPollIntervalSec: 3,
    controlServer: { enabled: false, host: '127.0.0.1', port: 0, displayName: 'Local' },
    controlClient: {
      discoveryMode: 'lan',
      manualUrl: '',
      expectedPubKeyFp: '',
      registryUrl: '',
      remoteDispatchEnabled: true,
      scopeMappings: [],
    },
    githubAccounts: [{ id: 'acct-a', host: 'github.com', label: 'A', source: 'gh-cli' }],
    channelAccounts: withChannel
      ? [{ id: 'slack-a', provider: 'slack', transportMode: 'socket', accountId: 'U1', teamId: 'T1' }]
      : [],
    repos: withRepo
      ? [{
          id: `repo:${SCOPE_A}`,
          scopeKey: SCOPE_A,
          gitHost: 'github.com',
          accountId: 'acct-a',
          repo: 'acme/app',
          alias: 'app',
          localPath: dataDir,
          enabled: true,
        }]
      : [],
    subscriptions: withChannel
      ? [{
          id: 'sub:app:control',
          scopeKey: SCOPE_A,
          repo: 'acme/app',
          unit: 'Control',
          role: 'control',
          enabled: true,
          humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-a', channelId: 'C1' },
        }]
      : [],
  };
}

function makeThinClientConfig(dataDir, opts = {}) {
  const {
    manualUrl = TEST_URL,
    expectedPubKeyFp = TEST_FP,
    controlServerEnabled = false,
    dispatchEnabled = true,
    withChannel = true,
    withRepo = true,
  } = opts;
  const base = makeLocalConfig(dataDir, { withChannel, withRepo });
  return {
    ...base,
    dispatchEnabled,
    controlServer: { ...base.controlServer, enabled: controlServerEnabled },
    controlClient: { ...base.controlClient, discoveryMode: 'manual', manualUrl, expectedPubKeyFp },
  };
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeFakeHostAdapter(id = 'antigravity') {
  return {
    id,
    name: id,
    capabilities: { sidecarHost: 'none', hostDelivery: false },
    resolveDataDir: ({ homeDir = os.homedir() } = {}) => path.join(homeDir, '.fake-gtd'),
    listConversations: async () => [],
  };
}

function makeFakeSocketManager() {
  const calls = { reconcile: 0, stop: 0, forceReconnectAll: 0 };
  return {
    calls,
    reconcile() { calls.reconcile += 1; },
    stop() { calls.stop += 1; },
    forceReconnectAll() { calls.forceReconnectAll += 1; },
    needsCatchUp: () => false,
    getCatchUpEpoch: () => 0,
    isSubscriptionSocketActive: () => false,
    markCatchUpDone() {},
  };
}

function makeFakeControlHost() {
  const calls = { start: 0, stop: 0, syncWithConfig: 0 };
  let onRebindSettled = null;
  let onFenceChanged = null;
  return {
    calls,
    triggerRebindSettled(evt) { onRebindSettled?.(evt); },
    triggerFenceChanged() { onFenceChanged?.(); },
    setOnRebindSettled(fn) { onRebindSettled = fn; },
    setOnFenceChanged(fn) { onFenceChanged = fn; },
    publishEvent() {},
    async start() { calls.start += 1; return { started: false }; },
    async stop() { calls.stop += 1; },
    async syncWithConfig() { calls.syncWithConfig += 1; },
  };
}

function makeDbWithHeartbeat(t, dataDir, seedHeartbeat = null) {
  const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
  t.after(() => {
    if (db.conn?.open !== false) db.close();
  });
  if (seedHeartbeat) db.setKv('sidecar_heartbeat', seedHeartbeat, Date.now());
  return db;
}

function makeHookTestRunner(t, dir, cfgRef, deps) {
  const runner = createSidecarRunner({
    loadConfigFn: () => cfgRef.current,
    getDbFn: () => deps.db,
    closeDbFn: () => {},
    configPath: path.join(dir, 'config.json'),
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    factoryRefreshIntervalMs: 0,
    userSyncIntervalMs: 0,
    nowFn: () => deps.clockMs,
    socketManager: deps.socketManager,
    controlHost: deps.controlHost,
    hostAdapter: makeFakeHostAdapter(),
    runTickFn: async () => {},
    pollChannelsFn: async () => { deps.polls += 1; return []; },
    drainChannelsFn: async () => { deps.drains += 1; },
    onThinClientMode: () => { deps.thinMode += 1; },
  });
  t.after(() => runner.stop({ closeDb: false, writeStoppedHeartbeat: false }));
  return runner;
}

test('structural gates: daemon <= 1040, thin-client-guard <= 800, browser-safe discovery-config, zero U+00B7', () => {
  const guardPath = path.join(WORKTREE_ROOT, 'src/sidecar/thin-client-guard.mjs');
  assert.equal(fs.existsSync(guardPath), true, 'missing src/sidecar/thin-client-guard.mjs');
  const guardText = fs.readFileSync(guardPath, 'utf8');
  assert.ok(countLines(guardText) <= 800, 'thin-client-guard.mjs must be <= 800 lines');
  assert.equal(guardText.includes(MIDDLE_DOT), false, 'thin-client-guard.mjs must not contain U+00B7');

  const daemonText = fs.readFileSync(path.join(WORKTREE_ROOT, 'src/sidecar/daemon.mjs'), 'utf8');
  assert.ok(
    countLines(daemonText) <= 1040,
    `src/sidecar/daemon.mjs (${countLines(daemonText)} lines) must stay <= 1040`
  );

  for (const rel of [
    'src/shared/cluster/discovery-config.mjs',
    'src/server/client-state.mjs',
    'src/shared/hosts/sidecar-ctl.mjs',
    'src/sidecar/daemon.mjs',
    'src/control/daemon.mjs',
  ]) {
    const content = fs.readFileSync(path.join(WORKTREE_ROOT, rel), 'utf8');
    assert.equal(content.includes(MIDDLE_DOT), false, `${rel} must not contain U+00B7`);
  }

  const discoveryText = fs.readFileSync(
    path.join(WORKTREE_ROOT, 'src/shared/cluster/discovery-config.mjs'),
    'utf8'
  );
  assert.equal(/from\s+['"]node:/.test(discoveryText), false, 'discovery-config.mjs must stay browser-safe');
});

test('hasControlClientPairing and isThinClientConfig live in discovery-config.mjs and are re-exported identically', () => {
  assert.equal(typeof discoveryConfigMod.hasControlClientPairing, 'function');
  assert.equal(typeof discoveryConfigMod.isThinClientConfig, 'function');
  assert.equal(clientStateMod.isThinClientConfig, discoveryConfigMod.isThinClientConfig);

  const cases = [
    ['null', null, false, false],
    ['empty object', {}, false, false],
    ['passive registryUrl only', { controlServer: { enabled: false }, controlClient: { registryUrl: TEST_URL } }, false, false],
    ['whitespace only', { controlServer: { enabled: false }, controlClient: { manualUrl: '  ', expectedPubKeyFp: '\t' } }, false, false],
    ['full paired', { controlServer: { enabled: false }, controlClient: { manualUrl: TEST_URL, expectedPubKeyFp: TEST_FP } }, true, true],
    ['half paired manualUrl only', { controlServer: { enabled: false }, controlClient: { manualUrl: TEST_URL, expectedPubKeyFp: '' } }, true, true],
    ['half paired fp only', { controlServer: { enabled: false }, controlClient: { manualUrl: '', expectedPubKeyFp: TEST_FP } }, true, true],
    ['controlServer enabled overrides thin client', { controlServer: { enabled: true }, controlClient: { manualUrl: TEST_URL, expectedPubKeyFp: TEST_FP } }, true, false],
  ];
  for (const [name, cfg, pair, thin] of cases) {
    assert.equal(discoveryConfigMod.hasControlClientPairing(cfg), pair, `${name}: hasControlClientPairing`);
    assert.equal(discoveryConfigMod.isThinClientConfig(cfg), thin, `${name}: isThinClientConfig`);
  }
});

test('thin-client-guard exports loadConfigAtDataDir, shouldBlockSidecarStart, and createSingleFlightShutdown', async (t) => {
  const guardMod = await import(THIN_CLIENT_GUARD_URL);
  assert.equal(typeof guardMod.loadConfigAtDataDir, 'function');
  assert.equal(typeof guardMod.shouldBlockSidecarStart, 'function');
  assert.equal(typeof guardMod.createSingleFlightShutdown, 'function');

  const dir = makeTmpDir(t);
  assert.equal(guardMod.shouldBlockSidecarStart(guardMod.loadConfigAtDataDir(dir)), false);

  writeJson(path.join(dir, 'config.json'), makeThinClientConfig(dir, { expectedPubKeyFp: '' }));
  assert.equal(guardMod.shouldBlockSidecarStart(guardMod.loadConfigAtDataDir(dir)), true);

  writeJson(path.join(dir, 'config.json'), makeThinClientConfig(dir, { controlServerEnabled: true }));
  assert.equal(guardMod.shouldBlockSidecarStart(guardMod.loadConfigAtDataDir(dir)), false);

  const gate = makeDeferred();
  const seenReasons = [];
  const shutdown = guardMod.createSingleFlightShutdown(async (reason) => {
    seenReasons.push(reason);
    await gate.promise;
    return `done:${reason}`;
  });
  const p1 = shutdown('thin_client_mode');
  const p2 = shutdown('SIGTERM');
  assert.equal(p1, p2);
  gate.resolve();
  assert.deepEqual(await Promise.all([p1, p2]), ['done:thin_client_mode', 'done:thin_client_mode']);
  assert.equal(await shutdown('SIGINT'), 'done:thin_client_mode');
  assert.deepEqual(seenReasons, ['thin_client_mode']);

  let failCalls = 0;
  const failShutdown = guardMod.createSingleFlightShutdown(async () => {
    failCalls += 1;
    throw new Error('shutdown boom');
  });
  await assert.rejects(() => failShutdown('a'), /shutdown boom/);
  await assert.rejects(() => failShutdown('b'), /shutdown boom/);
  assert.equal(failCalls, 1);
});

test('sidecar-ctl start rejects Thin Client (full and half-paired) without clearing sidecar.paused', async (t) => {
  for (const [name, opts] of [
    ['full', {}],
    ['manualUrl-only', { expectedPubKeyFp: '' }],
    ['fp-only', { manualUrl: '' }],
  ]) {
    const dir = makeTmpDir(t, `gtd-ctl-tc-${name}-`);
    writeJson(path.join(dir, 'config.json'), makeThinClientConfig(dir, opts));
    setSidecarPaused(dir, true);

    let setPausedCalls = 0;
    let ensureCalls = 0;
    const res = await sidecarCtlMod.runSidecarCtl({
      hostId: 'codex',
      command: 'start',
      dataDir: dir,
      setPausedFn: () => { setPausedCalls += 1; },
      ensureRunningFn: async () => { ensureCalls += 1; return { started: true }; },
    });
    assert.deepEqual(
      res,
      {
        ok: false,
        action: 'start',
        started: false,
        reason: 'thin_client_mode',
        code: 'THIN_CLIENT_MODE',
        dataDir: path.resolve(dir),
      },
      name
    );
    assert.equal(setPausedCalls, 0, `${name}: must not call setPausedFn`);
    assert.equal(ensureCalls, 0, `${name}: must not call ensureRunningFn`);
    assert.equal(sidecarPaused(dir), true, `${name}: sidecar.paused must stay true`);
  }

  const centerDir = makeTmpDir(t, 'gtd-ctl-center-');
  writeJson(path.join(centerDir, 'config.json'), makeThinClientConfig(centerDir, { controlServerEnabled: true }));
  setSidecarPaused(centerDir, true);
  let ensuredCenter = 0;
  const centerRes = await sidecarCtlMod.runSidecarCtl({
    hostId: 'codex',
    command: 'start',
    dataDir: centerDir,
    ensureRunningFn: async ({ dataDir }) => { ensuredCenter += 1; return { started: true, dataDir }; },
  });
  assert.equal(centerRes.ok, true);
  assert.equal(ensuredCenter, 1);
  assert.equal(sidecarPaused(centerDir), false);
});

test('sidecar-ctl CLI outputs THIN_CLIENT_MODE JSON and sets exitCode = 1', async (t) => {
  const dir = makeTmpDir(t, 'gtd-ctl-cli-tc-');
  writeJson(path.join(dir, 'config.json'), makeThinClientConfig(dir));
  setSidecarPaused(dir, true);

  const lines = [];
  const fakeProcess = { exitCode: undefined };
  const cliRes = await sidecarCtlMod.runSidecarCtlCli({
    hostId: 'codex',
    argv: ['start', '--data-dir', dir],
    stdout: (line) => lines.push(line),
    processObj: fakeProcess,
  });
  assert.equal(cliRes.ok, false);
  assert.equal(fakeProcess.exitCode, 1);
  assert.deepEqual(JSON.parse(lines[0]), {
    ok: false,
    action: 'start',
    started: false,
    reason: 'thin_client_mode',
    code: 'THIN_CLIENT_MODE',
    dataDir: path.resolve(dir),
  });
  assert.equal(sidecarPaused(dir), true);

  const child = spawnSync(process.execPath, [CODEX_SIDECAR_CTL, 'start', '--data-dir', dir], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
  });
  assert.equal(child.status, 1, `expected exit status 1, got ${child.status}, stderr=${child.stderr}`);
  const parsed = JSON.parse(child.stdout.trim());
  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, 'thin_client_mode');
  assert.equal(parsed.code, 'THIN_CLIENT_MODE');
  assert.equal(sidecarPaused(dir), true);
});

test('startDaemonProcess blocks Thin Client pre-lock without touching sidecar.lock or sidecar_heartbeat', (t) => {
  for (const mode of ['injected-fn', 'disk-config-half-paired']) {
    const dir = makeTmpDir(t, `gtd-daemon-prelock-${mode}-`);
    const lockPath = path.join(dir, 'sidecar.lock');
    const existingLock = JSON.stringify({ pid: 999991, dataDir: dir, mode: 'host-managed' });
    fs.writeFileSync(lockPath, existingLock, 'utf8');
    const seededHb = { pid: 999991, running: false, status: 'stopped', stoppedReason: 'manual', updatedAt: 1234 };
    const db = makeDbWithHeartbeat(t, dir, seededHb);
    if (mode === 'disk-config-half-paired') {
      writeJson(path.join(dir, 'config.json'), makeThinClientConfig(dir, { manualUrl: '', dispatchEnabled: true }));
    }

    let acquireCalls = 0;
    let releaseCalls = 0;
    let runnerCalls = 0;
    let controlHostCalls = 0;
    const fakeProc = makeFakeProcess(process.pid);
    const res = startDaemonProcess({
      resolveHostFn: () => makeFakeHostAdapter(),
      getDataDirFn: () => dir,
      getDbFn: () => db,
      ...(mode === 'injected-fn' ? { loadConfigFn: () => makeThinClientConfig(dir) } : {}),
      acquireLockFn: () => { acquireCalls += 1; return { acquired: true }; },
      releaseLockFn: () => { releaseCalls += 1; },
      createRunnerFn: () => { runnerCalls += 1; throw new Error('must not create runner'); },
      createControlHostFn: () => { controlHostCalls += 1; throw new Error('must not create controlHost'); },
      processObj: fakeProc,
    });

    assert.deepEqual(res, { started: false, reason: 'thin_client_mode', code: 'THIN_CLIENT_MODE' }, mode);
    assert.deepEqual(fakeProc.exitCodes, [0], mode);
    assert.equal(acquireCalls, 0, mode);
    assert.equal(releaseCalls, 0, mode);
    assert.equal(runnerCalls, 0, mode);
    assert.equal(controlHostCalls, 0, mode);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), existingLock, mode);
    assert.deepEqual(db.getKv('sidecar_heartbeat', null), seededHb, mode);
  }
});

test('startDaemonProcess forwards loadConfigFn/onThinClientMode and runs single-flight shutdown once with concurrent SIGTERM', async (t) => {
  const dir = makeTmpDir(t, 'gtd-daemon-sf-');
  const db = makeDbWithHeartbeat(t, dir);
  const stopGate = makeDeferred();
  const calls = { controlStop: 0, runnerStop: 0, release: 0, lastStopOpts: null };
  let capturedRunnerOpts = null;
  const customLoadConfig = () => makeLocalConfig(dir);
  const fakeProc = makeFakeProcess(process.pid);

  const started = startDaemonProcess({
    resolveHostFn: () => makeFakeHostAdapter(),
    getDataDirFn: () => dir,
    getDbFn: () => db,
    loadConfigFn: customLoadConfig,
    acquireLockFn: () => ({ acquired: true, lockPath: path.join(dir, 'sidecar.lock') }),
    releaseLockFn: () => { calls.release += 1; },
    createControlHostFn: () => ({
      start: async () => ({ started: false }),
      stop: async () => { calls.controlStop += 1; await stopGate.promise; },
    }),
    createRunnerFn: (opts) => {
      capturedRunnerOpts = opts;
      return {
        start() {},
        stop: async (stopOpts) => { calls.runnerStop += 1; calls.lastStopOpts = stopOpts; },
      };
    },
    processObj: fakeProc,
  });

  assert.equal(started.started, true);
  assert.equal(capturedRunnerOpts.loadConfigFn, customLoadConfig);
  assert.equal(typeof capturedRunnerOpts.onThinClientMode, 'function');

  capturedRunnerOpts.onThinClientMode();
  fakeProc.emitSignal('SIGTERM');
  await sleep(20);
  stopGate.resolve();
  await waitFor(() => fakeProc.exitCodes.length >= 1, { message: 'expected processObj.exit(0)' });
  await sleep(20);

  assert.equal(calls.controlStop, 1);
  assert.equal(calls.runnerStop, 1);
  assert.equal(calls.release, 1);
  assert.equal(calls.lastStopOpts?.closeDb, true);
  assert.equal(calls.lastStopOpts?.writeStoppedHeartbeat, true);
  assert.equal(calls.lastStopOpts?.stoppedReason, 'thin_client_mode');
  assert.deepEqual(fakeProc.exitCodes, [0]);
});

test('createSidecarRunner.start fails closed immediately on Thin Client config', async (t) => {
  const dir = makeTmpDir(t, 'gtd-runner-start-tc-');
  const db = makeDbWithHeartbeat(t, dir);
  const socketManager = makeFakeSocketManager();
  let runTickCalls = 0;
  let pollCalls = 0;
  let drainCalls = 0;
  let thinModeCalls = 0;

  const runner = createSidecarRunner({
    loadConfigFn: () => makeThinClientConfig(dir, { dispatchEnabled: true }),
    getDbFn: () => db,
    closeDbFn: () => {},
    configPath: path.join(dir, 'config.json'),
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    socketManager,
    hostAdapter: makeFakeHostAdapter(),
    runTickFn: async () => { runTickCalls += 1; },
    pollChannelsFn: async () => { pollCalls += 1; return []; },
    drainChannelsFn: async () => { drainCalls += 1; },
    onThinClientMode: () => { thinModeCalls += 1; },
  });
  t.after(() => runner.stop({ closeDb: false, writeStoppedHeartbeat: false }));

  runner.start();
  await sleep(30);

  assert.equal(runTickCalls, 0);
  assert.equal(pollCalls, 0);
  assert.equal(drainCalls, 0);
  assert.equal(socketManager.calls.reconcile, 0);
  assert.ok(socketManager.calls.stop >= 1);
  assert.equal(runner.isChannelLoopActive(), false);
  assert.equal(thinModeCalls, 1);
});

test('createSidecarRunner hot-reload detects Thin Client with dispatchEnabled=true and same mtimeMs, writes stopped heartbeat, and releases lock', async (t) => {
  const dir = makeTmpDir(t, 'gtd-runner-hot-tc-');
  const cfgPath = path.join(dir, 'config.json');
  writeJson(cfgPath, makeLocalConfig(dir));
  const pinnedTime = new Date(Math.floor(fs.statSync(cfgPath).mtimeMs / 1000) * 1000);
  fs.utimesSync(cfgPath, pinnedTime, pinnedTime);
  const pinnedMtimeMs = fs.statSync(cfgPath).mtimeMs;
  const db = makeDbWithHeartbeat(t, dir);
  const socketManager = makeFakeSocketManager();
  const controlHost = makeFakeControlHost();
  const fakeProc = makeFakeProcess(process.pid);
  let runTickCalls = 0;
  let pollCalls = 0;
  let thinModeEvents = 0;

  const started = startDaemonProcess({
    resolveHostFn: () => makeFakeHostAdapter(),
    getDataDirFn: () => dir,
    getDbFn: () => db,
    loadConfigFn: () => loadConfig(cfgPath),
    createControlHostFn: () => controlHost,
    createRunnerFn: (opts) =>
      createSidecarRunner({
        ...opts,
        loadConfigFn: opts.loadConfigFn || (() => loadConfig(cfgPath)),
        getDbFn: () => db,
        closeDbFn: () => {},
        configPath: cfgPath,
        configWatchIntervalMs: 50,
        sleepWatchIntervalMs: 0,
        socketManager,
        runTickFn: async () => { runTickCalls += 1; },
        pollChannelsFn: async () => { pollCalls += 1; return []; },
        onThinClientMode: () => { thinModeEvents += 1; opts.onThinClientMode?.(); },
      }),
    processObj: fakeProc,
  });
  t.after(async () => {
    await started.runner.stop({ closeDb: false, writeStoppedHeartbeat: false });
    if (fs.existsSync(path.join(dir, 'sidecar.lock'))) fs.rmSync(path.join(dir, 'sidecar.lock'), { force: true });
  });
  assert.equal(started.started, true);
  assert.equal(fs.existsSync(path.join(dir, 'sidecar.lock')), true);

  await waitFor(() => runTickCalls >= 1, { message: 'initial local tick did not run' });
  const ticksBefore = runTickCalls;
  const pollsBefore = pollCalls;
  const syncsBefore = controlHost.calls.syncWithConfig;

  writeJson(cfgPath, makeThinClientConfig(dir, { dispatchEnabled: true }));
  fs.utimesSync(cfgPath, pinnedTime, pinnedTime);
  assert.equal(fs.statSync(cfgPath).mtimeMs, pinnedMtimeMs);

  await waitFor(() => fakeProc.exitCodes.length >= 1, {
    timeoutMs: 2000,
    message: 'daemon did not shut down after same-mtimeMs Thin Client hot reload',
  });
  await sleep(120);

  assert.equal(thinModeEvents, 1);
  assert.ok(socketManager.calls.stop >= 1);
  assert.equal(started.runner.isChannelLoopActive(), false);
  assert.equal(runTickCalls, ticksBefore);
  assert.equal(pollCalls, pollsBefore);
  assert.equal(controlHost.calls.syncWithConfig, syncsBefore);
  assert.equal(fs.existsSync(path.join(dir, 'sidecar.lock')), false);
  const hb = db.getKv('sidecar_heartbeat', null);
  assert.equal(hb?.running, false);
  assert.equal(hb?.status, 'stopped');
  assert.equal(hb?.stoppedReason, 'thin_client_mode');
  assert.deepEqual(fakeProc.exitCodes, [0]);
});

test('in-flight runTickFn switching to Thin Client skips drift, reconcile, and controlHost.syncWithConfig', async (t) => {
  const dir = makeTmpDir(t, 'gtd-runner-inflight-');
  const db = makeDbWithHeartbeat(t, dir);
  const socketManager = makeFakeSocketManager();
  const controlHost = makeFakeControlHost();
  const tickEntered = makeDeferred();
  const tickRelease = makeDeferred();
  let currentCfg = makeLocalConfig(dir);
  let execCalls = 0;
  let pollCalls = 0;
  let thinModeCalls = 0;

  const runner = createSidecarRunner({
    loadConfigFn: () => currentCfg,
    getDbFn: () => db,
    closeDbFn: () => {},
    configPath: path.join(dir, 'config.json'),
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    socketManager,
    controlHost,
    hostAdapter: makeFakeHostAdapter(),
    execFn: async () => { execCalls += 1; return { stdout: '', stderr: '' }; },
    runTickFn: async () => { tickEntered.resolve(); await tickRelease.promise; },
    pollChannelsFn: async () => { pollCalls += 1; return []; },
    onThinClientMode: () => { thinModeCalls += 1; },
  });
  t.after(() => runner.stop({ closeDb: false, writeStoppedHeartbeat: false }));

  runner.start();
  await tickEntered.promise;
  const reconcilesBefore = socketManager.calls.reconcile;
  const pollsBefore = pollCalls;
  const syncsBefore = controlHost.calls.syncWithConfig;

  currentCfg = makeThinClientConfig(dir);
  tickRelease.resolve();
  await waitFor(() => thinModeCalls >= 1, { message: 'expected onThinClientMode after in-flight runTickFn' });
  await sleep(40);

  assert.equal(execCalls, 0, 'must not run checkFactoryConfigDrift after Thin Client switch');
  assert.equal(socketManager.calls.reconcile, reconcilesBefore);
  assert.equal(pollCalls, pollsBefore);
  assert.equal(controlHost.calls.syncWithConfig, syncsBefore);
  assert.ok(socketManager.calls.stop >= 1);
  assert.equal(thinModeCalls, 1);
});

test('runGithubTick catch block never overwrites heartbeat with running=true while stopping', async (t) => {
  const dir = makeTmpDir(t, 'gtd-catch-gh-');
  const seededHb = { pid: 1234, running: true, status: 'ok', lastTickAt: 1000, lastError: '', updatedAt: 1000 };
  const db = makeDbWithHeartbeat(t, dir, seededHb);
  const tickEntered = makeDeferred();
  const tickRelease = makeDeferred();

  const runner = createSidecarRunner({
    loadConfigFn: () => makeLocalConfig(dir, { withChannel: false }),
    getDbFn: () => db,
    closeDbFn: () => {},
    configPath: path.join(dir, 'config.json'),
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    socketManager: makeFakeSocketManager(),
    hostAdapter: makeFakeHostAdapter(),
    runTickFn: async () => { tickEntered.resolve(); await tickRelease.promise; },
  });
  runner.start();
  await tickEntered.promise;
  const stopPromise = runner.stop({ closeDb: false, writeStoppedHeartbeat: false });
  tickRelease.reject(new Error('in-flight github boom'));
  await stopPromise;
  assert.deepEqual(db.getKv('sidecar_heartbeat', null), seededHb);
});

test('runChannelTick catch block never overwrites heartbeat with running=true while stopping', async (t) => {
  const dir = makeTmpDir(t, 'gtd-catch-ch-');
  const seededHb = { pid: 5678, running: true, status: 'ok', lastTickAt: 2000, lastError: '', updatedAt: 2000 };
  const db = makeDbWithHeartbeat(t, dir, seededHb);
  const pollEntered = makeDeferred();
  const pollRelease = makeDeferred();

  const runner = createSidecarRunner({
    loadConfigFn: () => makeLocalConfig(dir, { withChannel: true }),
    getDbFn: () => db,
    closeDbFn: () => {},
    configPath: path.join(dir, 'config.json'),
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    factoryRefreshIntervalMs: 0,
    userSyncIntervalMs: 0,
    socketManager: makeFakeSocketManager(),
    hostAdapter: makeFakeHostAdapter(),
    runTickFn: async () => {},
    pollChannelsFn: async () => { pollEntered.resolve(); await pollRelease.promise; },
  });
  runner.start();
  await pollEntered.promise;
  const stopPromise = runner.stop({ closeDb: false, writeStoppedHeartbeat: false });
  pollRelease.reject(new Error('in-flight channel boom'));
  await stopPromise;
  assert.deepEqual(db.getKv('sidecar_heartbeat', null), seededHb);
});

test('scheduleBusyReleaseDrain fails closed in Thin Client mode without calling drainChannelsFn', async (t) => {
  const dir = makeTmpDir(t, 'gtd-hook-drain-');
  const cfgRef = { current: makeLocalConfig(dir, { withChannel: true, withRepo: false }) };
  const deps = { db: makeDbWithHeartbeat(t, dir), clockMs: 1_000_000, drains: 0, polls: 0, thinMode: 0, socketManager: makeFakeSocketManager(), controlHost: makeFakeControlHost() };
  const runner = makeHookTestRunner(t, dir, cfgRef, deps);
  runner.start();
  await sleep(20);
  cfgRef.current = makeThinClientConfig(dir, { withChannel: true, withRepo: false });
  deps.controlHost.triggerRebindSettled({ role: 'control' });
  await sleep(30);
  assert.equal(deps.drains, 0);
  assert.equal(deps.thinMode, 1);
});

test('reconcileNow fails closed in Thin Client mode without calling socketManager.reconcile or pollChannelsFn', async (t) => {
  const dir = makeTmpDir(t, 'gtd-hook-reconcile-');
  const cfgRef = { current: makeLocalConfig(dir, { withChannel: true, withRepo: false }) };
  const deps = { db: makeDbWithHeartbeat(t, dir), clockMs: 1_000_000, drains: 0, polls: 0, thinMode: 0, socketManager: makeFakeSocketManager(), controlHost: makeFakeControlHost() };
  const runner = makeHookTestRunner(t, dir, cfgRef, deps);
  runner.start();
  await sleep(20);
  const reconcilesBefore = deps.socketManager.calls.reconcile;
  const pollsBefore = deps.polls;
  cfgRef.current = makeThinClientConfig(dir, { withChannel: true, withRepo: false });
  runner.reconcileNow();
  assert.equal(deps.socketManager.calls.reconcile, reconcilesBefore);
  assert.equal(deps.polls, pollsBefore);
  assert.equal(deps.thinMode, 1);
});

test('checkSleepDriftNow fails closed in Thin Client mode without reconnecting sockets or polling', async (t) => {
  const dir = makeTmpDir(t, 'gtd-hook-sleep-');
  const cfgRef = { current: makeLocalConfig(dir, { withChannel: true, withRepo: false }) };
  const deps = { db: makeDbWithHeartbeat(t, dir), clockMs: 1_000_000, drains: 0, polls: 0, thinMode: 0, socketManager: makeFakeSocketManager(), controlHost: makeFakeControlHost() };
  const runner = makeHookTestRunner(t, dir, cfgRef, deps);
  runner.start();
  await sleep(20);
  const pollsBefore = deps.polls;
  cfgRef.current = makeThinClientConfig(dir, { withChannel: true, withRepo: false });
  deps.clockMs += 60_000;
  runner.checkSleepDriftNow();
  await sleep(20);
  assert.equal(deps.socketManager.calls.forceReconnectAll, 0);
  assert.equal(deps.polls, pollsBefore);
  assert.equal(deps.thinMode, 1);
});

test('startControlDaemon blocks Thin Client pre-lock without touching sidecar.lock or sidecar_heartbeat', async (t) => {
  const dir = makeTmpDir(t, 'gtd-ctrl-daemon-tc-');
  writeJson(path.join(dir, 'config.json'), makeThinClientConfig(dir));
  const lockPath = path.join(dir, 'sidecar.lock');
  const existingLock = JSON.stringify({ pid: 999992, dataDir: dir, mode: 'host-managed' });
  fs.writeFileSync(lockPath, existingLock, 'utf8');
  const seededHb = { pid: 999992, running: false, status: 'stopped', updatedAt: 4321 };
  const db = makeDbWithHeartbeat(t, dir, seededHb);

  let acquireCalls = 0;
  let runnerCalls = 0;
  const res = await startControlDaemon({
    dataDir: dir,
    getDbFn: () => db,
    closeDbFn: () => {},
    acquireLockFn: () => { acquireCalls += 1; return { acquired: true }; },
    createRunnerFn: () => { runnerCalls += 1; throw new Error('must not create runner'); },
    processObj: makeFakeProcess(process.pid),
  });
  assert.deepEqual(res, { started: false, reason: 'thin_client_mode', code: 'THIN_CLIENT_MODE' });
  assert.equal(acquireCalls, 0);
  assert.equal(runnerCalls, 0);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), existingLock);
  assert.deepEqual(db.getKv('sidecar_heartbeat', null), seededHb);
});

test('control daemon CLI exits 1 on Thin Client and stderr never prints CONTROL_ALREADY_RUNNING', (t) => {
  const dir = makeTmpDir(t, 'gtd-ctrl-cli-tc-');
  writeJson(path.join(dir, 'config.json'), makeThinClientConfig(dir));
  const child = spawnSync(
    process.execPath,
    [CONTROL_DAEMON_SCRIPT, '--data-dir', dir, '--host', '127.0.0.1', '--port', '0'],
    { cwd: WORKTREE_ROOT, encoding: 'utf8', timeout: 5000, killSignal: 'SIGTERM' }
  );
  assert.equal(child.error, undefined, `control daemon CLI timed out or errored: ${child.error?.message}`);
  assert.equal(child.signal, null, `expected clean exit, got signal=${child.signal}`);
  assert.equal(child.status, 1);
  assert.equal(child.stderr.includes('CONTROL_ALREADY_RUNNING'), false, `unexpected stderr: ${child.stderr}`);
  assert.equal(child.stderr.includes('pid=unknown'), false, `unexpected stderr: ${child.stderr}`);
  const parsed = JSON.parse(child.stderr.trim());
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'THIN_CLIENT_MODE');
});

test('startControlDaemon wires onThinClientMode to single-flight graceful stop(thin_client_mode)', async (t) => {
  const dir = makeTmpDir(t, 'gtd-ctrl-daemon-sf-');
  const cfgPath = path.join(dir, 'config.json');
  writeJson(cfgPath, makeLocalConfig(dir, { withChannel: false, withRepo: false }));
  const db = makeDbWithHeartbeat(t, dir);
  const fakeProc = makeFakeProcess(process.pid);
  let capturedOpts = null;
  let runnerStopCalls = 0;
  let lastStopOpts = null;
  let releaseCalls = 0;

  const daemon = await startControlDaemon({
    dataDir: dir,
    configPath: cfgPath,
    getDbFn: () => db,
    closeDbFn: () => {},
    host: '127.0.0.1',
    port: 0,
    unrefTimers: true,
    acquireLockFn: () => ({ acquired: true, lockPath: path.join(dir, 'sidecar.lock') }),
    releaseLockFn: () => { releaseCalls += 1; },
    createRunnerFn: (opts) => {
      capturedOpts = opts;
      return {
        start() {},
        reconcileNow() {},
        stop: async (stopOpts) => { runnerStopCalls += 1; lastStopOpts = stopOpts; },
      };
    },
    processObj: fakeProc,
  });
  t.after(() => daemon.stop('test_cleanup'));

  assert.equal(daemon.started, true);
  assert.equal(typeof capturedOpts?.onThinClientMode, 'function');

  capturedOpts.onThinClientMode();
  fakeProc.emitSignal('SIGTERM');
  await waitFor(() => fakeProc.exitCodes.length >= 1, { message: 'expected control daemon exit(0)' });
  await sleep(20);

  assert.equal(runnerStopCalls, 1);
  assert.equal(releaseCalls, 1);
  assert.equal(lastStopOpts?.writeStoppedHeartbeat, true);
  assert.equal(lastStopOpts?.stoppedReason, 'thin_client_mode');
  assert.equal(fakeProc.exitCodes.every((c) => c === 0), true);
});

test('runChannelTick aborts before avatar fetch/save and polling when Thin Client switches during suspended Slack user sync (watcher, direct, and local contrast)', async (t) => {
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });
  const makeSlackPollingConfig = (dir, thinOpts = null) => {
    const base = makeLocalConfig(dir, { withChannel: true, withRepo: false });
    const cfg = {
      ...base,
      channelAccounts: [
        { id: 'slack-a', provider: 'slack', transportMode: 'polling', accountId: 'U1', botId: 'B1', teamId: 'T1' },
      ],
    };
    if (!thinOpts) return cfg;
    return {
      ...cfg,
      dispatchEnabled: true,
      controlServer: { ...cfg.controlServer, enabled: false },
      controlClient: {
        ...cfg.controlClient,
        discoveryMode: 'manual',
        manualUrl: thinOpts.manualUrl ?? TEST_URL,
        expectedPubKeyFp: thinOpts.expectedPubKeyFp ?? TEST_FP,
      },
    };
  };

  for (const scenario of ['watcher-stopped-first', 'direct-no-watcher', 'local-contrast']) {
    const dir = makeTmpDir(t, `gtd-sync-race-${scenario}-`);
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
    const cfgPath = path.join(dir, 'config.json');
    const avatarUrl = `https://avatars.slack-edge.com/${scenario}/bot.png`;
    writeJson(cfgPath, makeSlackPollingConfig(dir));
    const pinnedTime = new Date(Math.floor(fs.statSync(cfgPath).mtimeMs / 1000) * 1000);
    fs.utimesSync(cfgPath, pinnedTime, pinnedTime);
    const db = makeDbWithHeartbeat(t, dir);
    const socketManager = makeFakeSocketManager();
    const syncEntered = makeDeferred();
    const syncRelease = makeDeferred();
    const timeline = [];
    let syncCalls = 0;
    let fetchCalls = 0;
    let saveCalls = 0;
    let pollCalls = 0;
    let lastPollCfg = null;
    let thinModeCalls = 0;

    let runner;
    runner = createSidecarRunner({
      loadConfigFn: () => loadConfig(cfgPath),
      getDbFn: () => db,
      closeDbFn: () => {},
      configPath: cfgPath,
      configWatchIntervalMs: scenario === 'watcher-stopped-first' ? 30 : 0,
      sleepWatchIntervalMs: 0,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 60_000,
      socketManager,
      hostAdapter: makeFakeHostAdapter(),
      getChannelSecretFn: () => ({ botToken: 'xoxb-test-token-alpha' }),
      syncWorkspaceUsersFn: async () => {
        syncCalls += 1;
        if (syncCalls === 1) {
          timeline.push('sync');
          syncEntered.resolve();
          await syncRelease.promise;
          timeline.push('resume');
        }
        return [{ id: 'U1', avatar_url: avatarUrl }];
      },
      fetchFn: async () => {
        fetchCalls += 1;
        timeline.push('fetch');
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      },
      saveConfigFn: (nextCfg) => {
        saveCalls += 1;
        timeline.push('save');
        writeJson(cfgPath, nextCfg);
      },
      runTickFn: async () => {},
      pollChannelsFn: async (_dbArg, cfgArg) => {
        pollCalls += 1;
        lastPollCfg = cfgArg;
        timeline.push('poll');
        return [];
      },
      onThinClientMode: () => {
        thinModeCalls += 1;
        timeline.push('thin');
        void runner.stop({ closeDb: false, writeStoppedHeartbeat: true, stoppedReason: 'thin_client_mode' });
      },
    });
    t.after(() => runner.stop({ closeDb: false, writeStoppedHeartbeat: false }));

    runner.start();
    await syncEntered.promise;

    if (scenario === 'watcher-stopped-first') {
      writeJson(cfgPath, makeSlackPollingConfig(dir, { manualUrl: TEST_URL, expectedPubKeyFp: TEST_FP }));
      fs.utimesSync(cfgPath, pinnedTime, pinnedTime);
      await waitFor(() => thinModeCalls >= 1 && !runner.isRunning(), {
        message: 'watcher did not trigger thin client stop while sync was suspended',
      });
      syncRelease.resolve();
      await sleep(60);
      assert.deepEqual(timeline, ['sync', 'thin', 'resume']);
      assert.equal(fetchCalls, 0);
      assert.equal(saveCalls, 0);
      assert.equal(pollCalls, 0);
      assert.equal(runner.isRunning(), false);
    } else if (scenario === 'direct-no-watcher') {
      writeJson(cfgPath, makeSlackPollingConfig(dir, { manualUrl: TEST_URL, expectedPubKeyFp: '' }));
      fs.utimesSync(cfgPath, pinnedTime, pinnedTime);
      syncRelease.resolve();
      await waitFor(() => thinModeCalls >= 1 && !runner.isRunning(), {
        message: 'direct post-sync check did not detect half-paired Thin Client',
      });
      await sleep(40);
      assert.deepEqual(timeline, ['sync', 'resume', 'thin']);
      assert.equal(fetchCalls, 0);
      assert.equal(saveCalls, 0);
      assert.equal(pollCalls, 0);
    } else {
      syncRelease.resolve();
      await waitFor(() => pollCalls >= 1, { message: 'local contrast should complete poll' });
      assert.equal(thinModeCalls, 0);
      assert.ok(fetchCalls >= 1);
      assert.equal(saveCalls, 1);
      assert.equal(lastPollCfg?.dispatchEnabled, true);
      assert.equal(discoveryConfigMod.isThinClientConfig(lastPollCfg), false);
    }
  }
});

test('in-flight session probe during Thin Client switch never promotes pending_rebinds or clears KV on watcher and GitHub tick paths, with local contrast', async (t) => {
  const CONV_OLD = '1111aaaa-1111-4111-8111-111111111111';
  const CONV_NEW = '2222bbbb-2222-4222-8222-222222222222';
  const CENTER_NODE_ID = 'node:0123456789abcdef';
  const makePoolConfig = (dir, thinOpts = null) => {
    const base = makeLocalConfig(dir, { withChannel: false, withRepo: true });
    const cfg = {
      ...base,
      subscriptions: [
        {
          id: 'sub:app:worker',
          scopeKey: SCOPE_A,
          repo: 'acme/app',
          unit: 'Worker',
          role: 'worker',
          routeMode: 'pool',
          enabled: true,
          poolMembers: [
            {
              memberId: 'w-1',
              unit: 'Worker-1',
              windowMode: 'bound',
              conversationId: CONV_OLD,
              hostId: 'antigravity',
              nodeId: CENTER_NODE_ID,
              enabled: true,
              maxConcurrent: 1,
            },
          ],
        },
      ],
    };
    if (!thinOpts) return cfg;
    return {
      ...cfg,
      controlServer: { ...cfg.controlServer, enabled: false },
      controlClient: {
        ...cfg.controlClient,
        discoveryMode: 'manual',
        manualUrl: thinOpts.manualUrl ?? TEST_URL,
        expectedPubKeyFp: thinOpts.expectedPubKeyFp ?? TEST_FP,
      },
    };
  };
  const seedPendingRebind = (db) => {
    db.setKv(
      'pending_rebinds',
      {
        'sub:app:worker:w-1': {
          subscriptionId: 'sub:app:worker',
          memberId: 'w-1',
          scopeKey: SCOPE_A,
          targetNodeId: CENTER_NODE_ID,
          targetHostId: 'antigravity',
          targetConversationId: CONV_NEW,
          windowMode: 'bound',
          requestedAtMs: 1000,
          revision: 1,
          reason: 'test',
        },
      },
      1000
    );
  };

  for (const scenario of [
    { name: 'watcher-full', mode: 'watcher', thinOpts: { manualUrl: TEST_URL, expectedPubKeyFp: TEST_FP } },
    { name: 'watcher-url-only', mode: 'watcher', thinOpts: { manualUrl: TEST_URL, expectedPubKeyFp: '' } },
    { name: 'github-tick-url-only', mode: 'github-tick', thinOpts: { manualUrl: TEST_URL, expectedPubKeyFp: '' } },
    { name: 'local-contrast', mode: 'local', thinOpts: null },
  ]) {
    const dir = makeTmpDir(t, `gtd-probe-race-${scenario.name}-`);
    const cfgPath = path.join(dir, 'config.json');
    writeJson(cfgPath, makePoolConfig(dir));
    const db = makeDbWithHeartbeat(t, dir);
    db.initOrGetClusterState({ clusterId: 'cluster:0123456789abcdef', centerNodeId: CENTER_NODE_ID });
    seedPendingRebind(db);

    const publishedEvents = [];
    const controlHost = {
      ...makeFakeControlHost(),
      publishEvent(evt) { publishedEvents.push(evt); },
    };
    const apiHostAdapter = {
      ...makeFakeHostAdapter(),
      capabilities: { sidecarHost: 'none', hostDelivery: false, livenessProbe: 'api' },
    };

    const probeEntered = makeDeferred();
    const probeRelease = makeDeferred();
    let probeCalls = 0;
    let thinModeCalls = 0;
    let runner;
    runner = createSidecarRunner({
      loadConfigFn: () => loadConfig(cfgPath),
      getDbFn: () => db,
      closeDbFn: () => {},
      configPath: cfgPath,
      configWatchIntervalMs: scenario.mode === 'watcher' ? 40 : 0,
      sleepWatchIntervalMs: 0,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 0,
      socketManager: makeFakeSocketManager(),
      controlHost,
      hostAdapter: apiHostAdapter,
      listLocalConversationsFn: async () => {
        probeCalls += 1;
        if (scenario.mode === 'watcher') {
          if (probeCalls === 1) {
            return scenario.name === 'watcher-full'
              ? { available: false, conversations: [] }
              : { available: true, conversations: [{ id: CONV_OLD, runState: 'CASCADE_RUN_STATUS_RUNNING' }] };
          }
          if (probeCalls === 2) {
            probeEntered.resolve();
            await probeRelease.promise;
            return { available: true, conversations: [{ id: CONV_OLD, runState: 'CASCADE_RUN_STATUS_IDLE' }] };
          }
        } else if (scenario.mode === 'github-tick') {
          if (probeCalls === 1) {
            probeEntered.resolve();
            await probeRelease.promise;
            return { available: true, conversations: [{ id: CONV_OLD, runState: 'CASCADE_RUN_STATUS_IDLE' }] };
          }
        }
        return { available: true, conversations: [{ id: CONV_OLD, runState: 'CASCADE_RUN_STATUS_IDLE' }] };
      },
      runTickFn: async () => {},
      onThinClientMode: () => {
        thinModeCalls += 1;
        void runner.stop({ closeDb: false, writeStoppedHeartbeat: false });
      },
    });
    t.after(() => runner.stop({ closeDb: false, writeStoppedHeartbeat: false }));

    runner.start();

    if (scenario.mode === 'local') {
      await waitFor(
        () => Object.keys(db.getKv('pending_rebinds', {}) || {}).length === 0,
        { message: `${scenario.name}: expected normal local promotion to clear pending_rebinds` }
      );
      const afterCfg = loadConfig(cfgPath);
      assert.equal(afterCfg.subscriptions[0].poolMembers[0].conversationId, CONV_NEW);
      assert.equal(
        publishedEvents.some((e) => e?.type === 'binding_updated' && e?.data?.promoted === true),
        true
      );
      assert.equal(thinModeCalls, 0);
      continue;
    }

    await probeEntered.promise;
    writeJson(cfgPath, makePoolConfig(dir, scenario.thinOpts));
    if (scenario.mode === 'watcher') {
      await waitFor(() => thinModeCalls >= 1 && !runner.isRunning(), {
        message: `${scenario.name}: watcher did not trigger onThinClientMode`,
      });
    }
    probeRelease.resolve();
    await waitFor(() => thinModeCalls >= 1 && !runner.isRunning(), {
      message: `${scenario.name}: expected onThinClientMode after probe release`,
    });
    await sleep(60);

    const afterCfg = loadConfig(cfgPath);
    assert.equal(discoveryConfigMod.isThinClientConfig(afterCfg), true, scenario.name);
    assert.equal(
      afterCfg.subscriptions[0].poolMembers[0].conversationId,
      CONV_OLD,
      `${scenario.name}: must keep original member binding`
    );
    assert.equal(
      Object.keys(db.getKv('pending_rebinds', {}) || {}).length,
      1,
      `${scenario.name}: must not consume pending_rebinds`
    );
    assert.equal(
      publishedEvents.some((e) => e?.type === 'binding_updated' && e?.data?.promoted === true),
      false,
      `${scenario.name}: must not emit promoted binding_updated event`
    );
  }
});

test('transient invalid config.json pauses runtime safely without uncaught exit, reports error, and cleans up on SIGTERM or recovers when valid', async (t) => {
  // 1) Real child process: transient invalid JSON must survive 50ms config/sleep timers, avoid dispatching, and exit 0 cleanly on SIGTERM
  const childDir = makeTmpDir(t, 'gtd-invalid-cfg-proc-');
  const childCfgPath = path.join(childDir, 'config.json');
  writeJson(childCfgPath, makeLocalConfig(childDir, { withChannel: false, withRepo: false }));
  const childScript = `
    import path from 'node:path';
    import { startDaemonProcess, createSidecarRunner } from ${JSON.stringify(pathToFileURL(path.join(WORKTREE_ROOT, 'src/sidecar/daemon.mjs')).href)};
    import { DispatchDb } from ${JSON.stringify(pathToFileURL(path.join(WORKTREE_ROOT, 'src/shared/db.mjs')).href)};
    const dir = ${JSON.stringify(childDir)};
    const cfgPath = ${JSON.stringify(childCfgPath)};
    const db = new DispatchDb(path.join(dir, 'dispatch.db'));
    startDaemonProcess({
      resolveHostFn: () => ({ id: 'antigravity', name: 'antigravity', capabilities: { sidecarHost: 'none', hostDelivery: false } }),
      getDataDirFn: () => dir,
      getDbFn: () => db,
      createControlHostFn: () => ({ start: async () => ({ started: false }), stop: async () => {} }),
      createRunnerFn: (opts) => createSidecarRunner({
        ...opts,
        configPath: cfgPath,
        configWatchIntervalMs: 50,
        sleepWatchIntervalMs: 50,
        closeDbFn: () => { if (db.conn?.open !== false) db.close(); },
        runTickFn: async () => { db.setKv('test_ticks', Number(db.getKv('test_ticks', 0)) + 1, Date.now()); },
      }),
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
    cwd: WORKTREE_ROOT,
    env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: childDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });

  const probeDb = new DispatchDb(path.join(childDir, 'dispatch.db'));
  t.after(() => { if (probeDb.conn?.open !== false) probeDb.close(); });
  await waitFor(
    () => fs.existsSync(path.join(childDir, 'sidecar.lock')) && Number(probeDb.getKv('test_ticks', 0)) >= 1,
    { timeoutMs: 3000, message: `child daemon did not start and complete initial tick (stderr=${stderr})` }
  );
  const ticksBeforeCorrupt = probeDb.getKv('test_ticks', 0);

  fs.writeFileSync(childCfgPath, '{', 'utf8');
  await waitFor(
    () => probeDb.getKv('sidecar_heartbeat', null)?.status === 'error' && stderr.includes('Config read failed'),
    { timeoutMs: 2000, message: 'expected explicit config read error report and heartbeat status=error' }
  );
  await sleep(160);
  assert.equal(child.exitCode, null, `child must not crash on transient invalid config, stderr=${stderr}`);
  assert.equal(probeDb.getKv('test_ticks', 0), ticksBeforeCorrupt, 'must not keep dispatching with stale config');

  child.kill('SIGTERM');
  const exitInfo = await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  assert.equal(exitInfo.code, 0, `expected clean exit 0 on SIGTERM, stderr=${stderr}`);
  assert.equal(exitInfo.signal, null);
  assert.equal(fs.existsSync(path.join(childDir, 'sidecar.lock')), false);
  const stoppedHb = probeDb.getKv('sidecar_heartbeat', null);
  assert.equal(stoppedHb?.running, false);
  assert.equal(stoppedHb?.status, 'stopped');
  assert.equal(stoppedHb?.stoppedReason, 'SIGTERM');

  // 2) Runner recovery contrast: invalid config -> safe pause -> valid local config resumes -> Thin Client shuts down
  const recDir = makeTmpDir(t, 'gtd-invalid-cfg-rec-');
  const recCfgPath = path.join(recDir, 'config.json');
  writeJson(recCfgPath, makeLocalConfig(recDir, { withChannel: true, withRepo: false }));
  const recDb = makeDbWithHeartbeat(t, recDir);
  const recSocketMgr = makeFakeSocketManager();
  let recTicks = 0;
  let recPolls = 0;
  let recThin = 0;
  let clockMs = 1_000_000;
  const runner = createSidecarRunner({
    loadConfigFn: () => loadConfig(recCfgPath),
    getDbFn: () => recDb,
    closeDbFn: () => {},
    configPath: recCfgPath,
    configWatchIntervalMs: 40,
    sleepWatchIntervalMs: 40,
    factoryRefreshIntervalMs: 0,
    userSyncIntervalMs: 0,
    nowFn: () => clockMs,
    socketManager: recSocketMgr,
    hostAdapter: makeFakeHostAdapter(),
    runTickFn: async () => { recTicks += 1; },
    pollChannelsFn: async () => { recPolls += 1; return []; },
    onThinClientMode: () => { recThin += 1; void runner.stop({ closeDb: false, writeStoppedHeartbeat: true, stoppedReason: 'thin_client_mode' }); },
  });
  t.after(() => runner.stop({ closeDb: false, writeStoppedHeartbeat: false }));

  runner.start();
  await waitFor(() => recTicks >= 1 && recPolls >= 1, { message: 'expected initial local ticks' });
  const ticksPre = recTicks;
  const pollsPre = recPolls;

  fs.writeFileSync(recCfgPath, '{', 'utf8');
  await waitFor(() => recDb.getKv('sidecar_heartbeat', null)?.status === 'error', { message: 'expected error heartbeat' });
  clockMs += 60_000;
  assert.equal(runner.checkSleepDriftNow(), false);
  assert.equal(recSocketMgr.calls.forceReconnectAll, 0);
  await sleep(120);
  assert.equal(recTicks, ticksPre);
  assert.equal(recPolls, pollsPre);
  assert.equal(recThin, 0);

  writeJson(recCfgPath, makeLocalConfig(recDir, { withChannel: true, withRepo: false }));
  await waitFor(() => recTicks > ticksPre && recPolls > pollsPre, { message: 'expected resume after valid config restored' });

  writeJson(recCfgPath, makeThinClientConfig(recDir));
  await waitFor(() => recThin === 1 && !runner.isRunning(), { message: 'expected clean Thin Client shutdown after recovery' });
});

test('config recovery rebuilds GitHub timer even when checkSleepDrift reads valid config before checkConfigChange (with contrast)', async (t) => {
  const flushAsync = async () => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  t.after(() => t.mock.timers.reset());

  for (const scenario of [
    { name: 'sleep-check-first', restoreAtMs: 4400 },
    { name: 'config-check-first-contrast', restoreAtMs: 5300 },
  ]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
    const dir = makeTmpDir(t, `gtd-sleep-rec-${scenario.name}-`);
    const cfgPath = path.join(dir, 'config.json');
    const localCfg = {
      ...makeLocalConfig(dir, { withChannel: false, withRepo: false }),
      pollIntervalSec: 10,
    };
    writeJson(cfgPath, localCfg);
    const db = makeDbWithHeartbeat(t, dir);
    let githubTicks = 0;
    let thinCalls = 0;
    let runner;
    runner = createSidecarRunner({
      loadConfigFn: () => loadConfig(cfgPath),
      getDbFn: () => db,
      closeDbFn: () => {},
      configPath: cfgPath,
      configWatchIntervalMs: 3000,
      sleepWatchIntervalMs: 5000,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 0,
      socketManager: makeFakeSocketManager(),
      hostAdapter: makeFakeHostAdapter(),
      runTickFn: async () => {
        githubTicks += 1;
      },
      onThinClientMode: () => {
        thinCalls += 1;
        void runner.stop({ closeDb: false, writeStoppedHeartbeat: true, stoppedReason: 'thin_client_mode' });
      },
    });

    runner.start();
    await flushAsync();
    assert.equal(githubTicks, 1, `${scenario.name}: expected initial tick at t=0`);

    let elapsed = 0;
    const advanceTo = async (targetMs) => {
      const delta = targetMs - elapsed;
      if (delta > 0) {
        t.mock.timers.tick(delta);
        elapsed = targetMs;
        await flushAsync();
      }
    };

    // 2.4s: corrupt config.json -> 3.0s checkConfigChange pauses polling
    await advanceTo(2400);
    fs.writeFileSync(cfgPath, '{', 'utf8');
    await advanceTo(3000);
    assert.equal(db.getKv('sidecar_heartbeat', null)?.status, 'error', `${scenario.name}: expected error heartbeat at 3s`);
    assert.equal(githubTicks, 1, `${scenario.name}: must not dispatch while paused`);

    if (scenario.restoreAtMs < 5000) {
      await advanceTo(scenario.restoreAtMs);
      writeJson(cfgPath, localCfg);
      await advanceTo(5000);
      assert.equal(db.getKv('sidecar_heartbeat', null)?.status, 'ok', 'sleep check must clear error heartbeat');
      assert.equal(db.getKv('sidecar_heartbeat', null)?.lastError, '');
      assert.equal(githubTicks, 2, 'sleep check recovery must immediately trigger GitHub tick');
    } else {
      await advanceTo(5000);
      assert.equal(db.getKv('sidecar_heartbeat', null)?.status, 'error');
      assert.equal(githubTicks, 1);
      await advanceTo(scenario.restoreAtMs);
      writeJson(cfgPath, localCfg);
    }

    // Advance to t=6000ms (config check)
    await advanceTo(6000);
    assert.equal(db.getKv('sidecar_heartbeat', null)?.status, 'ok', `${scenario.name}: heartbeat must be ok at 6s`);
    assert.equal(githubTicks, 2, `${scenario.name}: must not duplicate recovery tick at 6s`);

    // Advance across two 10s GitHub periods -> expect periodic ticks without duplicate timers
    const recoveryAtMs = scenario.restoreAtMs < 5000 ? 5000 : 6000;
    await advanceTo(recoveryAtMs + 10_000);
    assert.equal(githubTicks, 3, `${scenario.name}: expected 1st periodic tick after recovery`);
    await advanceTo(recoveryAtMs + 20_000);
    assert.equal(githubTicks, 4, `${scenario.name}: expected 2nd periodic tick after recovery (no duplicate timers)`);

    // Switch to Thin Client -> single shutdown
    writeJson(cfgPath, makeThinClientConfig(dir, { withChannel: false, withRepo: false }));
    await advanceTo(recoveryAtMs + 23_000);
    assert.equal(thinCalls, 1, `${scenario.name}: expected single Thin Client shutdown`);
    assert.equal(runner.isRunning(), false);
    assert.equal(db.getKv('sidecar_heartbeat', null)?.stoppedReason, 'thin_client_mode');
    await runner.stop({ closeDb: false, writeStoppedHeartbeat: false });
  }
});

test('in-flight lock never leaks when runGithubTick or runChannelTick hits invalid config before first await (with contrast)', async (t) => {
  const flushAsync = async () => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 2_000_000 });
  t.after(() => t.mock.timers.reset());

  // Part A: runGithubTick encounters invalid config first (at 10.0s, before 12.0s config check)
  {
    const dir = makeTmpDir(t, 'gtd-gh-first-bad-');
    const cfgPath = path.join(dir, 'config.json');
    const localCfg = {
      ...makeLocalConfig(dir, { withChannel: false, withRepo: false }),
      pollIntervalSec: 10,
    };
    writeJson(cfgPath, localCfg);
    const db = makeDbWithHeartbeat(t, dir);
    let githubTicks = 0;
    let thinCalls = 0;
    let runner;
    runner = createSidecarRunner({
      loadConfigFn: () => loadConfig(cfgPath),
      getDbFn: () => db,
      closeDbFn: () => {},
      configPath: cfgPath,
      configWatchIntervalMs: 3000,
      sleepWatchIntervalMs: 0,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 0,
      socketManager: makeFakeSocketManager(),
      hostAdapter: makeFakeHostAdapter(),
      runTickFn: async () => {
        githubTicks += 1;
      },
      onThinClientMode: () => {
        thinCalls += 1;
        void runner.stop({ closeDb: false, writeStoppedHeartbeat: true, stoppedReason: 'thin_client_mode' });
      },
    });

    runner.start();
    await flushAsync();
    assert.equal(githubTicks, 1);

    // 9.4s: corrupt config -> 10.0s runGithubTick hits invalid config first -> 10.5s restore -> 12.0s checkConfigChange recovers
    t.mock.timers.tick(9400);
    await flushAsync();
    fs.writeFileSync(cfgPath, '{', 'utf8');
    t.mock.timers.tick(600); // t=10000ms: runGithubTick runs and reads '{' before any await
    await flushAsync();
    assert.equal(db.getKv('sidecar_heartbeat', null)?.status, 'error');
    assert.equal(githubTicks, 1);

    t.mock.timers.tick(500); // t=10500ms
    await flushAsync();
    writeJson(cfgPath, localCfg);

    t.mock.timers.tick(1500); // t=12000ms: checkConfigChange recovers
    await flushAsync();
    assert.equal(db.getKv('sidecar_heartbeat', null)?.status, 'ok');
    assert.equal(githubTicks, 2, 'githubTickInFlight must not be stuck after pre-await early return');

    // Subsequent periodic ticks at 22s and 32s must execute without duplicates
    t.mock.timers.tick(10_000);
    await flushAsync();
    assert.equal(githubTicks, 3);
    t.mock.timers.tick(10_000);
    await flushAsync();
    assert.equal(githubTicks, 4);

    writeJson(cfgPath, makeThinClientConfig(dir, { withChannel: false, withRepo: false }));
    t.mock.timers.tick(3000);
    await flushAsync();
    assert.equal(thinCalls, 1);
    assert.equal(runner.isRunning(), false);
    await runner.stop({ closeDb: false, writeStoppedHeartbeat: false });
  }

  // Part B: runChannelTick encounters invalid config first (at 3.0s) vs checkConfigChange-first contrast
  for (const scenario of [
    { name: 'channel-tick-first', corruptAtMs: 2600, restoreAtMs: 3500 },
    { name: 'config-check-first-contrast', corruptAtMs: 1750, restoreAtMs: 2550 },
  ]) {
    const dir = makeTmpDir(t, `gtd-ch-first-bad-${scenario.name}-`);
    const cfgPath = path.join(dir, 'config.json');
    const localCfg = {
      ...makeLocalConfig(dir, { withChannel: true, withRepo: false }),
      pollIntervalSec: 10,
      channelPollIntervalSec: 3,
    };
    writeJson(cfgPath, localCfg);
    const db = makeDbWithHeartbeat(t, dir);
    let githubTicks = 0;
    let channelPolls = 0;
    let thinCalls = 0;
    let runner;
    runner = createSidecarRunner({
      loadConfigFn: () => loadConfig(cfgPath),
      getDbFn: () => db,
      closeDbFn: () => {},
      configPath: cfgPath,
      configWatchIntervalMs: 800,
      sleepWatchIntervalMs: 5000,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 0,
      socketManager: makeFakeSocketManager(),
      hostAdapter: makeFakeHostAdapter(),
      runTickFn: async () => {
        githubTicks += 1;
      },
      pollChannelsFn: async () => {
        channelPolls += 1;
        return [];
      },
      onThinClientMode: () => {
        thinCalls += 1;
        void runner.stop({ closeDb: false, writeStoppedHeartbeat: true, stoppedReason: 'thin_client_mode' });
      },
    });

    runner.start();
    await flushAsync();
    assert.equal(githubTicks, 1, `${scenario.name}: expected initial github tick`);
    assert.equal(channelPolls, 1, `${scenario.name}: expected initial channel poll`);

    let elapsed = 0;
    const advanceTo = async (targetMs) => {
      const delta = targetMs - elapsed;
      if (delta > 0) {
        t.mock.timers.tick(delta);
        elapsed = targetMs;
        await flushAsync();
      }
    };

    await advanceTo(scenario.corruptAtMs);
    fs.writeFileSync(cfgPath, '{', 'utf8');

    const errorCheckAtMs = scenario.name === 'channel-tick-first' ? 3000 : 2400;
    await advanceTo(errorCheckAtMs);
    assert.equal(db.getKv('sidecar_heartbeat', null)?.status, 'error', `${scenario.name}: expected pause heartbeat`);
    assert.equal(channelPolls, 1, `${scenario.name}: must not poll channel on invalid config`);
    assert.equal(githubTicks, 1, `${scenario.name}: must not tick github on invalid config`);

    await advanceTo(scenario.restoreAtMs);
    writeJson(cfgPath, localCfg);

    const recoverAtMs = scenario.name === 'channel-tick-first' ? 4000 : 3200;
    await advanceTo(recoverAtMs);
    assert.equal(db.getKv('sidecar_heartbeat', null)?.status, 'ok', `${scenario.name}: expected ok heartbeat after recovery`);
    assert.equal(channelPolls, 2, `${scenario.name}: channel loop must resume immediately on recovery`);
    assert.equal(githubTicks, 2, `${scenario.name}: github loop must resume immediately on recovery`);

    // Verify 3 subsequent 3s channel intervals & 10s github interval fire cleanly with zero duplicate timers
    await advanceTo(recoverAtMs + 3000);
    assert.equal(channelPolls, 3, `${scenario.name}: channel poll +3s`);
    await advanceTo(recoverAtMs + 6000);
    assert.equal(channelPolls, 4, `${scenario.name}: channel poll +6s`);
    await advanceTo(recoverAtMs + 9000);
    assert.equal(channelPolls, 5, `${scenario.name}: channel poll +9s`);
    await advanceTo(recoverAtMs + 10_000);
    assert.equal(githubTicks, 3, `${scenario.name}: github tick +10s`);
    assert.equal(channelPolls, 5, `${scenario.name}: no extra channel poll at +10s`);
    await advanceTo(recoverAtMs + 12_000);
    assert.equal(channelPolls, 6, `${scenario.name}: channel poll +12s`);

    // Switch to Thin Client -> single shutdown
    writeJson(cfgPath, makeThinClientConfig(dir, { withChannel: true, withRepo: false }));
    await advanceTo(recoverAtMs + 12_800);
    assert.equal(thinCalls, 1, `${scenario.name}: expected single Thin Client shutdown`);
    assert.equal(runner.isRunning(), false);
    assert.equal(runner.isChannelLoopActive(), false);
    await runner.stop({ closeDb: false, writeStoppedHeartbeat: false });
  }
});
