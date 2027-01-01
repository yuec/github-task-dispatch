import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { normalizeConfig, removeRepo } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-db-test-'));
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

test('2-layer SQLite shares Layer 1 facts while 100% isolating Layer 2 across 4 roles', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const repo = 'acme/factory-app';
    const scopeKey = `github.com|default|${repo}`;
    const now = Date.now();

    // Insert 1 shared Layer 1 issue & 1 event
    db.upsertRepoItem(
      {
        scopeKey,
        repo,
        number: 42,
        kind: 'issue',
        title: 'Implement OAuth token rotation',
        body: 'Acceptance criteria: ...',
        state: 'open',
        labels: ['stage:work', 'P0', 'track:full'],
        stage: 'stage:work',
        priority: 'P0',
        priority_rank: 0,
        track: 'track:full',
        updated_at_ms: now,
      },
      now
    );

    db.upsertRepoEvents(scopeKey, 42, [
      {
        event_uid: 'comment:1001',
        event_type: 'comment',
        author_login: 'github-actions[bot]',
        is_bot: true,
        body: '<!-- wake:worker:auto -->\n<!-- wake:control:audit -->\nReady for execution',
        created_at_iso: new Date(now).toISOString(),
        created_at_ms: now,
      },
    ]);

    // Configure 4 distinct role subscriptions on the exact same repo
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      repos: [{ repo, alias: 'factory-app', enabled: true, allowSelfWakeMarkers: true }],
      subscriptions: [
        {
          id: 'sub:control',
          repo,
          name: 'Control',
          unit: 'Control',
          role: 'control',
          routeMode: 'per-role',
          conversationId: 'conv-control',
          rules: {
            itemKinds: ['issue'],
            anyLabels: ['stage:spec', 'stage:blocked'],
            wakeAgentIds: ['control'],
          },
        },
        {
          id: 'sub:planner',
          repo,
          name: 'Planner',
          unit: 'Planner',
          role: 'planner',
          routeMode: 'per-role',
          conversationId: 'conv-planner',
          rules: { itemKinds: ['issue'], allLabels: ['stage:plan'], wakeAgentIds: ['planner'] },
        },
        {
          id: 'sub:sensor',
          repo,
          name: 'Sensor',
          unit: 'Sensor',
          role: 'sensor',
          routeMode: 'notify-only',
          rules: { itemKinds: ['issue'], allLabels: ['stage:sensor'], wakeAgentIds: ['sensor'] },
        },
        {
          id: 'sub:worker',
          repo,
          name: 'Worker Pool',
          unit: 'Worker',
          role: 'worker',
          routeMode: 'pool',
          rules: { itemKinds: ['issue'], allLabels: ['stage:work'], wakeAgentIds: ['worker'] },
          poolMembers: [
            { memberId: 'worker-a', unit: 'Worker-A', conversationId: 'conv-worker-a' },
          ],
        },
      ],
    });

    const sentCalls = [];
    const execFn = async (bin, args) => {
      sentCalls.push({ bin, args });
      return { stdout: 'ok', stderr: '' };
    };

    const res = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      authLogin: 'yuec',
      nowMs: now,
      execFn,
    });

    // Verify Layer 1 contains only ONE row for (acme/factory-app, 42)
    assert.equal(db.listRepoItems({ scopeKey }).length, 1);

    // Control matched wake:control:audit -> conv-control
    // Worker matched stage:work -> conv-worker-a (and wake:worker:auto hits cooldown cleanly)
    const sentLogs = db.listDispatchLogs({ scopeKey, number: 42 }).filter((l) => l.status === 'sent');
    const targetConvs = new Set(sentLogs.map((l) => l.target_conversation_id));
    assert.equal(targetConvs.has('conv-control'), true);
    assert.equal(targetConvs.has('conv-worker-a'), true);

    // Layer 2 subscription_items are isolated: marking Control read does NOT affect Worker unread
    db.upsertSubscriptionItem('sub:control', scopeKey, 42, { unread_count: 0, last_read_at: now + 10 }, now + 10);
    const ctrlSubState = db.getSubscriptionItem('sub:control', scopeKey, 42);
    const workerSubState = db.getSubscriptionItem('sub:worker', scopeKey, 42);
    const plannerSubState = db.getSubscriptionItem('sub:planner', scopeKey, 42);

    assert.equal(ctrlSubState.unread_count, 0);
    assert.equal(workerSubState.unread_count, 1);
    assert.equal(plannerSubState.unread_count, 0);
    assert.equal(plannerSubState.last_dispatched_at, 0);
    assert.ok(res.dispatched.length >= 2);
  } finally {
    cleanup();
  }
});

test('db.deleteRepoData purges all cached tables & active_pane_owners for deleted repo without touching others', () => {
  const { db, cleanup } = createTempDb();
  try {
    const now = Date.now();
    for (const r of ['acme/old-repo', 'acme/keep-repo']) {
      const sk = `github.com|default|${r}`;
      db.upsertRepoSyncState(sk, { etag: '"e1"', last_poll_at: now }, now);
      db.upsertRepoItem({ scopeKey: sk, repo: r, number: 1, kind: 'issue', title: `Task ${r}`, state: 'open' }, now);
      db.upsertRepoEvents(sk, 1, [{ event_uid: 'c1', author_login: 'alice', body: 'hi', created_at_ms: now }]);
      db.upsertSubscriptionItem(`sub:${r}:coder`, sk, 1, { unread_count: 2 }, now);
      db.setLabelEpoch(`sub:${r}:coder`, sk, 1, 'stage_rule', { isActive: true, epoch: 1 }, now);
      db.acquireOccupancy({ memberId: `m:${r}`, subscriptionId: `sub:${r}:coder`, scopeKey: sk, repo: r, number: 1, slot: 'default', unit: 'Coder', nowMs: now });
      db.claimDispatchEvent({ eventKey: `ev:${r}:1`, subscriptionId: `sub:${r}:coder`, scopeKey: sk, repo: r, number: 1, nowMs: now });
      db.registerActivePaneOwner(sk, 'pane-1', { conversationId: 'conv-1', nowMs: now });
    }

    const oldScope = 'github.com|default|acme/old-repo';
    const keepScope = 'github.com|default|acme/keep-repo';
    const purged = db.deleteRepoData(oldScope);
    assert.equal(purged.deletedItems, 1);
    assert.equal(purged.deletedEvents, 1);
    assert.equal(purged.deletedLogs, 1);
    assert.equal(purged.deletedOccupancies, 1);

    assert.equal(db.listRepoItems({ scopeKey: oldScope }).length, 0);
    assert.equal(db.listRepoEvents(oldScope, 1).length, 0);
    assert.equal(db.listDispatchLogs({ scopeKey: oldScope }).length, 0);
    assert.equal(db.listActiveOccupancy({ scopeKey: oldScope }).length, 0);
    assert.equal(db.getLabelEpoch('sub:acme/old-repo:coder', oldScope, 1, 'stage_rule').epoch, 0);
    assert.equal(db.hasLiveActivePaneOwner(oldScope, now), false);

    // Other repo remains completely intact
    assert.equal(db.listRepoItems({ scopeKey: keepScope }).length, 1);
    assert.equal(db.listRepoEvents(keepScope, 1).length, 1);
    assert.equal(db.listDispatchLogs({ scopeKey: keepScope }).length, 1);
    assert.equal(db.listActiveOccupancy({ scopeKey: keepScope }).length, 1);
    assert.equal(db.hasLiveActivePaneOwner(keepScope, now), true);

    // removeRepo supports both owner/name and repo:owner/name id
    const cfg = normalizeConfig({
      repos: [{ repo: 'acme/old-repo' }, { repo: 'acme/keep-repo' }],
      subscriptions: [
        { id: 's1', repo: 'acme/old-repo', unit: 'Coder' },
        { id: 's2', repo: 'acme/keep-repo', unit: 'Coder' },
      ],
    });
    const r1 = removeRepo(cfg, 'repo:acme/old-repo');
    assert.equal(r1.removed, true);
    assert.equal(r1.removedRepo, 'acme/old-repo');
    assert.equal(r1.config.repos.length, 1);
    assert.equal(r1.config.subscriptions.length, 1);
    assert.equal(r1.config.subscriptions[0].repo, 'acme/keep-repo');

    const r2 = removeRepo(cfg, 'acme/keep-repo');
    assert.equal(r2.removed, true);
    assert.equal(r2.removedRepo, 'acme/keep-repo');
    assert.equal(r2.config.subscriptions.length, 1);
  } finally {
    cleanup();
  }
});

test('src/shared/db.mjs facade preserves exports and src/shared/db/*.mjs remain acyclic and clean', async () => {
  const dbMod = await import('../src/shared/db.mjs');
  for (const key of [
    'DispatchDb',
    'getSharedDb',
    'closeSharedDb',
    'SCHEMA_MIGRATIONS',
    'LATEST_SCHEMA_VERSION',
    'runSchemaMigrations',
    'PANE_OWNER_TTL_MS',
    'PANE_CLAIM_TTL_MS',
    'readUserVersion',
    'ensureColumn',
  ]) {
    assert.ok(key in dbMod, `src/shared/db.mjs must export ${key}`);
  }
  assert.equal(dbMod.LATEST_SCHEMA_VERSION, 12);
  assert.equal(dbMod.PANE_OWNER_TTL_MS, 90_000);
  assert.equal(dbMod.PANE_CLAIM_TTL_MS, 60_000);

  // Verify expected modular files exist, have no circular imports among src/shared/db/*, and pass hygiene checks
  const dbDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/shared/db');
  const expectedFiles = [
    'schema.mjs',
    'migrations.mjs',
    'migration-v8.mjs',
    'migration-v8-context.mjs',
    'migration-v8-kv.mjs',
    'migration-v9.mjs',
    'migration-v10.mjs',
    'migration-v11.mjs',
    'migration-v12.mjs',
    'host-runtimes.mjs',
    'cluster-state.mjs',
    'coordination.mjs',
    'layer1-repos.mjs',
    'layer2-subscriptions.mjs',
    'occupancy-alerts.mjs',
    'pane-dispatch.mjs',
    'lease-watchdog.mjs',
    'channels.mjs',
    'channel-inbox.mjs',
    'task-threads.mjs',
    'escalations.mjs',
    'prune-orphans.mjs',
    'purge.mjs',
    'delivery-audit.mjs',
  ];
  const actualFiles = fs
    .readdirSync(dbDir)
    .filter((f) => f.endsWith('.mjs'))
    .sort();
  assert.deepEqual(actualFiles, [...expectedFiles].sort());
  const graph = new Map();
  for (const file of expectedFiles) {
    const content = fs.readFileSync(path.join(dbDir, file), 'utf8');
    assert.equal(content.includes('\u00B7'), false, `${file} must not contain U+00B7`);
    assert.equal(/(xoxb|xapp|xoxe-1)-[0-9]{6,}/.test(content), false, `${file} must not contain Slack tokens`);
    assert.equal(/\b(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/.test(content), false, `${file} must not contain GitHub tokens`);
    const deps = [];
    for (const m of content.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)) {
      deps.push(m[1]);
    }
    graph.set(file, deps);
  }

  // DFS cycle detection across src/shared/db/*.mjs
  const visiting = new Set();
  const visited = new Set();
  function hasCycle(node) {
    if (visiting.has(node)) return true;
    if (visited.has(node)) return false;
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (hasCycle(dep)) return true;
    }
    visiting.delete(node);
    visited.add(node);
    return false;
  }
  for (const file of expectedFiles) {
    assert.equal(hasCycle(file), false, `src/shared/db/${file} must not participate in a dependency cycle`);
  }
});
