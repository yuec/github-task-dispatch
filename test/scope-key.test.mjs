import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createDefaultConfig,
  findSameRepoChannelBinding,
  findSameRepoControlSubscription,
  normalizeConfig,
  normalizePoolMember,
  normalizeRepoConfig,
  normalizeRepoSlug,
  normalizeSubscriptionConfig,
  removeRepo,
  selectActiveControlChannelSubs,
  upsertGithubAccount,
  upsertRepo,
  upsertSubscription,
} from '../src/shared/config.mjs';
import { LATEST_SCHEMA_VERSION } from '../src/shared/db.mjs';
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
} from '../src/shared/scope-key.mjs';
import {
  detectWorkspaceRepo,
  findLocalRepoPath,
  parseGitRemoteUrl,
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
