import fs from 'node:fs';
import path from 'node:path';
import { extractLinkedIssueNumbers } from './channels/engine/anchoring.mjs';
import { stripMarkdownCodeRegionsStrict } from './factory-protocol-markdown.mjs';
import { parseSpecRevStrict, stripMarkdownForMarkers } from './spec-rev.mjs';

export { stripMarkdownForMarkers };

const SHA_40_RE = /^[0-9a-f]{40}$/;
const JUDGE_MARKER_RE = /<!--\s*factory:judge\b([\s\S]*?)-->/g;
const IN_PROGRESS_CHECK_STATUSES = new Set(['PENDING', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED']);
const ALLOWED_NON_SUCCESS_CONCLUSIONS = new Set(['SKIPPED', 'NEUTRAL']);
const BLOCKING_ISSUE_LABELS = new Set(['stage:blocked', 'stage:human-gate', '叫停']);
const FORBIDDEN_GIT_IN_PROGRESS_OPS = new Set(['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']);

const HIGH_RISK_PREFIXES = [
  'factory/',
  'src/shared/hosts/',
  'src/shared/cluster/',
  'src/control/',
  'src/server/',
  'adapters/',
  '.github/workflows/',
  'skills/',
];

const HIGH_RISK_EXACT_PATHS = new Set([
  'package.json',
  'package-lock.json',
  'src/shared/db/schema.mjs',
  'src/shared/db/migrations.mjs',
  'src/shared/channels/secret-store.mjs',
  'src/shared/channels/outgoing-files.mjs',
  'src/shared/channels/control-contract.mjs',
  'src/shared/channels/engine/human-gate-suppression.mjs',
  'src/shared/github-accounts.mjs',
  'src/shared/scope-key.mjs',
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'rules/agents.md',
  'scripts/install-local.mjs',
  'scripts/install-preflight.mjs',
  'scripts/codex-plugin.mjs',
  'scripts/static-hygiene.mjs',
  'scripts/file-size-baseline.json',
  'bin/dispatch.mjs',
  'src/shared/factory-scaffold.mjs',
  'src/shared/merge-queue-gates.mjs',
  'src/cli/merge-queue.mjs',
]);

const DB_MIGRATION_FILE_RE = /^src\/shared\/db\/migration-[^/]+\.mjs$/;

function normalizeLogin(raw = '') {
  return String(raw || '').trim().replace(/^@+/, '').toLowerCase();
}

function extractLabelNames(rawLabels) {
  if (!Array.isArray(rawLabels)) return [];
  return rawLabels
    .map((l) => (typeof l === 'string' ? l : String(l?.name || '')))
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseTimestampMs(raw) {
  if (!raw) return 0;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : 0;
}

function compareReviewOrder(a, b) {
  const tsDiff =
    parseTimestampMs(a?.submittedAt || a?.submitted_at) -
    parseTimestampMs(b?.submittedAt || b?.submitted_at);
  if (tsDiff !== 0) return tsDiff;
  const aNum = Number(a?.id);
  const bNum = Number(b?.id);
  if (Number.isFinite(aNum) && Number.isFinite(bNum) && aNum !== bNum) {
    return aNum - bNum;
  }
  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

function containsHtmlCommentClose(value) {
  if (typeof value === 'string') return value.includes('-->');
  if (Array.isArray(value)) return value.some(containsHtmlCommentClose);
  if (value && typeof value === 'object') {
    return Object.values(value).some(containsHtmlCommentClose);
  }
  return false;
}

function canonicalizePath(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  try {
    return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  } catch {
    return resolved;
  }
}

/**
 * Find the single OPEN PR linked to `issueNumber` using Markdown-stripped body-first anchoring.
 */
export function findUniqueOpenPrForIssue(openPrs, issueNumber) {
  const targetNum = Number(issueNumber);
  if (!Number.isSafeInteger(targetNum) || targetNum <= 0) {
    return { ok: false, code: 'PR_NOT_FOUND', error: `Invalid issue number: ${issueNumber}` };
  }
  const prs = Array.isArray(openPrs) ? openPrs : [];
  const matches = [];
  for (const pr of prs) {
    if (!pr || String(pr.state || '').toUpperCase() !== 'OPEN') continue;
    const cleanedBody = stripMarkdownForMarkers(pr.body || '');
    const linked = extractLinkedIssueNumbers({ ...pr, kind: 'pr', body: cleanedBody });
    if (!linked.includes(targetNum)) continue;
    if (linked.length > 1) {
      return {
        ok: false,
        code: 'PR_MULTI_ISSUE_LINKED',
        prNumber: pr.number,
        linkedIssues: linked,
        error: `PR #${pr.number} links multiple issues (${linked.map((n) => `#${n}`).join(', ')})`,
      };
    }
    matches.push(pr);
  }

  if (matches.length === 0) {
    return { ok: false, code: 'PR_NOT_FOUND', error: `No OPEN PR found for issue #${targetNum}` };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      code: 'PR_AMBIGUOUS',
      prNumbers: matches.map((p) => p.number),
      error: `Multiple OPEN PRs linked to #${targetNum}: ${matches.map((p) => `#${p.number}`).join(', ')}`,
    };
  }
  return { ok: true, pr: matches[0] };
}

/**
 * Verify PR is OPEN, non-draft, MERGEABLE, and CLEAN.
 */
export function evaluatePrReadiness(pr) {
  if (!pr || typeof pr !== 'object') {
    return { ok: false, code: 'PR_NOT_READY', error: 'Missing pull request payload' };
  }
  if (pr.state !== 'OPEN') {
    return { ok: false, code: 'PR_NOT_READY', error: `PR state is ${String(pr.state || 'unknown')}, expected OPEN` };
  }
  if (pr.isDraft !== false) {
    return { ok: false, code: 'PR_NOT_READY', error: 'PR is draft or missing isDraft=false' };
  }
  if (pr.mergeable !== 'MERGEABLE') {
    return {
      ok: false,
      code: 'PR_NOT_READY',
      error: `PR mergeable is ${String(pr.mergeable || 'unknown')}, expected MERGEABLE`,
    };
  }
  if (pr.mergeStateStatus !== 'CLEAN') {
    return {
      ok: false,
      code: 'PR_NOT_READY',
      error: `PR mergeStateStatus is ${String(pr.mergeStateStatus || 'unknown')}, expected CLEAN`,
    };
  }
  return { ok: true };
}

/**
 * Fail-closed CI check rollup evaluator: rejects empty/truncated/in-progress/failing/all-skipped.
 */
export function evaluateCiChecks(rollupOrChecks) {
  let nodes = null;
  let totalCount = 0;

  if (Array.isArray(rollupOrChecks)) {
    nodes = rollupOrChecks;
    totalCount = nodes.length;
  } else if (rollupOrChecks?.contexts && typeof rollupOrChecks.contexts === 'object') {
    nodes = Array.isArray(rollupOrChecks.contexts.nodes) ? rollupOrChecks.contexts.nodes : [];
    totalCount = Number.isInteger(rollupOrChecks.contexts.totalCount)
      ? rollupOrChecks.contexts.totalCount
      : nodes.length;
  } else if (Array.isArray(rollupOrChecks?.nodes)) {
    nodes = rollupOrChecks.nodes;
    totalCount = Number.isInteger(rollupOrChecks.totalCount) ? rollupOrChecks.totalCount : nodes.length;
  }

  if (!nodes) {
    return { ok: false, code: 'CI_CHECKS_MISSING', error: 'Missing CI statusCheckRollup' };
  }
  if (totalCount > nodes.length) {
    return {
      ok: false,
      code: 'CI_CHECKS_TRUNCATED',
      error: `CI check rollup truncated (${nodes.length} of ${totalCount} contexts returned)`,
    };
  }
  if (totalCount === 0 || nodes.length === 0) {
    return { ok: false, code: 'CI_CHECKS_EMPTY', error: 'No CI checks reported on PR head' };
  }

  const latestByName = new Map();
  nodes.forEach((node, idx) => {
    if (!node || typeof node !== 'object') return;
    const isStatusContext =
      node.__typename === 'StatusContext' || ('context' in node && 'state' in node && node.__typename !== 'CheckRun');
    const rawName = isStatusContext ? node.context : node.name;
    const key = rawName ? `${isStatusContext ? 'status' : 'check'}:${rawName}` : `anon:${idx}`;
    const startedMs = parseTimestampMs(node.startedAt || node.createdAt);
    const completedMs = parseTimestampMs(node.completedAt);
    const prev = latestByName.get(key);
    const isNewer =
      !prev ||
      startedMs > prev.startedMs ||
      (startedMs === prev.startedMs && completedMs > prev.completedMs) ||
      (startedMs === prev.startedMs && completedMs === prev.completedMs && idx > prev.idx);
    if (isNewer) {
      latestByName.set(key, { node, isStatusContext, startedMs, completedMs, idx, name: rawName || key });
    }
  });

  if (latestByName.size === 0) {
    return { ok: false, code: 'CI_CHECKS_EMPTY', error: 'No valid CI checks found' };
  }

  let successCount = 0;
  for (const entry of latestByName.values()) {
    const { node, isStatusContext, name } = entry;
    if (isStatusContext) {
      const state = String(node.state || '').toUpperCase();
      if (state === 'SUCCESS') {
        successCount += 1;
        continue;
      }
      return {
        ok: false,
        code: 'CI_CHECKS_FAILED',
        error: `StatusContext "${name}" is ${state || 'UNKNOWN'}, expected SUCCESS`,
      };
    }

    const status = String(node.status || '').toUpperCase();
    const conclusion = String(node.conclusion || '').toUpperCase();
    if (IN_PROGRESS_CHECK_STATUSES.has(status) || status !== 'COMPLETED') {
      return {
        ok: false,
        code: 'CI_CHECKS_PENDING',
        error: `CheckRun "${name}" status is ${status || 'UNKNOWN'}, expected COMPLETED`,
      };
    }
    if (conclusion === 'SUCCESS') {
      successCount += 1;
    } else if (!ALLOWED_NON_SUCCESS_CONCLUSIONS.has(conclusion)) {
      return {
        ok: false,
        code: 'CI_CHECKS_FAILED',
        error: `CheckRun "${name}" concluded with ${conclusion || 'UNKNOWN'}`,
      };
    }
  }

  if (successCount < 1) {
    return {
      ok: false,
      code: 'CI_CHECKS_NO_SUCCESS',
      error: 'At least one SUCCESS CI check is required (all-skipped/neutral is rejected)',
    };
  }
  return { ok: true, totalChecks: latestByName.size, successCount };
}

/**
 * Collect expected Judge logins and multi-account policy from repository config & subscriptions.
 */
export function collectExpectedJudgeLogins(cfg, repoSlug = '') {
  const cleanRepo = String(repoSlug || '').trim().toLowerCase();
  const accountsById = new Map(
    (Array.isArray(cfg?.githubAccounts) ? cfg.githubAccounts : [])
      .filter((a) => a && a.id)
      .map((a) => [a.id, a])
  );
  const repoConfig = (Array.isArray(cfg?.repos) ? cfg.repos : []).find(
    (r) => r && String(r.repo || '').trim().toLowerCase() === cleanRepo
  );
  const logins = new Set();
  const addAccountLogin = (accountId) => {
    const cleanId = String(accountId || '').trim();
    if (!cleanId) return;
    const acct = accountsById.get(cleanId);
    const login = normalizeLogin(acct?.login || '');
    if (login) logins.add(login);
  };

  for (const sub of Array.isArray(cfg?.subscriptions) ? cfg.subscriptions : []) {
    if (!sub || sub.enabled === false) continue;
    if (cleanRepo && String(sub.repo || '').trim().toLowerCase() !== cleanRepo) continue;
    const isJudge =
      sub.role === 'judge' ||
      (sub.role === 'custom' &&
        ((Array.isArray(sub.rules?.allLabels) && sub.rules.allLabels.includes('stage:judge')) ||
          (Array.isArray(sub.rules?.anyLabels) && sub.rules.anyLabels.includes('stage:judge'))));
    if (!isJudge) continue;
    addAccountLogin(sub.githubAccountId || repoConfig?.githubAccountId);
    for (const member of Array.isArray(sub.poolMembers) ? sub.poolMembers : []) {
      addAccountLogin(member?.githubAccountId);
    }
  }

  return {
    expectedJudgeLogins: [...logins],
    multiAccountRequired: accountsById.size > 1,
  };
}

/**
 * Strictly evaluate PR reviews for the latest `<!-- factory:judge {...} -->` verdict on `headRefOid`.
 */
export function evaluateJudgeVerdict({
  reviews,
  headRefOid,
  issueNumber,
  expectedJudgeLogins,
  prAuthorLogin,
  multiAccountRequired = true,
} = {}) {
  const cleanHeadSha = String(headRefOid || '');
  if (!SHA_40_RE.test(cleanHeadSha)) {
    return { ok: false, code: 'INVALID_HEAD_SHA', error: `Invalid 40-char lowercase headRefOid: ${cleanHeadSha}` };
  }
  const targetIssue = Number(issueNumber);
  if (!Number.isSafeInteger(targetIssue) || targetIssue <= 0) {
    return { ok: false, code: 'INVALID_ISSUE_NUMBER', error: `Invalid issue number: ${issueNumber}` };
  }
  const allowedLogins = new Set(
    (Array.isArray(expectedJudgeLogins) ? expectedJudgeLogins : [])
      .map(normalizeLogin)
      .filter(Boolean)
  );
  if (allowedLogins.size === 0) {
    return { ok: false, code: 'JUDGE_LOGIN_NOT_CONFIGURED', error: 'No expected Judge GitHub logins configured' };
  }

  const activeReviews = (Array.isArray(reviews) ? reviews : [])
    .filter((r) => {
      if (!r || typeof r !== 'object') return false;
      const st = String(r.state || '').toUpperCase();
      return st !== 'PENDING' && st !== 'DISMISSED';
    })
    .sort(compareReviewOrder);

  let latestMarkedIndex = -1;
  let latestReview = null;
  let latestPayload = null;

  for (let i = 0; i < activeReviews.length; i += 1) {
    const review = activeReviews[i];
    const cleanedBody = stripMarkdownForMarkers(review.body || '');
    const matches = [...cleanedBody.matchAll(JUDGE_MARKER_RE)];
    if (matches.length === 0) continue;
    if (matches.length > 1) {
      return {
        ok: false,
        code: 'AMBIGUOUS_JUDGE_VERDICT',
        error: `Review ${String(review.id ?? i)} contains ${matches.length} factory:judge markers`,
      };
    }

    const rawJson = matches[0][1].trim();
    if (!rawJson || rawJson.includes('-->')) {
      return { ok: false, code: 'INVALID_JUDGE_VERDICT', error: 'Malformed factory:judge JSON payload' };
    }
    let payload;
    try {
      payload = JSON.parse(rawJson);
    } catch {
      return { ok: false, code: 'INVALID_JUDGE_VERDICT', error: 'Unparseable factory:judge JSON payload' };
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || containsHtmlCommentClose(payload)) {
      return { ok: false, code: 'INVALID_JUDGE_VERDICT', error: 'Invalid factory:judge object structure' };
    }
    if (payload.verdict !== 'pass' && payload.verdict !== 'rework') {
      return { ok: false, code: 'INVALID_JUDGE_VERDICT', error: `Invalid verdict "${String(payload.verdict)}"` };
    }
    if (!Number.isSafeInteger(payload.issue) || payload.issue !== targetIssue) {
      return {
        ok: false,
        code: 'INVALID_JUDGE_VERDICT',
        error: `Verdict issue (${JSON.stringify(payload.issue)}) does not match #${targetIssue}`,
      };
    }
    if (typeof payload.commit !== 'string' || !SHA_40_RE.test(payload.commit)) {
      return {
        ok: false,
        code: 'INVALID_JUDGE_VERDICT',
        error: `Verdict commit must be a 40-char lowercase SHA, got ${JSON.stringify(payload.commit)}`,
      };
    }

    latestMarkedIndex = i;
    latestReview = review;
    latestPayload = payload;
  }

  if (!latestReview || !latestPayload) {
    return {
      ok: false,
      code: 'MISSING_JUDGE_VERDICT',
      error: 'No structured factory:judge verdict marker found in PR reviews',
    };
  }

  if (latestPayload.verdict !== 'pass') {
    return {
      ok: false,
      code: 'JUDGE_VERDICT_REWORK',
      error: `Latest Judge verdict is "${latestPayload.verdict}", expected "pass"`,
    };
  }

  const reviewCommit = String(latestReview.commit_id || latestReview.commit?.oid || '');
  if (reviewCommit !== cleanHeadSha || latestPayload.commit !== cleanHeadSha) {
    return {
      ok: false,
      code: 'JUDGE_COMMIT_MISMATCH',
      error: `Judge verdict commit (${latestPayload.commit} / review ${reviewCommit}) does not match head ${cleanHeadSha}`,
    };
  }

  for (let i = latestMarkedIndex + 1; i < activeReviews.length; i += 1) {
    if (String(activeReviews[i]?.state || '').toUpperCase() === 'CHANGES_REQUESTED') {
      return {
        ok: false,
        code: 'SUBSEQUENT_CHANGES_REQUESTED',
        error: `Review ${String(activeReviews[i].id ?? i)} requested changes after latest Judge pass`,
      };
    }
  }

  const judgeLogin = normalizeLogin(latestReview.author?.login || latestReview.user?.login || '');
  if (!judgeLogin || !allowedLogins.has(judgeLogin)) {
    return {
      ok: false,
      code: 'UNAUTHORIZED_JUDGE_AUTHOR',
      error: `Review author "${judgeLogin || 'unknown'}" is not in expectedJudgeLogins`,
    };
  }

  const authorLogin = normalizeLogin(prAuthorLogin);
  const sameAsAuthor = Boolean(authorLogin && judgeLogin === authorLogin);
  if (multiAccountRequired && sameAsAuthor) {
    return {
      ok: false,
      code: 'JUDGE_SELF_REVIEW_BLOCKED',
      error: `Judge "${judgeLogin}" cannot self-approve PR authored by "${authorLogin}" when multiAccountRequired=true`,
    };
  }

  return {
    ok: true,
    verdict: latestPayload.verdict,
    commit: latestPayload.commit,
    specRev: typeof latestPayload.specRev === 'string' ? latestPayload.specRev : null,
    judgeLogin,
    singleAccountMode: sameAsAuthor,
  };
}

/**
 * Validate Issue state/labels and ensure all native `blocked_by` dependencies are satisfied without degradation.
 */
export function evaluateIssueBlockers({ issue, blockedByResult } = {}) {
  if (!issue || typeof issue !== 'object' || issue.pull_request) {
    return { ok: false, code: 'INVALID_ISSUE', error: 'Target must be an Issue (not a Pull Request)' };
  }
  if (String(issue.state || '').toLowerCase() !== 'open') {
    return { ok: false, code: 'ISSUE_NOT_OPEN', error: `Issue state is ${String(issue.state || 'unknown')}, expected open` };
  }
  const labels = extractLabelNames(issue.labels);
  if (!labels.includes('stage:merge-queue')) {
    return { ok: false, code: 'MISSING_MERGE_QUEUE_STAGE', error: 'Issue is missing required stage:merge-queue label' };
  }
  const blocking = labels.filter((l) => BLOCKING_ISSUE_LABELS.has(l));
  if (blocking.length > 0) {
    return { ok: false, code: 'ISSUE_BLOCKED_BY_LABEL', error: `Issue carries blocking label(s): ${blocking.join(', ')}` };
  }

  if (!blockedByResult || typeof blockedByResult !== 'object') {
    return { ok: false, code: 'BLOCKED_BY_UNAVAILABLE', error: 'Missing blockedByResult' };
  }
  if (blockedByResult.ok === false || blockedByResult.degraded === true || blockedByResult.truncated === true) {
    return {
      ok: false,
      code: blockedByResult.truncated ? 'BLOCKED_BY_TRUNCATED' : 'BLOCKED_BY_DEGRADED',
      error: 'blocked_by dependency query degraded or truncated; failing closed',
    };
  }
  const items = Array.isArray(blockedByResult.items) ? blockedByResult.items : null;
  if (!items) {
    return { ok: false, code: 'BLOCKED_BY_UNAVAILABLE', error: 'blockedByResult.items must be an array' };
  }

  const openBlockers = items.filter((b) => {
    const state = String(b?.blocked_by_state ?? b?.state ?? '').toLowerCase();
    const stage = String(b?.blocked_by_stage ?? b?.stage ?? '').trim();
    return state !== 'closed' && stage !== 'stage:done';
  });
  if (openBlockers.length > 0) {
    return {
      ok: false,
      code: 'ISSUE_HAS_OPEN_BLOCKERS',
      openBlockers,
      error: `Unresolved blocked_by dependencies: ${openBlockers.map((b) => `#${b.blocked_by_number ?? b.number}`).join(', ')}`,
    };
  }
  return { ok: true };
}

function isHighRiskRepoPath(rawPath) {
  const normalized = String(rawPath || '').trim().replaceAll('\\', '/');
  if (!normalized) return false;
  let rel = normalized.replace(/^\/+/, '');
  while (rel.startsWith('./')) {
    rel = rel.slice(2);
  }
  const segments = rel.split('/');
  if (segments.includes('..')) {
    return true;
  }
  const lower = rel.toLowerCase();
  if (HIGH_RISK_EXACT_PATHS.has(lower) || DB_MIGRATION_FILE_RE.test(lower)) {
    return true;
  }
  return HIGH_RISK_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Intercept controlled high-risk paths (including renames, dot/dotdot/case variants) and truncated file lists.
 */
export function evaluateHighRiskFiles({ files, truncated } = {}) {
  if (truncated === true || !Array.isArray(files) || files.length >= 3000) {
    return {
      ok: false,
      code: 'PR_FILES_TRUNCATED',
      error: 'PR changed file list is truncated or reached the 3000-file pagination ceiling',
    };
  }

  const matchedFiles = [];
  for (const entry of files) {
    if (!entry || typeof entry !== 'object') continue;
    const candidates = [entry.filename, entry.previous_filename].filter(Boolean);
    for (const filePath of candidates) {
      if (isHighRiskRepoPath(filePath)) {
        matchedFiles.push(String(filePath));
      }
    }
  }
  if (matchedFiles.length > 0) {
    return {
      ok: false,
      code: 'HIGH_RISK_FILES_DETECTED',
      matchedFiles,
      error: `PR touches controlled high-risk file(s): ${matchedFiles.join(', ')}`,
    };
  }
  return { ok: true, checkedCount: files.length };
}

/**
 * Enforce strict `Spec-Rev` parity between the Issue body and PR body.
 */
export function evaluateSpecRevParity({ issueBody, prBody } = {}) {
  const issueRes = parseSpecRevStrict(issueBody);
  if (!issueRes.ok) {
    return { ok: false, code: issueRes.code, side: 'issue', error: `Issue ${issueRes.error}` };
  }
  const prRes = parseSpecRevStrict(prBody);
  if (!prRes.ok) {
    return { ok: false, code: prRes.code, side: 'pr', error: `PR ${prRes.error}` };
  }
  if (issueRes.revNum !== prRes.revNum) {
    return {
      ok: false,
      code: 'SPEC_REV_MISMATCH',
      issueRev: issueRes.rev,
      prRev: prRes.rev,
      error: `Spec-Rev mismatch: Issue has ${issueRes.rev} while PR has ${prRes.rev}`,
    };
  }
  return { ok: true, rev: issueRes.rev, revNum: issueRes.revNum };
}

/**
 * Ensure local post-merge sync only runs in a clean primary `main` checkout (never a linked worktree).
 */
export function evaluateLocalMainSyncGuard({
  isGitRepo,
  gitDirReal,
  gitCommonDirReal,
  branch,
  trackedDirtyLines,
  inProgressOps,
  originRepoSlug,
  expectedRepo,
} = {}) {
  if (isGitRepo !== true) {
    return { ok: false, code: 'NOT_A_GIT_REPO', error: 'Target directory is not a git repository' };
  }
  if (!gitDirReal || !gitCommonDirReal) {
    return { ok: false, code: 'GIT_DIR_UNKNOWN', error: 'Missing gitDirReal or gitCommonDirReal' };
  }
  if (canonicalizePath(gitDirReal) !== canonicalizePath(gitCommonDirReal)) {
    return {
      ok: false,
      code: 'LINKED_WORKTREE_FORBIDDEN',
      error: 'Refusing local plugin sync inside a linked worktree; must run from primary main checkout',
    };
  }
  if (branch !== 'main') {
    return { ok: false, code: 'WRONG_BRANCH', error: `Current branch is "${String(branch || '')}", expected "main"` };
  }
  if (!Number.isInteger(trackedDirtyLines) || trackedDirtyLines !== 0) {
    return {
      ok: false,
      code: 'DIRTY_WORKING_TREE',
      error: `Tracked working tree has ${String(trackedDirtyLines)} dirty line(s); expected 0`,
    };
  }
  const ops = Array.isArray(inProgressOps) ? inProgressOps.filter(Boolean) : [];
  if (ops.some((op) => FORBIDDEN_GIT_IN_PROGRESS_OPS.has(String(op).trim())) || ops.length > 0) {
    return {
      ok: false,
      code: 'GIT_OP_IN_PROGRESS',
      error: `Git operation in progress: ${ops.join(', ')}`,
    };
  }
  const actualSlug = String(originRepoSlug || '').trim().toLowerCase();
  const expectedSlug = String(expectedRepo || '').trim().toLowerCase();
  if (!actualSlug || !expectedSlug || actualSlug !== expectedSlug) {
    return {
      ok: false,
      code: 'ORIGIN_REPO_MISMATCH',
      error: `Origin repo "${originRepoSlug || ''}" does not match expected "${expectedRepo || ''}"`,
    };
  }
  return { ok: true };
}

function extractParentChildNumbers(parentIssue) {
  const seen = new Set();
  const numbers = [];
  const pushNum = (raw) => {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      numbers.push(n);
    }
  };

  if (Array.isArray(parentIssue?.sub_issues)) {
    for (const sub of parentIssue.sub_issues) {
      pushNum(typeof sub === 'number' ? sub : sub?.number);
    }
  }

  const cleanedForTable = stripMarkdownForMarkers(parentIssue?.body || '');
  for (const line of cleanedForTable.split('\n')) {
    if (!/^[ \t]*\|.*\|[ \t]*$/.test(line)) continue;
    if (/^[ \t]*\|(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*$/.test(line)) continue;
    for (const m of line.matchAll(/(?:^|[|\s])#(\d+)\b/g)) {
      pushNum(m[1]);
    }
  }
  return numbers;
}

/**
 * Validate whether an open tracking parent issue can be closed after all child slices are done.
 */
export function evaluateParentClose({ parentIssue, childStatuses, childApiError } = {}) {
  if (childApiError) {
    return {
      ok: false,
      code: 'CHILD_API_ERROR',
      error: `Failed to fetch child issue status: ${childApiError?.message || String(childApiError)}`,
    };
  }
  if (!parentIssue || String(parentIssue.state || '').toLowerCase() !== 'open') {
    return {
      ok: false,
      code: 'PARENT_NOT_OPEN',
      error: `Parent issue state is ${String(parentIssue?.state || 'unknown')}, expected open`,
    };
  }
  const codeStrippedBody = stripMarkdownCodeRegionsStrict(parentIssue.body || '');
  if (!codeStrippedBody.includes('跟踪态')) {
    return {
      ok: false,
      code: 'PARENT_NOT_TRACKING',
      error: 'Parent issue body does not contain "跟踪态" marker',
    };
  }

  const childNumbers = extractParentChildNumbers(parentIssue);
  if (childNumbers.length === 0) {
    return {
      ok: false,
      code: 'NO_CHILD_ISSUES',
      error: 'No child issues found in tracking table or native sub_issues',
    };
  }

  const statusMap = new Map(
    (Array.isArray(childStatuses) ? childStatuses : [])
      .filter((c) => c && Number.isSafeInteger(Number(c.number)))
      .map((c) => [Number(c.number), c])
  );
  const pendingChildren = [];
  for (const num of childNumbers) {
    const child = statusMap.get(num);
    if (!child) {
      pendingChildren.push(num);
      continue;
    }
    const isClosed = String(child.state || '').toLowerCase() === 'closed';
    const isDoneLabel = extractLabelNames(child.labels).includes('stage:done');
    if (!isClosed && !isDoneLabel) {
      pendingChildren.push(num);
    }
  }
  if (pendingChildren.length > 0) {
    return {
      ok: false,
      code: 'CHILD_ISSUES_INCOMPLETE',
      pendingChildren,
      error: `Incomplete child issue(s): ${pendingChildren.map((n) => `#${n}`).join(', ')}`,
    };
  }

  return { ok: true, childNumbers };
}
