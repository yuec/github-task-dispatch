import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startControlDaemon } from '../src/control/daemon.mjs';
import {
  createControlEventBus,
  handleControlEventsRequest,
  isEventVisibleToPeer,
  publishDispatchQueued,
} from '../src/control/events.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest, pinnedHttpsStreamRequest } from '../src/control/tls-pin.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { createPairingVoucher, redeemPairingVoucher, signPairingProof } from '../src/shared/cluster/pairing.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { executeDispatchTarget } from '../src/shared/dispatcher.mjs';
import { createControlHost } from '../src/sidecar/control-host.mjs';
import { createSidecarRunner } from '../src/sidecar/daemon.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCOPE_A = 'github.com|default|acme/app';
const CONV_A = 'aaaaaaaa-1111-4222-8333-444444444444';
const CONV_B = 'bbbbbbbb-1111-4222-8333-444444444444';
const CONV_NEW = 'cccccccc-1111-4222-8333-444444444444';
const MIDDLE_DOT = '\u00b7';

function makeTmpDir(t, prefix = 'gtd-rdc-') {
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
  const nonce = `pair-${node.nodeId.slice(5)}-${tsMs}-${Math.random().toString(36).slice(2, 6)}`;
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

async function setupHarness(t, { withConfig = false } = {}) {
  const dir = makeTmpDir(t, 'gtd-rdc-harness-');
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  t.after(() => db.close());

  const center = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-rdc-center-'));
  const peerA = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-rdc-peer-a-'));
  const peerB = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-rdc-peer-b-'));
  const clusterState = db.initOrGetClusterState({ clusterId: 'cluster-281', centerNodeId: center.nodeId });
  pairNode(db, clusterState.clusterId, center, peerA, 'Peer-A');
  pairNode(db, clusterState.clusterId, center, peerB, 'Peer-B');

  const configPath = withConfig ? path.join(dir, 'config.json') : '';
  if (withConfig) {
    const cfg = createDefaultConfig();
    cfg.repos = [{ scopeKey: SCOPE_A, repo: 'acme/app', enabled: true }];
    saveConfig(cfg, configPath);
  }

  const server = await createControlServer({
    db,
    identity: center,
    clusterId: clusterState.clusterId,
    host: '127.0.0.1',
    port: 0,
    keepaliveIntervalMs: 5000,
    ...(configPath ? { configPath } : {}),
  });
  t.after(() => server.close());

  function signReq(node, method, reqPath, rawBody = Buffer.alloc(0)) {
    return signEnvelope({
      method,
      path: reqPath,
      rawBody,
      senderNodeId: node.nodeId,
      targetNodeId: center.nodeId,
      centerNodeId: center.nodeId,
      controlEpoch: db.getClusterState().controlEpoch,
      privKeyPem: node.privKeyPem,
    });
  }

  async function signedPost(node, reqPath, bodyObj) {
    const rawBody = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    return pinnedHttpsRequest({
      url: server.url,
      expectedPubKeyFp: server.pubKeyFp,
      method: 'POST',
      path: reqPath,
      body: rawBody,
      envelope: signReq(node, 'POST', reqPath, rawBody),
      timeoutMs: 3000,
    });
  }

  async function signedGet(node, reqPath, timeoutMs = 4000) {
    return pinnedHttpsRequest({
      url: server.url,
      expectedPubKeyFp: server.pubKeyFp,
      method: 'GET',
      path: reqPath,
      envelope: signReq(node, 'GET', reqPath),
      timeoutMs,
    });
  }

  return { dir, db, configPath, center, peerA, peerB, server, signReq, signedPost, signedGet };
}

function readSseUntil(streamResult, predicate, timeoutMs = 2000) {
  const stream = streamResult?.stream ?? streamResult?.response ?? streamResult;
  return new Promise((resolve, reject) => {
    const frames = [];
    let buf = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`SSE timeout waiting for predicate; got ${JSON.stringify(frames)}`));
    }, timeoutMs);
    function parseChunk(chunk) {
      buf += chunk.toString('utf8');
      let sep;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        if (!raw.trim()) continue;
        if (raw.startsWith(':')) {
          frames.push({ kind: 'comment', raw });
        } else {
          let event = 'message';
          let id = '';
          const dataLines = [];
          for (const line of raw.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('id:')) id = line.slice(3).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          let data = null;
          try {
            data = JSON.parse(dataLines.join('\n'));
          } catch {
            data = dataLines.join('\n');
          }
          frames.push({ kind: 'event', event, id, data });
        }
        if (predicate({ frames })) {
          cleanup();
          resolve({ frames });
          return;
        }
      }
    }
    function cleanup() {
      clearTimeout(timer);
      stream.removeListener('data', parseChunk);
    }
    stream.on('data', parseChunk);
  });
}

function seedPending(db, {
  eventKey,
  subscriptionId = 'sub:acme__app:worker',
  unit = 'Worker-A',
  routeMode = 'per-role',
  targetNodeId = '',
  targetHostId = 'codex',
  targetConversationId = '',
  number = 10,
  preOccupy = false,
  nowMs = Date.now(),
}) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId,
    scopeKey: SCOPE_A,
    gitHost: 'github.com',
    accountId: 'default',
    repo: 'acme/app',
    number,
    unit,
    slot: 'default',
    routeMode,
    targetNodeId,
    targetHostId,
    promptPreview: `Work on #${number} secret_token=tok-123`,
    nowMs,
  });
  db.updateDispatchStatus(
    eventKey,
    'pending_pane',
    { detail: 'queued', targetConversationId },
    nowMs
  );
  if (preOccupy) {
    db.acquireOccupancy({
      memberId: subscriptionId,
      subscriptionId,
      scopeKey: SCOPE_A,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/app',
      number,
      slot: 'default',
      conversationId: targetConversationId,
      deliveryId: '',
      unit,
      targetNodeId,
      targetHostId,
      nowMs,
    });
  }
}

test('AC-1: dispatch_queued audience filtering, minimal payload, flat-arg publish, and SSE/poll isolation', async (t) => {
  // 1. Direct event bus privacy & flat-arg stripping
  const bus = createControlEventBus({ instanceBootId: 'boot-ac1', centerNodeId: 'node:center0000000001' });
  t.after(() => bus.close());

  const flatEvt = bus.publish({
    type: 'dispatch_queued',
    audienceNodeId: 'node:peera00000000001',
    scopeKey: SCOPE_A,
    targetNodeId: 'node:peera00000000001',
    targetHostId: 'codex',
    routeMode: 'per-role',
    eventKey: 'evt:flat-1',
  });
  assert.equal(Object.prototype.hasOwnProperty.call(flatEvt.data, 'audienceNodeId'), false);
  assert.equal(JSON.stringify(flatEvt).includes('audienceNodeId'), false);
  assert.deepEqual(Object.keys(flatEvt).sort(), ['data', 'seq', 'tsMs', 'type']);
  assert.equal(isEventVisibleToPeer(flatEvt, 'node:peera00000000001'), true);
  assert.equal(isEventVisibleToPeer(flatEvt, 'node:peerb00000000002'), false);
  assert.equal(bus.getEventsSince({ sinceSeq: 0, viewerNodeId: 'node:peera00000000001' }).events.length, 1);
  assert.equal(bus.getEventsSince({ sinceSeq: 0, viewerNodeId: 'node:peerb00000000002' }).events.length, 0);

  // dispatch_queued with empty audienceNodeId is fail-closed invisible even if centerNodeId is empty
  const bareBus = createControlEventBus({ instanceBootId: 'boot-bare' });
  t.after(() => bareBus.close());
  const bareEvt = bareBus.publish({ type: 'dispatch_queued', data: { eventKey: 'evt:no-aud' } });
  assert.equal(isEventVisibleToPeer(bareEvt, 'node:peera00000000001'), false);

  // active-pane must never be published by publishDispatchQueued
  assert.equal(
    publishDispatchQueued(bus, { scopeKey: SCOPE_A, routeMode: 'active-pane', eventKey: 'evt:ap' }, 'node:center0000000001'),
    null
  );

  // 2. Live HTTPS SSE + long-poll isolation with dispatcher.mjs -> db.notifyDispatchQueued
  const { db, peerA, peerB, center, server, signReq, signedGet } = await setupHarness(t);
  db.setDispatchQueuedListener((evt) => {
    publishDispatchQueued(server.events, evt, center.nodeId);
  });

  const baseSeq = server.events.getLatestSeq();
  const acA = new AbortController();
  const acB = new AbortController();
  t.after(() => {
    acA.abort();
    acB.abort();
  });
  const ssePath = `/v1/events?bootId=${encodeURIComponent(server.instanceBootId)}&mode=sse&sinceSeq=${baseSeq}`;
  const sseA = await pinnedHttpsStreamRequest({
    url: server.url,
    expectedPubKeyFp: server.pubKeyFp,
    method: 'GET',
    path: ssePath,
    envelope: signReq(peerA, 'GET', ssePath),
    signal: acA.signal,
  });
  const sseB = await pinnedHttpsStreamRequest({
    url: server.url,
    expectedPubKeyFp: server.pubKeyFp,
    method: 'GET',
    path: ssePath,
    envelope: signReq(peerB, 'GET', ssePath),
    signal: acB.signal,
  });

  // Start long-poll on peerB (timeoutMs=600) -> publishing for peerA MUST NOT wake peerB early
  const pollBPath = `/v1/events?bootId=${encodeURIComponent(server.instanceBootId)}&mode=poll&sinceSeq=${baseSeq}&timeoutMs=600`;
  const pollBStartedAt = Date.now();
  const pollBPromise = signedGet(peerB, pollBPath, 3000);

  const waitSseA = readSseUntil(
    sseA,
    ({ frames }) => frames.some((f) => f.event === 'dispatch_queued' && f.data?.eventKey === 'evt:disp-peera'),
    2000
  );

  const cfg = createDefaultConfig();
  cfg.notifyDesktop = false;
  cfg.repos = [{ scopeKey: SCOPE_A, repo: 'acme/app', enabled: true }];
  const subRemote = {
    id: 'sub:acme__app:worker',
    scopeKey: SCOPE_A,
    repo: 'acme/app',
    unit: 'Worker-A',
    routeMode: 'per-role',
    conversationId: CONV_A,
    nodeId: peerA.nodeId,
    hostId: 'codex',
  };
  const nowBase = Date.now();
  await executeDispatchTarget(db, cfg, {
    subscription: subRemote,
    target: { status: 'ready', unit: 'Worker-A', slot: 'default', routeMode: 'per-role', conversationId: CONV_A, nodeId: peerA.nodeId, hostId: 'codex' },
    item: { repo: 'acme/app', scopeKey: SCOPE_A, number: 77, title: 'Secret Title', html_url: 'https://github.com/acme/app/issues/77' },
    eventKey: 'evt:disp-peera',
    controlNodeId: center.nodeId,
    nowMs: nowBase,
  });
  // active-pane and center-local must never reach peerA or peerB
  await executeDispatchTarget(db, cfg, {
    subscription: { ...subRemote, id: 'sub:ap', routeMode: 'active-pane', conversationId: '' },
    target: { status: 'ready', unit: 'Control', slot: 'default', routeMode: 'active-pane', nodeId: peerA.nodeId, hostId: 'codex' },
    item: { repo: 'acme/app', scopeKey: SCOPE_A, number: 78, title: 'AP Title' },
    eventKey: 'evt:disp-ap',
    controlNodeId: center.nodeId,
    nowMs: nowBase + 1,
  });
  await executeDispatchTarget(db, cfg, {
    subscription: { ...subRemote, id: 'sub:center', routeMode: 'ephemeral', nodeId: '', hostId: 'deepseek-harness' },
    target: { status: 'ready', unit: 'Worker-C', slot: 'default', routeMode: 'ephemeral', nodeId: '', hostId: 'deepseek-harness' },
    item: { repo: 'acme/app', scopeKey: SCOPE_A, number: 79, title: 'Center Title' },
    eventKey: 'evt:disp-center',
    controlNodeId: center.nodeId,
    nowMs: nowBase + 2,
  });

  const sseARes = await waitSseA;
  const dqFrame = sseARes.frames.find((f) => f.event === 'dispatch_queued');
  assert.ok(dqFrame);
  assert.equal(dqFrame.data.scopeKey, SCOPE_A);
  assert.equal(dqFrame.data.targetNodeId, peerA.nodeId);
  assert.equal(dqFrame.data.targetHostId, 'codex');
  assert.equal(dqFrame.data.routeMode, 'per-role');
  assert.equal(dqFrame.data.eventKey, 'evt:disp-peera');
  for (const forbidden of ['prompt', 'conversationId', 'title', 'audienceNodeId', 'Secret Title']) {
    assert.equal(Object.prototype.hasOwnProperty.call(dqFrame.data, forbidden), false, `must not expose ${forbidden}`);
    assert.equal(JSON.stringify(dqFrame.data).includes(forbidden), false);
  }
  assert.equal(db.getDispatchByEventKey('evt:disp-peera').target_conversation_id, CONV_A);
  assert.equal(db.getDispatchByEventKey('evt:disp-ap').target_conversation_id, '');
  assert.equal(db.getDispatchByEventKey('evt:disp-center').target_conversation_id, '');

  const pollBRes = await pollBPromise;
  const pollBElapsed = Date.now() - pollBStartedAt;
  assert.ok(pollBElapsed >= 450, `peerB long-poll must not wake early on peerA event (elapsed=${pollBElapsed}ms)`);
  assert.equal(pollBRes.status, 200);
  assert.deepEqual(pollBRes.body.events, []);

  // Verify peerB SSE received no dispatch_queued frames while peerA got only its own
  const bFrames = [];
  sseB.stream.on('data', (c) => bFrames.push(c.toString('utf8')));
  server.events.publish({ type: 'probe_after', data: { ok: true } });
  await readSseUntil(sseB, ({ frames }) => frames.some((f) => f.event === 'probe_after'), 2000);
  assert.equal(bFrames.join('').includes('dispatch_queued'), false);
  sseA.destroy?.();
  sseB.destroy?.();
});

test('AC-2 & AC-4: live config verification, pool historical match, ephemeral sessionId, and fail-closed rejection', async (t) => {
  const { db, configPath, peerA, peerB, server, signedPost } = await setupHarness(t, { withConfig: true });
  const nowBase = Date.now();

  const cfg = createDefaultConfig();
  cfg.repos = [{ scopeKey: SCOPE_A, repo: 'acme/app', enabled: true }];
  cfg.subscriptions = [
    {
      id: 'sub:per-role-a',
      scopeKey: SCOPE_A,
      repo: 'acme/app',
      unit: 'Worker-A',
      routeMode: 'per-role',
      conversationId: CONV_A,
      nodeId: peerA.nodeId,
      hostId: 'codex',
      enabled: true,
    },
    {
      id: 'sub:pool-a',
      scopeKey: SCOPE_A,
      repo: 'acme/app',
      unit: 'Worker-Pool',
      routeMode: 'pool',
      nodeId: peerA.nodeId,
      hostId: 'codex',
      enabled: true,
      poolMembers: [
        { memberId: 'm-a', unit: 'Worker-A', conversationId: CONV_A, nodeId: peerA.nodeId, hostId: 'codex', enabled: true },
        { memberId: 'm-b', unit: 'Worker-B', conversationId: CONV_B, nodeId: peerB.nodeId, hostId: 'codex', enabled: true },
      ],
    },
  ];
  saveConfig(cfg, configPath);

  // AC-4: invalid worker claims without conversationId
  for (const body of [
    { scopeKey: SCOPE_A, hostId: 'codex' },
    { scopeKey: SCOPE_A, hostId: 'codex', routeModes: [] },
    { scopeKey: SCOPE_A, hostId: 'codex', routeModes: ['active-pane'] },
    { scopeKey: SCOPE_A, hostId: 'codex', routeModes: ['per-role', 'active-pane'] },
    { scopeKey: SCOPE_A, hostId: 'codex', routeModes: ['per-role'], conversationId: 'bad conv!' },
  ]) {
    const res = await signedPost(peerA, '/v1/dispatches/claim', body);
    assert.equal(res.status, 400);
    assert.equal(res.body?.code, 'INVALID_CONVERSATION_ID');
  }

  // AC-2: per-role claim without conversationId returns verified targetConversationId & retryCount
  seedPending(db, {
    eventKey: 'evt:pr-ok',
    subscriptionId: 'sub:per-role-a',
    routeMode: 'per-role',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    number: 201,
    preOccupy: true,
    nowMs: nowBase,
  });
  // PeerB cannot steal PeerA's dispatch
  const stealRes = await signedPost(peerB, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A, hostId: 'codex', routeModes: ['pool', 'per-role', 'ephemeral'],
  });
  assert.equal(stealRes.status, 200);
  assert.equal(stealRes.body.dispatch, null);

  const claimPr = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A, hostId: 'codex', routeModes: ['pool', 'per-role', 'ephemeral'],
  });
  assert.equal(claimPr.status, 200);
  assert.equal(claimPr.body.dispatch.eventKey, 'evt:pr-ok');
  assert.equal(claimPr.body.dispatch.targetConversationId, CONV_A);
  assert.equal(claimPr.body.dispatch.retryCount, 0);

  // AC-4: invalid non-empty conversationId or sessionId on ack
  const badAckConv = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:pr-ok', deliveryId: claimPr.body.dispatch.deliveryId, hostId: 'codex',
    conversationId: 'bad conv!', status: 'sent',
  });
  assert.equal(badAckConv.status, 400);
  assert.equal(badAckConv.body?.code, 'INVALID_CONVERSATION_ID');

  const badAckSess = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:pr-ok', deliveryId: claimPr.body.dispatch.deliveryId, hostId: 'codex',
    conversationId: CONV_A, sessionId: 'bad sess!', status: 'sent',
  });
  assert.equal(badAckSess.status, 400);
  assert.equal(badAckSess.body?.code, 'INVALID_SESSION_ID');

  const okAckPr = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:pr-ok', deliveryId: claimPr.body.dispatch.deliveryId, hostId: 'codex',
    conversationId: CONV_A, status: 'sent',
  });
  assert.equal(okAckPr.status, 200);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 201 })[0].conversation_id, CONV_A);

  // AC-2: historical empty pool row with unique case-insensitive unit match resolves CONV_A and acks cleanly
  seedPending(db, {
    eventKey: 'evt:pool-hist',
    subscriptionId: 'sub:pool-a',
    unit: 'worker-a',
    routeMode: 'pool',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: '',
    number: 202,
    preOccupy: true,
    nowMs: nowBase + 1000,
  });
  const claimPoolHist = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A, hostId: 'codex', routeModes: ['pool'],
  });
  assert.equal(claimPoolHist.body.dispatch?.eventKey, 'evt:pool-hist');
  assert.equal(claimPoolHist.body.dispatch?.targetConversationId, CONV_A);
  const ackPoolHist = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:pool-hist', deliveryId: claimPoolHist.body.dispatch.deliveryId, hostId: 'codex',
    conversationId: CONV_A, status: 'sent',
  });
  assert.equal(ackPoolHist.status, 200);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 202 })[0].conversation_id, CONV_A);

  // AC-2: ephemeral claim + ack(sessionId) persists dispatch_log & worker_occupancy
  seedPending(db, {
    eventKey: 'evt:eph-ok',
    subscriptionId: 'sub:eph-a',
    routeMode: 'ephemeral',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: '',
    number: 203,
    preOccupy: true,
    nowMs: nowBase + 2000,
  });
  const claimEph = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A, hostId: 'codex', routeModes: ['ephemeral'],
  });
  assert.equal(claimEph.body.dispatch?.targetConversationId, '');
  const ackEph = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:eph-ok', deliveryId: claimEph.body.dispatch.deliveryId, hostId: 'codex',
    conversationId: '', sessionId: CONV_NEW, status: 'sent',
  });
  assert.equal(ackEph.status, 200);
  assert.equal(db.getDispatchByEventKey('evt:eph-ok').target_conversation_id, CONV_NEW);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 203 })[0].conversation_id, CONV_NEW);

  // AC-4: poisoned/rebound per-role + ambiguous pool fail-closed, settle failed, release occupancy, and skip to next valid task
  seedPending(db, {
    eventKey: 'evt:poison-rebound',
    subscriptionId: 'sub:per-role-a',
    routeMode: 'per-role',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_B, // mismatched live CONV_A!
    number: 204,
    preOccupy: true,
    nowMs: nowBase + 3000,
  });
  cfg.subscriptions.push({
    id: 'sub:pool-ambig',
    scopeKey: SCOPE_A,
    repo: 'acme/app',
    unit: 'AmbigPool',
    routeMode: 'pool',
    conversationId: CONV_A, // must never fall back to parent conversationId!
    nodeId: peerA.nodeId,
    hostId: 'codex',
    enabled: true,
    poolMembers: [
      { memberId: 'dup-1', unit: 'Worker-Dup', conversationId: CONV_A, nodeId: peerA.nodeId, hostId: 'codex', enabled: true },
      { memberId: 'dup-2', unit: 'Worker-Dup', conversationId: CONV_B, nodeId: peerA.nodeId, hostId: 'codex', enabled: true },
    ],
  });
  saveConfig(cfg, configPath);

  seedPending(db, {
    eventKey: 'evt:poison-ambig',
    subscriptionId: 'sub:pool-ambig',
    unit: 'Worker-Dup',
    routeMode: 'pool',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: '',
    number: 205,
    preOccupy: true,
    nowMs: nowBase + 3001,
  });
  seedPending(db, {
    eventKey: 'evt:valid-after-poison',
    subscriptionId: 'sub:per-role-a',
    routeMode: 'per-role',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    number: 206,
    preOccupy: true,
    nowMs: nowBase + 3002,
  });

  const seqBeforePoison = server.events.getLatestSeq();
  const skipClaim = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A, hostId: 'codex', routeModes: ['pool', 'per-role'],
  });
  assert.equal(skipClaim.status, 200);
  assert.equal(skipClaim.body.dispatch?.eventKey, 'evt:valid-after-poison');
  assert.equal(skipClaim.body.dispatch?.targetConversationId, CONV_A);
  assert.equal(db.getDispatchByEventKey('evt:poison-rebound').status, 'failed');
  assert.equal(db.getDispatchByEventKey('evt:poison-rebound').detail, 'target_binding_changed_or_missing');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 204 }).length, 0);
  assert.equal(db.getDispatchByEventKey('evt:poison-ambig').status, 'failed');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 205 }).length, 0);
  const ackedEvents = server.events.getEventsSince({ sinceSeq: seqBeforePoison }).events.filter((e) => e.type === 'dispatch_acked');
  assert.equal(ackedEvents.length, 2);
});

test('AC-3 & AC-5 & AC-6: reclaim snapshot preservation, retry-reset, historical empty failed ack, and ephemeral failed redaction', async (t) => {
  const { db, peerA, server, signedPost } = await setupHarness(t);
  const nowBase = Date.now();

  // 1. Stale reclaim on per-role preserves target_conversation_id and emits dispatch_queued when < maxRetries, clears on failed
  seedPending(db, {
    eventKey: 'evt:reclaim-pr',
    routeMode: 'per-role',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    number: 301,
    preOccupy: true,
    nowMs: nowBase,
  });
  const staleAt = Date.now() - 120_000;
  db.claimPendingPaneDispatch({
    scopeKey: SCOPE_A,
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    routeModes: ['per-role'],
    allowEmptyConversationId: true,
    nowMs: staleAt,
  });
  const seqBeforeReclaim = server.events.getLatestSeq();
  const reclaimedClaim = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A,
    hostId: 'codex',
    routeModes: ['per-role'],
  });
  assert.equal(reclaimedClaim.body.dispatch?.eventKey, 'evt:reclaim-pr');
  assert.equal(reclaimedClaim.body.dispatch?.targetConversationId, CONV_A);
  assert.equal(reclaimedClaim.body.dispatch?.retryCount, 1);
  const dqAfterReclaim = server.events.getEventsSince({ sinceSeq: seqBeforeReclaim }).events.filter((e) => e.type === 'dispatch_queued');
  assert.equal(dqAfterReclaim.length, 1);
  assert.equal(dqAfterReclaim[0].data.eventKey, 'evt:reclaim-pr');

  // Retry-reset via ack(success: false) preserves per-role target_conversation_id & emits dispatch_queued
  const seqBeforeRetryReset = server.events.getLatestSeq();
  const retryAck = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:reclaim-pr',
    deliveryId: reclaimedClaim.body.dispatch.deliveryId,
    hostId: 'codex',
    conversationId: CONV_A,
    success: false,
    detail: 'transient error',
  });
  assert.equal(retryAck.status, 200);
  assert.equal(retryAck.body.status, 'pending_pane');
  assert.equal(db.getDispatchByEventKey('evt:reclaim-pr').target_conversation_id, CONV_A);
  const dqAfterReset = server.events.getEventsSince({ sinceSeq: seqBeforeRetryReset }).events.filter((e) => e.type === 'dispatch_queued');
  assert.equal(dqAfterReset.length, 1);

  // Exceeding maxRetries -> failed, does NOT emit dispatch_queued
  const c3 = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A, hostId: 'codex', routeModes: ['per-role'],
  });
  const seqBeforeMax = server.events.getLatestSeq();
  const maxFail = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:reclaim-pr',
    deliveryId: c3.body.dispatch.deliveryId,
    hostId: 'codex',
    conversationId: CONV_A,
    success: false,
  });
  assert.equal(maxFail.body.status, 'failed');
  assert.equal(db.getDispatchByEventKey('evt:reclaim-pr').target_conversation_id, '');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 301 }).length, 0);
  assert.equal(
    server.events.getEventsSince({ sinceSeq: seqBeforeMax }).events.filter((e) => e.type === 'dispatch_queued').length,
    0
  );

  // 2. AC-5: historical empty per-role row allows ack({ status: 'failed', conversationId: '' }) with valid deliveryId+node+host, rejects 'sent'
  seedPending(db, {
    eventKey: 'evt:hist-empty-pr',
    routeMode: 'per-role',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: '',
    number: 302,
    preOccupy: true,
    nowMs: nowBase + 4000,
  });
  const histClaim = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A, hostId: 'codex', routeModes: ['per-role'],
  });
  assert.equal(histClaim.body.dispatch?.targetConversationId, '');
  const rejectSentEmpty = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:hist-empty-pr',
    deliveryId: histClaim.body.dispatch.deliveryId,
    hostId: 'codex',
    conversationId: '',
    status: 'sent',
  });
  assert.equal(rejectSentEmpty.status, 409);
  const rejectWrongDeliv = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:hist-empty-pr',
    deliveryId: 'wrong-delivery',
    hostId: 'codex',
    conversationId: '',
    status: 'failed',
  });
  assert.equal(rejectWrongDeliv.status, 409);
  const okFailedEmpty = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:hist-empty-pr',
    deliveryId: histClaim.body.dispatch.deliveryId,
    hostId: 'codex',
    conversationId: '',
    status: 'failed',
    detail: 'deadlock_cleared',
  });
  assert.equal(okFailedEmpty.status, 200);
  assert.equal(db.getDispatchByEventKey('evt:hist-empty-pr').status, 'failed');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 302 }).length, 0);

  // 3. AC-6: ephemeral + failed keeps target_conversation_id = '' and redacts sessionId from detail
  seedPending(db, {
    eventKey: 'evt:eph-fail',
    routeMode: 'ephemeral',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: '',
    number: 303,
    preOccupy: true,
    nowMs: nowBase + 5000,
  });
  const ephClaim = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_A, hostId: 'codex', routeModes: ['ephemeral'],
  });
  const ephFailAck = await signedPost(peerA, '/v1/dispatches/ack', {
    eventKey: 'evt:eph-fail',
    deliveryId: ephClaim.body.dispatch.deliveryId,
    hostId: 'codex',
    conversationId: '',
    sessionId: CONV_NEW,
    status: 'failed',
    detail: `send failed for session ${CONV_NEW}`,
  });
  assert.equal(ephFailAck.status, 200);
  const ephRow = db.getDispatchByEventKey('evt:eph-fail');
  assert.equal(ephRow.status, 'failed');
  assert.equal(ephRow.target_conversation_id, '');
  assert.equal(ephRow.detail.includes(CONV_NEW), false);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 303 }).length, 0);
});

test('AC-5: broken SSE socket write throws without interrupting other healthy SSE listeners', async (t) => {
  const dir = makeTmpDir(t, 'gtd-sse-err-');
  const db = new DispatchDb(path.join(dir, 'sse.db'));
  t.after(() => db.close());
  const center = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-sse-c-'));
  const peerA = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-sse-a-'));
  const peerB = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-sse-b-'));
  const cs = db.initOrGetClusterState({ clusterId: 'c-sse', centerNodeId: center.nodeId });
  pairNode(db, cs.clusterId, center, peerA, 'A');
  pairNode(db, cs.clusterId, center, peerB, 'B');

  const bus = createControlEventBus({ instanceBootId: 'boot-sse-err', centerNodeId: center.nodeId });
  t.after(() => bus.close());

  function makeMockReq() {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    return req;
  }
  function makeMockRes({ throwOnWrite = false } = {}) {
    const res = new EventEmitter();
    res.writableEnded = false;
    res.destroyed = false;
    res.chunks = [];
    res.endCalled = false;
    res.socketDestroyed = false;
    res.socket = {
      destroyed: false,
      destroy() {
        this.destroyed = true;
        res.socketDestroyed = true;
      },
    };
    res.setTimeout = () => {};
    res.writeHead = () => {};
    res.write = (chunk) => {
      if (throwOnWrite) throw new Error('EPIPE broken socket');
      res.chunks.push(String(chunk));
      return true;
    };
    res.end = () => {
      res.writableEnded = true;
      res.endCalled = true;
    };
    res.destroy = () => {
      res.destroyed = true;
    };
    return res;
  }

  const badRes = makeMockRes({ throwOnWrite: true });
  const goodRes = makeMockRes({ throwOnWrite: false });
  const reqBad = makeMockReq();
  const reqGood = makeMockReq();

  await handleControlEventsRequest(
    { req: reqBad, res: badRes, query: new URLSearchParams('mode=sse&sinceSeq=0'), conn: db.conn, senderNodeId: peerA.nodeId, clusterState: cs },
    bus,
    { keepaliveIntervalMs: 60_000, sendJson: () => {}, sendError: () => {} }
  );
  await handleControlEventsRequest(
    { req: reqGood, res: goodRes, query: new URLSearchParams('mode=sse&sinceSeq=0'), conn: db.conn, senderNodeId: peerB.nodeId, clusterState: cs },
    bus,
    { keepaliveIntervalMs: 60_000, sendJson: () => {}, sendError: () => {} }
  );

  bus.publish({ type: 'host_runtime', data: { hostId: 'codex' } });
  assert.equal(badRes.endCalled || badRes.socketDestroyed, true);
  assert.equal(goodRes.chunks.some((c) => c.includes('host_runtime')), true);

  reqGood.emit('close');
});

test('AC-6: control-host.publishEvent hot-restart & stop safety, daemon listener wiring/cleanup, and line/hygiene gates', async (t) => {
  const dir = makeTmpDir(t, 'gtd-ch-pub-');
  const db = new DispatchDb(path.join(dir, 'ch.db'));
  t.after(() => db.close());
  const cfgPath = path.join(dir, 'config.json');
  const saveCfg = (port) => {
    const cfg = createDefaultConfig();
    cfg.controlServer = { enabled: true, host: '127.0.0.1', port };
    saveConfig(cfg, cfgPath);
  };
  saveCfg(0);

  const host = createControlHost({
    getDbFn: () => db,
    getDataDirFn: () => dir,
    configPath: cfgPath,
    mode: 'standalone-control',
  });
  t.after(() => host.stop());

  // Before start -> safe no-op
  assert.equal(host.publishEvent({ type: 'noop_before' }), undefined);

  const r1 = await host.start();
  assert.equal(r1.started, true);
  const evt1 = host.publishEvent({ type: 'before_restart', data: { n: 1 } });
  assert.equal(evt1?.type, 'before_restart');
  const firstServer = r1.server;

  // Trigger hot-restart by changing port in config
  saveCfg(0);
  // Force tuple mismatch by editing config host to localhost
  const cfg2 = createDefaultConfig();
  cfg2.controlServer = { enabled: true, host: 'localhost', port: 0 };
  saveConfig(cfg2, cfgPath);
  const r2 = await host.syncWithConfig();
  assert.equal(r2.started, true);
  assert.notEqual(r2.server, firstServer);
  const evt2 = host.publishEvent({ type: 'after_restart', data: { n: 2 } });
  assert.equal(evt2?.type, 'after_restart');
  assert.equal(r2.server.events.getEventsSince({ sinceSeq: 0 }).events.some((e) => e.type === 'after_restart'), true);

  await host.stop();
  assert.equal(host.publishEvent({ type: 'after_stop' }), undefined);

  // Sidecar runner wires listener on start and clears to null on stop
  const published = [];
  const runner = createSidecarRunner({
    getDbFn: () => db,
    closeDbFn: () => {},
    loadConfigFn: () => cfg2,
    configPath: cfgPath,
    controlHost: { publishEvent: (e) => published.push(e) },
    runTickFn: async () => {},
    pollChannelsFn: async () => [],
    unrefTimers: true,
  });
  runner.start();
  db.notifyDispatchQueued({ scopeKey: SCOPE_A, targetNodeId: 'node:a000000000000001', targetHostId: 'codex', routeMode: 'per-role', eventKey: 'ev:r1' });
  assert.equal(published.length, 1);
  assert.equal(published[0].type, 'dispatch_queued');
  await runner.stop({ closeDb: false });
  db.notifyDispatchQueued({ scopeKey: SCOPE_A, targetNodeId: 'node:a000000000000001', targetHostId: 'codex', routeMode: 'per-role', eventKey: 'ev:r2' });
  assert.equal(published.length, 1, 'listener must be cleared to null after stop');

  // Standalone control daemon clears listener on startup failure
  const failDir = makeTmpDir(t, 'gtd-ctrl-fail-');
  const failDb = new DispatchDb(path.join(failDir, 'fail.db'));
  t.after(() => failDb.close());
  const failCfgPath = path.join(failDir, 'config.json');
  saveConfig(createDefaultConfig(), failCfgPath);
  await assert.rejects(() =>
    startControlDaemon({
      dataDir: failDir,
      configPath: failCfgPath,
      getDbFn: () => failDb,
      closeDbFn: () => {},
      createRunnerFn: () => ({
        start() {
          throw new Error('runner_boom');
        },
        async stop() {},
      }),
      acquireLockFn: () => ({ acquired: true }),
      releaseLockFn: () => {},
      host: '127.0.0.1',
      port: 0,
    })
  );
  // Listener was cleared on exception (no throw when notifying)
  failDb.notifyDispatchQueued({ scopeKey: SCOPE_A, routeMode: 'per-role', eventKey: 'ev:after-fail' });

  // Line budget and zero U+00B7 hygiene assertions
  const lineCount = (rel) =>
    fs.readFileSync(path.join(WORKTREE_ROOT, rel), 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).length;
  assert.ok(lineCount('src/control/server.mjs') <= 800, `server.mjs lines=${lineCount('src/control/server.mjs')}`);
  assert.ok(lineCount('src/shared/dispatcher.mjs') <= 800, `dispatcher.mjs lines=${lineCount('src/shared/dispatcher.mjs')}`);
  assert.ok(lineCount('src/sidecar/daemon.mjs') <= 1051, `daemon.mjs lines=${lineCount('src/sidecar/daemon.mjs')}`);
  for (const rel of [
    'src/control/server.mjs',
    'src/control/events.mjs',
    'src/control/daemon.mjs',
    'src/shared/dispatcher.mjs',
    'src/shared/dispatch-routing.mjs',
    'src/shared/db.mjs',
    'src/shared/db/pane-dispatch.mjs',
    'src/sidecar/control-host.mjs',
    'src/sidecar/daemon.mjs',
    'test/remote-dispatch-contract.test.mjs',
  ]) {
    assert.equal(fs.readFileSync(path.join(WORKTREE_ROOT, rel), 'utf8').includes(MIDDLE_DOT), false, `${rel} contains U+00B7`);
  }
});
