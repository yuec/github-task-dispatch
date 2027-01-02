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
  const w43CherryHead = gitSync(sb.primaryDir, ['commit-tree', `${wtCherrySensor.headOid}^{tree}`, '-p', sb.baseSha, '-m', 'cherry-pick 43']);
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
      { number: 243, state: 'closed', merged_at: '2026-12-20T00:00:00Z', merge_commit_sha: squash43, base: { ref: 'main' }, head: { ref: 'work/issue-43', sha: w43CherryHead }, body: 'Closes #43' },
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

test('regression (Challenger): merged prunable worktree passes dry-run, prunes via --apply, and defers under --issue filter', async (t) => {
  const sb = makeSandbox(t);
  const wtPrunable = sb.addWorktree({ dir: 'work-issue-60/sample-repo', branch: 'work/issue-60', commitFile: 'f60.txt' });
  sb.mergeIntoOriginMain('work/issue-60');
  fs.rmSync(wtPrunable.path, { recursive: true, force: true });

  seedV8Db(sb.dbPath, { items: [{ number: 60, state: 'closed' }] });
  const { execFn } = sb.createFakeExec({
    closedIssues: [{ number: 60, state: 'closed' }],
    issueByNumber: { 60: { number: 60, state: 'closed' } },
  });

  const dryRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run', '--delete-branches'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(dryRes.exitCode, 0);
  assert.equal(findItemByBranch(dryRes.data.items, 'work/issue-60')?.reason, 'prune-ready');
  assert.equal(dryRes.data.stalePruneSkippedReason, 'dry_run');
  assert.equal(dryRes.data.plannedBranchDeletes.some((b) => b.branch === 'work/issue-60'), true);

  const filteredApply = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--issue', '60', '--delete-branches'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(filteredApply.exitCode, 0);
  assert.equal(filteredApply.data.stalePruned, false);
  assert.equal(filteredApply.data.stalePruneSkippedReason, 'filtered_by_issue');
  assert.equal(filteredApply.data.removed.length, 0);
  assert.equal(filteredApply.data.deletedBranches.length, 0);
  assert.equal(findItemByBranch(filteredApply.data.items, 'work/issue-60')?.reason, 'skip-verify-failed');

  const applyRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(applyRes.exitCode, 0);
  assert.equal(applyRes.data.stalePruned, true);
  assert.equal(applyRes.data.stalePruneSkippedReason, null);
  assert.equal(applyRes.data.removed.length, 1);
  assert.equal(applyRes.data.deletedBranches.length, 1);
  assert.equal(findItemByBranch(applyRes.data.items, 'work/issue-60')?.reason, 'removed');
  assert.equal(fs.existsSync(wtPrunable.parentDir), false);
});

test('regression (Judge-1): TOCTOU re-checks worktree identity, branch, HEAD OID, and in-progress ops before unlink/remove', async (t) => {
  const cases = [
    { name: 'local-new-commit', issue: 70, expectedReason: 'skip-unmerged' },
    { name: 'switched-unrelated-branch', issue: 71, expectedReason: 'skip-unparseable-issue' },
    { name: 'detached-head', issue: 72, expectedReason: 'skip-detached' },
    { name: 'cherry-pick-head', issue: 73, expectedReason: 'skip-in-progress-op' },
  ];

  for (const c of cases) {
    const sb = makeSandbox(t);
    const wt = sb.addWorktree({ dir: `work-issue-${c.issue}/sample-repo`, branch: `work/issue-${c.issue}`, commitFile: `f${c.issue}.txt` });
    sb.mergeIntoOriginMain(`work/issue-${c.issue}`);
    fs.symlinkSync(path.join(sb.primaryDir, 'node_modules'), path.join(wt.path, 'node_modules'));
    seedV8Db(sb.dbPath, { items: [{ number: c.issue, state: 'closed' }] });

    let mutated = false;
    const { execFn } = sb.createFakeExec(
      {
        closedIssues: [{ number: c.issue, state: 'closed' }],
        issueByNumber: { [c.issue]: { number: c.issue, state: 'closed' } },
      },
      {
        onCommentsFetched: (num) => {
          if (num !== c.issue || mutated) return;
          mutated = true;
          if (c.name === 'local-new-commit') {
            fs.writeFileSync(path.join(wt.path, 'extra.txt'), 'new\n', 'utf8');
            gitSync(wt.path, ['add', 'extra.txt']);
            gitSync(wt.path, ['commit', '-m', 'late local commit']);
          } else if (c.name === 'switched-unrelated-branch') {
            gitSync(wt.path, ['checkout', '-b', 'feat/unrelated']);
          } else if (c.name === 'detached-head') {
            gitSync(wt.path, ['checkout', '--detach']);
          } else if (c.name === 'cherry-pick-head') {
            fs.writeFileSync(path.join(wt.gitDir, 'CHERRY_PICK_HEAD'), `${sb.baseSha}\n`, 'utf8');
          }
        },
      }
    );

    const res = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply'], {
      env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
    });
    assert.equal(res.exitCode, 0, c.name);
    assert.equal(res.data.removed.length, 0, `${c.name} must not remove worktree`);
    assert.equal(fs.existsSync(wt.path), true, `${c.name} dir must stay on disk`);
    assert.equal(fs.lstatSync(path.join(wt.path, 'node_modules')).isSymbolicLink(), true, `${c.name} must not unlink node_modules`);
    assert.equal(findItemByPath(res.data.items, wt.path)?.reason, c.expectedReason, `${c.name} reason`);
  }
});

test('regression (Judge-2): --delete-branches preserves ref checked out in locked/other worktree or switched primary', async (t) => {
  const sb = makeSandbox(t);
  const wtEligible = sb.addWorktree({ dir: 'work-issue-80/sample-repo', branch: 'work/issue-80', commitFile: 'f80.txt' });
  sb.mergeIntoOriginMain('work/issue-80');
  // Force a second locked worktree onto the exact same branch & SHA.
  const wtLockedSame = path.join(sb.worktreesRoot, 'locked-80/sample-repo');
  fs.mkdirSync(path.dirname(wtLockedSame), { recursive: true });
  gitSync(sb.primaryDir, ['worktree', 'add', '--force', wtLockedSame, 'work/issue-80']);
  gitSync(sb.primaryDir, ['worktree', 'lock', wtLockedSame]);

  const wtPrimarySwitch = sb.addWorktree({ dir: 'work-issue-81/sample-repo', branch: 'work/issue-81', commitFile: 'f81.txt' });
  sb.mergeIntoOriginMain('work/issue-81');

  seedV8Db(sb.dbPath, { items: [{ number: 80, state: 'closed' }, { number: 81, state: 'closed' }] });
  let switchedPrimary = false;
  const { execFn } = sb.createFakeExec(
    {
      closedIssues: [{ number: 80, state: 'closed' }, { number: 81, state: 'closed' }],
      issueByNumber: { 80: { number: 80, state: 'closed' }, 81: { number: 81, state: 'closed' } },
    },
    {
      gitOverride: async (args, opts) => {
        if (args[0] === 'worktree' && args[1] === 'remove' && args.some((a) => realIfExists(a) === wtPrimarySwitch.path)) {
          const res = await execFileAsync(REAL_GIT, args, opts);
          if (!switchedPrimary) {
            switchedPrimary = true;
            gitSync(sb.primaryDir, ['checkout', 'work/issue-81']);
          }
          return res;
        }
        return undefined;
      },
    }
  );

  const dryRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run', '--delete-branches'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(dryRes.data.plannedBranchDeletes.some((b) => b.branch === 'work/issue-80'), false, 'locked duplicate branch must not be planned');

  const applyRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(applyRes.exitCode, 0);
  assert.equal(applyRes.data.removed.length, 2);
  assert.equal(applyRes.data.deletedBranches.length, 0);
  assert.equal(findItemByPath(applyRes.data.items, wtEligible.path)?.branchDeleteSkipped, 'checked_out_in_worktree');
  assert.equal(findItemByPath(applyRes.data.items, wtPrimarySwitch.path)?.branchDeleteSkipped, 'checked_out_in_worktree');
  assert.equal(gitSync(wtLockedSame, ['rev-parse', '--verify', 'HEAD']), wtEligible.headOid);
  assert.equal(gitSync(sb.primaryDir, ['rev-parse', '--verify', 'HEAD']), wtPrimarySwitch.headOid);
});

test('regression (Judge-3): per-candidate fresh live lease check and conservative missing/invalid expiresAt parsing', async (t) => {
  const sb = makeSandbox(t);
  const wtFirst = sb.addWorktree({ dir: 'work-issue-85/sample-repo', branch: 'work/issue-85', commitFile: 'f85.txt' });
  sb.mergeIntoOriginMain('work/issue-85');
  const wtSecond = sb.addWorktree({ dir: 'work-issue-86/sample-repo', branch: 'work/issue-86', commitFile: 'f86.txt' });
  sb.mergeIntoOriginMain('work/issue-86');
  const wtMissingExp = sb.addWorktree({ dir: 'work-issue-87/sample-repo', branch: 'work/issue-87', commitFile: 'f87.txt' });
  sb.mergeIntoOriginMain('work/issue-87');
  const wtInvalidExp = sb.addWorktree({ dir: 'work-issue-88/sample-repo', branch: 'work/issue-88', commitFile: 'f88.txt' });
  sb.mergeIntoOriginMain('work/issue-88');
  const wtReleasedMissingExp = sb.addWorktree({ dir: 'work-issue-89/sample-repo', branch: 'work/issue-89', commitFile: 'f89.txt' });
  sb.mergeIntoOriginMain('work/issue-89');

  seedV8Db(sb.dbPath, { items: [85, 86, 87, 88, 89].map((n) => ({ number: n, state: 'closed' })) });
  const ghState = {
    closedIssues: [85, 86, 87, 88, 89].map((n) => ({ number: n, state: 'closed' })),
    issueByNumber: Object.fromEntries([85, 86, 87, 88, 89].map((n) => [n, { number: n, state: 'closed' }])),
    commentsByNumber: {
      85: [{ id: 1, body: '<!-- factory:lease {"unit":"Worker-A","slot":"default","status":"active","expiresAt":"2026-01-01T00:00:00Z"} -->' }],
      86: [],
      87: [{ id: 2, body: '<!-- factory:lease {"unit":"Worker-A","slot":"default","status":"active","nonce":"n87"} -->' }],
      88: [{ id: 3, body: '<!-- factory:lease {"unit":"Worker-A","slot":"default","status":"active","nonce":"n88","expiresAt":"not-a-date"} -->' }],
      89: [
        { id: 4, body: '<!-- factory:lease {"unit":"Worker-A","slot":"default","status":"active","nonce":"n89"} -->' },
        { id: 5, body: '<!-- factory:lease {"unit":"Worker-A","slot":"default","status":"released","nonce":"n89"} -->' },
      ],
    },
  };

  const { execFn } = sb.createFakeExec(ghState, {
    onBeforeGit: async (args) => {
      if (args[0] === 'worktree' && args[1] === 'remove' && args.some((a) => realIfExists(a) === wtFirst.path)) {
        ghState.commentsByNumber[86] = [
          { id: 6, body: '<!-- factory:lease {"unit":"Worker-B","slot":"default","status":"active","expiresAt":"2099-01-01T00:00:00Z"} -->' },
        ];
      }
    },
  });

  const res = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(fs.existsSync(wtFirst.path), false, 'expired lease control #85 should be removed');
  assert.equal(fs.existsSync(wtReleasedMissingExp.path), false, 'released missing-expiry lease #89 should be removed');
  assert.equal(fs.existsSync(wtSecond.path), true, 'late 2099 lease injected during first remove must block #86');
  assert.equal(findItemByBranch(res.data.items, 'work/issue-86')?.reason, 'skip-active-lease');
  assert.equal(fs.existsSync(wtMissingExp.path), true, 'active comment missing expiresAt must block #87');
  assert.equal(findItemByBranch(res.data.items, 'work/issue-87')?.reason, 'skip-active-lease');
  assert.equal(fs.existsSync(wtInvalidExp.path), true, 'active comment with invalid expiresAt must block #88');
  assert.equal(findItemByBranch(res.data.items, 'work/issue-88')?.reason, 'skip-active-lease');
});

test('regression (Judge-4): same-repo owner/repo#N refs block open PRs and prove Tier 3 while rejecting foreign/multi/markdown/boundary', async (t) => {
  const sb = makeSandbox(t);
  const wtSameRepoOpen = sb.addWorktree({ dir: 'work-issue-90/sample-repo', branch: 'work/issue-90', commitFile: 'f90.txt' });
  sb.mergeIntoOriginMain('work/issue-90');
  const wtForeignOpen = sb.addWorktree({ dir: 'work-issue-91/sample-repo', branch: 'work/issue-91', commitFile: 'f91.txt' });
  sb.mergeIntoOriginMain('work/issue-91');
  const wtPrefixOpen = sb.addWorktree({ dir: 'work-issue-92/sample-repo', branch: 'work/issue-92', commitFile: 'f92.txt' });
  sb.mergeIntoOriginMain('work/issue-92');

  const wtSensorSameRepo = sb.addWorktree({ dir: 'sensor-issue-93/sample-repo', branch: 'sensor/issue-93', commitFile: 's93.txt' });
  const w93Head = gitSync(sb.primaryDir, ['commit-tree', `${wtSensorSameRepo.headOid}^{tree}`, '-p', wtSensorSameRepo.headOid, '-m', 'work 93']);
  const squash93 = sb.createSquashCommitOnOriginMain('w93.txt', 'ok\n', 'squash 93');

  const wtSensorMultiSame = sb.addWorktree({ dir: 'sensor-issue-94/sample-repo', branch: 'sensor/issue-94', commitFile: 's94.txt' });
  const w94Head = gitSync(sb.primaryDir, ['commit-tree', `${wtSensorMultiSame.headOid}^{tree}`, '-p', wtSensorMultiSame.headOid, '-m', 'work 94']);
  const squash94 = sb.createSquashCommitOnOriginMain('w94.txt', 'ok\n', 'squash 94');

  const wtSensorForeign = sb.addWorktree({ dir: 'sensor-issue-95/sample-repo', branch: 'sensor/issue-95', commitFile: 's95.txt' });
  const w95Head = gitSync(sb.primaryDir, ['commit-tree', `${wtSensorForeign.headOid}^{tree}`, '-p', wtSensorForeign.headOid, '-m', 'work 95']);
  const squash95 = sb.createSquashCommitOnOriginMain('w95.txt', 'ok\n', 'squash 95');

  seedV8Db(sb.dbPath, { items: [90, 91, 92, 93, 94, 95].map((n) => ({ number: n, state: 'closed' })) });
  const { execFn } = sb.createFakeExec({
    openPrs: [
      { number: 601, state: 'open', head: { ref: 'other/pr-a' }, body: 'Closes ACME/Sample-Repo#90' },
      {
        number: 602,
        state: 'open',
        head: { ref: 'other/pr-b' },
        body: 'Closes other/repo#91, other-acme/sample-repo#91, acme/sample-repo-2#91, acme/sample-repo#920\n> acme/sample-repo#92\n`acme/sample-repo#92`',
      },
    ],
    closedIssues: [90, 91, 92, 93, 94, 95].map((n) => ({ number: n, state: 'closed' })),
    issueByNumber: Object.fromEntries([90, 91, 92, 93, 94, 95].map((n) => [n, { number: n, state: 'closed' }])),
    closedPrs: [
      { number: 610, state: 'closed', merged_at: '2026-12-20T00:00:00Z', merge_commit_sha: squash93, base: { ref: 'main' }, head: { ref: 'work/issue-93', sha: w93Head }, body: 'Closes acme/sample-repo#93' },
      { number: 611, state: 'closed', merged_at: '2026-12-20T00:00:00Z', merge_commit_sha: squash94, base: { ref: 'main' }, head: { ref: 'work/issue-94', sha: w94Head }, body: 'Closes acme/sample-repo#94 and acme/sample-repo#96' },
      { number: 612, state: 'closed', merged_at: '2026-12-20T00:00:00Z', merge_commit_sha: squash95, base: { ref: 'main' }, head: { ref: 'work/issue-95', sha: w95Head }, body: 'Closes other/repo#95' },
    ],
  });

  const res = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(findItemByPath(res.data.items, wtSameRepoOpen.path)?.reason, 'skip-open-pr');
  assert.equal(fs.existsSync(wtSameRepoOpen.path), true);
  assert.equal(fs.existsSync(wtForeignOpen.path), false, 'foreign repo ref must not block #91');
  assert.equal(fs.existsSync(wtPrefixOpen.path), false, 'boundary/markdown ref must not block #92');
  assert.equal(fs.existsSync(wtSensorSameRepo.path), false, 'same-repo single-issue PR must prove Tier 3 #93');
  assert.equal(findItemByPath(res.data.items, wtSensorMultiSame.path)?.reason, 'skip-unmerged');
  assert.equal(findItemByPath(res.data.items, wtSensorForeign.path)?.reason, 'skip-unmerged');
});

test('regression (Judge-5): --dry-run creates zero -wal/-shm on WAL DB, reads live WAL frames, and preserves git index bytes', async (t) => {
  const sb = makeSandbox(t, { journalMode: 'WAL' });
  const wt = sb.addWorktree({ dir: 'work-issue-97/sample-repo', branch: 'work/issue-97', commitFile: 'f97.txt' });
  sb.mergeIntoOriginMain('work/issue-97');
  seedV8Db(sb.dbPath, { items: [{ number: 97, state: 'closed' }], journalMode: 'WAL' });

  // Cleanly closed WAL DB: only dispatch.db exists in writable dataDir.
  assert.equal(fs.existsSync(`${sb.dbPath}-wal`), false);
  assert.equal(fs.existsSync(`${sb.dbPath}-shm`), false);

  // Touch mtime on tracked.txt without changing content, and snapshot index bytes.
  const indexPath = path.join(wt.gitDir, 'index');
  const indexBefore = fs.readFileSync(indexPath);
  const future = new Date(Date.now() + 120_000);
  fs.utimesSync(path.join(wt.path, 'tracked.txt'), future, future);

  const { execFn } = sb.createFakeExec({
    closedIssues: [{ number: 97, state: 'closed' }],
    issueByNumber: { 97: { number: 97, state: 'closed' } },
  });
  const dryCleanWal = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(dryCleanWal.exitCode, 0);
  assert.equal(fs.existsSync(`${sb.dbPath}-wal`), false, 'dry-run must not create -wal');
  assert.equal(fs.existsSync(`${sb.dbPath}-shm`), false, 'dry-run must not create -shm');
  assert.equal(Buffer.compare(fs.readFileSync(indexPath), indexBefore), 0, 'dry-run must not rewrite worktree index');
  assert.equal(findItemByBranch(dryCleanWal.data.items, 'work/issue-97')?.reason, 'prune-ready');

  // Open WAL writer with uncheckpointed occupancy in -wal (without closing) -> must read active occupancy from WAL!
  const walWriter = new DatabaseSync(sb.dbPath);
  let walClosed = false;
  t.after(() => {
    if (!walClosed) walWriter.close();
  });
  walWriter.prepare(`
    INSERT INTO worker_occupancy (
      member_id, subscription_id, scope_key, git_host, account_id, repo, number,
      slot, unit, acquired_at, expires_at, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('Worker-A', 'sub:acme__sample-repo:worker', SCOPE_KEY, 'github.com', 'default', REPO_SLUG, 97, 'default', 'Worker-A', FIXED_NOW, FIXED_NOW + 600_000, 'busy');

  const dryLiveWal = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(findItemByBranch(dryLiveWal.data.items, 'work/issue-97')?.reason, 'skip-occupancy-active');

  // Orphan -wal without -shm: snapshot into temp dir reads -wal without creating -shm in dataDir.
  const walBytes = fs.readFileSync(`${sb.dbPath}-wal`);
  const dbBytes = fs.readFileSync(sb.dbPath);
  walWriter.close();
  walClosed = true;
  fs.writeFileSync(sb.dbPath, dbBytes);
  fs.writeFileSync(`${sb.dbPath}-wal`, walBytes);
  try { fs.rmSync(`${sb.dbPath}-shm`); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
  const dryWalNoShm = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(fs.existsSync(`${sb.dbPath}-shm`), false, 'must not create -shm when reading orphan -wal');
  assert.equal(findItemByBranch(dryWalNoShm.data.items, 'work/issue-97')?.reason, 'skip-occupancy-active');
});

test('regression (Judge-6): missing local merge_commit_sha returns skip-verify-failed instead of skip-unmerged', async (t) => {
  const sb = makeSandbox(t);
  const wtWorkMissing = sb.addWorktree({ dir: 'work-issue-98/sample-repo', branch: 'work/issue-98', commitFile: 'f98.txt' });
  const wtSensorMissing = sb.addWorktree({ dir: 'sensor-issue-99/sample-repo', branch: 'sensor/issue-99', commitFile: 's99.txt' });
  const w99Head = gitSync(sb.primaryDir, ['commit-tree', `${wtSensorMissing.headOid}^{tree}`, '-p', wtSensorMissing.headOid, '-m', 'work 99']);
  const missingSha = 'a'.repeat(40);

  seedV8Db(sb.dbPath, { items: [{ number: 98, state: 'closed' }, { number: 99, state: 'closed' }] });
  const { execFn } = sb.createFakeExec({
    closedIssues: [{ number: 98, state: 'closed' }, { number: 99, state: 'closed' }],
    issueByNumber: { 98: { number: 98, state: 'closed' }, 99: { number: 99, state: 'closed' } },
    closedPrs: [
      { number: 701, state: 'closed', merged_at: '2026-12-20T00:00:00Z', merge_commit_sha: missingSha, base: { ref: 'main' }, head: { ref: 'work/issue-98', sha: wtWorkMissing.headOid }, body: 'Closes #98' },
      { number: 702, state: 'closed', merged_at: '2026-12-20T00:00:00Z', merge_commit_sha: missingSha, base: { ref: 'main' }, head: { ref: 'work/issue-99', sha: w99Head }, body: 'Closes #99' },
    ],
  });

  const res = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(findItemByPath(res.data.items, wtWorkMissing.path)?.reason, 'skip-verify-failed');
  assert.equal(findItemByPath(res.data.items, wtWorkMissing.path)?.reasonDetail, 'missing_merge_commit');
  assert.equal(findItemByPath(res.data.items, wtSensorMissing.path)?.reason, 'skip-verify-failed');
  assert.equal(findItemByPath(res.data.items, wtSensorMissing.path)?.reasonDetail, 'missing_merge_commit');
});

test('regression (Judge Round 2 - 1): --delete-branches serializes checkout protection via HEAD.lock, preserves original reflog, and keeps CAS OID guard', async (t) => {
  // Subcase A: primary switches right after worktree remove (before HEAD.lock) -> checked_out_in_worktree & reflog preserved;
  // Subcase B: detached worktree holds pre-existing HEAD.lock -> head_lock_active & reflog preserved;
  // Subcase C: concurrent switch in primary & detached worktree during symbolic-ref / before update-ref -d is blocked by HEAD.lock (no dangling HEAD);
  // Controls: normal delete succeeds, OID move preserved by CAS and reflog kept.
  const sb = makeSandbox(t);
  const wtPreSwitch = sb.addWorktree({ dir: 'work-issue-101/sample-repo', branch: 'work/issue-101', commitFile: 'f101.txt' });
  sb.mergeIntoOriginMain('work/issue-101');
  const wtPreHeadLock = sb.addWorktree({ dir: 'work-issue-102/sample-repo', branch: 'work/issue-102', commitFile: 'f102.txt' });
  sb.mergeIntoOriginMain('work/issue-102');
  const wtBlockedSwitch = sb.addWorktree({ dir: 'work-issue-103/sample-repo', branch: 'work/issue-103', commitFile: 'f103.txt' });
  sb.mergeIntoOriginMain('work/issue-103');
  const wtNormalDel = sb.addWorktree({ dir: 'work-issue-104/sample-repo', branch: 'work/issue-104', commitFile: 'f104.txt' });
  sb.mergeIntoOriginMain('work/issue-104');
  const wtOidMove = sb.addWorktree({ dir: 'work-issue-105/sample-repo', branch: 'work/issue-105', commitFile: 'f105.txt' });
  sb.mergeIntoOriginMain('work/issue-105');

  const reflog101Before = gitSync(sb.primaryDir, ['log', '-g', '--format=%H:%gs', 'refs/heads/work/issue-101']);
  const reflog102Before = gitSync(sb.primaryDir, ['log', '-g', '--format=%H:%gs', 'refs/heads/work/issue-102']);
  const detachedA = path.join(sb.baseDir, 'detached-a');
  gitSync(sb.primaryDir, ['worktree', 'add', '--detach', detachedA, sb.baseSha]);
  const detAGitDir = path.resolve(detachedA, gitSync(detachedA, ['rev-parse', '--git-dir']));
  const detachedB = path.join(sb.baseDir, 'detached-b');
  gitSync(sb.primaryDir, ['worktree', 'add', '--detach', detachedB, sb.baseSha]);

  seedV8Db(sb.dbPath, { items: [101, 102, 103, 104, 105].map((n) => ({ number: n, state: 'closed' })) });

  let switchedPre = false;
  let placedDetALock = false;
  let blockedPrimarySwitchErr = '';
  let blockedDetBSwitchErr = '';
  let moved105 = false;
  const detALockPath = path.join(detAGitDir, 'HEAD.lock');
  t.after(() => {
    try { fs.unlinkSync(detALockPath); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
  });

  const { execFn } = sb.createFakeExec(
    {
      closedIssues: [101, 102, 103, 104, 105].map((n) => ({ number: n, state: 'closed' })),
      issueByNumber: Object.fromEntries([101, 102, 103, 104, 105].map((n) => [n, { number: n, state: 'closed' }])),
    },
    {
      gitOverride: async (args, opts) => {
        if (args[0] === 'worktree' && args[1] === 'remove' && args.some((a) => realIfExists(a) === wtPreSwitch.path)) {
          const out = await execFileAsync(REAL_GIT, args, opts);
          if (!switchedPre) {
            switchedPre = true;
            gitSync(sb.primaryDir, ['switch', 'work/issue-101']);
          }
          return out;
        }
        if (args[0] === 'worktree' && args[1] === 'remove' && args.some((a) => realIfExists(a) === wtPreHeadLock.path)) {
          const out = await execFileAsync(REAL_GIT, args, opts);
          if (!placedDetALock) {
            placedDetALock = true;
            fs.writeFileSync(detALockPath, 'busy\n', 'utf8');
          }
          return out;
        }
        if (args[0] === 'worktree' && args[1] === 'remove' && args.some((a) => realIfExists(a) === wtBlockedSwitch.path)) {
          if (placedDetALock && fs.existsSync(detALockPath)) fs.unlinkSync(detALockPath);
          return undefined;
        }
        if (args[0] === 'update-ref' && args[1] === '-d' && args[2] === 'refs/heads/work/issue-103') {
          try { gitSync(sb.primaryDir, ['switch', 'work/issue-103']); } catch (err) { blockedPrimarySwitchErr = String(err?.stderr || err?.message); }
          try { gitSync(detachedB, ['switch', 'work/issue-103']); } catch (err) { blockedDetBSwitchErr = String(err?.stderr || err?.message); }
        }
        if (args[0] === 'update-ref' && args[1] === '-d' && args[2] === 'refs/heads/work/issue-105' && !moved105) {
          moved105 = true;
          gitSync(sb.primaryDir, ['update-ref', 'refs/heads/work/issue-105', sb.baseSha]);
        }
        return undefined;
      },
    }
  );

  const res = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.data.removed.length, 5);
  assert.deepEqual(res.data.deletedBranches.map((b) => b.branch).sort(), ['work/issue-103', 'work/issue-104']);
  assert.equal(findItemByPath(res.data.items, wtPreSwitch.path)?.branchDeleteSkipped, 'checked_out_in_worktree');
  assert.equal(findItemByPath(res.data.items, wtPreHeadLock.path)?.branchDeleteSkipped, 'head_lock_active');
  assert.equal(Boolean(findItemByPath(res.data.items, wtOidMove.path)?.branchDeleteSkipped), true);
  assert.match(blockedPrimarySwitchErr, /HEAD\.lock/);
  assert.match(blockedDetBSwitchErr, /HEAD\.lock/);
  assert.equal(gitSync(sb.primaryDir, ['rev-parse', '--verify', 'HEAD']), wtPreSwitch.headOid);
  assert.equal(gitSync(sb.primaryDir, ['log', '-g', '--format=%H:%gs', 'refs/heads/work/issue-101']), reflog101Before);
  assert.equal(gitSync(sb.primaryDir, ['rev-parse', '--verify', 'refs/heads/work/issue-102']), wtPreHeadLock.headOid);
  assert.equal(gitSync(sb.primaryDir, ['log', '-g', '--format=%H:%gs', 'refs/heads/work/issue-102']), reflog102Before);
  assert.equal(gitSync(detachedB, ['rev-parse', '--verify', 'HEAD']), sb.baseSha, 'detachedB must not become dangling HEAD');
  assert.equal(gitSync(sb.primaryDir, ['rev-parse', '--verify', 'refs/heads/work/issue-105']), sb.baseSha);
});

test('regression (Judge Round 2 - 2): global prune re-enumerates prunable entries and re-verifies protections before pruning or deleting branches', async (t) => {
  // Scenario A: open issue #208 dir disappears mid-run (during #207 comments fetch) -> skips global prune as prunable_protected & preserves #208 gitDir.
  const sbA = makeSandbox(t);
  const wt207 = sbA.addWorktree({ dir: 'work-issue-207/sample-repo', branch: 'work/issue-207', commitFile: 'f207.txt' });
  sbA.mergeIntoOriginMain('work/issue-207');
  const wt208 = sbA.addWorktree({ dir: 'work-issue-208/sample-repo', branch: 'work/issue-208', commitFile: 'f208.txt' });
  seedV8Db(sbA.dbPath, { items: [{ number: 207, state: 'closed' }, { number: 208, state: 'open' }] });

  let moved208 = false;
  const movedTarget = path.join(sbA.baseDir, 'moved-208');
  const { execFn: execFnA } = sbA.createFakeExec(
    {
      openIssues: [{ number: 208, state: 'open' }],
      closedIssues: [{ number: 207, state: 'closed' }],
      issueByNumber: { 207: { number: 207, state: 'closed' }, 208: { number: 208, state: 'open' } },
    },
    {
      onCommentsFetched: (num) => {
        if (num === 207 && !moved208) {
          moved208 = true;
          fs.renameSync(wt208.path, movedTarget);
        }
      },
    }
  );
  const resA = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply'], {
    env: sbA.makeEnv(), cwd: sbA.baseDir, execFn: execFnA, configPath: sbA.configPath, secretsPath: sbA.secretsPath,
  });
  assert.equal(resA.exitCode, 0);
  assert.equal(resA.data.stalePruned, false);
  assert.equal(resA.data.stalePruneSkippedReason, 'prunable_protected');
  assert.equal(resA.data.reasonCounts['skip-issue-open'], 1);
  assert.equal(fs.existsSync(wt208.gitDir), true, 'newly-prunable open #208 gitDir must be preserved');

  // Control: --issue 207 also preserves #208 gitDir and reports filtered_by_issue.
  const sbCtrl = makeSandbox(t);
  sbCtrl.addWorktree({ dir: 'work-issue-207/sample-repo', branch: 'work/issue-207', commitFile: 'f207.txt' });
  sbCtrl.mergeIntoOriginMain('work/issue-207');
  const wt208Ctrl = sbCtrl.addWorktree({ dir: 'work-issue-208/sample-repo', branch: 'work/issue-208', commitFile: 'f208.txt' });
  fs.rmSync(wt208Ctrl.path, { recursive: true, force: true });
  seedV8Db(sbCtrl.dbPath, { items: [{ number: 207, state: 'closed' }, { number: 208, state: 'open' }] });
  const resCtrl = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--issue', '207'], {
    env: sbCtrl.makeEnv(), cwd: sbCtrl.baseDir,
    execFn: sbCtrl.createFakeExec({
      openIssues: [{ number: 208, state: 'open' }],
      closedIssues: [{ number: 207, state: 'closed' }],
      issueByNumber: { 207: { number: 207, state: 'closed' }, 208: { number: 208, state: 'open' } },
    }).execFn,
    configPath: sbCtrl.configPath, secretsPath: sbCtrl.secretsPath,
  });
  assert.equal(resCtrl.data.stalePruned, false);
  assert.equal(resCtrl.data.stalePruneSkippedReason, 'filtered_by_issue');
  assert.equal(fs.existsSync(wt208Ctrl.gitDir), true);

  // Scenario B: initial prunable merged #207 gets active worker_occupancy while #208 comments are fetched -> skips global prune, keeps #207 gitDir & branch!
  const sbB = makeSandbox(t);
  const wtB207 = sbB.addWorktree({ dir: 'work-issue-207/sample-repo', branch: 'work/issue-207', commitFile: 'f207.txt' });
  sbB.mergeIntoOriginMain('work/issue-207');
  fs.rmSync(wtB207.path, { recursive: true, force: true });
  const wtB208 = sbB.addWorktree({ dir: 'work-issue-208/sample-repo', branch: 'work/issue-208', commitFile: 'f208.txt' });
  sbB.mergeIntoOriginMain('work/issue-208');
  seedV8Db(sbB.dbPath, { items: [{ number: 207, state: 'closed' }, { number: 208, state: 'closed' }] });

  let occInjected = false;
  const { execFn: execFnB } = sbB.createFakeExec(
    {
      closedIssues: [{ number: 207, state: 'closed' }, { number: 208, state: 'closed' }],
      issueByNumber: { 207: { number: 207, state: 'closed' }, 208: { number: 208, state: 'closed' } },
    },
    {
      onCommentsFetched: (num) => {
        if (num === 208 && !occInjected) {
          occInjected = true;
          const occConn = new DatabaseSync(sbB.dbPath);
          try {
            occConn.prepare(`
              INSERT INTO worker_occupancy (
                member_id, subscription_id, scope_key, git_host, account_id, repo, number,
                slot, unit, acquired_at, expires_at, status
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run('Worker-A', 'sub:acme__sample-repo:worker', SCOPE_KEY, 'github.com', 'default', REPO_SLUG, 207, 'default', 'Worker-A', FIXED_NOW, FIXED_NOW + 600_000, 'busy');
          } finally {
            occConn.close();
          }
        }
      },
    }
  );
  const resB = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sbB.makeEnv(), cwd: sbB.baseDir, execFn: execFnB, configPath: sbB.configPath, secretsPath: sbB.secretsPath,
  });
  assert.equal(resB.exitCode, 0);
  assert.equal(resB.data.stalePruned, false);
  assert.equal(resB.data.stalePruneSkippedReason, 'prunable_protected');
  assert.equal(findItemByBranch(resB.data.items, 'work/issue-207')?.reason, 'skip-occupancy-active');
  assert.equal(fs.existsSync(wtB207.gitDir), true, 'occupied prunable #207 gitDir must be preserved');
  assert.equal(gitSync(sbB.primaryDir, ['rev-parse', '--verify', 'refs/heads/work/issue-207']), wtB207.headOid);
  assert.equal(resB.data.deletedBranches.some((b) => b.branch === 'work/issue-207'), false);
  assert.equal(resB.data.removed.some((r) => r.issueNumber === 208), true);
  assert.equal(resB.data.deletedBranches.some((b) => b.branch === 'work/issue-208'), true);
});

test('regression (Judge Round 2 - 3): Tier 3 classifies missing local pr.head.sha as skip-verify-failed while passing valid fallback proof', async (t) => {
  const sb = makeSandbox(t);
  const wtMissingHead = sb.addWorktree({ dir: 'sensor-issue-103/sample-repo', branch: 'sensor/issue-103', commitFile: 's103.txt' });
  const squash103 = sb.createSquashCommitOnOriginMain('w103.txt', 'ok\n', 'squash 103');
  const missingHeadSha = 'b'.repeat(40);

  const wtFallbackPass = sb.addWorktree({ dir: 'sensor-issue-104/sample-repo', branch: 'sensor/issue-104', commitFile: 's104.txt' });
  const w104ValidHead = gitSync(sb.primaryDir, ['commit-tree', `${wtFallbackPass.headOid}^{tree}`, '-p', wtFallbackPass.headOid, '-m', 'work 104']);
  const squash104 = sb.createSquashCommitOnOriginMain('w104.txt', 'ok\n', 'squash 104');

  const wtNonAncestor = sb.addWorktree({ dir: 'sensor-issue-105/sample-repo', branch: 'sensor/issue-105', commitFile: 's105.txt' });
  const unrelatedWork105 = gitSync(sb.primaryDir, ['commit-tree', `${sb.baseSha}^{tree}`, '-p', sb.baseSha, '-m', 'unrelated 105']);
  const squash105 = sb.createSquashCommitOnOriginMain('w105.txt', 'ok\n', 'squash 105');

  seedV8Db(sb.dbPath, { items: [103, 104, 105].map((n) => ({ number: n, state: 'closed' })) });
  const ghState = {
    closedIssues: [103, 104, 105].map((n) => ({ number: n, state: 'closed' })),
    issueByNumber: Object.fromEntries([103, 104, 105].map((n) => [n, { number: n, state: 'closed' }])),
    closedPrs: [
      { number: 801, state: 'closed', merged_at: '2026-12-20T00:00:00Z', merge_commit_sha: squash103, base: { ref: 'main' }, head: { ref: 'work/issue-103', sha: missingHeadSha }, body: 'Closes #103' },
      { number: 802, state: 'closed', merged_at: '2026-12-20T00:00:00Z', merge_commit_sha: squash104, base: { ref: 'main' }, head: { ref: 'work/issue-104-a', sha: missingHeadSha }, body: 'Closes #104' },
      { number: 803, state: 'closed', merged_at: '2026-12-20T00:00:00Z', merge_commit_sha: squash104, base: { ref: 'main' }, head: { ref: 'work/issue-104-b', sha: w104ValidHead }, body: 'Closes #104' },
      { number: 804, state: 'closed', merged_at: '2026-12-20T00:00:00Z', merge_commit_sha: squash105, base: { ref: 'main' }, head: { ref: 'work/issue-105', sha: unrelatedWork105 }, body: 'Closes #105' },
    ],
  };

  const resMissing = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn: sb.createFakeExec(ghState).execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(resMissing.exitCode, 0);
  assert.equal(findItemByPath(resMissing.data.items, wtMissingHead.path)?.reason, 'skip-verify-failed');
  assert.equal(findItemByPath(resMissing.data.items, wtMissingHead.path)?.reasonDetail, 'missing_pr_head_commit');
  assert.equal(findItemByPath(resMissing.data.items, wtFallbackPass.path)?.reason, 'prune-ready');
  assert.equal(findItemByPath(resMissing.data.items, wtNonAncestor.path)?.reason, 'skip-unmerged');

  // Same fixture with existing matching head SHA for #103 -> prune-ready.
  const w103ValidHead = gitSync(sb.primaryDir, ['commit-tree', `${wtMissingHead.headOid}^{tree}`, '-p', wtMissingHead.headOid, '-m', 'work 103']);
  ghState.closedPrs[0].head.sha = w103ValidHead;
  const resValid = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn: sb.createFakeExec(ghState).execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(resValid.exitCode, 0);
  assert.equal(findItemByPath(resValid.data.items, wtMissingHead.path)?.reason, 'prune-ready');
});

test('regression (Judge Round 3 - 1): unrecoverable branch restore failure records failed, exits 1, and stops subsequent destructive ops', async (t) => {
  const sb = makeSandbox(t);
  const wtFirst = sb.addWorktree({ dir: 'work-issue-301/sample-repo', branch: 'work/issue-301', commitFile: 'f301.txt' });
  sb.mergeIntoOriginMain('work/issue-301');
  const wtSecond = sb.addWorktree({ dir: 'work-issue-302/sample-repo', branch: 'work/issue-302', commitFile: 'f302.txt' });
  sb.mergeIntoOriginMain('work/issue-302');
  fs.symlinkSync(path.join(sb.primaryDir, 'node_modules'), path.join(wtSecond.path, 'node_modules'));
  const wtPrunable = sb.addWorktree({ dir: 'work-issue-303/sample-repo', branch: 'work/issue-303', commitFile: 'f303.txt' });
  sb.mergeIntoOriginMain('work/issue-303');
  fs.rmSync(wtPrunable.path, { recursive: true, force: true });
  const newWt = path.join(sb.baseDir, 'late-wt-301');
  gitSync(sb.primaryDir, ['worktree', 'add', '--detach', newWt, sb.baseSha]);
  const newGitDir = path.resolve(newWt, gitSync(newWt, ['rev-parse', '--git-dir']));

  seedV8Db(sb.dbPath, { items: [301, 302, 303].map((n) => ({ number: n, state: 'closed' })) });

  const refLockPath = path.join(sb.primaryDir, '.git', 'refs', 'heads', 'work', 'issue-301.lock');
  t.after(() => {
    try { fs.unlinkSync(refLockPath); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
  });

  let deleted301 = false;
  const { execFn } = sb.createFakeExec(
    {
      closedIssues: [301, 302, 303].map((n) => ({ number: n, state: 'closed' })),
      issueByNumber: Object.fromEntries([301, 302, 303].map((n) => [n, { number: n, state: 'closed' }])),
    },
    {
      gitOverride: async (args, opts) => {
        if (args[0] === 'update-ref' && args[1] === '-d' && args[2] === 'refs/heads/work/issue-301') {
          const out = await execFileAsync(REAL_GIT, args, opts);
          deleted301 = true;
          // Simulate linked worktree pointing HEAD to the deleted branch while another writer holds the ref lock during restore.
          fs.mkdirSync(path.dirname(refLockPath), { recursive: true });
          fs.writeFileSync(refLockPath, 'other-writer\n', 'utf8');
          fs.writeFileSync(path.join(newGitDir, 'HEAD'), 'ref: refs/heads/work/issue-301\n', 'utf8');
          return out;
        }
        return undefined;
      },
    }
  );

  const res = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sb.makeEnv(), cwd: sb.baseDir, execFn, configPath: sb.configPath, secretsPath: sb.secretsPath,
  });
  assert.equal(deleted301, true);
  assert.equal(res.exitCode, 1, 'unrecoverable branch restore failure must exit 1');
  assert.equal(res.ok, false);
  assert.equal(res.data.ok, false);
  assert.equal(res.data.failed.length, 1);
  assert.equal(res.data.failed[0].branch, 'work/issue-301');
  assert.equal(res.data.failed[0].branchRestoreFailed, true);
  assert.match(res.data.failed[0].error, /branch delete restore failed/i);
  assert.equal(res.data.deletedBranches.length, 0);
  assert.equal(fs.existsSync(wtSecond.path), true, 'subsequent worktree must not be removed after fatal error');
  assert.equal(fs.lstatSync(path.join(wtSecond.path, 'node_modules')).isSymbolicLink(), true);
  assert.equal(gitSync(sb.primaryDir, ['rev-parse', '--verify', 'refs/heads/work/issue-302']), wtSecond.headOid);
  assert.equal(res.data.stalePruned, false);
  assert.equal(res.data.stalePruneSkippedReason, 'aborted_after_fatal_error');
  assert.equal(fs.existsSync(wtPrunable.gitDir), true, 'prunable gitDir must stay untouched after fatal abort');

  // Subcase B: primary repo HEAD points to deleted branch when restore fails due to .lock -> exits 1 and halts remaining items.
  const sbP = makeSandbox(t);
  const wtP1 = sbP.addWorktree({ dir: 'work-issue-311/sample-repo', branch: 'work/issue-311', commitFile: 'f311.txt' });
  sbP.mergeIntoOriginMain('work/issue-311');
  const wtP2 = sbP.addWorktree({ dir: 'work-issue-312/sample-repo', branch: 'work/issue-312', commitFile: 'f312.txt' });
  sbP.mergeIntoOriginMain('work/issue-312');
  seedV8Db(sbP.dbPath, { items: [311, 312].map((n) => ({ number: n, state: 'closed' })) });
  const pLockPath = path.join(sbP.primaryDir, '.git', 'refs', 'heads', 'work', 'issue-311.lock');
  t.after(() => {
    try { fs.unlinkSync(pLockPath); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
  });
  const { execFn: execFnP } = sbP.createFakeExec(
    {
      closedIssues: [311, 312].map((n) => ({ number: n, state: 'closed' })),
      issueByNumber: { 311: { number: 311, state: 'closed' }, 312: { number: 312, state: 'closed' } },
    },
    {
      gitOverride: async (args, opts) => {
        if (args[0] === 'update-ref' && args[1] === '-d' && args[2] === 'refs/heads/work/issue-311') {
          const out = await execFileAsync(REAL_GIT, args, opts);
          fs.mkdirSync(path.dirname(pLockPath), { recursive: true });
          fs.writeFileSync(pLockPath, 'other-writer\n', 'utf8');
          fs.writeFileSync(path.join(sbP.primaryDir, '.git', 'HEAD'), 'ref: refs/heads/work/issue-311\n', 'utf8');
          return out;
        }
        return undefined;
      },
    }
  );
  const resP = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sbP.makeEnv(), cwd: sbP.baseDir, execFn: execFnP, configPath: sbP.configPath, secretsPath: sbP.secretsPath,
  });
  assert.equal(resP.exitCode, 1);
  assert.equal(resP.data.ok, false);
  assert.equal(resP.data.failed.length, 1);
  assert.equal(resP.data.failed[0].branch, 'work/issue-311');
  assert.equal(resP.data.failed[0].branchRestoreFailed, true);
  assert.equal(resP.data.deletedBranches.length, 0);
  assert.equal(fs.existsSync(wtP2.path), true);
  assert.equal(gitSync(sbP.primaryDir, ['rev-parse', '--verify', 'refs/heads/work/issue-312']), wtP2.headOid);
  assert.throws(() => gitSync(sbP.primaryDir, ['rev-parse', '--verify', 'HEAD']));
  assert.equal(Boolean(findItemByPath(resP.data.items, wtP1.path)?.reason === 'failed'), true);
});

test('regression (Judge Round 3 - 2): global prune completes all remote checks before taking fresh local snapshot across all 3 race timings', async (t) => {
  // Timing 1: #207 & #208 both merged & prunable; comments order #207, #208, #207, #208; on 4th read (#208) write occupancy for #207.
  const sb1 = makeSandbox(t);
  const wt1_207 = sb1.addWorktree({ dir: 'work-issue-207/sample-repo', branch: 'work/issue-207', commitFile: 'f207.txt' });
  sb1.mergeIntoOriginMain('work/issue-207');
  fs.rmSync(wt1_207.path, { recursive: true, force: true });
  const wt1_208 = sb1.addWorktree({ dir: 'work-issue-208/sample-repo', branch: 'work/issue-208', commitFile: 'f208.txt' });
  sb1.mergeIntoOriginMain('work/issue-208');
  fs.rmSync(wt1_208.path, { recursive: true, force: true });
  seedV8Db(sb1.dbPath, { items: [{ number: 207, state: 'closed' }, { number: 208, state: 'closed' }] });

  const commentSeq1 = [];
  const { execFn: execFn1 } = sb1.createFakeExec(
    {
      closedIssues: [{ number: 207, state: 'closed' }, { number: 208, state: 'closed' }],
      issueByNumber: { 207: { number: 207, state: 'closed' }, 208: { number: 208, state: 'closed' } },
    },
    {
      onCommentsFetched: (num) => {
        commentSeq1.push(num);
        if (commentSeq1.length === 4 && num === 208) {
          const occConn = new DatabaseSync(sb1.dbPath);
          try {
            occConn.prepare(`
              INSERT INTO worker_occupancy (
                member_id, subscription_id, scope_key, git_host, account_id, repo, number,
                slot, unit, acquired_at, expires_at, status
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run('Worker-A', 'sub:acme__sample-repo:worker', SCOPE_KEY, 'github.com', 'default', REPO_SLUG, 207, 'default', 'Worker-A', FIXED_NOW, FIXED_NOW + 600_000, 'busy');
          } finally {
            occConn.close();
          }
        }
      },
    }
  );
  const res1 = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sb1.makeEnv(), cwd: sb1.baseDir, execFn: execFn1, configPath: sb1.configPath, secretsPath: sb1.secretsPath,
  });
  assert.deepEqual(commentSeq1, [207, 208, 207, 208]);
  assert.equal(res1.exitCode, 0);
  assert.equal(res1.data.stalePruned, false);
  assert.equal(res1.data.stalePruneSkippedReason, 'prunable_protected');
  assert.equal(res1.data.removed.length, 0);
  assert.equal(findItemByBranch(res1.data.items, 'work/issue-207')?.reason, 'skip-occupancy-active');
  assert.equal(fs.existsSync(wt1_207.gitDir), true);
  assert.equal(fs.existsSync(wt1_208.gitDir), true);
  assert.equal(gitSync(sb1.primaryDir, ['rev-parse', '--verify', 'refs/heads/work/issue-207']), wt1_207.headOid);
  assert.equal(gitSync(sb1.primaryDir, ['rev-parse', '--verify', 'refs/heads/work/issue-208']), wt1_208.headOid);
  assert.equal(res1.data.deletedBranches.length, 0);

  // Timing 2: #207 merged & prunable, #208 open; on 2nd read of #207 comments, move #208 dir away.
  const sb2 = makeSandbox(t);
  const wt2_207 = sb2.addWorktree({ dir: 'work-issue-207/sample-repo', branch: 'work/issue-207', commitFile: 'f207.txt' });
  sb2.mergeIntoOriginMain('work/issue-207');
  fs.rmSync(wt2_207.path, { recursive: true, force: true });
  const wt2_208 = sb2.addWorktree({ dir: 'work-issue-208/sample-repo', branch: 'work/issue-208', commitFile: 'f208.txt' });
  seedV8Db(sb2.dbPath, { items: [{ number: 207, state: 'closed' }, { number: 208, state: 'open' }] });

  let reads207_2 = 0;
  const { execFn: execFn2 } = sb2.createFakeExec(
    {
      openIssues: [{ number: 208, state: 'open' }],
      closedIssues: [{ number: 207, state: 'closed' }],
      issueByNumber: { 207: { number: 207, state: 'closed' }, 208: { number: 208, state: 'open' } },
    },
    {
      onCommentsFetched: (num) => {
        if (num === 207) {
          reads207_2 += 1;
          if (reads207_2 === 2) fs.renameSync(wt2_208.path, path.join(sb2.baseDir, 'moved-208'));
        }
      },
    }
  );
  const res2 = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sb2.makeEnv(), cwd: sb2.baseDir, execFn: execFn2, configPath: sb2.configPath, secretsPath: sb2.secretsPath,
  });
  assert.equal(res2.exitCode, 0);
  assert.equal(res2.data.stalePruned, false);
  assert.equal(res2.data.stalePruneSkippedReason, 'prunable_protected');
  assert.equal(res2.data.reasonCounts['skip-issue-open'], 1);
  assert.equal(res2.data.removed.length, 0);
  assert.equal(fs.existsSync(wt2_208.gitDir), true, 'open #208 gitDir must be preserved');
  assert.equal(fs.existsSync(wt2_207.gitDir), true, '#207 gitDir must be preserved when global prune skipped');
  assert.equal(gitSync(sb2.primaryDir, ['rev-parse', '--verify', 'refs/heads/work/issue-207']), wt2_207.headOid);
  assert.equal(gitSync(sb2.primaryDir, ['rev-parse', '--verify', 'refs/heads/work/issue-208']), wt2_208.headOid);

  // Timing 3: #207 initially prunable; on 2nd read of #207 comments, restore dir, switch to personal (same OID), move dir away again.
  const sb3 = makeSandbox(t);
  const wt3_207 = sb3.addWorktree({ dir: 'work-issue-207/sample-repo', branch: 'work/issue-207', commitFile: 'f207.txt' });
  sb3.mergeIntoOriginMain('work/issue-207');
  const tempParked = path.join(sb3.baseDir, 'parked-207');
  fs.renameSync(wt3_207.path, tempParked);
  seedV8Db(sb3.dbPath, { items: [{ number: 207, state: 'closed' }] });

  let reads207_3 = 0;
  const { execFn: execFn3 } = sb3.createFakeExec(
    {
      closedIssues: [{ number: 207, state: 'closed' }],
      issueByNumber: { 207: { number: 207, state: 'closed' } },
    },
    {
      onCommentsFetched: (num) => {
        if (num === 207) {
          reads207_3 += 1;
          if (reads207_3 === 2) {
            fs.renameSync(tempParked, wt3_207.path);
            gitSync(wt3_207.path, ['switch', '-c', 'personal']);
            fs.renameSync(wt3_207.path, tempParked);
          }
        }
      },
    }
  );
  const res3 = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sb3.makeEnv(), cwd: sb3.baseDir, execFn: execFn3, configPath: sb3.configPath, secretsPath: sb3.secretsPath,
  });
  assert.equal(res3.exitCode, 0);
  assert.equal(res3.data.stalePruned, false);
  assert.equal(res3.data.stalePruneSkippedReason, 'prunable_protected');
  assert.equal(res3.data.removed.length, 0);
  assert.equal(findItemByPath(res3.data.items, wt3_207.path)?.reason, 'skip-unparseable-issue');
  assert.equal(findItemByPath(res3.data.items, wt3_207.path)?.reasonDetail, 'toctou_unparseable-issue');
  assert.equal(fs.existsSync(wt3_207.gitDir), true, 're-branched prunable gitDir must be preserved');
  assert.equal(gitSync(sb3.primaryDir, ['rev-parse', '--verify', 'refs/heads/work/issue-207']), wt3_207.headOid);
  assert.equal(gitSync(sb3.primaryDir, ['rev-parse', '--verify', 'refs/heads/personal']), wt3_207.headOid);
  assert.equal(res3.data.deletedBranches.length, 0);
});

test('regression (Judge Round 4): git worktree add is mutually exclusive with --delete-branches and pre-lock checkouts preserve reflog and HEAD', async (t) => {
  // Case A: Concurrent `git worktree add` during `rev-parse --git-dir --git-common-dir` AND right before `update-ref -d` are both blocked by worktrees mutex;
  // also verify empty `.git/worktrees` dir created for mutex is cleaned up when no linked worktrees remain.
  const sbA = makeSandbox(t);
  const wtA = sbA.addWorktree({ dir: 'work-issue-401/sample-repo', branch: 'work/issue-401', commitFile: 'f401.txt' });
  sbA.mergeIntoOriginMain('work/issue-401');
  const detachedA = path.join(sbA.baseDir, 'detached-401');
  gitSync(sbA.primaryDir, ['worktree', 'add', '--detach', detachedA, sbA.baseSha]);
  seedV8Db(sbA.dbPath, { items: [{ number: 401, state: 'closed' }] });

  let blockedDuringRevParse = '';
  let blockedBeforeDelete = '';
  let hitRevParseAfterRemove = false;
  const { execFn: execFnA } = sbA.createFakeExec(
    { closedIssues: [{ number: 401, state: 'closed' }], issueByNumber: { 401: { number: 401, state: 'closed' } } },
    {
      gitOverride: async (args, opts) => {
        if (args[0] === 'rev-parse' && args[1] === '--git-dir' && args[2] === '--git-common-dir'
          && !fs.existsSync(wtA.path) && !hitRevParseAfterRemove) {
          hitRevParseAfterRemove = true;
          try {
            gitSync(sbA.primaryDir, ['worktree', 'add', path.join(sbA.baseDir, 'race-revparse'), wtA.branch]);
          } catch (err) {
            blockedDuringRevParse = String(err?.stderr || err?.message);
          }
        }
        if (args[0] === 'update-ref' && args[1] === '-d' && args[2] === `refs/heads/${wtA.branch}`) {
          try {
            gitSync(sbA.primaryDir, ['worktree', 'add', path.join(sbA.baseDir, 'race-updateref'), wtA.branch]);
          } catch (err) {
            blockedBeforeDelete = String(err?.stderr || err?.message);
          }
        }
        return undefined;
      },
    }
  );
  const resA = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sbA.makeEnv(), cwd: sbA.baseDir, execFn: execFnA, configPath: sbA.configPath, secretsPath: sbA.secretsPath,
  });
  assert.equal(resA.exitCode, 0);
  assert.equal(hitRevParseAfterRemove, true);
  assert.match(blockedDuringRevParse, /Permission denied/i);
  assert.match(blockedBeforeDelete, /Permission denied/i);
  assert.equal(fs.existsSync(path.join(sbA.baseDir, 'race-revparse')), false);
  assert.equal(fs.existsSync(path.join(sbA.baseDir, 'race-updateref')), false);
  assert.deepEqual(resA.data.deletedBranches.map((b) => b.branch), ['work/issue-401']);
  assert.equal(fs.existsSync(path.join(sbA.primaryDir, '.git', 'worktrees.lock')), false);
  assert.equal((fs.statSync(path.join(sbA.primaryDir, '.git', 'worktrees')).mode & 0o200) !== 0, true);

  // Case B: `git worktree add` runs BEFORE mutex acquisition (during `worktree remove`) -> detected before delete, preserves branch, original reflog, and continuous HEAD resolution.
  const sbB = makeSandbox(t);
  const wtB = sbB.addWorktree({ dir: 'work-issue-402/sample-repo', branch: 'work/issue-402', commitFile: 'f402.txt' });
  sbB.mergeIntoOriginMain('work/issue-402');
  const reflogB = gitSync(sbB.primaryDir, ['log', '-g', '--format=%H:%gs', `refs/heads/${wtB.branch}`]);
  seedV8Db(sbB.dbPath, { items: [{ number: 402, state: 'closed' }] });

  const newTreeB = path.join(sbB.baseDir, 'new-tree-402');
  let addedBeforeMutex = false;
  const { execFn: execFnB } = sbB.createFakeExec(
    { closedIssues: [{ number: 402, state: 'closed' }], issueByNumber: { 402: { number: 402, state: 'closed' } } },
    {
      gitOverride: async (args, opts) => {
        if (args[0] === 'worktree' && args[1] === 'remove' && args.some((a) => realIfExists(a) === wtB.path) && !addedBeforeMutex) {
          const out = await execFileAsync(REAL_GIT, args, opts);
          addedBeforeMutex = true;
          gitSync(sbB.primaryDir, ['worktree', 'add', newTreeB, wtB.branch]);
          return out;
        }
        return undefined;
      },
    }
  );
  const resB = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sbB.makeEnv(), cwd: sbB.baseDir, execFn: execFnB, configPath: sbB.configPath, secretsPath: sbB.secretsPath,
  });
  assert.equal(resB.exitCode, 0);
  assert.equal(addedBeforeMutex, true);
  assert.equal(resB.data.removed.length, 1);
  assert.equal(resB.data.deletedBranches.length, 0);
  assert.equal(findItemByPath(resB.data.items, wtB.path)?.branchDeleteSkipped, 'checked_out_in_worktree');
  assert.equal(gitSync(newTreeB, ['symbolic-ref', 'HEAD']), `refs/heads/${wtB.branch}`);
  assert.equal(gitSync(newTreeB, ['rev-parse', '--verify', 'HEAD']), wtB.headOid);
  assert.equal(gitSync(sbB.primaryDir, ['log', '-g', '--format=%H:%gs', `refs/heads/${wtB.branch}`]), reflogB);

  // Case C: Pre-existing `worktrees.lock` or read-only `.git/worktrees` cannot guarantee mutex -> fail-closed skips branch delete & preserves reflog;
  // plus clean single-worktree delete removes temporary `.git/worktrees` dir cleanly.
  const sbC = makeSandbox(t);
  const wtC1 = sbC.addWorktree({ dir: 'work-issue-403/sample-repo', branch: 'work/issue-403', commitFile: 'f403.txt' });
  sbC.mergeIntoOriginMain('work/issue-403');
  const reflogC1 = gitSync(sbC.primaryDir, ['log', '-g', '--format=%H:%gs', `refs/heads/${wtC1.branch}`]);
  seedV8Db(sbC.dbPath, { items: [{ number: 403, state: 'closed' }] });
  const wtLockPath = path.join(sbC.primaryDir, '.git', 'worktrees.lock');
  t.after(() => { try { fs.unlinkSync(wtLockPath); } catch (err) { if (err?.code !== 'ENOENT') throw err; } });
  const { execFn: execFnC } = sbC.createFakeExec(
    { closedIssues: [{ number: 403, state: 'closed' }], issueByNumber: { 403: { number: 403, state: 'closed' } } },
    {
      gitOverride: async (args, opts) => {
        if (args[0] === 'worktree' && args[1] === 'remove' && args.some((a) => realIfExists(a) === wtC1.path)) {
          const out = await execFileAsync(REAL_GIT, args, opts);
          fs.writeFileSync(wtLockPath, 'other-prune\n', 'utf8');
          return out;
        }
        return undefined;
      },
    }
  );
  const resC = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sbC.makeEnv(), cwd: sbC.baseDir, execFn: execFnC, configPath: sbC.configPath, secretsPath: sbC.secretsPath,
  });
  assert.equal(resC.exitCode, 0);
  assert.equal(resC.data.deletedBranches.length, 0);
  assert.equal(findItemByPath(resC.data.items, wtC1.path)?.branchDeleteSkipped, 'worktree_lock_active');
  assert.equal(gitSync(sbC.primaryDir, ['rev-parse', '--verify', `refs/heads/${wtC1.branch}`]), wtC1.headOid);
  assert.equal(gitSync(sbC.primaryDir, ['log', '-g', '--format=%H:%gs', `refs/heads/${wtC1.branch}`]), reflogC1);
  assert.equal(fs.existsSync(wtLockPath), true, 'pre-existing worktrees.lock must not be deleted');

  // Case D: Normal delete of sole linked worktree removes branch and leaves no stale `.git/worktrees` dir.
  const sbD = makeSandbox(t);
  const wtD = sbD.addWorktree({ dir: 'work-issue-404/sample-repo', branch: 'work/issue-404', commitFile: 'f404.txt' });
  sbD.mergeIntoOriginMain('work/issue-404');
  seedV8Db(sbD.dbPath, { items: [{ number: 404, state: 'closed' }] });
  const resD = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sbD.makeEnv(), cwd: sbD.baseDir,
    execFn: sbD.createFakeExec({ closedIssues: [{ number: 404, state: 'closed' }], issueByNumber: { 404: { number: 404, state: 'closed' } } }).execFn,
    configPath: sbD.configPath, secretsPath: sbD.secretsPath,
  });
  assert.equal(resD.exitCode, 0);
  assert.deepEqual(resD.data.deletedBranches.map((b) => b.branch), ['work/issue-404']);
  assert.equal(fs.existsSync(path.join(sbD.primaryDir, '.git', 'worktrees')), false);
  assert.equal(fs.existsSync(path.join(sbD.primaryDir, '.git', 'worktrees.lock')), false);
  assert.equal(fs.existsSync(wtD.path), false);

  // Case E: Pre-existing read-only `.git/worktrees` (0o555) -> skips branch delete (`worktree_lock_active`), keeps 0o555 and reflog.
  const sbE = makeSandbox(t);
  const wtE = sbE.addWorktree({ dir: 'work-issue-405/sample-repo', branch: 'work/issue-405', commitFile: 'f405.txt' });
  sbE.mergeIntoOriginMain('work/issue-405');
  const reflogE = gitSync(sbE.primaryDir, ['log', '-g', '--format=%H:%gs', `refs/heads/${wtE.branch}`]);
  const detE = path.join(sbE.baseDir, 'detached-405');
  gitSync(sbE.primaryDir, ['worktree', 'add', '--detach', detE, sbE.baseSha]);
  const wtDirE = path.join(sbE.primaryDir, '.git', 'worktrees');
  t.after(() => { try { fs.chmodSync(wtDirE, 0o755); } catch (err) { if (err?.code !== 'ENOENT') throw err; } });
  seedV8Db(sbE.dbPath, { items: [{ number: 405, state: 'closed' }] });
  const { execFn: execFnE } = sbE.createFakeExec(
    { closedIssues: [{ number: 405, state: 'closed' }], issueByNumber: { 405: { number: 405, state: 'closed' } } },
    {
      gitOverride: async (args, opts) => {
        if (args[0] === 'worktree' && args[1] === 'remove' && args.some((a) => realIfExists(a) === wtE.path)) {
          const out = await execFileAsync(REAL_GIT, args, opts);
          fs.chmodSync(wtDirE, 0o555);
          return out;
        }
        return undefined;
      },
    }
  );
  const resE = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sbE.makeEnv(), cwd: sbE.baseDir, execFn: execFnE, configPath: sbE.configPath, secretsPath: sbE.secretsPath,
  });
  assert.equal(resE.exitCode, 0);
  assert.equal(findItemByPath(resE.data.items, wtE.path)?.branchDeleteSkipped, 'worktree_lock_active');
  assert.equal(resE.data.deletedBranches.length, 0);
  assert.equal((fs.statSync(wtDirE).mode & 0o777), 0o555);
  assert.equal(gitSync(sbE.primaryDir, ['log', '-g', '--format=%H:%gs', `refs/heads/${wtE.branch}`]), reflogE);
  fs.chmodSync(wtDirE, 0o755);

  // Case F: Unexpected half-created admin entry under `.git/worktrees/` -> skips branch delete (`worktree_list_changed`) & keeps reflog.
  const sbF = makeSandbox(t);
  const wtF = sbF.addWorktree({ dir: 'work-issue-406/sample-repo', branch: 'work/issue-406', commitFile: 'f406.txt' });
  sbF.mergeIntoOriginMain('work/issue-406');
  const reflogF = gitSync(sbF.primaryDir, ['log', '-g', '--format=%H:%gs', `refs/heads/${wtF.branch}`]);
  seedV8Db(sbF.dbPath, { items: [{ number: 406, state: 'closed' }] });
  const { execFn: execFnF } = sbF.createFakeExec(
    { closedIssues: [{ number: 406, state: 'closed' }], issueByNumber: { 406: { number: 406, state: 'closed' } } },
    {
      gitOverride: async (args, opts) => {
        if (args[0] === 'worktree' && args[1] === 'remove' && args.some((a) => realIfExists(a) === wtF.path)) {
          const out = await execFileAsync(REAL_GIT, args, opts);
          fs.mkdirSync(path.join(sbF.primaryDir, '.git', 'worktrees', 'half-baked'), { recursive: true });
          return out;
        }
        return undefined;
      },
    }
  );
  const resF = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sbF.makeEnv(), cwd: sbF.baseDir, execFn: execFnF, configPath: sbF.configPath, secretsPath: sbF.secretsPath,
  });
  assert.equal(resF.exitCode, 0);
  assert.equal(findItemByPath(resF.data.items, wtF.path)?.branchDeleteSkipped, 'worktree_list_changed');
  assert.equal(resF.data.deletedBranches.length, 0);
  assert.equal(gitSync(sbF.primaryDir, ['rev-parse', '--verify', `refs/heads/${wtF.branch}`]), wtF.headOid);
  assert.equal(gitSync(sbF.primaryDir, ['log', '-g', '--format=%H:%gs', `refs/heads/${wtF.branch}`]), reflogF);
});

test('regression (Judge Round 5 - 1): worktrees mutex preserves special mode bits (02775, 01775, 03775) across success, skip, rollback, and controls', async (t) => {
  // Success path: 02775, 01775, 03775 all preserved after --apply --delete-branches with a remaining detached worktree.
  for (const [idx, specialMode] of [0o2775, 0o1775, 0o3775].entries()) {
    const sb = makeSandbox(t);
    const num = 500 + idx;
    const wt = sb.addWorktree({ dir: `work-issue-${num}/sample-repo`, branch: `work/issue-${num}`, commitFile: `f${num}.txt` });
    sb.mergeIntoOriginMain(`work/issue-${num}`);
    const det = path.join(sb.baseDir, `det-${num}`);
    gitSync(sb.primaryDir, ['worktree', 'add', '--detach', det, sb.baseSha]);
    const wtDir = path.join(sb.primaryDir, '.git', 'worktrees');
    fs.chmodSync(wtDir, specialMode);
    seedV8Db(sb.dbPath, { items: [{ number: num, state: 'closed' }] });

    const res = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
      env: sb.makeEnv(),
      cwd: sb.baseDir,
      execFn: sb.createFakeExec({ closedIssues: [{ number: num, state: 'closed' }], issueByNumber: { [num]: { number: num, state: 'closed' } } }).execFn,
      configPath: sb.configPath,
      secretsPath: sb.secretsPath,
    });
    assert.equal(res.exitCode, 0);
    assert.deepEqual(res.data.deletedBranches.map((b) => b.branch), [`work/issue-${num}`]);
    assert.equal(fs.existsSync(wt.path), false);
    assert.equal(fs.statSync(wtDir).mode & 0o7777, specialMode, `mode ${specialMode.toString(8)} must be preserved after branch delete`);
  }

  // Skip path (external HEAD.lock on detached worktree) & control commands (--dry-run --delete-branches, --apply alone) preserve 03775 and external lock.
  for (const modeBits of [0o2775, 0o1775, 0o3775]) {
    const sbSkip = makeSandbox(t);
    const wtSkip = sbSkip.addWorktree({ dir: 'work-issue-510/sample-repo', branch: 'work/issue-510', commitFile: 'f510.txt' });
    sbSkip.mergeIntoOriginMain('work/issue-510');
    const detSkip = path.join(sbSkip.baseDir, 'det-510');
    gitSync(sbSkip.primaryDir, ['worktree', 'add', '--detach', detSkip, sbSkip.baseSha]);
    const detGitDir = path.resolve(detSkip, gitSync(detSkip, ['rev-parse', '--git-dir']));
    const extHeadLock = path.join(detGitDir, 'HEAD.lock');
    fs.writeFileSync(extHeadLock, 'external-lock\n', 'utf8');
    const wtDirSkip = path.join(sbSkip.primaryDir, '.git', 'worktrees');
    fs.chmodSync(wtDirSkip, modeBits);
    seedV8Db(sbSkip.dbPath, { items: [{ number: 510, state: 'closed' }] });
    const fakeExec = sbSkip.createFakeExec({ closedIssues: [{ number: 510, state: 'closed' }], issueByNumber: { 510: { number: 510, state: 'closed' } } }).execFn;

    const dryRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--dry-run', '--delete-branches'], {
      env: sbSkip.makeEnv(), cwd: sbSkip.baseDir, execFn: fakeExec, configPath: sbSkip.configPath, secretsPath: sbSkip.secretsPath,
    });
    assert.equal(dryRes.exitCode, 0);
    assert.equal(fs.statSync(wtDirSkip).mode & 0o7777, modeBits);

    const skipRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
      env: sbSkip.makeEnv(), cwd: sbSkip.baseDir, execFn: fakeExec, configPath: sbSkip.configPath, secretsPath: sbSkip.secretsPath,
    });
    assert.equal(skipRes.exitCode, 0);
    assert.equal(findItemByPath(skipRes.data.items, wtSkip.path)?.branchDeleteSkipped, 'head_lock_active');
    assert.equal(skipRes.data.deletedBranches.length, 0);
    assert.equal(fs.statSync(wtDirSkip).mode & 0o7777, modeBits, `skip path must preserve ${modeBits.toString(8)}`);
    assert.equal(fs.readFileSync(extHeadLock, 'utf8'), 'external-lock\n', 'external HEAD.lock must remain untouched');
    assert.equal(fs.existsSync(path.join(sbSkip.primaryDir, '.git', 'worktrees.lock')), false);
  }

  // Control: --apply without --delete-branches preserves 03775.
  const sbApplyOnly = makeSandbox(t);
  sbApplyOnly.addWorktree({ dir: 'work-issue-511/sample-repo', branch: 'work/issue-511', commitFile: 'f511.txt' });
  sbApplyOnly.mergeIntoOriginMain('work/issue-511');
  gitSync(sbApplyOnly.primaryDir, ['worktree', 'add', '--detach', path.join(sbApplyOnly.baseDir, 'det-511'), sbApplyOnly.baseSha]);
  const wtDirApplyOnly = path.join(sbApplyOnly.primaryDir, '.git', 'worktrees');
  fs.chmodSync(wtDirApplyOnly, 0o3775);
  seedV8Db(sbApplyOnly.dbPath, { items: [{ number: 511, state: 'closed' }] });
  const applyOnlyRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply'], {
    env: sbApplyOnly.makeEnv(),
    cwd: sbApplyOnly.baseDir,
    execFn: sbApplyOnly.createFakeExec({ closedIssues: [{ number: 511, state: 'closed' }], issueByNumber: { 511: { number: 511, state: 'closed' } } }).execFn,
    configPath: sbApplyOnly.configPath,
    secretsPath: sbApplyOnly.secretsPath,
  });
  assert.equal(applyOnlyRes.exitCode, 0);
  assert.equal(fs.statSync(wtDirApplyOnly).mode & 0o7777, 0o3775);

  // Rollback path when probe fails (e.g. mkdirSync succeeds during lock probe) & pre-check un-restorable dir skips before chmodSync.
  const sbRollback = makeSandbox(t);
  const wtRb = sbRollback.addWorktree({ dir: 'work-issue-512/sample-repo', branch: 'work/issue-512', commitFile: 'f512.txt' });
  sbRollback.mergeIntoOriginMain('work/issue-512');
  gitSync(sbRollback.primaryDir, ['worktree', 'add', '--detach', path.join(sbRollback.baseDir, 'det-512'), sbRollback.baseSha]);
  const wtDirRb = path.join(sbRollback.primaryDir, '.git', 'worktrees');
  fs.chmodSync(wtDirRb, 0o2775);
  seedV8Db(sbRollback.dbPath, { items: [{ number: 512, state: 'closed' }] });
  const origMkdirSync = fs.mkdirSync;
  const origRmdirSync = fs.rmdirSync;
  t.after(() => { fs.mkdirSync = origMkdirSync; fs.rmdirSync = origRmdirSync; });
  fs.mkdirSync = function patchedMkdirSync(p, opts) {
    if (String(p).includes('.gtd-probe-')) return undefined;
    return origMkdirSync.call(fs, p, opts);
  };
  fs.rmdirSync = function patchedRmdirSync(p, opts) {
    if (String(p).includes('.gtd-probe-')) return undefined;
    return origRmdirSync.call(fs, p, opts);
  };
  const rbRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sbRollback.makeEnv(),
    cwd: sbRollback.baseDir,
    execFn: sbRollback.createFakeExec({ closedIssues: [{ number: 512, state: 'closed' }], issueByNumber: { 512: { number: 512, state: 'closed' } } }).execFn,
    configPath: sbRollback.configPath,
    secretsPath: sbRollback.secretsPath,
  });
  fs.mkdirSync = origMkdirSync;
  fs.rmdirSync = origRmdirSync;
  assert.equal(rbRes.exitCode, 0);
  assert.equal(findItemByPath(rbRes.data.items, wtRb.path)?.branchDeleteSkipped, 'worktree_add_mutex_unavailable');
  assert.equal(fs.statSync(wtDirRb).mode & 0o7777, 0o2775, 'rollback path must restore special mode bits');

  const sbUnowned = makeSandbox(t);
  const wtUnowned = sbUnowned.addWorktree({ dir: 'work-issue-513/sample-repo', branch: 'work/issue-513', commitFile: 'f513.txt' });
  sbUnowned.mergeIntoOriginMain('work/issue-513');
  gitSync(sbUnowned.primaryDir, ['worktree', 'add', '--detach', path.join(sbUnowned.baseDir, 'det-513'), sbUnowned.baseSha]);
  const wtDirUnowned = path.join(sbUnowned.primaryDir, '.git', 'worktrees');
  fs.chmodSync(wtDirUnowned, 0o2775);
  seedV8Db(sbUnowned.dbPath, { items: [{ number: 513, state: 'closed' }] });
  const origLstatSync = fs.lstatSync;
  const origChmodSync = fs.chmodSync;
  let chmodCalledOnWtDir = false;
  t.after(() => { fs.lstatSync = origLstatSync; fs.chmodSync = origChmodSync; });
  fs.lstatSync = function patchedLstat(p, opts) {
    const st = origLstatSync.call(fs, p, opts);
    if (realIfExists(p) === realIfExists(wtDirUnowned)) {
      const fakeSt = Object.create(Object.getPrototypeOf(st));
      Object.assign(fakeSt, st, { uid: (process.geteuid?.() ?? 1000) + 999 });
      return fakeSt;
    }
    return st;
  };
  fs.chmodSync = function patchedChmod(p, mode) {
    if (realIfExists(p) === realIfExists(wtDirUnowned)) chmodCalledOnWtDir = true;
    return origChmodSync.call(fs, p, mode);
  };
  const unownedRes = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sbUnowned.makeEnv(),
    cwd: sbUnowned.baseDir,
    execFn: sbUnowned.createFakeExec({ closedIssues: [{ number: 513, state: 'closed' }], issueByNumber: { 513: { number: 513, state: 'closed' } } }).execFn,
    configPath: sbUnowned.configPath,
    secretsPath: sbUnowned.secretsPath,
  });
  fs.lstatSync = origLstatSync;
  fs.chmodSync = origChmodSync;
  assert.equal(unownedRes.exitCode, 0);
  assert.equal(chmodCalledOnWtDir, false, 'must skip before modifying worktrees dir when restore cannot be guaranteed');
  assert.equal(findItemByPath(unownedRes.data.items, wtUnowned.path)?.branchDeleteSkipped, 'worktree_add_mutex_unavailable');
  assert.equal(fs.statSync(wtDirUnowned).mode & 0o7777, 0o2775);
});

test('regression (Judge Round 5 - 2): lock/mutex release and rollback failures abort fatally, preserve original errors and deletion facts, and halt subsequent ops', async (t) => {
  const makeEio = (msg = 'EIO: simulated i/o error') => Object.assign(new Error(msg), { code: 'EIO' });

  // Part 1: Single candidate with EIO on restore chmodSync, HEAD.lock unlinkSync, or worktrees.lock unlinkSync.
  for (const faultKind of ['chmod_restore', 'unlink_head_lock', 'unlink_wt_lock']) {
    const sb = makeSandbox(t);
    const wt = sb.addWorktree({ dir: 'work-issue-601/sample-repo', branch: 'work/issue-601', commitFile: 'f601.txt' });
    sb.mergeIntoOriginMain('work/issue-601');
    const det = path.join(sb.baseDir, 'det-601');
    gitSync(sb.primaryDir, ['worktree', 'add', '--detach', det, sb.baseSha]);
    const wtPrunable = sb.addWorktree({ dir: 'work-issue-602/sample-repo', branch: 'work/issue-602', commitFile: 'f602.txt' });
    sb.mergeIntoOriginMain('work/issue-602');
    fs.rmSync(wtPrunable.path, { recursive: true, force: true });
    seedV8Db(sb.dbPath, { items: [601, 602].map((n) => ({ number: n, state: 'closed' })) });

    const wtDir = path.join(sb.primaryDir, '.git', 'worktrees');
    const wtLock = path.join(sb.primaryDir, '.git', 'worktrees.lock');
    const origChmod = fs.chmodSync;
    const origUnlink = fs.unlinkSync;
    t.after(() => {
      fs.chmodSync = origChmod;
      fs.unlinkSync = origUnlink;
      try { origChmod.call(fs, wtDir, 0o755); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
      try { origUnlink.call(fs, wtLock); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
      for (const lockP of [path.join(sb.primaryDir, '.git', 'HEAD.lock'), path.join(wt.gitDir, 'HEAD.lock')]) {
        try { origUnlink.call(fs, lockP); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
      }
    });

    if (faultKind === 'chmod_restore') {
      fs.chmodSync = function patchedChmod(p, mode) {
        if (realIfExists(p) === realIfExists(wtDir) && (mode & 0o200) !== 0) throw makeEio('EIO: simulated chmod restore failure');
        return origChmod.call(fs, p, mode);
      };
    } else if (faultKind === 'unlink_head_lock') {
      fs.unlinkSync = function patchedUnlink(p) {
        if (path.basename(String(p)) === 'HEAD.lock') throw makeEio('EIO: simulated HEAD.lock unlink failure');
        return origUnlink.call(fs, p);
      };
    } else if (faultKind === 'unlink_wt_lock') {
      fs.unlinkSync = function patchedUnlink(p) {
        if (realIfExists(p) === realIfExists(wtLock)) throw makeEio('EIO: simulated worktrees.lock unlink failure');
        return origUnlink.call(fs, p);
      };
    }

    const res = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
      env: sb.makeEnv(),
      cwd: sb.baseDir,
      execFn: sb.createFakeExec({ closedIssues: [601, 602].map((n) => ({ number: n, state: 'closed' })), issueByNumber: { 601: { number: 601, state: 'closed' }, 602: { number: 602, state: 'closed' } } }).execFn,
      configPath: sb.configPath,
      secretsPath: sb.secretsPath,
    });
    fs.chmodSync = origChmod;
    fs.unlinkSync = origUnlink;
    try {
      assert.equal(res.exitCode, 1, `${faultKind}: must exit 1`);
      assert.equal(res.ok, false, `${faultKind}: must return ok=false`);
      assert.equal(res.data.ok, false);
      assert.equal(res.data.failed.length, 1);
      assert.equal(res.data.failed[0].lockReleaseFailed, true);
      assert.match(res.data.failed[0].error, /lock\/mutex cleanup failed:.*EIO/i);
      assert.equal(res.data.removed.length, 1, `${faultKind}: deletion fact in removed[] must be preserved`);
      assert.equal(res.data.deletedBranches.length, 1, `${faultKind}: branch deletion fact in deletedBranches[] must be preserved`);
      assert.equal(res.data.stalePruned, false, `${faultKind}: global prune must be aborted`);
      assert.equal(res.data.stalePruneSkippedReason, 'aborted_after_fatal_error');
      assert.equal(fs.existsSync(wtPrunable.gitDir), true, `${faultKind}: prunable gitDir must stay untouched`);
      if (faultKind === 'chmod_restore') {
        assert.equal(fs.statSync(wtDir).mode & 0o7777, 0o555);
        assert.equal(fs.existsSync(wtLock), false);
      }
    } finally {
      try { origChmod.call(fs, wtDir, 0o755); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
    }
  }

  // Part 2: Two candidates (+ prunable #613) with fault on 1st candidate release OR partial HEAD lock rollback.
  for (const faultKind of ['chmod_restore', 'unlink_head_lock', 'unlink_wt_lock', 'partial_head_rollback']) {
    const sb = makeSandbox(t);
    const wt1 = sb.addWorktree({ dir: 'work-issue-611/sample-repo', branch: 'work/issue-611', commitFile: 'f611.txt' });
    sb.mergeIntoOriginMain('work/issue-611');
    const wt2 = sb.addWorktree({ dir: 'work-issue-612/sample-repo', branch: 'work/issue-612', commitFile: 'f612.txt' });
    sb.mergeIntoOriginMain('work/issue-612');
    const wtPrunable = sb.addWorktree({ dir: 'work-issue-613/sample-repo', branch: 'work/issue-613', commitFile: 'f613.txt' });
    sb.mergeIntoOriginMain('work/issue-613');
    fs.rmSync(wtPrunable.path, { recursive: true, force: true });
    const det = path.join(sb.baseDir, 'det-610');
    gitSync(sb.primaryDir, ['worktree', 'add', '--detach', det, sb.baseSha]);
    const detGitDir = path.resolve(det, gitSync(det, ['rev-parse', '--git-dir']));
    const extDetLock = path.join(detGitDir, 'HEAD.lock');
    if (faultKind === 'partial_head_rollback') {
      fs.writeFileSync(extDetLock, 'external-det-lock\n', 'utf8');
    }
    seedV8Db(sb.dbPath, { items: [611, 612, 613].map((n) => ({ number: n, state: 'closed' })) });

    const wtDir = path.join(sb.primaryDir, '.git', 'worktrees');
    const wtLock = path.join(sb.primaryDir, '.git', 'worktrees.lock');
    const primaryHeadLock = path.join(sb.primaryDir, '.git', 'HEAD.lock');
    const origChmod = fs.chmodSync;
    const origUnlink = fs.unlinkSync;
    t.after(() => {
      fs.chmodSync = origChmod;
      fs.unlinkSync = origUnlink;
      try { origChmod.call(fs, wtDir, 0o755); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
      for (const lockP of [wtLock, extDetLock, primaryHeadLock, path.join(wt2.gitDir, 'HEAD.lock')]) {
        try { origUnlink.call(fs, lockP); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
      }
    });

    if (faultKind === 'chmod_restore') {
      fs.chmodSync = function patchedChmod(p, mode) {
        if (realIfExists(p) === realIfExists(wtDir) && (mode & 0o200) !== 0) throw makeEio('EIO: restore chmod fail');
        return origChmod.call(fs, p, mode);
      };
    } else if (faultKind === 'unlink_head_lock') {
      fs.unlinkSync = function patchedUnlink(p) {
        if (path.basename(String(p)) === 'HEAD.lock') throw makeEio('EIO: head lock unlink fail');
        return origUnlink.call(fs, p);
      };
    } else if (faultKind === 'unlink_wt_lock') {
      fs.unlinkSync = function patchedUnlink(p) {
        if (realIfExists(p) === realIfExists(wtLock)) throw makeEio('EIO: wt lock unlink fail');
        return origUnlink.call(fs, p);
      };
    } else if (faultKind === 'partial_head_rollback') {
      fs.unlinkSync = function patchedUnlink(p) {
        if (realIfExists(p) === realIfExists(primaryHeadLock)) throw makeEio('EIO: partial head rollback unlink fail');
        return origUnlink.call(fs, p);
      };
    }

    const res = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
      env: sb.makeEnv(),
      cwd: sb.baseDir,
      execFn: sb.createFakeExec({
        closedIssues: [611, 612, 613].map((n) => ({ number: n, state: 'closed' })),
        issueByNumber: { 611: { number: 611, state: 'closed' }, 612: { number: 612, state: 'closed' }, 613: { number: 613, state: 'closed' } },
      }).execFn,
      configPath: sb.configPath,
      secretsPath: sb.secretsPath,
    });
    fs.chmodSync = origChmod;
    fs.unlinkSync = origUnlink;
    try {
      assert.equal(res.exitCode, 1, `${faultKind}: 2-candidate must exit 1`);
      assert.equal(res.data.ok, false);
      assert.equal(res.data.failed.length, 1);
      assert.equal(res.data.failed[0].lockReleaseFailed, true);
      assert.equal(res.data.removed.length, 1, `${faultKind}: only 1st candidate should be removed`);
      assert.equal(res.data.removed[0].issueNumber, 611);
      assert.equal(fs.existsSync(wt2.path), true, `${faultKind}: 2nd candidate must remain untouched after fatalAbort`);
      assert.equal(gitSync(sb.primaryDir, ['rev-parse', '--verify', `refs/heads/${wt2.branch}`]), wt2.headOid);
      assert.equal(findItemByPath(res.data.items, wt2.path)?.reason, 'skip-verify-failed');
      assert.equal(findItemByPath(res.data.items, wt2.path)?.reasonDetail, 'aborted_after_fatal_error');
      assert.equal(res.data.stalePruned, false);
      assert.equal(res.data.stalePruneSkippedReason, 'aborted_after_fatal_error');
      assert.equal(fs.existsSync(wtPrunable.gitDir), true);
      if (faultKind === 'partial_head_rollback') {
        assert.equal(res.data.deletedBranches.length, 0);
        assert.equal(findItemByPath(res.data.items, wt1.path)?.branchDeleteSkipped, 'head_lock_active', 'original skip reason must be preserved');
        assert.equal(fs.readFileSync(extDetLock, 'utf8'), 'external-det-lock\n', 'external HEAD.lock must remain protected');
        assert.equal(fs.statSync(wtDir).mode & 0o7777, 0o755, 'worktrees dir permissions must still be restored');
        assert.equal(fs.existsSync(wtLock), false);
      } else {
        assert.equal(res.data.deletedBranches.length, 1);
      }
    } finally {
      try { origChmod.call(fs, wtDir, 0o755); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
    }
  }

  // Part 3: Combined branchRestoreFailed + release failure preserves BOTH errors in failed[] and original reasonDetail.
  const sbCombo = makeSandbox(t);
  const wtC1 = sbCombo.addWorktree({ dir: 'work-issue-621/sample-repo', branch: 'work/issue-621', commitFile: 'f621.txt' });
  sbCombo.mergeIntoOriginMain('work/issue-621');
  const wtC2 = sbCombo.addWorktree({ dir: 'work-issue-622/sample-repo', branch: 'work/issue-622', commitFile: 'f622.txt' });
  sbCombo.mergeIntoOriginMain('work/issue-622');
  const detC = path.join(sbCombo.baseDir, 'det-620');
  gitSync(sbCombo.primaryDir, ['worktree', 'add', '--detach', detC, sbCombo.baseSha]);
  const detCGitDir = path.resolve(detC, gitSync(detC, ['rev-parse', '--git-dir']));
  seedV8Db(sbCombo.dbPath, { items: [621, 622].map((n) => ({ number: n, state: 'closed' })) });
  const refLockC = path.join(sbCombo.primaryDir, '.git', 'refs', 'heads', 'work', 'issue-621.lock');
  const wtLockC = path.join(sbCombo.primaryDir, '.git', 'worktrees.lock');
  const origUnlinkC = fs.unlinkSync;
  t.after(() => {
    fs.unlinkSync = origUnlinkC;
    for (const p of [refLockC, wtLockC]) {
      try { origUnlinkC.call(fs, p); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
    }
  });
  let triggerWtLockEio = false;
  fs.unlinkSync = function patchedUnlinkCombo(p) {
    if (triggerWtLockEio && realIfExists(p) === realIfExists(wtLockC)) throw makeEio('EIO: combo wt lock unlink fail');
    return origUnlinkC.call(fs, p);
  };
  const { execFn: execCombo } = sbCombo.createFakeExec(
    { closedIssues: [621, 622].map((n) => ({ number: n, state: 'closed' })), issueByNumber: { 621: { number: 621, state: 'closed' }, 622: { number: 622, state: 'closed' } } },
    {
      gitOverride: async (args, opts) => {
        if (args[0] === 'update-ref' && args[1] === '-d' && args[2] === 'refs/heads/work/issue-621') {
          const out = await execFileAsync(REAL_GIT, args, opts);
          fs.mkdirSync(path.dirname(refLockC), { recursive: true });
          fs.writeFileSync(refLockC, 'other-writer\n', 'utf8');
          fs.writeFileSync(path.join(detCGitDir, 'HEAD'), 'ref: refs/heads/work/issue-621\n', 'utf8');
          triggerWtLockEio = true;
          return out;
        }
        return undefined;
      },
    }
  );
  const resCombo = await runCli(['worktree', 'prune', '--repo', REPO_SLUG, '--apply', '--delete-branches'], {
    env: sbCombo.makeEnv(), cwd: sbCombo.baseDir, execFn: execCombo, configPath: sbCombo.configPath, secretsPath: sbCombo.secretsPath,
  });
  fs.unlinkSync = origUnlinkC;
  assert.equal(resCombo.exitCode, 1);
  assert.equal(resCombo.data.ok, false);
  assert.equal(resCombo.data.failed.length, 2, 'must preserve both branchRestoreFailed and lockReleaseFailed entries');
  assert.equal(resCombo.data.failed.some((f) => f.branchRestoreFailed === true), true);
  assert.equal(resCombo.data.failed.some((f) => f.lockReleaseFailed === true), true);
  assert.equal(findItemByPath(resCombo.data.items, wtC1.path)?.reasonDetail, 'branch_restore_failed');
  assert.equal(fs.existsSync(wtC2.path), true);
});
