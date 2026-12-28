import { stripMarkdownCodeRegionsStrict } from '../../factory-protocol-markdown.mjs';
import { resolveScopeComponents } from '../../scope-key.mjs';
import { extractLinkedIssueNumbers } from './anchoring.mjs';

export const HUMAN_GATE_SUPPRESSED_RULE_KEY = 'escalation:stage:human-gate:suppressed';
const APPROVED_MARKER_RE = /<!--\s*gtd:approved(?:\s+([\s\S]*?))?\s*-->/gi;
const VALID_REVIEW_STATES = new Set(['APPROVED', 'COMMENTED', 'CHANGES_REQUESTED']);

function isEligibleApprovalEvent(ev) {
  if (typeof ev === 'string') return true;
  if (!ev || typeof ev !== 'object') return false;
  const eventType = String(ev.event_type || 'comment').trim().toLowerCase();
  if (eventType === 'comment') return true;
  if (eventType === 'review') {
    const reviewState = String(ev.review_state || '').trim().toUpperCase();
    return VALID_REVIEW_STATES.has(reviewState);
  }
  return false;
}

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
  const cleaned = stripMarkdownCodeRegionsStrict(String(rawText || ''));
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
    if (!isEligibleApprovalEvent(ev)) continue;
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

function resolveCompleteEventsForHumanGate(db, scopeKey, number, fallbackEvents = []) {
  const dbEvents =
    typeof db?.listRepoEvents === 'function'
      ? db.listRepoEvents(scopeKey, number, { limit: null })
      : null;
  if (Array.isArray(dbEvents) && dbEvents.length > 0) {
    return dbEvents;
  }
  return Array.isArray(fallbackEvents) ? fallbackEvents : [];
}

function resolveCompletePrsForScope(db, scopeKey, fallbackItems = [], cache = null) {
  if (cache?.has(scopeKey)) {
    return cache.get(scopeKey);
  }
  const dbPrs =
    typeof db?.listRepoItems === 'function'
      ? db.listRepoItems({ scopeKey, kind: 'pr', limit: null })
      : [];
  const mergedByKey = new Map();
  const addCandidate = (candidate) => {
    if (!candidate || candidate.kind !== 'pr') return;
    const cNum = Number(candidate.number || 0);
    if (!Number.isSafeInteger(cNum) || cNum <= 0) return;
    const cScope =
      candidate.scope_key || candidate.scopeKey || candidate.repo
        ? resolveScopeComponents(candidate)?.scopeKey ||
          String(candidate.scope_key || candidate.scopeKey || '').trim()
        : scopeKey;
    mergedByKey.set(`${cScope || scopeKey}#${cNum}`, candidate);
  };
  for (const pr of Array.isArray(dbPrs) ? dbPrs : []) {
    addCandidate(pr);
  }
  for (const it of Array.isArray(fallbackItems) ? fallbackItems : []) {
    addCandidate(it);
  }
  const list = Array.from(mergedByKey.values());
  cache?.set(scopeKey, list);
  return list;
}

/**
 * Clear the auxiliary suppressed marker epoch when exiting `stage:human-gate` or after a real push.
 */
export function clearHumanGateSuppressedEpoch(
  db,
  subscriptionId,
  itemScope,
  number,
  nowMs = Date.now(),
  epochOverride = null
) {
  if (!db || typeof db.getLabelEpoch !== 'function' || typeof db.setLabelEpoch !== 'function') {
    return;
  }
  const scopeKey = itemScope?.scopeKey || '';
  const prev = db.getLabelEpoch(subscriptionId, scopeKey, number, HUMAN_GATE_SUPPRESSED_RULE_KEY);
  if (prev?.is_active || epochOverride !== null) {
    const nextEpoch = epochOverride !== null ? Number(epochOverride) : Number(prev?.epoch || 0);
    if (prev?.is_active || Number(prev?.epoch || 0) !== nextEpoch) {
      db.setLabelEpoch(
        subscriptionId,
        itemScope,
        number,
        HUMAN_GATE_SUPPRESSED_RULE_KEY,
        { isActive: false, epoch: nextEpoch },
        nowMs
      );
    }
  }
}

/**
 * Decide whether an eligible `stage:human-gate` item should be skipped, suppressed, or pushed,
 * re-evaluating previously suppressed items so revoked approvals or newly opened PRs trigger once.
 */
export function evaluateHumanGateEscalationState({
  db,
  subId,
  itemScope,
  item,
  items = [],
  fallbackEvents = [],
  prevEpoch,
  nowMs = Date.now(),
  prsByScopeCache = null,
} = {}) {
  const scopeKey = itemScope?.scopeKey || '';
  const num = Number(item?.number || 0);
  const suppressedPrev = db.getLabelEpoch(subId, scopeKey, num, HUMAN_GATE_SUPPRESSED_RULE_KEY);
  const wasSuppressedInEpoch = Boolean(
    prevEpoch?.is_active &&
      suppressedPrev?.is_active &&
      Number(suppressedPrev.epoch || 0) === Number(prevEpoch.epoch || 0)
  );

  if (prevEpoch?.is_active && !wasSuppressedInEpoch) {
    return { action: 'skip', wasSuppressedInEpoch: false };
  }

  const fullEvents = resolveCompleteEventsForHumanGate(db, scopeKey, num, fallbackEvents);
  const allScopeItems =
    item?.kind === 'issue'
      ? resolveCompletePrsForScope(db, scopeKey, items, prsByScopeCache)
      : items;

  const suppression = evaluateHumanGateSuppression({
    item,
    events: fullEvents,
    allRepoItems: allScopeItems,
    scopeKey,
  });

  if (suppression.suppressed) {
    if (!wasSuppressedInEpoch) {
      const nextEpoch = Number(prevEpoch?.epoch || 0) + 1;
      db.setLabelEpoch(
        subId,
        itemScope,
        num,
        'escalation:stage:human-gate',
        { isActive: true, epoch: nextEpoch },
        nowMs
      );
      db.setLabelEpoch(
        subId,
        itemScope,
        num,
        HUMAN_GATE_SUPPRESSED_RULE_KEY,
        { isActive: true, epoch: nextEpoch },
        nowMs
      );
    }
    return {
      action: 'skip',
      wasSuppressedInEpoch: true,
      reason: suppression.reason,
    };
  }

  const nextEpoch = wasSuppressedInEpoch
    ? Math.max(1, Number(prevEpoch?.epoch || 1))
    : Number(prevEpoch?.epoch || 0) + 1;

  return {
    action: 'send',
    nextEpoch,
    wasSuppressedInEpoch,
    events: fullEvents,
  };
}
