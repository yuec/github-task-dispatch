import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb, LATEST_SCHEMA_VERSION } from '../src/shared/db.mjs';
import { deleteTaskChannelThreadRow } from '../src/shared/channels/engine/anchoring.mjs';
import { readSchemaVersion, readUnconfirmedDeliveries } from '../src/shared/operations/status.mjs';
import { opResetRework } from '../src/shared/operations/tasks.mjs';
import { selectDispatchTargets } from '../src/shared/pool-scheduler.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-purge-hygiene-'));
  const dbPath = path.join(dir, 'dispatch.db');
  const db = new DispatchDb(dbPath);
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function walkSourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (entry.isFile() && /\.(mjs|ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

test('AC-1: zero direct db.conn.prepare calls outside src/shared/db/ and DispatchDb methods work cleanly', () => {
  const srcDir = path.join(PROJECT_ROOT, 'src');
  const dbSubdir = path.join(srcDir, 'shared', 'db');
  const files = walkSourceFiles(srcDir).filter((f) => !f.startsWith(dbSubdir + path.sep));
  const violations = [];
  for (const file of files) {
    const rel = path.relative(PROJECT_ROOT, file).replace(/\\/g, '/');
    const content = fs.readFileSync(file, 'utf8');
    if (/\bdb\.conn\s*(?:\?\.)?\s*prepare\b/.test(content)) {
      violations.push(rel);
    }
  }
  assert.deepEqual(violations, []);

  // Fake db with conn.prepare throwing proves status helpers no longer bypass DispatchDb
  const throwingConnDb = {
    conn: {
      prepare() {
        throw new Error('direct conn.prepare must not be called');
      },
    },
  };
  assert.equal(readSchemaVersion(throwingConnDb), 0);
  assert.equal(readUnconfirmedDeliveries(throwingConnDb, 'github.com|default|acme/app'), 0);

  const { db, cleanup } = createTempDb();
  try {
    const now = Date.now();
    const scopeKey = 'github.com|default|acme/app';
    assert.equal(db.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    assert.equal(readSchemaVersion(db), LATEST_SCHEMA_VERSION);

    db.claimDispatchEvent({
      eventKey: 'ev:unconfirmed:1',
      subscriptionId: 'sub:1',
      scopeKey,
      repo: 'acme/app',
      number: 1,
      nowMs: now,
    });
    db.updateDispatchStatus('ev:unconfirmed:1', 'unconfirmed', {}, now);
    assert.equal(db.countUnconfirmedDeliveries({ scopeKey }), 1);
    assert.equal(readUnconfirmedDeliveries(db, scopeKey), 1);
    assert.equal(readUnconfirmedDeliveries(db, 'github.com|default|acme/other'), 0);

    // listLabelEpochSubscriptions + opResetRework
    db.setLabelEpoch('sub:orphan-worker', scopeKey, 12, 'rework_count', { isActive: true, epoch: 3 }, now);
    db.setLabelEpoch('sub:control', scopeKey, 12, 'rework_count', { isActive: true, epoch: 2 }, now);
    assert.deepEqual(db.listLabelEpochSubscriptions(scopeKey, 12).sort(), ['sub:control', 'sub:orphan-worker']);
    const cfg = normalizeConfig({
      repos: [{ repo: 'acme/app' }],
      subscriptions: [{ id: 'sub:control', repo: 'acme/app', role: 'control', unit: 'Control' }],
    });
    const resetRes = opResetRework(db, cfg, { scopeKey, repo: 'acme/app', number: 12, nowMs: now + 10 });
    assert.equal(resetRes.resetSubscriptions.some((r) => r.subscriptionId === 'sub:orphan-worker'), true);
    assert.equal(resetRes.resetSubscriptions.some((r) => r.subscriptionId === 'sub:control'), false);

    // getLastSentDispatchAtForMember + pool-scheduler LRU ordering
    db.claimDispatchEvent({
      eventKey: 'ev:pool:a',
      subscriptionId: 'sub:pool',
      scopeKey,
      repo: 'acme/app',
      number: 2,
      unit: 'Worker-A',
      nowMs: now,
    });
    db.updateDispatchStatus('ev:pool:a', 'sent', { targetConversationId: 'conv-a' }, now + 500);
    db.claimDispatchEvent({
      eventKey: 'ev:pool:b',
      subscriptionId: 'sub:pool',
      scopeKey,
      repo: 'acme/app',
      number: 3,
      unit: 'Worker-B',
      nowMs: now,
    });
    db.updateDispatchStatus('ev:pool:b', 'sent', { targetConversationId: 'conv-b' }, now + 100);
    assert.equal(
      db.getLastSentDispatchAtForMember({ subscriptionId: 'sub:pool', conversationId: 'conv-a', unit: 'Worker-A' }),
      now + 500
    );
    assert.equal(
      db.getLastSentDispatchAtForMember({ subscriptionId: 'sub:pool', unit: 'Worker-B' }),
      now + 100
    );
    const poolSub = {
      id: 'sub:pool',
      scopeKey,
      repo: 'acme/app',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'pool',
      poolMembers: [
        { memberId: 'm-a', unit: 'Worker-A', conversationId: 'conv-a', enabled: true },
        { memberId: 'm-b', unit: 'Worker-B', conversationId: 'conv-b', enabled: true },
      ],
      rules: { maxConcurrentPerItem: 1, maxConcurrentPerMember: 2, respectLeases: false },
    };
    const selection = selectDispatchTargets(
      db,
      poolSub,
      { scope_key: scopeKey, repo: 'acme/app', number: 99, kind: 'issue', labels: ['stage:work'] },
      { stage: 'stage:work', activeLeases: {} },
      { nowMs: now + 1000 }
    );
    assert.equal(selection.targets[0].memberId, 'm-b');

    // deleteTaskChannelThread + anchoring wrapper
    db.upsertTaskChannelThread(
      {
        scopeKey,
        repo: 'acme/app',
        number: 12,
        subscriptionId: 'sub:control',
        provider: 'slack',
        channelId: 'C1',
        threadId: '100.1',
      },
      now
    );
    assert.ok(db.getTaskChannelThread({ scopeKey, number: 12, subscriptionId: 'sub:control' }));
    deleteTaskChannelThreadRow(db, { scopeKey, repo: 'acme/app', number: 12, subscriptionId: 'sub:control' });
    assert.equal(db.getTaskChannelThread({ scopeKey, number: 12, subscriptionId: 'sub:control' }), null);
  } finally {
    cleanup();
  }
});

test('AC-2: deleteRepoData collects subIds from all 7 tables and atomically purges tables, lease_watchdog_log, and KV', () => {
  const { db, cleanup } = createTempDb();
  try {
    const now = Date.now();
    const oldRepo = 'acme/old-repo';
    const keepRepo = 'acme/keep-repo';
    const oldScope = `github.com|default|${oldRepo}`;
    const keepScope = `github.com|default|${keepRepo}`;

    // Seed all 7 subscription-bearing tables using distinct subscription IDs for oldRepo
    db.upsertRepoSyncState(oldScope, { etag: '"e-old"', last_poll_at: now }, now);
    db.upsertRepoItem({ scopeKey: oldScope, repo: oldRepo, number: 1, kind: 'issue', title: 'Old', state: 'open' }, now);
    db.upsertRepoEvents(oldScope, 1, [{ event_uid: 'c1', author_login: 'alice', body: 'hi', created_at_ms: now }]);
    db.upsertSubscriptionItem('sub:from-items', oldScope, 1, { unread_count: 1 }, now);
    db.setLabelEpoch('sub:from-epochs', oldScope, 1, 'stage_rule', { isActive: true, epoch: 1 }, now);
    db.acquireOccupancy({ memberId: 'm-old', subscriptionId: 'sub:from-occ', scopeKey: oldScope, repo: oldRepo, number: 1, slot: 'default', unit: 'Worker-A', nowMs: now });
    db.claimDispatchEvent({ eventKey: 'ev:old:1', subscriptionId: 'sub:from-dispatch', scopeKey: oldScope, repo: oldRepo, number: 1, nowMs: now });
    db.upsertTaskChannelThread({ scopeKey: oldScope, repo: oldRepo, number: 1, subscriptionId: 'sub:from-threads', provider: 'slack', channelId: 'C1', threadId: '1.1' }, now);
    db.claimEscalationPush({ dedupKey: 'esc:old:1', subscriptionId: 'sub:from-esc', scopeKey: oldScope, repo: oldRepo, number: 1, stage: 'stage:human-gate', nowMs: now });
    db.recordLeaseWatchdog({ dedupKey: 'wd:old:1', scopeKey: oldScope, repo: oldRepo, number: 1, subscriptionId: 'sub:from-watchdog', unit: 'Worker-A', nonce: 'n1', nowMs: now });

    const allOldSubs = [
      'sub:from-items',
      'sub:from-epochs',
      'sub:from-occ',
      'sub:from-dispatch',
      'sub:from-threads',
      'sub:from-esc',
      'sub:from-watchdog',
    ];
    for (const sid of allOldSubs) {
      db.upsertChannelCursor(sid, 'slack', 'C1', { cursor: '100.1' }, now);
      db.upsertChannelMessages(sid, 'slack', 'C1', [{ messageId: '100.1', text: 'msg', createdAtMs: now }], {});
      db.enqueueChannelInbox({ eventKey: `ch:${sid}:100.1`, subscriptionId: sid, provider: 'slack', channelId: 'C1', messageId: '100.1' }, now);
    }

    // Seed keepRepo across tables including lease_watchdog_log and channels
    db.upsertRepoItem({ scopeKey: keepScope, repo: keepRepo, number: 2, kind: 'issue', title: 'Keep', state: 'open' }, now);
    db.recordLeaseWatchdog({ dedupKey: 'wd:keep:2', scopeKey: keepScope, repo: keepRepo, number: 2, subscriptionId: 'sub:keep', unit: 'Worker-A', nonce: 'n2', nowMs: now });
    db.upsertChannelCursor('sub:keep', 'slack', 'C2', { cursor: '200.1', scopeKey: keepScope }, now);

    // Seed all KV maps
    db.registerActivePaneOwner(oldScope, 'pane-old', { conversationId: 'conv-old', nowMs: now });
    db.registerActivePaneOwner(keepScope, 'pane-keep', { conversationId: 'conv-keep', nowMs: now });
    db.setKv('factory_config_sync', { [oldScope]: { lastImportedHash: 'h1' }, [keepScope]: { lastImportedHash: 'h2' } }, now);
    db.setKv('conversation_repo_bindings', {
      'conv-1': { scopeKey: oldScope, repo: oldRepo, updatedAt: now },
      'conv-2': { scopeKey: oldScope, repo: `https://github.com/${oldRepo}.git`, updatedAt: now },
      'conv-3': { scopeKey: keepScope, repo: keepRepo, updatedAt: now },
    }, now);

    const res = db.deleteRepoData(oldScope);
    assert.deepEqual(res, {
      deletedItems: 1,
      deletedEvents: 1,
      deletedLogs: 1,
      deletedOccupancies: 1,
    });

    assert.equal(db.listLeaseWatchdogLogs({ scopeKey: oldScope }).length, 0);
    assert.equal(db.listTaskChannelThreads({ scopeKey: oldScope }).length, 0);
    assert.equal(db.listEscalationPushes({ scopeKey: oldScope }).length, 0);
    for (const sid of allOldSubs) {
      assert.equal(db.listChannelCursors({ subscriptionId: sid }).length, 0, `cursor purged for ${sid}`);
      assert.equal(db.listChannelMessages({ subscriptionId: sid, channelId: 'C1' }).length, 0, `messages purged for ${sid}`);
      assert.equal(db.listChannelInboxItems({ subscriptionId: sid }).length, 0, `inbox purged for ${sid}`);
    }

    assert.equal(db.hasLiveActivePaneOwner(oldScope, now), false);
    assert.equal(db.hasLiveActivePaneOwner(keepScope, now), true);
    assert.deepEqual(db.getKv('factory_config_sync', {}), { [keepScope]: { lastImportedHash: 'h2' } });
    assert.deepEqual(db.getKv('conversation_repo_bindings', {}), {
      'conv-3': { scopeKey: keepScope, repo: keepRepo, updatedAt: now },
    });

    // Keep repo lease_watchdog_log and cursor intact
    assert.equal(db.listLeaseWatchdogLogs({ scopeKey: keepScope }).length, 1);
    assert.equal(db.listChannelCursors({ subscriptionId: 'sub:keep' }).length, 1);

    // deleteSubscriptionData purges lease_watchdog_log too
    const subDeleted = db.deleteSubscriptionData('sub:keep');
    assert.ok(subDeleted >= 2);
    assert.equal(db.listLeaseWatchdogLogs({ subscriptionId: 'sub:keep' }).length, 0);
    assert.equal(db.listChannelCursors({ subscriptionId: 'sub:keep' }).length, 0);
  } finally {
    cleanup();
  }
});

test('AC-3: hasProcessedDispatchForPrefix avoids SQLite LIKE wildcards (_, %, \\) and respects prefix boundaries', () => {
  const { db, cleanup } = createTempDb();
  try {
    const now = Date.now();
    const insertSent = (eventKey, status = 'sent') => {
      db.claimDispatchEvent({ eventKey, subscriptionId: 'sub:1', scopeKey: 'github.com|default|acme/app', repo: 'acme/app', number: 1, nowMs: now });
      db.updateDispatchStatus(eventKey, status, {}, now);
    };

    insertSent('rule:sub:acctXa:acme/app#1:e1:s1', 'sent');
    insertSent('rule:sub:acctX:acme/app#1:e1:s1', 'sent');
    insertSent('rule:sub:acct_a:acme/app#1:e1:s2', 'queued_busy');
    insertSent('rule:sub:acct_a:acme/app#1:e10', 'sent');

    // Wildcard chars must NOT match 'X'
    assert.equal(db.hasProcessedDispatchForPrefix('rule:sub:acct_a:acme/app#1:e1'), false);
    assert.equal(db.hasProcessedDispatchForPrefix('rule:sub:acct%:acme/app#1:e1'), false);
    assert.equal(db.hasProcessedDispatchForPrefix('rule:sub:acct\\a:acme/app#1:e1'), false);
    assert.equal(db.hasProcessedDispatchForPrefix(''), false);

    // Exact match and colon-delimited slot suffix match
    insertSent('rule:sub:acct_a:acme/app#1:e1:default', 'sent');
    assert.equal(db.hasProcessedDispatchForPrefix('rule:sub:acct_a:acme/app#1:e1'), true);
    assert.equal(db.hasProcessedDispatchForPrefix('rule:sub:acct_a:acme/app#1:e1:default'), true);
  } finally {
    cleanup();
  }
});

test('AC-4: empty/missing repo returns zeros, mid-transaction throw rolls back tables and KV, and file line limits hold', () => {
  const { db, cleanup } = createTempDb();
  try {
    assert.deepEqual(db.deleteRepoData(''), {
      deletedItems: 0,
      deletedEvents: 0,
      deletedLogs: 0,
      deletedOccupancies: 0,
    });
    assert.deepEqual(db.deleteRepoData('github.com|default|acme/does-not-exist'), {
      deletedItems: 0,
      deletedEvents: 0,
      deletedLogs: 0,
      deletedOccupancies: 0,
    });

    const now = Date.now();
    const repo = 'acme/rollback-repo';
    const scopeKey = `github.com|default|${repo}`;
    db.upsertRepoItem({ scopeKey, repo, number: 5, kind: 'issue', title: 'Keep on rollback', state: 'open' }, now);
    db.recordLeaseWatchdog({ dedupKey: 'wd:rb:5', scopeKey, repo, number: 5, subscriptionId: 'sub:rb', unit: 'Worker-A', nonce: 'rb1', nowMs: now });
    db.registerActivePaneOwner(scopeKey, 'pane-rb', { conversationId: 'conv-rb', nowMs: now });
    db.setKv('factory_config_sync', { [scopeKey]: { lastImportedHash: 'rb-hash' } }, now);
    db.setKv('conversation_repo_bindings', { 'conv-rb': { scopeKey, repo, updatedAt: now } }, now);

    // Trigger SQLite abort mid-transaction during deleteRepoData
    db.conn.exec(`
      CREATE TRIGGER fail_lease_watchdog_delete BEFORE DELETE ON lease_watchdog_log
      BEGIN
        SELECT RAISE(ABORT, 'simulated deleteRepoData failure');
      END;
    `);
    assert.throws(() => db.deleteRepoData(scopeKey), /simulated deleteRepoData failure/);

    // Verify full rollback of both tables and all 3 KV entries
    assert.equal(db.listRepoItems({ scopeKey }).length, 1);
    assert.equal(db.listLeaseWatchdogLogs({ scopeKey }).length, 1);
    assert.equal(db.hasLiveActivePaneOwner(scopeKey, now), true);
    assert.deepEqual(db.getKv('factory_config_sync', {}), { [scopeKey]: { lastImportedHash: 'rb-hash' } });
    assert.deepEqual(db.getKv('conversation_repo_bindings', {}), { 'conv-rb': { scopeKey, repo, updatedAt: now } });
  } finally {
    cleanup();
  }

  // Verify line counts against scripts/file-size-baseline.json and schema version === 10
  assert.equal(LATEST_SCHEMA_VERSION, 10);
  const baseline = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'scripts/file-size-baseline.json'), 'utf8'));
  const lineCount = (rel) => {
    const text = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
  };
  assert.ok(lineCount('src/shared/db.mjs') <= 800, 'src/shared/db.mjs must be <= 800 lines');
  assert.ok(lineCount('src/shared/db/layer2-subscriptions.mjs') <= baseline.files['src/shared/db/layer2-subscriptions.mjs'] - 200);
  assert.ok(lineCount('src/shared/db/channels.mjs') <= baseline.files['src/shared/db/channels.mjs'] - 400);
  assert.ok(lineCount('src/shared/github-sync.mjs') <= baseline.files['src/shared/github-sync.mjs'] - 80);
  assert.ok(lineCount('src/shared/github-projects.mjs') <= baseline.files['src/shared/github-projects.mjs'] - 80);
  assert.ok(lineCount('src/shared/orchestrator.mjs') <= baseline.files['src/shared/orchestrator.mjs'] - 100);

  for (const newFile of [
    'src/shared/db/purge.mjs',
    'src/shared/db/pane-dispatch.mjs',
    'src/shared/db/lease-watchdog.mjs',
    'src/shared/db/task-threads.mjs',
    'src/shared/db/escalations.mjs',
    'src/shared/db/channel-inbox.mjs',
    'src/shared/github-sync-helpers.mjs',
    'src/shared/github-projects-helpers.mjs',
    'src/shared/ephemeral-cleanup.mjs',
  ]) {
    assert.ok(lineCount(newFile) <= baseline.newFileMaxLines, `${newFile} must be <= ${baseline.newFileMaxLines} lines`);
  }
});
