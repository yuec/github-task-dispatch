import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../src/shared/config.mjs';
import { setChannelSecret } from '../src/shared/channels/index.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import {
  clearGithubProjectSyncBackoff,
  computeProjectMirrorHash,
  getGithubProjectSyncState,
  isGithubRateLimitError,
  MISSING_PROJECT_SCOPE_HINT,
  STAGE_TO_STATUS_MAP,
  syncRepoGithubProject,
} from '../src/shared/github-projects.mjs';
import { runTickOnce } from '../src/shared/orchestrator.mjs';
import { createSidecarRunner } from '../src/sidecar/daemon.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-proj-sync-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  return {
    dir,
    dbPath,
    cfgPath,
    secretsPath,
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeProjectConfig(overrides = {}) {
  return {
    enabled: true,
    number: 12,
    projectId: 'PVT_12',
    url: 'https://github.com/users/acme/projects/12',
    title: 'demo Task Dispatch',
    statusFieldId: 'PVTSSF_status',
    priorityFieldId: 'PVTSSF_prio',
    statusOptionIds: {
      Spec: 'opt_spec',
      Plan: 'opt_plan',
      Sensor: 'opt_sensor',
      Work: 'opt_work',
      Judge: 'opt_judge',
      'Human Gate': 'opt_human_gate',
      'Merge Queue': 'opt_merge_queue',
      Done: 'opt_done',
      Blocked: 'opt_blocked',
    },
    priorityOptionIds: {
      P0: 'opt_p0',
      P1: 'opt_p1',
      P2: 'opt_p2',
      P3: 'opt_p3',
    },
    mode: 'factory-v3',
    ...overrides,
  };
}

function seedItem(db, repo, overrides = {}) {
  const number = Number(overrides.number || 101);
  return db.upsertRepoItem(
    {
      scopeKey: overrides.scopeKey || `github.com|default|${repo}`,
      repo,
      number,
      kind: 'issue',
      title: `Task #${number}`,
      body: 'body',
      state: 'open',
      html_url: `https://github.com/${repo}/issues/${number}`,
      labels: ['stage:work', 'P2'],
      stage: 'stage:work',
      priority: 'P2',
      priority_rank: 2,
      updated_at_ms: 10_000,
      ...overrides,
    },
    10_000
  );
}

test('syncRepoGithubProject skips with zero API calls when disabled or missing projectId', async () => {
  const env = makeTempEnv();
  try {
    seedItem(env.db, 'acme/demo', { number: 1 });
    const calls = [];
    const execFn = async (_bin, args) => {
      calls.push(args);
      throw new Error('Must not invoke gh');
    };

    const resDisabled = await syncRepoGithubProject(
      env.db,
      { repo: 'acme/demo', githubProject: makeProjectConfig({ enabled: false }) },
      { execFn }
    );
    assert.equal(resDisabled.ok, true);
    assert.equal(resDisabled.skipped, true);
    assert.equal(resDisabled.reason, 'project_disabled');
    assert.equal(calls.length, 0);

    const resNoId = await syncRepoGithubProject(
      env.db,
      { repo: 'acme/demo', githubProject: makeProjectConfig({ enabled: true, projectId: '' }) },
      { execFn }
    );
    assert.equal(resNoId.ok, true);
    assert.equal(resNoId.skipped, true);
    assert.equal(resNoId.reason, 'project_disabled');
    assert.equal(calls.length, 0);
  } finally {
    env.cleanup();
  }
});

test('syncRepoGithubProject adds new item, skips unchanged with zero calls, updates changed stage/priority/closed one-way, and recovers deleted board item', async () => {
  const env = makeTempEnv();
  try {
    const repo = 'acme/demo';
    const project = makeProjectConfig();
    const repoConfig = { repo, githubProject: project };
    const ghCalls = [];
    let simulateDeletedOnBoard = false;

    const execFn = async (_bin, args) => {
      ghCalls.push(args);
      if (args[0] === 'project' && args[1] === 'item-add') {
        const url = args[args.indexOf('--url') + 1];
        const num = url.split('/').pop();
        return { stdout: JSON.stringify({ id: `PVTI_${num}_${ghCalls.length}` }) };
      }
      if (args[0] === 'project' && args[1] === 'item-edit') {
        if (simulateDeletedOnBoard) {
          simulateDeletedOnBoard = false;
          const err = new Error('Could not resolve to a node with the global id');
          err.stderr = err.message;
          throw err;
        }
        return { stdout: '' };
      }
      throw new Error(`Forbidden or unexpected gh call: ${args.join(' ')}`);
    };

    // 1. New open item added to board with Status=Work & Priority=P2
    seedItem(env.db, repo, { number: 101, stage: 'stage:work', priority: 'P2', state: 'open' });
    const firstRes = await syncRepoGithubProject(env.db, repoConfig, { nowMs: 1_000, execFn });
    assert.equal(firstRes.ok, true);
    assert.equal(firstRes.syncedCount, 1);
    assert.equal(firstRes.skippedUnchangedCount, 0);
    assert.equal(firstRes.results[0].status, 'Work');
    assert.equal(firstRes.results[0].priority, 'P2');
    assert.equal(ghCalls.length, 3); // item-add + item-edit(Status) + item-edit(Priority)
    assert.equal(
      ghCalls.every((a) => a[0] === 'project' && (a[1] === 'item-add' || a[1] === 'item-edit')),
      true
    );

    const savedMirror = env.db.getGithubProjectMirror(`github.com|default|${repo}`, 101);
    assert.ok(savedMirror?.project_item_id?.startsWith('PVTI_101_'));
    assert.equal(
      savedMirror.mirror_hash,
      computeProjectMirrorHash({ stage: 'stage:work', priority: 'P2', state: 'open' }, project)
    );

    // 2. Unchanged item -> ZERO API calls
    ghCalls.length = 0;
    const secondRes = await syncRepoGithubProject(env.db, repoConfig, { nowMs: 2_000, execFn });
    assert.equal(secondRes.ok, true);
    assert.equal(secondRes.syncedCount, 0);
    assert.equal(secondRes.skippedUnchangedCount, 1);
    assert.equal(ghCalls.length, 0);

    // 3. Stage change (stage:work -> stage:judge) -> ONLY 1 item-edit call for Status (reuses project_item_id, skips unchanged Priority)
    seedItem(env.db, repo, {
      number: 101,
      labels: ['stage:judge', 'P2'],
      stage: 'stage:judge',
      priority: 'P2',
      state: 'open',
      updated_at_ms: 20_000,
    });
    const stageChangeRes = await syncRepoGithubProject(env.db, repoConfig, { nowMs: 3_000, execFn });
    assert.equal(stageChangeRes.ok, true);
    assert.equal(stageChangeRes.syncedCount, 1);
    assert.equal(stageChangeRes.results[0].status, 'Judge');
    assert.equal(ghCalls.length, 1);
    assert.equal(ghCalls[0][1], 'item-edit');
    assert.equal(ghCalls[0][ghCalls[0].indexOf('--field-id') + 1], 'PVTSSF_status');
    assert.equal(ghCalls[0][ghCalls[0].indexOf('--single-select-option-id') + 1], 'opt_judge');

    // 4. Priority change (P2 -> P0) -> ONLY 1 item-edit call for Priority
    ghCalls.length = 0;
    seedItem(env.db, repo, {
      number: 101,
      labels: ['stage:judge', 'P0'],
      stage: 'stage:judge',
      priority: 'P0',
      priority_rank: 0,
      state: 'open',
      updated_at_ms: 30_000,
    });
    const prioChangeRes = await syncRepoGithubProject(env.db, repoConfig, { nowMs: 4_000, execFn });
    assert.equal(prioChangeRes.ok, true);
    assert.equal(prioChangeRes.syncedCount, 1);
    assert.equal(ghCalls.length, 1);
    assert.equal(ghCalls[0][ghCalls[0].indexOf('--field-id') + 1], 'PVTSSF_prio');
    assert.equal(ghCalls[0][ghCalls[0].indexOf('--single-select-option-id') + 1], 'opt_p0');

    // 5. Previously mirrored item closes -> moves to Done even though state=closed; historical unmirrored closed item is ignored
    ghCalls.length = 0;
    seedItem(env.db, repo, {
      number: 99,
      labels: ['stage:done'],
      stage: 'stage:done',
      priority: 'P3',
      state: 'closed',
      updated_at_ms: 5_000,
    });
    seedItem(env.db, repo, {
      number: 101,
      labels: ['stage:done', 'P0'],
      stage: 'stage:done',
      priority: 'P0',
      state: 'closed',
      updated_at_ms: 40_000,
    });
    const closeRes = await syncRepoGithubProject(env.db, repoConfig, { nowMs: 5_000, execFn });
    assert.equal(closeRes.ok, true);
    assert.equal(closeRes.syncedCount, 1);
    assert.equal(closeRes.results.some((r) => r.number === 99), false);
    assert.equal(closeRes.results[0].number, 101);
    assert.equal(closeRes.results[0].status, 'Done');

    // 6. If cached board item was deleted externally, re-adds and updates fields seamlessly
    ghCalls.length = 0;
    simulateDeletedOnBoard = true;
    seedItem(env.db, repo, {
      number: 101,
      labels: ['stage:work', 'P0'],
      stage: 'stage:work',
      priority: 'P0',
      state: 'open',
      updated_at_ms: 50_000,
    });
    const recoverRes = await syncRepoGithubProject(env.db, repoConfig, { nowMs: 6_000, execFn });
    assert.equal(recoverRes.ok, true);
    assert.equal(recoverRes.syncedCount, 1);
    assert.equal(ghCalls.some((a) => a[1] === 'item-add'), true);
    assert.equal(ghCalls.some((a) => a[1] === 'item-edit'), true);
  } finally {
    env.cleanup();
  }
});

test('syncRepoGithubProject backs off on missing_project_scope and 429 rate limit, warns once per episode, and recovers after backoff', async () => {
  const env = makeTempEnv();
  try {
    const repo = 'acme/demo';
    const project = makeProjectConfig();
    const repoConfig = { repo, githubProject: project };
    seedItem(env.db, repo, { number: 201, stage: 'stage:spec', priority: 'P1' });
    seedItem(env.db, repo, { number: 202, stage: 'stage:work', priority: 'P2' });

    let mode = 'missing_scope';
    const ghCalls = [];
    const warnings = [];

    const execFn = async (_bin, args) => {
      ghCalls.push(args);
      if (mode === 'missing_scope') {
        const err = new Error(`INSUFFICIENT_SCOPES: ${MISSING_PROJECT_SCOPE_HINT} token=ghp_fakeToken123456`);
        err.stderr = 'Your token has not been granted the required scopes (project)';
        throw err;
      }
      if (mode === 'rate_limit') {
        const err = new Error('HTTP 429: You have exceeded a secondary rate limit. Retry-After: 30');
        err.stderr = 'You have exceeded a secondary rate limit';
        throw err;
      }
      if (args[0] === 'project' && args[1] === 'item-add') {
        const url = args[args.indexOf('--url') + 1];
        return { stdout: JSON.stringify({ id: `PVTI_${url.split('/').pop()}` }) };
      }
      return { stdout: '' };
    };

    // Episode 1: missing_project_scope -> aborts immediately on first item, backs off 60s, warns ONCE
    const scopeFail1 = await syncRepoGithubProject(env.db, repoConfig, {
      nowMs: 100_000,
      scopeBackoffMs: 60_000,
      execFn,
      onWarning: (w) => warnings.push(w),
    });
    assert.equal(scopeFail1.ok, false);
    assert.equal(scopeFail1.aborted, true);
    assert.equal(scopeFail1.reason, 'missing_project_scope');
    assert.equal(scopeFail1.warned, true);
    assert.equal(scopeFail1.error.includes('ghp_fakeToken'), false);
    assert.equal(ghCalls.length, 1); // stopped before trying #202
    assert.equal(warnings.length, 1);

    // During backoff -> ZERO API calls, zero duplicate warnings
    ghCalls.length = 0;
    const duringBackoff = await syncRepoGithubProject(env.db, repoConfig, {
      nowMs: 120_000,
      scopeBackoffMs: 60_000,
      execFn,
      onWarning: (w) => warnings.push(w),
    });
    assert.equal(duringBackoff.skipped, true);
    assert.equal(duringBackoff.reason, 'missing_project_scope');
    assert.equal(duringBackoff.warned, false);
    assert.equal(ghCalls.length, 0);
    assert.equal(warnings.length, 1);

    // After backoff expires, still missing scope -> retries once, renews backoff, STILL only 1 warning total
    const scopeFail2 = await syncRepoGithubProject(env.db, repoConfig, {
      nowMs: 170_000,
      scopeBackoffMs: 60_000,
      execFn,
      onWarning: (w) => warnings.push(w),
    });
    assert.equal(scopeFail2.aborted, true);
    assert.equal(scopeFail2.warned, false);
    assert.equal(ghCalls.length, 1);
    assert.equal(warnings.length, 1);

    // Scope granted -> after backoff expires, syncs both items and clears backoff
    mode = 'ok';
    ghCalls.length = 0;
    const recoveredScope = await syncRepoGithubProject(env.db, repoConfig, {
      nowMs: 240_000,
      scopeBackoffMs: 60_000,
      execFn,
      onWarning: (w) => warnings.push(w),
    });
    assert.equal(recoveredScope.ok, true);
    assert.equal(recoveredScope.syncedCount, 2);
    assert.equal(getGithubProjectSyncState(env.db, repo)?.backoffUntil, 0);

    // Episode 2: 429 / secondary rate limit on a stage change
    assert.equal(isGithubRateLimitError('You have exceeded a secondary rate limit'), true);
    seedItem(env.db, repo, {
      number: 201,
      labels: ['stage:work', 'P1'],
      stage: 'stage:work',
      priority: 'P1',
      updated_at_ms: 300_000,
    });
    mode = 'rate_limit';
    ghCalls.length = 0;
    const rlFail = await syncRepoGithubProject(env.db, repoConfig, {
      nowMs: 300_000,
      rateLimitBackoffMs: 10_000,
      execFn,
      onWarning: (w) => warnings.push(w),
    });
    assert.equal(rlFail.ok, false);
    assert.equal(rlFail.reason, 'rate_limit');
    assert.equal(rlFail.warned, true);
    assert.equal(rlFail.backoffUntil >= 330_000, true); // honored Retry-After: 30
    assert.equal(warnings.length, 2); // 1 for scope episode + 1 for rate_limit episode

    // Inside rate limit backoff -> zero calls
    ghCalls.length = 0;
    const rlSkipped = await syncRepoGithubProject(env.db, repoConfig, {
      nowMs: 310_000,
      rateLimitBackoffMs: 10_000,
      execFn,
      onWarning: (w) => warnings.push(w),
    });
    assert.equal(rlSkipped.skipped, true);
    assert.equal(ghCalls.length, 0);
    assert.equal(warnings.length, 2);

    // Clear backoff explicitly & verify recovery
    clearGithubProjectSyncBackoff(env.db, repo, 315_000);
    mode = 'ok';
    const rlRecovered = await syncRepoGithubProject(env.db, repoConfig, {
      nowMs: 320_000,
      execFn,
    });
    assert.equal(rlRecovered.ok, true);
    assert.equal(rlRecovered.syncedCount, 1);
  } finally {
    env.cleanup();
  }
});

test('runTickOnce & createSidecarRunner: Project sync errors (429 / missing_project_scope) warn once and NEVER block dispatch or Slack polling', async () => {
  const env = makeTempEnv('gtd-proj-orchestrator-');
  try {
    const repo = 'acme/demo';
    const project = makeProjectConfig();
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      pollIntervalSec: 10,
      channelPollIntervalSec: 3,
      repos: [
        {
          repo,
          enabled: true,
          githubProject: project,
        },
      ],
      channelAccounts: [
        {
          id: 'chacct:slack:test',
          provider: 'slack',
          accountId: 'U_BOT',
          name: 'TestBot',
        },
      ],
      subscriptions: [
        {
          id: 'sub:acme__demo:worker',
          repo,
          name: 'Worker',
          unit: 'Worker',
          role: 'worker',
          enabled: true,
          routeMode: 'ephemeral',
          rules: {
            itemKinds: ['issue'],
            allLabels: ['stage:work'],
          },
        },
        {
          id: 'sub:acme__demo:control',
          repo,
          name: 'Control',
          unit: 'Control',
          role: 'control',
          enabled: true,
          routeMode: 'per-role',
          conversationId: 'conv-ctrl-1',
          rules: {
            itemKinds: ['issue'],
            anyLabels: ['stage:spec'],
          },
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'chacct:slack:test',
            channelId: 'C_CTRL_1',
            triggerMode: 'mention',
            notifyOnEscalation: true,
          },
        },
      ],
    });

    setChannelSecret('chacct:slack:test', { botToken: 'mock-bot-secret-for-test' }, env.secretsPath);

    const slackPosts = [];
    const slackPolls = [];
    const desktopAlerts = [];
    const dispatchedCalls = [];
    let projectMode = 'rate_limit';

    const fetchFn = async (url, init = {}) => {
      const urlStr = String(url);
      if (urlStr.includes('conversations.history')) {
        slackPolls.push(urlStr);
        return new Response(JSON.stringify({ ok: true, messages: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (urlStr.includes('chat.postMessage')) {
        const body = JSON.parse(String(init.body || '{}'));
        slackPosts.push(body);
        return new Response(JSON.stringify({ ok: true, ts: '1700000000.000100' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const execFn = async (bin, args) => {
      const cmd = path.basename(String(bin || ''));
      if (cmd.includes('agentapi') || args[0] === 'new-conversation' || args[0] === 'send-message') {
        dispatchedCalls.push(args);
        return { stdout: JSON.stringify({ conversationId: 'conv-worker-301' }), stderr: '' };
      }
      if (args[0] === 'api' && args[1] === 'user') {
        return { stdout: JSON.stringify({ login: 'octocat' }), stderr: '' };
      }
      if (args[0] === 'api' && String(args[2] || '').includes('/issues?state=open')) {
        if (args.some((a) => String(a).includes('If-None-Match: "etag-1"'))) {
          return { stdout: 'HTTP/2 304 Not Modified\r\n\r\n', stderr: '' };
        }
        return {
          stdout: [
            'HTTP/2 200',
            'etag: "etag-1"',
            '',
            JSON.stringify([
              {
                number: 301,
                title: 'Ready task',
                body: 'details',
                state: 'open',
                html_url: `https://github.com/${repo}/issues/301`,
                labels: [{ name: 'stage:work' }, { name: 'P1' }],
                user: { login: 'octocat' },
                updated_at: '2026-12-19T01:00:00Z',
              },
            ]),
          ].join('\r\n'),
          stderr: '',
        };
      }
      if (args[0] === 'api' && String(args[2] || '').includes('/comments')) {
        return { stdout: 'HTTP/2 200\r\n\r\n[]', stderr: '' };
      }
      if (args[0] === 'project') {
        if (projectMode === 'rate_limit') {
          const err = new Error('HTTP 429 rate limit exceeded');
          err.stderr = '429 Too Many Requests';
          throw err;
        }
        if (args[1] === 'item-add') {
          return { stdout: JSON.stringify({ id: 'PVTI_301' }), stderr: '' };
        }
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    // Tick 1: Project sync hits 429 -> Worker dispatch & Slack polling STILL succeed, warning emitted ONCE
    const tick1 = await runTickOnce(env.db, cfg, {
      nowMs: 1_000_000,
      execFn,
      fetchFn,
      secretsPath: env.secretsPath,
      notifyFn: (title, body) => desktopAlerts.push({ title, body }),
      projectRateLimitBackoffMs: 60_000,
    });

    assert.equal(tick1.lastError, '');
    assert.equal(tick1.dispatchResults.some((d) => d.number === 301 && d.status === 'sent'), true);
    assert.equal(dispatchedCalls.length, 1);
    assert.equal(slackPolls.length >= 1, true);
    assert.equal(tick1.projectSyncResults[0].reason, 'rate_limit');
    assert.equal(tick1.projectSyncResults[0].warned, true);
    assert.equal(desktopAlerts.length, 1);
    assert.equal(
      slackPosts.filter((p) => String(p.text || '').includes('GitHub Projects')).length,
      1
    );

    // Tick 2 during backoff: skipped, no extra warning, Slack still polled
    const tick2 = await runTickOnce(env.db, cfg, {
      nowMs: 1_020_000,
      execFn,
      fetchFn,
      secretsPath: env.secretsPath,
      notifyFn: (title, body) => desktopAlerts.push({ title, body }),
      projectRateLimitBackoffMs: 60_000,
    });
    assert.equal(tick2.projectSyncResults[0].skipped, true);
    assert.equal(desktopAlerts.length, 1);
    assert.equal(
      slackPosts.filter((p) => String(p.text || '').includes('GitHub Projects')).length,
      1
    );

    // Tick 3 after backoff & recovery: mirrors #301 cleanly
    projectMode = 'ok';
    const tick3 = await runTickOnce(env.db, cfg, {
      nowMs: 1_100_000,
      execFn,
      fetchFn,
      secretsPath: env.secretsPath,
      notifyFn: (title, body) => desktopAlerts.push({ title, body }),
      projectRateLimitBackoffMs: 60_000,
    });
    assert.equal(tick3.projectSyncResults[0].ok, true);
    assert.equal(tick3.projectSyncResults[0].syncedCount, 1);

    // Verify createSidecarRunner integrates cleanly with nowFn + channel loop while project sync fails
    projectMode = 'rate_limit';
    clearGithubProjectSyncBackoff(env.db, repo, 1_150_000);
    seedItem(env.db, repo, {
      number: 301,
      labels: ['stage:judge', 'P1'],
      stage: 'stage:judge',
      priority: 'P1',
      updated_at_ms: 1_200_000,
    });

    const pollsBeforeRunner = slackPolls.length;
    const runner = createSidecarRunner({
      configPath: env.cfgPath,
      secretsPath: env.secretsPath,
      loadConfigFn: () => cfg,
      getDbFn: () => env.db,
      closeDbFn: () => {},
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      userSyncIntervalMs: 0,
      factoryRefreshIntervalMs: 0,
      nowFn: () => 1_200_000,
      fetchFn,
      execFn,
      notifyFn: (title, body) => desktopAlerts.push({ title, body }),
      localConversations: [],
      unrefTimers: true,
    });
    runner.start();
    const deadline = Date.now() + 2000;
    while (
      Date.now() < deadline &&
      (slackPolls.length <= pollsBeforeRunner ||
        getGithubProjectSyncState(env.db, repo)?.backoffReason !== 'rate_limit')
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await runner.stop();
    assert.equal(slackPolls.length > pollsBeforeRunner, true);
    assert.equal(getGithubProjectSyncState(env.db, repo)?.backoffReason, 'rate_limit');
  } finally {
    env.cleanup();
  }
});

test('Backward compatibility: DispatchDb seamlessly upgrades an existing DB without github_project_mirrors table', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-db-compat-'));
  const dbPath = path.join(dir, 'legacy.db');
  try {
    const legacyConn = new DatabaseSync(dbPath);
    legacyConn.exec(`
      CREATE TABLE kv_store (key TEXT PRIMARY KEY, value_json TEXT DEFAULT 'null', updated_at INTEGER DEFAULT 0);
      CREATE TABLE repo_items (
        repo TEXT NOT NULL, number INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
        body TEXT DEFAULT '', state TEXT DEFAULT 'open', is_draft INTEGER DEFAULT 0, is_merged INTEGER DEFAULT 0,
        author_login TEXT DEFAULT '', html_url TEXT DEFAULT '', labels_json TEXT DEFAULT '[]',
        assignees_json TEXT DEFAULT '[]', reviewers_json TEXT DEFAULT '[]', stage TEXT DEFAULT '',
        priority TEXT DEFAULT '', priority_rank INTEGER DEFAULT 99, track TEXT DEFAULT '',
        is_best_of_2 INTEGER DEFAULT 0, has_winner INTEGER DEFAULT 0, has_human_override INTEGER DEFAULT 0,
        active_leases_json TEXT DEFAULT '{}', events_etag TEXT DEFAULT '', events_synced_at INTEGER DEFAULT 0,
        updated_at_iso TEXT DEFAULT '', updated_at_ms INTEGER DEFAULT 0, synced_at INTEGER DEFAULT 0,
        PRIMARY KEY (repo, number)
      );
    `);
    legacyConn.close();

    const upgraded = new DispatchDb(dbPath);
    try {
      const saved = upgraded.upsertGithubProjectMirror(
        {
          scopeKey: 'github.com|default|acme/legacy',
          repo: 'acme/legacy',
          number: 7,
          projectId: 'PVT_7',
          projectItemId: 'PVTI_7',
          mirrorHash: 'abc123',
          stage: 'stage:work',
          priority: 'P1',
          state: 'open',
          statusValue: STAGE_TO_STATUS_MAP['stage:work'],
          priorityValue: 'P1',
        },
        5000
      );
      assert.equal(saved.project_item_id, 'PVTI_7');
      assert.equal(upgraded.listGithubProjectMirrors('github.com|default|acme/legacy').length, 1);
    } finally {
      upgraded.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Static hygiene: zero U+00B7, zero real tokens, and 3 production dependencies', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);

  const filesToScan = [
    'src/shared/github-projects.mjs',
    'src/shared/orchestrator.mjs',
    'src/sidecar/daemon.mjs',
    'src/shared/db.mjs',
    'test/github-projects-sync.test.mjs',
  ];
  for (const rel of filesToScan) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.equal(content.includes('\u00B7'), false, `${rel} must not contain U+00B7`);
    assert.equal(/(xoxb|xapp|xoxe-1)-[0-9]{6,}/.test(content), false, `${rel} must not contain Slack tokens`);
    assert.equal(/\b(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/.test(content), false, `${rel} must not contain real GitHub tokens`);
  }
  const distHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'dist', 'app.html'), 'utf8');
  assert.equal(distHtml.includes('\u00B7'), false, 'dist/app.html must not contain U+00B7');
});
