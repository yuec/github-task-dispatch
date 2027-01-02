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
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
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
  assert.ok(fs.existsSync(path.join(WORKTREE_ROOT, 'src/client/remote-delivery-probe.mjs')), 'missing src/client/remote-delivery-probe.mjs');
  const probeSrc = fs.readFileSync(path.join(WORKTREE_ROOT, 'src/client/remote-delivery-probe.mjs'), 'utf8');
  assert.ok(lineCount('src/client/remote-delivery-probe.mjs') <= 800, `remote-delivery-probe.mjs=${lineCount('src/client/remote-delivery-probe.mjs')}`);
  assert.ok(lineCount('src/server/thin-client-runtime.mjs') <= 800);
  assert.ok(lineCount('src/server/client-state.mjs') <= 800);
  assert.ok(lineCount('src/shared/cluster/discovery-config.mjs') <= 800);

  for (const [name, src] of [
    ['remote-dispatch-worker.mjs', workerSrc],
    ['remote-delivery-probe.mjs', probeSrc],
    ['control-client.mjs', clientSrc],
    ['thin-client-runtime.mjs', runtimeSrc],
    ['client-state.mjs', clientStateSrc],
    ['discovery-config.mjs', discCfgSrc],
  ]) {
    assert.equal(src.includes(MIDDLE_DOT), false, `${name} contains U+00B7`);
  }
  assert.doesNotMatch(workerSrc, /node:sqlite|DatabaseSync|shared\/db\.mjs|getSharedDb/);
  assert.doesNotMatch(probeSrc, /node:sqlite|DatabaseSync|shared\/db\.mjs|getSharedDb/);
  for (const adapter of listHostAdapters()) {
    assert.equal(new RegExp(`['"]${adapter.id}['"]`).test(workerSrc), false, `remote-dispatch-worker.mjs must not hardcode ${adapter.id}`);
    assert.equal(new RegExp(`['"]${adapter.id}['"]`).test(probeSrc), false, `remote-delivery-probe.mjs must not hardcode ${adapter.id}`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(WORKTREE_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
});

function createFakeScheduler(t) {
  let virtualNow = Date.now();
  const origDateNow = Date.now;
  Date.now = () => virtualNow;
  t.after(() => { Date.now = origDateNow; });
  let nextId = 1;
  const timers = [];
  const scheduleFn = (fn, delayMs) => {
    const entry = { id: nextId++, fn, delayMs: Number(delayMs) || 0, dueAt: virtualNow + Math.max(0, Number(delayMs) || 0), cleared: false, fired: false };
    timers.push(entry);
    return entry;
  };
  const clearScheduleFn = (handle) => {
    if (handle) handle.cleared = true;
  };
  const activeTimers = () => timers.filter((item) => !item.cleared && !item.fired);
  const fireDue = async (deltaMs = 0) => {
    virtualNow += deltaMs;
    const due = activeTimers().filter((item) => item.dueAt <= virtualNow).sort((a, b) => a.dueAt - b.dueAt);
    for (const item of due) {
      if (item.cleared || item.fired) continue;
      item.fired = true;
      item.fn();
    }
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };
  return {
    get now() { return virtualNow; },
    advance(ms) { virtualNow += ms; },
    timers,
    activeTimers,
    scheduleFn,
    clearScheduleFn,
    fireDue,
  };
}

function make409Error(msg = 'ACK_REJECTED') {
  return Object.assign(new Error(msg), { status: 409, code: 'ACK_REJECTED' });
}

test('Issue #420 E2E: queued deliveries without completion converge via checkDeliveries (started dedupe, failed occupancy release, ephemeral sessionId)', async (t) => {
  const { db, center, peerA, server } = await setupCluster(t);
  const probeCalls = [];
  const ackStatuses = [];
  const probeState = new Map();

  const probeAdapter = {
    id: 'codex',
    name: 'Mock Probe Codex',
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
    async checkDeliveries(items) {
      probeCalls.push(items.map((item) => ({ conversationId: item.conversationId, deliveryId: item.deliveryId })));
      const out = new Map();
      for (const item of items) {
        const status = probeState.get(item.deliveryId);
        if (status) out.set(item.deliveryId, status);
      }
      return out;
    },
    async sendMessage(args) {
      return { status: 'queued', deliveryId: `gtd-${args.eventKey}` };
    },
    async createSession(args) {
      return { status: 'queued', sessionId: CONV_NEW, deliveryId: `gtd-${args.eventKey}` };
    },
  };

  const client = createControlClient({
    identity: peerA,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: server.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp },
    hostAdapter: probeAdapter,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  const origAck = client.ackPendingDispatch.bind(client);
  client.ackPendingDispatch = async (payload) => {
    ackStatuses.push({ eventKey: payload.eventKey, deliveryId: payload.deliveryId, status: payload.status });
    return origAck(payload);
  };

  const worker = createRemoteDispatchWorker({
    client,
    hostAdapter: probeAdapter,
    identity: peerA,
    fallbackScanIntervalMs: 40,
    backoffStepsMs: [15, 30],
  });
  t.after(() => {
    worker.stop();
    client.stop();
  });

  seedPending(db, {
    eventKey: 'evt:420-q-sent',
    subscriptionId: 'sub:acme__app:worker',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    number: 4201,
  });
  seedPending(db, {
    eventKey: 'evt:420-q-fail',
    subscriptionId: 'sub:acme__app:worker',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    number: 4202,
    preOccupy: true,
  });
  seedPending(db, {
    eventKey: 'evt:420-q-eph',
    subscriptionId: 'sub:acme__app:eph420',
    routeMode: 'ephemeral',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: '',
    number: 4203,
  });

  worker.start();
  await client.start();

  await waitFor(() =>
    db.getDispatchByEventKey('evt:420-q-sent')?.status === 'queued' &&
    db.getDispatchByEventKey('evt:420-q-fail')?.status === 'queued' &&
    db.getDispatchByEventKey('evt:420-q-eph')?.status === 'queued'
  );
  const centerIdSent = db.getDispatchByEventKey('evt:420-q-sent').delivery_id;
  const centerIdFail = db.getDispatchByEventKey('evt:420-q-fail').delivery_id;
  const centerIdEph = db.getDispatchByEventKey('evt:420-q-eph').delivery_id;
  assert.notEqual(centerIdSent, 'gtd-evt:420-q-sent');

  // Tick 1: queued -> started (deduped), queued -> failed (releases occupancy), ephemeral uses sessionId
  probeState.set('gtd-evt:420-q-sent', 'started');
  probeState.set('gtd-evt:420-q-fail', 'failed');
  probeState.set('gtd-evt:420-q-eph', 'sent');
  await waitFor(() =>
    db.getDispatchByEventKey('evt:420-q-sent')?.status === 'started' &&
    db.getDispatchByEventKey('evt:420-q-fail')?.status === 'failed' &&
    db.getDispatchByEventKey('evt:420-q-eph')?.status === 'sent'
  , 1500);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 4202 }).length, 0, 'queued->failed must release occupancy');
  const ephProbeRecords = probeCalls.flat().filter((item) => item.deliveryId === 'gtd-evt:420-q-eph');
  assert.ok(ephProbeRecords.length >= 1, 'ephemeral probe must hit at least once');
  assert.ok(
    ephProbeRecords.every((item) => item.conversationId === CONV_NEW),
    'ephemeral probe must use sessionId as conversationId'
  );
  assert.ok(
    ackStatuses.some((a) => a.eventKey === 'evt:420-q-sent' && a.deliveryId === centerIdSent && a.status === 'started'),
    'ack must carry Center deliveryId (not adapterDeliveryId)'
  );
  assert.ok(
    ackStatuses.some((a) => a.eventKey === 'evt:420-q-fail' && a.deliveryId === centerIdFail && a.status === 'failed')
  );
  assert.ok(
    ackStatuses.some((a) => a.eventKey === 'evt:420-q-eph' && a.deliveryId === centerIdEph && a.status === 'sent')
  );

  // Wait for multiple ticks while still started -> MUST NOT emit duplicate started ack
  const callsAfterStarted = probeCalls.length;
  await waitFor(() => probeCalls.length >= callsAfterStarted + 2, 1500);
  assert.equal(
    ackStatuses.filter((a) => a.eventKey === 'evt:420-q-sent' && a.status === 'started').length,
    1,
    'repeated started observation must not send duplicate started ack'
  );

  // Transition started -> sent finishes convergence and stops probing
  probeState.set('gtd-evt:420-q-sent', 'sent');
  await waitFor(() => db.getDispatchByEventKey('evt:420-q-sent')?.status === 'sent', 1500);
  const callsAfterSettled = probeCalls.length;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(probeCalls.length, callsAfterSettled, 'settled probe entries must be removed');
});

test('Issue #420 unit: probe eligibility, TTL eviction, 409 drop, stop generation guard, offline/zero-interval, single-flight non-blocking', async (t) => {
  const clock = createFakeScheduler(t);
  let online = true;
  let listener = null;
  const acks = [];
  const probeCalls = [];
  let claimQueue = [];
  let nextAckImpl = async () => ({ ok: true });
  let nextProbeImpl = async () => new Map();

  const fakeClient = {
    getState: () => ({ connectionState: online ? 'online' : 'offline', localNodeId: 'node:p420', configuredScopeKeys: [SCOPE_A] }),
    subscribeEvents: (fn) => { listener = fn; return () => { listener = null; }; },
    async claimPendingDispatch() {
      const next = claimQueue.shift() || null;
      return { dispatch: next, dispatches: next ? [next] : [] };
    },
    async ackPendingDispatch(payload) {
      acks.push(payload);
      return nextAckImpl(payload);
    },
  };

  const resultsByEvent = new Map();
  const fakeAdapter = {
    id: 'codex',
    capabilities: { dispatchTransport: 'cli-session', receiptProbe: 'api' },
    async checkDeliveries(items) {
      probeCalls.push(items.map((item) => ({ ...item })));
      return nextProbeImpl(items);
    },
    async sendMessage(args) {
      return resultsByEvent.get(args.eventKey) || { status: 'sent' };
    },
    async createSession(args) {
      return resultsByEvent.get(args.eventKey) || { status: 'sent', sessionId: CONV_NEW };
    },
  };

  const worker = createRemoteDispatchWorker({
    client: fakeClient,
    hostAdapter: fakeAdapter,
    identity: { nodeId: 'node:p420' },
    fallbackScanIntervalMs: 30_000,
    backoffStepsMs: [50, 100],
    scheduleFn: clock.scheduleFn,
    clearScheduleFn: clock.clearScheduleFn,
  });
  t.after(() => worker.stop());

  // 1. Ineligible dispatches never enter pendingProbes
  const neverSettle = new Promise(() => {});
  resultsByEvent.set('e:started-comp', { status: 'started', deliveryId: 'gtd-started-comp', completion: neverSettle });
  resultsByEvent.set('e:queued-comp', { status: 'queued', deliveryId: 'gtd-queued-comp', completion: neverSettle });
  resultsByEvent.set('e:queued-no-id', { status: 'queued' });
  resultsByEvent.set('e:eph-no-session', { status: 'queued', deliveryId: 'gtd-eph-no-sess', sessionId: '' });
  resultsByEvent.set('e:init-409', { status: 'queued', deliveryId: 'gtd-init-409' });
  resultsByEvent.set('e:ttl-missing', { status: 'queued', deliveryId: 'gtd-ttl-missing' });
  resultsByEvent.set('e:probe-409', { status: 'queued', deliveryId: 'gtd-probe-409' });

  nextAckImpl = async (payload) => {
    if (payload.eventKey === 'e:init-409') throw make409Error();
    return { ok: true };
  };
  claimQueue.push(
    { eventKey: 'e:started-comp', deliveryId: 'd-1', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
    { eventKey: 'e:queued-comp', deliveryId: 'd-2', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
    { eventKey: 'e:queued-no-id', deliveryId: 'd-3', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
    { eventKey: 'e:eph-no-session', deliveryId: 'd-4', scopeKey: SCOPE_A, routeMode: 'ephemeral', targetConversationId: '', retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
    { eventKey: 'e:init-409', deliveryId: 'd-5', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
    { eventKey: 'e:ttl-missing', deliveryId: 'd-6', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
    { eventKey: 'e:probe-409', deliveryId: 'd-7', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' }
  );

  worker.start();
  await waitFor(() => acks.length === 7);

  // Trigger probe 1: only e:ttl-missing and e:probe-409 should be probed; probe-409 gets 409 ACK_REJECTED and drops
  nextAckImpl = async (payload) => {
    if (payload.eventKey === 'e:probe-409' && payload.status === 'sent') throw make409Error();
    return { ok: true };
  };
  nextProbeImpl = async () => new Map([['gtd-probe-409', 'sent']]);
  await clock.fireDue(30_000);
  await waitFor(() => probeCalls.length >= 1);
  assert.deepEqual(
    probeCalls[0].map((item) => item.deliveryId).sort(),
    ['gtd-probe-409', 'gtd-ttl-missing'],
    'only eligible queued deliveries without completion and without initial 409 may enter pendingProbes'
  );
  await waitFor(() => acks.some((a) => a.eventKey === 'e:probe-409' && a.status === 'sent'));

  // Probe 2 at +9m30s: probe-409 is gone; ttl-missing is still alive
  nextProbeImpl = async () => new Map();
  await clock.fireDue(9 * 60_000);
  await waitFor(() => probeCalls.length >= 2);
  assert.deepEqual(probeCalls[1].map((item) => item.deliveryId), ['gtd-ttl-missing']);

  // Probe 3 at +44m30s total: ttl-missing remains alive across the 45m foreign Codex review window
  await clock.fireDue(35 * 60_000);
  await waitFor(() => probeCalls.length >= 3);
  assert.deepEqual(probeCalls[2].map((item) => item.deliveryId), ['gtd-ttl-missing']);

  // Probe 4 at +47m30s total: ttl-missing must be evicted by DEFAULT_PROBE_TTL_MS (no leak / infinite polling)
  const callsBeforeEvict = probeCalls.length;
  await clock.fireDue(3 * 60_000);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(probeCalls.length, callsBeforeEvict, 'expired probe entry must be evicted without calling checkDeliveries');

  // 2. Single-flight lock, non-blocking runDrain, and recovery after rejection
  let resolveSlowProbe;
  const slowProbePromise = new Promise((res) => { resolveSlowProbe = res; });
  nextProbeImpl = async () => slowProbePromise;
  resultsByEvent.set('e:slow-probe', { status: 'queued', deliveryId: 'gtd-slow-probe' });
  resultsByEvent.set('e:fast-drain', { status: 'sent' });
  claimQueue.push({ eventKey: 'e:slow-probe', deliveryId: 'd-slow', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' });
  listener({ type: 'dispatch_queued', data: { scopeKey: SCOPE_A, targetNodeId: 'node:p420', targetHostId: 'codex', routeMode: 'per-role' } });
  await waitFor(() => acks.some((a) => a.eventKey === 'e:slow-probe' && a.status === 'queued'));

  const callsBeforeSlow = probeCalls.length;
  await clock.fireDue(30_000);
  await waitFor(() => probeCalls.length === callsBeforeSlow + 1);
  // While slow probe is still hanging: second tick + control_online must NOT overlap checkDeliveries, and runDrain must NOT block
  await clock.fireDue(30_000);
  listener({ type: 'control_online', data: {} });
  claimQueue.push({ eventKey: 'e:fast-drain', deliveryId: 'd-fast', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' });
  listener({ type: 'dispatch_queued', data: { scopeKey: SCOPE_A, targetNodeId: 'node:p420', targetHostId: 'codex', routeMode: 'per-role' } });
  await waitFor(() => acks.some((a) => a.eventKey === 'e:fast-drain' && a.status === 'sent'));
  assert.equal(probeCalls.length, callsBeforeSlow + 1, 'probing must be single-flight');

  // Settle slow probe with empty map, then reject next probe, then succeed on following probe
  resolveSlowProbe(new Map());
  await new Promise((r) => setTimeout(r, 20));
  nextProbeImpl = async () => { throw new Error('transient cli failure'); };
  await clock.fireDue(30_000);
  await waitFor(() => probeCalls.length === callsBeforeSlow + 2);
  nextProbeImpl = async () => new Map([['gtd-slow-probe', 'sent']]);
  await clock.fireDue(30_000);
  await waitFor(() => acks.some((a) => a.eventKey === 'e:slow-probe' && a.status === 'sent'));

  // 3. control_offline preserves queue; stop() + restart drops old generation without resurrect or stale ack
  let resolveInflightStop;
  resultsByEvent.set('e:stop-gen', { status: 'queued', deliveryId: 'gtd-stop-gen' });
  claimQueue.push({ eventKey: 'e:stop-gen', deliveryId: 'd-stop-gen', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' });
  listener({ type: 'dispatch_queued', data: { scopeKey: SCOPE_A, targetNodeId: 'node:p420', targetHostId: 'codex', routeMode: 'per-role' } });
  await waitFor(() => acks.some((a) => a.eventKey === 'e:stop-gen' && a.status === 'queued'));

  online = false;
  listener({ type: 'control_offline', data: {} });
  const callsAtOffline = probeCalls.length;
  await clock.fireDue(30_000);
  assert.equal(probeCalls.length, callsAtOffline, 'must not probe while control_offline');

  nextProbeImpl = async () => new Promise((res) => { resolveInflightStop = res; });
  online = true;
  listener({ type: 'control_online', data: {} });
  await waitFor(() => probeCalls.length === callsAtOffline + 1);

  worker.stop();
  resolveInflightStop(new Map([['gtd-stop-gen', 'sent']]));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(
    acks.some((a) => a.eventKey === 'e:stop-gen' && a.status === 'sent'),
    false,
    'in-flight probe settling after stop() must not send ack'
  );
  // Restarting must not resurrect cleared entry or remain stuck behind old probing lock
  nextProbeImpl = async () => new Map();
  worker.start();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(probeCalls.length, callsAtOffline + 1, 'stop() must clear pendingProbes so restart does not resurrect');
});

test('Issue #420 unit: fallbackScanIntervalMs=0 creates zero periodic timers yet probes due items on control_online', async (t) => {
  const clock = createFakeScheduler(t);
  let online = true;
  let listener = null;
  const acks = [];
  const probeCalls = [];
  const claimQueue = [
    { eventKey: 'e:zero-int', deliveryId: 'd-zero', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
  ];
  const fakeClient = {
    getState: () => ({ connectionState: online ? 'online' : 'offline', localNodeId: 'node:z420', configuredScopeKeys: [SCOPE_A] }),
    subscribeEvents: (fn) => { listener = fn; return () => { listener = null; }; },
    async claimPendingDispatch() {
      const next = claimQueue.shift() || null;
      return { dispatch: next, dispatches: next ? [next] : [] };
    },
    async ackPendingDispatch(payload) { acks.push(payload); return { ok: true }; },
  };
  const fakeAdapter = {
    id: 'codex',
    capabilities: { dispatchTransport: 'cli-session', receiptProbe: 'api' },
    async checkDeliveries(items) {
      probeCalls.push(items.map((item) => item.deliveryId));
      return new Map([['gtd-zero-int', 'sent']]);
    },
    async sendMessage() { return { status: 'queued', deliveryId: 'gtd-zero-int' }; },
  };
  const worker = createRemoteDispatchWorker({
    client: fakeClient,
    hostAdapter: fakeAdapter,
    identity: { nodeId: 'node:z420' },
    fallbackScanIntervalMs: 0,
    scheduleFn: clock.scheduleFn,
    clearScheduleFn: clock.clearScheduleFn,
  });
  t.after(() => worker.stop());

  worker.start();
  await waitFor(() => acks.some((a) => a.eventKey === 'e:zero-int' && a.status === 'queued'));
  assert.equal(clock.timers.length, 0, 'fallbackScanIntervalMs=0 must not create periodic timers');

  online = false;
  listener({ type: 'control_offline', data: {} });
  clock.advance(60_000);
  assert.equal(probeCalls.length, 0);

  online = true;
  listener({ type: 'control_online', data: {} });
  await waitFor(() => acks.some((a) => a.eventKey === 'e:zero-int' && a.status === 'sent'));
  assert.equal(probeCalls.length, 1);
  assert.equal(clock.timers.length, 0, 'control_online with fallbackScanIntervalMs=0 must still create zero periodic timers');
});

test('Issue #420 unit: pendingAcks same-key overwrite race guards delete and backoff mutation in flushPendingAcks and sendOrEnqueueAck', async (t) => {
  for (const staleOutcome of ['resolve', 'reject409', 'transient']) {
    const clock = createFakeScheduler(t);
    let listener = null;
    let queuedCalls = 0;
    let sentCalls = 0;
    let settleStale;
    let resolveComp;
    const claimQueue = [
      { eventKey: `e:race:${staleOutcome}`, deliveryId: `d:race:${staleOutcome}`, scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
    ];
    const fakeClient = {
      getState: () => ({ connectionState: 'online', localNodeId: 'node:race', configuredScopeKeys: [SCOPE_A] }),
      subscribeEvents: (fn) => { listener = fn; return () => { listener = null; }; },
      async claimPendingDispatch() {
        const next = claimQueue.shift() || null;
        return { dispatch: next, dispatches: next ? [next] : [] };
      },
      async ackPendingDispatch(payload) {
        if (payload.status === 'queued') {
          queuedCalls += 1;
          if (queuedCalls === 1) {
            throw new Error('initial transient queued error');
          }
          return new Promise((res, rej) => { settleStale = { res, rej }; });
        }
        if (payload.status === 'sent') {
          sentCalls += 1;
          if (sentCalls === 1) throw new Error('transient sent error');
          return { ok: true };
        }
        return { ok: true };
      },
    };
    const fakeAdapter = {
      id: 'codex',
      capabilities: { dispatchTransport: 'cli-session', receiptProbe: 'api' },
      async sendMessage() {
        return { status: 'queued', deliveryId: 'gtd-race', completion: new Promise((res) => { resolveComp = res; }) };
      },
    };
    const worker = createRemoteDispatchWorker({
      client: fakeClient,
      hostAdapter: fakeAdapter,
      identity: { nodeId: 'node:race' },
      fallbackScanIntervalMs: 0,
      backoffStepsMs: [200, 1000],
      scheduleFn: clock.scheduleFn,
      clearScheduleFn: clock.clearScheduleFn,
    });
    try {
      worker.start();
      await waitFor(() => queuedCalls === 1 && worker.getStatus().pendingAckCount === 1);
      listener({ type: 'control_online', data: {} });
      await waitFor(() => queuedCalls === 2 && Boolean(settleStale));

      // Overwrite the pendingAcks key with a newer `sent` entry whose first attempt fails transiently (attempts=1, nextRetryAt=now+200)
      resolveComp('sent');
      await waitFor(() => sentCalls === 1);
      assert.equal(worker.getStatus().pendingAckCount, 1, `${staleOutcome}: sent entry must remain queued`);

      // Advance halfway through step 1 backoff (to now+100) before settling the stale queued promise
      clock.advance(100);
      if (staleOutcome === 'resolve') settleStale.res({ ok: true });
      else if (staleOutcome === 'reject409') settleStale.rej(make409Error());
      else settleStale.rej(new Error('stale queued transient error'));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      assert.equal(
        worker.getStatus().pendingAckCount,
        1,
        `${staleOutcome}: stale queued settlement must not delete newer sent entry`
      );
      // Advance +150ms (total +250ms, past original nextRetryAt=+200ms, before mutated +300ms or step2 +1000ms)
      await clock.fireDue(150);
      await waitFor(() => sentCalls === 2, 500);
      assert.equal(
        worker.getStatus().pendingAckCount,
        0,
        `${staleOutcome}: newer sent entry must retry on its own backoff schedule`
      );
    } finally {
      worker.stop();
    }
  }
});

test('Issue #420 regression: 409 on ack retry drops probe (including in-flight), flushPendingAcks skips settled entries, and stop/start rejects stale sendMessage', async (t) => {
  // 1. 409 during retry of queued or started ack drops probe
  for (const scenario of ['queued-retry-409', 'started-retry-409']) {
    const clock = createFakeScheduler(t);
    const acks = [];
    const probeCalls = [];
    const claimQueue = [
      { eventKey: `e:r1:${scenario}`, deliveryId: `d:r1:${scenario}`, scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
    ];
    let queuedAttempts = 0;
    let startedAttempts = 0;
    let probeStep = 0;

    const fakeClient = {
      getState: () => ({ connectionState: 'online', localNodeId: 'node:r1', configuredScopeKeys: [SCOPE_A] }),
      subscribeEvents: () => () => {},
      async claimPendingDispatch() {
        const next = claimQueue.shift() || null;
        return { dispatch: next, dispatches: next ? [next] : [] };
      },
      async ackPendingDispatch(payload) {
        acks.push({ ...payload });
        if (scenario === 'queued-retry-409' && payload.status === 'queued') {
          queuedAttempts += 1;
          if (queuedAttempts === 1) throw new Error('transient queued');
          throw make409Error();
        }
        if (scenario === 'started-retry-409' && payload.status === 'started') {
          startedAttempts += 1;
          if (startedAttempts === 1) throw new Error('transient started');
          throw make409Error();
        }
        return { ok: true };
      },
    };
    const fakeAdapter = {
      id: 'codex',
      capabilities: { dispatchTransport: 'cli-session', receiptProbe: 'api' },
      async checkDeliveries(items) {
        probeCalls.push(items.map((i) => i.deliveryId));
        probeStep += 1;
        if (scenario === 'started-retry-409') {
          return new Map([['gtd-r1', probeStep === 1 ? 'started' : 'sent']]);
        }
        return new Map([['gtd-r1', 'sent']]);
      },
      async sendMessage() { return { status: 'queued', deliveryId: 'gtd-r1' }; },
    };

    const worker = createRemoteDispatchWorker({
      client: fakeClient,
      hostAdapter: fakeAdapter,
      identity: { nodeId: 'node:r1' },
      fallbackScanIntervalMs: 30_000,
      backoffStepsMs: [1000, 2000],
      scheduleFn: clock.scheduleFn,
      clearScheduleFn: clock.clearScheduleFn,
    });
    try {
      worker.start();
      await waitFor(() => acks.length >= 1);

      if (scenario === 'queued-retry-409') {
        await clock.fireDue(1000);
        await waitFor(() => queuedAttempts === 2 && worker.getStatus().pendingAckCount === 0);
        await clock.fireDue(30_000);
        assert.equal(probeCalls.length, 0, 'queued retry 409 must drop probe before next checkDeliveries');
        assert.equal(acks.some((a) => a.status === 'sent'), false);
      } else {
        await clock.fireDue(30_000);
        await waitFor(() => startedAttempts === 1 && worker.getStatus().pendingAckCount === 1);
        await clock.fireDue(1000);
        await waitFor(() => startedAttempts === 2 && worker.getStatus().pendingAckCount === 0);
        await clock.fireDue(30_000);
        assert.equal(probeCalls.length, 1, 'started retry 409 must drop probe before next checkDeliveries');
        assert.equal(acks.some((a) => a.status === 'sent'), false);
      }
    } finally {
      worker.stop();
    }
  }

  // 1b. Explicit in-flight checkDeliveries invalidation on 409 + same-key protection for newer started entry
  {
    const clock = createFakeScheduler(t);
    let listener = null;
    const acks = [];
    const probeCalls = [];
    let resolveProbe;
    let queuedAttempts = 0;
    const claimQueue = [
      { eventKey: 'e:inflight-409', deliveryId: 'd:inflight-409', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
    ];
    const fakeClient = {
      getState: () => ({ connectionState: 'online', localNodeId: 'node:inf', configuredScopeKeys: [SCOPE_A] }),
      subscribeEvents: (fn) => { listener = fn; return () => { listener = null; }; },
      async claimPendingDispatch() {
        const next = claimQueue.shift() || null;
        return { dispatch: next, dispatches: next ? [next] : [] };
      },
      async ackPendingDispatch(payload) {
        acks.push({ ...payload });
        if (payload.status === 'queued') {
          queuedAttempts += 1;
          if (queuedAttempts === 1) throw new Error('transient queued');
          throw make409Error();
        }
        return { ok: true };
      },
    };
    const fakeAdapter = {
      id: 'codex',
      capabilities: { dispatchTransport: 'cli-session', receiptProbe: 'api' },
      async checkDeliveries(items) {
        probeCalls.push(items.map((i) => i.deliveryId));
        return new Promise((res) => { resolveProbe = res; });
      },
      async sendMessage() { return { status: 'queued', deliveryId: 'gtd-inf-409' }; },
    };
    const worker = createRemoteDispatchWorker({
      client: fakeClient,
      hostAdapter: fakeAdapter,
      identity: { nodeId: 'node:inf' },
      fallbackScanIntervalMs: 500,
      backoffStepsMs: [2000],
      scheduleFn: clock.scheduleFn,
      clearScheduleFn: clock.clearScheduleFn,
    });
    try {
      worker.start();
      await waitFor(() => queuedAttempts === 1 && worker.getStatus().pendingAckCount === 1);
      // At +500ms, fallbackTimer fires checkDeliveries (in-flight), while queued ack retry is still at +2000ms
      await clock.fireDue(500);
      await waitFor(() => probeCalls.length === 1 && Boolean(resolveProbe));
      // At +2000ms, ackRetryTimer retries queued ack -> 409 ACK_REJECTED -> must drop probe
      await clock.fireDue(1500);
      await waitFor(() => queuedAttempts === 2 && worker.getStatus().pendingAckCount === 0);
      // Now in-flight checkDeliveries resolves with 'sent' -> must be ignored!
      resolveProbe(new Map([['gtd-inf-409', 'sent']]));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      assert.equal(acks.some((a) => a.status === 'sent'), false, 'in-flight checkDeliveries result must be invalidated after 409 drop');
    } finally {
      worker.stop();
    }
  }

  // 1c. Same-key overwrite protection: stale queued 409 must NOT drop newer probe when pendingAcks holds newer entry
  {
    const clock = createFakeScheduler(t);
    let listener = null;
    const acks = [];
    const probeCalls = [];
    let settleStaleQueued;
    let queuedAttempts = 0;
    let probeStep = 0;
    const claimQueue = [
      { eventKey: 'e:samekey-409', deliveryId: 'd:samekey-409', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
    ];
    const fakeClient = {
      getState: () => ({ connectionState: 'online', localNodeId: 'node:sk', configuredScopeKeys: [SCOPE_A] }),
      subscribeEvents: (fn) => { listener = fn; return () => { listener = null; }; },
      async claimPendingDispatch() {
        const next = claimQueue.shift() || null;
        return { dispatch: next, dispatches: next ? [next] : [] };
      },
      async ackPendingDispatch(payload) {
        acks.push({ ...payload });
        if (payload.status === 'queued') {
          queuedAttempts += 1;
          if (queuedAttempts === 1) throw new Error('transient queued');
          return new Promise((_, rej) => { settleStaleQueued = rej; });
        }
        if (payload.status === 'started') throw new Error('transient started');
        return { ok: true };
      },
    };
    const fakeAdapter = {
      id: 'codex',
      capabilities: { dispatchTransport: 'cli-session', receiptProbe: 'api' },
      async checkDeliveries(items) {
        probeCalls.push(items.map((i) => i.deliveryId));
        probeStep += 1;
        return new Map([['gtd-sk-409', probeStep === 1 ? 'started' : 'sent']]);
      },
      async sendMessage() { return { status: 'queued', deliveryId: 'gtd-sk-409' }; },
    };
    const worker = createRemoteDispatchWorker({
      client: fakeClient,
      hostAdapter: fakeAdapter,
      identity: { nodeId: 'node:sk' },
      fallbackScanIntervalMs: 1500,
      backoffStepsMs: [500],
      scheduleFn: clock.scheduleFn,
      clearScheduleFn: clock.clearScheduleFn,
    });
    try {
      worker.start();
      await waitFor(() => queuedAttempts === 1 && worker.getStatus().pendingAckCount === 1);
      await clock.fireDue(500);
      await waitFor(() => queuedAttempts === 2 && Boolean(settleStaleQueued));
      // While stale queued retry is suspended, probe fires and observes started -> overwrites pendingAcks with newer started entry
      await clock.fireDue(1000);
      await waitFor(() => acks.some((a) => a.status === 'started'));
      // Now stale queued retry settles with 409 -> MUST NOT drop newer probe or delete newer pendingAcks entry
      settleStaleQueued(make409Error());
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      assert.equal(worker.getStatus().pendingAckCount, 1, 'stale queued 409 must not delete newer started ack entry');
      await clock.fireDue(1500);
      await waitFor(() => acks.some((a) => a.status === 'sent'));
    } finally {
      worker.stop();
    }
  }

  // 2. flushPendingAcks snapshot staleness: A retry suspended while B settles to sent must NOT resend B:started
  {
    const clock = createFakeScheduler(t);
    let listener = null;
    const acks = [];
    let retryResolveA;
    let aAttempts = 0;
    let bAttempts = 0;
    let probeReadyB = false;
    const claimQueue = [
      { eventKey: 'e:snap-B', deliveryId: 'd:snap-B', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
      { eventKey: 'e:snap-A', deliveryId: 'd:snap-A', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
    ];
    const fakeClient = {
      getState: () => ({ connectionState: 'online', localNodeId: 'node:snap', configuredScopeKeys: [SCOPE_A] }),
      subscribeEvents: (fn) => { listener = fn; return () => { listener = null; }; },
      async claimPendingDispatch() {
        const next = claimQueue.shift() || null;
        return { dispatch: next, dispatches: next ? [next] : [] };
      },
      async ackPendingDispatch(payload) {
        acks.push({ eventKey: payload.eventKey, status: payload.status });
        if (payload.eventKey === 'e:snap-A' && payload.status === 'started') {
          aAttempts += 1;
          if (aAttempts === 1) throw new Error('transient A');
          return new Promise((res) => { retryResolveA = res; });
        }
        if (payload.eventKey === 'e:snap-B' && payload.status === 'started') {
          bAttempts += 1;
          if (bAttempts === 1) throw new Error('transient B');
          return { ok: true };
        }
        return { ok: true };
      },
    };
    const fakeAdapter = {
      id: 'codex',
      capabilities: { dispatchTransport: 'cli-session', receiptProbe: 'api' },
      async checkDeliveries() {
        if (probeReadyB) return new Map([['gtd-snap-B', 'sent']]);
        return bAttempts === 0 ? new Map([['gtd-snap-B', 'started']]) : new Map();
      },
      async sendMessage(args) {
        if (args.eventKey === 'e:snap-A') return { status: 'started', deliveryId: 'gtd-snap-A', completion: new Promise(() => {}) };
        return { status: 'queued', deliveryId: 'gtd-snap-B' };
      },
    };
    const worker = createRemoteDispatchWorker({
      client: fakeClient,
      hostAdapter: fakeAdapter,
      identity: { nodeId: 'node:snap' },
      fallbackScanIntervalMs: 1000,
      backoffStepsMs: [3000],
      scheduleFn: clock.scheduleFn,
      clearScheduleFn: clock.clearScheduleFn,
    });
    try {
      worker.start();
      await waitFor(() => aAttempts === 1 && acks.some((a) => a.eventKey === 'e:snap-B' && a.status === 'queued'));
      // At +1000ms, probe sees B -> started, which fails transiently -> pendingAcks has [A:started, B:started]
      await clock.fireDue(1000);
      await waitFor(() => bAttempts === 1);
      // Advance to +4000ms so both A (due 3000) and B (due 4000) are due; flushPendingAcks snapshots [A, B] and pauses on A
      await clock.fireDue(3000);
      await waitFor(() => aAttempts === 2 && Boolean(retryResolveA));
      // Before A resolves, B probes -> sent and settles!
      probeReadyB = true;
      await clock.fireDue(1000);
      await waitFor(() => acks.some((a) => a.eventKey === 'e:snap-B' && a.status === 'sent'));
      const bStartedCountBeforeRelease = acks.filter((a) => a.eventKey === 'e:snap-B' && a.status === 'started').length;
      // Release A retry -> loop moves to stale snapshot entry B:started -> MUST skip it!
      retryResolveA({ ok: true });
      await waitFor(() => worker.getStatus().pendingAckCount === 0);
      await new Promise((r) => setImmediate(r));
      assert.equal(
        acks.filter((a) => a.eventKey === 'e:snap-B' && a.status === 'started').length,
        bStartedCountBeforeRelease,
        'flushPendingAcks must not send stale B:started after B:sent settled'
      );
    } finally {
      worker.stop();
    }
  }

  // 3. stop() + start() while sendMessage is pending must not send queued ack or enter pendingProbes on new generation
  {
    const clock = createFakeScheduler(t);
    const acks = [];
    const probeCalls = [];
    let resolvePendingSend;
    const claimQueue = [
      { eventKey: 'e:stale-gen', deliveryId: 'd:stale-gen', scopeKey: SCOPE_A, routeMode: 'per-role', targetConversationId: CONV_A, retryCount: 0, prompt: 'p', modelRequested: 'inherit' },
    ];
    const fakeClient = {
      getState: () => ({ connectionState: 'online', localNodeId: 'node:gen', configuredScopeKeys: [SCOPE_A] }),
      subscribeEvents: () => () => {},
      async claimPendingDispatch() {
        const next = claimQueue.shift() || null;
        return { dispatch: next, dispatches: next ? [next] : [] };
      },
      async ackPendingDispatch(payload) { acks.push({ ...payload }); return { ok: true }; },
    };
    const fakeAdapter = {
      id: 'codex',
      capabilities: { dispatchTransport: 'cli-session', receiptProbe: 'api' },
      async checkDeliveries(items) {
        probeCalls.push(items.map((i) => i.deliveryId));
        return new Map([['gtd-stale-gen', 'sent']]);
      },
      async sendMessage() {
        return new Promise((res) => { resolvePendingSend = res; });
      },
    };
    const worker = createRemoteDispatchWorker({
      client: fakeClient,
      hostAdapter: fakeAdapter,
      identity: { nodeId: 'node:gen' },
      fallbackScanIntervalMs: 500,
      scheduleFn: clock.scheduleFn,
      clearScheduleFn: clock.clearScheduleFn,
    });
    try {
      worker.start();
      await waitFor(() => Boolean(resolvePendingSend));
      worker.stop();
      worker.start();
      resolvePendingSend({ status: 'queued', deliveryId: 'gtd-stale-gen' });
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      await clock.fireDue(500);
      await new Promise((r) => setImmediate(r));
      assert.equal(acks.length, 0, 'stale sendMessage settling after stop/start must not send queued or sent ack');
      assert.equal(probeCalls.length, 0, 'stale sendMessage settling after stop/start must not enqueue probe');
    } finally {
      worker.stop();
    }
  }

  // 4a. stop() while claimPendingDispatch is pending: late claim must not invoke hostAdapter or send/enqueue acks
  {
    const clock = createFakeScheduler(t);
    const acks = [];
    const probeCalls = [];
    const sentDispatches = [];
    let resolvePendingClaim;
    let claimCount = 0;
    const fakeClient = {
      getState: () => ({ connectionState: 'online', localNodeId: 'node:claim-stop', configuredScopeKeys: [SCOPE_A] }),
      subscribeEvents: () => () => {},
      async claimPendingDispatch() {
        claimCount += 1;
        if (claimCount === 1) {
          return new Promise((res) => { resolvePendingClaim = res; });
        }
        return { dispatch: null, dispatches: [] };
      },
      async ackPendingDispatch(payload) { acks.push({ ...payload }); return { ok: true }; },
    };
    const fakeAdapter = {
      id: 'codex',
      capabilities: { dispatchTransport: 'cli-session', receiptProbe: 'api' },
      async checkDeliveries(items) {
        probeCalls.push(items.map((i) => i.deliveryId));
        return new Map();
      },
      async sendMessage(args) {
        sentDispatches.push(args.eventKey);
        return { status: 'queued', deliveryId: `gtd-${args.eventKey}` };
      },
    };
    const worker = createRemoteDispatchWorker({
      client: fakeClient,
      hostAdapter: fakeAdapter,
      identity: { nodeId: 'node:claim-stop' },
      fallbackScanIntervalMs: 500,
      scheduleFn: clock.scheduleFn,
      clearScheduleFn: clock.clearScheduleFn,
    });
    try {
      worker.start();
      await waitFor(() => Boolean(resolvePendingClaim));
      worker.stop();
      const staleTask = {
        eventKey: 'e:claim-stop-old',
        deliveryId: 'd:claim-stop-old',
        scopeKey: SCOPE_A,
        routeMode: 'per-role',
        targetConversationId: CONV_A,
        retryCount: 0,
        prompt: 'old',
        modelRequested: 'inherit',
      };
      resolvePendingClaim({ dispatch: staleTask, dispatches: [staleTask] });
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      assert.equal(sentDispatches.length, 0, 'stopped worker must not call sendMessage on late claim');
      assert.equal(acks.length, 0, 'stopped worker must not emit acks on late claim');
      assert.equal(worker.getStatus().pendingAckCount, 0, 'stopped worker must keep pendingAckCount at 0');
      assert.equal(probeCalls.length, 0, 'stopped worker must not probe late claim');
    } finally {
      worker.stop();
    }
  }

  // 4b. stop() + start() while claimPendingDispatch is pending: stale claim must not execute or probe, while new task converges
  {
    const clock = createFakeScheduler(t);
    const acks = [];
    const probeCalls = [];
    const sentDispatches = [];
    let resolveFirstClaim;
    let claimCount = 0;
    const newQueue = [];
    const fakeClient = {
      getState: () => ({ connectionState: 'online', localNodeId: 'node:claim-restart', configuredScopeKeys: [SCOPE_A] }),
      subscribeEvents: () => () => {},
      async claimPendingDispatch() {
        claimCount += 1;
        if (claimCount === 1) {
          return new Promise((res) => { resolveFirstClaim = res; });
        }
        const next = newQueue.shift() || null;
        return { dispatch: next, dispatches: next ? [next] : [] };
      },
      async ackPendingDispatch(payload) { acks.push({ ...payload }); return { ok: true }; },
    };
    const fakeAdapter = {
      id: 'codex',
      capabilities: { dispatchTransport: 'cli-session', receiptProbe: 'api' },
      async checkDeliveries(items) {
        probeCalls.push(items.map((i) => i.deliveryId));
        return new Map(items.map((i) => [i.deliveryId, 'sent']));
      },
      async sendMessage(args) {
        sentDispatches.push(args.eventKey);
        return { status: 'queued', deliveryId: `gtd-${args.eventKey}` };
      },
    };
    const worker = createRemoteDispatchWorker({
      client: fakeClient,
      hostAdapter: fakeAdapter,
      identity: { nodeId: 'node:claim-restart' },
      fallbackScanIntervalMs: 500,
      scheduleFn: clock.scheduleFn,
      clearScheduleFn: clock.clearScheduleFn,
    });
    try {
      worker.start();
      await waitFor(() => Boolean(resolveFirstClaim));
      // Stop and restart BEFORE the first claim resolves; queue a new task for the new generation
      worker.stop();
      newQueue.push({
        eventKey: 'e:claim-restart-new',
        deliveryId: 'd:claim-restart-new',
        scopeKey: SCOPE_A,
        routeMode: 'per-role',
        targetConversationId: CONV_A,
        retryCount: 0,
        prompt: 'new',
        modelRequested: 'inherit',
      });
      worker.start();
      const staleTask = {
        eventKey: 'e:claim-restart-old',
        deliveryId: 'd:claim-restart-old',
        scopeKey: SCOPE_A,
        routeMode: 'per-role',
        targetConversationId: CONV_A,
        retryCount: 0,
        prompt: 'old',
        modelRequested: 'inherit',
      };
      resolveFirstClaim({ dispatch: staleTask, dispatches: [staleTask] });
      await waitFor(() => acks.some((a) => a.eventKey === 'e:claim-restart-new' && a.status === 'queued'));
      await clock.fireDue(500);
      await waitFor(() => acks.some((a) => a.eventKey === 'e:claim-restart-new' && a.status === 'sent'));

      assert.deepEqual(sentDispatches, ['e:claim-restart-new'], 'only new generation task must call sendMessage');
      assert.equal(acks.some((a) => a.eventKey === 'e:claim-restart-old'), false, 'stale claim must never emit acks across stop/start');
      assert.equal(probeCalls.flat().includes('gtd-e:claim-restart-old'), false, 'stale claim must never enter probe queue');
      assert.equal(probeCalls.flat().includes('gtd-e:claim-restart-new'), true, 'new task must probe and converge to sent');
    } finally {
      worker.stop();
    }
  }
});
