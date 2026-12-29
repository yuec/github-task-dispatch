import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest } from '../src/control/tls-pin.mjs';
import { setChannelSecret } from '../src/shared/channels/secret-store.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { githubSecretKey } from '../src/shared/github-accounts.mjs';
import { buildScopeId } from '../src/shared/scope-key.mjs';
import { runStaticHygiene } from '../scripts/static-hygiene.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const REPO_ROUTES_PATH = path.join(WORKTREE_ROOT, 'src/control/repo-routes.mjs');
const REPO_ROUTES_URL = pathToFileURL(REPO_ROUTES_PATH).href;
const SERVER_PATH = path.join(WORKTREE_ROOT, 'src/control/server.mjs');

const SCOPE_ALPHA = 'github.com|default|acme/alpha';
const SCOPE_ALPHA_ACCT_A = 'github.com|acct-a|acme/alpha';
const SCOPE_BETA = 'github.com|default|acme/beta';
const FAKE_ACCT_A_CRED = 'fake-acct-a-cred-value-only';
const FAKE_ACCT_B_CRED = 'fake-acct-b-cred-value-only';

// Stub executable `gh` controlled by GH_STUB_SCENARIO_FILE JSON.
const GH_STUB_SOURCE = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const scenarioFile = process.env.GH_STUB_SCENARIO_FILE || '';
const scenario = scenarioFile && fs.existsSync(scenarioFile) ? JSON.parse(fs.readFileSync(scenarioFile, 'utf8')) : {};
if (scenario.logFile) {
  fs.appendFileSync(scenario.logFile, JSON.stringify({
    args,
    ghToken: process.env.GH_TOKEN || '',
    ghEnterpriseToken: process.env.GH_ENTERPRISE_TOKEN || '',
    ghHost: process.env.GH_HOST || '',
  }) + '\\n');
}
const url = args[1] || '';
let rule = null;
if (Array.isArray(scenario.rules)) {
  rule = scenario.rules.find((r) => url.includes(r.match)) || null;
}
if (!rule) rule = scenario.default || { exitCode: 0, stdout: '[]', stderr: '' };
const finish = () => {
  if (rule.stdout !== undefined && rule.stdout !== '') process.stdout.write(String(rule.stdout));
  if (rule.stderr !== undefined && rule.stderr !== '') process.stderr.write(String(rule.stderr));
  process.exit(Number(rule.exitCode || 0));
};
if (rule.sleepMs > 0) {
  setTimeout(finish, rule.sleepMs);
} else {
  finish();
}
`;

function makeTmpDir(t, prefix = 'gtd-repo-routes-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createGhStub(t, rootDir) {
  const stubPath = path.join(rootDir, 'fake-gh.cjs');
  const scenarioFile = path.join(rootDir, 'gh-scenario.json');
  const logFile = path.join(rootDir, 'gh-calls.ndjson');
  fs.writeFileSync(stubPath, GH_STUB_SOURCE, { mode: 0o755 });
  const prevBin = process.env.GITHUB_TASK_DISPATCH_GH_BIN;
  const prevScenario = process.env.GH_STUB_SCENARIO_FILE;
  process.env.GITHUB_TASK_DISPATCH_GH_BIN = stubPath;
  process.env.GH_STUB_SCENARIO_FILE = scenarioFile;
  t.after(() => {
    if (prevBin === undefined) delete process.env.GITHUB_TASK_DISPATCH_GH_BIN;
    else process.env.GITHUB_TASK_DISPATCH_GH_BIN = prevBin;
    if (prevScenario === undefined) delete process.env.GH_STUB_SCENARIO_FILE;
    else process.env.GH_STUB_SCENARIO_FILE = prevScenario;
  });
  const setScenario = (data) => {
    if (fs.existsSync(logFile)) fs.unlinkSync(logFile);
    fs.writeFileSync(scenarioFile, JSON.stringify({ logFile, ...data }), 'utf8');
  };
  const readCalls = () => {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  };
  return { stubPath, setScenario, readCalls };
}

function insertPeer(conn, peer, clusterId, displayName, nowMs = Date.now(), revokedAt = null) {
  conn
    .prepare(
      `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, 'local', ?, ?)`
    )
    .run(peer.nodeId, peer.pubKeyPem, peer.pubKeyFp, displayName, clusterId, nowMs, revokedAt);
}

async function signedPost(srv, center, sender, reqPath, payload, controlEpoch = 1, timeoutMs = 25_000) {
  const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
  const envelope = signEnvelope({
    senderNodeId: sender.nodeId,
    targetNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    controlEpoch,
    method: 'POST',
    path: reqPath,
    rawBody,
    privKeyPem: sender.privKeyPem,
  });
  return pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: reqPath,
    body: rawBody,
    envelope,
    timeoutMs,
  });
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeConfig(cfgPath, raw) {
  const normalized = normalizeConfig(raw);
  fs.writeFileSync(cfgPath, JSON.stringify(normalized, null, 2), 'utf8');
  return normalized;
}

function assertErrorCode(res, expectedStatus, expectedCode) {
  assert.equal(res.status, expectedStatus, `Expected HTTP ${expectedStatus}, got ${res.status}: ${JSON.stringify(res.body)}`);
  assert.equal(res.body?.ok, false);
  assert.equal(res.body?.code, expectedCode, `Expected code=${expectedCode}, got ${JSON.stringify(res.body)}`);
  assert.equal(res.body?.errorCode, expectedCode, `Expected errorCode=${expectedCode}, got ${JSON.stringify(res.body)}`);
}

async function seedControlFixture(t, { repos = null, subscriptions = null, withUnrelatedDataDir = true } = {}) {
  const rootDir = makeTmpDir(t);
  const centerDir = path.join(rootDir, 'center');
  const decoyDataDir = path.join(rootDir, 'decoy-data');
  const nodeADir = path.join(rootDir, 'node-a');
  const unpairedDir = path.join(rootDir, 'unpaired');
  const revokedDir = path.join(rootDir, 'revoked');
  for (const d of [centerDir, decoyDataDir, nodeADir, unpairedDir, revokedDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // Ensure secrets are loaded from path.dirname(configPath), never from ambient data dir.
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  if (withUnrelatedDataDir) {
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = decoyDataDir;
    t.after(() => {
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    });
  }

  const center = loadOrCreateNodeIdentity(centerDir);
  const nodeA = loadOrCreateNodeIdentity(nodeADir);
  const unpaired = loadOrCreateNodeIdentity(unpairedDir);
  const revoked = loadOrCreateNodeIdentity(revokedDir);
  const clusterId = 'cluster-repo-routes-test';

  const db = new DispatchDb(path.join(centerDir, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId });
  const nowMs = Date.now();
  insertPeer(db.conn, nodeA, clusterId, 'Node A', nowMs);
  insertPeer(db.conn, revoked, clusterId, 'Revoked Node', nowMs + 1, nowMs + 2);

  const cfgPath = path.join(centerDir, 'config.json');
  const secretsPath = path.join(centerDir, 'channel-secrets.json');
  setChannelSecret(githubSecretKey('acct-a'), { token: FAKE_ACCT_A_CRED, host: 'github.com' }, secretsPath);
  setChannelSecret(githubSecretKey('acct-b'), { token: FAKE_ACCT_B_CRED, host: 'github.com' }, secretsPath);

  const defaultRepos = [
    { id: `repo:${SCOPE_ALPHA}`, scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', localPath: path.join(rootDir, 'local-alpha'), enabled: true },
    { id: `repo:${SCOPE_BETA}`, scopeKey: SCOPE_BETA, repo: 'acme/beta', localPath: path.join(rootDir, 'local-beta'), enabled: true },
  ];
  const defaultSubs = [
    {
      id: 'sub:acme__alpha:control',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      routeMode: 'per-role',
      conversationId: 'conv-keep-alpha-ctrl',
      playbookPath: '/secret/center/alpha-control.md',
      promptTemplate: 'ALPHA_KEEP_TEMPLATE',
      enabled: true,
    },
  ];
  writeConfig(cfgPath, {
    version: 1,
    dispatchEnabled: true,
    githubAccounts: [
      { id: 'acct-a', label: 'Account A', login: 'octo-a', host: 'github.com', source: 'token', createdAt: 1, updatedAt: 1 },
      { id: 'acct-b', label: 'Account B', login: 'octo-b', host: 'github.com', source: 'token', createdAt: 1, updatedAt: 1 },
    ],
    repos: repos || defaultRepos,
    subscriptions: subscriptions || defaultSubs,
  });

  const ghStub = createGhStub(t, rootDir);
  const srv = await createControlServer({ db, identity: center, clusterId, port: 0, configPath: cfgPath });
  t.after(() => srv.close());

  return { rootDir, centerDir, decoyDataDir, cfgPath, secretsPath, db, center, nodeA, unpaired, revoked, srv, ghStub };
}

test('contract: repo-routes exports registerControlRepoRoutes and route/server files stay <= 800 lines', async () => {
  const serverLines = fs.readFileSync(SERVER_PATH, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).length;
  assert.ok(serverLines <= 800, `src/control/server.mjs must stay <= 800 lines, got ${serverLines}`);
  const repoRoutesLines = fs.readFileSync(REPO_ROUTES_PATH, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).length;
  assert.ok(repoRoutesLines <= 800, `src/control/repo-routes.mjs must stay <= 800 lines, got ${repoRoutesLines}`);

  const mod = await import(REPO_ROUTES_URL);
  assert.equal(typeof mod.registerControlRepoRoutes, 'function', 'Must export registerControlRepoRoutes');

  const hygiene = runStaticHygiene();
  assert.equal(hygiene.ok, true, JSON.stringify(hygiene.errors || hygiene));
});

test('auth: unpaired and revoked peers are rejected with 403 on both endpoints', async (t) => {
  const { srv, center, unpaired, revoked } = await seedControlFixture(t);
  for (const [label, sender] of [['unpaired', unpaired], ['revoked', revoked]]) {
    const r1 = await signedPost(srv, center, sender, '/v1/github/repos', {});
    assert.equal(r1.status, 403, `${label} must get 403 on /v1/github/repos, got ${r1.status}`);
    const r2 = await signedPost(srv, center, sender, '/v1/repos/connect', { repo: 'acme/new-repo' });
    assert.equal(r2.status, 403, `${label} must get 403 on /v1/repos/connect, got ${r2.status}`);
  }
});

test('POST /v1/github/repos positive: sanitized summaries, explicit secretsPath, and scope resolution', async (t) => {
  const { srv, center, nodeA, ghStub, cfgPath } = await seedControlFixture(t, {
    repos: [
      { id: `repo:${SCOPE_ALPHA_ACCT_A}`, scopeKey: SCOPE_ALPHA_ACCT_A, gitHost: 'github.com', githubAccountId: 'acct-a', repo: 'acme/alpha', enabled: true },
    ],
  });

  ghStub.setScenario({
    rules: [
      {
        match: '/user/repos',
        exitCode: 0,
        stdout: JSON.stringify([
          {
            full_name: 'acme/demo-one',
            description: 'Check /Users/alice/secret/repo api_key=leakvalue https://files.slack.com/files-pri/T1/a.png',
            private: true,
            pushed_at: '2026-12-28T10:00:00Z',
          },
          {
            full_name: 'acme/demo-two',
            description: 'Clean description',
            private: false,
            updated_at: '2026-12-27T08:00:00Z',
          },
        ]),
      },
    ],
  });

  // 1. Default account call
  const rDefault = await signedPost(srv, center, nodeA, '/v1/github/repos', { limit: 15 });
  assert.equal(rDefault.status, 200, `Expected 200, got ${rDefault.status}: ${JSON.stringify(rDefault.body)}`);
  assert.equal(rDefault.body.ok, true);
  assert.equal(rDefault.body.proto, 1);
  assert.equal(rDefault.body.repos.length, 2);
  assert.deepEqual(Object.keys(rDefault.body.repos[0]).sort(), ['description', 'isPrivate', 'nameWithOwner', 'updatedAt']);
  assert.equal(rDefault.body.repos[0].nameWithOwner, 'acme/demo-one');
  assert.equal(rDefault.body.repos[0].isPrivate, true);
  assert.equal(rDefault.body.repos[0].updatedAt, '2026-12-28T10:00:00Z');
  assert.equal(rDefault.body.repos[0].description.includes('/Users/alice'), false);
  assert.equal(rDefault.body.repos[0].description.includes('leakvalue'), false);
  assert.equal(rDefault.body.repos[0].description.includes('files.slack.com'), false);
  assert.equal(rDefault.body.repos[1].isPrivate, false);
  assert.equal(rDefault.body.repos[1].updatedAt, '2026-12-27T08:00:00Z');
  const rawDefault = JSON.stringify(rDefault.body);
  assert.equal(rawDefault.includes(cfgPath), false);
  assert.equal(ghStub.readCalls()[0].args[1].includes('per_page=15'), true);
  assert.equal(ghStub.readCalls()[0].ghToken, '');

  // 2. Explicit accountId loads secret from path.dirname(configPath)/channel-secrets.json
  ghStub.setScenario({
    rules: [{ match: '/user/repos', exitCode: 0, stdout: JSON.stringify([{ full_name: 'acme/acct-a-repo', description: 'ok', private: true, pushed_at: '2026-12-29T01:00:00Z' }]) }],
  });
  const rAcct = await signedPost(srv, center, nodeA, '/v1/github/repos', { accountId: 'acct-a' });
  assert.equal(rAcct.status, 200);
  assert.equal(rAcct.body.repos[0].nameWithOwner, 'acme/acct-a-repo');
  assert.equal(ghStub.readCalls()[0].ghToken, FAKE_ACCT_A_CRED);
  assert.equal(ghStub.readCalls()[0].args[1].includes('per_page=30'), true, 'Default limit must be 30');

  // 3. scopeKey-only and repo-only resolve configured repo githubAccountId
  ghStub.setScenario({
    rules: [{ match: '/user/repos', exitCode: 0, stdout: JSON.stringify([{ full_name: 'acme/scoped-repo', description: '', private: false, pushed_at: '2026-12-29T02:00:00Z' }]) }],
  });
  const rScope = await signedPost(srv, center, nodeA, '/v1/github/repos', { scopeKey: SCOPE_ALPHA_ACCT_A });
  assert.equal(rScope.status, 200);
  assert.equal(rScope.body.repos[0].nameWithOwner, 'acme/scoped-repo');
  assert.equal(ghStub.readCalls()[0].ghToken, FAKE_ACCT_A_CRED);

  ghStub.setScenario({
    rules: [{ match: '/user/repos', exitCode: 0, stdout: JSON.stringify([{ full_name: 'acme/repo-lookup', description: '', private: false, pushed_at: '2026-12-29T03:00:00Z' }]) }],
  });
  const rRepo = await signedPost(srv, center, nodeA, '/v1/github/repos', { repo: 'acme/alpha' });
  assert.equal(rRepo.status, 200);
  assert.equal(rRepo.body.repos[0].nameWithOwner, 'acme/repo-lookup');
  assert.equal(ghStub.readCalls()[0].ghToken, FAKE_ACCT_A_CRED);
});

test('POST /v1/github/repos validation: invalid accountId, missing account, GHE unbound, conflict, limit, strict', async (t) => {
  const { srv, center, nodeA } = await seedControlFixture(t);

  for (const badAcct of ['default', 'DEFAULT', 'bad/id', 'bad id']) {
    const r = await signedPost(srv, center, nodeA, '/v1/github/repos', { accountId: badAcct });
    assertErrorCode(r, 400, 'INVALID_GITHUB_ACCOUNT_ID');
  }

  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/github/repos', { accountId: 'ghost-acct' }),
    400,
    'GITHUB_ACCOUNT_NOT_FOUND'
  );

  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/github/repos', { scopeKey: 'ghe.example.com|default|acme/priv' }),
    400,
    'GITHUB_ACCOUNT_NOT_FOUND'
  );

  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/github/repos', { accountId: 'acct-a', scopeKey: 'github.com|acct-b|acme/alpha' }),
    400,
    'SCOPE_CONFLICT'
  );

  for (const badLimit of [0, -1, 101, 1.5, '10']) {
    const r = await signedPost(srv, center, nodeA, '/v1/github/repos', { limit: badLimit });
    assertErrorCode(r, 400, 'INVALID_LIMIT');
  }

  const rExtra = await signedPost(srv, center, nodeA, '/v1/github/repos', { limit: 10, extraField: true });
  assert.equal(rExtra.status, 400);
});

test('POST /v1/github/repos error mapping: 401/403/429/ENOENT/502 (never returns 200 [])', async (t) => {
  const { srv, center, nodeA, ghStub } = await seedControlFixture(t);

  // Default account 401 via stderr
  ghStub.setScenario({
    default: { exitCode: 1, stderr: 'gh: HTTP 401: Bad credentials (https://api.github.com/user/repos)' },
  });
  assertErrorCode(await signedPost(srv, center, nodeA, '/v1/github/repos', {}), 401, 'github_account_auth_failed');

  // Default account 401 via stdout HTTP/1.1 401 (readGhAccountApi drops stdout on default account)
  ghStub.setScenario({
    default: { exitCode: 1, stdout: 'HTTP/1.1 401 Unauthorized\n{}', stderr: 'command failed' },
  });
  assertErrorCode(await signedPost(srv, center, nodeA, '/v1/github/repos', {}), 401, 'github_account_auth_failed');

  // Default account 403 via stdout HTTP/1.1 403 -> 403 GH_FORBIDDEN
  ghStub.setScenario({
    default: { exitCode: 1, stdout: 'HTTP/1.1 403 Forbidden\n{}', stderr: 'command failed' },
  });
  assertErrorCode(await signedPost(srv, center, nodeA, '/v1/github/repos', {}), 403, 'GH_FORBIDDEN');

  // Multi-account 401 via stdout HTTP/1.1 401
  ghStub.setScenario({
    default: { exitCode: 1, stdout: 'HTTP/1.1 401 Unauthorized\n{}', stderr: 'request failed' },
  });
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/github/repos', { accountId: 'acct-a' }),
    401,
    'github_account_auth_failed'
  );

  // Multi-account 403 must map to 403 GH_FORBIDDEN (NOT 401 github_account_auth_failed)
  ghStub.setScenario({
    default: { exitCode: 1, stderr: 'gh: HTTP 403: Resource not accessible by integration (forbidden)' },
  });
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/github/repos', { accountId: 'acct-a' }),
    403,
    'GH_FORBIDDEN'
  );

  // Rate limit 429
  ghStub.setScenario({
    default: { exitCode: 1, stderr: 'gh: HTTP 429: API rate limit exceeded' },
  });
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/github/repos', { accountId: 'acct-a' }),
    429,
    'GH_RATE_LIMITED'
  );

  // Generic HTTP 500 -> 502 GH_API_FAILED
  ghStub.setScenario({
    default: { exitCode: 1, stderr: 'gh: HTTP 500: Internal Server Error' },
  });
  assertErrorCode(await signedPost(srv, center, nodeA, '/v1/github/repos', {}), 502, 'GH_API_FAILED');

  // ENOENT -> 503 GH_CLI_NOT_FOUND
  const prevBin = process.env.GITHUB_TASK_DISPATCH_GH_BIN;
  process.env.GITHUB_TASK_DISPATCH_GH_BIN = '/nonexistent/gtd-missing-gh-binary';
  try {
    assertErrorCode(await signedPost(srv, center, nodeA, '/v1/github/repos', {}), 503, 'GH_CLI_NOT_FOUND');
  } finally {
    process.env.GITHUB_TASK_DISPATCH_GH_BIN = prevBin;
  }
});

test('POST /v1/github/repos timeout: enforces 18s budget, returns 504 GH_TIMEOUT, cleans timer', async (t) => {
  const { srv, center, nodeA, ghStub } = await seedControlFixture(t);

  // Verify successful fast path clears the Promise.race timeout handle immediately.
  ghStub.setScenario({ default: { exitCode: 0, stdout: '[]' } });
  const warmup = await signedPost(srv, center, nodeA, '/v1/github/repos', {});
  assert.equal(warmup.status, 200);
  const timeoutCountBefore = process.getActiveResourcesInfo().filter((k) => k === 'Timeout').length;
  const okRes = await signedPost(srv, center, nodeA, '/v1/github/repos', {});
  assert.equal(okRes.status, 200);
  const timeoutCountAfter = process.getActiveResourcesInfo().filter((k) => k === 'Timeout').length;
  assert.ok(timeoutCountAfter <= timeoutCountBefore, `Leaked timer handles after fast path: before=${timeoutCountBefore}, after=${timeoutCountAfter}`);

  ghStub.setScenario({
    default: { sleepMs: 21_000, exitCode: 0, stdout: '[]' },
  });
  const startMs = Date.now();
  const r = await signedPost(srv, center, nodeA, '/v1/github/repos', {});
  const elapsedMs = Date.now() - startMs;
  assertErrorCode(r, 504, 'GH_TIMEOUT');
  assert.ok(elapsedMs >= 17_500 && elapsedMs < 20_800, `Expected ~18s timeout, got ${elapsedMs}ms`);
});

test('POST /v1/repos/connect rejects forbidden local fields, invalid accounts, and strict extras', async (t) => {
  const { srv, center, nodeA, cfgPath } = await seedControlFixture(t);
  const beforeCfg = fs.readFileSync(cfgPath, 'utf8');

  const forbiddenPayloads = [
    { repo: 'acme/x', localPath: '' },
    { repo: 'acme/x', localPath: '/tmp/evil' },
    { repo: 'acme/x', workspacePath: '' },
    { repo: 'acme/x', hostPaths: null },
    { repo: 'acme/x', factoryConfigPath: 'factory/config.json' },
    { repo: 'acme/x', hostProjectId: '' },
    { repo: 'acme/x', projectId: null },
  ];
  for (const payload of forbiddenPayloads) {
    assertErrorCode(await signedPost(srv, center, nodeA, '/v1/repos/connect', payload), 400, 'LOCAL_PATH_FORBIDDEN');
  }

  // `alias` and unknown keys rejected by `.strict()`
  assert.equal((await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/x', alias: 'evil' })).status, 400);
  assert.equal((await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/x', unknown: 1 })).status, 400);

  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/x', githubAccountId: 'DEFAULT' }),
    400,
    'INVALID_GITHUB_ACCOUNT_ID'
  );
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/x', githubAccountId: 'missing-acct' }),
    400,
    'GITHUB_ACCOUNT_NOT_FOUND'
  );
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/x', scopeKey: 'ghe.example.com|default|acme/x' }),
    400,
    'GITHUB_ACCOUNT_NOT_FOUND'
  );
  // Git remote URL targeting non-github.com host without explicit account/scope must NOT fall back to github.com
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'https://ghe.example.com/acme/priv.git' }),
    400,
    'GITHUB_ACCOUNT_NOT_FOUND'
  );
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'git@ghe.example.com:acme/priv.git' }),
    400,
    'GITHUB_ACCOUNT_NOT_FOUND'
  );
  // Reverse host mismatch: GHE account cannot bind to github.com scope
  const curCfg = readJsonFile(cfgPath);
  writeConfig(cfgPath, {
    ...curCfg,
    githubAccounts: [
      ...curCfg.githubAccounts,
      { id: 'ghe-acct', label: 'GHE', login: 'octo-ghe', host: 'ghe.example.com', source: 'token', createdAt: 1, updatedAt: 1 },
    ],
  });
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/x', githubAccountId: 'ghe-acct' }),
    400,
    'SCOPE_CONFLICT'
  );
  writeConfig(cfgPath, curCfg);
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/x', githubAccountId: 'acct-a', scopeKey: 'github.com|acct-b|acme/x' }),
    400,
    'SCOPE_CONFLICT'
  );

  assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeCfg, 'Config must remain untouched on rejected connects');
});

test('POST /v1/repos/connect checks REPO_ACCOUNT_AMBIGUOUS before idempotency', async (t) => {
  const scopeBetaAcctA = 'github.com|acct-a|acme/beta';
  const { srv, center, nodeA, ghStub } = await seedControlFixture(t, {
    repos: [
      { id: `repo:${SCOPE_ALPHA}`, scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', enabled: true },
      { id: `repo:${SCOPE_ALPHA_ACCT_A}`, scopeKey: SCOPE_ALPHA_ACCT_A, gitHost: 'github.com', githubAccountId: 'acct-a', repo: 'acme/alpha', enabled: true },
      { id: `repo:${scopeBetaAcctA}`, scopeKey: scopeBetaAcctA, gitHost: 'github.com', githubAccountId: 'acct-a', repo: 'acme/beta', enabled: true },
    ],
  });
  ghStub.setScenario({ default: { exitCode: 1, stderr: 'should not call gh' } });

  // Multi-scope repo without accountId/scopeKey -> 409 REPO_ACCOUNT_AMBIGUOUS (prior to alreadyConfigured!)
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/alpha' }),
    409,
    'REPO_ACCOUNT_AMBIGUOUS'
  );
  // Git remote URL without accountId/scopeKey must also hit 409 REPO_ACCOUNT_AMBIGUOUS (not bypass into default/idempotent)
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'https://github.com/acme/alpha.git' }),
    409,
    'REPO_ACCOUNT_AMBIGUOUS'
  );
  // Single non-default account scope without accountId/scopeKey -> 409 REPO_ACCOUNT_AMBIGUOUS
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/beta' }),
    409,
    'REPO_ACCOUNT_AMBIGUOUS'
  );
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'https://github.com/acme/beta.git' }),
    409,
    'REPO_ACCOUNT_AMBIGUOUS'
  );
  assert.equal(ghStub.readCalls().length, 0);

  // Explicit scopeKey matches existing -> idempotent 200 alreadyConfigured: true
  const rIdem = await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/alpha', scopeKey: SCOPE_ALPHA });
  assert.equal(rIdem.status, 200);
  assert.equal(rIdem.body.alreadyConfigured, true);
  assert.equal(rIdem.body.connectResult.mode, 'existing');
  assert.deepEqual(rIdem.body.connectResult.importedSubscriptions, []);
  assert.deepEqual(rIdem.body.directory.configuredScopeKeys.slice().sort(), [SCOPE_ALPHA, SCOPE_ALPHA_ACCT_A, scopeBetaAcctA].sort());
  assert.equal(ghStub.readCalls().length, 0);
});

test('POST /v1/repos/connect plain repo returns full multi-repo directory, scope, and emits scope_updated', async (t) => {
  const { srv, center, nodeA, db, cfgPath, ghStub } = await seedControlFixture(t);
  ghStub.setScenario({
    rules: [{ match: '/contents/factory/config.json', exitCode: 1, stderr: 'gh: Not Found (HTTP 404)' }],
  });

  const targetScope = 'github.com|default|acme/plain-new';
  const r = await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/plain-new' });
  assert.equal(r.status, 200, `Expected 200, got ${r.status}: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.proto, 1);
  assert.equal(r.body.alreadyConfigured, false);
  assert.equal(r.body.connectResult.mode, 'plain');
  assert.equal(r.body.connectResult.repo.scopeKey, targetScope);
  assert.equal(r.body.connectResult.syncResult, null);
  assert.equal(r.body.connectResult.syncError, '');
  assert.equal(r.body.connectResult.factoryProbeError, '');
  assert.ok(r.body.directoryHash);
  assert.ok(r.body.instanceBootId);
  assert.equal(r.body.controlEpoch, 1);
  assert.equal(r.body.saltEpoch, 1);

  // Full unpruned directory includes ALL old repos and the new repo
  const expectedScopes = [SCOPE_ALPHA, SCOPE_BETA, targetScope].sort();
  assert.deepEqual(r.body.directory.configuredScopeKeys.slice().sort(), expectedScopes);
  assert.deepEqual(r.body.directory.repos.map((x) => x.scopeKey).sort(), expectedScopes);
  assert.equal(r.body.scope?.scopeKey || r.body.scope?.repo?.scopeKey, targetScope);

  // Forbidden leakage keys absent
  assert.equal('config' in r.body, false);
  assert.equal('factoryConfig' in r.body, false);
  assert.equal('config' in r.body.connectResult, false);
  assert.equal('factoryConfig' in r.body.connectResult, false);
  assert.equal(JSON.stringify(r.body).includes(cfgPath), false);
  assert.equal(JSON.stringify(r.body).includes('local-alpha'), false);

  // Saved config has localPath: '' and no synchronous repo_items sync
  const savedCfg = readJsonFile(cfgPath);
  const savedRepo = savedCfg.repos.find((x) => x.scopeKey === targetScope);
  assert.ok(savedRepo);
  assert.equal(savedRepo.localPath, '');
  assert.equal(savedRepo.enabled, true);
  const syncCount = db.conn.prepare('SELECT COUNT(*) AS cnt FROM repo_items WHERE scope_key = ?').get(targetScope).cnt;
  assert.equal(syncCount, 0, 'Must not synchronously sync repo_items on connect');

  // SSE event emitted
  const events = srv.events.getEventsSince({ sinceSeq: 0 }).events || [];
  const scopeEvt = events.find((e) => e.type === 'scope_updated' && e.data?.scopeKey === targetScope);
  assert.ok(scopeEvt, `Expected scope_updated SSE event for ${targetScope}, got ${JSON.stringify(events)}`);
  assert.equal(scopeEvt.data.connected, true);
});

test('POST /v1/repos/connect factory repo sanitizes spoofed customRoles/fields, writes remote baseline, and preserves idempotency', async (t) => {
  const { srv, center, nodeA, db, cfgPath, ghStub } = await seedControlFixture(t);
  const targetScope = 'github.com|acct-a|acme/factory-new';
  const factoryDoc = {
    version: 3,
    repo: 'acme/factory-new',
    allowSelfWakeMarkers: false,
    strictPriorityBarrier: true,
    units: {
      control: { id: 'Control', nodeId: 'spoofed-node', hostId: 'codex', conversationId: 'spoofed-conv-1' },
      workers: [{ id: 'Worker-A', nodeId: 'spoofed-node', hostId: 'codex', conversationId: 'spoofed-conv-2' }],
    },
    customRoles: [
      {
        id: 'sub:acme__alpha:control',
        unit: 'RogueRole',
        role: 'worker',
        nodeId: 'spoofed-node',
        hostId: 'codex',
        conversationId: 'spoofed-conv-3',
        playbookPath: '/etc/evil/playbook.md',
        promptTemplate: 'SECRET_PROMPT_TEMPLATE',
        localPath: '/Users/attacker/local',
        hostProjectId: 'proj-evil-123',
        poolMembers: [
          {
            memberId: 'rogue-1',
            unit: 'Rogue-1',
            nodeId: 'spoofed-node',
            hostId: 'codex',
            conversationId: 'spoofed-conv-member',
          },
        ],
      },
      {
        id: 'sub:other__repo:worker',
        unit: 'SpoofedNewRole',
        role: 'worker',
      },
    ],
  };

  ghStub.setScenario({
    rules: [{ match: '/contents/factory/config.json', exitCode: 0, stdout: JSON.stringify(factoryDoc) }],
  });

  const r = await signedPost(srv, center, nodeA, '/v1/repos/connect', {
    repo: 'acme/factory-new',
    githubAccountId: 'acct-a',
  });
  assert.equal(r.status, 200, `Expected 200, got ${r.status}: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.alreadyConfigured, false);
  assert.equal(r.body.connectResult.mode, 'factory');
  assert.equal(ghStub.readCalls()[0].ghToken, FAKE_ACCT_A_CRED);

  // Full directory preserved (old alpha + beta + new factory-new)
  assert.deepEqual(
    r.body.directory.configuredScopeKeys.slice().sort(),
    [SCOPE_ALPHA, SCOPE_BETA, targetScope].sort()
  );

  // Response must not leak spoofed sensitive fields or raw factoryConfig
  const resText = JSON.stringify(r.body);
  for (const leaked of ['spoofed-node', 'spoofed-conv-1', 'spoofed-conv-2', 'spoofed-conv-3', 'spoofed-conv-member', '/etc/evil/playbook.md', 'SECRET_PROMPT_TEMPLATE', '/Users/attacker/local', 'proj-evil-123']) {
    assert.equal(resText.includes(leaked), false, `Response leaked "${leaked}"`);
  }
  assert.ok(Array.isArray(r.body.connectResult.importedSubscriptions) && r.body.connectResult.importedSubscriptions.length >= 3);

  // Persisted config verification
  const savedCfg = readJsonFile(cfgPath);
  const alphaCtrl = savedCfg.subscriptions.find((s) => s.id === 'sub:acme__alpha:control');
  assert.ok(alphaCtrl, 'Existing acme/alpha control subscription must remain intact');
  assert.equal(alphaCtrl.scopeKey, SCOPE_ALPHA);
  assert.equal(alphaCtrl.conversationId, 'conv-keep-alpha-ctrl');
  assert.equal(alphaCtrl.playbookPath, '/secret/center/alpha-control.md');

  const newRepo = savedCfg.repos.find((x) => x.scopeKey === targetScope);
  assert.ok(newRepo);
  assert.equal(newRepo.factoryConfigPath, 'factory/config.json');
  assert.equal(newRepo.localPath, '');
  assert.equal(newRepo.strictPriorityBarrier, true);

  const newSubs = savedCfg.subscriptions.filter((s) => s.scopeKey === targetScope);
  assert.ok(newSubs.length >= 3);
  const rogue = newSubs.find((s) => s.unit === 'RogueRole');
  assert.ok(rogue, 'Custom role should be imported under rewritten id');
  assert.notEqual(rogue.id, 'sub:acme__alpha:control');
  assert.ok(rogue.id.includes(buildScopeId(targetScope)), `Rewritten id should use buildScopeId: ${rogue.id}`);
  const spoofedNew = newSubs.find((s) => s.unit === 'SpoofedNewRole');
  assert.ok(spoofedNew, 'Spoofed non-existent sub: custom role should be imported under rewritten id');
  assert.notEqual(spoofedNew.id, 'sub:other__repo:worker');
  assert.ok(spoofedNew.id.includes(buildScopeId(targetScope)), `Rewritten id should use buildScopeId: ${spoofedNew.id}`);
  for (const sub of newSubs) {
    assert.equal(sub.nodeId || '', '');
    assert.equal(sub.hostId || '', '');
    assert.equal(sub.conversationId || '', '');
    assert.equal(sub.playbookPath || '', '');
    assert.equal(sub.promptTemplate || '', '');
    assert.equal(sub.localPath || '', '');
    assert.equal(sub.hostProjectId || '', '');
    for (const m of sub.poolMembers || []) {
      assert.equal(m.nodeId || '', '');
      assert.equal(m.hostId || '', '');
      assert.equal(m.conversationId || '', '');
    }
  }

  // Remote sync baseline persisted via KV target
  const syncStore = db.getKv('factory_config_sync', {});
  assert.equal(syncStore[targetScope]?.latestSource, 'remote');
  assert.ok(syncStore[targetScope]?.lastImportedHash);
  assert.equal(syncStore[targetScope]?.latestHash, syncStore[targetScope]?.lastImportedHash);

  // Re-connect same scopeKey is idempotent and does not overwrite existing subscriptions
  const beforeSubsJson = JSON.stringify(savedCfg.subscriptions);
  const rAgain = await signedPost(srv, center, nodeA, '/v1/repos/connect', {
    repo: 'acme/factory-new',
    scopeKey: targetScope,
  });
  assert.equal(rAgain.status, 200);
  assert.equal(rAgain.body.alreadyConfigured, true);
  assert.equal(rAgain.body.connectResult.mode, 'existing');
  assert.equal(JSON.stringify(readJsonFile(cfgPath).subscriptions), beforeSubsJson);
});

test('POST /v1/repos/connect probe 401 fails closed; non-object JSON and 500 degrade safely to plain', async (t) => {
  const { srv, center, nodeA, cfgPath, ghStub } = await seedControlFixture(t);

  // 1. Default account stdout HTTP/1.1 401 fails closed and does NOT persist repo
  ghStub.setScenario({
    rules: [{ match: '/contents/factory/config.json', exitCode: 1, stdout: 'HTTP/1.1 401 Unauthorized\n{}', stderr: 'command failed' }],
  });
  assertErrorCode(
    await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/auth-fail-repo' }),
    401,
    'github_account_auth_failed'
  );
  assert.equal(readJsonFile(cfgPath).repos.some((r) => r.repo === 'acme/auth-fail-repo'), false);
  const eventsAfterFail = srv.events.getEventsSince({ sinceSeq: 0 }).events || [];
  assert.equal(eventsAfterFail.some((e) => e.type === 'scope_updated'), false);

  // 2. Non-plain-object JSON ("hello", null, []) degrades safely to plain with sanitized factoryProbeError
  for (const [idx, rawStdout] of ['"hello"', 'null', '[]'].entries()) {
    const slug = `acme/non-obj-${idx}`;
    ghStub.setScenario({
      rules: [{ match: '/contents/factory/config.json', exitCode: 0, stdout: rawStdout }],
    });
    const r = await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: slug });
    assert.equal(r.status, 200, `Expected 200 fallback for ${rawStdout}, got ${r.status}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.connectResult.mode, 'plain');
    assert.ok(r.body.connectResult.factoryProbeError.length > 0);
    assert.equal(r.body.connectResult.syncError, r.body.connectResult.factoryProbeError);
  }

  // 3. Non-404 HTTP 500 degrades to plain with sanitized factoryProbeError
  ghStub.setScenario({
    rules: [{ match: '/contents/factory/config.json', exitCode: 1, stderr: `gh: HTTP 500 api_key=secretval /Users/alice/tmp` }],
  });
  const r500 = await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/err-500-repo' });
  assert.equal(r500.status, 200);
  assert.equal(r500.body.connectResult.mode, 'plain');
  assert.ok(r500.body.connectResult.factoryProbeError.length > 0);
  assert.equal(r500.body.connectResult.factoryProbeError.includes('secretval'), false);
  assert.equal(r500.body.connectResult.factoryProbeError.includes('/Users/alice'), false);

  // 4. Remote probe 12s timeout degrades safely to plain with sanitized factoryProbeError and cleans timer
  ghStub.setScenario({
    rules: [{ match: '/contents/factory/config.json', sleepMs: 14_000, exitCode: 0, stdout: '{}' }],
  });
  const timeoutCountBefore = process.getActiveResourcesInfo().filter((k) => k === 'Timeout').length;
  const startTimeoutMs = Date.now();
  const rTimeout = await signedPost(srv, center, nodeA, '/v1/repos/connect', { repo: 'acme/probe-timeout-repo' });
  const elapsedTimeoutMs = Date.now() - startTimeoutMs;
  assert.equal(rTimeout.status, 200);
  assert.equal(rTimeout.body.connectResult.mode, 'plain');
  assert.ok(rTimeout.body.connectResult.factoryProbeError.toLowerCase().includes('timed out'));
  assert.ok(elapsedTimeoutMs >= 11_500 && elapsedTimeoutMs < 13_800, `Expected ~12s probe timeout, got ${elapsedTimeoutMs}ms`);
  const timeoutCountAfter = process.getActiveResourcesInfo().filter((k) => k === 'Timeout').length;
  assert.ok(timeoutCountAfter <= timeoutCountBefore, `Leaked timer handles after probe timeout: before=${timeoutCountBefore}, after=${timeoutCountAfter}`);
});
