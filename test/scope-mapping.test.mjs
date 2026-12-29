import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRemoteDispatchWorker } from '../src/client/remote-dispatch-worker.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { registerPaneActions } from '../src/server/actions/pane.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import {
  detachActiveThinClient,
  getActiveThinClient,
  resolveThinClientState,
} from '../src/server/thin-client-runtime.mjs';
import {
  createDefaultControlClientConfig,
  normalizeControlClientConfig,
} from '../src/shared/cluster/discovery-config.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { createPairingVoucher, redeemPairingVoucher, signPairingProof } from '../src/shared/cluster/pairing.mjs';
import { createDefaultConfig, loadConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { deepseekHarnessAdapter } from '../src/shared/hosts/index.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const BIN_PATH = path.join(WORKTREE_ROOT, 'bin', 'dispatch.mjs');
const CLUSTER_ID = 'cluster-2a-map';
const REMOTE_APP = 'github.com|acct-control|acme/app';
const LOCAL_APP = 'github.com|acct-local|acme/app';
const LOCAL_APP_WORK = 'github.com|acct-work|acme/app';
const REMOTE_UNMAPPED = 'github.com|acct-control|acme/unmapped';
const REMOTE_MAPPED = 'github.com|acct-control|acme/mapped';
const LOCAL_MAPPED = 'github.com|default|acme/mapped';
const CONV_A = 'aaaaaaaa-1111-4222-8333-444444444444';
const CONV_B = 'bbbbbbbb-1111-4222-8333-444444444444';

function makeTmpDir(t, prefix = 'gtd-sm-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeCliAdapter(id, calls) {
  return {
    id,
    name: `Mock-${id}`,
    capabilities: {
      dispatchTransport: 'cli-session',
      uiSurface: 'mcp-app',
      sidecarControl: 'none',
      livenessProbe: 'none',
    },
    getRuntimeStatus: () => ({ available: true }),
    sendMessage: async (args) => {
      calls.push({ kind: 'sendMessage', ...args });
      return { status: 'sent', detail: 'ok' };
    },
    createSession: async (args) => {
      calls.push({ kind: 'createSession', ...args });
      return { status: 'sent', sessionId: CONV_B, detail: 'ok' };
    },
  };
}

function extractFrontmatterAndBody(promptText) {
  const text = String(promptText || '');
  const m = text.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/);
  if (!m) return { frontmatter: '', body: text };
  return { frontmatter: m[1], body: m[2] || '' };
}

function makeMockWorkerClient({ clusterId = CLUSTER_ID, nodeId = 'node:peera00000000001', queueByScope = new Map(), acks = [], claims = [] } = {}) {
  const listeners = new Set();
  const state = {
    connectionState: 'online',
    clusterId,
    localNodeId: nodeId,
    centerNodeId: 'node:center0000000001',
    configuredScopeKeys: [...queueByScope.keys()],
    directory: { configuredScopeKeys: [...queueByScope.keys()], repos: [] },
  };
  return {
    getState: () => state,
    subscribeEvents: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit: (evt) => {
      for (const fn of [...listeners]) fn(evt);
    },
    claimPendingDispatch: async (params) => {
      claims.push(params);
      const q = queueByScope.get(params.scopeKey);
      const next = q && q.length > 0 ? q.shift() : null;
      return { ok: true, proto: 1, dispatch: next, dispatches: next ? [next] : [] };
    },
    ackPendingDispatch: async (payload) => {
      acks.push(payload);
      return { ok: true, proto: 1, status: payload.status || 'sent', eventKey: payload.eventKey };
    },
  };
}

async function waitFor(predicate, timeoutMs = 1500, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for predicate`);
}

function runCli(args, dataDir) {
  const cleanEnv = { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dataDir };
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });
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

test('discovery-config validates scopeMappings structure, duplicate keys, cross-repo rejection, undefined vs [], and keeps loadConfig resilient', (t) => {
  const dir = makeTmpDir(t, 'gtd-sm-cfg-');
  const cfgPath = path.join(dir, 'config.json');

  assert.deepEqual(createDefaultControlClientConfig().scopeMappings, []);

  const mapping = {
    clusterId: CLUSTER_ID,
    remoteScopeKey: REMOTE_APP,
    localScopeKey: LOCAL_APP,
  };
  const norm = normalizeControlClientConfig({ scopeMappings: [mapping] });
  assert.deepEqual(norm.scopeMappings, [mapping]);

  // undefined inherits fallback; [] explicitly clears
  const inherited = normalizeControlClientConfig({}, { ...createDefaultControlClientConfig(), scopeMappings: [mapping] });
  assert.deepEqual(inherited.scopeMappings, [mapping]);
  const cleared = normalizeControlClientConfig(
    { scopeMappings: [] },
    { ...createDefaultControlClientConfig(), scopeMappings: [mapping] }
  );
  assert.deepEqual(cleared.scopeMappings, []);

  // Reject duplicate (clusterId, remoteScopeKey)
  assert.throws(
    () =>
      normalizeControlClientConfig({
        scopeMappings: [
          mapping,
          { clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_APP, localScopeKey: LOCAL_APP_WORK },
        ],
      }),
    /duplicate|conflict/i
  );

  // Reject cross gitHost + repoSlug mapping
  assert.throws(
    () =>
      normalizeControlClientConfig({
        scopeMappings: [
          { clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_APP, localScopeKey: 'github.com|acct-local|acme/other' },
        ],
      }),
    /mismatch|cross|same|repo/i
  );
  assert.throws(
    () =>
      normalizeControlClientConfig({
        scopeMappings: [
          { clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_APP, localScopeKey: 'git.example.com|acct-local|acme/app' },
        ],
      }),
    /mismatch|cross|same|host/i
  );

  // Deleting the referenced repo from cfg.repos must NOT crash loadConfig()
  const cfg = createDefaultConfig();
  cfg.repos = [];
  cfg.controlClient = { ...cfg.controlClient, scopeMappings: [mapping] };
  saveConfig(cfg, cfgPath);
  const reloaded = loadConfig(cfgPath);
  assert.deepEqual(reloaded.controlClient.scopeMappings, [mapping]);
});

test('remote-dispatch-worker maps explicit & unique fallback scopes, backfills gh_account (omits default), supports live getters, and fails closed without hostAdapter calls or backoff', async (t) => {
  const realAppDir = makeTmpDir(t, 'gtd-sm-real-app-');
  const realMappedDir = makeTmpDir(t, 'gtd-sm-real-mapped-');
  const symlinkAppDir = path.join(makeTmpDir(t, 'gtd-sm-link-'), 'app-link');
  fs.symlinkSync(realAppDir, symlinkAppDir, 'dir');

  let currentMappings = [];
  let currentRepos = [];
  const calls = [];
  const acks = [];
  const claims = [];

  const samplePrompt = [
    '---',
    'gtd: task | to: Worker-A',
    'gh_account: acct-control',
    'playbook: factory/playbooks/worker.md',
    '---',
    'Body literal: gh_account: keep-me-literal',
  ].join('\n');

  const unmappedDispatch = {
    eventKey: 'evt:unmapped-1',
    deliveryId: 'del-unmapped-1',
    scopeKey: REMOTE_UNMAPPED,
    gitHost: 'github.com',
    repo: 'acme/unmapped',
    number: 1,
    unit: 'Worker-A',
    slot: 'default',
    routeMode: 'per-role',
    targetConversationId: CONV_A,
    modelRequested: 'inherit',
    prompt: samplePrompt,
  };
  const mappedDispatch = {
    eventKey: 'evt:mapped-1',
    deliveryId: 'del-mapped-1',
    scopeKey: REMOTE_MAPPED,
    gitHost: 'github.com',
    repo: 'acme/mapped',
    number: 2,
    unit: 'Worker-A',
    slot: 'default',
    routeMode: 'per-role',
    targetConversationId: CONV_B,
    modelRequested: 'inherit',
    prompt: samplePrompt,
  };

  // Unique local fallback repo (default account) for REMOTE_MAPPED
  currentRepos = [
    { scopeKey: LOCAL_MAPPED, gitHost: 'github.com', accountId: 'default', githubAccountId: '', repo: 'acme/mapped', localPath: realMappedDir, enabled: true },
  ];

  const queueByScope = new Map([
    [REMOTE_UNMAPPED, [unmappedDispatch]],
    [REMOTE_MAPPED, [mappedDispatch]],
  ]);
  const client = makeMockWorkerClient({ queueByScope, acks, claims });
  const worker = createRemoteDispatchWorker({
    client,
    hostAdapter: makeFakeCliAdapter('codex', calls),
    identity: { nodeId: 'node:peera00000000001' },
    getScopeMappings: () => currentMappings,
    getLocalRepos: () => currentRepos,
    backoffStepsMs: [60_000],
    fallbackScanIntervalMs: 0,
  });
  t.after(() => worker.stop());
  worker.start();

  // UNCONFIGURED_LOCAL_SCOPE must NOT trigger 60s armFailureBackoff, so REMOTE_MAPPED runs right away!
  await waitFor(() => acks.length >= 2, 1200);
  const unmappedAck = acks.find((a) => a.eventKey === 'evt:unmapped-1');
  assert.ok(unmappedAck);
  assert.equal(unmappedAck.status, 'failed');
  assert.equal(unmappedAck.success, false);
  assert.equal(unmappedAck.conversationId, CONV_A, 'must echo non-empty targetConvId to avoid 409 ACK_REJECTED');
  assert.equal(String(unmappedAck.detail || '').startsWith('UNCONFIGURED_LOCAL_SCOPE'), true);
  assert.equal(unmappedAck.detail.includes(realAppDir), false);

  const mappedAck = acks.find((a) => a.eventKey === 'evt:mapped-1');
  assert.ok(mappedAck);
  assert.equal(mappedAck.status, 'sent');
  assert.equal(calls.length, 1, 'hostAdapter must only be called for valid mapped task');
  const mappedFm = extractFrontmatterAndBody(calls[0].prompt);
  assert.equal(/^gh_account:/m.test(mappedFm.frontmatter), false, 'default account must omit gh_account line');
  assert.equal(mappedFm.frontmatter.includes('default'), false);
  assert.equal(mappedFm.body.includes('gh_account: keep-me-literal'), true);

  // Ambiguous local accounts pointing to same physical directory (symlink + real path) -> AMBIGUOUS_LOCAL_SCOPE
  currentRepos = [
    { scopeKey: LOCAL_APP, gitHost: 'github.com', accountId: 'acct-local', githubAccountId: 'acct-local', repo: 'acme/app', localPath: symlinkAppDir, enabled: true },
    { scopeKey: LOCAL_APP_WORK, gitHost: 'github.com', accountId: 'acct-work', githubAccountId: 'acct-work', repo: 'acme/app', localPath: realAppDir, enabled: true },
  ];
  queueByScope.set(REMOTE_APP, [
    {
      eventKey: 'evt:ambig-1',
      deliveryId: 'del-ambig-1',
      scopeKey: REMOTE_APP,
      gitHost: 'github.com',
      repo: 'acme/app',
      number: 3,
      unit: 'Worker-A',
      slot: 'default',
      routeMode: 'pool',
      targetConversationId: CONV_A,
      modelRequested: 'inherit',
      prompt: samplePrompt,
    },
  ]);
  client.emit({ type: 'dispatch_queued', data: { scopeKey: REMOTE_APP, targetNodeId: 'node:peera00000000001', targetHostId: 'codex', routeMode: 'pool' } });
  await waitFor(() => acks.some((a) => a.eventKey === 'evt:ambig-1'), 1200);
  const ambigAck = acks.find((a) => a.eventKey === 'evt:ambig-1');
  assert.equal(ambigAck.status, 'failed');
  assert.equal(ambigAck.success, false);
  assert.equal(ambigAck.conversationId, CONV_A);
  assert.equal(String(ambigAck.detail || '').startsWith('AMBIGUOUS_LOCAL_SCOPE'), true);
  assert.equal(calls.length, 1, 'hostAdapter must NOT run on AMBIGUOUS_LOCAL_SCOPE');

  // Live getter update: adding explicit mapping (without restarting worker!) resolves symlinked localPath & backfills explicit gh_account
  currentMappings = [{ clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_APP, localScopeKey: LOCAL_APP }];
  queueByScope.set(REMOTE_APP, [
    {
      eventKey: 'evt:explicit-1',
      deliveryId: 'del-explicit-1',
      scopeKey: REMOTE_APP,
      gitHost: 'github.com',
      repo: 'acme/app',
      number: 4,
      unit: 'Worker-A',
      slot: 'default',
      routeMode: 'per-role',
      targetConversationId: CONV_A,
      modelRequested: 'inherit',
      prompt: samplePrompt,
    },
  ]);
  client.emit({ type: 'dispatch_queued', data: { scopeKey: REMOTE_APP, targetNodeId: 'node:peera00000000001', targetHostId: 'codex', routeMode: 'per-role' } });
  await waitFor(() => acks.some((a) => a.eventKey === 'evt:explicit-1'), 1200);
  assert.equal(acks.find((a) => a.eventKey === 'evt:explicit-1').status, 'sent');
  assert.equal(calls.length, 2);
  const expFm = extractFrontmatterAndBody(calls[1].prompt);
  assert.equal(expFm.frontmatter.includes('gh_account: acct-local'), true);
  assert.equal(expFm.frontmatter.includes('acct-control'), false);
  assert.equal(expFm.body.includes('gh_account: keep-me-literal'), true);
  assert.ok(claims.some((c) => c.scopeKey === REMOTE_APP), 'claim must always send remote scopeKey');
});

test('ui_claim_pending_dispatch performs reverse lookup for remoteScopeKey !== localScopeKey and auto-acks failed on mapping error without leaking prompt', async (t) => {
  const dataDir = makeTmpDir(t, 'gtd-sm-pane-');
  const realAppDir = makeTmpDir(t, 'gtd-sm-pane-repo-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  closeSharedDb();
  t.after(() => {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const cfg = createDefaultConfig();
  cfg.repos = [
    { scopeKey: LOCAL_APP, gitHost: 'github.com', accountId: 'acct-local', githubAccountId: 'acct-local', repo: 'acme/app', localPath: realAppDir, enabled: true },
  ];
  cfg.controlClient = {
    discoveryMode: 'manual',
    manualUrl: 'https://127.0.0.1:9443',
    expectedPubKeyFp: 'a'.repeat(64),
    registryUrl: '',
    remoteDispatchEnabled: true,
    scopeMappings: [{ clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_APP, localScopeKey: LOCAL_APP }],
  };
  saveConfig(cfg);

  const claimCalls = [];
  const ackCalls = [];
  let nextDispatch = {
    eventKey: 'evt:pane-ok',
    deliveryId: 'del-pane-ok',
    scopeKey: REMOTE_APP,
    gitHost: 'github.com',
    repo: 'acme/app',
    number: 55,
    unit: 'Control',
    slot: 'default',
    routeMode: 'active-pane',
    prompt: '---\ngtd: task | to: Control\ngh_account: acct-control\n---\nSECRET_PROMPT_BODY gh_account: body-literal',
  };
  const mockClient = {
    getState: () => ({ connectionState: 'online', clusterId: CLUSTER_ID, centerNodeId: 'node:center0000000001', localNodeId: 'node:peera00000000001' }),
    claimPendingDispatch: async (params) => {
      claimCalls.push(params);
      const d = nextDispatch;
      nextDispatch = null;
      return { ok: true, proto: 1, dispatch: d, dispatches: d ? [d] : [] };
    },
    ackPendingDispatch: async (payload) => {
      ackCalls.push(payload);
      return { ok: true, status: payload.status };
    },
  };

  const rt = createStateRuntime({
    hostAdapter: deepseekHarnessAdapter,
    sidecarWatch: { health: () => ({ running: false }) },
    slackOAuthManager: { getStatus: () => ({ active: false }) },
  });
  const stateRuntime = {
    ...rt,
    resolveCallConversationIdentity: () => ({ convId: CONV_A, source: 'test' }),
    detectWorkspaceContext: async () => ({ repo: 'acme/app', localPath: realAppDir }),
  };

  const handlers = new Map();
  registerPaneActions((name, _meta, fn) => handlers.set(name, fn), {
    hostAdapter: deepseekHarnessAdapter,
    stateRuntime,
    getControlClient: () => mockClient,
  });

  // 1. Reverse lookup pulls REMOTE_APP from LOCAL_APP and rewrites frontmatter gh_account to acct-local
  const okRes = JSON.parse((await handlers.get('ui_claim_pending_dispatch')({ scopeKey: LOCAL_APP, repo: 'acme/app' }, {})).content[0].text);
  assert.equal(okRes.ok, true);
  assert.ok(claimCalls.some((c) => c.scopeKey === REMOTE_APP), 'must reverse-lookup remoteScopeKey before claimPendingDispatch');
  assert.equal(okRes.dispatches.length, 1);
  const okFm = extractFrontmatterAndBody(okRes.dispatches[0].prompt);
  assert.equal(okFm.frontmatter.includes('gh_account: acct-local'), true);
  assert.equal(okFm.frontmatter.includes('acct-control'), false);
  assert.equal(okFm.body.includes('gh_account: body-literal'), true);

  // 2. When local repo directory is missing (UNCONFIGURED_LOCAL_SCOPE), auto-acks failed and never leaks prompt
  cfg.repos = [
    { scopeKey: LOCAL_APP, gitHost: 'github.com', accountId: 'acct-local', githubAccountId: 'acct-local', repo: 'acme/app', localPath: path.join(dataDir, 'deleted-repo-dir'), enabled: true },
  ];
  saveConfig(cfg);
  nextDispatch = {
    eventKey: 'evt:pane-fail',
    deliveryId: 'del-pane-fail',
    scopeKey: REMOTE_APP,
    gitHost: 'github.com',
    repo: 'acme/app',
    number: 56,
    unit: 'Control',
    slot: 'default',
    routeMode: 'active-pane',
    prompt: '---\ngtd: task | to: Control\n---\nTOP_SECRET_MUST_NOT_LEAK',
  };
  const failRes = JSON.parse((await handlers.get('ui_claim_pending_dispatch')({ scopeKey: LOCAL_APP, repo: 'acme/app' }, {})).content[0].text);
  assert.equal(JSON.stringify(failRes).includes('TOP_SECRET_MUST_NOT_LEAK'), false, 'raw prompt must never leak on mapping error');
  assert.equal(failRes.dispatches.length, 0);
  assert.equal(ackCalls.length, 1);
  assert.equal(ackCalls[0].eventKey, 'evt:pane-fail');
  assert.equal(ackCalls[0].status, 'failed');
  assert.equal(ackCalls[0].success, false);
  assert.equal(ackCalls[0].conversationId, CONV_A);
  assert.equal(String(ackCalls[0].detail || '').startsWith('UNCONFIGURED_LOCAL_SCOPE'), true);
});

test('CLI control scope-map list|set|remove|check manages mappings cleanly and tolerates removed repos', (t) => {
  const dataDir = makeTmpDir(t, 'gtd-sm-cli-');
  const realAppDir = makeTmpDir(t, 'gtd-sm-cli-repo-');
  const cfg = createDefaultConfig();
  cfg.repos = [
    { scopeKey: LOCAL_APP, gitHost: 'github.com', accountId: 'acct-local', githubAccountId: 'acct-local', repo: 'acme/app', localPath: realAppDir, enabled: true },
  ];
  saveConfig(cfg, path.join(dataDir, 'config.json'));

  const listEmpty = runCli(['control', 'scope-map', 'list', '--data-dir', dataDir], dataDir);
  assert.equal(listEmpty.status, 0, listEmpty.stderr || listEmpty.stdout);

  const setOk = runCli(
    [
      'control', 'scope-map', 'set',
      '--data-dir', dataDir,
      '--cluster-id', CLUSTER_ID,
      '--remote-scope-key', REMOTE_APP,
      '--local-scope-key', LOCAL_APP,
    ],
    dataDir
  );
  assert.equal(setOk.status, 0, setOk.stderr || setOk.stdout);
  assert.deepEqual(loadConfig(path.join(dataDir, 'config.json')).controlClient.scopeMappings, [
    { clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_APP, localScopeKey: LOCAL_APP },
  ]);

  // Cross-repo mapping must fail closed
  const setBad = runCli(
    [
      'control', 'scope-map', 'set',
      '--data-dir', dataDir,
      '--cluster-id', CLUSTER_ID,
      '--remote-scope-key', REMOTE_APP,
      '--local-scope-key', 'github.com|acct-local|acme/other',
    ],
    dataDir
  );
  assert.notEqual(setBad.status, 0);

  const checkOk = runCli(['control', 'scope-map', 'check', '--data-dir', dataDir], dataDir);
  assert.equal(checkOk.status, 0, checkOk.stderr || checkOk.stdout);

  // Removing local repo keeps loadConfig() intact while check reports UNCONFIGURED_LOCAL_SCOPE
  const mutated = loadConfig(path.join(dataDir, 'config.json'));
  mutated.repos = [];
  saveConfig(mutated, path.join(dataDir, 'config.json'));
  assert.equal(loadConfig(path.join(dataDir, 'config.json')).controlClient.scopeMappings.length, 1);
  const checkMissing = runCli(['control', 'scope-map', 'check', '--data-dir', dataDir], dataDir);
  assert.equal(`${checkMissing.stdout}\n${checkMissing.stderr}`.includes('UNCONFIGURED_LOCAL_SCOPE'), true);

  const removeOk = runCli(
    [
      'control', 'scope-map', 'remove',
      '--data-dir', dataDir,
      '--cluster-id', CLUSTER_ID,
      '--remote-scope-key', REMOTE_APP,
    ],
    dataDir
  );
  assert.equal(removeOk.status, 0, removeOk.stderr || removeOk.stdout);
  assert.deepEqual(loadConfig(path.join(dataDir, 'config.json')).controlClient.scopeMappings, []);
});

test('thin-client-runtime does not restart client/worker when only scopeMappings changes', async (t) => {
  const serverDir = makeTmpDir(t, 'gtd-sm-rt-srv-');
  const clientDir = makeTmpDir(t, 'gtd-sm-rt-cli-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = clientDir;
  t.after(async () => {
    await detachActiveThinClient();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const db = new DispatchDb(path.join(serverDir, 'dispatch.db'));
  t.after(() => db.close());
  const center = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-sm-rt-center-'));
  const peerA = loadOrCreateNodeIdentity(clientDir);
  const cs = db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: center.nodeId });
  pairNode(db, cs.clusterId, center, peerA, 'Peer-A');
  const configPath = path.join(serverDir, 'config.json');
  const srvCfg = createDefaultConfig();
  srvCfg.repos = [{ scopeKey: REMOTE_APP, repo: 'acme/app', enabled: true }];
  saveConfig(srvCfg, configPath);

  const srv = await createControlServer({ db, identity: center, clusterId: CLUSTER_ID, host: '127.0.0.1', port: 0, configPath });
  t.after(() => srv.close());

  const adapter = makeFakeCliAdapter('codex', []);
  const cfg1 = createDefaultConfig();
  cfg1.controlClient = {
    discoveryMode: 'manual',
    manualUrl: srv.url,
    expectedPubKeyFp: srv.pubKeyFp,
    registryUrl: '',
    remoteDispatchEnabled: true,
    scopeMappings: [],
  };
  await resolveThinClientState(cfg1, { scopeKey: REMOTE_APP, hostAdapter: adapter });
  const firstClient = getActiveThinClient();
  assert.ok(firstClient);

  const cfg2 = {
    ...cfg1,
    controlClient: {
      ...cfg1.controlClient,
      scopeMappings: [{ clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_APP, localScopeKey: LOCAL_APP }],
    },
  };
  await resolveThinClientState(cfg2, { scopeKey: REMOTE_APP, hostAdapter: adapter });
  const secondClient = getActiveThinClient();
  assert.equal(secondClient, firstClient, 'editing scopeMappings must not restart active Thin Client');
});
