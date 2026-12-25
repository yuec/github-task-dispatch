export const V9_CLUSTER_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS cluster_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    cluster_id TEXT NOT NULL,
    center_node_id TEXT NOT NULL,
    control_epoch INTEGER NOT NULL DEFAULT 1,
    cluster_salt TEXT NOT NULL,
    salt_epoch INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS trusted_peers (
    node_id TEXT PRIMARY KEY,
    pub_key_pem TEXT NOT NULL,
    pub_key_fp TEXT NOT NULL,
    display_name TEXT DEFAULT '',
    cluster_id TEXT NOT NULL,
    locality TEXT NOT NULL CHECK (locality IN ('local', 'lan', 'remote')),
    paired_at INTEGER NOT NULL,
    revoked_at INTEGER DEFAULT NULL
  );

  CREATE TABLE IF NOT EXISTS nonce_cache (
    sender_node_id TEXT NOT NULL,
    nonce TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (sender_node_id, nonce)
  );

  CREATE INDEX IF NOT EXISTS idx_nonce_cache_expires
    ON nonce_cache (expires_at);

  CREATE TABLE IF NOT EXISTS pairing_vouchers (
    voucher_id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL,
    cluster_id TEXT NOT NULL,
    center_node_id TEXT NOT NULL,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER DEFAULT NULL,
    consumed_by_node_id TEXT DEFAULT NULL,
    created_at INTEGER NOT NULL
  );
`;

/**
 * Apply Schema v9 migration: add global cluster trust, pairing, and anti-replay tables.
 */
export function migrateToSchemaV9(conn) {
  conn.exec(V9_CLUSTER_SCHEMA_SQL);
}
