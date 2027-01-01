import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CLI_COMMANDS } from '../src/cli/commands.mjs';
import { runMergeQueueCliCommand } from '../src/cli/merge-queue.mjs';
import {
  DECISION_OPTIONS_MATRIX,
  MAX_QUICK_REPLY_LENGTH,
  getDefaultDecisionOptions,
  isPlaceholderOption,
  resolveDecisionSplitLabel,
  setChannelSecret,
} from '../src/shared/channels/index.mjs';
import {
  createDefaultConfig,
  normalizeConfig,
  normalizeRepoConfig,
  upsertChannelAccount,
  upsertRepo,
} from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { githubSecretKey } from '../src/shared/github-accounts.mjs';
import { runImmediateKvTx } from '../src/shared/pending-rebinds-store.mjs';
import { countFileLines, runStaticHygiene } from '../scripts/static-hygiene.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';
import { makeSpyAdapter } from './helpers/ephemeral-specialist-fixtures.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const SHA_1 = '1111111111111111111111111111111111111111';
const SHA_2 = '2222222222222222222222222222222222222222';
const SQUASH_SHA = 'cccccccccccccccccccccccccccccccccccccccc';
const FAKE_GH_TOKEN = 'fake-gh-test-token-not-real';
const FAKE_SLACK_TOKEN = 'xoxb-mock-amq-token';
const MIDDLE_DOT = '\u00b7';
const NOW_BASE = 1_800_000_000_000;

const loadAutoMergeModule = () => import('../src/shared/auto-merge-queue.mjs');

function makeTempEnv(t, prefix = 'gtd-amq-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  t.after(() => { db.close(); closeSharedDb(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, dbPath, secretsPath, db };
}

function makeLocalRepoDir(t, pkgName) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-amq-repo-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkgName, version: '1.0.0' }), 'utf8');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeJudgeReview({ id = 10, issue = 42, commit = SHA_1, author = 'judge-bot', verdict = 'pass', specRev = 'r1' } = {}) {
  const payload = { verdict, issue, commit, specRev };
  return {
    id, state: 'COMMENTED', submittedAt: '2027-01-01T01:00:00Z', submitted_at: '2027-01-01T01:00:00Z',
    commit: { oid: commit }, commit_id: commit, author: { login: author }, user: { login: author },
    body: `<!-- factory:judge ${JSON.stringify(payload)} -->\nLooks good.`,
  };
}

function makeOpenIssue({ number = 42, body = 'Spec-Rev: r1', labels = ['stage:merge-queue', 'P2'], state = 'open' } = {}) {
  return {
    number, title: `Task #${number}`, body, state,
    labels: labels.map((l) => (typeof l === 'string' ? { name: l } : l)),
    author: { login: 'worker-bot' }, user: { login: 'worker-bot' },
    url: `https://github.com/acme/alpha/issues/${number}`,
  };
}

function makeOpenPr({
  number = 101, issueNumber = 42, headRefOid = SHA_1, author = 'worker-bot', body = '',
  mergeable = 'MERGEABLE', mergeStateStatus = 'CLEAN', isDraft = false, files = [{ filename: 'docs/guide.md' }],
  statusCheckRollup = [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2027-01-01T00:50:00Z', completedAt: '2027-01-01T00:55:00Z' }],
  reviews = null,
} = {}) {
  return {
    number, title: `feat: task #${issueNumber}`, body: body || `Spec-Rev: r1\n\nCloses #${issueNumber}`,
    state: 'OPEN', isDraft, mergeable, mergeStateStatus, headRefOid, headRefName: `work/issue-${issueNumber}`,
    baseRefName: 'main', author: { login: author }, statusCheckRollup, files, mergeCommit: null,
    reviews: reviews ?? [makeJudgeReview({ issue: issueNumber, commit: headRefOid, author: author === 'solo-dev' ? 'solo-dev' : 'judge-bot' })],
  };
}

function buildScenarioConfig({
  secretsPath, repo = 'acme/alpha', localPath = '', approvalMode = 'risk-only',
  autoMergeAllowSingleAccount = false, singleAccount = false, dispatchEnabled = true,
} = {}) {
  const judgeAccountId = singleAccount ? 'ghacct:solo0001' : 'ghacct:judg0001';
  const judgeLogin = singleAccount ? 'solo-dev' : 'judge-bot';
  const workerAccountId = singleAccount ? 'ghacct:solo0001' : 'ghacct:work0001';
  const scopeKey = `github.com|${judgeAccountId}|${repo.toLowerCase()}`;
  setChannelSecret('acct-amq-slack', { botToken: FAKE_SLACK_TOKEN, appId: 'A_AMQ' }, secretsPath);
  setChannelSecret(githubSecretKey(judgeAccountId), { token: FAKE_GH_TOKEN }, secretsPath);
  if (!singleAccount) setChannelSecret(githubSecretKey(workerAccountId), { token: FAKE_GH_TOKEN }, secretsPath);

  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = dispatchEnabled;
  cfg.notifyDesktop = false;
  cfg.githubAccounts = singleAccount
    ? [{ id: judgeAccountId, label: judgeLogin, login: judgeLogin, host: 'github.com', source: 'token', enabled: true }]
    : [
        { id: workerAccountId, label: 'worker-bot', login: 'worker-bot', host: 'github.com', source: 'token', enabled: true },
        { id: judgeAccountId, label: judgeLogin, login: judgeLogin, host: 'github.com', source: 'token', enabled: true },
      ];
  cfg.repos = [{
    id: `repo:${scopeKey}`, scopeKey, gitHost: 'github.com', accountId: judgeAccountId, repo,
    alias: repo.split('/')[1], localPath, enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true,
    githubAccountId: judgeAccountId,
    ...(approvalMode === undefined ? {} : { approvalMode }),
    ...(autoMergeAllowSingleAccount === undefined ? {} : { autoMergeAllowSingleAccount }),
  }];
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-amq-slack', provider: 'slack', label: 'AMQ Slack', accountId: 'U_BOT', botId: 'B_BOT',
    appId: 'A_AMQ', accountName: 'Control', tokenMask: 'xoxb-***ken', scopes: ['channels:history', 'chat:write'],
  }).config;
  const subPrefix = `sub:${repo.replace('/', '__')}`;
  cfg.subscriptions = [
    {
      id: `${subPrefix}:control`, scopeKey, gitHost: 'github.com', accountId: judgeAccountId, repo,
      name: 'Control', unit: 'Control', role: 'control', enabled: true, routeMode: 'per-role',
      hostId: 'antigravity', conversationId: 'conv-ctrl-resident', maxConcurrent: 1, githubAccountId: judgeAccountId,
      rules: { itemKinds: ['issue'], allLabels: ['stage:spec'], anyLabels: [], excludeLabels: [] },
      humanChannel: {
        enabled: true, provider: 'slack', accountId: 'acct-amq-slack', channelId: 'C_AMQ_CTRL',
        channelName: 'ctrl-amq', triggerMode: 'mention', notifyOnEscalation: true,
      },
    },
    {
      id: `${subPrefix}:judge`, scopeKey, gitHost: 'github.com', accountId: judgeAccountId, repo,
      name: 'Judge', unit: 'Judge', role: 'judge', enabled: true, routeMode: 'per-role',
      hostId: 'antigravity', conversationId: 'conv-judge-resident', maxConcurrent: 1, githubAccountId: judgeAccountId,
      rules: { itemKinds: ['issue'], allLabels: ['stage:judge'], anyLabels: [], excludeLabels: [] },
    },
  ];
  const normalized = normalizeConfig(cfg);
  return { cfg: normalized, scopeKey, repoConfig: normalized.repos[0] };
}

function seedCachedIssue(db, scopeKey, repo, issue, updatedAtMs = 10_000) {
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

function makeSlackFetchSpy() {
  const calls = [];
  let seq = 0;
  const fetchFn = async (input, init = {}) => {
    const url = String(input);
    if (!url.startsWith('https://slack.com/api/')) throw new Error(`Unexpected outbound fetch: ${url}`);
    const method = url.slice('https://slack.com/api/'.length).split('?')[0];
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
    calls.push({ url, method, body });
    if (method === 'chat.postMessage') {
      seq += 1;
      const ts = `1700000100.000${seq}00`;
      return new Response(JSON.stringify({ ok: true, channel: body.channel || 'C_AMQ_CTRL', ts, message: { ts, thread_ts: body.thread_ts || '', text: body.text || '' } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, postCalls: () => calls.filter((c) => c.method === 'chat.postMessage'), fetchFn };
}

function makeFakeExec(state) {
  const calls = [];
  const emitApi = (status, data, includeHeaders) => ({
    stdout: includeHeaders
      ? `HTTP/2.0 ${status} Status\nContent-Type: application/json; charset=utf-8\n\n${JSON.stringify(data)}`
      : JSON.stringify(data),
    stderr: '',
  });
  const pick = (obj, fieldsRaw) => {
    if (!fieldsRaw) return obj;
    const out = {};
    for (const f of String(fieldsRaw).split(',').map((s) => s.trim()).filter(Boolean)) out[f] = obj[f];
    return out;
  };
  const flagVal = (args, name) => (args.indexOf(name) >= 0 ? args[args.indexOf(name) + 1] : '');
  const flagVals = (args, name) => args.reduce((acc, a, i) => (a === name && args[i + 1] !== undefined ? [...acc, args[i + 1]] : acc), []);
  const execFn = async (bin, args = []) => {
    const cmdLine = `${bin} ${args.join(' ')}`;
    if (/(^|\/)(npm|npx)$/.test(String(bin)) || cmdLine.includes('install-local.mjs') || /\bnpm\s+run\s+build\b/.test(cmdLine)) {
      assert.fail(`Sidecar auto-merge must never execute build or install: ${cmdLine}`);
    }
    if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' };
    if (args[0] === 'auth' && args[1] === 'token') return { stdout: `${FAKE_GH_TOKEN}\n`, stderr: '' };
    if (args[0] === 'auth' && args[1] === 'status') return { stdout: 'Logged in\n', stderr: '' };
    if (args[0] === 'api') {
      const includeHeaders = args.includes('-i') || args.includes('--include');
      const endpoint = args.find((a) => a.startsWith('/repos/') || a === '/user') || '';
      const urlObj = new URL(endpoint.startsWith('/') ? endpoint : `/${endpoint}`, 'https://api.github.com');
      const { pathname } = urlObj;
      const page = Number(urlObj.searchParams.get('page') || '1');
      calls.push({ op: 'api', pathname, args: [...args] });
      if (pathname === '/user') return emitApi(200, { login: state.login || 'judge-bot' }, includeHeaders);
      const blockedMatch = pathname.match(/\/issues\/(\d+)\/dependencies\/blocked_by$/);
      if (blockedMatch) {
        if (state.blockedByStatus >= 400) return emitApi(state.blockedByStatus, { message: 'Forbidden' }, includeHeaders);
        return emitApi(200, page === 1 ? (state.blockedBy?.[blockedMatch[1]] || []) : [], includeHeaders);
      }
      const reviewsMatch = pathname.match(/\/pulls\/(\d+)\/reviews$/);
      if (reviewsMatch) {
        const pr = state.prs.find((p) => String(p.number) === reviewsMatch[1]);
        return emitApi(200, page === 1 ? (pr?.reviews || []) : [], includeHeaders);
      }
      const filesMatch = pathname.match(/\/pulls\/(\d+)\/files$/);
      if (filesMatch) {
        const pr = state.prs.find((p) => String(p.number) === filesMatch[1]);
        return emitApi(200, page === 1 ? (pr?.files || []) : [], includeHeaders);
      }
      const prMatch = pathname.match(/\/pulls\/(\d+)$/);
      if (prMatch) {
        const pr = state.prs.find((p) => String(p.number) === prMatch[1]);
        if (!pr) return emitApi(404, { message: 'Not Found' }, includeHeaders);
        return emitApi(200, { ...pr, state: String(pr.state || 'OPEN').toLowerCase(), head: { sha: pr.headRefOid } }, includeHeaders);
      }
      if (pathname.endsWith('/pulls')) {
        const open = state.prs.filter((p) => String(p.state || 'OPEN').toUpperCase() === 'OPEN');
        return emitApi(200, page === 1 ? open.map((p) => ({ ...p, state: 'open', head: { ref: p.headRefName, sha: p.headRefOid }, base: { ref: p.baseRefName } })) : [], includeHeaders);
      }
      const issueMatch = pathname.match(/\/issues\/(\d+)$/);
      if (issueMatch) {
        const issue = state.issues[issueMatch[1]];
        if (!issue) return emitApi(404, { message: 'Not Found' }, includeHeaders);
        return emitApi(200, { ...issue, state: String(issue.state || 'open').toLowerCase() }, includeHeaders);
      }
      return emitApi(404, { message: `Unhandled endpoint: ${endpoint}` }, includeHeaders);
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      const num = Number(args[2]);
      calls.push({ op: 'pr_view', number: num, args: [...args] });
      const pr = state.prs.find((p) => p.number === num);
      if (!pr) throw new Error(`PR #${num} not found`);
      return { stdout: JSON.stringify(pick(pr, flagVal(args, '--json'))), stderr: '' };
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      const num = Number(args[2]);
      calls.push({ op: 'pr_merge', number: num, args: [...args] });
      if (typeof state.onPrMerge === 'function') await state.onPrMerge(num, args);
      const pr = state.prs.find((p) => p.number === num);
      if (state.failPrMergeRace) {
        if (pr) { pr.state = 'MERGED'; pr.mergeCommit = { oid: SQUASH_SHA }; }
        throw new Error('Pull request was already merged');
      }
      if (state.failPrMergeError) throw new Error(state.failPrMergeError);
      if (pr) { pr.state = 'MERGED'; pr.mergeCommit = { oid: SQUASH_SHA }; }
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'issue' && args[1] === 'edit') {
      const num = Number(args[2]);
      const addLabels = flagVals(args, '--add-label');
      const removeLabels = flagVals(args, '--remove-label');
      calls.push({ op: 'issue_edit', number: num, addLabels, removeLabels, args: [...args] });
      if (state.failIssueEdit) throw new Error('simulated gh issue edit failure');
      const issue = state.issues[String(num)];
      if (issue) {
        const set = new Set((issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name)));
        for (const r of removeLabels) set.delete(r);
        for (const a of addLabels) set.add(a);
        issue.labels = [...set].map((name) => ({ name }));
      }
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'issue' && args[1] === 'view') {
      calls.push({ op: 'issue_view', number: Number(args[2]), args: [...args] });
      const issue = state.issues[String(args[2])];
      if (!issue) throw new Error(`Issue #${args[2]} not found`);
      return { stdout: JSON.stringify(pick(issue, flagVal(args, '--json'))), stderr: '' };
    }
    throw new Error(`Unexpected command in fake exec: ${cmdLine}`);
  };
  return { calls, execFn };
}

function readStateEntries(db) {
  const raw = db.getKv('auto_merge_queue_state', {});
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function findEntryForIssue(db, issueNumber, headRefOid = '') {
  for (const [key, val] of Object.entries(readStateEntries(db))) {
    if (!val || typeof val !== 'object') continue;
    const matchIssue = val.issueNumber === issueNumber || key.includes(`#${issueNumber}`) || key.includes(`|${issueNumber}|`);
    const matchSha = !headRefOid || val.headRefOid === headRefOid || key.includes(headRefOid);
    if (matchIssue && matchSha) return { key, val };
  }
  return null;
}

test('config: normalizeRepoConfig defaults approvalMode to risk-only, strips autoMergeQueue, and handles allowSingleAccount', () => {
  for (const bad of [undefined, false, 'true', 1, null, {}, 'auto']) {
    const norm = normalizeRepoConfig({ repo: 'acme/alpha', approvalMode: bad, autoMergeQueue: bad, autoMergeAllowSingleAccount: bad });
    assert.equal(norm.approvalMode, 'risk-only', `approvalMode=${JSON.stringify(bad)}`);
    assert.equal('autoMergeQueue' in norm, false, `autoMergeQueue=${JSON.stringify(bad)}`);
    assert.equal('autoMergeAllowSingleAccount' in norm, false, `autoMergeAllowSingleAccount=${JSON.stringify(bad)}`);
  }
  const legacyTrue = normalizeRepoConfig({ repo: 'acme/alpha', autoMergeQueue: true, autoMergeAllowSingleAccount: true });
  assert.equal(legacyTrue.approvalMode, 'risk-only');
  assert.equal('autoMergeQueue' in legacyTrue, false);
  assert.equal(legacyTrue.autoMergeAllowSingleAccount, true);

  let cfg = upsertRepo(createDefaultConfig(), { repo: 'acme/alpha', approvalMode: 'full-auto', autoMergeAllowSingleAccount: true }).config;
  cfg = upsertRepo(cfg, { repo: 'acme/alpha', alias: 'alpha-renamed' }).config;
  assert.equal(cfg.repos[0].approvalMode, 'full-auto');
  assert.equal(cfg.repos[0].autoMergeAllowSingleAccount, true);

  cfg = upsertRepo(cfg, { repo: 'acme/alpha', approvalMode: 'strict', autoMergeAllowSingleAccount: false }).config;
  assert.equal(cfg.repos[0].approvalMode, 'strict');
  assert.equal('autoMergeQueue' in cfg.repos[0], false);
  assert.equal('autoMergeAllowSingleAccount' in cfg.repos[0], false);
});

test('decision-options: auto_merge_queue_blocked meets matrix guard and partial:true forbids retry merge option', () => {
  const matrix = DECISION_OPTIONS_MATRIX.auto_merge_queue_blocked;
  assert.ok(Array.isArray(matrix) && matrix.length >= 2 && matrix.length <= 4);
  assert.equal(matrix[0].startsWith('[推荐]'), true);
  for (const opt of matrix) {
    assert.ok(Array.from(opt).length <= MAX_QUICK_REPLY_LENGTH);
    assert.equal(isPlaceholderOption(opt), false);
    assert.equal(opt.includes(MIDDLE_DOT), false);
  }
  const partialOpts = getDefaultDecisionOptions('auto_merge_queue_blocked', { issueNumber: 42, partial: true, extra: { partial: true } });
  assert.ok(partialOpts.length >= 2 && partialOpts.length <= 4);
  assert.equal(partialOpts[0].startsWith('[推荐]'), true);
  for (const opt of partialOpts) {
    assert.ok(Array.from(opt).length <= MAX_QUICK_REPLY_LENGTH);
    assert.equal(isPlaceholderOption(opt), false);
    assert.equal(opt.includes(MIDDLE_DOT), false);
    assert.equal(opt.includes('重试合并'), false, `partial:true must not suggest retry merge: ${opt}`);
  }
  const splitLabel = resolveDecisionSplitLabel('auto_merge_queue_blocked');
  assert.ok(splitLabel && splitLabel !== 'auto_merge_queue_blocked');
  assert.equal(splitLabel.includes(MIDDLE_DOT), false);
});

test('merge-queue CLI: blockSingleAccount is JS-only, blocks self-review pre-merge, and attaches metadata on fail and pass', async (t) => {
  const env = makeTempEnv(t);
  const { cfg } = buildScenarioConfig({ secretsPath: env.secretsPath, singleAccount: true, approvalMode: 'balanced' });
  await assert.rejects(
    () => runMergeQueueCliCommand({ db: env.db, cfg, flags: { repo: 'acme/alpha', number: '42', 'block-single-account': true }, secretsPath: env.secretsPath }),
    /Unknown option/
  );

  const singleExec = makeFakeExec({ login: 'solo-dev', issues: { 42: makeOpenIssue() }, prs: [makeOpenPr({ author: 'solo-dev' })] });
  const blocked = await runMergeQueueCliCommand({
    db: env.db, cfg, flags: { repo: 'acme/alpha', number: '42', sync: false, notify: false },
    blockSingleAccount: true, execFn: singleExec.execFn, secretsPath: env.secretsPath,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.data.code, 'AUTO_MERGE_SINGLE_ACCOUNT_BLOCKED');
  assert.ok(String(blocked.data.error || '').length > 0 && String(blocked.data.error).length < 180);
  assert.match(String(blocked.data.error || ''), /Judge/);
  assert.match(String(blocked.data.error || ''), /允许单账号自审自动合入/);
  assert.equal(blocked.data.prNumber, 101);
  assert.equal(blocked.data.headRefOid, SHA_1);
  assert.equal(blocked.data.singleAccountMode, true);
  assert.equal(singleExec.calls.some((c) => c.op === 'pr_merge'), false);

  const noPr = await runMergeQueueCliCommand({
    db: env.db, cfg, flags: { repo: 'acme/alpha', number: '42', sync: false, notify: false },
    execFn: makeFakeExec({ login: 'solo-dev', issues: { 42: makeOpenIssue() }, prs: [] }).execFn, secretsPath: env.secretsPath,
  });
  assert.equal(noPr.data.code, 'PR_NOT_FOUND');
  assert.equal(noPr.data.prNumber, null);
  assert.equal(noPr.data.headRefOid, '');

  for (const [label, opts, code, extraCheck] of [
    ['high-risk', { prs: [makeOpenPr({ author: 'solo-dev', files: [{ filename: 'src/shared/config.mjs' }] })] }, 'HIGH_RISK_FILES_DETECTED'],
    ['merge-fail', { prs: [makeOpenPr({ author: 'solo-dev' })], failPrMergeError: 'boom' }, 'PR_MERGE_FAILED'],
    ['partial', { prs: [makeOpenPr({ author: 'solo-dev' })], failIssueEdit: true }, 'ISSUE_LABEL_UPDATE_FAILED', (d) => assert.equal(d.partial, true)],
  ]) {
    const res = await runMergeQueueCliCommand({
      db: env.db, cfg, flags: { repo: 'acme/alpha', number: '42', sync: false, notify: false },
      execFn: makeFakeExec({ login: 'solo-dev', issues: { 42: makeOpenIssue() }, ...opts }).execFn, secretsPath: env.secretsPath,
    });
    assert.equal(res.data.code, code, label);
    assert.equal(res.data.prNumber, 101, label);
    assert.equal(res.data.headRefOid, SHA_1, label);
    assert.equal(res.data.singleAccountMode, true, label);
    if (extraCheck) extraCheck(res.data);
  }

  const okRes = await runMergeQueueCliCommand({
    db: env.db, cfg, flags: { repo: 'acme/alpha', number: '42', sync: false, notify: false },
    blockSingleAccount: false, execFn: makeFakeExec({ login: 'solo-dev', issues: { 42: makeOpenIssue() }, prs: [makeOpenPr({ author: 'solo-dev' })] }).execFn,
    secretsPath: env.secretsPath,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.data.prNumber, 101);
  assert.equal(okRes.data.headRefOid, SHA_1);
  assert.equal(okRes.data.singleAccountMode, true);
});

test('auto-merge-queue: strict/balanced/disabled repo config is a no-op and maxPerTick defaults to 1', async (t) => {
  const { evaluateAutoMergeQueueForRepo } = await loadAutoMergeModule();
  const env = makeTempEnv(t);
  for (const [mode, enabled] of [['strict', true], ['balanced', true], ['risk-only', false]]) {
    const { cfg, scopeKey, repoConfig } = buildScenarioConfig({ secretsPath: env.secretsPath, approvalMode: mode });
    const rawRepo = { ...repoConfig, enabled };
    const item = seedCachedIssue(env.db, scopeKey, 'acme/alpha', makeOpenIssue({ number: 10 }));
    const slack = makeSlackFetchSpy();
    const gh = makeFakeExec({ issues: { 10: makeOpenIssue({ number: 10 }) }, prs: [makeOpenPr({ number: 201, issueNumber: 10 })] });
    await evaluateAutoMergeQueueForRepo(env.db, cfg, rawRepo, {
      allRepoItems: [item], execFn: gh.execFn, fetchFn: slack.fetchFn, secretsPath: env.secretsPath, nowMs: NOW_BASE,
    });
    assert.equal(gh.calls.length, 0);
    assert.equal(slack.postCalls().length, 0);
    assert.equal(Object.keys(readStateEntries(env.db)).length, 0);
  }

  const { cfg, scopeKey, repoConfig } = buildScenarioConfig({ secretsPath: env.secretsPath, approvalMode: 'risk-only' });
  const i1 = seedCachedIssue(env.db, scopeKey, 'acme/alpha', makeOpenIssue({ number: 11 }));
  const i2 = seedCachedIssue(env.db, scopeKey, 'acme/alpha', makeOpenIssue({ number: 12 }));
  const slack = makeSlackFetchSpy();
  const gh = makeFakeExec({
    issues: { 11: makeOpenIssue({ number: 11 }), 12: makeOpenIssue({ number: 12 }) },
    prs: [makeOpenPr({ number: 211, issueNumber: 11 }), makeOpenPr({ number: 212, issueNumber: 12 })],
  });
  await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
    allRepoItems: [i1, i2], execFn: gh.execFn, fetchFn: slack.fetchFn, secretsPath: env.secretsPath, nowMs: NOW_BASE,
  });
  assert.equal(gh.calls.filter((c) => c.op === 'pr_merge').length, 1, 'maxPerTick must default to 1');
});

test('auto-merge-queue: positive single-call merge detects plugin repo via package.json without hardcoded repo name', async (t) => {
  const { evaluateAutoMergeQueueForRepo } = await loadAutoMergeModule();

  // Subcase A: non-default repo name whose package.json IS github-task-dispatch
  const envA = makeTempEnv(t);
  const pluginDir = makeLocalRepoDir(t, 'github-task-dispatch');
  const setupA = buildScenarioConfig({ secretsPath: envA.secretsPath, repo: 'acme/custom-fork', localPath: pluginDir, approvalMode: 'risk-only' });
  const itemA = seedCachedIssue(envA.db, setupA.scopeKey, 'acme/custom-fork', makeOpenIssue({ number: 42 }));
  const slackA = makeSlackFetchSpy();
  const spyA = makeSpyAdapter();
  let sawInFlight = false;
  const stateA = {
    issues: { 42: makeOpenIssue({ number: 42 }) }, prs: [makeOpenPr({ number: 101, issueNumber: 42 })],
    onPrMerge: () => {
      const mid = findEntryForIssue(envA.db, 42, SHA_1);
      sawInFlight = Boolean(mid && mid.val.status === 'in_flight' && mid.val.startedAt > 0);
    },
  };
  const ghA = makeFakeExec(stateA);
  await evaluateAutoMergeQueueForRepo(envA.db, setupA.cfg, setupA.repoConfig, {
    allRepoItems: [itemA], execFn: ghA.execFn, fetchFn: slackA.fetchFn, hostAdapter: spyA.adapter,
    secretsPath: envA.secretsPath, nowMs: NOW_BASE,
  });
  assert.equal(sawInFlight, true, 'must record in_flight before gh pr merge');
  assert.equal(ghA.calls.filter((c) => c.op === 'pr_merge').length, 1);
  assert.equal(ghA.calls.filter((c) => c.op === 'pr_view').length, 2, 'must not double-run dry-run before merge');
  assert.equal(ghA.calls.filter((c) => c.op === 'issue_view').length, 0, 'must not auto-pass --parent');
  assert.equal(ghA.calls.some((c) => c.op === 'issue_edit' && c.addLabels.includes('stage:done')), true);
  assert.equal(findEntryForIssue(envA.db, 42, SHA_1)?.val.status, 'merged');
  assert.equal(findEntryForIssue(envA.db, 42, SHA_1)?.val.mergedSha, SQUASH_SHA);
  assert.equal(slackA.postCalls().length, 1);
  assert.match(slackA.postCalls()[0].body.text || '', /已自动合入，待本机同步安装/);

  await evaluateAutoMergeQueueForRepo(envA.db, setupA.cfg, setupA.repoConfig, {
    allRepoItems: [itemA], execFn: ghA.execFn, fetchFn: slackA.fetchFn, hostAdapter: spyA.adapter,
    secretsPath: envA.secretsPath, nowMs: NOW_BASE + 10_000,
  });
  assert.equal(ghA.calls.filter((c) => c.op === 'pr_merge').length, 1);
  assert.equal(slackA.postCalls().length, 1);

  // Subcase B: repo name contains github-task-dispatch, but package.json is NOT the plugin
  const envB = makeTempEnv(t);
  const setupB = buildScenarioConfig({ secretsPath: envB.secretsPath, repo: 'acme/github-task-dispatch', localPath: makeLocalRepoDir(t, 'unrelated-app'), approvalMode: 'risk-only' });
  const itemB = seedCachedIssue(envB.db, setupB.scopeKey, 'acme/github-task-dispatch', makeOpenIssue({ number: 52 }));
  const slackB = makeSlackFetchSpy();
  const ghB = makeFakeExec({ issues: { 52: makeOpenIssue({ number: 52 }) }, prs: [makeOpenPr({ number: 152, issueNumber: 52 })] });
  await evaluateAutoMergeQueueForRepo(envB.db, setupB.cfg, setupB.repoConfig, {
    allRepoItems: [itemB], execFn: ghB.execFn, fetchFn: slackB.fetchFn, secretsPath: envB.secretsPath, nowMs: NOW_BASE,
  });
  assert.equal(slackB.postCalls().length, 1);
  assert.equal((slackB.postCalls()[0].body.text || '').includes('待本机同步安装'), false);
});

test('auto-merge-queue: single-account repo blocks until autoMergeAllowSingleAccount=true', async (t) => {
  const { evaluateAutoMergeQueueForRepo } = await loadAutoMergeModule();
  const env = makeTempEnv(t);
  const blocked = buildScenarioConfig({ secretsPath: env.secretsPath, singleAccount: true, approvalMode: 'risk-only', autoMergeAllowSingleAccount: false });
  const item = seedCachedIssue(env.db, blocked.scopeKey, 'acme/alpha', makeOpenIssue({ number: 60 }));
  const slack = makeSlackFetchSpy();
  const spy = makeSpyAdapter();
  const gh = makeFakeExec({ login: 'solo-dev', issues: { 60: makeOpenIssue({ number: 60 }) }, prs: [makeOpenPr({ number: 160, issueNumber: 60, author: 'solo-dev' })] });
  await evaluateAutoMergeQueueForRepo(env.db, blocked.cfg, blocked.repoConfig, {
    allRepoItems: [item], execFn: gh.execFn, fetchFn: slack.fetchFn, hostAdapter: spy.adapter, secretsPath: env.secretsPath, nowMs: NOW_BASE,
  });
  assert.equal(gh.calls.some((c) => c.op === 'pr_merge'), false);
  assert.equal(findEntryForIssue(env.db, 60, SHA_1)?.val.code, 'AUTO_MERGE_SINGLE_ACCOUNT_BLOCKED');
  assert.equal(slack.postCalls().length, 1);
  assert.equal(spy.sendCalls.length, 1);

  const allowEnv = makeTempEnv(t);
  const allow = buildScenarioConfig({ secretsPath: allowEnv.secretsPath, singleAccount: true, approvalMode: 'risk-only', autoMergeAllowSingleAccount: true });
  const allowItem = seedCachedIssue(allowEnv.db, allow.scopeKey, 'acme/alpha', makeOpenIssue({ number: 61 }));
  const allowGh = makeFakeExec({ login: 'solo-dev', issues: { 61: makeOpenIssue({ number: 61 }) }, prs: [makeOpenPr({ number: 161, issueNumber: 61, author: 'solo-dev' })] });
  await evaluateAutoMergeQueueForRepo(allowEnv.db, allow.cfg, allow.repoConfig, {
    allRepoItems: [allowItem], execFn: allowGh.execFn, fetchFn: makeSlackFetchSpy().fetchFn, secretsPath: allowEnv.secretsPath, nowMs: NOW_BASE,
  });
  assert.equal(allowGh.calls.filter((c) => c.op === 'pr_merge').length, 1);
  assert.equal(findEntryForIssue(allowEnv.db, 61, SHA_1)?.val.status, 'merged');
});

test('auto-merge-queue: transient gates stay silent without blacklisting headRefOid or waking Control', async (t) => {
  const { evaluateAutoMergeQueueForRepo } = await loadAutoMergeModule();
  const cases = [
    { name: 'CI_CHECKS_PENDING', num: 71, pr: makeOpenPr({ number: 301, issueNumber: 71, statusCheckRollup: [{ __typename: 'StatusContext', context: 'ext', state: 'PENDING', startedAt: '2027-01-01T00:50:00Z' }] }) },
    { name: 'ISSUE_HAS_OPEN_BLOCKERS', num: 72, blockedBy: { 72: [{ number: 5, state: 'open', labels: [{ name: 'stage:work' }] }] }, pr: makeOpenPr({ number: 302, issueNumber: 72 }) },
    { name: 'PR_NOT_READY_UNKNOWN', num: 73, pr: makeOpenPr({ number: 303, issueNumber: 73, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }) },
    { name: 'ISSUE_BLOCKED_BY_LABEL', num: 74, labels: ['stage:merge-queue', 'stage:blocked'], pr: makeOpenPr({ number: 304, issueNumber: 74 }) },
  ];
  for (const tc of cases) {
    const env = makeTempEnv(t);
    const { cfg, scopeKey, repoConfig } = buildScenarioConfig({ secretsPath: env.secretsPath, approvalMode: 'risk-only' });
    const issue = makeOpenIssue({ number: tc.num, labels: tc.labels || ['stage:merge-queue', 'P2'] });
    const item = seedCachedIssue(env.db, scopeKey, 'acme/alpha', issue);
    const slack = makeSlackFetchSpy();
    const spy = makeSpyAdapter();
    const state = { issues: { [tc.num]: issue }, prs: [tc.pr], blockedBy: tc.blockedBy || {} };
    const gh = makeFakeExec(state);
    await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
      allRepoItems: [item], execFn: gh.execFn, fetchFn: slack.fetchFn, hostAdapter: spy.adapter, secretsPath: env.secretsPath, nowMs: NOW_BASE,
    });
    assert.equal(gh.calls.some((c) => c.op === 'pr_merge'), false, tc.name);
    assert.equal(slack.postCalls().length, 0, `${tc.name} must stay silent`);
    assert.equal(spy.sendCalls.length, 0, `${tc.name} must not wake Control`);
    assert.equal(gh.calls.some((c) => c.op === 'issue_edit' && c.addLabels.includes('stage:human-gate')), false, tc.name);
    assert.notEqual(findEntryForIssue(env.db, tc.num, SHA_1)?.val.status, 'blocked', tc.name);

    state.issues[tc.num] = makeOpenIssue({ number: tc.num });
    state.blockedBy = {};
    state.prs = [makeOpenPr({ number: tc.pr.number, issueNumber: tc.num })];
    const clearedItem = seedCachedIssue(env.db, scopeKey, 'acme/alpha', state.issues[tc.num], 20_000);
    await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
      allRepoItems: [clearedItem], execFn: gh.execFn, fetchFn: slack.fetchFn, hostAdapter: spy.adapter, secretsPath: env.secretsPath, nowMs: NOW_BASE + 10_000,
    });
    assert.equal(gh.calls.filter((c) => c.op === 'pr_merge').length, 1, `${tc.name} must merge once cleared`);
  }
});

test('auto-merge-queue: terminal failures wake Control once per (issue, headRefOid, code) and never add stage:human-gate', async (t) => {
  const { evaluateAutoMergeQueueForRepo } = await loadAutoMergeModule();
  const cases = [
    { name: 'HIGH_RISK_FILES_DETECTED', num: 81, sha: SHA_1, pr: makeOpenPr({ number: 401, issueNumber: 81, files: [{ filename: 'src/shared/auto-merge-queue.mjs' }] }) },
    { name: 'SPEC_REV_MISMATCH', num: 82, sha: SHA_1, pr: makeOpenPr({ number: 402, issueNumber: 82, body: 'Spec-Rev: r2\n\nCloses #82' }) },
    { name: 'JUDGE_COMMIT_MISMATCH', num: 83, sha: SHA_1, pr: makeOpenPr({ number: 403, issueNumber: 83, reviews: [makeJudgeReview({ issue: 83, commit: SHA_2 })] }) },
    { name: 'BLOCKED_BY_DEGRADED', num: 84, sha: '', blockedByStatus: 500, pr: makeOpenPr({ number: 404, issueNumber: 84 }) },
    { name: 'PR_NOT_READY_CONFLICTING', num: 85, sha: SHA_1, pr: makeOpenPr({ number: 405, issueNumber: 85, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }) },
  ];
  for (const tc of cases) {
    const env = makeTempEnv(t);
    const { cfg, scopeKey, repoConfig } = buildScenarioConfig({ secretsPath: env.secretsPath, approvalMode: 'risk-only', dispatchEnabled: true });
    const issue = makeOpenIssue({ number: tc.num });
    const item = seedCachedIssue(env.db, scopeKey, 'acme/alpha', issue);
    const slack = makeSlackFetchSpy();
    const spy = makeSpyAdapter();
    const gh = makeFakeExec({ issues: { [tc.num]: issue }, prs: [tc.pr], blockedByStatus: tc.blockedByStatus || 0 });
    await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
      allRepoItems: [item], execFn: gh.execFn, fetchFn: slack.fetchFn, hostAdapter: spy.adapter, secretsPath: env.secretsPath, nowMs: NOW_BASE,
    });
    assert.equal(gh.calls.some((c) => c.op === 'pr_merge'), false, tc.name);
    assert.equal(gh.calls.some((c) => c.op === 'issue_edit' && c.addLabels.includes('stage:human-gate')), false, tc.name);
    assert.equal(slack.postCalls().length, 1, `${tc.name} must send 1 Slack alert`);
    assert.match(slack.postCalls()[0].body.text || '', /1\. \[推荐\]/, tc.name);
    assert.equal(spy.sendCalls.length, 1, `${tc.name} must wake Control once`);
    const entry = findEntryForIssue(env.db, tc.num, tc.sha);
    assert.equal(entry?.val.status, 'blocked', tc.name);
    assert.ok(entry?.val.notifiedAt > 0, tc.name);

    await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
      allRepoItems: [item], execFn: gh.execFn, fetchFn: slack.fetchFn, hostAdapter: spy.adapter, secretsPath: env.secretsPath, nowMs: NOW_BASE + 10_000,
    });
    assert.equal(slack.postCalls().length, 1, `${tc.name} repeat tick must dedupe Slack`);
    assert.equal(spy.sendCalls.length, 1, `${tc.name} repeat tick must dedupe dispatch`);
  }
});

test('auto-merge-queue: PR_MERGE_FAILED race re-check records merged and partial:true never retries merge', async (t) => {
  const { evaluateAutoMergeQueueForRepo } = await loadAutoMergeModule();

  const envA = makeTempEnv(t);
  const setupA = buildScenarioConfig({ secretsPath: envA.secretsPath, approvalMode: 'risk-only' });
  const itemA = seedCachedIssue(envA.db, setupA.scopeKey, 'acme/alpha', makeOpenIssue({ number: 90 }));
  const slackA = makeSlackFetchSpy();
  const spyA = makeSpyAdapter();
  const ghA = makeFakeExec({ issues: { 90: makeOpenIssue({ number: 90 }) }, prs: [makeOpenPr({ number: 501, issueNumber: 90 })], failPrMergeRace: true });
  await evaluateAutoMergeQueueForRepo(envA.db, setupA.cfg, setupA.repoConfig, {
    allRepoItems: [itemA], execFn: ghA.execFn, fetchFn: slackA.fetchFn, hostAdapter: spyA.adapter, secretsPath: envA.secretsPath, nowMs: NOW_BASE,
  });
  assert.equal(findEntryForIssue(envA.db, 90, SHA_1)?.val.status, 'merged');
  assert.equal(findEntryForIssue(envA.db, 90, SHA_1)?.val.mergedSha, SQUASH_SHA);
  assert.equal(slackA.postCalls().length, 0);
  assert.equal(spyA.sendCalls.length, 0);

  const envB = makeTempEnv(t);
  const setupB = buildScenarioConfig({ secretsPath: envB.secretsPath, approvalMode: 'risk-only' });
  const itemB = seedCachedIssue(envB.db, setupB.scopeKey, 'acme/alpha', makeOpenIssue({ number: 91 }));
  const slackB = makeSlackFetchSpy();
  const ghB = makeFakeExec({ issues: { 91: makeOpenIssue({ number: 91 }) }, prs: [makeOpenPr({ number: 502, issueNumber: 91 })], failIssueEdit: true });
  await evaluateAutoMergeQueueForRepo(envB.db, setupB.cfg, setupB.repoConfig, {
    allRepoItems: [itemB], execFn: ghB.execFn, fetchFn: slackB.fetchFn, secretsPath: envB.secretsPath, nowMs: NOW_BASE,
  });
  assert.equal(findEntryForIssue(envB.db, 91, SHA_1)?.val.status, 'merged');
  assert.equal(findEntryForIssue(envB.db, 91, SHA_1)?.val.mergedSha, SQUASH_SHA);
  assert.equal(slackB.postCalls().length, 1);
  assert.equal((slackB.postCalls()[0].body.text || '').includes('重试合并'), false);

  await evaluateAutoMergeQueueForRepo(envB.db, setupB.cfg, setupB.repoConfig, {
    allRepoItems: [itemB], execFn: ghB.execFn, fetchFn: slackB.fetchFn, secretsPath: envB.secretsPath, nowMs: NOW_BASE + 10_000,
  });
  assert.equal(ghB.calls.filter((c) => c.op === 'pr_merge').length, 1, 'partial:true must never retry merge');
});

test('auto-merge-queue: staleInFlightMs recovery and concurrent runImmediateKvTx zero lost updates', async (t) => {
  const { evaluateAutoMergeQueueForRepo, AUTO_MERGE_QUEUE_STATE_KV } = await loadAutoMergeModule();
  assert.equal(AUTO_MERGE_QUEUE_STATE_KV, 'auto_merge_queue_state');

  const env = makeTempEnv(t);
  const { cfg, scopeKey, repoConfig } = buildScenarioConfig({ secretsPath: env.secretsPath, approvalMode: 'risk-only' });
  const item = seedCachedIssue(env.db, scopeKey, 'acme/alpha', makeOpenIssue({ number: 95 }));
  const slack = makeSlackFetchSpy();

  let realKey = '';
  const probeState = {
    issues: { 95: makeOpenIssue({ number: 95 }) }, prs: [makeOpenPr({ number: 601, issueNumber: 95 })],
    onPrMerge: () => { realKey = findEntryForIssue(env.db, 95, SHA_1)?.key || ''; throw new Error('simulated crash mid-merge'); },
  };
  await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
    allRepoItems: [item], execFn: makeFakeExec(probeState).execFn, fetchFn: slack.fetchFn, secretsPath: env.secretsPath, nowMs: NOW_BASE,
  });
  assert.ok(realKey, 'expected real auto_merge_queue_state key');

  const existing = readStateEntries(env.db);
  env.db.setKv(AUTO_MERGE_QUEUE_STATE_KV, {
    ...existing, [realKey]: { ...existing[realKey], status: 'in_flight', startedAt: NOW_BASE, updatedAt: NOW_BASE },
  }, NOW_BASE);
  const freshGh = makeFakeExec({ issues: { 95: makeOpenIssue({ number: 95 }) }, prs: [makeOpenPr({ number: 601, issueNumber: 95 })] });
  await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
    allRepoItems: [item], execFn: freshGh.execFn, fetchFn: slack.fetchFn, secretsPath: env.secretsPath, staleInFlightMs: 60_000, nowMs: NOW_BASE + 10_000,
  });
  assert.equal(freshGh.calls.some((c) => c.op === 'pr_merge'), false, 'fresh in_flight must skip merge');

  const staleGh = makeFakeExec({ issues: { 95: makeOpenIssue({ number: 95 }) }, prs: [makeOpenPr({ number: 601, issueNumber: 95 })] });
  await evaluateAutoMergeQueueForRepo(env.db, cfg, repoConfig, {
    allRepoItems: [item], execFn: staleGh.execFn, fetchFn: slack.fetchFn, secretsPath: env.secretsPath, staleInFlightMs: 60_000, nowMs: NOW_BASE + 61_000,
  });
  assert.equal(staleGh.calls.filter((c) => c.op === 'pr_merge').length, 1, 'stale in_flight must recover');
  assert.equal(findEntryForIssue(env.db, 95, SHA_1)?.val.status, 'merged');

  const db2 = new DispatchDb(env.dbPath);
  t.after(() => db2.close());
  for (let i = 0; i < 10; i += 1) {
    runImmediateKvTx(env.db, ({ getKv, setKv }) => {
      const m = { ...(getKv(AUTO_MERGE_QUEUE_STATE_KV, {}) || {}) };
      m[`c1|${i}`] = { status: 'merged', updatedAt: NOW_BASE + i };
      setKv(AUTO_MERGE_QUEUE_STATE_KV, m, NOW_BASE + i);
    });
    runImmediateKvTx(db2, ({ getKv, setKv }) => {
      const m = { ...(getKv(AUTO_MERGE_QUEUE_STATE_KV, {}) || {}) };
      m[`c2|${i}`] = { status: 'merged', updatedAt: NOW_BASE + i };
      setKv(AUTO_MERGE_QUEUE_STATE_KV, m, NOW_BASE + i);
    });
  }
  const finalMap = readStateEntries(env.db);
  for (let i = 0; i < 10; i += 1) {
    assert.ok(finalMap[`c1|${i}`], `missing c1|${i}`);
    assert.ok(finalMap[`c2|${i}`], `missing c2|${i}`);
  }
});

test('Slice 1 line budgets, CLI count, and static hygiene hold', () => {
  assert.equal(CLI_COMMANDS.length, 56);
  const budgets = [
    ['src/shared/config.mjs', 1429],
    ['src/shared/merge-queue-gates.mjs', 800],
    ['src/cli/merge-queue.mjs', 800],
    ['src/shared/auto-merge-queue.mjs', 800],
    ['test/merge-queue-gates.test.mjs', 800],
    ['test/auto-merge-queue.test.mjs', 800],
    ['test/auto-merge-queue-rework.test.mjs', 800],
  ];
  for (const [relPath, maxLines] of budgets) {
    const absPath = path.join(PROJECT_ROOT, relPath);
    assert.equal(fs.existsSync(absPath), true, `Expected file to exist: ${relPath}`);
    const content = fs.readFileSync(absPath, 'utf8');
    const lines = countFileLines(content);
    assert.ok(lines <= maxLines, `${relPath} (${lines}) must stay <= ${maxLines}`);
    assert.equal(content.includes(MIDDLE_DOT), false, `${relPath} must not contain U+00B7`);
  }
  const hygiene = runStaticHygiene({ rootDir: PROJECT_ROOT, files: budgets.map(([rel]) => rel) });
  assert.equal(hygiene.ok, true, JSON.stringify(hygiene.errors || hygiene));
});
