import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createControlClient } from '../src/client/control-client.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest } from '../src/control/tls-pin.mjs';
import { registerPaneActions } from '../src/server/actions/pane.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { createPairingVoucher, redeemPairingVoucher, signPairingProof } from '../src/shared/cluster/pairing.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { antigravityAdapter, deepseekHarnessAdapter } from '../src/shared/hosts/index.mjs';

const SCOPE_A = 'github.com|default|acme/app';
const CONV_A = 'aaaaaaaa-1111-4222-8333-444444444444';
const CONV_B = 'bbbbbbbb-1111-4222-8333-444444444444';
const MIDDLE_DOT = '\u00b7';

function makeTmpDir(t, prefix = 'gtd-ctrl-claim-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pairNode(db, clusterId, center, node, displayName = 'Peer') {
  const voucher = createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
    ttlMs: 60_000,
  });
  const tsMs = Date.now();
  const nonce = `pair-${node.nodeId.slice(5)}-${tsMs}`;
  const sig = signPairingProof({
    voucherId: voucher.voucherId,
    centerNodeId: center.nodeId,
    nodeId: node.nodeId,
    pubKeyFp: node.pubKeyFp,
    tsMs,
    nonce,
    privKeyPem: node.privKeyPem,
  });
  return redeemPairingVoucher(db.conn, {
    voucherId: voucher.voucherId,
    pairingToken: voucher.pairingToken,
    nodeId: node.nodeId,
    pubKeyPem: node.pubKeyPem,
    displayName,
    locality: 'local',
    tsMs,
    nonce,
    signature: sig,
  });
}

async function setupControlHarness(t) {
  const dbDir = makeTmpDir(t, 'gtd-cc-db-');
  const centerDir = makeTmpDir(t, 'gtd-cc-center-');
  const peerADir = makeTmpDir(t, 'gtd-cc-peer-a-');
  const peerBDir = makeTmpDir(t, 'gtd-cc-peer-b-');
  const rogueDir = makeTmpDir(t, 'gtd-cc-rogue-');

  const db = new DispatchDb(path.join(dbDir, 'dispatch.db'));
  t.after(() => db.close());

  const center = loadOrCreateNodeIdentity(centerDir);
  const peerA = loadOrCreateNodeIdentity(peerADir);
  const peerB = loadOrCreateNodeIdentity(peerBDir);
  const rogue = loadOrCreateNodeIdentity(rogueDir);

  const clusterState = db.initOrGetClusterState({ clusterId: 'cluster-231', centerNodeId: center.nodeId });
  pairNode(db, clusterState.clusterId, center, peerA, 'Peer-A');
  pairNode(db, clusterState.clusterId, center, peerB, 'Peer-B');

  const server = await createControlServer({
    db,
    identity: center,
    clusterId: clusterState.clusterId,
    host: '127.0.0.1',
    port: 0,
  });
  t.after(() => server.close());

  async function signedPost(node, reqPath, bodyObj, { omitEnvelope = false } = {}) {
    const rawBody = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const envelope = omitEnvelope
      ? undefined
      : signEnvelope({
          method: 'POST',
          path: reqPath,
          rawBody,
          senderNodeId: node.nodeId,
          targetNodeId: center.nodeId,
          centerNodeId: center.nodeId,
          controlEpoch: db.getClusterState().controlEpoch,
          privKeyPem: node.privKeyPem,
        });
    return pinnedHttpsRequest({
      url: server.url,
      expectedPubKeyFp: server.pubKeyFp,
      method: 'POST',
      path: reqPath,
      body: rawBody,
      envelope,
      timeoutMs: 3000,
    });
  }

  return { db, dbDir, center, peerA, peerB, rogue, server, signedPost };
}

function seedPendingDispatch(db, {
  eventKey,
  targetNodeId,
  targetHostId,
  routeMode = 'per-role',
  number = 1,
  promptPreview = 'Do work',
  preOccupy = false,
  nowMs = Date.now(),
}) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId: 'sub:acme__app:worker',
    scopeKey: SCOPE_A,
    gitHost: 'github.com',
    accountId: 'default',
    repo: 'acme/app',
    number,
    unit: 'Worker-A',
    slot: 'default',
    routeMode,
    targetNodeId,
    targetHostId,
    promptPreview,
    nowMs,
  });
  db.updateDispatchStatus(eventKey, 'pending_pane', { detail: 'queued' }, nowMs);
  if (preOccupy) {
    db.acquireOccupancy({
      memberId: 'sub:acme__app:worker',
      subscriptionId: 'sub:acme__app:worker',
      scopeKey: SCOPE_A,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/app',
      number,
      slot: 'default',
      conversationId: '',
      deliveryId: '',
      unit: 'Worker-A',
      targetNodeId,
      targetHostId,
      nowMs,
    });
  }
}

test('POST /v1/clients/heartbeat persists activePanes and rejects >50 entries, invalid scopeKey, or nodeId spoofing', async (t) => {
  const { db, peerA, signedPost } = await setupControlHarness(t);

  const validCaps = { ...antigravityAdapter.capabilities };
  const okRes = await signedPost(peerA, '/v1/clients/heartbeat', {
    hostId: 'antigravity',
    displayName: 'AGY',
    capabilities: validCaps,
    runtimeAvailable: true,
    activePanes: [{ scopeKey: SCOPE_A, paneId: 'pane-1', conversationId: CONV_A, ttlMs: 86_400_000_000 }],
  });
  assert.equal(okRes.status, 200);
  const panes = db.listLiveActivePanes({ scopeKey: SCOPE_A, nodeId: peerA.nodeId, hostId: 'antigravity' });
  assert.equal(panes.length, 1);
  assert.equal(panes[0].pane_id, 'pane-1');
  assert.equal(panes[0].conversation_id, CONV_A);
  assert.equal(panes[0].ttl_ms, 300_000);

  for (const badTtl of [0, true]) {
    const badTtlRes = await signedPost(peerA, '/v1/clients/heartbeat', {
      hostId: 'antigravity', capabilities: validCaps, runtimeAvailable: true,
      activePanes: [{ scopeKey: SCOPE_A, paneId: 'p-bad', conversationId: CONV_A, ttlMs: badTtl }],
    });
    assert.equal(badTtlRes.status, 400);
  }

  const tooMany = Array.from({ length: 51 }, (_, i) => ({
    scopeKey: SCOPE_A,
    paneId: `pane-${i}`,
    conversationId: CONV_A,
  }));
  const overflowRes = await signedPost(peerA, '/v1/clients/heartbeat', {
    hostId: 'antigravity',
    capabilities: validCaps,
    runtimeAvailable: true,
    activePanes: tooMany,
  });
  assert.equal(overflowRes.status, 400);

  const badScopeRes = await signedPost(peerA, '/v1/clients/heartbeat', {
    hostId: 'antigravity',
    capabilities: validCaps,
    runtimeAvailable: true,
    activePanes: [{ scopeKey: 'not-a-scope', paneId: 'p1', conversationId: CONV_A }],
  });
  assert.equal(badScopeRes.status, 400);

  const spoofRes = await signedPost(peerA, '/v1/clients/heartbeat', {
    nodeId: 'node:deadbeefdeadbeef',
    hostId: 'antigravity',
    capabilities: validCaps,
    runtimeAvailable: true,
    activePanes: [],
  });
  assert.equal(spoofRes.status, 403);
  assert.equal(spoofRes.body?.code, 'NODE_ID_MISMATCH');
});

test('POST /v1/dispatches/claim enforces auth, HOST_ID_RE, routeModes isolation, concurrency, and sanitization', async (t) => {
  const { db, dbDir, peerA, peerB, rogue, signedPost } = await setupControlHarness(t);

  // Auth & spoofing gates
  const noEnv = await signedPost(peerA, '/v1/dispatches/claim', { scopeKey: SCOPE_A, hostId: 'antigravity', conversationId: CONV_A }, { omitEnvelope: true });
  assert.equal(noEnv.status, 401);

  const rogueRes = await signedPost(rogue, '/v1/dispatches/claim', { scopeKey: SCOPE_A, hostId: 'antigravity', conversationId: CONV_A });
  assert.ok([401, 403].includes(rogueRes.status));

  const spoofRes = await signedPost(peerA, '/v1/dispatches/claim', {
    nodeId: peerB.nodeId,
    scopeKey: SCOPE_A,
    hostId: 'antigravity',
    conversationId: CONV_A,
  });
  assert.equal(spoofRes.status, 403);
  assert.equal(spoofRes.body?.code, 'NODE_ID_MISMATCH');

  const badHost = await signedPost(peerA, '/v1/dispatches/claim', { scopeKey: SCOPE_A, hostId: '../bad!', conversationId: CONV_A });
  assert.equal(badHost.status, 400);

  const badScope = await signedPost(peerA, '/v1/dispatches/claim', { scopeKey: 'bad-scope', hostId: 'antigravity', conversationId: CONV_A });
  assert.equal(badScope.status, 400);

  // Seed one background cli-session task with sensitive values in promptPreview and one active-pane task.
  seedPendingDispatch(db, {
    eventKey: 'evt:cli-secret',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    routeMode: 'per-role',
    number: 11,
    promptPreview: `Run task at ${dbDir}/work with downloadUrl="https://files.example.test/private" and ANTIGRAVITY_CSRF_TOKEN=secret-abc`,
    preOccupy: true,
    nowMs: 1000,
  });
  seedPendingDispatch(db, {
    eventKey: 'evt:active-pane',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    routeMode: 'active-pane',
    number: 12,
    promptPreview: 'Sidebar pane prompt',
    nowMs: 1001,
  });

  // routeModes: ['active-pane'] must ONLY claim evt:active-pane, never evt:cli-secret.
  const apClaim = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A,
    hostId: 'codex',
    conversationId: CONV_A,
    routeModes: ['active-pane'],
  });
  assert.equal(apClaim.status, 200);
  const apItem = apClaim.body?.dispatch || apClaim.body?.dispatches?.[0];
  assert.equal(apItem?.eventKey, 'evt:active-pane');
  assert.ok(apItem?.deliveryId);
  assert.equal(db.getDispatchByEventKey('evt:cli-secret').status, 'pending_pane');

  // Concurrent race on single remaining pending dispatch: exactly 1 succeeds.
  const [race1, race2] = await Promise.all([
    signedPost(peerA, '/v1/dispatches/claim', {
      scopeKey: SCOPE_A,
      hostId: 'codex',
      conversationId: CONV_A,
      routeModes: ['pool', 'per-role', 'ephemeral'],
    }),
    signedPost(peerA, '/v1/dispatches/claim', {
      scopeKey: SCOPE_A,
      hostId: 'codex',
      conversationId: CONV_B,
      routeModes: ['pool', 'per-role', 'ephemeral'],
    }),
  ]);
  const winners = [race1, race2]
    .map((r) => r.body?.dispatch || r.body?.dispatches?.[0] || null)
    .filter(Boolean);
  assert.equal(winners.length, 1);
  assert.equal(winners[0].eventKey, 'evt:cli-secret');
  const serialized = JSON.stringify(winners[0]);
  assert.equal(serialized.includes('secret-abc'), false);
  assert.equal(serialized.includes('https://files.example.test/private'), false);
  assert.equal(serialized.includes(dbDir), false);

  // Revoked peer rejected on claim.
  db.revokePeerAndRotateSalt(peerB.nodeId);
  const revokedRes = await signedPost(peerB, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A,
    hostId: 'codex',
    conversationId: CONV_B,
  });
  assert.equal(revokedRes.status, 403);
});

test('POST /v1/dispatches/ack requires matching deliveryId, updates occupancy, releases on failed, and emits events', async (t) => {
  const { db, peerA, peerB, server, signedPost } = await setupControlHarness(t);

  seedPendingDispatch(db, {
    eventKey: 'evt:ack-1',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    routeMode: 'per-role',
    number: 21,
    preOccupy: true,
    nowMs: 2000,
  });

  const claimRes = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A,
    hostId: 'codex',
    conversationId: CONV_A,
    routeModes: ['per-role'],
  });
  const claimed = claimRes.body?.dispatch || claimRes.body?.dispatches?.[0];
  assert.ok(claimed?.deliveryId);

  const seqBefore = server.events.getLatestSeq();

  // Wrong / missing deliveryId rejected (requireDeliveryId: true).
  const wrongDeliv = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:ack-1',
    deliveryId: 'wrong-delivery-id',
    conversationId: CONV_A,
    hostId: 'codex',
    status: 'sent',
    success: true,
  });
  assert.ok(wrongDeliv.status >= 400 || wrongDeliv.body?.ok === false);
  assert.equal(db.getDispatchByEventKey('evt:ack-1').status, 'pane_claimed');

  // Missing deliveryId rejected.
  const missingDeliv = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:ack-1',
    conversationId: CONV_A,
    hostId: 'codex',
    status: 'sent',
    success: true,
  });
  assert.ok(missingDeliv.status >= 400 || missingDeliv.body?.ok === false);

  // Cross-node ack rejected.
  const crossNode = await signedPost(peerB, '/v1/dispatches/ack', {
    eventKey: 'evt:ack-1',
    deliveryId: claimed.deliveryId,
    conversationId: CONV_A,
    hostId: 'codex',
    status: 'sent',
    success: true,
  });
  assert.ok(crossNode.status >= 400 || crossNode.body?.ok === false);
  assert.equal(db.getDispatchByEventKey('evt:ack-1').status, 'pane_claimed');

  // Valid ack 'unconfirmed' backfills worker_occupancy.conversation_id and emits event.
  const unconfAck = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:ack-1',
    deliveryId: claimed.deliveryId,
    conversationId: CONV_A,
    hostId: 'codex',
    status: 'unconfirmed',
    success: false,
    detail: 'pending host receipt',
  });
  assert.equal(unconfAck.status, 200);
  assert.equal(unconfAck.body?.ok, true);
  assert.equal(db.getDispatchByEventKey('evt:ack-1').status, 'unconfirmed');
  const occs = db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 21, nowMs: 2500 });
  assert.equal(occs.length, 1);
  assert.equal(occs[0].conversation_id, CONV_A);
  assert.ok(server.events.getLatestSeq() > seqBefore);

  // Separate dispatch acked with status='failed' releases worker_occupancy.
  seedPendingDispatch(db, {
    eventKey: 'evt:ack-fail',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    routeMode: 'per-role',
    number: 22,
    preOccupy: true,
    nowMs: 3000,
  });
  const claimFail = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A,
    hostId: 'codex',
    conversationId: CONV_A,
    routeModes: ['per-role'],
  });
  const claimedFail = claimFail.body?.dispatch || claimFail.body?.dispatches?.[0];
  const failAck = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:ack-fail',
    deliveryId: claimedFail.deliveryId,
    conversationId: CONV_A,
    hostId: 'codex',
    status: 'failed',
    success: false,
    detail: 'cli crashed',
  });
  assert.equal(failAck.status, 200);
  assert.equal(db.getDispatchByEventKey('evt:ack-fail').status, 'failed');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 22, nowMs: 3500 }).length, 0);

  // Stale ack must NOT overwrite a newer task's worker_occupancy on the same slot.
  seedPendingDispatch(db, {
    eventKey: 'evt:ack-old', targetNodeId: peerA.nodeId, targetHostId: 'codex',
    routeMode: 'per-role', number: 23, preOccupy: true, nowMs: 4000,
  });
  const oldClaim = (await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A, hostId: 'codex', conversationId: CONV_A, routeModes: ['per-role'],
  })).body.dispatch;
  db.acquireOccupancy({
    memberId: 'sub:acme__app:worker', subscriptionId: 'sub:acme__app:worker', scopeKey: SCOPE_A,
    gitHost: 'github.com', accountId: 'default', repo: 'acme/app', number: 23, slot: 'default',
    conversationId: CONV_B, deliveryId: 'pane-newer-9999', unit: 'Worker-A',
    targetNodeId: peerA.nodeId, targetHostId: 'codex', nowMs: 9000,
  });
  const staleAck = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:ack-old', deliveryId: oldClaim.deliveryId, conversationId: CONV_A,
    hostId: 'codex', status: 'sent', success: true,
  });
  assert.equal(staleAck.status, 200);
  const newerOccs = db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 23, nowMs: 9500 });
  assert.equal(newerOccs.length, 1);
  assert.equal(newerOccs[0].conversation_id, CONV_B);
  assert.equal(newerOccs[0].delivery_id, 'pane-newer-9999');
});

test('control-client.mjs completes heartbeat(activePanes) -> claim -> ack(unconfirmed/sent) E2E without touching local DB', async (t) => {
  const { db, center, peerA, server } = await setupControlHarness(t);

  seedPendingDispatch(db, {
    eventKey: 'evt:e2e-1',
    targetNodeId: peerA.nodeId,
    targetHostId: 'antigravity',
    routeMode: 'per-role',
    number: 31,
    preOccupy: true,
  });
  seedPendingDispatch(db, {
    eventKey: 'evt:e2e-2',
    targetNodeId: peerA.nodeId,
    targetHostId: 'antigravity',
    routeMode: 'active-pane',
    number: 32,
  });

  const client = createControlClient({
    identity: peerA,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: server.pubKeyFp,
    controlClient: { manualUrl: server.url, discoveryMode: 'disabled' },
    hostAdapter: antigravityAdapter,
    scopeKey: SCOPE_A,
    eventMode: 'poll',
    pollTimeoutMs: 50,
    heartbeatIntervalMs: 60_000,
    requestTimeoutMs: 2000,
  });
  t.after(() => client.stop());

  assert.equal(typeof client.claimPendingDispatch, 'function');
  assert.equal(typeof client.ackPendingDispatch, 'function');

  await client.start();
  assert.equal(client.getState().connectionState, 'online');

  const claim1 = await client.claimPendingDispatch({
    scopeKey: SCOPE_A,
    hostId: 'antigravity',
    conversationId: CONV_A,
    routeModes: ['pool', 'per-role', 'ephemeral'],
  });
  const d1 = claim1?.dispatch || claim1?.dispatches?.[0];
  assert.equal(d1?.eventKey, 'evt:e2e-1');

  const ack1 = await client.ackPendingDispatch({
    eventKey: d1.eventKey,
    deliveryId: d1.deliveryId,
    conversationId: CONV_A,
    hostId: 'antigravity',
    status: 'unconfirmed',
    success: false,
  });
  assert.equal(ack1?.ok, true);
  assert.equal(db.getDispatchByEventKey('evt:e2e-1').status, 'unconfirmed');

  const claim2 = await client.claimPendingDispatch({
    scopeKey: SCOPE_A,
    hostId: 'antigravity',
    conversationId: CONV_A,
    routeModes: ['active-pane'],
  });
  const d2 = claim2?.dispatch || claim2?.dispatches?.[0];
  assert.equal(d2?.eventKey, 'evt:e2e-2');

  const ack2 = await client.ackPendingDispatch({
    eventKey: d2.eventKey,
    deliveryId: d2.deliveryId,
    conversationId: CONV_A,
    hostId: 'antigravity',
    status: 'sent',
    success: true,
  });
  assert.equal(ack2?.ok, true);
  assert.equal(db.getDispatchByEventKey('evt:e2e-2').status, 'sent');
});

test('pane.mjs allows cli-session sidebar claim restricted to active-pane and opens all modes for pull-only', async (t) => {
  const dataDir = makeTmpDir(t, 'gtd-pane-231-');
  const prevData = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  const prevCfg = process.env.GITHUB_TASK_DISPATCH_CONFIG;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  process.env.GITHUB_TASK_DISPATCH_CONFIG = path.join(dataDir, 'config.json');
  t.after(() => {
    closeSharedDb();
    if (prevData === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevData;
    if (prevCfg === undefined) delete process.env.GITHUB_TASK_DISPATCH_CONFIG;
    else process.env.GITHUB_TASK_DISPATCH_CONFIG = prevCfg;
  });

  const cfg = createDefaultConfig();
  cfg.repos = [{ scopeKey: SCOPE_A, repo: 'acme/app' }, { scopeKey: 'github.com|default|acme/other', repo: 'acme/other' }];
  cfg.subscriptions = [{
    id: 'sub:acme__app:worker',
    scopeKey: SCOPE_A,
    repo: 'acme/app',
    unit: 'Worker-A',
    role: 'worker',
    routeMode: 'per-role',
    conversationId: CONV_A,
  }];
  saveConfig(cfg, process.env.GITHUB_TASK_DISPATCH_CONFIG);

  const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
  t.after(() => db.close());
  seedPendingDispatch(db, {
    eventKey: 'evt:pane-cli-bg',
    targetNodeId: '',
    targetHostId: 'antigravity',
    routeMode: 'per-role',
    number: 41,
  });
  seedPendingDispatch(db, {
    eventKey: 'evt:pane-cli-ap',
    targetNodeId: '',
    targetHostId: 'antigravity',
    routeMode: 'active-pane',
    number: 42,
  });

  const makeStateRuntime = (adapter, fixedConvId = '') => {
    const rt = createStateRuntime({
      hostAdapter: adapter,
      sidecarWatch: { health: () => ({ running: false }) },
      slackOAuthManager: { getStatus: () => ({ active: false }) },
      server: null,
    });
    if (!fixedConvId) return rt;
    return {
      ...rt,
      resolveCallConversationIdentity: () => ({ convId: fixedConvId, source: 'test' }),
      detectWorkspaceContext: async () => ({ repo: 'acme/app', localPath: dataDir }),
    };
  };

  const agyHandlers = new Map();
  registerPaneActions((name, _def, fn) => agyHandlers.set(name, fn), {
    hostAdapter: antigravityAdapter,
    stateRuntime: makeStateRuntime(antigravityAdapter, CONV_A),
  });
  const agyClaimRes = await agyHandlers.get('ui_claim_pending_dispatch')(
    { scopeKey: SCOPE_A, repo: 'acme/app' },
    { _meta: { 'com.google.antigravity/conversationId': CONV_A } }
  );
  const agyClaim = JSON.parse(agyClaimRes.content[0].text);
  assert.equal(agyClaim.ok, true);
  assert.equal(agyClaim.dispatches.length, 1);
  assert.equal(agyClaim.dispatches[0].eventKey, 'evt:pane-cli-ap');
  assert.equal(db.getDispatchByEventKey('evt:pane-cli-bg').status, 'pending_pane');

  // pull-only host still claims per-role rows as before.
  seedPendingDispatch(db, {
    eventKey: 'evt:pane-pull-bg',
    targetNodeId: '',
    targetHostId: 'deepseek-harness',
    routeMode: 'per-role',
    number: 43,
  });
  const dshHandlers = new Map();
  registerPaneActions((name, _def, fn) => dshHandlers.set(name, fn), {
    hostAdapter: deepseekHarnessAdapter,
    stateRuntime: makeStateRuntime(deepseekHarnessAdapter, CONV_B),
  });
  const dshClaimRes = await dshHandlers.get('ui_claim_pending_dispatch')(
    { scopeKey: SCOPE_A, repo: 'acme/app' },
    {}
  );
  const dshClaim = JSON.parse(dshClaimRes.content[0].text);
  assert.equal(dshClaim.ok, true);
  assert.equal(dshClaim.dispatches.length, 1);
  assert.equal(dshClaim.dispatches[0].eventKey, 'evt:pane-pull-bg');

  // Clean zero U+00B7 hygiene assertion for this test file.
  const selfText = fs.readFileSync(new URL(import.meta.url), 'utf8');
  assert.equal(selfText.includes(MIDDLE_DOT), false);
});

test('pane.mjs Thin Client routes heartbeat/claim/complete over control-client HTTPS with zero getSharedDb calls', async (t) => {
  const dataDir = makeTmpDir(t, 'gtd-pane-thin-231-');
  const prevData = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  const prevCfg = process.env.GITHUB_TASK_DISPATCH_CONFIG;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  process.env.GITHUB_TASK_DISPATCH_CONFIG = path.join(dataDir, 'config.json');
  t.after(() => {
    closeSharedDb();
    if (prevData === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevData;
    if (prevCfg === undefined) delete process.env.GITHUB_TASK_DISPATCH_CONFIG;
    else process.env.GITHUB_TASK_DISPATCH_CONFIG = prevCfg;
  });

  const { db, center, peerA, server } = await setupControlHarness(t);
  seedPendingDispatch(db, {
    eventKey: 'evt:thin-pane-ap',
    targetNodeId: peerA.nodeId,
    targetHostId: 'antigravity',
    routeMode: 'active-pane',
    number: 51,
  });

  const cfg = createDefaultConfig();
  cfg.repos = [{ scopeKey: SCOPE_A, repo: 'acme/app' }, { scopeKey: 'github.com|default|acme/other', repo: 'acme/other' }];
  cfg.controlClient = {
    manualUrl: server.url,
    expectedPubKeyFp: server.pubKeyFp,
    discoveryMode: 'disabled',
  };
  saveConfig(cfg, process.env.GITHUB_TASK_DISPATCH_CONFIG);

  const client = createControlClient({
    identity: peerA,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: server.pubKeyFp,
    controlClient: cfg.controlClient,
    hostAdapter: antigravityAdapter,
    scopeKey: SCOPE_A,
    eventMode: 'poll',
    pollTimeoutMs: 50,
    heartbeatIntervalMs: 60_000,
    requestTimeoutMs: 2000,
  });
  t.after(() => client.stop());
  await client.start();

  const handlers = new Map();
  registerPaneActions((name, _def, fn) => handlers.set(name, fn), {
    hostAdapter: antigravityAdapter,
    stateRuntime: {
      resolveCallConversationIdentity: () => ({ convId: CONV_A, source: 'test' }),
      detectWorkspaceContext: async () => ({ repo: 'acme/app', localPath: dataDir }),
      registerPullOnlyPaneOwner: () => { throw new Error('Must not touch local DB in Thin Client mode'); },
    },
    getControlClient: () => client,
  });

  const hbMismatch = JSON.parse((await handlers.get('ui_heartbeat')({ repo: 'acme/other' }, {})).content[0].text);
  assert.equal(hbMismatch.ok, false);
  assert.equal(hbMismatch.reason, 'repo_mismatch');

  const hbRes = await handlers.get('ui_heartbeat')({ scopeKey: SCOPE_A, repo: 'acme/app' }, {});
  assert.equal(JSON.parse(hbRes.content[0].text).ok, true);
  assert.equal(fs.existsSync(path.join(dataDir, 'dispatch.db')), false);

  const claimRes = await handlers.get('ui_claim_pending_dispatch')({ scopeKey: SCOPE_A, repo: 'acme/app' }, {});
  const claimBody = JSON.parse(claimRes.content[0].text);
  assert.equal(claimBody.ok, true);
  assert.equal(claimBody.dispatches[0]?.eventKey, 'evt:thin-pane-ap');
  assert.equal(fs.existsSync(path.join(dataDir, 'dispatch.db')), false);

  const completeRes = await handlers.get('ui_complete_pending_dispatch')(
    {
      eventKey: 'evt:thin-pane-ap',
      deliveryId: claimBody.dispatches[0].deliveryId,
      success: true,
    },
    {}
  );
  assert.equal(JSON.parse(completeRes.content[0].text).ok, true);
  assert.equal(fs.existsSync(path.join(dataDir, 'dispatch.db')), false);
});

test('control-client.mjs runCliDispatchOnce isolates cli-session modes from active-pane and acks failures', async (t) => {
  const { db, center, peerA, server } = await setupControlHarness(t);

  seedPendingDispatch(db, {
    eventKey: 'evt:cli-only-ap',
    targetNodeId: peerA.nodeId,
    targetHostId: 'antigravity',
    routeMode: 'active-pane',
    number: 61,
  });
  seedPendingDispatch(db, {
    eventKey: 'evt:cli-bg-ok',
    targetNodeId: peerA.nodeId,
    targetHostId: 'antigravity',
    routeMode: 'per-role',
    number: 62,
    preOccupy: true,
  });

  const sentCalls = [];
  let nextMode = 'sent';
  const customAdapter = {
    ...antigravityAdapter,
    sendMessage: async (opts) => {
      sentCalls.push(opts);
      if (nextMode === 'throw') throw new Error('adapter exploded');
      if (nextMode === 'failed') return { status: 'failed', stderr: '', stdout: '{"status":"failed"}' };
      return { status: 'sent', detail: 'ok' };
    },
  };

  const client = createControlClient({
    identity: peerA, centerNodeId: center.nodeId, expectedPubKeyFp: server.pubKeyFp,
    controlClient: { manualUrl: server.url, discoveryMode: 'disabled' }, hostAdapter: customAdapter,
    scopeKey: SCOPE_A, eventMode: 'poll', pollTimeoutMs: 50, heartbeatIntervalMs: 60_000, requestTimeoutMs: 2000,
  });
  t.after(() => client.stop());
  await client.start();

  const ackOk = await client.runCliDispatchOnce({ scopeKey: SCOPE_A, conversationId: CONV_A });
  assert.equal(ackOk?.ok, true);
  assert.equal(sentCalls.length, 1);
  assert.equal(db.getDispatchByEventKey('evt:cli-bg-ok').status, 'sent');
  assert.equal(db.getDispatchByEventKey('evt:cli-only-ap').status, 'pending_pane');

  seedPendingDispatch(db, {
    eventKey: 'evt:cli-ret-fail', targetNodeId: peerA.nodeId, targetHostId: 'antigravity',
    routeMode: 'per-role', number: 63, preOccupy: true,
  });
  nextMode = 'failed';
  const ackRetFail = await client.runCliDispatchOnce({ scopeKey: SCOPE_A, conversationId: CONV_A });
  assert.equal(ackRetFail?.status, 'failed');
  assert.equal(db.getDispatchByEventKey('evt:cli-ret-fail').status, 'failed');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 63 }).length, 0);

  seedPendingDispatch(db, {
    eventKey: 'evt:cli-throw', targetNodeId: peerA.nodeId, targetHostId: 'antigravity',
    routeMode: 'per-role', number: 64, preOccupy: true,
  });
  nextMode = 'throw';
  await assert.rejects(() => client.runCliDispatchOnce({ scopeKey: SCOPE_A, conversationId: CONV_A }), /adapter exploded/);
  assert.equal(db.getDispatchByEventKey('evt:cli-throw').status, 'failed');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 64 }).length, 0);

  // Transient ack failure after sendMessage returns 'sent' must NOT send ack('failed') or release occupancy.
  seedPendingDispatch(db, {
    eventKey: 'evt:cli-ack-transient', targetNodeId: peerA.nodeId, targetHostId: 'antigravity',
    routeMode: 'per-role', number: 65, preOccupy: true,
  });
  db.conn.exec(`CREATE TRIGGER fail_sent_ack_once BEFORE UPDATE ON dispatch_log WHEN NEW.event_key = 'evt:cli-ack-transient' AND NEW.status = 'sent' BEGIN SELECT RAISE(ABORT, 'simulated_transient_ack_db_error'); END;`);
  nextMode = 'sent';
  await assert.rejects(() => client.runCliDispatchOnce({ scopeKey: SCOPE_A, conversationId: CONV_A }), /500|ACK_FAILED|simulated_transient_ack_db_error/);
  assert.equal(sentCalls.length, 4);
  assert.equal(db.getDispatchByEventKey('evt:cli-ack-transient').status, 'pane_claimed');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 65 }).length, 1);

  assert.equal(await client.runCliDispatchOnce({ scopeKey: SCOPE_A, conversationId: CONV_A }), null);
});

test('Issue #311 AC-1/AC-2: POST /v1/dispatches/ack supports queued/started -> terminal progression and rejects mismatches/overwrites with 409', async (t) => {
  const { db, peerA, peerB, signedPost } = await setupControlHarness(t);

  seedPendingDispatch(db, {
    eventKey: 'evt:311-prog',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    routeMode: 'per-role',
    number: 71,
    preOccupy: true,
    nowMs: 5000,
  });
  const claim = (await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A, hostId: 'codex', conversationId: CONV_A, routeModes: ['per-role'],
  })).body.dispatch;

  // 1. pane_claimed -> queued -> started -> sent (with mismatch rejections along the way)
  const qAck = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:311-prog', deliveryId: claim.deliveryId, conversationId: CONV_A, hostId: 'codex', status: 'queued', success: true,
  });
  assert.equal(qAck.status, 200);
  assert.equal(db.getDispatchByEventKey('evt:311-prog').status, 'queued');

  const wrongNode = await signedPost(peerB, '/v1/dispatches/ack', {
    eventKey: 'evt:311-prog', deliveryId: claim.deliveryId, conversationId: CONV_A, hostId: 'codex', status: 'sent', success: true,
  });
  assert.equal(wrongNode.status, 409);
  assert.equal(wrongNode.body?.code, 'ACK_REJECTED');

  const wrongConv = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:311-prog', deliveryId: claim.deliveryId, conversationId: CONV_B, hostId: 'codex', status: 'sent', success: true,
  });
  assert.equal(wrongConv.status, 409);

  const sAck = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:311-prog', deliveryId: claim.deliveryId, conversationId: CONV_A, hostId: 'codex', status: 'started', success: true,
  });
  assert.equal(sAck.status, 200);

  const regressAck = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:311-prog', deliveryId: claim.deliveryId, conversationId: CONV_A, hostId: 'codex', status: 'queued', success: true,
  });
  assert.equal(regressAck.status, 409);

  const sentAck = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:311-prog', deliveryId: claim.deliveryId, conversationId: CONV_A, hostId: 'codex', status: 'sent', success: true,
  });
  assert.equal(sentAck.status, 200);
  assert.equal(db.getDispatchByEventKey('evt:311-prog').status, 'sent');

  // Idempotent duplicate same terminal returns 200; different terminal returns 409
  const dupSent = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:311-prog', deliveryId: claim.deliveryId, conversationId: CONV_A, hostId: 'codex', status: 'sent', success: true,
  });
  assert.equal(dupSent.status, 200);

  const overwriteFail = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:311-prog', deliveryId: claim.deliveryId, conversationId: CONV_A, hostId: 'codex', status: 'failed', success: false,
  });
  assert.equal(overwriteFail.status, 409);
  assert.equal(db.getDispatchByEventKey('evt:311-prog').status, 'sent');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 71, nowMs: 5500 }).length, 1);

  // 2. queued -> failed releases only matching delivery_id occupancy
  seedPendingDispatch(db, {
    eventKey: 'evt:311-qfail', targetNodeId: peerA.nodeId, targetHostId: 'codex',
    routeMode: 'per-role', number: 72, preOccupy: true, nowMs: 6000,
  });
  const claim2 = (await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A, hostId: 'codex', conversationId: CONV_A, routeModes: ['per-role'],
  })).body.dispatch;
  await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:311-qfail', deliveryId: claim2.deliveryId, conversationId: CONV_A, hostId: 'codex', status: 'queued', success: true,
  });
  db.acquireOccupancy({
    memberId: 'sub:acme__app:worker', subscriptionId: 'sub:acme__app:worker', scopeKey: SCOPE_A,
    gitHost: 'github.com', accountId: 'default', repo: 'acme/app', number: 72, slot: 'default',
    conversationId: CONV_B, deliveryId: 'newer-72-deliv', unit: 'Worker-A',
    targetNodeId: peerA.nodeId, targetHostId: 'codex', nowMs: 7000,
  });
  const failAck2 = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:311-qfail', deliveryId: claim2.deliveryId, conversationId: CONV_A, hostId: 'codex', status: 'failed', success: false,
  });
  assert.equal(failAck2.status, 200);
  assert.equal(db.getDispatchByEventKey('evt:311-qfail').status, 'failed');
  const occ72 = db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 72, nowMs: 7500 });
  assert.equal(occ72.length, 1);
  assert.equal(occ72[0].delivery_id, 'newer-72-deliv');
});
