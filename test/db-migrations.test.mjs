import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  DispatchDb,
  LATEST_SCHEMA_VERSION,
  SCHEMA_MIGRATIONS,
  ensureColumn,
  runSchemaMigrations,
} from '../src/shared/db.mjs';
import { isSqliteBusyError } from '../src/shared/db/migrations.mjs';
import { initBaselineSchema } from '../src/shared/db/schema.mjs';

function makeTempDbPath(prefix = 'gtd-db-mig-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    dbPath: path.join(dir, 'dispatch.db'),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function getColumnNames(conn, table) {
  return conn.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function getIndexNames(conn, table) {
  return conn.prepare(`PRAGMA index_list(${table})`).all().map((i) => i.name);
}

test('fresh DispatchDb initializes user_version to LATEST_SCHEMA_VERSION with all expected columns and indexes', () => {
  const { dbPath, cleanup } = makeTempDbPath();
  const db = new DispatchDb(dbPath);
  try {
    assert.equal(LATEST_SCHEMA_VERSION, SCHEMA_MIGRATIONS.length);
    assert.equal(db.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    assert.equal(db.conn.prepare('PRAGMA user_version').get().user_version, LATEST_SCHEMA_VERSION);

    assert.ok(getColumnNames(db.conn, 'dispatch_log').includes('delivery_id'));
    assert.ok(getColumnNames(db.conn, 'worker_occupancy').includes('delivery_id'));
    assert.ok(getIndexNames(db.conn, 'dispatch_log').includes('idx_dispatch_receipts'));
    assert.ok(getColumnNames(db.conn, 'channel_messages').includes('attachments_json'));
    assert.ok(getColumnNames(db.conn, 'channel_cursors').includes('seeded_cursor'));
    assert.ok(getColumnNames(db.conn, 'channel_cursors').includes('thread_watermarks_json'));
    assert.ok(getColumnNames(db.conn, 'channel_users').includes('avatar_url'));
    assert.ok(getColumnNames(db.conn, 'channel_users').includes('bot_id'));
    assert.ok(getColumnNames(db.conn, 'task_channel_threads').includes('progress_message_id'));
    assert.ok(getColumnNames(db.conn, 'task_channel_threads').includes('progress_state_hash'));
    assert.ok(getColumnNames(db.conn, 'task_channel_threads').includes('decision_baseline_at'));
    assert.ok(getColumnNames(db.conn, 'issue_dependencies').includes('blocked_by_number'));
    assert.ok(getIndexNames(db.conn, 'issue_dependencies').includes('idx_issue_dependencies_lookup'));
    assert.ok(getIndexNames(db.conn, 'issue_dependencies').includes('idx_issue_dependencies_blocker'));
  } finally {
    db.close();
    cleanup();
  }
});

test('legacy user_version=0 DB missing incremental columns upgrades automatically and preserves all existing data', () => {
  const { dbPath, cleanup } = makeTempDbPath();
  const legacy = new DatabaseSync(dbPath);
  try {
    legacy.exec(`
      CREATE TABLE worker_occupancy (
        member_id TEXT NOT NULL,
        subscription_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        slot TEXT NOT NULL,
        conversation_id TEXT DEFAULT '',
        unit TEXT DEFAULT '',
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT DEFAULT 'busy',
        PRIMARY KEY (member_id, repo, number, slot)
      );
      INSERT INTO worker_occupancy (member_id, subscription_id, repo, number, slot, conversation_id, unit, acquired_at, expires_at, status)
      VALUES ('worker-a', 'sub:1', 'acme/app', 10, 'default', 'conv-10', 'Worker-A', 1000, 999999, 'busy');

      CREATE TABLE dispatch_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT UNIQUE NOT NULL,
        subscription_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        unit TEXT DEFAULT '',
        slot TEXT DEFAULT 'default',
        route_mode TEXT DEFAULT '',
        target_conversation_id TEXT DEFAULT '',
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
      INSERT INTO dispatch_log (event_key, subscription_id, repo, number, unit, status, detail, created_at, updated_at)
      VALUES ('ev:10', 'sub:1', 'acme/app', 10, 'Worker-A', 'sent', 'preserved-detail', 1000, 1000);

      CREATE TABLE channel_cursors (
        subscription_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        cursor TEXT DEFAULT '',
        last_poll_at INTEGER DEFAULT 0,
        last_error TEXT DEFAULT '',
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (subscription_id, provider, channel_id)
      );
      INSERT INTO channel_cursors (subscription_id, provider, channel_id, cursor, last_poll_at, updated_at)
      VALUES ('sub:1', 'slack', 'C_1', '1700.001', 1000, 1000);

      CREATE TABLE channel_messages (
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
        created_at_ms INTEGER DEFAULT 0,
        PRIMARY KEY (subscription_id, provider, channel_id, message_id)
      );
      INSERT INTO channel_messages (subscription_id, provider, channel_id, message_id, sender_id, sender_name, text, created_at_ms)
      VALUES ('sub:1', 'slack', 'C_1', '1700.002', 'U1', 'Alice', 'hello legacy', 1000);

      CREATE TABLE channel_users (
        account_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        name TEXT DEFAULT '',
        display_name TEXT DEFAULT '',
        real_name TEXT DEFAULT '',
        is_bot INTEGER DEFAULT 0,
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (account_id, user_id)
      );
      INSERT INTO channel_users (account_id, user_id, name, display_name, real_name, is_bot, updated_at)
      VALUES ('acct:1', 'U1', 'alice', 'Alice', 'Alice Chen', 0, 1000);

      CREATE TABLE task_channel_threads (
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        subscription_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (repo, number, subscription_id)
      );
      INSERT INTO task_channel_threads (repo, number, subscription_id, provider, channel_id, thread_id, created_at, updated_at)
      VALUES ('acme/app', 10, 'sub:1', 'slack', 'C_1', '1700.002', 1000, 1000);
    `);
    assert.equal(legacy.prepare('PRAGMA user_version').get().user_version, 0);
  } finally {
    legacy.close();
  }

  const db = new DispatchDb(dbPath, {
    scopeMapping: {
      repos: { 'acme/app': 'github.com|default|acme/app' },
      subscriptions: { 'sub:1': 'github.com|default|acme/app' },
    },
  });
  try {
    assert.equal(db.getSchemaVersion(), LATEST_SCHEMA_VERSION);

    assert.ok(getIndexNames(db.conn, 'dispatch_log').includes('idx_dispatch_receipts'));
    const dispatchRow = db.getDispatchByEventKey('ev:10');
    assert.equal(dispatchRow.detail, 'preserved-detail');
    assert.equal(dispatchRow.delivery_id, '');

    const occRows = db.listActiveOccupancy({ scopeKey: 'github.com|default|acme/app', nowMs: 2000 });
    assert.equal(occRows.length, 1);
    assert.equal(occRows[0].delivery_id, '');

    const cursorRow = db.getChannelCursor('sub:1', 'slack', 'C_1');
    assert.equal(cursorRow.cursor, '1700.001');
    assert.equal(cursorRow.seeded_cursor, '');
    assert.deepEqual(cursorRow.thread_watermarks, {});

    const msgs = db.listChannelMessages({ subscriptionId: 'sub:1' });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].text, 'hello legacy');
    assert.deepEqual(msgs[0].attachments, []);

    const user = db.getChannelUser('acct:1', 'U1');
    assert.equal(user.display_name, 'Alice');
    assert.equal(user.avatar_url, '');
    assert.equal(user.bot_id, '');

    const thread = db.getTaskChannelThread({ scopeKey: 'github.com|default|acme/app', number: 10, subscriptionId: 'sub:1' });
    assert.equal(thread.thread_id, '1700.002');
    assert.equal(thread.progress_message_id, '');
    assert.equal(thread.progress_state_hash, '');
  } finally {
    db.close();
    cleanup();
  }
});

test('reopening an up-to-date DB is idempotent and does not re-execute migrations', () => {
  const { dbPath, cleanup } = makeTempDbPath();
  try {
    const first = new DispatchDb(dbPath);
    first.setKv('mig_check', { ok: true }, 1234);
    assert.equal(first.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    first.close();

    const second = new DispatchDb(dbPath);
    assert.equal(second.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    assert.deepEqual(second.getKv('mig_check'), { ok: true });

    let upCalls = 0;
    const tracked = [
      ...SCHEMA_MIGRATIONS.slice(0, -1),
      {
        ...SCHEMA_MIGRATIONS[SCHEMA_MIGRATIONS.length - 1],
        up(conn) {
          upCalls += 1;
          SCHEMA_MIGRATIONS[SCHEMA_MIGRATIONS.length - 1].up(conn);
        },
      },
    ];
    const result = runSchemaMigrations(second.conn, tracked);
    assert.equal(upCalls, 0);
    assert.equal(result.fromVersion, LATEST_SCHEMA_VERSION);
    assert.equal(result.toVersion, LATEST_SCHEMA_VERSION);
    assert.deepEqual(result.applied, []);
    second.close();
  } finally {
    cleanup();
  }
});

test('failed migration rolls back transaction completely and does not advance user_version', () => {
  const { dbPath, cleanup } = makeTempDbPath();
  const db = new DispatchDb(dbPath);
  try {
    const baseVersion = db.getSchemaVersion();
    assert.equal(baseVersion, LATEST_SCHEMA_VERSION);

    const failingMigrations = [
      ...SCHEMA_MIGRATIONS,
      {
        version: LATEST_SCHEMA_VERSION + 1,
        name: 'failing_step',
        up(conn) {
          conn.exec('CREATE TABLE should_roll_back (id INTEGER PRIMARY KEY)');
          conn.exec("INSERT INTO kv_store (key, value_json, updated_at) VALUES ('partial_write', '1', 100)");
          throw new Error('simulated migration failure');
        },
      },
    ];

    assert.throws(
      () => runSchemaMigrations(db.conn, failingMigrations),
      /simulated migration failure/
    );

    assert.equal(db.getSchemaVersion(), baseVersion);
    const rolledBackTable = db.conn
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'should_roll_back'")
      .get();
    assert.equal(rolledBackTable, undefined);
    assert.equal(db.getKv('partial_write'), null);
  } finally {
    db.close();
    cleanup();
  }
});

test('runSchemaMigrations handles duplicate column and transient SQLITE_BUSY concurrency safely', () => {
  const conn = new DatabaseSync(':memory:');
  try {
    conn.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, already_there TEXT DEFAULT "")');
    let busyCount = 0;
    const migrations = [
      {
        version: 1,
        name: 'busy_then_ok',
        up(c) {
          if (busyCount === 0) {
            busyCount += 1;
            const err = new Error('database is locked');
            err.errcode = 5;
            throw err;
          }
          try {
            c.exec('ALTER TABLE sample ADD COLUMN already_there TEXT DEFAULT ""');
          } catch (e) {
            if (!/duplicate column name/i.test(e.message)) throw e;
          }
          c.exec('ALTER TABLE sample ADD COLUMN added_col TEXT DEFAULT "ok"');
        },
      },
    ];

    const res = runSchemaMigrations(conn, migrations, { maxBusyRetries: 2, retryDelayMs: 1 });
    assert.equal(res.fromVersion, 0);
    assert.equal(res.toVersion, 1);
    assert.equal(res.applied.length, 1);
    assert.equal(res.applied[0].status, 'applied');
    assert.equal(conn.prepare('PRAGMA user_version').get().user_version, 1);
    assert.ok(getColumnNames(conn, 'sample').includes('added_col'));
  } finally {
    conn.close();
  }
});

test('runSchemaMigrations skips cleanly when a concurrent connection bumps user_version before lock acquisition', () => {
  const { dbPath, cleanup } = makeTempDbPath();
  const conn1 = new DatabaseSync(dbPath);
  const conn2 = new DatabaseSync(dbPath);
  try {
    conn1.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY);');
    let simulatedRace = false;
    let conn2UpRan = false;
    const racingConn2 = {
      prepare: (sql) => conn2.prepare(sql),
      exec(sql) {
        if (!simulatedRace && sql === 'BEGIN IMMEDIATE') {
          simulatedRace = true;
          conn1.exec('BEGIN IMMEDIATE; ALTER TABLE t ADD COLUMN col1 TEXT DEFAULT ""; PRAGMA user_version = 1; COMMIT;');
          const err = new Error('database is locked');
          err.errcode = 5;
          throw err;
        }
        return conn2.exec(sql);
      },
    };

    const res = runSchemaMigrations(
      racingConn2,
      [
        {
          version: 1,
          name: 'concurrent_step',
          up() {
            conn2UpRan = true;
          },
        },
      ],
      { maxBusyRetries: 2, retryDelayMs: 1 }
    );

    assert.equal(conn2UpRan, false);
    assert.equal(res.toVersion, 1);
    assert.equal(res.applied[0].status, 'skipped_concurrent');
    assert.ok(getColumnNames(conn2, 't').includes('col1'));
  } finally {
    conn1.close();
    conn2.close();
    cleanup();
  }
});

test('isSqliteBusyError matches extended SQLITE_BUSY_* errcodes (errcode & 0xff === 5) and rejects non-busy errcodes', () => {
  assert.equal(isSqliteBusyError({ errcode: 5, message: 'database is locked' }), true);
  assert.equal(isSqliteBusyError({ errcode: 261, message: 'SQLITE_BUSY_RECOVERY' }), true);
  assert.equal(isSqliteBusyError({ errcode: 517, message: 'SQLITE_BUSY_SNAPSHOT' }), true);
  assert.equal(isSqliteBusyError({ errcode: 773, message: 'SQLITE_BUSY_TIMEOUT' }), true);
  assert.equal(isSqliteBusyError({ errcode: 1, message: 'database is locked' }), false);
  assert.equal(isSqliteBusyError({ errcode: 19, message: 'SQLITE_BUSY' }), false);
  assert.equal(isSqliteBusyError(new Error('SQLITE_BUSY: retry')), true);
  assert.equal(isSqliteBusyError(new Error('database is locked')), true);
  assert.equal(isSqliteBusyError(new Error('syntax error')), false);
  assert.equal(isSqliteBusyError(null), false);

  const conn = new DatabaseSync(':memory:');
  try {
    conn.exec('CREATE TABLE ext_busy (id INTEGER PRIMARY KEY)');
    let attempts = 0;
    const res = runSchemaMigrations(
      conn,
      [
        {
          version: 1,
          name: 'extended_busy_snapshot',
          up(c) {
            attempts += 1;
            if (attempts === 1) {
              const err = new Error('snapshot conflict');
              err.errcode = 517; // SQLITE_BUSY_SNAPSHOT (5 | (2 << 8))
              throw err;
            }
            c.exec('ALTER TABLE ext_busy ADD COLUMN note TEXT DEFAULT ""');
          },
        },
      ],
      { maxBusyRetries: 2, retryDelayMs: 1 }
    );
    assert.equal(attempts, 2);
    assert.equal(res.toVersion, 1);
    assert.ok(getColumnNames(conn, 'ext_busy').includes('note'));
  } finally {
    conn.close();
  }
});

test('ensureColumn handles concurrent duplicate column name race directly and rethrows unrelated errors', () => {
  const { dbPath, cleanup } = makeTempDbPath('gtd-ensure-col-');
  const conn1 = new DatabaseSync(dbPath);
  const conn2 = new DatabaseSync(dbPath);
  try {
    conn1.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY);');
    let alterIntercepted = false;
    const racingConn2 = {
      prepare: (sql) => conn2.prepare(sql),
      exec(sql) {
        if (/ALTER TABLE items ADD COLUMN raced_col/i.test(sql)) {
          alterIntercepted = true;
          conn1.exec('ALTER TABLE items ADD COLUMN raced_col TEXT DEFAULT ""');
        }
        return conn2.exec(sql);
      },
    };

    ensureColumn(racingConn2, 'items', 'raced_col', 'TEXT DEFAULT ""');
    assert.equal(alterIntercepted, true);
    assert.ok(getColumnNames(conn2, 'items').includes('raced_col'));

    // Idempotent second call skips ALTER TABLE
    let secondAlterCalled = false;
    ensureColumn(
      {
        prepare: (sql) => conn2.prepare(sql),
        exec: () => {
          secondAlterCalled = true;
        },
      },
      'items',
      'raced_col',
      'TEXT DEFAULT ""'
    );
    assert.equal(secondAlterCalled, false);

    // Non-duplicate errors still propagate
    assert.throws(
      () => ensureColumn(conn2, 'nonexistent_table', 'col_x', 'TEXT'),
      /no such table/i
    );
  } finally {
    conn1.close();
    conn2.close();
    cleanup();
  }
});

test('v5 database upgrades atomically to v6, creates issue_dependencies table, and supports authoritative dependency replacement', () => {
  const { dbPath, cleanup } = makeTempDbPath('gtd-v5-to-v6-');
  const legacy = new DatabaseSync(dbPath);
  try {
    const v5Migrations = SCHEMA_MIGRATIONS.filter((m) => m.version <= 5);
    initBaselineSchema(legacy);
    legacy.exec('DROP TABLE IF EXISTS issue_dependencies;');
    const res = runSchemaMigrations(legacy, v5Migrations);
    assert.equal(res.toVersion, 5);
    const hasDepsBefore = legacy
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'issue_dependencies'")
      .get();
    assert.equal(hasDepsBefore, undefined);
  } finally {
    legacy.close();
  }

  const db = new DispatchDb(dbPath);
  try {
    assert.equal(db.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    assert.ok(LATEST_SCHEMA_VERSION >= 6);
    assert.ok(getColumnNames(db.conn, 'issue_dependencies').includes('blocked_by_number'));
    assert.ok(getIndexNames(db.conn, 'issue_dependencies').includes('idx_issue_dependencies_lookup'));
    assert.ok(getIndexNames(db.conn, 'issue_dependencies').includes('idx_issue_dependencies_blocker'));

    const dagScope = 'github.com|default|acme/dag';
    db.replaceIssueDependencies(
      dagScope,
      86,
      [
        { blocked_by_scope_key: dagScope, blocked_by_repo: 'acme/dag', blocked_by_number: 77, blocked_by_state: 'open', blocked_by_title: 'Prep' },
        { blocked_by_scope_key: dagScope, blocked_by_repo: 'acme/dag', blocked_by_number: 78, blocked_by_state: 'closed', blocked_by_title: 'Done' },
      ],
      1000
    );
    assert.equal(db.listIssueDependencies({ scopeKey: dagScope, issueNumber: 86 }).length, 2);

    db.replaceIssueDependencies(
      dagScope,
      86,
      [{ blocked_by_scope_key: dagScope, blocked_by_repo: 'acme/dag', blocked_by_number: 77, blocked_by_state: 'closed', blocked_by_title: 'Prep' }],
      2000
    );
    const afterReplace = db.listIssueDependencies({ scopeKey: dagScope, issueNumber: 86 });
    assert.equal(afterReplace.length, 1);
    assert.equal(afterReplace[0].blocked_by_number, 77);
    assert.equal(afterReplace[0].blocked_by_state, 'closed');
  } finally {
    db.close();
    cleanup();
  }
});
