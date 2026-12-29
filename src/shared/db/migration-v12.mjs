import { ensureColumn } from './schema.mjs';

function tableExists(conn, tableName) {
  return Boolean(
    conn
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName)
  );
}

/**
 * Apply Schema v12 migration: idempotently add epoch-fence and split-brain columns
 * to `cluster_state` when present, and normalize `max_known_epoch >= control_epoch`.
 */
export function migrateToSchemaV12(conn) {
  if (!conn || typeof conn.prepare !== 'function' || !tableExists(conn, 'cluster_state')) {
    return { applied: false, reason: 'missing_cluster_state' };
  }

  ensureColumn(conn, 'cluster_state', 'cluster_role', "TEXT NOT NULL DEFAULT 'center'");
  ensureColumn(conn, 'cluster_state', 'max_known_epoch', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(conn, 'cluster_state', 'fenced_reason', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(conn, 'cluster_state', 'conflict_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(conn, 'cluster_state', 'fenced_at', 'INTEGER');

  conn
    .prepare(
      `UPDATE cluster_state
          SET max_known_epoch = MAX(COALESCE(max_known_epoch, 1), COALESCE(control_epoch, 1), 1)
        WHERE max_known_epoch < control_epoch OR max_known_epoch < 1`
    )
    .run();

  return { applied: true };
}
