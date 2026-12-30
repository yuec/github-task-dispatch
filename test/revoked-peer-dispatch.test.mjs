import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDefaultConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { resolveDispatchRouteTarget } from '../src/shared/dispatch-routing.mjs';
import { executeDispatchTarget } from '../src/shared/dispatcher.mjs';
import { refreshHostDeliveries } from '../src/shared/host-delivery.mjs';
import {
  HostAdapterRegistry,
  antigravityAdapter,
  codexAdapter,
  deepseekHarnessAdapter,
} from '../src/shared/hosts/index.mjs';
import { performManualTrigger } from '../src/shared/operations/tasks.mjs';
import { processDueRetries } from '../src/shared/orchestrator.mjs';
import { isBindingTargetBusy } from '../src/shared/pending-rebinds-busy.mjs';
import { selectDispatchTargets } from '../src/shared/pool-scheduler.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const SCOPE_A = 'github.com|default|acme/app';
const CENTER_NODE = 'node:0000111122223333';
const REVOKED_NODE = 'node:b38ecbaa5531a273';
const ACTIVE_NODE = 'node:aaaa1111bbbb2222';
const CONV_ID = '11111111-2222-4333-8444-555555555555';

function makeTempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-323-'));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

function buildTestRegistry() {
  const registry = new HostAdapterRegistry();
  registry.register(antigravityAdapter);
  registry.register(codexAdapter);
  registry.register(deepseekHarnessAdapter);
  return registry;
}

function makeItem(number, extra = {}) {
  return {
    scope_key: SCOPE_A,
    git_host: 'github.com',
    account_id: 'default',
    repo: 'acme/app',
    number,
    kind: 'issue',
    title: `Task #${number}`,
    body: 'Regression test item',
    html_url: `https://github.com/acme/app/issues/${number}`,
    state: 'open',
    labels: ['stage:work'],
    stage: 'stage:work',
    ...extra,
  };
}

function seedClusterPeers(db, baseMs) {
  db.initOrGetClusterState({
    clusterId: 'cluster-323',
    centerNodeId: CENTER_NODE,
    nowMs: baseMs,
  });
  db.conn
    .prepare(
      `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
       VALUES (?, 'pem-rev', 'fp-rev', 'Revoked Codex', 'cluster-323', 'lan', ?, ?),
              (?, 'pem-act', 'fp-act', 'Active Codex', 'cluster-323', 'lan', ?, NULL)`
    )
    .run(REVOKED_NODE, baseMs, baseMs + 5000, ACTIVE_NODE, baseMs);
}

test('Issue #323 AC-1: resolveDispatchRouteTarget and executeDispatchTarget fail closed on revoked targetNodeId without creating pending_pane', async (t) => {
  const db = makeTempDb(t);
  const baseMs = 1_798_449_000_000;
  seedClusterPeers(db, baseMs);

  const cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.notifyDesktop = true;
  cfg.repos = [{ scopeKey: SCOPE_A, repo: 'acme/app' }];

  const hostRegistry = buildTestRegistry();

  for (const routeMode of ['per-role', 'ephemeral', 'active-pane', 'pool']) {
    const sub = {
      id: `sub:${routeMode}`,
      scopeKey: SCOPE_A,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/app',
      name: routeMode,
      unit: 'Worker-A',
      role: 'worker',
      enabled: true,
      routeMode,
      conversationId: routeMode === 'per-role' || routeMode === 'pool' ? CONV_ID : '',
      nodeId: REVOKED_NODE,
      hostId: 'codex',
      maxConcurrent: 1,
      cooldownSec: 0,
      rules: { itemKinds: ['issue'], allLabels: ['stage:work'], respectLeases: true },
    };
    const target = {
      status: 'ready',
      slot: 'default',
      routeMode,
      unit: 'Worker-A',
      memberId: routeMode === 'pool' ? 'w-a' : sub.id,
      conversationId: sub.conversationId,
      nodeId: '', // Verify empty member nodeId inheriting revoked parent subscription.nodeId is also blocked
      hostId: 'codex',
      model: 'inherit',
      fallbackModels: [],
      isEphemeral: routeMode === 'ephemeral',
    };

    const routeDecision = resolveDispatchRouteTarget({
      cfg,
      subscription: sub,
      target,
      controlNodeId: CENTER_NODE,
      db,
      hostRegistry,
    });
    assert.equal(routeDecision.revoked, true, `${routeMode} must resolve as revoked`);
    assert.equal(routeDecision.mode, 'revoked');
    assert.equal(routeDecision.directLocal, false);
    assert.equal(routeDecision.degradedReason, 'target_node_revoked');

    const dry = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target,
      item: makeItem(298),
      eventKey: `evt:323:dry:${routeMode}`,
      dryRun: true,
      nowMs: baseMs + 10_000,
    });
    assert.equal(dry.dispatched, false);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.status, 'failed');
    assert.equal(dry.code, 'target_node_revoked');
    assert.equal(dry.reason, 'target_node_revoked');
    assert.equal(db.getDispatchByEventKey(`evt:323:dry:${routeMode}`), null);

    let beforeDispatchCalls = 0;
    let execCalls = 0;
    let notifyCalls = 0;
    const res = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target,
      item: makeItem(298),
      eventKey: `evt:323:live:${routeMode}`,
      force: routeMode === 'pool', // Verify force=true also stays fail-closed
      beforeDispatch: async () => {
        beforeDispatchCalls += 1;
        return { ok: true };
      },
      execFn: async () => {
        execCalls += 1;
        return { stdout: '{}', stderr: '' };
      },
      notifyFn: async () => {
        notifyCalls += 1;
        return true;
      },
      nowMs: baseMs + 10_000,
    });

    assert.equal(res.dispatched, false);
    assert.equal(res.status, 'failed');
    assert.equal(res.code, 'target_node_revoked');
    assert.equal(res.reason, 'target_node_revoked');
    assert.equal(res.detail, 'target_node_revoked');
    assert.equal(res.targetNodeId, REVOKED_NODE);
    assert.equal(beforeDispatchCalls, 0, `${routeMode} must NOT acquire GitHub lease for revoked peer`);
    assert.equal(execCalls, 0, `${routeMode} must NOT execute host CLI for revoked peer`);
    assert.equal(notifyCalls, 0, `${routeMode} must NOT emit desktop notification for revoked peer`);

    const logged = db.getDispatchByEventKey(`evt:323:live:${routeMode}`);
    assert.ok(logged, `${routeMode} should record terminal failed audit row`);
    assert.equal(logged.status, 'failed');
    assert.equal(logged.detail, 'target_node_revoked');
    assert.equal(logged.next_retry_at, 0);
    assert.notEqual(logged.status, 'pending_pane');
  }

  // Zero pending_pane or worker_occupancy rows were created
  assert.equal(db.listPendingPaneDispatches({ scopeKey: SCOPE_A }).length, 0);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, nowMs: baseMs + 10_000 }).length, 0);

  // processDueRetries must NOT retry target_node_revoked rows
  const retried = await processDueRetries(db, cfg, { nowMs: baseMs + 500_000 });
  assert.equal(retried.length, 0);

  // notify-only and centerNodeId remain unaffected
  let notifyOnlyCount = 0;
  const notifyRes = await executeDispatchTarget(db, cfg, {
    subscription: {
      id: 'sub:notify',
      scopeKey: SCOPE_A,
      repo: 'acme/app',
      unit: 'Notifier',
      role: 'custom',
      routeMode: 'notify-only',
      nodeId: REVOKED_NODE,
    },
    target: { status: 'ready', slot: 'default', routeMode: 'notify-only', unit: 'Notifier', nodeId: REVOKED_NODE },
    item: makeItem(299),
    eventKey: 'evt:323:notify-only',
    notifyFn: async () => {
      notifyOnlyCount += 1;
      return true;
    },
    nowMs: baseMs + 10_000,
  });
  assert.equal(notifyRes.status, 'notified');
  assert.equal(notifyOnlyCount, 1);

  // Safety check: missing trusted_peers table or mock db without .conn never throws
  const routeNoDb = resolveDispatchRouteTarget({
    cfg,
    subscription: { routeMode: 'per-role', nodeId: REVOKED_NODE, hostId: 'codex' },
    target: { status: 'ready', routeMode: 'per-role', nodeId: REVOKED_NODE, hostId: 'codex' },
    controlNodeId: CENTER_NODE,
    db: null,
    hostRegistry,
  });
  assert.equal(routeNoDb.mode, 'pending_pane');
});

test('Issue #323 AC-1/AC-4: pool-scheduler skips revoked pool members when healthy members exist, fails closed when all are revoked, and allows re-paired peers', async (t) => {
  const db = makeTempDb(t);
  const baseMs = 1_798_449_000_000;
  seedClusterPeers(db, baseMs);

  const cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.notifyDesktop = false;
  cfg.repos = [{ scopeKey: SCOPE_A, repo: 'acme/app' }];

  const item = makeItem(302);
  db.upsertRepoItem(item, baseMs + 10_000);

  // 1. Mixed pool: revoked Worker-A + active Worker-B -> selects healthy Worker-B cleanly
  const mixedPoolSub = {
    id: 'sub:mixed-pool',
    scopeKey: SCOPE_A,
    gitHost: 'github.com',
    accountId: 'default',
    repo: 'acme/app',
    unit: 'WorkerPool',
    role: 'worker',
    enabled: true,
    routeMode: 'pool',
    maxConcurrent: 1,
    cooldownSec: 0,
    rules: { itemKinds: ['issue'], allLabels: ['stage:work'], respectLeases: false },
    poolMembers: [
      {
        memberId: 'w-revoked',
        unit: 'Worker-Revoked',
        windowMode: 'bound',
        conversationId: CONV_ID,
        nodeId: REVOKED_NODE,
        hostId: 'codex',
        maxConcurrent: 1,
      },
      {
        memberId: 'w-active',
        unit: 'Worker-Active',
        windowMode: 'bound',
        conversationId: CONV_ID,
        nodeId: ACTIVE_NODE,
        hostId: 'codex',
        maxConcurrent: 1,
      },
    ],
  };

  const mixedTargets = selectDispatchTargets(db, mixedPoolSub, item, {}, { nowMs: baseMs + 10_000 }).targets;
  assert.equal(mixedTargets.length, 1);
  assert.equal(mixedTargets[0].status, 'ready');
  assert.equal(mixedTargets[0].memberId, 'w-active');
  assert.equal(mixedTargets[0].nodeId, ACTIVE_NODE);

  // 2. All-revoked pool -> scheduler returns failed/target_node_revoked and manual trigger does not queue pending_pane
  const revokedOnlySub = {
    ...mixedPoolSub,
    id: 'sub:revoked-only-pool',
    poolMembers: [mixedPoolSub.poolMembers[0]],
  };
  cfg.subscriptions = [revokedOnlySub];

  const revokedTargets = selectDispatchTargets(db, revokedOnlySub, item, {}, { nowMs: baseMs + 10_000 }).targets;
  assert.equal(revokedTargets.length, 1);
  assert.equal(revokedTargets[0].status, 'failed');
  assert.equal(revokedTargets[0].reason, 'target_node_revoked');

  const manualRes = await performManualTrigger(db, cfg, {
    scopeKey: SCOPE_A,
    repo: 'acme/app',
    number: 302,
    subscriptionId: revokedOnlySub.id,
    force: true,
  });
  assert.equal(manualRes.dispatched, false);
  assert.equal(manualRes.status, 'failed');
  assert.equal(manualRes.code, 'target_node_revoked');
  assert.equal(db.listPendingPaneDispatches({ scopeKey: SCOPE_A }).length, 0);

  // 3. Re-pair REVOKED_NODE (revoked_at = NULL) -> pool dispatches normally into pending_pane
  db.conn.prepare('UPDATE trusted_peers SET revoked_at = NULL WHERE node_id = ?').run(REVOKED_NODE);
  const repairedTargets = selectDispatchTargets(db, revokedOnlySub, item, {}, { nowMs: baseMs + 20_000 }).targets;
  assert.equal(repairedTargets.length, 1);
  assert.equal(repairedTargets[0].status, 'ready');
  assert.equal(repairedTargets[0].nodeId, REVOKED_NODE);

  const repairedDispatch = await executeDispatchTarget(db, cfg, {
    subscription: revokedOnlySub,
    target: repairedTargets[0],
    item,
    eventKey: 'evt:323:repaired:302',
    notifyFn: async () => true,
    nowMs: baseMs + 20_000,
  });
  assert.equal(repairedDispatch.dispatched, true);
  assert.equal(repairedDispatch.status, 'pending_pane');
  assert.equal(db.listPendingPaneDispatches({ scopeKey: SCOPE_A }).length, 1);

  const busyAfterRepair = isBindingTargetBusy({
    conn: db.conn,
    subscription: revokedOnlySub,
    member: revokedOnlySub.poolMembers[0],
    centerNodeId: CENTER_NODE,
    nowMs: baseMs + 20_100,
  });
  assert.equal(busyAfterRepair, true);
});

test('Issue #323 AC-2/AC-3/AC-4: reconciles post-revocation pending_pane orphans (#2192/#2197) and clears isBindingTargetBusy', async (t) => {
  const db = makeTempDb(t);
  const baseMs = 1_798_449_000_000;
  const revokedAt = baseMs + 434_269; // Mirrors 2026-12-28 17:17:14
  seedClusterPeers(db, baseMs);
  db.conn.prepare('UPDATE trusted_peers SET revoked_at = ? WHERE node_id = ?').run(revokedAt, REVOKED_NODE);

  const sub = {
    id: 'sub:acme__app:worker',
    scopeKey: SCOPE_A,
    repo: 'acme/app',
    unit: 'Worker-A',
    role: 'worker',
    routeMode: 'per-role',
    nodeId: REVOKED_NODE,
    hostId: 'codex',
    conversationId: CONV_ID,
  };

  // Seed post-revocation mis-dispatched pending_pane rows + occupancy (mirrors #2192 & #2197)
  for (const [idx, num] of [298, 302].entries()) {
    const createdAt = revokedAt + (idx + 1) * 600_000;
    const evKey = `evt:323:orphan:${num}`;
    db.claimDispatchEvent({
      eventKey: evKey,
      subscriptionId: sub.id,
      scopeKey: SCOPE_A,
      repo: 'acme/app',
      number: num,
      unit: 'Worker-A',
      routeMode: 'per-role',
      targetNodeId: REVOKED_NODE,
      targetHostId: 'codex',
      nowMs: createdAt,
    });
    db.updateDispatchStatus(
      evKey,
      'pending_pane',
      { detail: 'Remote pending_pane', targetConversationId: CONV_ID },
      createdAt
    );
    db.acquireOccupancy({
      memberId: sub.id,
      subscriptionId: sub.id,
      scopeKey: SCOPE_A,
      repo: 'acme/app',
      number: num,
      slot: 'default',
      conversationId: CONV_ID,
      deliveryId: '',
      unit: 'Worker-A',
      targetNodeId: REVOKED_NODE,
      targetHostId: 'codex',
      nowMs: createdAt,
    });
  }

  // Healthy active-node row must remain untouched
  db.claimDispatchEvent({
    eventKey: 'evt:323:healthy:305',
    subscriptionId: 'sub:acme__app:active',
    scopeKey: SCOPE_A,
    repo: 'acme/app',
    number: 305,
    unit: 'Worker-B',
    routeMode: 'per-role',
    targetNodeId: ACTIVE_NODE,
    targetHostId: 'codex',
    nowMs: revokedAt + 1_300_000,
  });
  db.updateDispatchStatus(
    'evt:323:healthy:305',
    'pending_pane',
    { detail: 'Remote pending_pane', targetConversationId: CONV_ID },
    revokedAt + 1_300_000
  );

  // Even before refreshHostDeliveries runs, dispatch_log rows on revoked peer are ignored by NOT_REVOKED_PEER_DISPATCH_SQL
  assert.equal(
    isBindingTargetBusy({
      conn: db.conn,
      subscription: { ...sub, id: 'sub:acme__app:no-occ' },
      centerNodeId: CENTER_NODE,
      nowMs: revokedAt + 1_400_000,
    }),
    false
  );

  await refreshHostDeliveries(db, antigravityAdapter, revokedAt + 1_500_000);

  for (const num of [298, 302]) {
    const row = db.getDispatchByEventKey(`evt:323:orphan:${num}`);
    assert.equal(row.status, 'failed');
    assert.equal(row.detail, 'target_node_revoked');
    assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: num, nowMs: revokedAt + 1_500_000 }).length, 0);
  }
  assert.equal(db.getDispatchByEventKey('evt:323:healthy:305').status, 'pending_pane');

  // After reconciliation, isBindingTargetBusy is completely unblocked (no occupancy, no active dispatch)
  assert.equal(
    isBindingTargetBusy({
      conn: db.conn,
      subscription: sub,
      centerNodeId: CENTER_NODE,
      nowMs: revokedAt + 1_500_000,
    }),
    false
  );
  // Active peer remains busy
  assert.equal(
    isBindingTargetBusy({
      conn: db.conn,
      subscription: { ...sub, id: 'sub:acme__app:active', nodeId: ACTIVE_NODE },
      centerNodeId: CENTER_NODE,
      nowMs: revokedAt + 1_500_000,
    }),
    true
  );
});
