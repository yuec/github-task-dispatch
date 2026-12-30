import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { runCli } from '../src/cli/run-cli.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import {
  createDefaultConfig,
  normalizeConfig,
  saveConfig,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import {
  buildIsolatedGitEnv,
  githubSecretKey,
  parseGhAuthStatusOutput,
  registerGithubAccount,
} from '../src/shared/github-accounts.mjs';
import {
  getGhAuthCacheEntry,
  setGhAuthCacheEntry,
  syncRepo,
} from '../src/shared/github-sync.mjs';
import {
  GITHUB_IDENTITY_MISMATCH_KV,
  detectGithubIdentityMismatchesForRepo,
  hasAnyScopedGithubBinding,
} from '../src/shared/identity-audit.mjs';
import { initFactoryRepository, syncFactoryLabels } from '../src/shared/factory-init.mjs';
import { claimAndVerifyLeaseWithReadback } from '../src/shared/lease-claim.mjs';
import {
  opApplyPreset,
  opImportFactory,
  opInitFactory,
  opReadTask,
  opReplyTask,
  opStatus,
  opUpsertRepo,
  opUpsertRole,
} from '../src/shared/operations.mjs';
import { processDueRetries, runTickOnce } from '../src/shared/orchestrator.mjs';
import { buildDispatchPrompt } from '../src/shared/prompt-builder.mjs';
import {
  buildIsolatedEnv,
  createMockHostAdapter,
  installHostEnvIsolationHooks,
} from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve('bin/dispatch.mjs');

function makeTempEnv(prefix = 'gtd-gh-pr2-') {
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

function makeItem(overrides = {}) {
  return {
    scopeKey: 'github.com|ghacct:repo|acme/app',
    repo: 'acme/app',
    number: 10,
    kind: 'issue',
    title: 'Implement scoped GitHub auth',
    body: 'Details',
    state: 'open',
    author_login: 'octocat',
    assignees: [],
    labels: ['stage:work'],
    stage: 'stage:work',
    priority: 'P1',
    is_pr: 0,
    pr_merged: 0,
    pr_head_ref: '',
    pr_base_ref: '',
    html_url: 'https://github.com/acme/app/issues/10',
    updated_at: '2026-12-21T10:00:00Z',
    updated_at_ms: Date.parse('2026-12-21T10:00:00Z'),
    ...overrides,
  };
}

function seedTwoAccountSetup(env, { bindRepo = true, workerAcct = 'ghacct:worker', judgeAcct = 'ghacct:judge' } = {}) {
  const workerToken = 'fake-worker-tok-alpha-901';
  const judgeToken = 'fake-judge-tok-beta-902';
  const repoToken = 'fake-repo-tok-gamma-903';

  let cfg = createDefaultConfig({ dispatchEnabled: true });
  cfg.antigravityHostPath = env.dir;

  const execVerify = async (_bin, args, opts = {}) => {
    const joined = args.join(' ');
    const tok = opts?.env?.GH_TOKEN || '';
    if (joined.includes('api user')) {
      if (tok === workerToken) return { stdout: JSON.stringify({ login: 'worker-bot' }), stderr: '' };
      if (tok === judgeToken) return { stdout: JSON.stringify({ login: 'judge-bot' }), stderr: '' };
      if (tok === repoToken) return { stdout: JSON.stringify({ login: 'repo-bot' }), stderr: '' };
      throw new Error('HTTP 401 Bad credentials');
    }
    return { stdout: '{}', stderr: '' };
  };

  return { workerToken, judgeToken, repoToken, execVerify, initCfg: async () => {
    const r1 = await registerGithubAccount(
      cfg,
      {
        id: 'ghacct:worker',
        label: 'Worker Bot',
        source: 'token',
        token: workerToken,
      },
      { secretsPath: env.secretsPath, execFn: execVerify }
    );
    cfg = r1.config;

    const r2 = await registerGithubAccount(
      cfg,
      {
        id: 'ghacct:judge',
        label: 'Judge Bot',
        source: 'token',
        token: judgeToken,
      },
      { secretsPath: env.secretsPath, execFn: execVerify }
    );
    cfg = r2.config;

    if (bindRepo) {
      const r3 = await registerGithubAccount(
        cfg,
        {
          id: 'ghacct:repo',
          label: 'Repo Sync Bot',
          source: 'token',
          token: repoToken,
        },
        { secretsPath: env.secretsPath, execFn: execVerify }
      );
      cfg = r3.config;
    }

    cfg = normalizeConfig({
      ...cfg,
      dispatchEnabled: true,
      repos: [
        {
          repo: 'acme/app',
          localPath: env.dir,
          enabled: true,
          ...(bindRepo ? { githubAccountId: 'ghacct:repo' } : {}),
        },
      ],
      subscriptions: [
        {
          id: 'sub:acme__app:worker',
          scopeKey: bindRepo ? 'github.com|ghacct:repo|acme/app' : 'github.com|default|acme/app',
          repo: 'acme/app',
          unit: 'Worker-A',
          role: 'worker',
          enabled: true,
          githubAccountId: workerAcct,
          routeMode: 'active-pane',
          rules: {
            allLabels: ['stage:work'],
            excludeLabels: ['stage:blocked', 'stage:done'],
            lease: true,
            claimReadback: true,
          },
          poolMembers: [
            {
              unit: 'Worker-A',
              conversationId: 'conv-worker-a',
              githubAccountId: workerAcct,
            },
          ],
        },
        {
          id: 'sub:acme__app:judge',
          scopeKey: bindRepo ? 'github.com|ghacct:repo|acme/app' : 'github.com|default|acme/app',
          repo: 'acme/app',
          unit: 'Judge',
          role: 'judge',
          enabled: true,
          githubAccountId: judgeAcct,
          routeMode: 'active-pane',
          rules: {
            allLabels: ['stage:judge'],
            excludeLabels: ['stage:blocked', 'stage:done'],
            lease: false,
            eventTriggers: { mention: true, wakeMarker: true },
          },
          poolMembers: [
            {
              unit: 'Judge',
              conversationId: 'conv-judge',
              githubAccountId: judgeAcct,
            },
          ],
        },
      ],
    });
    saveConfig(cfg, env.cfgPath);
    return cfg;
  } };
}

test('full-chain scoped resolution routes sidecar, operations, and actions to bound accounts without leaking secrets', async () => {
  const env = makeTempEnv();
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  try {
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;

    const seeded = seedTwoAccountSetup(env, { bindRepo: true });
    const cfg = await seeded.initCfg();
    const nowMs = Date.parse('2026-12-21T12:00:00Z');
    const ghCalls = [];
    const postedBodies = [];

    const mockExec = async (bin, args, opts = {}) => {
      ghCalls.push({ bin, args: [...args], token: opts?.env?.GH_TOKEN || '', host: opts?.env?.GH_HOST || '' });
      const joined = args.join(' ');
      if (joined.startsWith('auth status') && !opts?.env?.GH_TOKEN) {
        // Default host gh CLI is NOT logged in: bound accounts must still work completely!
        throw new Error('You are not logged into any GitHub hosts.');
      }
      if (joined.includes('api user')) {
        if (opts?.env?.GH_TOKEN === seeded.repoToken) return { stdout: JSON.stringify({ login: 'repo-bot' }), stderr: '' };
        if (opts?.env?.GH_TOKEN === seeded.workerToken) return { stdout: JSON.stringify({ login: 'worker-bot' }), stderr: '' };
        if (opts?.env?.GH_TOKEN === seeded.judgeToken) return { stdout: JSON.stringify({ login: 'judge-bot' }), stderr: '' };
        throw new Error('Unauthenticated default gh must never be used');
      }
      if (joined.includes('/issues?') || joined.includes('/pulls?')) {
        if (opts?.env?.GH_TOKEN !== seeded.repoToken) throw new Error('Expected repo-bot token for syncRepo');
        const payload = joined.includes('/issues?')
          ? [
              {
                number: 10,
                title: 'Implement scoped GitHub auth',
                body: 'Details',
                state: 'open',
                user: { login: 'octocat' },
                assignees: [],
                labels: [{ name: 'stage:work' }, { name: 'P1' }],
                html_url: 'https://github.com/acme/app/issues/10',
                updated_at: '2026-12-21T11:59:00Z',
              },
            ]
          : [];
        const stdout = args.includes('-i')
          ? `HTTP/1.1 200 OK\r\nETag: "e1"\r\n\r\n${JSON.stringify(payload)}`
          : JSON.stringify(payload);
        return { stdout, stderr: '' };
      }
      if (joined.includes('/issues/10/comments') && !joined.includes('-X POST') && !joined.includes('--method POST')) {
        return {
          stdout: JSON.stringify(postedBodies),
          stderr: '',
        };
      }
      if (joined.includes('/issues/10') && !joined.includes('comments') && !joined.includes('edit')) {
        return {
          stdout: JSON.stringify({
            number: 10,
            title: 'Implement scoped GitHub auth',
            body: 'Details',
            state: 'open',
            user: { login: 'octocat' },
            assignees: [],
            labels: [{ name: 'stage:work' }],
            html_url: 'https://github.com/acme/app/issues/10',
            updated_at: '2026-12-21T11:59:00Z',
          }),
          stderr: '',
        };
      }
      if (joined.includes('/issues/10/comments') && (joined.includes('-X POST') || joined.includes('--method POST'))) {
        const bodyIdx = args.indexOf('-f');
        const bodyArg = bodyIdx >= 0 ? String(args[bodyIdx + 1] || '') : '';
        const bodyText = bodyArg.replace(/^body=/, '');
        const author = opts?.env?.GH_TOKEN === seeded.workerToken ? 'worker-bot' : 'judge-bot';
        const created = {
          id: 9001 + postedBodies.length,
          user: { login: author },
          body: bodyText,
          created_at: '2026-12-21T12:00:01Z',
        };
        postedBodies.push(created);
        return { stdout: JSON.stringify(created), stderr: '' };
      }
      if (joined.includes('/issues/10/events') || joined.includes('/pulls/10/reviews')) {
        return { stdout: JSON.stringify([]), stderr: '' };
      }
      return { stdout: JSON.stringify([]), stderr: '' };
    };

    const tick = await runTickOnce(env.db, cfg, {
      nowMs,
      execFn: mockExec,
      env: buildIsolatedEnv(),
      includeChannels: false,
      skipProjectSync: true,
      secretsPath: env.secretsPath,
    });

    assert.equal(tick.syncResults.length, 1);
    assert.equal(tick.syncResults[0].error || '', '');
    assert.equal(tick.dispatchResults.length, 1);
    assert.equal(tick.dispatchResults[0].status, 'pending_pane');

    // Lease claim comment must have been posted using worker-bot's token, NOT repo-bot or default
    assert.equal(postedBodies.length, 1);
    assert.equal(postedBodies[0].user.login, 'worker-bot');
    const claimCall = ghCalls.find((c) => c.args.join(' ').includes('comments') && c.args.join(' ').includes('POST'));
    assert.equal(claimCall.token, seeded.workerToken);

    // Prompt preview recorded in DB must include gh_account: ghacct:worker and zero plaintext secrets
    const logs = env.db.listDispatchLogs({ scopeKey: 'github.com|ghacct:repo|acme/app', number: 10, limit: 10 });
    assert.ok(logs.length >= 1);
    assert.match(logs[0].prompt_preview, /^---\ngtd: task \|/m);
    assert.match(logs[0].prompt_preview, /\ngh_account: ghacct:worker\n/);
    assert.equal(logs[0].prompt_preview.includes(seeded.workerToken), false);
    assert.equal(logs[0].prompt_preview.includes(seeded.repoToken), false);

    // opReadTask (--refresh) uses repo-bot; opReplyTask with --member Judge uses judge-bot
    const readRes = await opReadTask(env.db, {
      repo: 'acme/app',
      number: 10,
      refresh: true,
      cfg,
      secretsPath: env.secretsPath,
      execFn: mockExec,
    });
    assert.equal(readRes.item.number, 10);

    const replyRes = await opReplyTask(env.db, {
      repo: 'acme/app',
      number: 10,
      body: 'Judge check note',
      subscriptionId: 'sub:acme__app:judge',
      memberId: 'Judge',
      cfg,
      secretsPath: env.secretsPath,
      execFn: mockExec,
    });
    assert.equal(replyRes.posted, true);
    assert.equal(replyRes.authorLogin, 'judge-bot');
    assert.equal(replyRes.accountId, 'ghacct:judge');

    // opStatus & UI actions include scoped account status without leaking tokens
    const statusRes = await opStatus(env.db, cfg, {
      repo: 'acme/app',
      secretsPath: env.secretsPath,
      execFn: mockExec,
      hostAdapter: createMockHostAdapter({ execFn: mockExec }),
      env: buildIsolatedEnv(),
    });
    assert.equal(statusRes.auth.ok, true);
    assert.equal(statusRes.auth.login, 'repo-bot');
    assert.equal(statusRes.auth.accountId, 'ghacct:repo');
    assert.equal(statusRes.scopedAccounts.length, 2);

    // Server buildUiState reports githubAccountsAuth & identityMismatches without secrets
    const stateRuntime = createStateRuntime({
      hostAdapter: {
        id: 'antigravity',
        capabilities: { livenessProbe: 'none' },
        parseConversationId: (v) => String(v || ''),
      },
      sidecarWatch: {
        check: async () => ({}),
        health: () => ({ running: false, status: 'stopped' }),
      },
      slackOAuthManager: { getStatus: () => ({ connected: false }) },
      server: null,
    });
    const uiState = stateRuntime.buildUiState(env.db, cfg, { nowMs });
    assert.ok(uiState.githubAccountsAuth && typeof uiState.githubAccountsAuth === 'object');
    assert.equal(uiState.githubAccountsAuth['ghacct:repo']?.login, 'repo-bot');
    assert.equal(uiState.githubAccountsAuth['ghacct:worker']?.login, 'worker-bot');
    assert.equal(uiState.githubAccountsAuth['ghacct:judge']?.login, 'judge-bot');
    const serialized = JSON.stringify({ tick, statusRes, uiState });
    assert.equal(serialized.includes(seeded.workerToken), false);
    assert.equal(serialized.includes(seeded.judgeToken), false);
    assert.equal(serialized.includes(seeded.repoToken), false);
  } finally {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  }
});

test('fail-closed on missing or expired scoped account never falls back to authenticated default gh', async () => {
  const env = makeTempEnv('gtd-gh-failclosed-');
  try {
    const seeded = seedTwoAccountSetup(env, { bindRepo: true, workerAcct: 'ghacct:missing-worker' });
    const cfg = await seeded.initCfg();
    const nowMs = Date.parse('2026-12-21T12:10:00Z');

    // Default `gh` IS authenticated as `default-octocat`, AND repo-bot token returns 401 expired!
    let usedDefaultForSync = false;
    const mockExec = async (_bin, args, opts = {}) => {
      const joined = args.join(' ');
      if (!opts?.env?.GH_TOKEN) {
        if (joined.startsWith('auth status')) {
          return { stdout: 'Logged in to github.com account default-octocat', stderr: '' };
        }
        if (joined.includes('/issues?') || joined.includes('/pulls?')) {
          usedDefaultForSync = true;
        }
        return { stdout: JSON.stringify({ login: 'default-octocat' }), stderr: '' };
      }
      if (opts.env.GH_TOKEN === seeded.repoToken && joined.includes('api user')) {
        throw new Error('HTTP 401: Bad credentials');
      }
      return { stdout: '[]', stderr: '' };
    };

    const tick = await runTickOnce(env.db, cfg, {
      nowMs,
      execFn: mockExec,
      env: buildIsolatedEnv(),
      includeChannels: false,
      skipProjectSync: true,
      secretsPath: env.secretsPath,
    });
    assert.equal(usedDefaultForSync, false, 'Expired scoped repo account must fail closed without falling back to default gh');
    assert.equal(tick.syncResults[0].code, 'github_account_auth_failed');
    assert.match(tick.lastError, /acme\/app/);
    const hb = env.db.getKv('sidecar_heartbeat', null);
    assert.equal(hb.status, 'auth_error');

    // Dispatch target whose subscription binds non-existent ghacct:missing-worker also fails closed
    env.db.upsertRepoItem(makeItem({ scopeKey: 'github.com|default|acme/app', number: 11 }), nowMs);
    const cfgMissingSub = normalizeConfig({
      ...cfg,
      repos: [{ repo: 'acme/app', localPath: env.dir, enabled: true }], // repo unbound, default gh works
      subscriptions: (cfg.subscriptions || []).map((s) => ({ ...s, scopeKey: 'github.com|default|acme/app', accountId: 'default' })),
    });
    const tick2 = await runTickOnce(env.db, cfgMissingSub, {
      nowMs: nowMs + 1000,
      execFn: mockExec,
      env: buildIsolatedEnv(),
      includeChannels: false,
      skipSync: true,
      skipProjectSync: true,
      secretsPath: env.secretsPath,
    });
    assert.equal(tick2.dispatchResults.length, 1);
    assert.equal(tick2.dispatchResults[0].status, 'failed');
    assert.equal(tick2.dispatchResults[0].code, 'github_account_auth_failed');
    assert.equal(tick2.dispatchResults[0].dispatched, false);

    // Operations also fail closed on missing account IDs
    assert.throws(
      () =>
        opUpsertRepo(
          cfg,
          { repo: 'acme/newrepo', githubAccountId: 'ghacct:does-not-exist' },
          { configPath: env.cfgPath }
        ),
      (err) => err?.code === 'github_account_auth_failed'
    );
    assert.throws(
      () =>
        opUpsertRole(
          cfg,
          { repo: 'acme/app', unit: 'Worker-A', githubAccountId: 'ghacct:does-not-exist' },
          { configPath: env.cfgPath }
        ),
      (err) => err?.code === 'github_account_auth_failed'
    );
  } finally {
    env.cleanup();
  }
});

test('buildDispatchPrompt emits non-sensitive gh_account only when bound and supports {{ghAccount}}', () => {
  const item = makeItem({ number: 55 });
  const subBound = {
    id: 'sub:acme__app:worker',
    repo: 'acme/app',
    unit: 'Worker-A',
    role: 'worker',
    githubAccountId: 'ghacct:worker',
    poolMembers: [],
  };
  const cfgWithTokenTrap = {
    githubAccounts: [
      { id: 'ghacct:worker', label: 'W', host: 'github.com', login: 'worker-bot', token: 'trap-tok-999' },
    ],
    repos: [{ repo: 'acme/app', githubAccountId: 'ghacct:repo' }],
    subscriptions: [subBound],
  };

  const boundPrompt = buildDispatchPrompt({
    subscription: subBound,
    item,
    signals: { stage: 'stage:work', priority: 'P1' },
    slot: 'default',
    unit: 'Worker-A',
    eventKey: 'rule:sub:55:e1',
    cfg: cfgWithTokenTrap,
  });
  assert.match(boundPrompt, /\ngh_account: ghacct:worker\n/);
  assert.equal(boundPrompt.includes('trap-tok-999'), false);

  const subUnbound = { id: 'sub:acme__app:other', repo: 'acme/app', unit: 'Worker-B', role: 'worker' };
  const unboundPrompt = buildDispatchPrompt({
    subscription: subUnbound,
    item,
    signals: { stage: 'stage:work', priority: 'P1' },
    slot: 'default',
    unit: 'Worker-B',
    eventKey: 'rule:sub:55:e2',
    cfg: { githubAccounts: [], repos: [{ repo: 'acme/app' }], subscriptions: [subUnbound] },
  });
  assert.equal(unboundPrompt.includes('gh_account:'), false);
});

test('CLI github account CRUD, repo/role binding, and github exec gh|git isolation', async () => {
  const env = makeTempEnv('gtd-gh-cli-');
  const fakeBinDir = path.join(env.dir, 'bin');
  fs.mkdirSync(fakeBinDir, { recursive: true });
  const capturePath = path.join(env.dir, 'captured.jsonl');

  try {
    // Fake `gh` and `git` executables that record env + args safely (never write secrets to disk in production, just assert test markers)
    const fakeToken = 'fake-cli-pat-xyz-777';
    writeExecutableScript(
      path.join(fakeBinDir, 'gh'),
      `#!/bin/sh
if [ "$1" = "api" ] && [ "$2" = "user" ]; then
  if [ "$GH_TOKEN" = "${fakeToken}" ] || [ "$GH_ENTERPRISE_TOKEN" = "${fakeToken}" ]; then
    printf '{"login":"ci-bot","id":42}\\n'
    exit 0
  fi
  echo "HTTP 401" >&2
  exit 1
fi
printf 'gh_call|host=%s|has_tok=%s|args=%s\\n' "$GH_HOST" "$([ "$GH_TOKEN" = "${fakeToken}" ] && echo yes || echo no)" "$*" >> "${capturePath}"
printf '{"ok":true}\\n'
`
    );
    writeExecutableScript(
      path.join(fakeBinDir, 'git'),
      `#!/bin/sh
printf 'git_call|prompt=%s|cnt=%s|k0=%s|v0=%s|k1=%s|v1=%s|host=%s|has_tok=%s|args=%s\\n' \\
  "$GIT_TERMINAL_PROMPT" "$GIT_CONFIG_COUNT" "$GIT_CONFIG_KEY_0" "$GIT_CONFIG_VALUE_0" \\
  "$GIT_CONFIG_KEY_1" "$GIT_CONFIG_VALUE_1" "$GH_HOST" \\
  "$([ "$GH_TOKEN" = "${fakeToken}" ] && echo yes || echo no)" "$*" >> "${capturePath}"
exit 0
`
    );

    const cliEnv = {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: env.dir,
      GITHUB_TASK_DISPATCH_GH_BIN: path.join(fakeBinDir, 'gh'),
      GITHUB_TASK_DISPATCH_GIT_BIN: path.join(fakeBinDir, 'git'),
      PATH: `${fakeBinDir}:${process.env.PATH || ''}`,
      GH_TOKEN: 'ambient-hostile-tok',
    };

    // 1. Add account via stdin without echoing plaintext token
    const addRes = await execFileAsync(
      '/bin/sh',
      [
        '-c',
        `printf '%s\\n' '${fakeToken}' | "${process.execPath}" "${CLI_ENTRY}" github account add --id ghacct:ci --label CI --source token --token-stdin`,
      ],
      { env: cliEnv }
    );
    assert.equal(addRes.stdout.includes(fakeToken), false);
    const addedJson = JSON.parse(addRes.stdout);
    assert.equal(addedJson.account.id, 'ghacct:ci');
    assert.equal(addedJson.account.login, 'ci-bot');

    // 2. List, verify & discover
    const listRes = await execFileAsync(process.execPath, [CLI_ENTRY, 'github', 'account', 'list'], {
      env: cliEnv,
    });
    assert.equal(listRes.stdout.includes(fakeToken), false);
    assert.equal(JSON.parse(listRes.stdout).accounts.length, 1);

    const verifyRes = await execFileAsync(
      process.execPath,
      [CLI_ENTRY, 'github', 'account', 'verify', '--id', 'ghacct:ci'],
      { env: cliEnv }
    );
    assert.equal(verifyRes.stdout.includes(fakeToken), false);
    assert.equal(JSON.parse(verifyRes.stdout).ok, true);
    assert.equal(JSON.parse(verifyRes.stdout).login, 'ci-bot');

    // 3. repo add & role upsert with --github-account / --clear-github-account
    const repoAdd = await execFileAsync(
      process.execPath,
      [CLI_ENTRY, 'repo', 'add', '--repo', 'acme/app', '--local-path', env.dir, '--github-account', 'ghacct:ci'],
      { env: cliEnv }
    );
    assert.equal(JSON.parse(repoAdd.stdout).repo.githubAccountId, 'ghacct:ci');

    const roleCreate = await execFileAsync(
      process.execPath,
      [
        CLI_ENTRY,
        'role',
        'upsert',
        '--json',
        JSON.stringify({
          repo: 'acme/app',
          unit: 'Worker-A',
          role: 'worker',
          poolMembers: [{ unit: 'Worker-A' }],
        }),
      ],
      { env: cliEnv }
    );
    const workerSubId = JSON.parse(roleCreate.stdout).subscription.id;

    const roleUpsert = await execFileAsync(
      process.execPath,
      [
        CLI_ENTRY,
        'role',
        'upsert',
        '--sub',
        workerSubId,
        '--member',
        'Worker-A',
        '--github-account',
        'ghacct:ci',
      ],
      { env: cliEnv }
    );
    assert.equal(JSON.parse(roleUpsert.stdout).subscription.poolMembers[0].githubAccountId, 'ghacct:ci');

    // 4. github exec --account ghacct:ci -- gh ... and git ...
    await execFileAsync(
      process.execPath,
      [CLI_ENTRY, 'github', 'exec', '--account', 'ghacct:ci', '--', 'gh', 'api', 'repos/acme/app'],
      { env: cliEnv }
    );
    await execFileAsync(
      process.execPath,
      [CLI_ENTRY, 'github', 'exec', '--account', 'ghacct:ci', '--', 'git', 'fetch', 'origin'],
      { env: cliEnv }
    );

    const captured = fs.readFileSync(capturePath, 'utf8').trim().split('\n');
    assert.equal(captured.length, 2);
    assert.match(captured[0], /^gh_call\|host=\|has_tok=yes\|args=api repos\/acme\/app$/);
    assert.match(
      captured[1],
      /^git_call\|prompt=0\|cnt=4\|k0=credential\.helper\|v0=\|k1=credential\.helper\|v1=.*auth git-credential\|host=\|has_tok=yes\|args=fetch origin$/
    );

    // Verify helper env builder works directly too
    const gitEnv = buildIsolatedGitEnv({ token: 'tok-x', host: 'github.com', ghBin: 'gh' });
    assert.equal(gitEnv.GIT_TERMINAL_PROMPT, '0');
    assert.equal(Number(gitEnv.GIT_CONFIG_COUNT) >= 2, true);
    assert.equal(gitEnv.GIT_CONFIG_KEY_0, 'credential.helper');
    assert.equal(gitEnv.GIT_CONFIG_VALUE_0, '');
    assert.match(gitEnv.GIT_CONFIG_VALUE_1, /^!.*auth git-credential$/);

    // 5. Fail closed when invoking github exec for missing account
    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [CLI_ENTRY, 'github', 'exec', '--account', 'ghacct:missing', '--', 'gh', 'api', 'user'],
          { env: cliEnv }
        ),
      (err) =>
        Number(err.code) !== 0 &&
        /github_account_auth_failed|not configured|does not exist/i.test(`${err.stderr}${err.stdout}`)
    );

    // 6. Unbind repo + member, then remove account cleanly
    const repoClear = await execFileAsync(
      process.execPath,
      [CLI_ENTRY, 'repo', 'upsert', '--repo', 'acme/app', '--clear-github-account'],
      { env: cliEnv }
    );
    assert.equal(JSON.parse(repoClear.stdout).repo.githubAccountId || '', '');

    const roleClear = await execFileAsync(
      process.execPath,
      [CLI_ENTRY, 'role', 'upsert', '--sub', workerSubId, '--member', 'Worker-A', '--clear-github-account'],
      { env: cliEnv }
    );
    assert.equal(JSON.parse(roleClear.stdout).subscription.poolMembers[0].githubAccountId || '', '');

    await execFileAsync(
      process.execPath,
      [CLI_ENTRY, 'github', 'account', 'remove', '--id', 'ghacct:ci', '--unbind'],
      { env: cliEnv }
    );
    const listAfter = await execFileAsync(process.execPath, [CLI_ENTRY, 'github', 'account', 'list'], {
      env: cliEnv,
    });
    assert.equal(JSON.parse(listAfter.stdout).accounts.length, 0);
  } finally {
    env.cleanup();
  }
});

test('identity readback hard assertion blocks PR author, Judge review, and factory:lease mismatches while unbound setups incur zero false positives', async () => {
  const env = makeTempEnv('gtd-gh-audit-');
  try {
    const seeded = seedTwoAccountSetup(env, { bindRepo: false });
    const cfg = await seeded.initCfg();
    const nowMs = Date.parse('2026-12-21T13:00:00Z');
    const labelUpdates = [];

    const mockExec = async (_bin, args, opts = {}) => {
      const joined = args.join(' ');
      if (joined.startsWith('auth status')) {
        return { stdout: 'Logged in to github.com account default-octocat', stderr: '' };
      }
      if (joined.includes('api user')) {
        if (opts?.env?.GH_TOKEN === seeded.workerToken) return { stdout: JSON.stringify({ login: 'worker-bot' }), stderr: '' };
        if (opts?.env?.GH_TOKEN === seeded.judgeToken) return { stdout: JSON.stringify({ login: 'judge-bot' }), stderr: '' };
        return { stdout: JSON.stringify({ login: 'default-octocat' }), stderr: '' };
      }
      if (joined.includes('/labels') || joined.startsWith('issue edit ')) {
        labelUpdates.push([...args]);
        return { stdout: '[]', stderr: '' };
      }
      if (joined.includes('/issues/77/comments')) {
        return { stdout: '[]', stderr: '' };
      }
      if (joined.includes('/issues/77')) {
        return {
          stdout: JSON.stringify({
            number: 77,
            state: 'open',
            user: { login: 'octocat' },
            assignees: [],
            labels: [{ name: 'stage:work' }],
          }),
          stderr: '',
        };
      }
      return { stdout: '[]', stderr: '' };
    };

    // Case 1: Worker bound to worker-bot, issue #10 leased to worker-bot, PR #42 ("Closes #10") opened by judge-bot!
    const defaultScope = 'github.com|default|acme/app';
    env.db.upsertRepoItem(
      makeItem({
        scopeKey: defaultScope,
        number: 10,
        labels: ['stage:judge'],
        stage: 'stage:judge',
      }),
      nowMs
    );
    env.db.upsertRepoEvents(defaultScope, 10, [
      {
        event_uid: 'comment:100',
        event_type: 'comment',
        author_login: 'worker-bot',
        body: '<!-- factory:lease {"issue":10,"slot":"default","unit":"Worker-A","status":"active","expiresAt":"2026-12-21T15:00:00Z"} -->',
        created_at_iso: '2026-12-21T12:50:00Z',
        created_at_ms: nowMs - 60_000,
      },
    ]);
    env.db.upsertRepoItem(
      makeItem({
        scopeKey: defaultScope,
        number: 42,
        kind: 'pr',
        is_pr: 1,
        title: 'feat: PR opened under wrong account',
        body: 'Closes #10',
        author_login: 'judge-bot',
        labels: ['stage:judge'],
        stage: 'stage:judge',
        html_url: 'https://github.com/acme/app/pull/42',
      }),
      nowMs
    );
    // Case 2: PR #42 ALSO has a Judge verdict comment authored by worker-bot instead of judge-bot
    env.db.upsertRepoEvents(defaultScope, 42, [
      {
        event_uid: 'comment:420',
        event_type: 'comment',
        author_login: 'worker-bot',
        body: '【Judge】审核结论：PASS，同意合入\n<!-- wake:Merge-Queue:panel -->',
        created_at_iso: '2026-12-21T12:55:00Z',
        created_at_ms: nowMs - 30_000,
      },
    ]);
    // Case 3: Issue #11 has a factory:lease comment authored by rogue-bot instead of worker-bot
    env.db.upsertRepoItem(
      makeItem({
        scopeKey: defaultScope,
        number: 11,
        labels: ['stage:work'],
        stage: 'stage:work',
      }),
      nowMs
    );
    env.db.upsertRepoEvents(defaultScope, 11, [
      {
        event_uid: 'comment:110',
        event_type: 'comment',
        author_login: 'rogue-bot',
        body: '<!-- factory:lease {"issue":11,"slot":"default","unit":"Worker-A","status":"active","expiresAt":"2026-12-21T15:00:00Z"} -->',
        created_at_iso: '2026-12-21T12:58:00Z',
        created_at_ms: nowMs - 10_000,
      },
    ]);

    const tick = await runTickOnce(env.db, cfg, {
      nowMs,
      execFn: mockExec,
      env: buildIsolatedEnv(),
      includeChannels: false,
      skipSync: true,
      skipProjectSync: true,
      secretsPath: env.secretsPath,
    });

    // Neither PR #42 (Judge) nor Issue #11 (Worker) may be dispatched because both are blocked by identity audit!
    const dispatchedOn42Or11 = tick.dispatchResults.filter((d) => d.number === 42 || d.number === 11);
    assert.equal(dispatchedOn42Or11.length, 0);

    // Both #42 and #11 must be marked stage:blocked locally & remotely via GitHub labels API
    assert.equal(env.db.getRepoItem(defaultScope, 42).stage, 'stage:blocked');
    assert.equal(env.db.getRepoItem(defaultScope, 11).stage, 'stage:blocked');
    assert.ok(
      labelUpdates.some((args) => args.join(' ').includes('/issues/42/labels') && args.includes('labels[]=stage:blocked'))
    );
    assert.ok(
      labelUpdates.some((args) => args.join(' ').includes('/issues/11/labels') && args.includes('labels[]=stage:blocked'))
    );

    const kv = env.db.getKv(GITHUB_IDENTITY_MISMATCH_KV, null);
    const repoAlerts = Object.values(kv[defaultScope] || {});
    const actionTypes = new Set(repoAlerts.map((a) => a.actionType));
    assert.ok(actionTypes.has('pr_author'), 'must flag PR author mismatch');
    assert.ok(actionTypes.has('judge_comment') || actionTypes.has('judge_review'), 'must flag Judge comment/review mismatch');
    assert.ok(actionTypes.has('factory_lease'), 'must flag factory:lease author mismatch');

    const serializedKv = JSON.stringify(kv);
    assert.equal(serializedKv.includes(seeded.workerToken), false);
    assert.equal(serializedKv.includes(seeded.judgeToken), false);

    // Direct claimAndVerifyLeaseWithReadback also rejects when post/readback comment author != expectedLogin
    env.db.upsertRepoItem(makeItem({ scopeKey: defaultScope, number: 12, labels: ['stage:work'], stage: 'stage:work' }), nowMs);
    const claimExec = async (_bin, args, opts = {}) => {
      const joined = args.join(' ');
      if (joined.includes('api user')) {
        return { stdout: JSON.stringify({ login: 'worker-bot' }), stderr: '' };
      }
      if (joined.includes('/issues/12/comments') && joined.includes('POST')) {
        const bodyArg = args[args.indexOf('-f') + 1] || '';
        const created = {
          id: 9901,
          user: { login: 'wrong-author-bot' },
          body: String(bodyArg).replace(/^body=/, ''),
          created_at: '2026-12-21T13:01:00Z',
        };
        return { stdout: JSON.stringify(created), stderr: '' };
      }
      if (joined.includes('/issues/12')) {
        return {
          stdout: JSON.stringify({
            number: 12,
            state: 'open',
            user: { login: 'octocat' },
            assignees: [],
            labels: [{ name: 'stage:work' }],
          }),
          stderr: '',
        };
      }
      return { stdout: '[]', stderr: '' };
    };
    const claimRes = await claimAndVerifyLeaseWithReadback(env.db, {
      subscription: cfg.subscriptions[0],
      target: { slot: 'default', unit: 'Worker-A', kind: 'pool' },
      item: makeItem({ number: 12 }),
      accountId: 'ghacct:worker',
      expectedLogin: 'worker-bot',
      cfg,
      secretsPath: env.secretsPath,
      instanceId: 'inst-1',
      nowMs: nowMs + 60_000,
      execFn: claimExec,
    });
    assert.equal(claimRes.ok, false);
    assert.equal(claimRes.code, 'github_identity_mismatch');
    assert.equal(claimRes.expectedLogin, 'worker-bot');
    assert.equal(claimRes.actualLogin, 'wrong-author-bot');

    // Unbound setup: fast-path returns false -> zero audit overhead & zero false positives
    const unboundCfg = normalizeConfig({
      ...cfg,
      repos: [{ repo: 'acme/app', localPath: env.dir, enabled: true }],
      subscriptions: cfg.subscriptions.map((s) => ({
        ...s,
        githubAccountId: '',
        rules: { ...s.rules, claimReadback: false },
        poolMembers: (s.poolMembers || []).map((m) => ({ ...m, githubAccountId: '' })),
      })),
    });
    assert.equal(hasAnyScopedGithubBinding(unboundCfg, unboundCfg.repos[0]), false);
    const unboundEnv = makeTempEnv('gtd-gh-unbound-');
    try {
      unboundEnv.db.upsertRepoItem(
        makeItem({ scopeKey: 'github.com|default|acme/app', number: 77, labels: ['stage:work'], stage: 'stage:work' }),
        nowMs
      );
      unboundEnv.db.upsertRepoEvents('github.com|default|acme/app', 77, [
        {
          event_uid: 'comment:770',
          event_type: 'comment',
          author_login: 'random-human',
          body: '【Judge】审核结论：PASS',
          created_at_iso: '2026-12-21T12:55:00Z',
          created_at_ms: nowMs,
        },
      ]);
      const tickUnbound = await runTickOnce(unboundEnv.db, unboundCfg, {
        nowMs,
        execFn: mockExec,
        env: buildIsolatedEnv(),
        includeChannels: false,
        skipSync: true,
        skipProjectSync: true,
      });
      assert.equal(unboundEnv.db.getRepoItem('github.com|default|acme/app', 77).stage, 'stage:work');
      assert.equal(unboundEnv.db.getKv(GITHUB_IDENTITY_MISMATCH_KV, null), null);
      assert.equal(tickUnbound.dispatchResults.length, 1);
      assert.equal(tickUnbound.dispatchResults[0].status, 'pending_pane');
    } finally {
      unboundEnv.cleanup();
    }
  } finally {
    env.cleanup();
  }
});

test('rework regressions: syncRepo reconcile auth failure, factory fail-closed, import label scope, retry identity mismatch, bound-only tick & stdin passthrough', async () => {
  const env = makeTempEnv('gtd-gh-rework-');
  try {
    const nowMs = Date.parse('2026-12-21T16:10:00Z');
    const seeded = seedTwoAccountSetup(env, { bindRepo: true });
    const cfg = await seeded.initCfg();
    saveConfig(cfg, env.cfgPath);

    // 1. parseGhAuthStatusOutput uses normalizeGithubLogin (drops whitespace/leading-dash invalid logins)
    const parsedAccounts = parseGhAuthStatusOutput([
      'github.com',
      '  ✓ Logged in to github.com account @valid-user (keyring)',
      '  ✓ Logged in to github.com account -invalid-flag (keyring)',
    ].join('\n'));
    assert.deepEqual(
      parsedAccounts.map((a) => a.login),
      ['valid-user']
    );

    // 2. syncRepo reconciliation catch must fail-closed on github_account_auth_failed
    env.db.upsertRepoItem(makeItem({ number: 50, state: 'open' }), nowMs);
    const syncAuthFailExec = async (_bin, args) => {
      const joined = args.join(' ');
      if (joined.includes('/repos/acme/app/issues?state=open')) {
        return { stdout: 'HTTP/1.1 200 OK\r\nETag: "e1"\r\n\r\n[]', stderr: '' };
      }
      if (joined.includes('/repos/acme/app/issues/50')) {
        const err = new Error('HTTP 401 Bad credentials');
        err.stderr = 'HTTP 401 Bad credentials';
        throw err;
      }
      return { stdout: '[]', stderr: '' };
    };
    const reconcileRes = await syncRepo(env.db, cfg.repos[0], {
      cfg,
      secretsPath: env.secretsPath,
      nowMs,
      execFn: syncAuthFailExec,
    });
    assert.equal(reconcileRes.code, 'github_account_auth_failed');
    assert.equal(reconcileRes.transient, false);
    assert.ok(env.db.getRepoSyncState('github.com|ghacct:repo|acme/app').last_error.includes('401'));

    // 3. opApplyPreset / opInitFactory must fail-closed when repo binds missing githubAccountId (never fall back to default cache)
    setGhAuthCacheEntry(env.db, '', { ok: true, login: 'host-default-user', checkedAt: nowMs }, nowMs);
    const brokenCfg = {
      ...cfg,
      repos: [{ repo: 'acme/app', localPath: env.dir, enabled: true, githubAccountId: 'ghacct:deleted' }],
    };
    await assert.rejects(
      () => opApplyPreset(env.db, brokenCfg, { repo: 'acme/app', preset: 'simple', configPath: env.cfgPath }),
      (err) => err?.code === 'github_account_auth_failed'
    );
    await assert.rejects(
      () => opInitFactory(env.db, brokenCfg, { repo: 'acme/app', dryRun: true, configPath: env.cfgPath }),
      (err) => err?.code === 'github_account_auth_failed'
    );

    // 4. opImportFactory forwards cfg and scoped accountId to syncMissingRepoLabels
    const importDir = path.join(env.dir, 'import-repo');
    fs.mkdirSync(path.join(importDir, 'factory'), { recursive: true });
    fs.writeFileSync(
      path.join(importDir, 'factory', 'config.json'),
      JSON.stringify({
        repo: 'acme/imported',
        subscriptions: [
          { id: 'worker', name: 'Worker', unit: 'Worker-A', role: 'worker', rules: { allLabels: ['stage:work'] } },
        ],
      }),
      'utf8'
    );
    const seedImportedCfg = normalizeConfig({
      ...cfg,
      repos: [
        ...cfg.repos,
        { repo: 'acme/imported', localPath: importDir, enabled: true, githubAccountId: 'ghacct:repo' },
      ],
    });
    saveConfig(seedImportedCfg, env.cfgPath);
    const importLabelTokens = [];
    const importExec = async (_bin, args, opts = {}) => {
      const joined = args.join(' ');
      if (joined.includes('/repos/acme/imported/labels')) {
        importLabelTokens.push(opts?.env?.GH_TOKEN || '');
        return { stdout: '[]', stderr: '' };
      }
      return { stdout: '{}', stderr: '' };
    };
    const importRes = await opImportFactory(env.db, seedImportedCfg, {
      repo: 'acme/imported',
      localPath: importDir,
      syncMissingLabels: true,
      configPath: env.cfgPath,
      secretsPath: env.secretsPath,
      execFn: importExec,
    });
    assert.equal(importRes.applied, true);
    assert.equal(importRes.labelSyncWarning || '', '');
    assert.ok(importLabelTokens.length > 0 && importLabelTokens.every((t) => t === seeded.repoToken));

    // 5. processDueRetries detects github_identity_mismatch on claimAndVerifyLeaseWithReadback,
    // records mismatch KV, marks stage:blocked locally & remotely, and avoids probing default auth when all repos bound
    env.db.upsertRepoItem(
      makeItem({ number: 66, labels: ['stage:work'], stage: 'stage:work' }),
      nowMs
    );
    const retryEventKey = 'rule:sub:acme__app:worker:github.com|ghacct:repo|acme/app#66:e1';
    env.db.claimDispatchEvent({
      eventKey: retryEventKey,
      subscriptionId: 'sub:acme__app:worker',
      scopeKey: 'github.com|ghacct:repo|acme/app',
      repo: 'acme/app',
      number: 66,
      unit: 'Worker-A',
      slot: 'default',
      routeMode: 'ephemeral',
      ruleReason: 'stage_enter',
      nowMs: nowMs - 10_000,
    });
    env.db.updateDispatchStatus(
      retryEventKey,
      'failed',
      { detail: 'transient error', retryCount: 1, nextRetryAt: nowMs - 1_000 },
      nowMs - 10_000
    );

    let defaultUserProbeCount = 0;
    const retryBlockedLabels = [];
    const retryAlerts = [];
    const retryExec = async (_bin, args, opts = {}) => {
      const joined = args.join(' ');
      const tok = opts?.env?.GH_TOKEN || '';
      if (joined.includes('api user')) {
        if (!tok) defaultUserProbeCount += 1;
        if (tok === seeded.workerToken) return { stdout: JSON.stringify({ login: 'worker-bot' }), stderr: '' };
        if (tok === seeded.repoToken) return { stdout: JSON.stringify({ login: 'repo-bot' }), stderr: '' };
        return { stdout: JSON.stringify({ login: 'host-default' }), stderr: '' };
      }
      if (joined.includes('/issues/66/comments') && joined.includes('POST')) {
        const bodyArg = args[args.indexOf('-f') + 1] || '';
        return {
          stdout: JSON.stringify({
            id: 9966,
            user: { login: 'rogue-bot' },
            body: String(bodyArg).replace(/^body=/, ''),
            created_at: '2026-12-21T16:10:00Z',
          }),
          stderr: '',
        };
      }
      if (joined.includes('/issues/66/labels')) {
        retryBlockedLabels.push(args);
        return { stdout: '[]', stderr: '' };
      }
      if (joined.includes('/issues/66')) {
        return {
          stdout: JSON.stringify({
            number: 66,
            state: 'open',
            user: { login: 'octocat' },
            assignees: [],
            labels: [{ name: 'stage:work' }],
          }),
          stderr: '',
        };
      }
      return { stdout: '[]', stderr: '' };
    };

    const retryResults = await processDueRetries(env.db, cfg, {
      nowMs,
      execFn: retryExec,
      env: buildIsolatedEnv(),
      notifyFn: async (title, text) => {
        retryAlerts.push({ title, text });
      },
      secretsPath: env.secretsPath,
    });
    assert.equal(retryResults[0]?.code, 'github_identity_mismatch');
    assert.equal(env.db.getRepoItem('github.com|ghacct:repo|acme/app', 66).stage, 'stage:blocked');
    assert.ok(
      retryBlockedLabels.some((args) => args.includes('labels[]=stage:blocked')),
      'processDueRetries must add stage:blocked on GitHub'
    );
    const retryMismatchKv = env.db.getKv(GITHUB_IDENTITY_MISMATCH_KV, null);
    assert.ok(
      Object.values(retryMismatchKv?.['github.com|ghacct:repo|acme/app'] || {}).some(
        (m) => Number(m.number) === 66 && m.actionType === 'factory_lease'
      ),
      'processDueRetries must persist github_identity_mismatch alert'
    );
    assert.ok(retryAlerts.length > 0, 'processDueRetries must notify Control on identity mismatch');

    // Clear default auth cache & verify runTickOnce with all repos bound does NOT probe default gh user
    setGhAuthCacheEntry(env.db, '', null, nowMs);
    defaultUserProbeCount = 0;
    await runTickOnce(env.db, seedImportedCfg, {
      nowMs: nowMs + 60_000,
      execFn: retryExec,
      env: buildIsolatedEnv(),
      includeChannels: false,
      skipSync: true,
      skipProjectSync: true,
      secretsPath: env.secretsPath,
    });
    assert.equal(defaultUserProbeCount, 0, 'bound-only config must not probe host default gh account');

    // 6. github exec passes stdin through to child process (e.g. gh --body-file -)
    const stdinBin = path.join(env.dir, 'mock-gh-stdin.mjs');
    writeExecutableScript(
      stdinBin,
      `#!/usr/bin/env node
import fs from 'node:fs';
const input = fs.readFileSync(0, 'utf8');
process.stdout.write('STDIN:' + input);
`
    );
    const execStdinStdout = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [CLI_ENTRY, 'github', 'exec', '--account', 'ghacct:worker', '--', 'gh', 'pr', 'create', '--body-file', '-'],
        {
          env: buildIsolatedEnv({
            GITHUB_TASK_DISPATCH_DATA_DIR: env.dir,
            GITHUB_TASK_DISPATCH_GH_BIN: stdinBin,
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );
      let out = '';
      let err = '';
      child.stdout.on('data', (c) => (out += c.toString('utf8')));
      child.stderr.on('data', (c) => (err += c.toString('utf8')));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve(out);
        else reject(new Error(`exit=${code}: ${err}`));
      });
      child.stdin.end('hello from pipe');
    });
    assert.equal(execStdinStdout, 'STDIN:hello from pipe');
  } finally {
    env.cleanup();
  }
});

test('PR #114 closures: syncFactoryLabels/initFactoryRepository code passthrough, EPIPE-safe stdin passthrough, and stage:judge external review scoping', async () => {
  const env = makeTempEnv('gtd-gh-pr114-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  try {
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
    const nowMs = Date.parse('2026-12-22T01:00:00Z');
    const seeded = seedTwoAccountSetup(env, { bindRepo: true });
    const cfg = await seeded.initCfg();
    saveConfig(cfg, env.cfgPath);

    // 1. Item 5: syncFactoryLabels preserves err.code on results[idx], and initFactoryRepository rethrows with err.code
    const authFailExec = async () => {
      const err = new Error('GitHub account "ghacct:repo" authentication failed (401)');
      err.code = 'github_account_auth_failed';
      throw err;
    };
    const labelRes = await syncFactoryLabels('acme/app', {
      labels: [{ name: 'stage:work', color: '10B981', description: 'work' }],
      execFn: authFailExec,
    });
    assert.equal(labelRes.failedCount, 1);
    assert.equal(labelRes.results[0].code, 'github_account_auth_failed');

    await assert.rejects(
      () =>
        initFactoryRepository(cfg, {
          repo: 'acme/app',
          localPath: env.dir,
          syncLabels: true,
          writeScaffold: false,
          applySubscriptions: false,
          configPath: env.cfgPath,
          execFn: authFailExec,
        }),
      (err) => err?.code === 'github_account_auth_failed'
    );

    // 2. Item 6: execWithStdinPassthrough handles EPIPE cleanly when child exits early without draining stdin
    const fakeBinDir = path.join(env.dir, 'bin-epipe');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    writeExecutableScript(
      path.join(fakeBinDir, 'gh'),
      `#!/bin/sh
if [ "$1" = "api" ] && [ "$2" = "user" ]; then
  printf '{"login":"worker-bot"}\\n'
  exit 0
fi
printf 'early-exit\\n'
exit 0
`
    );
    const largeInput = 'x'.repeat(512 * 1024);
    const epipeStdout = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [CLI_ENTRY, 'github', 'exec', '--account', 'ghacct:worker', '--', 'gh', 'issue', 'view', '1'],
        {
          env: buildIsolatedEnv({
            GITHUB_TASK_DISPATCH_DATA_DIR: env.dir,
            GITHUB_TASK_DISPATCH_GH_BIN: path.join(fakeBinDir, 'gh'),
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );
      let out = '';
      let err = '';
      child.stdout.on('data', (c) => (out += c.toString('utf8')));
      child.stderr.on('data', (c) => (err += c.toString('utf8')));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve(out);
        else reject(new Error(`exit=${code}: ${err}`));
      });
      child.stdin.on('error', () => {});
      child.stdin.end(largeInput);
    });
    assert.equal(epipeStdout.trim(), 'early-exit');

    // 3. Item 7: stage:judge external maintainer ordinary PR Reviews do NOT false-trigger stage:blocked,
    //    while signed / verdict / wake / dispatch-matched reviews by wrong author ARE strictly blocked
    const pr40 = makeItem({
      number: 40,
      kind: 'pr',
      is_pr: 1,
      title: 'External maintainer review should not block',
      body: 'Standalone PR',
      author_login: 'external-contributor',
      labels: ['stage:judge'],
      stage: 'stage:judge',
      html_url: 'https://github.com/acme/app/pull/40',
    });
    env.db.upsertRepoItem(pr40, nowMs);

    // Record a Judge dispatch on PR #40 with session/delivery identifiers
    const judgeEventKey = 'rule:sub:acme__app:judge:github.com|ghacct:repo|acme/app#40:e1';
    env.db.claimDispatchEvent({
      eventKey: judgeEventKey,
      subscriptionId: 'sub:acme__app:judge',
      scopeKey: 'github.com|ghacct:repo|acme/app',
      repo: 'acme/app',
      number: 40,
      unit: 'Judge',
      slot: 'default',
      routeMode: 'ephemeral',
      ruleReason: 'stage_enter',
      nowMs: nowMs - 30_000,
    });
    env.db.updateDispatchStatus(
      judgeEventKey,
      'sent',
      {
        targetConversationId: 'conv-judge-session-40',
        deliveryId: 'deliv-judge-40',
      },
      nowMs - 30_000
    );

    // Ordinary external maintainer reviews + inbound wake:judge comment -> ZERO mismatches!
    env.db.upsertRepoEvents('github.com|ghacct:repo|acme/app', 40, [
      {
        event_uid: 'review:4001',
        event_type: 'review',
        author_login: 'external-maintainer',
        review_state: 'COMMENTED',
        body: 'Looks clean overall, one small naming question.',
        created_at_iso: '2026-12-22T01:00:10Z',
        created_at_ms: nowMs + 10_000,
      },
      {
        event_uid: 'review:4002',
        event_type: 'review',
        author_login: 'another-reviewer',
        review_state: 'APPROVED',
        body: '',
        created_at_iso: '2026-12-22T01:00:15Z',
        created_at_ms: nowMs + 15_000,
      },
      {
        event_uid: 'comment:4003',
        event_type: 'comment',
        author_login: 'worker-bot',
        body: '<!-- wake:judge:ready -->\nReady for Judge review.',
        created_at_iso: '2026-12-22T01:00:20Z',
        created_at_ms: nowMs + 20_000,
      },
      // Valid Judge review by expected judge-bot
      {
        event_uid: 'review:4004',
        event_type: 'review',
        author_login: 'judge-bot',
        review_state: 'APPROVED',
        body: '【Judge】审核结论：PASS',
        created_at_iso: '2026-12-22T01:00:25Z',
        created_at_ms: nowMs + 25_000,
      },
    ]);

    const cleanMismatches = detectGithubIdentityMismatchesForRepo(env.db, cfg, cfg.repos[0], {
      allRepoItems: [pr40],
    });
    assert.deepEqual(cleanMismatches, []);

    // Now test strict blocking when review/comment has factory signature or matches dispatch session/target under wrong author
    const pr41 = makeItem({
      number: 41,
      kind: 'pr',
      is_pr: 1,
      title: 'Signed or dispatch-matched wrong-author reviews must block',
      body: 'Standalone PR',
      author_login: 'external-contributor',
      labels: ['stage:judge'],
      stage: 'stage:judge',
      html_url: 'https://github.com/acme/app/pull/41',
    });
    env.db.upsertRepoItem(pr41, nowMs);
    const judgeEventKey41 = 'rule:sub:acme__app:judge:github.com|ghacct:repo|acme/app#41:e1';
    env.db.claimDispatchEvent({
      eventKey: judgeEventKey41,
      subscriptionId: 'sub:acme__app:judge',
      scopeKey: 'github.com|ghacct:repo|acme/app',
      repo: 'acme/app',
      number: 41,
      unit: 'Judge',
      slot: 'default',
      routeMode: 'ephemeral',
      ruleReason: 'stage_enter',
      nowMs: nowMs - 20_000,
    });
    env.db.updateDispatchStatus(
      judgeEventKey41,
      'sent',
      {
        targetConversationId: 'conv-judge-session-41',
        deliveryId: 'deliv-judge-41',
      },
      nowMs - 20_000
    );

    env.db.upsertRepoEvents('github.com|ghacct:repo|acme/app', 41, [
      // Signed with 【Judge】 by wrong author
      {
        event_uid: 'review:4101',
        event_type: 'review',
        author_login: 'worker-bot',
        review_state: 'APPROVED',
        body: '【Judge】LGTM',
        created_at_iso: '2026-12-22T01:00:10Z',
        created_at_ms: nowMs + 10_000,
      },
      // Verdict marker without 【Judge】 by wrong author
      {
        event_uid: 'review:4102',
        event_type: 'review',
        author_login: 'worker-bot',
        review_state: 'REQUEST_CHANGES',
        body: '<!-- factory:verdict FAIL -->\nNeeds fixes',
        created_at_iso: '2026-12-22T01:00:15Z',
        created_at_ms: nowMs + 15_000,
      },
      // Downstream wake marker without 【Judge】 by wrong author
      {
        event_uid: 'review:4103',
        event_type: 'review',
        author_login: 'worker-bot',
        review_state: 'COMMENTED',
        body: '<!-- wake:worker:rework -->\nPlease add test',
        created_at_iso: '2026-12-22T01:00:20Z',
        created_at_ms: nowMs + 20_000,
      },
      // Unsigned review matching recorded dispatch session ID
      {
        event_uid: 'review:4104',
        event_type: 'review',
        author_login: 'worker-bot',
        review_state: 'COMMENTED',
        body: 'Session ref: conv-judge-session-41',
        created_at_iso: '2026-12-22T01:00:25Z',
        created_at_ms: nowMs + 25_000,
      },
    ]);

    const strictMismatches = detectGithubIdentityMismatchesForRepo(env.db, cfg, cfg.repos[0], {
      allRepoItems: [pr41],
    });
    assert.equal(strictMismatches.length, 4);
    assert.deepEqual(
      strictMismatches.map((m) => m.entityUid).sort(),
      ['review:4101', 'review:4102', 'review:4103', 'review:4104']
    );
    assert.ok(strictMismatches.every((m) => m.actionType === 'judge_review' && m.actualLogin === 'worker-bot'));
  } finally {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  }
});
