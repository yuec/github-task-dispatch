import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { z } from 'zod';
import { createControlClient } from '../src/client/control-client.mjs';
import { createRemoteDispatchWorker } from '../src/client/remote-dispatch-worker.mjs';
import { publishDispatchQueued } from '../src/control/events.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest } from '../src/control/tls-pin.mjs';
import { registerControlActions } from '../src/server/actions/control.mjs';
import { buildClientUiState } from '../src/server/client-state.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { normalizeControlClientConfig } from '../src/shared/cluster/discovery-config.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { CLUSTER_ROLES, FENCED_REASONS } from '../src/shared/cluster/epoch-guard.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { createPairingVoucher, redeemPairingVoucher, signPairingProof } from '../src/shared/cluster/pairing.mjs';
import { validateRemoteTaskEnvelope } from '../src/shared/cluster/remote-task-envelope.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import { createEpochFence } from '../src/sidecar/epoch-fence.mjs';
import {
  WORKTREE_ROOT,
  makeTmpDir,
  onCleanup,
  startMcpStdioClient,
} from './helpers/sidecar-cleanup.mjs';

const execFileAsync = promisify(execFile);
const DISPATCH_BIN = path.join(WORKTREE_ROOT, 'bin', 'dispatch.mjs');
const CLUSTER_ID = 'cluster:phase2c-e2e';
const REMOTE_SCOPE = 'github.com|acct-center|acme/service';
const LOCAL_SCOPE_A = 'github.com|acct-worker-a|acme/service';
const LOCAL_SCOPE_B = 'github.com|acct-worker-b|acme/service';
const LOCAL_SCOPE_DEFAULT = 'github.com|default|acme/service';
const EXPECTED_MCP_TOOLS = [
  'open_task_dispatch',
  'ui_action',
  'ui_channel_action',
  'ui_get_state',
  'window_handshake',
];
const SYNTHETIC_GH_TOKEN = 'ghp_' + 'Z'.repeat(38);
const SYNTHETIC_PEM = '-----BEGIN PRIVATE KEY-----\nMIIFakeKeyMaterialForRedLightTestOnly\n-----END PRIVATE KEY-----';

function pairNode(db, clusterId, center, node, displayName = 'Worker-Node') {
  const voucher = createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
    ttlMs: 60_000,
  });
  const tsMs = Date.now();
  const nonce = `pair-${node.nodeId.slice(5)}-${tsMs}-${Math.random().toString(36).slice(2, 8)}`;
  const signature = signPairingProof({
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
    signature,
  });
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function makeSignedRequest(srv, center, peer, { method, reqPath, bodyObj = undefined, controlEpoch = 1 }) {
  const rawBody = bodyObj === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(bodyObj), 'utf8');
  const envelope = signEnvelope({
    method,
    path: reqPath,
    rawBody,
    senderNodeId: peer.nodeId,
    targetNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    controlEpoch,
    privKeyPem: peer.privKeyPem,
  });
  return pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method,
    path: reqPath,
    body: rawBody.length > 0 ? rawBody : undefined,
    envelope,
    timeoutMs: 2500,
  });
}

function createFakeRepoDir(t, prefix) {
  const dir = makeTmpDir(t, prefix);
  fs.writeFileSync(path.join(dir, 'README.md'), '# test repo\n', 'utf8');
  return fs.realpathSync(dir);
}

function parseMcpJson(res) {
  if (res?.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  const text = res?.content?.find((c) => c.type === 'text')?.text || '{}';
  return JSON.parse(text);
}

function makeControlActionHarness(t, dataDir) {
  closeSharedDb();
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  onCleanup(t, () => {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });
  const hostAdapter = getHostAdapter('codex');
  const sidecarWatch = { health: (_db, _cfg, cur) => cur, check: async () => {}, begin: () => {}, close: () => {} };
  const stateRuntime = createStateRuntime({
    hostAdapter,
    sidecarWatch,
    slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
  });
  const handlers = new Map();
  registerControlActions(
    (name, meta, handler) => handlers.set(name, { meta, handler }),
    { hostAdapter, sidecarWatch, startManagedSidecar: async () => {}, stateRuntime, detachThinClient: async () => {} }
  );
  const callAction = async (name, params = {}) => {
    const entry = handlers.get(name);
    assert.ok(entry, `Expected UI action "${name}" to be registered`);
    const parsed = z.object(entry.meta.inputSchema || {}).parse(params);
    const res = await entry.handler(parsed, {});
    return parseMcpJson(res);
  };
  return { handlers, callAction, stateRuntime, hostAdapter };
}

function seedRemoteDispatch(db, {
  eventKey,
  scopeKey = REMOTE_SCOPE,
  targetNodeId,
  targetHostId = 'codex',
  number = 42,
  unit = 'Worker-A',
  slot = 'default',
  routeMode = 'ephemeral',
  promptPreview,
  nowMs = Date.now(),
}) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId: 'sub:acme__service:worker',
    scopeKey,
    gitHost: 'github.com',
    accountId: 'acct-center',
    repo: 'acme/service',
    number,
    unit,
    slot,
    routeMode,
    targetNodeId,
    targetHostId,
    promptPreview,
    nowMs,
  });
  db.updateDispatchStatus(eventKey, 'pending_pane', { detail: 'queued_for_remote', targetConversationId: '' }, nowMs);
}

function assertNoSecretsOrPaths(serialized, forbiddenPaths = []) {
  assert.equal(serialized.includes(SYNTHETIC_GH_TOKEN), false, 'Projection leaked GitHub token');
  assert.equal(serialized.includes('BEGIN PRIVATE KEY'), false, 'Projection leaked PEM private key');
  assert.equal(serialized.includes('downloadUrl'), false, 'Projection leaked downloadUrl');
  for (const p of forbiddenPaths) {
    if (p) assert.equal(serialized.includes(p), false, `Projection leaked absolute path: ${p}`);
  }
}

test('Phase 2C E2E: sanitized RemoteTaskEnvelope, explicit/unique/0/2+ local scope mapping fail-closed', async (t) => {
  const centerDir = makeTmpDir(t, 'gtd-p2c-center-');
  const workerDir = makeTmpDir(t, 'gtd-p2c-worker-');
  const centerRepoPath = createFakeRepoDir(t, 'gtd-p2c-crepo-');
  const workerRepoPathA = createFakeRepoDir(t, 'gtd-p2c-wrepo-a-');
  const workerRepoPathB = createFakeRepoDir(t, 'gtd-p2c-wrepo-b-');

  const centerDb = new DispatchDb(path.join(centerDir, 'dispatch.db'));
  onCleanup(t, () => centerDb.close());
  const center = loadOrCreateNodeIdentity(centerDir);
  const worker = loadOrCreateNodeIdentity(workerDir);
  centerDb.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: center.nodeId });
  pairNode(centerDb, CLUSTER_ID, center, worker, 'Remote Worker');

  const centerCfg = createDefaultConfig();
  centerCfg.repos = [{
    id: `repo:${REMOTE_SCOPE}`,
    scopeKey: REMOTE_SCOPE,
    gitHost: 'github.com',
    accountId: 'acct-center',
    repo: 'acme/service',
    localPath: centerRepoPath,
    enabled: true,
    githubAccountId: 'acct-center',
  }];
  centerCfg.subscriptions = [{
    id: 'sub:acme__service:worker',
    scopeKey: REMOTE_SCOPE,
    gitHost: 'github.com',
    accountId: 'acct-center',
    repo: 'acme/service',
    name: 'Worker',
    unit: 'Worker-A',
    role: 'worker',
    routeMode: 'ephemeral',
    enabled: true,
    playbookPath: 'factory/playbooks/worker.md',
  }];
  const centerCfgPath = path.join(centerDir, 'config.json');
  saveConfig(centerCfg, centerCfgPath);

  centerDb.upsertRepoItem({
    scope_key: REMOTE_SCOPE,
    git_host: 'github.com',
    account_id: 'acct-center',
    repo: 'acme/service',
    number: 42,
    kind: 'issue',
    title: 'Phase 2C task',
    state: 'open',
    stage: 'stage:work',
    priority: 'P2',
  });

  const srv = await createControlServer({ db: centerDb, identity: center, clusterId: CLUSTER_ID, configPath: centerCfgPath });
  onCleanup(t, () => srv.close());

  const codexAdapter = getHostAdapter('codex');
  const client = createControlClient({
    identity: worker,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: srv.url, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: codexAdapter,
    eventMode: 'sse',
    requestTimeoutMs: 2500,
    heartbeatIntervalMs: 60_000,
  });
  onCleanup(t, () => client.stop());
  await client.start();
  await client.fetchScopeState(REMOTE_SCOPE);
  assert.equal(client.getState().connectionState, 'online');

  const sentPrompts = [];
  const fakeAdapter = {
    ...codexAdapter,
    createSession: async (args) => {
      sentPrompts.push(args);
      return { status: 'sent', sessionId: 'sess-p2c-1', detail: 'ok' };
    },
    sendMessage: async () => ({ status: 'sent', detail: 'ok' }),
  };

  let currentMappings = [];
  let currentLocalRepos = [];
  const workerLoop = createRemoteDispatchWorker({
    client,
    hostAdapter: fakeAdapter,
    identity: worker,
    getScopeMappings: () => currentMappings,
    getLocalRepos: () => currentLocalRepos,
    fallbackScanMs: 50,
  });
  workerLoop.start();
  onCleanup(t, () => workerLoop.stop());

  const taintedPrompt = [
    '---',
    'gtd: task | to: Worker-A',
    'repo: acme/service | num: 42',
    'gh_account: acct-center',
    'playbook: factory/playbooks/worker.md',
    '---',
    `Local path ${centerRepoPath}/secret.env token=${SYNTHETIC_GH_TOKEN}`,
    SYNTHETIC_PEM,
  ].join('\n');

  // Case 1: 0 matching local repos -> UNCONFIGURED_LOCAL_SCOPE fail-closed ack
  currentLocalRepos = [];
  currentMappings = [];
  seedRemoteDispatch(centerDb, { eventKey: 'evt:p2c:0match', targetNodeId: worker.nodeId, promptPreview: taintedPrompt });
  const r0 = centerDb.conn.prepare('SELECT * FROM dispatch_log WHERE event_key = ?').get('evt:p2c:0match');
  publishDispatchQueued(srv.events, r0, center.nodeId);
  await waitFor(() => {
    const row = centerDb.conn.prepare('SELECT status, detail FROM dispatch_log WHERE event_key = ?').get('evt:p2c:0match');
    return row?.status === 'failed' ? row : null;
  });
  const row0 = centerDb.conn.prepare('SELECT status, detail FROM dispatch_log WHERE event_key = ?').get('evt:p2c:0match');
  assert.match(row0.detail, /UNCONFIGURED_LOCAL_SCOPE/);
  assert.equal(sentPrompts.length, 0);

  // Case 2: 2 matching local repos without explicit mapping -> AMBIGUOUS_LOCAL_SCOPE fail-closed ack
  currentLocalRepos = [
    { scopeKey: LOCAL_SCOPE_A, gitHost: 'github.com', accountId: 'acct-worker-a', repo: 'acme/service', localPath: workerRepoPathA, githubAccountId: 'acct-worker-a', enabled: true },
    { scopeKey: LOCAL_SCOPE_B, gitHost: 'github.com', accountId: 'acct-worker-b', repo: 'acme/service', localPath: workerRepoPathB, githubAccountId: 'acct-worker-b', enabled: true },
  ];
  currentMappings = [];
  seedRemoteDispatch(centerDb, { eventKey: 'evt:p2c:2match', targetNodeId: worker.nodeId, number: 43, promptPreview: taintedPrompt });
  const r2 = centerDb.conn.prepare('SELECT * FROM dispatch_log WHERE event_key = ?').get('evt:p2c:2match');
  publishDispatchQueued(srv.events, r2, center.nodeId);
  await waitFor(() => {
    const row = centerDb.conn.prepare('SELECT status, detail FROM dispatch_log WHERE event_key = ?').get('evt:p2c:2match');
    return row?.status === 'failed' ? row : null;
  });
  const row2 = centerDb.conn.prepare('SELECT status, detail FROM dispatch_log WHERE event_key = ?').get('evt:p2c:2match');
  assert.match(row2.detail, /AMBIGUOUS_LOCAL_SCOPE/);
  assert.equal(sentPrompts.length, 0);

  // Case 3: explicit (clusterId, remoteScopeKey) -> localScopeKey resolves cleanly & sanitizes envelope
  currentMappings = [{ clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_SCOPE, localScopeKey: LOCAL_SCOPE_B }];
  seedRemoteDispatch(centerDb, { eventKey: 'evt:p2c:explicit', targetNodeId: worker.nodeId, number: 44, promptPreview: taintedPrompt });
  const r3 = centerDb.conn.prepare('SELECT * FROM dispatch_log WHERE event_key = ?').get('evt:p2c:explicit');
  publishDispatchQueued(srv.events, r3, center.nodeId);
  await waitFor(() => sentPrompts.length === 1);
  assert.equal(sentPrompts[0].repoPath, workerRepoPathB);
  assert.match(sentPrompts[0].prompt, /^gh_account:\s*acct-worker-b$/m);
  assert.equal(sentPrompts[0].prompt.includes('acct-center'), false, 'Must strip Control gh_account');
  assertNoSecretsOrPaths(sentPrompts[0].prompt, [centerRepoPath, centerDir]);

  // Case 4: unique fallback with default account omits gh_account line
  currentMappings = [];
  currentLocalRepos = [
    { scopeKey: LOCAL_SCOPE_DEFAULT, gitHost: 'github.com', accountId: 'default', repo: 'acme/service', localPath: workerRepoPathA, enabled: true },
  ];
  seedRemoteDispatch(centerDb, { eventKey: 'evt:p2c:unique', targetNodeId: worker.nodeId, number: 45, promptPreview: taintedPrompt });
  const r4 = centerDb.conn.prepare('SELECT * FROM dispatch_log WHERE event_key = ?').get('evt:p2c:unique');
  publishDispatchQueued(srv.events, r4, center.nodeId);
  await waitFor(() => sentPrompts.length === 2);
  assert.equal(sentPrompts[1].repoPath, workerRepoPathA);
  assert.equal(/^\s*gh_account\s*:/im.test(sentPrompts[1].prompt), false);
  assertNoSecretsOrPaths(sentPrompts[1].prompt, [centerRepoPath, centerDir]);

  // Sanity: stop workerLoop and wait for any in-flight drain tick to settle before direct claim check
  workerLoop.stop();
  await waitFor(() => !workerLoop.getStatus().draining);
  seedRemoteDispatch(centerDb, { eventKey: 'evt:p2c:envcheck', targetNodeId: worker.nodeId, number: 42, promptPreview: taintedPrompt });
  const claimRes = await makeSignedRequest(srv, center, worker, {
    method: 'POST',
    reqPath: '/v1/dispatches/claim',
    bodyObj: { scopeKey: REMOTE_SCOPE, hostId: 'codex', routeModes: ['ephemeral'] },
    controlEpoch: 1,
  });
  assert.equal(claimRes.status, 200);
  const env = claimRes.body?.dispatch?.envelope;
  assert.equal(validateRemoteTaskEnvelope(env, { requireSanitized: true, extraPrefixes: [centerRepoPath, centerDir] }).ok, true);
  assert.equal(env.worktreeHint, 'work/issue-42');
});

test('Phase 2C E2E: sleep/wake fenced_standby, cloned-dir SPLIT_BRAIN_CONFLICT, GET /v1/state & local state projection, CLI control claim recovery, and Thin Client epoch jump reconnect', async (t) => {
  const dirA = makeTmpDir(t, 'gtd-p2c-nodeA-');
  const dirB = makeTmpDir(t, 'gtd-p2c-nodeB-');
  const peerDir = makeTmpDir(t, 'gtd-p2c-peer-');

  const dbA = new DispatchDb(path.join(dirA, 'dispatch.db'));
  const dbB = new DispatchDb(path.join(dirB, 'dispatch.db'));
  onCleanup(t, () => { dbA.close(); dbB.close(); });

  const idA = loadOrCreateNodeIdentity(dirA);
  const idB = loadOrCreateNodeIdentity(dirB);
  const peer = loadOrCreateNodeIdentity(peerDir);

  dbA.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: idA.nodeId });
  dbA.conn.prepare('UPDATE cluster_state SET control_epoch = 5, max_known_epoch = 5 WHERE id = 1').run();
  pairNode(dbA, CLUSTER_ID, idA, idB, 'Node-B');
  pairNode(dbA, CLUSTER_ID, idA, peer, 'Peer-C');

  dbB.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: idB.nodeId });
  dbB.conn.prepare('UPDATE cluster_state SET control_epoch = 6, max_known_epoch = 6 WHERE id = 1').run();

  const cfgA = createDefaultConfig();
  cfgA.repos = [{ id: `repo:${REMOTE_SCOPE}`, scopeKey: REMOTE_SCOPE, gitHost: 'github.com', accountId: 'acct-center', repo: 'acme/service', localPath: dirA, enabled: true }];
  const cfgPathA = path.join(dirA, 'config.json');
  saveConfig(cfgA, cfgPathA);

  const srvA = await createControlServer({ db: dbA, identity: idA, clusterId: CLUSTER_ID, configPath: cfgPathA });
  const srvB = await createControlServer({ db: dbB, identity: idB, clusterId: CLUSTER_ID });
  onCleanup(t, () => Promise.all([srvA.close(), srvB.close()]));

  // Thin Client connected to Node A at epoch=5
  const thinClient = createControlClient({
    identity: peer,
    centerNodeId: idA.nodeId,
    expectedPubKeyFp: idA.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: srvA.url, expectedPubKeyFp: idA.pubKeyFp },
    hostAdapter: getHostAdapter('codex'),
    eventMode: 'sse',
    requestTimeoutMs: 2500,
    heartbeatIntervalMs: 60_000,
  });
  onCleanup(t, () => thinClient.stop());
  await thinClient.start();
  await thinClient.fetchScopeState(REMOTE_SCOPE);
  assert.equal(thinClient.getState().connectionState, 'online');
  assert.equal(thinClient.getState().controlEpoch, 5);

  // Scenario 1: sleep/wake dual-primary -> Node A receives verified epoch=6 from Node B and auto-fences
  const epochFenceA = createEpochFence({
    getDbFn: () => dbA,
    getDataDirFn: () => dirA,
    getIdentityFn: () => idA,
    instanceBootId: srvA.instanceBootId,
  });
  const fenceRes = await epochFenceA.handleBeacon({
    nodeId: idB.nodeId,
    centerNodeId: idB.nodeId,
    controlEpoch: 6,
    pubKeyFp: idB.pubKeyFp,
    httpsPort: srvB.port,
    address: '127.0.0.1',
  });
  assert.equal(fenceRes.action, FENCED_REASONS.HIGHER_EPOCH);
  assert.equal(epochFenceA.isFenced(), true);

  // Fenced Control blocks write/claim routes with HTTP 409 CONTROL_FENCED
  const blockedClaim = await makeSignedRequest(srvA, idA, peer, {
    method: 'POST',
    reqPath: '/v1/dispatches/claim',
    bodyObj: { scopeKey: REMOTE_SCOPE, hostId: 'codex', routeModes: ['ephemeral'] },
    controlEpoch: 5,
  });
  assert.equal(blockedClaim.status, 409);
  assert.equal(blockedClaim.body?.code, 'CONTROL_FENCED');

  // Phase 2C red-light: GET /v1/state projects clusterRole, maxKnownEpoch, fencedReason, conflict, fencedAt
  const stateRes = await makeSignedRequest(srvA, idA, peer, {
    method: 'GET',
    reqPath: '/v1/state',
    controlEpoch: 5,
  });
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.body.clusterRole, CLUSTER_ROLES.FENCED_STANDBY);
  assert.equal(stateRes.body.maxKnownEpoch, 6);
  assert.equal(stateRes.body.fencedReason, FENCED_REASONS.HIGHER_EPOCH);
  assert.ok(stateRes.body.conflict && typeof stateRes.body.conflict === 'object', 'GET /v1/state must project sanitized conflict object');
  assert.ok(Number.isFinite(Number(stateRes.body.fencedAt)) && Number(stateRes.body.fencedAt) > 0, 'GET /v1/state must project fencedAt');
  assertNoSecretsOrPaths(JSON.stringify(stateRes.body.conflict), [dirA, dirB, peerDir]);

  // Phase 2C red-light: local state.mjs buildUiState projects clusterId, clusterRole, maxKnownEpoch, fencedReason, conflict, fencedAt
  const harnessA = makeControlActionHarness(t, dirA);
  const uiStateFenced = harnessA.stateRuntime.buildUiState(dbA, cfgA, {});
  assert.equal(uiStateFenced.clusterId, CLUSTER_ID);
  assert.equal(uiStateFenced.clusterRole, CLUSTER_ROLES.FENCED_STANDBY);
  assert.equal(uiStateFenced.maxKnownEpoch, 6);
  assert.equal(uiStateFenced.fencedReason, FENCED_REASONS.HIGHER_EPOCH);
  assert.ok(uiStateFenced.conflict && typeof uiStateFenced.conflict === 'object', 'buildUiState must project conflict');
  assert.ok(Number.isFinite(Number(uiStateFenced.fencedAt)) && Number(uiStateFenced.fencedAt) > 0, 'buildUiState must project fencedAt');
  assertNoSecretsOrPaths(JSON.stringify(uiStateFenced.conflict), [dirA, dirB, peerDir]);

  // Scenario 2: cloned config dir -> same (nodeId, controlEpoch) with distinct instanceBootId -> SPLIT_BRAIN_CONFLICT
  const dirClone = makeTmpDir(t, 'gtd-p2c-clone-');
  fs.mkdirSync(path.join(dirClone, 'identity'), { recursive: true });
  fs.copyFileSync(path.join(dirA, 'identity', 'node.key'), path.join(dirClone, 'identity', 'node.key'));
  fs.copyFileSync(path.join(dirA, 'identity', 'node.pub'), path.join(dirClone, 'identity', 'node.pub'));
  const dbClone = new DispatchDb(path.join(dirClone, 'dispatch.db'));
  onCleanup(t, () => dbClone.close());
  dbClone.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: idA.nodeId });
  dbClone.conn.prepare('UPDATE cluster_state SET control_epoch = 5, max_known_epoch = 5 WHERE id = 1').run();
  const srvClone = await createControlServer({ db: dbClone, identity: idA, clusterId: CLUSTER_ID });
  onCleanup(t, () => srvClone.close());

  const splitRes = await epochFenceA.handleBeacon({
    nodeId: idA.nodeId,
    centerNodeId: idA.nodeId,
    controlEpoch: 5,
    pubKeyFp: idA.pubKeyFp,
    instanceBootId: srvClone.instanceBootId,
    httpsPort: srvClone.port,
    address: '127.0.0.1',
  });
  assert.equal(splitRes.action, 'split_brain_conflict');

  const splitStateRes = await makeSignedRequest(srvA, idA, peer, {
    method: 'GET',
    reqPath: '/v1/state',
    controlEpoch: 5,
  });
  assert.equal(splitStateRes.status, 200);
  assert.equal(splitStateRes.body.clusterRole, CLUSTER_ROLES.SPLIT_BRAIN_CONFLICT);
  assert.equal(splitStateRes.body.fencedReason, FENCED_REASONS.SPLIT_BRAIN_CONFLICT);
  assertNoSecretsOrPaths(JSON.stringify(splitStateRes.body.conflict || {}), [dirA, dirClone]);

  const splitClaim = await makeSignedRequest(srvA, idA, peer, {
    method: 'POST',
    reqPath: '/v1/dispatches/claim',
    bodyObj: { scopeKey: REMOTE_SCOPE, hostId: 'codex', routeModes: ['ephemeral'] },
    controlEpoch: 5,
  });
  assert.equal(splitClaim.status, 409);
  assert.equal(splitClaim.body?.code, 'SPLIT_BRAIN_CONFLICT');

  // Scenario 3: manual CLI recovery (`dispatch control claim`) advances epoch to maxKnownEpoch + 1 (7)
  const cliOut = await execFileAsync(process.execPath, [
    DISPATCH_BIN,
    'control',
    'claim',
    '--data-dir',
    dirA,
    '--reason',
    'operator confirmed node A as primary',
  ], { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dirA } });
  const cliJson = JSON.parse(cliOut.stdout.trim());
  assert.equal(cliJson.ok, true);
  assert.equal(cliJson.clusterRole, CLUSTER_ROLES.CENTER);
  assert.equal(cliJson.controlEpoch, 7);
  assert.equal(cliJson.fencedReason, '');
  assert.equal(cliJson.fencedAt, null);

  // Scenario 4: Thin Client recovers across >16 epoch jump (7 -> 26) without deadlock
  dbA.claimControlEpoch({ centerNodeId: idA.nodeId, explicitMaxKnownEpoch: 25, reason: 'multi-epoch jump test' });
  const recovered = await thinClient.fetchScopeState(REMOTE_SCOPE);
  assert.equal(recovered.controlEpoch, 26);
  assert.equal(thinClient.getState().controlEpoch, 26);
});

test('Phase 2C: buildClientUiState exposes sanitized localRepos strictly from local cfg.repos', (t) => {
  const secretLocalPath = path.join('/Users', 'fake-dev', 'private-workspace', 'service');
  const fakeCenterPath = path.join('/Users', 'fake-center', 'center-workspace', 'service');
  const clientState = {
    connectionState: 'online',
    controlEpoch: 3,
    clusterId: CLUSTER_ID,
    centerNodeId: 'node:1111222233334444',
    directory: {
      repos: [
        {
          id: 'repo:github.com|acct-center|acme/service',
          scopeKey: 'github.com|acct-center|acme/service',
          gitHost: 'github.com',
          accountId: 'acct-center',
          repo: 'acme/service',
          localPath: fakeCenterPath,
          enabled: true,
        },
      ],
    },
  };
  const cfg = createDefaultConfig();
  cfg.repos = [
    {
      id: `repo:${LOCAL_SCOPE_A}`,
      scopeKey: LOCAL_SCOPE_A,
      gitHost: 'github.com',
      accountId: 'acct-worker-a',
      repo: 'acme/service',
      localPath: secretLocalPath,
      githubAccountId: 'acct-worker-a',
      enabled: true,
    },
    {
      id: `repo:${LOCAL_SCOPE_B}`,
      scopeKey: LOCAL_SCOPE_B,
      gitHost: 'github.com',
      accountId: 'acct-worker-b',
      repo: 'acme/service',
      localPath: '',
      githubAccountId: '',
      enabled: false,
    },
  ];
  cfg.controlClient.scopeMappings = [
    { clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_SCOPE, localScopeKey: LOCAL_SCOPE_A },
  ];

  const projected = buildClientUiState({ clientState, cfg });
  assert.ok(Array.isArray(projected.localRepos), 'buildClientUiState must expose localRepos array');
  assert.equal(projected.localRepos.length, 2, 'localRepos must come strictly from local cfg.repos, never directory.repos');

  const allowedKeys = new Set(['scopeKey', 'gitHost', 'repo', 'accountId', 'enabled', 'hasLocalPath', 'hasGithubAccount']);
  for (const item of projected.localRepos) {
    assert.deepEqual(Object.keys(item).sort(), [...allowedKeys].sort());
  }
  assert.deepEqual(projected.localRepos[0], {
    scopeKey: LOCAL_SCOPE_A,
    gitHost: 'github.com',
    repo: 'acme/service',
    accountId: 'acct-worker-a',
    enabled: true,
    hasLocalPath: true,
    hasGithubAccount: true,
  });
  assert.deepEqual(projected.localRepos[1], {
    scopeKey: LOCAL_SCOPE_B,
    gitHost: 'github.com',
    repo: 'acme/service',
    accountId: 'acct-worker-b',
    enabled: false,
    hasLocalPath: false,
    hasGithubAccount: false,
  });
  assertNoSecretsOrPaths(JSON.stringify(projected.localRepos), [secretLocalPath, fakeCenterPath]);

  // Empty local repos must stay [] even when Center directory.repos is populated
  const emptyLocalCfg = createDefaultConfig();
  emptyLocalCfg.repos = [];
  const emptyProjected = buildClientUiState({ clientState, cfg: emptyLocalCfg });
  assert.deepEqual(emptyProjected.localRepos, []);
  void t;
});

test('Phase 2C: ui_control_claim_epoch recovers fenced local Control, rejects Thin Client impersonation, and keeps exactly 5 MCP tools <= 30 chars', async (t) => {
  const localDir = makeTmpDir(t, 'gtd-p2c-claim-local-');
  const localDb = new DispatchDb(path.join(localDir, 'dispatch.db'));
  onCleanup(t, () => localDb.close());
  const localId = loadOrCreateNodeIdentity(localDir);
  localDb.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: localId.nodeId });
  localDb.recordClusterFence({
    reason: FENCED_REASONS.HIGHER_EPOCH,
    maxKnownEpoch: 8,
    conflict: {
      reason: FENCED_REASONS.HIGHER_EPOCH,
      localNodeId: localId.nodeId,
      remoteNodeId: 'node:deadbeef00001111',
      localEpoch: 1,
      remoteEpoch: 8,
    },
  });
  const localCfg = createDefaultConfig();
  saveConfig(localCfg, path.join(localDir, 'config.json'));

  const harness = makeControlActionHarness(t, localDir);
  const res = await harness.callAction('ui_control_claim_epoch', { reason: 'ui recovery test' });
  assert.equal(res.ok, true);
  assert.equal(res.clusterRole, CLUSTER_ROLES.CENTER);
  assert.equal(res.controlEpoch, 9);
  assert.equal(res.state?.clusterRole, CLUSTER_ROLES.CENTER);
  assert.equal(res.state?.controlEpoch, 9);
  assert.equal(res.state?.fencedReason, '');
  assert.equal(res.state?.fencedAt, null);

  // Backend validation rejects invalid/duplicate/cross-host/cross-repo scopeMappings
  assert.throws(() => normalizeControlClientConfig({ scopeMappings: [{ clusterId: CLUSTER_ID, remoteScopeKey: 'bad', localScopeKey: LOCAL_SCOPE_A }] }));
  assert.throws(() => normalizeControlClientConfig({
    scopeMappings: [
      { clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_SCOPE, localScopeKey: LOCAL_SCOPE_A },
      { clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_SCOPE, localScopeKey: LOCAL_SCOPE_B },
    ],
  }));
  assert.throws(() => normalizeControlClientConfig({
    scopeMappings: [{ clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_SCOPE, localScopeKey: 'ghe.example.com|acct-worker-a|acme/service' }],
  }));
  assert.throws(() => normalizeControlClientConfig({
    scopeMappings: [{ clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_SCOPE, localScopeKey: 'github.com|acct-worker-a|acme/other' }],
  }));

  // Thin Client via real stdio MCP: strictly 5 tools <= 30 chars, and ui_control_claim_epoch is blocked
  const thinDir = makeTmpDir(t, 'gtd-p2c-thin-mcp-');
  const thinCfg = createDefaultConfig();
  thinCfg.controlServer.enabled = false;
  thinCfg.controlClient = {
    discoveryMode: 'manual',
    manualUrl: 'https://127.0.0.1:1',
    expectedPubKeyFp: 'a'.repeat(64),
    registryUrl: '',
    remoteDispatchEnabled: true,
    scopeMappings: [],
  };
  saveConfig(thinCfg, path.join(thinDir, 'config.json'));

  const mcpClient = startMcpStdioClient(t, { dataDir: thinDir });
  await mcpClient.init();
  const toolsListRes = await mcpClient.rpc('tools/list', {});
  const names = (toolsListRes?.result?.tools || []).map((tool) => tool.name).sort();
  assert.deepEqual(names, EXPECTED_MCP_TOOLS);
  for (const name of names) {
    assert.ok(name.length <= 30, `MCP tool "${name}" exceeds 30 chars`);
  }

  const blockedRes = await mcpClient.rpc('tools/call', {
    name: 'ui_action',
    arguments: { action: 'ui_control_claim_epoch', params: { reason: 'should fail on thin client' } },
  });
  const blocked = parseMcpJson(blockedRes?.result);
  assert.equal(blocked.ok, false);
  assert.match(String(blocked.code || ''), /^(CONTROL_WRITE_PENDING|CONTROL_OFFLINE)$/);
  assert.equal(fs.existsSync(path.join(thinDir, 'dispatch.db')), false, 'Thin Client must not create/mutate local DB');
});

test('Slice A (#376) E2E: real Center projects 5 guard fields through Thin Client + buildClientUiState, suppresses fenced claim storm, and clears on recovery', async (t) => {
  const dirA = makeTmpDir(t, 'gtd-376-e2e-a-');
  const dirB = makeTmpDir(t, 'gtd-376-e2e-b-');
  const peerDir = makeTmpDir(t, 'gtd-376-e2e-peer-');

  const idA = loadOrCreateNodeIdentity(dirA);
  const idB = loadOrCreateNodeIdentity(dirB);
  const peer = loadOrCreateNodeIdentity(peerDir);

  const dbA = new DispatchDb(path.join(dirA, 'dispatch.db'));
  onCleanup(t, () => dbA.close());
  dbA.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: idA.nodeId });
  dbA.conn.prepare('UPDATE cluster_state SET control_epoch = 5, max_known_epoch = 5 WHERE id = 1').run();

  const dbB = new DispatchDb(path.join(dirB, 'dispatch.db'));
  onCleanup(t, () => dbB.close());
  dbB.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: idB.nodeId });
  dbB.conn.prepare('UPDATE cluster_state SET control_epoch = 6, max_known_epoch = 6 WHERE id = 1').run();

  pairNode(dbA, CLUSTER_ID, idA, peer, 'Thin-376');
  pairNode(dbA, CLUSTER_ID, idA, idB, 'Center-B');

  const cfgA = createDefaultConfig();
  cfgA.repos = [{ id: `repo:${REMOTE_SCOPE}`, scopeKey: REMOTE_SCOPE, repo: 'acme/service', enabled: true }];
  saveConfig(cfgA, path.join(dirA, 'config.json'));

  const srvA = await createControlServer({ db: dbA, identity: idA, clusterId: CLUSTER_ID, configPath: path.join(dirA, 'config.json') });
  onCleanup(t, () => srvA.close());
  const srvB = await createControlServer({ db: dbB, identity: idB, clusterId: CLUSTER_ID });
  onCleanup(t, () => srvB.close());

  const thinCfg = createDefaultConfig();
  thinCfg.controlClient = {
    discoveryMode: 'manual',
    manualUrl: srvA.url,
    expectedPubKeyFp: idA.pubKeyFp,
    registryUrl: '',
    remoteDispatchEnabled: true,
    scopeMappings: [{ clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_SCOPE, localScopeKey: LOCAL_SCOPE_A }],
  };

  const resyncEvents = [];
  const thinClient = createControlClient({
    identity: peer,
    centerNodeId: idA.nodeId,
    expectedPubKeyFp: idA.pubKeyFp,
    controlClient: thinCfg.controlClient,
    hostAdapter: getHostAdapter('codex'),
    scopeKey: REMOTE_SCOPE,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  onCleanup(t, () => thinClient.stop());
  thinClient.subscribeEvents((evt) => { if (evt?.type === 'resync') resyncEvents.push(evt); });

  let claimCalls = 0;
  const workerClient = {
    ...thinClient,
    claimPendingDispatch: async (...args) => {
      claimCalls += 1;
      return await thinClient.claimPendingDispatch(...args);
    },
  };
  const worker = createRemoteDispatchWorker({
    client: workerClient,
    hostAdapter: {
      ...getHostAdapter('codex'),
      createSession: async () => ({ status: 'started' }),
      sendMessage: async () => ({ status: 'started' }),
    },
    identity: peer,
    env: process.env,
    getScopeMappings: () => thinCfg.controlClient.scopeMappings,
    getLocalRepos: () => [{ id: `repo:${LOCAL_SCOPE_A}`, scopeKey: LOCAL_SCOPE_A, repo: 'acme/service', localPath: createFakeRepoDir(t, 'gtd-376-repo-'), enabled: true }],
  });
  onCleanup(t, () => worker.stop());

  await thinClient.start();
  worker.start();
  await waitFor(() => thinClient.getState().connectionState === 'online');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(thinClient.getState().clusterRole, CLUSTER_ROLES.CENTER);
  const claimsBeforeFence = claimCalls;

  // Fence real Center A via higher epoch beacon from B (epoch 6)
  const epochFenceA = createEpochFence({
    getDbFn: () => dbA,
    getDataDirFn: () => dirA,
    getIdentityFn: () => idA,
    instanceBootId: srvA.instanceBootId,
  });
  await epochFenceA.handleBeacon({
    nodeId: idB.nodeId,
    centerNodeId: idB.nodeId,
    controlEpoch: 6,
    pubKeyFp: idB.pubKeyFp,
    httpsPort: srvB.port,
    address: '127.0.0.1',
  });
  // Kick active SSE sessions via server-side closeAllSessions('CONTROL_FENCED')
  srvA.events.closeAllSessions('CONTROL_FENCED');

  await waitFor(() => thinClient.getState().clusterRole === CLUSTER_ROLES.FENCED_STANDBY, 4000);
  const fencedState = thinClient.getState();
  const fencedUi = buildClientUiState({ clientState: fencedState, cfg: thinCfg, hostAdapter: getHostAdapter('codex') });
  assert.equal(fencedUi.clusterRole, CLUSTER_ROLES.FENCED_STANDBY);
  assert.equal(fencedUi.maxKnownEpoch, 6);
  assert.equal(fencedUi.fencedReason, FENCED_REASONS.HIGHER_EPOCH);
  assert.ok(fencedUi.conflict && typeof fencedUi.conflict === 'object');
  assert.ok(Number.isFinite(fencedUi.fencedAt) && fencedUi.fencedAt > 0);
  assertNoSecretsOrPaths(JSON.stringify(fencedUi.conflict), [dirA, dirB, peerDir]);

  // Wait 350ms while Center stays fenced: fenced resync backoff must prevent resync/claim storm
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(resyncEvents.length, 0, 'real fenced Center must not flood resync listeners');
  assert.ok(claimCalls - claimsBeforeFence <= 1, `expected bounded claim calls during fence, got ${claimCalls - claimsBeforeFence}`);

  // Recover real Center A to epoch 7 via claimControlEpoch
  dbA.claimControlEpoch({ centerNodeId: idA.nodeId, reason: 'slice A e2e recovery' });
  const recovered = await thinClient.fetchScopeState(REMOTE_SCOPE);
  const recoveredUi = buildClientUiState({ clientState: recovered, cfg: thinCfg, hostAdapter: getHostAdapter('codex') });
  assert.equal(recoveredUi.clusterRole, CLUSTER_ROLES.CENTER);
  assert.equal(recoveredUi.controlEpoch, 7);
  assert.equal(recoveredUi.maxKnownEpoch, 7);
  assert.equal(recoveredUi.fencedReason, '');
  assert.equal(recoveredUi.conflict, null);
  assert.equal(recoveredUi.fencedAt, null);
});

test('Slice A (#376) E2E: long-poll suspended kick (CONTROL_FENCED & SPLIT_BRAIN_CONFLICT 409) projects guard before retry, suppresses storm, and recovers', async (t) => {
  const dirA = makeTmpDir(t, 'gtd-376-poll-e2e-a-');
  const dirB = makeTmpDir(t, 'gtd-376-poll-e2e-b-');
  const peerDir = makeTmpDir(t, 'gtd-376-poll-e2e-peer-');

  const idA = loadOrCreateNodeIdentity(dirA);
  const idB = loadOrCreateNodeIdentity(dirB);
  const peer = loadOrCreateNodeIdentity(peerDir);

  const dbA = new DispatchDb(path.join(dirA, 'dispatch.db'));
  onCleanup(t, () => dbA.close());
  dbA.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: idA.nodeId });
  dbA.conn.prepare('UPDATE cluster_state SET control_epoch = 5, max_known_epoch = 5 WHERE id = 1').run();

  const dbB = new DispatchDb(path.join(dirB, 'dispatch.db'));
  onCleanup(t, () => dbB.close());
  dbB.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: idB.nodeId });
  dbB.conn.prepare('UPDATE cluster_state SET control_epoch = 6, max_known_epoch = 6 WHERE id = 1').run();

  pairNode(dbA, CLUSTER_ID, idA, peer, 'Thin-376-Poll');
  pairNode(dbA, CLUSTER_ID, idA, idB, 'Center-B');

  const cfgA = createDefaultConfig();
  cfgA.repos = [{ id: `repo:${REMOTE_SCOPE}`, scopeKey: REMOTE_SCOPE, repo: 'acme/service', enabled: true }];
  saveConfig(cfgA, path.join(dirA, 'config.json'));

  const srvA = await createControlServer({ db: dbA, identity: idA, clusterId: CLUSTER_ID, configPath: path.join(dirA, 'config.json') });
  onCleanup(t, () => srvA.close());
  const srvB = await createControlServer({ db: dbB, identity: idB, clusterId: CLUSTER_ID });
  onCleanup(t, () => srvB.close());

  const thinCfg = createDefaultConfig();
  thinCfg.controlClient = {
    discoveryMode: 'manual',
    manualUrl: srvA.url,
    expectedPubKeyFp: idA.pubKeyFp,
    registryUrl: '',
    remoteDispatchEnabled: true,
    scopeMappings: [{ clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_SCOPE, localScopeKey: LOCAL_SCOPE_A }],
  };

  const resyncEvents = [];
  const thinClient = createControlClient({
    identity: peer,
    centerNodeId: idA.nodeId,
    expectedPubKeyFp: idA.pubKeyFp,
    controlClient: thinCfg.controlClient,
    hostAdapter: getHostAdapter('codex'),
    scopeKey: REMOTE_SCOPE,
    eventMode: 'poll',
    pollTimeoutMs: 20_000,
    heartbeatIntervalMs: 60_000,
    randomFn: () => 0.5,
  });
  onCleanup(t, () => thinClient.stop());
  thinClient.subscribeEvents((evt) => { if (evt?.type === 'resync') resyncEvents.push(evt); });

  let claimCalls = 0;
  const worker = createRemoteDispatchWorker({
    client: {
      ...thinClient,
      claimPendingDispatch: async (...args) => {
        claimCalls += 1;
        return await thinClient.claimPendingDispatch(...args);
      },
    },
    hostAdapter: {
      ...getHostAdapter('codex'),
      createSession: async () => ({ status: 'started' }),
      sendMessage: async () => ({ status: 'started' }),
    },
    identity: peer,
    env: process.env,
    getScopeMappings: () => thinCfg.controlClient.scopeMappings,
    getLocalRepos: () => [{ id: `repo:${LOCAL_SCOPE_A}`, scopeKey: LOCAL_SCOPE_A, repo: 'acme/service', localPath: createFakeRepoDir(t, 'gtd-376-poll-repo-'), enabled: true }],
  });
  onCleanup(t, () => worker.stop());

  await thinClient.start();
  worker.start();
  await waitFor(() => thinClient.getState().connectionState === 'online');
  await new Promise((resolve) => setTimeout(resolve, 60));
  const claimsBeforeFence = claimCalls;

  const epochFenceA = createEpochFence({
    getDbFn: () => dbA,
    getDataDirFn: () => dirA,
    getIdentityFn: () => idA,
    instanceBootId: srvA.instanceBootId,
  });

  // 1. Higher-epoch beacon -> suspended Poll gets HTTP 409 CONTROL_FENCED -> immediate pull before 1000ms retry
  const fenceRes = await epochFenceA.handleBeacon({
    nodeId: idB.nodeId,
    centerNodeId: idB.nodeId,
    controlEpoch: 6,
    pubKeyFp: idB.pubKeyFp,
    httpsPort: srvB.port,
    address: '127.0.0.1',
  });
  assert.equal(fenceRes.action, FENCED_REASONS.HIGHER_EPOCH);
  srvA.events.closeAllSessions('CONTROL_FENCED');

  await waitFor(() => thinClient.getState().clusterRole === CLUSTER_ROLES.FENCED_STANDBY, 300);
  assert.equal(thinClient.getState().connectionState, 'online');
  assert.equal(thinClient.getState().maxKnownEpoch, 6);
  assert.equal(thinClient.getState().fencedReason, FENCED_REASONS.HIGHER_EPOCH);
  assert.equal(resyncEvents.length, 0);
  assert.ok(claimCalls - claimsBeforeFence <= 1);

  // Recover Center A to epoch 7 -> backoff wakeup pulls state & emits resync
  dbA.claimControlEpoch({ centerNodeId: idA.nodeId, reason: 'poll 409 control_fenced recovery' });
  await waitFor(() => thinClient.getState().clusterRole === CLUSTER_ROLES.CENTER && resyncEvents.length === 1, 3000);
  assert.equal(thinClient.getState().controlEpoch, 7);
  assert.equal(thinClient.getState().maxKnownEpoch, 7);
  assert.equal(thinClient.getState().fencedReason, '');
  assert.equal(thinClient.getState().conflict, null);
  assert.equal(thinClient.getState().fencedAt, null);

  // 2. Same-epoch clone beacon -> suspended Poll gets HTTP 409 SPLIT_BRAIN_CONFLICT -> immediate pull before 1000ms retry
  const dirClone = makeTmpDir(t, 'gtd-376-poll-clone-');
  const dbClone = new DispatchDb(path.join(dirClone, 'dispatch.db'));
  onCleanup(t, () => dbClone.close());
  dbClone.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: idA.nodeId });
  dbClone.conn.prepare('UPDATE cluster_state SET control_epoch = 7, max_known_epoch = 7 WHERE id = 1').run();
  const srvClone = await createControlServer({ db: dbClone, identity: idA, clusterId: CLUSTER_ID });
  onCleanup(t, () => srvClone.close());

  await new Promise((resolve) => setTimeout(resolve, 60));
  const splitRes = await epochFenceA.handleBeacon({
    nodeId: idA.nodeId,
    centerNodeId: idA.nodeId,
    controlEpoch: 7,
    pubKeyFp: idA.pubKeyFp,
    instanceBootId: srvClone.instanceBootId,
    httpsPort: srvClone.port,
    address: '127.0.0.1',
  });
  assert.equal(splitRes.action, 'split_brain_conflict');
  srvA.events.closeAllSessions('SPLIT_BRAIN_CONFLICT');

  await waitFor(() => thinClient.getState().clusterRole === CLUSTER_ROLES.SPLIT_BRAIN_CONFLICT, 300);
  assert.equal(thinClient.getState().connectionState, 'online');
  assert.equal(thinClient.getState().maxKnownEpoch, 7);
  assert.equal(thinClient.getState().fencedReason, FENCED_REASONS.SPLIT_BRAIN_CONFLICT);
  const splitUi = buildClientUiState({ clientState: thinClient.getState(), cfg: thinCfg, hostAdapter: getHostAdapter('codex') });
  assertNoSecretsOrPaths(JSON.stringify(splitUi.conflict), [dirA, dirB, peerDir]);
  assert.equal(resyncEvents.length, 1, 'split_brain_conflict fence must not emit resync before recovery');

  // Recover Center A to epoch 8 -> backoff wakeup pulls state & emits resync
  dbA.claimControlEpoch({ centerNodeId: idA.nodeId, reason: 'poll 409 split_brain recovery' });
  await waitFor(() => thinClient.getState().clusterRole === CLUSTER_ROLES.CENTER && resyncEvents.length === 2, 3000);
  assert.equal(thinClient.getState().controlEpoch, 8);
  assert.equal(thinClient.getState().maxKnownEpoch, 8);
  assert.equal(thinClient.getState().fencedReason, '');
  assert.equal(thinClient.getState().conflict, null);
  assert.equal(thinClient.getState().fencedAt, null);
});
