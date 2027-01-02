import { isDagDependencyGated, resolveItemStageValue } from './dag.mjs';
import { listBusyOccupancyForScope, silentlyReleaseOccupancyRows } from './db/occupancy-alerts.mjs';
import { normalizeLabels } from './factory-protocol.mjs';
import {
  isStageOwningSubscription,
  matchesAssigneeRule,
  matchesLabelCompoundRule,
} from './rule-engine.mjs';
import { evaluateConversationLiveness, findDispatchedSessionLog } from './watchdog-liveness.mjs';

export const SLOT_LIFECYCLE_STATES = Object.freeze({
  WORKING: 'WORKING',
  WAITING_EXTERNAL: 'WAITING_EXTERNAL',
  FINISHED_IDLE: 'FINISHED_IDLE',
  STALLED_OR_DEAD: 'STALLED_OR_DEAD',
  EXPIRED_EXECUTION: 'EXPIRED_EXECUTION',
});

function subscriptionTargetsStageWork(sub) {
  if (!sub || String(sub.role || '').trim().toLowerCase() !== 'custom') return false;
  const allLabels = Array.isArray(sub.rules?.allLabels) ? sub.rules.allLabels : [];
  const anyLabels = Array.isArray(sub.rules?.anyLabels) ? sub.rules.anyLabels : [];
  return allLabels.includes('stage:work') || anyLabels.includes('stage:work');
}

function isWaitingOrClosedStage(stage, labels) {
  return (
    stage === 'stage:blocked' ||
    labels.has('stage:blocked') ||
    stage === 'stage:human-gate' ||
    labels.has('stage:human-gate') ||
    stage === 'stage:done' ||
    labels.has('stage:done') ||
    labels.has('叫停')
  );
}

/**
 * Classify a single worker_occupancy row into one of 5 mutually exclusive lifecycle states.
 * WAITING_EXTERNAL is determined purely from authoritative GitHub item/DAG state and role,
 * independent of host conversation snapshots (covering Codex/DSH unknown liveness).
 */
export function classifySlotLifecycle({
  occ,
  item = null,
  sub = null,
  signals = null,
  dagMeta = null,
  prevActive = false,
  liveness = null,
  dispatchEnabled = true,
  nowMs = Date.now(),
} = {}) {
  if (!item || item.state !== 'open') {
    return {
      state: SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL,
      reason: !item ? 'item_missing' : `item_${item.state || 'closed'}`,
    };
  }

  if (!sub || sub.enabled === false) {
    return {
      state: SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL,
      reason: !sub ? 'subscription_missing' : 'subscription_disabled',
    };
  }

  const subRole = String(sub.role || '').trim().toLowerCase();
  if (subRole === 'control') {
    return {
      state: SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL,
      reason: 'control_non_executing',
    };
  }

  const labels = new Set(normalizeLabels(item.labels ?? item.labels_json));
  const stage = resolveItemStageValue(item) || String(signals?.stage || '').trim();
  if (isWaitingOrClosedStage(stage, labels)) {
    return {
      state: SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL,
      reason: stage || 'waiting_stage',
    };
  }

  const excludeLabels = Array.isArray(sub.rules?.excludeLabels) ? sub.rules.excludeLabels : [];
  if (!matchesAssigneeRule(item, sub.rules) || excludeLabels.some((ex) => labels.has(ex))) {
    return {
      state: SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL,
      reason: 'rule_excluded',
    };
  }

  if (dispatchEnabled !== false && isStageOwningSubscription(sub) && !matchesLabelCompoundRule(item, sub.rules)) {
    return {
      state: SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL,
      reason: 'off_stage',
    };
  }

  const slot = String(occ?.slot || 'default').trim() || 'default';
  const activeLease = signals?.activeLeases?.[slot] || null;
  const hasActiveLease = Boolean(activeLease);

  if (dagMeta && dagMeta.dependencyState !== 'ready') {
    const gated = isDagDependencyGated({
      kind: item.kind === 'pr' ? 'pr' : 'issue',
      stage,
      role: subRole,
      customTargetsStageWork: subscriptionTargetsStageWork(sub),
    });
    if (gated && !prevActive && !hasActiveLease) {
      return {
        state: SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL,
        reason: 'dag_dependency_waiting',
      };
    }
  }

  if (!hasActiveLease && liveness?.stalled === true) {
    return {
      state: SLOT_LIFECYCLE_STATES.FINISHED_IDLE,
      reason: liveness.reason || 'finished_idle',
    };
  }

  if (hasActiveLease && liveness?.stalled === true) {
    return {
      state: SLOT_LIFECYCLE_STATES.STALLED_OR_DEAD,
      reason: liveness.reason || 'stalled_or_dead',
    };
  }

  const expiresAt = Number(occ?.expires_at || 0);
  if (Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= nowMs) {
    return {
      state: SLOT_LIFECYCLE_STATES.EXPIRED_EXECUTION,
      reason: 'ttl_expired',
    };
  }

  return {
    state: SLOT_LIFECYCLE_STATES.WORKING,
    reason: liveness?.state === 'busy' ? 'host_busy' : 'active_execution',
  };
}

function isQueuedBusyRowStale(ql, { sub, item }) {
  if (!sub || sub.enabled === false) return true;
  if (!item || item.state !== 'open') return true;
  if (!matchesAssigneeRule(item, sub.rules)) return true;

  const labels = new Set(normalizeLabels(item.labels ?? item.labels_json));
  const excludeLabels = Array.isArray(sub.rules?.excludeLabels) ? sub.rules.excludeLabels : [];
  if (excludeLabels.some((ex) => labels.has(ex))) return true;

  const stage = resolveItemStageValue(item);
  if (stage === 'stage:done' || labels.has('stage:done')) return true;

  const subRole = String(sub.role || '').trim().toLowerCase();
  if (subRole !== 'control' && isWaitingOrClosedStage(stage, labels)) {
    return true;
  }
  if (subRole !== 'control' && isStageOwningSubscription(sub) && !matchesLabelCompoundRule(item, sub.rules)) {
    const reason = String(ql?.rule_reason || '').trim();
    const evKey = String(ql?.event_key || '').trim();
    const isWakeOrMention =
      reason.startsWith('wake:') ||
      reason.startsWith('mention:') ||
      evKey.startsWith('wake:') ||
      evKey.startsWith('mention:');
    if (!isWakeOrMention || reason.endsWith(':rework')) {
      return true;
    }
  }
  return false;
}

function listQueuedBusyForScope(db, scopeKey, subs = []) {
  if (typeof db?.conn?.prepare === 'function') {
    return db.conn
      .prepare("SELECT * FROM dispatch_log WHERE scope_key = ? AND status = 'queued_busy'")
      .all(scopeKey);
  }
  const rows = [];
  for (const sub of subs) {
    if (typeof db?.listQueuedBusyDispatches === 'function') {
      for (const r of db.listQueuedBusyDispatches(sub.id, 100)) {
        if (!r.scope_key || r.scope_key === scopeKey) rows.push(r);
      }
    }
  }
  return rows;
}

/**
 * Reconcile all busy occupancies (including expired rows) and stale queued_busy dispatch logs
 * before reapExpiredOccupancy runs so closed/waiting/finished slots release silently.
 */
export function reconcileSlotLifecycle(
  db,
  {
    scopeKey = '',
    subs = [],
    itemsByNumber = new Map(),
    signalsByNumber = new Map(),
    dag = null,
    convById = new Map(),
    observations = null,
    dispatchEnabled = true,
    nowMs = Date.now(),
    graceMs = undefined,
    idleGraceSec = undefined,
    hostAdapter = null,
    getSessionActivityMs = undefined,
  } = {}
) {
  if (!db || !scopeKey) {
    return { classifications: [], releasedCount: 0, clearedQueuedBusyCount: 0 };
  }

  const subsById = new Map(
    (Array.isArray(subs) ? subs : [])
      .filter(Boolean)
      .map((s) => [String(s.id || '').trim(), s])
  );

  const busyRows =
    typeof db?.conn?.prepare === 'function'
      ? listBusyOccupancyForScope(db.conn, scopeKey)
      : typeof db?.listActiveOccupancy === 'function'
        ? db.listActiveOccupancy({ scopeKey, nowMs })
        : [];

  const preReconcileOccByNumber = new Map();
  for (const occ of busyRows) {
    const exp = Number(occ?.expires_at || 0);
    if (Number.isFinite(exp) && exp > 0 && exp <= nowMs) continue;
    const n = Number(occ?.number || 0);
    if (!Number.isInteger(n) || n <= 0) continue;
    const list = preReconcileOccByNumber.get(n) || [];
    list.push(occ);
    preReconcileOccByNumber.set(n, list);
  }

  const toReleaseSilently = [];
  const classifications = [];

  for (const occ of busyRows) {
    const num = Number(occ.number || 0);
    const item =
      itemsByNumber.get(num) ||
      (typeof db.getRepoItem === 'function' && num > 0 ? db.getRepoItem(scopeKey, num) : null);
    const subId = String(occ.subscription_id || '').trim();
    const sub = subsById.get(subId) || null;
    const signals = signalsByNumber.get(num) || null;
    const dagMeta = dag?.metaByNumber?.get(num) || null;
    const prevActive = Boolean(
      sub && item && db.getLabelEpoch?.(sub.id, scopeKey, num, 'stage_rule')?.is_active
    );

    const preliminary = classifySlotLifecycle({
      occ,
      item,
      sub,
      signals,
      dagMeta,
      prevActive,
      liveness: null,
      dispatchEnabled,
      nowMs,
    });

    let finalDecision = preliminary;
    if (preliminary.state !== SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL) {
      const slot = String(occ.slot || 'default').trim() || 'default';
      const activeLease = signals?.activeLeases?.[slot] || null;
      const occConvId = String(occ.conversation_id || '').trim();
      const dispatchLog =
        !occConvId && sub
          ? findDispatchedSessionLog(db, sub.id, scopeKey, num, slot, occ.unit || '')
          : null;
      const liveness = evaluateConversationLiveness(db, {
        convId: occConvId,
        convById,
        sub,
        occ,
        item,
        lease: activeLease,
        dispatchLog,
        slot,
        observations,
        nowMs,
        graceMs,
        idleGraceSec,
        hostAdapter,
        getSessionActivityMs,
      });
      finalDecision = classifySlotLifecycle({
        occ,
        item,
        sub,
        signals,
        dagMeta,
        prevActive,
        liveness,
        dispatchEnabled,
        nowMs,
      });
    }

    classifications.push({ occ, ...finalDecision });
    if (
      finalDecision.state === SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL ||
      finalDecision.state === SLOT_LIFECYCLE_STATES.FINISHED_IDLE
    ) {
      toReleaseSilently.push(occ);
    }
  }

  let releasedCount = 0;
  if (toReleaseSilently.length > 0) {
    if (typeof db?.conn?.prepare === 'function') {
      releasedCount = silentlyReleaseOccupancyRows(db.conn, toReleaseSilently);
    } else if (typeof db?.releaseOccupancy === 'function') {
      for (const row of toReleaseSilently) {
        releasedCount += Number(
          db.releaseOccupancy({
            memberId: row.member_id,
            subscriptionId: row.subscription_id,
            scopeKey,
            number: row.number,
            slot: row.slot,
          }) || 0
        );
      }
    }
  }

  let clearedQueuedBusyCount = 0;
  const queuedRows = listQueuedBusyForScope(db, scopeKey, subs);
  for (const ql of queuedRows) {
    const num = Number(ql.number || 0);
    const sub = subsById.get(String(ql.subscription_id || '').trim()) || null;
    const item =
      itemsByNumber.get(num) ||
      (typeof db.getRepoItem === 'function' && num > 0 ? db.getRepoItem(scopeKey, num) : null);
    if (isQueuedBusyRowStale(ql, { sub, item })) {
      db.updateDispatchStatus(
        ql.event_key,
        'skipped',
        { detail: 'Stale queued_busy cleared (off-stage, closed, or waiting)', nextRetryAt: 0 },
        nowMs
      );
      clearedQueuedBusyCount += 1;
    }
  }

  return { classifications, releasedCount, clearedQueuedBusyCount, preReconcileOccByNumber };
}

/**
 * Sync Control's stage_rule epoch when an escalation dispatch already covers stage:blocked
 * (e.g. rework_limit_exceeded or github_identity_mismatch) so the next tick does not double-dispatch Control.
 */
export function syncControlBlockedStageEpoch(db, { controlSub, scope, anchorItem, kind, ctrlRes, nowMs }) {
  const status = String(ctrlRes?.status || '');
  const accepted =
    ctrlRes?.dispatched === true ||
    ['sent', 'notified', 'pending_pane', 'queued_busy', 'unconfirmed', 'already_processed'].includes(status);
  if (
    !accepted ||
    !controlSub ||
    !anchorItem ||
    (kind !== 'rework_limit_exceeded' && kind !== 'github_identity_mismatch') ||
    !matchesLabelCompoundRule(anchorItem, controlSub.rules)
  ) {
    return false;
  }
  const prev = db.getLabelEpoch(controlSub.id, scope.scopeKey, anchorItem.number, 'stage_rule');
  if (prev?.is_active) return false;
  db.setLabelEpoch(
    controlSub.id,
    scope,
    anchorItem.number,
    'stage_rule',
    { isActive: true, epoch: Number(prev?.epoch || 0) + 1 },
    nowMs
  );
  return true;
}

/**
 * Enforce circuit-break block, compound label rules, and exclude labels before retrying a failed dispatch.
 */
export function evaluateRetryRowEligibility(db, { row, sub, item, rowScopeKey }) {
  const cbBlocked = db.getLabelEpoch(sub.id, rowScopeKey, row.number, 'circuit_break_blocked');
  if (Boolean(cbBlocked?.is_active)) {
    return { eligible: false, detail: 'Retry skipped (circuit_break_blocked)' };
  }
  const itemLabels = new Set(normalizeLabels(item.labels ?? item.labels_json));
  const retryReason = String(row.rule_reason || '');
  const isEventTrigger =
    retryReason.startsWith('wake:') ||
    retryReason.startsWith('mention:') ||
    String(row.event_key || '').startsWith('wake:') ||
    String(row.event_key || '').startsWith('mention:');
  if (isEventTrigger) {
    if (
      (sub.rules?.excludeLabels || []).some((ex) => itemLabels.has(ex)) ||
      item.stage === 'stage:done' ||
      itemLabels.has('stage:done')
    ) {
      return { eligible: false, detail: 'Retry skipped (excluded or done)' };
    }
    return { eligible: true, retryReason };
  }
  if (!matchesLabelCompoundRule(item, sub.rules)) {
    return { eligible: false, detail: 'Retry skipped (outside label rule)' };
  }
  return { eligible: true, retryReason };
}
