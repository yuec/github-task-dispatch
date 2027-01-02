import { extractLinkedIssueNumbers } from './channels/engine/anchoring.mjs';
import { isEphemeralSpecialist } from './ephemeral-specialist.mjs';
import { shouldDeferCandidateBySpecialist } from './ephemeral-specialist-runner.mjs';
import {
  SLOT_LIFECYCLE_STATES,
  buildLifecycleSlotKey,
  classifySlotLifecycle,
} from './slot-lifecycle.mjs';
import { STALE_LEASE_ALERT_KV } from './stale-lease-guard.mjs';
import { queryCurrentRoundDispatchLogs } from './watchdog-liveness.mjs';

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

function lookupLifecycleEntry(lifecycleBySlot, occ, scopeKey) {
  if (!(lifecycleBySlot instanceof Map) || lifecycleBySlot.size === 0) return null;
  const normalized = normalizeOccRow(occ, scopeKey);
  const fullKey = buildLifecycleSlotKey(normalized);
  if (lifecycleBySlot.has(fullKey)) return lifecycleBySlot.get(fullKey);
  const prefix = `${normalized.scope_key}#${normalized.number}:${normalized.subscription_id}:${normalized.slot}:`;
  for (const [k, v] of lifecycleBySlot.entries()) {
    if (k.startsWith(prefix)) return v;
  }
  return null;
}

function hasActiveStaleLeaseAlert(staleLeaseKv, scopeKey, number, slot, unit) {
  if (!staleLeaseKv || typeof staleLeaseKv !== 'object') return false;
  const prefix = `${scopeKey}#${number}:${slot}:`;
  const cleanUnit = String(unit || '').trim().toLowerCase();
  for (const [key, entry] of Object.entries(staleLeaseKv)) {
    if (!key.startsWith(prefix) || !entry || typeof entry !== 'object') continue;
    const entryUnit = String(entry.unit || '').trim().toLowerCase();
    if (!cleanUnit || !entryUnit || entryUnit === cleanUnit) {
      return true;
    }
  }
  return false;
}

function resolveLatestDispatchStatus(db, scopeKey, occ) {
  const num = Number(occ?.number || 0);
  if (!db || !scopeKey || !Number.isInteger(num) || num <= 0) return '';
  const subId = String(occ?.subscription_id ?? occ?.subscriptionId ?? '').trim();
  const slot = String(occ?.slot || 'default').trim() || 'default';
  const deliveryId = String(occ?.delivery_id ?? occ?.deliveryId ?? '').trim();
  const unit = String(occ?.unit || '').trim();

  if (typeof db?.conn?.prepare === 'function') {
    if (deliveryId) {
      const byDeliv = db.conn
        .prepare(
          `SELECT status FROM dispatch_log
           WHERE scope_key = ? AND number = ? AND TRIM(COALESCE(delivery_id, '')) = ?
           ORDER BY updated_at DESC, id DESC LIMIT 1`
        )
        .get(scopeKey, num, deliveryId);
      if (byDeliv?.status) return String(byDeliv.status).trim();
    }
    if (subId) {
      const bySub = db.conn
        .prepare(
          `SELECT status FROM dispatch_log
           WHERE subscription_id = ? AND scope_key = ? AND number = ?
             AND COALESCE(NULLIF(TRIM(slot), ''), 'default') = ?
           ORDER BY updated_at DESC, id DESC LIMIT 1`
        )
        .get(subId, scopeKey, num, slot);
      if (bySub?.status) return String(bySub.status).trim();
    }
  }

  const rows = queryCurrentRoundDispatchLogs(db, {
    subscriptionId: subId,
    scopeKey,
    number: num,
    slot,
    leaseUnit: unit,
    occ: normalizeOccRow(occ, scopeKey),
  });
  return String(rows[0]?.status || '').trim();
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

function buildExpiredOccupancyPayload(occ, scopeKey, repo, ts, { unconfirmed = false } = {}) {
  const num = Number(occ.number || 0);
  const unit = String(occ.unit || '').trim() || 'unknown';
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

function shouldSuppressPendingExpiredAlert({
  db,
  scopeKey,
  occ,
  item,
  sub,
  subsById,
  lifecycleEntry,
  signalsByNumber,
  dag,
  specialistGateResult,
  effectiveSpecialistSubs,
  staleLeaseKv,
  ts,
}) {
  const num = Number(occ.number || 0);
  const slot = String(occ.slot || 'default').trim() || 'default';
  const unit = String(occ.unit || '').trim();

  if (hasActiveStaleLeaseAlert(staleLeaseKv, scopeKey, num, slot, unit)) {
    return true;
  }

  if (lifecycleEntry) {
    if (
      lifecycleEntry.state === SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL ||
      lifecycleEntry.state === SLOT_LIFECYCLE_STATES.FINISHED_IDLE
    ) {
      return true;
    }
  } else if (item) {
    const normalizedOcc = normalizeOccRow(occ, scopeKey);
    if (sub) {
      const epochRow = db.getLabelEpoch?.(sub.id, scopeKey, num, 'stage_rule');
      const prevActive = Boolean(epochRow?.is_active);
      const stageRuleEpoch = Number(epochRow?.epoch || 0);
      const roundLogs = queryCurrentRoundDispatchLogs(db, {
        subscriptionId: sub.id,
        scopeKey,
        number: num,
        slot,
        leaseUnit: unit,
        occ: normalizedOcc,
        wakeOrMentionOnly: true,
      });
      const decision = classifySlotLifecycle({
        occ: normalizedOcc,
        item,
        sub,
        signals: signalsByNumber?.get(num) || null,
        dagMeta: dag?.metaByNumber?.get(num) || null,
        prevActive,
        stageRuleEpoch,
        dispatchLog: roundLogs[0] || null,
        nowMs: ts,
      });
      if (
        decision.state === SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL ||
        decision.state === SLOT_LIFECYCLE_STATES.FINISHED_IDLE
      ) {
        return true;
      }
    } else if (subsById.size > 0) {
      return true;
    } else {
      const stageCheck = classifySlotLifecycle({
        occ: normalizedOcc,
        item,
        sub: { id: normalizedOcc.subscription_id || 'unknown', role: 'worker', enabled: true, rules: {} },
        nowMs: ts,
      });
      if (stageCheck.state === SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL && stageCheck.reason !== 'off_stage') {
        return true;
      }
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
  nowMs = Date.now(),
  onAlert = null,
} = {}) {
  if (!db || !scopeKey) return { expiredAlerts: [], noProgressAlerts: [] };
  const ts = Number(nowMs) || Date.now();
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
            signalsByNumber,
            dag,
            specialistGateResult,
            effectiveSpecialistSubs,
            staleLeaseKv,
            ts,
          })
        ) {
          if (occ.key) deliveredKeys.push(occ.key);
          continue;
        }

        const unconfirmed = isOccupancyUnconfirmed(db, scopeKey, occ, lifecycleEntry, signalsByNumber);
        const payload = buildExpiredOccupancyPayload(occ, scopeKey, repo, ts, { unconfirmed });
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

  const thresholdMs = resolveNoProgressAlertMs(cfg);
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
        : classifySlotLifecycle({
            occ,
            item,
            sub,
            signals: signalsByNumber?.get(num) || null,
            dagMeta: dag?.metaByNumber?.get(num) || null,
            nowMs: ts,
          });
    if (!lifecycleEntry) continue;

    if (
      lifecycleEntry.state === SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL ||
      lifecycleEntry.state === SLOT_LIFECYCLE_STATES.FINISHED_IDLE ||
      lifecycleEntry.state === SLOT_LIFECYCLE_STATES.EXPIRED_EXECUTION
    ) {
      continue;
    }
    if (
      lifecycleEntry.state === SLOT_LIFECYCLE_STATES.WORKING &&
      (lifecycleEntry.reason === 'host_busy' || lifecycleEntry.liveness?.state === 'busy')
    ) {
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
    const unit = String(occ.unit || sub.unit || '').trim() || 'unknown';
    if (hasActiveStaleLeaseAlert(staleLeaseKv, scopeKey, num, slot, unit)) {
      continue;
    }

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
