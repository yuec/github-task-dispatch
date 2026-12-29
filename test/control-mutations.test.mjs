import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest } from '../src/control/tls-pin.mjs';
import { registerRoleActions } from '../src/server/actions/role.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { bindConversation, createDefaultConfig, normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { HANDSHAKE_SIGNAL_FILENAME } from '../src/shared/handshake-events.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import { getBindEventRecord } from '../src/shared/operations/handshake-store.mjs';
import { runStaticHygiene } from '../scripts/static-hygiene.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCOPE_ALPHA = 'github.com|default|acme/alpha';
const SCOPE_BETA = 'github.com|default|acme/beta';

function makeTmpDir(t, prefix = 'gtd-ctrl-mut-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function insertPeer(conn, peer, clusterId, displayName, nowMs = Date.now(), revokedAt = null) {
  conn
    .prepare(
      `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, 'local', ?, ?)`
    )
    .run(peer.nodeId, peer.pubKeyPem, peer.pubKeyFp, displayName, clusterId, nowMs, revokedAt);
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

function seedFixture(t) {
  const rootDir = makeTmpDir(t);
  const centerDir = path.join(rootDir, 'center');
  const nodeADir = path.join(rootDir, 'node-a');
  const nodeBDir = path.join(rootDir, 'node-b');
  const revokedDir = path.join(rootDir, 'revoked');
  for (const d of [centerDir, nodeADir, nodeBDir, revokedDir]) fs.mkdirSync(d, { recursive: true });

  const center = loadOrCreateNodeIdentity(centerDir);
  const nodeA = loadOrCreateNodeIdentity(nodeADir);
  const nodeB = loadOrCreateNodeIdentity(nodeBDir);
  const revoked = loadOrCreateNodeIdentity(revokedDir);
  const clusterId = 'cluster-mutations-test';

  const db = new DispatchDb(path.join(centerDir, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId });
  const nowMs = Date.now();
  insertPeer(db.conn, nodeA, clusterId, 'Node A', nowMs);
  insertPeer(db.conn, nodeB, clusterId, 'Node B', nowMs + 1);
  insertPeer(db.conn, revoked, clusterId, 'Revoked Node', nowMs + 2, nowMs + 3);

  const cfgPath = path.join(centerDir, 'config.json');
  const alphaLocalPath = path.join(rootDir, 'repos', 'alpha');
  const betaLocalPath = path.join(rootDir, 'repos', 'beta');
  const initialCfg = normalizeConfig({
    version: 1,
    dispatchEnabled: true,
    githubAccounts: [{ id: 'gh-main', label: 'Main GH', login: 'octobot', host: 'github.com', source: 'token' }],
    channelAccounts: [{ id: 'slack-main', provider: 'slack', label: 'Main Slack', workspaceId: 'T1', botId: 'B1' }],
    repos: [
      { id: `repo:${SCOPE_ALPHA}`, scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', localPath: alphaLocalPath, enabled: true },
      { id: `repo:${SCOPE_BETA}`, scopeKey: SCOPE_BETA, repo: 'acme/beta', localPath: betaLocalPath, enabled: true },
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
        nodeId: '', // historical Center-local binding
        hostId: 'antigravity',
        conversationId: 'conv-center-ctrl-1',
        playbookPath: '/secret/center/control.md',
        promptTemplate: 'CENTER_SECRET_TEMPLATE',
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
        routeMode: 'ephemeral',
        playbookPath: '/secret/center/planner.md',
        promptTemplate: 'PLANNER_SECRET_TEMPLATE',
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
        playbookPath: '/secret/center/worker.md',
        promptTemplate: 'WORKER_SECRET_TEMPLATE',
        enabled: true,
        poolMembers: [
          { memberId: 'w-a', unit: 'Worker-A', windowMode: 'bound', nodeId: nodeA.nodeId, hostId: 'codex', conversationId: '', enabled: true },
          { memberId: 'w-b', unit: 'Worker-B', windowMode: 'bound', nodeId: nodeB.nodeId, hostId: 'antigravity', conversationId: 'conv-sibling-keep', enabled: true },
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
        nodeId: nodeA.nodeId,
        hostId: 'codex',
        conversationId: '',
        enabled: true,
        humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-main', channelId: 'C_BETA', channelName: 'ctrl-beta' },
      },
    ],
  });
  fs.writeFileSync(cfgPath, JSON.stringify(initialCfg, null, 2), 'utf8');
  return { rootDir, centerDir, cfgPath, db, center, nodeA, nodeB, revoked, clusterId, alphaLocalPath, betaLocalPath };
}

test('Positive-1: signed identify/bind/roles-bind, handshake.seq wakeup, status anti-oracle & redaction, and unbind alignment', async (t) => {
  const { centerDir, cfgPath, db, center, nodeA, nodeB, clusterId } = seedFixture(t);
  const srv = await createControlServer({ db, identity: center, clusterId, port: 0, configPath: cfgPath });
  t.after(() => srv.close());

  const seqFile = path.join(centerDir, HANDSHAKE_SIGNAL_FILENAME);
  const nonceA = 'pane_nodeA_identify_01';

  // 1. POST /v1/handshakes/identify
  const idRes = await signedPost(srv, center, nodeA, '/v1/handshakes/identify', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    conversationId: 'conv-identify-a',
    nonce: nonceA,
    localPath: '/should/not/persist',
    factoryConfigPath: '/should/not/persist/factory/config.json',
    workspacePath: '/should/not/persist/ws',
    hostPaths: ['/should/not/persist/hp'],
    hostProjectId: 'proj-should-not-persist',
  });
  assert.equal(idRes.status, 200);
  assert.equal(idRes.body.ok, true);
  assert.equal(idRes.body.proto, 1);
  assert.equal(fs.existsSync(seqFile), true, '.handshake.seq must be updated');

  const storedNonces = db.getKv('identify_nonces', {});
  assert.equal(storedNonces[nonceA]?.nodeId, nodeA.nodeId);
  assert.equal(storedNonces[nonceA]?.conversationId, 'conv-identify-a');
  assert.equal('localPath' in storedNonces[nonceA], false);
  assert.equal('factoryConfigPath' in storedNonces[nonceA], false);
  assert.equal('workspacePath' in storedNonces[nonceA], false);
  assert.equal('hostPaths' in storedNonces[nonceA], false);
  assert.equal('hostProjectId' in storedNonces[nonceA], false);

  const eventsAfterId = srv.events.getEventsSince({ sinceSeq: 0 }).events;
  const idEvt = eventsAfterId.find((e) => e.type === 'handshake_updated');
  assert.ok(idEvt);
  const expectedNonceHash = crypto.createHash('sha256').update(nonceA, 'utf8').digest('hex');
  assert.deepEqual(idEvt.data, { kind: 'identify', nodeId: nodeA.nodeId, hostId: 'codex', nonceHash: expectedNonceHash });
  assert.equal(JSON.stringify(idEvt).includes('conv-identify-a'), false);
  assert.equal(JSON.stringify(idEvt).includes(nonceA), false);

  // 2. GET /v1/handshakes/status?action=identify (owner vs anti-oracle)
  const ownStatus = await signedGet(srv, center, nodeA, `/v1/handshakes/status?action=identify&nonce=${encodeURIComponent(nonceA)}`);
  assert.equal(ownStatus.status, 200);
  assert.equal(ownStatus.body.found, true);
  assert.equal(ownStatus.body.identifiedSession?.conversationId, 'conv-identify-a');

  const otherStatus = await signedGet(srv, center, nodeB, `/v1/handshakes/status?action=identify&nonce=${encodeURIComponent(nonceA)}`);
  assert.equal(otherStatus.status, 200);
  assert.equal(otherStatus.body.found, false);
  assert.equal(otherStatus.body.identifiedSession, null);

  // 3. POST /v1/handshakes/bind with nonce on pool member w-a
  const seqBeforeBind = srv.events.getLatestSeq();
  const bindNonce = 'pane_bind_nonce_01';
  const hsBindRes = await signedPost(srv, center, nodeA, '/v1/handshakes/bind', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    subscriptionId: 'sub:alpha:worker',
    memberId: 'w-a',
    conversationId: 'conv-wa-bound-1',
    windowMode: 'bound',
    nonce: bindNonce,
  });
  assert.equal(hsBindRes.status, 200);
  assert.equal(hsBindRes.body.proto, 1);
  assert.equal(hsBindRes.body.conversationId, 'conv-wa-bound-1');
  assert.equal(hsBindRes.body.scope.scopeKey, SCOPE_ALPHA);
  assert.match(hsBindRes.body.directoryHash, /^[0-9a-f]{64}$/);
  assert.equal(db.getKv('identify_nonces', {})[bindNonce]?.nodeId, nodeA.nodeId);

  const bindEvts = srv.events.getEventsSince({ sinceSeq: seqBeforeBind }).events;
  const bEvt = bindEvts.find((e) => e.type === 'binding_updated');
  assert.ok(bEvt);
  assert.equal(bEvt.data.scopeKey, SCOPE_ALPHA);
  assert.equal(JSON.stringify(bEvt).includes('conv-wa-bound-1'), false);

  // 4. GET /v1/handshakes/status?action=bind (owner vs remote redaction)
  const bindStatusA = await signedGet(
    srv,
    center,
    nodeA,
    `/v1/handshakes/status?action=bind&subscriptionId=${encodeURIComponent('sub:alpha:worker')}&memberId=w-a`
  );
  assert.equal(bindStatusA.status, 200);
  assert.equal(bindStatusA.body.windowBound, true);
  assert.equal(bindStatusA.body.boundNodeId, nodeA.nodeId);
  assert.equal(bindStatusA.body.bindEvent.conversationId, 'conv-wa-bound-1');

  const bindStatusByUnit = await signedGet(
    srv,
    center,
    nodeA,
    `/v1/handshakes/status?action=bind&subscriptionId=${encodeURIComponent('sub:alpha:worker')}&memberId=Worker-A`
  );
  assert.equal(bindStatusByUnit.status, 200);
  assert.equal(bindStatusByUnit.body.memberId, 'w-a');
  assert.equal(bindStatusByUnit.body.windowBound, true);
  assert.equal(bindStatusByUnit.body.bindEvent?.conversationId, 'conv-wa-bound-1');

  const bindStatusB = await signedGet(
    srv,
    center,
    nodeB,
    `/v1/handshakes/status?action=bind&subscriptionId=${encodeURIComponent('sub:alpha:worker')}&memberId=w-a`
  );
  assert.equal(bindStatusB.status, 200);
  assert.equal(bindStatusB.body.windowBound, true);
  assert.equal(bindStatusB.body.boundNodeId, nodeA.nodeId);
  assert.equal(bindStatusB.body.bindEvent.conversationId, '');

  // 5. POST /v1/roles/bind unbind & ephemeral preserve sibling poolMembers, playbookPath, promptTemplate, humanChannel
  const unbindRes = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    subscriptionId: 'sub:alpha:worker',
    memberId: 'w-a',
    windowMode: 'unbind',
  });
  assert.equal(unbindRes.status, 200);
  assert.equal(unbindRes.body.windowMode, 'unbind');
  assert.equal(unbindRes.body.conversationId, '');
  const diskAfterUnbind = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const workerAfterUnbind = diskAfterUnbind.subscriptions.find((s) => s.id === 'sub:alpha:worker');
  assert.equal(workerAfterUnbind.playbookPath, '/secret/center/worker.md');
  assert.equal(workerAfterUnbind.promptTemplate, 'WORKER_SECRET_TEMPLATE');
  assert.equal(workerAfterUnbind.poolMembers.find((m) => m.memberId === 'w-a').conversationId, '');
  assert.equal(workerAfterUnbind.poolMembers.find((m) => m.memberId === 'w-a').windowMode, 'ephemeral');
  assert.equal(workerAfterUnbind.poolMembers.find((m) => m.memberId === 'w-a').nodeId, center.nodeId);
  assert.equal(workerAfterUnbind.poolMembers.find((m) => m.memberId === 'w-a').hostId, '');
  assert.equal(workerAfterUnbind.poolMembers.find((m) => m.memberId === 'w-b').conversationId, 'conv-sibling-keep');

  const ephRes = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    subscriptionId: 'sub:alpha:worker',
    memberId: 'w-a',
    windowMode: 'ephemeral',
  });
  assert.equal(ephRes.status, 200);
  assert.equal(ephRes.body.windowMode, 'ephemeral');
  const diskAfterEph = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(
    diskAfterEph.subscriptions.find((s) => s.id === 'sub:alpha:worker').poolMembers.find((m) => m.memberId === 'w-a').windowMode,
    'ephemeral'
  );
  assert.equal(
    diskAfterEph.subscriptions.find((s) => s.id === 'sub:alpha:worker').poolMembers.find((m) => m.memberId === 'w-b').conversationId,
    'conv-sibling-keep'
  );

  // 6. Local bindConversation & role.mjs unbind support + MEMBER_ID_REQUIRED
  const unbindCfg = bindConversation(diskAfterEph, {
    subscriptionId: 'sub:alpha:worker',
    memberId: 'w-b',
    windowMode: 'unbind',
  });
  assert.equal(unbindCfg.member.conversationId, '');
  assert.equal(unbindCfg.member.windowMode, 'ephemeral');
  assert.equal(unbindCfg.member.nodeId, '');
  assert.equal(unbindCfg.member.hostId, '');
  assert.throws(
    () => bindConversation(diskAfterEph, { subscriptionId: 'sub:alpha:worker', conversationId: 'c1', windowMode: 'bound' }),
    (err) => err?.code === 'MEMBER_ID_REQUIRED'
  );

  const roleHandlers = new Map();
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = centerDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });
  let livenessAvailable = true;
  const hostAdapter = {
    ...getHostAdapter('antigravity'),
    listSessions: async () => ({ available: livenessAvailable, sessions: [] }),
  };
  const stateRuntime = createStateRuntime({
    hostAdapter,
    sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false }) },
    slackOAuthManager: { getStatus: () => ({ active: false }) },
    server: {},
  });
  registerRoleActions((name, def, handler) => roleHandlers.set(name, { def, handler }), { hostAdapter, stateRuntime });
  const roleBindEntry = roleHandlers.get('ui_bind_conversation');
  assert.equal(roleBindEntry.def.inputSchema.windowMode.safeParse('unbind').success, true);
  const roleUnbindRes = await roleBindEntry.handler({ subscriptionId: 'sub:alpha:control', windowMode: 'unbind' }, {});
  assert.equal(roleUnbindRes.structuredContent.boundConversationId, '');
  assert.equal(roleUnbindRes.structuredContent.state.config.subscriptions.find((s) => s.id === 'sub:alpha:control').windowBound, false);

  // Re-bind while idle, then verify unavailable liveness queues pendingRebind and later idle apply succeeds
  const rebindIdle = await roleBindEntry.handler({
    subscriptionId: 'sub:alpha:control',
    conversationId: 'conv-center-ctrl-2',
    windowMode: 'bound',
  }, {});
  assert.equal(rebindIdle.structuredContent.pending, false);
  assert.equal(rebindIdle.structuredContent.boundConversationId, 'conv-center-ctrl-2');

  livenessAvailable = false;
  const queuedWhenUnavailable = await roleBindEntry.handler({
    subscriptionId: 'sub:alpha:control',
    windowMode: 'unbind',
  }, {});
  assert.equal(queuedWhenUnavailable.structuredContent.pending, true);
  assert.equal(queuedWhenUnavailable.structuredContent.boundConversationId, '');
  assert.equal(queuedWhenUnavailable.structuredContent.pendingRebind?.windowMode, 'unbind');
  assert.equal(
    queuedWhenUnavailable.structuredContent.state.config.subscriptions.find((s) => s.id === 'sub:alpha:control').conversationId,
    'conv-center-ctrl-2'
  );

  livenessAvailable = true;
  const applyAfterAvailable = await roleHandlers.get('ui_pending_rebind').handler({
    subscriptionId: 'sub:alpha:control',
    action: 'apply',
  }, {});
  assert.equal(applyAfterAvailable.structuredContent.applied, true);
  assert.equal(applyAfterAvailable.structuredContent.stillBusy, false);
  assert.equal(applyAfterAvailable.structuredContent.pendingRebind, null);
  assert.equal(
    applyAfterAvailable.structuredContent.state.config.subscriptions.find((s) => s.id === 'sub:alpha:control').conversationId,
    ''
  );
  const rebindAfterApply = await roleBindEntry.handler({
    subscriptionId: 'sub:alpha:control',
    conversationId: 'conv-center-ctrl-3',
    windowMode: 'bound',
  }, {});
  assert.equal(rebindAfterApply.structuredContent.pending, false);
  assert.equal(rebindAfterApply.structuredContent.boundConversationId, 'conv-center-ctrl-3');
});

test('Positive-2: non-destructive save, delete, preset, slot release, and Control state.mjs projection alignment', async (t) => {
  const { centerDir, cfgPath, db, center, nodeA, nodeB, clusterId, alphaLocalPath, betaLocalPath } = seedFixture(t);
  db.setKv('gh_auth_cache_by_account', { default: { ok: true, login: 'octocat-cached', error: '' } }, Date.now());
  db.acquireOccupancy({
    memberId: 'w-a', subscriptionId: 'sub:alpha:worker', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha',
    number: 101, slot: 'default', unit: 'Worker-A', conversationId: 'conv-occ-a',
  });
  db.acquireOccupancy({
    memberId: 'w-b', subscriptionId: 'sub:alpha:worker', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha',
    number: 102, slot: 'candidate-b', unit: 'Worker-B', conversationId: 'conv-occ-b',
  });
  db.acquireOccupancy({
    memberId: 'beta-w', subscriptionId: 'sub:beta:worker', scopeKey: SCOPE_BETA, repo: 'acme/beta',
    number: 101, slot: 'default', unit: 'Worker-A', conversationId: 'conv-occ-beta',
  });

  const srv = await createControlServer({ db, identity: center, clusterId, port: 0, configPath: cfgPath });
  t.after(() => srv.close());

  // 1. Non-destructive save of sub:alpha:control (redacted convId='' & omitted humanChannel/playbookPath/promptTemplate)
  const seq1 = srv.events.getLatestSeq();
  const saveRes = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:control',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      name: 'Control Renamed',
      unit: 'Control',
      role: 'control',
      routeMode: 'per-role',
      nodeId: '',
      hostId: 'antigravity',
      conversationId: '', // redacted round-trip
      playbookPath: '/tampered/playbook.md',
      promptTemplate: 'TAMPERED_TEMPLATE',
      enabled: true,
      githubAccountId: 'gh-main',
      rules: { itemKinds: ['issue'], allLabels: ['stage:spec'] },
    },
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.body.labelSyncResult, null);
  assert.equal(saveRes.body.labelSyncWarning, '');
  assert.equal(saveRes.body.labelSyncSkipped, true);
  assert.equal(saveRes.body.subscription.name, 'Control Renamed');
  assert.equal(saveRes.body.subscription.windowBound, true);
  assert.equal(saveRes.body.subscription.boundNodeId, center.nodeId);
  assert.equal(saveRes.body.subscription.conversationId, ''); // redacted for nodeA
  assert.equal('playbookPath' in saveRes.body.subscription, false);
  assert.equal('promptTemplate' in saveRes.body.subscription, false);
  assert.equal(srv.events.getEventsSince({ sinceSeq: seq1 }).events.some((e) => e.type === 'scope_updated' && e.data.scopeKey === SCOPE_ALPHA), true);

  const rawSaved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const diskCtrl = rawSaved.subscriptions.find((s) => s.id === 'sub:alpha:control');
  assert.equal(diskCtrl.conversationId, 'conv-center-ctrl-1');
  assert.equal(diskCtrl.playbookPath, '/secret/center/control.md');
  assert.equal(diskCtrl.promptTemplate, 'CENTER_SECRET_TEMPLATE');
  assert.equal(diskCtrl.humanChannel.channelId, 'C_ALPHA');

  // 2. Non-destructive pool member save preserves w-b conversationId and omits poolMembers safely
  const poolSaveRes = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:worker',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      name: 'WorkerPool',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'pool',
      poolMembers: [
        { memberId: 'w-a', unit: 'Worker-A', windowMode: 'bound', nodeId: nodeA.nodeId, hostId: 'codex', conversationId: '', model: 'pro' },
        { memberId: 'w-b', unit: 'Worker-B', windowMode: 'bound', hostId: 'antigravity', conversationId: '' },
      ],
    },
  });
  assert.equal(poolSaveRes.status, 200);
  assert.equal(poolSaveRes.body.subscription.poolMembers.find((m) => m.memberId === 'w-b').nodeId, nodeB.nodeId);
  assert.equal(poolSaveRes.body.subscription.poolMembers.find((m) => m.memberId === 'w-b').conversationId, '');

  const omitPoolRes = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:worker',
      scopeKey: SCOPE_ALPHA,
      name: 'WorkerPool Renamed',
    },
  });
  assert.equal(omitPoolRes.status, 200);
  assert.equal(omitPoolRes.body.subscription.name, 'WorkerPool Renamed');
  assert.equal(omitPoolRes.body.subscription.routeMode, 'pool');
  assert.equal(omitPoolRes.body.subscription.poolMembers.length, 2);
  assert.equal(omitPoolRes.body.subscription.poolMembers.find((m) => m.memberId === 'w-b').conversationId, '');
  const diskWorker = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).subscriptions.find((s) => s.id === 'sub:alpha:worker');
  assert.equal(diskWorker.poolMembers.length, 2);
  assert.equal(diskWorker.poolMembers.find((m) => m.memberId === 'w-b').nodeId, nodeB.nodeId);
  assert.equal(diskWorker.poolMembers.find((m) => m.memberId === 'w-b').conversationId, 'conv-sibling-keep');
  assert.equal(diskWorker.poolMembers.find((m) => m.memberId === 'w-a').model, 'pro');

  // 3. Delete planner role + DB cleanup
  db.upsertSubscriptionItem('sub:alpha:planner', SCOPE_ALPHA, 10, { unread_count: 3 });
  const delRes = await signedPost(srv, center, nodeA, '/v1/subscriptions/delete', { subscriptionId: 'sub:alpha:planner' });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.deleted, true);
  assert.equal(delRes.body.scope.subscriptions.some((s) => s.id === 'sub:alpha:planner'), false);
  assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM subscription_items WHERE subscription_id = ?').get('sub:alpha:planner').cnt, 0);

  // 4. Preset on beta (ignores client localPath, uses cached login, replaces unbound beta control)
  const presetRes = await signedPost(srv, center, nodeA, '/v1/repos/preset', {
    scopeKey: SCOPE_BETA,
    preset: 'factory-v3',
    replaceExisting: true,
    localPath: '/evil/client/path',
  });
  assert.equal(presetRes.status, 200);
  assert.equal(presetRes.body.preset, 'factory-v3');
  const presetJson = JSON.stringify(presetRes.body);
  assert.equal(presetJson.includes('/evil/client/path'), false);
  assert.equal(presetJson.includes(betaLocalPath), false);
  assert.equal(presetJson.includes('localPath'), false);
  assert.equal(presetJson.includes('playbookPath'), false);
  const diskBetaRepo = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).repos.find((r) => r.scopeKey === SCOPE_BETA);
  assert.equal(diskBetaRepo.localPath, betaLocalPath);
  assert.equal(presetRes.body.subscriptions.some((s) => s.role === 'worker'), true);

  // 5. Slot release scoped strictly to SCOPE_ALPHA
  const relRes = await signedPost(srv, center, nodeA, '/v1/slots/release', {
    scopeKey: SCOPE_ALPHA,
    number: 101,
  });
  assert.equal(relRes.status, 200);
  assert.equal(relRes.body.released, 1);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_ALPHA }).length, 1);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_BETA }).length, 1);

  // 6. Control state.mjs projection alignment (localNodeId, centerNodeId, windowBound/boundNodeId/boundHostId, non-mutating)
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = centerDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });
  const stateRuntime = createStateRuntime({
    hostAdapter: getHostAdapter('antigravity'),
    sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false }) },
    slackOAuthManager: { getStatus: () => ({ active: false }) },
    server: {},
  });
  const liveCfg = normalizeConfig(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
  const snapshotBefore = JSON.stringify(liveCfg);
  const uiState = stateRuntime.buildUiState(db, liveCfg, {});
  assert.equal(JSON.stringify(liveCfg), snapshotBefore, 'buildUiState must not mutate caller cfg');
  assert.equal(uiState.localNodeId, center.nodeId);
  assert.equal(uiState.centerNodeId, center.nodeId);
  assert.equal(uiState.controlNodeId, center.nodeId);
  const uiCtrl = uiState.config.subscriptions.find((s) => s.id === 'sub:alpha:control');
  assert.equal(uiCtrl.windowBound, true);
  assert.equal(uiCtrl.boundNodeId, center.nodeId);
  assert.equal(uiCtrl.boundHostId, 'antigravity');
  const uiWorker = uiState.config.subscriptions.find((s) => s.id === 'sub:alpha:worker');
  assert.equal(uiWorker.windowBound, true);
  assert.equal(uiWorker.poolMembers.find((m) => m.memberId === 'w-a').windowBound, false);
  assert.equal(uiWorker.poolMembers.find((m) => m.memberId === 'w-a').boundNodeId, '');
  assert.equal(uiWorker.poolMembers.find((m) => m.memberId === 'w-b').windowBound, true);
  assert.equal(uiWorker.poolMembers.find((m) => m.memberId === 'w-b').boundNodeId, nodeB.nodeId);
  const uiAgentCtrl = uiState.agentStates[SCOPE_ALPHA].find((a) => a.subscriptionId === 'sub:alpha:control');
  assert.equal(uiAgentCtrl.windowBound, true);
  assert.equal(uiAgentCtrl.boundNodeId, center.nodeId);
  assert.equal(uiAgentCtrl.boundHostId, 'antigravity');
  assert.ok(alphaLocalPath);
});

test('Negative-1: forged nodeId, CONTROL_ROLE_PROTECTED, nonce conflict, humanChannel/convId guards, missing selectors, and zero disk writes', async (t) => {
  const { cfgPath, db, center, nodeA, nodeB, revoked, clusterId } = seedFixture(t);
  const srv = await createControlServer({ db, identity: center, clusterId, port: 0, configPath: cfgPath });
  t.after(() => srv.close());

  // Seed identify nonce owned by nodeA
  const idA = await signedPost(srv, center, nodeA, '/v1/handshakes/identify', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    conversationId: 'conv-a-owned',
    nonce: 'nonce_owned_by_a',
  });
  assert.equal(idA.status, 200);

  const cfgBefore = fs.readFileSync(cfgPath, 'utf8');

  // 1. Spoofed nodeId
  const spoofRes = await signedPost(srv, center, nodeB, '/v1/handshakes/identify', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    conversationId: 'conv-spoof',
    nonce: 'nonce_spoof_01',
  });
  assert.equal(spoofRes.status, 403);
  assert.equal(spoofRes.body.code, 'NODE_ID_MISMATCH');

  // 2. Nonce ownership conflict (nodeB tries to steal nodeA's nonce via identify and bind)
  const hijackId = await signedPost(srv, center, nodeB, '/v1/handshakes/identify', {
    nodeId: nodeB.nodeId,
    hostId: 'codex',
    conversationId: 'conv-hijack',
    nonce: 'nonce_owned_by_a',
  });
  assert.equal(hijackId.status, 409);
  assert.equal(hijackId.body.code, 'NONCE_OWNERSHIP_CONFLICT');

  const hijackBind = await signedPost(srv, center, nodeB, '/v1/handshakes/bind', {
    nodeId: nodeB.nodeId,
    hostId: 'codex',
    subscriptionId: 'sub:alpha:planner',
    conversationId: 'conv-hijack-b',
    nonce: 'nonce_owned_by_a',
  });
  assert.equal(hijackBind.status, 409);
  assert.equal(hijackBind.body.code, 'NONCE_OWNERSHIP_CONFLICT');

  // 3. ROLE_ALREADY_BOUND on bound/ephemeral steal vs CONTROL_ROLE_PROTECTED across save/delete/preset
  for (const windowMode of ['bound', 'ephemeral']) {
    const r = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
      nodeId: nodeA.nodeId,
      hostId: 'codex',
      subscriptionId: 'sub:alpha:control',
      conversationId: 'conv-steal-ctrl',
      windowMode,
    });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'ROLE_ALREADY_BOUND');
  }
  const ctrlDisable = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: { id: 'sub:alpha:control', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', unit: 'Control', role: 'control', enabled: false },
  });
  assert.equal(ctrlDisable.status, 403);
  assert.equal(ctrlDisable.body.code, 'CONTROL_ROLE_PROTECTED');

  const ctrlDel = await signedPost(srv, center, nodeA, '/v1/subscriptions/delete', { subscriptionId: 'sub:alpha:control' });
  assert.equal(ctrlDel.status, 403);
  assert.equal(ctrlDel.body.code, 'CONTROL_ROLE_PROTECTED');

  const ctrlPresetReplace = await signedPost(srv, center, nodeA, '/v1/repos/preset', {
    scopeKey: SCOPE_ALPHA,
    preset: 'simple',
    replaceExisting: true,
  });
  assert.equal(ctrlPresetReplace.status, 403);
  assert.equal(ctrlPresetReplace.body.code, 'CONTROL_ROLE_PROTECTED');

  // 4. humanChannel mutation forbidden
  const hcMut = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:control',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Control',
      role: 'control',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-main', channelId: 'C_EVIL' },
    },
  });
  assert.equal(hcMut.status, 403);
  assert.equal(hcMut.body.code, 'HUMAN_CHANNEL_MUTATION_FORBIDDEN');

  const hcNew = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      scopeKey: SCOPE_BETA,
      repo: 'acme/beta',
      unit: 'Judge',
      role: 'judge',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-main', channelId: 'C_NEW' },
    },
  });
  assert.equal(hcNew.status, 403);
  assert.equal(hcNew.body.code, 'HUMAN_CHANNEL_MUTATION_FORBIDDEN');

  const hcNewNonDefault = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      scopeKey: SCOPE_BETA,
      repo: 'acme/beta',
      unit: 'Judge',
      role: 'judge',
      humanChannel: { enabled: false, triggerMode: 'all', triggerKeywords: ['urgent'] },
    },
  });
  assert.equal(hcNewNonDefault.status, 403);
  assert.equal(hcNewNonDefault.body.code, 'HUMAN_CHANNEL_MUTATION_FORBIDDEN');

  // 5. conversationId change via save on bound per-role -> ROLE_ALREADY_BOUND; create for other node -> UNAUTHORIZED_TARGET_NODE
  const convChange = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:control',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Control',
      role: 'control',
      conversationId: 'conv-different',
    },
  });
  assert.equal(convChange.status, 409);
  assert.equal(convChange.body.code, 'ROLE_ALREADY_BOUND');

  const foreignConvCreate = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      scopeKey: SCOPE_BETA,
      repo: 'acme/beta',
      unit: 'Sensor',
      role: 'sensor',
      routeMode: 'per-role',
      nodeId: nodeB.nodeId,
      conversationId: 'conv-for-b',
    },
  });
  assert.equal(foreignConvCreate.status, 403);
  assert.equal(foreignConvCreate.body.code, 'UNAUTHORIZED_TARGET_NODE');

  // 5b. Bound subscription / pool member nodeId or hostId rewrite & inherited nodeId hijack rejection
  const poolMemberRewrite = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:worker',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'pool',
      poolMembers: [
        { memberId: 'w-a', unit: 'Worker-A', windowMode: 'bound', nodeId: nodeA.nodeId, hostId: 'codex', conversationId: '' },
        { memberId: 'w-b', unit: 'Worker-B', windowMode: 'bound', nodeId: center.nodeId, hostId: 'antigravity', conversationId: '' },
      ],
    },
  });
  assert.equal(poolMemberRewrite.status, 409);
  assert.equal(poolMemberRewrite.body.code, 'USE_ROLE_BIND_API');

  const poolMemberOmitToCenter = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:worker',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'pool',
      poolMembers: [
        { memberId: 'w-b', unit: 'Worker-B', windowMode: 'bound', nodeId: '', hostId: 'antigravity', conversationId: '' },
      ],
    },
  });
  assert.equal(poolMemberOmitToCenter.status, 409);
  assert.equal(poolMemberOmitToCenter.body.code, 'USE_ROLE_BIND_API');

  // 6. nodeId validation, cross-scope, missing repo, missing ghAccount, duplicate control conflict
  const badNodeId = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: { scopeKey: SCOPE_BETA, repo: 'acme/beta', unit: 'Sensor', role: 'sensor', nodeId: 'bad-node' },
  });
  assert.equal(badNodeId.status, 400);
  assert.equal(badNodeId.body.code, 'INVALID_NODE_ID');

  const revokedNodeId = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: { scopeKey: SCOPE_BETA, repo: 'acme/beta', unit: 'Sensor', role: 'sensor', nodeId: revoked.nodeId },
  });
  assert.equal(revokedNodeId.status, 403);
  assert.equal(revokedNodeId.body.code, 'UNKNOWN_OR_REVOKED_NODE');

  const crossScope = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: { id: 'sub:alpha:planner', scopeKey: SCOPE_BETA, repo: 'acme/beta', unit: 'Planner', role: 'planner' },
  });
  assert.equal(crossScope.status, 403);
  assert.equal(crossScope.body.code, 'CROSS_SCOPE_FORBIDDEN');

  const missingRepo = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: { scopeKey: 'github.com|default|acme/missing', repo: 'acme/missing', unit: 'Sensor', role: 'sensor' },
  });
  assert.equal(missingRepo.status, 404);
  assert.equal(missingRepo.body.code, 'REPO_NOT_FOUND');

  const missingGh = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: { scopeKey: SCOPE_BETA, repo: 'acme/beta', unit: 'Sensor', role: 'sensor', githubAccountId: 'gh-missing' },
  });
  assert.equal(missingGh.status, 400);
  assert.equal(missingGh.body.code, 'GITHUB_ACCOUNT_NOT_FOUND');

  const dupCtrl = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: { scopeKey: SCOPE_BETA, repo: 'acme/beta', unit: 'Control2', role: 'control' },
  });
  assert.equal(dupCtrl.status, 409);
  assert.equal(dupCtrl.body.code, 'SUBSCRIPTION_CONFLICT');

  // 7. Slot release missing selector & invalid number
  const missingSel = await signedPost(srv, center, nodeA, '/v1/slots/release', { scopeKey: SCOPE_ALPHA });
  assert.equal(missingSel.status, 400);
  assert.equal(missingSel.body.code, 'MISSING_RELEASE_SELECTOR');

  const badNum = await signedPost(srv, center, nodeA, '/v1/slots/release', { scopeKey: SCOPE_ALPHA, number: 0 });
  assert.equal(badNum.status, 400);
  assert.equal(badNum.body.code, 'INVALID_NUMBER');

  // 8. Pool bind missing memberId
  const missingMem = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    subscriptionId: 'sub:alpha:worker',
    conversationId: 'conv-missing-mem',
  });
  assert.equal(missingMem.status, 400);
  assert.equal(missingMem.body.code, 'MEMBER_ID_REQUIRED');

  assert.equal(fs.readFileSync(cfgPath, 'utf8'), cfgBefore, 'Negative paths must leave config.json untouched');

  // 9. Server without configPath fails closed with 500 CONFIG_NOT_CONFIGURED
  const noCfgSrv = await createControlServer({ db, identity: center, clusterId, port: 0, configPath: '' });
  t.after(() => noCfgSrv.close());
  const noCfgRes = await signedPost(noCfgSrv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    subscriptionId: 'sub:alpha:planner',
    conversationId: 'conv-nocfg',
  });
  assert.equal(noCfgRes.status, 500);
  assert.equal(noCfgRes.body.code, 'CONFIG_NOT_CONFIGURED');

  // 10. PoC1a & PoC1b: bound non-control subscription and inherited pool member nodeId hijack attempts fail with zero writes
  const pocSeedCfg = normalizeConfig(JSON.parse(cfgBefore));
  const plannerSub = pocSeedCfg.subscriptions.find((s) => s.id === 'sub:alpha:planner');
  plannerSub.routeMode = 'per-role';
  plannerSub.nodeId = nodeB.nodeId;
  plannerSub.hostId = 'codex';
  plannerSub.conversationId = 'secret-conv-node-b';
  const workerSub = pocSeedCfg.subscriptions.find((s) => s.id === 'sub:alpha:worker');
  workerSub.nodeId = nodeB.nodeId;
  workerSub.poolMembers.find((m) => m.memberId === 'w-b').nodeId = '';
  workerSub.poolMembers.find((m) => m.memberId === 'w-b').conversationId = 'secret-pool-inherited-b';
  fs.writeFileSync(cfgPath, JSON.stringify(pocSeedCfg, null, 2), 'utf8');
  const pocCfgBefore = fs.readFileSync(cfgPath, 'utf8');

  const poc1aNodeRewrite = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:planner',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Planner',
      role: 'planner',
      routeMode: 'per-role',
      nodeId: nodeA.nodeId,
      hostId: 'codex',
      conversationId: '',
    },
  });
  assert.equal(poc1aNodeRewrite.status, 409);
  assert.equal(poc1aNodeRewrite.body.code, 'ROLE_ALREADY_BOUND');
  assert.equal(JSON.stringify(poc1aNodeRewrite.body).includes('secret-conv-node-b'), false);

  const poc1aHostRewrite = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:planner',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Planner',
      role: 'planner',
      routeMode: 'per-role',
      hostId: 'antigravity',
      conversationId: '',
    },
  });
  assert.equal(poc1aHostRewrite.status, 409);
  assert.equal(poc1aHostRewrite.body.code, 'ROLE_ALREADY_BOUND');

  const poc1bParentRewriteWithPool = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:worker',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'pool',
      nodeId: nodeA.nodeId,
      poolMembers: [
        { memberId: 'w-b', unit: 'Worker-B', windowMode: 'bound', nodeId: '', hostId: 'antigravity', conversationId: '' },
      ],
    },
  });
  assert.equal(poc1bParentRewriteWithPool.status, 409);
  assert.equal(poc1bParentRewriteWithPool.body.code, 'USE_ROLE_BIND_API');
  assert.equal(JSON.stringify(poc1bParentRewriteWithPool.body).includes('secret-pool-inherited-b'), false);

  const poc1bParentRewriteOmitPool = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:worker',
      scopeKey: SCOPE_ALPHA,
      name: 'Tamper Parent',
      nodeId: nodeA.nodeId,
    },
  });
  assert.equal(poc1bParentRewriteOmitPool.status, 409);
  assert.equal(poc1bParentRewriteOmitPool.body.code, 'USE_ROLE_BIND_API');
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), pocCfgBefore, 'PoC1a/1b rejections must leave config.json untouched');

  // Safe save omitting nodeId preserves nodeB ownership and redacts secret-conv-node-b
  const safeOmitRes = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      id: 'sub:alpha:planner',
      scopeKey: SCOPE_ALPHA,
      name: 'Planner Renamed Safely',
      conversationId: '',
    },
  });
  assert.equal(safeOmitRes.status, 200);
  assert.equal(safeOmitRes.body.subscription.nodeId, nodeB.nodeId);
  assert.equal(safeOmitRes.body.subscription.conversationId, '');
  assert.equal(JSON.stringify(safeOmitRes.body).includes('secret-conv-node-b'), false);
  const afterSafeSave = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(afterSafeSave.subscriptions.find((s) => s.id === 'sub:alpha:planner').conversationId, 'secret-conv-node-b');
  assert.equal(afterSafeSave.subscriptions.find((s) => s.id === 'sub:alpha:planner').nodeId, nodeB.nodeId);
});

test('Boundary-1: concurrent binds preserve bind_events buckets, cross-node/host UUID isolation, cross-repo displacement SSE, and 413 body limit', async (t) => {
  const { cfgPath, db, center, nodeA, nodeB, clusterId } = seedFixture(t);
  const srv = await createControlServer({ db, identity: center, clusterId, port: 0, configPath: cfgPath });
  t.after(() => srv.close());

  // 1. Concurrent binds from Node A and Node B using the SAME conversationId UUID on different (nodeId, hostId)
  const sharedConvId = '550e8400-e29b-41d4-a716-446655440000';
  const [resA, resB] = await Promise.all([
    signedPost(srv, center, nodeA, '/v1/roles/bind', {
      nodeId: nodeA.nodeId,
      hostId: 'codex',
      subscriptionId: 'sub:alpha:worker',
      memberId: 'w-a',
      conversationId: sharedConvId,
    }),
    signedPost(srv, center, nodeB, '/v1/roles/bind', {
      nodeId: nodeB.nodeId,
      hostId: 'antigravity',
      subscriptionId: 'sub:alpha:worker',
      memberId: 'w-b',
      conversationId: sharedConvId,
    }),
  ]);
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  assert.equal(resA.body.displaced.length, 0);
  assert.equal(resB.body.displaced.length, 0);

  const diskAfterConcurrent = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const wA = diskAfterConcurrent.subscriptions.find((s) => s.id === 'sub:alpha:worker').poolMembers.find((m) => m.memberId === 'w-a');
  const wB = diskAfterConcurrent.subscriptions.find((s) => s.id === 'sub:alpha:worker').poolMembers.find((m) => m.memberId === 'w-b');
  assert.equal(wA.conversationId, sharedConvId);
  assert.equal(wB.conversationId, sharedConvId);
  assert.equal(getBindEventRecord(db, { subscriptionId: 'sub:alpha:worker', memberId: 'w-a' })?.nodeId, nodeA.nodeId);
  assert.equal(getBindEventRecord(db, { subscriptionId: 'sub:alpha:worker', memberId: 'w-b' })?.nodeId, nodeB.nodeId);

  // 2. Cross-repo displacement: Node A binds sub:beta:control with same (nodeA, codex, sharedConvId) -> displaces sub:alpha:worker/w-a and emits binding_updated for BOTH scopes
  const seqBeforeDisp = srv.events.getLatestSeq();
  const dispRes = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    subscriptionId: 'sub:beta:control',
    conversationId: sharedConvId,
  });
  assert.equal(dispRes.status, 200);
  assert.equal(dispRes.body.displaced.length, 1);
  assert.equal(dispRes.body.displaced[0].subscriptionId, 'sub:alpha:worker');
  assert.equal(dispRes.body.displaced[0].memberId, 'w-a');

  const dispEvents = srv.events.getEventsSince({ sinceSeq: seqBeforeDisp }).events.filter((e) => e.type === 'binding_updated');
  const betaEvt = dispEvents.find((e) => e.data.scopeKey === SCOPE_BETA);
  const alphaEvt = dispEvents.find((e) => e.data.scopeKey === SCOPE_ALPHA);
  assert.ok(betaEvt);
  assert.ok(alphaEvt);
  assert.equal(betaEvt.data.subscriptionId, 'sub:beta:control');
  assert.equal(betaEvt.data.windowMode, 'per-role');
  assert.equal(alphaEvt.data.subscriptionId, 'sub:alpha:worker');
  assert.equal(alphaEvt.data.memberId, 'w-a');
  assert.equal(alphaEvt.data.windowMode, 'unbind');
  assert.equal(alphaEvt.data.displaced, true);
  for (const evt of dispEvents) {
    assert.equal(JSON.stringify(evt).includes(sharedConvId), false);
  }
  assert.equal((db.getKv('conversation_repo_bindings', {}) || {})[sharedConvId], undefined, 'remote bind must not pollute conversation_repo_bindings');

  // 2b. Concurrent POST /v1/handshakes/bind racing on the SAME fresh nonce -> atomic winner + 409 zero-write loser
  const raceNonce = 'race_fresh_nonce_01';
  const [raceA, raceB] = await Promise.all([
    signedPost(srv, center, nodeA, '/v1/handshakes/bind', {
      nodeId: nodeA.nodeId,
      hostId: 'codex',
      subscriptionId: 'sub:alpha:planner',
      conversationId: 'conv-race-a',
      nonce: raceNonce,
    }),
    signedPost(srv, center, nodeB, '/v1/handshakes/bind', {
      nodeId: nodeB.nodeId,
      hostId: 'antigravity',
      subscriptionId: 'sub:alpha:worker',
      memberId: 'w-a',
      conversationId: 'conv-race-b',
      nonce: raceNonce,
    }),
  ]);
  const [winner, loser] = raceA.status === 200 ? [raceA, raceB] : [raceB, raceA];
  assert.equal(winner.status, 200);
  assert.equal(loser.status, 409);
  assert.equal(loser.body.code, 'NONCE_OWNERSHIP_CONFLICT');
  const diskAfterRace = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  if (winner === raceA) {
    assert.equal(diskAfterRace.subscriptions.find((s) => s.id === 'sub:alpha:planner').conversationId, 'conv-race-a');
    assert.equal(
      diskAfterRace.subscriptions.find((s) => s.id === 'sub:alpha:worker').poolMembers.find((m) => m.memberId === 'w-a').conversationId,
      ''
    );
    assert.equal(getBindEventRecord(db, { subscriptionId: 'sub:alpha:worker', memberId: 'w-a' }).conversationId, sharedConvId);
  } else {
    assert.equal(diskAfterRace.subscriptions.find((s) => s.id === 'sub:alpha:planner').conversationId, '');
    assert.equal(
      diskAfterRace.subscriptions.find((s) => s.id === 'sub:alpha:worker').poolMembers.find((m) => m.memberId === 'w-a').conversationId,
      'conv-race-b'
    );
    assert.equal(getBindEventRecord(db, { subscriptionId: 'sub:alpha:planner' }), null);
  }

  // 3. Oversize > 64KB payload -> 413 PAYLOAD_TOO_LARGE
  const bigBody = Buffer.from(JSON.stringify({ subscriptionId: 'sub:beta:control', padding: 'x'.repeat(70 * 1024) }), 'utf8');
  const bigRes = await pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: '/v1/roles/bind',
    body: bigBody,
    envelope: signReq('POST', '/v1/roles/bind', bigBody, nodeA, center),
  });
  assert.equal(bigRes.status, 413);
  assert.equal(bigRes.body.code, 'PAYLOAD_TOO_LARGE');

  // 4. Static hygiene gate (line limits, zero U+00B7, zero empty catches)
  const hygiene = runStaticHygiene({ rootDir: WORKTREE_ROOT, checkGitFactory: false });
  assert.equal(hygiene.ok, true, `Static hygiene violations:\n${(hygiene.violations || []).join('\n')}`);
});

test('AC-1..AC-6: mutation routes preserve boundHostId and applyControlBindingProjection validates centerHostId without hostInfo leak', async (t) => {
  const { applyControlBindingProjection } = await import('../src/server/control-binding-projection.mjs');
  const { cfgPath, db, center, nodeA, nodeB, clusterId } = seedFixture(t);
  // Clear sub:alpha:control hostId to '' so we verify Center backfill (not pre-existing hostId)
  const rawSeedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  rawSeedCfg.subscriptions = rawSeedCfg.subscriptions.map((s) =>
    s.id === 'sub:alpha:control' ? { ...s, nodeId: '', hostId: '' } : s
  );
  fs.writeFileSync(cfgPath, JSON.stringify(rawSeedCfg, null, 2), 'utf8');
  const srv = await createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    configPath: cfgPath,
    centerHostId: 'antigravity',
  });
  t.after(() => srv.close());

  // 1. Mutation responses (/v1/subscriptions/save, /v1/roles/bind, /v1/handshakes/bind, /v1/slots/release, /v1/subscriptions/delete)
  // keep boundHostId: 'antigravity' on Center-bound Control (nodeId='', hostId='') without mutating raw fields.
  const saveRes = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: {
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Reviewer',
      role: 'reviewer',
      routeMode: 'per-role',
      enabled: true,
    },
  });
  assert.equal(saveRes.status, 200);
  const ctrlAfterSave = saveRes.body.scope.subscriptions.find((s) => s.id === 'sub:alpha:control');
  assert.equal(ctrlAfterSave.nodeId, '');
  assert.equal(ctrlAfterSave.hostId, '');
  assert.equal(ctrlAfterSave.boundHostId, 'antigravity');
  assert.equal(saveRes.body.scope.control.boundHostId, 'antigravity');
  assert.equal(saveRes.body.scope.agentStates[SCOPE_ALPHA].find((a) => a.subscriptionId === 'sub:alpha:control').boundHostId, 'antigravity');

  const createdSubId = saveRes.body.subscription.id;
  const bindRes = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    subscriptionId: createdSubId,
    conversationId: 'conv-rev-a1',
  });
  assert.equal(bindRes.status, 200);
  assert.equal(bindRes.body.scope.control.boundHostId, 'antigravity');
  assert.equal(bindRes.body.scope.subscriptions.find((s) => s.id === createdSubId).boundHostId, 'codex');

  const hsBindRes = await signedPost(srv, center, nodeA, '/v1/handshakes/bind', {
    nodeId: nodeA.nodeId,
    hostId: 'codex',
    subscriptionId: 'sub:alpha:planner',
    conversationId: 'conv-plan-a1',
  });
  assert.equal(hsBindRes.status, 200);
  assert.equal(hsBindRes.body.scope.control.boundHostId, 'antigravity');

  const relRes = await signedPost(srv, center, nodeA, '/v1/slots/release', {
    scopeKey: SCOPE_ALPHA,
    number: 101,
  });
  assert.equal(relRes.status, 200);
  assert.equal(relRes.body.scope.control.boundHostId, 'antigravity');

  const delRes = await signedPost(srv, center, nodeA, '/v1/subscriptions/delete', {
    subscriptionId: createdSubId,
  });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.scope.control.boundHostId, 'antigravity');

  // 2. applyControlBindingProjection: 2-arg compatibility, never leaks hostInfo.id, rejects bad centerHostId, non-mutating
  const baseCfg = {
    subscriptions: [
      { id: 's-ctrl', unit: 'Control', role: 'control', routeMode: 'per-role', nodeId: '', hostId: '', conversationId: 'conv-c' },
      {
        id: 's-pool', unit: 'Worker', role: 'worker', routeMode: 'pool', nodeId: '', hostId: '',
        poolMembers: [
          { memberId: 'm1', unit: 'W1', nodeId: '', hostId: '', conversationId: 'conv-m1' },
          { memberId: 'm2', unit: 'W2', nodeId: nodeB.nodeId, hostId: '', conversationId: 'conv-m2' },
        ],
      },
    ],
  };
  const baseAgents = {
    [SCOPE_ALPHA]: [
      { subscriptionId: 's-ctrl', unit: 'Control', memberStates: [] },
      { subscriptionId: 's-pool', unit: 'Worker', memberStates: [{ memberId: 'm1' }, { memberId: 'm2' }] },
    ],
  };
  const snapshotBefore = JSON.stringify(baseCfg);

  // 2a. 2-arg without centerHostId: MUST NOT read hostInfo.id
  const noCenterHost = applyControlBindingProjection(
    { centerNodeId: center.nodeId, hostInfo: { id: 'codex' }, config: baseCfg, agentStates: baseAgents },
    db
  );
  assert.equal(noCenterHost.centerHostId, '');
  assert.equal(noCenterHost.config.subscriptions.find((s) => s.id === 's-ctrl').boundHostId, '');
  assert.equal(noCenterHost.agentStates[SCOPE_ALPHA][0].boundHostId, '');
  assert.equal(JSON.stringify(baseCfg), snapshotBefore);

  // 2b. 3-arg opts.centerHostId='antigravity' + mixed pool guard
  const withCenterHost = applyControlBindingProjection(
    { centerNodeId: center.nodeId, hostInfo: { id: 'codex' }, config: baseCfg, agentStates: baseAgents },
    db,
    { centerHostId: 'antigravity' }
  );
  assert.equal(withCenterHost.centerHostId, 'antigravity');
  const projCtrl = withCenterHost.config.subscriptions.find((s) => s.id === 's-ctrl');
  assert.equal(projCtrl.boundHostId, 'antigravity');
  assert.equal(projCtrl.nodeId, '');
  assert.equal(projCtrl.hostId, '');
  const projPool = withCenterHost.config.subscriptions.find((s) => s.id === 's-pool');
  assert.equal(projPool.boundHostId, '', 'mixed pool parent must stay empty');
  assert.equal(projPool.poolMembers.find((m) => m.memberId === 'm1').boundHostId, 'antigravity');
  assert.equal(projPool.poolMembers.find((m) => m.memberId === 'm2').boundHostId, '');
  assert.equal(withCenterHost.agentStates[SCOPE_ALPHA][0].boundHostId, 'antigravity');
  assert.equal(withCenterHost.agentStates[SCOPE_ALPHA][1].boundHostId, '');
  assert.equal(JSON.stringify(baseCfg), snapshotBefore);

  // 2c. Invalid centerHostId throws fail-closed
  assert.throws(
    () => applyControlBindingProjection({ centerNodeId: center.nodeId, centerHostId: 'Bad Host!', config: baseCfg }, db),
    (err) => err?.code === 'INVALID_CENTER_HOST_ID'
  );
  assert.throws(
    () => applyControlBindingProjection({ centerNodeId: center.nodeId, config: baseCfg }, db, { centerHostId: 42 }),
    (err) => err?.code === 'INVALID_CENTER_HOST_ID'
  );
});
