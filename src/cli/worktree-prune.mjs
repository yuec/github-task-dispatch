import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadConfig, normalizeGithubAccountId } from '../shared/config.mjs';
import { listActiveOccupancy } from '../shared/db/layer2-subscriptions.mjs';
import {
  buildIsolatedGitEnv,
  extractGithubEnvCredentials,
  redactGithubSecrets,
  resolveGithubAccountEnv,
  resolveScopedGithubAccountStrict,
} from '../shared/github-accounts.mjs';
import { runGh } from '../shared/github-sync.mjs';
import { parseGhApiHttpOutput } from '../shared/github-sync-helpers.mjs';
import { resolveConfiguredRepoScope, resolveLocalPathForRepo } from '../shared/operations/repos.mjs';
import { getConfigPath, getGhResolution, getGitResolution } from '../shared/paths.mjs';
import { parseGitRemoteUrl } from '../shared/scope-key.mjs';
import {
  SHA_40_RE,
  buildWorktreePruneResult,
  checkWorktreeStructuralGuards,
  computePlannedBranchDeletes,
  doesOpenPrBlockIssue,
  evaluateThreeTierMergeProofs,
  evaluateWorktreeDirtiness,
  finalizeSkippedItem,
  hasActiveOrInvalidCommentLeases,
  hasActiveOrInvalidLease,
  isWorktreeLocked,
  isWorktreePathSymlink,
  loadCachedRepoItems,
  lookupPrunableGitDir,
  openReadOnlyDispatchDb,
  parseWorktreeBranchIssue,
  parseWorktreeListPorcelainZ,
  parseWorktreePruneArgs,
  realIfExists,
  resolveDbFilePath,
  tryRemoveEmptyWorktreeParentDir,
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
    (p) => `/repos/${canonicalSlug}/pulls?state=open&per_page=100&page=${p}`,
    30,
    `Failed to list open PRs for ${canonicalSlug}`,
    ghOpts
  );
  if (openPrsRes.truncated) {
    throw new Error(`Open PR list truncated for ${canonicalSlug}; aborting worktree prune fail-closed`);
  }

  const openIssuesRes = await fetchPaginatedApi(
    (p) => `/repos/${canonicalSlug}/issues?state=open&per_page=100&page=${p}`,
    30,
    `Failed to list open issues for ${canonicalSlug}`,
    ghOpts
  );
  if (openIssuesRes.truncated) {
    throw new Error(`Open issue list truncated for ${canonicalSlug}; aborting worktree prune fail-closed`);
  }

  const openIssueNumbers = new Set(
    openIssuesRes.items
      .filter((it) => it && !it.pull_request)
      .map((it) => Number(it.number))
      .filter((n) => Number.isSafeInteger(n) && n > 0)
  );

  const closedPrsRes = await fetchPaginatedApi(
    (p) => `/repos/${canonicalSlug}/pulls?state=closed&per_page=100&page=${p}`,
    30,
    `Failed to list closed PRs for ${canonicalSlug}`,
    ghOpts
  );

  return {
    openPrs: openPrsRes.items,
    openIssueNumbers,
    closedPrsTruncated: closedPrsRes.truncated,
    mergedMainPrs: closedPrsRes.items.filter(
      (pr) => pr && pr.merged_at != null && String(pr.base?.ref || '').trim() === 'main'
    ),
  };
}

async function execGit(runner, gitBin, cwd, args, gitEnv, { trim = true } = {}) {
  const res = await runner(gitBin, args, {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  const out = String(res?.stdout || '');
  return trim ? out.trim() : out;
}

async function execGitOk(runner, gitBin, cwd, args, gitEnv) {
  try {
    await execGit(runner, gitBin, cwd, args, gitEnv);
    return true;
  } catch (err) {
    if (err?.code === 1 || err?.code === 128) return false;
    throw err;
  }
}

function buildIsolatedPruneGitEnv({ creds, env, ghBin }) {
  if (creds) {
    return { ...buildIsolatedGitEnv({ token: creds.token, host: creds.host, ghBin, baseEnv: env }), GIT_OPTIONAL_LOCKS: '0' };
  }
  return { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0' };
}

async function verifyPrimaryOrigin({ primaryRealPath, expectedGitHost, canonicalSlug, runner, gitBin, gitEnv }) {
  let originUrl = '';
  try {
    originUrl = await execGit(runner, gitBin, primaryRealPath, ['config', '--get', 'remote.origin.url'], gitEnv);
  } catch (err) {
    originUrl = err?.stdout ? String(err.stdout).trim() : '';
  }
  if (!originUrl) {
    try {
      originUrl = await execGit(runner, gitBin, primaryRealPath, ['remote', 'get-url', 'origin'], gitEnv);
    } catch (err) {
      throw new Error(`Failed to read git origin remote URL in ${primaryRealPath}: ${err?.message || err}`);
    }
  }
  const parsed = parseGitRemoteUrl(originUrl);
  if (!parsed) {
    throw new Error(`Invalid git origin remote URL "${originUrl}" in ${primaryRealPath}`);
  }
  if (
    parsed.gitHost.toLowerCase() !== expectedGitHost.toLowerCase() ||
    parsed.repo.toLowerCase() !== canonicalSlug.toLowerCase()
  ) {
    throw new Error(
      `Git origin mismatch: expected ${expectedGitHost}/${canonicalSlug}, got ${parsed.gitHost}/${parsed.repo}`
    );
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
  allEntries,
  filterIssue,
  primaryRealPath,
  primaryGitCommonDir,
  runner,
  gitBin,
  gitEnv,
}) {
  const items = [];
  for (let idx = 0; idx < allEntries.length; idx += 1) {
    const entry = allEntries[idx];
    const isSymlink = isWorktreePathSymlink(entry.path);
    const wtReal = realIfExists(entry.path);
    const isPrimaryMain = !isSymlink && (wtReal === primaryRealPath || idx === 0);
    const parsedBranch = entry.detached ? null : parseWorktreeBranchIssue(entry.branch);

    if (filterIssue !== null && (!parsedBranch || parsedBranch.issueNumber !== filterIssue)) {
      continue;
    }

    const { gitDirReal, gitCommonDirReal } = await resolveEntryGitDirs(
      entry,
      primaryGitCommonDir,
      runner,
      gitBin,
      gitEnv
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

async function trySafeDeleteBranch({ item, primaryRealPath, runner, gitBin, gitEnv, knownSecrets, deletedBranches }) {
  if (!item.branch || item.branch === 'main' || !SHA_40_RE.test(item.headOid)) return;
  let allEntries = [];
  let primaryHead = '';
  try {
    allEntries = await listWorktreeEntries(primaryRealPath, runner, gitBin, gitEnv);
    try {
      primaryHead = await execGit(runner, gitBin, primaryRealPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], gitEnv);
    } catch (headErr) {
      if (headErr?.code !== 1 && headErr?.code !== 128) throw headErr;
    }
  } catch (err) {
    item.branchDeleteSkipped = redactGithubSecrets(err?.message || 'worktree_list_failed', { knownSecrets });
    return;
  }
  if (primaryHead === item.branch || allEntries.some((e) => !e.detached && e.branch === item.branch)) {
    item.branchDeleteSkipped = 'checked_out_in_worktree';
    return;
  }
  const branchRef = `refs/heads/${item.branch}`;
  try {
    await execGit(runner, gitBin, primaryRealPath, ['update-ref', '-d', branchRef, item.headOid], gitEnv);
    item.branchDeleted = true;
    deletedBranches.push({ branch: item.branch, ref: branchRef, headOid: item.headOid });
  } catch (err) {
    item.branchDeleteSkipped = redactGithubSecrets(err?.message || 'cas_delete_rejected', { knownSecrets });
  }
}

async function verifyItemBeforeApply({
  item, dbPath, scopeKey, primaryRealPath, primaryGitCommonDir, cwdReal,
  checkIssueClosed, checkLiveCommentsLease, runner, gitBin, gitEnv,
}) {
  const liveIssue = await checkIssueClosed(item.issueNumber, { bypassCache: true });
  if (!liveIssue.ok) {
    finalizeSkippedItem(item, liveIssue.reason, liveIssue.detail);
    return { ok: false };
  }
  const liveLease = await checkLiveCommentsLease(item.issueNumber, { bypassCache: true });
  if (!liveLease.ok) {
    finalizeSkippedItem(item, liveLease.reason, liveLease.detail);
    return { ok: false };
  }

  const freshDb = openReadOnlyDispatchDb(dbPath);
  try {
    const occNow = listActiveOccupancy(freshDb.conn, { scopeKey, number: item.issueNumber, nowMs: Date.now() });
    if (occNow.length > 0) {
      finalizeSkippedItem(item, 'skip-occupancy-active', 'toctou_occupancy');
      return { ok: false };
    }
    const cachedItem = loadCachedRepoItems(freshDb.conn, scopeKey).get(item.issueNumber);
    if (cachedItem && (cachedItem.parseError || hasActiveOrInvalidLease(cachedItem.activeLeases, Date.now()))) {
      finalizeSkippedItem(item, 'skip-active-lease', 'toctou_cached_lease');
      return { ok: false };
    }
  } finally {
    freshDb.close();
  }

  if (isWorktreePathSymlink(item.rawPath)) {
    finalizeSkippedItem(item, 'skip-primary', 'toctou_symlink');
    return { ok: false };
  }

  let freshEntries;
  try {
    freshEntries = await listWorktreeEntries(primaryRealPath, runner, gitBin, gitEnv);
  } catch (err) {
    finalizeSkippedItem(item, 'skip-verify-failed', `toctou_worktree_list_failed:${err?.message || 'err'}`);
    return { ok: false };
  }
  const entryIdx = freshEntries.findIndex((e) => realIfExists(e.path) === item.wtPath || e.path === item.rawPath);
  if (entryIdx < 0) {
    finalizeSkippedItem(item, 'skip-verify-failed', 'toctou_worktree_missing');
    return { ok: false };
  }
  const entry = freshEntries[entryIdx];
  const { gitDirReal, gitCommonDirReal } = await resolveEntryGitDirs(entry, primaryGitCommonDir, runner, gitBin, gitEnv);
  const effectiveGitDir = gitDirReal || item.gitDirReal;
  const guardHit = checkWorktreeStructuralGuards({
    isPrimaryMain: entryIdx === 0 || realIfExists(entry.path) === primaryRealPath,
    wtPath: realIfExists(entry.path),
    rawPath: item.rawPath,
    primaryRealPath,
    gitDirReal: effectiveGitDir,
    gitCommonDirReal,
    branch: entry.branch,
    isSymlink: false,
    cwdReal,
    locked: isWorktreeLocked(entry, effectiveGitDir),
    detached: entry.detached,
  });
  if (guardHit) {
    finalizeSkippedItem(item, guardHit.reason, `toctou_${guardHit.reason.replace('skip-', '')}`);
    return { ok: false };
  }
  if (item.gitDirReal && gitDirReal && gitDirReal !== item.gitDirReal) {
    finalizeSkippedItem(item, 'skip-verify-failed', 'toctou_gitdir_changed');
    return { ok: false };
  }
  if (entry.branch !== item.branch) {
    finalizeSkippedItem(item, 'skip-unmerged', 'toctou_branch_changed');
    return { ok: false };
  }
  if (entry.headOid !== item.headOid) {
    finalizeSkippedItem(item, 'skip-unmerged', 'toctou_head_changed');
    return { ok: false };
  }

  if (item.prunable) {
    if (!entry.prunable || fs.existsSync(item.rawPath)) {
      finalizeSkippedItem(item, 'skip-verify-failed', 'toctou_prunable_changed');
      return { ok: false };
    }
    return { ok: true, deferredPrunable: true };
  }

  if (entry.prunable || !fs.existsSync(item.rawPath)) {
    finalizeSkippedItem(item, 'skip-verify-failed', 'missing_worktree_dir');
    return { ok: false };
  }
  if (realIfExists(item.rawPath) !== item.wtPath) {
    finalizeSkippedItem(item, 'skip-verify-failed', 'toctou_path_changed');
    return { ok: false };
  }
  try {
    const headNow = await execGit(runner, gitBin, item.wtPath, ['rev-parse', 'HEAD'], gitEnv);
    if (headNow !== item.headOid) {
      finalizeSkippedItem(item, 'skip-unmerged', 'toctou_head_changed');
      return { ok: false };
    }
  } catch (err) {
    finalizeSkippedItem(item, 'skip-verify-failed', `toctou_rev_parse_failed:${err?.message || 'err'}`);
    return { ok: false };
  }

  let toctouStatus = '';
  try {
    toctouStatus = await execGit(
      runner, gitBin, item.wtPath, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], gitEnv, { trim: false }
    );
  } catch (err) {
    finalizeSkippedItem(item, 'skip-verify-failed', `toctou_status_failed:${err?.message || 'err'}`);
    return { ok: false };
  }
  const toctouDirty = evaluateWorktreeDirtiness(toctouStatus, item.wtPath, primaryRealPath);
  if (toctouDirty.dirty) {
    finalizeSkippedItem(item, 'skip-dirty', `toctou_${toctouDirty.detail}`);
    return { ok: false };
  }
  return { ok: true, deferredPrunable: false, toctouDirty };
}

function recordRemovedWorktree({
  item, unlinkedNodeModulesSymlink, primaryRealPath, removed, removedParentDirs,
}) {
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
  item, dbPath, scopeKey, primaryRealPath, primaryGitCommonDir, cwdReal, deleteBranches,
  checkIssueClosed, checkLiveCommentsLease, runner, gitBin, gitEnv, knownSecrets,
  removed, failed, deletedBranches, removedParentDirs, prunableEligibleItems,
}) {
  const precheck = await verifyItemBeforeApply({
    item, dbPath, scopeKey, primaryRealPath, primaryGitCommonDir, cwdReal,
    checkIssueClosed, checkLiveCommentsLease, runner, gitBin, gitEnv,
  });
  if (!precheck.ok) return;
  if (precheck.deferredPrunable) {
    prunableEligibleItems.push(item);
    return;
  }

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
    await execGit(runner, gitBin, primaryRealPath, ['worktree', 'remove', item.wtPath], gitEnv);
  } catch (err) {
    let symlinkRestored = false;
    if (unlinkedNodeModulesSymlink) {
      try {
        fs.symlinkSync(origTarget, nmPath);
        symlinkRestored = true;
      } catch (restoreErr) {
        symlinkRestored = Boolean(restoreErr && false);
      }
    }
    const safeErr = redactGithubSecrets(err?.message || String(err), { knownSecrets });
    item.eligible = false;
    item.reason = 'failed';
    item.reasonDetail = safeErr;
    item.action = 'failed';
    failed.push({
      path: item.wtPath, wtPath: item.wtPath, branch: item.branch, issueNumber: item.issueNumber,
      error: safeErr, unlinkedNodeModulesSymlink, symlinkRestored,
    });
    return;
  }

  recordRemovedWorktree({ item, unlinkedNodeModulesSymlink, primaryRealPath, removed, removedParentDirs });

  if (deleteBranches) {
    await trySafeDeleteBranch({ item, primaryRealPath, runner, gitBin, gitEnv, knownSecrets, deletedBranches });
  }
}

/**
 * Execute `dispatch worktree prune` safely without triggering DB migrations or `git fetch`.
 */
export async function runWorktreePruneCommand({
  flags = {},
  extraPos = [],
  cwd = process.cwd(),
  env = process.env,
  execFn = null,
  configPath = '',
  secretsPath = '',
} = {}) {
  const {
    dryRun,
    deleteBranches,
    rawRepo,
    rawScopeKey,
    explicitSubId,
    explicitAccountId,
    explicitLocalPath,
    filterIssue,
  } = parseWorktreePruneArgs({ flags, extraPos });

  const runner = typeof execFn === 'function' ? execFn : execFileAsync;
  const ghBin = getGhResolution({ env }).bin;
  const gitBin = getGitResolution({ env }).bin;
  const cfg = loadConfig(configPath || getConfigPath());

  let explicitSub = null;
  if (explicitSubId.trim()) {
    explicitSub = (cfg?.subscriptions || []).find((s) => s && s.id === explicitSubId.trim()) || null;
    if (!explicitSub) throw new Error(`Subscription not found: ${explicitSubId}`);
  }

  const resolvedScope = resolveConfiguredRepoScope(cfg, {
    repo: rawRepo,
    scopeKey: rawScopeKey,
    accountId: explicitAccountId,
    subscriptionId: explicitSubId,
    allowUnconfigured: Boolean(explicitLocalPath.trim()),
  });
  const canonicalSlug = resolvedScope.repo;
  const scopeKey = resolvedScope.scopeKey;
  const expectedGitHost = resolvedScope.scope?.gitHost || 'github.com';

  const dbPath = resolveDbFilePath({ env, configPath });
  const { conn, roDb, close: closeReadOnlyDb } = openReadOnlyDispatchDb(dbPath);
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

    const auth = await resolveScopedGithubAuth(cfg, {
      slug: canonicalSlug, resolvedScope, explicitSub, explicitAccountId, secretsPath, runner,
    });
    knownSecrets = auth.knownSecrets;
    const gitEnv = buildIsolatedPruneGitEnv({ creds: auth.creds, env, ghBin });

    const topLevelRaw = await execGit(runner, gitBin, primaryRealPath, ['rev-parse', '--show-toplevel'], gitEnv);
    if (!topLevelRaw || realIfExists(path.resolve(primaryRealPath, topLevelRaw)) !== primaryRealPath) {
      throw new Error(`Local path ${primaryRealPath} is not the git repository root`);
    }
    const primaryGitCommonRaw = await execGit(runner, gitBin, primaryRealPath, ['rev-parse', '--git-common-dir'], gitEnv);
    const primaryGitCommonDir = realIfExists(path.resolve(primaryRealPath, primaryGitCommonRaw));

    await verifyPrimaryOrigin({ primaryRealPath, expectedGitHost, canonicalSlug, runner, gitBin, gitEnv });

    const nowMs = Date.now();
    const cachedItemsByNumber = loadCachedRepoItems(conn, scopeKey);
    const activeOccupancySet = new Set(
      listActiveOccupancy(conn, { scopeKey, nowMs })
        .map((row) => Number(row?.number))
        .filter((n) => Number.isSafeInteger(n) && n > 0)
    );

    const ghSnapshot = await fetchGithubPruneSnapshot(canonicalSlug, auth.ghOpts);
    const allEntries = await listWorktreeEntries(primaryRealPath, runner, gitBin, gitEnv);
    const items = await buildWorktreeItems({
      allEntries, filterIssue, primaryRealPath, primaryGitCommonDir, runner, gitBin, gitEnv,
    });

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
        verdict = {
          ok: false, reason: 'skip-verify-failed',
          detail: redactGithubSecrets(err?.message || 'issue_fetch_failed', { knownSecrets }),
        };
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
        if (commentsRes.truncated) {
          verdict = { ok: false, reason: 'skip-verify-failed', detail: 'comments_truncated' };
        } else {
          verdict = hasActiveOrInvalidCommentLeases(commentsRes.items, Date.now())
            ? { ok: false, reason: 'skip-active-lease', detail: 'live_comment_lease' }
            : { ok: true, reason: '', detail: 'clear' };
        }
      } catch (err) {
        verdict = {
          ok: false, reason: 'skip-verify-failed',
          detail: redactGithubSecrets(err?.message || 'comments_fetch_failed', { knownSecrets }),
        };
      }
      commentsLeaseCache.set(issueNum, verdict);
      return verdict;
    };

    const step11Candidates = [];
    for (const item of items) {
      const guardHit = checkWorktreeStructuralGuards({ ...item, cwdReal });
      if (guardHit) {
        finalizeSkippedItem(item, guardHit.reason);
        continue;
      }
      if (activeOccupancySet.has(item.issueNumber)) {
        finalizeSkippedItem(item, 'skip-occupancy-active');
        continue;
      }
      const cachedItem = cachedItemsByNumber.get(item.issueNumber);
      if (cachedItem && (cachedItem.parseError || hasActiveOrInvalidLease(cachedItem.activeLeases, nowMs))) {
        finalizeSkippedItem(item, 'skip-active-lease');
        continue;
      }
      if (ghSnapshot.openIssueNumbers.has(item.issueNumber)) {
        finalizeSkippedItem(item, 'skip-issue-open');
        continue;
      }
      const liveIssueVerdict = await checkIssueClosed(item.issueNumber);
      if (!liveIssueVerdict.ok && liveIssueVerdict.reason === 'skip-issue-open') {
        finalizeSkippedItem(item, 'skip-issue-open', liveIssueVerdict.detail);
        continue;
      }
      const openPrBlock = doesOpenPrBlockIssue(ghSnapshot.openPrs, item.branch, item.issueNumber, canonicalSlug);
      if (openPrBlock.blocked) {
        finalizeSkippedItem(item, 'skip-open-pr', openPrBlock.via);
        continue;
      }
      if (!item.prunable && fs.existsSync(item.rawPath)) {
        let rawStatus = '';
        try {
          rawStatus = await execGit(
            runner, gitBin, item.wtPath, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], gitEnv, { trim: false }
          );
        } catch (err) {
          finalizeSkippedItem(item, 'skip-verify-failed', `git_status_failed:${err?.message || 'err'}`);
          continue;
        }
        const dirtyEval = evaluateWorktreeDirtiness(rawStatus, item.wtPath, primaryRealPath);
        if (dirtyEval.dirty) {
          finalizeSkippedItem(item, 'skip-dirty', dirtyEval.detail);
          continue;
        }
        item.disposableNodeModulesSymlink = dirtyEval.disposableNodeModulesSymlink;
        item.nmSymlinkOrigTarget = dirtyEval.origTarget || '';
      }
      if (!liveIssueVerdict.ok) {
        finalizeSkippedItem(item, liveIssueVerdict.reason, liveIssueVerdict.detail);
        continue;
      }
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

    const removed = [];
    const failed = [];
    const deletedBranches = [];
    const removedParentDirs = [];
    const prunableEligibleItems = [];
    const plannedBranchDeletes = computePlannedBranchDeletes({ eligibleItems, allEntries, deleteBranches, filterIssue });

    if (!dryRun) {
      for (const item of eligibleItems) {
        await executeApplyForItem({
          item, dbPath, scopeKey, primaryRealPath, primaryGitCommonDir, cwdReal, deleteBranches,
          checkIssueClosed, checkLiveCommentsLease, runner, gitBin, gitEnv, knownSecrets,
          removed, failed, deletedBranches, removedParentDirs, prunableEligibleItems,
        });
      }
    }

    const hasProtectedPrunable = items.some((it) => it.prunable && it.reason.startsWith('skip-'));
    let stalePruned = false;
    let stalePruneSkippedReason = null;
    if (filterIssue !== null) {
      stalePruneSkippedReason = 'filtered_by_issue';
    } else if (hasProtectedPrunable) {
      stalePruneSkippedReason = 'prunable_protected';
    } else if (dryRun) {
      await execGit(runner, gitBin, primaryRealPath, ['worktree', 'prune', '--dry-run', '--verbose'], gitEnv);
      stalePruneSkippedReason = 'dry_run';
    } else {
      await execGit(runner, gitBin, primaryRealPath, ['worktree', 'prune', '--verbose'], gitEnv);
      stalePruned = true;
    }

    if (!dryRun && prunableEligibleItems.length > 0) {
      if (!stalePruned) {
        for (const item of prunableEligibleItems) {
          finalizeSkippedItem(item, 'skip-verify-failed', stalePruneSkippedReason || 'stale_prune_skipped');
        }
      } else {
        const afterPruneEntries = await listWorktreeEntries(primaryRealPath, runner, gitBin, gitEnv);
        const remainingPaths = new Set(afterPruneEntries.map((e) => realIfExists(e.path)));
        for (const item of prunableEligibleItems) {
          if (remainingPaths.has(item.wtPath)) {
            item.eligible = false;
            item.reason = 'failed';
            item.reasonDetail = 'prunable_still_registered';
            item.action = 'failed';
            failed.push({
              path: item.wtPath, wtPath: item.wtPath, branch: item.branch, issueNumber: item.issueNumber,
              error: 'prunable worktree still present after git worktree prune',
              unlinkedNodeModulesSymlink: false, symlinkRestored: false,
            });
            continue;
          }
          recordRemovedWorktree({ item, unlinkedNodeModulesSymlink: false, primaryRealPath, removed, removedParentDirs });
          if (deleteBranches) {
            await trySafeDeleteBranch({ item, primaryRealPath, runner, gitBin, gitEnv, knownSecrets, deletedBranches });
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
