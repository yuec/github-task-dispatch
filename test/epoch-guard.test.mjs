import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createControlClient } from '../src/client/control-client.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest, pinnedHttpsStreamRequest } from '../src/control/tls-pin.mjs';
import { hashRawBody, signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import {
  createPairingVoucher,
  redeemPairingVoucher,
  signPairingProof,
} from '../src/shared/cluster/pairing.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { getClusterState } from '../src/shared/db/cluster-state.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const BIN_PATH = path.join(WORKTREE_ROOT, 'bin', 'dispatch.mjs');
const CLUSTER_ID = 'cluster-2b-guard';
const SCOPE_A = 'github.com|acct-a|acme/app';
const CONV_A = 'aaaaaaaa-1111-4222-8333-444444444444';
const SYNTH_GHP_TOKEN = 'ghp_' + 'Z'.repeat(40);
const SYNTH_SLACK_TOKEN = 'xoxb-' + '9876543210-zyxwv';

function makeTmpDir(t, prefix = 'gtd-eg-') {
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

function writeMinimalConfig(cfgPath, repoSlug = 'acme/app', scopeKey = SCOPE_A) {
  const cfg = {
    version: 3,
    dispatchEnabled: true,
    githubAccounts: [{ id: 'acct-a', host: 'github.com', label: 'A' }],
    repos: [
      {
        id: `repo:${scopeKey}`,
        scopeKey,
        gitHost: 'github.com',
        accountId: 'acct-a',
        repo: repoSlug,
        alias: 'app',
        localPath: path.dirname(cfgPath),
        enabled: true,
      },
    ],
    subscriptions: [],
  };
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
}

function sendSignedWithOverrides({
  url,
  expectedPubKeyFp,
  method = 'GET',
  reqPath = '/v1/state',
  bodyObj = undefined,
  sender,
  targetNodeId,
  centerNodeId,
  controlEpoch,
  tsMs = Date.now(),
  nonce = undefined,
  envelopePatch = null,
}) {
  const rawBody = bodyObj === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(bodyObj), 'utf8');
  const baseEnv = signEnvelope({
    method,
    path: reqPath,
    rawBody,
    senderNodeId: sender.nodeId,
    targetNodeId,
    centerNodeId,
    controlEpoch,
    privKeyPem: sender.privKeyPem,
    tsMs,
    ...(nonce ? { nonce } : {}),
  });
  const envelope = envelopePatch ? { ...baseEnv, ...envelopePatch } : baseEnv;
  return pinnedHttpsRequest({
    url,
    expectedPubKeyFp,
    method,
    path: reqPath,
    body: rawBody.length > 0 ? rawBody : undefined,
    envelope,
  });
}

function assertConflictJsonSanitized(rawJson) {
  assert.equal(typeof rawJson, 'string');
  assert.equal(rawJson.includes('PRIVATE KEY'), false);
  assert.equal(rawJson.includes('PUBLIC KEY'), false);
  assert.equal(rawJson.includes('pub_key_pem'), false);
  assert.equal(rawJson.includes(SYNTH_GHP_TOKEN), false);
  assert.equal(rawJson.includes(SYNTH_SLACK_TOKEN), false);
  assert.equal(/(^|[\s"'=(:`\[{<,|])(?:\/Users\/|\/home\/|\/var\/|\/tmp\/|C:\\)/i.test(rawJson), false, `conflict_json leaked path: ${rawJson}`);
  JSON.parse(rawJson);
}

function seedPendingDispatch(db, { eventKey, status = 'pending_pane', deliveryId = '', targetNodeId, targetHostId = 'antigravity', conversationId = CONV_A }) {
  const nowMs = Date.now();
  const ok = db.claimDispatchEvent({
    eventKey,
    subscriptionId: 'sub:app:control',
    scopeKey: SCOPE_A,
    number: 101,
    unit: 'Control',
    slot: 'default',
    routeMode: 'active-pane',
    targetNodeId,
    targetHostId,
    ruleReason: 'stage_enter',
    modelRequested: 'pro',
    promptPreview: 'test prompt',
    nowMs,
  });
  assert.equal(ok, true);
  db.updateDispatchStatus(eventKey, status, {
    detail: 'seeded',
    ...(deliveryId ? { deliveryId } : {}),
    ...(conversationId ? { targetConversationId: conversationId } : {}),
  }, nowMs);
  if (status === 'pane_claimed') {
    db.conn
      .prepare(
        `UPDATE dispatch_log
            SET claimed_node_id = ?, claimed_host_id = ?, delivery_id = ?, target_conversation_id = ?
          WHERE event_key = ?`
      )
      .run(targetNodeId, targetHostId, deliveryId, conversationId, eventKey);
  }
}

test('GET /v1/health exposes non-sensitive centerNodeId, controlEpoch, clusterRole, and fencedReason', async (t) => {
  const dir = makeTmpDir(t);
  const cfgPath = path.join(dir, 'config.json');
  writeMinimalConfig(cfgPath);
  const identity = loadOrCreateNodeIdentity(dir);
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  t.after(() => db.close());

  const srv = await createControlServer({
    db,
    identity,
    clusterId: CLUSTER_ID,
    configPath: cfgPath,
  });
  t.after(() => srv.close());

  const res = await pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: identity.pubKeyFp,
    method: 'GET',
    path: '/v1/health',
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.proto, 1);
  assert.equal(res.body.instanceBootId, srv.instanceBootId);
  assert.equal(res.body.centerNodeId, identity.nodeId);
  assert.equal(res.body.controlEpoch, 1);
  assert.equal(res.body.clusterRole, 'center');
  assert.equal(res.body.fencedReason, '');
  assert.equal('clusterSalt' in res.body, false);
  assert.equal('pubKeyPem' in res.body, false);
  assert.equal('conflictJson' in res.body, false);
});

test('Verify-first Auto-Fence: signed higher epoch and same-epoch center conflict fence A; invalid/revoked/expired/tampered envelopes do not fence or pollute nonce_cache', async (t) => {
  const dirA = makeTmpDir(t, 'gtd-eg-a-');
  const dirB = makeTmpDir(t, 'gtd-eg-b-');
  const dirPeer = makeTmpDir(t, 'gtd-eg-p-');
  const dirRevoked = makeTmpDir(t, 'gtd-eg-rev-');
  const dirRogue = makeTmpDir(t, 'gtd-eg-rogue-');
  const cfgPath = path.join(dirA, 'config.json');
  writeMinimalConfig(cfgPath);

  const nodeA = loadOrCreateNodeIdentity(dirA);
  const nodeB = loadOrCreateNodeIdentity(dirB);
  const peer = loadOrCreateNodeIdentity(dirPeer);
  const revokedPeer = loadOrCreateNodeIdentity(dirRevoked);
  const rogue = loadOrCreateNodeIdentity(dirRogue);

  const db = new DispatchDb(path.join(dirA, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: nodeA.nodeId });
  db.conn.prepare('UPDATE cluster_state SET control_epoch = 5, max_known_epoch = 5 WHERE id = 1').run();
  pairNode(db, CLUSTER_ID, nodeA, peer, 'Active Peer');
  pairNode(db, CLUSTER_ID, nodeA, revokedPeer, 'Revoked Peer');
  db.conn.prepare('UPDATE trusted_peers SET revoked_at = ? WHERE node_id = ?').run(Date.now() - 1000, revokedPeer.nodeId);

  const srv = await createControlServer({ db, identity: nodeA, clusterId: CLUSTER_ID, configPath: cfgPath });
  t.after(() => srv.close());

  const nonceCount = () => Number(db.conn.prepare('SELECT COUNT(*) AS cnt FROM nonce_cache').get().cnt);

  // Negative 1: revoked peer claiming epoch=999
  const revRes = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    sender: revokedPeer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 999,
  });
  assert.equal(revRes.status, 403);
  assert.equal(revRes.body.code, 'PEER_REVOKED');
  assert.equal(getClusterState(db.conn).clusterRole, 'center');
  assert.equal(getClusterState(db.conn).maxKnownEpoch, 5);
  assert.equal(nonceCount(), 0);

  // Negative 2: expired timestamp (> 60_000ms) claiming epoch=999
  const expRes = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 999,
    tsMs: Date.now() - 120_000,
  });
  assert.ok(expRes.status === 401 || expRes.status === 403 || expRes.status === 409);
  assert.equal(getClusterState(db.conn).clusterRole, 'center');
  assert.equal(getClusterState(db.conn).maxKnownEpoch, 5);
  assert.equal(nonceCount(), 0);

  // Negative 3: tampered bodySha256 claiming epoch=999
  const badHashRes = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    method: 'POST',
    reqPath: '/v1/scopes/check',
    bodyObj: { scopeKeys: [SCOPE_A] },
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 999,
    envelopePatch: { bodySha256: hashRawBody(Buffer.from('{"tampered":true}', 'utf8')) },
  });
  assert.ok(badHashRes.status === 401 || badHashRes.status === 403 || badHashRes.status === 409);
  assert.equal(getClusterState(db.conn).clusterRole, 'center');
  assert.equal(getClusterState(db.conn).maxKnownEpoch, 5);
  assert.equal(nonceCount(), 0);

  // Negative 4: untrusted rogue peer claiming epoch=999
  const rogueRes = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    sender: rogue,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 999,
  });
  assert.equal(rogueRes.status, 403);
  assert.equal(getClusterState(db.conn).clusterRole, 'center');
  assert.equal(getClusterState(db.conn).maxKnownEpoch, 5);
  assert.equal(nonceCount(), 0);

  // Negative 4b: validly signed controlEpoch = 0 must be rejected without fencing or polluting nonce_cache
  const zeroEpochRes = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 0,
  });
  assert.ok(zeroEpochRes.status === 401 || zeroEpochRes.status === 403 || zeroEpochRes.status === 409);
  assert.equal(getClusterState(db.conn).clusterRole, 'center');
  assert.equal(getClusterState(db.conn).maxKnownEpoch, 5);
  assert.equal(nonceCount(), 0);

  // Negative 5: validly signed stale lower epoch (4 < 5) must be ignored (no fence, no downgrade)
  const staleRes = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeA.nodeId,
    controlEpoch: 4,
  });
  assert.equal(staleRes.status, 409);
  assert.equal(staleRes.body.code, 'STALE_CONTROL_EPOCH');
  assert.equal(getClusterState(db.conn).clusterRole, 'center');
  assert.equal(getClusterState(db.conn).controlEpoch, 5);
  assert.equal(getClusterState(db.conn).maxKnownEpoch, 5);

  // Positive 1: validly signed same-epoch different centerNodeId -> fenced_standby (SAME_EPOCH_CENTER_CONFLICT)
  const sameEpochConflict = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 5,
  });
  assert.equal(sameEpochConflict.status, 403);
  const afterSame = getClusterState(db.conn);
  assert.equal(afterSame.clusterRole, 'fenced_standby');
  assert.equal(afterSame.fencedReason, 'SAME_EPOCH_CENTER_CONFLICT');
  assert.equal(afterSame.maxKnownEpoch, 5);
  assert.ok(afterSame.fencedAt > 0);
  assertConflictJsonSanitized(db.conn.prepare('SELECT conflict_json FROM cluster_state WHERE id = 1').get().conflict_json);

  // Positive 2: reset to center at epoch=5, then validly signed higher epoch=6 -> HIGHER_EPOCH fence
  db.conn
    .prepare("UPDATE cluster_state SET cluster_role = 'center', fenced_reason = '', conflict_json = '{}', fenced_at = NULL WHERE id = 1")
    .run();
  const higherRes = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 6,
  });
  assert.ok(higherRes.status === 403 || higherRes.status === 409);
  const afterHigher = getClusterState(db.conn);
  assert.equal(afterHigher.clusterRole, 'fenced_standby');
  assert.equal(afterHigher.fencedReason, 'HIGHER_EPOCH');
  assert.equal(afterHigher.maxKnownEpoch, 6);
  assert.ok(afterHigher.fencedAt > 0);
  assertConflictJsonSanitized(db.conn.prepare('SELECT conflict_json FROM cluster_state WHERE id = 1').get().conflict_json);

  const healthAfter = await pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    method: 'GET',
    path: '/v1/health',
  });
  assert.equal(healthAfter.status, 200);
  assert.equal(healthAfter.body.clusterRole, 'fenced_standby');
  assert.equal(healthAfter.body.fencedReason, 'HIGHER_EPOCH');
});

test('Fenced and split-brain gates: claim and write routes fail-closed (409/503) while ack remains allowed for in-flight workers', async (t) => {
  const dirA = makeTmpDir(t, 'gtd-eg-gate-a-');
  const dirPeer = makeTmpDir(t, 'gtd-eg-gate-p-');
  const cfgPath = path.join(dirA, 'config.json');
  writeMinimalConfig(cfgPath);

  const nodeA = loadOrCreateNodeIdentity(dirA);
  const peer = loadOrCreateNodeIdentity(dirPeer);
  const db = new DispatchDb(path.join(dirA, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: nodeA.nodeId });
  pairNode(db, CLUSTER_ID, nodeA, peer, 'Worker Peer');

  const pendingKey = 'evt:pending:fence';
  const claimedKey = 'evt:claimed:fence';
  const deliveryId = 'deliv-inflight-1';
  seedPendingDispatch(db, { eventKey: pendingKey, status: 'pending_pane', targetNodeId: peer.nodeId });
  seedPendingDispatch(db, { eventKey: claimedKey, status: 'pane_claimed', deliveryId, targetNodeId: peer.nodeId });

  db.conn
    .prepare("UPDATE cluster_state SET cluster_role = 'fenced_standby', fenced_reason = 'HIGHER_EPOCH', max_known_epoch = 2, fenced_at = ? WHERE id = 1")
    .run(Date.now());

  const srv = await createControlServer({ db, identity: nodeA, clusterId: CLUSTER_ID, configPath: cfgPath });
  t.after(() => srv.close());

  const claimRes = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    method: 'POST',
    reqPath: '/v1/dispatches/claim',
    bodyObj: { nodeId: peer.nodeId, scopeKey: SCOPE_A, hostId: 'antigravity', conversationId: CONV_A },
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeA.nodeId,
    controlEpoch: 1,
  });
  assert.ok(claimRes.status === 409 || claimRes.status === 503, `expected 409/503 on claim while fenced, got ${claimRes.status}`);
  assert.equal(db.getDispatchByEventKey(pendingKey).status, 'pending_pane');

  const writeRes = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    method: 'POST',
    reqPath: '/v1/roles/bind',
    bodyObj: { scopeKey: SCOPE_A, unit: 'Worker-A', targetNodeId: peer.nodeId, targetHostId: 'antigravity' },
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeA.nodeId,
    controlEpoch: 1,
  });
  assert.ok(writeRes.status === 409 || writeRes.status === 503, `expected 409/503 on write route while fenced, got ${writeRes.status}`);

  const ackRes = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    method: 'POST',
    reqPath: '/v1/dispatches/ack',
    bodyObj: {
      nodeId: peer.nodeId,
      eventKey: claimedKey,
      deliveryId,
      hostId: 'antigravity',
      conversationId: CONV_A,
      status: 'sent',
      success: true,
      detail: 'finished safely while fenced',
    },
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeA.nodeId,
    controlEpoch: 1,
  });
  assert.equal(ackRes.status, 200, `ack must stay allowed while fenced, got ${ackRes.status}: ${JSON.stringify(ackRes.body)}`);
  assert.equal(ackRes.body.ok, true);
});

test('resolveClusterStateOrInit mismatch writes split_brain_conflict (CLUSTER_IDENTITY_MISMATCH) without silently leaving DB as center', async (t) => {
  const dirA = makeTmpDir(t, 'gtd-eg-copy-a-');
  const dirB = makeTmpDir(t, 'gtd-eg-copy-b-');
  const cfgPath = path.join(dirB, 'config.json');
  writeMinimalConfig(cfgPath);

  const nodeA = loadOrCreateNodeIdentity(dirA);
  const nodeB = loadOrCreateNodeIdentity(dirB);
  const dbPath = path.join(dirB, 'dispatch.db');
  const db = new DispatchDb(dbPath);
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: nodeA.nodeId });

  await assert.rejects(() =>
    createControlServer({ db, identity: nodeB, clusterId: CLUSTER_ID, configPath: cfgPath })
  );

  const cs = getClusterState(db.conn);
  assert.equal(cs.clusterRole, 'split_brain_conflict');
  assert.equal(cs.fencedReason, 'CLUSTER_IDENTITY_MISMATCH');
  assert.ok(cs.fencedAt > 0);
  assertConflictJsonSanitized(db.conn.prepare('SELECT conflict_json FROM cluster_state WHERE id = 1').get().conflict_json);

  // Also test clusterId mismatch on same identity.
  const db2 = new DispatchDb(path.join(dirA, 'dispatch2.db'));
  t.after(() => db2.close());
  db2.initOrGetClusterState({ clusterId: 'cluster-original', centerNodeId: nodeA.nodeId });
  await assert.rejects(() =>
    createControlServer({ db: db2, identity: nodeA, clusterId: 'cluster-different', configPath: cfgPath })
  );
  const cs2 = getClusterState(db2.conn);
  assert.equal(cs2.clusterRole, 'split_brain_conflict');
  assert.equal(cs2.fencedReason, 'CLUSTER_IDENTITY_MISMATCH');
});

test('events.mjs reads live cluster_state epoch/role and sends resync/closes active SSE & poll connections on fence or epoch change', async (t) => {
  const dirA = makeTmpDir(t, 'gtd-eg-evt-a-');
  const dirPeer = makeTmpDir(t, 'gtd-eg-evt-p-');
  const cfgPath = path.join(dirA, 'config.json');
  writeMinimalConfig(cfgPath);

  const nodeA = loadOrCreateNodeIdentity(dirA);
  const peer = loadOrCreateNodeIdentity(dirPeer);
  const db = new DispatchDb(path.join(dirA, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: nodeA.nodeId });
  pairNode(db, CLUSTER_ID, nodeA, peer, 'Evt Peer');

  const srv = await createControlServer({
    db,
    identity: nodeA,
    clusterId: CLUSTER_ID,
    configPath: cfgPath,
    keepaliveIntervalMs: 100,
  });
  t.after(() => srv.close());

  const pollPromise = sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    reqPath: `/v1/events?mode=poll&sinceSeq=0&bootId=${encodeURIComponent(srv.instanceBootId)}&timeoutMs=5000`,
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeA.nodeId,
    controlEpoch: 1,
  });

  const ssePath = `/v1/events?mode=sse&sinceSeq=0&bootId=${encodeURIComponent(srv.instanceBootId)}`;
  const sseEnv = signEnvelope({
    method: 'GET',
    path: ssePath,
    rawBody: Buffer.alloc(0),
    senderNodeId: peer.nodeId,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeA.nodeId,
    controlEpoch: 1,
    privKeyPem: peer.privKeyPem,
  });
  const sseHandle = await pinnedHttpsStreamRequest({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    method: 'GET',
    path: ssePath,
    envelope: sseEnv,
    timeoutMs: 5000,
  });
  t.after(() => sseHandle.destroy());
  assert.equal(sseHandle.status, 200);

  let sseData = '';
  const sseClosed = new Promise((resolve) => {
    sseHandle.stream.on('data', (chunk) => {
      sseData += chunk.toString('utf8');
    });
    sseHandle.stream.on('end', () => resolve('end'));
    sseHandle.stream.on('close', () => resolve('close'));
    sseHandle.stream.on('error', () => resolve('error'));
  });

  // Trigger a real fence via a signed higher-epoch request (epoch 2).
  const dirB = makeTmpDir(t, 'gtd-eg-evt-b-');
  const nodeB = loadOrCreateNodeIdentity(dirB);
  const triggerRes = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 2,
  });
  assert.ok(triggerRes.status === 403 || triggerRes.status === 409);

  const pollRes = await Promise.race([
    pollPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('poll did not terminate on fence')), 1500)),
  ]);
  const sseDone = await Promise.race([
    sseClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('sse did not close on fence')), 1500)),
  ]);
  assert.ok(
    pollRes.status === 403 || pollRes.status === 409 || pollRes.body?.resync === true,
    `expected poll resync/close on fence, got ${pollRes.status} ${JSON.stringify(pollRes.body)}`
  );
  assert.ok(['end', 'close', 'error'].includes(sseDone));
  assert.ok(sseData.includes('resync') || sseDone === 'close' || sseDone === 'end');

  // After advancing epoch to 2 in DB, a poll signed with epoch 2 must be accepted against live epoch (not stale constructor value 1).
  db.conn
    .prepare("UPDATE cluster_state SET control_epoch = 2, max_known_epoch = 2, cluster_role = 'center', fenced_reason = '', conflict_json = '{}', fenced_at = NULL WHERE id = 1")
    .run();
  const liveEpochPoll = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    reqPath: `/v1/events?mode=poll&sinceSeq=0&bootId=${encodeURIComponent(srv.instanceBootId)}&timeoutMs=0`,
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeA.nodeId,
    controlEpoch: 2,
  });
  assert.equal(liveEpochPoll.status, 200);
  assert.equal(liveEpochPoll.body.ok, true);
});

test('Thin Client recovers smoothly via /v1/health when Control controlEpoch jumps > 16 (1 -> 25)', async (t) => {
  const dirA = makeTmpDir(t, 'gtd-eg-jmp-a-');
  const dirClient = makeTmpDir(t, 'gtd-eg-jmp-c-');
  const cfgPath = path.join(dirA, 'config.json');
  writeMinimalConfig(cfgPath);

  const nodeA = loadOrCreateNodeIdentity(dirA);
  const clientNode = loadOrCreateNodeIdentity(dirClient);
  const db = new DispatchDb(path.join(dirA, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: nodeA.nodeId });
  pairNode(db, CLUSTER_ID, nodeA, clientNode, 'Client');

  const srv = await createControlServer({ db, identity: nodeA, clusterId: CLUSTER_ID, configPath: cfgPath });
  t.after(() => srv.close());

  const client = createControlClient({
    identity: clientNode,
    centerNodeId: nodeA.nodeId,
    expectedPubKeyFp: nodeA.pubKeyFp,
    controlClient: { manualUrl: srv.url, expectedPubKeyFp: nodeA.pubKeyFp },
    hostId: 'antigravity',
    eventMode: 'poll',
    pollTimeoutMs: 50,
    heartbeatIntervalMs: 60_000,
  });
  t.after(() => client.stop());

  const initial = await client.start();
  assert.equal(initial.connectionState, 'online');
  assert.equal(initial.controlEpoch, 1);

  // Jump epoch by +24 (exceeds MAX_EPOCH_PROBE_ATTEMPTS = 16).
  db.conn.prepare('UPDATE cluster_state SET control_epoch = 25, max_known_epoch = 25 WHERE id = 1').run();

  const deadline = Date.now() + 3000;
  let syncedEpoch = 0;
  while (Date.now() < deadline) {
    const snap = client.getState();
    syncedEpoch = snap.controlEpoch;
    if (snap.connectionState === 'online' && syncedEpoch === 25) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  const finalState = client.getState();
  assert.equal(finalState.connectionState, 'online', `expected online after epoch jump 1->25, offlineReason=${finalState.offlineReason}`);
  assert.equal(finalState.controlEpoch, 25);
});

test('CLI dispatch control claim: monotonic takeover, explicit --max-known-epoch, invalid flag rejection, and no redundant designate alias', async (t) => {
  const dir = makeTmpDir(t, 'gtd-eg-cli-');
  const env = { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dir };

  const initRes = spawnSync(process.execPath, [BIN_PATH, 'control', 'init', '--data-dir', dir], {
    cwd: WORKTREE_ROOT,
    env,
    encoding: 'utf8',
  });
  assert.equal(initRes.status, 0, initRes.stderr);

  const dbPath = path.join(dir, 'dispatch.db');
  const db = new DispatchDb(dbPath);
  const identity = loadOrCreateNodeIdentity(dir);
  db.conn
    .prepare(
      `UPDATE cluster_state
          SET control_epoch = 5,
              max_known_epoch = 8,
              cluster_role = 'fenced_standby',
              fenced_reason = 'HIGHER_EPOCH',
              conflict_json = '{"remoteEpoch":8}',
              fenced_at = 123456
        WHERE id = 1`
    )
    .run();
  db.close();

  // Invalid --max-known-epoch must fail closed without mutating DB.
  for (const bad of ['-1', 'abc', '1.5']) {
    const badRes = spawnSync(
      process.execPath,
      [BIN_PATH, 'control', 'claim', '--data-dir', dir, '--max-known-epoch', bad],
      { cwd: WORKTREE_ROOT, env, encoding: 'utf8' }
    );
    assert.notEqual(badRes.status, 0, `expected non-zero exit for --max-known-epoch ${bad}`);
  }

  const verifyUntouched = new DispatchDb(dbPath);
  assert.equal(verifyUntouched.getClusterState().controlEpoch, 5);
  assert.equal(verifyUntouched.getClusterState().clusterRole, 'fenced_standby');
  verifyUntouched.close();

  // Claim without explicit flag -> max(5, 8) + 1 = 9
  const claim1 = spawnSync(
    process.execPath,
    [BIN_PATH, 'control', 'claim', '--data-dir', dir, '--reason', 'recover A'],
    { cwd: WORKTREE_ROOT, env, encoding: 'utf8' }
  );
  assert.equal(claim1.status, 0, claim1.stderr);
  const claim1Json = JSON.parse(claim1.stdout);
  assert.equal(claim1Json.controlEpoch, 9);
  assert.equal(claim1Json.maxKnownEpoch, 9);
  assert.equal(claim1Json.centerNodeId, identity.nodeId);
  assert.equal(claim1Json.clusterRole, 'center');

  // Claim with --max-known-epoch 20 -> 21
  const claim2 = spawnSync(
    process.execPath,
    [BIN_PATH, 'control', 'claim', '--data-dir', dir, '--max-known-epoch', '20', '--reason', 'jump'],
    { cwd: WORKTREE_ROOT, env, encoding: 'utf8' }
  );
  assert.equal(claim2.status, 0, claim2.stderr);
  const claim2Json = JSON.parse(claim2.stdout);
  assert.equal(claim2Json.controlEpoch, 21);
  assert.equal(claim2Json.maxKnownEpoch, 21);

  const verifyFinal = new DispatchDb(dbPath);
  try {
    const cs = verifyFinal.getClusterState();
    assert.equal(cs.controlEpoch, 21);
    assert.equal(cs.maxKnownEpoch, 21);
    assert.equal(cs.clusterRole, 'center');
    assert.equal(cs.fencedReason, '');
    assert.equal(cs.conflictJson, '{}');
    assert.equal(cs.fencedAt, null);
  } finally {
    verifyFinal.close();
  }

  // Non-goal guard: no redundant `control designate` alias.
  const helpRes = spawnSync(process.execPath, [BIN_PATH, 'control', '--help'], {
    cwd: WORKTREE_ROOT,
    env,
    encoding: 'utf8',
  });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /control claim/);
  assert.equal(/control designate/.test(helpRes.stdout), false);
});

test('Regression: split_brain_conflict preserves reason/conflictJson/fencedAt across HIGHER_EPOCH, and HIGHER_EPOCH is not downgraded by delayed SAME_EPOCH_CENTER_CONFLICT', async (t) => {
  const dirA = makeTmpDir(t, 'gtd-eg-reg-a-');
  const dirPeer = makeTmpDir(t, 'gtd-eg-reg-p-');
  const dirB = makeTmpDir(t, 'gtd-eg-reg-b-');
  const cfgPath = path.join(dirA, 'config.json');
  writeMinimalConfig(cfgPath);

  const nodeA = loadOrCreateNodeIdentity(dirA);
  const peer = loadOrCreateNodeIdentity(dirPeer);
  const nodeB = loadOrCreateNodeIdentity(dirB);
  const db = new DispatchDb(path.join(dirA, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: nodeA.nodeId });
  db.conn.prepare('UPDATE cluster_state SET control_epoch = 5, max_known_epoch = 5 WHERE id = 1').run();
  pairNode(db, CLUSTER_ID, nodeA, peer, 'Peer');

  let fenceNotifyCount = 0;
  const srv = await createControlServer({
    db,
    identity: nodeA,
    clusterId: CLUSTER_ID,
    configPath: cfgPath,
    onFenceChanged: () => {
      fenceNotifyCount += 1;
    },
  });
  t.after(() => srv.close());

  // Case A: split_brain_conflict followed by signed HIGHER_EPOCH=6 keeps split_brain diagnostics & fencedAt, raises maxKnownEpoch.
  db.recordSplitBrainConflict({
    reason: 'SPLIT_BRAIN_CONFLICT',
    maxKnownEpoch: 5,
    conflict: { remoteNodeId: nodeA.nodeId, remoteBootId: 'boot-clone', source: 'lan_beacon_probe' },
    nowMs: 2000,
  });

  const higherAfterSplit = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 6,
  });
  assert.ok(higherAfterSplit.status === 403 || higherAfterSplit.status === 409);

  const splitPreserved = getClusterState(db.conn);
  assert.equal(splitPreserved.clusterRole, 'split_brain_conflict');
  assert.equal(splitPreserved.fencedReason, 'SPLIT_BRAIN_CONFLICT');
  assert.equal(splitPreserved.fencedAt, 2000);
  assert.equal(splitPreserved.maxKnownEpoch, 6);
  assert.equal(JSON.parse(splitPreserved.conflictJson).remoteBootId, 'boot-clone');
  assert.equal(fenceNotifyCount, 1);

  // Repeated HIGHER_EPOCH=6 while maxKnownEpoch is already 6 must be idempotent and not re-fire onFenceChanged.
  const repeatSplitHigher = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 6,
  });
  assert.ok(repeatSplitHigher.status === 403 || repeatSplitHigher.status === 409);
  assert.equal(fenceNotifyCount, 1);
  assert.equal(getClusterState(db.conn).fencedAt, 2000);

  // Case B: HIGHER_EPOCH (maxKnownEpoch=6) followed by delayed SAME_EPOCH_CENTER_CONFLICT (epoch=5) keeps HIGHER_EPOCH.
  db.conn
    .prepare("UPDATE cluster_state SET cluster_role = 'center', fenced_reason = '', conflict_json = '{}', fenced_at = NULL, control_epoch = 5, max_known_epoch = 5 WHERE id = 1")
    .run();
  const higherRes = db.recordClusterFence({
    reason: 'HIGHER_EPOCH',
    maxKnownEpoch: 6,
    conflict: { remoteNodeId: nodeB.nodeId, remoteEpoch: 6, source: 'envelope' },
    nowMs: 3000,
  });
  assert.equal(higherRes.fencedReason, 'HIGHER_EPOCH');
  assert.equal(higherRes.maxKnownEpoch, 6);

  const delayedSameRes = await sendSignedWithOverrides({
    url: srv.url,
    expectedPubKeyFp: nodeA.pubKeyFp,
    sender: peer,
    targetNodeId: nodeA.nodeId,
    centerNodeId: nodeB.nodeId,
    controlEpoch: 5,
  });
  assert.equal(delayedSameRes.status, 403);
  const afterDelayedSame = getClusterState(db.conn);
  assert.equal(afterDelayedSame.clusterRole, 'fenced_standby');
  assert.equal(afterDelayedSame.fencedReason, 'HIGHER_EPOCH');
  assert.equal(afterDelayedSame.maxKnownEpoch, 6);
  assert.equal(afterDelayedSame.fencedAt, 3000);
  assert.equal(JSON.parse(afterDelayedSame.conflictJson).remoteEpoch, 6);

  // Hardening check: unsafe integer epoch (1e20) rejected by direct verifyEpochObservationEnvelope & evaluateEpochObservation,
  // and poll peer check returns 409 on CONTROL_FENCED.
  const { verifyEpochObservationEnvelope } = await import('../src/shared/cluster/envelope.mjs');
  const { evaluateEpochObservation } = await import('../src/shared/cluster/epoch-guard.mjs');
  assert.equal(
    verifyEpochObservationEnvelope(db.conn, {
      envelope: { proto: 1, senderNodeId: peer.nodeId, controlEpoch: 1e20 },
      method: 'GET',
      path: '/v1/state',
    }).code,
    'INVALID_CONTROL_EPOCH'
  );
  assert.equal(
    evaluateEpochObservation({
      localState: afterDelayedSame,
      incoming: { nodeId: peer.nodeId, controlEpoch: 1e20 },
      verified: true,
    }).action,
    'reject_invalid_epoch'
  );
});
