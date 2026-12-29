import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startControlDaemon } from '../src/control/daemon.mjs';
import { pinnedHttpsRequest } from '../src/control/tls-pin.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { createSelfSignedTlsCert, loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import {
  createPairingVoucher,
  redeemPairingVoucher,
  signPairingProof,
} from '../src/shared/cluster/pairing.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { getClusterState } from '../src/shared/db/cluster-state.mjs';
import { createControlHost } from '../src/sidecar/control-host.mjs';
import { createSidecarRunner } from '../src/sidecar/daemon.mjs';

const CLUSTER_ID = 'cluster-2b-daemon';
const SCOPE_A = 'github.com|acct-a|acme/app';

function makeTmpDir(t, prefix = 'gtd-ef-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pairNode(db, clusterId, center, peer, displayName = 'Peer') {
  const voucher = createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
    ttlMs: 60_000,
  });
  const tsMs = Date.now();
  const nonce = `pair-${peer.nodeId.slice(5)}-${tsMs}-${Math.random().toString(36).slice(2, 6)}`;
  const sig = signPairingProof({
    voucherId: voucher.voucherId,
    centerNodeId: center.nodeId,
    nodeId: peer.nodeId,
    pubKeyFp: peer.pubKeyFp,
    tsMs,
    nonce,
    privKeyPem: peer.privKeyPem,
  });
  return redeemPairingVoucher(db.conn, {
    voucherId: voucher.voucherId,
    pairingToken: voucher.pairingToken,
    nodeId: peer.nodeId,
    pubKeyPem: peer.pubKeyPem,
    displayName,
    locality: 'local',
    tsMs,
    nonce,
    signature: sig,
  });
}

function makeControlConfigWithSlack(cfgPath, { enabled = true, port = 0 } = {}) {
  return {
    version: 3,
    dispatchEnabled: true,
    pollIntervalSec: 10,
    channelPollIntervalSec: 3,
    controlServer: { enabled, host: '127.0.0.1', port, displayName: 'NodeA' },
    controlClient: { discoveryMode: 'lan', scopeMappings: [] },
    githubAccounts: [{ id: 'acct-a', host: 'github.com', label: 'A' }],
    channelAccounts: [
      { id: 'slack-a', provider: 'slack', transportMode: 'socket', accountId: 'U1', teamId: 'T1' },
    ],
    repos: [
      {
        id: `repo:${SCOPE_A}`,
        scopeKey: SCOPE_A,
        gitHost: 'github.com',
        accountId: 'acct-a',
        repo: 'acme/app',
        alias: 'app',
        localPath: path.dirname(cfgPath),
        enabled: true,
      },
    ],
    subscriptions: [
      {
        id: 'sub:app:control',
        scopeKey: SCOPE_A,
        repo: 'acme/app',
        unit: 'Control',
        role: 'control',
        enabled: true,
        humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-a', channelId: 'C1' },
      },
    ],
  };
}

async function startHealthStub(identity, healthPayload) {
  const tlsCert = createSelfSignedTlsCert({
    privKeyPem: identity.privKeyPem,
    pubKeyPem: identity.pubKeyPem,
    nodeId: identity.nodeId,
    extraIps: ['127.0.0.1'],
  });
  const server = https.createServer(
    { key: identity.privKeyPem, cert: tlsCert.certPem, minVersion: 'TLSv1.2' },
    (req, res) => {
      if (req.url === '/v1/health') {
        const body = JSON.stringify(healthPayload);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    }
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

async function reserveUnusedPort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function waitFor(predicate, timeoutMs = 2000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await predicate());
}

test('control-host onBeacon: ignores spoofed UDP beacons, probes pinned HTTPS for paired higher epoch, detects copied full dir split-brain, avoids restart false positive, ignores delayed stale beacon', async (t) => {
  const dirA = makeTmpDir(t, 'gtd-ef-host-a-');
  const dirB = makeTmpDir(t, 'gtd-ef-host-b-');
  const cfgPath = path.join(dirA, 'config.json');
  const cfg = makeControlConfigWithSlack(cfgPath);
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

  const nodeA = loadOrCreateNodeIdentity(dirA);
  const nodeB = loadOrCreateNodeIdentity(dirB);
  const db = new DispatchDb(path.join(dirA, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: nodeA.nodeId });
  db.conn.prepare('UPDATE cluster_state SET control_epoch = 5, max_known_epoch = 5 WHERE id = 1').run();
  pairNode(db, CLUSTER_ID, nodeA, nodeB, 'Node B');

  let capturedDiscoveryOpts = null;
  const host = createControlHost({
    getDbFn: () => db,
    getDataDirFn: () => dirA,
    loadConfigFn: () => cfg,
    configPath: cfgPath,
    mode: 'host-managed',
    createDiscoveryFn: (opts) => {
      capturedDiscoveryOpts = opts;
      return {
        start: async () => ({ port: 49888 }),
        stop: async () => {},
        announceNow: async () => true,
        getPeers: () => [],
        getDiagnostics: () => [],
      };
    },
  });
  t.after(() => host.stop());

  const started = await host.start();
  assert.equal(started.started, true);
  assert.equal(typeof capturedDiscoveryOpts?.onBeacon, 'function', 'control-host must wire onBeacon to epoch-fence');

  // 1. Negative: spoofed/unknown pubKeyFp beacon claiming epoch=999999 must NOT fence or raise max_known_epoch.
  await capturedDiscoveryOpts.onBeacon({
    proto: 1,
    nodeId: 'node:deadbeefdeadbeef',
    pubKeyFp: 'f'.repeat(64),
    centerNodeId: 'node:deadbeefdeadbeef',
    controlEpoch: 999999,
    instanceBootId: 'boot-spoof',
    httpsPort: 49999,
    address: '127.0.0.1',
  });
  await new Promise((r) => setTimeout(r, 80));
  const afterSpoof = getClusterState(db.conn);
  assert.equal(afterSpoof.clusterRole, 'center');
  assert.equal(afterSpoof.controlEpoch, 5);
  assert.equal(afterSpoof.maxKnownEpoch, 5);
  assert.equal(afterSpoof.fencedReason, '');

  // 2. Boundary: clean restart stale self UDP packet (same nodeId + same pubKeyFp, different bootId, NO live responder).
  const deadPort = await reserveUnusedPort();
  await capturedDiscoveryOpts.onBeacon({
    proto: 1,
    nodeId: nodeA.nodeId,
    pubKeyFp: nodeA.pubKeyFp,
    centerNodeId: nodeA.nodeId,
    controlEpoch: 5,
    instanceBootId: 'boot-dead-previous-run',
    httpsPort: deadPort,
    address: '127.0.0.1',
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(getClusterState(db.conn).clusterRole, 'center', 'dead stale self UDP packet must not false-positive split-brain');

  // 3. Positive: full directory copy (same nodeId + same pubKeyFp + different LIVE instanceBootId) -> SPLIT_BRAIN_CONFLICT.
  const cloneBootId = crypto.randomUUID();
  const cloneStub = await startHealthStub(nodeA, {
    ok: true,
    proto: 1,
    status: 'ok',
    instanceBootId: cloneBootId,
    centerNodeId: nodeA.nodeId,
    controlEpoch: 5,
    clusterRole: 'center',
    fencedReason: '',
  });
  t.after(() => cloneStub.close());
  await capturedDiscoveryOpts.onBeacon({
    proto: 1,
    nodeId: nodeA.nodeId,
    pubKeyFp: nodeA.pubKeyFp,
    centerNodeId: nodeA.nodeId,
    controlEpoch: 5,
    instanceBootId: cloneBootId,
    httpsPort: cloneStub.port,
    address: '127.0.0.1',
  });
  const splitDetected = await waitFor(() => getClusterState(db.conn).clusterRole === 'split_brain_conflict');
  assert.equal(splitDetected, true, 'live duplicate identity with different instanceBootId must trigger split_brain_conflict');
  assert.equal(getClusterState(db.conn).fencedReason, 'SPLIT_BRAIN_CONFLICT');
  const splitConflictJson = db.conn.prepare('SELECT conflict_json FROM cluster_state WHERE id = 1').get().conflict_json;
  assert.equal(splitConflictJson.includes('PRIVATE KEY'), false);
  assert.equal(splitConflictJson.includes('/Users/'), false);

  // 4. Positive: paired peer B beacon claiming epoch=6, confirmed via pinned HTTPS /v1/health -> HIGHER_EPOCH.
  db.conn
    .prepare("UPDATE cluster_state SET cluster_role = 'center', fenced_reason = '', conflict_json = '{}', fenced_at = NULL, control_epoch = 5, max_known_epoch = 5 WHERE id = 1")
    .run();
  const stubB = await startHealthStub(nodeB, {
    ok: true,
    proto: 1,
    status: 'ok',
    instanceBootId: 'boot-b-live',
    centerNodeId: nodeB.nodeId,
    controlEpoch: 6,
    clusterRole: 'center',
    fencedReason: '',
  });
  t.after(() => stubB.close());
  await capturedDiscoveryOpts.onBeacon({
    proto: 1,
    nodeId: nodeB.nodeId,
    pubKeyFp: nodeB.pubKeyFp,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 6,
    instanceBootId: 'boot-b-live',
    httpsPort: stubB.port,
    address: '127.0.0.1',
  });
  const fencedByB = await waitFor(() => getClusterState(db.conn).clusterRole === 'fenced_standby');
  assert.equal(fencedByB, true, 'verified paired peer higher epoch must fence node A');
  assert.equal(getClusterState(db.conn).fencedReason, 'HIGHER_EPOCH');
  assert.equal(getClusterState(db.conn).maxKnownEpoch, 6);

  // 5. Boundary: after control claim raises A to epoch=7, delayed beacon claiming epoch=5 must be ignored.
  db.conn
    .prepare("UPDATE cluster_state SET cluster_role = 'center', fenced_reason = '', conflict_json = '{}', fenced_at = NULL, control_epoch = 7, max_known_epoch = 7 WHERE id = 1")
    .run();
  await capturedDiscoveryOpts.onBeacon({
    proto: 1,
    nodeId: nodeB.nodeId,
    pubKeyFp: nodeB.pubKeyFp,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 5,
    instanceBootId: 'boot-b-delayed',
    httpsPort: stubB.port,
    address: '127.0.0.1',
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(getClusterState(db.conn).clusterRole, 'center');
  assert.equal(getClusterState(db.conn).controlEpoch, 7);
  assert.equal(getClusterState(db.conn).maxKnownEpoch, 7);
});

test('sidecar/daemon.mjs: fences all ticks/timers/sleep-wake/config-watch/onNeedCatchUp/busy-drain, stops socket manager, and auto-recovers after control claim', async (t) => {
  const dir = makeTmpDir(t, 'gtd-ef-sidecar-');
  const cfgPath = path.join(dir, 'config.json');
  const cfg = makeControlConfigWithSlack(cfgPath);
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

  const nodeA = loadOrCreateNodeIdentity(dir);
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: nodeA.nodeId });

  let fakeNow = 1_750_000_000_000;
  let githubTickCount = 0;
  let channelTickCount = 0;
  let drainCount = 0;
  let socketStopCount = 0;
  let socketReconnectCount = 0;
  let socketReconcileCount = 0;
  let releaseMidTick = null;
  let onNeedCatchUpRef = null;
  let onRebindSettledRef = null;

  const fakeControlHost = {
    setOnRebindSettled: (fn) => { onRebindSettledRef = fn; },
    syncWithConfig: async () => ({ started: false }),
    publishEvent: () => {},
  };

  const fakeSocketMgr = {
    stop: () => { socketStopCount += 1; },
    forceReconnectAll: () => { socketReconnectCount += 1; },
    reconcile: () => { socketReconcileCount += 1; },
    needsCatchUp: () => false,
    isSubscriptionSocketActive: () => false,
  };

  const runner = createSidecarRunner({
    loadConfigFn: () => cfg,
    getDbFn: () => db,
    closeDbFn: () => {},
    configPath: cfgPath,
    configWatchIntervalMs: 60,
    sleepWatchIntervalMs: 0,
    sleepDriftThresholdMs: 1_000,
    unrefTimers: true,
    nowFn: () => fakeNow,
    controlHost: fakeControlHost,
    runTickFn: async () => {
      githubTickCount += 1;
      if (githubTickCount === 1 && releaseMidTick) {
        await new Promise((resolve) => {
          releaseMidTick = resolve;
        });
      }
    },
    pollChannelsFn: async () => {
      channelTickCount += 1;
      return [];
    },
    drainChannelsFn: async () => {
      drainCount += 1;
    },
    socketManagerFactory: (opts) => {
      onNeedCatchUpRef = opts.onNeedCatchUp;
      return fakeSocketMgr;
    },
    dispatchCoordinator: {
      activeCount: () => 0,
      waitForIdle: async () => {},
      releaseAll: () => {},
      activeItemIds: () => [],
    },
  });
  t.after(async () => {
    const fn = releaseMidTick;
    releaseMidTick = null;
    if (typeof fn === 'function') fn();
    await runner.stop();
  });

  releaseMidTick = () => {};
  runner.start();
  const startedBoth = await waitFor(() => githubTickCount >= 1 && channelTickCount >= 1);
  assert.equal(startedBoth, true, 'both github and channel ticks must start before fencing');

  // Fence mid-flight during githubTick #1 -> finally must NOT reschedule timers.
  db.conn
    .prepare("UPDATE cluster_state SET cluster_role = 'fenced_standby', fenced_reason = 'HIGHER_EPOCH', max_known_epoch = 2, fenced_at = ? WHERE id = 1")
    .run(fakeNow);
  const doneMid = releaseMidTick;
  releaseMidTick = null;
  doneMid();

  const stoppedObserved = await waitFor(() => socketStopCount >= 1, 1000, 20);
  assert.equal(stoppedObserved, true, 'entering fenced_standby must call activeSocketManager.stop()');

  await new Promise((r) => setTimeout(r, 120));
  const ghAfterFence = githubTickCount;
  const chAfterFence = channelTickCount;
  const drainAfterFence = drainCount;
  const reconcileAfterFence = socketReconcileCount;
  assert.equal(runner.isChannelLoopActive(), false, 'channel loop must not remain scheduled while fenced');

  // Exercise every wakeup / bypass path while fenced.
  fakeNow += 60_000;
  runner.checkSleepDriftNow();
  assert.equal(socketReconnectCount, 0, 'checkSleepDrift must NOT call forceReconnectAll while fenced');

  runner.reconcileNow(cfg);
  await runner.triggerChannelPollNow();
  onNeedCatchUpRef?.();
  onRebindSettledRef?.({ role: 'control' });
  // Touch config file mtime so checkConfigChange fires on watch interval.
  const futureDate = new Date(Date.now() + 5000);
  fs.utimesSync(cfgPath, futureDate, futureDate);
  await new Promise((r) => setTimeout(r, 180));

  assert.equal(githubTickCount, ghAfterFence, 'github tick must not resume while fenced');
  assert.equal(channelTickCount, chAfterFence, 'channel tick must not resume while fenced');
  assert.equal(drainCount, drainAfterFence, 'busy-release drain must not run while fenced');
  assert.equal(socketReconcileCount, reconcileAfterFence, 'reconcileChannelServices must not restart sockets while fenced');

  // Simulate external CLI `dispatch control claim` bumping epoch & restoring center role.
  db.conn
    .prepare("UPDATE cluster_state SET control_epoch = 3, max_known_epoch = 3, cluster_role = 'center', fenced_reason = '', conflict_json = '{}', fenced_at = NULL WHERE id = 1")
    .run();

  const recovered = await waitFor(() => channelTickCount > chAfterFence && githubTickCount > ghAfterFence, 2000, 30);
  assert.equal(recovered, true, 'running sidecar must auto-recover polling after control claim without manual kill');
});

test('standalone-control daemon (src/control/daemon.mjs): enforces epoch-fence on signed higher epoch and auto-recovers after claim', async (t) => {
  const dir = makeTmpDir(t, 'gtd-ef-standalone-');
  const dirPeer = makeTmpDir(t, 'gtd-ef-standalone-p-');
  const dirB = makeTmpDir(t, 'gtd-ef-standalone-b-');
  const cfgPath = path.join(dir, 'config.json');
  const cfg = makeControlConfigWithSlack(cfgPath, { enabled: true, port: 0 });
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

  const nodeA = loadOrCreateNodeIdentity(dir);
  const peer = loadOrCreateNodeIdentity(dirPeer);
  const nodeB = loadOrCreateNodeIdentity(dirB);
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: nodeA.nodeId });
  pairNode(db, CLUSTER_ID, nodeA, peer, 'Standalone Peer');

  let ghCount = 0;
  let chCount = 0;
  let stopSocketCount = 0;

  const daemon = await startControlDaemon({
    dataDir: dir,
    configPath: cfgPath,
    getDbFn: () => db,
    closeDbFn: () => {},
    loadConfigFn: () => cfg,
    host: '127.0.0.1',
    port: 0,
    unrefTimers: true,
    createRunnerFn: (opts) =>
      createSidecarRunner({
        ...opts,
        configWatchIntervalMs: 60,
        sleepWatchIntervalMs: 0,
        runTickFn: async () => { ghCount += 1; },
        pollChannelsFn: async () => { chCount += 1; return []; },
        socketManagerFactory: () => ({
          stop: () => { stopSocketCount += 1; },
          forceReconnectAll: () => {},
          reconcile: () => {},
          needsCatchUp: () => false,
          isSubscriptionSocketActive: () => false,
        }),
      }),
  });
  t.after(() => daemon.stop());
  assert.equal(daemon.started, true);

  const standaloneStarted = await waitFor(() => ghCount >= 1 && chCount >= 1);
  assert.equal(standaloneStarted, true, 'standalone-control ticks must start before fencing');

  // Trigger fence over standalone daemon's real HTTPS server with a signed epoch=2 request.
  const rawBody = Buffer.alloc(0);
  const env = signEnvelope({
    method: 'GET',
    path: '/v1/state',
    rawBody,
    senderNodeId: peer.nodeId,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 2,
    privKeyPem: peer.privKeyPem,
  });
  const res = await pinnedHttpsRequest({
    url: daemon.runtime.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
    envelope: env,
  });
  assert.ok(res.status === 403 || res.status === 409);

  const fenced = await waitFor(() => stopSocketCount >= 1 && getClusterState(db.conn).clusterRole === 'fenced_standby', 1000, 20);
  assert.equal(fenced, true, 'standalone-control must enforce epoch-fence and stop socket manager');

  const healthFenced = await pinnedHttpsRequest({
    url: daemon.runtime.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    method: 'GET',
    path: '/v1/health',
  });
  assert.equal(healthFenced.body.clusterRole, 'fenced_standby');
  assert.equal(healthFenced.body.fencedReason, 'HIGHER_EPOCH');

  const ghAtFence = ghCount;
  const chAtFence = chCount;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(ghCount, ghAtFence);
  assert.equal(chCount, chAtFence);

  // Recover via DB claim update simulating `dispatch control claim`.
  db.conn
    .prepare("UPDATE cluster_state SET control_epoch = 3, max_known_epoch = 3, cluster_role = 'center', fenced_reason = '', conflict_json = '{}', fenced_at = NULL WHERE id = 1")
    .run();
  const recovered = await waitFor(() => chCount > chAtFence && ghCount > ghAtFence, 2000, 30);
  assert.equal(recovered, true, 'standalone-control must auto-recover after control claim');
});

test('Regression: handleBeacon short-circuits repeated epoch=6 beacons when already fenced (including split_brain_conflict) while epoch=7 still probes and raises maxKnownEpoch', async (t) => {
  const dirA = makeTmpDir(t, 'gtd-ef-dedup-a-');
  const dirB = makeTmpDir(t, 'gtd-ef-dedup-b-');
  const nodeA = loadOrCreateNodeIdentity(dirA);
  const nodeB = loadOrCreateNodeIdentity(dirB);
  const db = new DispatchDb(path.join(dirA, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: nodeA.nodeId });
  db.conn.prepare('UPDATE cluster_state SET control_epoch = 5, max_known_epoch = 5 WHERE id = 1').run();
  pairNode(db, CLUSTER_ID, nodeA, nodeB, 'Node B');

  const { createEpochFence } = await import('../src/sidecar/epoch-fence.mjs');

  let probeCount = 0;
  let fenceNotifyCount = 0;
  let fakeNow = 5000;
  let remoteHealthEpoch = 6;
  let remoteHealthCenter = nodeB.nodeId;
  let remoteHealthBoot = 'boot-b';

  const fence = createEpochFence({
    getDbFn: () => db,
    getIdentityFn: () => nodeA,
    instanceBootId: 'boot-a',
    nowFn: () => {
      fakeNow += 1000;
      return fakeNow;
    },
    onFenceChanged: () => {
      fenceNotifyCount += 1;
    },
    pinnedRequestFn: async () => {
      probeCount += 1;
      return {
        status: 200,
        body: {
          ok: true,
          proto: 1,
          status: 'ok',
          instanceBootId: remoteHealthBoot,
          centerNodeId: remoteHealthCenter,
          controlEpoch: remoteHealthEpoch,
          clusterRole: 'center',
          fencedReason: '',
        },
      };
    },
  });

  const beaconB = {
    proto: 1,
    nodeId: nodeB.nodeId,
    pubKeyFp: nodeB.pubKeyFp,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 6,
    instanceBootId: 'boot-b',
    httpsPort: 49100,
    address: '127.0.0.1',
  };

  // First epoch=6 beacon probes once and fences.
  const firstRes = await fence.handleBeacon(beaconB);
  assert.equal(firstRes.action, 'HIGHER_EPOCH');
  assert.equal(probeCount, 1);
  assert.equal(fenceNotifyCount, 1);
  const fencedAt1 = getClusterState(db.conn).fencedAt;

  // Repeated epoch=6 beacon must short-circuit without probing, rewriting fencedAt, or firing onFenceChanged.
  const secondRes = await fence.handleBeacon(beaconB);
  assert.equal(secondRes.action, 'already_fenced');
  assert.equal(probeCount, 1);
  assert.equal(fenceNotifyCount, 1);
  assert.equal(getClusterState(db.conn).fencedAt, fencedAt1);

  // Even if state is split_brain_conflict (maxKnownEpoch=6), epoch=6 beacon must short-circuit and preserve clone diagnostics.
  db.recordSplitBrainConflict({
    reason: 'SPLIT_BRAIN_CONFLICT',
    maxKnownEpoch: 6,
    conflict: { remoteNodeId: nodeA.nodeId, remoteBootId: 'boot-clone', source: 'lan_beacon_probe' },
    nowMs: 9000,
  });
  const cloneSelfBeacon = {
    proto: 1,
    nodeId: nodeA.nodeId,
    pubKeyFp: nodeA.pubKeyFp,
    centerNodeId: nodeA.nodeId,
    controlEpoch: 6,
    instanceBootId: 'boot-clone',
    httpsPort: 49101,
    address: '127.0.0.1',
  };
  const repeatCloneRes = await fence.handleBeacon(cloneSelfBeacon);
  assert.equal(repeatCloneRes.action, 'already_fenced');
  assert.equal(probeCount, 1);

  const thirdRes = await fence.handleBeacon(beaconB);
  assert.equal(thirdRes.action, 'already_fenced');
  assert.equal(probeCount, 1);
  assert.equal(fenceNotifyCount, 1);
  assert.equal(getClusterState(db.conn).fencedReason, 'SPLIT_BRAIN_CONFLICT');
  assert.equal(JSON.parse(getClusterState(db.conn).conflictJson).remoteBootId, 'boot-clone');

  // Higher epoch=7 beacon must still probe and monotonically raise maxKnownEpoch to 7 while preserving split_brain_conflict.
  remoteHealthEpoch = 7;
  const fourthRes = await fence.handleBeacon({ ...beaconB, controlEpoch: 7 });
  assert.equal(probeCount, 2);
  assert.equal(fenceNotifyCount, 2);
  assert.equal(fourthRes.state.maxKnownEpoch, 7);
  assert.equal(getClusterState(db.conn).clusterRole, 'split_brain_conflict');
  assert.equal(getClusterState(db.conn).fencedReason, 'SPLIT_BRAIN_CONFLICT');
  assert.equal(getClusterState(db.conn).fencedAt, 9000);
  assert.equal(JSON.parse(getClusterState(db.conn).conflictJson).remoteBootId, 'boot-clone');
});

test('Regression: host-managed sidecar/daemon.mjs dispatchQueuedListener does NOT publish dispatch_queued while fenced', async (t) => {
  const dir = makeTmpDir(t, 'gtd-ef-dq-');
  const cfgPath = path.join(dir, 'config.json');
  const cfg = makeControlConfigWithSlack(cfgPath);
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

  const nodeA = loadOrCreateNodeIdentity(dir);
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: nodeA.nodeId });

  const publishedEvents = [];
  const fakeControlHost = {
    setOnRebindSettled: () => {},
    syncWithConfig: async () => ({ started: false }),
    publishEvent: (evt) => publishedEvents.push(evt),
  };

  const runner = createSidecarRunner({
    loadConfigFn: () => cfg,
    getDbFn: () => db,
    closeDbFn: () => {},
    configPath: cfgPath,
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
    controlHost: fakeControlHost,
    runTickFn: async () => {},
    pollChannelsFn: async () => [],
    socketManagerFactory: () => ({
      stop: () => {},
      forceReconnectAll: () => {},
      reconcile: () => {},
      needsCatchUp: () => false,
      isSubscriptionSocketActive: () => false,
    }),
  });
  t.after(() => runner.stop());

  runner.start();

  // While center, dispatchQueuedListener publishes dispatch_queued.
  db.notifyDispatchQueued({ scopeKey: SCOPE_A, eventKey: 'evt:center:1', routeMode: 'pool' });
  assert.equal(publishedEvents.length, 1);
  assert.equal(publishedEvents[0].type, 'dispatch_queued');

  // Transition into fenced_standby -> dispatchQueuedListener must drop dispatch_queued.
  db.recordClusterFence({ reason: 'HIGHER_EPOCH', maxKnownEpoch: 2, nowMs: Date.now() });
  db.notifyDispatchQueued({ scopeKey: SCOPE_A, eventKey: 'evt:fenced:2', routeMode: 'pool' });
  assert.equal(publishedEvents.length, 1, 'host-managed dispatchQueuedListener must NOT publish while fenced');
});
