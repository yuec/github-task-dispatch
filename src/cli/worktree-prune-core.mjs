import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hasActiveLease } from '../shared/agent-state-leases.mjs';
import { getDataDir } from '../shared/paths.mjs';
import { stripMarkdownForMarkers } from '../shared/spec-rev.mjs';
import { getStrFlag } from './commands.mjs';

export const WORKTREE_BRANCH_RE = /^(?:work|sensor)\/issue-(\d+)(?:-[A-Za-z0-9._-]+)?$/;
export const SHA_40_RE = /^[0-9a-f]{40}$/;

export const ALLOWED_WORKTREE_PRUNE_FLAGS = new Set([
  'repo',
  'scope-key',
  'local-path',
  'issue',
  'dry-run',
  'apply',
  'delete-branches',
  'account',
  'gh-account',
  'sub',
  'subscription',
  'help',
]);

export const IN_PROGRESS_GIT_OP_FILES = Object.freeze([
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'rebase-merge',
  'rebase-apply',
]);

/**
 * Parse and validate CLI flags for `dispatch worktree prune`.
 */
export function parseWorktreePruneArgs({ flags = {}, extraPos = [] } = {}) {
  for (const key of Object.keys(flags)) {
    if (!ALLOWED_WORKTREE_PRUNE_FLAGS.has(key)) {
      throw new Error(`Unknown option "--${key}" for worktree prune`);
    }
  }
  if (extraPos.length > 0) {
    throw new Error(`Unexpected positional arguments for worktree prune: ${extraPos.join(' ')}`);
  }

  const wantsDryRun = flags['dry-run'] === true;
  const wantsApply = flags.apply === true;
  if (wantsDryRun && wantsApply) {
    throw new Error('Cannot specify both --dry-run and --apply');
  }
  if (flags['dry-run'] === false && !wantsApply) {
    throw new Error('Invalid --dry-run=false without --apply');
  }

  let filterIssue = null;
  if (flags.issue !== undefined) {
    const clean = String(flags.issue ?? '').trim();
    if (!/^\d+$/.test(clean)) {
      throw new Error(`Invalid integer for --issue: ${flags.issue}`);
    }
    const num = Number(clean);
    if (!Number.isSafeInteger(num) || num <= 0) {
      throw new Error(`Invalid positive integer for --issue: ${flags.issue}`);
    }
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
    dryRun: !wantsApply,
    deleteBranches: flags['delete-branches'] === true,
    rawRepo,
    rawScopeKey,
    explicitSubId,
    explicitAccountId,
    explicitLocalPath,
    filterIssue,
  };
}

/**
 * Resolve `dispatch.db` path without creating directories or modifying files.
 */
export function resolveDbFilePath({ env = process.env, configPath = '' } = {}) {
  const explicitDataDir = String(env.GITHUB_TASK_DISPATCH_DATA_DIR || '').trim();
  if (explicitDataDir) {
    return path.join(path.resolve(explicitDataDir), 'dispatch.db');
  }
  if (configPath) {
    return path.join(path.dirname(path.resolve(configPath)), 'dispatch.db');
  }
  return path.join(getDataDir({ env }), 'dispatch.db');
}

/**
 * Open `dispatch.db` in strict read-only mode and fail closed if missing, locked, or incomplete.
 */
export function openReadOnlyDispatchDb(dbPath) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Dispatch database not found: ${dbPath}`);
  }
  const conn = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = new Set(
      conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row?.name || ''))
        .filter(Boolean)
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
        try {
          return JSON.parse(row.value_json);
        } catch (err) {
          if (err instanceof SyntaxError) return fallback;
          throw err;
        }
      },
    };
    return { conn, roDb };
  } catch (err) {
    conn.close();
    throw err;
  }
}

/**
 * Load cached `repo_items` state and active leases strictly filtered by `scopeKey`.
 */
export function loadCachedRepoItems(conn, scopeKey) {
  const rows = conn
    .prepare('SELECT number, state, active_leases_json FROM repo_items WHERE scope_key = ?')
    .all(scopeKey);
  const byNumber = new Map();
  for (const row of rows) {
    const num = Number(row?.number);
    if (!Number.isSafeInteger(num) || num <= 0) continue;
    let activeLeases = {};
    let parseError = false;
    try {
      const parsed = JSON.parse(String(row?.active_leases_json || '{}'));
      activeLeases = parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) {
      parseError = Boolean(err);
    }
    byNumber.set(num, {
      number: num,
      state: String(row?.state || '').toLowerCase(),
      activeLeases,
      parseError,
    });
  }
  return byNumber;
}

/**
 * Resolve realpath when `targetPath` exists, otherwise fall back to `path.resolve`.
 */
export function realIfExists(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  try {
    return fs.realpathSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return resolved;
    }
    return resolved;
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
      current = {
        path: '',
        headOid: '',
        branch: '',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      };
    }
    if (tok.startsWith('worktree ')) {
      current.path = tok.slice('worktree '.length);
    } else if (tok.startsWith('HEAD ')) {
      current.headOid = tok.slice('HEAD '.length).trim();
    } else if (tok.startsWith('branch ')) {
      const ref = tok.slice('branch '.length).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (tok === 'detached') {
      current.detached = true;
    } else if (tok === 'bare') {
      current.bare = true;
    } else if (tok === 'locked' || tok.startsWith('locked ')) {
      current.locked = true;
    } else if (tok === 'prunable' || tok.startsWith('prunable ')) {
      current.prunable = true;
    }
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
  const entries = parseStatusPorcelainZ(rawPorcelainZ);
  if (entries.length === 0) {
    return { dirty: false, disposableNodeModulesSymlink: false, detail: 'clean' };
  }
  if (entries.length !== 1 || entries[0].xy !== '??' || entries[0].filePath !== 'node_modules') {
    return { dirty: true, disposableNodeModulesSymlink: false, detail: 'dirty_entries' };
  }

  const nmPath = path.join(wtPath, 'node_modules');
  const primaryNmPath = path.join(primaryRealPath, 'node_modules');
  let linkStat;
  try {
    linkStat = fs.lstatSync(nmPath);
  } catch (err) {
    return {
      dirty: true,
      disposableNodeModulesSymlink: false,
      detail: err?.code === 'ENOENT' ? 'missing_symlink' : 'lstat_failed',
    };
  }
  if (!linkStat.isSymbolicLink()) {
    return { dirty: true, disposableNodeModulesSymlink: false, detail: 'not_symlink' };
  }

  let origTarget = '';
  try {
    origTarget = fs.readlinkSync(nmPath);
  } catch (err) {
    return {
      dirty: true,
      disposableNodeModulesSymlink: false,
      detail: `readlink_failed:${err?.code || 'unknown'}`,
    };
  }

  let targetReal = '';
  try {
    targetReal = fs.realpathSync(nmPath);
  } catch (err) {
    return {
      dirty: true,
      disposableNodeModulesSymlink: false,
      detail: `broken_symlink:${err?.code || 'unknown'}`,
    };
  }

  let primaryNmReal = '';
  try {
    primaryNmReal = fs.realpathSync(primaryNmPath);
  } catch (err) {
    return {
      dirty: true,
      disposableNodeModulesSymlink: false,
      detail: `missing_primary_node_modules:${err?.code || 'unknown'}`,
    };
  }

  if (targetReal !== primaryNmReal) {
    return { dirty: true, disposableNodeModulesSymlink: false, detail: 'external_symlink' };
  }

  return {
    dirty: false,
    disposableNodeModulesSymlink: true,
    nmPath,
    origTarget,
    detail: 'disposable_node_modules_symlink',
  };
}

/**
 * Extract unique positive issue numbers from Markdown text after stripping code/blockquotes.
 */
export function extractIssueRefsFromText(text = '', excludeNumber = 0) {
  const cleaned = stripMarkdownForMarkers(String(text || ''));
  if (!cleaned) return [];
  const seen = new Set();
  for (const match of cleaned.matchAll(/(?<![A-Za-z0-9_/#])#(\d+)\b/g)) {
    const num = Number(match[1]);
    if (Number.isSafeInteger(num) && num > 0 && num !== excludeNumber) {
      seen.add(num);
    }
  }
  return [...seen];
}

/**
 * Extract all linked issue numbers across a PR's body and title for strict single-issue checking.
 */
export function extractStrictPrIssueRefs(pr) {
  if (!pr || typeof pr !== 'object') return [];
  const selfNum = Number(pr.number || 0);
  const combined = new Set([
    ...extractIssueRefsFromText(pr.body || '', selfNum),
    ...extractIssueRefsFromText(pr.title || '', selfNum),
  ]);
  return [...combined];
}

/**
 * Check whether an open PR blocks cleanup for `(branch, issueNumber)`.
 */
export function doesOpenPrBlockIssue(openPrs = [], branch = '', issueNumber = 0) {
  for (const pr of openPrs) {
    if (!pr || typeof pr !== 'object') continue;
    const headRef = String(pr.head?.ref || pr.headRefName || '').trim();
    if (branch && headRef && headRef === branch) {
      return { blocked: true, prNumber: pr.number || null, via: 'head_ref' };
    }
    if (issueNumber > 0) {
      const refs = extractIssueRefsFromText(pr.body || '', Number(pr.number || 0));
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
    if (rec.status === 'active') {
      const rawExp = rec.expiresAt;
      const expMs = rawExp ? Date.parse(String(rawExp)) : NaN;
      if (!Number.isFinite(expMs)) return true;
    }
  }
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
  try {
    return fs.lstatSync(wtPath).isSymbolicLink();
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false;
    return true;
  }
}

/**
 * Attempt non-recursive removal of `parentDir` only when strictly inside `<repo>-worktrees` and not a symlink.
 */
export function tryRemoveEmptyWorktreeParentDir(parentDir, primaryRealPath) {
  const worktreesRootReal = realIfExists(
    path.join(path.dirname(primaryRealPath), `${path.basename(primaryRealPath)}-worktrees`)
  );
  let st;
  try {
    st = fs.lstatSync(parentDir);
  } catch (err) {
    return { removed: false, keptReason: err?.code === 'ENOENT' ? 'missing' : `lstat_${err?.code || 'error'}` };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { removed: false, keptReason: st.isSymbolicLink() ? 'symlink' : 'not_directory' };
  }

  const parentReal = realIfExists(parentDir);
  const forbiddenRoots = new Set([
    '/',
    '/tmp',
    '/private/tmp',
    realIfExists(os.tmpdir()),
    realIfExists(os.homedir()),
    primaryRealPath,
    realIfExists(path.dirname(primaryRealPath)),
    worktreesRootReal,
  ]);
  if (forbiddenRoots.has(parentReal) || !isStrictlyInsideDir(worktreesRootReal, parentReal)) {
    return { removed: false, keptReason: 'outside_worktrees_root' };
  }

  try {
    fs.rmdirSync(parentReal);
    return { removed: true, path: parentReal };
  } catch (err) {
    if (err?.code === 'ENOTEMPTY' || err?.code === 'EEXIST') {
      return { removed: false, keptReason: 'not_empty' };
    }
    if (err?.code === 'ENOENT') {
      return { removed: false, keptReason: 'missing' };
    }
    return { removed: false, keptReason: `rmdir_${err?.code || 'error'}`, error: err?.message || String(err) };
  }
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
  candidates,
  hasOriginMain,
  mergedMainPrs,
  closedPrsTruncated,
  commitExists,
  isAncestor,
}) {
  const verifiedWorkHeadsByIssue = new Map();
  const sensorCandidates = [];

  for (const item of candidates) {
    if (!hasOriginMain) {
      finalizeSkippedItem(item, 'skip-unmerged', 'missing_origin_main');
      continue;
    }
    if (!(await commitExists(item.headOid))) {
      finalizeSkippedItem(item, 'skip-verify-failed', 'missing_head_commit');
      continue;
    }

    let tier = 0;
    if (await isAncestor(item.headOid, 'refs/remotes/origin/main')) {
      tier = 1;
    } else {
      for (const pr of mergedMainPrs) {
        const headRef = String(pr.head?.ref || '').trim();
        const headSha = String(pr.head?.sha || '').trim();
        const mergeSha = String(pr.merge_commit_sha || '').trim();
        if (headRef !== item.branch || headSha !== item.headOid) continue;
        if (!(await commitExists(mergeSha))) continue;
        if (await isAncestor(mergeSha, 'refs/remotes/origin/main')) {
          tier = 2;
          break;
        }
      }
    }

    if (tier > 0) {
      item.mergeProofTier = tier;
      if (item.role === 'work') {
        if (!verifiedWorkHeadsByIssue.has(item.issueNumber)) {
          verifiedWorkHeadsByIssue.set(item.issueNumber, new Set());
        }
        verifiedWorkHeadsByIssue.get(item.issueNumber).add(item.headOid);
      }
    } else if (item.role === 'sensor') {
      sensorCandidates.push(item);
    } else {
      finalizeSkippedItem(item, 'skip-unmerged', closedPrsTruncated ? 'pr_history_truncated' : 'unmerged');
    }
  }

  for (const item of sensorCandidates) {
    const targetShas = new Set(verifiedWorkHeadsByIssue.get(item.issueNumber) || []);
    for (const pr of mergedMainPrs) {
      const linked = extractStrictPrIssueRefs(pr);
      if (linked.length !== 1 || linked[0] !== item.issueNumber) continue;
      const headSha = String(pr.head?.sha || '').trim();
      const mergeSha = String(pr.merge_commit_sha || '').trim();
      if (!(await commitExists(mergeSha)) || !(await commitExists(headSha))) continue;
      if (await isAncestor(mergeSha, 'refs/remotes/origin/main')) {
        targetShas.add(headSha);
      }
    }

    let tier3Passed = false;
    for (const targetSha of targetShas) {
      if (await isAncestor(item.headOid, targetSha)) {
        tier3Passed = true;
        break;
      }
    }
    if (tier3Passed) {
      item.mergeProofTier = 3;
    } else {
      finalizeSkippedItem(item, 'skip-unmerged', closedPrsTruncated ? 'pr_history_truncated' : 'unmerged');
    }
  }
}

/**
 * Assemble the structured 19-field `dispatch worktree prune` JSON payload.
 */
export function buildWorktreePruneResult({
  dryRun,
  canonicalSlug,
  scopeKey,
  primaryRealPath,
  filterIssue,
  items,
  eligibleItems,
  removed,
  failed,
  stalePruned,
  stalePruneSkippedReason,
  deletedBranches,
  plannedBranchDeletes,
  removedParentDirs,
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
    ok,
    exitCode: ok ? 0 : 1,
    text: '',
    data: {
      ok,
      dryRun,
      repo: canonicalSlug,
      scopeKey,
      localPath: primaryRealPath,
      filterIssue,
      total: candidateItems.length,
      removed,
      skipped,
      failed,
      stalePruned,
      stalePruneSkippedReason,
      deletedBranches,
      plannedBranchDeletes,
      removedParentDirs,
      reasonCounts,
      summary: {
        total: candidateItems.length,
        eligible: eligibleItems.length,
        removed: removed.length,
        skipped: skipped.length,
        failed: failed.length,
        deletedBranches: deletedBranches.length,
        removedParentDirs: removedParentDirs.length,
      },
      items,
    },
  };
}
