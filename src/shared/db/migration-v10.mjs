export const V10_HOST_RUNTIMES_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS host_runtimes (
    node_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    display_name TEXT DEFAULT '',
    dispatch_transport TEXT NOT NULL,
    ui_surface TEXT NOT NULL,
    sidecar_control TEXT NOT NULL,
    pid INTEGER DEFAULT 0,
    runtime_available INTEGER DEFAULT 0,
    capabilities_json TEXT DEFAULT '{}',
    last_heartbeat_at INTEGER NOT NULL,
    ttl_ms INTEGER NOT NULL DEFAULT 90000,
    status TEXT DEFAULT 'online',
    PRIMARY KEY (node_id, host_id)
  );

  CREATE INDEX IF NOT EXISTS idx_host_runtimes_heartbeat
    ON host_runtimes (status, last_heartbeat_at);
`;

/**
 * Apply Schema v10 migration: add global host_runtimes table for dynamic host capability registration.
 */
export function migrateToSchemaV10(conn) {
  conn.exec(V10_HOST_RUNTIMES_SCHEMA_SQL);
}
