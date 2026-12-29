import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCli } from '../src/cli/run-cli.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest } from '../src/control/tls-pin.mjs';
import { cancelAllActiveHandshakeWaits, createHandshakeWaitCoordinator } from '../src/server/actions/handshake-wait.mjs';
import { registerControlActions } from '../src/server/actions/control.mjs';
import { registerRoleActions } from '../src/server/actions/role.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { normalizeConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { deleteRepoData, deleteSubscriptionData, rescopeRepoData } from '../src/shared/db/purge.mjs';
import { HANDSHAKE_SIGNAL_FILENAME } from '../src/shared/handshake-events.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import { getBindEventRecord, getIdentifyNonceResult, recordIdentifyNonce } from '../src/shared/operations/handshake-store.mjs';
import { opBindConversation } from '../src/shared/operations/session.mjs';
import { runStaticHygiene } from '../scripts/static-hygiene.mjs';
import { bundleUiModule } from './helpers/host-target-ui-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const PENDING_MOD_URL = pathToFileURL(path.join(PROJECT_ROOT, 'src/shared/operations/pending-rebinds.mjs')).href;
const ROUTES_MOD_URL = pathToFileURL(path.join(PROJECT_ROOT, 'src/control/pending-rebind-routes.mjs')).href;
const SCOPE_ALPHA = 'github.com|default|acme/alpha';
const SCOPE_BETA = 'github.com|default|acme/beta';
const SCOPE_ALPHA_ALT = 'github.com|alt-acct|acme/alpha';

async function loadPendingRebindsModule() {
  return import(PENDING_MOD_URL);
}

function makeTmpDir(t, prefix = 'gtd-pending-rebind-') {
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
  conn.prepare(
    `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, 'local', ?, NULL)`
  ).run(peer.nodeId, peer.pubKeyPem, peer.pubKeyFp, displayName, clusterId, nowMs);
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

async function signedGet(srv, center, sender, reqPath) {
  return pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: reqPath,
    envelope: signReq('GET', reqPath, Buffer.alloc(0), sender, center),
  });
}

function seedDispatchRow(db, {
  eventKey,
  subscriptionId,
  scopeKey = SCOPE_ALPHA,
  repo = 'acme/alpha',
  number = 10,
  unit = 'Worker-1',
  slot = 'default',
  routeMode = 'pool',
  targetConvId = '',
  status = 'pending_pane',
  nowMs = Date.now(),
}) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId,
    scopeKey,
    repo,
    number,
    unit,
    slot,
    routeMode,
    nowMs,
  });
  db.conn.prepare(
    'UPDATE dispatch_log SET status = ?, target_conversation_id = ?, updated_at = ? WHERE event_key = ?'
  ).run(status, targetConvId, nowMs, eventKey);
}

function seedFixture(t, { extraSubs = [] } = {}) {
  const rootDir = makeTmpDir(t);
  const centerDir = path.join(rootDir, 'center');
  const nodeADir = path.join(rootDir, 'node-a');
  const nodeBDir = path.join(rootDir, 'node-b');
  for (const d of [centerDir, nodeADir, nodeBDir]) fs.mkdirSync(d, { recursive: true });

  const center = loadOrCreateNodeIdentity(centerDir);
  const nodeA = loadOrCreateNodeIdentity(nodeADir);
  const nodeB = loadOrCreateNodeIdentity(nodeBDir);
  const clusterId = 'cluster-pending-rebind-test';
  const db = new DispatchDb(path.join(centerDir, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId });
  const nowMs = Date.now();
  insertPeer(db.conn, center, clusterId, 'Center Self', nowMs);
  insertPeer(db.conn, nodeA, clusterId, 'Node A', nowMs + 1);
  insertPeer(db.conn, nodeB, clusterId, 'Node B', nowMs + 2);

  const cfgPath = path.join(centerDir, 'config.json');
  const alphaPath = path.join(rootDir, 'repos', 'alpha');
  const initialCfg = normalizeConfig({
    version: 1,
    dispatchEnabled: true,
    repos: [
      { id: `repo:${SCOPE_ALPHA}`, scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', localPath: alphaPath, enabled: true },
      { id: `repo:${SCOPE_BETA}`, scopeKey: SCOPE_BETA, repo: 'acme/beta', localPath: path.join(rootDir, 'repos', 'beta'), enabled: true },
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
        nodeId: nodeB.nodeId,
        hostId: 'antigravity',
        conversationId: 'conv-ctrl-b-1',
        enabled: true,
        humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-main', channelId: 'C_ALPHA', channelName: 'ctrl-alpha' },
      },
      {
        id: 'sub:alpha:planner',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Planner',
        unit: 'Planner',
        role: 'planner',
        routeMode: 'per-role',
        nodeId: '',
        hostId: 'antigravity',
        conversationId: 'conv-plan-center-1',
        model: 'pro',
        fallbackModels: ['flash', 'pro'],
        enabled: true,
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
          { memberId: 'w-a', unit: 'Worker-1', windowMode: 'bound', nodeId: nodeA.nodeId, hostId: 'codex', conversationId: 'conv-wa-old', enabled: true },
          { memberId: 'w-b', unit: 'Worker-2', windowMode: 'bound', nodeId: nodeA.nodeId, hostId: 'codex', conversationId: 'conv-wb-keep', enabled: true },
        ],
      },
      {
        id: 'sub:alpha:worker-other',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'WorkerPoolOther',
        unit: 'Worker',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        poolMembers: [
          { memberId: 'wo-1', unit: 'Worker-1', windowMode: 'bound', nodeId: nodeB.nodeId, hostId: 'codex', conversationId: 'conv-wo-1', enabled: true },
        ],
      },
      {
        id: 'sub:beta:control',
        scopeKey: SCOPE_BETA,
        repo: 'acme/beta',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        routeMode: 'per-role',
        nodeId: nodeB.nodeId,
        hostId: 'antigravity',
        conversationId: 'conv-ctrl-beta-1',
        enabled: true,
      },
      ...extraSubs,
    ],
  });
  fs.writeFileSync(cfgPath, JSON.stringify(initialCfg, null, 2), 'utf8');
  return { rootDir, centerDir, cfgPath, alphaPath, db, center, nodeA, nodeB, clusterId, initialCfg };
}

function readDiskConfig(cfgPath) {
  return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
}

function startMcpStdioClient({ dataDir, extraEnv = {} }) {
  const proc = spawn(process.execPath, [path.join(PROJECT_ROOT, 'src/server/mcp-server.mjs')], {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_DISABLE_SIDECAR_AUTOSTART: '1',
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  proc.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line);
        const waiter = pending.get(msg.id);
        if (waiter) {
          pending.delete(msg.id);
          if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error)));
          else waiter.resolve(msg.result);
        }
      }
      nl = buffer.indexOf('\n');
    }
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method, params = {}) => {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };
  return {
    call,
    notify,
    getStderr: () => stderr,
    close: async () => {
      proc.kill('SIGTERM');
      await new Promise((resolve) => {
        proc.once('exit', () => resolve());
        setTimeout(() => { proc.kill('SIGKILL'); resolve(); }, 1500).unref?.();
      });
    },
  };
}

test('Static contract: hygiene, line budgets, new modules, and required exports hold', async () => {
  const hygiene = runStaticHygiene({ rootDir: PROJECT_ROOT, includeDist: false });
  assert.equal(hygiene.ok, true, `static-hygiene violations:\n${hygiene.violations.join('\n')}`);
  assert.equal(hygiene.dependencies.length, 3);
  assert.equal(fs.existsSync(path.join(PROJECT_ROOT, 'src/shared/operations/pending-rebinds.mjs')), true);
  assert.equal(fs.existsSync(path.join(PROJECT_ROOT, 'src/control/pending-rebind-routes.mjs')), true);

  const pendingMod = await loadPendingRebindsModule();
  assert.equal(typeof pendingMod.isBindingTargetBusy, 'function');
  assert.equal(typeof pendingMod.executeBindWithPendingRebind, 'function');
  const routesMod = await import(ROUTES_MOD_URL);
  assert.equal(typeof routesMod.registerPendingRebindRoutes, 'function');
});

test('AC-1/AC-3: isBindingTargetBusy covers occupancy, scoped dispatch_log, control inbox, and fail-closed liveness', async (t) => {
  const { db, center, initialCfg } = seedFixture(t);
  const { isBindingTargetBusy } = await loadPendingRebindsModule();
  const nowMs = Date.now();
  const poolSub = initialCfg.subscriptions.find((s) => s.id === 'sub:alpha:worker');
  const memberA = poolSub.poolMembers.find((m) => m.memberId === 'w-a');
  const otherPoolSub = initialCfg.subscriptions.find((s) => s.id === 'sub:alpha:worker-other');
  const otherMember = otherPoolSub.poolMembers[0];
  const plannerSub = initialCfg.subscriptions.find((s) => s.id === 'sub:alpha:planner');
  const ctrlSub = initialCfg.subscriptions.find((s) => s.id === 'sub:alpha:control');

  const check = (opts) => isBindingTargetBusy({
    conn: db.conn,
    centerNodeId: center.nodeId,
    nowMs,
    livenessProbe: 'none',
    livenessAvailable: true,
    localConversations: [],
    ...opts,
  });

  // Baseline idle
  assert.equal(check({ subscription: poolSub, member: memberA }), false);
  assert.equal(check({ subscription: plannerSub, member: null }), false);
  assert.equal(check({ subscription: ctrlSub, member: null }), false);

  // (1) Unexpired occupancy: pool matches member_id, expired ignored, non-pool matches subscription_id
  db.acquireOccupancy({
    memberId: 'w-b', subscriptionId: poolSub.id, scopeKey: SCOPE_ALPHA, repo: 'acme/alpha',
    number: 1, slot: 'default', unit: 'Worker-2', conversationId: 'conv-wb-keep', nowMs,
  });
  assert.equal(check({ subscription: poolSub, member: memberA }), false, 'sibling member occupancy must not block w-a');
  db.acquireOccupancy({
    memberId: 'w-a', subscriptionId: poolSub.id, scopeKey: SCOPE_ALPHA, repo: 'acme/alpha',
    number: 2, slot: 'default', unit: 'Worker-1', conversationId: 'conv-wa-old', nowMs,
  });
  assert.equal(check({ subscription: poolSub, member: memberA }), true);
  db.conn.prepare('UPDATE worker_occupancy SET expires_at = ? WHERE member_id = ?').run(nowMs - 1000, 'w-a');
  assert.equal(check({ subscription: poolSub, member: memberA }), false, 'expired occupancy must not block');

  // Non-pool occupancy matches subscription_id
  db.acquireOccupancy({
    memberId: 'planner-slot', subscriptionId: plannerSub.id, scopeKey: SCOPE_ALPHA, repo: 'acme/alpha',
    number: 3, slot: 'default', unit: 'Planner', conversationId: plannerSub.conversationId, nowMs,
  });
  assert.equal(check({ subscription: plannerSub, member: null }), true);
  db.releaseOccupancy({ scopeKey: SCOPE_ALPHA, subscriptionId: plannerSub.id });
  assert.equal(check({ subscription: plannerSub, member: null }), false);

  // (2) dispatch_log: strictly scoped by subscription_id; excludes queued_busy & unconfirmed; pool matches unit or convId
  seedDispatchRow(db, { eventKey: 'ev:other-pool:w1', subscriptionId: otherPoolSub.id, unit: 'Worker-1', status: 'claimed', nowMs });
  assert.equal(check({ subscription: poolSub, member: memberA }), false, 'other pool sharing Worker-1 name must not block');
  assert.equal(check({ subscription: otherPoolSub, member: otherMember }), true);
  db.conn.prepare('UPDATE dispatch_log SET status = ? WHERE event_key = ?').run('sent', 'ev:other-pool:w1');

  for (const excluded of ['queued_busy', 'unconfirmed', 'sent', 'failed']) {
    seedDispatchRow(db, { eventKey: `ev:excl:${excluded}`, subscriptionId: poolSub.id, unit: 'worker-1', status: excluded, nowMs });
    assert.equal(check({ subscription: poolSub, member: memberA }), false, `${excluded} must not block`);
  }
  for (const blocking of ['pending_pane', 'pane_claimed', 'claimed', 'queued', 'started']) {
    const key = `ev:blk:${blocking}`;
    seedDispatchRow(db, { eventKey: key, subscriptionId: poolSub.id, unit: 'worker-1', status: blocking, nowMs });
    assert.equal(check({ subscription: poolSub, member: memberA }), true, `${blocking} must block`);
    db.conn.prepare('UPDATE dispatch_log SET status = ? WHERE event_key = ?').run('sent', key);
  }
  seedDispatchRow(db, {
    eventKey: 'ev:pool-conv-match', subscriptionId: poolSub.id, unit: 'Renamed-Unit', targetConvId: memberA.conversationId, status: 'started', nowMs,
  });
  assert.equal(check({ subscription: poolSub, member: memberA }), true, 'non-empty target_conversation_id match must block');
  db.conn.prepare('UPDATE dispatch_log SET status = ? WHERE event_key = ?').run('sent', 'ev:pool-conv-match');

  // (3) control channel_inbox: claimed/queued/started block; pending/waiting_target & other sub excluded
  for (const excluded of ['pending', 'waiting_target', 'sent', 'failed']) {
    db.enqueueChannelInbox({
      eventKey: `in:excl:${excluded}`, subscriptionId: ctrlSub.id, scopeKey: SCOPE_ALPHA, provider: 'slack',
      channelId: 'C_ALPHA', messageId: `m-${excluded}`, prompt: 'hi', status: excluded,
    }, nowMs);
    assert.equal(check({ subscription: ctrlSub, member: null }), false, `inbox ${excluded} must not block`);
  }
  db.enqueueChannelInbox({
    eventKey: 'in:other-sub', subscriptionId: 'sub:beta:control', scopeKey: SCOPE_BETA, provider: 'slack',
    channelId: 'C_BETA', messageId: 'm-other', prompt: 'hi', status: 'started',
  }, nowMs);
  assert.equal(check({ subscription: ctrlSub, member: null }), false);
  for (const blocking of ['claimed', 'queued', 'started']) {
    const key = `in:blk:${blocking}`;
    db.enqueueChannelInbox({
      eventKey: key, subscriptionId: ctrlSub.id, scopeKey: SCOPE_ALPHA, provider: 'slack',
      channelId: 'C_ALPHA', messageId: `m-${blocking}`, prompt: 'hi', status: blocking,
    }, nowMs);
    assert.equal(check({ subscription: ctrlSub, member: null }), true, `inbox ${blocking} must block`);
    db.conn.prepare('UPDATE channel_inbox SET status = ? WHERE event_key = ?').run('sent', key);
  }

  // (4) Liveness probe: Center-owned bound conversationId only
  assert.equal(check({ subscription: plannerSub, member: null, livenessProbe: 'api', livenessAvailable: false }), true, 'api unavailable must fail-closed busy');
  assert.equal(check({
    subscription: plannerSub, member: null, livenessProbe: 'api', livenessAvailable: true,
    localConversations: [{ id: plannerSub.conversationId, runState: 'RUN_STATE_RUNNING' }],
  }), true);
  assert.equal(check({
    subscription: plannerSub, member: null, livenessProbe: 'api', livenessAvailable: true,
    localConversations: [{ id: plannerSub.conversationId, runState: 'RUN_STATE_IDLE' }],
  }), false);
  assert.equal(check({
    subscription: plannerSub, member: null, livenessProbe: 'api', livenessAvailable: true,
    localConversations: [{ id: 'some-other-conv', runState: 'RUN_STATE_RUNNING' }],
  }), false, 'archived conversation absent from list must not block');

  // Remote-owned, ephemeral, and livenessProbe='none' skip API liveness check
  assert.equal(check({ subscription: ctrlSub, member: null, livenessProbe: 'api', livenessAvailable: false }), false, 'remote target skips Center api liveness');
  assert.equal(check({ subscription: { ...plannerSub, routeMode: 'ephemeral', conversationId: '' }, member: null, livenessProbe: 'api', livenessAvailable: false }), false);
  assert.equal(check({ subscription: plannerSub, member: null, livenessProbe: 'none', livenessAvailable: false }), false);
});

test('AC-1/AC-3: Control bind routes queue when busy, preserve omitted model fields, normalize noop, guard nonce, and await live snapshot', async (t) => {
  const { centerDir, cfgPath, db, center, nodeA, nodeB } = seedFixture(t);
  let liveRunState = 'RUN_STATE_IDLE';
  let listCalls = 0;
  const mockHostAdapter = {
    id: 'antigravity',
    capabilities: { livenessProbe: 'api' },
    listSessions: async () => {
      listCalls += 1;
      return {
        available: true,
        sessions: [{ id: 'conv-plan-center-1', runState: liveRunState, updateTime: Date.now() }],
      };
    },
  };
  const srv = await createControlServer({
    db, identity: center, configPath: cfgPath, centerHostId: 'antigravity', hostAdapter: mockHostAdapter, livenessPollIntervalMs: 0,
  });
  t.after(() => srv.close());

  // Idle direct switch on Center awaits liveness.getSnapshot() instead of cold getCachedSnapshot()
  const idleBind = await signedPost(srv, center, center, '/v1/roles/bind', {
    nodeId: center.nodeId, subscriptionId: 'sub:alpha:planner', hostId: 'antigravity', conversationId: 'conv-plan-center-1', model: 'pro', fallbackModels: ['flash', 'pro'],
  });
  assert.equal(idleBind.status, 200);
  assert.equal(idleBind.body.pending, false);
  assert.equal(idleBind.body.noop, true, 'same normalized target/model/fallbackModels must be noop');
  assert.ok(listCalls >= 1, 'executeRoleBind must await live liveness.getSnapshot()');

  // Switch live session to RUNNING on a fresh Control server to avoid the 2500ms TTL cache.
  liveRunState = 'RUN_STATE_RUNNING';
  const srvRunning = await createControlServer({
    db, identity: center, configPath: cfgPath, centerHostId: 'antigravity', hostAdapter: mockHostAdapter, livenessPollIntervalMs: 0,
  });
  t.after(() => srvRunning.close());
  const busyCenter = await signedPost(srvRunning, center, center, '/v1/roles/bind', {
    nodeId: center.nodeId, subscriptionId: 'sub:alpha:planner', windowMode: 'unbind',
  });
  assert.equal(busyCenter.status, 200);
  assert.equal(busyCenter.body.pending, true);
  assert.equal(busyCenter.body.pendingRebind?.windowMode, 'unbind');
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner').conversationId, 'conv-plan-center-1');
  await srvRunning.close();

  // Clear planner pending via noop unbind? No, test repeat overwrite + omission preservation on w-a
  liveRunState = 'RUN_STATE_IDLE';
  const idleWa = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-wa-idle-new',
  });
  assert.equal(idleWa.status, 200);
  assert.equal(idleWa.body.pending, false);
  assert.equal(db.getKv('pending_rebinds', {})['sub:alpha:worker:w-a'], undefined);

  // Busy w-a via active occupancy -> queue, verify side-effect gates & omitted model/fallbackModels
  db.acquireOccupancy({
    memberId: 'w-a', subscriptionId: 'sub:alpha:worker', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha',
    number: 297, slot: 'default', unit: 'Worker-1', conversationId: 'conv-wa-idle-new',
  });
  const bindEventBefore = getBindEventRecord(db, { subscriptionId: 'sub:alpha:worker', memberId: 'w-a' });
  const seqFile = path.join(centerDir, HANDSHAKE_SIGNAL_FILENAME);
  const seqBefore = fs.existsSync(seqFile) ? fs.readFileSync(seqFile, 'utf8') : '';
  const evSeqBefore = srv.events.getLatestSeq();

  const queued1 = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-wa-queued-1',
  });
  assert.equal(queued1.status, 200);
  assert.equal(queued1.body.ok, true);
  assert.equal(queued1.body.pending, true);
  assert.ok(queued1.body.pendingRebind);
  assert.equal(queued1.body.pendingRebind.revision, 1);

  const stored1 = db.getKv('pending_rebinds', {})['sub:alpha:worker:w-a'];
  assert.ok(stored1);
  assert.equal(stored1.targetConversationId, 'conv-wa-queued-1');
  assert.equal(stored1.revision, 1);
  assert.equal('model' in stored1, false, 'omitted model must not be written to pending_rebinds');
  assert.equal('fallbackModels' in stored1, false, 'omitted fallbackModels must not be written to pending_rebinds');
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:worker').poolMembers.find((m) => m.memberId === 'w-a').conversationId, 'conv-wa-idle-new');
  assert.deepEqual(getBindEventRecord(db, { subscriptionId: 'sub:alpha:worker', memberId: 'w-a' }), bindEventBefore);
  assert.equal((db.getKv('conversation_repo_bindings', {}) || {})['conv-wa-queued-1'], undefined);
  assert.notEqual(fs.existsSync(seqFile) ? fs.readFileSync(seqFile, 'utf8') : '', seqBefore, 'handshake signal must fire on pending');

  const queuedEvents = srv.events.getEventsSince({ sinceSeq: evSeqBefore }).events.filter((e) => e.type === 'binding_updated');
  assert.ok(queuedEvents.length >= 1);
  for (const evt of queuedEvents) {
    assert.equal('targetConversationId' in evt.data, false, 'SSE binding_updated must completely omit targetConversationId');
    assert.equal(JSON.stringify(evt).includes('conv-wa-queued-1'), false);
  }

  // Nonce ownership conflict MUST return 409 before writing pending_rebinds
  recordIdentifyNonce(db, 'nonce-owned-by-b-1', { conversationId: 'conv-nb-1', hostId: 'codex', nodeId: nodeB.nodeId }, { ownerNodeId: nodeB.nodeId, enforceOwnership: true });
  const conflictRes = await signedPost(srv, center, nodeA, '/v1/handshakes/bind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-wa-conflict', nonce: 'nonce-owned-by-b-1',
  });
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.body.code, 'NONCE_OWNERSHIP_CONFLICT');
  assert.equal(db.getKv('pending_rebinds', {})['sub:alpha:worker:w-a'].targetConversationId, 'conv-wa-queued-1');

  // Repeat submit overwrites target & increments revision
  const queued2 = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-wa-queued-2',
  });
  assert.equal(queued2.status, 200);
  assert.equal(queued2.body.pending, true);
  assert.equal(queued2.body.pendingRebind.targetConversationId, 'conv-wa-queued-2');
  assert.equal(queued2.body.pendingRebind.revision, 2);

  // Submitting matching active target clears stale pendingRebind -> noop: true + SSE
  const seqNoop = srv.events.getLatestSeq();
  const noopRes = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-wa-idle-new',
  });
  assert.equal(noopRes.status, 200);
  assert.equal(noopRes.body.pending, false);
  assert.equal(noopRes.body.noop, true);
  assert.equal(noopRes.body.pendingRebind, null);
  assert.equal(db.getKv('pending_rebinds', {})['sub:alpha:worker:w-a'], undefined);
  assert.ok(srv.events.getEventsSince({ sinceSeq: seqNoop }).events.some((e) => e.type === 'binding_updated'));

  // Remote per-role unbind clears all 3 fields (conversationId/nodeId/hostId); unbind on already unbound is noop
  const remoteUnbind = await signedPost(srv, center, nodeB, '/v1/roles/bind', {
    nodeId: nodeB.nodeId, subscriptionId: 'sub:alpha:control', windowMode: 'unbind',
  });
  assert.equal(remoteUnbind.status, 200);
  const ctrlAfterUnbind = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:control');
  assert.equal(ctrlAfterUnbind.nodeId, '');
  assert.equal(ctrlAfterUnbind.hostId, '');
  assert.equal(ctrlAfterUnbind.conversationId, '');
  const unbindAgain = await signedPost(srv, center, nodeB, '/v1/roles/bind', {
    nodeId: nodeB.nodeId, subscriptionId: 'sub:alpha:control', windowMode: 'unbind',
  });
  assert.equal(unbindAgain.status, 200);
  assert.equal(unbindAgain.body.noop, true);
  assert.equal(unbindAgain.body.pending, false);
  const remoteEph = await signedPost(srv, center, nodeB, '/v1/roles/bind', {
    nodeId: nodeB.nodeId, subscriptionId: 'sub:alpha:control', windowMode: 'ephemeral',
  });
  assert.equal(remoteEph.status, 200);
  const ctrlAfterEph = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:control');
  assert.equal(ctrlAfterEph.routeMode, 'ephemeral');
});

test('AC-2/AC-3: POST /v1/roles/pending-rebind, GET /v1/state, and handshakes/status redaction and authorization', async (t) => {
  const { cfgPath, alphaPath, db, center, nodeA, nodeB } = seedFixture(t);
  const srv = await createControlServer({ db, identity: center, configPath: cfgPath, centerHostId: 'antigravity', livenessPollIntervalMs: 0 });
  t.after(() => srv.close());

  const nowMs = Date.now();
  const secretReason = `switch from ${alphaPath}/secret api_key=supersecret999`;
  db.acquireOccupancy({
    memberId: 'w-a', subscriptionId: 'sub:alpha:worker', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha',
    number: 55, slot: 'default', unit: 'Worker-1', conversationId: 'conv-wa-old', nowMs,
  });
  db.setKv('pending_rebinds', {
    'sub:alpha:control:': {
      subscriptionId: 'sub:alpha:control', memberId: '', scopeKey: SCOPE_ALPHA, targetNodeId: nodeB.nodeId, targetHostId: 'antigravity',
      targetConversationId: 'conv-ctrl-new', windowMode: 'bound', requestedByNodeId: nodeB.nodeId, requestedByHostId: 'antigravity',
      requestedAtMs: nowMs, revision: 1, reason: secretReason,
    },
    'sub:alpha:planner:': {
      subscriptionId: 'sub:alpha:planner', memberId: '', scopeKey: SCOPE_ALPHA, targetNodeId: '', targetHostId: 'antigravity',
      targetConversationId: 'conv-center-secret', windowMode: 'bound', requestedByNodeId: center.nodeId, requestedByHostId: 'antigravity',
      requestedAtMs: nowMs, revision: 1, reason: secretReason,
    },
    'sub:alpha:worker:w-a': {
      subscriptionId: 'sub:alpha:worker', memberId: 'w-a', scopeKey: SCOPE_ALPHA, targetNodeId: nodeA.nodeId, targetHostId: 'codex',
      targetConversationId: 'conv-wb-keep', windowMode: 'bound', requestedByNodeId: nodeA.nodeId, requestedByHostId: 'codex',
      requestedAtMs: nowMs, revision: 1, reason: secretReason,
    },
    'sub:beta:control:': {
      subscriptionId: 'sub:beta:control', memberId: '', scopeKey: SCOPE_BETA, targetNodeId: nodeB.nodeId, targetHostId: 'antigravity',
      targetConversationId: 'conv-beta-other', windowMode: 'bound', requestedByNodeId: nodeB.nodeId, requestedByHostId: 'antigravity',
      requestedAtMs: nowMs, revision: 1, reason: 'beta-only',
    },
  }, nowMs);

  // Unauthorized node attempting apply or cancel on remote control returns 403 CONTROL_ROLE_PROTECTED
  for (const action of ['apply', 'cancel']) {
    const denied = await signedPost(srv, center, nodeA, '/v1/roles/pending-rebind', {
      nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:control', action,
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'CONTROL_ROLE_PROTECTED');
  }
  assert.ok(db.getKv('pending_rebinds', {})['sub:alpha:control:']);

  // Body nodeId mismatch rejected
  const spoof = await signedPost(srv, center, nodeA, '/v1/roles/pending-rebind', {
    nodeId: nodeB.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', action: 'cancel',
  });
  assert.equal(spoof.status, 403);

  // GET /v1/state?scopeKey filters strictly by scope & redacts targetConversationId + reason
  const stateA = await signedGet(srv, center, nodeA, `/v1/state?scopeKey=${encodeURIComponent(SCOPE_ALPHA)}`);
  assert.equal(stateA.status, 200);
  assert.equal(Array.isArray(stateA.body.pendingRebinds), true);
  assert.equal(stateA.body.pendingRebinds.some((r) => r.scopeKey === SCOPE_BETA), false);
  const waForA = stateA.body.pendingRebinds.find((r) => r.subscriptionId === 'sub:alpha:worker' && r.memberId === 'w-a');
  const ctrlForA = stateA.body.pendingRebinds.find((r) => r.subscriptionId === 'sub:alpha:control');
  const planForA = stateA.body.pendingRebinds.find((r) => r.subscriptionId === 'sub:alpha:planner');
  assert.equal(waForA.targetConversationId, 'conv-wb-keep');
  assert.equal(ctrlForA.targetConversationId, '');
  assert.equal(planForA.targetConversationId, '', 'empty targetNodeId must fall back to effectiveCenterNodeId');
  assert.equal(waForA.reason.includes('supersecret999'), false);
  assert.equal(waForA.reason.includes(alphaPath), false);

  // GET /v1/handshakes/status?action=bind always includes pendingRebind (sanitized or null)
  const hsOwner = await signedGet(srv, center, nodeA, '/v1/handshakes/status?action=bind&subscriptionId=sub%3Aalpha%3Aworker&memberId=w-a');
  assert.equal(hsOwner.status, 200);
  assert.equal(hsOwner.body.pendingRebind?.targetConversationId, 'conv-wb-keep');
  assert.equal(hsOwner.body.pendingRebind?.reason.includes('supersecret999'), false);
  const hsOther = await signedGet(srv, center, nodeB, '/v1/handshakes/status?action=bind&subscriptionId=sub%3Aalpha%3Aworker&memberId=w-a');
  assert.equal(hsOther.status, 200);
  assert.equal(hsOther.body.pendingRebind?.targetConversationId, '');
  const hsCenter = await signedGet(srv, center, nodeB, '/v1/handshakes/status?action=bind&subscriptionId=sub%3Aalpha%3Aplanner');
  assert.equal(hsCenter.status, 200);
  assert.equal(hsCenter.body.pendingRebind?.targetConversationId, '');
  const hsEmpty = await signedGet(srv, center, nodeA, '/v1/handshakes/status?action=bind&subscriptionId=sub%3Aalpha%3Aworker&memberId=w-b');
  assert.equal(hsEmpty.status, 200);
  assert.equal(hsEmpty.body.pendingRebind, null);

  // action: 'cancel' clears only KV entry and leaves old binding intact
  const cancelRes = await signedPost(srv, center, nodeB, '/v1/roles/pending-rebind', {
    nodeId: nodeB.nodeId, subscriptionId: 'sub:alpha:control', action: 'cancel',
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.body.action, 'cancel');
  assert.equal(cancelRes.body.pendingRebind, null);
  assert.equal(db.getKv('pending_rebinds', {})['sub:alpha:control:'], undefined);
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:control').conversationId, 'conv-ctrl-b-1');

  // action: 'apply' on busy target displacing sibling w-b skips wait, preserves occupancy, emits SSE without convId
  const seqApply = srv.events.getLatestSeq();
  const applyRes = await signedPost(srv, center, nodeA, '/v1/roles/pending-rebind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', action: 'apply',
  });
  assert.equal(applyRes.status, 200);
  assert.equal(applyRes.body.ok, true);
  assert.equal(applyRes.body.proto, 1);
  assert.equal(applyRes.body.action, 'apply');
  assert.equal(applyRes.body.applied, true);
  assert.equal(applyRes.body.stillBusy, true);
  assert.ok(applyRes.body.activeOccupancyCount >= 1);
  assert.equal(applyRes.body.pendingRebind, null);
  assert.ok(Array.isArray(applyRes.body.displaced) && applyRes.body.displaced.some((d) => d.memberId === 'w-b'));
  assert.ok(applyRes.body.lastBindEvent);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_ALPHA }).filter((o) => o.member_id === 'w-a').length, 1, 'apply must not kill active occupancy');

  const applyEvts = srv.events.getEventsSince({ sinceSeq: seqApply }).events.filter((e) => e.type === 'binding_updated');
  assert.ok(applyEvts.some((e) => e.data.memberId === 'w-a'));
  assert.ok(applyEvts.some((e) => e.data.memberId === 'w-b' && e.data.displaced === true));
  for (const evt of applyEvts) {
    assert.equal('targetConversationId' in evt.data, false);
  }
});

test('AC-1/AC-2/AC-3: Local state snapshot, role actions, opBindConversation, ui_wait_handshake, and stdio MCP window_handshake', async (t) => {
  const { centerDir, cfgPath, db } = seedFixture(t);
  useIsolatedDataDir(t, centerDir);
  const hostAdapter = {
    id: 'antigravity',
    capabilities: { livenessProbe: 'api', lifecycleHooks: 'none', dispatchTransport: 'push' },
    detectSessionId: () => '',
    extractMetaConversationId: () => '',
    getUiToolMeta: () => ({}),
    getDefaultView: () => 'board',
    getHandshakeFallbackHint: () => 'fallback',
    isActiveInEnv: () => false,
    listSessions: async () => ({ available: false, sessions: [] }),
  };
  const stateRuntime = createStateRuntime({
    hostAdapter,
    sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false }), close: () => {} },
    slackOAuthManager: { getStatus: () => ({ active: false }) },
    server: {},
  });

  // resolveHostSessionsSnapshot preserves available: boolean instead of flattening to []
  const snap = await stateRuntime.resolveHostSessionsSnapshot(db, { forceRefresh: true });
  assert.equal(typeof snap, 'object');
  assert.equal(Array.isArray(snap), false);
  assert.equal(snap.available, false);
  assert.deepEqual(snap.sessions, []);

  // Seed active occupancy on planner so local ui_bind_conversation / opBindConversation queue with hostAdapter.id
  db.acquireOccupancy({
    memberId: 'planner-slot', subscriptionId: 'sub:alpha:planner', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha',
    number: 88, slot: 'default', unit: 'Planner', conversationId: 'conv-plan-center-1',
  });
  const roleHandlers = new Map();
  registerRoleActions((name, def, handler) => roleHandlers.set(name, { def, handler }), { hostAdapter, stateRuntime });
  assert.ok(roleHandlers.has('ui_pending_rebind'), 'role.mjs must register ui_pending_rebind');

  const uiBindRes = await roleHandlers.get('ui_bind_conversation').handler({
    subscriptionId: 'sub:alpha:planner', windowMode: 'unbind',
  }, {});
  assert.equal(uiBindRes.structuredContent.pending, true);
  assert.equal(uiBindRes.structuredContent.pendingRebind?.windowMode, 'unbind');
  assert.ok(Array.isArray(uiBindRes.structuredContent.state?.pendingRebinds));

  // ui_wait_handshake returns immediately with matched: true, pending: true
  const coordinator = createHandshakeWaitCoordinator({ stateRuntime });
  const waitRes = await coordinator.waitForHandshake({
    action: 'bind', subscriptionId: 'sub:alpha:planner', prevConvId: 'conv-plan-center-1',
    startedAt: uiBindRes.structuredContent.pendingRebind.requestedAtMs - 10, waitTimeoutMs: 5000,
  }, {});
  assert.equal(waitRes.structuredContent.matched, true);
  assert.equal(waitRes.structuredContent.pending, true);
  assert.equal(waitRes.structuredContent.pendingRebind?.windowMode, 'unbind');

  // ui_pending_rebind cancel & opBindConversation pending/noop
  const cancelUi = await roleHandlers.get('ui_pending_rebind').handler({ subscriptionId: 'sub:alpha:planner', action: 'cancel' }, {});
  assert.equal(cancelUi.structuredContent.pendingRebind, null);

  const opPending = await opBindConversation(db, readDiskConfig(cfgPath), {
    subscriptionId: 'sub:alpha:worker', memberId: 'w-a', conversationId: 'conv-wa-op-queued', windowMode: 'bound', hostAdapter, configPath: cfgPath,
  });
  // w-a is idle so let's acquire occupancy on w-a first to test opBindConversation + window_handshake pending
  db.acquireOccupancy({
    memberId: 'w-a', subscriptionId: 'sub:alpha:worker', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha',
    number: 89, slot: 'default', unit: 'Worker-1', conversationId: 'conv-wa-op-queued',
  });
  const opWaPending = await opBindConversation(db, readDiskConfig(cfgPath), {
    subscriptionId: 'sub:alpha:worker', memberId: 'w-a', conversationId: 'conv-wa-op-queued-2', windowMode: 'bound', hostAdapter, configPath: cfgPath,
  });
  assert.equal(opWaPending.pending, true);
  assert.equal(opWaPending.pendingRebind?.targetHostId, 'antigravity');
  const opNoop = await opBindConversation(db, readDiskConfig(cfgPath), {
    subscriptionId: 'sub:alpha:planner', conversationId: 'conv-plan-center-1', windowMode: 'bound',
    model: 'pro', fallbackModels: [' flash ', 'flash', 'pro'], hostAdapter, configPath: cfgPath,
  });
  assert.equal(opNoop.pending, false);
  assert.equal(opNoop.noop, true);

  // Stdio MCP check: strictly 5 tools <= 30 chars, window_handshake distinguishes pending/noop/bound
  const client = startMcpStdioClient({ dataDir: centerDir });
  t.after(() => client.close());
  await client.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } });
  client.notify('notifications/initialized', {});
  const toolsRes = await client.call('tools/list', {});
  const names = (toolsRes.tools || []).map((tool) => tool.name);
  assert.equal(names.length, 5);
  assert.ok(names.every((n) => n.length <= 30));

  const wsPending = await client.call('tools/call', {
    name: 'window_handshake',
    arguments: { action: 'bind', subscriptionId: 'sub:alpha:worker', memberId: 'w-a', conversationId: 'conv-ws-pending-1' },
  });
  const wsPendingData = wsPending.structuredContent || JSON.parse(wsPending.content?.[0]?.text || '{}');
  assert.equal(wsPendingData.pending, true);
  assert.equal(/Window bound to/i.test(wsPending.content?.[0]?.text || ''), false);
});

test('AC-3: CAS revision mismatch rejects overwrite/delete and auto-promote defers when displacing a busy target', async (t) => {
  const { cfgPath, db, center, nodeA, initialCfg } = seedFixture(t);
  const pendingMod = await loadPendingRebindsModule();
  const { executeBindWithPendingRebind, promotePendingRebind, deletePendingRebind } = pendingMod;
  assert.equal(typeof promotePendingRebind, 'function');
  assert.equal(typeof deletePendingRebind, 'function');

  // Seed pending record at revision 2 on w-a targeting w-b's busy conversationId
  db.acquireOccupancy({
    memberId: 'w-b', subscriptionId: 'sub:alpha:worker', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha',
    number: 99, slot: 'default', unit: 'Worker-2', conversationId: 'conv-wb-keep',
  });
  const rec = {
    subscriptionId: 'sub:alpha:worker', memberId: 'w-a', scopeKey: SCOPE_ALPHA,
    targetNodeId: nodeA.nodeId, targetHostId: 'codex', targetConversationId: 'conv-wb-keep',
    windowMode: 'bound', requestedByNodeId: nodeA.nodeId, requestedByHostId: 'codex',
    requestedAtMs: Date.now(), revision: 2, reason: 'busy-target',
  };
  db.setKv('pending_rebinds', { 'sub:alpha:worker:w-a': rec }, Date.now());

  // CAS mismatch on deletePendingRebind refuses to remove newer revision
  const staleDel = deletePendingRebind(db, { subscriptionId: 'sub:alpha:worker', memberId: 'w-a', expectedRevision: 1 });
  assert.equal(staleDel.deleted, false);
  assert.ok(db.getKv('pending_rebinds', {})['sub:alpha:worker:w-a']);

  // CAS mismatch on executeBindWithPendingRebind refuses to overwrite newer revision
  await assert.rejects(
    () => executeBindWithPendingRebind({
      db, configPath: cfgPath, subscriptionId: 'sub:alpha:worker', memberId: 'w-a',
      conversationId: 'conv-stale-overwrite', windowMode: 'bound', nodeId: nodeA.nodeId, hostId: 'codex',
      expectedRevision: 1, centerNodeId: center.nodeId,
    }),
    (err) => err?.code === 'PENDING_REBIND_CONFLICT' || err?.status === 409
  );

  // Auto-promote defers when bound target would displace busy sibling w-b
  const promoRes = await promotePendingRebind({
    db, cfg: initialCfg, configPath: cfgPath, subscriptionId: 'sub:alpha:worker', memberId: 'w-a',
    expectedRevision: 2, centerNodeId: center.nodeId,
  });
  assert.equal(promoRes.promoted, false);
  assert.equal(promoRes.deferred, true);
  assert.ok(db.getKv('pending_rebinds', {})['sub:alpha:worker:w-a'], 'deferred promote must retain pending record');
});

test('AC-3: purge (deleteSubscriptionData, deleteRepoData, rescopeRepoData) and subscriptions/save orphan pruning', async (t) => {
  const { cfgPath, db, center, nodeA } = seedFixture(t);
  const nowMs = Date.now();
  const base = (subId, memberId, scopeKey) => ({
    subscriptionId: subId, memberId, scopeKey, targetNodeId: nodeA.nodeId, targetHostId: 'codex',
    targetConversationId: `conv-${subId}-${memberId}`, windowMode: 'bound', requestedByNodeId: nodeA.nodeId,
    requestedByHostId: 'codex', requestedAtMs: nowMs, revision: 1, reason: 'test',
  });
  db.setKv('pending_rebinds', {
    'sub:alpha:worker:w-a': base('sub:alpha:worker', 'w-a', SCOPE_ALPHA),
    'sub:alpha:worker:w-b': base('sub:alpha:worker', 'w-b', SCOPE_ALPHA),
    'sub:alpha:planner:': base('sub:alpha:planner', '', SCOPE_ALPHA),
    'sub:beta:control:': base('sub:beta:control', '', SCOPE_BETA),
  }, nowMs);

  // deleteSubscriptionData removes all entries for that subscription only
  deleteSubscriptionData(db.conn, 'sub:alpha:planner');
  let kv = db.getKv('pending_rebinds', {});
  assert.equal(kv['sub:alpha:planner:'], undefined);
  assert.ok(kv['sub:alpha:worker:w-a']);
  assert.ok(kv['sub:beta:control:']);

  // rescopeRepoData rewrites scopeKey for matching entries only
  rescopeRepoData(db.conn, SCOPE_ALPHA, SCOPE_ALPHA_ALT, { nowMs });
  kv = db.getKv('pending_rebinds', {});
  assert.equal(kv['sub:alpha:worker:w-a'].scopeKey, SCOPE_ALPHA_ALT);
  assert.equal(kv['sub:beta:control:'].scopeKey, SCOPE_BETA);
  rescopeRepoData(db.conn, SCOPE_ALPHA_ALT, SCOPE_ALPHA, { nowMs });

  // POST /v1/subscriptions/save prunes disabled/removed poolMember and keeps active sibling
  const srv = await createControlServer({ db, identity: center, configPath: cfgPath, centerHostId: 'antigravity', livenessPollIntervalMs: 0 });
  t.after(() => srv.close());
  const workerSub = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:worker');
  const saveDisableMember = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      ...workerSub,
      poolMembers: workerSub.poolMembers.map((m) => (m.memberId === 'w-a' ? { ...m, enabled: false } : m)),
    },
  });
  assert.equal(saveDisableMember.status, 200);
  kv = db.getKv('pending_rebinds', {});
  assert.equal(kv['sub:alpha:worker:w-a'], undefined, 'disabled poolMember pending_rebind must be pruned');
  assert.ok(kv['sub:alpha:worker:w-b']);

  // ui_save_subscription prunes when switching routeMode away from pool or disabling subscription
  useIsolatedDataDir(t, path.dirname(cfgPath));
  const roleHandlers = new Map();
  registerRoleActions((name, def, handler) => roleHandlers.set(name, { def, handler }), {
    hostAdapter: getHostAdapter('antigravity'),
    stateRuntime: { buildStateForCall: async () => ({}) },
  });
  const latestWorker = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:worker');
  await roleHandlers.get('ui_save_subscription').handler({
    subscription: { ...latestWorker, routeMode: 'ephemeral', poolMembers: [] },
    syncMissingLabels: false,
  }, {});
  kv = db.getKv('pending_rebinds', {});
  assert.equal(kv['sub:alpha:worker:w-b'], undefined, 'routeMode leaving pool must prune member pending_rebinds');

  // deleteRepoData removes all entries for scopeKey even when subscriptionIds is empty
  deleteRepoData(db.conn, SCOPE_BETA, { subscriptionIds: [], nowMs });
  kv = db.getKv('pending_rebinds', {});
  assert.equal(kv['sub:beta:control:'], undefined);
});

test('AC-1/AC-2/AC-3 Judge regressions: CLI probe, cross-node redaction, local projection, monotonic rev, zero side-effects on 409/fail, remote clear host, prefix purge, and reject applyNow', async (t) => {
  const { centerDir, cfgPath, alphaPath, db, center, nodeA, nodeB } = seedFixture(t);
  useIsolatedDataDir(t, centerDir);
  const { upsertSubscription, saveConfig } = await import('../src/shared/config.mjs');
  const seededCfg = readDiskConfig(cfgPath);
  const withShortSub = upsertSubscription(seededCfg, {
    id: 'sub:alpha',
    scopeKey: SCOPE_ALPHA,
    repo: 'acme/alpha',
    name: 'AlphaShort',
    unit: 'Triage',
    role: 'triage',
    routeMode: 'per-role',
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    conversationId: 'conv-alpha-short',
    enabled: true,
  });
  saveConfig(withShortSub.config, cfgPath);

  // 1. CLI window bind probes Antigravity LS: RUNNING -> queue, unavailable -> queue, IDLE -> bind
  let lsMode = 'running';
  const lsSrv = http.createServer((req, res) => {
    req.resume();
    if (lsMode === 'unavailable') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unavailable' }));
      return;
    }
    const runState = lsMode === 'running' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      conversations: [{ id: 'conv-plan-center-1', state: { runState } }],
    }));
  });
  await new Promise((resolve) => lsSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => lsSrv.close(resolve)));
  const cliEnv = {
    ...process.env,
    GITHUB_TASK_DISPATCH_DATA_DIR: centerDir,
    GTD_HOST_ID: 'antigravity',
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsSrv.address().port}`,
    ANTIGRAVITY_CSRF_TOKEN: 'cli-mock-csrf',
  };

  const cliRunning = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--mode', 'unbind'],
    { env: cliEnv, configPath: cfgPath }
  );
  assert.equal(cliRunning.data.pending, true);
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner').conversationId, 'conv-plan-center-1');

  lsMode = 'unavailable';
  const cliUnavail = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--mode', 'unbind'],
    { env: cliEnv, configPath: cfgPath }
  );
  assert.equal(cliUnavail.data.pending, true);
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner').conversationId, 'conv-plan-center-1');

  lsMode = 'idle';
  await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--mode', 'unbind'],
    { env: cliEnv, configPath: cfgPath }
  );
  const cliIdle = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--conversation', 'conv-cli-idle'],
    { env: cliEnv, configPath: cfgPath }
  );
  assert.equal(cliIdle.data.pending, false);
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner').conversationId, 'conv-cli-idle');

  // 2. Local buildUiState scopes by sessionScopeKey and redacts reason; ui_bind_conversation & ui_wait_handshake redact reason
  const secretReason = `from ${alphaPath}/tmp api_key=supersecret999`;
  const mockAdapter = {
    ...getHostAdapter('antigravity'),
    listSessions: async () => ({ available: false, sessions: [] }),
  };
  const stateRuntime = createStateRuntime({
    hostAdapter: mockAdapter,
    sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false }), close: () => {} },
    slackOAuthManager: { getStatus: () => ({ active: false }) },
    server: {},
  });
  db.setKv('pending_rebinds', {
    'sub:alpha:planner:': {
      subscriptionId: 'sub:alpha:planner', memberId: '', scopeKey: SCOPE_ALPHA, targetNodeId: center.nodeId,
      targetHostId: 'antigravity', targetConversationId: 'conv-local-alpha', windowMode: 'bound',
      requestedByNodeId: center.nodeId, requestedByHostId: 'antigravity', requestedAtMs: Date.now(), revision: 5, reason: secretReason,
    },
    'sub:beta:control:': {
      subscriptionId: 'sub:beta:control', memberId: '', scopeKey: SCOPE_BETA, targetNodeId: nodeB.nodeId,
      targetHostId: 'antigravity', targetConversationId: 'conv-local-beta', windowMode: 'bound',
      requestedByNodeId: nodeB.nodeId, requestedByHostId: 'antigravity', requestedAtMs: Date.now(), revision: 1, reason: secretReason,
    },
  }, Date.now());
  const localUiScoped = stateRuntime.buildUiState(db, readDiskConfig(cfgPath), { sessionScopeKey: SCOPE_ALPHA });
  assert.equal(localUiScoped.pendingRebinds.length, 1);
  assert.equal(localUiScoped.pendingRebinds[0].scopeKey, SCOPE_ALPHA);
  assert.equal(localUiScoped.pendingRebinds[0].reason.includes('supersecret999'), false);
  assert.equal(localUiScoped.pendingRebinds[0].reason.includes(alphaPath), false);

  const coordinator = createHandshakeWaitCoordinator({ stateRuntime });
  const waitRedacted = await coordinator.waitForHandshake({
    action: 'bind', subscriptionId: 'sub:alpha:planner', prevConvId: 'conv-cli-idle', startedAt: 0, waitTimeoutMs: 1000,
  }, {});
  assert.equal(waitRedacted.structuredContent.pending, true);
  assert.equal(waitRedacted.structuredContent.pendingRebind.reason.includes('supersecret999'), false);
  assert.equal(waitRedacted.structuredContent.pendingRebind.reason.includes(alphaPath), false);

  // 3. Reject unauthorized applyNow in both HTTP route and ui_pending_rebind
  const roleHandlers = new Map();
  registerRoleActions((name, def, handler) => roleHandlers.set(name, { def, handler }), { hostAdapter: mockAdapter, stateRuntime });
  assert.equal(roleHandlers.get('ui_pending_rebind').def.inputSchema.action.safeParse('applyNow').success, false);
  db.setKv('pending_rebinds', {}, Date.now());

  const srv = await createControlServer({ db, identity: center, configPath: cfgPath, centerHostId: 'antigravity', livenessPollIntervalMs: 0 });
  t.after(() => srv.close());

  // 4. Cross-node apply by B for A's worker keeps A's bind_events owner, redacts B's response & displaced label, and lets A see handshake status
  db.acquireOccupancy({
    memberId: 'w-a', subscriptionId: 'sub:alpha:worker', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha',
    number: 301, slot: 'default', unit: 'Worker-1', conversationId: 'conv-wa-old',
  });
  const qByA = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-wb-keep', reason: secretReason,
  });
  assert.equal(qByA.status, 200);
  assert.equal(qByA.body.pending, true);
  const rev1 = qByA.body.pendingRebind.revision;

  const badActionHttp = await signedPost(srv, center, nodeA, '/v1/roles/pending-rebind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', action: 'applyNow',
  });
  assert.equal(badActionHttp.status, 400);
  assert.equal(badActionHttp.body.code, 'INVALID_PENDING_REBIND_ACTION');

  // Monotonic revision after cancel -> recreate must NOT reuse revision 1
  const cancelA = await signedPost(srv, center, nodeA, '/v1/roles/pending-rebind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', action: 'cancel', expectedRevision: rev1,
  });
  assert.equal(cancelA.status, 200);
  const qByARecreated = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-wb-keep',
  });
  assert.equal(qByARecreated.status, 200);
  assert.ok(qByARecreated.body.pendingRebind.revision > rev1, 'revision after cancel/recreate must strictly increase');
  const rev2 = qByARecreated.body.pendingRebind.revision;

  // Replay old revision=1 on cancel & apply -> 409 conflict without touching new record
  const staleCancel = await signedPost(srv, center, nodeA, '/v1/roles/pending-rebind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', action: 'cancel', expectedRevision: rev1,
  });
  assert.equal(staleCancel.status, 409);
  const staleApply = await signedPost(srv, center, nodeA, '/v1/roles/pending-rebind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', action: 'apply', expectedRevision: rev1,
  });
  assert.equal(staleApply.status, 409);

  // Zero side-effects on 409: expired pane_claimed stays untouched & new nonce is not persisted
  const expiredTs = Date.now() - 120_000;
  seedDispatchRow(db, {
    eventKey: 'ev:stale-pane-other', subscriptionId: 'sub:beta:control', scopeKey: SCOPE_BETA, repo: 'acme/beta',
    unit: 'Control', routeMode: 'per-role', status: 'pane_claimed', nowMs: expiredTs,
  });
  recordIdentifyNonce(db, 'nonce-b-owned-2', { conversationId: 'conv-nb-2', hostId: 'codex', nodeId: nodeB.nodeId }, { ownerNodeId: nodeB.nodeId, enforceOwnership: true });
  const seqBefore409 = srv.events.getLatestSeq();
  const nonceConflict409 = await signedPost(srv, center, nodeA, '/v1/handshakes/bind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-should-not-bind', nonce: 'nonce-b-owned-2',
  });
  assert.equal(nonceConflict409.status, 409);
  const staleRowAfter = db.conn.prepare('SELECT status, retry_count FROM dispatch_log WHERE event_key = ?').get('ev:stale-pane-other');
  assert.equal(staleRowAfter.status, 'pane_claimed');
  assert.equal(staleRowAfter.retry_count, 0);
  assert.equal(srv.events.getEventsSince({ sinceSeq: seqBefore409 }).events.some((e) => e.type === 'dispatch_queued'), false);

  const { executeBindWithPendingRebind, getIdentifyNonceResult: getNonceFn } = await loadPendingRebindsModule().then(async (m) => ({
    ...m,
    ...(await import('../src/shared/operations/handshake-store.mjs')),
  }));
  await assert.rejects(
    () => executeBindWithPendingRebind({
      db, configPath: cfgPath, subscriptionId: 'sub:alpha:worker', memberId: 'w-a',
      conversationId: 'conv-cas-fail', windowMode: 'bound', nodeId: nodeA.nodeId, hostId: 'codex',
      expectedRevision: rev1, nonce: 'nonce-cas-new-never-write', allowNonce: true, centerNodeId: center.nodeId,
    }),
    (err) => err?.code === 'PENDING_REBIND_CONFLICT'
  );
  assert.equal(getNonceFn(db, 'nonce-cas-new-never-write'), null, 'CAS 409 must not write new nonce');

  // Cross-node apply by nodeB on nodeA's worker w-a
  const applyByB = await signedPost(srv, center, nodeB, '/v1/roles/pending-rebind', {
    nodeId: nodeB.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', action: 'apply', expectedRevision: rev2,
  });
  assert.equal(applyByB.status, 200);
  assert.equal(applyByB.body.conversationId, '', 'cross-node apply response must redact conversationId');
  assert.equal(applyByB.body.lastBindEvent?.conversationId, '', 'cross-node apply response must redact lastBindEvent.conversationId');
  assert.equal(applyByB.body.lastBindEvent?.nodeId, nodeA.nodeId);
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:worker').poolMembers.find((m) => m.memberId === 'w-a').nodeId, nodeA.nodeId);
  const hsByB = await signedGet(srv, center, nodeB, '/v1/handshakes/status?action=bind&subscriptionId=sub%3Aalpha%3Aworker&memberId=w-a');
  assert.equal(hsByB.body.lastBindEvent?.conversationId, '');
  const hsByA = await signedGet(srv, center, nodeA, '/v1/handshakes/status?action=bind&subscriptionId=sub%3Aalpha%3Aworker&memberId=w-a');
  assert.equal(hsByA.body.lastBindEvent?.conversationId, 'conv-wb-keep');

  // 5. Required DB write failure (conversation_repo_bindings) fails loudly and rolls back disk config + bind_events
  db.conn.exec(`
    CREATE TRIGGER fail_conv_repo_binding BEFORE INSERT ON kv_store
    WHEN NEW.key = 'conversation_repo_bindings'
    BEGIN SELECT RAISE(ABORT, 'injected_binding_write_failure'); END;
    CREATE TRIGGER fail_conv_repo_binding_upd BEFORE UPDATE ON kv_store
    WHEN NEW.key = 'conversation_repo_bindings'
    BEGIN SELECT RAISE(ABORT, 'injected_binding_write_failure'); END;
  `);
  const beforeFailCfg = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner').conversationId;
  const beforeFailEvt = getBindEventRecord(db, { subscriptionId: 'sub:alpha:planner' });
  const failBindRes = await signedPost(srv, center, center, '/v1/roles/bind', {
    nodeId: center.nodeId, subscriptionId: 'sub:alpha:planner', hostId: 'antigravity', conversationId: 'conv-must-rollback',
  });
  assert.notEqual(failBindRes.status, 200);
  assert.equal(failBindRes.body.ok, false);
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner').conversationId, beforeFailCfg);
  assert.deepEqual(getBindEventRecord(db, { subscriptionId: 'sub:alpha:planner' }), beforeFailEvt);
  db.conn.exec('DROP TRIGGER fail_conv_repo_binding; DROP TRIGGER fail_conv_repo_binding_upd;');

  // 6. Remote unbind on pool member w-a resets it to Center ephemeral (no longer preserves remote nodeA/codex)
  db.releaseOccupancy({ scopeKey: SCOPE_ALPHA, subscriptionId: 'sub:alpha:worker', memberId: 'w-a' });
  const remoteUnbindCodex = await signedPost(srv, center, nodeB, '/v1/roles/bind', {
    nodeId: nodeB.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', windowMode: 'unbind',
  });
  assert.equal(remoteUnbindCodex.status, 200);
  assert.equal(remoteUnbindCodex.body.pending, false);
  const waAfterUnbind = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:worker').poolMembers.find((m) => m.memberId === 'w-a');
  assert.equal(waAfterUnbind.windowMode, 'ephemeral');
  assert.equal(waAfterUnbind.conversationId, '');
  assert.equal(waAfterUnbind.nodeId, center.nodeId);
  assert.equal(waAfterUnbind.hostId, 'antigravity');

  // 7. Exact subscriptionId matching in deleteSubscriptionData & pruneOrphanPendingRebindsForSubscription (sub:alpha vs sub:alpha:worker)
  db.setKv('pending_rebinds', {
    'sub:alpha:': {
      subscriptionId: 'sub:alpha', memberId: '', scopeKey: SCOPE_ALPHA, targetNodeId: nodeA.nodeId, targetHostId: 'codex',
      targetConversationId: 'conv-short', windowMode: 'bound', requestedByNodeId: nodeA.nodeId, requestedByHostId: 'codex', requestedAtMs: Date.now(), revision: 1, reason: 'short',
    },
    'sub:alpha:worker:w-a': {
      subscriptionId: 'sub:alpha:worker', memberId: 'w-a', scopeKey: SCOPE_ALPHA, targetNodeId: nodeA.nodeId, targetHostId: 'codex',
      targetConversationId: 'conv-worker-keep', windowMode: 'bound', requestedByNodeId: nodeA.nodeId, requestedByHostId: 'codex', requestedAtMs: Date.now(), revision: 10, reason: 'worker',
    },
  }, Date.now());
  deleteSubscriptionData(db.conn, 'sub:alpha');
  let kvAfterShortDel = db.getKv('pending_rebinds', {});
  assert.equal(kvAfterShortDel['sub:alpha:'], undefined);
  assert.ok(kvAfterShortDel['sub:alpha:worker:w-a'], 'deleting sub:alpha must NOT delete sub:alpha:worker pending_rebind');

  db.setKv('pending_rebinds', {
    ...kvAfterShortDel,
    'sub:alpha:': {
      subscriptionId: 'sub:alpha', memberId: '', scopeKey: SCOPE_ALPHA, targetNodeId: nodeA.nodeId, targetHostId: 'codex',
      targetConversationId: 'conv-short-2', windowMode: 'bound', requestedByNodeId: nodeA.nodeId, requestedByHostId: 'codex', requestedAtMs: Date.now(), revision: 2, reason: 'short2',
    },
  }, Date.now());
  const shortSub = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha');
  const disableShort = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: { ...shortSub, enabled: false },
  });
  assert.equal(disableShort.status, 200);
  kvAfterShortDel = db.getKv('pending_rebinds', {});
  assert.equal(kvAfterShortDel['sub:alpha:'], undefined);
  assert.ok(kvAfterShortDel['sub:alpha:worker:w-a'], 'disabling sub:alpha must NOT prune sub:alpha:worker pending_rebind');
});

test('AC-1/AC-2/AC-3 Judge Round-2 regressions: mixed-host CLI liveness, tx displaced recheck, HTTP expectedRevision CAS, and Center redaction', async (t) => {
  const { centerDir, dbPath, cfgPath, db, center, nodeA } = seedFixture(t);
  useIsolatedDataDir(t, centerDir);

  // 1. Mixed-host CLI: GTD_HOST_ID=antigravity + CODEX_THREAD_ID present without --host must NOT skip Antigravity LS probe;
  //    explicit --host codex still probes the currently bound Antigravity session before switching hostId.
  let lsMode = 'running';
  let lsProbeCount = 0;
  const lsSrv = http.createServer((req, res) => {
    req.resume();
    lsProbeCount += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      conversations: [{ id: 'conv-plan-center-1', state: { runState: lsMode === 'running' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' } }],
    }));
  });
  await new Promise((resolve) => lsSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => lsSrv.close(resolve)));
  const mixedCliEnv = {
    ...process.env,
    GITHUB_TASK_DISPATCH_DATA_DIR: centerDir,
    GTD_HOST_ID: 'antigravity',
    CODEX_THREAD_ID: 'cx-mixed-env-leak',
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsSrv.address().port}`,
    ANTIGRAVITY_CSRF_TOKEN: 'cli-mixed-csrf',
  };

  lsProbeCount = 0;
  const mixedQueue = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--mode', 'unbind'],
    { env: mixedCliEnv, configPath: cfgPath }
  );
  assert.ok(lsProbeCount >= 1, 'mixed env without --host must still probe Antigravity LS');
  assert.equal(mixedQueue.data.pending, true);
  assert.equal(mixedQueue.data.pendingRebind?.windowMode, 'unbind');
  const plannerAfterMixed = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner');
  assert.equal(plannerAfterMixed.hostId, 'antigravity');
  assert.equal(plannerAfterMixed.conversationId, 'conv-plan-center-1');

  lsProbeCount = 0;
  const crossHostQueue = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--host', 'codex', '--mode', 'unbind'],
    { env: mixedCliEnv, configPath: cfgPath }
  );
  assert.ok(lsProbeCount >= 1, 'explicit --host codex must still probe currently bound Antigravity session');
  assert.equal(crossHostQueue.data.pending, true);
  assert.equal(crossHostQueue.data.pendingRebind?.windowMode, 'unbind');
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner').hostId, 'antigravity');

  lsMode = 'idle';
  await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--mode', 'unbind'],
    { env: mixedCliEnv, configPath: cfgPath }
  );
  const crossHostIdle = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--host', 'codex', '--conversation', 'conv-mixed-codex-idle'],
    { env: mixedCliEnv, configPath: cfgPath }
  );
  assert.equal(crossHostIdle.data.pending, false);
  const plannerAfterCodex = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner');
  assert.equal(plannerAfterCodex.hostId, 'codex');
  assert.equal(plannerAfterCodex.conversationId, 'conv-mixed-codex-idle');

  // Restore planner back to antigravity after unbind for subsequent assertions
  await opBindConversation(db, readDiskConfig(cfgPath), {
    subscriptionId: 'sub:alpha:planner',
    windowMode: 'unbind',
    livenessProbe: 'none',
    configPath: cfgPath,
  });
  await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--host', 'antigravity', '--conversation', 'conv-plan-center-1'],
    { env: mixedCliEnv, configPath: cfgPath }
  );

  // 2. Auto-promote rechecks displaced targets inside BEGIN IMMEDIATE when a 2nd SQLite connection races in
  const { promotePendingRebind } = await loadPendingRebindsModule();
  db.setKv('pending_rebinds', {
    'sub:alpha:worker:w-a': {
      subscriptionId: 'sub:alpha:worker', memberId: 'w-a', scopeKey: SCOPE_ALPHA,
      targetNodeId: nodeA.nodeId, targetHostId: 'codex', targetConversationId: 'conv-wb-keep',
      windowMode: 'bound', requestedByNodeId: nodeA.nodeId, requestedByHostId: 'codex',
      requestedAtMs: Date.now(), revision: 2, reason: 'displace-race',
    },
  }, Date.now());
  const origExec = db.conn.exec.bind(db.conn);
  let raceInjected = false;
  db.conn.exec = (sql, ...rest) => {
    if (!raceInjected && typeof sql === 'string' && sql.toUpperCase().includes('BEGIN IMMEDIATE')) {
      raceInjected = true;
      const racingDb = new DispatchDb(dbPath);
      try {
        racingDb.acquireOccupancy({
          memberId: 'w-b', subscriptionId: 'sub:alpha:worker', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha',
          number: 399, slot: 'default', unit: 'Worker-2', conversationId: 'conv-wb-keep',
        });
      } finally {
        racingDb.close();
      }
    }
    return origExec(sql, ...rest);
  };
  const racePromo = await promotePendingRebind({
    db, cfg: readDiskConfig(cfgPath), configPath: cfgPath, subscriptionId: 'sub:alpha:worker', memberId: 'w-a',
    expectedRevision: 2, centerNodeId: center.nodeId,
  });
  db.conn.exec = origExec;
  assert.equal(raceInjected, true);
  assert.equal(racePromo.promoted, false);
  assert.equal(racePromo.deferred, true);
  assert.equal(racePromo.reason, 'displaced_target_busy');
  const cfgAfterRace = readDiskConfig(cfgPath);
  const membersAfterRace = cfgAfterRace.subscriptions.find((s) => s.id === 'sub:alpha:worker').poolMembers;
  assert.equal(membersAfterRace.find((m) => m.memberId === 'w-b').conversationId, 'conv-wb-keep');
  assert.equal(membersAfterRace.find((m) => m.memberId === 'w-a').conversationId, 'conv-wa-old');
  assert.ok(db.getKv('pending_rebinds', {})['sub:alpha:worker:w-a'], 'raced promote must retain pending_rebind');
  db.releaseOccupancy({ scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', number: 399, slot: 'default', memberId: 'w-b' });
  db.setKv('pending_rebinds', {}, Date.now());

  // 3. HTTP /v1/roles/bind and /v1/handshakes/bind enforce expectedRevision CAS with zero side effects
  const srv = await createControlServer({ db, identity: center, configPath: cfgPath, centerHostId: 'antigravity', livenessPollIntervalMs: 0 });
  t.after(() => srv.close());

  db.acquireOccupancy({
    memberId: 'w-a', subscriptionId: 'sub:alpha:worker', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha',
    number: 302, slot: 'default', unit: 'Worker-1', conversationId: 'conv-wa-old',
  });
  const qRev1 = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-wa-rev1',
  });
  assert.equal(qRev1.status, 200);
  assert.equal(qRev1.body.pendingRebind?.revision, 1);

  const qRev2 = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-wa-rev2',
  });
  assert.equal(qRev2.status, 200);
  assert.equal(qRev2.body.pendingRebind?.revision, 2);

  seedDispatchRow(db, {
    eventKey: 'ev:cas-http-stale', subscriptionId: 'sub:beta:control', scopeKey: SCOPE_BETA, repo: 'acme/beta',
    unit: 'Control', routeMode: 'per-role', status: 'pane_claimed', nowMs: Date.now() - 120_000,
  });
  const seqBeforeHttpCas = srv.events.getLatestSeq();

  for (const [routePath, payload] of [
    ['/v1/roles/bind', { nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-stale-role', expectedRevision: 1 }],
    ['/v1/roles/bind', { nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-wa-old', expectedRevision: 1 }],
    ['/v1/handshakes/bind', { nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-stale-hs', expectedRevision: 1, nonce: 'nonce-http-cas-never-write' }],
  ]) {
    const staleRes = await signedPost(srv, center, nodeA, routePath, payload);
    assert.equal(staleRes.status, 409, `${routePath} stale expectedRevision must return 409`);
    assert.equal(staleRes.body.code, 'PENDING_REBIND_CONFLICT');
  }

  const badRevRes = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-bad-rev', expectedRevision: '1',
  });
  assert.equal(badRevRes.status, 400);
  assert.equal(badRevRes.body.code, 'INVALID_REVISION');

  assert.equal(getIdentifyNonceResult(db, 'nonce-http-cas-never-write'), null);
  assert.equal(db.getKv('pending_rebinds', {})['sub:alpha:worker:w-a']?.revision, 2);
  assert.equal(db.getKv('pending_rebinds', {})['sub:alpha:worker:w-a']?.targetConversationId, 'conv-wa-rev2');
  assert.equal(db.conn.prepare('SELECT status FROM dispatch_log WHERE event_key = ?').get('ev:cas-http-stale').status, 'pane_claimed');
  assert.equal(srv.events.getEventsSince({ sinceSeq: seqBeforeHttpCas }).events.length, 0);

  // Matching expectedRevision succeeds cleanly
  const matchRevRes = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId, subscriptionId: 'sub:alpha:worker', memberId: 'w-a', hostId: 'codex', conversationId: 'conv-wa-rev3', expectedRevision: 2,
  });
  assert.equal(matchRevRes.status, 200);
  assert.equal(matchRevRes.body.pendingRebind?.revision, 3);

  // 4. Center local buildUiState, ui_wait_handshake, and ui_pending_rebind redact remote targetConversationId while preserving Center local
  db.setKv('pending_rebinds', {
    ...db.getKv('pending_rebinds', {}),
    'sub:alpha:planner:': {
      subscriptionId: 'sub:alpha:planner', memberId: '', scopeKey: SCOPE_ALPHA,
      targetNodeId: center.nodeId, targetHostId: 'antigravity', targetConversationId: 'conv-center-visible',
      windowMode: 'bound', requestedByNodeId: center.nodeId, requestedByHostId: 'antigravity',
      requestedAtMs: Date.now(), revision: 9, reason: 'local-center',
    },
  }, Date.now());
  const mockAdapter = {
    ...getHostAdapter('antigravity'),
    listSessions: async () => ({ available: false, sessions: [] }),
  };
  const stateRuntime = createStateRuntime({
    hostAdapter: mockAdapter,
    sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false }), close: () => {} },
    slackOAuthManager: { getStatus: () => ({ active: false }) },
    server: {},
  });
  const localUi = stateRuntime.buildUiState(db, readDiskConfig(cfgPath), { sessionScopeKey: SCOPE_ALPHA });
  const remoteUiPending = localUi.pendingRebinds.find((r) => r.subscriptionId === 'sub:alpha:worker' && r.memberId === 'w-a');
  const localUiPending = localUi.pendingRebinds.find((r) => r.subscriptionId === 'sub:alpha:planner');
  assert.equal(remoteUiPending?.targetConversationId, '', 'Center buildUiState must redact remote targetConversationId');
  assert.equal(localUiPending?.targetConversationId, 'conv-center-visible', 'Center buildUiState must keep local targetConversationId');

  const coordinator = createHandshakeWaitCoordinator({ stateRuntime });
  const waitRemote = await coordinator.waitForHandshake({
    action: 'bind', subscriptionId: 'sub:alpha:worker', memberId: 'w-a', prevConvId: 'conv-wa-old', startedAt: 0, waitTimeoutMs: 500,
  }, {});
  assert.equal(waitRemote.structuredContent.pending, true);
  assert.equal(waitRemote.structuredContent.pendingRebind?.targetConversationId, '');
  assert.equal(waitRemote.structuredContent.conversationId, '');

  const waitLocal = await coordinator.waitForHandshake({
    action: 'bind', subscriptionId: 'sub:alpha:planner', prevConvId: 'conv-plan-center-1', startedAt: 0, waitTimeoutMs: 500,
  }, {});
  assert.equal(waitLocal.structuredContent.pending, true);
  assert.equal(waitLocal.structuredContent.pendingRebind?.targetConversationId, 'conv-center-visible');
  assert.equal(waitLocal.structuredContent.conversationId, 'conv-center-visible');

  const roleHandlers = new Map();
  registerRoleActions((name, def, handler) => roleHandlers.set(name, { def, handler }), { hostAdapter: mockAdapter, stateRuntime });
  const uiApplyRemote = await roleHandlers.get('ui_pending_rebind').handler({
    subscriptionId: 'sub:alpha:worker', memberId: 'w-a', action: 'apply', expectedRevision: 3,
  }, {});
  assert.equal(uiApplyRemote.structuredContent.applied, true);
  assert.equal(uiApplyRemote.structuredContent.conversationId, '', 'Center ui_pending_rebind apply must redact remote conversationId');
  assert.equal(uiApplyRemote.structuredContent.lastBindEvent?.conversationId, '');
});

test('AC-1/AC-3 Judge Round-3 regressions: implicit Center empty hostId probes active Center host and distinguishes cross-host switch from noop', async (t) => {
  const { centerDir, cfgPath } = seedFixture(t);
  useIsolatedDataDir(t, centerDir);
  const { upsertSubscription, saveConfig } = await import('../src/shared/config.mjs');

  let lsMode = 'running';
  let lsProbeCount = 0;
  const lsSrv = http.createServer((req, res) => {
    req.resume();
    lsProbeCount += 1;
    if (lsMode === 'unavailable') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unavailable' }));
      return;
    }
    const runState = lsMode === 'running' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      conversations: [
        { id: 'conv-implicit-host', state: { runState } },
        { id: 'conv-explicit-host', state: { runState } },
      ],
    }));
  });
  await new Promise((resolve) => lsSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => lsSrv.close(resolve)));

  const seedImplicitAndExplicit = () => {
    let cfg = readDiskConfig(cfgPath);
    cfg = upsertSubscription(cfg, {
      id: 'sub:alpha:planner-implicit',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      name: 'PlannerImplicit',
      unit: 'PlannerImplicit',
      role: 'custom',
      routeMode: 'per-role',
      nodeId: '',
      hostId: '',
      conversationId: 'conv-implicit-host',
      enabled: true,
    }).config;
    cfg = upsertSubscription(cfg, {
      id: 'sub:alpha:planner-explicit',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      name: 'PlannerExplicit',
      unit: 'PlannerExplicit',
      role: 'custom',
      routeMode: 'per-role',
      nodeId: '',
      hostId: 'antigravity',
      conversationId: 'conv-explicit-host',
      enabled: true,
    }).config;
    saveConfig(cfg, cfgPath);
  };
  seedImplicitAndExplicit();

  const cliEnv = {
    ...process.env,
    GITHUB_TASK_DISPATCH_DATA_DIR: centerDir,
    GTD_HOST_ID: 'antigravity',
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsSrv.address().port}`,
    ANTIGRAVITY_CSRF_TOKEN: 'round3-mock-csrf',
  };

  // 1. RUNNING -> both implicit (hostId='') and explicit (hostId='antigravity') probe LS once and queue unbind pendingRebind
  lsMode = 'running';
  for (const [subId, origConv, origHost] of [
    ['sub:alpha:planner-implicit', 'conv-implicit-host', ''],
    ['sub:alpha:planner-explicit', 'conv-explicit-host', 'antigravity'],
  ]) {
    lsProbeCount = 0;
    const res = await runCli(
      ['window', 'bind', '--sub', subId, '--host', 'codex', '--mode', 'unbind'],
      { env: cliEnv, configPath: cfgPath }
    );
    assert.equal(lsProbeCount, 1, `${subId} RUNNING must probe active Center LS once`);
    assert.equal(res.data.pending, true);
    assert.equal(res.data.pendingRebind?.windowMode, 'unbind');
    const diskSub = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === subId);
    assert.equal(diskSub.hostId, origHost);
    assert.equal(diskSub.conversationId, origConv);
  }

  // 2. API unavailable -> both implicit and explicit probe LS once, fail closed, and keep disk unchanged
  lsMode = 'unavailable';
  for (const [subId, origConv, origHost] of [
    ['sub:alpha:planner-implicit', 'conv-implicit-host', ''],
    ['sub:alpha:planner-explicit', 'conv-explicit-host', 'antigravity'],
  ]) {
    lsProbeCount = 0;
    const res = await runCli(
      ['window', 'bind', '--sub', subId, '--host', 'codex', '--mode', 'unbind'],
      { env: cliEnv, configPath: cfgPath }
    );
    assert.equal(lsProbeCount, 1, `${subId} unavailable must probe active Center LS once`);
    assert.equal(res.data.pending, true);
    assert.equal(res.data.pendingRebind?.windowMode, 'unbind');
    const diskSub = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === subId);
    assert.equal(diskSub.hostId, origHost);
    assert.equal(diskSub.conversationId, origConv);
  }

  // 3. IDLE + same conversationId, switching host to --host codex -> 409 ROLE_ALREADY_BOUND without unbind; after unbind -> binds codex
  lsMode = 'idle';
  for (const [subId, origConv] of [
    ['sub:alpha:planner-implicit', 'conv-implicit-host'],
    ['sub:alpha:planner-explicit', 'conv-explicit-host'],
  ]) {
    lsProbeCount = 0;
    await assert.rejects(
      () =>
        runCli(
          ['window', 'bind', '--sub', subId, '--host', 'codex', '--conversation', origConv],
          { env: cliEnv, configPath: cfgPath }
        ),
      (err) => err?.code === 'ROLE_ALREADY_BOUND'
    );
    assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === subId).conversationId, origConv);
    await runCli(['window', 'bind', '--sub', subId, '--mode', 'unbind'], { env: cliEnv, configPath: cfgPath });
    const res = await runCli(
      ['window', 'bind', '--sub', subId, '--host', 'codex', '--conversation', origConv],
      { env: cliEnv, configPath: cfgPath }
    );
    assert.equal(res.data.pending, false);
    assert.equal(res.data.noop, false);
    const diskSub = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === subId);
    assert.equal(diskSub.hostId, 'codex');
    assert.equal(diskSub.conversationId, origConv);
  }

  // 4. IDLE + new conversationId on fresh implicit Center binding + same-host noop check
  seedImplicitAndExplicit();
  lsProbeCount = 0;
  const implicitSameHostNoop = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner-implicit', '--conversation', 'conv-implicit-host'],
    { env: cliEnv, configPath: cfgPath }
  );
  assert.equal(implicitSameHostNoop.data.pending, false);
  assert.equal(implicitSameHostNoop.data.noop, true, 'same conversationId without --host on Center antigravity is noop');
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner-implicit').hostId, '');

  await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner-implicit', '--mode', 'unbind'],
    { env: cliEnv, configPath: cfgPath }
  );
  lsProbeCount = 0;
  const implicitIdleNewConv = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner-implicit', '--host', 'codex', '--conversation', 'conv-codex-idle-new'],
    { env: cliEnv, configPath: cfgPath }
  );
  assert.equal(lsProbeCount, 0);
  assert.equal(implicitIdleNewConv.data.pending, false);
  assert.equal(implicitIdleNewConv.data.noop, false);
  const diskAfterIdleNew = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner-implicit');
  assert.equal(diskAfterIdleNew.hostId, 'codex');
  assert.equal(diskAfterIdleNew.conversationId, 'conv-codex-idle-new');
});

test('AC-3 r3 CLI explicit --conversation anti-pollution regression matrix', async (t) => {
  const { centerDir, cfgPath, db, center } = seedFixture(t);
  useIsolatedDataDir(t, centerDir);
  const { upsertSubscription, saveConfig } = await import('../src/shared/config.mjs');

  let lsMode = 'idle';
  let lsProbeCount = 0;
  const lsSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      if (body.pageSize === 50) {
        lsProbeCount += 1;
      }
      const runState = lsMode === 'running' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        conversations: [
          { id: 'conv-plan-center-1', state: { runState } },
          { id: 'conv-plan-new-2', state: { runState } },
        ],
      }));
    });
  });
  await new Promise((resolve) => lsSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => lsSrv.close(resolve)));

  const buildCleanCliEnv = (overrides = {}) => {
    const env = {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: centerDir,
      GITHUB_TASK_DISPATCH_CODEX_BIN: '/nonexistent/codex',
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsSrv.address().port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'r3-mock-csrf',
    };
    for (const k of [
      'GTD_HOST_ID',
      'GTD_HOST',
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_PROJECT_ID',
      'CLAUDE_CODE_SESSION_ID',
      'GTD_CONVERSATION_ID',
      'MCP_CONVERSATION_ID',
      'CODEX_THREAD_ID',
    ]) {
      delete env[k];
    }
    return { ...env, ...overrides };
  };

  const reseedPlanner = () => {
    let cfg = readDiskConfig(cfgPath);
    cfg = upsertSubscription(cfg, {
      id: 'sub:alpha:planner',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      name: 'Planner',
      unit: 'Planner',
      role: 'planner',
      routeMode: 'per-role',
      nodeId: '',
      hostId: 'antigravity',
      conversationId: 'conv-plan-center-1',
      model: 'pro',
      fallbackModels: ['flash', 'pro'],
      enabled: true,
    }).config;
    saveConfig(cfg, cfgPath);
    db.setKv('pending_rebinds', {}, Date.now());
  };

  // 1. window bind same-value collision (CODEX_THREAD_ID === --conversation, no --host, no GTD_HOST_ID)
  reseedPlanner();
  lsMode = 'idle';
  lsProbeCount = 0;
  const sameConvIdle = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--conversation', 'conv-plan-center-1'],
    { env: buildCleanCliEnv({ CODEX_THREAD_ID: 'conv-plan-center-1' }), configPath: cfgPath }
  );
  assert.equal(lsProbeCount, 1);
  assert.equal(sameConvIdle.data.pending, false);
  assert.equal(sameConvIdle.data.noop, true, 'same-value explicit --conversation must remain noop on antigravity');
  assert.equal(sameConvIdle.data.host, undefined);
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner').hostId, 'antigravity');

  lsMode = 'running';
  lsProbeCount = 0;
  const sameConvRunning = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--conversation', 'conv-plan-center-1'],
    { env: buildCleanCliEnv({ CODEX_THREAD_ID: 'conv-plan-center-1' }), configPath: cfgPath }
  );
  assert.equal(lsProbeCount, 1);
  assert.equal(sameConvRunning.data.pending, false);
  assert.equal(sameConvRunning.data.noop, true, 'same-value explicit --conversation while RUNNING must be noop without pendingRebind');
  assert.equal(db.getKv('pending_rebinds', {})['sub:alpha:planner:'], undefined);

  // 2. window bind different-value requires explicit unbind first (409 ROLE_ALREADY_BOUND without unbind)
  reseedPlanner();
  lsMode = 'idle';
  lsProbeCount = 0;
  await assert.rejects(
    () =>
      runCli(
        ['window', 'bind', '--sub', 'sub:alpha:planner', '--conversation', 'conv-plan-new-2'],
        { env: buildCleanCliEnv({ CODEX_THREAD_ID: 'cx-other-999' }), configPath: cfgPath }
      ),
    (err) => err?.code === 'ROLE_ALREADY_BOUND'
  );
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner').conversationId, 'conv-plan-center-1');
  await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--mode', 'unbind'],
    { env: buildCleanCliEnv({ CODEX_THREAD_ID: 'cx-other-999' }), configPath: cfgPath }
  );
  lsProbeCount = 0;
  const diffConvIdle = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--conversation', 'conv-plan-new-2'],
    { env: buildCleanCliEnv({ CODEX_THREAD_ID: 'cx-other-999' }), configPath: cfgPath }
  );
  assert.equal(lsProbeCount, 0);
  assert.equal(diffConvIdle.data.pending, false);
  assert.equal(diffConvIdle.data.noop, false);
  const diskAfterDiff = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner');
  assert.equal(diskAfterDiff.hostId, 'antigravity');
  assert.equal(diskAfterDiff.conversationId, 'conv-plan-new-2');

  // 3. window identify same-value collision & different-value control (valid --nonce, no --host, no GTD_HOST_ID)
  for (const [label, codexThreadId, nonce] of [
    ['same-value', 'conv-plan-center-1', 'nonce-r3-id-same-1'],
    ['diff-value', 'cx-other-999', 'nonce-r3-id-diff-1'],
  ]) {
    const idRes = await runCli(
      ['window', 'identify', '--conversation', 'conv-plan-center-1', '--nonce', nonce],
      { env: buildCleanCliEnv({ CODEX_THREAD_ID: codexThreadId }), configPath: cfgPath }
    );
    assert.equal(idRes.data.host, undefined, `${label}: window identify response must omit host`);
    assert.equal(db.getKv('identified_window', {}).host, undefined, `${label}: identified_window KV must omit host`);
    assert.equal(getIdentifyNonceResult(db, nonce)?.host, undefined, `${label}: identify_nonces KV must omit host`);
  }

  // 4. Clearing mode isolation (clustered --mode unbind resets non-Control to Center ephemeral; bound per-role cannot switch directly to ephemeral)
  lsMode = 'idle';
  for (const rawMode of ['unbind', ' unbind ']) {
    for (const extraConvArgs of [[], ['--conversation', 'cx-clear-1']]) {
      reseedPlanner();
      const clearRes = await runCli(
        ['window', 'bind', '--sub', 'sub:alpha:planner', '--mode', rawMode, ...extraConvArgs],
        { env: buildCleanCliEnv({ CODEX_THREAD_ID: 'cx-clear-1' }), configPath: cfgPath }
      );
      assert.equal(clearRes.data.pending, false, `mode=${JSON.stringify(rawMode)} must not queue pendingRebind`);
      assert.equal(clearRes.data.host, undefined, `mode=${JSON.stringify(rawMode)} must not leak env host`);
      const diskSub = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner');
      assert.equal(diskSub.hostId, 'antigravity', `mode=${JSON.stringify(rawMode)} must reset hostId to Center`);
      assert.equal(diskSub.nodeId, center.nodeId, `mode=${JSON.stringify(rawMode)} must reset nodeId to Center`);
      assert.equal(diskSub.conversationId, '', `mode=${JSON.stringify(rawMode)} must clear conversationId`);
      assert.equal(diskSub.routeMode, 'ephemeral');
    }
  }
  for (const rawMode of ['ephemeral', ' ephemeral ']) {
    reseedPlanner();
    await assert.rejects(
      () =>
        runCli(
          ['window', 'bind', '--sub', 'sub:alpha:planner', '--mode', rawMode],
          { env: buildCleanCliEnv({ CODEX_THREAD_ID: 'cx-clear-1' }), configPath: cfgPath }
        ),
      (err) => err?.code === 'ROLE_ALREADY_BOUND'
    );
    await runCli(['window', 'bind', '--sub', 'sub:alpha:planner', '--mode', 'unbind'], { env: buildCleanCliEnv(), configPath: cfgPath });
    const clearEph = await runCli(
      ['window', 'bind', '--sub', 'sub:alpha:planner', '--mode', rawMode, '--conversation', 'cx-clear-1'],
      { env: buildCleanCliEnv({ CODEX_THREAD_ID: 'cx-clear-1' }), configPath: cfgPath }
    );
    assert.equal(clearEph.data.pending, false);
    assert.equal(clearEph.data.host, undefined);
    const diskEph = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner');
    assert.equal(diskEph.routeMode, 'ephemeral');
    assert.equal(diskEph.conversationId, '');
  }

  // 5. Positive preservation controls
  // 5a. Explicit --host codex --conversation conv-plan-center-1 after unbind
  reseedPlanner();
  lsMode = 'idle';
  await runCli(['window', 'bind', '--sub', 'sub:alpha:planner', '--mode', 'unbind'], { env: buildCleanCliEnv(), configPath: cfgPath });
  lsProbeCount = 0;
  const explicitCodex = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--host', 'codex', '--conversation', 'conv-plan-center-1'],
    { env: buildCleanCliEnv(), configPath: cfgPath }
  );
  assert.equal(lsProbeCount, 0);
  assert.equal(explicitCodex.data.pending, false);
  assert.equal(explicitCodex.data.noop, false);
  assert.equal(explicitCodex.data.host, 'codex');
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner').hostId, 'codex');

  // 5b. Omit --conversation with CODEX_THREAD_ID='cx-auto-1' after unbind (no --host, no GTD_HOST_ID, LS idle)
  reseedPlanner();
  await runCli(['window', 'bind', '--sub', 'sub:alpha:planner', '--mode', 'unbind'], { env: buildCleanCliEnv(), configPath: cfgPath });
  const autoIdentify = await runCli(
    ['window', 'identify', '--nonce', 'nonce-r3-auto-1'],
    { env: buildCleanCliEnv({ CODEX_THREAD_ID: 'cx-auto-1' }), configPath: cfgPath }
  );
  assert.equal(autoIdentify.data.conversationId, 'cx-auto-1');
  assert.equal(autoIdentify.data.host, 'codex');
  assert.equal(db.getKv('identified_window', {}).host, 'codex');
  assert.equal(getIdentifyNonceResult(db, 'nonce-r3-auto-1')?.host, 'codex');

  const autoBind = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner'],
    { env: buildCleanCliEnv({ CODEX_THREAD_ID: 'cx-auto-1' }), configPath: cfgPath }
  );
  assert.equal(autoBind.data.pending, false);
  assert.equal(autoBind.data.noop, false);
  assert.equal(autoBind.data.conversationId, 'cx-auto-1');
  assert.equal(autoBind.data.host, 'codex');
  const diskAfterAuto = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner');
  assert.equal(diskAfterAuto.hostId, 'codex');
  assert.equal(diskAfterAuto.conversationId, 'cx-auto-1');

  // 5c. GTD_HOST_ID=codex + --conversation cx-same after unbind resolves hostId='codex' via centerAdapter
  reseedPlanner();
  await runCli(['window', 'bind', '--sub', 'sub:alpha:planner', '--mode', 'unbind'], { env: buildCleanCliEnv(), configPath: cfgPath });
  const envHostBind = await runCli(
    ['window', 'bind', '--sub', 'sub:alpha:planner', '--conversation', 'cx-same'],
    { env: buildCleanCliEnv({ GTD_HOST_ID: 'codex' }), configPath: cfgPath }
  );
  assert.equal(envHostBind.data.pending, false);
  assert.equal(envHostBind.data.noop, false);
  const diskAfterEnvHost = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner');
  assert.equal(diskAfterEnvHost.hostId, 'codex');
  assert.equal(diskAfterEnvHost.conversationId, 'cx-same');
});

test('Issue #307 AC-1/AC-2/AC-3: Center local rebind omitting nodeId overrides stale remote nodeId/hostId and clears offline badge', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { isTargetHostOffline } from '@/lib/binding-status';`
  );
  const { centerDir, cfgPath, db, center, nodeA } = seedFixture(t);
  useIsolatedDataDir(t, centerDir);
  const { upsertSubscription, saveConfig } = await import('../src/shared/config.mjs');
  const { promotePendingRebind } = await loadPendingRebindsModule();

  // Seed offline/revoked remote host runtime for nodeA/codex + remote-bound judge role
  const nowMs = Date.now();
  db.upsertHostRuntime({
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    status: 'offline',
    lastHeartbeatAt: nowMs - 600_000,
    capabilities: getHostAdapter('codex').capabilities,
  }, nowMs);
  db.conn.prepare('UPDATE trusted_peers SET revoked_at = ? WHERE node_id = ?').run(nowMs, nodeA.nodeId);

  const seedRemoteJudge = (convId = 'conv-remote-codex-1') => {
    const cfg = upsertSubscription(readDiskConfig(cfgPath), {
      id: 'sub:alpha:judge',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      name: 'Judge',
      unit: 'Judge',
      role: 'judge',
      routeMode: 'per-role',
      nodeId: nodeA.nodeId,
      hostId: 'codex',
      conversationId: convId,
      enabled: true,
    }).config;
    saveConfig(cfg, cfgPath);
  };
  seedRemoteJudge();

  const hostAdapter = {
    ...getHostAdapter('antigravity'),
    listSessions: async () => ({ available: true, sessions: [] }),
  };
  const stateRuntime = createStateRuntime({
    hostAdapter,
    sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: nowMs, lastError: '', updatedAt: nowMs, stale: false }), close: () => {} },
    slackOAuthManager: { getStatus: () => ({ active: false }) },
    server: {},
  });
  const roleHandlers = new Map();
  registerRoleActions((name, def, handler) => roleHandlers.set(name, { def, handler }), { hostAdapter, stateRuntime });

  // Pre-condition: remote-bound judge is flagged offline in Center UI
  const beforeSub = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:judge');
  assert.equal(
    ui.isTargetHostOffline(beforeSub, db.listHostRuntimes({ nowMs }), { centerNodeId: center.nodeId, controlOnline: true }),
    true
  );

  // 1a. AC-1: Bound remote per-role judge rejects direct Center overwrite (ROLE_ALREADY_BOUND);
  // after unbind (or when legacy empty convId has stale nodeId/hostId), Center ui_bind_conversation omitting nodeId/hostId overrides nodeA/codex
  const blockedJudge = await roleHandlers.get('ui_bind_conversation').handler({
    subscriptionId: 'sub:alpha:judge',
    conversationId: 'conv-center-agy-1',
    windowMode: 'bound',
  }, {});
  assert.equal(blockedJudge.structuredContent.ok, false);
  assert.equal(blockedJudge.structuredContent.code, 'ROLE_ALREADY_BOUND');

  // Seed legacy empty convId with stale nodeA/codex -> Center local rebind omitting nodeId/hostId overrides stale remote nodeId/hostId
  seedRemoteJudge('');
  const rebindJudge = await roleHandlers.get('ui_bind_conversation').handler({
    subscriptionId: 'sub:alpha:judge',
    conversationId: 'conv-center-agy-1',
    windowMode: 'bound',
  }, {});
  assert.equal(rebindJudge.structuredContent.pending, false);
  assert.equal(rebindJudge.structuredContent.noop, false);
  assert.equal(rebindJudge.structuredContent.boundConversationId, 'conv-center-agy-1');
  const judgeAfter = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:judge');
  assert.equal(judgeAfter.nodeId, center.nodeId);
  assert.equal(judgeAfter.hostId, 'antigravity');
  assert.equal(judgeAfter.conversationId, 'conv-center-agy-1');
  assert.notEqual(judgeAfter.nodeId, nodeA.nodeId);
  assert.notEqual(judgeAfter.hostId, 'codex');
  const judgeBindEvt = getBindEventRecord(db, { subscriptionId: 'sub:alpha:judge' });
  assert.equal(judgeBindEvt?.nodeId, center.nodeId);
  assert.equal(judgeBindEvt?.hostId, 'antigravity');
  assert.equal(judgeBindEvt?.conversationId, 'conv-center-agy-1');
  assert.equal(db.getKv('last_bind_event', null)?.nodeId, center.nodeId);
  assert.equal(db.getKv('last_bind_event', null)?.hostId, 'antigravity');
  assert.equal(
    ui.isTargetHostOffline(
      rebindJudge.structuredContent.state.config.subscriptions.find((s) => s.id === 'sub:alpha:judge'),
      rebindJudge.structuredContent.state.hostRuntimes,
      { centerNodeId: center.nodeId, controlOnline: true }
    ),
    false
  );

  // 1b. Unbind remote (nodeA, codex) judge then bind same conversationId on Center must NOT be noop
  seedRemoteJudge('conv-shared-switch');
  await roleHandlers.get('ui_bind_conversation').handler({
    subscriptionId: 'sub:alpha:judge',
    windowMode: 'unbind',
  }, {});
  const sameConvSwitch = await roleHandlers.get('ui_bind_conversation').handler({
    subscriptionId: 'sub:alpha:judge',
    conversationId: 'conv-shared-switch',
    windowMode: 'bound',
  }, {});
  assert.equal(sameConvSwitch.structuredContent.noop, false);
  const judgeSameConvAfter = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:judge');
  assert.equal(judgeSameConvAfter.nodeId, center.nodeId);
  assert.equal(judgeSameConvAfter.hostId, 'antigravity');

  // 1c. Pool member bound to (nodeA, codex) rebound from Center omitting nodeId overrides member scope
  const rebindMember = await roleHandlers.get('ui_bind_conversation').handler({
    subscriptionId: 'sub:alpha:worker',
    memberId: 'w-a',
    conversationId: 'conv-wa-center-1',
    windowMode: 'bound',
  }, {});
  assert.equal(rebindMember.structuredContent.pending, false);
  const waAfter = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:worker').poolMembers.find((m) => m.memberId === 'w-a');
  assert.equal(waAfter.nodeId, center.nodeId);
  assert.equal(waAfter.hostId, 'antigravity');
  assert.equal(waAfter.conversationId, 'conv-wa-center-1');
  const waEvt = getBindEventRecord(db, { subscriptionId: 'sub:alpha:worker', memberId: 'w-a' });
  assert.equal(waEvt?.nodeId, center.nodeId);
  assert.equal(waEvt?.hostId, 'antigravity');

  // 1d. Busy queue -> promotePendingRebind preserves Center targetNodeId/targetHostId override (when unbound with active occupancy)
  seedRemoteJudge('');
  db.acquireOccupancy({
    memberId: 'judge-slot',
    subscriptionId: 'sub:alpha:judge',
    scopeKey: SCOPE_ALPHA,
    repo: 'acme/alpha',
    number: 307,
    slot: 'default',
    unit: 'Judge',
    conversationId: 'conv-remote-busy',
  });
  const queuedRebind = await roleHandlers.get('ui_bind_conversation').handler({
    subscriptionId: 'sub:alpha:judge',
    conversationId: 'conv-center-promoted',
    windowMode: 'bound',
  }, {});
  assert.equal(queuedRebind.structuredContent.pending, true);
  assert.equal(queuedRebind.structuredContent.pendingRebind?.targetNodeId, center.nodeId);
  assert.equal(queuedRebind.structuredContent.pendingRebind?.targetHostId, 'antigravity');
  db.releaseOccupancy({ scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', number: 307, slot: 'default' });
  const promoted = await promotePendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:judge',
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
  });
  assert.equal(promoted.promoted, true);
  const judgePromoted = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:judge');
  assert.equal(judgePromoted.nodeId, center.nodeId);
  assert.equal(judgePromoted.hostId, 'antigravity');
  assert.equal(judgePromoted.conversationId, 'conv-center-promoted');

  // 2. AC-2: opBindConversation omitting nodeId overrides stale remote nodeId/hostId (both clustered and standalone)
  seedRemoteJudge('');
  const opResClustered = await opBindConversation(db, readDiskConfig(cfgPath), {
    subscriptionId: 'sub:alpha:judge',
    conversationId: 'conv-op-center-1',
    windowMode: 'bound',
    hostAdapter,
    configPath: cfgPath,
  });
  assert.equal(opResClustered.pending, false);
  assert.equal(opResClustered.noop, false);
  const judgeOpClustered = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:judge');
  assert.equal(judgeOpClustered.nodeId, center.nodeId);
  assert.equal(judgeOpClustered.hostId, 'antigravity');
  assert.equal(judgeOpClustered.conversationId, 'conv-op-center-1');

  // Standalone Center (centerNodeId === ''): must clear stale remote nodeId to '' instead of retaining nodeA.nodeId
  const standaloneDir = makeTmpDir(t, 'gtd-standalone-rebind-');
  const standaloneDb = new DispatchDb(path.join(standaloneDir, 'dispatch.db'));
  t.after(() => standaloneDb.close());
  const standaloneCfgPath = path.join(standaloneDir, 'config.json');
  const seedStandaloneRemote = (convId = 'conv-stale-remote') => {
    saveConfig(normalizeConfig({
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
        nodeId: nodeA.nodeId,
        hostId: 'codex',
        conversationId: convId,
        enabled: true,
      }],
    }), standaloneCfgPath);
  };
  seedStandaloneRemote('');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = standaloneDir;
  closeSharedDb();
  t.after(() => {
    closeSharedDb();
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });
  const standaloneRoles = new Map();
  registerRoleActions((name, def, handler) => standaloneRoles.set(name, { def, handler }), {
    hostAdapter,
    stateRuntime: createStateRuntime({
      hostAdapter,
      sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: nowMs, lastError: '', updatedAt: nowMs, stale: false }), close: () => {} },
      slackOAuthManager: { getStatus: () => ({ active: false }) },
      server: {},
    }),
  });
  const standaloneUiRes = await standaloneRoles.get('ui_bind_conversation').handler({
    subscriptionId: 'sub:alpha:judge',
    conversationId: 'conv-standalone-ui-1',
    windowMode: 'bound',
  }, {});
  assert.equal(standaloneUiRes.structuredContent.pending, false);
  assert.equal(standaloneUiRes.structuredContent.boundConversationId, 'conv-standalone-ui-1');
  const standaloneAfterUi = readDiskConfig(standaloneCfgPath).subscriptions.find((s) => s.id === 'sub:alpha:judge');
  assert.equal(standaloneAfterUi.nodeId, '');
  assert.equal(standaloneAfterUi.hostId, 'antigravity');
  assert.equal(standaloneAfterUi.conversationId, 'conv-standalone-ui-1');
  assert.equal(standaloneDb.getKv('last_bind_event', null)?.nodeId, undefined);
  assert.equal(standaloneDb.getKv('last_bind_event', null)?.hostId, 'antigravity');
  assert.equal(
    ui.isTargetHostOffline(standaloneAfterUi, [], { centerNodeId: '', controlOnline: true }),
    false
  );

  // Standalone queued pendingRebind -> promotePendingRebind must also clear nodeId to ''
  seedStandaloneRemote('');
  standaloneDb.acquireOccupancy({
    memberId: 'judge-slot',
    subscriptionId: 'sub:alpha:judge',
    scopeKey: SCOPE_ALPHA,
    repo: 'acme/alpha',
    number: 308,
    slot: 'default',
    unit: 'Judge',
    conversationId: 'conv-stale-remote',
  });
  const standaloneQueued = await standaloneRoles.get('ui_bind_conversation').handler({
    subscriptionId: 'sub:alpha:judge',
    conversationId: 'conv-standalone-queued',
    windowMode: 'bound',
  }, {});
  assert.equal(standaloneQueued.structuredContent.pending, true);
  assert.equal(standaloneQueued.structuredContent.pendingRebind?.targetNodeId, '');
  assert.equal(standaloneQueued.structuredContent.pendingRebind?.targetHostId, 'antigravity');
  standaloneDb.releaseOccupancy({ scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', number: 308, slot: 'default' });
  const standalonePromoted = await promotePendingRebind({
    db: standaloneDb,
    configPath: standaloneCfgPath,
    subscriptionId: 'sub:alpha:judge',
    centerNodeId: '',
    centerHostId: 'antigravity',
  });
  assert.equal(standalonePromoted.promoted, true);
  const standaloneAfterPromo = readDiskConfig(standaloneCfgPath).subscriptions.find((s) => s.id === 'sub:alpha:judge');
  assert.equal(standaloneAfterPromo.nodeId, '');
  assert.equal(standaloneAfterPromo.hostId, 'antigravity');
  assert.equal(standaloneAfterPromo.conversationId, 'conv-standalone-queued');

  seedStandaloneRemote('');
  const standaloneOpRes = await opBindConversation(standaloneDb, readDiskConfig(standaloneCfgPath), {
    subscriptionId: 'sub:alpha:judge',
    conversationId: 'conv-standalone-op-1',
    windowMode: 'bound',
    hostAdapter,
    configPath: standaloneCfgPath,
  });
  assert.equal(standaloneOpRes.pending, false);
  const standaloneAfterOp = readDiskConfig(standaloneCfgPath).subscriptions.find((s) => s.id === 'sub:alpha:judge');
  assert.equal(standaloneAfterOp.nodeId, '');
  assert.equal(standaloneAfterOp.hostId, 'antigravity');

  // 3. AC-3: non-Control & pool unbind reset to Center ephemeral; pool ephemeral preserves remote target
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = centerDir;
  closeSharedDb();
  seedRemoteJudge('conv-remote-clear-preserve');
  await roleHandlers.get('ui_bind_conversation').handler({
    subscriptionId: 'sub:alpha:judge',
    windowMode: 'unbind',
  }, {});
  const afterUiUnbind = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:judge');
  assert.equal(afterUiUnbind.routeMode, 'ephemeral', 'non-Control unbind must switch to ephemeral');
  assert.equal(afterUiUnbind.nodeId, center.nodeId, 'non-Control unbind must reset nodeId to center');
  assert.equal(afterUiUnbind.hostId, 'antigravity', 'non-Control unbind must reset hostId to center host');
  assert.equal(afterUiUnbind.conversationId, '');

  seedRemoteJudge('conv-remote-op-clear-preserve');
  await opBindConversation(db, readDiskConfig(cfgPath), {
    subscriptionId: 'sub:alpha:judge',
    windowMode: 'unbind',
    hostAdapter,
    configPath: cfgPath,
  });
  const afterOpUnbind = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:judge');
  assert.equal(afterOpUnbind.routeMode, 'ephemeral', 'opBindConversation non-Control unbind must switch to ephemeral');
  assert.equal(afterOpUnbind.nodeId, center.nodeId, 'opBindConversation non-Control unbind must reset nodeId to center');
  assert.equal(afterOpUnbind.hostId, 'antigravity', 'opBindConversation non-Control unbind must reset hostId to center host');
  assert.equal(afterOpUnbind.conversationId, '');

  // Pool member unbind resets to Center ephemeral; pool member ephemeral preserves remote target (nodeA, codex)
  for (const clearMode of ['unbind', 'ephemeral']) {
    await roleHandlers.get('ui_bind_conversation').handler({
      subscriptionId: 'sub:alpha:worker',
      memberId: 'w-a',
      conversationId: 'conv-wa-remote-clear',
      nodeId: nodeA.nodeId,
      hostId: 'codex',
      windowMode: 'bound',
    }, {});
    await roleHandlers.get('ui_bind_conversation').handler({
      subscriptionId: 'sub:alpha:worker',
      memberId: 'w-a',
      windowMode: clearMode,
    }, {});
    const afterPoolClear = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:worker').poolMembers.find((m) => m.memberId === 'w-a');
    if (clearMode === 'unbind') {
      assert.equal(afterPoolClear.windowMode, 'ephemeral', 'pool unbind must switch member to ephemeral');
      assert.equal(afterPoolClear.nodeId, center.nodeId, 'pool unbind must reset member nodeId to center');
      assert.equal(afterPoolClear.hostId, 'antigravity', 'pool unbind must reset member hostId to center host');
    } else {
      assert.equal(afterPoolClear.nodeId, nodeA.nodeId, 'pool ephemeral must preserve remote nodeId');
      assert.equal(afterPoolClear.hostId, 'codex', 'pool ephemeral must preserve remote hostId');
    }
    assert.equal(afterPoolClear.conversationId, '');
  }

  const explicitRemoteBind = await roleHandlers.get('ui_bind_conversation').handler({
    subscriptionId: 'sub:alpha:judge',
    conversationId: 'conv-remote-explicit-1',
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    windowMode: 'bound',
  }, {});
  assert.equal(explicitRemoteBind.structuredContent.pending, false);
  const afterExplicitRemote = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:judge');
  assert.equal(afterExplicitRemote.nodeId, nodeA.nodeId);
  assert.equal(afterExplicitRemote.hostId, 'codex');
  assert.equal(afterExplicitRemote.conversationId, 'conv-remote-explicit-1');
});

test('Issue #311 AC-4: isBindingTargetBusy expires stale queued/started dispatch_log rows at RECEIPT_TIMEOUT_MS while keeping fresh & pre-delivery rows busy', async (t) => {
  const { cfgPath, db, center, nodeA, initialCfg } = seedFixture(t);
  const { isBindingTargetBusy, executeBindWithPendingRebind, promotePendingRebind } = await loadPendingRebindsModule();
  const { RECEIPT_TIMEOUT_MS } = await import('../src/shared/host-delivery.mjs');
  const poolSub = initialCfg.subscriptions.find((s) => s.id === 'sub:alpha:worker');
  const memberA = poolSub.poolMembers.find((m) => m.memberId === 'w-a');
  const plannerSub = initialCfg.subscriptions.find((s) => s.id === 'sub:alpha:planner');
  const baseMs = Date.now();

  const check = (opts) => isBindingTargetBusy({
    conn: db.conn,
    centerNodeId: center.nodeId,
    nowMs: baseMs,
    livenessProbe: 'none',
    livenessAvailable: true,
    localConversations: [],
    ...opts,
  });

  // 1. Fresh queued/started (< RECEIPT_TIMEOUT_MS) -> strictly busy
  for (const st of ['queued', 'started']) {
    const key = `ev:fresh:${st}`;
    seedDispatchRow(db, { eventKey: key, subscriptionId: poolSub.id, unit: memberA.unit, status: st, nowMs: baseMs - RECEIPT_TIMEOUT_MS + 1 });
    assert.equal(check({ subscription: poolSub, member: memberA }), true, `fresh ${st} must block`);

    // Exactly at RECEIPT_TIMEOUT_MS boundary -> expired, no longer busy!
    db.conn.prepare('UPDATE dispatch_log SET updated_at = ? WHERE event_key = ?').run(baseMs - RECEIPT_TIMEOUT_MS, key);
    assert.equal(check({ subscription: poolSub, member: memberA }), false, `expired ${st} at RECEIPT_TIMEOUT_MS must not block`);
    db.conn.prepare('UPDATE dispatch_log SET status = ? WHERE event_key = ?').run('sent', key);
  }

  // 2. Non-pool stale queued/started -> not busy, allows direct unbind & pendingRebind auto-promote
  seedDispatchRow(db, {
    eventKey: 'ev:planner-stale-q',
    subscriptionId: plannerSub.id,
    unit: 'Planner',
    status: 'queued',
    nowMs: baseMs - RECEIPT_TIMEOUT_MS - 60_000,
  });
  assert.equal(check({ subscription: plannerSub, member: null }), false, 'stale non-pool queued must not block');

  // Direct unbind succeeds immediately when only stale queued exists
  const directRes = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: plannerSub.id,
    windowMode: 'unbind',
    nodeId: center.nodeId,
    hostId: 'antigravity',
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    nowMs: baseMs,
  });
  assert.equal(directRes.pending, false, 'stale queued row must not queue pendingRebind');
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === plannerSub.id).conversationId, '');

  // Fresh queued blocks into pendingRebind, then auto-promotes once nowMs crosses RECEIPT_TIMEOUT_MS
  const freshQueuedAt = baseMs + 1000;
  seedDispatchRow(db, {
    eventKey: 'ev:wa-fresh-q',
    subscriptionId: poolSub.id,
    unit: memberA.unit,
    targetConvId: memberA.conversationId,
    status: 'queued',
    nowMs: freshQueuedAt,
  });
  const queuedRes = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: poolSub.id,
    memberId: memberA.memberId,
    conversationId: 'conv-wa-after-timeout',
    windowMode: 'bound',
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    nowMs: freshQueuedAt + 500,
  });
  assert.equal(queuedRes.pending, true, 'fresh queued row must defer bind into pendingRebind');

  const deferredPromo = await promotePendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: poolSub.id,
    memberId: memberA.memberId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    nowMs: freshQueuedAt + RECEIPT_TIMEOUT_MS - 1,
  });
  assert.equal(deferredPromo.deferred, true);

  const promotedAfterTimeout = await promotePendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: poolSub.id,
    memberId: memberA.memberId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    nowMs: freshQueuedAt + RECEIPT_TIMEOUT_MS,
  });
  assert.equal(promotedAfterTimeout.promoted, true);
  assert.equal(
    readDiskConfig(cfgPath).subscriptions.find((s) => s.id === poolSub.id).poolMembers.find((m) => m.memberId === memberA.memberId).conversationId,
    'conv-wa-after-timeout'
  );

  // 3. Stale pending_pane / pane_claimed / claimed (even 1 day old) MUST still block!
  for (const preStatus of ['pending_pane', 'pane_claimed', 'claimed']) {
    const key = `ev:old-pre:${preStatus}`;
    seedDispatchRow(db, {
      eventKey: key,
      subscriptionId: poolSub.id,
      unit: memberA.unit,
      status: preStatus,
      nowMs: baseMs - 86_400_000,
    });
    assert.equal(check({ subscription: poolSub, member: memberA }), true, `old ${preStatus} must still block`);
    db.conn.prepare('UPDATE dispatch_log SET status = ? WHERE event_key = ?').run('sent', key);
  }
});

test('Issue #316 AC-3/AC-4: isBindingTargetBusy ignores revoked-peer orphans while protecting active peers, and peer revoke immediately promotes queued pendingRebind', async (t) => {
  const { cfgPath, centerDir, db, center, nodeA, nodeB, initialCfg } = seedFixture(t);
  useIsolatedDataDir(t, centerDir);
  const { isBindingTargetBusy, executeBindWithPendingRebind } = await loadPendingRebindsModule();
  const plannerSub = initialCfg.subscriptions.find((s) => s.id === 'sub:alpha:planner');
  const poolSub = initialCfg.subscriptions.find((s) => s.id === 'sub:alpha:worker');
  const memberA = poolSub.poolMembers.find((m) => m.memberId === 'w-a');
  const baseMs = Date.now();

  const check = (opts) =>
    isBindingTargetBusy({
      conn: db.conn,
      centerNodeId: center.nodeId,
      nowMs: baseMs,
      livenessProbe: 'none',
      livenessAvailable: true,
      localConversations: [],
      ...opts,
    });

  // 1. Active peer pending_pane MUST still block isBindingTargetBusy
  seedDispatchRow(db, {
    eventKey: 'ev:316:active-nodeb',
    subscriptionId: plannerSub.id,
    unit: 'Planner',
    routeMode: 'per-role',
    status: 'pending_pane',
    nowMs: baseMs - 60_000,
  });
  db.conn.prepare('UPDATE dispatch_log SET target_node_id = ? WHERE event_key = ?').run(nodeB.nodeId, 'ev:316:active-nodeb');
  assert.equal(check({ subscription: plannerSub, member: null }), true, 'active peer pending_pane must block');

  // Revoke nodeB directly via SQL (simulating un-reconciled historical orphan with created_at <= revoked_at)
  db.conn.prepare('UPDATE trusted_peers SET revoked_at = ? WHERE node_id = ?').run(baseMs - 10_000, nodeB.nodeId);
  assert.equal(check({ subscription: plannerSub, member: null }), false, 'revoked peer orphan with created_at <= revoked_at must not block');

  // Row created AFTER revoked_at on a currently-revoked peer MUST also NOT block (Issue #323 AC-3)!
  seedDispatchRow(db, {
    eventKey: 'ev:316:after-rev-nodeb',
    subscriptionId: plannerSub.id,
    unit: 'Planner',
    routeMode: 'per-role',
    status: 'pending_pane',
    nowMs: baseMs - 5_000,
  });
  db.conn.prepare('UPDATE dispatch_log SET target_node_id = ? WHERE event_key = ?').run(nodeB.nodeId, 'ev:316:after-rev-nodeb');
  assert.equal(check({ subscription: plannerSub, member: null }), false, 'revoked peer orphan with created_at > revoked_at must also not block');

  // Re-pair nodeB (revoked_at = NULL) -> pre-existing pending_pane becomes protected again
  db.conn.prepare('UPDATE trusted_peers SET revoked_at = NULL WHERE node_id = ?').run(nodeB.nodeId);
  assert.equal(check({ subscription: plannerSub, member: null }), true, 're-paired peer pending_pane must block again');

  // Revoke nodeB again cleanly and unbind Planner directly without queuing pendingRebind, then switch to ephemeral
  db.conn.prepare('UPDATE trusted_peers SET revoked_at = ? WHERE node_id = ?').run(baseMs, nodeB.nodeId);
  const directUnbind = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: plannerSub.id,
    conversationId: '',
    windowMode: 'unbind',
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    nowMs: baseMs + 100,
  });
  assert.equal(directUnbind.pending, false, 'unbind must succeed immediately when only revoked-peer orphan remains');
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === plannerSub.id).conversationId, '');
  const directEphemeral = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: plannerSub.id,
    conversationId: '',
    windowMode: 'ephemeral',
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    nowMs: baseMs + 110,
  });
  assert.equal(directEphemeral.pending, false);
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === plannerSub.id).routeMode, 'ephemeral');

  // 2. End-to-end: nodeA has pending_pane + occupancy, user queues switch to ephemeral into pending_rebinds,
  //    then ui_control_peers_revoke(nodeA) converges orphan & immediately promotes pendingRebind!
  seedDispatchRow(db, {
    eventKey: 'ev:316:nodea-wa',
    subscriptionId: poolSub.id,
    number: 316,
    unit: memberA.unit,
    routeMode: 'pool',
    targetConvId: memberA.conversationId,
    status: 'pending_pane',
    nowMs: baseMs + 200,
  });
  db.conn.prepare('UPDATE dispatch_log SET target_node_id = ? WHERE event_key = ?').run(nodeA.nodeId, 'ev:316:nodea-wa');
  db.acquireOccupancy({
    memberId: memberA.memberId,
    subscriptionId: poolSub.id,
    scopeKey: SCOPE_ALPHA,
    repo: 'acme/alpha',
    number: 316,
    slot: 'default',
    conversationId: memberA.conversationId,
    deliveryId: '',
    unit: memberA.unit,
    targetNodeId: nodeA.nodeId,
    targetHostId: 'codex',
    nowMs: baseMs + 200,
  });

  const queuedSwitch = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: poolSub.id,
    memberId: memberA.memberId,
    conversationId: '',
    windowMode: 'ephemeral',
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    nowMs: baseMs + 300,
  });
  assert.equal(queuedSwitch.pending, true, 'active nodeA pending_pane must queue ephemeral switch into pending_rebinds');

  const controlHandlers = new Map();
  const mockAdapter = { ...getHostAdapter('antigravity'), listSessions: async () => ({ available: false, sessions: [] }) };
  const stateRuntime = createStateRuntime({
    hostAdapter: mockAdapter,
    sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false }), close: () => {} },
    slackOAuthManager: { getStatus: () => ({ active: false }) },
    server: {},
  });
  registerControlActions((name, _def, handler) => controlHandlers.set(name, handler), {
    hostAdapter: mockAdapter,
    startManagedSidecar: async () => ({}),
    stateRuntime,
    detachThinClient: async () => ({}),
  });

  const revokeToolRes = await controlHandlers.get('ui_control_peers_revoke')({ nodeId: nodeA.nodeId }, {});
  const revokePayload = JSON.parse(revokeToolRes.content[0].text);
  assert.equal(revokePayload.status, 'revoked');
  assert.equal(revokePayload.reconciledDispatchCount, 1);
  assert.equal(revokePayload.promotedRebindCount, 1);
  assert.deepEqual(db.getKv('pending_rebinds', {}), {});
  assert.equal(db.getDispatchByEventKey('ev:316:nodea-wa').status, 'failed');
  assert.equal(
    readDiskConfig(cfgPath).subscriptions.find((s) => s.id === poolSub.id).poolMembers.find((m) => m.memberId === memberA.memberId).windowMode,
    'ephemeral'
  );
  assert.equal(revokePayload.state.pendingRebinds.length, 0);

  // 3. CLI `control peers revoke` also converges peer dispatch + occupancy and promotes queued pendingRebind
  const nodeC = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-node-c-'));
  insertPeer(db.conn, nodeC, 'cluster-pending-rebind-test', 'Node C', baseMs + 400);
  const controlBetaSub = initialCfg.subscriptions.find((s) => s.id === 'sub:beta:control');
  seedDispatchRow(db, {
    eventKey: 'ev:316:nodec-ctrl',
    subscriptionId: controlBetaSub.id,
    scopeKey: SCOPE_BETA,
    repo: 'acme/beta',
    number: 317,
    unit: 'Control',
    routeMode: 'per-role',
    targetConvId: controlBetaSub.conversationId,
    status: 'pending_pane',
    nowMs: baseMs + 450,
  });
  db.conn.prepare('UPDATE dispatch_log SET target_node_id = ? WHERE event_key = ?').run(nodeC.nodeId, 'ev:316:nodec-ctrl');
  const queuedBeta = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: controlBetaSub.id,
    conversationId: '',
    windowMode: 'unbind',
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    nowMs: baseMs + 500,
  });
  assert.equal(queuedBeta.pending, true);
  const cliRevoke = await runCli(
    ['control', 'peers', 'revoke', '--node-id', nodeC.nodeId],
    { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: centerDir }, configPath: cfgPath }
  );
  assert.equal(cliRevoke.data.status, 'revoked');
  assert.equal(cliRevoke.data.reconciledDispatchCount, 1);
  assert.equal(cliRevoke.data.promotedRebindCount, 1);
  assert.equal(db.getDispatchByEventKey('ev:316:nodec-ctrl').status, 'failed');
  assert.equal(readDiskConfig(cfgPath).subscriptions.find((s) => s.id === controlBetaSub.id).conversationId, '');
});

test('Issue #316 Judge regressions: fail-closed Center liveness on CLI/UI revoke, custom configPath, and skip bound-to-revoked-peer promotion', async (t) => {
  const { centerDir, cfgPath, db, center, nodeA, nodeB, initialCfg } = seedFixture(t);
  useIsolatedDataDir(t, centerDir);
  const { executeBindWithPendingRebind, getPendingRebind, promotePendingRebind, promoteReadyPendingRebinds } = await loadPendingRebindsModule();
  const baseMs = Date.now();

  const plannerSub = initialCfg.subscriptions.find((s) => s.id === 'sub:alpha:planner');
  const poolSub = initialCfg.subscriptions.find((s) => s.id === 'sub:alpha:worker');
  const memberA = poolSub.poolMembers.find((m) => m.memberId === 'w-a');

  // Finding #1: CLI `control peers revoke` on unrelated nodeB (reconciledDispatchCount=0) MUST NOT promote
  // a live Center-owned bound subscription (sub:alpha:planner) because CLI uses livenessProbe='api', livenessAvailable=false.
  const qCenterPlanner = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: plannerSub.id,
    conversationId: '',
    windowMode: 'unbind',
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    livenessProbe: 'api',
    livenessAvailable: true,
    localConversations: [{ id: 'conv-plan-center-1', runState: 'RUN_STATE_RUNNING' }],
    nowMs: baseMs + 100,
  });
  assert.equal(qCenterPlanner.pending, true);

  const unrelatedPeer1 = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-node-unrel-1-'));
  insertPeer(db.conn, unrelatedPeer1, 'cluster-pending-rebind-test', 'Unrelated 1', baseMs + 110);
  const cliRevokeFailClosed = await runCli(
    ['control', 'peers', 'revoke', '--node-id', unrelatedPeer1.nodeId],
    { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: centerDir }, configPath: cfgPath }
  );
  assert.equal(cliRevokeFailClosed.data.status, 'revoked');
  assert.equal(cliRevokeFailClosed.data.reconciledDispatchCount, 0);
  assert.equal(cliRevokeFailClosed.data.promotedRebindCount, undefined, 'active Center role must stay fail-closed and not promote via CLI');
  assert.equal(
    readDiskConfig(cfgPath).subscriptions.find((s) => s.id === plannerSub.id).conversationId,
    'conv-plan-center-1'
  );
  assert.ok(db.getKv('pending_rebinds', {})['sub:alpha:planner:']);

  // Finding #2: ui_control_peers_revoke when hostAdapter.capabilities.livenessProbe === 'api' and
  // stateRuntime.resolveHostSessionsSnapshot is unavailable MUST stay fail-closed (not downgrade to livenessProbe='none')
  const unrelatedPeer2 = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-node-unrel-2-'));
  insertPeer(db.conn, unrelatedPeer2, 'cluster-pending-rebind-test', 'Unrelated 2', baseMs + 120);
  const controlHandlersNoSnap = new Map();
  const agyAdapter = getHostAdapter('antigravity');
  const stateRuntimeNoSnap = {
    buildStateForCall: async () => ({}),
  };
  registerControlActions((name, _def, handler) => controlHandlersNoSnap.set(name, handler), {
    hostAdapter: agyAdapter,
    startManagedSidecar: async () => ({}),
    stateRuntime: stateRuntimeNoSnap,
    detachThinClient: async () => ({}),
  });
  const uiRevokeFailClosed = await controlHandlersNoSnap.get('ui_control_peers_revoke')({ nodeId: unrelatedPeer2.nodeId }, {});
  const uiPayloadFailClosed = JSON.parse(uiRevokeFailClosed.content[0].text);
  assert.equal(uiPayloadFailClosed.status, 'revoked');
  assert.equal(uiPayloadFailClosed.promotedRebindCount, undefined, 'missing resolveHostSessionsSnapshot must stay fail-closed');
  assert.equal(
    readDiskConfig(cfgPath).subscriptions.find((s) => s.id === plannerSub.id).conversationId,
    'conv-plan-center-1'
  );

  // Finding #4: Revoking peerE with a queued `windowMode: 'bound'` pending_rebind pointing TO peerE
  // MUST skip/reject promoting the revoked peer back into config.json, while still promoting valid siblings.
  const peerE = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-node-e-'));
  insertPeer(db.conn, peerE, 'cluster-pending-rebind-test', 'Node E', baseMs + 130);
  seedDispatchRow(db, {
    eventKey: 'ev:316:peere-pending',
    subscriptionId: poolSub.id,
    number: 416,
    unit: memberA.unit,
    routeMode: 'pool',
    targetConvId: memberA.conversationId,
    status: 'pending_pane',
    nowMs: baseMs + 140,
  });
  db.conn.prepare('UPDATE dispatch_log SET target_node_id = ? WHERE event_key = ?').run(peerE.nodeId, 'ev:316:peere-pending');

  const qBoundToPeerE = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: poolSub.id,
    memberId: memberA.memberId,
    conversationId: 'conv-new-on-revoked-e',
    windowMode: 'bound',
    nodeId: peerE.nodeId,
    hostId: 'codex',
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    nowMs: baseMs + 150,
  });
  assert.equal(qBoundToPeerE.pending, true);

  // Queue a valid sibling pending_rebind on w-b to verify it still promotes when w-a is rejected
  const memberB = poolSub.poolMembers.find((m) => m.memberId === 'w-b');
  seedDispatchRow(db, {
    eventKey: 'ev:316:wb-sibling',
    subscriptionId: poolSub.id,
    number: 417,
    unit: memberB.unit,
    routeMode: 'pool',
    targetConvId: memberB.conversationId,
    status: 'pending_pane',
    nowMs: baseMs + 145,
  });
  db.conn.prepare('UPDATE dispatch_log SET target_node_id = ? WHERE event_key = ?').run(nodeA.nodeId, 'ev:316:wb-sibling');
  const qValidSibling = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: poolSub.id,
    memberId: memberB.memberId,
    conversationId: '',
    windowMode: 'ephemeral',
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    nowMs: baseMs + 155,
  });
  assert.equal(qValidSibling.pending, true);
  db.conn.prepare('UPDATE dispatch_log SET status = ? WHERE event_key = ?').run('sent', 'ev:316:wb-sibling');

  db.revokePeerAndRotateSalt(peerE.nodeId, { nowMs: baseMs + 200 });
  const singleRejected = await promotePendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: poolSub.id,
    memberId: memberA.memberId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    livenessProbe: 'api',
    livenessAvailable: false,
    nowMs: baseMs + 205,
    dataDir: centerDir,
  });
  assert.equal(singleRejected.promoted, false);
  assert.equal(singleRejected.deferred, false);
  assert.equal(singleRejected.pruned, true);
  assert.equal(singleRejected.reason, 'target_node_revoked');
  assert.equal(getPendingRebind(db, { subscriptionId: poolSub.id, memberId: memberA.memberId }), null);

  const promoAfterE = await promoteReadyPendingRebinds({
    db,
    configPath: cfgPath,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    livenessProbe: 'api',
    livenessAvailable: false,
    nowMs: baseMs + 210,
    dataDir: centerDir,
  });
  assert.equal(promoAfterE.promoted.length, 1, 'valid sibling w-b must promote while revoked-target w-a is skipped');
  assert.equal(promoAfterE.promoted[0].subscriptionId, poolSub.id);
  assert.equal(promoAfterE.promoted[0].memberId, memberB.memberId);
  const memberAAfter = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === poolSub.id).poolMembers.find((m) => m.memberId === memberA.memberId);
  assert.equal(memberAAfter.conversationId, 'conv-wa-old', 'revoked peerE conversation must NOT be written to config.json');
  assert.notEqual(memberAAfter.nodeId, peerE.nodeId);
  const memberBAfter = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === poolSub.id).poolMembers.find((m) => m.memberId === memberB.memberId);
  assert.equal(memberBAfter.windowMode, 'ephemeral', 'valid sibling must finish promoting');

  // Finding #5: CLI `control peers revoke` with custom configPath outside dataDir uses that configPath
  const customCfgDir = makeTmpDir(t, 'gtd-custom-cfg-');
  const customCfgPath = path.join(customCfgDir, 'custom-config.json');
  const peerF = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-node-f-'));
  insertPeer(db.conn, peerF, 'cluster-pending-rebind-test', 'Node F', baseMs + 220);

  const customCfg = normalizeConfig({
    ...initialCfg,
    subscriptions: initialCfg.subscriptions.map((s) =>
      s.id === 'sub:beta:control'
        ? { ...s, nodeId: peerF.nodeId, hostId: 'codex', conversationId: 'conv-custom-f' }
        : s
    ),
  });
  saveConfig(customCfg, customCfgPath);
  // Remove dataDir/config.json temporarily or keep it untouched so we verify customCfgPath is updated
  const beforeDefaultCfg = fs.readFileSync(cfgPath, 'utf8');
  db.setKv('pending_rebinds', {
    'sub:beta:control:': {
      subscriptionId: 'sub:beta:control',
      memberId: '',
      scopeKey: SCOPE_BETA,
      targetNodeId: '',
      targetHostId: '',
      targetConversationId: '',
      windowMode: 'unbind',
      requestedByNodeId: center.nodeId,
      requestedByHostId: 'antigravity',
      requestedAtMs: baseMs + 230,
      revision: 99,
      reason: 'custom_config_path_test',
    },
  }, baseMs + 230);
  seedDispatchRow(db, {
    eventKey: 'ev:316:peerf-ctrl',
    subscriptionId: 'sub:beta:control',
    scopeKey: SCOPE_BETA,
    repo: 'acme/beta',
    number: 500,
    unit: 'Control',
    routeMode: 'per-role',
    targetConvId: 'conv-custom-f',
    status: 'pending_pane',
    nowMs: baseMs + 240,
  });
  db.conn.prepare('UPDATE dispatch_log SET target_node_id = ? WHERE event_key = ?').run(peerF.nodeId, 'ev:316:peerf-ctrl');

  const cliCustomCfg = await runCli(
    ['control', 'peers', 'revoke', '--node-id', peerF.nodeId],
    { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: centerDir }, configPath: customCfgPath }
  );
  assert.equal(cliCustomCfg.data.status, 'revoked');
  assert.equal(cliCustomCfg.data.reconciledDispatchCount, 1);
  assert.equal(cliCustomCfg.data.promotedRebindCount, 1, 'custom configPath outside dataDir must promote idle pendingRebind');
  assert.equal(
    readDiskConfig(customCfgPath).subscriptions.find((s) => s.id === 'sub:beta:control').conversationId,
    ''
  );
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeDefaultCfg, 'default config.json must remain untouched when custom configPath is provided');
});

test('Issue #332 AC-1 & AC-2: applyPendingRebind rejects bound to revoked node (allows unbind/ephemeral), promotePendingRebind prunes without resurrection', async (t) => {
  const { applyPendingRebind, getPendingRebind, promotePendingRebind, promoteReadyPendingRebinds } =
    await loadPendingRebindsModule();
  const dataDir = makeTmpDir(t, 'gtd-332-rebind-');
  useIsolatedDataDir(t, dataDir);
  const cfgPath = path.join(dataDir, 'config.json');
  const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
  t.after(() => db.close());

  const center = loadOrCreateNodeIdentity(dataDir);
  const peerA = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-332-peera-'));
  const peerB = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-332-peerb-'));
  const now = Date.now();
  db.initOrGetClusterState({ clusterId: 'cluster-332-test', centerNodeId: center.nodeId, nowMs: now });
  insertPeer(db.conn, peerA, 'cluster-332-test', 'Peer A', now);
  insertPeer(db.conn, peerB, 'cluster-332-test', 'Peer B', now);

  const initCfg = normalizeConfig({
    dispatchEnabled: true,
    repos: [{ id: 'repo:alpha', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', enabled: true }],
    subscriptions: [
      {
        id: 'sub:alpha:judge',
        name: 'Judge',
        repo: 'acme/alpha',
        scopeKey: SCOPE_ALPHA,
        unit: 'Judge',
        role: 'judge',
        routeMode: 'per-role',
        conversationId: 'conv-judge-orig',
        nodeId: peerA.nodeId,
        hostId: 'codex',
        enabled: true,
      },
      {
        id: 'sub:alpha:worker',
        name: 'Worker',
        repo: 'acme/alpha',
        scopeKey: SCOPE_ALPHA,
        unit: 'Worker',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        poolMembers: [
          {
            memberId: 'w-a',
            unit: 'Worker-A',
            windowMode: 'bound',
            conversationId: 'conv-wa-orig',
            nodeId: peerA.nodeId,
            hostId: 'codex',
            enabled: true,
            maxConcurrent: 1,
          },
          {
            memberId: 'w-b',
            unit: 'Worker-B',
            windowMode: 'bound',
            conversationId: 'conv-wb-orig',
            nodeId: peerB.nodeId,
            hostId: 'codex',
            enabled: true,
            maxConcurrent: 1,
          },
        ],
      },
    ],
  });
  saveConfig(initCfg, cfgPath);

  db.setKv(
    'pending_rebinds',
    {
      'sub:alpha:worker:w-a': {
        subscriptionId: 'sub:alpha:worker',
        memberId: 'w-a',
        scopeKey: SCOPE_ALPHA,
        targetNodeId: peerA.nodeId,
        targetHostId: 'codex',
        targetConversationId: 'conv-wa-revoked-new',
        windowMode: 'bound',
        requestedByNodeId: peerA.nodeId,
        requestedByHostId: 'codex',
        requestedAtMs: now,
        revision: 1,
        reason: 'target_busy',
      },
      'sub:alpha:worker:w-b': {
        subscriptionId: 'sub:alpha:worker',
        memberId: 'w-b',
        scopeKey: SCOPE_ALPHA,
        targetNodeId: '',
        targetHostId: '',
        targetConversationId: '',
        windowMode: 'ephemeral',
        requestedByNodeId: center.nodeId,
        requestedByHostId: 'antigravity',
        requestedAtMs: now + 1,
        revision: 1,
        reason: 'target_busy',
      },
      'sub:alpha:judge:': {
        subscriptionId: 'sub:alpha:judge',
        memberId: '',
        scopeKey: SCOPE_ALPHA,
        targetNodeId: '',
        targetHostId: '',
        targetConversationId: '',
        windowMode: 'unbind',
        requestedByNodeId: center.nodeId,
        requestedByHostId: 'antigravity',
        requestedAtMs: now + 2,
        revision: 1,
        reason: 'target_busy',
      },
    },
    now + 2
  );

  // Revoke peerA
  db.revokePeerAndRotateSalt(peerA.nodeId, { nowMs: now + 10 });

  // AC-1 negative: applyPendingRebind with windowMode='bound' targeting revoked peerA throws 409 TARGET_NODE_REVOKED,
  // leaves config unchanged, and prunes the dead pendingRebind entry
  const emitted = [];
  const mockEvents = { publish: (evt) => emitted.push(evt) };
  await assert.rejects(
    () =>
      applyPendingRebind({
        db,
        configPath: cfgPath,
        subscriptionId: 'sub:alpha:worker',
        memberId: 'w-a',
        expectedRevision: 1,
        centerNodeId: center.nodeId,
        centerHostId: 'antigravity',
        events: mockEvents,
        emitSignal: false,
        nowMs: now + 20,
      }),
    (err) => err.status === 409 && err.code === 'TARGET_NODE_REVOKED'
  );
  assert.equal(getPendingRebind(db, { subscriptionId: 'sub:alpha:worker', memberId: 'w-a' }), null);
  const waAfterReject = readDiskConfig(cfgPath)
    .subscriptions.find((s) => s.id === 'sub:alpha:worker')
    .poolMembers.find((m) => m.memberId === 'w-a');
  assert.equal(waAfterReject.conversationId, 'conv-wa-orig', 'config must remain untouched on 409 TARGET_NODE_REVOKED');
  assert.equal(emitted.some((e) => e.data?.applied === true), false);
  assert.equal(
    emitted.some(
      (e) =>
        e.type === 'binding_updated' &&
        e.data?.cancelled === true &&
        e.data?.pruned === true &&
        e.data?.reason === 'target_node_revoked'
    ),
    true
  );

  // AC-1 positive: unbind & ephemeral pendingRebind still execute normally even after peerA is revoked
  const appliedEph = await applyPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:worker',
    memberId: 'w-b',
    expectedRevision: 1,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
    nowMs: now + 30,
  });
  assert.equal(appliedEph.ok, true);
  assert.equal(appliedEph.windowMode, 'ephemeral');
  assert.equal(appliedEph.conversationId, '');

  const appliedUnbind = await applyPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:judge',
    expectedRevision: 1,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
    nowMs: now + 40,
  });
  assert.equal(appliedUnbind.ok, true);
  assert.equal(appliedUnbind.windowMode, 'unbind');
  assert.equal(appliedUnbind.conversationId, '');

  // AC-2: promotePendingRebind prunes target_node_revoked & re-pairing peerA must NOT resurrect old pendingRebind
  db.setKv(
    'pending_rebinds',
    {
      'sub:alpha:worker:w-a': {
        subscriptionId: 'sub:alpha:worker',
        memberId: 'w-a',
        scopeKey: SCOPE_ALPHA,
        targetNodeId: peerA.nodeId,
        targetHostId: 'codex',
        targetConversationId: 'conv-wa-stale-revoked',
        windowMode: 'bound',
        requestedByNodeId: peerA.nodeId,
        requestedByHostId: 'codex',
        requestedAtMs: now + 50,
        revision: 2,
        reason: 'target_busy',
      },
    },
    now + 50
  );
  const promoEvents = [];
  const promoRes = await promotePendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:worker',
    memberId: 'w-a',
    expectedRevision: 2,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    events: { publish: (evt) => promoEvents.push(evt) },
    emitSignal: false,
    nowMs: now + 60,
  });
  assert.equal(promoRes.promoted, false);
  assert.equal(promoRes.deferred, false);
  assert.equal(promoRes.pruned, true);
  assert.equal(promoRes.reason, 'target_node_revoked');
  assert.equal(getPendingRebind(db, { subscriptionId: 'sub:alpha:worker', memberId: 'w-a' }), null);
  assert.equal(
    promoEvents.some(
      (e) =>
        e.type === 'binding_updated' &&
        e.data?.cancelled === true &&
        e.data?.pruned === true &&
        e.data?.reason === 'target_node_revoked'
    ),
    true
  );
  assert.equal(promoEvents.some((e) => e.data?.promoted === true || e.data?.applied === true), false);

  // Re-pair peerA (revoked_at = NULL) -> old pendingRebind must NOT resurrect
  db.conn.prepare('UPDATE trusted_peers SET revoked_at = NULL WHERE node_id = ?').run(peerA.nodeId);
  const promoAfterRepair = await promoteReadyPendingRebinds({
    db,
    configPath: cfgPath,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
    nowMs: now + 70,
  });
  assert.equal(promoAfterRepair.promoted.length, 0);
  assert.equal(getPendingRebind(db, { subscriptionId: 'sub:alpha:worker', memberId: 'w-a' }), null);
  const waFinal = readDiskConfig(cfgPath)
    .subscriptions.find((s) => s.id === 'sub:alpha:worker')
    .poolMembers.find((m) => m.memberId === 'w-a');
  assert.equal(waFinal.conversationId, 'conv-wa-orig');
});

test('Issue #347: legacy revoked-node unbind pending_rebinds apply/promote to Center ephemeral without TARGET_NODE_REVOKED or leak, and busy unbind promotes cleanly', async (t) => {
  const { cfgPath, db, center, nodeA } = seedFixture(t);
  const { executeBindWithPendingRebind, applyPendingRebind, promotePendingRebind, getPendingRebind } =
    await loadPendingRebindsModule();
  const cfg = readDiskConfig(cfgPath);
  const judgeSub = cfg.subscriptions.find((s) => s.id === 'sub:alpha:planner');
  judgeSub.nodeId = nodeA.nodeId;
  judgeSub.hostId = 'codex';
  judgeSub.conversationId = 'conv-planner-legacy-revoked';
  const poolSub = cfg.subscriptions.find((s) => s.id === 'sub:alpha:worker');
  poolSub.nodeId = nodeA.nodeId;
  poolSub.hostId = 'codex';
  poolSub.poolMembers[0].windowMode = 'bound';
  poolSub.poolMembers[0].nodeId = nodeA.nodeId;
  poolSub.poolMembers[0].hostId = 'codex';
  poolSub.poolMembers[0].conversationId = 'conv-wa-legacy-revoked';
  poolSub.poolMembers[1].conversationId = 'conv-wb-untouched';
  saveConfig(cfg, cfgPath);

  const now = Date.now();
  db.setKv(
    'pending_rebinds',
    {
      'sub:alpha:planner:': {
        subscriptionId: 'sub:alpha:planner',
        memberId: '',
        scopeKey: SCOPE_ALPHA,
        targetNodeId: nodeA.nodeId,
        targetHostId: 'codex',
        targetConversationId: '',
        windowMode: 'unbind',
        requestedByNodeId: nodeA.nodeId,
        requestedByHostId: 'codex',
        requestedAtMs: now,
        revision: 1,
        reason: 'target_busy',
      },
      'sub:alpha:worker:w-a': {
        subscriptionId: 'sub:alpha:worker',
        memberId: 'w-a',
        scopeKey: SCOPE_ALPHA,
        targetNodeId: nodeA.nodeId,
        targetHostId: 'codex',
        targetConversationId: '',
        windowMode: 'unbind',
        requestedByNodeId: nodeA.nodeId,
        requestedByHostId: 'codex',
        requestedAtMs: now + 1,
        revision: 1,
        reason: 'target_busy',
      },
    },
    now + 1
  );

  db.revokePeerAndRotateSalt(nodeA.nodeId, { nowMs: now + 10 });

  // applyPendingRebind on legacy revoked-node unbind succeeds & resets to Center ephemeral without leaking nodeA/codex
  const applied = await applyPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:planner',
    expectedRevision: 1,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
    nowMs: now + 20,
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.windowMode, 'unbind');
  assert.equal(applied.nodeId, center.nodeId);
  assert.equal(applied.hostId, 'antigravity');
  const plannerAfter = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner');
  assert.equal(plannerAfter.routeMode, 'ephemeral');
  assert.equal(plannerAfter.conversationId, '');
  assert.equal(plannerAfter.nodeId, center.nodeId);
  assert.equal(plannerAfter.hostId, 'antigravity');
  const plannerEvt = getBindEventRecord(db, { subscriptionId: 'sub:alpha:planner' });
  assert.equal(plannerEvt?.nodeId, center.nodeId);
  assert.equal(plannerEvt?.hostId, 'antigravity');

  // promotePendingRebind on pool member legacy revoked-node unbind promotes to Center ephemeral without leaking nodeA/codex
  const promoted = await promotePendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:worker',
    memberId: 'w-a',
    expectedRevision: 1,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
    nowMs: now + 30,
  });
  assert.equal(promoted.promoted, true);
  assert.equal(promoted.effectiveNodeId, center.nodeId);
  assert.equal(promoted.effectiveHostId, 'antigravity');
  const poolAfter = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:worker');
  assert.equal(poolAfter.routeMode, 'pool');
  assert.equal(poolAfter.nodeId, nodeA.nodeId);
  assert.equal(poolAfter.hostId, 'codex');
  const waAfter = poolAfter.poolMembers.find((m) => m.memberId === 'w-a');
  const wbAfter = poolAfter.poolMembers.find((m) => m.memberId === 'w-b');
  assert.equal(waAfter.windowMode, 'ephemeral');
  assert.equal(waAfter.conversationId, '');
  assert.equal(waAfter.nodeId, center.nodeId);
  assert.equal(waAfter.hostId, 'antigravity');
  assert.equal(wbAfter.conversationId, 'conv-wb-untouched');
  const waEvt = getBindEventRecord(db, { subscriptionId: 'sub:alpha:worker', memberId: 'w-a' });
  assert.equal(waEvt?.nodeId, center.nodeId);
  assert.equal(waEvt?.hostId, 'antigravity');

  // Busy non-Control role receives unbind -> queues pending_rebinds -> idle promotes to Center ephemeral
  const cfgBusy = readDiskConfig(cfgPath);
  const busyPlanner = cfgBusy.subscriptions.find((s) => s.id === 'sub:alpha:planner');
  busyPlanner.routeMode = 'per-role';
  busyPlanner.nodeId = center.nodeId;
  busyPlanner.hostId = 'antigravity';
  busyPlanner.conversationId = 'conv-planner-busy-347';
  saveConfig(cfgBusy, cfgPath);

  db.acquireOccupancy({
    memberId: '',
    subscriptionId: 'sub:alpha:planner',
    scopeKey: SCOPE_ALPHA,
    repo: 'acme/alpha',
    number: 347,
    slot: 'default',
    unit: 'Planner',
    conversationId: 'conv-planner-busy-347',
    nowMs: now + 40,
  });
  const queued = await executeBindWithPendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:planner',
    windowMode: 'unbind',
    senderNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
  });
  assert.equal(queued.pending, true);
  assert.equal(queued.pendingRebind?.windowMode, 'unbind');
  assert.equal(queued.pendingRebind?.targetNodeId, center.nodeId);
  assert.equal(queued.pendingRebind?.targetHostId, 'antigravity');

  db.releaseOccupancy({ scopeKey: SCOPE_ALPHA, subscriptionId: 'sub:alpha:planner' });
  const promotedBusy = await promotePendingRebind({
    db,
    configPath: cfgPath,
    subscriptionId: 'sub:alpha:planner',
    expectedRevision: queued.pendingRebind.revision,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    emitSignal: false,
    nowMs: now + 50,
  });
  assert.equal(promotedBusy.promoted, true);
  assert.equal(getPendingRebind(db, { subscriptionId: 'sub:alpha:planner' }), null);
  const plannerFinal = readDiskConfig(cfgPath).subscriptions.find((s) => s.id === 'sub:alpha:planner');
  assert.equal(plannerFinal.routeMode, 'ephemeral');
  assert.equal(plannerFinal.conversationId, '');
  assert.equal(plannerFinal.nodeId, center.nodeId);
  assert.equal(plannerFinal.hostId, 'antigravity');
});
