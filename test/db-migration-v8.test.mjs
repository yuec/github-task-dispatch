import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DispatchDb } from '../src/shared/db.mjs';
import { LATEST_SCHEMA_VERSION } from '../src/shared/db/migrations.mjs';
import { initBaselineSchema } from '../src/shared/db/schema.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { REPO_KV_KEYS, getStagedConfigPath } from '../src/shared/db/migration-v8-context.mjs';

function makeTmpDir(prefix = 'gtd-mig-v8-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildV7Database(dbPath) {
  const conn = new DatabaseSync(dbPath);
  initBaselineSchema(conn);
  conn.exec('PRAGMA user_version = 7');
  return conn;
}

function seedLegacyConfig(cfgPath, overrides = {}) {
  const cfg = {
    version: 3,
    dispatchEnabled: true,
    githubAccounts: [
      { id: 'ghacct:work', label: 'Work', source: 'token', host: 'github.com', login: 'alice-work' },
    ],
    repos: [
      {
        id: 'repo:acme/alpha',
        repo: 'acme/alpha',
        alias: 'alpha',
        localPath: '/tmp/alpha',
        enabled: true,
        githubAccountId: 'ghacct:work',
      },
      {
        id: 'repo:acme/upstream',
        repo: 'acme/upstream',
        alias: 'upstream',
        localPath: '/tmp/upstream',
        enabled: true,
      },
    ],
    subscriptions: [
      {
        id: 'sub:alpha:worker',
        repo: 'acme/alpha',
        name: 'Worker',
        unit: 'Worker-A',
        role: 'worker',
        enabled: true,
      },
      {
        id: 'sub:alpha:control',
        repo: 'acme/alpha',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
      },
      {
        id: 'sub:upstream:control',
        repo: 'acme/upstream',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
      },
    ],
    ...overrides,
  };
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return cfg;
}

test('Schema v8: fresh empty DB initializes directly at user_version=8 with all 18 tables and v8 indexes', () => {
  const dir = makeTmpDir();
  try {
    const dbPath = path.join(dir, 'fresh.db');
    const db = new DispatchDb(dbPath);
    db.close();

    const raw = new DatabaseSync(dbPath);
    try {
      const uv = raw.prepare('PRAGMA user_version').get().user_version;
      assert.equal(LATEST_SCHEMA_VERSION, 8);
      assert.equal(uv, 8);

      const tables = raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all()
        .map((r) => r.name);
      for (const expectedTable of [
        'repos_sync_state',
        'repo_items',
        'repo_events',
        'subscription_items',
        'label_epochs',
        'worker_occupancy',
        'dispatch_log',
        'kv_store',
        'channel_cursors',
        'channel_messages',
        'channel_inbox',
        'distributed_locks',
        'channel_users',
        'task_channel_threads',
        'channel_escalation_log',
        'lease_watchdog_log',
        'github_project_mirrors',
        'issue_dependencies',
      ]) {
        assert.equal(tables.includes(expectedTable), true, `missing v8 table ${expectedTable}`);
      }

      const indexes = raw
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
        .all();
      const idxMap = new Map(indexes.map((i) => [i.name, String(i.sql || '')]));
      assert.ok(idxMap.has('idx_dispatch_log_retry'));
      assert.ok(idxMap.has('idx_dispatch_log_scope_status'));
      assert.ok(idxMap.has('idx_channel_inbox_scope'));
      assert.match(idxMap.get('idx_dispatch_receipts') || '', /WHERE status IN \('queued', 'started'\)/i);

      const pkCols = (table) =>
        raw
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .filter((c) => c.pk > 0)
          .sort((a, b) => a.pk - b.pk)
          .map((c) => c.name);
      assert.deepEqual(pkCols('repos_sync_state'), ['scope_key']);
      assert.deepEqual(pkCols('repo_items'), ['scope_key', 'number']);
      assert.deepEqual(pkCols('repo_events'), ['scope_key', 'number', 'event_uid']);
      assert.deepEqual(pkCols('subscription_items'), ['subscription_id', 'scope_key', 'number']);
      assert.deepEqual(pkCols('label_epochs'), ['subscription_id', 'scope_key', 'number', 'rule_key']);
      assert.deepEqual(pkCols('worker_occupancy'), ['member_id', 'scope_key', 'number', 'slot']);
      assert.deepEqual(pkCols('task_channel_threads'), ['scope_key', 'number', 'subscription_id']);
      assert.deepEqual(pkCols('github_project_mirrors'), ['scope_key', 'number']);
      assert.deepEqual(pkCols('issue_dependencies'), [
        'scope_key',
        'issue_number',
        'blocked_by_scope_key',
        'blocked_by_number',
      ]);
    } finally {
      raw.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Schema v7 -> v8 lossless migration upgrades all 18 tables, all 10 KV entries, historical keys, 0o600 backups, and atomic staged config', () => {
  const dir = makeTmpDir();
  try {
    const dbPath = path.join(dir, 'dispatch.db');
    const cfgPath = path.join(dir, 'config.json');
    const rawCfgBefore = seedLegacyConfig(cfgPath);
    const conn = buildV7Database(dbPath);
    const now = 1_750_000_000_000;

    // Seed rows across all tables
    conn.prepare('INSERT INTO repos_sync_state (repo, etag, last_poll_at, updated_at) VALUES (?, ?, ?, ?)').run(
      'acme/alpha',
      '"e1"',
      now,
      now
    );
    conn
      .prepare(
        'INSERT INTO repo_items (repo, number, kind, title, state, stage, updated_at_ms, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run('acme/alpha', 10, 'issue', 'Alpha 10', 'open', 'stage:work', now, now);
    conn
      .prepare(
        'INSERT INTO repo_events (repo, number, event_uid, event_type, body, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run('acme/alpha', 10, 'comment:1', 'comment', 'hello', now);
    conn
      .prepare(
        'INSERT INTO subscription_items (subscription_id, repo, number, unread_count, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('sub:alpha:worker', 'acme/alpha', 10, 2, now);
    conn
      .prepare(
        'INSERT INTO label_epochs (subscription_id, repo, number, rule_key, is_active, epoch, last_transition_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run('sub:alpha:worker', 'acme/alpha', 10, 'stage_rule', 1, 3, now);
    conn
      .prepare(
        'INSERT INTO worker_occupancy (member_id, subscription_id, repo, number, slot, unit, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run('worker-a', 'sub:alpha:worker', 'acme/alpha', 10, 'default', 'Worker-A', now, now + 60_000);

    // Seed historical dispatch_log (GitHub keys + preserved ch: channel key)
    const insertDispatch = conn.prepare(
      'INSERT INTO dispatch_log (event_key, subscription_id, repo, number, unit, slot, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    insertDispatch.run('rule:sub:alpha:worker:acme/alpha#10:e3', 'sub:alpha:worker', 'acme/alpha', 10, 'Worker-A', 'default', 'sent', now, now);
    insertDispatch.run('wake:sub:alpha:worker:acme/alpha#10:c1:worker:rework', 'sub:alpha:worker', 'acme/alpha', 10, 'Worker-A', 'default', 'sent', now, now);
    insertDispatch.run('ch:slack:sub:alpha:control:C1:1700.1', 'sub:alpha:control', 'acme/alpha', 0, 'Control', 'channel', 'sent', now, now);

    conn
      .prepare(
        'INSERT INTO task_channel_threads (repo, number, subscription_id, provider, channel_id, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run('acme/alpha', 10, 'sub:alpha:control', 'slack', 'C1', '1700.10', now, now);

    const insertEsc = conn.prepare(
      'INSERT INTO channel_escalation_log (dedup_key, subscription_id, repo, number, stage, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    insertEsc.run('esc:sub:alpha:control:acme/alpha#10:stage:human-gate:e1:m1', 'sub:alpha:control', 'acme/alpha', 10, 'stage:human-gate', 'sent', now, now);
    insertEsc.run('esc:dag:sub:alpha:control:cycle:acme/alpha:10-11', 'sub:alpha:control', 'acme/alpha', 10, 'dag_cycle', 'sent', now, now);

    conn
      .prepare(
        'INSERT INTO lease_watchdog_log (dedup_key, repo, number, subscription_id, unit, slot, nonce, reason, action, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run('watchdog:acme/alpha#10:Worker-A:default:n1:lease_expired', 'acme/alpha', 10, 'sub:alpha:worker', 'Worker-A', 'default', 'n1', 'lease_expired', 'retry', now, now);

    conn
      .prepare(
        'INSERT INTO github_project_mirrors (repo, number, project_id, mirror_hash, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('acme/alpha', 10, 'proj-1', 'h1', now);
    conn
      .prepare(
        'INSERT INTO issue_dependencies (repo, issue_number, blocked_by_repo, blocked_by_number, synced_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('acme/alpha', 10, 'acme/upstream', 99, now);

    conn
      .prepare('INSERT INTO channel_cursors (subscription_id, provider, channel_id, cursor, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('sub:alpha:control', 'slack', 'C1', '1700.99', now);
    conn
      .prepare(
        'INSERT INTO channel_inbox (event_key, subscription_id, provider, channel_id, message_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run('ch:slack:in-1', 'sub:alpha:control', 'slack', 'C1', '1700.2', 'hi', 'pending', now, now);
    conn
      .prepare(
        'INSERT INTO channel_messages (subscription_id, provider, channel_id, message_id, text, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run('sub:alpha:control', 'slack', 'C1', '1700.2', 'hi', now);
    conn
      .prepare('INSERT INTO channel_users (account_id, user_id, name, updated_at) VALUES (?, ?, ?, ?)')
      .run('acct-1', 'U1', 'alice', now);
    conn
      .prepare('INSERT INTO distributed_locks (lock_key, owner_id, expires_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('sync:acme/alpha', 'pid-1', now + 5000, now);

    // Seed ALL 10 repo-keyed KV entries
    const setKvRaw = conn.prepare('INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)');
    setKvRaw.run('repo_local_paths', JSON.stringify({ 'acme/alpha': '/tmp/alpha' }), now);
    setKvRaw.run(
      'active_pane_owners',
      JSON.stringify({ 'acme/alpha:default': { repo: 'acme/alpha', paneId: 'default', unit: 'Worker-A' } }),
      now
    );
    setKvRaw.run('repo_dependency_warnings', JSON.stringify({ 'acme/alpha': { unsupported: true } }), now);
    setKvRaw.run('factory_config_sync', JSON.stringify({ 'acme/alpha': { lastImportedHash: 'abc' } }), now);
    setKvRaw.run('github_identity_mismatches', JSON.stringify({ 'acme/alpha': { login: 'alice-work' } }), now);
    setKvRaw.run('github_project_sync_state', JSON.stringify({ 'acme/alpha': { cursor: 'c1' } }), now);
    setKvRaw.run(
      'conversation_repo_bindings',
      JSON.stringify({ 'conv-1': { repo: 'acme/alpha', updatedAt: now } }),
      now
    );
    setKvRaw.run(
      'pending_thread_anchors',
      JSON.stringify([
        { fileId: 'F1', subscriptionId: 'sub:alpha:control', repo: 'acme/alpha', number: 10 },
      ]),
      now
    );
    setKvRaw.run(
      'dag_alert_dedup',
      JSON.stringify({
        'cycle:acme/alpha:10-11': { alertedAt: now },
        'inflight:acme/alpha#10:upstream#99': { alertedAt: now },
      }),
      now
    );
    setKvRaw.run(
      'pr_misplaced_work_alert_dedup',
      JSON.stringify({
        'pr_misplaced_stage:acme/alpha#12': { alertedAt: now },
        'pr_misplaced_wake:acme/alpha#12:c9:worker:rework': { alertedAt: now },
      }),
      now
    );
    conn.close();

    // Run v7 -> v8 upgrade
    const db = new DispatchDb(dbPath, { configPath: cfgPath, nowMs: 1_750_000_000_123 });
    try {
      const expectedAlphaScope = 'github.com|ghacct:work|acme/alpha';
      const expectedUpstreamScope = 'github.com|default|acme/upstream';

      const inspectConn = new DatabaseSync(dbPath);
      try {
        assert.equal(inspectConn.prepare('PRAGMA user_version').get().user_version, 8);
        assert.equal(inspectConn.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        const escRow1 = inspectConn
          .prepare('SELECT dedup_key FROM channel_escalation_log WHERE stage = ?')
          .get('stage:human-gate');
        assert.equal(escRow1.dedup_key, `esc:sub:alpha:control:${expectedAlphaScope}#10:stage:human-gate:e1:m1`);
        const escRow2 = inspectConn
          .prepare('SELECT dedup_key FROM channel_escalation_log WHERE stage = ?')
          .get('dag_cycle');
        assert.equal(escRow2.dedup_key, `esc:dag:sub:alpha:control:cycle:${expectedAlphaScope}:10-11`);
        const wdRow = inspectConn.prepare('SELECT dedup_key FROM lease_watchdog_log').get();
        assert.equal(wdRow.dedup_key, `watchdog:${expectedAlphaScope}#10:Worker-A:default:n1:lease_expired`);
      } finally {
        inspectConn.close();
      }

      // Row counts & scope_key parity across tables
      assert.equal(db.getRepoSyncState(expectedAlphaScope).etag, '"e1"');
      assert.equal(db.getRepoItem(expectedAlphaScope, 10).title, 'Alpha 10');
      assert.equal(db.listRepoEvents(expectedAlphaScope, 10).length, 1);
      assert.equal(db.getLabelEpoch('sub:alpha:worker', expectedAlphaScope, 10, 'stage_rule').epoch, 3);
      assert.equal(db.listActiveOccupancy({ scopeKey: expectedAlphaScope, number: 10, nowMs: now }).length, 1);
      assert.equal(db.getTaskChannelThread({ scopeKey: expectedAlphaScope, number: 10, subscriptionId: 'sub:alpha:control' }).thread_id, '1700.10');

      const deps = db.listIssueDependencies(expectedAlphaScope, 10);
      assert.equal(deps.length, 1);
      assert.equal(deps[0].blocked_by_scope_key, expectedUpstreamScope);

      const inboxRows = db.listChannelInboxItems({ subscriptionId: 'sub:alpha:control' });
      assert.equal(inboxRows.length, 1);
      assert.equal(inboxRows[0].scope_key, expectedAlphaScope);
      assert.equal(db.getChannelCursor('sub:alpha:control', 'slack', 'C1').scope_key, expectedAlphaScope);

      // Historical event/dedup key rewrites preserving ch:
      assert.ok(db.getDispatchByEventKey(`rule:sub:alpha:worker:${expectedAlphaScope}#10:e3`));
      assert.ok(db.getDispatchByEventKey(`wake:sub:alpha:worker:${expectedAlphaScope}#10:c1:worker:rework`));
      assert.ok(db.getDispatchByEventKey('ch:slack:sub:alpha:control:C1:1700.1'));

      // All 10 KV entries upgraded cleanly
      assert.deepEqual(Object.keys(db.getKv('repo_local_paths', {})), [expectedAlphaScope]);
      assert.deepEqual(Object.keys(db.getKv('active_pane_owners', {})), [`${expectedAlphaScope}:default`]);
      assert.deepEqual(Object.keys(db.getKv('repo_dependency_warnings', {})), [expectedAlphaScope]);
      assert.deepEqual(Object.keys(db.getKv('factory_config_sync', {})), [expectedAlphaScope]);
      assert.deepEqual(Object.keys(db.getKv('github_identity_mismatches', {})), [expectedAlphaScope]);
      assert.deepEqual(Object.keys(db.getKv('github_project_sync_state', {})), [expectedAlphaScope]);
      assert.equal(db.getKv('conversation_repo_bindings', {})['conv-1'].scopeKey, expectedAlphaScope);
      assert.equal(db.getKv('pending_thread_anchors', [])[0].scopeKey, expectedAlphaScope);
      assert.deepEqual(Object.keys(db.getKv('dag_alert_dedup', {})).sort(), [
        `cycle:${expectedAlphaScope}:10-11`,
        `inflight:${expectedAlphaScope}#10:upstream#99`,
      ]);
      assert.deepEqual(Object.keys(db.getKv('pr_misplaced_work_alert_dedup', {})).sort(), [
        `pr_misplaced_stage:${expectedAlphaScope}#12`,
        `pr_misplaced_wake:${expectedAlphaScope}#12:c9:worker:rework`,
      ]);
      assert.equal(REPO_KV_KEYS.length, 10);

      // Config upgraded in place via atomic rename without leftover staged file, backups 0o600
      assert.equal(fs.existsSync(getStagedConfigPath(cfgPath)), false);
      const upgradedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      assert.equal(upgradedCfg.repos[0].scopeKey, expectedAlphaScope);
      assert.equal(upgradedCfg.subscriptions[0].scopeKey, expectedAlphaScope);
      assert.equal(rawCfgBefore.repos[0].scopeKey, undefined);

      const dbBak = `${dbPath}.v7.bak.1750000000123`;
      const cfgBak = `${cfgPath}.v7.bak.1750000000123`;
      assert.equal(fs.existsSync(dbBak), true);
      assert.equal(fs.existsSync(cfgBak), true);
      assert.equal(fs.statSync(dbBak).mode & 0o777, 0o600);
      assert.equal(fs.statSync(cfgBak).mode & 0o777, 0o600);

      // deleteRepoData removes only target scopeKey and outbound issue_dependencies + all 10 KV entries
      db.upsertRepoItem({ scopeKey: expectedUpstreamScope, repo: 'acme/upstream', number: 99, kind: 'issue', title: 'Upstream' });
      db.replaceIssueDependencies(expectedUpstreamScope, 99, [
        { blocked_by_scope_key: expectedAlphaScope, blocked_by_repo: 'acme/alpha', blocked_by_number: 10 },
      ]);
      db.deleteRepoData(expectedAlphaScope, { subscriptionIds: ['sub:alpha:worker', 'sub:alpha:control'] });
      assert.equal(db.getRepoItem(expectedAlphaScope, 10), null);
      assert.equal(db.listIssueDependencies(expectedAlphaScope, 10).length, 0);
      assert.equal(db.listIssueDependencies(expectedUpstreamScope, 99).length, 1);
      for (const kvKey of ['repo_local_paths', 'active_pane_owners', 'dag_alert_dedup', 'pr_misplaced_work_alert_dedup']) {
        assert.deepEqual(db.getKv(kvKey, {}), {}, `${kvKey} must be emptied after deleteRepoData`);
      }
      assert.deepEqual(db.getKv('pending_thread_anchors', []), []);
      assert.deepEqual(db.getKv('conversation_repo_bindings', {}), {});
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Schema v7 -> v8 fails closed with ROLLBACK leaving config.json and v7 DB untouched across guard violations', () => {
  const cases = [
    {
      name: 'missing config/mapping on non-empty v7 DB',
      seed: (conn) => {
        conn.prepare('INSERT INTO repos_sync_state (repo) VALUES (?)').run('acme/app');
      },
      openOpts: () => ({}),
      errorRe: /explicit configuration|scopeMapping/i,
    },
    {
      name: 'case collision in legacy config repos',
      seed: (conn, cfgPath) => {
        conn.prepare('INSERT INTO repos_sync_state (repo) VALUES (?)').run('acme/app');
        seedLegacyConfig(cfgPath, {
          repos: [
            { id: 'r1', repo: 'Acme/App', enabled: true },
            { id: 'r2', repo: 'acme/app', enabled: true },
          ],
          subscriptions: [],
        });
      },
      openOpts: (cfgPath) => ({ configPath: cfgPath }),
      errorRe: /case-colliding|collision/i,
    },
    {
      name: 'sub.githubAccountId conflicts with repo.githubAccountId',
      seed: (conn, cfgPath) => {
        conn.prepare('INSERT INTO repos_sync_state (repo) VALUES (?)').run('acme/alpha');
        seedLegacyConfig(cfgPath, {
          subscriptions: [
            { id: 'sub:alpha:worker', repo: 'acme/alpha', unit: 'Worker', role: 'worker', githubAccountId: 'ghacct:other' },
          ],
        });
      },
      openOpts: (cfgPath) => ({ configPath: cfgPath }),
      errorRe: /conflicts/i,
    },
    {
      name: 'orphan subscription_id in channel_cursors',
      seed: (conn, cfgPath) => {
        conn.prepare('INSERT INTO channel_cursors (subscription_id, provider, channel_id) VALUES (?, ?, ?)').run(
          'sub:orphan:control',
          'slack',
          'C9'
        );
        seedLegacyConfig(cfgPath);
      },
      openOpts: (cfgPath) => ({ configPath: cfgPath }),
      errorRe: /orphan/i,
    },
    {
      name: 'orphan subscription_id in pending_thread_anchors',
      seed: (conn, cfgPath) => {
        conn.prepare('INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)').run(
          'pending_thread_anchors',
          JSON.stringify([{ fileId: 'F1', subscriptionId: 'sub:ghost', repo: 'acme/alpha', number: 1 }]),
          1000
        );
        seedLegacyConfig(cfgPath);
      },
      openOpts: (cfgPath) => ({ configPath: cfgPath }),
      errorRe: /orphan/i,
    },
    {
      name: 'ambiguous blocked_by_repo (>= 2 configured scopes share slug)',
      seed: (conn, cfgPath) => {
        conn.prepare('INSERT INTO issue_dependencies (repo, issue_number, blocked_by_repo, blocked_by_number) VALUES (?, ?, ?, ?)').run(
          'acme/alpha',
          1,
          'acme/upstream',
          2
        );
        seedLegacyConfig(cfgPath, {
          repos: [
            { id: 'r1', repo: 'acme/alpha', githubAccountId: 'ghacct:work', enabled: true },
            { id: 'r2', repo: 'acme/upstream', githubAccountId: 'ghacct:work', enabled: true },
            { id: 'r3', repo: 'acme/upstream', gitHost: 'github.enterprise.local', enabled: true },
          ],
          subscriptions: [],
        });
      },
      openOpts: (cfgPath) => ({ configPath: cfgPath }),
      errorRe: /Ambiguous|scope/i,
    },
  ];

  for (const tc of cases) {
    const dir = makeTmpDir('gtd-mig-fail-');
    try {
      const dbPath = path.join(dir, 'dispatch.db');
      const cfgPath = path.join(dir, 'config.json');
      const conn = buildV7Database(dbPath);
      tc.seed(conn, cfgPath);
      conn.close();

      const beforeCfg = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : null;
      assert.throws(() => new DispatchDb(dbPath, tc.openOpts(cfgPath)), tc.errorRe, tc.name);
      assert.equal(fs.existsSync(getStagedConfigPath(cfgPath)), false, `${tc.name}: no .v8.staged after ROLLBACK`);
      if (beforeCfg !== null) {
        assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeCfg, `${tc.name}: config.json must stay untouched`);
      }
      const verify = new DatabaseSync(dbPath);
      assert.equal(verify.prepare('PRAGMA user_version').get().user_version, 7, `${tc.name}: DB must stay at v7`);
      verify.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Schema v8 crash guards, wal_checkpoint busy guard, and state.mjs SCOPE_KEY_UI_UPGRADE_REQUIRED hold', () => {
  const dir = makeTmpDir('gtd-mig-guards-');
  try {
    // 1. WAL busy guard fails closed
    const busyDbPath = path.join(dir, 'busy.db');
    const busyCfgPath = path.join(dir, 'busy-config.json');
    seedLegacyConfig(busyCfgPath);
    const conn = buildV7Database(busyDbPath);
    conn.exec('PRAGMA journal_mode = WAL');
    conn.prepare('INSERT INTO repos_sync_state (repo) VALUES (?)').run('acme/alpha');
    conn.close();

    const locker = new DatabaseSync(busyDbPath);
    locker.exec('BEGIN IMMEDIATE');
    locker.prepare('UPDATE repos_sync_state SET etag = ? WHERE repo = ?').run('locked', 'acme/alpha');
    try {
      assert.throws(
        () => new DispatchDb(busyDbPath, { configPath: busyCfgPath }),
        /WAL checkpoint|busy|locked/i
      );
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }

    // 2. Leftover .v8.staged fails closed on startup
    const stagedDbPath = path.join(dir, 'fresh2.db');
    const stagedCfgPath = path.join(dir, 'staged-config.json');
    seedLegacyConfig(stagedCfgPath);
    fs.writeFileSync(getStagedConfigPath(stagedCfgPath), '{"version":3}', 'utf8');
    assert.throws(
      () => new DispatchDb(stagedDbPath, { configPath: stagedCfgPath }),
      /leftover staged config/i
    );
    fs.rmSync(getStagedConfigPath(stagedCfgPath), { force: true });

    // 3. v8 DB with non-empty config lacking scopeKey fails closed; empty DB + empty config opens cleanly
    const v8DbPath = path.join(dir, 'v8-crash.db');
    const emptyCfgPath = path.join(dir, 'empty-config.json');
    saveConfig(createDefaultConfig(), emptyCfgPath);
    const v8Db = new DispatchDb(v8DbPath, { configPath: emptyCfgPath });
    v8Db.close();

    seedLegacyConfig(stagedCfgPath);
    assert.throws(
      () => new DispatchDb(v8DbPath, { configPath: stagedCfgPath }),
      /lacks scopeKey/i
    );

    // 4. state.mjs throws SCOPE_KEY_UI_UPGRADE_REQUIRED when >= 2 repos share slug
    const runtime = createStateRuntime({
      hostAdapter: {
        id: 'antigravity',
        capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session' },
        parseConversationId: (v) => String(v || ''),
      },
      sidecarWatch: {
        health: () => ({ running: false, status: 'stopped', lastTickAt: 0, lastError: '', updatedAt: 0, stale: false }),
      },
      slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
      server: null,
    });
    const memDb = new DispatchDb(':memory:');
    try {
      const multiAcctCfg = createDefaultConfig();
      multiAcctCfg.repos = [
        { id: 'r1', scopeKey: 'github.com|ghacct:a|acme/app', repo: 'acme/app', enabled: true },
        { id: 'r2', scopeKey: 'github.com|ghacct:b|acme/app', repo: 'acme/app', enabled: true },
      ];
      assert.throws(
        () => runtime.buildUiState(memDb, multiAcctCfg, {}),
        (err) => err?.code === 'SCOPE_KEY_UI_UPGRADE_REQUIRED'
      );
    } finally {
      memDb.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
