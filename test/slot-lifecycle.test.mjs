import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerPaneActions } from '../src/server/actions/pane.mjs';
import { setChannelSecret } from '../src/shared/channels/secret-store.mjs';
import { normalizeConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb, getSharedDb } from '../src/shared/db.mjs';
import { buildSpecialistRoundKey } from '../src/shared/ephemeral-specialist-state.mjs';
import { EPHEMERAL_SPECIALIST_ROUNDS_KV } from '../src/shared/ephemeral-specialist-projection.mjs';
import { githubSecretKey } from '../src/shared/github-accounts.mjs';
import { evaluateAndDispatchRepo, processDueRetries } from '../src/shared/orchestrator.mjs';
import { detectStalledActiveLeasesForItem } from '../src/shared/watchdog-liveness.mjs';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import {
  createMockHostAdapter,
  installHostEnvIsolationHooks,
} from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const REPO = 'acme/lifecycle-app';
const SCOPE_KEY = `github.com|default|${REPO}`;
const T0 = 1_798_800_000_000;
const MIN_MS = 60_000;
const LIVENESS_OBS_KV = 'lease_liveness_observations';

function makeTempEnv(t, prefix = 'gtd-slot-477-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const configPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  const prevConfig = process.env.GITHUB_TASK_DISPATCH_CONFIG;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  process.env.GITHUB_TASK_DISPATCH_CONFIG = configPath;
  closeSharedDb();
  const db = new DispatchDb(dbPath);
  t.after(() => {
    db.close();
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    if (prevConfig === undefined) delete process.env.GITHUB_TASK_DISPATCH_CONFIG;
    else process.env.GITHUB_TASK_DISPATCH_CONFIG = prevConfig;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, configPath, secretsPath, db };
}

function makeControlSub({
  repo = REPO,
  scopeKey = SCOPE_KEY,
  maxConcurrent = 1,
  withSlack = false,
  conversationId = 'conv-control-1',
} = {}) {
  return {
    id: `sub:${repo.replace('/', '__')}:control`,
    scopeKey,
    repo,
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId,
    maxConcurrent,
    model: 'pro',
    fallbackModels: [],
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue', 'pr'],
      allLabels: [],
      anyLabels: ['stage:spec', 'stage:blocked', 'stage:human-gate', 'stage:merge-queue'],
      excludeLabels: ['叫停'],
      wakeAgentIds: ['control'],
      respectLeases: false,
    },
    ...(withSlack
      ? {
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acct-ctrl',
            channelId: 'C_CTRL_LIFE',
            notifyOnEscalation: true,
          },
        }
      : {}),
  };
}

function makeWorkerSub({
  repo = REPO,
  scopeKey = SCOPE_KEY,
  routeMode = 'ephemeral',
  conversationId = '',
  maxConcurrent = 4,
  respectLeases = true,
  maxRework = undefined,
  githubAccountId = undefined,
  hostId = undefined,
} = {}) {
  return {
    id: `sub:${repo.replace('/', '__')}:worker`,
    scopeKey,
    repo,
    name: 'Worker',
    unit: 'Worker-A',
    role: 'worker',
    enabled: true,
    routeMode,
    conversationId,
    maxConcurrent,
    model: 'pro',
    fallbackModels: [],
    cooldownSec: 0,
    ...(githubAccountId ? { githubAccountId } : {}),
    ...(hostId ? { hostId } : {}),
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:work'],
      anyLabels: [],
      excludeLabels: ['stage:blocked', '叫停'],
      wakeAgentIds: ['worker'],
      allowSelfWakeMarkers: true,
      respectLeases,
      ...(maxRework !== undefined ? { maxRework } : {}),
    },
  };
}

function makeCfg({ repo = REPO, scopeKey = SCOPE_KEY, subscriptions, githubAccountId = '', githubAccounts = [] }) {
  return normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    defaultOccupancyTtlMin: 45,
    repos: [
      {
        repo,
        scopeKey,
        enabled: true,
        ...(githubAccountId ? { githubAccountId } : {}),
      },
    ],
    ...(githubAccounts.length > 0 ? { githubAccounts } : {}),
    subscriptions,
  });
}

function seedIssue(
  db,
  {
    scopeKey = SCOPE_KEY,
    repo = REPO,
    number,
    state = 'open',
    labels = ['stage:work', 'P1'],
    body = 'Spec-Rev: r3',
    updatedAtMs = T0,
    kind = 'issue',
  }
) {
  const stage = labels.find((l) => l.startsWith('stage:')) || '';
  db.upsertRepoItem(
    {
      scope_key: scopeKey,
      scopeKey,
      repo,
      number,
      kind,
      title: `Task #${number}`,
      body,
      state,
      html_url: `https://github.com/${repo}/issues/${number}`,
      labels,
      stage,
      priority: labels.find((l) => /^P[0-3]$/.test(l)) || 'P1',
      priority_rank: 1,
      updated_at_iso: new Date(updatedAtMs).toISOString(),
      updated_at_ms: updatedAtMs,
    },
    updatedAtMs
  );
  return db.getRepoItem(scopeKey, number);
}

function seedDispatchLog(
  db,
  {
    eventKey,
    subscriptionId,
    scopeKey = SCOPE_KEY,
    repo = REPO,
    number,
    unit = 'Worker-A',
    slot = 'default',
    routeMode = 'ephemeral',
    ruleReason = 'stage_enter',
    status = 'sent',
    targetConversationId = '',
    deliveryId = '',
    nextRetryAt = 0,
    retryCount = 0,
    createdAt = T0,
    updatedAt = createdAt,
  }
) {
  const gitHost = 'github.com';
  const accountId = scopeKey.split('|')[1] || 'default';
  db.claimDispatchEvent({
    eventKey,
    subscriptionId,
    scopeKey,
    gitHost,
    accountId,
    repo,
    number,
    unit,
    slot,
    routeMode,
    ruleReason,
    modelRequested: 'pro',
    promptPreview: `seed ${eventKey}`,
    nowMs: createdAt,
  });
  db.updateDispatchStatus(
    eventKey,
    status,
    {
      targetConversationId,
      deliveryId,
      nextRetryAt,
      retryCount,
      detail: `seed:${status}`,
    },
    updatedAt
  );
  return db.getDispatchByEventKey(eventKey);
}

function makeLeaseComment(payload, id = 1, createdAtIso = '') {
  const iso = createdAtIso || payload.acquiredAt || new Date(T0).toISOString();
  return {
    event_uid: `comment:${id}`,
    event_type: 'comment',
    author_login: 'octocat',
    body: `<!-- factory:lease ${JSON.stringify(payload)} -->\n【${payload.unit}】租约`,
    created_at_iso: iso,
    created_at_ms: Date.parse(iso) || T0,
  };
}

function createSlackCapture() {
  const posts = [];
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (u.endsWith('/chat.postMessage')) {
      posts.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          channel: body.channel || 'C_CTRL_LIFE',
          ts: `4000.0${posts.length}`,
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  return { posts, fetchFn };
}

function createRecordingExec(prefix = 'conv-mock') {
  const calls = [];
  const execFn = async (bin, args) => {
    calls.push({ bin: path.basename(String(bin || '')), args: [...args] });
    if (Array.isArray(args) && args.includes('new-conversation')) {
      return {
        stdout: JSON.stringify({ conversationId: `${prefix}-${calls.length}` }),
        stderr: '',
      };
    }
    return { stdout: 'ok', stderr: '' };
  };
  return { calls, execFn };
}

function writeAntigravityTranscript(convId, mtimeMs) {
  const transcriptPath = path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'brain',
    convId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, '{"event":"running_test"}\n', 'utf8');
  const dt = new Date(mtimeMs);
  fs.utimesSync(transcriptPath, dt, dt);
  return transcriptPath;
}

test('Issue #477 AC-1a: Control dispatches stage:blocked and stage:human-gate with trackOccupancy=false and no role_busy (1/1) starvation', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const controlSub = makeControlSub({ maxConcurrent: 1 });
  const cfg = makeCfg({ subscriptions: [controlSub] });
  const { execFn } = createRecordingExec('conv-ctrl');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  seedIssue(db, { number: 101, labels: ['stage:blocked', 'P1'], updatedAtMs: T0 });
  seedIssue(db, { number: 102, labels: ['stage:human-gate', 'P1'], updatedAtMs: T0 + 1000 });

  const res = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
  });

  const ctrlDispatches = res.dispatched.filter((d) => d.subscriptionId === controlSub.id);
  assert.equal(ctrlDispatches.length, 2, 'Both #101 and #102 must dispatch Control');
  assert.deepEqual(
    ctrlDispatches.map((d) => d.status),
    ['sent', 'sent'],
    `Control must not starve with role_busy (1/1); got ${JSON.stringify(ctrlDispatches.map((d) => ({ number: d.number, status: d.status, reason: d.reason })))}`
  );
  assert.equal(
    db.listActiveOccupancy({ scopeKey: SCOPE_KEY, subscriptionId: controlSub.id, nowMs: T0 }).length,
    0,
    'Control dispatch for stage:blocked/stage:human-gate must use trackOccupancy=false'
  );
});

test('Issue #477 AC-1b: handleReworkCircuitBreak does not duplicate Control dispatch on the next tick', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const repo = 'acme/cb-ctrl-dedup';
  const scopeKey = `github.com|gh-work|${repo}`;
  const accountId = 'gh-work';
  setChannelSecret(githubSecretKey(accountId), { token: 'mock-scoped-token-val' }, secretsPath);

  const controlSub = makeControlSub({ repo, scopeKey, maxConcurrent: 1 });
  const workerSub = makeWorkerSub({ repo, scopeKey, maxRework: 1, githubAccountId: accountId });
  const cfg = makeCfg({
    repo,
    scopeKey,
    githubAccountId: accountId,
    githubAccounts: [
      { id: accountId, label: 'work', source: 'token', host: 'github.com', login: 'bot-worker', tokenMask: 'ghp_***' },
    ],
    subscriptions: [controlSub, workerSub],
  });

  let hostCalls = 0;
  const execFn = async (bin, args) => {
    const name = path.basename(String(bin || ''));
    if (name === 'gh' || String(bin).endsWith('/gh')) {
      if (args.includes('/user') || args.includes('user')) {
        return { stdout: JSON.stringify({ login: 'bot-worker', name: 'Bot' }), stderr: '' };
      }
      return { stdout: JSON.stringify({ id: 7001, user: { login: 'bot-worker' } }), stderr: '' };
    }
    hostCalls += 1;
    if (args.includes('new-conversation')) {
      return { stdout: JSON.stringify({ conversationId: `conv-cb-${hostCalls}` }), stderr: '' };
    }
    return { stdout: 'ok', stderr: '' };
  };

  for (let epoch = 1; epoch <= 2; epoch += 1) {
    const ts = T0 + epoch * 10_000;
    seedIssue(db, { scopeKey, repo, number: 42, labels: ['stage:work', 'P1'], updatedAtMs: ts });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: ts, execFn, secretsPath });
    seedIssue(db, { scopeKey, repo, number: 42, labels: ['stage:judge', 'P1'], updatedAtMs: ts + 5_000 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: ts + 5_000, execFn, secretsPath });
  }

  seedIssue(db, { scopeKey, repo, number: 42, labels: ['stage:work', 'P1'], updatedAtMs: T0 + 30_000 });
  const breakTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 30_000,
    execFn,
    secretsPath,
  });
  assert.equal(breakTick.circuitBreaks.length, 1);

  const nextTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 40_000,
    execFn,
    secretsPath,
  });
  const repeatControl = nextTick.dispatched.filter((d) => d.subscriptionId === controlSub.id);
  assert.equal(
    repeatControl.length,
    0,
    `Next tick after handleReworkCircuitBreak must not re-dispatch Control; got ${JSON.stringify(repeatControl)}`
  );
  assert.equal(
    db.listActiveOccupancy({ scopeKey, subscriptionId: controlSub.id, nowMs: T0 + 40_000 }).length,
    0
  );
});

test('Issue #477 AC-2 / Boundary-1: wake after >45m sleep releases closed and waiting occupancies before reapExpiredOccupancy runs', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const controlSub = makeControlSub({ withSlack: true });
  const workerSub = makeWorkerSub();
  const cfg = makeCfg({ subscriptions: [controlSub, workerSub] });
  setChannelSecret('slack:acct-ctrl', { botToken: 'mock-slack-bot-token' }, secretsPath);
  const slack = createSlackCapture();
  const { execFn } = createRecordingExec('conv-sleep');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  seedIssue(db, { number: 201, state: 'closed', labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  seedIssue(db, { number: 202, state: 'open', labels: ['stage:blocked', 'P1'], updatedAtMs: T0 });
  seedIssue(db, { number: 203, state: 'open', labels: ['stage:work', 'P1'], updatedAtMs: T0 });

  for (const num of [201, 202, 203]) {
    db.acquireOccupancy({
      memberId: `ephemeral:${workerSub.id}`,
      subscriptionId: workerSub.id,
      scopeKey: SCOPE_KEY,
      repo: REPO,
      number: num,
      slot: 'default',
      conversationId: `conv-sleep-${num}`,
      unit: 'Worker-A',
      ttlMs: 45 * MIN_MS,
      nowMs: T0,
    });
  }
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 203, 'stage_rule', { isActive: true, epoch: 1 }, T0);

  const wakeMs = T0 + 50 * MIN_MS;
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: wakeMs,
    execFn,
    fetchFn: slack.fetchFn,
    secretsPath,
    hostAdapter,
  });

  const expiredTexts = slack.posts.map((p) => String(p.text || ''));
  const pendingAlerts = db.peekExpiredOccupancyAlerts(SCOPE_KEY);
  const combinedNumbers = [
    ...expiredTexts.flatMap((txt) => (txt.includes('占用超时') ? [201, 202, 203].filter((n) => txt.includes(`#${n}`)) : [])),
    ...pendingAlerts.map((a) => Number(a.number)),
  ];

  assert.equal(combinedNumbers.includes(201), false, 'Closed task #201 must not emit expired_occ after sleep');
  assert.equal(combinedNumbers.includes(202), false, 'Waiting task #202 (stage:blocked) must not emit expired_occ after sleep');
  assert.equal(combinedNumbers.includes(203), true, 'Active expired task #203 must emit expired_occ after sleep');
});

test('Issue #477 AC-3a: persistent cleanup releases residual occupancy (prevActive=false) and stale queued_busy across off-stage, closed, waiting, and DAG-blocked tasks', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerSub();
  const cfg = makeCfg({ subscriptions: [workerSub] });
  const { execFn } = createRecordingExec('conv-clean');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  seedIssue(db, { number: 399, state: 'open', labels: ['stage:work', 'P1'] });
  seedIssue(db, { number: 301, state: 'open', labels: ['stage:judge', 'P1'] });
  seedIssue(db, { number: 302, state: 'open', labels: ['stage:work', 'P1'] });
  seedIssue(db, { number: 303, state: 'closed', labels: ['stage:work', 'P1'] });
  seedIssue(db, { number: 304, state: 'open', labels: ['stage:human-gate', 'P1'] });
  seedIssue(db, { number: 305, state: 'open', labels: ['stage:done', 'P1'] });

  db.replaceIssueDependencies(SCOPE_KEY, 302, [
    { repo: REPO, number: 399, state: 'open', stage: 'stage:work', title: 'Blocker' },
  ], T0);

  for (const num of [301, 302, 303, 304, 305]) {
    db.acquireOccupancy({
      memberId: `ephemeral:${workerSub.id}`,
      subscriptionId: workerSub.id,
      scopeKey: SCOPE_KEY,
      repo: REPO,
      number: num,
      slot: 'default',
      conversationId: `conv-residual-${num}`,
      unit: 'Worker-A',
      ttlMs: 45 * MIN_MS,
      nowMs: T0,
    });
  }

  for (const num of [301, 303, 304, 305]) {
    seedDispatchLog(db, {
      eventKey: `wake:${workerSub.id}:${SCOPE_KEY}#${num}:manual:q1`,
      subscriptionId: workerSub.id,
      number: num,
      ruleReason: 'wake:worker:rework',
      status: 'queued_busy',
      createdAt: T0 - MIN_MS,
    });
  }

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
  });

  for (const num of [301, 302, 303, 304, 305]) {
    assert.equal(
      db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: num, nowMs: T0 }).length,
      0,
      `Residual occupancy on #${num} (prevActive=false) must be released`
    );
  }
  for (const num of [301, 303, 304, 305]) {
    const row = db.getDispatchByEventKey(`wake:${workerSub.id}:${SCOPE_KEY}#${num}:manual:q1`);
    assert.notEqual(
      row?.status,
      'queued_busy',
      `Stale queued_busy row on #${num} must be cleared`
    );
  }
  assert.equal(db.peekExpiredOccupancyAlerts(SCOPE_KEY).length, 0);
});

test('Issue #477 AC-3b / Reverse-3: queued_busy does not shadow lease_expired or session_dead watchdog detection', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerSub({ maxConcurrent: 2, respectLeases: true });
  const cfg = makeCfg({ subscriptions: [workerSub] });
  const { execFn } = createRecordingExec('conv-wd-rec');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  // #401: expired lease + queued_busy
  seedIssue(db, { number: 401, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 10 * MIN_MS });
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 401, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 10 * MIN_MS);
  db.upsertRepoEvents(SCOPE_KEY, 401, [
    makeLeaseComment(
      {
        issue: 401,
        slot: 'default',
        unit: 'Worker-A',
        nonce: 'exp-n401',
        acquiredAt: new Date(T0 - 50 * MIN_MS).toISOString(),
        expiresAt: new Date(T0 - 5 * MIN_MS).toISOString(),
        status: 'active',
      },
      4011
    ),
  ]);
  seedDispatchLog(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#401:queued-slot-b`,
    subscriptionId: workerSub.id,
    number: 401,
    slot: 'slot-b',
    ruleReason: 'queued_retry',
    status: 'queued_busy',
    createdAt: T0 - 5 * MIN_MS,
  });

  // #402: active lease + dead session + queued_busy
  seedIssue(db, { number: 402, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 10 * MIN_MS });
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 402, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 10 * MIN_MS);
  seedDispatchLog(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#402:e1`,
    subscriptionId: workerSub.id,
    number: 402,
    slot: 'default',
    routeMode: 'ephemeral',
    status: 'sent',
    targetConversationId: 'conv-dead-402',
    createdAt: T0 - 10 * MIN_MS,
  });
  db.upsertRepoEvents(SCOPE_KEY, 402, [
    makeLeaseComment(
      {
        issue: 402,
        slot: 'default',
        unit: 'Worker-A',
        nonce: 'dead-n402',
        acquiredAt: new Date(T0 - 10 * MIN_MS).toISOString(),
        expiresAt: new Date(T0 + 40 * MIN_MS).toISOString(),
        status: 'active',
      },
      4021
    ),
  ]);
  seedDispatchLog(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#402:queued-slot-b`,
    subscriptionId: workerSub.id,
    number: 402,
    slot: 'slot-b',
    ruleReason: 'queued_retry',
    status: 'queued_busy',
    createdAt: T0 - 5 * MIN_MS,
  });

  const res = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-dead-402', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 4 * MIN_MS).toISOString() },
    ],
  });

  assert.ok(
    res.watchdog.some((w) => w.number === 401 && w.watchdogReason === 'lease_expired'),
    `queued_busy must not shadow lease_expired watchdog on #401; got ${JSON.stringify(res.watchdog)}`
  );
  assert.ok(
    res.watchdog.some((w) => w.number === 402 && w.watchdogReason === 'session_dead'),
    `queued_busy must not shadow session_dead watchdog on #402; got ${JSON.stringify(res.watchdog)}`
  );
});

test('Issue #477 AC-3c / Reverse-4: processDueRetries enforces matchesLabelCompoundRule, circuit_break_blocked, and shouldDeferCandidateBySpecialist', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerSub();
  const judgeSub = {
    id: `sub:${REPO.replace('/', '__')}:judge`,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    enabled: true,
    routeMode: 'ephemeral',
    maxConcurrent: 2,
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
  const challengerSub = {
    id: `sub:${REPO.replace('/', '__')}:challenger`,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    name: 'Challenger',
    unit: 'Challenger',
    role: 'custom',
    enabled: true,
    routeMode: 'ephemeral',
    lifecycle: 'ephemeral',
    specialist: { readOnly: true, triggerStage: 'stage:judge', cleanupPolicy: 'archive', maxRounds: 2, builtinTemplate: 'challenger' },
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:judge'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      respectLeases: false,
    },
  };
  const cfg = makeCfg({ subscriptions: [workerSub, judgeSub, challengerSub] });
  const { calls, execFn } = createRecordingExec('conv-retry');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  seedIssue(db, { number: 501, labels: ['stage:blocked', 'P1'] });
  seedIssue(db, { number: 502, labels: ['stage:done', 'P1'] });
  seedIssue(db, { number: 503, labels: ['stage:work', 'P1'] });
  seedIssue(db, { number: 504, labels: ['stage:judge', 'P1'] });

  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 503, 'circuit_break_blocked', { isActive: true, epoch: 5 }, T0 - MIN_MS);
  const headSha = 'a'.repeat(40);
  const roundKey = buildSpecialistRoundKey(SCOPE_KEY, 504, challengerSub.id, headSha);
  db.setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {
    [roundKey]: {
      scopeKey: SCOPE_KEY,
      issueNumber: 504,
      subscriptionId: challengerSub.id,
      headSha,
      status: 'in_flight',
      deadlineMs: T0 + 10 * MIN_MS,
    },
  }, T0);

  for (const [num, sub] of [[501, workerSub], [502, workerSub], [503, workerSub], [504, judgeSub]]) {
    seedDispatchLog(db, {
      eventKey: `retry:${sub.id}:${SCOPE_KEY}#${num}:e1`,
      subscriptionId: sub.id,
      number: num,
      ruleReason: 'stage_enter',
      status: 'failed',
      retryCount: 1,
      nextRetryAt: T0 - 1000,
      createdAt: T0 - 2 * MIN_MS,
    });
  }

  const results = await processDueRetries(db, cfg, { nowMs: T0, execFn, secretsPath, hostAdapter });
  assert.equal(
    calls.length,
    0,
    `processDueRetries must not dispatch blocked/done/circuit-broken/deferred retries; got ${JSON.stringify(results.map((r) => ({ number: r.number, status: r.status })))}`
  );
  assert.equal(results.length, 0);
});

test('Issue #477 AC-4a: no-lease Antigravity HARD_INACTIVE (>2m) and SOFT_IDLE (>10m, no transcript) release silently without watchdog retry or expired alert', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerSub();
  const cfg = makeCfg({ subscriptions: [workerSub] });
  const { execFn } = createRecordingExec('conv-fin');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  seedIssue(db, { number: 601, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 15 * MIN_MS });
  seedIssue(db, { number: 602, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 15 * MIN_MS });
  for (const [num, convId] of [[601, 'conv-hard-601'], [602, 'conv-soft-602']]) {
    db.setLabelEpoch(workerSub.id, SCOPE_KEY, num, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 15 * MIN_MS);
    seedDispatchLog(db, {
      eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#${num}:e1`,
      subscriptionId: workerSub.id,
      number: num,
      status: 'sent',
      targetConversationId: convId,
      createdAt: T0 - 15 * MIN_MS,
    });
    db.acquireOccupancy({
      memberId: `ephemeral:${workerSub.id}`,
      subscriptionId: workerSub.id,
      scopeKey: SCOPE_KEY,
      repo: REPO,
      number: num,
      slot: 'default',
      conversationId: convId,
      unit: 'Worker-A',
      ttlMs: 45 * MIN_MS,
      nowMs: T0 - 15 * MIN_MS,
    });
  }
  writeAntigravityTranscript('conv-soft-602', T0 - 12 * MIN_MS);

  const res = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-hard-601', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 3 * MIN_MS).toISOString() },
      { id: 'conv-soft-602', runState: 'RUN_STATE_IDLE', updateTime: new Date(T0 - 11 * MIN_MS).toISOString() },
    ],
  });

  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 601, nowMs: T0 }).length, 0, 'HARD_INACTIVE >2m must silently release');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 602, nowMs: T0 }).length, 0, 'SOFT_IDLE >10m without transcript must silently release');
  assert.equal(res.watchdog.filter((w) => w.number === 601 || w.number === 602).length, 0, 'FINISHED_IDLE must not trigger watchdog');
  assert.equal(db.peekExpiredOccupancyAlerts(SCOPE_KEY).length, 0, 'FINISHED_IDLE must not write expired_occupancy_alerts');
});

test('Issue #477 Reverse-1 (#466 guard): Antigravity RUN_STATE_IDLE at 4m keeps occupancy, and fresh transcript keeps >10m IDLE occupied', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerSub();
  const cfg = makeCfg({ subscriptions: [workerSub] });
  const { execFn } = createRecordingExec('conv-keep');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  seedIssue(db, { number: 603, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 15 * MIN_MS });
  seedIssue(db, { number: 606, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 15 * MIN_MS });
  for (const [num, convId, ageMin] of [[603, 'conv-idle4m-603', 4], [606, 'conv-idle-tx-606', 15]]) {
    db.setLabelEpoch(workerSub.id, SCOPE_KEY, num, 'stage_rule', { isActive: true, epoch: 1 }, T0 - ageMin * MIN_MS);
    seedDispatchLog(db, {
      eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#${num}:e1`,
      subscriptionId: workerSub.id,
      number: num,
      status: 'sent',
      targetConversationId: convId,
      createdAt: T0 - ageMin * MIN_MS,
    });
    db.acquireOccupancy({
      memberId: `ephemeral:${workerSub.id}`,
      subscriptionId: workerSub.id,
      scopeKey: SCOPE_KEY,
      repo: REPO,
      number: num,
      slot: 'default',
      conversationId: convId,
      unit: 'Worker-A',
      ttlMs: 45 * MIN_MS,
      nowMs: T0 - ageMin * MIN_MS,
    });
  }
  writeAntigravityTranscript('conv-idle-tx-606', T0 - 2 * MIN_MS);

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-idle4m-603', runState: 'RUN_STATE_IDLE', updateTime: new Date(T0 - 4 * MIN_MS).toISOString() },
      { id: 'conv-idle-tx-606', runState: 'RUN_STATE_IDLE', updateTime: new Date(T0 - 11 * MIN_MS).toISOString() },
    ],
  });

  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 603, nowMs: T0 }).length, 1, 'RUN_STATE_IDLE at 4m must NOT release (#466)');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 606, nowMs: T0 }).length, 1, 'Fresh transcript.jsonl activity must keep >10m IDLE occupied');
});

test('Issue #477 Boundary-2: Codex/DSH unknown liveness releases WAITING_EXTERNAL from GitHub state and rejects cross-host convById mismatch', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerSub();
  const cfg = makeCfg({ subscriptions: [workerSub] });
  const { execFn } = createRecordingExec('conv-xhost');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  // #604: Codex occupancy on stage:blocked with empty convById -> WAITING_EXTERNAL -> release
  seedIssue(db, { number: 604, labels: ['stage:blocked', 'P1'] });
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 604,
    slot: 'default',
    conversationId: 'codex-thread-604',
    targetHostId: 'codex',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0 - 5 * MIN_MS,
  });

  // #605: Codex occupancy on active stage:work with colliding ID in Antigravity convById -> MUST stay WORKING
  seedIssue(db, { number: 605, labels: ['stage:work', 'P1'] });
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 605, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 10 * MIN_MS);
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 605,
    slot: 'default',
    conversationId: 'shared-id-605',
    targetHostId: 'codex',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0 - 10 * MIN_MS,
  });

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'shared-id-605', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 10 * MIN_MS).toISOString() },
    ],
  });

  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 604, nowMs: T0 }).length, 0, 'Codex unknown liveness on stage:blocked must release via GitHub state');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 605, nowMs: T0 }).length, 1, 'Antigravity Sidecar must not release Codex occupancy via cross-host convById match');
});

test('Issue #477 Boundary-3a: short-lived session ending between ticks (lastBusyAt=0, empty updateTime) anchors episodeInactiveAt before firing stalled', async (t) => {
  const { db } = makeTempEnv(t);
  const workerSub = makeWorkerSub();
  const item = seedIssue(db, { number: 610, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 5 * MIN_MS });
  const dispatchedAtMs = T0 - 5 * MIN_MS;
  seedDispatchLog(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#610:e1`,
    subscriptionId: workerSub.id,
    number: 610,
    routeMode: 'ephemeral',
    status: 'sent',
    targetConversationId: 'conv-short-610',
    createdAt: dispatchedAtMs,
  });
  const lease = {
    issue: 610,
    slot: 'default',
    unit: 'Worker-A',
    nonce: 'short-n610',
    acquiredAt: new Date(dispatchedAtMs).toISOString(),
    expiresAt: new Date(T0 + 40 * MIN_MS).toISOString(),
    status: 'active',
  };
  const observations = {};
  const convById = new Map([['conv-short-610', { id: 'conv-short-610', runState: 'RUN_STATE_ERROR', updateTime: '' }]]);
  const hostAdapter = createMockHostAdapter({ id: 'antigravity' });

  const first = detectStalledActiveLeasesForItem(
    db, workerSub, item, { activeLeases: { default: lease } }, [], [item], convById, observations,
    { nowMs: T0, hostAdapter }
  );
  assert.equal(first.length, 0, 'First sighting with empty updateTime and lastBusyAt=0 must anchor episodeInactiveAt instead of firing immediately');
  const recordedKey = Object.keys(observations).find((k) => k.startsWith('conv-short-610:'));
  assert.ok(recordedKey, 'Must persist observation entry even when lastBusyAt=0 and updateTime is empty');
  assert.equal(observations[recordedKey].firstInactiveAt, T0, 'episodeInactiveAt must anchor to T0');

  const second = detectStalledActiveLeasesForItem(
    db, workerSub, item, { activeLeases: { default: lease } }, [], [item], convById, observations,
    { nowMs: T0 + 2 * MIN_MS, hostAdapter }
  );
  assert.equal(second.length, 1, 'After 2m grace from anchored episodeInactiveAt, session must report stalled');
});

test('Issue #477 Boundary-3b & AC-4: per-role bound window uses distinct non-nonce obsKey per occupancy round and detects per-role stalled leases', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const perRoleSub = makeWorkerSub({ routeMode: 'per-role', conversationId: 'conv-bound-pr' });
  const cfg = makeCfg({ subscriptions: [perRoleSub] });
  const { execFn } = createRecordingExec('conv-pr');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  const acq1 = T0 - 20 * MIN_MS;
  seedIssue(db, { number: 611, labels: ['stage:work', 'P1'], updatedAtMs: acq1 });
  db.setLabelEpoch(perRoleSub.id, SCOPE_KEY, 611, 'stage_rule', { isActive: true, epoch: 1 }, acq1);
  seedDispatchLog(db, {
    eventKey: `rule:${perRoleSub.id}:${SCOPE_KEY}#611:e1`,
    subscriptionId: perRoleSub.id,
    number: 611,
    routeMode: 'per-role',
    status: 'sent',
    targetConversationId: 'conv-bound-pr',
    createdAt: acq1,
  });
  db.acquireOccupancy({
    memberId: perRoleSub.id,
    subscriptionId: perRoleSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 611,
    slot: 'default',
    conversationId: 'conv-bound-pr',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: acq1,
  });

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-bound-pr', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 15 * MIN_MS).toISOString() },
    ],
  });
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 611, nowMs: T0 }).length, 0, 'Round 1 no-nonce per-role occupancy must release after HARD_INACTIVE >2m');

  const acq2 = T0 + 30_000;
  db.acquireOccupancy({
    memberId: perRoleSub.id,
    subscriptionId: perRoleSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 611,
    slot: 'default',
    conversationId: 'conv-bound-pr',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: acq2,
  });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + MIN_MS,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-bound-pr', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 15 * MIN_MS).toISOString() },
    ],
  });
  assert.equal(
    db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 611, nowMs: T0 + MIN_MS }).length,
    1,
    'Round 2 no-nonce occupancy (30s old) must not inherit Round 1 obsKey and release prematurely'
  );
  const obs = db.getKv(LIVENESS_OBS_KV, {});
  const key1 = `conv-bound-pr:occ:${perRoleSub.id}:611:default:${acq1}`;
  const key2 = `conv-bound-pr:occ:${perRoleSub.id}:611:default:${acq2}`;
  assert.ok(obs[key1] || obs[key2], `Expected non-nonce obsKey format ${key1} / ${key2}; got ${JSON.stringify(Object.keys(obs || {}))}`);
  assert.notEqual(key1, key2);

  // Also verify detectStalledActiveLeasesForItem no longer restricts lookup to route_mode='ephemeral'
  const item620 = seedIssue(db, { number: 620, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 5 * MIN_MS });
  seedDispatchLog(db, {
    eventKey: `rule:${perRoleSub.id}:${SCOPE_KEY}#620:e1`,
    subscriptionId: perRoleSub.id,
    number: 620,
    routeMode: 'per-role',
    status: 'sent',
    targetConversationId: 'conv-per-role-620',
    createdAt: T0 - 5 * MIN_MS,
  });
  const lease620 = {
    issue: 620,
    slot: 'default',
    unit: 'Worker-A',
    nonce: 'pr-n620',
    acquiredAt: new Date(T0 - 5 * MIN_MS).toISOString(),
    expiresAt: new Date(T0 + 40 * MIN_MS).toISOString(),
    status: 'active',
  };
  const stalledPr = detectStalledActiveLeasesForItem(
    db,
    perRoleSub,
    item620,
    { activeLeases: { default: lease620 } },
    [],
    [item620],
    new Map([['conv-per-role-620', { id: 'conv-per-role-620', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 4 * MIN_MS).toISOString() }]]),
    {},
    { nowMs: T0, hostAdapter }
  );
  assert.equal(stalledPr.length, 1, 'per-role dispatch_log must be visible to watchdog-liveness lookup');
});

test('Issue #477 AC-5: local pane ui_complete_pending_dispatch writes back delivery_id and conversation_id without deleting occupancy on sent', async (t) => {
  const { dir, configPath } = makeTempEnv(t);
  const workerSub = makeWorkerSub({ routeMode: 'per-role', conversationId: 'conv-pane-701' });
  const cfg = makeCfg({ subscriptions: [workerSub] });
  saveConfig(cfg, configPath);

  const sharedDb = getSharedDb();
  const createdAt = T0;
  seedIssue(sharedDb, { number: 701, labels: ['stage:work', 'P1'], updatedAtMs: createdAt });
  const evKey = `rule:${workerSub.id}:${SCOPE_KEY}#701:e1`;
  seedDispatchLog(sharedDb, {
    eventKey: evKey,
    subscriptionId: workerSub.id,
    number: 701,
    routeMode: 'per-role',
    status: 'pending_pane',
    targetConversationId: 'conv-pane-701',
    createdAt,
  });
  sharedDb.acquireOccupancy({
    memberId: workerSub.id,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 701,
    slot: 'default',
    conversationId: '',
    deliveryId: '',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: createdAt,
  });

  const handlers = new Map();
  registerPaneActions((name, _def, fn) => handlers.set(name, fn), {
    hostAdapter: createMockHostAdapter({
      id: 'claude-code',
      capabilities: { dispatchTransport: 'pull-only' },
    }),
    stateRuntime: {
      resolveCallConversationIdentity: () => ({ convId: 'conv-pane-701', source: 'test' }),
      detectWorkspaceContext: async () => ({ repo: REPO, localPath: dir }),
      registerPullOnlyPaneOwner: () => REPO,
    },
  });

  const claimRes = await handlers.get('ui_claim_pending_dispatch')({ scopeKey: SCOPE_KEY, repo: REPO }, {});
  const claimBody = JSON.parse(claimRes.content[0].text);
  assert.equal(claimBody.ok, true);
  assert.equal(claimBody.dispatches.length, 1);
  const deliveryId = claimBody.dispatches[0].deliveryId;
  assert.ok(deliveryId, 'claim must assign a pane deliveryId');

  const completeRes = await handlers.get('ui_complete_pending_dispatch')(
    { eventKey: evKey, deliveryId, status: 'sent', success: true },
    {}
  );
  const completeBody = JSON.parse(completeRes.content[0].text);
  assert.equal(completeBody.ok, true);
  assert.equal(completeBody.status, 'sent');

  const occs = sharedDb.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 701, nowMs: createdAt + 1000 });
  assert.equal(occs.length, 1, 'sent ACK must NOT delete worker_occupancy');
  assert.equal(occs[0].delivery_id, deliveryId, 'local pane ack must write delivery_id back to worker_occupancy');
  assert.equal(occs[0].conversation_id, 'conv-pane-701', 'local pane ack must write conversation_id back to worker_occupancy');
});

test('Issue #477 module & line-budget contract: slot-lifecycle.mjs exports required API and hot-zone files stay within limits', async () => {
  const slotLifecyclePath = path.join(PROJECT_ROOT, 'src/shared/slot-lifecycle.mjs');
  assert.equal(fs.existsSync(slotLifecyclePath), true, 'src/shared/slot-lifecycle.mjs must exist');
  const mod = await import('../src/shared/slot-lifecycle.mjs');
  assert.equal(typeof mod.classifySlotLifecycle, 'function', 'must export classifySlotLifecycle');
  assert.equal(typeof mod.reconcileSlotLifecycle, 'function', 'must export reconcileSlotLifecycle');

  const budgets = [
    ['src/shared/slot-lifecycle.mjs', 800],
    ['src/shared/orchestrator.mjs', 3510],
    ['src/shared/watchdog-liveness.mjs', 800],
    ['src/shared/db/pane-dispatch.mjs', 800],
    ['src/shared/db/occupancy-alerts.mjs', 800],
    ['src/server/actions/pane.mjs', 800],
  ];
  for (const [rel, cap] of budgets) {
    const abs = path.join(PROJECT_ROOT, rel);
    const lines = countFileLines(fs.readFileSync(abs, 'utf8'));
    assert.ok(lines <= cap, `${rel} exceeds line budget (${lines} > ${cap})`);
  }
});
