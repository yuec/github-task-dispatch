import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createControlClientMutations } from '../src/client/control-client-mutations.mjs';
import { failRoute, prepareSubscriptionForSave } from '../src/control/mutation-helpers.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest } from '../src/control/tls-pin.mjs';
import { cancelAllActiveHandshakeWaits } from '../src/server/actions/handshake-wait.mjs';
import { registerRoleActions } from '../src/server/actions/role.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import {
  buildThinClientErrorResponse,
  handleThinClientUiAction,
  handleThinClientWindowHandshake,
} from '../src/server/thin-client-writes.mjs';
import { evaluateControlReplyWindowGate } from '../src/shared/channels/control-reply-gate.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { displaceConflictingBindings, isSameTargetScope } from '../src/shared/cluster/target-binding.mjs';
import { bindConversation, normalizeConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { HANDSHAKE_SIGNAL_FILENAME } from '../src/shared/handshake-events.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import { opUpsertRole } from '../src/shared/operations/factory.mjs';
import {
  getBindEventRecord,
  getIdentifyNonceResult,
  recordIdentifyNonce,
} from '../src/shared/operations/handshake-store.mjs';
import {
  PENDING_REBINDS_KV_KEY,
  applyPendingRebind,
  buildPendingRebindBucketKey,
  executeBindWithPendingRebind,
  getPendingRebind,
  promotePendingRebind,
} from '../src/shared/operations/pending-rebinds.mjs';
import { opBindConversation } from '../src/shared/operations/session.mjs';
import {
  buildScopePatchForPendingRecord,
  computeNormalizedBindTarget,
} from '../src/shared/pending-rebinds-store.mjs';

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const BIN_DISPATCH = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
const MCP_SERVER_PATH = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
const GUARD_MOD_URL = pathToFileURL(path.join(PROJECT_ROOT, 'src', 'shared', 'role-bind-guard.mjs')).href;
const SCOPE_ALPHA = 'github.com|default|acme/alpha';
const ALLOWLIST_ERROR_KEYS = ['role', 'subscriptionId', 'boundNodeId', 'boundHostId', 'boundWindow'];

function makeTmpDir(t, prefix = 'gtd-per-role-guard-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function useIsolatedDataDir(t, dir) {
  const prev = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  closeSharedDb();
  t.after(() => {
    cancelAllActiveHandshakeWaits('test-cleanup');
    closeSharedDb();
    if (prev === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prev;
  });
}

function insertPeer(conn, peer, clusterId, displayName, nowMs = Date.now()) {
  conn
    .prepare(
      `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, 'local', ?, NULL)`
    )
    .run(peer.nodeId, peer.pubKeyPem, peer.pubKeyFp, displayName, clusterId, nowMs);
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

function readDiskConfig(cfgPath) {
  return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
}

function findSub(cfg, id) {
  return (cfg.subscriptions || []).find((s) => s.id === id) || null;
}

function makeFakeStateRuntime(hostAdapter) {
  const nowMs = Date.now();
  return createStateRuntime({
    hostAdapter,
    sidecarWatch: {
      health: () => ({ running: true, status: 'ok', lastTickAt: nowMs, lastError: '', updatedAt: nowMs, stale: false }),
      close: () => {},
    },
    slackOAuthManager: { getStatus: () => ({ active: false }) },
    server: {},
  });
}

function assertRoleAlreadyBoundPayload(payload, expected, { fullSecretConvId = '' } = {}) {
  assert.equal(payload?.ok, false);
  assert.equal(payload?.code, 'ROLE_ALREADY_BOUND');
  assert.equal(payload?.errorCode, 'ROLE_ALREADY_BOUND');
  assert.notEqual(payload?.code, 'CONTROL_ALREADY_BOUND');
  const serialized = JSON.stringify(payload);
  assert.equal(serialized.includes('CONTROL_ALREADY_BOUND'), false, 'must not expose legacy CONTROL_ALREADY_BOUND alias');
  assert.equal(typeof payload?.error, 'string');
  assert.ok(payload.error.length > 0, 'error message must be non-empty');
  if (expected.role !== undefined) assert.equal(payload.role, expected.role);
  if (expected.subscriptionId !== undefined) assert.equal(payload.subscriptionId, expected.subscriptionId);
  if (expected.boundNodeId !== undefined) assert.equal(payload.boundNodeId, expected.boundNodeId);
  if (expected.boundHostId !== undefined) assert.equal(payload.boundHostId, expected.boundHostId);
  if (expected.boundWindow !== undefined) assert.equal(payload.boundWindow, expected.boundWindow);
  if (fullSecretConvId) {
    assert.equal(
      serialized.includes(fullSecretConvId),
      false,
      `payload must never leak full conversationId (${fullSecretConvId})`
    );
  }
}

function seedClusterFixture(t, { customBindings = {} } = {}) {
  const rootDir = makeTmpDir(t);
  const centerDir = path.join(rootDir, 'center');
  const nodeADir = path.join(rootDir, 'node-a');
  const nodeBDir = path.join(rootDir, 'node-b');
  for (const d of [centerDir, nodeADir, nodeBDir]) fs.mkdirSync(d, { recursive: true });

  const center = loadOrCreateNodeIdentity(centerDir);
  const nodeA = loadOrCreateNodeIdentity(nodeADir);
  const nodeB = loadOrCreateNodeIdentity(nodeBDir);
  const clusterId = 'cluster-per-role-guard';

  const db = new DispatchDb(path.join(centerDir, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId });
  const nowMs = Date.now();
  insertPeer(db.conn, nodeA, clusterId, 'Node A', nowMs);
  insertPeer(db.conn, nodeB, clusterId, 'Node B', nowMs + 1);

  const cfgPath = path.join(centerDir, 'config.json');
  const repoLocalPath = path.join(rootDir, 'repos', 'alpha');
  const ctrlOverrides = customBindings.control || {};
  const judgeOverrides = customBindings.judge || {};
  const customOverrides = customBindings.custom || {};
  const plannerOverrides = customBindings.planner || {};

  const cfg = normalizeConfig({
    version: 1,
    dispatchEnabled: true,
    channelAccounts: [{ id: 'slack-main', provider: 'slack', label: 'Main Slack', workspaceId: 'T1', botId: 'B1' }],
    repos: [
      { id: `repo:${SCOPE_ALPHA}`, scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', localPath: repoLocalPath, enabled: true },
    ],
    subscriptions: [
      {
        id: 'sub:alpha:control',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        routeMode: 'per-role',
        nodeId: center.nodeId,
        hostId: 'antigravity',
        conversationId: 'conv-ctrl-secret-full-id-9999',
        enabled: true,
        humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-main', channelId: 'C_ALPHA', channelName: 'ctrl-alpha' },
        ...ctrlOverrides,
      },
      {
        id: 'sub:alpha:judge',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Judge',
        unit: 'Judge',
        role: 'judge',
        routeMode: 'per-role',
        nodeId: nodeA.nodeId,
        hostId: 'codex',
        conversationId: 'conv-judge-secret-full-id-8888',
        enabled: true,
        ...judgeOverrides,
      },
      {
        id: 'sub:alpha:custom',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'CustomVerifier',
        unit: 'Verifier',
        role: 'custom',
        routeMode: 'per-role',
        nodeId: nodeA.nodeId,
        hostId: 'codex',
        conversationId: 'conv-custom-secret-full-id-7777',
        enabled: true,
        ...customOverrides,
      },
      {
        id: 'sub:alpha:planner',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Planner',
        unit: 'Planner',
        role: 'planner',
        routeMode: 'ephemeral',
        enabled: true,
        ...plannerOverrides,
      },
      {
        id: 'sub:alpha:worker',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'WorkerPool',
        unit: 'Worker',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        poolMembers: [
          { memberId: 'w-a', unit: 'Worker-A', windowMode: 'bound', nodeId: nodeA.nodeId, hostId: 'codex', conversationId: '', enabled: true },
          { memberId: 'w-b', unit: 'Worker-B', windowMode: 'bound', nodeId: nodeB.nodeId, hostId: 'antigravity', conversationId: 'conv-worker-b-existing', enabled: true },
        ],
      },
    ],
  });
  saveConfig(cfg, cfgPath);
  return { rootDir, centerDir, cfgPath, db, center, nodeA, nodeB, clusterId };
}

function seedPendingRecord(db, rec, nowMs = Date.now()) {
  const prev = db.getKv(PENDING_REBINDS_KV_KEY, {}) || {};
  const bucketKey = buildPendingRebindBucketKey(rec.subscriptionId, rec.memberId || '');
  db.setKv(PENDING_REBINDS_KV_KEY, { ...prev, [bucketKey]: rec }, nowMs);
  return bucketKey;
}

function runMcpStdioClient(t, dataDir, extraEnv = {}) {
  const child = spawn(process.execPath, [MCP_SERVER_PATH], {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdoutBuf = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  t.after(() => {
    for (const entry of pending.values()) entry({ error: { message: 'client closed' } });
    pending.clear();
    if (!child.killed) child.kill('SIGTERM');
  });
  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP RPC timeout: ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  return { rpc, child };
}

function runCliSubprocess(args, dataDir, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', BIN_DISPATCH, ...args], {
      env: {
        ...process.env,
        GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
        GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('contract: src/shared/role-bind-guard.mjs exports required pure guard functions', async () => {
  const mod = await import(GUARD_MOD_URL);
  assert.equal(typeof mod.isPerRoleOverwriteBlocked, 'function');
  assert.equal(typeof mod.assertNoPerRoleDisplacement, 'function');
  assert.equal(typeof mod.assertPerRoleSaveAllowed, 'function');
});

test('AC-1: per-role unbind clears conversationId/nodeId/hostId across all helpers and self-heals dirty empty bindings', async (t) => {
  const { centerDir, cfgPath, db, center, nodeA, nodeB, clusterId } = seedClusterFixture(t);
  const srv = await createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    configPath: cfgPath,
    centerHostId: 'antigravity',
  });
  t.after(() => srv.close());

  // 1a. bindConversation forces empty nodeId/hostId on per-role unbind even when caller passes them
  const rawCfg = readDiskConfig(cfgPath);
  const unboundJudgeRes = bindConversation(rawCfg, {
    subscriptionId: 'sub:alpha:judge',
    windowMode: 'unbind',
    nodeId: nodeA.nodeId,
    hostId: 'codex',
  });
  assert.equal(unboundJudgeRes.subscription.conversationId, '');
  assert.equal(unboundJudgeRes.subscription.nodeId, '');
  assert.equal(unboundJudgeRes.subscription.hostId, '');
  assert.equal(unboundJudgeRes.subscription.routeMode, 'per-role');

  // 1b. computeNormalizedBindTarget emits empty bindScopePatch and treats dirty empty convId as non-noop
  const dirtyJudge = {
    ...findSub(rawCfg, 'sub:alpha:judge'),
    conversationId: '',
    nodeId: nodeA.nodeId,
    hostId: 'codex',
  };
  const dirtyNorm = computeNormalizedBindTarget({
    existingSub: dirtyJudge,
    existingMember: null,
    windowMode: 'unbind',
    conversationId: '',
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    senderNodeId: nodeB.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
  });
  assert.deepEqual(dirtyNorm.bindScopePatch, { nodeId: '', hostId: '' });
  assert.equal(dirtyNorm.isNoop, false, 'dirty empty convId with stale nodeId/hostId must not be noop');

  const cleanJudge = { ...dirtyJudge, nodeId: '', hostId: '' };
  const cleanNorm = computeNormalizedBindTarget({
    existingSub: cleanJudge,
    existingMember: null,
    windowMode: 'unbind',
    conversationId: '',
    senderNodeId: nodeB.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
  });
  assert.deepEqual(cleanNorm.bindScopePatch, { nodeId: '', hostId: '' });
  assert.equal(cleanNorm.isNoop, true, 'already clean unbound per-role should be noop');

  // 1c. buildScopePatchForPendingRecord returns empty scope patch for per-role unbind even if remote-owned
  const patch = buildScopePatchForPendingRecord(
    { windowMode: 'unbind', targetNodeId: nodeA.nodeId, targetHostId: 'codex' },
    findSub(rawCfg, 'sub:alpha:judge'),
    null,
    center.nodeId
  );
  assert.deepEqual(patch, { nodeId: '', hostId: '' });

  // 1d. Remote online nodeA explicitly unbinds Center-owned Control (exempt from CONTROL_ROLE_PROTECTED)
  const ctrlUnbind = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    subscriptionId: 'sub:alpha:control',
    windowMode: 'unbind',
  });
  assert.equal(ctrlUnbind.status, 200);
  assert.equal(ctrlUnbind.body.ok, true);
  assert.equal(ctrlUnbind.body.noop, false);
  const ctrlAfter = findSub(readDiskConfig(cfgPath), 'sub:alpha:control');
  assert.equal(ctrlAfter.conversationId, '');
  assert.equal(ctrlAfter.nodeId, '');
  assert.equal(ctrlAfter.hostId, '');
  assert.equal(ctrlAfter.routeMode, 'per-role');
  const ctrlBindEvt = getBindEventRecord(db, { subscriptionId: 'sub:alpha:control' });
  assert.equal(String(ctrlBindEvt?.nodeId || ''), '', 'recordBindEvent must not fall back to centerNodeId on per-role unbind');
  assert.equal(String(ctrlBindEvt?.hostId || ''), '', 'recordBindEvent must not fall back to centerHostId on per-role unbind');

  // AC-3 check: unbound Control fails reply gate with CONTROL_WINDOW_REQUIRED
  const gateAfterUnbind = evaluateControlReplyWindowGate({
    subFound: true,
    requiresControlGate: true,
    authSub: ctrlAfter,
    callerConvId: 'conv-ctrl-secret-full-id-9999',
    localNodeId: center.nodeId,
    localHostId: 'antigravity',
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
  });
  assert.equal(gateAfterUnbind.allowed, false);
  assert.equal(gateAfterUnbind.code, 'CONTROL_WINDOW_REQUIRED');

  // After unbind, nodeA can bind Control cleanly
  const ctrlRebindA = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    subscriptionId: 'sub:alpha:control',
    conversationId: 'conv-node-a-ctrl-new',
    windowMode: 'bound',
  });
  assert.equal(ctrlRebindA.status, 200);
  const ctrlBoundA = findSub(readDiskConfig(cfgPath), 'sub:alpha:control');
  assert.equal(ctrlBoundA.nodeId, nodeA.nodeId);
  assert.equal(ctrlBoundA.hostId, 'codex');
  assert.equal(ctrlBoundA.conversationId, 'conv-node-a-ctrl-new');

  // 1e. Remote nodeB unbinds nodeA-owned Judge and custom per-role role, clearing all 3 fields and emitted event scope
  const published = [];
  const fakeEvents = { publish: (evt) => published.push(evt) };
  const judgeUnbindRes = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:judge',
    windowMode: 'unbind',
    nodeId: nodeB.nodeId,
    hostId: 'antigravity',
    senderNodeId: nodeB.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    events: fakeEvents,
    emitSignal: false,
    dataDir: centerDir,
  });
  assert.equal(judgeUnbindRes.ok, true);
  assert.equal(judgeUnbindRes.pending, false);
  const judgeAfter = findSub(readDiskConfig(cfgPath), 'sub:alpha:judge');
  assert.equal(judgeAfter.conversationId, '');
  assert.equal(judgeAfter.nodeId, '');
  assert.equal(judgeAfter.hostId, '');
  const unbindEvt = published.find((e) => e.type === 'binding_updated' && e.data?.subscriptionId === 'sub:alpha:judge');
  assert.ok(unbindEvt, 'expected binding_updated event on judge unbind');
  assert.equal(unbindEvt.data.nodeId, '');
  assert.equal(unbindEvt.data.hostId, '');

  const customUnbind = await signedPost(srv, center, nodeB, '/v1/roles/bind', {
    nodeId: nodeB.nodeId,
    subscriptionId: 'sub:alpha:custom',
    windowMode: 'unbind',
  });
  assert.equal(customUnbind.status, 200);
  const customAfter = findSub(readDiskConfig(cfgPath), 'sub:alpha:custom');
  assert.equal(customAfter.conversationId, '');
  assert.equal(customAfter.nodeId, '');
  assert.equal(customAfter.hostId, '');

  // 1f. Self-heal historical empty convId with stale nodeId/hostId
  const cfgHeal = readDiskConfig(cfgPath);
  const healSub = findSub(cfgHeal, 'sub:alpha:judge');
  healSub.conversationId = '';
  healSub.nodeId = nodeA.nodeId;
  healSub.hostId = 'codex';
  saveConfig(cfgHeal, cfgPath);

  const healRes = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:judge',
    windowMode: 'unbind',
    senderNodeId: nodeB.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
  });
  assert.equal(healRes.noop, false);
  const healed = findSub(readDiskConfig(cfgPath), 'sub:alpha:judge');
  assert.equal(healed.nodeId, '');
  assert.equal(healed.hostId, '');
});

test('AC-1: busy per-role unbind queues pendingRebind; non-owner can cancel/apply Control unbind clearing 3 fields, while non-unbind remains 403', async (t) => {
  const { cfgPath, db, center, nodeA, clusterId } = seedClusterFixture(t);
  const srv = await createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    configPath: cfgPath,
    centerHostId: 'antigravity',
  });
  t.after(() => srv.close());

  db.acquireOccupancy({
    memberId: 'ctrl-slot',
    subscriptionId: 'sub:alpha:control',
    scopeKey: SCOPE_ALPHA,
    repo: 'acme/alpha',
    number: 313,
    slot: 'default',
    unit: 'Control',
    conversationId: 'conv-ctrl-secret-full-id-9999',
  });

  // Queue unbind from remote nodeA
  const q1 = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    subscriptionId: 'sub:alpha:control',
    windowMode: 'unbind',
  });
  assert.equal(q1.status, 200);
  assert.equal(q1.body.pending, true);
  assert.equal(q1.body.pendingRebind?.windowMode, 'unbind');
  assert.equal(findSub(readDiskConfig(cfgPath), 'sub:alpha:control').conversationId, 'conv-ctrl-secret-full-id-9999');

  // Non-owner can cancel queued unbind on Control
  const cancelRes = await signedPost(srv, center, nodeA, '/v1/roles/pending-rebind', {
    action: 'cancel',
    subscriptionId: 'sub:alpha:control',
    expectedRevision: q1.body.pendingRebind.revision,
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.body.cancelled, true);

  // Re-queue unbind and force-apply from non-owner nodeA: clears all 3 fields
  const q2 = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    subscriptionId: 'sub:alpha:control',
    windowMode: 'unbind',
  });
  assert.equal(q2.status, 200);
  assert.equal(q2.body.pending, true);
  const applyRes = await signedPost(srv, center, nodeA, '/v1/roles/pending-rebind', {
    action: 'apply',
    subscriptionId: 'sub:alpha:control',
    expectedRevision: q2.body.pendingRebind.revision,
  });
  assert.equal(applyRes.status, 200);
  assert.equal(applyRes.body.applied, true);
  const afterApply = findSub(readDiskConfig(cfgPath), 'sub:alpha:control');
  assert.equal(afterApply.conversationId, '');
  assert.equal(afterApply.nodeId, '');
  assert.equal(afterApply.hostId, '');
  const applyEvt = getBindEventRecord(db, { subscriptionId: 'sub:alpha:control' });
  assert.equal(String(applyEvt?.nodeId || ''), '');
  assert.equal(String(applyEvt?.hostId || ''), '');

  // Contrast: non-unbind pendingRebind on Center-owned bound Control still returns 403 CONTROL_ROLE_PROTECTED for remote nodeA
  const cfgRestore = readDiskConfig(cfgPath);
  Object.assign(findSub(cfgRestore, 'sub:alpha:control'), {
    nodeId: center.nodeId,
    hostId: 'antigravity',
    conversationId: 'conv-ctrl-secret-full-id-9999',
  });
  saveConfig(cfgRestore, cfgPath);

  seedPendingRecord(db, {
    subscriptionId: 'sub:alpha:control',
    memberId: '',
    scopeKey: SCOPE_ALPHA,
    targetNodeId: center.nodeId,
    targetHostId: 'antigravity',
    targetConversationId: 'conv-ctrl-other-queued',
    windowMode: 'bound',
    requestedByNodeId: center.nodeId,
    requestedByHostId: 'antigravity',
    requestedAtMs: Date.now(),
    revision: 9,
    reason: 'legacy queued bound',
  });
  for (const action of ['cancel', 'apply']) {
    const blocked = await signedPost(srv, center, nodeA, '/v1/roles/pending-rebind', {
      action,
      subscriptionId: 'sub:alpha:control',
      expectedRevision: 9,
    });
    assert.equal(blocked.status, 403, `non-owner ${action} on non-unbind Control pendingRebind must be 403`);
    assert.equal(blocked.body.code, 'CONTROL_ROLE_PROTECTED');
  }
});

test('AC-2: cross-node/cross-host/different-window/ephemeral binds return 409 ROLE_ALREADY_BOUND with Anti-Oracle redaction and zero side effects', async (t) => {
  const { cfgPath, db, center, nodeA, nodeB, clusterId } = seedClusterFixture(t);
  const srv = await createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    configPath: cfgPath,
    centerHostId: 'antigravity',
  });
  t.after(() => srv.close());

  const cfgBefore = fs.readFileSync(cfgPath, 'utf8');
  db.acquireOccupancy({
    memberId: 'ctrl-busy',
    subscriptionId: 'sub:alpha:control',
    scopeKey: SCOPE_ALPHA,
    repo: 'acme/alpha',
    number: 50,
    slot: 'default',
    unit: 'Control',
    conversationId: 'conv-ctrl-secret-full-id-9999',
  });

  // Pre-seed nonce owned by nodeB to confirm ROLE_ALREADY_BOUND fires before NONCE_OWNERSHIP_CONFLICT
  const foreignNonce = 'nonce_owned_by_b_guard';
  recordIdentifyNonce(db, foreignNonce, {
    conversationId: 'conv-b-original',
    hostId: 'codex',
    nodeId: nodeB.nodeId,
  }, { ownerNodeId: nodeB.nodeId, enforceOwnership: true });

  // 2a. Cross-node bound on Control via /v1/roles/bind and /v1/handshakes/bind
  for (const reqPath of ['/v1/roles/bind', '/v1/handshakes/bind']) {
    const res = await signedPost(srv, center, nodeA, reqPath, {
      nodeId: nodeA.nodeId,
      hostId: 'codex',
      subscriptionId: 'sub:alpha:control',
      conversationId: 'conv-intruder-a',
      windowMode: 'bound',
      expectedRevision: 999,
      ...(reqPath === '/v1/handshakes/bind' ? { nonce: foreignNonce } : {}),
    });
    assert.equal(res.status, 409, `${reqPath} must return 409`);
    assertRoleAlreadyBoundPayload(
      res.body,
      {
        role: 'control',
        subscriptionId: 'sub:alpha:control',
        boundNodeId: center.nodeId,
        boundHostId: 'antigravity',
        boundWindow: '',
      },
      { fullSecretConvId: 'conv-ctrl-secret-full-id-9999' }
    );
  }

  // Fresh nonce must NOT be recorded on rejected handshake bind
  const freshNonce = 'nonce_fresh_must_not_save';
  const freshBind = await signedPost(srv, center, nodeA, '/v1/handshakes/bind', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    subscriptionId: 'sub:alpha:control',
    conversationId: 'conv-intruder-a',
    windowMode: 'bound',
    nonce: freshNonce,
  });
  assert.equal(freshBind.status, 409);
  assert.equal(getIdentifyNonceResult(db, freshNonce), null);
  assert.equal(getIdentifyNonceResult(db, foreignNonce)?.nodeId, nodeB.nodeId);
  assert.equal(getPendingRebind(db, { subscriptionId: 'sub:alpha:control' }), null);

  // 2b. Validation order + zero beforeBusyCheck side effects via executeBindWithPendingRebind
  let beforeBusyCalled = 0;
  await assert.rejects(
    () =>
      executeBindWithPendingRebind({
        db,
        configPath: cfgPath,
        subscriptionId: 'sub:alpha:control',
        conversationId: 'conv-intruder-a',
        windowMode: 'bound',
        nodeId: nodeA.nodeId,
        hostId: 'codex',
        senderNodeId: nodeA.nodeId,
        centerNodeId: center.nodeId,
        centerHostId: 'antigravity',
        nonce: foreignNonce,
        allowNonce: true,
        expectedRevision: 777,
        beforeBusyCheck: () => {
          beforeBusyCalled += 1;
        },
        emitSignal: false,
      }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'ROLE_ALREADY_BOUND');
      assert.equal(err.boundWindow, '');
      assert.equal(String(err.message).includes('conv-ctrl-secret-full-id-9999'), false);
      return true;
    }
  );
  assert.equal(beforeBusyCalled, 0, 'beforeBusyCheck must not run when ROLE_ALREADY_BOUND rejects');

  // 2c. Same-node different-window & different-host return 8-char boundWindow prefix
  const diffWin = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    subscriptionId: 'sub:alpha:judge',
    conversationId: 'conv-judge-other',
    windowMode: 'bound',
  });
  assert.equal(diffWin.status, 409);
  assertRoleAlreadyBoundPayload(
    diffWin.body,
    {
      role: 'judge',
      subscriptionId: 'sub:alpha:judge',
      boundNodeId: nodeA.nodeId,
      boundHostId: 'codex',
      boundWindow: 'conv-jud',
    },
    { fullSecretConvId: 'conv-judge-secret-full-id-8888' }
  );

  const diffHost = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    hostId: 'antigravity',
    subscriptionId: 'sub:alpha:judge',
    conversationId: 'conv-judge-secret-full-id-8888',
    windowMode: 'bound',
  });
  assert.equal(diffHost.status, 409);
  assertRoleAlreadyBoundPayload(
    diffHost.body,
    {
      role: 'judge',
      subscriptionId: 'sub:alpha:judge',
      boundNodeId: nodeA.nodeId,
      boundHostId: 'codex',
      boundWindow: 'conv-jud',
    },
    { fullSecretConvId: 'conv-judge-secret-full-id-8888' }
  );

  // 2d. Direct ephemeral switch on bound per-role (Control, Judge, custom) rejected with 409 ROLE_ALREADY_BOUND
  for (const [subId, role, owner, ownerHost, secretConv, caller] of [
    ['sub:alpha:control', 'control', center.nodeId, 'antigravity', 'conv-ctrl-secret-full-id-9999', nodeA],
    ['sub:alpha:judge', 'judge', nodeA.nodeId, 'codex', 'conv-judge-secret-full-id-8888', nodeA],
    ['sub:alpha:custom', 'custom', nodeA.nodeId, 'codex', 'conv-custom-secret-full-id-7777', nodeB],
  ]) {
    const ephRes = await signedPost(srv, center, caller, '/v1/roles/bind', {
      nodeId: caller.nodeId,
      subscriptionId: subId,
      windowMode: 'ephemeral',
    });
    assert.equal(ephRes.status, 409, `ephemeral on bound ${subId} must return 409`);
    assertRoleAlreadyBoundPayload(
      ephRes.body,
      {
        role,
        subscriptionId: subId,
        boundNodeId: owner,
        boundHostId: ownerHost,
        boundWindow: caller.nodeId === owner ? secretConv.slice(0, 8) : '',
      },
      { fullSecretConvId: secretConv }
    );
  }
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), cfgBefore, 'config must remain untouched after rejected binds');

  // 2e. Standalone single-machine mode: same-machine different-window returns 8-char prefix
  const standaloneDir = makeTmpDir(t, 'gtd-standalone-guard-');
  const standaloneDb = new DispatchDb(path.join(standaloneDir, 'dispatch.db'));
  t.after(() => standaloneDb.close());
  const standaloneCfgPath = path.join(standaloneDir, 'config.json');
  saveConfig(
    normalizeConfig({
      version: 1,
      repos: [{ id: `repo:${SCOPE_ALPHA}`, scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', localPath: path.join(standaloneDir, 'repo'), enabled: true }],
      subscriptions: [{
        id: 'sub:alpha:judge',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Judge',
        unit: 'Judge',
        role: 'judge',
        routeMode: 'per-role',
        nodeId: '',
        hostId: 'antigravity',
        conversationId: 'conv-local-solo-1234',
        enabled: true,
      }],
    }),
    standaloneCfgPath
  );
  await assert.rejects(
    () =>
      executeBindWithPendingRebind({
        db: standaloneDb,
        configPath: standaloneCfgPath,
        subscriptionId: 'sub:alpha:judge',
        conversationId: 'conv-local-other-5678',
        windowMode: 'bound',
        hostId: 'antigravity',
        centerNodeId: '',
        centerHostId: 'antigravity',
        emitSignal: false,
      }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'ROLE_ALREADY_BOUND');
      assert.equal(err.boundWindow, 'conv-loc');
      return true;
    }
  );
});

test('AC-2: displacement guard rejects binding another role/pool member onto an already-bound per-role conversation (case-insensitive hostId & legacy empty scope)', async (t) => {
  const { cfgPath, db, center, nodeA, clusterId } = seedClusterFixture(t);
  assert.equal(
    isSameTargetScope({ nodeId: nodeA.nodeId, hostId: 'Codex' }, { nodeId: nodeA.nodeId, hostId: 'codex' }),
    true
  );

  // Direct displaceConflictingBindings refuses to silently clear bound per-role sub
  const cfgObj = readDiskConfig(cfgPath);
  assert.throws(
    () =>
      displaceConflictingBindings(cfgObj.subscriptions, {
        targetSubId: 'sub:alpha:worker',
        targetMemberId: 'w-a',
        conversationId: 'conv-judge-secret-full-id-8888',
        nodeId: nodeA.nodeId,
        hostId: 'Codex',
        centerNodeId: center.nodeId,
        centerHostId: 'antigravity',
      }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'ROLE_ALREADY_BOUND');
      assert.equal(err.subscriptionId, 'sub:alpha:judge');
      assert.equal(err.role, 'judge');
      return true;
    }
  );
  assert.equal(findSub(cfgObj, 'sub:alpha:judge').conversationId, 'conv-judge-secret-full-id-8888');

  // HTTP POST /v1/roles/bind binding pool member w-a onto Judge's window returns 409 ROLE_ALREADY_BOUND
  const srv = await createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    configPath: cfgPath,
    centerHostId: 'antigravity',
  });
  t.after(() => srv.close());
  const clashRes = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    subscriptionId: 'sub:alpha:worker',
    memberId: 'w-a',
    conversationId: 'conv-judge-secret-full-id-8888',
    windowMode: 'bound',
  });
  assert.equal(clashRes.status, 409);
  assertRoleAlreadyBoundPayload(
    clashRes.body,
    {
      role: 'judge',
      subscriptionId: 'sub:alpha:judge',
      boundNodeId: nodeA.nodeId,
      boundHostId: 'codex',
      boundWindow: 'conv-jud',
    },
    { fullSecretConvId: 'conv-judge-secret-full-id-8888' }
  );
  const afterCfg = readDiskConfig(cfgPath);
  assert.equal(findSub(afterCfg, 'sub:alpha:judge').conversationId, 'conv-judge-secret-full-id-8888');
  assert.equal(
    findSub(afterCfg, 'sub:alpha:worker').poolMembers.find((m) => m.memberId === 'w-a').conversationId,
    ''
  );

  // Legacy empty nodeId/hostId on Center-bound Control must still block displacement when caller passes explicit Center scope
  const legacyCfg = readDiskConfig(cfgPath);
  const ctrl = findSub(legacyCfg, 'sub:alpha:control');
  ctrl.nodeId = '';
  ctrl.hostId = '';
  ctrl.conversationId = 'conv-ctrl-legacy-center';
  saveConfig(legacyCfg, cfgPath);

  await assert.rejects(
    () =>
      executeBindWithPendingRebind({
        db,
        configPath: cfgPath,
        subscriptionId: 'sub:alpha:worker',
        memberId: 'w-a',
        conversationId: 'conv-ctrl-legacy-center',
        windowMode: 'bound',
        nodeId: center.nodeId,
        hostId: 'antigravity',
        senderNodeId: center.nodeId,
        centerNodeId: center.nodeId,
        centerHostId: 'antigravity',
        emitSignal: false,
      }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'ROLE_ALREADY_BOUND');
      assert.equal(err.subscriptionId, 'sub:alpha:control');
      assert.equal(err.role, 'control');
      return true;
    }
  );
});

test('AC-2 & AC-3: all 3 save endpoints block per-role binding/routeMode edits with 409 ROLE_ALREADY_BOUND, preserve CONTROL_ROLE_PROTECTED/USE_ROLE_BIND_API, and allow non-binding edits', async (t) => {
  const { centerDir, cfgPath, db, center, nodeA, clusterId } = seedClusterFixture(t);
  useIsolatedDataDir(t, centerDir);
  const srv = await createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    configPath: cfgPath,
    centerHostId: 'antigravity',
  });
  t.after(() => srv.close());

  const hostAdapter = getHostAdapter('antigravity');
  const roleHandlers = new Map();
  registerRoleActions((name, def, handler) => roleHandlers.set(name, { def, handler }), {
    hostAdapter,
    stateRuntime: makeFakeStateRuntime(hostAdapter),
  });

  // 1. prepareSubscriptionForSave / POST /v1/subscriptions/save
  for (const patch of [
    { routeMode: 'ephemeral' },
    { routeMode: 'pool' },
    { conversationId: 'conv-other-save' },
    { nodeId: nodeA.nodeId },
    { hostId: 'codex' },
  ]) {
    const r = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
      subscription: {
        id: 'sub:alpha:control',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        unit: 'Control',
        role: 'control',
        ...patch,
      },
    });
    assert.equal(r.status, 409, `save control with ${JSON.stringify(patch)} must return 409`);
    assertRoleAlreadyBoundPayload(
      r.body,
      {
        role: 'control',
        subscriptionId: 'sub:alpha:control',
        boundNodeId: center.nodeId,
        boundHostId: 'antigravity',
        boundWindow: '',
      },
      { fullSecretConvId: 'conv-ctrl-secret-full-id-9999' }
    );
  }

  // Non-owner Control disable / role change / delete / preset replaceExisting remain 403 CONTROL_ROLE_PROTECTED
  for (const patch of [{ enabled: false }, { role: 'planner' }]) {
    const r = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
      subscription: { id: 'sub:alpha:control', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', unit: 'Control', ...patch },
    });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'CONTROL_ROLE_PROTECTED');
  }
  const delCtrl = await signedPost(srv, center, nodeA, '/v1/subscriptions/delete', { subscriptionId: 'sub:alpha:control' });
  assert.equal(delCtrl.status, 403);
  assert.equal(delCtrl.body.code, 'CONTROL_ROLE_PROTECTED');
  const presetCtrl = await signedPost(srv, center, nodeA, '/v1/repos/preset', {
    scopeKey: SCOPE_ALPHA,
    preset: 'simple',
    replaceExisting: true,
  });
  assert.equal(presetCtrl.status, 403);
  assert.equal(presetCtrl.body.code, 'CONTROL_ROLE_PROTECTED');

  // Pool member binding change via save remains 409 USE_ROLE_BIND_API
  const poolSave = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:worker',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'pool',
      poolMembers: [
        { memberId: 'w-a', unit: 'Worker-A', windowMode: 'bound', nodeId: nodeA.nodeId, hostId: 'codex', conversationId: '' },
        { memberId: 'w-b', unit: 'Worker-B', windowMode: 'bound', nodeId: nodeA.nodeId, hostId: 'codex', conversationId: 'conv-worker-b-existing' },
      ],
    },
  });
  assert.equal(poolSave.status, 409);
  assert.equal(poolSave.body.code, 'USE_ROLE_BIND_API');

  // Direct unit check on prepareSubscriptionForSave for Judge routeMode change
  assert.throws(
    () =>
      prepareSubscriptionForSave(
        db.conn,
        readDiskConfig(cfgPath),
        { id: 'sub:alpha:judge', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', unit: 'Judge', role: 'judge', routeMode: 'ephemeral' },
        nodeA.nodeId,
        center.nodeId
      ),
    (err) => err.status === 409 && err.code === 'ROLE_ALREADY_BOUND'
  );

  // 2. Local ui_save_subscription returns structured ROLE_ALREADY_BOUND (does not throw raw Error)
  for (const patch of [{ routeMode: 'ephemeral' }, { conversationId: 'conv-ui-save' }, { nodeId: center.nodeId }, { hostId: 'antigravity' }]) {
    const uiRes = await roleHandlers.get('ui_save_subscription').handler(
      {
        subscription: { ...findSub(readDiskConfig(cfgPath), 'sub:alpha:judge'), ...patch },
        syncMissingLabels: false,
      },
      {}
    );
    assert.equal(uiRes?.isError, undefined, 'ui_save_subscription must return structured error payload instead of throwing');
    assertRoleAlreadyBoundPayload(
      uiRes?.structuredContent,
      {
        role: 'judge',
        subscriptionId: 'sub:alpha:judge',
        boundNodeId: nodeA.nodeId,
        boundHostId: 'codex',
        boundWindow: '',
      },
      { fullSecretConvId: 'conv-judge-secret-full-id-8888' }
    );
  }

  // 3. CLI opUpsertRole throws 409 ROLE_ALREADY_BOUND on routeMode/conversationId/nodeId/hostId change
  for (const patch of [{ routeMode: 'ephemeral' }, { conversationId: 'conv-cli-save' }, { nodeId: center.nodeId }, { hostId: 'antigravity' }]) {
    assert.throws(
      () =>
        opUpsertRole(
          readDiskConfig(cfgPath),
          { id: 'sub:alpha:judge', repo: 'acme/alpha', unit: 'Judge', ...patch },
          { configPath: cfgPath }
        ),
      (err) => err.status === 409 && err.code === 'ROLE_ALREADY_BOUND'
    );
  }

  // Non-binding field edits succeed on all 3 endpoints
  const httpNonBind = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:judge',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Judge',
      role: 'judge',
      description: 'Updated via HTTP',
      model: 'pro',
    },
  });
  assert.equal(httpNonBind.status, 200);

  const uiNonBind = await roleHandlers.get('ui_save_subscription').handler(
    {
      subscription: { ...findSub(readDiskConfig(cfgPath), 'sub:alpha:judge'), description: 'Updated via UI', cooldownSec: 42 },
      syncMissingLabels: false,
    },
    {}
  );
  assert.equal(uiNonBind?.structuredContent?.subscription?.description, 'Updated via UI');

  const cliNonBind = opUpsertRole(
    readDiskConfig(cfgPath),
    { id: 'sub:alpha:judge', repo: 'acme/alpha', unit: 'Judge', description: 'Updated via CLI', name: 'Judge-Renamed' },
    { configPath: cfgPath }
  );
  assert.equal(cliNonBind.subscription.description, 'Updated via CLI');
  assert.equal(cliNonBind.subscription.conversationId, 'conv-judge-secret-full-id-8888');
});

test('AC-2: all 4 transport chains preserve ROLE_ALREADY_BOUND and allowlist fields without leaking secrets or emitting handshake signals', async (t) => {
  const { centerDir, cfgPath, db, center, nodeA, clusterId } = seedClusterFixture(t);
  useIsolatedDataDir(t, centerDir);
  const hostAdapter = getHostAdapter('antigravity');
  const roleHandlers = new Map();
  registerRoleActions((name, def, handler) => roleHandlers.set(name, { def, handler }), {
    hostAdapter,
    stateRuntime: makeFakeStateRuntime(hostAdapter),
  });

  // Chain 1: HTTP failRoute preserves errorCode + allowlist fields and strips non-allowlisted extras
  const routeErr = Object.assign(new Error('Role already bound'), {
    status: 409,
    code: 'ROLE_ALREADY_BOUND',
    role: 'judge',
    subscriptionId: 'sub:alpha:judge',
    boundNodeId: nodeA.nodeId,
    boundHostId: 'codex',
    boundWindow: '',
    extraSecret: 'must-be-dropped',
  });
  const failed = failRoute(routeErr, cfgPath);
  assert.equal(failed.status, 409);
  assertRoleAlreadyBoundPayload(failed.body, {
    role: 'judge',
    subscriptionId: 'sub:alpha:judge',
    boundNodeId: nodeA.nodeId,
    boundHostId: 'codex',
    boundWindow: '',
  });
  assert.equal('extraSecret' in failed.body, false);

  // Chain 2: Thin Client buildThinClientErrorResponse + createControlClientMutations + handlers
  const thinErrPayload = {
    ok: false,
    code: 'ROLE_ALREADY_BOUND',
    errorCode: 'ROLE_ALREADY_BOUND',
    error: 'Role is already bound on another node',
    role: 'control',
    subscriptionId: 'sub:alpha:control',
    boundNodeId: center.nodeId,
    boundHostId: 'antigravity',
    boundWindow: '',
    internalLeak: 'strip-me',
  };
  const thinClientErr = Object.assign(new Error(thinErrPayload.error), {
    code: 'ROLE_ALREADY_BOUND',
    status: 409,
    body: thinErrPayload,
  });
  const thinToolRes = buildThinClientErrorResponse('ui_bind_conversation', thinClientErr);
  assertRoleAlreadyBoundPayload(thinToolRes.structuredContent, {
    role: 'control',
    subscriptionId: 'sub:alpha:control',
    boundNodeId: center.nodeId,
    boundHostId: 'antigravity',
    boundWindow: '',
  });
  assert.equal('internalLeak' in thinToolRes.structuredContent, false);

  // End-to-end Thin Client -> Center via createControlClientMutations + handleThinClientUiAction + handleThinClientWindowHandshake
  const srv = await createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    configPath: cfgPath,
    centerHostId: 'antigravity',
  });
  t.after(() => srv.close());
  const mutations = createControlClientMutations({
    identity: nodeA,
    cleanCenterNodeId: center.nodeId,
    cleanExpectedFp: center.pubKeyFp,
    getEnvelopeEpoch: () => 1,
    getControlEpoch: () => 1,
    requireControlTarget: () => srv.url,
    isStopped: () => false,
    getConnectionState: () => 'online',
    resolveHostId: () => 'codex',
    commitMutationState: () => {},
  });
  const fakeClient = {
    ...mutations,
    getState: () => ({ connectionState: 'online', directory: { repos: [] } }),
  };
  const thinUiBind = await handleThinClientUiAction({
    action: 'ui_bind_conversation',
    args: { action: 'ui_bind_conversation', params: { subscriptionId: 'sub:alpha:control', windowMode: 'bound', conversationId: 'conv-thin-a' } },
    extra: {},
    cfg: {},
    hostAdapter: getHostAdapter('codex'),
    getActiveThinClient: () => fakeClient,
  });
  assertRoleAlreadyBoundPayload(
    thinUiBind.structuredContent,
    { role: 'control', subscriptionId: 'sub:alpha:control', boundNodeId: center.nodeId, boundHostId: 'antigravity', boundWindow: '' },
    { fullSecretConvId: 'conv-ctrl-secret-full-id-9999' }
  );

  const thinHsBind = await handleThinClientWindowHandshake({
    args: { action: 'bind', subscriptionId: 'sub:alpha:control', conversationId: 'conv-thin-hs', host: 'codex' },
    extra: {},
    cfg: {},
    hostAdapter: getHostAdapter('codex'),
    resolveThinClientState: async () => ({ connectionState: 'online' }),
    getActiveThinClient: () => fakeClient,
  });
  assertRoleAlreadyBoundPayload(
    thinHsBind.structuredContent,
    { role: 'control', subscriptionId: 'sub:alpha:control', boundNodeId: center.nodeId, boundHostId: 'antigravity', boundWindow: '' },
    { fullSecretConvId: 'conv-ctrl-secret-full-id-9999' }
  );

  // Chain 3a: Local ui_bind_conversation returns structured ROLE_ALREADY_BOUND (does not throw)
  const localUiBind = await roleHandlers.get('ui_bind_conversation').handler(
    { subscriptionId: 'sub:alpha:control', conversationId: 'conv-local-other', windowMode: 'bound' },
    {}
  );
  assert.equal(localUiBind?.isError, undefined);
  assertRoleAlreadyBoundPayload(
    localUiBind?.structuredContent,
    { role: 'control', subscriptionId: 'sub:alpha:control', boundNodeId: center.nodeId, boundHostId: 'antigravity', boundWindow: 'conv-ctr' },
    { fullSecretConvId: 'conv-ctrl-secret-full-id-9999' }
  );

  // Chain 3b: Local MCP stdio window_handshake returns structured ROLE_ALREADY_BOUND and emits NO handshake signal
  const seqFile = path.join(centerDir, HANDSHAKE_SIGNAL_FILENAME);
  if (fs.existsSync(seqFile)) fs.unlinkSync(seqFile);
  const mcp = runMcpStdioClient(t, centerDir);
  const initRes = await mcp.rpc(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'sensor-test', version: '1.0.0' },
  });
  assert.ok(initRes.result);
  const hsRes = await mcp.rpc(2, 'tools/call', {
    name: 'window_handshake',
    arguments: {
      action: 'bind',
      subscriptionId: 'sub:alpha:control',
      conversationId: 'conv-mcp-intruder',
      host: 'antigravity',
    },
  });
  assert.equal(hsRes.result?.isError, undefined);
  assertRoleAlreadyBoundPayload(
    hsRes.result?.structuredContent,
    { role: 'control', subscriptionId: 'sub:alpha:control', boundNodeId: center.nodeId, boundHostId: 'antigravity', boundWindow: 'conv-ctr' },
    { fullSecretConvId: 'conv-ctrl-secret-full-id-9999' }
  );
  assert.equal(fs.existsSync(seqFile), false, 'rejected window_handshake must not emit handshake signal');

  // Chain 4: CLI bin/dispatch.mjs exits 1 and outputs JSON with code + allowlist fields
  const cliRes = await runCliSubprocess(
    ['window', 'bind', '--sub', 'sub:alpha:control', '--conversation', 'conv-cli-intruder', '--host', 'antigravity'],
    centerDir
  );
  assert.equal(cliRes.code, 1);
  const cliJson = JSON.parse(cliRes.stderr.trim());
  assert.equal(cliJson.ok, false);
  assert.equal(cliJson.code, 'ROLE_ALREADY_BOUND');
  for (const key of ALLOWLIST_ERROR_KEYS) {
    assert.ok(key in cliJson, `CLI stderr JSON must include allowlist key "${key}"`);
  }
  assert.equal(cliJson.subscriptionId, 'sub:alpha:control');
  assert.equal(cliJson.role, 'control');
  assert.equal(cliJson.boundNodeId, center.nodeId);
  assert.equal(cliJson.boundHostId, 'antigravity');
  assert.equal(cliJson.boundWindow, 'conv-ctr');
  assert.equal(cliRes.stderr.includes('conv-ctrl-secret-full-id-9999'), false);
});

test('AC-2: stale/legacy pending_rebinds are auto-pruned by promotePendingRebind and rejected by applyPendingRebind', async (t) => {
  const { cfgPath, db, center, nodeA, nodeB } = seedClusterFixture(t);

  // Case 1: legacy conflicting bound entry on per-role Judge
  seedPendingRecord(db, {
    subscriptionId: 'sub:alpha:judge',
    memberId: '',
    scopeKey: SCOPE_ALPHA,
    targetNodeId: nodeB.nodeId,
    targetHostId: 'antigravity',
    targetConversationId: 'conv-stale-b',
    windowMode: 'bound',
    requestedByNodeId: nodeB.nodeId,
    requestedByHostId: 'antigravity',
    requestedAtMs: Date.now(),
    revision: 1,
    reason: 'legacy conflicting bound',
  });
  await assert.rejects(
    () =>
      applyPendingRebind({
        db,
        configPath: cfgPath,
        subscriptionId: 'sub:alpha:judge',
        senderNodeId: nodeB.nodeId,
        centerNodeId: center.nodeId,
        centerHostId: 'antigravity',
        expectedRevision: 1,
        emitSignal: false,
      }),
    (err) => err.status === 409 && err.code === 'ROLE_ALREADY_BOUND' && err.boundWindow === ''
  );
  const prunedBound = await promotePendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:judge',
    expectedRevision: 1,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
  });
  assert.equal(prunedBound.promoted, false);
  assert.equal(prunedBound.deferred, false);
  assert.equal(prunedBound.pruned, true);
  assert.equal(prunedBound.reason, 'role_already_bound');
  assert.equal(getPendingRebind(db, { subscriptionId: 'sub:alpha:judge' }), null);
  assert.equal(findSub(readDiskConfig(cfgPath), 'sub:alpha:judge').conversationId, 'conv-judge-secret-full-id-8888');

  // Case 2: legacy ephemeral entry on bound per-role Judge
  seedPendingRecord(db, {
    subscriptionId: 'sub:alpha:judge',
    memberId: '',
    scopeKey: SCOPE_ALPHA,
    targetNodeId: nodeA.nodeId,
    targetHostId: 'codex',
    targetConversationId: '',
    windowMode: 'ephemeral',
    requestedByNodeId: nodeA.nodeId,
    requestedByHostId: 'codex',
    requestedAtMs: Date.now(),
    revision: 2,
    reason: 'legacy ephemeral',
  });
  const prunedEph = await promotePendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:judge',
    expectedRevision: 2,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
  });
  assert.equal(prunedEph.pruned, true);
  assert.equal(prunedEph.reason, 'role_already_bound');
  assert.equal(getPendingRebind(db, { subscriptionId: 'sub:alpha:judge' }), null);

  // Case 3: legacy pool member entry that would displace bound per-role Judge
  seedPendingRecord(db, {
    subscriptionId: 'sub:alpha:worker',
    memberId: 'w-a',
    scopeKey: SCOPE_ALPHA,
    targetNodeId: nodeA.nodeId,
    targetHostId: 'codex',
    targetConversationId: 'conv-judge-secret-full-id-8888',
    windowMode: 'bound',
    requestedByNodeId: nodeA.nodeId,
    requestedByHostId: 'codex',
    requestedAtMs: Date.now(),
    revision: 3,
    reason: 'legacy pool clash with judge',
  });
  await assert.rejects(
    () =>
      applyPendingRebind({
        db,
        configPath: cfgPath,
        subscriptionId: 'sub:alpha:worker',
        memberId: 'w-a',
        senderNodeId: nodeA.nodeId,
        centerNodeId: center.nodeId,
        centerHostId: 'antigravity',
        expectedRevision: 3,
        emitSignal: false,
      }),
    (err) => err.status === 409 && err.code === 'ROLE_ALREADY_BOUND' && err.subscriptionId === 'sub:alpha:judge'
  );
  const prunedClash = await promotePendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:worker',
    memberId: 'w-a',
    expectedRevision: 3,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
  });
  assert.equal(prunedClash.pruned, true);
  assert.equal(prunedClash.reason, 'role_already_bound');
  assert.equal(getPendingRebind(db, { subscriptionId: 'sub:alpha:worker', memberId: 'w-a' }), null);
  assert.equal(findSub(readDiskConfig(cfgPath), 'sub:alpha:judge').conversationId, 'conv-judge-secret-full-id-8888');
});

test('AC-3: idempotent rebind (including legacy empty scope and hostId case) and pool/ephemeral non-regression', async (t) => {
  const { cfgPath, db, center, nodeA, nodeB } = seedClusterFixture(t);

  // Case-insensitive hostId normalization in computeNormalizedBindTarget must recognize noop
  const caseNorm = computeNormalizedBindTarget({
    existingSub: findSub(readDiskConfig(cfgPath), 'sub:alpha:judge'),
    existingMember: null,
    windowMode: 'bound',
    conversationId: 'conv-judge-secret-full-id-8888',
    nodeId: nodeA.nodeId,
    hostId: 'Codex',
    senderNodeId: nodeA.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
  });
  assert.equal(caseNorm.isNoop, true, 'computeNormalizedBindTarget must compare hostId case-insensitively');

  // Legacy empty nodeId/hostId on Center-bound Control matches explicit (centerNodeId, 'antigravity', same convId)
  const cfgObj = readDiskConfig(cfgPath);
  const ctrl = findSub(cfgObj, 'sub:alpha:control');
  ctrl.nodeId = '';
  ctrl.hostId = '';
  ctrl.conversationId = 'conv-legacy-center-id';
  saveConfig(cfgObj, cfgPath);

  const noopLegacy = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:control',
    conversationId: 'conv-legacy-center-id',
    windowMode: 'bound',
    nodeId: center.nodeId,
    hostId: 'antigravity',
    senderNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
  });
  assert.equal(noopLegacy.ok, true);
  assert.equal(noopLegacy.noop, true);
  assert.equal(noopLegacy.pending, false);

  // Idempotent rebind on nodeA Judge (exact triplet, including mixed-case hostId normalized before bindConversation)
  const noopJudge = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:judge',
    conversationId: 'conv-judge-secret-full-id-8888',
    windowMode: 'bound',
    nodeId: nodeA.nodeId,
    hostId: 'Codex',
    senderNodeId: nodeA.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
  });
  assert.equal(noopJudge.ok, true);
  assert.equal(noopJudge.noop, true);

  // Pool member binding + pool-to-pool displacement still works
  const waBind = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:worker',
    memberId: 'w-a',
    conversationId: 'conv-pool-shared',
    windowMode: 'bound',
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    senderNodeId: nodeA.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
  });
  assert.equal(waBind.ok, true);
  const wbDisplace = await opBindConversation(db, readDiskConfig(cfgPath), {
    subscriptionId: 'sub:alpha:worker',
    memberId: 'w-b',
    conversationId: 'conv-pool-shared',
    windowMode: 'bound',
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    configPath: cfgPath,
    hostAdapter: getHostAdapter('codex'),
  });
  assert.equal(wbDisplace.pending, false);
  assert.ok(wbDisplace.displaced.some((d) => d.memberId === 'w-a'));

  // Ephemeral role can bind freely and switch back to ephemeral (no active per-role convId)
  const ephBind = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:planner',
    conversationId: 'conv-planner-1',
    windowMode: 'bound',
    nodeId: nodeB.nodeId,
    hostId: 'codex',
    senderNodeId: nodeB.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
  });
  assert.equal(ephBind.ok, true);
  assert.equal(findSub(readDiskConfig(cfgPath), 'sub:alpha:planner').conversationId, 'conv-planner-1');
});

test('AC-2 regression: assertPerRoleSaveAllowed and save endpoints reject clearing non-empty nodeId/hostId to empty string and normalize per-role hostId case', async (t) => {
  const { centerDir, cfgPath, db, center, nodeA, clusterId } = seedClusterFixture(t);
  useIsolatedDataDir(t, centerDir);
  const { assertPerRoleSaveAllowed } = await import(GUARD_MOD_URL);

  // 1. Direct guard: clearing non-empty nodeId & hostId to "" must throw ROLE_ALREADY_BOUND
  const centerBound = {
    id: 'sub:alpha:control',
    role: 'control',
    unit: 'Control',
    routeMode: 'per-role',
    nodeId: center.nodeId,
    hostId: 'antigravity',
    conversationId: 'conv-center-12345678',
  };
  assert.throws(
    () =>
      assertPerRoleSaveAllowed(
        centerBound,
        { ...centerBound, nodeId: '', hostId: '' },
        { callerNodeId: center.nodeId, centerNodeId: center.nodeId, centerHostId: 'antigravity' }
      ),
    (err) => err.status === 409 && err.code === 'ROLE_ALREADY_BOUND'
  );

  // 2. Direct guard: existing nodeId="" with non-empty hostId="antigravity", incoming hostId="" must throw ROLE_ALREADY_BOUND
  const legacyNodeEmptyHostSet = {
    id: 'sub:alpha:control',
    role: 'control',
    unit: 'Control',
    routeMode: 'per-role',
    nodeId: '',
    hostId: 'antigravity',
    conversationId: 'conv-center-12345678',
  };
  assert.throws(
    () =>
      assertPerRoleSaveAllowed(
        legacyNodeEmptyHostSet,
        { id: legacyNodeEmptyHostSet.id, hostId: '' },
        { callerNodeId: center.nodeId, centerNodeId: center.nodeId, centerHostId: 'antigravity' }
      ),
    (err) => err.status === 409 && err.code === 'ROLE_ALREADY_BOUND'
  );

  // 3. Direct guard: legacy empty nodeId="" and hostId="" remains equivalent to Center defaults (allowed)
  const legacyBothEmpty = {
    id: 'sub:alpha:control',
    role: 'control',
    unit: 'Control',
    routeMode: 'per-role',
    nodeId: '',
    hostId: '',
    conversationId: 'conv-center-12345678',
  };
  assert.doesNotThrow(() =>
    assertPerRoleSaveAllowed(
      legacyBothEmpty,
      { id: legacyBothEmpty.id, nodeId: center.nodeId, hostId: 'Antigravity', description: 'keep' },
      { callerNodeId: center.nodeId, centerNodeId: center.nodeId, centerHostId: 'antigravity' }
    )
  );

  // 4. Local ui_save_subscription must reject clearing non-empty nodeId/hostId with ROLE_ALREADY_BOUND and keep config unchanged
  const hostAdapter = getHostAdapter('antigravity');
  const roleHandlers = new Map();
  registerRoleActions((name, def, handler) => roleHandlers.set(name, { def, handler }), {
    hostAdapter,
    stateRuntime: makeFakeStateRuntime(hostAdapter),
  });
  const uiClearNodeHost = await roleHandlers.get('ui_save_subscription').handler(
    {
      subscription: { ...findSub(readDiskConfig(cfgPath), 'sub:alpha:control'), nodeId: '', hostId: '' },
      syncMissingLabels: false,
    },
    {}
  );
  assert.equal(uiClearNodeHost?.isError, undefined);
  assertRoleAlreadyBoundPayload(
    uiClearNodeHost?.structuredContent,
    {
      role: 'control',
      subscriptionId: 'sub:alpha:control',
      boundNodeId: center.nodeId,
      boundHostId: 'antigravity',
      boundWindow: 'conv-ctr',
    },
    { fullSecretConvId: 'conv-ctrl-secret-full-id-9999' }
  );
  assert.equal(findSub(readDiskConfig(cfgPath), 'sub:alpha:control').nodeId, center.nodeId);
  assert.equal(findSub(readDiskConfig(cfgPath), 'sub:alpha:control').hostId, 'antigravity');

  // 5. HTTP POST /v1/subscriptions/save must return 409 ROLE_ALREADY_BOUND (not USE_ROLE_BIND_API) when clearing hostId to ""
  const cfgLegacyHostOnly = readDiskConfig(cfgPath);
  const ctrlSub = findSub(cfgLegacyHostOnly, 'sub:alpha:control');
  ctrlSub.nodeId = '';
  ctrlSub.hostId = 'antigravity';
  saveConfig(cfgLegacyHostOnly, cfgPath);

  const srv = await createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    configPath: cfgPath,
    centerHostId: 'antigravity',
  });
  t.after(() => srv.close());

  const clearHostHttp = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:control',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Control',
      role: 'control',
      hostId: '',
    },
  });
  assert.equal(clearHostHttp.status, 409);
  assert.equal(clearHostHttp.body.code, 'ROLE_ALREADY_BOUND');

  // 6. prepareSubscriptionForSave normalizes case-insensitive per-role hostId and legacy empty hostId equivalence
  const legacyMixedCaseCfg = readDiskConfig(cfgPath);
  findSub(legacyMixedCaseCfg, 'sub:alpha:control').hostId = 'Antigravity';
  assert.doesNotThrow(() =>
    prepareSubscriptionForSave(
      db.conn,
      legacyMixedCaseCfg,
      {
        id: 'sub:alpha:control',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        unit: 'Control',
        role: 'control',
        hostId: 'antigravity',
        description: 'case-normalized',
      },
      center.nodeId,
      center.nodeId,
      'antigravity'
    )
  );
  findSub(legacyMixedCaseCfg, 'sub:alpha:control').hostId = '';
  assert.doesNotThrow(() =>
    prepareSubscriptionForSave(
      db.conn,
      legacyMixedCaseCfg,
      {
        id: 'sub:alpha:control',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        unit: 'Control',
        role: 'control',
        hostId: 'antigravity',
        description: 'legacy-empty-equivalent',
      },
      center.nodeId,
      center.nodeId,
      'antigravity'
    )
  );
});
