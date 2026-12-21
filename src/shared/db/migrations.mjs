export function isSqliteBusyError(err) {
  if (!err) return false;
  if (Number.isInteger(err.errcode)) {
    return (err.errcode & 0xff) === 5;
  }
  const msg = `${err.message || ''} ${err.errstr || ''}`;
  return /SQLITE_BUSY|database is locked/i.test(msg);
}

function isDuplicateColumnError(err) {
  return /duplicate column name/i.test(String(err?.message || ''));
}

function syncSleepMs(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Ignore when SharedArrayBuffer is unavailable
  }
}

export function readUserVersion(conn) {
  const row = conn.prepare('PRAGMA user_version').get();
  const v = Number(row?.user_version ?? 0);
  return Number.isInteger(v) && v >= 0 ? v : 0;
}

export function ensureColumn(conn, table, column, definition) {
  const columns = conn.prepare(`PRAGMA table_info(${table})`).all();
  if (columns.some((c) => c.name === column)) return;
  try {
    conn.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (err) {
    // A concurrent process may have completed the same column upgrade.
    if (!isDuplicateColumnError(err)) throw err;
  }
}

export const SCHEMA_MIGRATIONS = Object.freeze([
  {
    version: 1,
    name: 'add_dispatch_delivery_id',
    up(conn) {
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

function applyMigrationWithRetry(conn, migration, { maxBusyRetries = 3, retryDelayMs = 25 } = {}) {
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
      migration.up(conn);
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
