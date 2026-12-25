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
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return;
  let changed = false;
  const next = {};
  for (const [k, v] of Object.entries(cur)) {
    if (matcherFn(k, v)) {
      changed = true;
      continue;
    }
    next[k] = v;
  }
  if (changed) {
    setKv(conn, key, next, ts);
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
      'active_pane_owners',
      (k, v) => k.startsWith(`${scopeKey}:`) || v?.scopeKey === scopeKey,
      ts
    );

    cleanObjectKvByScope(
      conn,
      'conversation_repo_bindings',
      (_k, v) => Boolean(v && typeof v === 'object' && v.scopeKey === scopeKey),
      ts
    );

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
    conn.exec('COMMIT');
    return total;
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}
