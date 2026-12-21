import { DatabaseSync } from 'node:sqlite';
import { getDbPath } from './paths.mjs';

export const PANE_OWNER_TTL_MS = 90_000;
export const PANE_CLAIM_TTL_MS = 60_000;

function parseJsonSafe(str, fallback = null) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function compareWatermarkTs(a = '', b = '') {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (sa === sb) return 0;
  if (!sa) return -1;
  if (!sb) return 1;
  const na = Number(sa);
  const nb = Number(sb);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) {
    return na - nb;
  }
  return sa < sb ? -1 : 1;
}

function capThreadWatermarks(input = {}, maxEntries = 100) {
  const entries =
    input instanceof Map
      ? Array.from(input.entries())
      : input && typeof input === 'object'
        ? Object.entries(input)
        : [];
  const merged = new Map();
  for (const [k, v] of entries) {
    const key = String(k || '').trim();
    const val = String(v || '').trim();
    if (!key || !val) continue;
    const prev = merged.get(key);
    if (!prev || compareWatermarkTs(val, prev) > 0) {
      merged.set(key, val);
    }
  }
  const sorted = Array.from(merged.entries()).sort((a, b) => compareWatermarkTs(b[1], a[1]));
  const capped = {};
  for (const [k, v] of sorted.slice(0, maxEntries)) {
    capped[k] = v;
  }
  return capped;
}

function isSqliteBusyError(err) {
  if (!err) return false;
  if (err.errcode === 5) return true;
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

function readUserVersion(conn) {
  const row = conn.prepare('PRAGMA user_version').get();
  const v = Number(row?.user_version ?? 0);
  return Number.isInteger(v) && v >= 0 ? v : 0;
}

function ensureColumn(conn, table, column, definition) {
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

export class DispatchDb {
  constructor(dbPath = getDbPath()) {
    this.dbPath = dbPath;
    this.conn = new DatabaseSync(dbPath);
    this.conn.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.#initSchema();
  }

  #initSchema() {
    this.conn.exec(`
      -- Layer 1: Repository-level shared truth cache
      CREATE TABLE IF NOT EXISTS repos_sync_state (
        repo TEXT PRIMARY KEY,
        etag TEXT DEFAULT '',
        last_poll_at INTEGER DEFAULT 0,
        last_error TEXT DEFAULT '',
        last_error_transient INTEGER DEFAULT 0,
        last_auth_login TEXT DEFAULT '',
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS repo_items (
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT DEFAULT '',
        state TEXT DEFAULT 'open',
        is_draft INTEGER DEFAULT 0,
        is_merged INTEGER DEFAULT 0,
        author_login TEXT DEFAULT '',
        html_url TEXT DEFAULT '',
        labels_json TEXT DEFAULT '[]',
        assignees_json TEXT DEFAULT '[]',
        reviewers_json TEXT DEFAULT '[]',
        stage TEXT DEFAULT '',
        priority TEXT DEFAULT '',
        priority_rank INTEGER DEFAULT 99,
        track TEXT DEFAULT '',
        is_best_of_2 INTEGER DEFAULT 0,
        has_winner INTEGER DEFAULT 0,
        has_human_override INTEGER DEFAULT 0,
        active_leases_json TEXT DEFAULT '{}',
        events_etag TEXT DEFAULT '',
        events_synced_at INTEGER DEFAULT 0,
        updated_at_iso TEXT DEFAULT '',
        updated_at_ms INTEGER DEFAULT 0,
        synced_at INTEGER DEFAULT 0,
        PRIMARY KEY (repo, number)
      );
      CREATE INDEX IF NOT EXISTS idx_repo_items_stage ON repo_items (repo, state, stage, priority_rank, updated_at_ms);

      CREATE TABLE IF NOT EXISTS repo_events (
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        event_uid TEXT NOT NULL,
        event_type TEXT NOT NULL,
        author_login TEXT DEFAULT '',
        is_bot INTEGER DEFAULT 0,
        review_state TEXT DEFAULT '',
        body TEXT DEFAULT '',
        metadata_json TEXT DEFAULT '{}',
        created_at_iso TEXT DEFAULT '',
        created_at_ms INTEGER DEFAULT 0,
        PRIMARY KEY (repo, number, event_uid)
      );
      CREATE INDEX IF NOT EXISTS idx_repo_events_item ON repo_events (repo, number, created_at_ms);

      -- Layer 2: Subscription/role-isolated state
      CREATE TABLE IF NOT EXISTS subscription_items (
        subscription_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        unread_count INTEGER DEFAULT 0,
        pending_dispatch INTEGER DEFAULT 0,
        last_dispatch_action TEXT DEFAULT '',
        last_read_at INTEGER DEFAULT 0,
        last_dispatched_at INTEGER DEFAULT 0,
        muted INTEGER DEFAULT 0,
        pinned INTEGER DEFAULT 0,
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (subscription_id, repo, number)
      );

      CREATE TABLE IF NOT EXISTS label_epochs (
        subscription_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        rule_key TEXT NOT NULL,
        is_active INTEGER DEFAULT 0,
        epoch INTEGER DEFAULT 0,
        last_transition_at INTEGER DEFAULT 0,
        PRIMARY KEY (subscription_id, repo, number, rule_key)
      );

      CREATE TABLE IF NOT EXISTS worker_occupancy (
        member_id TEXT NOT NULL,
        subscription_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        slot TEXT NOT NULL,
        conversation_id TEXT DEFAULT '',
        delivery_id TEXT DEFAULT '',
        unit TEXT DEFAULT '',
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT DEFAULT 'busy',
        PRIMARY KEY (member_id, repo, number, slot)
      );
      CREATE INDEX IF NOT EXISTS idx_worker_occupancy_member ON worker_occupancy (member_id, status, expires_at);

      CREATE TABLE IF NOT EXISTS dispatch_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT UNIQUE NOT NULL,
        subscription_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        unit TEXT DEFAULT '',
        slot TEXT DEFAULT 'default',
        route_mode TEXT DEFAULT '',
        target_conversation_id TEXT DEFAULT '',
        delivery_id TEXT DEFAULT '',
        model_requested TEXT DEFAULT '',
        model_used TEXT DEFAULT '',
        fallback_attempts_json TEXT DEFAULT '[]',
        rule_reason TEXT DEFAULT '',
        status TEXT NOT NULL,
        detail TEXT DEFAULT '',
        prompt_preview TEXT DEFAULT '',
        retry_count INTEGER DEFAULT 0,
        next_retry_at INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dispatch_log_sub ON dispatch_log (subscription_id, repo, number, updated_at);
      CREATE INDEX IF NOT EXISTS idx_dispatch_log_retry ON dispatch_log (status, next_retry_at);

      CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY,
        value_json TEXT DEFAULT 'null',
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS channel_cursors (
        subscription_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        cursor TEXT DEFAULT '',
        seeded_cursor TEXT DEFAULT '',
        thread_watermarks_json TEXT DEFAULT '{}',
        last_poll_at INTEGER DEFAULT 0,
        last_error TEXT DEFAULT '',
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (subscription_id, provider, channel_id)
      );

      CREATE TABLE IF NOT EXISTS channel_messages (
        subscription_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        thread_id TEXT DEFAULT '',
        sender_id TEXT DEFAULT '',
        sender_name TEXT DEFAULT '',
        bot_id TEXT DEFAULT '',
        is_bot INTEGER DEFAULT 0,
        direction TEXT DEFAULT 'inbound',
        text TEXT DEFAULT '',
        raw_json TEXT DEFAULT '{}',
        attachments_json TEXT DEFAULT '[]',
        created_at_ms INTEGER DEFAULT 0,
        PRIMARY KEY (subscription_id, provider, channel_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_channel_messages_lookup
        ON channel_messages (subscription_id, provider, channel_id, created_at_ms);

      CREATE TABLE IF NOT EXISTS channel_inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT UNIQUE NOT NULL,
        subscription_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        thread_id TEXT DEFAULT '',
        sender_id TEXT DEFAULT '',
        sender_name TEXT DEFAULT '',
        text_preview TEXT DEFAULT '',
        attachments_json TEXT DEFAULT '[]',
        matched_reason TEXT DEFAULT '',
        prompt TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        retry_count INTEGER DEFAULT 0,
        max_retries INTEGER DEFAULT 3,
        next_retry_at INTEGER DEFAULT 0,
        claimed_at INTEGER DEFAULT 0,
        last_error TEXT DEFAULT '',
        ack_reacted INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_channel_inbox_due
        ON channel_inbox (status, next_retry_at, created_at);
      CREATE INDEX IF NOT EXISTS idx_channel_inbox_sub
        ON channel_inbox (subscription_id, status, updated_at);

      CREATE TABLE IF NOT EXISTS distributed_locks (
        lock_key TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS channel_users (
        account_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        name TEXT DEFAULT '',
        display_name TEXT DEFAULT '',
        real_name TEXT DEFAULT '',
        avatar_url TEXT DEFAULT '',
        bot_id TEXT DEFAULT '',
        is_bot INTEGER DEFAULT 0,
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (account_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS task_channel_threads (
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        subscription_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        progress_message_id TEXT DEFAULT '',
        progress_state_hash TEXT DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (repo, number, subscription_id)
      );
      CREATE INDEX IF NOT EXISTS idx_task_channel_threads_reverse
        ON task_channel_threads (subscription_id, provider, channel_id, thread_id);
      CREATE INDEX IF NOT EXISTS idx_task_channel_threads_lookup
        ON task_channel_threads (repo, number);

      CREATE TABLE IF NOT EXISTS channel_escalation_log (
        dedup_key TEXT PRIMARY KEY,
        subscription_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        stage TEXT NOT NULL,
        event_marker TEXT DEFAULT '',
        channel_id TEXT DEFAULT '',
        thread_id TEXT DEFAULT '',
        message_id TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'claimed',
        detail TEXT DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_escalation_log_sub
        ON channel_escalation_log (subscription_id, repo, number, updated_at);

      CREATE TABLE IF NOT EXISTS lease_watchdog_log (
        dedup_key TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        subscription_id TEXT NOT NULL,
        unit TEXT NOT NULL,
        slot TEXT DEFAULT 'default',
        nonce TEXT NOT NULL,
        reason TEXT NOT NULL,
        action TEXT NOT NULL,
        retry_attempt INTEGER DEFAULT 0,
        conversation_id TEXT DEFAULT '',
        detail TEXT DEFAULT '',
        superseded INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lease_watchdog_item
        ON lease_watchdog_log (repo, number, subscription_id, slot, superseded, created_at);

      CREATE TABLE IF NOT EXISTS github_project_mirrors (
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        project_id TEXT DEFAULT '',
        project_item_id TEXT DEFAULT '',
        mirror_hash TEXT DEFAULT '',
        stage TEXT DEFAULT '',
        priority TEXT DEFAULT '',
        state TEXT DEFAULT '',
        status_value TEXT DEFAULT '',
        priority_value TEXT DEFAULT '',
        last_synced_at INTEGER DEFAULT 0,
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (repo, number)
      );
      CREATE INDEX IF NOT EXISTS idx_github_project_mirrors_repo
        ON github_project_mirrors (repo, project_id, updated_at);
    `);

    runSchemaMigrations(this.conn);
  }

  /** Return the current SQLite PRAGMA user_version integer. */
  getSchemaVersion() {
    return readUserVersion(this.conn);
  }

  close() {
    try {
      this.conn.close();
    } catch {
      // ignore double-close
    }
  }

  // ---------- KV Store ----------
  getKv(key, fallback = null) {
    const row = this.conn.prepare('SELECT value_json FROM kv_store WHERE key = ?').get(key);
    if (!row) return fallback;
    return parseJsonSafe(row.value_json, fallback);
  }

  setKv(key, value, nowMs = Date.now()) {
    this.conn
      .prepare(
        `INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value ?? null), nowMs);
  }

  tryAcquireLock(lockKey, ownerId, ttlMs = 15_000, nowMs = Date.now()) {
    const key = String(lockKey || '').trim();
    const owner = String(ownerId || '').trim();
    if (!key || !owner) return false;
    const ttl = Math.max(1000, Number(ttlMs) || 15_000);
    const expiresAt = nowMs + ttl;

    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.conn
        .prepare('SELECT owner_id, expires_at FROM distributed_locks WHERE lock_key = ?')
        .get(key);
      if (existing && Number(existing.expires_at) > nowMs && existing.owner_id !== owner) {
        this.conn.exec('ROLLBACK');
        return false;
      }
      this.conn
        .prepare(
          `INSERT INTO distributed_locks (lock_key, owner_id, expires_at, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(lock_key) DO UPDATE SET
             owner_id = excluded.owner_id,
             expires_at = excluded.expires_at,
             updated_at = excluded.updated_at`
        )
        .run(key, owner, expiresAt, nowMs);
      this.conn.exec('COMMIT');
      return true;
    } catch (err) {
      try {
        this.conn.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  releaseLock(lockKey, ownerId) {
    const key = String(lockKey || '').trim();
    const owner = String(ownerId || '').trim();
    if (!key || !owner) return;
    this.conn
      .prepare('DELETE FROM distributed_locks WHERE lock_key = ? AND owner_id = ?')
      .run(key, owner);
  }

  // ---------- Active Pane Ownership ----------
  registerActivePaneOwner(repo, paneId, { conversationId = '', nowMs = Date.now() } = {}) {
    if (!repo || !paneId) return;
    const cur = this.getKv('active_pane_owners', {});
    const clean = {};
    for (const [k, v] of Object.entries(cur || {})) {
      if (v && Number(v.updatedAt || 0) + PANE_OWNER_TTL_MS > nowMs) {
        clean[k] = v;
      }
    }
    clean[`${repo}:${paneId}`] = { repo, paneId, conversationId, updatedAt: nowMs };
    this.setKv('active_pane_owners', clean, nowMs);
  }

  hasLiveActivePaneOwner(repo, nowMs = Date.now()) {
    const cur = this.getKv('active_pane_owners', {});
    for (const v of Object.values(cur || {})) {
      if (v && v.repo === repo && Number(v.updatedAt || 0) + PANE_OWNER_TTL_MS > nowMs) {
        return true;
      }
    }
    return false;
  }

  // ---------- Pull-only Pane Dispatch ----------
  reclaimStalePaneDispatchClaims(nowMs = Date.now(), { repo = '' } = {}) {
    const cleanRepo = String(repo || '').trim();
    const where = [
      "status = 'pane_claimed'",
      'updated_at <= ?',
    ];
    const params = [Number(nowMs) - PANE_CLAIM_TTL_MS];
    if (cleanRepo) {
      where.push('repo = ?');
      params.push(cleanRepo);
    }
    const result = this.conn
      .prepare(
        `UPDATE dispatch_log
         SET status = 'pending_pane',
             target_conversation_id = '',
             delivery_id = '',
             detail = 'pane_claim_expired',
             updated_at = ?
         WHERE ${where.join(' AND ')}`
      )
      .run(Number(nowMs), ...params);
    return Number(result?.changes || 0);
  }

  listPendingPaneDispatches({ repo = '', limit = 20, nowMs = Date.now() } = {}) {
    const cleanRepo = String(repo || '').trim();
    const max = Math.max(1, Math.min(100, Number(limit) || 20));
    const staleBefore = Number(nowMs) - PANE_CLAIM_TTL_MS;
    const where = [
      "(status = 'pending_pane' OR (status = 'pane_claimed' AND updated_at <= ?))",
    ];
    const params = [staleBefore];
    if (cleanRepo) {
      where.push('repo = ?');
      params.push(cleanRepo);
    }
    params.push(max);
    return this.conn
      .prepare(
        `SELECT * FROM dispatch_log
         WHERE ${where.join(' AND ')}
         ORDER BY created_at ASC, id ASC
         LIMIT ?`
      )
      .all(...params)
      .map((row) => ({
        ...row,
        fallback_attempts: parseJsonSafe(row.fallback_attempts_json, []),
      }));
  }

  claimPendingPaneDispatch({
    repo = '',
    conversationId = '',
    paneId = '',
    nowMs = Date.now(),
  } = {}) {
    const cleanRepo = String(repo || '').trim();
    const cleanConversationId = String(conversationId || '').trim();
    const cleanPaneId = String(paneId || '').trim() || `conversation:${cleanConversationId}`;
    if (!cleanRepo || !cleanConversationId) return null;

    const staleBefore = Number(nowMs) - PANE_CLAIM_TTL_MS;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      this.conn
        .prepare(
          `UPDATE dispatch_log
           SET status = 'pending_pane',
               target_conversation_id = '',
               delivery_id = '',
               detail = 'pane_claim_expired',
               updated_at = ?
           WHERE status = 'pane_claimed' AND updated_at <= ? AND repo = ?`
        )
        .run(Number(nowMs), staleBefore, cleanRepo);

      const row = this.conn
        .prepare(
          `SELECT * FROM dispatch_log
           WHERE status = 'pending_pane' AND repo = ?
           ORDER BY created_at ASC, id ASC
           LIMIT 1`
        )
        .get(cleanRepo);
      if (!row) {
        this.conn.exec('COMMIT');
        return null;
      }

      const deliveryId = `pane-${row.id}-${Number(nowMs)}`;
      this.conn
        .prepare(
          `UPDATE dispatch_log
           SET status = 'pane_claimed',
               target_conversation_id = ?,
               delivery_id = ?,
               detail = ?,
               updated_at = ?
           WHERE id = ? AND status = 'pending_pane'`
        )
        .run(
          cleanConversationId,
          deliveryId,
          `pane_claimed:${cleanPaneId}`,
          Number(nowMs),
          Number(row.id)
        );
      this.conn.exec('COMMIT');
      return {
        ...row,
        status: 'pane_claimed',
        target_conversation_id: cleanConversationId,
        delivery_id: deliveryId,
        detail: `pane_claimed:${cleanPaneId}`,
        updated_at: Number(nowMs),
        fallback_attempts: parseJsonSafe(row.fallback_attempts_json, []),
      };
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  settlePendingPaneDispatch({
    eventKey = '',
    conversationId = '',
    success = false,
    detail = '',
    nowMs = Date.now(),
  } = {}) {
    const cleanEventKey = String(eventKey || '').trim();
    const cleanConversationId = String(conversationId || '').trim();
    if (!cleanEventKey) return null;

    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const row = this.conn
        .prepare(
          `SELECT * FROM dispatch_log
           WHERE event_key = ? AND status = 'pane_claimed'
           LIMIT 1`
        )
        .get(cleanEventKey);
      if (!row) {
        this.conn.exec('COMMIT');
        return null;
      }
      if (
        cleanConversationId &&
        String(row.target_conversation_id || '').trim() !== cleanConversationId
      ) {
        this.conn.exec('COMMIT');
        return null;
      }

      const nextStatus = success ? 'sent' : 'pending_pane';
      const nextDetail =
        String(detail || '').trim() || (success ? 'Injected into active pane' : 'Pane injection failed');
      this.conn
        .prepare(
          `UPDATE dispatch_log
           SET status = ?,
               target_conversation_id = ?,
               delivery_id = ?,
               detail = ?,
               retry_count = ?,
               next_retry_at = 0,
               updated_at = ?
           WHERE event_key = ? AND status = 'pane_claimed'`
        )
        .run(
          nextStatus,
          success ? String(row.target_conversation_id || '') : '',
          success ? String(row.delivery_id || '') : '',
          nextDetail,
          success ? Number(row.retry_count || 0) : Number(row.retry_count || 0) + 1,
          Number(nowMs),
          cleanEventKey
        );
      this.conn.exec('COMMIT');
      return {
        ...row,
        status: nextStatus,
        target_conversation_id: success ? String(row.target_conversation_id || '') : '',
        delivery_id: success ? String(row.delivery_id || '') : '',
        detail: nextDetail,
        retry_count: success ? Number(row.retry_count || 0) : Number(row.retry_count || 0) + 1,
        next_retry_at: 0,
        updated_at: Number(nowMs),
      };
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  // ---------- Layer 1: Repo Sync State, Items & Events ----------
  getRepoSyncState(repo) {
    return (
      this.conn.prepare('SELECT * FROM repos_sync_state WHERE repo = ?').get(repo) || {
        repo,
        etag: '',
        last_poll_at: 0,
        last_error: '',
        last_error_transient: 0,
        last_auth_login: '',
        updated_at: 0,
      }
    );
  }

  upsertRepoSyncState(repo, patch = {}, nowMs = Date.now()) {
    const prev = this.getRepoSyncState(repo);
    const next = {
      repo,
      etag: patch.etag ?? prev.etag ?? '',
      last_poll_at: patch.last_poll_at ?? prev.last_poll_at ?? 0,
      last_error: patch.last_error ?? prev.last_error ?? '',
      last_error_transient:
        patch.last_error_transient !== undefined
          ? Number(Boolean(patch.last_error_transient))
          : Number(prev.last_error_transient || 0),
      last_auth_login: patch.last_auth_login ?? prev.last_auth_login ?? '',
      updated_at: nowMs,
    };
    this.conn
      .prepare(
        `INSERT INTO repos_sync_state (repo, etag, last_poll_at, last_error, last_error_transient, last_auth_login, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo) DO UPDATE SET
           etag = excluded.etag,
           last_poll_at = excluded.last_poll_at,
           last_error = excluded.last_error,
           last_error_transient = excluded.last_error_transient,
           last_auth_login = excluded.last_auth_login,
           updated_at = excluded.updated_at`
      )
      .run(
        next.repo,
        next.etag,
        next.last_poll_at,
        next.last_error,
        next.last_error_transient,
        next.last_auth_login,
        next.updated_at
      );
    return next;
  }

  upsertRepoItem(item, nowMs = Date.now()) {
    const row = {
      repo: item.repo,
      number: Number(item.number),
      kind: item.kind === 'pr' ? 'pr' : 'issue',
      title: String(item.title || ''),
      body: String(item.body || ''),
      state: String(item.state || 'open'),
      is_draft: item.is_draft ? 1 : 0,
      is_merged: item.is_merged ? 1 : 0,
      author_login: String(item.author_login || ''),
      html_url: String(item.html_url || ''),
      labels_json: JSON.stringify(Array.isArray(item.labels) ? item.labels : parseJsonSafe(item.labels_json, [])),
      assignees_json: JSON.stringify(
        Array.isArray(item.assignees) ? item.assignees : parseJsonSafe(item.assignees_json, [])
      ),
      reviewers_json: JSON.stringify(
        Array.isArray(item.reviewers) ? item.reviewers : parseJsonSafe(item.reviewers_json, [])
      ),
      stage: String(item.stage || ''),
      priority: String(item.priority || ''),
      priority_rank: Number.isFinite(Number(item.priority_rank)) ? Number(item.priority_rank) : 99,
      track: String(item.track || ''),
      is_best_of_2: item.is_best_of_2 ? 1 : 0,
      has_winner: item.has_winner ? 1 : 0,
      has_human_override: item.has_human_override ? 1 : 0,
      active_leases_json: JSON.stringify(
        item.active_leases && typeof item.active_leases === 'object'
          ? item.active_leases
          : parseJsonSafe(item.active_leases_json, {})
      ),
      events_etag: String(item.events_etag || ''),
      events_synced_at: Number(item.events_synced_at || 0),
      updated_at_iso: String(item.updated_at_iso || ''),
      updated_at_ms: Number(item.updated_at_ms || 0),
      synced_at: nowMs,
    };

    this.conn
      .prepare(
        `INSERT INTO repo_items (
           repo, number, kind, title, body, state, is_draft, is_merged,
           author_login, html_url, labels_json, assignees_json, reviewers_json,
           stage, priority, priority_rank, track, is_best_of_2, has_winner,
           has_human_override, active_leases_json, events_etag, events_synced_at,
           updated_at_iso, updated_at_ms, synced_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo, number) DO UPDATE SET
           kind = excluded.kind,
           title = excluded.title,
           body = excluded.body,
           state = excluded.state,
           is_draft = excluded.is_draft,
           is_merged = excluded.is_merged,
           author_login = excluded.author_login,
           html_url = excluded.html_url,
           labels_json = excluded.labels_json,
           assignees_json = excluded.assignees_json,
           reviewers_json = excluded.reviewers_json,
           stage = excluded.stage,
           priority = excluded.priority,
           priority_rank = excluded.priority_rank,
           track = excluded.track,
           is_best_of_2 = excluded.is_best_of_2,
           has_winner = excluded.has_winner,
           has_human_override = excluded.has_human_override,
           active_leases_json = excluded.active_leases_json,
           events_etag = CASE WHEN excluded.events_etag <> '' THEN excluded.events_etag ELSE repo_items.events_etag END,
           events_synced_at = CASE WHEN excluded.events_synced_at > 0 THEN excluded.events_synced_at ELSE repo_items.events_synced_at END,
           updated_at_iso = excluded.updated_at_iso,
           updated_at_ms = excluded.updated_at_ms,
           synced_at = excluded.synced_at`
      )
      .run(
        row.repo,
        row.number,
        row.kind,
        row.title,
        row.body,
        row.state,
        row.is_draft,
        row.is_merged,
        row.author_login,
        row.html_url,
        row.labels_json,
        row.assignees_json,
        row.reviewers_json,
        row.stage,
        row.priority,
        row.priority_rank,
        row.track,
        row.is_best_of_2,
        row.has_winner,
        row.has_human_override,
        row.active_leases_json,
        row.events_etag,
        row.events_synced_at,
        row.updated_at_iso,
        row.updated_at_ms,
        row.synced_at
      );

    return this.getRepoItem(row.repo, row.number);
  }

  #hydrateItem(row) {
    if (!row) return null;
    return {
      ...row,
      is_draft: Boolean(row.is_draft),
      is_merged: Boolean(row.is_merged),
      is_best_of_2: Boolean(row.is_best_of_2),
      has_winner: Boolean(row.has_winner),
      has_human_override: Boolean(row.has_human_override),
      labels: parseJsonSafe(row.labels_json, []),
      assignees: parseJsonSafe(row.assignees_json, []),
      reviewers: parseJsonSafe(row.reviewers_json, []),
      active_leases: parseJsonSafe(row.active_leases_json, {}),
    };
  }

  getRepoItem(repo, number) {
    const row = this.conn
      .prepare('SELECT * FROM repo_items WHERE repo = ? AND number = ?')
      .get(repo, Number(number));
    return this.#hydrateItem(row);
  }

  listRepoItems({ repo = '', state = '', stage = '', priority = '', kind = '', query = '', limit = 200 } = {}) {
    const where = [];
    const params = [];
    if (repo) {
      where.push('repo = ?');
      params.push(repo);
    }
    if (state) {
      where.push('state = ?');
      params.push(state);
    }
    if (stage) {
      where.push('stage = ?');
      params.push(stage);
    }
    if (priority) {
      where.push('priority = ?');
      params.push(priority);
    }
    if (kind) {
      where.push('kind = ?');
      params.push(kind);
    }
    if (query) {
      const q = `%${String(query).trim()}%`;
      where.push('(title LIKE ? OR body LIKE ? OR CAST(number AS TEXT) LIKE ?)');
      params.push(q, q, q);
    }
    const sql = `SELECT * FROM repo_items ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY priority_rank ASC, updated_at_ms DESC LIMIT ?`;
    params.push(Math.max(1, Math.min(500, Number(limit) || 200)));
    return this.conn.prepare(sql).all(...params).map((r) => this.#hydrateItem(r));
  }

  upsertRepoEvents(repo, number, events = []) {
    if (!Array.isArray(events) || events.length === 0) return 0;
    const stmt = this.conn.prepare(
      `INSERT INTO repo_events (
         repo, number, event_uid, event_type, author_login, is_bot,
         review_state, body, metadata_json, created_at_iso, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo, number, event_uid) DO UPDATE SET
         body = excluded.body,
         review_state = excluded.review_state,
         metadata_json = excluded.metadata_json`
    );
    let inserted = 0;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      for (const ev of events) {
        stmt.run(
          repo,
          Number(number),
          String(ev.event_uid),
          String(ev.event_type || 'comment'),
          String(ev.author_login || ''),
          ev.is_bot ? 1 : 0,
          String(ev.review_state || ''),
          String(ev.body || ''),
          JSON.stringify(ev.metadata || {}),
          String(ev.created_at_iso || ''),
          Number(ev.created_at_ms || 0)
        );
        inserted++;
      }
      this.conn.exec('COMMIT');
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
    return inserted;
  }

  listRepoEvents(repo, number, { limit = 200 } = {}) {
    return this.conn
      .prepare(
        `SELECT * FROM repo_events WHERE repo = ? AND number = ?
         ORDER BY created_at_ms ASC, event_uid ASC LIMIT ?`
      )
      .all(repo, Number(number), limit)
      .map((r) => ({
        ...r,
        is_bot: Boolean(r.is_bot),
        metadata: parseJsonSafe(r.metadata_json, {}),
      }));
  }

  // ---------- Layer 2: Subscription-Isolated State ----------
  getSubscriptionItem(subscriptionId, repo, number) {
    const row = this.conn
      .prepare(
        'SELECT * FROM subscription_items WHERE subscription_id = ? AND repo = ? AND number = ?'
      )
      .get(subscriptionId, repo, Number(number));
    if (!row) {
      return {
        subscription_id: subscriptionId,
        repo,
        number: Number(number),
        unread_count: 0,
        pending_dispatch: 0,
        last_dispatch_action: '',
        last_read_at: 0,
        last_dispatched_at: 0,
        muted: 0,
        pinned: 0,
        updated_at: 0,
      };
    }
    return row;
  }

  upsertSubscriptionItem(subscriptionId, repo, number, patch = {}, nowMs = Date.now()) {
    const prev = this.getSubscriptionItem(subscriptionId, repo, number);
    const next = {
      subscription_id: subscriptionId,
      repo,
      number: Number(number),
      unread_count:
        patch.unread_count !== undefined
          ? Number(patch.unread_count)
          : patch.increment_unread
            ? Number(prev.unread_count || 0) + Number(patch.increment_unread)
            : Number(prev.unread_count || 0),
      pending_dispatch:
        patch.pending_dispatch !== undefined
          ? Number(Boolean(patch.pending_dispatch))
          : Number(prev.pending_dispatch || 0),
      last_dispatch_action:
        patch.last_dispatch_action !== undefined
          ? String(patch.last_dispatch_action)
          : String(prev.last_dispatch_action || ''),
      last_read_at:
        patch.last_read_at !== undefined ? Number(patch.last_read_at) : Number(prev.last_read_at || 0),
      last_dispatched_at:
        patch.last_dispatched_at !== undefined
          ? Number(patch.last_dispatched_at)
          : Number(prev.last_dispatched_at || 0),
      muted: patch.muted !== undefined ? Number(Boolean(patch.muted)) : Number(prev.muted || 0),
      pinned: patch.pinned !== undefined ? Number(Boolean(patch.pinned)) : Number(prev.pinned || 0),
      updated_at: nowMs,
    };

    this.conn
      .prepare(
        `INSERT INTO subscription_items (
           subscription_id, repo, number, unread_count, pending_dispatch,
           last_dispatch_action, last_read_at, last_dispatched_at, muted, pinned, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(subscription_id, repo, number) DO UPDATE SET
           unread_count = excluded.unread_count,
           pending_dispatch = excluded.pending_dispatch,
           last_dispatch_action = excluded.last_dispatch_action,
           last_read_at = excluded.last_read_at,
           last_dispatched_at = excluded.last_dispatched_at,
           muted = excluded.muted,
           pinned = excluded.pinned,
           updated_at = excluded.updated_at`
      )
      .run(
        next.subscription_id,
        next.repo,
        next.number,
        next.unread_count,
        next.pending_dispatch,
        next.last_dispatch_action,
        next.last_read_at,
        next.last_dispatched_at,
        next.muted,
        next.pinned,
        next.updated_at
      );

    return next;
  }

  getLabelEpoch(subscriptionId, repo, number, ruleKey = 'stage_rule') {
    return (
      this.conn
        .prepare(
          `SELECT * FROM label_epochs WHERE subscription_id = ? AND repo = ? AND number = ? AND rule_key = ?`
        )
        .get(subscriptionId, repo, Number(number), ruleKey) || {
        subscription_id: subscriptionId,
        repo,
        number: Number(number),
        rule_key: ruleKey,
        is_active: 0,
        epoch: 0,
        last_transition_at: 0,
      }
    );
  }

  setLabelEpoch(subscriptionId, repo, number, ruleKey, { isActive, epoch }, nowMs = Date.now()) {
    this.conn
      .prepare(
        `INSERT INTO label_epochs (subscription_id, repo, number, rule_key, is_active, epoch, last_transition_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(subscription_id, repo, number, rule_key) DO UPDATE SET
           is_active = excluded.is_active,
           epoch = excluded.epoch,
           last_transition_at = excluded.last_transition_at`
      )
      .run(subscriptionId, repo, Number(number), ruleKey, isActive ? 1 : 0, Number(epoch), nowMs);
  }

  // ---------- Worker Occupancy ----------
  reapExpiredOccupancy(nowMs = Date.now()) {
    const res = this.conn
      .prepare(`DELETE FROM worker_occupancy WHERE status = 'released' OR expires_at <= ?`)
      .run(nowMs);
    return Number(res?.changes || 0);
  }

  listActiveOccupancy({ memberId = '', subscriptionId = '', repo = '', number = null, nowMs = Date.now() } = {}) {
    const where = [`status = 'busy'`, `expires_at > ?`];
    const params = [nowMs];
    if (memberId) {
      where.push('member_id = ?');
      params.push(memberId);
    }
    if (subscriptionId) {
      where.push('subscription_id = ?');
      params.push(subscriptionId);
    }
    if (repo) {
      where.push('repo = ?');
      params.push(repo);
    }
    if (number !== null && number !== undefined) {
      where.push('number = ?');
      params.push(Number(number));
    }
    return this.conn
      .prepare(`SELECT * FROM worker_occupancy WHERE ${where.join(' AND ')} ORDER BY acquired_at ASC`)
      .all(...params);
  }

  countActiveOccupancyForMember(memberId, nowMs = Date.now(), { subscriptionId = '' } = {}) {
    if (subscriptionId) {
      const row = this.conn
        .prepare(
          `SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE subscription_id = ? AND member_id = ? AND status = 'busy' AND expires_at > ?`
        )
        .get(subscriptionId, memberId, nowMs);
      return Number(row?.cnt || 0);
    }
    const row = this.conn
      .prepare(`SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE member_id = ? AND status = 'busy' AND expires_at > ?`)
      .get(memberId, nowMs);
    return Number(row?.cnt || 0);
  }

  countActiveOccupancyForSubscription(subscriptionId, nowMs = Date.now()) {
    const row = this.conn
      .prepare(
        `SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE subscription_id = ? AND status = 'busy' AND expires_at > ?`
      )
      .get(subscriptionId, nowMs);
    return Number(row?.cnt || 0);
  }

  acquireOccupancy({
    memberId,
    subscriptionId,
    repo,
    number,
    slot = 'default',
    conversationId = '',
    deliveryId = '',
    unit = '',
    ttlMs = 45 * 60_000,
    nowMs = Date.now(),
  }) {
    const expiresAt = nowMs + Math.max(60_000, Number(ttlMs));
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      this.conn
        .prepare(
          `DELETE FROM worker_occupancy
           WHERE subscription_id = ? AND repo = ? AND number = ? AND slot = ? AND member_id != ?`
        )
        .run(subscriptionId, repo, Number(number), slot, memberId);
      this.conn
        .prepare(
          `INSERT INTO worker_occupancy (
             member_id, subscription_id, repo, number, slot, conversation_id, delivery_id, unit, acquired_at, expires_at, status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'busy')
           ON CONFLICT(member_id, repo, number, slot) DO UPDATE SET
             subscription_id = excluded.subscription_id,
             conversation_id = excluded.conversation_id,
             delivery_id = excluded.delivery_id,
             unit = excluded.unit,
             acquired_at = excluded.acquired_at,
             expires_at = excluded.expires_at,
             status = 'busy'`
        )
        .run(
          memberId,
          subscriptionId,
          repo,
          Number(number),
          slot,
          conversationId,
          deliveryId,
          unit,
          nowMs,
          expiresAt
        );
      this.conn.exec('COMMIT');
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  releaseOccupancy({ memberId = '', subscriptionId = '', repo = '', number = null, slot = '' } = {}) {
    const where = [];
    const params = [];
    if (memberId) {
      where.push('member_id = ?');
      params.push(memberId);
    }
    if (subscriptionId) {
      where.push('subscription_id = ?');
      params.push(subscriptionId);
    }
    if (repo) {
      where.push('repo = ?');
      params.push(repo);
    }
    if (number !== null && number !== undefined) {
      where.push('number = ?');
      params.push(Number(number));
    }
    if (slot) {
      where.push('slot = ?');
      params.push(slot);
    }
    if (where.length === 0) return 0;
    const res = this.conn.prepare(`DELETE FROM worker_occupancy WHERE ${where.join(' AND ')}`).run(...params);
    return Number(res?.changes || 0);
  }

  // ---------- Dispatch Log & Atomic Claims ----------
  claimDispatchEvent({
    eventKey,
    subscriptionId,
    repo,
    number,
    unit = '',
    slot = 'default',
    routeMode = '',
    ruleReason = '',
    modelRequested = '',
    promptPreview = '',
    nowMs = Date.now(),
  }) {
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.conn
        .prepare('SELECT id, status FROM dispatch_log WHERE event_key = ?')
        .get(eventKey);
      if (existing) {
        this.conn.exec('COMMIT');
        return false;
      }
      this.conn
        .prepare(
          `INSERT INTO dispatch_log (
             event_key, subscription_id, repo, number, unit, slot, route_mode,
             model_requested, rule_reason, status, prompt_preview, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, ?)`
        )
        .run(
          eventKey,
          subscriptionId,
          repo,
          Number(number),
          unit,
          slot,
          routeMode,
          modelRequested,
          ruleReason,
          promptPreview,
          nowMs,
          nowMs
        );
      this.conn.exec('COMMIT');
      return true;
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  getDispatchByEventKey(eventKey) {
    const row = this.conn.prepare('SELECT * FROM dispatch_log WHERE event_key = ?').get(eventKey);
    if (!row) return null;
    return {
      ...row,
      fallback_attempts: parseJsonSafe(row.fallback_attempts_json, []),
    };
  }

  updateDispatchStatus(
    eventKey,
    status,
    {
      detail,
      targetConversationId,
      deliveryId,
      modelUsed,
      fallbackAttempts,
      retryCount,
      nextRetryAt,
      promptPreview,
      unit,
      slot,
      routeMode,
    } = {},
    nowMs = Date.now()
  ) {
    const sets = ['status = ?', 'updated_at = ?'];
    const params = [status, nowMs];
    if (detail !== undefined) {
      sets.push('detail = ?');
      params.push(String(detail));
    }
    if (targetConversationId !== undefined) {
      sets.push('target_conversation_id = ?');
      params.push(String(targetConversationId));
    }
    if (deliveryId !== undefined) {
      sets.push('delivery_id = ?');
      params.push(String(deliveryId));
    }
    if (modelUsed !== undefined) {
      sets.push('model_used = ?');
      params.push(String(modelUsed));
    }
    if (fallbackAttempts !== undefined) {
      sets.push('fallback_attempts_json = ?');
      params.push(JSON.stringify(fallbackAttempts));
    }
    if (retryCount !== undefined) {
      sets.push('retry_count = ?');
      params.push(Number(retryCount));
    }
    if (nextRetryAt !== undefined) {
      sets.push('next_retry_at = ?');
      params.push(Number(nextRetryAt));
    }
    if (promptPreview !== undefined) {
      sets.push('prompt_preview = ?');
      params.push(String(promptPreview));
    }
    if (unit !== undefined) {
      sets.push('unit = ?');
      params.push(String(unit));
    }
    if (slot !== undefined) {
      sets.push('slot = ?');
      params.push(String(slot));
    }
    if (routeMode !== undefined) {
      sets.push('route_mode = ?');
      params.push(String(routeMode));
    }
    params.push(eventKey);
    this.conn.prepare(`UPDATE dispatch_log SET ${sets.join(', ')} WHERE event_key = ?`).run(...params);
  }

  releaseClaimedDispatches(eventKeys = [], nowMs = Date.now()) {
    const cleanKeys = Array.from(
      new Set(
        (Array.isArray(eventKeys) ? eventKeys : [eventKeys])
          .map((k) => String(k || '').trim())
          .filter(Boolean)
      )
    );
    if (cleanKeys.length === 0) return 0;
    const stmt = this.conn.prepare(
      `UPDATE dispatch_log
       SET status = 'failed', next_retry_at = 0, detail = 'released_on_shutdown', updated_at = ?
       WHERE event_key = ? AND status = 'claimed'`
    );
    let released = 0;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      for (const key of cleanKeys) {
        const res = stmt.run(Number(nowMs), key);
        released += Number(res?.changes || 0);
      }
      this.conn.exec('COMMIT');
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
    return released;
  }

  getLastDispatchedAtForSubscription(subscriptionId, repo, number) {
    const row = this.conn
      .prepare(
        `SELECT MAX(updated_at) AS last_at FROM dispatch_log
         WHERE subscription_id = ? AND repo = ? AND number = ? AND status IN ('sent', 'notified', 'pending_pane', 'pane_claimed', 'queued', 'started', 'unconfirmed')`
      )
      .get(subscriptionId, repo, Number(number));
    return Number(row?.last_at || 0);
  }

  listPendingRetries(nowMs = Date.now(), limit = 20) {
    return this.conn
      .prepare(
        `SELECT * FROM dispatch_log
         WHERE status = 'failed'
           AND next_retry_at > 0
           AND next_retry_at <= ?
           AND event_key NOT LIKE 'ch:%'
           AND number > 0
         ORDER BY next_retry_at ASC LIMIT ?`
      )
      .all(nowMs, limit)
      .map((r) => ({
        ...r,
        fallback_attempts: parseJsonSafe(r.fallback_attempts_json, []),
      }));
  }

  listPendingDeliveries() {
    return this.conn.prepare(`
      SELECT delivery_id AS deliveryId, target_conversation_id AS conversationId,
             status, MIN(updated_at) AS updatedAt
      FROM dispatch_log WHERE status IN ('queued', 'started') AND delivery_id <> ''
      GROUP BY delivery_id, target_conversation_id, status
    `).all();
  }

  // One submission can represent several coalesced Slack messages. A delayed
  // receipt must never overwrite a terminal status or a dismissed inbox row.
  settleDelivery(deliveryId, status, detail, nowMs = Date.now()) {
    if (!deliveryId || !['started', 'sent', 'failed', 'unconfirmed'].includes(status)) return;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.conn.prepare(`
        UPDATE dispatch_log SET status = ?, detail = ?, updated_at = ?
        WHERE delivery_id = ? AND status IN ('queued', 'started') AND status <> ?
        RETURNING event_key
      `).all(status, detail, nowMs, deliveryId, status);
      const update = this.conn.prepare(`
        UPDATE channel_inbox SET status = ?, last_error = ?, updated_at = ?
        WHERE event_key = ? AND status IN ('queued', 'started')
      `);
      const error = status === 'failed' || status === 'unconfirmed' ? detail : '';
      for (const row of rows) update.run(status, error, nowMs, row.event_key);
      if (status === 'failed' && rows.length) {
        // Never release a newer assignment of the same slot.
        this.conn.prepare('DELETE FROM worker_occupancy WHERE delivery_id = ?').run(deliveryId);
      }
      this.conn.exec('COMMIT');
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  listQueuedBusyDispatches(subscriptionId = '', limit = 50) {
    const where = [`status = 'queued_busy'`];
    const params = [];
    if (subscriptionId) {
      where.push('subscription_id = ?');
      params.push(subscriptionId);
    }
    params.push(limit);
    return this.conn
      .prepare(`SELECT * FROM dispatch_log WHERE ${where.join(' AND ')} ORDER BY created_at ASC LIMIT ?`)
      .all(...params)
      .map((r) => ({
        ...r,
        fallback_attempts: parseJsonSafe(r.fallback_attempts_json, []),
      }));
  }

  clearUnreadForItem(repo, number, nowMs = Date.now()) {
    this.conn
      .prepare(
        `UPDATE subscription_items SET unread_count = 0, pending_dispatch = 0, last_read_at = ?, updated_at = ?
         WHERE repo = ? AND number = ?`
      )
      .run(nowMs, nowMs, repo, Number(number));
  }

  hasProcessedDispatchForPrefix(baseEventKey) {
    const row = this.conn
      .prepare(
        `SELECT COUNT(*) AS cnt FROM dispatch_log
         WHERE (event_key = ? OR event_key LIKE ?) AND status != 'queued_busy'`
      )
      .get(baseEventKey, `${baseEventKey}:%`);
    return Number(row?.cnt || 0) > 0;
  }

  countPendingPaneDispatches() {
    const row = this.conn
      .prepare(`SELECT COUNT(*) AS cnt FROM dispatch_log WHERE status IN ('pending_pane', 'pane_claimed')`)
      .get();
    return Number(row?.cnt || 0);
  }

  countUnconfirmedDeliveries({ repo = '' } = {}) {
    const cleanRepo = String(repo || '').trim();
    const row = cleanRepo
      ? this.conn
          .prepare(`SELECT COUNT(*) AS cnt FROM dispatch_log WHERE status = 'unconfirmed' AND repo = ?`)
          .get(cleanRepo)
      : this.conn
          .prepare(`SELECT COUNT(*) AS cnt FROM dispatch_log WHERE status = 'unconfirmed'`)
          .get();
    return Number(row?.cnt || 0);
  }

  listDispatchLogs({ subscriptionId = '', repo = '', number = null, limit = 80 } = {}) {
    const where = [];
    const params = [];
    if (subscriptionId) {
      where.push('subscription_id = ?');
      params.push(subscriptionId);
    }
    if (repo) {
      where.push('repo = ?');
      params.push(repo);
    }
    if (number !== null && number !== undefined) {
      where.push('number = ?');
      params.push(Number(number));
    }
    const sql = `SELECT * FROM dispatch_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY updated_at DESC, id DESC LIMIT ?`;
    params.push(limit);
    return this.conn
      .prepare(sql)
      .all(...params)
      .map((r) => ({
        ...r,
        fallback_attempts: parseJsonSafe(r.fallback_attempts_json, []),
      }));
  }

  /**
   * Purge all cached Layer 1 & Layer 2 records for a removed repository.
   */
  deleteRepoData(repo, { subscriptionIds = [] } = {}) {
    const slug = String(repo || '').trim();
    if (!slug) {
      return { deletedItems: 0, deletedEvents: 0, deletedLogs: 0, deletedOccupancies: 0 };
    }
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const linkedSubsRows = this.conn
        .prepare('SELECT DISTINCT subscription_id FROM subscription_items WHERE repo = ?')
        .all(slug);
      const subIds = Array.from(
        new Set([
          ...linkedSubsRows.map((r) => r.subscription_id).filter(Boolean),
          ...(Array.isArray(subscriptionIds) ? subscriptionIds.filter(Boolean) : []),
        ])
      );

      this.conn.prepare('DELETE FROM repos_sync_state WHERE repo = ?').run(slug);
      const itemsRes = this.conn.prepare('DELETE FROM repo_items WHERE repo = ?').run(slug);
      const eventsRes = this.conn.prepare('DELETE FROM repo_events WHERE repo = ?').run(slug);
      this.conn.prepare('DELETE FROM subscription_items WHERE repo = ?').run(slug);
      this.conn.prepare('DELETE FROM label_epochs WHERE repo = ?').run(slug);
      const occRes = this.conn.prepare('DELETE FROM worker_occupancy WHERE repo = ?').run(slug);
      const logsRes = this.conn.prepare('DELETE FROM dispatch_log WHERE repo = ?').run(slug);
      this.conn.prepare('DELETE FROM task_channel_threads WHERE repo = ?').run(slug);
      this.conn.prepare('DELETE FROM channel_escalation_log WHERE repo = ?').run(slug);
      for (const sid of subIds) {
        this.conn.prepare('DELETE FROM channel_cursors WHERE subscription_id = ?').run(sid);
        this.conn.prepare('DELETE FROM channel_messages WHERE subscription_id = ?').run(sid);
        this.conn.prepare('DELETE FROM channel_inbox WHERE subscription_id = ?').run(sid);
      }
      this.conn.exec('COMMIT');

      const owners = this.getKv('active_pane_owners', null);
      if (owners && typeof owners === 'object') {
        let changed = false;
        const cleaned = {};
        for (const [k, v] of Object.entries(owners)) {
          if (v && v.repo === slug) {
            changed = true;
            continue;
          }
          cleaned[k] = v;
        }
        if (changed) {
          this.setKv('active_pane_owners', cleaned);
        }
      }

      return {
        deletedItems: Number(itemsRes?.changes || 0),
        deletedEvents: Number(eventsRes?.changes || 0),
        deletedLogs: Number(logsRes?.changes || 0),
        deletedOccupancies: Number(occRes?.changes || 0),
      };
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Purge subscription-scoped caches when a subscription is deleted.
   */
  deleteSubscriptionData(subscriptionId) {
    const subId = String(subscriptionId || '').trim();
    if (!subId) return 0;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const sRes = this.conn.prepare('DELETE FROM subscription_items WHERE subscription_id = ?').run(subId);
      const eRes = this.conn.prepare('DELETE FROM label_epochs WHERE subscription_id = ?').run(subId);
      const oRes = this.conn.prepare('DELETE FROM worker_occupancy WHERE subscription_id = ?').run(subId);
      const dRes = this.conn.prepare('DELETE FROM dispatch_log WHERE subscription_id = ?').run(subId);
      const cRes = this.conn.prepare('DELETE FROM channel_cursors WHERE subscription_id = ?').run(subId);
      const mRes = this.conn.prepare('DELETE FROM channel_messages WHERE subscription_id = ?').run(subId);
      const iRes = this.conn.prepare('DELETE FROM channel_inbox WHERE subscription_id = ?').run(subId);
      const tRes = this.conn.prepare('DELETE FROM task_channel_threads WHERE subscription_id = ?').run(subId);
      const escRes = this.conn.prepare('DELETE FROM channel_escalation_log WHERE subscription_id = ?').run(subId);
      this.conn.exec('COMMIT');
      return (
        Number(sRes?.changes || 0) +
        Number(eRes?.changes || 0) +
        Number(oRes?.changes || 0) +
        Number(dRes?.changes || 0) +
        Number(cRes?.changes || 0) +
        Number(mRes?.changes || 0) +
        Number(iRes?.changes || 0) +
        Number(tRes?.changes || 0) +
        Number(escRes?.changes || 0)
      );
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  // ---------- External Human Channel State ----------
  #hydrateChannelCursor(row) {
    if (!row) return null;
    const threadWatermarks = capThreadWatermarks(
      parseJsonSafe(row.thread_watermarks_json, {}),
      100
    );
    return {
      ...row,
      seeded_cursor: String(row.seeded_cursor || ''),
      thread_watermarks_json: JSON.stringify(threadWatermarks),
      thread_watermarks: threadWatermarks,
    };
  }

  getChannelCursor(subscriptionId, provider, channelId) {
    const row = this.conn
      .prepare(
        `SELECT * FROM channel_cursors WHERE subscription_id = ? AND provider = ? AND channel_id = ?`
      )
      .get(subscriptionId, provider, channelId);
    if (!row) {
      return {
        subscription_id: subscriptionId,
        provider,
        channel_id: channelId,
        cursor: '',
        seeded_cursor: '',
        thread_watermarks_json: '{}',
        thread_watermarks: {},
        last_poll_at: 0,
        last_error: '',
        updated_at: 0,
      };
    }
    return this.#hydrateChannelCursor(row);
  }

  upsertChannelCursor(subscriptionId, provider, channelId, patch = {}) {
    const prev = this.getChannelCursor(subscriptionId, provider, channelId);
    const nowMs = patch.nowMs ?? Date.now();
    let nextWatermarks = prev.thread_watermarks || {};
    if (patch.threadWatermarks !== undefined) {
      if (patch.replaceThreadWatermarks === true) {
        nextWatermarks = capThreadWatermarks(patch.threadWatermarks, 100);
      } else {
        const incoming =
          patch.threadWatermarks instanceof Map
            ? Object.fromEntries(patch.threadWatermarks.entries())
            : patch.threadWatermarks && typeof patch.threadWatermarks === 'object'
              ? patch.threadWatermarks
              : {};
        nextWatermarks = capThreadWatermarks({ ...nextWatermarks, ...incoming }, 100);
      }
    }
    const next = {
      subscription_id: subscriptionId,
      provider,
      channel_id: channelId,
      cursor: patch.cursor !== undefined ? String(patch.cursor) : String(prev.cursor || ''),
      seeded_cursor:
        patch.seededCursor !== undefined
          ? String(patch.seededCursor)
          : String(prev.seeded_cursor || ''),
      thread_watermarks_json: JSON.stringify(nextWatermarks),
      last_poll_at:
        patch.lastPollAt !== undefined ? Number(patch.lastPollAt) : Number(prev.last_poll_at || 0),
      last_error:
        patch.lastError !== undefined ? String(patch.lastError) : String(prev.last_error || ''),
      updated_at: nowMs,
    };
    this.conn
      .prepare(
        `INSERT INTO channel_cursors (
           subscription_id, provider, channel_id, cursor, seeded_cursor, thread_watermarks_json,
           last_poll_at, last_error, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(subscription_id, provider, channel_id) DO UPDATE SET
           cursor = excluded.cursor,
           seeded_cursor = excluded.seeded_cursor,
           thread_watermarks_json = excluded.thread_watermarks_json,
           last_poll_at = excluded.last_poll_at,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`
      )
      .run(
        next.subscription_id,
        next.provider,
        next.channel_id,
        next.cursor,
        next.seeded_cursor,
        next.thread_watermarks_json,
        next.last_poll_at,
        next.last_error,
        next.updated_at
      );
    return {
      ...next,
      thread_watermarks: nextWatermarks,
    };
  }

  getChannelThreadLatestMap(subscriptionId, provider, channelId) {
    const rows = this.conn
      .prepare(
        `SELECT thread_id, MAX(message_id) AS latest_ts
         FROM channel_messages
         WHERE subscription_id = ? AND provider = ? AND channel_id = ? AND thread_id <> ''
         GROUP BY thread_id`
      )
      .all(subscriptionId, provider, channelId);
    const out = {};
    for (const r of rows) {
      if (r.thread_id && r.latest_ts) {
        out[r.thread_id] = String(r.latest_ts);
      }
    }
    return capThreadWatermarks(out, 100);
  }

  resetChannelCursor(subscriptionId) {
    const subId = String(subscriptionId || '').trim();
    if (!subId) return 0;
    const res = this.conn.prepare('DELETE FROM channel_cursors WHERE subscription_id = ?').run(subId);
    return Number(res?.changes || 0);
  }

  clearChannelCursorError(subscriptionId, provider = '', channelId = '') {
    const subId = String(subscriptionId || '').trim();
    if (!subId) return 0;
    const where = ['subscription_id = ?'];
    const params = [Date.now(), subId];
    const cleanProvider = String(provider || '').trim();
    const cleanChannel = String(channelId || '').trim();
    if (cleanProvider) {
      where.push('provider = ?');
      params.push(cleanProvider);
    }
    if (cleanChannel) {
      where.push('channel_id = ?');
      params.push(cleanChannel);
    }
    const res = this.conn
      .prepare(`UPDATE channel_cursors SET last_error = '', updated_at = ? WHERE ${where.join(' AND ')}`)
      .run(...params);
    return Number(res?.changes || 0);
  }

  listChannelCursors({ subscriptionId = '' } = {}) {
    const rows = subscriptionId
      ? this.conn
          .prepare('SELECT * FROM channel_cursors WHERE subscription_id = ? ORDER BY updated_at DESC')
          .all(subscriptionId)
      : this.conn.prepare('SELECT * FROM channel_cursors ORDER BY updated_at DESC').all();
    return rows.map((r) => this.#hydrateChannelCursor(r));
  }

  // ---------- Persistent Channel Inbox Queue ----------
  #hydrateChannelInbox(row) {
    if (!row) return null;
    return {
      ...row,
      ack_reacted: Boolean(row.ack_reacted),
      attachments: parseJsonSafe(row.attachments_json, []),
    };
  }

  getChannelInboxByEventKey(eventKey) {
    const row = this.conn
      .prepare('SELECT * FROM channel_inbox WHERE event_key = ?')
      .get(String(eventKey || ''));
    return this.#hydrateChannelInbox(row);
  }

  getChannelInboxById(id) {
    const row = this.conn
      .prepare('SELECT * FROM channel_inbox WHERE id = ?')
      .get(Number(id));
    return this.#hydrateChannelInbox(row);
  }

  enqueueChannelInbox(item, nowMs = Date.now()) {
    const eventKey = String(item?.eventKey || '').trim();
    if (!eventKey) {
      throw new Error('channel_inbox requires eventKey');
    }
    const attachmentsJson = JSON.stringify(Array.isArray(item.attachments) ? item.attachments : []);
    const textPreview = String(item.textPreview || '').trim().slice(0, 240);
    const status = String(item.status || 'pending').trim() || 'pending';
    const maxRetries = Math.max(0, Math.min(10, Number(item.maxRetries ?? 3)));
    const info = this.conn
      .prepare(
        `INSERT OR IGNORE INTO channel_inbox (
           event_key, subscription_id, provider, channel_id, message_id, thread_id,
           sender_id, sender_name, text_preview, attachments_json, matched_reason,
           prompt, status, retry_count, max_retries, next_retry_at, claimed_at,
           last_error, ack_reacted, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        eventKey,
        String(item.subscriptionId || ''),
        String(item.provider || ''),
        String(item.channelId || ''),
        String(item.messageId || ''),
        String(item.threadId || ''),
        String(item.senderId || ''),
        String(item.senderName || ''),
        textPreview,
        attachmentsJson,
        String(item.matchedReason || ''),
        String(item.prompt || ''),
        status,
        Number(item.retryCount || 0),
        maxRetries,
        Number(item.nextRetryAt || 0),
        Number(item.claimedAt || 0),
        String(item.lastError || ''),
        item.ackReacted ? 1 : 0,
        Number(item.createdAt || nowMs),
        Number(item.updatedAt || nowMs)
      );
    return {
      inserted: Number(info?.changes || 0) > 0,
      row: this.getChannelInboxByEventKey(eventKey),
    };
  }

  listDueChannelInbox({ subscriptionId = '', subscriptionIds = null, nowMs = Date.now(), limit = 50 } = {}) {
    const where = [`((status = 'pending' AND next_retry_at <= ?) OR status = 'waiting_target')`];
    const params = [Number(nowMs)];
    if (subscriptionId) {
      where.push('subscription_id = ?');
      params.push(String(subscriptionId).trim());
    }
    if (Array.isArray(subscriptionIds)) {
      const cleanSubIds = Array.from(
        new Set(subscriptionIds.map((s) => String(s || '').trim()).filter(Boolean))
      );
      if (cleanSubIds.length === 0) return [];
      where.push(`subscription_id IN (${cleanSubIds.map(() => '?').join(', ')})`);
      params.push(...cleanSubIds);
    }
    params.push(Math.max(1, Math.min(200, Number(limit) || 50)));
    return this.conn
      .prepare(
        `SELECT * FROM channel_inbox
         WHERE ${where.join(' AND ')}
         ORDER BY created_at ASC, id ASC LIMIT ?`
      )
      .all(...params)
      .map((r) => this.#hydrateChannelInbox(r));
  }

  listChannelInboxItems({ subscriptionId = '', subscriptionIds = null, statuses = [], limit = 50 } = {}) {
    const where = [];
    const params = [];
    if (subscriptionId) {
      where.push('subscription_id = ?');
      params.push(String(subscriptionId).trim());
    }
    if (Array.isArray(subscriptionIds)) {
      const cleanSubIds = Array.from(
        new Set(subscriptionIds.map((s) => String(s || '').trim()).filter(Boolean))
      );
      if (cleanSubIds.length === 0) return [];
      where.push(`subscription_id IN (${cleanSubIds.map(() => '?').join(', ')})`);
      params.push(...cleanSubIds);
    }
    const cleanStatuses = Array.isArray(statuses)
      ? statuses.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    if (cleanStatuses.length > 0) {
      where.push(`status IN (${cleanStatuses.map(() => '?').join(', ')})`);
      params.push(...cleanStatuses);
    }
    const sql = `SELECT * FROM channel_inbox ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY updated_at DESC, id DESC LIMIT ?`;
    params.push(Math.max(1, Math.min(200, Number(limit) || 50)));
    return this.conn
      .prepare(sql)
      .all(...params)
      .map((r) => this.#hydrateChannelInbox(r));
  }

  reclaimStaleChannelInboxClaims(staleMs = 60_000, nowMs = Date.now()) {
    const cutoff = Number(nowMs) - Math.max(1000, Number(staleMs) || 60_000);
    const res = this.conn
      .prepare(
        `UPDATE channel_inbox
         SET status = 'pending', claimed_at = 0, next_retry_at = ?, updated_at = ?
         WHERE status = 'claimed' AND claimed_at > 0 AND claimed_at <= ?`
      )
      .run(Number(nowMs), Number(nowMs), cutoff);
    return Number(res?.changes || 0);
  }

  claimChannelInboxItems(ids = [], nowMs = Date.now()) {
    const cleanIds = Array.from(
      new Set((Array.isArray(ids) ? ids : [ids]).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))
    );
    if (cleanIds.length === 0) return [];
    const stmt = this.conn.prepare(
      `UPDATE channel_inbox
       SET status = 'claimed', claimed_at = ?, updated_at = ?
       WHERE id = ? AND status IN ('pending', 'waiting_target')`
    );
    const claimedIds = [];
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      for (const id of cleanIds) {
        const res = stmt.run(Number(nowMs), Number(nowMs), id);
        if (Number(res?.changes || 0) > 0) {
          claimedIds.push(id);
        }
      }
      this.conn.exec('COMMIT');
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
    return claimedIds;
  }

  touchChannelInboxClaim(ids, nowMs = Date.now()) {
    const cleanIds = Array.from(
      new Set((Array.isArray(ids) ? ids : [ids]).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))
    );
    if (cleanIds.length === 0) return 0;
    const stmt = this.conn.prepare(
      `UPDATE channel_inbox SET claimed_at = ?, updated_at = ? WHERE id = ? AND status = 'claimed'`
    );
    let touched = 0;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      for (const id of cleanIds) {
        const res = stmt.run(Number(nowMs), Number(nowMs), id);
        touched += Number(res?.changes || 0);
      }
      this.conn.exec('COMMIT');
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
    return touched;
  }

  releaseChannelInboxClaims(ids = [], nowMs = Date.now()) {
    const cleanIds = Array.from(
      new Set((Array.isArray(ids) ? ids : [ids]).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))
    );
    if (cleanIds.length === 0) return 0;
    const stmt = this.conn.prepare(
      `UPDATE channel_inbox
       SET status = 'pending', claimed_at = 0, next_retry_at = 0, updated_at = ?
       WHERE id = ? AND status = 'claimed'`
    );
    let released = 0;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      for (const id of cleanIds) {
        const res = stmt.run(Number(nowMs), id);
        released += Number(res?.changes || 0);
      }
      this.conn.exec('COMMIT');
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
    return released;
  }

  markChannelAckReacted(ids) {
    // An asynchronous reaction must not roll back a newer delivery receipt.
    const stmt = this.conn.prepare('UPDATE channel_inbox SET ack_reacted = 1 WHERE id = ?');
    for (const id of ids) stmt.run(id);
  }

  updateChannelInboxStatus(ids, status, patch = {}, nowMs = Date.now()) {
    const cleanIds = Array.from(
      new Set((Array.isArray(ids) ? ids : [ids]).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))
    );
    if (cleanIds.length === 0) return 0;

    const sets = ['status = ?', 'updated_at = ?'];
    const params = [String(status), Number(nowMs)];
    if (patch.claimedAt !== undefined) {
      sets.push('claimed_at = ?');
      params.push(Number(patch.claimedAt));
    } else if (status !== 'claimed') {
      sets.push('claimed_at = 0');
    }
    if (patch.retryCount !== undefined) {
      sets.push('retry_count = ?');
      params.push(Number(patch.retryCount));
    }
    if (patch.nextRetryAt !== undefined) {
      sets.push('next_retry_at = ?');
      params.push(Number(patch.nextRetryAt));
    }
    if (patch.lastError !== undefined) {
      sets.push('last_error = ?');
      params.push(String(patch.lastError));
    }
    if (patch.ackReacted !== undefined) {
      sets.push('ack_reacted = ?');
      params.push(patch.ackReacted ? 1 : 0);
    }
    if (patch.attachments !== undefined) {
      sets.push('attachments_json = ?');
      params.push(JSON.stringify(Array.isArray(patch.attachments) ? patch.attachments : []));
    }
    if (patch.prompt !== undefined) {
      sets.push('prompt = ?');
      params.push(String(patch.prompt));
    }

    const stmt = this.conn.prepare(`UPDATE channel_inbox SET ${sets.join(', ')} WHERE id = ?`);
    let updated = 0;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      for (const id of cleanIds) {
        const res = stmt.run(...params, id);
        updated += Number(res?.changes || 0);
      }
      this.conn.exec('COMMIT');
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
    return updated;
  }

  resetChannelInboxForRetry({ id = null, subscriptionId = '', subscriptionIds = null } = {}, nowMs = Date.now()) {
    const where = [`status IN ('failed', 'waiting_target', 'pending', 'blocked_hop_limit')`];
    const params = [Number(nowMs)];
    if (id !== null && id !== undefined && Number(id) > 0) {
      where.push('id = ?');
      params.push(Number(id));
    }
    if (subscriptionId) {
      where.push('subscription_id = ?');
      params.push(String(subscriptionId).trim());
    }
    if (Array.isArray(subscriptionIds)) {
      const cleanSubIds = Array.from(
        new Set(subscriptionIds.map((s) => String(s || '').trim()).filter(Boolean))
      );
      if (cleanSubIds.length === 0) return 0;
      where.push(`subscription_id IN (${cleanSubIds.map(() => '?').join(', ')})`);
      params.push(...cleanSubIds);
    }
    const res = this.conn
      .prepare(
        `UPDATE channel_inbox
         SET status = 'pending', retry_count = 0, next_retry_at = 0, claimed_at = 0, last_error = '', updated_at = ?
         WHERE ${where.join(' AND ')}`
      )
      .run(...params);
    return Number(res?.changes || 0);
  }

  dismissChannelInboxItem(id, nowMs = Date.now()) {
    const numId = Number(id);
    const ts = Number(nowMs);
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const row = this.conn.prepare('SELECT event_key FROM channel_inbox WHERE id = ?').get(numId);
      const res = this.conn
        .prepare(
          `UPDATE channel_inbox
           SET status = 'dismissed', claimed_at = 0, next_retry_at = 0, updated_at = ?
           WHERE id = ? AND status <> 'sent'`
        )
        .run(ts, numId);
      if (Number(res?.changes || 0) > 0 && row?.event_key) {
        this.conn
          .prepare(
            `UPDATE dispatch_log
             SET next_retry_at = 0, updated_at = ?
             WHERE event_key = ? AND event_key LIKE 'ch:%'`
          )
          .run(ts, row.event_key);
      }
      this.conn.exec('COMMIT');
      return Number(res?.changes || 0);
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  dismissChannelInboxForSubscription(subscriptionId, nowMs = Date.now()) {
    const subId = String(subscriptionId || '').trim();
    if (!subId) return 0;
    const ts = Number(nowMs);
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.conn
        .prepare(
          `SELECT event_key FROM channel_inbox
           WHERE subscription_id = ? AND status IN ('pending', 'waiting_target', 'claimed', 'failed')`
        )
        .all(subId);
      const res = this.conn
        .prepare(
          `UPDATE channel_inbox
           SET status = 'dismissed', claimed_at = 0, next_retry_at = 0, updated_at = ?
           WHERE subscription_id = ? AND status IN ('pending', 'waiting_target', 'claimed', 'failed')`
        )
        .run(ts, subId);
      if (Number(res?.changes || 0) > 0) {
        const clearStmt = this.conn.prepare(
          `UPDATE dispatch_log
           SET next_retry_at = 0, updated_at = ?
           WHERE event_key = ? AND event_key LIKE 'ch:%'`
        );
        for (const r of rows) {
          if (r?.event_key) {
            clearStmt.run(ts, r.event_key);
          }
        }
      }
      this.conn.exec('COMMIT');
      return Number(res?.changes || 0);
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  upsertChannelMessages(subscriptionId, provider, channelId, messages = []) {
    if (!Array.isArray(messages) || messages.length === 0) return 0;
    const stmt = this.conn.prepare(
      `INSERT INTO channel_messages (
         subscription_id, provider, channel_id, message_id, thread_id,
         sender_id, sender_name, bot_id, is_bot, direction, text, raw_json, attachments_json, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(subscription_id, provider, channel_id, message_id) DO UPDATE SET
         sender_name = excluded.sender_name,
         text = excluded.text,
         raw_json = CASE
           WHEN json_valid(channel_messages.raw_json)
             AND json_valid(excluded.raw_json)
             AND json_extract(channel_messages.raw_json, '$.source') IS NOT NULL
             AND json_extract(channel_messages.raw_json, '$.source') <> ''
             AND (json_extract(excluded.raw_json, '$.source') IS NULL OR json_extract(excluded.raw_json, '$.source') = '')
           THEN json_set(excluded.raw_json, '$.source', json_extract(channel_messages.raw_json, '$.source'))
           ELSE excluded.raw_json
         END,
         attachments_json = CASE
           WHEN excluded.attachments_json <> '[]' THEN excluded.attachments_json
           ELSE channel_messages.attachments_json
         END`
    );
    let inserted = 0;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      for (const m of messages) {
        const attachments = Array.isArray(m.attachments)
          ? m.attachments
          : parseJsonSafe(m.attachments_json, []);
        stmt.run(
          subscriptionId,
          provider,
          channelId,
          String(m.messageId),
          String(m.threadId || ''),
          String(m.senderId || ''),
          String(m.senderName || ''),
          String(m.botId || ''),
          m.isBot ? 1 : 0,
          String(m.direction || 'inbound'),
          String(m.text || ''),
          JSON.stringify(m.raw || {}),
          JSON.stringify(Array.isArray(attachments) ? attachments : []),
          Number(m.createdAtMs || 0)
        );
        inserted++;
      }
      this.conn.exec('COMMIT');
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
    return inserted;
  }

  listChannelMessages(opts = {}) {
    return this.listChannelMessagePage(opts).messages;
  }

  listChannelMessagePage({
    subscriptionId,
    provider = '',
    channelId = '',
    threadId = '',
    limit = 40,
    topLevelOnly = false,
    query = '',
    before = null,
  } = {}) {
    const where = ['subscription_id = ?'];
    const params = [subscriptionId];
    if (provider) {
      where.push('provider = ?');
      params.push(provider);
    }
    if (channelId) {
      where.push('channel_id = ?');
      params.push(channelId);
    }
    if (threadId) {
      where.push('(thread_id = ? OR message_id = ?)');
      params.push(threadId, threadId);
    } else if (topLevelOnly) {
      where.push("(thread_id = '' OR thread_id = message_id)");
    }
    if (before) {
      // Slack timestamps can share a millisecond. Match both sort keys.
      where.push('(created_at_ms, message_id) < (?, ?)');
      params.push(before.createdAtMs, before.messageId);
    }
    const q = String(query || '').trim().toLowerCase();
    if (q) {
      const pattern = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
      if (!threadId && topLevelOnly) {
        where.push(
          `(LOWER(text) LIKE ? ESCAPE '\\' OR LOWER(sender_name) LIKE ? ESCAPE '\\' OR EXISTS (` +
            `SELECT 1 FROM channel_messages r ` +
            `WHERE r.subscription_id = channel_messages.subscription_id ` +
            `AND r.provider = channel_messages.provider ` +
            `AND r.channel_id = channel_messages.channel_id ` +
            `AND r.thread_id = channel_messages.message_id ` +
            `AND (LOWER(r.text) LIKE ? ESCAPE '\\' OR LOWER(r.sender_name) LIKE ? ESCAPE '\\')` +
            `))`
        );
        params.push(pattern, pattern, pattern, pattern);
      } else {
        where.push("(LOWER(text) LIKE ? ESCAPE '\\' OR LOWER(sender_name) LIKE ? ESCAPE '\\')");
        params.push(pattern, pattern);
      }
    }
    const maxLimit = Math.max(1, Math.min(200, Number(limit) || 40));
    params.push(maxLimit + 1);
    const rows = this.conn
      .prepare(
        `SELECT * FROM (
           SELECT * FROM channel_messages WHERE ${where.join(' AND ')}
           ORDER BY created_at_ms DESC, message_id DESC LIMIT ?
         ) sub ORDER BY created_at_ms ASC, message_id ASC`
      )
      .all(...params);
    const hasMore = rows.length > maxLimit;
    if (hasMore) rows.shift();
    const messages = rows.map((r) => ({
      ...r,
      is_bot: Boolean(r.is_bot),
      raw: parseJsonSafe(r.raw_json, {}),
      attachments: parseJsonSafe(r.attachments_json, []),
    }));
    return { messages, hasMore };
  }

  getChannelThreadReplyCounts(subscriptionId, provider = '', channelId = '') {
    const where = ['subscription_id = ?', "thread_id != ''", 'thread_id != message_id'];
    const params = [subscriptionId];
    if (provider) {
      where.push('provider = ?');
      params.push(provider);
    }
    if (channelId) {
      where.push('channel_id = ?');
      params.push(channelId);
    }
    const rows = this.conn
      .prepare(
        `SELECT thread_id, COUNT(*) AS cnt, MAX(created_at_ms) AS latest_at_ms
         FROM channel_messages
         WHERE ${where.join(' AND ')}
         GROUP BY thread_id`
      )
      .all(...params);
    const counts = {};
    for (const row of rows) {
      const tid = String(row.thread_id || '').trim();
      if (!tid) continue;
      counts[tid] = {
        count: Number(row.cnt || 0),
        latestAtMs: Number(row.latest_at_ms || 0),
      };
    }
    return counts;
  }

  findChannelAttachment(subscriptionId, fileId, { provider = '', channelId = '', messageId = '' } = {}) {
    const subId = String(subscriptionId || '').trim();
    const targetId = String(fileId || '').trim();
    if (!subId || !targetId) return null;

    const where = [
      'subscription_id = ?',
      'attachments_json IS NOT NULL',
      "attachments_json <> '[]'",
      "attachments_json <> ''",
    ];
    const params = [subId];
    if (provider) {
      where.push('provider = ?');
      params.push(String(provider).trim());
    }
    if (channelId) {
      where.push('channel_id = ?');
      params.push(String(channelId).trim());
    }
    if (messageId) {
      where.push('message_id = ?');
      params.push(String(messageId).trim());
    }

    const rows = this.conn
      .prepare(
        `SELECT subscription_id, provider, channel_id, message_id, attachments_json
         FROM channel_messages
         WHERE ${where.join(' AND ')}
         ORDER BY created_at_ms DESC, message_id DESC
         LIMIT 500`
      )
      .all(...params);

    for (const r of rows) {
      const list = parseJsonSafe(r.attachments_json, []);
      if (!Array.isArray(list)) continue;
      const matched = list.find((a) => a && String(a.id || '').trim() === targetId);
      if (matched) {
        return {
          subscriptionId: r.subscription_id,
          provider: r.provider,
          channelId: r.channel_id,
          messageId: r.message_id,
          attachment: matched,
        };
      }
    }
    return null;
  }

  countTrailingAutomatedMessages(
    subscriptionId,
    provider,
    channelId,
    threadId = '',
    { automatedUserIds = new Set(), automatedBotIds = new Set(), limit = 25 } = {}
  ) {
    const subId = String(subscriptionId || '').trim();
    const prov = String(provider || '').trim();
    const chan = String(channelId || '').trim();
    if (!subId || !prov || !chan) return 0;

    const cleanThread = String(threadId || '').trim();
    const maxLimit = Math.max(1, Math.min(100, Number(limit) || 25));

    const rows = cleanThread
      ? this.conn
          .prepare(
            `SELECT sender_id, bot_id, is_bot, direction, raw_json
             FROM channel_messages
             WHERE subscription_id = ? AND provider = ? AND channel_id = ?
               AND (thread_id = ? OR message_id = ?)
             ORDER BY created_at_ms DESC, message_id DESC
             LIMIT ?`
          )
          .all(subId, prov, chan, cleanThread, cleanThread, maxLimit)
      : this.conn
          .prepare(
            `SELECT sender_id, bot_id, is_bot, direction, raw_json
             FROM channel_messages
             WHERE subscription_id = ? AND provider = ? AND channel_id = ?
               AND (thread_id = '' OR thread_id IS NULL)
             ORDER BY created_at_ms DESC, message_id DESC
             LIMIT ?`
          )
          .all(subId, prov, chan, maxLimit);

    let count = 0;
    for (const row of rows) {
      const raw = parseJsonSafe(row.raw_json, {}) || {};
      if (raw.source === 'ui_sent') break;
      const isAutomated =
        row.direction === 'outbound' ||
        Boolean(row.is_bot) ||
        Boolean(String(row.bot_id || '').trim()) ||
        raw.source === 'agent_sent' ||
        raw.subtype === 'bot_message' ||
        (row.sender_id && automatedUserIds.has(String(row.sender_id))) ||
        (row.bot_id && automatedBotIds.has(String(row.bot_id)));
      if (isAutomated) {
        count++;
      } else {
        break;
      }
    }
    return count;
  }

  upsertChannelUsers(accountId, users = [], nowMs = Date.now()) {
    const cleanAcct = String(accountId || '').trim();
    if (!cleanAcct || !Array.isArray(users) || users.length === 0) return 0;
    const stmt = this.conn.prepare(
      `INSERT INTO channel_users (account_id, user_id, name, display_name, real_name, avatar_url, bot_id, is_bot, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, user_id) DO UPDATE SET
         name = excluded.name,
         display_name = excluded.display_name,
         real_name = excluded.real_name,
         avatar_url = CASE WHEN excluded.avatar_url != '' THEN excluded.avatar_url ELSE channel_users.avatar_url END,
         bot_id = CASE WHEN excluded.bot_id != '' THEN excluded.bot_id ELSE channel_users.bot_id END,
         is_bot = excluded.is_bot,
         updated_at = excluded.updated_at`
    );
    let upserted = 0;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      for (const u of users) {
        const uid = String(u?.userId || u?.id || '').trim();
        if (!uid) continue;
        stmt.run(
          cleanAcct,
          uid,
          String(u?.name || '').trim(),
          String(u?.displayName || u?.display_name || '').trim(),
          String(u?.realName || u?.real_name || '').trim(),
          String(u?.avatarUrl || u?.avatar_url || '').trim(),
          String(u?.botId || u?.bot_id || '').trim(),
          u?.isBot || u?.is_bot ? 1 : 0,
          Number(nowMs)
        );
        upserted++;
      }
      this.conn.exec('COMMIT');
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
    return upserted;
  }

  listChannelUsers(accountId, { includeBots = true } = {}) {
    const cleanAcct = String(accountId || '').trim();
    if (!cleanAcct) return [];
    const sql = includeBots
      ? 'SELECT * FROM channel_users WHERE account_id = ? ORDER BY display_name ASC, name ASC'
      : 'SELECT * FROM channel_users WHERE account_id = ? AND is_bot = 0 ORDER BY display_name ASC, name ASC';
    return this.conn
      .prepare(sql)
      .all(cleanAcct)
      .map((r) => ({
        user_id: r.user_id,
        id: r.user_id,
        name: r.name || '',
        display_name: r.display_name || '',
        real_name: r.real_name || '',
        avatar_url: r.avatar_url || '',
        bot_id: r.bot_id || '',
        is_bot: Boolean(r.is_bot),
        updated_at: Number(r.updated_at || 0),
      }));
  }

  getChannelUser(accountId, userId) {
    const cleanAcct = String(accountId || '').trim();
    const cleanUid = String(userId || '').trim();
    if (!cleanAcct || !cleanUid) return null;
    const r = this.conn
      .prepare('SELECT * FROM channel_users WHERE account_id = ? AND user_id = ?')
      .get(cleanAcct, cleanUid);
    if (!r) return null;
    return {
      user_id: r.user_id,
      id: r.user_id,
      name: r.name || '',
      display_name: r.display_name || '',
      real_name: r.real_name || '',
      avatar_url: r.avatar_url || '',
      bot_id: r.bot_id || '',
      is_bot: Boolean(r.is_bot),
      updated_at: Number(r.updated_at || 0),
    };
  }

  deleteChannelUsers(accountId) {
    const cleanAcct = String(accountId || '').trim();
    if (!cleanAcct) return 0;
    const res = this.conn.prepare('DELETE FROM channel_users WHERE account_id = ?').run(cleanAcct);
    return Number(res?.changes || 0);
  }

  // ---------- Task <-> Channel Thread Anchors ----------
  upsertTaskChannelThread(
    { repo, number, subscriptionId, provider, channelId, threadId },
    nowMs = Date.now()
  ) {
    const cleanRepo = String(repo || '').trim();
    const num = Number(number);
    const cleanSub = String(subscriptionId || '').trim();
    const cleanProvider = String(provider || '').trim();
    const cleanChannel = String(channelId || '').trim();
    const cleanThread = String(threadId || '').trim();
    if (
      !cleanRepo ||
      !Number.isFinite(num) ||
      num <= 0 ||
      !cleanSub ||
      !cleanProvider ||
      !cleanChannel ||
      !cleanThread
    ) {
      throw new Error(
        'upsertTaskChannelThread requires repo, positive number, subscriptionId, provider, channelId, and threadId'
      );
    }

    const ts = Number(nowMs) || Date.now();
    this.conn
      .prepare(
        `INSERT INTO task_channel_threads (
           repo, number, subscription_id, provider, channel_id, thread_id, progress_message_id, progress_state_hash, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, '', '', ?, ?)
         ON CONFLICT(repo, number, subscription_id) DO UPDATE SET
           provider = excluded.provider,
           channel_id = excluded.channel_id,
           thread_id = excluded.thread_id,
           progress_message_id = CASE
             WHEN task_channel_threads.channel_id = excluded.channel_id
               AND task_channel_threads.thread_id = excluded.thread_id
             THEN task_channel_threads.progress_message_id
             ELSE ''
           END,
           progress_state_hash = CASE
             WHEN task_channel_threads.channel_id = excluded.channel_id
               AND task_channel_threads.thread_id = excluded.thread_id
             THEN task_channel_threads.progress_state_hash
             ELSE ''
           END,
           updated_at = excluded.updated_at`
      )
      .run(cleanRepo, num, cleanSub, cleanProvider, cleanChannel, cleanThread, ts, ts);

    return this.getTaskChannelThread({
      repo: cleanRepo,
      number: num,
      subscriptionId: cleanSub,
    });
  }

  updateTaskChannelThreadProgress(
    { repo, number, subscriptionId, progressMessageId = '', progressStateHash = '' } = {},
    nowMs = Date.now()
  ) {
    const cleanRepo = String(repo || '').trim();
    const num = Number(number);
    const cleanSub = String(subscriptionId || '').trim();
    if (!cleanRepo || !Number.isFinite(num) || num <= 0 || !cleanSub) {
      return null;
    }
    const ts = Number(nowMs) || Date.now();
    this.conn
      .prepare(
        `UPDATE task_channel_threads
         SET progress_message_id = ?, progress_state_hash = ?, updated_at = ?
         WHERE repo = ? AND number = ? AND subscription_id = ?`
      )
      .run(
        String(progressMessageId || '').trim(),
        String(progressStateHash || '').trim(),
        ts,
        cleanRepo,
        num,
        cleanSub
      );
    return this.getTaskChannelThread({ repo: cleanRepo, number: num, subscriptionId: cleanSub });
  }

  clearTaskChannelThreadProgress({ repo, number, subscriptionId } = {}, nowMs = Date.now()) {
    return this.updateTaskChannelThreadProgress(
      { repo, number, subscriptionId, progressMessageId: '', progressStateHash: '' },
      nowMs
    );
  }

  getTaskChannelThread({ repo, number, subscriptionId = '', provider = '', channelId = '' } = {}) {
    const cleanRepo = String(repo || '').trim();
    const num = Number(number);
    if (!cleanRepo || !Number.isFinite(num) || num <= 0) return null;

    const where = ['repo = ?', 'number = ?'];
    const params = [cleanRepo, num];
    const cleanSub = String(subscriptionId || '').trim();
    const cleanProvider = String(provider || '').trim();
    const cleanChannel = String(channelId || '').trim();
    if (cleanSub) {
      where.push('subscription_id = ?');
      params.push(cleanSub);
    }
    if (cleanProvider) {
      where.push('provider = ?');
      params.push(cleanProvider);
    }
    if (cleanChannel) {
      where.push('channel_id = ?');
      params.push(cleanChannel);
    }

    const row = this.conn
      .prepare(
        `SELECT * FROM task_channel_threads WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 1`
      )
      .get(...params);
    return row || null;
  }

  getTaskByChannelThread({ subscriptionId, provider = '', channelId, threadId } = {}) {
    const cleanSub = String(subscriptionId || '').trim();
    const cleanProvider = String(provider || '').trim();
    const cleanChannel = String(channelId || '').trim();
    const cleanThread = String(threadId || '').trim();
    if (!cleanSub || !cleanChannel || !cleanThread) return null;

    const where = ['subscription_id = ?', 'channel_id = ?', 'thread_id = ?'];
    const params = [cleanSub, cleanChannel, cleanThread];
    if (cleanProvider) {
      where.push('provider = ?');
      params.push(cleanProvider);
    }

    const row = this.conn
      .prepare(
        `SELECT * FROM task_channel_threads WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 1`
      )
      .get(...params);
    return row || null;
  }

  listTaskChannelThreads({ subscriptionId = '', repo = '', limit = 100 } = {}) {
    const where = [];
    const params = [];
    const cleanSub = String(subscriptionId || '').trim();
    const cleanRepo = String(repo || '').trim();
    if (cleanSub) {
      where.push('subscription_id = ?');
      params.push(cleanSub);
    }
    if (cleanRepo) {
      where.push('repo = ?');
      params.push(cleanRepo);
    }
    const maxLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    params.push(maxLimit);
    return this.conn
      .prepare(
        `SELECT * FROM task_channel_threads ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY updated_at DESC LIMIT ?`
      )
      .all(...params);
  }

  hasControlBotParticipatedInThread(
    subscriptionId,
    provider,
    channelId,
    threadId,
    { accountId = '', botId = '' } = {}
  ) {
    const cleanSub = String(subscriptionId || '').trim();
    const cleanProv = String(provider || '').trim();
    const cleanChannel = String(channelId || '').trim();
    const cleanThread = String(threadId || '').trim();
    if (!cleanSub || !cleanChannel || !cleanThread) return false;

    const anchor = this.getTaskByChannelThread({
      subscriptionId: cleanSub,
      provider: cleanProv,
      channelId: cleanChannel,
      threadId: cleanThread,
    });
    if (anchor) return true;

    const cleanAcctId = String(accountId || '').trim();
    const cleanBotId = String(botId || '').trim();
    const where = ['subscription_id = ?', 'channel_id = ?', '(thread_id = ? OR message_id = ?)'];
    const params = [cleanSub, cleanChannel, cleanThread, cleanThread];
    if (cleanProv) {
      where.push('provider = ?');
      params.push(cleanProv);
    }

    const rows = this.conn
      .prepare(
        `SELECT direction, sender_id, bot_id, raw_json
         FROM channel_messages
         WHERE ${where.join(' AND ')}`
      )
      .all(...params);

    for (const row of rows) {
      if (row.direction === 'outbound') return true;
      if (cleanAcctId && String(row.sender_id || '').trim() === cleanAcctId) return true;
      if (cleanBotId && String(row.bot_id || '').trim() === cleanBotId) return true;
      const raw = parseJsonSafe(row.raw_json, {}) || {};
      if (raw.source === 'agent_sent' || raw.source === 'escalation_push') {
        return true;
      }
    }
    return false;
  }

  // ---------- Channel Escalation Log ----------
  claimEscalationPush({
    dedupKey,
    subscriptionId,
    repo,
    number,
    stage,
    eventMarker = '',
    channelId = '',
    threadId = '',
    retryCooldownMs = 60_000,
    staleClaimMs = 120_000,
    nowMs = Date.now(),
  }) {
    const cleanKey = String(dedupKey || '').trim();
    const cleanSub = String(subscriptionId || '').trim();
    const cleanRepo = String(repo || '').trim();
    const num = Number(number);
    const cleanStage = String(stage || '').trim();
    if (!cleanKey || !cleanSub || !cleanRepo || !Number.isFinite(num) || num <= 0 || !cleanStage) {
      throw new Error('claimEscalationPush requires dedupKey, subscriptionId, repo, positive number, and stage');
    }

    const ts = Number(nowMs) || Date.now();
    const cooldownMs = Math.max(0, Number(retryCooldownMs ?? 60_000));
    const staleMs = Math.max(0, Number(staleClaimMs ?? 120_000));

    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.conn
        .prepare('SELECT status, updated_at FROM channel_escalation_log WHERE dedup_key = ?')
        .get(cleanKey);

      if (existing) {
        if (existing.status === 'sent') {
          this.conn.exec('COMMIT');
          return false;
        }
        const ageMs = ts - Number(existing.updated_at || 0);
        if (existing.status === 'claimed' && ageMs < staleMs) {
          this.conn.exec('COMMIT');
          return false;
        }
        if (existing.status === 'failed' && ageMs < cooldownMs) {
          this.conn.exec('COMMIT');
          return false;
        }
      }

      this.conn
        .prepare(
          `INSERT INTO channel_escalation_log (
             dedup_key, subscription_id, repo, number, stage, event_marker,
             channel_id, thread_id, message_id, status, detail, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 'claimed', '', ?, ?)
           ON CONFLICT(dedup_key) DO UPDATE SET
             subscription_id = excluded.subscription_id,
             repo = excluded.repo,
             number = excluded.number,
             stage = excluded.stage,
             event_marker = excluded.event_marker,
             channel_id = CASE WHEN excluded.channel_id <> '' THEN excluded.channel_id ELSE channel_escalation_log.channel_id END,
             thread_id = CASE WHEN excluded.thread_id <> '' THEN excluded.thread_id ELSE channel_escalation_log.thread_id END,
             status = 'claimed',
             detail = '',
             updated_at = excluded.updated_at`
        )
        .run(
          cleanKey,
          cleanSub,
          cleanRepo,
          num,
          cleanStage,
          String(eventMarker || ''),
          String(channelId || ''),
          String(threadId || ''),
          ts,
          ts
        );

      this.conn.exec('COMMIT');
      return true;
    } catch (err) {
      try {
        this.conn.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  updateEscalationPushStatus(
    dedupKey,
    status,
    { channelId, threadId, messageId, detail } = {},
    nowMs = Date.now()
  ) {
    const cleanKey = String(dedupKey || '').trim();
    if (!cleanKey) return 0;
    const sets = ['status = ?', 'updated_at = ?'];
    const params = [String(status || '').trim(), Number(nowMs) || Date.now()];
    if (channelId !== undefined) {
      sets.push('channel_id = ?');
      params.push(String(channelId));
    }
    if (threadId !== undefined) {
      sets.push('thread_id = ?');
      params.push(String(threadId));
    }
    if (messageId !== undefined) {
      sets.push('message_id = ?');
      params.push(String(messageId));
    }
    if (detail !== undefined) {
      sets.push('detail = ?');
      params.push(String(detail));
    }
    params.push(cleanKey);
    const res = this.conn
      .prepare(`UPDATE channel_escalation_log SET ${sets.join(', ')} WHERE dedup_key = ?`)
      .run(...params);
    return Number(res?.changes || 0);
  }

  getEscalationPushByKey(dedupKey) {
    const cleanKey = String(dedupKey || '').trim();
    if (!cleanKey) return null;
    return (
      this.conn.prepare('SELECT * FROM channel_escalation_log WHERE dedup_key = ?').get(cleanKey) || null
    );
  }

  listEscalationPushes({ subscriptionId = '', repo = '', number = null, limit = 50 } = {}) {
    const where = [];
    const params = [];
    const cleanSub = String(subscriptionId || '').trim();
    const cleanRepo = String(repo || '').trim();
    if (cleanSub) {
      where.push('subscription_id = ?');
      params.push(cleanSub);
    }
    if (cleanRepo) {
      where.push('repo = ?');
      params.push(cleanRepo);
    }
    if (number !== null && number !== undefined) {
      where.push('number = ?');
      params.push(Number(number));
    }
    const maxLimit = Math.max(1, Math.min(500, Number(limit) || 50));
    params.push(maxLimit);
    return this.conn
      .prepare(
        `SELECT * FROM channel_escalation_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY updated_at DESC LIMIT ?`
      )
      .all(...params);
  }

  // ---------- Lease Watchdog Log ----------
  hasLeaseWatchdogHandled(dedupKey) {
    const cleanKey = String(dedupKey || '').trim();
    if (!cleanKey) return false;
    const row = this.conn
      .prepare('SELECT 1 AS found FROM lease_watchdog_log WHERE dedup_key = ?')
      .get(cleanKey);
    return Boolean(row?.found);
  }

  countActiveLeaseWatchdogRetries({ repo, number, subscriptionId, slot = 'default' } = {}) {
    const cleanRepo = String(repo || '').trim();
    const num = Number(number);
    const cleanSub = String(subscriptionId || '').trim();
    const cleanSlot = String(slot || 'default').trim() || 'default';
    if (!cleanRepo || !Number.isFinite(num) || num <= 0 || !cleanSub) return 0;
    const row = this.conn
      .prepare(
        `SELECT COUNT(*) AS cnt FROM lease_watchdog_log
         WHERE repo = ? AND number = ? AND subscription_id = ? AND slot = ?
           AND action = 'retry' AND superseded = 0`
      )
      .get(cleanRepo, num, cleanSub, cleanSlot);
    return Number(row?.cnt || 0);
  }

  hasActiveLeaseWatchdogEscalation({ repo, number, subscriptionId, slot = 'default' } = {}) {
    const cleanRepo = String(repo || '').trim();
    const num = Number(number);
    const cleanSub = String(subscriptionId || '').trim();
    const cleanSlot = String(slot || 'default').trim() || 'default';
    if (!cleanRepo || !Number.isFinite(num) || num <= 0 || !cleanSub) return false;
    const row = this.conn
      .prepare(
        `SELECT 1 AS found FROM lease_watchdog_log
         WHERE repo = ? AND number = ? AND subscription_id = ? AND slot = ?
           AND action = 'escalated' AND superseded = 0
         LIMIT 1`
      )
      .get(cleanRepo, num, cleanSub, cleanSlot);
    return Boolean(row?.found);
  }

  recordLeaseWatchdog(
    {
      dedupKey,
      repo,
      number,
      subscriptionId,
      unit = '',
      slot = 'default',
      nonce = '',
      reason = 'lease_expired',
      action = 'retry',
      retryAttempt = 0,
      conversationId = '',
      detail = '',
    } = {},
    nowMs = Date.now()
  ) {
    const cleanKey = String(dedupKey || '').trim();
    const cleanRepo = String(repo || '').trim();
    const num = Number(number);
    const cleanSub = String(subscriptionId || '').trim();
    if (!cleanKey || !cleanRepo || !Number.isFinite(num) || num <= 0 || !cleanSub) {
      return false;
    }
    const ts = Number(nowMs) || Date.now();
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.conn
        .prepare('SELECT dedup_key FROM lease_watchdog_log WHERE dedup_key = ?')
        .get(cleanKey);
      if (existing) {
        this.conn.exec('COMMIT');
        return false;
      }
      this.conn
        .prepare(
          `INSERT INTO lease_watchdog_log (
             dedup_key, repo, number, subscription_id, unit, slot, nonce,
             reason, action, retry_attempt, conversation_id, detail, superseded, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
        )
        .run(
          cleanKey,
          cleanRepo,
          num,
          cleanSub,
          String(unit || '').trim(),
          String(slot || 'default').trim() || 'default',
          String(nonce || '').trim(),
          String(reason || 'lease_expired').trim(),
          String(action || 'retry').trim(),
          Number(retryAttempt || 0),
          String(conversationId || '').trim(),
          String(detail || '').trim(),
          ts,
          ts
        );
      this.conn.exec('COMMIT');
      return true;
    } catch (err) {
      try {
        this.conn.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  supersedeLeaseWatchdog({ repo, number, subscriptionId = '', slot = '' } = {}, nowMs = Date.now()) {
    const cleanRepo = String(repo || '').trim();
    const num = Number(number);
    if (!cleanRepo || !Number.isFinite(num) || num <= 0) return 0;
    const where = ['repo = ?', 'number = ?', 'superseded = 0'];
    const params = [Number(nowMs) || Date.now(), cleanRepo, num];
    if (subscriptionId) {
      where.push('subscription_id = ?');
      params.push(String(subscriptionId).trim());
    }
    if (slot) {
      where.push('slot = ?');
      params.push(String(slot).trim());
    }
    const res = this.conn
      .prepare(`UPDATE lease_watchdog_log SET superseded = 1, updated_at = ? WHERE ${where.join(' AND ')}`)
      .run(...params);
    return Number(res?.changes || 0);
  }

  listLeaseWatchdogLogs({ repo = '', number = null, subscriptionId = '', limit = 50 } = {}) {
    const where = [];
    const params = [];
    if (repo) {
      where.push('repo = ?');
      params.push(String(repo).trim());
    }
    if (number !== null && number !== undefined) {
      where.push('number = ?');
      params.push(Number(number));
    }
    if (subscriptionId) {
      where.push('subscription_id = ?');
      params.push(String(subscriptionId).trim());
    }
    const maxLimit = Math.max(1, Math.min(500, Number(limit) || 50));
    params.push(maxLimit);
    return this.conn
      .prepare(
        `SELECT * FROM lease_watchdog_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY updated_at DESC, created_at DESC LIMIT ?`
      )
      .all(...params);
  }

  getGithubProjectMirror(repo, number) {
    const cleanRepo = String(repo || '').trim();
    const num = Number(number);
    if (!cleanRepo || !Number.isFinite(num) || num <= 0) return null;
    return (
      this.conn
        .prepare('SELECT * FROM github_project_mirrors WHERE repo = ? AND number = ?')
        .get(cleanRepo, num) || null
    );
  }

  listGithubProjectMirrors(repo, { projectId = '', limit = 500 } = {}) {
    const cleanRepo = String(repo || '').trim();
    if (!cleanRepo) return [];
    const where = ['repo = ?'];
    const params = [cleanRepo];
    if (projectId) {
      where.push('project_id = ?');
      params.push(String(projectId).trim());
    }
    params.push(Math.max(1, Math.min(1000, Number(limit) || 500)));
    return this.conn
      .prepare(
        `SELECT * FROM github_project_mirrors
         WHERE ${where.join(' AND ')}
         ORDER BY number ASC LIMIT ?`
      )
      .all(...params);
  }

  upsertGithubProjectMirror(entry = {}, nowMs = Date.now()) {
    const cleanRepo = String(entry.repo || '').trim();
    const num = Number(entry.number);
    if (!cleanRepo || !Number.isFinite(num) || num <= 0) return null;
    const ts = Number(nowMs) || Date.now();
    this.conn
      .prepare(
        `INSERT INTO github_project_mirrors (
           repo, number, project_id, project_item_id, mirror_hash,
           stage, priority, state, status_value, priority_value,
           last_synced_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo, number) DO UPDATE SET
           project_id = excluded.project_id,
           project_item_id = CASE
             WHEN excluded.project_item_id <> '' THEN excluded.project_item_id
             WHEN github_project_mirrors.project_id = excluded.project_id THEN github_project_mirrors.project_item_id
             ELSE ''
           END,
           mirror_hash = excluded.mirror_hash,
           stage = excluded.stage,
           priority = excluded.priority,
           state = excluded.state,
           status_value = excluded.status_value,
           priority_value = excluded.priority_value,
           last_synced_at = excluded.last_synced_at,
           updated_at = excluded.updated_at`
      )
      .run(
        cleanRepo,
        num,
        String(entry.project_id || entry.projectId || '').trim(),
        String(entry.project_item_id || entry.projectItemId || '').trim(),
        String(entry.mirror_hash || entry.mirrorHash || '').trim(),
        String(entry.stage || '').trim(),
        String(entry.priority || '').trim(),
        String(entry.state || 'open').trim().toLowerCase(),
        String(entry.status_value || entry.statusValue || '').trim(),
        String(entry.priority_value || entry.priorityValue || '').trim(),
        Number(entry.last_synced_at ?? entry.lastSyncedAt ?? ts),
        ts
      );
    return this.getGithubProjectMirror(cleanRepo, num);
  }
}

let sharedDb = null;

export function getSharedDb() {
  if (!sharedDb) {
    sharedDb = new DispatchDb();
  }
  return sharedDb;
}

export function closeSharedDb() {
  if (sharedDb) {
    sharedDb.close();
    sharedDb = null;
  }
}
