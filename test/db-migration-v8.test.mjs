import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { DispatchDb } from '../src/shared/db.mjs';
import { LATEST_SCHEMA_VERSION } from '../src/shared/db/migrations.mjs';
import { initBaselineSchema } from '../src/shared/db/schema.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { findConfiguredRepoSlug } from '../src/server/mcp-utils.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { REPO_KV_KEYS, getStagedConfigPath } from '../src/shared/db/migration-v8-context.mjs';
import { resolveConfiguredRepoScope, resolveLocalPathForRepo } from '../src/shared/operations/repos.mjs';
import { opStatus } from '../src/shared/operations/status.mjs';
import { opListTasks, opReadTask, opReleaseSlot, opReplyTask, opSyncNow } from '../src/shared/operations/tasks.mjs';
import { importFactoryConfig } from '../src/shared/workspace.mjs';
import { z } from 'zod';
import { registerTaskActions } from '../src/server/actions/task.mjs';
import { runTaskSyncSpec } from '../src/cli/spec-sync.mjs';
import {
  buildIsolatedEnv,
  createMockHostAdapter,
  installHostEnvIsolationHooks,
} from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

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
      assert.equal(LATEST_SCHEMA_VERSION, 12);
      assert.equal(uv, 12);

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
    const insertDep = conn.prepare(
      'INSERT INTO issue_dependencies (repo, issue_number, blocked_by_repo, blocked_by_number, synced_at) VALUES (?, ?, ?, ?, ?)'
    );
    insertDep.run('acme/alpha', 10, 'acme/upstream', 99, now);
    insertDep.run('acme/alpha', 20, 'acme/upstream', 99, now);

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

    // Seed ALL 10 repo-keyed KV entries with real nested production structures
    const setKvRaw = conn.prepare('INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)');
    setKvRaw.run('repo_local_paths', JSON.stringify({ 'acme/alpha': '/tmp/alpha' }), now);
    setKvRaw.run(
      'active_pane_owners',
      JSON.stringify({ 'acme/alpha:default': { repo: 'acme/alpha', paneId: 'default', unit: 'Worker-A' } }),
      now
    );
    setKvRaw.run('repo_dependency_warnings', JSON.stringify({ 'acme/alpha': { unsupported: true } }), now);
    setKvRaw.run('factory_config_sync', JSON.stringify({ 'acme/alpha': { lastImportedHash: 'abc' } }), now);
    setKvRaw.run(
      'github_identity_mismatches',
      JSON.stringify({
        'acme/alpha': {
          'factory_lease:acme/alpha#10:default:n1': {
            dedupKey: 'factory_lease:acme/alpha#10:default:n1',
            repo: 'acme/alpha',
            number: 10,
            actionType: 'factory_lease',
            expectedLogin: 'alice-work',
            actualLogin: 'other-bot',
            blocked: true,
          },
          '12:pr_author:pr:12:alice-work:other-bot': {
            dedupKey: '12:pr_author:pr:12:alice-work:other-bot',
            repo: 'acme/alpha',
            number: 12,
            actionType: 'pr_author',
            expectedLogin: 'alice-work',
            actualLogin: 'other-bot',
            blocked: true,
          },
        },
      }),
      now
    );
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
        'acme/alpha': {
          'cycle:acme/alpha:10-11': now,
          'inflight:acme/alpha#10:upstream#99': now,
        },
      }),
      now
    );
    setKvRaw.run(
      'pr_misplaced_work_alert_dedup',
      JSON.stringify({
        'acme/alpha': {
          'pr_misplaced_stage:acme/alpha#12': now,
          'pr_misplaced_wake:acme/alpha#12:c9:worker:rework': now,
        },
      }),
      now
    );

    const all18Tables = [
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
    ];
    const countsBefore = Object.fromEntries(
      all18Tables.map((t) => [t, Number(conn.prepare(`SELECT COUNT(*) AS cnt FROM ${t}`).get().cnt)])
    );
    conn.close();

    // Run v7 -> v8 upgrade
    const db = new DispatchDb(dbPath, { configPath: cfgPath, nowMs: 1_750_000_000_123 });
    try {
      const expectedAlphaScope = 'github.com|ghacct:work|acme/alpha';
      const expectedUpstreamScope = 'github.com|default|acme/upstream';

      const inspectConn = new DatabaseSync(dbPath);
      try {
        assert.equal(inspectConn.prepare('PRAGMA user_version').get().user_version, 12);
        assert.equal(inspectConn.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        for (const t of all18Tables) {
          const afterCnt = Number(inspectConn.prepare(`SELECT COUNT(*) AS cnt FROM ${t}`).get().cnt);
          const expectedCnt = t === 'kv_store' ? countsBefore[t] - 1 : countsBefore[t];
          assert.equal(afterCnt, expectedCnt, `row count parity mismatch on table ${t}`);
        }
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

      const deps10 = db.listIssueDependencies({ scopeKey: expectedAlphaScope, issueNumber: 10 });
      assert.equal(deps10.length, 1);
      assert.equal(deps10[0].blocked_by_scope_key, expectedUpstreamScope);
      assert.equal(db.listIssueDependencies({ scopeKey: expectedAlphaScope }).length, 2);

      const inboxRows = db.listChannelInboxItems({ subscriptionId: 'sub:alpha:control' });
      assert.equal(inboxRows.length, 1);
      assert.equal(inboxRows[0].scope_key, expectedAlphaScope);
      assert.equal(db.getChannelCursor('sub:alpha:control', 'slack', 'C1').scope_key, expectedAlphaScope);

      // Historical event/dedup key rewrites preserving ch:
      assert.ok(db.getDispatchByEventKey(`rule:sub:alpha:worker:${expectedAlphaScope}#10:e3`));
      assert.ok(db.getDispatchByEventKey(`wake:sub:alpha:worker:${expectedAlphaScope}#10:c1:worker:rework`));
      assert.ok(db.getDispatchByEventKey('ch:slack:sub:alpha:control:C1:1700.1'));

      // All 10 KV entries upgraded cleanly (including nested inner keys)
      assert.deepEqual(Object.keys(db.getKv('repo_local_paths', {})), [expectedAlphaScope]);
      assert.equal(db.getKv('active_pane_owners', null), null);
      assert.deepEqual(Object.keys(db.getKv('repo_dependency_warnings', {})), [expectedAlphaScope]);
      assert.deepEqual(Object.keys(db.getKv('factory_config_sync', {})), [expectedAlphaScope]);
      const mismatchesStore = db.getKv('github_identity_mismatches', {});
      assert.deepEqual(Object.keys(mismatchesStore), [expectedAlphaScope]);
      const alphaMismatchKeys = Object.keys(mismatchesStore[expectedAlphaScope]).sort();
      assert.deepEqual(alphaMismatchKeys, [
        '12:pr_author:pr:12:alice-work:other-bot',
        `factory_lease:${expectedAlphaScope}#10:default:n1`,
      ]);
      assert.equal(
        mismatchesStore[expectedAlphaScope][`factory_lease:${expectedAlphaScope}#10:default:n1`].dedupKey,
        `factory_lease:${expectedAlphaScope}#10:default:n1`
      );
      assert.equal(
        mismatchesStore[expectedAlphaScope][`factory_lease:${expectedAlphaScope}#10:default:n1`].scopeKey,
        expectedAlphaScope
      );
      assert.equal(Object.prototype.hasOwnProperty.call(mismatchesStore[expectedAlphaScope], 'scopeKey'), false);
      assert.deepEqual(Object.keys(db.getKv('github_project_sync_state', {})), [expectedAlphaScope]);
      assert.equal(db.getKv('conversation_repo_bindings', {})['conv-1'].scopeKey, expectedAlphaScope);
      assert.equal(db.getKv('pending_thread_anchors', [])[0].scopeKey, expectedAlphaScope);
      const dagDedup = db.getKv('dag_alert_dedup', {});
      assert.deepEqual(Object.keys(dagDedup), [expectedAlphaScope]);
      assert.deepEqual(Object.keys(dagDedup[expectedAlphaScope]).sort(), [
        `cycle:${expectedAlphaScope}:10-11`,
        `inflight:${expectedAlphaScope}#10:upstream#99`,
      ]);
      const prDedup = db.getKv('pr_misplaced_work_alert_dedup', {});
      assert.deepEqual(Object.keys(prDedup), [expectedAlphaScope]);
      assert.deepEqual(Object.keys(prDedup[expectedAlphaScope]).sort(), [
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

      // deleteRepoData removes only target scopeKey and outbound issue_dependencies + all 10 KV entries (preserving upstream)
      db.setKv('repo_dependency_warnings', { ...db.getKv('repo_dependency_warnings', {}), [expectedUpstreamScope]: { unsupported: true } }, now);
      db.setKv('factory_config_sync', { ...db.getKv('factory_config_sync', {}), [expectedUpstreamScope]: { lastImportedHash: 'up' } }, now);
      db.setKv('github_identity_mismatches', { ...db.getKv('github_identity_mismatches', {}), [expectedUpstreamScope]: { '1:x': { number: 1 } } }, now);
      db.setKv('github_project_sync_state', { ...db.getKv('github_project_sync_state', {}), [expectedUpstreamScope]: { cursor: 'u1' } }, now);

      db.upsertRepoItem({ scopeKey: expectedUpstreamScope, repo: 'acme/upstream', number: 99, kind: 'issue', title: 'Upstream' });
      db.replaceIssueDependencies(expectedUpstreamScope, 99, [
        { blocked_by_scope_key: expectedAlphaScope, blocked_by_repo: 'acme/alpha', blocked_by_number: 10 },
      ]);
      db.deleteRepoData(expectedAlphaScope, { subscriptionIds: ['sub:alpha:worker', 'sub:alpha:control'] });
      assert.equal(db.getRepoItem(expectedAlphaScope, 10), null);
      assert.equal(db.listIssueDependencies({ scopeKey: expectedAlphaScope, issueNumber: 10 }).length, 0);
      assert.equal(db.listIssueDependencies({ scopeKey: expectedAlphaScope, issueNumber: 20 }).length, 0);
      assert.equal(db.listIssueDependencies({ scopeKey: expectedUpstreamScope, issueNumber: 99 }).length, 1);
      for (const kvKey of ['repo_local_paths', 'dag_alert_dedup', 'pr_misplaced_work_alert_dedup']) {
        assert.deepEqual(db.getKv(kvKey, {}), {}, `${kvKey} must be emptied after deleteRepoData`);
      }
      assert.equal(db.getKv('active_pane_owners', null), null);
      assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM active_panes WHERE scope_key = ?').get(expectedAlphaScope).cnt, 0);
      for (const preservedKvKey of [
        'repo_dependency_warnings',
        'factory_config_sync',
        'github_identity_mismatches',
        'github_project_sync_state',
      ]) {
        assert.deepEqual(
          Object.keys(db.getKv(preservedKvKey, {})),
          [expectedUpstreamScope],
          `${preservedKvKey} must delete alpha while preserving upstream`
        );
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
      errorRe: /orphan.*channel_cursors/i,
    },
    {
      name: 'orphan subscription_id (with whitespace) in channel_inbox',
      seed: (conn, cfgPath) => {
        conn.prepare(
          'INSERT INTO channel_inbox (event_key, subscription_id, provider, channel_id, message_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run('ch:orphan:1', ' sub:orphan:inbox ', 'slack', 'C9', '1700.9', 'hi', 'pending', 1000, 1000);
        seedLegacyConfig(cfgPath);
      },
      openOpts: (cfgPath) => ({ configPath: cfgPath }),
      errorRe: /Orphan rows in "channel_inbox".*\(1 row\(s\)\)/i,
    },
    {
      name: 'orphan subscriptionId in pending_thread_anchors even without item.repo',
      seed: (conn, cfgPath) => {
        conn.prepare('INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)').run(
          'pending_thread_anchors',
          JSON.stringify([{ fileId: 'F1', subscriptionId: 'sub:ghost', number: 1 }]),
          1000
        );
        seedLegacyConfig(cfgPath);
      },
      openOpts: (cfgPath) => ({ configPath: cfgPath }),
      errorRe: /Orphan subscriptionId/i,
    },
    {
      name: 'pending_thread_anchors repo conflict with subscription repo',
      seed: (conn, cfgPath) => {
        conn.prepare('INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)').run(
          'pending_thread_anchors',
          JSON.stringify([{ fileId: 'F1', subscriptionId: 'sub:alpha:control', repo: 'acme/upstream', number: 1 }]),
          1000
        );
        seedLegacyConfig(cfgPath);
      },
      openOpts: (cfgPath) => ({ configPath: cfgPath }),
      errorRe: /conflicts with item repo/i,
    },
    {
      name: 'reserved "default" githubAccountId fails closed',
      seed: (conn, cfgPath) => {
        conn.prepare('INSERT INTO repos_sync_state (repo) VALUES (?)').run('acme/alpha');
        seedLegacyConfig(cfgPath, {
          repos: [{ id: 'r1', repo: 'acme/alpha', githubAccountId: 'Default', enabled: true }],
          subscriptions: [],
        });
      },
      openOpts: (cfgPath) => ({ configPath: cfgPath }),
      errorRe: /reserved/i,
    },
    {
      name: 'illegal pipe and middle-dot characters fail closed',
      seed: (conn, cfgPath) => {
        conn.prepare('INSERT INTO repos_sync_state (repo) VALUES (?)').run('acme/alpha');
        seedLegacyConfig(cfgPath, {
          repos: [{ id: 'r1', repo: 'acme/alpha', githubAccountId: 'acct|bad\u00b7id', enabled: true }],
          subscriptions: [],
        });
      },
      openOpts: (cfgPath) => ({ configPath: cfgPath }),
      errorRe: /forbidden/i,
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
      const leftoverBaks = fs.readdirSync(dir).filter((f) => f.includes('.v7.bak.'));
      if (tc.name.includes('missing config/mapping')) {
        assert.deepEqual(leftoverBaks, [], 'missing context must fail before writing .v7.bak');
      }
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

test('Schema v8 crash guards, wal_checkpoint busy guard, and state.mjs multi-account scopeKey projection hold', () => {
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

    // 4. state.mjs projects multi-account scopes independently by scopeKey without SCOPE_KEY_UI_UPGRADE_REQUIRED
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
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
      const uiState = runtime.buildUiState(memDb, multiAcctCfg, {});
      assert.deepEqual(uiState.configuredScopeKeys, [
        'github.com|ghacct:a|acme/app',
        'github.com|ghacct:b|acme/app',
      ]);
      assert.ok(uiState.syncStates['github.com|ghacct:a|acme/app']);
      assert.ok(uiState.syncStates['github.com|ghacct:b|acme/app']);
      assert.equal(uiState.syncStates['acme/app'], undefined);
      assert.ok(Array.isArray(uiState.agentStates['github.com|ghacct:a|acme/app']));
      assert.ok(Array.isArray(uiState.agentStates['github.com|ghacct:b|acme/app']));
      assert.ok(uiState.syncSummary['github.com|ghacct:a|acme/app']);
      assert.ok(uiState.syncSummary['github.com|ghacct:b|acme/app']);
    } finally {
      memDb.close();
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Schema v8 concurrent DispatchDb opens serialize cleanly across processes without .v8.staged race', async () => {
  const dir = makeTmpDir('gtd-mig-concurrent-');
  try {
    const dbPath = path.join(dir, 'dispatch.db');
    const cfgPath = path.join(dir, 'config.json');
    seedLegacyConfig(cfgPath);
    const conn = buildV7Database(dbPath);
    for (let i = 1; i <= 50; i += 1) {
      conn
        .prepare('INSERT INTO repo_items (repo, number, kind, title, state, updated_at_ms, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('acme/alpha', i, 'issue', `Issue ${i}`, 'open', 1000 + i, 1000 + i);
    }
    conn.close();

    const dbModuleUrl = pathToFileURL(path.resolve('src/shared/db.mjs')).href;
    const childCode = `
      import { DispatchDb } from ${JSON.stringify(dbModuleUrl)};
      const db = new DispatchDb(process.argv[1], { configPath: process.argv[2] });
      const uv = db.getSchemaVersion();
      const cnt = db.listRepoItems({ scopeKey: 'github.com|ghacct:work|acme/alpha', limit: 100 }).length;
      db.close();
      console.log(JSON.stringify({ uv, cnt }));
    `;
    const runChild = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, dbPath, cfgPath], {
          env: buildIsolatedEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d.toString(); });
        child.stderr.on('data', (d) => { stderr += d.toString(); });
        child.on('error', reject);
        child.on('exit', (code) => resolve({ code, stdout, stderr }));
      });

    const [r1, r2] = await Promise.all([runChild(), runChild()]);
    assert.equal(r1.code, 0, `child 1 failed: ${r1.stderr}`);
    assert.equal(r2.code, 0, `child 2 failed: ${r2.stderr}`);
    assert.equal(JSON.parse(r1.stdout.trim()).uv, 12);
    assert.equal(JSON.parse(r2.stdout.trim()).uv, 12);
    assert.equal(JSON.parse(r1.stdout.trim()).cnt, 50);
    assert.equal(JSON.parse(r2.stdout.trim()).cnt, 50);
    assert.equal(fs.existsSync(getStagedConfigPath(cfgPath)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Operations, CLI, and server helpers isolate scopes and fail closed on ambiguous bare repo', async () => {
  const dir = makeTmpDir('gtd-ops-scope-');
  const secretsPath = path.join(dir, 'secrets.json');
  fs.writeFileSync(secretsPath, '{}\n', 'utf8');
  const db = new DispatchDb(':memory:');
  try {
    const scopeA = 'github.com|acct-a|acme/app';
    const scopeB = 'github.com|acct-b|acme/app';
    const now = Date.now();

    db.upsertRepoSyncState({ scopeKey: scopeA, gitHost: 'github.com', accountId: 'acct-a', repo: 'acme/app' }, { etag: '"a"' }, now);
    db.upsertRepoSyncState({ scopeKey: scopeB, gitHost: 'github.com', accountId: 'acct-b', repo: 'acme/app' }, { etag: '"b"' }, now);
    db.upsertRepoItem({ scopeKey: scopeA, repo: 'acme/app', number: 1, kind: 'issue', title: 'Task A1', state: 'open' }, now);
    db.upsertRepoItem({ scopeKey: scopeB, repo: 'acme/app', number: 2, kind: 'issue', title: 'Task B2', state: 'open' }, now);
    db.acquireOccupancy({ memberId: 'm-a', subscriptionId: 'sub:a', scopeKey: scopeA, repo: 'acme/app', number: 1, slot: 'default', nowMs: now, ttlMs: 60_000 });
    db.acquireOccupancy({ memberId: 'm-b', subscriptionId: 'sub:b', scopeKey: scopeB, repo: 'acme/app', number: 2, slot: 'default', nowMs: now, ttlMs: 60_000 });
    db.claimDispatchEvent({ eventKey: 'rule:sub:a:1', subscriptionId: 'sub:a', scopeKey: scopeA, repo: 'acme/app', number: 1, nowMs: now });
    db.claimDispatchEvent({ eventKey: 'rule:sub:b:2', subscriptionId: 'sub:b', scopeKey: scopeB, repo: 'acme/app', number: 2, nowMs: now });
    db.updateDispatchStatus('rule:sub:a:1', 'sent', {}, now);
    db.updateDispatchStatus('rule:sub:b:2', 'queued_busy', {}, now);

    // 1. opStatus without repo must NOT leak unconfigured scopeB rows
    const singleCfg = createDefaultConfig();
    singleCfg.githubAccounts = [
      { id: 'acct-a', label: 'A', source: 'gh-cli', host: 'github.com', login: 'alice-a' },
      { id: 'acct-b', label: 'B', source: 'gh-cli', host: 'github.com', login: 'bob-b' },
    ];
    singleCfg.repos = [{ id: `repo:${scopeA}`, scopeKey: scopeA, gitHost: 'github.com', accountId: 'acct-a', githubAccountId: 'acct-a', repo: 'acme/app', enabled: true }];
    singleCfg.subscriptions = [{ id: 'sub:a', scopeKey: scopeA, repo: 'acme/app', unit: 'Worker-A', role: 'worker', enabled: true }];

    const execOk = async () => ({ stdout: 'alice-a\n', stderr: '' });
    const mockHostAdapter = createMockHostAdapter({ execFn: execOk });
    const statusEnv = buildIsolatedEnv();
    const globalStatus = await opStatus(db, singleCfg, {
      secretsPath,
      execFn: execOk,
      hostAdapter: mockHostAdapter,
      env: statusEnv,
    });
    assert.deepEqual(globalStatus.activeOccupancies.map((o) => o.scope_key), [scopeA]);
    assert.deepEqual(globalStatus.recentDispatches.map((l) => l.scope_key), [scopeA]);

    // 2. Dual-account same-slug config fails closed on bare repo across ops/helpers, succeeds with scopeKey
    const dualCfg = createDefaultConfig();
    dualCfg.githubAccounts = singleCfg.githubAccounts;
    dualCfg.repos = [
      ...singleCfg.repos,
      { id: `repo:${scopeB}`, scopeKey: scopeB, gitHost: 'github.com', accountId: 'acct-b', githubAccountId: 'acct-b', repo: 'acme/app', enabled: true },
    ];
    dualCfg.subscriptions = [
      ...singleCfg.subscriptions,
      { id: 'sub:b', scopeKey: scopeB, repo: 'acme/app', unit: 'Worker-B', role: 'worker', enabled: true },
    ];

    await assert.rejects(() => opStatus(db, dualCfg, { repo: 'acme/app', secretsPath, execFn: execOk, hostAdapter: mockHostAdapter, env: statusEnv }), /Ambiguous repository/i);
    const statusB = await opStatus(db, dualCfg, { repo: 'acme/app', scopeKey: scopeB, secretsPath, execFn: execOk, hostAdapter: mockHostAdapter, env: statusEnv });
    assert.equal(statusB.scopeKey, scopeB);
    assert.equal(statusB.syncState.etag, '"b"');
    assert.deepEqual(statusB.activeOccupancies.map((o) => o.scope_key), [scopeB]);
    assert.deepEqual(statusB.recentDispatches.map((l) => l.scope_key), [scopeB]);

    assert.throws(() => opListTasks(db, { repo: 'acme/app', cfg: dualCfg }), /Ambiguous repository/i);
    const listB = opListTasks(db, { repo: 'acme/app', scopeKey: scopeB, cfg: dualCfg });
    assert.deepEqual(listB.tasks.map((t) => t.number), [2]);

    await assert.rejects(() => opReadTask(db, { repo: 'acme/app', number: 2, cfg: dualCfg }), /Ambiguous repository/i);
    const readB = await opReadTask(db, { repo: 'acme/app', scopeKey: scopeB, number: 2, cfg: dualCfg });
    assert.equal(readB.item.scope_key, scopeB);

    assert.throws(() => opReleaseSlot(db, { repo: 'acme/app', cfg: dualCfg }), /Ambiguous repository/i);
    const relB = opReleaseSlot(db, { repo: 'acme/app', scopeKey: scopeB, cfg: dualCfg });
    assert.equal(relB.released, 1);
    assert.deepEqual(db.listActiveOccupancy({ nowMs: now }).map((o) => o.scope_key), [scopeA]);

    await assert.rejects(() => opSyncNow(db, dualCfg, { repo: 'acme/app' }), /Ambiguous repository/i);
    await assert.rejects(() => opReplyTask(db, { repo: 'acme/app', number: 2, body: 'hi', dryRun: true, cfg: dualCfg }), /Ambiguous repository/i);
    const replyDryB = await opReplyTask(db, { repo: 'acme/app', scopeKey: scopeB, number: 2, body: 'hi', dryRun: true, cfg: dualCfg });
    assert.equal(replyDryB.scopeKey, scopeB);
    assert.equal(replyDryB.accountId, 'acct-b');

    const specDryB = await runTaskSyncSpec(db, {
      repo: 'acme/app',
      number: 2,
      body: 'Spec body',
      dryRun: true,
      accountId: 'acct-b',
      cfg: dualCfg,
      secretsPath,
      execFn: async () => {
        const err = new Error('enoent');
        err.code = 'ENOENT';
        throw err;
      },
    });
    assert.equal(specDryB.accountId, 'acct-b');
    await assert.rejects(
      () => runTaskSyncSpec(db, { repo: 'acme/app', number: 2, body: 'Spec body', dryRun: true, cfg: dualCfg, secretsPath }),
      /Ambiguous repository/i
    );

    assert.throws(() => findConfiguredRepoSlug(dualCfg, 'acme/app'), /Ambiguous repository/i);
    assert.equal(findConfiguredRepoSlug(dualCfg, scopeB), 'acme/app');
    await assert.rejects(() => resolveLocalPathForRepo(db, dualCfg, 'acme/app'), /Ambiguous repository/i);

    // 3. Round 2 regression: resolveConfiguredRepoScope rejects conflicting repo / accountId / gitHost / scopeKey with subscriptionId
    assert.throws(
      () => resolveConfiguredRepoScope(dualCfg, { subscriptionId: 'sub:a', repo: 'acme/other' }),
      /conflicts/i
    );
    assert.throws(
      () => resolveConfiguredRepoScope(dualCfg, { subscriptionId: 'sub:a', repo: scopeB }),
      /conflicts/i
    );
    assert.throws(
      () => resolveConfiguredRepoScope(dualCfg, { subscriptionId: 'sub:a', accountId: 'acct-b' }),
      /conflicts/i
    );
    assert.throws(
      () => resolveConfiguredRepoScope(dualCfg, { subscriptionId: 'sub:a', gitHost: 'ghe.example.com' }),
      /conflicts/i
    );
    assert.throws(
      () => resolveConfiguredRepoScope(dualCfg, { subscriptionId: 'sub:a', scopeKey: scopeB }),
      /conflicts/i
    );
    const matchingSubScope = resolveConfiguredRepoScope(dualCfg, {
      subscriptionId: 'sub:a',
      repo: 'acme/app',
      accountId: 'acct-a',
      gitHost: 'github.com',
      scopeKey: scopeA,
    });
    assert.equal(matchingSubScope.scopeKey, scopeA);

    // 4. Round 2 regression: opListTasks with non-empty unconfigured cfg still triggers DB ambiguity check & finds single unconfigured scope
    const emptyCfg = createDefaultConfig();
    assert.throws(() => opListTasks(db, { repo: 'acme/app', cfg: emptyCfg }), /Ambiguous repository/i);
    const scopeSolo = 'github.com|acct-c|acme/solo';
    db.upsertRepoItem({ scopeKey: scopeSolo, repo: 'acme/solo', number: 9, kind: 'issue', title: 'Solo Task', state: 'open' }, now);
    const soloList = opListTasks(db, { repo: 'acme/solo', cfg: emptyCfg });
    assert.deepEqual(soloList.tasks.map((t) => t.number), [9]);
    const subOnlyCfg = createDefaultConfig();
    subOnlyCfg.subscriptions = [{ id: 'sub:solo', scopeKey: scopeSolo, repo: 'acme/solo', unit: 'Worker', role: 'worker', enabled: true }];
    assert.deepEqual(opListTasks(db, { repo: 'acme/solo', cfg: subOnlyCfg }).tasks.map((t) => t.number), [9]);

    // 5. Round 2 regression: opStatus preserves queuedBusy: true for scopeB even with >120 newer sent logs and >200 other-scope queued_busy logs
    db.upsertRepoItem(
      { scopeKey: scopeB, repo: 'acme/app', number: 2, kind: 'issue', title: 'Task B2', state: 'open', labels_json: '["stage:work"]' },
      now
    );
    dualCfg.subscriptions[1].rules = { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [] };
    for (let i = 1; i <= 125; i += 1) {
      const k = `rule:sub:b:10${i}`;
      db.claimDispatchEvent({ eventKey: k, subscriptionId: 'sub:b', scopeKey: scopeB, repo: 'acme/app', number: 100 + i, nowMs: now + i });
      db.updateDispatchStatus(k, 'sent', {}, now + i);
    }
    for (let i = 1; i <= 205; i += 1) {
      const k = `rule:sub:a:qb:${i}`;
      db.claimDispatchEvent({ eventKey: k, subscriptionId: 'sub:a', scopeKey: scopeA, repo: 'acme/app', number: 1000 + i, nowMs: now - 5000 + i });
      db.updateDispatchStatus(k, 'queued_busy', {}, now - 5000 + i);
    }
    assert.equal(db.listQueuedBusyDispatches('', 200, scopeB).length, 1);
    const statusBAfterManyLogs = await opStatus(db, dualCfg, { scopeKey: scopeB, secretsPath, execFn: execOk, hostAdapter: mockHostAdapter, env: statusEnv });
    const pendingB2 = statusBAfterManyLogs.agentStates[0]?.pendingTasks?.find((t) => t.number === 2);
    assert.equal(pendingB2?.queuedBusy, true, 'opStatus must preserve queuedBusy: true past 120 dispatch logs');

    // 6. Cleanup regression: importFactoryConfig fails closed on bare dual-account repo and preserves target scope properties with scopeKey
    const factoryJson = {
      version: '3.0.0',
      repo: 'acme/app',
      units: { control: { id: 'Control', github: 'bob-b' } },
    };
    const dualImportCfg = {
      ...dualCfg,
      repos: [
        { ...dualCfg.repos[0], alias: 'Alias-A', localPath: '/tmp/app-a' },
        { ...dualCfg.repos[1], alias: 'Alias-B', localPath: '/tmp/app-b' },
      ],
    };
    await assert.rejects(
      () => importFactoryConfig(dualImportCfg, { repo: 'acme/app', dryRun: true, execFn: async () => ({ stdout: JSON.stringify(factoryJson), stderr: '' }) }),
      /Ambiguous repository/i
    );
    const dryImportB = await importFactoryConfig(dualImportCfg, {
      repo: 'acme/app',
      scopeKey: scopeB,
      dryRun: true,
      execFn: async () => ({ stdout: JSON.stringify(factoryJson), stderr: '' }),
    });
    assert.equal(dryImportB.repo.scopeKey, scopeB);
    assert.equal(dryImportB.repo.alias, 'Alias-B');
    assert.equal(dryImportB.repo.localPath, '/tmp/app-b');

    // 7. Cleanup regression: registerTaskActions schemas preserve scopeKey for ui_sync_now & ui_read_task
    const registeredSchemas = new Map();
    registerTaskActions(
      (name, def) => {
        registeredSchemas.set(name, z.object(def.inputSchema || {}));
      },
      { stateRuntime: {} }
    );
    assert.deepEqual(
      registeredSchemas.get('ui_sync_now').parse({ scopeKey: scopeB }),
      { scopeKey: scopeB }
    );
    assert.deepEqual(
      registeredSchemas.get('ui_read_task').parse({ repo: 'acme/app', scopeKey: scopeB, number: 2 }),
      { repo: 'acme/app', scopeKey: scopeB, number: 2 }
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
