import fs from 'node:fs';
import path from 'node:path';
import { extractLinkedIssueNumbers } from './channels/engine/anchoring.mjs';
import { stripMarkdownCodeRegionsStrict } from './factory-protocol-markdown.mjs';
import { extractBlockerRepo } from './github-sync-helpers.mjs';
import { normalizeRepoSlug } from './scope-key.mjs';
import { parseSpecRevStrict, stripMarkdownForMarkers } from './spec-rev.mjs';

export { stripMarkdownForMarkers };

const SHA_40_RE = /^[0-9a-f]{40}$/;
const JUDGE_MARKER_RE = /<!--\s*factory:judge\b([\s\S]*?)-->/g;
const IN_PROGRESS_CHECK_STATUSES = new Set(['PENDING', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED']);
const ALLOWED_NON_SUCCESS_CONCLUSIONS = new Set(['SKIPPED', 'NEUTRAL']);
export const BLOCKING_ISSUE_LABELS = new Set(['stage:blocked', 'stage:human-gate', '叫停']);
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
  'src/shared/auto-merge-queue.mjs',
  'src/shared/config.mjs',
  'src/sidecar/daemon.mjs',
]);

const DB_MIGRATION_FILE_RE = /^src\/shared\/db\/migration-[^/]+\.mjs$/;

function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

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

function parseTimestampNullable(raw) {
  if (!raw) return null;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

function parseTimestampMs(raw) {
  return parseTimestampNullable(raw) ?? 0;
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

function resolveExistingRealPath(targetPath) {
  const raw = String(targetPath || '').trim();
  if (!raw) return { ok: false, error: 'Empty path' };
  try {
    return { ok: true, realPath: fs.realpathSync(path.resolve(raw)) };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Find the single OPEN PR linked to `issueNumber` using Markdown-stripped body-first anchoring.
 */
export function findUniqueOpenPrForIssue(openPrs, issueNumber) {
  const targetNum = Number(issueNumber);
  if (!Number.isSafeInteger(targetNum) || targetNum <= 0) {
    return fail('PR_NOT_FOUND', `Invalid issue number: ${issueNumber}`);
  }
  const prs = Array.isArray(openPrs) ? openPrs : [];
  const matches = [];
  for (const pr of prs) {
    if (!pr || String(pr.state || '').toUpperCase() !== 'OPEN') continue;
    const cleanedBody = stripMarkdownForMarkers(pr.body || '');
    const linked = extractLinkedIssueNumbers({ ...pr, kind: 'pr', body: cleanedBody });
    if (!linked.includes(targetNum)) continue;
    if (linked.length > 1) {
      return fail(
        'PR_MULTI_ISSUE_LINKED',
        `PR #${pr.number} links multiple issues (${linked.map((n) => `#${n}`).join(', ')})`,
        { prNumber: pr.number, linkedIssues: linked }
      );
    }
    matches.push(pr);
  }

  if (matches.length === 0) return fail('PR_NOT_FOUND', `No OPEN PR found for issue #${targetNum}`);
  if (matches.length > 1) {
    return fail(
      'PR_AMBIGUOUS',
      `Multiple OPEN PRs linked to #${targetNum}: ${matches.map((p) => `#${p.number}`).join(', ')}`,
      { prNumbers: matches.map((p) => p.number) }
    );
  }
  return { ok: true, pr: matches[0] };
}

/**
 * Verify PR is OPEN, non-draft, MERGEABLE, and CLEAN.
 */
export function evaluatePrReadiness(pr) {
  if (!pr || typeof pr !== 'object') return fail('PR_NOT_READY', 'Missing pull request payload', { readinessReason: 'MISSING_PR' });
  if (pr.state !== 'OPEN') return fail('PR_NOT_READY', `PR state is ${String(pr.state || 'unknown')}, expected OPEN`, { readinessReason: 'STATE_NOT_OPEN' });
  if (pr.isDraft !== false) return fail('PR_NOT_READY', 'PR is draft or missing isDraft=false', { readinessReason: 'DRAFT' });
  const mergeable = String(pr.mergeable || '').trim().toUpperCase();
  const status = String(pr.mergeStateStatus || '').trim().toUpperCase();
  if (mergeable === 'CONFLICTING') return fail('PR_NOT_READY', `PR mergeable is ${mergeable}, expected MERGEABLE`, { readinessReason: 'CONFLICTING' });
  if (status && status !== 'CLEAN' && status !== 'UNKNOWN') return fail('PR_NOT_READY', `PR mergeStateStatus is ${status}, expected CLEAN`, { readinessReason: status });
  if (mergeable !== 'MERGEABLE') return fail('PR_NOT_READY', `PR mergeable is ${mergeable || 'unknown'}, expected MERGEABLE`, { readinessReason: mergeable || 'MISSING_MERGEABLE' });
  if (status !== 'CLEAN') return fail('PR_NOT_READY', `PR mergeStateStatus is ${status || 'unknown'}, expected CLEAN`, { readinessReason: status || 'MISSING_STATUS' });
  return { ok: true };
}

function isStrictlyNewerRun(best, other) {
  if (best.isStatusContext && other.isStatusContext) {
    return best.startMs !== null && other.startMs !== null && best.startMs > other.startMs;
  }
  if (other.endMs === null) {
    // `other` has no completedAt (e.g. IN_PROGRESS/QUEUED or StatusContext):
    // `best` cannot use its own completedAt to outrank `other`; require strictly later start.
    return best.startMs !== null && other.startMs !== null && best.startMs > other.startMs;
  }
  if (best.endMs !== null) {
    if (best.endMs <= other.endMs) return false;
    if (best.startMs !== null && other.startMs !== null) {
      return best.startMs > other.startMs;
    }
    return best.startMs !== null && best.startMs >= other.endMs;
  }
  if (best.startMs === null) return false;
  return other.startMs !== null
    ? best.startMs > other.startMs && best.startMs >= other.endMs
    : best.startMs >= other.endMs;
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

  if (!nodes) return fail('CI_CHECKS_MISSING', 'Missing CI statusCheckRollup');
  if (totalCount > nodes.length) {
    return fail('CI_CHECKS_TRUNCATED', `CI check rollup truncated (${nodes.length} of ${totalCount} contexts returned)`);
  }
  if (totalCount === 0 || nodes.length === 0) return fail('CI_CHECKS_EMPTY', 'No CI checks reported on PR head');

  const runsByName = new Map();
  for (let idx = 0; idx < nodes.length; idx += 1) {
    const node = nodes[idx];
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      return fail('CI_CHECK_INVALID', `Invalid CI check node at index ${idx}`);
    }
    const isStatusContext =
      node.__typename === 'StatusContext' || ('context' in node && 'state' in node && node.__typename !== 'CheckRun');
    const rawName = String((isStatusContext ? node.context : node.name) || '').trim();
    const key = rawName ? `${isStatusContext ? 'status' : 'check'}:${rawName}` : `anon:${idx}`;
    const startMs = parseTimestampNullable(node.startedAt || node.createdAt);
    const endMs = parseTimestampNullable(node.completedAt);
    if (startMs !== null && endMs !== null && endMs < startMs) {
      return fail('CI_CHECKS_AMBIGUOUS_ORDER', `CI check "${rawName || key}" has completedAt earlier than startedAt`);
    }
    const list = runsByName.get(key) || [];
    list.push({ node, isStatusContext, startMs, endMs, availMs: endMs ?? startMs, idx, name: rawName || key });
    runsByName.set(key, list);
  }

  const latestByName = new Map();
  for (const [key, runs] of runsByName.entries()) {
    if (runs.length === 1) {
      latestByName.set(key, runs[0]);
      continue;
    }
    if (runs.some((r) => r.availMs === null)) {
      return fail('CI_CHECKS_AMBIGUOUS_ORDER', `CI check "${runs[0].name}" has multiple runs with missing timestamps`);
    }
    const sorted = [...runs].sort((a, b) => b.availMs - a.availMs);
    const best = sorted[0];
    for (let i = 1; i < sorted.length; i += 1) {
      if (!isStrictlyNewerRun(best, sorted[i])) {
        return fail('CI_CHECKS_AMBIGUOUS_ORDER', `CI check "${best.name}" has ambiguous or overlapping timestamps across runs`);
      }
    }
    latestByName.set(key, best);
  }

  if (latestByName.size === 0) return fail('CI_CHECKS_EMPTY', 'No valid CI checks found');

  let successCount = 0;
  for (const { node, isStatusContext, name } of latestByName.values()) {
    if (isStatusContext) {
      const state = String(node.state || '').toUpperCase();
      if (state === 'SUCCESS') {
        successCount += 1;
        continue;
      }
      const code = state === 'PENDING' || state === 'EXPECTED' ? 'CI_CHECKS_PENDING' : 'CI_CHECKS_FAILED';
      return fail(code, `StatusContext "${name}" is ${state || 'UNKNOWN'}, expected SUCCESS`);
    }
    const status = String(node.status || '').toUpperCase();
    const conclusion = String(node.conclusion || '').toUpperCase();
    if (IN_PROGRESS_CHECK_STATUSES.has(status) || status !== 'COMPLETED') {
      return fail('CI_CHECKS_PENDING', `CheckRun "${name}" status is ${status || 'UNKNOWN'}, expected COMPLETED`);
    }
    if (conclusion === 'SUCCESS') successCount += 1;
    else if (!ALLOWED_NON_SUCCESS_CONCLUSIONS.has(conclusion)) {
      return fail('CI_CHECKS_FAILED', `CheckRun "${name}" concluded with ${conclusion || 'UNKNOWN'}`);
    }
  }

  if (successCount < 1) {
    return fail('CI_CHECKS_NO_SUCCESS', 'At least one SUCCESS CI check is required (all-skipped/neutral is rejected)');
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
    if (!acct || acct.enabled === false) return;
    const login = normalizeLogin(acct.login || '');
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
      if (!member || member.enabled === false) continue;
      addAccountLogin(member.githubAccountId);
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
  if (!SHA_40_RE.test(cleanHeadSha)) return fail('INVALID_HEAD_SHA', `Invalid 40-char lowercase headRefOid: ${cleanHeadSha}`);
  const targetIssue = Number(issueNumber);
  if (!Number.isSafeInteger(targetIssue) || targetIssue <= 0) return fail('INVALID_ISSUE_NUMBER', `Invalid issue number: ${issueNumber}`);
  const allowedLogins = new Set((Array.isArray(expectedJudgeLogins) ? expectedJudgeLogins : []).map(normalizeLogin).filter(Boolean));
  if (allowedLogins.size === 0) return fail('JUDGE_LOGIN_NOT_CONFIGURED', 'No expected Judge GitHub logins configured');

  const activeReviews = (Array.isArray(reviews) ? reviews : [])
    .filter((r) => r && typeof r === 'object' && !['PENDING', 'DISMISSED'].includes(String(r.state || '').toUpperCase()))
    .sort(compareReviewOrder);

  let latestMarkedIndex = -1;
  let latestReview = null;
  let latestPayload = null;

  for (let i = 0; i < activeReviews.length; i += 1) {
    const review = activeReviews[i];
    const matches = [...stripMarkdownForMarkers(review.body || '').matchAll(JUDGE_MARKER_RE)];
    if (matches.length === 0) continue;
    if (matches.length > 1) return fail('AMBIGUOUS_JUDGE_VERDICT', `Review ${String(review.id ?? i)} contains ${matches.length} factory:judge markers`);
    const rawJson = matches[0][1].trim();
    if (!rawJson || rawJson.includes('-->')) return fail('INVALID_JUDGE_VERDICT', 'Malformed factory:judge JSON payload');
    let payload;
    try {
      payload = JSON.parse(rawJson);
    } catch {
      return fail('INVALID_JUDGE_VERDICT', 'Unparseable factory:judge JSON payload');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || containsHtmlCommentClose(payload)) {
      return fail('INVALID_JUDGE_VERDICT', 'Invalid factory:judge object structure');
    }
    if (payload.verdict !== 'pass' && payload.verdict !== 'rework') {
      return fail('INVALID_JUDGE_VERDICT', `Invalid verdict "${String(payload.verdict)}"`);
    }
    if (!Number.isSafeInteger(payload.issue) || payload.issue !== targetIssue) {
      return fail('INVALID_JUDGE_VERDICT', `Verdict issue (${JSON.stringify(payload.issue)}) does not match #${targetIssue}`);
    }
    if (typeof payload.commit !== 'string' || !SHA_40_RE.test(payload.commit)) {
      return fail('INVALID_JUDGE_VERDICT', `Verdict commit must be a 40-char lowercase SHA, got ${JSON.stringify(payload.commit)}`);
    }
    latestMarkedIndex = i;
    latestReview = review;
    latestPayload = payload;
  }

  if (!latestReview || !latestPayload) return fail('MISSING_JUDGE_VERDICT', 'No structured factory:judge verdict marker found in PR reviews');
  if (latestPayload.verdict !== 'pass') return fail('JUDGE_VERDICT_REWORK', `Latest Judge verdict is "${latestPayload.verdict}", expected "pass"`);

  const reviewCommit = String(latestReview.commit_id || latestReview.commit?.oid || '');
  if (reviewCommit !== cleanHeadSha || latestPayload.commit !== cleanHeadSha) {
    return fail('JUDGE_COMMIT_MISMATCH', `Judge verdict commit (${latestPayload.commit} / review ${reviewCommit}) does not match head ${cleanHeadSha}`);
  }
  for (let i = latestMarkedIndex + 1; i < activeReviews.length; i += 1) {
    if (String(activeReviews[i]?.state || '').toUpperCase() === 'CHANGES_REQUESTED') {
      return fail('SUBSEQUENT_CHANGES_REQUESTED', `Review ${String(activeReviews[i].id ?? i)} requested changes after latest Judge pass`);
    }
  }
  const judgeLogin = normalizeLogin(latestReview.author?.login || latestReview.user?.login || '');
  if (!judgeLogin || !allowedLogins.has(judgeLogin)) {
    return fail('UNAUTHORIZED_JUDGE_AUTHOR', `Review author "${judgeLogin || 'unknown'}" is not in expectedJudgeLogins`);
  }
  const authorLogin = normalizeLogin(prAuthorLogin);
  if (multiAccountRequired && !authorLogin) {
    return fail('PR_AUTHOR_MISSING', 'prAuthorLogin is required when multiAccountRequired=true to prevent self-review');
  }
  const sameAsAuthor = Boolean(authorLogin && judgeLogin === authorLogin);
  if (multiAccountRequired && sameAsAuthor) {
    return fail('JUDGE_SELF_REVIEW_BLOCKED', `Judge "${judgeLogin}" cannot self-approve PR authored by "${authorLogin}" when multiAccountRequired=true`);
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
  if (!issue || typeof issue !== 'object' || issue.pull_request) return fail('INVALID_ISSUE', 'Target must be an Issue (not a Pull Request)');
  if (String(issue.state || '').toLowerCase() !== 'open') return fail('ISSUE_NOT_OPEN', `Issue state is ${String(issue.state || 'unknown')}, expected open`);
  const labels = extractLabelNames(issue.labels);
  if (!labels.includes('stage:merge-queue')) return fail('MISSING_MERGE_QUEUE_STAGE', 'Issue is missing required stage:merge-queue label');
  const blocking = labels.filter((l) => BLOCKING_ISSUE_LABELS.has(l));
  if (blocking.length > 0) return fail('ISSUE_BLOCKED_BY_LABEL', `Issue carries blocking label(s): ${blocking.join(', ')}`);
  if (!blockedByResult || typeof blockedByResult !== 'object') return fail('BLOCKED_BY_UNAVAILABLE', 'Missing blockedByResult');
  if (blockedByResult.truncated === true) return fail('BLOCKED_BY_TRUNCATED', 'blocked_by dependency query truncated; failing closed');
  if (blockedByResult.ok !== true || blockedByResult.degraded === true) {
    return fail('BLOCKED_BY_DEGRADED', 'blocked_by dependency query unavailable or degraded; failing closed');
  }
  const items = Array.isArray(blockedByResult.items) ? blockedByResult.items : null;
  if (!items) return fail('BLOCKED_BY_UNAVAILABLE', 'blockedByResult.items must be an array');
  for (let i = 0; i < items.length; i += 1) {
    if (!items[i] || typeof items[i] !== 'object' || Array.isArray(items[i])) {
      return fail('BLOCKED_BY_INVALID_ITEM', `Invalid blocked_by entry at index ${i}`);
    }
  }
  const openBlockers = items.filter((b) => {
    const state = String(b.blocked_by_state ?? b.state ?? '').toLowerCase();
    const stage = String(b.blocked_by_stage ?? b.stage ?? '').trim();
    return state !== 'closed' && stage !== 'stage:done';
  });
  if (openBlockers.length > 0) {
    return fail('ISSUE_HAS_OPEN_BLOCKERS', `Unresolved blocked_by dependencies: ${openBlockers.map((b) => `#${b.blocked_by_number ?? b.number ?? 'unknown'}`).join(', ')}`, { openBlockers });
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
    return fail('PR_FILES_TRUNCATED', 'PR changed file list is truncated or reached the 3000-file pagination ceiling');
  }
  const matchedFiles = [];
  for (let i = 0; i < files.length; i += 1) {
    const entry = files[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.filename !== 'string' || !entry.filename.trim()) {
      return fail('INVALID_PR_FILES', `Invalid PR file entry at index ${i}: missing valid filename`);
    }
    if (entry.previous_filename != null && (typeof entry.previous_filename !== 'string' || !entry.previous_filename.trim())) {
      return fail('INVALID_PR_FILES', `Invalid PR previous_filename at index ${i}`);
    }
    for (const filePath of [entry.filename, entry.previous_filename].filter(Boolean)) {
      if (isHighRiskRepoPath(filePath)) matchedFiles.push(String(filePath));
    }
  }
  if (matchedFiles.length > 0) {
    return fail('HIGH_RISK_FILES_DETECTED', `PR touches controlled high-risk file(s): ${matchedFiles.join(', ')}`, { matchedFiles });
  }
  return { ok: true, checkedCount: files.length };
}

/**
 * Enforce strict `Spec-Rev` parity between the Issue body and PR body.
 */
export function evaluateSpecRevParity({ issueBody, prBody } = {}) {
  const issueRes = parseSpecRevStrict(issueBody);
  if (!issueRes.ok) return fail(issueRes.code, `Issue ${issueRes.error}`, { side: 'issue' });
  const prRes = parseSpecRevStrict(prBody);
  if (!prRes.ok) return fail(prRes.code, `PR ${prRes.error}`, { side: 'pr' });
  if (issueRes.revNum !== prRes.revNum) {
    return fail('SPEC_REV_MISMATCH', `Spec-Rev mismatch: Issue has ${issueRes.rev} while PR has ${prRes.rev}`, {
      issueRev: issueRes.rev,
      prRev: prRes.rev,
    });
  }
  return { ok: true, rev: issueRes.rev, revNum: issueRes.revNum };
}

/**
 * Ensure local post-merge sync only runs in a clean primary `main` checkout (never a linked worktree).
 */
export function evaluateLocalMainSyncGuard({
  isGitRepo, gitDirReal, gitCommonDirReal, branch, trackedDirtyLines, inProgressOps,
  originGitHost, expectedGitHost, originRepoSlug, expectedRepo,
} = {}) {
  if (isGitRepo !== true) return fail('NOT_A_GIT_REPO', 'Target directory is not a git repository');
  if (!gitDirReal || !gitCommonDirReal) return fail('GIT_DIR_UNKNOWN', 'Missing gitDirReal or gitCommonDirReal');
  const dirRes = resolveExistingRealPath(gitDirReal);
  const commonRes = resolveExistingRealPath(gitCommonDirReal);
  if (!dirRes.ok || !commonRes.ok) {
    return fail('GIT_DIR_INVALID', `Unable to resolve real git directory path: ${dirRes.error || commonRes.error}`);
  }
  if (dirRes.realPath !== commonRes.realPath) {
    return fail('LINKED_WORKTREE_FORBIDDEN', 'Refusing local plugin sync inside a linked worktree; must run from primary main checkout');
  }
  if (branch !== 'main') return fail('WRONG_BRANCH', `Current branch is "${String(branch || '')}", expected "main"`);
  if (!Number.isInteger(trackedDirtyLines) || trackedDirtyLines !== 0) {
    return fail('DIRTY_WORKING_TREE', `Working tree has ${String(trackedDirtyLines)} disallowed dirty/untracked item(s); expected 0`);
  }
  const ops = Array.isArray(inProgressOps) ? inProgressOps.filter(Boolean) : [];
  if (ops.some((op) => FORBIDDEN_GIT_IN_PROGRESS_OPS.has(String(op).trim())) || ops.length > 0) {
    return fail('GIT_OP_IN_PROGRESS', `Git operation in progress: ${ops.join(', ')}`);
  }
  if (expectedGitHost !== undefined || originGitHost !== undefined) {
    const actualHost = String(originGitHost || '').trim().toLowerCase();
    const wantHost = String(expectedGitHost || '').trim().toLowerCase();
    if (!actualHost || !wantHost || actualHost !== wantHost) {
      return fail('ORIGIN_HOST_MISMATCH', `Origin gitHost "${originGitHost || ''}" does not match expected "${expectedGitHost || ''}"`);
    }
  }
  const actualSlug = String(originRepoSlug || '').trim().toLowerCase();
  const expectedSlug = String(expectedRepo || '').trim().toLowerCase();
  if (!actualSlug || !expectedSlug || actualSlug !== expectedSlug) {
    return fail('ORIGIN_REPO_MISMATCH', `Origin repo "${originRepoSlug || ''}" does not match expected "${expectedRepo || ''}"`);
  }
  return { ok: true };
}

const CHILD_COL_HEADERS = new Set(['子单', '子单号', 'child', 'child issue', 'child_issue', 'sub-issue', 'sub_issue', 'subissue']);
const TABLE_INTERRUPT_RE = /^[ \t]{0,3}(?:#{1,6}(?:[ \t]|$)|(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$|(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)|>|`{3,}|~{3,})/;

function hasUnescapedPipe(str) {
  let escaped = false;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (escaped) {
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === '|') {
      return true;
    }
  }
  return false;
}

function splitMarkdownTableCells(rawLine) {
  let s = String(rawLine || '').trim();
  if (!s || !hasUnescapedPipe(s)) return null;
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) {
    let bsCount = 0;
    for (let i = s.length - 2; i >= 0 && s[i] === '\\'; i -= 1) bsCount += 1;
    if (bsCount % 2 === 0) s = s.slice(0, -1);
  }
  if (!s.trim() && !s.includes('|')) return null;
  const cells = [];
  let current = '';
  let escaped = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (escaped) {
      current += ch === '|' ? '|' : `\\${ch}`;
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (escaped) current += '\\';
  cells.push(current.trim());
  return cells;
}

function isTableDelimiterLine(rawLine, expectedCols) {
  const cells = splitMarkdownTableCells(rawLine);
  if (!cells || cells.length !== expectedCols) return false;
  return cells.every((cell) => /^:?-+:?$/.test(cell));
}

function normalizeTableHeader(raw) {
  return String(raw || '').replace(/[*_`~]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function resolveSubIssueRepo(sub, fallbackRepo = '') {
  if (!sub || typeof sub !== 'object') return fallbackRepo;
  const hasExplicitRepo = Boolean(
    String(sub.repository?.full_name || '').trim() ||
    String(sub.repository_url || '').trim() ||
    String(sub.html_url || '').trim() ||
    String(sub.url || '').trim()
  );
  const fromHelper = extractBlockerRepo(sub, '');
  if (fromHelper) return fromHelper;
  const apiUrl = String(sub.url || '').trim();
  const apiMatch = apiUrl.match(/^https?:\/\/[^/]+\/repos\/([^/]+\/[^/]+)\/(?:issues|pull|pulls)\/\d+/i);
  if (apiMatch) {
    const fromApiUrl = normalizeRepoSlug(apiMatch[1]);
    if (fromApiUrl) return fromApiUrl;
  }
  return hasExplicitRepo ? null : fallbackRepo;
}

function parseChildTableCellRefs(cell, expectedSlugLower) {
  const refs = [];
  let crossRepoRef = '';
  const urlRe = /https?:\/\/[^/\s)>]+\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/(?:issues|pull)\/(\d+)\b/gi;
  const slugRe = /\b([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#(\d+)\b/g;
  const checkQualified = (rawRepo, num) => {
    const norm = normalizeRepoSlug(rawRepo);
    if (!norm || !expectedSlugLower || norm.toLowerCase() !== expectedSlugLower) {
      crossRepoRef = `${norm || rawRepo}#${num}`;
      return false;
    }
    refs.push(num);
    return true;
  };
  for (const m of cell.matchAll(urlRe)) {
    if (!checkQualified(m[1], m[2])) return { ok: false, crossRepoRef };
  }
  for (const m of cell.matchAll(slugRe)) {
    if (!checkQualified(m[1], m[2])) return { ok: false, crossRepoRef };
  }
  for (const m of cell.matchAll(/(?:^|[^A-Za-z0-9_/])#(\d+)\b/g)) {
    refs.push(m[1]);
  }
  return { ok: true, refs };
}

export function extractParentChildNumbers(parentIssue, { repoSlug = '' } = {}) {
  const expectedSlug = normalizeRepoSlug(repoSlug || '');
  const expectedSlugLower = expectedSlug.toLowerCase();
  const seen = new Set();
  const numbers = [];
  const pushNum = (raw, targetSet = seen, targetList = numbers) => {
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n <= 0) return false;
    if (!targetSet.has(n)) {
      targetSet.add(n);
      targetList.push(n);
    }
    return true;
  };

  if (parentIssue?.sub_issues_truncated === true || parentIssue?.sub_issues_summary?.truncated === true) {
    return fail('CHILD_ISSUES_TRUNCATED', 'Native sub_issues list is truncated');
  }

  let summaryTotal = null;
  if (parentIssue?.sub_issues_summary != null) {
    if (typeof parentIssue.sub_issues_summary !== 'object' || Array.isArray(parentIssue.sub_issues_summary)) {
      return fail('UNPARSEABLE_CHILD_ISSUES', 'parentIssue.sub_issues_summary must be an object');
    }
    if (parentIssue.sub_issues_summary.total != null) {
      summaryTotal = Number(parentIssue.sub_issues_summary.total);
      if (!Number.isSafeInteger(summaryTotal) || summaryTotal < 0) {
        return fail('UNPARSEABLE_CHILD_ISSUES', 'parentIssue.sub_issues_summary.total must be a non-negative integer');
      }
    }
  }

  const nativeSeen = new Set();
  if (parentIssue?.sub_issues != null) {
    if (!Array.isArray(parentIssue.sub_issues)) return fail('UNPARSEABLE_CHILD_ISSUES', 'parentIssue.sub_issues must be an array');
    for (const sub of parentIssue.sub_issues) {
      const rawNum = typeof sub === 'number' ? sub : sub?.number;
      if (!Number.isSafeInteger(Number(rawNum)) || Number(rawNum) <= 0) {
        return fail('UNPARSEABLE_CHILD_ISSUES', 'Invalid entry in parentIssue.sub_issues');
      }
      const subRepo = resolveSubIssueRepo(sub, expectedSlug);
      if (subRepo === null) {
        return fail('CROSS_REPO_CHILD_UNSUPPORTED', `Unable to verify repository identity for native sub_issue #${rawNum}`);
      }
      if (subRepo && expectedSlugLower && subRepo.toLowerCase() !== expectedSlugLower) {
        return fail('CROSS_REPO_CHILD_UNSUPPORTED', `Native sub_issue ${subRepo}#${rawNum} belongs to another repository`);
      }
      if (!expectedSlugLower && subRepo) {
        return fail('CROSS_REPO_CHILD_UNSUPPORTED', `Native sub_issue ${subRepo}#${rawNum} requires repoSlug verification`);
      }
      const nativeKey = `${(subRepo || expectedSlugLower || '').toLowerCase()}#${Number(rawNum)}`;
      nativeSeen.add(nativeKey);
      pushNum(rawNum);
    }
  }

  if (summaryTotal !== null && summaryTotal > nativeSeen.size) {
    return fail(
      'CHILD_ISSUES_TRUNCATED',
      `Native sub_issues list is incomplete (${nativeSeen.size} unique of ${summaryTotal} expected)`
    );
  }

  const lines = stripMarkdownForMarkers(parentIssue?.body || '').split('\n');
  for (let i = 0; i + 1 < lines.length; i += 1) {
    const headers = splitMarkdownTableCells(lines[i]);
    if (!headers || !isTableDelimiterLine(lines[i + 1], headers.length)) continue;
    const childCols = headers.reduce((acc, h, idx) => (CHILD_COL_HEADERS.has(normalizeTableHeader(h)) ? [...acc, idx] : acc), []);
    let rowIdx = i + 2;
    while (rowIdx < lines.length) {
      const rawRow = lines[rowIdx];
      if (!rawRow.trim() || TABLE_INTERRUPT_RE.test(rawRow)) break;
      if (childCols.length > 1) return fail('UNPARSEABLE_CHILD_ISSUES', 'Ambiguous child-issue columns in tracking table');
      if (childCols.length === 1) {
        const cells = splitMarkdownTableCells(rawRow);
        if (!cells || cells.length !== headers.length || childCols[0] >= cells.length) {
          return fail('UNPARSEABLE_CHILD_ISSUES', `Malformed row in child tracking table: ${rawRow.trim()}`);
        }
        const cell = cells[childCols[0]];
        const parsedCell = parseChildTableCellRefs(cell, expectedSlugLower);
        if (!parsedCell.ok) {
          return fail('CROSS_REPO_CHILD_UNSUPPORTED', `Parent tracking table references cross-repo child ${parsedCell.crossRepoRef}`);
        }
        if (parsedCell.refs.length === 0) {
          return fail('UNPARSEABLE_CHILD_ISSUES', `Unparseable child issue cell "${cell}" in tracking table`);
        }
        for (const numStr of parsedCell.refs) {
          if (!pushNum(numStr)) return fail('UNPARSEABLE_CHILD_ISSUES', `Invalid child issue number "#${numStr}"`);
        }
      }
      rowIdx += 1;
    }
    i = rowIdx - 1;
  }
  return { ok: true, numbers };
}

/**
 * Validate whether an open tracking parent issue can be closed after all child slices are done.
 */
export function evaluateParentClose({ parentIssue, childStatuses, childApiError, repoSlug = '' } = {}) {
  if (childApiError) return fail('CHILD_API_ERROR', `Failed to fetch child issue status: ${childApiError?.message || String(childApiError)}`);
  if (!parentIssue || String(parentIssue.state || '').toLowerCase() !== 'open') {
    return fail('PARENT_NOT_OPEN', `Parent issue state is ${String(parentIssue?.state || 'unknown')}, expected open`);
  }
  if (!stripMarkdownCodeRegionsStrict(parentIssue.body || '').includes('跟踪态')) {
    return fail('PARENT_NOT_TRACKING', 'Parent issue body does not contain "跟踪态" marker');
  }
  const extracted = extractParentChildNumbers(parentIssue, { repoSlug });
  if (!extracted.ok) return extracted;
  const childNumbers = extracted.numbers;
  if (childNumbers.length === 0) return fail('NO_CHILD_ISSUES', 'No child issues found in tracking table or native sub_issues');
  if (!Array.isArray(childStatuses)) return fail('INVALID_CHILD_STATUSES', 'childStatuses must be an array');

  const statusMap = new Map();
  for (const child of childStatuses) {
    if (!child || typeof child !== 'object' || !Number.isSafeInteger(Number(child.number)) || Number(child.number) <= 0) {
      return fail('INVALID_CHILD_STATUSES', 'Invalid entry in childStatuses');
    }
    statusMap.set(Number(child.number), child);
  }
  const pendingChildren = childNumbers.filter((num) => {
    const child = statusMap.get(num);
    if (!child) return true;
    return String(child.state || '').toLowerCase() !== 'closed' && !extractLabelNames(child.labels).includes('stage:done');
  });
  if (pendingChildren.length > 0) {
    return fail('CHILD_ISSUES_INCOMPLETE', `Incomplete child issue(s): ${pendingChildren.map((n) => `#${n}`).join(', ')}`, { pendingChildren });
  }
  return { ok: true, childNumbers };
}
