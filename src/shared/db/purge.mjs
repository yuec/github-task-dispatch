import { getKv, setKv } from './coordination.mjs';

function normalizeRepoKey(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^git@github\.com:/i, '');
  s = s.replace(/^https?:\/\/github\.com\//i, '');
  s = s.replace(/\.git$/i, '');
  s = s.replace(/^\/+|\/+$/g, '');
  const parts = s.split('/').filter(Boolean);
  if (parts.length < 2) return '';
  return `${parts[0]}/${parts[1]}`.toLowerCase();
}

function matchesRepoSlug(candidate, slug, slugLower) {
  const raw = String(candidate || '').trim();
  if (!raw) return false;
  if (raw === slug) return true;
  if (slugLower && normalizeRepoKey(raw) === slugLower) return true;
  return false;
}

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

/**
 * Purge all cached Layer 1, Layer 2, channel, and KV records for a removed repository atomically.
 */
export function deleteRepoData(conn, repo, { subscriptionIds = [], nowMs = Date.now() } = {}) {
  const slug = String(repo || '').trim();
  if (!slug) {
    return { deletedItems: 0, deletedEvents: 0, deletedLogs: 0, deletedOccupancies: 0 };
  }
  const slugLower = normalizeRepoKey(slug);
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
        .prepare(`SELECT DISTINCT subscription_id FROM ${table} WHERE repo = ?`)
        .all(slug);
      for (const row of rows) {
        const sid = String(row?.subscription_id || '').trim();
        if (sid) subIdSet.add(sid);
      }
    }

    conn.prepare('DELETE FROM repos_sync_state WHERE repo = ?').run(slug);
    const itemsRes = conn.prepare('DELETE FROM repo_items WHERE repo = ?').run(slug);
    const eventsRes = conn.prepare('DELETE FROM repo_events WHERE repo = ?').run(slug);
    conn.prepare('DELETE FROM issue_dependencies WHERE repo = ?').run(slug);
    conn.prepare('DELETE FROM github_project_mirrors WHERE repo = ?').run(slug);
    conn.prepare('DELETE FROM subscription_items WHERE repo = ?').run(slug);
    conn.prepare('DELETE FROM label_epochs WHERE repo = ?').run(slug);
    const occRes = conn.prepare('DELETE FROM worker_occupancy WHERE repo = ?').run(slug);
    const logsRes = conn.prepare('DELETE FROM dispatch_log WHERE repo = ?').run(slug);
    conn.prepare('DELETE FROM task_channel_threads WHERE repo = ?').run(slug);
    conn.prepare('DELETE FROM channel_escalation_log WHERE repo = ?').run(slug);
    conn.prepare('DELETE FROM lease_watchdog_log WHERE repo = ?').run(slug);

    for (const sid of subIdSet) {
      conn.prepare('DELETE FROM channel_cursors WHERE subscription_id = ?').run(sid);
      conn.prepare('DELETE FROM channel_messages WHERE subscription_id = ?').run(sid);
      conn.prepare('DELETE FROM channel_inbox WHERE subscription_id = ?').run(sid);
    }

    const owners = getKv(conn, 'active_pane_owners', null);
    if (owners && typeof owners === 'object' && !Array.isArray(owners)) {
      let ownersChanged = false;
      const cleanedOwners = {};
      for (const [k, v] of Object.entries(owners)) {
        if (v && matchesRepoSlug(v.repo, slug, slugLower)) {
          ownersChanged = true;
          continue;
        }
        cleanedOwners[k] = v;
      }
      if (ownersChanged) {
        setKv(conn, 'active_pane_owners', cleanedOwners, ts);
      }
    }

    const syncStore = getKv(conn, 'factory_config_sync', null);
    if (syncStore && typeof syncStore === 'object' && !Array.isArray(syncStore)) {
      let syncChanged = false;
      const cleanedSync = {};
      for (const [k, v] of Object.entries(syncStore)) {
        if (matchesRepoSlug(k, slug, slugLower)) {
          syncChanged = true;
          continue;
        }
        cleanedSync[k] = v;
      }
      if (syncChanged) {
        setKv(conn, 'factory_config_sync', cleanedSync, ts);
      }
    }

    const bindings = getKv(conn, 'conversation_repo_bindings', null);
    if (bindings && typeof bindings === 'object' && !Array.isArray(bindings)) {
      let bindingsChanged = false;
      const cleanedBindings = {};
      for (const [convId, entry] of Object.entries(bindings)) {
        if (entry && matchesRepoSlug(entry.repo, slug, slugLower)) {
          bindingsChanged = true;
          continue;
        }
        if (entry && typeof entry === 'object') {
          cleanedBindings[convId] = entry;
        }
      }
      if (bindingsChanged) {
        setKv(conn, 'conversation_repo_bindings', cleanedBindings, ts);
      }
    }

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
