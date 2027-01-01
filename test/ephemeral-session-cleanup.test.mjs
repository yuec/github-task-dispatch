import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createDefaultConfig,
  loadConfig,
  saveConfig,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { deepseekHarnessAdapter } from '../src/shared/hosts/index.mjs';
import { cleanupFinishedEphemeralSessions, runTickOnce, syncEphemeralDeleteBaseline } from '../src/shared/orchestrator.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-ephem-cleanup-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const db = new DispatchDb(dbPath);
  return {
    dir,
    dbPath,
    cfgPath,
    db,
    cleanup: () => {
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedItem(db, { repo = 'acme/app', scopeKey = '', number, state = 'open', labels = [], stage = '', updatedAtMs = 1000 }) {
  db.upsertRepoItem(
    {
      scopeKey: scopeKey || `github.com|default|${repo}`,
      repo,
      number,
      kind: 'issue',
      title: `Issue #${number}`,
      body: '',
      state,
      is_draft: false,
      is_merged: false,
      author_login: 'alice',
      html_url: `https://github.com/${repo}/issues/${number}`,
      labels,
      assignees: [],
      reviewers: [],
      stage,
      priority: 'P2',
      priority_rank: 2,
      track: 'track:fast',
      is_best_of_2: false,
      has_winner: false,
      has_human_override: false,
      active_leases: {},
      updated_at_iso: new Date(updatedAtMs).toISOString(),
      updated_at_ms: updatedAtMs,
    },
    updatedAtMs
  );
}

function seedDispatch(
  db,
  {
    eventKey,
    subscriptionId = 'sub:acme__app:worker',
    repo = 'acme/app',
    scopeKey = '',
    number,
    unit = 'Worker-A',
    slot = 'default',
    routeMode = 'ephemeral',
    conversationId,
    status = 'sent',
    nowMs = 1000,
  }
) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId,
    scopeKey: scopeKey || `github.com|default|${repo}`,
    repo,
    number,
    unit,
    slot,
    routeMode,
    nowMs,
  });
  db.updateDispatchStatus(eventKey, status, { targetConversationId: conversationId }, nowMs);
}

function makeMockAdapter({
  id = 'mock-host',
  sessionCleanup = 'archive-and-delete',
  statusById = {},
  archiveResultById = {},
  deleteResultById = {},
} = {}) {
  const calls = [];
  return {
    calls,
    adapter: {
      id,
      name: 'Mock Host',
      capabilities: {
        dispatchTransport: 'cli-session',
        livenessProbe: 'api',
        uiSurface: 'native-sidebar',
        lifecycleHooks: 'native-hook',
        sidecarHost: 'native-sidecar',
        sidecarControl: 'native',
        receiptProbe: 'none',
        replyRelay: 'none',
        sessionCleanup,
      },
      resolveDataDir: () => '/tmp/mock',
      isOwnPluginDataDir: () => false,
      getRuntimeStatus: () => ({ id, label: 'mock', bin: '/bin/true', found: true }),
      getCliCommand: () => 'mock-cli',
      isActiveInEnv: () => true,
      detectSessionId: () => '',
      extractMetaConversationId: () => '',
      getUiToolMeta: () => ({}),
      getHandshakeFallbackHint: () => '',
      getDefaultView: () => '',
      getToolchainExtras: () => ({}),
      getConversationEnvVar: () => 'MOCK_CONV',
      createSession: async () => ({ sessionId: 'new-sess' }),
      sendMessage: async () => ({}),
      listSessions: async () => ({ available: true, sessions: [] }),
      getSessionStatus: async ({ sessionId }) => {
        calls.push({ op: 'status', sessionId });
        if (typeof statusById[sessionId] === 'function') {
          return statusById[sessionId]();
        }
        return statusById[sessionId] || { ok: true, status: 'idle', runState: 'IDLE', archived: false };
      },
      archiveSession: async ({ sessionId }) => {
        calls.push({ op: 'archive', sessionId });
        if (typeof archiveResultById[sessionId] === 'function') {
          return archiveResultById[sessionId]();
        }
        return archiveResultById[sessionId] || { ok: true, status: 'archived' };
      },
      deleteSession: async ({ sessionId }) => {
        calls.push({ op: 'delete', sessionId });
        if (typeof deleteResultById[sessionId] === 'function') {
          return deleteResultById[sessionId]();
        }
        return deleteResultById[sessionId] || { ok: true, status: 'deleted' };
      },
    },
  };
}

function makeBaseCfg(overrides = {}) {
  const cfg = createDefaultConfig();
  cfg.dispatchEnabled = false;
  cfg.repos = [{ id: 'repo:acme/app', repo: 'acme/app', alias: 'app', localPath: '', enabled: true }];
  cfg.subscriptions = [
    {
      id: 'sub:acme__app:control',
      repo: 'acme/app',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      conversationId: 'conv-bound-control',
      rules: { itemKinds: ['issue'], allLabels: ['stage:intake'], anyLabels: [], excludeLabels: [] },
    },
    {
      id: 'sub:acme__app:worker',
      repo: 'acme/app',
      name: 'Worker',
      unit: 'Worker-Pool',
      role: 'worker',
      enabled: true,
      routeMode: 'pool',
      poolMembers: [
        { memberId: 'worker-a', unit: 'Worker-A', windowMode: 'ephemeral', conversationId: '', enabled: true },
        { memberId: 'worker-b', unit: 'Worker-B', windowMode: 'bound', conversationId: 'conv-bound-pool', enabled: true },
      ],
      rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [] },
    },
  ];
  return { ...cfg, ...overrides };
}

test('cleanupFinishedEphemeralSessions enforces archive/keep/delete policies, 4 safety boundaries, and idempotency', async () => {
  const env = makeTempEnv('gtd-cleanup-core-');
  try {
    const t0 = 1_700_000_000_000;
    const cfg = makeBaseCfg();

    // 1. Finished because task moved from stage:work -> stage:judge
    seedItem(env.db, { number: 101, state: 'open', labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 - 60_000 });
    seedDispatch(env.db, { eventKey: 'ev-101', number: 101, conversationId: 'conv-eph-left-stage', nowMs: t0 - 70_000 });

    // 2. Finished because issue is closed
    seedItem(env.db, { number: 102, state: 'closed', labels: ['stage:work'], stage: 'stage:work', updatedAtMs: t0 - 50_000 });
    seedDispatch(env.db, { eventKey: 'ev-102', number: 102, conversationId: 'conv-eph-closed', nowMs: t0 - 55_000 });

    // 3. Finished because stage:done
    seedItem(env.db, { number: 103, state: 'open', labels: ['stage:done'], stage: 'stage:done', updatedAtMs: t0 - 40_000 });
    seedDispatch(env.db, { eventKey: 'ev-103', number: 103, conversationId: 'conv-eph-done', nowMs: t0 - 45_000 });

    // 4. NOT finished: still in stage:work (must NEVER be touched even if occupancy expired)
    seedItem(env.db, { number: 104, state: 'open', labels: ['stage:work'], stage: 'stage:work', updatedAtMs: t0 - 30_000 });
    seedDispatch(env.db, { eventKey: 'ev-104', number: 104, conversationId: 'conv-eph-still-in-work', nowMs: t0 - 35_000 });

    // 5. Protected: active occupancy even though task left worker stage (open in stage:judge)
    seedItem(env.db, { number: 105, state: 'open', labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 - 20_000 });
    seedDispatch(env.db, { eventKey: 'ev-105', number: 105, conversationId: 'conv-eph-active-occ', nowMs: t0 - 25_000 });
    env.db.acquireOccupancy({
      memberId: 'worker-a',
      subscriptionId: 'sub:acme__app:worker',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 105,
      slot: 'default',
      conversationId: 'conv-eph-active-occ',
      unit: 'Worker-A',
      ttlMs: 30 * 60_000,
      nowMs: t0,
    });

    // 6. Protected: bound pool conversationId even if also logged as ephemeral
    seedItem(env.db, { number: 106, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 15_000 });
    seedDispatch(env.db, { eventKey: 'ev-106', number: 106, conversationId: 'conv-bound-pool', nowMs: t0 - 15_000 });

    // 7. Protected: NULL route_mode row with same conversationId (Judge hardening check)
    seedItem(env.db, { number: 107, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
    seedDispatch(env.db, { eventKey: 'ev-107-ephem', number: 107, conversationId: 'conv-mixed-null-mode', routeMode: 'ephemeral', nowMs: t0 - 10_000 });
    env.db.conn.prepare(
      `INSERT INTO dispatch_log (event_key, subscription_id, scope_key, repo, number, unit, slot, route_mode, target_conversation_id, status, created_at, updated_at)
       VALUES ('ev-107-null', 'sub:acme__app:control', 'github.com|default|acme/app', 'acme/app', 107, 'Control', 'default', NULL, 'conv-mixed-null-mode', 'sent', ?, ?)`
    ).run(t0 - 9_000, t0 - 9_000);

    // 8. Busy on first check (via getSessionStatus), idle on second check -> retry next tick
    let conv108Checks = 0;
    seedItem(env.db, { number: 108, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
    seedDispatch(env.db, { eventKey: 'ev-108', number: 108, conversationId: 'conv-eph-busy-then-idle', nowMs: t0 - 12_000 });

    // 9. Already 404 on host -> idempotent not_found
    seedItem(env.db, { number: 109, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
    seedDispatch(env.db, { eventKey: 'ev-109', number: 109, conversationId: 'conv-eph-not-found', nowMs: t0 - 12_000 });

    // 10. Busy in localConversations snapshot
    seedItem(env.db, { number: 110, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
    seedDispatch(env.db, { eventKey: 'ev-110', number: 110, conversationId: 'conv-eph-snapshot-busy', nowMs: t0 - 12_000 });

    const mock = makeMockAdapter({
      statusById: {
        'conv-eph-busy-then-idle': () => {
          conv108Checks += 1;
          return conv108Checks === 1
            ? { ok: true, status: 'busy', runState: 'RUNNING', archived: false }
            : { ok: true, status: 'idle', runState: 'IDLE', archived: false };
        },
        'conv-eph-not-found': { ok: true, status: 'not_found' },
      },
    });

    // A. keep policy skips everything with 0 adapter calls
    const keepRes = await cleanupFinishedEphemeralSessions(
      env.db,
      { ...cfg, ephemeralSessionCleanup: 'keep' },
      { nowMs: t0, hostAdapter: mock.adapter }
    );
    assert.equal(keepRes.skipped, true);
    assert.equal(keepRes.reason, 'keep_policy');
    assert.equal(mock.calls.length, 0);

    // B. archive (default) via runTickOnce
    const tick1 = await runTickOnce(env.db, cfg, {
      nowMs: t0,
      skipSync: true,
      skipProjectSync: true,
      includeChannels: false,
      hostAdapter: mock.adapter,
      localConversations: [{ id: 'conv-eph-snapshot-busy', runState: 'RUNNING' }],
    });
    assert.equal(tick1.sessionCleanup.mode, 'archive');
    assert.equal(tick1.sessionCleanup.cleanedCount, 3);
    assert.equal(tick1.sessionCleanup.notFoundCount, 1);
    assert.equal(tick1.sessionCleanup.busyCount, 2);

    const archivedIds = mock.calls.filter((c) => c.op === 'archive').map((c) => c.sessionId).sort();
    assert.deepEqual(archivedIds, ['conv-eph-closed', 'conv-eph-done', 'conv-eph-left-stage']);
    // Protected & in-stage sessions NEVER queried or archived
    const touchedIds = new Set(mock.calls.map((c) => c.sessionId));
    assert.equal(touchedIds.has('conv-eph-still-in-work'), false);
    assert.equal(touchedIds.has('conv-eph-active-occ'), false);
    assert.equal(touchedIds.has('conv-bound-pool'), false);
    assert.equal(touchedIds.has('conv-bound-control'), false);
    assert.equal(touchedIds.has('conv-mixed-null-mode'), false);
    assert.equal(touchedIds.has('conv-eph-snapshot-busy'), false, 'snapshot-busy must not call getSessionStatus or archive');

    // C. Second tick: completed (archived/not_found) sessions are deduplicated; busy-then-idle is now archived
    mock.calls.length = 0;
    const tick2 = await runTickOnce(env.db, cfg, {
      nowMs: t0 + 5_000,
      skipSync: true,
      skipProjectSync: true,
      includeChannels: false,
      hostAdapter: mock.adapter,
      localConversations: [{ id: 'conv-eph-snapshot-busy', runState: 'IDLE' }],
    });
    assert.equal(tick2.sessionCleanup.cleanedCount, 2);
    assert.deepEqual(
      mock.calls.filter((c) => c.op === 'archive').map((c) => c.sessionId).sort(),
      ['conv-eph-busy-then-idle', 'conv-eph-snapshot-busy']
    );

    // D. Third tick: 0 remaining calls (all completed in kv_store)
    mock.calls.length = 0;
    const tick3 = await runTickOnce(env.db, cfg, {
      nowMs: t0 + 10_000,
      skipSync: true,
      skipProjectSync: true,
      includeChannels: false,
      hostAdapter: mock.adapter,
    });
    assert.equal(tick3.sessionCleanup.processed, 0);
    assert.equal(mock.calls.length, 0);
  } finally {
    env.cleanup();
  }
});

test('delete mode never deletes historical sessions before ephemeralSessionCleanupUpdatedAt and only deletes newly finished sessions', async () => {
  const env = makeTempEnv('gtd-cleanup-delete-');
  try {
    const tSwitch = 1_700_100_000_000;
    const cfg = makeBaseCfg({
      ephemeralSessionCleanup: 'delete',
      ephemeralSessionCleanupUpdatedAt: tSwitch,
    });

    // Historical closed session before tSwitch -> MUST NOT be deleted
    seedItem(env.db, { number: 201, state: 'closed', labels: [], stage: '', updatedAtMs: tSwitch - 50_000 });
    seedDispatch(env.db, { eventKey: 'ev-201', number: 201, conversationId: 'conv-hist-before-switch', nowMs: tSwitch - 60_000 });

    // Dispatched BEFORE tSwitch, finished AFTER tSwitch (stage transition exited at tSwitch + 5_000) -> MUST be deleted
    seedItem(env.db, { number: 202, state: 'open', labels: ['stage:work'], stage: 'stage:work', updatedAtMs: tSwitch - 10_000 });
    seedDispatch(env.db, { eventKey: 'ev-202', number: 202, conversationId: 'conv-inflight-finished-after', nowMs: tSwitch - 10_000 });
    env.db.setLabelEpoch('sub:acme__app:worker', 'github.com|default|acme/app', 202, 'stage_rule', { isActive: true, epoch: 1 }, tSwitch - 10_000);
    // Simulate task leaving stage:work -> stage:judge after tSwitch (advancing label_epochs like rule-engine.mjs)
    seedItem(env.db, { number: 202, state: 'open', labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: tSwitch + 5_000 });
    env.db.setLabelEpoch('sub:acme__app:worker', 'github.com|default|acme/app', 202, 'stage_rule', { isActive: false, epoch: 1 }, tSwitch + 5_000);

    // Dispatched & closed AFTER tSwitch -> MUST be deleted
    seedItem(env.db, { number: 203, state: 'closed', labels: [], stage: '', updatedAtMs: tSwitch + 8_000 });
    seedDispatch(env.db, { eventKey: 'ev-203', number: 203, conversationId: 'conv-new-after-switch', nowMs: tSwitch + 7_000 });

    const mock = makeMockAdapter();
    const res = await runTickOnce(env.db, cfg, {
      nowMs: tSwitch + 10_000,
      skipSync: true,
      skipProjectSync: true,
      includeChannels: false,
      hostAdapter: mock.adapter,
    });

    assert.equal(res.sessionCleanup.mode, 'delete');
    assert.equal(res.sessionCleanup.cleanedCount, 2);
    assert.deepEqual(
      mock.calls.filter((c) => c.op === 'delete').map((c) => c.sessionId).sort(),
      ['conv-inflight-finished-after', 'conv-new-after-switch']
    );
    assert.equal(mock.calls.some((c) => c.sessionId === 'conv-hist-before-switch'), false);

    // Fallback cutoff when ephemeralSessionCleanupUpdatedAt === 0 still protects pre-existing history
    const envFallback = makeTempEnv('gtd-cleanup-delete-fallback-');
    try {
      const cfgNoTs = makeBaseCfg({ ephemeralSessionCleanup: 'delete', ephemeralSessionCleanupUpdatedAt: 0 });
      seedItem(envFallback.db, { number: 301, state: 'closed', labels: [], stage: '', updatedAtMs: tSwitch - 5_000 });
      seedDispatch(envFallback.db, { eventKey: 'ev-301', number: 301, conversationId: 'conv-legacy-hist', nowMs: tSwitch - 5_000 });
      const mock2 = makeMockAdapter();
      const firstTick = await cleanupFinishedEphemeralSessions(envFallback.db, cfgNoTs, {
        nowMs: tSwitch,
        hostAdapter: mock2.adapter,
      });
      assert.equal(firstTick.processed, 0);
      assert.equal(mock2.calls.length, 0);
    } finally {
      envFallback.cleanup();
    }
  } finally {
    env.cleanup();
  }
});

test('delete mode never deletes historical sessions after post-switch issue comments (keep->delete and archive->delete)', async () => {
  const env = makeTempEnv('gtd-cleanup-delete-hist-guard-');
  try {
    const t0 = 1_700_150_000_000;
    const tSwitch = t0 + 100_000;
    const mock = makeMockAdapter();

    // Step 1 (at t0, before switch): archive mode archives conv-archived-hist
    const cfgArchive = makeBaseCfg({ ephemeralSessionCleanup: 'archive' });
    seedItem(env.db, { number: 213, state: 'closed', labels: [], stage: '', updatedAtMs: t0 });
    seedDispatch(env.db, { eventKey: 'ev-213', number: 213, conversationId: 'conv-archived-hist', nowMs: t0 - 5_000 });

    const archTick = await runTickOnce(env.db, cfgArchive, {
      nowMs: t0 + 10_000,
      skipSync: true,
      skipProjectSync: true,
      includeChannels: false,
      hostAdapter: mock.adapter,
    });
    assert.equal(archTick.sessionCleanup.cleanedCount, 1);
    assert.deepEqual(
      mock.calls.filter((c) => c.op === 'archive').map((c) => c.sessionId),
      ['conv-archived-hist']
    );

    // Step 2 (at tSwitch): user switches to delete mode
    const cfgKeepToDelete = makeBaseCfg({
      ephemeralSessionCleanup: 'delete',
      ephemeralSessionCleanupUpdatedAt: tSwitch,
    });

    // Historical closed issue #211 with label_epochs exited BEFORE tSwitch
    seedItem(env.db, { number: 211, state: 'closed', labels: ['stage:done'], stage: 'stage:done', updatedAtMs: tSwitch - 40_000 });
    seedDispatch(env.db, { eventKey: 'ev-211', number: 211, conversationId: 'conv-keep-hist-epoch', nowMs: tSwitch - 60_000 });
    env.db.setLabelEpoch('sub:acme__app:worker', 'github.com|default|acme/app', 211, 'stage_rule', { isActive: false, epoch: 1 }, tSwitch - 50_000);

    // Historical closed issue #212 WITHOUT label_epochs (dispatchEnabled === false), closed before tSwitch
    seedItem(env.db, { number: 212, state: 'closed', labels: [], stage: '', updatedAtMs: tSwitch - 30_000 });
    seedDispatch(env.db, { eventKey: 'ev-212', number: 212, conversationId: 'conv-keep-hist-baseline', nowMs: tSwitch - 35_000 });

    // Snapshot baseline at switch moment (like ui_save_config / config update)
    syncEphemeralDeleteBaseline(env.db, cfgKeepToDelete, {
      nowMs: tSwitch,
      cutoffMs: tSwitch,
      includeCutoffEquality: true,
    });

    // Step 3 (after tSwitch): comments arrive on #211, #212, #213 bumping updated_at_ms >= tSwitch
    mock.calls.length = 0;
    seedItem(env.db, { number: 211, state: 'closed', labels: ['stage:done'], stage: 'stage:done', updatedAtMs: tSwitch + 5_000 });
    seedItem(env.db, { number: 212, state: 'closed', labels: [], stage: '', updatedAtMs: tSwitch + 6_000 });
    seedItem(env.db, { number: 213, state: 'closed', labels: [], stage: '', updatedAtMs: tSwitch + 7_000 });

    // Also add 1 genuinely new session dispatched & finished after tSwitch -> only this one should be deleted
    seedItem(env.db, { number: 214, state: 'closed', labels: [], stage: '', updatedAtMs: tSwitch + 8_000 });
    seedDispatch(env.db, { eventKey: 'ev-214', number: 214, conversationId: 'conv-newly-finished-214', nowMs: tSwitch + 4_000 });

    const delTick = await runTickOnce(env.db, cfgKeepToDelete, {
      nowMs: tSwitch + 10_000,
      skipSync: true,
      skipProjectSync: true,
      includeChannels: false,
      hostAdapter: mock.adapter,
    });
    assert.equal(delTick.sessionCleanup.mode, 'delete');
    assert.equal(delTick.sessionCleanup.cleanedCount, 1);
    assert.deepEqual(
      mock.calls.filter((c) => c.op === 'delete').map((c) => c.sessionId),
      ['conv-newly-finished-214']
    );
    assert.equal(mock.calls.some((c) => c.sessionId === 'conv-keep-hist-epoch'), false);
    assert.equal(mock.calls.some((c) => c.sessionId === 'conv-keep-hist-baseline'), false);
    assert.equal(mock.calls.some((c) => c.sessionId === 'conv-archived-hist'), false);
  } finally {
    env.cleanup();
  }
});

test('explicit mode: delete under non-delete policy never reuses stale ephemeralSessionCleanupUpdatedAt', async () => {
  const env = makeTempEnv('gtd-cleanup-nondelete-guard-');
  try {
    const t1 = 1_700_250_000_000;
    const t2 = t1 + 60_000;
    const nowMs = t2 + 30_000;
    const mock = makeMockAdapter();

    // Policy switched to archive at T1, then a session finished later at T2 > T1 (and one at exact nowMs)
    const cfgArchive = makeBaseCfg({
      ephemeralSessionCleanup: 'archive',
      ephemeralSessionCleanupUpdatedAt: t1,
    });
    seedItem(env.db, { number: 251, state: 'closed', labels: [], stage: '', updatedAtMs: t2 });
    seedDispatch(env.db, {
      eventKey: 'ev-251',
      number: 251,
      conversationId: 'conv-finished-after-t1',
      nowMs: t2 - 5_000,
    });
    seedItem(env.db, { number: 252, state: 'closed', labels: [], stage: '', updatedAtMs: nowMs });
    seedDispatch(env.db, {
      eventKey: 'ev-252',
      number: 252,
      conversationId: 'conv-finished-at-now',
      nowMs: nowMs - 5_000,
    });

    const dryRes = await cleanupFinishedEphemeralSessions(env.db, cfgArchive, {
      nowMs,
      hostAdapter: mock.adapter,
      mode: 'delete',
      dryRun: true,
    });
    assert.equal(dryRes.candidateCount, 0);
    assert.equal(dryRes.excludedCount, 2);
    assert.equal(dryRes.baselineProtectedCount, 2);
    assert.equal(mock.calls.length, 0);

    const execRes = await cleanupFinishedEphemeralSessions(env.db, cfgArchive, {
      nowMs,
      hostAdapter: mock.adapter,
      mode: 'delete',
      dryRun: false,
    });
    assert.equal(execRes.candidateCount, 0);
    assert.equal(execRes.cleanedCount, 0);
    assert.equal(execRes.excludedCount, 2);
    assert.equal(execRes.baselineProtectedCount, 2);
    assert.equal(mock.calls.length, 0);
    assert.equal(env.db.getKv('ephemeral_session_delete_cutoff', null), null);
  } finally {
    env.cleanup();
  }
});

test('cleanupFinishedEphemeralSessions handles unsupported and error hosts without blocking main tick', async () => {
  const env = makeTempEnv('gtd-cleanup-err-');
  try {
    const t0 = 1_700_200_000_000;
    const cfg = makeBaseCfg({ ephemeralSessionCleanup: 'archive' });
    seedItem(env.db, { number: 401, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 1_000 });
    seedDispatch(env.db, { eventKey: 'ev-401', number: 401, conversationId: 'conv-err-1', nowMs: t0 - 2_000 });

    // 1. DeepSeek Harness (sessionCleanup: 'none') skips cleanly without blocking runTickOnce
    const dshTick = await runTickOnce(env.db, cfg, {
      nowMs: t0,
      skipSync: true,
      skipProjectSync: true,
      includeChannels: false,
      hostAdapter: deepseekHarnessAdapter,
    });
    assert.equal(dshTick.sessionCleanup.skipped, true);
    assert.equal(dshTick.sessionCleanup.reason, 'unsupported_host');

    // 2. Host returning runtime 'error' logs warning, does NOT mark done, and does NOT throw
    let attempts = 0;
    const errMock = makeMockAdapter({
      archiveResultById: {
        'conv-err-1': () => {
          attempts += 1;
          return attempts === 1
            ? { ok: false, status: 'error', error: 'temporary 503' }
            : { ok: true, status: 'archived' };
        },
      },
    });
    const errTick = await runTickOnce(env.db, cfg, {
      nowMs: t0,
      skipSync: true,
      skipProjectSync: true,
      includeChannels: false,
      hostAdapter: errMock.adapter,
    });
    assert.equal(errTick.sessionCleanup.errorCount, 1);
    assert.equal(errTick.sessionCleanup.cleanedCount, 0);

    // Next tick retries and succeeds
    const okTick = await runTickOnce(env.db, cfg, {
      nowMs: t0 + 5_000,
      skipSync: true,
      skipProjectSync: true,
      includeChannels: false,
      hostAdapter: errMock.adapter,
    });
    assert.equal(okTick.sessionCleanup.errorCount, 0);
    assert.equal(okTick.sessionCleanup.cleanedCount, 1);
  } finally {
    env.cleanup();
  }
});

test('MCP ui_save_config persists ephemeralSessionCleanup and rejects removed ui_toggle_dispatch while keeping 5 tools <= 30 chars', async () => {
  const env = makeTempEnv('gtd-cleanup-mcp-');
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  saveConfig(createDefaultConfig(), env.cfgPath);
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: env.dir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const initRes = await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });
    assert.ok(initRes.result?.serverInfo);

    const listRes = await rpc(2, 'tools/list');
    const tools = listRes.result?.tools || [];
    assert.equal(tools.length, 5);
    for (const t of tools) {
      assert.ok(t.name.length <= 30, `Tool name too long: ${t.name}`);
    }

    const saveDeleteRes = await rpc(3, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_config',
        params: { ephemeralSessionCleanup: 'delete' },
      },
    });
    assert.equal(saveDeleteRes.result?.isError, undefined);
    const stateAfterDelete = saveDeleteRes.result?.structuredContent?.state;
    assert.equal(stateAfterDelete?.config?.ephemeralSessionCleanup, 'delete');
    assert.ok(Number(stateAfterDelete?.config?.ephemeralSessionCleanupUpdatedAt) > 0);
    const tsDelete = Number(stateAfterDelete?.config?.ephemeralSessionCleanupUpdatedAt);

    // Calling ui_save_config with same mode preserves existing ephemeralSessionCleanupUpdatedAt
    const saveDeleteAgain = await rpc(4, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_config',
        params: { ephemeralSessionCleanup: 'delete' },
      },
    });
    assert.equal(
      saveDeleteAgain.result?.structuredContent?.state?.config?.ephemeralSessionCleanupUpdatedAt,
      tsDelete
    );

    const saveKeep = await rpc(5, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_config',
        params: { ephemeralSessionCleanup: 'keep' },
      },
    });
    assert.equal(saveKeep.result?.isError, undefined);
    assert.equal(loadConfig(env.cfgPath).ephemeralSessionCleanup, 'keep');

    const removedToggleRes = await rpc(50, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_toggle_dispatch',
        params: { dispatchEnabled: true },
      },
    });
    assert.equal(Boolean(removedToggleRes.error || removedToggleRes.result?.isError), true);

    const invalidRes = await rpc(6, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_config',
        params: { ephemeralSessionCleanup: 'invalid-mode' },
      },
    });
    assert.equal(Boolean(invalidRes.error || invalidRes.result?.isError), true);
  } finally {
    child.kill('SIGTERM');
    env.cleanup();
  }
});

test('SettingsDialog (会话与调度 tab) renders 3-state ephemeralSessionCleanup selector, delete warning, and unsupported host notice', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-cleanup-ui-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { SettingsDialog } from '@/components/settings/SettingsDialog';`,
    ],
  });

  const repoConfig = {
    id: 'repo:acme/app',
    repo: 'acme/app',
    alias: 'app',
    localPath: '/tmp/app',
    enabled: true,
    factoryConfigPath: 'factory/config.json',
    allowSelfWakeMarkers: true,
  };

  const toolCalls = [];
  let currentCleanup = 'archive';
  const makeProps = (overrides = {}) => ({
    open: true,
    defaultTab: 'session',
    repoConfig,
    subscriptions: [],
    ephemeralSessionCleanup: currentCleanup,
    hostInfo: {
      id: 'antigravity',
      name: 'Antigravity',
      capabilities: {
        dispatchTransport: 'cli-session',
        livenessProbe: 'api',
        uiSurface: 'mcp-apps-sidebar',
        lifecycleHooks: 'native-hook',
        sidecarHost: 'native-sidecar',
        sidecarControl: 'native',
        receiptProbe: 'none',
        replyRelay: 'none',
        sessionCleanup: 'archive-and-delete',
      },
    },
    callUiTool: async (name, args) => {
      toolCalls.push({ name, args });
      if (name === 'ui_save_config' && args?.ephemeralSessionCleanup) {
        currentCleanup = args.ephemeralSessionCleanup;
      }
      return {
        state: {
          config: { ...createDefaultConfig(), ephemeralSessionCleanup: currentCleanup, repos: [repoConfig] },
        },
      };
    },
    onStateUpdated: () => {},
    onClose: () => {},
    onOpenFactoryInit: () => {},
    onDeleteRepo: async () => {},
    ...overrides,
  });

  const mounted = await harness.mount(
    (p) =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.SettingsDialog, p))
      ),
    makeProps()
  );

  const txt = mounted.textOf();
  assert.ok(txt.includes('临时会话结束后'));
  assert.ok(txt.includes('自动归档（默认）'));
  assert.ok(txt.includes('保留'));
  assert.ok(txt.includes('自动删除'));
  assert.equal(txt.includes('永久删除会话且无法恢复'), false);

  // Select 'delete' -> calls ui_save_config & displays warning
  const deleteOption = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['data-value'] === 'delete'
  )[0];
  assert.ok(deleteOption);
  mounted.clickElement(deleteOption);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(toolCalls[0], {
    name: 'ui_save_config',
    args: { ephemeralSessionCleanup: 'delete' },
  });

  mounted.update(makeProps({ ephemeralSessionCleanup: 'delete' }));
  assert.ok(
    mounted.textOf().includes('永久删除会话且无法恢复，仅作用于切换后新完结的临时会话')
  );

  // Host with sessionCleanup: 'none' -> disables trigger & shows honest notice
  mounted.update(
    makeProps({
      ephemeralSessionCleanup: 'archive',
      hostInfo: {
        id: 'deepseek-harness',
        name: 'DeepSeek Harness',
        capabilities: {
          dispatchTransport: 'pull-only',
          livenessProbe: 'none',
          uiSurface: 'mcp-apps-sidebar',
          lifecycleHooks: 'none',
          sidecarHost: 'managed-child',
          sidecarControl: 'panel-managed',
          receiptProbe: 'none',
          replyRelay: 'bridge-event',
          sessionCleanup: 'none',
        },
      },
    })
  );
  const unsupTxt = mounted.textOf();
  assert.ok(unsupTxt.includes('当前宿主暂不支持自动归档/删除'));
  const triggerBtn = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '临时会话结束后'
  )[0];
  assert.equal(Boolean(triggerBtn?.props?.disabled), true);
});

test('MCP ui_cleanup_ephemeral_sessions enforces repo scoping, dryRun, and baseline protection; ui_save_config validates 6 global params', async () => {
  const env = makeTempEnv('gtd-cleanup-manual-mcp-');
  const lsRequests = [];
  const mockLs = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {};
      lsRequests.push({ url: req.url, body: parsed });
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: { id: parsed.conversationId, state: { runState: 'IDLE' }, annotations: { archived: false } } }));
        return;
      }
      if (
        req.url === '/product.v1.ConversationService/UpdateConversation' ||
        req.url === '/product.v1.ConversationService/DeleteConversation'
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((resolve) => mockLs.listen(0, '127.0.0.1', resolve));
  const addr = mockLs.address();
  const lsAddress = `127.0.0.1:${addr.port}`;

  const t0 = 1_700_300_000_000;
  const cfg = makeBaseCfg({
    ephemeralSessionCleanup: 'archive',
    ephemeralSessionCleanupUpdatedAt: t0 - 120_000,
  });
  cfg.repos.push({ id: 'repo:acme/other', repo: 'acme/other', alias: 'other', localPath: '', enabled: true });
  saveConfig(cfg, env.cfgPath);

  // Repo acme/app: 1 finished eligible, 1 still-in-work (excluded), 1 active occupancy (excluded)
  seedItem(env.db, { repo: 'acme/app', number: 501, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 20_000 });
  seedDispatch(env.db, { eventKey: 'ev-501', repo: 'acme/app', number: 501, conversationId: 'conv-app-finished', nowMs: t0 - 30_000 });

  seedItem(env.db, { repo: 'acme/app', number: 502, state: 'open', labels: ['stage:work'], stage: 'stage:work', updatedAtMs: t0 - 15_000 });
  seedDispatch(env.db, { eventKey: 'ev-502', repo: 'acme/app', number: 502, conversationId: 'conv-app-active-stage', nowMs: t0 - 20_000 });

  seedItem(env.db, { repo: 'acme/app', number: 503, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
  seedDispatch(env.db, { eventKey: 'ev-503', repo: 'acme/app', number: 503, conversationId: 'conv-app-active-occ', nowMs: t0 - 15_000 });
  env.db.acquireOccupancy({
    memberId: 'worker-a',
    subscriptionId: 'sub:acme__app:worker',
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 503,
    slot: 'default',
    conversationId: 'conv-app-active-occ',
    unit: 'Worker-A',
    ttlMs: 30 * 60_000,
    nowMs: Date.now(),
  });

  // Other repo acme/other: 1 finished eligible (must NOT appear when scoped to acme/app)
  seedItem(env.db, { repo: 'acme/other', number: 601, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
  seedDispatch(env.db, { eventKey: 'ev-601', subscriptionId: 'sub:acme__other:worker', repo: 'acme/other', number: 601, conversationId: 'conv-other-finished', nowMs: t0 - 15_000 });

  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: env.dir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });

    // 1. Dry-run preview scoped to acme/app -> 1 candidate, 2 excluded, 0 LS calls
    const previewRes = await rpc(2, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_cleanup_ephemeral_sessions',
        params: { repo: 'acme/app', mode: 'archive', dryRun: true },
      },
    });
    assert.equal(previewRes.result?.isError, undefined);
    const preview = previewRes.result?.structuredContent;
    assert.equal(preview.dryRun, true);
    assert.equal(preview.repo, 'acme/app');
    assert.equal(preview.candidateCount, 1);
    assert.equal(preview.excludedCount, 2);
    assert.equal(preview.candidates[0].conversationId, 'conv-app-finished');
    assert.equal(
      lsRequests.some(
        (r) =>
          r.url.includes('GetConversation') ||
          r.url.includes('UpdateConversation') ||
          r.url.includes('DeleteConversation')
      ),
      false
    );

    // 2. Execute archive for acme/app -> archives only conv-app-finished
    const execRes = await rpc(3, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_cleanup_ephemeral_sessions',
        params: { repo: 'acme/app', mode: 'archive', dryRun: false },
      },
    });
    assert.equal(execRes.result?.isError, undefined);
    const execPayload = execRes.result?.structuredContent;
    assert.equal(execPayload.dryRun, false);
    assert.equal(execPayload.cleanedCount, 1);
    assert.equal(execPayload.excludedCount, 2);
    assert.equal(
      lsRequests.some((r) => r.url === '/product.v1.ConversationService/UpdateConversation' && r.body.conversationId === 'conv-app-finished'),
      true
    );
    assert.equal(
      lsRequests.some((r) => r.body.conversationId === 'conv-other-finished'),
      false
    );

    // 2b. While still in archive policy, explicit mode: delete on acme/other MUST still protect conv-other-finished (T2 > T1)
    const preSwitchDelPreview = await rpc(31, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_cleanup_ephemeral_sessions',
        params: { repo: 'acme/other', mode: 'delete', dryRun: true },
      },
    });
    assert.equal(preSwitchDelPreview.result?.isError, undefined);
    assert.equal(preSwitchDelPreview.result?.structuredContent?.candidateCount, 0);
    assert.equal(preSwitchDelPreview.result?.structuredContent?.excludedCount, 1);
    assert.equal(preSwitchDelPreview.result?.structuredContent?.baselineProtectedCount, 1);

    // 3. Switch to delete mode -> historical acme/other finished session before switch MUST be protected by baseline!
    const switchDelRes = await rpc(4, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_config',
        params: { ephemeralSessionCleanup: 'delete' },
      },
    });
    assert.equal(switchDelRes.result?.isError, undefined);
    const delPreviewRes = await rpc(5, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_cleanup_ephemeral_sessions',
        params: { repo: 'acme/other', mode: 'delete', dryRun: true },
      },
    });
    assert.equal(delPreviewRes.result?.structuredContent?.candidateCount, 0);
    assert.equal(delPreviewRes.result?.structuredContent?.excludedCount, 1);

    // 4. ui_save_config persists all 6 global params and rejects invalid values without overwriting saved config
    const validSave = await rpc(6, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_config',
        params: {
          pollIntervalSec: 45,
          channelPollIntervalSec: 8,
          strictPriorityBarrier: true,
          defaultOccupancyTtlMin: 90,
          defaultModel: 'pro',
          defaultFallbackModels: ['flash', 'flash_lite'],
          notifyDesktop: false,
        },
      },
    });
    assert.equal(validSave.result?.isError, undefined);
    const savedCfg = loadConfig(env.cfgPath);
    assert.equal(savedCfg.pollIntervalSec, 45);
    assert.equal(savedCfg.channelPollIntervalSec, 8);
    assert.equal(savedCfg.strictPriorityBarrier, true);
    assert.equal(savedCfg.defaultOccupancyTtlMin, 90);
    assert.equal(savedCfg.defaultModel, 'pro');
    assert.deepEqual(savedCfg.defaultFallbackModels, ['flash', 'flash_lite']);
    assert.equal(savedCfg.notifyDesktop, false);

    const invalidSave = await rpc(7, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_config',
        params: { pollIntervalSec: 5, defaultModel: 'invalid model!' },
      },
    });
    assert.equal(Boolean(invalidSave.error || invalidSave.result?.isError), true);
    assert.equal(loadConfig(env.cfgPath).pollIntervalSec, 45);
    assert.equal(loadConfig(env.cfgPath).defaultModel, 'pro');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => mockLs.close(resolve));
    env.cleanup();
  }
});

test('SettingsDialog (会话与调度 tab) previews & executes manual cleanup with AlertDialog confirmation for delete mode', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-cleanup-manual-ui-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { SettingsDialog } from '@/components/settings/SettingsDialog';`,
    ],
  });

  const repoConfig = {
    id: 'repo:acme/app',
    repo: 'acme/app',
    alias: 'app',
    localPath: '/tmp/app',
    enabled: true,
    factoryConfigPath: 'factory/config.json',
    allowSelfWakeMarkers: true,
  };

  const toolCalls = [];
  const makeProps = (cleanupMode = 'archive') => ({
    open: true,
    defaultTab: 'session',
    repoConfig,
    subscriptions: [],
    ephemeralSessionCleanup: cleanupMode,
    globalConfig: { ...createDefaultConfig(), ephemeralSessionCleanup: cleanupMode },
    hostInfo: {
      id: 'antigravity',
      name: 'Antigravity',
      capabilities: {
        dispatchTransport: 'cli-session',
        livenessProbe: 'api',
        uiSurface: 'mcp-apps-sidebar',
        lifecycleHooks: 'native-hook',
        sidecarHost: 'native-sidecar',
        sidecarControl: 'native',
        receiptProbe: 'none',
        replyRelay: 'none',
        sessionCleanup: 'archive-and-delete',
      },
    },
    callUiTool: async (name, args) => {
      toolCalls.push({ name, args });
      if (name === 'ui_cleanup_ephemeral_sessions') {
        if (args?.dryRun) {
          return {
            ok: true,
            dryRun: true,
            mode: args.mode,
            repo: args.repo,
            candidateCount: 2,
            excludedCount: 3,
            protectedCount: 1,
            activeTaskCount: 1,
            baselineProtectedCount: args.mode === 'delete' ? 1 : 0,
          };
        }
        return {
          ok: true,
          dryRun: false,
          mode: args.mode,
          repo: args.repo,
          candidateCount: 2,
          excludedCount: 3,
          cleanedCount: 2,
          notFoundCount: 0,
          busyCount: 0,
          unsupportedCount: 0,
          errorCount: 0,
        };
      }
      return {};
    },
    onStateUpdated: () => {},
    onClose: () => {},
    onOpenFactoryInit: () => {},
    onDeleteRepo: async () => {},
  });

  const mounted = await harness.mount(
    (p) =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.SettingsDialog, p))
      ),
    makeProps('archive')
  );

  // 1. Archive mode: Preview -> Confirm archive -> summary shown
  const previewBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('预览可归档/清理会话')
  )[0];
  assert.ok(previewBtn);
  mounted.clickElement(previewBtn);
  await new Promise((r) => setTimeout(r, 20));
  mounted.settle();

  assert.deepEqual(toolCalls[0], {
    name: 'ui_cleanup_ephemeral_sessions',
    args: { repo: 'acme/app', mode: 'archive', dryRun: true },
  });
  assert.ok(mounted.textOf().includes('可归档候选：2 个'));
  assert.ok(mounted.textOf().includes('受保护排除：3 个'));

  const confirmArchiveBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('确认归档 (2)')
  )[0];
  assert.ok(confirmArchiveBtn);
  mounted.clickElement(confirmArchiveBtn);
  await new Promise((r) => setTimeout(r, 20));
  mounted.settle();

  assert.deepEqual(toolCalls[1], {
    name: 'ui_cleanup_ephemeral_sessions',
    args: { repo: 'acme/app', mode: 'archive', dryRun: false },
  });
  assert.ok(mounted.textOf().includes('已完成归档：成功 2 个'));

  // 2. Delete mode: Preview -> clicking 确认删除 opens AlertDialog -> clicking 确认永久删除 executes
  toolCalls.length = 0;
  mounted.update(makeProps('delete'));
  mounted.settle();

  const previewDelBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('预览可归档/清理会话')
  )[0];
  mounted.clickElement(previewDelBtn);
  await new Promise((r) => setTimeout(r, 20));
  mounted.settle();

  assert.deepEqual(toolCalls[0], {
    name: 'ui_cleanup_ephemeral_sessions',
    args: { repo: 'acme/app', mode: 'delete', dryRun: true },
  });
  assert.ok(mounted.textOf().includes('可删除候选：2 个'));

  const triggerDelBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('确认删除 (2)')
  )[0];
  assert.ok(triggerDelBtn);
  mounted.clickElement(triggerDelBtn);
  mounted.settle();

  // Must NOT have executed dryRun: false yet!
  assert.equal(toolCalls.length, 1);
  assert.ok(mounted.textOf().includes('确认永久删除 2 个历史临时会话？'));

  const finalDelBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '确认永久删除'
  )[0];
  assert.ok(finalDelBtn);
  mounted.clickElement(finalDelBtn);
  await new Promise((r) => setTimeout(r, 20));
  mounted.settle();

  assert.deepEqual(toolCalls[1], {
    name: 'ui_cleanup_ephemeral_sessions',
    args: { repo: 'acme/app', mode: 'delete', dryRun: false },
  });
  assert.ok(mounted.textOf().includes('已完成永久删除：成功 2 个'));

  // 3. Archive partial failure when unsupportedCount > 0 & errorCount === 0 renders destructive Alert
  const partialMounted = await harness.mount(
    (p) =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.SettingsDialog, p))
      ),
    {
      ...makeProps('archive'),
      callUiTool: async (name, args) => {
        if (name === 'ui_cleanup_ephemeral_sessions') {
          if (args?.dryRun) {
            return { ok: true, dryRun: true, mode: 'archive', repo: 'acme/app', candidateCount: 1, excludedCount: 0 };
          }
          return {
            ok: false,
            dryRun: false,
            mode: 'archive',
            repo: 'acme/app',
            candidateCount: 1,
            excludedCount: 0,
            cleanedCount: 0,
            unsupportedCount: 1,
            errorCount: 0,
          };
        }
        return {};
      },
    }
  );
  partialMounted.clickElement(
    partialMounted.findAll((el) => el.tag === 'button' && partialMounted.textOf(el).includes('预览可归档/清理会话'))[0]
  );
  await new Promise((r) => setTimeout(r, 20));
  partialMounted.settle();
  partialMounted.clickElement(
    partialMounted.findAll((el) => el.tag === 'button' && partialMounted.textOf(el).includes('确认归档 (1)'))[0]
  );
  await new Promise((r) => setTimeout(r, 20));
  partialMounted.settle();
  const partialTxt = partialMounted.textOf();
  assert.ok(partialTxt.includes('归档部分失败：成功 0 个'));
  assert.ok(partialTxt.includes('不支持 1'));
  const alertEl = partialMounted.findAll((el) => el.props?.role === 'alert').find((el) => partialMounted.textOf(el).includes('归档部分失败'));
  assert.ok(alertEl);
  assert.ok(String(alertEl.props?.className || '').includes('destructive'));
  partialMounted.unmount();

  mounted.unmount();
});

test('static hygiene gate: 3 prod deps, zero U+00B7 in changed files and dist/app.html', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
  const middleDot = '\u00b7';
  const files = [
    'src/shared/config.mjs',
    'src/shared/global-config-rules.mjs',
    'src/shared/orchestrator.mjs',
    'src/shared/operations/repos.mjs',
    'src/shared/operations/session.mjs',
    'src/shared/db/layer2-subscriptions.mjs',
    'src/shared/hosts/adapters/antigravity-adapter.mjs',
    'src/shared/hosts/adapters/codex-adapter.mjs',
    'src/shared/hosts/adapters/deepseek-harness-adapter.mjs',
    'src/server/actions/sidecar.mjs',
    'src/ui/types.ts',
    'src/ui/App.tsx',
    'src/ui/components/settings/SettingsDialog.tsx',
    'src/ui/components/settings/SessionScheduleTab.tsx',
    'test/ephemeral-session-cleanup.test.mjs',
    'dist/app.html',
  ];
  for (const rel of files) {
    const full = path.join(PROJECT_ROOT, rel);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    assert.equal(text.includes(middleDot), false, `${rel} must not contain U+00B7`);
  }
});

test('Slice 2: all 3 cleanup paths forbid delete for Challenger sessions (archive, keep, and deleted sub === null)', async () => {
  const { registerSidecarActions } = await import('../src/server/actions/sidecar.mjs');
  const { closeSharedDb } = await import('../src/shared/db.mjs');
  const { opCleanupSessions } = await import('../src/shared/operations/session.mjs');
  const { createStateRuntime } = await import('../src/server/state.mjs');

  const env = makeTempEnv('gtd-s2-all3-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  closeSharedDb();

  try {
    const t0 = 1_700_700_000_000;
    const scopeKey = 'github.com|default|acme/app';
    const cfg = makeBaseCfg({
      ephemeralSessionCleanup: 'delete',
      ephemeralSessionCleanupUpdatedAt: t0 - 120_000,
    });
    cfg.subscriptions.push(
      {
        id: 'sub:acme__app:challenger-arch',
        scopeKey,
        repo: 'acme/app',
        name: 'Challenger',
        unit: 'Challenger',
        role: 'custom',
        enabled: true,
        routeMode: 'ephemeral',
        conversationId: '',
        lifecycle: 'ephemeral',
        specialist: { readOnly: true, triggerStage: 'stage:judge', cleanupPolicy: 'archive', maxRounds: 2, builtinTemplate: 'challenger' },
      },
      {
        id: 'sub:acme__app:challenger-keep',
        scopeKey,
        repo: 'acme/app',
        name: 'ChallengerKeep',
        unit: 'ChallengerKeep',
        role: 'custom',
        enabled: true,
        routeMode: 'ephemeral',
        conversationId: '',
        lifecycle: 'ephemeral',
        specialist: { readOnly: true, triggerStage: 'stage:judge', cleanupPolicy: 'keep', maxRounds: 2, builtinTemplate: '' },
      }
    );
    saveConfig(cfg, env.cfgPath);

    // 1 normal ephemeral Worker finished after cutoff (should be deleted)
    seedItem(env.db, { number: 701, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
    seedDispatch(env.db, { eventKey: 'ev-701', number: 701, conversationId: 'conv-worker-del-ok', nowMs: t0 - 15_000 });

    // 2 Challenger archive (must downgrade to archive, NEVER delete)
    seedItem(env.db, { number: 702, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
    seedDispatch(env.db, { eventKey: 'ev-702', subscriptionId: 'sub:acme__app:challenger-arch', unit: 'Challenger', number: 702, conversationId: 'conv-chal-arch', nowMs: t0 - 15_000 });

    // 3 Challenger keep (must skip, NEVER archive or delete)
    seedItem(env.db, { number: 703, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
    seedDispatch(env.db, { eventKey: 'ev-703', subscriptionId: 'sub:acme__app:challenger-keep', unit: 'ChallengerKeep', number: 703, conversationId: 'conv-chal-keep', nowMs: t0 - 15_000 });

    // 4 Deleted Challenger sub (sub === null) protected via ephemeral_specialist_sessions (must downgrade to archive, NEVER delete)
    seedItem(env.db, { number: 704, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
    seedDispatch(env.db, { eventKey: 'ev-704', subscriptionId: 'sub:acme__app:challenger-deleted', unit: 'Challenger', number: 704, conversationId: 'conv-chal-orphan', nowMs: t0 - 15_000 });
    env.db.setKv(
      'ephemeral_specialist_sessions',
      {
        'conv-chal-orphan': {
          subscriptionId: 'sub:acme__app:challenger-deleted',
          cleanupPolicy: 'archive',
          scopeKey,
          number: 704,
        },
      },
      t0 - 15_000
    );

    // Path 1: global ephemeralSessionCleanup === 'delete'
    const mockGlobal = makeMockAdapter();
    await cleanupFinishedEphemeralSessions(env.db, cfg, { nowMs: t0, hostAdapter: mockGlobal.adapter });
    const gDel = mockGlobal.calls.filter((c) => c.op === 'delete').map((c) => c.sessionId);
    const gArch = mockGlobal.calls.filter((c) => c.op === 'archive').map((c) => c.sessionId);
    assert.equal(gDel.includes('conv-worker-del-ok'), true);
    assert.equal(gDel.includes('conv-chal-arch'), false);
    assert.equal(gDel.includes('conv-chal-keep'), false);
    assert.equal(gDel.includes('conv-chal-orphan'), false);
    assert.equal(gArch.includes('conv-chal-arch'), true);
    assert.equal(gArch.includes('conv-chal-orphan'), true);
    assert.equal(gArch.includes('conv-chal-keep'), false);

    // Path 2: CLI opCleanupSessions mode: 'delete'
    const mockCli = makeMockAdapter();
    await opCleanupSessions(env.db, cfg, { mode: 'delete', dryRun: false, hostAdapter: mockCli.adapter, nowMs: t0 + 1000 });
    const cDel = mockCli.calls.filter((c) => c.op === 'delete').map((c) => c.sessionId);
    assert.equal(cDel.includes('conv-chal-arch'), false);
    assert.equal(cDel.includes('conv-chal-keep'), false);
    assert.equal(cDel.includes('conv-chal-orphan'), false);

    // Path 3: UI ui_cleanup_ephemeral_sessions mode: 'delete' (fresh DB log so entries are re-evaluated)
    env.db.setKv('ephemeral_session_cleanups', {}, t0 + 2000);
    const mockUi = makeMockAdapter();
    const handlers = new Map();
    const stateRuntime = createStateRuntime({
      hostAdapter: mockUi.adapter,
      sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: t0, lastError: '', updatedAt: t0, stale: false }), close: () => {} },
      slackOAuthManager: { getStatus: () => ({ active: false }) },
      server: {},
    });
    registerSidecarActions((name, _def, handler) => handlers.set(name, handler), {
      hostAdapter: mockUi.adapter,
      sidecarWatch: { check: async () => {} },
      startManagedSidecar: async () => {},
      stateRuntime,
    });
    const uiRes = await handlers.get('ui_cleanup_ephemeral_sessions')({ repo: 'acme/app', mode: 'delete', dryRun: false }, {});
    const uiDel = mockUi.calls.filter((c) => c.op === 'delete').map((c) => c.sessionId);
    assert.equal(uiDel.includes('conv-chal-arch'), false);
    assert.equal(uiDel.includes('conv-chal-keep'), false);
    assert.equal(uiDel.includes('conv-chal-orphan'), false);
    assert.ok(uiRes?.structuredContent, 'ui_cleanup_ephemeral_sessions must return structured summary');
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  }
});

test('Slice 2: in-flight Challenger session without occupancy is protected from manual archive', async () => {
  const { collectProtectedSessionIds, opCleanupSessions } = await import('../src/shared/operations/session.mjs');
  const env = makeTempEnv('gtd-s2-inflight-');
  try {
    const t0 = 1_700_710_000_000;
    const scopeKey = 'github.com|default|acme/app';
    const cfg = makeBaseCfg();
    const headSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    seedItem(env.db, { number: 710, state: 'open', labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 - 5_000 });
    seedDispatch(env.db, { eventKey: 'ev-710', subscriptionId: 'sub:acme__app:challenger', unit: 'Challenger', number: 710, conversationId: 'conv-chal-inflight-no-occ', nowMs: t0 - 5_000 });
    env.db.setKv(
      'ephemeral_specialist_rounds',
      {
        [`${scopeKey}|710|sub:acme__app:challenger|${headSha}`]: {
          scopeKey,
          issueNumber: 710,
          subscriptionId: 'sub:acme__app:challenger',
          headSha,
          status: 'in_flight',
          sessionId: 'conv-chal-inflight-no-occ',
          round: 1,
          deadlineMs: t0 + 120_000,
        },
      },
      t0 - 5_000
    );

    const protectedIds = collectProtectedSessionIds(env.db, cfg, { nowMs: t0 });
    assert.equal(protectedIds.has('conv-chal-inflight-no-occ'), true);

    const mock = makeMockAdapter();
    await opCleanupSessions(env.db, cfg, { mode: 'archive', dryRun: false, hostAdapter: mock.adapter, nowMs: t0 });
    assert.equal(mock.calls.some((c) => c.sessionId === 'conv-chal-inflight-no-occ'), false);
  } finally {
    env.cleanup();
  }
});

test('Slice 2: ephemeral-cleanup.mjs strictly iterates filteredSessions without scanning other repos', async () => {
  const env = makeTempEnv('gtd-s2-filtered-');
  try {
    const t0 = 1_700_720_000_000;
    const cfg = makeBaseCfg();
    // Two scopes share slug acme/app so scopedScopeKey is empty and filteredSessions filters rawSessions by slug
    cfg.repos = [
      { id: 'repo:acct1:acme/app', scopeKey: 'github.com|acct1|acme/app', repo: 'acme/app', enabled: true },
      { id: 'repo:acct2:acme/app', scopeKey: 'github.com|acct2|acme/app', repo: 'acme/app', enabled: true },
      { id: 'repo:acct1:acme/other', scopeKey: 'github.com|acct1|acme/other', repo: 'acme/other', enabled: true },
    ];
    seedItem(env.db, { scopeKey: 'github.com|acct1|acme/app', repo: 'acme/app', number: 801, state: 'closed', updatedAtMs: t0 - 10_000 });
    seedDispatch(env.db, { eventKey: 'ev-801', scopeKey: 'github.com|acct1|acme/app', repo: 'acme/app', number: 801, conversationId: 'conv-app-only', nowMs: t0 - 15_000 });
    seedItem(env.db, { scopeKey: 'github.com|acct1|acme/other', repo: 'acme/other', number: 802, state: 'closed', updatedAtMs: t0 - 10_000 });
    seedDispatch(env.db, { eventKey: 'ev-802', scopeKey: 'github.com|acct1|acme/other', repo: 'acme/other', subscriptionId: 'sub:acme__other:worker', number: 802, conversationId: 'conv-other-leak', nowMs: t0 - 15_000 });

    const mock = makeMockAdapter();
    const preview = await cleanupFinishedEphemeralSessions(env.db, cfg, {
      nowMs: t0,
      repo: 'acme/app',
      mode: 'archive',
      dryRun: true,
      hostAdapter: mock.adapter,
    });
    assert.deepEqual(
      preview.candidates.map((c) => c.conversationId),
      ['conv-app-only']
    );
    await cleanupFinishedEphemeralSessions(env.db, cfg, {
      nowMs: t0,
      repo: 'acme/app',
      mode: 'archive',
      dryRun: false,
      hostAdapter: mock.adapter,
    });
    assert.equal(mock.calls.some((c) => c.sessionId === 'conv-other-leak'), false);
  } finally {
    env.cleanup();
  }
});

test('Slice 2: immutable ownership and full-capacity 2000-entry trimming keep scannable orphans delete-forbidden across all 3 paths', async () => {
  const { registerSidecarActions } = await import('../src/server/actions/sidecar.mjs');
  const { closeSharedDb } = await import('../src/shared/db.mjs');
  const { opCleanupSessions } = await import('../src/shared/operations/session.mjs');
  const { createStateRuntime } = await import('../src/server/state.mjs');
  const { recordSpecialistSessionOwnership, resolveSpecialistCleanupPolicy } = await import(
    '../src/shared/ephemeral-specialist-state.mjs'
  );

  const env = makeTempEnv('gtd-s2-fullcap-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  closeSharedDb();

  try {
    const t0 = 1_700_730_000_000;
    const scopeKey = 'github.com|default|acme/app';
    const cfg = makeBaseCfg({
      ephemeralSessionCleanup: 'delete',
      ephemeralSessionCleanupUpdatedAt: t0 - 120_000,
    });
    saveConfig(cfg, env.cfgPath);

    // 1. Immutability: second write for same sessionId cannot overwrite first keep ownership
    recordSpecialistSessionOwnership(
      env.db,
      { sessionId: 'conv-immutable-keep', subscriptionId: 'sub:acme__app:chal-keep', cleanupPolicy: 'keep', scopeKey, number: 900 },
      t0 - 20_000
    );
    recordSpecialistSessionOwnership(
      env.db,
      { sessionId: 'conv-immutable-keep', subscriptionId: 'sub:acme__app:chal-other-arch', cleanupPolicy: 'archive', scopeKey, number: 900 },
      t0 - 10_000
    );
    assert.equal(resolveSpecialistCleanupPolicy(env.db, cfg, { conversationId: 'conv-immutable-keep' }), 'keep');

    // 2. Full capacity (2000 entries) with scannable orphan as oldest, then add 2001st entry (no rounds KV)
    seedItem(env.db, { number: 901, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
    seedDispatch(env.db, {
      eventKey: 'ev-901-orphan',
      subscriptionId: 'sub:acme__app:deleted-challenger',
      unit: 'Challenger',
      number: 901,
      conversationId: 'conv-chal-orphan-oldest',
      nowMs: t0 - 15_000,
    });
    // Positive case: normal Worker session finished after baseline
    seedItem(env.db, { number: 902, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
    seedDispatch(env.db, {
      eventKey: 'ev-902-worker',
      number: 902,
      conversationId: 'conv-worker-fullcap-del',
      nowMs: t0 - 15_000,
    });

    const sessionsMap = {
      'conv-chal-orphan-oldest': {
        subscriptionId: 'sub:acme__app:deleted-challenger',
        cleanupPolicy: 'archive',
        scopeKey,
        number: 901,
        createdAtMs: 1000,
      },
    };
    for (let i = 0; i < 1999; i += 1) {
      sessionsMap[`conv-pad-${i}`] = {
        subscriptionId: 'sub:acme__app:deleted-challenger',
        cleanupPolicy: 'archive',
        scopeKey,
        number: 1000 + i,
        createdAtMs: 2000 + i,
      };
    }
    env.db.setKv('ephemeral_specialist_sessions', sessionsMap, t0 - 15_000);
    recordSpecialistSessionOwnership(
      env.db,
      { sessionId: 'conv-chal-2001', subscriptionId: 'sub:acme__app:deleted-challenger', cleanupPolicy: 'archive', scopeKey, number: 903 },
      t0 - 5_000
    );

    const afterTrim = env.db.getKv('ephemeral_specialist_sessions', {});
    assert.ok(Object.keys(afterTrim).length <= 2000);
    assert.ok(afterTrim['conv-chal-orphan-oldest'], 'scannable orphan must survive 2000-entry trim');

    // Path 1: global delete
    const mockGlobal = makeMockAdapter();
    await cleanupFinishedEphemeralSessions(env.db, cfg, { nowMs: t0, hostAdapter: mockGlobal.adapter });
    assert.equal(mockGlobal.calls.some((c) => c.op === 'delete' && c.sessionId === 'conv-worker-fullcap-del'), true);
    assert.equal(mockGlobal.calls.some((c) => c.op === 'delete' && c.sessionId === 'conv-chal-orphan-oldest'), false);
    assert.equal(mockGlobal.calls.some((c) => c.op === 'archive' && c.sessionId === 'conv-chal-orphan-oldest'), true);

    // Path 2: CLI opCleanupSessions delete
    const mockCli = makeMockAdapter();
    await opCleanupSessions(env.db, cfg, { mode: 'delete', dryRun: false, hostAdapter: mockCli.adapter, nowMs: t0 + 1000 });
    assert.equal(mockCli.calls.some((c) => c.op === 'delete' && c.sessionId === 'conv-chal-orphan-oldest'), false);

    // Path 3: UI ui_cleanup_ephemeral_sessions delete
    env.db.setKv('ephemeral_session_cleanups', {}, t0 + 2000);
    const mockUi = makeMockAdapter();
    const handlers = new Map();
    const stateRuntime = createStateRuntime({
      hostAdapter: mockUi.adapter,
      sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: t0, lastError: '', updatedAt: t0, stale: false }), close: () => {} },
      slackOAuthManager: { getStatus: () => ({ active: false }) },
      server: {},
    });
    registerSidecarActions((name, _def, handler) => handlers.set(name, handler), {
      hostAdapter: mockUi.adapter,
      sidecarWatch: { check: async () => {} },
      startManagedSidecar: async () => {},
      stateRuntime,
    });
    const uiRes = await handlers.get('ui_cleanup_ephemeral_sessions')({ repo: 'acme/app', mode: 'delete', dryRun: false }, {});
    assert.equal(mockUi.calls.some((c) => c.op === 'delete' && c.sessionId === 'conv-worker-fullcap-del'), true);
    assert.equal(mockUi.calls.some((c) => c.op === 'delete' && c.sessionId === 'conv-chal-orphan-oldest'), false);
    assert.equal(uiRes?.structuredContent?.deleteForbiddenApplied, true);
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  }
});
