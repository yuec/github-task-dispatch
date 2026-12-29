import { migrateToSchemaV8, preflightSchemaV8 } from './migration-v8.mjs';
import { migrateToSchemaV9 } from './migration-v9.mjs';
import { migrateToSchemaV10 } from './migration-v10.mjs';
import { migrateToSchemaV11 } from './migration-v11.mjs';
import { migrateToSchemaV12 } from './migration-v12.mjs';
import { ensureColumn, initPreV6BaselineSchema, readUserVersion } from './schema.mjs';

export { ensureColumn, readUserVersion };

export function isSqliteBusyError(err) {
  if (!err) return false;
  if (Number.isInteger(err.errcode)) {
    return (err.errcode & 0xff) === 5;
  }
  const msg = `${err.message || ''} ${err.errstr || ''}`;
  return /SQLITE_BUSY|database is locked/i.test(msg);
}

function syncSleepMs(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Ignore when SharedArrayBuffer is unavailable
  }
}

export const SCHEMA_MIGRATIONS = Object.freeze([
  {
    version: 1,
    name: 'add_dispatch_delivery_id',
    up(conn) {
      initPreV6BaselineSchema(conn);
      ensureColumn(conn, 'dispatch_log', 'delivery_id', "TEXT DEFAULT ''");
      ensureColumn(conn, 'worker_occupancy', 'delivery_id', "TEXT DEFAULT ''");
      conn.exec(`
        CREATE INDEX IF NOT EXISTS idx_dispatch_receipts
          ON dispatch_log (delivery_id) WHERE status IN ('queued', 'started');
      `);
    },
  },
  {
    version: 2,
    name: 'add_channel_messages_attachments',
    up(conn) {
      ensureColumn(conn, 'channel_messages', 'attachments_json', "TEXT DEFAULT '[]'");
    },
  },
  {
    version: 3,
    name: 'add_channel_cursors_watermarks',
    up(conn) {
      ensureColumn(conn, 'channel_cursors', 'seeded_cursor', "TEXT DEFAULT ''");
      ensureColumn(conn, 'channel_cursors', 'thread_watermarks_json', "TEXT DEFAULT '{}'");
    },
  },
  {
    version: 4,
    name: 'add_channel_users_avatar_and_bot',
    up(conn) {
      ensureColumn(conn, 'channel_users', 'avatar_url', "TEXT DEFAULT ''");
      ensureColumn(conn, 'channel_users', 'bot_id', "TEXT DEFAULT ''");
    },
  },
  {
    version: 5,
    name: 'add_task_channel_threads_progress',
    up(conn) {
      ensureColumn(conn, 'task_channel_threads', 'progress_message_id', "TEXT DEFAULT ''");
      ensureColumn(conn, 'task_channel_threads', 'progress_state_hash', "TEXT DEFAULT ''");
    },
  },
  {
    version: 6,
    name: 'add_issue_dependencies',
    up(conn) {
      conn.exec(`
        CREATE TABLE IF NOT EXISTS issue_dependencies (
          repo TEXT NOT NULL,
          issue_number INTEGER NOT NULL,
          blocked_by_repo TEXT NOT NULL,
          blocked_by_number INTEGER NOT NULL,
          blocked_by_state TEXT DEFAULT 'open',
          blocked_by_stage TEXT DEFAULT '',
          blocked_by_title TEXT DEFAULT '',
          blocked_by_html_url TEXT DEFAULT '',
          synced_at INTEGER DEFAULT 0,
          PRIMARY KEY (repo, issue_number, blocked_by_repo, blocked_by_number)
        );
        CREATE INDEX IF NOT EXISTS idx_issue_dependencies_lookup
          ON issue_dependencies (repo, issue_number);
        CREATE INDEX IF NOT EXISTS idx_issue_dependencies_blocker
          ON issue_dependencies (blocked_by_repo, blocked_by_number);
      `);
    },
  },
  {
    version: 7,
    name: 'add_task_channel_threads_decision_baseline',
    up(conn) {
      ensureColumn(conn, 'task_channel_threads', 'decision_baseline_at', 'INTEGER DEFAULT 0');
    },
  },
  {
    version: 8,
    name: 'scope_key_composite_pk_v8',
    preflight(conn, options) {
      return preflightSchemaV8(conn, options);
    },
    up(conn, options) {
      migrateToSchemaV8(conn, options);
    },
  },
  {
    version: 9,
    name: 'cluster_trust_and_nonce_cache_v9',
    up(conn) {
      migrateToSchemaV9(conn);
    },
  },
  {
    version: 10,
    name: 'host_runtimes_v10',
    up(conn) {
      migrateToSchemaV10(conn);
    },
  },
  {
    version: 11,
    name: 'active_panes_and_dispatch_targets_v11',
    up(conn, options) {
      migrateToSchemaV11(conn, options);
    },
  },
  {
    version: 12,
    name: 'cluster_state_epoch_fence_v12',
    up(conn) {
      migrateToSchemaV12(conn);
    },
  },
]);

export const LATEST_SCHEMA_VERSION = SCHEMA_MIGRATIONS.reduce(
  (max, m) => Math.max(max, Number(m.version) || 0),
  0
);

function validateAndSortMigrations(migrations) {
  if (!Array.isArray(migrations)) {
    throw new TypeError('migrations must be an array');
  }
  const sorted = [...migrations].sort((a, b) => Number(a?.version) - Number(b?.version));
  const seen = new Set();
  for (const m of sorted) {
    if (!m || !Number.isInteger(m.version) || m.version <= 0) {
      throw new Error(`Invalid schema migration version: ${m?.version}`);
    }
    if (seen.has(m.version)) {
      throw new Error(`Duplicate schema migration version: ${m.version}`);
    }
    if (typeof m.up !== 'function') {
      throw new Error(`Schema migration ${m.version} (${m.name || 'unnamed'}) must define up(conn)`);
    }
    seen.add(m.version);
  }
  return sorted;
}

export function runImmediateWithRetry(conn, fn, { maxBusyRetries = 5, retryDelayMs = 25 } = {}) {
  const retries = Math.max(0, Number(maxBusyRetries) || 0);
  if (conn.isTransaction) {
    return fn();
  }
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let inTx = false;
    try {
      conn.exec('BEGIN IMMEDIATE');
      inTx = true;
      const result = fn();
      conn.exec('COMMIT');
      inTx = false;
      return result;
    } catch (err) {
      if (inTx) {
        try {
          conn.exec('ROLLBACK');
        } catch (rbErr) {
          err.rollbackError = rbErr?.message || String(rbErr);
        }
        inTx = false;
      }
      if (!isSqliteBusyError(err) || attempt >= retries) throw err;
      syncSleepMs(retryDelayMs * (attempt + 1));
    }
  }
}

function applyMigrationWithRetry(conn, migration, options = {}) {
  const { maxBusyRetries = 3, retryDelayMs = 25 } = options;
  const useSavepoint = Boolean(options.inTransaction || conn.isTransaction);
  if (useSavepoint) {
    const spName = `mig_v${migration.version}`;
    conn.exec(`SAVEPOINT ${spName}`);
    try {
      const current = readUserVersion(conn);
      if (current >= migration.version) {
        conn.exec(`RELEASE SAVEPOINT ${spName}`);
        return { version: migration.version, name: migration.name || '', status: 'skipped_concurrent' };
      }
      migration.up(conn, options);
      conn.exec(`PRAGMA user_version = ${migration.version}`);
      conn.exec(`RELEASE SAVEPOINT ${spName}`);
      return { version: migration.version, name: migration.name || '', status: 'applied' };
    } catch (err) {
      try {
        conn.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        conn.exec(`RELEASE SAVEPOINT ${spName}`);
      } catch (rbErr) {
        err.rollbackError = rbErr?.message || String(rbErr);
      }
      throw err;
    }
  }

  const retries = Math.max(0, Number(maxBusyRetries) || 0);
  for (let attempt = 0; attempt <= retries; attempt++) {
    let inTx = false;
    try {
      conn.exec('BEGIN IMMEDIATE');
      inTx = true;
      const current = readUserVersion(conn);
      if (current >= migration.version) {
        conn.exec('ROLLBACK');
        inTx = false;
        return { version: migration.version, name: migration.name || '', status: 'skipped_concurrent' };
      }
      migration.up(conn, options);
      conn.exec(`PRAGMA user_version = ${migration.version}`);
      conn.exec('COMMIT');
      inTx = false;
      return { version: migration.version, name: migration.name || '', status: 'applied' };
    } catch (err) {
      if (inTx) {
        try {
          conn.exec('ROLLBACK');
        } catch {
          // ignore rollback failure after aborted statement
        }
        inTx = false;
      }
      if (!isSqliteBusyError(err)) throw err;
      if (attempt < retries) {
        syncSleepMs(retryDelayMs * (attempt + 1));
        continue;
      }
      try {
        if (readUserVersion(conn) >= migration.version) {
          return { version: migration.version, name: migration.name || '', status: 'skipped_concurrent' };
        }
      } catch {
        // ignore secondary read error; rethrow original SQLITE_BUSY error
      }
      throw err;
    }
  }
}

/**
 * Execute pending versioned schema migrations inside BEGIN IMMEDIATE transactions,
 * advancing PRAGMA user_version atomically with each migration step.
 */
export function runSchemaMigrations(conn, migrations = SCHEMA_MIGRATIONS, options = {}) {
  const sorted = validateAndSortMigrations(migrations);
  const targetVersion = sorted.length > 0 ? sorted[sorted.length - 1].version : 0;
  let currentVersion = readUserVersion(conn);
  if (currentVersion >= targetVersion) {
    return { fromVersion: currentVersion, toVersion: currentVersion, applied: [] };
  }

  const fromVersion = currentVersion;
  const applied = [];
  for (const migration of sorted) {
    if (migration.version <= currentVersion) continue;
    const step = applyMigrationWithRetry(conn, migration, options);
    applied.push(step);
    currentVersion = Math.max(currentVersion, readUserVersion(conn));
  }
  return {
    fromVersion,
    toVersion: currentVersion,
    applied,
  };
}
