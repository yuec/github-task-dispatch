import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runMergeQueueCliCommand } from '../src/cli/merge-queue.mjs';
import { setChannelSecret } from '../src/shared/channels/index.mjs';
import { createDefaultConfig, normalizeConfig, normalizeRepoConfig, upsertRepo } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { githubSecretKey } from '../src/shared/github-accounts.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { countFileLines, runStaticHygiene } from '../scripts/static-hygiene.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';
import { makeSpyAdapter } from './helpers/ephemeral-specialist-fixtures.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const SHA_1 = '1111111111111111111111111111111111111111';
const SQUASH_SHA = 'cccccccccccccccccccccccccccccccccccccccc';
const FAKE_GH_TOKEN = 'fake-gh-approval-mode-test-token';
const FAKE_SLACK_TOKEN = 'xoxb-mock-am-token';
const MIDDLE_DOT = '\u00b7';
const NOW_BASE = 1_800_200_000_000;

const loadApprovalMode = () => import('../src/shared/approval-mode.mjs');
const loadGates = () => import('../src/shared/merge-queue-gates.mjs');
const loadAutoMerge = () => import('../src/shared/auto-merge-queue.mjs');

const HARD_FLOOR_EXACT_PATHS = [
  'package.json', 'package-lock.json', 'src/shared/db/schema.mjs', 'src/shared/db/migrations.mjs',
  'src/shared/channels/secret-store.mjs', 'src/shared/channels/outgoing-files.mjs',
  'src/shared/channels/control-contract.mjs', 'src/shared/channels/engine/human-gate-suppression.mjs',
  'src/shared/github-accounts.mjs', 'src/shared/scope-key.mjs',
  'plugin.json', 'mcp_config.json', 'hooks.json', 'rules/agents.md',
  'scripts/install-local.mjs', 'scripts/install-preflight.mjs', 'scripts/codex-plugin.mjs',
  'scripts/static-hygiene.mjs', 'scripts/file-size-baseline.json', 'bin/dispatch.mjs',
  'src/shared/factory-scaffold.mjs', 'src/shared/merge-queue-gates.mjs', 'src/cli/merge-queue.mjs', 'src/cli/merge-queue-worktree.mjs',
  'src/shared/auto-merge-queue.mjs', 'src/shared/config.mjs', 'src/sidecar/daemon.mjs',
  // Explicitly added hard floor paths in #449 r3
  'src/shared/approval-mode.mjs', 'src/server/actions/repo.mjs', 'src/shared/operations/repos.mjs',
  'src/server/mcp-server.mjs', 'src/shared/cluster/pairing.mjs', 'src/shared/cluster/identity.mjs',
  'src/shared/cluster/epoch-guard.mjs', 'src/shared/cluster/peer-revoke.mjs',
  'src/shared/cluster/scope-mapping.mjs', 'src/shared/cluster/envelope.mjs', 'src/shared/cluster/target-binding.mjs',
  'src/control/server.mjs', 'src/control/tls-pin.mjs', 'src/control/scopes-check.mjs',
  'src/control/state-projection.mjs', 'src/control/peer-routes.mjs', 'src/control/repo-routes.mjs',
];

const NON_FLOOR_CONTROLLED_PATHS = [
  'src/shared/hosts/index.mjs', 'src/shared/cluster/lan-discovery.mjs',
  'src/control/daemon.mjs', 'src/server/client-state.mjs', 'adapters/codex/adapter.json',
];

function makeTempEnv(t, prefix = 'gtd-amode-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  t.after(() => { db.close(); closeSharedDb(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, dbPath, secretsPath, db };
}

function makeJudgeReview({
  id = 10, issue = 42, commit = SHA_1, author = 'judge-bot', verdict = 'pass',
  specRev = 'r1', bodyExtra = '', submittedAt = '2027-01-01T01:00:00Z', state = 'COMMENTED',
} = {}) {
  const payload = { verdict, issue, commit, specRev };
  return {
    id, state, submittedAt, submitted_at: submittedAt, commit: { oid: commit }, commit_id: commit,
    author: { login: author }, user: { login: author },
    body: `<!-- factory:judge ${JSON.stringify(payload)} -->\nLooks good.${bodyExtra ? `\n${bodyExtra}` : ''}`,
  };
}

function makeOpenIssue({ number = 42, repo = 'acme/alpha', body = 'Spec-Rev: r1', labels = ['stage:merge-queue', 'P2'] } = {}) {
  return {
    number, title: `Task #${number}`, body, state: 'open',
    labels: labels.map((l) => (typeof l === 'string' ? { name: l } : l)),
    author: { login: 'worker-bot' }, user: { login: 'worker-bot' },
    url: `https://github.com/${repo}/issues/${number}`,
  };
}

function makeOpenPr({
  number = 101, issueNumber = 42, headRefOid = SHA_1, author = 'worker-bot',
  body = '', files = [{ filename: 'docs/guide.md' }], reviews = null,
} = {}) {
  return {
    number, title: `feat: task #${issueNumber}`, body: body || `Spec-Rev: r1\n\nCloses #${issueNumber}`,
    state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    headRefOid, headRefName: `work/issue-${issueNumber}`, baseRefName: 'main',
    author: { login: author }, files, mergeCommit: null,
    statusCheckRollup: [{
      __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS',
      startedAt: '2027-01-01T00:50:00Z', completedAt: '2027-01-01T00:55:00Z',
    }],
    reviews: reviews ?? [makeJudgeReview({ issue: issueNumber, commit: headRefOid })],
  };
}

function seedCachedIssue(db, scopeKey, repo, issue, updatedAtMs = NOW_BASE) {
  const labels = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
  db.upsertRepoItem({
    scopeKey, repo, number: issue.number, kind: 'issue', title: issue.title || `Task #${issue.number}`,
    body: issue.body || 'Spec-Rev: r1', state: String(issue.state || 'open').toLowerCase(),
    labels, stage: labels.find((l) => l.startsWith('stage:')) || '', priority: 'P2', priority_rank: 2,
    track: 'track:full', html_url: issue.url || `https://github.com/${repo}/issues/${issue.number}`,
    updated_at_iso: new Date(updatedAtMs).toISOString(), updated_at_ms: updatedAtMs,
  }, updatedAtMs);
  return db.getRepoItem(scopeKey, issue.number);
}

function buildScenario({
  secretsPath, repo = 'acme/alpha', approvalMode = 'risk-only', autoMergeAllowSingleAccount = false,
  judgeAccountId = 'ghacct:judg0001', workerAccountId = 'ghacct:work0001', withWorkerSub = false, includeDisabledSecond = false,
} = {}) {
  const scopeKey = `github.com|${judgeAccountId}|${repo.toLowerCase()}`;
  const acctA = { id: 'ghacct:judg0001', label: 'judge-bot', login: 'judge-bot', host: 'github.com', source: 'token', enabled: true };
  const acctB = { id: 'ghacct:work0001', label: 'worker-bot', login: 'worker-bot', host: 'github.com', source: 'token', enabled: !includeDisabledSecond };
  setChannelSecret(githubSecretKey(acctA.id), { token: FAKE_GH_TOKEN }, secretsPath);
  setChannelSecret(githubSecretKey(acctB.id), { token: FAKE_GH_TOKEN }, secretsPath);
  setChannelSecret('acct-am-slack', { botToken: FAKE_SLACK_TOKEN, appId: 'A_AM' }, secretsPath);

  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.notifyDesktop = false;
  cfg.githubAccounts = [acctA, acctB];
  cfg.repos = [{
    id: `repo:${scopeKey}`, scopeKey, gitHost: 'github.com', accountId: judgeAccountId, repo,
    alias: repo.split('/')[1], localPath: '', enabled: true, factoryConfigPath: '',
    allowSelfWakeMarkers: true, githubAccountId: judgeAccountId,
    ...(approvalMode === undefined ? {} : { approvalMode }),
    ...(autoMergeAllowSingleAccount === undefined ? {} : { autoMergeAllowSingleAccount }),
  }];
  cfg.subscriptions = [
    {
      id: `sub:${repo.replace('/', '__')}:control`, scopeKey, gitHost: 'github.com', accountId: judgeAccountId, repo,
      name: 'Control', unit: 'Control', role: 'control', enabled: true, routeMode: 'per-role',
      hostId: 'antigravity', conversationId: 'conv-ctrl-am', maxConcurrent: 5, githubAccountId: judgeAccountId,
      rules: { itemKinds: ['issue'], allLabels: ['stage:merge-queue'], anyLabels: [], excludeLabels: [] },
    },
    {
      id: `sub:${repo.replace('/', '__')}:judge`, scopeKey, gitHost: 'github.com', accountId: judgeAccountId, repo,
      name: 'Judge', unit: 'Judge', role: 'judge', enabled: true, routeMode: 'per-role',
      hostId: 'antigravity', conversationId: 'conv-judge-am', maxConcurrent: 1, githubAccountId: judgeAccountId,
      rules: { itemKinds: ['issue'], allLabels: ['stage:judge'], anyLabels: [], excludeLabels: [] },
    },
  ];
  if (withWorkerSub) {
    cfg.subscriptions.push({
      id: `sub:${repo.replace('/', '__')}:worker`, scopeKey, gitHost: 'github.com', accountId: workerAccountId, repo,
      name: 'Worker', unit: 'Worker', role: 'worker', enabled: true, routeMode: 'per-role',
      hostId: 'antigravity', conversationId: 'conv-worker-am', maxConcurrent: 1, githubAccountId: workerAccountId,
      rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [] },
    });
  }
  const normalized = normalizeConfig(cfg);
  return { cfg: normalized, scopeKey, repoConfig: normalized.repos[0] };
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
    if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' };
    if (args[0] === 'auth' && args[1] === 'token') return { stdout: `${FAKE_GH_TOKEN}\n`, stderr: '' };
    if (args[0] === 'auth' && args[1] === 'status') return { stdout: 'Logged in\n', stderr: '' };
    if (args[0] === 'api') {
      const includeHeaders = args.includes('-i') || args.includes('--include');
      const endpoint = args.find((a) => a.startsWith('/repos/') || a === '/user' || a === 'user') || '';
      const urlObj = new URL(endpoint.startsWith('/') ? endpoint : `/${endpoint}`, 'https://api.github.com');
      const { pathname } = urlObj;
      const page = Number(urlObj.searchParams.get('page') || '1');
      calls.push({ op: 'api', pathname, page });
      if (pathname === '/user') return emitApi(200, { login: state.login || 'judge-bot' }, includeHeaders);
      const blockedMatch = pathname.match(/\/issues\/(\d+)\/dependencies\/blocked_by$/);
      if (blockedMatch) return emitApi(200, page === 1 ? (state.blockedBy?.[blockedMatch[1]] || []) : [], includeHeaders);
      const commentsMatch = pathname.match(/\/issues\/(\d+)\/comments$/);
      if (commentsMatch) {
        if (state.infiniteComments) {
          const fakePage = Array.from({ length: 100 }, (_, i) => ({
            id: (page - 1) * 100 + i + 1, body: `comment ${(page - 1) * 100 + i + 1}`, created_at: '2027-01-01T00:00:00Z',
          }));
          return emitApi(200, page <= 40 ? fakePage : [], includeHeaders);
        }
        return emitApi(200, page === 1 ? (state.comments?.[commentsMatch[1]] || []) : [], includeHeaders);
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
        return pr ? emitApi(200, { ...pr, state: String(pr.state || 'OPEN').toLowerCase(), head: { sha: pr.headRefOid } }, includeHeaders) : emitApi(404, { message: 'Not Found' }, includeHeaders);
      }
      if (pathname.endsWith('/pulls')) {
        const open = state.prs.filter((p) => String(p.state || 'OPEN').toUpperCase() === 'OPEN');
        return emitApi(200, page === 1 ? open.map((p) => ({ ...p, state: 'open', head: { ref: p.headRefName, sha: p.headRefOid }, base: { ref: p.baseRefName } })) : [], includeHeaders);
      }
      const issueMatch = pathname.match(/\/issues\/(\d+)$/);
      if (issueMatch) {
        const issue = state.issues[issueMatch[1]];
        return issue ? emitApi(200, { ...issue, state: String(issue.state || 'open').toLowerCase() }, includeHeaders) : emitApi(404, { message: 'Not Found' }, includeHeaders);
      }
      return emitApi(404, { message: `Unhandled endpoint: ${endpoint}` }, includeHeaders);
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      const num = Number(args[2]);
      calls.push({ op: 'pr_view', number: num });
      const pr = state.prs.find((p) => p.number === num);
      if (!pr) throw new Error(`PR #${num} not found`);
      return { stdout: JSON.stringify(pick(pr, flagVal(args, '--json'))), stderr: '' };
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      const num = Number(args[2]);
      calls.push({ op: 'pr_merge', number: num });
      const pr = state.prs.find((p) => p.number === num);
      if (pr) { pr.state = 'MERGED'; pr.mergeCommit = { oid: SQUASH_SHA }; }
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'issue' && args[1] === 'edit') {
      const num = Number(args[2]);
      calls.push({ op: 'issue_edit', number: num, addLabels: flagVals(args, '--add-label'), removeLabels: flagVals(args, '--remove-label') });
      return { stdout: '', stderr: '' };
    }
    throw new Error(`Unexpected command in fake exec: ${bin} ${args.join(' ')}`);
  };
  return { calls, execFn };
}

test('leaf contract: approval-mode exports, validation, normalization, policy matrix, and zero circular imports', async () => {
  const mod = await loadApprovalMode();
  assert.deepEqual(mod.APPROVAL_MODES, ['strict', 'balanced', 'risk-only', 'full-auto']);
  assert.equal(mod.DEFAULT_APPROVAL_MODE, 'risk-only');

  for (const mode of ['strict', 'balanced', 'risk-only', 'full-auto']) {
    assert.equal(mod.isValidApprovalMode(mode), true, mode);
    assert.equal(mod.resolveApprovalMode(mode), mode, mode);
  }
  for (const bad of [undefined, null, '', 'auto', 'STRICT', ' risk-only ', true, false, 1, {}]) {
    assert.equal(mod.isValidApprovalMode(bad), false, `isValid=${JSON.stringify(bad)}`);
    assert.equal(mod.resolveApprovalMode(bad), 'risk-only', `resolve=${JSON.stringify(bad)}`);
  }

  assert.deepEqual(mod.normalizeRepoApprovalFields({}), { approvalMode: 'risk-only' });
  assert.deepEqual(mod.normalizeRepoApprovalFields({ autoMergeQueue: false }), { approvalMode: 'risk-only' });
  assert.deepEqual(mod.normalizeRepoApprovalFields({ autoMergeQueue: true }), { approvalMode: 'risk-only' });
  assert.deepEqual(
    mod.normalizeRepoApprovalFields({ approvalMode: 'strict', autoMergeQueue: true, autoMergeAllowSingleAccount: true }),
    { approvalMode: 'strict', autoMergeAllowSingleAccount: true }
  );
  assert.equal('autoMergeQueue' in mod.normalizeRepoApprovalFields({ autoMergeQueue: true }), false);

  assert.deepEqual(mod.resolveRepoApprovalPolicy({}), {
    mode: 'risk-only', autoMergeLowRisk: true, autoMergeNonFloorControlled: false,
    requireHumanApprovedMarker: false, allowSingleAccount: false, escalateRoutineTasks: false,
  });
  assert.deepEqual(mod.resolveRepoApprovalPolicy({ approvalMode: 'strict', autoMergeAllowSingleAccount: true }), {
    mode: 'strict', autoMergeLowRisk: false, autoMergeNonFloorControlled: false,
    requireHumanApprovedMarker: true, allowSingleAccount: true, escalateRoutineTasks: true,
  });
  assert.deepEqual(mod.resolveRepoApprovalPolicy({ approvalMode: 'balanced', autoMergeAllowSingleAccount: 'true' }), {
    mode: 'balanced', autoMergeLowRisk: false, autoMergeNonFloorControlled: false,
    requireHumanApprovedMarker: false, allowSingleAccount: false, escalateRoutineTasks: false,
  });
  assert.deepEqual(mod.resolveRepoApprovalPolicy({ approvalMode: 'full-auto', autoMergeAllowSingleAccount: false }), {
    mode: 'full-auto', autoMergeLowRisk: true, autoMergeNonFloorControlled: true,
    requireHumanApprovedMarker: false, allowSingleAccount: false, escalateRoutineTasks: false,
  });

  assert.throws(
    () => mod.assertFullAutoTransitionConfirmed({ prevMode: 'risk-only', nextMode: 'full-auto', confirmFullAuto: false }),
    (err) => err && err.code === 'FULL_AUTO_CONFIRM_REQUIRED'
  );
  assert.throws(
    () => mod.assertFullAutoTransitionConfirmed({ prevMode: 'balanced', nextMode: 'full-auto' }),
    (err) => err && err.code === 'FULL_AUTO_CONFIRM_REQUIRED'
  );
  assert.doesNotThrow(() => mod.assertFullAutoTransitionConfirmed({ prevMode: 'risk-only', nextMode: 'full-auto', confirmFullAuto: true }));
  assert.doesNotThrow(() => mod.assertFullAutoTransitionConfirmed({ prevMode: 'full-auto', nextMode: 'full-auto', confirmFullAuto: false }));
  assert.doesNotThrow(() => mod.assertFullAutoTransitionConfirmed({ prevMode: 'strict', nextMode: 'risk-only', confirmFullAuto: false }));

  const summaryLines = mod.buildHardFloorSummaryLines();
  assert.ok(Array.isArray(summaryLines) && summaryLines.length > 0);
  for (const line of summaryLines) {
    assert.equal(typeof line, 'string');
    assert.ok(line.trim().length > 0);
    assert.equal(line.includes(MIDDLE_DOT), false);
    assert.equal(line.includes('/Users/'), false);
  }

  const leafSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src/shared/approval-mode.mjs'), 'utf8');
  assert.equal(/from\s+['"][^'"]*config\.mjs['"]/.test(leafSrc), false, 'approval-mode.mjs must not import config.mjs');
  assert.equal(/from\s+['"][^'"]*human-gate-suppression\.mjs['"]/.test(leafSrc), false, 'approval-mode.mjs must not import human-gate-suppression.mjs');

  execFileSync(process.execPath, ['-e', "import('./src/shared/config.mjs').then(() => import('./src/shared/merge-queue-gates.mjs'))"], {
    cwd: PROJECT_ROOT, stdio: 'pipe',
  });
});

test('config normalization: unified risk-only default and upsertRepo strips legacy autoMergeQueue residue', () => {
  const fresh = normalizeRepoConfig({ repo: 'acme/alpha' });
  assert.equal(fresh.approvalMode, 'risk-only');
  assert.equal('autoMergeQueue' in fresh, false);

  const legacyFalse = normalizeRepoConfig({ repo: 'acme/alpha', autoMergeQueue: false });
  assert.equal(legacyFalse.approvalMode, 'risk-only');
  assert.equal('autoMergeQueue' in legacyFalse, false);

  const legacyTrue = normalizeRepoConfig({ repo: 'acme/alpha', autoMergeQueue: true });
  assert.equal(legacyTrue.approvalMode, 'risk-only');
  assert.equal('autoMergeQueue' in legacyTrue, false);

  const rawWithLegacy = {
    ...createDefaultConfig(),
    repos: [{
      id: 'repo:github.com|default|acme/alpha', scopeKey: 'github.com|default|acme/alpha',
      gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha', enabled: true, autoMergeQueue: true,
    }],
  };
  const updated = upsertRepo(rawWithLegacy, { repo: 'acme/alpha', approvalMode: 'strict' }).config;
  assert.equal(updated.repos[0].approvalMode, 'strict');
  assert.equal('autoMergeQueue' in updated.repos[0], false, 'legacy autoMergeQueue must never survive upsertRepo merge');
});

test('two-tier controlled paths: full-auto opens non-floor prefixes while permanently blocking hard floor and evasions', async () => {
  const { evaluateHighRiskFilesForMode } = await loadApprovalMode();
  const { evaluateHighRiskFiles } = await loadGates();

  for (const filename of NON_FLOOR_CONTROLLED_PATHS) {
    assert.equal(evaluateHighRiskFilesForMode({ files: [{ filename }], truncated: false, approvalMode: 'full-auto' }).ok, true, `full-auto allow ${filename}`);
    assert.equal(evaluateHighRiskFiles({ files: [{ filename }], truncated: false, approvalMode: 'full-auto' }).ok, true, `gates full-auto allow ${filename}`);
    for (const mode of ['strict', 'balanced', 'risk-only', undefined]) {
      const r1 = evaluateHighRiskFilesForMode({ files: [{ filename }], truncated: false, approvalMode: mode });
      assert.equal(r1.ok, false, `${String(mode)} must block ${filename}`);
      assert.equal(r1.code, 'HIGH_RISK_FILES_DETECTED', `${String(mode)} code for ${filename}`);
      const r2 = evaluateHighRiskFiles({ files: [{ filename }], truncated: false, approvalMode: mode });
      assert.equal(r2.code, 'HIGH_RISK_FILES_DETECTED', `gates ${String(mode)} code for ${filename}`);
    }
  }

  for (const filename of [
    'factory/config.json', '.github/workflows/ci.yml', 'skills/dispatch-tasks/SKILL.md',
    'src/shared/db/migration-v13.mjs', ...HARD_FLOOR_EXACT_PATHS,
  ]) {
    const res = evaluateHighRiskFilesForMode({ files: [{ filename }], truncated: false, approvalMode: 'full-auto' });
    assert.equal(res.ok, false, `full-auto must hard-block ${filename}`);
    assert.equal(res.code, 'HIGH_RISK_FILES_DETECTED', `full-auto code for ${filename}`);
  }

  for (const entry of [
    { filename: 'SRC/SERVER/MCP-SERVER.MJS' },
    { filename: './src/shared/approval-mode.mjs' },
    { filename: '/src/control/tls-pin.mjs' },
    { filename: 'src\\control\\state-projection.mjs' },
    { filename: 'src/control/../shared/config.mjs' },
    { filename: 'docs/x.md', previous_filename: 'src/shared/approval-mode.mjs' },
    { filename: 'docs/x.md', previous_filename: 'rules/AGENTS.md' },
    { filename: 'docs/x.md', previous_filename: 'src/control/peer-routes.mjs' },
  ]) {
    const res = evaluateHighRiskFilesForMode({ files: [entry], truncated: false, approvalMode: 'full-auto' });
    assert.equal(res.ok, false, `full-auto must block evasion ${JSON.stringify(entry)}`);
    assert.equal(res.code, 'HIGH_RISK_FILES_DETECTED', `evasion code for ${JSON.stringify(entry)}`);
  }

  assert.equal(evaluateHighRiskFilesForMode({ files: [{ filename: 'docs/a.md' }], truncated: true, approvalMode: 'full-auto' }).code, 'PR_FILES_TRUNCATED');
  assert.equal(evaluateHighRiskFilesForMode({ files: null, truncated: false, approvalMode: 'full-auto' }).code, 'PR_FILES_TRUNCATED');
  const ceiling = Array.from({ length: 3000 }, (_, i) => ({ filename: `docs/f-${i}.md` }));
  assert.equal(evaluateHighRiskFilesForMode({ files: ceiling, truncated: false, approvalMode: 'full-auto' }).code, 'PR_FILES_TRUNCATED');
  assert.equal(evaluateHighRiskFilesForMode({ files: [{}], truncated: false, approvalMode: 'full-auto' }).code, 'INVALID_PR_FILES');
  assert.equal(evaluateHighRiskFilesForMode({ files: [{ filename: 'docs/a.md', previous_filename: '' }], truncated: false, approvalMode: 'full-auto' }).code, 'INVALID_PR_FILES');
  for (const emptyEntry of [
    { filename: './' },
    { filename: '/' },
    { filename: '/./' },
    { filename: '.' },
    { filename: 'docs/x.md', previous_filename: '/' },
    { filename: 'docs/x.md', previous_filename: './' },
  ]) {
    assert.equal(evaluateHighRiskFilesForMode({ files: [emptyEntry], truncated: false, approvalMode: 'full-auto' }).code, 'INVALID_PR_FILES', `empty path=${JSON.stringify(emptyEntry)}`);
  }
  assert.equal(evaluateHighRiskFilesForMode({ files: [{ filename: 'src/./control/tls-pin.mjs' }], truncated: false, approvalMode: 'full-auto' }).code, 'HIGH_RISK_FILES_DETECTED');
  assert.equal(evaluateHighRiskFilesForMode({ files: [{ filename: 'src//server//mcp-server.mjs' }], truncated: false, approvalMode: 'full-auto' }).code, 'HIGH_RISK_FILES_DETECTED');
  assert.equal(evaluateHighRiskFilesForMode({ files: [{ filename: 'docs/x.md', previous_filename: 'src/shared/hosts/index.mjs' }], truncated: false, approvalMode: 'risk-only' }).code, 'HIGH_RISK_FILES_DETECTED');
  assert.equal(evaluateHighRiskFilesForMode({ files: [{ filename: 'docs/x.md', previous_filename: 'src/shared/hosts/index.mjs' }], truncated: false, approvalMode: 'full-auto' }).ok, true);
});

test('account isolation & projection: scopeKey isolation, disabled account deadlock fix, reason priority, and single-source state view', async () => {
  const mod = await loadApprovalMode();

  const scope1 = 'github.com|ghacct:acct_a|acme/alpha';
  const scope2 = 'github.com|ghacct:acct_b|acme/alpha';
  const dualScopeCfg = {
    githubAccounts: [
      { id: 'ghacct:acct_a', login: 'bot-a', enabled: true },
      { id: 'ghacct:acct_b', login: 'bot-b', enabled: true },
    ],
    repos: [
      { id: `repo:${scope1}`, scopeKey: scope1, gitHost: 'github.com', accountId: 'ghacct:acct_a', repo: 'acme/alpha', githubAccountId: 'ghacct:acct_a', approvalMode: 'risk-only', autoMergeAllowSingleAccount: false },
      { id: `repo:${scope2}`, scopeKey: scope2, gitHost: 'github.com', accountId: 'ghacct:acct_b', repo: 'acme/alpha', githubAccountId: 'ghacct:acct_b', approvalMode: 'full-auto', autoMergeAllowSingleAccount: true },
    ],
    subscriptions: [
      { id: 's1j', scopeKey: scope1, repo: 'acme/alpha', role: 'judge', enabled: true, githubAccountId: 'ghacct:acct_a' },
      { id: 's1w', scopeKey: scope1, repo: 'acme/alpha', role: 'custom', enabled: true, githubAccountId: 'ghacct:acct_a', rules: { allLabels: ['stage:work'] } },
      { id: 's2j', scopeKey: scope2, repo: 'acme/alpha', role: 'judge', enabled: true, githubAccountId: 'ghacct:acct_b' },
      { id: 's2w', scopeKey: scope2, repo: 'acme/alpha', role: 'worker', enabled: true, poolMembers: [{ memberId: 'w1', githubAccountId: 'ghacct:acct_a', enabled: true }] },
    ],
  };

  const iso1 = mod.resolveRepoAccountIsolation(dualScopeCfg, { repoSlug: 'acme/alpha', scopeKey: scope1 });
  assert.equal(iso1.isSingleAccountRepo, true);
  assert.equal(iso1.multiAccountRequired, false);
  assert.equal(iso1.singleAccountReason, 'shared_worker_judge_account');
  assert.deepEqual(iso1.expectedJudgeLogins, ['bot-a']);

  const iso2 = mod.resolveRepoAccountIsolation(dualScopeCfg, { repoSlug: 'acme/alpha', scopeKey: scope2 });
  assert.equal(iso2.isSingleAccountRepo, false);
  assert.equal(iso2.multiAccountRequired, true);
  assert.equal(iso2.singleAccountReason, '');
  assert.deepEqual(iso2.expectedJudgeLogins, ['bot-b']);

  const unscopedJudgeCfg = {
    ...dualScopeCfg,
    subscriptions: [...dualScopeCfg.subscriptions, { id: 'unscoped-j', repo: 'acme/alpha', role: 'judge', enabled: true, githubAccountId: 'ghacct:acct_b' }],
  };
  const isoUnscopedJ = mod.resolveRepoAccountIsolation(unscopedJudgeCfg, { repoSlug: 'acme/alpha', scopeKey: scope1 });
  assert.equal(isoUnscopedJ.isSingleAccountRepo, true);
  assert.equal(isoUnscopedJ.multiAccountRequired, false);
  assert.equal(isoUnscopedJ.singleAccountReason, 'shared_worker_judge_account');
  assert.deepEqual(isoUnscopedJ.expectedJudgeLogins, ['bot-a']);

  const unscopedWorkerCfg = {
    ...dualScopeCfg,
    subscriptions: [...dualScopeCfg.subscriptions, { id: 'unscoped-w', repo: 'acme/alpha', role: 'worker', enabled: true, githubAccountId: 'ghacct:acct_b' }],
  };
  const isoUnscopedW = mod.resolveRepoAccountIsolation(unscopedWorkerCfg, { repoSlug: 'acme/alpha', scopeKey: scope1 });
  assert.equal(isoUnscopedW.isSingleAccountRepo, true);
  assert.equal(isoUnscopedW.multiAccountRequired, false);
  assert.equal(isoUnscopedW.singleAccountReason, 'shared_worker_judge_account');
  assert.deepEqual(isoUnscopedW.workerLogins, ['bot-a']);

  const oneEnabledCfg = {
    githubAccounts: [{ id: 'ghacct:a', login: 'judge-a', enabled: true }, { id: 'ghacct:b', login: 'judge-b', enabled: false }],
    repos: [{ scopeKey: 'github.com|ghacct:a|acme/solo', repo: 'acme/solo', githubAccountId: 'ghacct:a', approvalMode: 'risk-only' }],
    subscriptions: [{ enabled: true, scopeKey: 'github.com|ghacct:a|acme/solo', repo: 'acme/solo', role: 'judge', githubAccountId: 'ghacct:a' }],
  };
  const isoOne = mod.resolveRepoAccountIsolation(oneEnabledCfg, { repoSlug: 'acme/solo', scopeKey: 'github.com|ghacct:a|acme/solo' });
  assert.equal(isoOne.multiAccountRequired, false);
  assert.equal(isoOne.isSingleAccountRepo, true);
  assert.equal(isoOne.singleAccountReason, 'single_global_account');

  const poolWithDisabledCfg = {
    githubAccounts: [{ id: 'ghacct:a', login: 'judge-a', enabled: true }, { id: 'ghacct:b', login: 'judge-b', enabled: true }],
    subscriptions: [{
      enabled: true, repo: 'acme/pool', role: 'judge',
      poolMembers: [{ memberId: 'a', githubAccountId: 'ghacct:a', enabled: true }, { memberId: 'b', githubAccountId: 'ghacct:b', enabled: false }],
    }],
  };
  const isoPool = mod.resolveRepoAccountIsolation(poolWithDisabledCfg, { repoSlug: 'acme/pool' });
  assert.deepEqual(isoPool.expectedJudgeLogins, ['judge-a']);
  assert.equal(isoPool.multiAccountRequired, true);
  assert.equal(isoPool.isSingleAccountRepo, false);

  const noJudgeCfg = {
    githubAccounts: [{ id: 'ghacct:a', login: 'bot-a', enabled: true }],
    repos: [{ scopeKey: 'github.com|ghacct:a|acme/nojudge', repo: 'acme/nojudge', approvalMode: 'risk-only' }],
    subscriptions: [{ enabled: true, scopeKey: 'github.com|ghacct:a|acme/nojudge', repo: 'acme/nojudge', role: 'worker', githubAccountId: 'ghacct:a' }],
  };
  const isoNoJudge = mod.resolveRepoAccountIsolation(noJudgeCfg, { repoSlug: 'acme/nojudge', scopeKey: 'github.com|ghacct:a|acme/nojudge' });
  assert.equal(isoNoJudge.isSingleAccountRepo, true);
  assert.equal(isoNoJudge.singleAccountReason, 'no_judge_account');

  const state1 = mod.buildRepoApprovalState(dualScopeCfg, dualScopeCfg.repos[0]);
  assert.deepEqual(Object.keys(state1).sort(), ['allowSingleAccount', 'approvalMode', 'hardFloorItems', 'isSingleAccountRepo', 'singleAccountReason']);
  assert.equal(state1.approvalMode, 'risk-only');
  assert.equal(state1.allowSingleAccount, false);
  assert.equal(state1.isSingleAccountRepo, true);
  assert.equal(state1.singleAccountReason, 'shared_worker_judge_account');
  assert.deepEqual(state1.hardFloorItems, mod.buildHardFloorSummaryLines());

  const allMap = mod.projectRepoApprovalStatesMap(dualScopeCfg);
  assert.deepEqual(Object.keys(allMap).sort(), [scope1, scope2].sort());
  const filteredMap = mod.projectRepoApprovalStatesMap(dualScopeCfg, scope2);
  assert.deepEqual(Object.keys(filteredMap), [scope2]);
  assert.equal(filteredMap[scope2].approvalMode, 'full-auto');
  assert.equal(filteredMap[scope2].allowSingleAccount, true);
  assert.equal(filteredMap[scope2].isSingleAccountRepo, false);
});

test('evaluateStrictApprovalForMerge enforces marker, revocation, code-block stripping, tie-breaking, and truncation', async () => {
  const { evaluateStrictApprovalForMerge } = await loadGates();
  const baseIssue = makeOpenIssue();

  assert.equal(evaluateStrictApprovalForMerge({ issue: baseIssue, comments: [], reviews: [] }).code, 'STRICT_APPROVAL_REQUIRED');
  assert.equal(evaluateStrictApprovalForMerge({ issue: baseIssue, comments: [], reviews: [], commentsTruncated: true }).code, 'ISSUE_COMMENTS_TRUNCATED');
  assert.equal(evaluateStrictApprovalForMerge({ issue: makeOpenIssue({ body: 'Spec-Rev: r1\n\n<!-- gtd:approved {"by":"alice"} -->' }), comments: [], reviews: [] }).ok, true);
  assert.equal(evaluateStrictApprovalForMerge({ issue: baseIssue, comments: [{ body: '```md\n<!-- gtd:approved -->\n```\n`<!-- gtd:approved -->`', created_at: '2027-01-01T01:00:00Z' }], reviews: [] }).code, 'STRICT_APPROVAL_REQUIRED');
  assert.equal(evaluateStrictApprovalForMerge({ issue: baseIssue, comments: [{ body: '<!-- gtd:approved -->', created_at: '2027-01-01T01:00:00Z' }], reviews: [] }).ok, true);
  assert.equal(evaluateStrictApprovalForMerge({ issue: baseIssue, comments: [], reviews: [{ state: 'COMMENTED', body: '<!-- gtd:approved -->', submitted_at: '2027-01-01T01:00:00Z' }] }).ok, true);

  assert.equal(evaluateStrictApprovalForMerge({
    issue: baseIssue,
    comments: [{ body: '<!-- gtd:approved -->', created_at: '2027-01-01T01:00:00Z' }],
    reviews: [{ state: 'COMMENTED', body: '<!-- gtd:approved {"status":"revoked"} -->', submitted_at: '2027-01-01T02:00:00Z' }],
  }).code, 'STRICT_APPROVAL_REQUIRED');

  assert.equal(evaluateStrictApprovalForMerge({
    issue: baseIssue,
    comments: [
      { body: '<!-- gtd:approved -->', created_at: '2027-01-01T01:00:00Z' },
      { body: '<!-- gtd:approved {"status":"revoked"} -->', created_at: '2027-01-01T02:00:00Z' },
    ],
    reviews: [{ state: 'APPROVED', body: '<!-- gtd:approved -->', submitted_at: '2027-01-01T03:00:00Z' }],
  }).ok, true);

  for (const comments of [
    [{ body: '<!-- gtd:approved -->', created_at: '2027-01-01T01:00:00Z' }, { body: '<!-- gtd:approved {"status":"revoked"} -->', created_at: '2027-01-01T01:00:00Z' }],
    [{ body: '<!-- gtd:approved {"status":"revoked"} -->', created_at: '2027-01-01T01:00:00Z' }, { body: '<!-- gtd:approved -->', created_at: '2027-01-01T01:00:00Z' }],
    [{ body: '<!-- gtd:approved -->' }, { body: '<!-- gtd:approved {"status":"revoked"} -->' }],
    [{ body: '<!-- gtd:approved {"status":"revoked"} -->' }, { body: '<!-- gtd:approved -->' }],
    [{ body: '<!-- gtd:approved -->', created_at: 'bad-date' }, { body: '<!-- gtd:approved {"status":"revoked"} -->', created_at: 'also-bad' }],
  ]) {
    assert.equal(evaluateStrictApprovalForMerge({ issue: baseIssue, comments, reviews: [] }).code, 'STRICT_APPROVAL_REQUIRED');
  }
});

test('merge-queue CLI & auto-merge engine: strict gate, full-auto boundary, shared-account block message, and scopeKey selection', async (t) => {
  const { evaluateAutoMergeQueueForRepo } = await loadAutoMerge();

  {
    const env = makeTempEnv(t, 'gtd-am-strict-');
    const setup = buildScenario({ secretsPath: env.secretsPath, approvalMode: 'strict' });
    const issue = makeOpenIssue({ number: 42 });
    const cliFlags = { repo: 'acme/alpha', number: '42', sync: false, notify: false, 'scope-key': setup.scopeKey };

    const ghMissing = makeFakeExec({ issues: { 42: issue }, prs: [makeOpenPr({ number: 101, issueNumber: 42 })], comments: { 42: [] } });
    const missingRes = await runMergeQueueCliCommand({ db: env.db, cfg: setup.cfg, flags: cliFlags, execFn: ghMissing.execFn, secretsPath: env.secretsPath });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.data.code, 'STRICT_APPROVAL_REQUIRED');
    assert.equal(ghMissing.calls.some((c) => c.op === 'pr_merge'), false);

    const ghRevoked = makeFakeExec({
      issues: { 42: issue }, prs: [makeOpenPr({ number: 101, issueNumber: 42 })],
      comments: { 42: [{ body: '<!-- gtd:approved -->', created_at: '2027-01-01T01:00:00Z' }, { body: '<!-- gtd:approved {"status":"revoked"} -->', created_at: '2027-01-01T02:00:00Z' }] },
    });
    const revokedRes = await runMergeQueueCliCommand({ db: env.db, cfg: setup.cfg, flags: cliFlags, execFn: ghRevoked.execFn, secretsPath: env.secretsPath });
    assert.equal(revokedRes.ok, false);
    assert.equal(revokedRes.data.code, 'STRICT_APPROVAL_REQUIRED');

    const ghTrunc = makeFakeExec({ issues: { 42: issue }, prs: [makeOpenPr({ number: 101, issueNumber: 42 })], infiniteComments: true });
    const truncRes = await runMergeQueueCliCommand({ db: env.db, cfg: setup.cfg, flags: cliFlags, execFn: ghTrunc.execFn, secretsPath: env.secretsPath });
    assert.equal(truncRes.ok, false);
    assert.equal(truncRes.data.code, 'ISSUE_COMMENTS_TRUNCATED');

    const ghCommentOk = makeFakeExec({
      issues: { 42: issue }, prs: [makeOpenPr({ number: 101, issueNumber: 42 })],
      comments: { 42: [{ body: '<!-- gtd:approved {"by":"alice"} -->', created_at: '2027-01-01T01:00:00Z' }] },
    });
    const okComment = await runMergeQueueCliCommand({ db: env.db, cfg: setup.cfg, flags: cliFlags, execFn: ghCommentOk.execFn, secretsPath: env.secretsPath });
    assert.equal(okComment.ok, true);
    assert.equal(ghCommentOk.calls.filter((c) => c.op === 'pr_merge').length, 1);

    const ghReviewOk = makeFakeExec({
      issues: { 42: issue }, comments: { 42: [] },
      prs: [makeOpenPr({ number: 102, issueNumber: 42, reviews: [makeJudgeReview({ issue: 42, bodyExtra: '<!-- gtd:approved -->' })] })],
    });
    const okReview = await runMergeQueueCliCommand({ db: env.db, cfg: setup.cfg, flags: cliFlags, execFn: ghReviewOk.execFn, secretsPath: env.secretsPath });
    assert.equal(okReview.ok, true);
    assert.equal(ghReviewOk.calls.filter((c) => c.op === 'pr_merge').length, 1);
  }

  {
    const env = makeTempEnv(t, 'gtd-am-full-');
    const setup = buildScenario({ secretsPath: env.secretsPath, approvalMode: 'full-auto' });
    const iAllow = seedCachedIssue(env.db, setup.scopeKey, 'acme/alpha', makeOpenIssue({ number: 51 }));
    const ghAllow = makeFakeExec({
      issues: { 51: makeOpenIssue({ number: 51 }) },
      prs: [makeOpenPr({ number: 201, issueNumber: 51, files: [{ filename: 'src/shared/hosts/index.mjs' }] })],
    });
    const resAllow = await evaluateAutoMergeQueueForRepo(env.db, setup.cfg, setup.repoConfig, {
      allRepoItems: [iAllow], execFn: ghAllow.execFn, fetchFn: async () => new Response('{"ok":true}'), secretsPath: env.secretsPath, nowMs: NOW_BASE,
    });
    assert.equal(resAllow.merged, 1);

    const iBlock = seedCachedIssue(env.db, setup.scopeKey, 'acme/alpha', makeOpenIssue({ number: 52 }));
    const ghBlock = makeFakeExec({
      issues: { 52: makeOpenIssue({ number: 52 }) },
      prs: [makeOpenPr({ number: 202, issueNumber: 52, files: [{ filename: 'src/server/mcp-server.mjs' }] })],
    });
    const resBlock = await evaluateAutoMergeQueueForRepo(env.db, setup.cfg, setup.repoConfig, {
      allRepoItems: [iBlock], execFn: ghBlock.execFn, fetchFn: async () => new Response('{"ok":true}'), secretsPath: env.secretsPath, nowMs: NOW_BASE,
    });
    assert.equal(resBlock.blocked, 1);
    assert.equal(ghBlock.calls.some((c) => c.op === 'pr_merge'), false);
    const blockedEntry = Object.values(env.db.getKv('auto_merge_queue_state', {})).find((v) => v?.issueNumber === 52);
    assert.equal(blockedEntry?.code, 'HIGH_RISK_FILES_DETECTED');
  }

  {
    const env = makeTempEnv(t, 'gtd-am-shared-');
    const setupBlk = buildScenario({
      secretsPath: env.secretsPath, approvalMode: 'risk-only', autoMergeAllowSingleAccount: false,
      judgeAccountId: 'ghacct:judg0001', workerAccountId: 'ghacct:judg0001', withWorkerSub: true,
    });
    const item = seedCachedIssue(env.db, setupBlk.scopeKey, 'acme/alpha', makeOpenIssue({ number: 61 }));
    const ghBlk = makeFakeExec({ login: 'judge-bot', issues: { 61: makeOpenIssue({ number: 61 }) }, prs: [makeOpenPr({ number: 301, issueNumber: 61, author: 'judge-bot' })] });
    const resBlk = await evaluateAutoMergeQueueForRepo(env.db, setupBlk.cfg, setupBlk.repoConfig, {
      allRepoItems: [item], execFn: ghBlk.execFn, fetchFn: async () => new Response('{"ok":true}'), secretsPath: env.secretsPath, nowMs: NOW_BASE,
    });
    assert.equal(resBlk.blocked, 1);
    assert.equal(ghBlk.calls.some((c) => c.op === 'pr_merge'), false);
    const entry = Object.values(env.db.getKv('auto_merge_queue_state', {})).find((v) => v?.issueNumber === 61);
    assert.equal(entry?.code, 'AUTO_MERGE_SINGLE_ACCOUNT_BLOCKED');
    assert.ok(String(entry?.lastError || '').length > 0 && String(entry.lastError).length < 180, `error must be < 180 chars: ${entry?.lastError}`);
    assert.match(String(entry?.lastError || ''), /Judge/);
    assert.match(String(entry?.lastError || ''), /允许单账号自审自动合入/);

    const envOk = makeTempEnv(t, 'gtd-am-shared-ok-');
    const setupOk = buildScenario({
      secretsPath: envOk.secretsPath, approvalMode: 'risk-only', autoMergeAllowSingleAccount: true,
      judgeAccountId: 'ghacct:judg0001', workerAccountId: 'ghacct:judg0001', withWorkerSub: true,
    });
    const itemOk = seedCachedIssue(envOk.db, setupOk.scopeKey, 'acme/alpha', makeOpenIssue({ number: 62 }));
    const ghOk = makeFakeExec({ login: 'judge-bot', issues: { 62: makeOpenIssue({ number: 62 }) }, prs: [makeOpenPr({ number: 302, issueNumber: 62, author: 'judge-bot' })] });
    const resOk = await evaluateAutoMergeQueueForRepo(envOk.db, setupOk.cfg, setupOk.repoConfig, {
      allRepoItems: [itemOk], execFn: ghOk.execFn, fetchFn: async () => new Response('{"ok":true}'), secretsPath: envOk.secretsPath, nowMs: NOW_BASE,
    });
    assert.equal(resOk.merged, 1);
    assert.equal(ghOk.calls.filter((c) => c.op === 'pr_merge').length, 1);
  }

  {
    const env = makeTempEnv(t, 'gtd-am-dual-cli-');
    const scopeStrict = 'github.com|ghacct:judg0001|acme/alpha';
    const scopeRisk = 'github.com|ghacct:work0001|acme/alpha';
    const base = buildScenario({ secretsPath: env.secretsPath, approvalMode: 'strict', judgeAccountId: 'ghacct:judg0001' });
    base.cfg.repos.push({
      id: `repo:${scopeRisk}`, scopeKey: scopeRisk, gitHost: 'github.com', accountId: 'ghacct:work0001', repo: 'acme/alpha',
      alias: 'alpha-risk', localPath: '', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true,
      githubAccountId: 'ghacct:work0001', approvalMode: 'risk-only',
    });
    base.cfg.subscriptions.push({
      id: 'sub:acme__alpha:judge:work', scopeKey: scopeRisk, gitHost: 'github.com', accountId: 'ghacct:work0001',
      repo: 'acme/alpha', name: 'Judge-2', unit: 'Judge', role: 'judge', enabled: true, routeMode: 'per-role',
      hostId: 'antigravity', conversationId: 'conv-judge-2', maxConcurrent: 1, githubAccountId: 'ghacct:work0001',
      rules: { itemKinds: ['issue'], allLabels: ['stage:judge'], anyLabels: [], excludeLabels: [] },
    });
    const dualCfg = normalizeConfig(base.cfg);
    const ghStrict = makeFakeExec({ issues: { 42: makeOpenIssue({ number: 42 }) }, prs: [makeOpenPr({ number: 401, issueNumber: 42 })], comments: { 42: [] } });
    const strictRes = await runMergeQueueCliCommand({
      db: env.db, cfg: dualCfg, flags: { repo: 'acme/alpha', number: '42', sync: false, notify: false, 'scope-key': scopeStrict },
      execFn: ghStrict.execFn, secretsPath: env.secretsPath,
    });
    assert.equal(strictRes.data.code, 'STRICT_APPROVAL_REQUIRED');

    const ghRisk = makeFakeExec({
      login: 'worker-bot', issues: { 42: makeOpenIssue({ number: 42 }) }, comments: { 42: [] },
      prs: [makeOpenPr({ number: 401, issueNumber: 42, author: 'judge-bot', reviews: [makeJudgeReview({ issue: 42, author: 'worker-bot' })] })],
    });
    const riskRes = await runMergeQueueCliCommand({
      db: env.db, cfg: dualCfg, flags: { repo: 'acme/alpha', number: '42', sync: false, notify: false, 'scope-key': scopeRisk },
      execFn: ghRisk.execFn, secretsPath: env.secretsPath,
    });
    assert.equal(riskRes.ok, true);
  }

  {
    const env = makeTempEnv(t, 'gtd-am-downgrade-');
    const setupFull = buildScenario({ secretsPath: env.secretsPath, approvalMode: 'full-auto' });
    const setupRisk = buildScenario({ secretsPath: env.secretsPath, approvalMode: 'risk-only' });
    const item = seedCachedIssue(env.db, setupFull.scopeKey, 'acme/alpha', makeOpenIssue({ number: 53 }));
    const gh = makeFakeExec({
      issues: { 53: makeOpenIssue({ number: 53 }) },
      prs: [makeOpenPr({ number: 203, issueNumber: 53, files: [{ filename: 'src/shared/hosts/index.mjs' }] })],
    });
    let downgraded = false;
    const wrappedExec = async (bin, args = []) => {
      const out = await gh.execFn(bin, args);
      if (args[0] === 'api' && args.some((a) => String(a).includes('/pulls/203/files'))) downgraded = true;
      return out;
    };
    const res = await evaluateAutoMergeQueueForRepo(env.db, setupFull.cfg, setupFull.repoConfig, {
      allRepoItems: [item], execFn: wrappedExec, fetchFn: async () => new Response('{"ok":true}'), secretsPath: env.secretsPath, nowMs: NOW_BASE,
      getRuntimeConfigFn: () => (downgraded ? setupRisk.cfg : setupFull.cfg),
    });
    assert.equal(res.merged, 0);
    assert.equal(res.blocked, 1);
    assert.equal(gh.calls.some((c) => c.op === 'pr_merge'), false);
    assert.equal(gh.calls.some((c) => c.op === 'issue_edit'), false);
    const state = env.db.getKv('auto_merge_queue_state', {});
    assert.equal(Object.values(state).some((v) => v?.status === 'in_flight'), false);
    assert.equal(Object.values(state).find((v) => v?.issueNumber === 53)?.code, 'HIGH_RISK_FILES_DETECTED');
  }
});

test('orchestrator atomic switch: follows approvalMode policy instead of legacy autoMergeQueue', async (t) => {
  const cases = [
    { name: 'full-auto suppresses', approvalMode: 'full-auto', staleAutoMergeQueue: false, expectDispatch: false },
    { name: 'omitted defaults to risk-only and suppresses', approvalMode: undefined, staleAutoMergeQueue: false, expectDispatch: false },
    { name: 'strict ignores stale autoMergeQueue:true and dispatches', approvalMode: 'strict', staleAutoMergeQueue: true, expectDispatch: true },
    { name: 'balanced ignores stale autoMergeQueue:true and dispatches', approvalMode: 'balanced', staleAutoMergeQueue: true, expectDispatch: true },
  ];
  for (const tc of cases) {
    const env = makeTempEnv(t, 'gtd-am-orch-');
    const setup = buildScenario({ secretsPath: env.secretsPath, approvalMode: tc.approvalMode });
    const rawRepo = { ...setup.repoConfig };
    if (tc.approvalMode === undefined) delete rawRepo.approvalMode;
    if (tc.staleAutoMergeQueue) rawRepo.autoMergeQueue = true;
    const ctrlSub = setup.cfg.subscriptions.find((s) => s.role === 'control');
    seedCachedIssue(env.db, setup.scopeKey, 'acme/alpha', makeOpenIssue({ number: 70 }));
    seedCachedIssue(env.db, setup.scopeKey, 'acme/alpha', makeOpenIssue({ number: 71 }));
    env.db.setLabelEpoch(ctrlSub.id, setup.scopeKey, 71, 'stage_rule', { isActive: true, epoch: 1 }, NOW_BASE);
    const retryKey = `rule:${ctrlSub.id}:${setup.scopeKey}#71:e1`;
    env.db.claimDispatchEvent({
      eventKey: retryKey, subscriptionId: ctrlSub.id, scopeKey: setup.scopeKey, repo: 'acme/alpha',
      number: 71, unit: 'Control', slot: 'default', routeMode: 'per-role', ruleReason: 'stage_enter', nowMs: NOW_BASE,
    });
    env.db.updateDispatchStatus(retryKey, 'queued_busy', { detail: 'busy' }, NOW_BASE);

    const spy = makeSpyAdapter();
    const res = await evaluateAndDispatchRepo(env.db, { ...setup.cfg, repos: [rawRepo] }, rawRepo, {
      authLogin: 'judge-bot', nowMs: NOW_BASE + 2000, execFn: makeFakeExec({ issues: {}, prs: [] }).execFn,
      hostAdapter: spy.adapter, secretsPath: env.secretsPath, notifyFn: async () => {},
    });
    const dispatchedNums = res.dispatched.filter((d) => d.subscriptionId === ctrlSub.id && d.dispatched !== false).map((d) => d.number);
    assert.equal(dispatchedNums.includes(70), tc.expectDispatch, `${tc.name} (#70)`);
    assert.equal(dispatchedNums.includes(71), tc.expectDispatch, `${tc.name} (#71)`);
    if (!tc.expectDispatch) {
      const retryRow = env.db.getDispatchByEventKey(retryKey);
      assert.equal(retryRow?.status, 'skipped', `${tc.name} retry row must be skipped`);
      assert.equal(String(retryRow?.detail || '').includes('autoMergeQueue'), false, `${tc.name} retry skip detail must not mention legacy autoMergeQueue`);
    }
  }
});

test('Slice 1 #449 line budgets and static hygiene hold', () => {
  const budgets = [
    ['src/shared/approval-mode.mjs', 800], ['src/shared/config.mjs', 1429],
    ['src/shared/merge-queue-gates.mjs', 800], ['src/cli/merge-queue.mjs', 800],
    ['src/shared/auto-merge-queue.mjs', 800], ['test/approval-mode.test.mjs', 800],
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
  assert.equal(hygiene.ok, true, JSON.stringify(hygiene.violations || hygiene));
});
