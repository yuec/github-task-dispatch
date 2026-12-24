import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  bindConversation,
  createDefaultConfig,
  findSameRepoChannelBinding,
  findSameRepoControlSubscription,
  loadConfig,
  normalizeConfig,
  normalizePoolMember,
  normalizeRepoConfig,
  normalizeRepoSlug,
  normalizeSubscriptionConfig,
  removeGithubAccount,
  removeRepo,
  resolveScopedGithubAccount,
  saveConfig,
  selectActiveControlChannelSubs,
  upsertGithubAccount,
  upsertRepo,
  upsertSubscription,
} from '../src/shared/config.mjs';
import { runCli } from '../src/cli/run-cli.mjs';
import { closeSharedDb, DispatchDb, LATEST_SCHEMA_VERSION } from '../src/shared/db.mjs';
import {
  githubSecretKey,
  registerGithubAccount,
  resolveGithubAccountEnv,
  unregisterGithubAccount,
  verifyGithubCredentials,
} from '../src/shared/github-accounts.mjs';
import {
  assertValidScopeKey,
  buildScopeId,
  buildScopeKey,
  DEFAULT_GIT_HOST,
  DEFAULT_SCOPE_ACCOUNT_ID,
  normalizeGithubAccountId,
  normalizeScopeAccountId,
  normalizeScopeGitHost,
  parseScopeKey,
  resolveRepoClearTarget,
  resolveScopeComponents,
  resolveSubscriptionScopeKey,
  resolveTargetScopeFilter,
} from '../src/shared/scope-key.mjs';
import {
  detectWorkspaceRepo,
  findLocalRepoPath,
  parseGitRemoteUrl,
  rememberRepoLocalPath,
} from '../src/shared/workspace.mjs';

test('AC-1: scopeKey normalization, reversible parsing, case preservation, and forbidden character rejection', () => {
  assert.equal(DEFAULT_GIT_HOST, 'github.com');
  assert.equal(DEFAULT_SCOPE_ACCOUNT_ID, 'default');

  // 1. Standard github.com, missing/empty account -> 'default'
  assert.equal(buildScopeKey({ repo: 'Acme/Service' }), 'github.com|default|acme/service');
  assert.equal(buildScopeKey('', '', 'Acme/Service'), 'github.com|default|acme/service');

  // 2. Non-github.com GHE host, port, mixed case
  const gheScope = buildScopeKey({
    gitHost: 'GHE.Example.COM:8443',
    accountId: 'GHAcct:Work_1',
    repo: 'Platform/Core-API',
  });
  assert.equal(gheScope, 'ghe.example.com:8443|ghacct:work_1|platform/core-api');

  // 3. Reversible O(1) parsing roundtrip
  const parsed = parseScopeKey(gheScope);
  assert.deepEqual(parsed, {
    scopeKey: gheScope,
    gitHost: 'ghe.example.com:8443',
    accountId: 'ghacct:work_1',
    repo: 'platform/core-api',
    repoSlug: 'platform/core-api',
    isDefaultAccount: false,
  });
  assert.equal(buildScopeKey(parsed), gheScope);
  assert.equal(assertValidScopeKey('github.com|default|acme/app').isDefaultAccount, true);

  // 4. Deterministic scopeId differs across hosts & accounts without collisions
  assert.notEqual(
    buildScopeId('github.com|acct-a|acme/app'),
    buildScopeId('github.com|acct-b|acme/app')
  );
  assert.notEqual(
    buildScopeId('github.com|default|acme/app'),
    buildScopeId('ghe.example.com|default|acme/app')
  );

  // 5. Rejects forbidden chars: |, / in host/account, whitespace, control chars, U+00B7, .., protocol/path pollution
  const midDot = '\u00b7';
  for (const badHost of [
    'github.com|evil',
    'github.com/acme/app',
    'https://github.com',
    'http://ghe.example.com',
    'github.com?x=1',
    'github.com#frag',
    'user@github.com',
    'github com',
    ' github.com',
    'github.com\n',
    `git${midDot}hub.com`,
    'foo..bar',
    '-bad.host',
    'bad-.host',
    'ghe.test:0',
    'ghe.test:65536',
    'ghe.test:080',
  ]) {
    assert.equal(normalizeScopeGitHost(badHost, { allowEmpty: false }), '');
    assert.throws(() => buildScopeKey({ gitHost: badHost, repo: 'acme/app' }));
  }

  for (const badAcct of [
    'acct|1',
    'acct/1',
    'acct 1',
    ' acct',
    'acct\t1',
    'acct\x00',
    `acct${midDot}1`,
    'acct..1',
    '-leading-dash',
    'a'.repeat(65),
  ]) {
    assert.throws(() => normalizeScopeAccountId(badAcct));
    assert.throws(() => buildScopeKey({ accountId: badAcct, repo: 'acme/app' }));
  }

  for (const badRepo of [
    '',
    'single',
    'acme/app/extra',
    'acme/../app',
    '../app',
    'acme/.',
    'acme/app|x',
    `acme/app${midDot}1`,
    'acme/app\n',
    'acme/app name',
    'acme/app?x=1',
  ]) {
    assert.equal(normalizeRepoSlug(badRepo), '');
    assert.throws(() => buildScopeKey({ repo: badRepo }));
  }

  for (const badKey of [
    '',
    'github.com|default',
    'github.com|default|acme/app|extra',
    'GitHub.com|default|acme/app',
    'github.com|default|Acme/App',
    'github.com|DEFAULT|acme/app',
    ' github.com|default|acme/app',
    `github.com|default|acme/app${midDot}1`,
    'github.com|default|acme/../app',
  ]) {
    assert.equal(parseScopeKey(badKey), null);
    assert.throws(() => assertValidScopeKey(badKey));
  }
});

test('AC-2: explicitly setting githubAccountId to reserved "default" (any case) is rejected across all layers', async () => {
  for (const reserved of ['default', 'Default', 'DEFAULT', ' default ']) {
    assert.throws(() => normalizeGithubAccountId(reserved), /reserved/i);
    assert.throws(() => normalizeRepoConfig({ repo: 'acme/app', githubAccountId: reserved }), /reserved/i);
    assert.throws(
      () => normalizeSubscriptionConfig({ repo: 'acme/app', unit: 'Worker', githubAccountId: reserved }),
      /reserved/i
    );
    assert.throws(() => normalizePoolMember({ unit: 'Worker-A', githubAccountId: reserved }), /reserved/i);
    assert.throws(
      () => upsertRepo(createDefaultConfig(), { repo: 'acme/app', githubAccountId: reserved }),
      /reserved/i
    );
    assert.throws(
      () => upsertGithubAccount(createDefaultConfig(), { id: reserved, source: 'token', login: 'alice' }),
      /reserved/i
    );
    assert.throws(
      () => normalizeConfig({ repos: [{ repo: 'acme/app', githubAccountId: reserved }] }),
      /reserved/i
    );
    assert.throws(() => githubSecretKey(reserved), /reserved/i);
    assert.throws(() => unregisterGithubAccount(createDefaultConfig(), reserved), /reserved/i);
    await assert.rejects(
      () => resolveGithubAccountEnv(createDefaultConfig(), reserved),
      (err) => err?.code === 'github_account_auth_failed' && /reserved/i.test(err.message)
    );
    await assert.rejects(
      () => registerGithubAccount(createDefaultConfig(), { id: reserved, source: 'token', token: 'tok' }),
      /reserved/i
    );
    await assert.rejects(
      () => verifyGithubCredentials({ token: 'tok', accountId: reserved }),
      /reserved/i
    );
  }
  for (const reservedStrict of ['default', 'Default', 'DEFAULT']) {
    assert.throws(() => normalizeScopeAccountId(reservedStrict), /reserved/i);
    assert.throws(() => buildScopeKey({ accountId: reservedStrict, repo: 'acme/app' }), /reserved/i);
  }

  // Unbound internal normalization still uses 'default' cleanly
  const unbound = normalizeRepoConfig({ repo: 'Acme/App', githubAccountId: '' });
  assert.equal(unbound.accountId, 'default');
  assert.equal(unbound.githubAccountId, '');
  assert.equal(unbound.scopeKey, 'github.com|default|acme/app');
  assert.equal(unbound.repo, 'Acme/App');
});

test('AC-3: dual accounts & multi-host repos coexist cleanly in config, upsertRepo, removeRepo, and Control channel selection', () => {
  // 1. normalizeRepoConfig & normalizeSubscriptionConfig produce scopeKey/gitHost/accountId and preserve explicit IDs
  const rA = normalizeRepoConfig({
    repo: 'Acme/App',
    githubAccountId: 'ghacct:a',
    localPath: '/ws/a',
    githubProject: { enabled: true, number: 11, projectId: 'PVT_A' },
  });
  const rB = normalizeRepoConfig({
    repo: 'Acme/App',
    githubAccountId: 'ghacct:b',
    localPath: '/ws/b',
  });
  const rGhe = normalizeRepoConfig({
    repo: 'https://ghe.internal.test:8443/Acme/App.git',
    githubAccountId: 'ghacct:a',
    localPath: '/ws/ghe',
  });
  const rExplicitId = normalizeRepoConfig({
    id: 'repo:custom-explicit',
    repo: 'Acme/App',
    githubAccountId: 'ghacct:c',
  });

  assert.equal(rA.scopeKey, 'github.com|ghacct:a|acme/app');
  assert.equal(rA.id, 'repo:github.com|ghacct:a|acme/app');
  assert.equal(rA.repo, 'Acme/App');
  assert.equal(rB.scopeKey, 'github.com|ghacct:b|acme/app');
  assert.equal(rGhe.scopeKey, 'ghe.internal.test:8443|ghacct:a|acme/app');
  assert.equal(rGhe.gitHost, 'ghe.internal.test:8443');
  assert.equal(rGhe.repo, 'Acme/App');
  assert.equal(rExplicitId.id, 'repo:custom-explicit');

  const sA = normalizeSubscriptionConfig({
    repo: 'Acme/App',
    githubAccountId: 'ghacct:a',
    unit: 'Control',
    role: 'control',
    humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-1', channelId: 'C_A' },
  });
  const sB = normalizeSubscriptionConfig({
    repo: 'Acme/App',
    githubAccountId: 'ghacct:b',
    unit: 'Control',
    role: 'control',
    humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-2', channelId: 'C_B' },
  });
  assert.equal(sA.scopeKey, 'github.com|ghacct:a|acme/app');
  assert.equal(sB.scopeKey, 'github.com|ghacct:b|acme/app');
  assert.notEqual(sA.id, sB.id);
  assert.ok(sA.id.startsWith('sub:'));
  assert.ok(sA.id.endsWith(':control'));

  // 2. normalizeConfig keeps distinct scopes without overwriting and rejects duplicate scopeKey/id
  let cfg = normalizeConfig({ repos: [rA, rB, rGhe] });
  assert.equal(cfg.repos.length, 3);
  assert.deepEqual(
    cfg.repos.map((r) => r.scopeKey),
    [rA.scopeKey, rB.scopeKey, rGhe.scopeKey]
  );
  // Idempotent re-normalization
  assert.equal(normalizeConfig(cfg).repos.length, 3);
  assert.throws(
    () =>
      normalizeConfig({
        repos: [
          { repo: 'acme/app', githubAccountId: 'ghacct:a' },
          { repo: 'Acme/App', githubAccountId: 'ghacct:a' },
        ],
      }),
    /Duplicate repository scopeKey/i
  );

  // 3. upsertRepo updates by scopeKey or explicit id, preserves githubProject, and rejects ambiguous bare update
  cfg = upsertRepo(cfg, {
    repo: 'acme/app',
    githubAccountId: 'ghacct:a',
    localPath: '/ws/a-updated',
  }).config;
  assert.equal(cfg.repos.length, 3);
  const updatedA = cfg.repos.find((r) => r.scopeKey === rA.scopeKey);
  assert.equal(updatedA.localPath, '/ws/a-updated');
  assert.equal(updatedA.githubProject.enabled, true);
  assert.equal(updatedA.githubProject.number, 11);

  assert.throws(
    () => upsertRepo(cfg, { repo: 'acme/app', localPath: '/ws/ambiguous' }),
    /Ambiguous repository/i
  );

  // 4. upsertSubscription allows separate Control roles & Slack channels across distinct scopeKeys
  cfg = upsertSubscription(cfg, sA).config;
  cfg = upsertSubscription(cfg, sB).config;
  cfg = upsertSubscription(cfg, {
    repo: 'acme/app',
    gitHost: 'ghe.internal.test:8443',
    githubAccountId: 'ghacct:a',
    unit: 'Worker',
    role: 'worker',
  }).config;
  assert.equal(cfg.subscriptions.length, 3);

  // Same scopeKey still forbids a second Control subscription
  assert.throws(
    () =>
      upsertSubscription(cfg, {
        repo: 'acme/app',
        githubAccountId: 'ghacct:a',
        unit: 'Control2',
        role: 'control',
      }),
    /同一仓库仅支持一个 Control 角色/
  );

  // 5. selectActiveControlChannelSubs returns both scopes in order and filters BEFORE deduplicating
  const activeAll = selectActiveControlChannelSubs(cfg);
  assert.deepEqual(
    activeAll.map((s) => s.scopeKey),
    [sA.scopeKey, sB.scopeKey]
  );
  const activeAcct2 = selectActiveControlChannelSubs(cfg, { accountId: 'slack-2' });
  assert.deepEqual(
    activeAcct2.map((s) => s.id),
    [sB.id]
  );
  const activeScopeB = selectActiveControlChannelSubs(cfg, { scopeKey: sB.scopeKey });
  assert.deepEqual(
    activeScopeB.map((s) => s.id),
    [sB.id]
  );

  // findSameRepoControlSubscription & findSameRepoChannelBinding match by scopeKey accurately
  assert.equal(
    findSameRepoControlSubscription(cfg, { scopeKey: sB.scopeKey })?.id,
    sB.id
  );
  assert.equal(
    findSameRepoChannelBinding(cfg, { repo: 'acme/app', githubAccountId: 'ghacct:b' })?.id,
    sB.id
  );
  assert.equal(
    selectActiveControlChannelSubs(cfg, { repo: 'https://ghe.internal.test:8443/acme/app.git' }).length,
    0
  );
  assert.equal(
    selectActiveControlChannelSubs(cfg, { scopeKey: sA.scopeKey, repo: 'https://ghe.internal.test:8443/acme/app.git' }).length,
    0
  );
  assert.equal(
    selectActiveControlChannelSubs(cfg, { repo: 'https://github.com/acme/app.git' }).length,
    2
  );
  assert.equal(
    findSameRepoControlSubscription(cfg, { repo: 'https://ghe.internal.test:8443/acme/app.git' })?.id,
    undefined
  );
  assert.equal(
    findSameRepoChannelBinding(cfg, { repo: 'https://ghe.internal.test:8443/acme/app.git' })?.id,
    undefined
  );

  // 6. removeRepo fails closed on ambiguous bare repo, and deletes exact scopeKey without touching siblings
  assert.throws(() => removeRepo(cfg, 'acme/app'), /Ambiguous repository/i);
  assert.throws(() => removeRepo(cfg, 'repo:acme/app'), /Ambiguous repository/i);

  const afterRemoveA = removeRepo(cfg, rA.scopeKey);
  assert.equal(afterRemoveA.removed, true);
  assert.equal(afterRemoveA.removedScopeKey, rA.scopeKey);
  assert.deepEqual(
    afterRemoveA.config.repos.map((r) => r.scopeKey),
    [rB.scopeKey, rGhe.scopeKey]
  );
  assert.deepEqual(
    afterRemoveA.config.subscriptions.map((s) => s.scopeKey),
    [sB.scopeKey, rGhe.scopeKey]
  );
});

test('AC-4: workspace.mjs parseGitRemoteUrl, detectWorkspaceRepo, and findLocalRepoPath support arbitrary compliant Git hosts', async () => {
  assert.deepEqual(parseGitRemoteUrl('git@github.com:acme/app.git'), {
    gitHost: 'github.com',
    repo: 'acme/app',
  });
  assert.deepEqual(parseGitRemoteUrl('git@ghe.example.com:Acme/Service.git'), {
    gitHost: 'ghe.example.com',
    repo: 'Acme/Service',
  });
  assert.deepEqual(parseGitRemoteUrl('ssh://git@github.com/acme/app.git'), {
    gitHost: 'github.com',
    repo: 'acme/app',
  });
  assert.deepEqual(parseGitRemoteUrl('ssh://git@ghe.example.com:2222/Acme/Service.git'), {
    gitHost: 'ghe.example.com:2222',
    repo: 'Acme/Service',
  });
  assert.deepEqual(parseGitRemoteUrl('https://github.com/acme/app.git'), {
    gitHost: 'github.com',
    repo: 'acme/app',
  });
  assert.deepEqual(parseGitRemoteUrl('https://git.internal.corp:8443/Platform/Core.git'), {
    gitHost: 'git.internal.corp:8443',
    repo: 'Platform/Core',
  });
  assert.deepEqual(parseGitRemoteUrl('https://git.internal.corp/Platform/Core'), {
    gitHost: 'git.internal.corp',
    repo: 'Platform/Core',
  });

  // Invalid / traversal / polluted URLs return null
  for (const badUrl of [
    '',
    'not-a-url',
    'file:///tmp/acme/app.git',
    'ftp://github.com/acme/app.git',
    'https://token@github.com/acme/app.git',
    'https://github.com/acme/app.git?foo=bar',
    'https://github.com/acme/app.git#sec',
    'https://github.com/acme/app/issues/1',
    'https://github.com/acme/../app.git',
    'git@github.com:../app.git',
    'ssh://git@ghe.example.com/acme/../app.git',
    'https://-bad.host/acme/app.git',
    'https://foo..bar/acme/app.git',
    'https://ghe.example.com:99999/acme/app.git',
    'https://github.com/acme|bad/app.git',
    'https://github.com/acme/app\u00b71.git',
  ]) {
    assert.equal(parseGitRemoteUrl(badUrl), null, `Expected null for ${badUrl}`);
  }

  // Real local checkout detection & gitHost-scoped BFS discovery
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-ghe-ws-'));
  try {
    const gheDir = path.join(dir, 'ghe-copy', 'acme', 'app');
    const ghDir = path.join(dir, 'gh-copy', 'acme', 'app');
    fs.mkdirSync(path.join(gheDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(ghDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(gheDir, '.git', 'config'),
      '[remote "origin"]\n\turl = ssh://git@ghe.example.com:2222/Acme/App.git\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(ghDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/Acme/App.git\n',
      'utf8'
    );

    const detected = await detectWorkspaceRepo(gheDir);
    assert.equal(detected?.gitHost, 'ghe.example.com:2222');
    assert.equal(detected?.repo, 'Acme/App');

    assert.equal(
      findLocalRepoPath('acme/app', {
        searchRoots: [path.join(dir, 'gh-copy'), path.join(dir, 'ghe-copy')],
        gitHost: 'ghe.example.com:2222',
      }),
      gheDir
    );
    assert.equal(
      findLocalRepoPath('acme/app', {
        searchRoots: [path.join(dir, 'ghe-copy'), path.join(dir, 'gh-copy')],
        gitHost: 'github.com',
      }),
      ghDir
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-5: Slice 0A does not bump dispatch.db LATEST_SCHEMA_VERSION beyond 7', () => {
  assert.equal(LATEST_SCHEMA_VERSION, 7);
});

test('Rework regressions: fail-closed scopeKey filters, resolveSubscriptionScopeKey, remote URL trailing slash & http rejection', () => {
  // 1. selectActiveControlChannelSubs & resolveTargetScopeFilter fail closed on invalid scopeKey or invalid repo
  let cfg = createDefaultConfig();
  cfg = upsertSubscription(cfg, {
    repo: 'acme/app',
    unit: 'Control',
    role: 'control',
    humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-1', channelId: 'C_1' },
  }).config;

  assert.throws(() => selectActiveControlChannelSubs(cfg, { scopeKey: 'INVALID_SCOPE_KEY' }), /Invalid scopeKey/i);
  assert.throws(
    () => selectActiveControlChannelSubs(cfg, { scopeKey: 'INVALID_SCOPE_KEY', repo: 'acme/app' }),
    /Invalid scopeKey/i
  );
  assert.deepEqual(selectActiveControlChannelSubs(cfg, { repo: 'INVALID_REPO' }), []);
  assert.deepEqual(
    selectActiveControlChannelSubs(cfg, {
      scopeKey: 'github.com|default|acme/app',
      repo: 'github.com|ghacct:other|acme/app',
    }),
    []
  );
  assert.throws(() => resolveTargetScopeFilter({ scopeKey: 'INVALID', repo: 'acme/app' }), /Invalid scopeKey/i);
  assert.throws(
    () => findSameRepoControlSubscription(cfg, { scopeKey: 'INVALID', repo: 'acme/app' }),
    /Invalid scopeKey/i
  );
  assert.throws(
    () => findSameRepoChannelBinding(cfg, { scopeKey: 'INVALID', repo: 'acme/app' }),
    /Invalid scopeKey/i
  );

  // 2. resolveSubscriptionScopeKey fails closed on invalid input / reserved 'default' and preserves remote URL host
  assert.equal(resolveSubscriptionScopeKey({ repo: 'acme/app', githubAccountId: 'bad|id' }), '');
  assert.equal(resolveSubscriptionScopeKey({ repo: 'acme/app', githubAccountId: 'default' }), '');
  assert.equal(resolveSubscriptionScopeKey({ repo: 'acme/app', githubAccountId: 'Default' }), '');
  assert.equal(resolveSubscriptionScopeKey({ scopeKey: 'INVALID', repo: 'acme/app' }), '');
  assert.equal(
    resolveSubscriptionScopeKey({ repo: 'https://ghe.example.com/Acme/App.git' }),
    'ghe.example.com|default|acme/app'
  );
  assert.equal(
    resolveSubscriptionScopeKey({
      scopeKey: 'github.com|ghacct:a|acme/app',
      repo: 'acme/app',
      githubAccountId: 'ghacct:b',
    }),
    'github.com|ghacct:a|acme/app'
  );

  // 3. resolveScopeComponents rejects uppercase DEFAULT/Default even with default scopeKey
  assert.throws(
    () => resolveScopeComponents({ scopeKey: 'github.com|default|acme/app', accountId: 'DEFAULT' }),
    /reserved/i
  );
  assert.throws(
    () => resolveScopeComponents({ scopeKey: 'github.com|default|acme/app', accountId: 'Default' }),
    /reserved/i
  );
  assert.equal(
    resolveScopeComponents({ scopeKey: 'github.com|default|acme/app', accountId: 'default' })?.githubAccountId,
    ''
  );

  // 4. parseGitRemoteUrl strips trailing slash before .git and rejects plaintext http://
  assert.deepEqual(parseGitRemoteUrl('https://github.com/acme/app.git/'), {
    gitHost: 'github.com',
    repo: 'acme/app',
  });
  assert.deepEqual(parseGitRemoteUrl('git@github.com:acme/app.git/'), {
    gitHost: 'github.com',
    repo: 'acme/app',
  });
  assert.equal(parseGitRemoteUrl('http://github.com/acme/app.git'), null);
  assert.equal(parseGitRemoteUrl('http://ghe.example.com/acme/app.git'), null);
  assert.equal(normalizeRepoSlug('http://github.com/acme/app.git'), '');
});

test('Rework regressions: findLocalRepoPath rejects invalid gitHost and removeRepo prevents cross-host & cross-scope deletion', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rework-ws-'));
  try {
    const ghDir = path.join(dir, 'gh', 'acme', 'app');
    const gheDir = path.join(dir, 'ghe', 'acme', 'app');
    fs.mkdirSync(path.join(ghDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(gheDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(ghDir, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/app.git\n');
    fs.writeFileSync(
      path.join(gheDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://ghe.example.com/acme/app.git\n'
    );

    assert.equal(findLocalRepoPath('acme/app', { searchRoots: [dir], gitHost: 'ghe|bad' }), '');
    assert.equal(findLocalRepoPath('acme/app', { searchRoots: [dir], gitHost: 'https://ghe.example.com' }), '');
    assert.equal(findLocalRepoPath('acme/app', { searchRoots: [dir], gitHost: '   ' }), '');

    const db = new DispatchDb(path.join(dir, 'test.db'));
    try {
      rememberRepoLocalPath(db, 'acme/app', ghDir);
      assert.equal(
        findLocalRepoPath('acme/app', { db, searchRoots: [path.join(dir, 'ghe')], gitHost: 'ghe.example.com' }),
        gheDir
      );
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // removeRepo cross-host URL safety & cross-scope subscription safety
  let cfg = normalizeConfig({
    repos: [{ repo: 'acme/app', gitHost: 'ghe.example.com' }],
    subscriptions: [
      { repo: 'acme/app', gitHost: 'ghe.example.com', unit: 'WorkerGhe' },
      { repo: 'acme/app', githubAccountId: 'ghacct:b', unit: 'WorkerB' },
    ],
  });
  const wrongHostRemove = removeRepo(cfg, 'https://github.com/acme/app.git');
  assert.equal(wrongHostRemove.removed, false);
  assert.equal(wrongHostRemove.config.repos.length, 1);

  const exactHostRemove = removeRepo(cfg, 'https://ghe.example.com/acme/app.git');
  assert.equal(exactHostRemove.removed, true);
  assert.equal(exactHostRemove.removedScopeKey, 'ghe.example.com|default|acme/app');
  assert.deepEqual(
    exactHostRemove.config.subscriptions.map((s) => s.scopeKey),
    ['github.com|ghacct:b|acme/app']
  );
});

test('Rework regressions: removeGithubAccount unbind checks duplicate scopeKey, preserves sub overrides, and bindConversation isolates scopeKey', () => {
  let cfg = createDefaultConfig();
  cfg = upsertGithubAccount(cfg, { id: 'ghacct:a', login: 'alice', source: 'token', host: 'github.com' }).config;
  cfg = upsertGithubAccount(cfg, { id: 'ghacct:b', login: 'bob', source: 'token', host: 'github.com' }).config;

  // 1. Unbinding when a default scope already exists must fail closed instead of producing duplicate scopeKeys
  const conflictCfg = normalizeConfig({
    ...cfg,
    repos: [
      { repo: 'acme/app', githubAccountId: 'ghacct:a' },
      { repo: 'acme/app', githubAccountId: '' },
    ],
  });
  assert.throws(
    () => removeGithubAccount(conflictCfg, 'ghacct:a', { unbind: true }),
    /Conflicting duplicate repository scopeKey/i
  );

  // 2. Unbinding preserves subscription githubAccountId pointing to another account & normalizes poolMembers case-insensitively
  let subOverrideCfg = normalizeConfig({
    ...cfg,
    repos: [{ repo: 'acme/app', githubAccountId: 'ghacct:a' }],
    subscriptions: [
      {
        scopeKey: 'github.com|ghacct:a|acme/app',
        repo: 'acme/app',
        unit: 'Worker',
        routeMode: 'pool',
        githubAccountId: 'ghacct:b',
        poolMembers: [
          { unit: 'W1', githubAccountId: 'GHAcct:A' },
          { unit: 'W2', githubAccountId: 'ghacct:b' },
        ],
      },
    ],
  });
  const afterUnbind = removeGithubAccount(subOverrideCfg, 'ghacct:a', { unbind: true });
  assert.equal(afterUnbind.removed, true);
  assert.equal(afterUnbind.config.repos[0].scopeKey, 'github.com|default|acme/app');
  assert.equal(afterUnbind.config.subscriptions[0].scopeKey, 'github.com|default|acme/app');
  assert.equal(afterUnbind.config.subscriptions[0].githubAccountId, 'ghacct:b');
  assert.equal(afterUnbind.config.subscriptions[0].poolMembers[0].githubAccountId, '');
  assert.equal(afterUnbind.config.subscriptions[0].poolMembers[1].githubAccountId, 'ghacct:b');
  assert.equal(normalizeConfig(afterUnbind.config).repos.length, 1);

  // 3. bindConversation never mutates sibling scope hostProjectId when target scope repo is absent
  const bindCfg = normalizeConfig({
    ...cfg,
    repos: [{ repo: 'acme/app', githubAccountId: 'ghacct:b', hostProjectId: 'proj-b' }],
    subscriptions: [{ repo: 'acme/app', githubAccountId: 'ghacct:a', unit: 'Worker', role: 'worker' }],
  });
  const subAId = bindCfg.subscriptions[0].id;
  const bound = bindConversation(bindCfg, {
    subscriptionId: subAId,
    conversationId: 'conv-123',
    hostProjectId: 'proj-a',
  });
  assert.equal(bound.config.repos[0].hostProjectId, 'proj-b');
});

test('Rework regressions: CLI repo upsert/remove honors --scope-key, --id, and --git-host', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-cli-scope-'));
  const cfgPath = path.join(dir, 'config.json');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  const env = { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dir, GITHUB_TASK_DISPATCH_GH_BIN: '/nonexistent/gh' };
  try {
    let cfg = createDefaultConfig();
    cfg = upsertGithubAccount(cfg, { id: 'ghacct:a', login: 'alice', source: 'token', host: 'github.com' }).config;
    cfg = upsertGithubAccount(cfg, { id: 'ghacct:b', login: 'bob', source: 'token', host: 'github.com' }).config;
    cfg = upsertRepo(cfg, { repo: 'acme/app', githubAccountId: 'ghacct:a', alias: 'a-old' }).config;
    cfg = upsertRepo(cfg, { repo: 'acme/app', githubAccountId: 'ghacct:b', alias: 'b-old' }).config;
    saveConfig(cfg, cfgPath);

    // Ambiguous bare --clear-github-account fails closed with --scope-key / --id hint
    await assert.rejects(
      () =>
        runCli(['repo', 'upsert', '--repo', 'acme/app', '--clear-github-account'], {
          configPath: cfgPath,
          env,
        }),
      /specify --scope-key or --id/i
    );

    // --scope-key disambiguates alias update
    const resScope = await runCli(
      ['repo', 'upsert', '--repo', 'acme/app', '--scope-key', 'github.com|ghacct:a|acme/app', '--alias', 'alpha'],
      { configPath: cfgPath, env }
    );
    assert.equal(resScope.data.repo.alias, 'alpha');
    assert.equal(loadConfig(cfgPath).repos.find((r) => r.accountId === 'ghacct:b')?.alias, 'b-old');

    // --id disambiguates alias update
    const resId = await runCli(
      ['repo', 'upsert', '--repo', 'acme/app', '--id', 'repo:github.com|ghacct:b|acme/app', '--alias', 'beta'],
      { configPath: cfgPath, env }
    );
    assert.equal(resId.data.repo.alias, 'beta');

    // --git-host creates distinct GHE scope
    const resHost = await runCli(
      ['repo', 'upsert', '--repo', 'acme/app', '--git-host', 'ghe.example.com', '--alias', 'ghe-app'],
      { configPath: cfgPath, env }
    );
    assert.equal(resHost.data.repo.scopeKey, 'ghe.example.com|default|acme/app');

    // --scope-key + --clear-github-account unbinds only ghacct:a
    const resClear = await runCli(
      ['repo', 'upsert', '--repo', 'acme/app', '--scope-key', 'github.com|ghacct:a|acme/app', '--clear-github-account'],
      { configPath: cfgPath, env }
    );
    assert.equal(resClear.data.repo.scopeKey, 'github.com|default|acme/app');
    assert.equal(resClear.data.repo.id, 'repo:github.com|default|acme/app');
    assert.equal(loadConfig(cfgPath).repos.length, 3);

    // --clear-github-account + --scope-key rejects invalid --repo instead of ignoring it
    await assert.rejects(
      () =>
        runCli(
          ['repo', 'upsert', '--repo', 'INVALID', '--scope-key', 'ghe.example.com|default|acme/app', '--clear-github-account'],
          { configPath: cfgPath, env }
        ),
      /Invalid repository slug/i
    );

    // Invalid --scope-key or --git-host fails closed
    await assert.rejects(
      () =>
        runCli(['repo', 'upsert', '--repo', 'BAD_SCOPE', '--scope-key', 'BAD_SCOPE'], {
          configPath: cfgPath,
          env,
        }),
      /Invalid scopeKey/i
    );

    // repo remove --scope-key deletes only targeted scope and forwards configPath even when outside dataDir
    const customCfgPath = path.join(dir, 'custom-config.json');
    fs.copyFileSync(cfgPath, customCfgPath);
    const resRemove = await runCli(
      ['repo', 'remove', '--scope-key', 'github.com|ghacct:b|acme/app'],
      { configPath: customCfgPath, env }
    );
    assert.equal(resRemove.data.removed, true);
    assert.deepEqual(
      loadConfig(customCfgPath).repos.map((r) => r.scopeKey),
      ['github.com|default|acme/app', 'ghe.example.com|default|acme/app']
    );
    assert.equal(loadConfig(cfgPath).repos.length, 3);
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Rework e2 regressions: resolveScopedGithubAccount isolation, upsertSubscription override repo creation, remote URL host & conflict rejection', () => {
  // 1. resolveScopedGithubAccount never leaks across scopes or hosts
  let cfg = createDefaultConfig();
  cfg = upsertGithubAccount(cfg, { id: 'ghacct:work', login: 'work', source: 'token', host: 'github.com' }).config;
  cfg = upsertGithubAccount(cfg, { id: 'ghacct:ghe', login: 'ghe', source: 'token', host: 'ghe.example.com' }).config;
  cfg = upsertRepo(cfg, { repo: 'acme/app', githubAccountId: 'ghacct:work' }).config;

  assert.equal(
    resolveScopedGithubAccount(cfg, {
      subscription: {
        repo: 'acme/app',
        scopeKey: 'ghe.example.com|default|acme/app',
        gitHost: 'ghe.example.com',
        accountId: 'default',
        githubAccountId: '',
      },
    }),
    null
  );
  assert.equal(
    resolveScopedGithubAccount(cfg, {
      repo: 'acme/app',
      subscription: {
        repo: 'acme/app',
        scopeKey: 'ghe.example.com|default|acme/app',
        gitHost: 'ghe.example.com',
        accountId: 'default',
        githubAccountId: '',
      },
    }),
    null
  );
  assert.equal(resolveScopedGithubAccount(cfg, { repo: 'https://ghe.example.com/acme/app.git' }), null);

  cfg = upsertRepo(cfg, { repo: 'https://ghe.example.com/acme/app.git', githubAccountId: 'ghacct:ghe' }).config;
  assert.equal(resolveScopedGithubAccount(cfg, { repo: 'https://ghe.example.com/acme/app.git' })?.id, 'ghacct:ghe');

  // 2. upsertSubscription creates missing repo using scope accountId (not subscription override) and detects remote URL host
  let subCfg = upsertSubscription(createDefaultConfig(), {
    repo: 'acme/app',
    scopeKey: 'github.com|ghacct:a|acme/app',
    githubAccountId: 'ghacct:b',
    unit: 'Worker',
    role: 'worker',
  }).config;
  assert.equal(subCfg.repos.length, 1);
  assert.equal(subCfg.repos[0].scopeKey, 'github.com|ghacct:a|acme/app');
  assert.equal(subCfg.repos[0].githubAccountId, 'ghacct:a');
  assert.equal(subCfg.subscriptions[0].githubAccountId, 'ghacct:b');

  subCfg = upsertSubscription(subCfg, {
    repo: 'acme/app',
    scopeKey: 'github.com|default|acme/app',
    githubAccountId: 'ghacct:b',
    unit: 'Planner',
    role: 'planner',
  }).config;
  const defaultRepo = subCfg.repos.find((r) => r.scopeKey === 'github.com|default|acme/app');
  assert.equal(defaultRepo?.githubAccountId, '');
  assert.equal(defaultRepo?.accountId, 'default');

  subCfg = upsertSubscription(subCfg, {
    repo: 'https://ghe.example.com/acme/app.git',
    unit: 'Worker',
    role: 'worker',
  }).config;
  assert.ok(subCfg.repos.some((r) => r.scopeKey === 'ghe.example.com|default|acme/app'));

  // 3. resolveTargetScopeFilter & resolveScopeComponents reject conflicting host/repo/accountId
  assert.throws(
    () => resolveTargetScopeFilter({ gitHost: 'ghe.example.com', repo: 'https://github.com/acme/app.git' }),
    /Conflicting gitHost/i
  );
  assert.throws(
    () => resolveTargetScopeFilter({ scopeKey: 'github.com|default|acme/app', repo: 'other/repo' }),
    /conflicts with scopeKey/i
  );
  assert.throws(
    () => resolveTargetScopeFilter({ scopeKey: 'github.com|default|acme/app', repo: 'https://ghe.example.com/acme/app.git' }),
    /conflicts with scopeKey/i
  );
  assert.throws(
    () => resolveTargetScopeFilter({ scopeKey: 'github.com|default|acme/app', gitHost: 'ghe.example.com' }),
    /conflicts with scopeKey/i
  );
  assert.throws(
    () => resolveTargetScopeFilter({ scopeKey: 'github.com|default|acme/app', githubAccountId: 'ghacct:a' }),
    /conflicts with scopeKey/i
  );
  assert.throws(
    () =>
      resolveScopeComponents({
        scopeKey: 'github.com|ghacct:a|acme/app',
        repo: 'https://ghe.example.com/acme/app.git',
      }),
    /conflicts with scopeKey/i
  );
  assert.throws(
    () => resolveScopeComponents({ scopeKey: 'github.com|ghacct:a|acme/app', accountId: 'default' }),
    /reserved/i
  );

  // 4. resolveSubscriptionScopeKey validates host conflicts & reserved 'default' even when sub.scopeKey is set
  assert.equal(
    resolveSubscriptionScopeKey({
      scopeKey: 'github.com|ghacct:a|acme/app',
      gitHost: 'ghe.example.com',
      repo: 'acme/app',
    }),
    ''
  );
  assert.equal(
    resolveSubscriptionScopeKey({
      scopeKey: 'github.com|ghacct:a|acme/app',
      repo: 'https://ghe.example.com/acme/app.git',
    }),
    ''
  );
  assert.equal(
    resolveSubscriptionScopeKey({
      scopeKey: 'github.com|ghacct:a|acme/app',
      repo: 'acme/app',
      githubAccountId: 'default',
    }),
    ''
  );
  assert.equal(
    resolveSubscriptionScopeKey({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      accountId: 'DEFAULT',
    }),
    ''
  );
  assert.equal(
    resolveSubscriptionScopeKey({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      accountId: 'default',
      githubAccountId: '',
    }),
    'github.com|default|acme/app'
  );

  // 5. parseGitRemoteUrl rejects standalone /.git path segment, and findLocalRepoPath preserves remote URL host
  assert.equal(parseGitRemoteUrl('https://github.com/acme/app/.git'), null);
  assert.equal(parseGitRemoteUrl('git@github.com:acme/app/.git'), null);
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-e2-ws-'));
  try {
    const ghOnly = path.join(wsDir, 'gh', 'acme', 'app');
    const gheCopy = path.join(wsDir, 'ghe', 'acme', 'app');
    fs.mkdirSync(path.join(ghOnly, '.git'), { recursive: true });
    fs.mkdirSync(path.join(gheCopy, '.git'), { recursive: true });
    fs.writeFileSync(path.join(ghOnly, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/app.git\n');
    fs.writeFileSync(path.join(gheCopy, '.git', 'config'), '[remote "origin"]\n\turl = https://ghe.example.com/acme/app.git\n');

    assert.equal(
      findLocalRepoPath('https://ghe.example.com/acme/app.git', { searchRoots: [path.join(wsDir, 'gh')] }),
      ''
    );
    assert.equal(
      findLocalRepoPath('https://ghe.example.com/acme/app.git', { searchRoots: [wsDir] }),
      gheCopy
    );
    assert.equal(
      findLocalRepoPath('https://ghe.example.com/acme/app.git', { searchRoots: [wsDir], gitHost: 'github.com' }),
      ''
    );
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Rework e3 regressions: findScopedRepoForAccount subObj validation, resolveRepoClearTarget invalid gitHost, and resolveScopeComponents null/conflict checks', () => {
  let cfg = createDefaultConfig();
  cfg = upsertGithubAccount(cfg, { id: 'ghacct:work', login: 'work', source: 'token', host: 'github.com' }).config;
  cfg = upsertRepo(cfg, { id: 'custom-gh', repo: 'acme/app', githubAccountId: 'ghacct:work' }).config;

  // P1a, P1b, P1c, P1g: remote URL repo must still validate subObj.gitHost, subObj.repo, and reject invalid subObj.gitHost
  assert.equal(
    resolveScopedGithubAccount(cfg, {
      repo: 'https://github.com/acme/app.git',
      subscription: { repo: 'acme/app', gitHost: 'ghe.example.com', githubAccountId: '' },
    }),
    null
  );
  assert.equal(
    resolveScopedGithubAccount(cfg, {
      repo: 'https://github.com/acme/app.git',
      subscription: { repo: 'https://ghe.example.com/acme/app.git', githubAccountId: '' },
    }),
    null
  );
  assert.equal(
    resolveScopedGithubAccount(cfg, {
      repo: 'https://github.com/acme/app.git',
      subscription: { repo: 'other/repo', githubAccountId: '' },
    }),
    null
  );
  assert.equal(
    resolveScopedGithubAccount(cfg, {
      repo: 'https://github.com/acme/app.git',
      subscription: { repo: 'acme/app', gitHost: 'bad|host', githubAccountId: '' },
    }),
    null
  );

  // P1e, P1f: custom id, explicit scopeKey, and repo:<scopeKey> lookups must still enforce subObj scopeKey compatibility
  assert.equal(
    resolveScopedGithubAccount(cfg, {
      repo: 'custom-gh',
      subscription: { repo: 'acme/app', scopeKey: 'ghe.example.com|default|acme/app', githubAccountId: '' },
    }),
    null
  );
  assert.equal(
    resolveScopedGithubAccount(cfg, {
      repo: 'github.com|ghacct:work|acme/app',
      subscription: { repo: 'acme/app', scopeKey: 'ghe.example.com|default|acme/app', githubAccountId: '' },
    }),
    null
  );
  assert.equal(
    resolveScopedGithubAccount(cfg, {
      repo: 'repo:github.com|ghacct:work|acme/app',
      subscription: { repo: 'acme/app', scopeKey: 'ghe.example.com|default|acme/app', githubAccountId: '' },
    }),
    null
  );

  // Positive cases: compatible explicit scopeKey & single-host unbound subscription fallback
  assert.equal(
    resolveScopedGithubAccount(cfg, {
      repo: 'custom-gh',
      subscription: { repo: 'acme/app', scopeKey: 'github.com|ghacct:work|acme/app', githubAccountId: '' },
    })?.id,
    'ghacct:work'
  );
  assert.equal(
    resolveScopedGithubAccount(cfg, {
      repo: 'https://github.com/acme/app.git',
      subscription: { repo: 'acme/app', githubAccountId: '' },
    })?.id,
    'ghacct:work'
  );

  // P2a: resolveRepoClearTarget rejects invalid gitHost fail-closed and matches valid gitHost
  assert.throws(
    () => resolveRepoClearTarget(cfg.repos, { repo: 'acme/app', gitHost: 'bad|host' }),
    /Invalid gitHost/i
  );
  assert.equal(
    resolveRepoClearTarget(cfg.repos, { repo: 'acme/app', gitHost: 'github.com' })?.scopeKey,
    'github.com|ghacct:work|acme/app'
  );

  // P4a, P4f: resolveScopeComponents handles scopeKey: null and rejects conflicting accountId vs githubAccountId
  assert.equal(
    resolveScopeComponents({ repo: 'acme/app', scopeKey: null })?.scopeKey,
    'github.com|default|acme/app'
  );
  assert.equal(
    resolveSubscriptionScopeKey({ repo: 'acme/app', scopeKey: null }),
    'github.com|default|acme/app'
  );
  assert.throws(
    () => resolveScopeComponents({ repo: 'acme/app', accountId: 'ghacct:a', githubAccountId: 'ghacct:b' }),
    /Conflicting accountId/i
  );
  assert.equal(
    resolveScopeComponents({ repo: 'acme/app', accountId: 'GHACCT:A', githubAccountId: 'ghacct:a' })?.scopeKey,
    'github.com|ghacct:a|acme/app'
  );
});
