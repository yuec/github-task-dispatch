import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { extractItemSignals } from '../src/shared/factory-protocol.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { selectDispatchTargets } from '../src/shared/pool-scheduler.mjs';
import {
  createMockHostAdapter,
  installHostEnvIsolationHooks,
  isolateProcessHostEnv,
} from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-pool-test-'));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeWorkerPoolSub() {
  return {
    id: 'sub:worker-pool',
    repo: 'acme/app',
    name: 'Worker Pool',
    unit: 'Worker',
    role: 'worker',
    enabled: true,
    routeMode: 'pool',
    model: 'pro',
    fallbackModels: ['flash'],
    playbookPath: 'factory/playbooks/worker.md',
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:work'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['worker'],
      respectLeases: true,
      bestOf2Enabled: true,
      bestOf2Slots: ['candidate-a', 'candidate-b'],
    },
    poolMembers: [
      {
        memberId: 'worker-a',
        unit: 'Worker-A',
        conversationId: 'conv-wa',
        model: 'pro',
        fallbackModels: ['flash'],
        modelFamily: 'gemini',
        capabilities: ['cap:worker-a', 'fullstack'],
        maxConcurrent: 1,
        enabled: true,
      },
      {
        memberId: 'worker-b',
        unit: 'Worker-B',
        conversationId: 'conv-wb',
        model: 'claude-sonnet',
        fallbackModels: [],
        modelFamily: 'claude-or-codex',
        capabilities: ['cap:worker-b', 'fullstack'],
        maxConcurrent: 1,
        enabled: true,
      },
    ],
  };
}

test('skips active factory:lease and re-allows dispatch after lease expiration or release', () => {
  const { db, cleanup } = createTempDb();
  try {
    const sub = makeWorkerPoolSub();
    const item = { repo: 'acme/app', number: 10, kind: 'issue', state: 'open', labels: ['stage:work'] };
    const t0 = Date.parse('2026-12-16T08:00:00Z');
    const leasePayload = {
      issue: 10,
      slot: 'default',
      unit: 'Worker-A',
      machine: 'mac1',
      model: 'gemini',
      nonce: 'n1',
      acquiredAt: '2026-12-16T08:00:00Z',
      expiresAt: '2026-12-16T08:45:00Z',
      status: 'active',
    };
    const comments = [{ body: `<!-- factory:lease ${JSON.stringify(leasePayload)} -->` }];

    // Active lease at t0 + 10m -> skipped_leased
    const sigActive = extractItemSignals(item, comments, t0 + 10 * 60_000);
    const res1 = selectDispatchTargets(db, sub, item, sigActive, { nowMs: t0 + 10 * 60_000 });
    assert.equal(res1.targets[0].status, 'skipped_leased');

    // Lease expired at t0 + 50m -> ready!
    const sigExpired = extractItemSignals(item, comments, t0 + 50 * 60_000);
    const res2 = selectDispatchTargets(db, sub, item, sigExpired, { nowMs: t0 + 50 * 60_000 });
    assert.equal(res2.targets[0].status, 'ready');
    assert.equal(res2.targets.length, 1);
  } finally {
    cleanup();
  }
});

test('mode:best-of-2 splits candidate-a and candidate-b across distinct heterogeneous workers', () => {
  const { db, cleanup } = createTempDb();
  try {
    const sub = makeWorkerPoolSub();
    const item = {
      repo: 'acme/app',
      number: 20,
      kind: 'issue',
      state: 'open',
      labels: ['stage:work', 'mode:best-of-2'],
    };
    const now = Date.now();
    const signals = extractItemSignals(item, [], now);
    const { targets } = selectDispatchTargets(db, sub, item, signals, { nowMs: now });

    assert.equal(targets.length, 2);
    assert.equal(targets[0].status, 'ready');
    assert.equal(targets[0].slot, 'candidate-a');
    assert.equal(targets[1].status, 'ready');
    assert.equal(targets[1].slot, 'candidate-b');
    assert.notEqual(targets[0].memberId, targets[1].memberId);

    // If candidate-a is already leased by Worker-A on GitHub, candidate-b must pick Worker-B only!
    const leaseA = {
      issue: 20,
      slot: 'candidate-a',
      unit: 'Worker-A',
      model: 'gemini',
      nonce: 'na',
      acquiredAt: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 30 * 60_000).toISOString(),
      status: 'active',
    };
    const sigHalf = extractItemSignals(
      item,
      [{ body: `<!-- factory:lease ${JSON.stringify(leaseA)} -->` }],
      now
    );
    const resHalf = selectDispatchTargets(db, sub, item, sigHalf, { nowMs: now });
    assert.equal(resHalf.targets[0].status, 'skipped_leased');
    assert.equal(resHalf.targets[1].status, 'ready');
    assert.equal(resHalf.targets[1].memberId, 'worker-b');
  } finally {
    cleanup();
  }
});

test('worker pool queues 3rd issue during full occupancy and automatically dispatches upon stage exit', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const sub = makeWorkerPoolSub();
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      repos: [{ repo: 'acme/app', enabled: true }],
      subscriptions: [sub],
    });
    const now = Date.now();

    for (const [num, prio] of [
      [101, 'P0'],
      [102, 'P1'],
      [103, 'P2'],
    ]) {
      db.upsertRepoItem(
        {
          scopeKey: 'github.com|default|acme/app',
          repo: 'acme/app',
          number: num,
          kind: 'issue',
          title: `Task ${num}`,
          state: 'open',
          labels: ['stage:work', prio],
          stage: 'stage:work',
          priority: prio,
          priority_rank: prio === 'P0' ? 0 : prio === 'P1' ? 1 : 2,
          updated_at_ms: now + num,
        },
        now
      );
    }

    const calls = [];
    const execFn = async (_bin, args) => {
      calls.push(args[args.length - 2]); // convId precedes prompt
      return { stdout: 'ok', stderr: '' };
    };

    // Tick 1: #101 -> Worker-A, #102 -> Worker-B, #103 -> queued_busy
    const hostAdapter = createMockHostAdapter({ execFn });
    const tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: now, execFn, hostAdapter });
    assert.equal(calls.length, 2);
    assert.equal(
      tick1.dispatched.find((d) => d.number === 103)?.status,
      'queued_busy'
    );

    // Move #101 out of stage:work -> stage:judge (frees Worker-A)
    db.upsertRepoItem(
      {
        ...db.getRepoItem('github.com|default|acme/app', 101),
        labels: ['stage:judge', 'P0'],
        stage: 'stage:judge',
        updated_at_ms: now + 5000,
      },
      now + 5000
    );

    // Tick 2: Worker-A was freed -> queued #103 is automatically dispatched to conv-wa!
    const tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: now + 5000,
      execFn,
      hostAdapter,
    });
    assert.equal(calls.length, 3);
    assert.equal(calls[2], 'conv-wa');
    assert.equal(tick2.dispatched.find((d) => d.number === 103)?.status, 'sent');
  } finally {
    cleanup();
  }
});

test('capability label cap:worker-b routes exclusively to capable pool member', () => {
  const { db, cleanup } = createTempDb();
  try {
    const sub = makeWorkerPoolSub();
    const item = {
      repo: 'acme/app',
      number: 55,
      kind: 'issue',
      state: 'open',
      labels: ['stage:work', 'cap:worker-b'],
    };
    const now = Date.now();
    const signals = extractItemSignals(item, [], now);
    const { targets } = selectDispatchTargets(db, sub, item, signals, { nowMs: now });
    assert.equal(targets[0].status, 'ready');
    assert.equal(targets[0].memberId, 'worker-b');
  } finally {
    cleanup();
  }
});

test('cross-repo worker-a occupancy is isolated by subscription_id and Best-of-2 remembers local modelFamily across ticks', () => {
  const { db, cleanup } = createTempDb();
  try {
    const now = Date.now();
    // Same memberId 'worker-a' busy in repo1 subscription
    db.acquireOccupancy({
      memberId: 'worker-a',
      subscriptionId: 'sub:repo1:worker-pool',
      scopeKey: 'github.com|default|acme/repo1',
      repo: 'acme/repo1',
      number: 1,
      slot: 'default',
      conversationId: 'conv-r1-wa',
      unit: 'Worker-A',
      nowMs: now,
    });

    // Repo2 subscription has same memberId 'worker-a' -> MUST NOT be blocked by repo1!
    const subRepo2 = makeWorkerPoolSub();
    const itemRepo2 = {
      repo: 'acme/app',
      number: 66,
      kind: 'issue',
      state: 'open',
      labels: ['stage:work', 'cap:worker-a'],
    };
    const r2 = selectDispatchTargets(db, subRepo2, itemRepo2, extractItemSignals(itemRepo2, [], now), {
      nowMs: now,
    });
    assert.equal(r2.targets[0].status, 'ready');
    assert.equal(r2.targets[0].memberId, 'worker-a');

    // Now test cross-tick heterogeneous preference on Best-of-2:
    // Suppose candidate-a is locally occupied by a gemini member 'worker-a2' in this same subscription,
    // and remaining choices are another gemini member vs claude-or-codex member -> MUST pick claude-or-codex!
    const heteroSub = {
      ...makeWorkerPoolSub(),
      id: 'sub:hetero',
      poolMembers: [
        {
          memberId: 'worker-a2',
          unit: 'Worker-A2',
          conversationId: 'conv-wa2',
          model: 'pro',
          modelFamily: 'gemini',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
        {
          memberId: 'worker-a3',
          unit: 'Worker-A3',
          conversationId: 'conv-wa3',
          model: 'pro',
          modelFamily: 'gemini',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
        {
          memberId: 'worker-b2',
          unit: 'Worker-B2',
          conversationId: 'conv-wb2',
          model: 'claude-sonnet',
          modelFamily: 'claude-or-codex',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    };

    db.acquireOccupancy({
      memberId: 'worker-a2',
      subscriptionId: 'sub:hetero',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 77,
      slot: 'candidate-a',
      conversationId: 'conv-wa2',
      unit: 'Worker-A2',
      nowMs: now,
    });

    const itemBo2 = {
      repo: 'acme/app',
      number: 77,
      kind: 'issue',
      state: 'open',
      labels: ['stage:work', 'mode:best-of-2'],
    };
    const bo2Res = selectDispatchTargets(
      db,
      heteroSub,
      itemBo2,
      extractItemSignals(itemBo2, [], now),
      { nowMs: now }
    );
    assert.equal(bo2Res.targets[0].status, 'skipped_occupied');
    assert.equal(bo2Res.targets[1].status, 'ready');
    assert.equal(bo2Res.targets[1].memberId, 'worker-b2');
  } finally {
    cleanup();
  }
});

test('pool members in ephemeral windowMode dispatch via new-conversation without conversationId and enforce backpressure', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const sub = {
      ...makeWorkerPoolSub(),
      id: 'sub:ephem-pool',
      poolMembers: [
        {
          memberId: 'worker-a',
          unit: 'Worker-A',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'pro',
          modelFamily: 'gemini',
          capabilities: ['cap:worker-a'],
          maxConcurrent: 1,
          enabled: true,
        },
        {
          memberId: 'worker-b',
          unit: 'Worker-B',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'flash',
          modelFamily: 'claude-or-codex',
          capabilities: ['cap:worker-b'],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    };
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      repos: [{ repo: 'acme/app', enabled: true }],
      subscriptions: [sub],
    });
    const now = Date.now();
    for (const [num, prio] of [
      [201, 'P0'],
      [202, 'P1'],
      [203, 'P2'],
    ]) {
      db.upsertRepoItem(
        {
          scopeKey: 'github.com|default|acme/app',
          repo: 'acme/app',
          number: num,
          kind: 'issue',
          title: `Ephem pool task ${num}`,
          state: 'open',
          labels: ['stage:work', prio],
          stage: 'stage:work',
          priority: prio,
          priority_rank: prio === 'P0' ? 0 : prio === 'P1' ? 1 : 2,
          updated_at_ms: now + num,
        },
        now
      );
    }

    let createdCount = 0;
    const cmds = [];
    const execFn = async (_bin, args) => {
      createdCount++;
      cmds.push(args[0]);
      return {
        stdout: JSON.stringify({ conversationId: `ephem-conv-${createdCount}` }),
        stderr: '',
      };
    };

    const hostAdapter = createMockHostAdapter({ execFn });
    const res = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: now, execFn, hostAdapter });
    assert.deepEqual(cmds, ['new-conversation', 'new-conversation']);
    assert.equal(
      res.dispatched.find((d) => d.number === 203)?.status,
      'queued_busy'
    );
    assert.equal(db.countActiveOccupancyForSubscription('sub:ephem-pool', now), 2);
  } finally {
    cleanup();
  }
});

test('Worker-B active GitHub lease blocks duplicate Worker-A occupancy on subsequent ticks, and acquireOccupancy keeps slot exclusive', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const sub = {
      ...makeWorkerPoolSub(),
      id: 'sub:acme__app:worker-pool',
      poolMembers: makeWorkerPoolSub().poolMembers.map((m) => ({
        ...m,
        windowMode: 'ephemeral',
        conversationId: '',
      })),
    };
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo: 'acme/app', enabled: true }],
      subscriptions: [sub],
    });
    const t0 = Date.parse('2026-12-21T03:00:00Z');
    db.upsertRepoItem(
      {
        scopeKey: 'github.com|default|acme/app',
        repo: 'acme/app',
        number: 58,
        kind: 'issue',
        title: 'Lease exclusivity check',
        state: 'open',
        labels: ['stage:work', 'P2'],
        stage: 'stage:work',
        priority: 'P2',
        priority_rank: 2,
        updated_at_ms: t0,
      },
      t0
    );

    // Worker-B holds active GitHub lease (even if local occupancy expired or was cleared)
    const leaseB = {
      issue: 58,
      slot: 'default',
      unit: 'Worker-B',
      nonce: 'wb-58',
      acquiredAt: new Date(t0).toISOString(),
      expiresAt: new Date(t0 + 90 * 60_000).toISOString(),
      status: 'active',
    };
    db.upsertRepoEvents('github.com|default|acme/app', 58, [
      {
        event_uid: 'comment:5801',
        event_type: 'comment',
        author_login: 'octocat',
        body: `<!-- factory:lease ${JSON.stringify(leaseB)} -->`,
        created_at_iso: leaseB.acquiredAt,
        created_at_ms: t0,
      },
    ]);

    let execCalls = 0;
    const execFn = async () => {
      execCalls += 1;
      return { stdout: JSON.stringify({ conversationId: `conv-${execCalls}` }), stderr: '' };
    };

    const hostAdapter = createMockHostAdapter({ execFn });
    const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: t0 + 50 * 60_000,
      execFn,
      hostAdapter,
    });
    assert.equal(execCalls, 0);
    assert.equal(tick.dispatched[0]?.status, 'skipped_leased');
    assert.equal(tick.dispatched[0]?.unit, 'Worker-B');
    assert.equal(db.listActiveOccupancy({ scopeKey: 'github.com|default|acme/app', repo: 'acme/app', number: 58, nowMs: t0 + 50 * 60_000 }).length, 0);

    // Slot exclusivity in acquireOccupancy: replacing worker-b with worker-a on same slot removes worker-b
    db.acquireOccupancy({
      memberId: 'worker-b',
      subscriptionId: sub.id,
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 58,
      slot: 'default',
      conversationId: 'conv-wb',
      unit: 'Worker-B',
      nowMs: t0,
    });
    db.acquireOccupancy({
      memberId: 'worker-a',
      subscriptionId: sub.id,
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 58,
      slot: 'default',
      conversationId: 'conv-wa',
      unit: 'Worker-A',
      nowMs: t0 + 1000,
    });
    const occs = db.listActiveOccupancy({ scopeKey: 'github.com|default|acme/app', repo: 'acme/app', number: 58, nowMs: t0 + 1000 });
    assert.equal(occs.length, 1);
    assert.equal(occs[0].member_id, 'worker-a');
    assert.equal(occs[0].conversation_id, 'conv-wa');
  } finally {
    cleanup();
  }
});

test('orchestrator suppresses stale wake:worker on stage_reentry and subsequent stage:judge while preserving followup and cross-stage wake:control', async () => {
  const { db, cleanup } = createTempDb();
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  try {
    const scopeKey = 'github.com|default|acme/app';
    const workerSub = {
      ...makeWorkerPoolSub(),
      routeMode: 'pool',
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:work'],
        anyLabels: [],
        excludeLabels: ['stage:blocked'],
        wakeAgentIds: ['worker'],
        respectLeases: false,
      },
      poolMembers: makeWorkerPoolSub().poolMembers.map((m) => ({
        ...m,
        windowMode: 'ephemeral',
        conversationId: '',
      })),
    };
    const judgeSub = {
      id: 'sub:judge',
      repo: 'acme/app',
      name: 'Judge',
      unit: 'Judge',
      role: 'judge',
      enabled: true,
      routeMode: 'ephemeral',
      cooldownSec: 0,
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:judge'],
        anyLabels: [],
        excludeLabels: ['stage:blocked'],
        wakeAgentIds: ['judge'],
        respectLeases: false,
      },
    };
    const controlSub = {
      id: 'sub:control',
      repo: 'acme/app',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      conversationId: 'conv-ctrl-291',
      cooldownSec: 0,
      rules: {
        itemKinds: ['issue', 'pr'],
        allLabels: [],
        anyLabels: ['stage:blocked'],
        excludeLabels: ['叫停'],
        wakeAgentIds: ['control'],
        respectLeases: false,
      },
    };
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo: 'acme/app', enabled: true }],
      subscriptions: [workerSub, judgeSub, controlSub],
    });

    let callSeq = 0;
    const dispatchedTargets = [];
    const execFn = async (_bin, args) => {
      callSeq += 1;
      dispatchedTargets.push(args);
      return { stdout: JSON.stringify({ conversationId: `conv-${callSeq}` }), stderr: '' };
    };

    const hostAdapter = createMockHostAdapter({ execFn });

    const setLabels = (labels, ts) => {
      const stage = labels.find((l) => l.startsWith('stage:')) || '';
      db.upsertRepoItem(
        {
          scopeKey,
          repo: 'acme/app',
          number: 291,
          kind: 'issue',
          title: 'Wake worker reentry deduplication',
          state: 'open',
          labels,
          stage,
          priority: 'P2',
          priority_rank: 2,
          updated_at_ms: ts,
        },
        ts
      );
    };

    // 1. Initial stage:work -> stage_enter dispatches worker once
    const tEnter = 1_798_427_000_000;
    setLabels(['stage:work', 'P2'], tEnter);
    const tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tEnter, execFn, hostAdapter });
    assert.deepEqual(
      tick1.dispatched.map((d) => [d.subscriptionId, d.status]),
      [['sub:worker-pool', 'sent']]
    );

    // 2. Worker finishes -> stage:judge (worker exits stage_rule, judge enters)
    const tJudge1 = tEnter + 60_000;
    setLabels(['stage:judge', 'P2'], tJudge1);
    const tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tJudge1, execFn, hostAdapter });
    assert.deepEqual(
      tick2.dispatched.map((d) => [d.subscriptionId, d.status]),
      [['sub:judge', 'sent']]
    );

    // 3. AC-1 & AC-2: Judge posts wake:worker:rework in the same second as stage_reentry -> stage:work
    // Must dispatch ONLY stage_reentry (never duplicate wake:worker:rework in the same tick)
    const tReentry = tJudge1 + 60_250;
    const tReentryGitHubSec = Math.floor(tReentry / 1000) * 1000;
    setLabels(['stage:work', 'P2'], tReentry);
    db.upsertRepoEvents(scopeKey, 291, [
      {
        event_uid: 'comment:rework-1',
        event_type: 'comment',
        author_login: 'judge-bot',
        body: '<!-- wake:worker:rework from=Judge -->\nplease address review',
        created_at_iso: new Date(tReentryGitHubSec).toISOString(),
        created_at_ms: tReentryGitHubSec,
      },
    ]);
    const tick3 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tReentry, execFn, hostAdapter });
    const tick3Workers = tick3.dispatched.filter((d) => d.subscriptionId === 'sub:worker-pool');
    assert.equal(tick3Workers.length, 1, 'stage_reentry + same-second wake:worker must dispatch Worker only once');
    assert.equal(tick3Workers[0].status, 'sent');
    const reentryLog = db.getDispatchByEventKey('rule:sub:worker-pool:github.com|default|acme/app#291:e2');
    assert.equal(reentryLog?.rule_reason, 'stage_reentry');
    const suppressedRework = db.getDispatchByEventKey(
      'wake:sub:worker-pool:github.com|default|acme/app#291:comment:rework-1:worker:rework'
    );
    assert.equal(suppressedRework?.status, 'skipped');
    assert.equal(suppressedRework?.rule_reason, 'superseded_by_stage_rule');

    // 4. AC-3: While staying in stage:work, strictly newer wake:worker:followup AND cross-stage wake:control both fire
    db.releaseOccupancy({ subscriptionId: 'sub:worker-pool', scopeKey, number: 291 });
    const tFollowup = tReentry + 2_000;
    db.upsertRepoEvents(scopeKey, 291, [
      {
        event_uid: 'comment:followup-1',
        event_type: 'comment',
        author_login: 'human-user',
        body: '<!-- wake:worker:followup from=Control -->\nextra requirement',
        created_at_iso: new Date(tFollowup).toISOString(),
        created_at_ms: tFollowup,
      },
      {
        event_uid: 'comment:ctrl-1',
        event_type: 'comment',
        author_login: 'human-user',
        body: '<!-- wake:control:clarify from=Worker-B -->\nquestion on stage:work',
        created_at_iso: new Date(tFollowup).toISOString(),
        created_at_ms: tFollowup,
      },
    ]);
    const tick4 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tFollowup + 500, execFn, hostAdapter });
    assert.deepEqual(
      tick4.dispatched.map((d) => [d.subscriptionId, d.status]).sort(),
      [
        ['sub:control', 'sent'],
        ['sub:worker-pool', 'sent'],
      ]
    );
    assert.equal(
      db.getDispatchByEventKey('wake:sub:worker-pool:github.com|default|acme/app#291:comment:followup-1:worker:followup')?.status,
      'sent'
    );
    assert.equal(
      db.getDispatchByEventKey('wake:sub:control:github.com|default|acme/app#291:comment:ctrl-1:control:clarify')?.status,
      'sent'
    );

    // 5. AC-1: Worker finishes and moves Issue back to stage:judge -> subsequent ticks must NOT re-dispatch old wake:worker:rework
    const tJudge2 = tFollowup + 60_000;
    setLabels(['stage:judge', 'P2'], tJudge2);
    const tick5 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tJudge2, execFn, hostAdapter });
    assert.deepEqual(
      tick5.dispatched.map((d) => [d.subscriptionId, d.status]),
      [['sub:judge', 'sent']]
    );

    const tick6 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tJudge2 + 35_000, execFn, hostAdapter });
    assert.equal(
      tick6.dispatched.filter((d) => d.subscriptionId === 'sub:worker-pool').length,
      0,
      'Subsequent stage:judge poll must not re-dispatch stale wake:worker:rework'
    );
  } finally {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    cleanup();
  }
});

test('AC-3: Control exiting stage:spec to stage:work still delivers post-enter cross-stage wake:control in both comment sync orders', async () => {
  for (const commentSyncTiming of ['at_first_work_poll', 'on_subsequent_poll']) {
    const { db, cleanup } = createTempDb();
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    try {
      const scopeKey = 'github.com|default|acme/app';
      const controlSub = {
        id: 'sub:control',
        repo: 'acme/app',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-ctrl-spec',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue', 'pr'],
          allLabels: ['stage:spec'],
          anyLabels: [],
          excludeLabels: ['叫停'],
          wakeAgentIds: ['control'],
          respectLeases: false,
        },
      };
      const cfg = normalizeConfig({
        dispatchEnabled: true,
        notifyDesktop: false,
        repos: [{ repo: 'acme/app', enabled: true }],
        subscriptions: [controlSub],
      });

      const execCalls = [];
      const execFn = async (_bin, args) => {
        execCalls.push(args);
        return { stdout: JSON.stringify({ conversationId: 'conv-ctrl-spec' }), stderr: '' };
      };
      const hostAdapter = createMockHostAdapter({ execFn });

      const t0 = 1_798_427_000_000;
      const setItem = (labels, ts) => {
        const stage = labels.find((l) => l.startsWith('stage:')) || '';
        db.upsertRepoItem(
          {
            scopeKey,
            repo: 'acme/app',
            number: 291,
            kind: 'issue',
            title: 'Cross-stage Control wake after stage exit',
            state: 'open',
            labels,
            stage,
            priority: 'P2',
            priority_rank: 2,
            updated_at_ms: ts,
          },
          ts
        );
      };

      const syncCommentAt12s = () => {
        const tComment = t0 + 12_000;
        db.upsertRepoEvents(scopeKey, 291, [
          {
            event_uid: 'comment:ctrl-clarify',
            event_type: 'comment',
            author_login: 'worker-user',
            body: '<!-- wake:control:clarify from=Worker-A -->\nclarification needed after moving to stage:work',
            created_at_iso: new Date(tComment).toISOString(),
            created_at_ms: tComment,
          },
        ]);
      };

      // T+0: Control enters stage:spec and dispatches once
      setItem(['stage:spec', 'P2'], t0);
      const tick0 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter });
      assert.equal(tick0.dispatched.length, 1);
      assert.equal(tick0.dispatched[0].status, 'sent');

      // T+10s: Issue switches to stage:work; T+12s: wake:control:clarify posted
      setItem(['stage:work', 'P2'], t0 + 10_000);
      if (commentSyncTiming === 'at_first_work_poll') {
        syncCommentAt12s();
      }

      // T+20s: First poll sees stage:work -> Control exits stage:spec (stage_exit must NOT raise wake watermark to T+20s)
      const tick20 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 20_000, execFn, hostAdapter });
      assert.equal(tick20.dispatched.length, 0);
      assert.equal(db.getLabelEpoch(controlSub.id, scopeKey, 291, 'stage_rule').is_active, 0);
      assert.equal(db.getLabelEpoch(controlSub.id, scopeKey, 291, 'stage_rule_enter').epoch, 0);

      if (commentSyncTiming === 'on_subsequent_poll') {
        syncCommentAt12s();
      }

      // T+30s: Poll sees wake:control:clarify (T+12s > T+0) -> delivered exactly once
      const tick30 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 30_000, execFn, hostAdapter });
      assert.equal(
        tick30.dispatched.length,
        1,
        `Expected wake:control:clarify delivery at T+30s (${commentSyncTiming})`
      );
      assert.equal(tick30.dispatched[0].status, 'sent');
      assert.equal(
        db.getDispatchByEventKey('wake:sub:control:github.com|default|acme/app#291:comment:ctrl-clarify:control:clarify')?.status,
        'sent'
      );

      // T+40s: Subsequent poll must not duplicate delivery
      const tick40 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 40_000, execFn, hostAdapter });
      assert.equal(tick40.dispatched.length, 0);
      assert.equal(execCalls.length, 2, `Expected 1 stage_enter + 1 wake:control (${commentSyncTiming})`);
    } finally {
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
      cleanup();
    }
  }
});

test('AC-1 & AC-2 upgrade boundary: legacy DB without stage_rule_enter suppresses delayed wake:worker even after 20+ followups across default and slot-suffixed event keys', async () => {
  for (const useSlotSuffix of [false, true]) {
    const { db, cleanup } = createTempDb();
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    try {
      const scopeKey = 'github.com|default|acme/app';
      const workerSub = {
        ...makeWorkerPoolSub(),
        routeMode: 'pool',
        rules: {
          itemKinds: ['issue'],
          allLabels: ['stage:work'],
          anyLabels: [],
          excludeLabels: ['stage:blocked'],
          wakeAgentIds: ['worker'],
          respectLeases: false,
        },
        poolMembers: makeWorkerPoolSub().poolMembers.map((m) => ({
          ...m,
          windowMode: 'ephemeral',
          conversationId: '',
        })),
      };
      const judgeSub = {
        id: 'sub:judge',
        repo: 'acme/app',
        name: 'Judge',
        unit: 'Judge',
        role: 'judge',
        enabled: true,
        routeMode: 'ephemeral',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue'],
          allLabels: ['stage:judge'],
          anyLabels: [],
          excludeLabels: ['stage:blocked'],
          wakeAgentIds: ['judge'],
          respectLeases: false,
        },
      };
      const controlSub = {
        id: 'sub:control',
        repo: 'acme/app',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-ctrl-legacy',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue', 'pr'],
          allLabels: ['stage:spec'],
          anyLabels: [],
          excludeLabels: ['叫停'],
          wakeAgentIds: ['control'],
          respectLeases: false,
        },
      };
      const cfg = normalizeConfig({
        dispatchEnabled: true,
        notifyDesktop: false,
        repos: [{ repo: 'acme/app', enabled: true }],
        subscriptions: [workerSub, judgeSub, controlSub],
      });

      let callSeq = 0;
      const execFn = async () => {
        callSeq += 1;
        return { stdout: JSON.stringify({ conversationId: `conv-${callSeq}` }), stderr: '' };
      };
      const hostAdapter = createMockHostAdapter({ execFn });

      const setItem = (labels, ts) => {
        const stage = labels.find((l) => l.startsWith('stage:')) || '';
        db.upsertRepoItem(
          {
            scopeKey,
            repo: 'acme/app',
            number: 291,
            kind: 'issue',
            title: 'Legacy DB upgrade watermark beyond 20 followups',
            state: 'open',
            labels,
            stage,
            priority: 'P2',
            priority_rank: 2,
            updated_at_ms: ts,
          },
          ts
        );
      };

      const t0 = 1_798_427_000_000;
      // Control enters stage:spec at t0, then exits to stage:work
      setItem(['stage:spec', 'P2'], t0);
      await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter });

      // Worker e1 -> Judge -> Worker e2 reentry
      const tWork1 = t0 + 10_000;
      setItem(['stage:work', 'P2'], tWork1);
      await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tWork1, execFn, hostAdapter });

      const tJudge1 = tWork1 + 60_000;
      setItem(['stage:judge', 'P2'], tJudge1);
      await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tJudge1, execFn, hostAdapter });

      const tReentry = tJudge1 + 60_250;
      const tReentrySec = Math.floor(tReentry / 1000) * 1000;
      setItem(['stage:work', 'P2'], tReentry);
      await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tReentry, execFn, hostAdapter });

      if (useSlotSuffix) {
        // Rewrite e2 event_key to slot-suffixed variant (as produced by Best-of-2 / multi-slot)
        db.conn
          .prepare('UPDATE dispatch_log SET event_key = ?, slot = ? WHERE event_key = ?')
          .run(
            'rule:sub:worker-pool:github.com|default|acme/app#291:e2:worker-b',
            'worker-b',
            'rule:sub:worker-pool:github.com|default|acme/app#291:e2'
          );
      }

      // Simulate 25 subsequent follow-up dispatches under the same subscription + issue
      // so the e2 entry row falls outside the newest 20 rows.
      for (let i = 1; i <= 25; i += 1) {
        const tFollow = tReentry + i * 60_000;
        db.releaseOccupancy({ subscriptionId: 'sub:worker-pool', scopeKey, number: 291 });
        db.upsertRepoEvents(scopeKey, 291, [
          {
            event_uid: `comment:followup-${i}`,
            event_type: 'comment',
            author_login: 'human-user',
            body: `<!-- wake:worker:followup-${i} from=Control -->\nfollowup ${i}`,
            created_at_iso: new Date(tFollow).toISOString(),
            created_at_ms: tFollow,
          },
        ]);
        const followTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tFollow + 500, execFn, hostAdapter });
        assert.equal(
          followTick.dispatched.filter((d) => d.subscriptionId === 'sub:worker-pool').length,
          1
        );
      }

      // Move back to stage:judge and strip stage_rule_enter to mimic an un-upgraded legacy DB
      const tJudge2 = tReentry + 26 * 60_000;
      setItem(['stage:judge', 'P2'], tJudge2);
      await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tJudge2, execFn, hostAdapter });
      db.conn.prepare("DELETE FROM label_epochs WHERE rule_key = 'stage_rule_enter'").run();

      // Now sync a delayed rework comment created in the exact same second as e2 reentry
      // AND a new post-spec Control wake comment: Worker must NOT re-dispatch, Control MUST deliver.
      db.upsertRepoEvents(scopeKey, 291, [
        {
          event_uid: 'comment:delayed-rework-e2',
          event_type: 'comment',
          author_login: 'judge-bot',
          body: '<!-- wake:worker:rework from=Judge -->\ndelayed rework from e2',
          created_at_iso: new Date(tReentrySec).toISOString(),
          created_at_ms: tReentrySec,
        },
        {
          event_uid: 'comment:post-exit-ctrl',
          event_type: 'comment',
          author_login: 'worker-user',
          body: '<!-- wake:control:clarify from=Worker-A -->\npost-spec clarification',
          created_at_iso: new Date(tJudge2 + 5_000).toISOString(),
          created_at_ms: tJudge2 + 5_000,
        },
      ]);

      const postUpgradeTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
        nowMs: tJudge2 + 10_000,
        execFn,
        hostAdapter,
      });
      assert.equal(
        postUpgradeTick.dispatched.filter((d) => d.subscriptionId === 'sub:worker-pool').length,
        0,
        `Legacy DB must suppress same-second delayed wake:worker even with 25 followups (slotSuffix=${useSlotSuffix})`
      );
      assert.equal(
        postUpgradeTick.dispatched.filter((d) => d.subscriptionId === 'sub:control' && d.status === 'sent').length,
        1,
        'Legacy DB must still deliver post-enter cross-stage wake:control'
      );
    } finally {
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
      cleanup();
    }
  }
});

test('isolation regression: ambient GTD_HOST_ID=codex and CODEX_HOME never invoke codex binary or write sessions', async () => {
  const { db, cleanup } = createTempDb();
  const sentinelRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-codex-sentinel-'));
  const sentinelCodexHome = path.join(sentinelRoot, 'codex-home');
  const sentinelLog = path.join(sentinelRoot, 'codex-invoked.log');
  const sentinelBin = path.join(sentinelRoot, 'codex');
  fs.mkdirSync(sentinelCodexHome, { recursive: true });
  fs.writeFileSync(
    sentinelBin,
    `#!/bin/sh\necho "invoked:$*" >> "${sentinelLog}"\nexit 1\n`,
    { mode: 0o755 }
  );

  // Override process.env inside this test to simulate an ambient Codex host shell
  const iso = isolateProcessHostEnv({ hostId: 'codex', codexBin: sentinelBin });
  process.env.CODEX_HOME = sentinelCodexHome;
  process.env.CODEX_THREAD_ID = '01900000-0000-7000-8000-000000000000';
  process.env.CODEX_SESSION_ID = 'codex-session-leak-check';

  try {
    const scopeKey = 'github.com|default|acme/app';
    const workerSub = {
      ...makeWorkerPoolSub(),
      poolMembers: makeWorkerPoolSub().poolMembers.map((m) => ({
        ...m,
        windowMode: 'ephemeral',
        conversationId: '',
      })),
    };
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo: 'acme/app', enabled: true }],
      subscriptions: [workerSub],
    });
    const t0 = 1_798_427_000_000;
    db.upsertRepoItem(
      {
        scopeKey,
        repo: 'acme/app',
        number: 291,
        kind: 'issue',
        title: 'Isolation regression guard',
        state: 'open',
        labels: ['stage:work', 'P2'],
        stage: 'stage:work',
        priority: 'P2',
        priority_rank: 2,
        updated_at_ms: t0,
      },
      t0
    );

    const calls = [];
    const execFn = async (bin, args) => {
      calls.push({ bin, args });
      return { stdout: JSON.stringify({ conversationId: 'mock-conv-291' }), stderr: '' };
    };
    const hostAdapter = createMockHostAdapter({ execFn });
    const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: t0,
      execFn,
      hostAdapter,
      env: { HOME: iso.homeDir, CODEX_HOME: sentinelCodexHome },
    });

    assert.equal(tick.dispatched.length, 1);
    assert.equal(tick.dispatched[0].status, 'sent');
    assert.equal(calls.length, 1);
    assert.equal(fs.existsSync(sentinelLog), false, 'codex binary must never be spawned');
    assert.deepEqual(fs.readdirSync(sentinelCodexHome), [], 'CODEX_HOME must remain empty (0 new sessions)');
  } finally {
    iso.restore();
    cleanup();
    fs.rmSync(sentinelRoot, { recursive: true, force: true });
  }
});
