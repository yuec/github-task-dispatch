import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { createControlClient } from '../src/client/control-client.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { createSessionLivenessCache } from '../src/control/session-liveness.mjs';
import { pinnedHttpsRequest } from '../src/control/tls-pin.mjs';
import { buildClientUiState } from '../src/server/client-state.mjs';
import { registerTaskActions } from '../src/server/actions/task.mjs';
import {
  THIN_CLIENT_WRITE_ACTIONS,
  handleThinClientUiAction,
  handleThinClientWindowHandshake,
} from '../src/server/thin-client-writes.mjs';
import { drainChannelInbox } from '../src/shared/channels/engine/inbound.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { loadConfig, normalizeConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import {
  executeBindWithPendingRebind,
  getPendingRebind,
} from '../src/shared/operations/pending-rebinds.mjs';
import { opReleaseSlot } from '../src/shared/operations/tasks.mjs';
import { selectDispatchTargets } from '../src/shared/pool-scheduler.mjs';
import { createControlHost } from '../src/sidecar/control-host.mjs';
import { createSidecarRunner } from '../src/sidecar/daemon.mjs';
import { createMockHostAdapter, installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';
import { pairNode } from './helpers/thin-client-ui-harness.mjs';

installHostEnvIsolationHooks(test);

const SCOPE_ALPHA = 'github.com|default|acme/alpha';
const CONV_A = '1111aaaa-1111-4111-8111-111111111111';
const CONV_B = '2222bbbb-2222-4222-8222-222222222222';
const CONV_C = '3333cccc-3333-4333-8333-333333333333';
const CONV_NEW = '4444dddd-4444-4444-8444-444444444444';
const RUN_BUSY = 'CASCADE_RUN_STATUS_RUNNING';
const RUN_IDLE = 'CASCADE_RUN_STATUS_IDLE';

function makeTmpDir(t, prefix = 'gtd-pr298-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function useIsolatedDataDir(t, dir) {
  const prev = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  closeSharedDb();
  t.after(() => {
    closeSharedDb();
    if (prev === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prev;
  });
}

function parseToolBody(res) {
  if (res?.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  return JSON.parse(res?.content?.[0]?.text || '{}');
}

function getToolText(res) {
  return String(res?.content?.[0]?.text || '');
}

async function waitUntil(pred, timeoutMs = 2500, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return await pred();
}

function makeSub(overrides = {}) {
  return {
    id: 'sub:alpha:worker',
    name: 'Worker',
    repo: 'acme/alpha',
    scopeKey: SCOPE_ALPHA,
    unit: 'Worker',
    role: 'worker',
    routeMode: 'per-role',
    conversationId: CONV_A,
    hostId: 'antigravity',
    enabled: true,
    maxConcurrent: 1,
    ...overrides,
  };
}

function makePoolSub(overrides = {}) {
  const memberId = overrides.memberId || 'worker-a';
  const unit = overrides.unit || 'Worker-A';
  const hostId = overrides.hostId || 'antigravity';
  const conversationId = overrides.conversationId !== undefined ? overrides.conversationId : CONV_A;
  return makeSub({
    routeMode: 'pool',
    conversationId: '',
    ...overrides,
    poolMembers: overrides.poolMembers || [
      { memberId, unit, windowMode: 'bound', conversationId, hostId, enabled: true, maxConcurrent: 1 },
    ],
  });
}

function makeCfg(subscriptions, overrides = {}) {
  return normalizeConfig({
    dispatchEnabled: true,
    pollIntervalSec: 3600,
    repos: [
      {
        id: 'repo:alpha',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        enabled: true,
      },
    ],
    subscriptions,
    ...overrides,
  });
}

function setupDbAndConfig(t, subscriptions, overrides = {}) {
  const dir = makeTmpDir(t);
  useIsolatedDataDir(t, dir);
  const configPath = path.join(dir, 'config.json');
  const dbPath = path.join(dir, 'dispatch.db');
  const cfg = makeCfg(subscriptions, overrides);
  saveConfig(cfg, configPath);
  const db = new DispatchDb(dbPath);
  t.after(() => db.close());
  return { dir, configPath, dbPath, db, cfg };
}

function seedOccupancy(db, subscriptionId, number = 10, extra = {}) {
  db.acquireOccupancy({
    memberId: extra.memberId || subscriptionId,
    subscriptionId,
    scopeKey: extra.scopeKey || SCOPE_ALPHA,
    repo: 'acme/alpha',
    number,
    slot: extra.slot || 'default',
    conversationId: extra.conversationId || CONV_A,
    unit: extra.unit || 'Worker',
    ttlMs: extra.ttlMs ?? 45 * 60_000,
    nowMs: extra.nowMs ?? Date.now(),
  });
}

function seedPendingRebindKv(db, { subscriptionId, memberId = '', targetConversationId = CONV_NEW, ...rest }) {
  const key = `${subscriptionId}:${memberId}`;
  const prev = db.getKv('pending_rebinds', {});
  const rec = {
    subscriptionId,
    memberId,
    scopeKey: rest.scopeKey || SCOPE_ALPHA,
    targetNodeId: rest.targetNodeId || '',
    targetHostId: rest.targetHostId || 'antigravity',
    targetConversationId,
    windowMode: rest.windowMode || 'bound',
    requestedByNodeId: rest.requestedByNodeId || '',
    requestedByHostId: rest.requestedByHostId || 'antigravity',
    requestedAtMs: rest.requestedAtMs ?? Date.now(),
    revision: rest.revision ?? 1,
    reason: rest.reason || 'target_busy',
  };
  db.setKv('pending_rebinds', { ...(prev || {}), [key]: rec }, rec.requestedAtMs);
  return rec;
}

function makeFakeApiHost(getProbeResult) {
  return {
    id: 'antigravity',
    name: 'Antigravity',
    capabilities: { livenessProbe: 'api', lifecycleHooks: 'none', sidecarHost: 'managed-child' },
    listSessions: async () => getProbeResult(),
    extractMetaConversationId: (m) => String(m?.conversationId || '').trim(),
    getHandshakeFallbackHint: () => 'use cli',
  };
}

function signReq(method, reqPath, rawBody, sender, center, controlEpoch = 1) {
  return signEnvelope({
    senderNodeId: sender.nodeId,
    targetNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    controlEpoch,
    method,
    path: reqPath,
    rawBody,
    privKeyPem: sender.privKeyPem,
  });
}

async function signedPost(srv, center, sender, reqPath, payload) {
  const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
  return pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: reqPath,
    body: rawBody,
    envelope: signReq('POST', reqPath, rawBody, sender, center),
  });
}

async function startCenterWithPeer(t, subscriptions, opts = {}) {
  const ctx = setupDbAndConfig(t, subscriptions, opts.cfgOverrides || {});
  const centerDir = path.join(ctx.dir, 'center-id');
  const peerDir = path.join(ctx.dir, 'peer-id');
  const center = loadOrCreateNodeIdentity(centerDir);
  const peer = loadOrCreateNodeIdentity(peerDir);
  const clusterId = 'cluster:test-298';
  ctx.db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId });
  pairNode(ctx.db, clusterId, center, peer, 'Remote-Peer');
  const server = await createControlServer({
    db: ctx.db,
    identity: center,
    clusterId,
    configPath: ctx.configPath,
    centerHostId: opts.centerHostId || 'antigravity',
    hostAdapter: opts.hostAdapter || null,
    livenessPollIntervalMs: opts.livenessPollIntervalMs ?? 0,
    ...(opts.onRebindSettled ? { onRebindSettled: opts.onRebindSettled } : {}),
  });
  t.after(() => server.close());
  return { ...ctx, center, peer, clusterId, server };
}

async function startPairedClient(t, { server, center, peer, hostAdapter }) {
  const client = createControlClient({
    identity: peer,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: server.url,
      expectedPubKeyFp: center.pubKeyFp,
      registryUrl: '',
    },
    hostAdapter,
  });
  t.after(() => client.stop());
  await client.start();
  return client;
}

// =========================================================================
// 1. Drain Gate: pool-scheduler.mjs
// =========================================================================

test('AC-1: selectDispatchTargets gates all non-pool modes (per-role, ephemeral, active-pane, notify-only) via real executeBindWithPendingRebind; force bypasses', async (t) => {
  const subs = ['per-role', 'ephemeral', 'active-pane', 'notify-only'].map((routeMode) =>
    makeSub({
      id: `sub:${routeMode}`,
      unit: `Unit-${routeMode}`,
      routeMode,
      hostId: 'deepseek-harness',
      conversationId: routeMode === 'per-role' ? CONV_A : '',
    })
  );
  const { db, configPath } = setupDbAndConfig(t, subs);
  const itemOther = { repo: 'acme/alpha', scope_key: SCOPE_ALPHA, number: 109, labels: [] };

  for (const sub of subs) {
    seedOccupancy(db, sub.id, 101, { unit: sub.unit });
    const bindRes = await executeBindWithPendingRebind({
      db,
      configPath,
      subscriptionId: sub.id,
      ...(sub.routeMode === 'per-role'
        ? { windowMode: 'unbind' }
        : { conversationId: CONV_NEW, windowMode: 'bound' }),
      hostId: 'deepseek-harness',
      livenessProbe: 'none',
    });
    assert.equal(bindRes.pending, true, `${sub.routeMode} bind should queue pendingRebind while occupied`);

    const gated = selectDispatchTargets(db, sub, itemOther, {});
    assert.equal(gated.targets[0]?.status, 'queued_busy', `${sub.routeMode} should return queued_busy`);
    assert.equal(gated.targets[0]?.reason, 'pending_rebind_draining', `${sub.routeMode} should report pending_rebind_draining`);
    assert.equal(gated.targets[0]?.routeMode, sub.routeMode, `${sub.routeMode} must preserve routeMode`);

    const forced = selectDispatchTargets(db, sub, itemOther, {}, { force: true });
    assert.equal(forced.targets[0]?.status, 'ready', `${sub.routeMode} force:true should bypass drain gate`);
  }
});

test('AC-1: selectDispatchTargets pool excludes only draining member and queues when all eligible members drain or are busy', (t) => {
  const { db } = setupDbAndConfig(t, []);
  const poolSub = makeSub({
    id: 'sub:pool',
    routeMode: 'pool',
    conversationId: '',
    poolMembers: [
      { memberId: 'worker-a', unit: 'Worker-A', conversationId: CONV_A, hostId: 'antigravity', enabled: true, maxConcurrent: 1 },
      { memberId: 'worker-b', unit: 'Worker-B', conversationId: CONV_B, hostId: 'antigravity', enabled: true, maxConcurrent: 1 },
    ],
  });
  const item = { repo: 'acme/alpha', scope_key: SCOPE_ALPHA, number: 102, labels: [] };

  seedPendingRebindKv(db, { subscriptionId: poolSub.id, memberId: 'worker-a' });
  const partial = selectDispatchTargets(db, poolSub, item, {});
  assert.equal(partial.targets[0]?.status, 'ready');
  assert.equal(partial.targets[0]?.memberId, 'worker-b');

  seedOccupancy(db, poolSub.id, 103, { memberId: 'worker-b', unit: 'Worker-B', conversationId: CONV_B });
  const allBlocked = selectDispatchTargets(db, poolSub, item, {});
  assert.equal(allBlocked.targets[0]?.status, 'queued_busy');

  const forced = selectDispatchTargets(db, poolSub, item, {}, { force: true });
  assert.equal(forced.targets[0]?.status, 'ready');
});

test('AC-3: selectDispatchTargets tolerates minimal mock db missing getKv', () => {
  const sub = makeSub({ id: 'sub:mock', routeMode: 'per-role', conversationId: CONV_A });
  const mockDb = {
    listActiveOccupancy: () => [],
    countActiveOccupancyForSubscription: () => 0,
  };
  const res = selectDispatchTargets(
    mockDb,
    sub,
    { repo: 'acme/alpha', scope_key: SCOPE_ALPHA, number: 104, labels: [] },
    {}
  );
  assert.equal(res.targets[0]?.status, 'ready');
});

// =========================================================================
// 2. Control Slack Channel Deferral: inbound.mjs
// =========================================================================

test('AC-1: drainChannelInbox keeps Control messages in pending status while pendingRebind exists and delivers after clear', async (t) => {
  const ctrlSub = makeSub({
    id: 'sub:alpha:ctrl',
    unit: 'Control',
    role: 'control',
    routeMode: 'per-role',
    conversationId: CONV_A,
    humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C123', channelName: 'ctrl-alpha' },
  });
  const { db, cfg } = setupDbAndConfig(t, [ctrlSub]);
  db.enqueueChannelInbox({
    eventKey: 'slack:C123:1001.0001',
    subscriptionId: ctrlSub.id,
    scopeKey: SCOPE_ALPHA,
    provider: 'slack',
    channelId: 'C123',
    messageId: '1001.0001',
    threadId: '1001.0001',
    senderId: 'U1',
    senderName: 'Alice',
    textPreview: 'status?',
    prompt: 'check status',
    status: 'pending',
  });
  seedPendingRebindKv(db, { subscriptionId: ctrlSub.id, memberId: '' });

  let execCalls = 0;
  const execFn = async () => {
    execCalls += 1;
    return { stdout: '{}', stderr: '' };
  };
  const hostAdapter = createMockHostAdapter({ execFn });
  const deferred = await drainChannelInbox(db, cfg, { execFn, hostAdapter, awaitInboxDrain: true });
  assert.equal(deferred.deferredCount, 1);
  assert.equal(execCalls, 0);
  const rowAfter = db.conn.prepare('SELECT status FROM channel_inbox WHERE event_key = ?').get('slack:C123:1001.0001');
  assert.equal(rowAfter?.status, 'pending', 'must remain pending instead of waiting_target');

  db.setKv('pending_rebinds', {}, Date.now());
  const drained = await drainChannelInbox(db, cfg, { execFn, hostAdapter, awaitInboxDrain: true });
  assert.equal(drained.deferredCount, 0);
  assert.ok(drained.dispatchedCount >= 1 || execCalls >= 1);
});

// =========================================================================
// 3. Sidecar daemon.mjs Auto-Promotion, Guards, KV Diff SSE & Drain
// =========================================================================

test('AC-1 & AC-3: daemon runGithubTick guards livenessAvailable=false and promotes before runTickFn with displaced SSE', async (t) => {
  const subA = makePoolSub({ id: 'sub:alpha:a', memberId: 'worker-a', unit: 'Worker-A', conversationId: CONV_A });
  const subB = makePoolSub({ id: 'sub:alpha:b', memberId: 'worker-b', unit: 'Worker-B', conversationId: CONV_B });
  const { db, configPath } = setupDbAndConfig(t, [subA, subB]);
  seedPendingRebindKv(db, { subscriptionId: subA.id, memberId: 'worker-a', targetConversationId: CONV_B });

  const published = [];
  const controlHost = { publishEvent: (evt) => published.push(evt), syncWithConfig: async () => {} };
  const makeProbeHost = (fn) => makeFakeApiHost(fn);

  // Tick 1: explicit available: false must NOT promote
  let tick1Done = false;
  const r1 = createSidecarRunner({
    configPath,
    getDbFn: () => db,
    loadConfigFn: () => loadConfig(configPath),
    hostAdapter: makeProbeHost(async () => ({ available: false, sessions: [] })),
    listLocalConversationsFn: async () => ({ available: false, sessions: [] }),
    runTickFn: async () => { tick1Done = true; },
    controlHost,
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
  });
  r1.start();
  assert.ok(await waitUntil(() => tick1Done));
  await r1.stop({ closeDb: false });
  assert.ok(getPendingRebind(db, { subscriptionId: subA.id, memberId: 'worker-a' }), 'must not promote when livenessAvailable=false');
  assert.equal(loadConfig(configPath).subscriptions.find((s) => s.id === subA.id).poolMembers[0].conversationId, CONV_A);

  // Tick 2: thrown probe must NOT promote
  let tick2Done = false;
  const r2 = createSidecarRunner({
    configPath,
    getDbFn: () => db,
    loadConfigFn: () => loadConfig(configPath),
    hostAdapter: makeProbeHost(async () => { throw new Error('probe down'); }),
    listLocalConversationsFn: async () => { throw new Error('probe down'); },
    runTickFn: async () => { tick2Done = true; },
    controlHost,
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
  });
  r2.start();
  assert.ok(await waitUntil(() => tick2Done));
  await r2.stop({ closeDb: false });
  assert.ok(getPendingRebind(db, { subscriptionId: subA.id, memberId: 'worker-a' }), 'must not promote when probe throws');

  // Tick 3: available: true & idle promotes BEFORE runTickFn runs and emits displaced SSE without targetConversationId
  let observedConvInTick = '';
  let observedPendingInTick = 'unset';
  let tick3Done = false;
  const r3 = createSidecarRunner({
    configPath,
    getDbFn: () => db,
    loadConfigFn: () => loadConfig(configPath),
    hostAdapter: makeProbeHost(async () => ({
      available: true,
      sessions: [
        { id: CONV_A, runState: RUN_IDLE },
        { id: CONV_B, runState: RUN_IDLE },
      ],
    })),
    listLocalConversationsFn: async () => ({
      available: true,
      sessions: [
        { id: CONV_A, runState: RUN_IDLE },
        { id: CONV_B, runState: RUN_IDLE },
      ],
    }),
    runTickFn: async () => {
      observedConvInTick = loadConfig(configPath).subscriptions.find((s) => s.id === subA.id).poolMembers[0].conversationId;
      observedPendingInTick = getPendingRebind(db, { subscriptionId: subA.id, memberId: 'worker-a' });
      tick3Done = true;
    },
    controlHost,
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
  });
  r3.start();
  assert.ok(await waitUntil(() => tick3Done));
  await r3.stop({ closeDb: false });

  assert.equal(observedConvInTick, CONV_B, 'promotion must run before runTickFn');
  assert.equal(observedPendingInTick, null, 'pendingRebind must be cleared before runTickFn');
  const bindingEvts = published.filter((e) => e?.type === 'binding_updated');
  assert.ok(bindingEvts.some((e) => e.data?.subscriptionId === subA.id && e.data?.promoted === true));
  assert.ok(bindingEvts.some((e) => e.data?.subscriptionId === subB.id && e.data?.displaced === true));
  for (const evt of bindingEvts) {
    assert.equal(Object.prototype.hasOwnProperty.call(evt.data || {}, 'targetConversationId'), false);
  }
});

test('AC-3: daemon defers auto-promotion when displaced target is busy and promotes after displaced releases', async (t) => {
  const subA = makePoolSub({ id: 'sub:alpha:a', memberId: 'worker-a', unit: 'Worker-A', conversationId: CONV_A });
  const subB = makePoolSub({ id: 'sub:alpha:b', memberId: 'worker-b', unit: 'Worker-B', conversationId: CONV_B });
  const { db, configPath } = setupDbAndConfig(t, [subA, subB]);
  seedOccupancy(db, subB.id, 201, { memberId: 'worker-b', unit: 'Worker-B', conversationId: CONV_B });
  seedPendingRebindKv(db, { subscriptionId: subA.id, memberId: 'worker-a', targetConversationId: CONV_B });

  const host = makeFakeApiHost(async () => ({
    available: true,
    sessions: [
      { id: CONV_A, runState: RUN_IDLE },
      { id: CONV_B, runState: RUN_IDLE },
    ],
  }));

  let done1 = false;
  const r1 = createSidecarRunner({
    configPath,
    getDbFn: () => db,
    loadConfigFn: () => loadConfig(configPath),
    hostAdapter: host,
    listLocalConversationsFn: async () => host.listSessions(),
    runTickFn: async () => { done1 = true; },
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
  });
  r1.start();
  assert.ok(await waitUntil(() => done1));
  await r1.stop({ closeDb: false });
  assert.ok(getPendingRebind(db, { subscriptionId: subA.id, memberId: 'worker-a' }), 'must defer when displaced target B is busy');
  assert.equal(loadConfig(configPath).subscriptions.find((s) => s.id === subB.id).poolMembers[0].conversationId, CONV_B);

  db.releaseOccupancy({ scopeKey: SCOPE_ALPHA, subscriptionId: subB.id });
  let done2 = false;
  const r2 = createSidecarRunner({
    configPath,
    getDbFn: () => db,
    loadConfigFn: () => loadConfig(configPath),
    hostAdapter: host,
    listLocalConversationsFn: async () => host.listSessions(),
    runTickFn: async () => { done2 = true; },
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
  });
  r2.start();
  assert.ok(await waitUntil(() => done2));
  await r2.stop({ closeDb: false });
  assert.equal(getPendingRebind(db, { subscriptionId: subA.id, memberId: 'worker-a' }), null);
  assert.equal(loadConfig(configPath).subscriptions.find((s) => s.id === subA.id).poolMembers[0].conversationId, CONV_B);
  assert.equal(loadConfig(configPath).subscriptions.find((s) => s.id === subB.id).poolMembers[0].conversationId, '');
});

test('AC-3: deepseek-harness (livenessProbe=none) strictly relies on occupancy release or 45m expiry', async (t) => {
  const dshAdapter = getHostAdapter('deepseek-harness');
  assert.equal(dshAdapter.capabilities.livenessProbe, 'none');
  const sub = makePoolSub({ id: 'sub:alpha:dsh', memberId: 'worker-a', hostId: 'deepseek-harness', conversationId: CONV_A });
  const { db, configPath } = setupDbAndConfig(t, [sub]);
  const t0 = 1_700_000_000_000;
  seedOccupancy(db, sub.id, 301, { memberId: 'worker-a', nowMs: t0, ttlMs: 45 * 60_000 });
  seedPendingRebindKv(db, { subscriptionId: sub.id, memberId: 'worker-a', targetHostId: 'deepseek-harness', targetConversationId: CONV_NEW, requestedAtMs: t0 });

  let done1 = false;
  const r1 = createSidecarRunner({
    configPath,
    getDbFn: () => db,
    loadConfigFn: () => loadConfig(configPath),
    hostAdapter: dshAdapter,
    nowFn: () => t0 + 10_000,
    runTickFn: async () => { done1 = true; },
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
  });
  r1.start();
  assert.ok(await waitUntil(() => done1));
  await r1.stop({ closeDb: false });
  assert.ok(getPendingRebind(db, { subscriptionId: sub.id, memberId: 'worker-a' }), 'active occupancy must block dsh promotion');

  let done2 = false;
  const r2 = createSidecarRunner({
    configPath,
    getDbFn: () => db,
    loadConfigFn: () => loadConfig(configPath),
    hostAdapter: dshAdapter,
    nowFn: () => t0 + 46 * 60_000,
    runTickFn: async () => { done2 = true; },
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
  });
  r2.start();
  assert.ok(await waitUntil(() => done2));
  await r2.stop({ closeDb: false });
  assert.equal(getPendingRebind(db, { subscriptionId: sub.id, memberId: 'worker-a' }), null, 'expired occupancy should allow dsh promotion');
  assert.equal(loadConfig(configPath).subscriptions.find((s) => s.id === sub.id).poolMembers[0].conversationId, CONV_NEW);
});

test('AC-3: daemon configWatchTimer emits binding_updated once on KV add/delete without spamming and checks promotion', async (t) => {
  const sub = makePoolSub({ id: 'sub:alpha:watch', memberId: 'worker-a', hostId: 'deepseek-harness', conversationId: CONV_A });
  const { db, configPath } = setupDbAndConfig(t, [sub]);
  seedOccupancy(db, sub.id, 401, { memberId: 'worker-a' });

  const published = [];
  let initialTickDone = false;
  const runner = createSidecarRunner({
    configPath,
    getDbFn: () => db,
    loadConfigFn: () => loadConfig(configPath),
    hostAdapter: getHostAdapter('deepseek-harness'),
    runTickFn: async () => { initialTickDone = true; },
    controlHost: { publishEvent: (evt) => published.push(evt), syncWithConfig: async () => {} },
    configWatchIntervalMs: 40,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
  });
  runner.start();
  t.after(() => runner.stop({ closeDb: false }));
  assert.ok(await waitUntil(() => initialTickDone));

  published.length = 0;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(published.filter((e) => e?.type === 'binding_updated').length, 0, 'unchanged KV must emit 0 SSE');

  // External MCP process writes pending_rebinds directly while target is busy
  seedPendingRebindKv(db, { subscriptionId: sub.id, memberId: 'worker-a', targetHostId: 'deepseek-harness', targetConversationId: CONV_NEW, revision: 1 });
  assert.ok(await waitUntil(() => published.filter((e) => e?.type === 'binding_updated').length >= 1, 1500));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(published.filter((e) => e?.type === 'binding_updated').length, 1, 'add must emit exactly 1 SSE');

  // External delete (cancel) emits once and does not spam
  published.length = 0;
  db.setKv('pending_rebinds', {}, Date.now());
  assert.ok(await waitUntil(() => published.filter((e) => e?.type === 'binding_updated').length >= 1, 1500));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(published.filter((e) => e?.type === 'binding_updated').length, 1, 'delete must emit exactly 1 SSE');

  // External add followed by occupancy release auto-promotes on configWatchTimer
  seedPendingRebindKv(db, { subscriptionId: sub.id, memberId: 'worker-a', targetHostId: 'deepseek-harness', targetConversationId: CONV_NEW, revision: 2 });
  assert.ok(await waitUntil(() => getPendingRebind(db, { subscriptionId: sub.id, memberId: 'worker-a' }) !== null));
  db.releaseOccupancy({ scopeKey: SCOPE_ALPHA, subscriptionId: sub.id });
  assert.ok(await waitUntil(() => getPendingRebind(db, { subscriptionId: sub.id, memberId: 'worker-a' }) === null, 1500));
  assert.equal(loadConfig(configPath).subscriptions.find((s) => s.id === sub.id).poolMembers[0].conversationId, CONV_NEW);
});

test('AC-1: daemon triggers drainChannelsFn when a control pendingRebind is promoted', async (t) => {
  const ctrlSub = makeSub({
    id: 'sub:alpha:ctrl-drain',
    unit: 'Control',
    role: 'control',
    hostId: 'deepseek-harness',
    conversationId: '',
    humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C999', channelName: 'ctrl' },
  });
  const { db, configPath } = setupDbAndConfig(t, [ctrlSub]);
  seedPendingRebindKv(db, { subscriptionId: ctrlSub.id, targetHostId: 'deepseek-harness', targetConversationId: CONV_NEW });

  let drainCalls = 0;
  let tickDone = false;
  const runner = createSidecarRunner({
    configPath,
    getDbFn: () => db,
    loadConfigFn: () => loadConfig(configPath),
    hostAdapter: getHostAdapter('deepseek-harness'),
    drainChannelsFn: async () => { drainCalls += 1; },
    runTickFn: async () => { tickDone = true; },
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
  });
  runner.start();
  assert.ok(await waitUntil(() => tickDone));
  assert.ok(await waitUntil(() => drainCalls >= 1, 1500), 'control rebind promotion must trigger drainChannelsFn');
  await runner.stop({ closeDb: false });
  assert.equal(loadConfig(configPath).subscriptions.find((s) => s.id === ctrlSub.id).conversationId, CONV_NEW);
});

// =========================================================================
// 4. session-liveness.mjs & control/server.mjs Transition Promotion
// =========================================================================

test('AC-3: session-liveness onTransition emits idleScopeKeys and cachedAvailable to distinguish real busy->idle from outages', async (t) => {
  const sub = makeSub({ id: 'sub:alpha:lv', conversationId: CONV_A });
  const { db, configPath } = setupDbAndConfig(t, [sub]);
  let probe = { available: true, sessions: [{ id: CONV_A, runState: RUN_BUSY }] };
  const transitions = [];
  const cache = createSessionLivenessCache({
    hostAdapter: makeFakeApiHost(async () => probe),
    configPath,
    db,
    centerHostId: 'antigravity',
    minPublishIntervalMs: 0,
    ttlMs: 0,
    onTransition: (evt) => transitions.push(evt),
  });
  t.after(() => cache.stop());

  // idle -> busy
  await cache.refresh({ force: true });
  assert.equal(transitions.length, 1);
  assert.deepEqual(transitions[0].scopeKeys, [SCOPE_ALPHA]);
  assert.deepEqual(transitions[0].idleScopeKeys, []);
  assert.equal(transitions[0].cachedAvailable, true);

  // busy -> idle
  probe = { available: true, sessions: [{ id: CONV_A, runState: RUN_IDLE }] };
  await cache.refresh({ force: true });
  assert.equal(transitions.length, 2);
  assert.deepEqual(transitions[1].scopeKeys, [SCOPE_ALPHA]);
  assert.deepEqual(transitions[1].idleScopeKeys, [SCOPE_ALPHA]);
  assert.equal(transitions[1].cachedAvailable, true);

  // idle -> busy again
  probe = { available: true, sessions: [{ id: CONV_A, runState: RUN_BUSY }] };
  await cache.refresh({ force: true });
  assert.equal(transitions.length, 3);
  assert.deepEqual(transitions[2].idleScopeKeys, []);
  assert.equal(transitions[2].cachedAvailable, true);

  // probe outage true -> false
  probe = { available: false, sessions: [] };
  await cache.refresh({ force: true });
  assert.equal(transitions.length, 4);
  assert.equal(transitions[3].cachedAvailable, false);
  assert.deepEqual(transitions[3].idleScopeKeys, []);
});

test('AC-1 & AC-3: control server promotes only on real busy->idle with cachedAvailable=true and notifies onRebindSettled', async (t) => {
  const ctrlSub = makeSub({ id: 'sub:alpha:ctrl-srv', unit: 'Control', role: 'control', conversationId: CONV_A });
  const ctrlCancelSub = makeSub({
    id: 'sub:alpha:ctrl-cancel',
    unit: 'Control-Cancel',
    role: 'control',
    hostId: 'deepseek-harness',
    conversationId: CONV_C,
  });
  let probeCalls = 0;
  let probeState = { available: true, sessions: [{ id: CONV_A, runState: RUN_BUSY }] };
  const host = makeFakeApiHost(async () => {
    probeCalls += 1;
    return probeState;
  });
  const settledEvents = [];
  const ctx = await startCenterWithPeer(t, [ctrlSub, ctrlCancelSub], {
    hostAdapter: host,
    livenessPollIntervalMs: 30,
    onRebindSettled: (evt) => settledEvents.push(evt),
  });
  const cfgWithPeerOwner = loadConfig(ctx.configPath);
  cfgWithPeerOwner.subscriptions.find((s) => s.id === ctrlCancelSub.id).nodeId = ctx.peer.nodeId;
  saveConfig(cfgWithPeerOwner, ctx.configPath);
  const client = await startPairedClient(t, { ...ctx, hostAdapter: getHostAdapter('codex') });
  const receivedSse = [];
  const unsub = client.subscribeEvents((evt) => receivedSse.push(evt));
  t.after(unsub);

  assert.ok(await waitUntil(() => probeCalls >= 2, 1500));
  seedPendingRebindKv(ctx.db, {
    subscriptionId: ctrlSub.id,
    targetNodeId: '',
    targetHostId: '',
    targetConversationId: '',
    windowMode: 'unbind',
  });

  // Outage true -> false must NOT promote (wait past 2s default minPublishIntervalMs)
  probeState = { available: false, sessions: [] };
  await new Promise((r) => setTimeout(r, 2200));
  assert.ok(getPendingRebind(ctx.db, { subscriptionId: ctrlSub.id }), 'probe outage must not promote');
  assert.equal(settledEvents.length, 0);

  // Back to busy, then real busy -> idle must promote unbind and call onRebindSettled
  const pollsBeforeBusy = probeCalls;
  probeState = { available: true, sessions: [{ id: CONV_A, runState: RUN_BUSY }] };
  assert.ok(await waitUntil(() => probeCalls >= pollsBeforeBusy + 2, 1500));
  assert.ok(getPendingRebind(ctx.db, { subscriptionId: ctrlSub.id }));

  probeState = { available: true, sessions: [{ id: CONV_A, runState: RUN_IDLE }] };
  assert.ok(await waitUntil(() => getPendingRebind(ctx.db, { subscriptionId: ctrlSub.id }) === null, 4500));
  assert.equal(loadConfig(ctx.configPath).subscriptions.find((s) => s.id === ctrlSub.id).conversationId, '');
  assert.ok(await waitUntil(() => settledEvents.length >= 1, 1500), 'control promotion must invoke onRebindSettled');
  assert.ok(await waitUntil(() => receivedSse.some((e) => e?.type === 'binding_updated'), 1500));

  // Cancel on control role (owned by peer) must also invoke onRebindSettled
  settledEvents.length = 0;
  seedPendingRebindKv(ctx.db, {
    subscriptionId: ctrlCancelSub.id,
    targetNodeId: ctx.peer.nodeId,
    targetHostId: 'deepseek-harness',
    targetConversationId: '',
    windowMode: 'unbind',
    revision: 2,
  });
  const cancelRes = await signedPost(ctx.server, ctx.center, ctx.peer, '/v1/roles/pending-rebind', {
    subscriptionId: ctrlCancelSub.id,
    action: 'cancel',
  });
  assert.equal(cancelRes.status, 200);
  assert.ok(settledEvents.length >= 1, 'control cancel must invoke onRebindSettled');
});

test('AC-3: createControlHost forwards onRebindSettled to control server on cancel', async (t) => {
  const ctrlSub = makeSub({ id: 'sub:alpha:ctrl-host', unit: 'Control', role: 'control', hostId: 'deepseek-harness', conversationId: CONV_A });
  const ctx = setupDbAndConfig(t, [ctrlSub]);
  const center = loadOrCreateNodeIdentity(ctx.dir);
  const peer = loadOrCreateNodeIdentity(path.join(ctx.dir, 'peer-id'));
  const clusterId = 'cluster:host-298';
  ctx.db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId });
  pairNode(ctx.db, clusterId, center, peer, 'Remote-Peer');
  // Authorize peer as control owner so cancel passes isControlBoundToOtherNode
  const updatedCfg = loadConfig(ctx.configPath);
  updatedCfg.subscriptions[0].nodeId = peer.nodeId;
  saveConfig(updatedCfg, ctx.configPath);
  const settledEvents = [];
  const controlHost = createControlHost({
    getDbFn: () => ctx.db,
    getDataDirFn: () => ctx.dir,
    configPath: ctx.configPath,
    hostAdapter: getHostAdapter('deepseek-harness'),
    forceEnable: true,
    host: '127.0.0.1',
    port: 0,
    createDiscoveryFn: null,
    onRebindSettled: (evt) => settledEvents.push(evt),
  });
  t.after(() => controlHost.stop());
  const started = await controlHost.start();
  assert.equal(started.started, true);

  seedPendingRebindKv(ctx.db, {
    subscriptionId: ctrlSub.id,
    targetNodeId: peer.nodeId,
    targetHostId: 'deepseek-harness',
    targetConversationId: CONV_NEW,
  });
  const res = await signedPost(started.server, center, peer, '/v1/roles/pending-rebind', {
    subscriptionId: ctrlSub.id,
    action: 'cancel',
  });
  assert.equal(res.status, 200);
  assert.ok(settledEvents.length >= 1, 'control-host must forward onRebindSettled');
});

// =========================================================================
// 5. Release & Terminal Ack Auto-Promotion Triggers
// =========================================================================

test('AC-2: POST /v1/slots/release promotes idle pendingRebind and updates returned scope', async (t) => {
  const sub = makePoolSub({ id: 'sub:alpha:rel', memberId: 'worker-a', hostId: 'deepseek-harness', conversationId: CONV_A });
  const ctx = await startCenterWithPeer(t, [sub], { centerHostId: 'deepseek-harness' });
  seedOccupancy(ctx.db, sub.id, 501, { memberId: 'worker-a' });
  seedPendingRebindKv(ctx.db, {
    subscriptionId: sub.id,
    memberId: 'worker-a',
    targetNodeId: ctx.center.nodeId,
    targetHostId: 'deepseek-harness',
    targetConversationId: CONV_NEW,
  });

  const res = await signedPost(ctx.server, ctx.center, ctx.peer, '/v1/slots/release', {
    scopeKey: SCOPE_ALPHA,
    subscriptionId: sub.id,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.released, 1);
  assert.ok(await waitUntil(() => getPendingRebind(ctx.db, { subscriptionId: sub.id, memberId: 'worker-a' }) === null, 1500));
  assert.equal(loadConfig(ctx.configPath).subscriptions.find((s) => s.id === sub.id).poolMembers[0].conversationId, CONV_NEW);
  assert.deepEqual(res.body.scope?.pendingRebinds, []);
});

test('AC-2: ui_release_slot promotes pendingRebind and re-reads loadConfig before buildStateForCall', async (t) => {
  const sub = makePoolSub({ id: 'sub:alpha:ui-rel', memberId: 'worker-a', hostId: 'deepseek-harness', conversationId: CONV_A });
  const { db, configPath } = setupDbAndConfig(t, [sub]);
  seedOccupancy(db, sub.id, 502, { memberId: 'worker-a' });
  seedPendingRebindKv(db, { subscriptionId: sub.id, memberId: 'worker-a', targetHostId: 'deepseek-harness', targetConversationId: CONV_NEW });

  const handlers = new Map();
  let capturedCfg = null;
  registerTaskActions(
    (name, _def, fn) => handlers.set(name, fn),
    {
      stateRuntime: {
        buildStateForCall: async (_db, cfgArg) => {
          capturedCfg = cfgArg;
          return { ok: true };
        },
      },
    }
  );

  const res = await handlers.get('ui_release_slot')({ scopeKey: SCOPE_ALPHA, subscriptionId: sub.id }, {});
  assert.equal(parseToolBody(res).released, 1);
  assert.equal(getPendingRebind(db, { subscriptionId: sub.id, memberId: 'worker-a' }), null);
  assert.equal(loadConfig(configPath).subscriptions.find((s) => s.id === sub.id).poolMembers[0].conversationId, CONV_NEW);
  assert.equal(
    capturedCfg?.subscriptions?.find((s) => s.id === sub.id)?.poolMembers?.[0]?.conversationId,
    CONV_NEW,
    'ui_release_slot must reload config before buildStateForCall'
  );
});

test('AC-2: opReleaseSlot promotes idle pendingRebind while staying synchronous', async (t) => {
  const sub = makePoolSub({ id: 'sub:alpha:op-rel', memberId: 'worker-a', hostId: 'deepseek-harness', conversationId: CONV_A });
  const { db, configPath, cfg } = setupDbAndConfig(t, [sub]);
  seedOccupancy(db, sub.id, 503, { memberId: 'worker-a' });
  seedPendingRebindKv(db, { subscriptionId: sub.id, memberId: 'worker-a', targetHostId: 'deepseek-harness', targetConversationId: CONV_NEW });

  const out = opReleaseSlot(db, { scopeKey: SCOPE_ALPHA, subscriptionId: sub.id, cfg });
  assert.equal(out.released, 1);
  assert.ok(await waitUntil(() => getPendingRebind(db, { subscriptionId: sub.id, memberId: 'worker-a' }) === null, 1500));
  assert.equal(loadConfig(configPath).subscriptions.find((s) => s.id === sub.id).poolMembers[0].conversationId, CONV_NEW);
});

test('AC-2 & AC-3: POST /v1/dispatches/ack promotes on failed only and never on pending_pane transient retry', async (t) => {
  const subA = makePoolSub({ id: 'sub:alpha:ack-a', memberId: 'worker-a', unit: 'Worker-A', hostId: 'deepseek-harness', conversationId: CONV_A });
  const subB = makeSub({ id: 'sub:alpha:ack-b', unit: 'Worker-B', hostId: 'deepseek-harness', conversationId: CONV_B });
  const ctx = await startCenterWithPeer(t, [subA, subB], { centerHostId: 'deepseek-harness' });
  seedPendingRebindKv(ctx.db, {
    subscriptionId: subA.id,
    memberId: 'worker-a',
    targetNodeId: ctx.center.nodeId,
    targetHostId: 'deepseek-harness',
    targetConversationId: CONV_NEW,
  });

  const nowMs = Date.now();
  ctx.db.conn
    .prepare(
      `INSERT INTO dispatch_log (
         event_key, subscription_id, scope_key, git_host, account_id, repo, number, unit, slot,
         route_mode, target_conversation_id, target_node_id, target_host_id,
         status, delivery_id, claimed_node_id, claimed_host_id, retry_count, next_retry_at,
         detail, fallback_attempts_json, created_at, updated_at
       ) VALUES (?, ?, ?, 'github.com', 'default', 'acme/alpha', 601, 'Worker-B', 'default',
                 'per-role', ?, ?, 'deepseek-harness',
                 'pane_claimed', 'deliv-1', ?, 'deepseek-harness', 0, 0,
                 '', '[]', ?, ?)`
    )
    .run('evt:ack:601', subB.id, SCOPE_ALPHA, CONV_B, ctx.peer.nodeId, ctx.peer.nodeId, nowMs, nowMs);

  // Transient failure -> pending_pane must NOT trigger promotion of idle subA
  const retryAck = await signedPost(ctx.server, ctx.center, ctx.peer, '/v1/dispatches/ack', {
    eventKey: 'evt:ack:601',
    deliveryId: 'deliv-1',
    hostId: 'deepseek-harness',
    conversationId: CONV_B,
    success: false,
  });
  assert.equal(retryAck.status, 200);
  assert.equal(retryAck.body.status, 'pending_pane');
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(getPendingRebind(ctx.db, { subscriptionId: subA.id, memberId: 'worker-a' }), 'pending_pane must not trigger promotion');

  // Re-claim and ack terminal status: 'failed' -> MUST trigger promotion
  ctx.db.conn
    .prepare(
      `UPDATE dispatch_log SET status = 'pane_claimed', delivery_id = 'deliv-2', claimed_node_id = ?, claimed_host_id = 'deepseek-harness'
       WHERE event_key = 'evt:ack:601'`
    )
    .run(ctx.peer.nodeId);
  const failedAck = await signedPost(ctx.server, ctx.center, ctx.peer, '/v1/dispatches/ack', {
    eventKey: 'evt:ack:601',
    deliveryId: 'deliv-2',
    hostId: 'deepseek-harness',
    conversationId: CONV_B,
    status: 'failed',
  });
  assert.equal(failedAck.status, 200);
  assert.equal(failedAck.body.status, 'failed');
  assert.ok(await waitUntil(() => getPendingRebind(ctx.db, { subscriptionId: subA.id, memberId: 'worker-a' }) === null, 1500));
  assert.equal(loadConfig(ctx.configPath).subscriptions.find((s) => s.id === subA.id).poolMembers[0].conversationId, CONV_NEW);
});

// =========================================================================
// 6. Thin Client proto: 1 Passthrough
// =========================================================================

test('AC-2: control-client resolvePendingRebind, ui_pending_rebind, ui_bind_conversation, window_handshake and client-state passthrough', async (t) => {
  const codexAdapter = getHostAdapter('codex');
  const sub = makePoolSub({ id: 'sub:alpha:tc', memberId: 'worker-a', hostId: 'codex', conversationId: CONV_A });
  const ctx = await startCenterWithPeer(t, [sub], { centerHostId: 'codex' });
  const client = await startPairedClient(t, { ...ctx, hostAdapter: codexAdapter });
  await client.fetchScopeState(SCOPE_ALPHA);

  assert.equal(THIN_CLIENT_WRITE_ACTIONS.has('ui_pending_rebind'), true);
  assert.equal(typeof client.resolvePendingRebind, 'function');

  // Queue via ui_bind_conversation while busy
  seedOccupancy(ctx.db, sub.id, 701, { memberId: 'worker-a', unit: 'Worker', conversationId: CONV_A });
  const thinCfg = normalizeConfig({
    controlClient: { discoveryMode: 'manual', manualUrl: ctx.server.url, expectedPubKeyFp: ctx.center.pubKeyFp },
  });
  const bindBusyRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_bind_conversation',
      args: { params: { subscriptionId: sub.id, memberId: 'worker-a', conversationId: CONV_NEW, windowMode: 'bound', hostId: 'codex' } },
      extra: { _meta: {} },
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient: () => client,
    })
  );
  assert.equal(bindBusyRes.ok, true);
  assert.equal(bindBusyRes.pending, true);
  assert.equal(bindBusyRes.noop, false);
  assert.equal(bindBusyRes.boundConversationId, '');
  assert.equal(bindBusyRes.pendingRebind?.subscriptionId, sub.id);
  assert.equal(bindBusyRes.state?.pendingRebinds?.length, 1);

  // Cancel via client.resolvePendingRebind
  const cancelled = await client.resolvePendingRebind({ subscriptionId: sub.id, memberId: 'worker-a', action: 'cancel' });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.cancelled, true);
  assert.equal(getPendingRebind(ctx.db, { subscriptionId: sub.id, memberId: 'worker-a' }), null);

  // Re-queue via handleThinClientWindowHandshake while busy & check message wording
  const hsPendingRes = await handleThinClientWindowHandshake({
    args: { action: 'bind', subscriptionId: sub.id, memberId: 'worker-a', conversationId: CONV_NEW, host: 'codex' },
    extra: { _meta: {} },
    cfg: thinCfg,
    hostAdapter: codexAdapter,
    resolveThinClientState: async () => client.getState(),
    getActiveThinClient: () => client,
  });
  const hsPendingBody = parseToolBody(hsPendingRes);
  assert.equal(hsPendingBody.pending, true);
  assert.equal(hsPendingBody.noop, false);
  assert.equal(hsPendingBody.pendingRebind?.subscriptionId, sub.id);
  assert.doesNotMatch(getToolText(hsPendingRes), /Window bound to/i);

  // Apply via ui_pending_rebind
  const applyRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_pending_rebind',
      args: { params: { subscriptionId: sub.id, memberId: 'worker-a', action: 'apply' } },
      extra: { _meta: {} },
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient: () => client,
    })
  );
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.applied, true);
  assert.equal(applyRes.pendingRebind, null);
  assert.deepEqual(applyRes.state?.pendingRebinds, []);

  // Noop via handleThinClientWindowHandshake when already bound to CONV_NEW and idle
  ctx.db.releaseOccupancy({ scopeKey: SCOPE_ALPHA, subscriptionId: sub.id });
  const hsNoopRes = await handleThinClientWindowHandshake({
    args: { action: 'bind', subscriptionId: sub.id, memberId: 'worker-a', conversationId: CONV_NEW, host: 'codex' },
    extra: { _meta: {} },
    cfg: thinCfg,
    hostAdapter: codexAdapter,
    resolveThinClientState: async () => client.getState(),
    getActiveThinClient: () => client,
  });
  const hsNoopBody = parseToolBody(hsNoopRes);
  assert.equal(hsNoopBody.pending, false);
  assert.equal(hsNoopBody.noop, true);
  assert.equal(hsNoopBody.pendingRebind, null);
  assert.doesNotMatch(getToolText(hsNoopRes), /Window bound to/i);

  // Direct buildClientUiState projection check
  const sample = [{ subscriptionId: sub.id, memberId: '', revision: 3 }];
  assert.deepEqual(
    buildClientUiState({ clientState: { connectionState: 'online', scope: { pendingRebinds: sample } }, cfg: thinCfg, hostAdapter: codexAdapter }).pendingRebinds,
    sample
  );
  assert.deepEqual(
    buildClientUiState({ clientState: { connectionState: 'online', scope: {} }, cfg: thinCfg, hostAdapter: codexAdapter }).pendingRebinds,
    []
  );
});

test('AC-2 & AC-3: thin-client ui_wait_handshake ignores stale pendingRebind and matches fresh or SSE-pushed pendingRebind', async (t) => {
  const codexAdapter = getHostAdapter('codex');
  const sub = makePoolSub({ id: 'sub:alpha:wait', memberId: 'worker-a', hostId: 'codex', conversationId: CONV_A });
  const ctx = await startCenterWithPeer(t, [sub], { centerHostId: 'codex' });
  const client = await startPairedClient(t, { ...ctx, hostAdapter: codexAdapter });
  await client.fetchScopeState(SCOPE_ALPHA);
  const thinCfg = normalizeConfig({
    controlClient: { discoveryMode: 'manual', manualUrl: ctx.server.url, expectedPubKeyFp: ctx.center.pubKeyFp },
  });

  // Stale pendingRebind (requestedAtMs < startedAt) must time out
  const t0 = Date.now();
  seedPendingRebindKv(ctx.db, {
    subscriptionId: sub.id,
    memberId: 'worker-a',
    targetNodeId: ctx.center.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_B,
    requestedAtMs: t0 - 5000,
    revision: 1,
  });
  const staleRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_wait_handshake',
      args: { params: { action: 'bind', subscriptionId: sub.id, memberId: 'worker-a', scopeKey: SCOPE_ALPHA, startedAt: t0, waitTimeoutMs: 120 } },
      extra: { _meta: {} },
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient: () => client,
    })
  );
  assert.equal(staleRes.matched, false);
  assert.equal(staleRes.timedOut, true);

  // Already-present fresh pendingRebind (requestedAtMs >= startedAt) matches immediately
  seedPendingRebindKv(ctx.db, {
    subscriptionId: sub.id,
    memberId: 'worker-a',
    targetNodeId: ctx.center.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_B,
    requestedAtMs: t0 + 100,
    revision: 2,
  });
  const freshRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_wait_handshake',
      args: { params: { action: 'bind', subscriptionId: sub.id, memberId: 'worker-a', scopeKey: SCOPE_ALPHA, startedAt: t0, waitTimeoutMs: 1500 } },
      extra: { _meta: {} },
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient: () => client,
    })
  );
  assert.equal(freshRes.matched, true);
  assert.equal(freshRes.pending, true);
  assert.equal(freshRes.pendingRebind?.subscriptionId, sub.id);
  assert.ok(Array.isArray(freshRes.state?.pendingRebinds));

  // Wait started before bind wakes up via binding_updated SSE
  ctx.db.setKv('pending_rebinds', {}, Date.now());
  seedOccupancy(ctx.db, sub.id, 801, { memberId: 'worker-a' });
  const waitStartedAt = Date.now();
  const waitPromise = handleThinClientUiAction({
    action: 'ui_wait_handshake',
    args: { params: { action: 'bind', subscriptionId: sub.id, memberId: 'worker-a', scopeKey: SCOPE_ALPHA, startedAt: waitStartedAt, waitTimeoutMs: 2500 } },
    extra: { _meta: {} },
    cfg: thinCfg,
    hostAdapter: codexAdapter,
    getActiveThinClient: () => client,
  });
  await new Promise((r) => setTimeout(r, 80));
  await executeBindWithPendingRebind({
    db: ctx.db,
    configPath: ctx.configPath,
    subscriptionId: sub.id,
    memberId: 'worker-a',
    conversationId: CONV_NEW,
    windowMode: 'bound',
    nodeId: ctx.center.nodeId,
    hostId: 'codex',
    centerNodeId: ctx.center.nodeId,
    centerHostId: 'codex',
    events: ctx.server.events,
  });
  const sseRes = parseToolBody(await waitPromise);
  assert.equal(sseRes.matched, true);
  assert.equal(sseRes.pending, true);
  assert.equal(sseRes.pendingRebind?.subscriptionId, sub.id);
  assert.equal(sseRes.pendingRebind?.targetConversationId, '');
});

// =========================================================================
// 7. Judge Rework Regressions (Cross-Process Interleaving, SSE Dedup, CLI Batch & API Snapshot)
// =========================================================================

test('AC-1 & AC-3: second SQLite connection adding/updating/cancelling KV during fetchDaemonConversationsSnapshot emits 1 SSE each, survives 8 watch ticks, and drains control cancel', async (t) => {
  const subWorker = makePoolSub({ id: 'sub:alpha:interleave-w', memberId: 'worker-a', unit: 'Worker', role: 'worker', conversationId: CONV_A });
  const subCtrl = makeSub({
    id: 'sub:alpha:interleave-c',
    unit: 'Control',
    role: 'control',
    conversationId: CONV_B,
    humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C777', channelName: 'ctrl' },
  });
  const { db, configPath, dir } = setupDbAndConfig(t, [subWorker, subCtrl]);
  const db2 = new DispatchDb(path.join(dir, 'dispatch.db'));
  t.after(() => db2.close());
  seedOccupancy(db, subWorker.id, 901, { memberId: 'worker-a', unit: 'Worker', conversationId: CONV_A });

  const published = [];
  let drainCount = 0;
  let pendingHookAction = 'add_rev1';
  let hookTriggered = false;
  const host = makeFakeApiHost(async () => {
    if (!hookTriggered && pendingHookAction === 'add_rev1') {
      hookTriggered = true;
      // Second SQLite connection writes rev 1 DURING snapshot fetch
      await executeBindWithPendingRebind({
        db: db2,
        configPath,
        subscriptionId: subWorker.id,
        memberId: 'worker-a',
        conversationId: CONV_NEW,
        windowMode: 'bound',
        hostId: 'antigravity',
        livenessProbe: 'none',
      });
    } else if (!hookTriggered && pendingHookAction === 'cancel_ctrl') {
      hookTriggered = true;
      // Second SQLite connection cancels Control pendingRebind DURING snapshot fetch
      db2.setKv('pending_rebinds', {}, Date.now());
    }
    return {
      available: true,
      sessions: [
        { id: CONV_A, runState: RUN_BUSY },
        { id: CONV_B, runState: RUN_BUSY },
      ],
    };
  });

  // Case A: Add rev 1 during tick 1 snapshot fetch -> 1 SSE + 0 across 8 watch ticks
  const controlHost = {
    publishEvent: (evt) => published.push(evt),
    syncWithConfig: async () => {},
  };
  let runner = createSidecarRunner({
    configPath,
    getDbFn: () => db,
    loadConfigFn: () => loadConfig(configPath),
    hostAdapter: host,
    listLocalConversationsFn: async () => host.listSessions(),
    drainChannelsFn: async () => { drainCount += 1; },
    runTickFn: async () => {},
    controlHost,
    configWatchIntervalMs: 35,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
  });
  t.after(() => runner.stop({ closeDb: false }));
  runner.start();
  assert.ok(await waitUntil(() => published.filter((e) => e?.type === 'binding_updated').length >= 1, 1500));
  // Wait through >= 8 configWatchTimer cycles (~350ms)
  await new Promise((r) => setTimeout(r, 360));
  assert.equal(
    published.filter((e) => e?.type === 'binding_updated' && e.data?.revision === 1 && e.data?.pending === true).length,
    1,
    'cross-process rev 1 add during snapshot fetch must emit exactly 1 SSE across 8+ watch checks'
  );
  assert.equal(published.filter((e) => e?.type === 'binding_updated').length, 1);

  // Rev 2 update via second SQLite connection -> 1 SSE; delete -> 1 SSE
  await executeBindWithPendingRebind({
    db: db2,
    configPath,
    subscriptionId: subWorker.id,
    memberId: 'worker-a',
    conversationId: CONV_C,
    windowMode: 'bound',
    hostId: 'antigravity',
    livenessProbe: 'none',
  });
  assert.ok(await waitUntil(() => published.filter((e) => e?.type === 'binding_updated').length >= 2, 1500));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(published.filter((e) => e?.type === 'binding_updated').length, 2, 'rev 2 must emit once');

  db2.setKv('pending_rebinds', {}, Date.now());
  assert.ok(await waitUntil(() => published.filter((e) => e?.type === 'binding_updated').length >= 3, 1500));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(published.filter((e) => e?.type === 'binding_updated').length, 3, 'delete must emit once');
  await runner.stop({ closeDb: false });

  // Case B: Control pendingRebind cancelled by second SQLite connection during snapshot fetch -> 1 SSE + 1 drain
  published.length = 0;
  drainCount = 0;
  pendingHookAction = 'cancel_ctrl';
  hookTriggered = false;
  seedPendingRebindKv(db, {
    subscriptionId: subCtrl.id,
    targetHostId: 'antigravity',
    targetConversationId: CONV_NEW,
    revision: 1,
  });
  runner = createSidecarRunner({
    configPath,
    getDbFn: () => db,
    loadConfigFn: () => loadConfig(configPath),
    hostAdapter: host,
    listLocalConversationsFn: async () => host.listSessions(),
    drainChannelsFn: async () => { drainCount += 1; },
    runTickFn: async () => {},
    controlHost,
    configWatchIntervalMs: 35,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
  });
  t.after(() => runner.stop({ closeDb: false }));
  runner.start();
  assert.ok(await waitUntil(() => published.filter((e) => e?.type === 'binding_updated' && e.data?.cancelled === true).length >= 1, 1500));
  assert.ok(await waitUntil(() => drainCount >= 1, 1500), 'control cancel during snapshot fetch must trigger busy release drain');
  await new Promise((r) => setTimeout(r, 360));
  assert.equal(
    published.filter((e) => e?.type === 'binding_updated' && e.data?.cancelled === true).length,
    1,
    'control cancel during snapshot fetch must emit exactly 1 SSE across 8+ watch checks'
  );
  assert.equal(drainCount, 1, 'control cancel must trigger drain exactly once');
  await runner.stop({ closeDb: false });
});

test('AC-3: paired client + real controlHost + sidecar watcher emits exactly 1 SSE per Center bind/cancel across 2 rounds and 1 drain per control cancel', async (t) => {
  const ctrlSub = makeSub({
    id: 'sub:alpha:dedup-ctrl',
    unit: 'Control',
    role: 'control',
    hostId: 'codex',
    conversationId: CONV_A,
    humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C888', channelName: 'ctrl' },
  });
  const ctx = setupDbAndConfig(t, [ctrlSub]);
  const center = loadOrCreateNodeIdentity(ctx.dir);
  const peer = loadOrCreateNodeIdentity(path.join(ctx.dir, 'peer-id'));
  const clusterId = 'cluster:dedup-298';
  ctx.db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId });
  pairNode(ctx.db, clusterId, center, peer, 'Remote-Peer');
  const updatedCfg = loadConfig(ctx.configPath);
  updatedCfg.subscriptions[0].nodeId = peer.nodeId;
  saveConfig(updatedCfg, ctx.configPath);

  seedOccupancy(ctx.db, ctrlSub.id, 910, { unit: 'Control', conversationId: CONV_A });

  let drainCount = 0;
  const controlHost = createControlHost({
    getDbFn: () => ctx.db,
    getDataDirFn: () => ctx.dir,
    configPath: ctx.configPath,
    hostAdapter: getHostAdapter('codex'),
    forceEnable: true,
    host: '127.0.0.1',
    port: 0,
    createDiscoveryFn: null,
  });
  t.after(() => controlHost.stop());
  const started = await controlHost.start();
  assert.equal(started.started, true);

  let initialTickDone = false;
  const runner = createSidecarRunner({
    configPath: ctx.configPath,
    getDbFn: () => ctx.db,
    loadConfigFn: () => loadConfig(ctx.configPath),
    hostAdapter: getHostAdapter('codex'),
    listLocalConversationsFn: async () => ({ available: true, sessions: [{ id: CONV_A, runState: RUN_BUSY }] }),
    drainChannelsFn: async () => { drainCount += 1; },
    runTickFn: async () => { initialTickDone = true; },
    controlHost,
    configWatchIntervalMs: 30,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
  });
  runner.start();
  t.after(() => runner.stop({ closeDb: false }));
  assert.ok(await waitUntil(() => initialTickDone, 1500));

  const codexAdapter = getHostAdapter('codex');
  const client = await startPairedClient(t, { server: started.server, center, peer, hostAdapter: codexAdapter });
  await client.fetchScopeState(SCOPE_ALPHA);
  const receivedSse = [];
  const unsub = client.subscribeEvents((evt) => {
    if (evt?.type === 'binding_updated') receivedSse.push(evt);
  });
  t.after(unsub);
  const thinCfg = normalizeConfig({
    controlClient: { discoveryMode: 'manual', manualUrl: started.server.url, expectedPubKeyFp: center.pubKeyFp },
  });

  // Two full rounds of queue unbind + cancel via paired client while watcher polls every 30ms
  for (let round = 1; round <= 2; round += 1) {
    const bindRes = parseToolBody(
      await handleThinClientUiAction({
        action: 'ui_bind_conversation',
        args: { params: { subscriptionId: ctrlSub.id, windowMode: 'unbind', hostId: 'codex' } },
        extra: { _meta: {} },
        cfg: thinCfg,
        hostAdapter: codexAdapter,
        getActiveThinClient: () => client,
      })
    );
    assert.equal(bindRes.pending, true);
    await new Promise((r) => setTimeout(r, 150));

    const cancelRes = await client.resolvePendingRebind({ subscriptionId: ctrlSub.id, memberId: '', action: 'cancel' });
    assert.equal(cancelRes.cancelled, true);
    await new Promise((r) => setTimeout(r, 150));
  }

  assert.equal(receivedSse.length, 4, `2 rounds of (bind + cancel) must emit exactly 4 binding_updated SSEs, got ${receivedSse.length}`);
  assert.equal(receivedSse.filter((e) => e.data?.pending === true).length, 2);
  assert.equal(receivedSse.filter((e) => e.data?.cancelled === true).length, 2);
  assert.equal(drainCount, 2, '2 control cancels must trigger drainChannelsFn exactly 2 times');
});

test('AC-2: CLI batch task release-slot promotes all roles before DB closes without stderr errors', async (t) => {
  const subA = makePoolSub({ id: 'sub:alpha:cli-a', memberId: 'worker-a', unit: 'Worker-A', hostId: 'deepseek-harness', conversationId: CONV_A });
  const subB = makePoolSub({ id: 'sub:alpha:cli-b', memberId: 'worker-b', unit: 'Worker-B', hostId: 'deepseek-harness', conversationId: CONV_B });
  const { db, configPath, dir } = setupDbAndConfig(t, [subA, subB]);
  seedOccupancy(db, subA.id, 921, { memberId: 'worker-a', unit: 'Worker-A', conversationId: CONV_A });
  seedOccupancy(db, subB.id, 922, { memberId: 'worker-b', unit: 'Worker-B', conversationId: CONV_B });
  seedPendingRebindKv(db, { subscriptionId: subA.id, memberId: 'worker-a', targetHostId: 'deepseek-harness', targetConversationId: CONV_C });
  seedPendingRebindKv(db, { subscriptionId: subB.id, memberId: 'worker-b', targetHostId: 'deepseek-harness', targetConversationId: CONV_NEW });
  // Close test-process DB handle before spawning CLI child
  db.close();

  const binPath = path.resolve('bin/dispatch.mjs');
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [binPath, 'task', 'release-slot', '--repo', 'acme/alpha'],
    {
      env: {
        ...process.env,
        GITHUB_TASK_DISPATCH_DATA_DIR: dir,
        GTD_HOST_ID: 'deepseek-harness',
      },
      timeout: 15000,
    }
  );
  const cleanStderr = stderr
    .replace(/^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?\n?/gm, '')
    .replace(/^\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n?/gm, '')
    .trim();
  assert.equal(cleanStderr, '', `CLI stderr must be empty, got: ${stderr}`);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.released, 2);

  const verifyDb = new DispatchDb(path.join(dir, 'dispatch.db'));
  t.after(() => verifyDb.close());
  assert.deepEqual(verifyDb.getKv('pending_rebinds', {}), {}, 'both pending_rebinds must be cleared before CLI exit');
  const saved = loadConfig(configPath);
  assert.equal(saved.subscriptions.find((s) => s.id === subA.id).poolMembers[0].conversationId, CONV_C);
  assert.equal(saved.subscriptions.find((s) => s.id === subB.id).poolMembers[0].conversationId, CONV_NEW);
});

test('AC-2 & AC-3: API host missing snapshot queries listSessions or fails closed in opReleaseSlot and ui_release_slot', async (t) => {
  const sub = makePoolSub({ id: 'sub:alpha:api-rel', memberId: 'worker-a', hostId: 'antigravity', conversationId: CONV_A });
  const { db, configPath, cfg } = setupDbAndConfig(t, [sub]);
  let probeCalls = 0;
  let sessionState = { available: true, sessions: [{ id: CONV_A, runState: RUN_BUSY }] };
  const apiHost = makeFakeApiHost(async () => {
    probeCalls += 1;
    return sessionState;
  });

  // Queue while RUNNING via executeBindWithPendingRebind
  const queued = await executeBindWithPendingRebind({
    db,
    configPath,
    subscriptionId: sub.id,
    memberId: 'worker-a',
    conversationId: CONV_NEW,
    windowMode: 'bound',
    hostId: 'antigravity',
    livenessProbe: 'api',
    livenessAvailable: true,
    localConversations: [{ id: CONV_A, runState: RUN_BUSY }],
  });
  assert.equal(queued.pending, true);

  // 1. Explicit busy snapshot & explicit unavailable -> keep original binding
  seedOccupancy(db, sub.id, 931, { memberId: 'worker-a', conversationId: CONV_A });
  const resBusyExplicit = opReleaseSlot(db, {
    scopeKey: SCOPE_ALPHA,
    subscriptionId: sub.id,
    memberId: 'worker-a',
    cfg,
    configPath,
    hostAdapter: apiHost,
    livenessAvailable: true,
    localConversations: [{ id: CONV_A, runState: RUN_BUSY }],
  });
  await resBusyExplicit.promotionPromise;
  assert.ok(getPendingRebind(db, { subscriptionId: sub.id, memberId: 'worker-a' }), 'explicit RUNNING must block promotion');

  const resUnavailExplicit = opReleaseSlot(db, {
    scopeKey: SCOPE_ALPHA,
    subscriptionId: sub.id,
    memberId: 'worker-a',
    cfg,
    configPath,
    hostAdapter: apiHost,
    livenessAvailable: false,
    localConversations: [],
  });
  await resUnavailExplicit.promotionPromise;
  assert.ok(getPendingRebind(db, { subscriptionId: sub.id, memberId: 'worker-a' }), 'explicit livenessAvailable=false must block promotion');
  assert.equal(probeCalls, 0);

  // 2. Omitted snapshot with API adapter -> MUST query listSessions() and stay pending while RUNNING
  const resProbeBusy = opReleaseSlot(db, {
    scopeKey: SCOPE_ALPHA,
    subscriptionId: sub.id,
    memberId: 'worker-a',
    cfg,
    configPath,
    hostAdapter: apiHost,
  });
  await resProbeBusy.promotionPromise;
  assert.equal(probeCalls, 1, 'opReleaseSlot without snapshot must query API hostAdapter.listSessions');
  assert.ok(getPendingRebind(db, { subscriptionId: sub.id, memberId: 'worker-a' }), 'live RUNNING probe must keep pendingRebind');

  // 3. API adapter without listSessions & without snapshot -> fail closed (keep pendingRebind)
  const apiNoList = { id: 'antigravity', capabilities: { livenessProbe: 'api' } };
  const resFailClosed = opReleaseSlot(db, {
    scopeKey: SCOPE_ALPHA,
    subscriptionId: sub.id,
    memberId: 'worker-a',
    cfg,
    configPath,
    hostAdapter: apiNoList,
  });
  await resFailClosed.promotionPromise;
  assert.ok(getPendingRebind(db, { subscriptionId: sub.id, memberId: 'worker-a' }), 'API adapter missing listSessions and snapshot must fail closed');

  // 4. ui_release_slot with API adapter & missing resolveHostSessionsSnapshot -> queries listSessions and stays pending while RUNNING
  const handlers = new Map();
  registerTaskActions(
    (name, _def, fn) => handlers.set(name, fn),
    {
      hostAdapter: apiHost,
      stateRuntime: { buildStateForCall: async () => ({ ok: true }) },
    }
  );
  await handlers.get('ui_release_slot')({ scopeKey: SCOPE_ALPHA, subscriptionId: sub.id }, {});
  assert.equal(probeCalls, 2, 'ui_release_slot without resolveHostSessionsSnapshot must query listSessions');
  assert.ok(getPendingRebind(db, { subscriptionId: sub.id, memberId: 'worker-a' }), 'ui_release_slot must keep pendingRebind while RUNNING');

  // 5. Once live probe reports IDLE, opReleaseSlot promotes
  sessionState = { available: true, sessions: [{ id: CONV_A, runState: RUN_IDLE }] };
  const resIdle = opReleaseSlot(db, {
    scopeKey: SCOPE_ALPHA,
    subscriptionId: sub.id,
    memberId: 'worker-a',
    cfg,
    configPath,
    hostAdapter: apiHost,
  });
  await resIdle.promotionPromise;
  assert.equal(probeCalls, 3);
  assert.equal(getPendingRebind(db, { subscriptionId: sub.id, memberId: 'worker-a' }), null);
  assert.equal(loadConfig(configPath).subscriptions.find((s) => s.id === sub.id).poolMembers[0].conversationId, CONV_NEW);
});

test('AC-1 & AC-3: non-noop direct bind and noop bind clearing control pendingRebind emit single SSE and trigger drainChannelsFn once each', async (t) => {
  const ctrlSub = makeSub({
    id: 'sub:alpha:direct-clear-ctrl',
    unit: 'Control',
    role: 'control',
    hostId: 'codex',
    conversationId: '',
    humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C999', channelName: 'ctrl' },
  });
  const ctx = setupDbAndConfig(t, [ctrlSub]);
  const center = loadOrCreateNodeIdentity(ctx.dir);
  const peer = loadOrCreateNodeIdentity(path.join(ctx.dir, 'peer-id'));
  const clusterId = 'cluster:direct-clear-298';
  ctx.db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId });
  pairNode(ctx.db, clusterId, center, peer, 'Remote-Peer');
  const updatedCfg = loadConfig(ctx.configPath);
  updatedCfg.subscriptions[0].nodeId = peer.nodeId;
  saveConfig(updatedCfg, ctx.configPath);

  let hostRunState = RUN_BUSY;
  let sidecarRunState = RUN_BUSY;
  const controlHostAdapter = {
    ...getHostAdapter('codex'),
    capabilities: { ...getHostAdapter('codex').capabilities, livenessProbe: 'api' },
    listSessions: async () => ({ available: true, sessions: [{ id: CONV_A, runState: hostRunState }, { id: CONV_C, runState: hostRunState }] }),
  };

  const settledEvents = [];
  let drainCount = 0;
  const controlHost = createControlHost({
    getDbFn: () => ctx.db,
    getDataDirFn: () => ctx.dir,
    configPath: ctx.configPath,
    hostAdapter: controlHostAdapter,
    forceEnable: true,
    host: '127.0.0.1',
    port: 0,
    createDiscoveryFn: null,
    onRebindSettled: (evt) => { settledEvents.push(evt); },
  });
  t.after(() => controlHost.stop());
  const started = await controlHost.start();
  assert.equal(started.started, true);

  let initialTickDone = false;
  let watchConfigReadCount = 0;
  let holdWatcherLivenessPromise = null;
  let releaseWatcherLiveness = null;
  const pauseWatcherLiveness = () => {
    if (!holdWatcherLivenessPromise) {
      holdWatcherLivenessPromise = new Promise((resolve) => {
        releaseWatcherLiveness = () => {
          holdWatcherLivenessPromise = null;
          releaseWatcherLiveness = null;
          resolve();
        };
      });
    }
  };
  const runner = createSidecarRunner({
    configPath: ctx.configPath,
    getDbFn: () => ctx.db,
    loadConfigFn: () => {
      watchConfigReadCount += 1;
      return loadConfig(ctx.configPath);
    },
    hostAdapter: controlHostAdapter,
    listLocalConversationsFn: async () => {
      if (holdWatcherLivenessPromise) await holdWatcherLivenessPromise;
      return { available: true, sessions: [{ id: CONV_A, runState: sidecarRunState }, { id: CONV_C, runState: sidecarRunState }] };
    },
    drainChannelsFn: async () => { drainCount += 1; },
    runTickFn: async () => { initialTickDone = true; },
    controlHost,
    configWatchIntervalMs: 30,
    sleepWatchIntervalMs: 0,
    unrefTimers: true,
  });
  runner.start();
  t.after(() => {
    releaseWatcherLiveness?.();
    return runner.stop({ closeDb: false });
  });
  assert.ok(await waitUntil(() => initialTickDone, 1500));

  const client = await startPairedClient(t, { server: started.server, center, peer, hostAdapter: controlHostAdapter });
  await client.fetchScopeState(SCOPE_ALPHA);
  const receivedSse = [];
  const unsub = client.subscribeEvents((evt) => {
    if (evt?.type === 'binding_updated') receivedSse.push(evt);
  });
  t.after(unsub);
  const thinCfg = normalizeConfig({
    controlClient: { discoveryMode: 'manual', manualUrl: started.server.url, expectedPubKeyFp: center.pubKeyFp },
  });

  // 1. Queue rev 1 (unbound -> CONV_B) while busy
  seedOccupancy(ctx.db, ctrlSub.id, 940, { unit: 'Control', conversationId: CONV_A });
  const queueRes1 = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_bind_conversation',
      args: { params: { subscriptionId: ctrlSub.id, conversationId: CONV_B, windowMode: 'bound', hostId: 'codex' } },
      extra: { _meta: {} },
      cfg: thinCfg,
      hostAdapter: controlHostAdapter,
      getActiveThinClient: () => client,
    })
  );
  assert.equal(queueRes1.pending, true);
  assert.equal(queueRes1.pendingRebind?.revision, 1);
  assert.ok(await waitUntil(() => receivedSse.some((e) => e.data?.pending === true && e.data?.revision === 1), 1500));

  // 2. Pause watcher liveness probe before releasing occupancy so an interval tick cannot race
  // between releaseOccupancy() and directBindRes, then resume watcher ticks and verify single settlement.
  pauseWatcherLiveness();
  await new Promise((r) => setTimeout(r, 0));
  ctx.db.releaseOccupancy({ scopeKey: SCOPE_ALPHA, subscriptionId: ctrlSub.id });
  hostRunState = RUN_IDLE;
  const directBindRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_bind_conversation',
      args: { params: { subscriptionId: ctrlSub.id, conversationId: CONV_C, windowMode: 'bound', hostId: 'codex' } },
      extra: { _meta: {} },
      cfg: thinCfg,
      hostAdapter: controlHostAdapter,
      getActiveThinClient: () => client,
    })
  );
  assert.equal(directBindRes.pending, false);
  assert.equal(directBindRes.noop, false);
  assert.equal(directBindRes.pendingRebind, null);
  assert.equal(loadConfig(ctx.configPath).subscriptions[0].conversationId, CONV_C);
  assert.equal(getPendingRebind(ctx.db, { subscriptionId: ctrlSub.id }), null);

  const ticksAtDirectBind = watchConfigReadCount;
  releaseWatcherLiveness?.();
  sidecarRunState = RUN_IDLE;
  assert.ok(
    await waitUntil(
      () =>
        drainCount >= 1 &&
        settledEvents.length >= 1 &&
        receivedSse.some((e) => e.data?.clearedRevision === 1) &&
        watchConfigReadCount >= ticksAtDirectBind + 2,
      1500
    ),
    'non-noop direct bind clearing control pendingRebind must trigger drainChannelsFn, SSE clearedRevision=1, and survive watcher ticks'
  );

  assert.equal(drainCount, 1, 'non-noop direct bind clearing control pendingRebind must trigger drainChannelsFn exactly once');
  assert.equal(settledEvents.length, 1);
  assert.equal(settledEvents[0].action, 'direct_bind_clear');
  const clearedEvents1 = receivedSse.filter((e) => e.data?.clearedRevision === 1);
  assert.equal(clearedEvents1.length, 1, 'must emit exactly 1 clearedRevision=1 SSE across watcher ticks');
  assert.notEqual(clearedEvents1[0].data?.noop, true);
  assert.notEqual(clearedEvents1[0].data?.cancelled, true);
  assert.equal(receivedSse.length, 2, `expected 2 SSE events after queue + direct bind clear, got ${receivedSse.length}`);

  // 3. Control comparison: queue rev 2 (unbind on CONV_C), then noop bind back to CONV_C -> clears rev 2 with noop_clear + 1 more drain
  hostRunState = RUN_BUSY;
  sidecarRunState = RUN_BUSY;
  seedOccupancy(ctx.db, ctrlSub.id, 941, { unit: 'Control', conversationId: CONV_C });
  const queueRes2 = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_bind_conversation',
      args: { params: { subscriptionId: ctrlSub.id, windowMode: 'unbind', hostId: 'codex' } },
      extra: { _meta: {} },
      cfg: thinCfg,
      hostAdapter: controlHostAdapter,
      getActiveThinClient: () => client,
    })
  );
  assert.equal(queueRes2.pending, true);
  assert.equal(queueRes2.pendingRebind?.revision, 2);
  assert.ok(await waitUntil(() => receivedSse.some((e) => e.data?.pending === true && e.data?.revision === 2), 1500));

  assert.equal(getPendingRebind(ctx.db, { subscriptionId: ctrlSub.id })?.windowMode, 'unbind');
  assert.equal(loadConfig(ctx.configPath).subscriptions[0].conversationId, CONV_C);
  hostRunState = RUN_IDLE;
  const noopBindRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_bind_conversation',
      args: { params: { subscriptionId: ctrlSub.id, conversationId: CONV_C, windowMode: 'bound', hostId: 'codex' } },
      extra: { _meta: {} },
      cfg: thinCfg,
      hostAdapter: controlHostAdapter,
      getActiveThinClient: () => client,
    })
  );
  ctx.db.releaseOccupancy({ scopeKey: SCOPE_ALPHA, subscriptionId: ctrlSub.id });
  assert.equal(noopBindRes.pending, false);
  assert.equal(noopBindRes.noop, true);
  assert.equal(getPendingRebind(ctx.db, { subscriptionId: ctrlSub.id }), null);

  const ticksAtNoopBind = watchConfigReadCount;
  sidecarRunState = RUN_IDLE;
  assert.ok(
    await waitUntil(
      () =>
        drainCount >= 2 &&
        settledEvents.length >= 2 &&
        receivedSse.some((e) => e.data?.clearedRevision === 2) &&
        watchConfigReadCount >= ticksAtNoopBind + 2,
      1500
    )
  );

  assert.equal(drainCount, 2, 'noop bind clearing control pendingRebind must trigger drainChannelsFn once more');
  assert.equal(settledEvents.length, 2);
  assert.equal(settledEvents[1].action, 'noop_clear');
  const clearedEvents2 = receivedSse.filter((e) => e.data?.clearedRevision === 2);
  assert.equal(clearedEvents2.length, 1);
  assert.equal(clearedEvents2[0].data?.noop, true);
  assert.equal(receivedSse.length, 4, `expected 4 total SSE events across both rounds, got ${receivedSse.length}`);
});

test('Issue #332 AC-2: watcher & promoteReadyPendingRebinds prune target_node_revoked with SSE refresh and zero ghost bind', async (t) => {
  const { createSidecarPendingRebindsWatcher } = await import('../src/sidecar/pending-rebinds-watch.mjs');
  const poolSub = makePoolSub({
    poolMembers: [
      { memberId: 'worker-a', unit: 'Worker-A', windowMode: 'bound', conversationId: CONV_A, hostId: 'antigravity', enabled: true, maxConcurrent: 1 },
    ],
  });
  const { dir, configPath, db } = setupDbAndConfig(t, [poolSub]);
  const center = loadOrCreateNodeIdentity(dir);
  const peer = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-332-promo-peer-'));
  const now = Date.now();
  db.initOrGetClusterState({ clusterId: 'cluster-332-promo', centerNodeId: center.nodeId, nowMs: now });
  db.conn.prepare(
    `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, 'local', ?, ?)`
  ).run(peer.nodeId, peer.pubKeyPem, peer.pubKeyFp, 'Revoked Peer', 'cluster-332-promo', now, now + 5);

  seedPendingRebindKv(db, {
    subscriptionId: poolSub.id,
    memberId: 'worker-a',
    targetNodeId: peer.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_B,
    windowMode: 'bound',
    revision: 7,
    requestedAtMs: now,
  });

  const published = [];
  const watcher = createSidecarPendingRebindsWatcher({
    getDbFn: () => db,
    loadConfigFn: () => loadConfig(configPath),
    configPath,
    hostAdapter: makeFakeApiHost(() => ({ available: true, sessions: [] })),
    controlHost: {
      publishEvent: (evt) => published.push(evt),
      subscribeEvents: () => () => {},
    },
  });

  const res = await watcher.promoteWithSnapshot({ nowMs: now + 10, livenessAvailable: true, localConversations: [] });
  assert.equal(res.promoted.length, 0);
  assert.equal(res.pruned.length, 1);
  assert.equal(res.pruned[0].reason, 'target_node_revoked');
  assert.equal(getPendingRebind(db, { subscriptionId: poolSub.id, memberId: 'worker-a' }), null);

  const bindingEvts = published.filter((e) => e?.type === 'binding_updated');
  assert.equal(bindingEvts.length, 1);
  assert.equal(bindingEvts[0].data?.cancelled, true);
  assert.equal(bindingEvts[0].data?.pruned, true);
  assert.equal(bindingEvts[0].data?.reason, 'target_node_revoked');
  assert.notEqual(bindingEvts[0].data?.promoted, true);
  assert.notEqual(bindingEvts[0].data?.applied, true);

  // Subsequent watcher tick must NOT double-emit SSE
  await watcher.checkWatchTick();
  assert.equal(published.filter((e) => e?.type === 'binding_updated').length, 1);
});
