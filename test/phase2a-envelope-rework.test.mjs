import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRemoteDispatchWorker } from '../src/client/remote-dispatch-worker.mjs';
import { registerControlClaimRoutes } from '../src/control/claim-routes.mjs';
import { buildClientUiState } from '../src/server/client-state.mjs';
import {
  buildRemoteTaskEnvelope,
  collectEnvelopePathPrefixes,
  sanitizePlaybookPath,
  sanitizeRemoteDispatchText,
  stripTopFrontmatterGhAccount,
  validateRemoteTaskEnvelope,
} from '../src/shared/cluster/remote-task-envelope.mjs';
import {
  findRemoteScopeKeysForLocalScope,
  rewritePromptForLocalScope,
} from '../src/shared/cluster/scope-mapping.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { antigravityAdapter, getHostAdapter } from '../src/shared/hosts/index.mjs';

const CLUSTER_ID = 'cluster-rework-2a';
const MIDDLE_DOT = '\u00b7';
const CONV_A = 'aaaaaaaa-1111-4222-8333-444444444444';
const CONV_NEW = 'bbbbbbbb-1111-4222-8333-444444444444';

function makeTmpDir(t, prefix = 'gtd-2a-rw-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(predicate, timeoutMs = 1500, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for predicate`);
}

function makeMockWorkerClient({ clusterId = CLUSTER_ID, nodeId = 'node:peer000000000001', queueByScope = new Map(), acks = [] } = {}) {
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
    claimPendingDispatch: async (params) => {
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

function makeValidEnvelope(overrides = {}) {
  return {
    envelopeId: 'env:deliv-1',
    scopeKey: 'github.com|acct-control|acme/app',
    gitHost: 'github.com',
    repo: 'acme/app',
    number: 42,
    kind: 'issue',
    stage: 'stage:work',
    priority: 'P2',
    unit: 'Worker-A',
    slot: 'default',
    targetHostId: 'codex',
    playbookPath: 'factory/playbooks/worker.md',
    eventKey: 'evt:42',
    controlEpoch: 1,
    centerNodeId: 'node:center0000000001',
    prompt: 'Implement issue #42 safely',
    worktreeHint: 'work/issue-42',
    ...overrides,
  };
}

test('Defect 1: remote-dispatch-worker forwards realpathSync localPath as repoPath to hostAdapter.createSession and sendMessage', async (t) => {
  const baseDir = makeTmpDir(t, 'gtd-rw-repopath-');
  const realExplicit = path.join(baseDir, 'real-explicit');
  const linkExplicit = path.join(baseDir, 'link-explicit');
  const realFallback = path.join(baseDir, 'real-fallback');
  const linkFallback = path.join(baseDir, 'link-fallback');
  fs.mkdirSync(realExplicit, { recursive: true });
  fs.mkdirSync(realFallback, { recursive: true });
  fs.symlinkSync(realExplicit, linkExplicit);
  fs.symlinkSync(realFallback, linkFallback);
  const canonicalExplicit = fs.realpathSync(linkExplicit);
  const canonicalFallback = fs.realpathSync(linkFallback);

  const remoteExp = 'github.com|acct-control|acme/explicit';
  const localExp = 'github.com|acct-work|acme/explicit';
  const remoteFb = 'github.com|acct-control|acme/fallback';
  const localFb = 'github.com|default|acme/fallback';

  const queueByScope = new Map([
    [
      remoteExp,
      [
        {
          eventKey: 'evt:eph-explicit',
          deliveryId: 'deliv-1',
          scopeKey: remoteExp,
          gitHost: 'github.com',
          repo: 'acme/explicit',
          number: 11,
          unit: 'Sensor',
          slot: 'default',
          routeMode: 'ephemeral',
          modelRequested: 'inherit',
          prompt: '---\ngtd: task\n---\nExplicit symlink ephemeral',
        },
        {
          eventKey: 'evt:pr-explicit',
          deliveryId: 'deliv-2',
          scopeKey: remoteExp,
          gitHost: 'github.com',
          repo: 'acme/explicit',
          number: 12,
          unit: 'Worker-A',
          slot: 'default',
          routeMode: 'per-role',
          targetConversationId: CONV_A,
          modelRequested: 'inherit',
          prompt: '---\ngtd: task\n---\nExplicit symlink per-role',
        },
      ],
    ],
    [
      remoteFb,
      [
        {
          eventKey: 'evt:eph-fallback',
          deliveryId: 'deliv-3',
          scopeKey: remoteFb,
          gitHost: 'github.com',
          repo: 'acme/fallback',
          number: 13,
          unit: 'Sensor',
          slot: 'default',
          routeMode: 'ephemeral',
          modelRequested: 'inherit',
          prompt: '---\ngtd: task\n---\nFallback symlink ephemeral',
        },
      ],
    ],
  ]);

  const calls = [];
  const acks = [];
  const fakeAdapter = {
    id: 'codex',
    name: 'Mock-Codex',
    capabilities: { dispatchTransport: 'cli-session', uiSurface: 'mcp-app', sidecarControl: 'none', livenessProbe: 'none' },
    getRuntimeStatus: () => ({ available: true }),
    createSession: async (args) => {
      calls.push({ op: 'createSession', ...args });
      return { status: 'sent', sessionId: CONV_NEW, detail: 'ok' };
    },
    sendMessage: async (args) => {
      calls.push({ op: 'sendMessage', ...args });
      return { status: 'sent', detail: 'ok' };
    },
  };

  const client = makeMockWorkerClient({ queueByScope, acks });
  const worker = createRemoteDispatchWorker({
    client,
    hostAdapter: fakeAdapter,
    getScopeMappings: () => [{ clusterId: CLUSTER_ID, remoteScopeKey: remoteExp, localScopeKey: localExp }],
    getLocalRepos: () => [
      { scopeKey: localExp, gitHost: 'github.com', accountId: 'acct-work', githubAccountId: 'acct-work', repo: 'acme/explicit', localPath: linkExplicit, enabled: true },
      { scopeKey: localFb, gitHost: 'github.com', accountId: 'default', githubAccountId: 'default', repo: 'acme/fallback', localPath: linkFallback, enabled: true },
    ],
    fallbackScanIntervalMs: 0,
  });
  t.after(() => worker.stop());

  assert.equal(worker.start(), true);
  await waitFor(() => acks.length >= 3);

  assert.equal(calls.length, 3);
  assert.equal(calls[0].op, 'createSession');
  assert.equal(calls[0].repoPath, canonicalExplicit);
  assert.equal(calls[1].op, 'sendMessage');
  assert.equal(calls[1].repoPath, canonicalExplicit);
  assert.equal(calls[2].op, 'createSession');
  assert.equal(calls[2].repoPath, canonicalFallback);

  // Verify antigravityAdapter consumes forwarded repoPath as child process cwd
  const execCalls = [];
  const agyRes = await antigravityAdapter.createSession({
    prompt: calls[0].prompt,
    repoPath: calls[0].repoPath,
    env: { ...process.env, GTD_ANTIGRAVITY_BIN: 'antigravity-test' },
    execFn: async (bin, args, opts) => {
      execCalls.push({ bin, args, opts });
      return { stdout: JSON.stringify({ conversationId: CONV_NEW }), stderr: '', exitCode: 0 };
    },
  });
  assert.equal(agyRes.sessionId, CONV_NEW);
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].opts.cwd, canonicalExplicit);
});

test('Defect 2: findRemoteScopeKeysForLocalScope ignores explicit mappings when clusterId is empty or mismatched', () => {
  const scopeMappings = [
    {
      clusterId: 'cluster-OTHER',
      remoteScopeKey: 'github.com|other-ctrl|acme/app',
      localScopeKey: 'github.com|acct-local|acme/app',
    },
  ];
  const emptyClusterRes = findRemoteScopeKeysForLocalScope({
    clusterId: '',
    localScopeKey: 'github.com|acct-local|acme/app',
    scopeMappings,
    remoteRepos: [],
  });
  assert.deepEqual(emptyClusterRes, ['github.com|acct-local|acme/app']);
  assert.equal(emptyClusterRes.includes('github.com|other-ctrl|acme/app'), false);

  const wrongClusterRes = findRemoteScopeKeysForLocalScope({
    clusterId: 'cluster-MINE',
    localScopeKey: 'github.com|acct-local|acme/app',
    scopeMappings,
    remoteRepos: [],
  });
  assert.deepEqual(wrongClusterRes, ['github.com|acct-local|acme/app']);

  const matchedClusterRes = findRemoteScopeKeysForLocalScope({
    clusterId: 'cluster-OTHER',
    localScopeKey: 'github.com|acct-local|acme/app',
    scopeMappings,
    remoteRepos: [],
  });
  assert.deepEqual(matchedClusterRes, ['github.com|other-ctrl|acme/app']);
});

test('Defect 3: validateRemoteTaskEnvelope enforces required non-empty fields and sanitization redlines, and claim-routes fails closed', async (t) => {
  // Valid sanitized envelope passes (including [REDACTED_*], body literal gh_account, and GitHub HTTPS URL)
  const cleanEnv = makeValidEnvelope({
    prompt: [
      '---',
      'gtd: task | to: Worker-A',
      'playbook: factory/playbooks/worker.md',
      '---',
      'See https://github.com/acme/app/issues/42',
      'api_key=[REDACTED_TOKEN] token=[REDACTED_TOKEN]',
      'Path: [REDACTED_PATH]',
      'gh_account: body-literal-keep',
    ].join('\n'),
  });
  assert.deepEqual(validateRemoteTaskEnvelope(cleanEnv), { ok: true });

  // Missing / empty critical fields fail
  for (const [label, bad] of [
    ['empty envelopeId', makeValidEnvelope({ envelopeId: '' })],
    ['bad envelopeId prefix', makeValidEnvelope({ envelopeId: 'deliv-1' })],
    ['bad scopeKey', makeValidEnvelope({ scopeKey: 'bad' })],
    ['empty gitHost', makeValidEnvelope({ gitHost: '' })],
    ['empty repo', makeValidEnvelope({ repo: '' })],
    ['negative number', makeValidEnvelope({ number: -1 })],
    ['bad kind', makeValidEnvelope({ kind: 'epic' })],
    ['empty eventKey', makeValidEnvelope({ eventKey: '' })],
    ['negative controlEpoch', makeValidEnvelope({ controlEpoch: -1 })],
    ['empty centerNodeId', makeValidEnvelope({ centerNodeId: '' })],
    ['bad worktreeHint colon', makeValidEnvelope({ worktreeHint: 'C:work' })],
  ]) {
    const r = validateRemoteTaskEnvelope(bad);
    assert.equal(r.ok, false, `expected failure for ${label}`);
  }

  // Unsanitized remote prompt violations fail when requireSanitized !== false
  const dirtyPrompts = [
    ['ghp token', 'Use ' + 'gh' + 'p_1234567890abcdef'],
    ['xoxb token', 'Slack ' + 'xox' + 'b-1234567-abcdef'],
    ['api_key kv', 'api_' + 'key=secret123'],
    ['POSIX /Users', 'Read /Users/alice/.ssh/id_rsa'],
    ['POSIX /etc', 'Read /etc/shadow'],
    ['Windows path', 'Read C:\\Users\\bob\\id_rsa'],
    ['UNC path', 'Read \\\\fileserver\\share\\repo'],
    ['file uri', 'Open file:///Users/alice/notes.md'],
    ['truncated lowercase pem', '-----begin rsa private key-----\nMIIEvQ'],
    ['ghAccount placeholder', 'Account: {{ghAccount}}'],
    ['top frontmatter gh_account', '---\ngtd: task\ngh_account: acct-control\n---\nBody'],
  ];
  for (const [label, prompt] of dirtyPrompts) {
    const res = validateRemoteTaskEnvelope(makeValidEnvelope({ prompt }));
    assert.equal(res.ok, false, `expected sanitization rejection for ${label}`);
    // Control-local bypasses requireSanitized checks
    const localRes = validateRemoteTaskEnvelope(makeValidEnvelope({ prompt }), { requireSanitized: false });
    assert.equal(localRes.ok, true, `expected requireSanitized:false to allow ${label}`);
  }

  // Integration check on registerControlClaimRoutes fail-closed behavior
  const tmpDir = makeTmpDir(t, 'gtd-rw-claim-');
  const db = new DispatchDb(path.join(tmpDir, 'dispatch.db'));
  t.after(() => db.close());
  const centerNodeId = 'node:center0000000001';
  const peerNodeId = 'node:peer000000000001';
  const scopeKey = 'github.com|acct-control|acme/app';
  const clusterState = db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId });

  db.claimDispatchEvent({
    eventKey: 'evt:dirty-leak',
    subscriptionId: 'sub:acme__app:worker',
    scopeKey,
    gitHost: 'github.com',
    accountId: 'acct-control',
    repo: 'acme/app',
    number: 99,
    unit: 'Worker-A',
    slot: 'default',
    routeMode: 'per-role',
    targetNodeId: peerNodeId,
    targetHostId: 'codex',
    promptPreview: 'Do work',
    nowMs: Date.now(),
  });
  db.updateDispatchStatus('evt:dirty-leak', 'pending_pane', { detail: 'queued', targetConversationId: CONV_A }, Date.now());

  const published = [];
  const events = { publish: (e) => published.push(e) };
  const routeTable = new Map();
  const fakeGhTok = 'gh' + 'p_1234567890abcdef';
  registerControlClaimRoutes(routeTable, {
    conn: db.conn,
    events,
    formatClaimedDispatch: () => ({
      eventKey: 'evt:dirty-leak',
      deliveryId: 'deliv-x',
      scopeKey,
      prompt: `LEAKED_RAW_PROMPT ${fakeGhTok}`,
      envelope: makeValidEnvelope({
        eventKey: 'evt:dirty-leak',
        centerNodeId,
        prompt: `LEAKED_RAW_PROMPT ${fakeGhTok}`,
      }),
    }),
  });

  const route = routeTable.get('POST /v1/dispatches/claim');
  const res = await route.handler({
    senderNodeId: peerNodeId,
    clusterState,
    json: { scopeKey, hostId: 'codex', routeModes: ['per-role'] },
  });
  assert.equal(res.status, 500);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'INVALID_REMOTE_ENVELOPE');
  assert.equal(JSON.stringify(res.body).includes('LEAKED_RAW_PROMPT'), false);
  assert.equal(JSON.stringify(res.body).includes(fakeGhTok), false);
  assert.equal(published.some((e) => e.type === 'dispatch_claimed'), false);
  assert.equal(published.some((e) => e.type === 'dispatch_acked' && e.data?.status === 'failed'), true);
  assert.equal(db.getDispatchByEventKey('evt:dirty-leak').status, 'failed');
});

test('Defect 4: remote-task-envelope blocks double-encoded/scheme playbookPath, colon/system/PEM redaction, shallow prefix URL clobbering, and empty frontmatter leak', (t) => {
  // 1. sanitizePlaybookPath bypasses rejected
  for (const bad of [
    '%252e%252e%252fetc/passwd',
    'factory%252fworker.md',
    'factory%253afoo/worker.md',
    'file:/etc/shadow',
    'https:foo/bar',
    'javascript:alert(1)',
    'factory/play%20book.md',
    'factory/play%c2%b7book.md',
  ]) {
    assert.equal(sanitizePlaybookPath(bad), '', `expected empty for ${bad}`);
  }
  assert.equal(sanitizePlaybookPath('factory/playbooks/worker.md'), 'factory/playbooks/worker.md');

  // 2. Colon-prefixed paths, /etc, /root, truncated and lowercase PEM redacted
  const sanitized = sanitizeRemoteDispatchText(
    [
      'path:/Users/bob/.ssh/id_rsa',
      'key:C:\\Users\\bob\\id_rsa',
      'dir:\\\\fileserver\\share\\repo',
      'open /etc/shadow',
      'open /root/.ssh/id_rsa',
      '-----begin rsa private key-----\nlowercasebody\n-----end rsa private key-----',
      '-----BEGIN PRIVATE KEY-----\nTRUNCATED_NO_END_BODY',
    ].join('\n')
  );
  for (const secret of [
    '/Users/bob',
    'C:\\Users\\bob',
    '\\\\fileserver\\share',
    '/etc/shadow',
    '/root/.ssh/id_rsa',
    'lowercasebody',
    'TRUNCATED_NO_END_BODY',
  ]) {
    assert.equal(sanitized.includes(secret), false, `sanitized leaked: ${secret}`);
  }

  // 3. Shallow repo localPath (/acme/app) must not corrupt GitHub HTTPS URLs while still redacting local paths
  const prefixes = collectEnvelopePathPrefixes(null, '', {
    repos: [{ localPath: '/acme/app' }],
  });
  assert.equal(prefixes.includes('/acme'), false, 'shallow /acme dirname must not be added as global prefix');
  const urlAndPath = sanitizeRemoteDispatchText(
    'See https://github.com/acme/app/issues/42 and https://github.com/etc/repo and /acme/app/secret.txt',
    { extraPrefixes: prefixes }
  );
  assert.equal(urlAndPath.includes('https://github.com/acme/app/issues/42'), true);
  assert.equal(urlAndPath.includes('https://github.com/etc/repo'), true);
  assert.equal(urlAndPath.includes('/acme/app/secret.txt'), false);

  // 4. Empty top frontmatter must never cross into body literal gh_account
  const emptyFmInput = '---\n---\ngh_account: body-keep\n---\nend';
  assert.equal(stripTopFrontmatterGhAccount(emptyFmInput), emptyFmInput);
  assert.equal(
    rewritePromptForLocalScope(emptyFmInput, { ghAccountId: 'acct-work' }),
    '---\ngh_account: acct-work\n---\ngh_account: body-keep\n---\nend'
  );

  // 5. Non-blocking suggestion: buildRemoteTaskEnvelope strips invalid frontmatter playbook: when sub.playbookPath is rejected
  const tmpDir = makeTmpDir(t, 'gtd-rw-pb-');
  const db = new DispatchDb(path.join(tmpDir, 'dispatch.db'));
  t.after(() => db.close());
  const clusterState = db.initOrGetClusterState({ clusterId: CLUSTER_ID, centerNodeId: 'node:center0000000001' });
  const env = buildRemoteTaskEnvelope({
    row: {
      scope_key: 'github.com|acct-control|acme/app',
      git_host: 'github.com',
      repo: 'acme/app',
      number: 5,
      unit: 'Worker-A',
      slot: 'default',
      target_host_id: 'codex',
      subscription_id: 'sub:bad-pb',
      delivery_id: 'deliv-5',
      event_key: 'evt:5',
      prompt_preview: '---\ngtd: task\nplaybook: ../../etc/passwd\n---\nBody',
    },
    conn: db.conn,
    cfg: { subscriptions: [{ id: 'sub:bad-pb', role: 'worker', playbookPath: '../../etc/passwd' }] },
    clusterState,
    isControlLocal: false,
  });
  assert.equal(env.playbookPath, '');
  assert.equal(env.prompt.includes('playbook:'), false);
});

test('Defect 5: buildClientUiState drops cross-repo, cross-host, U+00B7, and duplicate scopeMappings fail-closed', () => {
  const valid = {
    clusterId: 'c1',
    remoteScopeKey: 'github.com|acct-a|acme/app',
    localScopeKey: 'github.com|acct-b|acme/app',
  };
  const crossRepo = {
    clusterId: 'c1',
    remoteScopeKey: 'github.com|a|x/y',
    localScopeKey: 'github.com|b|x/z',
  };
  const crossHost = {
    clusterId: 'c1',
    remoteScopeKey: 'github.com|a|x/y',
    localScopeKey: 'ghe.internal|b|x/y',
  };
  const withMiddleDot = {
    clusterId: `c1${MIDDLE_DOT}bad`,
    remoteScopeKey: 'github.com|a|x/y',
    localScopeKey: 'github.com|b|x/y',
  };
  const dup = {
    clusterId: 'c1',
    remoteScopeKey: 'github.com|acct-a|acme/app',
    localScopeKey: 'github.com|acct-c|acme/app',
  };

  const uiState = buildClientUiState({
    clientState: { connectionState: 'online', clusterId: 'c1' },
    cfg: {
      controlClient: {
        discoveryMode: 'lan',
        scopeMappings: [crossRepo, valid, crossHost, withMiddleDot, dup],
      },
    },
    hostAdapter: getHostAdapter('codex'),
  });
  assert.deepEqual(uiState.config.controlClient.scopeMappings, [valid]);
});

test('Rework Round 2: quoted credential KVs, JSON/quoted Bearer, wrapped absolute paths, URL userinfo, and playbook ?/# rejection', () => {
  // 1. Quoted credential KVs & JSON/quoted Bearer
  const kvCases = [
    { raw: 'api_key: "sk-live-secret123"', secret: 'sk-live-secret123', expected: 'api_key: "[REDACTED_TOKEN]"' },
    { raw: 'token="mysecretvalue"', secret: 'mysecretvalue', expected: 'token="[REDACTED_TOKEN]"' },
    { raw: "password: 'hunter2secret'", secret: 'hunter2secret', expected: "password: '[REDACTED_TOKEN]'" },
    { raw: 'secret="topsecret999"', secret: 'topsecret999', expected: 'secret="[REDACTED_TOKEN]"' },
    {
      raw: '{"api_key": "sk-live-secret123", "Authorization": "Bearer supersecrettok"}',
      secret: 'supersecrettok',
      expected: '{"api_key": "[REDACTED_TOKEN]", "Authorization": "Bearer [REDACTED_TOKEN]"}',
    },
    {
      raw: 'Authorization: Bearer "supersecrettok"',
      secret: 'supersecrettok',
      expected: 'Authorization: Bearer "[REDACTED_TOKEN]"',
    },
    {
      raw: "Authorization: Bearer 'supersecrettok'",
      secret: 'supersecrettok',
      expected: "Authorization: Bearer '[REDACTED_TOKEN]'",
    },
  ];
  for (const { raw, secret, expected } of kvCases) {
    assert.equal(
      validateRemoteTaskEnvelope(makeValidEnvelope({ prompt: raw })).ok,
      false,
      `raw credential must fail validation: ${raw}`
    );
    const cleaned = sanitizeRemoteDispatchText(raw);
    assert.equal(cleaned, expected);
    assert.equal(cleaned.includes(secret), false);
    assert.deepEqual(validateRemoteTaskEnvelope(makeValidEnvelope({ prompt: cleaned })), { ok: true });
  }

  // 2. Markdown / delimiter-wrapped absolute paths (POSIX / Windows / UNC)
  const wrappedPathCases = [
    { raw: 'check `/Users/bob/.ssh/id_rsa` please', secret: '/Users/bob/.ssh/id_rsa', expected: 'check `[REDACTED_PATH]` please' },
    { raw: 'read `/etc/shadow` please', secret: '/etc/shadow', expected: 'read `[REDACTED_PATH]` please' },
    { raw: 'open `C:\\Users\\bob\\id_rsa`', secret: 'C:\\Users\\bob\\id_rsa', expected: 'open `[REDACTED_PATH]`' },
    { raw: 'open `\\\\fileserver\\share\\repo`', secret: '\\\\fileserver\\share\\repo', expected: 'open `[REDACTED_PATH]`' },
    { raw: '[/Users/bob/.ssh/id_rsa]', secret: '/Users/bob/.ssh/id_rsa', expected: '[[REDACTED_PATH]]' },
    { raw: '</Users/bob/.ssh/id_rsa>', secret: '/Users/bob/.ssh/id_rsa', expected: '<[REDACTED_PATH]>' },
    { raw: '{/Users/bob/.ssh/id_rsa}', secret: '/Users/bob/.ssh/id_rsa', expected: '{[REDACTED_PATH]}' },
    { raw: 'a,/Users/bob/.ssh/id_rsa', secret: '/Users/bob/.ssh/id_rsa', expected: 'a,[REDACTED_PATH]' },
    { raw: 'a|/Users/bob/.ssh/id_rsa', secret: '/Users/bob/.ssh/id_rsa', expected: 'a|[REDACTED_PATH]' },
    {
      raw: '(https://github.com/acme/app)/Users/bob/.ssh/id_rsa',
      secret: '/Users/bob/.ssh/id_rsa',
      expected: '(https://github.com/acme/app)[REDACTED_PATH]',
    },
  ];
  for (const { raw, secret, expected } of wrappedPathCases) {
    assert.equal(
      validateRemoteTaskEnvelope(makeValidEnvelope({ prompt: raw })).ok,
      false,
      `wrapped path must fail validation: ${raw}`
    );
    const cleaned = sanitizeRemoteDispatchText(raw);
    assert.equal(cleaned, expected);
    assert.equal(cleaned.includes(secret), false);
    assert.deepEqual(validateRemoteTaskEnvelope(makeValidEnvelope({ prompt: cleaned })), { ok: true });
  }

  // 3. URL userinfo credentials vs clean GitHub HTTPS URLs
  const userinfoRaw = 'clone https://alice:supersecret@github.com/acme/app.git and http://tokenval@example.com/r.git';
  assert.equal(validateRemoteTaskEnvelope(makeValidEnvelope({ prompt: userinfoRaw })).ok, false);
  const userinfoCleaned = sanitizeRemoteDispatchText(userinfoRaw);
  assert.equal(userinfoCleaned.includes('alice:supersecret'), false);
  assert.equal(userinfoCleaned.includes('tokenval@'), false);
  assert.equal(
    userinfoCleaned,
    'clone https://[REDACTED_TOKEN]@github.com/acme/app.git and http://[REDACTED_TOKEN]@example.com/r.git'
  );
  assert.deepEqual(validateRemoteTaskEnvelope(makeValidEnvelope({ prompt: userinfoCleaned })), { ok: true });

  const benignUrls = 'See https://github.com/acme/app/issues/42 and https://medium.com/@alice/post';
  assert.equal(sanitizeRemoteDispatchText(benignUrls), benignUrls);
  assert.deepEqual(validateRemoteTaskEnvelope(makeValidEnvelope({ prompt: benignUrls })), { ok: true });

  // 4. Non-blocking: sanitizePlaybookPath rejects ? and # (raw & encoded)
  for (const badPb of [
    'factory/playbooks/worker.md?x=1',
    'factory/playbooks/worker.md#top',
    'factory/playbooks/worker.md%3fx=1',
    'factory/playbooks/worker.md%23top',
    'factory/playbooks/worker.md%253fx=1',
  ]) {
    assert.equal(sanitizePlaybookPath(badPb), '', `expected empty playbookPath for ${badPb}`);
  }
});
