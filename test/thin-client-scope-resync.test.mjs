import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  buildClientSnapshotState,
  buildPublicDirectory,
  createInitialClientState,
  createInitialDirectoryState,
} from '../src/client/control-client-state.mjs';
import { buildClientUiState } from '../src/server/client-state.mjs';
import {
  commitThinClientScopeSnapshot,
  detachActiveThinClient,
  getActiveThinClient,
  hasCachedScopeSnapshot,
  invalidateScopeSnapshotCache,
  resolveThinClientState,
} from '../src/server/thin-client-runtime.mjs';
import { createSelfSignedTlsCert, loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { makeTmpDir, onCleanup } from './helpers/sidecar-cleanup.mjs';

const SCOPE_A = 'github.com|default|acme/alpha';
const SCOPE_B = 'github.com|default|acme/beta';
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function makeHostAdapter(id = 'custom.resync') {
  return {
    id,
    name: `Adapter ${id}`,
    capabilities: {
      dispatchTransport: 'mcp-tool',
      uiSurface: 'panel',
      sidecarControl: 'none',
    },
    getRuntimeStatus: () => ({ available: true }),
  };
}

function makeRichScope(scopeKey, { taskNumber = 101, subId = `sub:${scopeKey}:ctrl`, rebindId = 'reb-scope-v1' } = {}) {
  return {
    scopeKey,
    subscriptions: [
      { id: subId, scopeKey, unit: 'Control', role: 'control', enabled: true },
    ],
    tasks: [{ number: taskNumber, title: `Task ${taskNumber}`, stage: 'stage:work' }],
    tasksTruncated: true,
    occupancies: [{ unit: 'Worker-A', slot: 'default', number: taskNumber }],
    stageSummary: { 'stage:work': 1 },
    syncStates: { issues: 'ok' },
    agentStates: { [subId]: { status: 'working', isConversationActive: true } },
    syncSummary: { ok: 1, error: 0 },
    dependencySummary: {
      readyCount: 1,
      blockedCount: 0,
      cycleCount: 0,
      cycles: [],
      blockedTasks: [],
      cycleTasks: [],
    },
    identityMismatches: { default: { expected: 'alpha', actual: 'beta' } },
    dispatchLogs: [{ id: taskNumber, unit: 'Worker-A', status: 'sent' }],
    channelCursors: [{ channelId: 'C100', ts: '100.1' }],
    channelRuntimeStatus: { connected: true, mode: 'socket' },
    channelPreview: { channelId: 'C100', title: 'ctrl-alpha' },
    taskChannelThreads: [{ number: taskNumber, threadTs: '100.2' }],
    pendingQuickReplyThreads: [{ threadTs: '100.3', prompt: 'ok?' }],
    channelInboxItems: [{ id: 'inb-1', status: 'pending' }],
    channelInboxSummary: {
      pendingCount: 1,
      waitingTargetCount: 0,
      failedCount: 0,
      blockedHopCount: 0,
      items: [{ id: 'inb-1', status: 'pending' }],
    },
    factoryConfigDrift: { drifted: true, files: ['AGENTS.md'] },
    pendingRebinds: [{ id: rebindId, unit: 'Worker-A' }],
  };
}

function makeBaseDirectoryV1() {
  return {
    directoryHash: 'hash-v1',
    configuredScopeKeys: [SCOPE_A, SCOPE_B],
    repos: [
      { id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
      { id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true },
    ],
    dispatchEnabled: false,
    pollIntervalSec: 60,
    channelPollIntervalSec: 3,
    ephemeralSessionCleanup: 'archive',
    channelProviders: [],
    channelAccounts: [],
    channelAccountAvatars: {},
    channelScopeGaps: {},
    channelUserAuth: { slack: {} },
    githubAccounts: [],
    sidecar: { running: true, status: 'ok', lastTickAt: 100, lastError: '', updatedAt: 100, stale: false },
    auth: { ok: false, login: 'old-user', error: '' },
    githubAccountsAuth: { default: { ok: false, login: 'old-user', error: '' } },
    pairedPeersCount: 1,
  };
}

function makeBaseDirectoryV2() {
  return {
    directoryHash: 'hash-v2',
    configuredScopeKeys: [SCOPE_A, SCOPE_B],
    repos: [
      { id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
      { id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true },
      { id: 'rc', scopeKey: 'github.com|default|acme/gamma', repo: 'acme/gamma', enabled: true },
    ],
    dispatchEnabled: true,
    pollIntervalSec: 120,
    channelPollIntervalSec: 9,
    ephemeralSessionCleanup: 'delete',
    channelProviders: ['slack'],
    channelAccounts: [{ id: 'ch-1', provider: 'slack', name: 'Ops Slack' }],
    channelAccountAvatars: { 'ch-1': 'https://example.invalid/avatar.png' },
    channelScopeGaps: { 'ch-1': ['chat:write'] },
    channelUserAuth: { slack: { 'ch-1': { ok: true, userId: 'U1' } } },
    githubAccounts: [{ id: 'gh-2', source: 'gh-cli', login: 'new-user' }],
    sidecar: { running: true, status: 'degraded', lastTickAt: 999, lastError: 'lag', updatedAt: 999, stale: true },
    auth: { ok: true, login: 'new-user', error: '' },
    githubAccountsAuth: { default: { ok: true, login: 'new-user', error: '' } },
    pairedPeersCount: 4,
  };
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return predicate();
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

async function setupMockCenter(t, { adapterId = 'custom.resync' } = {}) {
  const center = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-393-center-'));
  const thinDir = makeTmpDir(t, 'gtd-393-thin-');
  const client = loadOrCreateNodeIdentity(thinDir);
  const tlsCert = createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });

  const sseClients = new Set();
  const state = {
    controlEpoch: 2,
    clusterRole: 'center',
    maxKnownEpoch: 2,
    fencedReason: '',
    conflict: null,
    fencedAt: null,
    hostRuntimes: [{ nodeId: 'node:old', hostId: adapterId, status: 'online' }],
    directory: makeBaseDirectoryV1(),
    instanceBootId: 'boot-393',
    bareRequests: [],
    scopeRequests: [],
    handler: null,
    onHealth: null,
    dropEvents: false,
  };

  const buildPayload = (scopeObj) => ({
    ok: true,
    proto: 1,
    centerNodeId: center.nodeId,
    controlEpoch: state.controlEpoch,
    saltEpoch: 1,
    instanceBootId: state.instanceBootId,
    clusterRole: state.clusterRole,
    maxKnownEpoch: state.maxKnownEpoch,
    fencedReason: state.fencedReason,
    conflict: state.conflict,
    fencedAt: state.fencedAt,
    hostRuntimes: state.hostRuntimes,
    ...state.directory,
    scope: scopeObj,
  });

  const server = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'https://127.0.0.1');
    if (parsedUrl.pathname === '/v1/health') {
      if (state.onHealth) {
        state.onHealth(req, res, state);
        return;
      }
      sendJson(res, 200, {
        ok: true,
        proto: 1,
        centerNodeId: center.nodeId,
        controlEpoch: state.controlEpoch,
      });
      return;
    }
    if (parsedUrl.pathname === '/v1/clients/heartbeat') {
      sendJson(res, 200, {
        ok: true,
        proto: 1,
        runtime: state.hostRuntimes[0] || { nodeId: client.nodeId, hostId: adapterId, status: 'online' },
      });
      return;
    }
    if (parsedUrl.pathname === '/v1/events') {
      if (state.dropEvents) {
        res.destroy();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': ok\n\n');
      sseClients.add(res);
      res.on('close', () => sseClients.delete(res));
      return;
    }
    if (parsedUrl.pathname === '/v1/state') {
      const sk = parsedUrl.searchParams.get('scopeKey') || '';
      if (sk) state.scopeRequests.push({ scopeKey: sk, ts: Date.now() });
      else state.bareRequests.push({ directoryHash: state.directory.directoryHash, ts: Date.now() });
      if (state.handler) {
        state.handler({ req, res, scopeKey: sk, buildPayload, state });
        return;
      }
      sendJson(res, 200, buildPayload(sk ? makeRichScope(sk) : null));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${server.address().port}`;

  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = thinDir;

  onCleanup(t, async () => {
    await detachActiveThinClient();
    for (const s of [...sseClients]) {
      s.destroy();
    }
    sseClients.clear();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const cfg = {
    version: 3,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: mockUrl,
      expectedPubKeyFp: center.pubKeyFp,
      registryUrl: '',
      remoteDispatchEnabled: false,
    },
  };

  let nextEventSeq = 1;
  const emitSse = (event, data = {}) => {
    const seq = nextEventSeq;
    nextEventSeq += 1;
    const payload = { seq, ...data };
    const frame = `id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const s of [...sseClients]) {
      if (!s.destroyed) s.write(frame);
    }
  };
  const closeSse = () => {
    for (const s of [...sseClients]) {
      s.destroy();
    }
    sseClients.clear();
  };

  return {
    center,
    client,
    cfg,
    hostAdapter: makeHostAdapter(adapterId),
    state,
    sseClients,
    buildPayload,
    emitSse,
    closeSse,
  };
}

test('buildClientSnapshotState exposes top-level bareDirectoryLoaded without leaking _bareLoaded into directory', () => {
  const baseState = createInitialClientState('node:center');
  const loadedDir = { ...createInitialDirectoryState(), _bareLoaded: true };
  const unloadedDir = { ...createInitialDirectoryState(), _bareLoaded: false };
  const omittedDir = createInitialDirectoryState();

  const pubLoaded = buildPublicDirectory(loadedDir);
  assert.equal('_bareLoaded' in pubLoaded, false, 'buildPublicDirectory must keep stripping _bareLoaded');
  assert.equal('bareDirectoryLoaded' in pubLoaded, false, 'buildPublicDirectory must not inject bareDirectoryLoaded');

  const snapLoaded = buildClientSnapshotState({ state: baseState, directory: loadedDir, scope: null, activeScopeKey: SCOPE_A });
  assert.equal(snapLoaded.bareDirectoryLoaded, true);
  assert.equal('_bareLoaded' in snapLoaded.directory, false);
  assert.equal('bareDirectoryLoaded' in snapLoaded.directory, false);

  const snapUnloaded = buildClientSnapshotState({ state: baseState, directory: unloadedDir, scope: null, activeScopeKey: SCOPE_A });
  assert.equal(snapUnloaded.bareDirectoryLoaded, false);
  assert.equal('_bareLoaded' in snapUnloaded.directory, false);

  const snapOmitted = buildClientSnapshotState({ state: baseState, directory: omittedDir, scope: null, activeScopeKey: SCOPE_A });
  assert.equal(snapOmitted.bareDirectoryLoaded, false);
});

test('positive AC1: 5 consecutive SSE invalidations preserve stale snapshot with scopeResyncing=true while hasCachedScopeSnapshot=false', async (t) => {
  const mock = await setupMockCenter(t);
  let heldResolvers = [];
  let holdCount = 0;
  let nextTaskNumber = 101;

  mock.state.handler = ({ res, scopeKey, buildPayload }) => {
    if (scopeKey === SCOPE_A) {
      const taskNo = nextTaskNumber;
      const respond = () => sendJson(res, 200, buildPayload(makeRichScope(SCOPE_A, { taskNumber: taskNo })));
      if (holdCount > 0) {
        holdCount -= 1;
        heldResolvers.push(respond);
        return;
      }
      respond();
      return;
    }
    sendJson(res, 200, buildPayload(scopeKey ? makeRichScope(scopeKey) : null));
  };

  // Warm SCOPE_A
  const warmed = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.ok(warmed.scope, 'initial warm must return scope');
  assert.equal(Boolean(warmed.scopeResyncing), false);
  assert.equal(String(warmed.scopeError || ''), '');
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), true);
  assert.equal(warmed.tasks[0]?.number, 101);
  assert.ok(await waitFor(() => mock.sseClients.size === 1), 'SSE stream must connect');

  // Storm #1: 3 SSE invalidations across attempt 0 and attempt 1
  nextTaskNumber = 102;
  holdCount = 2;
  heldResolvers = [];
  const pStorm1 = resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.ok(await waitFor(() => heldResolvers.length === 1), 'attempt 0 held');
  const bareS1A0 = mock.state.bareRequests.length;
  mock.emitSse('scope_updated', { scopeKey: SCOPE_A });
  mock.emitSse('scope_updated', { scopeKey: SCOPE_A });
  assert.ok(
    await waitFor(() => mock.state.bareRequests.length >= bareS1A0 + 2 && !hasCachedScopeSnapshot(SCOPE_A)),
    'both SSE invalidations must be processed on attempt 0'
  );
  heldResolvers.shift()();

  assert.ok(await waitFor(() => heldResolvers.length === 1), 'attempt 1 held');
  const bareS1A1 = mock.state.bareRequests.length;
  mock.emitSse('scope_updated', { scopeKey: SCOPE_A });
  assert.ok(
    await waitFor(() => mock.state.bareRequests.length >= bareS1A1 + 1 && !hasCachedScopeSnapshot(SCOPE_A)),
    'SSE invalidation must be processed on attempt 1'
  );
  heldResolvers.shift()();

  const res1 = await pStorm1;
  assert.ok(res1.scope, 'storm #1 must preserve stale scope snapshot instead of returning null');
  assert.equal(res1.scopeKey, SCOPE_A);
  assert.equal(res1.activeScopeKey, SCOPE_A);
  assert.equal(res1.tasks[0]?.number, 101);
  assert.equal(res1.scopeResyncing, true);
  assert.equal(res1.scopeError, '');
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), false, 'hasCachedScopeSnapshot must strictly check fresh cache only');

  // Storm #2: 2 more SSE invalidations (5 total)
  holdCount = 2;
  heldResolvers = [];
  const pStorm2 = resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.ok(await waitFor(() => heldResolvers.length === 1), 'storm #2 attempt 0 held');
  const bareS2A0 = mock.state.bareRequests.length;
  mock.emitSse('scope_updated', { scopeKey: SCOPE_A });
  assert.ok(await waitFor(() => mock.state.bareRequests.length >= bareS2A0 + 1));
  heldResolvers.shift()();

  assert.ok(await waitFor(() => heldResolvers.length === 1), 'storm #2 attempt 1 held');
  const bareS2A1 = mock.state.bareRequests.length;
  mock.emitSse('scope_updated', { scopeKey: SCOPE_A });
  assert.ok(await waitFor(() => mock.state.bareRequests.length >= bareS2A1 + 1));
  heldResolvers.shift()();

  const res2 = await pStorm2;
  assert.ok(res2.scope, 'storm #2 (5 total invalidations) must keep serving stale scope');
  assert.equal(res2.tasks[0]?.number, 101);
  assert.equal(res2.scopeResyncing, true);
  assert.equal(res2.scopeError, '');
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), false);

  // Recovery: clean fetch clears scopeResyncing and refreshes fresh cache
  nextTaskNumber = 109;
  const recovered = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.ok(recovered.scope);
  assert.equal(recovered.tasks[0]?.number, 109);
  assert.equal(Boolean(recovered.scopeResyncing), false);
  assert.equal(String(recovered.scopeError || ''), '');
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), true);
});

test('positive AC2: stale overlay refreshes latestBase allowlist fields while strictly preserving stale scope fields and old lastSyncedAt', async (t) => {
  const mock = await setupMockCenter(t);
  let heldResolvers = [];
  let holdCount = 0;

  mock.state.handler = ({ res, scopeKey, buildPayload }) => {
    if (scopeKey === SCOPE_A) {
      const respond = () => sendJson(res, 200, buildPayload(makeRichScope(SCOPE_A, { taskNumber: 201, rebindId: 'reb-scope-old' })));
      if (holdCount > 0) {
        holdCount -= 1;
        heldResolvers.push(respond);
        return;
      }
      respond();
      return;
    }
    sendJson(res, 200, buildPayload(scopeKey ? makeRichScope(scopeKey) : null));
  };

  const warmed = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.ok(warmed.scope);
  assert.ok(await waitFor(() => mock.sseClients.size === 1));

  // Inject top-level pendingRebinds via commitThinClientScopeSnapshot to verify stale overlay preserves it.
  const tOld = Date.now() - 5000;
  const oldSnapshot = {
    ...warmed,
    lastSyncedAt: tOld,
    pendingRebinds: [{ id: 'reb-top-old', unit: 'Worker-A' }],
  };
  commitThinClientScopeSnapshot(SCOPE_A, oldSnapshot);

  // Advance server directory, hostRuntimes, and guard state to v2
  mock.state.directory = makeBaseDirectoryV2();
  mock.state.controlEpoch = 5;
  mock.state.clusterRole = 'fenced_standby';
  mock.state.maxKnownEpoch = 7;
  mock.state.fencedReason = 'split detected';
  mock.state.conflict = { reason: 'split_brain_conflict', remoteEpoch: 7, remoteCenterNodeId: 'node:other' };
  mock.state.fencedAt = 1798000000000;
  mock.state.hostRuntimes = [{ nodeId: 'node:new', hostId: mock.hostAdapter.id, status: 'online' }];

  const bareBefore = mock.state.bareRequests.length;
  holdCount = 2;
  heldResolvers = [];
  const pResync = resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.ok(await waitFor(() => heldResolvers.length === 1), 'attempt 0 held');

  // Trigger SSE scope_updated so control-client pulls fresh bare /v1/state v2 (advancing latestBase.lastSyncedAt > tOld)
  mock.emitSse('scope_updated', { scopeKey: SCOPE_A });
  assert.ok(
    await waitFor(() => mock.state.bareRequests.slice(bareBefore).some((r) => r.directoryHash === 'hash-v2')),
    'SSE resync must pull bare directory v2'
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  heldResolvers.shift()();

  assert.ok(await waitFor(() => heldResolvers.length === 1), 'attempt 1 held');
  const bareA1 = mock.state.bareRequests.length;
  mock.emitSse('scope_updated', { scopeKey: SCOPE_A });
  assert.ok(await waitFor(() => mock.state.bareRequests.length >= bareA1 + 1), 'attempt 1 SSE invalidation must be processed');
  heldResolvers.shift()();

  const overlay = await pResync;
  assert.equal(overlay.scopeResyncing, true);
  assert.equal(overlay.scopeError, '');
  assert.equal(overlay.connectionState, 'online');
  assert.equal(overlay.readonlySnapshot, false);
  assert.equal(overlay.offlineReason, '');
  assert.equal(overlay.bareDirectoryLoaded, true);

  // Base fields must reflect latestBase v2
  assert.equal(overlay.directoryHash, 'hash-v2');
  assert.equal(overlay.config.repos.length, 3);
  assert.equal(overlay.directory.repos.length, 3);
  assert.equal(overlay.config.dispatchEnabled, true);
  assert.equal(overlay.directory.dispatchEnabled, true);
  assert.equal(overlay.config.pollIntervalSec, 120);
  assert.equal(overlay.config.channelPollIntervalSec, 9);
  assert.equal(overlay.config.ephemeralSessionCleanup, 'delete');
  assert.deepEqual(overlay.channelProviders, ['slack']);
  assert.deepEqual(overlay.channelUserAuth, { slack: { 'ch-1': { ok: true, userId: 'U1' } } });
  assert.equal(overlay.config.githubAccounts.length, 1);
  assert.equal(overlay.config.channelAccounts.length, 1);
  assert.deepEqual(overlay.channelAccountAvatars, { 'ch-1': 'https://example.invalid/avatar.png' });
  assert.deepEqual(overlay.channelScopeGaps, { 'ch-1': ['chat:write'] });
  assert.equal(overlay.auth.login, 'new-user');
  assert.equal(overlay.githubAccountsAuth.default?.login, 'new-user');
  assert.equal(overlay.sidecar.status, 'degraded');
  assert.equal(overlay.pairedPeersCount, 4);
  assert.equal(overlay.hostRuntimes[0]?.nodeId, 'node:new');
  assert.equal(overlay.controlEpoch, 5);
  assert.equal(overlay.clusterRole, 'fenced_standby');
  assert.equal(overlay.maxKnownEpoch, 7);
  assert.equal(overlay.fencedReason, 'split detected');
  assert.equal(overlay.conflict?.remoteEpoch, 7);
  assert.equal(overlay.fencedAt, 1798000000000);

  // Stale fields must strictly retain old values (never Math.max on lastSyncedAt)
  assert.equal(overlay.lastSyncedAt, tOld, 'lastSyncedAt must strictly keep staleSnap.lastSyncedAt');
  assert.deepEqual(overlay.config.subscriptions, oldSnapshot.scope.subscriptions);
  assert.deepEqual(overlay.tasks, oldSnapshot.tasks);
  assert.equal(overlay.tasksTruncated, true);
  assert.deepEqual(overlay.occupancies, oldSnapshot.occupancies);
  assert.deepEqual(overlay.stageSummary, oldSnapshot.stageSummary);
  assert.deepEqual(overlay.syncStates, oldSnapshot.syncStates);
  assert.deepEqual(overlay.agentStates, oldSnapshot.agentStates);
  assert.deepEqual(overlay.syncSummary, oldSnapshot.syncSummary);
  assert.deepEqual(overlay.dependencySummary, oldSnapshot.dependencySummary);
  assert.deepEqual(overlay.identityMismatches, oldSnapshot.identityMismatches);
  assert.deepEqual(overlay.dispatchLogs, oldSnapshot.dispatchLogs);
  assert.deepEqual(overlay.channelCursors, oldSnapshot.channelCursors);
  assert.deepEqual(overlay.channelRuntimeStatus, oldSnapshot.channelRuntimeStatus);
  assert.deepEqual(overlay.channelPreview, oldSnapshot.channelPreview);
  assert.deepEqual(overlay.taskChannelThreads, oldSnapshot.taskChannelThreads);
  assert.deepEqual(overlay.pendingQuickReplyThreads, oldSnapshot.pendingQuickReplyThreads);
  assert.deepEqual(overlay.channelInboxItems, oldSnapshot.channelInboxItems);
  assert.deepEqual(overlay.channelInboxSummary, oldSnapshot.channelInboxSummary);
  assert.deepEqual(overlay.factoryConfigDrift, oldSnapshot.factoryConfigDrift);
  assert.deepEqual(overlay.scope.pendingRebinds, [{ id: 'reb-scope-old', unit: 'Worker-A' }]);
  assert.deepEqual(overlay.pendingRebinds, [{ id: 'reb-top-old', unit: 'Worker-A' }]);
});

test('positive AC3: invalidation followed by 503 or offline still recovers readonly snapshot from staleScopeSnapshotCache', async (t) => {
  const mock = await setupMockCenter(t);
  let return503 = false;

  mock.state.handler = ({ res, scopeKey, buildPayload }) => {
    if (return503 && scopeKey === SCOPE_A) {
      sendJson(res, 503, { ok: false, code: 'CONTROL_UNREACHABLE', error: 'temporarily unavailable' });
      return;
    }
    sendJson(res, 200, buildPayload(scopeKey ? makeRichScope(scopeKey, { taskNumber: 301 }) : null));
  };

  const warmed = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  const tOld = warmed.lastSyncedAt;
  assert.ok(warmed.scope);
  assert.ok(await waitFor(() => mock.sseClients.size === 1));

  // Evict fresh cache via SSE invalidation
  const bareInv = mock.state.bareRequests.length;
  mock.emitSse('scope_updated', { scopeKey: SCOPE_A });
  assert.ok(await waitFor(() => mock.state.bareRequests.length >= bareInv + 1 && !hasCachedScopeSnapshot(SCOPE_A)));

  // Now hit HTTP 503
  return503 = true;
  const offline503 = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.equal(offline503.connectionState, 'control_offline');
  assert.equal(offline503.readonlySnapshot, true);
  assert.equal(offline503.offlineReason, 'CONTROL_UNREACHABLE');
  assert.ok(offline503.scope, 'invalidated then 503 must recover from staleScopeSnapshotCache');
  assert.equal(offline503.tasks[0]?.number, 301);
  assert.deepEqual(offline503.config.subscriptions, warmed.scope.subscriptions);
  assert.equal(offline503.lastSyncedAt, tOld);

  // Drop SSE and fail reconnect so baseState itself is control_offline
  mock.state.dropEvents = true;
  mock.state.onHealth = (_req, res) => sendJson(res, 503, { ok: false, code: 'CONTROL_UNREACHABLE', error: 'down' });
  mock.closeSse();
  await new Promise((resolve) => setTimeout(resolve, 40));
  const offlineConn = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.equal(offlineConn.connectionState, 'control_offline');
  assert.equal(offlineConn.readonlySnapshot, true);
  assert.ok(offlineConn.scope, 'invalidated then disconnected must still recover from staleScopeSnapshotCache');
  assert.equal(offlineConn.tasks[0]?.number, 301);
});

test('reverse AC1: cold start with double invalidation returns scope=null, scopeResyncing=true, scopeError=""', async (t) => {
  const mock = await setupMockCenter(t);
  let heldResolvers = [];
  let holdCount = 2;

  mock.state.handler = ({ res, scopeKey, buildPayload }) => {
    if (scopeKey === SCOPE_A && holdCount > 0) {
      holdCount -= 1;
      heldResolvers.push(() => sendJson(res, 200, buildPayload(makeRichScope(SCOPE_A))));
      return;
    }
    sendJson(res, 200, buildPayload(scopeKey ? makeRichScope(scopeKey) : null));
  };

  const pCold = resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.ok(await waitFor(() => heldResolvers.length === 1));
  invalidateScopeSnapshotCache(SCOPE_A);
  heldResolvers.shift()();

  assert.ok(await waitFor(() => heldResolvers.length === 1));
  invalidateScopeSnapshotCache(SCOPE_A);
  heldResolvers.shift()();

  const coldRes = await pCold;
  assert.equal(coldRes.scope, null);
  assert.equal(coldRes.scopeResyncing, true);
  assert.equal(coldRes.scopeError, '');
  assert.deepEqual(coldRes.config.subscriptions, []);
  assert.deepEqual(coldRes.pendingRebinds, []);
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), false);
});

test('reverse AC2: Center removing repo (HTTP 200, bareDirectoryLoaded=true) dual-clears removed repo only', async (t) => {
  const mock = await setupMockCenter(t);
  let removedA = false;
  let return503 = false;

  mock.state.handler = ({ res, scopeKey, buildPayload }) => {
    if (return503 && scopeKey) {
      sendJson(res, 503, { ok: false, code: 'CONTROL_UNREACHABLE', error: 'down' });
      return;
    }
    if (removedA && scopeKey === SCOPE_A) {
      sendJson(res, 200, buildPayload(null));
      return;
    }
    sendJson(res, 200, buildPayload(scopeKey ? makeRichScope(scopeKey, { taskNumber: scopeKey === SCOPE_A ? 401 : 402 }) : null));
  };

  const warmA = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  const warmB = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
  assert.ok(warmA.scope && warmB.scope);
  commitThinClientScopeSnapshot(SCOPE_A, { ...warmA, pendingRebinds: [{ id: 'reb-a' }] });
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), true);
  assert.equal(hasCachedScopeSnapshot(SCOPE_B), true);

  // Center removes SCOPE_A from directory
  removedA = true;
  mock.state.directory = {
    ...makeBaseDirectoryV1(),
    directoryHash: 'hash-after-delete',
    configuredScopeKeys: [SCOPE_B],
    repos: [{ id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true }],
  };

  const afterRemove = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.equal(afterRemove.scope, null, 'removed repo must not replay stale snapshot');
  assert.equal(afterRemove.bareDirectoryLoaded, true);
  assert.equal(afterRemove.scopeResyncing, false);
  assert.equal(afterRemove.scopeError, '');
  assert.deepEqual(afterRemove.config.subscriptions, []);
  assert.deepEqual(afterRemove.pendingRebinds, []);
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), false);

  // Verify stale cache for SCOPE_A is cleared while SCOPE_B stale cache remains intact
  return503 = true;
  const offlineA = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  const offlineB = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
  assert.equal(offlineA.scope, null, 'removed repo stale cache must be cleared');
  assert.ok(offlineB.scope, 'unrelated repo stale cache must stay intact');
  assert.equal(offlineB.tasks[0]?.number, 402);
});

test('reverse AC3: latest INVALID_SCOPE_KEY dual-clears caches; stale or invalidated INVALID_SCOPE_KEY never clears snapshots', async (t) => {
  const mock = await setupMockCenter(t);
  let mode = 'normal';
  let holdResolvers = [];

  mock.state.handler = ({ res, scopeKey, buildPayload }) => {
    if (scopeKey !== SCOPE_A) {
      sendJson(res, 200, buildPayload(scopeKey ? makeRichScope(scopeKey) : null));
      return;
    }
    if (mode === 'normal') {
      sendJson(res, 200, buildPayload(makeRichScope(SCOPE_A, { taskNumber: 501 })));
      return;
    }
    if (mode === 'hold-then-invalid') {
      holdResolvers.push(() => sendJson(res, 400, { ok: false, code: 'INVALID_SCOPE_KEY', error: 'invalid scope' }));
      return;
    }
    if (mode === 'newer-202') {
      sendJson(res, 200, buildPayload(makeRichScope(SCOPE_A, { taskNumber: 502 })));
      return;
    }
    if (mode === 'invalid') {
      sendJson(res, 400, { ok: false, code: 'INVALID_SCOPE_KEY', error: 'invalid scope' });
      return;
    }
    if (mode === '503') {
      sendJson(res, 503, { ok: false, code: 'CONTROL_UNREACHABLE', error: 'down' });
    }
  };

  // Warm initial snapshot
  const warmed = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.equal(warmed.tasks[0]?.number, 501);

  // 3a: stale mySeq < prevCompleted INVALID_SCOPE_KEY must not clear fresh or stale cache
  mode = 'hold-then-invalid';
  holdResolvers = [];
  const pStaleSeq = resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.ok(await waitFor(() => holdResolvers.length === 1));
  mode = 'newer-202';
  const newerRes = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.equal(newerRes.tasks[0]?.number, 502);
  holdResolvers.shift()();
  const staleSeqRes = await pStaleSeq;
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), true, 'stale seq INVALID_SCOPE_KEY must not clear fresh cache');
  assert.equal(staleSeqRes.tasks[0]?.number, 502);
  assert.notEqual(staleSeqRes.scopeError, 'INVALID_SCOPE_KEY');

  // 3b: invalidated INVALID_SCOPE_KEY must not clear stale cache
  invalidateScopeSnapshotCache(SCOPE_A);
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), false);
  mode = 'hold-then-invalid';
  holdResolvers = [];
  const pInvInvalid = resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.ok(await waitFor(() => holdResolvers.length === 1));
  invalidateScopeSnapshotCache(SCOPE_A);
  holdResolvers.shift()();
  assert.ok(await waitFor(() => holdResolvers.length === 1), 'attempt 1 must retry invalidated INVALID_SCOPE_KEY');
  invalidateScopeSnapshotCache(SCOPE_A);
  holdResolvers.shift()();
  const invInvalidRes = await pInvInvalid;
  assert.notEqual(invInvalidRes.scopeError, 'INVALID_SCOPE_KEY');

  mode = '503';
  const offlineAfterInvInvalid = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.ok(offlineAfterInvInvalid.scope, 'invalidated INVALID_SCOPE_KEY must not wipe staleScopeSnapshotCache');
  assert.equal(offlineAfterInvInvalid.tasks[0]?.number, 502);

  // 3c: latest un-invalidated INVALID_SCOPE_KEY dual-clears both caches and returns scopeError
  mode = 'newer-202';
  await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), true);
  mode = 'invalid';
  const latestInvalid = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.equal(latestInvalid.scope, null);
  assert.equal(latestInvalid.scopeResyncing, false);
  assert.equal(latestInvalid.scopeError, 'INVALID_SCOPE_KEY');
  assert.deepEqual(latestInvalid.config.subscriptions, []);
  assert.deepEqual(latestInvalid.pendingRebinds, []);
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), false);

  mode = '503';
  const offlineAfterLatestInvalid = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.equal(offlineAfterLatestInvalid.scope, null, 'latest INVALID_SCOPE_KEY must clear staleScopeSnapshotCache');
});

test('reverse AC4: all 4 revocation codes dual-clear fresh and stale caches for target scope and keep offlineReason', async (t) => {
  const REVOCATION_CODES = ['PEER_REVOKED', 'NODE_NOT_PAIRED', 'FORBIDDEN', 'SALT_EPOCH_MISMATCH'];
  const mock = await setupMockCenter(t);
  let activeErrorCode = '';
  let return503 = false;

  mock.state.handler = ({ res, scopeKey, buildPayload }) => {
    if (return503 && scopeKey) {
      sendJson(res, 503, { ok: false, code: 'CONTROL_UNREACHABLE', error: 'down' });
      return;
    }
    if (activeErrorCode && scopeKey === SCOPE_A) {
      sendJson(res, 403, { ok: false, code: activeErrorCode, error: `denied: ${activeErrorCode}` });
      return;
    }
    sendJson(res, 200, buildPayload(scopeKey ? makeRichScope(scopeKey, { taskNumber: scopeKey === SCOPE_A ? 601 : 602 }) : null));
  };

  for (let i = 0; i < REVOCATION_CODES.length; i += 1) {
    const code = REVOCATION_CODES[i];
    activeErrorCode = '';
    return503 = false;

    const warmA = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
    const warmB = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
    assert.ok(warmA.scope && warmB.scope);
    commitThinClientScopeSnapshot(SCOPE_A, { ...warmA, pendingRebinds: [{ id: `reb-${code}` }] });

    // For SALT_EPOCH_MISMATCH also verify clearing when only stale cache remains after invalidation
    if (code === 'SALT_EPOCH_MISMATCH') {
      invalidateScopeSnapshotCache(SCOPE_A);
      assert.equal(hasCachedScopeSnapshot(SCOPE_A), false);
    }

    activeErrorCode = code;
    const revRes = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
    assert.equal(revRes.connectionState, 'control_offline', `${code} must return control_offline`);
    assert.equal(revRes.readonlySnapshot, true, `${code} must be readonlySnapshot`);
    assert.equal(revRes.offlineReason, code, `${code} must preserve original offlineReason`);
    assert.equal(revRes.scope, null, `${code} must return scope=null`);
    assert.deepEqual(revRes.config.subscriptions, [], `${code} must clear subscriptions`);
    assert.deepEqual(revRes.pendingRebinds, [], `${code} must reset pendingRebinds`);
    assert.equal(hasCachedScopeSnapshot(SCOPE_A), false, `${code} must clear fresh cache`);

    // Subsequent 503 must prove staleScopeSnapshotCache was also cleared for SCOPE_A, while SCOPE_B stays intact
    activeErrorCode = '';
    return503 = true;
    const offlineA = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
    const offlineB = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
    assert.equal(offlineA.scope, null, `${code} must clear staleScopeSnapshotCache for SCOPE_A`);
    assert.ok(offlineB.scope, `${code} on SCOPE_A must not clear SCOPE_B stale cache`);
    assert.equal(offlineB.tasks[0]?.number, 602);
  }
});

test('boundary AC2: cluster_guard mid-fetch keeps staleScopeSnapshotCache and overlays latest 5 guard fields', async (t) => {
  const mock = await setupMockCenter(t);
  let heldResolvers = [];
  let holdCount = 0;

  mock.state.handler = ({ res, scopeKey, buildPayload }) => {
    if (scopeKey === SCOPE_A && holdCount > 0) {
      holdCount -= 1;
      heldResolvers.push(() => sendJson(res, 200, buildPayload(makeRichScope(SCOPE_A, { taskNumber: 702 }))));
      return;
    }
    sendJson(res, 200, buildPayload(scopeKey ? makeRichScope(scopeKey, { taskNumber: 701 }) : null));
  };

  const warmed = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.equal(warmed.tasks[0]?.number, 701);
  assert.equal(warmed.clusterRole, 'center');

  holdCount = 2;
  heldResolvers = [];
  const pGuardRace = resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.ok(await waitFor(() => heldResolvers.length === 1));

  // Trigger cluster_guard transition #1 via concurrent SCOPE_B fetch
  mock.state.controlEpoch = 3;
  mock.state.clusterRole = 'fenced_standby';
  mock.state.maxKnownEpoch = 5;
  mock.state.fencedReason = 'split detected';
  mock.state.conflict = { reason: 'split_brain_conflict', remoteEpoch: 5, remoteCenterNodeId: 'node:other' };
  mock.state.fencedAt = 1798000001000;
  await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), false, 'cluster_guard must evict fresh SCOPE_A cache');
  heldResolvers.shift()();

  // Trigger cluster_guard update #2 while attempt 1 is held
  assert.ok(await waitFor(() => heldResolvers.length === 1));
  mock.state.maxKnownEpoch = 6;
  mock.state.fencedReason = 'split detected v2';
  mock.state.fencedAt = 1798000002000;
  await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
  heldResolvers.shift()();

  const guardRes = await pGuardRace;
  assert.ok(guardRes.scope, 'cluster_guard must preserve staleScopeSnapshotCache');
  assert.equal(guardRes.tasks[0]?.number, 701);
  assert.equal(guardRes.scopeResyncing, true);
  assert.equal(guardRes.scopeError, '');
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), false);
  assert.equal(guardRes.controlEpoch, 3);
  assert.equal(guardRes.clusterRole, 'fenced_standby');
  assert.equal(guardRes.maxKnownEpoch, 6);
  assert.equal(guardRes.fencedReason, 'split detected v2');
  assert.equal(guardRes.conflict?.remoteEpoch, 5);
  assert.equal(guardRes.fencedAt, 1798000002000);
});

test('boundary AC3: detachActiveThinClient clears both caches and staleScopeSnapshotCache is LRU-bounded to 32', async (t) => {
  const mock = await setupMockCenter(t);
  let return503 = false;

  mock.state.handler = ({ res, scopeKey, buildPayload }) => {
    if (return503 && scopeKey) {
      sendJson(res, 503, { ok: false, code: 'CONTROL_UNREACHABLE', error: 'down' });
      return;
    }
    sendJson(res, 200, buildPayload(scopeKey ? makeRichScope(scopeKey, { taskNumber: 801 }) : null));
  };

  // Warm SCOPE_A, detach, then re-attach against 503 and confirm both fresh and stale caches were cleared
  const warmed = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.ok(warmed.scope);
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), true);
  await detachActiveThinClient();
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), false);

  return503 = true;
  const lruScopeKeys = Array.from({ length: 33 }, (_, idx) => `github.com|default|acme/repo-${String(idx + 1).padStart(2, '0')}`);
  mock.state.directory = {
    ...makeBaseDirectoryV1(),
    directoryHash: 'hash-lru-32',
    configuredScopeKeys: [SCOPE_A, SCOPE_B, ...lruScopeKeys],
  };
  const afterDetach = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assert.equal(afterDetach.scope, null, 'detachActiveThinClient must clear staleScopeSnapshotCache too');

  // Verify MAX_CACHED_SCOPES = 32 LRU bound
  for (let i = 1; i <= 33; i += 1) {
    const sk = `github.com|default|acme/repo-${String(i).padStart(2, '0')}`;
    commitThinClientScopeSnapshot(sk, {
      ...warmed,
      scopeKey: sk,
      activeScopeKey: sk,
      scope: makeRichScope(sk, { taskNumber: 900 + i }),
      tasks: [{ number: 900 + i, title: `Task ${900 + i}` }],
    });
  }
  invalidateScopeSnapshotCache('');

  const evicted = await resolveThinClientState(mock.cfg, {
    scopeKey: 'github.com|default|acme/repo-01',
    hostAdapter: mock.hostAdapter,
  });
  const keptOldest = await resolveThinClientState(mock.cfg, {
    scopeKey: 'github.com|default|acme/repo-02',
    hostAdapter: mock.hostAdapter,
  });
  const keptNewest = await resolveThinClientState(mock.cfg, {
    scopeKey: 'github.com|default|acme/repo-33',
    hostAdapter: mock.hostAdapter,
  });
  assert.equal(evicted.scope, null, '33rd scope insert must evict oldest entry from staleScopeSnapshotCache');
  assert.ok(keptOldest.scope, '2nd oldest entry must remain within MAX_CACHED_SCOPES=32');
  assert.equal(keptOldest.tasks[0]?.number, 902);
  assert.ok(keptNewest.scope, 'newest entry must remain in staleScopeSnapshotCache');
  assert.equal(keptNewest.tasks[0]?.number, 933);
});

test('boundary AC4: buildClientUiState propagates scopeResyncing and scopeError with safe defaults', () => {
  const cfg = { version: 3, controlClient: { discoveryMode: 'manual' } };
  const adapter = makeHostAdapter('custom.ui');

  const resyncUi = buildClientUiState({
    clientState: { connectionState: 'online', scopeResyncing: true, scopeError: '' },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(resyncUi.scopeResyncing, true);
  assert.equal(resyncUi.scopeError, '');

  const errUi = buildClientUiState({
    clientState: { connectionState: 'online', scopeResyncing: false, scopeError: 'INVALID_SCOPE_KEY' },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(errUi.scopeResyncing, false);
  assert.equal(errUi.scopeError, 'INVALID_SCOPE_KEY');

  const defaultUi = buildClientUiState({
    clientState: { connectionState: 'online' },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(defaultUi.scopeResyncing, false);
  assert.equal(defaultUi.scopeError, '');

  const coercedUi = buildClientUiState({
    clientState: { connectionState: 'online', scopeResyncing: 1, scopeError: null },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(coercedUi.scopeResyncing, true);
  assert.equal(coercedUi.scopeError, '');
});

test('boundary AC1 (isolated mock): bareDirectoryLoaded=false never evicts stale cache; discoveryDiagnostics, top-level fields, and fresh-hit overlay obey contract', (t) => {
  const tmpDataDir = makeTmpDir(t, 'gtd-393-subproc-');
  const runtimeUrl = pathToFileURL(path.join(REPO_ROOT, 'src/server/thin-client-runtime.mjs')).href;
  const controlClientUrl = pathToFileURL(path.join(REPO_ROOT, 'src/client/control-client.mjs')).href;

  const childScript = `
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const CONTROL_CLIENT_URL = ${JSON.stringify(controlClientUrl)};
const RUNTIME_URL = ${JSON.stringify(runtimeUrl)};
const SCOPE_A = ${JSON.stringify(SCOPE_A)};
const SCOPE_B = ${JSON.stringify(SCOPE_B)};

const mockState = {
  base: null,
  fetchFn: async () => mockState.base,
  cacheGen: 0,
};
globalThis.__gtd393Mock = mockState;

const stubSource = \`
export function createControlClient() {
  const m = globalThis.__gtd393Mock;
  return {
    start: async () => m.base,
    stop: () => {},
    getState: () => m.base,
    getCacheGeneration: () => m.cacheGen,
    fetchScopeState: (sk) => m.fetchFn(sk),
    nudgeDiscovery: () => {},
  };
}
\`;

registerHooks({
  load(url, context, nextLoad) {
    if (url === CONTROL_CLIENT_URL) {
      return { format: 'module', source: stubSource, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const rt = await import(RUNTIME_URL);
const cfg = { version: 3, controlClient: { discoveryMode: 'manual', manualUrl: 'https://127.0.0.1:9443', expectedPubKeyFp: 'a'.repeat(64) } };
const adapter = { id: 'mock.393', name: 'Mock', capabilities: { dispatchTransport: 'mcp-tool', uiSurface: 'panel', sidecarControl: 'none' }, getRuntimeStatus: () => ({ available: true }) };

// 1. Seed stale snapshot with discoveryDiagnostics and top-level pendingRebinds
const staleSnap = {
  connectionState: 'online',
  readonlySnapshot: false,
  offlineReason: '',
  controlEpoch: 1,
  clusterRole: 'center',
  maxKnownEpoch: 1,
  fencedReason: '',
  conflict: null,
  fencedAt: null,
  hostRuntimes: [{ nodeId: 'node:old', hostId: 'mock.393' }],
  networkDiagnostics: [{ code: 'OLD_NET' }],
  discoveryDiagnostics: [{ code: 'OLD_DISC' }],
  resolvedTarget: { source: 'manual', url: 'https://127.0.0.1:9443', passive: false },
  bareDirectoryLoaded: false,
  directoryHash: 'h1',
  directory: { directoryHash: 'h1', configuredScopeKeys: [SCOPE_A], repos: [{ scopeKey: SCOPE_A, repo: 'acme/alpha' }] },
  config: { repos: [{ scopeKey: SCOPE_A, repo: 'acme/alpha' }], subscriptions: [{ id: 'sub-old' }] },
  repos: [{ scopeKey: SCOPE_A, repo: 'acme/alpha' }],
  configuredScopeKeys: [SCOPE_A],
  dispatchEnabled: false,
  pollIntervalSec: 60,
  channelPollIntervalSec: 3,
  ephemeralSessionCleanup: 'archive',
  channelProviders: [],
  channelUserAuth: { slack: {} },
  githubAccounts: [],
  channelAccounts: [],
  channelAccountAvatars: {},
  channelScopeGaps: {},
  auth: { ok: false, login: 'old' },
  githubAccountsAuth: {},
  sidecar: { running: true, status: 'ok' },
  pairedPeersCount: 1,
  activeScopeKey: SCOPE_A,
  scopeKey: SCOPE_A,
  scope: { scopeKey: SCOPE_A, subscriptions: [{ id: 'sub-old' }], tasks: [{ number: 1 }] },
  lastSyncedAt: 111111,
  tasks: [{ number: 1 }],
  pendingRebinds: [{ id: 'reb-stale' }],
};

// Case A: bareDirectoryLoaded=false with configuredScopeKeys=[SCOPE_B] must NOT clear SCOPE_A stale cache
mockState.base = {
  ...staleSnap,
  scope: null,
  bareDirectoryLoaded: false,
  directoryHash: 'h2',
  directory: { directoryHash: 'h2', configuredScopeKeys: [SCOPE_B], repos: [{ scopeKey: SCOPE_B, repo: 'acme/beta' }] },
  config: { repos: [{ scopeKey: SCOPE_B, repo: 'acme/beta' }], subscriptions: [] },
  repos: [{ scopeKey: SCOPE_B, repo: 'acme/beta' }],
  configuredScopeKeys: [SCOPE_B],
  dispatchEnabled: true,
  pollIntervalSec: 99,
  channelPollIntervalSec: 7,
  ephemeralSessionCleanup: 'keep',
  lastSyncedAt: 222222,
  pendingRebinds: [{ id: 'reb-base' }],
  discoveryDiagnostics: undefined,
};
mockState.fetchFn = async () => ({ ...mockState.base, scope: null });

rt.commitThinClientScopeSnapshot(SCOPE_A, staleSnap);
rt.invalidateScopeSnapshotCache(SCOPE_A);
const resBareFalse = await rt.resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter: adapter });
assert.ok(resBareFalse.scope, 'bareDirectoryLoaded=false must preserve stale cache even when configuredScopeKeys omits target');
assert.equal(resBareFalse.scopeResyncing, true);
assert.equal(resBareFalse.scopeError, '');
assert.equal(resBareFalse.lastSyncedAt, 111111);
assert.deepEqual(resBareFalse.repos, [{ scopeKey: SCOPE_B, repo: 'acme/beta' }]);
assert.deepEqual(resBareFalse.config.repos, [{ scopeKey: SCOPE_B, repo: 'acme/beta' }]);
assert.deepEqual(resBareFalse.config.subscriptions, [{ id: 'sub-old' }]);
assert.equal(resBareFalse.dispatchEnabled, true);
assert.equal(resBareFalse.pollIntervalSec, 99);
assert.equal(resBareFalse.channelPollIntervalSec, 7);
assert.equal(resBareFalse.ephemeralSessionCleanup, 'keep');
assert.deepEqual(resBareFalse.pendingRebinds, [{ id: 'reb-stale' }]);
assert.deepEqual(resBareFalse.discoveryDiagnostics, [{ code: 'OLD_DISC' }], 'undefined latestBase.discoveryDiagnostics must keep stale value');

// Case B: defined latestBase.discoveryDiagnostics overwrites stale value
mockState.base = { ...mockState.base, discoveryDiagnostics: [{ code: 'NEW_DISC' }] };
const resDiscNew = await rt.resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter: adapter });
assert.deepEqual(resDiscNew.discoveryDiagnostics, [{ code: 'NEW_DISC' }]);

// Case C: subsequent offline still finds preserved stale cache
mockState.base = { ...mockState.base, connectionState: 'control_offline', offlineReason: 'NET_DROP' };
const resOffline = await rt.resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter: adapter });
assert.ok(resOffline.scope);
assert.equal(resOffline.connectionState, 'control_offline');
assert.equal(resOffline.readonlySnapshot, true);

// Case D: fresh scopeSnapshotCache hit checks latestBase.connectionState and overlays guard/diagnostics/hostRuntimes
rt.commitThinClientScopeSnapshot(SCOPE_A, staleSnap);
mockState.base = {
  ...mockState.base,
  connectionState: 'online',
  readonlySnapshot: false,
  offlineReason: '',
  controlEpoch: 9,
  clusterRole: 'fenced_standby',
  maxKnownEpoch: 12,
  fencedReason: 'fence on fresh hit',
  conflict: { reason: 'split_brain_conflict', remoteEpoch: 12 },
  fencedAt: 1798000009000,
  hostRuntimes: [{ nodeId: 'node:fresh-hit', hostId: 'mock.393' }],
  networkDiagnostics: [{ code: 'NET_FRESH' }],
  discoveryDiagnostics: [{ code: 'DISC_FRESH' }],
};
let firstFetch = true;
mockState.fetchFn = async () => {
  if (firstFetch) {
    firstFetch = false;
    rt.invalidateScopeSnapshotCache(SCOPE_A);
    rt.commitThinClientScopeSnapshot(SCOPE_A, staleSnap);
    mockState.base = { ...mockState.base, connectionState: 'control_offline', readonlySnapshot: true, offlineReason: 'LATE_DROP' };
  }
  return { ...mockState.base, scope: staleSnap.scope };
};
const resFreshHit = await rt.resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter: adapter });
assert.equal(resFreshHit.scopeResyncing, false);
assert.equal(resFreshHit.scopeError, '');
assert.equal(resFreshHit.connectionState, 'control_offline', 'fresh hit must reflect latestBase.connectionState');
assert.equal(resFreshHit.readonlySnapshot, true);
assert.equal(resFreshHit.offlineReason, 'LATE_DROP');
assert.equal(resFreshHit.controlEpoch, 9);
assert.equal(resFreshHit.clusterRole, 'fenced_standby');
assert.equal(resFreshHit.maxKnownEpoch, 12);
assert.equal(resFreshHit.fencedReason, 'fence on fresh hit');
assert.equal(resFreshHit.fencedAt, 1798000009000);
assert.equal(resFreshHit.hostRuntimes[0]?.nodeId, 'node:fresh-hit');
assert.deepEqual(resFreshHit.networkDiagnostics, [{ code: 'NET_FRESH' }]);
assert.deepEqual(resFreshHit.discoveryDiagnostics, [{ code: 'DISC_FRESH' }]);

await rt.detachActiveThinClient();
console.log('OK_SUBPROC_393');
`;

  const out = execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
    cwd: REPO_ROOT,
    env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: tmpDataDir },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.match(out, /OK_SUBPROC_393/);
});

test('reverse AC2 cross-timing: removed repo confirmed via B refresh or A SSE never replays on 503 (fresh or stale) and late 200 never writes back', async (t) => {
  const mock = await setupMockCenter(t);
  let mode = 'normal';
  let heldResolvers = [];

  mock.state.handler = ({ res, scopeKey, buildPayload }) => {
    if (mode === '503-a' && scopeKey === SCOPE_A) {
      sendJson(res, 503, { ok: false, code: 'CONTROL_UNREACHABLE', error: 'down' });
      return;
    }
    if (mode === '503-all' && scopeKey) {
      sendJson(res, 503, { ok: false, code: 'CONTROL_UNREACHABLE', error: 'down' });
      return;
    }
    if (mode === 'hold-a-303' && scopeKey === SCOPE_A) {
      const payload = buildPayload(makeRichScope(SCOPE_A, { taskNumber: 303 }));
      heldResolvers.push(() => sendJson(res, 200, payload));
      return;
    }
    sendJson(res, 200, buildPayload(scopeKey ? makeRichScope(scopeKey, { taskNumber: scopeKey === SCOPE_A ? 101 : 102 }) : null));
  };

  const resetToBothRepos = async () => {
    await detachActiveThinClient();
    mode = 'normal';
    heldResolvers = [];
    mock.state.directory = makeBaseDirectoryV1();
  };

  const assertRemovedEmptyOffline = (res, label) => {
    assert.equal(res.connectionState, 'control_offline', `${label} must retain offline connectionState`);
    assert.equal(res.readonlySnapshot, true, `${label} must retain readonlySnapshot`);
    assert.equal(res.bareDirectoryLoaded, true, `${label} must reflect loaded directory`);
    assert.equal(res.scope, null, `${label} must clear scope`);
    assert.deepEqual(res.config.subscriptions, [], `${label} must clear subscriptions`);
    assert.deepEqual(res.pendingRebinds, [], `${label} must clear pendingRebinds`);
    assert.equal(res.scopeResyncing, false, `${label} must set scopeResyncing=false`);
    assert.equal(hasCachedScopeSnapshot(SCOPE_A), false, `${label} must clear fresh cache`);
  };

  // Case 1a: Warm A (fresh cache kept) + B -> remove A -> pull B -> A hits 503
  await resetToBothRepos();
  const wA1 = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  const wB1 = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
  assert.equal(wA1.tasks[0]?.number, 101);
  assert.equal(wB1.tasks[0]?.number, 102);
  mock.state.directory = {
    ...makeBaseDirectoryV1(),
    directoryHash: 'hash-rm-1a',
    configuredScopeKeys: [SCOPE_B],
    repos: [{ id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true }],
  };
  await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
  mode = '503-a';
  const res1a = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assertRemovedEmptyOffline(res1a, '1a fresh cache + B pull + A 503');
  mode = '503-all';
  const b1a = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
  assert.equal(b1a.tasks[0]?.number, 102, '1a unrelated B must recover normally on 503');

  // Case 1b: Warm A + invalidate A (stale-only) -> remove A -> pull B -> A hits 503
  await resetToBothRepos();
  await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
  invalidateScopeSnapshotCache(SCOPE_A);
  assert.equal(hasCachedScopeSnapshot(SCOPE_A), false);
  mock.state.directory = {
    ...makeBaseDirectoryV1(),
    directoryHash: 'hash-rm-1b',
    configuredScopeKeys: [SCOPE_B],
    repos: [{ id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true }],
  };
  await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
  mode = '503-a';
  const res1b = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assertRemovedEmptyOffline(res1b, '1b stale-only + B pull + A 503');
  mode = '503-all';
  const b1b = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
  assert.equal(b1b.tasks[0]?.number, 102, '1b unrelated B must recover normally on 503');

  // Case 2: Warm A + B -> remove A -> emit A scope_updated -> bare /v1/state 200 -> A hits 503
  await resetToBothRepos();
  await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
  assert.ok(await waitFor(() => mock.sseClients.size === 1), 'SSE must connect for case 2');
  mock.state.directory = {
    ...makeBaseDirectoryV1(),
    directoryHash: 'hash-rm-2',
    configuredScopeKeys: [SCOPE_B],
    repos: [{ id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true }],
  };
  const bareBefore2 = mock.state.bareRequests.length;
  mock.emitSse('scope_updated', { scopeKey: SCOPE_A });
  assert.ok(
    await waitFor(() => mock.state.bareRequests.slice(bareBefore2).some((r) => r.directoryHash === 'hash-rm-2') && getActiveThinClient()?.getState?.()?.directoryHash === 'hash-rm-2'),
    'bare directory refresh must complete with hash-rm-2'
  );
  mode = '503-a';
  const res2 = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
  assertRemovedEmptyOffline(res2, '2 A scope_updated + bare 200 + A 503');

  // Case 3a & 3b: Late held 200 for A (task 303) released AFTER B scope_updated removes A (with and without A history)
  for (const withHistory of [true, false]) {
    await resetToBothRepos();
    if (withHistory) {
      await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
    }
    await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
    assert.ok(await waitFor(() => mock.sseClients.size === 1), 'SSE must connect for case 3');

    mode = 'hold-a-303';
    const pHeldA = resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
    assert.ok(await waitFor(() => heldResolvers.length === 1), `held A 200 must arrive (withHistory=${withHistory})`);

    mock.state.directory = {
      ...makeBaseDirectoryV1(),
      directoryHash: `hash-rm-3-${withHistory}`,
      configuredScopeKeys: [SCOPE_B],
      repos: [{ id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true }],
    };
    const bareBefore3 = mock.state.bareRequests.length;
    mock.emitSse('scope_updated', { scopeKey: SCOPE_B });
    assert.ok(
      await waitFor(
        () =>
          mock.state.bareRequests.slice(bareBefore3).some((r) => r.directoryHash === `hash-rm-3-${withHistory}`) &&
          getActiveThinClient()?.getState?.()?.directoryHash === `hash-rm-3-${withHistory}`
      ),
      'B scope_updated must refresh bare directory removing A'
    );

    mode = 'normal';
    heldResolvers.shift()();
    const res3 = await pHeldA;
    assert.equal(res3.bareDirectoryLoaded, true);
    assert.equal(res3.scope, null, `late A 200 must not replay or cache removed repo (withHistory=${withHistory})`);
    assert.deepEqual(res3.config.subscriptions, []);
    assert.deepEqual(res3.pendingRebinds, []);
    assert.equal(res3.scopeResyncing, false);
    assert.equal(hasCachedScopeSnapshot(SCOPE_A), false, 'late A 200 must not populate fresh cache');

    mode = '503-all';
    const after3OfflineA = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
    assert.equal(after3OfflineA.scope, null, 'stale cache must also stay empty on subsequent 503');
    const after3OfflineB = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_B, hostAdapter: mock.hostAdapter });
    assert.equal(after3OfflineB.tasks[0]?.number, 102, 'unrelated B must stay intact');
  }
});

test('reverse AC4 cross-timing: B scope_updated revocation clears A caches across in-flight 200 and blocks subsequent normal offline replay', async (t) => {
  const REVOCATION_CODES = ['PEER_REVOKED', 'NODE_NOT_PAIRED', 'FORBIDDEN', 'SALT_EPOCH_MISMATCH'];

  for (const code of REVOCATION_CODES) {
    const mock = await setupMockCenter(t);
    let bareErrorCode = '';
    let heldResolvers = [];
    let mode = 'normal';

    mock.state.handler = ({ res, scopeKey, buildPayload }) => {
      if (!scopeKey && bareErrorCode) {
        sendJson(res, 403, { ok: false, code: bareErrorCode, error: `revoked: ${bareErrorCode}` });
        return;
      }
      if (mode === '503' && scopeKey) {
        sendJson(res, 503, { ok: false, code: 'CONTROL_UNREACHABLE', error: 'down' });
        return;
      }
      if (mode === 'hold-a-222' && scopeKey === SCOPE_A) {
        const payload = buildPayload(makeRichScope(SCOPE_A, { taskNumber: 222 }));
        heldResolvers.push(() => sendJson(res, 200, payload));
        return;
      }
      sendJson(res, 200, buildPayload(scopeKey ? makeRichScope(scopeKey, { taskNumber: scopeKey === SCOPE_A ? 101 : 102 }) : null));
    };

    const warmA = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
    assert.equal(warmA.tasks[0]?.number, 101);
    assert.equal(hasCachedScopeSnapshot(SCOPE_A), true);
    assert.ok(await waitFor(() => mock.sseClients.size === 1), `SSE must connect for ${code}`);

    mode = 'hold-a-222';
    const pInFlightA = resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
    assert.ok(await waitFor(() => heldResolvers.length === 1), `in-flight A 200 must be held for ${code}`);

    // Trigger B scope_updated whose bare /v1/state refresh returns 403 revocation code
    bareErrorCode = code;
    mock.emitSse('scope_updated', { scopeKey: SCOPE_B });
    assert.ok(
      await waitFor(
        () =>
          getActiveThinClient()?.getState?.()?.connectionState === 'control_offline' &&
          getActiveThinClient()?.getState?.()?.offlineReason === code
      ),
      `client must enter control_offline with ${code}`
    );

    // Release A's old 200 response
    heldResolvers.shift()();
    const resRev = await pInFlightA;
    assert.equal(resRev.connectionState, 'control_offline', `${code}: must be control_offline`);
    assert.equal(resRev.readonlySnapshot, true, `${code}: must be readonlySnapshot`);
    assert.equal(resRev.offlineReason, code, `${code}: must preserve offlineReason`);
    assert.equal(resRev.scope, null, `${code}: must not return stale/revoked scope`);
    assert.deepEqual(resRev.config.subscriptions, [], `${code}: must clear subscriptions`);
    assert.deepEqual(resRev.pendingRebinds, [], `${code}: must clear pendingRebinds`);
    assert.equal(hasCachedScopeSnapshot(SCOPE_A), false, `${code}: must clear fresh cache`);

    // Subsequent normal (non-revocation) offline must NOT replay cleared stale snapshot
    bareErrorCode = '';
    mode = '503';
    mock.state.dropEvents = true;
    mock.state.onHealth = (_req, res) => sendJson(res, 503, { ok: false, code: 'CONTROL_UNREACHABLE', error: 'down' });
    mock.closeSse();
    const afterNormalOffline = await resolveThinClientState(mock.cfg, { scopeKey: SCOPE_A, hostAdapter: mock.hostAdapter });
    assert.equal(afterNormalOffline.connectionState, 'control_offline');
    assert.equal(afterNormalOffline.scope, null, `${code}: subsequent normal offline must not replay cleared stale cache`);
    await detachActiveThinClient();
  }

  // Positive control: non-revocation 503 during B scope_updated still preserves A historical snapshot fallback
  const ctrlMock = await setupMockCenter(t);
  let ctrlBare503 = false;
  let ctrlHeld = [];
  let ctrlHoldA = false;
  ctrlMock.state.handler = ({ res, scopeKey, buildPayload }) => {
    if (!scopeKey && ctrlBare503) {
      sendJson(res, 503, { ok: false, code: 'CONTROL_UNREACHABLE', error: 'temp down' });
      return;
    }
    if (ctrlHoldA && scopeKey === SCOPE_A) {
      const payload = buildPayload(makeRichScope(SCOPE_A, { taskNumber: 222 }));
      ctrlHeld.push(() => sendJson(res, 200, payload));
      return;
    }
    sendJson(res, 200, buildPayload(scopeKey ? makeRichScope(scopeKey, { taskNumber: 101 }) : null));
  };

  await resolveThinClientState(ctrlMock.cfg, { scopeKey: SCOPE_A, hostAdapter: ctrlMock.hostAdapter });
  assert.ok(await waitFor(() => ctrlMock.sseClients.size === 1));
  ctrlHoldA = true;
  const pCtrlA = resolveThinClientState(ctrlMock.cfg, { scopeKey: SCOPE_A, hostAdapter: ctrlMock.hostAdapter });
  assert.ok(await waitFor(() => ctrlHeld.length === 1));
  ctrlBare503 = true;
  ctrlMock.emitSse('scope_updated', { scopeKey: SCOPE_B });
  assert.ok(
    await waitFor(() => getActiveThinClient()?.getState?.()?.connectionState === 'control_offline')
  );
  ctrlHeld.shift()();
  const ctrlRes = await pCtrlA;
  assert.equal(ctrlRes.connectionState, 'control_offline');
  assert.equal(ctrlRes.offlineReason, 'CONTROL_UNREACHABLE');
  assert.ok(ctrlRes.scope, 'non-revocation offline must still recover A snapshot');
  assert.equal(ctrlRes.tasks[0]?.number, 101);
});
