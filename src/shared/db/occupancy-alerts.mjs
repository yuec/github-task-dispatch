import {
  SLOT_LIFECYCLE_STATES,
  buildLifecycleSlotKey,
  classifySlotLifecycle,
} from '../slot-lifecycle.mjs';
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

function entryBelongsToScope(key, entry, scopeKey) {
  const entryScope = String(entry?.scopeKey || entry?.scope_key || '').trim();
  return entryScope ? entryScope === scopeKey : key.startsWith(`${scopeKey}#`);
}

function sortAlertEntries(entries) {
  return entries.sort(
    (a, b) =>
      Number(a.acquiredAt ?? a.acquired_at ?? 0) - Number(b.acquiredAt ?? b.acquired_at ?? 0) ||
      Number(a.number || 0) - Number(b.number || 0)
  );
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

const DEFAULT_EXPIRED_SUPPRESS_ACTIVITY_MS = 30 * 60_000;

function lookupLifecycleForExpiredRow(lifecycleBySlot, row) {
  if (!(lifecycleBySlot instanceof Map) || lifecycleBySlot.size === 0) return null;
  const entry = lifecycleBySlot.get(buildLifecycleSlotKey(row)) || null;
  if (!entry) return null;
  const rowDeliv = String(row?.delivery_id || '').trim();
  const entryDeliv = String(entry?.occ?.delivery_id || '').trim();
  if (rowDeliv && entryDeliv && rowDeliv !== entryDeliv) return null;
  const rowAcq = Number(row?.acquired_at || 0);
  const entryAcq = Number(entry?.occ?.acquired_at || 0);
  if (rowAcq > 0 && entryAcq > 0 && rowAcq !== entryAcq) return null;
  return entry;
}

function shouldSuppressExpiredLifecycleEntry(lifecycle, row, ts, suppressActivityMs) {
  if (lifecycle.state !== SLOT_LIFECYCLE_STATES.EXPIRED_EXECUTION) return true;
  if (lifecycle.specialistDeferred) return true;
  const livenessState = String(lifecycle.liveness?.state || '').trim();
  if (livenessState === 'busy' || livenessState === 'grace') return true;
  const lastBusyAt = Number(lifecycle.lastBusyAt || 0);
  if (lastBusyAt > 0 && ts - lastBusyAt < suppressActivityMs) return true;
  const acquiredAt = Number(row?.acquired_at || 0);
  const activityMs = Number(lifecycle.activityMs || 0);
  if (activityMs > acquiredAt && ts - activityMs < suppressActivityMs) return true;
  return false;
}

function getRepoItemLookupStmt(conn, itemStmtRef) {
  if (itemStmtRef.stmt === undefined) {
    const hasTable = conn
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'repo_items'")
      .get();
    itemStmtRef.stmt = hasTable
      ? conn.prepare('SELECT * FROM repo_items WHERE scope_key = ? AND number = ?')
      : null;
  }
  return itemStmtRef.stmt;
}

/**
 * Capture expired busy occupancy rows into KV atomically via SAVEPOINT before deleting them.
 * Released rows and waiting/closed/done/finished rows are deleted without emitting expired occupancy alerts.
 */
export function reapExpiredOccupancyWithAlerts(conn, nowMs = Date.now(), opts = {}) {
  const ts = Number(nowMs) || Date.now();
  const cleanScopeKey = normalizeScopeKey(opts?.scopeKey ?? opts?.scope_key ?? '');
  const lifecycleBySlot = opts?.lifecycleBySlot instanceof Map ? opts.lifecycleBySlot : null;
  const suppressActivityMs =
    Number(opts?.noProgressAlertMs) > 0
      ? Number(opts.noProgressAlertMs)
      : DEFAULT_EXPIRED_SUPPRESS_ACTIVITY_MS;
  return runInSavepoint(conn, 'gtd_reap_expired_occ', () => {
    const expiredBusyRows = cleanScopeKey
      ? conn
          .prepare(
            `SELECT member_id, subscription_id, scope_key, git_host, account_id, repo, number, slot,
                    conversation_id, delivery_id, unit, acquired_at, expires_at
             FROM worker_occupancy
             WHERE scope_key = ? AND status = 'busy' AND expires_at <= ?`
          )
          .all(cleanScopeKey, ts)
      : conn
          .prepare(
            `SELECT member_id, subscription_id, scope_key, git_host, account_id, repo, number, slot,
                    conversation_id, delivery_id, unit, acquired_at, expires_at
             FROM worker_occupancy
             WHERE status = 'busy' AND expires_at <= ?`
          )
          .all(ts);

    const itemStmtRef = { stmt: undefined };
    const eligibleRows = [];
    for (const row of expiredBusyRows) {
      const lifecycle = lookupLifecycleForExpiredRow(lifecycleBySlot, row);
      if (lifecycle) {
        if (shouldSuppressExpiredLifecycleEntry(lifecycle, row, ts, suppressActivityMs)) continue;
      } else {
        const stmt = getRepoItemLookupStmt(conn, itemStmtRef);
        const itemRow = stmt
          ? stmt.get(String(row.scope_key || '').trim(), Number(row.number || 0))
          : null;
        if (itemRow) {
          const decision = classifySlotLifecycle({
            occ: row,
            item: itemRow,
            sub: { id: String(row.subscription_id || '').trim() || 'unknown', role: 'worker', enabled: true, rules: {} },
            nowMs: ts,
          });
          if (decision.state !== SLOT_LIFECYCLE_STATES.EXPIRED_EXECUTION) continue;
        }
      }
      eligibleRows.push({ row, lifecycle });
    }

    if (eligibleRows.length > 0) {
      const rawStore = getKv(conn, EXPIRED_OCCUPANCY_ALERTS_KV, {});
      const nextStore =
        rawStore && typeof rawStore === 'object' && !Array.isArray(rawStore) ? { ...rawStore } : {};

      for (const { row, lifecycle } of eligibleRows) {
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
          unit: String(row.unit || '').trim(),
          conversationId: String(row.conversation_id || '').trim(),
          deliveryId: String(row.delivery_id || '').trim(),
          ...(lifecycle?.dispatchLogStatus ? { dispatchLogStatus: lifecycle.dispatchLogStatus } : {}),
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

    const res = cleanScopeKey
      ? conn
          .prepare(`DELETE FROM worker_occupancy WHERE scope_key = ? AND (status = 'released' OR expires_at <= ?)`)
          .run(cleanScopeKey, ts)
      : conn
          .prepare(`DELETE FROM worker_occupancy WHERE status = 'released' OR expires_at <= ?`)
          .run(ts);
    return Number(res?.changes || 0);
  });
}

/**
 * Atomically extract and delete expired occupancy alerts matching scopeKey inside a SAVEPOINT.
 * When options.keys is provided, only those delivered keys are drained; an empty key set is a no-op.
 */
export function drainExpiredOccupancyAlerts(conn, scopeInput, nowMsOrOpts = Date.now(), maybeOpts = undefined) {
  const scopeKey = normalizeScopeKey(scopeInput);
  if (!scopeKey) return [];
  const isOptsObj = Boolean(nowMsOrOpts && typeof nowMsOrOpts === 'object' && !(nowMsOrOpts instanceof Date));
  const opts = isOptsObj ? nowMsOrOpts : maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {};
  const rawNow = isOptsObj ? opts.nowMs : nowMsOrOpts;
  const ts = Number(rawNow) || Date.now();
  const hasKeyFilter = opts.keys !== undefined && opts.keys !== null;
  const keySet = hasKeyFilter
    ? new Set(Array.from(opts.keys, (k) => String(k || '').trim()).filter(Boolean))
    : null;
  if (hasKeyFilter && keySet.size === 0) return [];

  return runInSavepoint(conn, 'gtd_drain_expired_occ', () => {
    const rawStore = getKv(conn, EXPIRED_OCCUPANCY_ALERTS_KV, {});
    if (!rawStore || typeof rawStore !== 'object' || Array.isArray(rawStore)) {
      return [];
    }
    const drained = [];
    const remaining = {};
    for (const [key, entry] of Object.entries(rawStore)) {
      if (entryBelongsToScope(key, entry, scopeKey) && (!hasKeyFilter || keySet.has(key))) {
        drained.push({ ...(entry && typeof entry === 'object' ? entry : {}), key });
      } else {
        remaining[key] = entry;
      }
    }
    if (drained.length > 0) {
      setKv(conn, EXPIRED_OCCUPANCY_ALERTS_KV, remaining, ts);
    }
    return sortAlertEntries(drained);
  });
}

/**
 * Read expired occupancy alerts matching scopeKey without deleting them from KV.
 */
export function peekExpiredOccupancyAlerts(conn, scopeInput) {
  const scopeKey = normalizeScopeKey(scopeInput);
  if (!scopeKey) return [];
  const rawStore = getKv(conn, EXPIRED_OCCUPANCY_ALERTS_KV, {});
  if (!rawStore || typeof rawStore !== 'object' || Array.isArray(rawStore)) {
    return [];
  }
  const matched = [];
  for (const [key, entry] of Object.entries(rawStore)) {
    if (entryBelongsToScope(key, entry, scopeKey)) {
      matched.push({ ...(entry && typeof entry === 'object' ? entry : {}), key });
    }
  }
  return sortAlertEntries(matched);
}

/**
 * List all busy occupancy rows for a scope (including expired rows) without filtering by expires_at.
 */
export function listBusyOccupancyForScope(conn, scopeInput) {
  const scopeKey = normalizeScopeKey(scopeInput);
  if (!scopeKey) return [];
  return conn
    .prepare(
      `SELECT * FROM worker_occupancy
       WHERE scope_key = ? AND status = 'busy'
       ORDER BY acquired_at ASC`
    )
    .all(scopeKey);
}

/**
 * Silently delete terminal or waiting occupancy rows without writing expired_occupancy_alerts.
 */
export function silentlyReleaseOccupancyRows(conn, rows = []) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  if (list.length === 0) return 0;
  return runInSavepoint(conn, 'gtd_silent_release_occ', () => {
    const stmt = conn.prepare(
      `DELETE FROM worker_occupancy
       WHERE member_id = ?
         AND subscription_id = ?
         AND scope_key = ?
         AND number = ?
         AND slot = ?
         AND acquired_at = ?
         AND expires_at = ?
         AND COALESCE(conversation_id, '') = ?
         AND COALESCE(delivery_id, '') = ?
         AND status = 'busy'`
    );
    let deleted = 0;
    for (const row of list) {
      if (row.status && row.status !== 'busy') continue;
      const res = stmt.run(
        String(row.member_id || ''),
        String(row.subscription_id || ''),
        String(row.scope_key || ''),
        Number(row.number || 0),
        String(row.slot || 'default'),
        Number(row.acquired_at || 0),
        Number(row.expires_at || 0),
        String(row.conversation_id ?? ''),
        String(row.delivery_id ?? '')
      );
      deleted += Number(res?.changes || 0);
    }
    return deleted;
  });
}

/**
 * Query the true maximum repo_events.created_at_ms for an issue without the 200-row listRepoEvents limit.
 */
export function getMaxRepoEventCreatedAtMs(conn, scopeInput, number) {
  const scopeKey = normalizeScopeKey(scopeInput);
  const num = Number(number);
  if (!scopeKey || !Number.isFinite(num) || num <= 0) return 0;
  const row = conn
    .prepare('SELECT MAX(created_at_ms) AS max_ms FROM repo_events WHERE scope_key = ? AND number = ?')
    .get(scopeKey, num);
  return Number(row?.max_ms || 0);
}
