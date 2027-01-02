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
import {
  listBusyOccupancyForScope,
  silentlyReleaseOccupancyRows,
} from '../src/shared/db/occupancy-alerts.mjs';
import {
  claimPendingPaneDispatch,
  settlePendingPaneDispatch,
  syncOccupancyOnPaneAck,
} from '../src/shared/db/pane-dispatch.mjs';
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
    targetNodeId = '',
    targetHostId = '',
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
    targetNodeId,
    targetHostId,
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
  // #301 previously exited stage:work (prevActive=false, epoch=1), distinguishing historical rework from #476 epoch=0 cross-stage rework
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 301, 'stage_rule', { isActive: false, epoch: 1 }, T0 - MIN_MS);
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

test('Issue #477 Judge-1: same-slot queued_busy and expired lease arbitrate to one dispatch across ticks while distinct slots proceed independently', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerSub({ maxConcurrent: 2, respectLeases: true });
  const cfg = makeCfg({ subscriptions: [workerSub] });
  const { calls, execFn } = createRecordingExec('conv-arb');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  // Fill 2/2 slots with #11 and #12
  for (const num of [11, 12]) {
    seedIssue(db, { number: num, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 5 * MIN_MS });
    db.setLabelEpoch(workerSub.id, SCOPE_KEY, num, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 5 * MIN_MS);
    db.acquireOccupancy({
      memberId: `ephemeral:${workerSub.id}`,
      subscriptionId: workerSub.id,
      scopeKey: SCOPE_KEY,
      repo: REPO,
      number: num,
      slot: 'default',
      conversationId: `conv-busy-${num}`,
      unit: 'Worker-A',
      ttlMs: 45 * MIN_MS,
      nowMs: T0 - 5 * MIN_MS,
    });
  }

  // #10 enters stage:work while pool is full -> real queued_busy on default
  seedIssue(db, { number: 10, labels: ['stage:work', 'P1'], updatedAtMs: T0 - MIN_MS });
  const tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(tick1.dispatched.find((d) => d.number === 10)?.status, 'queued_busy');
  assert.equal(calls.length, 0);

  // Release #11 and #12, and attach an expired lease on #10's same default slot
  db.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 11 });
  db.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 12 });
  db.upsertRepoEvents(SCOPE_KEY, 10, [
    makeLeaseComment(
      {
        issue: 10,
        slot: 'default',
        unit: 'Worker-A',
        nonce: 'exp-same-10',
        acquiredAt: new Date(T0 - 50 * MIN_MS).toISOString(),
        expiresAt: new Date(T0 - MIN_MS).toISOString(),
        status: 'active',
      },
      1001
    ),
  ]);

  const tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 10_000,
    execFn,
    secretsPath,
    hostAdapter,
  });
  const sent10 = tick2.dispatched.filter((d) => d.number === 10 && d.status === 'sent');
  assert.equal(sent10.length, 1, `Same-slot queued_busy + expired lease must arbitrate to 1 dispatch; got ${JSON.stringify(tick2.dispatched)}`);
  assert.equal(calls.length, 1, 'Host must be called exactly once');

  // Next tick must not emit a duplicate recovery dispatch
  const tick3 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 20_000,
    execFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(tick3.dispatched.filter((d) => d.number === 10).length, 0);
  assert.equal(calls.length, 1, 'Subsequent tick must not fire a second dispatch');
});

test('Issue #477 Judge-2: reapExpiredOccupancy is strictly repo-scoped and paused dispatch still silently cleans off_stage occupancies', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const repoA = 'acme/repo-alpha';
  const scopeA = `github.com|default|${repoA}`;
  const repoB = 'acme/repo-beta';
  const scopeB = `github.com|default|${repoB}`;
  const subA = makeWorkerSub({ repo: repoA, scopeKey: scopeA });
  const subB = makeWorkerSub({ repo: repoB, scopeKey: scopeB });
  const ctrlB = makeControlSub({ repo: repoB, scopeKey: scopeB, withSlack: true });
  setChannelSecret('acct-ctrl', { botToken: 'mock-slack-bot-token' }, secretsPath);
  const slack = createSlackCapture();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    defaultOccupancyTtlMin: 45,
    repos: [
      { repo: repoA, scopeKey: scopeA, enabled: true },
      { repo: repoB, scopeKey: scopeB, enabled: true },
    ],
    subscriptions: [subA, subB, ctrlB],
  });
  const { execFn } = createRecordingExec('conv-xscope');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  // Seed 4 expired (50m) rows in Repo B: closed, blocked, human-gate, and active stage:work
  seedIssue(db, { scopeKey: scopeB, repo: repoB, number: 801, state: 'closed', labels: ['stage:work', 'P1'] });
  seedIssue(db, { scopeKey: scopeB, repo: repoB, number: 802, state: 'open', labels: ['stage:blocked', 'P1'] });
  seedIssue(db, { scopeKey: scopeB, repo: repoB, number: 803, state: 'open', labels: ['stage:human-gate', 'P1'] });
  seedIssue(db, { scopeKey: scopeB, repo: repoB, number: 804, state: 'open', labels: ['stage:work', 'P1'] });
  db.setLabelEpoch(subB.id, scopeB, 804, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  for (const num of [801, 802, 803, 804]) {
    db.acquireOccupancy({
      memberId: `ephemeral:${subB.id}`,
      subscriptionId: subB.id,
      scopeKey: scopeB,
      repo: repoB,
      number: num,
      slot: 'default',
      conversationId: `conv-b-${num}`,
      unit: 'Worker-A',
      ttlMs: 45 * MIN_MS,
      nowMs: T0,
    });
  }

  // Patrolling Repo A at T0 + 50m must NOT touch Repo B's rows
  const wakeMs = T0 + 50 * MIN_MS;
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: wakeMs,
    execFn,
    fetchFn: slack.fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(listBusyOccupancyForScope(db.conn, scopeB).length, 4, 'Patrolling Repo A must not reap Repo B rows');
  assert.equal(db.peekExpiredOccupancyAlerts(scopeB).length, 0);

  // Patrolling Repo B releases 801/802/803 silently and alerts ONLY 804
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[1], {
    nowMs: wakeMs,
    execFn,
    fetchFn: slack.fetchFn,
    secretsPath,
    hostAdapter,
  });
  const expiredPostsText = slack.posts
    .map((p) => String(p.text || ''))
    .filter((txt) => txt.includes('占用超时'))
    .join('\n');
  assert.equal(expiredPostsText.includes('#804'), true, 'Active #804 must emit expired_occ');
  for (const n of [801, 802, 803]) {
    assert.equal(expiredPostsText.includes(`#${n}`), false, `Non-executing #${n} must not emit expired_occ`);
  }

  // Paused dispatch (dispatchEnabled=false): prevActive=false residual moved to stage:judge releases silently
  const pausedCfg = { ...cfg, dispatchEnabled: false };
  seedIssue(db, { scopeKey: scopeA, repo: repoA, number: 805, state: 'open', labels: ['stage:judge', 'P1'] });
  db.acquireOccupancy({
    memberId: `ephemeral:${subA.id}`,
    subscriptionId: subA.id,
    scopeKey: scopeA,
    repo: repoA,
    number: 805,
    slot: 'default',
    conversationId: 'conv-paused-805',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0,
  });
  await evaluateAndDispatchRepo(db, pausedCfg, pausedCfg.repos[0], {
    nowMs: T0 + 5 * MIN_MS,
    execFn,
    fetchFn: slack.fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(listBusyOccupancyForScope(db.conn, scopeA).length, 0, 'Paused tick must still silently clean off_stage residual');
  await evaluateAndDispatchRepo(db, pausedCfg, pausedCfg.repos[0], {
    nowMs: T0 + 50 * MIN_MS,
    execFn,
    fetchFn: slack.fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(db.peekExpiredOccupancyAlerts(scopeA).length, 0);
});

test('Issue #477 Judge-3: occupancy session alignment prevents old ERROR dispatch_log from poisoning new RUNNING session or un-injected pending_pane, and detects occ-only ERROR', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerSub({ respectLeases: true });
  const cfg = makeCfg({ subscriptions: [workerSub] });
  const { calls, execFn } = createRecordingExec('conv-j3');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  // Case 3a: current occupancy points to RUNNING new session, old sent log points to ERROR -> must NOT fire session_dead
  seedIssue(db, { number: 811, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 20 * MIN_MS });
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 811, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 20 * MIN_MS);
  seedDispatchLog(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#811:e0`,
    subscriptionId: workerSub.id,
    number: 811,
    status: 'sent',
    targetConversationId: 'conv-old-err-811',
    createdAt: T0 - 20 * MIN_MS,
  });
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 811,
    slot: 'default',
    conversationId: 'conv-new-run-811',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0 - 5 * MIN_MS,
  });
  db.upsertRepoEvents(SCOPE_KEY, 811, [
    makeLeaseComment(
      {
        issue: 811,
        slot: 'default',
        unit: 'Worker-A',
        nonce: 'n811',
        acquiredAt: new Date(T0 - 5 * MIN_MS).toISOString(),
        expiresAt: new Date(T0 + 40 * MIN_MS).toISOString(),
        status: 'active',
      },
      8111
    ),
  ]);

  // Case 3b: occupancy-only ERROR session past grace with NO dispatch_log -> MUST detect session_dead
  const item812 = seedIssue(db, { number: 812, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 10 * MIN_MS });
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 812,
    slot: 'default',
    conversationId: 'conv-occ-only-err-812',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0 - 10 * MIN_MS,
  });
  const lease812 = {
    issue: 812,
    slot: 'default',
    unit: 'Worker-A',
    nonce: 'n812',
    acquiredAt: new Date(T0 - 10 * MIN_MS).toISOString(),
    expiresAt: new Date(T0 + 35 * MIN_MS).toISOString(),
    status: 'active',
  };

  // Case 3c: current round pending_pane (empty occ.conversation_id + pending_pane log) + old sent ERROR log -> must protect pending_pane occupancy
  seedIssue(db, { number: 813, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 5 * MIN_MS });
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 813, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 5 * MIN_MS);
  seedDispatchLog(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#813:e0`,
    subscriptionId: workerSub.id,
    number: 813,
    status: 'sent',
    targetConversationId: 'conv-old-err-813',
    createdAt: T0 - 20 * MIN_MS,
  });
  seedDispatchLog(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#813:e1`,
    subscriptionId: workerSub.id,
    number: 813,
    status: 'pending_pane',
    targetConversationId: '',
    createdAt: T0 - 5 * MIN_MS,
  });
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 813,
    slot: 'default',
    conversationId: '',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0 - 5 * MIN_MS,
  });

  const convList = [
    { id: 'conv-old-err-811', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 15 * MIN_MS).toISOString() },
    { id: 'conv-new-run-811', runState: 'RUN_STATE_RUNNING' },
    { id: 'conv-occ-only-err-812', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 5 * MIN_MS).toISOString() },
    { id: 'conv-old-err-813', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 15 * MIN_MS).toISOString() },
  ];

  // Put active lease + stage_rule on #812 only when directly testing detectStalledActiveLeasesForItem after tick,
  // or keep #812 in stage:judge during evaluateAndDispatchRepo for #811/#813 so #812 doesn't trigger stage_enter.
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 812, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 10 * MIN_MS);
  db.upsertRepoEvents(SCOPE_KEY, 812, [makeLeaseComment(lease812, 8121)]);

  const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: convList,
  });
  assert.equal(tick.watchdog.filter((w) => w.number === 811).length, 0, 'Active RUNNING occupancy must not trigger session_dead from old ERROR log');
  assert.equal(tick.watchdog.filter((w) => w.number === 812).length, 1, 'Occupancy-only ERROR session without dispatch_log must trigger session_dead');
  assert.equal(calls.length, 1, 'Only #812 occupancy-only ERROR must dispatch watchdog recovery');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 813, nowMs: T0 }).length, 1, 'Un-injected pending_pane occupancy must not be deleted by old round ERROR log');

  // Direct unit check on detectStalledActiveLeasesForItem for occupancy-only ERROR without any dispatch_log
  const item814 = seedIssue(db, { number: 814, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 10 * MIN_MS });
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 814,
    slot: 'default',
    conversationId: 'conv-occ-only-err-812',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0 - 10 * MIN_MS,
  });
  const stalled814 = detectStalledActiveLeasesForItem(
    db,
    workerSub,
    item814,
    { activeLeases: { default: { ...lease812, issue: 814, nonce: 'n814-direct' } } },
    [],
    [item814],
    new Map(convList.map((c) => [c.id, c])),
    {},
    { nowMs: T0, hostAdapter }
  );
  assert.equal(stalled814.length, 1, 'Occupancy-only ERROR session without dispatch_log must be detected by watchdog');
});

test('Issue #477 Judge-4: DAG unmet residual queued_busy and FINISHED_IDLE do not emit false inflight_dependency_added while active running task still alerts', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const controlSub = makeControlSub({ withSlack: true });
  const workerSub = makeWorkerSub();
  const cfg = makeCfg({ subscriptions: [controlSub, workerSub] });
  setChannelSecret('slack:acct-ctrl', { botToken: 'mock-slack-bot-token' }, secretsPath);
  const slack = createSlackCapture();
  const { execFn } = createRecordingExec('conv-dag');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  seedIssue(db, { number: 820, state: 'open', labels: ['stage:work', 'P1'] });
  // #821: prevActive=false + unmet blocked_by + residual occ + queued_busy
  seedIssue(db, { number: 821, state: 'open', labels: ['stage:work', 'P1'] });
  db.replaceIssueDependencies(SCOPE_KEY, 821, [{ repo: REPO, number: 820, state: 'open', stage: 'stage:work', title: 'Blocker' }], T0);
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 821,
    slot: 'default',
    conversationId: 'conv-dag-821',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0,
  });
  seedDispatchLog(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#821:e1`,
    subscriptionId: workerSub.id,
    number: 821,
    ruleReason: 'stage_enter',
    status: 'queued_busy',
    createdAt: T0 - MIN_MS,
  });

  // #822: prevActive=true + unmet blocked_by + FINISHED_IDLE (>2m ERROR, no lease) -> must release silently and NOT emit inflight_dependency_added
  seedIssue(db, { number: 822, state: 'open', labels: ['stage:work', 'P1'], updatedAtMs: T0 - 10 * MIN_MS });
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 822, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 10 * MIN_MS);
  db.replaceIssueDependencies(SCOPE_KEY, 822, [{ repo: REPO, number: 820, state: 'open', stage: 'stage:work', title: 'Blocker' }], T0);
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 822,
    slot: 'default',
    conversationId: 'conv-fin-822',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0 - 10 * MIN_MS,
  });

  // #823: genuinely active WORKING Worker (prevActive=true, RUNNING) with dynamically added blocker -> MUST emit inflight_dependency_added
  seedIssue(db, { number: 823, state: 'open', labels: ['stage:work', 'P1'], updatedAtMs: T0 - 5 * MIN_MS });
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 823, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 5 * MIN_MS);
  db.replaceIssueDependencies(SCOPE_KEY, 823, [{ repo: REPO, number: 820, state: 'open', stage: 'stage:work', title: 'Blocker' }], T0);
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 823,
    slot: 'default',
    conversationId: 'conv-run-823',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0 - 5 * MIN_MS,
  });

  const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    fetchFn: slack.fetchFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-fin-822', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 5 * MIN_MS).toISOString() },
      { id: 'conv-run-823', runState: 'RUN_STATE_RUNNING' },
    ],
  });

  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 821, nowMs: T0 }).length, 0);
  assert.notEqual(db.getDispatchByEventKey(`rule:${workerSub.id}:${SCOPE_KEY}#821:e1`)?.status, 'queued_busy', 'Unmet DAG queued_busy with prevActive=false must be cleared');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 822, nowMs: T0 }).length, 0);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 823, nowMs: T0 }).length, 1);

  const inflightNums = tick.dependencyAlerts.filter((a) => a.kind === 'inflight_dependency_added').map((a) => a.number);
  assert.deepEqual(inflightNums, [823], `Only genuinely running #823 should emit inflight_dependency_added; got ${JSON.stringify(inflightNums)}`);
});

test('Issue #477 Judge-5: simple matchAllOpen Worker retries are blocked on stage:blocked/stage:done while Control and cross-stage wake retries remain intact', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const simpleWorker = {
    id: `sub:${REPO.replace('/', '__')}:coder`,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    name: 'Coder',
    unit: 'Coder',
    role: 'worker',
    enabled: true,
    routeMode: 'ephemeral',
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      matchAllOpen: true,
      allLabels: [],
      anyLabels: [],
      excludeLabels: ['blocked', 'wontfix', '叫停'],
      wakeAgentIds: ['coder', 'worker'],
      respectLeases: false,
    },
  };
  const controlSub = makeControlSub();
  const cfg = makeCfg({ subscriptions: [simpleWorker, controlSub] });
  const { execFn } = createRecordingExec('conv-simple-retry');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  seedIssue(db, { number: 831, labels: ['stage:blocked', 'P1'] });
  seedIssue(db, { number: 832, labels: ['stage:done', 'P1'] });
  seedIssue(db, { number: 833, labels: ['stage:blocked', 'P1'] });
  seedIssue(db, { number: 834, labels: ['stage:judge', 'P1'] });

  seedDispatchLog(db, {
    eventKey: `rule:${simpleWorker.id}:${SCOPE_KEY}#831:e1`,
    subscriptionId: simpleWorker.id,
    number: 831,
    ruleReason: 'stage_enter',
    status: 'failed',
    retryCount: 1,
    nextRetryAt: T0 - 1000,
    createdAt: T0 - 2 * MIN_MS,
  });
  seedDispatchLog(db, {
    eventKey: `rule:${simpleWorker.id}:${SCOPE_KEY}#832:e1`,
    subscriptionId: simpleWorker.id,
    number: 832,
    ruleReason: 'stage_enter',
    status: 'failed',
    retryCount: 1,
    nextRetryAt: T0 - 1000,
    createdAt: T0 - 2 * MIN_MS,
  });
  seedDispatchLog(db, {
    eventKey: `rule:${controlSub.id}:${SCOPE_KEY}#833:e1`,
    subscriptionId: controlSub.id,
    number: 833,
    routeMode: 'per-role',
    ruleReason: 'stage_enter',
    status: 'failed',
    retryCount: 1,
    nextRetryAt: T0 - 1000,
    createdAt: T0 - 2 * MIN_MS,
  });
  seedDispatchLog(db, {
    eventKey: `wake:${simpleWorker.id}:${SCOPE_KEY}#834:comment:834:worker:rework`,
    subscriptionId: simpleWorker.id,
    number: 834,
    ruleReason: 'wake:worker:rework',
    status: 'failed',
    retryCount: 1,
    nextRetryAt: T0 - 1000,
    createdAt: T0 - 2 * MIN_MS,
  });

  const results = await processDueRetries(db, cfg, { nowMs: T0, execFn, secretsPath, hostAdapter });
  assert.equal(results.some((r) => r.number === 831), false, 'simple Worker retry on stage:blocked must be blocked');
  assert.equal(results.some((r) => r.number === 832), false, 'simple Worker retry on stage:done must be blocked');
  assert.equal(db.getDispatchByEventKey(`rule:${simpleWorker.id}:${SCOPE_KEY}#831:e1`)?.status, 'skipped');
  assert.equal(db.getDispatchByEventKey(`rule:${simpleWorker.id}:${SCOPE_KEY}#832:e1`)?.status, 'skipped');
  assert.equal(results.find((r) => r.number === 833)?.status, 'sent', 'Control retry on stage:blocked must remain allowed');
  assert.equal(results.find((r) => r.number === 834)?.status, 'sent', '#476 cross-stage wake retry in stage:judge must remain allowed');
});

test('Issue #477 Judge-6: exact 119s/120s/121s hard and 599s/600s/601s soft grace boundaries anchor consistently on first sighting', async (t) => {
  const { db } = makeTempEnv(t);
  const workerSub = makeWorkerSub();
  const hostAdapter = createMockHostAdapter({ id: 'antigravity' });

  const checkBoundary = (num, convId, runState, graceSec) => {
    const item = seedIssue(db, { number: num, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
    seedDispatchLog(db, {
      eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#${num}:e1`,
      subscriptionId: workerSub.id,
      number: num,
      status: 'sent',
      targetConversationId: convId,
      createdAt: T0,
    });
    const lease = {
      issue: num,
      slot: 'default',
      unit: 'Worker-A',
      nonce: `nb-${num}`,
      acquiredAt: new Date(T0).toISOString(),
      expiresAt: new Date(T0 + 90 * MIN_MS).toISOString(),
      status: 'active',
    };
    const convById = new Map([[convId, { id: convId, runState, updateTime: '' }]]);
    const obsAtExact = {};
    assert.equal(
      detectStalledActiveLeasesForItem(db, workerSub, item, { activeLeases: { default: lease } }, [], [item], convById, {}, { nowMs: T0 + (graceSec - 1) * 1000, hostAdapter }).length,
      0,
      `#${num} must keep at ${graceSec - 1}s`
    );
    assert.equal(
      detectStalledActiveLeasesForItem(db, workerSub, item, { activeLeases: { default: lease } }, [], [item], convById, obsAtExact, { nowMs: T0 + graceSec * 1000, hostAdapter }).length,
      0,
      `#${num} must anchor and keep at exact ${graceSec}s`
    );
    assert.equal(obsAtExact[`${convId}:nb-${num}`]?.firstInactiveAt, T0 + graceSec * 1000);
    assert.equal(
      detectStalledActiveLeasesForItem(db, workerSub, item, { activeLeases: { default: lease } }, [], [item], convById, obsAtExact, { nowMs: T0 + (graceSec + 1) * 1000, hostAdapter }).length,
      0,
      `#${num} must keep at ${graceSec + 1}s`
    );
    assert.equal(
      detectStalledActiveLeasesForItem(db, workerSub, item, { activeLeases: { default: lease } }, [], [item], convById, obsAtExact, { nowMs: T0 + graceSec * 2 * 1000, hostAdapter }).length,
      1,
      `#${num} must trigger at ${graceSec * 2}s after anchoring at ${graceSec}s`
    );
  };

  checkBoundary(841, 'conv-b-hard-841', 'RUN_STATE_ERROR', 120);
  checkBoundary(842, 'conv-b-soft-842', 'RUN_STATE_IDLE', 600);
});

test('Issue #477 Judge-7: silentlyReleaseOccupancyRows refuses to delete re-acquired rounds or concurrently updated delivery rows', (t) => {
  const { db } = makeTempEnv(t);
  const workerSub = makeWorkerSub();

  // 7a: re-acquired session with same member/scope/number/slot must NOT be deleted by stale snapshot
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 851,
    slot: 'default',
    conversationId: 'conv-round-1',
    deliveryId: 'deliv-1',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0,
  });
  const staleSnap1 = listBusyOccupancyForScope(db.conn, SCOPE_KEY).filter((r) => r.number === 851);
  assert.equal(staleSnap1.length, 1);

  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 851,
    slot: 'default',
    conversationId: 'conv-round-2',
    deliveryId: 'deliv-2',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0 + 1000,
  });
  const deleted1 = silentlyReleaseOccupancyRows(db.conn, staleSnap1);
  assert.equal(deleted1, 0, 'Stale snapshot must not delete re-acquired occupancy round');
  const after1 = listBusyOccupancyForScope(db.conn, SCOPE_KEY).filter((r) => r.number === 851);
  assert.equal(after1.length, 1);
  assert.equal(after1[0].conversation_id, 'conv-round-2');

  // 7b: concurrent delivery_id/conversation_id update on pending_pane row must NOT be deleted by pre-update snapshot
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 852,
    slot: 'default',
    conversationId: '',
    deliveryId: '',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0,
  });
  const staleSnap2 = listBusyOccupancyForScope(db.conn, SCOPE_KEY).filter((r) => r.number === 852);
  syncOccupancyOnPaneAck(
    db.conn,
    {
      status: 'sent',
      route_mode: 'ephemeral',
      subscription_id: workerSub.id,
      scope_key: SCOPE_KEY,
      number: 852,
      slot: 'default',
      created_at: T0,
      delivery_id: 'pane-deliv-852',
      target_conversation_id: 'conv-pane-852',
    },
    { conversationId: 'conv-pane-852', sessionId: 'conv-pane-852', deliveryId: 'pane-deliv-852' }
  );
  const deleted2 = silentlyReleaseOccupancyRows(db.conn, staleSnap2);
  assert.equal(deleted2, 0, 'Pre-ACK snapshot must not delete occupancy row updated by concurrent pane ACK');
  const after2 = listBusyOccupancyForScope(db.conn, SCOPE_KEY).filter((r) => r.number === 852);
  assert.equal(after2.length, 1);
  assert.equal(after2[0].delivery_id, 'pane-deliv-852');
});

test('Issue #477 Challenger-R2a: active cross-stage wake/mention occupancies on stage:judge are protected while running/pending/leased and released on FINISHED_IDLE', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerSub({ maxConcurrent: 1, respectLeases: true });
  const cfg = makeCfg({ subscriptions: [workerSub] });
  const { calls, execFn } = createRecordingExec('conv-r2-cross');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  // #901: wake:worker:followup running on stage:judge (prevActive=false, no lease) -> kept, enforces maxConcurrent=1
  seedIssue(db, { number: 901, state: 'open', labels: ['stage:judge', 'P1'], updatedAtMs: T0 - 2 * MIN_MS });
  seedDispatchLog(db, {
    eventKey: `wake:${workerSub.id}:${SCOPE_KEY}#901:comment:901:worker:followup`,
    subscriptionId: workerSub.id,
    number: 901,
    ruleReason: 'wake:worker:followup',
    status: 'sent',
    targetConversationId: 'conv-r2-fu-901',
    createdAt: T0 - 2 * MIN_MS,
  });
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 901,
    slot: 'default',
    conversationId: 'conv-r2-fu-901',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0 - 2 * MIN_MS,
  });
  // #902: new stage:work task should queue behind #901 (not over-dispatch!)
  seedIssue(db, { number: 902, state: 'open', labels: ['stage:work', 'P1'], updatedAtMs: T0 - MIN_MS });

  const tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [{ id: 'conv-r2-fu-901', runState: 'RUN_STATE_RUNNING' }],
  });
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 901, nowMs: T0 }).length, 1, 'Running cross-stage wake:worker:followup occupancy must be kept');
  assert.equal(tick1.dispatched.find((d) => d.number === 902)?.status, 'queued_busy', 'Kept cross-stage occupancy must enforce maxConcurrent=1');
  assert.equal(calls.length, 0);

  // When #901 finishes (HARD_INACTIVE > 2m, no lease) -> FINISHED_IDLE releases silently and frees slot for #902
  const tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 4 * MIN_MS,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-r2-fu-901', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 + MIN_MS).toISOString() },
    ],
  });
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 901, nowMs: T0 + 4 * MIN_MS }).length, 0, 'Finished cross-stage wake session must release as FINISHED_IDLE');
  assert.equal(tick2.watchdog.filter((w) => w.number === 901).length, 0);
  assert.equal(db.peekExpiredOccupancyAlerts(SCOPE_KEY).length, 0);
  assert.equal(tick2.dispatched.find((d) => d.number === 902)?.status, 'sent', 'Freed slot must dispatch queued #902');

  // Verify mention:@worker, epoch=0 wake:worker:rework, pending_pane wake, and leased wake are protected,
  // while epoch>0 rework and unbacked stage_enter off_stage occupancies are released.
  const multiCfg = makeCfg({ subscriptions: [makeWorkerSub({ maxConcurrent: 8, respectLeases: true })] });
  seedIssue(db, { number: 903, state: 'open', labels: ['stage:judge', 'P1'] });
  seedIssue(db, { number: 904, state: 'open', labels: ['stage:judge', 'P1'] });
  seedIssue(db, { number: 905, state: 'open', labels: ['stage:judge', 'P1'] });
  seedIssue(db, { number: 906, state: 'open', labels: ['stage:judge', 'P1'] });
  seedIssue(db, { number: 907, state: 'open', labels: ['stage:judge', 'P1'] });
  seedIssue(db, { number: 908, state: 'open', labels: ['stage:judge', 'P1'] });

  seedDispatchLog(db, {
    eventKey: `mention:${workerSub.id}:${SCOPE_KEY}#903:comment:903`,
    subscriptionId: workerSub.id,
    number: 903,
    ruleReason: 'mention:@worker',
    status: 'sent',
    targetConversationId: 'conv-r2-mention-903',
    createdAt: T0,
  });
  seedDispatchLog(db, {
    eventKey: `wake:${workerSub.id}:${SCOPE_KEY}#904:comment:904:worker:rework`,
    subscriptionId: workerSub.id,
    number: 904,
    ruleReason: 'wake:worker:rework',
    status: 'sent',
    targetConversationId: 'conv-r2-rw0-904',
    createdAt: T0,
  });
  seedDispatchLog(db, {
    eventKey: `wake:${workerSub.id}:${SCOPE_KEY}#905:comment:905:worker:followup`,
    subscriptionId: workerSub.id,
    number: 905,
    ruleReason: 'wake:worker:followup',
    status: 'pending_pane',
    targetConversationId: '',
    createdAt: T0,
  });
  seedDispatchLog(db, {
    eventKey: `wake:${workerSub.id}:${SCOPE_KEY}#906:comment:906:worker:followup`,
    subscriptionId: workerSub.id,
    number: 906,
    ruleReason: 'wake:worker:followup',
    status: 'sent',
    targetConversationId: 'conv-r2-leased-906',
    createdAt: T0,
  });
  db.upsertRepoEvents(SCOPE_KEY, 906, [
    makeLeaseComment(
      {
        issue: 906,
        slot: 'default',
        unit: 'Worker-A',
        nonce: 'n-r2-906',
        acquiredAt: new Date(T0).toISOString(),
        expiresAt: new Date(T0 + 40 * MIN_MS).toISOString(),
        status: 'active',
      },
      9061
    ),
  ]);
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 907, 'stage_rule', { isActive: false, epoch: 1 }, T0 - 5 * MIN_MS);
  seedDispatchLog(db, {
    eventKey: `wake:${workerSub.id}:${SCOPE_KEY}#907:comment:907:worker:rework`,
    subscriptionId: workerSub.id,
    number: 907,
    ruleReason: 'wake:worker:rework',
    status: 'sent',
    targetConversationId: 'conv-r2-rw1-907',
    createdAt: T0 - 5 * MIN_MS,
  });
  seedDispatchLog(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#908:e1`,
    subscriptionId: workerSub.id,
    number: 908,
    ruleReason: 'stage_enter',
    status: 'sent',
    targetConversationId: 'conv-r2-old-908',
    createdAt: T0 - 5 * MIN_MS,
  });

  for (const [num, convId] of [
    [903, 'conv-r2-mention-903'],
    [904, 'conv-r2-rw0-904'],
    [905, ''],
    [906, 'conv-r2-leased-906'],
    [907, 'conv-r2-rw1-907'],
    [908, 'conv-r2-old-908'],
  ]) {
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
      nowMs: T0,
    });
  }

  await evaluateAndDispatchRepo(db, multiCfg, multiCfg.repos[0], {
    nowMs: T0 + 30_000,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-r2-mention-903', runState: 'RUN_STATE_RUNNING' },
      { id: 'conv-r2-rw0-904', runState: 'RUN_STATE_RUNNING' },
      { id: 'conv-r2-leased-906', runState: 'RUN_STATE_IDLE', updateTime: new Date(T0 + 10_000).toISOString() },
      { id: 'conv-r2-rw1-907', runState: 'RUN_STATE_RUNNING' },
      { id: 'conv-r2-old-908', runState: 'RUN_STATE_RUNNING' },
    ],
  });

  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 903, nowMs: T0 + 30_000 }).length, 1, 'mention:@worker on stage:judge must stay occupied');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 904, nowMs: T0 + 30_000 }).length, 1, '#476 epoch=0 wake:worker:rework on stage:judge must stay occupied');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 905, nowMs: T0 + 30_000 }).length, 1, 'pending_pane wake on stage:judge must stay occupied');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 906, nowMs: T0 + 30_000 }).length, 1, 'leased wake on stage:judge must stay occupied');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 907, nowMs: T0 + 30_000 }).length, 0, 'epoch>0 historical rework on stage:judge must release');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 908, nowMs: T0 + 30_000 }).length, 0, 'non-wake stage_enter off_stage occupancy must release');
});

test('Issue #477 Challenger-R2b: isQueuedBusyRowStale preserves epoch=0 #476 cross-stage rework while clearing epoch>0 rework and off-stage stage_enter', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerSub({ maxConcurrent: 1, respectLeases: false });
  const cfg = makeCfg({ subscriptions: [workerSub] });
  const { execFn } = createRecordingExec('conv-r2-qb');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  // Fill 1/1 slot with #909 in stage:work
  seedIssue(db, { number: 909, state: 'open', labels: ['stage:work', 'P1'], updatedAtMs: T0 - 5 * MIN_MS });
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 909, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 5 * MIN_MS);
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 909,
    slot: 'default',
    conversationId: 'conv-busy-909',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: T0 - 5 * MIN_MS,
  });

  // #910: #476 cross-stage wake:worker:rework in stage:judge with stage_rule epoch === 0
  seedIssue(db, { number: 910, state: 'open', labels: ['stage:judge', 'P1'], updatedAtMs: T0 - MIN_MS });
  db.upsertRepoEvents(SCOPE_KEY, 910, [
    {
      event_uid: 'comment:910-rw',
      event_type: 'comment',
      author_login: 'judge-bot',
      body: '<!-- wake:worker:rework from=Judge -->\ncross-stage rework',
      created_at_iso: new Date(T0 - MIN_MS).toISOString(),
      created_at_ms: T0 - MIN_MS,
    },
  ]);

  // #911: exited stage:work -> stage:judge (epoch=1) queued_busy rework; #912: off-stage stage_enter queued_busy
  seedIssue(db, { number: 911, state: 'open', labels: ['stage:judge', 'P1'], updatedAtMs: T0 - 2 * MIN_MS });
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 911, 'stage_rule', { isActive: false, epoch: 1 }, T0 - 2 * MIN_MS);
  seedDispatchLog(db, {
    eventKey: `wake:${workerSub.id}:${SCOPE_KEY}#911:comment:911:worker:rework`,
    subscriptionId: workerSub.id,
    number: 911,
    ruleReason: 'wake:worker:rework',
    status: 'queued_busy',
    createdAt: T0 - 2 * MIN_MS,
  });
  seedIssue(db, { number: 912, state: 'open', labels: ['stage:judge', 'P1'], updatedAtMs: T0 - 2 * MIN_MS });
  seedDispatchLog(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#912:e1`,
    subscriptionId: workerSub.id,
    number: 912,
    ruleReason: 'stage_enter',
    status: 'queued_busy',
    createdAt: T0 - 2 * MIN_MS,
  });

  const tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [{ id: 'conv-busy-909', runState: 'RUN_STATE_RUNNING' }],
  });
  const key910 = `wake:${workerSub.id}:${SCOPE_KEY}#910:comment:910-rw:worker:rework`;
  assert.equal(tick1.dispatched.find((d) => d.number === 910)?.status, 'queued_busy', '#910 epoch=0 rework must queue when pool is full');
  assert.equal(db.getDispatchByEventKey(key910)?.status, 'queued_busy');
  assert.equal(db.getDispatchByEventKey(`wake:${workerSub.id}:${SCOPE_KEY}#911:comment:911:worker:rework`)?.status, 'skipped', 'epoch>0 off-stage rework queued_busy must clear');
  assert.equal(db.getDispatchByEventKey(`rule:${workerSub.id}:${SCOPE_KEY}#912:e1`)?.status, 'skipped', 'off-stage stage_enter queued_busy must clear');

  // Tick 2 while #909 is still busy -> #910 queued_busy must NOT be cleared to skipped
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 10_000,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [{ id: 'conv-busy-909', runState: 'RUN_STATE_RUNNING' }],
  });
  assert.equal(db.getDispatchByEventKey(key910)?.status, 'queued_busy', 'epoch=0 cross-stage rework queued_busy must survive subsequent reconcile ticks while pool is busy');

  // Tick 3: #909 frees -> #910 must now dispatch!
  db.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 909 });
  const tick3 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 20_000,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [],
  });
  assert.equal(tick3.dispatched.find((d) => d.number === 910)?.status, 'sent', 'Preserved epoch=0 cross-stage rework queued_busy must dispatch once pool frees');
});

test('Issue #477 Judge-R2-1: cross-host Codex/DSH current round stays unknown without falling back to old Antigravity ERROR log', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerSub({ respectLeases: true });
  const cfg = makeCfg({ subscriptions: [workerSub] });
  const { calls, execFn } = createRecordingExec('conv-r2-j1');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  const specs = [
    { num: 915, hostId: 'codex', withOcc: true, convId: 'conv-codex-915' },
    { num: 916, hostId: 'deepseek-harness', withOcc: true, convId: 'conv-dsh-916' },
    { num: 917, hostId: 'codex', withOcc: false, convId: 'conv-codex-917' },
    { num: 918, hostId: 'antigravity', withOcc: true, convId: 'conv-ag-run-918' },
  ];
  const convList = [
    { id: 'conv-ag-run-918', runState: 'RUN_STATE_RUNNING' },
  ];

  for (const s of specs) {
    seedIssue(db, { number: s.num, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 20 * MIN_MS });
    db.setLabelEpoch(workerSub.id, SCOPE_KEY, s.num, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 20 * MIN_MS);
    const oldErrId = `conv-old-ag-err-${s.num}`;
    convList.push({ id: oldErrId, runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 15 * MIN_MS).toISOString() });
    seedDispatchLog(db, {
      eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#${s.num}:e0`,
      subscriptionId: workerSub.id,
      number: s.num,
      targetHostId: 'antigravity',
      status: 'sent',
      targetConversationId: oldErrId,
      createdAt: T0 - 20 * MIN_MS,
    });
    seedDispatchLog(db, {
      eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#${s.num}:e1`,
      subscriptionId: workerSub.id,
      number: s.num,
      targetHostId: s.hostId,
      status: 'sent',
      targetConversationId: s.convId,
      createdAt: T0 - 5 * MIN_MS,
    });
    if (s.withOcc) {
      db.acquireOccupancy({
        memberId: `ephemeral:${workerSub.id}`,
        subscriptionId: workerSub.id,
        scopeKey: SCOPE_KEY,
        repo: REPO,
        number: s.num,
        slot: 'default',
        conversationId: s.convId,
        targetHostId: s.hostId,
        unit: 'Worker-A',
        ttlMs: 45 * MIN_MS,
        nowMs: T0 - 5 * MIN_MS,
      });
    }
    db.upsertRepoEvents(SCOPE_KEY, s.num, [
      makeLeaseComment(
        {
          issue: s.num,
          slot: 'default',
          unit: 'Worker-A',
          nonce: `n-${s.num}`,
          acquiredAt: new Date(T0 - 5 * MIN_MS).toISOString(),
          expiresAt: new Date(T0 + 40 * MIN_MS).toISOString(),
          status: 'active',
        },
        s.num * 10
      ),
    ]);
  }

  const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: convList,
  });

  assert.equal(tick.watchdog.length, 0, `Cross-host rounds must not trigger session_dead from old Antigravity log; got ${JSON.stringify(tick.watchdog)}`);
  assert.equal(calls.length, 0, 'Host must not re-dispatch on cross-host active leases');
});

test('Issue #477 Judge-R2-2: remote Codex/DSH cross-stage wake occupancy on stage:judge stays occupied and enforces maxConcurrent=1', async (t) => {
  for (const remoteHost of ['codex', 'deepseek-harness']) {
    const { db, secretsPath } = makeTempEnv(t, `gtd-r2-2-${remoteHost}-`);
    const workerSub = makeWorkerSub({ maxConcurrent: 1, respectLeases: true });
    const cfg = makeCfg({ subscriptions: [workerSub] });
    const { calls, execFn } = createRecordingExec(`conv-r2-2-${remoteHost}`);
    const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

    seedIssue(db, { number: 921, state: 'open', labels: ['stage:judge', 'P1'], updatedAtMs: T0 - 2 * MIN_MS });
    seedDispatchLog(db, {
      eventKey: `wake:${workerSub.id}:${SCOPE_KEY}#921:comment:921:worker:followup`,
      subscriptionId: workerSub.id,
      number: 921,
      targetNodeId: `node-${remoteHost}`,
      targetHostId: remoteHost,
      ruleReason: 'wake:worker:followup',
      status: 'queued',
      targetConversationId: `conv-${remoteHost}-921`,
      deliveryId: `pane-921-${remoteHost}`,
      createdAt: T0 - 2 * MIN_MS,
    });
    db.acquireOccupancy({
      memberId: `ephemeral:${workerSub.id}`,
      subscriptionId: workerSub.id,
      scopeKey: SCOPE_KEY,
      repo: REPO,
      number: 921,
      slot: 'default',
      conversationId: `conv-${remoteHost}-921`,
      deliveryId: `pane-921-${remoteHost}`,
      targetNodeId: `node-${remoteHost}`,
      targetHostId: remoteHost,
      unit: 'Worker-A',
      ttlMs: 45 * MIN_MS,
      nowMs: T0 - 2 * MIN_MS,
    });
    seedIssue(db, { number: 922, state: 'open', labels: ['stage:work', 'P1'], updatedAtMs: T0 - MIN_MS });

    const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0,
      execFn,
      secretsPath,
      hostAdapter,
      localConversations: [],
    });

    assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 921, nowMs: T0 }).length, 1, `Remote ${remoteHost} cross-stage queued wake occupancy must be preserved`);
    assert.equal(tick.dispatched.find((d) => d.number === 922)?.status, 'queued_busy', `Preserved ${remoteHost} cross-stage occupancy must enforce maxConcurrent=1`);
    assert.equal(calls.length, 0);
  }
});

test('Issue #477 Judge-R2-3: per-role and pool pending_pane with pre-populated target conversationId survive pre-ACK after old ERROR and reset grace on ACK', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const perRoleSub = makeWorkerSub({ repo: REPO, scopeKey: SCOPE_KEY, routeMode: 'per-role', conversationId: 'conv-bound-pr-931' });
  perRoleSub.rules.allLabels = ['stage:work', 'route:per-role'];
  const poolSub = {
    ...makeWorkerSub({ repo: REPO, scopeKey: SCOPE_KEY, routeMode: 'pool' }),
    id: `sub:${REPO.replace('/', '__')}:pool`,
    unit: 'Pool-1',
    poolMembers: [
      { id: 'mem-1', unit: 'Pool-A', conversationId: 'conv-bound-pool-932', enabled: true },
    ],
  };
  poolSub.rules.allLabels = ['stage:work', 'route:pool'];
  const cfg = makeCfg({ subscriptions: [perRoleSub, poolSub] });
  const { execFn } = createRecordingExec('conv-r2-3');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  const setups = [
    { sub: perRoleSub, memberId: perRoleSub.id, unit: 'Worker-A', num: 931, convId: 'conv-bound-pr-931', routeMode: 'per-role', tag: 'route:per-role' },
    { sub: poolSub, memberId: 'mem-1', unit: 'Pool-A', num: 932, convId: 'conv-bound-pool-932', routeMode: 'pool', tag: 'route:pool' },
  ];
  const convList = [];

  for (const s of setups) {
    seedIssue(db, { number: s.num, labels: ['stage:work', s.tag, 'P1'], updatedAtMs: T0 - 7 * MIN_MS });
    db.setLabelEpoch(s.sub.id, SCOPE_KEY, s.num, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 7 * MIN_MS);
    convList.push({ id: s.convId, runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 7 * MIN_MS).toISOString() });
    // Previous round ended in ERROR 7m ago
    seedDispatchLog(db, {
      eventKey: `rule:${s.sub.id}:${SCOPE_KEY}#${s.num}:e0`,
      subscriptionId: s.sub.id,
      number: s.num,
      unit: s.unit,
      routeMode: s.routeMode,
      status: 'sent',
      targetConversationId: s.convId,
      createdAt: T0 - 7 * MIN_MS,
    });
    // Current round waiting in pending_pane for 4m with conversationId already populated
    seedDispatchLog(db, {
      eventKey: `rule:${s.sub.id}:${SCOPE_KEY}#${s.num}:e1`,
      subscriptionId: s.sub.id,
      number: s.num,
      unit: s.unit,
      routeMode: s.routeMode,
      status: 'pending_pane',
      targetConversationId: s.convId,
      createdAt: T0 - 4 * MIN_MS,
    });
    db.acquireOccupancy({
      memberId: s.memberId,
      subscriptionId: s.sub.id,
      scopeKey: SCOPE_KEY,
      repo: REPO,
      number: s.num,
      slot: 'default',
      conversationId: s.convId,
      deliveryId: '',
      unit: s.unit,
      ttlMs: 45 * MIN_MS,
      nowMs: T0 - 4 * MIN_MS,
    });
  }

  // Before ACK (waiting 4m > 2m hard grace): both per-role and pool must remain occupied
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: convList,
  });
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 931, nowMs: T0 }).length, 1, 'per-role pending_pane with pre-set conversationId must not be released before ACK');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 932, nowMs: T0 }).length, 1, 'pool pending_pane with pre-set conversationId must not be released before ACK');

  // Claim & ACK at T0
  for (const s of setups) {
    const claimed = claimPendingPaneDispatch(db.conn, {
      scopeKey: SCOPE_KEY,
      conversationId: s.convId,
      routeModes: [s.routeMode],
      nowMs: T0,
    });
    assert.ok(claimed, `Expected claim for #${s.num}`);
    const settled = settlePendingPaneDispatch(db.conn, {
      eventKey: claimed.event_key,
      deliveryId: claimed.delivery_id,
      requireDeliveryId: true,
      conversationId: s.convId,
      status: 'sent',
      success: true,
      nowMs: T0,
    });
    assert.equal(settled?.status, 'sent');
    syncOccupancyOnPaneAck(db.conn, settled, { conversationId: s.convId, deliveryId: claimed.delivery_id });
  }

  // 30s after ACK: still within new post-ACK 2m grace even if conv still reports old ERROR
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 30_000,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: convList,
  });
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 931, nowMs: T0 + 30_000 }).length, 1, 'per-role must stay within fresh post-ACK grace');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 932, nowMs: T0 + 30_000 }).length, 1, 'pool must stay within fresh post-ACK grace');

  // >2m after ACK with persistent ERROR and no lease: releases as FINISHED_IDLE
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 3 * MIN_MS,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: convList,
  });
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 931, nowMs: T0 + 3 * MIN_MS }).length, 0, 'per-role must release >2m post-ACK on persistent ERROR');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 932, nowMs: T0 + 3 * MIN_MS }).length, 0, 'pool must release >2m post-ACK on persistent ERROR');
});

test('Issue #477 Judge-R2-4: paused dispatch beyond 300-item page backfills signals, leases, and DAG before lifecycle classification', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const workerSub = makeWorkerSub({ respectLeases: true });
  const cfg = { ...makeCfg({ subscriptions: [workerSub] }), dispatchEnabled: false };
  const { execFn } = createRecordingExec('conv-r2-4');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  const oldTs = T0 - 10 * MIN_MS;
  // #941: active valid lease + ERROR >2m, pushed beyond 300-item page
  seedIssue(db, { number: 941, labels: ['stage:work', 'P1'], updatedAtMs: oldTs });
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 941, 'stage_rule', { isActive: true, epoch: 1 }, oldTs);
  seedDispatchLog(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#941:e1`,
    subscriptionId: workerSub.id,
    number: 941,
    status: 'sent',
    targetConversationId: 'conv-err-941',
    createdAt: oldTs,
  });
  db.upsertRepoEvents(SCOPE_KEY, 941, [
    makeLeaseComment(
      {
        issue: 941,
        slot: 'default',
        unit: 'Worker-A',
        nonce: 'n-941-lease',
        acquiredAt: new Date(oldTs).toISOString(),
        expiresAt: new Date(T0 + 40 * MIN_MS).toISOString(),
        status: 'active',
      },
      9410
    ),
  ]);
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 941,
    slot: 'default',
    conversationId: 'conv-err-941',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: oldTs,
  });

  // #942: no lease + ERROR >2m, pushed beyond 300-item page -> must release as FINISHED_IDLE
  seedIssue(db, { number: 942, labels: ['stage:work', 'P1'], updatedAtMs: oldTs });
  db.setLabelEpoch(workerSub.id, SCOPE_KEY, 942, 'stage_rule', { isActive: true, epoch: 1 }, oldTs);
  seedDispatchLog(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_KEY}#942:e1`,
    subscriptionId: workerSub.id,
    number: 942,
    status: 'sent',
    targetConversationId: 'conv-err-942',
    createdAt: oldTs,
  });
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 942,
    slot: 'default',
    conversationId: 'conv-err-942',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: oldTs,
  });

  // #943: prevActive=false + open blocked_by #944, pushed beyond 300-item page -> must release via backfilled DAG
  seedIssue(db, { number: 944, state: 'open', labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  seedIssue(db, { number: 943, state: 'open', labels: ['stage:work', 'P1'], updatedAtMs: oldTs });
  db.replaceIssueDependencies(SCOPE_KEY, 943, [{ repo: REPO, number: 944, state: 'open', stage: 'stage:work', title: 'Blocker #944' }], oldTs);
  db.acquireOccupancy({
    memberId: `ephemeral:${workerSub.id}`,
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 943,
    slot: 'default',
    conversationId: 'conv-run-943',
    unit: 'Worker-A',
    ttlMs: 45 * MIN_MS,
    nowMs: oldTs,
  });

  // Write 301 newer closed items so #941/#942/#943 fall outside the 300-item page
  for (let i = 1; i <= 301; i += 1) {
    seedIssue(db, { number: 2000 + i, state: 'closed', labels: ['stage:done', 'P1'], updatedAtMs: T0 - 10_000 + i });
  }

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-err-941', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 5 * MIN_MS).toISOString() },
      { id: 'conv-err-942', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 5 * MIN_MS).toISOString() },
      { id: 'conv-run-943', runState: 'RUN_STATE_RUNNING' },
    ],
  });

  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 941, nowMs: T0 }).length, 1, 'Out-of-page leased occupancy #941 must be kept');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 942, nowMs: T0 }).length, 0, 'Out-of-page unleased ERROR #942 must release as FINISHED_IDLE');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 943, nowMs: T0 }).length, 0, 'Out-of-page DAG-blocked #943 must release via backfilled DAG');
});

test('Issue #477 Judge-R2-5: simple matchAllOpen dispatches non-executing waiting stages with trackOccupancy=false while stage:work and cross-stage wake track occupancy', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  const simpleWorker = {
    id: `sub:${REPO.replace('/', '__')}:coder`,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    name: 'Coder',
    unit: 'Coder',
    role: 'worker',
    enabled: true,
    routeMode: 'ephemeral',
    maxConcurrent: 1,
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      matchAllOpen: true,
      allLabels: [],
      anyLabels: [],
      excludeLabels: ['blocked', 'wontfix', '叫停'],
      wakeAgentIds: ['coder', 'worker'],
      respectLeases: false,
    },
  };
  const cfg = makeCfg({ subscriptions: [simpleWorker] });
  const { execFn } = createRecordingExec('conv-r2-5');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  // Waiting/done stages ordered before stage:work
  seedIssue(db, { number: 951, labels: ['stage:blocked', 'P1'], updatedAtMs: T0 - 4 * MIN_MS });
  seedIssue(db, { number: 952, labels: ['stage:human-gate', 'P1'], updatedAtMs: T0 - 3 * MIN_MS });
  seedIssue(db, { number: 953, labels: ['stage:done', 'P1'], updatedAtMs: T0 - 2 * MIN_MS });
  seedIssue(db, { number: 954, labels: ['stage:work', 'P1'], updatedAtMs: T0 - MIN_MS });

  const tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0,
    execFn,
    secretsPath,
    hostAdapter,
  });

  for (const num of [951, 952, 953, 954]) {
    assert.equal(tick1.dispatched.find((d) => d.number === num)?.status, 'sent', `#${num} must dispatch`);
  }
  for (const num of [951, 952, 953]) {
    assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: num, nowMs: T0 }).length, 0, `Waiting/done #${num} must use trackOccupancy=false`);
  }
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 954, nowMs: T0 }).length, 1, 'Executing stage:work #954 must acquire occupancy');

  // Release #954 and verify legal cross-stage wake on stage:judge still tracks occupancy
  db.releaseOccupancy({ subscriptionId: simpleWorker.id, scopeKey: SCOPE_KEY, number: 954 });
  seedIssue(db, { number: 955, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(simpleWorker.id, SCOPE_KEY, 955, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  db.upsertRepoEvents(SCOPE_KEY, 955, [
    {
      event_uid: 'comment:955-fu',
      event_type: 'comment',
      author_login: 'judge-bot',
      body: '<!-- wake:worker:followup -->\nplease check',
      created_at_iso: new Date(T0 + 10_000).toISOString(),
      created_at_ms: T0 + 10_000,
    },
  ]);
  const tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 10_000,
    execFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(tick2.dispatched.find((d) => d.number === 955)?.status, 'sent');
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 955, nowMs: T0 + 10_000 }).length, 1, 'Cross-stage wake on stage:judge must still track occupancy');
});

function seedSuppressedReworkComments(db, number, count, baseMs) {
  const events = [];
  for (let i = 1; i <= count; i += 1) {
    const ts = baseMs + i * 10;
    events.push({
      event_uid: `comment:skip-${number}-${count}-${i}`,
      event_type: 'comment',
      author_login: 'octocat',
      body: `<!-- wake:worker:rework -->\nsuppressed comment ${i}`,
      created_at_iso: new Date(ts).toISOString(),
      created_at_ms: ts,
    });
  }
  db.upsertRepoEvents(SCOPE_KEY, number, events, baseMs + count * 10);
}

function countSkippedDispatchLogs(db, subId, number) {
  return Number(
    db.conn
      .prepare(
        "SELECT COUNT(*) AS cnt FROM dispatch_log WHERE subscription_id = ? AND scope_key = ? AND number = ? AND status = 'skipped'"
      )
      .get(subId, SCOPE_KEY, number)?.cnt || 0
  );
}

test('Issue #477 Judge-R3-1: per-role pending_pane with old ERROR survives N=39, 40, 41 skipped dispatch_log rows', async (t) => {
  for (const skipCount of [39, 40, 41]) {
    const { db, secretsPath } = makeTempEnv(t, `gtd-r3-1-${skipCount}-`);
    const perRoleSub = makeWorkerSub({ repo: REPO, scopeKey: SCOPE_KEY, routeMode: 'per-role', conversationId: 'conv-r3-pr-961' });
    const cfg = makeCfg({ subscriptions: [perRoleSub] });
    const { execFn } = createRecordingExec(`conv-r3-1-${skipCount}`);
    const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });
    const convList = [{ id: 'conv-r3-pr-961', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 7 * MIN_MS).toISOString() }];

    seedIssue(db, { number: 961, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 7 * MIN_MS });
    db.setLabelEpoch(perRoleSub.id, SCOPE_KEY, 961, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 7 * MIN_MS);
    seedDispatchLog(db, {
      eventKey: `rule:${perRoleSub.id}:${SCOPE_KEY}#961:e0`,
      subscriptionId: perRoleSub.id,
      number: 961,
      routeMode: 'per-role',
      status: 'sent',
      targetConversationId: 'conv-r3-pr-961',
      createdAt: T0 - 7 * MIN_MS,
    });
    const pendingKey = `rule:${perRoleSub.id}:${SCOPE_KEY}#961:e1`;
    seedDispatchLog(db, {
      eventKey: pendingKey,
      subscriptionId: perRoleSub.id,
      number: 961,
      routeMode: 'per-role',
      status: 'pending_pane',
      targetConversationId: 'conv-r3-pr-961',
      createdAt: T0 - 4 * MIN_MS,
    });
    db.acquireOccupancy({
      memberId: perRoleSub.id,
      subscriptionId: perRoleSub.id,
      scopeKey: SCOPE_KEY,
      repo: REPO,
      number: 961,
      slot: 'default',
      conversationId: 'conv-r3-pr-961',
      deliveryId: '',
      unit: 'Worker-A',
      ttlMs: 45 * MIN_MS,
      nowMs: T0 - 4 * MIN_MS,
    });
    seedSuppressedReworkComments(db, 961, skipCount, T0 - 3 * MIN_MS);

    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0,
      execFn,
      secretsPath,
      hostAdapter,
      localConversations: convList,
    });
    assert.equal(countSkippedDispatchLogs(db, perRoleSub.id, 961), skipCount, `Expected ${skipCount} skipped rows`);
    assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 961, nowMs: T0 }).length, 1, `N=${skipCount}: pending_pane must stay occupied on first tick`);
    assert.equal(db.getDispatchByEventKey(pendingKey)?.status, 'pending_pane');

    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 30_000,
      execFn,
      secretsPath,
      hostAdapter,
      localConversations: convList,
    });
    assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 961, nowMs: T0 + 30_000 }).length, 1, `N=${skipCount}: pending_pane must remain occupied with ${skipCount} skipped logs already present`);
    assert.equal(db.getDispatchByEventKey(pendingKey)?.status, 'pending_pane');
  }
});

test('Issue #477 Judge-R3-2: Codex cross-stage followup (epoch=1 exited, queued) retains occupancy and maxConcurrent=1 across N=39, 40, 41 skipped rows', async (t) => {
  for (const skipCount of [39, 40, 41]) {
    const { db, secretsPath } = makeTempEnv(t, `gtd-r3-2-${skipCount}-`);
    const workerSub = makeWorkerSub({ maxConcurrent: 1, respectLeases: true });
    const cfg = makeCfg({ subscriptions: [workerSub] });
    const { calls, execFn } = createRecordingExec(`conv-r3-2-${skipCount}`);
    const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

    seedIssue(db, { number: 971, state: 'open', labels: ['stage:judge', 'P1'], updatedAtMs: T0 - 2 * MIN_MS });
    db.setLabelEpoch(workerSub.id, SCOPE_KEY, 971, 'stage_rule', { isActive: false, epoch: 1 }, T0 - 5 * MIN_MS);
    seedDispatchLog(db, {
      eventKey: `wake:${workerSub.id}:${SCOPE_KEY}#971:comment:971:worker:followup`,
      subscriptionId: workerSub.id,
      number: 971,
      targetNodeId: 'node-codex',
      targetHostId: 'codex',
      ruleReason: 'wake:worker:followup',
      status: 'queued',
      targetConversationId: 'conv-codex-971',
      deliveryId: 'pane-971-codex',
      createdAt: T0 - 2 * MIN_MS,
    });
    db.acquireOccupancy({
      memberId: `ephemeral:${workerSub.id}`,
      subscriptionId: workerSub.id,
      scopeKey: SCOPE_KEY,
      repo: REPO,
      number: 971,
      slot: 'default',
      conversationId: 'conv-codex-971',
      deliveryId: 'pane-971-codex',
      targetNodeId: 'node-codex',
      targetHostId: 'codex',
      unit: 'Worker-A',
      ttlMs: 45 * MIN_MS,
      nowMs: T0 - 2 * MIN_MS,
    });
    seedSuppressedReworkComments(db, 971, skipCount, T0 - MIN_MS);
    seedIssue(db, { number: 972, state: 'open', labels: ['stage:work', 'P1'], updatedAtMs: T0 - MIN_MS });

    const tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0,
      execFn,
      secretsPath,
      hostAdapter,
      localConversations: [],
    });
    assert.equal(countSkippedDispatchLogs(db, workerSub.id, 971), skipCount, `Expected ${skipCount} skipped rows`);
    assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 971, nowMs: T0 }).length, 1, `N=${skipCount}: Codex cross-stage followup must stay occupied`);
    assert.equal(tick1.dispatched.find((d) => d.number === 972)?.status, 'queued_busy', `N=${skipCount}: maxConcurrent=1 must queue #972`);
    assert.equal(calls.length, 0);

    const tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 10_000,
      execFn,
      secretsPath,
      hostAdapter,
      localConversations: [],
    });
    const occAfter = db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 971, nowMs: T0 + 10_000 });
    assert.equal(occAfter.length, 1, `N=${skipCount}: Codex occupancy must persist on subsequent tick`);
    assert.equal(occAfter[0]?.delivery_id, 'pane-971-codex');
    assert.equal(tick2.dispatched.find((d) => d.number === 972)?.status, 'queued_busy');
    assert.equal(calls.length, 0, `N=${skipCount}: host exec must not be called while slot is held`);

    if (skipCount === 41) {
      seedIssue(db, { number: 971, state: 'closed', labels: ['stage:done', 'P1'], updatedAtMs: T0 + 20_000 });
      const tickClosed = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
        nowMs: T0 + 20_000,
        execFn,
        secretsPath,
        hostAdapter,
        localConversations: [],
      });
      assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 971, nowMs: T0 + 20_000 }).length, 0, 'Closed task must still release occupancy');
      assert.equal(tickClosed.dispatched.find((d) => d.number === 972)?.status, 'sent');
      assert.equal(calls.length, 1);
    }
  }
});

test('Issue #477 Judge-R3-3: claim, settle, syncOccupancyOnPaneAck sent keeps 2m protection at 5s/65s and releases at 185s across N=39, 40, 41 skipped rows', async (t) => {
  for (const skipCount of [39, 40, 41]) {
    const { db, secretsPath } = makeTempEnv(t, `gtd-r3-3-${skipCount}-`);
    const perRoleSub = makeWorkerSub({ repo: REPO, scopeKey: SCOPE_KEY, routeMode: 'per-role', conversationId: 'conv-r3-ack-981' });
    const cfg = makeCfg({ subscriptions: [perRoleSub] });
    const { execFn } = createRecordingExec(`conv-r3-3-${skipCount}`);
    const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });
    const convList = [{ id: 'conv-r3-ack-981', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 - 7 * MIN_MS).toISOString() }];

    seedIssue(db, { number: 981, labels: ['stage:work', 'P1'], updatedAtMs: T0 - 7 * MIN_MS });
    db.setLabelEpoch(perRoleSub.id, SCOPE_KEY, 981, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 7 * MIN_MS);
    seedDispatchLog(db, {
      eventKey: `rule:${perRoleSub.id}:${SCOPE_KEY}#981:e0`,
      subscriptionId: perRoleSub.id,
      number: 981,
      routeMode: 'per-role',
      status: 'sent',
      targetConversationId: 'conv-r3-ack-981',
      createdAt: T0 - 7 * MIN_MS,
    });
    seedDispatchLog(db, {
      eventKey: `rule:${perRoleSub.id}:${SCOPE_KEY}#981:e1`,
      subscriptionId: perRoleSub.id,
      number: 981,
      routeMode: 'per-role',
      status: 'pending_pane',
      targetConversationId: 'conv-r3-ack-981',
      createdAt: T0 - 4 * MIN_MS,
    });
    db.acquireOccupancy({
      memberId: perRoleSub.id,
      subscriptionId: perRoleSub.id,
      scopeKey: SCOPE_KEY,
      repo: REPO,
      number: 981,
      slot: 'default',
      conversationId: 'conv-r3-ack-981',
      deliveryId: '',
      unit: 'Worker-A',
      ttlMs: 45 * MIN_MS,
      nowMs: T0 - 4 * MIN_MS,
    });

    const claimed = claimPendingPaneDispatch(db.conn, {
      scopeKey: SCOPE_KEY,
      conversationId: 'conv-r3-ack-981',
      routeModes: ['per-role'],
      nowMs: T0,
    });
    assert.ok(claimed, `N=${skipCount}: expected pending_pane claim`);
    const settled = settlePendingPaneDispatch(db.conn, {
      eventKey: claimed.event_key,
      deliveryId: claimed.delivery_id,
      requireDeliveryId: true,
      conversationId: 'conv-r3-ack-981',
      status: 'sent',
      success: true,
      nowMs: T0,
    });
    assert.equal(settled?.status, 'sent');
    assert.equal(
      syncOccupancyOnPaneAck(db.conn, settled, { conversationId: 'conv-r3-ack-981', deliveryId: claimed.delivery_id }),
      1
    );

    seedSuppressedReworkComments(db, 981, skipCount, T0 + 1_000);

    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 5_000,
      execFn,
      secretsPath,
      hostAdapter,
      localConversations: convList,
    });
    assert.equal(countSkippedDispatchLogs(db, perRoleSub.id, 981), skipCount, `Expected ${skipCount} skipped rows`);
    assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 981, nowMs: T0 + 5_000 }).length, 1, `N=${skipCount}: 5s post-ACK must hold occupancy`);

    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 65_000,
      execFn,
      secretsPath,
      hostAdapter,
      localConversations: convList,
    });
    assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 981, nowMs: T0 + 65_000 }).length, 1, `N=${skipCount}: 65s post-ACK must preserve 2m grace`);

    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 185_000,
      execFn,
      secretsPath,
      hostAdapter,
      localConversations: convList,
    });
    assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_KEY, number: 981, nowMs: T0 + 185_000 }).length, 0, `N=${skipCount}: 185s post-ACK must release after 2m grace`);
  }
});

test('Issue #477 module & line-budget contract: slot-lifecycle.mjs exports required API and hot-zone files stay within limits', async () => {
  const slotLifecyclePath = path.join(PROJECT_ROOT, 'src/shared/slot-lifecycle.mjs');
  assert.equal(fs.existsSync(slotLifecyclePath), true, 'src/shared/slot-lifecycle.mjs must exist');
  const mod = await import('../src/shared/slot-lifecycle.mjs');
  assert.equal(typeof mod.classifySlotLifecycle, 'function', 'must export classifySlotLifecycle');
  assert.equal(typeof mod.reconcileSlotLifecycle, 'function', 'must export reconcileSlotLifecycle');
  const liveMod = await import('../src/shared/watchdog-liveness.mjs');
  assert.equal(typeof liveMod.queryCurrentRoundDispatchLogs, 'function', 'must export queryCurrentRoundDispatchLogs');
  assert.equal('findDispatchedSessionLog' in liveMod, false, 'dead wrapper findDispatchedSessionLog must be removed');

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
