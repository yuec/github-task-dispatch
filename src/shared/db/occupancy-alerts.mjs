import { getKv, setKv } from './coordination.mjs';

export const EXPIRED_OCCUPANCY_ALERTS_KV = 'expired_occupancy_alerts';
export const MAX_EXPIRED_OCCUPANCY_ALERTS = 1000;

function runInSavepoint(conn, spName, fn) {
  conn.exec(`SAVEPOINT ${spName}`);
  try {
    const result = fn();
    conn.exec(`RELEASE SAVEPOINT ${spName}`);
    return result;
  } catch (err) {
    try {
      conn.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
      conn.exec(`RELEASE SAVEPOINT ${spName}`);
    } catch (rbErr) {
      if (err && typeof err === 'object') {
        err.rollbackError = rbErr?.message || String(rbErr);
      }
    }
    throw err;
  }
}

function normalizeScopeKey(scopeInput) {
  if (typeof scopeInput === 'string') return scopeInput.trim();
  if (scopeInput && typeof scopeInput === 'object') {
    return String(scopeInput.scopeKey || scopeInput.scope_key || '').trim();
  }
  return '';
}

function evictOldestExpiredAlerts(store, maxEntries = MAX_EXPIRED_OCCUPANCY_ALERTS) {
  const keys = Object.keys(store);
  if (keys.length <= maxEntries) return store;
  const sorted = keys
    .map((key) => {
      const v = store[key] || {};
      const expiredAt = Number(v.expiredAt ?? v.expiresAt ?? v.expires_at ?? 0);
      const acquiredAt = Number(v.acquiredAt ?? v.acquired_at ?? 0);
      return { key, expiredAt, acquiredAt };
    })
    .sort((a, b) => a.expiredAt - b.expiredAt || a.acquiredAt - b.acquiredAt);
  const removeCount = sorted.length - maxEntries;
  for (let i = 0; i < removeCount; i += 1) {
    delete store[sorted[i].key];
  }
  return store;
}

/**
 * Capture expired busy occupancy rows into KV atomically via SAVEPOINT before deleting them.
 * Released rows are deleted without emitting expired occupancy alerts.
 */
export function reapExpiredOccupancyWithAlerts(conn, nowMs = Date.now()) {
  const ts = Number(nowMs) || Date.now();
  return runInSavepoint(conn, 'gtd_reap_expired_occ', () => {
    const expiredBusyRows = conn
      .prepare(
        `SELECT member_id, subscription_id, scope_key, git_host, account_id, repo, number, slot,
                conversation_id, delivery_id, unit, acquired_at, expires_at
         FROM worker_occupancy
         WHERE status = 'busy' AND expires_at <= ?`
      )
      .all(ts);

    if (expiredBusyRows.length > 0) {
      const rawStore = getKv(conn, EXPIRED_OCCUPANCY_ALERTS_KV, {});
      const nextStore =
        rawStore && typeof rawStore === 'object' && !Array.isArray(rawStore) ? { ...rawStore } : {};

      for (const row of expiredBusyRows) {
        const scopeKey = String(row.scope_key || '').trim();
        const number = Number(row.number || 0);
        const subscriptionId = String(row.subscription_id || '').trim();
        const slot = String(row.slot || 'default').trim() || 'default';
        const acquiredAt = Number(row.acquired_at || 0);
        const expiresAt = Number(row.expires_at || 0);
        const key = `${scopeKey}#${number}:${subscriptionId}:${slot}:${acquiredAt}`;
        nextStore[key] = {
          key,
          scopeKey,
          repo: String(row.repo || '').trim(),
          number,
          subscriptionId,
          subscription_id: subscriptionId,
          memberId: String(row.member_id || '').trim(),
          slot,
          unit: String(row.unit || '').trim() || 'unknown',
          conversationId: String(row.conversation_id || '').trim(),
          deliveryId: String(row.delivery_id || '').trim(),
          acquiredAt,
          acquired_at: acquiredAt,
          expiresAt,
          expires_at: expiresAt,
          expiredAt: ts,
        };
      }

      evictOldestExpiredAlerts(nextStore, MAX_EXPIRED_OCCUPANCY_ALERTS);
      setKv(conn, EXPIRED_OCCUPANCY_ALERTS_KV, nextStore, ts);
    }

    const res = conn
      .prepare(`DELETE FROM worker_occupancy WHERE status = 'released' OR expires_at <= ?`)
      .run(ts);
    return Number(res?.changes || 0);
  });
}

/**
 * Atomically extract and delete expired occupancy alerts matching scopeKey inside a SAVEPOINT.
 */
export function drainExpiredOccupancyAlerts(conn, scopeInput, nowMs = Date.now()) {
  const scopeKey = normalizeScopeKey(scopeInput);
  if (!scopeKey) return [];
  const ts = Number(nowMs) || Date.now();
  return runInSavepoint(conn, 'gtd_drain_expired_occ', () => {
    const rawStore = getKv(conn, EXPIRED_OCCUPANCY_ALERTS_KV, {});
    if (!rawStore || typeof rawStore !== 'object' || Array.isArray(rawStore)) {
      return [];
    }
    const drained = [];
    const remaining = {};
    const prefix = `${scopeKey}#`;
    for (const [key, entry] of Object.entries(rawStore)) {
      const entryScope = String(entry?.scopeKey || entry?.scope_key || '').trim();
      const belongsToScope = entryScope ? entryScope === scopeKey : key.startsWith(prefix);
      if (belongsToScope) {
        drained.push({ ...(entry && typeof entry === 'object' ? entry : {}), key });
      } else {
        remaining[key] = entry;
      }
    }
    if (drained.length > 0) {
      setKv(conn, EXPIRED_OCCUPANCY_ALERTS_KV, remaining, ts);
    }
    drained.sort(
      (a, b) =>
        Number(a.acquiredAt ?? a.acquired_at ?? 0) - Number(b.acquiredAt ?? b.acquired_at ?? 0) ||
        Number(a.number || 0) - Number(b.number || 0)
    );
    return drained;
  });
}
