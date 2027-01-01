import { extractLinkedIssueNumbers } from './channels/engine/anchoring.mjs';
import { EXPIRED_OCCUPANCY_ALERTS_KV } from './db/occupancy-alerts.mjs';
import { matchesLabelCompoundRule } from './rule-engine.mjs';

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
  let maxMs = 0;
  // Query SQLite MAX(created_at_ms) via DispatchDb so issues with >200 events are never truncated.
  if (typeof db?.getMaxRepoEventCreatedAtMs === 'function') {
    const dbMax = Number(db.getMaxRepoEventCreatedAtMs(scopeKey, number) || 0);
    if (dbMax > maxMs) maxMs = dbMax;
  } else if (typeof db?.listRepoEvents === 'function') {
    const allEvents = db.listRepoEvents(scopeKey, number, { limit: null });
    for (const ev of Array.isArray(allEvents) ? allEvents : []) {
      const evMs = Number(ev?.created_at_ms || 0);
      if (evMs > maxMs) maxMs = evMs;
    }
  }
  if (eventsByNumber instanceof Map && eventsByNumber.has(number)) {
    for (const ev of eventsByNumber.get(number) || []) {
      const evMs = Number(ev?.created_at_ms || 0);
      if (evMs > maxMs) maxMs = evMs;
    }
  }
  return maxMs;
}

function buildExpiredOccupancyPayload(occ, scopeKey, repo, ts) {
  const num = Number(occ.number || 0);
  const unit = String(occ.unit || '').trim() || 'unknown';
  const slot = String(occ.slot || 'default').trim() || 'default';
  const subId = String(occ.subscriptionId || occ.subscription_id || '').trim();
  const acquiredAt = Number(occ.acquiredAt || occ.acquired_at || 0);
  const expiredAt = Number(occ.expiredAt || occ.expiresAt || occ.expires_at || ts);
  const elapsedMin = acquiredAt > 0 ? Math.max(1, Math.round((expiredAt - acquiredAt) / 60_000)) : 0;
  const alertKey = `expired_occ:${occ.key || `${scopeKey}#${num}:${subId}:${slot}:${acquiredAt}`}`;
  const alertTitle = `占用超时提醒: ${repo}#${num}`;
  const alertText = [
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
  subs = [],
  nowMs = Date.now(),
  onAlert = null,
  matchRuleFn = matchesLabelCompoundRule,
} = {}) {
  if (!db || !scopeKey) return { expiredAlerts: [], noProgressAlerts: [] };
  const ts = Number(nowMs) || Date.now();
  const expiredAlerts = [];
  const noProgressAlerts = [];

  let pendingExpired = [];
  let usedPeekAck = false;
  if (typeof db.peekExpiredOccupancyAlerts === 'function' && typeof db.ackExpiredOccupancyAlerts === 'function') {
    pendingExpired = db.peekExpiredOccupancyAlerts(scopeKey);
    usedPeekAck = true;
  } else if (typeof db.drainExpiredOccupancyAlerts === 'function') {
    pendingExpired = db.drainExpiredOccupancyAlerts(scopeKey, ts);
  }

  if (pendingExpired.length > 0) {
    const ackedKeys = [];
    const requeueEntries = [];
    try {
      for (let i = 0; i < pendingExpired.length; i += 1) {
        const occ = pendingExpired[i];
        const payload = buildExpiredOccupancyPayload(occ, scopeKey, repo, ts);
        let alertOk = true;
        if (typeof onAlert === 'function') {
          try {
            const alertRes = await onAlert(payload);
            alertOk = isAlertSendSucceeded(alertRes);
          } catch (err) {
            if (!usedPeekAck) {
              for (let j = i; j < pendingExpired.length; j += 1) {
                requeueEntries.push(pendingExpired[j]);
              }
            }
            throw err;
          }
        }
        if (alertOk) {
          if (occ.key) ackedKeys.push(occ.key);
          expiredAlerts.push(payload);
        } else if (!usedPeekAck) {
          requeueEntries.push(occ);
        }
      }
    } finally {
      if (usedPeekAck && ackedKeys.length > 0) {
        if (typeof db.ackExpiredOccupancyAlerts === 'function') {
          db.ackExpiredOccupancyAlerts(scopeKey, ackedKeys, ts);
        }
      } else if (!usedPeekAck && requeueEntries.length > 0 && typeof db.setKv === 'function') {
        const cur = typeof db.getKv === 'function' ? db.getKv(EXPIRED_OCCUPANCY_ALERTS_KV, {}) : {};
        const next = cur && typeof cur === 'object' && !Array.isArray(cur) ? { ...cur } : {};
        for (const entry of requeueEntries) {
          if (entry?.key) next[entry.key] = entry;
        }
        db.setKv(EXPIRED_OCCUPANCY_ALERTS_KV, next, ts);
      }
    }
  }

  const thresholdMs = resolveNoProgressAlertMs(cfg);
  const activeOccupancies =
    typeof db.listActiveOccupancy === 'function' ? db.listActiveOccupancy({ scopeKey, nowMs: ts }) : [];

  const itemsList = activeOccupancies.length === 0
    ? []
    : Array.isArray(items) && items.length > 0
      ? items
      : typeof db.listRepoItems === 'function'
        ? db.listRepoItems({ scopeKey, limit: 300 })
        : [];
  const itemsByNumber = new Map(itemsList.map((it) => [Number(it.number), it]));
  const maxLinkedPrUpdatedByNumber =
    activeOccupancies.length > 0 ? buildLinkedPrUpdatedMap(db, scopeKey, itemsList) : new Map();
  const subsById = new Map(
    (Array.isArray(subs) ? subs : []).filter(Boolean).map((s) => [String(s.id || '').trim(), s])
  );
  const matchFn = typeof matchRuleFn === 'function' ? matchRuleFn : matchesLabelCompoundRule;

  const rawDedup = typeof db.getKv === 'function' ? db.getKv(NO_PROGRESS_ALERT_DEDUP_KV, {}) : {};
  const dedupStore =
    rawDedup && typeof rawDedup === 'object' && !Array.isArray(rawDedup) ? { ...rawDedup } : {};
  const activeKeys = new Set();
  let dedupChanged = false;

  for (const occ of activeOccupancies) {
    const num = Number(occ.number || 0);
    if (!Number.isInteger(num) || num <= 0) continue;
    const item = itemsByNumber.get(num) || (typeof db.getRepoItem === 'function' ? db.getRepoItem(scopeKey, num) : null);
    if (!item || item.state !== 'open') continue;

    const subId = String(occ.subscription_id || '').trim();
    const sub = subsById.get(subId);
    if (!sub || sub.enabled === false || !matchFn(item, sub.rules || {})) continue;

    const dedupKey = buildNoProgressDedupKey(scopeKey, num, occ);
    activeKeys.add(dedupKey);
    if (Number(dedupStore[dedupKey]?.alertedAt || 0) > 0) continue;

    const acquiredAt = Number(occ.acquired_at || 0);
    const maxEventMs = resolveMaxEventMs(db, scopeKey, num, eventsByNumber);
    const maxLinkedPrUpdatedMs = Number(maxLinkedPrUpdatedByNumber.get(num) || 0);
    const lastActivityMs = Math.max(acquiredAt, maxEventMs, maxLinkedPrUpdatedMs);
    const elapsedMs = ts - lastActivityMs;
    if (elapsedMs < thresholdMs) continue;

    const elapsedMin = Math.max(1, Math.floor(elapsedMs / 60_000));
    const unit = String(occ.unit || sub.unit || '').trim() || 'unknown';
    const slot = String(occ.slot || 'default').trim() || 'default';
    const alertKey = `no_progress:${dedupKey}`;
    const alertTitle = `任务停滞预警: ${repo}#${num}`;
    const alertText = [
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
