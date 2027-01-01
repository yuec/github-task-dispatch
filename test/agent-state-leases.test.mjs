import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSanitizedScopeProjection } from '../src/control/state-projection.mjs';
import { normalizeConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { buildPresetSubscriptions } from '../src/shared/factory-init.mjs';
import { getActiveLeasesBySlot } from '../src/shared/factory-protocol.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const LEASE_MODULE_PATH = path.join(PROJECT_ROOT, 'src', 'shared', 'agent-state-leases.mjs');

async function loadLeaseModule() {
  return await import('../src/shared/agent-state-leases.mjs');
}

let cachedUiBundle = null;
async function loadSharedUiBundle(t) {
  const harness = createUiTestHarness(t, { prefix: 'gtd-agent-state-leases-ui-' });
  if (!cachedUiBundle) {
    cachedUiBundle = await harness.loadBundle({
      exports: [
        `export { resolveRepoAgentStates } from '@/lib/status';`,
        `export { TasksView } from '@/components/TasksView';`,
        `export { TooltipProvider } from '@/components/ui/tooltip';`,
      ],
    });
  }
  return { harness, ui: cachedUiBundle };
}

function makeActiveLease(nowMs, overrides = {}) {
  return {
    issue: 380,
    slot: 'default',
    unit: 'Worker-A',
    machine: 'dev-box.local',
    model: 'pro',
    nonce: 'nonce-1234',
    acquiredAt: new Date(nowMs - 60_000).toISOString(),
    expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
    status: 'active',
    commentId: 'comment:99001',
    createdAt: new Date(nowMs - 55_000).toISOString(),
    githubUser: 'octocat',
    ...overrides,
  };
}

function makeTask(repo, scopeKey, number, overrides = {}) {
  return {
    scope_key: scopeKey,
    repo,
    number,
    kind: 'issue',
    title: `Task #${number}`,
    html_url: `https://github.com/${repo}/issues/${number}`,
    state: 'open',
    labels: ['stage:work', 'P1', 'track:full'],
    stage: 'stage:work',
    priority: 'P1',
    priority_rank: 1,
    track: 'track:full',
    updated_at_ms: 1_798_600_000_000,
    active_leases: {},
    ...overrides,
  };
}

test('agent-state-leases.mjs is browser-safe, <= 800 lines, and has zero U+00B7', () => {
  assert.ok(fs.existsSync(LEASE_MODULE_PATH), 'src/shared/agent-state-leases.mjs must exist');
  const src = fs.readFileSync(LEASE_MODULE_PATH, 'utf8');
  const lines = src.replace(/\r?\n$/, '').split(/\r?\n/).length;
  assert.ok(lines <= 800, `agent-state-leases.mjs must be <= 800 lines, got ${lines}`);
  assert.equal(src.includes('\u00b7'), false, 'agent-state-leases.mjs must not contain U+00B7');
  assert.equal(
    /from\s+['"]node:|require\s*\(\s*['"]node:|from\s+['"](?:fs|path|os|crypto|child_process|http|https|net|sqlite)/i.test(src),
    false,
    'agent-state-leases.mjs must have zero Node built-in imports'
  );
});

test('parseLivenessTimestampMs parses seconds, ms, ISO strings and rejects invalid inputs without NaN', async () => {
  const { parseLivenessTimestampMs } = await loadLeaseModule();
  const iso = '2026-12-30T12:00:00.000Z';
  const expectedMs = Date.parse(iso);

  assert.equal(parseLivenessTimestampMs(null), 0);
  assert.equal(parseLivenessTimestampMs(undefined), 0);
  assert.equal(parseLivenessTimestampMs(''), 0);
  assert.equal(parseLivenessTimestampMs('   '), 0);
  assert.equal(parseLivenessTimestampMs(0), 0);
  assert.equal(parseLivenessTimestampMs(-1000), 0);
  assert.equal(parseLivenessTimestampMs(Number.NaN), 0);
  assert.equal(parseLivenessTimestampMs(Number.POSITIVE_INFINITY), 0);
  assert.equal(parseLivenessTimestampMs('not-a-date'), 0);

  assert.equal(parseLivenessTimestampMs(1_800_000_000), 1_800_000_000_000);
  assert.equal(parseLivenessTimestampMs(1_800_000_000_123), 1_800_000_000_123);
  assert.equal(parseLivenessTimestampMs('1800000000'), 1_800_000_000_000);
  assert.equal(parseLivenessTimestampMs(' 1800000000123 '), 1_800_000_000_123);
  assert.equal(parseLivenessTimestampMs('1800000000.5'), 1_800_000_000_500);
  assert.equal(parseLivenessTimestampMs(iso), expectedMs);
  assert.equal(parseLivenessTimestampMs(`  ${iso}  `), expectedMs);
});

test('parseStrictLeaseExpiryMs accepts only non-numeric date strings with finite positive Date.parse', async () => {
  const { parseStrictLeaseExpiryMs } = await loadLeaseModule();
  const iso = '2026-12-30T12:30:00.000Z';
  const expectedMs = Date.parse(iso);

  assert.equal(parseStrictLeaseExpiryMs(iso), expectedMs);
  assert.equal(parseStrictLeaseExpiryMs(`  ${iso}  `), expectedMs);

  const rejected = [
    '',
    '   ',
    'invalid',
    '0',
    '1800000000',
    '1800000000000',
    '1800000000.5',
    ' 1800000000 ',
    0,
    -1,
    1_800_000_000,
    1_800_000_000_000,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    null,
    undefined,
    true,
    {},
    [],
    '1970-01-01T00:00:00.000Z',
    '1969-12-31T23:59:59.000Z',
  ];
  for (const val of rejected) {
    assert.equal(parseStrictLeaseExpiryMs(val), 0, `expected 0 for ${JSON.stringify(val)}`);
  }
});

test('isLeaseRecordActive and hasActiveLease enforce plain object, exact active status, and strict > nowMs', async () => {
  const { isLeaseRecordActive, hasActiveLease } = await loadLeaseModule();
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  const active = makeActiveLease(nowMs, {
    expiresAt: new Date(nowMs + 1).toISOString(),
  });
  const exactNow = makeActiveLease(nowMs, {
    expiresAt: new Date(nowMs).toISOString(),
  });

  assert.equal(isLeaseRecordActive(active, nowMs), true);
  assert.equal(isLeaseRecordActive(exactNow, nowMs), false);

  for (const badRecord of [
    null,
    undefined,
    [],
    'active',
    42,
    { ...active, status: 'released' },
    { ...active, status: 'expired' },
    { ...active, status: undefined },
    { ...active, status: 'ACTIVE' },
    { ...active, status: 'Active' },
    { ...active, expiresAt: '' },
    { ...active, expiresAt: 0 },
    { ...active, expiresAt: 'invalid' },
    { ...active, expiresAt: '1800000000' },
    { ...active, expiresAt: 1_800_000_000_000 },
  ]) {
    assert.equal(isLeaseRecordActive(badRecord, nowMs), false);
  }

  assert.equal(hasActiveLease(null, nowMs), false);
  assert.equal(hasActiveLease(undefined, nowMs), false);
  assert.equal(hasActiveLease([], nowMs), false);
  assert.equal(hasActiveLease('str', nowMs), false);
  assert.equal(hasActiveLease({}, nowMs), false);
  assert.equal(hasActiveLease({ default: 'bad' }, nowMs), false);
  assert.equal(hasActiveLease({ default: exactNow }, nowMs), false);
  assert.equal(
    hasActiveLease(
      {
        'candidate-a': makeActiveLease(nowMs, { status: 'released' }),
        'candidate-b': exactNow,
      },
      nowMs
    ),
    false
  );
  assert.equal(
    hasActiveLease(
      {
        'candidate-a': exactNow,
        'candidate-b': active,
      },
      nowMs
    ),
    true
  );
});

test('resolveLeaseTarget enforces exact trim/lowercase match, pool preference, matchItemFn tie-break, no container match, and disabled veto', async () => {
  const { resolveLeaseTarget } = await loadLeaseModule();
  const repo = 'acme/target-repo';
  const subs = buildPresetSubscriptions(repo, 'factory-v3');
  const workerSub = subs.find((s) => s.role === 'worker');
  const sensorSub = subs.find((s) => s.role === 'sensor');
  const judgeSub = subs.find((s) => s.role === 'judge');

  // Empty / whitespace / unknown / pool container unit must return null
  assert.equal(resolveLeaseTarget({ unit: '' }, subs), null);
  assert.equal(resolveLeaseTarget({ unit: '   ' }, subs), null);
  assert.equal(resolveLeaseTarget({ unit: 'Ghost-Agent' }, subs), null);
  assert.equal(resolveLeaseTarget({ unit: workerSub.unit }, subs), null);
  assert.equal(resolveLeaseTarget({ unit: `  ${workerSub.unit.toUpperCase()}  ` }, subs), null);

  // Trim + mixed-case exact match on pool member
  const poolHit = resolveLeaseTarget({ unit: '  wOrKeR-a  ' }, subs);
  assert.ok(poolHit);
  assert.equal(poolHit.subscription.id, workerSub.id);
  assert.equal(poolHit.memberId, 'worker-a');
  assert.equal(poolHit.unit, 'Worker-A');
  assert.equal(poolHit.member.memberId, 'worker-a');

  // Pool member preferred over non-pool sub with the same unit name
  const duplicateNonPool = {
    id: 'sub:acme__target-repo:dup-worker-a',
    repo,
    name: 'Worker-A',
    unit: 'Worker-A',
    role: 'custom',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-dup',
    rules: { itemKinds: ['issue'], allLabels: ['stage:work'] },
    poolMembers: [],
  };
  const preferPool = resolveLeaseTarget({ unit: 'Worker-A' }, [duplicateNonPool, ...subs]);
  assert.equal(preferPool.subscription.id, workerSub.id);
  assert.equal(preferPool.memberId, 'worker-a');

  // Disabled pool member does NOT block enabled non-pool sub with same unit name
  const disabledPoolSub = {
    ...workerSub,
    poolMembers: workerSub.poolMembers.map((m) =>
      m.unit === 'Worker-A' ? { ...m, enabled: false } : m
    ),
  };
  const fallbackSameUnit = resolveLeaseTarget(
    { unit: 'Worker-A' },
    [disabledPoolSub, duplicateNonPool]
  );
  assert.equal(fallbackSameUnit.subscription.id, duplicateNonPool.id);
  assert.equal(fallbackSameUnit.memberId, '');
  assert.equal(fallbackSameUnit.member, null);

  // Disabled-only exact match returns null and NEVER falls back to another role
  assert.equal(
    resolveLeaseTarget({ unit: 'Worker-A' }, [disabledPoolSub, sensorSub, judgeSub]),
    null
  );
  const disabledSensorSub = { ...sensorSub, enabled: false };
  assert.equal(
    resolveLeaseTarget({ unit: 'Sensor' }, [disabledSensorSub, judgeSub]),
    null
  );

  // Tie-break among multiple enabled non-pool matches: matchItemFn wins, then array order
  const subFirst = {
    id: 'sub:acme__target-repo:custom-1',
    repo,
    name: 'Reviewer',
    unit: 'Reviewer',
    role: 'judge',
    enabled: true,
    routeMode: 'ephemeral',
    rules: { allLabels: ['stage:plan'] },
    poolMembers: [],
  };
  const subSecond = {
    id: 'sub:acme__target-repo:custom-2',
    repo,
    name: 'Reviewer',
    unit: 'Reviewer',
    role: 'judge',
    enabled: true,
    routeMode: 'ephemeral',
    rules: { allLabels: ['stage:judge'] },
    poolMembers: [],
  };
  const item = { labels: ['stage:judge'] };
  const matchFn = (it, sub) =>
    (sub.rules?.allLabels || []).every((lbl) => (it.labels || []).includes(lbl));
  assert.equal(
    resolveLeaseTarget({ unit: 'Reviewer' }, [subFirst, subSecond], item, matchFn).subscription.id,
    subSecond.id
  );
  assert.equal(
    resolveLeaseTarget({ unit: 'Reviewer' }, [subFirst, subSecond], item, () => false).subscription.id,
    subFirst.id
  );
});

test('projectActiveLeasesForSubscriptions enforces whitelist, slot key fallback, dual-key dedup, closed skip, and acquiredAt fallback', async () => {
  const { projectActiveLeasesForSubscriptions } = await loadLeaseModule();
  const repo = 'acme/proj-repo';
  const scopeKey = `github.com|default|${repo}`;
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  const subs = buildPresetSubscriptions(repo, 'factory-v3');
  const workerSub = subs.find((s) => s.role === 'worker');

  const createdIso = '2026-12-30T11:50:00.000Z';
  const expiresIso = '2026-12-30T12:45:00.000Z';

  const openTasks = [
    // #380: lease.slot is empty string -> must preserve map key 'candidate-b'; acquiredAt missing -> fallback to createdAt
    makeTask(repo, scopeKey, 380, {
      active_leases: {
        'candidate-b': makeActiveLease(nowMs, {
          issue: 380,
          slot: '',
          unit: 'Worker-B',
          acquiredAt: '',
          createdAt: createdIso,
          expiresAt: expiresIso,
        }),
      },
    }),
    // #381: both acquiredAt and createdAt missing -> acquiredAt must be 0 (never NaN)
    makeTask(repo, scopeKey, 381, {
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 381,
          slot: 'default',
          unit: 'Worker-A',
          acquiredAt: undefined,
          createdAt: undefined,
          expiresAt: expiresIso,
        }),
      },
    }),
    // #382: CAS race - (subId, 382, 'default') already occupied by Worker-A; lease claims Worker-B -> must skip
    makeTask(repo, scopeKey, 382, {
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 382,
          slot: 'default',
          unit: 'Worker-B',
          expiresAt: expiresIso,
        }),
      },
    }),
    // #383: same (subId, 'worker-a', 383) with different slot 'candidate-b' -> must skip
    makeTask(repo, scopeKey, 383, {
      active_leases: {
        'candidate-b': makeActiveLease(nowMs, {
          issue: 383,
          slot: 'candidate-b',
          unit: 'Worker-A',
          expiresAt: expiresIso,
        }),
      },
    }),
    // #384: closed task with leftover active lease -> must skip
    makeTask(repo, scopeKey, 384, {
      state: 'closed',
      active_leases: {
        default: makeActiveLease(nowMs, { issue: 384, unit: 'Worker-A', expiresAt: expiresIso }),
      },
    }),
    // #385: malformed active_leases containers -> must not throw or project
    makeTask(repo, scopeKey, 385, { active_leases: null }),
    makeTask(repo, scopeKey, 386, { active_leases: [makeActiveLease(nowMs, { issue: 386 })] }),
    // #387: duplicate map keys for same (subId, 'worker-a', 387) -> project only once
    makeTask(repo, scopeKey, 387, {
      active_leases: {
        'slot-1': makeActiveLease(nowMs, {
          issue: 387,
          slot: 'slot-1',
          unit: 'Worker-A',
          expiresAt: expiresIso,
        }),
        'slot-2': makeActiveLease(nowMs, {
          issue: 387,
          slot: 'slot-2',
          unit: 'Worker-A',
          expiresAt: expiresIso,
        }),
      },
    }),
  ];

  const activeTasksBySubId = new Map([
    [
      workerSub.id,
      [
        { number: 382, slot: 'default', unit: 'Worker-A', memberId: 'worker-a', source: 'occupancy' },
        { number: 383, slot: 'default', unit: 'Worker-A', memberId: 'worker-a', source: 'occupancy' },
      ],
    ],
  ]);

  const dag = {
    metaByNumber: new Map([
      [380, { dependencyState: 'blocked', blockedByOpen: [{ number: 10 }], cyclePeers: [380, 389] }],
    ]),
  };

  const projected = projectActiveLeasesForSubscriptions({
    openTasks,
    allRepoSubs: subs,
    activeTasksBySubId,
    taskByNumber: new Map(openTasks.map((t) => [t.number, t])),
    dag,
    nowMs,
    normalizeAssigneesFn: (it) => (Array.isArray(it?.assignees) ? it.assignees : []),
    resolveStageFn: (it) => it?.stage || '',
    resolvePriorityFn: (it) => it?.priority || '',
    computeProgressFn: (it) => ({
      stepIndex: 1,
      totalSteps: 6,
      currentStage: it?.stage || '',
      stageLabel: '实施',
      isBlocked: false,
      steps: [],
    }),
  });

  const entries = projected.get(workerSub.id) || [];
  assert.deepEqual(
    entries.map((e) => [e.number, e.slot, e.unit, e.memberId]),
    [
      [380, 'candidate-b', 'Worker-B', 'worker-b'],
      [381, 'default', 'Worker-A', 'worker-a'],
      [387, 'slot-1', 'Worker-A', 'worker-a'],
    ]
  );

  const e380 = entries[0];
  assert.equal(e380.source, 'github_lease');
  assert.equal(e380.conversationId, '');
  assert.equal(e380.acquiredAt, Date.parse(createdIso));
  assert.equal(e380.expiresAt, Date.parse(expiresIso));
  assert.equal(e380.liveness, 'unknown');
  assert.equal(e380.isStalled, false);
  assert.equal(e380.conversationRunState, '');
  assert.equal(e380.lastActiveAt, 0);
  assert.equal(e380.inactiveSinceAt, 0);
  assert.equal(e380.dependencyState, 'blocked');
  assert.deepEqual(e380.cyclePeers, [380, 389]);

  for (const forbidden of ['machine', 'nonce', 'commentId', 'githubUser']) {
    assert.equal(Object.prototype.hasOwnProperty.call(e380, forbidden), false, `must not leak ${forbidden}`);
  }

  const e381 = entries[1];
  assert.equal(e381.acquiredAt, 0);
  assert.equal(Number.isNaN(e381.acquiredAt), false);
});

test('resolveRepoAgentStates projects active github_lease with parity, best-of-2 split, dedup, disabled veto, and cross-repo isolation', async (t) => {
  const { ui } = await loadSharedUiBundle(t);
  const repo = 'acme/ui-lease-repo';
  const scopeKey = `github.com|default|${repo}`;
  const otherScopeKey = 'github.com|default|acme/other-repo';
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  const subs = buildPresetSubscriptions(repo, 'factory-v3');
  const workerSub = subs.find((s) => s.role === 'worker');
  const judgeSub = subs.find((s) => s.role === 'judge');
  const sensorSub = subs.find((s) => s.role === 'sensor');
  const disabledCustomSub = {
    id: 'sub:acme__ui-lease-repo:legacy-dev',
    scopeKey,
    repo,
    name: 'LegacyDev',
    unit: 'LegacyDev',
    role: 'custom',
    enabled: false,
    routeMode: 'per-role',
    conversationId: '',
    rules: { itemKinds: ['issue'], allLabels: ['legacy'] },
    poolMembers: [],
  };
  const unboundWorkerSub = {
    ...workerSub,
    poolMembers: workerSub.poolMembers.map((m) =>
      m.unit === 'Worker-A' ? { ...m, windowMode: 'bound', conversationId: '', windowBound: false } : m
    ),
  };

  const tasks = [
    makeTask(repo, scopeKey, 380, {
      stage: 'stage:work',
      labels: ['stage:work', 'P1', 'track:full'],
      active_leases: {
        default: makeActiveLease(nowMs, { issue: 380, unit: 'Worker-A' }),
      },
    }),
    // Cross-stage leftover lease: task in stage:judge still held by Worker-B
    makeTask(repo, scopeKey, 377, {
      stage: 'stage:judge',
      labels: ['stage:judge', 'P1', 'track:full'],
      active_leases: {
        default: makeActiveLease(nowMs, { issue: 377, unit: 'Worker-B' }),
      },
    }),
    // best-of-2: candidate-a in occupancy, candidate-b in active_leases with empty lease.slot
    makeTask(repo, scopeKey, 390, {
      stage: 'stage:work',
      labels: ['stage:work', 'mode:best-of-2', 'P1'],
      active_leases: {
        'candidate-b': makeActiveLease(nowMs, { issue: 390, slot: '', unit: 'Worker-B' }),
      },
    }),
    // Non-pool per-role lease without occupancy
    makeTask(repo, scopeKey, 391, {
      stage: 'stage:sensor',
      labels: ['stage:sensor', 'P1'],
      active_leases: {
        default: makeActiveLease(nowMs, { issue: 391, unit: 'Sensor' }),
      },
    }),
    // Disabled subscription lease must NOT project or fall back
    makeTask(repo, scopeKey, 392, {
      stage: 'stage:work',
      labels: ['legacy'],
      active_leases: {
        default: makeActiveLease(nowMs, { issue: 392, unit: 'LegacyDev' }),
      },
    }),
    // Expired / numeric / exact-now / released leases must NOT project
    makeTask(repo, scopeKey, 393, {
      stage: 'stage:work',
      labels: ['stage:work'],
      active_leases: {
        a: makeActiveLease(nowMs, { issue: 393, unit: 'Worker-A', expiresAt: '1800000000' }),
        b: makeActiveLease(nowMs, { issue: 393, unit: 'Worker-A', expiresAt: 1_800_000_000_000 }),
        c: makeActiveLease(nowMs, { issue: 393, unit: 'Worker-A', expiresAt: new Date(nowMs).toISOString() }),
        d: makeActiveLease(nowMs, { issue: 393, unit: 'Worker-A', status: 'released' }),
      },
    }),
    // Closed task and cross-repo task must NOT project
    makeTask(repo, scopeKey, 394, {
      state: 'closed',
      active_leases: {
        default: makeActiveLease(nowMs, { issue: 394, unit: 'Worker-A' }),
      },
    }),
    makeTask('acme/other-repo', otherScopeKey, 395, {
      active_leases: {
        default: makeActiveLease(nowMs, { issue: 395, unit: 'Worker-A' }),
      },
    }),
  ];

  const occupancies = [
    {
      scope_key: scopeKey,
      member_id: 'worker-a',
      subscription_id: workerSub.id,
      repo,
      number: 390,
      slot: 'candidate-a',
      conversation_id: 'conv-wa-390',
      unit: 'Worker-A',
      acquired_at: nowMs - 10_000,
      expires_at: nowMs + 600_000,
      status: 'busy',
    },
  ];

  const agentStates = ui.resolveRepoAgentStates({
    repo,
    scopeKey,
    subscriptions: [
      ...subs.filter((s) => s.id !== workerSub.id),
      unboundWorkerSub,
      disabledCustomSub,
    ],
    tasks,
    occupancies,
    nowMs,
  });

  const workerState = agentStates.find((a) => a.subscriptionId === workerSub.id);
  const judgeState = agentStates.find((a) => a.subscriptionId === judgeSub.id);
  const sensorState = agentStates.find((a) => a.subscriptionId === sensorSub.id);
  const legacyState = agentStates.find((a) => a.subscriptionId === disabledCustomSub.id);

  assert.equal(workerState.status, 'busy');
  assert.equal(workerState.busyCount, 2);
  // unbound Worker-A hitting active github_lease counts as busy and readyCount
  assert.equal(workerState.readyCount, 2);

  const workerA = workerState.memberStates.find((m) => m.unit === 'Worker-A');
  const workerB = workerState.memberStates.find((m) => m.unit === 'Worker-B');
  assert.equal(workerA.status, 'busy');
  assert.equal(workerB.status, 'busy');

  const occ390 = workerA.activeTasks.find((at) => at.number === 390);
  const lease380 = workerA.activeTasks.find((at) => at.number === 380);
  assert.equal(occ390.source, 'occupancy');
  assert.equal(lease380.source, 'github_lease');
  assert.equal(lease380.conversationId, '');
  assert.equal(Object.prototype.hasOwnProperty.call(lease380, 'nonce'), false);

  const lease377 = workerB.activeTasks.find((at) => at.number === 377);
  const lease390b = workerB.activeTasks.find((at) => at.number === 390);
  assert.equal(lease377.source, 'github_lease');
  assert.equal(lease390b.source, 'github_lease');
  assert.equal(lease390b.slot, 'candidate-b');

  // Pending task exclusions match activeNumberSet per subscription
  const workerPending = workerState.pendingTasks.map((pt) => pt.number);
  assert.equal(workerPending.includes(380), false);
  assert.equal(workerPending.includes(390), false);
  assert.equal(workerPending.includes(393), true);
  assert.equal(judgeState.pendingTasks.some((pt) => pt.number === 377), true);

  // Non-pool per-role sub with active lease and no occupancy becomes busy
  assert.equal(sensorState.status, 'busy');
  assert.equal(sensorState.activeTasks.length, 1);
  assert.equal(sensorState.activeTasks[0].source, 'github_lease');

  // Disabled sub stays empty
  assert.equal(legacyState.status, 'disabled');
  assert.deepEqual(legacyState.activeTasks, []);
  assert.deepEqual(legacyState.pendingTasks, []);

  // Excluded invalid/closed/cross-repo tasks never appear in Worker activeTasks
  const workerActiveNums = workerState.activeTasks.map((at) => at.number);
  for (const excludedNum of [392, 393, 394, 395]) {
    assert.equal(workerActiveNums.includes(excludedNum), false, `#${excludedNum} must not project`);
  }
});

test('TasksView TaskSummary, isActiveTask, and matchesFilterCandidate use strict hasActiveLease and keep blocked priority', async (t) => {
  const { harness, ui } = await loadSharedUiBundle(t);
  const repo = 'acme/tasks-view-lease';
  const scopeKey = `github.com|default|${repo}`;
  const fixedNow = Date.parse('2026-12-30T12:00:00.000Z');
  const origDateNow = Date.now;
  Date.now = () => fixedNow;
  t.after(() => {
    Date.now = origDateNow;
  });

  const subs = buildPresetSubscriptions(repo, 'factory-v3');
  const tasks = [
    // #401: no stage + active valid ISO lease -> running & active
    makeTask(repo, scopeKey, 401, {
      stage: '',
      labels: ['P1'],
      active_leases: {
        default: makeActiveLease(fixedNow, {
          issue: 401,
          unit: 'UnknownRole',
          expiresAt: new Date(fixedNow + 60_000).toISOString(),
        }),
      },
    }),
    // #402: no stage + expired lease (=== nowMs) -> unassigned, NOT active
    makeTask(repo, scopeKey, 402, {
      stage: '',
      labels: ['P1'],
      active_leases: {
        default: makeActiveLease(fixedNow, {
          issue: 402,
          unit: 'UnknownRole',
          expiresAt: new Date(fixedNow).toISOString(),
        }),
      },
    }),
    // #403: no stage + numeric string expiresAt -> unassigned, NOT active
    makeTask(repo, scopeKey, 403, {
      stage: '',
      labels: ['P1'],
      active_leases: {
        default: makeActiveLease(fixedNow, {
          issue: 403,
          unit: 'UnknownRole',
          expiresAt: String(Math.floor(fixedNow / 1000) + 3600),
        }),
      },
    }),
    // #404: no stage + released status -> unassigned, NOT active
    makeTask(repo, scopeKey, 404, {
      stage: '',
      labels: ['P1'],
      active_leases: {
        default: makeActiveLease(fixedNow, {
          issue: 404,
          unit: 'UnknownRole',
          status: 'released',
        }),
      },
    }),
    // #405: stage:blocked + valid active lease -> blocked (human attention priority)
    makeTask(repo, scopeKey, 405, {
      stage: 'stage:blocked',
      labels: ['stage:blocked', 'P0'],
      active_leases: {
        default: makeActiveLease(fixedNow, {
          issue: 405,
          unit: 'Worker-A',
          expiresAt: new Date(fixedNow + 60_000).toISOString(),
        }),
      },
    }),
    // #406: 叫停 label + valid active lease -> blocked (human attention priority)
    makeTask(repo, scopeKey, 406, {
      stage: '',
      labels: ['叫停', 'P0'],
      active_leases: {
        default: makeActiveLease(fixedNow, {
          issue: 406,
          unit: 'Worker-B',
          expiresAt: new Date(fixedNow + 60_000).toISOString(),
        }),
      },
    }),
  ];

  // 1. deskMode TaskSummary counts
  const deskMount = await harness.mount(
    (props) =>
      ui.createElement(
        ui.TooltipProvider,
        null,
        ui.createElement(ui.TasksView, props)
      ),
    {
      repo,
      scopeKey,
      subscriptions: subs,
      tasks,
      occupancies: [],
      officeActions: {},
      onInspectTask: () => {},
    },
    { ui }
  );
  deskMount.settle();

  const summaryButtons = deskMount.findAll(
    (n) => /^(?:执行中|待办|阻塞|未分配) \d+ 项$/.test(n.props?.['aria-label'] || '')
  );
  const summaryLabels = summaryButtons.map((b) => b.props['aria-label']);
  assert.ok(summaryLabels.includes('执行中 1 项'), `expected 执行中 1 项, got ${JSON.stringify(summaryLabels)}`);
  assert.ok(summaryLabels.includes('阻塞 2 项'), `expected 阻塞 2 项, got ${JSON.stringify(summaryLabels)}`);
  assert.ok(summaryLabels.includes('未分配 3 项'), `expected 未分配 3 项, got ${JSON.stringify(summaryLabels)}`);

  // 2. Filter bar active count (isActiveTask) & filtered stages list
  const filterMount = await harness.mount(
    (props) =>
      ui.createElement(
        ui.TooltipProvider,
        null,
        ui.createElement(ui.TasksView, props)
      ),
    {
      repo,
      scopeKey,
      subscriptions: subs,
      tasks,
      occupancies: [],
      onInspectTask: () => {},
    },
    { ui }
  );
  filterMount.settle();

  const allButtons = filterMount.findAll((n) => n.tag === 'button');
  const activeTab = allButtons.find((b) => /^进行中 \d+$/.test(filterMount.textOf(b).trim()));
  assert.ok(activeTab, 'expected 进行中 filter tab');
  assert.equal(
    filterMount.textOf(activeTab).trim(),
    '进行中 1',
    `expected only #401 active, got ${filterMount.textOf(activeTab).trim()}`
  );

  // Switch to 阶段列表 + 进行中 and verify only #401 renders
  const stagesBtn = filterMount.findAll((n) => n.tag === 'button').find((b) => filterMount.textOf(b).trim() === '阶段列表');
  assert.ok(stagesBtn, 'expected 阶段列表 button');
  filterMount.clickElement(stagesBtn);
  filterMount.settle();

  const activeTabAfterSwitch = filterMount
    .findAll((n) => n.tag === 'button')
    .find((b) => /^进行中 \d+$/.test(filterMount.textOf(b).trim()));
  filterMount.clickElement(activeTabAfterSwitch);
  filterMount.settle();

  const text = filterMount.textOf();
  assert.ok(text.includes('#401'), 'active task #401 must remain visible');
  for (const hiddenNum of ['#402', '#403', '#404', '#405', '#406']) {
    assert.equal(text.includes(hiddenNum), false, `${hiddenNum} must not appear in 进行中 list`);
  }
});

test('shared lease helpers and resolveRepoAgentStates tolerate non-string JSON object fields without TypeError', async (t) => {
  const {
    parseLivenessTimestampMs,
    resolveLeaseTarget,
    projectActiveLeasesForSubscriptions,
  } = await loadLeaseModule();
  const { ui } = await loadSharedUiBundle(t);
  const repo = 'acme/malformed-ui-lease';
  const scopeKey = `github.com|default|${repo}`;
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  const futureIso = new Date(nowMs + 30 * 60_000).toISOString();
  const subs = buildPresetSubscriptions(repo, 'factory-v3', { scopeKey });
  const badObj = { toString: 'test' };

  assert.equal(parseLivenessTimestampMs(badObj), 0);
  assert.equal(parseLivenessTimestampMs(['2026-12-30T12:00:00.000Z']), 0);
  assert.equal(resolveLeaseTarget({ unit: badObj }, subs), null);

  const tasks = [
    makeTask(repo, scopeKey, 500, {
      active_leases: {
        default: makeActiveLease(nowMs, { issue: 500, unit: 'Worker-B', expiresAt: futureIso }),
      },
    }),
    makeTask(repo, scopeKey, 501, {
      active_leases: {
        default: makeActiveLease(nowMs, { issue: 501, unit: badObj, expiresAt: futureIso }),
      },
    }),
    makeTask(repo, scopeKey, 502, {
      active_leases: {
        'candidate-b': makeActiveLease(nowMs, { issue: 502, slot: badObj, unit: 'Worker-A', expiresAt: futureIso }),
      },
    }),
    makeTask(repo, scopeKey, 503, {
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 503,
          slot: 'default',
          unit: 'Worker-A',
          acquiredAt: badObj,
          expiresAt: futureIso,
        }),
      },
    }),
  ];

  const projected = projectActiveLeasesForSubscriptions({
    openTasks: tasks,
    allRepoSubs: subs,
    nowMs,
  });
  const workerSub = subs.find((s) => s.role === 'worker');
  const projectedEntries = projected.get(workerSub.id) || [];
  assert.deepEqual(
    projectedEntries.map((e) => [e.number, e.slot, e.unit]),
    [
      [500, 'default', 'Worker-B'],
      [502, 'candidate-b', 'Worker-A'],
      [503, 'default', 'Worker-A'],
    ]
  );
  assert.equal(projectedEntries[2].acquiredAt, 0);

  const uiStates = ui.resolveRepoAgentStates({
    repo,
    scopeKey,
    subscriptions: subs,
    tasks,
    occupancies: [],
    nowMs,
  });
  const workerState = uiStates.find((a) => a.role === 'worker');
  assert.equal(workerState.status, 'busy');
  assert.equal(workerState.activeTasks.some((at) => at.number === 500 && at.source === 'github_lease'), true);
  assert.equal(workerState.activeTasks.some((at) => at.number === 501), false);
  assert.equal(workerState.activeTasks.find((at) => at.number === 502)?.slot, 'candidate-b');
  assert.equal(workerState.activeTasks.find((at) => at.number === 503)?.acquiredAt, 0);
});

test('agent-state-leases.mjs stays independent of agent-state.mjs and respects line budgets (#455)', () => {
  const leaseSrc = fs.readFileSync(LEASE_MODULE_PATH, 'utf8');
  assert.equal(/agent-state\.mjs/.test(leaseSrc), false, 'agent-state-leases.mjs must not reverse-import agent-state.mjs');
  for (const [rel, maxLines] of [
    ['src/shared/agent-state-leases.mjs', 800],
    ['src/shared/agent-state.mjs', 1000],
    ['src/ui/lib/status.ts', 1518],
  ]) {
    const src = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    const lines = src.replace(/\r?\n$/, '').split(/\r?\n/).length;
    assert.ok(lines <= maxLines, `${rel} must be <= ${maxLines} lines, got ${lines}`);
    assert.equal(src.includes('\u00b7'), false, `${rel} must not contain U+00B7`);
  }
});

test('resolveLeaseTarget never short-circuits single candidate and reports stageMatched accurately (#455)', async () => {
  const { resolveLeaseTarget } = await loadLeaseModule();
  const repo = 'acme/stale-target-repo';
  const subs = buildPresetSubscriptions(repo, 'factory-v3');
  const workerSub = subs.find((s) => s.role === 'worker');
  const matchByAllLabels = (it, sub) =>
    (sub.rules?.allLabels || []).every((lbl) => (it.labels || []).includes(lbl));

  // Omitted matchItemFn preserves compatibility with stageMatched: true
  const omitted = resolveLeaseTarget({ unit: 'Worker-A' }, subs);
  assert.ok(omitted);
  assert.equal(omitted.subscription.id, workerSub.id);
  assert.equal(omitted.memberId, 'worker-a');
  assert.equal(omitted.stageMatched, true);

  // Single candidate matching item stage -> stageMatched: true
  const matched = resolveLeaseTarget(
    { unit: 'Worker-A' },
    subs,
    { stage: 'stage:work', labels: ['stage:work'] },
    matchByAllLabels
  );
  assert.ok(matched);
  assert.equal(matched.subscription.id, workerSub.id);
  assert.equal(matched.memberId, 'worker-a');
  assert.equal(matched.stageMatched, true);

  // Single candidate NOT matching item stage -> still returns candidates[0] with stageMatched: false
  const staleSingle = resolveLeaseTarget(
    { unit: 'Worker-A' },
    subs,
    { stage: 'stage:judge', labels: ['stage:judge'] },
    matchByAllLabels
  );
  assert.ok(staleSingle, 'Single stale cross-stage candidate must still resolve to original holder');
  assert.equal(staleSingle.subscription.id, workerSub.id);
  assert.equal(staleSingle.memberId, 'worker-a');
  assert.equal(staleSingle.unit, 'Worker-A');
  assert.equal(staleSingle.stageMatched, false);

  // Multiple candidates all failing matchItemFn -> returns candidates[0] with stageMatched: false
  const dupSubs = [
    { id: 'sub:acme:r1', repo, unit: 'Reviewer', role: 'judge', enabled: true, routeMode: 'ephemeral', rules: { allLabels: ['stage:plan'] }, poolMembers: [] },
    { id: 'sub:acme:r2', repo, unit: 'Reviewer', role: 'judge', enabled: true, routeMode: 'ephemeral', rules: { allLabels: ['stage:judge'] }, poolMembers: [] },
  ];
  const staleMulti = resolveLeaseTarget(
    { unit: 'Reviewer' },
    dupSubs,
    { stage: 'stage:work', labels: ['stage:work'] },
    matchByAllLabels
  );
  assert.equal(staleMulti.subscription.id, 'sub:acme:r1');
  assert.equal(staleMulti.stageMatched, false);
});

test('projectActiveLeasesForSubscriptions marks isStaleCrossStageLease only when stageMatched is false (#455)', async () => {
  const { projectActiveLeasesForSubscriptions } = await loadLeaseModule();
  const repo = 'acme/stale-proj-repo';
  const scopeKey = `github.com|default|${repo}`;
  const nowMs = Date.parse('2027-01-01T08:00:00.000Z');
  const subs = buildPresetSubscriptions(repo, 'factory-v3', { scopeKey });
  const workerSub = subs.find((s) => s.role === 'worker');
  const matchByAllLabels = (it, sub) =>
    (sub.rules?.allLabels || []).every((lbl) => (it.labels || []).includes(lbl));

  const openTasks = [
    makeTask(repo, scopeKey, 449, {
      stage: 'stage:judge',
      labels: ['stage:judge', 'P1', 'track:full'],
      active_leases: {
        default: makeActiveLease(nowMs, { issue: 449, unit: 'Worker-A' }),
      },
    }),
    makeTask(repo, scopeKey, 380, {
      stage: 'stage:work',
      labels: ['stage:work', 'P1', 'track:full'],
      active_leases: {
        default: makeActiveLease(nowMs, { issue: 380, unit: 'Worker-B' }),
      },
    }),
  ];

  const projected = projectActiveLeasesForSubscriptions({
    openTasks,
    allRepoSubs: subs,
    taskByNumber: new Map(openTasks.map((t) => [t.number, t])),
    matchItemFn: matchByAllLabels,
    nowMs,
  });

  const workerEntries = projected.get(workerSub.id) || [];
  const stale449 = workerEntries.find((e) => e.number === 449);
  const normal380 = workerEntries.find((e) => e.number === 380);
  assert.ok(stale449, 'Cross-stage unreleased lease #449 must remain visible on Worker-A');
  assert.equal(stale449.source, 'github_lease');
  assert.equal(stale449.isStaleCrossStageLease, true);
  assert.ok(normal380, 'Same-stage lease #380 must project onto Worker-B');
  assert.equal(normal380.source, 'github_lease');
  assert.equal(Boolean(normal380.isStaleCrossStageLease), false, 'Same-stage lease must not set isStaleCrossStageLease');
  for (const forbidden of ['machine', 'nonce', 'commentId', 'githubUser']) {
    assert.equal(Object.prototype.hasOwnProperty.call(stale449, forbidden), false, `must not leak ${forbidden}`);
  }
});

test('shouldSkipPendingDueToActiveLease filters only strict earlier stage with positive sync lag (#455)', async () => {
  const { shouldSkipPendingDueToActiveLease } = await loadLeaseModule();
  assert.equal(typeof shouldSkipPendingDueToActiveLease, 'function', 'must export shouldSkipPendingDueToActiveLease');

  const repo = 'acme/sync-lag-repo';
  const scopeKey = `github.com|default|${repo}`;
  const nowMs = Date.parse('2027-01-01T08:00:00.000Z');
  const subs = buildPresetSubscriptions(repo, 'factory-v3', { scopeKey });
  const sensorSub = subs.find((s) => s.role === 'sensor');
  const workerSub = subs.find((s) => s.role === 'worker');
  const judgeSub = subs.find((s) => s.role === 'judge');
  const challengerSub = {
    id: 'sub:acme__sync-lag-repo:challenger',
    scopeKey,
    repo,
    name: 'Challenger',
    unit: 'Challenger',
    role: 'judge',
    enabled: true,
    routeMode: 'ephemeral',
    rules: { itemKinds: ['issue'], allLabels: ['stage:judge'] },
    poolMembers: [],
  };
  const allSubs = [...subs, challengerSub];
  const matchByAllLabels = (it, sub) =>
    (sub.rules?.allLabels || []).every((lbl) => (it.labels || []).includes(lbl));

  // Positive sync lag: item still stage:sensor, Worker-A acquiredAt > item.updated_at_ms
  const laggedSensorItem = makeTask(repo, scopeKey, 457, {
    stage: 'stage:sensor',
    labels: ['stage:sensor', 'P1'],
    updated_at_ms: nowMs - 120_000,
    active_leases: {
      default: makeActiveLease(nowMs, {
        issue: 457,
        unit: 'Worker-A',
        acquiredAt: new Date(nowMs - 60_000).toISOString(),
      }),
    },
  });
  assert.equal(
    shouldSkipPendingDueToActiveLease(laggedSensorItem, sensorSub, allSubs, matchByAllLabels, nowMs),
    true
  );

  // Boundary equality: acquiredAt === item.updated_at_ms still counts as sync lag
  const equalTsItem = makeTask(repo, scopeKey, 4570, {
    stage: 'stage:sensor',
    labels: ['stage:sensor', 'P1'],
    updated_at_ms: nowMs - 60_000,
    active_leases: {
      default: makeActiveLease(nowMs, {
        issue: 4570,
        unit: 'Worker-A',
        acquiredAt: new Date(nowMs - 60_000).toISOString(),
      }),
    },
  });
  assert.equal(
    shouldSkipPendingDueToActiveLease(equalTsItem, sensorSub, allSubs, matchByAllLabels, nowMs),
    true
  );

  // Rework bounce-back: updated_at_ms > lease.acquiredAt -> MUST NOT hide rework task
  const reworkWorkItem = makeTask(repo, scopeKey, 458, {
    stage: 'stage:work',
    labels: ['stage:work', 'P1'],
    updated_at_ms: nowMs - 30_000,
    active_leases: {
      default: makeActiveLease(nowMs, {
        issue: 458,
        unit: 'Judge',
        acquiredAt: new Date(nowMs - 120_000).toISOString(),
      }),
    },
  });
  assert.equal(
    shouldSkipPendingDueToActiveLease(reworkWorkItem, workerSub, allSubs, matchByAllLabels, nowMs),
    false,
    'Judge bounce-back to stage:work (updated_at_ms > acquiredAt) must never be hidden'
  );
  const reworkSensorItem = makeTask(repo, scopeKey, 459, {
    stage: 'stage:sensor',
    labels: ['stage:sensor', 'P1'],
    updated_at_ms: nowMs - 30_000,
    active_leases: {
      default: makeActiveLease(nowMs, {
        issue: 459,
        unit: 'Worker-A',
        acquiredAt: new Date(nowMs - 120_000).toISOString(),
      }),
    },
  });
  assert.equal(
    shouldSkipPendingDueToActiveLease(reworkSensorItem, sensorSub, allSubs, matchByAllLabels, nowMs),
    false,
    'Bounce-back to stage:sensor (updated_at_ms > acquiredAt) must never be hidden'
  );

  // Missing or invalid acquiredAt must NOT fall back to createdAt for sync-lag proof
  const missingAcquiredItem = makeTask(repo, scopeKey, 4591, {
    stage: 'stage:sensor',
    labels: ['stage:sensor', 'P1'],
    updated_at_ms: nowMs - 120_000,
    active_leases: {
      default: makeActiveLease(nowMs, {
        issue: 4591,
        unit: 'Worker-A',
        acquiredAt: '',
        createdAt: '',
      }),
    },
  });
  assert.equal(
    shouldSkipPendingDueToActiveLease(missingAcquiredItem, sensorSub, allSubs, matchByAllLabels, nowMs),
    false
  );
  for (const badAcquired of ['', undefined, null, 'not-a-date', 0]) {
    const renewalFallbackItem = makeTask(repo, scopeKey, 4592, {
      stage: 'stage:work',
      labels: ['stage:work', 'P1'],
      updated_at_ms: nowMs - 20_000,
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 4592,
          unit: 'Judge',
          acquiredAt: badAcquired,
          createdAt: new Date(nowMs - 10_000).toISOString(),
        }),
      },
    });
    assert.equal(
      shouldSkipPendingDueToActiveLease(renewalFallbackItem, workerSub, allSubs, matchByAllLabels, nowMs),
      false,
      `Missing/invalid acquiredAt (${String(badAcquired)}) must never use newer createdAt as sync-lag evidence`
    );
  }

  // Holder without proven strictly-later stage (anyLabels overlap, non-stage anyLabels, or role-only) must NOT skip
  const judgeAnyWorkOrJudge = {
    ...judgeSub,
    rules: { itemKinds: ['issue'], allLabels: [], anyLabels: ['stage:work', 'stage:judge'] },
  };
  const judgeAnyJudgeOrP1 = {
    ...judgeSub,
    rules: { itemKinds: ['issue'], allLabels: [], anyLabels: ['stage:judge', 'P1'] },
  };
  const judgeRoleOnly = {
    ...judgeSub,
    rules: { itemKinds: ['issue'], allLabels: [], anyLabels: [], matchAllOpen: true },
  };
  const workP1Item = makeTask(repo, scopeKey, 4593, {
    stage: 'stage:work',
    labels: ['stage:work', 'P1'],
    updated_at_ms: nowMs - 20_000,
    active_leases: {
      default: makeActiveLease(nowMs, {
        issue: 4593,
        unit: 'Judge',
        acquiredAt: new Date(nowMs - 10_000).toISOString(),
      }),
    },
  });
  for (const variantSub of [judgeAnyWorkOrJudge, judgeAnyJudgeOrP1, judgeRoleOnly]) {
    const subsVariant = allSubs.map((s) => (s.id === judgeSub.id ? variantSub : s));
    assert.equal(
      shouldSkipPendingDueToActiveLease(workP1Item, workerSub, subsVariant, matchByAllLabels, nowMs),
      false,
      `Unproven later-stage rule (${JSON.stringify(variantSub.rules)}) must not hide Worker pending`
    );
  }
  // When all branches of anyLabels are strictly later than Sensor (stage:work | stage:judge > stage:sensor), Sensor IS skipped
  assert.equal(
    shouldSkipPendingDueToActiveLease(
      {
        ...laggedSensorItem,
        active_leases: {
          default: makeActiveLease(nowMs, {
            issue: 457,
            unit: 'Judge',
            acquiredAt: new Date(nowMs - 60_000).toISOString(),
          }),
        },
      },
      sensorSub,
      allSubs.map((s) => (s.id === judgeSub.id ? judgeAnyWorkOrJudge : s)),
      matchByAllLabels,
      nowMs
    ),
    true
  );

  // Same-stage peers: Judge vs Challenger and mode:best-of-2 Workers must NOT be suppressed
  const judgePeerItem = makeTask(repo, scopeKey, 460, {
    stage: 'stage:judge',
    labels: ['stage:judge', 'P1'],
    updated_at_ms: nowMs - 120_000,
    active_leases: {
      default: makeActiveLease(nowMs, {
        issue: 460,
        unit: 'Judge',
        acquiredAt: new Date(nowMs - 60_000).toISOString(),
      }),
    },
  });
  assert.equal(
    shouldSkipPendingDueToActiveLease(judgePeerItem, challengerSub, allSubs, matchByAllLabels, nowMs),
    false,
    'Same-stage Judge/Challenger peers must not hide pending tasks'
  );
  const bestOf2Item = makeTask(repo, scopeKey, 461, {
    stage: 'stage:work',
    labels: ['stage:work', 'mode:best-of-2', 'P1'],
    updated_at_ms: nowMs - 120_000,
    active_leases: {
      'candidate-a': makeActiveLease(nowMs, {
        issue: 461,
        slot: 'candidate-a',
        unit: 'Worker-A',
        acquiredAt: new Date(nowMs - 60_000).toISOString(),
      }),
    },
  });
  assert.equal(
    shouldSkipPendingDueToActiveLease(bestOf2Item, workerSub, allSubs, matchByAllLabels, nowMs),
    false,
    'Same-stage best-of-2 worker slot must not suppress peer worker'
  );

  // Later stage (Judge) must never be skipped by earlier stage's (Worker-A) stale lease
  const staleWorkerOnJudgeItem = makeTask(repo, scopeKey, 449, {
    stage: 'stage:judge',
    labels: ['stage:judge', 'P1'],
    updated_at_ms: nowMs - 120_000,
    active_leases: {
      default: makeActiveLease(nowMs, {
        issue: 449,
        unit: 'Worker-A',
        acquiredAt: new Date(nowMs - 60_000).toISOString(),
      }),
    },
  });
  assert.equal(
    shouldSkipPendingDueToActiveLease(staleWorkerOnJudgeItem, judgeSub, allSubs, matchByAllLabels, nowMs),
    false
  );

  // Expired, exact-now, released, and malformed active_leases must return false safely
  const expiredItem = makeTask(repo, scopeKey, 462, {
    stage: 'stage:sensor',
    labels: ['stage:sensor', 'P1'],
    updated_at_ms: nowMs - 120_000,
    active_leases: {
      a: makeActiveLease(nowMs, { issue: 462, unit: 'Worker-A', expiresAt: new Date(nowMs).toISOString() }),
      b: makeActiveLease(nowMs, { issue: 462, unit: 'Worker-A', status: 'released' }),
    },
  });
  assert.equal(
    shouldSkipPendingDueToActiveLease(expiredItem, sensorSub, allSubs, matchByAllLabels, nowMs),
    false
  );
  assert.equal(
    shouldSkipPendingDueToActiveLease({ ...laggedSensorItem, active_leases: null }, sensorSub, allSubs, matchByAllLabels, nowMs),
    false
  );
  assert.equal(
    shouldSkipPendingDueToActiveLease({ ...laggedSensorItem, active_leases: ['bad'] }, sensorSub, allSubs, matchByAllLabels, nowMs),
    false
  );
});

test('resolveLeaseTarget and shouldSkipPendingDueToActiveLease stay order-independent for shared unit names (#455)', async () => {
  const { resolveLeaseTarget, shouldSkipPendingDueToActiveLease } = await loadLeaseModule();
  const repo = 'acme/shared-unit-unit';
  const scopeKey = `github.com|default|${repo}`;
  const nowMs = Date.parse('2027-01-01T08:00:00.000Z');
  const updatedIso = '2027-01-01T07:59:40.000Z';
  const acquiredIso = '2027-01-01T07:59:50.000Z';

  const preset = buildPresetSubscriptions(repo, 'factory-v3', { scopeKey });
  const workerSub = preset.find((s) => s.role === 'worker');
  const plannerBase = preset.find((s) => s.role === 'planner');
  const judgeBase = preset.find((s) => s.role === 'judge');
  const plannerReviewer = {
    ...plannerBase,
    unit: 'Reviewer',
    name: 'Reviewer',
    routeMode: 'ephemeral',
    rules: { itemKinds: ['issue'], allLabels: ['stage:plan'] },
  };
  const judgeReviewer = {
    ...judgeBase,
    unit: 'Reviewer',
    name: 'Reviewer',
    routeMode: 'ephemeral',
    rules: { itemKinds: ['issue'], allLabels: ['stage:judge'] },
  };
  const mergeReviewer = {
    id: `sub:${repo.replace('/', '__')}:merge-reviewer`,
    scopeKey,
    repo,
    unit: 'Reviewer',
    name: 'Reviewer',
    role: 'custom',
    enabled: true,
    routeMode: 'ephemeral',
    rules: { itemKinds: ['issue'], allLabels: ['stage:merge-queue'] },
    poolMembers: [],
  };
  const matchByAllLabels = (it, sub) =>
    (sub.rules?.allLabels || []).every((lbl) => (it.labels || []).includes(lbl));

  const workItemBase = makeTask(repo, scopeKey, 465, {
    stage: 'stage:work',
    labels: ['stage:work', 'P1', 'track:full'],
    updated_at_ms: Date.parse(updatedIso),
    updated_at_iso: updatedIso,
  });

  for (const [orderName, orderedSubs] of [
    ['Judge-first', [workerSub, judgeReviewer, plannerReviewer]],
    ['Planner-first', [workerSub, plannerReviewer, judgeReviewer]],
  ]) {
    const plannerLeaseItem = {
      ...workItemBase,
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 465,
          unit: 'Reviewer',
          subscriptionId: plannerReviewer.id,
          acquiredAt: acquiredIso,
        }),
      },
    };
    const judgeLeaseItem = {
      ...workItemBase,
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 465,
          unit: 'Reviewer',
          subscriptionId: judgeReviewer.id,
          acquiredAt: acquiredIso,
        }),
      },
    };
    const noIdLeaseItem = {
      ...workItemBase,
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 465,
          unit: 'Reviewer',
          acquiredAt: acquiredIso,
        }),
      },
    };
    const missingSubLeaseItem = {
      ...workItemBase,
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 465,
          unit: 'Reviewer',
          subscriptionId: 'sub:acme__shared-unit-unit:disabled-or-missing',
          acquiredAt: acquiredIso,
        }),
      },
    };

    const resolvedPlanner = resolveLeaseTarget(plannerLeaseItem.active_leases.default, orderedSubs, plannerLeaseItem, matchByAllLabels);
    assert.equal(resolvedPlanner?.subscription?.id, plannerReviewer.id, `${orderName}: explicit Planner ID resolves to Planner`);
    assert.equal(resolvedPlanner?.stageMatched, false);

    const resolvedJudge = resolveLeaseTarget(judgeLeaseItem.active_leases.default, orderedSubs, judgeLeaseItem, matchByAllLabels);
    assert.equal(resolvedJudge?.subscription?.id, judgeReviewer.id, `${orderName}: explicit Judge ID resolves to Judge`);
    assert.equal(resolvedJudge?.stageMatched, false);

    const expectedFallbackId = orderedSubs[1].id;
    const resolvedNoId = resolveLeaseTarget(noIdLeaseItem.active_leases.default, orderedSubs, noIdLeaseItem, matchByAllLabels);
    assert.equal(resolvedNoId?.subscription?.id, expectedFallbackId, `${orderName}: no-ID fallback preserves candidates[0]`);
    assert.equal(resolvedNoId?.stageMatched, false);

    assert.equal(
      resolveLeaseTarget(missingSubLeaseItem.active_leases.default, orderedSubs, missingSubLeaseItem, matchByAllLabels),
      null,
      `${orderName}: explicit unknown/disabled subscriptionId must not fall back to another role`
    );

    assert.equal(
      shouldSkipPendingDueToActiveLease(plannerLeaseItem, workerSub, orderedSubs, matchByAllLabels, nowMs),
      false,
      `${orderName}: explicit Planner lease must never hide Worker pending`
    );
    assert.equal(
      shouldSkipPendingDueToActiveLease(judgeLeaseItem, workerSub, orderedSubs, matchByAllLabels, nowMs),
      true,
      `${orderName}: explicit Judge lease with positive lag hides Worker pending`
    );
    assert.equal(
      shouldSkipPendingDueToActiveLease(noIdLeaseItem, workerSub, orderedSubs, matchByAllLabels, nowMs),
      false,
      `${orderName}: ambiguous no-ID Reviewer lease spanning plan/judge must not hide Worker pending`
    );
    assert.equal(
      shouldSkipPendingDueToActiveLease(missingSubLeaseItem, workerSub, orderedSubs, matchByAllLabels, nowMs),
      false,
      `${orderName}: unverified subscriptionId must not hide Worker pending`
    );
  }

  // Ambiguous no-ID candidates ALL strictly later than Worker (stage:judge & stage:merge-queue) still skip
  for (const subsAllLater of [
    [workerSub, judgeReviewer, mergeReviewer],
    [workerSub, mergeReviewer, judgeReviewer],
  ]) {
    assert.equal(
      shouldSkipPendingDueToActiveLease(
        {
          ...workItemBase,
          active_leases: {
            default: makeActiveLease(nowMs, {
              issue: 465,
              unit: 'Reviewer',
              acquiredAt: acquiredIso,
            }),
          },
        },
        workerSub,
        subsAllLater,
        matchByAllLabels,
        nowMs
      ),
      true,
      'No-ID lease may skip only when ALL matching holders prove a strictly later stage'
    );
  }
});

test('agent-state.mjs and status.ts mirror stale cross-stage lease flags, sync lag skip, and rework protection (#455)', async (t) => {
  const { buildAgentStatesForRepo } = await import('../src/shared/agent-state.mjs');
  const { ui } = await loadSharedUiBundle(t);
  const repo = 'acme/mirror-lease-repo';
  const scopeKey = `github.com|default|${repo}`;
  const nowMs = Date.parse('2027-01-01T08:00:00.000Z');
  const baseSubs = buildPresetSubscriptions(repo, 'factory-v3', { scopeKey });
  const challengerSub = {
    id: 'sub:acme__mirror-lease-repo:challenger',
    scopeKey,
    repo,
    name: 'Challenger',
    unit: 'Challenger',
    role: 'judge',
    enabled: true,
    routeMode: 'ephemeral',
    rules: { itemKinds: ['issue'], allLabels: ['stage:judge'] },
    poolMembers: [],
  };
  const subscriptions = [...baseSubs, challengerSub];

  const tasks = [
    // #449: stage:judge with stale Worker-A lease -> Worker-A shows isStaleCrossStageLease, Judge keeps pending
    makeTask(repo, scopeKey, 449, {
      stage: 'stage:judge',
      labels: ['stage:judge', 'P1', 'track:full'],
      updated_at_ms: nowMs - 120_000,
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 449,
          unit: 'Worker-A',
          acquiredAt: new Date(nowMs - 60_000).toISOString(),
        }),
      },
    }),
    // #380: normal same-stage Worker-B lease -> no stale flag
    makeTask(repo, scopeKey, 380, {
      stage: 'stage:work',
      labels: ['stage:work', 'P1', 'track:full'],
      updated_at_ms: nowMs - 120_000,
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 380,
          unit: 'Worker-B',
          acquiredAt: new Date(nowMs - 60_000).toISOString(),
        }),
      },
    }),
    // #457: positive sync lag -> excluded from Sensor.pendingTasks on both backends
    makeTask(repo, scopeKey, 457, {
      stage: 'stage:sensor',
      labels: ['stage:sensor', 'P1', 'track:full'],
      updated_at_ms: nowMs - 120_000,
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 457,
          unit: 'Worker-A',
          acquiredAt: new Date(nowMs - 60_000).toISOString(),
        }),
      },
    }),
    // #458: Judge bounced back to stage:work (updated_at_ms > acquiredAt) -> MUST stay in Worker.pendingTasks
    makeTask(repo, scopeKey, 458, {
      stage: 'stage:work',
      labels: ['stage:work', 'P1', 'track:full'],
      updated_at_ms: nowMs - 30_000,
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 458,
          unit: 'Judge',
          acquiredAt: new Date(nowMs - 120_000).toISOString(),
        }),
      },
    }),
    // #459: bounced back to stage:sensor (updated_at_ms > acquiredAt) -> MUST stay in Sensor.pendingTasks
    makeTask(repo, scopeKey, 459, {
      stage: 'stage:sensor',
      labels: ['stage:sensor', 'P1', 'track:full'],
      updated_at_ms: nowMs - 30_000,
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 459,
          unit: 'Worker-A',
          acquiredAt: new Date(nowMs - 120_000).toISOString(),
        }),
      },
    }),
    // #460: Judge holds active lease on stage:judge -> same-stage Challenger MUST keep #460 pending
    makeTask(repo, scopeKey, 460, {
      stage: 'stage:judge',
      labels: ['stage:judge', 'P1', 'track:full'],
      updated_at_ms: nowMs - 120_000,
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 460,
          unit: 'Judge',
          acquiredAt: new Date(nowMs - 60_000).toISOString(),
        }),
      },
    }),
  ];

  const nodeAgents = buildAgentStatesForRepo({
    repo,
    scopeKey,
    subscriptions,
    tasks,
    occupancies: [],
    nowMs,
  }).agents;
  const uiAgents = ui.resolveRepoAgentStates({
    repo,
    scopeKey,
    subscriptions,
    tasks,
    occupancies: [],
    nowMs,
  });

  for (const [label, agents] of [['agent-state.mjs', nodeAgents], ['status.ts', uiAgents]]) {
    const sensor = agents.find((a) => a.role === 'sensor');
    const worker = agents.find((a) => a.role === 'worker');
    const judge = agents.find((a) => a.unit === 'Judge');
    const challenger = agents.find((a) => a.unit === 'Challenger');

    const workerA = worker.memberStates.find((m) => m.unit === 'Worker-A');
    const workerB = worker.memberStates.find((m) => m.unit === 'Worker-B');
    const lease449 = workerA.activeTasks.find((at) => at.number === 449);
    const lease380 = workerB.activeTasks.find((at) => at.number === 380);

    assert.ok(lease449, `${label}: Worker-A must keep stale lease #449 visible`);
    assert.equal(lease449.source, 'github_lease', `${label}: #449 must keep github_lease source`);
    assert.equal(lease449.isStaleCrossStageLease, true, `${label}: #449 must be flagged isStaleCrossStageLease`);
    assert.ok(lease380, `${label}: Worker-B must show same-stage lease #380`);
    assert.equal(Boolean(lease380.isStaleCrossStageLease), false, `${label}: #380 must not be flagged stale`);

    assert.equal(judge.pendingTasks.some((pt) => pt.number === 449), true, `${label}: Judge pendingTasks must keep #449`);
    assert.equal(sensor.pendingTasks.some((pt) => pt.number === 457), false, `${label}: Sensor pendingTasks must skip sync-lagged #457`);
    assert.equal(sensor.pendingTasks.some((pt) => pt.number === 459), true, `${label}: Sensor pendingTasks must keep rework #459`);
    assert.equal(worker.pendingTasks.some((pt) => pt.number === 458), true, `${label}: Worker pendingTasks must keep rework #458`);
    assert.equal(challenger.pendingTasks.some((pt) => pt.number === 460), true, `${label}: Challenger pendingTasks must keep peer #460`);
  }
});

test('dual-end regression: renewal missing acquiredAt never suppresses rework and ambiguous holder rules never suppress Worker (#455)', async (t) => {
  const { buildAgentStatesForRepo } = await import('../src/shared/agent-state.mjs');
  const { ui } = await loadSharedUiBundle(t);
  const repo = 'acme/rework-lease-regression';
  const scopeKey = `github.com|default|${repo}`;
  const nowMs = Date.parse('2027-01-01T08:00:00.000Z');
  const claimIso = '2027-01-01T07:59:30.000Z';
  const reworkIso = '2027-01-01T07:59:40.000Z';
  const renewIso = '2027-01-01T07:59:50.000Z';
  const expiresIso = '2027-01-01T08:45:00.000Z';

  // Case 1: Replay getActiveLeasesBySlot with initial claim (07:59:30), rework bounce-back (07:59:40),
  // and same-nonce renewal missing acquiredAt (07:59:50) -> createdAt must NOT hide Worker rework task
  const replayMissingAcquired = getActiveLeasesBySlot(
    [
      {
        id: 1,
        created_at_iso: claimIso,
        author_login: 'octocat',
        body: `<!-- factory:lease ${JSON.stringify({
          issue: 461,
          slot: 'default',
          unit: 'Judge',
          nonce: 'nonce-renew-461',
          acquiredAt: claimIso,
          expiresAt: expiresIso,
          status: 'active',
        })} -->`,
      },
      {
        id: 2,
        created_at_iso: renewIso,
        author_login: 'octocat',
        body: `<!-- factory:lease ${JSON.stringify({
          issue: 461,
          slot: 'default',
          unit: 'Judge',
          nonce: 'nonce-renew-461',
          expiresAt: '2027-01-01T08:50:00.000Z',
          status: 'active',
        })} -->`,
      },
    ],
    nowMs
  );
  assert.equal(replayMissingAcquired.default.acquiredAt, undefined);
  assert.equal(replayMissingAcquired.default.createdAt, renewIso);

  const replayPreservedAcquired = getActiveLeasesBySlot(
    [
      {
        id: 1,
        created_at_iso: claimIso,
        author_login: 'octocat',
        body: `<!-- factory:lease ${JSON.stringify({
          issue: 462,
          slot: 'default',
          unit: 'Judge',
          nonce: 'nonce-renew-462',
          acquiredAt: claimIso,
          expiresAt: expiresIso,
          status: 'active',
        })} -->`,
      },
      {
        id: 2,
        created_at_iso: renewIso,
        author_login: 'octocat',
        body: `<!-- factory:lease ${JSON.stringify({
          issue: 462,
          slot: 'default',
          unit: 'Judge',
          nonce: 'nonce-renew-462',
          acquiredAt: claimIso,
          expiresAt: '2027-01-01T08:50:00.000Z',
          status: 'active',
        })} -->`,
      },
    ],
    nowMs
  );

  const baseSubs = buildPresetSubscriptions(repo, 'factory-v3', { scopeKey });
  const reworkTasks = [
    makeTask(repo, scopeKey, 461, {
      stage: 'stage:work',
      labels: ['stage:work', 'P1', 'track:full'],
      updated_at_ms: Date.parse(reworkIso),
      updated_at_iso: reworkIso,
      active_leases: replayMissingAcquired,
    }),
    makeTask(repo, scopeKey, 462, {
      stage: 'stage:work',
      labels: ['stage:work', 'P1', 'track:full'],
      updated_at_ms: Date.parse(reworkIso),
      updated_at_iso: reworkIso,
      active_leases: replayPreservedAcquired,
    }),
  ];

  for (const [label, agents] of [
    [
      'agent-state.mjs',
      buildAgentStatesForRepo({
        repo,
        scopeKey,
        subscriptions: baseSubs,
        tasks: reworkTasks,
        occupancies: [],
        nowMs,
      }).agents,
    ],
    [
      'status.ts',
      ui.resolveRepoAgentStates({
        repo,
        scopeKey,
        subscriptions: baseSubs,
        tasks: reworkTasks,
        occupancies: [],
        nowMs,
      }),
    ],
  ]) {
    const worker = agents.find((a) => a.role === 'worker');
    const judge = agents.find((a) => a.unit === 'Judge');
    assert.equal(worker.pendingTasks.some((pt) => pt.number === 461), true, `${label}: renewal missing acquiredAt must keep #461`);
    assert.equal(worker.pendingTasks.some((pt) => pt.number === 462), true, `${label}: renewal preserving initial acquiredAt must keep #462`);
    const display461 = judge.activeTasks.find((at) => at.number === 461);
    assert.ok(display461, `${label}: display lease #461 remains projected`);
    assert.equal(display461.acquiredAt, Date.parse(renewIso), `${label}: display field retains createdAt compatibility`);
  }

  // Cases 2 & 3: Judge rules with anyLabels ['stage:work','stage:judge'] or ['stage:judge','P1'] vs contrast allLabels ['stage:work']
  for (const [ruleName, judgeRules, expectStaleFlag] of [
    ['anyLabels work|judge', { itemKinds: ['issue'], allLabels: [], anyLabels: ['stage:work', 'stage:judge'] }, false],
    ['anyLabels judge|P1', { itemKinds: ['issue'], allLabels: [], anyLabels: ['stage:judge', 'P1'] }, false],
    ['allLabels work contrast', { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [] }, false],
  ]) {
    const customSubs = baseSubs.map((s) =>
      s.role === 'judge' ? { ...s, rules: judgeRules } : s
    );
    const workItem = makeTask(repo, scopeKey, 463, {
      stage: 'stage:work',
      labels: ['stage:work', 'P1', 'track:full'],
      updated_at_ms: Date.parse(reworkIso),
      updated_at_iso: reworkIso,
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 463,
          unit: 'Judge',
          acquiredAt: renewIso,
          createdAt: renewIso,
          expiresAt: expiresIso,
        }),
      },
    });
    const sensorLagItem = makeTask(repo, scopeKey, 464, {
      stage: 'stage:sensor',
      labels: ['stage:sensor', 'P1', 'track:full'],
      updated_at_ms: Date.parse(reworkIso),
      updated_at_iso: reworkIso,
      active_leases: {
        default: makeActiveLease(nowMs, {
          issue: 464,
          unit: 'Worker-A',
          acquiredAt: renewIso,
          createdAt: renewIso,
          expiresAt: expiresIso,
        }),
      },
    });

    for (const [label, agents] of [
      [
        'agent-state.mjs',
        buildAgentStatesForRepo({
          repo,
          scopeKey,
          subscriptions: customSubs,
          tasks: [workItem, sensorLagItem],
          occupancies: [],
          nowMs,
        }).agents,
      ],
      [
        'status.ts',
        ui.resolveRepoAgentStates({
          repo,
          scopeKey,
          subscriptions: customSubs,
          tasks: [workItem, sensorLagItem],
          occupancies: [],
          nowMs,
        }),
      ],
    ]) {
      const worker = agents.find((a) => a.role === 'worker');
      const sensor = agents.find((a) => a.role === 'sensor');
      const judge = agents.find((a) => a.unit === 'Judge');
      assert.equal(
        worker.pendingTasks.some((pt) => pt.number === 463),
        true,
        `${label} (${ruleName}): Worker pendingTasks must keep #463`
      );
      assert.equal(
        Boolean(judge.activeTasks.find((at) => at.number === 463)?.isStaleCrossStageLease),
        expectStaleFlag,
        `${label} (${ruleName}): Judge #463 stale flag mismatch`
      );
      assert.equal(
        sensor.pendingTasks.some((pt) => pt.number === 464),
        false,
        `${label} (${ruleName}): positive Sensor sync lag #464 must still be skipped`
      );
    }
  }
});

test('three-path regression: subscription order never alters Worker pending count for shared Reviewer unit across Planner, Judge, and no-ID leases (#455)', async (t) => {
  const { buildAgentStatesForRepo } = await import('../src/shared/agent-state.mjs');
  const { ui } = await loadSharedUiBundle(t);
  const repo = 'acme/reviewer-order-regression';
  const scopeKey = `github.com|default|${repo}`;
  const nowMs = Date.parse('2027-01-01T08:00:00.000Z');
  const updatedIso = '2027-01-01T07:59:40.000Z';
  const acquiredIso = '2027-01-01T07:59:50.000Z';
  const expiresIso = '2027-01-01T08:45:00.000Z';

  const preset = buildPresetSubscriptions(repo, 'factory-v3', { scopeKey });
  const workerSub = preset.find((s) => s.role === 'worker');
  const plannerBase = preset.find((s) => s.role === 'planner');
  const judgeBase = preset.find((s) => s.role === 'judge');
  const restSubs = preset.filter((s) => s.role !== 'planner' && s.role !== 'judge');

  const plannerReviewer = {
    ...plannerBase,
    unit: 'Reviewer',
    name: 'Reviewer',
    routeMode: 'ephemeral',
    rules: { itemKinds: ['issue'], allLabels: ['stage:plan'], anyLabels: [], excludeLabels: [] },
  };
  const judgeReviewer = {
    ...judgeBase,
    unit: 'Reviewer',
    name: 'Reviewer',
    routeMode: 'ephemeral',
    rules: { itemKinds: ['issue'], allLabels: ['stage:judge'], anyLabels: [], excludeLabels: [] },
  };

  const permutations = [
    ['Judge-first', [judgeReviewer, plannerReviewer, ...restSubs]],
    ['Planner-first', [plannerReviewer, judgeReviewer, ...restSubs]],
  ];
  const scenarios = [
    { name: 'Planner-held', leaseSubId: plannerReviewer.id, expectedPending: 1, expectedHolderId: plannerReviewer.id },
    { name: 'Judge-held', leaseSubId: judgeReviewer.id, expectedPending: 0, expectedHolderId: judgeReviewer.id },
    { name: 'No-subscriptionId', leaseSubId: '', expectedPending: 1, expectedHolderId: '' },
  ];

  for (const [orderLabel, rawSubs] of permutations) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-reviewer-order-'));
    try {
      const cfgPath = path.join(tmpDir, 'config.json');
      const dbPath = path.join(tmpDir, 'dispatch.db');
      const cfg = normalizeConfig({
        repos: [{ repo, alias: 'reviewer-order', enabled: true }],
        subscriptions: rawSubs,
      });
      saveConfig(cfg, cfgPath);

      const subs = cfg.subscriptions;
      for (const scenario of scenarios) {
        const leasePayload = {
          issue: 465,
          slot: 'default',
          unit: 'Reviewer',
          nonce: `nonce-${scenario.name}`,
          acquiredAt: acquiredIso,
          expiresAt: expiresIso,
          status: 'active',
          ...(scenario.leaseSubId ? { subscriptionId: scenario.leaseSubId } : {}),
        };
        const activeLeases = getActiveLeasesBySlot(
          [
            {
              id: 1,
              created_at_iso: acquiredIso,
              author_login: 'octocat',
              body: `<!-- factory:lease ${JSON.stringify(leasePayload)} -->`,
            },
          ],
          nowMs
        );
        assert.equal(
          activeLeases.default?.subscriptionId || '',
          scenario.leaseSubId,
          `${orderLabel}/${scenario.name}: getActiveLeasesBySlot must preserve subscriptionId`
        );

        const db = new DispatchDb(dbPath);
        try {
          db.upsertRepoItem(
            {
              scopeKey,
              repo,
              number: 465,
              kind: 'issue',
              title: 'Shared Reviewer ordering regression',
              state: 'open',
              html_url: `https://github.com/${repo}/issues/465`,
              labels: ['stage:work', 'P1', 'track:full'],
              stage: 'stage:work',
              priority: 'P1',
              priority_rank: 1,
              track: 'track:full',
              active_leases: activeLeases,
              updated_at_iso: updatedIso,
              updated_at_ms: Date.parse(updatedIso),
            },
            nowMs
          );

          const storedItem = db.getRepoItem(scopeKey, 465);
          assert.equal(
            storedItem.active_leases?.default?.subscriptionId || '',
            scenario.leaseSubId,
            `${orderLabel}/${scenario.name}: DispatchDb readback must preserve subscriptionId`
          );

          const nodeAgents = buildAgentStatesForRepo({
            repo,
            scopeKey,
            subscriptions: subs,
            tasks: [storedItem],
            occupancies: [],
            nowMs,
          }).agents;
          const uiAgents = ui.resolveRepoAgentStates({
            repo,
            scopeKey,
            subscriptions: subs,
            tasks: [storedItem],
            occupancies: [],
            nowMs,
          });
          const proj = buildSanitizedScopeProjection(db, cfgPath, scopeKey, nowMs, {
            rawCfg: cfg,
            livenessProbe: 'none',
          });
          const projAgents = proj.agentStates[scopeKey] || [];

          const expectedDisplaySubId =
            scenario.expectedHolderId || subs.find((s) => s.unit === 'Reviewer').id;

          for (const [pathLabel, agents] of [
            ['buildAgentStatesForRepo', nodeAgents],
            ['resolveRepoAgentStates', uiAgents],
            ['buildSanitizedScopeProjection', projAgents],
          ]) {
            const worker = agents.find((a) => a.role === 'worker');
            assert.equal(
              worker.pendingTasks.length,
              scenario.expectedPending,
              `${orderLabel}/${scenario.name}/${pathLabel}: Worker pendingTasks count mismatch`
            );
            assert.equal(
              worker.pendingTasks.some((pt) => pt.number === 465),
              scenario.expectedPending === 1,
              `${orderLabel}/${scenario.name}/${pathLabel}: Worker #465 presence mismatch`
            );
            const displaySub = agents.find((a) => a.subscriptionId === expectedDisplaySubId);
            const leaseEntry = displaySub?.activeTasks?.find((at) => at.number === 465);
            assert.ok(
              leaseEntry,
              `${orderLabel}/${scenario.name}/${pathLabel}: expected stale cross-stage lease visible on ${expectedDisplaySubId}`
            );
            assert.equal(
              leaseEntry.isStaleCrossStageLease,
              true,
              `${orderLabel}/${scenario.name}/${pathLabel}: expected isStaleCrossStageLease: true`
            );
          }
        } finally {
          db.close();
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});
