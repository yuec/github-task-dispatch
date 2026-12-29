import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import { createControlClient } from '../src/client/control-client.mjs';
import {
  createInitialClientState,
  validateStateHeaderPayload,
} from '../src/client/control-client-state.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest } from '../src/control/tls-pin.mjs';
import { registerControlActions } from '../src/server/actions/control.mjs';
import { buildClientUiState } from '../src/server/client-state.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import {
  createPairingVoucher,
  encodePairingCode,
  redeemPairingVoucher,
  signPairingProof,
} from '../src/shared/cluster/pairing.mjs';
import { createDefaultConfig, loadConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { formatSanitizedClaimedDispatch } from '../src/shared/dispatch-routing.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CLUSTER_ID = 'cluster-2a-env';
const SCOPE_CONTROL = 'github.com|acct-control|acme/app';
const CONV_A = 'aaaaaaaa-1111-4222-8333-444444444444';
const MIDDLE_DOT = '\u00b7';

const ENVELOPE_REQUIRED_FIELDS = [
  'envelopeId',
  'scopeKey',
  'gitHost',
  'repo',
  'number',
  'kind',
  'stage',
  'priority',
  'unit',
  'slot',
  'targetHostId',
  'playbookPath',
  'eventKey',
  'controlEpoch',
  'centerNodeId',
  'prompt',
  'worktreeHint',
];

function makeTmpDir(t, prefix = 'gtd-rte-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function countLines(relPath) {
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

function extractFrontmatterAndBody(promptText) {
  const text = String(promptText || '');
  const m = text.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/);
  if (!m) return { frontmatter: '', body: text };
  return { frontmatter: m[1], body: m[2] || '' };
}

function upsertRepoItem(db, {
  scopeKey = SCOPE_CONTROL,
  gitHost = 'github.com',
  accountId = 'acct-control',
  repo = 'acme/app',
  number,
  kind = 'issue',
  title = `Item #${number}`,
  stage = 'stage:work',
  priority = 'P1',
  nowMs = Date.now(),
}) {
  db.conn
    .prepare(
      `INSERT OR REPLACE INTO repo_items
       (scope_key, git_host, account_id, repo, number, kind, title, state, stage, priority, updated_at_ms, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`
    )
    .run(scopeKey, gitHost, accountId, repo, number, kind, title, stage, priority, nowMs, nowMs);
}

function seedPendingDispatch(db, {
  eventKey,
  subscriptionId = 'sub:acme__app:worker',
  scopeKey = SCOPE_CONTROL,
  gitHost = 'github.com',
  accountId = 'acct-control',
  repo = 'acme/app',
  number = 42,
  unit = 'Worker-A',
  slot = 'default',
  routeMode = 'per-role',
  targetNodeId,
  targetHostId = 'codex',
  targetConversationId = CONV_A,
  promptPreview = 'Do work',
  nowMs = Date.now(),
}) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId,
    scopeKey,
    gitHost,
    accountId,
    repo,
    number,
    unit,
    slot,
    routeMode,
    targetNodeId,
    targetHostId,
    promptPreview,
    nowMs,
  });
  db.updateDispatchStatus(
    eventKey,
    'pending_pane',
    { detail: 'queued', targetConversationId },
    nowMs
  );
}

async function setupHarness(t, { repos = null, subscriptions = null, controlClient = null } = {}) {
  const dir = makeTmpDir(t, 'gtd-rte-harness-');
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  t.after(() => db.close());

  const center = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-rte-center-'));
  const peerA = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-rte-peera-'));
  const clusterState = db.initOrGetClusterState({
    clusterId: CLUSTER_ID,
    centerNodeId: center.nodeId,
  });
  pairNode(db, clusterState.clusterId, center, peerA, 'Peer-A');

  const configPath = path.join(dir, 'config.json');
  const cfg = createDefaultConfig();
  cfg.repos = repos ?? [
    {
      scopeKey: SCOPE_CONTROL,
      gitHost: 'github.com',
      accountId: 'acct-control',
      githubAccountId: 'acct-control',
      repo: 'acme/app',
      enabled: true,
    },
  ];
  cfg.subscriptions = subscriptions ?? [
    {
      id: 'sub:acme__app:worker',
      scopeKey: SCOPE_CONTROL,
      repo: 'acme/app',
      unit: 'Worker-A',
      role: 'worker',
      routeMode: 'per-role',
      conversationId: CONV_A,
      nodeId: peerA.nodeId,
      hostId: 'codex',
      playbookPath: 'factory/playbooks/worker.md',
      enabled: true,
    },
    {
      id: 'sub:acme__app:sensor',
      scopeKey: SCOPE_CONTROL,
      repo: 'acme/app',
      unit: 'Sensor',
      role: 'sensor',
      routeMode: 'ephemeral',
      nodeId: peerA.nodeId,
      hostId: 'codex',
      playbookPath: 'factory/playbooks/sensor.md',
      enabled: true,
    },
  ];
  if (controlClient) {
    cfg.controlClient = { ...cfg.controlClient, ...controlClient };
  }
  saveConfig(cfg, configPath);

  const server = await createControlServer({
    db,
    identity: center,
    clusterId: clusterState.clusterId,
    host: '127.0.0.1',
    port: 0,
    configPath,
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

  async function signedGet(node, reqPath) {
    return pinnedHttpsRequest({
      url: server.url,
      expectedPubKeyFp: server.pubKeyFp,
      method: 'GET',
      path: reqPath,
      envelope: signReq(node, 'GET', reqPath),
      timeoutMs: 3000,
    });
  }

  return { dir, db, configPath, center, peerA, server, clusterState, signedPost, signedGet };
}

test('GET /v1/state returns non-sensitive clusterId, client/UI pass it through, and scopeMappings never leak', async (t) => {
  const secretMapping = {
    clusterId: CLUSTER_ID,
    remoteScopeKey: SCOPE_CONTROL,
    localScopeKey: 'github.com|acct-local|acme/app',
  };
  const { center, peerA, server, signedGet } = await setupHarness(t, {
    controlClient: { scopeMappings: [secretMapping] },
  });

  // 1. Server GET /v1/state (bare and scoped) includes clusterId and omits scopeMappings
  for (const reqPath of ['/v1/state', `/v1/state?scopeKey=${encodeURIComponent(SCOPE_CONTROL)}`]) {
    const res = await signedGet(peerA, reqPath);
    assert.equal(res.status, 200);
    assert.equal(res.body.clusterId, CLUSTER_ID);
    assert.equal(JSON.stringify(res.body).includes('scopeMappings'), false);
    assert.equal(JSON.stringify(res.body).includes('acct-local'), false);
  }

  // 2. Client header helpers default and validate clusterId
  assert.equal(createInitialClientState(center.nodeId).clusterId, '');
  const header = validateStateHeaderPayload(
    {
      centerNodeId: center.nodeId,
      centerHostId: 'antigravity',
      controlEpoch: 1,
      clusterId: CLUSTER_ID,
      saltEpoch: 1,
      instanceBootId: 'boot-1',
    },
    { cleanCenterNodeId: center.nodeId, currentControlEpoch: 0 }
  );
  assert.equal(header.clusterId, CLUSTER_ID);

  // 3. Live control client commits clusterId & buildClientUiState projects it alongside local scopeMappings
  const client = createControlClient({
    identity: peerA,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: server.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: server.pubKeyFp },
    hostAdapter: getHostAdapter('codex'),
    requestTimeoutMs: 2000,
    heartbeatIntervalMs: 60_000,
  });
  t.after(() => client.stop());
  await client.start();
  assert.equal(client.getState().clusterId, CLUSTER_ID);

  const uiState = buildClientUiState({
    clientState: client.getState(),
    cfg: {
      controlClient: {
        discoveryMode: 'manual',
        manualUrl: server.url,
        expectedPubKeyFp: server.pubKeyFp,
        remoteDispatchEnabled: false,
        scopeMappings: [secretMapping],
      },
    },
    hostAdapter: getHostAdapter('codex'),
  });
  assert.equal(uiState.clusterId, CLUSTER_ID);
  assert.deepEqual(uiState.config.controlClient.scopeMappings, [secretMapping]);
  assert.equal(uiState.config.controlClient.remoteDispatchEnabled, false);
});

test('ui_control_pair_accept and ui_control_server_toggle preserve scopeMappings and remoteDispatchEnabled and forward clusterId', async (t) => {
  const { db, center, server } = await setupHarness(t);
  const clientDataDir = makeTmpDir(t, 'gtd-rte-client-');
  const mapping = {
    clusterId: CLUSTER_ID,
    remoteScopeKey: SCOPE_CONTROL,
    localScopeKey: 'github.com|acct-local|acme/app',
  };

  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = clientDataDir;
  closeSharedDb();
  t.after(() => {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const initCfg = createDefaultConfig();
  initCfg.controlClient = {
    discoveryMode: 'lan',
    manualUrl: '',
    expectedPubKeyFp: '',
    registryUrl: '',
    remoteDispatchEnabled: false,
    scopeMappings: [mapping],
  };
  saveConfig(initCfg);

  const hostAdapter = getHostAdapter('codex');
  const sidecarWatch = { health: (_d, _c, cur) => cur, check: async () => {}, begin: () => {}, close: () => {} };
  const stateRuntime = createStateRuntime({
    hostAdapter,
    sidecarWatch,
    slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
  });
  const handlers = new Map();
  registerControlActions(
    (name, meta, handler) => handlers.set(name, { meta, handler }),
    { hostAdapter, stateRuntime, detachThinClient: async () => {} }
  );
  const callAction = async (name, params) => {
    const entry = handlers.get(name);
    const parsed = z.object(entry.meta.inputSchema || {}).parse(params);
    const res = await entry.handler(parsed, {});
    return JSON.parse(res.content[0].text);
  };

  const voucher = createPairingVoucher(db.conn, {
    clusterId: CLUSTER_ID,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
    ttlMs: 60_000,
  });
  const pairingCode = encodePairingCode({
    url: server.url,
    voucherId: voucher.voucherId,
    pairingToken: voucher.pairingToken,
    pubKeyFp: center.pubKeyFp,
    displayName: 'Center',
  });

  const pairOut = await callAction('ui_control_pair_accept', {
    pairingCode,
    confirmMissingRepos: false,
  });
  assert.equal(pairOut.ok, true);
  assert.equal(pairOut.state.clusterId, CLUSTER_ID);

  const afterPairCfg = loadConfig();
  assert.equal(afterPairCfg.controlClient.remoteDispatchEnabled, false);
  assert.deepEqual(afterPairCfg.controlClient.scopeMappings, [mapping]);

  const toggleOut = await callAction('ui_control_server_toggle', {
    enabled: true,
    scope: 'local',
  });
  assert.equal(toggleOut.configSaved, true);
  const afterToggleCfg = loadConfig();
  assert.equal(afterToggleCfg.controlClient.manualUrl, '');
  assert.equal(afterToggleCfg.controlClient.expectedPubKeyFp, '');
  assert.equal(afterToggleCfg.controlClient.remoteDispatchEnabled, false);
  assert.deepEqual(afterToggleCfg.controlClient.scopeMappings, [mapping]);
});

test('POST /v1/dispatches/claim returns backward-compatible Phase 1 superset plus complete RemoteTaskEnvelope', async (t) => {
  const { db, configPath, center, peerA, signedPost } = await setupHarness(t);
  const nowBase = Date.now();

  upsertRepoItem(db, { number: 42, kind: 'pr', stage: 'stage:work', priority: 'P1', nowMs: nowBase });
  seedPendingDispatch(db, {
    eventKey: 'evt:env-42',
    subscriptionId: 'sub:acme__app:worker',
    number: 42,
    unit: 'Worker-A',
    slot: 'alpha',
    routeMode: 'per-role',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: CONV_A,
    promptPreview: 'Implement feature #42',
    nowMs: nowBase,
  });

  const claimRes = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_CONTROL,
    hostId: 'codex',
    routeModes: ['pool', 'per-role', 'ephemeral'],
  });
  assert.equal(claimRes.status, 200);
  const d = claimRes.body.dispatch;
  assert.ok(d);

  // Backward-compatible Phase 1 fields on dispatch
  for (const key of [
    'eventKey', 'deliveryId', 'subscriptionId', 'scopeKey', 'repo', 'number',
    'unit', 'slot', 'routeMode', 'modelRequested', 'targetNodeId', 'targetHostId',
    'claimedNodeId', 'claimedHostId', 'targetConversationId', 'retryCount', 'prompt', 'createdAt',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(d, key), true, `missing Phase 1 field ${key}`);
  }
  assert.equal(d.targetConversationId, CONV_A);
  assert.equal(d.retryCount, 0);

  // RemoteTaskEnvelope fields (either top-level or nested `envelope`)
  const env = d.envelope && typeof d.envelope === 'object' ? d.envelope : d;
  for (const key of ENVELOPE_REQUIRED_FIELDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(env, key), true, `missing envelope field ${key}`);
  }
  assert.equal(env.envelopeId, `env:${d.deliveryId}`);
  assert.equal(env.scopeKey, SCOPE_CONTROL);
  assert.equal(env.gitHost, 'github.com');
  assert.equal(env.repo, 'acme/app');
  assert.equal(env.number, 42);
  assert.equal(env.kind, 'pr');
  assert.equal(env.stage, 'stage:work');
  assert.equal(env.priority, 'P1');
  assert.equal(env.unit, 'Worker-A');
  assert.equal(env.slot, 'alpha');
  assert.equal(env.targetHostId, 'codex');
  assert.equal(env.playbookPath, 'factory/playbooks/worker.md');
  assert.equal(env.eventKey, 'evt:env-42');
  assert.equal(env.controlEpoch, db.getClusterState().controlEpoch);
  assert.equal(env.centerNodeId, center.nodeId);
  assert.equal(env.worktreeHint, 'work/issue-42-alpha');
  assert.equal(env.worktreeHint.startsWith('/'), false);

  // Direct formatSanitizedClaimedDispatch reuses RemoteTaskEnvelope builder
  const row = db.getDispatchByEventKey('evt:env-42');
  const direct = formatSanitizedClaimedDispatch(row, db.conn, configPath, {
    includeTargetConversationId: true,
    targetConversationId: CONV_A,
  });
  const directEnv = direct.envelope && typeof direct.envelope === 'object' ? direct.envelope : direct;
  assert.equal(directEnv.envelopeId, `env:${row.delivery_id}`);
  assert.equal(directEnv.kind, 'pr');
  assert.equal(directEnv.worktreeHint, 'work/issue-42-alpha');

  // Sensor role + deleted repo_items row safely falls back to issue / '' / ''
  seedPendingDispatch(db, {
    eventKey: 'evt:env-43-deleted',
    subscriptionId: 'sub:acme__app:sensor',
    number: 43,
    unit: 'Sensor',
    slot: 'default',
    routeMode: 'ephemeral',
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    targetConversationId: '',
    promptPreview: 'Write red tests',
    nowMs: nowBase + 100,
  });
  const claimSensor = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_CONTROL,
    hostId: 'codex',
    routeModes: ['ephemeral'],
  });
  const sEnv = claimSensor.body.dispatch.envelope ?? claimSensor.body.dispatch;
  assert.equal(sEnv.kind, 'issue');
  assert.equal(sEnv.stage, '');
  assert.equal(sEnv.priority, '');
  assert.equal(sEnv.playbookPath, 'factory/playbooks/sensor.md');
  assert.equal(sEnv.worktreeHint, 'sensor/issue-43');
});

test('remote claim strips credentials, PEM, private URLs, POSIX/Windows/UNC/file:// paths without harming playbookPath or GitHub HTTPS URLs', async (t) => {
  const { dir, db, peerA, signedPost } = await setupHarness(t);

  const ghTok = 'gh' + 'p_' + 'AbCdEf1234567890'.repeat(3);
  const patTok = 'github_' + 'pat_' + 'Z1y2X3w4'.repeat(8);
  const slackTok = 'xox' + 'b-' + '1234567890-' + 'abcdef123456';
  const pemBlock = [
    '-----BEGIN ' + 'PRIVATE KEY-----',
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw',
    '-----END ' + 'PRIVATE KEY-----',
  ].join('\n');
  const sensitiveTokens = [
    ghTok,
    patTok,
    slackTok,
    'supersecretval99',
    'privsecret88',
    'csrfval77',
    'credval66',
    'authval55',
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw',
    'private.example.invalid/files/secret.png',
    'files.example.invalid/secret-attachment.zip',
    dir,
    '/Users/alice/secret/repo',
    '/home/bob/work/proj',
    '/private/var/folders/xx/yy',
    '/var/tmp/secret-cache',
    '/tmp/secret-run',
    '/opt/tools/secret',
    '/Volumes/ExtDrive/code',
    'C:\\Users\\alice\\repo\\src',
    'D:/Projects/secret/app',
    '\\\\fileserver\\share\\repo',
    'file:///Users/alice/repo/notes.md',
  ];

  const dirtyPrompt = [
    '---',
    'gtd: task | to: Worker-A',
    'playbook: factory/playbooks/worker.md',
    '---',
    `Issue: https://github.com/acme/app/issues/42`,
    `Tokens: ${ghTok} ${patTok} ${slackTok}`,
    'api_' + 'key=supersecretval99 ' + 'private_' + 'key=privsecret88 ' + 'csrf' + '=csrfval77',
    'credential' + ':credval66 ' + 'auth_' + 'key=authval55',
    pemBlock,
    'download_url=https://private.example.invalid/files/secret.png',
    'https://files.example.invalid/secret-attachment.zip',
    `ControlDir: ${dir}/dispatch.db`,
    'Paths: /Users/alice/secret/repo /home/bob/work/proj /private/var/folders/xx/yy',
    '/var/tmp/secret-cache /tmp/secret-run /opt/tools/secret /Volumes/ExtDrive/code',
    'Win: C:\\Users\\alice\\repo\\src D:/Projects/secret/app',
    'UNC: \\\\fileserver\\share\\repo',
    'FileUri: file:///Users/alice/repo/notes.md',
  ].join('\n');

  seedPendingDispatch(db, {
    eventKey: 'evt:redact-42',
    number: 42,
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    promptPreview: dirtyPrompt,
  });

  const claimRes = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_CONTROL,
    hostId: 'codex',
    routeModes: ['per-role'],
  });
  assert.equal(claimRes.status, 200);
  const d = claimRes.body.dispatch;
  assert.ok(d);
  const env = d.envelope ?? d;
  const serialized = JSON.stringify(d);

  for (const needle of sensitiveTokens) {
    assert.equal(env.prompt.includes(needle), false, `prompt leaked sensitive value: ${needle}`);
    assert.equal(d.prompt.includes(needle), false, `dispatch.prompt leaked sensitive value: ${needle}`);
    assert.equal(serialized.includes(JSON.stringify(needle).slice(1, -1)), false, `payload leaked: ${needle}`);
  }
  assert.equal(env.prompt.includes('BEGIN PRIVATE KEY'), false);
  assert.equal(env.playbookPath, 'factory/playbooks/worker.md');
  assert.equal(env.prompt.includes('factory/playbooks/worker.md'), true);
  assert.equal(env.prompt.includes('https://github.com/acme/app/issues/42'), true);
});

test('remote claim rejects or strips malicious playbookPath traversal, encoded separators, control chars, U+00B7, and credentials', async (t) => {
  const { db, configPath, peerA, signedPost } = await setupHarness(t);
  const badPaths = [
    '../../etc/passwd',
    '/etc/shadow',
    'C:\\Windows\\System32\\cmd.exe',
    'C:/secrets/playbook.md',
    'factory\\playbooks\\worker.md',
    '%2e%2e%2fetc/passwd',
    'factory/%2fetc/passwd',
    'factory%5cplaybooks%5cworker.md',
    'factory/play\0book.md',
    'factory/play\nbook.md',
    `factory/play${MIDDLE_DOT}book.md`,
    `factory/${'gh' + 'p_' + '1234567890abcdef'}/worker.md`,
  ];

  const baseNow = Date.now();
  for (let i = 0; i < badPaths.length; i += 1) {
    const bad = badPaths[i];
    const cfg = loadConfig(configPath);
    cfg.subscriptions[0].playbookPath = bad;
    saveConfig(cfg, configPath);

    seedPendingDispatch(db, {
      eventKey: `evt:bad-pb-${i}`,
      number: 100 + i,
      targetNodeId: peerA.nodeId,
      targetHostId: 'codex',
      promptPreview: `Task ${i}`,
      nowMs: baseNow + i,
    });
    const res = await signedPost(peerA, '/v1/dispatches/claim', {
      scopeKey: SCOPE_CONTROL,
      hostId: 'codex',
      routeModes: ['per-role'],
    });
    if (res.status === 200 && res.body.dispatch) {
      const env = res.body.dispatch.envelope ?? res.body.dispatch;
      assert.equal(env.playbookPath, '', `malicious playbookPath was not sanitized: ${JSON.stringify(bad)}`);
    } else {
      assert.ok(res.status >= 400 || res.body.dispatch === null);
    }
  }
});

test('remote claim strips gh_account ONLY inside top frontmatter without altering body literal gh_account or leaking template {{ghAccount}}', async (t) => {
  const { db, peerA, signedPost } = await setupHarness(t);

  const prompt = [
    '---',
    'gtd: task | to: Worker-A',
    'gh_account: acct-control',
    'playbook: factory/playbooks/worker.md',
    '---',
    'Docs note: gh_account: literal-body-example',
    'Raw placeholder: {{ghAccount}}',
  ].join('\n');

  seedPendingDispatch(db, {
    eventKey: 'evt:fm-strip-1',
    number: 77,
    targetNodeId: peerA.nodeId,
    targetHostId: 'codex',
    promptPreview: prompt,
  });

  const claimRes = await signedPost(peerA, '/v1/dispatches/claim', {
    scopeKey: SCOPE_CONTROL,
    hostId: 'codex',
    routeModes: ['per-role'],
  });
  assert.equal(claimRes.status, 200);
  const env = claimRes.body.dispatch.envelope ?? claimRes.body.dispatch;
  const { frontmatter, body } = extractFrontmatterAndBody(env.prompt);

  assert.equal(/^gh_account:/m.test(frontmatter), false, 'top frontmatter must strip Control gh_account line');
  assert.equal(frontmatter.includes('acct-control'), false, 'top frontmatter must not leak Control account ID');
  assert.equal(body.includes('gh_account: literal-body-example'), true, 'body literal gh_account must remain untouched');
  assert.equal(body.includes('acct-control'), false, 'Control account ID must not leak into remote prompt');
});

test('Phase 2A extracted modules exist within 800-line ceiling and hotspot files stay under ratchet limits', () => {
  for (const relPath of [
    'src/shared/cluster/remote-task-envelope.mjs',
    'src/shared/cluster/scope-mapping.mjs',
    'src/control/claim-routes.mjs',
    'src/cli/control-scope-map.mjs',
    'src/client/control-client-headers.mjs',
  ]) {
    assert.equal(fs.existsSync(path.join(WORKTREE_ROOT, relPath)), true, `missing expected module ${relPath}`);
    assert.ok(countLines(relPath) <= 800, `${relPath} exceeds 800-line ceiling`);
  }
  assert.ok(countLines('src/control/server.mjs') < 790, 'src/control/server.mjs should shrink after extracting claim-routes.mjs');
  assert.ok(countLines('src/client/control-client-state.mjs') <= 798, 'src/client/control-client-state.mjs must not grow past 798 lines');
  assert.ok(countLines('src/cli/control.mjs') < 800, 'src/cli/control.mjs must stay under 800 lines');
});
