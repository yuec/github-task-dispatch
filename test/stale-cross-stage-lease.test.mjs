import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli/run-cli.mjs';
import { registerTaskActions } from '../src/server/actions/task.mjs';
import { setChannelSecret } from '../src/shared/channels/secret-store.mjs';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { executeDispatchTarget } from '../src/shared/dispatcher.mjs';
import { extractItemSignals } from '../src/shared/factory-protocol.mjs';
import { opTriggerTask, performManualTrigger } from '../src/shared/operations/tasks.mjs';
import { evaluateAndDispatchRepo, processDueRetries } from '../src/shared/orchestrator.mjs';
import { selectDispatchTargets } from '../src/shared/pool-scheduler.mjs';
import { matchesLabelCompoundRule } from '../src/shared/rule-engine.mjs';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import {
  createMockHostAdapter,
  installHostEnvIsolationHooks,
} from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const REPO = 'acme/lease-app';
const SCOPE_KEY = `github.com|default|${REPO}`;
const ALERT_KV_KEY = 'stale_cross_stage_lease_alerts';
const EXPECTED_ALERT_NOTE = '下游已忽略放行，但若任务退回原阶段仍须先释锁或等待过期';
const ORCH_BASE_LINES_AFTER_PR_452 = 3480;
const ORCH_MAX_NET_INCREASE = 30;
const ORCH_HARD_CAP = 3534;
const T0 = Date.now();
const MOCK_SLACK_BOT_TOKEN = 'xoxb-mock-stale-lease-token';

const loadStaleLeaseGuard = () => import('../src/shared/stale-lease-guard.mjs');

function makeTempEnv(t, prefix = 'gtd-stale-lease-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const configPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  t.after(() => {
    db.close();
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, configPath, secretsPath, db };
}

function makeWorkerPoolSub({
  id = 'sub:acme__lease-app:worker-pool',
  enabled = true,
  workerAUnit = 'Worker-A',
  workerBUnit = 'Worker-B',
  respectLeases = true,
} = {}) {
  return {
    id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    name: 'Worker Pool',
    unit: 'Worker',
    role: 'worker',
    enabled,
    routeMode: 'pool',
    model: 'pro',
    fallbackModels: ['flash'],
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:work'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['worker'],
      respectLeases,
      bestOf2Enabled: true,
      bestOf2Slots: ['candidate-a', 'candidate-b'],
    },
    poolMembers: [
      {
        memberId: 'worker-a',
        unit: workerAUnit,
        windowMode: 'ephemeral',
        conversationId: '',
        model: 'pro',
        fallbackModels: ['flash'],
        modelFamily: 'gemini',
        capabilities: ['cap:worker-a', 'fullstack'],
        maxConcurrent: 1,
        enabled: true,
      },
      {
        memberId: 'worker-b',
        unit: workerBUnit,
        windowMode: 'ephemeral',
        conversationId: '',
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

function makeJudgeSub({
  id = 'sub:acme__lease-app:judge',
  unit = 'Judge',
  routeMode = 'ephemeral',
  conversationId = '',
  respectLeases = true,
  enabled = true,
  poolMembers = [],
  bestOf2Enabled = false,
} = {}) {
  return {
    id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    name: 'Judge',
    unit,
    role: 'judge',
    enabled,
    routeMode,
    conversationId,
    model: 'pro',
    fallbackModels: ['flash'],
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue', 'pr'],
      allLabels: ['stage:judge'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['judge'],
      respectLeases,
      bestOf2Enabled,
      bestOf2Slots: ['candidate-a', 'candidate-b'],
    },
    poolMembers,
  };
}

function makePlannerSub({
  id = 'sub:acme__lease-app:planner',
  unit = 'Planner',
} = {}) {
  return {
    id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    name: 'Planner',
    unit,
    role: 'planner',
    enabled: true,
    routeMode: 'ephemeral',
    conversationId: '',
    model: 'pro',
    fallbackModels: ['flash'],
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:plan'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['planner'],
      respectLeases: true,
    },
  };
}

function makeControlSub({ channelId = 'C_CTRL_454', accountId = 'acct-ctrl-454' } = {}) {
  return {
    id: 'sub:acme__lease-app:control',
    scopeKey: SCOPE_KEY,
    repo: REPO,
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-control-454',
    model: 'pro',
    fallbackModels: [],
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue', 'pr'],
      allLabels: [],
      anyLabels: ['stage:spec', 'stage:blocked', 'stage:human-gate', 'stage:merge-queue'],
      excludeLabels: [],
      wakeAgentIds: ['control'],
      respectLeases: false,
    },
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId,
      channelId,
      notifyOnEscalation: true,
    },
  };
}

function makeLeaseComment({
  eventUid = 'comment:lease-1',
  number = 454,
  slot = 'default',
  unit = 'Worker-A',
  subscriptionId = '',
  model = 'gemini',
  nonce = 'n-stale-1',
  status = 'active',
  acquiredAtMs = T0 - 60_000,
  expiresAtMs = T0 + 45 * 60_000,
  createdAtMs = T0 - 60_000,
} = {}) {
  const payload = {
    issue: number,
    slot,
    unit,
    ...(subscriptionId ? { subscriptionId } : {}),
    model,
    ...(nonce !== undefined ? { nonce } : {}),
    status,
    ...(acquiredAtMs !== undefined ? { acquiredAt: new Date(acquiredAtMs).toISOString() } : {}),
    ...(expiresAtMs !== undefined ? { expiresAt: new Date(expiresAtMs).toISOString() } : {}),
  };
  return {
    event_uid: eventUid,
    event_type: 'comment',
    author_login: 'octocat',
    body: `<!-- factory:lease ${JSON.stringify(payload)} -->`,
    created_at_iso: new Date(createdAtMs).toISOString(),
    created_at_ms: createdAtMs,
  };
}

function makeItem({
  number = 454,
  labels = ['stage:judge', 'P1'],
  state = 'open',
  updatedAtMs = T0,
} = {}) {
  const stage = labels.find((l) => l.startsWith('stage:')) || '';
  return {
    scope_key: SCOPE_KEY,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number,
    kind: 'issue',
    title: `Task #${number}`,
    body: 'Spec-Rev: r3',
    state,
    labels,
    stage,
    priority: labels.find((l) => /^P[0-3]$/.test(l)) || 'P1',
    priority_rank: 1,
    updated_at_iso: new Date(updatedAtMs).toISOString(),
    updated_at_ms: updatedAtMs,
  };
}

function seedIssue(db, opts = {}) {
  const item = makeItem(opts);
  db.upsertRepoItem(item, item.updated_at_ms);
  return db.getRepoItem(SCOPE_KEY, item.number);
}

test('stale-lease-guard: classifyLeaseForSubscription & shouldIgnoreStaleLease enforce conservative ownership and shared-unit rules', async () => {
  const { classifyLeaseForSubscription, shouldIgnoreStaleLease } = await loadStaleLeaseGuard();
  const workerSub = makeWorkerPoolSub();
  const judgeSub = makeJudgeSub();
  const plannerSub = makePlannerSub();
  const judgeItem = makeItem({ labels: ['stage:judge', 'P1'] });
  const workItem = makeItem({ labels: ['stage:work', 'P1'] });
  const planItem = makeItem({ labels: ['stage:plan', 'P1'] });
  const workerLease = { slot: 'default', unit: 'Worker-A', nonce: 'n-wa', status: 'active' };

  // Empty or omitted repoSubs MUST stay conservative ('owning')
  assert.equal(classifyLeaseForSubscription(workerLease, judgeSub, judgeItem, undefined, matchesLabelCompoundRule), 'owning');
  assert.equal(classifyLeaseForSubscription(workerLease, judgeSub, judgeItem, [], matchesLabelCompoundRule), 'owning');
  assert.equal(shouldIgnoreStaleLease(workerLease, { subscription: judgeSub, item: judgeItem, repoSubs: [], matchRuleFn: matchesLabelCompoundRule }), false);

  // Stale cross-stage pool member lease -> stale_cross_stage
  const repoSubs = [workerSub, judgeSub, plannerSub];
  assert.equal(classifyLeaseForSubscription(workerLease, judgeSub, judgeItem, repoSubs, matchesLabelCompoundRule), 'stale_cross_stage');
  assert.equal(shouldIgnoreStaleLease(workerLease, { subscription: judgeSub, item: judgeItem, repoSubs, matchRuleFn: matchesLabelCompoundRule }), true);

  // Same-stage / owning lease -> owning
  assert.equal(classifyLeaseForSubscription(workerLease, workerSub, workItem, repoSubs, matchesLabelCompoundRule), 'owning');
  assert.equal(shouldIgnoreStaleLease(workerLease, { subscription: workerSub, item: workItem, repoSubs, matchRuleFn: matchesLabelCompoundRule }), false);

  // Disabled owning subscription -> conservative owning
  const disabledWorker = makeWorkerPoolSub({ enabled: false });
  assert.equal(classifyLeaseForSubscription(workerLease, judgeSub, judgeItem, [disabledWorker, judgeSub], matchesLabelCompoundRule), 'owning');

  // Unknown / manual unit -> conservative owning
  const manualLease = { slot: 'default', unit: 'ManualHuman', nonce: 'n-manual', status: 'active' };
  assert.equal(classifyLeaseForSubscription(manualLease, judgeSub, judgeItem, repoSubs, matchesLabelCompoundRule), 'owning');

  // Boundary: two different roles share the same unit name ('SharedAgent')
  const sharedWorker = makeWorkerPoolSub({ workerAUnit: 'SharedAgent' });
  const sharedJudge = makeJudgeSub({ unit: 'SharedAgent' });
  const sharedLease = { slot: 'default', unit: 'SharedAgent', nonce: 'n-shared', status: 'active' };
  const sharedSubs = [sharedWorker, sharedJudge, plannerSub];
  // Legacy lease without subscriptionId on stage:judge -> conservative owning (do NOT misclassify via bare unit string)
  assert.equal(classifyLeaseForSubscription(sharedLease, sharedJudge, judgeItem, sharedSubs, matchesLabelCompoundRule), 'owning');
  // Legacy lease without subscriptionId on stage:plan -> stale_cross_stage for Planner
  assert.equal(classifyLeaseForSubscription(sharedLease, plannerSub, planItem, sharedSubs, matchesLabelCompoundRule), 'stale_cross_stage');

  // Explicit subscriptionId takes precedence over shared unit name
  const explicitWorkerLease = {
    slot: 'default',
    unit: 'SharedAgent',
    subscriptionId: sharedWorker.id,
    nonce: 'n-shared-sub',
    status: 'active',
  };
  assert.equal(
    classifyLeaseForSubscription(explicitWorkerLease, sharedJudge, judgeItem, sharedSubs, matchesLabelCompoundRule),
    'stale_cross_stage'
  );
  // Unknown subscriptionId -> conservative owning even if unit matches enabled member
  const unknownSubLease = {
    slot: 'default',
    unit: 'SharedAgent',
    subscriptionId: 'sub:acme__lease-app:unknown',
    nonce: 'n-unk-sub',
    status: 'active',
  };
  assert.equal(
    classifyLeaseForSubscription(unknownSubLease, sharedJudge, judgeItem, sharedSubs, matchesLabelCompoundRule),
    'owning'
  );
  // Disabled subscriptionId -> conservative owning even if another enabled sub has same unit
  const disabledSharedWorker = makeWorkerPoolSub({ id: 'sub:acme__lease-app:worker-disabled', enabled: false, workerAUnit: 'SharedAgent' });
  const disabledSubLease = {
    slot: 'default',
    unit: 'SharedAgent',
    subscriptionId: disabledSharedWorker.id,
    nonce: 'n-dis-sub',
    status: 'active',
  };
  assert.equal(
    classifyLeaseForSubscription(disabledSubLease, sharedJudge, judgeItem, [disabledSharedWorker, sharedWorker, sharedJudge], matchesLabelCompoundRule),
    'owning'
  );
  // Unit mismatch under explicit subscriptionId -> conservative owning
  const mismatchedUnitLease = {
    slot: 'default',
    unit: 'OtherUnit',
    subscriptionId: sharedWorker.id,
    nonce: 'n-mismatch-unit',
    status: 'active',
  };
  assert.equal(
    classifyLeaseForSubscription(mismatchedUnitLease, sharedJudge, judgeItem, sharedSubs, matchesLabelCompoundRule),
    'owning'
  );

  // Another enabled subscription still matching the current stage -> owning
  const judgeHelper = makeJudgeSub({ id: 'sub:acme__lease-app:judge-helper', unit: 'JudgeHelper' });
  const helperLease = { slot: 'default', unit: 'JudgeHelper', nonce: 'n-helper', status: 'active' };
  assert.equal(
    classifyLeaseForSubscription(helperLease, judgeSub, judgeItem, [workerSub, judgeSub, judgeHelper], matchesLabelCompoundRule),
    'owning'
  );
});

test('stale-lease-guard: evaluateStaleCrossStageLeases handles 2m grace, single-shot KV alert, nonce fallback, and cleanup', async (t) => {
  const { STALE_LEASE_ALERT_GRACE_MS, evaluateStaleCrossStageLeases } = await loadStaleLeaseGuard();
  const { db } = makeTempEnv(t);
  assert.equal(STALE_LEASE_ALERT_GRACE_MS, 120_000);

  const workerSub = makeWorkerPoolSub();
  const judgeSub = makeJudgeSub();
  const subs = [workerSub, judgeSub];
  const judgeItem = makeItem({ number: 51, labels: ['stage:judge', 'P1'] });
  const expiresAtIso = new Date(T0 + 45 * 60_000).toISOString();
  const comment = makeLeaseComment({
    number: 51,
    slot: 'default',
    unit: 'Worker-A',
    nonce: 'n-alert-51',
    expiresAtMs: T0 + 45 * 60_000,
  });
  const signals = extractItemSignals(judgeItem, [comment], T0);
  const alerts = [];
  const onAlert = async (payload) => alerts.push(payload);
  const kvKey = `${SCOPE_KEY}#51:default:n-alert-51`;

  // First seen at T0: records KV, no alert
  await evaluateStaleCrossStageLeases({
    db, scopeKey: SCOPE_KEY, repo: REPO, items: [judgeItem],
    signalsByNumber: new Map([[51, signals]]), subs, nowMs: T0, onAlert,
  });
  assert.equal(alerts.length, 0);
  assert.ok(Object.hasOwn(db.getKv(ALERT_KV_KEY, {}), kvKey));

  // < 2m: still no alert
  await evaluateStaleCrossStageLeases({
    db, scopeKey: SCOPE_KEY, repo: REPO, items: [judgeItem],
    signalsByNumber: new Map([[51, signals]]), subs, nowMs: T0 + 119_999, onAlert,
  });
  assert.equal(alerts.length, 0);

  // >= 2m: fires exactly once with required metadata and guidance text
  await evaluateStaleCrossStageLeases({
    db, scopeKey: SCOPE_KEY, repo: REPO, items: [judgeItem],
    signalsByNumber: new Map([[51, signals]]), subs, nowMs: T0 + 120_000, onAlert,
  });
  assert.equal(alerts.length, 1);
  const serialized = JSON.stringify(alerts[0]);
  for (const token of ['Worker-A', 'default', 'n-alert-51', expiresAtIso, EXPECTED_ALERT_NOTE]) {
    assert.ok(serialized.includes(token), `alert payload missing ${token}`);
  }

  // Subsequent tick: no duplicate alert
  await evaluateStaleCrossStageLeases({
    db, scopeKey: SCOPE_KEY, repo: REPO, items: [judgeItem],
    signalsByNumber: new Map([[51, signals]]), subs, nowMs: T0 + 180_000, onAlert,
  });
  assert.equal(alerts.length, 1);

  // Stage returns to owner (stage:work): KV key auto-cleaned
  const workItem = makeItem({ number: 51, labels: ['stage:work', 'P1'] });
  await evaluateStaleCrossStageLeases({
    db, scopeKey: SCOPE_KEY, repo: REPO, items: [workItem],
    signalsByNumber: new Map([[51, signals]]), subs, nowMs: T0 + 190_000, onAlert,
  });
  assert.equal(Object.hasOwn(db.getKv(ALERT_KV_KEY, {}), kvKey), false);

  // Re-enter stage:judge then release lease: KV key auto-cleaned on lease clear
  await evaluateStaleCrossStageLeases({
    db, scopeKey: SCOPE_KEY, repo: REPO, items: [judgeItem],
    signalsByNumber: new Map([[51, signals]]), subs, nowMs: T0 + 200_000, onAlert,
  });
  assert.ok(Object.hasOwn(db.getKv(ALERT_KV_KEY, {}), kvKey));
  await evaluateStaleCrossStageLeases({
    db, scopeKey: SCOPE_KEY, repo: REPO, items: [judgeItem],
    signalsByNumber: new Map([[51, extractItemSignals(judgeItem, [], T0 + 210_000)]]),
    subs, nowMs: T0 + 210_000, onAlert,
  });
  assert.equal(Object.hasOwn(db.getKv(ALERT_KV_KEY, {}), kvKey), false);

  // Nonce fallback chain aligned with orchestrator.mjs resolveLeaseNonce
  const fallbackCases = [
    { number: 61, lease: { slot: 'default', unit: 'Worker-A', status: 'active', commentId: 'cid-61', expiresAt: expiresAtIso, acquiredAt: '2027-01-01T07:59:00.000Z' }, expected: 'cid-61' },
    { number: 62, lease: { slot: 'default', unit: 'Worker-A', status: 'active', expiresAt: expiresAtIso, acquiredAt: '2027-01-01T07:59:00.000Z' }, expected: expiresAtIso },
    { number: 63, lease: { slot: 'default', unit: 'Worker-A', status: 'active', acquiredAt: '2027-01-01T07:59:00.000Z' }, expected: '2027-01-01T07:59:00.000Z' },
    { number: 64, lease: { slot: 'default', unit: 'Worker-A', status: 'active' }, expected: 'no-nonce' },
  ];
  const fbItems = fallbackCases.map((c) => makeItem({ number: c.number, labels: ['stage:judge', 'P1'] }));
  const fbSignals = new Map(fallbackCases.map((c) => [c.number, { activeLeases: { default: c.lease } }]));
  await evaluateStaleCrossStageLeases({
    db, scopeKey: SCOPE_KEY, repo: REPO, items: fbItems,
    signalsByNumber: fbSignals, subs, nowMs: T0 + 300_000, onAlert,
  });
  const kvAfterFallback = db.getKv(ALERT_KV_KEY, {});
  for (const c of fallbackCases) {
    assert.ok(
      Object.hasOwn(kvAfterFallback, `${SCOPE_KEY}#${c.number}:default:${c.expected}`),
      `missing fallback KV key for #${c.number} (expected nonce=${c.expected})`
    );
  }
});

test('pool-scheduler: ignores stale cross-stage leases across ephemeral, per-role, and pool modes without polluting Best-of-2', async (t) => {
  const { db } = makeTempEnv(t);
  const workerSub = makeWorkerPoolSub();
  const judgeEphem = makeJudgeSub({ routeMode: 'ephemeral' });
  const judgePerRole = makeJudgeSub({ id: 'sub:acme__lease-app:judge-pr', routeMode: 'per-role', conversationId: 'conv-j-pr' });
  const judgePool = makeJudgeSub({
    id: 'sub:acme__lease-app:judge-pool',
    routeMode: 'pool',
    bestOf2Enabled: true,
    poolMembers: [
      { memberId: 'judge-a', unit: 'Judge-A', windowMode: 'ephemeral', conversationId: '', model: 'pro', modelFamily: 'gemini', capabilities: [], maxConcurrent: 1, enabled: true },
      { memberId: 'judge-b', unit: 'Judge-B', windowMode: 'ephemeral', conversationId: '', model: 'claude-sonnet', modelFamily: 'claude-or-codex', capabilities: [], maxConcurrent: 1, enabled: true },
    ],
  });
  const judgeItem = makeItem({ number: 70, labels: ['stage:judge', 'P1'] });
  const bo2JudgeItem = makeItem({ number: 71, labels: ['stage:judge', 'mode:best-of-2', 'P1'] });
  const workBo2Item = makeItem({ number: 72, labels: ['stage:work', 'mode:best-of-2', 'P1'] });
  const staleDefaultSig = extractItemSignals(judgeItem, [makeLeaseComment({ number: 70, slot: 'default', unit: 'Worker-A', model: 'gemini', nonce: 'n-70' })], T0);
  const staleCandASig = extractItemSignals(bo2JudgeItem, [makeLeaseComment({ number: 71, slot: 'candidate-a', unit: 'Worker-A', model: 'gemini', nonce: 'n-71a' })], T0);
  const staleDefaultOnBo2Sig = extractItemSignals(bo2JudgeItem, [makeLeaseComment({ number: 71, slot: 'default', unit: 'Worker-A', model: 'gemini', nonce: 'n-71d' })], T0);
  const repoSubs = [workerSub, judgeEphem, judgePerRole, judgePool];

  // Ephemeral: omitted/empty repoSubs -> skipped_leased; with repoSubs -> ready + ignoredStaleLeases
  assert.equal(selectDispatchTargets(db, judgeEphem, judgeItem, staleDefaultSig, { nowMs: T0 }).targets[0].status, 'skipped_leased');
  const ephemOk = selectDispatchTargets(db, judgeEphem, judgeItem, staleDefaultSig, { nowMs: T0, repoSubs });
  assert.equal(ephemOk.targets[0].status, 'ready');
  assert.equal(ephemOk.ignoredStaleLeases?.length, 1);
  assert.equal(ephemOk.ignoredStaleLeases[0].unit, 'Worker-A');

  // Per-role: stale -> ready; disabled owner & unknown unit -> skipped_leased
  const prOk = selectDispatchTargets(db, judgePerRole, judgeItem, staleDefaultSig, { nowMs: T0, repoSubs });
  assert.equal(prOk.targets[0].status, 'ready');
  assert.equal(prOk.ignoredStaleLeases?.length, 1);
  assert.equal(
    selectDispatchTargets(db, judgePerRole, judgeItem, staleDefaultSig, { nowMs: T0, repoSubs: [makeWorkerPoolSub({ enabled: false }), judgePerRole] }).targets[0].status,
    'skipped_leased'
  );
  const unknownSig = extractItemSignals(judgeItem, [makeLeaseComment({ number: 70, slot: 'default', unit: 'ManualHuman', nonce: 'n-unk' })], T0);
  assert.equal(selectDispatchTargets(db, judgePerRole, judgeItem, unknownSig, { nowMs: T0, repoSubs }).targets[0].status, 'skipped_leased');

  // Seed LRU timestamps so judge-a (gemini) is older than judge-b (claude-or-codex)
  for (const [evKey, unit, ts] of [['ev:lru:ja', 'Judge-A', T0 - 60_000], ['ev:lru:jb', 'Judge-B', T0 - 1_000]]) {
    db.claimDispatchEvent({ eventKey: evKey, subscriptionId: judgePool.id, scopeKey: SCOPE_KEY, repo: REPO, number: 900, unit, nowMs: ts });
    db.updateDispatchStatus(evKey, 'sent', {}, ts);
  }
  // Pool Best-of-2: stale lease on candidate-a AND stale default lease must NOT block or pollute takenFamiliesOnItem
  for (const sig of [staleCandASig, staleDefaultOnBo2Sig]) {
    const poolRes = selectDispatchTargets(db, judgePool, bo2JudgeItem, sig, { nowMs: T0, repoSubs });
    assert.equal(poolRes.targets.length, 2);
    assert.equal(poolRes.targets[0].status, 'ready');
    assert.equal(poolRes.targets[0].memberId, 'judge-a');
    assert.equal(poolRes.targets[1].status, 'ready');
    assert.equal(poolRes.targets[1].memberId, 'judge-b');
    assert.equal(poolRes.ignoredStaleLeases?.length, 1);
  }

  // Same-stage Best-of-2 mutex preserved when Worker-A owns candidate-a in stage:work
  const workSig = extractItemSignals(workBo2Item, [makeLeaseComment({ number: 72, slot: 'candidate-a', unit: 'Worker-A', model: 'gemini', nonce: 'n-72' })], T0);
  const workRes = selectDispatchTargets(db, workerSub, workBo2Item, workSig, { nowMs: T0, repoSubs });
  assert.equal(workRes.targets[0].status, 'skipped_leased');
  assert.equal(workRes.targets[1].status, 'ready');
  assert.equal(workRes.targets[1].memberId, 'worker-b');

  // Shared unit name with explicit subscriptionId in scheduler + evaluateStaleCrossStageLeases
  const sharedWorkerSub = makeWorkerPoolSub({ workerAUnit: 'SharedAgent' });
  const sharedJudgeSub = makeJudgeSub({ unit: 'SharedAgent' });
  const sharedSubs = [sharedWorkerSub, sharedJudgeSub];
  const makeSubLeaseComment = (num, subId, nonce) => ({
    event_uid: `c-${num}-${nonce}`,
    event_type: 'comment',
    author_login: 'octocat',
    body: `<!-- factory:lease ${JSON.stringify({
      issue: num,
      slot: 'default',
      unit: 'SharedAgent',
      subscriptionId: subId,
      nonce,
      acquiredAt: new Date(T0 - 60_000).toISOString(),
      expiresAt: new Date(T0 + 45 * 60_000).toISOString(),
      status: 'active',
    })} -->`,
    created_at_iso: new Date(T0 - 60_000).toISOString(),
    created_at_ms: T0 - 60_000,
  });
  const sharedFromWorkerSig = extractItemSignals(judgeItem, [makeSubLeaseComment(70, sharedWorkerSub.id, 'n-sw')], T0);
  const sharedReadyRes = selectDispatchTargets(db, sharedJudgeSub, judgeItem, sharedFromWorkerSig, { nowMs: T0, repoSubs: sharedSubs });
  assert.equal(sharedReadyRes.targets[0].status, 'ready');
  assert.equal(sharedReadyRes.ignoredStaleLeases?.length, 1);

  const unknownSubSig = extractItemSignals(judgeItem, [makeSubLeaseComment(70, 'sub:acme__lease-app:unknown', 'n-su')], T0);
  assert.equal(selectDispatchTargets(db, sharedJudgeSub, judgeItem, unknownSubSig, { nowMs: T0, repoSubs: sharedSubs }).targets[0].status, 'skipped_leased');

  const disabledWorkerSub = makeWorkerPoolSub({ id: 'sub:acme__lease-app:worker-dis', enabled: false, workerAUnit: 'SharedAgent' });
  const disabledSubSig = extractItemSignals(judgeItem, [makeSubLeaseComment(70, disabledWorkerSub.id, 'n-sd')], T0);
  assert.equal(
    selectDispatchTargets(db, sharedJudgeSub, judgeItem, disabledSubSig, { nowMs: T0, repoSubs: [disabledWorkerSub, sharedWorkerSub, sharedJudgeSub] }).targets[0].status,
    'skipped_leased'
  );
});

test('orchestrator: passes full subs (incl. specialist), retries stale-leased jobs, and sends single Slack-only 2m alert without waking Control or releasing lease', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerPoolSub();
  const judgeSub = makeJudgeSub();
  const controlSub = makeControlSub();
  const challengerSub = {
    id: 'sub:acme__lease-app:challenger',
    scopeKey: SCOPE_KEY,
    repo: REPO,
    name: 'Challenger',
    unit: 'Challenger',
    role: 'custom',
    enabled: true,
    routeMode: 'ephemeral',
    conversationId: '',
    model: 'pro',
    fallbackModels: [],
    poolMembers: [],
    lifecycle: 'ephemeral',
    rules: { itemKinds: ['issue'], allLabels: ['stage:judge'], anyLabels: [], excludeLabels: [], respectLeases: true },
    specialist: { readOnly: true, triggerStage: 'stage:judge', cleanupPolicy: 'archive', maxRounds: 2, builtinTemplate: 'challenger' },
  };
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerSub, judgeSub, controlSub, challengerSub],
  });
  setChannelSecret('acct-ctrl-454', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  // #80: stale Worker-A lease on stage:judge; #81: stale ephemeral specialist Challenger lease on stage:work (proves full `subs`, not `subsForEval`)
  const expiresAtIso = new Date(T0 + 45 * 60_000).toISOString();
  seedIssue(db, { number: 80, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  db.upsertRepoEvents(SCOPE_KEY, 80, [
    makeLeaseComment({ eventUid: 'c80', number: 80, slot: 'default', unit: 'Worker-A', nonce: 'n-80', expiresAtMs: T0 + 45 * 60_000 }),
  ]);
  db.upsertTaskChannelThread({
    scopeKey: SCOPE_KEY, repo: REPO, number: 80, subscriptionId: controlSub.id,
    provider: 'slack', channelId: 'C_CTRL_454', threadId: '1000.01',
  }, T0 - 1000);
  seedIssue(db, { number: 81, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  db.upsertRepoEvents(SCOPE_KEY, 81, [
    makeLeaseComment({ eventUid: 'c81', number: 81, slot: 'default', unit: 'Challenger', nonce: 'n-81', expiresAtMs: T0 + 45 * 60_000 }),
  ]);

  const dispatchedPrompts = [];
  const execCalls = [];
  const slackPosts = [];
  const desktopNotifications = [];
  const notifyFn = async (title, body) => desktopNotifications.push({ title, body });
  let seq = 0;
  const execFn = async (_bin, args) => {
    seq += 1;
    execCalls.push(args);
    dispatchedPrompts.push(args.join(' '));
    return { stdout: JSON.stringify({ conversationId: `conv-j-${seq}` }), stderr: '' };
  };
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (u.endsWith('/chat.postMessage')) {
      slackPosts.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true, channel: body.channel || 'C_CTRL_454', ts: `2000.0${slackPosts.length}` }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const hostAdapter = createMockHostAdapter({ execFn });

  // Tick 1 at T0: #80 dispatches Judge and #81 dispatches Worker immediately with ignoredStaleLeases, zero Slack/desktop alerts, zero Control wake
  const tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0, execFn, notifyFn, fetchFn, secretsPath, hostAdapter });
  const d80 = tick1.dispatched.find((d) => d.number === 80);
  const d81 = tick1.dispatched.find((d) => d.number === 81);
  assert.equal(d80?.status, 'sent');
  assert.equal(d80?.ignoredStaleLeases?.length, 1);
  assert.equal(d80?.ignoredStaleLeases?.[0]?.unit, 'Worker-A');
  assert.equal(d80?.ignoredStaleLeases?.[0]?.nonce, 'n-80');
  assert.equal(d81?.status, 'sent');
  assert.equal(d81?.ignoredStaleLeases?.length, 1);
  assert.equal(d81?.ignoredStaleLeases?.[0]?.unit, 'Challenger');
  assert.equal(slackPosts.some((p) => String(p.text || '').includes('n-80') || String(p.text || '').includes(EXPECTED_ALERT_NOTE)), false);
  assert.equal(desktopNotifications.length, 0);
  assert.equal(dispatchedPrompts.some((p) => p.includes('conv-control-454') || p.includes('to: Control')), false);
  assert.equal(execCalls.some((args) => args.some((a) => String(a).includes('factory:lease'))), false);
  assert.equal(db.getRepoItem(SCOPE_KEY, 80).labels.includes('stage:blocked'), false);

  // Tick 2 at T0 + 119_999ms: still below 2m grace, zero desktop notifications
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 119_999, execFn, notifyFn, fetchFn, secretsPath, hostAdapter });
  assert.equal(slackPosts.some((p) => String(p.text || '').includes('n-80') || String(p.text || '').includes(EXPECTED_ALERT_NOTE)), false);
  assert.equal(desktopNotifications.length, 0);

  // Tick 3 at T0 + 120_000ms: single Slack-only alert per stale lease (0 desktop alerts), anchored to #80 thread, no Control wake, no lease release
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 120_000, execFn, notifyFn, fetchFn, secretsPath, hostAdapter });
  const alert80 = slackPosts.find((p) => String(p.text || '').includes('n-80'));
  assert.ok(alert80, 'expected Slack alert for #80 stale Worker-A lease');
  assert.equal(alert80.thread_ts, '1000.01');
  assert.equal(desktopNotifications.length, 0, '2m stale-lease alert must be Slack-only without desktop notification');
  for (const token of ['Worker-A', 'default', 'n-80', expiresAtIso, EXPECTED_ALERT_NOTE]) {
    assert.ok(String(alert80.text || '').includes(token), `Slack alert missing ${token}`);
  }
  assert.equal(dispatchedPrompts.some((p) => p.includes('conv-control-454') || p.includes('to: Control')), false);
  assert.equal(execCalls.some((args) => args.some((a) => String(a).includes('factory:lease'))), false);
  assert.equal(db.getRepoItem(SCOPE_KEY, 80).labels.includes('stage:blocked'), false);

  // Tick 4 at T0 + 180_000ms: no duplicate Slack alert and still 0 desktop notifications
  const postCountAfterAlert = slackPosts.length;
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 180_000, execFn, notifyFn, fetchFn, secretsPath, hostAdapter });
  assert.equal(slackPosts.length, postCountAfterAlert);
  assert.equal(desktopNotifications.length, 0);

  // Release #80 lease -> KV key cleaned automatically
  db.upsertRepoEvents(SCOPE_KEY, 80, [
    makeLeaseComment({ eventUid: 'c80-rel', number: 80, slot: 'default', unit: 'Worker-A', nonce: 'n-80', status: 'released', expiresAtMs: undefined, createdAtMs: T0 + 190_000 }),
  ]);
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 200_000, execFn, notifyFn, fetchFn, secretsPath, hostAdapter });
  assert.equal(Object.hasOwn(db.getKv(ALERT_KV_KEY, {}), `${SCOPE_KEY}#80:default:n-80`), false);

  // Retry loop (processDueRetries): free #80 slot so #82 tests stale-lease bypass (sent + ignoredStaleLeases) and #83 tests owning lease (skipped_leased)
  db.releaseOccupancy({ subscriptionId: judgeSub.id, scopeKey: SCOPE_KEY, number: 80 });
  seedIssue(db, { number: 82, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  db.upsertRepoEvents(SCOPE_KEY, 82, [makeLeaseComment({ eventUid: 'c82', number: 82, slot: 'default', unit: 'Worker-A', nonce: 'n-82' })]);
  db.claimDispatchEvent({ eventKey: 'retry:82', subscriptionId: judgeSub.id, scopeKey: SCOPE_KEY, repo: REPO, number: 82, unit: 'Judge', slot: 'default', routeMode: 'ephemeral', ruleReason: 'retry_test', nowMs: T0 });
  db.updateDispatchStatus('retry:82', 'failed', { nextRetryAt: T0 + 1000, retryCount: 1 }, T0);

  seedIssue(db, { number: 83, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  db.upsertRepoEvents(SCOPE_KEY, 83, [makeLeaseComment({ eventUid: 'c83', number: 83, slot: 'default', unit: 'Judge', nonce: 'n-83' })]);
  db.claimDispatchEvent({ eventKey: 'retry:83', subscriptionId: judgeSub.id, scopeKey: SCOPE_KEY, repo: REPO, number: 83, unit: 'Judge', slot: 'default', routeMode: 'ephemeral', ruleReason: 'retry_test', nowMs: T0 });
  db.updateDispatchStatus('retry:83', 'failed', { nextRetryAt: T0 + 1000, retryCount: 1 }, T0);

  const retries = await processDueRetries(db, cfg, { nowMs: T0 + 210_000, execFn, notifyFn, fetchFn, secretsPath, hostAdapter });
  const r82 = retries.find((r) => r.number === 82);
  const r83 = retries.find((r) => r.number === 83);
  assert.equal(r82?.status, 'sent');
  assert.equal(r82?.ignoredStaleLeases?.length, 1);
  assert.equal(r82?.ignoredStaleLeases?.[0]?.nonce, 'n-82');
  assert.equal(r83?.status, 'skipped_leased');
  assert.equal(r83?.ignoredStaleLeases, undefined);
});

test('orchestrator: Slack failure during 2m alert does not mark alertedAt, retries after 60s cooldown, and succeeds once without desktop notify', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerPoolSub();
  const judgeSub = makeJudgeSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: true,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerSub, judgeSub, controlSub],
  });
  setChannelSecret('acct-ctrl-454', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  seedIssue(db, { number: 85, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  db.upsertRepoEvents(SCOPE_KEY, 85, [
    makeLeaseComment({ eventUid: 'c85', number: 85, slot: 'default', unit: 'Worker-A', nonce: 'n-85', expiresAtMs: T0 + 45 * 60_000 }),
  ]);

  const desktopNotifications = [];
  const notifyFn = async (title, body) => desktopNotifications.push({ title, body });
  const execFn = async () => ({ stdout: JSON.stringify({ conversationId: 'conv-j-85' }), stderr: '' });
  const hostAdapter = createMockHostAdapter({ execFn });

  let slackShouldFail = true;
  let staleSlackAttempts = 0;
  let staleSlackSuccesses = 0;
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (u.endsWith('/chat.postMessage')) {
      const isStaleAlert = String(body.text || '').includes('n-85');
      if (isStaleAlert) {
        staleSlackAttempts += 1;
        if (slackShouldFail) {
          return { ok: false, status: 500, json: async () => ({ ok: false, error: 'slack_down' }) };
        }
        staleSlackSuccesses += 1;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, channel: body.channel || 'C_CTRL_454', ts: `2100.0${staleSlackAttempts}` }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  const kvKey = `${SCOPE_KEY}#85:default:n-85`;
  const escKey = `esc:dag:${controlSub.id}:stale_lease:${kvKey}`;

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0, execFn, notifyFn, fetchFn, secretsPath, hostAdapter });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 119_999, execFn, notifyFn, fetchFn, secretsPath, hostAdapter });
  assert.equal(staleSlackAttempts, 0);
  assert.equal(desktopNotifications.length, 0);

  // At 120s: Slack fails -> escalation log is failed, KV alertedAt stays 0
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 120_000, execFn, notifyFn, fetchFn, secretsPath, hostAdapter });
  assert.equal(staleSlackAttempts, 1);
  assert.equal(staleSlackSuccesses, 0);
  assert.equal(db.getEscalationPushByKey(escKey)?.status, 'failed');
  assert.equal(db.getKv(ALERT_KV_KEY, {})[kvKey]?.alertedAt, 0);
  assert.equal(desktopNotifications.length, 0);

  // At 150s (< 60s cooldown): does not spam Slack or mark alertedAt
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 150_000, execFn, notifyFn, fetchFn, secretsPath, hostAdapter });
  assert.equal(staleSlackAttempts, 1);
  assert.equal(db.getKv(ALERT_KV_KEY, {})[kvKey]?.alertedAt, 0);

  // At 181s (past 60s cooldown, Slack recovered): retries and succeeds once, marks alertedAt
  slackShouldFail = false;
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 181_000, execFn, notifyFn, fetchFn, secretsPath, hostAdapter });
  assert.equal(staleSlackAttempts, 2);
  assert.equal(staleSlackSuccesses, 1);
  assert.equal(db.getEscalationPushByKey(escKey)?.status, 'sent');
  assert.equal(db.getKv(ALERT_KV_KEY, {})[kvKey]?.alertedAt, T0 + 181_000);
  assert.equal(desktopNotifications.length, 0);

  // At 245s: does not re-send after success
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 245_000, execFn, notifyFn, fetchFn, secretsPath, hostAdapter });
  assert.equal(staleSlackAttempts, 2);
  assert.equal(staleSlackSuccesses, 1);
  assert.equal(desktopNotifications.length, 0);
});

test('dispatcher, tasks, cli, and ui_trigger_dispatch: dry-run passes repoSubs, defaults force=false, and surfaces real reason', async (t) => {
  const { dir, configPath, db } = makeTempEnv(t);
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  const workerSub = makeWorkerPoolSub();
  const judgeSub = makeJudgeSub();
  const judgePerRoleUnbound = makeJudgeSub({ id: 'sub:acme__lease-app:judge-unbound', routeMode: 'per-role', conversationId: '' });
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerSub, judgeSub, judgePerRoleUnbound],
  });
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));

  // #90 has stale Worker-A lease on stage:judge; #91 has owning Judge lease on stage:judge
  const staleItem = seedIssue(db, { number: 90, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  db.upsertRepoEvents(SCOPE_KEY, 90, [makeLeaseComment({ eventUid: 'c90', number: 90, unit: 'Worker-A', nonce: 'n-90' })]);
  const owningItem = seedIssue(db, { number: 91, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  db.upsertRepoEvents(SCOPE_KEY, 91, [makeLeaseComment({ eventUid: 'c91', number: 91, unit: 'Judge', nonce: 'n-91' })]);

  // 1. executeDispatchTarget dryRun surfaces reason for non-revoked target and preserves revokedDetail
  const dryLeased = await executeDispatchTarget(db, cfg, {
    subscription: judgeSub,
    target: { status: 'skipped_leased', slot: 'default', routeMode: 'ephemeral', unit: 'Judge', reason: 'leased_on_github:Judge' },
    item: owningItem,
    signals: extractItemSignals(owningItem, db.listRepoEvents(SCOPE_KEY, 91), T0),
    dryRun: true,
    nowMs: T0,
  });
  assert.equal(dryLeased.status, 'skipped_leased');
  assert.equal(dryLeased.reason, 'leased_on_github:Judge');

  const dryRevoked = await executeDispatchTarget(db, cfg, {
    subscription: judgeSub,
    target: { status: 'failed', slot: 'default', routeMode: 'ephemeral', unit: 'Judge', reason: 'target_node_revoked' },
    item: staleItem,
    signals: extractItemSignals(staleItem, [], T0),
    dryRun: true,
    nowMs: T0,
  });
  assert.equal(dryRevoked.status, 'failed');
  assert.equal(dryRevoked.code, 'target_node_revoked');
  assert.equal(dryRevoked.reason, 'target_node_revoked');
  assert.equal(dryRevoked.detail, 'target_node_revoked');

  // 2. performManualTrigger & opTriggerTask pass repoSubs, propagate ignoredStaleLeases, and default force=!dryRun
  const manualStale = await performManualTrigger(db, cfg, { repo: REPO, number: 90, subscriptionId: judgeSub.id, dryRun: true, force: false });
  assert.equal(manualStale.status, 'ready');
  assert.equal(manualStale.ignoredStaleLeases?.length, 1);
  assert.equal(manualStale.ignoredStaleLeases?.[0]?.nonce, 'n-90');
  const opDryStale = await opTriggerTask(db, cfg, { repo: REPO, number: 90, subscriptionId: judgeSub.id, dryRun: true });
  assert.equal(opDryStale.status, 'ready');
  assert.equal(opDryStale.ignoredStaleLeases?.length, 1);
  const opDryOwning = await opTriggerTask(db, cfg, { repo: REPO, number: 91, subscriptionId: judgeSub.id, dryRun: true });
  assert.equal(opDryOwning.status, 'skipped_leased');
  assert.equal(opDryOwning.reason, 'leased_on_github:Judge');
  assert.equal(opDryOwning.ignoredStaleLeases, undefined);
  const opDryForce = await opTriggerTask(db, cfg, { repo: REPO, number: 91, subscriptionId: judgeSub.id, dryRun: true, force: true });
  assert.equal(opDryForce.status, 'ready');
  // Non-dryRun without force keeps force=true default (bypasses owning lease, hits unconfigured on unbound per-role sub)
  const opLiveDefaultForce = await opTriggerTask(db, cfg, { repo: REPO, number: 91, subscriptionId: judgePerRoleUnbound.id, dryRun: false });
  assert.equal(opLiveDefaultForce.status, 'unconfigured');

  // 3. CLI `task trigger` honors dry-run default force=false, --force, --no-force, and surfaces ignoredStaleLeases
  const cliEnv = { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dir };
  const cliDryOwning = await runCli(['task', 'trigger', '--repo', REPO, '--number', '91', '--sub', judgeSub.id, '--dry-run'], { env: cliEnv, configPath });
  assert.equal(cliDryOwning.data.status, 'skipped_leased');
  assert.equal(cliDryOwning.data.reason, 'leased_on_github:Judge');
  assert.equal(cliDryOwning.data.ignoredStaleLeases, undefined);
  const cliDryForce = await runCli(['task', 'trigger', '--repo', REPO, '--number', '91', '--sub', judgeSub.id, '--dry-run', '--force'], { env: cliEnv, configPath });
  assert.equal(cliDryForce.data.status, 'ready');
  const cliDryNoForce = await runCli(['task', 'trigger', '--repo', REPO, '--number', '91', '--sub', judgeSub.id, '--dry-run', '--no-force'], { env: cliEnv, configPath });
  assert.equal(cliDryNoForce.data.status, 'skipped_leased');
  assert.equal(cliDryNoForce.data.reason, 'leased_on_github:Judge');
  const cliDryStale = await runCli(['task', 'trigger', '--repo', REPO, '--number', '90', '--sub', judgeSub.id, '--dry-run'], { env: cliEnv, configPath });
  assert.equal(cliDryStale.data.status, 'ready');
  assert.equal(cliDryStale.data.ignoredStaleLeases?.length, 1);
  assert.equal(cliDryStale.data.ignoredStaleLeases?.[0]?.nonce, 'n-90');

  // 4. UI action `ui_trigger_dispatch` honors dryRun default force=false, optional force override, and surfaces ignoredStaleLeases
  const actions = new Map();
  registerTaskActions((name, spec, handler) => actions.set(name, { spec, handler }), {
    stateRuntime: { buildStateForCall: async () => ({ ok: true }) },
  });
  const uiTrigger = actions.get('ui_trigger_dispatch');
  assert.ok(uiTrigger?.spec?.inputSchema?.force, 'ui_trigger_dispatch inputSchema should accept optional force');
  const parsePayload = (res) => JSON.parse(res.content[0].text).triggerResult;
  const uiDryOwning = parsePayload(await uiTrigger.handler({ repo: REPO, number: 91, subscriptionId: judgeSub.id, dryRun: true }, {}));
  assert.equal(uiDryOwning.status, 'skipped_leased');
  assert.equal(uiDryOwning.reason, 'leased_on_github:Judge');
  assert.equal(uiDryOwning.ignoredStaleLeases, undefined);
  const uiDryForce = parsePayload(await uiTrigger.handler({ repo: REPO, number: 91, subscriptionId: judgeSub.id, dryRun: true, force: true }, {}));
  assert.equal(uiDryForce.status, 'ready');
  const uiDryStale = parsePayload(await uiTrigger.handler({ repo: REPO, number: 90, subscriptionId: judgeSub.id, dryRun: true }, {}));
  assert.equal(uiDryStale.status, 'ready');
  assert.equal(uiDryStale.ignoredStaleLeases?.length, 1);
  assert.equal(uiDryStale.ignoredStaleLeases?.[0]?.nonce, 'n-90');
});

test('boundary: file line-count budgets hold for stale-lease-guard, dispatcher, orchestrator, and run-cli', () => {
  const guardPath = path.join(PROJECT_ROOT, 'src/shared/stale-lease-guard.mjs');
  assert.equal(fs.existsSync(guardPath), true, 'src/shared/stale-lease-guard.mjs must exist');
  assert.ok(countFileLines(guardPath) <= 800, 'stale-lease-guard.mjs must be <= 800 lines');
  assert.ok(countFileLines(path.join(PROJECT_ROOT, 'src/shared/dispatcher.mjs')) <= 800, 'dispatcher.mjs must be <= 800 lines');
  const orchLines = countFileLines(path.join(PROJECT_ROOT, 'src/shared/orchestrator.mjs'));
  assert.ok(orchLines <= ORCH_HARD_CAP, `orchestrator.mjs (${orchLines}) must be <= ${ORCH_HARD_CAP}`);
  assert.ok(
    orchLines <= ORCH_BASE_LINES_AFTER_PR_452 + ORCH_MAX_NET_INCREASE,
    `orchestrator.mjs (${orchLines}) must stay within +${ORCH_MAX_NET_INCREASE} net lines over ${ORCH_BASE_LINES_AFTER_PR_452}`
  );
  assert.ok(countFileLines(path.join(PROJECT_ROOT, 'src/cli/run-cli.mjs')) <= 1533, 'run-cli.mjs must be <= 1533 lines');
});

test('routeMode ownership: pool only matches enabled poolMembers, per-role/ephemeral only match sub.unit across CLI dry-run, dispatch, and 2m Slack alerts', async (t) => {
  const { classifyLeaseForSubscription } = await loadStaleLeaseGuard();
  const baseWorkerMembers = makeWorkerPoolSub().poolMembers;

  // 1. Helper-level routeMode ownership checks
  const poolWorker = makeWorkerPoolSub(); // routeMode='pool', unit='Worker', poolMembers=[Worker-A, Worker-B]
  const perRoleWithStaleMembers = {
    ...makeWorkerPoolSub({ id: 'sub:acme__lease-app:worker-pr' }),
    routeMode: 'per-role',
    conversationId: 'conv-worker-pr',
    poolMembers: baseWorkerMembers,
  };
  const ephemWithStaleMembers = {
    ...makeWorkerPoolSub({ id: 'sub:acme__lease-app:worker-ephem' }),
    routeMode: 'ephemeral',
    poolMembers: baseWorkerMembers,
  };
  const judgeSub = makeJudgeSub();
  const judgeItem = makeItem({ number: 120, labels: ['stage:judge', 'P1'] });

  // Pool sub must NOT fall back to pool unit ('Worker') when unverified against poolMembers
  assert.equal(
    classifyLeaseForSubscription({ slot: 'default', unit: 'Worker', nonce: 'n-p1', status: 'active' }, judgeSub, judgeItem, [poolWorker, judgeSub], matchesLabelCompoundRule),
    'owning'
  );
  assert.equal(
    classifyLeaseForSubscription({ slot: 'default', unit: 'Worker', subscriptionId: poolWorker.id, nonce: 'n-p2', status: 'active' }, judgeSub, judgeItem, [poolWorker, judgeSub], matchesLabelCompoundRule),
    'owning'
  );
  // Non-pool subs (per-role / ephemeral) with retained old poolMembers must NOT match member units ('Worker-A')
  for (const nonPoolWorker of [perRoleWithStaleMembers, ephemWithStaleMembers]) {
    assert.equal(
      classifyLeaseForSubscription({ slot: 'default', unit: 'Worker-A', nonce: 'n-np1', status: 'active' }, judgeSub, judgeItem, [nonPoolWorker, judgeSub], matchesLabelCompoundRule),
      'owning'
    );
    assert.equal(
      classifyLeaseForSubscription({ slot: 'default', unit: 'Worker-A', subscriptionId: nonPoolWorker.id, nonce: 'n-np2', status: 'active' }, judgeSub, judgeItem, [nonPoolWorker, judgeSub], matchesLabelCompoundRule),
      'owning'
    );
    // Non-pool subs match their own subscription unit ('Worker')
    assert.equal(
      classifyLeaseForSubscription({ slot: 'default', unit: 'Worker', nonce: 'n-np3', status: 'active' }, judgeSub, judgeItem, [nonPoolWorker, judgeSub], matchesLabelCompoundRule),
      'stale_cross_stage'
    );
    assert.equal(
      classifyLeaseForSubscription({ slot: 'default', unit: 'Worker', subscriptionId: nonPoolWorker.id, nonce: 'n-np4', status: 'active' }, judgeSub, judgeItem, [nonPoolWorker, judgeSub], matchesLabelCompoundRule),
      'stale_cross_stage'
    );
  }

  // 2. End-to-end matrix: normalizeConfig + DispatchDb + CLI dry-run + evaluateAndDispatchRepo + 120s Slack alert + KV
  const scenarios = [
    { name: 'pool + member Worker-A + subId -> ready/sent/1', workerMode: 'pool', keepStaleMembers: true, leaseUnit: 'Worker-A', withSubId: true, expectPass: true },
    { name: 'pool + unknown Manual -> skipped_leased/skipped_leased/0', workerMode: 'pool', keepStaleMembers: true, leaseUnit: 'Manual', withSubId: false, expectPass: false },
    { name: 'pool + pool unit Worker (no subId) -> skipped_leased/skipped_leased/0', workerMode: 'pool', keepStaleMembers: true, leaseUnit: 'Worker', withSubId: false, expectPass: false },
    { name: 'pool + pool unit Worker (with subId) -> skipped_leased/skipped_leased/0', workerMode: 'pool', keepStaleMembers: true, leaseUnit: 'Worker', withSubId: true, expectPass: false },
    { name: 'per-role + stale poolMembers + Worker-A (no subId) -> skipped_leased/skipped_leased/0', workerMode: 'per-role', keepStaleMembers: true, leaseUnit: 'Worker-A', withSubId: false, expectPass: false },
    { name: 'per-role + stale poolMembers + Worker-A (with subId) -> skipped_leased/skipped_leased/0', workerMode: 'per-role', keepStaleMembers: true, leaseUnit: 'Worker-A', withSubId: true, expectPass: false },
    { name: 'ephemeral + stale poolMembers + Worker-A (no subId) -> skipped_leased/skipped_leased/0', workerMode: 'ephemeral', keepStaleMembers: true, leaseUnit: 'Worker-A', withSubId: false, expectPass: false },
    { name: 'ephemeral + stale poolMembers + Worker-A (with subId) -> skipped_leased/skipped_leased/0', workerMode: 'ephemeral', keepStaleMembers: true, leaseUnit: 'Worker-A', withSubId: true, expectPass: false },
    { name: 'per-role + sub unit Worker (with subId) -> ready/sent/1', workerMode: 'per-role', keepStaleMembers: false, leaseUnit: 'Worker', withSubId: true, expectPass: true },
    { name: 'ephemeral + sub unit Worker (no subId) -> ready/sent/1', workerMode: 'ephemeral', keepStaleMembers: false, leaseUnit: 'Worker', withSubId: false, expectPass: true },
  ];

  for (let idx = 0; idx < scenarios.length; idx += 1) {
    const sc = scenarios[idx];
    closeSharedDb();
    const { dir, configPath, secretsPath, db } = makeTempEnv(t, `gtd-route-own-${idx}-`);
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
    const workerRaw = makeWorkerPoolSub();
    workerRaw.routeMode = sc.workerMode;
    if (sc.workerMode === 'per-role') workerRaw.conversationId = 'conv-worker-pr';
    if (!sc.keepStaleMembers) workerRaw.poolMembers = [];

    const controlSub = makeControlSub();
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
      subscriptions: [workerRaw, judgeSub, controlSub],
    });
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
    setChannelSecret('acct-ctrl-454', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

    const issueNum = 200 + idx;
    const nonce = `n-route-${idx}`;
    seedIssue(db, { number: issueNum, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
    db.upsertRepoEvents(SCOPE_KEY, issueNum, [
      makeLeaseComment({
        eventUid: `c-route-${idx}`,
        number: issueNum,
        slot: 'default',
        unit: sc.leaseUnit,
        subscriptionId: sc.withSubId ? workerRaw.id : '',
        nonce,
        expiresAtMs: T0 + 45 * 60_000,
      }),
    ]);

    const cliEnv = { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dir };
    const dryRes = await runCli(
      ['task', 'trigger', '--repo', REPO, '--number', String(issueNum), '--sub', judgeSub.id, '--dry-run'],
      { env: cliEnv, configPath }
    );
    closeSharedDb();

    const slackPosts = [];
    const execFn = async () => ({ stdout: JSON.stringify({ conversationId: `conv-j-${issueNum}` }), stderr: '' });
    const hostAdapter = createMockHostAdapter({ execFn });
    const fetchFn = async (url, init = {}) => {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
      if (String(url).endsWith('/chat.postMessage')) {
        slackPosts.push(body);
        return { ok: true, status: 200, json: async () => ({ ok: true, channel: body.channel || 'C_CTRL_454', ts: `2200.0${slackPosts.length}` }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0, execFn, fetchFn, secretsPath, hostAdapter });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 120_000, execFn, fetchFn, secretsPath, hostAdapter });

    const disp = tick1.dispatched.find((d) => d.number === issueNum);
    const kv = db.getKv(ALERT_KV_KEY, {});
    const kvKey = `${SCOPE_KEY}#${issueNum}:default:${nonce}`;
    const staleSlackCount = slackPosts.filter((p) => String(p.text || '').includes(nonce)).length;

    if (sc.expectPass) {
      assert.equal(dryRes.data.status, 'ready', `${sc.name}: expected CLI dry-run ready`);
      assert.equal(dryRes.data.ignoredStaleLeases?.length, 1, `${sc.name}: expected ignoredStaleLeases on CLI dry-run`);
      assert.equal(disp?.status, 'sent', `${sc.name}: expected main dispatch sent`);
      assert.equal(disp?.ignoredStaleLeases?.length, 1, `${sc.name}: expected ignoredStaleLeases on dispatch`);
      assert.equal(staleSlackCount, 1, `${sc.name}: expected 1 Slack alert at 120s`);
      assert.ok(Object.hasOwn(kv, kvKey), `${sc.name}: expected alert KV entry`);
    } else {
      assert.equal(dryRes.data.status, 'skipped_leased', `${sc.name}: expected CLI dry-run skipped_leased`);
      assert.equal(dryRes.data.reason, `leased_on_github:${sc.leaseUnit}`, `${sc.name}: expected leased_on_github reason on CLI dry-run`);
      assert.equal(dryRes.data.ignoredStaleLeases, undefined, `${sc.name}: expected no ignoredStaleLeases on CLI dry-run`);
      assert.equal(disp?.status, 'skipped_leased', `${sc.name}: expected main dispatch skipped_leased`);
      assert.equal(disp?.reason, `leased_on_github:${sc.leaseUnit}`, `${sc.name}: expected leased_on_github reason on dispatch`);
      assert.equal(disp?.ignoredStaleLeases, undefined, `${sc.name}: expected no ignoredStaleLeases on dispatch`);
      assert.equal(staleSlackCount, 0, `${sc.name}: expected 0 Slack alerts`);
      assert.equal(Object.hasOwn(kv, kvKey), false, `${sc.name}: expected no alert KV entry`);
    }
  }
});

test('Issue #478 AC-Neg-2: same cross-stage stale lease anomaly does not double-alert across evaluateStaleCrossStageLeases and evaluateStallAndOccupancyAlerts', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-478-dedup-');
  const guardMod = await loadStaleLeaseGuard();
  const { reapExpiredOccupancyWithAlerts } = await import('../src/shared/db/occupancy-alerts.mjs');

  // Preserve all scheduling and alert exports on stale-lease-guard.mjs
  for (const name of [
    'STALE_LEASE_ALERT_GRACE_MS',
    'STALE_LEASE_ALERT_KV',
    'resolveLeaseNonce',
    'classifyLeaseForSubscription',
    'shouldIgnoreStaleLease',
    'evaluateStaleCrossStageLeases',
  ]) {
    assert.ok(name in guardMod, `stale-lease-guard.mjs must keep export ${name}`);
  }

  const workerSub = makeWorkerPoolSub();
  const judgeSub = makeJudgeSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerSub, judgeSub, controlSub],
  });
  setChannelSecret('acct-ctrl-454', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const slackPosts = [];
  const execFn = async (_bin, args) => ({
    stdout: JSON.stringify({ conversationId: `conv-j-${args.length}` }),
    stderr: '',
  });
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });
  const fetchFn = async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (String(url).endsWith('/chat.postMessage')) {
      slackPosts.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, channel: body.channel || 'C_CTRL_454', ts: `2500.0${slackPosts.length}` }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  // Sub-case A: #47850 already reaped into expired_occupancy_alerts AND has stale Worker-A lease on stage:judge
  seedIssue(db, { number: 47850, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(judgeSub.id, SCOPE_KEY, 47850, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  db.upsertRepoEvents(SCOPE_KEY, 47850, [
    makeLeaseComment({
      eventUid: 'c47850',
      number: 47850,
      slot: 'default',
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'n-dedup-47850',
      acquiredAtMs: T0,
      expiresAtMs: T0 + 90 * 60_000,
      createdAtMs: T0,
    }),
  ]);
  db.acquireOccupancy({
    memberId: 'worker-a',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 47850,
    slot: 'default',
    conversationId: 'conv-w-47850',
    deliveryId: 'deliv-47850',
    unit: 'Worker-A',
    ttlMs: 60_000,
    nowMs: T0,
  });
  reapExpiredOccupancyWithAlerts(db.conn, T0 + 61_000, { scopeKey: SCOPE_KEY });

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 61_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 181_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 241_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });

  const alerts47850 = slackPosts.filter((p) => {
    const text = String(p.text || '');
    return text.includes('47850') && /停滞预警|占用超时|跨阶段遗留租约/.test(text);
  });
  assert.equal(
    alerts47850.length,
    1,
    `expected exactly 1 unified alert for #47850 cross-stage stale lease + expired occupancy (got ${alerts47850.length})`
  );
  assert.ok(String(alerts47850[0].text || '').includes('n-dedup-47850'));

  // Sub-case B: #47851 active cross-stage wake Worker-A occupancy expires while stale_cross_stage_lease is already tracked
  seedIssue(db, { number: 47851, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(judgeSub.id, SCOPE_KEY, 47851, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  db.upsertRepoEvents(SCOPE_KEY, 47851, [
    makeLeaseComment({
      eventUid: 'c47851',
      number: 47851,
      slot: 'default',
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'n-dedup-47851',
      acquiredAtMs: T0,
      expiresAtMs: T0 + 90 * 60_000,
      createdAtMs: T0,
    }),
  ]);
  db.claimDispatchEvent({
    eventKey: `wake:${workerSub.id}:${SCOPE_KEY}#47851:c47851`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    gitHost: 'github.com',
    accountId: 'default',
    repo: REPO,
    number: 47851,
    unit: 'Worker-A',
    slot: 'default',
    routeMode: 'pool',
    ruleReason: 'wake:worker:ping',
    modelRequested: 'pro',
    promptPreview: 'wake worker',
    nowMs: T0,
  });
  db.updateDispatchStatus(
    `wake:${workerSub.id}:${SCOPE_KEY}#47851:c47851`,
    'sent',
    { targetConversationId: 'conv-w-47851', deliveryId: 'deliv-47851', detail: 'sent' },
    T0
  );
  db.acquireOccupancy({
    memberId: 'worker-a',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 47851,
    slot: 'default',
    conversationId: 'conv-w-47851',
    deliveryId: 'deliv-47851',
    unit: 'Worker-A',
    ttlMs: 45 * 60_000,
    nowMs: T0,
  });

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 2 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 46 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });

  const alerts47851 = slackPosts.filter((p) => {
    const text = String(p.text || '');
    return text.includes('47851') && /停滞预警|占用超时|跨阶段遗留租约/.test(text);
  });
  assert.equal(
    alerts47851.length,
    1,
    `expected exactly 1 unified alert for #47851 cross-stage stale lease + expiring wake occupancy (got ${alerts47851.length})`
  );
  assert.ok(String(alerts47851[0].text || '').includes('n-dedup-47851'));

  // Sub-case C (Judge-5): empty-unit legacy occupancy with same memberId='worker-a' deduplicates cleanly,
  // while a different member ('worker-b' with empty unit) is NOT falsely suppressed!
  seedIssue(db, { number: 47852, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(judgeSub.id, SCOPE_KEY, 47852, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  db.upsertRepoEvents(SCOPE_KEY, 47852, [
    makeLeaseComment({
      eventUid: 'c47852',
      number: 47852,
      slot: 'default',
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'n-dedup-47852',
      acquiredAtMs: T0,
      expiresAtMs: T0 + 90 * 60_000,
      createdAtMs: T0,
    }),
  ]);
  db.claimDispatchEvent({
    eventKey: `wake:${workerSub.id}:${SCOPE_KEY}#47852:c47852`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    gitHost: 'github.com',
    accountId: 'default',
    repo: REPO,
    number: 47852,
    unit: 'Worker-A',
    slot: 'default',
    routeMode: 'pool',
    ruleReason: 'wake:worker:ping',
    modelRequested: 'pro',
    promptPreview: 'wake worker-a',
    nowMs: T0,
  });
  db.updateDispatchStatus(
    `wake:${workerSub.id}:${SCOPE_KEY}#47852:c47852`,
    'sent',
    { targetConversationId: 'conv-w-47852a', deliveryId: 'deliv-47852a', detail: 'sent' },
    T0
  );
  db.acquireOccupancy({
    memberId: 'worker-a',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 47852,
    slot: 'default',
    conversationId: 'conv-w-47852a',
    deliveryId: 'deliv-47852a',
    unit: '',
    ttlMs: 45 * 60_000,
    nowMs: T0,
  });

  // Separate issue #47853: Worker-A holds stale lease, while DIFFERENT member worker-b (empty unit) expires
  seedIssue(db, { number: 47853, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(judgeSub.id, SCOPE_KEY, 47853, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  db.upsertRepoEvents(SCOPE_KEY, 47853, [
    makeLeaseComment({
      eventUid: 'c47853',
      number: 47853,
      slot: 'default',
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'n-dedup-47853',
      acquiredAtMs: T0,
      expiresAtMs: T0 + 90 * 60_000,
      createdAtMs: T0,
    }),
  ]);
  db.claimDispatchEvent({
    eventKey: `wake:${workerSub.id}:${SCOPE_KEY}#47853:c47853`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    gitHost: 'github.com',
    accountId: 'default',
    repo: REPO,
    number: 47853,
    unit: 'Worker-B',
    slot: 'default',
    routeMode: 'pool',
    ruleReason: 'wake:worker:ping',
    modelRequested: 'pro',
    promptPreview: 'wake worker-b',
    nowMs: T0,
  });
  db.updateDispatchStatus(
    `wake:${workerSub.id}:${SCOPE_KEY}#47853:c47853`,
    'sent',
    { targetConversationId: 'conv-w-47853b', deliveryId: 'deliv-47853b', detail: 'sent' },
    T0
  );
  db.acquireOccupancy({
    memberId: 'worker-b',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 47853,
    slot: 'default',
    conversationId: 'conv-w-47853b',
    deliveryId: 'deliv-47853b',
    unit: '',
    ttlMs: 45 * 60_000,
    nowMs: T0,
  });

  for (const min of [0, 2, 46]) {
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + min * 60_000,
      execFn,
      fetchFn,
      secretsPath,
      hostAdapter,
    });
  }
  const alerts47852 = slackPosts.filter((p) => {
    const text = String(p.text || '');
    return text.includes('47852') && /停滞预警|占用超时|跨阶段遗留租约/.test(text);
  });
  assert.equal(
    alerts47852.length,
    1,
    `empty-unit worker-a occupancy must deduplicate with Worker-A stale lease (got ${alerts47852.length})`
  );
  assert.ok(String(alerts47852[0].text || '').includes('n-dedup-47852'));

  const alerts47853 = slackPosts.filter((p) => {
    const text = String(p.text || '');
    return text.includes('47853') && /停滞预警|占用超时|跨阶段遗留租约/.test(text);
  });
  assert.equal(
    alerts47853.length,
    2,
    `other member worker-b (empty unit) MUST NOT be suppressed by Worker-A stale lease (got ${alerts47853.length})`
  );
  assert.ok(alerts47853.some((p) => String(p.text || '').includes('占用超时') && String(p.text || '').includes('Worker-B')));

  // Sub-case D: evaluateStaleCrossStageLeases consumes lifecycleBySlot when matching sub slot is WAITING_EXTERNAL
  const { evaluateStaleCrossStageLeases } = guardMod;
  const { SLOT_LIFECYCLE_STATES } = await import('../src/shared/slot-lifecycle.mjs');
  const waitItem = makeItem({ number: 47854, labels: ['stage:judge', 'P1'] });
  const waitSig = extractItemSignals(
    waitItem,
    [makeLeaseComment({ eventUid: 'c47854', number: 47854, slot: 'default', unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'n-wait-47854', acquiredAtMs: T0, expiresAtMs: T0 + 90 * 60_000 })],
    T0
  );
  const waitLifecycle = new Map([
    [
      `${SCOPE_KEY}#47854:${judgeSub.id}:default:judge`,
      {
        occ: { scope_key: SCOPE_KEY, number: 47854, subscription_id: judgeSub.id, slot: 'default', member_id: 'judge' },
        state: SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL,
        reason: 'dag_dependency_waiting',
      },
    ],
  ]);
  const waitAlerts = [];
  await evaluateStaleCrossStageLeases({
    db,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    items: [waitItem],
    signalsByNumber: new Map([[47854, waitSig]]),
    subs: [workerSub, judgeSub],
    lifecycleBySlot: waitLifecycle,
    nowMs: T0 + 5 * 60_000,
    onAlert: async (p) => waitAlerts.push(p),
  });
  assert.equal(waitAlerts.length, 0, 'WAITING_EXTERNAL downstream slot in lifecycleBySlot must suppress stale lease alert');
});
