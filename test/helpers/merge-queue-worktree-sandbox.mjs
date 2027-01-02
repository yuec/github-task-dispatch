import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setChannelSecret } from '../../src/shared/channels/secret-store.mjs';
import { createDefaultConfig, saveConfig } from '../../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../../src/shared/db.mjs';
import { resolveGitBin } from '../../src/shared/paths.mjs';

export const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const WORKTREE_ROOT = path.resolve(__dirname, '..', '..');
export const BIN_PATH = path.join(WORKTREE_ROOT, 'bin', 'dispatch.mjs');
export const REAL_GIT = resolveGitBin();

export const REPO_SLUG = 'acme/github-task-dispatch';
export const CONTROL_SUB_ID = 'sub:acme__github-task-dispatch:control';
export const JUDGE_SUB_ID = 'sub:acme__github-task-dispatch:judge';
export const SLACK_CHANNEL_ID = 'C12345CTRL';
export const SLACK_THREAD_TS = '1700000001.000100';
export const FAKE_GH_TOKEN = 'fake-gh-cli-token-secret-472';
export const FAKE_SLACK_TOKEN = 'xoxb-fake-mq-wt-token';
export const MIDDLE_DOT = '\u00b7';
export const NOW_BASE = Date.now();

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

export function gitSync(cwd, args, env = process.env) {
  return execFileSync(REAL_GIT, args, {
    cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

export function makeFakeGhHandler(args, state, io) {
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

/**
 * Create an isolated git + SQLite + fake gh/Slack sandbox for merge-queue worktree tests.
 */
export function createSandbox(t, {
  withWorktree10 = true,
  withWorktree99 = true,
  slackBound = true,
  withRepoAccount = true,
  withControlAccount = true,
  journalMode = 'DELETE',
} = {}) {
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
if (process.env.FAKE_GIT_LOG_FILE) {
  fs.appendFileSync(process.env.FAKE_GIT_LOG_FILE, JSON.stringify({
    args,
    optionalLocks: process.env.GIT_OPTIONAL_LOCKS ?? null,
  }) + '\\n');
}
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
      id: CONTROL_SUB_ID, repo: REPO_SLUG, scopeKey, role: 'control', name: 'Control',
      ...(withControlAccount ? { githubAccountId: 'judge-acct' } : {}), enabled: true,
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
    catch { return false; }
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
