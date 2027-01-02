import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStateRuntime } from '../src/server/state.mjs';
import { setChannelSecret } from '../src/shared/channels/secret-store.mjs';
import { loadConfig, normalizeConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import {
  buildFactoryScaffoldFiles,
  renderWorkerPlaybook,
} from '../src/shared/factory-scaffold.mjs';
import { opStatus } from '../src/shared/operations/status.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import {
  buildSpecialistRoundKey,
} from '../src/shared/ephemeral-specialist-state.mjs';
import { EPHEMERAL_SPECIALIST_ROUNDS_KV } from '../src/shared/ephemeral-specialist-projection.mjs';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import {
  createMockHostAdapter,
  installHostEnvIsolationHooks,
} from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');

const REPO_A = 'acme/watchdog-app';
const REPO_B = 'acme/other-app';
const SCOPE_A = `github.com|default|${REPO_A}`;
const SCOPE_B = `github.com|default|${REPO_B}`;
const EXPIRED_OCC_KV = 'expired_occupancy_alerts';
const NO_PROGRESS_DEDUP_KV = 'no_progress_alert_dedup';
const MOCK_SLACK_BOT_TOKEN = 'xoxb-mock-watchdog-token';
const ORCH_BASE_LINES_AT_E05C398 = 3497;
const ORCH_MAX_NET_INCREASE = 25;
const ORCH_HARD_CAP = 3534;
const MIDDLE_DOT = '\u00b7';

const loadOccupancyAlerts = () => import('../src/shared/db/occupancy-alerts.mjs');
const loadStallAlerts = () => import('../src/shared/stall-alerts.mjs');
const loadLayer2 = () => import('../src/shared/db/layer2-subscriptions.mjs');

function makeTempEnv(t, prefix = 'gtd-stall-456-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  t.after(() => {
    db.close();
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, secretsPath, db };
}

function makeSensorSub({
  id = 'sub:acme__watchdog-app:sensor',
  scopeKey = SCOPE_A,
  repo = REPO_A,
} = {}) {
  return {
    id,
    scopeKey,
    repo,
    name: 'Sensor',
    unit: 'Sensor',
    role: 'custom',
    enabled: true,
    routeMode: 'ephemeral',
    conversationId: '',
    model: 'pro',
    fallbackModels: [],
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:sensor'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['sensor'],
      respectLeases: false,
    },
  };
}

function makeWorkerSub({
  id = 'sub:acme__watchdog-app:worker-pool',
  scopeKey = SCOPE_A,
  repo = REPO_A,
} = {}) {
  return {
    id,
    scopeKey,
    repo,
    name: 'Worker Pool',
    unit: 'Worker',
    role: 'worker',
    enabled: true,
    routeMode: 'pool',
    model: 'pro',
    fallbackModels: [],
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:work'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['worker'],
      respectLeases: true,
    },
    poolMembers: [
      {
        memberId: 'worker-a',
        unit: 'Worker-A',
        windowMode: 'ephemeral',
        conversationId: '',
        model: 'pro',
        fallbackModels: [],
        modelFamily: 'gemini',
        capabilities: ['fullstack'],
        maxConcurrent: 1,
        enabled: true,
      },
      {
        memberId: 'worker-b',
        unit: 'Worker-B',
        windowMode: 'ephemeral',
        conversationId: '',
        model: 'claude-sonnet',
        fallbackModels: [],
        modelFamily: 'claude-or-codex',
        capabilities: ['fullstack'],
        maxConcurrent: 1,
        enabled: true,
      },
    ],
  };
}

function makeControlSub({
  id = 'sub:acme__watchdog-app:control',
  scopeKey = SCOPE_A,
  repo = REPO_A,
  channelId = 'C_CTRL_A',
  accountId = 'acct-ctrl-a',
  conversationId = 'conv-control-a',
} = {}) {
  return {
    id,
    scopeKey,
    repo,
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId,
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

function seedItem(
  db,
  {
    scopeKey = SCOPE_A,
    repo = REPO_A,
    number = 50,
    kind = 'issue',
    title = `Task #${number}`,
    body = 'Spec-Rev: r3',
    state = 'open',
    labels = ['stage:sensor', 'P1'],
    updatedAtMs = Date.now(),
  } = {}
) {
  const stage = labels.find((l) => l.startsWith('stage:')) || '';
  db.upsertRepoItem(
    {
      scope_key: scopeKey,
      scopeKey,
      repo,
      number,
      kind,
      title,
      body,
      state,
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

function createSlackCapture() {
  const slackPosts = [];
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (u.endsWith('/chat.postMessage')) {
      slackPosts.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          channel: body.channel || 'C_CTRL_A',
          ts: `3000.0${slackPosts.length}`,
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  return { slackPosts, fetchFn };
}

function findDedupKeys(kv, matcher) {
  const matches = (s) => (matcher instanceof RegExp ? matcher.test(s) : s.includes(matcher));
  const out = [];
  if (!kv || typeof kv !== 'object') return out;
  for (const [k, v] of Object.entries(kv)) {
    if (matches(k)) {
      out.push(k);
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const innerKey of Object.keys(v)) {
        if (matches(innerKey)) out.push(`${k}::${innerKey}`);
      }
    }
  }
  return out;
}

function seedForeignDedupEntry(db, foreignKey, value, nowMs) {
  const current = db.getKv(NO_PROGRESS_DEDUP_KV, {});
  const next = current && typeof current === 'object' ? { ...current } : {};
  const hasNestedScopeA =
    next[SCOPE_A] && typeof next[SCOPE_A] === 'object' && !Array.isArray(next[SCOPE_A]);
  if (hasNestedScopeA) {
    next[SCOPE_B] = { ...(next[SCOPE_B] || {}), [foreignKey]: value };
  } else {
    next[`${SCOPE_B}#${foreignKey}`] = value;
  }
  db.setKv(NO_PROGRESS_DEDUP_KV, next, nowMs);
}

test('occupancy-alerts: raw conn SAVEPOINT, busy-only capture, exact KV key, scopeKey-isolated drain, and oldest-first eviction', async (t) => {
  const { db } = makeTempEnv(t, 'gtd-occ-alerts-');
  const occMod = await loadOccupancyAlerts();
  const layer2 = await loadLayer2();

  assert.equal(typeof occMod.reapExpiredOccupancyWithAlerts, 'function');
  assert.equal(typeof occMod.drainExpiredOccupancyAlerts, 'function');
  assert.equal(typeof occMod.peekExpiredOccupancyAlerts, 'function');
  assert.equal(occMod.ackExpiredOccupancyAlerts, undefined);
  assert.equal(typeof db.drainExpiredOccupancyAlerts, 'function');
  assert.equal(typeof db.peekExpiredOccupancyAlerts, 'function');
  assert.equal(db.ackExpiredOccupancyAlerts, undefined);
  assert.equal(layer2.reapExpiredOccupancy, occMod.reapExpiredOccupancyWithAlerts);

  const nowMs = 1_790_000_000_000;
  const subA = 'sub:acme__watchdog-app:sensor';
  const subB = 'sub:acme__other-app:worker-pool';

  // Negative case: released rows (even with past expires_at) MUST NOT emit expired alerts
  db.acquireOccupancy({
    memberId: 'rel-expired',
    subscriptionId: subA,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 1,
    slot: 'default',
    unit: 'Sensor',
    ttlMs: 60_000,
    nowMs: nowMs - 120_000,
  });
  db.conn
    .prepare(`UPDATE worker_occupancy SET status = 'released' WHERE member_id = 'rel-expired'`)
    .run();

  db.acquireOccupancy({
    memberId: 'rel-future',
    subscriptionId: subA,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 2,
    slot: 'default',
    unit: 'Worker-A',
    ttlMs: 60 * 60_000,
    nowMs: nowMs - 60_000,
  });
  db.conn
    .prepare(`UPDATE worker_occupancy SET status = 'released' WHERE member_id = 'rel-future'`)
    .run();

  db.acquireOccupancy({
    memberId: 'still-busy',
    subscriptionId: subA,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 3,
    slot: 'default',
    unit: 'Sensor',
    ttlMs: 45 * 60_000,
    nowMs: nowMs - 60_000,
  });

  const releasedCount = occMod.reapExpiredOccupancyWithAlerts(db.conn, nowMs);
  assert.equal(releasedCount, 2, 'released rows should still be deleted');
  assert.deepEqual(
    db.getKv(EXPIRED_OCC_KV, {}),
    {},
    'released rows MUST NOT be recorded in expired_occupancy_alerts'
  );
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, nowMs }).length, 1);

  // Positive case inside an outer BEGIN IMMEDIATE transaction (verifies SAVEPOINT compatibility)
  const acqA = nowMs - 46 * 60_000;
  const acqB = nowMs - 50 * 60_000;
  const keyA = `${SCOPE_A}#11:${subA}:default:${acqA}`;
  const keyB = `${SCOPE_B}#22:${subB}:slot-b:${acqB}`;

  db.conn.exec('BEGIN IMMEDIATE');
  try {
    db.conn
      .prepare(
        `INSERT INTO worker_occupancy (
           member_id, subscription_id, scope_key, git_host, account_id, repo, number, slot,
           conversation_id, delivery_id, unit, target_node_id, target_host_id, acquired_at, expires_at, status
         ) VALUES (?, ?, ?, 'github.com', 'default', ?, ?, ?, 'c-a', 'd-a', ?, '', '', ?, ?, 'busy')`
      )
      .run('sensor-m1', subA, SCOPE_A, REPO_A, 11, 'default', 'Sensor', acqA, nowMs - 60_000);
    db.conn
      .prepare(
        `INSERT INTO worker_occupancy (
           member_id, subscription_id, scope_key, git_host, account_id, repo, number, slot,
           conversation_id, delivery_id, unit, target_node_id, target_host_id, acquired_at, expires_at, status
         ) VALUES (?, ?, ?, 'github.com', 'default', ?, ?, ?, 'c-b', 'd-b', ?, '', '', ?, ?, 'busy')`
      )
      .run('worker-m2', subB, SCOPE_B, REPO_B, 22, 'slot-b', 'Worker-B', acqB, nowMs - 10_000);

    const reaped = occMod.reapExpiredOccupancyWithAlerts(db.conn, nowMs);
    assert.equal(reaped, 2);
    db.conn.exec('COMMIT');
  } catch (err) {
    db.conn.exec('ROLLBACK');
    throw err;
  }

  const storedAfterReap = db.getKv(EXPIRED_OCC_KV, {});
  assert.ok(Object.hasOwn(storedAfterReap, keyA), `missing expected KV key ${keyA}`);
  assert.ok(Object.hasOwn(storedAfterReap, keyB), `missing expected KV key ${keyB}`);
  assert.equal(Object.keys(storedAfterReap).length, 2);

  // Empty key filter MUST be a no-op (never delete all scopeKey entries)
  assert.deepEqual(db.drainExpiredOccupancyAlerts(SCOPE_A, nowMs, { keys: [] }), []);
  assert.deepEqual(db.drainExpiredOccupancyAlerts(SCOPE_A, nowMs, { keys: new Set() }), []);
  assert.ok(Object.hasOwn(db.getKv(EXPIRED_OCC_KV, {}), keyA), 'empty keys must keep SCOPE_A alert');
  assert.ok(Object.hasOwn(db.getKv(EXPIRED_OCC_KV, {}), keyB), 'empty keys must keep SCOPE_B alert');

  // Selective key-set drain removes only matching scopeKey keys and ignores foreign keys
  const acqA2 = nowMs - 44 * 60_000;
  const keyA2 = `${SCOPE_A}#12:${subA}:default:${acqA2}`;
  db.conn
    .prepare(
      `INSERT INTO worker_occupancy (
         member_id, subscription_id, scope_key, git_host, account_id, repo, number, slot,
         conversation_id, delivery_id, unit, target_node_id, target_host_id, acquired_at, expires_at, status
       ) VALUES (?, ?, ?, 'github.com', 'default', ?, ?, ?, 'c-a2', 'd-a2', ?, '', '', ?, ?, 'busy')`
    )
    .run('sensor-m1b', subA, SCOPE_A, REPO_A, 12, 'default', 'Sensor', acqA2, nowMs - 30_000);
  occMod.reapExpiredOccupancyWithAlerts(db.conn, nowMs);

  const selectiveDrained = db.drainExpiredOccupancyAlerts(SCOPE_A, nowMs, { keys: [keyA, keyB] });
  assert.deepEqual(selectiveDrained.map((e) => Number(e.number)), [11]);
  const afterSelective = db.getKv(EXPIRED_OCC_KV, {});
  assert.equal(Object.hasOwn(afterSelective, keyA), false, 'selected SCOPE_A key must be drained');
  assert.ok(Object.hasOwn(afterSelective, keyA2), 'unselected SCOPE_A key must remain');
  assert.ok(Object.hasOwn(afterSelective, keyB), 'foreign SCOPE_B key must remain even if listed in keys');

  // Atomic scopeKey-isolated drain inside an outer transaction (without keys drains remaining SCOPE_A)
  db.conn.exec('BEGIN IMMEDIATE');
  let drainedA;
  try {
    drainedA = db.drainExpiredOccupancyAlerts(SCOPE_A);
    db.conn.exec('COMMIT');
  } catch (err) {
    db.conn.exec('ROLLBACK');
    throw err;
  }
  assert.equal(drainedA.length, 1);
  assert.equal(Number(drainedA[0].number), 12);
  assert.equal(drainedA[0].slot, 'default');
  assert.equal(drainedA[0].unit, 'Sensor');
  const afterDrainA = db.getKv(EXPIRED_OCC_KV, {});
  assert.equal(Object.hasOwn(afterDrainA, keyA2), false, 'drained SCOPE_A key must be removed');
  assert.ok(Object.hasOwn(afterDrainA, keyB), 'SCOPE_B alert must NOT be deleted when draining SCOPE_A');
  assert.deepEqual(db.drainExpiredOccupancyAlerts(SCOPE_A), []);

  // Oldest-first eviction when over capacity (preserves newest unread alerts)
  const capCandidate = Number(
    occMod.MAX_EXPIRED_OCCUPANCY_ALERTS || occMod.MAX_EXPIRED_OCCUPANCY_ALERT_ENTRIES || 0
  );
  const seedCount = capCandidate > 0 ? capCandidate + 5 : 1005;
  const seeded = {};
  for (let i = 0; i < seedCount; i += 1) {
    const acquiredAt = nowMs - (seedCount - i + 100) * 60_000;
    const expiredAt = acquiredAt + 45 * 60_000;
    const k = `${SCOPE_B}#${1000 + i}:${subB}:default:${acquiredAt}`;
    seeded[k] = {
      scopeKey: SCOPE_B,
      repo: REPO_B,
      number: 1000 + i,
      subscription_id: subB,
      subscriptionId: subB,
      slot: 'default',
      unit: 'Worker-B',
      acquired_at: acquiredAt,
      acquiredAt,
      expires_at: expiredAt,
      expiredAt,
    };
  }
  const oldestKey = Object.keys(seeded)[0];
  db.setKv(EXPIRED_OCC_KV, seeded, nowMs);

  const newestAcq = nowMs - 45 * 60_000;
  const newestKey = `${SCOPE_A}#9999:${subA}:default:${newestAcq}`;
  db.conn
    .prepare(
      `INSERT INTO worker_occupancy (
         member_id, subscription_id, scope_key, git_host, account_id, repo, number, slot,
         conversation_id, delivery_id, unit, target_node_id, target_host_id, acquired_at, expires_at, status
       ) VALUES (?, ?, ?, 'github.com', 'default', ?, ?, ?, 'c-new', 'd-new', ?, '', '', ?, ?, 'busy')`
    )
    .run('sensor-new', subA, SCOPE_A, REPO_A, 9999, 'default', 'Sensor', newestAcq, nowMs);
  occMod.reapExpiredOccupancyWithAlerts(db.conn, nowMs);

  const evictedStore = db.getKv(EXPIRED_OCC_KV, {});
  const evictedKeys = Object.keys(evictedStore);
  assert.ok(
    evictedKeys.length <= seedCount - 5 || (capCandidate > 0 && evictedKeys.length <= capCandidate),
    `expected capacity eviction to bound expired_occupancy_alerts (got ${evictedKeys.length} vs seeded ${seedCount})`
  );
  assert.equal(Object.hasOwn(evictedStore, oldestKey), false, 'oldest alert must be evicted first');
  assert.ok(Object.hasOwn(evictedStore, newestKey), 'newest unread alert must be preserved');
});

test('race: state.mjs buildUiState and operations/status.mjs opStatus reap before orchestrator tick without swallowing alerts', async (t) => {
  const { db, dir, secretsPath } = makeTempEnv(t, 'gtd-occ-race-');
  await loadOccupancyAlerts();
  await loadStallAlerts();

  const sensorSub = makeSensorSub();
  const controlSubA = makeControlSub();
  const controlSubB = makeControlSub({
    id: 'sub:acme__other-app:control',
    scopeKey: SCOPE_B,
    repo: REPO_B,
    channelId: 'C_CTRL_B',
    accountId: 'acct-ctrl-b',
    conversationId: 'conv-control-b',
  });
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [
      { scopeKey: SCOPE_A, repo: REPO_A, enabled: true },
      { scopeKey: SCOPE_B, repo: REPO_B, enabled: true },
    ],
    subscriptions: [sensorSub, controlSubA, controlSubB],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);
  setChannelSecret('acct-ctrl-b', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const realNow = Date.now();
  seedItem(db, { scopeKey: SCOPE_A, repo: REPO_A, number: 31, labels: ['stage:sensor', 'P1'], updatedAtMs: realNow - 60 * 60_000 });
  seedItem(db, { scopeKey: SCOPE_B, repo: REPO_B, number: 32, labels: ['stage:work', 'P1'], updatedAtMs: realNow - 60 * 60_000 });

  // Sub-case A: buildUiState (src/server/state.mjs) reaps expired busy rows before orchestrator tick
  const acq31 = realNow - 46 * 60_000;
  const acq32 = realNow - 50 * 60_000;
  db.acquireOccupancy({
    memberId: 'race-sensor-31',
    subscriptionId: sensorSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 31,
    slot: 'default',
    unit: 'Sensor',
    ttlMs: 45 * 60_000,
    nowMs: acq31,
  });
  db.acquireOccupancy({
    memberId: 'race-worker-32',
    subscriptionId: 'sub:acme__other-app:worker-pool',
    scopeKey: SCOPE_B,
    repo: REPO_B,
    number: 32,
    slot: 'slot-b',
    unit: 'Worker-B',
    ttlMs: 45 * 60_000,
    nowMs: acq32,
  });

  const execCalls = [];
  const execFn = async (_bin, args) => {
    execCalls.push(args);
    return { stdout: JSON.stringify({ login: 'octo', conversationId: 'conv-other' }), stderr: '' };
  };
  const hostAdapter = createMockHostAdapter({ execFn });
  const stateRuntime = createStateRuntime({
    hostAdapter,
    sidecarWatch: { health: (_db, _cfg, h) => h },
    slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
    server: {},
  });
  stateRuntime.buildUiState(db, cfg, {});
  assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM worker_occupancy').get().cnt, 0);

  const { slackPosts, fetchFn } = createSlackCapture();
  const desktopNotifications = [];
  const notifyFn = async (title, body) => desktopNotifications.push({ title, body });

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: realNow,
    execFn,
    notifyFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });

  const alert31 = slackPosts.filter((p) => String(p.text || '').includes('31') && p.channel === 'C_CTRL_A');
  assert.equal(alert31.length, 1, 'state.mjs reap must NOT swallow expired occupancy Slack alert');
  for (const token of ['Sensor', '31', 'default']) {
    assert.ok(String(alert31[0].text || '').includes(token), `expired alert missing ${token}`);
  }
  // elapsedMin may reflect TTL elapsed (45m) or wall elapsed at reap (46m)
  assert.match(String(alert31[0].text || ''), /\b4[56]\b/, 'expired alert missing elapsedMin (45 or 46)');
  assert.match(String(alert31[0].text || ''), /排查|挂死|中断|测试|会话/);
  assert.equal(desktopNotifications.length, 0, 'expired occupancy alert must be Slack-only');
  assert.equal(
    execCalls.some((args) => args.join(' ').includes('conv-control-a') || args.join(' ').includes('to: Control')),
    false,
    'expired occupancy alert must NOT wake Control session'
  );

  // SCOPE_B alert must remain intact until SCOPE_B tick runs
  const keyB32 = `${SCOPE_B}#32:sub:acme__other-app:worker-pool:slot-b:${acq32}`;
  assert.ok(Object.hasOwn(db.getKv(EXPIRED_OCC_KV, {}), keyB32));

  // Repeat SCOPE_A tick emits zero duplicates
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: realNow + 60_000,
    execFn,
    notifyFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.filter((p) => String(p.text || '').includes('31')).length, 1);

  // Sub-case B: opStatus (src/shared/operations/status.mjs) reaps before orchestrator tick
  seedItem(db, { scopeKey: SCOPE_A, repo: REPO_A, number: 33, labels: ['stage:sensor', 'P1'], updatedAtMs: realNow - 60 * 60_000 });
  db.acquireOccupancy({
    memberId: 'race-worker-33',
    subscriptionId: sensorSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 33,
    slot: 'default',
    unit: 'Worker-A',
    ttlMs: 45 * 60_000,
    nowMs: Date.now() - 48 * 60_000,
  });
  await opStatus(db, cfg, { execFn, hostAdapter, dataDir: dir, secretsPath });
  assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE number = 33').get().cnt, 0);

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: Date.now(),
    execFn,
    notifyFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  const alert33 = slackPosts.filter((p) => String(p.text || '').includes('33') && p.channel === 'C_CTRL_A');
  assert.equal(alert33.length, 1, 'opStatus reap must NOT swallow expired occupancy Slack alert');
  assert.ok(String(alert33[0].text || '').includes('Worker-A'));
  assert.ok(String(alert33[0].text || '').includes('default'));
  assert.match(String(alert33[0].text || ''), /排查|挂死|中断|测试|会话/);

  // Sub-case C: interleaved reap appends without clobbering earlier unread alerts; drain returns both for SCOPE_A only
  const tBase = Date.now() - 60 * 60_000;
  db.acquireOccupancy({ memberId: 'int-41', subscriptionId: sensorSub.id, scopeKey: SCOPE_A, repo: REPO_A, number: 41, slot: 'default', unit: 'Sensor', ttlMs: 45 * 60_000, nowMs: tBase });
  db.reapExpiredOccupancy(Date.now());
  db.acquireOccupancy({ memberId: 'int-42', subscriptionId: sensorSub.id, scopeKey: SCOPE_A, repo: REPO_A, number: 42, slot: 'default', unit: 'Sensor', ttlMs: 45 * 60_000, nowMs: tBase + 1000 });
  db.reapExpiredOccupancy(Date.now());
  const drainedBoth = db.drainExpiredOccupancyAlerts(SCOPE_A).map((e) => Number(e.number)).sort((a, b) => a - b);
  assert.deepEqual(drainedBoth, [41, 42]);
  assert.ok(Object.hasOwn(db.getKv(EXPIRED_OCC_KV, {}), keyB32), 'SCOPE_B alert must still survive interleaved SCOPE_A reaps/drains');
});

test('stall-alerts: DEFAULT_NO_PROGRESS_ALERT_MS=30m, Sensor no-lease alert without side effects, dedup, and restart reset', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-stall-30m-');
  const stallMod = await loadStallAlerts();
  assert.equal(stallMod.DEFAULT_NO_PROGRESS_ALERT_MS, 30 * 60_000);

  const sensorSub = makeSensorSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
    subscriptions: [sensorSub, controlSub],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_795_000_000_000;
  seedItem(db, {
    number: 50,
    labels: ['stage:sensor', 'P1'],
    updatedAtMs: T0,
  });
  db.acquireOccupancy({
    memberId: 'sensor-ephem-1',
    subscriptionId: sensorSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 50,
    slot: 'default',
    conversationId: 'conv-sensor-1',
    deliveryId: 'deliv-sensor-1',
    unit: 'Sensor',
    ttlMs: 60 * 60_000,
    nowMs: T0,
  });

  const execCalls = [];
  const execFn = async (bin, args) => {
    if (String(bin) === 'gh' || String(args?.[0] || '') === 'gh') {
      throw new Error('unexpected GitHub API call during stall-alert tick');
    }
    execCalls.push(args);
    return { stdout: JSON.stringify({ conversationId: 'conv-unexpected' }), stderr: '' };
  };
  const hostAdapter = createMockHostAdapter({ execFn });
  const { slackPosts, fetchFn } = createSlackCapture();
  const desktopNotifications = [];
  const notifyFn = async (title, body) => desktopNotifications.push({ title, body });

  // Below threshold (29m59.999s): zero alerts
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 30 * 60_000 - 1,
    execFn,
    notifyFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 0);
  assert.equal(
    db.conn.prepare(`SELECT COUNT(*) AS cnt FROM channel_escalation_log WHERE stage = 'no_progress_warning'`).get().cnt,
    0
  );

  // At 30m: single no_progress_warning Slack alert, zero side effects
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 30 * 60_000,
    execFn,
    notifyFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 1, 'expected exactly 1 no_progress_warning Slack alert at 30m');
  const firstAlertText = String(slackPosts[0].text || '');
  for (const token of ['Sensor', '50', 'default', '30']) {
    assert.ok(firstAlertText.includes(token), `no_progress_warning alert missing ${token}`);
  }
  const escRows = db.conn
    .prepare(`SELECT stage, number FROM channel_escalation_log WHERE stage = 'no_progress_warning'`)
    .all();
  assert.equal(escRows.length, 1);
  assert.equal(Number(escRows[0].number), 50);

  // Forbidden side effects: no Control wake, no desktop notify, no occupancy deletion, no stage:blocked
  assert.equal(desktopNotifications.length, 0);
  assert.equal(
    execCalls.some((args) => args.join(' ').includes('conv-control-a') || args.join(' ').includes('to: Control')),
    false,
    'no_progress_warning must NOT wake Control session'
  );
  assert.equal(
    db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 50, nowMs: T0 + 30 * 60_000 }).length,
    1,
    'no_progress_warning must NOT delete unexpired worker_occupancy'
  );
  assert.deepEqual(db.getRepoItem(SCOPE_A, 50).labels, ['stage:sensor', 'P1']);

  const dedupAfterFirst = db.getKv(NO_PROGRESS_DEDUP_KV, {});
  const session1Keys = [
    ...findDedupKeys(dedupAfterFirst, String(T0)),
    ...findDedupKeys(dedupAfterFirst, 'deliv-sensor-1'),
  ];
  assert.ok(session1Keys.length >= 1, 'no_progress_alert_dedup key must include acquired_at or delivery_id');

  // Repeat tick at 35m: no duplicate alert
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 35 * 60_000,
    execFn,
    notifyFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 1, 'same occupancy must not emit duplicate no_progress_warning');

  // Restarted Sensor session on same Issue #50 gets independent 30m timer and cleans old dedup key
  db.releaseOccupancy({ subscriptionId: sensorSub.id, scopeKey: SCOPE_A, number: 50 });
  const T1 = T0 + 40 * 60_000;
  db.acquireOccupancy({
    memberId: 'sensor-ephem-2',
    subscriptionId: sensorSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 50,
    slot: 'default',
    conversationId: 'conv-sensor-2',
    deliveryId: 'deliv-sensor-2',
    unit: 'Sensor',
    ttlMs: 60 * 60_000,
    nowMs: T1,
  });

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T1 + 1000,
    execFn,
    notifyFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  const dedupAfterRestart = db.getKv(NO_PROGRESS_DEDUP_KV, {});
  assert.equal(findDedupKeys(dedupAfterRestart, String(T0)).length, 0, 'old session acquired_at dedup key should be cleaned');
  assert.equal(findDedupKeys(dedupAfterRestart, 'deliv-sensor-1').length, 0, 'old session delivery_id dedup key should be cleaned');
  assert.equal(slackPosts.length, 1, 'restarted session must not immediately alert');

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T1 + 30 * 60_000 - 1,
    execFn,
    notifyFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 1, 'restarted session still below 30m');

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T1 + 30 * 60_000,
    execFn,
    notifyFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 2, 'restarted Sensor session MUST emit its own independent 30m alert');
});

test('stall-alerts: cfg.noProgressAlertMin override, repo_events & linked PR activity suppression, and cleanup on stage-leave/close', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-stall-activity-');
  await loadStallAlerts();

  const workerSub = makeWorkerSub();
  const controlSub = makeControlSub();
  const cfg = {
    ...normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
      subscriptions: [workerSub, controlSub],
    }),
    noProgressAlertMin: 10,
  };
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_796_000_000_000;
  // #60: suppressed by recent repo_events.created_at_ms
  seedItem(db, { number: 60, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  db.upsertRepoEvents(SCOPE_A, 60, [
    {
      event_uid: 'comment:60-progress',
      event_type: 'comment',
      author_login: 'octo',
      body: 'working on fix',
      created_at_iso: new Date(T0 + 6 * 60_000).toISOString(),
      created_at_ms: T0 + 6 * 60_000,
    },
  ]);
  db.acquireOccupancy({
    memberId: 'worker-a',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 60,
    slot: 'default',
    deliveryId: 'deliv-60',
    unit: 'Worker-A',
    ttlMs: 60 * 60_000,
    nowMs: T0,
  });

  // #61: suppressed by linked PR body ("Closes #61") updated_at_ms
  seedItem(db, { number: 61, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  seedItem(db, {
    number: 161,
    kind: 'pr',
    title: 'fix: resolve issue',
    body: 'Closes #61',
    labels: [],
    updatedAtMs: T0 + 8 * 60_000,
  });
  db.acquireOccupancy({
    memberId: 'worker-b',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 61,
    slot: 'default',
    deliveryId: 'deliv-61',
    unit: 'Worker-B',
    ttlMs: 60 * 60_000,
    nowMs: T0,
  });

  // #62: suppressed by linked PR title ("(#62)") via extractLinkedIssueNumbers
  seedItem(db, { number: 62, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  seedItem(db, {
    number: 162,
    kind: 'pr',
    title: 'feat: progress update (#62)',
    body: 'WIP',
    labels: [],
    updatedAtMs: T0 + 9 * 60_000,
  });
  db.acquireOccupancy({
    memberId: 'worker-c',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 62,
    slot: 'default',
    deliveryId: 'deliv-62',
    unit: 'Worker-C',
    ttlMs: 60 * 60_000,
    nowMs: T0,
  });

  const execFn = async () => ({ stdout: '{}', stderr: '' });
  const hostAdapter = createMockHostAdapter({ execFn });
  const { slackPosts, fetchFn } = createSlackCapture();

  // At T0 + 12m: all three suppressed (#60 event at +6m, #61 PR at +8m, #62 PR at +9m)
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 12 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 0, 'recent event or linked PR update must suppress no_progress_warning');

  // At T0 + 16m: only #60 crosses 10m since event (+6m -> +16m)
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 16 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 1);
  assert.ok(String(slackPosts[0].text || '').includes('60'));

  // At T0 + 18m: #61 crosses 10m since linked PR update (+8m -> +18m); #62 still suppressed (+9m)
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 18 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 2);
  assert.ok(String(slackPosts[1].text || '').includes('61'));

  // Seed unrelated foreign repo dedup entry to verify cleanup is scopeKey-isolated
  seedForeignDedupEntry(db, `999:sub-b:default:${T0 - 9999}`, { alertedAt: T0 }, T0 + 18 * 60_000);

  // Move #60 out of stage:work -> stage:judge (while occupancy still busy) and close #61
  seedItem(db, { number: 60, labels: ['stage:judge', 'P1'], updatedAtMs: T0 + 19 * 60_000 });
  seedItem(db, { number: 61, labels: ['stage:work', 'P1'], state: 'closed', updatedAtMs: T0 + 19 * 60_000 });

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 19 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  const afterCleanup = db.getKv(NO_PROGRESS_DEDUP_KV, {});
  assert.equal(
    findDedupKeys(afterCleanup, /(?:^|[#:])60(?::|$)|deliv-60/).length,
    0,
    'dedup entry must be cleaned when issue leaves stage even before occupancy expires'
  );
  assert.equal(
    findDedupKeys(afterCleanup, /(?:^|[#:])61(?::|$)|deliv-61/).length,
    0,
    'dedup entry must be cleaned when issue closes'
  );
  assert.ok(
    findDedupKeys(afterCleanup, /(?:^|[#:])999(?::|$)/).length >= 1,
    'cleanup for SCOPE_A must NOT delete SCOPE_B dedup entries'
  );
});

test('templates: worker releases GitHub CAS lease with exit code 0 before stage:judge; sensor & worker include --test-timeout guardrails', () => {
  const files = buildFactoryScaffoldFiles('acme/watchdog-app', {
    authLogin: 'octo',
    cliCommand: 'node /opt/gtd/bin/dispatch.mjs',
  });
  const workerMd = files.find((f) => f.relPath === 'factory/playbooks/worker.md')?.content || '';
  const sensorMd = files.find((f) => f.relPath === 'factory/playbooks/sensor.md')?.content || '';

  assert.equal(workerMd, renderWorkerPlaybook('acme/watchdog-app'));

  // Worker playbook: release GitHub CAS lease and verify exit code 0 BEFORE transitioning to stage:judge
  assert.match(workerMd, /GitHub CAS 租约/);
  const releaseCmd = 'node factory/runner/lease.mjs release --issue <N> --unit Worker-A --slot default';
  const releaseIdx = workerMd.indexOf(releaseCmd);
  const exitCodeMatch = /退出码[^\n]{0,16}`?0`?|`?0`?[^\n]{0,16}退出码/.exec(workerMd);
  const stageJudgePhrase = '将关联 Issue 流转到 `stage:judge`';
  const stageJudgeIdx = workerMd.indexOf(stageJudgePhrase);

  assert.ok(releaseIdx >= 0, 'worker playbook must include exact lease.mjs release command');
  assert.ok(exitCodeMatch, 'worker playbook must require checking exit code 0 on lease release');
  assert.ok(stageJudgeIdx >= 0, 'worker playbook must keep exact phrase for rework-circuit-breaker compatibility');
  assert.ok(
    releaseIdx < stageJudgeIdx,
    'worker playbook must release GitHub CAS lease BEFORE moving Issue to stage:judge'
  );
  assert.ok(
    exitCodeMatch.index < stageJudgeIdx,
    'worker playbook must verify exit code 0 BEFORE moving Issue to stage:judge'
  );

  // Test timeout guardrails in both sensor.md and worker.md
  for (const [name, md] of [
    ['sensor.md', sensorMd],
    ['worker.md', workerMd],
  ]) {
    assert.match(md, /--test-timeout/, `${name} must include --test-timeout guardrail`);
    assert.match(md, /聚焦|拆分|挂死|超时/, `${name} must guide splitting hung suites or focusing tests`);
  }
});

test('boundary: file budgets, coordination/SAVEPOINT/extractLinkedIssueNumbers reuse, and static hygiene', () => {
  const occPath = path.join(PROJECT_ROOT, 'src/shared/db/occupancy-alerts.mjs');
  const stallPath = path.join(PROJECT_ROOT, 'src/shared/stall-alerts.mjs');
  const layer2Path = path.join(PROJECT_ROOT, 'src/shared/db/layer2-subscriptions.mjs');
  const dbPath = path.join(PROJECT_ROOT, 'src/shared/db.mjs');
  const orchPath = path.join(PROJECT_ROOT, 'src/shared/orchestrator.mjs');
  const scaffoldPath = path.join(PROJECT_ROOT, 'src/shared/factory-scaffold.mjs');

  assert.equal(fs.existsSync(occPath), true, 'src/shared/db/occupancy-alerts.mjs must exist');
  assert.equal(fs.existsSync(stallPath), true, 'src/shared/stall-alerts.mjs must exist');

  const occSrc = fs.readFileSync(occPath, 'utf8');
  const stallSrc = fs.readFileSync(stallPath, 'utf8');
  const layer2Src = fs.readFileSync(layer2Path, 'utf8');
  const dbSrc = fs.readFileSync(dbPath, 'utf8');
  const scaffoldSrc = fs.readFileSync(scaffoldPath, 'utf8');

  assert.match(occSrc, /import\s*\{[^}]*\bgetKv\b[^}]*\}\s*from\s*['"]\.\/coordination\.mjs['"]/);
  assert.match(occSrc, /import\s*\{[^}]*\bsetKv\b[^}]*\}\s*from\s*['"]\.\/coordination\.mjs['"]/);
  assert.match(occSrc, /\bSAVEPOINT\b/i);
  assert.match(
    layer2Src,
    /export\s*\{\s*reapExpiredOccupancyWithAlerts\s+as\s+reapExpiredOccupancy\s*\}\s*from\s*['"]\.\/occupancy-alerts\.mjs['"]/
  );
  assert.match(dbSrc, /\bdrainExpiredOccupancyAlerts\s*\(/);
  assert.equal(occSrc.includes('ackExpiredOccupancyAlerts'), false, 'single drain path must not retain ackExpiredOccupancyAlerts');
  assert.equal(dbSrc.includes('ackExpiredOccupancyAlerts'), false, 'DispatchDb must not expose ackExpiredOccupancyAlerts');
  assert.equal(stallSrc.includes('ackExpiredOccupancyAlerts'), false, 'stall-alerts.mjs must not reference ackExpiredOccupancyAlerts');
  assert.equal(stallSrc.includes('requeueEntries'), false, 'stall-alerts.mjs must not use bare KV requeue backfill');
  assert.equal(stallSrc.includes('listRepoEvents'), false, 'stall-alerts.mjs must not retain listRepoEvents fallback');
  assert.match(
    stallSrc,
    /import\s*\{[^}]*\bextractLinkedIssueNumbers\b[^}]*\}\s*from\s*['"]\.\/channels\/engine\/anchoring\.mjs['"]/
  );
  assert.equal(/close\[sd\]\?|fix\(\?:e\[sd\]\)\?/.test(stallSrc), false, 'stall-alerts.mjs must not re-implement PR-issue regex');

  assert.ok(countFileLines(occSrc) <= 800, 'occupancy-alerts.mjs must be <= 800 lines');
  assert.ok(countFileLines(stallSrc) <= 800, 'stall-alerts.mjs must be <= 800 lines');
  assert.ok(countFileLines(layer2Src) <= 824, 'layer2-subscriptions.mjs must be <= 824 lines');
  assert.ok(countFileLines(dbSrc) <= 800, 'db.mjs must be <= 800 lines');
  assert.ok(countFileLines(scaffoldSrc) <= 800, 'factory-scaffold.mjs must be <= 800 lines');

  const orchLines = countFileLines(fs.readFileSync(orchPath, 'utf8'));
  assert.ok(orchLines <= ORCH_HARD_CAP, `orchestrator.mjs (${orchLines}) must be <= ${ORCH_HARD_CAP}`);
  assert.ok(
    orchLines <= ORCH_BASE_LINES_AT_E05C398 + ORCH_MAX_NET_INCREASE,
    `orchestrator.mjs (${orchLines}) must stay within +${ORCH_MAX_NET_INCREASE} net lines over ${ORCH_BASE_LINES_AT_E05C398}`
  );

  for (const [label, src] of [
    ['occupancy-alerts.mjs', occSrc],
    ['stall-alerts.mjs', stallSrc],
    ['factory-scaffold.mjs', scaffoldSrc],
  ]) {
    assert.equal(src.includes(MIDDLE_DOT), false, `${label} must not contain U+00B7 middle dot`);
  }
});

test('rework: >200 repo_events do not truncate MAX(created_at_ms); 201st event at T+29m suppresses T+30m alert and fires once at T+59m', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-stall-ev201-');
  const sensorSub = makeSensorSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
    subscriptions: [sensorSub, controlSub],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_797_000_000_000;
  seedItem(db, { number: 70, labels: ['stage:sensor', 'P1'], updatedAtMs: T0 });

  // Insert 200 older events before T0, plus the 201st event at T0 + 29m
  const oldEvents = [];
  for (let i = 0; i < 200; i += 1) {
    const evMs = T0 - (200 - i) * 1000;
    oldEvents.push({
      event_uid: `comment:old-${String(i).padStart(3, '0')}`,
      event_type: 'comment',
      author_login: 'octo',
      body: `old comment ${i}`,
      created_at_iso: new Date(evMs).toISOString(),
      created_at_ms: evMs,
    });
  }
  db.upsertRepoEvents(SCOPE_A, 70, oldEvents);
  db.acquireOccupancy({
    memberId: 'sensor-ev201',
    subscriptionId: sensorSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 70,
    slot: 'default',
    deliveryId: 'deliv-ev201',
    unit: 'Sensor',
    ttlMs: 90 * 60_000,
    nowMs: T0,
  });
  db.upsertRepoEvents(SCOPE_A, 70, [
    {
      event_uid: 'comment:latest-201',
      event_type: 'comment',
      author_login: 'octo',
      body: '201st event progress',
      created_at_iso: new Date(T0 + 29 * 60_000).toISOString(),
      created_at_ms: T0 + 29 * 60_000,
    },
  ]);

  const execFn = async () => ({ stdout: '{}', stderr: '' });
  const hostAdapter = createMockHostAdapter({ execFn });
  const { slackPosts, fetchFn } = createSlackCapture();

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 30 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 0, '201st event at T+29m must suppress alert at T+30m');
  assert.equal(
    findDedupKeys(db.getKv(NO_PROGRESS_DEDUP_KV, {}), 'deliv-ev201').length,
    0,
    'suppressed tick must not pre-consume no_progress_alert_dedup key'
  );

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 59 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 1, 'alert must fire once at T+59m (30m after 201st event)');
});

test('rework: linked PR outside 300-item preload window suppresses false T+30m alert with zero GitHub API calls', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-stall-pr300-');
  const sensorSub = makeSensorSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
    subscriptions: [sensorSub, controlSub],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_797_100_000_000;
  seedItem(db, { number: 50, labels: ['stage:sensor', 'P1'], updatedAtMs: T0 });
  seedItem(db, {
    number: 501,
    kind: 'pr',
    title: 'fix: progress',
    body: 'Closes #50',
    labels: [],
    updatedAtMs: T0 + 29 * 60_000,
  });
  // Push PR #501 outside orchestrator's 300-item preload limit with 300 newer closed issues
  for (let i = 0; i < 300; i += 1) {
    seedItem(db, {
      number: 1000 + i,
      kind: 'issue',
      state: 'closed',
      labels: ['P1'],
      updatedAtMs: T0 + 29 * 60_000 + 1,
    });
  }
  assert.equal(
    db.listRepoItems({ scopeKey: SCOPE_A, limit: 300 }).some((it) => it.number === 501),
    false,
    'precondition: PR #501 must sit outside the 300-item preload window'
  );

  db.acquireOccupancy({
    memberId: 'sensor-pr300',
    subscriptionId: sensorSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 50,
    slot: 'default',
    deliveryId: 'deliv-pr300',
    unit: 'Sensor',
    ttlMs: 90 * 60_000,
    nowMs: T0,
  });

  const execFn = async (bin, args) => {
    if (String(bin) === 'gh' || String(args?.[0] || '') === 'gh') {
      throw new Error('unexpected GitHub API call');
    }
    return { stdout: '{}', stderr: '' };
  };
  const hostAdapter = createMockHostAdapter({ execFn });
  const { slackPosts, fetchFn } = createSlackCapture();

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 30 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 0, 'linked PR updated at T+29m outside 300-item preload must suppress T+30m alert');

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 59 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 1, 'alert must fire once at T+59m (30m after linked PR update)');
});

test('rework: loadConfig and saveConfig preserve positive noProgressAlertMin across disk round-trip and tick', async (t) => {
  const { db, dir, secretsPath } = makeTempEnv(t, 'gtd-stall-cfg-');
  const cfgPath = path.join(dir, 'config.json');
  const sensorSub = makeSensorSub();
  const controlSub = makeControlSub();

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 1,
      dispatchEnabled: true,
      notifyDesktop: false,
      noProgressAlertMin: 10,
      repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
      subscriptions: [sensorSub, controlSub],
    }),
    'utf8'
  );

  const loaded = loadConfig(cfgPath);
  assert.equal(loaded.noProgressAlertMin, 10);
  const saved = saveConfig(loaded, cfgPath);
  assert.equal(saved.noProgressAlertMin, 10);
  const reloaded = loadConfig(cfgPath);
  assert.equal(reloaded.noProgressAlertMin, 10);

  // Invalid values must be discarded and fall back to default 30m
  for (const badVal of [0, -5, 'abc', null, true]) {
    assert.equal(normalizeConfig({ noProgressAlertMin: badVal }).noProgressAlertMin, undefined);
  }

  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);
  const T0 = 1_797_200_000_000;
  seedItem(db, { number: 80, labels: ['stage:sensor', 'P1'], updatedAtMs: T0 });
  db.acquireOccupancy({
    memberId: 'sensor-cfg',
    subscriptionId: sensorSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 80,
    slot: 'default',
    deliveryId: 'deliv-cfg',
    unit: 'Sensor',
    ttlMs: 60 * 60_000,
    nowMs: T0,
  });

  const execFn = async () => ({ stdout: '{}', stderr: '' });
  const hostAdapter = createMockHostAdapter({ execFn });
  const { slackPosts, fetchFn } = createSlackCapture();

  await evaluateAndDispatchRepo(db, reloaded, reloaded.repos[0], {
    nowMs: T0 + 10 * 60_000 - 1,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 0);

  await evaluateAndDispatchRepo(db, reloaded, reloaded.repos[0], {
    nowMs: T0 + 10 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 1, 'reloaded cfg.noProgressAlertMin=10 must trigger at T+10m');

  await evaluateAndDispatchRepo(db, reloaded, reloaded.repos[0], {
    nowMs: T0 + 30 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(slackPosts.length, 1, 'dedup must prevent duplicate alert at T+30m');
});

test('rework: expired occupancy alerts survive Slack failure and mid-batch abort, retry & dedup on recovery, and isolate scopes', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-occ-retry-');
  const { evaluateStallAndOccupancyAlerts } = await loadStallAlerts();
  const sensorSub = makeSensorSub();
  const controlSubA = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [
      { scopeKey: SCOPE_A, repo: REPO_A, enabled: true },
      { scopeKey: SCOPE_B, repo: REPO_B, enabled: true },
    ],
    subscriptions: [sensorSub, controlSubA],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_797_300_000_000;
  const acqA = T0;
  const acqB = T0 - 60_000;
  const keyA = `${SCOPE_A}#91:${sensorSub.id}:default:${acqA}`;
  const keyB = `${SCOPE_B}#92:sub:acme__other-app:worker-pool:default:${acqB}`;

  seedItem(db, { number: 91, labels: ['stage:sensor', 'P1'], updatedAtMs: T0 });
  db.acquireOccupancy({
    memberId: 'sensor-retry-91',
    subscriptionId: sensorSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 91,
    slot: 'default',
    unit: 'Sensor',
    ttlMs: 45 * 60_000,
    nowMs: acqA,
  });
  db.acquireOccupancy({
    memberId: 'worker-other-92',
    subscriptionId: 'sub:acme__other-app:worker-pool',
    scopeKey: SCOPE_B,
    repo: REPO_B,
    number: 92,
    slot: 'default',
    unit: 'Worker-B',
    ttlMs: 45 * 60_000,
    nowMs: acqB,
  });

  const tReap = T0 + 45 * 60_000;
  db.reapExpiredOccupancy(tReap);
  assert.ok(Object.hasOwn(db.getKv(EXPIRED_OCC_KV, {}), keyA));
  assert.ok(Object.hasOwn(db.getKv(EXPIRED_OCC_KV, {}), keyB));

  let slackFailMode = true;
  let attempts = 0;
  const delivered = [];
  const fetchFn = async (url, init = {}) => {
    if (String(url).endsWith('/chat.postMessage')) {
      attempts += 1;
      if (slackFailMode) {
        return { ok: false, status: 429, json: async () => ({ ok: false, error: 'ratelimited' }) };
      }
      const body = JSON.parse(init.body || '{}');
      delivered.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true, channel: body.channel, ts: `4000.${delivered.length}` }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const execFn = async () => ({ stdout: '{}', stderr: '' });
  const hostAdapter = createMockHostAdapter({ execFn });

  // First tick: Slack fails -> KV entry MUST NOT be removed
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: tReap,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  const attemptsAfterFail = attempts;
  assert.ok(attemptsAfterFail >= 1);
  assert.equal(delivered.length, 0);
  const escAfterFail = db.conn.prepare(`SELECT status FROM channel_escalation_log WHERE number = 91`).get();
  assert.equal(escAfterFail?.status, 'failed');
  assert.ok(Object.hasOwn(db.getKv(EXPIRED_OCC_KV, {}), keyA), 'failed alert must remain in KV');
  assert.ok(Object.hasOwn(db.getKv(EXPIRED_OCC_KV, {}), keyB), 'other scope alert must remain intact');

  // Within cooldown (tReap + 30s): deferred status must also keep entry in KV
  slackFailMode = false;
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: tReap + 30_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(delivered.length, 0);
  assert.ok(Object.hasOwn(db.getKv(EXPIRED_OCC_KV, {}), keyA), 'deferred alert must remain in KV');

  // Recovery tick at +47m: succeeds once and acks KV; subsequent +49m tick sends zero duplicates
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 47 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(delivered.length, 1, 'recovered tick must deliver the preserved alert');
  assert.equal(Object.hasOwn(db.getKv(EXPIRED_OCC_KV, {}), keyA), false, 'acked alert must be removed from KV');
  assert.ok(Object.hasOwn(db.getKv(EXPIRED_OCC_KV, {}), keyB), 'SCOPE_B alert must remain untouched');

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 49 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(delivered.length, 1, 'already delivered alert must not re-send at +49m');

  // Mid-batch abort: item 1 succeeds (acked), item 2 throws -> item 2 AND unprocessed item 3 stay in KV
  const tBatch = T0 + 50 * 60_000;
  for (const num of [93, 94, 95]) {
    db.acquireOccupancy({
      memberId: `batch-${num}`,
      subscriptionId: sensorSub.id,
      scopeKey: SCOPE_A,
      repo: REPO_A,
      number: num,
      slot: 'default',
      unit: 'Sensor',
      ttlMs: 60_000,
      nowMs: tBatch + num,
    });
  }
  db.reapExpiredOccupancy(tBatch + 65_000);

  await assert.rejects(
    () =>
      evaluateStallAndOccupancyAlerts({
        db,
        cfg,
        scopeKey: SCOPE_A,
        repo: REPO_A,
        nowMs: tBatch + 65_000,
        onAlert: async (payload) => {
          if (payload.number === 94) throw new Error('simulated mid-batch crash');
          return { ok: true, status: 'sent' };
        },
      }),
    /simulated mid-batch crash/
  );
  const kvAfterCrash = db.getKv(EXPIRED_OCC_KV, {});
  assert.equal(Object.hasOwn(kvAfterCrash, `${SCOPE_A}#93:${sensorSub.id}:default:${tBatch + 93}`), false);
  assert.ok(Object.hasOwn(kvAfterCrash, `${SCOPE_A}#94:${sensorSub.id}:default:${tBatch + 94}`));
  assert.ok(Object.hasOwn(kvAfterCrash, `${SCOPE_A}#95:${sensorSub.id}:default:${tBatch + 95}`));
  assert.ok(Object.hasOwn(kvAfterCrash, keyB), 'mid-batch ack must preserve SCOPE_B entry');
});

test('rework r2: real evaluateAndDispatchRepo tick uses single peek + key-filtered drain path and enforces 1000-entry cap on concurrent reap', async (t) => {
  const { db, dbPath, secretsPath } = makeTempEnv(t, 'gtd-occ-r2-');
  const sensorSub = makeSensorSub();
  const controlSubA = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [
      { scopeKey: SCOPE_A, repo: REPO_A, enabled: true },
      { scopeKey: SCOPE_B, repo: REPO_B, enabled: true },
    ],
    subscriptions: [sensorSub, controlSubA],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_798_000_000_000;
  const execFn = async () => ({ stdout: '{}', stderr: '' });
  const hostAdapter = createMockHostAdapter({ execFn });

  // Part A: real tick invokes peekExpiredOccupancyAlerts (1x) + drainExpiredOccupancyAlerts(keys) (1x)
  seedItem(db, { number: 96, labels: ['stage:sensor', 'P1'], updatedAtMs: T0 });
  const acq96 = T0;
  const key96 = `${SCOPE_A}#96:${sensorSub.id}:default:${acq96}`;
  db.acquireOccupancy({
    memberId: 'sensor-96',
    subscriptionId: sensorSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 96,
    slot: 'default',
    unit: 'Sensor',
    ttlMs: 45 * 60_000,
    nowMs: acq96,
  });
  db.reapExpiredOccupancy(T0 + 45 * 60_000);

  let peekCalls = 0;
  const drainInvocations = [];
  const origPeek = db.peekExpiredOccupancyAlerts.bind(db);
  const origDrain = db.drainExpiredOccupancyAlerts.bind(db);
  db.peekExpiredOccupancyAlerts = (sk) => {
    peekCalls += 1;
    return origPeek(sk);
  };
  db.drainExpiredOccupancyAlerts = (sk, nowArg, optsArg) => {
    drainInvocations.push({ sk, nowArg, optsArg });
    return origDrain(sk, nowArg, optsArg);
  };

  let concurrentInsertedDuringSend = false;
  const acq97 = T0 + 1000;
  const key97 = `${SCOPE_A}#97:${sensorSub.id}:default:${acq97}`;
  const acq98 = T0 + 2000;
  const key98 = `${SCOPE_B}#98:sub:acme__other-app:worker-pool:default:${acq98}`;
  const deliveredA = [];
  const fetchSuccessConcurrent = async (url, init = {}) => {
    if (String(url).endsWith('/chat.postMessage')) {
      if (!concurrentInsertedDuringSend) {
        concurrentInsertedDuringSend = true;
        const db2 = new DispatchDb(dbPath);
        try {
          db2.acquireOccupancy({
            memberId: 'sensor-97',
            subscriptionId: sensorSub.id,
            scopeKey: SCOPE_A,
            repo: REPO_A,
            number: 97,
            slot: 'default',
            unit: 'Sensor',
            ttlMs: 45 * 60_000,
            nowMs: acq97,
          });
          db2.acquireOccupancy({
            memberId: 'worker-98',
            subscriptionId: 'sub:acme__other-app:worker-pool',
            scopeKey: SCOPE_B,
            repo: REPO_B,
            number: 98,
            slot: 'default',
            unit: 'Worker-B',
            ttlMs: 45 * 60_000,
            nowMs: acq98,
          });
          db2.reapExpiredOccupancy(T0 + 45 * 60_000 + 3000);
        } finally {
          db2.close();
        }
      }
      const body = JSON.parse(init.body || '{}');
      deliveredA.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true, channel: body.channel, ts: `5000.${deliveredA.length}` }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  seedItem(db, { number: 97, labels: ['stage:sensor', 'P1'], updatedAtMs: T0 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 45 * 60_000 + 3000,
    execFn,
    fetchFn: fetchSuccessConcurrent,
    secretsPath,
    hostAdapter,
  });

  assert.equal(deliveredA.length, 1);
  assert.equal(peekCalls, 1, 'real tick must call peekExpiredOccupancyAlerts once');
  assert.equal(drainInvocations.length, 1, 'real tick must call drainExpiredOccupancyAlerts once');
  assert.deepEqual(drainInvocations[0].optsArg, { keys: [key96] }, 'drain must target only delivered keys');

  const kvAfterConcurrent = db.getKv(EXPIRED_OCC_KV, {});
  assert.equal(Object.hasOwn(kvAfterConcurrent, key96), false, 'delivered key96 must be drained');
  assert.ok(Object.hasOwn(kvAfterConcurrent, key97), 'concurrently reaped SCOPE_A key97 must survive');
  assert.ok(Object.hasOwn(kvAfterConcurrent, key98), 'concurrently reaped SCOPE_B key98 must survive');

  // Next tick delivers #97 once and keeps #98 intact
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 46 * 60_000,
    execFn,
    fetchFn: fetchSuccessConcurrent,
    secretsPath,
    hostAdapter,
  });
  assert.equal(deliveredA.length, 2);
  assert.ok(String(deliveredA[1].text || '').includes('97'));
  const kvAfterSecondTick = db.getKv(EXPIRED_OCC_KV, {});
  assert.equal(Object.hasOwn(kvAfterSecondTick, key97), false);
  assert.ok(Object.hasOwn(kvAfterSecondTick, key98));

  // Part B: Slack failure during concurrent 1000-entry SCOPE_B reap enforces MAX_EXPIRED_OCCUPANCY_ALERTS (1000)
  db.setKv(EXPIRED_OCC_KV, {}, T0 + 46 * 60_000);
  seedItem(db, { number: 99, labels: ['stage:sensor', 'P1'], updatedAtMs: T0 });
  const acq99 = T0 + 46 * 60_000;
  db.acquireOccupancy({
    memberId: 'sensor-99',
    subscriptionId: sensorSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 99,
    slot: 'default',
    unit: 'Sensor',
    ttlMs: 45 * 60_000,
    nowMs: acq99,
  });
  const tReap99 = acq99 + 45 * 60_000;
  db.reapExpiredOccupancy(tReap99);

  let injectedCapB = false;
  const fetchFailWithConcurrent1000 = async (url) => {
    if (String(url).endsWith('/chat.postMessage')) {
      if (!injectedCapB) {
        injectedCapB = true;
        const db2 = new DispatchDb(dbPath);
        try {
          db2.conn.exec('BEGIN IMMEDIATE');
          try {
            const stmt = db2.conn.prepare(
              `INSERT INTO worker_occupancy (
                 member_id, subscription_id, scope_key, git_host, account_id, repo, number, slot,
                 conversation_id, delivery_id, unit, target_node_id, target_host_id, acquired_at, expires_at, status
               ) VALUES (?, ?, ?, 'github.com', 'default', ?, ?, ?, ?, ?, ?, '', '', ?, ?, 'busy')`
            );
            for (let i = 0; i < 1000; i += 1) {
              const acq = acq99 + 60_000 + i;
              stmt.run(
                `cap-b-${i}`,
                'sub:acme__other-app:worker-pool',
                SCOPE_B,
                REPO_B,
                2000 + i,
                'default',
                `c-b-${i}`,
                `d-b-${i}`,
                'Worker-B',
                acq,
                tReap99 + 60_000
              );
            }
            db2.reapExpiredOccupancy(tReap99 + 60_000);
            db2.conn.exec('COMMIT');
          } catch (err) {
            db2.conn.exec('ROLLBACK');
            throw err;
          }
        } finally {
          db2.close();
        }
      }
      return { ok: false, status: 429, json: async () => ({ ok: false, error: 'ratelimited' }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: tReap99 + 60_000,
    execFn,
    fetchFn: fetchFailWithConcurrent1000,
    secretsPath,
    hostAdapter,
  });

  const kvAfterCapFail = db.getKv(EXPIRED_OCC_KV, {});
  const allKeysAfterCap = Object.keys(kvAfterCapFail);
  assert.equal(allKeysAfterCap.length, 1000, 'concurrent 1000-entry reap + Slack failure MUST NOT exceed 1000 cap');
  assert.equal(
    allKeysAfterCap.every((k) => k.startsWith(`${SCOPE_B}#`)),
    true,
    'newer 1000 SCOPE_B records must all be retained when older SCOPE_A record fails'
  );
});

function makeJudgeSub({
  id = 'sub:acme__watchdog-app:judge',
  scopeKey = SCOPE_A,
  repo = REPO_A,
} = {}) {
  return {
    id,
    scopeKey,
    repo,
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    enabled: true,
    routeMode: 'ephemeral',
    conversationId: '',
    model: 'pro',
    fallbackModels: [],
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue', 'pr'],
      allLabels: ['stage:judge'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['judge'],
      respectLeases: true,
    },
  };
}

function makeChallengerSub({
  id = 'sub:acme__watchdog-app:challenger',
  scopeKey = SCOPE_A,
  repo = REPO_A,
} = {}) {
  return {
    id,
    scopeKey,
    repo,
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
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:judge'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      respectLeases: true,
    },
    specialist: {
      readOnly: true,
      triggerStage: 'stage:judge',
      cleanupPolicy: 'archive',
      maxRounds: 2,
      builtinTemplate: 'challenger',
    },
  };
}

function makeLeaseComment478({
  eventUid,
  number,
  slot = 'default',
  unit = 'Worker-A',
  subscriptionId = '',
  nonce,
  status = 'active',
  acquiredAtMs,
  expiresAtMs,
}) {
  const payload = {
    issue: number,
    slot,
    unit,
    ...(subscriptionId ? { subscriptionId } : {}),
    model: 'gemini',
    nonce,
    status,
    acquiredAt: new Date(acquiredAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
  return {
    event_uid: eventUid,
    event_type: 'comment',
    author_login: 'octo',
    body: `<!-- factory:lease ${JSON.stringify(payload)} -->`,
    created_at_iso: new Date(acquiredAtMs).toISOString(),
    created_at_ms: acquiredAtMs,
  };
}

function seedDispatchLog478(
  db,
  {
    eventKey,
    subscriptionId,
    scopeKey = SCOPE_A,
    repo = REPO_A,
    number,
    unit = 'Worker-A',
    slot = 'default',
    status = 'unconfirmed',
    targetConversationId = '',
    deliveryId = '',
    createdAt,
  }
) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId,
    scopeKey,
    gitHost: 'github.com',
    accountId: 'default',
    repo,
    number,
    unit,
    slot,
    routeMode: 'ephemeral',
    ruleReason: 'stage_enter',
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
      detail: `seed:${status}`,
    },
    createdAt
  );
  return db.getDispatchByEventKey(eventKey);
}

function writeAntigravityTranscript478(convId, mtimeMs) {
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
  fs.writeFileSync(transcriptPath, '{"event":"agent_step"}\n', 'utf8');
  const dt = new Date(mtimeMs);
  fs.utimesSync(transcriptPath, dt, dt);
  return transcriptPath;
}

function filterStallOrExpiredPosts(slackPosts, number) {
  const numText = String(number);
  return slackPosts.filter((p) => {
    const text = String(p.text || '');
    return text.includes(numText) && /停滞预警|占用超时/.test(text);
  });
}

function listEscalationStages(db, number) {
  return db.conn
    .prepare(`SELECT stage, dedup_key FROM channel_escalation_log WHERE number = ?`)
    .all(number);
}

test('Issue #478 AC-Pos-1: STALLED_OR_DEAD emits single execution-stall no_progress_warning at 30m and EXPIRED_EXECUTION emits single expired_occupancy', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-478-pos1-');
  const workerSub = makeWorkerSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: false,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
    subscriptions: [workerSub, controlSub],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_799_000_000_000;
  // #47801: active lease + RUN_STATE_ERROR past 2m grace -> STALLED_OR_DEAD
  seedItem(db, { number: 47801, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(workerSub.id, SCOPE_A, 47801, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  db.upsertRepoEvents(SCOPE_A, 47801, [
    makeLeaseComment478({
      eventUid: 'lease:47801',
      number: 47801,
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'n-47801',
      acquiredAtMs: T0,
      expiresAtMs: T0 + 90 * 60_000,
    }),
  ]);
  db.acquireOccupancy({
    memberId: 'worker-a',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47801,
    slot: 'default',
    conversationId: 'conv-stalled-47801',
    deliveryId: 'deliv-47801',
    unit: 'Worker-A',
    ttlMs: 90 * 60_000,
    nowMs: T0,
  });

  // #47802: executing stage:work with TTL 45m -> EXPIRED_EXECUTION
  seedItem(db, { number: 47802, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(workerSub.id, SCOPE_A, 47802, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  db.acquireOccupancy({
    memberId: 'worker-b',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47802,
    slot: 'default',
    deliveryId: 'deliv-47802',
    unit: 'Worker-B',
    ttlMs: 45 * 60_000,
    nowMs: T0,
  });

  const execFn = async () => ({ stdout: '{}', stderr: '' });
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });
  const { slackPosts, fetchFn } = createSlackCapture();
  const localConversations = [
    {
      id: 'conv-stalled-47801',
      runState: 'RUN_STATE_ERROR',
      updateTime: new Date(T0 + 25 * 60_000).toISOString(),
    },
  ];

  // Below 30m: no warning for #47801
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 30 * 60_000 - 1,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations,
  });
  assert.equal(listEscalationStages(db, 47801).filter((r) => r.stage === 'no_progress_warning').length, 0);

  // At 30m: single execution-stall no_progress_warning for #47801 (NOT "投递待确认")
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 30 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations,
  });
  const warnPosts47801 = slackPosts.filter((p) => String(p.text || '').includes('47801'));
  assert.equal(warnPosts47801.length, 1, 'STALLED_OR_DEAD must emit exactly 1 no_progress_warning at 30m');
  assert.equal(String(warnPosts47801[0].text || '').includes('投递待确认'), false);
  assert.ok(String(warnPosts47801[0].text || '').includes('Worker-A'));

  // At 35m: deduplicated
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 35 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations,
  });
  assert.equal(slackPosts.filter((p) => String(p.text || '').includes('47801')).length, 1);

  // At 45m: #47802 expires as EXPIRED_EXECUTION -> exactly 1 expired_occupancy alert
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 45 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations,
  });
  const exp47802 = listEscalationStages(db, 47802).filter((r) => r.stage === 'expired_occupancy');
  assert.equal(exp47802.length, 1, 'EXPIRED_EXECUTION must emit exactly 1 expired_occupancy alert');
  const expPost47802 = slackPosts.find((p) => String(p.text || '').includes('47802') && String(p.text || '').includes('占用超时'));
  assert.ok(expPost47802, 'expected expired_occupancy Slack alert for #47802');
  assert.equal(String(expPost47802.text || '').includes('投递待确认'), false);
});

test('Issue #478 AC-Pos-2a: specialist-deferred Judge emits zero stall_30m and zero occ_expired_45m', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-478-pos2-');
  const occMod = await loadOccupancyAlerts();
  const workerSub = makeWorkerSub();
  const judgeSub = makeJudgeSub();
  const challengerSub = makeChallengerSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
    subscriptions: [workerSub, judgeSub, challengerSub, controlSub],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_799_100_000_000;
  const SHA_47811 = 'a'.repeat(40);
  const execFn = async (_bin, args) => {
    const joined = Array.isArray(args) ? args.join(' ') : '';
    if (joined.includes('/pulls')) {
      return {
        stdout: JSON.stringify([
          {
            number: 478110,
            title: 'WIP #47811',
            body: 'Closes #47811',
            state: 'open',
            head: { sha: SHA_47811 },
            headRefOid: SHA_47811,
          },
        ]),
        stderr: '',
      };
    }
    return { stdout: '{}', stderr: '' };
  };
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });
  const { slackPosts, fetchFn } = createSlackCapture();

  // Sub-case A: Specialist-deferred Judge (#47811) must emit zero stall_30m and zero occ_expired_45m
  seedItem(db, { number: 47811, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(judgeSub.id, SCOPE_A, 47811, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  db.setKv(
    EPHEMERAL_SPECIALIST_ROUNDS_KV,
    {
      [buildSpecialistRoundKey(SCOPE_A, 47811, challengerSub.id, SHA_47811)]: {
        scopeKey: SCOPE_A,
        issueNumber: 47811,
        subscriptionId: challengerSub.id,
        headSha: SHA_47811,
        status: 'in_flight',
        deadlineMs: T0 + 120 * 60_000,
        sessionId: 'conv-chal-47811',
        startedAtMs: T0,
        updatedAtMs: T0,
      },
    },
    T0
  );
  db.acquireOccupancy({
    memberId: 'judge-47811',
    subscriptionId: judgeSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47811,
    slot: 'default',
    deliveryId: 'deliv-judge-47811',
    unit: 'Judge',
    ttlMs: 60 * 60_000,
    nowMs: T0,
  });

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 35 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(
    filterStallOrExpiredPosts(slackPosts, 47811).length,
    0,
    'specialist-deferred Judge must NOT emit stall_30m no_progress_warning'
  );

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 65 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  assert.equal(
    filterStallOrExpiredPosts(slackPosts, 47811).length,
    0,
    'specialist-deferred Judge must NOT emit occ_expired_45m expired_occupancy'
  );
});

test('Issue #478 AC-Pos-2b: reapExpiredOccupancyWithAlerts and tick skip waiting/closed/done/off-stage/DAG-wait/FINISHED_IDLE', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-478-pos2b-');
  const occMod = await loadOccupancyAlerts();
  const workerSub = makeWorkerSub();
  const judgeSub = makeJudgeSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
    subscriptions: [workerSub, judgeSub, controlSub],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_799_120_000_000;
  const execFn = async () => ({ stdout: '{}', stderr: '' });
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });
  const { slackPosts, fetchFn } = createSlackCapture();

  // Sub-case B: reapExpiredOccupancyWithAlerts on waiting/closed/done/off-stage rows must not emit false expired_occupancy
  seedItem(db, { number: 47812, labels: ['stage:blocked', 'P1'], updatedAtMs: T0 });
  seedItem(db, { number: 47813, labels: ['stage:human-gate', 'P1'], updatedAtMs: T0 });
  seedItem(db, { number: 47814, labels: ['stage:done', 'P1'], updatedAtMs: T0 });
  seedItem(db, { number: 47815, labels: ['stage:work', 'P1'], state: 'closed', updatedAtMs: T0 });
  seedItem(db, { number: 47816, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  for (const num of [47812, 47813, 47814, 47815, 47816]) {
    db.acquireOccupancy({
      memberId: `worker-${num}`,
      subscriptionId: workerSub.id,
      scopeKey: SCOPE_A,
      repo: REPO_A,
      number: num,
      slot: 'default',
      deliveryId: `deliv-${num}`,
      unit: 'Worker-A',
      ttlMs: 45 * 60_000,
      nowMs: T0,
    });
  }

  occMod.reapExpiredOccupancyWithAlerts(db.conn, T0 + 50 * 60_000, { scopeKey: SCOPE_A });
  assert.equal(
    db.conn.prepare('SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE number BETWEEN 47812 AND 47816').get().cnt,
    0,
    'expired waiting/closed/done/off-stage rows should be deleted from worker_occupancy'
  );
  const kvAfterDirectReap = db.getKv(EXPIRED_OCC_KV, {});
  for (const num of [47812, 47813, 47814, 47815]) {
    assert.equal(
      Object.keys(kvAfterDirectReap).some((k) => k.includes(`#${num}:`)),
      false,
      `#${num} (waiting/done/closed) MUST NOT be written into expired_occupancy_alerts`
    );
  }

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 50 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  for (const num of [47812, 47813, 47814, 47815, 47816]) {
    assert.equal(
      filterStallOrExpiredPosts(slackPosts, num).length,
      0,
      `#${num} must emit zero expired_occupancy and zero no_progress_warning alerts`
    );
  }
  assert.equal(
    Object.keys(db.getKv(EXPIRED_OCC_KV, {})).some((k) => k.startsWith(`${SCOPE_A}#4781`)),
    false,
    'off-stage #47816 must be silently dropped from expired_occupancy_alerts without alerting'
  );

  // Sub-case C: DAG-waiting stage:work (#47818 blocked_by #47817) and FINISHED_IDLE (#47819)
  seedItem(db, { number: 47817, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(workerSub.id, SCOPE_A, 47817, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  seedItem(db, { number: 47818, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  db.replaceIssueDependencies(
    SCOPE_A,
    47818,
    [{ repo: REPO_A, number: 47817, state: 'open', stage: 'stage:work', title: 'Blocker #47817' }],
    T0
  );
  seedItem(db, { number: 47819, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(workerSub.id, SCOPE_A, 47819, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  db.acquireOccupancy({
    memberId: 'worker-47818',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47818,
    slot: 'default',
    deliveryId: 'deliv-47818',
    unit: 'Worker-A',
    ttlMs: 45 * 60_000,
    nowMs: T0,
  });
  db.acquireOccupancy({
    memberId: 'worker-47819',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47819,
    slot: 'default',
    conversationId: 'conv-idle-47819',
    deliveryId: 'deliv-47819',
    unit: 'Worker-B',
    ttlMs: 45 * 60_000,
    nowMs: T0,
  });

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 50 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      {
        id: 'conv-idle-47819',
        runState: 'RUN_STATE_IDLE',
        updateTime: new Date(T0 + 5 * 60_000).toISOString(),
      },
    ],
  });
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 47818, nowMs: T0 + 50 * 60_000 }).length, 0);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 47819, nowMs: T0 + 50 * 60_000 }).length, 0);
  for (const num of [47818, 47819]) {
    assert.equal(
      filterStallOrExpiredPosts(slackPosts, num).length,
      0,
      `#${num} (DAG waiting / FINISHED_IDLE) must emit zero stall/expired alerts`
    );
  }
});

test('Issue #478 AC-Pos-3a: active RUN_STATE_RUNNING / lastBusyAt suppresses false no_progress_warning', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-478-pos3-');
  const workerSub = makeWorkerSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: false,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
    subscriptions: [workerSub, controlSub],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_799_200_000_000;
  // #47821: busy RUN_STATE_RUNNING then recent lastBusyAt suppresses stall_30m
  seedItem(db, { number: 47821, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(workerSub.id, SCOPE_A, 47821, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  db.upsertRepoEvents(SCOPE_A, 47821, [
    makeLeaseComment478({
      eventUid: 'lease:47821',
      number: 47821,
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'n-47821',
      acquiredAtMs: T0,
      expiresAtMs: T0 + 120 * 60_000,
    }),
  ]);
  db.acquireOccupancy({
    memberId: 'worker-a',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47821,
    slot: 'default',
    conversationId: 'conv-busy-47821',
    deliveryId: 'deliv-47821',
    unit: 'Worker-A',
    ttlMs: 120 * 60_000,
    nowMs: T0,
  });

  const execFn = async () => ({ stdout: '{}', stderr: '' });
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });
  const { slackPosts, fetchFn } = createSlackCapture();

  // Tick 1 at T0+28m: record lastBusyAt for #47821
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 28 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-busy-47821', runState: 'RUN_STATE_RUNNING', updateTime: new Date(T0 + 28 * 60_000).toISOString() },
    ],
  });
  assert.equal(slackPosts.length, 0);

  // Tick 2 at T0+35m: #47821 still RUNNING -> zero alerts
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 35 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-busy-47821', runState: 'RUN_STATE_RUNNING', updateTime: new Date(T0 + 35 * 60_000).toISOString() },
    ],
  });
  assert.equal(
    filterStallOrExpiredPosts(slackPosts, 47821).length,
    0,
    'active RUN_STATE_RUNNING / lastBusyAt must suppress no_progress_warning'
  );

  // Tick 3 at T0+42m: #47821 transitioned to IDLE with lastBusyAt at T0+35m (only 7m ago) -> still suppressed
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 42 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-busy-47821', runState: 'RUN_STATE_IDLE', updateTime: new Date(T0 + 40 * 60_000).toISOString() },
    ],
  });
  assert.equal(
    filterStallOrExpiredPosts(slackPosts, 47821).length,
    0,
    'recent lastBusyAt (7m ago) must still suppress no_progress_warning'
  );
});

test('Issue #478 AC-Pos-3b: advancing transcript.jsonl mtimeMs suppresses false no_progress_warning until 30m stale', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-478-pos3b-');
  const workerSub = makeWorkerSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: false,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
    subscriptions: [workerSub, controlSub],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_799_220_000_000;
  seedItem(db, { number: 47822, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(workerSub.id, SCOPE_A, 47822, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  db.upsertRepoEvents(SCOPE_A, 47822, [
    makeLeaseComment478({
      eventUid: 'lease:47822',
      number: 47822,
      unit: 'Worker-B',
      subscriptionId: workerSub.id,
      nonce: 'n-47822',
      acquiredAtMs: T0,
      expiresAtMs: T0 + 120 * 60_000,
    }),
  ]);
  db.acquireOccupancy({
    memberId: 'worker-b',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47822,
    slot: 'default',
    conversationId: 'conv-tr-47822',
    deliveryId: 'deliv-47822',
    unit: 'Worker-B',
    ttlMs: 120 * 60_000,
    nowMs: T0,
  });
  writeAntigravityTranscript478('conv-tr-47822', T0 + 32 * 60_000);

  const execFn = async () => ({ stdout: '{}', stderr: '' });
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });
  const { slackPosts, fetchFn } = createSlackCapture();
  const localConversations = [
    { id: 'conv-tr-47822', runState: 'RUN_STATE_IDLE', updateTime: new Date(T0 + 5 * 60_000).toISOString() },
  ];

  // At T0+35m: transcript updated 3m ago -> zero alerts
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 35 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations,
  });
  assert.equal(
    filterStallOrExpiredPosts(slackPosts, 47822).length,
    0,
    'recent transcript.jsonl mtimeMs must suppress no_progress_warning'
  );

  // At T0+42m: transcript updated 10m ago -> still suppressed
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 42 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations,
  });
  assert.equal(
    filterStallOrExpiredPosts(slackPosts, 47822).length,
    0,
    'transcript activity 10m ago must still suppress no_progress_warning'
  );

  // At T0+62m: transcript stale for exactly 30m (since T0+32m) -> fires 1 warning
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 62 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations,
  });
  assert.equal(
    filterStallOrExpiredPosts(slackPosts, 47822).length,
    1,
    'stale transcript.jsonl past 30m must emit exactly 1 no_progress_warning'
  );
});

test('Issue #478 AC-Neg-1: unconfirmed delivery silently releases off-stage/waiting/closed residual occupancy and distinguishes pending confirmation while executing', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-478-neg1-');
  const { executeDispatchTarget } = await import('../src/shared/dispatcher.mjs');
  const workerSub = makeWorkerSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
    subscriptions: [workerSub, controlSub],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_799_300_000_000;
  // Sub-case A: unconfirmed rows that left executing stage / entered WAITING_EXTERNAL / closed
  const releasedCases = [
    { number: 47831, labels: ['stage:blocked', 'P1'], state: 'open' },
    { number: 47832, labels: ['stage:judge', 'P1'], state: 'open' },
    { number: 47833, labels: ['stage:work', 'P1'], state: 'closed' },
    { number: 47834, labels: ['stage:human-gate', 'P1'], state: 'open' },
  ];
  for (const c of releasedCases) {
    seedItem(db, { number: c.number, labels: c.labels, state: c.state, updatedAtMs: T0 });
    seedDispatchLog478(db, {
      eventKey: `rule:${workerSub.id}:${SCOPE_A}#${c.number}:e1`,
      subscriptionId: workerSub.id,
      number: c.number,
      unit: 'Worker-A',
      status: 'unconfirmed',
      targetConversationId: `conv-unc-${c.number}`,
      deliveryId: `deliv-unc-${c.number}`,
      createdAt: T0,
    });
    db.acquireOccupancy({
      memberId: 'worker-a',
      subscriptionId: workerSub.id,
      scopeKey: SCOPE_A,
      repo: REPO_A,
      number: c.number,
      slot: 'default',
      conversationId: `conv-unc-${c.number}`,
      deliveryId: `deliv-unc-${c.number}`,
      unit: 'Worker-A',
      ttlMs: 45 * 60_000,
      nowMs: T0,
    });
  }

  // Sub-case B: unconfirmed row still in executing stage:work (no new lease)
  const execEventKey = `rule:${workerSub.id}:${SCOPE_A}#47835:e1`;
  seedItem(db, { number: 47835, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(workerSub.id, SCOPE_A, 47835, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  seedDispatchLog478(db, {
    eventKey: execEventKey,
    subscriptionId: workerSub.id,
    number: 47835,
    unit: 'Worker-B',
    status: 'unconfirmed',
    targetConversationId: 'conv-unc-47835',
    deliveryId: 'deliv-unc-47835',
    createdAt: T0,
  });
  db.acquireOccupancy({
    memberId: 'worker-b',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47835,
    slot: 'default',
    conversationId: 'conv-unc-47835',
    deliveryId: 'deliv-unc-47835',
    unit: 'Worker-B',
    ttlMs: 60 * 60_000,
    nowMs: T0,
  });

  // Preserve anti-duplicate dispatch semantics (dispatcher.mjs:250)
  const dupRes = await executeDispatchTarget(db, cfg, {
    subscription: workerSub,
    target: { status: 'ready', slot: 'default', routeMode: 'ephemeral', unit: 'Worker-B', memberId: 'worker-b' },
    item: db.getRepoItem(SCOPE_A, 47835),
    signals: { stage: 'stage:work', activeLeases: {} },
    eventKey: execEventKey,
    nowMs: T0 + 1000,
  });
  assert.equal(dupRes.status, 'already_processed');
  assert.equal(dupRes.previousStatus, 'unconfirmed');

  const execCalls = [];
  const execFn = async (_bin, args) => {
    execCalls.push(args);
    return { stdout: '{}', stderr: '' };
  };
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });
  const { slackPosts, fetchFn } = createSlackCapture();

  // At T0+30m: #47831..#47834 released silently without redispatch; #47835 alerts with "投递待确认"
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 30 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  for (const c of releasedCases) {
    assert.equal(
      db.listActiveOccupancy({ scopeKey: SCOPE_A, number: c.number, nowMs: T0 + 30 * 60_000 }).length,
      0,
      `unconfirmed residual occupancy on #${c.number} must be released`
    );
    assert.equal(
      filterStallOrExpiredPosts(slackPosts, c.number).length,
      0,
      `unconfirmed off-stage/waiting/closed #${c.number} must emit zero stall/expired alerts`
    );
    assert.equal(
      db.getDispatchByEventKey(`rule:${workerSub.id}:${SCOPE_A}#${c.number}:e1`)?.status,
      'unconfirmed',
      `#${c.number} dispatch_log status must remain unconfirmed`
    );
  }
  assert.equal(
    execCalls.filter((args) => {
      const joined = args.join(' ');
      return !joined.includes('to: Control') && !joined.includes('conv-control-a');
    }).length,
    0,
    'unconfirmed cases must NEVER trigger automatic worker redispatch'
  );
  assert.equal(
    db.conn.prepare('SELECT COUNT(*) AS cnt FROM dispatch_log WHERE subscription_id = ?').get(workerSub.id).cnt,
    5,
    'workerSub dispatch_log count must stay at the 5 seeded unconfirmed rows'
  );

  const warn47835 = filterStallOrExpiredPosts(slackPosts, 47835);
  assert.equal(warn47835.length, 1, 'executing unconfirmed #47835 must emit 1 warning at 30m');
  assert.match(
    String(warn47835[0].text || ''),
    /投递待确认/,
    'executing unconfirmed warning MUST explicitly distinguish 投递待确认 from execution stall'
  );

  // At T0+61m: #47831..#47834 still zero expired alerts; #47835 expired alert also says "投递待确认"
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 61 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  for (const c of releasedCases) {
    assert.equal(
      filterStallOrExpiredPosts(slackPosts, c.number).length,
      0,
      `unconfirmed off-stage/waiting/closed #${c.number} must emit zero occ_expired_45m alerts`
    );
  }
  assert.equal(
    execCalls.filter((args) => {
      const joined = args.join(' ');
      return !joined.includes('to: Control') && !joined.includes('conv-control-a');
    }).length,
    0,
    'unconfirmed cases must still have zero automatic worker redispatch'
  );
  assert.equal(
    db.conn.prepare('SELECT COUNT(*) AS cnt FROM dispatch_log WHERE subscription_id = ?').get(workerSub.id).cnt,
    5,
    'workerSub dispatch_log count must remain 5 after TTL expiry'
  );
  const exp47835 = slackPosts.filter(
    (p) => String(p.text || '').includes('47835') && String(p.text || '').includes('占用超时')
  );
  assert.equal(exp47835.length, 1, 'executing unconfirmed #47835 must emit 1 expired_occupancy alert at TTL expiry');
  assert.match(
    String(exp47835[0].text || ''),
    /投递待确认/,
    'executing unconfirmed expired alert MUST explicitly distinguish 投递待确认 from execution stall'
  );
});

test('Issue #478 AC-Boundary: stall-alerts consumes lifecycleBySlot and orchestrator stays <= 3510 lines', () => {
  const stallPath = path.join(PROJECT_ROOT, 'src/shared/stall-alerts.mjs');
  const occPath = path.join(PROJECT_ROOT, 'src/shared/db/occupancy-alerts.mjs');
  const guardPath = path.join(PROJECT_ROOT, 'src/shared/stale-lease-guard.mjs');
  const orchPath = path.join(PROJECT_ROOT, 'src/shared/orchestrator.mjs');

  const stallSrc = fs.readFileSync(stallPath, 'utf8');
  const occSrc = fs.readFileSync(occPath, 'utf8');
  const guardSrc = fs.readFileSync(guardPath, 'utf8');
  const orchSrc = fs.readFileSync(orchPath, 'utf8');

  assert.match(
    stallSrc,
    /\blifecycleBySlot\b/,
    'stall-alerts.mjs must directly consume lifecycleBySlot from slot-lifecycle reconciliation'
  );
  assert.match(
    orchSrc,
    /reconcileSlotLifecycle[\s\S]*evaluateStallAndOccupancyAlerts/,
    'orchestrator.mjs must wire reconcileSlotLifecycle output into evaluateStallAndOccupancyAlerts'
  );
  assert.match(
    orchSrc,
    /evaluateStallAndOccupancyAlerts\([^)]*\blifecycleBySlot\b/,
    'orchestrator.mjs must pass lifecycleBySlot to evaluateStallAndOccupancyAlerts'
  );
  assert.ok(countFileLines(stallSrc) <= 800, 'stall-alerts.mjs must be <= 800 lines');
  assert.ok(countFileLines(occSrc) <= 800, 'occupancy-alerts.mjs must be <= 800 lines');
  assert.ok(countFileLines(guardSrc) <= 800, 'stale-lease-guard.mjs must be <= 800 lines');
  assert.ok(countFileLines(orchSrc) <= 3510, `orchestrator.mjs (${countFileLines(orchSrc)}) must be <= 3510 lines`);
});

test('Issue #478 Judge-1: specialist-deferred RUNNING Judge stays WORKING (releasedCount=0) in reconcileSlotLifecycle while suppressing alerts', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-478-judge1-');
  const { reconcileSlotLifecycle, SLOT_LIFECYCLE_STATES } = await import('../src/shared/slot-lifecycle.mjs');
  const workerSub = makeWorkerSub();
  const judgeSub = makeJudgeSub();
  const challengerSub = makeChallengerSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
    subscriptions: [workerSub, judgeSub, challengerSub, controlSub],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_799_400_000_000;
  const SHA = 'b'.repeat(40);
  const execFn = async (_bin, args) => {
    const joined = Array.isArray(args) ? args.join(' ') : '';
    if (joined.includes('/pulls')) {
      return {
        stdout: JSON.stringify([
          { number: 478610, title: 'WIP #47861', body: 'Closes #47861', state: 'open', head: { sha: SHA }, headRefOid: SHA },
        ]),
        stderr: '',
      };
    }
    return { stdout: '{}', stderr: '' };
  };
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });
  const { slackPosts, fetchFn } = createSlackCapture();

  seedItem(db, { number: 47861, labels: ['stage:judge', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(judgeSub.id, SCOPE_A, 47861, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  db.setKv(
    EPHEMERAL_SPECIALIST_ROUNDS_KV,
    {
      [buildSpecialistRoundKey(SCOPE_A, 47861, challengerSub.id, SHA)]: {
        scopeKey: SCOPE_A,
        issueNumber: 47861,
        subscriptionId: challengerSub.id,
        headSha: SHA,
        status: 'in_flight',
        deadlineMs: T0 + 120 * 60_000,
        sessionId: 'conv-chal-47861',
        startedAtMs: T0,
        updatedAtMs: T0,
      },
    },
    T0
  );
  db.acquireOccupancy({
    memberId: 'judge-47861',
    subscriptionId: judgeSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47861,
    slot: 'default',
    conversationId: 'conv-judge-47861',
    deliveryId: 'deliv-judge-47861',
    unit: 'Judge',
    ttlMs: 60 * 60_000,
    nowMs: T0,
  });

  const localConversations = [
    { id: 'conv-judge-47861', runState: 'RUN_STATE_RUNNING', updateTime: new Date(T0 + 35 * 60_000).toISOString() },
  ];
  const convById = new Map(localConversations.map((c) => [c.id, c]));
  const direct = reconcileSlotLifecycle(db, {
    scopeKey: SCOPE_A,
    subs: [workerSub, judgeSub, challengerSub, controlSub],
    itemsByNumber: new Map([[47861, db.getRepoItem(SCOPE_A, 47861)]]),
    convById,
    dispatchEnabled: true,
    nowMs: T0 + 35 * 60_000,
    hostAdapter,
  });
  assert.equal(direct.releasedCount, 0, 'specialist-deferred RUNNING Judge must NOT be released early');
  assert.equal(direct.classifications[0]?.state, SLOT_LIFECYCLE_STATES.WORKING);
  assert.equal(direct.classifications[0]?.specialistDeferred, true);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 47861, nowMs: T0 + 35 * 60_000 }).length, 1);

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 35 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations,
  });
  assert.equal(filterStallOrExpiredPosts(slackPosts, 47861).length, 0);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 47861, nowMs: T0 + 35 * 60_000 }).length, 1);

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 65 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations,
  });
  assert.equal(filterStallOrExpiredPosts(slackPosts, 47861).length, 0);
});

test('Issue #478 Judge-2: STALLED_OR_DEAD at 45m TTL and buildUiState-before-tick FINISHED_IDLE emit zero false expired_occupancy', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-478-judge2-');
  const workerSub = makeWorkerSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: false,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
    subscriptions: [workerSub, controlSub],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_799_420_000_000;
  const execFn = async () => ({ stdout: '{}', stderr: '' });
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });
  const { slackPosts, fetchFn } = createSlackCapture();
  const stateRuntime = createStateRuntime({
    hostAdapter,
    sidecarWatch: { health: (_db, _cfg, h) => h },
    slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
    server: {},
  });

  // Case A: 90m lease, 45m TTL, ERROR updated at 25m -> 30m stalls once, 45m/46m must NOT emit expired_occupancy
  seedItem(db, { number: 47862, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  db.setLabelEpoch(workerSub.id, SCOPE_A, 47862, 'stage_rule', { isActive: true, epoch: 1 }, T0);
  db.upsertRepoEvents(SCOPE_A, 47862, [
    makeLeaseComment478({
      eventUid: 'lease:47862',
      number: 47862,
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'n-47862',
      acquiredAtMs: T0,
      expiresAtMs: T0 + 90 * 60_000,
    }),
  ]);
  db.acquireOccupancy({
    memberId: 'worker-a',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47862,
    slot: 'default',
    conversationId: 'conv-err-47862',
    deliveryId: 'deliv-47862',
    unit: 'Worker-A',
    ttlMs: 45 * 60_000,
    nowMs: T0,
  });
  const localConversations = [
    { id: 'conv-err-47862', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 + 25 * 60_000).toISOString() },
    { id: 'conv-err-47863', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 + 2 * 60_000).toISOString() },
    { id: 'conv-err-47864', runState: 'RUN_STATE_ERROR', updateTime: new Date(T0 + 2 * 60_000).toISOString() },
  ];

  for (const min of [29, 30, 31, 44, 45, 46]) {
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + min * 60_000,
      execFn,
      fetchFn,
      secretsPath,
      hostAdapter,
      localConversations,
    });
    const posts = filterStallOrExpiredPosts(slackPosts, 47862);
    if (min < 30) {
      assert.equal(posts.length, 0, 'below 30m must emit 0 alerts');
    } else {
      assert.equal(posts.length, 1, `at ${min}m STALLED_OR_DEAD must emit only the 1 no_progress_warning (not expired_occupancy)`);
      assert.equal(String(posts[0].text || '').includes('停滞预警'), true);
    }
  }
  assert.equal(
    Object.keys(db.getKv(EXPIRED_OCC_KV, {})).some((k) => k.includes('#47862:')),
    false,
    'STALLED_OR_DEAD must NOT be queued in expired_occupancy_alerts'
  );

  // Case B: no lease, ERROR updated at 2m -> direct tick at 46m silent, AND buildUiState-before-tick at 46m also silent
  for (const [num, convId] of [[47863, 'conv-err-47863'], [47864, 'conv-err-47864']]) {
    seedItem(db, { number: num, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
    db.setLabelEpoch(workerSub.id, SCOPE_A, num, 'stage_rule', { isActive: true, epoch: 1 }, T0);
    db.acquireOccupancy({
      memberId: `worker-${num}`,
      subscriptionId: workerSub.id,
      scopeKey: SCOPE_A,
      repo: REPO_A,
      number: num,
      slot: 'default',
      conversationId: convId,
      deliveryId: `deliv-${num}`,
      unit: 'Worker-B',
      ttlMs: 45 * 60_000,
      nowMs: T0,
    });
  }
  // Direct tick on #47863 (delete #47864 temporarily? No, run #47863 directly then reap #47864 via buildUiState)
  const realNowSaved = Date.now;
  // Direct orchestrator run at T0+46m cleans both silently
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 46 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations,
  });
  assert.equal(filterStallOrExpiredPosts(slackPosts, 47863).length, 0);

  // Re-seed #47864 with past timestamps relative to Date.now() so buildUiState(db, cfg, {}) reaps it first!
  const nowBase = realNowSaved();
  const tOld = nowBase - 46 * 60_000;
  seedItem(db, { number: 47864, labels: ['stage:work', 'P1'], updatedAtMs: tOld });
  db.acquireOccupancy({
    memberId: 'worker-47864b',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47864,
    slot: 'default',
    conversationId: 'conv-err-47864b',
    deliveryId: 'deliv-47864b',
    unit: 'Worker-B',
    ttlMs: 45 * 60_000,
    nowMs: tOld,
  });
  stateRuntime.buildUiState(db, cfg, {});
  assert.equal(
    db.conn.prepare('SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE number = 47864').get().cnt,
    0,
    'precondition: buildUiState reaped expired #47864 before orchestrator tick'
  );
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: nowBase,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-err-47864b', runState: 'RUN_STATE_ERROR', updateTime: new Date(tOld + 2 * 60_000).toISOString() },
    ],
  });
  assert.equal(filterStallOrExpiredPosts(slackPosts, 47864).length, 0, 'buildUiState before tick must NOT emit false expired_occupancy for FINISHED_IDLE');
  assert.equal(Object.keys(db.getKv(EXPIRED_OCC_KV, {})).some((k) => k.includes('#47864:')), false);
});

test('Issue #478 Judge-3: snapshot-gap lastBusyAt/transcript, IDLE grace WORKING, and continuous RUNNING across 45m TTL suppress false alerts', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-478-judge3-');
  const workerSub = makeWorkerSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: false,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
    subscriptions: [workerSub, controlSub],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_799_440_000_000;
  const execFn = async () => ({ stdout: '{}', stderr: '' });
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });
  const { slackPosts, fetchFn } = createSlackCapture();

  // #47865: 29m RUNNING -> 30m missing host snapshot
  // #47866: transcript.jsonl updated at 29m -> 30m missing host snapshot
  // #47867: 29m IDLE -> 30m IDLE (within 10m grace -> WORKING)
  // #47868: continuous RUNNING at 44m and 45m with 45m TTL (releases TTL, 0 expired alert)
  for (const [num, memberId, convId, unit, ttlMin] of [
    [47865, 'm-65', 'conv-j3-65', 'Worker-A', 90],
    [47866, 'm-66', 'conv-j3-66', 'Worker-B', 90],
    [47867, 'm-67', 'conv-j3-67', 'Worker-A', 90],
    [47868, 'm-68', 'conv-j3-68', 'Worker-B', 45],
  ]) {
    seedItem(db, { number: num, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
    db.setLabelEpoch(workerSub.id, SCOPE_A, num, 'stage_rule', { isActive: true, epoch: 1 }, T0);
    db.upsertRepoEvents(SCOPE_A, num, [
      makeLeaseComment478({
        eventUid: `lease:${num}`,
        number: num,
        unit,
        subscriptionId: workerSub.id,
        nonce: `n-${num}`,
        acquiredAtMs: T0,
        expiresAtMs: T0 + 120 * 60_000,
      }),
    ]);
    db.acquireOccupancy({
      memberId,
      subscriptionId: workerSub.id,
      scopeKey: SCOPE_A,
      repo: REPO_A,
      number: num,
      slot: 'default',
      conversationId: convId,
      deliveryId: `deliv-${num}`,
      unit,
      ttlMs: ttlMin * 60_000,
      nowMs: T0,
    });
  }
  writeAntigravityTranscript478('conv-j3-66', T0 + 29 * 60_000);

  // Tick at 29m: #47865 RUNNING, #47867 IDLE, #47868 RUNNING
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 29 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-j3-65', runState: 'RUN_STATE_RUNNING', updateTime: new Date(T0 + 29 * 60_000).toISOString() },
      { id: 'conv-j3-67', runState: 'RUN_STATE_IDLE', updateTime: new Date(T0 + 29 * 60_000).toISOString() },
      { id: 'conv-j3-68', runState: 'RUN_STATE_RUNNING', updateTime: new Date(T0 + 29 * 60_000).toISOString() },
    ],
  });

  // Tick at 30m: host snapshot MISSING for #47865 & #47866, IDLE grace WORKING for #47867
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 30 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
    localConversations: [
      { id: 'conv-j3-67', runState: 'RUN_STATE_IDLE', updateTime: new Date(T0 + 29 * 60_000).toISOString() },
      { id: 'conv-j3-68', runState: 'RUN_STATE_RUNNING', updateTime: new Date(T0 + 30 * 60_000).toISOString() },
    ],
  });
  for (const num of [47865, 47866, 47867, 47868]) {
    assert.equal(filterStallOrExpiredPosts(slackPosts, num).length, 0, `#${num} must emit 0 false stall alerts at 30m`);
  }

  // Ticks at 44m and 45m: #47868 continuously RUNNING -> releases 45m TTL with 0 expired_occupancy alerts
  for (const min of [44, 45]) {
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + min * 60_000,
      execFn,
      fetchFn,
      secretsPath,
      hostAdapter,
      localConversations: [
        { id: 'conv-j3-68', runState: 'RUN_STATE_RUNNING', updateTime: new Date(T0 + min * 60_000).toISOString() },
      ],
    });
  }
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: 47868, nowMs: T0 + 45 * 60_000 }).length, 0, '45m TTL must still be released');
  assert.equal(filterStallOrExpiredPosts(slackPosts, 47868).length, 0, 'continuous RUNNING at 45m TTL must emit 0 expired_occupancy alerts');
});

test('Issue #478 Judge-4: unconfirmed status never leaks across missing deliveryId or cross-round reap-then-consume', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-478-judge4-');
  const { reapExpiredOccupancyWithAlerts } = await loadOccupancyAlerts();
  const workerSub = makeWorkerSub();
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: false,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
    subscriptions: [workerSub, controlSub],
  });
  setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const T0 = 1_799_460_000_000;
  const execFn = async () => ({ stdout: '{}', stderr: '' });
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });
  const { slackPosts, fetchFn } = createSlackCapture();

  // Case A: #47870 has occupancy deliv='da' (no matching dispatch_log), while 2h earlier 'd-old' was unconfirmed
  seedItem(db, { number: 47870, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  seedDispatchLog478(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_A}#47870:old`,
    subscriptionId: workerSub.id,
    number: 47870,
    unit: 'Worker-B',
    status: 'unconfirmed',
    targetConversationId: 'conv-old-47870',
    deliveryId: 'd-old-47870',
    createdAt: T0 - 120 * 60_000,
  });
  db.acquireOccupancy({
    memberId: 'worker-a',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47870,
    slot: 'default',
    conversationId: 'conv-da-47870',
    deliveryId: 'da-47870',
    unit: 'Worker-A',
    ttlMs: 45 * 60_000,
    nowMs: T0,
  });

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 30 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  const warn47870 = filterStallOrExpiredPosts(slackPosts, 47870);
  assert.equal(warn47870.length, 1);
  assert.equal(String(warn47870[0].text || '').includes('投递待确认'), false, 'missing dispatch_log for da must NOT borrow 2h-old unconfirmed');

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 45 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  const exp47870 = slackPosts.filter((p) => String(p.text || '').includes('47870') && String(p.text || '').includes('占用超时'));
  assert.equal(exp47870.length, 1);
  assert.equal(String(exp47870[0].text || '').includes('投递待确认'), false, 'expired da must NOT borrow 2h-old unconfirmed');

  // Case B: #47871 da was 'sent', reaped at 45m, then db='unconfirmed' arrives at 46m before 47m consumption
  seedItem(db, { number: 47871, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
  seedDispatchLog478(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_A}#47871:da`,
    subscriptionId: workerSub.id,
    number: 47871,
    unit: 'Worker-A',
    status: 'sent',
    targetConversationId: 'conv-da-47871',
    deliveryId: 'da-47871',
    createdAt: T0,
  });
  db.acquireOccupancy({
    memberId: 'worker-a',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47871,
    slot: 'default',
    conversationId: 'conv-da-47871',
    deliveryId: 'da-47871',
    unit: 'Worker-A',
    ttlMs: 45 * 60_000,
    nowMs: T0,
  });
  reapExpiredOccupancyWithAlerts(db.conn, T0 + 45 * 60_000, { scopeKey: SCOPE_A });

  seedDispatchLog478(db, {
    eventKey: `rule:${workerSub.id}:${SCOPE_A}#47871:db`,
    subscriptionId: workerSub.id,
    number: 47871,
    unit: 'Worker-B',
    status: 'unconfirmed',
    targetConversationId: 'conv-db-47871',
    deliveryId: 'db-47871',
    createdAt: T0 + 46 * 60_000,
  });
  db.acquireOccupancy({
    memberId: 'worker-b',
    subscriptionId: workerSub.id,
    scopeKey: SCOPE_A,
    repo: REPO_A,
    number: 47871,
    slot: 'default',
    conversationId: 'conv-db-47871',
    deliveryId: 'db-47871',
    unit: 'Worker-B',
    ttlMs: 60 * 60_000,
    nowMs: T0 + 46 * 60_000,
  });

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 47 * 60_000,
    execFn,
    fetchFn,
    secretsPath,
    hostAdapter,
  });
  const exp47871 = slackPosts.filter((p) => String(p.text || '').includes('47871') && String(p.text || '').includes('占用超时'));
  assert.equal(exp47871.length, 1);
  assert.equal(String(exp47871[0].text || '').includes('投递待确认'), false, 'old sent da consumed at 47m must NOT inherit new db unconfirmed');
});

test('Issue #478 Judge-R2: empty localConversations ([]) preserves lastBusyAt across 30m/45m/pre-reap while alerting once evidence expires', async (t) => {
  const T0 = 1_799_470_000_000;
  const execFn = async () => ({ stdout: '{}', stderr: '' });
  const hostAdapter = createMockHostAdapter({ id: 'antigravity', execFn });

  const seedSingleWorkCase = ({ prefix, num, ttlMin = 45, withLease = false, dispatchEnabled = false }) => {
    const { db, secretsPath } = makeTempEnv(t, prefix);
    const workerSub = makeWorkerSub({ respectLeases: true });
    const controlSub = makeControlSub();
    const cfg = normalizeConfig({
      dispatchEnabled,
      notifyDesktop: false,
      repos: [{ scopeKey: SCOPE_A, repo: REPO_A, enabled: true }],
      subscriptions: [workerSub, controlSub],
    });
    setChannelSecret('acct-ctrl-a', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);
    const { slackPosts, fetchFn } = createSlackCapture();
    const convId = `conv-empty-${num}`;
    seedItem(db, { number: num, labels: ['stage:work', 'P1'], updatedAtMs: T0 });
    db.setLabelEpoch(workerSub.id, SCOPE_A, num, 'stage_rule', { isActive: true, epoch: 1 }, T0);
    if (withLease) {
      db.upsertRepoEvents(SCOPE_A, num, [
        makeLeaseComment478({
          eventUid: `lease:${num}`,
          number: num,
          unit: 'Worker-A',
          subscriptionId: workerSub.id,
          nonce: `n-${num}`,
          acquiredAtMs: T0,
          expiresAtMs: T0 + 90 * 60_000,
        }),
      ]);
    }
    db.acquireOccupancy({
      memberId: `worker-${num}`,
      subscriptionId: workerSub.id,
      scopeKey: SCOPE_A,
      repo: REPO_A,
      number: num,
      slot: 'default',
      conversationId: convId,
      deliveryId: `deliv-${num}`,
      unit: 'Worker-A',
      ttlMs: ttlMin * 60_000,
      nowMs: T0,
    });
    return { db, cfg, secretsPath, slackPosts, fetchFn, convId };
  };

  // Row 1: 29m RUNNING -> 30m empty localConversations ([]) (both without lease & with 90m lease)
  for (const [idx, withLease, dispatchEnabled] of [[1, false, false], [2, true, true]]) {
    const num = 47880 + idx;
    const { db, cfg, secretsPath, slackPosts, fetchFn, convId } = seedSingleWorkCase({
      prefix: `gtd-478-jr2-30m-${idx}-`,
      num,
      ttlMin: 45,
      withLease,
      dispatchEnabled,
    });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 29 * 60_000,
      execFn,
      fetchFn,
      secretsPath,
      hostAdapter,
      localConversations: [
        { id: convId, runState: 'RUN_STATE_RUNNING', updateTime: new Date(T0 + 29 * 60_000).toISOString() },
      ],
    });
    assert.ok(Object.keys(db.getKv('lease_liveness_observations', {})).length > 0, `#${num} must persist lastBusyAt at 29m`);
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 30 * 60_000,
      execFn,
      fetchFn,
      secretsPath,
      hostAdapter,
      localConversations: [],
    });
    assert.equal(filterStallOrExpiredPosts(slackPosts, num).length, 0, `#${num} 29m RUNNING -> 30m [] must emit 0 false stall alerts`);
    assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: num, nowMs: T0 + 30 * 60_000 }).length, 1);
  }

  // Row 2: 44m RUNNING -> 45m empty localConversations ([]) releases 45m TTL with 0 expired_occupancy alerts
  for (const [idx, withLease, dispatchEnabled] of [[1, false, false], [2, true, true]]) {
    const num = 47882 + idx;
    const { db, cfg, secretsPath, slackPosts, fetchFn, convId } = seedSingleWorkCase({
      prefix: `gtd-478-jr2-45m-${idx}-`,
      num,
      ttlMin: 45,
      withLease,
      dispatchEnabled,
    });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 44 * 60_000,
      execFn,
      fetchFn,
      secretsPath,
      hostAdapter,
      localConversations: [
        { id: convId, runState: 'RUN_STATE_RUNNING', updateTime: new Date(T0 + 44 * 60_000).toISOString() },
      ],
    });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 45 * 60_000,
      execFn,
      fetchFn,
      secretsPath,
      hostAdapter,
      localConversations: [],
    });
    assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_A, number: num, nowMs: T0 + 45 * 60_000 }).length, 0, `#${num} 45m TTL must release normally`);
    assert.equal(filterStallOrExpiredPosts(slackPosts, num).length, 0, `#${num} 44m RUNNING -> 45m [] must emit 0 false expired_occupancy alerts`);
    assert.equal(Object.keys(db.getKv(EXPIRED_OCC_KV, {})).some((k) => k.includes(`#${num}:`)), false);
  }

  // Row 3: 44m RUNNING -> 45m reapExpiredOccupancy first -> then 45m empty localConversations ([])
  for (const [idx, withLease, dispatchEnabled] of [[1, false, false], [2, true, true]]) {
    const num = 47884 + idx;
    const { db, cfg, secretsPath, slackPosts, fetchFn, convId } = seedSingleWorkCase({
      prefix: `gtd-478-jr2-prereap-${idx}-`,
      num,
      ttlMin: 45,
      withLease,
      dispatchEnabled,
    });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 44 * 60_000,
      execFn,
      fetchFn,
      secretsPath,
      hostAdapter,
      localConversations: [
        { id: convId, runState: 'RUN_STATE_RUNNING', updateTime: new Date(T0 + 44 * 60_000).toISOString() },
      ],
    });
    db.reapExpiredOccupancy(T0 + 45 * 60_000);
    assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE number = ?').get(num).cnt, 0);
    assert.equal(Object.keys(db.getKv(EXPIRED_OCC_KV, {})).some((k) => k.includes(`#${num}:`)), true);

    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 45 * 60_000,
      execFn,
      fetchFn,
      secretsPath,
      hostAdapter,
      localConversations: [],
    });
    assert.equal(filterStallOrExpiredPosts(slackPosts, num).length, 0, `#${num} pre-reap + [] must emit 0 false expired_occupancy alerts`);
    assert.equal(Object.keys(db.getKv(EXPIRED_OCC_KV, {})).some((k) => k.includes(`#${num}:`)), false, `#${num} pending alert must drain silently`);
  }

  // Positive control: once activity evidence is >= 30m old, empty localConversations ([]) still emits single warning / expired alert
  {
    const num = 47887;
    const { db, cfg, secretsPath, slackPosts, fetchFn, convId } = seedSingleWorkCase({
      prefix: 'gtd-478-jr2-expired-stall-',
      num,
      ttlMin: 45,
      withLease: true,
      dispatchEnabled: false,
    });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0,
      execFn,
      fetchFn,
      secretsPath,
      hostAdapter,
      localConversations: [
        { id: convId, runState: 'RUN_STATE_RUNNING', updateTime: new Date(T0).toISOString() },
      ],
    });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 30 * 60_000,
      execFn,
      fetchFn,
      secretsPath,
      hostAdapter,
      localConversations: [],
    });
    const warns = filterStallOrExpiredPosts(slackPosts, num);
    assert.equal(warns.length, 1, 'expired 30m evidence with [] must still emit 1 no_progress_warning');
    assert.equal(String(warns[0].text || '').includes('停滞预警'), true);
  }
  {
    const num = 47888;
    const { db, cfg, secretsPath, slackPosts, fetchFn, convId } = seedSingleWorkCase({
      prefix: 'gtd-478-jr2-expired-ttl-',
      num,
      ttlMin: 45,
      withLease: false,
      dispatchEnabled: false,
    });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0,
      execFn,
      fetchFn,
      secretsPath,
      hostAdapter,
      localConversations: [
        { id: convId, runState: 'RUN_STATE_RUNNING', updateTime: new Date(T0).toISOString() },
      ],
    });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 45 * 60_000,
      execFn,
      fetchFn,
      secretsPath,
      hostAdapter,
      localConversations: [],
    });
    const exps = filterStallOrExpiredPosts(slackPosts, num);
    assert.equal(exps.length, 1, 'expired 45m TTL with stale evidence and [] must still emit 1 expired_occupancy');
    assert.equal(String(exps[0].text || '').includes('占用超时'), true);
  }
});
