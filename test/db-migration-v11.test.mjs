import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import {
  DispatchDb,
  LATEST_SCHEMA_VERSION,
  PANE_CLAIM_TTL_MS,
  PANE_OWNER_TTL_MS,
  readUserVersion,
} from '../src/shared/db.mjs';
import { migrateToSchemaV9 } from '../src/shared/db/migration-v9.mjs';
import { pruneOrphans } from '../src/shared/db/prune-orphans.mjs';
import { initBaselineSchema, initV8Schema } from '../src/shared/db/schema.mjs';
import { collectProtectedSessionIds } from '../src/shared/operations/session.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCOPE_A = 'github.com|acct-a|acme/app';
const SCOPE_A2 = 'github.com|acct-b|acme/app';
const SCOPE_B = 'github.com|acct-a|acme/other';
const HOST_RUNTIMES_DDL = `CREATE TABLE IF NOT EXISTS host_runtimes (
  node_id TEXT NOT NULL, host_id TEXT NOT NULL, display_name TEXT DEFAULT '',
  dispatch_transport TEXT DEFAULT '', ui_surface TEXT DEFAULT '', sidecar_control TEXT DEFAULT '',
  pid INTEGER DEFAULT 0, runtime_available INTEGER DEFAULT 1, capabilities_json TEXT DEFAULT '{}',
  last_heartbeat_at INTEGER NOT NULL, ttl_ms INTEGER NOT NULL DEFAULT 90000,
  status TEXT NOT NULL DEFAULT 'online', PRIMARY KEY (node_id, host_id)
);`;

function makeTmpDir(prefix = 'gtd-db-v11-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const listTables = (conn) =>
  conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);

const tableInfoMap = (conn, tableName) =>
  new Map(conn.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => [c.name, c]));

function listIndexColumns(conn, tableName, indexName) {
  const exists = conn.prepare(`PRAGMA index_list(${tableName})`).all().some((i) => i.name === indexName);
  if (!exists) return null;
  return conn.prepare(`PRAGMA index_info(${indexName})`).all().sort((a, b) => a.seqno - b.seqno).map((c) => c.name);
}

const lineCount = (relPath) =>
  fs.readFileSync(path.join(WORKTREE_ROOT, relPath), 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).length;

function seedV7Config(cfgPath, repoSlug = 'acme/alpha') {
  const cfg = {
    version: 3,
    dispatchEnabled: true,
    githubAccounts: [],
    repos: [{ id: `repo:${repoSlug}`, repo: repoSlug, alias: 'alpha', localPath: '/tmp/alpha', enabled: true }],
    subscriptions: [{ id: 'sub:alpha:control', repo: repoSlug, unit: 'Control', role: 'control', enabled: true }],
  };
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
}

function seedV8Raw(dbPath, { kvRaw = null, withCluster = false, centerNodeId = '', version = 8 } = {}) {
  const conn = new DatabaseSync(dbPath);
  try {
    initV8Schema(conn);
    if (withCluster) {
      migrateToSchemaV9(conn);
      if (centerNodeId) {
        conn
          .prepare(
            `INSERT INTO cluster_state (id, cluster_id, center_node_id, control_epoch, cluster_salt, salt_epoch, created_at, updated_at)
             VALUES (1, 'cluster-v11', ?, 1, '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 1, 1000, 1000)`
          )
          .run(centerNodeId);
      }
    }
    if (version >= 10) {
      conn.exec(HOST_RUNTIMES_DDL);
      conn
        .prepare(
          `INSERT INTO host_runtimes (node_id, host_id, display_name, last_heartbeat_at, ttl_ms, status)
           VALUES (?, 'host-keep', 'Keep Host', ?, 90000, 'online')`
        )
        .run(centerNodeId || 'node:v10', Date.now());
    }
    if (kvRaw !== null) {
      conn.prepare('INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)').run('active_pane_owners', kvRaw, Date.now());
    }
    conn.exec(`PRAGMA user_version = ${version}`);
  } finally {
    conn.close();
  }
}

function seedPendingDispatch(
  db,
  {
    eventKey,
    scopeKey = SCOPE_A,
    subscriptionId = 'sub:a:pane',
    number = 101,
    unit = 'Control',
    slot = 'default',
    routeMode = 'active-pane',
    targetNodeId = '',
    targetHostId = '',
    nowMs = Date.now(),
  }
) {
  const ok = db.claimDispatchEvent({
    eventKey, subscriptionId, scopeKey, number, unit, slot, routeMode,
    targetNodeId, targetHostId, ruleReason: 'stage_enter', modelRequested: 'pro',
    promptPreview: `preview:${eventKey}`, nowMs,
  });
  assert.equal(ok, true, `expected claimDispatchEvent to succeed for ${eventKey}`);
  db.updateDispatchStatus(eventKey, 'pending_pane', { detail: 'waiting_pane' }, nowMs);
}

test('Schema v11: fresh empty DB creates active_panes, target/claimed columns, indexes, and preserves PANE_OWNER_TTL_MS', () => {
  const { dir, cleanup } = makeTmpDir('gtd-v11-fresh-');
  try {
    assert.equal(PANE_OWNER_TTL_MS, 90_000);
    assert.equal(LATEST_SCHEMA_VERSION, 11);
    const db = new DispatchDb(path.join(dir, 'fresh.db'));
    try {
      assert.equal(db.getSchemaVersion(), 11);
      assert.equal(db.conn.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(listTables(db.conn).includes('active_panes'), true, 'missing active_panes table');

      const apCols = tableInfoMap(db.conn, 'active_panes');
      assert.deepEqual([...apCols.keys()], ['scope_key', 'node_id', 'host_id', 'pane_id', 'conversation_id', 'updated_at', 'ttl_ms']);
      assert.equal(apCols.has('git_host'), false);
      assert.equal(apCols.has('account_id'), false);
      assert.equal(String(apCols.get('ttl_ms').dflt_value), '90000');
      assert.deepEqual(
        [...apCols.values()].filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name),
        ['scope_key', 'node_id', 'host_id', 'pane_id']
      );
      assert.deepEqual(listIndexColumns(db.conn, 'active_panes', 'idx_active_panes_node_host'), ['node_id', 'host_id', 'scope_key', 'updated_at']);

      const dlCols = tableInfoMap(db.conn, 'dispatch_log');
      for (const col of ['target_node_id', 'target_host_id', 'claimed_node_id', 'claimed_host_id']) {
        assert.equal(dlCols.has(col), true, `dispatch_log missing ${col}`);
        assert.equal(dlCols.get(col).notnull, 1, `dispatch_log.${col} must be NOT NULL`);
        assert.equal(String(dlCols.get(col).dflt_value), "''");
      }
      assert.deepEqual(listIndexColumns(db.conn, 'dispatch_log', 'idx_dispatch_log_pending_target'), [
        'target_node_id', 'target_host_id', 'scope_key', 'status', 'created_at',
      ]);

      const occCols = tableInfoMap(db.conn, 'worker_occupancy');
      for (const col of ['target_node_id', 'target_host_id']) {
        assert.equal(occCols.has(col), true, `worker_occupancy missing ${col}`);
        assert.equal(occCols.get(col).notnull, 1, `worker_occupancy.${col} must be NOT NULL`);
        assert.equal(String(occCols.get(col).dflt_value), "''");
      }
    } finally {
      db.close();
    }
  } finally {
    cleanup();
  }
});

test('Schema v11: upgrades from v7, v8, v9, and synthetic v10 atomically migrate active_pane_owners and delete KV key', () => {
  const { dir, cleanup } = makeTmpDir('gtd-v11-paths-');
  const nowMs = Date.now();
  const centerNode = 'node:aaaa1111bbbb2222';
  try {
    // v7 -> v11
    const v7Dir = path.join(dir, 'v7');
    fs.mkdirSync(v7Dir, { mode: 0o700 });
    const v7DbPath = path.join(v7Dir, 'dispatch.db');
    const v7CfgPath = path.join(v7Dir, 'config.json');
    seedV7Config(v7CfgPath, 'acme/alpha');
    const v7Conn = new DatabaseSync(v7DbPath);
    initBaselineSchema(v7Conn);
    v7Conn
      .prepare('INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run('active_pane_owners', JSON.stringify({
        'acme/alpha:p-v7': { repo: 'acme/alpha', paneId: 'p-v7', conversationId: 'conv-v7', updatedAt: nowMs - 1000 },
      }), nowMs);
    v7Conn.exec('PRAGMA user_version = 7');
    v7Conn.close();
    const db7 = new DispatchDb(v7DbPath, { configPath: v7CfgPath, nowMs });
    try {
      assert.equal(db7.getSchemaVersion(), 11);
      assert.equal(db7.conn.prepare("SELECT COUNT(*) AS cnt FROM kv_store WHERE key = 'active_pane_owners'").get().cnt, 0);
      const rows = db7.conn.prepare('SELECT * FROM active_panes').all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].scope_key, 'github.com|default|acme/alpha');
      assert.equal(rows[0].pane_id, 'p-v7');
      assert.equal(rows[0].node_id, '');
      assert.equal(rows[0].host_id, '');
    } finally {
      db7.close();
    }

    // v8 -> v11, v9 -> v11, synthetic v10 -> v11
    const cases = [
      { name: 'v8', version: 8, withCluster: false, expectedNode: '', paneId: 'p-v8' },
      { name: 'v9', version: 9, withCluster: true, expectedNode: centerNode, paneId: 'p-v9' },
      { name: 'v10', version: 10, withCluster: true, expectedNode: centerNode, paneId: 'p-v10' },
    ];
    for (const tc of cases) {
      const p = path.join(dir, `${tc.name}.db`);
      seedV8Raw(p, {
        version: tc.version,
        withCluster: tc.withCluster,
        centerNodeId: tc.withCluster ? centerNode : '',
        kvRaw: JSON.stringify({
          [`${SCOPE_A}:${tc.paneId}`]: { scopeKey: SCOPE_A, paneId: tc.paneId, conversationId: `conv-${tc.name}`, updatedAt: nowMs - 1000 },
        }),
      });
      const db = new DispatchDb(p, { nowMs });
      try {
        assert.equal(db.getSchemaVersion(), 11, `${tc.name} -> 11`);
        assert.equal(db.conn.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        assert.equal(db.conn.prepare("SELECT COUNT(*) AS cnt FROM kv_store WHERE key = 'active_pane_owners'").get().cnt, 0);
        if (tc.version >= 10) {
          assert.equal(db.conn.prepare("SELECT COUNT(*) AS cnt FROM host_runtimes WHERE host_id = 'host-keep'").get().cnt, 1);
        }
        const row = db.conn.prepare('SELECT * FROM active_panes WHERE pane_id = ?').get(tc.paneId);
        assert.equal(row?.node_id, tc.expectedNode);
        assert.equal(row?.host_id, '');
        assert.equal(row?.conversation_id, `conv-${tc.name}`);
      } finally {
        db.close();
      }
    }
  } finally {
    cleanup();
  }
});

test('Schema v11 migration: skips corrupt/non-object/invalid/expired entries, keeps newest duplicate, and works without cluster_state', async (t) => {
  const { dir, cleanup } = makeTmpDir('gtd-v11-dirty-');
  const nowMs = Date.now();
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.map(String).join(' ')));
  try {
    const mixedPath = path.join(dir, 'mixed.db');
    seedV8Raw(mixedPath, {
      version: 9,
      withCluster: true,
      centerNodeId: 'node:1111222233334444',
      kvRaw: JSON.stringify({
        'a-newer': { scopeKey: SCOPE_A, paneId: 'p-dup', conversationId: 'conv-newer', updatedAt: nowMs - 5_000 },
        'z-older': { scopeKey: SCOPE_A, paneId: 'p-dup', conversationId: 'conv-older', updatedAt: nowMs - 20_000 },
        badScope: { scopeKey: 'not-a-valid-scope', paneId: 'p-bad', conversationId: 'c', updatedAt: nowMs - 1_000 },
        emptyPane: { scopeKey: SCOPE_A, paneId: '   ', conversationId: 'c', updatedAt: nowMs - 1_000 },
        expiredExact: { scopeKey: SCOPE_B, paneId: 'p-exp', conversationId: 'c', updatedAt: nowMs - PANE_OWNER_TTL_MS },
        notObj: 'invalid-string-entry',
      }),
    });
    const dbMixed = new DispatchDb(mixedPath, { nowMs });
    try {
      assert.equal(dbMixed.getSchemaVersion(), 11);
      assert.equal(dbMixed.conn.prepare("SELECT COUNT(*) AS cnt FROM kv_store WHERE key = 'active_pane_owners'").get().cnt, 0);
      const rows = dbMixed.conn.prepare('SELECT * FROM active_panes').all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].pane_id, 'p-dup');
      assert.equal(rows[0].conversation_id, 'conv-newer');
      assert.equal(rows[0].node_id, 'node:1111222233334444');
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /4/);
      assert.match(warnings[0], /1/);
      assert.equal(warnings[0].includes('conv-'), false);
      assert.equal(warnings[0].includes('invalid-string-entry'), false);
    } finally {
      dbMixed.close();
    }

    for (const [label, raw] of [['corrupt', '{bad-json'], ['array', '[1,2,3]']]) {
      warnings.length = 0;
      const p = path.join(dir, `${label}.db`);
      seedV8Raw(p, { version: 9, withCluster: true, centerNodeId: 'node:abcd', kvRaw: raw });
      const db = new DispatchDb(p, { nowMs });
      try {
        assert.equal(db.getSchemaVersion(), 11);
        assert.equal(db.conn.prepare("SELECT COUNT(*) AS cnt FROM kv_store WHERE key = 'active_pane_owners'").get().cnt, 0);
        assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM active_panes').get().cnt, 0);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /skipped 1/i);
        assert.equal(warnings[0].includes('bad-json'), false);
      } finally {
        db.close();
      }
    }

    const { migrateToSchemaV11 } = await import('../src/shared/db/migration-v11.mjs');
    warnings.length = 0;
    const noClusterPath = path.join(dir, 'no-cluster.db');
    seedV8Raw(noClusterPath, {
      version: 8,
      withCluster: false,
      kvRaw: JSON.stringify({
        [`${SCOPE_A}:p-nc`]: { scopeKey: SCOPE_A, paneId: 'p-nc', conversationId: 'conv-nc', updatedAt: nowMs - 1_000 },
      }),
    });
    const conn = new DatabaseSync(noClusterPath);
    try {
      const migRes = migrateToSchemaV11(conn, { nowMs });
      assert.deepEqual(migRes, { migrated: 1, skipped: 0 });
      assert.equal(warnings.length, 0, 'skipped === 0 must not emit console.warn');
      conn.exec('PRAGMA user_version = 11');
      assert.equal(readUserVersion(conn), 11);
      assert.equal(conn.prepare("SELECT COUNT(*) AS cnt FROM kv_store WHERE key = 'active_pane_owners'").get().cnt, 0);
      const row = conn.prepare('SELECT * FROM active_panes WHERE pane_id = ?').get('p-nc');
      assert.equal(row?.node_id, '');
      assert.equal(row?.host_id, '');
    } finally {
      conn.close();
    }
  } finally {
    cleanup();
  }
});

test('coordination & session: active_panes zero dual-write, node/host matching, TTL boundary, and collectProtectedSessionIds', () => {
  const { dir, cleanup } = makeTmpDir('gtd-v11-coord-');
  const nowMs = 1_760_000_000_000;
  try {
    const db = new DispatchDb(path.join(dir, 'coord.db'));
    try {
      assert.equal(typeof db.listLiveActivePanes, 'function', 'DispatchDb.listLiveActivePanes must exist');
      db.registerActivePaneOwner(SCOPE_A, 'pane-live', { nodeId: 'node:a', hostId: 'host-1', conversationId: 'conv-live', nowMs });
      db.registerActivePaneOwner(SCOPE_A, 'pane-legacy', { nodeId: 'node:a', hostId: '', conversationId: 'conv-legacy', nowMs });
      db.registerActivePaneOwner(SCOPE_B, 'pane-exp', { nodeId: 'node:b', hostId: 'host-2', conversationId: 'conv-exp', ttlMs: 30_000, nowMs });
      assert.equal(
        db.conn.prepare("SELECT COUNT(*) AS cnt FROM kv_store WHERE key = 'active_pane_owners'").get().cnt,
        0,
        'registerActivePaneOwner must not dual-write kv_store'
      );

      assert.equal(db.hasLiveActivePaneOwner(SCOPE_A, nowMs + 1_000), true);
      assert.equal(db.hasLiveActivePaneOwner(SCOPE_A, nowMs + 1_000, { nodeId: 'node:a', hostId: 'host-1' }), true);
      assert.equal(db.hasLiveActivePaneOwner(SCOPE_A, nowMs + 1_000, { nodeId: 'node:other', hostId: 'host-1' }), false);
      assert.equal(db.hasLiveActivePaneOwner(SCOPE_A, nowMs + 1_000, { nodeId: 'node:a', hostId: 'host-9' }), true);
      db.conn.prepare("DELETE FROM active_panes WHERE pane_id = 'pane-legacy'").run();
      assert.equal(db.hasLiveActivePaneOwner(SCOPE_A, nowMs + 1_000, { nodeId: 'node:a', hostId: 'host-9' }), false);

      assert.equal(db.hasLiveActivePaneOwner(SCOPE_B, nowMs + 29_999), true);
      assert.equal(db.hasLiveActivePaneOwner(SCOPE_B, nowMs + 30_000), false);

      const live = db.listLiveActivePanes({ scopeKey: SCOPE_A, nodeId: 'node:a', hostId: 'host-1', nowMs: nowMs + 1_000 });
      assert.equal(live.length, 1);
      assert.equal(live[0].pane_id ?? live[0].paneId, 'pane-live');
      assert.equal(live[0].conversation_id ?? live[0].conversationId, 'conv-live');

      db.setKv('active_pane_owners', { [`${SCOPE_A}:kv-only`]: { scopeKey: SCOPE_A, conversationId: 'conv-kv-stale', updatedAt: nowMs } }, nowMs);
      const protectedIds = collectProtectedSessionIds(db, { subscriptions: [] }, { nowMs: nowMs + 40_000 });
      assert.equal(protectedIds.has('conv-live'), true);
      assert.equal(protectedIds.has('conv-exp'), false);
      assert.equal(protectedIds.has('conv-kv-stale'), false);

      db.registerActivePaneOwner(SCOPE_A, 'pane-trigger-prune', { nodeId: 'node:a', hostId: 'host-1', conversationId: 'conv-new', nowMs: nowMs + 40_000 });
      assert.equal(db.conn.prepare("SELECT COUNT(*) AS cnt FROM active_panes WHERE pane_id = 'pane-exp'").get().cnt, 0);
    } finally {
      db.close();
    }
  } finally {
    cleanup();
  }
});

test('pane-dispatch: exact (scope, target_node_id, target_host_id), wildcard isControlLocal gate, and routeModes filter', () => {
  const { dir, cleanup } = makeTmpDir('gtd-v11-claim-');
  const nowMs = 1_760_000_100_000;
  try {
    const db = new DispatchDb(path.join(dir, 'claim.db'));
    try {
      seedPendingDispatch(db, { eventKey: 'evt-wild', routeMode: 'active-pane', nowMs });
      seedPendingDispatch(db, { eventKey: 'evt-a1-pane', routeMode: 'active-pane', targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: nowMs + 1 });
      seedPendingDispatch(db, { eventKey: 'evt-a2-cli', routeMode: 'cli-session', targetNodeId: 'node:a', targetHostId: 'host-2', nowMs: nowMs + 2 });
      seedPendingDispatch(db, { eventKey: 'evt-b1-pane', routeMode: 'active-pane', targetNodeId: 'node:b', targetHostId: 'host-1', nowMs: nowMs + 3 });
      seedPendingDispatch(db, { eventKey: 'evt-scope-b', scopeKey: SCOPE_B, routeMode: 'active-pane', targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: nowMs + 4 });

      db.acquireOccupancy({ memberId: 'm1', subscriptionId: 'sub:a:pane', scopeKey: SCOPE_A, number: 101, slot: 'default', targetNodeId: 'node:a', targetHostId: 'host-1', nowMs });
      const occ = db.conn.prepare('SELECT target_node_id, target_host_id FROM worker_occupancy LIMIT 1').get();
      assert.equal(occ.target_node_id, 'node:a');
      assert.equal(occ.target_host_id, 'host-1');

      assert.equal(db.countPendingPaneDispatches(), 5);
      assert.equal(db.countPendingPaneDispatches({ scopeKey: SCOPE_A, targetNodeId: 'node:a', targetHostId: 'host-1', isControlLocal: false }), 1);
      assert.equal(db.countPendingPaneDispatches({ scopeKey: SCOPE_A, targetNodeId: 'node:ctrl', targetHostId: 'host-ctrl', isControlLocal: true }), 1);

      assert.equal(db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-r', targetNodeId: 'node:remote', targetHostId: 'host-r', isControlLocal: false, nowMs: nowMs + 10 }), null);
      assert.equal(db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-a2', targetNodeId: 'node:a', targetHostId: 'host-2', routeModes: ['active-pane'], nowMs: nowMs + 11 }), null);

      const claimedCli = db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-a2', targetNodeId: 'node:a', targetHostId: 'host-2', routeModes: ['cli-session'], nowMs: nowMs + 12 });
      assert.equal(claimedCli?.event_key, 'evt-a2-cli');
      assert.equal(claimedCli?.claimed_node_id, 'node:a');
      assert.equal(claimedCli?.claimed_host_id, 'host-2');

      const listedA1 = db.listPendingPaneDispatches({ scopeKey: SCOPE_A, targetNodeId: 'node:a', targetHostId: 'host-1', routeModes: ['active-pane'], nowMs: nowMs + 13 });
      assert.deepEqual(listedA1.map((r) => r.event_key), ['evt-a1-pane']);
      const claimedA1 = db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-a1', targetNodeId: 'node:a', targetHostId: 'host-1', routeModes: ['active-pane'], nowMs: nowMs + 13 });
      assert.equal(claimedA1?.event_key, 'evt-a1-pane');
      assert.equal(claimedA1?.claimed_node_id, 'node:a');
      assert.equal(claimedA1?.claimed_host_id, 'host-1');

      const claimedWild = db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-ctrl', targetNodeId: 'node:ctrl', targetHostId: 'host-ctrl', isControlLocal: true, nowMs: nowMs + 14 });
      assert.equal(claimedWild?.event_key, 'evt-wild');
      assert.equal(db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-ctrl', targetNodeId: 'node:ctrl', targetHostId: 'host-ctrl', isControlLocal: true, nowMs: nowMs + 15 }), null);

      db.updateDispatchStatus('evt-wild', 'pending_pane', { claimedNodeId: '', claimedHostId: '', targetConversationId: '', deliveryId: '' }, nowMs + 16);
      const resetWild = db.getDispatchByEventKey('evt-wild');
      assert.equal(resetWild.claimed_node_id, '');
      assert.equal(resetWild.claimed_host_id, '');
    } finally {
      db.close();
    }
  } finally {
    cleanup();
  }
});

test('settlePendingPaneDispatch: fail-closed anti-spoofing, deliveryId guard, explicit status, and late ACK immunity', () => {
  const { dir, cleanup } = makeTmpDir('gtd-v11-settle-');
  const nowMs = 1_760_000_200_000;
  try {
    const db = new DispatchDb(path.join(dir, 'settle.db'));
    try {
      seedPendingDispatch(db, { eventKey: 'evt-ack', targetNodeId: 'node:a', targetHostId: 'host-1', nowMs });
      const claim = db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-owner', targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: nowMs + 10 });
      assert.ok(claim?.delivery_id);

      const rejects = [
        { deliveryId: claim.delivery_id, requireDeliveryId: true, conversationId: '', nodeId: 'node:a', hostId: 'host-1' },
        { deliveryId: claim.delivery_id, requireDeliveryId: true, conversationId: 'conv-wrong', nodeId: 'node:a', hostId: 'host-1' },
        { deliveryId: claim.delivery_id, requireDeliveryId: true, conversationId: 'conv-owner', nodeId: 'node:b', hostId: 'host-1' },
        { deliveryId: claim.delivery_id, requireDeliveryId: true, conversationId: 'conv-owner', nodeId: 'node:a', hostId: 'host-2' },
        { deliveryId: '', requireDeliveryId: true, conversationId: 'conv-owner', nodeId: 'node:a', hostId: 'host-1' },
        { deliveryId: 'stale-delivery', requireDeliveryId: true, conversationId: 'conv-owner', nodeId: 'node:a', hostId: 'host-1' },
        { deliveryId: 'wrong-delivery', requireDeliveryId: false, conversationId: 'conv-owner', nodeId: 'node:a', hostId: 'host-1' },
      ];
      for (const args of rejects) {
        assert.equal(db.settlePendingPaneDispatch({ eventKey: 'evt-ack', ...args, success: true, nowMs: nowMs + 20 }), null);
        const snap = db.getDispatchByEventKey('evt-ack');
        assert.equal(snap.status, 'pane_claimed');
        assert.equal(snap.retry_count, 0);
      }

      const settled = db.settlePendingPaneDispatch({
        eventKey: 'evt-ack', deliveryId: claim.delivery_id, requireDeliveryId: true,
        conversationId: 'conv-owner', nodeId: 'node:a', hostId: 'host-1',
        status: 'unconfirmed', detail: 'cli_timeout_unconfirmed', nowMs: nowMs + 30,
      });
      assert.equal(settled?.status, 'unconfirmed');
      assert.equal(db.getDispatchByEventKey('evt-ack').status, 'unconfirmed');
      assert.equal(
        db.settlePendingPaneDispatch({
          eventKey: 'evt-ack', deliveryId: claim.delivery_id, requireDeliveryId: true,
          conversationId: 'conv-owner', nodeId: 'node:a', hostId: 'host-1',
          status: 'sent', success: true, nowMs: nowMs + 40,
        }),
        null
      );
      assert.equal(db.getDispatchByEventKey('evt-ack').status, 'unconfirmed');

      seedPendingDispatch(db, { eventKey: 'evt-compat', targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: nowMs + 50 });
      db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-compat', targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: nowMs + 51 });
      const compat = db.settlePendingPaneDispatch({
        eventKey: 'evt-compat', requireDeliveryId: false, conversationId: 'conv-compat',
        nodeId: 'node:a', hostId: 'host-1', success: true, nowMs: nowMs + 52,
      });
      assert.equal(compat?.status, 'sent');
      assert.equal(compat?.detail, 'Injected into active pane');

      const defaultDetailCases = [
        ['unconfirmed', 'Pane injection unconfirmed'],
        ['queued', 'Pane dispatch queued'],
        ['started', 'Pane dispatch started'],
        ['sent', 'Injected into active pane'],
        ['failed', 'Pane injection failed'],
      ];
      for (let idx = 0; idx < defaultDetailCases.length; idx += 1) {
        const [explicitStatus, expectedDetail] = defaultDetailCases[idx];
        const key = `evt-default-${explicitStatus}`;
        const ts = nowMs + 60 + idx * 10;
        seedPendingDispatch(db, { eventKey: key, number: 110 + idx, targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: ts });
        const c = db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: `conv-${idx}`, targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: ts + 1 });
        if (explicitStatus === 'failed') {
          db.acquireOccupancy({ memberId: `m-${idx}`, subscriptionId: 'sub:a:pane', scopeKey: SCOPE_A, number: 110 + idx, slot: 'default', deliveryId: c.delivery_id, nowMs: ts + 1 });
        }
        const s = db.settlePendingPaneDispatch({
          eventKey: key, deliveryId: c.delivery_id, requireDeliveryId: true,
          conversationId: `conv-${idx}`, nodeId: 'node:a', hostId: 'host-1',
          status: explicitStatus, nowMs: ts + 2,
        });
        assert.equal(s?.status, explicitStatus);
        assert.equal(s?.detail, expectedDetail);
        if (explicitStatus === 'failed') {
          assert.equal(s?.claimed_node_id, '');
          assert.equal(s?.claimed_host_id, '');
          assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 110 + idx, nowMs: ts + 3 }).length, 0);
        }
      }
    } finally {
      db.close();
    }
  } finally {
    cleanup();
  }
});

test('pane-dispatch poison-pill: stale reclaim and failed settle hit maxRetries=3 -> failed and release only matching occupancy', () => {
  const { dir, cleanup } = makeTmpDir('gtd-v11-poison-');
  const baseMs = 1_760_000_300_000;
  try {
    const db = new DispatchDb(path.join(dir, 'poison.db'));
    try {
      seedPendingDispatch(db, { eventKey: 'evt-stale', number: 201, targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: baseMs });
      db.acquireOccupancy({ memberId: 'm1', subscriptionId: 'sub:a:pane', scopeKey: SCOPE_A, number: 202, slot: 'default', deliveryId: 'keep-newer-202', nowMs: baseMs });

      let t = baseMs;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const c = db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-stale', targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: t });
        assert.equal(c?.event_key, 'evt-stale');
        if (attempt === 3) {
          db.acquireOccupancy({ memberId: 'm1', subscriptionId: 'sub:a:pane', scopeKey: SCOPE_A, number: 201, slot: 'default', deliveryId: c.delivery_id, nowMs: t });
        }
        t += PANE_CLAIM_TTL_MS + 1;
        db.reclaimStalePaneDispatchClaims(t, { scopeKey: SCOPE_A });
        const row = db.getDispatchByEventKey('evt-stale');
        assert.equal(row.retry_count, attempt);
        assert.equal(row.claimed_node_id, '');
        assert.equal(row.claimed_host_id, '');
        assert.equal(row.target_conversation_id, '');
        assert.equal(row.delivery_id, '');
        if (attempt < 3) assert.equal(row.status, 'pending_pane');
        else {
          assert.equal(row.status, 'failed');
          assert.match(row.detail, /pane_claim_max_retries_exceeded/);
        }
      }
      assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 201, nowMs: t }).length, 0);
      assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 202, nowMs: t }).length, 1);

      seedPendingDispatch(db, { eventKey: 'evt-fail', number: 203, targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: t + 10 });
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        t += 100;
        const c = db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-fail', targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: t });
        assert.equal(c?.event_key, 'evt-fail');
        if (attempt === 3) {
          db.acquireOccupancy({ memberId: 'm1', subscriptionId: 'sub:a:pane', scopeKey: SCOPE_A, number: 203, slot: 'default', deliveryId: c.delivery_id, nowMs: t });
        }
        const res = db.settlePendingPaneDispatch({
          eventKey: 'evt-fail', deliveryId: c.delivery_id, requireDeliveryId: true,
          conversationId: 'conv-fail', nodeId: 'node:a', hostId: 'host-1',
          success: false, maxRetries: 3, nowMs: t + 10,
        });
        assert.equal(res?.retry_count, attempt);
        assert.equal(res?.claimed_node_id, '');
        assert.equal(res?.claimed_host_id, '');
        assert.equal(res?.status, attempt < 3 ? 'pending_pane' : 'failed');
      }
      assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 203, nowMs: t + 20 }).length, 0);
      assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 202, nowMs: t + 20 }).length, 1);

      // Same (subscription_id, scope_key, number=204, slot='default') isolation:
      // 1) newer task with delivery_id='' (acquired_at > created_at) must survive
      const tSlot = t + 100;
      seedPendingDispatch(db, { eventKey: 'evt-slot-newer-empty', number: 204, targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: tSlot });
      let ts = tSlot;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const c = db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-204a', targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: ts });
        assert.equal(c?.event_key, 'evt-slot-newer-empty');
        if (attempt === 3) {
          db.acquireOccupancy({ memberId: 'm-new-empty', subscriptionId: 'sub:a:pane', scopeKey: SCOPE_A, number: 204, slot: 'default', deliveryId: '', nowMs: tSlot + 10 });
        }
        ts += PANE_CLAIM_TTL_MS + 1;
        db.reclaimStalePaneDispatchClaims(ts, { scopeKey: SCOPE_A });
      }
      assert.equal(db.getDispatchByEventKey('evt-slot-newer-empty').status, 'failed');
      assert.deepEqual(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 204, nowMs: ts }).map((r) => r.member_id), ['m-new-empty']);

      // 2) same slot with different delivery_id must survive
      const tDiff = ts + 10;
      seedPendingDispatch(db, { eventKey: 'evt-slot-diff-deliv', number: 204, targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: tDiff });
      db.acquireOccupancy({ memberId: 'm-diff-deliv', subscriptionId: 'sub:a:pane', scopeKey: SCOPE_A, number: 204, slot: 'default', deliveryId: 'newer-deliv-204', nowMs: tDiff });
      let td = tDiff;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-204b', targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: td });
        td += PANE_CLAIM_TTL_MS + 1;
        db.reclaimStalePaneDispatchClaims(td, { scopeKey: SCOPE_A });
      }
      assert.equal(db.getDispatchByEventKey('evt-slot-diff-deliv').status, 'failed');
      assert.deepEqual(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 204, nowMs: td }).map((r) => r.member_id), ['m-diff-deliv']);

      // 3) same slot with empty delivery_id and acquired_at <= created_at IS released
      const tPre = td + 10;
      seedPendingDispatch(db, { eventKey: 'evt-slot-pre-empty', number: 204, targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: tPre });
      db.acquireOccupancy({ memberId: 'm-pre-empty', subscriptionId: 'sub:a:pane', scopeKey: SCOPE_A, number: 204, slot: 'default', deliveryId: '', nowMs: tPre });
      let tp = tPre;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-204c', targetNodeId: 'node:a', targetHostId: 'host-1', nowMs: tp });
        tp += PANE_CLAIM_TTL_MS + 1;
        db.reclaimStalePaneDispatchClaims(tp, { scopeKey: SCOPE_A });
      }
      assert.equal(db.getDispatchByEventKey('evt-slot-pre-empty').status, 'failed');
      assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 204, nowMs: tp }).length, 0);
    } finally {
      db.close();
    }
  } finally {
    cleanup();
  }
});

test('purge & prune-orphans: deleteRepoData, rescopeRepoData, and v11 pruneOrphans manage active_panes safely', () => {
  const { dir: dataDir, cleanup } = makeTmpDir('gtd-v11-purge-');
  const nowMs = Date.now();
  try {
    const dbPath = path.join(dataDir, 'dispatch.db');
    const cfgPath = path.join(dataDir, 'config.json');
    const cfg = createDefaultConfig();
    cfg.repos = [{ id: `repo:${SCOPE_B}`, scopeKey: SCOPE_B, gitHost: 'github.com', accountId: 'acct-a', repo: 'acme/other', enabled: true }];
    cfg.subscriptions = [{ id: 'sub:b:control', scopeKey: SCOPE_B, gitHost: 'github.com', accountId: 'acct-a', repo: 'acme/other', unit: 'Control', role: 'control', enabled: true }];
    saveConfig(cfg, cfgPath);

    const db = new DispatchDb(dbPath, { configPath: cfgPath });
    db.registerActivePaneOwner(SCOPE_A, 'p-a', { nodeId: 'node:1', hostId: 'h1', conversationId: 'c-a', nowMs });
    db.registerActivePaneOwner(SCOPE_B, 'p-b', { nodeId: 'node:1', hostId: 'h1', conversationId: 'c-b', nowMs });
    db.registerActivePaneOwner(SCOPE_A2, 'p-conflict', { nodeId: 'node:1', hostId: 'h1', conversationId: 'c-a2', nowMs });

    assert.throws(() => db.rescopeRepoData(SCOPE_A, SCOPE_A2, { nowMs }), /active_panes/);
    db.deleteRepoData(SCOPE_A2);
    assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM active_panes WHERE scope_key = ?').get(SCOPE_A2).cnt, 0);

    db.rescopeRepoData(SCOPE_A, SCOPE_A2, { nowMs });
    assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM active_panes WHERE scope_key = ?').get(SCOPE_A).cnt, 0);
    assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM active_panes WHERE scope_key = ?').get(SCOPE_A2).cnt, 1);
    assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM active_panes WHERE scope_key = ?').get(SCOPE_B).cnt, 1);

    db.close();
    const dry = pruneOrphans({ dataDir, apply: false });
    assert.equal(dry.schemaVersion, 11);
    assert.equal(dry.tables.active_panes?.orphanRows, 1);
    assert.deepEqual(dry.orphanRepos, [SCOPE_A2]);

    const applied = pruneOrphans({ dataDir, apply: true });
    assert.equal(applied.applied, true);
    assert.equal(applied.deleted.active_panes, 1);

    const verify = new DispatchDb(dbPath, { configPath: cfgPath });
    try {
      assert.equal(verify.conn.prepare('SELECT COUNT(*) AS cnt FROM active_panes WHERE scope_key = ?').get(SCOPE_A2).cnt, 0);
      assert.equal(verify.conn.prepare('SELECT COUNT(*) AS cnt FROM active_panes WHERE scope_key = ?').get(SCOPE_B).cnt, 1);
    } finally {
      verify.close();
    }
  } finally {
    cleanup();
  }
});

test('structural boundaries: frozen v8 files, zero dual-write references, line budgets, and prod dependencies', () => {
  for (const frozen of ['src/shared/db/schema.mjs', 'src/shared/db/migration-v8-context.mjs', 'src/shared/db/migration-v8-kv.mjs']) {
    const src = fs.readFileSync(path.join(WORKTREE_ROOT, frozen), 'utf8');
    for (const token of ['active_panes', 'target_node_id', 'claimed_node_id', 'idx_dispatch_log_pending_target']) {
      assert.equal(src.includes(token), false, `${frozen} must remain frozen (found ${token})`);
    }
  }
  for (const rel of ['src/shared/db/coordination.mjs', 'src/shared/db/purge.mjs']) {
    const src = fs.readFileSync(path.join(WORKTREE_ROOT, rel), 'utf8');
    assert.equal(src.includes('active_pane_owners'), false, `${rel} must not reference legacy active_pane_owners KV`);
  }
  const sessionSrc = fs.readFileSync(path.join(WORKTREE_ROOT, 'src/shared/operations/session.mjs'), 'utf8');
  assert.equal(sessionSrc.includes('listLiveActivePanes'), true, 'session.mjs must call db.listLiveActivePanes');
  assert.equal(sessionSrc.includes('active_pane_owners'), false, 'session.mjs must not read active_pane_owners KV');

  assert.equal(fs.existsSync(path.join(WORKTREE_ROOT, 'src/shared/db/migration-v11.mjs')), true);
  assert.ok(lineCount('src/shared/db/migration-v11.mjs') <= 800);
  assert.ok(lineCount('src/shared/db.mjs') <= 800);
  assert.ok(lineCount('src/shared/db/layer2-subscriptions.mjs') <= 824);
  assert.ok(lineCount('src/shared/db/prune-orphans.mjs') <= 800);
  assert.ok(lineCount('src/shared/operations/session.mjs') <= 1000);

  const pkg = JSON.parse(fs.readFileSync(path.join(WORKTREE_ROOT, 'package.json'), 'utf8'));
  assert.equal(Object.keys(pkg.dependencies || {}).length, 3);
});

test('Issue #311 AC-1/AC-2: settlePendingPaneDispatch monotonic queued->started->terminal transitions, idempotency, and occupancy isolation', () => {
  const { dir, cleanup } = makeTmpDir('gtd-v11-311-');
  const baseMs = 1_760_000_500_000;
  try {
    const db = new DispatchDb(path.join(dir, 'settle-311.db'));
    try {
      // 1. queued -> started -> sent (plus channel_inbox sync & idempotent duplicate)
      seedPendingDispatch(db, { eventKey: 'evt-qss', number: 311, targetNodeId: 'node:a', targetHostId: 'codex', nowMs: baseMs });
      const claim1 = db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-qss', targetNodeId: 'node:a', targetHostId: 'codex', nowMs: baseMs + 1 });
      db.enqueueChannelInbox({
        eventKey: 'evt-qss', subscriptionId: 'sub:a:pane', scopeKey: SCOPE_A,
        provider: 'slack', channelId: 'C1', messageId: 'm-qss', prompt: 'hi', status: 'queued',
      }, baseMs + 2);

      const qRes = db.settlePendingPaneDispatch({
        eventKey: 'evt-qss', deliveryId: claim1.delivery_id, requireDeliveryId: true,
        conversationId: 'conv-qss', nodeId: 'node:a', hostId: 'codex', status: 'queued', nowMs: baseMs + 2,
      });
      assert.equal(qRes?.status, 'queued');

      const sRes = db.settlePendingPaneDispatch({
        eventKey: 'evt-qss', deliveryId: claim1.delivery_id, requireDeliveryId: true,
        conversationId: 'conv-qss', nodeId: 'node:a', hostId: 'codex', status: 'started', nowMs: baseMs + 3,
      });
      assert.equal(sRes?.status, 'started');
      assert.equal(db.getChannelInboxByEventKey('evt-qss').status, 'started');

      // Regression started -> queued rejected
      assert.equal(db.settlePendingPaneDispatch({
        eventKey: 'evt-qss', deliveryId: claim1.delivery_id, requireDeliveryId: true,
        conversationId: 'conv-qss', nodeId: 'node:a', hostId: 'codex', status: 'queued', nowMs: baseMs + 4,
      }), null);

      // started -> sent succeeds and syncs channel_inbox
      const sentRes = db.settlePendingPaneDispatch({
        eventKey: 'evt-qss', deliveryId: claim1.delivery_id, requireDeliveryId: true,
        conversationId: 'conv-qss', nodeId: 'node:a', hostId: 'codex', status: 'sent', detail: 'done', nowMs: baseMs + 5,
      });
      assert.equal(sentRes?.status, 'sent');
      assert.equal(db.getChannelInboxByEventKey('evt-qss').status, 'sent');

      // Duplicate identical terminal status -> idempotent no-op without mutating updated_at/detail
      const dupRes = db.settlePendingPaneDispatch({
        eventKey: 'evt-qss', deliveryId: claim1.delivery_id, requireDeliveryId: true,
        conversationId: 'conv-qss', nodeId: 'node:a', hostId: 'codex', status: 'sent', detail: 'other', nowMs: baseMs + 99,
      });
      assert.equal(dupRes?.idempotent, true);
      assert.equal(db.getDispatchByEventKey('evt-qss').detail, 'done');
      assert.equal(db.getDispatchByEventKey('evt-qss').updated_at, baseMs + 5);

      // Different terminal status or rollback rejected
      for (const badStatus of ['failed', 'unconfirmed', 'queued', 'started']) {
        assert.equal(db.settlePendingPaneDispatch({
          eventKey: 'evt-qss', deliveryId: claim1.delivery_id, requireDeliveryId: true,
          conversationId: 'conv-qss', nodeId: 'node:a', hostId: 'codex', status: badStatus, nowMs: baseMs + 100,
        }), null);
      }
      assert.equal(db.getDispatchByEventKey('evt-qss').status, 'sent');

      // 2. queued -> failed releases ONLY matching delivery_id occupancy, never empty/newer occupancy on same slot
      seedPendingDispatch(db, { eventKey: 'evt-qf', number: 312, targetNodeId: 'node:a', targetHostId: 'codex', nowMs: baseMs + 200 });
      const claim2 = db.claimPendingPaneDispatch({ scopeKey: SCOPE_A, conversationId: 'conv-qf', targetNodeId: 'node:a', targetHostId: 'codex', nowMs: baseMs + 201 });
      db.acquireOccupancy({
        memberId: 'm-old', subscriptionId: 'sub:a:pane', scopeKey: SCOPE_A, number: 312, slot: 'default',
        deliveryId: claim2.delivery_id, nowMs: baseMs + 201,
      });
      db.acquireOccupancy({
        memberId: 'm-newer-empty', subscriptionId: 'sub:a:pane', scopeKey: SCOPE_A, number: 312, slot: 'default',
        deliveryId: '', nowMs: baseMs + 190,
      });
      db.settlePendingPaneDispatch({
        eventKey: 'evt-qf', deliveryId: claim2.delivery_id, requireDeliveryId: true,
        conversationId: 'conv-qf', nodeId: 'node:a', hostId: 'codex', status: 'queued', nowMs: baseMs + 202,
      });
      // Non-explicit !success on queued must NOT roll back to pending_pane
      assert.equal(db.settlePendingPaneDispatch({
        eventKey: 'evt-qf', deliveryId: claim2.delivery_id, requireDeliveryId: true,
        conversationId: 'conv-qf', nodeId: 'node:a', hostId: 'codex', success: false, nowMs: baseMs + 203,
      }), null);
      const failRes = db.settlePendingPaneDispatch({
        eventKey: 'evt-qf', deliveryId: claim2.delivery_id, requireDeliveryId: true,
        conversationId: 'conv-qf', nodeId: 'node:a', hostId: 'codex', status: 'failed', nowMs: baseMs + 204,
      });
      assert.equal(failRes?.status, 'failed');
      assert.deepEqual(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 312, nowMs: baseMs + 205 }).map((r) => r.member_id), ['m-newer-empty']);
    } finally {
      db.close();
    }
  } finally {
    cleanup();
  }
});
