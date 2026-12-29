import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, LATEST_SCHEMA_VERSION, readUserVersion } from '../src/shared/db.mjs';
import { getStagedConfigPath, initializeDatabaseWithV8Guard } from '../src/shared/db/migration-v8.mjs';
import { pruneOrphans } from '../src/shared/db/prune-orphans.mjs';
import { initBaselineSchema, initV8Schema } from '../src/shared/db/schema.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const BIN_PATH = path.join(WORKTREE_ROOT, 'bin', 'dispatch.mjs');

const V9_GLOBAL_TABLES = ['cluster_state', 'trusted_peers', 'nonce_cache', 'pairing_vouchers'];

function makeTmpDir(prefix = 'gtd-db-v9-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function listTables(conn) {
  return conn
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.name);
}

function listColumns(conn, tableName) {
  return conn
    .prepare(`PRAGMA table_info(${tableName})`)
    .all()
    .map((c) => c.name);
}

function listIndexes(conn, tableName) {
  return conn
    .prepare(`PRAGMA index_list(${tableName})`)
    .all()
    .map((i) => i.name);
}

function seedV7Config(cfgPath, scopeRepo = 'acme/alpha') {
  const cfg = {
    version: 3,
    dispatchEnabled: true,
    githubAccounts: [],
    repos: [
      {
        id: `repo:${scopeRepo}`,
        repo: scopeRepo,
        alias: 'alpha',
        localPath: '/tmp/alpha',
        enabled: true,
      },
    ],
    subscriptions: [
      {
        id: 'sub:alpha:control',
        repo: scopeRepo,
        unit: 'Control',
        role: 'control',
        enabled: true,
      },
    ],
  };
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return cfg;
}

function seedV8Database(dbPath) {
  const conn = new DatabaseSync(dbPath);
  try {
    initV8Schema(conn);
    conn
      .prepare(
        `INSERT INTO repos_sync_state (scope_key, git_host, account_id, repo, etag, last_poll_at, updated_at)
         VALUES ('github.com|default|acme/alpha', 'github.com', 'default', 'acme/alpha', '"etag-v8"', 1000, 1000)`
      )
      .run();
    conn
      .prepare(
        `INSERT INTO repo_items (scope_key, git_host, account_id, repo, number, kind, title, state, updated_at_ms, synced_at)
         VALUES ('github.com|default|acme/alpha', 'github.com', 'default', 'acme/alpha', 42, 'issue', 'Keep V8 Row', 'open', 1000, 1000)`
      )
      .run();
    conn.exec('PRAGMA user_version = 8');
  } finally {
    conn.close();
  }
}

function lineCount(relPath) {
  const text = fs.readFileSync(path.join(WORKTREE_ROOT, relPath), 'utf8');
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

test('Schema v9: fresh empty DB initializes at user_version=9 with 4 global tables, constraints, and idx_nonce_cache_expires', () => {
  const { dir, cleanup } = makeTmpDir('gtd-v9-fresh-');
  try {
    const dbPath = path.join(dir, 'fresh.db');
    assert.equal(LATEST_SCHEMA_VERSION, 12);

    const db = new DispatchDb(dbPath);
    try {
      assert.equal(db.getSchemaVersion(), 12);
      assert.equal(db.conn.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');

      const tables = listTables(db.conn);
      for (const tbl of V9_GLOBAL_TABLES) {
        assert.equal(tables.includes(tbl), true, `missing v9 table ${tbl}`);
        assert.equal(listColumns(db.conn, tbl).includes('scope_key'), false, `${tbl} must be global without scope_key`);
      }

      // cluster_state columns & CHECK (id = 1)
      assert.deepEqual(listColumns(db.conn, 'cluster_state'), [
        'id',
        'cluster_id',
        'center_node_id',
        'control_epoch',
        'cluster_salt',
        'salt_epoch',
        'created_at',
        'updated_at',
        'cluster_role',
        'max_known_epoch',
        'fenced_reason',
        'conflict_json',
        'fenced_at',
      ]);
      assert.throws(() =>
        db.conn
          .prepare(
            `INSERT INTO cluster_state (id, cluster_id, center_node_id, control_epoch, cluster_salt, salt_epoch, created_at, updated_at)
             VALUES (2, 'c1', 'node:1111111111111111', 1, 'salt', 1, 1, 1)`
          )
          .run()
      );

      // trusted_peers columns & CHECK locality IN ('local','lan','remote')
      assert.deepEqual(listColumns(db.conn, 'trusted_peers'), [
        'node_id',
        'pub_key_pem',
        'pub_key_fp',
        'display_name',
        'cluster_id',
        'locality',
        'paired_at',
        'revoked_at',
      ]);
      assert.throws(() =>
        db.conn
          .prepare(
            `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
             VALUES ('node:2222222222222222', 'pem', 'fp', 'bad', 'c1', 'public', 1, NULL)`
          )
          .run()
      );

      // nonce_cache columns & index
      assert.deepEqual(listColumns(db.conn, 'nonce_cache'), ['sender_node_id', 'nonce', 'expires_at', 'seen_at']);
      assert.equal(listIndexes(db.conn, 'nonce_cache').includes('idx_nonce_cache_expires'), true);

      // pairing_vouchers columns & defaults
      const voucherInfo = db.conn.prepare('PRAGMA table_info(pairing_vouchers)').all();
      assert.deepEqual(
        voucherInfo.map((c) => c.name),
        [
          'voucher_id',
          'token_hash',
          'cluster_id',
          'center_node_id',
          'failed_attempts',
          'max_attempts',
          'expires_at',
          'consumed_at',
          'consumed_by_node_id',
          'created_at',
        ]
      );
      const failedCol = voucherInfo.find((c) => c.name === 'failed_attempts');
      const maxCol = voucherInfo.find((c) => c.name === 'max_attempts');
      assert.equal(String(failedCol.dflt_value), '0');
      assert.equal(String(maxCol.dflt_value), '5');
    } finally {
      db.close();
    }
  } finally {
    cleanup();
  }
});

test('Schema v9: non-empty v8 DB upgrades losslessly without configPath, backups, or staged config', () => {
  const { dir, cleanup } = makeTmpDir('gtd-v8-to-v9-');
  try {
    const dbPath = path.join(dir, 'dispatch.db');
    seedV8Database(dbPath);

    const db = new DispatchDb(dbPath);
    try {
      assert.equal(db.getSchemaVersion(), 12);
      assert.equal(db.conn.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(db.getRepoItem('github.com|default|acme/alpha', 42)?.title, 'Keep V8 Row');
      assert.equal(db.getRepoSyncState('github.com|default|acme/alpha')?.etag, '"etag-v8"');
      for (const tbl of V9_GLOBAL_TABLES) {
        assert.equal(listTables(db.conn).includes(tbl), true, `missing v9 table ${tbl}`);
      }
      assert.equal(listIndexes(db.conn, 'nonce_cache').includes('idx_nonce_cache_expires'), true);
    } finally {
      db.close();
    }

    const leftover = fs.readdirSync(dir).filter((f) => f.includes('.v7.bak.') || f.includes('.v8.staged'));
    assert.deepEqual(leftover, []);
  } finally {
    cleanup();
  }
});

test('migration-v8 defect 1: fresh empty DB runs initV8Schema -> user_version=8 -> runMigrationsFn atomically', () => {
  const { dir, cleanup } = makeTmpDir('gtd-mig-v8-d1-');
  try {
    // Success path: spy confirms runMigrationsFn executes at user_version = 8
    const okPath = path.join(dir, 'ok.db');
    const okConn = new DatabaseSync(okPath);
    try {
      let seenVersion = -1;
      let called = 0;
      initializeDatabaseWithV8Guard(
        okConn,
        okPath,
        {},
        {
          targetVersion: 9,
          runMigrationsFn(c) {
            called += 1;
            seenVersion = readUserVersion(c);
            c.exec('CREATE TABLE __mig_probe (id INTEGER PRIMARY KEY)');
            c.exec('PRAGMA user_version = 9');
          },
        }
      );
      assert.equal(called, 1);
      assert.equal(seenVersion, 8);
      assert.equal(readUserVersion(okConn), 9);
      assert.equal(listTables(okConn).includes('__mig_probe'), true);
    } finally {
      okConn.close();
    }

    // Rollback path: failure inside runMigrationsFn leaves fresh DB at user_version = 0 with 0 tables
    const failPath = path.join(dir, 'fail.db');
    const failConn = new DatabaseSync(failPath);
    try {
      assert.throws(() => {
        initializeDatabaseWithV8Guard(
          failConn,
          failPath,
          {},
          {
            targetVersion: 9,
            runMigrationsFn() {
              throw new Error('injected fresh v9 error');
            },
          }
        );
      }, /injected fresh v9 error/);
      assert.equal(readUserVersion(failConn), 0);
      assert.deepEqual(listTables(failConn), []);
    } finally {
      failConn.close();
    }
  } finally {
    cleanup();
  }
});

test('migration-v8 defect 2 & 3: v8 DB skips backup/context for v9+ and still catches unupgraded v7 config crash state', () => {
  const { dir, cleanup } = makeTmpDir('gtd-mig-v8-d23-');
  try {
    // Defect 2: non-empty v8 DB without configPath invokes runMigrationsFn without creating backups
    const dbPathA = path.join(dir, 'v8-nocfg.db');
    seedV8Database(dbPathA);
    const connA = new DatabaseSync(dbPathA);
    try {
      let called = 0;
      initializeDatabaseWithV8Guard(
        connA,
        dbPathA,
        {},
        {
          targetVersion: 9,
          runMigrationsFn(c) {
            called += 1;
            c.exec('PRAGMA user_version = 9');
          },
        }
      );
      assert.equal(called, 1);
      assert.equal(readUserVersion(connA), 9);
    } finally {
      connA.close();
    }
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.includes('.v7.bak.') || f.includes('.v8.staged')),
      []
    );

    // Defect 3: v8 DB with unupgraded v7 config.json (no scopeKey) triggers crash recovery guard even when targetVersion=9
    const dbPathB = path.join(dir, 'v8-crash.db');
    const cfgPathB = path.join(dir, 'config.json');
    seedV8Database(dbPathB);
    seedV7Config(cfgPathB);
    const connB = new DatabaseSync(dbPathB);
    try {
      assert.throws(
        () => {
          initializeDatabaseWithV8Guard(
            connB,
            dbPathB,
            { configPath: cfgPathB },
            {
              targetVersion: 9,
              runMigrationsFn() {
                throw new Error('should not reach runMigrationsFn');
              },
            }
          );
        },
        /Schema v8 crash recovery guard/i
      );
    } finally {
      connB.close();
    }
  } finally {
    cleanup();
  }
});

test('migration-v8 defect 4: v7->v9 failure restores .v8.staged when DB reached v8, and removes .v8.staged when DB stayed < 8', () => {
  const { dir, cleanup } = makeTmpDir('gtd-mig-v8-d4-');
  try {
    // Case A: DB committed v8 then v9 failed -> staged config is chmod 0o600 and renamed onto configPath
    const dirA = path.join(dir, 'after-v8');
    fs.mkdirSync(dirA, { mode: 0o700 });
    const dbPathA = path.join(dirA, 'dispatch.db');
    const cfgPathA = path.join(dirA, 'config.json');
    seedV7Config(cfgPathA);
    const connInitA = new DatabaseSync(dbPathA);
    initBaselineSchema(connInitA);
    connInitA.exec('PRAGMA user_version = 7');
    connInitA.close();

    const connA = new DatabaseSync(dbPathA);
    try {
      assert.throws(() => {
        initializeDatabaseWithV8Guard(
          connA,
          dbPathA,
          { configPath: cfgPathA },
          {
            targetVersion: 9,
            runMigrationsFn(c) {
              c.exec('PRAGMA user_version = 8');
              throw new Error('simulated v9 migration abort');
            },
          }
        );
      }, /simulated v9 migration abort/);
      assert.equal(readUserVersion(connA), 8);
    } finally {
      connA.close();
    }
    assert.equal(fs.existsSync(getStagedConfigPath(cfgPathA)), false);
    const restoredCfg = JSON.parse(fs.readFileSync(cfgPathA, 'utf8'));
    assert.equal(restoredCfg.repos[0].scopeKey, 'github.com|default|acme/alpha');
    assert.equal(fs.lstatSync(cfgPathA).mode & 0o777, 0o600);

    // Case B: failure before v8 -> staged config deleted and original v7 config untouched
    const dirB = path.join(dir, 'before-v8');
    fs.mkdirSync(dirB, { mode: 0o700 });
    const dbPathB = path.join(dirB, 'dispatch.db');
    const cfgPathB = path.join(dirB, 'config.json');
    seedV7Config(cfgPathB);
    const connInitB = new DatabaseSync(dbPathB);
    initBaselineSchema(connInitB);
    connInitB.exec('PRAGMA user_version = 7');
    connInitB.close();

    const connB = new DatabaseSync(dbPathB);
    try {
      assert.throws(() => {
        initializeDatabaseWithV8Guard(
          connB,
          dbPathB,
          { configPath: cfgPathB },
          {
            targetVersion: 9,
            runMigrationsFn() {
              throw new Error('simulated v8 migration abort');
            },
          }
        );
      }, /simulated v8 migration abort/);
      assert.equal(readUserVersion(connB), 7);
    } finally {
      connB.close();
    }
    assert.equal(fs.existsSync(getStagedConfigPath(cfgPathB)), false);
    const untouchedCfg = JSON.parse(fs.readFileSync(cfgPathB, 'utf8'));
    assert.equal(untouchedCfg.repos[0].scopeKey, undefined);
  } finally {
    cleanup();
  }
});

test('cluster-state & purge isolation: revokePeerAndRotateSalt is atomic/idempotent and deleteRepoData preserves global cluster tables', () => {
  const { dir, cleanup } = makeTmpDir('gtd-cluster-state-');
  try {
    const dbPath = path.join(dir, 'dispatch.db');
    const db = new DispatchDb(dbPath);
    try {
      const nowMs = 1_760_000_000_000;
      const scopeKey = 'github.com|default|acme/app';
      const state1 = db.initOrGetClusterState({
        clusterId: 'cluster-a',
        centerNodeId: 'node:aaaaaaaaaaaaaaaa',
        nowMs,
      });
      assert.equal(state1.clusterId ?? state1.cluster_id, 'cluster-a');
      assert.equal(state1.controlEpoch ?? state1.control_epoch, 1);
      assert.equal(state1.saltEpoch ?? state1.salt_epoch, 1);
      const initialSalt = state1.clusterSalt ?? state1.cluster_salt;
      assert.match(initialSalt, /^[0-9a-f]{64}$/);

      // Idempotent second call
      const state2 = db.initOrGetClusterState({
        clusterId: 'cluster-ignored',
        centerNodeId: 'node:bbbbbbbbbbbbbbbb',
        nowMs: nowMs + 5_000,
      });
      assert.equal(state2.clusterSalt ?? state2.cluster_salt, initialSalt);
      assert.equal(state2.saltEpoch ?? state2.salt_epoch, 1);

      // Seed active peer, nonce, voucher, and a repo item
      db.conn
        .prepare(
          `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
           VALUES ('node:1234567890abcdef', 'pem', '1234567890abcdef', 'Peer', 'cluster-a', 'local', ?, NULL)`
        )
        .run(nowMs);
      db.conn
        .prepare('INSERT INTO nonce_cache (sender_node_id, nonce, expires_at, seen_at) VALUES (?, ?, ?, ?)')
        .run('node:1234567890abcdef', 'n1', nowMs + 120_000, nowMs);
      db.conn
        .prepare(
          `INSERT INTO pairing_vouchers (voucher_id, token_hash, cluster_id, center_node_id, expires_at, created_at)
           VALUES ('v1', 'hash1', 'cluster-a', 'node:aaaaaaaaaaaaaaaa', ?, ?)`
        )
        .run(nowMs + 300_000, nowMs);
      db.upsertRepoItem({ scopeKey, repo: 'acme/app', number: 1, kind: 'issue', title: 'Purge me' }, nowMs);

      // Revoke unknown node -> not_found, no salt rotation
      const unknown = db.revokePeerAndRotateSalt('node:deadbeefdeadbeef', { nowMs: nowMs + 1_000 });
      assert.equal(unknown.status, 'not_found');
      assert.equal(db.initOrGetClusterState().saltEpoch ?? db.initOrGetClusterState().salt_epoch, 1);
      assert.equal(db.initOrGetClusterState().clusterSalt ?? db.initOrGetClusterState().cluster_salt, initialSalt);

      // Revoke active peer -> rotates salt and bumps saltEpoch
      const revoked = db.revokePeerAndRotateSalt('node:1234567890abcdef', { nowMs: nowMs + 2_000 });
      assert.equal(revoked.status, 'revoked');
      assert.equal(revoked.saltEpoch, 2);
      assert.match(revoked.clusterSalt, /^[0-9a-f]{64}$/);
      assert.notEqual(revoked.clusterSalt, initialSalt);

      // Duplicate revoke -> already_revoked, no salt rotation
      const dup = db.revokePeerAndRotateSalt('node:1234567890abcdef', { nowMs: nowMs + 3_000 });
      assert.equal(dup.status, 'already_revoked');
      assert.equal(db.initOrGetClusterState().saltEpoch ?? db.initOrGetClusterState().salt_epoch, 2);
      assert.equal(db.initOrGetClusterState().clusterSalt ?? db.initOrGetClusterState().cluster_salt, revoked.clusterSalt);

      // deleteRepoData must NOT touch any of the 4 global cluster tables
      db.deleteRepoData(scopeKey);
      assert.equal(db.getRepoItem(scopeKey, 1), null);
      assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM cluster_state').get().cnt, 1);
      assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM trusted_peers').get().cnt, 1);
      assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM nonce_cache').get().cnt, 1);
      assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM pairing_vouchers').get().cnt, 1);
    } finally {
      db.close();
    }
  } finally {
    cleanup();
  }
});

test('prune-orphans: supports Schema v9 via API and CLI without touching global cluster tables', () => {
  const { dir: dataDir, cleanup } = makeTmpDir('gtd-prune-v9-');
  try {
    const dbPath = path.join(dataDir, 'dispatch.db');
    const cfgPath = path.join(dataDir, 'config.json');
    const keepScope = 'github.com|default|acme/keep';
    const orphanScope = 'github.com|default|acme/orphan';

    const cfg = createDefaultConfig();
    cfg.repos = [
      { id: `repo:${keepScope}`, scopeKey: keepScope, gitHost: 'github.com', accountId: 'default', repo: 'acme/keep', enabled: true },
    ];
    cfg.subscriptions = [
      { id: 'sub:keep', scopeKey: keepScope, gitHost: 'github.com', accountId: 'default', repo: 'acme/keep', unit: 'Control', role: 'control', enabled: true },
    ];
    saveConfig(cfg, cfgPath);

    const db = new DispatchDb(dbPath, { configPath: cfgPath });
    const now = Date.now();
    db.upsertRepoItem({ scopeKey: keepScope, repo: 'acme/keep', number: 1, kind: 'issue', title: 'Keep' }, now);
    db.upsertRepoItem({ scopeKey: orphanScope, repo: 'acme/orphan', number: 2, kind: 'issue', title: 'Orphan' }, now);
    db.setKv('active_pane_owners', { [`${keepScope}:p1`]: { paneId: 'p1', updatedAt: now }, [`${orphanScope}:p2`]: { paneId: 'p2', updatedAt: now } }, now);
    db.conn
      .prepare(
        `INSERT INTO cluster_state (id, cluster_id, center_node_id, control_epoch, cluster_salt, salt_epoch, created_at, updated_at)
         VALUES (1, 'c-v9', 'node:aaaaaaaaaaaaaaaa', 1, 'salt-v9', 1, ?, ?)`
      )
      .run(now, now);
    db.close();

    const dry = pruneOrphans({ dataDir, apply: false });
    assert.equal(dry.schemaVersion, 12);
    assert.deepEqual(dry.orphanRepos, [orphanScope]);
    assert.equal(dry.tables.repo_items.orphanRows, 1);
    assert.equal(dry.tables.kv_store.orphanRows, 1);

    const cliProc = spawnSync(process.execPath, [BIN_PATH, 'db', 'prune-orphans', '--dry-run'], {
      cwd: WORKTREE_ROOT,
      env: {
        ...process.env,
        GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
        GITHUB_TASK_DISPATCH_GH_BIN: '/nonexistent/gh',
      },
      encoding: 'utf8',
    });
    assert.equal(cliProc.status, 0, cliProc.stderr);
    const cliOut = JSON.parse(cliProc.stdout);
    assert.equal(cliOut.schemaVersion, 12);
    assert.deepEqual(cliOut.orphanRepos, [orphanScope]);

    const applied = pruneOrphans({ dataDir, apply: true });
    assert.equal(applied.applied, true);
    assert.equal(applied.deleted.repo_items, 1);
    assert.equal(applied.deleted.kv_store, 1);

    const verify = new DispatchDb(dbPath, { configPath: cfgPath });
    try {
      assert.equal(verify.getRepoItem(keepScope, 1)?.title, 'Keep');
      assert.equal(verify.getRepoItem(orphanScope, 2), null);
      assert.equal(verify.conn.prepare('SELECT COUNT(*) AS cnt FROM cluster_state').get().cnt, 1);
    } finally {
      verify.close();
    }
  } finally {
    cleanup();
  }
});

test('structural boundaries: line budgets, untouched schema.mjs, and new module presence', () => {
  const schemaSrc = fs.readFileSync(path.join(WORKTREE_ROOT, 'src/shared/db/schema.mjs'), 'utf8');
  for (const tbl of V9_GLOBAL_TABLES) {
    assert.equal(schemaSrc.includes(tbl), false, `src/shared/db/schema.mjs must remain untouched (found ${tbl})`);
  }
  assert.ok(lineCount('src/shared/db.mjs') <= 800, 'src/shared/db.mjs must stay <= 800 lines');
  assert.ok(lineCount('src/shared/db/prune-orphans.mjs') <= 800, 'src/shared/db/prune-orphans.mjs must stay <= 800 lines');

  for (const rel of [
    'src/shared/cluster/identity.mjs',
    'src/shared/cluster/pairing.mjs',
    'src/shared/cluster/envelope.mjs',
    'src/shared/db/migration-v9.mjs',
    'src/shared/db/cluster-state.mjs',
  ]) {
    const full = path.join(WORKTREE_ROOT, rel);
    assert.equal(fs.existsSync(full), true, `missing expected module ${rel}`);
    assert.ok(lineCount(rel) <= 800, `${rel} must be <= 800 lines`);
  }
});

test('Issue #316 AC-1: revokePeerAndRotateSalt atomically converges peer dispatches, channel_inbox, and matching occupancy without harming healthy/newer rows', () => {
  const { dir, cleanup } = makeTmpDir('gtd-revoke-reconcile-');
  try {
    const db = new DispatchDb(path.join(dir, 'dispatch.db'));
    try {
      const baseMs = 1_760_000_000_000;
      const scopeKey = 'github.com|default|acme/app';
      const peerA = 'node:aaaa1111bbbb2222';
      const peerB = 'node:cccc3333dddd4444';

      db.initOrGetClusterState({
        clusterId: 'cluster-316',
        centerNodeId: 'node:0000111122223333',
        nowMs: baseMs,
      });
      for (const [idx, nid] of [peerA, peerB].entries()) {
        db.conn
          .prepare(
            `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
             VALUES (?, ?, ?, ?, 'cluster-316', 'lan', ?, NULL)`
          )
          .run(nid, `pem-${idx}`, `fp-${idx}`, `Peer-${idx}`, baseMs);
      }

      const seedLog = ({
        eventKey,
        subId = 'sub:acme__app:worker',
        number,
        unit = 'Worker-A',
        slot = 'default',
        routeMode = 'per-role',
        status,
        targetNodeId = '',
        claimedNodeId = '',
        claimedHostId = '',
        deliveryId = '',
        targetConvId = '',
        ts = baseMs + 1000,
      }) => {
        db.claimDispatchEvent({
          eventKey,
          subscriptionId: subId,
          scopeKey,
          repo: 'acme/app',
          number,
          unit,
          slot,
          routeMode,
          targetNodeId,
          targetHostId: 'codex',
          nowMs: ts,
        });
        db.updateDispatchStatus(
          eventKey,
          status,
          { deliveryId, detail: status, targetConversationId: targetConvId },
          ts
        );
        if (claimedNodeId || claimedHostId) {
          db.conn
            .prepare('UPDATE dispatch_log SET claimed_node_id = ?, claimed_host_id = ? WHERE event_key = ?')
            .run(claimedNodeId, claimedHostId, eventKey);
        }
      };

      // 1. peerA pending_pane (per-role) + matching pre-ack occupancy
      seedLog({
        eventKey: 'evt:316:pend-a',
        number: 101,
        status: 'pending_pane',
        targetNodeId: peerA,
        targetConvId: 'conv-a-101',
        ts: baseMs + 1000,
      });
      db.acquireOccupancy({
        memberId: 'sub:acme__app:worker',
        subscriptionId: 'sub:acme__app:worker',
        scopeKey,
        repo: 'acme/app',
        number: 101,
        slot: 'default',
        conversationId: 'conv-a-101',
        deliveryId: '',
        unit: 'Worker-A',
        targetNodeId: peerA,
        targetHostId: 'codex',
        nowMs: baseMs + 1000,
      });

      // 2. peerA pending_pane (ephemeral, empty conversationId) + matching pre-ack occupancy
      seedLog({
        eventKey: 'evt:316:pend-eph-a',
        subId: 'sub:acme__app:judge',
        number: 102,
        unit: 'Judge',
        routeMode: 'ephemeral',
        status: 'pending_pane',
        targetNodeId: peerA,
        targetConvId: '',
        ts: baseMs + 1100,
      });
      db.acquireOccupancy({
        memberId: 'sub:acme__app:judge',
        subscriptionId: 'sub:acme__app:judge',
        scopeKey,
        repo: 'acme/app',
        number: 102,
        slot: 'default',
        conversationId: '',
        deliveryId: '',
        unit: 'Judge',
        targetNodeId: peerA,
        targetHostId: 'codex',
        nowMs: baseMs + 1100,
      });

      // 3. peerA pane_claimed + matching delivery_id occupancy
      seedLog({
        eventKey: 'evt:316:claim-a',
        number: 103,
        status: 'pane_claimed',
        targetNodeId: peerA,
        claimedNodeId: peerA,
        claimedHostId: 'codex',
        deliveryId: 'pane-103-a',
        targetConvId: 'conv-a-103',
        ts: baseMs + 1200,
      });
      db.acquireOccupancy({
        memberId: 'sub:acme__app:worker',
        subscriptionId: 'sub:acme__app:worker',
        scopeKey,
        repo: 'acme/app',
        number: 103,
        slot: 'default',
        conversationId: 'conv-a-103',
        deliveryId: 'pane-103-a',
        unit: 'Worker-A',
        targetNodeId: peerA,
        targetHostId: 'codex',
        nowMs: baseMs + 1200,
      });

      // 4. peerA queued & started + linked channel_inbox
      seedLog({
        eventKey: 'evt:316:q-a',
        number: 104,
        status: 'queued',
        targetNodeId: peerA,
        claimedNodeId: peerA,
        claimedHostId: 'codex',
        deliveryId: 'deliv-q-a',
        targetConvId: 'conv-a-104',
        ts: baseMs + 1300,
      });
      db.enqueueChannelInbox(
        {
          eventKey: 'evt:316:q-a',
          subscriptionId: 'sub:acme__app:worker',
          scopeKey,
          provider: 'slack',
          channelId: 'C1',
          messageId: 'm-q-a',
          prompt: 'q-a',
          status: 'queued',
        },
        baseMs + 1300
      );

      seedLog({
        eventKey: 'evt:316:s-a',
        number: 105,
        status: 'started',
        targetNodeId: peerA,
        claimedNodeId: peerA,
        claimedHostId: 'codex',
        deliveryId: 'deliv-s-a',
        targetConvId: 'conv-a-105',
        ts: baseMs + 1400,
      });
      db.enqueueChannelInbox(
        {
          eventKey: 'evt:316:s-a',
          subscriptionId: 'sub:acme__app:worker',
          scopeKey,
          provider: 'slack',
          channelId: 'C1',
          messageId: 'm-s-a',
          prompt: 's-a',
          status: 'started',
        },
        baseMs + 1400
      );

      // 5. Healthy peerB + Center rows + newer slot occupancy that MUST remain untouched
      seedLog({
        eventKey: 'evt:316:pend-b',
        number: 201,
        status: 'pending_pane',
        targetNodeId: peerB,
        targetConvId: 'conv-b-201',
        ts: baseMs + 1500,
      });
      db.acquireOccupancy({
        memberId: 'm-b-201',
        subscriptionId: 'sub:acme__app:worker',
        scopeKey,
        repo: 'acme/app',
        number: 201,
        slot: 'default',
        conversationId: 'conv-b-201',
        deliveryId: '',
        unit: 'Worker-B',
        targetNodeId: peerB,
        targetHostId: 'codex',
        nowMs: baseMs + 1500,
      });
      seedLog({
        eventKey: 'evt:316:pend-local',
        number: 202,
        status: 'pending_pane',
        targetNodeId: '',
        targetConvId: 'conv-local-202',
        ts: baseMs + 1500,
      });
      // Newer occupancy on issue 101 owned by peerB (acquired AFTER peerA's row updated_at)
      db.acquireOccupancy({
        memberId: 'm-b-newer-101',
        subscriptionId: 'sub:acme__app:worker',
        scopeKey,
        repo: 'acme/app',
        number: 101,
        slot: 'slot-newer',
        conversationId: 'conv-b-newer',
        deliveryId: '',
        unit: 'Worker-B',
        targetNodeId: peerB,
        targetHostId: 'codex',
        nowMs: baseMs + 2000,
      });
      // Newer occupancy on same (sub, scope, 103, other slot) with different target_node_id at same ts
      db.acquireOccupancy({
        memberId: 'm-b-same-ts-101',
        subscriptionId: 'sub:acme__app:worker',
        scopeKey,
        repo: 'acme/app',
        number: 101,
        slot: 'default',
        conversationId: 'conv-a-101',
        deliveryId: '',
        unit: 'Worker-B',
        targetNodeId: peerB,
        targetHostId: 'codex',
        nowMs: baseMs + 1000,
      });
      db.enqueueChannelInbox(
        {
          eventKey: 'evt:316:unrelated-inbox',
          subscriptionId: 'sub:acme__app:worker',
          scopeKey,
          provider: 'slack',
          channelId: 'C1',
          messageId: 'm-unrel',
          prompt: 'stay queued',
          status: 'queued',
        },
        baseMs + 1500
      );

      const revokeNow = baseMs + 5000;
      const res = db.revokePeerAndRotateSalt(peerA, { nowMs: revokeNow });
      assert.equal(res.status, 'revoked');
      assert.equal(res.reconciledDispatchCount, 5);
      assert.equal(res.failedDispatchCount, 3);
      assert.equal(res.unconfirmedDispatchCount, 2);
      assert.equal(res.releasedOccupancyCount, 2);

      // Verify peerA pending_pane & pane_claimed converged to failed + cleared claim fields
      for (const k of ['evt:316:pend-a', 'evt:316:pend-eph-a', 'evt:316:claim-a']) {
        const row = db.getDispatchByEventKey(k);
        assert.equal(row.status, 'failed', `${k} must become failed`);
        assert.equal(row.detail, 'target_node_revoked');
        assert.equal(row.claimed_node_id, '');
        assert.equal(row.claimed_host_id, '');
        assert.equal(row.delivery_id, '');
        assert.equal(row.next_retry_at, 0);
        assert.equal(row.updated_at, revokeNow);
      }

      // Verify peerA queued & started converged to unconfirmed + synced channel_inbox
      for (const k of ['evt:316:q-a', 'evt:316:s-a']) {
        const row = db.getDispatchByEventKey(k);
        assert.equal(row.status, 'unconfirmed', `${k} must become unconfirmed`);
        assert.equal(row.detail, 'target_node_revoked');
        assert.equal(row.updated_at, revokeNow);
        const inbox = db.getChannelInboxByEventKey(k);
        assert.equal(inbox.status, 'unconfirmed');
        assert.equal(inbox.last_error, 'target_node_revoked');
      }

      // Verify peerA occupancies released, while peerB & Center & unrelated rows untouched
      assert.equal(db.listActiveOccupancy({ scopeKey, number: 102, nowMs: revokeNow }).length, 0);
      assert.equal(db.listActiveOccupancy({ scopeKey, number: 103, nowMs: revokeNow }).length, 0);
      assert.equal(
        db.listActiveOccupancy({ scopeKey, number: 101, nowMs: revokeNow }).some((o) => o.target_node_id === peerA),
        false
      );
      assert.equal(
        db.listActiveOccupancy({ scopeKey, number: 101, nowMs: revokeNow }).some((o) => o.member_id === 'm-b-same-ts-101'),
        true,
        'healthy peerB occupancy on same issue must NOT be deleted'
      );
      assert.equal(
        db.listActiveOccupancy({ scopeKey, number: 101, nowMs: revokeNow }).some((o) => o.member_id === 'm-b-newer-101'),
        true
      );
      assert.equal(db.listActiveOccupancy({ scopeKey, number: 201, nowMs: revokeNow }).length, 1);
      assert.equal(db.getDispatchByEventKey('evt:316:pend-b').status, 'pending_pane');
      assert.equal(db.getDispatchByEventKey('evt:316:pend-local').status, 'pending_pane');
      assert.equal(db.getChannelInboxByEventKey('evt:316:unrelated-inbox').status, 'queued');

      // 6. Judge Finding #3 regression: created_at < acquired_at <= updated_at newer Center occupancy
      //    and Center occupancy when dispatch_log.target_node_id is non-empty MUST NOT be deleted
      const peerC = 'node:eeee5555ffff6666';
      db.conn
        .prepare(
          `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
           VALUES (?, 'pem-c', 'fp-c', 'Peer-C', 'cluster-316', 'lan', ?, NULL)`
        )
        .run(peerC, baseMs);

      const t0 = baseMs + 10_000;
      // 6a. Unassigned pane_claimed (target_node_id = '') claimed by peerC at t0+5000 (created_at = t0+1000, updated_at = t0+5000)
      seedLog({
        eventKey: 'evt:316:claim-c-unassigned',
        number: 316,
        status: 'pane_claimed',
        targetNodeId: '',
        claimedNodeId: peerC,
        claimedHostId: 'codex',
        deliveryId: 'pane-c-316',
        targetConvId: 'conv-c-316',
        ts: t0 + 1000,
      });
      db.conn
        .prepare('UPDATE dispatch_log SET updated_at = ? WHERE event_key = ?')
        .run(t0 + 5000, 'evt:316:claim-c-unassigned');
      // Newer Center occupancy (delivery_id = '', target_node_id = '', acquired_at = t0+3000: created_at < acquired_at <= updated_at)
      db.acquireOccupancy({
        memberId: 'm-center-newer-316',
        subscriptionId: 'sub:acme__app:worker',
        scopeKey,
        repo: 'acme/app',
        number: 316,
        slot: 'default',
        conversationId: 'conv-c-316',
        deliveryId: '',
        unit: 'Worker-A',
        targetNodeId: '',
        targetHostId: 'antigravity',
        nowMs: t0 + 3000,
      });
      // 6b. pending_pane with non-empty target_node_id = peerC and a Center occupancy (target_node_id = '') at same created_at
      seedLog({
        eventKey: 'evt:316:pend-c-targeted',
        number: 317,
        status: 'pending_pane',
        targetNodeId: peerC,
        targetConvId: 'conv-c-317',
        ts: t0 + 1000,
      });
      db.acquireOccupancy({
        memberId: 'm-center-same-ts-317',
        subscriptionId: 'sub:acme__app:worker',
        scopeKey,
        repo: 'acme/app',
        number: 317,
        slot: 'default',
        conversationId: 'conv-c-317',
        deliveryId: '',
        unit: 'Worker-A',
        targetNodeId: '',
        targetHostId: 'antigravity',
        nowMs: t0 + 1000,
      });

      const resC = db.revokePeerAndRotateSalt(peerC, { nowMs: t0 + 6000 });
      assert.equal(resC.status, 'revoked');
      assert.equal(resC.reconciledDispatchCount, 2);
      assert.equal(resC.releasedOccupancyCount, 0, 'newer/Center occupancies must NOT be released');
      assert.equal(
        db.listActiveOccupancy({ scopeKey, number: 316, nowMs: t0 + 6000 }).some((o) => o.member_id === 'm-center-newer-316'),
        true,
        'occupancy with created_at < acquired_at <= updated_at must survive peer revoke'
      );
      assert.equal(
        db.listActiveOccupancy({ scopeKey, number: 317, nowMs: t0 + 6000 }).some((o) => o.member_id === 'm-center-same-ts-317'),
        true,
        'Center occupancy (target_node_id = "") must survive when dispatch_log.target_node_id is non-empty'
      );
    } finally {
      db.close();
    }
  } finally {
    cleanup();
  }
});
