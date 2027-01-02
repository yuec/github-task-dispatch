import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { hasActiveLease, parseStrictLeaseExpiryMs } from '../shared/agent-state-leases.mjs';
import { listActiveOccupancy } from '../shared/db/layer2-subscriptions.mjs';
import { extractItemSignals, parseLeaseRecords } from '../shared/factory-protocol.mjs';
import { getDataDir } from '../shared/paths.mjs';
import { stripMarkdownForMarkers } from '../shared/spec-rev.mjs';
import { getStrFlag } from './commands.mjs';

export const WORKTREE_BRANCH_RE = /^(?:work|sensor)\/issue-(\d+)(?:-[A-Za-z0-9._-]+)?$/;
export const SHA_40_RE = /^[0-9a-f]{40}$/;

export const ALLOWED_WORKTREE_PRUNE_FLAGS = new Set([
  'repo', 'scope-key', 'local-path', 'issue', 'dry-run', 'apply',
  'delete-branches', 'account', 'gh-account', 'sub', 'subscription', 'help',
]);

export const IN_PROGRESS_GIT_OP_FILES = Object.freeze([
  'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply',
]);

/**
 * Parse and validate CLI flags for `dispatch worktree prune`.
 */
export function parseWorktreePruneArgs({ flags = {}, extraPos = [] } = {}) {
  for (const key of Object.keys(flags)) {
    if (!ALLOWED_WORKTREE_PRUNE_FLAGS.has(key)) throw new Error(`Unknown option "--${key}" for worktree prune`);
  }
  if (extraPos.length > 0) throw new Error(`Unexpected positional arguments for worktree prune: ${extraPos.join(' ')}`);

  const wantsDryRun = flags['dry-run'] === true;
  const wantsApply = flags.apply === true;
  if (wantsDryRun && wantsApply) throw new Error('Cannot specify both --dry-run and --apply');
  if (flags['dry-run'] === false && !wantsApply) throw new Error('Invalid --dry-run=false without --apply');

  let filterIssue = null;
  if (flags.issue !== undefined) {
    const clean = String(flags.issue ?? '').trim();
    if (!/^\d+$/.test(clean)) throw new Error(`Invalid integer for --issue: ${flags.issue}`);
    const num = Number(clean);
    if (!Number.isSafeInteger(num) || num <= 0) throw new Error(`Invalid positive integer for --issue: ${flags.issue}`);
    filterIssue = num;
  }

  const rawRepo = getStrFlag(flags, 'repo') || '';
  const rawScopeKey = getStrFlag(flags, 'scope-key') || '';
  const explicitSubId = getStrFlag(flags, 'sub', 'subscription') || '';
  const explicitAccountId = getStrFlag(flags, 'account', 'gh-account') || '';
  const explicitLocalPath = getStrFlag(flags, 'local-path') || '';
  if (!rawRepo.trim() && !rawScopeKey.trim() && !explicitSubId.trim()) {
    throw new Error('--repo <owner/repo> is required for worktree prune');
  }
  return {
    dryRun: !wantsApply, deleteBranches: flags['delete-branches'] === true,
    rawRepo, rawScopeKey, explicitSubId, explicitAccountId, explicitLocalPath, filterIssue,
  };
}

/**
 * Resolve `dispatch.db` path without creating directories or modifying files.
 */
export function resolveDbFilePath({ env = process.env, configPath = '', dbPath = '' } = {}) {
  if (dbPath && dbPath !== ':memory:') return path.resolve(String(dbPath).trim());
  if (configPath) return path.join(path.dirname(path.resolve(configPath)), 'dispatch.db');
  const explicitDataDir = String(env.GITHUB_TASK_DISPATCH_DATA_DIR || '').trim();
  if (explicitDataDir) return path.join(path.resolve(explicitDataDir), 'dispatch.db');
  return path.join(getDataDir({ env, create: false }), 'dispatch.db');
}

function isSqliteWalHeader(dbPath) {
  const fd = fs.openSync(dbPath, 'r');
  try {
    const buf = Buffer.alloc(20);
    const bytesRead = fs.readSync(fd, buf, 0, 20, 0);
    if (bytesRead < 20) return false;
    return buf[18] === 2 || buf[19] === 2;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Open `dispatch.db` in strict read-only mode without creating `-wal`/`-shm` or missing WAL frames.
 */
export function openReadOnlyDispatchDb(dbPath) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Dispatch database not found: ${dbPath}`);
  }
  const absPath = path.resolve(dbPath);
  const walPath = `${absPath}-wal`;
  const shmPath = `${absPath}-shm`;
  const walExists = fs.existsSync(walPath);
  const shmExists = fs.existsSync(shmPath);
  const isWal = isSqliteWalHeader(absPath);

  let tempSnapshotDir = '';
  let conn;
  try {
    if (walExists && !shmExists) {
      tempSnapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rodb-'));
      fs.chmodSync(tempSnapshotDir, 0o700);
      const snapDb = path.join(tempSnapshotDir, 'dispatch.db');
      fs.copyFileSync(absPath, snapDb);
      fs.copyFileSync(walPath, `${snapDb}-wal`);
      conn = new DatabaseSync(snapDb, { readOnly: true });
    } else if (!walExists && (isWal || shmExists)) {
      conn = new DatabaseSync(`${pathToFileURL(absPath).href}?immutable=1`, { readOnly: true });
    } else {
      conn = new DatabaseSync(absPath, { readOnly: true });
    }
  } catch (err) {
    if (tempSnapshotDir) fs.rmSync(tempSnapshotDir, { recursive: true, force: true });
    throw err;
  }

  const close = () => {
    try { conn.close(); } finally {
      if (tempSnapshotDir) { fs.rmSync(tempSnapshotDir, { recursive: true, force: true }); tempSnapshotDir = ''; }
    }
  };

  try {
    conn.exec('PRAGMA busy_timeout = 5000;');
    const tables = new Set(
      conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
        .map((row) => String(row?.name || '')).filter(Boolean)
    );
    if (!tables.has('worker_occupancy') || !tables.has('repo_items')) {
      throw new Error('Dispatch database schema missing required tables (worker_occupancy / repo_items)');
    }
    conn.prepare('SELECT COUNT(*) AS cnt FROM worker_occupancy').get();
    conn.prepare('SELECT COUNT(*) AS cnt FROM repo_items').get();

    const roDb = {
      getKv(key, fallback = null) {
        if (!tables.has('kv_store')) return fallback;
        const row = conn.prepare('SELECT value_json FROM kv_store WHERE key = ?').get(key);
        if (!row?.value_json) return fallback;
        try { return JSON.parse(row.value_json); } catch (err) {
          if (err instanceof SyntaxError) return fallback;
          throw err;
        }
      },
    };
    return { conn, roDb, close };
  } catch (err) {
    close();
    throw err;
  }
}

/**
 * Load cached `repo_items` state and active leases strictly filtered by `scopeKey`.
 */
export function loadCachedRepoItems(conn, scopeKey) {
  const rows = conn.prepare('SELECT number, state, active_leases_json FROM repo_items WHERE scope_key = ?').all(scopeKey);
  const byNumber = new Map();
  for (const row of rows) {
    const num = Number(row?.number);
    if (!Number.isSafeInteger(num) || num <= 0) continue;
    let activeLeases = {};
    let parseError = false;
    try {
      const parsed = JSON.parse(String(row?.active_leases_json || '{}'));
      activeLeases = parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) { parseError = Boolean(err); }
    byNumber.set(num, { number: num, state: String(row?.state || '').toLowerCase(), activeLeases, parseError });
  }
  return byNumber;
}

/**
 * Open `dispatch.db` read-only and snapshot active occupancy and cached `repo_items` for `scopeKey`.
 */
export function readDbProtectionState(dbPath, scopeKey, nowMs = Date.now()) {
  const { conn, close } = openReadOnlyDispatchDb(dbPath);
  try {
    const activeOccupancySet = new Set(
      listActiveOccupancy(conn, { scopeKey, nowMs })
        .map((row) => Number(row?.number))
        .filter((n) => Number.isSafeInteger(n) && n > 0)
    );
    const cachedItemsByNumber = loadCachedRepoItems(conn, scopeKey);
    return { activeOccupancySet, cachedItemsByNumber };
  } finally {
    close();
  }
}

/**
 * Close and remove `HEAD.lock` file descriptors previously created by `acquireHeadLocks`.
 */
export function releaseHeadLocks(locks) {
  const errors = [];
  for (let i = locks.length - 1; i >= 0; i -= 1) {
    const lock = locks[i];
    try { fs.closeSync(lock.fd); } catch (err) { errors.push(err); }
    try { fs.unlinkSync(lock.lockPath); } catch (err) { errors.push(err); }
  }
  return errors;
}

/**
 * Exclusively create `HEAD.lock` across all worktree gitDirs so checkout and ref delete are serialized.
 */
export function acquireHeadLocks(gitDirs) {
  const locks = [];
  const lockedDirSet = new Set();
  for (const dir of [...new Set(gitDirs)]) {
    const lockPath = path.join(dir, 'HEAD.lock');
    try {
      const fd = fs.openSync(lockPath, 'wx');
      locks.push({ dir, lockPath, fd });
      lockedDirSet.add(dir);
    } catch (err) {
      const rollbackErrors = releaseHeadLocks(locks);
      return {
        ok: false,
        reason: err?.code === 'EEXIST' ? 'head_lock_active' : 'head_lock_failed',
        rollbackErrors,
        locks: [],
        lockedDirSet: new Set(),
      };
    }
  }
  return { ok: true, reason: '', rollbackErrors: [], locks, lockedDirSet };
}

function canGuaranteeDirModeRestore(st, origMode) {
  if (typeof process.geteuid !== 'function') return true;
  const euid = process.geteuid();
  if (euid !== 0 && st.uid !== euid) return false;
  if (euid !== 0 && (origMode & 0o2000) !== 0 && typeof process.getgroups === 'function') {
    if (st.gid !== process.getegid?.() && !process.getgroups().includes(st.gid)) return false;
  }
  return true;
}

/**
 * Restore `.git/worktrees` directory permissions and remove `worktrees.lock` acquired by `acquireWorktreesAddMutex`.
 */
export function releaseWorktreesAddMutex(mutex) {
  const errors = [];
  if (!mutex) return errors;
  const runStep = (fn) => { try { fn(); } catch (err) { errors.push(err); } };
  if (mutex.worktreesDir) {
    if (typeof mutex.origMode === 'number') {
      runStep(() => {
        fs.chmodSync(mutex.worktreesDir, mutex.origMode);
        if (!mutex.createdDir) {
          const restored = fs.lstatSync(mutex.worktreesDir).mode & 0o7777;
          if (restored !== mutex.origMode) throw new Error(`worktrees_mode_restore_mismatch:${restored.toString(8)}!=${mutex.origMode.toString(8)}`);
        }
      });
    }
    if (mutex.createdDir) runStep(() => fs.rmdirSync(mutex.worktreesDir));
  }
  if (typeof mutex.fd === 'number') runStep(() => fs.closeSync(mutex.fd));
  if (mutex.lockPath) runStep(() => fs.unlinkSync(mutex.lockPath));
  return errors;
}

/**
 * Serialize and block concurrent `git worktree add` during branch deletion; fail-closed if write exclusion cannot be verified.
 */
export function acquireWorktreesAddMutex(gitCommonDir) {
  const lockPath = path.join(gitCommonDir, 'worktrees.lock');
  const worktreesDir = path.join(gitCommonDir, 'worktrees');
  let fd;
  try { fd = fs.openSync(lockPath, 'wx'); } catch (err) {
    return {
      ok: false, reason: err?.code === 'EEXIST' ? 'worktree_lock_active' : 'worktree_add_mutex_unavailable', rollbackErrors: [],
    };
  }
  let createdDir = false;
  let chmodApplied = false;
  let origMode = null;
  const fail = (reason, restoreDir = false) => {
    const rollbackErrors = releaseWorktreesAddMutex({
      lockPath, fd, worktreesDir: restoreDir ? worktreesDir : '', createdDir, origMode,
    });
    return { ok: false, reason, rollbackErrors };
  };
  try {
    let st = null;
    try { st = fs.lstatSync(worktreesDir); } catch (err) { if (err?.code !== 'ENOENT') return fail('worktree_add_mutex_unavailable'); }
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) return fail('worktree_add_mutex_unavailable');
      origMode = st.mode & 0o7777;
      if ((origMode & 0o200) === 0) return fail('worktree_lock_active');
      if (!canGuaranteeDirModeRestore(st, origMode)) return fail('worktree_add_mutex_unavailable');
    } else {
      fs.mkdirSync(worktreesDir, { mode: 0o755 });
      createdDir = true;
      origMode = fs.lstatSync(worktreesDir).mode & 0o7777;
    }
    const lockedModeTarget = origMode & 0o7555;
    fs.chmodSync(worktreesDir, lockedModeTarget);
    chmodApplied = true;
    if ((fs.lstatSync(worktreesDir).mode & 0o7777) !== lockedModeTarget) return fail('worktree_add_mutex_unavailable', true);
    const probePath = path.join(worktreesDir, `.gtd-probe-${process.pid}-${Date.now()}`);
    try {
      fs.mkdirSync(probePath);
      try { fs.rmdirSync(probePath); } catch (rmErr) { if (rmErr?.code !== 'ENOENT') return fail('worktree_add_mutex_unavailable', true); }
      return fail('worktree_add_mutex_unavailable', true);
    } catch (probeErr) {
      if (probeErr?.code !== 'EACCES' && probeErr?.code !== 'EPERM') return fail('worktree_add_mutex_unavailable', true);
    }
    return { ok: true, reason: '', rollbackErrors: [], lockPath, fd, worktreesDir, createdDir, origMode };
  } catch (err) {
    return fail(err ? 'worktree_add_mutex_unavailable' : 'worktree_add_mutex_unavailable', createdDir || chmodApplied);
  }
}

/**
 * Return true if `<gitCommonDir>/worktrees` contains any entry missing from `expectedGitDirSet`.
 */
export function hasUnexpectedWorktreeAdminEntry(worktreesDir, expectedGitDirSet) {
  let names;
  try { names = fs.readdirSync(worktreesDir); } catch (err) { return err?.code !== 'ENOENT'; }
  return names.some((name) => !expectedGitDirSet.has(realIfExists(path.join(worktreesDir, name))));
}

/**
 * Resolve realpath when `targetPath` exists, otherwise fall back to `path.resolve`.
 */
export function realIfExists(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  try { return fs.realpathSync(resolved); } catch (err) {
    return err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? resolved : resolved;
  }
}

/**
 * Return true when `ancestorPath` equals `childPath` or is a parent directory of `childPath`.
 */
export function isPathAncestorOrSame(ancestorPath, childPath) {
  const anc = realIfExists(ancestorPath);
  const child = realIfExists(childPath);
  const rel = path.relative(anc, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Return true when `childPath` is strictly nested inside `parentDir` (not equal to `parentDir`).
 */
export function isStrictlyInsideDir(parentDir, childPath) {
  const parent = realIfExists(parentDir);
  const child = realIfExists(childPath);
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Parse `git worktree list --porcelain -z` output into structured entries.
 */
export function parseWorktreeListPorcelainZ(rawOutput = '') {
  const tokens = String(rawOutput || '').split('\0');
  const entries = [];
  let current = null;

  const flush = () => {
    if (!current || !current.path) return;
    entries.push(current);
    current = null;
  };

  for (const tok of tokens) {
    if (tok === '') {
      flush();
      continue;
    }
    if (!current) {
      current = { path: '', headOid: '', branch: '', detached: false, bare: false, locked: false, prunable: false };
    }
    if (tok.startsWith('worktree ')) current.path = tok.slice('worktree '.length);
    else if (tok.startsWith('HEAD ')) current.headOid = tok.slice('HEAD '.length).trim();
    else if (tok.startsWith('branch ')) {
      const ref = tok.slice('branch '.length).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (tok === 'detached') current.detached = true;
    else if (tok === 'bare') current.bare = true;
    else if (tok === 'locked' || tok.startsWith('locked ')) current.locked = true;
    else if (tok === 'prunable' || tok.startsWith('prunable ')) current.prunable = true;
  }
  flush();
  return entries;
}

/**
 * Parse `(work|sensor)/issue-<N>[-suffix]` branch names; never infers from directory names.
 */
export function parseWorktreeBranchIssue(branch = '') {
  const match = WORKTREE_BRANCH_RE.exec(String(branch || '').trim());
  if (!match) return null;
  const issueNumber = Number(match[1]);
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) return null;
  const role = branch.startsWith('sensor/') ? 'sensor' : 'work';
  return { role, issueNumber };
}

/**
 * Parse `git status --porcelain=v1 -z --untracked-files=all`, skipping secondary R/C tokens.
 */
export function parseStatusPorcelainZ(rawOutput = '') {
  if (!rawOutput) return [];
  const tokens = String(rawOutput).split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const xy = token.slice(0, 2);
    const filePath = token.slice(3).replaceAll('\\', '/');
    entries.push({ xy, filePath });
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i += 1;
    }
  }
  return entries;
}

/**
 * Check whether a worktree status is clean or holds only a disposable `node_modules` symlink to primary.
 */
export function evaluateWorktreeDirtiness(rawPorcelainZ, wtPath, primaryRealPath) {
  const dirtyResult = (detail) => ({ dirty: true, disposableNodeModulesSymlink: false, detail });
  const entries = parseStatusPorcelainZ(rawPorcelainZ);
  if (entries.length === 0) {
    return { dirty: false, disposableNodeModulesSymlink: false, detail: 'clean' };
  }
  if (entries.length !== 1 || entries[0].xy !== '??' || entries[0].filePath !== 'node_modules') {
    return dirtyResult('dirty_entries');
  }

  const nmPath = path.join(wtPath, 'node_modules');
  const primaryNmPath = path.join(primaryRealPath, 'node_modules');
  let linkStat;
  try { linkStat = fs.lstatSync(nmPath); } catch (err) {
    return dirtyResult(err?.code === 'ENOENT' ? 'missing_symlink' : 'lstat_failed');
  }
  if (!linkStat.isSymbolicLink()) return dirtyResult('not_symlink');

  let origTarget = '';
  try { origTarget = fs.readlinkSync(nmPath); } catch (err) {
    return dirtyResult(`readlink_failed:${err?.code || 'unknown'}`);
  }

  let targetReal = '';
  try { targetReal = fs.realpathSync(nmPath); } catch (err) {
    return dirtyResult(`broken_symlink:${err?.code || 'unknown'}`);
  }

  let primaryNmReal = '';
  try { primaryNmReal = fs.realpathSync(primaryNmPath); } catch (err) {
    return dirtyResult(`missing_primary_node_modules:${err?.code || 'unknown'}`);
  }

  if (targetReal !== primaryNmReal) return dirtyResult('external_symlink');

  return {
    dirty: false, disposableNodeModulesSymlink: true, nmPath, origTarget, detail: 'disposable_node_modules_symlink',
  };
}

/**
 * Extract unique positive issue numbers for `repoSlug` from Markdown text after stripping code/blockquotes.
 * Supports bare `#N` and same-repo `owner/repo#N`, while ignoring foreign `other/repo#N` references.
 */
export function extractIssueRefsFromText(text = '', excludeNumber = 0, repoSlug = '') {
  const cleaned = stripMarkdownForMarkers(String(text || ''));
  if (!cleaned) return [];
  const normalizedSlug = String(repoSlug || '').trim().toLowerCase();
  const seen = new Set();
  const refRe = /(?:(?<![A-Za-z0-9_./-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)|(?<![A-Za-z0-9_/#-]))#(\d+)\b/g;
  for (const match of cleaned.matchAll(refRe)) {
    const matchedSlug = String(match[1] || '').trim().toLowerCase();
    if (matchedSlug && (!normalizedSlug || matchedSlug !== normalizedSlug)) continue;
    const num = Number(match[2]);
    if (Number.isSafeInteger(num) && num > 0 && num !== excludeNumber) seen.add(num);
  }
  return [...seen];
}

/**
 * Extract all linked issue numbers across a PR's body and title for strict single-issue checking.
 */
export function extractStrictPrIssueRefs(pr, repoSlug = '') {
  if (!pr || typeof pr !== 'object') return [];
  const selfNum = Number(pr.number || 0);
  const combined = new Set([
    ...extractIssueRefsFromText(pr.body || '', selfNum, repoSlug),
    ...extractIssueRefsFromText(pr.title || '', selfNum, repoSlug),
  ]);
  return [...combined];
}

/**
 * Check whether an open PR blocks cleanup for `(branch, issueNumber)`.
 */
export function doesOpenPrBlockIssue(openPrs = [], branch = '', issueNumber = 0, repoSlug = '') {
  for (const pr of openPrs) {
    if (!pr || typeof pr !== 'object') continue;
    const headRef = String(pr.head?.ref || pr.headRefName || '').trim();
    if (branch && headRef && headRef === branch) {
      return { blocked: true, prNumber: pr.number || null, via: 'head_ref' };
    }
    if (issueNumber > 0) {
      const refs = extractIssueRefsFromText(pr.body || '', Number(pr.number || 0), repoSlug);
      if (refs.includes(issueNumber)) {
        return { blocked: true, prNumber: pr.number || null, via: 'body_ref' };
      }
    }
  }
  return { blocked: false };
}

/**
 * Fail-closed check for cached `active_leases_json`: active records with missing/invalid `expiresAt` stay active.
 */
export function hasActiveOrInvalidLease(activeLeases, nowMs = Date.now()) {
  if (!activeLeases || typeof activeLeases !== 'object' || Array.isArray(activeLeases)) {
    return false;
  }
  if (hasActiveLease(activeLeases, nowMs)) return true;
  for (const rec of Object.values(activeLeases)) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    if (rec.status === 'active' && parseStrictLeaseExpiryMs(rec.expiresAt) <= 0) return true;
  }
  return false;
}

/**
 * Conservatively check live issue comments for any active or indeterminate-expiry `factory:lease` record,
 * tracking release order per `(slot, nonce)` so malformed/missing `expiresAt` is never silently dropped.
 */
export function hasActiveOrInvalidCommentLeases(comments = [], nowMs = Date.now()) {
  const records = parseLeaseRecords(comments);
  const activeBySlot = new Map();
  for (const rec of records) {
    const slot = String(rec.slot || 'default');
    if (!activeBySlot.has(slot)) activeBySlot.set(slot, new Map());
    const slotMap = activeBySlot.get(slot);
    const nonceKey = rec.nonce ? `n:${rec.nonce}` : '__no_nonce__';

    if (rec.status === 'released' || rec.status === 'expired') {
      slotMap.delete(rec.nonce ? nonceKey : '__no_nonce__');
      continue;
    }

    if (rec.status === 'active') {
      const expMs = parseStrictLeaseExpiryMs(rec.expiresAt);
      const isInvalid = expMs <= 0;
      const isExpired = !isInvalid && expMs <= nowMs;
      if (isExpired) {
        if (rec.nonce) slotMap.delete(nonceKey);
      } else {
        slotMap.set(nonceKey, { isInvalid, expMs });
      }
    }
  }

  if (hasActiveOrInvalidLease(extractItemSignals({ labels: [] }, comments, nowMs).activeLeases, nowMs)) return true;
  for (const slotMap of activeBySlot.values()) { if (slotMap.size > 0) return true; }
  return false;
}

/**
 * List in-progress git operation markers inside a worktree's `gitDir`.
 */
export function listInProgressOpsInGitDir(gitDir = '') {
  if (!gitDir) return [];
  return IN_PROGRESS_GIT_OP_FILES.filter((name) => fs.existsSync(path.join(gitDir, name)));
}

/**
 * Check whether a worktree entry is locked via porcelain or `<gitDir>/locked`.
 */
export function isWorktreeLocked(entry, gitDir = '') {
  if (entry?.locked) return true;
  if (gitDir && fs.existsSync(path.join(gitDir, 'locked'))) return true;
  return false;
}

/**
 * Check whether `wtPath` itself is a symbolic link via `lstatSync` (without following the final link).
 */
export function isWorktreePathSymlink(wtPath = '') {
  try { return fs.lstatSync(wtPath).isSymbolicLink(); } catch (err) {
    return err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR';
  }
}

/**
 * Look up `.git/worktrees/<name>` directory for a prunable or unresolvable worktree path.
 */
export function lookupPrunableGitDir(wtPath, primaryGitCommonDir) {
  const worktreesDir = path.join(primaryGitCommonDir, 'worktrees');
  if (!fs.existsSync(worktreesDir)) return '';
  const targetReal = realIfExists(wtPath);
  for (const name of fs.readdirSync(worktreesDir)) {
    const candidateDir = path.join(worktreesDir, name);
    const gitdirFile = path.join(candidateDir, 'gitdir');
    if (!fs.existsSync(gitdirFile)) continue;
    const rawGitdir = fs.readFileSync(gitdirFile, 'utf8').trim();
    if (!rawGitdir) continue;
    const parentOfDotGit = path.dirname(rawGitdir);
    if (parentOfDotGit === wtPath || realIfExists(parentOfDotGit) === targetReal) {
      return realIfExists(candidateDir);
    }
  }
  return '';
}

/**
 * Attempt non-recursive removal of `parentDir` only when strictly inside `<repo>-worktrees` and not a symlink.
 */
export function tryRemoveEmptyWorktreeParentDir(parentDir, primaryRealPath) {
  const worktreesRootReal = realIfExists(
    path.join(path.dirname(primaryRealPath), `${path.basename(primaryRealPath)}-worktrees`)
  );
  let st;
  try { st = fs.lstatSync(parentDir); } catch (err) {
    return { removed: false, keptReason: err?.code === 'ENOENT' ? 'missing' : `lstat_${err?.code || 'error'}` };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return { removed: false, keptReason: st.isSymbolicLink() ? 'symlink' : 'not_directory' };

  const parentReal = realIfExists(parentDir);
  const forbiddenRoots = new Set([
    '/', '/tmp', '/private/tmp', realIfExists(os.tmpdir()), realIfExists(os.homedir()),
    primaryRealPath, realIfExists(path.dirname(primaryRealPath)), worktreesRootReal,
  ]);
  if (forbiddenRoots.has(parentReal) || !isStrictlyInsideDir(worktreesRootReal, parentReal)) {
    return { removed: false, keptReason: 'outside_worktrees_root' };
  }

  try {
    fs.rmdirSync(parentReal);
    return { removed: true, path: parentReal };
  } catch (err) {
    if (err?.code === 'ENOTEMPTY' || err?.code === 'EEXIST') return { removed: false, keptReason: 'not_empty' };
    if (err?.code === 'ENOENT') return { removed: false, keptReason: 'missing' };
    return { removed: false, keptReason: `rmdir_${err?.code || 'error'}`, error: err?.message || String(err) };
  }
}

/**
 * Compute planned branch deletions in `--dry-run`, excluding branches checked out in non-eligible worktrees.
 */
export function computePlannedBranchDeletes({ eligibleItems, allEntries, deleteBranches, filterIssue, hasProtectedPrunable = false }) {
  if (!deleteBranches) return [];
  const eligiblePathSet = new Set(eligibleItems.map((it) => it.wtPath));
  const protectedBranches = new Set(
    allEntries.filter((e) => !e.detached && e.branch && !eligiblePathSet.has(realIfExists(e.path))).map((e) => e.branch)
  );
  const seen = new Set();
  return eligibleItems
    .filter((it) => {
      if (!it.branch || it.branch === 'main' || protectedBranches.has(it.branch)) return false;
      if (!SHA_40_RE.test(it.headOid) || seen.has(it.branch)) return false;
      if (it.prunable && (filterIssue !== null || hasProtectedPrunable)) return false;
      seen.add(it.branch);
      return true;
    })
    .map((it) => ({ branch: it.branch, ref: `refs/heads/${it.branch}`, headOid: it.headOid }));
}

/**
 * Evaluate fixed-priority pre-DB / pre-GitHub worktree safety guards (steps 1-5).
 */
export function checkWorktreeStructuralGuards({
  isPrimaryMain, wtPath, rawPath, primaryRealPath, gitDirReal, gitCommonDirReal,
  branch, isSymlink, cwdReal, locked, detached,
}) {
  if (
    isPrimaryMain || wtPath === primaryRealPath ||
    (gitDirReal && gitCommonDirReal && gitDirReal === gitCommonDirReal) ||
    branch === 'main' || isSymlink || isPathAncestorOrSame(rawPath, cwdReal)
  ) {
    return { reason: 'skip-primary', detail: '' };
  }
  if (locked) return { reason: 'skip-locked', detail: '' };
  if (listInProgressOpsInGitDir(gitDirReal).length > 0) return { reason: 'skip-in-progress-op', detail: '' };
  if (detached || !branch) return { reason: 'skip-detached', detail: '' };
  if (!parseWorktreeBranchIssue(branch)) return { reason: 'skip-unparseable-issue', detail: '' };
  return null;
}

/**
 * Mark an item as skipped and clear eligibility.
 */
export function finalizeSkippedItem(item, reason, reasonDetail = '') {
  item.reason = reason;
  if (reasonDetail) item.reasonDetail = reasonDetail;
  item.eligible = false;
  item.action = 'skipped';
}

/**
 * Evaluate the 3-tier merge proof across candidates that survived pre-merge safety checks.
 */
export async function evaluateThreeTierMergeProofs({
  candidates, hasOriginMain, mergedMainPrs, closedPrsTruncated, canonicalSlug = '', commitExists, isAncestor,
}) {
  const verifiedWorkHeadsByIssue = new Map();
  const sensorCandidates = [];

  for (const item of candidates) {
    if (!hasOriginMain) { finalizeSkippedItem(item, 'skip-unmerged', 'missing_origin_main'); continue; }
    if (!(await commitExists(item.headOid))) { finalizeSkippedItem(item, 'skip-verify-failed', 'missing_head_commit'); continue; }
    let tier = 0;
    let missingMergeCommit = false;
    if (await isAncestor(item.headOid, 'refs/remotes/origin/main')) {
      tier = 1;
    } else {
      for (const pr of mergedMainPrs) {
        const headRef = String(pr.head?.ref || '').trim();
        const headSha = String(pr.head?.sha || '').trim();
        const mergeSha = String(pr.merge_commit_sha || '').trim();
        if (headRef !== item.branch || headSha !== item.headOid) continue;
        if (!(await commitExists(mergeSha))) { missingMergeCommit = true; continue; }
        if (await isAncestor(mergeSha, 'refs/remotes/origin/main')) { tier = 2; break; }
      }
    }
    if (tier > 0) {
      item.mergeProofTier = tier;
      if (item.role === 'work') {
        if (!verifiedWorkHeadsByIssue.has(item.issueNumber)) verifiedWorkHeadsByIssue.set(item.issueNumber, new Set());
        verifiedWorkHeadsByIssue.get(item.issueNumber).add(item.headOid);
      }
    } else if (item.role === 'sensor') {
      item._tier2MissingMergeCommit = missingMergeCommit;
      sensorCandidates.push(item);
    } else if (missingMergeCommit) {
      finalizeSkippedItem(item, 'skip-verify-failed', 'missing_merge_commit');
    } else {
      finalizeSkippedItem(item, 'skip-unmerged', closedPrsTruncated ? 'pr_history_truncated' : 'unmerged');
    }
  }

  for (const item of sensorCandidates) {
    const targetShas = new Set(verifiedWorkHeadsByIssue.get(item.issueNumber) || []);
    let missingMergeCommit = Boolean(item._tier2MissingMergeCommit);
    let missingPrHead = false;
    delete item._tier2MissingMergeCommit;
    for (const pr of mergedMainPrs) {
      const linked = extractStrictPrIssueRefs(pr, canonicalSlug);
      if (linked.length !== 1 || linked[0] !== item.issueNumber) continue;
      const headSha = String(pr.head?.sha || '').trim();
      const mergeSha = String(pr.merge_commit_sha || '').trim();
      if (!(await commitExists(mergeSha))) { missingMergeCommit = true; continue; }
      if (await isAncestor(mergeSha, 'refs/remotes/origin/main')) {
        if (!(await commitExists(headSha))) { missingPrHead = true; continue; }
        targetShas.add(headSha);
      }
    }
    let tier3Passed = false;
    for (const targetSha of targetShas) {
      if (await isAncestor(item.headOid, targetSha)) { tier3Passed = true; break; }
    }
    if (tier3Passed) item.mergeProofTier = 3;
    else if (missingMergeCommit) finalizeSkippedItem(item, 'skip-verify-failed', 'missing_merge_commit');
    else if (missingPrHead) finalizeSkippedItem(item, 'skip-verify-failed', 'missing_pr_head_commit');
    else finalizeSkippedItem(item, 'skip-unmerged', closedPrsTruncated ? 'pr_history_truncated' : 'unmerged');
  }
}

/**
 * Assemble the structured 19-field `dispatch worktree prune` JSON payload.
 */
export function buildWorktreePruneResult({
  dryRun, canonicalSlug, scopeKey, primaryRealPath, filterIssue, items, eligibleItems,
  removed, failed, stalePruned, stalePruneSkippedReason, deletedBranches, plannedBranchDeletes, removedParentDirs,
}) {
  const candidateItems = items.filter((it) => !it.isPrimaryMain);
  const skipped = candidateItems.filter((it) => it.reason.startsWith('skip-'));
  const reasonCounts = {};
  for (const item of candidateItems) {
    const key = String(item?.reason || 'unknown');
    reasonCounts[key] = (reasonCounts[key] || 0) + 1;
  }
  const ok = failed.length === 0;
  return {
    ok, exitCode: ok ? 0 : 1, text: '',
    data: {
      ok, dryRun, repo: canonicalSlug, scopeKey, localPath: primaryRealPath, filterIssue,
      total: candidateItems.length, removed, skipped, failed,
      stalePruned, stalePruneSkippedReason, deletedBranches, plannedBranchDeletes,
      removedParentDirs, reasonCounts,
      summary: {
        total: candidateItems.length, eligible: eligibleItems.length,
        removed: removed.length, skipped: skipped.length, failed: failed.length,
        deletedBranches: deletedBranches.length, removedParentDirs: removedParentDirs.length,
      },
      items,
    },
  };
}
