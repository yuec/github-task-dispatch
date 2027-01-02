import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CLI_COMMANDS } from '../src/cli/commands.mjs';
import { runAutoMergeQueueTick } from '../src/shared/auto-merge-queue.mjs';
import { ESCALATION_STAGES, pushControlEscalationsForRepo, setChannelSecret } from '../src/shared/channels/index.mjs';
import { isThinClientConfig } from '../src/shared/cluster/discovery-config.mjs';
import { createDefaultConfig, normalizeConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { githubSecretKey } from '../src/shared/github-accounts.mjs';
import { setSidecarPaused } from '../src/shared/hosts/sidecar-launcher.mjs';
import { evaluateAndDispatchRepo, runTickOnce } from '../src/shared/orchestrator.mjs';
import { createSidecarRunner } from '../src/sidecar/daemon.mjs';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';
import { makeSpyAdapter } from './helpers/ephemeral-specialist-fixtures.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const SHA_1 = '1111111111111111111111111111111111111111';
const SQUASH_SHA = 'cccccccccccccccccccccccccccccccccccccccc';
const FAKE_GH_TOKEN = 'fake-gh-daemon-e2e-token';
const FAKE_SLACK_TOKEN = 'xoxb-mock-daemon-e2e';
const TEST_URL = 'https://192.0.2.10:8443';
const TEST_FP = 'a'.repeat(64);
const MIDDLE_DOT = '\u00b7';
const NOW_BASE = 1_800_000_000_000;
const AUTO_MERGE_KV = 'auto_merge_queue_state';

const flushAsync = async (rounds = 12) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const waitFor = async (predicate, { maxRounds = 120 } = {}) => {
  for (let i = 0; i < maxRounds; i += 1) {
    if (predicate()) return true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return Boolean(predicate());
};

const readLines = (rel) => countFileLines(fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8'));

function makeIsolatedEnv(t, prefix = 'gtd-amq-e2e-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const configPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const prevHome = process.env.HOME;
  const prevGtdHome = process.env.GITHUB_TASK_DISPATCH_HOME;
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.HOME = dir;
  process.env.GITHUB_TASK_DISPATCH_HOME = dir;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  const db = new DispatchDb(dbPath);
  t.after(() => {
    if (db.conn?.open !== false) db.close();
    closeSharedDb();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevGtdHome === undefined) delete process.env.GITHUB_TASK_DISPATCH_HOME;
    else process.env.GITHUB_TASK_DISPATCH_HOME = prevGtdHome;
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, configPath, secretsPath, db };
}

function makeLocalRepoDir(t, pkgName) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-amq-e2e-repo-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkgName, version: '1.0.0' }), 'utf8');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeJudgeReview({ id = 10, issue = 42, commit = SHA_1, author = 'judge-bot', verdict = 'pass', specRev = 'r1' } = {}) {
  const payload = { verdict, issue, commit, specRev };
  return {
    id, state: 'COMMENTED', submittedAt: '2027-01-01T01:00:00Z', submitted_at: '2027-01-01T01:00:00Z',
    commit: { oid: commit }, commit_id: commit, author: { login: author }, user: { login: author },
    body: `<!-- factory:judge ${JSON.stringify(payload)} -->\nLooks good.`,
  };
}

function makeIssue({ number = 42, repo = 'acme/alpha', body = 'Spec-Rev: r1', labels = ['stage:merge-queue', 'P2'], state = 'open' } = {}) {
  return {
    number, title: `Task #${number}`, body, state,
    labels: labels.map((l) => (typeof l === 'string' ? { name: l } : l)),
    author: { login: 'worker-bot' }, user: { login: 'worker-bot' },
    url: `https://github.com/${repo}/issues/${number}`,
  };
}

function makeOpenPr({
  number = 101, issueNumber = 42, headRefOid = SHA_1, author = 'worker-bot',
  files = [{ filename: 'docs/guide.md' }], reviews = null,
} = {}) {
  return {
    number, title: `feat: task #${issueNumber}`, body: `Spec-Rev: r1\n\nCloses #${issueNumber}`,
    state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    headRefOid, headRefName: `work/issue-${issueNumber}`, baseRefName: 'main',
    author: { login: author }, files, mergeCommit: null,
    statusCheckRollup: [{
      __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS',
      startedAt: '2027-01-01T00:50:00Z', completedAt: '2027-01-01T00:55:00Z',
    }],
    reviews: reviews ?? [makeJudgeReview({ issue: issueNumber, commit: headRefOid, author: author === 'solo-dev' ? 'solo-dev' : 'judge-bot' })],
  };
}

function seedCachedIssue(db, scopeKey, repo, issue, updatedAtMs = NOW_BASE) {
  const labels = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
  const stage = labels.find((l) => l.startsWith('stage:')) || '';
  db.upsertRepoItem({
    scopeKey, repo, number: issue.number, kind: 'issue', title: issue.title || `Task #${issue.number}`,
    body: issue.body || 'Spec-Rev: r1', state: String(issue.state || 'open').toLowerCase(), labels,
    stage, priority: 'P2', priority_rank: 2, track: 'track:full',
    html_url: issue.url || `https://github.com/${repo}/issues/${issue.number}`,
    updated_at_iso: new Date(updatedAtMs).toISOString(), updated_at_ms: updatedAtMs,
  }, updatedAtMs);
  return db.getRepoItem(scopeKey, issue.number);
}

function buildConfig(opts = {}) {
  const {
    secretsPath, repo = 'acme/alpha', localPath = '',
    autoMergeAllowSingleAccount = false, singleAccount = false,
    dispatchEnabled = true, pollIntervalSec = 10, controlAnyLabels = null,
    extraRepo = null, thinClient = false, withSlack = true,
  } = opts;
  const approvalMode = Object.prototype.hasOwnProperty.call(opts, 'approvalMode') ? opts.approvalMode : 'risk-only';
  const judgeAccountId = singleAccount ? 'ghacct:solo0001' : 'ghacct:judg0001';
  const judgeLogin = singleAccount ? 'solo-dev' : 'judge-bot';
  const workerAccountId = singleAccount ? 'ghacct:solo0001' : 'ghacct:work0001';
  const scopeKey = `github.com|${judgeAccountId}|${repo.toLowerCase()}`;
  if (withSlack) setChannelSecret('acct-e2e-slack', { botToken: FAKE_SLACK_TOKEN, appId: 'A_E2E' }, secretsPath);
  setChannelSecret(githubSecretKey(judgeAccountId), { token: FAKE_GH_TOKEN }, secretsPath);
  if (!singleAccount) setChannelSecret(githubSecretKey(workerAccountId), { token: FAKE_GH_TOKEN }, secretsPath);

  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = dispatchEnabled;
  cfg.notifyDesktop = false;
  cfg.pollIntervalSec = pollIntervalSec;
  cfg.githubAccounts = singleAccount
    ? [{ id: judgeAccountId, label: judgeLogin, login: judgeLogin, host: 'github.com', source: 'token', enabled: true }]
    : [
        { id: workerAccountId, label: 'worker-bot', login: 'worker-bot', host: 'github.com', source: 'token', enabled: true },
        { id: judgeAccountId, label: judgeLogin, login: judgeLogin, host: 'github.com', source: 'token', enabled: true },
      ];
  const makeRepoEntry = (slug, opts = {}) => {
    const sk = `github.com|${judgeAccountId}|${slug.toLowerCase()}`;
    return {
      id: `repo:${sk}`, scopeKey: sk, gitHost: 'github.com', accountId: judgeAccountId, repo: slug,
      alias: slug.split('/')[1], localPath: opts.localPath || '', enabled: true, factoryConfigPath: '',
      allowSelfWakeMarkers: true, githubAccountId: judgeAccountId,
      ...(opts.approvalMode === undefined ? {} : { approvalMode: opts.approvalMode }),
      ...(opts.autoMergeAllowSingleAccount === undefined ? {} : { autoMergeAllowSingleAccount: opts.autoMergeAllowSingleAccount }),
    };
  };
  cfg.repos = [makeRepoEntry(repo, { localPath, approvalMode, autoMergeAllowSingleAccount })];
  if (extraRepo) cfg.repos.push(makeRepoEntry(extraRepo.repo, extraRepo));
  if (withSlack) {
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-e2e-slack', provider: 'slack', label: 'E2E Slack', accountId: 'U_BOT', botId: 'B_BOT',
      appId: 'A_E2E', accountName: 'Control', tokenMask: 'xoxb-***e2e', scopes: ['channels:history', 'chat:write'],
    }).config;
  }
  const subPrefix = `sub:${repo.replace('/', '__')}`;
  cfg.subscriptions = [
    {
      id: `${subPrefix}:control`, scopeKey, gitHost: 'github.com', accountId: judgeAccountId, repo,
      name: 'Control', unit: 'Control', role: 'control', enabled: true, routeMode: 'per-role',
      hostId: 'antigravity', conversationId: 'conv-ctrl-resident', maxConcurrent: 1, githubAccountId: judgeAccountId,
      rules: {
        itemKinds: ['issue'], allLabels: [],
        anyLabels: controlAnyLabels ?? ['stage:merge-queue', 'stage:spec', 'stage:human-gate', 'stage:blocked'],
        excludeLabels: [],
      },
      ...(withSlack ? {
        humanChannel: {
          enabled: true, provider: 'slack', accountId: 'acct-e2e-slack', channelId: 'C_E2E_CTRL',
          channelName: 'ctrl-e2e', triggerMode: 'mention', notifyOnEscalation: true,
        },
      } : {}),
    },
    {
      id: `${subPrefix}:judge`, scopeKey, gitHost: 'github.com', accountId: judgeAccountId, repo,
      name: 'Judge', unit: 'Judge', role: 'judge', enabled: true, routeMode: 'per-role',
      hostId: 'antigravity', conversationId: 'conv-judge-resident', maxConcurrent: 1, githubAccountId: judgeAccountId,
      rules: { itemKinds: ['issue'], allLabels: ['stage:judge'], anyLabels: [], excludeLabels: [] },
    },
  ];
  if (thinClient) {
    cfg.controlServer = { ...cfg.controlServer, enabled: false };
    cfg.controlClient = { ...cfg.controlClient, discoveryMode: 'manual', manualUrl: TEST_URL, expectedPubKeyFp: TEST_FP };
  }
  const normalized = normalizeConfig(cfg);
  return { cfg: normalized, scopeKey, repoConfig: normalized.repos[0] };
}

function makeSlackFetchSpy({ onPostMessage = null } = {}) {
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
      if (typeof onPostMessage === 'function') {
        const override = await onPostMessage(seq, body);
        if (override) return override;
      }
      const ts = `1700000200.000${seq}00`;
      return new Response(JSON.stringify({ ok: true, channel: body.channel || 'C_E2E_CTRL', ts, message: { ts, thread_ts: body.thread_ts || '', text: body.text || '' } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, postCalls: () => calls.filter((c) => c.method === 'chat.postMessage'), fetchFn };
}

function makeFakeControlHost() {
  const calls = { start: 0, stop: 0, syncWithConfig: 0 };
  return {
    calls,
    setOnRebindSettled() {},
    setOnFenceChanged() {},
    publishEvent() {},
    async start() { calls.start += 1; return { started: false }; },
    async stop() { calls.stop += 1; },
    async syncWithConfig() { calls.syncWithConfig += 1; },
  };
}

function makeFakeSocketManager() {
  const calls = { reconcile: 0, stop: 0, forceReconnectAll: 0 };
  return {
    calls,
    reconcile() { calls.reconcile += 1; },
    stop() { calls.stop += 1; },
    forceReconnectAll() { calls.forceReconnectAll += 1; },
    needsCatchUp: () => false,
    getCatchUpEpoch: () => 0,
    isSubscriptionSocketActive: () => false,
    markCatchUpDone() {},
  };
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
    if (state.throwOnApiOrPr && (args[0] === 'api' || args[0] === 'pr')) {
      calls.push({ op: 'throw', args: [...args] });
      throw new Error(state.throwOnApiOrPr);
    }
    if (args[0] === 'api') {
      const includeHeaders = args.includes('-i') || args.includes('--include');
      const endpoint = args.find((a) => a.startsWith('/repos/') || a === '/user' || a === 'user') || '';
      const urlObj = new URL(endpoint.startsWith('/') ? endpoint : `/${endpoint}`, 'https://api.github.com');
      const { pathname } = urlObj;
      const page = Number(urlObj.searchParams.get('page') || '1');
      calls.push({ op: 'api', pathname, args: [...args] });
      if (pathname === '/user') return emitApi(200, { login: state.login || 'judge-bot' }, includeHeaders);
      const blockedMatch = pathname.match(/\/issues\/(\d+)\/dependencies\/blocked_by$/);
      if (blockedMatch) return emitApi(200, page === 1 ? (state.blockedBy?.[blockedMatch[1]] || []) : [], includeHeaders);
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
      if (typeof state.onPrView === 'function') await state.onPrView(num, args);
      const pr = state.prs.find((p) => p.number === num);
      if (!pr) throw new Error(`PR #${num} not found`);
      return { stdout: JSON.stringify(pick(pr, flagVal(args, '--json'))), stderr: '' };
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      const num = Number(args[2]);
      calls.push({ op: 'pr_merge', number: num, args: [...args] });
      if (typeof state.onPrMerge === 'function') await state.onPrMerge(num, args);
      const pr = state.prs.find((p) => p.number === num);
      if (pr) { pr.state = 'MERGED'; pr.mergeCommit = { oid: SQUASH_SHA }; }
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'issue' && args[1] === 'edit') {
      const num = Number(args[2]);
      const addLabels = flagVals(args, '--add-label');
      const removeLabels = flagVals(args, '--remove-label');
      calls.push({ op: 'issue_edit', number: num, addLabels, removeLabels, args: [...args] });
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

function readStateMap(db) {
  const raw = db.getKv(AUTO_MERGE_KV, {});
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function findMergedEntry(db, scopeKey, issueNumber) {
  return Object.values(readStateMap(db)).find(
    (v) => v && typeof v === 'object' && v.scopeKey === scopeKey && Number(v.issueNumber) === issueNumber
  ) || null;
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function startRunner(t, env, cfg, { execFn, fetchFn, adapter, controlHost, socketManager, onTick = null }) {
  writeJson(env.configPath, cfg);
  const runner = createSidecarRunner({
    loadConfigFn: () => cfg,
    getDbFn: () => env.db,
    closeDbFn: () => {},
    configPath: env.configPath,
    secretsPath: env.secretsPath,
    configWatchIntervalMs: 0,
    sleepWatchIntervalMs: 0,
    factoryRefreshIntervalMs: 0,
    userSyncIntervalMs: 0,
    nowFn: () => Date.now(),
    socketManager: socketManager || makeFakeSocketManager(),
    controlHost: controlHost || makeFakeControlHost(),
    hostAdapter: adapter,
    fetchFn,
    execFn,
    notifyFn: async () => {},
    unrefTimers: true,
    runTickFn: async (db, activeCfg, opts) => {
      if (onTick) onTick(activeCfg, opts);
      return runTickOnce(db, activeCfg, { ...opts, skipSync: true, skipProjectSync: true });
    },
  });
  t.after(() => runner.stop({ closeDb: false, writeStoppedHeartbeat: false }));
  runner.start();
  return runner;
}

test('structural gates: hotspot line budgets, ESCALATION_STAGES=3, CLI_COMMANDS=57, 3 prod deps, zero U+00B7', () => {
  const daemonLines = readLines('src/sidecar/daemon.mjs');
  const notifLines = readLines('src/shared/channels/engine/notifications.mjs');
  const orchLines = readLines('src/shared/orchestrator.mjs');
  assert.ok(daemonLines <= 1040, `src/sidecar/daemon.mjs (${daemonLines}) must stay <= 1040`);
  assert.ok(notifLines <= 1000, `src/shared/channels/engine/notifications.mjs (${notifLines}) must stay <= 1000`);
  assert.ok(orchLines <= 3634, `src/shared/orchestrator.mjs (${orchLines}) must stay <= 3634`);

  assert.deepEqual(Array.from(ESCALATION_STAGES).sort(), ['stage:blocked', 'stage:done', 'stage:human-gate']);
  assert.equal(CLI_COMMANDS.length, 57, `CLI_COMMANDS must stay 57 (got ${CLI_COMMANDS.length})`);

  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);

  for (const rel of [
    'src/shared/orchestrator.mjs',
    'src/shared/channels/engine/notifications.mjs',
    'src/sidecar/daemon.mjs',
    'test/auto-merge-queue-daemon-e2e.test.mjs',
  ]) {
    const text = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.equal(text.includes(MIDDLE_DOT), false, `${rel} must not contain U+00B7`);
  }
});

test('orchestrator: risk-only approvalMode suppresses Control stage:merge-queue transition and queued retry while preserving other stages, wake, mention, and non-control roles', async (t) => {
  const envOn = makeIsolatedEnv(t, 'gtd-amq-orch-on-');
  const { cfg, scopeKey, repoConfig } = buildConfig({ secretsPath: envOn.secretsPath, approvalMode: 'risk-only', withSlack: false });
  const ctrlSub = cfg.subscriptions.find((s) => s.role === 'control');
  ctrlSub.maxConcurrent = 10;
  ctrlSub.rules.wakeAgentIds = ['control'];
  ctrlSub.rules.watchMentions = ['judge-bot'];
  const judgeSub = cfg.subscriptions.find((s) => s.role === 'judge');
  judgeSub.rules = { itemKinds: ['issue'], allLabels: ['stage:merge-queue'], anyLabels: [], excludeLabels: [] };

  // #42 transition, #43 queued_busy retry, #44 spec, #45 human-gate, #46 blocked
  seedCachedIssue(envOn.db, scopeKey, 'acme/alpha', makeIssue({ number: 42, labels: ['stage:merge-queue', 'P2'] }));
  seedCachedIssue(envOn.db, scopeKey, 'acme/alpha', makeIssue({ number: 43, labels: ['stage:merge-queue', 'P2'] }));
  envOn.db.setLabelEpoch(ctrlSub.id, scopeKey, 43, 'stage_rule', { isActive: true, epoch: 1 }, NOW_BASE);
  const queuedEventKey = `rule:${ctrlSub.id}:${scopeKey}#43:e1`;
  envOn.db.claimDispatchEvent({
    eventKey: queuedEventKey, subscriptionId: ctrlSub.id, scopeKey, repo: 'acme/alpha',
    number: 43, unit: 'Control', slot: 'default', routeMode: 'per-role', ruleReason: 'stage_enter', nowMs: NOW_BASE,
  });
  envOn.db.updateDispatchStatus(queuedEventKey, 'queued_busy', { detail: 'busy' }, NOW_BASE);
  seedCachedIssue(envOn.db, scopeKey, 'acme/alpha', makeIssue({ number: 44, labels: ['stage:spec', 'P2'] }));
  seedCachedIssue(envOn.db, scopeKey, 'acme/alpha', makeIssue({ number: 45, labels: ['stage:human-gate', 'P2'] }));
  seedCachedIssue(envOn.db, scopeKey, 'acme/alpha', makeIssue({ number: 46, labels: ['stage:blocked', 'P2'] }));
  // #47 explicit wake marker on already-entered stage:merge-queue issue, #48 @mention on already-entered stage:merge-queue issue
  seedCachedIssue(envOn.db, scopeKey, 'acme/alpha', makeIssue({ number: 47, labels: ['stage:merge-queue', 'P2'] }));
  envOn.db.setLabelEpoch(ctrlSub.id, scopeKey, 47, 'stage_rule', { isActive: true, epoch: 1 }, NOW_BASE);
  envOn.db.upsertRepoEvents(scopeKey, 47, [{
    event_uid: 'c-wake-47', event_type: 'comment', author_login: 'judge-bot', is_bot: false,
    body: '<!-- wake:control:w47 -->\nPlease check merge queue status.',
    created_at_iso: new Date(NOW_BASE + 1000).toISOString(), created_at_ms: NOW_BASE + 1000,
  }]);
  seedCachedIssue(envOn.db, scopeKey, 'acme/alpha', makeIssue({ number: 48, labels: ['stage:merge-queue', 'P2'] }));
  envOn.db.setLabelEpoch(ctrlSub.id, scopeKey, 48, 'stage_rule', { isActive: true, epoch: 1 }, NOW_BASE);
  envOn.db.upsertRepoEvents(scopeKey, 48, [{
    event_uid: 'c-mention-48', event_type: 'comment', author_login: 'alice', is_bot: false,
    body: '@judge-bot please take a look',
    created_at_iso: new Date(NOW_BASE + 1000).toISOString(), created_at_ms: NOW_BASE + 1000,
  }]);
  const spyOn = makeSpyAdapter();
  const ghOn = makeFakeExec({ issues: {}, prs: [] });
  const resOn = await evaluateAndDispatchRepo(envOn.db, cfg, repoConfig, {
    authLogin: 'judge-bot', nowMs: NOW_BASE + 2000, execFn: ghOn.execFn, hostAdapter: spyOn.adapter,
    secretsPath: envOn.secretsPath, notifyFn: async () => {},
  });

  const ctrlDispatchedNums = resOn.dispatched.filter((d) => d.subscriptionId === ctrlSub.id && d.dispatched !== false).map((d) => d.number);
  assert.equal(ctrlDispatchedNums.includes(42), false, 'Control stage:merge-queue transition must be suppressed when approvalMode=risk-only');
  assert.equal(ctrlDispatchedNums.includes(43), false, 'Control stage:merge-queue queued retry must be suppressed when approvalMode=risk-only');
  assert.equal(ctrlDispatchedNums.includes(44), true, 'Control stage:spec must still dispatch when approvalMode=risk-only');
  assert.equal(ctrlDispatchedNums.includes(45), true, 'Control stage:human-gate must still dispatch when approvalMode=risk-only');
  assert.equal(ctrlDispatchedNums.includes(46), true, 'Control stage:blocked must still dispatch when approvalMode=risk-only');
  assert.equal(ctrlDispatchedNums.includes(47), true, 'Control wake: trigger on stage:merge-queue must still dispatch');
  assert.equal(ctrlDispatchedNums.includes(48), true, 'Control mention: trigger on stage:merge-queue must still dispatch');
  const judgeDispatchedNums = resOn.dispatched.filter((d) => d.subscriptionId === judgeSub.id && d.dispatched !== false).map((d) => d.number);
  assert.equal(judgeDispatchedNums.includes(42), true, 'Non-control role matching stage:merge-queue must not be suppressed');

  // approvalMode: strict and balanced keep Control behavior 100% unchanged
  for (const [tag, modeVal] of [['strict', 'strict'], ['balanced', 'balanced']]) {
    const envOff = makeIsolatedEnv(t, `gtd-amq-orch-${tag}-`);
    const setupOff = buildConfig({ secretsPath: envOff.secretsPath, approvalMode: modeVal, withSlack: false });
    const cSub = setupOff.cfg.subscriptions.find((s) => s.role === 'control');
    cSub.maxConcurrent = 5;
    seedCachedIssue(envOff.db, setupOff.scopeKey, 'acme/alpha', makeIssue({ number: 50, labels: ['stage:merge-queue', 'P2'] }));
    seedCachedIssue(envOff.db, setupOff.scopeKey, 'acme/alpha', makeIssue({ number: 51, labels: ['stage:merge-queue', 'P2'] }));
    envOff.db.setLabelEpoch(cSub.id, setupOff.scopeKey, 51, 'stage_rule', { isActive: true, epoch: 1 }, NOW_BASE);
    const qKey = `rule:${cSub.id}:${setupOff.scopeKey}#51:e1`;
    envOff.db.claimDispatchEvent({
      eventKey: qKey, subscriptionId: cSub.id, scopeKey: setupOff.scopeKey, repo: 'acme/alpha',
      number: 51, unit: 'Control', slot: 'default', routeMode: 'per-role', ruleReason: 'stage_enter', nowMs: NOW_BASE,
    });
    envOff.db.updateDispatchStatus(qKey, 'queued_busy', { detail: 'busy' }, NOW_BASE);
    const spyOff = makeSpyAdapter();
    const resOff = await evaluateAndDispatchRepo(envOff.db, setupOff.cfg, setupOff.repoConfig, {
      authLogin: 'judge-bot', nowMs: NOW_BASE + 2000, execFn: makeFakeExec({ issues: {}, prs: [] }).execFn,
      hostAdapter: spyOff.adapter, secretsPath: envOff.secretsPath, notifyFn: async () => {},
    });
    const nums = resOff.dispatched.filter((d) => d.subscriptionId === cSub.id && d.dispatched !== false).map((d) => d.number);
    assert.equal(nums.includes(50), true, `approvalMode=${tag}: transition #50 must dispatch to Control`);
    assert.equal(nums.includes(51), true, `approvalMode=${tag}: queued retry #51 must dispatch to Control`);
  }
});

test('notifications: skips escalation:stage:done only when auto_merge_queue_state is merged with notifiedAt > 0 and survives sync gaps', async (t) => {
  const env = makeIsolatedEnv(t, 'gtd-amq-notif-');
  const { cfg, scopeKey, repoConfig } = buildConfig({ secretsPath: env.secretsPath, approvalMode: 'risk-only' });
  const otherScopeKey = 'github.com|ghacct:other001|acme/alpha';
  env.db.setKv(AUTO_MERGE_KV, {
    [`${scopeKey}|#42|${SHA_1}`]: { scopeKey, issueNumber: 42, prNumber: 101, headRefOid: SHA_1, status: 'merged', mergedSha: SQUASH_SHA, notifiedAt: NOW_BASE, updatedAt: NOW_BASE },
    [`${scopeKey}|#43|${SHA_1}`]: { scopeKey, issueNumber: 43, prNumber: 102, headRefOid: SHA_1, status: 'merged', mergedSha: SQUASH_SHA, notifiedAt: 0, updatedAt: NOW_BASE },
    [`${scopeKey}|#44|${SHA_1}`]: { scopeKey, issueNumber: 44, prNumber: 103, headRefOid: SHA_1, status: 'blocked', code: 'HIGH_RISK_FILES_DETECTED', notifiedAt: NOW_BASE, updatedAt: NOW_BASE },
    [`${otherScopeKey}|#45|${SHA_1}`]: { scopeKey: otherScopeKey, issueNumber: 45, prNumber: 104, headRefOid: SHA_1, status: 'merged', mergedSha: SQUASH_SHA, notifiedAt: NOW_BASE, updatedAt: NOW_BASE },
  }, NOW_BASE);

  const slack = makeSlackFetchSpy();
  const item42Closed = seedCachedIssue(env.db, scopeKey, 'acme/alpha', makeIssue({ number: 42, state: 'closed', labels: ['stage:done'] }));
  await pushControlEscalationsForRepo(env.db, cfg, repoConfig, { allRepoItems: [item42Closed], nowMs: NOW_BASE, fetchFn: slack.fetchFn, secretsPath: env.secretsPath });
  assert.equal(slack.postCalls().length, 0, 'merged+notifiedAt>0 closed stage:done must be skipped');

  const item42Open = seedCachedIssue(env.db, scopeKey, 'acme/alpha', makeIssue({ number: 42, state: 'open', labels: ['stage:done'] }));
  await pushControlEscalationsForRepo(env.db, cfg, repoConfig, { allRepoItems: [item42Open], nowMs: NOW_BASE + 1000, fetchFn: slack.fetchFn, secretsPath: env.secretsPath });
  assert.equal(slack.postCalls().length, 0, 'merged+notifiedAt>0 open stage:done must be skipped');

  // Simulate sync gap removing stage:done (clears label epoch is_active) then returning
  const item42Gap = seedCachedIssue(env.db, scopeKey, 'acme/alpha', makeIssue({ number: 42, state: 'open', labels: ['stage:work'] }));
  await pushControlEscalationsForRepo(env.db, cfg, repoConfig, { allRepoItems: [item42Gap], nowMs: NOW_BASE + 2000, fetchFn: slack.fetchFn, secretsPath: env.secretsPath });
  const item42Back = seedCachedIssue(env.db, scopeKey, 'acme/alpha', makeIssue({ number: 42, state: 'closed', labels: ['stage:done'] }));
  await pushControlEscalationsForRepo(env.db, cfg, repoConfig, { allRepoItems: [item42Back], nowMs: NOW_BASE + 3000, fetchFn: slack.fetchFn, secretsPath: env.secretsPath });
  assert.equal(slack.postCalls().length, 0, 'sync gap must not cause double push for already auto-merged+notified issue');

  // Contrast cases: notifiedAt=0, status=blocked, different scopeKey, and non-done stages still notify
  const item43 = seedCachedIssue(env.db, scopeKey, 'acme/alpha', makeIssue({ number: 43, state: 'closed', labels: ['stage:done'] }));
  const item44 = seedCachedIssue(env.db, scopeKey, 'acme/alpha', makeIssue({ number: 44, state: 'closed', labels: ['stage:done'] }));
  const item45 = seedCachedIssue(env.db, scopeKey, 'acme/alpha', makeIssue({ number: 45, state: 'closed', labels: ['stage:done'] }));
  const item42HumanGate = { ...item42Back, state: 'open', stage: 'stage:human-gate', labels: ['stage:human-gate'] };
  await pushControlEscalationsForRepo(env.db, cfg, repoConfig, {
    allRepoItems: [item43, item44, item45, item42HumanGate], nowMs: NOW_BASE + 4000, fetchFn: slack.fetchFn, secretsPath: env.secretsPath,
  });
  assert.equal(slack.postCalls().length, 4, 'unnotified/blocked/other-scope stage:done and stage:human-gate must still push');
});

test('daemon E2E (positive): plugin repo auto-merges low-risk PR, suppresses Control, posts 1 receipt, skips escalation:stage:done, and never builds/installs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW_BASE });
  t.after(() => t.mock.timers.reset());
  const env = makeIsolatedEnv(t, 'gtd-amq-pos-');
  const pluginDir = makeLocalRepoDir(t, 'github-task-dispatch');
  const { cfg, scopeKey } = buildConfig({ secretsPath: env.secretsPath, repo: 'acme/custom-plugin-fork', localPath: pluginDir, approvalMode: 'risk-only' });
  const issue = makeIssue({ number: 42, repo: 'acme/custom-plugin-fork' });
  seedCachedIssue(env.db, scopeKey, 'acme/custom-plugin-fork', issue);
  const specIssue = makeIssue({ number: 55, repo: 'acme/custom-plugin-fork', labels: ['stage:spec', 'P2'] });
  seedCachedIssue(env.db, scopeKey, 'acme/custom-plugin-fork', specIssue);

  const slack = makeSlackFetchSpy();
  const spy = makeSpyAdapter();
  const gh = makeFakeExec({ issues: { 42: issue }, prs: [makeOpenPr({ number: 101, issueNumber: 42 })] });
  const controlHost = makeFakeControlHost();
  startRunner(t, env, cfg, { execFn: gh.execFn, fetchFn: slack.fetchFn, adapter: spy.adapter, controlHost });

  const done = await waitFor(() => findMergedEntry(env.db, scopeKey, 42)?.notifiedAt > 0);
  assert.equal(done, true, 'Sidecar daemon must automatically merge #42 and persist notifiedAt > 0');
  assert.equal(gh.calls.filter((c) => c.op === 'pr_merge').length, 1, 'gh pr merge must run exactly once');
  assert.equal(gh.calls.some((c) => c.op === 'issue_edit' && c.addLabels.includes('stage:done')), true, 'must label stage:done');
  assert.equal(findMergedEntry(env.db, scopeKey, 42)?.mergedSha, SQUASH_SHA);
  assert.equal(slack.postCalls().length, 1, 'must post exactly 1 Slack receipt');
  assert.match(slack.postCalls()[0].body.text || '', new RegExp(SQUASH_SHA));
  assert.match(slack.postCalls()[0].body.text || '', /待本机同步安装/);

  // Regular Control stage:merge-queue dispatch for #42 suppressed, while #55 stage:spec still dispatched
  assert.equal(spy.sendCalls.some((c) => /#42|num: 42\b/.test(String(c.prompt || ''))), false, 'regular Control dispatch for #42 must be suppressed');
  assert.equal(spy.sendCalls.some((c) => /#55|num: 55\b/.test(String(c.prompt || ''))), true, 'same-sub stage:spec #55 must still dispatch to Control');

  // Simulate sync gap + closed stage:done returning on subsequent tick -> zero double push
  seedCachedIssue(env.db, scopeKey, 'acme/custom-plugin-fork', makeIssue({ number: 42, repo: 'acme/custom-plugin-fork', state: 'open', labels: ['stage:work'] }), NOW_BASE + 5000);
  t.mock.timers.tick(10_000);
  await flushAsync();
  seedCachedIssue(env.db, scopeKey, 'acme/custom-plugin-fork', makeIssue({ number: 42, repo: 'acme/custom-plugin-fork', state: 'closed', labels: ['stage:done'] }), NOW_BASE + 15_000);
  t.mock.timers.tick(10_000);
  await flushAsync();
  assert.equal(slack.postCalls().length, 1, 'escalation:stage:done after auto-merge must be skipped (no double push)');
});

test('daemon E2E (single-account & blocked): allowSingleAccount=true merges; high-risk & disallowed single-account wake Control once without stage:human-gate or 30s spam', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW_BASE });
  t.after(() => t.mock.timers.reset());

  // Allowed single-account merges via daemon
  const envOk = makeIsolatedEnv(t, 'gtd-amq-solo-ok-');
  const setupOk = buildConfig({ secretsPath: envOk.secretsPath, singleAccount: true, approvalMode: 'risk-only', autoMergeAllowSingleAccount: true });
  const issueOk = makeIssue({ number: 60 });
  seedCachedIssue(envOk.db, setupOk.scopeKey, 'acme/alpha', issueOk);
  const ghOk = makeFakeExec({ login: 'solo-dev', issues: { 60: issueOk }, prs: [makeOpenPr({ number: 201, issueNumber: 60, author: 'solo-dev' })] });
  const slackOk = makeSlackFetchSpy();
  const spyOk = makeSpyAdapter();
  startRunner(t, envOk, setupOk.cfg, { execFn: ghOk.execFn, fetchFn: slackOk.fetchFn, adapter: spyOk.adapter });
  assert.equal(await waitFor(() => findMergedEntry(envOk.db, setupOk.scopeKey, 60)?.status === 'merged'), true, 'allowSingleAccount=true must merge');
  assert.equal(ghOk.calls.filter((c) => c.op === 'pr_merge').length, 1);

  // Blocked cases: high-risk file and disallowed single-account
  for (const [name, opts, ghState] of [
    ['high-risk', { approvalMode: 'risk-only' }, { issues: { 61: makeIssue({ number: 61 }) }, prs: [makeOpenPr({ number: 202, issueNumber: 61, files: [{ filename: 'src/sidecar/daemon.mjs' }] })] }],
    ['single-blocked', { singleAccount: true, approvalMode: 'risk-only', autoMergeAllowSingleAccount: false }, { login: 'solo-dev', issues: { 61: makeIssue({ number: 61 }) }, prs: [makeOpenPr({ number: 203, issueNumber: 61, author: 'solo-dev' })] }],
  ]) {
    const envBlk = makeIsolatedEnv(t, `gtd-amq-${name}-`);
    const setupBlk = buildConfig({ secretsPath: envBlk.secretsPath, ...opts });
    seedCachedIssue(envBlk.db, setupBlk.scopeKey, 'acme/alpha', ghState.issues[61]);
    const ghBlk = makeFakeExec(ghState);
    const slackBlk = makeSlackFetchSpy();
    const spyBlk = makeSpyAdapter();
    startRunner(t, envBlk, setupBlk.cfg, { execFn: ghBlk.execFn, fetchFn: slackBlk.fetchFn, adapter: spyBlk.adapter });
    assert.equal(await waitFor(() => findMergedEntry(envBlk.db, setupBlk.scopeKey, 61)?.status === 'blocked'), true, `${name}: must record blocked`);
    await flushAsync();
    assert.equal(ghBlk.calls.some((c) => c.op === 'pr_merge'), false, `${name}: must not merge`);
    assert.equal(ghBlk.calls.some((c) => c.op === 'issue_edit' && c.addLabels.includes('stage:human-gate')), false, `${name}: must not add stage:human-gate`);
    assert.equal(slackBlk.postCalls().length, 1, `${name}: must post 1 Slack alert`);
    assert.equal(spyBlk.sendCalls.length, 1, `${name}: must wake Control once`);

    // 3 ticks (30s) later -> zero spam
    t.mock.timers.tick(30_000);
    await flushAsync();
    assert.equal(slackBlk.postCalls().length, 1, `${name}: must not spam Slack after 30s`);
    assert.equal(spyBlk.sendCalls.length, 1, `${name}: must not re-wake Control after 30s`);
  }
});

test('daemon E2E (guards): zero auto-merge triggers for strict, balanced, Thin Client, sidecarPaused, epochFence, configReadError, and stopping', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW_BASE });
  t.after(() => t.mock.timers.reset());

  const runGuardCase = async (name, { configOpts, setupFn, expectControlDispatch = false }) => {
    const env = makeIsolatedEnv(t, `gtd-amq-guard-${name}-`);
    const setup = buildConfig({ secretsPath: env.secretsPath, ...configOpts });
    const issue = makeIssue({ number: 70 });
    seedCachedIssue(env.db, setup.scopeKey, 'acme/alpha', issue);
    if (setupFn) setupFn(env, setup);
    const gh = makeFakeExec({ issues: { 70: issue }, prs: [makeOpenPr({ number: 301, issueNumber: 70 })] });
    const slack = makeSlackFetchSpy();
    const spy = makeSpyAdapter();
    const runner = startRunner(t, env, setup.cfg, { execFn: gh.execFn, fetchFn: slack.fetchFn, adapter: spy.adapter });
    if (name === 'stopping') {
      await runner.stop({ closeDb: false, writeStoppedHeartbeat: false });
    }
    await flushAsync(20);
    assert.equal(gh.calls.some((c) => c.op === 'pr_merge' || c.op === 'pr_view'), false, `${name}: must never run auto-merge`);
    assert.equal(Object.keys(readStateMap(env.db)).length, 0, `${name}: must not write auto_merge_queue_state`);
    if (expectControlDispatch) {
      assert.equal(spy.sendCalls.length, 1, `${name}: regular Control dispatch must still fire`);
    }
  };

  await runGuardCase('strict', { configOpts: { approvalMode: 'strict' }, expectControlDispatch: true });
  await runGuardCase('balanced', { configOpts: { approvalMode: 'balanced' }, expectControlDispatch: true });
  await runGuardCase('thin-client', { configOpts: { approvalMode: 'risk-only', thinClient: true } });
  await runGuardCase('paused', { configOpts: { approvalMode: 'risk-only' }, setupFn: (env) => setSidecarPaused(env.dir, true) });
  await runGuardCase('fenced', {
    configOpts: { approvalMode: 'risk-only' },
    setupFn: (env) => {
      env.db.initOrGetClusterState({ clusterId: 'cluster-amq-test', centerNodeId: 'node-amq-test' });
      env.db.recordClusterFence({ reason: 'HIGHER_EPOCH', maxKnownEpoch: 2, nowMs: NOW_BASE });
    },
  });
  await runGuardCase('stopping', { configOpts: { approvalMode: 'risk-only' } });

  // configReadError case: loadConfigFn throws when called during tick after start succeeds
  const envCfgErr = makeIsolatedEnv(t, 'gtd-amq-guard-cfgerr-');
  const setupErr = buildConfig({ secretsPath: envCfgErr.secretsPath, approvalMode: 'risk-only' });
  const issueErr = makeIssue({ number: 71 });
  seedCachedIssue(envCfgErr.db, setupErr.scopeKey, 'acme/alpha', issueErr);
  let loadCalls = 0;
  const ghErr = makeFakeExec({ issues: { 71: issueErr }, prs: [makeOpenPr({ number: 302, issueNumber: 71 })] });
  const runnerErr = createSidecarRunner({
    loadConfigFn: () => { loadCalls += 1; if (loadCalls >= 2) throw new Error('corrupt config'); return setupErr.cfg; },
    getDbFn: () => envCfgErr.db, closeDbFn: () => {}, configPath: envCfgErr.configPath, secretsPath: envCfgErr.secretsPath,
    configWatchIntervalMs: 0, sleepWatchIntervalMs: 0, factoryRefreshIntervalMs: 0, userSyncIntervalMs: 0,
    socketManager: makeFakeSocketManager(), controlHost: makeFakeControlHost(), hostAdapter: makeSpyAdapter().adapter,
    fetchFn: makeSlackFetchSpy().fetchFn, execFn: ghErr.execFn, notifyFn: async () => {}, unrefTimers: true,
    runTickFn: async (db, activeCfg, opts) => runTickOnce(db, activeCfg, { ...opts, skipSync: true, skipProjectSync: true }),
  });
  t.after(() => runnerErr.stop({ closeDb: false, writeStoppedHeartbeat: false }));
  runnerErr.start();
  await flushAsync(20);
  assert.equal(ghErr.calls.some((c) => c.op === 'pr_merge' || c.op === 'pr_view'), false, 'configReadError: must not run auto-merge');
});

test('daemon E2E (non-blocking, single-flight, stop drain & error isolation): slow merge never blocks ticks/reconcile/other repos, drains on stop, and isolates crashes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW_BASE });
  t.after(() => t.mock.timers.reset());

  const env = makeIsolatedEnv(t, 'gtd-amq-nb-');
  const { cfg, scopeKey } = buildConfig({
    secretsPath: env.secretsPath, repo: 'acme/alpha', approvalMode: 'risk-only',
    extraRepo: { repo: 'acme/beta', approvalMode: 'balanced' },
  });
  const issue = makeIssue({ number: 80 });
  seedCachedIssue(env.db, scopeKey, 'acme/alpha', issue);
  const mergeStarted = makeDeferred();
  const mergeGate = makeDeferred();
  const gh = makeFakeExec({
    issues: { 80: issue }, prs: [makeOpenPr({ number: 401, issueNumber: 80 })],
    onPrMerge: async () => { mergeStarted.resolve(true); await mergeGate.promise; },
  });
  const slack = makeSlackFetchSpy();
  const spy = makeSpyAdapter();
  const controlHost = makeFakeControlHost();
  const socketManager = makeFakeSocketManager();
  let tickCount = 0;
  const runner = startRunner(t, env, cfg, {
    execFn: gh.execFn, fetchFn: slack.fetchFn, adapter: spy.adapter, controlHost, socketManager,
    onTick: () => { tickCount += 1; },
  });

  assert.equal(await waitFor(() => gh.calls.some((c) => c.op === 'pr_merge')), true, 'slow merge must start asynchronously');
  await flushAsync();
  // Non-blocking: reconcileChannelServices and controlHost.syncWithConfig completed while mergeGate is still pending
  assert.ok(socketManager.calls.reconcile >= 1, 'reconcileChannelServices must complete without awaiting auto-merge');
  assert.ok(controlHost.calls.syncWithConfig >= 1, 'controlHost.syncWithConfig must complete without awaiting auto-merge');

  // Next 10s tick runs for Repo B / main loop while mergeGate is STILL pending, with single-flight on Repo A
  t.mock.timers.tick(10_000);
  await flushAsync(20);
  assert.ok(tickCount >= 2, `subsequent GitHub tick must not be blocked by in-flight auto-merge (ticks=${tickCount})`);
  assert.equal(gh.calls.filter((c) => c.op === 'pr_merge').length, 1, 'single-flight must prevent concurrent duplicate merges');

  // stop() waits for in-flight auto-merge drain
  let stopSettled = false;
  const stopPromise = runner.stop({ closeDb: false, writeStoppedHeartbeat: false }).then(() => { stopSettled = true; });
  await flushAsync(20);
  assert.equal(stopSettled, false, 'stop() must wait for in-flight auto-merge task to drain');
  mergeGate.resolve();
  await stopPromise;
  assert.equal(stopSettled, true);
  assert.equal(findMergedEntry(env.db, scopeKey, 80)?.status, 'merged');
  assert.equal(findMergedEntry(env.db, scopeKey, 80)?.mergedSha, SQUASH_SHA);

  // Error isolation: crashing auto-merge must not poison sidecar_heartbeat or stop subsequent ticks
  const envCrash = makeIsolatedEnv(t, 'gtd-amq-crash-');
  const setupCrash = buildConfig({ secretsPath: envCrash.secretsPath, approvalMode: 'risk-only' });
  seedCachedIssue(envCrash.db, setupCrash.scopeKey, 'acme/alpha', makeIssue({ number: 81 }));
  const ghCrash = makeFakeExec({ issues: {}, prs: [], throwOnApiOrPr: 'simulated gh crash' });
  let crashTicks = 0;
  startRunner(t, envCrash, setupCrash.cfg, {
    execFn: ghCrash.execFn, fetchFn: makeSlackFetchSpy().fetchFn, adapter: makeSpyAdapter().adapter,
    onTick: () => { crashTicks += 1; },
  });
  await flushAsync(20);
  assert.notEqual(envCrash.db.getKv('sidecar_heartbeat', null)?.status, 'error', 'auto-merge failure must not crash main heartbeat');
  t.mock.timers.tick(10_000);
  await flushAsync(20);
  assert.ok(crashTicks >= 2, 'subsequent ticks must continue after isolated auto-merge error');
});

test('daemon E2E (rework 1): mid-tick thin-client switch and mid-flight invalidation during gh pr view stop cleanly without merge, occupancy, or false alarms', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW_BASE });
  t.after(() => t.mock.timers.reset());

  // 1A: controlHost.syncWithConfig switches config source to Thin Client before auto-merge launches
  {
    const env = makeIsolatedEnv(t, 'gtd-amq-sync-tc-');
    const setup = buildConfig({ secretsPath: env.secretsPath, approvalMode: 'risk-only' });
    let activeCfg = setup.cfg;
    const thinSetup = buildConfig({ secretsPath: env.secretsPath, approvalMode: 'risk-only', thinClient: true });
    assert.equal(isThinClientConfig(thinSetup.cfg), true);
    const issue = makeIssue({ number: 90 });
    seedCachedIssue(env.db, setup.scopeKey, 'acme/alpha', issue);
    const gh = makeFakeExec({ issues: { 90: issue }, prs: [makeOpenPr({ number: 500, issueNumber: 90 })] });
    const slack = makeSlackFetchSpy();
    const spy = makeSpyAdapter();
    let thinTriggered = 0;
    const controlHost = makeFakeControlHost();
    controlHost.syncWithConfig = async () => {
      controlHost.calls.syncWithConfig += 1;
      activeCfg = thinSetup.cfg;
    };
    writeJson(env.configPath, setup.cfg);
    const runner = createSidecarRunner({
      loadConfigFn: () => activeCfg, getDbFn: () => env.db, closeDbFn: () => {},
      configPath: env.configPath, secretsPath: env.secretsPath,
      configWatchIntervalMs: 0, sleepWatchIntervalMs: 0, factoryRefreshIntervalMs: 0, userSyncIntervalMs: 0,
      socketManager: makeFakeSocketManager(), controlHost, hostAdapter: spy.adapter,
      fetchFn: slack.fetchFn, execFn: gh.execFn, notifyFn: async () => {}, unrefTimers: true,
      onThinClientMode: () => { thinTriggered += 1; },
      runTickFn: async (db, c, opts) => runTickOnce(db, c, { ...opts, skipSync: true, skipProjectSync: true }),
    });
    t.after(() => runner.stop({ closeDb: false, writeStoppedHeartbeat: false }));
    runner.start();
    await flushAsync(25);
    assert.equal(thinTriggered, 1, 'syncWithConfig switching to thin client must trigger thin-client abort');
    assert.equal(gh.calls.some((c) => c.op === 'pr_merge' || c.op === 'pr_view'), false, 'must not trigger auto-merge after syncWithConfig switches to thin client');
    assert.equal(Object.keys(readStateMap(env.db)).length, 0);
  }

  // 1B: Pause right before gh pr view returns, trigger all 5 invalidation cases, then release read
  for (const mode of ['paused', 'fenced', 'stop', 'autoMergeOff', 'thinClient']) {
    const env = makeIsolatedEnv(t, `gtd-amq-mid-${mode}-`);
    const setup = buildConfig({ secretsPath: env.secretsPath, approvalMode: 'risk-only' });
    let activeCfg = setup.cfg;
    const issue = makeIssue({ number: 91 });
    seedCachedIssue(env.db, setup.scopeKey, 'acme/alpha', issue);
    const viewRelease = makeDeferred();
    let seenFirstView = false;
    const gh = makeFakeExec({
      issues: { 91: issue },
      prs: [makeOpenPr({ number: 501, issueNumber: 91 })],
      onPrView: async () => {
        if (!seenFirstView) {
          seenFirstView = true;
          await viewRelease.promise;
        }
      },
    });
    const slack = makeSlackFetchSpy();
    const spy = makeSpyAdapter();
    writeJson(env.configPath, setup.cfg);
    const runner = createSidecarRunner({
      loadConfigFn: () => activeCfg, getDbFn: () => env.db, closeDbFn: () => {},
      configPath: env.configPath, secretsPath: env.secretsPath,
      configWatchIntervalMs: 0, sleepWatchIntervalMs: 0, factoryRefreshIntervalMs: 0, userSyncIntervalMs: 0,
      socketManager: makeFakeSocketManager(), controlHost: makeFakeControlHost(), hostAdapter: spy.adapter,
      fetchFn: slack.fetchFn, execFn: gh.execFn, notifyFn: async () => {}, unrefTimers: true,
      runTickFn: async (db, c, opts) => runTickOnce(db, c, { ...opts, skipSync: true, skipProjectSync: true }),
    });
    t.after(() => runner.stop({ closeDb: false, writeStoppedHeartbeat: false }));
    runner.start();
    assert.equal(await waitFor(() => seenFirstView), true, `${mode}: auto-merge must enter gh pr view before invalidation`);

    let stopPromise = null;
    if (mode === 'paused') {
      setSidecarPaused(env.dir, true);
    } else if (mode === 'fenced') {
      env.db.initOrGetClusterState({ clusterId: 'cluster-mid', centerNodeId: 'node-mid' });
      env.db.recordClusterFence({ reason: 'HIGHER_EPOCH', maxKnownEpoch: 2, nowMs: NOW_BASE });
    } else if (mode === 'stop') {
      stopPromise = runner.stop({ closeDb: false, writeStoppedHeartbeat: false });
    } else if (mode === 'autoMergeOff') {
      activeCfg = buildConfig({ secretsPath: env.secretsPath, approvalMode: 'balanced' }).cfg;
    } else if (mode === 'thinClient') {
      activeCfg = buildConfig({ secretsPath: env.secretsPath, approvalMode: 'risk-only', thinClient: true }).cfg;
      assert.equal(isThinClientConfig(activeCfg), true);
    }

    viewRelease.resolve(true);
    if (stopPromise) await stopPromise;
    await flushAsync(25);

    assert.equal(gh.calls.some((c) => c.op === 'pr_merge'), false, `${mode}: must not merge after eligibility lost during pr_view`);
    assert.equal(gh.calls.some((c) => c.op === 'issue_edit'), false, `${mode}: must not edit issue after eligibility lost during pr_view`);
    assert.equal(Object.keys(readStateMap(env.db)).length, 0, `${mode}: must not occupy auto_merge_queue_state`);
    assert.equal(slack.postCalls().length, 0, `${mode}: must not send false Slack alert`);
    assert.equal(spy.sendCalls.length, 0, `${mode}: must not wake Control`);
  }
});

test('daemon E2E (rework 2): delayed or internal_error Slack receipt suppresses escalation:stage:done and delivers exactly 1 unified receipt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW_BASE });
  t.after(() => t.mock.timers.reset());

  // 2A: First Slack receipt delayed past next tick + cache refreshed to closed + stage:done
  {
    const env = makeIsolatedEnv(t, 'gtd-amq-delay-rcpt-');
    const pluginDir = makeLocalRepoDir(t, 'github-task-dispatch');
    const { cfg, scopeKey } = buildConfig({ secretsPath: env.secretsPath, repo: 'acme/plugin-delay', localPath: pluginDir, approvalMode: 'risk-only' });
    const issue = makeIssue({ number: 92, repo: 'acme/plugin-delay' });
    seedCachedIssue(env.db, scopeKey, 'acme/plugin-delay', issue);
    const gh = makeFakeExec({ issues: { 92: issue }, prs: [makeOpenPr({ number: 510, issueNumber: 92 })] });
    let slackStarted = false;
    const slackRelease = makeDeferred();
    const slack = makeSlackFetchSpy({
      onPostMessage: async (seq) => {
        if (seq === 1) {
          slackStarted = true;
          await slackRelease.promise;
        }
        return null;
      },
    });
    startRunner(t, env, cfg, { execFn: gh.execFn, fetchFn: slack.fetchFn, adapter: makeSpyAdapter().adapter });
    assert.equal(await waitFor(() => slackStarted), true, 'auto-merge must enter delayed Slack receipt before cache refresh');

    // Refresh cache to closed + stage:done while first Slack receipt is still in-flight
    seedCachedIssue(env.db, scopeKey, 'acme/plugin-delay', makeIssue({ number: 92, repo: 'acme/plugin-delay', state: 'closed', labels: ['stage:done'] }), NOW_BASE + 5000);
    t.mock.timers.tick(10_000);
    await flushAsync(20);
    assert.equal(slack.postCalls().length, 1, 'escalation:stage:done must be skipped while unified receipt is claimed in-flight');

    slackRelease.resolve(true);
    assert.equal(await waitFor(() => findMergedEntry(env.db, scopeKey, 92)?.receiptSentAt > 0), true);
    t.mock.timers.tick(10_000);
    await flushAsync(20);
    assert.equal(gh.calls.filter((c) => c.op === 'pr_merge').length, 1);
    assert.equal(slack.postCalls().length, 1, 'delayed receipt must deliver exactly 1 message total');
    assert.match(slack.postCalls()[0].body.text || '', new RegExp(SQUASH_SHA));
    assert.match(slack.postCalls()[0].body.text || '', /待本机同步安装/);
    assert.doesNotMatch(slack.postCalls()[0].body.text || '', /任务已完成/);
  }

  // 2B: First Slack receipt returns internal_error, then cache refreshes to closed + stage:done, retry succeeds once
  {
    const env = makeIsolatedEnv(t, 'gtd-amq-retry-rcpt-');
    const pluginDir = makeLocalRepoDir(t, 'github-task-dispatch');
    const { cfg, scopeKey } = buildConfig({ secretsPath: env.secretsPath, repo: 'acme/plugin-retry', localPath: pluginDir, approvalMode: 'risk-only' });
    const issue = makeIssue({ number: 93, repo: 'acme/plugin-retry' });
    seedCachedIssue(env.db, scopeKey, 'acme/plugin-retry', issue);
    const gh = makeFakeExec({ issues: { 93: issue }, prs: [makeOpenPr({ number: 511, issueNumber: 93 })] });
    const deliveredTexts = [];
    const slack = makeSlackFetchSpy({
      onPostMessage: async (seq, body) => {
        if (seq === 1) {
          return new Response(JSON.stringify({ ok: false, error: 'internal_error' }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
        deliveredTexts.push(String(body.text || ''));
        return null;
      },
    });
    startRunner(t, env, cfg, { execFn: gh.execFn, fetchFn: slack.fetchFn, adapter: makeSpyAdapter().adapter });
    assert.equal(await waitFor(() => Boolean(findMergedEntry(env.db, scopeKey, 93)?.receiptError)), true);

    seedCachedIssue(env.db, scopeKey, 'acme/plugin-retry', makeIssue({ number: 93, repo: 'acme/plugin-retry', state: 'closed', labels: ['stage:done'] }), NOW_BASE + 5000);
    t.mock.timers.tick(10_000);
    assert.equal(await waitFor(() => findMergedEntry(env.db, scopeKey, 93)?.receiptSentAt > 0), true);
    t.mock.timers.tick(10_000);
    await flushAsync(20);

    assert.equal(gh.calls.filter((c) => c.op === 'pr_merge').length, 1);
    assert.equal(deliveredTexts.length, 1, 'failed first receipt + retry must deliver exactly 1 successful Slack message');
    assert.match(deliveredTexts[0], new RegExp(SQUASH_SHA));
    assert.match(deliveredTexts[0], /待本机同步安装/);
    assert.doesNotMatch(deliveredTexts[0], /任务已完成/);
  }
});

test('rework 3 & 4: 300+ newer closed issues never starve open stage:merge-queue candidate, off-queue retry stays intact, and per-repo query errors isolate cleanly', async (t) => {
  // 3: 300 newer closed P2 issues + 1 open P2 stage:merge-queue issue
  const env3 = makeIsolatedEnv(t, 'gtd-amq-300-');
  const setup3 = buildConfig({ secretsPath: env3.secretsPath, approvalMode: 'risk-only' });
  for (let i = 1; i <= 300; i += 1) {
    seedCachedIssue(
      env3.db, setup3.scopeKey, 'acme/alpha',
      makeIssue({ number: 1000 + i, state: 'closed', labels: ['stage:done', 'P2'] }),
      NOW_BASE + 100_000 + i
    );
  }
  const targetIssue = makeIssue({ number: 42, labels: ['stage:merge-queue', 'P2'] });
  seedCachedIssue(env3.db, setup3.scopeKey, 'acme/alpha', targetIssue, NOW_BASE);
  const gh3 = makeFakeExec({ issues: { 42: targetIssue }, prs: [makeOpenPr({ number: 601, issueNumber: 42 })] });
  const slack3 = makeSlackFetchSpy({
    onPostMessage: async (seq) => (seq === 1 ? new Response(JSON.stringify({ ok: false, error: 'internal_error' }), { status: 200 }) : null),
  });
  const res3a = await runAutoMergeQueueTick(env3.db, setup3.cfg, {
    nowMs: NOW_BASE + 200_000, execFn: gh3.execFn, fetchFn: slack3.fetchFn, secretsPath: env3.secretsPath,
  });
  assert.equal(res3a[0].processed, 1, 'open merge-queue candidate must not be starved by 300 newer closed issues');
  assert.equal(res3a[0].merged, 1);

  // Off-queue retry when issue has moved to closed + stage:done (excluded from filtered open+stage:merge-queue query)
  seedCachedIssue(env3.db, setup3.scopeKey, 'acme/alpha', makeIssue({ number: 42, state: 'closed', labels: ['stage:done', 'P2'] }), NOW_BASE + 210_000);
  const res3b = await runAutoMergeQueueTick(env3.db, setup3.cfg, {
    nowMs: NOW_BASE + 220_000, execFn: gh3.execFn, fetchFn: slack3.fetchFn, secretsPath: env3.secretsPath,
  });
  assert.equal(res3b[0].processed, 1, 'off-queue receipt retry must still run via getRepoItem fallback');
  assert.equal(findMergedEntry(env3.db, setup3.scopeKey, 42)?.receiptSentAt > 0, true);
  assert.equal(slack3.postCalls().length, 2);

  // 4: Two enabled repos; repo 1 listRepoItems throws -> repo 1 error recorded, repo 2 still merges; shouldAbortFn still stops globally
  const env4 = makeIsolatedEnv(t, 'gtd-amq-repo-iso-');
  const setup4 = buildConfig({
    secretsPath: env4.secretsPath, repo: 'acme/alpha', approvalMode: 'risk-only',
    extraRepo: { repo: 'acme/beta', approvalMode: 'risk-only' },
  });
  const betaScopeKey = setup4.cfg.repos[1].scopeKey;
  setup4.cfg.subscriptions.push({
    ...setup4.cfg.subscriptions.find((s) => s.role === 'judge'),
    id: 'sub:acme__beta:judge', scopeKey: betaScopeKey, repo: 'acme/beta',
  });
  const betaIssue = makeIssue({ number: 88, repo: 'acme/beta' });
  seedCachedIssue(env4.db, betaScopeKey, 'acme/beta', betaIssue);
  const gh4 = makeFakeExec({ issues: { 88: betaIssue }, prs: [makeOpenPr({ number: 602, issueNumber: 88 })] });
  const slack4 = makeSlackFetchSpy();
  const origList = env4.db.listRepoItems.bind(env4.db);
  let listCalls = 0;
  env4.db.listRepoItems = (opts) => {
    listCalls += 1;
    if (opts?.scopeKey === setup4.scopeKey) throw new Error('simulated repo1 db failure');
    return origList(opts);
  };
  const res4 = await runAutoMergeQueueTick(env4.db, setup4.cfg, {
    nowMs: NOW_BASE, execFn: gh4.execFn, fetchFn: slack4.fetchFn, secretsPath: env4.secretsPath,
  });
  assert.equal(listCalls, 2, 'must continue to repo 2 after repo 1 listRepoItems throws');
  assert.equal(res4.length, 2);
  assert.match(String(res4[0].error || ''), /simulated repo1 db failure/);
  assert.equal(res4[1].merged, 1, 'repo 2 must still merge despite repo 1 query error');

  const abortedRes = await runAutoMergeQueueTick(env4.db, setup4.cfg, {
    nowMs: NOW_BASE + 1000, execFn: gh4.execFn, fetchFn: slack4.fetchFn, secretsPath: env4.secretsPath,
    shouldAbortFn: () => true,
  });
  assert.deepEqual(abortedRes, [], 'global shouldAbortFn must stop before processing any repo');
});
