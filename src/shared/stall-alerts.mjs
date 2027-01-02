import { extractLinkedIssueNumbers } from './channels/engine/anchoring.mjs';
import { isEphemeralSpecialist } from './ephemeral-specialist.mjs';
import { shouldDeferCandidateBySpecialist } from './ephemeral-specialist-runner.mjs';
import { extractItemSignals } from './factory-protocol.mjs';
import {
  SLOT_LIFECYCLE_STATES,
  buildLifecycleSlotKey,
  classifySlotLifecycle,
  resolveLifecycleLastBusyAt,
  resolveLifecycleSessionActivityMs,
} from './slot-lifecycle.mjs';
import { STALE_LEASE_ALERT_KV } from './stale-lease-guard.mjs';
import {
  evaluateConversationLiveness,
  pruneLivenessObservations,
  queryCurrentRoundDispatchLogs,
  resolveRoundDispatchLogs,
} from './watchdog-liveness.mjs';

export const DEFAULT_NO_PROGRESS_ALERT_MS = 30 * 60_000;
export const NO_PROGRESS_ALERT_DEDUP_KV = 'no_progress_alert_dedup';
export const MAX_NO_PROGRESS_DEDUP_ENTRIES = 1000;

/**
 * Resolve the inactivity alert threshold in milliseconds from cfg.noProgressAlertMin or the 30m default.
 */
export function resolveNoProgressAlertMs(cfg) {
  const customMin = Number(cfg?.noProgressAlertMin);
  if (Number.isFinite(customMin) && customMin > 0) {
    return Math.round(customMin * 60_000);
  }
  return DEFAULT_NO_PROGRESS_ALERT_MS;
}

function isAlertSendSucceeded(res) {
  return (
    res !== false &&
    res?.ok !== false &&
    res?.status !== 'failed' &&
    res?.status !== 'deferred' &&
    res?.status !== 'skipped_no_channel'
  );
}

function evictOldestDedupEntries(store, maxEntries = MAX_NO_PROGRESS_DEDUP_ENTRIES) {
  const keys = Object.keys(store);
  if (keys.length <= maxEntries) return false;
  const sorted = keys
    .map((key) => {
      const v = store[key] || {};
      const ts = Number(v.alertedAt || v.acquiredAt || 0);
      return { key, ts };
    })
    .sort((a, b) => a.ts - b.ts);
  const removeCount = sorted.length - maxEntries;
  for (let i = 0; i < removeCount; i += 1) {
    delete store[sorted[i].key];
  }
  return removeCount > 0;
}

function buildLinkedPrUpdatedMap(db, scopeKey, items = []) {
  const maxByNumber = new Map();
  const recordPrs = (list) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || item.kind !== 'pr') continue;
      const updatedMs = Number(item.updated_at_ms || 0);
      if (!(updatedMs > 0)) continue;
      for (const linkedNum of extractLinkedIssueNumbers(item)) {
        const prev = Number(maxByNumber.get(linkedNum) || 0);
        if (updatedMs > prev) {
          maxByNumber.set(linkedNum, updatedMs);
        }
      }
    }
  };
  recordPrs(items);
  // Load all repo PRs via DispatchDb so linked PR updates outside the 300-item preload window still suppress false alerts.
  if (typeof db?.listRepoItems === 'function') {
    recordPrs(db.listRepoItems({ scopeKey, kind: 'pr', limit: null }));
  }
  return maxByNumber;
}

function resolveMaxEventMs(db, scopeKey, number, eventsByNumber) {
  let maxMs = Number(db.getMaxRepoEventCreatedAtMs(scopeKey, number) || 0);
  if (eventsByNumber instanceof Map && eventsByNumber.has(number)) {
    for (const ev of eventsByNumber.get(number) || []) {
      const evMs = Number(ev?.created_at_ms || 0);
      if (evMs > maxMs) maxMs = evMs;
    }
  }
  return maxMs;
}

function normalizeOccRow(occ, scopeKey) {
  return {
    member_id: String(occ?.member_id ?? occ?.memberId ?? '').trim(),
    subscription_id: String(occ?.subscription_id ?? occ?.subscriptionId ?? '').trim(),
    scope_key: String(occ?.scope_key ?? occ?.scopeKey ?? scopeKey ?? '').trim(),
    number: Number(occ?.number || 0),
    slot: String(occ?.slot || 'default').trim() || 'default',
    conversation_id: String(occ?.conversation_id ?? occ?.conversationId ?? '').trim(),
    delivery_id: String(occ?.delivery_id ?? occ?.deliveryId ?? '').trim(),
    unit: String(occ?.unit || '').trim(),
    acquired_at: Number(occ?.acquired_at ?? occ?.acquiredAt ?? 0),
    expires_at: Number(occ?.expires_at ?? occ?.expiresAt ?? occ?.expiredAt ?? 0),
  };
}

function isSameOccupancyRound(occA, occB) {
  const delivA = String(occA?.delivery_id ?? occA?.deliveryId ?? '').trim();
  const delivB = String(occB?.delivery_id ?? occB?.deliveryId ?? '').trim();
  if (delivA !== delivB) return false;
  const acqA = Number(occA?.acquired_at ?? occA?.acquiredAt ?? 0);
  const acqB = Number(occB?.acquired_at ?? occB?.acquiredAt ?? 0);
  if (acqA > 0 && acqB > 0 && acqA !== acqB) return false;
  return true;
}

function lookupLifecycleEntry(lifecycleBySlot, occ, scopeKey) {
  if (!(lifecycleBySlot instanceof Map) || lifecycleBySlot.size === 0) return null;
  const normalized = normalizeOccRow(occ, scopeKey);
  if (normalized.member_id) {
    const entry = lifecycleBySlot.get(buildLifecycleSlotKey(normalized)) || null;
    return entry && isSameOccupancyRound(normalized, entry.occ) ? entry : null;
  }
  const prefix = `${normalized.scope_key}#${normalized.number}:${normalized.subscription_id}:${normalized.slot}:`;
  for (const [k, v] of lifecycleBySlot.entries()) {
    if (k.startsWith(prefix) && isSameOccupancyRound(normalized, v?.occ)) return v;
  }
  return null;
}

function resolveOccupancyMemberIdentity(occ, subsById) {
  const subscriptionId = String(occ?.subscription_id ?? occ?.subscriptionId ?? '').trim();
  const memberId = String(occ?.member_id ?? occ?.memberId ?? '').trim();
  const rawUnit = String(occ?.unit || '').trim();
  let unit = rawUnit.toLowerCase() === 'unknown' ? '' : rawUnit;
  if (!unit && subscriptionId && subsById instanceof Map) {
    const sub = subsById.get(subscriptionId);
    if (sub) {
      if (String(sub.routeMode || 'per-role').trim() === 'pool' && memberId) {
        const member = (Array.isArray(sub.poolMembers) ? sub.poolMembers : []).find(
          (m) => String(m?.memberId || '').trim().toLowerCase() === memberId.toLowerCase()
        );
        if (member?.unit) unit = String(member.unit).trim();
      } else if (sub.routeMode === 'per-role' || sub.routeMode === 'ephemeral') {
        unit = String(sub.unit || '').trim();
      }
    }
  }
  return { subscriptionId, memberId, unit };
}

function hasActiveStaleLeaseAlert(staleLeaseKv, scopeKey, number, slot, occ, subsById) {
  if (!staleLeaseKv || typeof staleLeaseKv !== 'object') return false;
  const prefix = `${scopeKey}#${number}:${slot}:`;
  const occIdentity = resolveOccupancyMemberIdentity(occ, subsById);
  const occUnit = occIdentity.unit.toLowerCase();
  const occMemberId = occIdentity.memberId.toLowerCase();
  const occSubId = occIdentity.subscriptionId;

  for (const [key, entry] of Object.entries(staleLeaseKv)) {
    if (!key.startsWith(prefix) || !entry || typeof entry !== 'object') continue;
    const entrySubId = String(entry.subscriptionId || '').trim();
    if (entrySubId && occSubId && entrySubId !== occSubId) continue;

    const rawEntryUnit = String(entry.unit || '').trim();
    const entryUnit = rawEntryUnit.toLowerCase() === 'unknown' ? '' : rawEntryUnit.toLowerCase();
    const entryMemberId = String(entry.memberId || '').trim().toLowerCase();

    if (occMemberId && entryMemberId) {
      if (occMemberId === entryMemberId) return true;
      continue;
    }
    if (occUnit && entryUnit && occUnit === entryUnit) {
      return true;
    }
  }
  return false;
}

function resolveLatestDispatchStatus(db, scopeKey, occ) {
  const num = Number(occ?.number || 0);
  if (!db || !scopeKey || !Number.isInteger(num) || num <= 0) return '';
  const normalized = normalizeOccRow(occ, scopeKey);
  const subId = normalized.subscription_id;
  const slot = normalized.slot;
  const deliveryId = normalized.delivery_id;
  const unit = normalized.unit;

  if (deliveryId) {
    if (typeof db?.conn?.prepare === 'function') {
      const row = subId
        ? db.conn
            .prepare(
              `SELECT status FROM dispatch_log
               WHERE subscription_id = ? AND scope_key = ? AND number = ?
                 AND TRIM(COALESCE(delivery_id, '')) = ?
               ORDER BY updated_at DESC, id DESC LIMIT 1`
            )
            .get(subId, scopeKey, num, deliveryId)
        : db.conn
            .prepare(
              `SELECT status FROM dispatch_log
               WHERE scope_key = ? AND number = ? AND TRIM(COALESCE(delivery_id, '')) = ?
               ORDER BY updated_at DESC, id DESC LIMIT 1`
            )
            .get(scopeKey, num, deliveryId);
      return row?.status ? String(row.status).trim() : '';
    }
    const rows = queryCurrentRoundDispatchLogs(db, {
      subscriptionId: subId, scopeKey, number: num, slot, leaseUnit: unit, occ: normalized,
    });
    return String(rows[0]?.status || '').trim();
  }

  const rows = queryCurrentRoundDispatchLogs(db, {
    subscriptionId: subId, scopeKey, number: num, slot, leaseUnit: unit, occ: normalized,
  });
  const expiredUpperBound = Math.max(
    Number(occ?.expires_at ?? occ?.expiresAt ?? 0),
    Number(occ?.expiredAt ?? 0)
  );
  const boundedRows =
    expiredUpperBound > 0
      ? rows.filter((r) => {
          const created = Number(r?.created_at || r?.updated_at || 0);
          return created <= 0 || created <= expiredUpperBound;
        })
      : rows;
  return String(boundedRows[0]?.status || '').trim();
}

function isOccupancyUnconfirmed(db, scopeKey, occ, lifecycleEntry, signalsByNumber) {
  const num = Number(occ?.number || 0);
  const slot = String(occ?.slot || 'default').trim() || 'default';
  if (signalsByNumber instanceof Map && signalsByNumber.get(num)?.activeLeases?.[slot]) {
    return false;
  }
  if (lifecycleEntry?.dispatchLogStatus === 'unconfirmed') return true;
  if (String(occ?.dispatchLogStatus || '').trim() === 'unconfirmed') return true;
  return resolveLatestDispatchStatus(db, scopeKey, occ) === 'unconfirmed';
}

function buildExpiredOccupancyPayload(occ, scopeKey, repo, ts, { unconfirmed = false, resolvedUnit = '' } = {}) {
  const num = Number(occ.number || 0);
  const unit = String(resolvedUnit || occ.unit || '').trim() || 'unknown';
  const slot = String(occ.slot || 'default').trim() || 'default';
  const subId = String(occ.subscriptionId || occ.subscription_id || '').trim();
  const acquiredAt = Number(occ.acquiredAt || occ.acquired_at || 0);
  const expiredAt = Number(occ.expiredAt || occ.expiresAt || occ.expires_at || ts);
  const elapsedMin = acquiredAt > 0 ? Math.max(1, Math.round((expiredAt - acquiredAt) / 60_000)) : 0;
  const alertKey = `expired_occ:${occ.key || `${scopeKey}#${num}:${subId}:${slot}:${acquiredAt}`}`;
  const alertTitle = unconfirmed
    ? `占用超时提醒(投递待确认): ${repo}#${num}`
    : `占用超时提醒: ${repo}#${num}`;
  const alertText = unconfirmed
    ? [
        `[占用超时告警|投递待确认] ${repo}#${num} 本地占用已过期释放 (${elapsedMin} 分钟):`,
        `unit=${unit} | slot=${slot} | elapsedMin=${elapsedMin}m`,
        '关联派发仍处于投递待确认 (unconfirmed) 且尚无新租约回报，已保留防重发保护，请核查目标窗口状态。',
      ].join('\n')
    : [
        `[占用超时告警] ${repo}#${num} 本地占用已过期释放 (${elapsedMin} 分钟):`,
        `unit=${unit} | slot=${slot} | elapsedMin=${elapsedMin}m`,
        '请排查后台挂死测试、长耗时命令阻塞或会话中断。',
      ].join('\n');
  return {
    kind: 'expired_occupancy',
    scopeKey,
    repo,
    number: num,
    unit,
    slot,
    elapsedMin,
    unconfirmed,
    alertKey,
    alertTitle,
    alertText,
  };
}

function buildNoProgressDedupKey(scopeKey, number, occ) {
  const subId = String(occ.subscription_id || '').trim();
  const slot = String(occ.slot || 'default').trim() || 'default';
  const acquiredAt = Number(occ.acquired_at || 0);
  const deliveryId = String(occ.delivery_id || '').trim();
  return `${scopeKey}#${number}:${subId}:${slot}:${acquiredAt}${deliveryId ? `:${deliveryId}` : ''}`;
}

function hasActiveExecutionSuppression(entry, occ, nowMs, thresholdMs) {
  if (!entry) return false;
  if (entry.specialistDeferred) return true;
  const livenessState = String(entry.liveness?.state || '').trim();
  if (livenessState === 'busy' || livenessState === 'grace') return true;
  const lastBusyAt = Number(entry.lastBusyAt || 0);
  if (lastBusyAt > 0 && nowMs - lastBusyAt < thresholdMs) return true;
  const acquiredAt = Number(occ?.acquired_at ?? occ?.acquiredAt ?? 0);
  const activityMs = Number(entry.activityMs || 0);
  if (activityMs > acquiredAt && nowMs - activityMs < thresholdMs) return true;
  return false;
}

function evaluateFallbackLifecycleForOcc({
  db,
  scopeKey,
  occ,
  item,
  sub,
  eventsByNumber,
  signalsByNumber,
  dag,
  convById,
  observations,
  graceMs,
  idleGraceSec,
  hostAdapter,
  getSessionActivityMs,
  dispatchEnabled,
  ts,
}) {
  const num = Number(occ?.number || 0);
  const normalizedOcc = normalizeOccRow(occ, scopeKey);
  const slot = normalizedOcc.slot;
  const signals =
    signalsByNumber?.get(num) ||
    (item ? extractItemSignals(item, eventsByNumber?.get(num) || [], ts) : null);
  const effectiveSub = sub || {
    id: normalizedOcc.subscription_id || 'unknown',
    role: 'worker',
    enabled: true,
    rules: {},
  };
  const epochRow = sub && item ? db.getLabelEpoch?.(sub.id, scopeKey, num, 'stage_rule') : null;
  const prevActive = Boolean(epochRow?.is_active);
  const stageRuleEpoch = Number(epochRow?.epoch || 0);
  const roundInfo = sub
    ? resolveRoundDispatchLogs(db, sub.id, scopeKey, num, slot, normalizedOcc.unit, {
        occ: normalizedOcc,
      })
    : { pendingUninjected: false, dispatchLog: null };
  const activeLease = signals?.activeLeases?.[slot] || null;
  const liveness = evaluateConversationLiveness(db, {
    convId: normalizedOcc.conversation_id,
    convById,
    sub: effectiveSub,
    occ: normalizedOcc,
    item,
    lease: activeLease,
    dispatchLog: roundInfo.dispatchLog,
    slot,
    observations,
    nowMs: ts,
    graceMs,
    idleGraceSec,
    hostAdapter,
    getSessionActivityMs,
    pendingUninjected: roundInfo.pendingUninjected,
  });
  const decision = classifySlotLifecycle({
    occ: normalizedOcc,
    item,
    sub: sub || (item ? null : effectiveSub),
    signals,
    dagMeta: dag?.metaByNumber?.get(num) || null,
    prevActive,
    stageRuleEpoch,
    liveness,
    dispatchLog: roundInfo.dispatchLog,
    dispatchEnabled,
    nowMs: ts,
  });
  const lastBusyAt = resolveLifecycleLastBusyAt({
    liveness,
    observations,
    occ: normalizedOcc,
    sub: effectiveSub,
    item,
    lease: activeLease,
    dispatchLog: roundInfo.dispatchLog,
    hostAdapter,
    nowMs: ts,
  });
  const activityMs =
    Number(liveness?.activityMs || 0) ||
    (roundInfo.pendingUninjected
      ? 0
      : resolveLifecycleSessionActivityMs({
          convId: normalizedOcc.conversation_id,
          conv: liveness?.conv || null,
          sub: effectiveSub,
          occ: normalizedOcc,
          item,
          lease: activeLease,
          dispatchLog: roundInfo.dispatchLog,
          slot,
          hostAdapter,
          getSessionActivityMs,
        }));
  return {
    ...decision,
    liveness,
    lastBusyAt,
    activityMs,
    dispatchLog: roundInfo.dispatchLog,
    dispatchLogStatus: String(roundInfo.dispatchLog?.status || '').trim(),
  };
}

function shouldSuppressPendingExpiredAlert({
  db,
  scopeKey,
  occ,
  item,
  sub,
  subsById,
  lifecycleEntry,
  eventsByNumber,
  signalsByNumber,
  dag,
  convById,
  observations,
  graceMs,
  idleGraceSec,
  hostAdapter,
  getSessionActivityMs,
  dispatchEnabled,
  specialistGateResult,
  effectiveSpecialistSubs,
  staleLeaseKv,
  thresholdMs,
  ts,
}) {
  const num = Number(occ.number || 0);
  const slot = String(occ.slot || 'default').trim() || 'default';

  if (hasActiveStaleLeaseAlert(staleLeaseKv, scopeKey, num, slot, occ, subsById)) {
    return true;
  }

  let effectiveEntry = lifecycleEntry;
  if (!effectiveEntry && (item || subsById.size > 0)) {
    effectiveEntry = evaluateFallbackLifecycleForOcc({
      db,
      scopeKey,
      occ,
      item,
      sub,
      eventsByNumber,
      signalsByNumber,
      dag,
      convById,
      observations,
      graceMs,
      idleGraceSec,
      hostAdapter,
      getSessionActivityMs,
      dispatchEnabled,
      ts,
    });
  }

  if (effectiveEntry) {
    if (effectiveEntry.state !== SLOT_LIFECYCLE_STATES.EXPIRED_EXECUTION) {
      return true;
    }
    if (hasActiveExecutionSuppression(effectiveEntry, occ, ts, thresholdMs)) {
      return true;
    }
  }

  if (
    sub &&
    item &&
    shouldDeferCandidateBySpecialist(
      { subscription: sub, item },
      specialistGateResult,
      { db, specialistSubs: effectiveSpecialistSubs, nowMs: ts }
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Drain delivered expired occupancy alerts and emit single non-disruptive Slack warnings for stalled active occupancies.
 */
export async function evaluateStallAndOccupancyAlerts({
  db,
  cfg = {},
  scopeKey = '',
  repo = '',
  items = [],
  eventsByNumber = null,
  signalsByNumber = null,
  subs = [],
  lifecycleBySlot = null,
  specialistGateResult = null,
  specialistSubs = null,
  dag = null,
  convById = null,
  observations = null,
  graceMs = undefined,
  idleGraceSec = undefined,
  hostAdapter = null,
  getSessionActivityMs = undefined,
  dispatchEnabled = true,
  nowMs = Date.now(),
  onAlert = null,
} = {}) {
  if (!db || !scopeKey) return { expiredAlerts: [], noProgressAlerts: [] };
  const ts = Number(nowMs) || Date.now();
  const effectiveObservations =
    observations && typeof observations === 'object'
      ? observations
      : typeof db.getKv === 'function'
        ? pruneLivenessObservations(db.getKv('lease_liveness_observations', {}), ts)
        : null;
  const thresholdMs = resolveNoProgressAlertMs(cfg);
  const expiredAlerts = [];
  const noProgressAlerts = [];

  const pendingExpired = db.peekExpiredOccupancyAlerts(scopeKey);
  const activeOccupancies =
    typeof db.listActiveOccupancy === 'function' ? db.listActiveOccupancy({ scopeKey, nowMs: ts }) : [];

  const itemsList =
    pendingExpired.length === 0 && activeOccupancies.length === 0
      ? []
      : Array.isArray(items) && items.length > 0
        ? items
        : typeof db.listRepoItems === 'function'
          ? db.listRepoItems({ scopeKey, limit: 300 })
          : [];
  const itemsByNumber = new Map(itemsList.map((it) => [Number(it.number), it]));
  const subsList = Array.isArray(subs) ? subs.filter(Boolean) : [];
  const subsById = new Map(subsList.map((s) => [String(s.id || '').trim(), s]));
  const effectiveSpecialistSubs = Array.isArray(specialistSubs)
    ? specialistSubs
    : subsList.filter((s) => isEphemeralSpecialist(s));
  const staleLeaseKv = typeof db.getKv === 'function' ? db.getKv(STALE_LEASE_ALERT_KV, {}) : {};

  if (pendingExpired.length > 0) {
    const deliveredKeys = [];
    try {
      for (const occ of pendingExpired) {
        const num = Number(occ.number || 0);
        const item =
          itemsByNumber.get(num) ||
          (Number.isInteger(num) && num > 0 && typeof db.getRepoItem === 'function'
            ? db.getRepoItem(scopeKey, num)
            : null);
        const subId = String(occ.subscriptionId || occ.subscription_id || '').trim();
        const sub = subsById.get(subId) || null;
        const lifecycleEntry = lookupLifecycleEntry(lifecycleBySlot, occ, scopeKey);

        if (
          shouldSuppressPendingExpiredAlert({
            db,
            scopeKey,
            occ,
            item,
            sub,
            subsById,
            lifecycleEntry,
            eventsByNumber,
            signalsByNumber,
            dag,
            convById,
            observations: effectiveObservations,
            graceMs,
            idleGraceSec,
            hostAdapter,
            getSessionActivityMs,
            dispatchEnabled,
            specialistGateResult,
            effectiveSpecialistSubs,
            staleLeaseKv,
            thresholdMs,
            ts,
          })
        ) {
          if (occ.key) deliveredKeys.push(occ.key);
          continue;
        }

        const unconfirmed = isOccupancyUnconfirmed(db, scopeKey, occ, lifecycleEntry, signalsByNumber);
        const resolvedUnit = resolveOccupancyMemberIdentity(occ, subsById).unit;
        const payload = buildExpiredOccupancyPayload(occ, scopeKey, repo, ts, {
          unconfirmed,
          resolvedUnit,
        });
        let alertOk = true;
        if (typeof onAlert === 'function') {
          const alertRes = await onAlert(payload);
          alertOk = isAlertSendSucceeded(alertRes);
        }
        if (alertOk) {
          if (occ.key) deliveredKeys.push(occ.key);
          expiredAlerts.push(payload);
        }
      }
    } finally {
      if (deliveredKeys.length > 0) {
        db.drainExpiredOccupancyAlerts(scopeKey, ts, { keys: deliveredKeys });
      }
    }
  }

  const maxLinkedPrUpdatedByNumber =
    activeOccupancies.length > 0 ? buildLinkedPrUpdatedMap(db, scopeKey, itemsList) : new Map();

  const rawDedup = typeof db.getKv === 'function' ? db.getKv(NO_PROGRESS_ALERT_DEDUP_KV, {}) : {};
  const dedupStore =
    rawDedup && typeof rawDedup === 'object' && !Array.isArray(rawDedup) ? { ...rawDedup } : {};
  const activeKeys = new Set();
  let dedupChanged = false;

  for (const occ of activeOccupancies) {
    const num = Number(occ.number || 0);
    if (!Number.isInteger(num) || num <= 0) continue;
    const item =
      itemsByNumber.get(num) ||
      (typeof db.getRepoItem === 'function' ? db.getRepoItem(scopeKey, num) : null);
    if (!item || item.state !== 'open') continue;

    const subId = String(occ.subscription_id || '').trim();
    const sub = subsById.get(subId) || null;
    if (!sub || sub.enabled === false) continue;

    const lifecycleEntry =
      lifecycleBySlot instanceof Map
        ? lookupLifecycleEntry(lifecycleBySlot, occ, scopeKey)
        : evaluateFallbackLifecycleForOcc({
            db,
            scopeKey,
            occ,
            item,
            sub,
            eventsByNumber,
            signalsByNumber,
            dag,
            convById,
            observations: effectiveObservations,
            graceMs,
            idleGraceSec,
            hostAdapter,
            getSessionActivityMs,
            dispatchEnabled,
            ts,
          });
    if (!lifecycleEntry) continue;

    if (
      lifecycleEntry.state === SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL ||
      lifecycleEntry.state === SLOT_LIFECYCLE_STATES.FINISHED_IDLE ||
      lifecycleEntry.state === SLOT_LIFECYCLE_STATES.EXPIRED_EXECUTION
    ) {
      continue;
    }
    if (hasActiveExecutionSuppression(lifecycleEntry, occ, ts, thresholdMs)) {
      continue;
    }
    if (
      shouldDeferCandidateBySpecialist(
        { subscription: sub, item },
        specialistGateResult,
        { db, specialistSubs: effectiveSpecialistSubs, nowMs: ts }
      )
    ) {
      continue;
    }

    const slot = String(occ.slot || 'default').trim() || 'default';
    if (hasActiveStaleLeaseAlert(staleLeaseKv, scopeKey, num, slot, occ, subsById)) {
      continue;
    }
    const unit = resolveOccupancyMemberIdentity(occ, subsById).unit || 'unknown';

    const dedupKey = buildNoProgressDedupKey(scopeKey, num, occ);
    activeKeys.add(dedupKey);
    if (Number(dedupStore[dedupKey]?.alertedAt || 0) > 0) continue;

    const acquiredAt = Number(occ.acquired_at || 0);
    const maxEventMs = resolveMaxEventMs(db, scopeKey, num, eventsByNumber);
    const maxLinkedPrUpdatedMs = Number(maxLinkedPrUpdatedByNumber.get(num) || 0);
    const lastBusyAt = Number(lifecycleEntry.lastBusyAt || 0);
    const activityMs = Number(lifecycleEntry.activityMs || 0);
    const lastActivityMs = Math.max(
      acquiredAt,
      maxEventMs,
      maxLinkedPrUpdatedMs,
      lastBusyAt,
      activityMs
    );
    const elapsedMs = ts - lastActivityMs;
    if (elapsedMs < thresholdMs) continue;

    const unconfirmed = isOccupancyUnconfirmed(db, scopeKey, occ, lifecycleEntry, signalsByNumber);
    const elapsedMin = Math.max(1, Math.floor(elapsedMs / 60_000));
    const alertKey = `no_progress:${dedupKey}`;
    const alertTitle = unconfirmed
      ? `任务停滞预警(投递待确认): ${repo}#${num}`
      : `任务停滞预警: ${repo}#${num}`;
    const alertText = unconfirmed
      ? [
          `[停滞预警|投递待确认] ${repo}#${num} 投递待确认已持续 ${elapsedMin} 分钟:`,
          `unit=${unit} | slot=${slot} | elapsedMin=${elapsedMin}m`,
          '该次派发处于投递待确认 (unconfirmed) 且尚无新租约回报，已保留防重发保护，请核查目标窗口是否收到指令。',
        ].join('\n')
      : [
          `[停滞预警] ${repo}#${num} 已连续 ${elapsedMin} 分钟无进展:`,
          `unit=${unit} | slot=${slot} | elapsedMin=${elapsedMin}m`,
          '当前仍持有活跃本地占用但未见新事件或关联 PR 更新，请排查后台挂死测试、长耗时命令阻塞或会话中断。',
        ].join('\n');
    const payload = {
      kind: 'no_progress_warning',
      scopeKey,
      repo,
      number: num,
      unit,
      slot,
      elapsedMin,
      unconfirmed,
      alertKey,
      alertTitle,
      alertText,
    };

    let alertOk = true;
    if (typeof onAlert === 'function') {
      const alertRes = await onAlert(payload);
      alertOk = isAlertSendSucceeded(alertRes);
    }
    if (alertOk) {
      dedupStore[dedupKey] = {
        scopeKey,
        number: num,
        subscriptionId: subId,
        slot,
        unit,
        acquiredAt,
        deliveryId: String(occ.delivery_id || '').trim(),
        alertedAt: ts,
      };
      dedupChanged = true;
      noProgressAlerts.push(payload);
    }
  }

  const scopePrefix = `${scopeKey}#`;
  for (const key of Object.keys(dedupStore)) {
    if (key.startsWith(scopePrefix) && !activeKeys.has(key)) {
      delete dedupStore[key];
      dedupChanged = true;
    }
  }

  if (evictOldestDedupEntries(dedupStore, MAX_NO_PROGRESS_DEDUP_ENTRIES)) {
    dedupChanged = true;
  }

  if (dedupChanged && typeof db.setKv === 'function') {
    db.setKv(NO_PROGRESS_ALERT_DEDUP_KV, dedupStore, ts);
  }

  return { expiredAlerts, noProgressAlerts };
}
