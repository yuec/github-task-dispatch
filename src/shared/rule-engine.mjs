import {
  normalizeLabels,
  parseWakeMarkers,
  PRIORITY_ORDER,
} from './factory-protocol.mjs';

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
 * Handles enter (is_active 0 -> 1, epoch=1), exit (1 -> 0), and rework re-entry (0 -> 1, epoch=2).
 */
export function evaluateLabelTransition(
  db,
  subscription,
  item,
  nowMs = Date.now(),
  { commitEnter = true } = {}
) {
  const matches = matchesLabelCompoundRule(item, subscription.rules);
  const prev = db.getLabelEpoch(subscription.id, item.repo, item.number, 'stage_rule');
  const prevActive = Boolean(prev.is_active);
  const prevEpoch = Number(prev.epoch || 0);

  if (matches && !prevActive) {
    const nextEpoch = prevEpoch + 1;
    if (commitEnter) {
      db.setLabelEpoch(
        subscription.id,
        item.repo,
        item.number,
        'stage_rule',
        { isActive: true, epoch: nextEpoch },
        nowMs
      );
    }
    return {
      triggered: true,
      exited: false,
      epoch: nextEpoch,
      reason: prevEpoch > 0 ? 'stage_reentry' : 'stage_enter',
      eventKey: `rule:${subscription.id}:${item.repo}#${item.number}:e${nextEpoch}`,
    };
  }

  if (!matches && prevActive) {
    db.setLabelEpoch(
      subscription.id,
      item.repo,
      item.number,
      'stage_rule',
      { isActive: false, epoch: prevEpoch },
      nowMs
    );
    return {
      triggered: false,
      exited: true,
      epoch: prevEpoch,
      reason: 'stage_exit',
      eventKey: '',
    };
  }

  return {
    triggered: false,
    exited: false,
    epoch: prevEpoch,
    active: matches,
    reason: matches ? 'still_active' : 'inactive',
    eventKey: matches ? `rule:${subscription.id}:${item.repo}#${item.number}:e${Math.max(1, prevEpoch)}` : '',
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
  { selfLogin = '' } = {}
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

  for (const ev of events) {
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
      triggers.push({
        kind: 'wake_marker',
        eventUid: ev.event_uid,
        agentId: marker.agentId,
        delivery: marker.delivery,
        authorLogin: ev.author_login || '',
        createdAtMs: Number(ev.created_at_ms || 0),
        eventKey: `wake:${subscription.id}:${item.repo}#${item.number}:${ev.event_uid}:${marker.agentId}:${marker.delivery}`,
        summary: body.replace(/<!--[\s\S]*?-->/g, '').trim().slice(0, 240),
      });
    }

    // 2. Optional @handle mentions (always skip self-authored)
    if (watchMentions.size > 0 && !isSelfAuthor) {
      const mentionMatches = body.matchAll(/(?:^|[^a-zA-Z0-9_-])@([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)/g);
      for (const m of mentionMatches) {
        const handle = String(m[1] || '').toLowerCase();
        if (!watchMentions.has(handle)) continue;
        triggers.push({
          kind: 'mention',
          eventUid: ev.event_uid,
          mentionHandle: handle,
          authorLogin: ev.author_login || '',
          createdAtMs: Number(ev.created_at_ms || 0),
          eventKey: `mention:${subscription.id}:${item.repo}#${item.number}:${ev.event_uid}:${handle}`,
          summary: body.replace(/<!--[\s\S]*?-->/g, '').trim().slice(0, 240),
        });
      }
    }
  }

  return triggers;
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
