import { isDagDependencyGated, resolveItemStageValue } from './dag.mjs';
import {
  listBusyOccupancyForScope,
  reapExpiredOccupancyWithAlerts,
  silentlyReleaseOccupancyRows,
} from './db/occupancy-alerts.mjs';
import { normalizeLabels } from './factory-protocol.mjs';
import { buildWatchdogDedupKey, resolveLeaseNonce } from './rework-watchdog.mjs';
import {
  isStageOwningSubscription,
  matchesAssigneeRule,
  matchesLabelCompoundRule,
} from './rule-engine.mjs';
import {
  evaluateConversationLiveness,
  findDispatchedSessionLog,
  isConversationHostMatch,
} from './watchdog-liveness.mjs';

const UNINJECTED_WAKE_LOG_STATUSES = new Set(['pending_pane', 'pane_claimed', 'claimed']);
const ACTIVE_CROSS_STAGE_WAKE_STATUSES = new Set([
  'sent',
  'started',
  'queued',
  'pending_pane',
  'pane_claimed',
  'claimed',
]);
const WAKE_ROUND_MATCH_SKEW_MS = 5_000;

function isWakeOrMentionRow(row) {
  if (!row) return false;
  const reason = String(row.rule_reason || '').trim();
  const evKey = String(row.event_key || '').trim();
  return (
    reason.startsWith('wake:') ||
    reason.startsWith('mention:') ||
    evKey.startsWith('wake:') ||
    evKey.startsWith('mention:')
  );
}

function isCrossStageWakeDispatchLog(row, { stageRuleEpoch = 0 } = {}) {
  if (!row || !ACTIVE_CROSS_STAGE_WAKE_STATUSES.has(String(row.status || '').trim())) {
    return false;
  }
  if (!isWakeOrMentionRow(row)) return false;
  const reason = String(row.rule_reason || '').trim();
  const evKey = String(row.event_key || '').trim();
  const isRework = reason.endsWith(':rework') || evKey.endsWith(':rework');
  if (isRework && Number(stageRuleEpoch || 0) > 0) return false;
  return true;
}

function findActiveCrossStageWakeLog(
  db,
  { sub, scopeKey, number, slot, occ, hostAdapter, stageRuleEpoch = 0, dispatchLog = null } = {}
) {
  if (isCrossStageWakeDispatchLog(dispatchLog, { stageRuleEpoch })) {
    return dispatchLog;
  }
  if (!sub || typeof db?.listDispatchLogs !== 'function') return null;

  const logs = db.listDispatchLogs({ subscriptionId: sub.id, scopeKey, number, limit: 40 });
  const targetSlot = String(slot || 'default').trim() || 'default';
  const cleanUnit = String(occ?.unit || '').trim().toLowerCase();
  const occConvId = String(occ?.conversation_id || '').trim();
  const occDelivId = String(occ?.delivery_id || '').trim();
  const occAcquiredAt = Number(occ?.acquired_at || 0);

  const scoped = logs.filter((l) => {
    if (!l) return false;
    if ((String(l.slot || 'default').trim() || 'default') !== targetSlot) return false;
    if (cleanUnit) {
      const normalized = String(l.unit || '').trim().toLowerCase();
      if (normalized !== cleanUnit && normalized !== '') return false;
    }
    return isConversationHostMatch({ hostAdapter, dispatchLog: l, sub });
  });
  const exactUnit = cleanUnit
    ? scoped.filter((l) => String(l.unit || '').trim().toLowerCase() === cleanUnit)
    : scoped;
  const byUnit =
    exactUnit.length > 0
      ? exactUnit
      : scoped.filter((l) => !String(l.unit || '').trim());

  return (
    byUnit.find((l) => {
      if (!UNINJECTED_WAKE_LOG_STATUSES.has(String(l.status || '').trim())) return false;
      const logConvId = String(l.target_conversation_id || '').trim();
      const logDelivId = String(l.delivery_id || '').trim();
      if (occDelivId) {
        if (logDelivId !== occDelivId) return false;
      } else {
        if (occConvId && logConvId && logConvId !== occConvId) return false;
        const logTs = Math.max(Number(l.updated_at || 0), Number(l.created_at || 0));
        if (occAcquiredAt > 0 && logTs < occAcquiredAt - WAKE_ROUND_MATCH_SKEW_MS) return false;
      }
      return isCrossStageWakeDispatchLog(l, { stageRuleEpoch });
    }) || null
  );
}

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
  stageRuleEpoch = 0,
  liveness = null,
  dispatchLog = null,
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

  const slot = String(occ?.slot || 'default').trim() || 'default';
  const activeLease = signals?.activeLeases?.[slot] || null;
  const hasActiveLease = Boolean(activeLease);

  const occAcquiredAt = Number(occ?.acquired_at || 0);
  const occExpiresAt = Number(occ?.expires_at || 0);
  const pausedFreshGrace =
    dispatchEnabled === false &&
    occAcquiredAt > 0 &&
    nowMs - occAcquiredAt < 60_000 &&
    !(Number.isFinite(occExpiresAt) && occExpiresAt > 0 && occExpiresAt <= nowMs);
  const isOffStage = isStageOwningSubscription(sub) && !matchesLabelCompoundRule(item, sub.rules);
  const activeCrossStageWake =
    !prevActive &&
    (isCrossStageWakeDispatchLog(dispatchLog, { stageRuleEpoch }) ||
      (!dispatchLog && hasActiveLease && liveness?.state === 'busy'));
  if (!pausedFreshGrace && isOffStage && !activeCrossStageWake) {
    return {
      state: SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL,
      reason: 'off_stage',
    };
  }

  if (dagMeta && dagMeta.dependencyState !== 'ready') {
    const gated = isDagDependencyGated({
      kind: item.kind === 'pr' ? 'pr' : 'issue',
      stage,
      role: subRole,
      customTargetsStageWork: subscriptionTargetsStageWork(sub),
    });
    if (
      gated &&
      !prevActive &&
      !hasActiveLease &&
      (subRole === 'worker' || subscriptionTargetsStageWork(sub))
    ) {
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

function isQueuedBusyRowStale(
  ql,
  { sub, item, dagMeta = null, prevActive = false, hasActiveLease = false, stageRuleEpoch = 0 }
) {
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
    const isWakeOrMention = isWakeOrMentionRow(ql);
    const isRework = reason.endsWith(':rework') || evKey.endsWith(':rework');
    if (!isWakeOrMention || (isRework && Number(stageRuleEpoch || 0) > 0)) {
      return true;
    }
  }
  if (dagMeta && dagMeta.dependencyState !== 'ready') {
    const gated = isDagDependencyGated({
      kind: item.kind === 'pr' ? 'pr' : 'issue',
      stage,
      role: subRole,
      customTargetsStageWork: subscriptionTargetsStageWork(sub),
    });
    if (gated && !prevActive && !hasActiveLease) {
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
    const epochRow =
      sub && item ? db.getLabelEpoch?.(sub.id, scopeKey, num, 'stage_rule') : null;
    const prevActive = Boolean(epochRow?.is_active);
    const stageRuleEpoch = Number(epochRow?.epoch || 0);
    const slot = String(occ.slot || 'default').trim() || 'default';
    const activeLease = signals?.activeLeases?.[slot] || null;
    const isOffStageUncommitted =
      Boolean(sub && sub.enabled !== false && item && item.state === 'open') &&
      !prevActive &&
      String(sub.role || '').trim().toLowerCase() !== 'control' &&
      isStageOwningSubscription(sub) &&
      !matchesLabelCompoundRule(item, sub.rules);
    let preResolvedDispatchLog = null;
    let preResolvedWakeLog = null;
    if (isOffStageUncommitted) {
      preResolvedDispatchLog = findDispatchedSessionLog(
        db,
        sub.id,
        scopeKey,
        num,
        slot,
        occ.unit || '',
        { occ, hostAdapter, sub }
      );
      preResolvedWakeLog = findActiveCrossStageWakeLog(db, {
        sub,
        scopeKey,
        number: num,
        slot,
        occ,
        hostAdapter,
        stageRuleEpoch,
        dispatchLog: preResolvedDispatchLog,
      });
    }

    const preliminary = classifySlotLifecycle({
      occ,
      item,
      sub,
      signals,
      dagMeta,
      prevActive,
      stageRuleEpoch,
      liveness: null,
      dispatchLog: preResolvedWakeLog || preResolvedDispatchLog,
      dispatchEnabled,
      nowMs,
    });

    const shouldProbeUnbackedLeasedOffStage =
      isOffStageUncommitted && !preResolvedDispatchLog && Boolean(activeLease);
    let finalDecision = preliminary;
    if (
      preliminary.state !== SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL ||
      shouldProbeUnbackedLeasedOffStage
    ) {
      const occConvId = String(occ.conversation_id || '').trim();
      const dispatchLog = isOffStageUncommitted
        ? preResolvedDispatchLog
        : findDispatchedSessionLog(
            db,
            sub.id,
            scopeKey,
            num,
            slot,
            occ.unit || '',
            { occ, hostAdapter, sub }
          );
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
        stageRuleEpoch,
        liveness,
        dispatchLog: preResolvedWakeLog || dispatchLog,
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
    const dagMeta = dag?.metaByNumber?.get(num) || null;
    const signals = signalsByNumber.get(num) || null;
    const qlSlot = String(ql.slot || 'default').trim() || 'default';
    const hasActiveLease = Boolean(signals?.activeLeases?.[qlSlot]);
    const epochRow =
      sub && item ? db.getLabelEpoch?.(sub.id, scopeKey, num, 'stage_rule') : null;
    const prevActive = Boolean(epochRow?.is_active);
    const stageRuleEpoch = Number(epochRow?.epoch || 0);
    if (isQueuedBusyRowStale(ql, { sub, item, dagMeta, prevActive, hasActiveLease, stageRuleEpoch })) {
      db.updateDispatchStatus(
        ql.event_key,
        'skipped',
        { detail: 'Stale queued_busy cleared (off-stage, closed, or waiting)', nextRetryAt: 0 },
        nowMs
      );
      clearedQueuedBusyCount += 1;
    }
  }

  return { classifications, releasedCount, clearedQueuedBusyCount };
}

/**
 * Reap expired occupancy rows strictly scoped to `scopeKey` when SQLite conn is available.
 */
export function reapScopedExpiredOccupancy(db, scopeKey, nowMs = Date.now()) {
  if (typeof db?.conn?.prepare === 'function') {
    return reapExpiredOccupancyWithAlerts(db.conn, nowMs, { scopeKey });
  }
  return typeof db?.reapExpiredOccupancy === 'function' ? db.reapExpiredOccupancy(nowMs) : 0;
}

/**
 * Record an effective same-slot dispatch and supersede any remaining queued_busy rows on that slot.
 */
export function recordEffectiveSlotDispatch(
  db,
  dispatchedSlotKeys,
  { subscriptionId, scopeKey, number, slot = 'default', res, triggerReason = '', eventKey = '', nowMs = Date.now() } = {}
) {
  const effective =
    res?.dispatched === true ||
    ['sent', 'notified', 'pending_pane', 'unconfirmed'].includes(res?.status);
  if (!effective) return false;
  const targetSlot = String(slot || 'default').trim() || 'default';
  const slotKey = `${subscriptionId}::${scopeKey}::${number}::${targetSlot}`;
  dispatchedSlotKeys?.set(slotKey, {
    triggerReason,
    conversationId: res?.conversationId || '',
    eventKey,
  });
  supersedeSameSlotQueuedBusy(db, {
    subscriptionId,
    scopeKey,
    number,
    slot: targetSlot,
    excludeEventKey: eventKey,
    detail: `Superseded by same-slot dispatch (${triggerReason || 'dispatch'})`,
    nowMs,
  });
  return true;
}

/**
 * Check if a queued_busy candidate targets a slot already dispatched this tick; if so, mark it skipped.
 */
export function skipDuplicateSameSlotCandidate(
  db,
  dispatchedSlotKeys,
  { subscriptionId, scopeKey, number, slot = 'default', exactEventKey = '', nowMs = Date.now() } = {}
) {
  if (!exactEventKey || !dispatchedSlotKeys) return false;
  const targetSlot = String(slot || 'default').trim() || 'default';
  const slotKey = `${subscriptionId}::${scopeKey}::${number}::${targetSlot}`;
  if (!dispatchedSlotKeys.has(slotKey)) return false;
  db.updateDispatchStatus(
    exactEventKey,
    'skipped',
    { detail: 'Superseded by same-slot dispatch in same tick', nextRetryAt: 0 },
    nowMs
  );
  return true;
}

/**
 * If a same-slot dispatch already occurred this tick, record the watchdog task as superseded and skip it.
 */
export function arbitrateSameSlotWatchdog(
  db,
  dispatchedSlotKeys,
  { task, scope, nowMs = Date.now() } = {}
) {
  if (!dispatchedSlotKeys || !task?.sub || !task?.item || !scope?.scopeKey) return false;
  const taskSlot = String(task.slot || 'default').trim() || 'default';
  const slotKey = `${task.sub.id}::${scope.scopeKey}::${task.item.number}::${taskSlot}`;
  if (!dispatchedSlotKeys.has(slotKey)) return false;
  markWatchdogSupersededByDispatch(db, {
    task,
    scope,
    slot: taskSlot,
    dispatchInfo: dispatchedSlotKeys.get(slotKey),
    nowMs,
  });
  return true;
}
export function supersedeSameSlotQueuedBusy(
  db,
  { subscriptionId = '', scopeKey = '', number = 0, slot = 'default', excludeEventKey = '', detail = '', nowMs = Date.now() } = {}
) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanScope = String(scopeKey || '').trim();
  const num = Number(number || 0);
  const targetSlot = String(slot || 'default').trim() || 'default';
  if (!db || !cleanSub || !cleanScope || !Number.isFinite(num) || num <= 0) return 0;

  let rows = [];
  if (typeof db?.conn?.prepare === 'function') {
    rows = db.conn
      .prepare(
        `SELECT event_key, slot FROM dispatch_log
         WHERE subscription_id = ? AND scope_key = ? AND number = ? AND status = 'queued_busy'`
      )
      .all(cleanSub, cleanScope, num);
  } else if (typeof db?.listQueuedBusyDispatches === 'function') {
    rows = db
      .listQueuedBusyDispatches(cleanSub, 100)
      .filter((r) => (!r.scope_key || r.scope_key === cleanScope) && Number(r.number) === num);
  }

  let cleared = 0;
  for (const r of rows) {
    if (!r?.event_key || r.event_key === excludeEventKey) continue;
    const rowSlot = String(r.slot || 'default').trim() || 'default';
    if (rowSlot !== targetSlot) continue;
    db.updateDispatchStatus(
      r.event_key,
      'skipped',
      { detail: detail || 'Superseded by same-slot dispatch', nextRetryAt: 0 },
      nowMs
    );
    cleared += 1;
  }
  return cleared;
}

/**
 * Record an arbitrated same-slot watchdog task as superseded without consuming retry budget,
 * so subsequent ticks do not fire a duplicate recovery for the same expired lease nonce.
 */
export function markWatchdogSupersededByDispatch(
  db,
  { task, scope, slot = 'default', dispatchInfo = null, nowMs = Date.now() } = {}
) {
  if (!db || !task?.sub || !task?.item || !scope?.scopeKey) return false;
  const targetSlot = String(slot || task.slot || 'default').trim() || 'default';
  const unit = String(task.lease?.unit || task.sub.unit || '').trim() || task.sub.unit;
  const nonce = resolveLeaseNonce(task.lease);
  const dedupKey = buildWatchdogDedupKey({
    scopeKey: scope.scopeKey,
    repo: scope.repo,
    number: task.item.number,
    subscriptionId: task.sub.id,
    unit,
    nonce,
  });
  const recorded = db.recordLeaseWatchdog?.(
    {
      dedupKey,
      scopeKey: scope.scopeKey,
      gitHost: scope.gitHost,
      accountId: scope.accountId,
      repo: scope.repo,
      number: task.item.number,
      subscriptionId: task.sub.id,
      unit,
      slot: targetSlot,
      nonce,
      reason: task.reason || 'lease_expired',
      action: 'superseded_by_dispatch',
      retryAttempt: 0,
      conversationId: String(dispatchInfo?.conversationId || ''),
      detail: `Arbitrated in favor of same-slot dispatch (${dispatchInfo?.triggerReason || 'dispatch'})`,
    },
    nowMs
  );
  supersedeSameSlotQueuedBusy(db, {
    subscriptionId: task.sub.id,
    scopeKey: scope.scopeKey,
    number: task.item.number,
    slot: targetSlot,
    excludeEventKey: String(dispatchInfo?.eventKey || ''),
    detail: `Superseded by same-slot dispatch (${dispatchInfo?.triggerReason || 'dispatch'})`,
    nowMs,
  });
  return Boolean(recorded);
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
  const subRole = String(sub.role || '').trim().toLowerCase();
  const itemLabels = new Set(normalizeLabels(item.labels ?? item.labels_json));
  const stage = resolveItemStageValue(item);
  if (subRole !== 'control' && isWaitingOrClosedStage(stage, itemLabels)) {
    return {
      eligible: false,
      detail: `Retry skipped (non-executing stage: ${stage || 'waiting'})`,
    };
  }
  const retryReason = String(row.rule_reason || '');
  const isEventTrigger =
    retryReason.startsWith('wake:') ||
    retryReason.startsWith('mention:') ||
    String(row.event_key || '').startsWith('wake:') ||
    String(row.event_key || '').startsWith('mention:');
  if (isEventTrigger) {
    if (
      (sub.rules?.excludeLabels || []).some((ex) => itemLabels.has(ex)) ||
      stage === 'stage:done' ||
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
