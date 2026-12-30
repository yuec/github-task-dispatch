import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createControlServer } from '../src/control/server.mjs';
import { registerControlActions } from '../src/server/actions/control.mjs';
import { watchManagedSidecar } from '../src/server/managed-sidecar.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { decodePairingCode } from '../src/shared/cluster/pairing.mjs';
import { loadConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import {
  acquireManagedSidecarLock,
  inspectManagedSidecarProcess,
  releaseManagedSidecarLock,
  stopManagedSidecar,
  waitForManagedSidecarStopped,
} from '../src/shared/hosts/sidecar-launcher.mjs';
import {
  DAEMON_SCRIPT_PATH,
  WORKTREE_ROOT,
  inspectSidecarProcess,
  isPidAlive,
  makeTmpDir,
  onCleanup,
  registerOwnedSidecar,
  startMcpStdioClient,
  stopSidecarFromLock,
} from './helpers/sidecar-cleanup.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const CONTROL_ACTIONS = [
  'ui_control_server_toggle',
  'ui_control_pair_create',
  'ui_control_pair_accept',
  'ui_control_peers_list',
  'ui_control_peers_revoke',
];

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

  const lanLockPath = path.join(mcpDir, 'sidecar.lock');
  assert.equal(fs.existsSync(lanLockPath), true, 'Expected sidecar.lock from managed sidecar');
  const lanSidecarPid = Number(JSON.parse(fs.readFileSync(lanLockPath, 'utf8')).pid);
  assert.ok(Number.isInteger(lanSidecarPid) && lanSidecarPid !== process.pid);
  assert.equal(isPidAlive(lanSidecarPid), true);

  // Re-applying identical controlClient config must spin up a fresh ControlClient instead of returning stopped cache
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [], controlClient: lanClientCfg }, path.join(mcpDir, 'config.json'));
  const s2 = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
  assert.equal(s2.body?.connectionState, 'online');

  const mcpDb = new DispatchDb(path.join(mcpDir, 'dispatch.db'));
  onCleanup(t, () => mcpDb.close());
  const stopDeadline = Date.now() + 10_000;
  let stoppedHb = null;
  while (Date.now() < stopDeadline) {
    stoppedHb = mcpDb.getKv('sidecar_heartbeat', null);
    if (
      !isPidAlive(lanSidecarPid) &&
      !fs.existsSync(lanLockPath) &&
      stoppedHb?.running === false &&
      stoppedHb?.status === 'stopped' &&
      stoppedHb?.stoppedReason === 'thin_client_mode'
    ) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(isPidAlive(lanSidecarPid), false, 'Managed sidecar must exit when config switches back to Thin Client');
  assert.equal(fs.existsSync(lanLockPath), false, 'sidecar.lock must be removed after Thin Client shutdown');
  assert.equal(stoppedHb?.running, false);
  assert.equal(stoppedHb?.status, 'stopped');
  assert.equal(stoppedHb?.stoppedReason, 'thin_client_mode');
  mcpDb.close();

  await mcp.close();
  assert.equal(isPidAlive(lanSidecarPid), false, 'Managed daemon.mjs from gtd-lan-detach-* must be terminated on close');
});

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

test('AC-4: stopSidecarFromLock verifies ownership against reused PIDs and external daemon.mjs, and LIFO cleanup stops MCP + daemon.mjs on abnormal exit', async (t) => {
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

  // 0. Windows process verification must fail closed when process ownership cannot be verified
  assert.equal(
    inspectSidecarProcess(externalChild.pid, {
      platform: 'win32',
      execFileSyncFn: () => { throw new Error('powershell unavailable'); },
    }).verified,
    false
  );
  assert.equal(
    inspectSidecarProcess(externalChild.pid, {
      platform: 'win32',
      execFileSyncFn: () => JSON.stringify({ ParentProcessId: 1, CommandLine: 'node other.mjs', CreationDate: '/Date(1798428792000)/' }),
    }).verified,
    false
  );

  // 1. Incomplete, unregistered, or non-daemon lock metadata must never signal an unrelated PID
  const guardDir = makeTmpDir(t, 'gtd-lock-guard-');
  const guardLockPath = path.join(guardDir, 'sidecar.lock');
  for (const [label, meta, expectedReason] of [
    ['missing dataDir', { pid: externalChild.pid, startedAt: Date.now() }, 'missing_lock_data_dir'],
    ['missing startedAt', { pid: externalChild.pid, dataDir: guardDir }, 'missing_started_at'],
    ['mismatched dataDir', { pid: externalChild.pid, dataDir: path.join(guardDir, 'other'), startedAt: Date.now() }, 'data_dir_mismatch'],
    ['unregistered dataDir', { pid: externalChild.pid, dataDir: guardDir, startedAt: Date.now() }, 'not_owned_by_test'],
  ]) {
    fs.writeFileSync(guardLockPath, JSON.stringify(meta));
    const res = await stopSidecarFromLock(guardDir);
    assert.equal(res.stopped, false, `Expected stopSidecarFromLock to reject ${label}`);
    assert.equal(res.reason, expectedReason);
    assert.equal(isPidAlive(externalChild.pid), true, `External PID must remain alive for ${label}`);
  }
  registerOwnedSidecar(t, { dataDir: guardDir, createdAtMs: Date.now() - 5000 });
  fs.writeFileSync(guardLockPath, JSON.stringify({ pid: externalChild.pid, dataDir: guardDir, startedAt: Date.now() }));
  const nonDaemonRes = await stopSidecarFromLock(guardDir);
  assert.equal(nonDaemonRes.stopped, false);
  assert.equal(nonDaemonRes.reason, 'not_sidecar_process');
  assert.equal(isPidAlive(externalChild.pid), true);
  fs.rmSync(guardLockPath, { force: true });

  // 2. Stale lock in dir A reusing live Sidecar B's PID (same daemon.mjs path) AND external same-name daemon.mjs
  // must receive ZERO non-zero signals from stopSidecarFromLock(A).
  const dirB = makeTmpDir(t, 'gtd-sidecar-b-');
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(dirB, 'config.json'));
  const sidecarB = spawn(process.execPath, [DAEMON_SCRIPT_PATH], {
    cwd: WORKTREE_ROOT,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_DATA_DIR: dirB },
  });
  registerOwnedSidecar(t, { dataDir: dirB, pid: sidecarB.pid, createdAtMs: Date.now() - 2000 });
  const lockBPath = path.join(dirB, 'sidecar.lock');
  const lockBDeadline = Date.now() + 5000;
  while (!fs.existsSync(lockBPath) && Date.now() < lockBDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(lockBPath), true, 'Sidecar B must create sidecar.lock');
  const lockB = JSON.parse(fs.readFileSync(lockBPath, 'utf8'));
  assert.equal(Number(lockB.pid), sidecarB.pid);

  // External same-name daemon.mjs in another path
  const extHostDir = makeTmpDir(t, 'gtd-ext-host-');
  const extDaemonScript = path.join(extHostDir, 'daemon.mjs');
  fs.writeFileSync(extDaemonScript, 'setInterval(() => {}, 1000);\n', 'utf8');
  const extDaemon = spawn(process.execPath, [extDaemonScript], { stdio: 'ignore' });
  onCleanup(t, () => {
    if (isPidAlive(extDaemon.pid)) {
      try { extDaemon.kill('SIGKILL'); } catch (err) { if (err?.code !== 'ESRCH') throw err; }
    }
  });
  assert.ok(Number.isInteger(extDaemon.pid) && isPidAlive(extDaemon.pid));

  const dirA = makeTmpDir(t, 'gtd-stale-a-');
  const lockAPath = path.join(dirA, 'sidecar.lock');
  const interceptedSignals = [];
  const realProcessKill = process.kill;
  process.kill = (pid, sig = 'SIGTERM') => {
    if (sig !== 0) interceptedSignals.push({ pid, sig });
    return realProcessKill.call(process, pid, sig);
  };
  try {
    // 2a. Unregistered dir A with stale startedAt (1h before B) pointing to B's live PID
    fs.writeFileSync(
      lockAPath,
      JSON.stringify({ pid: lockB.pid, dataDir: dirA, startedAt: Number(lockB.startedAt) - 3_600_000, mode: 'host-managed' })
    );
    const resUnowned = await stopSidecarFromLock(dirA);
    assert.equal(resUnowned.stopped, false);
    assert.equal(resUnowned.reason, 'not_owned_by_test');

    // 2b. Even if dir A had a registered session, startedAt predating B's OS start time is rejected
    registerOwnedSidecar(t, { dataDir: dirA, createdAtMs: Number(lockB.startedAt) - 7_200_000 });
    const resReusedPid = await stopSidecarFromLock(dirA);
    assert.equal(resReusedPid.stopped, false);
    assert.equal(resReusedPid.reason, 'process_start_mismatch');

    // 2c. External same-name daemon.mjs with matching current startedAt is also rejected
    fs.writeFileSync(
      lockAPath,
      JSON.stringify({ pid: extDaemon.pid, dataDir: dirA, startedAt: Date.now(), mode: 'host-managed' })
    );
    const resExtDaemon = await stopSidecarFromLock(dirA);
    assert.equal(resExtDaemon.stopped, false);
    assert.equal(resExtDaemon.reason, 'not_sidecar_process');
    assert.equal(interceptedSignals.length, 0, 'Must never send any non-zero signal to reused or external daemon PIDs');
  } finally {
    process.kill = realProcessKill;
    fs.rmSync(lockAPath, { force: true });
  }
  assert.equal(isPidAlive(sidecarB.pid), true, 'Sidecar B must remain untouched until its own cleanup');
  assert.equal(isPidAlive(extDaemon.pid), true, 'External same-name daemon.mjs must remain untouched');

  // 3. Fault-injected subtest directly reuses the actual sidecar-cleanup helpers (makeTmpDir + startMcpStdioClient)
  const scriptDir = makeTmpDir(t, 'gtd-lifo-fault-');
  const pidRecordFile = path.join(scriptDir, 'daemon-pid.txt');
  const workDir = path.join(scriptDir, 'work-data');
  fs.mkdirSync(workDir, { recursive: true });
  const cleanupHelperUrl = pathToFileURL(path.join(WORKTREE_ROOT, 'test/helpers/sidecar-cleanup.mjs')).href;
  const faultScript = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import test from 'node:test';
    import { makeTmpDir, onCleanup, startMcpStdioClient, isPidAlive } from ${JSON.stringify(cleanupHelperUrl)};
    const baseWorkDir = ${JSON.stringify(workDir)};
    const pidRecordFile = ${JSON.stringify(pidRecordFile)};
    test('fault before close', async (t) => {
      const dataDir = makeTmpDir(t, 'gtd-fault-sub-');
      fs.writeFileSync(path.join(baseWorkDir, 'sub-dir.txt'), dataDir, 'utf8');
      const mcp = startMcpStdioClient(t, { dataDir, hostId: 'codex' });
      await mcp.init();
      const res = await mcp.rpc('tools/call', {
        name: 'ui_action',
        arguments: { action: 'ui_control_server_toggle', params: { enabled: true, scope: 'local' } },
      });
      assert.ok(res.result);
      const lock = JSON.parse(fs.readFileSync(path.join(dataDir, 'sidecar.lock'), 'utf8'));
      assert.equal(isPidAlive(lock.pid), true);
      fs.writeFileSync(pidRecordFile, String(lock.pid), 'utf8');
      onCleanup(t, () => {
        // Ensure test fails before any manual mcp.close()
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
  const subDataDir = fs.readFileSync(path.join(workDir, 'sub-dir.txt'), 'utf8').trim();
  assert.ok(Number.isInteger(leakedPid) && leakedPid > 0);
  assert.equal(isPidAlive(leakedPid), false, 'daemon.mjs must be dead after actual LIFO cleanup on abnormal exit');
  assert.equal(fs.existsSync(subDataDir), false, 'subDataDir must be deleted after stopping daemon.mjs');
  assert.equal(isPidAlive(externalChild.pid), true, 'External unrelated process must remain untouched');
  assert.equal(isPidAlive(extDaemon.pid), true, 'External same-name daemon.mjs must remain untouched');
});

function createChildSignalRecorder(t, prefix = 'gtd-sig-hook-') {
  const hookDir = makeTmpDir(t, prefix);
  const hookPath = path.join(hookDir, 'signal-hook.mjs');
  const logPath = path.join(hookDir, 'signals.ndjson');
  fs.writeFileSync(
    hookPath,
    [
      "import fs from 'node:fs';",
      'const logPath = process.env.GTD_TEST_SIGNAL_LOG;',
      'const realKill = process.kill;',
      "process.kill = (pid, sig = 'SIGTERM') => {",
      '  if (sig !== 0 && logPath) {',
      '    const entry = { mcpPid: process.pid, pid: Number(pid), sig: String(sig), stack: new Error().stack };',
      "    fs.appendFileSync(logPath, `${JSON.stringify(entry)}\\n`, 'utf8');",
      '  }',
      '  return realKill.call(process, pid, sig);',
      '};',
    ].join('\n'),
    'utf8'
  );
  const hookUrl = pathToFileURL(hookPath).href;
  const readSignals = () => {
    if (!fs.existsSync(logPath)) return [];
    return fs
      .readFileSync(logPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };
  return {
    extraEnv: {
      NODE_OPTIONS: `--import=${hookUrl}`,
      GTD_TEST_SIGNAL_LOG: logPath,
    },
    readSignals,
  };
}

test('AC-4: early MCP exit refuses unverified lock PIDs (1s skew) while still cleaning up verified child Sidecar', async (t) => {
  const sigRecorder = createChildSignalRecorder(t);
  const dirA = makeTmpDir(t, 'gtd-early-unverified-a-');
  const dirABeforeLock = makeTmpDir(t, 'gtd-early-before-lock-a-');
  const dirAAlive = makeTmpDir(t, 'gtd-alive-unverified-a-');
  const dirASigterm = makeTmpDir(t, 'gtd-sigterm-unverified-a-');
  const mcpA = startMcpStdioClient(t, { dataDir: dirA, hostId: 'codex', extraEnv: sigRecorder.extraEnv });
  const mcpABeforeLock = startMcpStdioClient(t, { dataDir: dirABeforeLock, hostId: 'codex', extraEnv: sigRecorder.extraEnv });
  const mcpAlive = startMcpStdioClient(t, { dataDir: dirAAlive, hostId: 'codex', extraEnv: sigRecorder.extraEnv });
  const mcpASigterm = startMcpStdioClient(t, { dataDir: dirASigterm, hostId: 'codex', extraEnv: sigRecorder.extraEnv });
  await mcpA.init();
  await mcpABeforeLock.init();
  await mcpAlive.init();
  await mcpASigterm.init();

  // Wait >1s so B's daemon.mjs starts strictly after A's MCP initialization,
  // allowing a spoofed lock in A with startedAt = B.startedAt - 1000 to still be >= A.createdAtMs.
  await new Promise((r) => setTimeout(r, 1150));

  const dirB = makeTmpDir(t, 'gtd-early-sidecar-b-');
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(dirB, 'config.json'));
  const sidecarB = spawn(process.execPath, [DAEMON_SCRIPT_PATH], {
    cwd: WORKTREE_ROOT,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_DATA_DIR: dirB },
  });
  registerOwnedSidecar(t, { dataDir: dirB, pid: sidecarB.pid, createdAtMs: Date.now() - 2000 });
  const lockBPath = path.join(dirB, 'sidecar.lock');
  const lockBDeadline = Date.now() + 5000;
  while (!fs.existsSync(lockBPath) && Date.now() < lockBDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(lockBPath), true, 'Sidecar B must create sidecar.lock');
  const lockB = JSON.parse(fs.readFileSync(lockBPath, 'utf8'));
  assert.equal(Number(lockB.pid), sidecarB.pid);
  const procB = inspectSidecarProcess(sidecarB.pid, { daemonScriptPath: DAEMON_SCRIPT_PATH });
  assert.equal(procB.verified, true);
  assert.notEqual(procB.ppid, mcpA.pid);
  assert.notEqual(procB.ppid, mcpABeforeLock.pid);
  assert.notEqual(procB.ppid, mcpAlive.pid);
  assert.notEqual(procB.ppid, mcpASigterm.pid);

  const spoofedLock = (targetDir) => ({
    pid: lockB.pid,
    dataDir: targetDir,
    startedAt: Number(lockB.startedAt) - 1000,
    mode: 'host-managed',
  });
  fs.writeFileSync(path.join(dirA, 'sidecar.lock'), JSON.stringify(spoofedLock(dirA)));
  fs.writeFileSync(path.join(dirAAlive, 'sidecar.lock'), JSON.stringify(spoofedLock(dirAAlive)));
  fs.writeFileSync(path.join(dirASigterm, 'sidecar.lock'), JSON.stringify(spoofedLock(dirASigterm)));

  // Kill mcpA and mcpABeforeLock BEFORE close() so mcpAliveCheck() is false and both spawnedPids & verifiedPids are empty.
  // mcpABeforeLock also exits before sidecar.lock is written so blockedPids remains completely empty.
  process.kill(mcpA.pid, 'SIGKILL');
  process.kill(mcpABeforeLock.pid, 'SIGKILL');
  const mcpExitDeadline = Date.now() + 3000;
  while ((isPidAlive(mcpA.pid) || isPidAlive(mcpABeforeLock.pid)) && Date.now() < mcpExitDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(isPidAlive(mcpA.pid), false, 'mcpA must have exited before close()');
  assert.equal(isPidAlive(mcpABeforeLock.pid), false, 'mcpABeforeLock must have exited before close()');
  fs.writeFileSync(path.join(dirABeforeLock, 'sidecar.lock'), JSON.stringify(spoofedLock(dirABeforeLock)));

  const dirUnverified = makeTmpDir(t, 'gtd-unverified-empty-');
  registerOwnedSidecar(t, { dataDir: dirUnverified, createdAtMs: Number(lockB.startedAt) - 5000 });
  fs.writeFileSync(
    path.join(dirUnverified, 'sidecar.lock'),
    JSON.stringify({ pid: lockB.pid, dataDir: dirUnverified, startedAt: Number(lockB.startedAt) - 1000, mode: 'host-managed' })
  );

  const dirVerifiedReuse = makeTmpDir(t, 'gtd-verified-reuse-');
  const regReuse = registerOwnedSidecar(t, { dataDir: dirVerifiedReuse, createdAtMs: Number(lockB.startedAt) - 10_000 });
  regReuse.verifiedPids.add(lockB.pid);
  regReuse.verifiedInstances.set(lockB.pid, { pid: lockB.pid, startedAtMs: Number(lockB.startedAt) - 5000 });
  fs.writeFileSync(
    path.join(dirVerifiedReuse, 'sidecar.lock'),
    JSON.stringify({ pid: lockB.pid, dataDir: dirVerifiedReuse, startedAt: Number(lockB.startedAt), mode: 'host-managed' })
  );

  const signalsToB = [];
  const realProcessKill = process.kill;
  process.kill = (pid, sig = 'SIGTERM') => {
    if (sig !== 0 && pid === lockB.pid) {
      signalsToB.push({ pid, sig });
      return true;
    }
    return realProcessKill.call(process, pid, sig);
  };
  let aliveRes;
  let unverifiedRes;
  let reuseRes;
  try {
    await mcpA.close();
    await mcpABeforeLock.close();
    // Keep the spoofed lock in dirAAlive and dirASigterm intact throughout both normal close()
    // and early SIGTERM shutdown so MCP's own handleExit -> releaseManagedSidecarLifecycle path is exercised.
    aliveRes = await stopSidecarFromLock(dirAAlive);
    await mcpAlive.close();
    assert.equal(fs.existsSync(path.join(dirAAlive, 'sidecar.lock')), true, 'Spoofed lock in dirAAlive must stay until close() completes');

    realProcessKill.call(process, mcpASigterm.pid, 'SIGTERM');
    const sigtermDeadline = Date.now() + 3000;
    while (isPidAlive(mcpASigterm.pid) && Date.now() < sigtermDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(isPidAlive(mcpASigterm.pid), false, 'mcpASigterm must exit after SIGTERM');
    await mcpASigterm.close();
    assert.equal(fs.existsSync(path.join(dirASigterm, 'sidecar.lock')), true, 'Spoofed lock in dirASigterm must stay until close() completes');

    unverifiedRes = await stopSidecarFromLock(dirUnverified);
    reuseRes = await stopSidecarFromLock(dirVerifiedReuse);
  } finally {
    process.kill = realProcessKill;
  }
  const childSignalsToB = sigRecorder.readSignals().filter((ev) => ev.pid === lockB.pid);
  assert.equal(aliveRes.stopped, false);
  assert.equal(aliveRes.reason, 'pid_not_owned_by_client');
  assert.equal(unverifiedRes.stopped, false);
  assert.equal(unverifiedRes.reason, 'pid_not_owned_by_client');
  assert.equal(reuseRes.stopped, false);
  assert.equal(reuseRes.reason, 'process_start_mismatch');
  assert.equal(signalsToB.length, 0, 'Parent must send zero non-zero signals to unowned Sidecar B');
  assert.deepEqual(childSignalsToB, [], 'MCP child processes must send zero non-zero signals to unowned Sidecar B');
  assert.equal(isPidAlive(lockB.pid), true, 'Sidecar B must remain untouched');
  assert.equal(inspectSidecarProcess(lockB.pid, { daemonScriptPath: DAEMON_SCRIPT_PATH }).verified, true, 'Sidecar B must still be live and verified');

  // Positive control: a verified child Sidecar created by this test's MCP must still be cleaned up if MCP exits early or normally.
  const dirC = makeTmpDir(t, 'gtd-early-verified-c-');
  const mcpC = startMcpStdioClient(t, { dataDir: dirC, hostId: 'codex' });
  await mcpC.init();
  const toggleC = parseToolPayload(await mcpC.rpc('tools/call', {
    name: 'ui_action',
    arguments: { action: 'ui_control_server_toggle', params: { enabled: true, scope: 'local' } },
  }, 15_000));
  assert.equal(toggleC.body?.ok, true);
  const lockC = JSON.parse(fs.readFileSync(path.join(dirC, 'sidecar.lock'), 'utf8'));
  assert.ok(Number.isInteger(lockC.pid) && isPidAlive(lockC.pid));

  process.kill(mcpC.pid, 'SIGKILL');
  const mcpCDeadline = Date.now() + 3000;
  while (isPidAlive(mcpC.pid) && Date.now() < mcpCDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(isPidAlive(mcpC.pid), false, 'mcpC must have exited before close()');
  assert.equal(isPidAlive(lockC.pid), true, 'Detached Sidecar C remains alive after MCP early exit until cleanup');

  await mcpC.close();
  assert.equal(isPidAlive(lockC.pid), false, 'Verified Sidecar C must still be terminated even when MCP exited early');

  const dirD = makeTmpDir(t, 'gtd-normal-verified-d-');
  const mcpD = startMcpStdioClient(t, { dataDir: dirD, hostId: 'codex' });
  await mcpD.init();
  const toggleD = parseToolPayload(await mcpD.rpc('tools/call', {
    name: 'ui_action',
    arguments: { action: 'ui_control_server_toggle', params: { enabled: true, scope: 'local' } },
  }, 15_000));
  assert.equal(toggleD.body?.ok, true);
  const lockD = JSON.parse(fs.readFileSync(path.join(dirD, 'sidecar.lock'), 'utf8'));
  assert.ok(Number.isInteger(lockD.pid) && isPidAlive(lockD.pid));
  await mcpD.close();
  const dDeadline = Date.now() + 3000;
  while (isPidAlive(lockD.pid) && Date.now() < dDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(isPidAlive(lockD.pid), false, 'Verified Sidecar D must be terminated on normal close()');
});

test('AC-6: stopManagedSidecar enforces OS dataDir ownership and waitForManagedSidecarStopped waits after lock removal', async (t) => {
  const sigRecorder = createChildSignalRecorder(t, 'gtd-ac6-hook-');
  const dirB = makeTmpDir(t, 'gtd-ac6-sidecar-b-');
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(dirB, 'config.json'));
  const sidecarB = spawn(process.execPath, [DAEMON_SCRIPT_PATH], {
    cwd: WORKTREE_ROOT,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_DATA_DIR: dirB },
  });
  registerOwnedSidecar(t, { dataDir: dirB, pid: sidecarB.pid, createdAtMs: Date.now() - 2000 });
  const lockBPath = path.join(dirB, 'sidecar.lock');
  const lockBDeadline = Date.now() + 5000;
  while (!fs.existsSync(lockBPath) && Date.now() < lockBDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(lockBPath), true, 'Sidecar B must create sidecar.lock');
  const lockB = JSON.parse(fs.readFileSync(lockBPath, 'utf8'));
  assert.equal(inspectManagedSidecarProcess(sidecarB.pid, { dataDir: dirB }).verified, true);
  const mismatchInspect = inspectManagedSidecarProcess(sidecarB.pid, { dataDir: makeTmpDir(t, 'gtd-ac6-other-') });
  assert.equal(mismatchInspect.verified, false);
  assert.equal(mismatchInspect.reason, 'data_dir_mismatch');

  const extHostDir = makeTmpDir(t, 'gtd-ac6-ext-');
  const extDaemonScript = path.join(extHostDir, 'daemon.mjs');
  fs.writeFileSync(extDaemonScript, 'setInterval(() => {}, 1000);\n', 'utf8');
  const extDaemon = spawn(process.execPath, [extDaemonScript], { stdio: 'ignore' });
  onCleanup(t, () => {
    if (isPidAlive(extDaemon.pid)) {
      try { extDaemon.kill('SIGKILL'); } catch (err) { if (err?.code !== 'ESRCH') throw err; }
    }
  });
  assert.ok(Number.isInteger(extDaemon.pid) && isPidAlive(extDaemon.pid));

  const dirA = makeTmpDir(t, 'gtd-ac6-spoof-a-');
  const lockAPath = path.join(dirA, 'sidecar.lock');
  fs.writeFileSync(
    lockAPath,
    JSON.stringify({ pid: lockB.pid, dataDir: dirA, startedAt: Number(lockB.startedAt) - 1000, mode: 'host-managed' })
  );

  const killedCalls = [];
  const resSpoofedB = stopManagedSidecar({
    dataDir: dirA,
    killFn: (pid, sig) => killedCalls.push({ pid, sig }),
  });
  assert.equal(resSpoofedB.stopped, false);
  assert.equal(resSpoofedB.reason, 'data_dir_mismatch');
  assert.deepEqual(killedCalls, []);

  // Pre-existing spoofed lock in dirA must not crash MCP startup (prepareManagedSidecarLifecycle) or signal Sidecar B.
  const mcpA = startMcpStdioClient(t, { dataDir: dirA, hostId: 'codex', extraEnv: sigRecorder.extraEnv });
  await mcpA.init();
  await mcpA.close();
  assert.deepEqual(sigRecorder.readSignals().filter((ev) => ev.pid === lockB.pid), []);

  fs.writeFileSync(
    lockAPath,
    JSON.stringify({ pid: extDaemon.pid, dataDir: dirA, startedAt: Date.now(), mode: 'host-managed' })
  );
  const resExt = stopManagedSidecar({
    dataDir: dirA,
    killFn: (pid, sig) => killedCalls.push({ pid, sig }),
  });
  assert.equal(resExt.stopped, false);
  assert.equal(resExt.reason, 'not_sidecar_process');
  assert.deepEqual(killedCalls, []);

  const resUnverified = stopManagedSidecar({
    dataDir: dirB,
    inspectProcessFn: () => ({ verified: false, reason: 'unverified_process_ownership' }),
    killFn: (pid, sig) => killedCalls.push({ pid, sig }),
  });
  assert.equal(resUnverified.stopped, false);
  assert.equal(resUnverified.reason, 'unverified_process_ownership');
  assert.deepEqual(killedCalls, []);

  const resMismatchInstance = stopManagedSidecar({
    dataDir: dirB,
    expectedInstance: { pid: sidecarB.pid, startedAt: Number(lockB.startedAt) - 500, dataDir: dirB },
    killFn: (pid, sig) => killedCalls.push({ pid, sig }),
  });
  assert.equal(resMismatchInstance.stopped, false);
  assert.equal(resMismatchInstance.reason, 'started_at_mismatch');
  assert.deepEqual(killedCalls, []);

  // Round 5 (1a): expectedInstance must reject PID change even when dataDir and startedAt match (both SIGTERM & SIGKILL).
  const resMismatchPidTerm = stopManagedSidecar({
    dataDir: dirB,
    signal: 'SIGTERM',
    expectedInstance: { pid: sidecarB.pid + 1, startedAt: Number(lockB.startedAt), dataDir: dirB },
    killFn: (pid, sig) => killedCalls.push({ pid, sig }),
  });
  const resMismatchPidKill = stopManagedSidecar({
    dataDir: dirB,
    signal: 'SIGKILL',
    expectedInstance: { pid: sidecarB.pid + 1, startedAt: Number(lockB.startedAt), dataDir: dirB },
    killFn: (pid, sig) => killedCalls.push({ pid, sig }),
  });
  assert.equal(resMismatchPidTerm.stopped, false);
  assert.equal(resMismatchPidTerm.reason, 'pid_mismatch');
  assert.equal(resMismatchPidKill.stopped, false);
  assert.equal(resMismatchPidKill.reason, 'pid_mismatch');
  const resMismatchDirKill = stopManagedSidecar({
    dataDir: dirB,
    signal: 'SIGKILL',
    expectedInstance: { pid: sidecarB.pid, startedAt: Number(lockB.startedAt), dataDir: dirA },
    killFn: (pid, sig) => killedCalls.push({ pid, sig }),
  });
  assert.equal(resMismatchDirKill.stopped, false);
  assert.equal(resMismatchDirKill.reason, 'data_dir_mismatch');
  const resMissingInstFields = stopManagedSidecar({
    dataDir: dirB,
    signal: 'SIGKILL',
    expectedInstance: { pid: sidecarB.pid, dataDir: dirB },
    killFn: (pid, sig) => killedCalls.push({ pid, sig }),
  });
  assert.equal(resMissingInstFields.stopped, false);
  assert.equal(resMissingInstFields.reason, 'started_at_mismatch');
  assert.deepEqual(killedCalls, []);

  // Round 5 (1b): Real Codex MCP starts Sidecar A in dirSame, stops A, then independent Sidecar B starts in dirSame
  // with A's old startedAt and B's PID in sidecar.lock. MCP close() must send 0 non-zero signals to B.
  const dirSame = makeTmpDir(t, 'gtd-ac6-same-dir-');
  const mcpSame = startMcpStdioClient(t, { dataDir: dirSame, hostId: 'codex', extraEnv: sigRecorder.extraEnv });
  await mcpSame.init();
  const toggleSameOn = parseToolPayload(await mcpSame.rpc('tools/call', {
    name: 'ui_action',
    arguments: { action: 'ui_control_server_toggle', params: { enabled: true, scope: 'local' } },
  }, 15_000));
  assert.equal(toggleSameOn.body?.ok, true);
  const sameLockPath = path.join(dirSame, 'sidecar.lock');
  const lockSameA = JSON.parse(fs.readFileSync(sameLockPath, 'utf8'));
  assert.ok(Number.isInteger(lockSameA.pid) && isPidAlive(lockSameA.pid));

  const stopSameA = stopManagedSidecar({ dataDir: dirSame });
  assert.equal(stopSameA.stopped, true);
  assert.equal(await waitForManagedSidecarStopped({ dataDir: dirSame, pid: lockSameA.pid, timeoutMs: 5000, intervalMs: 25 }), true);
  assert.equal(isPidAlive(lockSameA.pid), false, 'Sidecar A must have exited before spawning independent Sidecar B');

  const sidecarSameB = spawn(process.execPath, [DAEMON_SCRIPT_PATH, '--data-dir', dirSame], {
    cwd: WORKTREE_ROOT,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_DATA_DIR: dirSame },
  });
  sidecarSameB.unref();
  onCleanup(t, async () => {
    if (sidecarSameB.pid && isPidAlive(sidecarSameB.pid)) {
      try { process.kill(sidecarSameB.pid, 'SIGKILL'); } catch (err) { if (err?.code !== 'ESRCH') throw err; }
      const cleanupDeadline = Date.now() + 2000;
      while (isPidAlive(sidecarSameB.pid) && Date.now() < cleanupDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  });
  const sameBLockDeadline = Date.now() + 5000;
  while (!fs.existsSync(sameLockPath) && Date.now() < sameBLockDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(sameLockPath), true, 'Independent Sidecar B must acquire lock in dirSame');
  const lockSameB = fs.readFileSync(sameLockPath, 'utf8');
  // Rewrite A's old lock metadata keeping A's startedAt & dirSame but pointing PID to B.
  fs.writeFileSync(
    sameLockPath,
    JSON.stringify({ pid: sidecarSameB.pid, dataDir: dirSame, startedAt: lockSameA.startedAt, mode: 'host-managed' })
  );
  await mcpSame.close();
  assert.deepEqual(
    sigRecorder.readSignals().filter((ev) => ev.pid === sidecarSameB.pid),
    [],
    'MCP handleExit must send zero non-zero signals to independent Sidecar B when PID changed from verified instance A'
  );
  assert.equal(isPidAlive(sidecarSameB.pid), true, 'Independent Sidecar B in same dataDir must remain alive after MCP close');
  fs.writeFileSync(sameLockPath, lockSameB);
  const stopSameB = stopManagedSidecar({ dataDir: dirSame });
  assert.equal(stopSameB.stopped, true);
  assert.equal(await waitForManagedSidecarStopped({ dataDir: dirSame, pid: sidecarSameB.pid, timeoutMs: 5000, intervalMs: 25 }), true);
  assert.equal(isPidAlive(sidecarSameB.pid), false, 'Test fixture must cleanly reclaim Sidecar B');

  // Round 5 (2): waitForManagedSidecarStopped pins caller-supplied or first-observed PID even when lock is overwritten.
  const waitDir = makeTmpDir(t, 'gtd-ac6-wait-');
  const waitLockPath = path.join(waitDir, 'sidecar.lock');
  fs.writeFileSync(waitLockPath, JSON.stringify({ pid: 99123, dataDir: waitDir, startedAt: Date.now() }));
  let pollStep = 0;
  let simAlive = true;
  const waitedAfterUnlink = await waitForManagedSidecarStopped({
    dataDir: waitDir,
    timeoutMs: 500,
    intervalMs: 10,
    isPidAliveFn: (pid) => (pid === 99123 ? simAlive : false),
    sleepFn: async () => {
      pollStep += 1;
      if (pollStep === 1) fs.rmSync(waitLockPath, { force: true });
      if (pollStep >= 3) simAlive = false;
    },
  });
  assert.equal(waitedAfterUnlink, true);
  assert.equal(pollStep, 3, 'Must keep polling after sidecar.lock disappears until tracked PID exits');

  const waitTimeoutRes = await waitForManagedSidecarStopped({
    dataDir: waitDir,
    pid: 99124,
    timeoutMs: 40,
    intervalMs: 10,
    isPidAliveFn: (pid) => pid === 99124,
    sleepFn: async () => new Promise((r) => setTimeout(r, 15)),
  });
  assert.equal(waitTimeoutRes, false, 'Must return false when pre-known PID stays alive after lock removal');

  // Lock overwritten with exited PID B after first observing A (A stays alive -> timeout false).
  fs.writeFileSync(waitLockPath, JSON.stringify({ pid: 99125, dataDir: waitDir, startedAt: Date.now() }));
  const probedImplicitTimeout = [];
  let implicitTimeoutStep = 0;
  const implicitOverwriteTimeout = await waitForManagedSidecarStopped({
    dataDir: waitDir,
    timeoutMs: 40,
    intervalMs: 10,
    isPidAliveFn: (pid) => {
      probedImplicitTimeout.push(pid);
      return pid === 99125;
    },
    sleepFn: async () => {
      implicitTimeoutStep += 1;
      if (implicitTimeoutStep === 1) {
        fs.rmSync(waitLockPath, { force: true });
        fs.writeFileSync(waitLockPath, JSON.stringify({ pid: 99126, dataDir: waitDir, startedAt: Date.now() }));
      }
      await new Promise((r) => setTimeout(r, 15));
    },
  });
  assert.equal(implicitOverwriteTimeout, false, 'Must time out when first-observed PID A stays alive after lock overwrite with dead B');
  assert.ok(probedImplicitTimeout.length >= 2 && probedImplicitTimeout.every((p) => p === 99125));

  // Lock overwritten with exited PID B after first observing A, then A exits -> returns true only when A exits.
  fs.writeFileSync(waitLockPath, JSON.stringify({ pid: 99125, dataDir: waitDir, startedAt: Date.now() }));
  const probedImplicitExit = [];
  let implicitExitStep = 0;
  let simAAlive = true;
  const implicitOverwriteExit = await waitForManagedSidecarStopped({
    dataDir: waitDir,
    timeoutMs: 500,
    intervalMs: 10,
    isPidAliveFn: (pid) => {
      probedImplicitExit.push(pid);
      return pid === 99125 ? simAAlive : false;
    },
    sleepFn: async () => {
      implicitExitStep += 1;
      if (implicitExitStep === 1) {
        fs.rmSync(waitLockPath, { force: true });
        fs.writeFileSync(waitLockPath, JSON.stringify({ pid: 99126, dataDir: waitDir, startedAt: Date.now() }));
      }
      if (implicitExitStep >= 3) simAAlive = false;
    },
  });
  assert.equal(implicitOverwriteExit, true);
  assert.equal(implicitExitStep, 3);
  assert.deepEqual(probedImplicitExit, [99125, 99125, 99125, 99125]);

  // Explicit pid=A when lock already contains dead B -> probes only A (both timeout and eventual exit).
  fs.writeFileSync(waitLockPath, JSON.stringify({ pid: 99128, dataDir: waitDir, startedAt: Date.now() }));
  const probedExplicitTimeout = [];
  const explicitOverwriteTimeout = await waitForManagedSidecarStopped({
    dataDir: waitDir,
    pid: 99127,
    timeoutMs: 40,
    intervalMs: 10,
    isPidAliveFn: (pid) => {
      probedExplicitTimeout.push(pid);
      return pid === 99127;
    },
    sleepFn: async () => new Promise((r) => setTimeout(r, 15)),
  });
  assert.equal(explicitOverwriteTimeout, false);
  assert.ok(probedExplicitTimeout.length >= 2 && probedExplicitTimeout.every((p) => p === 99127));

  const probedExplicitExit = [];
  let explicitExitStep = 0;
  let simExplicitAlive = true;
  const explicitOverwriteExit = await waitForManagedSidecarStopped({
    dataDir: waitDir,
    pid: 99127,
    timeoutMs: 500,
    intervalMs: 10,
    isPidAliveFn: (pid) => {
      probedExplicitExit.push(pid);
      return pid === 99127 ? simExplicitAlive : false;
    },
    sleepFn: async () => {
      explicitExitStep += 1;
      if (explicitExitStep >= 2) simExplicitAlive = false;
    },
  });
  assert.equal(explicitOverwriteExit, true);
  assert.equal(explicitExitStep, 2);
  assert.deepEqual(probedExplicitExit, [99127, 99127, 99127]);

  // Round 5 (3): Quoted CLI argument parsing with spaces (win32 CIM & POSIX unquoted ps).
  const spaceBase = makeTmpDir(t, 'gtd-ac6-spaces-');
  const dirData = path.join(spaceBase, 'data');
  const dirDataBackupSpace = path.join(spaceBase, 'data backup');
  const dirDataBackupHyphen = path.join(spaceBase, 'data-backup');
  fs.mkdirSync(dirData, { recursive: true });
  fs.mkdirSync(dirDataBackupSpace, { recursive: true });
  fs.mkdirSync(dirDataBackupHyphen, { recursive: true });
  const winCreatedIso = new Date().toISOString();
  const makeWinExec = (commandLine) => () =>
    JSON.stringify({ ParentProcessId: 100, CommandLine: commandLine, CreationDate: winCreatedIso });

  const winTrustedScripts = ['C:\\repo\\src\\sidecar\\daemon.mjs'];
  const winSpaceMismatch = inspectManagedSidecarProcess(88101, {
    dataDir: dirData,
    platform: 'win32',
    expectedScripts: winTrustedScripts,
    execFileSyncFn: makeWinExec(`"C:\\Program Files\\nodejs\\node.exe" "C:\\repo\\src\\sidecar\\daemon.mjs" --data-dir "${dirDataBackupSpace}"`),
  });
  assert.equal(winSpaceMismatch.verified, false);
  assert.equal(winSpaceMismatch.reason, 'data_dir_mismatch');

  const winEqualsSpaceMismatch = inspectManagedSidecarProcess(88102, {
    dataDir: dirData,
    platform: 'win32',
    expectedScripts: winTrustedScripts,
    processCwd: 'C:\\repo',
    execFileSyncFn: makeWinExec(`node.exe src\\sidecar\\daemon.mjs --data-dir="${dirDataBackupSpace}"`),
  });
  assert.equal(winEqualsSpaceMismatch.verified, false);
  assert.equal(winEqualsSpaceMismatch.reason, 'data_dir_mismatch');

  const winHyphenMismatch = inspectManagedSidecarProcess(88103, {
    dataDir: dirData,
    platform: 'win32',
    expectedScripts: winTrustedScripts,
    processCwd: 'C:\\repo',
    execFileSyncFn: makeWinExec(`node.exe src\\sidecar\\daemon.mjs --data-dir "${dirDataBackupHyphen}"`),
  });
  assert.equal(winHyphenMismatch.verified, false);
  assert.equal(winHyphenMismatch.reason, 'data_dir_mismatch');

  const winExactMatch = inspectManagedSidecarProcess(88104, {
    dataDir: dirData,
    platform: 'win32',
    expectedScripts: winTrustedScripts,
    processCwd: 'C:\\repo',
    execFileSyncFn: makeWinExec(`node.exe src\\sidecar\\daemon.mjs --data-dir "${dirData}"`),
  });
  assert.equal(winExactMatch.verified, true);

  const winExactSpaceMatch = inspectManagedSidecarProcess(88105, {
    dataDir: dirDataBackupSpace,
    platform: 'win32',
    expectedScripts: winTrustedScripts,
    processCwd: 'C:\\repo',
    execFileSyncFn: makeWinExec(`node.exe src\\sidecar\\daemon.mjs --data-dir "${dirDataBackupSpace}"`),
  });
  assert.equal(winExactSpaceMatch.verified, true);

  const winUnclosedQuote = inspectManagedSidecarProcess(88106, {
    dataDir: dirData,
    platform: 'win32',
    expectedScripts: winTrustedScripts,
    processCwd: 'C:\\repo',
    execFileSyncFn: makeWinExec(`node.exe src\\sidecar\\daemon.mjs --data-dir "${dirData}`),
  });
  assert.equal(winUnclosedQuote.verified, false);
  assert.equal(winUnclosedQuote.reason, 'unverified_process_ownership');

  // POSIX unquoted `ps -o command=` with space in path must also not truncate to `data`.
  const posixSpaceMismatch = inspectManagedSidecarProcess(88107, {
    dataDir: dirData,
    platform: 'darwin',
    expectedScripts: ['/repo/src/sidecar/daemon.mjs'],
    execFileSyncFn: (_bin, args) => {
      if (args.includes('command=') && args.includes('eww')) {
        return `node /repo/src/sidecar/daemon.mjs --data-dir ${dirDataBackupSpace} GITHUB_TASK_DISPATCH_DATA_DIR=${dirDataBackupSpace} PATH=/usr/bin`;
      }
      if (args.includes('command=')) {
        return `node /repo/src/sidecar/daemon.mjs --data-dir ${dirDataBackupSpace}`;
      }
      if (args.includes('lstart=')) {
        return new Date().toUTCString();
      }
      return '';
    },
  });
  assert.equal(posixSpaceMismatch.verified, false);
  assert.equal(posixSpaceMismatch.reason, 'data_dir_mismatch');

  fs.writeFileSync(
    path.join(dirData, 'sidecar.lock'),
    JSON.stringify({ pid: 88101, dataDir: dirData, startedAt: Date.now(), mode: 'host-managed' })
  );
  const resSpaceReject = stopManagedSidecar({
    dataDir: dirData,
    isPidAliveFn: (pid) => pid === 88101,
    inspectProcessFn: (pid, opts) =>
      inspectManagedSidecarProcess(pid, {
        ...opts,
        platform: 'win32',
        expectedScripts: winTrustedScripts,
        processCwd: 'C:\\repo',
        execFileSyncFn: makeWinExec(`node.exe src\\sidecar\\daemon.mjs --data-dir "${dirDataBackupSpace}"`),
      }),
    killFn: (pid, sig) => killedCalls.push({ pid, sig }),
  });
  assert.equal(resSpaceReject.stopped, false);
  assert.equal(resSpaceReject.reason, 'data_dir_mismatch');
  assert.deepEqual(killedCalls, []);

  // Positive control: legitimate Sidecar B is verified and stopped cleanly.
  assert.equal(isPidAlive(sidecarB.pid), true);
  assert.equal(isPidAlive(extDaemon.pid), true);
  const resStopB = stopManagedSidecar({ dataDir: dirB });
  assert.equal(resStopB.stopped, true);
  assert.equal(resStopB.pid, sidecarB.pid);
  const waitedB = await waitForManagedSidecarStopped({ dataDir: dirB, pid: sidecarB.pid, timeoutMs: 5000, intervalMs: 25 });
  assert.equal(waitedB, true);
  assert.equal(isPidAlive(sidecarB.pid), false);
});

test('AC-6: inspectManagedSidecarProcess verifies actual executed entrypoint and rejects file arguments or .bak suffixes', async (t) => {
  const sigRecorder = createChildSignalRecorder(t, 'gtd-ac6-entry-hook-');
  const scriptDir = makeTmpDir(t, 'gtd-ac6-report-');
  const reportScript = path.join(scriptDir, 'report.mjs');
  fs.writeFileSync(
    reportScript,
    [
      "import fs from 'node:fs';",
      'const target = process.argv[2];',
      'if (target) { try { fs.statSync(target); } catch (err) { if (err?.code !== "ENOENT") throw err; } }',
      'if (process.env.READY_FILE) fs.writeFileSync(process.env.READY_FILE, String(process.pid));',
      'setInterval(() => {}, 1000);',
    ].join('\n'),
    'utf8'
  );

  const nonSidecarSamples = [
    { label: 'report.mjs with no file arg', script: reportScript, args: [] },
    { label: 'report.mjs with src/sidecar/daemon.mjs arg', script: reportScript, args: ['src/sidecar/daemon.mjs'] },
    { label: 'report.mjs with src/control/daemon.mjs arg', script: reportScript, args: ['src/control/daemon.mjs'] },
    { label: 'report.mjs with src/sidecar/daemon.mjs.bak arg', script: reportScript, args: ['src/sidecar/daemon.mjs.bak'] },
    {
      label: 'node -e with src/sidecar/daemon.mjs positional arg',
      args: [
        '-e',
        'const fs = require("node:fs"); if (process.env.READY_FILE) fs.writeFileSync(process.env.READY_FILE, String(process.pid)); setInterval(() => {}, 1000);',
        'src/sidecar/daemon.mjs',
      ],
    },
  ];

  for (const sample of nonSidecarSamples) {
    const dir = makeTmpDir(t, 'gtd-ac6-entry-dir-');
    const readyFile = path.join(dir, 'ready.txt');
    const spawnArgs = sample.script ? [sample.script, ...sample.args] : sample.args;
    const child = spawn(process.execPath, spawnArgs, {
      cwd: WORKTREE_ROOT,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dir, READY_FILE: readyFile },
    });
    child.unref();
    onCleanup(t, async () => {
      if (child.pid && isPidAlive(child.pid)) {
        try { process.kill(child.pid, 'SIGKILL'); } catch (err) { if (err?.code !== 'ESRCH') throw err; }
        const deadline = Date.now() + 2000;
        while (isPidAlive(child.pid) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
      }
    });

    const readyDeadline = Date.now() + 5000;
    while (!fs.existsSync(readyFile) && Date.now() < readyDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(fs.existsSync(readyFile), true, `${sample.label} must reach ready state`);
    const readyAt = Date.now();
    fs.writeFileSync(
      path.join(dir, 'sidecar.lock'),
      JSON.stringify({ pid: child.pid, dataDir: dir, startedAt: readyAt, mode: 'host-managed' })
    );

    const inspected = inspectManagedSidecarProcess(child.pid, { dataDir: dir });
    assert.equal(inspected.verified, false, `${sample.label} must fail verification`);
    assert.equal(inspected.reason, 'not_sidecar_process', `${sample.label} reason`);

    const directSignals = [];
    const directStop = stopManagedSidecar({
      dataDir: dir,
      killFn: (pid, sig) => directSignals.push({ pid, sig }),
    });
    assert.equal(directStop.stopped, false, `${sample.label} direct stop must reject`);
    assert.equal(directStop.reason, 'not_sidecar_process');
    assert.deepEqual(directSignals, [], `${sample.label} direct stop must send 0 signals`);

    const mcp = startMcpStdioClient(t, { dataDir: dir, hostId: 'codex', extraEnv: sigRecorder.extraEnv });
    await mcp.init();
    await mcp.close();
    assert.deepEqual(
      sigRecorder.readSignals().filter((ev) => ev.pid === child.pid),
      [],
      `${sample.label} MCP close must send 0 non-zero signals`
    );
    assert.equal(isPidAlive(child.pid), true, `${sample.label} helper process must remain alive`);
  }

  // Positive control 1: real Sidecar with spaces in dataDir passes verification and stops cleanly.
  const spaceRoot = makeTmpDir(t, 'gtd-ac6-space data root-');
  const spaceDataDir = path.join(spaceRoot, 'sidecar data dir');
  fs.mkdirSync(spaceDataDir, { recursive: true });
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(spaceDataDir, 'config.json'));
  const spaceSidecar = spawn(process.execPath, [DAEMON_SCRIPT_PATH, '--data-dir', spaceDataDir], {
    cwd: WORKTREE_ROOT,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_DATA_DIR: spaceDataDir },
  });
  registerOwnedSidecar(t, { dataDir: spaceDataDir, pid: spaceSidecar.pid, createdAtMs: Date.now() - 2000 });
  const spaceLockPath = path.join(spaceDataDir, 'sidecar.lock');
  const spaceLockDeadline = Date.now() + 5000;
  while (!fs.existsSync(spaceLockPath) && Date.now() < spaceLockDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(spaceLockPath), true, 'Space dataDir Sidecar must create sidecar.lock');
  const spaceInspect = inspectManagedSidecarProcess(spaceSidecar.pid, { dataDir: spaceDataDir });
  assert.equal(spaceInspect.verified, true);
  assert.equal(spaceInspect.dataDir, fs.realpathSync(spaceDataDir));
  assert.ok(Array.isArray(spaceInspect.argv) && spaceInspect.argv.length >= 2);
  const stopSpace = stopManagedSidecar({ dataDir: spaceDataDir });
  assert.equal(stopSpace.stopped, true);
  assert.equal(await waitForManagedSidecarStopped({ dataDir: spaceDataDir, pid: spaceSidecar.pid, timeoutMs: 5000, intervalMs: 25 }), true);
  assert.equal(isPidAlive(spaceSidecar.pid), false);

  // Positive control 2: standalone Control daemon (`src/control/daemon.mjs`) passes verification and stops cleanly.
  const ctrlDataDir = makeTmpDir(t, 'gtd-ac6-ctrl-daemon-');
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(ctrlDataDir, 'config.json'));
  const ctrlScriptPath = path.join(WORKTREE_ROOT, 'src/control/daemon.mjs');
  const ctrlProc = spawn(process.execPath, [ctrlScriptPath, '--data-dir', ctrlDataDir, '--host', '127.0.0.1', '--port', '0'], {
    cwd: WORKTREE_ROOT,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: ctrlDataDir },
  });
  registerOwnedSidecar(t, { dataDir: ctrlDataDir, pid: ctrlProc.pid, createdAtMs: Date.now() - 2000, daemonScriptPath: ctrlScriptPath });
  const ctrlLockPath = path.join(ctrlDataDir, 'sidecar.lock');
  const ctrlLockDeadline = Date.now() + 5000;
  while (!fs.existsSync(ctrlLockPath) && Date.now() < ctrlLockDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(ctrlLockPath), true, 'Standalone control daemon must create sidecar.lock');
  const ctrlInspect = inspectManagedSidecarProcess(ctrlProc.pid, { dataDir: ctrlDataDir });
  assert.equal(ctrlInspect.verified, true);
  const stopCtrl = stopManagedSidecar({ dataDir: ctrlDataDir });
  assert.equal(stopCtrl.stopped, true);
  assert.equal(await waitForManagedSidecarStopped({ dataDir: ctrlDataDir, pid: ctrlProc.pid, timeoutMs: 5000, intervalMs: 25 }), true);
  assert.equal(isPidAlive(ctrlProc.pid), false);

  // Cross-platform & structured argv checks (Node preload flags, eval flags, non-node bins, win32 CIM, POSIX unquoted ps, Linux /proc).
  const dirCross = makeTmpDir(t, 'gtd-ac6-cross-');
  const dirCrossSpace = path.join(dirCross, 'data space');
  fs.mkdirSync(dirCrossSpace, { recursive: true });
  const nowIso = new Date().toISOString();
  const makeWin = (commandLine) => () =>
    JSON.stringify({ ParentProcessId: 100, CommandLine: commandLine, CreationDate: nowIso });
  const makePosix = (commandLine) => (_bin, args) => {
    if (args.includes('command=')) return commandLine;
    if (args.includes('lstart=')) return new Date().toUTCString();
    return '';
  };

  assert.equal(
    inspectManagedSidecarProcess(99201, {
      dataDir: dirCrossSpace,
      platform: 'win32',
      expectedScripts: ['C:\\repo with spaces\\src\\control\\daemon.mjs'],
      execFileSyncFn: makeWin(`"C:\\Program Files\\nodejs\\node.exe" "C:\\repo with spaces\\src\\control\\daemon.mjs" --data-dir "${dirCrossSpace}"`),
    }).verified,
    true
  );
  assert.deepEqual(
    inspectManagedSidecarProcess(99202, {
      dataDir: dirCross,
      platform: 'win32',
      expectedScripts: ['C:\\repo\\src\\sidecar\\daemon.mjs'],
      execFileSyncFn: makeWin(`"C:\\Program Files\\nodejs\\node.exe" "C:\\tools\\report.mjs" "C:\\repo\\src\\sidecar\\daemon.mjs" --data-dir "${dirCross}"`),
    }).reason,
    'not_sidecar_process'
  );
  assert.equal(
    inspectManagedSidecarProcess(99203, {
      dataDir: dirCrossSpace,
      platform: 'darwin',
      expectedScripts: ['/repo/my workspace/src/sidecar/daemon.mjs'],
      execFileSyncFn: makePosix(`node --import /tmp/hook.mjs /repo/my workspace/src/sidecar/daemon.mjs --data-dir ${dirCrossSpace}`),
    }).verified,
    true
  );
  for (const badCmd of [
    `node /tmp/my tools/report.mjs /repo/src/sidecar/daemon.mjs --data-dir ${dirCross}`,
    `node --import /repo/src/sidecar/daemon.mjs /tmp/other.mjs --data-dir ${dirCross}`,
    `node -e "setInterval(()=>{},1000)" /repo/src/sidecar/daemon.mjs --data-dir ${dirCross}`,
    `cat /repo/src/sidecar/daemon.mjs --data-dir ${dirCross}`,
    `node /repo/src/sidecar/daemon.mjs.bak --data-dir ${dirCross}`,
  ]) {
    const res = inspectManagedSidecarProcess(99204, {
      dataDir: dirCross,
      platform: 'darwin',
      execFileSyncFn: makePosix(badCmd),
    });
    assert.equal(res.verified, false, `Must reject: ${badCmd}`);
    assert.equal(res.reason, 'not_sidecar_process', `Reason for: ${badCmd}`);
  }
});

test('AC-6: rejects independent projects with same-suffix or relative daemon.mjs entrypoints while verifying target cwd', async (t) => {
  const sigRecorder = createChildSignalRecorder(t, 'gtd-ac6-indep-hook-');
  const otherProj = makeTmpDir(t, 'gtd-ac6-other-proj-');
  const dummyCode = [
    "import fs from 'node:fs';",
    'if (process.env.READY_FILE) fs.writeFileSync(process.env.READY_FILE, String(process.pid));',
    'setInterval(() => {}, 1000);',
  ].join('\n');

  const relOther = path.join('src', 'other', 'daemon.mjs');
  const relSidecar = path.join('src', 'sidecar', 'daemon.mjs');
  const relControl = path.join('src', 'control', 'daemon.mjs');
  for (const rel of [relOther, relSidecar, relControl]) {
    const abs = path.join(otherProj, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, dummyCode, 'utf8');
  }
  const preloadHook = path.join(otherProj, 'noop-preload.mjs');
  fs.writeFileSync(preloadHook, '// no-op preload\n', 'utf8');

  const independentCases = [
    { label: 'abs src/other/daemon.mjs', cwd: WORKTREE_ROOT, args: [path.join(otherProj, relOther)] },
    { label: 'abs src/sidecar/daemon.mjs', cwd: WORKTREE_ROOT, args: [path.join(otherProj, relSidecar)] },
    { label: 'abs src/control/daemon.mjs', cwd: WORKTREE_ROOT, args: [path.join(otherProj, relControl)] },
    { label: 'rel src/sidecar/daemon.mjs from independent cwd', cwd: otherProj, args: [relSidecar] },
    { label: 'rel src/control/daemon.mjs from independent cwd', cwd: otherProj, args: [relControl] },
    { label: 'rel src/sidecar/daemon.mjs with --import from independent cwd', cwd: otherProj, args: ['--import', preloadHook, relSidecar] },
  ];

  for (const item of independentCases) {
    const dir = makeTmpDir(t, 'gtd-ac6-indep-dir-');
    const readyFile = path.join(dir, 'ready.txt');
    const child = spawn(process.execPath, item.args, {
      cwd: item.cwd,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dir, READY_FILE: readyFile },
    });
    child.unref();
    onCleanup(t, async () => {
      if (child.pid && isPidAlive(child.pid)) {
        try { process.kill(child.pid, 'SIGKILL'); } catch (err) { if (err?.code !== 'ESRCH') throw err; }
        const deadline = Date.now() + 2000;
        while (isPidAlive(child.pid) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
      }
    });

    const readyDeadline = Date.now() + 5000;
    while (!fs.existsSync(readyFile) && Date.now() < readyDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(fs.existsSync(readyFile), true, `${item.label} must reach ready state`);
    const readyAt = Date.now();
    fs.writeFileSync(
      path.join(dir, 'sidecar.lock'),
      JSON.stringify({ pid: child.pid, dataDir: dir, startedAt: readyAt, mode: 'host-managed' })
    );

    const helperInspect = inspectSidecarProcess(child.pid, { daemonScriptPath: DAEMON_SCRIPT_PATH });
    assert.equal(helperInspect.verified, false, `${item.label} test helper must reject`);
    assert.equal(helperInspect.reason, 'not_sidecar_process', `${item.label} helper reason`);

    const prodInspect = inspectManagedSidecarProcess(child.pid, { dataDir: dir });
    assert.equal(prodInspect.verified, false, `${item.label} prod inspect must reject`);
    assert.equal(prodInspect.reason, 'not_sidecar_process', `${item.label} prod reason`);

    const directSignals = [];
    const directStop = stopManagedSidecar({
      dataDir: dir,
      killFn: (pid, sig) => directSignals.push({ pid, sig }),
    });
    assert.equal(directStop.stopped, false, `${item.label} direct stop must reject`);
    assert.equal(directStop.reason, 'not_sidecar_process');
    assert.deepEqual(directSignals, [], `${item.label} direct stop must send 0 signals`);

    const mcp = startMcpStdioClient(t, { dataDir: dir, hostId: 'codex', extraEnv: sigRecorder.extraEnv });
    await mcp.init();
    await mcp.close();
    assert.deepEqual(
      sigRecorder.readSignals().filter((ev) => ev.pid === child.pid),
      [],
      `${item.label} MCP close must send 0 non-zero signals`
    );
    assert.equal(isPidAlive(child.pid), true, `${item.label} independent process must remain alive`);
  }

  // Positive control 1: real Sidecar launched via relative path + --import from WORKTREE_ROOT passes via target cwd.
  const relPosDir = makeTmpDir(t, 'gtd-ac6-rel-pos-');
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(relPosDir, 'config.json'));
  const relSidecarProc = spawn(
    process.execPath,
    ['--import', preloadHook, 'src/sidecar/daemon.mjs', '--data-dir', relPosDir],
    {
      cwd: WORKTREE_ROOT,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_DATA_DIR: relPosDir },
    }
  );
  registerOwnedSidecar(t, { dataDir: relPosDir, pid: relSidecarProc.pid, createdAtMs: Date.now() - 2000 });
  const relPosLock = path.join(relPosDir, 'sidecar.lock');
  const relPosDeadline = Date.now() + 5000;
  while (!fs.existsSync(relPosLock) && Date.now() < relPosDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(relPosLock), true, 'Relative trusted Sidecar must create sidecar.lock');
  assert.equal(inspectSidecarProcess(relSidecarProc.pid, { daemonScriptPath: DAEMON_SCRIPT_PATH }).verified, true);
  assert.equal(inspectManagedSidecarProcess(relSidecarProc.pid, { dataDir: relPosDir }).verified, true);
  assert.equal(stopManagedSidecar({ dataDir: relPosDir }).stopped, true);
  assert.equal(await waitForManagedSidecarStopped({ dataDir: relPosDir, pid: relSidecarProc.pid, timeoutMs: 5000, intervalMs: 25 }), true);
  assert.equal(isPidAlive(relSidecarProc.pid), false);

  // Positive control 2: real Control daemon launched via relative path from WORKTREE_ROOT passes via target cwd.
  const relCtrlDir = makeTmpDir(t, 'gtd-ac6-rel-ctrl-');
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(relCtrlDir, 'config.json'));
  const relCtrlProc = spawn(
    process.execPath,
    ['src/control/daemon.mjs', '--data-dir', relCtrlDir, '--host', '127.0.0.1', '--port', '0'],
    {
      cwd: WORKTREE_ROOT,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: relCtrlDir },
    }
  );
  registerOwnedSidecar(t, {
    dataDir: relCtrlDir,
    pid: relCtrlProc.pid,
    createdAtMs: Date.now() - 2000,
    daemonScriptPath: path.join(WORKTREE_ROOT, 'src/control/daemon.mjs'),
  });
  const relCtrlLock = path.join(relCtrlDir, 'sidecar.lock');
  const relCtrlDeadline = Date.now() + 5000;
  while (!fs.existsSync(relCtrlLock) && Date.now() < relCtrlDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(relCtrlLock), true, 'Relative trusted Control daemon must create sidecar.lock');
  assert.equal(inspectManagedSidecarProcess(relCtrlProc.pid, { dataDir: relCtrlDir }).verified, true);
  assert.equal(stopManagedSidecar({ dataDir: relCtrlDir }).stopped, true);
  assert.equal(await waitForManagedSidecarStopped({ dataDir: relCtrlDir, pid: relCtrlProc.pid, timeoutMs: 5000, intervalMs: 25 }), true);
  assert.equal(isPidAlive(relCtrlProc.pid), false);

  // Fail-closed: relative entrypoints must be rejected with structured reason when target cwd cannot be resolved,
  // and production defaults must reject same-suffix paths outside the trusted installation root.
  const simDir = makeTmpDir(t, 'gtd-ac6-failclosed-');
  const posixNoCwd = inspectManagedSidecarProcess(99301, {
    dataDir: simDir,
    platform: 'darwin',
    execFileSyncFn: (_bin, args) => {
      if (args.includes('command=')) return `node src/sidecar/daemon.mjs --data-dir ${simDir}`;
      if (args.includes('lstart=')) return new Date().toUTCString();
      return '';
    },
  });
  assert.equal(posixNoCwd.verified, false);
  assert.equal(posixNoCwd.reason, 'unverified_process_cwd');

  const helperNoCwd = inspectSidecarProcess(99302, {
    daemonScriptPath: DAEMON_SCRIPT_PATH,
    platform: 'darwin',
    execFileSyncFn: (_bin, args) => {
      if (args.includes('command=')) return `node src/sidecar/daemon.mjs --data-dir ${simDir}`;
      return '';
    },
  });
  assert.equal(helperNoCwd.verified, false);
  assert.equal(helperNoCwd.reason, 'unverified_process_cwd');

  const winNoCwd = inspectManagedSidecarProcess(99303, {
    dataDir: simDir,
    platform: 'win32',
    expectedScripts: ['C:\\trusted\\src\\sidecar\\daemon.mjs'],
    execFileSyncFn: () =>
      JSON.stringify({
        ParentProcessId: 100,
        CommandLine: `node.exe src\\sidecar\\daemon.mjs --data-dir "${simDir}"`,
        CreationDate: new Date().toISOString(),
      }),
  });
  assert.equal(winNoCwd.verified, false);
  assert.equal(winNoCwd.reason, 'unverified_process_cwd');

  const winOtherAbs = inspectManagedSidecarProcess(99304, {
    dataDir: simDir,
    platform: 'win32',
    expectedScripts: ['C:\\trusted\\src\\sidecar\\daemon.mjs'],
    execFileSyncFn: () =>
      JSON.stringify({
        ParentProcessId: 100,
        CommandLine: `node.exe "C:\\other-project\\src\\sidecar\\daemon.mjs" --data-dir "${simDir}"`,
        CreationDate: new Date().toISOString(),
      }),
  });
  assert.equal(winOtherAbs.verified, false);
  assert.equal(winOtherAbs.reason, 'not_sidecar_process');

  const winOtherRel = inspectManagedSidecarProcess(99305, {
    dataDir: simDir,
    platform: 'win32',
    expectedScripts: ['C:\\trusted\\src\\sidecar\\daemon.mjs'],
    processCwd: 'C:\\other-project',
    execFileSyncFn: () =>
      JSON.stringify({
        ParentProcessId: 100,
        CommandLine: `node.exe src\\sidecar\\daemon.mjs --data-dir "${simDir}"`,
        CreationDate: new Date().toISOString(),
      }),
  });
  assert.equal(winOtherRel.verified, false);
  assert.equal(winOtherRel.reason, 'not_sidecar_process');
});

test('Issue #308: MCP server allows local recovery actions (re-pair, start local Center, disconnect) in control_offline / PEER_REVOKED while blocking remote writes', async (t) => {
  // 1. Create Center A and Center B; pair 3 clients with Center A then revoke them to trigger PEER_REVOKED
  const centerA = await createCenterServer(t, {
    repos: [{ repo: 'org/shared-repo', scopeKey: 'github.com|default|org/shared-repo', enabled: true }],
    epoch: 2,
  });
  const centerB = await createCenterServer(t, {
    repos: [{ repo: 'org/shared-repo', scopeKey: 'github.com|default|org/shared-repo', enabled: true }],
    epoch: 1,
  });

  const createCodeForCenter = async (centerEnv, displayName) => {
    const prev = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    closeSharedDb();
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = centerEnv.centerDir;
    try {
      const reg = createInProcessControlRegistry(t, { dataDir: centerEnv.centerDir, hostId: 'codex' });
      centerEnv.db.setKv('control_runtime', {
        listening: true, url: centerEnv.srv.url, host: '127.0.0.1', port: centerEnv.srv.port, displayName, updatedAt: Date.now(),
      });
      return await reg.callAction('ui_control_pair_create', {});
    } finally {
      closeSharedDb();
      if (prev === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prev;
    }
  };

  const makeRevokedClientDir = async (prefix) => {
    const dir = makeTmpDir(t, prefix);
    saveConfig({
      version: 1, dispatchEnabled: false,
      repos: [{ repo: 'org/shared-repo', enabled: true }],
      subscriptions: [],
    }, path.join(dir, 'config.json'));
    const codeA = await createCodeForCenter(centerA, 'Center A');
    const reg = createInProcessControlRegistry(t, { dataDir: dir, hostId: 'codex' });
    const pairRes = await reg.callAction('ui_control_pair_accept', { pairingCode: codeA.body.pairingCode });
    assert.equal(pairRes.body?.ok, true);
    const id = loadOrCreateNodeIdentity(dir);
    centerA.db.revokePeerAndRotateSalt(id.nodeId);
    return dir;
  };

  // Flow 1: Re-pair from PEER_REVOKED (control_offline) to Center B via real stdio MCP
  const dirRepair = await makeRevokedClientDir('gtd-308-repair-');
  const mcpRepair = startMcpStdioClient(t, { dataDir: dirRepair, hostId: 'codex' });
  await mcpRepair.init();

  const offlineState = parseToolPayload(await mcpRepair.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
  assert.equal(offlineState.body?.connectionState, 'control_offline');
  assert.equal(offlineState.body?.offlineReason, 'PEER_REVOKED');

  // Business writes & unsafe toggle/config mutations MUST still fail closed with CONTROL_OFFLINE
  for (const [action, params] of [
    ['ui_save_subscription', {}],
    ['ui_bind_conversation', {}],
    ['ui_control_pair_create', {}],
    ['ui_control_peers_list', {}],
    ['ui_control_server_toggle', { enabled: false }],
    ['ui_save_config', { dispatchEnabled: true }],
  ]) {
    const blocked = parseToolPayload(await mcpRepair.rpc('tools/call', { name: 'ui_action', arguments: { action, params } }));
    assert.equal(blocked.body?.code, 'CONTROL_OFFLINE', `${action} must stay blocked in PEER_REVOKED`);
  }

  // Re-pair to Center B succeeds cleanly and transitions to online Center B
  const codeB = await createCodeForCenter(centerB, 'Center B');
  const rePairRes = parseToolPayload(await mcpRepair.rpc('tools/call', {
    name: 'ui_action',
    arguments: { action: 'ui_control_pair_accept', params: { pairingCode: codeB.body.pairingCode } },
  }, 15_000));
  assert.equal(rePairRes.body?.ok, true, 'ui_control_pair_accept must succeed in PEER_REVOKED');
  assert.equal(rePairRes.body?.centerNodeId, centerB.center.nodeId);

  const onlineBState = parseToolPayload(await mcpRepair.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
  assert.equal(onlineBState.body?.connectionState, 'online');
  assert.equal(onlineBState.body?.centerNodeId, centerB.center.nodeId);
  await mcpRepair.close();

  // Flow 2: Disconnect from PEER_REVOKED (control_offline) via ui_save_config({ controlClient })
  const dirDisconnect = await makeRevokedClientDir('gtd-308-disconnect-');
  const mcpDisc = startMcpStdioClient(t, { dataDir: dirDisconnect, hostId: 'codex' });
  await mcpDisc.init();
  const discOffline = parseToolPayload(await mcpDisc.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
  assert.equal(discOffline.body?.connectionState, 'control_offline');
  assert.equal(discOffline.body?.offlineReason, 'PEER_REVOKED');

  const discRes = parseToolPayload(await mcpDisc.rpc('tools/call', {
    name: 'ui_action',
    arguments: {
      action: 'ui_save_config',
      params: { controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '' } },
    },
  }));
  assert.notEqual(discRes.body?.state?.controlMode, 'thin-client');
  assert.notEqual(discRes.body?.state?.connectionState, 'control_offline');
  assert.equal(discRes.body?.state?.config?.controlClient?.manualUrl, '');
  assert.equal(loadConfig(path.join(dirDisconnect, 'config.json')).controlClient.manualUrl, '');
  await mcpDisc.close();

  // Flow 3: Switch to local Control Center from PEER_REVOKED (control_offline) via ui_control_server_toggle({ enabled: true })
  const dirLocal = await makeRevokedClientDir('gtd-308-local-');
  const mcpLocal = startMcpStdioClient(t, { dataDir: dirLocal, hostId: 'codex' });
  await mcpLocal.init();
  const localOffline = parseToolPayload(await mcpLocal.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
  assert.equal(localOffline.body?.connectionState, 'control_offline');
  assert.equal(localOffline.body?.offlineReason, 'PEER_REVOKED');

  const toggleRes = parseToolPayload(await mcpLocal.rpc('tools/call', {
    name: 'ui_action',
    arguments: { action: 'ui_control_server_toggle', params: { enabled: true, scope: 'local' } },
  }, 15_000));
  assert.equal(toggleRes.body?.ok, true, 'ui_control_server_toggle(enabled:true) must succeed in PEER_REVOKED');
  assert.equal(toggleRes.body?.wasThinClient, true);
  assert.equal(toggleRes.body?.clearedStaleControlClient, true);
  assert.notEqual(toggleRes.body?.state?.controlMode, 'thin-client');
  assert.equal(toggleRes.body?.state?.controlRuntime?.listening, true);
  assert.equal(loadConfig(path.join(dirLocal, 'config.json')).controlClient.manualUrl, '');
  await mcpLocal.close();
});

test('Issue #331 AC-1..AC-4: ui_control_pair_accept resumeAfterPair recovers from SCOPES_CHECK_FAILED & cancelled MISSING_REPOS_ON_CENTER without re-consuming voucher, and fails closed on PEER_REVOKED/NODE_NOT_PAIRED', async (t) => {
  const centerEnv = await createCenterServer(t, {
    repos: [{ repo: 'org/shared-repo', scopeKey: 'github.com|default|org/shared-repo', enabled: true }],
    epoch: 3,
  });

  const createCode = async () => {
    const prev = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    closeSharedDb();
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = centerEnv.centerDir;
    try {
      const reg = createInProcessControlRegistry(t, { dataDir: centerEnv.centerDir, hostId: 'codex' });
      centerEnv.db.setKv('control_runtime', {
        listening: true, url: centerEnv.srv.url, host: '127.0.0.1', port: centerEnv.srv.port, displayName: 'Center 331', updatedAt: Date.now(),
      });
      return await reg.callAction('ui_control_pair_create', {});
    } finally {
      closeSharedDb();
      if (prev === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prev;
    }
  };

  // AC-4: resumeAfterPair combined with pairingCode / token / voucherId must reject before touching identity
  const rejectDir = makeTmpDir(t, 'gtd-331-reject-');
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(rejectDir, 'config.json'));
  const voucherReject = await createCode();
  const { callAction: rejectCall } = createInProcessControlRegistry(t, { dataDir: rejectDir, hostId: 'codex' });
  for (const badParams of [
    { resumeAfterPair: true, pairingCode: voucherReject.body.pairingCode },
    { resumeAfterPair: true, url: centerEnv.srv.url, pubKeyFp: centerEnv.center.pubKeyFp, token: voucherReject.body.pairingToken },
    { resumeAfterPair: true, url: centerEnv.srv.url, pubKeyFp: centerEnv.center.pubKeyFp, voucherId: voucherReject.body.voucherId },
  ]) {
    await assert.rejects(
      () => rejectCall('ui_control_pair_accept', badParams),
      (err) => {
        const msg = String(err?.message || '');
        assert.match(msg, /resumeAfterPair cannot be combined/);
        assert.equal(msg.includes(voucherReject.body.pairingToken), false);
        assert.equal(msg.includes(voucherReject.body.pairingCode), false);
        return true;
      }
    );
  }
  assert.equal(fs.existsSync(path.join(rejectDir, 'identity', 'node.key')), false);

  // AC-3 (unpaired without local identity): returns NODE_NOT_PAIRED with pairingAccepted: false
  const noIdentityRes = await rejectCall('ui_control_pair_accept', {
    url: centerEnv.srv.url, pubKeyFp: centerEnv.center.pubKeyFp, controlEpoch: 3, resumeAfterPair: true,
  });
  assert.equal(noIdentityRes.body?.ok, false);
  assert.equal(noIdentityRes.body?.code, 'NODE_NOT_PAIRED');
  assert.equal(noIdentityRes.body?.pairingAccepted, false);
  assert.equal(fs.existsSync(path.join(rejectDir, 'identity', 'node.key')), false);

  // AC-1: pair/accept succeeds + scopes/check fails -> resumeAfterPair retries & succeeds without Center revoke
  const client1Dir = makeTmpDir(t, 'gtd-331-scopes-fail-');
  saveConfig({ version: 1, dispatchEnabled: false, repos: [{ repo: 'org/shared-repo', enabled: true }], subscriptions: [] }, path.join(client1Dir, 'config.json'));
  const code1 = await createCode();
  const { callAction: call1 } = createInProcessControlRegistry(t, { dataDir: client1Dir, hostId: 'codex' });

  const centerCfgPath = path.join(centerEnv.centerDir, 'config.json');
  const origCenterCfg = fs.readFileSync(centerCfgPath, 'utf8');
  fs.writeFileSync(centerCfgPath, '{broken-json', 'utf8');
  let fail1;
  try {
    fail1 = await call1('ui_control_pair_accept', { pairingCode: code1.body.pairingCode, displayName: 'Client 1' });
  } finally {
    fs.writeFileSync(centerCfgPath, origCenterCfg, 'utf8');
  }
  assert.equal(fail1.body?.ok, false);
  assert.equal(fail1.body?.pairingAccepted, true);
  assert.equal(fail1.body?.url, centerEnv.srv.url);
  assert.equal(fail1.body?.pubKeyFp, centerEnv.center.pubKeyFp);
  assert.equal(fail1.body?.controlEpoch, 3);
  assert.equal(loadConfig(path.join(client1Dir, 'config.json')).controlClient.manualUrl, '');
  assert.equal(JSON.stringify(fail1.body).includes(code1.body.pairingToken), false);
  assert.equal(JSON.stringify(fail1.body).includes(code1.body.pairingCode), false);

  // Transient error during resumeAfterPair still keeps pairingAccepted: true
  fs.writeFileSync(centerCfgPath, '{still-broken', 'utf8');
  let retryTransientFail;
  try {
    retryTransientFail = await call1('ui_control_pair_accept', {
      url: fail1.body.url, pubKeyFp: fail1.body.pubKeyFp, controlEpoch: fail1.body.controlEpoch, resumeAfterPair: true,
    });
  } finally {
    fs.writeFileSync(centerCfgPath, origCenterCfg, 'utf8');
  }
  assert.equal(retryTransientFail.body?.ok, false);
  assert.equal(retryTransientFail.body?.pairingAccepted, true);

  // Once Center recovers, resumeAfterPair completes switch without needing Center revoke
  const resumeOk = await call1('ui_control_pair_accept', {
    url: fail1.body.url, pubKeyFp: fail1.body.pubKeyFp, controlEpoch: fail1.body.controlEpoch, resumeAfterPair: true,
  });
  assert.equal(resumeOk.body?.ok, true);
  assert.equal(resumeOk.body?.confirmedMissingRepos, false);
  assert.equal(resumeOk.body?.state?.controlMode, 'thin-client');
  assert.equal(loadConfig(path.join(client1Dir, 'config.json')).controlClient.manualUrl, centerEnv.srv.url);
  assert.equal(JSON.stringify(resumeOk.body).includes(code1.body.pairingToken), false);

  // AC-2: MISSING_REPOS_ON_CENTER -> resumeAfterPair does NOT skip confirmation; succeeds once Center adds repo
  const client2Dir = makeTmpDir(t, 'gtd-331-missing-resume-');
  saveConfig({
    version: 1, dispatchEnabled: false,
    repos: [
      { repo: 'org/shared-repo', enabled: true },
      { repo: 'org/added-later', enabled: true },
    ],
    subscriptions: [],
  }, path.join(client2Dir, 'config.json'));
  const code2 = await createCode();
  const { callAction: call2 } = createInProcessControlRegistry(t, { dataDir: client2Dir, hostId: 'codex' });
  const stepMissing = await call2('ui_control_pair_accept', { pairingCode: code2.body.pairingCode, displayName: 'Client 2' });
  assert.equal(stepMissing.body?.ok, false);
  assert.equal(stepMissing.body?.code, 'MISSING_REPOS_ON_CENTER');
  assert.equal(stepMissing.body?.pairingAccepted, true);

  // Still missing on Center -> resumeAfterPair MUST still return MISSING_REPOS_ON_CENTER (never skip)
  const resumeStillMissing = await call2('ui_control_pair_accept', {
    url: stepMissing.body.url, pubKeyFp: stepMissing.body.pubKeyFp, controlEpoch: stepMissing.body.controlEpoch, resumeAfterPair: true,
  });
  assert.equal(resumeStillMissing.body?.ok, false);
  assert.equal(resumeStillMissing.body?.code, 'MISSING_REPOS_ON_CENTER');
  assert.equal(resumeStillMissing.body?.pairingAccepted, true);
  assert.equal(loadConfig(path.join(client2Dir, 'config.json')).controlClient.manualUrl, '');

  // Add missing repo on Center -> resumeAfterPair completes without confirmMissingRepos
  saveConfig({
    version: 1,
    repos: [
      { repo: 'org/shared-repo', scopeKey: 'github.com|default|org/shared-repo', enabled: true },
      { repo: 'org/added-later', scopeKey: 'github.com|default|org/added-later', enabled: true },
    ],
    subscriptions: [],
  }, centerCfgPath);
  const resumeAdded = await call2('ui_control_pair_accept', {
    url: stepMissing.body.url, pubKeyFp: stepMissing.body.pubKeyFp, controlEpoch: stepMissing.body.controlEpoch, resumeAfterPair: true,
  });
  assert.equal(resumeAdded.body?.ok, true);
  assert.equal(resumeAdded.body?.confirmedMissingRepos, false);
  assert.equal(loadConfig(path.join(client2Dir, 'config.json')).controlClient.manualUrl, centerEnv.srv.url);

  // AC-3: Revoked peer calling resumeAfterPair fails closed with PEER_REVOKED & pairingAccepted: false
  const id2 = loadOrCreateNodeIdentity(client2Dir);
  centerEnv.db.revokePeerAndRotateSalt(id2.nodeId);
  saveConfig({
    version: 1, dispatchEnabled: false,
    repos: [{ repo: 'org/shared-repo', enabled: true }],
    controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '' },
    subscriptions: [],
  }, path.join(client2Dir, 'config.json'));
  const revokedResume = await call2('ui_control_pair_accept', {
    url: stepMissing.body.url, pubKeyFp: stepMissing.body.pubKeyFp, controlEpoch: stepMissing.body.controlEpoch, resumeAfterPair: true,
  });
  assert.equal(revokedResume.body?.ok, false);
  assert.equal(revokedResume.body?.code, 'PEER_REVOKED');
  assert.equal(revokedResume.body?.pairingAccepted, false);
  assert.equal(loadConfig(path.join(client2Dir, 'config.json')).controlClient.manualUrl, '');

  // AC-3: Peer never registered in trusted_peers (Center DB deleted/untrusted) -> NODE_NOT_PAIRED & pairingAccepted: false
  const untrustedDir = makeTmpDir(t, 'gtd-331-untrusted-');
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(untrustedDir, 'config.json'));
  loadOrCreateNodeIdentity(untrustedDir);
  const { callAction: untrustedCall } = createInProcessControlRegistry(t, { dataDir: untrustedDir, hostId: 'codex' });
  const untrustedResume = await untrustedCall('ui_control_pair_accept', {
    url: centerEnv.srv.url, pubKeyFp: centerEnv.center.pubKeyFp, controlEpoch: 3, resumeAfterPair: true,
  });
  assert.equal(untrustedResume.body?.ok, false);
  assert.equal(untrustedResume.body?.code, 'NODE_NOT_PAIRED');
  assert.equal(untrustedResume.body?.pairingAccepted, false);
  assert.equal(loadConfig(path.join(untrustedDir, 'config.json')).controlClient.manualUrl, '');
});

test('Issue #332 AC-3: ui_control_peers_revoke returns sanitized affectedBoundCount & affectedRoles (zero conversationId) without auto-unbinding', async (t) => {
  const dataDir = makeTmpDir(t, 'gtd-332-ctrl-revoke-');
  const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
  onCleanup(t, () => db.close());

  const localId = loadOrCreateNodeIdentity(dataDir);
  const peerA = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-332-peera-'));
  const peerB = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-332-peerb-'));
  const cluster = db.initOrGetClusterState({ clusterId: 'cluster-332-ctrl', centerNodeId: localId.nodeId });
  const now = Date.now();
  for (const [peer, name] of [[peerA, 'Peer A'], [peerB, 'Peer B']]) {
    db.conn.prepare(
      `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, 'lan', ?, NULL)`
    ).run(peer.nodeId, peer.pubKeyPem, peer.pubKeyFp, name, cluster.clusterId, now);
  }

  const secretConv1 = '11111111-1111-4111-8111-111111111111';
  const secretConv2 = '22222222-2222-4222-8222-222222222222';
  const secretConv3 = '33333333-3333-4333-8333-333333333333';
  const cfgPath = path.join(dataDir, 'config.json');
  saveConfig({
    version: 1,
    dispatchEnabled: true,
    repos: [
      { id: 'repo:alpha', scopeKey: 'github.com|default|acme/alpha', repo: 'acme/alpha', enabled: true },
      { id: 'repo:beta', scopeKey: 'github.com|default|acme/beta', repo: 'acme/beta', enabled: true },
    ],
    subscriptions: [
      {
        id: 'sub:alpha:judge',
        name: 'Judge',
        repo: 'acme/alpha',
        scopeKey: 'github.com|default|acme/alpha',
        unit: 'Judge',
        role: 'judge',
        routeMode: 'per-role',
        conversationId: secretConv1,
        nodeId: peerA.nodeId,
        hostId: 'codex',
        enabled: true,
      },
      {
        id: 'sub:alpha:eph',
        name: 'Planner',
        repo: 'acme/alpha',
        scopeKey: 'github.com|default|acme/alpha',
        unit: 'Planner',
        role: 'planner',
        routeMode: 'ephemeral',
        conversationId: '',
        nodeId: peerA.nodeId,
        hostId: 'codex',
        enabled: true,
      },
      {
        id: 'sub:beta:worker',
        name: 'Worker Pool',
        repo: 'acme/beta',
        scopeKey: 'github.com|default|acme/beta',
        unit: 'Worker',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        poolMembers: [
          {
            memberId: 'w-a',
            unit: 'Worker-A',
            windowMode: 'bound',
            conversationId: secretConv2,
            nodeId: peerA.nodeId,
            hostId: 'codex',
            enabled: true,
            maxConcurrent: 1,
          },
          {
            memberId: 'w-b',
            unit: 'Worker-B',
            windowMode: 'bound',
            conversationId: secretConv3,
            nodeId: peerB.nodeId,
            hostId: 'codex',
            enabled: true,
            maxConcurrent: 1,
          },
        ],
      },
    ],
  }, cfgPath);

  const { callAction } = createInProcessControlRegistry(t, { dataDir, hostId: 'codex' });
  const revRes = await callAction('ui_control_peers_revoke', { nodeId: peerA.nodeId });
  assert.equal(revRes.body?.ok, true);
  assert.equal(revRes.body?.status, 'revoked');
  assert.equal(revRes.body?.affectedBoundCount, 2);
  assert.deepEqual(revRes.body?.affectedRoles, [
    { repo: 'acme/alpha', unit: 'Judge', role: 'judge' },
    { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a' },
  ]);
  for (const item of revRes.body.affectedRoles) {
    assert.equal('conversationId' in item, false, 'affectedRoles must never include conversationId');
  }
  const rolesJson = JSON.stringify(revRes.body.affectedRoles);
  assert.equal(rolesJson.includes(secretConv1), false);
  assert.equal(rolesJson.includes(secretConv2), false);

  // Anti-goal: revoking peerA must NOT auto-unbind roles in config.json
  const cfgAfter = loadConfig(cfgPath);
  assert.equal(cfgAfter.subscriptions.find((s) => s.id === 'sub:alpha:judge').conversationId, secretConv1);
  assert.equal(
    cfgAfter.subscriptions.find((s) => s.id === 'sub:beta:worker').poolMembers.find((m) => m.memberId === 'w-a').conversationId,
    secretConv2
  );
});
