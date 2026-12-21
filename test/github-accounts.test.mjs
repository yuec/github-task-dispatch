import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getChannelSecret } from '../src/shared/channels/secret-store.mjs';
import {
  collectGithubAccountBindings,
  createDefaultConfig,
  loadConfig,
  normalizeConfig,
  normalizePoolMember,
  normalizeRepoConfig,
  normalizeSubscriptionConfig,
  removeGithubAccount,
  resolveScopedGithubAccount,
  saveConfig,
  upsertGithubAccount,
  upsertRepo,
  upsertSubscription,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import {
  discoverLocalGhAccounts,
  githubSecretKey,
  parseGhAuthStatusOutput,
  registerGithubAccount,
  resolveGithubAccountEnv,
  sanitizeGithubErrorMessage,
  unregisterGithubAccount,
  verifyGithubAccount,
  verifyGithubCredentials,
} from '../src/shared/github-accounts.mjs';
import {
  GH_AUTH_CACHE_KV_KEY,
  checkGhAuth,
  getGhAuthCacheEntry,
  runGh,
} from '../src/shared/github-sync.mjs';

function makeTempEnv(prefix = 'gtd-ghacct-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  return {
    dir,
    db,
    cfgPath,
    secretsPath,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function writeExecutableScript(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

test('config normalization manages githubAccounts metadata without secrets and supports repo/sub/member unbinding', () => {
  const env = makeTempEnv();
  try {
    let cfg = createDefaultConfig();
    assert.deepEqual(cfg.githubAccounts, []);

    const up = upsertGithubAccount(cfg, {
      id: ' ghacct:work ',
      label: ' Work Account ',
      login: ' @alice ',
      host: ' https://ghe.example.com/ ',
      source: 'token',
      token: 'mock-pat-must-be-stripped',
      secret: 'also-stripped',
    });
    cfg = up.config;
    assert.equal(up.created, true);
    assert.equal(up.account.id, 'ghacct:work');
    assert.equal(up.account.login, 'alice');
    assert.equal(up.account.host, 'ghe.example.com');
    assert.equal(up.account.label, 'Work Account');
    assert.equal(up.account.source, 'token');
    assert.equal('token' in up.account, false);
    assert.equal('secret' in up.account, false);

    // Explicit whitespace trimming and empty string unbinding on repo, subscription, and poolMember
    const r1 = normalizeRepoConfig({ repo: 'acme/app', githubAccountId: '  ghacct:work  ' });
    assert.equal(r1.githubAccountId, 'ghacct:work');
    const s1 = normalizeSubscriptionConfig({
      repo: 'acme/app',
      unit: 'Worker',
      role: 'worker',
      githubAccountId: '  ghacct:work ',
      poolMembers: [{ unit: 'Worker-A', githubAccountId: ' ghacct:work ' }],
    });
    assert.equal(s1.githubAccountId, 'ghacct:work');
    assert.equal(s1.poolMembers[0].githubAccountId, 'ghacct:work');
    assert.equal(normalizePoolMember({ unit: 'Worker-B', githubAccountId: '   ' }).githubAccountId, '');

    cfg = upsertRepo(cfg, r1).config;
    cfg = upsertSubscription(cfg, s1).config;
    saveConfig(cfg, env.cfgPath);
    const reloaded = loadConfig(env.cfgPath);
    assert.equal(reloaded.githubAccounts.length, 1);
    assert.equal('token' in reloaded.githubAccounts[0], false);
    assert.equal(JSON.stringify(reloaded).includes('mock-pat-must-be-stripped'), false);

    // Removing a bound account without unbind=true must fail closed
    assert.throws(
      () => removeGithubAccount(reloaded, 'ghacct:work'),
      (err) => err?.code === 'GITHUB_ACCOUNT_IN_USE' && Array.isArray(err.bindings) && err.bindings.length === 3
    );

    assert.equal(collectGithubAccountBindings(reloaded, 'ghacct:work').length, 3);

    // Explicit empty githubAccountId unbinds repo and subscription
    cfg = upsertRepo(reloaded, { repo: 'acme/app', githubAccountId: '' }).config;
    assert.equal(cfg.repos[0].githubAccountId, '');
    cfg = upsertSubscription(cfg, { id: s1.id, githubAccountId: '' }, { mergeExisting: true }).config;
    assert.equal(cfg.subscriptions[0].githubAccountId, '');
    // Still bound on poolMember -> still blocked unless unbind: true
    assert.throws(() => removeGithubAccount(cfg, 'ghacct:work'), /GITHUB_ACCOUNT_IN_USE|仍被绑定/);

    const removed = removeGithubAccount(cfg, 'ghacct:work', { unbind: true });
    assert.equal(removed.removed, true);
    assert.equal(removed.config.githubAccounts.length, 0);
    assert.equal(removed.config.subscriptions[0].poolMembers[0].githubAccountId, '');
  } finally {
    env.cleanup();
  }
});

test('resolveScopedGithubAccount enforces member -> subscription -> repo -> null priority and fails closed on missing IDs', () => {
  let cfg = createDefaultConfig();
  cfg = upsertGithubAccount(cfg, { id: 'ghacct:repo', login: 'repo-bot', source: 'token' }).config;
  cfg = upsertGithubAccount(cfg, { id: 'ghacct:sub', login: 'sub-bot', source: 'token' }).config;
  cfg = upsertGithubAccount(cfg, { id: 'ghacct:member', login: 'member-bot', source: 'token' }).config;

  cfg = upsertRepo(cfg, { repo: 'acme/app', githubAccountId: 'ghacct:repo' }).config;
  cfg = upsertSubscription(cfg, {
    id: 'sub:acme__app:worker-pool',
    repo: 'acme/app',
    unit: 'Worker',
    role: 'worker',
    routeMode: 'pool',
    githubAccountId: 'ghacct:sub',
    poolMembers: [
      { memberId: 'worker-a', unit: 'Worker-A', githubAccountId: 'ghacct:member' },
      { memberId: 'worker-b', unit: 'Worker-B', githubAccountId: '' },
    ],
  }).config;

  // 1. poolMember wins over subscription and repo
  assert.equal(
    resolveScopedGithubAccount(cfg, {
      repo: 'acme/app',
      subscription: 'sub:acme__app:worker-pool',
      member: 'worker-a',
    })?.id,
    'ghacct:member'
  );

  // 2. subscription wins over repo when poolMember is unbound
  assert.equal(
    resolveScopedGithubAccount(cfg, {
      repo: 'acme/app',
      subscription: 'sub:acme__app:worker-pool',
      member: 'worker-b',
    })?.id,
    'ghacct:sub'
  );

  // 3. repo wins when subscription and member are unbound
  const subNoBind = { ...cfg.subscriptions[0], githubAccountId: '', poolMembers: [] };
  assert.equal(
    resolveScopedGithubAccount(cfg, {
      repo: cfg.repos[0],
      subscription: subNoBind,
    })?.id,
    'ghacct:repo'
  );

  // 4. All unbound -> null (default system gh)
  const repoNoBind = { ...cfg.repos[0], githubAccountId: '' };
  assert.equal(
    resolveScopedGithubAccount(cfg, { repo: repoNoBind, subscription: subNoBind }),
    null
  );

  // 5. Non-existent configured githubAccountId must throw fail-closed instead of falling back
  const brokenCfg = {
    ...cfg,
    subscriptions: [{ ...cfg.subscriptions[0], githubAccountId: 'ghacct:ghost' }],
  };
  assert.throws(
    () =>
      resolveScopedGithubAccount(brokenCfg, {
        repo: 'acme/app',
        subscription: brokenCfg.subscriptions[0],
        member: 'worker-b',
      }),
    (err) => err?.code === 'GITHUB_ACCOUNT_NOT_FOUND' && err.accountId === 'ghacct:ghost'
  );
});

test('token credential registration verifies GET /user, writes authoritative login, rejects spoofed login, and stores secret at 0o600', async () => {
  const env = makeTempEnv();
  try {
    const tokenValue = 'mock-pat-secret-value-001';
    let capturedCall = null;

    // 1. Authoritative login written back when login is omitted
    const reg = await registerGithubAccount(
      createDefaultConfig(),
      {
        id: 'ghacct:alice',
        source: 'token',
        token: tokenValue,
        host: 'https://ghe.internal.test/',
        label: 'Alice GHE',
      },
      {
        secretsPath: env.secretsPath,
        execFn: async (bin, args, opts) => {
          capturedCall = { bin, args, opts };
          assert.equal(opts.env.GH_TOKEN, tokenValue);
          assert.equal(opts.env.GH_HOST, 'ghe.internal.test');
          return {
            stdout: JSON.stringify({ login: 'AliceReal', name: 'Alice' }),
            stderr: '',
          };
        },
      }
    );

    assert.deepEqual(capturedCall.args, ['api', 'user']);
    assert.equal(reg.account.id, 'ghacct:alice');
    assert.equal(reg.account.login, 'AliceReal');
    assert.equal(reg.account.host, 'ghe.internal.test');
    assert.equal(reg.account.source, 'token');
    assert.equal('token' in reg.account, false);
    assert.equal(JSON.stringify(reg).includes(tokenValue), false);

    // Secret stored cleanly under github:<accountId> with 0o600
    const st = fs.statSync(env.secretsPath);
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(getChannelSecret(githubSecretKey('ghacct:alice'), env.secretsPath)?.token, tokenValue);

    // 2. Spoofed login must be rejected
    await assert.rejects(
      () =>
        registerGithubAccount(
          reg.config,
          {
            source: 'token',
            token: tokenValue,
            login: 'spoofed-mallory',
          },
          {
            secretsPath: env.secretsPath,
            execFn: async () => ({
              stdout: JSON.stringify({ login: 'AliceReal', name: 'Alice' }),
              stderr: '',
            }),
          }
        ),
      (err) => {
        assert.equal(err.code, 'github_account_login_mismatch');
        assert.equal(err.message.includes(tokenValue), false);
        return true;
      }
    );

    // 3. Error sanitization strips tokens and CLI args
    const sanitized = sanitizeGithubErrorMessage(
      new Error(
        `Command failed: /opt/homebrew/bin/gh api user --hostname ghe.internal.test --user alice Authorization: Bearer ${tokenValue}`
      ),
      { knownSecrets: [tokenValue] }
    );
    assert.equal(sanitized.includes(tokenValue), false);
    assert.equal(sanitized.includes('Command failed'), false);
    assert.equal(sanitized.includes('--hostname'), false);
    assert.equal(sanitized.includes('--user'), false);

    // 4. verifyGithubCredentials sanitizes 401 failures without leaking token
    await assert.rejects(
      () =>
        verifyGithubCredentials({
          token: tokenValue,
          execFn: async () => {
            throw Object.assign(
              new Error(`Command failed: /opt/homebrew/bin/gh api user --hostname github.com`),
              { stderr: `HTTP 401: Bad credentials (token ${tokenValue})` }
            );
          },
        }),
      (err) => {
        assert.equal(err.code, 'github_account_auth_failed');
        assert.equal(err.message.includes(tokenValue), false);
        assert.equal(err.message.includes('Command failed'), false);
        assert.equal(err.message.includes('--hostname'), false);
        return true;
      }
    );

    // 5. unregisterGithubAccount removes both config entry and stored secret
    const unreg = unregisterGithubAccount(reg.config, 'ghacct:alice', { secretsPath: env.secretsPath });
    assert.equal(unreg.removed, true);
    assert.equal(getChannelSecret(githubSecretKey('ghacct:alice'), env.secretsPath), null);
  } finally {
    env.cleanup();
  }
});

test('gh-cli discovery and runtime token resolution parse gh auth status, strip ambient GH_TOKEN, and verify GET /user', async () => {
  const env = makeTempEnv();
  const prevGhToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'ambient-parent-token';
  try {
    const sampleStatus = [
      'github.com',
      '  ✓ Logged in to github.com account alice (keyring)',
      '  - Active account: false',
      '  - Git operations protocol: ssh',
      "  - Token scopes: 'gist', 'repo'",
      '  ✓ Logged in to github.com account bob (/Users/test/.config/gh/hosts.yml)',
      '  - Active account: true',
      '  - Token scopes: repo, read:org',
      '  X Failed to log in to github.com account broken (/Users/test/.config/gh/hosts.yml)',
      '  - Active account: false',
      'ghe.corp.test',
      '  ✓ Logged in to ghe.corp.test account carol (keyring)',
      '  - Active account: true',
    ].join('\n');

    const parsed = parseGhAuthStatusOutput(sampleStatus);
    assert.deepEqual(parsed, [
      { host: 'github.com', login: 'alice', active: false, source: 'gh-cli', scopes: ['gist', 'repo'] },
      { host: 'github.com', login: 'bob', active: true, source: 'gh-cli', scopes: ['repo', 'read:org'] },
      { host: 'ghe.corp.test', login: 'carol', active: true, source: 'gh-cli' },
    ]);

    // discoverLocalGhAccounts handles non-zero exit when another account failed
    const discovered = await discoverLocalGhAccounts({
      execFn: async (_bin, args, opts) => {
        assert.deepEqual(args, ['auth', 'status']);
        assert.equal(opts.env.GH_TOKEN, undefined);
        const err = new Error('exit 1');
        err.stderr = sampleStatus;
        throw err;
      },
    });
    assert.equal(discovered.length, 3);

    // Register gh-cli account and verify it calls `gh auth token --hostname ... --user ...` + `GET /user`
    const calls = [];
    const cliToken = 'mock-cli-short-token-alice';
    const reg = await registerGithubAccount(
      createDefaultConfig(),
      {
        id: 'ghacct:cli-alice',
        source: 'gh-cli',
        login: 'alice',
        host: 'github.com',
      },
      {
        secretsPath: env.secretsPath,
        execFn: async (_bin, args, opts) => {
          calls.push({ args, env: opts.env });
          if (args[0] === 'auth' && args[1] === 'token') {
            assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com', '--user', 'alice']);
            // Ambient GH_TOKEN must be stripped when querying `gh auth token`
            assert.equal(opts.env.GH_TOKEN, undefined);
            return { stdout: `${cliToken}\n`, stderr: '' };
          }
          if (args[0] === 'api' && args[1] === 'user') {
            assert.equal(opts.env.GH_TOKEN, cliToken);
            assert.equal(opts.env.GH_HOST, undefined);
            return { stdout: JSON.stringify({ login: 'alice', name: 'Alice' }), stderr: '' };
          }
          throw new Error(`Unexpected call: ${args.join(' ')}`);
        },
      }
    );

    assert.equal(calls.length, 2);
    assert.equal(reg.account.source, 'gh-cli');
    assert.equal(getChannelSecret(githubSecretKey('ghacct:cli-alice'), env.secretsPath), null);

    // Runtime resolve + verifyGithubAccount
    const verified = await verifyGithubAccount(reg.config, 'ghacct:cli-alice', {
      secretsPath: env.secretsPath,
      execFn: async (_bin, args, opts) => {
        if (args[0] === 'auth' && args[1] === 'token') {
          return { stdout: cliToken, stderr: '' };
        }
        assert.equal(opts.env.GH_TOKEN, cliToken);
        return { stdout: JSON.stringify({ login: 'alice', name: 'Alice' }), stderr: '' };
      },
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.login, 'alice');

    // Global process.env must remain untouched
    assert.equal(process.env.GH_TOKEN, 'ambient-parent-token');
  } finally {
    if (prevGhToken === undefined) {
      delete process.env.GH_TOKEN;
    } else {
      process.env.GH_TOKEN = prevGhToken;
    }
    env.cleanup();
  }
});

test('runGh isolates child process env without mutating process.env and fails closed for invalid/expired accounts', async () => {
  const env = makeTempEnv();
  const prevGhBin = process.env.GITHUB_TASK_DISPATCH_GH_BIN;
  const prevGhToken = process.env.GH_TOKEN;
  const prevGhHost = process.env.GH_HOST;

  process.env.GH_TOKEN = 'parent-default-token';
  process.env.GH_HOST = 'parent.ghe.test';

  try {
    const mockGh = path.join(env.dir, 'mock-gh.mjs');
    writeExecutableScript(
      mockGh,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'api' && args[1] === 'user') {
  if (process.env.GH_TOKEN === 'mock-expired-token') {
    process.stderr.write('HTTP 401: Bad credentials\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    login: process.env.GH_TOKEN === 'mock-alice-token' ? 'alice' : 'default-user',
    host: process.env.GH_HOST || 'github.com',
  }) + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({
  args,
  ghToken: process.env.GH_TOKEN || '',
  ghHost: process.env.GH_HOST || '',
}) + '\\n');
`
    );
    process.env.GITHUB_TASK_DISPATCH_GH_BIN = mockGh;

    const regAlice = await registerGithubAccount(
      createDefaultConfig(),
      { id: 'ghacct:alice', source: 'token', token: 'mock-alice-token', host: 'github.com' },
      { secretsPath: env.secretsPath }
    );
    const regGhe = await registerGithubAccount(
      regAlice.config,
      { id: 'ghacct:ghe', source: 'token', token: 'mock-ghe-token', host: 'ghe.corp.test' },
      {
        secretsPath: env.secretsPath,
        execFn: async (_bin, args, opts) => {
          assert.equal(opts.env.GH_TOKEN, 'mock-ghe-token');
          assert.equal(opts.env.GH_HOST, 'ghe.corp.test');
          return { stdout: JSON.stringify({ login: 'ghe-bot' }), stderr: '' };
        },
      }
    );

    // 1. Unbound runGh preserves default behavior without injecting account env
    const defaultRes = JSON.parse((await runGh(['api', 'repos/acme/app'])).stdout);
    assert.equal(defaultRes.ghToken, 'parent-default-token');
    assert.equal(defaultRes.ghHost, 'parent.ghe.test');

    // 2. Bound github.com account injects GH_TOKEN and clears inherited GH_HOST in child env only
    const aliceRes = JSON.parse(
      (await runGh(['api', 'repos/acme/app'], {
        accountId: 'ghacct:alice',
        cfg: regGhe.config,
        secretsPath: env.secretsPath,
      })).stdout
    );
    assert.equal(aliceRes.ghToken, 'mock-alice-token');
    assert.equal(aliceRes.ghHost, '');

    // 3. Bound GHE account injects both GH_TOKEN and GH_HOST in child env only
    const gheRes = JSON.parse(
      (await runGh(['api', 'repos/acme/app'], {
        accountId: 'ghacct:ghe',
        cfg: regGhe.config,
        secretsPath: env.secretsPath,
      })).stdout
    );
    assert.equal(gheRes.ghToken, 'mock-ghe-token');
    assert.equal(gheRes.ghHost, 'ghe.corp.test');

    // Parent process.env must NEVER be mutated
    assert.equal(process.env.GH_TOKEN, 'parent-default-token');
    assert.equal(process.env.GH_HOST, 'parent.ghe.test');

    // 4. Fail-closed: unknown accountId throws github_account_auth_failed (never falls back to default)
    await assert.rejects(
      () => runGh(['api', 'user'], { accountId: 'ghacct:missing', cfg: regGhe.config, secretsPath: env.secretsPath }),
      (err) => err?.code === 'github_account_auth_failed'
    );

    // 5. Fail-closed: missing secret in secret-store throws github_account_auth_failed
    const cfgMissingSecret = upsertGithubAccount(regGhe.config, {
      id: 'ghacct:no-secret',
      login: 'ghost',
      source: 'token',
    }).config;
    await assert.rejects(
      () => runGh(['api', 'user'], { accountId: 'ghacct:no-secret', cfg: cfgMissingSecret, secretsPath: env.secretsPath }),
      (err) => err?.code === 'github_account_auth_failed'
    );

    // 6. Fail-closed: 401 token throws github_account_auth_failed without leaking token or falling back
    await assert.rejects(
      () =>
        runGh(['api', 'user'], {
          accountId: 'ghacct:expired',
          resolvedEnv: { GH_TOKEN: 'mock-expired-token' },
        }),
      (err) => {
        assert.equal(err?.code, 'github_account_auth_failed');
        assert.equal(err.message.includes('mock-expired-token'), false);
        return true;
      }
    );

    // 7. Fail-closed: resolveGithubAccountEnv rejects missing account
    await assert.rejects(
      () => resolveGithubAccountEnv(regGhe.config, 'ghacct:missing', { secretsPath: env.secretsPath }),
      (err) => err?.code === 'github_account_auth_failed'
    );
  } finally {
    if (prevGhBin === undefined) delete process.env.GITHUB_TASK_DISPATCH_GH_BIN;
    else process.env.GITHUB_TASK_DISPATCH_GH_BIN = prevGhBin;
    if (prevGhToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prevGhToken;
    if (prevGhHost === undefined) delete process.env.GH_HOST;
    else process.env.GH_HOST = prevGhHost;
    env.cleanup();
  }
});

test('checkGhAuth caches independently in gh_auth_cache_by_account without cross-account overwrites or default fallback', async () => {
  const env = makeTempEnv();
  try {
    let cfg = createDefaultConfig();
    const rAlice = await registerGithubAccount(
      cfg,
      { id: 'ghacct:alice', source: 'token', token: 'mock-token-alice' },
      {
        secretsPath: env.secretsPath,
        execFn: async () => ({ stdout: JSON.stringify({ login: 'alice', name: 'Alice' }), stderr: '' }),
      }
    );
    cfg = rAlice.config;

    const rBob = await registerGithubAccount(
      cfg,
      { id: 'ghacct:bob', source: 'token', token: 'mock-token-bob' },
      {
        secretsPath: env.secretsPath,
        execFn: async () => ({ stdout: JSON.stringify({ login: 'bob', name: 'Bob' }), stderr: '' }),
      }
    );
    cfg = rBob.config;

    let calls = 0;
    const execFn = async (_bin, _args, opts) => {
      calls += 1;
      const tok = opts?.env?.GH_TOKEN || '';
      if (tok === 'mock-token-alice') {
        return { stdout: JSON.stringify({ login: 'alice', name: 'Alice' }), stderr: '' };
      }
      if (tok === 'mock-token-bob') {
        throw Object.assign(new Error('HTTP 401'), { stderr: 'HTTP 401: Bad credentials' });
      }
      return { stdout: JSON.stringify({ login: 'default-octocat', name: 'Octo' }), stderr: '' };
    };

    const now = 1_700_000_000_000;
    const defAuth = await checkGhAuth({ db: env.db, execFn, nowMs: now });
    assert.equal(defAuth.ok, true);
    assert.equal(defAuth.login, 'default-octocat');

    const aliceAuth = await checkGhAuth({
      db: env.db,
      accountId: 'ghacct:alice',
      cfg,
      secretsPath: env.secretsPath,
      execFn,
      nowMs: now,
    });
    assert.equal(aliceAuth.ok, true);
    assert.equal(aliceAuth.login, 'alice');

    // Bob fails 401 -> fail-closed ok=false, does NOT overwrite default or alice buckets
    const bobAuth = await checkGhAuth({
      db: env.db,
      accountId: 'ghacct:bob',
      cfg,
      secretsPath: env.secretsPath,
      execFn,
      nowMs: now,
    });
    assert.equal(bobAuth.ok, false);
    assert.equal(bobAuth.code, 'github_account_auth_failed');

    // Missing accountId -> ok=false, never falls back to default
    const missingAuth = await checkGhAuth({
      db: env.db,
      accountId: 'ghacct:nonexistent',
      cfg,
      secretsPath: env.secretsPath,
      execFn,
      nowMs: now,
    });
    assert.equal(missingAuth.ok, false);
    assert.equal(missingAuth.code, 'github_account_auth_failed');

    const bucketMap = env.db.getKv(GH_AUTH_CACHE_KV_KEY, null);
    assert.equal(bucketMap.default.login, 'default-octocat');
    assert.equal(bucketMap['ghacct:alice'].login, 'alice');
    assert.equal(bucketMap['ghacct:bob'].ok, false);
    assert.equal(bucketMap['ghacct:nonexistent'].ok, false);
    assert.equal(getGhAuthCacheEntry(env.db, 'ghacct:alice')?.login, 'alice');

    // Cached hit within TTL for alice should not call execFn again
    const callsBeforeHit = calls;
    const aliceCached = await checkGhAuth({
      db: env.db,
      accountId: 'ghacct:alice',
      cfg,
      secretsPath: env.secretsPath,
      execFn,
      nowMs: now + 60_000,
    });
    assert.equal(aliceCached.login, 'alice');
    assert.equal(calls, callsBeforeHit);
  } finally {
    env.cleanup();
  }
});
