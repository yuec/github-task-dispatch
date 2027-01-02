import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { BOOLEAN_FLAGS, CLI_COMMANDS, parseArgs } from '../src/cli/commands.mjs';
import { COMMAND_HELP } from '../src/cli/help.mjs';
import { runMergeQueueCliCommand } from '../src/cli/merge-queue.mjs';
import { runCli } from '../src/cli/run-cli.mjs';
import { openReadOnlyDispatchDb } from '../src/cli/worktree-prune-core.mjs';
import { AUTO_MERGE_QUEUE_STATE_KV, evaluateAutoMergeQueueForRepo } from '../src/shared/auto-merge-queue.mjs';
import { setChannelSecret } from '../src/shared/channels/secret-store.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { resolveGitBin } from '../src/shared/paths.mjs';
import { countFileLines, runStaticHygiene } from '../scripts/static-hygiene.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKTREE_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(WORKTREE_ROOT, 'bin', 'dispatch.mjs');
const REAL_GIT = resolveGitBin();

const REPO_SLUG = 'acme/github-task-dispatch';
const CONTROL_SUB_ID = 'sub:acme__github-task-dispatch:control';
const JUDGE_SUB_ID = 'sub:acme__github-task-dispatch:judge';
const SLACK_CHANNEL_ID = 'C12345CTRL';
const SLACK_THREAD_TS = '1700000001.000100';
const FAKE_GH_TOKEN = 'fake-gh-cli-token-secret-472';
const FAKE_SLACK_TOKEN = 'xoxb-fake-mq-wt-token';
const MIDDLE_DOT = '\u00b7';
const NOW_BASE = Date.now();

const FETCH_STUB = `import fs from 'node:fs';
const logFile = process.env.FAKE_SLACK_LOG_FILE || '';
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (!url.startsWith('https://slack.com/api/')) throw new Error('Blocked unexpected network request: ' + url);
  const method = url.slice('https://slack.com/api/'.length).split('?')[0];
  let body = {};
  if (typeof init.body === 'string' && init.body) { try { body = JSON.parse(init.body); } catch { body = {}; } }
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ method, body }) + '\\n');
  const payload = method === 'chat.postMessage'
    ? { ok: true, channel: body.channel || 'C12345CTRL', ts: '1700000009.000900', message: { ts: '1700000009.000900', thread_ts: body.thread_ts || '', text: body.text || '' } }
    : { ok: true };
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
};
`;

function gitSync(cwd, args, env = process.env) {
  return execFileSync(REAL_GIT, args, {
    cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function makeFakeGhHandler(args, state, io) {
  const pick = (obj, raw) => {
    if (!raw) return obj;
    const out = {};
    for (const f of String(raw).split(',').map((s) => s.trim()).filter(Boolean)) out[f] = obj[f];
    return out;
  };
  const emitApi = (status, data, inc) => {
    const body = JSON.stringify(data);
    io.writeStdout(inc ? `HTTP/2.0 ${status} Status\nContent-Type: application/json\n\n${body}` : `${body}\n`);
    return status >= 400 ? 1 : 0;
  };
  const flagVals = (n) => args.reduce((acc, a, i) => (a === n && args[i + 1] !== undefined ? [...acc, args[i + 1]] : acc), []);
  const flagVal = (n) => (args.indexOf(n) >= 0 ? args[args.indexOf(n) + 1] : '');
  const toRestLabels = (labels) => (labels || []).map((l) => (typeof l === 'string' ? { name: l } : l));

  if (args[0] === '--version') { io.writeStdout('gh version 2.65.0\n'); return 0; }
  if (args[0] === 'auth' && args[1] === 'token') { io.writeStdout(`${state.ghToken || FAKE_GH_TOKEN}\n`); return 0; }
  if (args[0] === 'auth' && args[1] === 'status') { io.writeStdout('Logged in to github.com as judge-bot\n'); return 0; }

  if (args[0] === 'api') {
    const inc = args.includes('-i') || args.includes('--include');
    const endpoint = args.find((a) => a.startsWith('/repos/') || a === '/user' || a === 'user') || '';
    const u = new URL(endpoint.startsWith('/') ? endpoint : `/${endpoint}`, 'https://api.github.com');
    const page = Number(u.searchParams.get('page') || '1');
    const stateParam = String(u.searchParams.get('state') || '').toLowerCase();
    io.log('api_read', { endpoint, pathname: u.pathname, stateParam });

    if (u.pathname === '/user') return emitApi(200, { login: 'judge-bot' }, inc);
    const blk = u.pathname.match(/\/issues\/(\d+)\/dependencies\/blocked_by$/);
    if (blk) return emitApi(200, page === 1 ? (state.blockedBy?.[blk[1]] || []) : [], inc);
    const rev = u.pathname.match(/\/pulls\/(\d+)\/reviews$/);
    if (rev) return emitApi(200, page === 1 ? (state.prs.find((p) => String(p.number) === rev[1])?.reviews || []) : [], inc);
    const fil = u.pathname.match(/\/pulls\/(\d+)\/files$/);
    if (fil) return emitApi(200, page === 1 ? (state.prs.find((p) => String(p.number) === fil[1])?.files || []) : [], inc);
    const cmt = u.pathname.match(/\/issues\/(\d+)\/comments$/);
    if (cmt) return emitApi(200, page === 1 ? (state.commentsByIssue?.[cmt[1]] || []) : [], inc);
    if (u.pathname.endsWith('/pulls')) {
      if (stateParam === 'closed') {
        if (state.failClosedPrsMessage) return emitApi(500, { message: state.failClosedPrsMessage }, inc);
        const closed = state.prs.filter((p) => ['MERGED', 'CLOSED'].includes(String(p.state || '').toUpperCase()));
        return emitApi(200, page === 1 ? closed.map((p) => ({
          number: p.number, title: p.title || '', body: p.body || '', state: 'closed',
          merged_at: p.merged_at || (String(p.state).toUpperCase() === 'MERGED' ? '2027-01-02T00:00:00Z' : null),
          merge_commit_sha: p.mergeCommit?.oid || p.merge_commit_sha || '',
          head: { ref: p.headRefName || '', sha: p.headRefOid || '' }, base: { ref: p.baseRefName || 'main' },
        })) : [], inc);
      }
      const open = state.prs.filter((p) => String(p.state || 'OPEN').toUpperCase() === 'OPEN');
      return emitApi(200, page === 1 ? open.map((p) => ({
        ...p, state: 'open', user: { login: p.author?.login || 'worker-bot' },
        head: { ref: p.headRefName || '', sha: p.headRefOid || '' }, base: { ref: p.baseRefName || 'main' },
        html_url: p.url || `https://github.com/${state.repo}/pull/${p.number}`,
      })) : [], inc);
    }
    if (u.pathname.endsWith('/issues')) {
      const openIssues = Object.values(state.issues).filter((it) => String(it.state || 'open').toLowerCase() === 'open')
        .map((it) => ({ ...it, state: 'open', labels: toRestLabels(it.labels) }));
      return emitApi(200, page === 1 ? openIssues : [], inc);
    }
    const iss = u.pathname.match(/\/issues\/(\d+)$/);
    if (iss) {
      const issue = state.issues[iss[1]];
      if (!issue) return emitApi(404, { message: 'Not Found' }, inc);
      return emitApi(200, { ...issue, state: String(issue.state || 'open').toLowerCase(), labels: toRestLabels(issue.labels) }, inc);
    }
    return emitApi(404, { message: `Unhandled endpoint: ${endpoint}` }, inc);
  }
  if (args[0] === 'pr' && args[1] === 'view') {
    const num = Number(args[2]);
    io.log('pr_view', { number: num });
    const pr = state.prs.find((p) => p.number === num);
    if (!pr) { io.writeStderr(`PR #${num} not found\n`); return 1; }
    io.writeStdout(`${JSON.stringify(pick(pr, flagVal('--json')))}\n`);
    return 0;
  }
  if (args[0] === 'pr' && args[1] === 'merge') {
    const num = Number(args[2]);
    io.log('pr_merge', { number: num });
    const pr = state.prs.find((p) => p.number === num);
    if (pr) {
      pr.state = 'MERGED';
      pr.merged_at = '2027-01-02T00:00:00Z';
      pr.mergeCommit = { oid: state.mergedSha };
      if (state.autoCloseOnMerge && state.issues[String(pr.issueNumber || 10)]) state.issues[String(pr.issueNumber || 10)].state = 'closed';
      io.saveState();
    }
    return 0;
  }
  if (args[0] === 'issue' && args[1] === 'edit') {
    const num = Number(args[2]);
    const addLabels = flagVals('--add-label');
    const removeLabels = flagVals('--remove-label');
    io.log('issue_edit', { number: num, addLabels, removeLabels });
    const issue = state.issues[String(num)];
    if (issue) {
      const set = new Set((issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name)));
      for (const r of removeLabels) set.delete(r);
      for (const a of addLabels) set.add(a);
      issue.labels = [...set];
      io.saveState();
    }
    return 0;
  }
  io.writeStderr(`Unhandled fake gh args: ${args.join(' ')}\n`);
  return 1;
}

const FAKE_GH_SOURCE = `#!/usr/bin/env node
import fs from 'node:fs';
const stateFile = process.env.FAKE_GH_STATE_FILE;
const logFile = process.env.FAKE_GH_LOG_FILE;
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const runFakeGhHandler = ${makeFakeGhHandler.toString()};
const FAKE_GH_TOKEN = ${JSON.stringify(FAKE_GH_TOKEN)};
process.exit(runFakeGhHandler(process.argv.slice(2), state, {
  log: (kind, extra = {}) => fs.appendFileSync(logFile, JSON.stringify({ kind, ...extra }) + '\\n'),
  saveState: () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2)),
  writeStdout: (s) => process.stdout.write(s),
  writeStderr: (s) => process.stderr.write(s),
}));
`;

const INSTALL_STUB_SOURCE = `if (process.argv.includes('--json')) {
  process.stdout.write(JSON.stringify({
    ok: true, synced: [{ hostId: 'antigravity', appHtmlSize: 128, toolCount: 5, maxToolNameLength: 20 }],
    skipped: [{ hostId: 'codex', reason: 'install directory does not exist' }], failed: [],
  }) + '\\n');
}
`;

function createSandbox(t, { withWorktree10 = true, withWorktree99 = true, slackBound = true, withRepoAccount = true, journalMode = 'DELETE' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mq-wt-')));
  t.after(() => { closeSharedDb(); fs.rmSync(root, { recursive: true, force: true }); });

  const accountId = withRepoAccount ? 'judge-acct' : 'default';
  const scopeKey = `github.com|${accountId}|${REPO_SLUG}`;
  const tmpHome = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const binDir = path.join(root, 'bin');
  const originBare = path.join(root, 'origin.git');
  const primaryRepo = path.join(root, 'repo');
  const worktreesRoot = path.join(root, 'repo-worktrees');
  const stateFile = path.join(root, 'gh-state.json');
  const ghLogFile = path.join(root, 'gh-log.jsonl');
  const gitLogFile = path.join(root, 'git-log.jsonl');
  const slackLogFile = path.join(root, 'slack-log.jsonl');
  const fetchStubFile = path.join(root, 'fetch-stub.mjs');
  for (const dir of [tmpHome, dataDir, binDir, primaryRepo, worktreesRoot]) fs.mkdirSync(dir, { recursive: true });
  for (const f of [ghLogFile, gitLogFile, slackLogFile]) fs.writeFileSync(f, '');
  fs.writeFileSync(fetchStubFile, FETCH_STUB);

  const fakeGhBin = path.join(binDir, 'gh');
  fs.writeFileSync(fakeGhBin, FAKE_GH_SOURCE, { mode: 0o755 });
  const fakeGitBin = path.join(binDir, 'git');
  fs.writeFileSync(fakeGitBin, `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
if (process.env.FAKE_GIT_LOG_FILE) fs.appendFileSync(process.env.FAKE_GIT_LOG_FILE, JSON.stringify({ args }) + '\\n');
process.exit(spawnSync(${JSON.stringify(REAL_GIT)}, args, { stdio: 'inherit', env: process.env }).status ?? 1);
`, { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'npm'), '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o755 });

  const originUrl = `https://github.com/${REPO_SLUG}.git`;
  const gitEnv = {
    ...process.env, HOME: tmpHome, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test Bot', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test Bot', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  fs.writeFileSync(path.join(tmpHome, '.gitconfig'), `[user]\n  name = Test Bot\n  email = test@example.invalid\n[url "file://${originBare}"]\n  insteadOf = ${originUrl}\n`);

  gitSync(root, ['init', '--bare', '-b', 'main', originBare], gitEnv);
  gitSync(primaryRepo, ['init', '-b', 'main'], gitEnv);
  fs.mkdirSync(path.join(primaryRepo, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(primaryRepo, 'package.json'), JSON.stringify({ name: 'github-task-dispatch', version: '0.0.0-test', type: 'module' }, null, 2));
  fs.writeFileSync(path.join(primaryRepo, 'scripts', 'install-local.mjs'), INSTALL_STUB_SOURCE);
  fs.writeFileSync(path.join(primaryRepo, 'README.md'), 'seed\n');
  gitSync(primaryRepo, ['add', '.'], gitEnv);
  gitSync(primaryRepo, ['commit', '-m', 'chore: seed'], gitEnv);
  gitSync(primaryRepo, ['remote', 'add', 'origin', originUrl], gitEnv);
  gitSync(primaryRepo, ['push', '-u', 'origin', 'main'], gitEnv);
  const baseSha = gitSync(primaryRepo, ['rev-parse', 'HEAD'], gitEnv);

  const addLinkedWorktree = (issueNumber, fileName) => {
    const wtDir = path.join(worktreesRoot, `issue-${issueNumber}`);
    const branch = `work/issue-${issueNumber}`;
    gitSync(primaryRepo, ['worktree', 'add', '-b', branch, wtDir, baseSha], gitEnv);
    fs.writeFileSync(path.join(wtDir, fileName), `change for #${issueNumber}\n`);
    gitSync(wtDir, ['add', fileName], gitEnv);
    gitSync(wtDir, ['commit', '-m', `feat: slice #${issueNumber}`], gitEnv);
    return { path: fs.realpathSync(wtDir), branch, headOid: gitSync(wtDir, ['rev-parse', 'HEAD'], gitEnv) };
  };
  const wt10 = withWorktree10 ? addLinkedWorktree(10, 'slice-10.txt') : null;
  const wt99 = withWorktree99 ? addLinkedWorktree(99, 'slice-99.txt') : null;

  const squashOntoOrigin = (fileName, message) => {
    const tmpWt = path.join(root, `_squash_${Math.random().toString(16).slice(2)}`);
    const curOriginMain = gitSync(root, ['--git-dir', originBare, 'rev-parse', 'refs/heads/main'], gitEnv);
    gitSync(primaryRepo, ['fetch', 'origin', 'main'], gitEnv);
    gitSync(primaryRepo, ['worktree', 'add', '--detach', tmpWt, curOriginMain], gitEnv);
    try {
      fs.writeFileSync(path.join(tmpWt, fileName), `${message}\n`);
      gitSync(tmpWt, ['add', fileName], gitEnv);
      gitSync(tmpWt, ['commit', '-m', message], gitEnv);
      const sha = gitSync(tmpWt, ['rev-parse', 'HEAD'], gitEnv);
      gitSync(tmpWt, ['push', 'origin', 'HEAD:refs/heads/main'], gitEnv);
      return sha;
    } finally {
      gitSync(primaryRepo, ['worktree', 'remove', tmpWt], gitEnv);
    }
  };
  const mergedSha99 = wt99 ? squashOntoOrigin('slice-99.txt', 'feat: squash merged #99') : '';
  if (wt99) gitSync(primaryRepo, ['pull', '--ff-only', 'origin', 'main'], gitEnv);

  const cfg = createDefaultConfig();
  cfg.githubAccounts = [
    { id: 'worker-acct', label: 'Worker', source: 'gh-cli', host: 'github.com', login: 'worker-bot', enabled: true },
    { id: 'judge-acct', label: 'Judge', source: 'gh-cli', host: 'github.com', login: 'judge-bot', enabled: true },
  ];
  cfg.repos = [{
    id: `repo:${REPO_SLUG}`, repo: REPO_SLUG, scopeKey, gitHost: 'github.com', accountId, localPath: primaryRepo,
    ...(withRepoAccount ? { githubAccountId: 'judge-acct' } : {}), enabled: true,
  }];
  cfg.channelAccounts = slackBound ? [{ id: 'slack-acct', provider: 'slack', label: 'Bot', enabled: true }] : [];
  cfg.subscriptions = [
    { id: JUDGE_SUB_ID, repo: REPO_SLUG, scopeKey, role: 'judge', name: 'Judge', githubAccountId: 'judge-acct', enabled: true },
    {
      id: CONTROL_SUB_ID, repo: REPO_SLUG, scopeKey, role: 'control', name: 'Control', githubAccountId: 'judge-acct', enabled: true,
      ...(slackBound ? { humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-acct', channelId: SLACK_CHANNEL_ID } } : {}),
    },
  ];
  const configPath = path.join(dataDir, 'config.json');
  const secretsPath = path.join(dataDir, 'github-secrets.json');
  saveConfig(cfg, configPath);
  if (slackBound) setChannelSecret('slack-acct', { botToken: FAKE_SLACK_TOKEN }, path.join(dataDir, 'channel-secrets.json'));

  const dbPath = path.join(dataDir, 'dispatch.db');
  const db = new DispatchDb(dbPath);
  try {
    db.conn.exec(`PRAGMA journal_mode = ${journalMode}`);
    if (slackBound) {
      db.upsertTaskChannelThread({
        scopeKey, repo: REPO_SLUG, number: 10, subscriptionId: CONTROL_SUB_ID,
        provider: 'slack', channelId: SLACK_CHANNEL_ID, threadId: SLACK_THREAD_TS,
      });
    }
  } finally {
    db.close();
  }

  const seedOccupancy = (issueNumber, targetDbPath = dbPath) => {
    const occDb = new DispatchDb(targetDbPath);
    try {
      occDb.conn.prepare(`
        INSERT INTO worker_occupancy (
          member_id, subscription_id, scope_key, git_host, account_id, repo, number, slot, unit, acquired_at, expires_at, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('Worker-A', 'sub:acme__github-task-dispatch:worker', scopeKey, 'github.com', accountId, REPO_SLUG, issueNumber, 'default', 'Worker-A', NOW_BASE - 10_000, NOW_BASE + 30 * 60_000, 'busy');
    } finally { occDb.close(); }
  };
  const countOccupancy = (issueNumber, targetDbPath = dbPath) => {
    const occDb = new DispatchDb(targetDbPath);
    try {
      return occDb.conn.prepare('SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE scope_key = ? AND number = ?').get(scopeKey, issueNumber).cnt;
    } finally { occDb.close(); }
  };

  const makeScenario = ({ mergedSha, autoCloseOnMerge = true, prTitle = 'feat: slice #10', prBody = 'Spec-Rev: r1\n\nCloses #10\n', failClosedPrsMessage = '' } = {}) => {
    const head10 = wt10 ? wt10.headOid : 'a'.repeat(40);
    const prs = [{
      number: 20, issueNumber: 10, title: prTitle, body: prBody, state: 'OPEN', isDraft: false,
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', headRefOid: head10, headRefName: 'work/issue-10', baseRefName: 'main',
      author: { login: 'worker-bot' },
      statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      reviews: [{
        id: 101, state: 'APPROVED', commit_id: head10, commit: { oid: head10 },
        submitted_at: '2027-01-01T01:00:00Z', submittedAt: '2027-01-01T01:00:00Z',
        user: { login: 'judge-bot' }, author: { login: 'judge-bot' },
        body: `LGTM\n<!-- factory:judge {"verdict":"pass","issue":10,"commit":"${head10}","specRev":"r1"} -->`,
      }],
      files: [{ filename: 'slice-10.txt', status: 'added' }], mergeCommit: null,
    }];
    if (wt99) {
      prs.push({
        number: 98, issueNumber: 99, title: 'feat: slice #99', body: 'Closes #99\n',
        state: 'MERGED', merged_at: '2027-01-01T00:00:00Z',
        headRefOid: wt99.headOid, headRefName: 'work/issue-99', baseRefName: 'main',
        mergeCommit: { oid: mergedSha99 }, merge_commit_sha: mergedSha99,
      });
    }
    return {
      repo: REPO_SLUG, mergedSha, autoCloseOnMerge, failClosedPrsMessage, ghToken: FAKE_GH_TOKEN,
      issues: {
        '10': { number: 10, title: 'Slice 10', body: 'Spec-Rev: r1\n', state: 'open', labels: ['stage:merge-queue', 'rc:judge', 'P2'], author: { login: 'worker-bot' } },
        ...(wt99 ? { '99': { number: 99, title: 'Slice 99', body: 'Spec-Rev: r1\n', state: 'closed', labels: ['stage:done', 'P2'], author: { login: 'worker-bot' } } } : {}),
      },
      prs, blockedBy: { '10': [] }, commentsByIssue: {},
    };
  };

  const baseEnv = {
    ...process.env, HOME: tmpHome, GITHUB_TASK_DISPATCH_HOME: tmpHome, GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
    GITHUB_TASK_DISPATCH_GH_BIN: fakeGhBin, GITHUB_TASK_DISPATCH_GIT_BIN: fakeGitBin,
    PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
    FAKE_GH_STATE_FILE: stateFile, FAKE_GH_LOG_FILE: ghLogFile, FAKE_GIT_LOG_FILE: gitLogFile, FAKE_SLACK_LOG_FILE: slackLogFile,
  };
  delete baseEnv.GITHUB_TASK_DISPATCH_INSTALL_DIR;

  const readJsonl = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const branchExists = (branch) => {
    try { gitSync(primaryRepo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], gitEnv); return true; }
    catch (err) { return Boolean(err && false); }
  };

  const runCliBin = (cliArgs, scenario, { cwd = primaryRepo, extraEnv = {} } = {}) => {
    fs.writeFileSync(stateFile, JSON.stringify(scenario, null, 2));
    for (const f of [ghLogFile, gitLogFile, slackLogFile]) fs.writeFileSync(f, '');
    return new Promise((resolve, reject) => {
      execFile(
        process.execPath, ['--import', pathToFileURL(fetchStubFile).href, BIN_PATH, ...cliArgs],
        { cwd, env: { ...baseEnv, ...extraEnv }, encoding: 'utf8', maxBuffer: 25 * 1024 * 1024 },
        (err, stdout = '', stderr = '') => {
          if (err && err.code === 'ENOENT') { reject(err); return; }
          let data = null;
          try { data = JSON.parse(String(stdout || '').trim()); } catch { data = null; }
          resolve({
            status: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
            stdout: String(stdout || ''), stderr: String(stderr || ''), data,
            ghLogs: readJsonl(ghLogFile), gitLogs: readJsonl(gitLogFile), slackLogs: readJsonl(slackLogFile),
          });
        }
      );
    });
  };

  return {
    root, dataDir, worktreesRoot, baseSha, gitEnv, scopeKey, configPath, secretsPath, dbPath, cfg, primaryRepo, wt10, wt99,
    baseEnv, squashOntoOrigin, seedOccupancy, countOccupancy, makeScenario, branchExists, runCliBin,
  };
}

test('CLI flags, conflict docs, extracted module, and file-size budgets', () => {
  assert.equal(CLI_COMMANDS.length, 57);
  assert.equal(BOOLEAN_FLAGS.has('prune-worktree'), true, 'BOOLEAN_FLAGS must include prune-worktree');
  assert.equal(BOOLEAN_FLAGS.has('no-prune-worktree'), false, 'BOOLEAN_FLAGS must not include no-prune-worktree');
  assert.equal(BOOLEAN_FLAGS.has('delete-branches'), true, 'BOOLEAN_FLAGS must include delete-branches');

  const parsedNo = parseArgs(['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-prune-worktree']);
  assert.equal(parsedNo.flags['prune-worktree'], false);
  const parsedYes = parseArgs(['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--prune-worktree', '--delete-branches']);
  assert.equal(parsedYes.flags['prune-worktree'], true);
  assert.equal(parsedYes.flags['delete-branches'], true);

  assert.match(COMMAND_HELP['merge-queue'] || '', /prune-worktree/);
  assert.match(COMMAND_HELP['merge-queue'] || '', /delete-branches/);

  const skillText = fs.readFileSync(path.join(WORKTREE_ROOT, 'skills', 'dispatch-tasks', 'SKILL.md'), 'utf8');
  assert.match(skillText, /prune-worktree/);
  assert.match(skillText, /delete-branches/);

  const helperPath = path.join(WORKTREE_ROOT, 'src', 'cli', 'merge-queue-worktree.mjs');
  assert.equal(fs.existsSync(helperPath), true, 'Expected extracted module src/cli/merge-queue-worktree.mjs');

  const budgets = [
    ['src/cli/merge-queue.mjs', 800], ['src/cli/merge-queue-worktree.mjs', 800],
    ['src/cli/worktree-prune.mjs', 800], ['src/cli/worktree-prune-core.mjs', 800],
    ['src/shared/auto-merge-queue.mjs', 800], ['src/sidecar/daemon.mjs', 1040],
  ];
  for (const [rel, maxLines] of budgets) {
    const content = fs.readFileSync(path.join(WORKTREE_ROOT, rel), 'utf8');
    assert.ok(countFileLines(content) <= maxLines, `${rel} exceeded ${maxLines} lines`);
    assert.equal(content.includes(MIDDLE_DOT), false, `${rel} must not contain U+00B7`);
  }
  const hygiene = runStaticHygiene({ rootDir: WORKTREE_ROOT, files: budgets.map(([r]) => r) });
  assert.equal(hygiene.ok, true, JSON.stringify(hygiene.violations || hygiene));
});

test('E2E Option 1 default ON: prunes issue #10 worktree, preserves branch and unrelated worktree #99, appends Slack receipt', async (t) => {
  const ctx = createSandbox(t);
  const mergedSha = ctx.squashOntoOrigin('slice-10.txt', 'feat: squash merged #10');
  const res = await ctx.runCliBin(['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'], ctx.makeScenario({ mergedSha }));

  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.equal(res.data?.ok, true);
  assert.notEqual(res.data?.partial, true);
  assert.equal(fs.existsSync(ctx.wt10.path), false, 'Expected worktree #10 to be removed after merge+sync');
  assert.equal(ctx.branchExists(ctx.wt10.branch), true, 'Option 1 default must keep local branch work/issue-10');
  assert.equal(fs.existsSync(ctx.wt99.path), true, 'Unrelated worktree #99 must remain untouched');
  assert.equal(ctx.branchExists(ctx.wt99.branch), true);

  assert.ok(res.data?.worktreePrune && typeof res.data.worktreePrune === 'object', 'Expected data.worktreePrune object');
  assert.equal(res.data.worktreePrune.summary?.removed ?? res.data.worktreePrune.removed?.length, 1);
  assert.equal((res.data.worktreePrune.deletedBranches || []).length, 0);
  assert.equal(res.gitLogs.some((g) => g.args.includes('fetch')), false, 'merge-queue prune must not invoke git fetch');
  assert.equal(res.gitLogs.some((g) => g.args.includes('remove') && (g.args.includes('--force') || g.args.includes('-f'))), false);

  const post = res.slackLogs.find((e) => e.method === 'chat.postMessage');
  assert.ok(post, 'Expected Slack receipt');
  assert.match(post.body.text, /worktree/i);
});

test('E2E --delete-branches removes worktree #10 and CAS-deletes branch while keeping unrelated worktree #99', async (t) => {
  const ctx = createSandbox(t);
  const mergedSha = ctx.squashOntoOrigin('slice-10.txt', 'feat: squash merged #10');
  const res = await ctx.runCliBin(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--delete-branches'],
    ctx.makeScenario({ mergedSha })
  );
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.equal(res.data?.ok, true);
  assert.notEqual(res.data?.partial, true);
  assert.equal(fs.existsSync(ctx.wt10.path), false);
  assert.equal(ctx.branchExists(ctx.wt10.branch), false, 'Expected local branch work/issue-10 to be CAS-deleted');
  assert.equal(fs.existsSync(ctx.wt99.path), true, 'Unrelated worktree #99 must remain untouched');
  assert.equal(ctx.branchExists(ctx.wt99.branch), true);
  assert.ok(JSON.stringify(res.data?.worktreePrune || {}).includes('work/issue-10'));
});

test('E2E opt-out and conflict flags: --no-prune-worktree, --no-sync, and --no-prune-worktree --delete-branches', async (t) => {
  const ctxOptOut = createSandbox(t);
  const sha1 = ctxOptOut.squashOntoOrigin('slice-10.txt', 'feat: merged #10 opt-out');
  const resOptOut = await ctxOptOut.runCliBin(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-prune-worktree'],
    ctxOptOut.makeScenario({ mergedSha: sha1 })
  );
  assert.equal(resOptOut.status, 0, `${resOptOut.stdout}\n${resOptOut.stderr}`);
  assert.equal(fs.existsSync(ctxOptOut.wt10.path), true);
  assert.equal(ctxOptOut.branchExists(ctxOptOut.wt10.branch), true);
  assert.equal(resOptOut.data?.worktreePrune?.skipped, true);

  const ctxNoSync = createSandbox(t);
  const sha2 = ctxNoSync.squashOntoOrigin('slice-10.txt', 'feat: merged #10 no-sync');
  const resNoSync = await ctxNoSync.runCliBin(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-sync'],
    ctxNoSync.makeScenario({ mergedSha: sha2 })
  );
  assert.equal(resNoSync.status, 0, `${resNoSync.stdout}\n${resNoSync.stderr}`);
  assert.equal(fs.existsSync(ctxNoSync.wt10.path), true);
  assert.equal(resNoSync.data?.worktreePrune?.skipped, true);
  assert.equal(resNoSync.data?.worktreePrune?.reason, 'no_sync_flag');
  assert.equal(resNoSync.ghLogs.some((e) => e.stateParam === 'closed'), false);

  const ctxConflict = createSandbox(t);
  const sha3 = ctxConflict.squashOntoOrigin('slice-10.txt', 'feat: merged #10 conflict');
  const resConflict = await ctxConflict.runCliBin(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-prune-worktree', '--delete-branches'],
    ctxConflict.makeScenario({ mergedSha: sha3 })
  );
  assert.notEqual(resConflict.status, 0, 'Expected conflict failure for --no-prune-worktree --delete-branches');
  assert.equal(resConflict.ghLogs.some((e) => e.kind === 'pr_merge'), false, 'Must not merge PR on conflicting flags');
  assert.equal(fs.existsSync(ctxConflict.wt10.path), true);
});

test('E2E --dry-run has zero side effects and degrades planning failures into data.worktreePrunePlan', async (t) => {
  const ctx = createSandbox(t);
  const okDry = await ctx.runCliBin(['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--dry-run'], ctx.makeScenario({ mergedSha: 'c'.repeat(40) }));
  assert.equal(okDry.status, 0, `${okDry.stdout}\n${okDry.stderr}`);
  assert.equal(okDry.data?.ok, true);
  assert.equal(okDry.data?.dryRun, true);
  assert.ok(okDry.data?.worktreePrunePlan && typeof okDry.data.worktreePrunePlan === 'object', 'Expected data.worktreePrunePlan');
  assert.equal(fs.existsSync(ctx.wt10.path), true);
  assert.equal(ctx.branchExists(ctx.wt10.branch), true);
  assert.equal(okDry.ghLogs.some((e) => e.kind === 'pr_merge'), false);
  assert.equal(okDry.gitLogs.some((g) => g.args.includes('remove') || g.args.includes('update-ref')), false);

  const errDry = await ctx.runCliBin(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--dry-run'],
    ctx.makeScenario({ mergedSha: 'c'.repeat(40), failClosedPrsMessage: `boom ${FAKE_GH_TOKEN}` })
  );
  assert.equal(errDry.status, 0, `Planning failure must degrade in --dry-run: ${errDry.stdout}\n${errDry.stderr}`);
  assert.equal(errDry.data?.ok, true);
  assert.ok(errDry.data?.worktreePrunePlan && typeof errDry.data.worktreePrunePlan === 'object');
  assert.equal(JSON.stringify(errDry.data.worktreePrunePlan).includes(FAKE_GH_TOKEN), false, 'Secret must be redacted');
});

test('E2E non-fatal failure decoupling keeps ok=true, forbids partial=true, sends Slack receipt, and redacts secrets', async (t) => {
  const ctx = createSandbox(t);
  const mergedSha = ctx.squashOntoOrigin('slice-10.txt', 'feat: squash merged #10 fail-prune');
  const res = await ctx.runCliBin(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'],
    ctx.makeScenario({ mergedSha, failClosedPrsMessage: `closed PR list failed with ${FAKE_GH_TOKEN}` })
  );
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.equal(res.data?.ok, true);
  assert.notEqual(res.data?.partial, true, 'Prune error must never set partial: true');
  assert.equal(['SYNC_INSTALL_FAILED', 'PR_MERGE_FAILED', 'CHANNEL_NOTIFY_FAILED'].includes(res.data?.code), false);
  assert.equal(fs.existsSync(ctx.wt10.path), true);
  assert.equal(ctx.branchExists(ctx.wt10.branch), true);
  assert.ok(res.data?.worktreePrune && typeof res.data.worktreePrune === 'object');
  assert.equal(res.stdout.includes(FAKE_GH_TOKEN), false, 'CLI output must redact secrets');
  assert.equal(res.data?.notify?.ok, true, 'Slack receipt must still be delivered');
  const post = res.slackLogs.find((e) => e.method === 'chat.postMessage');
  assert.ok(post, 'Expected Slack receipt');
  assert.equal(post.body.text.includes(FAKE_GH_TOKEN), false, 'Slack receipt must redact secrets');
  assert.match(post.body.text, /worktree/i);
});

test('E2E safety guards preserve worktree without failing merge: occupancy, open issue, dirty dir, and cwd inside worktree', async (t) => {
  const cases = [
    { name: 'active worker_occupancy', expectedReason: 'skip-occupancy-active', setup: (ctx) => ctx.seedOccupancy(10), checkAfter: (ctx) => assert.equal(ctx.countOccupancy(10), 1, 'Must never force-delete worker_occupancy') },
    { name: 'issue stays open (no Closes #10)', expectedReason: 'skip-issue-open', scenarioOpts: { autoCloseOnMerge: false, prTitle: 'feat: slice (#10)', prBody: 'Spec-Rev: r1\n' } },
    { name: 'dirty worktree', expectedReason: 'skip-dirty', setup: (ctx) => fs.writeFileSync(path.join(ctx.wt10.path, 'dirty.tmp'), 'wip\n') },
    { name: 'cwd inside target worktree', expectedReason: 'skip-primary', runOpts: (ctx) => ({ cwd: ctx.wt10.path }) },
  ];
  for (const tc of cases) {
    await t.test(tc.name, async (st) => {
      const ctx = createSandbox(st);
      if (tc.setup) tc.setup(ctx);
      const mergedSha = ctx.squashOntoOrigin('slice-10.txt', `feat: squash #10 ${tc.name}`);
      const res = await ctx.runCliBin(
        ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'],
        ctx.makeScenario({ mergedSha, ...(tc.scenarioOpts || {}) }),
        tc.runOpts ? tc.runOpts(ctx) : {}
      );
      assert.equal(res.status, 0, `${tc.name}: ${res.stdout}\n${res.stderr}`);
      assert.equal(res.data?.ok, true, tc.name);
      assert.notEqual(res.data?.partial, true, tc.name);
      assert.equal(fs.existsSync(ctx.wt10.path), true, `${tc.name} must preserve worktree`);
      assert.equal(ctx.branchExists(ctx.wt10.branch), true, `${tc.name} must preserve branch`);
      assert.ok(JSON.stringify(res.data?.worktreePrune || {}).includes(tc.expectedReason), `${tc.name} expected ${tc.expectedReason}, got ${JSON.stringify(res.data?.worktreePrune)}`);
      if (tc.checkAfter) tc.checkAfter(ctx);
    });
  }
});

test('Passthrough configPath, db.dbPath, in-memory cfg, controlSub fallback, WAL busy_timeout, and auto-merge-queue boundary', async (t) => {
  await t.test('openReadOnlyDispatchDb sets PRAGMA busy_timeout >= 5000 on WAL db', (st) => {
    const walCtx = createSandbox(st, { journalMode: 'WAL', withWorktree10: false, withWorktree99: false });
    const ro = openReadOnlyDispatchDb(walCtx.dbPath);
    try {
      const busyTimeout = ro.conn.prepare('PRAGMA busy_timeout').get();
      assert.ok(Number(busyTimeout?.timeout ?? busyTimeout?.busy_timeout ?? 0) >= 5000, `Expected busy_timeout >= 5000, got ${JSON.stringify(busyTimeout)}`);
    } finally { ro.close(); }
  });

  await t.test('runMergeQueueCliCommand forwards db.dbPath, in-memory cfg, configPath, and controlSub fallback', async (st) => {
    const ptCtx = createSandbox(st, { withRepoAccount: false, slackBound: false, withWorktree99: false });
    const separateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mq-pt-')));
    st.after(() => fs.rmSync(separateDir, { recursive: true, force: true }));
    const customDbPath = path.join(separateDir, 'alt-dispatch.db');
    fs.copyFileSync(ptCtx.dbPath, customDbPath);
    ptCtx.seedOccupancy(10, customDbPath);
    const customConfigPath = path.join(separateDir, 'missing-config.json');
    const scenario = ptCtx.makeScenario({ mergedSha: ptCtx.squashOntoOrigin('slice-10.txt', 'feat: passthrough #10') });
    const execFn = async (bin, args = [], opts = {}) => {
      if (bin === 'gh' || String(bin).endsWith('/gh')) {
        let stdout = '';
        let stderr = '';
        const code = makeFakeGhHandler(args, scenario, { log: () => {}, saveState: () => {}, writeStdout: (s) => { stdout += s; }, writeStderr: (s) => { stderr += s; } });
        if (code !== 0) throw Object.assign(new Error(stderr || `gh exited ${code}`), { code, status: code, stdout, stderr });
        return { stdout, stderr };
      }
      return execFileAsync(bin, args, { cwd: opts?.cwd || ptCtx.primaryRepo, env: ptCtx.baseEnv, encoding: 'utf8' });
    };
    const altDb = new DispatchDb(customDbPath);
    try {
      const mqRes = await runMergeQueueCliCommand({
        db: altDb, cfg: ptCtx.cfg, configPath: customConfigPath,
        flags: { repo: REPO_SLUG, number: '10', notify: false },
        cwd: ptCtx.primaryRepo, env: ptCtx.baseEnv, execFn, secretsPath: ptCtx.secretsPath,
      });
      assert.equal(mqRes.ok, true, JSON.stringify(mqRes.data));
      assert.notEqual(mqRes.data?.partial, true);
      assert.equal(fs.existsSync(ptCtx.wt10.path), true, 'Must read occupancy from db.dbPath and keep worktree');
      assert.ok(JSON.stringify(mqRes.data?.worktreePrune || {}).includes('skip-occupancy-active'), `Expected skip-occupancy-active from alt db.dbPath, got ${JSON.stringify(mqRes.data?.worktreePrune)}`);
    } finally { altDb.close(); }
  });

  await t.test('runCli forwards configPath to merge-queue run', async (st) => {
    const cliCtx = createSandbox(st, { slackBound: false, withWorktree99: false });
    const altCfgDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mq-cfg-')));
    st.after(() => fs.rmSync(altCfgDir, { recursive: true, force: true }));
    const altCfgPath = path.join(altCfgDir, 'config.json');
    saveConfig(cliCtx.cfg, altCfgPath);
    fs.copyFileSync(cliCtx.dbPath, path.join(altCfgDir, 'dispatch.db'));
    fs.rmSync(cliCtx.configPath, { force: true });
    const cliScenario = cliCtx.makeScenario({ mergedSha: cliCtx.squashOntoOrigin('slice-10.txt', 'feat: runCli configPath #10') });
    fs.writeFileSync(path.join(cliCtx.root, 'gh-state.json'), JSON.stringify(cliScenario, null, 2));
    const emptyDataDir = path.join(altCfgDir, 'empty-data');
    fs.mkdirSync(emptyDataDir, { recursive: true });
    const cliEnv = { ...cliCtx.baseEnv, GITHUB_TASK_DISPATCH_DATA_DIR: emptyDataDir };
    const cliExecFn = async (bin, args = [], opts = {}) => {
      if (bin === 'gh' || String(bin).endsWith('/gh')) {
        let stdout = '';
        let stderr = '';
        const code = makeFakeGhHandler(args, cliScenario, { log: () => {}, saveState: () => {}, writeStdout: (s) => { stdout += s; }, writeStderr: (s) => { stderr += s; } });
        if (code !== 0) throw Object.assign(new Error(stderr || `gh exited ${code}`), { code, status: code, stdout, stderr });
        return { stdout, stderr };
      }
      return execFileAsync(bin, args, { cwd: opts?.cwd || cliCtx.primaryRepo, env: cliEnv, encoding: 'utf8' });
    };
    const cliRes = await runCli(
      ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-notify'],
      { cwd: cliCtx.primaryRepo, env: cliEnv, execFn: cliExecFn, configPath: altCfgPath, secretsPath: cliCtx.secretsPath }
    );
    assert.equal(cliRes.ok, true, JSON.stringify(cliRes.data));
    assert.equal(fs.existsSync(cliCtx.wt10.path), false, 'runCli must forward configPath to merge-queue and prune worktree #10');
  });

  await t.test('auto-merge-queue (sync: false) never triggers build/install/prune or partial: true alert', async (st) => {
    const amqCtx = createSandbox(st, { slackBound: true, withWorktree99: false });
    const amqScenario = amqCtx.makeScenario({ mergedSha: amqCtx.squashOntoOrigin('slice-10.txt', 'feat: auto-merge #10') });
    const amqCalls = [];
    const amqExec = async (bin, args = []) => {
      const line = `${bin} ${args.join(' ')}`;
      amqCalls.push(line);
      if (/(^|\/)(npm|npx)$/.test(String(bin)) || line.includes('install-local.mjs') || /\bgit\b.*\bpull\b/.test(line)) {
        throw new Error(`Unexpected sync/install call during auto-merge: ${line}`);
      }
      let stdout = '';
      let stderr = '';
      const code = makeFakeGhHandler(args, amqScenario, { log: () => {}, saveState: () => {}, writeStdout: (s) => { stdout += s; }, writeStderr: (s) => { stderr += s; } });
      if (code !== 0) throw Object.assign(new Error(stderr || `gh exited ${code}`), { code, status: code, stdout, stderr });
      return { stdout, stderr };
    };
    const amqCfg = structuredClone(amqCtx.cfg);
    amqCfg.repos[0].approvalMode = 'full-auto';
    amqCfg.repos[0].autoMergeQueue = { enabled: true };
    const amqDb = new DispatchDb(amqCtx.dbPath);
    try {
      const tickRes = await evaluateAutoMergeQueueForRepo(amqDb, amqCfg, amqCfg.repos[0], {
        nowMs: NOW_BASE, env: amqCtx.baseEnv, execFn: amqExec, secretsPath: amqCtx.secretsPath,
        fetchFn: async () => new Response(JSON.stringify({ ok: true, channel: SLACK_CHANNEL_ID, ts: '1700000009.000900' }), { status: 200, headers: { 'content-type': 'application/json' } }),
        allRepoItems: [{ number: 10, kind: 'issue', state: 'open', labels: ['stage:merge-queue', 'P2'], title: 'Slice 10', body: 'Spec-Rev: r1\n', scope_key: amqCtx.scopeKey, repo: REPO_SLUG }],
      });
      assert.equal(tickRes.merged, 1, JSON.stringify(tickRes));
      const kv = amqDb.getKv(AUTO_MERGE_QUEUE_STATE_KV, {});
      assert.equal(Object.values(kv).some((e) => e?.partial === true), false, `Auto-merge must never record partial: true: ${JSON.stringify(kv)}`);
      assert.equal(fs.existsSync(amqCtx.wt10.path), true, 'Auto-merge (sync: false) must leave worktree untouched');
      assert.equal(amqCalls.some((c) => c.includes('state=closed')), false, 'Auto-merge must not scan closed PRs for prune');
    } finally { amqDb.close(); }
  });
});

test('Regression (Judge #1): runCli unifies config/db resolution across dual-dir, configPath-only, same-dir, no-occupancy, and unknown occupancy', async (t) => {
  const buildExecFn = (ctx, scenario, envForGit) => async (bin, args = [], opts = {}) => {
    if (bin === 'gh' || String(bin).endsWith('/gh')) {
      let stdout = '';
      let stderr = '';
      const code = makeFakeGhHandler(args, scenario, {
        log: () => {}, saveState: () => {},
        writeStdout: (s) => { stdout += s; }, writeStderr: (s) => { stderr += s; },
      });
      if (code !== 0) throw Object.assign(new Error(stderr || `gh exited ${code}`), { code, status: code, stdout, stderr });
      return { stdout, stderr };
    }
    return execFileAsync(bin, args, { cwd: opts?.cwd || ctx.primaryRepo, env: envForGit, encoding: 'utf8' });
  };

  for (const mode of ['dual_env_and_config', 'dual_config_only_no_data_dir', 'same_dir_occupied', 'dual_no_occupancy_control']) {
    await t.test(mode, async (st) => {
      const ctx = createSandbox(st, { slackBound: false });
      const dirA = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mq-dirA-')));
      st.after(() => fs.rmSync(dirA, { recursive: true, force: true }));
      const prevProcessDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      process.env.GITHUB_TASK_DISPATCH_DATA_DIR = mode === 'same_dir_occupied' ? ctx.dataDir : dirA;
      st.after(() => {
        if (prevProcessDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
        else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevProcessDataDir;
      });

      const shouldOccupy = mode !== 'dual_no_occupancy_control';
      if (shouldOccupy) ctx.seedOccupancy(10);
      const mergedSha = ctx.squashOntoOrigin('slice-10.txt', `feat: ${mode} #10`);
      const scenario = ctx.makeScenario({ mergedSha });

      const envForRun = mode === 'dual_config_only_no_data_dir'
        ? (() => { const e = { ...ctx.baseEnv }; delete e.GITHUB_TASK_DISPATCH_DATA_DIR; return e; })()
        : ctx.baseEnv;
      const res = await runCli(
        ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-notify'],
        { cwd: ctx.primaryRepo, env: envForRun, execFn: buildExecFn(ctx, scenario, envForRun), configPath: ctx.configPath, secretsPath: ctx.secretsPath }
      );

      assert.equal(res.ok, true, JSON.stringify(res.data));
      assert.equal(res.exitCode, 0);
      assert.notEqual(res.data?.partial, true);
      if (mode !== 'same_dir_occupied') {
        assert.equal(fs.existsSync(path.join(dirA, 'dispatch.db')), false, `${mode} must never create dispatch.db in ambient dirA`);
      }
      assert.equal(fs.existsSync(ctx.wt99.path), true, 'Unrelated #99 worktree must stay untouched');
      assert.equal(ctx.branchExists(ctx.wt99.branch), true);

      if (shouldOccupy) {
        assert.equal(fs.existsSync(ctx.wt10.path), true, `${mode} must preserve occupied #10 worktree`);
        assert.equal(ctx.branchExists(ctx.wt10.branch), true, `${mode} must preserve occupied #10 branch`);
        assert.equal(ctx.countOccupancy(10), 1, `${mode} must preserve #10 occupancy row`);
        assert.ok(JSON.stringify(res.data?.worktreePrune || {}).includes('skip-occupancy-active'), JSON.stringify(res.data?.worktreePrune));
      } else {
        assert.equal(fs.existsSync(ctx.wt10.path), false, 'Control without occupancy must remove #10 worktree');
        assert.equal(ctx.branchExists(ctx.wt10.branch), true, 'Option 1 default keeps local branch');
        assert.equal(ctx.countOccupancy(10), 0);
        assert.equal(res.data?.worktreePrune?.summary?.removed, 1);
      }
    });
  }

  await t.test('skips prune safely when occupancy cannot be confirmed (missing DB or :memory: db)', async (st) => {
    const missingCtx = createSandbox(st, { slackBound: false, withWorktree99: false });
    fs.rmSync(missingCtx.dbPath, { force: true });
    const mergedSha1 = missingCtx.squashOntoOrigin('slice-10.txt', 'feat: missing db #10');
    const missingRes = await missingCtx.runCliBin(
      ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-notify'],
      missingCtx.makeScenario({ mergedSha: mergedSha1 })
    );
    assert.equal(missingRes.status, 0, `${missingRes.stdout}\n${missingRes.stderr}`);
    assert.equal(missingRes.data?.ok, true);
    assert.equal(fs.existsSync(missingCtx.wt10.path), true, 'Missing pre-existing DB must skip prune safely');
    assert.equal(missingCtx.branchExists(missingCtx.wt10.branch), true);
    assert.equal(missingRes.data?.worktreePrune?.skipped, true);
    assert.equal(missingRes.data?.worktreePrune?.reason, 'dispatch_db_not_found');

    const memCtx = createSandbox(st, { slackBound: false, withWorktree99: false });
    const mergedSha2 = memCtx.squashOntoOrigin('slice-10.txt', 'feat: mem db #10');
    const memScenario = memCtx.makeScenario({ mergedSha: mergedSha2 });
    const memDb = new DispatchDb(':memory:');
    try {
      const memRes = await runMergeQueueCliCommand({
        db: memDb, cfg: memCtx.cfg, configPath: memCtx.configPath,
        flags: { repo: REPO_SLUG, number: '10', notify: false },
        cwd: memCtx.primaryRepo, env: memCtx.baseEnv, execFn: buildExecFn(memCtx, memScenario, memCtx.baseEnv), secretsPath: memCtx.secretsPath,
      });
      assert.equal(memRes.ok, true, JSON.stringify(memRes.data));
      assert.equal(fs.existsSync(memCtx.wt10.path), true, 'In-memory injected DB must skip disk prune safely');
      assert.equal(memRes.data?.worktreePrune?.skipped, true);
      assert.equal(memRes.data?.worktreePrune?.reason, 'in_memory_db_unsupported');
    } finally { memDb.close(); }
  });
});

test('Regression (Judge #2): real bin --dry-run has zero DB writes across missing DB, DELETE DB, and WAL DB', async (t) => {
  await t.test('missing dispatch.db stays absent and reports reason in worktreePrunePlan', async (st) => {
    const ctx = createSandbox(st, { slackBound: false, withWorktree99: false });
    fs.rmSync(ctx.dbPath, { force: true });
    fs.rmSync(`${ctx.dbPath}-wal`, { force: true });
    fs.rmSync(`${ctx.dbPath}-shm`, { force: true });

    const res = await ctx.runCliBin(
      ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--dry-run', '--no-notify'],
      ctx.makeScenario({ mergedSha: 'c'.repeat(40) })
    );
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.equal(res.data?.ok, true);
    assert.equal(res.data?.dryRun, true);
    assert.equal(fs.existsSync(ctx.dbPath), false, 'Real bin --dry-run must not create dispatch.db');
    assert.equal(fs.existsSync(`${ctx.dbPath}-wal`), false);
    assert.equal(fs.existsSync(`${ctx.dbPath}-shm`), false);
    assert.equal(res.data?.worktreePrunePlan?.skipped, true);
    assert.equal(res.data?.worktreePrunePlan?.reason, 'dispatch_db_not_found');
    assert.match(String(res.data?.worktreePrunePlan?.detail || ''), /not found/i);
    assert.equal(fs.existsSync(ctx.wt10.path), true);
  });

  for (const journalMode of ['DELETE', 'WAL']) {
    await t.test(`existing ${journalMode} dispatch.db is byte-identical after real bin --dry-run`, async (st) => {
      const ctx = createSandbox(st, { slackBound: false, withWorktree99: false, journalMode });
      const beforeBytes = fs.readFileSync(ctx.dbPath);

      const res = await ctx.runCliBin(
        ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--dry-run', '--no-notify'],
        ctx.makeScenario({ mergedSha: 'c'.repeat(40) })
      );
      assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
      assert.equal(res.data?.ok, true);
      assert.equal(res.data?.dryRun, true);
      assert.equal(Buffer.compare(fs.readFileSync(ctx.dbPath), beforeBytes), 0, `${journalMode} DB bytes must remain identical`);
      if (journalMode === 'DELETE') {
        assert.equal(fs.existsSync(`${ctx.dbPath}-wal`), false, 'DELETE DB must not gain -wal');
        assert.equal(fs.existsSync(`${ctx.dbPath}-shm`), false, 'DELETE DB must not gain -shm');
      }
      assert.ok(res.data?.worktreePrunePlan && typeof res.data.worktreePrunePlan === 'object');
      assert.equal(res.data.worktreePrunePlan.dryRun, true);
    });
  }
});

test('Regression (Judge #3): mixed prune outcomes (removed + skip-dirty / removed + redacted failed) appear in Slack receipt while keeping #99', async (t) => {
  const addSensorWorktree10 = (ctx) => {
    const sensorDir = path.join(ctx.worktreesRoot, 'sensor-issue-10');
    const branch = 'sensor/issue-10';
    gitSync(ctx.primaryRepo, ['worktree', 'add', '-b', branch, sensorDir, ctx.baseSha], ctx.gitEnv);
    return { path: fs.realpathSync(sensorDir), branch };
  };

  await t.test('work/issue-10 removed + sensor/issue-10 skip-dirty', async (st) => {
    const ctx = createSandbox(st);
    const sensorWt = addSensorWorktree10(ctx);
    fs.writeFileSync(path.join(sensorWt.path, 'untracked.tmp'), 'keep me\n');
    const mergedSha = ctx.squashOntoOrigin('slice-10.txt', 'feat: mixed skip-dirty #10');
    const res = await ctx.runCliBin(['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'], ctx.makeScenario({ mergedSha }));

    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.equal(res.data?.ok, true);
    assert.notEqual(res.data?.partial, true);
    assert.equal(fs.existsSync(ctx.wt10.path), false, 'Clean work/issue-10 must be removed');
    assert.equal(fs.existsSync(sensorWt.path), true, 'Dirty sensor/issue-10 must be preserved');
    assert.equal(fs.existsSync(ctx.wt99.path), true, 'Unrelated #99 must be preserved');
    assert.equal(res.data?.worktreePrune?.summary?.removed, 1);
    assert.equal(res.data?.worktreePrune?.skipped?.some((s) => s.branch === 'sensor/issue-10' && s.reason === 'skip-dirty'), true);

    const post = res.slackLogs.find((e) => e.method === 'chat.postMessage');
    assert.ok(post, 'Expected Slack receipt');
    assert.match(post.body.text, /已移除 1 个（保留本地分支）/);
    assert.match(post.body.text, /已跳过 1 个/);
    assert.match(post.body.text, /sensor\/issue-10: skip-dirty/);
  });

  await t.test('work/issue-10 removed + sensor/issue-10 simulated remove failure with redacted secret', async (st) => {
    const ctx = createSandbox(st);
    const sensorWt = addSensorWorktree10(ctx);
    const failGitBin = path.join(ctx.root, 'bin', 'git-fail-sensor');
    fs.writeFileSync(failGitBin, `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
if (process.env.FAKE_GIT_LOG_FILE) fs.appendFileSync(process.env.FAKE_GIT_LOG_FILE, JSON.stringify({ args }) + '\\n');
if (args[0] === 'worktree' && args[1] === 'remove' && args.some((a) => a.includes('sensor-issue-10'))) {
  process.stderr.write('simulated remove failure token=${FAKE_GH_TOKEN}\\n');
  process.exit(1);
}
process.exit(spawnSync(${JSON.stringify(REAL_GIT)}, args, { stdio: 'inherit', env: process.env }).status ?? 1);
`, { mode: 0o755 });

    const mergedSha = ctx.squashOntoOrigin('slice-10.txt', 'feat: mixed failed #10');
    const res = await ctx.runCliBin(
      ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'],
      ctx.makeScenario({ mergedSha }),
      { extraEnv: { GITHUB_TASK_DISPATCH_GIT_BIN: failGitBin } }
    );

    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.equal(res.data?.ok, true);
    assert.notEqual(res.data?.partial, true);
    assert.equal(fs.existsSync(ctx.wt10.path), false, 'Clean work/issue-10 must be removed');
    assert.equal(fs.existsSync(sensorWt.path), true, 'Failed sensor/issue-10 must remain on disk');
    assert.equal(fs.existsSync(ctx.wt99.path), true, 'Unrelated #99 must be preserved');
    assert.equal(res.data?.worktreePrune?.summary?.removed, 1);
    assert.equal(res.data?.worktreePrune?.summary?.failed, 1);
    assert.equal(res.stdout.includes(FAKE_GH_TOKEN), false, 'CLI output must redact secrets');

    const post = res.slackLogs.find((e) => e.method === 'chat.postMessage');
    assert.ok(post, 'Expected Slack receipt');
    assert.equal(post.body.text.includes(FAKE_GH_TOKEN), false, 'Slack receipt must redact secrets');
    assert.match(post.body.text, /已移除 1 个（保留本地分支）/);
    assert.match(post.body.text, /失败 1 个 \(non-fatal:/);
    assert.match(post.body.text, /sensor\/issue-10/);
  });
});
