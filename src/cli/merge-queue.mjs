import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveTaskThreadAnchor } from '../shared/channels/engine/anchoring.mjs';
import { buildSingleAccountBlockedMessage, resolveRepoApprovalPolicy } from '../shared/approval-mode.mjs';
import { normalizeGithubAccountId, normalizeRepoSlug } from '../shared/config.mjs';
import {
  extractGithubEnvCredentials,
  redactGithubSecrets,
  resolveGithubAccountEnv,
  resolveScopedGithubAccountStrict,
} from '../shared/github-accounts.mjs';
import { fetchIssueBlockedBy, runGh } from '../shared/github-sync.mjs';
import { parseGhApiHttpOutput } from '../shared/github-sync-helpers.mjs';
import {
  BLOCKING_ISSUE_LABELS,
  collectExpectedJudgeLogins,
  evaluateCiChecks,
  evaluateHighRiskFiles,
  evaluateIssueBlockers,
  evaluateJudgeVerdict,
  evaluateLocalMainSyncGuard,
  evaluateParentClose,
  evaluatePrReadiness,
  evaluateSpecRevParity,
  evaluateStrictApprovalForMerge,
  extractParentChildNumbers,
  findUniqueOpenPrForIssue,
  stripMarkdownForMarkers,
} from '../shared/merge-queue-gates.mjs';
import { opChannelSend } from '../shared/operations/channels.mjs';
import { resolveConfiguredRepoScope, resolveLocalPathForRepo } from '../shared/operations/repos.mjs';
import { getGhResolution, getGitResolution } from '../shared/paths.mjs';
import { parseGitRemoteUrl } from '../shared/scope-key.mjs';
import { getStrFlag } from './commands.mjs';
import {
  buildMergeQueueGitEnv, buildSlackReceiptText, MERGE_QUEUE_WORKTREE_FLAGS, openMergeQueueRuntime,
  parseMergeQueueWorktreeFlags, planMergeQueueWorktreePrune, runPostMergeWorktreePrune,
} from './merge-queue-worktree.mjs';

const execFileAsync = promisify(execFile);
const SHA_40_RE = /^[0-9a-f]{40}$/;
const EXPECTED_MCP_TOOL_COUNT = 5;
const MAX_MCP_TOOL_NAME_LEN = 30;
const ALLOWED_FLAGS = new Set([
  'repo', 'number', 'dry-run', 'sync', 'notify', 'account', 'gh-account', 'sub', 'subscription', 'local-path', 'parent', 'scope-key', 'help',
  ...MERGE_QUEUE_WORKTREE_FLAGS,
]);

function failResult(code, error, extra = {}, knownSecrets = []) {
  const msg = error instanceof Error ? error.message : String(error || 'Unknown error');
  return { ok: false, exitCode: 1, data: { ok: false, code, error: redactGithubSecrets(msg, { knownSecrets }), ...extra }, text: '' };
}

function parsePositiveInt(raw, flagName) {
  const clean = String(raw ?? '').trim();
  if (!/^\d+$/.test(clean)) throw new Error(`Invalid integer for --${flagName}: ${raw}`);
  const n = Number(clean);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`Invalid positive integer for --${flagName}: ${raw}`);
  return n;
}

function extractLabelNames(rawLabels) {
  if (!Array.isArray(rawLabels)) return [];
  return rawLabels.map((l) => (typeof l === 'string' ? l : String(l?.name || ''))).map((s) => s.trim()).filter(Boolean);
}

function findControlSubscription(cfg, { slug, scopeKey = '', explicitSub = null } = {}) {
  if (explicitSub) return explicitSub;
  const slugLower = slug.toLowerCase();
  return (cfg?.subscriptions || []).find(
    (s) => s && s.enabled !== false && s.role === 'control' &&
      normalizeRepoSlug(s.repo || '').toLowerCase() === slugLower &&
      (!scopeKey || !s.scopeKey || s.scopeKey === scopeKey)
  ) || null;
}

async function resolveGithubAuth(cfg, { slug, resolvedScope, explicitSub, controlSub, explicitAccountId, secretsPath, runner }) {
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
      subscription: explicitSub || controlSub || null,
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

async function fetchAllOpenPrs(slug, ghOpts, maxPages = 30) {
  const res = await fetchPaginatedApi((p) => `/repos/${slug}/pulls?state=open&per_page=100&page=${p}`, maxPages, `Failed to list open PRs for ${slug}`, ghOpts);
  return {
    items: res.items.map((pr) => ({
      ...pr, state: String(pr?.state || '').toUpperCase() || 'OPEN',
      headRefName: pr?.head?.ref || pr?.headRefName || '', baseRefName: pr?.base?.ref || pr?.baseRefName || '', url: pr?.html_url || pr?.url || '',
    })),
    truncated: res.truncated,
  };
}

async function execGit(runner, gitBin, cwd, args, env, { trim = true } = {}) {
  const res = await runner(gitBin, args, { cwd, env, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  const out = String(res?.stdout || '');
  return trim ? out.trim() : out;
}

function countDirtyPorcelainEntries(rawPorcelainZ) {
  if (!rawPorcelainZ) return 0;
  const tokens = String(rawPorcelainZ).split('\0');
  let dirtyCount = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3).replaceAll('\\', '/');
    if (xy === '??' && filePath.startsWith('factory/')) continue;
    dirtyCount += 1;
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') i += 1;
  }
  return dirtyCount;
}

function listInProgressGitOps(gitDir) {
  const names = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply'];
  return names.filter((name) => fs.existsSync(path.join(gitDir, name)));
}

async function verifyLocalMainDir({ absLocalPath, slug, expectedGitHost = 'github.com', env, runner, gitBin }) {
  const trimmed = String(absLocalPath || '').trim();
  if (!trimmed || !fs.existsSync(trimmed) || !fs.statSync(trimmed).isDirectory()) {
    return { ok: false, code: 'LOCAL_PATH_NOT_FOUND', error: `Local checkout directory does not exist: ${trimmed}` };
  }
  const realLocalPath = fs.realpathSync(path.resolve(trimmed));

  const pkgPath = path.join(realLocalPath, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return { ok: false, code: 'NON_PLUGIN_REPO_FORBIDDEN', error: `Missing package.json in ${realLocalPath}` };
  }
  let pkg = null;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    return { ok: false, code: 'NON_PLUGIN_REPO_FORBIDDEN', error: `Invalid package.json in ${realLocalPath}: ${err?.message || err}` };
  }
  if (pkg?.name !== 'github-task-dispatch') {
    return {
      ok: false,
      code: 'NON_PLUGIN_REPO_FORBIDDEN',
      error: `Refusing local plugin sync: package.json name is "${String(pkg?.name || '')}", expected "github-task-dispatch"`,
    };
  }
  if (!fs.existsSync(path.join(realLocalPath, 'scripts', 'install-local.mjs'))) {
    return { ok: false, code: 'NON_PLUGIN_REPO_FORBIDDEN', error: `Missing scripts/install-local.mjs in ${realLocalPath}` };
  }

  let isGitRepo = false;
  try {
    isGitRepo = (await execGit(runner, gitBin, realLocalPath, ['rev-parse', '--is-inside-work-tree'], env)) === 'true';
  } catch {
    isGitRepo = false;
  }
  if (!isGitRepo) return evaluateLocalMainSyncGuard({ isGitRepo: false });

  const rawTopLevel = await execGit(runner, gitBin, realLocalPath, ['rev-parse', '--show-toplevel'], env);
  if (!rawTopLevel || fs.realpathSync(path.resolve(realLocalPath, rawTopLevel)) !== realLocalPath) {
    return { ok: false, code: 'LOCAL_PATH_NOT_REPO_ROOT', error: `Directory ${realLocalPath} is not the git repository root` };
  }

  const rawGitDir = await execGit(runner, gitBin, realLocalPath, ['rev-parse', '--git-dir'], env);
  const rawCommonDir = await execGit(runner, gitBin, realLocalPath, ['rev-parse', '--git-common-dir'], env);
  const gitDirResolved = path.resolve(realLocalPath, rawGitDir);
  const gitCommonResolved = path.resolve(realLocalPath, rawCommonDir);

  let branch = '';
  try {
    branch = await execGit(runner, gitBin, realLocalPath, ['symbolic-ref', '--short', 'HEAD'], env);
  } catch {
    branch = await execGit(runner, gitBin, realLocalPath, ['rev-parse', '--abbrev-ref', 'HEAD'], env);
  }

  const porcelain = await execGit(runner, gitBin, realLocalPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], env, { trim: false });
  const trackedDirtyLines = countDirtyPorcelainEntries(porcelain);
  const inProgressOps = listInProgressGitOps(gitDirResolved);

  let originParsed = null;
  try {
    // Use `git config --get remote.origin.url` before fallback so `url.*.insteadOf` rewrites don't mask the GitHub host/slug.
    const originUrl = await execGit(runner, gitBin, realLocalPath, ['config', '--get', 'remote.origin.url'], env);
    originParsed = parseGitRemoteUrl(originUrl);
  } catch {
    originParsed = null;
  }
  if (!originParsed) {
    try {
      const originUrl = await execGit(runner, gitBin, realLocalPath, ['remote', 'get-url', 'origin'], env);
      originParsed = parseGitRemoteUrl(originUrl);
    } catch {
      originParsed = null;
    }
  }

  const guard = evaluateLocalMainSyncGuard({
    isGitRepo,
    gitDirReal: gitDirResolved,
    gitCommonDirReal: gitCommonResolved,
    branch,
    trackedDirtyLines,
    inProgressOps,
    originGitHost: originParsed?.gitHost || '',
    expectedGitHost,
    originRepoSlug: originParsed?.repo || '',
    expectedRepo: slug,
  });
  if (!guard.ok) return guard;

  const headSha = await execGit(runner, gitBin, realLocalPath, ['rev-parse', 'HEAD'], env);
  return { ok: true, localPath: realLocalPath, headSha };
}

async function inspectLocalMainContext({ db, cfg, slug, expectedGitHost, scopeKey, explicitLocalPath, cwd, env, runner, gitBin, readOnly = false }) {
  const { localPath } = await resolveLocalPathForRepo(db, cfg, slug, {
    scopeKey,
    explicitLocalPath,
    hostPaths: [cwd],
    readOnly,
  });
  const trimmed = String(localPath || '').trim();
  if (!trimmed || !fs.existsSync(trimmed) || !fs.statSync(trimmed).isDirectory()) {
    return { ok: false, code: 'LOCAL_PATH_NOT_FOUND', error: `Could not resolve local checkout for ${slug}; pass --local-path <dir>` };
  }
  const checkEnv = readOnly ? { ...env, GIT_OPTIONAL_LOCKS: '0' } : env;
  return verifyLocalMainDir({ absLocalPath: path.resolve(trimmed), slug, expectedGitHost, env: checkEnv, runner, gitBin });
}

async function fetchParentEvaluation(slug, parentNumber, childIssueNumber, ghOpts) {
  const parentRes = await ghApiJson(`/repos/${slug}/issues/${parentNumber}`, ghOpts);
  if (parentRes.status >= 400 || !parentRes.data || typeof parentRes.data !== 'object') {
    return { ok: false, code: 'PARENT_FETCH_FAILED', error: `Failed to fetch parent issue #${parentNumber} (HTTP ${parentRes.status})` };
  }
  if (parentRes.data.pull_request) {
    return { ok: false, code: 'PARENT_NOT_ISSUE', error: `Parent #${parentNumber} is a Pull Request, expected Issue` };
  }
  const parentIssue = { ...parentRes.data };
  const parentLabels = extractLabelNames(parentIssue.labels);
  const blockingParentLabels = parentLabels.filter((l) => BLOCKING_ISSUE_LABELS.has(l));
  if (blockingParentLabels.length > 0) {
    return {
      ok: false,
      code: 'PARENT_BLOCKED_BY_LABEL',
      error: `Parent issue #${parentNumber} carries blocking label(s): ${blockingParentLabels.join(', ')}`,
    };
  }

  const subIssues = [];
  let subIssuesSupported = true;
  for (let page = 1; page <= 10; page += 1) {
    const subRes = await ghApiJson(`/repos/${slug}/issues/${parentNumber}/sub_issues?per_page=100&page=${page}`, ghOpts);
    if (subRes.status === 404 && page === 1 && !parentIssue.sub_issues_summary?.total) {
      subIssuesSupported = false;
      break;
    }
    if (subRes.status >= 400 || !Array.isArray(subRes.data)) {
      return { ok: false, code: 'SUB_ISSUES_FETCH_FAILED', error: `Failed to fetch sub_issues for #${parentNumber} (HTTP ${subRes.status})` };
    }
    subIssues.push(...subRes.data);
    if (subRes.data.length < 100) break;
    if (page === 10) parentIssue.sub_issues_truncated = true;
  }
  if (subIssuesSupported) parentIssue.sub_issues = subIssues;

  const extracted = extractParentChildNumbers(parentIssue, { repoSlug: slug });
  if (!extracted.ok) return extracted;
  const childNumbers = extracted.numbers;
  if (!childNumbers.includes(childIssueNumber)) {
    return {
      ok: false,
      code: 'PARENT_CHILD_MISMATCH',
      error: `Issue #${childIssueNumber} is not tracked as a child of parent #${parentNumber}`,
    };
  }

  const childStatuses = [];
  let childApiError = null;
  for (const childNum of childNumbers) {
    try {
      const childRes = await ghApiJson(`/repos/${slug}/issues/${childNum}`, ghOpts);
      if (childRes.status >= 400 || !childRes.data || typeof childRes.data !== 'object') {
        childApiError = new Error(`Child #${childNum} API returned HTTP ${childRes.status}`);
        break;
      }
      childStatuses.push(childRes.data);
    } catch (err) {
      childApiError = err;
      break;
    }
  }

  const evalRes = evaluateParentClose({ parentIssue, childStatuses, childApiError, repoSlug: slug });
  return evalRes.ok ? { ok: true, parentIssue, childNumbers: evalRes.childNumbers } : evalRes;
}

async function tryCloseParentTrackingIssue(slug, parentNumber, mergedSha, childIssueNumber, ghOpts, knownSecrets = []) {
  if (!parentNumber) return { parentClosed: false, parentCloseSkipped: true, parentCloseReason: 'no_parent_specified' };
  try {
    const evalRes = await fetchParentEvaluation(slug, parentNumber, childIssueNumber, ghOpts);
    if (!evalRes.ok) {
      return { parentClosed: false, parentCloseSkipped: true, parentCloseReason: evalRes.code, parentCloseError: evalRes.error };
    }
    await runGh([
      'issue', 'close', String(parentNumber), '--repo', slug, '--comment',
      `All tracked child slices (${evalRes.childNumbers.map((n) => `#${n}`).join(', ')}) are complete after #${childIssueNumber} merged (${mergedSha}).`,
    ], ghOpts);
    let parentLabelUpdateError = '';
    try {
      const existingLabels = extractLabelNames(evalRes.parentIssue.labels);
      const removeLabels = existingLabels.filter((l) => l.startsWith('rc:') || (l.startsWith('stage:') && l !== 'stage:done'));
      const editArgs = ['issue', 'edit', String(parentNumber), '--repo', slug, '--add-label', 'stage:done'];
      for (const label of removeLabels) editArgs.push('--remove-label', label);
      await runGh(editArgs, ghOpts);
    } catch (editErr) {
      parentLabelUpdateError = redactGithubSecrets(editErr?.message || String(editErr), { knownSecrets });
    }
    return {
      parentClosed: true,
      parentCloseSkipped: false,
      parentLabelUpdated: !parentLabelUpdateError,
      parentNumber,
      parentClosedChildren: evalRes.childNumbers,
      ...(parentLabelUpdateError ? { parentLabelUpdateError } : {}),
    };
  } catch (err) {
    return {
      parentClosed: false,
      parentCloseSkipped: true,
      parentCloseReason: 'PARENT_CLOSE_FAILED',
      parentCloseError: redactGithubSecrets(err?.message || String(err), { knownSecrets }),
    };
  }
}

function validateInstallReport(report) {
  if (!report || typeof report !== 'object' || report.ok !== true) {
    throw new Error(report?.error || 'install-local.mjs --host installed --json returned ok=false');
  }
  if (!Array.isArray(report.synced) || report.synced.length < 1) {
    throw new Error('install-local.mjs synced zero host bundles');
  }
  if (!Array.isArray(report.failed) || report.failed.length > 0) {
    throw new Error(`install-local.mjs reported failed host(s): ${JSON.stringify(report.failed)}`);
  }
  if (!Array.isArray(report.skipped)) throw new Error('install-local.mjs report missing skipped array');
  for (const item of report.skipped) {
    if (item?.reason !== 'install directory does not exist') {
      throw new Error(`Unexpected skipped host reason for ${item?.hostId || 'unknown'}: ${item?.reason || 'unknown'}`);
    }
  }
  for (const entry of report.synced) {
    const checks = Array.isArray(entry?.smokeResults) && entry.smokeResults.length > 0 ? entry.smokeResults : [entry];
    for (const s of checks) {
      if (!(Number(s?.appHtmlSize) > 0)) throw new Error(`Synced bundle ${s?.label || entry?.hostId} has invalid appHtmlSize`);
      if (Number(s?.toolCount) !== EXPECTED_MCP_TOOL_COUNT) {
        throw new Error(`Synced bundle ${s?.label || entry?.hostId} expected ${EXPECTED_MCP_TOOL_COUNT} MCP tools, got ${s?.toolCount}`);
      }
      if (!(Number(s?.maxToolNameLength) > 0 && Number(s?.maxToolNameLength) <= MAX_MCP_TOOL_NAME_LEN)) {
        throw new Error(`Synced bundle ${s?.label || entry?.hostId} invalid maxToolNameLength=${s?.maxToolNameLength}`);
      }
    }
  }
}

async function runLocalSyncAndInstall({ absLocalPath, slug, expectedGitHost, mergedSha, env, gitEnv, runner, gitBin }) {
  const preCheck = await verifyLocalMainDir({ absLocalPath, slug, expectedGitHost, env: gitEnv, runner, gitBin });
  if (!preCheck.ok) {
    throw Object.assign(new Error(preCheck.error), { code: preCheck.code });
  }
  await execGit(runner, gitBin, preCheck.localPath, ['pull', '--ff-only', 'origin', 'main'], gitEnv);

  const postCheck = await verifyLocalMainDir({ absLocalPath: preCheck.localPath, slug, expectedGitHost, env: gitEnv, runner, gitBin });
  if (!postCheck.ok) {
    throw Object.assign(new Error(postCheck.error), { code: postCheck.code });
  }
  try {
    await execGit(runner, gitBin, postCheck.localPath, ['merge-base', '--is-ancestor', mergedSha, 'HEAD'], gitEnv);
  } catch {
    throw Object.assign(
      new Error(`Local HEAD (${postCheck.headSha || 'unknown'}) does not contain mergedSha ${mergedSha} after git pull`),
      { code: 'HEAD_MISSING_MERGED_SHA' }
    );
  }

  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  await runner(npmBin, ['run', 'build'], { cwd: postCheck.localPath, env, encoding: 'utf8', maxBuffer: 25 * 1024 * 1024 });

  const installScript = path.join(postCheck.localPath, 'scripts', 'install-local.mjs');
  let installStdout = '';
  try {
    const res = await runner(process.execPath, [installScript, '--host', 'installed', '--json'], {
      cwd: postCheck.localPath, env, encoding: 'utf8', maxBuffer: 25 * 1024 * 1024,
    });
    installStdout = String(res?.stdout || '').trim();
  } catch (err) {
    const out = String(err?.stdout || '').trim();
    if (out) {
      try {
        const parsedErr = JSON.parse(out.split(/\r?\n/).pop() || out);
        throw new Error(parsedErr?.error || err?.message || String(err));
      } catch (parseFail) {
        if (parseFail?.message && parseFail.message !== err?.message) throw parseFail;
      }
    }
    throw err;
  }

  const lastLine = installStdout.split(/\r?\n/).filter(Boolean).pop() || '';
  if (!lastLine) throw new Error('install-local.mjs --host installed --json produced empty stdout');
  const report = JSON.parse(lastLine);
  validateInstallReport(report);
  return report;
}

function resolveNotificationTarget(db, { controlSub, scopeKey, slug, issueNumber, prObj }) {
  const ch = controlSub?.humanChannel;
  if (!controlSub || !ch?.enabled || !ch.provider || !ch.accountId || !ch.channelId) {
    return { canNotify: false, reason: 'no_bound_channel' };
  }
  const issueAnchor = resolveTaskThreadAnchor(db, {
    scopeKey, repo: slug, number: issueNumber, subscriptionId: controlSub.id, provider: ch.provider, channelId: ch.channelId,
  });
  if (issueAnchor?.thread_id && !issueAnchor.inherited) return { canNotify: true, sub: controlSub, anchor: issueAnchor };
  if (prObj?.number) {
    const prAnchor = resolveTaskThreadAnchor(db, {
      item: { ...prObj, kind: 'pr', body: stripMarkdownForMarkers(prObj.body || ''), repo: slug, scopeKey },
      scopeKey, repo: slug, number: prObj.number, subscriptionId: controlSub.id, provider: ch.provider, channelId: ch.channelId,
    });
    if (prAnchor?.thread_id && (!prAnchor.inherited || Number(prAnchor.inheritedFromNumber) === Number(issueNumber))) {
      return { canNotify: true, sub: controlSub, anchor: prAnchor };
    }
  }
  return { canNotify: false, reason: 'no_anchored_thread' };
}

async function evaluateAllPreMergeGates({ cfg, slug, scopeKey = '', repoConfig = null, issueNumber, ghOpts, knownSecrets }) {
  let prNumber = null;
  let fullPr = null;
  let judgeGate = null;
  const gateFail = (code, err, extra = {}) => ({
    ok: false,
    res: failResult(code, err, { prNumber, headRefOid: String(fullPr?.headRefOid || ''), singleAccountMode: Boolean(judgeGate?.singleAccountMode), ...extra }, knownSecrets),
  });

  let issue;
  let blockedByResult;
  try {
    const issueRes = await ghApiJson(`/repos/${slug}/issues/${issueNumber}`, ghOpts);
    if (issueRes.status >= 400 || !issueRes.data || typeof issueRes.data !== 'object') {
      return gateFail('ISSUE_FETCH_FAILED', `Failed to fetch issue #${issueNumber} (HTTP ${issueRes.status})`);
    }
    issue = issueRes.data;
    blockedByResult = await fetchIssueBlockedBy(slug, issueNumber, ghOpts);
  } catch (err) {
    return gateFail(err?.code || 'ISSUE_FETCH_FAILED', err);
  }

  const issueGate = evaluateIssueBlockers({ issue, blockedByResult });
  if (!issueGate.ok) return gateFail(issueGate.code, issueGate.error, issueGate);

  let openPrs;
  try {
    const openPrsRes = await fetchAllOpenPrs(slug, ghOpts, 30);
    if (openPrsRes.truncated) {
      return gateFail('PR_LIST_TRUNCATED', `Open PR list for ${slug} exceeded pagination ceiling`);
    }
    openPrs = openPrsRes.items;
  } catch (err) {
    return gateFail('PR_LIST_FAILED', err);
  }

  const prMatch = findUniqueOpenPrForIssue(openPrs, issueNumber);
  if (!prMatch.ok) return gateFail(prMatch.code, prMatch.error, prMatch);

  prNumber = prMatch.pr.number;
  let reviewsRes;
  let filesRes;
  try {
    const { stdout } = await runGh([
      'pr', 'view', String(prNumber), '--repo', slug, '--json',
      'number,title,body,state,isDraft,mergeable,mergeStateStatus,headRefOid,headRefName,baseRefName,author,statusCheckRollup,mergeCommit,url,labels',
    ], ghOpts);
    fullPr = JSON.parse(stdout || '{}');
    reviewsRes = await fetchPaginatedApi((p) => `/repos/${slug}/pulls/${prNumber}/reviews?per_page=100&page=${p}`, 10, `Failed to fetch PR #${prNumber} reviews`, ghOpts);
    if (reviewsRes.truncated) return gateFail('PR_REVIEWS_TRUNCATED', `PR #${prNumber} reviews exceeded pagination ceiling`);
    filesRes = await fetchPaginatedApi((p) => `/repos/${slug}/pulls/${prNumber}/files?per_page=100&page=${p}`, 30, `Failed to fetch PR #${prNumber} files`, ghOpts);
  } catch (err) {
    return gateFail('PR_INSPECT_FAILED', err);
  }

  const readiness = evaluatePrReadiness(fullPr);
  if (!readiness.ok) return gateFail(readiness.code, readiness.error, readiness);

  if (String(fullPr.baseRefName || '').trim() !== 'main') {
    return gateFail('PR_BASE_NOT_MAIN', `PR #${prNumber} targets base branch "${String(fullPr.baseRefName || '')}", expected "main"`, { baseRefName: String(fullPr.baseRefName || '') });
  }
  if (Number(fullPr.number) !== prNumber) return gateFail('PR_NUMBER_MISMATCH', `Expected PR #${prNumber}, got #${fullPr.number}`);
  const detailMatch = findUniqueOpenPrForIssue([fullPr], issueNumber);
  if (!detailMatch.ok) {
    const detailCode = detailMatch.code === 'PR_NOT_FOUND' ? 'PR_DETAIL_ISSUE_MISMATCH' : detailMatch.code;
    return gateFail(detailCode, `PR #${prNumber} detail verification failed for issue #${issueNumber}: ${detailMatch.error}`, { issueNumber });
  }

  const ciGate = evaluateCiChecks(fullPr.statusCheckRollup);
  if (!ciGate.ok) return gateFail(ciGate.code, ciGate.error, ciGate);

  const activeRepoConfig = repoConfig || (Array.isArray(cfg?.repos) ? cfg.repos : []).find((r) =>
    r && (scopeKey
      ? String(r.scopeKey || '').trim() === scopeKey
      : normalizeRepoSlug(r.repo || '').toLowerCase() === slug.toLowerCase())
  ) || null;
  const approvalPolicy = resolveRepoApprovalPolicy(activeRepoConfig);

  const { expectedJudgeLogins, multiAccountRequired } = collectExpectedJudgeLogins(cfg, slug, scopeKey);
  judgeGate = evaluateJudgeVerdict({
    reviews: reviewsRes.items,
    headRefOid: fullPr.headRefOid,
    issueNumber,
    expectedJudgeLogins,
    prAuthorLogin: fullPr.author?.login || '',
    multiAccountRequired,
  });
  if (!judgeGate.ok) return gateFail(judgeGate.code, judgeGate.error, judgeGate);

  if (approvalPolicy.requireHumanApprovedMarker) {
    let commentsRes;
    try {
      commentsRes = await fetchPaginatedApi((p) => `/repos/${slug}/issues/${issueNumber}/comments?per_page=100&page=${p}`, 30, `Failed to fetch issue #${issueNumber} comments`, ghOpts);
    } catch (err) {
      return gateFail('ISSUE_COMMENTS_FETCH_FAILED', err);
    }
    const strictGate = evaluateStrictApprovalForMerge({ issue, comments: commentsRes.items, reviews: reviewsRes.items, commentsTruncated: commentsRes.truncated });
    if (!strictGate.ok) return gateFail(strictGate.code, strictGate.error, strictGate);
  }

  const specGate = evaluateSpecRevParity({ issueBody: issue.body, prBody: fullPr.body });
  if (!specGate.ok) return gateFail(specGate.code, specGate.error, specGate);

  const filesGate = evaluateHighRiskFiles({ files: filesRes.items, truncated: filesRes.truncated, approvalMode: approvalPolicy.mode });
  if (!filesGate.ok) return gateFail(filesGate.code, filesGate.error, filesGate);

  return { ok: true, issue, prNumber, fullPr, judgeGate, specGate, approvalPolicy, files: filesRes.items, filesTruncated: filesRes.truncated };
}

export async function runMergeQueueCliCommand({
  db, cfg, flags = {}, extraPos = [], cwd = process.cwd(), env = process.env, execFn = null, secretsPath = '', configPath = '', blockSingleAccount = false, onBeforeMerge = null,
} = {}) {
  for (const key of Object.keys(flags)) {
    if (!ALLOWED_FLAGS.has(key)) throw new Error(`Unknown option "--${key}" for merge-queue run`);
  }
  if (extraPos.length > 0) throw new Error(`Unexpected positional arguments for merge-queue run: ${extraPos.join(' ')}`);
  const { pruneWorktree, deleteBranches } = parseMergeQueueWorktreeFlags(flags);

  const rawRepoFlag = getStrFlag(flags, 'repo') || '';
  const slug = normalizeRepoSlug(rawRepoFlag);
  if (!slug) throw new Error('--repo <owner/repo> is required');
  const repoFlagHost = parseGitRemoteUrl(rawRepoFlag)?.gitHost || '';
  const rawNumber = getStrFlag(flags, 'number');
  if (rawNumber === undefined) throw new Error('--number <N> is required');
  const issueNumber = parsePositiveInt(rawNumber, 'number');

  const rawParent = getStrFlag(flags, 'parent');
  const parentNumber = rawParent !== undefined ? parsePositiveInt(rawParent, 'parent') : null;
  if (parentNumber !== null && parentNumber === issueNumber) {
    throw new Error(`--parent #${parentNumber} cannot equal --number #${issueNumber}`);
  }

  const dryRun = flags['dry-run'] === true;
  const noSync = flags.sync === false;
  const noNotify = flags.notify === false;
  const explicitSubId = (getStrFlag(flags, 'sub', 'subscription') || '').trim();
  const explicitAccountId = (getStrFlag(flags, 'account', 'gh-account') || '').trim();
  const explicitLocalPath = (getStrFlag(flags, 'local-path') || '').trim();
  const scopeKeyFlag = (getStrFlag(flags, 'scope-key') || '').trim();
  const runner = typeof execFn === 'function' ? execFn : execFileAsync;
  const runtime = openMergeQueueRuntime({ db, cfg, configPath, env, dryRun });
  try {
    const { cfg: activeCfg, db: activeDb, configPath: activeConfigPath, dbPath: activeDbPath, dbExistedBefore, inMemoryDb } = runtime;
    const explicitSub = explicitSubId ? (activeCfg?.subscriptions || []).find((s) => s && s.id === explicitSubId) || null : null;
    if (explicitSubId && !explicitSub) return failResult('SUBSCRIPTION_NOT_FOUND', `Subscription not found: ${explicitSubId}`);

    const resolvedScope = resolveConfiguredRepoScope(activeCfg, {
      repo: rawRepoFlag, scopeKey: scopeKeyFlag, gitHost: repoFlagHost, subscriptionId: explicitSubId, allowUnconfigured: true,
    });
    const scopeKey = resolvedScope?.scopeKey || '';
    const controlSub = findControlSubscription(activeCfg, { slug, scopeKey, explicitSub });

    let auth;
    try {
      auth = await resolveGithubAuth(activeCfg, { slug, resolvedScope, explicitSub, controlSub, explicitAccountId, secretsPath, runner });
    } catch (err) {
      return failResult(err?.code || 'github_account_auth_failed', err);
    }
    const { creds, knownSecrets, ghOpts } = auth;
    const gitBin = getGitResolution({ env }).bin;
    const ghBin = getGhResolution({ env }).bin;
    const gitEnv = buildMergeQueueGitEnv({ creds, ghBin, env, dryRun });

    const expectedGitHost = (resolvedScope?.isConfigured || scopeKeyFlag || repoFlagHost)
      ? (resolvedScope?.scope?.gitHost || 'github.com')
      : (creds?.host || resolvedScope?.scope?.gitHost || 'github.com');

    let localMain = null;
    if (!noSync) {
      localMain = await inspectLocalMainContext({
        db: activeDb, cfg: activeCfg, slug, expectedGitHost, scopeKey, explicitLocalPath, cwd, env: gitEnv, runner, gitBin, readOnly: dryRun,
      });
      if (!localMain.ok) return failResult(localMain.code, localMain.error, {}, knownSecrets);
    }

    const gates = await evaluateAllPreMergeGates({ cfg: activeCfg, slug, scopeKey, repoConfig: resolvedScope?.repoConfig || null, issueNumber, ghOpts, knownSecrets });
    if (!gates.ok) return gates.res;
    const { issue, prNumber, fullPr, judgeGate, specGate } = gates;
    const prMeta = { prNumber, headRefOid: String(fullPr.headRefOid || ''), singleAccountMode: Boolean(judgeGate.singleAccountMode) };

    const notifyPlan = noNotify
      ? { canNotify: false, reason: 'no_notify_flag' }
      : resolveNotificationTarget(activeDb, { controlSub, scopeKey, slug, issueNumber, prObj: fullPr });

    if (dryRun) {
      const parentPlan = parentNumber
        ? await fetchParentEvaluation(slug, parentNumber, issueNumber, ghOpts).catch((err) => ({ ok: false, code: 'PARENT_FETCH_FAILED', error: err?.message || String(err) }))
        : { ok: false, code: 'no_parent_specified' };
      const worktreePrunePlan = await planMergeQueueWorktreePrune({
        noSync, pruneWorktree, deleteBranches, rawRepoFlag, slug, issueNumber, localMain, scopeKey, explicitSubId,
        cfg: activeCfg, db: activeDb, dbPath: activeDbPath, dbExistedBefore, inMemoryDb,
        auth, cwd, env, runner, configPath: activeConfigPath, secretsPath, knownSecrets,
      });
      return {
        ok: true,
        exitCode: 0,
        data: {
          ok: true, dryRun: true, repo: slug, number: issueNumber, prNumber, headRefOid: fullPr.headRefOid,
          specRev: specGate.rev, judgeLogin: judgeGate.judgeLogin, noSync, noNotify,
          syncPlan: noSync ? { skipped: true, reason: 'no_sync_flag' } : { skipped: false, localPath: localMain.localPath },
          worktreePrunePlan,
          parentPlan,
          notifyPlan: notifyPlan.canNotify
            ? { skipped: false, channelId: notifyPlan.anchor.channel_id || controlSub.humanChannel.channelId, threadId: notifyPlan.anchor.thread_id }
            : { skipped: true, reason: notifyPlan.reason },
        },
        text: '',
      };
    }

    if (blockSingleAccount === true && prMeta.singleAccountMode) {
      return failResult('AUTO_MERGE_SINGLE_ACCOUNT_BLOCKED', buildSingleAccountBlockedMessage(prNumber), prMeta, knownSecrets);
    }
    if (typeof onBeforeMerge === 'function') {
      const pre = await onBeforeMerge({
        issueNumber, ...prMeta, approvalPolicy: gates.approvalPolicy, files: gates.files, filesTruncated: gates.filesTruncated,
      });
      if (pre && pre.ok === false) {
        const extra = pre.matchedFiles ? { ...prMeta, matchedFiles: pre.matchedFiles } : prMeta;
        return failResult(pre.code || 'AUTO_MERGE_SKIPPED', pre.error || 'Auto-merge skipped', extra, knownSecrets);
      }
    }

    try {
      await runGh(['pr', 'merge', String(prNumber), '--repo', slug, '--squash', '--match-head-commit', fullPr.headRefOid], ghOpts);
    } catch (err) {
      return failResult('PR_MERGE_FAILED', err, prMeta, knownSecrets);
    }

    let mergedSha = '';
    try {
      const { stdout: mergedOut } = await runGh(['pr', 'view', String(prNumber), '--repo', slug, '--json', 'mergeCommit,state'], ghOpts);
      const mergedData = JSON.parse(mergedOut || '{}');
      mergedSha = String(mergedData?.mergeCommit?.oid || '').trim();
      if (String(mergedData?.state || '').toUpperCase() !== 'MERGED' || !SHA_40_RE.test(mergedSha)) {
        return failResult('MERGE_COMMIT_UNAVAILABLE', `PR #${prNumber} did not report MERGED state and 40-char mergeCommit.oid`, { ...prMeta, partial: true, mergedSha: mergedSha || null, failedStep: 'merge_readback' }, knownSecrets);
      }
    } catch (err) {
      return failResult('MERGE_COMMIT_UNAVAILABLE', err, { ...prMeta, partial: true, mergedSha: null, failedStep: 'merge_readback' }, knownSecrets);
    }

    try {
      const removeSet = new Set(
        extractLabelNames(issue.labels).filter((l) => l === 'stage:merge-queue' || l.startsWith('rc:') || (l.startsWith('stage:') && l !== 'stage:done'))
      );
      removeSet.add('stage:merge-queue');
      const editArgs = ['issue', 'edit', String(issueNumber), '--repo', slug, '--add-label', 'stage:done'];
      for (const label of removeSet) editArgs.push('--remove-label', label);
      await runGh(editArgs, ghOpts);
    } catch (err) {
      return failResult('ISSUE_LABEL_UPDATE_FAILED', err, { ...prMeta, partial: true, mergedSha, failedStep: 'label' }, knownSecrets);
    }

    const parentState = await tryCloseParentTrackingIssue(slug, parentNumber, mergedSha, issueNumber, ghOpts, knownSecrets);

    let syncReport = null;
    if (!noSync) {
      try {
        syncReport = await runLocalSyncAndInstall({
          absLocalPath: localMain.localPath, slug, expectedGitHost, mergedSha, env, gitEnv, runner, gitBin,
        });
      } catch (err) {
        return failResult('SYNC_INSTALL_FAILED', err, {
          ...prMeta, partial: true, mergedSha, failedStep: 'sync', ...(err?.code ? { syncErrorCode: err.code } : {}), ...parentState,
        }, knownSecrets);
      }
    }

    const worktreePrune = await runPostMergeWorktreePrune({
      noSync, pruneWorktree, deleteBranches, rawRepoFlag, slug, issueNumber, localMain, scopeKey, explicitSubId,
      cfg: activeCfg, db: activeDb, dbPath: activeDbPath, dbExistedBefore, inMemoryDb,
      auth, cwd, env, runner, configPath: activeConfigPath, secretsPath, knownSecrets,
    });

    let notifySkipped = noNotify;
    let notifySkipReason = noNotify ? 'no_notify_flag' : '';
    let notifyResult = null;
    if (!noNotify) {
      if (!notifyPlan.canNotify) {
        notifySkipped = true;
        notifySkipReason = notifyPlan.reason;
      } else {
        const receiptText = buildSlackReceiptText({
          slug, issueNumber, prNumber, mergedSha, specRev: specGate.rev, parentState, noSync, syncReport, worktreePrune, knownSecrets,
        });
        try {
          notifyResult = await opChannelSend(activeDb, activeCfg, {
            subscriptionId: notifyPlan.sub.id, text: receiptText,
            channelId: notifyPlan.anchor.channel_id || notifyPlan.sub.humanChannel.channelId,
            threadId: notifyPlan.anchor.thread_id, repo: slug, issueNumber, noDecision: true,
          });
          if (!notifyResult || notifyResult.ok === false) throw new Error(notifyResult?.error || 'Channel send returned ok=false');
        } catch (err) {
          return failResult('CHANNEL_NOTIFY_FAILED', err, {
            ...prMeta, partial: true, mergedSha, failedStep: 'notify', ...parentState, ...(syncReport ? { sync: syncReport } : {}), worktreePrune,
          }, knownSecrets);
        }
      }
    }

    return {
      ok: true, exitCode: 0,
      data: {
        ok: true, dryRun: false, repo: slug, number: issueNumber, prNumber, headRefOid: fullPr.headRefOid, mergedSha,
        singleAccountMode: prMeta.singleAccountMode, specRev: specGate.rev, judgeLogin: judgeGate.judgeLogin, ...parentState, syncSkipped: noSync,
        ...(syncReport ? { sync: syncReport } : {}),
        worktreePrune,
        notifySkipped, ...(notifySkipReason ? { notifySkipReason } : {}),
        ...(notifyResult ? { notify: { ok: true, channelId: notifyResult.channelId || '', messageId: notifyResult.messageId || '' } } : {}),
      },
      text: '',
    };
  } finally {
    runtime.close();
  }
}
