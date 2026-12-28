import { stripMarkdownCodeRegions } from '../../factory-protocol-markdown.mjs';
import { resolveScopeComponents } from '../../scope-key.mjs';
import { extractLinkedIssueNumbers } from './anchoring.mjs';

const APPROVED_MARKER_RE = /<!--\s*gtd:approved(?:\s+([\s\S]*?))?\s*-->/gi;

function isRevokedApprovalPayload(payloadRaw) {
  const clean = String(payloadRaw || '').trim();
  if (!clean) return false;
  try {
    const parsed = JSON.parse(clean);
    return Boolean(
      parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        String(parsed.status || '').trim().toLowerCase() === 'revoked'
    );
  } catch {
    return false;
  }
}

function applyApprovedMarkersFromText(rawText, initialApproved) {
  const cleaned = stripMarkdownCodeRegions(String(rawText || ''));
  if (!cleaned) return initialApproved;
  let approved = initialApproved;
  for (const match of cleaned.matchAll(APPROVED_MARKER_RE)) {
    approved = !isRevokedApprovalPayload(match[1]);
  }
  return approved;
}

/**
 * Return true when an Issue or PR carries an active, non-code-region
 * `<!-- gtd:approved ... -->` marker that has not been revoked.
 */
export function hasApprovedHumanGateMarker(item, events = []) {
  let approved = applyApprovedMarkersFromText(item?.body || '', false);
  for (const ev of Array.isArray(events) ? events : []) {
    const body = typeof ev === 'string' ? ev : ev?.body || '';
    approved = applyApprovedMarkersFromText(body, approved);
  }
  return approved;
}

/**
 * Return true when the PR itself is merged, or an Issue has at least one merged
 * linked PR and zero open unmerged linked PRs in the same scope.
 */
export function hasMergedLinkedPrState(item, { allRepoItems = [], scopeKey = '' } = {}) {
  if (!item) return false;
  if (item.kind === 'pr') {
    return Boolean(item.is_merged);
  }

  const issueNum = Number(item.number || 0);
  if (!Number.isSafeInteger(issueNum) || issueNum <= 0) {
    return false;
  }

  const targetScopeKey = String(
    scopeKey ||
      item.scope_key ||
      item.scopeKey ||
      (item.repo ? resolveScopeComponents(item)?.scopeKey : '') ||
      ''
  ).trim();

  let hasMergedLinkedPr = false;
  for (const candidate of Array.isArray(allRepoItems) ? allRepoItems : []) {
    if (!candidate || candidate.kind !== 'pr') continue;

    const candidateScopeKey =
      candidate.scope_key || candidate.scopeKey || candidate.repo
        ? resolveScopeComponents(candidate)?.scopeKey ||
          String(candidate.scope_key || candidate.scopeKey || '').trim()
        : targetScopeKey;
    if (targetScopeKey && candidateScopeKey && candidateScopeKey !== targetScopeKey) {
      continue;
    }

    const linkedNums = extractLinkedIssueNumbers(candidate);
    if (!linkedNums.includes(issueNum)) {
      continue;
    }

    if (candidate.is_merged) {
      hasMergedLinkedPr = true;
      continue;
    }

    const state = String(candidate.state || 'open').trim().toLowerCase();
    if (state !== 'closed') {
      return false;
    }
  }

  return hasMergedLinkedPr;
}

/**
 * Evaluate whether a `stage:human-gate` escalation card should be suppressed
 * because the task is already explicitly approved or its PRs are all merged.
 */
export function evaluateHumanGateSuppression({
  item,
  events = [],
  allRepoItems = [],
  scopeKey = '',
} = {}) {
  if (hasApprovedHumanGateMarker(item, events)) {
    return { suppressed: true, reason: 'approved_marker' };
  }
  if (hasMergedLinkedPrState(item, { allRepoItems, scopeKey })) {
    return {
      suppressed: true,
      reason: item?.kind === 'pr' ? 'merged_pr' : 'linked_prs_merged',
    };
  }
  return { suppressed: false, reason: '' };
}
