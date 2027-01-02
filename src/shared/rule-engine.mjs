import {
  normalizeLabels,
  parseWakeMarkers,
  PRIORITY_ORDER,
} from './factory-protocol.mjs';
import { normalizeRepoSlug, resolveScopeComponents } from './scope-key.mjs';
import {
  WATCHDOG_RETRY_EPOCH_KEY,
  WATCHDOG_STALE_RETRY_EPOCH_KEY,
  computeEffectiveReworkCount,
  getWatchdogRetryCount,
} from './rework-watchdog.mjs';

function resolveRuleScope(item, subscription = null) {
  return (
    resolveScopeComponents(
      typeof item === 'object' && (item?.scope_key || item?.scopeKey) ? item : null
    ) ||
    resolveScopeComponents(subscription) ||
    resolveScopeComponents(typeof item === 'object' ? item : { repo: item })
  );
}

export const DEFAULT_MAX_REWORK = 3;
export const DEFAULT_MAX_REWORK_ROLES = new Set(['worker', 'judge', 'sensor']);

/**
 * Resolve effective maxRework limit for a subscription:
 * - `control` is never circuit-broken by rework count (returns null)
 * - `subscription.rules?.maxRework` positive integer overrides default
 * - `worker` / `judge` / `sensor` default to DEFAULT_MAX_REWORK (3)
 */
export function resolveSubscriptionMaxRework(subscription) {
  const role = String(subscription?.role || '').trim().toLowerCase();
  if (role === 'control') {
    return null;
  }
  const raw = subscription?.rules?.maxRework;
  if (raw !== undefined && raw !== null && raw !== '') {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  if (DEFAULT_MAX_REWORK_ROLES.has(role)) {
    return DEFAULT_MAX_REWORK;
  }
  return null;
}

/**
 * Persist circuit-breaker activation in label_epochs (is_active=1) and dispatch_log (status='circuit_broken').
 * Returns `{ claimed: boolean }` where `claimed` is true on first recording of `eventKey`.
 */
export function recordReworkCircuitBreak(
  db,
  subscription,
  item,
  { epoch, reworkCount, maxRework, eventKey },
  nowMs = Date.now()
) {
  const nextEpoch = Number(epoch || 0);
  const subId = subscription.id;
  const scope = resolveRuleScope(item, subscription);
  const scopeKey = scope?.scopeKey || '';
  const number = Number(item.number);

  db.setLabelEpoch(
    subId,
    scope,
    number,
    'stage_rule',
    { isActive: true, epoch: nextEpoch },
    nowMs
  );

  let claimed = false;
  if (typeof db.claimDispatchEvent === 'function' && typeof db.updateDispatchStatus === 'function') {
    const detail = `返工轮次达到上限 (${reworkCount}/${maxRework})，触发 maxRework 硬熔断`;
    claimed = db.claimDispatchEvent({
      eventKey,
      subscriptionId: subId,
      scopeKey,
      gitHost: scope.gitHost,
      accountId: scope.accountId,
      repo: scope.repo,
      number,
      unit: String(subscription.unit || ''),
      slot: 'default',
      routeMode: String(subscription.routeMode || ''),
      ruleReason: 'rework_limit_exceeded',
      modelRequested: String(subscription.model || 'inherit'),
      promptPreview: detail,
      nowMs,
    });
    const existing = claimed || (typeof db.getDispatchByEventKey === 'function' && db.getDispatchByEventKey(eventKey));
    if (existing) {
      db.updateDispatchStatus(
        eventKey,
        'circuit_broken',
        {
          detail,
          nextRetryAt: 0,
          promptPreview: detail,
        },
        nowMs
      );
    }
  }

  return { claimed };
}

/**
 * Reset rework baseline for a subscription+item while keeping `stage_rule.epoch` monotonic
 * so resumed dispatches get fresh `eventKey`s without colliding with prior dispatch_log rows.
 */
export function resetReworkCounter(
  db,
  { subscriptionId, scopeKey = '', repo = '', number, nowMs = Date.now() } = {}
) {
  const scope = resolveScopeComponents({ ...(scopeKey ? { scopeKey } : {}), ...(repo ? { repo } : {}) });
  const prev = db.getLabelEpoch(subscriptionId, scope, number, 'stage_rule');
  const currentEpoch = Number(prev?.epoch || 0);
  db.setLabelEpoch(
    subscriptionId,
    scope,
    number,
    'stage_rule',
    { isActive: false, epoch: currentEpoch },
    nowMs
  );
  db.setLabelEpoch(
    subscriptionId,
    scope,
    number,
    'stage_rule_rework_base',
    { isActive: false, epoch: currentEpoch },
    nowMs
  );
  db.setLabelEpoch(
    subscriptionId,
    scope,
    number,
    'circuit_break_blocked',
    { isActive: false, epoch: currentEpoch },
    nowMs
  );
  db.setLabelEpoch(
    subscriptionId,
    scope,
    number,
    WATCHDOG_RETRY_EPOCH_KEY,
    { isActive: false, epoch: 0 },
    nowMs
  );
  db.setLabelEpoch(
    subscriptionId,
    scope,
    number,
    WATCHDOG_STALE_RETRY_EPOCH_KEY,
    { isActive: false, epoch: 0 },
    nowMs
  );
  db.supersedeLeaseWatchdog?.({ scopeKey: scope.scopeKey, number: Number(number), subscriptionId }, nowMs);
  return {
    subscriptionId,
    scopeKey: scope.scopeKey,
    repo: scope.repo,
    number: Number(number),
    resetBaselineEpoch: currentEpoch,
  };
}

/**
 * Extract deduplicated, lowercase GitHub assignee logins from an item.
 */
export function normalizeItemAssignees(item) {
  let raw = item?.assignees;
  if (raw === undefined && typeof item?.assignees_json === 'string') {
    try {
      raw = JSON.parse(item.assignees_json);
    } catch {
      raw = [];
    }
  }
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    const login = String(typeof entry === 'string' ? entry : entry?.login || '')
      .trim()
      .replace(/^@+/, '')
      .toLowerCase();
    if (!login || seen.has(login)) continue;
    seen.add(login);
    out.push(login);
  }
  return out;
}

/**
 * Evaluate optional territory sharding filter (`rules.assignees` and `rules.unassignedOnly`).
 * Union semantics when both are set: matches unassigned items OR items intersecting `rules.assignees`.
 */
export function matchesAssigneeRule(item, rules = {}) {
  const rawAssignees = Array.isArray(rules?.assignees) ? rules.assignees : [];
  const assignees = [];
  const seen = new Set();
  for (const a of rawAssignees) {
    const clean = String(a || '').trim().replace(/^@+/, '').toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    assignees.push(clean);
  }
  const unassignedOnly = Boolean(rules?.unassignedOnly);
  if (assignees.length === 0 && !unassignedOnly) {
    return true;
  }
  const itemAssignees = normalizeItemAssignees(item);
  if (itemAssignees.length === 0) {
    return unassignedOnly;
  }
  if (assignees.length === 0) {
    return false;
  }
  const allowed = new Set(assignees);
  return itemAssignees.some((login) => allowed.has(login));
}

/**
 * Evaluate compound label + kind + assignee territory matcher for a subscription against an item.
 */
export function matchesLabelCompoundRule(item, rules = {}) {
  if (!item || item.state !== 'open') {
    return false;
  }

  const itemKinds = Array.isArray(rules.itemKinds) && rules.itemKinds.length > 0
    ? rules.itemKinds
    : ['issue'];
  const kind = item.kind === 'pr' ? 'pr' : 'issue';
  if (!itemKinds.includes(kind)) {
    return false;
  }

  if (!matchesAssigneeRule(item, rules)) {
    return false;
  }

  const labels = normalizeLabels(item.labels ?? item.labels_json);
  const labelSet = new Set(labels);

  const excludeLabels = Array.isArray(rules.excludeLabels) ? rules.excludeLabels : [];
  for (const ex of excludeLabels) {
    if (labelSet.has(ex)) {
      return false;
    }
  }

  const allLabels = Array.isArray(rules.allLabels) ? rules.allLabels : [];
  const anyLabels = Array.isArray(rules.anyLabels) ? rules.anyLabels : [];

  if (allLabels.length === 0 && anyLabels.length === 0) {
    return Boolean(rules.matchAllOpen);
  }

  for (const req of allLabels) {
    if (!labelSet.has(req)) {
      return false;
    }
  }

  if (anyLabels.length > 0) {
    if (!anyLabels.some((opt) => labelSet.has(opt))) {
      return false;
    }
  }

  return true;
}

/**
 * Stateful label epoch evaluation:
 * Handles enter (is_active 0 -> 1, epoch=1), exit (1 -> 0), rework re-entry (0 -> 1, epoch=2),
 * and fail-closed maxRework circuit breaker when reworkCount > maxRework.
 *
 * Trade-off (Non-Goal per #476 r3): relies on polling snapshot diffing (`is_active` 0 <-> 1).
 * If a full round-trip (e.g. `stage:work -> stage:judge -> stage:work`) completes within a single
 * polling interval, snapshots cannot observe that intermediate flip without timeline replay.
 */
export function evaluateLabelTransition(
  db,
  subscription,
  item,
  nowMs = Date.now(),
  { commitEnter = true } = {}
) {
  const matches = matchesLabelCompoundRule(item, subscription.rules);
  const scope = resolveRuleScope(item, subscription);
  const scopeKey = scope?.scopeKey || '';
  const prev = db.getLabelEpoch(subscription.id, scope, item.number, 'stage_rule');
  const prevActive = Boolean(prev.is_active);
  const prevEpoch = Number(prev.epoch || 0);

  if (matches && !prevActive) {
    const nextEpoch = prevEpoch + 1;
    const baseRow = db.getLabelEpoch(
      subscription.id,
      scope,
      item.number,
      'stage_rule_rework_base'
    );
    const baseEpoch = Number(baseRow?.epoch || 0);
    const watchdogRetries = getWatchdogRetryCount(db, subscription.id, scope, item.number);
    const { reworkCount } = computeEffectiveReworkCount({
      nextEpoch,
      baseEpoch,
      watchdogRetries,
    });
    const maxRework = resolveSubscriptionMaxRework(subscription);
    const eventKey = `rule:${subscription.id}:${scopeKey}#${item.number}:e${nextEpoch}`;

    if (maxRework !== null && reworkCount > maxRework) {
      if (commitEnter) {
        recordReworkCircuitBreak(
          db,
          subscription,
          item,
          { epoch: nextEpoch, reworkCount, maxRework, eventKey },
          nowMs
        );
      }
      return {
        triggered: false,
        circuitBroken: true,
        exited: false,
        epoch: nextEpoch,
        reworkCount,
        maxRework,
        reason: 'rework_limit_exceeded',
        eventKey,
      };
    }

    if (commitEnter) {
      db.setLabelEpoch(
        subscription.id,
        scope,
        item.number,
        'stage_rule',
        { isActive: true, epoch: nextEpoch },
        nowMs
      );
    }
    return {
      triggered: true,
      circuitBroken: false,
      exited: false,
      epoch: nextEpoch,
      reworkCount,
      maxRework,
      reason: prevEpoch > 0 ? 'stage_reentry' : 'stage_enter',
      eventKey,
    };
  }

  if (!matches && prevActive) {
    db.setLabelEpoch(
      subscription.id,
      scope,
      item.number,
      'stage_rule',
      { isActive: false, epoch: prevEpoch },
      nowMs
    );
    return {
      triggered: false,
      circuitBroken: false,
      exited: true,
      epoch: prevEpoch,
      reason: 'stage_exit',
      eventKey: '',
    };
  }

  return {
    triggered: false,
    circuitBroken: false,
    exited: false,
    epoch: prevEpoch,
    active: matches,
    reason: matches ? 'still_active' : 'inactive',
    eventKey: matches ? `rule:${subscription.id}:${scopeKey}#${item.number}:e${Math.max(1, prevEpoch)}` : '',
  };
}

function isSelfAuthoredUnitLoop(event, subscription) {
  const unit = String(subscription?.unit || '').trim();
  const body = String(event?.body || '').trim();
  if (!unit || !body) return false;
  // Detect self-signed comment prefix e.g. "【Worker】..." or "【Worker-A】..."
  const prefixMatch = body.match(/^(?:<!--[\s\S]*?-->\s*)*【([^】]+)】/);
  if (prefixMatch) {
    const speaker = prefixMatch[1].trim().toLowerCase();
    const myUnit = unit.toLowerCase();
    if (speaker === myUnit || (myUnit === 'worker' && speaker.startsWith('worker-'))) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluate explicit `<!-- wake:<agentId>:<delivery> -->` and optional @mention triggers
 * across timeline events for an open item, respecting single-account `allowSelfWakeMarkers`
 * while preventing self-loop triggers.
 */
export function evaluateEventTriggers(
  subscription,
  item,
  events = [],
  { selfLogin = '', minCreatedAtMs = 0 } = {}
) {
  if (!item || item.state !== 'open') return [];
  const itemKinds = Array.isArray(subscription.rules?.itemKinds) && subscription.rules.itemKinds.length > 0
    ? subscription.rules.itemKinds
    : ['issue'];
  const kind = item.kind === 'pr' ? 'pr' : 'issue';
  if (!itemKinds.includes(kind)) return [];

  if (!matchesAssigneeRule(item, subscription.rules)) return [];

  const labels = new Set(normalizeLabels(item.labels ?? item.labels_json));
  for (const ex of subscription.rules?.excludeLabels || []) {
    if (labels.has(ex)) return [];
  }

  const watchAgentIds = new Set(
    (subscription.rules?.wakeAgentIds || []).map((s) => String(s).toLowerCase())
  );
  const watchMentions = new Set(
    (subscription.rules?.watchMentions || []).map((s) => String(s).toLowerCase())
  );
  const allowSelfWakeMarkers = subscription.rules?.allowSelfWakeMarkers !== false;
  const selfLoginSet = new Set(
    (Array.isArray(selfLogin) ? selfLogin : [selfLogin])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const myUnitLower = String(subscription.unit || '').trim().toLowerCase();

  const triggers = [];
  const minCreatedAt = Number(minCreatedAtMs || 0);

  for (const ev of events) {
    const evCreatedAtMs = Number(ev?.created_at_ms || 0);
    if (minCreatedAt > 0 && evCreatedAtMs <= minCreatedAt) {
      continue;
    }
    const body = String(ev?.body || '');
    if (!body) continue;
    const authorLower = String(ev?.author_login || '').trim().toLowerCase();
    const isSelfAuthor = Boolean(authorLower && selfLoginSet.has(authorLower));

    // 1. Explicit HTML wake markers
    const markers = parseWakeMarkers(body);
    for (const marker of markers) {
      if (!watchAgentIds.has(marker.agentId)) continue;
      if (isSelfAuthor) {
        if (!allowSelfWakeMarkers) continue;
        if (marker.fromUnit && marker.fromUnit.toLowerCase() === myUnitLower) continue;
        if (isSelfAuthoredUnitLoop(ev, subscription)) continue;
      }
      const wakeScopeKey = resolveRuleScope(item, subscription)?.scopeKey || item.repo;
      triggers.push({
        kind: 'wake_marker',
        eventUid: ev.event_uid,
        agentId: marker.agentId,
        delivery: marker.delivery,
        authorLogin: ev.author_login || '',
        createdAtMs: evCreatedAtMs,
        eventKey: `wake:${subscription.id}:${wakeScopeKey}#${item.number}:${ev.event_uid}:${marker.agentId}:${marker.delivery}`,
        summary: body.replace(/<!--[\s\S]*?-->/g, '').trim().slice(0, 240),
      });
    }

    // 2. Optional @handle mentions (always skip self-authored)
    if (watchMentions.size > 0 && !isSelfAuthor) {
      const wakeScopeKey = resolveRuleScope(item, subscription)?.scopeKey || item.repo;
      const mentionMatches = body.matchAll(/(?:^|[^a-zA-Z0-9_-])@([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)/g);
      for (const m of mentionMatches) {
        const handle = String(m[1] || '').toLowerCase();
        if (!watchMentions.has(handle)) continue;
        triggers.push({
          kind: 'mention',
          eventUid: ev.event_uid,
          mentionHandle: handle,
          authorLogin: ev.author_login || '',
          createdAtMs: evCreatedAtMs,
          eventKey: `mention:${subscription.id}:${wakeScopeKey}#${item.number}:${ev.event_uid}:${handle}`,
          summary: body.replace(/<!--[\s\S]*?-->/g, '').trim().slice(0, 240),
        });
      }
    }
  }

  return triggers;
}

export function isStageOwningSubscription(subscription) {
  const rules = subscription?.rules || {};
  return (Array.isArray(rules.allLabels) && rules.allLabels.length > 0) ||
    (Array.isArray(rules.anyLabels) && rules.anyLabels.length > 0);
}

export function isInvalidWakeDeliveryToken(delivery) {
  const clean = String(delivery || '').trim();
  return !clean || /^\.+$/.test(clean) || clean.includes('..');
}

export function parseWakeDispatchRow(row, events = []) {
  const eventKey = String(row?.event_key || '').trim();
  const reason = String(row?.rule_reason || '').trim();
  const isWakeKey = eventKey.startsWith('wake:');
  const reasonMatch = reason.match(/^wake:([a-zA-Z0-9_-]+):(.+)$/i);
  if (!isWakeKey && !reasonMatch) return null;

  let agentId = reasonMatch ? reasonMatch[1].toLowerCase() : '';
  let delivery = reasonMatch ? reasonMatch[2].trim() : '';
  let eventUid = '';

  if (isWakeKey) {
    const anchor = `#${Number(row?.number || 0)}:`;
    const anchorIdx = eventKey.indexOf(anchor);
    const slot = String(row?.slot || '').trim();
    if (agentId && delivery) {
      const tail = `:${agentId}:${delivery}`;
      const slotTail = slot ? `${tail}:${slot}` : '';
      const withoutTail =
        slotTail && eventKey.endsWith(slotTail)
          ? eventKey.slice(0, -slotTail.length)
          : eventKey.endsWith(tail) ? eventKey.slice(0, -tail.length) : '';
      if (withoutTail && anchorIdx >= 0 && withoutTail.length > anchorIdx + anchor.length) {
        eventUid = withoutTail.slice(anchorIdx + anchor.length);
      }
    } else if (anchorIdx >= 0) {
      let tailPart = eventKey.slice(anchorIdx + anchor.length);
      if (slot && tailPart.endsWith(`:${slot}`)) {
        const candidate = tailPart.slice(0, -(slot.length + 1));
        if (slot !== 'default' || candidate.split(':').length >= 3) tailPart = candidate;
      }
      const parts = tailPart.split(':');
      if (parts.length >= 3) {
        delivery = parts.pop() || '';
        agentId = (parts.pop() || '').toLowerCase();
        eventUid = parts.join(':');
      }
    }
  }

  if (!agentId || !delivery) return null;
  const sourceEvent = eventUid && Array.isArray(events)
    ? events.find((e) => String(e?.event_uid || '') === eventUid) || null
    : null;
  return { agentId, delivery, eventUid, sourceEvent };
}

export function evaluateExistingWakeDispatchPolicy({ db, subscription, item, scopeKey, row, events = [] }) {
  const parsed = parseWakeDispatchRow(row, events);
  if (!parsed) return { suppress: false, defer: false };

  const { agentId, delivery, sourceEvent } = parsed;
  if (isInvalidWakeDeliveryToken(delivery)) {
    return { suppress: true, defer: false, reason: 'invalid_wake_delivery', detail: `invalid_wake_delivery: wake_marker (${agentId}:${delivery}) rejected` };
  }
  if (sourceEvent) {
    const stillPresent = parseWakeMarkers(String(sourceEvent.body || ''))
      .some((m) => m.agentId === agentId && m.delivery === delivery);
    if (!stillPresent) {
      return { suppress: true, defer: false, reason: 'superseded_by_strict_wake_parse', detail: `superseded_by_strict_wake_parse: wake_marker (${agentId}:${delivery}) stripped by strict parser` };
    }
  }
  const subRole = String(subscription?.role || '').trim().toLowerCase();
  if (isStageOwningSubscription(subscription) && subRole !== 'control') {
    const matchesStageRule = matchesLabelCompoundRule(item, subscription.rules);
    const stageRuleRow = db?.getLabelEpoch?.(subscription.id, scopeKey, item.number, 'stage_rule');
    const stageRuleEpoch = Number(stageRuleRow?.epoch || 0);
    const stageRuleActive = Boolean(stageRuleRow?.is_active);
    if (delivery === 'rework' && stageRuleEpoch > 0) {
      return { suppress: true, defer: false, reason: 'superseded_by_stage_rule', detail: `superseded_by_stage_rule: wake_marker (${agentId}:${delivery}) suppressed by stage_rule` };
    }
    if (matchesStageRule && !stageRuleActive) {
      return {
        suppress: false,
        defer: true,
        reason: 'awaiting_stage_commit',
        detail: `awaiting_stage_commit: wake_marker (${agentId}:${delivery}) deferred until stage_rule commits or exits`,
      };
    }
  }
  return { suppress: false, defer: false };
}

const WORKER_WAKE_AGENT_IDS = new Set(['worker', 'coder']);

function normalizeSubscriptionItemKinds(rawKinds) {
  return Array.isArray(rawKinds) && rawKinds.length > 0 ? rawKinds : ['issue'];
}

function isSelfAuthoredWorkerWakeEvent(ev, marker) {
  const fromUnit = String(marker?.fromUnit || '').trim().toLowerCase();
  if (fromUnit === 'worker' || fromUnit.startsWith('worker-') || fromUnit === 'coder') {
    return true;
  }
  const body = String(ev?.body || '').trim();
  const prefixMatch = body.match(/^(?:<!--[\s\S]*?-->\s*)*【([^】]+)】/);
  if (prefixMatch) {
    const speaker = prefixMatch[1].trim().toLowerCase();
    if (speaker === 'worker' || speaker.startsWith('worker-') || speaker === 'coder') {
      return true;
    }
  }
  return false;
}

/**
 * Detect misplaced workflow signals on an open PR (`stage:work` label or unconsumed
 * `<!-- wake:worker:... -->` / `<!-- wake:coder:... -->` markers) when no enabled
 * subscription handles that signal for `itemKinds` containing `'pr'`.
 */
export function detectMisplacedPrWorkSignals(
  item,
  events = [],
  subscriptions = [],
  { isWakeConsumed = null } = {}
) {
  if (!item || item.state !== 'open' || item.kind !== 'pr') {
    return null;
  }

  const repo = String(item.repo || '').trim();
  const prNumber = Number(item.number || 0);
  if (!repo || !Number.isInteger(prNumber) || prNumber <= 0) {
    return null;
  }

  const enabledSubs = (Array.isArray(subscriptions) ? subscriptions : []).filter(
    (s) => s && s.enabled !== false
  );

  const subscriptionHandlesStageWork = (sub) => {
    const allLabels = Array.isArray(sub.rules?.allLabels) ? sub.rules.allLabels : [];
    const anyLabels = Array.isArray(sub.rules?.anyLabels) ? sub.rules.anyLabels : [];
    const isWorkerMatchAll =
      String(sub.role || '').trim().toLowerCase() === 'worker' &&
      Boolean(sub.rules?.matchAllOpen);
    return (
      allLabels.includes('stage:work') ||
      anyLabels.includes('stage:work') ||
      isWorkerMatchAll
    );
  };

  const handlesPrStageWork = enabledSubs.some((sub) => {
    const kinds = normalizeSubscriptionItemKinds(sub.rules?.itemKinds);
    return kinds.includes('pr') && subscriptionHandlesStageWork(sub);
  });

  const hasIssueStageWorkSubscriber = enabledSubs.some((sub) => {
    const kinds = normalizeSubscriptionItemKinds(sub.rules?.itemKinds);
    return kinds.includes('issue') && !kinds.includes('pr') && subscriptionHandlesStageWork(sub);
  });

  const hasIssueOnlyWorkerSub = enabledSubs.some((sub) => {
    const kinds = normalizeSubscriptionItemKinds(sub.rules?.itemKinds);
    return (
      String(sub.role || '').trim().toLowerCase() === 'worker' &&
      kinds.includes('issue') &&
      !kinds.includes('pr')
    );
  });

  const prWakeHandledAgents = new Set();
  const issueWakeHandledAgents = new Set();
  for (const sub of enabledSubs) {
    const kinds = normalizeSubscriptionItemKinds(sub.rules?.itemKinds);
    const wakeIds = (sub.rules?.wakeAgentIds || [])
      .map((id) => String(id || '').trim().toLowerCase())
      .filter(Boolean);
    if (kinds.includes('pr')) {
      for (const clean of wakeIds) prWakeHandledAgents.add(clean);
    }
    if (kinds.includes('issue') && !kinds.includes('pr')) {
      for (const clean of wakeIds) issueWakeHandledAgents.add(clean);
    }
  }

  const labels = normalizeLabels(item.labels ?? item.labels_json);
  const hasStageWorkLabel =
    labels.includes('stage:work') && !handlesPrStageWork && hasIssueStageWorkSubscriber;

  const misplacedWakeMarkers = [];
  const seenWakeKeys = new Set();
  for (const ev of Array.isArray(events) ? events : []) {
    const body = String(ev?.body || '');
    if (!body) continue;
    const eventUid = String(ev?.event_uid || ev?.id || '').trim();
    if (!eventUid) continue;
    const markers = parseWakeMarkers(body);
    for (const marker of markers) {
      const agentId = String(marker.agentId || '').trim().toLowerCase();
      if (!WORKER_WAKE_AGENT_IDS.has(agentId)) continue;
      if (prWakeHandledAgents.has(agentId)) continue;
      if (!issueWakeHandledAgents.has(agentId) && !hasIssueOnlyWorkerSub) continue;
      if (isSelfAuthoredWorkerWakeEvent(ev, marker)) continue;
      if (typeof isWakeConsumed === 'function' && isWakeConsumed(ev, marker)) {
        continue;
      }
      const wakeKey = `${eventUid}:${agentId}:${marker.delivery}`;
      if (seenWakeKeys.has(wakeKey)) continue;
      seenWakeKeys.add(wakeKey);
      misplacedWakeMarkers.push({
        eventUid,
        agentId,
        delivery: marker.delivery,
        fromUnit: marker.fromUnit || '',
        raw: marker.raw,
      });
    }
  }

  if (!hasStageWorkLabel && misplacedWakeMarkers.length === 0) {
    return null;
  }

  misplacedWakeMarkers.sort((a, b) =>
    `${a.eventUid}:${a.agentId}:${a.delivery}`.localeCompare(
      `${b.eventUid}:${b.agentId}:${b.delivery}`
    )
  );

  const matchingSub =
    enabledSubs.find((s) => !s?.repo || normalizeRepoSlug(s.repo).toLowerCase() === normalizeRepoSlug(repo).toLowerCase()) ||
    enabledSubs[0] ||
    null;
  const itemScopeKey = item.scope_key || item.scopeKey || resolveRuleScope(item, matchingSub)?.scopeKey || repo;
  const activeKeys = [];
  if (hasStageWorkLabel) {
    activeKeys.push(`pr_misplaced_stage:${itemScopeKey}#${prNumber}`);
  }
  for (const m of misplacedWakeMarkers) {
    activeKeys.push(`pr_misplaced_wake:${itemScopeKey}#${prNumber}:${m.eventUid}:${m.agentId}:${m.delivery}`);
  }

  return {
    scopeKey: itemScopeKey,
    repo,
    prNumber,
    hasStageWorkLabel,
    misplacedWakeMarkers,
    activeKeys,
  };
}

export function getPriorityRank(item) {
  const rank = Number(item?.priority_rank);
  if (Number.isFinite(rank) && rank >= 0 && rank <= 99) return rank;
  const labels = normalizeLabels(item?.labels ?? item?.labels_json);
  for (const [p, r] of Object.entries(PRIORITY_ORDER)) {
    if (labels.includes(p)) return r;
  }
  return 99;
}

export function sortCandidatesByPriority(candidates = []) {
  return [...candidates].sort((a, b) => {
    const pa = getPriorityRank(a.item);
    const pb = getPriorityRank(b.item);
    if (pa !== pb) return pa - pb;
    const ua = Number(a.item?.updated_at_ms || 0);
    const ub = Number(b.item?.updated_at_ms || 0);
    if (ua !== ub) return ua - ub;
    return Number(a.item?.number || 0) - Number(b.item?.number || 0);
  });
}
