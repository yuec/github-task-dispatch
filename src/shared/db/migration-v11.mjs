import { parseScopeKey } from '../scope-key.mjs';
import { PANE_OWNER_TTL_MS } from './coordination.mjs';
import { ensureColumn } from './schema.mjs';

export const V11_ACTIVE_PANES_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS active_panes (
    scope_key TEXT NOT NULL,
    node_id TEXT NOT NULL DEFAULT '',
    host_id TEXT NOT NULL DEFAULT '',
    pane_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    ttl_ms INTEGER NOT NULL DEFAULT 90000,
    PRIMARY KEY (scope_key, node_id, host_id, pane_id)
  );

  CREATE INDEX IF NOT EXISTS idx_active_panes_node_host
    ON active_panes (node_id, host_id, scope_key, updated_at);
`;

function tableExists(conn, tableName) {
  return Boolean(
    conn
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName)
  );
}

function readDefaultCenterNodeId(conn) {
  if (!tableExists(conn, 'cluster_state')) return '';
  const row = conn.prepare('SELECT center_node_id FROM cluster_state WHERE id = 1 LIMIT 1').get();
  return String(row?.center_node_id || '').trim();
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function migrateLegacyPaneOwnersKv(conn, nowMs) {
  if (!tableExists(conn, 'kv_store')) {
    return { migrated: 0, skipped: 0 };
  }
  const row = conn
    .prepare("SELECT value_json FROM kv_store WHERE key = 'active_pane_owners' LIMIT 1")
    .get();
  if (!row) {
    return { migrated: 0, skipped: 0 };
  }

  let skipped = 0;
  let parsed = null;
  try {
    parsed = JSON.parse(row.value_json || 'null');
  } catch {
    skipped += 1;
    parsed = null;
  }

  let migrated = 0;
  if (isPlainObject(parsed)) {
    const defaultNodeId = readDefaultCenterNodeId(conn);
    const deduped = new Map();

    for (const val of Object.values(parsed)) {
      if (!isPlainObject(val)) {
        skipped += 1;
        continue;
      }
      const paneId = String(val.paneId ?? '').trim();
      const rawScopeKey = String(val.scopeKey ?? '').trim();
      const parsedScope = rawScopeKey ? parseScopeKey(rawScopeKey) : null;
      const updatedAt = Number(val.updatedAt || 0);
      if (
        !paneId ||
        !parsedScope ||
        !Number.isFinite(updatedAt) ||
        updatedAt + PANE_OWNER_TTL_MS <= nowMs
      ) {
        skipped += 1;
        continue;
      }

      const conversationId = String(val.conversationId ?? '').trim();
      const compositeKey = `${parsedScope.scopeKey}\0${defaultNodeId}\0\0${paneId}`;
      const prev = deduped.get(compositeKey);
      if (!prev || updatedAt > prev.updatedAt) {
        deduped.set(compositeKey, {
          scopeKey: parsedScope.scopeKey,
          nodeId: defaultNodeId,
          hostId: '',
          paneId,
          conversationId,
          updatedAt,
        });
      }
    }

    const upsertStmt = conn.prepare(
      `INSERT INTO active_panes (
         scope_key, node_id, host_id, pane_id, conversation_id, updated_at, ttl_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_key, node_id, host_id, pane_id) DO UPDATE SET
         conversation_id = CASE
           WHEN excluded.updated_at > active_panes.updated_at THEN excluded.conversation_id
           ELSE active_panes.conversation_id
         END,
         updated_at = MAX(active_panes.updated_at, excluded.updated_at),
         ttl_ms = CASE
           WHEN excluded.updated_at > active_panes.updated_at THEN excluded.ttl_ms
           ELSE active_panes.ttl_ms
         END`
    );

    for (const entry of deduped.values()) {
      upsertStmt.run(
        entry.scopeKey,
        entry.nodeId,
        entry.hostId,
        entry.paneId,
        entry.conversationId,
        entry.updatedAt,
        PANE_OWNER_TTL_MS
      );
      migrated += 1;
    }
  } else if (parsed !== null) {
    skipped += 1;
  }

  conn.prepare("DELETE FROM kv_store WHERE key = 'active_pane_owners'").run();
  if (skipped > 0) {
    console.warn(
      `[db:migration-v11] Skipped ${skipped} invalid or expired active_pane_owners entries (migrated ${migrated}).`
    );
  }
  return { migrated, skipped };
}

/**
 * Apply Schema v11 migration: create active_panes table, migrate and remove
 * legacy kv_store['active_pane_owners'], and add node/host target columns.
 */
export function migrateToSchemaV11(conn, options = {}) {
  const nowMs = Number.isFinite(Number(options?.nowMs)) ? Number(options.nowMs) : Date.now();

  conn.exec(V11_ACTIVE_PANES_SCHEMA_SQL);

  ensureColumn(conn, 'dispatch_log', 'target_node_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(conn, 'dispatch_log', 'target_host_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(conn, 'dispatch_log', 'claimed_node_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(conn, 'dispatch_log', 'claimed_host_id', "TEXT NOT NULL DEFAULT ''");
  conn.exec(
    'CREATE INDEX IF NOT EXISTS idx_dispatch_log_pending_target ON dispatch_log (target_node_id, target_host_id, scope_key, status, created_at);'
  );

  ensureColumn(conn, 'worker_occupancy', 'target_node_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(conn, 'worker_occupancy', 'target_host_id', "TEXT NOT NULL DEFAULT ''");

  return migrateLegacyPaneOwnersKv(conn, nowMs);
}
