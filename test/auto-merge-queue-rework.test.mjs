import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AUTO_MERGE_QUEUE_STATE_KV, evaluateAutoMergeQueueForRepo } from '../src/shared/auto-merge-queue.mjs';
import { setChannelSecret } from '../src/shared/channels/index.mjs';
import { createDefaultConfig, normalizeConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { githubSecretKey } from '../src/shared/github-accounts.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';
import { makeSpyAdapter } from './helpers/ephemeral-specialist-fixtures.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const SHA_1 = '1111111111111111111111111111111111111111';
const SQUASH_SHA = 'cccccccccccccccccccccccccccccccccccccccc';
const FAKE_GH_TOKEN = 'fake-gh-rework-token-not-real';
const FAKE_SLACK_TOKEN = 'xoxb-mock-amq-rework-token';
const NOW_BASE = 1_800_100_000_000;

function makeTempEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-amq-rw-'));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  t.after(() => { db.close(); closeSharedDb(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, dbPath, secretsPath, db };
}

function makeCleanPluginGitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-amq-git-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'github-task-dispatch', version: '1.0.0' }), 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['add', 'package.json'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/plugin.git'], { cwd: dir });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeJudgeReview(issue, commit = SHA_1, author = 'judge-bot') {
  return {
    id: 10, state: 'COMMENTED', submittedAt: '2027-01-01T01:00:00Z', submitted_at: '2027-01-01T01:00:00Z',
    commit: { oid: commit }, commit_id: commit, author: { login: author }, user: { login: author },
    body: `<!-- factory:judge ${JSON.stringify({ verdict: 'pass', issue, commit, specRev: 'r1' })} -->\nLGTM`,
  };
}

function makeIssue(number, labels = ['stage:merge-queue', 'P2'], state = 'open') {
  return {
    number, title: `Task #${number}`, body: 'Spec-Rev: r1', state,
    labels: labels.map((l) => (typeof l === 'string' ? { name: l } : l)),
    author: { login: 'worker-bot' }, user: { login: 'worker-bot' },
    url: `https://github.com/acme/alpha/issues/${number}`,
  };
}

function makePr(number, issueNumber, overrides = {}) {
  const headRefOid = overrides.headRefOid || SHA_1;
  return {
    number, title: `feat: task #${issueNumber}`, body: `Spec-Rev: r1\n\nCloses #${issueNumber}`,
    state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    headRefOid, headRefName: `work/issue-${issueNumber}`, baseRefName: 'main',
    author: { login: 'worker-bot' }, files: [{ filename: 'docs/guide.md' }], mergeCommit: null,
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2027-01-01T00:50:00Z', completedAt: '2027-01-01T00:55:00Z' }],
    reviews: [makeJudgeReview(issueNumber, headRefOid)],
    ...overrides,
  };
}

function buildConfig({ secretsPath, repo = 'acme/alpha', localPath = '' } = {}) {
  const judgeId = 'ghacct:judg0001';
  const workerId = 'ghacct:work0001';
  const scopeKey = `github.com|${judgeId}|${repo.toLowerCase()}`;
  setChannelSecret('acct-amq-slack', { botToken: FAKE_SLACK_TOKEN, appId: 'A_AMQ' }, secretsPath);
  setChannelSecret(githubSecretKey(judgeId), { token: FAKE_GH_TOKEN }, secretsPath);
  setChannelSecret(githubSecretKey(workerId), { token: FAKE_GH_TOKEN }, secretsPath);
  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.notifyDesktop = false;
  cfg.githubAccounts = [
    { id: workerId, label: 'worker-bot', login: 'worker-bot', host: 'github.com', source: 'token', enabled: true },
    { id: judgeId, label: 'judge-bot', login: 'judge-bot', host: 'github.com', source: 'token', enabled: true },
  ];
  cfg.repos = [{
    id: `repo:${scopeKey}`, scopeKey, gitHost: 'github.com', accountId: judgeId, repo,
    alias: repo.split('/')[1], localPath, enabled: true, factoryConfigPath: '',
    allowSelfWakeMarkers: true, githubAccountId: judgeId, autoMergeQueue: true,
  }];
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-amq-slack', provider: 'slack', label: 'AMQ Slack', accountId: 'U_BOT', botId: 'B_BOT',
    appId: 'A_AMQ', accountName: 'Control', tokenMask: 'xoxb-***ken', scopes: ['channels:history', 'chat:write'],
  }).config;
  const subPrefix = `sub:${repo.replace('/', '__')}`;
  cfg.subscriptions = [
    {
      id: `${subPrefix}:control`, scopeKey, gitHost: 'github.com', accountId: judgeId, repo,
      name: 'Control', unit: 'Control', role: 'control', enabled: true, routeMode: 'per-role',
      hostId: 'antigravity', conversationId: 'conv-ctrl-resident', maxConcurrent: 1, githubAccountId: judgeId,
      rules: { itemKinds: ['issue'], allLabels: ['stage:spec'], anyLabels: [], excludeLabels: [] },
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-amq-slack', channelId: 'C_AMQ_CTRL', channelName: 'ctrl-amq', triggerMode: 'mention', notifyOnEscalation: true },
    },
    {
      id: `${subPrefix}:judge`, scopeKey, gitHost: 'github.com', accountId: judgeId, repo,
      name: 'Judge', unit: 'Judge', role: 'judge', enabled: true, routeMode: 'per-role',
      hostId: 'antigravity', conversationId: 'conv-judge-resident', maxConcurrent: 1, githubAccountId: judgeId,
      rules: { itemKinds: ['issue'], allLabels: ['stage:judge'], anyLabels: [], excludeLabels: [] },
    },
  ];
  const normalized = normalizeConfig(cfg);
  return { cfg: normalized, scopeKey, repoConfig: normalized.repos[0] };
}

function seedIssue(db, scopeKey, repo, issue, updatedAtMs = 10_000) {
  const labels = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
  db.upsertRepoItem({
    scopeKey, repo, number: issue.number, kind: 'issue', title: issue.title || `Task #${issue.number}`,
    body: issue.body || 'Spec-Rev: r1', state: String(issue.state || 'open').toLowerCase(), labels,
    stage: labels.find((l) => l.startsWith('stage:')) || '', priority: 'P2', priority_rank: 2, track: 'track:full',
    html_url: issue.url || `https://github.com/${repo}/issues/${issue.number}`,
    updated_at_iso: new Date(updatedAtMs).toISOString(), updated_at_ms: updatedAtMs,
  }, updatedAtMs);
  return db.getRepoItem(scopeKey, issue.number);
}

function makeSlackSpy(state = {}) {
  const attempts = [];
  const successes = [];
  let seq = 0;
  const fetchFn = async (input, init = {}) => {
    const url = String(input);
    const method = url.slice('https://slack.com/api/'.length).split('?')[0];
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
    if (method === 'chat.postMessage') {
      attempts.push(body);
      if (state.failSlackNext) {
        if (state.failSlackOnce) state.failSlackNext = false;
        return new Response(JSON.stringify({ ok: false, error: 'internal_error' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      seq += 1;
      const ts = `1700000200.000${seq}00`;
      successes.push(body);
      return new Response(JSON.stringify({ ok: true, channel: body.channel || 'C_AMQ_CTRL', ts, message: { ts, thread_ts: body.thread_ts || '', text: body.text || '' } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { attempts, successes, fetchFn };
}

function makeExec(state) {
  const calls = [];
  const forbiddenSyncCalls = [];
  const emitApi = (status, data, inc) => ({
    stdout: inc ? `HTTP/2.0 ${status} OK\nContent-Type: application/json\n\n${JSON.stringify(data)}` : JSON.stringify(data),
    stderr: '',
  });
  const pick = (obj, fields) => {
    if (!fields) return obj;
    const out = {};
    for (const f of String(fields).split(',').map((s) => s.trim()).filter(Boolean)) out[f] = obj[f];
    return out;
  };
  const flagVals = (args, name) => args.reduce((acc, a, i) => (a === name && args[i + 1] !== undefined ? [...acc, args[i + 1]] : acc), []);
  const execFn = async (bin, args = []) => {
    const cmdLine = `${bin} ${args.join(' ')}`;
    if (/(^|\/)(npm|npx)$/.test(String(bin)) || cmdLine.includes('install-local.mjs') || /\bgit\b.*\bpull\b/.test(cmdLine)) {
      forbiddenSyncCalls.push(cmdLine);
      throw new Error(`Forbidden sync/install call: ${cmdLine}`);
    }
    if (bin === 'git' || String(bin).endsWith('/git')) {
      calls.push({ op: 'git', args: [...args] });
      if (args.includes('symbolic-ref')) return { stdout: 'main\n', stderr: '' };
      if (args.includes('status')) return { stdout: '', stderr: '' };
      return { stdout: '', stderr: '' };
    }
    if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' };
    if (args[0] === 'auth' && args[1] === 'token') return { stdout: `${FAKE_GH_TOKEN}\n`, stderr: '' };
    if (args[0] === 'auth' && args[1] === 'status') return { stdout: 'Logged in\n', stderr: '' };
    if (args[0] === 'api') {
      const inc = args.includes('-i') || args.includes('--include');
      const endpoint = args.find((a) => a.startsWith('/repos/') || a === '/user') || '';
      const u = new URL(endpoint.startsWith('/') ? endpoint : `/${endpoint}`, 'https://api.github.com');
      const page = Number(u.searchParams.get('page') || '1');
      calls.push({ op: 'api', pathname: u.pathname });
      if (u.pathname === '/user') return emitApi(200, { login: 'judge-bot' }, inc);
      const blk = u.pathname.match(/\/issues\/(\d+)\/dependencies\/blocked_by$/);
      if (blk) return emitApi(200, page === 1 ? (state.blockedBy?.[blk[1]] || []) : [], inc);
      const rev = u.pathname.match(/\/pulls\/(\d+)\/reviews$/);
      if (rev) return emitApi(200, page === 1 ? (state.prs.find((p) => String(p.number) === rev[1])?.reviews || []) : [], inc);
      const fil = u.pathname.match(/\/pulls\/(\d+)\/files$/);
      if (fil) return emitApi(200, page === 1 ? (state.prs.find((p) => String(p.number) === fil[1])?.files || []) : [], inc);
      if (u.pathname.endsWith('/pulls')) {
        const open = state.prs.filter((p) => String(p.state || 'OPEN').toUpperCase() === 'OPEN');
        return emitApi(200, page === 1 ? open.map((p) => ({ ...p, state: 'open', head: { ref: p.headRefName, sha: p.headRefOid }, base: { ref: p.baseRefName } })) : [], inc);
      }
      const iss = u.pathname.match(/\/issues\/(\d+)$/);
      if (iss) {
        const issue = state.issues[iss[1]];
        return issue ? emitApi(200, { ...issue, state: String(issue.state || 'open').toLowerCase() }, inc) : emitApi(404, { message: 'Not Found' }, inc);
      }
      return emitApi(404, { message: `Unhandled: ${endpoint}` }, inc);
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      const num = Number(args[2]);
      calls.push({ op: 'pr_view', number: num });
      if (typeof state.onPrView === 'function') await state.onPrView(num, args);
      const pr = state.prs.find((p) => p.number === num);
      if (!pr) throw new Error(`PR #${num} not found`);
      const fieldsIdx = args.indexOf('--json');
      return { stdout: JSON.stringify(pick(pr, fieldsIdx >= 0 ? args[fieldsIdx + 1] : '')), stderr: '' };
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      const num = Number(args[2]);
      calls.push({ op: 'pr_merge', number: num });
      const pr = state.prs.find((p) => p.number === num);
      if (state.failPrMergeRace) {
        if (pr) { pr.state = 'MERGED'; pr.mergeCommit = { oid: SQUASH_SHA }; }
        throw new Error('Pull request was already merged');
      }
      if (pr) { pr.state = 'MERGED'; pr.mergeCommit = { oid: SQUASH_SHA }; }
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'issue' && args[1] === 'edit') {
      const num = Number(args[2]);
      const addLabels = flagVals(args, '--add-label');
      const removeLabels = flagVals(args, '--remove-label');
      calls.push({ op: 'issue_edit', number: num, addLabels, removeLabels });
      if (state.failIssueEdit) throw new Error('simulated issue edit failure');
      const issue = state.issues[String(num)];
      if (issue) {
        const set = new Set((issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name)));
        for (const r of removeLabels) set.delete(r);
        for (const a of addLabels) set.add(a);
        issue.labels = [...set].map((name) => ({ name }));
      }
      return { stdout: '', stderr: '' };
    }
    throw new Error(`Unexpected exec: ${cmdLine}`);
  };
  return { calls, forbiddenSyncCalls, execFn };
}

test('rework 1: stale concurrent blocked result cannot overwrite merged or active in_flight or fire duplicate alert', async (t) => {
  const env = makeTempEnv(t);
  const { cfg, scopeKey, repoConfig } = buildConfig({ secretsPath: env.secretsPath });
  const item = seedIssue(env.db, scopeKey, 'acme/alpha', makeIssue(42));
  const slack = makeSlackSpy();
  const spy = makeSpyAdapter();

  let pausedA = false;
  let releaseA;
  const gateA = new Promise((r) => { releaseA = r; });
  const execA = makeExec({
    issues: { 42: makeIssue(42) },
    prs: [makePr(101, 42, { isDraft: true })],
    onPrView: async () => {
      if (!pausedA) { pausedA = true; await gateA; }
    },
  });
  const runAPromise = evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
    allRepoItems: [item], execFn: execA.execFn, fetchFn: slack.fetchFn, hostAdapter: spy.adapter, secretsPath: env.secretsPath, nowMs: NOW_BASE,
  });
  await new Promise((r) => setTimeout(r, 20));

  const execB = makeExec({ issues: { 42: makeIssue(42) }, prs: [makePr(101, 42, { isDraft: false })] });
  const resB = await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
    allRepoItems: [item], execFn: execB.execFn, fetchFn: slack.fetchFn, hostAdapter: spy.adapter, secretsPath: env.secretsPath, nowMs: NOW_BASE + 1000,
  });
  assert.equal(resB.merged, 1);

  releaseA();
  const resA = await runAPromise;
  assert.equal(resA.blocked, 0);
  const entry = env.db.getKv(AUTO_MERGE_QUEUE_STATE_KV, {})[`${scopeKey}|#42|${SHA_1}`];
  assert.equal(entry.status, 'merged');
  assert.equal(entry.mergedSha, SQUASH_SHA);
  assert.equal(slack.successes.length, 1, 'only Run B merged receipt must be sent');
  assert.equal(spy.sendCalls.length, 0, 'stale Run A must not wake Control');

  // Subcase B: Run A stale blocked result returns while Run B holds an active in_flight occupancy
  const envF = makeTempEnv(t);
  const setupF = buildConfig({ secretsPath: envF.secretsPath });
  const itemF = seedIssue(envF.db, setupF.scopeKey, 'acme/alpha', makeIssue(45));
  const slackF = makeSlackSpy();
  const spyF = makeSpyAdapter();
  let pausedF = false;
  let releaseF;
  const gateF = new Promise((r) => { releaseF = r; });
  const execF = makeExec({
    issues: { 45: makeIssue(45) },
    prs: [makePr(145, 45, { isDraft: true })],
    onPrView: async () => { if (!pausedF) { pausedF = true; await gateF; } },
  });
  const runF = evaluateAutoMergeQueueForRepo(envF.db, setupF.cfg, setupF.repoConfig, {
    allRepoItems: [itemF], execFn: execF.execFn, fetchFn: slackF.fetchFn, hostAdapter: spyF.adapter, secretsPath: envF.secretsPath, nowMs: NOW_BASE,
  });
  await new Promise((r) => setTimeout(r, 20));
  envF.db.setKv(AUTO_MERGE_QUEUE_STATE_KV, {
    [`${setupF.scopeKey}|#45|${SHA_1}`]: {
      scopeKey: setupF.scopeKey, issueNumber: 45, prNumber: 145, headRefOid: SHA_1,
      status: 'in_flight', ownerToken: 'runner-B', startedAt: NOW_BASE + 500, updatedAt: NOW_BASE + 500,
    },
  }, NOW_BASE + 500);
  releaseF();
  const resF = await runF;
  assert.equal(resF.blocked, 0);
  assert.equal(envF.db.getKv(AUTO_MERGE_QUEUE_STATE_KV, {})[`${setupF.scopeKey}|#45|${SHA_1}`]?.status, 'in_flight');
  assert.equal(slackF.successes.length, 0);
  assert.equal(spyF.sendCalls.length, 0);
});

test('rework 2: auto entrypoint forces sync:false even when caller passes noSync:false', async (t) => {
  const env = makeTempEnv(t);
  const pluginDir = makeCleanPluginGitRepo(t);
  const { cfg, scopeKey, repoConfig } = buildConfig({ secretsPath: env.secretsPath, repo: 'acme/plugin', localPath: pluginDir });
  const item = seedIssue(env.db, scopeKey, 'acme/plugin', makeIssue(55));
  const slack = makeSlackSpy();
  const gh = makeExec({ issues: { 55: makeIssue(55) }, prs: [makePr(255, 55)] });
  const res = await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
    allRepoItems: [item], noSync: false, execFn: gh.execFn, fetchFn: slack.fetchFn, secretsPath: env.secretsPath, nowMs: NOW_BASE,
  });
  assert.equal(res.merged, 1);
  assert.equal(gh.forbiddenSyncCalls.length, 0, 'auto path must never invoke git pull / npm build / install-local');
  assert.equal(env.db.getKv(AUTO_MERGE_QUEUE_STATE_KV, {})[`${scopeKey}|#55|${SHA_1}`]?.partial, false);
});

test('rework 3: waiting or already-blocked head item does not starve ready items behind it while respecting maxPerTick', async (t) => {
  const env = makeTempEnv(t);
  const { cfg, scopeKey, repoConfig } = buildConfig({ secretsPath: env.secretsPath });
  const i70 = seedIssue(env.db, scopeKey, 'acme/alpha', makeIssue(70));
  const i71 = seedIssue(env.db, scopeKey, 'acme/alpha', makeIssue(71));
  const i72 = seedIssue(env.db, scopeKey, 'acme/alpha', makeIssue(72));
  const i73 = seedIssue(env.db, scopeKey, 'acme/alpha', makeIssue(73));
  const slack = makeSlackSpy();
  const spy = makeSpyAdapter();
  const state = {
    issues: { 70: makeIssue(70), 71: makeIssue(71), 72: makeIssue(72), 73: makeIssue(73) },
    blockedBy: { 71: [{ number: 72, state: 'open', labels: [{ name: 'stage:merge-queue' }] }] },
    prs: [
      makePr(370, 70, { files: [{ filename: 'src/shared/config.mjs' }] }),
      makePr(371, 71),
      makePr(372, 72),
      makePr(373, 73),
    ],
  };
  const gh = makeExec(state);

  const tick1 = await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
    allRepoItems: [i70, i71, i72, i73], maxPerTick: 1, execFn: gh.execFn, fetchFn: slack.fetchFn, hostAdapter: spy.adapter, secretsPath: env.secretsPath, nowMs: NOW_BASE,
  });
  assert.equal(tick1.blocked, 1);
  assert.equal(tick1.silent, 1);
  assert.equal(tick1.merged, 1, 'ready #72 must merge behind blocked #70 and waiting #71');
  assert.equal(gh.calls.filter((c) => c.op === 'pr_merge').map((c) => c.number).join(','), '372');
  assert.equal(state.prs.find((p) => p.number === 373).state, 'OPEN', 'maxPerTick=1 must stop before #73');

  state.blockedBy = {};
  const tick2 = await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
    allRepoItems: [i70, i71, i73], maxPerTick: 1, execFn: gh.execFn, fetchFn: slack.fetchFn, hostAdapter: spy.adapter, secretsPath: env.secretsPath, nowMs: NOW_BASE + 10_000,
  });
  assert.equal(tick2.merged, 1, 'unblocked #71 must merge behind already-alerted #70 without duplicate alerts');
  assert.equal(gh.calls.filter((c) => c.op === 'pr_merge').map((c) => c.number).join(','), '372,371');
  assert.equal(spy.sendCalls.length, 1, 'already-alerted #70 must not re-wake Control');
});

test('rework 4: stale in_flight with merged PR and open issue recovers cleanly, 200 expired entries do not evict merged, and PR_MERGE_FAILED checks Issue too', async (t) => {
  const env = makeTempEnv(t);
  const { cfg, scopeKey, repoConfig } = buildConfig({ secretsPath: env.secretsPath });
  const staleMap = {};
  for (let i = 1; i <= 199; i += 1) {
    staleMap[`${scopeKey}|#${1000 + i}|${SHA_1}`] = {
      scopeKey, issueNumber: 1000 + i, prNumber: 2000 + i, headRefOid: SHA_1,
      status: 'in_flight', startedAt: NOW_BASE - 120_000, updatedAt: NOW_BASE - 120_000,
    };
  }
  staleMap[`${scopeKey}|#95|${SHA_1}`] = {
    scopeKey, issueNumber: 95, prNumber: 601, headRefOid: SHA_1,
    status: 'in_flight', startedAt: NOW_BASE - 120_000, updatedAt: NOW_BASE - 120_000,
  };
  env.db.setKv(AUTO_MERGE_QUEUE_STATE_KV, staleMap, NOW_BASE - 120_000);

  const i95 = seedIssue(env.db, scopeKey, 'acme/alpha', makeIssue(95));
  const i96 = seedIssue(env.db, scopeKey, 'acme/alpha', makeIssue(96));
  const slack = makeSlackSpy();
  const spy = makeSpyAdapter();
  const gh = makeExec({
    issues: { 95: makeIssue(95), 96: makeIssue(96) },
    prs: [
      makePr(601, 95, { state: 'MERGED', mergeCommit: { oid: SQUASH_SHA } }),
      makePr(602, 96),
    ],
  });
  const res = await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
    allRepoItems: [i95, i96], staleInFlightMs: 60_000, execFn: gh.execFn, fetchFn: slack.fetchFn, hostAdapter: spy.adapter, secretsPath: env.secretsPath, nowMs: NOW_BASE,
  });
  assert.equal(res.blocked, 0);
  assert.equal(res.merged, 1);
  const mapAfter = env.db.getKv(AUTO_MERGE_QUEUE_STATE_KV, {});
  assert.equal(Object.keys(mapAfter).length, 200);
  assert.equal(mapAfter[`${scopeKey}|#95|${SHA_1}`]?.status, 'merged');
  assert.equal(mapAfter[`${scopeKey}|#95|${SHA_1}`]?.mergedSha, SQUASH_SHA);
  assert.equal(mapAfter[`${scopeKey}|#95|`], undefined, 'must not write empty-HEAD PR_NOT_FOUND');
  assert.equal(mapAfter[`${scopeKey}|#96|${SHA_1}`]?.status, 'merged', 'newly merged #96 must survive 200-entry pruning');
  assert.equal(spy.sendCalls.length, 0);
  assert.equal(gh.calls.some((c) => c.op === 'api' && c.pathname.endsWith('/issues/95')), true, 'stale recovery must inspect Issue too');

  const envRace = makeTempEnv(t);
  const setupRace = buildConfig({ secretsPath: envRace.secretsPath });
  const i90 = seedIssue(envRace.db, setupRace.scopeKey, 'acme/alpha', makeIssue(90));
  const ghRace = makeExec({ issues: { 90: makeIssue(90) }, prs: [makePr(501, 90)], failPrMergeRace: true });
  await evaluateAutoMergeQueueForRepo(envRace.db, setupRace.cfg, setupRace.repoConfig, {
    allRepoItems: [i90], execFn: ghRace.execFn, fetchFn: makeSlackSpy().fetchFn, secretsPath: envRace.secretsPath, nowMs: NOW_BASE,
  });
  const issueReads = ghRace.calls.filter((c) => c.op === 'api' && c.pathname.endsWith('/issues/90')).length;
  assert.ok(issueReads >= 2, 'PR_MERGE_FAILED race re-check must inspect both PR and Issue');
});

test('rework 5: failed Slack delivery retries only Slack on recovery without re-merge or duplicate Control wake', async (t) => {
  // 5a: merged receipt fails on tick 1 -> recovers on tick 2 without re-merge
  const envA = makeTempEnv(t);
  const setupA = buildConfig({ secretsPath: envA.secretsPath });
  const i42 = seedIssue(envA.db, setupA.scopeKey, 'acme/alpha', makeIssue(42));
  const slackStateA = { failSlackNext: true, failSlackOnce: true };
  const slackA = makeSlackSpy(slackStateA);
  const ghA = makeExec({ issues: { 42: makeIssue(42) }, prs: [makePr(101, 42)] });
  await evaluateAutoMergeQueueForRepo(envA.db, setupA.cfg, setupA.repoConfig, {
    allRepoItems: [i42], execFn: ghA.execFn, fetchFn: slackA.fetchFn, secretsPath: envA.secretsPath, nowMs: NOW_BASE,
  });
  const afterFailA = envA.db.getKv(AUTO_MERGE_QUEUE_STATE_KV, {})[`${setupA.scopeKey}|#42|${SHA_1}`];
  assert.equal(afterFailA.status, 'merged');
  assert.equal(afterFailA.receiptSentAt, 0);
  assert.equal(afterFailA.notifiedAt, 0);
  assert.equal(slackA.successes.length, 0);

  await evaluateAutoMergeQueueForRepo(envA.db, setupA.cfg, setupA.repoConfig, {
    allRepoItems: [i42], execFn: ghA.execFn, fetchFn: slackA.fetchFn, secretsPath: envA.secretsPath, nowMs: NOW_BASE + 10_000,
  });
  assert.equal(ghA.calls.filter((c) => c.op === 'pr_merge').length, 1, 'must not re-merge when retrying Slack receipt');
  assert.equal(slackA.successes.length, 1, 'Slack receipt must recover on tick 2');
  assert.ok(envA.db.getKv(AUTO_MERGE_QUEUE_STATE_KV, {})[`${setupA.scopeKey}|#42|${SHA_1}`].notifiedAt > 0);

  // 5b: blocked (draft) Slack fails while Control succeeds -> tick 2 retries ONLY Slack
  const envB = makeTempEnv(t);
  const setupB = buildConfig({ secretsPath: envB.secretsPath });
  const i43 = seedIssue(envB.db, setupB.scopeKey, 'acme/alpha', makeIssue(43));
  const slackB = makeSlackSpy({ failSlackNext: true, failSlackOnce: true });
  const spyB = makeSpyAdapter();
  const ghB = makeExec({ issues: { 43: makeIssue(43) }, prs: [makePr(102, 43, { isDraft: true })] });
  await evaluateAutoMergeQueueForRepo(envB.db, setupB.cfg, setupB.repoConfig, {
    allRepoItems: [i43], execFn: ghB.execFn, fetchFn: slackB.fetchFn, hostAdapter: spyB.adapter, secretsPath: envB.secretsPath, nowMs: NOW_BASE,
  });
  assert.equal(slackB.successes.length, 0);
  assert.equal(spyB.sendCalls.length, 1);
  assert.equal(envB.db.getKv(AUTO_MERGE_QUEUE_STATE_KV, {})[`${setupB.scopeKey}|#43|${SHA_1}`].notifiedAt, 0);

  await evaluateAutoMergeQueueForRepo(envB.db, setupB.cfg, setupB.repoConfig, {
    allRepoItems: [i43], execFn: ghB.execFn, fetchFn: slackB.fetchFn, hostAdapter: spyB.adapter, secretsPath: envB.secretsPath, nowMs: NOW_BASE + 10_000,
  });
  assert.equal(slackB.successes.length, 1, 'Slack alert must retry and succeed on recovery');
  assert.equal(spyB.sendCalls.length, 1, 'Control must NOT be woken a second time');
  assert.ok(envB.db.getKv(AUTO_MERGE_QUEUE_STATE_KV, {})[`${setupB.scopeKey}|#43|${SHA_1}`].notifiedAt > 0);

  // Tick 3: both channels succeeded -> fully deduped
  await evaluateAutoMergeQueueForRepo(envB.db, setupB.cfg, setupB.repoConfig, {
    allRepoItems: [i43], execFn: ghB.execFn, fetchFn: slackB.fetchFn, hostAdapter: spyB.adapter, secretsPath: envB.secretsPath, nowMs: NOW_BASE + 20_000,
  });
  assert.equal(slackB.successes.length, 1);
  assert.equal(spyB.sendCalls.length, 1);

  // 5c: partial:true Slack fails while Control succeeds -> tick 2 retries ONLY Slack, zero re-merge, zero 重试合并
  const envC = makeTempEnv(t);
  const setupC = buildConfig({ secretsPath: envC.secretsPath });
  const i44 = seedIssue(envC.db, setupC.scopeKey, 'acme/alpha', makeIssue(44));
  const slackC = makeSlackSpy({ failSlackNext: true, failSlackOnce: true });
  const spyC = makeSpyAdapter();
  const ghC = makeExec({ issues: { 44: makeIssue(44) }, prs: [makePr(103, 44)], failIssueEdit: true });
  await evaluateAutoMergeQueueForRepo(envC.db, setupC.cfg, setupC.repoConfig, {
    allRepoItems: [i44], execFn: ghC.execFn, fetchFn: slackC.fetchFn, hostAdapter: spyC.adapter, secretsPath: envC.secretsPath, nowMs: NOW_BASE,
  });
  assert.equal(slackC.successes.length, 0);
  assert.equal(spyC.sendCalls.length, 1);
  assert.equal(envC.db.getKv(AUTO_MERGE_QUEUE_STATE_KV, {})[`${setupC.scopeKey}|#44|${SHA_1}`].notifiedAt, 0);

  await evaluateAutoMergeQueueForRepo(envC.db, setupC.cfg, setupC.repoConfig, {
    allRepoItems: [i44], execFn: ghC.execFn, fetchFn: slackC.fetchFn, hostAdapter: spyC.adapter, secretsPath: envC.secretsPath, nowMs: NOW_BASE + 10_000,
  });
  assert.equal(ghC.calls.filter((c) => c.op === 'pr_merge').length, 1, 'partial:true retry must not re-merge');
  assert.equal(slackC.successes.length, 1, 'partial:true Slack alert must recover');
  assert.equal((slackC.successes[0].text || '').includes('重试合并'), false);
  assert.equal(spyC.sendCalls.length, 1, 'partial:true retry must not re-wake Control');
  assert.ok(envC.db.getKv(AUTO_MERGE_QUEUE_STATE_KV, {})[`${setupC.scopeKey}|#44|${SHA_1}`].notifiedAt > 0);
});

test('rework 6: UNKNOWN mergeable combined with BLOCKED or BEHIND alerts Control while pure UNKNOWN stays silent', async (t) => {
  const autoSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src/shared/auto-merge-queue.mjs'), 'utf8');
  assert.equal(/\\bis UNKNOWN\\b/.test(autoSrc), false, 'must not match English error text regex for UNKNOWN');

  for (const [status, expectBlocked] of [['BLOCKED', true], ['BEHIND', true], ['CLEAN', false], ['UNKNOWN', false]]) {
    const env = makeTempEnv(t);
    const { cfg, scopeKey, repoConfig } = buildConfig({ secretsPath: env.secretsPath });
    const item = seedIssue(env.db, scopeKey, 'acme/alpha', makeIssue(88));
    const slack = makeSlackSpy();
    const spy = makeSpyAdapter();
    const gh = makeExec({
      issues: { 88: makeIssue(88) },
      prs: [makePr(488, 88, { mergeable: 'UNKNOWN', mergeStateStatus: status })],
    });
    const res = await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
      allRepoItems: [item], execFn: gh.execFn, fetchFn: slack.fetchFn, hostAdapter: spy.adapter, secretsPath: env.secretsPath, nowMs: NOW_BASE,
    });
    if (expectBlocked) {
      assert.equal(res.blocked, 1, `UNKNOWN + ${status} must block`);
      assert.equal(res.silent, 0, `UNKNOWN + ${status} must not be silent`);
      assert.equal(slack.successes.length, 1, `UNKNOWN + ${status} must alert Slack`);
      assert.equal(spy.sendCalls.length, 1, `UNKNOWN + ${status} must wake Control`);
    } else {
      assert.equal(res.silent, 1, `UNKNOWN + ${status} must stay silent`);
      assert.equal(res.blocked, 0, `UNKNOWN + ${status} must not block`);
      assert.equal(slack.successes.length, 0);
      assert.equal(spy.sendCalls.length, 0);
    }
  }
});
