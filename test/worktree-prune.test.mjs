import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BOOLEAN_FLAGS, CLI_COMMANDS, parseArgs } from '../src/cli/commands.mjs';
import { COMMAND_HELP } from '../src/cli/help.mjs';
import { runCli } from '../src/cli/run-cli.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { initV8Schema } from '../src/shared/db/schema.mjs';
import { resolveGitBin } from '../src/shared/paths.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
const REAL_GIT = resolveGitBin();

const REPO_SLUG = 'acme/sample-repo';
const SCOPE_KEY = 'github.com|default|acme/sample-repo';
const OTHER_SCOPE_KEY = 'github.com|ghacct:other|acme/sample-repo';
const ORIGIN_URL = `https://github.com/${REPO_SLUG}.git`;
const FIXED_NOW = Date.now();
const EXPECTED_RESULT_KEYS = [
  'ok',
  'dryRun',
  'repo',
  'scopeKey',
  'localPath',
  'filterIssue',
  'total',
  'removed',
  'skipped',
  'failed',
  'stalePruned',
  'stalePruneSkippedReason',
  'deletedBranches',
  'plannedBranchDeletes',
  'removedParentDirs',
  'reasonCounts',
  'summary',
  'items',
];

function realIfExists(p) {
  try {
    return fs.realpathSync(p);
  } catch (err) {
    return err?.code === 'ENOENT' ? path.resolve(p) : path.resolve(p);
  }
}

function gitSync(cwd, args, extraEnv = {}) {
  return execFileSync(REAL_GIT, args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      ...extraEnv,
    },
    encoding: 'utf8',
  }).trim();
}

function seedV8Db(dbPath, { items = [], occupancies = [], journalMode = 'DELETE' } = {}) {
  const conn = new DatabaseSync(dbPath);
  try {
    conn.exec(`PRAGMA journal_mode = ${journalMode}`);
    initV8Schema(conn);
    conn.exec('PRAGMA user_version = 8');
    const insItem = conn.prepare(`
      INSERT INTO repo_items (
        scope_key, git_host, account_id, repo, number, kind, title, body, state,
        active_leases_json, updated_at_iso, updated_at_ms, synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const it of items) {
      insItem.run(
        it.scopeKey || SCOPE_KEY,
        it.gitHost || 'github.com',
        it.accountId || 'default',
        it.repo || REPO_SLUG,
        it.number,
        it.kind || 'issue',
        it.title || `Issue ${it.number}`,
        it.body || '',
        it.state || 'closed',
        JSON.stringify(it.activeLeases || {}),
        it.updatedAtIso || '2026-12-01T00:00:00Z',
        it.updatedAtMs || FIXED_NOW - 60_000,
        it.syncedAt || FIXED_NOW - 60_000
      );
    }
    const insOcc = conn.prepare(`
      INSERT INTO worker_occupancy (
        member_id, subscription_id, scope_key, git_host, account_id, repo, number,
        slot, unit, acquired_at, expires_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const occ of occupancies) {
      insOcc.run(
        occ.memberId || 'Worker-A',
        occ.subscriptionId || 'sub:acme__sample-repo:worker',
        occ.scopeKey || SCOPE_KEY,
        occ.gitHost || 'github.com',
        occ.accountId || 'default',
        occ.repo || REPO_SLUG,
        occ.number,
        occ.slot || 'default',
        occ.unit || 'Worker-A',
        occ.acquiredAt ?? FIXED_NOW - 60_000,
        occ.expiresAt ?? FIXED_NOW + 30 * 60_000,
        occ.status || 'busy'
      );
    }
  } finally {
    conn.close();
  }
}

function makeSandbox(t, { withPrimaryNodeModules = true, originUrl = ORIGIN_URL, journalMode = 'DELETE' } = {}) {
  const baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-wt-prune-')));
  t.after(() => {
    try {
      fs.chmodSync(path.join(baseDir, 'data'), 0o755);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  const dataDir = path.join(baseDir, 'data');
  const primaryDir = path.join(baseDir, 'sample-repo');
  const worktreesRoot = path.join(baseDir, 'sample-repo-worktrees');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(primaryDir, { recursive: true });
  fs.mkdirSync(worktreesRoot, { recursive: true });

  gitSync(primaryDir, ['init', '-b', 'main']);
  gitSync(primaryDir, ['config', 'user.name', 'Test Bot']);
  gitSync(primaryDir, ['config', 'user.email', 'test-bot@example.invalid']);
  gitSync(primaryDir, ['remote', 'add', 'origin', originUrl]);
  fs.writeFileSync(path.join(primaryDir, '.gitignore'), 'node_modules/\n', 'utf8');
  fs.writeFileSync(path.join(primaryDir, 'README.md'), 'init\n', 'utf8');
  fs.writeFileSync(path.join(primaryDir, 'tracked.txt'), 'v1\n', 'utf8');
  if (withPrimaryNodeModules) {
    fs.mkdirSync(path.join(primaryDir, 'node_modules', 'fake-pkg'), { recursive: true });
    fs.writeFileSync(path.join(primaryDir, 'node_modules', 'fake-pkg', 'index.js'), 'module.exports = 42;\n', 'utf8');
  }
  gitSync(primaryDir, ['add', '.gitignore', 'README.md', 'tracked.txt']);
  gitSync(primaryDir, ['commit', '-m', 'init']);
  const baseSha = gitSync(primaryDir, ['rev-parse', 'HEAD']);
  gitSync(primaryDir, ['update-ref', 'refs/remotes/origin/main', baseSha]);

  const configPath = path.join(dataDir, 'config.json');
  const secretsPath = path.join(dataDir, 'secrets.json');
  const dbPath = path.join(dataDir, 'dispatch.db');
  const cfg = createDefaultConfig();
  cfg.repos = [
    {
      id: 'repo:acme/sample-repo',
      repo: REPO_SLUG,
      scopeKey: SCOPE_KEY,
      gitHost: 'github.com',
      accountId: 'default',
      alias: 'sample-repo',
      localPath: primaryDir,
      enabled: true,
    },
  ];
  saveConfig(cfg, configPath);
  seedV8Db(dbPath, { journalMode });

  function makeEnv(extra = {}) {
    const clean = { ...process.env };
    delete clean.PLUGIN_DATA;
    delete clean.ANTIGRAVITY_CONVERSATION_ID;
    delete clean.GTD_CONVERSATION_ID;
    return {
      ...clean,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_GH_BIN: '/nonexistent/gh',
      GITHUB_TASK_DISPATCH_GIT_BIN: REAL_GIT,
      ...extra,
    };
  }

  function addWorktree({ dir, branch, baseRef = 'refs/remotes/origin/main', commitFile = '', commitBody = 'x\n', detach = false }) {
    const fullPath = path.isAbsolute(dir) ? dir : path.join(worktreesRoot, dir);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    if (detach) {
      gitSync(primaryDir, ['worktree', 'add', '--detach', fullPath, baseRef]);
    } else {
      gitSync(primaryDir, ['worktree', 'add', '-b', branch, fullPath, baseRef]);
    }
    gitSync(fullPath, ['config', 'user.name', 'Test Bot']);
    gitSync(fullPath, ['config', 'user.email', 'test-bot@example.invalid']);
    if (commitFile) {
      const target = path.join(fullPath, commitFile);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, commitBody, 'utf8');
      gitSync(fullPath, ['add', commitFile]);
      gitSync(fullPath, ['commit', '-m', `feat: ${commitFile}`]);
    }
    const headOid = gitSync(fullPath, ['rev-parse', 'HEAD']);
    const realPath = fs.realpathSync(fullPath);
    const gitDir = path.resolve(realPath, gitSync(realPath, ['rev-parse', '--git-dir']));
    return { path: realPath, rawPath: fullPath, parentDir: path.dirname(realPath), branch, headOid, gitDir };
  }

  function mergeIntoOriginMain(branch, message = `merge ${branch}`) {
    gitSync(primaryDir, ['reset', '--hard', 'refs/remotes/origin/main']);
    gitSync(primaryDir, ['merge', '--no-ff', '-m', message, branch]);
    const sha = gitSync(primaryDir, ['rev-parse', 'HEAD']);
    gitSync(primaryDir, ['update-ref', 'refs/remotes/origin/main', sha]);
    return sha;
  }

  function createSquashCommitOnOriginMain(fileName, content, message) {
    const prev = gitSync(primaryDir, ['rev-parse', 'refs/remotes/origin/main']);
    const tmpWt = path.join(baseDir, `_squash_${Date.now()}_${Math.random().toString(16).slice(2)}`);
    gitSync(primaryDir, ['worktree', 'add', '--detach', tmpWt, prev]);
    try {
      fs.writeFileSync(path.join(tmpWt, fileName), content, 'utf8');
      gitSync(tmpWt, ['add', fileName]);
      gitSync(tmpWt, ['commit', '-m', message]);
      const squashSha = gitSync(tmpWt, ['rev-parse', 'HEAD']);
      gitSync(primaryDir, ['update-ref', 'refs/remotes/origin/main', squashSha]);
      return squashSha;
    } finally {
      gitSync(primaryDir, ['worktree', 'remove', tmpWt]);
    }
  }

  function createFakeExec(ghState = {}, { onCommentsFetched = null, onBeforeGit = null, gitOverride = null } = {}) {
    const ghLog = [];
    const gitLog = [];
    const respondApi = (status, data, includeHeaders) => {
      const body = JSON.stringify(data);
      return {
        stdout: includeHeaders
          ? `HTTP/2.0 ${status} Status\nContent-Type: application/json; charset=utf-8\n\n${body}`
          : `${body}\n`,
        stderr: '',
      };
    };
    const paginate = (items, page, perPage, truncateFlag) => {
      if (truncateFlag) {
        if (page > 100) throw new Error('Pagination guard exceeded 100 pages');
        return Array.from({ length: perPage }, (_, idx) => ({
          number: 10_000 + (page - 1) * perPage + idx,
          state: 'open',
          title: `Stub ${page}-${idx}`,
          body: '',
          head: { ref: `stub/p${page}-${idx}`, sha: '0'.repeat(40) },
          base: { ref: 'main' },
        }));
      }
      const start = (page - 1) * perPage;
      return items.slice(start, start + perPage);
    };

    const execFn = async (bin, args = [], opts = {}) => {
      const base = path.basename(String(bin || ''));
      if (base === 'gh') {
        if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' };
        if (args[0] === 'api') {
          const includeHeaders = args.includes('-i') || args.includes('--include');
          const mIdx = args.indexOf('-X') >= 0 ? args.indexOf('-X') : args.indexOf('--method');
          const method = mIdx >= 0 ? String(args[mIdx + 1] || 'GET').toUpperCase() : 'GET';
          const endpoint = args.find((a) => String(a).startsWith('/repos/')) || '';
          ghLog.push({ method, endpoint, args: [...args] });
          if (method !== 'GET') {
            throw new Error(`Unexpected mutating gh api call: ${method} ${endpoint}`);
          }
          const urlObj = new URL(endpoint, 'https://api.github.com');
          const page = Number(urlObj.searchParams.get('page') || '1');
          const perPage = Number(urlObj.searchParams.get('per_page') || '100');
          const stateParam = urlObj.searchParams.get('state') || '';
          const pathname = urlObj.pathname;

          if (pathname === `/repos/${REPO_SLUG}/pulls` && stateParam === 'open') {
            return respondApi(200, paginate(ghState.openPrs || [], page, perPage, ghState.truncateOpenPrs), includeHeaders);
          }
          if (pathname === `/repos/${REPO_SLUG}/pulls` && stateParam === 'closed') {
            return respondApi(200, paginate(ghState.closedPrs || [], page, perPage, ghState.truncateClosedPrs), includeHeaders);
          }
          if (pathname === `/repos/${REPO_SLUG}/issues` && stateParam === 'open') {
            return respondApi(200, paginate(ghState.openIssues || [], page, perPage, ghState.truncateOpenIssues), includeHeaders);
          }
          if (pathname === `/repos/${REPO_SLUG}/issues` && stateParam === 'closed') {
            return respondApi(200, paginate(ghState.closedIssues || [], page, perPage, false), includeHeaders);
          }
          const commentsMatch = pathname.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/);
          if (commentsMatch) {
            const num = Number(commentsMatch[1]);
            if (ghState.failCommentsNumbers?.includes(num)) {
              const err = new Error(`HTTP 502 fetching comments for #${num}`);
              err.stdout = includeHeaders ? 'HTTP/2.0 502 Bad Gateway\n\n{"message":"bad gateway"}' : '';
              throw err;
            }
            const list = ghState.commentsByNumber?.[num] || [];
            const res = respondApi(200, paginate(list, page, perPage, false), includeHeaders);
            if (typeof onCommentsFetched === 'function') onCommentsFetched(num, page);
            return res;
          }
          const issueMatch = pathname.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/);
          if (issueMatch) {
            const num = Number(issueMatch[1]);
            if (ghState.failIssueNumbers?.includes(num)) {
              const err = new Error(`HTTP 500 fetching issue #${num}`);
              err.stdout = includeHeaders ? 'HTTP/2.0 500 Error\n\n{"message":"boom"}' : '';
              throw err;
            }
            const entry = ghState.issueByNumber?.[num];
            if (!entry) {
              const err = new Error(`HTTP 404 issue #${num}`);
              err.stdout = includeHeaders ? 'HTTP/2.0 404 Not Found\n\n{"message":"Not Found"}' : '';
              throw err;
            }
            return respondApi(200, entry, includeHeaders);
          }
          throw new Error(`Unhandled fake gh endpoint: ${endpoint}`);
        }
        throw new Error(`Unhandled fake gh args: ${args.join(' ')}`);
      }
      if (base === 'git') {
        gitLog.push({ args: [...args], cwd: opts.cwd || '' });
        if (typeof onBeforeGit === 'function') await onBeforeGit(args, opts);
        if (typeof gitOverride === 'function') {
          const override = await gitOverride(args, opts);
          if (override !== undefined) return override;
        }
        return execFileAsync(REAL_GIT, args, opts);
      }
      return execFileAsync(bin, args, opts);
    };

    return { execFn, ghLog, gitLog };
  }

  return {
    baseDir,
    dataDir,
    dbPath,
    configPath,
    secretsPath,
    primaryDir,
    worktreesRoot,
    baseSha,
    makeEnv,
    addWorktree,
    mergeIntoOriginMain,
    createSquashCommitOnOriginMain,
    createFakeExec,
  };
}

function writeFakeGhBin(baseDir, stateFile) {
  const fakeDir = path.join(baseDir, 'fake-bin');
  fs.mkdirSync(fakeDir, { recursive: true });
  const ghPath = path.join(fakeDir, 'gh');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('gh version 2.65.0\\n'); process.exit(0); }
if (args[0] === 'api') {
  const inc = args.includes('-i') || args.includes('--include');
  const endpoint = args.find((a) => a.startsWith('/repos/')) || '';
  const url = new URL(endpoint, 'https://api.github.com');
  const p = url.pathname;
  const st = url.searchParams.get('state') || '';
  let data = [];
  if (p.endsWith('/pulls') && st === 'open') data = state.openPrs || [];
  else if (p.endsWith('/pulls') && st === 'closed') data = state.closedPrs || [];
  else if (p.endsWith('/issues') && st === 'open') data = state.openIssues || [];
  else if (p.endsWith('/issues') && st === 'closed') data = state.closedIssues || [];
  else if (/\\/issues\\/(\\d+)\\/comments$/.test(p)) {
    const n = Number(RegExp.$1);
    data = (state.commentsByNumber || {})[n] || [];
  } else if (/\\/issues\\/(\\d+)$/.test(p)) {
    const n = Number(RegExp.$1);
    const it = (state.issueByNumber || {})[n];
    if (!it) { process.stderr.write('404\\n'); process.exit(1); }
    data = it;
  }
  const body = JSON.stringify(data);
  process.stdout.write(inc ? 'HTTP/2.0 200 OK\\nContent-Type: application/json\\n\\n' + body : body + '\\n');
  process.exit(0);
}
process.exit(1);
`;
  fs.writeFileSync(ghPath, script, { encoding: 'utf8', mode: 0o755 });
  return ghPath;
}

function findItemByBranch(items, branch) {
  return (items || []).find((it) => it?.branch === branch);
}

function findItemByPath(items, wtPath) {
  const target = realIfExists(wtPath);
  return (items || []).find((it) => realIfExists(it?.path || it?.wtPath || '') === target);
}

test('CLI contract: registration, boolean flags, help text, arg validation, and pure JSON stdout', async (t) => {
  assert.equal(CLI_COMMANDS.includes('worktree prune'), true, 'CLI_COMMANDS must include "worktree prune"');
  assert.equal(BOOLEAN_FLAGS.has('delete-branches'), true, 'BOOLEAN_FLAGS must include "delete-branches"');
  assert.equal(BOOLEAN_FLAGS.has('dry-run'), true);
  assert.equal(BOOLEAN_FLAGS.has('apply'), true);

  const parsedBoth = parseArgs(['worktree', 'prune', '--repo', REPO_SLUG, '--delete-branches', '--apply']);
  assert.equal(parsedBoth.flags['delete-branches'], true);
  assert.equal(parsedBoth.flags.apply, true);
  assert.equal(parsedBoth.flags.repo, REPO_SLUG);

  const parsedNoDel = parseArgs(['worktree', 'prune', '--repo', REPO_SLUG, '--no-delete-branches']);
  assert.equal(parsedNoDel.flags['delete-branches'], false);

  assert.match(COMMAND_HELP.root, /worktree prune/);
  assert.match(COMMAND_HELP.worktree || '', /worktree prune/);

  const sb = makeSandbox(t);
  const stateFile = path.join(sb.baseDir, 'gh-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ openPrs: [], closedPrs: [], openIssues: [], closedIssues: [] }), 'utf8');
  const fakeGh = writeFakeGhBin(sb.baseDir, stateFile);
  const { execFn } = sb.createFakeExec();
  const baseOpts = { env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath };

  for (const badArgs of [
    ['worktree', 'prune'],
    ['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run', '--apply'],
    ['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run=false'],
    ['worktree', 'prune', '--repo', REPO_SLUG, '--bogus'],
    ['worktree', 'prune', '--repo', REPO_SLUG, 'extra-pos'],
    ['worktree', 'prune', '--repo', REPO_SLUG, '--issue', '0'],
    ['worktree', 'prune', '--repo', REPO_SLUG, '--issue', 'abc'],
  ]) {
    await assert.rejects(() => runCli(badArgs, baseOpts), /./, `Expected error for args: ${badArgs.join(' ')}`);
  }

  const proc = spawnSync(process.execPath, [BIN_PATH, 'worktree', 'prune', '--repo', REPO_SLUG], {
    cwd: sb.baseDir,
    env: sb.makeEnv({ GITHUB_TASK_DISPATCH_GH_BIN: fakeGh }),
    encoding: 'utf8',
  });
  assert.equal(proc.status, 0, `Expected exit 0, stderr=${proc.stderr}`);
  const parsed = JSON.parse(proc.stdout);
  for (const key of EXPECTED_RESULT_KEYS) {
    assert.ok(Object.prototype.hasOwnProperty.call(parsed, key), `Missing JSON key "${key}"`);
  }
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.repo, REPO_SLUG);
  assert.equal(parsed.scopeKey, SCOPE_KEY);
  assert.equal(Array.isArray(parsed.failed), true);
  assert.equal(parsed.failed.length, 0);
});

test('positive: Tier 1/2/3 proofs, node_modules symlink & real dir, parentDir rules, expired locks, CAS branch delete & idempotency', async (t) => {
  const sb = makeSandbox(t);
  const wtMerge = sb.addWorktree({ dir: 'work-issue-10/sample-repo', branch: 'work/issue-10', commitFile: 'f10.txt' });
  sb.mergeIntoOriginMain('work/issue-10');

  const wtSquash = sb.addWorktree({ dir: 'work-issue-11/sample-repo', branch: 'work/issue-11', commitFile: 'f11.txt' });
  const squash11 = sb.createSquashCommitOnOriginMain('f11.txt', 'squash11\n', 'feat: issue 11 (#11)');
  fs.symlinkSync(path.relative(wtSquash.path, path.join(sb.primaryDir, 'node_modules')), path.join(wtSquash.path, 'node_modules'));

  // Directory named issue-11 but checked out on sensor/issue-11 (proves branch-based matching).
  const wtSensorDirMismatch = sb.addWorktree({
    dir: 'issue-11/sample-repo',
    branch: 'sensor/issue-11',
    baseRef: wtSquash.headOid,
  });
  fs.symlinkSync(path.join(sb.primaryDir, 'node_modules'), path.join(wtSensorDirMismatch.path, 'node_modules'));

  const wtSensorPr = sb.addWorktree({ dir: 'sensor-issue-12/sample-repo', branch: 'sensor/issue-12', commitFile: 's12.test.mjs' });
  const work12Head = gitSync(sb.primaryDir, ['commit-tree', `${wtSensorPr.headOid}^{tree}`, '-p', wtSensorPr.headOid, '-m', 'work 12']);
  const squash12 = sb.createSquashCommitOnOriginMain('f12.txt', 'squash12\n', 'feat: issue 12 (#12)');
  fs.mkdirSync(path.join(wtSensorPr.path, 'node_modules', 'ignored-pkg'), { recursive: true });
  fs.writeFileSync(path.join(wtSensorPr.path, 'node_modules', 'ignored-pkg', 'index.js'), 'ok\n', 'utf8');

  const extRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-wt-ext-')));
  t.after(() => fs.rmSync(extRoot, { recursive: true, force: true }));
  const wtExt = sb.addWorktree({ dir: path.join(extRoot, 'sample-repo'), branch: 'work/issue-13', commitFile: 'f13.txt' });
  sb.mergeIntoOriginMain('work/issue-13');

  const wtParentKept = sb.addWorktree({ dir: 'work-issue-14/sample-repo', branch: 'work/issue-14', commitFile: 'f14.txt' });
  sb.mergeIntoOriginMain('work/issue-14');
  fs.symlinkSync(path.join(sb.primaryDir, 'node_modules'), path.join(wtParentKept.parentDir, 'node_modules'));

  const wtExpired = sb.addWorktree({ dir: 'work-issue-15/sample-repo', branch: 'work/issue-15', commitFile: 'f15.txt' });
  sb.mergeIntoOriginMain('work/issue-15');

  seedV8Db(sb.dbPath, {
    items: [10, 11, 12, 13, 14, 15].map((n) => ({
      number: n,
      state: 'closed',
      activeLeases: n === 15 ? { default: { unit: 'Worker-A', status: 'active', expiresAt: '2026-01-01T00:00:00Z' } } : {},
    })),
    occupancies: [{ number: 15, expiresAt: FIXED_NOW - 10_000, status: 'busy' }],
  });

  const ghState = {
    openPrs: [],
    openIssues: [],
    closedIssues: [10, 11, 12, 13, 14, 15].map((n) => ({ number: n, state: 'closed' })),
    issueByNumber: Object.fromEntries([10, 11, 12, 13, 14, 15].map((n) => [n, { number: n, state: 'closed' }])),
    closedPrs: [
      {
        number: 111,
        state: 'closed',
        merged_at: '2026-12-20T00:00:00Z',
        merge_commit_sha: squash11,
        base: { ref: 'main' },
        head: { ref: 'work/issue-11', sha: wtSquash.headOid },
        body: 'Fixes #11',
      },
      {
        number: 112,
        state: 'closed',
        merged_at: '2026-12-21T00:00:00Z',
        merge_commit_sha: squash12,
        base: { ref: 'main' },
        head: { ref: 'work/issue-12', sha: work12Head },
        body: 'Closes #12',
      },
    ],
  };

  const { execFn, ghLog, gitLog } = sb.createFakeExec(ghState);
  const dryRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run', '--delete-branches'], {
    env: sb.makeEnv(),
    cwd: sb.baseDir,
    execFn,
    configPath: sb.configPath,
    secretsPath: sb.secretsPath,
  });
  assert.equal(dryRes.exitCode, 0);
  assert.equal(dryRes.data.ok, true);
  assert.equal(dryRes.data.dryRun, true);
  assert.equal(dryRes.data.total, 7);
  assert.equal(dryRes.data.removed.length, 0);
  assert.equal(dryRes.data.deletedBranches.length, 0);
  assert.equal(dryRes.data.plannedBranchDeletes.length, 7);
  assert.equal(fs.existsSync(wtMerge.path), true);
  assert.equal(fs.existsSync(wtSquash.path), true);
  assert.equal(gitLog.some((c) => c.args[0] === 'fetch'), false, 'must never run git fetch');
  assert.equal(gitLog.some((c) => c.args[0] === 'worktree' && c.args[1] === 'remove'), false);
  assert.equal(ghLog.some((c) => c.method !== 'GET'), false);

  gitLog.length = 0;
  const applyRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sb.makeEnv(),
    cwd: sb.baseDir,
    execFn,
    configPath: sb.configPath,
    secretsPath: sb.secretsPath,
  });
  assert.equal(applyRes.exitCode, 0);
  assert.equal(applyRes.data.ok, true);
  assert.equal(applyRes.data.dryRun, false);
  assert.equal(applyRes.data.failed.length, 0);
  assert.equal(applyRes.data.removed.length, 7);
  assert.equal(applyRes.data.deletedBranches.length, 7);
  assert.equal(fs.existsSync(path.join(sb.primaryDir, 'node_modules', 'fake-pkg', 'index.js')), true);
  assert.equal(fs.existsSync(wtMerge.parentDir), false);
  assert.equal(fs.existsSync(wtSensorDirMismatch.parentDir), false);
  assert.equal(fs.existsSync(wtSensorPr.parentDir), false);
  assert.equal(fs.existsSync(wtExpired.parentDir), false);
  assert.equal(fs.existsSync(wtExt.path), false);
  assert.equal(fs.existsSync(extRoot), true, 'external parent dir must never be removed');
  assert.equal(fs.existsSync(wtParentKept.parentDir), true, 'ENOTEMPTY parent dir must be kept');
  assert.equal(findItemByBranch(applyRes.data.items, 'work/issue-14')?.parentDirKept, 'not_empty');
  assert.equal(gitLog.some((c) => c.args.includes('--force') || c.args.includes('-f')), false, 'must never use --force');
  assert.equal(gitLog.some((c) => c.args[0] === 'branch' && c.args[1] === '-D'), false, 'must never use git branch -D');
  assert.equal(gitLog.some((c) => c.args[0] === 'update-ref' && c.args[1] === '-d' && c.args[3] === wtSquash.headOid), true);

  const rerun = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply'], {
    env: sb.makeEnv(),
    cwd: sb.baseDir,
    execFn,
    configPath: sb.configPath,
    secretsPath: sb.secretsPath,
  });
  assert.equal(rerun.exitCode, 0);
  assert.equal(rerun.data.total, 0);
  assert.equal(rerun.data.removed.length, 0);
});

test('negative: origin URL mismatch (including insteadOf masking) aborts and skip-primary protects main/symlink/cwd ancestor', async (t) => {
  const badSb = makeSandbox(t, { originUrl: 'https://github.com/other/repo.git' });
  const badExec = badSb.createFakeExec();
  await assert.rejects(
    () => runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
      env: badSb.makeEnv(),
      cwd: badSb.baseDir,
      execFn: badExec.execFn,
      configPath: badSb.configPath,
      secretsPath: badSb.secretsPath,
    }),
    /origin|mismatch|repo/i
  );

  const insteadSb = makeSandbox(t, { originUrl: 'https://evil.example/acme/sample-repo.git' });
  gitSync(insteadSb.primaryDir, ['config', 'url.https://github.com/acme/.insteadOf', 'https://evil.example/acme/']);
  assert.equal(gitSync(insteadSb.primaryDir, ['remote', 'get-url', 'origin']), 'https://github.com/acme/sample-repo.git');
  assert.equal(gitSync(insteadSb.primaryDir, ['config', '--get', 'remote.origin.url']), 'https://evil.example/acme/sample-repo.git');
  const insteadExec = insteadSb.createFakeExec();
  await assert.rejects(
    () => runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
      env: insteadSb.makeEnv(),
      cwd: insteadSb.baseDir,
      execFn: insteadExec.execFn,
      configPath: insteadSb.configPath,
      secretsPath: insteadSb.secretsPath,
    }),
    /origin|mismatch|host|repo/i
  );

  const sb = makeSandbox(t);
  const wtCwd = sb.addWorktree({ dir: 'work-issue-18/sample-repo', branch: 'work/issue-18', commitFile: 'f18.txt' });
  sb.mergeIntoOriginMain('work/issue-18');
  const subDir = path.join(wtCwd.path, 'nested');
  fs.mkdirSync(subDir, { recursive: true });
  const wtSymlinked = sb.addWorktree({ dir: 'work-issue-19/sample-repo', branch: 'work/issue-19', commitFile: 'f19.txt' });
  sb.mergeIntoOriginMain('work/issue-19');
  const movedTarget = path.join(sb.baseDir, 'moved-wt-19');
  fs.renameSync(wtSymlinked.path, movedTarget);
  fs.symlinkSync(movedTarget, wtSymlinked.path);
  seedV8Db(sb.dbPath, { items: [{ number: 18, state: 'closed' }, { number: 19, state: 'closed' }] });

  const { execFn } = sb.createFakeExec({
    issueByNumber: { 18: { number: 18, state: 'closed' }, 19: { number: 19, state: 'closed' } },
    closedIssues: [{ number: 18, state: 'closed' }, { number: 19, state: 'closed' }],
  });
  const res = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
    env: sb.makeEnv(),
    cwd: subDir,
    execFn,
    configPath: sb.configPath,
    secretsPath: sb.secretsPath,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(findItemByPath(res.data.items, wtCwd.path)?.reason, 'skip-primary');
  assert.equal(findItemByPath(res.data.items, sb.primaryDir)?.reason, 'skip-primary');
  assert.equal(findItemByBranch(res.data.items, 'work/issue-19')?.reason, 'skip-primary');
});

test('negative: dirty checks skip tracked edits, "[object Object]", factory/, extra file + symlink, rename R, and bad symlinks', async (t) => {
  const sb = makeSandbox(t);
  const mkMerged = (n, dir) => {
    const wt = sb.addWorktree({ dir, branch: `work/issue-${n}`, commitFile: `f${n}.txt` });
    sb.mergeIntoOriginMain(`work/issue-${n}`);
    return wt;
  };
  const wtTracked = mkMerged(20, 'work-issue-20/sample-repo');
  fs.writeFileSync(path.join(wtTracked.path, 'tracked.txt'), 'dirty\n', 'utf8');

  const wtObj = mkMerged(21, 'work-issue-21/sample-repo');
  fs.writeFileSync(path.join(wtObj.path, '[object Object]'), 'oops', { mode: 0o600 });

  const wtFactory = mkMerged(22, 'work-issue-22/sample-repo');
  fs.mkdirSync(path.join(wtFactory.path, 'factory'), { recursive: true });
  fs.writeFileSync(path.join(wtFactory.path, 'factory', 'local.md'), 'keep', 'utf8');

  const extDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-wt-nm-')));
  t.after(() => fs.rmSync(extDir, { recursive: true, force: true }));
  const wtExtLink = mkMerged(23, 'work-issue-23/sample-repo');
  fs.symlinkSync(extDir, path.join(wtExtLink.path, 'node_modules'));

  const wtBrokenLink = mkMerged(24, 'work-issue-24/sample-repo');
  fs.symlinkSync(path.join(sb.baseDir, 'does-not-exist'), path.join(wtBrokenLink.path, 'node_modules'));

  const wtSymPlusFile = mkMerged(25, 'work-issue-25/sample-repo');
  fs.symlinkSync(path.join(sb.primaryDir, 'node_modules'), path.join(wtSymPlusFile.path, 'node_modules'));
  fs.writeFileSync(path.join(wtSymPlusFile.path, 'extra.txt'), 'dirty\n', 'utf8');

  const wtRename = mkMerged(26, 'work-issue-26/sample-repo');
  gitSync(wtRename.path, ['mv', 'tracked.txt', 'renamed.txt']);
  fs.symlinkSync(path.join(sb.primaryDir, 'node_modules'), path.join(wtRename.path, 'node_modules'));

  seedV8Db(sb.dbPath, { items: [20, 21, 22, 23, 24, 25, 26].map((n) => ({ number: n, state: 'closed' })) });
  const { execFn } = sb.createFakeExec({
    closedIssues: [20, 21, 22, 23, 24, 25, 26].map((n) => ({ number: n, state: 'closed' })),
    issueByNumber: Object.fromEntries([20, 21, 22, 23, 24, 25, 26].map((n) => [n, { number: n, state: 'closed' }])),
  });
  const res = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply'], {
    env: sb.makeEnv(),
    cwd: sb.baseDir,
    execFn,
    configPath: sb.configPath,
    secretsPath: sb.secretsPath,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.data.removed.length, 0);
  for (const n of [20, 21, 22, 23, 24, 25, 26]) {
    assert.equal(findItemByBranch(res.data.items, `work/issue-${n}`)?.reason, 'skip-dirty', `issue ${n} must be skip-dirty`);
  }

  // Primary without node_modules: symlinked node_modules in worktree must be skip-dirty.
  const noNmSb = makeSandbox(t, { withPrimaryNodeModules: false });
  const wtNoNm = noNmSb.addWorktree({ dir: 'work-issue-27/sample-repo', branch: 'work/issue-27', commitFile: 'f27.txt' });
  noNmSb.mergeIntoOriginMain('work/issue-27');
  fs.symlinkSync(path.join(noNmSb.primaryDir, 'node_modules'), path.join(wtNoNm.path, 'node_modules'));
  seedV8Db(noNmSb.dbPath, { items: [{ number: 27, state: 'closed' }] });
  const noNmRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
    env: noNmSb.makeEnv(),
    cwd: noNmSb.baseDir,
    execFn: noNmSb.createFakeExec({
      closedIssues: [{ number: 27, state: 'closed' }],
      issueByNumber: { 27: { number: 27, state: 'closed' } },
    }).execFn,
    configPath: noNmSb.configPath,
    secretsPath: noNmSb.secretsPath,
  });
  assert.equal(findItemByBranch(noNmRes.data.items, 'work/issue-27')?.reason, 'skip-dirty');
});

test('negative: fixed skip-* priority chain, scope_key isolation, invalid lease expiresAt, and branch-based --issue filter', async (t) => {
  const sb = makeSandbox(t);
  const mkMerged = (n, dir, branch = `work/issue-${n}`) => {
    const wt = sb.addWorktree({ dir, branch, commitFile: `f${n}.txt` });
    sb.mergeIntoOriginMain(branch);
    return wt;
  };
  const wtLocked = mkMerged(30, 'work-issue-30/sample-repo');
  gitSync(sb.primaryDir, ['worktree', 'lock', wtLocked.path]);
  fs.writeFileSync(path.join(wtLocked.path, 'tracked.txt'), 'dirty too\n', 'utf8');

  const wtMergeOp = mkMerged(31, 'work-issue-31/sample-repo');
  fs.writeFileSync(path.join(wtMergeOp.gitDir, 'MERGE_HEAD'), `${sb.baseSha}\n`, 'utf8');

  const wtDetached = sb.addWorktree({ dir: 'work-issue-32/sample-repo', branch: '', detach: true });
  mkMerged(33, 'issue-33/sample-repo', 'feat/misc-cleanup');
  mkMerged(34, 'work-issue-34/sample-repo');
  mkMerged(35, 'work-issue-35/sample-repo');
  mkMerged(36, 'work-issue-36/sample-repo');
  mkMerged(37, 'work-issue-37/sample-repo');
  mkMerged(38, 'work-issue-38/sample-repo');
  mkMerged(39, 'work-issue-39/sample-repo');
  mkMerged(40, 'issue-40/sample-repo', 'sensor/issue-99');
  mkMerged(120, 'work-issue-120/sample-repo');

  seedV8Db(sb.dbPath, {
    items: [
      { number: 30, state: 'closed' },
      { number: 31, state: 'closed' },
      { number: 34, state: 'closed' },
      { number: 35, state: 'closed', activeLeases: { default: { unit: 'Worker-A', status: 'active', expiresAt: '2099-01-01T00:00:00Z' } } },
      { number: 36, state: 'closed', activeLeases: { default: { unit: 'Worker-A', status: 'active', expiresAt: 'invalid-date' } } },
      { number: 37, state: 'closed' },
      { number: 38, state: 'closed' },
      { number: 39, state: 'closed' },
      { number: 99, state: 'closed' },
      { number: 120, state: 'closed' },
    ],
    occupancies: [
      { number: 34, scopeKey: SCOPE_KEY, expiresAt: FIXED_NOW + 600_000, status: 'busy' },
      { number: 39, scopeKey: OTHER_SCOPE_KEY, expiresAt: FIXED_NOW + 600_000, status: 'busy' },
    ],
  });

  const { execFn } = sb.createFakeExec({
    openIssues: [{ number: 37, state: 'open' }],
    openPrs: [
      { number: 500, state: 'open', head: { ref: 'other/pr-38' }, body: 'Relates to #38 and #12\n```\n#39\n```' },
    ],
    closedIssues: [30, 31, 34, 35, 36, 38, 39, 99, 120].map((n) => ({ number: n, state: 'closed' })),
    issueByNumber: {
      ...Object.fromEntries([30, 31, 34, 35, 36, 38, 39, 99, 120].map((n) => [n, { number: n, state: 'closed' }])),
      37: { number: 37, state: 'open' },
    },
  });

  const res = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply'], {
    env: sb.makeEnv(),
    cwd: sb.baseDir,
    execFn,
    configPath: sb.configPath,
    secretsPath: sb.secretsPath,
  });
  assert.equal(findItemByBranch(res.data.items, 'work/issue-30')?.reason, 'skip-locked');
  assert.equal(findItemByBranch(res.data.items, 'work/issue-31')?.reason, 'skip-in-progress-op');
  assert.equal(findItemByPath(res.data.items, wtDetached.path)?.reason, 'skip-detached');
  assert.equal(findItemByBranch(res.data.items, 'feat/misc-cleanup')?.reason, 'skip-unparseable-issue');
  assert.equal(findItemByBranch(res.data.items, 'work/issue-34')?.reason, 'skip-occupancy-active');
  assert.equal(findItemByBranch(res.data.items, 'work/issue-35')?.reason, 'skip-active-lease');
  assert.equal(findItemByBranch(res.data.items, 'work/issue-36')?.reason, 'skip-active-lease');
  assert.equal(findItemByBranch(res.data.items, 'work/issue-37')?.reason, 'skip-issue-open');
  assert.equal(findItemByBranch(res.data.items, 'work/issue-38')?.reason, 'skip-open-pr');
  assert.equal(fs.existsSync(path.join(sb.worktreesRoot, 'work-issue-39/sample-repo')), false, 'other scope_key occupancy must not block');
  assert.equal(fs.existsSync(path.join(sb.worktreesRoot, 'issue-40/sample-repo')), false, 'sensor/issue-99 in issue-40 dir must be pruned');
  assert.equal(fs.existsSync(path.join(sb.worktreesRoot, 'work-issue-120/sample-repo')), false, '#12 in open PR body must not block #120');

  const filtered = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--issue', '34', '--dry-run'], {
    env: sb.makeEnv(),
    cwd: sb.baseDir,
    execFn,
    configPath: sb.configPath,
    secretsPath: sb.secretsPath,
  });
  assert.equal(filtered.data.total, 1);
  assert.equal(filtered.data.filterIssue, 34);
  assert.equal(filtered.data.stalePruneSkippedReason, 'filtered_by_issue');
});

test('negative: 3-tier merge proof fail-closed, missing origin/main, verify-failed, and API truncation', async (t) => {
  const sb = makeSandbox(t);
  const wtLoseSlot = sb.addWorktree({ dir: 'work-issue-41-b/sample-repo', branch: 'work/issue-41-b', commitFile: 'lose.txt' });
  const wtExtra = sb.addWorktree({ dir: 'work-issue-42/sample-repo', branch: 'work/issue-42', commitFile: 'base42.txt' });
  const pr42Sha = wtExtra.headOid;
  fs.writeFileSync(path.join(wtExtra.path, 'extra42.txt'), 'unpushed\n', 'utf8');
  gitSync(wtExtra.path, ['add', 'extra42.txt']);
  gitSync(wtExtra.path, ['commit', '-m', 'local extra commit']);
  const squash42 = sb.createSquashCommitOnOriginMain('base42.txt', 's42\n', 'squash 42');

  const wtCherrySensor = sb.addWorktree({ dir: 'sensor-issue-43/sample-repo', branch: 'sensor/issue-43', commitFile: 's43.test.mjs' });
  const squash43 = sb.createSquashCommitOnOriginMain('w43.txt', 'w43\n', 'squash 43');

  const wtMultiSensor = sb.addWorktree({ dir: 'sensor-issue-44/sample-repo', branch: 'sensor/issue-44', commitFile: 's44.test.mjs' });
  const work44Head = gitSync(sb.primaryDir, ['commit-tree', `${wtMultiSensor.headOid}^{tree}`, '-p', wtMultiSensor.headOid, '-m', 'work 44']);
  const squash44 = sb.createSquashCommitOnOriginMain('w44.txt', 'w44\n', 'squash 44+45');

  const wt404 = sb.addWorktree({ dir: 'work-issue-46/sample-repo', branch: 'work/issue-46', commitFile: 'f46.txt' });
  sb.mergeIntoOriginMain('work/issue-46');
  const wtBadComments = sb.addWorktree({ dir: 'work-issue-47/sample-repo', branch: 'work/issue-47', commitFile: 'f47.txt' });
  sb.mergeIntoOriginMain('work/issue-47');
  const wtLiveLease = sb.addWorktree({ dir: 'work-issue-48/sample-repo', branch: 'work/issue-48', commitFile: 'f48.txt' });
  sb.mergeIntoOriginMain('work/issue-48');
  const wtIsPr = sb.addWorktree({ dir: 'work-issue-49/sample-repo', branch: 'work/issue-49', commitFile: 'f49.txt' });
  sb.mergeIntoOriginMain('work/issue-49');

  seedV8Db(sb.dbPath, { items: [41, 42, 43, 44, 46, 47, 48, 49].map((n) => ({ number: n, state: 'closed' })) });
  const ghState = {
    closedIssues: [41, 42, 43, 44, 47, 48].map((n) => ({ number: n, state: 'closed' })),
    issueByNumber: {
      ...Object.fromEntries([41, 42, 43, 44, 47, 48].map((n) => [n, { number: n, state: 'closed' }])),
      49: { number: 49, state: 'closed', pull_request: { url: 'https://api.github.com/repos/acme/sample-repo/pulls/49' } },
    },
    commentsByNumber: {
      48: [
        {
          id: 901,
          body: '<!-- factory:lease {"unit":"Worker-A","slot":"default","status":"active","expiresAt":"2099-01-01T00:00:00Z"} -->',
          created_at: '2026-12-31T00:00:00Z',
          user: { login: 'worker-bot', type: 'User' },
        },
      ],
    },
    failCommentsNumbers: [47],
    closedPrs: [
      { number: 242, state: 'closed', merged_at: '2026-12-20T00:00:00Z', merge_commit_sha: squash42, base: { ref: 'main' }, head: { ref: 'work/issue-42', sha: pr42Sha }, body: 'Closes #42' },
      { number: 243, state: 'closed', merged_at: '2026-12-20T00:00:00Z', merge_commit_sha: squash43, base: { ref: 'main' }, head: { ref: 'work/issue-43', sha: '1'.repeat(40) }, body: 'Closes #43' },
      { number: 244, state: 'closed', merged_at: '2026-12-20T00:00:00Z', merge_commit_sha: squash44, base: { ref: 'main' }, head: { ref: 'work/issue-44', sha: work44Head }, body: 'Closes #44 and #45' },
    ],
  };

  const execRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply'], {
    env: sb.makeEnv(),
    cwd: sb.baseDir,
    execFn: sb.createFakeExec(ghState).execFn,
    configPath: sb.configPath,
    secretsPath: sb.secretsPath,
  });
  assert.equal(findItemByPath(execRes.data.items, wtLoseSlot.path)?.reason, 'skip-unmerged');
  assert.equal(findItemByPath(execRes.data.items, wtExtra.path)?.reason, 'skip-unmerged');
  assert.equal(findItemByPath(execRes.data.items, wtCherrySensor.path)?.reason, 'skip-unmerged');
  assert.equal(findItemByPath(execRes.data.items, wtMultiSensor.path)?.reason, 'skip-unmerged');
  assert.equal(findItemByPath(execRes.data.items, wt404.path)?.reason, 'skip-verify-failed');
  assert.equal(findItemByPath(execRes.data.items, wtBadComments.path)?.reason, 'skip-verify-failed');
  assert.equal(findItemByPath(execRes.data.items, wtLiveLease.path)?.reason, 'skip-active-lease');
  assert.equal(findItemByPath(execRes.data.items, wtIsPr.path)?.reason, 'skip-verify-failed');

  await assert.rejects(
    () => runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
      env: sb.makeEnv(),
      cwd: sb.baseDir,
      execFn: sb.createFakeExec({ truncateOpenPrs: true }).execFn,
      configPath: sb.configPath,
      secretsPath: sb.secretsPath,
    }),
    /truncat/i
  );
  await assert.rejects(
    () => runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
      env: sb.makeEnv(),
      cwd: sb.baseDir,
      execFn: sb.createFakeExec({ truncateOpenIssues: true }).execFn,
      configPath: sb.configPath,
      secretsPath: sb.secretsPath,
    }),
    /truncat/i
  );

  const truncClosedRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
    env: sb.makeEnv(),
    cwd: sb.baseDir,
    execFn: sb.createFakeExec({ ...ghState, closedPrs: [], truncateClosedPrs: true }).execFn,
    configPath: sb.configPath,
    secretsPath: sb.secretsPath,
  });
  assert.equal(findItemByPath(truncClosedRes.data.items, wtExtra.path)?.reason, 'skip-unmerged');
  assert.equal(findItemByPath(truncClosedRes.data.items, wtExtra.path)?.reasonDetail, 'pr_history_truncated');

  gitSync(sb.primaryDir, ['update-ref', '-d', 'refs/remotes/origin/main']);
  const noOriginMain = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
    env: sb.makeEnv(),
    cwd: sb.baseDir,
    execFn: sb.createFakeExec({ ...ghState, commentsByNumber: {} }).execFn,
    configPath: sb.configPath,
    secretsPath: sb.secretsPath,
  });
  assert.equal(findItemByPath(noOriginMain.data.items, wtLiveLease.path)?.reason, 'skip-unmerged');
});

test('negative & boundaries: read-only DB zero side-effects, fail-closed DB errors, prunable guard, TOCTOU, symlink restore & CAS branch race', async (t) => {
  const roSb = makeSandbox(t, { journalMode: 'DELETE' });
  const beforeBytes = fs.readFileSync(roSb.dbPath);
  fs.chmodSync(roSb.dataDir, 0o555);
  try {
    const res = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
      env: roSb.makeEnv(),
      cwd: roSb.baseDir,
      execFn: roSb.createFakeExec().execFn,
      configPath: roSb.configPath,
      secretsPath: roSb.secretsPath,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(fs.existsSync(`${roSb.dbPath}-wal`), false);
    assert.equal(fs.existsSync(`${roSb.dbPath}-shm`), false);
    assert.equal(Buffer.compare(fs.readFileSync(roSb.dbPath), beforeBytes), 0);
  } finally {
    fs.chmodSync(roSb.dataDir, 0o755);
  }

  // Missing DB file must fail closed.
  const missingDbSb = makeSandbox(t);
  fs.rmSync(missingDbSb.dbPath);
  await assert.rejects(
    () => runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
      env: missingDbSb.makeEnv(),
      cwd: missingDbSb.baseDir,
      execFn: missingDbSb.createFakeExec().execFn,
      configPath: missingDbSb.configPath,
      secretsPath: missingDbSb.secretsPath,
    }),
    /db|database|ENOENT|missing|not found/i
  );

  // Missing DB table must fail closed.
  const badDbSb = makeSandbox(t);
  const badConn = new DatabaseSync(badDbSb.dbPath);
  badConn.exec('DROP TABLE worker_occupancy');
  badConn.close();
  await assert.rejects(
    () => runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
      env: badDbSb.makeEnv(),
      cwd: badDbSb.baseDir,
      execFn: badDbSb.createFakeExec().execFn,
      configPath: badDbSb.configPath,
      secretsPath: badDbSb.secretsPath,
    }),
    /worker_occupancy|database|table|schema/i
  );

  // TOCTOU dirty injection & occupancy injection + symlink restore on failed remove + CAS branch race.
  const sb = makeSandbox(t);
  const wtDirtyRace = sb.addWorktree({ dir: 'work-issue-50/sample-repo', branch: 'work/issue-50', commitFile: 'f50.txt' });
  sb.mergeIntoOriginMain('work/issue-50');
  const nm50 = path.join(wtDirtyRace.path, 'node_modules');
  fs.symlinkSync(path.join(sb.primaryDir, 'node_modules'), nm50);

  const wtFailRm = sb.addWorktree({ dir: 'work-issue-51/sample-repo', branch: 'work/issue-51', commitFile: 'f51.txt' });
  sb.mergeIntoOriginMain('work/issue-51');
  const nm51 = path.join(wtFailRm.path, 'node_modules');
  fs.symlinkSync(path.join(sb.primaryDir, 'node_modules'), nm51);

  const wtCas = sb.addWorktree({ dir: 'work-issue-52/sample-repo', branch: 'work/issue-52', commitFile: 'f52.txt' });
  sb.mergeIntoOriginMain('work/issue-52');

  const wtPrunable = sb.addWorktree({ dir: 'work-issue-53/sample-repo', branch: 'work/issue-53', commitFile: 'f53.txt' });
  fs.rmSync(wtPrunable.path, { recursive: true, force: true });

  const wtOccRace = sb.addWorktree({ dir: 'work-issue-54/sample-repo', branch: 'work/issue-54', commitFile: 'f54.txt' });
  sb.mergeIntoOriginMain('work/issue-54');
  const nm54 = path.join(wtOccRace.path, 'node_modules');
  fs.symlinkSync(path.join(sb.primaryDir, 'node_modules'), nm54);

  seedV8Db(sb.dbPath, {
    items: [50, 51, 52, 54].map((n) => ({ number: n, state: 'closed' })).concat([{ number: 53, state: 'open' }]),
  });

  let injected50 = false;
  let injected54 = false;
  let bumped52 = false;
  const { execFn } = sb.createFakeExec(
    {
      openIssues: [{ number: 53, state: 'open' }],
      closedIssues: [50, 51, 52, 54].map((n) => ({ number: n, state: 'closed' })),
      issueByNumber: {
        50: { number: 50, state: 'closed' },
        51: { number: 51, state: 'closed' },
        52: { number: 52, state: 'closed' },
        53: { number: 53, state: 'open' },
        54: { number: 54, state: 'closed' },
      },
    },
    {
      onCommentsFetched: (num) => {
        if (num === 50 && !injected50) {
          injected50 = true;
          fs.writeFileSync(path.join(wtDirtyRace.path, 'late-dirty.txt'), 'race', 'utf8');
        }
        if (num === 54 && !injected54) {
          injected54 = true;
          const occConn = new DatabaseSync(sb.dbPath);
          try {
            occConn.exec('PRAGMA busy_timeout = 2000');
            occConn.prepare(`
              INSERT INTO worker_occupancy (
                member_id, subscription_id, scope_key, git_host, account_id, repo, number,
                slot, unit, acquired_at, expires_at, status
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run('Worker-A', 'sub:acme__sample-repo:worker', SCOPE_KEY, 'github.com', 'default', REPO_SLUG, 54, 'default', 'Worker-A', FIXED_NOW, FIXED_NOW + 600_000, 'busy');
          } finally {
            occConn.close();
          }
        }
      },
      gitOverride: async (args) => {
        if (args[0] === 'worktree' && args[1] === 'remove' && args.some((a) => realIfExists(a) === wtFailRm.path)) {
          const err = new Error('simulated git worktree remove failure');
          err.code = 128;
          throw err;
        }
        if (args[0] === 'update-ref' && args[1] === '-d' && args[2] === 'refs/heads/work/issue-52' && !bumped52) {
          bumped52 = true;
          gitSync(sb.primaryDir, ['update-ref', 'refs/heads/work/issue-52', sb.baseSha]);
        }
        return undefined;
      },
    }
  );

  const raceRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sb.makeEnv(),
    cwd: sb.baseDir,
    execFn,
    configPath: sb.configPath,
    secretsPath: sb.secretsPath,
  });
  assert.equal(raceRes.exitCode, 1, 'must exit 1 when failed.length > 0');
  assert.equal(raceRes.data.stalePruneSkippedReason, 'prunable_protected');
  assert.equal(fs.lstatSync(nm50).isSymbolicLink(), true, 'TOCTOU dirty skip must occur before unlinkSync');
  assert.equal(findItemByBranch(raceRes.data.items, 'work/issue-50')?.reason, 'skip-dirty');
  assert.equal(fs.lstatSync(nm54).isSymbolicLink(), true, 'TOCTOU occupancy skip must occur before unlinkSync');
  assert.equal(findItemByBranch(raceRes.data.items, 'work/issue-54')?.reason, 'skip-occupancy-active');
  const fail51 = raceRes.data.failed.find((f) => f?.branch === 'work/issue-51' || realIfExists(f?.path || '') === wtFailRm.path);
  assert.ok(fail51, 'expected remove failure for work/issue-51 in failed[]');
  assert.equal(fail51.unlinkedNodeModulesSymlink, true);
  assert.equal(fail51.symlinkRestored, true);
  assert.equal(fs.lstatSync(nm51).isSymbolicLink(), true, 'node_modules symlink must be restored after remove failure');
  assert.equal(fs.existsSync(wtCas.path), false, 'wtCas worktree should be removed before CAS branch delete');
  assert.equal(gitSync(sb.primaryDir, ['rev-parse', 'refs/heads/work/issue-52']), sb.baseSha, 'CAS must preserve concurrently moved branch');
});
