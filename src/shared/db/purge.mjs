import { resolveSubscriptionScopeKey } from '../scope-key.mjs';
import { getKv, requireScopeParts, setKv } from './coordination.mjs';

const SUB_ID_COLLECT_TABLES = [
  'subscription_items',
  'label_epochs',
  'worker_occupancy',
  'dispatch_log',
  'task_channel_threads',
  'channel_escalation_log',
  'lease_watchdog_log',
];

const SUB_DELETE_TABLES = [
  'subscription_items',
  'label_epochs',
  'worker_occupancy',
  'dispatch_log',
  'channel_cursors',
  'channel_messages',
  'channel_inbox',
  'task_channel_threads',
  'channel_escalation_log',
  'lease_watchdog_log',
];

function cleanObjectKvByScope(conn, key, matcherFn, ts) {
  const cur = getKv(conn, key, null);
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return [];
  let changed = false;
  const next = {};
  const removed = [];
  for (const [k, v] of Object.entries(cur)) {
    if (matcherFn(k, v)) {
      changed = true;
      removed.push([k, v]);
      continue;
    }
    next[k] = v;
  }
  if (changed) {
    setKv(conn, key, next, ts);
  }
  return removed;
}

function recordRemovedPendingRebindRevisions(conn, removedEntries, ts) {
  if (!Array.isArray(removedEntries) || removedEntries.length === 0) return;
  const curRevs = getKv(conn, 'pending_rebind_revisions', null);
  const nextRevs = curRevs && typeof curRevs === 'object' && !Array.isArray(curRevs) ? { ...curRevs } : {};
  let changed = false;
  for (const [k, v] of removedEntries) {
    const rev = v && typeof v === 'object' ? Number(v.revision || 0) : 0;
    if (rev > (Number(nextRevs[k] || 0) || 0)) {
      nextRevs[k] = rev;
      changed = true;
    }
  }
  if (changed) {
    setKv(conn, 'pending_rebind_revisions', nextRevs, ts);
  }
}

/**
 * Purge all cached Layer 1, Layer 2, channel, and all 10 repo-keyed KV records
 * for a removed repository scopeKey atomically (outbound-only for issue_dependencies).
 */
export function deleteRepoData(conn, scopeInput, { subscriptionIds = [], nowMs = Date.now() } = {}) {
  if (!scopeInput) {
    return { deletedItems: 0, deletedEvents: 0, deletedLogs: 0, deletedOccupancies: 0 };
  }
  const { scopeKey } = requireScopeParts(scopeInput, 'deleteRepoData');
  const ts = Number(nowMs) || Date.now();

  conn.exec('BEGIN IMMEDIATE');
  try {
    const subIdSet = new Set(
      Array.isArray(subscriptionIds)
        ? subscriptionIds.map((s) => String(s || '').trim()).filter(Boolean)
        : []
    );
    for (const table of SUB_ID_COLLECT_TABLES) {
      const rows = conn
        .prepare(`SELECT DISTINCT subscription_id FROM ${table} WHERE scope_key = ?`)
        .all(scopeKey);
      for (const row of rows) {
        const sid = String(row?.subscription_id || '').trim();
        if (sid) subIdSet.add(sid);
      }
    }

    conn.prepare('DELETE FROM repos_sync_state WHERE scope_key = ?').run(scopeKey);
    const itemsRes = conn.prepare('DELETE FROM repo_items WHERE scope_key = ?').run(scopeKey);
    const eventsRes = conn.prepare('DELETE FROM repo_events WHERE scope_key = ?').run(scopeKey);
    // Outbound only: preserve inbound rows where other repos depend on this scopeKey.
    conn.prepare('DELETE FROM issue_dependencies WHERE scope_key = ?').run(scopeKey);
    conn.prepare('DELETE FROM github_project_mirrors WHERE scope_key = ?').run(scopeKey);
    conn.prepare('DELETE FROM subscription_items WHERE scope_key = ?').run(scopeKey);
    conn.prepare('DELETE FROM label_epochs WHERE scope_key = ?').run(scopeKey);
    const occRes = conn.prepare('DELETE FROM worker_occupancy WHERE scope_key = ?').run(scopeKey);
    const logsRes = conn.prepare('DELETE FROM dispatch_log WHERE scope_key = ?').run(scopeKey);
    conn.prepare('DELETE FROM task_channel_threads WHERE scope_key = ?').run(scopeKey);
    conn.prepare('DELETE FROM channel_escalation_log WHERE scope_key = ?').run(scopeKey);
    conn.prepare('DELETE FROM lease_watchdog_log WHERE scope_key = ?').run(scopeKey);
    conn.prepare('DELETE FROM active_panes WHERE scope_key = ?').run(scopeKey);

    conn.prepare('DELETE FROM channel_cursors WHERE scope_key = ?').run(scopeKey);
    conn.prepare('DELETE FROM channel_inbox WHERE scope_key = ?').run(scopeKey);
    for (const sid of subIdSet) {
      conn.prepare('DELETE FROM channel_cursors WHERE subscription_id = ?').run(sid);
      conn.prepare('DELETE FROM channel_messages WHERE subscription_id = ?').run(sid);
      conn.prepare('DELETE FROM channel_inbox WHERE subscription_id = ?').run(sid);
    }

    for (const directKey of [
      'repo_local_paths',
      'repo_dependency_warnings',
      'factory_config_sync',
      'github_identity_mismatches',
      'github_project_sync_state',
    ]) {
      cleanObjectKvByScope(conn, directKey, (k, v) => k === scopeKey || v?.scopeKey === scopeKey, ts);
    }

    cleanObjectKvByScope(
      conn,
      'conversation_repo_bindings',
      (_k, v) => Boolean(v && typeof v === 'object' && v.scopeKey === scopeKey),
      ts
    );

    const removedPending = cleanObjectKvByScope(
      conn,
      'pending_rebinds',
      (_k, v) =>
        Boolean(
          v &&
            typeof v === 'object' &&
            (v.scopeKey === scopeKey || subIdSet.has(String(v.subscriptionId || '').trim()))
        ),
      ts
    );
    recordRemovedPendingRebindRevisions(conn, removedPending, ts);

    const pendingAnchors = getKv(conn, 'pending_thread_anchors', null);
    if (Array.isArray(pendingAnchors)) {
      const nextAnchors = pendingAnchors.filter(
        (item) => !(item && typeof item === 'object' && (item.scopeKey === scopeKey || subIdSet.has(String(item.subscriptionId || '').trim())))
      );
      if (nextAnchors.length !== pendingAnchors.length) {
        setKv(conn, 'pending_thread_anchors', nextAnchors, ts);
      }
    }

    cleanObjectKvByScope(
      conn,
      'dag_alert_dedup',
      (k, v) =>
        k === scopeKey ||
        k.startsWith(`cycle:${scopeKey}:`) ||
        k.startsWith(`inflight:${scopeKey}#`) ||
        v?.scopeKey === scopeKey,
      ts
    );

    cleanObjectKvByScope(
      conn,
      'pr_misplaced_work_alert_dedup',
      (k, v) =>
        k === scopeKey ||
        k.startsWith(`pr_misplaced_work:${scopeKey}#`) ||
        k.startsWith(`pr_misplaced_stage:${scopeKey}#`) ||
        k.startsWith(`pr_misplaced_wake:${scopeKey}#`) ||
        v?.scopeKey === scopeKey,
      ts
    );

    conn.exec('COMMIT');

    return {
      deletedItems: Number(itemsRes?.changes || 0),
      deletedEvents: Number(eventsRes?.changes || 0),
      deletedLogs: Number(logsRes?.changes || 0),
      deletedOccupancies: Number(occRes?.changes || 0),
    };
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Purge subscription-scoped caches when a subscription is deleted.
 */
export function deleteSubscriptionData(conn, subscriptionId) {
  const subId = String(subscriptionId || '').trim();
  if (!subId) return 0;
  conn.exec('BEGIN IMMEDIATE');
  try {
    let total = 0;
    for (const table of SUB_DELETE_TABLES) {
      const res = conn.prepare(`DELETE FROM ${table} WHERE subscription_id = ?`).run(subId);
      total += Number(res?.changes || 0);
    }
    const nowTs = Date.now();
    const removedPending = cleanObjectKvByScope(
      conn,
      'pending_rebinds',
      (k, v) => {
        if (v && typeof v === 'object' && typeof v.subscriptionId === 'string' && v.subscriptionId.trim()) {
          return v.subscriptionId.trim() === subId;
        }
        return k === `${subId}:`;
      },
      nowTs
    );
    recordRemovedPendingRebindRevisions(conn, removedPending, nowTs);
    conn.exec('COMMIT');
    return total;
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

const FULL_SCOPED_TABLES = [
  'repos_sync_state',
  'repo_items',
  'repo_events',
  'subscription_items',
  'label_epochs',
  'worker_occupancy',
  'dispatch_log',
  'task_channel_threads',
  'channel_escalation_log',
  'lease_watchdog_log',
  'github_project_mirrors',
  'issue_dependencies',
];

const SCOPE_KEY_ONLY_TABLES = ['channel_cursors', 'channel_inbox', 'active_panes'];

function rewriteScopedTextKey(rawKey, oldScopeKey, newScopeKey) {
  const key = String(rawKey || '');
  if (!key || !key.includes(oldScopeKey)) return key;
  return key
    .replaceAll(`:${oldScopeKey}#`, `:${newScopeKey}#`)
    .replaceAll(`:${oldScopeKey}:`, `:${newScopeKey}:`)
    .replaceAll(`watchdog:${oldScopeKey}#`, `watchdog:${newScopeKey}#`)
    .replaceAll(`factory_lease:${oldScopeKey}#`, `factory_lease:${newScopeKey}#`);
}

function migrateObjectKvKey(conn, kvKey, oldScopeKey, newScopeKey, ts, mapEntryFn) {
  const cur = getKv(conn, kvKey, null);
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return;
  let changed = false;
  const next = {};
  for (const [k, v] of Object.entries(cur)) {
    const mapped = mapEntryFn(k, v);
    if (!mapped) {
      next[k] = v;
      continue;
    }
    if (mapped.key !== k || mapped.value !== v) changed = true;
    next[mapped.key] = mapped.value;
  }
  if (changed) {
    setKv(conn, kvKey, next, ts);
  }
}

function patchNestedMismatchScope(bucket, newScopeKey) {
  if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return bucket;
  if ('scopeKey' in bucket) {
    return { ...bucket, scopeKey: newScopeKey };
  }
  const out = {};
  for (const [k, v] of Object.entries(bucket)) {
    out[k] = v && typeof v === 'object' ? { ...v, scopeKey: newScopeKey } : v;
  }
  return out;
}

/**
 * Atomically migrate all 18-table records, locks, and 10 repo-keyed KV entries
 * from `oldScopeInput` to `newScopeInput`, failing closed if the target scope already has rows.
 */
export function rescopeRepoData(conn, oldScopeInput, newScopeInput, { nowMs = Date.now() } = {}) {
  const oldParts = requireScopeParts(oldScopeInput, 'rescopeRepoData.old');
  const newParts = requireScopeParts(newScopeInput, 'rescopeRepoData.new');
  if (oldParts.scopeKey === newParts.scopeKey) {
    return { migrated: false, oldScopeKey: oldParts.scopeKey, newScopeKey: newParts.scopeKey };
  }
  if (oldParts.repo.toLowerCase() !== newParts.repo.toLowerCase()) {
    throw new Error(
      `Cannot re-scope different repositories "${oldParts.scopeKey}" -> "${newParts.scopeKey}"`
    );
  }

  const ts = Number(nowMs) || Date.now();
  conn.exec('BEGIN IMMEDIATE');
  try {
    for (const table of [...FULL_SCOPED_TABLES, ...SCOPE_KEY_ONLY_TABLES]) {
      const hit = conn
        .prepare(`SELECT 1 AS found FROM ${table} WHERE scope_key = ? LIMIT 1`)
        .get(newParts.scopeKey);
      if (hit) {
        throw new Error(
          `Cannot re-scope "${oldParts.scopeKey}" to "${newParts.scopeKey}": target scope already has database records in ${table}`
        );
      }
    }
    const blockerConflict = conn
      .prepare(
        `SELECT 1 AS found FROM issue_dependencies a
         JOIN issue_dependencies b
           ON a.scope_key = b.scope_key
          AND a.issue_number = b.issue_number
          AND a.blocked_by_number = b.blocked_by_number
         WHERE a.blocked_by_scope_key = ? AND b.blocked_by_scope_key = ?
         LIMIT 1`
      )
      .get(oldParts.scopeKey, newParts.scopeKey);
    if (blockerConflict) {
      throw new Error(
        `Cannot re-scope "${oldParts.scopeKey}" to "${newParts.scopeKey}": conflicting issue_dependencies blocker rows`
      );
    }

    for (const table of FULL_SCOPED_TABLES) {
      conn
        .prepare(`UPDATE ${table} SET scope_key = ?, git_host = ?, account_id = ? WHERE scope_key = ?`)
        .run(newParts.scopeKey, newParts.gitHost, newParts.accountId, oldParts.scopeKey);
    }

    conn
      .prepare('UPDATE issue_dependencies SET blocked_by_scope_key = ? WHERE blocked_by_scope_key = ?')
      .run(newParts.scopeKey, oldParts.scopeKey);

    for (const table of SCOPE_KEY_ONLY_TABLES) {
      conn
        .prepare(`UPDATE ${table} SET scope_key = ? WHERE scope_key = ?`)
        .run(newParts.scopeKey, oldParts.scopeKey);
    }

    for (const row of conn
      .prepare('SELECT id, event_key FROM dispatch_log WHERE scope_key = ?')
      .all(newParts.scopeKey)) {
      const nextKey = rewriteScopedTextKey(row.event_key, oldParts.scopeKey, newParts.scopeKey);
      if (nextKey !== row.event_key) {
        conn.prepare('UPDATE dispatch_log SET event_key = ? WHERE id = ?').run(nextKey, row.id);
      }
    }

    for (const row of conn
      .prepare('SELECT dedup_key FROM channel_escalation_log WHERE scope_key = ?')
      .all(newParts.scopeKey)) {
      const nextKey = rewriteScopedTextKey(row.dedup_key, oldParts.scopeKey, newParts.scopeKey);
      if (nextKey !== row.dedup_key) {
        conn
          .prepare('UPDATE channel_escalation_log SET dedup_key = ? WHERE dedup_key = ?')
          .run(nextKey, row.dedup_key);
      }
    }

    for (const row of conn
      .prepare('SELECT dedup_key FROM lease_watchdog_log WHERE scope_key = ?')
      .all(newParts.scopeKey)) {
      const nextKey = rewriteScopedTextKey(row.dedup_key, oldParts.scopeKey, newParts.scopeKey);
      if (nextKey !== row.dedup_key) {
        conn
          .prepare('UPDATE lease_watchdog_log SET dedup_key = ? WHERE dedup_key = ?')
          .run(nextKey, row.dedup_key);
      }
    }

    for (const prefix of ['sync:', 'tick:']) {
      const oldLock = `${prefix}${oldParts.scopeKey}`;
      const newLock = `${prefix}${newParts.scopeKey}`;
      const hasNew = conn.prepare('SELECT 1 AS found FROM distributed_locks WHERE lock_key = ?').get(newLock);
      if (!hasNew) {
        conn.prepare('UPDATE distributed_locks SET lock_key = ? WHERE lock_key = ?').run(newLock, oldLock);
      }
    }

    for (const directKey of [
      'repo_local_paths',
      'repo_dependency_warnings',
      'factory_config_sync',
      'github_identity_mismatches',
      'github_project_sync_state',
    ]) {
      migrateObjectKvKey(conn, directKey, oldParts.scopeKey, newParts.scopeKey, ts, (k, v) => {
        if (k !== oldParts.scopeKey && v?.scopeKey !== oldParts.scopeKey) return null;
        const nextKey = k === oldParts.scopeKey ? newParts.scopeKey : k;
        const nextVal =
          directKey === 'github_identity_mismatches'
            ? patchNestedMismatchScope(v, newParts.scopeKey)
            : v && typeof v === 'object'
              ? { ...v, scopeKey: newParts.scopeKey }
              : v;
        return { key: nextKey, value: nextVal };
      });
    }

    migrateObjectKvKey(
      conn,
      'conversation_repo_bindings',
      oldParts.scopeKey,
      newParts.scopeKey,
      ts,
      (k, v) => {
        if (!v || typeof v !== 'object' || v.scopeKey !== oldParts.scopeKey) return null;
        return {
          key: k,
          value: {
            ...v,
            scopeKey: newParts.scopeKey,
            ...(v.gitHost !== undefined ? { gitHost: newParts.gitHost } : {}),
            ...(v.accountId !== undefined ? { accountId: newParts.accountId } : {}),
          },
        };
      }
    );

    migrateObjectKvKey(
      conn,
      'pending_rebinds',
      oldParts.scopeKey,
      newParts.scopeKey,
      ts,
      (k, v) => {
        if (!v || typeof v !== 'object' || v.scopeKey !== oldParts.scopeKey) return null;
        return { key: k, value: { ...v, scopeKey: newParts.scopeKey } };
      }
    );

    const pendingAnchors = getKv(conn, 'pending_thread_anchors', null);
    if (Array.isArray(pendingAnchors)) {
      let anchorsChanged = false;
      const nextAnchors = pendingAnchors.map((item) => {
        if (item && typeof item === 'object' && item.scopeKey === oldParts.scopeKey) {
          anchorsChanged = true;
          return { ...item, scopeKey: newParts.scopeKey };
        }
        return item;
      });
      if (anchorsChanged) {
        setKv(conn, 'pending_thread_anchors', nextAnchors, ts);
      }
    }

    for (const dedupKey of ['dag_alert_dedup', 'pr_misplaced_work_alert_dedup']) {
      migrateObjectKvKey(conn, dedupKey, oldParts.scopeKey, newParts.scopeKey, ts, (k, v) => {
        const matchesKey =
          k === oldParts.scopeKey ||
          k.startsWith(`cycle:${oldParts.scopeKey}:`) ||
          k.startsWith(`inflight:${oldParts.scopeKey}#`) ||
          k.startsWith(`pr_misplaced_work:${oldParts.scopeKey}#`) ||
          k.startsWith(`pr_misplaced_stage:${oldParts.scopeKey}#`) ||
          k.startsWith(`pr_misplaced_wake:${oldParts.scopeKey}#`);
        if (!matchesKey && v?.scopeKey !== oldParts.scopeKey) return null;
        const nextKey =
          k === oldParts.scopeKey
            ? newParts.scopeKey
            : rewriteScopedTextKey(k, oldParts.scopeKey, newParts.scopeKey);
        const nextVal = v && typeof v === 'object' ? { ...v, scopeKey: newParts.scopeKey } : v;
        return { key: nextKey, value: nextVal };
      });
    }

    conn.exec('COMMIT');
    return { migrated: true, oldScopeKey: oldParts.scopeKey, newScopeKey: newParts.scopeKey };
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Update subscriptions belonging to `oldRepo` so their scopeKey/gitHost/accountId
 * stay aligned after `oldRepo` is re-scoped to `newRepo`.
 */
export function rescopeSubscriptionsInConfig(cfg, oldRepo, newRepo) {
  if (!cfg || !oldRepo?.scopeKey || !newRepo?.scopeKey || oldRepo.scopeKey === newRepo.scopeKey) {
    return cfg;
  }
  const oldAcct = String(oldRepo.githubAccountId || '').trim();
  const nextSubs = (cfg.subscriptions || []).map((s) => {
    if (!s || resolveSubscriptionScopeKey(s) !== oldRepo.scopeKey) return s;
    const subAcct = String(s.githubAccountId || '').trim();
    const shouldUpdateAcct = !subAcct || subAcct === oldAcct;
    return {
      ...s,
      scopeKey: newRepo.scopeKey,
      gitHost: newRepo.gitHost,
      accountId: newRepo.accountId,
      ...(shouldUpdateAcct ? { githubAccountId: newRepo.githubAccountId || '' } : {}),
    };
  });
  return { ...cfg, subscriptions: nextSubs };
}
