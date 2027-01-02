import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadConfig, normalizeGithubAccountId } from '../shared/config.mjs';
import {
  buildIsolatedGitEnv, extractGithubEnvCredentials, redactGithubSecrets,
  resolveGithubAccountEnv, resolveScopedGithubAccountStrict,
} from '../shared/github-accounts.mjs';
import { runGh } from '../shared/github-sync.mjs';
import { parseGhApiHttpOutput } from '../shared/github-sync-helpers.mjs';
import { resolveConfiguredRepoScope, resolveLocalPathForRepo } from '../shared/operations/repos.mjs';
import { getDataDir, getGhResolution, getGitResolution } from '../shared/paths.mjs';
import { parseGitRemoteUrl } from '../shared/scope-key.mjs';
import {
  SHA_40_RE, acquireHeadLocks, acquireWorktreesAddMutex, buildWorktreePruneResult, checkWorktreeStructuralGuards,
  computePlannedBranchDeletes, doesOpenPrBlockIssue, evaluateThreeTierMergeProofs, evaluateWorktreeDirtiness,
  finalizeSkippedItem, hasActiveOrInvalidCommentLeases, hasActiveOrInvalidLease, hasUnexpectedWorktreeAdminEntry,
  isWorktreeLocked, isWorktreePathSymlink, lookupPrunableGitDir, openReadOnlyDispatchDb, parseWorktreeBranchIssue,
  parseWorktreeListPorcelainZ, parseWorktreePruneArgs, readDbProtectionState, realIfExists, releaseHeadLocks,
  releaseWorktreesAddMutex, resolveDbFilePath, tryRemoveEmptyWorktreeParentDir,
} from './worktree-prune-core.mjs';

const execFileAsync = promisify(execFile);

async function resolveScopedGithubAuth(cfg, { slug, resolvedScope, explicitSub, explicitAccountId, secretsPath, runner }) {
  let account = null;
  if (explicitAccountId) {
    const cleanId = normalizeGithubAccountId(explicitAccountId);
    account = (cfg?.githubAccounts || []).find((a) => a && a.id === cleanId && a.enabled !== false) || null;
    if (!account) {
      const err = new Error(`GitHub account "${cleanId}" not found or disabled`);
      err.code = 'github_account_auth_failed';
      throw err;
    }
  } else {
    account = resolveScopedGithubAccountStrict(cfg, {
      repo: resolvedScope?.repoConfig || resolvedScope?.scope || slug,
      subscription: explicitSub || null,
    });
  }
  if (!account?.id) {
    return { account: null, creds: null, knownSecrets: [], ghOpts: { cfg, secretsPath, execFn: runner } };
  }
  const resolved = await resolveGithubAccountEnv(cfg, account.id, { secretsPath, execFn: runner });
  const creds = extractGithubEnvCredentials(resolved.env, { accountId: account.id });
  return {
    account,
    creds,
    knownSecrets: creds.knownSecrets,
    ghOpts: { cfg, secretsPath, accountId: account.id, resolvedEnv: resolved.env, execFn: runner },
  };
}

async function ghApiJson(endpoint, ghOpts) {
  const { stdout } = await runGh(['api', '-i', endpoint], ghOpts);
  return parseGhApiHttpOutput(stdout);
}

async function fetchPaginatedApi(buildPath, maxPages, errContext, ghOpts) {
  const items = [];
  let reachedEnd = false;
  for (let page = 1; page <= maxPages && !reachedEnd; page += 1) {
    const res = await ghApiJson(buildPath(page), ghOpts);
    if (res.status >= 400 || !Array.isArray(res.data)) {
      const msg = typeof res.data === 'object' && res.data?.message ? res.data.message : `HTTP ${res.status || 500}`;
      throw new Error(`${errContext}: ${msg}`);
    }
    items.push(...res.data);
    if (res.data.length < 100) reachedEnd = true;
  }
  return { items, truncated: !reachedEnd && items.length > 0 };
}

async function fetchGithubPruneSnapshot(canonicalSlug, ghOpts) {
  const openPrsRes = await fetchPaginatedApi(
    (p) => `/repos/${canonicalSlug}/pulls?state=open&per_page=100&page=${p}`, 30,
    `Failed to list open PRs for ${canonicalSlug}`, ghOpts
  );
  if (openPrsRes.truncated) {
    throw new Error(`Open PR list truncated for ${canonicalSlug}; aborting worktree prune fail-closed`);
  }
  const openIssuesRes = await fetchPaginatedApi(
    (p) => `/repos/${canonicalSlug}/issues?state=open&per_page=100&page=${p}`, 30,
    `Failed to list open issues for ${canonicalSlug}`, ghOpts
  );
  if (openIssuesRes.truncated) {
    throw new Error(`Open issue list truncated for ${canonicalSlug}; aborting worktree prune fail-closed`);
  }
  const openIssueNumbers = new Set(
    openIssuesRes.items.filter((it) => it && !it.pull_request).map((it) => Number(it.number)).filter((n) => Number.isSafeInteger(n) && n > 0)
  );
  const closedPrsRes = await fetchPaginatedApi(
    (p) => `/repos/${canonicalSlug}/pulls?state=closed&per_page=100&page=${p}`, 30,
    `Failed to list closed PRs for ${canonicalSlug}`, ghOpts
  );
  return {
    openPrs: openPrsRes.items, openIssueNumbers, closedPrsTruncated: closedPrsRes.truncated,
    mergedMainPrs: closedPrsRes.items.filter((pr) => pr && pr.merged_at != null && String(pr.base?.ref || '').trim() === 'main'),
  };
}

async function execGit(runner, gitBin, cwd, args, gitEnv, { trim = true } = {}) {
  const res = await runner(gitBin, args, { cwd, env: gitEnv, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  const out = String(res?.stdout || '');
  return trim ? out.trim() : out;
}

async function execGitOk(runner, gitBin, cwd, args, gitEnv) {
  try { await execGit(runner, gitBin, cwd, args, gitEnv); return true; }
  catch (err) { if (err?.code === 1 || err?.code === 128) return false; throw err; }
}

function buildIsolatedPruneGitEnv({ creds, env, ghBin }) {
  if (creds) return { ...buildIsolatedGitEnv({ token: creds.token, host: creds.host, ghBin, baseEnv: env }), GIT_OPTIONAL_LOCKS: '0' };
  return { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0' };
}

async function verifyPrimaryOrigin({ primaryRealPath, expectedGitHost, canonicalSlug, runner, gitBin, gitEnv }) {
  let originUrl = '';
  try { originUrl = await execGit(runner, gitBin, primaryRealPath, ['config', '--get', 'remote.origin.url'], gitEnv); }
  catch (err) { originUrl = err?.stdout ? String(err.stdout).trim() : ''; }
  if (!originUrl) {
    try { originUrl = await execGit(runner, gitBin, primaryRealPath, ['remote', 'get-url', 'origin'], gitEnv); }
    catch (err) { throw new Error(`Failed to read git origin remote URL in ${primaryRealPath}: ${err?.message || err}`); }
  }
  const parsed = parseGitRemoteUrl(originUrl);
  if (!parsed) throw new Error(`Invalid git origin remote URL "${originUrl}" in ${primaryRealPath}`);
  if (parsed.gitHost.toLowerCase() !== expectedGitHost.toLowerCase() || parsed.repo.toLowerCase() !== canonicalSlug.toLowerCase()) {
    throw new Error(`Git origin mismatch: expected ${expectedGitHost}/${canonicalSlug}, got ${parsed.gitHost}/${parsed.repo}`);
  }
}

async function resolveEntryGitDirs(entry, primaryGitCommonDir, runner, gitBin, gitEnv) {
  if (!entry.prunable && !isWorktreePathSymlink(entry.path) && fs.existsSync(entry.path)) {
    try {
      const out = await execGit(runner, gitBin, entry.path, ['rev-parse', '--git-dir', '--git-common-dir'], gitEnv);
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length >= 2) {
        return {
          gitDirReal: realIfExists(path.resolve(entry.path, lines[0])),
          gitCommonDirReal: realIfExists(path.resolve(entry.path, lines[1])),
        };
      }
    } catch (err) {
      const fallbackDir = lookupPrunableGitDir(entry.path, primaryGitCommonDir);
      return { gitDirReal: fallbackDir, gitCommonDirReal: fallbackDir ? primaryGitCommonDir : '', error: err?.message };
    }
  }
  const fallbackDir = lookupPrunableGitDir(entry.path, primaryGitCommonDir);
  return { gitDirReal: fallbackDir, gitCommonDirReal: fallbackDir ? primaryGitCommonDir : '' };
}

async function buildWorktreeItems({
  allEntries, filterIssue, primaryRealPath, primaryGitCommonDir, runner, gitBin, gitEnv,
}) {
  const items = [];
  for (let idx = 0; idx < allEntries.length; idx += 1) {
    const entry = allEntries[idx];
    const isSymlink = isWorktreePathSymlink(entry.path);
    const wtReal = realIfExists(entry.path);
    const isPrimaryMain = !isSymlink && (wtReal === primaryRealPath || idx === 0);
    const parsedBranch = entry.detached ? null : parseWorktreeBranchIssue(entry.branch);
    if (filterIssue !== null && (!parsedBranch || parsedBranch.issueNumber !== filterIssue)) continue;
    const { gitDirReal, gitCommonDirReal } = await resolveEntryGitDirs(
      entry, primaryGitCommonDir, runner, gitBin, gitEnv
    );
    items.push({
      path: wtReal, rawPath: entry.path, wtPath: wtReal, branch: entry.branch, headOid: entry.headOid,
      detached: entry.detached, bare: entry.bare, locked: isWorktreeLocked(entry, gitDirReal),
      prunable: entry.prunable, isPrimaryMain, isSymlink, gitDirReal, gitCommonDirReal,
      role: parsedBranch?.role || null, issueNumber: parsedBranch?.issueNumber || null,
      disposableNodeModulesSymlink: false, nmSymlinkOrigTarget: '',
      reason: '', reasonDetail: '', eligible: false, action: 'pending', mergeProofTier: null,
      parentDirKept: null, parentDirRemoved: null, branchDeleted: false,
    });
  }
  return items;
}

async function listWorktreeEntries(primaryRealPath, runner, gitBin, gitEnv) {
  const raw = await execGit(runner, gitBin, primaryRealPath, ['worktree', 'list', '--porcelain', '-z'], gitEnv, { trim: false });
  return parseWorktreeListPorcelainZ(raw);
}

async function resolveAllWorktreeGitDirs(entries, ctx) {
  const dirs = [];
  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx];
    let dir = '';
    if (idx === 0 || realIfExists(entry.path) === ctx.primaryRealPath) {
      dir = ctx.primaryGitDir;
    } else {
      const resolved = await resolveEntryGitDirs(entry, ctx.primaryGitCommonDir, ctx.runner, ctx.gitBin, ctx.gitEnv);
      dir = resolved.gitDirReal;
    }
    if (!dir || !fs.existsSync(dir)) return null;
    dirs.push(dir);
  }
  return dirs;
}

async function readPrimaryHeadBranch(ctx) {
  try {
    return await execGit(ctx.runner, ctx.gitBin, ctx.primaryRealPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], ctx.gitEnv);
  } catch (headErr) {
    if (headErr?.code !== 1 && headErr?.code !== 128) throw headErr;
    return '';
  }
}

async function checkBranchCheckoutState(branch, ctx, ownLockedGitDirs = null, worktreesDir = '') {
  const primaryHead = await readPrimaryHeadBranch(ctx);
  const entries = await listWorktreeEntries(ctx.primaryRealPath, ctx.runner, ctx.gitBin, ctx.gitEnv);
  if (primaryHead === branch || entries.some((e) => !e.detached && e.branch === branch)) {
    return { checkedOut: true, reason: 'checked_out_in_worktree' };
  }
  const gitDirs = await resolveAllWorktreeGitDirs(entries, ctx);
  if (!gitDirs) return { checkedOut: true, reason: 'worktree_gitdir_unresolvable' };
  for (const dir of gitDirs) {
    if (ownLockedGitDirs) {
      if (!ownLockedGitDirs.has(dir)) return { checkedOut: true, reason: 'worktree_list_changed' };
    } else if (fs.existsSync(path.join(dir, 'HEAD.lock'))) {
      return { checkedOut: true, reason: 'head_lock_active' };
    }
  }
  if (worktreesDir && hasUnexpectedWorktreeAdminEntry(worktreesDir, ownLockedGitDirs || new Set(gitDirs))) {
    return { checkedOut: true, reason: 'worktree_list_changed' };
  }
  const primaryHeadAfter = await readPrimaryHeadBranch(ctx);
  const entriesAfter = await listWorktreeEntries(ctx.primaryRealPath, ctx.runner, ctx.gitBin, ctx.gitEnv);
  if (primaryHeadAfter === branch || entriesAfter.some((e) => !e.detached && e.branch === branch)) {
    return { checkedOut: true, reason: 'checked_out_in_worktree' };
  }
  if (entriesAfter.length !== entries.length || entriesAfter.some((e, i) => e.path !== entries[i]?.path || e.branch !== entries[i]?.branch)) {
    return { checkedOut: true, reason: 'worktree_list_changed' };
  }
  return { checkedOut: false, reason: '' };
}

function makePruneFailedEntry(item, error, extra = {}) {
  return {
    path: item.wtPath, wtPath: item.wtPath, branch: item.branch, issueNumber: item.issueNumber,
    error, unlinkedNodeModulesSymlink: Boolean(item.disposableNodeModulesSymlink), symlinkRestored: false, ...extra,
  };
}

function recordBranchLockReleaseFailure({ item, errors, ctx, failed }) {
  const safeMsgs = errors.map((err) => redactGithubSecrets(err?.message || String(err), { knownSecrets: ctx.knownSecrets }));
  item.eligible = false;
  item.reason = 'failed';
  if (!item.reasonDetail) item.reasonDetail = 'lock_release_failed';
  item.action = 'failed';
  failed.push(makePruneFailedEntry(item, `lock/mutex cleanup failed: ${safeMsgs.join('; ')}`, { lockReleaseFailed: true }));
}

async function deleteVerifiedBranchUnderLocks({ item, ctx, branchRef, lockRes, wtMutex, deletedBranches, failed }) {
  let pre;
  try {
    pre = await checkBranchCheckoutState(item.branch, ctx, lockRes.lockedDirSet, wtMutex.worktreesDir);
  } catch (err) {
    item.branchDeleteSkipped = redactGithubSecrets(err?.message || 'worktree_list_failed', { knownSecrets: ctx.knownSecrets });
    return { fatalAbort: false };
  }
  if (pre.checkedOut) { item.branchDeleteSkipped = pre.reason; return { fatalAbort: false }; }

  try {
    await execGit(ctx.runner, ctx.gitBin, ctx.primaryRealPath, ['update-ref', '-d', branchRef, item.headOid], ctx.gitEnv);
  } catch (err) {
    item.branchDeleteSkipped = redactGithubSecrets(err?.message || 'cas_delete_rejected', { knownSecrets: ctx.knownSecrets });
    return { fatalAbort: false };
  }

  let post = { checkedOut: true, reason: 'post_verify_failed' };
  try {
    post = await checkBranchCheckoutState(item.branch, ctx, lockRes.lockedDirSet, wtMutex.worktreesDir);
  } catch (err) {
    post = { checkedOut: true, reason: redactGithubSecrets(err?.message || 'post_verify_failed', { knownSecrets: ctx.knownSecrets }) };
  }
  if (post.checkedOut) {
    let restoreError = '';
    try {
      await execGit(ctx.runner, ctx.gitBin, ctx.primaryRealPath, ['update-ref', branchRef, item.headOid, '0'.repeat(40)], ctx.gitEnv);
      const verifiedOid = await execGit(ctx.runner, ctx.gitBin, ctx.primaryRealPath, ['rev-parse', '--verify', '--quiet', branchRef], ctx.gitEnv);
      if (verifiedOid !== item.headOid) restoreError = `restored_oid_mismatch:${verifiedOid || 'missing'}`;
    } catch (restoreErr) {
      restoreError = redactGithubSecrets(restoreErr?.message || 'branch_restore_failed', { knownSecrets: ctx.knownSecrets });
    }
    if (restoreError) {
      item.eligible = false;
      item.reason = 'failed';
      item.reasonDetail = 'branch_restore_failed';
      item.action = 'failed';
      item.branchDeleteSkipped = restoreError;
      failed.push(makePruneFailedEntry(item, `branch delete restore failed (${post.reason}): ${restoreError}`, { branchRestoreFailed: true }));
      return { fatalAbort: true };
    }
    item.branchDeleteSkipped = post.reason;
    return { fatalAbort: false };
  }
  item.branchDeleted = true;
  deletedBranches.push({ branch: item.branch, ref: branchRef, headOid: item.headOid });
  return { fatalAbort: false };
}

async function trySafeDeleteBranch({ item, ctx, deletedBranches, failed }) {
  if (!item.branch || item.branch === 'main' || !SHA_40_RE.test(item.headOid)) return { fatalAbort: false };
  const wtMutex = acquireWorktreesAddMutex(ctx.primaryGitCommonDir);
  if (!wtMutex.ok) {
    item.branchDeleteSkipped = wtMutex.reason;
    if (!wtMutex.rollbackErrors?.length) return { fatalAbort: false };
    recordBranchLockReleaseFailure({ item, errors: wtMutex.rollbackErrors, ctx, failed });
    return { fatalAbort: true };
  }

  const branchRef = `refs/heads/${item.branch}`;
  let fatalAbort = false;
  const releaseErrors = [];
  try {
    let gitDirs = null;
    try {
      const entries = await listWorktreeEntries(ctx.primaryRealPath, ctx.runner, ctx.gitBin, ctx.gitEnv);
      gitDirs = await resolveAllWorktreeGitDirs(entries, ctx);
    } catch (err) {
      item.branchDeleteSkipped = redactGithubSecrets(err?.message || 'worktree_list_failed', { knownSecrets: ctx.knownSecrets });
    }
    if (!item.branchDeleteSkipped && (!gitDirs || hasUnexpectedWorktreeAdminEntry(wtMutex.worktreesDir, new Set(gitDirs)))) {
      item.branchDeleteSkipped = !gitDirs ? 'worktree_gitdir_unresolvable' : 'worktree_list_changed';
    } else if (!item.branchDeleteSkipped) {
      const lockRes = acquireHeadLocks(gitDirs);
      if (!lockRes.ok) {
        item.branchDeleteSkipped = lockRes.reason;
        if (lockRes.rollbackErrors?.length) releaseErrors.push(...lockRes.rollbackErrors);
      } else {
        try {
          const delRes = await deleteVerifiedBranchUnderLocks({ item, ctx, branchRef, lockRes, wtMutex, deletedBranches, failed });
          if (delRes.fatalAbort) fatalAbort = true;
        } finally {
          releaseErrors.push(...releaseHeadLocks(lockRes.locks));
        }
      }
    }
  } finally {
    releaseErrors.push(...releaseWorktreesAddMutex(wtMutex));
  }
  if (releaseErrors.length > 0) {
    recordBranchLockReleaseFailure({ item, errors: releaseErrors, ctx, failed });
    fatalAbort = true;
  }
  return { fatalAbort };
}

function checkEntryDbAndIdentity({ item, entry, entryIdx, dbState, gitDirReal, gitCommonDirReal, ctx }) {
  const skip = (reason, detail = '') => { finalizeSkippedItem(item, reason, detail); return { ok: false }; };
  if (dbState.activeOccupancySet.has(item.issueNumber)) return skip('skip-occupancy-active', 'toctou_occupancy');
  const cachedItem = dbState.cachedItemsByNumber.get(item.issueNumber);
  if (cachedItem && (cachedItem.parseError || hasActiveOrInvalidLease(cachedItem.activeLeases, Date.now()))) {
    return skip('skip-active-lease', 'toctou_cached_lease');
  }
  if (isWorktreePathSymlink(item.rawPath)) return skip('skip-primary', 'toctou_symlink');
  const effectiveGitDir = gitDirReal || item.gitDirReal;
  const guardHit = checkWorktreeStructuralGuards({
    isPrimaryMain: entryIdx === 0 || realIfExists(entry.path) === ctx.primaryRealPath,
    wtPath: realIfExists(entry.path), rawPath: item.rawPath, primaryRealPath: ctx.primaryRealPath,
    gitDirReal: effectiveGitDir, gitCommonDirReal, branch: entry.branch, isSymlink: false,
    cwdReal: ctx.cwdReal, locked: isWorktreeLocked(entry, effectiveGitDir), detached: entry.detached,
  });
  if (guardHit) return skip(guardHit.reason, `toctou_${guardHit.reason.replace('skip-', '')}`);
  if (item.gitDirReal && gitDirReal && gitDirReal !== item.gitDirReal) return skip('skip-verify-failed', 'toctou_gitdir_changed');
  if (entry.branch !== item.branch) return skip('skip-unmerged', 'toctou_branch_changed');
  if (entry.headOid !== item.headOid) return skip('skip-unmerged', 'toctou_head_changed');
  return { ok: true };
}

async function verifyCandidateIdentityAndProtection({ item, ctx }) {
  const skip = (reason, detail = '') => { finalizeSkippedItem(item, reason, detail); return { ok: false }; };
  const liveIssue = await ctx.checkIssueClosed(item.issueNumber, { bypassCache: true });
  if (!liveIssue.ok) return skip(liveIssue.reason, liveIssue.detail);
  const liveLease = await ctx.checkLiveCommentsLease(item.issueNumber, { bypassCache: true });
  if (!liveLease.ok) return skip(liveLease.reason, liveLease.detail);
  const dbState = readDbProtectionState(ctx.dbPath, ctx.scopeKey);
  if (isWorktreePathSymlink(item.rawPath)) return skip('skip-primary', 'toctou_symlink');
  let entries;
  try {
    entries = await listWorktreeEntries(ctx.primaryRealPath, ctx.runner, ctx.gitBin, ctx.gitEnv);
  } catch (err) {
    return skip('skip-verify-failed', `toctou_worktree_list_failed:${err?.message || 'err'}`);
  }
  const entryIdx = entries.findIndex((e) => realIfExists(e.path) === item.wtPath || e.path === item.rawPath);
  if (entryIdx < 0) return skip('skip-verify-failed', 'toctou_worktree_missing');
  const entry = entries[entryIdx];
  const { gitDirReal, gitCommonDirReal } = await resolveEntryGitDirs(entry, ctx.primaryGitCommonDir, ctx.runner, ctx.gitBin, ctx.gitEnv);
  const identity = checkEntryDbAndIdentity({ item, entry, entryIdx, dbState, gitDirReal, gitCommonDirReal, ctx });
  return identity.ok ? { ok: true, entry } : { ok: false };
}

async function verifyItemBeforeApply(item, ctx) {
  const skip = (reason, detail = '') => { finalizeSkippedItem(item, reason, detail); return { ok: false }; };
  const common = await verifyCandidateIdentityAndProtection({ item, ctx });
  if (!common.ok) return { ok: false };
  const { entry } = common;
  if (item.prunable) {
    if (!entry.prunable || fs.existsSync(item.rawPath)) return skip('skip-verify-failed', 'toctou_prunable_changed');
    return { ok: true, deferredPrunable: true };
  }
  if (entry.prunable || !fs.existsSync(item.rawPath)) return skip('skip-verify-failed', 'missing_worktree_dir');
  if (realIfExists(item.rawPath) !== item.wtPath) return skip('skip-verify-failed', 'toctou_path_changed');
  try {
    const headNow = await execGit(ctx.runner, ctx.gitBin, item.wtPath, ['rev-parse', 'HEAD'], ctx.gitEnv);
    if (headNow !== item.headOid) return skip('skip-unmerged', 'toctou_head_changed');
  } catch (err) {
    return skip('skip-verify-failed', `toctou_rev_parse_failed:${err?.message || 'err'}`);
  }
  let toctouStatus = '';
  try {
    toctouStatus = await execGit(
      ctx.runner, ctx.gitBin, item.wtPath, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], ctx.gitEnv, { trim: false }
    );
  } catch (err) {
    return skip('skip-verify-failed', `toctou_status_failed:${err?.message || 'err'}`);
  }
  const toctouDirty = evaluateWorktreeDirtiness(toctouStatus, item.wtPath, ctx.primaryRealPath);
  if (toctouDirty.dirty) return skip('skip-dirty', `toctou_${toctouDirty.detail}`);
  return { ok: true, deferredPrunable: false, toctouDirty };
}

async function verifyPrunableBeforeGlobalPrune(prunableEligibleItems, ctx) {
  // Phase A: Run all remote GitHub checks first; never hold or reuse pre-remote local state.
  let blocked = false;
  for (const item of prunableEligibleItems) {
    try {
      const liveIssue = await ctx.checkIssueClosed(item.issueNumber, { bypassCache: true });
      if (!liveIssue.ok) { finalizeSkippedItem(item, liveIssue.reason, liveIssue.detail); blocked = true; continue; }
      const liveLease = await ctx.checkLiveCommentsLease(item.issueNumber, { bypassCache: true });
      if (!liveLease.ok) { finalizeSkippedItem(item, liveLease.reason, liveLease.detail); blocked = true; }
    } catch (err) {
      finalizeSkippedItem(item, 'skip-verify-failed', redactGithubSecrets(err?.message || 'reverify_failed', { knownSecrets: ctx.knownSecrets }));
      blocked = true;
    }
  }
  if (blocked) return false;

  // Phase B: Take fresh local worktree + DB + identity/lock snapshot immediately before global prune.
  let freshEntries;
  let dbState;
  try {
    freshEntries = await listWorktreeEntries(ctx.primaryRealPath, ctx.runner, ctx.gitBin, ctx.gitEnv);
    dbState = readDbProtectionState(ctx.dbPath, ctx.scopeKey);
  } catch (err) {
    const detail = redactGithubSecrets(err?.message || 'local_reverify_failed', { knownSecrets: ctx.knownSecrets });
    for (const item of prunableEligibleItems) finalizeSkippedItem(item, 'skip-verify-failed', detail);
    return false;
  }

  const eligibleByKey = new Map();
  for (const item of prunableEligibleItems) {
    eligibleByKey.set(item.wtPath, item);
    eligibleByKey.set(item.rawPath, item);
  }
  const seenEligible = new Set();
  for (let idx = 0; idx < freshEntries.length; idx += 1) {
    const entry = freshEntries[idx];
    const isPrunableEntry = entry.prunable || (idx > 0 && !isWorktreePathSymlink(entry.path) && !fs.existsSync(entry.path));
    if (!isPrunableEntry) continue;
    const matched = eligibleByKey.get(realIfExists(entry.path)) || eligibleByKey.get(entry.path);
    if (!matched) { blocked = true; continue; }
    seenEligible.add(matched);
    try {
      const { gitDirReal, gitCommonDirReal } = await resolveEntryGitDirs(entry, ctx.primaryGitCommonDir, ctx.runner, ctx.gitBin, ctx.gitEnv);
      const identity = checkEntryDbAndIdentity({ item: matched, entry, entryIdx: idx, dbState, gitDirReal, gitCommonDirReal, ctx });
      if (!identity.ok) { blocked = true; continue; }
      if (!entry.prunable || fs.existsSync(matched.rawPath)) {
        finalizeSkippedItem(matched, 'skip-verify-failed', 'toctou_prunable_changed');
        blocked = true;
      }
    } catch (err) {
      finalizeSkippedItem(matched, 'skip-verify-failed', redactGithubSecrets(err?.message || 'reverify_failed', { knownSecrets: ctx.knownSecrets }));
      blocked = true;
    }
  }
  if (seenEligible.size !== prunableEligibleItems.length) {
    for (const item of prunableEligibleItems) {
      if (!seenEligible.has(item) && !item.reason.startsWith('skip-')) finalizeSkippedItem(item, 'skip-verify-failed', 'toctou_prunable_missing');
    }
    blocked = true;
  }
  return !blocked;
}

function recordRemovedWorktree({ item, unlinkedNodeModulesSymlink, primaryRealPath, removed, removedParentDirs }) {
  item.reason = 'removed';
  item.action = 'removed';
  removed.push({
    path: item.wtPath, wtPath: item.wtPath, branch: item.branch, issueNumber: item.issueNumber,
    mergeProofTier: item.mergeProofTier, unlinkedNodeModulesSymlink,
  });
  const parentRes = tryRemoveEmptyWorktreeParentDir(path.dirname(item.wtPath), primaryRealPath);
  if (parentRes.removed) {
    item.parentDirRemoved = parentRes.path;
    removedParentDirs.push(parentRes.path);
  } else if (parentRes.keptReason) {
    item.parentDirKept = parentRes.keptReason;
  }
}

async function executeApplyForItem({
  item, ctx, deleteBranches, removed, failed, deletedBranches, removedParentDirs, prunableEligibleItems,
}) {
  const precheck = await verifyItemBeforeApply(item, ctx);
  if (!precheck.ok) return;
  if (precheck.deferredPrunable) { prunableEligibleItems.push(item); return; }

  const { toctouDirty } = precheck;
  let unlinkedNodeModulesSymlink = false;
  let origTarget = toctouDirty.origTarget || item.nmSymlinkOrigTarget || '';
  const nmPath = toctouDirty.nmPath || path.join(item.wtPath, 'node_modules');

  try {
    if (toctouDirty.disposableNodeModulesSymlink) {
      if (!origTarget) origTarget = fs.readlinkSync(nmPath);
      fs.unlinkSync(nmPath);
      unlinkedNodeModulesSymlink = true;
    }
    await execGit(ctx.runner, ctx.gitBin, ctx.primaryRealPath, ['worktree', 'remove', item.wtPath], ctx.gitEnv);
  } catch (err) {
    let symlinkRestored = false;
    if (unlinkedNodeModulesSymlink) {
      try { fs.symlinkSync(origTarget, nmPath); symlinkRestored = true; } catch (restoreErr) { symlinkRestored = Boolean(restoreErr && false); }
    }
    const safeErr = redactGithubSecrets(err?.message || String(err), { knownSecrets: ctx.knownSecrets });
    item.eligible = false; item.reason = 'failed'; item.reasonDetail = safeErr; item.action = 'failed';
    failed.push(makePruneFailedEntry(item, safeErr, { unlinkedNodeModulesSymlink, symlinkRestored }));
    return;
  }

  recordRemovedWorktree({ item, unlinkedNodeModulesSymlink, primaryRealPath: ctx.primaryRealPath, removed, removedParentDirs });
  if (deleteBranches) return trySafeDeleteBranch({ item, ctx, deletedBranches, failed });
  return { fatalAbort: false };
}

/**
 * Execute `dispatch worktree prune` safely without triggering DB migrations or `git fetch`.
 */
export async function runWorktreePruneCommand({
  flags = {}, extraPos = [], cwd = process.cwd(), env = process.env, execFn = null, configPath = '', secretsPath = '',
  cfg: injectedCfg = null, dbPath: injectedDbPath = '', accountId: injectedAccountId = '',
} = {}) {
  const {
    dryRun, deleteBranches, rawRepo, rawScopeKey, explicitSubId, explicitAccountId, explicitLocalPath, filterIssue,
  } = parseWorktreePruneArgs({ flags, extraPos });
  const runner = typeof execFn === 'function' ? execFn : execFileAsync;
  const ghBin = getGhResolution({ env }).bin;
  const gitBin = getGitResolution({ env }).bin;
  const cfg = injectedCfg || loadConfig(configPath || path.join(getDataDir({ env, create: !dryRun }), 'config.json'));
  let explicitSub = null;
  if (explicitSubId.trim()) {
    explicitSub = (cfg?.subscriptions || []).find((s) => s && s.id === explicitSubId.trim()) || null;
    if (!explicitSub) throw new Error(`Subscription not found: ${explicitSubId}`);
  }
  const resolvedScope = resolveConfiguredRepoScope(cfg, {
    repo: rawRepo, scopeKey: rawScopeKey, accountId: explicitAccountId, subscriptionId: explicitSubId,
    allowUnconfigured: Boolean(explicitLocalPath.trim()),
  });
  const canonicalSlug = resolvedScope.repo;
  const scopeKey = resolvedScope.scopeKey;
  const expectedGitHost = resolvedScope.scope?.gitHost || 'github.com';
  const dbPath = resolveDbFilePath({ env, configPath, dbPath: injectedDbPath });
  const { roDb, close: closeReadOnlyDb } = openReadOnlyDispatchDb(dbPath);
  let knownSecrets = [];
  try {
    const { localPath } = await resolveLocalPathForRepo(roDb, cfg, canonicalSlug, {
      scopeKey, explicitLocalPath, hostPaths: [cwd], readOnly: true,
    });
    const trimmedPath = String(localPath || '').trim();
    if (!trimmedPath || !fs.existsSync(trimmedPath) || !fs.statSync(trimmedPath).isDirectory()) {
      throw new Error(`Could not resolve local checkout for ${canonicalSlug}; pass --local-path <dir>`);
    }
    const primaryRealPath = fs.realpathSync(path.resolve(trimmedPath));
    const effectiveAccountId = explicitAccountId || String(injectedAccountId || '').trim();
    const auth = await resolveScopedGithubAuth(cfg, { slug: canonicalSlug, resolvedScope, explicitSub, explicitAccountId: effectiveAccountId, secretsPath, runner });
    knownSecrets = auth.knownSecrets;
    const gitEnv = buildIsolatedPruneGitEnv({ creds: auth.creds, env, ghBin });
    const topLevelRaw = await execGit(runner, gitBin, primaryRealPath, ['rev-parse', '--show-toplevel'], gitEnv);
    if (!topLevelRaw || realIfExists(path.resolve(primaryRealPath, topLevelRaw)) !== primaryRealPath) {
      throw new Error(`Local path ${primaryRealPath} is not the git repository root`);
    }
    const primaryGitDirsRaw = await execGit(runner, gitBin, primaryRealPath, ['rev-parse', '--git-dir', '--git-common-dir'], gitEnv);
    const [primaryGitDirRaw, primaryGitCommonRaw] = primaryGitDirsRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const primaryGitDir = realIfExists(path.resolve(primaryRealPath, primaryGitDirRaw));
    const primaryGitCommonDir = realIfExists(path.resolve(primaryRealPath, primaryGitCommonRaw));
    await verifyPrimaryOrigin({ primaryRealPath, expectedGitHost, canonicalSlug, runner, gitBin, gitEnv });

    const nowMs = Date.now();
    const { activeOccupancySet, cachedItemsByNumber } = readDbProtectionState(dbPath, scopeKey, nowMs);
    const ghSnapshot = await fetchGithubPruneSnapshot(canonicalSlug, auth.ghOpts);
    const allEntries = await listWorktreeEntries(primaryRealPath, runner, gitBin, gitEnv);
    const items = await buildWorktreeItems({ allEntries, filterIssue, primaryRealPath, primaryGitCommonDir, runner, gitBin, gitEnv });
    const issueStateCache = new Map();
    const commentsLeaseCache = new Map();
    const commitExistsCache = new Map();
    const ancestorCache = new Map();
    const cwdReal = realIfExists(cwd);
    const commitExists = async (sha) => {
      if (!SHA_40_RE.test(String(sha || ''))) return false;
      if (commitExistsCache.has(sha)) return commitExistsCache.get(sha);
      const ok = await execGitOk(runner, gitBin, primaryRealPath, ['cat-file', '-e', `${sha}^{commit}`], gitEnv);
      commitExistsCache.set(sha, ok);
      return ok;
    };
    const isAncestor = async (ancSha, descRef) => {
      const key = `${ancSha}->${descRef}`;
      if (ancestorCache.has(key)) return ancestorCache.get(key);
      const ok = await execGitOk(runner, gitBin, primaryRealPath, ['merge-base', '--is-ancestor', ancSha, descRef], gitEnv);
      ancestorCache.set(key, ok);
      return ok;
    };
    const checkIssueClosed = async (issueNum, { bypassCache = false } = {}) => {
      if (!bypassCache && issueStateCache.has(issueNum)) return issueStateCache.get(issueNum);
      let verdict;
      try {
        const res = await ghApiJson(`/repos/${canonicalSlug}/issues/${issueNum}`, auth.ghOpts);
        if (res.status >= 400 || !res.data || typeof res.data !== 'object' || res.data.pull_request) {
          verdict = { ok: false, reason: 'skip-verify-failed', detail: 'issue_invalid_or_pr' };
        } else if (String(res.data.state || '').toLowerCase() === 'open') {
          verdict = { ok: false, reason: 'skip-issue-open', detail: 'live_issue_open' };
        } else if (String(res.data.state || '').toLowerCase() !== 'closed') {
          verdict = { ok: false, reason: 'skip-verify-failed', detail: `unexpected_state_${res.data.state}` };
        } else {
          verdict = { ok: true, reason: '', detail: 'closed' };
        }
      } catch (err) {
        verdict = { ok: false, reason: 'skip-verify-failed', detail: redactGithubSecrets(err?.message || 'issue_fetch_failed', { knownSecrets }) };
      }
      issueStateCache.set(issueNum, verdict);
      return verdict;
    };
    const checkLiveCommentsLease = async (issueNum, { bypassCache = false } = {}) => {
      if (!bypassCache && commentsLeaseCache.has(issueNum)) return commentsLeaseCache.get(issueNum);
      let verdict;
      try {
        const commentsRes = await fetchPaginatedApi(
          (p) => `/repos/${canonicalSlug}/issues/${issueNum}/comments?per_page=100&page=${p}`,
          20, `Failed to fetch comments for #${issueNum}`, auth.ghOpts
        );
        verdict = commentsRes.truncated
          ? { ok: false, reason: 'skip-verify-failed', detail: 'comments_truncated' }
          : (hasActiveOrInvalidCommentLeases(commentsRes.items, Date.now())
            ? { ok: false, reason: 'skip-active-lease', detail: 'live_comment_lease' }
            : { ok: true, reason: '', detail: 'clear' });
      } catch (err) {
        verdict = { ok: false, reason: 'skip-verify-failed', detail: redactGithubSecrets(err?.message || 'comments_fetch_failed', { knownSecrets }) };
      }
      commentsLeaseCache.set(issueNum, verdict);
      return verdict;
    };
    const step11Candidates = [];
    for (const item of items) {
      const guardHit = checkWorktreeStructuralGuards({ ...item, cwdReal });
      if (guardHit) { finalizeSkippedItem(item, guardHit.reason); continue; }
      if (activeOccupancySet.has(item.issueNumber)) { finalizeSkippedItem(item, 'skip-occupancy-active'); continue; }
      const cachedItem = cachedItemsByNumber.get(item.issueNumber);
      if (cachedItem && (cachedItem.parseError || hasActiveOrInvalidLease(cachedItem.activeLeases, nowMs))) {
        finalizeSkippedItem(item, 'skip-active-lease'); continue;
      }
      if (ghSnapshot.openIssueNumbers.has(item.issueNumber)) { finalizeSkippedItem(item, 'skip-issue-open'); continue; }
      const liveIssueVerdict = await checkIssueClosed(item.issueNumber);
      if (!liveIssueVerdict.ok && liveIssueVerdict.reason === 'skip-issue-open') {
        finalizeSkippedItem(item, 'skip-issue-open', liveIssueVerdict.detail); continue;
      }
      const openPrBlock = doesOpenPrBlockIssue(ghSnapshot.openPrs, item.branch, item.issueNumber, canonicalSlug);
      if (openPrBlock.blocked) { finalizeSkippedItem(item, 'skip-open-pr', openPrBlock.via); continue; }
      if (!item.prunable && fs.existsSync(item.rawPath)) {
        let rawStatus = '';
        try {
          rawStatus = await execGit(runner, gitBin, item.wtPath, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], gitEnv, { trim: false });
        } catch (err) {
          finalizeSkippedItem(item, 'skip-verify-failed', `git_status_failed:${err?.message || 'err'}`); continue;
        }
        const dirtyEval = evaluateWorktreeDirtiness(rawStatus, item.wtPath, primaryRealPath);
        if (dirtyEval.dirty) { finalizeSkippedItem(item, 'skip-dirty', dirtyEval.detail); continue; }
        item.disposableNodeModulesSymlink = dirtyEval.disposableNodeModulesSymlink;
        item.nmSymlinkOrigTarget = dirtyEval.origTarget || '';
      }
      if (!liveIssueVerdict.ok) { finalizeSkippedItem(item, liveIssueVerdict.reason, liveIssueVerdict.detail); continue; }
      step11Candidates.push(item);
    }

    const hasOriginMain = await execGitOk(
      runner, gitBin, primaryRealPath, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}'], gitEnv
    );
    await evaluateThreeTierMergeProofs({
      candidates: step11Candidates, hasOriginMain, mergedMainPrs: ghSnapshot.mergedMainPrs,
      closedPrsTruncated: ghSnapshot.closedPrsTruncated, canonicalSlug, commitExists, isAncestor,
    });

    const eligibleItems = [];
    for (const item of step11Candidates) {
      if (!item.mergeProofTier) continue;
      if (dryRun) {
        const commentVerdict = await checkLiveCommentsLease(item.issueNumber);
        if (!commentVerdict.ok) {
          finalizeSkippedItem(item, commentVerdict.reason, commentVerdict.detail);
          continue;
        }
      }
      item.eligible = true;
      item.reason = dryRun ? 'prune-ready' : 'eligible';
      item.action = dryRun ? 'planned' : 'pending';
      eligibleItems.push(item);
    }

    const applyCtx = {
      dbPath, scopeKey, primaryRealPath, primaryGitDir, primaryGitCommonDir, cwdReal,
      checkIssueClosed, checkLiveCommentsLease, runner, gitBin, gitEnv, knownSecrets,
    };
    const removed = [];
    const failed = [];
    const deletedBranches = [];
    const removedParentDirs = [];
    const prunableEligibleItems = [];
    const hasInitialProtectedPrunable = items.some((it) => it.prunable && it.reason.startsWith('skip-'));
    const plannedBranchDeletes = computePlannedBranchDeletes({
      eligibleItems, allEntries, deleteBranches, filterIssue, hasProtectedPrunable: hasInitialProtectedPrunable,
    });

    let fatalAbort = false;
    if (!dryRun) {
      for (const item of eligibleItems) {
        if (fatalAbort) {
          finalizeSkippedItem(item, 'skip-verify-failed', 'aborted_after_fatal_error');
          continue;
        }
        const applyRes = await executeApplyForItem({
          item, ctx: applyCtx, deleteBranches, removed, failed, deletedBranches, removedParentDirs, prunableEligibleItems,
        });
        if (applyRes?.fatalAbort) fatalAbort = true;
      }
    }

    const hasProtectedPrunable = items.some((it) => it.prunable && it.reason.startsWith('skip-'));
    let stalePruned = false;
    let stalePruneSkippedReason = null;
    if (fatalAbort) {
      stalePruneSkippedReason = 'aborted_after_fatal_error';
    } else if (filterIssue !== null) {
      stalePruneSkippedReason = 'filtered_by_issue';
    } else if (hasProtectedPrunable) {
      stalePruneSkippedReason = 'prunable_protected';
    } else if (dryRun) {
      await execGit(runner, gitBin, primaryRealPath, ['worktree', 'prune', '--dry-run', '--verbose'], gitEnv);
      stalePruneSkippedReason = 'dry_run';
    } else if (!(await verifyPrunableBeforeGlobalPrune(prunableEligibleItems, applyCtx))) {
      stalePruneSkippedReason = 'prunable_protected';
    } else {
      await execGit(runner, gitBin, primaryRealPath, ['worktree', 'prune', '--verbose'], gitEnv);
      stalePruned = true;
    }

    if (!dryRun && prunableEligibleItems.length > 0) {
      if (!stalePruned) {
        for (const item of prunableEligibleItems) {
          if (!item.reason.startsWith('skip-')) {
            finalizeSkippedItem(item, 'skip-verify-failed', stalePruneSkippedReason || 'stale_prune_skipped');
          }
        }
      } else {
        const afterPruneEntries = await listWorktreeEntries(primaryRealPath, runner, gitBin, gitEnv);
        const remainingPaths = new Set(afterPruneEntries.map((e) => realIfExists(e.path)));
        for (const item of prunableEligibleItems) {
          if (fatalAbort) {
            finalizeSkippedItem(item, 'skip-verify-failed', 'aborted_after_fatal_error');
            continue;
          }
          if (remainingPaths.has(item.wtPath)) {
            item.eligible = false; item.reason = 'failed'; item.reasonDetail = 'prunable_still_registered'; item.action = 'failed';
            failed.push(makePruneFailedEntry(item, 'prunable worktree still present after git worktree prune'));
            continue;
          }
          recordRemovedWorktree({ item, unlinkedNodeModulesSymlink: false, primaryRealPath, removed, removedParentDirs });
          if (deleteBranches) {
            const delRes = await trySafeDeleteBranch({ item, ctx: applyCtx, deletedBranches, failed });
            if (delRes?.fatalAbort) fatalAbort = true;
          }
        }
      }
    }

    return buildWorktreePruneResult({
      dryRun, canonicalSlug, scopeKey, primaryRealPath, filterIssue, items, eligibleItems,
      removed, failed, stalePruned, stalePruneSkippedReason, deletedBranches, plannedBranchDeletes, removedParentDirs,
    });
  } finally {
    closeReadOnlyDb();
  }
}
