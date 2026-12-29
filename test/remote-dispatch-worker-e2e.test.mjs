import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createControlClient } from '../src/client/control-client.mjs';
import {
  DEFAULT_BACKOFF_STEPS_MS,
  DEFAULT_FALLBACK_SCAN_MS,
  buildEphemeralTitle,
  createRemoteDispatchWorker,
  sanitizeWorkerDetail,
} from '../src/client/remote-dispatch-worker.mjs';
import { publishDispatchQueued } from '../src/control/events.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { buildClientUiState } from '../src/server/client-state.mjs';
import { detachActiveThinClient, resolveThinClientState } from '../src/server/thin-client-runtime.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { createPairingVoucher, redeemPairingVoucher, signPairingProof } from '../src/shared/cluster/pairing.mjs';
import { createDefaultConfig, loadConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { antigravityAdapter } from '../src/shared/hosts/adapters/antigravity-adapter.mjs';
import { deepseekHarnessAdapter } from '../src/shared/hosts/adapters/deepseek-harness-adapter.mjs';
import { listHostAdapters } from '../src/shared/hosts/index.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCOPE_A = 'github.com|default|acme/app';
const SCOPE_B = 'github.com|default|acme/backend';
const CONV_A = 'aaaaaaaa-1111-4222-8333-444444444444';
const CONV_B = 'bbbbbbbb-1111-4222-8333-444444444444';
const CONV_NEW = 'cccccccc-1111-4222-8333-444444444444';
const MIDDLE_DOT = '\u00b7';

function makeTmpDir(t, prefix = 'gtd-rdw-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lineCount(relPath) {
  const raw = fs.readFileSync(path.join(WORKTREE_ROOT, relPath), 'utf8');
  return raw ? raw.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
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

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function seedPending(db, {
  eventKey,
  subscriptionId = 'sub:acme__app:worker',
  scopeKey = SCOPE_A,
  repo = 'acme/app',
  unit = 'Worker-A',
  slot = 'default',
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
    scopeKey,
    gitHost: 'github.com',
    accountId: 'default',
    repo,
    number,
    unit,
    slot,
    routeMode,
    targetNodeId,
    targetHostId,
    promptPreview: `Work on ${repo}#${number}`,
    nowMs,
  });
  db.updateDispatchStatus(eventKey, 'pending_pane', { detail: 'queued', targetConversationId }, nowMs);
  if (preOccupy) {
    db.acquireOccupancy({
      memberId: subscriptionId,
      subscriptionId,
      scopeKey,
      gitHost: 'github.com',
      accountId: 'default',
      repo,
      number,
      slot,
      conversationId: targetConversationId,
      deliveryId: '',
      unit,
      targetNodeId,
      targetHostId,
      nowMs,
    });
  }
}

async function setupCluster(t, { repos = [{ scopeKey: SCOPE_A, repo: 'acme/app', enabled: true }], subscriptions = null } = {}) {
  const dir = makeTmpDir(t, 'gtd-rdw-cluster-');
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  t.after(() => db.close());

  const center = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-rdw-center-'));
  const peerA = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-rdw-peera-'));
  const peerB = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-rdw-peerb-'));
  const clusterState = db.initOrGetClusterState({ clusterId: 'cluster-282', centerNodeId: center.nodeId });
  pairNode(db, clusterState.clusterId, center, peerA, 'Peer-A');
  pairNode(db, clusterState.clusterId, center, peerB, 'Peer-B');

  const configPath = path.join(dir, 'config.json');
  const cfg = createDefaultConfig();
  cfg.repos = repos;
  cfg.subscriptions = Array.isArray(subscriptions)
    ? subscriptions
    : [
        {
          id: 'sub:acme__app:worker',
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
          id: 'sub:acme__app:worker-ag',
          scopeKey: SCOPE_A,
          repo: 'acme/app',
          unit: 'Worker-AG',
          routeMode: 'per-role',
          conversationId: CONV_A,
          nodeId: peerA.nodeId,
          hostId: 'antigravity',
          enabled: true,
        },
        {
          id: 'sub:acme__app:worker-b',
          scopeKey: SCOPE_A,
          repo: 'acme/app',
          unit: 'Worker-B',
          routeMode: 'per-role',
          conversationId: CONV_B,
          nodeId: peerB.nodeId,
          hostId: 'antigravity',
          enabled: true,
        },
        {
          id: 'ch:ctrl-app',
          scopeKey: SCOPE_A,
          repo: 'acme/app',
          unit: 'Control-Ch',
          routeMode: 'pool',
          nodeId: peerA.nodeId,
          hostId: 'antigravity',
          enabled: true,
          poolMembers: [
            { memberId: 'm-ch', unit: 'Control-Ch', conversationId: CONV_B, nodeId: peerA.nodeId, hostId: 'antigravity', enabled: true },
          ],
        },
        {
          id: 'sub:acme__app:eph0',
          scopeKey: SCOPE_A,
          repo: 'acme/app',
          unit: 'Worker-E',
          routeMode: 'ephemeral',
          nodeId: peerA.nodeId,
          hostId: 'antigravity',
          enabled: true,
        },
        {
          id: 'sub:acme__app:eph77',
          scopeKey: SCOPE_A,
          repo: 'acme/app',
          unit: 'Worker-F',
          routeMode: 'ephemeral',
          nodeId: peerA.nodeId,
          hostId: 'antigravity',
          enabled: true,
        },
        {
          id: 'sub:acme__backend:worker',
          scopeKey: SCOPE_B,
          repo: 'acme/backend',
          unit: 'Worker-A',
          routeMode: 'per-role',
          conversationId: CONV_B,
          nodeId: peerA.nodeId,
          hostId: 'codex',
          enabled: true,
        },
      ];
  saveConfig(cfg, configPath);

  const server = await createControlServer({
    db,
    identity: center,
    clusterId: clusterState.clusterId,
    host: '127.0.0.1',
    port: 0,
    keepaliveIntervalMs: 5000,
    configPath,
  });
  t.after(() => server.close());

  db.setDispatchQueuedListener((evt) => {
    publishDispatchQueued(server.events, evt, center.nodeId);
  });

  function makeMockCliAdapter(hostId, calls, { sendStatus = 'sent', createSessionId = CONV_NEW, failWith = null } = {}) {
    return {
      id: hostId,
      name: `Mock ${hostId}`,
      capabilities: {
        dispatchTransport: 'cli-session',
        livenessProbe: 'api',
        uiSurface: 'mcp-apps-sidebar',
        lifecycleHooks: 'none',
        sidecarHost: 'managed-child',
        sidecarControl: 'panel-managed',
        receiptProbe: 'none',
        replyRelay: 'none',
        sessionCleanup: 'archive-and-delete',
      },
      getRuntimeStatus: () => ({ id: hostId, found: true, available: true, bin: `/mock/${hostId}` }),
      async sendMessage(args) {
        calls.push({ op: 'sendMessage', hostId, ...args });
        if (failWith) throw typeof failWith === 'function' ? failWith(args) : failWith;
        return { status: sendStatus, stdout: 'ok', stderr: '' };
      },
      async createSession(args) {
        calls.push({ op: 'createSession', hostId, ...args });
        if (failWith) throw typeof failWith === 'function' ? failWith(args) : failWith;
        return { status: sendStatus, sessionId: createSessionId, stdout: createSessionId, stderr: '' };
      },
    };
  }

  return { dir, db, configPath, center, peerA, peerB, server, makeMockCliAdapter };
}

test('AC-1: strict target exclusivity, local dispatch_queued double-check, and manual createControlClient non-auto-pull', async (t) => {
  const { db, center, peerA, peerB, server, makeMockCliAdapter } = await setupCluster(t);
  const callsA = [];
  const callsB = [];
  const adapterA = makeMockCliAdapter('codex', callsA);
  const adapterB = makeMockCliAdapter('antigravity', callsB);

  const clientA = createControlClient({
    identity: peerA,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: server.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp },
    hostAdapter: adapterA,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  const clientB = createControlClient({
    identity: peerB,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: server.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp },
    hostAdapter: adapterB,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  // Extra bare client without worker: verify direct createControlClient() never auto-claims
  const bareClientA = createControlClient({
    identity: peerA,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: server.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp },
    hostAdapter: adapterA,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  t.after(() => {
    clientA.stop();
    clientB.stop();
    bareClientA.stop();
  });

  // Seed dispatches before starting: one for peerA/codex, one for peerB/antigravity, one for center/antigravity
  seedPending(db, { eventKey: 'evt:a1', subscriptionId: 'sub:acme__app:worker', targetNodeId: peerA.nodeId, targetHostId: 'codex', targetConversationId: CONV_A, number: 11 });
  seedPending(db, { eventKey: 'evt:b1', subscriptionId: 'sub:acme__app:worker-b', targetNodeId: peerB.nodeId, targetHostId: 'antigravity', targetConversationId: CONV_B, number: 12 });
  seedPending(db, { eventKey: 'evt:c1', subscriptionId: 'sub:acme__app:worker', targetNodeId: center.nodeId, targetHostId: 'antigravity', targetConversationId: CONV_A, number: 13 });

  // Bare client starts first without worker: zero claims must occur
  await bareClientA.start();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(db.getDispatchByEventKey('evt:a1').status, 'pending_pane', 'createControlClient alone must not auto-claim');
  bareClientA.stop();

  const workerA = createRemoteDispatchWorker({ client: clientA, hostAdapter: adapterA, identity: peerA, fallbackScanIntervalMs: 0 });
  const workerB = createRemoteDispatchWorker({ client: clientB, hostAdapter: adapterB, identity: peerB, fallbackScanIntervalMs: 0 });
  t.after(() => {
    workerA.stop();
    workerB.stop();
  });

  let onlineEventsA = 0;
  clientA.subscribeEvents((e) => {
    if (e.type === 'control_online') onlineEventsA += 1;
  });

  workerA.start();
  workerB.start();
  await clientA.start();
  await clientB.start();

  assert.equal(onlineEventsA, 1, 'control-client must emit control_online on connect');

  await waitFor(() =>
    db.getDispatchByEventKey('evt:a1')?.status === 'sent' &&
    db.getDispatchByEventKey('evt:b1')?.status === 'sent'
  );

  assert.equal(callsA.length, 1);
  assert.equal(callsA[0].conversationId, CONV_A);
  assert.equal(callsB.length, 1);
  assert.equal(callsB[0].conversationId, CONV_B);
  // Center-targeted dispatch remains untouched by remote Thin Clients
  assert.equal(db.getDispatchByEventKey('evt:c1').status, 'pending_pane');

  // Local double-check: mismatched targetNodeId or targetHostId dispatch_queued triggers zero claims
  let bClaimedDuringMismatch = false;
  let stubEmit = null;
  const stubClientB = {
    getState: () => ({ connectionState: 'online', localNodeId: peerB.nodeId, configuredScopeKeys: [SCOPE_A] }),
    subscribeEvents: (fn) => {
      stubEmit = fn;
      return () => { stubEmit = null; };
    },
    async claimPendingDispatch() {
      bClaimedDuringMismatch = true;
      return { dispatch: null, dispatches: [] };
    },
    async ackPendingDispatch() {
      return { ok: true };
    },
  };
  const mismatchWorker = createRemoteDispatchWorker({ client: stubClientB, hostAdapter: adapterB, identity: peerB, fallbackScanIntervalMs: 0 });
  mismatchWorker.start();
  await new Promise((r) => setTimeout(r, 30));
  bClaimedDuringMismatch = false; // ignore initial online catch-up scan
  stubEmit({ type: 'dispatch_queued', data: { scopeKey: SCOPE_A, targetNodeId: peerA.nodeId, targetHostId: 'antigravity', routeMode: 'per-role' } });
  stubEmit({ type: 'dispatch_queued', data: { scopeKey: SCOPE_A, targetNodeId: peerB.nodeId, targetHostId: 'codex', routeMode: 'per-role' } });
  stubEmit({ type: 'dispatch_queued', data: { scopeKey: SCOPE_A, targetNodeId: peerB.nodeId, targetHostId: 'antigravity', routeMode: 'active-pane' } });
  await new Promise((r) => setTimeout(r, 50));
  mismatchWorker.stop();
  assert.equal(bClaimedDuringMismatch, false, 'mismatched targetNodeId/targetHostId/active-pane must fail local double-check');
});

test('AC-2: SSE dispatch_queued wakeup executes per-role, pool channel (number=0), and ephemeral with mock execFn + sessionId DB backfill', async (t) => {
  const { db, center, peerA, server } = await setupCluster(t);
  const execCalls = [];
  const mockExecFn = async (bin, args, opts) => {
    execCalls.push({ bin, args, opts });
    if (args[0] === 'new-conversation') {
      return { stdout: `Conversation ID: ${CONV_NEW}\n`, stderr: '' };
    }
    return { stdout: 'ok', stderr: '' };
  };

  const client = createControlClient({
    identity: peerA,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: server.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp },
    hostAdapter: antigravityAdapter,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  const worker = createRemoteDispatchWorker({
    client,
    hostAdapter: antigravityAdapter,
    identity: peerA,
    env: { ...process.env, GITHUB_TASK_DISPATCH_AGENTAPI_BIN: process.execPath },
    execFn: mockExecFn,
    fallbackScanIntervalMs: 0,
  });
  t.after(() => {
    worker.stop();
    client.stop();
  });

  worker.start();
  await client.start();

  // 1. per-role
  seedPending(db, {
    eventKey: 'evt:per-role-1',
    subscriptionId: 'sub:acme__app:worker-ag',
    unit: 'Worker-AG',
    routeMode: 'per-role',
    targetNodeId: peerA.nodeId,
    targetHostId: 'antigravity',
    targetConversationId: CONV_A,
    number: 42,
  });
  // 2. pool Control Channel (number = 0, slot = 'channel')
  seedPending(db, {
    eventKey: 'evt:pool-ch-1',
    subscriptionId: 'ch:ctrl-app',
    unit: 'Control-Ch',
    slot: 'channel',
    routeMode: 'pool',
    targetNodeId: peerA.nodeId,
    targetHostId: 'antigravity',
    targetConversationId: CONV_B,
    number: 0,
  });
  // 3. ephemeral number = 0 (no #0!) and number = 77 + preOccupy occupancy backfill
  seedPending(db, {
    eventKey: 'evt:eph-0',
    subscriptionId: 'sub:acme__app:eph0',
    unit: 'Worker-E',
    routeMode: 'ephemeral',
    targetNodeId: peerA.nodeId,
    targetHostId: 'antigravity',
    targetConversationId: '',
    number: 0,
  });
  seedPending(db, {
    eventKey: 'evt:eph-77',
    subscriptionId: 'sub:acme__app:eph77',
    unit: 'Worker-F',
    routeMode: 'ephemeral',
    targetNodeId: peerA.nodeId,
    targetHostId: 'antigravity',
    targetConversationId: '',
    number: 77,
    preOccupy: true,
  });

  await waitFor(() =>
    ['evt:per-role-1', 'evt:pool-ch-1', 'evt:eph-0', 'evt:eph-77'].every(
      (k) => db.getDispatchByEventKey(k)?.status === 'sent'
    )
  );

  assert.equal(execCalls.length, 4);
  assert.equal(execCalls[0].args[0], 'send-message');
  assert.ok(execCalls[0].args.includes(CONV_A));
  assert.equal(execCalls[1].args[0], 'send-message');
  assert.ok(execCalls[1].args.includes(CONV_B));
  assert.equal(execCalls[2].args[0], 'new-conversation');
  assert.ok(execCalls[2].args.includes('--title=[Worker-E] acme/app'), 'number=0 ephemeral must not have #0');
  assert.equal(execCalls[3].args[0], 'new-conversation');
  assert.ok(execCalls[3].args.includes('--title=[Worker-F] acme/app#77'));

  assert.equal(db.getDispatchByEventKey('evt:eph-77').target_conversation_id, CONV_NEW);
  const occ = db.conn
    .prepare('SELECT conversation_id, delivery_id FROM worker_occupancy WHERE subscription_id = ? AND number = 77')
    .get('sub:acme__app:eph77');
  assert.equal(occ?.conversation_id, CONV_NEW, 'worker_occupancy.conversation_id must backfill ephemeral sessionId');
  assert.ok(occ?.delivery_id, 'worker_occupancy.delivery_id must be stamped');
  assert.equal(buildEphemeralTitle({ unit: 'W', repo: 'a/b', number: 0 }), '[W] a/b');
  assert.equal(buildEphemeralTitle({ unit: 'W', repo: 'a/b', number: 5 }), '[W] a/b#5');
});

test('AC-3: fallback scan picks up cross-process pending_pane without SSE event, and scope_updated/resync picks up new repo', async (t) => {
  const { db, configPath, center, peerA, server, makeMockCliAdapter } = await setupCluster(t);
  const calls = [];
  const adapter = makeMockCliAdapter('codex', calls);

  // Temporarily detach listener to simulate external CLI process writing pending_pane with no in-memory SSE event
  db.setDispatchQueuedListener(null);

  const client = createControlClient({
    identity: peerA,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: server.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp },
    hostAdapter: adapter,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  const worker = createRemoteDispatchWorker({
    client,
    hostAdapter: adapter,
    identity: peerA,
    fallbackScanIntervalMs: 60,
  });
  t.after(() => {
    worker.stop();
    client.stop();
  });

  worker.start();
  await client.start();

  seedPending(db, {
    eventKey: 'evt:cli-cross-proc',
    scopeKey: SCOPE_A,
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    number: 21,
  });

  await waitFor(() => db.getDispatchByEventKey('evt:cli-cross-proc')?.status === 'sent');
  assert.equal(calls.length, 1);

  // Add SCOPE_B to config and emit scope_updated; worker must refresh configuredScopeKeys and drain SCOPE_B
  const nextCfg = loadConfig(configPath);
  nextCfg.repos.push({ scopeKey: SCOPE_B, repo: 'acme/backend', enabled: true });
  saveConfig(nextCfg, configPath);

  seedPending(db, {
    eventKey: 'evt:new-repo-b',
    subscriptionId: 'sub:acme__backend:worker',
    scopeKey: SCOPE_B,
    repo: 'acme/backend',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_B,
    number: 33,
  });
  server.events.publish({ type: 'scope_updated', data: { scopeKey: SCOPE_B } });

  await waitFor(() => db.getDispatchByEventKey('evt:new-repo-b')?.status === 'sent');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].conversationId, CONV_B);
});

test('AC-4: concurrent dedup, redacted throw->failed ack, transient ack retry without failed, 409 ACK_REJECTED drop, recovering, and missing targetConversationId fail-closed', async (t) => {
  const { db, center, peerA, server, makeMockCliAdapter } = await setupCluster(t);

  // 1. Two concurrent clients on same peerA node + burst duplicate dispatch_queued -> executes strictly once
  const sharedCalls = [];
  const adapter1 = makeMockCliAdapter('codex', sharedCalls);
  const adapter2 = makeMockCliAdapter('codex', sharedCalls);
  const c1 = createControlClient({
    identity: peerA,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: server.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp },
    hostAdapter: adapter1,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  const c2 = createControlClient({
    identity: peerA,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: server.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp },
    hostAdapter: adapter2,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  const w1 = createRemoteDispatchWorker({ client: c1, hostAdapter: adapter1, identity: peerA, fallbackScanIntervalMs: 0 });
  const w2 = createRemoteDispatchWorker({ client: c2, hostAdapter: adapter2, identity: peerA, fallbackScanIntervalMs: 0 });
  t.after(() => {
    w1.stop();
    w2.stop();
    c1.stop();
    c2.stop();
  });
  w1.start();
  w2.start();
  await Promise.all([c1.start(), c2.start()]);

  seedPending(db, {
    eventKey: 'evt:dedup-1',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    number: 51,
  });
  // Burst duplicate dispatch_queued notifications
  for (let i = 0; i < 4; i += 1) {
    publishDispatchQueued(server.events, {
      scopeKey: SCOPE_A,
      targetNodeId: peerA.nodeId,
      targetHostId: 'codex',
      routeMode: 'per-role',
      eventKey: 'evt:dedup-1',
    }, center.nodeId);
  }
  await waitFor(() => db.getDispatchByEventKey('evt:dedup-1')?.status === 'sent');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(sharedCalls.length, 1, 'duplicate concurrent workers/bursts must execute at most once');

  // 2. hostAdapter throws secret + local absolute path -> redacted failed ack (not stuck in pane_claimed) + recovering=true when retryCount>0
  const errCalls = [];
  const leakPath = path.join(os.homedir(), 'secret-workspace', 'key.pem');
  const failingAdapter = makeMockCliAdapter('codex', errCalls, {
    failWith: () => new Error(`CLI failed token=ghp_superSecret123456 Authorization: Bearer bearer99999 at ${leakPath}`),
  });
  const cFail = createControlClient({
    identity: peerA,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: server.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp },
    hostAdapter: failingAdapter,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  const wFail = createRemoteDispatchWorker({
    client: cFail,
    hostAdapter: failingAdapter,
    identity: peerA,
    fallbackScanIntervalMs: 0,
    backoffStepsMs: [20, 40, 80, 120],
  });
  t.after(() => {
    wFail.stop();
    cFail.stop();
  });
  wFail.start();
  await cFail.start();

  seedPending(db, {
    eventKey: 'evt:err-redact',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    number: 52,
    preOccupy: true,
  });
  db.conn.prepare('UPDATE dispatch_log SET retry_count = 2 WHERE event_key = ?').run('evt:err-redact');

  await waitFor(() => db.getDispatchByEventKey('evt:err-redact')?.status === 'failed');
  const errRow = db.getDispatchByEventKey('evt:err-redact');
  assert.equal(errCalls[0].recovering, true, 'retryCount > 0 must pass recovering: true');
  assert.equal(errRow.detail.includes('ghp_superSecret123456'), false);
  assert.equal(errRow.detail.includes('bearer99999'), false);
  assert.equal(errRow.detail.includes(os.homedir()), false);
  assert.match(errRow.detail, /\[REDACTED_TOKEN\]/);
  assert.match(errRow.detail, /\[REDACTED_PATH\]/);
  const releasedOcc = db.conn.prepare('SELECT * FROM worker_occupancy WHERE number = 52').get();
  assert.equal(releasedOcc, undefined, 'failed ack must release occupancy');
  wFail.stop();
  cFail.stop();
  w1.stop();
  w2.stop();
  c1.stop();
  c2.stop();

  // 3. Transient ack failure preserves original status (never sends failed) + 409 ACK_REJECTED drops + missing targetConversationId fail-closed
  assert.deepEqual([...DEFAULT_BACKOFF_STEPS_MS], [1000, 2000, 5000, 15_000]);
  assert.equal(DEFAULT_FALLBACK_SCAN_MS, 30_000);
  const redactedUnit = sanitizeWorkerDetail(`Bearer abc123456 ${os.tmpdir()}/foo.txt`);
  assert.equal(redactedUnit.includes(os.tmpdir()), false);

  const syntheticAcks = [];
  const syntheticSends = [];
  let ackAttempts = 0;
  let queuedDispatches = [
    { eventKey: 'e:missing-conv', deliveryId: 'd1', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: '', retryCount: 0, prompt: 'p1', modelRequested: 'inherit' },
    { eventKey: 'e:transient', deliveryId: 'd2', scopeKey: SCOPE_A, routeMode: 'pool', targetConversationId: CONV_B, retryCount: 0, prompt: 'p2', modelRequested: 'inherit' },
  ];
  let listener = null;
  const syntheticClient = {
    getState: () => ({ connectionState: 'online', localNodeId: peerA.nodeId, configuredScopeKeys: [SCOPE_A] }),
    subscribeEvents: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    async claimPendingDispatch() {
      const next = queuedDispatches.shift() || null;
      return { dispatch: next, dispatches: next ? [next] : [] };
    },
    async ackPendingDispatch(payload) {
      syntheticAcks.push(payload);
      if (payload.eventKey === 'e:transient') {
        ackAttempts += 1;
        if (ackAttempts <= 2) throw new Error('ECONNRESET');
      }
      if (payload.eventKey === 'e:409') {
        const err = new Error('ACK_REJECTED');
        err.code = 'ACK_REJECTED';
        err.status = 409;
        throw err;
      }
      return { ok: true };
    },
  };
  const syntheticAdapter = {
    id: 'codex',
    capabilities: { dispatchTransport: 'cli-session' },
    async sendMessage(args) {
      syntheticSends.push(args);
      return { status: 'started' };
    },
    async createSession() {
      return { status: 'sent', sessionId: CONV_NEW };
    },
  };
  const synWorker = createRemoteDispatchWorker({
    client: syntheticClient,
    hostAdapter: syntheticAdapter,
    identity: peerA,
    fallbackScanIntervalMs: 0,
    backoffStepsMs: [15, 30, 60, 120],
  });
  t.after(() => synWorker.stop());
  synWorker.start();

  await waitFor(() => ackAttempts >= 3 && synWorker.getStatus().pendingAckCount === 0);
  assert.equal(syntheticSends.length, 1, 'missing targetConversationId must NOT call sendMessage');
  assert.equal(syntheticSends[0].recovering, false);
  const missingAck = syntheticAcks.find((a) => a.eventKey === 'e:missing-conv');
  assert.equal(missingAck?.status, 'failed');
  assert.equal(missingAck?.success, false);
  const transientAcks = syntheticAcks.filter((a) => a.eventKey === 'e:transient');
  assert.equal(transientAcks.length, 3);
  assert.ok(transientAcks.every((a) => a.status === 'started' && a.success === true), 'transient ack retry must never downgrade to failed');

  // 409 ACK_REJECTED drops out of pendingAck without infinite retries
  queuedDispatches.push({
    eventKey: 'e:409',
    deliveryId: 'd409',
    scopeKey: SCOPE_A,
    routeMode: 'per-role',
    targetConversationId: CONV_A,
    retryCount: 0,
    prompt: 'p409',
    modelRequested: 'inherit',
  });
  listener({ type: 'dispatch_queued', data: { scopeKey: SCOPE_A, targetNodeId: peerA.nodeId, targetHostId: 'codex', routeMode: 'per-role' } });
  await waitFor(() => syntheticAcks.some((a) => a.eventKey === 'e:409'));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(syntheticAcks.filter((a) => a.eventKey === 'e:409').length, 1, '409 ACK_REJECTED must be dropped without retrying');
  assert.equal(synWorker.getStatus().pendingAckCount, 0);
});

test('AC-5: offline pauses timers & keeps pendingAck (flush before claim on reconnect), zero SQLite, gating flags, and runtime race worker.stop()', async (t) => {
  // 1. Offline preserves pendingAck; control_online flushes pendingAck strictly BEFORE claimPendingDispatch
  const ops = [];
  let online = true;
  let failTransientAck = true;
  let evtCb = null;
  let items = [
    { eventKey: 'e:first', deliveryId: 'd1', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p1', modelRequested: 'inherit' },
  ];
  const fakeClient = {
    getState: () => ({ connectionState: online ? 'online' : 'control_offline', localNodeId: 'node:p1', configuredScopeKeys: [SCOPE_A] }),
    subscribeEvents: (fn) => {
      evtCb = fn;
      return () => { evtCb = null; };
    },
    async claimPendingDispatch() {
      ops.push('claim');
      const next = items.shift() || null;
      return { dispatch: next, dispatches: next ? [next] : [] };
    },
    async ackPendingDispatch(payload) {
      ops.push(`ack:${payload.eventKey}:${payload.status}`);
      if (failTransientAck) throw new Error('NETWORK_DOWN');
      return { ok: true };
    },
  };
  const fakeAdapter = {
    id: 'codex',
    capabilities: { dispatchTransport: 'cli-session' },
    async sendMessage() {
      ops.push('send');
      return { status: 'sent' };
    },
  };
  const worker = createRemoteDispatchWorker({
    client: fakeClient,
    hostAdapter: fakeAdapter,
    identity: { nodeId: 'node:p1' },
    fallbackScanIntervalMs: 30,
    backoffStepsMs: [5000],
  });
  t.after(() => worker.stop());

  worker.start();
  await waitFor(() => worker.getStatus().pendingAckCount === 1);

  // Enter offline; enqueue offline backlog item; verify zero claims while offline
  online = false;
  evtCb({ type: 'control_offline', data: { reason: 'DOWN' } });
  const opsCountAtOffline = ops.length;
  items.push({ eventKey: 'e:backlog', deliveryId: 'd2', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_B, retryCount: 0, prompt: 'p2', modelRequested: 'inherit' });
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(ops.length, opsCountAtOffline, 'no claims/acks/timers may run while control_offline');
  assert.equal(worker.getStatus().pendingAckCount, 1, 'pendingAck must survive control_offline');

  // Reconnect online: ack:e:first MUST precede claim for e:backlog
  failTransientAck = false;
  online = true;
  evtCb({ type: 'control_online', data: {} });
  await waitFor(() => ops.includes('ack:e:backlog:sent'));
  const flushIdx = ops.indexOf('ack:e:first:sent');
  const secondClaimIdx = ops.lastIndexOf('claim');
  assert.ok(flushIdx > 0 && secondClaimIdx > flushIdx, `expected pendingAck flush before next claim, got ops=${JSON.stringify(ops)}`);

  // 2. Runtime gating (pull-only, remoteDispatchEnabled: false, GTD_DISABLE_REMOTE_DISPATCH=1, legacy undefined->true) + zero SQLite + race cleanup
  const { db, dir, center, peerA, server, makeMockCliAdapter } = await setupCluster(t);
  const isolatedDataDir = makeTmpDir(t, 'gtd-rdw-datadir-');
  const isolatedRepoDir = makeTmpDir(t, 'gtd-rdw-repo-');
  const idDir = path.join(isolatedDataDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(idDir, 0o700);
  fs.writeFileSync(path.join(idDir, 'node.key'), peerA.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(path.join(idDir, 'node.key'), 0o600);
  fs.writeFileSync(path.join(idDir, 'node.pub'), peerA.pubKeyPem, { encoding: 'utf8', mode: 0o644 });
  const isolatedCfg = createDefaultConfig();
  isolatedCfg.repos = [{ scopeKey: SCOPE_A, repo: 'acme/app', localPath: isolatedRepoDir, enabled: true }];
  saveConfig(isolatedCfg, path.join(isolatedDataDir, 'config.json'));

  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  const prevDisableEnv = process.env.GTD_DISABLE_REMOTE_DISPATCH;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = isolatedDataDir;
  t.after(async () => {
    await detachActiveThinClient();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    if (prevDisableEnv === undefined) delete process.env.GTD_DISABLE_REMOTE_DISPATCH;
    else process.env.GTD_DISABLE_REMOTE_DISPATCH = prevDisableEnv;
  });

  // 2a. sanitizeLocalControlClient preserves omitted remoteDispatchEnabled as true
  const legacyUi = buildClientUiState({
    cfg: { controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp } },
    hostAdapter: deepseekHarnessAdapter,
  });
  assert.equal(legacyUi.config.controlClient.remoteDispatchEnabled, true);
  const disabledUi = buildClientUiState({
    cfg: { controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp, remoteDispatchEnabled: false } },
    hostAdapter: deepseekHarnessAdapter,
  });
  assert.equal(disabledUi.config.controlClient.remoteDispatchEnabled, false);

  const runtimeCalls = [];
  const runtimeCliAdapter = makeMockCliAdapter('codex', runtimeCalls);

  // 2b. pull-only host never claims
  seedPending(db, { eventKey: 'evt:gate-pullonly', targetNodeId: peerA.nodeId, targetHostId: 'deepseek-harness', targetConversationId: CONV_A, number: 81 });
  await resolveThinClientState({ controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp } }, { scopeKey: SCOPE_A, hostAdapter: deepseekHarnessAdapter });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(db.getDispatchByEventKey('evt:gate-pullonly').status, 'pending_pane');
  await detachActiveThinClient();

  // 2c. remoteDispatchEnabled: false never claims
  seedPending(db, { eventKey: 'evt:gate-cfg-false', targetNodeId: peerA.nodeId, targetHostId: 'codex', targetConversationId: CONV_A, number: 82 });
  await resolveThinClientState({ controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp, remoteDispatchEnabled: false } }, { scopeKey: SCOPE_A, hostAdapter: runtimeCliAdapter });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(db.getDispatchByEventKey('evt:gate-cfg-false').status, 'pending_pane');
  await detachActiveThinClient();

  // 2d. GTD_DISABLE_REMOTE_DISPATCH=1 never claims
  process.env.GTD_DISABLE_REMOTE_DISPATCH = '1';
  await resolveThinClientState({ controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp, remoteDispatchEnabled: true } }, { scopeKey: SCOPE_A, hostAdapter: runtimeCliAdapter });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(db.getDispatchByEventKey('evt:gate-cfg-false').status, 'pending_pane');
  await detachActiveThinClient();
  delete process.env.GTD_DISABLE_REMOTE_DISPATCH;

  // 2e. Enabled cli-session runtime claims & executes, and concurrent switch stops stale generation cleanly
  const pOld = resolveThinClientState({ controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp } }, { scopeKey: SCOPE_A, hostAdapter: runtimeCliAdapter });
  const pNew = resolveThinClientState({ controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp, registryUrl: 'https://reg.example.com' } }, { scopeKey: SCOPE_A, hostAdapter: runtimeCliAdapter });
  await Promise.all([pOld, pNew]);

  await waitFor(() => db.getDispatchByEventKey('evt:gate-cfg-false')?.status === 'sent');
  assert.equal(runtimeCalls.length, 1);
  assert.equal(fs.existsSync(path.join(isolatedDataDir, 'dispatch.db')), false, 'Thin Client must create zero local SQLite files');
  assert.ok(dir);
});

test('Issue #311 AC-1/AC-2: remote worker settles queued/started completion acks without blocking drain loop, handles ephemeral/reject/stop, and drops late 409', async (t) => {
  const { db, center, peerA, server } = await setupCluster(t);
  const deferreds = new Map();
  const makeDeferred = (key) => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    deferreds.set(key, { promise, resolve, reject });
    return promise;
  };

  const calls = [];
  const asyncAdapter = {
    id: 'codex',
    name: 'Mock Async Codex',
    capabilities: {
      dispatchTransport: 'cli-session',
      livenessProbe: 'api',
      uiSurface: 'mcp-apps-sidebar',
      lifecycleHooks: 'none',
      sidecarHost: 'managed-child',
      sidecarControl: 'panel-managed',
      receiptProbe: 'api',
      replyRelay: 'none',
      sessionCleanup: 'archive-and-delete',
    },
    getRuntimeStatus: () => ({ id: 'codex', found: true, available: true, bin: '/mock/codex' }),
    async checkDeliveries() { return new Map(); },
    async sendMessage(args) {
      calls.push({ op: 'sendMessage', ...args });
      if (args.eventKey === 'evt:311-started-sent') return { status: 'started', completion: makeDeferred(args.eventKey) };
      if (args.eventKey === 'evt:311-queued-fail') return { status: 'queued', completion: makeDeferred(args.eventKey) };
      if (args.eventKey === 'evt:311-reject-unconf') return { status: 'started', completion: makeDeferred(args.eventKey) };
      if (args.eventKey === 'evt:311-late-409') return { status: 'started', completion: makeDeferred(args.eventKey) };
      return { status: 'sent' };
    },
    async createSession(args) {
      calls.push({ op: 'createSession', ...args });
      return { status: 'started', sessionId: CONV_NEW, completion: makeDeferred(args.eventKey) };
    },
  };

  const client = createControlClient({
    identity: peerA,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: server.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp },
    hostAdapter: asyncAdapter,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  const worker = createRemoteDispatchWorker({
    client,
    hostAdapter: asyncAdapter,
    identity: peerA,
    fallbackScanIntervalMs: 0,
    backoffStepsMs: [15, 30, 60],
  });
  t.after(() => {
    worker.stop();
    client.stop();
  });

  worker.start();
  await client.start();

  // 1. Seed started->sent, immediate non-blocking second task, queued->failed (occupancy release), ephemeral started->sent, and reject->unconfirmed
  seedPending(db, {
    eventKey: 'evt:311-started-sent',
    subscriptionId: 'sub:acme__app:worker',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    number: 301,
  });
  seedPending(db, {
    eventKey: 'evt:311-immediate-next',
    subscriptionId: 'sub:acme__app:worker',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    number: 302,
  });
  seedPending(db, {
    eventKey: 'evt:311-queued-fail',
    subscriptionId: 'sub:acme__app:worker',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    number: 303,
    preOccupy: true,
  });
  seedPending(db, {
    eventKey: 'evt:311-eph-started',
    subscriptionId: 'sub:acme__app:eph77',
    routeMode: 'ephemeral',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: '',
    number: 304,
    preOccupy: true,
  });
  seedPending(db, {
    eventKey: 'evt:311-reject-unconf',
    subscriptionId: 'sub:acme__app:worker',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    number: 305,
  });

  // Verify drain loop is NOT blocked by pending completion promises
  await waitFor(() =>
    db.getDispatchByEventKey('evt:311-started-sent')?.status === 'started' &&
    db.getDispatchByEventKey('evt:311-immediate-next')?.status === 'sent' &&
    db.getDispatchByEventKey('evt:311-queued-fail')?.status === 'queued' &&
    db.getDispatchByEventKey('evt:311-eph-started')?.status === 'started' &&
    db.getDispatchByEventKey('evt:311-reject-unconf')?.status === 'started'
  );
  assert.equal(db.getDispatchByEventKey('evt:311-eph-started').target_conversation_id, CONV_NEW);

  // Settle all 4 pending completions
  deferreds.get('evt:311-started-sent').resolve('sent');
  deferreds.get('evt:311-queued-fail').resolve('failed');
  deferreds.get('evt:311-eph-started').resolve('sent');
  deferreds.get('evt:311-reject-unconf').reject(new Error('stream dropped token=ghp_secret999'));

  await waitFor(() =>
    db.getDispatchByEventKey('evt:311-started-sent')?.status === 'sent' &&
    db.getDispatchByEventKey('evt:311-queued-fail')?.status === 'failed' &&
    db.getDispatchByEventKey('evt:311-eph-started')?.status === 'sent' &&
    db.getDispatchByEventKey('evt:311-reject-unconf')?.status === 'unconfirmed'
  );
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 303 }).length, 0, 'queued->failed must release occupancy');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 304 }).length, 1, 'ephemeral sent keeps occupancy');
  assert.equal(db.getDispatchByEventKey('evt:311-reject-unconf').detail.includes('ghp_secret999'), false);

  // 2. Center already timed-out to unconfirmed -> late completion='sent' gets 409 ACK_REJECTED and drops cleanly
  seedPending(db, {
    eventKey: 'evt:311-late-409',
    subscriptionId: 'sub:acme__app:worker',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    number: 306,
  });
  publishDispatchQueued(server.events, {
    scopeKey: SCOPE_A,
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    routeMode: 'per-role',
    eventKey: 'evt:311-late-409',
  }, center.nodeId);
  await waitFor(() => db.getDispatchByEventKey('evt:311-late-409')?.status === 'started');
  const row409 = db.getDispatchByEventKey('evt:311-late-409');
  db.settleDelivery(row409.delivery_id, 'unconfirmed', 'timeout reconciled');
  deferreds.get('evt:311-late-409').resolve('sent');
  await waitFor(() => worker.getStatus().pendingCompletionCount === 0);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(db.getDispatchByEventKey('evt:311-late-409').status, 'unconfirmed');
  assert.equal(worker.getStatus().pendingAckCount, 0);

  // 3. stop() while completion is pending must not emit unhandledRejection or send after stop
  let stopListener = null;
  let ackCountAfterStop = 0;
  let stopDeferred;
  const stopClient = {
    getState: () => ({ connectionState: 'online', localNodeId: peerA.nodeId, configuredScopeKeys: [SCOPE_A] }),
    subscribeEvents: (fn) => { stopListener = fn; return () => { stopListener = null; }; },
    async claimPendingDispatch() {
      const next = stopDeferred ? null : {
        eventKey: 'e:stop-comp', deliveryId: 'd-stop', scopeKey: SCOPE_A,
        routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit',
      };
      return { dispatch: next, dispatches: next ? [next] : [] };
    },
    async ackPendingDispatch(payload) {
      if (payload.status !== 'started') ackCountAfterStop += 1;
      return { ok: true };
    },
  };
  const stopAdapter = {
    id: 'codex',
    capabilities: { dispatchTransport: 'cli-session' },
    async sendMessage() {
      stopDeferred = makeDeferred('e:stop-comp');
      return { status: 'started', completion: stopDeferred };
    },
  };
  const stopWorker = createRemoteDispatchWorker({ client: stopClient, hostAdapter: stopAdapter, identity: peerA, fallbackScanIntervalMs: 0 });
  stopWorker.start();
  await waitFor(() => Boolean(stopDeferred));
  stopWorker.stop();
  deferreds.get('e:stop-comp').reject(new Error('late reject after stop'));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ackCountAfterStop, 0);
  assert.equal(stopWorker.getStatus().pendingAckCount, 0);
  assert.equal(Boolean(stopListener), false);
});

test('AC-6: file line ratchets, zero U+00B7, zero hardcoded host IDs, zero SQLite coupling, and 3 prod deps', () => {
  const workerSrc = fs.readFileSync(path.join(WORKTREE_ROOT, 'src/client/remote-dispatch-worker.mjs'), 'utf8');
  const clientSrc = fs.readFileSync(path.join(WORKTREE_ROOT, 'src/client/control-client.mjs'), 'utf8');
  const runtimeSrc = fs.readFileSync(path.join(WORKTREE_ROOT, 'src/server/thin-client-runtime.mjs'), 'utf8');
  const clientStateSrc = fs.readFileSync(path.join(WORKTREE_ROOT, 'src/server/client-state.mjs'), 'utf8');
  const discCfgSrc = fs.readFileSync(path.join(WORKTREE_ROOT, 'src/shared/cluster/discovery-config.mjs'), 'utf8');

  assert.ok(lineCount('src/client/control-client.mjs') <= 800, `control-client.mjs=${lineCount('src/client/control-client.mjs')}`);
  assert.ok(lineCount('src/client/remote-dispatch-worker.mjs') <= 350, `remote-dispatch-worker.mjs=${lineCount('src/client/remote-dispatch-worker.mjs')}`);
  assert.ok(lineCount('src/server/thin-client-runtime.mjs') <= 800);
  assert.ok(lineCount('src/server/client-state.mjs') <= 800);
  assert.ok(lineCount('src/shared/cluster/discovery-config.mjs') <= 800);

  for (const [name, src] of [
    ['remote-dispatch-worker.mjs', workerSrc],
    ['control-client.mjs', clientSrc],
    ['thin-client-runtime.mjs', runtimeSrc],
    ['client-state.mjs', clientStateSrc],
    ['discovery-config.mjs', discCfgSrc],
  ]) {
    assert.equal(src.includes(MIDDLE_DOT), false, `${name} contains U+00B7`);
  }
  assert.doesNotMatch(workerSrc, /node:sqlite|DatabaseSync|shared\/db\.mjs|getSharedDb/);
  for (const adapter of listHostAdapters()) {
    assert.equal(new RegExp(`['"]${adapter.id}['"]`).test(workerSrc), false, `remote-dispatch-worker.mjs must not hardcode ${adapter.id}`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(WORKTREE_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
});
