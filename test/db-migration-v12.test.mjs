import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { preflightSingleHostInstall } from '../scripts/install-preflight.mjs';
import { DispatchDb, LATEST_SCHEMA_VERSION } from '../src/shared/db.mjs';
import { migrateToSchemaV9 } from '../src/shared/db/migration-v9.mjs';
import { migrateToSchemaV11 } from '../src/shared/db/migration-v11.mjs';
import { initV8Schema } from '../src/shared/db/schema.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SYNTH_GHP_TOKEN = 'ghp_' + 'A'.repeat(40);
const SYNTH_SLACK_TOKEN = 'xoxb-' + '1234567890-abcdef';
const SYNTH_PEM =
  '-----BEGIN ' + 'PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEI\n-----END ' + 'PRIVATE KEY-----';

const HOST_RUNTIMES_DDL = `CREATE TABLE IF NOT EXISTS host_runtimes (
  node_id TEXT NOT NULL, host_id TEXT NOT NULL, display_name TEXT DEFAULT '',
  dispatch_transport TEXT DEFAULT '', ui_surface TEXT DEFAULT '', sidecar_control TEXT DEFAULT '',
  pid INTEGER DEFAULT 0, runtime_available INTEGER DEFAULT 1, capabilities_json TEXT DEFAULT '{}',
  last_heartbeat_at INTEGER NOT NULL, ttl_ms INTEGER NOT NULL DEFAULT 90000,
  status TEXT NOT NULL DEFAULT 'online', PRIMARY KEY (node_id, host_id)
);`;

function makeTmpDir(t, prefix = 'gtd-v12-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const tableInfoMap = (conn, tableName) =>
  new Map(conn.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => [c.name, c]));

const lineCount = (relPath) =>
  fs.readFileSync(path.join(WORKTREE_ROOT, relPath), 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).length;

function seedV11Database(
  dbPath,
  {
    clusterId = 'cluster-v11-keep',
    centerNodeId = 'node:1111222233334444',
    controlEpoch = 5,
    clusterSalt = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    saltEpoch = 3,
    createdAt = 1_700_000_000_000,
    updatedAt = 1_700_000_005_000,
  } = {}
) {
  const conn = new DatabaseSync(dbPath);
  try {
    initV8Schema(conn);
    migrateToSchemaV9(conn);
    conn.exec(HOST_RUNTIMES_DDL);
    migrateToSchemaV11(conn, { nowMs: updatedAt });
    conn
      .prepare(
        `INSERT INTO cluster_state (
           id, cluster_id, center_node_id, control_epoch, cluster_salt, salt_epoch, created_at, updated_at
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(clusterId, centerNodeId, controlEpoch, clusterSalt, saltEpoch, createdAt, updatedAt);
    conn.exec('PRAGMA user_version = 11');
  } finally {
    conn.close();
  }
}

test('Schema v12: fresh empty DB initializes to v12 with cluster_state epoch/fence columns and defaults', async (t) => {
  const dir = makeTmpDir(t, 'gtd-v12-fresh-');
  assert.equal(LATEST_SCHEMA_VERSION, 12);

  const db = new DispatchDb(path.join(dir, 'fresh.db'));
  t.after(() => db.close());

  assert.equal(db.getSchemaVersion(), 12);
  assert.equal(db.conn.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');

  const cols = tableInfoMap(db.conn, 'cluster_state');
  for (const [colName, expectedType, expectedNotNull, expectedDefault] of [
    ['cluster_role', 'TEXT', 1, "'center'"],
    ['max_known_epoch', 'INTEGER', 1, '1'],
    ['fenced_reason', 'TEXT', 1, "''"],
    ['conflict_json', 'TEXT', 1, "'{}'"],
    ['fenced_at', 'INTEGER', 0, null],
  ]) {
    assert.equal(cols.has(colName), true, `cluster_state missing column ${colName}`);
    assert.equal(String(cols.get(colName).type).toUpperCase(), expectedType, `${colName} type mismatch`);
    assert.equal(cols.get(colName).notnull, expectedNotNull, `${colName} NOT NULL mismatch`);
    assert.equal(cols.get(colName).dflt_value, expectedDefault, `${colName} default mismatch`);
  }

  const cs = db.initOrGetClusterState({
    clusterId: 'cluster-v12-fresh',
    centerNodeId: 'node:aaaabbbbccccdddd',
    nowMs: 1_750_000_000_000,
  });
  assert.equal(cs.clusterRole, 'center');
  assert.equal(cs.maxKnownEpoch, 1);
  assert.equal(cs.fencedReason, '');
  assert.equal(cs.conflictJson, '{}');
  assert.equal(cs.fencedAt, null);
});

test('Schema v12: v11 -> v12 lossless upgrade preserves cluster_state, bumps max_known_epoch, is idempotent, and guards missing table', async (t) => {
  const dir = makeTmpDir(t, 'gtd-v12-upgrade-');
  const dbPath = path.join(dir, 'v11.db');
  seedV11Database(dbPath, {
    clusterId: 'cluster-v11-keep',
    centerNodeId: 'node:1111222233334444',
    controlEpoch: 5,
    saltEpoch: 3,
  });

  const db = new DispatchDb(dbPath);
  t.after(() => db.close());

  assert.equal(db.getSchemaVersion(), 12);
  assert.equal(db.conn.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');

  const cs = db.getClusterState();
  assert.equal(cs.clusterId, 'cluster-v11-keep');
  assert.equal(cs.centerNodeId, 'node:1111222233334444');
  assert.equal(cs.controlEpoch, 5);
  assert.equal(cs.saltEpoch, 3);
  assert.equal(cs.clusterSalt, '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
  assert.equal(cs.clusterRole, 'center');
  assert.ok(cs.maxKnownEpoch >= 5, `maxKnownEpoch (${cs.maxKnownEpoch}) must be >= controlEpoch (5)`);
  assert.equal(cs.fencedReason, '');
  assert.equal(cs.conflictJson, '{}');
  assert.equal(cs.fencedAt, null);

  const migMod = await import('../src/shared/db/migration-v12.mjs');
  assert.equal(typeof migMod.migrateToSchemaV12, 'function');
  // Re-running migration on already-v12 DB must be strictly idempotent.
  assert.doesNotThrow(() => migMod.migrateToSchemaV12(db.conn));
  assert.equal(db.getClusterState().controlEpoch, 5);

  // Table-existence guard: running migrateToSchemaV12 on an empty DB without cluster_state must not throw.
  const emptyConn = new DatabaseSync(':memory:');
  try {
    assert.doesNotThrow(() => migMod.migrateToSchemaV12(emptyConn));
  } finally {
    emptyConn.close();
  }
});

test('cluster-state.mjs: atomic fence, split-brain conflict, monotonic maxKnownEpoch, sanitized conflict_json, and claimControlEpoch', async (t) => {
  const dir = makeTmpDir(t, 'gtd-v12-cs-');
  const db = new DispatchDb(path.join(dir, 'cs.db'));
  t.after(() => db.close());

  const csMod = await import('../src/shared/db/cluster-state.mjs');
  for (const fnName of [
    'recordClusterFence',
    'recordSplitBrainConflict',
    'claimControlEpoch',
    'recordMaxKnownEpoch',
  ]) {
    assert.equal(typeof csMod[fnName], 'function', `cluster-state.mjs must export ${fnName}`);
  }

  db.initOrGetClusterState({
    clusterId: 'cluster-cs-atomic',
    centerNodeId: 'node:aaaa111122223333',
    nowMs: 1000,
  });
  db.conn
    .prepare('UPDATE cluster_state SET control_epoch = 5, max_known_epoch = 5 WHERE id = 1')
    .run();

  // Monotonic max_known_epoch: lower epoch never rolls back.
  csMod.recordMaxKnownEpoch(db.conn, { epoch: 3, nowMs: 1100 });
  assert.equal(csMod.getClusterState(db.conn).maxKnownEpoch, 5);
  csMod.recordMaxKnownEpoch(db.conn, { epoch: 7, nowMs: 1200 });
  assert.equal(csMod.getClusterState(db.conn).maxKnownEpoch, 7);

  // Fence transition records reason, fenced_at, monotonic maxKnownEpoch, and sanitized conflict_json.
  csMod.recordClusterFence(db.conn, {
    reason: 'HIGHER_EPOCH',
    maxKnownEpoch: 8,
    conflict: {
      remoteNodeId: 'node:bbbb111122223333',
      remotePubKeyFp: 'b'.repeat(64),
      remoteEpoch: 8,
      pub_key_pem: SYNTH_PEM,
      token: SYNTH_GHP_TOKEN,
      slackToken: SYNTH_SLACK_TOKEN,
      localPath: '/Users/alice/.ssh/id_rsa',
      winPath: 'C:\\Users\\alice\\config.json',
    },
    nowMs: 2000,
  });
  const fenced = csMod.getClusterState(db.conn);
  assert.equal(fenced.clusterRole, 'fenced_standby');
  assert.equal(fenced.fencedReason, 'HIGHER_EPOCH');
  assert.equal(fenced.maxKnownEpoch, 8);
  assert.equal(fenced.fencedAt, 2000);
  const rawConflict = db.conn.prepare('SELECT conflict_json FROM cluster_state WHERE id = 1').get().conflict_json;
  assert.equal(typeof rawConflict, 'string');
  assert.equal(rawConflict.includes('PRIVATE KEY'), false);
  assert.equal(rawConflict.includes('pub_key_pem'), false);
  assert.equal(rawConflict.includes(SYNTH_GHP_TOKEN), false);
  assert.equal(rawConflict.includes(SYNTH_SLACK_TOKEN), false);
  assert.equal(rawConflict.includes('/Users/alice'), false);
  assert.equal(rawConflict.includes('C:\\Users\\alice'), false);
  JSON.parse(rawConflict);

  // Lower epoch fence attempt must not lower max_known_epoch.
  csMod.recordSplitBrainConflict(db.conn, {
    reason: 'SPLIT_BRAIN_CONFLICT',
    maxKnownEpoch: 4,
    conflict: {
      remoteNodeId: 'node:aaaa111122223333',
      remoteBootId: 'boot-other',
      pub_key_pem: SYNTH_PEM,
      localPath: '/tmp/secret/node.key',
    },
    nowMs: 3000,
  });
  const split = csMod.getClusterState(db.conn);
  assert.equal(split.clusterRole, 'split_brain_conflict');
  assert.equal(split.fencedReason, 'SPLIT_BRAIN_CONFLICT');
  assert.equal(split.maxKnownEpoch, 8);
  assert.equal(split.fencedAt, 3000);
  assert.equal(split.conflictJson.includes('/tmp/secret'), false);
  assert.equal(split.conflictJson.includes('PRIVATE KEY'), false);

  // claimControlEpoch promotes monotonically: max(controlEpoch=5, maxKnownEpoch=8, explicit=12) + 1 = 13.
  const claimed = csMod.claimControlEpoch(db.conn, {
    centerNodeId: 'node:cccc111122223333',
    explicitMaxKnownEpoch: 12,
    reason: 'manual takeover',
    nowMs: 4000,
  });
  assert.equal(claimed.centerNodeId, 'node:cccc111122223333');
  assert.equal(claimed.controlEpoch, 13);
  assert.equal(claimed.maxKnownEpoch, 13);
  assert.equal(claimed.clusterRole, 'center');
  assert.equal(claimed.fencedReason, '');
  assert.equal(claimed.conflictJson, '{}');
  assert.equal(claimed.fencedAt, null);
});

test('install-preflight: isolated HOME fails closed when mock DB user_version exceeds LATEST_SCHEMA_VERSION (13 > 12)', (t) => {
  const isoHome = makeTmpDir(t, 'gtd-v12-preflight-');
  const dataDir = path.join(isoHome, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const futureDbPath = path.join(dataDir, 'dispatch.db');
  const futureConn = new DatabaseSync(futureDbPath);
  try {
    futureConn.exec(`CREATE TABLE kv_store (key TEXT PRIMARY KEY, value_json TEXT); PRAGMA user_version = ${LATEST_SCHEMA_VERSION + 1};`);
  } finally {
    futureConn.close();
  }

  const prevHome = process.env.HOME;
  const prevGtdHome = process.env.GITHUB_TASK_DISPATCH_HOME;
  process.env.HOME = isoHome;
  process.env.GITHUB_TASK_DISPATCH_HOME = isoHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevGtdHome === undefined) delete process.env.GITHUB_TASK_DISPATCH_HOME;
    else process.env.GITHUB_TASK_DISPATCH_HOME = prevGtdHome;
  });

  assert.throws(
    () => preflightSingleHostInstall({ hostId: 'antigravity', dataDir }),
    (err) => err?.code === 'SCHEMA_DOWNGRADE_BLOCKED' && /v13/.test(err.message) && /v12/.test(err.message)
  );
});

test('Phase 2B structural boundaries: new modules <= 800 lines, hotspot line budgets, and strict 3 prod dependencies', () => {
  for (const rel of [
    'src/shared/db/migration-v12.mjs',
    'src/shared/cluster/epoch-guard.mjs',
    'src/sidecar/epoch-fence.mjs',
    'src/client/control-client-epoch.mjs',
  ]) {
    const full = path.join(WORKTREE_ROOT, rel);
    assert.equal(fs.existsSync(full), true, `missing required Phase 2B module: ${rel}`);
    const lines = lineCount(rel);
    assert.ok(lines <= 800, `${rel} (${lines} lines) must be <= 800 lines`);
  }

  assert.ok(
    lineCount('src/sidecar/daemon.mjs') <= 1040,
    `src/sidecar/daemon.mjs (${lineCount('src/sidecar/daemon.mjs')}) must stay within +15 net lines (<= 1040)`
  );
  assert.ok(
    lineCount('src/client/control-client.mjs') <= 796,
    `src/client/control-client.mjs (${lineCount('src/client/control-client.mjs')}) must have net <= 0 added lines (<= 796)`
  );
  assert.ok(
    lineCount('src/control/server.mjs') < 700,
    `src/control/server.mjs (${lineCount('src/control/server.mjs')}) must stay < 700 lines`
  );
  assert.ok(
    lineCount('src/control/events.mjs') <= 800,
    `src/control/events.mjs (${lineCount('src/control/events.mjs')}) must stay <= 800 lines`
  );

  const pkg = JSON.parse(fs.readFileSync(path.join(WORKTREE_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
});
