import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli/run-cli.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import {
  ACTIVE_CHANNEL_INBOX_STATUSES,
  PRUNE_CHANNEL_TABLES,
  PRUNE_REPO_TABLES,
  pruneOrphans,
} from '../src/shared/db/prune-orphans.mjs';
import { initBaselineSchema } from '../src/shared/db/schema.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');

function makeTmpDir(prefix = 'gtd-prune-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runBinRaw(args, { dataDir = '', env = {} } = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.ANTIGRAVITY_CONVERSATION_ID;
  delete cleanEnv.GTD_CONVERSATION_ID;
  delete cleanEnv.PLUGIN_DATA;
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: PROJECT_ROOT,
    env: {
      ...cleanEnv,
      ...(dataDir ? { GITHUB_TASK_DISPATCH_DATA_DIR: dataDir } : {}),
      GITHUB_TASK_DISPATCH_GH_BIN: '/nonexistent/gh',
      ...env,
    },
    encoding: 'utf8',
  });
}

function seedManagedV7Config(cfgPath) {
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
        id: 'repo:acme/paused',
        repo: 'acme/paused',
        alias: 'paused',
        localPath: '/tmp/paused',
        enabled: false,
      },
    ],
    subscriptions: [
      {
        id: 'sub:alpha:control',
        repo: 'acme/alpha',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
      },
      {
        id: 'sub:paused:worker',
        repo: 'acme/paused',
        name: 'Worker',
        unit: 'Worker-A',
        role: 'worker',
        enabled: false,
      },
    ],
  };
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return cfg;
}

function buildSeededV7OrphanDb(dbPath, { includePendingInbox = true } = {}) {
  const conn = new DatabaseSync(dbPath);
  initBaselineSchema(conn);
  conn.exec('PRAGMA user_version = 7');
  const now = 1_760_000_000_000;

  // Managed rows across repos and subscriptions (must never be pruned)
  conn
    .prepare('INSERT INTO repos_sync_state (repo, etag, last_poll_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('acme/alpha', '"alpha-etag"', now, now);
  conn
    .prepare('INSERT INTO repos_sync_state (repo, etag, last_poll_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('acme/paused', '"paused-etag"', now, now);
  conn
    .prepare(
      'INSERT INTO repo_items (repo, number, kind, title, state, updated_at_ms, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .run('acme/alpha', 10, 'issue', 'Managed Alpha', 'open', now, now);
  conn
    .prepare(
      'INSERT INTO repo_items (repo, number, kind, title, state, updated_at_ms, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .run('acme/paused', 20, 'issue', 'Managed Paused', 'open', now, now);
  // Inbound dependency where managed repo depends on old repo -> must stay intact
  conn
    .prepare(
      'INSERT INTO issue_dependencies (repo, issue_number, blocked_by_repo, blocked_by_number, synced_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run('acme/alpha', 10, 'acme/old-one', 5, now);

  conn
    .prepare(
      'INSERT INTO channel_cursors (subscription_id, provider, channel_id, cursor, updated_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run('sub:alpha:control', 'slack', 'C_ALPHA', '1700.1', now);
  conn
    .prepare(
      'INSERT INTO channel_cursors (subscription_id, provider, channel_id, cursor, updated_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run('sub:paused:worker', 'slack', 'C_PAUSED', '1700.2', now);
  conn
    .prepare(
      'INSERT INTO channel_inbox (event_key, subscription_id, provider, channel_id, message_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run('ch:managed:1', 'sub:alpha:control', 'slack', 'C_ALPHA', '1700.1', 'managed prompt', 'pending', now, now);

  // Orphan rows across ALL 12 repo tables
  conn
    .prepare('INSERT INTO repos_sync_state (repo, etag, last_poll_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('acme/old-one', '"old1"', now, now);
  conn
    .prepare('INSERT INTO repos_sync_state (repo, etag, last_poll_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('Acme/Old-Two', '"old2"', now, now);
  conn
    .prepare(
      'INSERT INTO repo_items (repo, number, kind, title, state, updated_at_ms, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .run('acme/old-one', 1, 'issue', 'Orphan 1', 'open', now, now);
  conn
    .prepare(
      'INSERT INTO repo_items (repo, number, kind, title, state, updated_at_ms, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .run('acme/old-two', 2, 'pr', 'Orphan 2', 'open', now, now);
  conn
    .prepare(
      'INSERT INTO repo_events (repo, number, event_uid, event_type, body, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run('acme/old-one', 1, 'ev:1', 'comment', 'old comment', now);
  conn
    .prepare(
      'INSERT INTO subscription_items (subscription_id, repo, number, unread_count, updated_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run('sub:old:worker', 'acme/old-one', 1, 3, now);
  conn
    .prepare(
      'INSERT INTO label_epochs (subscription_id, repo, number, rule_key, is_active, epoch, last_transition_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .run('sub:old:worker', 'acme/old-one', 1, 'r1', 1, 2, now);
  conn
    .prepare(
      'INSERT INTO worker_occupancy (member_id, subscription_id, repo, number, slot, unit, acquired_at, expires_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run('m1', 'sub:old:worker', 'acme/old-one', 1, 'default', 'Worker-A', now, now + 60_000, 'busy');
  conn
    .prepare(
      'INSERT INTO dispatch_log (event_key, subscription_id, repo, number, unit, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run('rule:sub:old:worker:acme/old-one#1:e1', 'sub:old:worker', 'acme/old-one', 1, 'Worker-A', 'sent', now, now);
  conn
    .prepare(
      'INSERT INTO task_channel_threads (repo, number, subscription_id, provider, channel_id, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run('acme/old-one', 1, 'sub:old:control', 'slack', 'C_OLD', '1700.9', now, now);
  conn
    .prepare(
      'INSERT INTO channel_escalation_log (dedup_key, subscription_id, repo, number, stage, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run('esc:e1:acme/old-one#1', 'sub:old:control', 'acme/old-one', 1, 'stage:blocked', 'sent', now, now);
  conn
    .prepare(
      'INSERT INTO lease_watchdog_log (dedup_key, repo, number, subscription_id, unit, nonce, reason, action, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run('watchdog:acme/old-one#1:default:n1', 'acme/old-one', 1, 'sub:old:worker', 'Worker-A', 'n1', 'stale', 'reclaim', now, now);
  conn
    .prepare('INSERT INTO github_project_mirrors (repo, number, project_id, updated_at) VALUES (?, ?, ?, ?)')
    .run('acme/old-one', 1, 'PVT_1', now);
  conn
    .prepare(
      'INSERT INTO issue_dependencies (repo, issue_number, blocked_by_repo, blocked_by_number, synced_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run('acme/old-one', 1, 'acme/alpha', 10, now);

  // Orphan rows across 3 channel tables
  conn
    .prepare(
      'INSERT INTO channel_cursors (subscription_id, provider, channel_id, cursor, updated_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run('sub:old:control', 'slack', 'C_OLD', '1700.5', now);
  conn
    .prepare(
      'INSERT INTO channel_messages (subscription_id, provider, channel_id, message_id, text, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run('sub:old:control', 'slack', 'C_OLD', '1700.5', 'secret-looking-payload', now);
  conn
    .prepare(
      'INSERT INTO channel_inbox (event_key, subscription_id, provider, channel_id, message_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run('ch:old:done', 'sub:old:control', 'slack', 'C_OLD', '1700.4', 'completed prompt', 'done', now, now);

  if (includePendingInbox) {
    ACTIVE_CHANNEL_INBOX_STATUSES.forEach((st, idx) => {
      conn
        .prepare(
          'INSERT INTO channel_inbox (event_key, subscription_id, provider, channel_id, message_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          `ch:old:active:${idx}`,
          idx === 0 ? ' sub:old:ws ' : 'sub:old:control',
          'slack',
          'C_OLD',
          `1700.1${idx}`,
          'SENSITIVE_PROMPT_TEXT',
          st,
          now,
          now
        );
    });
  }

  // KV store: mix of managed and orphan entries across all 10 REPO_KV_KEYS
  const kvIns = conn.prepare('INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)');
  kvIns.run('repo_local_paths', JSON.stringify({ 'acme/alpha': '/tmp/alpha', 'acme/old-one': '/tmp/old' }), now);
  kvIns.run('repo_dependency_warnings', JSON.stringify({ 'acme/alpha': { ok: true }, 'acme/old-one': { stale: true } }), now);
  kvIns.run('factory_config_sync', JSON.stringify({ 'acme/old-one': { repo: 'acme/old-one', hash: 'h1' } }), now);
  kvIns.run('github_identity_mismatches', JSON.stringify({ 'acme/old-one': { '1:x': { number: 1 } } }), now);
  kvIns.run('github_project_sync_state', JSON.stringify({ 'acme/old-one': { cursor: 'c1' } }), now);
  kvIns.run(
    'active_pane_owners',
    JSON.stringify({
      'acme/alpha:default': { repo: 'acme/alpha', paneId: 'default' },
      'acme/old-one:default': { repo: 'acme/old-one', paneId: 'default' },
    }),
    now
  );
  kvIns.run(
    'conversation_repo_bindings',
    JSON.stringify({
      'conv-a': { repo: 'acme/alpha' },
      'conv-old': { repo: 'acme/old-one' },
    }),
    now
  );
  kvIns.run(
    'pending_thread_anchors',
    JSON.stringify([
      { fileId: 'F_KEEP', subscriptionId: 'sub:alpha:control', number: 10 },
      { fileId: 'F_ORPHAN_SUB', subscriptionId: 'sub:old:anchor', number: 1 },
      { fileId: 'F_ORPHAN_REPO', repo: 'acme/old-one', number: 2 },
    ]),
    now
  );
  kvIns.run(
    'dag_alert_dedup',
    JSON.stringify({
      'cycle:acme/alpha:10-11': { ts: now },
      'cycle:acme/old-one:1-2': { ts: now },
    }),
    now
  );
  kvIns.run(
    'pr_misplaced_work_alert_dedup',
    JSON.stringify({
      'pr_misplaced_stage:acme/old-one#2': { ts: now },
    }),
    now
  );

  // Distributed locks: managed, orphan, and unrelated global lock
  conn
    .prepare('INSERT INTO distributed_locks (lock_key, owner_id, expires_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('sync:acme/alpha', 'o1', now + 60_000, now);
  conn
    .prepare('INSERT INTO distributed_locks (lock_key, owner_id, expires_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('sync:acme/old-one', 'o2', now + 60_000, now);
  conn
    .prepare('INSERT INTO distributed_locks (lock_key, owner_id, expires_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('global:scheduler', 'o3', now + 60_000, now);

  conn.close();
}

test('AC-1 & AC-4: db prune-orphans defaults to read-only dry-run on Schema v7 without triggering migration or leaking secrets', () => {
  const dataDir = makeTmpDir('gtd-prune-dry-');
  try {
    const dbPath = path.join(dataDir, 'dispatch.db');
    const cfgPath = path.join(dataDir, 'config.json');
    const secretsPath = path.join(dataDir, 'channel-secrets.json');
    seedManagedV7Config(cfgPath);
    fs.writeFileSync(
      secretsPath,
      JSON.stringify({ 'acct-1': { botToken: 'FAKE_SECRET_MARKER_DO_NOT_LEAK' } }),
      { encoding: 'utf8', mode: 0o600 }
    );
    buildSeededV7OrphanDb(dbPath, { includePendingInbox: true });

    const beforeBytes = fs.readFileSync(dbPath);
    const beforeFiles = fs.readdirSync(dataDir).sort();

    // Default (no --dry-run, no --apply) AND explicit --dry-run both read-only
    for (const args of [
      ['db', 'prune-orphans', '--data-dir', dataDir],
      ['db', 'prune-orphans', '--dry-run'],
    ]) {
      const proc = runBinRaw(args, args.includes('--data-dir') ? {} : { dataDir });
      assert.equal(proc.status, 0, `expected exit 0, stderr: ${proc.stderr}`);
      const out = JSON.parse(proc.stdout);

      assert.equal(out.ok, true);
      assert.equal(out.schemaVersion, 7);
      assert.equal(out.dryRun, true);
      assert.equal(out.applied, false);
      assert.deepEqual(out.orphanRepos, ['acme/old-one', 'acme/old-two']);
      assert.deepEqual(out.orphanSubscriptions, ['sub:old:anchor', 'sub:old:control', 'sub:old:ws']);
      assert.equal(out.pendingInboxRows, ACTIVE_CHANNEL_INBOX_STATUSES.length);
      assert.equal(out.tables.repos_sync_state.orphanRows, 2);
      assert.equal(out.tables.repo_items.orphanRows, 2);
      assert.equal(out.tables.channel_inbox.orphanRows, 6);
      assert.equal(out.tables.kv_store.orphanRows, 11);
      assert.equal(out.tables.distributed_locks.orphanRows, 1);

      for (const tbl of [...PRUNE_REPO_TABLES, ...PRUNE_CHANNEL_TABLES]) {
        assert.ok(Object.prototype.hasOwnProperty.call(out.tables, tbl), `missing table ${tbl}`);
        assert.equal(out.tables[tbl].deleted, 0);
      }
      assert.equal(proc.stdout.includes('FAKE_SECRET_MARKER_DO_NOT_LEAK'), false);
      assert.equal(proc.stdout.includes('SENSITIVE_PROMPT_TEXT'), false);
    }

    assert.equal(Buffer.compare(fs.readFileSync(dbPath), beforeBytes), 0);
    assert.deepEqual(fs.readdirSync(dataDir).sort(), beforeFiles);

    const checkConn = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(checkConn.prepare('PRAGMA user_version').get().user_version, 7);
    checkConn.close();

    // Confirm auto-migration fails closed and points to db prune-orphans --dry-run (AC-4)
    assert.throws(
      () => new DispatchDb(dbPath, { configPath: cfgPath }),
      /missing deterministic scopeKey mapping.*db prune-orphans --dry-run/i
    );
    const checkAfterMigFail = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(checkAfterMigFail.prepare('PRAGMA user_version').get().user_version, 7);
    checkAfterMigFail.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AC-2: db prune-orphans --apply fails closed on active sidecar.lock, active channel_inbox rows, WAL lock, and invalid CLI flags', async () => {
  const dataDir = makeTmpDir('gtd-prune-guards-');
  try {
    const dbPath = path.join(dataDir, 'dispatch.db');
    const cfgPath = path.join(dataDir, 'config.json');
    seedManagedV7Config(cfgPath);
    buildSeededV7OrphanDb(dbPath, { includePendingInbox: true });
    const beforeBytes = fs.readFileSync(dbPath);

    // 1. Active sidecar.lock (live PID) rejects --apply even with --allow-pending-inbox
    const lockPath = path.join(dataDir, 'sidecar.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), 'utf8');
    const activeLockRes = runBinRaw([
      'db',
      'prune-orphans',
      '--data-dir',
      dataDir,
      '--apply',
      '--allow-pending-inbox',
    ]);
    assert.notEqual(activeLockRes.status, 0);
    assert.match(activeLockRes.stderr, /Sidecar is active/i);
    assert.equal(Buffer.compare(fs.readFileSync(dbPath), beforeBytes), 0);
    assert.equal(fs.readdirSync(dataDir).some((f) => f.includes('.prune-bak.')), false);

    // Replace with stale dead PID -> lock guard passes, next guard (pending inbox) triggers
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, startedAt: Date.now() }), 'utf8');

    // 2. Active channel_inbox rows fail closed without --allow-pending-inbox (test every active status individually)
    for (const status of ACTIVE_CHANNEL_INBOX_STATUSES) {
      const subDir = makeTmpDir('gtd-prune-inbox-');
      try {
        const subDb = path.join(subDir, 'dispatch.db');
        const subCfg = path.join(subDir, 'config.json');
        seedManagedV7Config(subCfg);
        const c = new DatabaseSync(subDb);
        initBaselineSchema(c);
        c.exec('PRAGMA user_version = 7');
        c.prepare(
          'INSERT INTO channel_inbox (event_key, subscription_id, provider, channel_id, message_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run('ev:1', 'sub:orphan:1', 'slack', 'C1', '1.1', 'p', status, 1000, 1000);
        c.close();

        const res = runBinRaw(['db', 'prune-orphans', '--data-dir', subDir, '--apply']);
        assert.notEqual(res.status, 0, `status "${status}" must block --apply without --allow-pending-inbox`);
        assert.match(res.stderr, /--allow-pending-inbox/);
        assert.equal(fs.readdirSync(subDir).some((f) => f.includes('.prune-bak.')), false);
      } finally {
        fs.rmSync(subDir, { recursive: true, force: true });
      }
    }

    // 3. CLI flag validation & missing file boundaries
    const unknownFlagRes = runBinRaw(['db', 'prune-orphans', '--data-dir', dataDir, '--bogus=1']);
    assert.notEqual(unknownFlagRes.status, 0);
    assert.match(unknownFlagRes.stderr, /Unknown option.*--bogus/i);

    const bareUnknownFlagRes = runBinRaw(['db', 'prune-orphans', '--data-dir', dataDir, '--bogus']);
    assert.notEqual(bareUnknownFlagRes.status, 0);
    assert.match(bareUnknownFlagRes.stderr, /Missing value for --bogus/i);

    const conflictFlagRes = runBinRaw(['db', 'prune-orphans', '--data-dir', dataDir, '--dry-run', '--apply']);
    assert.notEqual(conflictFlagRes.status, 0);
    assert.match(conflictFlagRes.stderr, /Cannot specify both --dry-run and --apply/i);

    const posRes = runBinRaw(['db', 'prune-orphans', '--data-dir', dataDir, 'extra-pos']);
    assert.notEqual(posRes.status, 0);
    assert.match(posRes.stderr, /Unexpected positional/i);

    const helpRes = await runCli(['db', '--help']);
    assert.equal(helpRes.exitCode, 0);
    assert.match(helpRes.text, /db prune-orphans/);

    // Missing config.json fails closed instead of treating all rows as orphans
    const noCfgDir = makeTmpDir('gtd-prune-nocfg-');
    try {
      fs.copyFileSync(dbPath, path.join(noCfgDir, 'dispatch.db'));
      const noCfgRes = runBinRaw(['db', 'prune-orphans', '--data-dir', noCfgDir]);
      assert.notEqual(noCfgRes.status, 0);
      assert.match(noCfgRes.stderr, /Configuration file not found/i);
    } finally {
      fs.rmSync(noCfgDir, { recursive: true, force: true });
    }

    // 4. WAL busy lock fails closed on --apply
    const walConn = new DatabaseSync(dbPath);
    walConn.exec('PRAGMA journal_mode = WAL');
    walConn.exec('BEGIN IMMEDIATE');
    walConn.prepare("UPDATE repos_sync_state SET etag = 'locked' WHERE repo = 'acme/alpha'").run();
    try {
      assert.throws(
        () => pruneOrphans({ dataDir, apply: true, allowPendingInbox: true }),
        /busy|locked/i
      );
    } finally {
      walConn.exec('ROLLBACK');
      walConn.close();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AC-3: --apply creates 0o600 backup, atomically prunes orphans (and rolls back on failure), then v7 -> v8 migration succeeds', () => {
  const dataDir = makeTmpDir('gtd-prune-apply-');
  const backupDir = makeTmpDir('gtd-prune-bakdir-');
  try {
    const dbPath = path.join(dataDir, 'dispatch.db');
    const cfgPath = path.join(dataDir, 'config.json');
    seedManagedV7Config(cfgPath);
    buildSeededV7OrphanDb(dbPath, { includePendingInbox: true });
    const beforeCfg = fs.readFileSync(cfgPath, 'utf8');

    // First verify atomic ROLLBACK when mid-transaction delete fails
    const rollbackDir = makeTmpDir('gtd-prune-rb-');
    try {
      const rbDbPath = path.join(rollbackDir, 'dispatch.db');
      const rbCfgPath = path.join(rollbackDir, 'config.json');
      fs.copyFileSync(dbPath, rbDbPath);
      fs.copyFileSync(cfgPath, rbCfgPath);
      const trigConn = new DatabaseSync(rbDbPath);
      trigConn.exec(`
        CREATE TRIGGER abort_channel_inbox_delete BEFORE DELETE ON channel_inbox
        BEGIN
          SELECT RAISE(ABORT, 'simulated mid-tx abort');
        END;
      `);
      trigConn.close();

      assert.throws(
        () => pruneOrphans({ dataDir: rollbackDir, apply: true, allowPendingInbox: true }),
        /simulated mid-tx abort/
      );

      // Zero partial deletes: earlier repo tables must remain intact
      const verifyRb = new DatabaseSync(rbDbPath, { readOnly: true });
      assert.equal(
        verifyRb.prepare("SELECT COUNT(*) AS c FROM repos_sync_state WHERE repo = 'acme/old-one'").get().c,
        1
      );
      assert.equal(
        verifyRb.prepare("SELECT COUNT(*) AS c FROM repo_items WHERE repo = 'acme/old-one'").get().c,
        1
      );
      verifyRb.close();
    } finally {
      fs.rmSync(rollbackDir, { recursive: true, force: true });
    }

    // Now run full --apply with --backup-dir & --allow-pending-inbox via CLI
    const applyProc = runBinRaw([
      'db',
      'prune-orphans',
      '--data-dir',
      dataDir,
      '--apply',
      '--allow-pending-inbox',
      '--backup-dir',
      backupDir,
    ]);
    assert.equal(applyProc.status, 0, `apply failed: ${applyProc.stderr}`);
    const res = JSON.parse(applyProc.stdout);

    assert.equal(res.ok, true);
    assert.equal(res.dryRun, false);
    assert.equal(res.applied, true);
    assert.equal(res.integrityCheck, 'ok');
    assert.ok(res.backupPath.startsWith(backupDir));
    assert.match(path.basename(res.backupPath), /^dispatch\.db\.prune-bak\.\d+/);
    assert.equal(fs.statSync(res.backupPath).mode & 0o777, 0o600);
    assert.ok(res.configBackupPath && fs.existsSync(res.configBackupPath));
    assert.equal(fs.statSync(res.configBackupPath).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeCfg);

    for (const tbl of PRUNE_REPO_TABLES.filter((t) => t !== 'active_panes')) {
      assert.ok(res.deleted[tbl] >= 1, `expected deleted rows in ${tbl}`);
    }
    assert.equal(res.deleted.active_panes, 0);
    assert.equal(res.deleted.channel_cursors, 1);
    assert.equal(res.deleted.channel_messages, 1);
    assert.equal(res.deleted.channel_inbox, 6);
    assert.equal(res.deleted.kv_store, 11);
    assert.equal(res.deleted.distributed_locks, 1);

    // Verify idempotency: second --apply finds 0 orphans and creates no extra backup
    const secondProc = runBinRaw([
      'db',
      'prune-orphans',
      '--data-dir',
      dataDir,
      '--apply',
      '--backup-dir',
      backupDir,
    ]);
    assert.equal(secondProc.status, 0, secondProc.stderr);
    const secondRes = JSON.parse(secondProc.stdout);
    assert.equal(secondRes.applied, false);
    assert.equal(secondRes.totalDeleted, 0);
    assert.equal(secondRes.backupPath, null);

    // Immediately open DispatchDb -> Schema v7 -> v10 lossless migration succeeds!
    const db = new DispatchDb(dbPath, { configPath: cfgPath });
    try {
      assert.equal(db.getSchemaVersion(), 11);
      const alphaScope = 'github.com|ghacct:work|acme/alpha';
      const pausedScope = 'github.com|default|acme/paused';
      assert.equal(db.getRepoItem(alphaScope, 10)?.title, 'Managed Alpha');
      assert.equal(db.getRepoItem(pausedScope, 20)?.title, 'Managed Paused');
      assert.equal(db.listIssueDependencies({ scopeKey: alphaScope, issueNumber: 10 }).length, 1);
      assert.equal(db.getChannelCursor('sub:alpha:control', 'slack', 'C_ALPHA')?.cursor, '1700.1');
      assert.equal(db.listChannelInboxItems({ subscriptionId: 'sub:alpha:control' }).length, 1);
      assert.deepEqual(db.getKv('repo_local_paths', {}), { [alphaScope]: '/tmp/alpha' });
      assert.equal(db.getKv('pending_thread_anchors', []).length, 1);
      assert.equal(db.getKv('pending_thread_anchors', [])[0].fileId, 'F_KEEP');
    } finally {
      db.close();
    }
  } finally {
    closeSharedDb();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
});

test('Schema v8 pruning isolates dual-account same-slug scopes accurately without touching surviving scope', () => {
  const dataDir = makeTmpDir('gtd-prune-v8-');
  try {
    const dbPath = path.join(dataDir, 'dispatch.db');
    const cfgPath = path.join(dataDir, 'config.json');
    const scopeA = 'github.com|acct-a|acme/app';
    const scopeB = 'github.com|acct-b|acme/app';

    const cfg = createDefaultConfig();
    cfg.githubAccounts = [
      { id: 'acct-a', label: 'A', source: 'gh-cli', host: 'github.com', login: 'alice' },
      { id: 'acct-b', label: 'B', source: 'gh-cli', host: 'github.com', login: 'bob' },
    ];
    cfg.repos = [
      { id: `repo:${scopeA}`, scopeKey: scopeA, gitHost: 'github.com', accountId: 'acct-a', githubAccountId: 'acct-a', repo: 'acme/app', enabled: true },
    ];
    cfg.subscriptions = [
      { id: 'sub:a', scopeKey: scopeA, gitHost: 'github.com', accountId: 'acct-a', githubAccountId: 'acct-a', repo: 'acme/app', unit: 'Control', role: 'control', enabled: true },
    ];
    saveConfig(cfg, cfgPath);

    const db = new DispatchDb(dbPath, { configPath: cfgPath });
    const now = Date.now();
    db.upsertRepoSyncState({ scopeKey: scopeA, gitHost: 'github.com', accountId: 'acct-a', repo: 'acme/app' }, { etag: '"a"' }, now);
    db.upsertRepoSyncState({ scopeKey: scopeB, gitHost: 'github.com', accountId: 'acct-b', repo: 'acme/app' }, { etag: '"b"' }, now);
    db.upsertRepoItem({ scopeKey: scopeA, repo: 'acme/app', number: 1, kind: 'issue', title: 'Scope A' }, now);
    db.upsertRepoItem({ scopeKey: scopeB, repo: 'acme/app', number: 2, kind: 'issue', title: 'Scope B' }, now);
    db.upsertChannelCursor('sub:a', 'slack', 'CA', { scopeKey: scopeA, cursor: '1' }, now);
    db.upsertChannelCursor('sub:b', 'slack', 'CB', { scopeKey: scopeB, cursor: '2' }, now);
    db.setKv('repo_local_paths', { [scopeA]: '/tmp/a', [scopeB]: '/tmp/b' }, now);
    db.close();

    const dry = pruneOrphans({ dataDir, apply: false });
    assert.equal(dry.schemaVersion, 11);
    assert.deepEqual(dry.orphanRepos, [scopeB]);
    assert.deepEqual(dry.orphanSubscriptions, ['sub:b']);
    assert.equal(dry.tables.repo_items.orphanRows, 1);
    assert.equal(dry.tables.channel_cursors.orphanRows, 1);
    assert.equal(dry.tables.kv_store.orphanRows, 1);

    const applied = pruneOrphans({ dataDir, apply: true });
    assert.equal(applied.applied, true);
    assert.equal(applied.deleted.repo_items, 1);
    assert.equal(applied.deleted.channel_cursors, 1);
    assert.equal(applied.deleted.kv_store, 1);

    const verifyDb = new DispatchDb(dbPath, { configPath: cfgPath });
    try {
      assert.equal(verifyDb.getRepoItem(scopeA, 1)?.title, 'Scope A');
      assert.equal(verifyDb.getRepoItem(scopeB, 2), null);
      assert.equal(verifyDb.getChannelCursor('sub:a', 'slack', 'CA')?.cursor, '1');
      assert.equal(verifyDb.getChannelCursor('sub:b', 'slack', 'CB')?.cursor, '');
      assert.equal(
        verifyDb.conn.prepare("SELECT COUNT(*) AS c FROM channel_cursors WHERE subscription_id = 'sub:b'").get().c,
        0
      );
      assert.deepEqual(verifyDb.getKv('repo_local_paths', {}), { [scopeA]: '/tmp/a' });
    } finally {
      verifyDb.close();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AC-4: migration-v8 orphan error paths and docs align on fail-closed + db prune-orphans guidance', () => {
  const dir = makeTmpDir('gtd-mig-err-');
  try {
    const dbPath = path.join(dir, 'dispatch.db');
    const cfgPath = path.join(dir, 'config.json');
    seedManagedV7Config(cfgPath);

    // 1. Orphan subscription_id in channel_cursors includes db prune-orphans --dry-run
    const conn1 = new DatabaseSync(dbPath);
    initBaselineSchema(conn1);
    conn1.exec('PRAGMA user_version = 7');
    conn1
      .prepare('INSERT INTO channel_cursors (subscription_id, provider, channel_id) VALUES (?, ?, ?)')
      .run('sub:orphan:cursor', 'slack', 'C1');
    conn1.close();
    assert.throws(
      () => new DispatchDb(dbPath, { configPath: cfgPath }),
      /Orphan rows in "channel_cursors".*db prune-orphans --dry-run/i
    );
    fs.rmSync(dbPath, { force: true });

    // 2. Orphan subscriptionId in kv_store.pending_thread_anchors includes db prune-orphans --dry-run
    const conn2 = new DatabaseSync(dbPath);
    initBaselineSchema(conn2);
    conn2.exec('PRAGMA user_version = 7');
    conn2
      .prepare('INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run('pending_thread_anchors', JSON.stringify([{ fileId: 'F1', subscriptionId: 'sub:ghost', number: 1 }]), 1000);
    conn2.close();
    assert.throws(
      () => new DispatchDb(dbPath, { configPath: cfgPath }),
      /Orphan subscriptionId.*db prune-orphans --dry-run/i
    );

    // 3. Docs align with fail-closed contract
    const docText = fs.readFileSync(path.join(PROJECT_ROOT, 'docs', 'distributed-scope-architecture.md'), 'utf8');
    assert.equal(docText.includes('默认映射到 `github.com|default|<repoLower>`'), false);
    assert.equal(docText.includes('db prune-orphans --dry-run'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-1 & AC-3: nested dag_alert_dedup and pr_misplaced_work_alert_dedup buckets prune inner orphans cleanly before v7 -> v8 migration', () => {
  const dataDir = makeTmpDir('gtd-prune-nested-kv-');
  try {
    const dbPath = path.join(dataDir, 'dispatch.db');
    const cfgPath = path.join(dataDir, 'config.json');
    seedManagedV7Config(cfgPath);

    const conn = new DatabaseSync(dbPath);
    initBaselineSchema(conn);
    conn.exec('PRAGMA user_version = 7');
    const now = 1_760_000_000_000;
    const kvIns = conn.prepare('INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)');
    kvIns.run(
      'dag_alert_dedup',
      JSON.stringify({
        'acme/alpha': {
          'cycle:acme/alpha:10-11': now,
          'inflight:acme/alpha#10:acme/old-one#5': now,
          'cycle:acme/old-one:1-2': now,
          'inflight:acme/old-one#1:acme/alpha#10': now,
        },
        'acme/old-two': {
          'cycle:acme/old-two:3-4': now,
        },
      }),
      now
    );
    kvIns.run(
      'pr_misplaced_work_alert_dedup',
      JSON.stringify({
        'acme/alpha': {
          'pr_misplaced_stage:acme/alpha#12': now,
          'pr_misplaced_work:acme/old-one#9:deadbeef': now,
          'pr_misplaced_wake:acme/old-two#7:ev1:Worker-A:mention': now,
        },
      }),
      now
    );
    conn.close();

    // Before pruning, v8 migration fails closed and points to db prune-orphans --dry-run
    assert.throws(
      () => new DispatchDb(dbPath, { configPath: cfgPath }),
      /missing deterministic scopeKey mapping.*db prune-orphans --dry-run/i
    );

    const dry = pruneOrphans({ dataDir, apply: false });
    assert.equal(dry.schemaVersion, 7);
    assert.deepEqual(dry.orphanRepos, ['acme/old-one', 'acme/old-two']);
    assert.equal(dry.tables.kv_store.orphanRows, 5);

    const applied = pruneOrphans({ dataDir, apply: true });
    assert.equal(applied.applied, true);
    assert.equal(applied.deleted.kv_store, 5);

    // After pruning, v7 -> v10 migration succeeds and retains managed nested entries
    const db = new DispatchDb(dbPath, { configPath: cfgPath });
    try {
      assert.equal(db.getSchemaVersion(), 11);
      const alphaScope = 'github.com|ghacct:work|acme/alpha';
      assert.deepEqual(db.getKv('dag_alert_dedup', {}), {
        [alphaScope]: {
          [`cycle:${alphaScope}:10-11`]: now,
          [`inflight:${alphaScope}#10:acme/old-one#5`]: now,
        },
      });
      assert.deepEqual(db.getKv('pr_misplaced_work_alert_dedup', {}), {
        [alphaScope]: {
          [`pr_misplaced_stage:${alphaScope}#12`]: now,
        },
      });
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AC-1 & AC-3: GHE gitHost with :port and accountId with : in flat and nested alert dedup keys are never truncated or pruned when managed', () => {
  const dataDir = makeTmpDir('gtd-prune-ghe-port-');
  try {
    const dbPath = path.join(dataDir, 'dispatch.db');
    const cfgPath = path.join(dataDir, 'config.json');
    const managedPortScope = 'ghe.internal:8443|acct-a|acme/app';
    const managedColonAcctScope = 'ghe.internal:8443|ghacct:work|acme/app';
    const orphanPortScope = 'ghe.internal:8443|acct-b|acme/app';

    const cfg = createDefaultConfig();
    cfg.githubAccounts = [
      { id: 'acct-a', label: 'GHE A', source: 'token', host: 'ghe.internal:8443', login: 'alice' },
      { id: 'ghacct:work', label: 'GHE Work', source: 'token', host: 'ghe.internal:8443', login: 'bob' },
    ];
    cfg.repos = [
      {
        id: `repo:${managedPortScope}`,
        scopeKey: managedPortScope,
        gitHost: 'ghe.internal:8443',
        accountId: 'acct-a',
        githubAccountId: 'acct-a',
        repo: 'acme/app',
        enabled: true,
      },
      {
        id: `repo:${managedColonAcctScope}`,
        scopeKey: managedColonAcctScope,
        gitHost: 'ghe.internal:8443',
        accountId: 'ghacct:work',
        githubAccountId: 'ghacct:work',
        repo: 'acme/app',
        enabled: true,
      },
    ];
    saveConfig(cfg, cfgPath);

    const db = new DispatchDb(dbPath, { configPath: cfgPath });
    const now = 1_760_000_000_000;
    db.setKv(
      'dag_alert_dedup',
      {
        [`cycle:${managedPortScope}:1-2`]: now,
        [`inflight:${managedPortScope}#1`]: now,
        [`cycle:${managedColonAcctScope}:3-4`]: now,
        [managedPortScope]: {
          [`cycle:${managedPortScope}:10-11`]: now,
          [`inflight:${managedPortScope}#12:acme/other#9`]: now,
          [`cycle:${orphanPortScope}:99-100`]: now,
        },
        [`cycle:${orphanPortScope}:5-6`]: now,
      },
      now
    );
    db.setKv(
      'pr_misplaced_work_alert_dedup',
      {
        [`pr_misplaced_stage:${managedPortScope}#2`]: now,
        [`pr_misplaced_wake:${managedColonAcctScope}#3:ev1:Worker-A:mention`]: now,
        [`pr_misplaced_work:${orphanPortScope}#4:abc`]: now,
      },
      now
    );
    db.close();

    const dry = pruneOrphans({ dataDir, apply: false });
    assert.equal(dry.schemaVersion, 11);
    assert.deepEqual(dry.orphanRepos, [orphanPortScope]);
    assert.equal(dry.tables.kv_store.orphanRows, 3);

    const applied = pruneOrphans({ dataDir, apply: true });
    assert.equal(applied.applied, true);
    assert.equal(applied.deleted.kv_store, 3);

    const verifyDb = new DispatchDb(dbPath, { configPath: cfgPath });
    try {
      assert.deepEqual(verifyDb.getKv('dag_alert_dedup', {}), {
        [`cycle:${managedPortScope}:1-2`]: now,
        [`inflight:${managedPortScope}#1`]: now,
        [`cycle:${managedColonAcctScope}:3-4`]: now,
        [managedPortScope]: {
          [`cycle:${managedPortScope}:10-11`]: now,
          [`inflight:${managedPortScope}#12:acme/other#9`]: now,
        },
      });
      assert.deepEqual(verifyDb.getKv('pr_misplaced_work_alert_dedup', {}), {
        [`pr_misplaced_stage:${managedPortScope}#2`]: now,
        [`pr_misplaced_wake:${managedColonAcctScope}#3:ev1:Worker-A:mention`]: now,
      });
    } finally {
      verifyDb.close();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
