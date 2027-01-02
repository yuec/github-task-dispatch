import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setChannelSecret } from '../src/shared/channels/secret-store.mjs';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { evaluateLabelTransition, resetReworkCounter } from '../src/shared/rule-engine.mjs';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const MOCK_SLACK_BOT_TOKEN = 'xoxb-mock-rework-watchdog-token';
const GRACE_STEP_MS = 15 * 60_000;

const loadReworkWatchdog = () => import('../src/shared/rework-watchdog.mjs');

function makeTempEnv(t, prefix = 'gtd-rw-wd-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  t.after(() => {
    db.close();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, secretsPath };
}

function makeWorkerControlCfg(repo, { localPath, maxRework = 3, slackAccountId = 'chacct:slack:rw1' } = {}) {
  return normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    defaultOccupancyTtlMin: 45,
    repos: [
      {
        repo,
        localPath,
        enabled: true,
      },
    ],
    channelAccounts: [
      {
        id: slackAccountId,
        provider: 'slack',
        label: 'Test Slack',
        workspaceId: 'T_TEST',
        accountId: 'U_BOT',
        botId: 'B_BOT',
      },
    ],
    subscriptions: [
      {
        id: `sub:${repo.replace('/', '__')}:worker`,
        repo,
        name: 'Worker',
        unit: 'Worker-A',
        role: 'worker',
        enabled: true,
        routeMode: 'ephemeral',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue'],
          allLabels: ['stage:work'],
          anyLabels: [],
          excludeLabels: ['stage:blocked', '叫停'],
          wakeAgentIds: ['worker'],
          allowSelfWakeMarkers: true,
          respectLeases: true,
          maxRework,
        },
      },
      {
        id: `sub:${repo.replace('/', '__')}:control`,
        repo,
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-control-1',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue', 'pr'],
          allLabels: [],
          anyLabels: ['stage:spec', 'stage:human-gate', 'stage:blocked', 'stage:merge-queue'],
          excludeLabels: ['叫停'],
          respectLeases: false,
        },
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId: slackAccountId,
          channelId: 'C_CTRL',
          channelName: 'ctrl-test',
          triggerMode: 'all',
          notifyOnEscalation: true,
        },
      },
    ],
  });
}

function makeHarness({ dir, secretsPath, slackAccountId = 'chacct:slack:rw1', repo }) {
  setChannelSecret(slackAccountId, { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const slackPosts = [];
  const ghCalls = [];
  const dispatchPrompts = [];
  const notifyCalls = [];
  let convSeq = 0;
  let lastConvId = '';
  let commentSeq = 500;

  const execFn = async (bin, args) => {
    const binName = path.basename(String(bin || ''));
    if (binName === 'gh' || String(bin).endsWith('/gh')) {
      ghCalls.push(args);
      if (args.includes('/user') || args.includes('user')) {
        return { stdout: JSON.stringify({ login: 'bot-worker', name: 'Bot Worker' }), stderr: '' };
      }
      return {
        stdout: JSON.stringify({ id: ++commentSeq, user: { login: 'bot-worker' } }),
        stderr: '',
      };
    }
    dispatchPrompts.push(args.at(-1) || '');
    if (args.includes('new-conversation') || args[0] === 'new-conversation') {
      convSeq += 1;
      lastConvId = `conv-worker-${convSeq}`;
      return { stdout: JSON.stringify({ conversationId: lastConvId }), stderr: '' };
    }
    return { stdout: 'ok', stderr: '' };
  };

  const fetchFn = async (url, init = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (String(url).includes('chat.postMessage')) {
      slackPosts.push(body);
      return {
        ok: true,
        json: async () => ({
          ok: true,
          channel: body.channel || 'C_CTRL',
          ts: `1700.${slackPosts.length}`,
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({ ok: true, messages: [] }),
    };
  };

  const notifyFn = async (title, body) => {
    notifyCalls.push({ title, body });
  };

  return {
    repo,
    dir,
    slackPosts,
    ghCalls,
    dispatchPrompts,
    notifyCalls,
    execFn,
    fetchFn,
    notifyFn,
    getLastConvId: () => lastConvId,
    getConvSeq: () => convSeq,
  };
}

function makeLeaseEvent({ issue, nonce, unit = 'Worker-A', slot = 'default', status = 'active', acquiredAtMs, expiresAtMs, eventId }) {
  const payload = {
    issue,
    slot,
    unit,
    nonce,
    status,
    ...(acquiredAtMs ? { acquiredAt: new Date(acquiredAtMs).toISOString() } : {}),
    ...(expiresAtMs ? { expiresAt: new Date(expiresAtMs).toISOString() } : {}),
  };
  const ts = status === 'released' ? (expiresAtMs || acquiredAtMs || Date.now()) : (acquiredAtMs || Date.now());
  return {
    event_uid: `comment:${eventId}`,
    event_type: 'comment',
    author_login: 'bot-worker',
    body: `<!-- factory:lease ${JSON.stringify(payload)} -->\n【${unit}】lease ${status} (${nonce})`,
    created_at_iso: new Date(ts).toISOString(),
    created_at_ms: ts,
  };
}

function upsertIssue(db, { scopeKey, repo, number, labels, ts, title = `Issue #${number}` }) {
  const stage = labels.find((l) => l.startsWith('stage:')) || '';
  db.upsertRepoItem(
    {
      scopeKey,
      repo,
      number,
      kind: 'issue',
      title,
      state: 'open',
      labels,
      stage,
      html_url: `https://github.com/${repo}/issues/${number}`,
      updated_at_ms: ts,
    },
    ts
  );
}

test('rework-watchdog helper exports constants, moved helpers, and validates maxTotalWatchdogRetries without clamping negatives', async (t) => {
  const mod = await loadReworkWatchdog();
  assert.equal(mod.WATCHDOG_RETRY_EPOCH_KEY, 'stage_rule_watchdog_retries');
  assert.equal(mod.DEFAULT_MAX_TOTAL_WATCHDOG_RETRIES, 6);

  assert.equal(typeof mod.resolveLeaseMaxRetries, 'function');
  assert.equal(typeof mod.buildWatchdogDedupKey, 'function');
  assert.equal(typeof mod.resolveLeaseNonce, 'function');
  assert.equal(typeof mod.resolveMaxTotalWatchdogRetries, 'function');
  assert.equal(typeof mod.getWatchdogRetryCount, 'function');
  assert.equal(typeof mod.computeEffectiveReworkCount, 'function');
  assert.equal(typeof mod.recordWatchdogRetryEpochs, 'function');

  // Verify moved helper behavior
  assert.equal(mod.resolveLeaseNonce({ nonce: 'n-abc', commentId: 9 }), 'n-abc');
  assert.equal(mod.resolveLeaseNonce({ commentId: 42 }), '42');
  assert.equal(mod.resolveLeaseNonce({}), 'no-nonce');
  assert.equal(
    mod.buildWatchdogDedupKey({
      scopeKey: 'github.com|default|acme/demo',
      repo: 'acme/demo',
      number: 7,
      subscriptionId: 'sub:w',
      unit: 'Worker-A',
      nonce: 'n1',
    }),
    'watchdog:github.com|default|acme/demo#7:sub:w:Worker-A:n1'
  );

  // Invalid maxTotalWatchdogRetries values MUST fall back to 6 (never clamped to 0)
  for (const invalid of [-1, -99, 'abc', '3', NaN, Infinity, -Infinity, 1.5, null, undefined, true, false]) {
    assert.equal(
      mod.resolveMaxTotalWatchdogRetries({}, {}, invalid),
      6,
      `explicit invalid value ${String(invalid)} must fall back to 6`
    );
    assert.equal(
      mod.resolveMaxTotalWatchdogRetries({ leases: { maxTotalWatchdogRetries: invalid } }, {}, undefined),
      6,
      `cfg.leases invalid value ${String(invalid)} must fall back to 6`
    );
  }

  // Valid non-negative integers including 0 are accepted
  assert.equal(mod.resolveMaxTotalWatchdogRetries({}, {}, 0), 0);
  assert.equal(mod.resolveMaxTotalWatchdogRetries({}, {}, 9), 9);

  // Precedence order: explicitMax -> cfg.leases -> cfg.maxTotalWatchdogRetries -> repoConfig.leases -> factory/config.json -> default(6)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rw-cfg-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpDir, 'factory'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'factory', 'config.json'),
    JSON.stringify({ leases: { maxTotalWatchdogRetries: 5 } }),
    'utf8'
  );

  const repoCfg = { localPath: tmpDir, leases: { maxTotalWatchdogRetries: 4 } };
  const repoOnlyCfg = { localPath: tmpDir };
  assert.equal(
    mod.resolveMaxTotalWatchdogRetries(
      { leases: { maxTotalWatchdogRetries: 2 }, maxTotalWatchdogRetries: 3 },
      repoCfg,
      1
    ),
    1
  );
  assert.equal(
    mod.resolveMaxTotalWatchdogRetries(
      { leases: { maxTotalWatchdogRetries: 2 }, maxTotalWatchdogRetries: 3 },
      repoCfg,
      undefined
    ),
    2
  );
  assert.equal(
    mod.resolveMaxTotalWatchdogRetries({ maxTotalWatchdogRetries: 3 }, repoCfg, undefined),
    3
  );
  assert.equal(mod.resolveMaxTotalWatchdogRetries({}, repoCfg, undefined), 4);
  assert.equal(mod.resolveMaxTotalWatchdogRetries({}, repoOnlyCfg, undefined), 5);
  assert.equal(mod.resolveMaxTotalWatchdogRetries({}, {}, undefined), 6);

  // Negative value in factory/config.json also falls back to 6
  fs.writeFileSync(
    path.join(tmpDir, 'factory', 'config.json'),
    JSON.stringify({ leases: { maxTotalWatchdogRetries: -3 } }),
    'utf8'
  );
  assert.equal(mod.resolveMaxTotalWatchdogRetries({}, repoOnlyCfg, undefined), 6);
});

test('computeEffectiveReworkCount clamps floor to (1, 0) and ignores negative watchdogRetries', async () => {
  const { computeEffectiveReworkCount } = await loadReworkWatchdog();

  assert.deepEqual(
    computeEffectiveReworkCount({ nextEpoch: 7, baseEpoch: 0, watchdogRetries: 3 }),
    { effectiveRunEpoch: 4, reworkCount: 3 }
  );
  assert.deepEqual(
    computeEffectiveReworkCount({ nextEpoch: 8, baseEpoch: 0, watchdogRetries: 3 }),
    { effectiveRunEpoch: 5, reworkCount: 4 }
  );
  // Boundary: baseEpoch + watchdogRetries >= nextEpoch clamps to (1, 0)
  assert.deepEqual(
    computeEffectiveReworkCount({ nextEpoch: 3, baseEpoch: 2, watchdogRetries: 5 }),
    { effectiveRunEpoch: 1, reworkCount: 0 }
  );
  assert.deepEqual(
    computeEffectiveReworkCount({ nextEpoch: 4, baseEpoch: 4, watchdogRetries: 0 }),
    { effectiveRunEpoch: 1, reworkCount: 0 }
  );
  // Negative watchdogRetries cannot inflate reworkCount
  assert.deepEqual(
    computeEffectiveReworkCount({ nextEpoch: 4, baseEpoch: 0, watchdogRetries: -2 }),
    { effectiveRunEpoch: 4, reworkCount: 3 }
  );
});

test('recordWatchdogRetryEpochs uses atomic SAVEPOINT, prevents 0->2 drift, rolls back+releases on error, and supports mock db', async (t) => {
  const {
    WATCHDOG_RETRY_EPOCH_KEY,
    computeEffectiveReworkCount,
    getWatchdogRetryCount,
    recordWatchdogRetryEpochs,
  } = await loadReworkWatchdog();

  const env = makeTempEnv(t, 'gtd-rw-sp-');
  const scope = { gitHost: 'github.com', accountId: 'default', repo: 'acme/sp-demo', scopeKey: 'github.com|default|acme/sp-demo' };
  const subId = 'sub:acme__sp-demo:worker';

  // 1. prevEpoch === 0 jumping directly to nextEpoch === 2 must record delta=2 (no +1 drift)
  assert.equal(getWatchdogRetryCount(env.db, subId, scope, 10), 0);
  const afterJump = recordWatchdogRetryEpochs(env.db, {
    subscriptionId: subId,
    scope,
    number: 10,
    prevEpoch: 0,
    nextEpoch: 2,
    nowMs: 1000,
  });
  assert.equal(afterJump, 2);
  assert.equal(env.db.getLabelEpoch(subId, scope, 10, 'stage_rule').epoch, 2);
  assert.equal(env.db.getLabelEpoch(subId, scope, 10, 'stage_rule_enter').epoch, 2);
  assert.equal(env.db.getLabelEpoch(subId, scope, 10, WATCHDOG_RETRY_EPOCH_KEY).epoch, 2);
  assert.deepEqual(
    computeEffectiveReworkCount({ nextEpoch: 3, baseEpoch: 0, watchdogRetries: afterJump }),
    { effectiveRunEpoch: 1, reworkCount: 0 }
  );

  // 2. Atomic SAVEPOINT rollback + paired RELEASE when 3rd write throws
  env.db.setLabelEpoch(subId, scope, 11, 'stage_rule', { isActive: true, epoch: 1 }, 2000);
  env.db.setLabelEpoch(subId, scope, 11, 'stage_rule_enter', { isActive: true, epoch: 1 }, 2000);
  env.db.setLabelEpoch(subId, scope, 11, WATCHDOG_RETRY_EPOCH_KEY, { isActive: true, epoch: 1 }, 2000);

  const sqlCalls = [];
  const origExec = env.db.conn.exec.bind(env.db.conn);
  const origSetEpoch = env.db.setLabelEpoch.bind(env.db);
  env.db.conn.exec = (sql) => {
    sqlCalls.push(String(sql).trim());
    return origExec(sql);
  };
  env.db.setLabelEpoch = (sId, sc, num, ruleKey, val, ts) => {
    if (ruleKey === WATCHDOG_RETRY_EPOCH_KEY) {
      throw new Error('simulated watchdog epoch write failure');
    }
    return origSetEpoch(sId, sc, num, ruleKey, val, ts);
  };

  try {
    assert.throws(
      () =>
        recordWatchdogRetryEpochs(env.db, {
          subscriptionId: subId,
          scope,
          number: 11,
          prevEpoch: 1,
          nextEpoch: 2,
          nowMs: 3000,
        }),
      /simulated watchdog epoch write failure/
    );
  } finally {
    env.db.conn.exec = origExec;
    env.db.setLabelEpoch = origSetEpoch;
  }

  const spMatch = sqlCalls.find((s) => /^SAVEPOINT\s+\S+/i.test(s));
  assert.ok(spMatch, `expected SAVEPOINT in SQL log, got: ${JSON.stringify(sqlCalls)}`);
  const spName = spMatch.split(/\s+/)[1].replace(/;$/, '');
  const rollbackIdx = sqlCalls.findIndex((s) => new RegExp(`^ROLLBACK\\s+TO\\s+(?:SAVEPOINT\\s+)?${spName}\\b`, 'i').test(s));
  const releaseIdx = sqlCalls.findIndex((s) => new RegExp(`^RELEASE\\s+(?:SAVEPOINT\\s+)?${spName}\\b`, 'i').test(s));
  assert.ok(rollbackIdx >= 0, `expected paired ROLLBACK TO ${spName}, got: ${JSON.stringify(sqlCalls)}`);
  assert.ok(releaseIdx > rollbackIdx, `expected paired RELEASE ${spName} after ROLLBACK TO, got: ${JSON.stringify(sqlCalls)}`);

  // No partial writes persisted and no dangling savepoint left open
  assert.equal(env.db.getLabelEpoch(subId, scope, 11, 'stage_rule').epoch, 1);
  assert.equal(env.db.getLabelEpoch(subId, scope, 11, 'stage_rule_enter').epoch, 1);
  assert.equal(env.db.getLabelEpoch(subId, scope, 11, WATCHDOG_RETRY_EPOCH_KEY).epoch, 1);
  env.db.conn.exec('SAVEPOINT verify_clean_sp');
  env.db.conn.exec('RELEASE verify_clean_sp');

  // 3. Mock db without conn falls back to sequential setLabelEpoch calls
  const store = new Map();
  const mockDb = {
    getLabelEpoch(_subId, _scope, _num, ruleKey) {
      return store.get(ruleKey) || { is_active: 0, epoch: 0 };
    },
    setLabelEpoch(_subId, _scope, _num, ruleKey, { isActive, epoch }) {
      store.set(ruleKey, { is_active: isActive ? 1 : 0, epoch });
    },
  };
  store.set(WATCHDOG_RETRY_EPOCH_KEY, { is_active: 1, epoch: 2 });
  const mockTotal = recordWatchdogRetryEpochs(mockDb, {
    subscriptionId: subId,
    scope,
    number: 12,
    prevEpoch: 3,
    nextEpoch: 4,
    nowMs: 4000,
  });
  assert.equal(mockTotal, 3);
  assert.equal(store.get('stage_rule')?.epoch, 4);
  assert.equal(store.get('stage_rule_enter')?.epoch, 4);
  assert.equal(store.get(WATCHDOG_RETRY_EPOCH_KEY)?.epoch, 3);
});

test('orchestrator #460 sequence decouples session_dead retries from maxRework so e7 dispatches and e8 triggers rework_limit_exceeded', async (t) => {
  const env = makeTempEnv(t, 'gtd-rw-460-');
  const repo = 'acme/rw-460-demo';
  const scopeKey = `github.com|default|${repo}`;
  const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
  const cfg = makeWorkerControlCfg(repo, { localPath: env.dir, maxRework: 3 });
  const h = makeHarness({ dir: env.dir, secretsPath: env.secretsPath, repo });

  let ts = 1_790_000_000_000;
  let eventId = 100;
  const issue = 460;

  const evalTick = (localConversations = []) =>
    evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: ts,
      execFn: h.execFn,
      fetchFn: h.fetchFn,
      notifyFn: h.notifyFn,
      secretsPath: env.secretsPath,
      localConversations,
    });

  const transitionTo = async (stageLabel) => {
    ts += 10_000;
    upsertIssue(env.db, { scopeKey, repo, number: issue, labels: [stageLabel, 'P2'], ts });
    return evalTick([]);
  };

  const triggerSessionDead = async (nonce) => {
    const convId = h.getLastConvId();
    const acq = ts + 5_000;
    env.db.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({
        issue,
        nonce,
        acquiredAtMs: acq,
        expiresAtMs: acq + 90 * 60_000,
        status: 'active',
        eventId: ++eventId,
      }),
    ]);
    ts = acq + GRACE_STEP_MS;
    const res = await evalTick([
      { id: convId, runState: 'RUN_STATE_ERROR', updateTime: new Date(acq + 60_000).toISOString() },
    ]);
    // Release previous dead nonce before next step
    env.db.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({
        issue,
        nonce,
        status: 'released',
        expiresAtMs: ts + 1000,
        eventId: ++eventId,
      }),
    ]);
    ts += 2_000;
    return res;
  };

  // e1: initial dispatch
  const r1 = await transitionTo('stage:work');
  assert.equal(r1.dispatched.filter((d) => d.subscriptionId === workerSubId).length, 1);
  assert.equal(r1.circuitBreaks.length, 0);
  await transitionTo('stage:judge');

  // e2: real rework #1 -> e3: session_dead retry
  const r2 = await transitionTo('stage:work');
  assert.equal(r2.dispatched.filter((d) => d.subscriptionId === workerSubId).length, 1);
  const r3 = await triggerSessionDead('n-e3');
  assert.equal(r3.dispatched.filter((d) => d.watchdogReason === 'session_dead' && d.watchdogAction === 'retry').length, 1);
  assert.equal(r3.circuitBreaks.length, 0);
  assert.match(h.dispatchPrompts.at(-1), /上次租约超时\/中断，先检查遗留 worktree 与未提交改动/);
  await transitionTo('stage:judge');

  // e4: real rework #2 -> e5: session_dead -> e6: session_dead
  const r4 = await transitionTo('stage:work');
  assert.equal(r4.dispatched.filter((d) => d.subscriptionId === workerSubId).length, 1);
  const r5 = await triggerSessionDead('n-e5');
  assert.equal(r5.dispatched.filter((d) => d.watchdogReason === 'session_dead' && d.watchdogAction === 'retry').length, 1);
  const r6 = await triggerSessionDead('n-e6');
  assert.equal(r6.dispatched.filter((d) => d.watchdogReason === 'session_dead' && d.watchdogAction === 'retry').length, 1);
  await transitionTo('stage:judge');

  // Verify epoch & decoupled watchdog retry counter before e7
  assert.equal(env.db.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, 6);
  assert.equal(env.db.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 3);

  // e7: 3rd real rework -> reworkCount = 7 - 0 - 3 - 1 = 3 <= 3, MUST dispatch and NOT circuit break!
  const r7 = await transitionTo('stage:work');
  assert.equal(r7.circuitBreaks.length, 0, 'e7 (3rd real rework with 3 session_dead retries) must NOT trip maxRework');
  assert.equal(r7.dispatched.filter((d) => d.subscriptionId === workerSubId).length, 1, 'e7 must dispatch Worker');
  assert.equal(env.db.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, 7);
  await transitionTo('stage:judge');

  // e8: 4th real rework -> reworkCount = 8 - 0 - 3 - 1 = 4 > 3, MUST trip rework_limit_exceeded!
  const r8 = await transitionTo('stage:work');
  assert.equal(r8.circuitBreaks.length, 1, 'e8 (4th real rework) must trip rework_limit_exceeded');
  assert.equal(r8.circuitBreaks[0].reason, 'rework_limit_exceeded');
  assert.equal(r8.circuitBreaks[0].epoch, 8);
  assert.equal(r8.circuitBreaks[0].reworkCount, 4);
  assert.equal(r8.circuitBreaks[0].maxRework, 3);
  assert.equal(env.db.getRepoItem(scopeKey, issue).stage, 'stage:blocked');
});

test('orchestrator triggers independent lease_watchdog_exhausted at cumulative total=6 across Judge rounds with accurate visit/total alerts', async (t) => {
  const env = makeTempEnv(t, 'gtd-rw-total6-');
  const repo = 'acme/rw-total-demo';
  const scopeKey = `github.com|default|${repo}`;
  const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
  const cfg = makeWorkerControlCfg(repo, { localPath: env.dir, maxRework: 3 });
  const h = makeHarness({ dir: env.dir, secretsPath: env.secretsPath, repo });

  let ts = 1_791_000_000_000;
  let eventId = 200;
  const issue = 465;

  const evalTick = (localConversations = []) =>
    evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: ts,
      execFn: h.execFn,
      fetchFn: h.fetchFn,
      notifyFn: h.notifyFn,
      secretsPath: env.secretsPath,
      localConversations,
    });

  const enterStage = async (stageLabel) => {
    ts += 10_000;
    upsertIssue(env.db, { scopeKey, repo, number: issue, labels: [stageLabel, 'P2'], ts });
    return evalTick([]);
  };

  const triggerSessionDead = async (nonce, { releaseAfter = true } = {}) => {
    const convId = h.getLastConvId();
    const acq = ts + 5_000;
    env.db.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({
        issue,
        nonce,
        acquiredAtMs: acq,
        expiresAtMs: acq + 90 * 60_000,
        status: 'active',
        eventId: ++eventId,
      }),
    ]);
    ts = acq + GRACE_STEP_MS;
    const res = await evalTick([
      { id: convId, runState: 'RUN_STATE_ERROR', updateTime: new Date(acq + 60_000).toISOString() },
    ]);
    if (releaseAfter) {
      env.db.upsertRepoEvents(scopeKey, issue, [
        makeLeaseEvent({
          issue,
          nonce,
          status: 'released',
          expiresAtMs: ts + 1000,
          eventId: ++eventId,
        }),
      ]);
      ts += 2_000;
    }
    return res;
  };

  const triggerLeaseExpired = async (nonce, { releaseAfter = true } = {}) => {
    const acq = ts + 5_000;
    const exp = acq + 30_000;
    env.db.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({
        issue,
        nonce,
        acquiredAtMs: acq,
        expiresAtMs: exp,
        status: 'active',
        eventId: ++eventId,
      }),
    ]);
    ts = exp + 60_000;
    const res = await evalTick([]);
    if (releaseAfter) {
      env.db.upsertRepoEvents(scopeKey, issue, [
        makeLeaseEvent({
          issue,
          nonce,
          status: 'released',
          expiresAtMs: ts + 1000,
          eventId: ++eventId,
        }),
      ]);
      ts += 2_000;
    }
    return res;
  };

  // Round 1: e1 enter, 2 session_dead retries (e2, e3) -> visit resets on exit, total=2
  await enterStage('stage:work');
  assert.equal((await triggerSessionDead('r1-n1')).dispatched.filter((d) => d.watchdogAction === 'retry').length, 1);
  assert.equal((await triggerSessionDead('r1-n2')).dispatched.filter((d) => d.watchdogAction === 'retry').length, 1);
  await enterStage('stage:judge');

  // Round 2: e4 rework #1, lease_expired (e5) + session_dead (e6) -> total=4
  assert.equal((await enterStage('stage:work')).dispatched.filter((d) => d.subscriptionId === workerSubId).length, 1);
  assert.equal((await triggerLeaseExpired('r2-n1')).dispatched.filter((d) => d.watchdogReason === 'lease_expired' && d.watchdogAction === 'retry').length, 1);
  assert.equal((await triggerSessionDead('r2-n2')).dispatched.filter((d) => d.watchdogReason === 'session_dead' && d.watchdogAction === 'retry').length, 1);
  await enterStage('stage:judge');

  // Round 3: e7 rework #2, session_dead (e8) + lease_expired (e9) -> total=6
  assert.equal((await enterStage('stage:work')).dispatched.filter((d) => d.subscriptionId === workerSubId).length, 1);
  assert.equal((await triggerSessionDead('r3-n1')).dispatched.filter((d) => d.watchdogAction === 'retry').length, 1);
  assert.equal((await triggerLeaseExpired('r3-n2')).dispatched.filter((d) => d.watchdogAction === 'retry').length, 1);
  await enterStage('stage:judge');

  assert.equal(env.db.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 6);

  // Round 4: e10 rework #3 (reworkCount = 10 - 0 - 6 - 1 = 3 <= 3) -> dispatches Worker!
  const r10 = await enterStage('stage:work');
  assert.equal(r10.circuitBreaks.length, 0);
  assert.equal(r10.dispatched.filter((d) => d.subscriptionId === workerSubId).length, 1);

  // 7th watchdog event in Round 4 has visit=0/2, total=6/6 -> MUST trigger independent lease_watchdog_exhausted!
  const exhaustTick = await triggerSessionDead('r4-n1', { releaseAfter: false });
  assert.equal(exhaustTick.circuitBreaks.length, 0, 'total watchdog exhaustion must not trigger rework_limit_exceeded');
  assert.equal(exhaustTick.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted').length, 1);

  const esc = exhaustTick.escalations.find((e) => e.kind === 'lease_watchdog_exhausted');
  const wdEntry = exhaustTick.watchdog.find((w) => w.watchdogAction === 'escalated');
  assert.ok(esc);
  assert.ok(wdEntry);
  assert.equal(esc.retries, 0);
  assert.equal(esc.maxRetries, 2);
  assert.equal(esc.totalWatchdogRetries, 6);
  assert.equal(esc.maxTotalWatchdogRetries, 6);
  assert.equal(wdEntry.totalWatchdogRetries, 6);
  assert.equal(wdEntry.maxTotalWatchdogRetries, 6);

  const terminalLog = env.db.getDispatchByEventKey(esc.terminalDispatchEventKey);
  assert.ok(terminalLog);
  assert.equal(terminalLog.status, 'failed');
  assert.equal(terminalLog.rule_reason, 'session_dead_exhausted');
  assert.match(terminalLog.detail, /visit=0\/2/);
  assert.match(terminalLog.detail, /total=6\/6/);

  const slackAlert = h.slackPosts.find((p) => /租约看门狗熔断告警/.test(p.text || ''));
  assert.ok(slackAlert, 'Slack escalation alert must preserve 租约看门狗熔断告警 header');
  assert.match(slackAlert.text, /visit=0\/2/);
  assert.match(slackAlert.text, /total=6\/6/);
  assert.doesNotMatch(slackAlert.text, /已重派 0 次仍未闭环（上限 2 次）/);
  assert.match(slackAlert.text, /1\. \[推荐\] 检查 .* 后释放槽位重新派发/);
});

test('same-stage resetReworkCounter zeros watchdog retries, keeps epoch monotonic, supersedes stale logs, and allows re-escalation', async (t) => {
  const env = makeTempEnv(t, 'gtd-rw-reset-');
  const repo = 'acme/rw-reset-demo';
  const scopeKey = `github.com|default|${repo}`;
  const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
  const cfg = makeWorkerControlCfg(repo, { localPath: env.dir, maxRework: 3 });
  const h = makeHarness({ dir: env.dir, secretsPath: env.secretsPath, repo });

  // Optional chaining compatibility: mock db without supersedeLeaseWatchdog must not throw
  const mockStore = new Map();
  const mockDbNoSupersede = {
    getLabelEpoch(_s, _sc, _n, key) {
      return mockStore.get(key) || { is_active: 0, epoch: 0 };
    },
    setLabelEpoch(_s, _sc, _n, key, { isActive, epoch }) {
      mockStore.set(key, { is_active: isActive ? 1 : 0, epoch });
    },
  };
  mockStore.set('stage_rule', { is_active: 1, epoch: 4 });
  mockStore.set('stage_rule_watchdog_retries', { is_active: 1, epoch: 2 });
  const mockResetRes = resetReworkCounter(mockDbNoSupersede, {
    subscriptionId: workerSubId,
    scopeKey,
    repo,
    number: 99,
    nowMs: 1000,
  });
  assert.deepEqual(mockResetRes, {
    subscriptionId: workerSubId,
    scopeKey,
    repo,
    number: 99,
    resetBaselineEpoch: 4,
  });
  assert.equal(mockStore.get('stage_rule_watchdog_retries')?.epoch, 0);
  assert.equal(mockStore.get('stage_rule_watchdog_retries')?.is_active, 0);

  let ts = 1_792_000_000_000;
  let eventId = 300;
  const issue = 466;

  const evalTick = (localConversations = []) =>
    evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: ts,
      execFn: h.execFn,
      fetchFn: h.fetchFn,
      notifyFn: h.notifyFn,
      secretsPath: env.secretsPath,
      localConversations,
    });

  const triggerSessionDead = async (nonce, { releaseAfter = true } = {}) => {
    const convId = h.getLastConvId();
    const acq = ts + 5_000;
    env.db.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({
        issue,
        nonce,
        acquiredAtMs: acq,
        expiresAtMs: acq + 90 * 60_000,
        status: 'active',
        eventId: ++eventId,
      }),
    ]);
    ts = acq + GRACE_STEP_MS;
    const res = await evalTick([
      { id: convId, runState: 'RUN_STATE_ERROR', updateTime: new Date(acq + 60_000).toISOString() },
    ]);
    if (releaseAfter) {
      env.db.upsertRepoEvents(scopeKey, issue, [
        makeLeaseEvent({
          issue,
          nonce,
          status: 'released',
          expiresAtMs: ts + 1000,
          eventId: ++eventId,
        }),
      ]);
      ts += 2_000;
    }
    return res;
  };

  // Enter stage:work (e1) -> 2 retries (e2, e3) -> 3rd session_dead escalates
  upsertIssue(env.db, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
  await evalTick([]);
  await triggerSessionDead('s1-n1');
  await triggerSessionDead('s1-n2');
  const firstEscTick = await triggerSessionDead('s1-n3', { releaseAfter: false });
  assert.equal(firstEscTick.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted').length, 1);
  assert.equal(env.db.listActiveOccupancy({ scopeKey, number: issue, subscriptionId: workerSubId }).length, 0);

  const epochBeforeReset = env.db.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch;
  assert.equal(epochBeforeReset, 3);
  assert.equal(env.db.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 2);
  const logsBeforeReset = env.db.listLeaseWatchdogLogs({ scopeKey, number: issue, subscriptionId: workerSubId });
  assert.ok(logsBeforeReset.some((r) => r.action === 'escalated' && Number(r.superseded) === 0));

  // Same-stage resetReworkCounter (idempotent on repeat calls)
  ts += 10_000;
  const reset1 = resetReworkCounter(env.db, { subscriptionId: workerSubId, scopeKey, repo, number: issue, nowMs: ts });
  const reset2 = resetReworkCounter(env.db, { subscriptionId: workerSubId, scopeKey, repo, number: issue, nowMs: ts + 1000 });
  assert.deepEqual(reset1, {
    subscriptionId: workerSubId,
    scopeKey,
    repo,
    number: issue,
    resetBaselineEpoch: epochBeforeReset,
  });
  assert.deepEqual(reset2, reset1);
  assert.equal(env.db.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, epochBeforeReset);
  assert.equal(env.db.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_rework_base').epoch, epochBeforeReset);
  const wdAfterReset = env.db.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries');
  assert.equal(Number(wdAfterReset.is_active), 0);
  assert.equal(Number(wdAfterReset.epoch), 0);

  const logsAfterReset = env.db.listLeaseWatchdogLogs({ scopeKey, number: issue, subscriptionId: workerSubId });
  assert.ok(
    logsAfterReset.length >= 3 && logsAfterReset.every((r) => Number(r.superseded) === 1),
    'resetReworkCounter must supersede prior lease_watchdog_log rows so same-stage re-escalation is not swallowed'
  );

  // Release old escalated lease comment and resume in same stage:work (e4)
  env.db.upsertRepoEvents(scopeKey, issue, [
    makeLeaseEvent({
      issue,
      nonce: 's1-n3',
      status: 'released',
      expiresAtMs: ts + 2000,
      eventId: ++eventId,
    }),
  ]);
  ts += 5_000;
  const slackCountBefore = h.slackPosts.length;
  const resumeTick = await evalTick([]);
  assert.equal(resumeTick.dispatched.filter((d) => d.subscriptionId === workerSubId).length, 1);
  assert.equal(env.db.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, 4);

  // Hit visit limit again in the same stage -> MUST fire a fresh escalation AND releaseOccupancy!
  await triggerSessionDead('s2-n1');
  await triggerSessionDead('s2-n2');
  // Ensure an active occupancy row exists right before final escalation to prove releaseOccupancy ran
  env.db.acquireOccupancy({
    memberId: 'Worker-A',
    subscriptionId: workerSubId,
    scopeKey,
    gitHost: 'github.com',
    accountId: 'default',
    repo,
    number: issue,
    slot: 'default',
    conversationId: h.getLastConvId(),
    unit: 'Worker-A',
    ttlMs: 45 * 60_000,
    nowMs: ts,
  });
  const secondEscTick = await triggerSessionDead('s2-n3', { releaseAfter: false });
  assert.equal(
    secondEscTick.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted').length,
    1,
    'second exhaustion after same-stage resetReworkCounter must NOT be swallowed by alreadyEscalated'
  );
  assert.equal(
    env.db.listActiveOccupancy({ scopeKey, number: issue, subscriptionId: workerSubId }).length,
    0,
    'second exhaustion must still call releaseOccupancy'
  );
  assert.ok(h.slackPosts.length > slackCountBefore, 'second exhaustion must post a fresh Slack alert');
});

test('negative control: 4 real Judge rejections without session_dead still trigger rework_limit_exceeded', async (t) => {
  const env = makeTempEnv(t, 'gtd-rw-neg-');
  const repo = 'acme/rw-neg-demo';
  const scopeKey = `github.com|default|${repo}`;
  const sub = {
    id: `sub:${repo.replace('/', '__')}:worker`,
    repo,
    role: 'worker',
    unit: 'Worker-A',
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:work'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      maxRework: 3,
    },
  };
  const item = { scopeKey, repo, number: 123, kind: 'issue', state: 'open' };

  for (let epoch = 1; epoch <= 4; epoch += 1) {
    const enter = evaluateLabelTransition(env.db, sub, { ...item, labels: ['stage:work'] }, epoch * 1000);
    assert.equal(enter.triggered, true);
    assert.equal(enter.circuitBroken, false);
    assert.equal(enter.epoch, epoch);
    const exit = evaluateLabelTransition(env.db, sub, { ...item, labels: ['stage:judge'] }, epoch * 1000 + 500);
    assert.equal(exit.exited, true);
  }

  const fifth = evaluateLabelTransition(env.db, sub, { ...item, labels: ['stage:work'] }, 5000);
  assert.equal(fifth.triggered, false);
  assert.equal(fifth.circuitBroken, true);
  assert.equal(fifth.reason, 'rework_limit_exceeded');
  assert.equal(fifth.reworkCount, 4);
  assert.equal(fifth.maxRework, 3);
});

test('structure and size caps: orchestrator <= 3510 (watchdog helpers extracted), rule-engine <= 800, rework-watchdog <= 800', () => {
  const orchPath = path.join(PROJECT_ROOT, 'src/shared/orchestrator.mjs');
  const ruleEnginePath = path.join(PROJECT_ROOT, 'src/shared/rule-engine.mjs');
  const rwHelperPath = path.join(PROJECT_ROOT, 'src/shared/rework-watchdog.mjs');

  const orchText = fs.readFileSync(orchPath, 'utf8');
  const ruleEngineText = fs.readFileSync(ruleEnginePath, 'utf8');

  assert.ok(countFileLines(orchText) <= 3510, `orchestrator.mjs must stay <= 3510 lines (got ${countFileLines(orchText)})`);
  assert.ok(countFileLines(ruleEngineText) <= 800, `rule-engine.mjs must stay <= 800 lines (got ${countFileLines(ruleEngineText)})`);

  assert.equal(
    /^function\s+resolveLeaseMaxRetries\b/m.test(orchText),
    false,
    'resolveLeaseMaxRetries must be extracted out of orchestrator.mjs into rework-watchdog.mjs'
  );
  assert.equal(
    /^function\s+buildWatchdogDedupKey\b/m.test(orchText),
    false,
    'buildWatchdogDedupKey must be extracted out of orchestrator.mjs into rework-watchdog.mjs'
  );
  assert.equal(
    /^function\s+resolveLeaseNonce\b/m.test(orchText),
    false,
    'resolveLeaseNonce must be extracted out of orchestrator.mjs into rework-watchdog.mjs'
  );

  assert.equal(fs.existsSync(rwHelperPath), true, 'src/shared/rework-watchdog.mjs must exist');
  const rwText = fs.readFileSync(rwHelperPath, 'utf8');
  assert.ok(countFileLines(rwText) <= 800, `rework-watchdog.mjs must stay <= 800 lines (got ${countFileLines(rwText)})`);
});

test('dual-connection concurrent same-nonce watchdog recovery counts once and 4th real rework still trips maxRework', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rw-dual-race-'));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const dbA = new DispatchDb(dbPath);
  const dbB = new DispatchDb(dbPath);
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  t.after(() => {
    dbA.close();
    dbB.close();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const repo = 'acme/rw-dual-race';
  const scopeKey = `github.com|default|${repo}`;
  const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
  const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
  const h = makeHarness({ dir, secretsPath, repo });

  let ts = 1_793_000_000_000;
  let eventId = 400;
  const issue = 465;

  upsertIssue(dbA, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
  const rInit = await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
    nowMs: ts,
    execFn: h.execFn,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });
  assert.equal(rInit.dispatched.length, 1);
  assert.equal(dbA.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, 1);

  const acq = ts + 5_000;
  const exp = acq + 30_000;
  dbA.upsertRepoEvents(scopeKey, issue, [
    makeLeaseEvent({
      issue,
      nonce: 'race-n1',
      acquiredAtMs: acq,
      expiresAtMs: exp,
      status: 'active',
      eventId: ++eventId,
    }),
  ]);
  ts = exp + 60_000;

  let gateEntered;
  const enteredPromise = new Promise((resolve) => {
    gateEntered = resolve;
  });
  let releaseExecA;
  const holdExecA = new Promise((resolve) => {
    releaseExecA = resolve;
  });
  let pausedOnce = false;
  const execFnA = async (bin, args) => {
    const binName = path.basename(String(bin || ''));
    if (binName !== 'gh' && !String(bin).endsWith('/gh') && (args.includes('new-conversation') || args[0] === 'new-conversation')) {
      if (!pausedOnce) {
        pausedOnce = true;
        gateEntered();
        await holdExecA;
      }
    }
    return h.execFn(bin, args);
  };

  const promiseA = evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
    nowMs: ts,
    execFn: execFnA,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });
  await enteredPromise;

  // Connection B runs while Connection A is paused inside external new-conversation execFn
  const resB = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
    nowMs: ts + 1_000,
    execFn: h.execFn,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });
  assert.equal(resB.dispatched.length, 1);
  assert.equal(resB.dispatched[0].status, 'already_processed');
  assert.equal(resB.dispatched[0].watchdogAction, 'already_processed');
  assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 0);
  assert.equal(dbB.listLeaseWatchdogLogs({ scopeKey, number: issue, subscriptionId: workerSubId }).length, 0);

  releaseExecA();
  const resA = await promiseA;
  assert.equal(resA.dispatched.length, 1);
  assert.equal(resA.dispatched[0].status, 'sent');
  assert.equal(resA.dispatched[0].watchdogAction, 'retry');
  assert.equal(h.getConvSeq(), 2, 'must spawn only 1 initial + 1 retry session');
  assert.equal(dbA.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, 2);
  assert.equal(dbA.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 1);
  assert.equal(dbA.listLeaseWatchdogLogs({ scopeKey, number: issue, subscriptionId: workerSubId }).length, 1);

  // Release race-n1 and run 4 real judge -> work rounds: 1..3 dispatch, 4th trips maxRework=3
  dbA.upsertRepoEvents(scopeKey, issue, [
    makeLeaseEvent({ issue, nonce: 'race-n1', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
  ]);
  for (let round = 1; round <= 4; round += 1) {
    ts += 10_000;
    upsertIssue(dbA, { scopeKey, repo, number: issue, labels: ['stage:judge', 'P2'], ts });
    await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: ts,
      execFn: h.execFn,
      fetchFn: h.fetchFn,
      notifyFn: h.notifyFn,
      secretsPath,
      localConversations: [],
    });
    ts += 10_000;
    upsertIssue(dbA, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
    const roundRes = await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: ts,
      execFn: h.execFn,
      fetchFn: h.fetchFn,
      notifyFn: h.notifyFn,
      secretsPath,
      localConversations: [],
    });
    if (round < 4) {
      assert.equal(roundRes.circuitBreaks.length, 0, `round ${round} must not circuit break`);
      assert.equal(roundRes.dispatched.filter((d) => d.subscriptionId === workerSubId).length, 1);
    } else {
      assert.equal(roundRes.circuitBreaks.length, 1, '4th real rework must trip rework_limit_exceeded');
      assert.equal(roundRes.circuitBreaks[0].reason, 'rework_limit_exceeded');
      assert.equal(roundRes.circuitBreaks[0].reworkCount, 4);
      assert.equal(dbA.getRepoItem(scopeKey, issue).stage, 'stage:blocked');
    }
  }
});

test('dual-connection late watchdog return does not regress newer stage epoch, resurrect exited stage, or overwrite resetReworkCounter', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rw-late-'));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const dbA = new DispatchDb(dbPath);
  const dbB = new DispatchDb(dbPath);
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  t.after(() => {
    dbA.close();
    dbB.close();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const repo = 'acme/rw-late-demo';
  const scopeKey = `github.com|default|${repo}`;
  const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
  const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
  const h = makeHarness({ dir, secretsPath, repo });

  let ts = 1_794_000_000_000;
  let eventId = 500;

  // Scenario A: late watchdog returns after judge -> work re-entered newer epoch
  const issueA = 467;
  upsertIssue(dbA, { scopeKey, repo, number: issueA, labels: ['stage:work', 'P2'], ts });
  await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
    nowMs: ts,
    execFn: h.execFn,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });

  const acqA = ts + 5_000;
  const expA = acqA + 30_000;
  dbA.upsertRepoEvents(scopeKey, issueA, [
    makeLeaseEvent({ issue: issueA, nonce: 'late-n1', acquiredAtMs: acqA, expiresAtMs: expA, status: 'active', eventId: ++eventId }),
  ]);
  ts = expA + 60_000;

  let enteredA;
  const enteredPromiseA = new Promise((r) => {
    enteredA = r;
  });
  let releaseA;
  const holdA = new Promise((r) => {
    releaseA = r;
  });
  let gateArmedA = true;
  const pausedExecA = async (bin, args) => {
    const binName = path.basename(String(bin || ''));
    if (gateArmedA && binName !== 'gh' && !String(bin).endsWith('/gh') && (args.includes('new-conversation') || args[0] === 'new-conversation')) {
      gateArmedA = false;
      enteredA();
      await holdA;
    }
    return h.execFn(bin, args);
  };

  const latePromiseA = evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
    nowMs: ts,
    execFn: pausedExecA,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });
  await enteredPromiseA;

  // B runs concurrently, gets already_processed, then lease releases and judge -> work advances stage_rule
  const bConc = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
    nowMs: ts + 1_000,
    execFn: h.execFn,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });
  assert.equal(bConc.dispatched[0].status, 'already_processed');

  dbB.upsertRepoEvents(scopeKey, issueA, [
    makeLeaseEvent({ issue: issueA, nonce: 'late-n1', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
  ]);
  ts += 10_000;
  upsertIssue(dbB, { scopeKey, repo, number: issueA, labels: ['stage:judge', 'P2'], ts });
  await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
    nowMs: ts,
    execFn: h.execFn,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });
  ts += 10_000;
  upsertIssue(dbB, { scopeKey, repo, number: issueA, labels: ['stage:work', 'P2'], ts });
  const reentryRes = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
    nowMs: ts,
    execFn: h.execFn,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });
  assert.equal(reentryRes.dispatched.filter((d) => d.subscriptionId === workerSubId).length, 1);
  const epochBeforeLateReturn = dbB.getLabelEpoch(workerSubId, scopeKey, issueA, 'stage_rule').epoch;
  assert.equal(epochBeforeLateReturn, 2);

  // Release late execFn and verify stage_rule did not regress from e2 and watchdog_retries stayed 0
  releaseA();
  const lateResA = await latePromiseA;
  assert.equal(lateResA.dispatched[0].status, 'sent');

  const rowA = dbB.getLabelEpoch(workerSubId, scopeKey, issueA, 'stage_rule');
  assert.equal(rowA.epoch, epochBeforeLateReturn);
  assert.equal(Number(rowA.is_active), 1);
  assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issueA, 'stage_rule_watchdog_retries').epoch, 0);
  const logsA = dbB.listLeaseWatchdogLogs({ scopeKey, number: issueA, subscriptionId: workerSubId });
  assert.equal(logsA.length, 1);
  assert.equal(Number(logsA[0].superseded), 1);
});

test('dual-connection late watchdog return does not resurrect exited stage or overwrite resetReworkCounter', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rw-late-exit-'));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const dbA = new DispatchDb(dbPath);
  const dbB = new DispatchDb(dbPath);
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  t.after(() => {
    dbA.close();
    dbB.close();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const repo = 'acme/rw-late-exit-demo';
  const scopeKey = `github.com|default|${repo}`;
  const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
  const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
  const h = makeHarness({ dir, secretsPath, repo });

  let ts = 1_794_500_000_000;
  let eventId = 550;
  const issueB = 468;

  upsertIssue(dbB, { scopeKey, repo, number: issueB, labels: ['stage:work', 'P2'], ts });
  await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
    nowMs: ts,
    execFn: h.execFn,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });
  const acqB = ts + 5_000;
  const expB = acqB + 30_000;
  dbB.upsertRepoEvents(scopeKey, issueB, [
    makeLeaseEvent({ issue: issueB, nonce: 'late-exit-n1', acquiredAtMs: acqB, expiresAtMs: expB, status: 'active', eventId: ++eventId }),
  ]);
  ts = expB + 60_000;

  let enteredB;
  const enteredPromiseB = new Promise((r) => {
    enteredB = r;
  });
  let releaseB;
  const holdB = new Promise((r) => {
    releaseB = r;
  });
  let gateArmedB = true;
  const pausedExecB = async (bin, args) => {
    const binName = path.basename(String(bin || ''));
    if (gateArmedB && binName !== 'gh' && !String(bin).endsWith('/gh') && (args.includes('new-conversation') || args[0] === 'new-conversation')) {
      gateArmedB = false;
      enteredB();
      await holdB;
    }
    return h.execFn(bin, args);
  };
  const latePromiseB = evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
    nowMs: ts,
    execFn: pausedExecB,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });
  await enteredPromiseB;

  dbB.upsertRepoEvents(scopeKey, issueB, [
    makeLeaseEvent({ issue: issueB, nonce: 'late-exit-n1', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
  ]);
  ts += 10_000;
  upsertIssue(dbB, { scopeKey, repo, number: issueB, labels: ['stage:judge', 'P2'], ts });
  await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
    nowMs: ts,
    execFn: h.execFn,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });
  resetReworkCounter(dbB, { subscriptionId: workerSubId, scopeKey, repo, number: issueB, nowMs: ts + 1_000 });

  releaseB();
  const lateResB = await latePromiseB;
  assert.equal(lateResB.dispatched[0].status, 'sent');

  // Issue B must stay exited/reset (is_active=0, watchdog_retries=0)
  const rowB = dbB.getLabelEpoch(workerSubId, scopeKey, issueB, 'stage_rule');
  assert.equal(Number(rowB.is_active), 0);
  assert.equal(rowB.epoch, 1);
  assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issueB, 'stage_rule_watchdog_retries').epoch, 0);
  assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issueB, 'stage_rule_rework_base').epoch, 1);
});

test('fault injection on lease_watchdog_log insert rolls back all epochs atomically and replays idempotently without duplicate dispatch', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rw-fault-'));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const dbA = new DispatchDb(dbPath);
  const dbB = new DispatchDb(dbPath);
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  t.after(() => {
    dbA.close();
    dbB.close();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const repo = 'acme/rw-fault-demo';
  const scopeKey = `github.com|default|${repo}`;
  const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
  const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
  const h = makeHarness({ dir, secretsPath, repo });

  let ts = 1_795_000_000_000;
  let eventId = 600;
  const issue = 469;

  upsertIssue(dbA, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
  await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
    nowMs: ts,
    execFn: h.execFn,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });
  assert.equal(h.getConvSeq(), 1);

  const acq = ts + 5_000;
  const exp = acq + 30_000;
  dbA.upsertRepoEvents(scopeKey, issue, [
    makeLeaseEvent({ issue, nonce: 'fault-n1', acquiredAtMs: acq, expiresAtMs: exp, status: 'active', eventId: ++eventId }),
  ]);
  ts = exp + 60_000;

  dbA.conn.exec(`
    CREATE TRIGGER tmp_wd_log_abort
    BEFORE INSERT ON lease_watchdog_log
    BEGIN
      SELECT RAISE(ABORT, 'judge log fault');
    END;
  `);

  await assert.rejects(
    () =>
      evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
        nowMs: ts,
        execFn: h.execFn,
        fetchFn: h.fetchFn,
        notifyFn: h.notifyFn,
        secretsPath,
        localConversations: [],
      }),
    /judge log fault/
  );

  // All 3 epoch updates rolled back with lease_watchdog_log insert failure
  assert.equal(dbA.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, 1);
  assert.equal(dbA.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_enter').epoch, 1);
  assert.equal(dbA.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 0);
  assert.equal(dbA.listLeaseWatchdogLogs({ scopeKey, number: issue, subscriptionId: workerSubId }).length, 0);
  assert.equal(h.getConvSeq(), 2);

  // Remove fault trigger and replay 10s later on dbB: MUST recover without spawning a 3rd session!
  dbA.conn.exec('DROP TRIGGER tmp_wd_log_abort;');
  const replayRes = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
    nowMs: ts + 10_000,
    execFn: h.execFn,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });
  assert.equal(h.getConvSeq(), 2, 'replay after log write fault must NOT dispatch a duplicate session');
  assert.equal(replayRes.dispatched.length, 1);
  assert.equal(replayRes.dispatched[0].status, 'already_processed');
  assert.equal(replayRes.dispatched[0].watchdogAction, 'retry');
  assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, 2);
  assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 1);
  assert.equal(dbB.listLeaseWatchdogLogs({ scopeKey, number: issue, subscriptionId: workerSubId }).length, 1);

  // Subsequent tick is completely deduplicated
  const thirdTick = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
    nowMs: ts + 20_000,
    execFn: h.execFn,
    fetchFn: h.fetchFn,
    notifyFn: h.notifyFn,
    secretsPath,
    localConversations: [],
  });
  assert.equal(thirdTick.dispatched.length, 0);
  assert.equal(thirdTick.watchdog.length, 0);
  assert.equal(h.getConvSeq(), 2);
});

test('config read diagnostics sanitize paths/secrets with throttling, and resolveLeaseMaxRetries preserves null/empty local config semantics', async (t) => {
  const { resolveLeaseMaxRetries, resolveMaxTotalWatchdogRetries } = await loadReworkWatchdog();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rw-diag-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => warns.push(args.map((a) => String(a)).join(' '));
  t.after(() => {
    console.warn = origWarn;
  });

  // 1. Missing config -> silent fallback with zero warnings
  const repoCfg = { repo: 'acme/diag-demo', localPath: tmpDir };
  assert.equal(resolveMaxTotalWatchdogRetries({}, repoCfg, undefined), 6);
  assert.equal(resolveLeaseMaxRetries({}, repoCfg, undefined), 2);
  assert.equal(warns.length, 0);

  // 2. Corrupt config -> sanitized + throttled warning, still falls back cleanly
  fs.mkdirSync(path.join(tmpDir, 'factory'), { recursive: true });
  const mockLeak = `ghp_${'a'.repeat(8)}mock`;
  fs.writeFileSync(
    path.join(tmpDir, 'factory', 'config.json'),
    `{ "token": "${mockLeak}", bad-json }`,
    'utf8'
  );
  assert.equal(resolveMaxTotalWatchdogRetries({}, repoCfg, undefined), 6);
  assert.equal(resolveLeaseMaxRetries({}, repoCfg, undefined), 2);
  assert.equal(resolveMaxTotalWatchdogRetries({}, repoCfg, undefined), 6);
  assert.equal(warns.length, 1, 'corrupt factory/config.json should emit one throttled warning');
  assert.match(warns[0], /factory\/config\.json/);
  assert.equal(warns[0].includes(tmpDir), false, 'warning must not expose raw host temp path');
  assert.equal(warns[0].includes(mockLeak), false, 'warning must redact secret tokens');

  // 3. Preserve original pre-PR semantic: local JSON null / "" maxRetries -> 0 (not 2)
  fs.writeFileSync(
    path.join(tmpDir, 'factory', 'config.json'),
    JSON.stringify({ leases: { maxRetries: null, maxTotalWatchdogRetries: 4 } }),
    'utf8'
  );
  assert.equal(resolveLeaseMaxRetries({}, repoCfg, undefined), 0);
  assert.equal(resolveMaxTotalWatchdogRetries({}, repoCfg, undefined), 4);

  fs.writeFileSync(
    path.join(tmpDir, 'factory', 'config.json'),
    JSON.stringify({ leases: { maxRetries: '' } }),
    'utf8'
  );
  assert.equal(resolveLeaseMaxRetries({}, repoCfg, undefined), 0);
  assert.equal(resolveMaxTotalWatchdogRetries({}, repoCfg, undefined), 6);
});

test('dual-connection concurrent different-nonce watchdog recovery respects maxTotalWatchdogRetries=1 and default 2/6 cap', async (t) => {
  for (const scenario of [
    { name: 'total-cap-1', maxTotal: 1, maxRetries: 2, issue: 470, expectTotalSessions: 2 },
    { name: 'default-2-of-6', maxTotal: 6, maxRetries: 2, issue: 471, expectTotalSessions: 3 },
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gtd-rw-diff-nonce-${scenario.name}-`));
    const dbPath = path.join(dir, 'dispatch.db');
    const secretsPath = path.join(dir, 'channel-secrets.json');
    const dbA = new DispatchDb(dbPath);
    const dbB = new DispatchDb(dbPath);
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
    t.after(() => {
      dbA.close();
      dbB.close();
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const repo = `acme/rw-${scenario.name}`;
    const scopeKey = `github.com|default|${repo}`;
    const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
    const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
    const h = makeHarness({ dir, secretsPath, repo });

    let ts = 1_796_000_000_000;
    let eventId = 700;
    const issue = scenario.issue;

    upsertIssue(dbA, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
    await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: ts,
      execFn: h.execFn,
      fetchFn: h.fetchFn,
      notifyFn: h.notifyFn,
      secretsPath,
      maxLeaseRetries: scenario.maxRetries,
      maxTotalWatchdogRetries: scenario.maxTotal,
      localConversations: [],
    });
    assert.equal(h.getConvSeq(), 1);

    // N1 expires; Connection A pauses inside external new-conversation execFn
    const acq1 = ts + 5_000;
    const exp1 = acq1 + 30_000;
    dbA.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'diff-n1', acquiredAtMs: acq1, expiresAtMs: exp1, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp1 + 60_000;

    let enteredA;
    const enteredPromiseA = new Promise((r) => { enteredA = r; });
    let releaseA;
    const holdA = new Promise((r) => { releaseA = r; });
    let gateArmed = true;
    const pausedExecA = async (bin, args) => {
      const binName = path.basename(String(bin || ''));
      if (gateArmed && binName !== 'gh' && !String(bin).endsWith('/gh') && (args.includes('new-conversation') || args[0] === 'new-conversation')) {
        gateArmed = false;
        enteredA();
        await holdA;
      }
      return h.execFn(bin, args);
    };

    const promiseA = evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: ts,
      execFn: pausedExecA,
      fetchFn: h.fetchFn,
      notifyFn: h.notifyFn,
      secretsPath,
      maxLeaseRetries: scenario.maxRetries,
      maxTotalWatchdogRetries: scenario.maxTotal,
      localConversations: [],
    });
    await enteredPromiseA;

    // While A holds budget lock for N1, release N1 and let N2 expire on Connection B
    const acq2 = ts + 5_000;
    const exp2 = acq2 + 30_000;
    dbB.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'diff-n1', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
      makeLeaseEvent({ issue, nonce: 'diff-n2', acquiredAtMs: acq2, expiresAtMs: exp2, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp2 + 60_000;
    const resB = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts,
      execFn: h.execFn,
      fetchFn: h.fetchFn,
      notifyFn: h.notifyFn,
      secretsPath,
      maxLeaseRetries: scenario.maxRetries,
      maxTotalWatchdogRetries: scenario.maxTotal,
      localConversations: [],
    });
    assert.equal(resB.dispatched.length, 0, `${scenario.name}: N2 must defer while N1 budget lock is in flight`);

    releaseA();
    const resA = await promiseA;
    assert.equal(resA.dispatched.length, 1);
    assert.equal(resA.dispatched[0].status, 'sent');
    assert.equal(resA.dispatched[0].watchdogAction, 'retry');
    assert.equal(dbA.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 1);
    const logsAfterA = dbA.listLeaseWatchdogLogs({ scopeKey, number: issue, subscriptionId: workerSubId });
    assert.equal(logsAfterA.length, 1);
    assert.equal(Number(logsAfterA[0].superseded), 0, `${scenario.name}: N1 must not be falsely superseded`);

    // Next tick on B evaluates N2
    ts += 10_000;
    const resN2 = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts,
      execFn: h.execFn,
      fetchFn: h.fetchFn,
      notifyFn: h.notifyFn,
      secretsPath,
      maxLeaseRetries: scenario.maxRetries,
      maxTotalWatchdogRetries: scenario.maxTotal,
      localConversations: [],
    });
    if (scenario.maxTotal === 1) {
      assert.equal(resN2.dispatched.length, 0, 'maxTotalWatchdogRetries=1 must NOT dispatch N2');
      assert.equal(resN2.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted').length, 1);
      assert.equal(h.getConvSeq(), scenario.expectTotalSessions);
    } else {
      assert.equal(resN2.dispatched.length, 1);
      assert.equal(resN2.dispatched[0].status, 'sent');
      assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 2);

      // Release N2 and let N3 expire -> MUST trigger lease_watchdog_exhausted before dispatching 3rd retry
      const acq3 = ts + 5_000;
      const exp3 = acq3 + 30_000;
      dbB.upsertRepoEvents(scopeKey, issue, [
        makeLeaseEvent({ issue, nonce: 'diff-n2', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
        makeLeaseEvent({ issue, nonce: 'diff-n3', acquiredAtMs: acq3, expiresAtMs: exp3, status: 'active', eventId: ++eventId }),
      ]);
      ts = exp3 + 60_000;
      const resN3 = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
        nowMs: ts,
        execFn: h.execFn,
        fetchFn: h.fetchFn,
        notifyFn: h.notifyFn,
        secretsPath,
        maxLeaseRetries: scenario.maxRetries,
        maxTotalWatchdogRetries: scenario.maxTotal,
        localConversations: [],
      });
      assert.equal(resN3.dispatched.length, 0, 'default 2/6 must NOT dispatch N3 over per-visit cap');
      assert.equal(resN3.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted').length, 1);
      assert.equal(h.getConvSeq(), scenario.expectTotalSessions);
    }
  }
});

test('log write fault followed by cross-stage transition (with or without resetReworkCounter) supersedes stale retry without advancing new stage or consuming budget', async (t) => {
  for (const withReset of [false, true]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gtd-rw-xstage-${withReset ? 'reset' : 'plain'}-`));
    const dbPath = path.join(dir, 'dispatch.db');
    const secretsPath = path.join(dir, 'channel-secrets.json');
    const dbA = new DispatchDb(dbPath);
    const dbB = new DispatchDb(dbPath);
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
    t.after(() => {
      dbA.close();
      dbB.close();
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const repo = `acme/rw-xstage-${withReset ? 'reset' : 'plain'}`;
    const scopeKey = `github.com|default|${repo}`;
    const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
    const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
    const h = makeHarness({ dir, secretsPath, repo });

    let ts = 1_797_000_000_000;
    let eventId = 800;
    const issue = withReset ? 473 : 472;

    upsertIssue(dbA, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
    await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
    });
    assert.equal(h.getConvSeq(), 1);

    const acq1 = ts + 5_000;
    const exp1 = acq1 + 30_000;
    dbA.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'xs-n1', acquiredAtMs: acq1, expiresAtMs: exp1, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp1 + 60_000;

    dbA.conn.exec(`
      CREATE TRIGGER tmp_wd_xs_abort
      BEFORE INSERT ON lease_watchdog_log
      BEGIN
        SELECT RAISE(ABORT, 'judge log fault');
      END;
    `);
    await assert.rejects(
      () => evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
      }),
      /judge log fault/
    );
    dbA.conn.exec('DROP TRIGGER tmp_wd_xs_abort;');
    assert.equal(h.getConvSeq(), 2);

    // Move to stage:judge (keep expired xs-n1 in repo_events), optionally resetReworkCounter, then return to stage:work (e2)
    ts += 10_000;
    upsertIssue(dbB, { scopeKey, repo, number: issue, labels: ['stage:judge', 'P2'], ts });
    await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
    });
    if (withReset) {
      ts += 5_000;
      resetReworkCounter(dbB, { subscriptionId: workerSubId, scopeKey, repo, number: issue, nowMs: ts });
    }
    ts += 10_000;
    upsertIssue(dbB, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
    const reenterRes = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
    });
    assert.equal(reenterRes.dispatched.filter((d) => d.subscriptionId === workerSubId).length, 1);
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, 2);

    // Next tick in e2 evaluates expired xs-n1: MUST mark superseded=1, NOT advance e2->e3, NOT increment total, NOT spawn new session
    ts += 10_000;
    const replayTick = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
    });
    assert.equal(h.getConvSeq(), 3, `withReset=${withReset}: only initial + e2 reentry, no duplicate watchdog session`);
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, 2);
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 0);
    assert.equal(
      dbB.countActiveLeaseWatchdogRetries({ scopeKey, number: issue, subscriptionId: workerSubId, slot: 'default' }),
      0,
      `withReset=${withReset}: stale retry must not consume new visit budget`
    );
    const wdLogs = dbB.listLeaseWatchdogLogs({ scopeKey, number: issue, subscriptionId: workerSubId });
    assert.equal(wdLogs.length, 1);
    assert.equal(Number(wdLogs[0].superseded), 1);

    const xsEntry = replayTick.watchdog.find((w) => w.eventKey?.includes('xs-n1'));
    assert.ok(xsEntry, `withReset=${withReset}: replayTick must report already_processed watchdog outcome`);
    assert.equal(xsEntry.status, 'already_processed');
    assert.equal(xsEntry.watchdogAction, 'already_processed');

    // Subsequent tick in e2 stays deduplicated
    ts += 10_000;
    const idleTick = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
    });
    assert.equal(idleTick.watchdog.length, 0);
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, 2);
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 0);
  }
});

test('classifyWatchdogDispatchOutcome relies strictly on structured DB/status state and never guesses from reason text', async () => {
  const { classifyWatchdogDispatchOutcome } = await loadReworkWatchdog();
  const missingDb = { getDispatchByEventKey: () => null };

  for (const reasonText of ['claim race lost', 'dispatch already claimed', 'event already processed (claimed)', '']) {
    const out = classifyWatchdogDispatchOutcome(missingDb, 'ev:missing', {
      dispatched: false,
      status: 'already_processed',
      reason: reasonText,
    });
    assert.equal(out.postLog, null);
    assert.equal(out.inFlightClaimed, false, `reason="${reasonText}" without DB row must not guess inFlightClaimed`);
    assert.equal(out.handled, false, `reason="${reasonText}" without DB row must not count as handled`);
  }

  const claimedDb = { getDispatchByEventKey: () => ({ status: 'claimed' }) };
  const claimedOut = classifyWatchdogDispatchOutcome(claimedDb, 'ev:claimed', {
    dispatched: false,
    status: 'already_processed',
    reason: '',
  });
  assert.equal(claimedOut.inFlightClaimed, true);
  assert.equal(claimedOut.handled, false);

  const sentDb = { getDispatchByEventKey: () => ({ status: 'sent' }) };
  const sentOut = classifyWatchdogDispatchOutcome(sentDb, 'ev:sent', {
    dispatched: false,
    status: 'already_processed',
    reason: '',
  });
  assert.equal(sentOut.inFlightClaimed, false);
  assert.equal(sentOut.handled, true);
});

test('post-reset same-stage recovery after lease_watchdog_log fault preserves baseline and commits validly while pre-reset dispatch supersedes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rw-postreset-'));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const dbA = new DispatchDb(dbPath);
  const dbB = new DispatchDb(dbPath);
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  t.after(() => {
    dbA.close();
    dbB.close();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const repo = 'acme/rw-postreset-demo';
  const scopeKey = `github.com|default|${repo}`;
  const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
  const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
  const h = makeHarness({ dir, secretsPath, repo });

  let ts = 1_798_000_000_000;
  let eventId = 900;

  // Scenario A: e1 -> judge -> resetReworkCounter (base=1) -> work (e2) -> N1 expires & log fault -> replay N1 in e2
  const issueA = 474;
  upsertIssue(dbA, { scopeKey, repo, number: issueA, labels: ['stage:work', 'P2'], ts });
  await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
    nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
  });
  assert.equal(dbA.getLabelEpoch(workerSubId, scopeKey, issueA, 'stage_rule').epoch, 1);

  ts += 10_000;
  upsertIssue(dbA, { scopeKey, repo, number: issueA, labels: ['stage:judge', 'P2'], ts });
  await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
    nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
  });
  ts += 5_000;
  resetReworkCounter(dbA, { subscriptionId: workerSubId, scopeKey, repo, number: issueA, nowMs: ts });
  assert.equal(dbA.getLabelEpoch(workerSubId, scopeKey, issueA, 'stage_rule_rework_base').epoch, 1);

  ts += 10_000;
  upsertIssue(dbA, { scopeKey, repo, number: issueA, labels: ['stage:work', 'P2'], ts });
  await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
    nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
  });
  assert.equal(dbA.getLabelEpoch(workerSubId, scopeKey, issueA, 'stage_rule').epoch, 2);
  const convBeforeRetry = h.getConvSeq();

  const acq1 = ts + 5_000;
  const exp1 = acq1 + 30_000;
  dbA.upsertRepoEvents(scopeKey, issueA, [
    makeLeaseEvent({ issue: issueA, nonce: 'post-reset-n1', acquiredAtMs: acq1, expiresAtMs: exp1, status: 'active', eventId: ++eventId }),
  ]);
  ts = exp1 + 60_000;

  dbA.conn.exec(`
    CREATE TRIGGER tmp_wd_postreset_abort
    BEFORE INSERT ON lease_watchdog_log
    BEGIN
      SELECT RAISE(ABORT, 'post-reset log fault');
    END;
  `);
  await assert.rejects(
    () => evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
    }),
    /post-reset log fault/
  );
  dbA.conn.exec('DROP TRIGGER tmp_wd_postreset_abort;');
  assert.equal(h.getConvSeq(), convBeforeRetry + 1);
  assert.equal(dbA.getLabelEpoch(workerSubId, scopeKey, issueA, 'stage_rule').epoch, 2);
  assert.equal(dbA.getLabelEpoch(workerSubId, scopeKey, issueA, 'stage_rule_watchdog_retries').epoch, 0);

  // Replay 10s later on dbB: MUST commit validly (superseded=0, total=1, epoch=3) without spawning duplicate session
  ts += 10_000;
  const replayA = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
    nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
  });
  assert.equal(h.getConvSeq(), convBeforeRetry + 1);
  assert.equal(replayA.dispatched.length, 1);
  assert.equal(replayA.dispatched[0].status, 'already_processed');
  assert.equal(replayA.dispatched[0].watchdogAction, 'retry');
  assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issueA, 'stage_rule').epoch, 3);
  assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issueA, 'stage_rule_watchdog_retries').epoch, 1);
  const logsA = dbB.listLeaseWatchdogLogs({ scopeKey, number: issueA, subscriptionId: workerSubId });
  assert.equal(logsA.length, 1);
  assert.equal(Number(logsA[0].superseded), 0);
  assert.equal(logsA[0].action, 'retry');

  // Scenario B (control): dispatch fault BEFORE resetReworkCounter still supersedes after reset + re-entry
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rw-prereset-'));
  const dbPathB = path.join(dirB, 'dispatch.db');
  const secretsPathB = path.join(dirB, 'channel-secrets.json');
  const dbB1 = new DispatchDb(dbPathB);
  const dbB2 = new DispatchDb(dbPathB);
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dirB;
  t.after(() => {
    dbB1.close();
    dbB2.close();
    fs.rmSync(dirB, { recursive: true, force: true });
  });
  const repoB = 'acme/rw-prereset-demo';
  const scopeKeyB = `github.com|default|${repoB}`;
  const workerSubIdB = `sub:${repoB.replace('/', '__')}:worker`;
  const cfgB = makeWorkerControlCfg(repoB, { localPath: dirB, maxRework: 3 });
  const hB = makeHarness({ dir: dirB, secretsPath: secretsPathB, repo: repoB });

  const issueB = 475;
  upsertIssue(dbB1, { scopeKey: scopeKeyB, repo: repoB, number: issueB, labels: ['stage:work', 'P2'], ts });
  await evaluateAndDispatchRepo(dbB1, cfgB, cfgB.repos[0], {
    nowMs: ts, execFn: hB.execFn, fetchFn: hB.fetchFn, notifyFn: hB.notifyFn, secretsPath: secretsPathB, localConversations: [],
  });
  const acq0 = ts + 5_000;
  const exp0 = acq0 + 30_000;
  dbB1.upsertRepoEvents(scopeKeyB, issueB, [
    makeLeaseEvent({ issue: issueB, nonce: 'pre-reset-n0', acquiredAtMs: acq0, expiresAtMs: exp0, status: 'active', eventId: ++eventId }),
  ]);
  ts = exp0 + 60_000;

  dbB1.conn.exec(`
    CREATE TRIGGER tmp_wd_prereset_abort
    BEFORE INSERT ON lease_watchdog_log
    BEGIN
      SELECT RAISE(ABORT, 'pre-reset log fault');
    END;
  `);
  await assert.rejects(
    () => evaluateAndDispatchRepo(dbB1, cfgB, cfgB.repos[0], {
      nowMs: ts, execFn: hB.execFn, fetchFn: hB.fetchFn, notifyFn: hB.notifyFn, secretsPath: secretsPathB, localConversations: [],
    }),
    /pre-reset log fault/
  );
  dbB1.conn.exec('DROP TRIGGER tmp_wd_prereset_abort;');

  ts += 10_000;
  upsertIssue(dbB2, { scopeKey: scopeKeyB, repo: repoB, number: issueB, labels: ['stage:judge', 'P2'], ts });
  await evaluateAndDispatchRepo(dbB2, cfgB, cfgB.repos[0], {
    nowMs: ts, execFn: hB.execFn, fetchFn: hB.fetchFn, notifyFn: hB.notifyFn, secretsPath: secretsPathB, localConversations: [],
  });
  ts += 5_000;
  resetReworkCounter(dbB2, { subscriptionId: workerSubIdB, scopeKey: scopeKeyB, repo: repoB, number: issueB, nowMs: ts });
  ts += 10_000;
  upsertIssue(dbB2, { scopeKey: scopeKeyB, repo: repoB, number: issueB, labels: ['stage:work', 'P2'], ts });
  await evaluateAndDispatchRepo(dbB2, cfgB, cfgB.repos[0], {
    nowMs: ts, execFn: hB.execFn, fetchFn: hB.fetchFn, notifyFn: hB.notifyFn, secretsPath: secretsPathB, localConversations: [],
  });
  assert.equal(dbB2.getLabelEpoch(workerSubIdB, scopeKeyB, issueB, 'stage_rule').epoch, 2);

  ts += 10_000;
  await evaluateAndDispatchRepo(dbB2, cfgB, cfgB.repos[0], {
    nowMs: ts, execFn: hB.execFn, fetchFn: hB.fetchFn, notifyFn: hB.notifyFn, secretsPath: secretsPathB, localConversations: [],
  });
  assert.equal(dbB2.getLabelEpoch(workerSubIdB, scopeKeyB, issueB, 'stage_rule').epoch, 2);
  assert.equal(dbB2.getLabelEpoch(workerSubIdB, scopeKeyB, issueB, 'stage_rule_watchdog_retries').epoch, 0);
  const logsB = dbB2.listLeaseWatchdogLogs({ scopeKey: scopeKeyB, number: issueB, subscriptionId: workerSubIdB });
  assert.equal(logsB.length, 1);
  assert.equal(Number(logsB[0].superseded), 1);
});

test('log write fault followed by lease release and nonce swap settles prior sent dispatch before approving N2 and respects 1 and 2/6 caps', async (t) => {
  for (const scenario of [
    { name: 'cap-1', maxTotal: 1, maxRetries: 2, issue: 476, expectConvs: 2 },
    { name: 'cap-2-6', maxTotal: 6, maxRetries: 2, issue: 477, expectConvs: 3 },
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gtd-rw-swap-${scenario.name}-`));
    const dbPath = path.join(dir, 'dispatch.db');
    const secretsPath = path.join(dir, 'channel-secrets.json');
    const dbA = new DispatchDb(dbPath);
    const dbB = new DispatchDb(dbPath);
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
    t.after(() => {
      dbA.close();
      dbB.close();
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const repo = `acme/rw-swap-${scenario.name}`;
    const scopeKey = `github.com|default|${repo}`;
    const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
    const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
    const h = makeHarness({ dir, secretsPath, repo });

    let ts = 1_798_500_000_000;
    let eventId = 1000;
    const issue = scenario.issue;

    upsertIssue(dbA, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
    await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxLeaseRetries: scenario.maxRetries, maxTotalWatchdogRetries: scenario.maxTotal, localConversations: [],
    });
    assert.equal(h.getConvSeq(), 1);

    // N1 expires, sends conv 2, and hits BEFORE INSERT trigger fault on lease_watchdog_log
    const acq1 = ts + 5_000;
    const exp1 = acq1 + 30_000;
    dbA.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'swap-n1', acquiredAtMs: acq1, expiresAtMs: exp1, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp1 + 60_000;

    dbA.conn.exec(`
      CREATE TRIGGER tmp_wd_swap_abort
      BEFORE INSERT ON lease_watchdog_log
      BEGIN
        SELECT RAISE(ABORT, 'swap log fault');
      END;
    `);
    await assert.rejects(
      () => evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
        maxLeaseRetries: scenario.maxRetries, maxTotalWatchdogRetries: scenario.maxTotal, localConversations: [],
      }),
      /swap log fault/
    );
    dbA.conn.exec('DROP TRIGGER tmp_wd_swap_abort;');
    assert.equal(h.getConvSeq(), 2);

    // Release N1 BEFORE replay so N1 is no longer in activeLeases, and let N2 expire on Connection B
    const acq2 = ts + 5_000;
    const exp2 = acq2 + 30_000;
    dbB.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'swap-n1', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
      makeLeaseEvent({ issue, nonce: 'swap-n2', acquiredAtMs: acq2, expiresAtMs: exp2, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp2 + 60_000;

    const resN2 = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxLeaseRetries: scenario.maxRetries, maxTotalWatchdogRetries: scenario.maxTotal, localConversations: [],
    });

    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch >= 2, true);
    if (scenario.maxTotal === 1) {
      assert.equal(resN2.dispatched.length, 0, 'cap-1 must settle N1 and block N2');
      assert.equal(resN2.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted').length, 1);
      assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 1);
      assert.equal(h.getConvSeq(), scenario.expectConvs);
    } else {
      assert.equal(resN2.dispatched.length, 1);
      assert.equal(resN2.dispatched[0].status, 'sent');
      assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 2);

      const acq3 = ts + 5_000;
      const exp3 = acq3 + 30_000;
      dbB.upsertRepoEvents(scopeKey, issue, [
        makeLeaseEvent({ issue, nonce: 'swap-n2', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
        makeLeaseEvent({ issue, nonce: 'swap-n3', acquiredAtMs: acq3, expiresAtMs: exp3, status: 'active', eventId: ++eventId }),
      ]);
      ts = exp3 + 60_000;
      const resN3 = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
        maxLeaseRetries: scenario.maxRetries, maxTotalWatchdogRetries: scenario.maxTotal, localConversations: [],
      });
      assert.equal(resN3.dispatched.length, 0, 'cap-2-6 must settle N1, allow N2, and escalate on N3');
      assert.equal(resN3.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted').length, 1);
      assert.equal(h.getConvSeq(), scenario.expectConvs);
    }
  }
});

test('budget lock protects live in-flight dispatch across 299999/300000/300001ms boundaries while reclaiming dead PIDs and protecting claimed recovery', async (t) => {
  const { acquireWatchdogBudgetLock, buildWatchdogBudgetLockKey } = await loadReworkWatchdog();

  // Part 1: Dual-connection boundary test at +299999, +300000, +300001 ms
  for (const scenario of [
    { name: 'ttl-cap-1', maxTotal: 1, maxRetries: 2, issue: 478, expectConvs: 2 },
    { name: 'ttl-cap-2-6', maxTotal: 6, maxRetries: 2, issue: 479, expectConvs: 3 },
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gtd-rw-ttl-${scenario.name}-`));
    const dbPath = path.join(dir, 'dispatch.db');
    const secretsPath = path.join(dir, 'channel-secrets.json');
    const dbA = new DispatchDb(dbPath);
    const dbB = new DispatchDb(dbPath);
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
    t.after(() => {
      dbA.close();
      dbB.close();
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const repo = `acme/rw-ttl-${scenario.name}`;
    const scopeKey = `github.com|default|${repo}`;
    const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
    const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
    const h = makeHarness({ dir, secretsPath, repo });

    let ts = 1_799_000_000_000;
    let eventId = 1100;
    const issue = scenario.issue;

    upsertIssue(dbA, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
    await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxLeaseRetries: scenario.maxRetries, maxTotalWatchdogRetries: scenario.maxTotal, localConversations: [],
    });
    assert.equal(h.getConvSeq(), 1);

    const acq1 = ts + 5_000;
    const exp1 = acq1 + 30_000;
    dbA.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'ttl-n1', acquiredAtMs: acq1, expiresAtMs: exp1, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp1 + 60_000;
    const tsA = ts;

    let enteredA;
    const enteredPromiseA = new Promise((r) => { enteredA = r; });
    let releaseA;
    const holdA = new Promise((r) => { releaseA = r; });
    let gateArmed = true;
    const pausedExecA = async (bin, args) => {
      const binName = path.basename(String(bin || ''));
      if (gateArmed && binName !== 'gh' && !String(bin).endsWith('/gh') && (args.includes('new-conversation') || args[0] === 'new-conversation')) {
        gateArmed = false;
        enteredA();
        await holdA;
      }
      return h.execFn(bin, args);
    };

    const promiseA = evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: tsA, execFn: pausedExecA, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxLeaseRetries: scenario.maxRetries, maxTotalWatchdogRetries: scenario.maxTotal, localConversations: [],
    });
    await enteredPromiseA;

    const acq2 = tsA + 5_000;
    const exp2 = acq2 + 30_000;
    dbB.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'ttl-n1', status: 'released', expiresAtMs: tsA + 2_000, eventId: ++eventId }),
      makeLeaseEvent({ issue, nonce: 'ttl-n2', acquiredAtMs: acq2, expiresAtMs: exp2, status: 'active', eventId: ++eventId }),
    ]);

    for (const deltaMs of [299_999, 300_000, 300_001]) {
      const resB = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
        nowMs: tsA + deltaMs, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
        maxLeaseRetries: scenario.maxRetries, maxTotalWatchdogRetries: scenario.maxTotal, localConversations: [],
      });
      assert.equal(resB.dispatched.length, 0, `${scenario.name}: live holder must block N2 at +${deltaMs}ms`);
      assert.equal(resB.watchdog.length, 0);
    }

    releaseA();
    const resA = await promiseA;
    assert.equal(resA.dispatched.length, 1);
    assert.equal(resA.dispatched[0].status, 'sent');
    assert.equal(resA.dispatched[0].watchdogAction, 'retry');
    const logsAfterA = dbA.listLeaseWatchdogLogs({ scopeKey, number: issue, subscriptionId: workerSubId });
    assert.equal(logsAfterA.length, 1);
    assert.equal(Number(logsAfterA[0].superseded), 0);

    // Next tick evaluates N2 after A released the lock
    const resN2 = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: tsA + 305_000, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxLeaseRetries: scenario.maxRetries, maxTotalWatchdogRetries: scenario.maxTotal, localConversations: [],
    });
    if (scenario.maxTotal === 1) {
      assert.equal(resN2.dispatched.length, 0);
      assert.equal(resN2.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted').length, 1);
      assert.equal(h.getConvSeq(), scenario.expectConvs);
    } else {
      assert.equal(resN2.dispatched.length, 1);
      assert.equal(resN2.dispatched[0].status, 'sent');
      const acq3 = tsA + 310_000;
      const exp3 = acq3 + 30_000;
      dbB.upsertRepoEvents(scopeKey, issue, [
        makeLeaseEvent({ issue, nonce: 'ttl-n2', status: 'released', expiresAtMs: tsA + 306_000, eventId: ++eventId }),
        makeLeaseEvent({ issue, nonce: 'ttl-n3', acquiredAtMs: acq3, expiresAtMs: exp3, status: 'active', eventId: ++eventId }),
      ]);
      const resN3 = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
        nowMs: exp3 + 60_000, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
        maxLeaseRetries: scenario.maxRetries, maxTotalWatchdogRetries: scenario.maxTotal, localConversations: [],
      });
      assert.equal(resN3.dispatched.length, 0);
      assert.equal(resN3.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted').length, 1);
      assert.equal(h.getConvSeq(), scenario.expectConvs);
    }
  }

  // Part 2: Dead PID lock reclamation & in-flight claimed budget protection after process crash
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rw-deadlock-'));
  const dbPath2 = path.join(dir2, 'dispatch.db');
  const secretsPath2 = path.join(dir2, 'channel-secrets.json');
  const dbCrash = new DispatchDb(dbPath2);
  const prevDataDir2 = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir2;
  t.after(() => {
    dbCrash.close();
    if (prevDataDir2 === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir2;
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  const repo2 = 'acme/rw-dead-crash';
  const scopeKey2 = `github.com|default|${repo2}`;
  const workerSubId2 = `sub:${repo2.replace('/', '__')}:worker`;
  const cfg2 = makeWorkerControlCfg(repo2, { localPath: dir2, maxRework: 3 });
  const h2 = makeHarness({ dir: dir2, secretsPath: secretsPath2, repo: repo2 });
  let ts2 = 1_799_500_000_000;

  upsertIssue(dbCrash, { scopeKey: scopeKey2, repo: repo2, number: 480, labels: ['stage:work', 'P2'], ts: ts2 });
  await evaluateAndDispatchRepo(dbCrash, cfg2, cfg2.repos[0], {
    nowMs: ts2, execFn: h2.execFn, fetchFn: h2.fetchFn, notifyFn: h2.notifyFn, secretsPath: secretsPath2,
    maxTotalWatchdogRetries: 1, localConversations: [],
  });
  assert.equal(h2.getConvSeq(), 1);

  // Dead PID lock is reclaimed before TTL; live PID lock is protected even after TTL
  const lockKey = buildWatchdogBudgetLockKey({ scopeKey: scopeKey2, repo: repo2, number: 480, subscriptionId: workerSubId2 });
  dbCrash.conn.prepare(
    'INSERT INTO distributed_locks (lock_key, owner_id, expires_at, updated_at) VALUES (?, ?, ?, ?)'
  ).run(lockKey, '999999:crash-n1:dead1234', ts2 + 250_000, ts2);
  const reclaimed = acquireWatchdogBudgetLock(
    dbCrash,
    { scopeKey: scopeKey2, repo: repo2, number: 480, subscriptionId: workerSubId2, nonce: 'crash-n2', isPidAliveFn: (pid) => pid === process.pid },
    ts2 + 1_000
  );
  assert.equal(reclaimed.acquired, true, 'dead PID lock must be reclaimed immediately');
  reclaimed.release();

  // Simulate crashed worker leaving a dead-PID lock + in-flight 'claimed' N1 dispatch_log + origin snapshot
  dbCrash.conn.prepare(
    'INSERT INTO distributed_locks (lock_key, owner_id, expires_at, updated_at) VALUES (?, ?, ?, ?)'
  ).run(lockKey, '999999:crash-n1:dead1234', ts2 + 250_000, ts2);
  dbCrash.setLabelEpoch(workerSubId2, scopeKey2, 480, 'stage_rule_watchdog_origin:default:crash-n1', { isActive: true, epoch: 1 }, 0);
  dbCrash.setLabelEpoch(workerSubId2, scopeKey2, 480, 'stage_rule_watchdog_origin:default:crash-n1:base', { isActive: true, epoch: 0 }, 0);
  dbCrash.claimDispatchEvent({
    eventKey: `watchdog:${workerSubId2}:${scopeKey2}#480:default:crash-n1:retry`,
    subscriptionId: workerSubId2,
    scopeKey: scopeKey2,
    gitHost: 'github.com',
    accountId: 'default',
    repo: repo2,
    number: 480,
    unit: 'Worker-A',
    slot: 'default',
    routeMode: 'ephemeral',
    ruleReason: 'lease_expired_retry',
    modelRequested: 'inherit',
    nowMs: ts2 + 1_000,
  });

  const acqCrash2 = ts2 + 5_000;
  const expCrash2 = acqCrash2 + 30_000;
  dbCrash.upsertRepoEvents(scopeKey2, 480, [
    makeLeaseEvent({ issue: 480, nonce: 'crash-n1', status: 'released', expiresAtMs: ts2 + 2_000, eventId: 1201 }),
    makeLeaseEvent({ issue: 480, nonce: 'crash-n2', acquiredAtMs: acqCrash2, expiresAtMs: expCrash2, status: 'active', eventId: 1202 }),
  ]);
  const crashRes = await evaluateAndDispatchRepo(dbCrash, cfg2, cfg2.repos[0], {
    nowMs: expCrash2 + 60_000, execFn: h2.execFn, fetchFn: h2.fetchFn, notifyFn: h2.notifyFn, secretsPath: secretsPath2,
    maxLeaseRetries: 2, maxTotalWatchdogRetries: 1, localConversations: [],
  });
  assert.equal(crashRes.dispatched.length, 0, 'in-flight claimed N1 from crashed process must protect maxTotalWatchdogRetries=1');
  assert.equal(crashRes.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted').length, 1);
  assert.equal(h2.getConvSeq(), 1);
});

test('same-stage in-flight claimed N1 and late sent receipt keep budget after N2 advances epoch without epoch regression or rework squeeze', async (t) => {
  for (const mode of ['claimed-cap2', 'claimed-cap6', 'late-sent-cap2', 'late-sent-cap6']) {
    const maxTotal = mode.endsWith('cap2') ? 2 : 6;
    const isLateSent = mode.startsWith('late-sent');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gtd-rw-same-${mode}-`));
    const dbPath = path.join(dir, 'dispatch.db');
    const secretsPath = path.join(dir, 'channel-secrets.json');
    const dbA = new DispatchDb(dbPath);
    const dbB = new DispatchDb(dbPath);
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
    t.after(() => {
      dbA.close();
      dbB.close();
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const repo = `acme/rw-same-${mode}`;
    const scopeKey = `github.com|default|${repo}`;
    const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
    const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
    const h = makeHarness({ dir, secretsPath, repo });

    let ts = 1_799_600_000_000;
    let eventId = 1300;
    const issue = 481;

    upsertIssue(dbA, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
    await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxLeaseRetries: 2, maxTotalWatchdogRetries: maxTotal, localConversations: [],
    });
    assert.equal(h.getConvSeq(), 1);

    // N1 expires; TEMP TRIGGER fail_status keeps dispatch_log at 'claimed' after host succeeds
    const acq1 = ts + 5_000;
    const exp1 = acq1 + 30_000;
    dbA.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'same-n1', acquiredAtMs: acq1, expiresAtMs: exp1, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp1 + 60_000;

    dbA.conn.exec(`
      CREATE TEMP TRIGGER fail_status BEFORE UPDATE OF status ON dispatch_log
      WHEN OLD.event_key LIKE 'watchdog:%' AND OLD.status='claimed'
      BEGIN SELECT RAISE(ABORT, 'judge dispatch fault'); END;
    `);
    await assert.rejects(
      () => evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
        maxLeaseRetries: 2, maxTotalWatchdogRetries: maxTotal, localConversations: [],
      }),
      /judge dispatch fault/
    );
    dbA.conn.exec('DROP TRIGGER fail_status;');
    assert.equal(h.getConvSeq(), 2);

    // Release N1, expire N2 on Connection B -> N2 succeeds and advances stage_rule 1 -> 2, watchdog = 1
    const acq2 = ts + 5_000;
    const exp2 = acq2 + 30_000;
    dbB.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'same-n1', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
      makeLeaseEvent({ issue, nonce: 'same-n2', acquiredAtMs: acq2, expiresAtMs: exp2, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp2 + 60_000;
    const resN2 = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxLeaseRetries: 2, maxTotalWatchdogRetries: maxTotal, localConversations: [],
    });
    assert.equal(resN2.dispatched.length, 1);
    assert.equal(resN2.dispatched[0].status, 'sent');
    assert.equal(h.getConvSeq(), 3);
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, 2);
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 1);

    if (isLateSent) {
      dbB.updateDispatchStatus(
        `watchdog:${workerSubId}:${scopeKey}#${issue}:default:same-n1:retry`,
        'sent',
        { detail: 'late host confirmation', nextRetryAt: 0 },
        ts + 1_000
      );
    }

    // Release N2, expire N3 in same stage:work -> MUST block N3 and trigger lease_watchdog_exhausted
    const acq3 = ts + 5_000;
    const exp3 = acq3 + 30_000;
    dbB.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'same-n2', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
      makeLeaseEvent({ issue, nonce: 'same-n3', acquiredAtMs: acq3, expiresAtMs: exp3, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp3 + 60_000;
    const resN3 = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxLeaseRetries: 2, maxTotalWatchdogRetries: maxTotal, localConversations: [],
    });
    assert.equal(resN3.dispatched.length, 0, `${mode}: N3 must NOT dispatch`);
    assert.equal(h.getConvSeq(), 3, `${mode}: host must only receive initial + N1 + N2`);
    const esc = resN3.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted');
    assert.equal(esc.length, 1, `${mode}: must emit lease_watchdog_exhausted`);
    assert.equal(esc[0].retries, 2);
    assert.equal(esc[0].totalWatchdogRetries, 2);
    assert.equal(dbB.listActiveOccupancy({ subscriptionId: workerSubId, scopeKey, number: issue }).length, 0);

    if (isLateSent) {
      const wdLogs = dbB.listLeaseWatchdogLogs({ scopeKey, number: issue, subscriptionId: workerSubId });
      const n1Log = wdLogs.find((r) => r.nonce === 'same-n1');
      assert.ok(n1Log && n1Log.action === 'retry' && Number(n1Log.superseded) === 0, `${mode}: late N1 must settle with superseded=0`);
      assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, 3, `${mode}: epoch must advance monotonically without regression`);
      assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 2);

      // Verify real rework count is NOT squeezed when transitioning to judge -> work
      dbB.upsertRepoEvents(scopeKey, issue, [
        makeLeaseEvent({ issue, nonce: 'same-n3', status: 'released', expiresAtMs: ts + 1_000, eventId: ++eventId }),
      ]);
      ts += 5_000;
      upsertIssue(dbB, { scopeKey, repo, number: issue, labels: ['stage:judge', 'P2'], ts });
      await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
        maxLeaseRetries: 2, maxTotalWatchdogRetries: maxTotal, localConversations: [],
      });
      ts += 5_000;
      upsertIssue(dbB, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
      const reentry = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
        maxLeaseRetries: 2, maxTotalWatchdogRetries: maxTotal, localConversations: [],
      });
      assert.equal(reentry.dispatched.filter((d) => d.subscriptionId === workerSubId).length, 1);
      assert.equal(reentry.escalations.filter((e) => e.kind === 'rework_limit_exceeded').length, 0);
      assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, 4);
    }
  }
});

test('cross-round default 2/6 cap preserves in-flight N1 cumulative budget across judge rounds ([1,1,1,1,1,1,0]) and resets per-visit cap', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rw-xround-2-6-'));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const dbA = new DispatchDb(dbPath);
  const dbB = new DispatchDb(dbPath);
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  t.after(() => {
    dbA.close();
    dbB.close();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const repo = 'acme/rw-xround-2-6';
  const scopeKey = `github.com|default|${repo}`;
  const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
  const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
  const h = makeHarness({ dir, secretsPath, repo });

  let ts = 1_799_800_000_000;
  let eventId = 1400;
  const issue = 482;
  const sessionDeltas = [];

  upsertIssue(dbA, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
  await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
    nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
  });
  assert.equal(h.getConvSeq(), 1);

  // Round 1: N1 hits TEMP TRIGGER fail_status -> stays claimed (session delta = 1)
  const acq1 = ts + 5_000;
  const exp1 = acq1 + 30_000;
  dbA.upsertRepoEvents(scopeKey, issue, [
    makeLeaseEvent({ issue, nonce: 'xr-n1', acquiredAtMs: acq1, expiresAtMs: exp1, status: 'active', eventId: ++eventId }),
  ]);
  ts = exp1 + 60_000;
  dbA.conn.exec(`
    CREATE TEMP TRIGGER fail_status BEFORE UPDATE OF status ON dispatch_log
    WHEN OLD.event_key LIKE 'watchdog:%' AND OLD.status='claimed'
    BEGIN SELECT RAISE(ABORT, 'judge dispatch fault'); END;
  `);
  const beforeN1 = h.getConvSeq();
  await assert.rejects(
    () => evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
    }),
    /judge dispatch fault/
  );
  dbA.conn.exec('DROP TRIGGER fail_status;');
  sessionDeltas.push(h.getConvSeq() - beforeN1);

  const runRetry = async (prevNonce, nextNonce) => {
    const acq = ts + 5_000;
    const exp = acq + 30_000;
    dbB.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: prevNonce, status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
      makeLeaseEvent({ issue, nonce: nextNonce, acquiredAtMs: acq, expiresAtMs: exp, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp + 60_000;
    const before = h.getConvSeq();
    const res = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
    });
    sessionDeltas.push(h.getConvSeq() - before);
    return res;
  };
  const cycleJudgeToWork = async (releaseNonce) => {
    dbB.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: releaseNonce, status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
    ]);
    ts += 5_000;
    upsertIssue(dbB, { scopeKey, repo, number: issue, labels: ['stage:judge', 'P2'], ts });
    await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
    });
    ts += 5_000;
    upsertIssue(dbB, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
    await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
    });
  };

  // Round 1 N2 -> judge -> Round 2 (N3, N4) -> judge -> Round 3 (N5, N6) -> judge -> Round 4 (N7)
  await runRetry('xr-n1', 'xr-n2');
  await cycleJudgeToWork('xr-n2');
  await runRetry('xr-n2', 'xr-n3');
  await runRetry('xr-n3', 'xr-n4');
  await cycleJudgeToWork('xr-n4');
  await runRetry('xr-n4', 'xr-n5');
  await runRetry('xr-n5', 'xr-n6');
  await cycleJudgeToWork('xr-n6');
  const resN7 = await runRetry('xr-n6', 'xr-n7');

  assert.deepEqual(sessionDeltas, [1, 1, 1, 1, 1, 1, 0]);
  assert.equal(resN7.dispatched.length, 0);
  const esc7 = resN7.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted');
  assert.equal(esc7.length, 1);
  assert.equal(esc7[0].retries, 0);
  assert.equal(esc7[0].totalWatchdogRetries, 6);
  assert.equal(dbB.listActiveOccupancy({ subscriptionId: workerSubId, scopeKey, number: issue }).length, 0);
  assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 5);

  // Explicit resetReworkCounter clears stale claimed N1 + cumulative count, allowing fresh round
  dbB.upsertRepoEvents(scopeKey, issue, [
    makeLeaseEvent({ issue, nonce: 'xr-n7', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
  ]);
  ts += 5_000;
  resetReworkCounter(dbB, { subscriptionId: workerSubId, scopeKey, repo, number: issue, nowMs: ts });
  assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 0);
  ts += 5_000;
  await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
    nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
  });
  const afterReset = await runRetry('xr-n7', 'xr-n8');
  assert.equal(afterReset.dispatched.length, 1);
  assert.equal(afterReset.dispatched[0].status, 'sent');
  assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 1);
});

test('cross-round late sent receipt of N1 across all stage timings preserves cumulative 6/6 cap without epoch advance, double count, or rework squeeze', async (t) => {
  const { WATCHDOG_STALE_RETRY_EPOCH_KEY, getTotalWatchdogRetryCount } = await loadReworkWatchdog();
  const timings = ['after-n2-before-exit', 'after-exit-in-judge', 'after-reentry-before-n3', 'after-n6-before-n7'];

  for (let idx = 0; idx < timings.length; idx += 1) {
    const timing = timings[idx];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gtd-rw-late-${timing}-`));
    const dbPath = path.join(dir, 'dispatch.db');
    const secretsPath = path.join(dir, 'channel-secrets.json');
    const dbA = new DispatchDb(dbPath);
    const dbB = new DispatchDb(dbPath);
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
    t.after(() => {
      dbA.close();
      dbB.close();
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const repo = `acme/rw-late-${timing}`;
    const scopeKey = `github.com|default|${repo}`;
    const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
    const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
    const h = makeHarness({ dir, secretsPath, repo });

    let ts = 1_800_000_000_000 + idx * 10_000_000;
    let eventId = 2000 + idx * 100;
    const issue = 490 + idx;
    const sessionDeltas = [];

    upsertIssue(dbA, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
    await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
    });
    assert.equal(h.getConvSeq(), 1);

    const acq1 = ts + 5_000;
    const exp1 = acq1 + 30_000;
    dbA.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'xr-n1', acquiredAtMs: acq1, expiresAtMs: exp1, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp1 + 60_000;
    dbA.conn.exec(`
      CREATE TEMP TRIGGER fail_status BEFORE UPDATE OF status ON dispatch_log
      WHEN OLD.event_key LIKE 'watchdog:%' AND OLD.status='claimed'
      BEGIN SELECT RAISE(ABORT, 'judge dispatch fault'); END;
    `);
    const beforeN1 = h.getConvSeq();
    await assert.rejects(
      () => evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
      }),
      /judge dispatch fault/
    );
    dbA.conn.exec('DROP TRIGGER fail_status;');
    sessionDeltas.push(h.getConvSeq() - beforeN1);

    const markN1Sent = () => {
      dbB.updateDispatchStatus(
        `watchdog:${workerSubId}:${scopeKey}#${issue}:default:xr-n1:retry`,
        'sent',
        { detail: 'late host confirmation', nextRetryAt: 0 },
        ts + 500
      );
    };

    const runRetry = async (prevNonce, nextNonce) => {
      const acq = ts + 5_000;
      const exp = acq + 30_000;
      dbB.upsertRepoEvents(scopeKey, issue, [
        makeLeaseEvent({ issue, nonce: prevNonce, status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
        makeLeaseEvent({ issue, nonce: nextNonce, acquiredAtMs: acq, expiresAtMs: exp, status: 'active', eventId: ++eventId }),
      ]);
      ts = exp + 60_000;
      const before = h.getConvSeq();
      const res = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
      });
      sessionDeltas.push(h.getConvSeq() - before);
      return res;
    };

    const enterJudge = async (releaseNonce) => {
      dbB.upsertRepoEvents(scopeKey, issue, [
        makeLeaseEvent({ issue, nonce: releaseNonce, status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
      ]);
      ts += 5_000;
      upsertIssue(dbB, { scopeKey, repo, number: issue, labels: ['stage:judge', 'P2'], ts });
      await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
      });
    };

    const reenterWork = async () => {
      ts += 5_000;
      upsertIssue(dbB, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
      await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
      });
    };

    await runRetry('xr-n1', 'xr-n2');
    if (timing === 'after-n2-before-exit') markN1Sent();
    await enterJudge('xr-n2');
    if (timing === 'after-exit-in-judge') markN1Sent();
    await reenterWork();
    if (timing === 'after-reentry-before-n3') markN1Sent();

    await runRetry('xr-n2', 'xr-n3');
    await runRetry('xr-n3', 'xr-n4');
    await enterJudge('xr-n4');
    await reenterWork();
    await runRetry('xr-n4', 'xr-n5');
    await runRetry('xr-n5', 'xr-n6');
    await enterJudge('xr-n6');
    await reenterWork();
    if (timing === 'after-n6-before-n7') markN1Sent();

    const epochBeforeN7 = dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch;
    const convBeforeN7 = h.getConvSeq();
    const resN7 = await runRetry('xr-n6', 'xr-n7');

    assert.deepEqual(sessionDeltas, [1, 1, 1, 1, 1, 1, 0], `${timing}: N7 session delta must be 0`);
    assert.equal(h.getConvSeq(), convBeforeN7, `${timing}: N7 must not spawn host session`);
    assert.equal(resN7.dispatched.length, 0, `${timing}: N7 must not dispatch`);
    const esc7 = resN7.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted');
    assert.equal(esc7.length, 1, `${timing}: N7 must emit lease_watchdog_exhausted`);
    assert.equal(esc7[0].retries, 0);
    assert.equal(esc7[0].maxRetries, 2);
    assert.equal(esc7[0].totalWatchdogRetries, 6);
    assert.equal(esc7[0].maxTotalWatchdogRetries, 6);
    assert.equal(dbB.listActiveOccupancy({ subscriptionId: workerSubId, scopeKey, number: issue }).length, 0, `${timing}: occupancy must be released`);

    // Alert text & dispatch_log detail accurately report visit=0/2 and total=6/6 without false visit exhaustion wording
    assert.ok(
      h.slackPosts.some((p) => String(p.text || '').includes('visit=0/2, total=6/6') && String(p.text || '').includes('跨轮累计重派上限')),
      `${timing}: Slack alert must report visit=0/2, total=6/6 and cumulative cap`
    );
    const exhaustedLog = dbB.getDispatchByEventKey(`watchdog:${workerSubId}:${scopeKey}#${issue}:default:xr-n7:exhausted`);
    assert.ok(exhaustedLog && String(exhaustedLog.detail || '').includes('visit=0/2, total=6/6'));

    // Old N1 log is superseded=1; current stage_rule.epoch is preserved; stale retry counted once in separate key
    const wdLogs = dbB.listLeaseWatchdogLogs({ scopeKey, number: issue, subscriptionId: workerSubId });
    const n1Log = wdLogs.find((r) => r.nonce === 'xr-n1');
    assert.ok(n1Log && Number(n1Log.superseded) === 1, `${timing}: late N1 log must stay superseded=1`);
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule').epoch, epochBeforeN7);
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 5);
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, WATCHDOG_STALE_RETRY_EPOCH_KEY).epoch, 1);
    assert.equal(getTotalWatchdogRetryCount(dbB, workerSubId, { scopeKey, repo }, issue), 6);

    // Subsequent repeat evaluation (same xr-n7, and another expired xr-n8 without reset) stays capped at 6 with 0 sessions & 0 duplicate alerts
    const slackCountBeforeRepeat = h.slackPosts.length;
    ts += 10_000;
    const repeatSameTick = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
    });
    assert.equal(repeatSameTick.dispatched.length, 0);
    assert.equal(repeatSameTick.escalations.length, 0);
    assert.equal(h.getConvSeq(), convBeforeN7);

    const repeatN8 = await runRetry('xr-n7', 'xr-n8');
    assert.equal(repeatN8.dispatched.length, 0);
    assert.equal(repeatN8.escalations.length, 0);
    assert.equal(h.getConvSeq(), convBeforeN7);
    assert.equal(h.slackPosts.length, slackCountBeforeRepeat);
    assert.equal(getTotalWatchdogRetryCount(dbB, workerSubId, { scopeKey, repo }, issue), 6);

    // Explicit resetReworkCounter clears both epoch-coupled and stale cumulative counters
    dbB.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'xr-n8', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
    ]);
    ts += 5_000;
    resetReworkCounter(dbB, { subscriptionId: workerSubId, scopeKey, repo, number: issue, nowMs: ts });
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 0);
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, WATCHDOG_STALE_RETRY_EPOCH_KEY).epoch, 0);
    assert.equal(getTotalWatchdogRetryCount(dbB, workerSubId, { scopeKey, repo }, issue), 0);

    ts += 5_000;
    await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath, localConversations: [],
    });
    const afterReset = await runRetry('xr-n8', 'xr-n9');
    assert.equal(afterReset.dispatched.length, 1);
    assert.equal(afterReset.dispatched[0].status, 'sent');
    assert.equal(getTotalWatchdogRetryCount(dbB, workerSubId, { scopeKey, repo }, issue), 1);
  }
});

test('cross-round late sent stale count does not squeeze maxRework, rolls back atomically on log fault, and respects pre/post reset', async (t) => {
  const { WATCHDOG_STALE_RETRY_EPOCH_KEY, getTotalWatchdogRetryCount } = await loadReworkWatchdog();

  // Part 1: Real rework budget (maxRework=3) is not squeezed by settled cross-round stale retry
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rw-late-rework-'));
    const dbPath = path.join(dir, 'dispatch.db');
    const secretsPath = path.join(dir, 'channel-secrets.json');
    const dbA = new DispatchDb(dbPath);
    const dbB = new DispatchDb(dbPath);
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
    t.after(() => {
      dbA.close();
      dbB.close();
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const repo = 'acme/rw-late-rework';
    const scopeKey = `github.com|default|${repo}`;
    const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
    const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
    const h = makeHarness({ dir, secretsPath, repo });
    let ts = 1_801_000_000_000;
    let eventId = 3000;
    const issue = 495;

    upsertIssue(dbA, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
    await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxTotalWatchdogRetries: 10, localConversations: [],
    });

    const acq1 = ts + 5_000;
    const exp1 = acq1 + 30_000;
    dbA.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'rk-n1', acquiredAtMs: acq1, expiresAtMs: exp1, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp1 + 60_000;
    dbA.conn.exec(`
      CREATE TEMP TRIGGER fail_status BEFORE UPDATE OF status ON dispatch_log
      WHEN OLD.event_key LIKE 'watchdog:%' AND OLD.status='claimed'
      BEGIN SELECT RAISE(ABORT, 'judge dispatch fault'); END;
    `);
    await assert.rejects(
      () => evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
        maxTotalWatchdogRetries: 10, localConversations: [],
      }),
      /judge dispatch fault/
    );
    dbA.conn.exec('DROP TRIGGER fail_status;');

    // Transition to judge -> work (rework #1), mark rk-n1 sent, trigger rk-n2 (reconciles rk-n1 as stale +1)
    dbB.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'rk-n1', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
    ]);
    ts += 5_000;
    upsertIssue(dbB, { scopeKey, repo, number: issue, labels: ['stage:judge', 'P2'], ts });
    await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxTotalWatchdogRetries: 10, localConversations: [],
    });
    ts += 5_000;
    upsertIssue(dbB, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
    await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxTotalWatchdogRetries: 10, localConversations: [],
    });
    dbB.updateDispatchStatus(
      `watchdog:${workerSubId}:${scopeKey}#${issue}:default:rk-n1:retry`,
      'sent',
      { detail: 'late host confirmation', nextRetryAt: 0 },
      ts + 500
    );

    // Fault on lease_watchdog_log insert during rk-n2 reconciliation must roll back WATCHDOG_STALE_RETRY_EPOCH_KEY too
    const acq2 = ts + 5_000;
    const exp2 = acq2 + 30_000;
    dbB.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'rk-n2', acquiredAtMs: acq2, expiresAtMs: exp2, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp2 + 60_000;
    dbB.conn.exec(`
      CREATE TEMP TRIGGER fail_wd_log BEFORE INSERT ON lease_watchdog_log
      BEGIN SELECT RAISE(ABORT, 'wd log fault'); END;
    `);
    await assert.rejects(
      () => evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
        maxTotalWatchdogRetries: 10, localConversations: [],
      }),
      /wd log fault/
    );
    dbB.conn.exec('DROP TRIGGER fail_wd_log;');
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, WATCHDOG_STALE_RETRY_EPOCH_KEY).epoch, 0);

    // Next tick reconciles rk-n1 once (+1 stale) and dispatches rk-n2 (+1 epoch-coupled) -> total=2
    ts += 5_000;
    const resN2 = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxTotalWatchdogRetries: 10, localConversations: [],
    });
    assert.equal(resN2.dispatched.length, 1);
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, WATCHDOG_STALE_RETRY_EPOCH_KEY).epoch, 1);
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, 'stage_rule_watchdog_retries').epoch, 1);
    assert.equal(getTotalWatchdogRetryCount(dbB, workerSubId, { scopeKey, repo }, issue), 2);

    // Reworks #2 and #3 succeed; rework #4 triggers rework_limit_exceeded
    dbB.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'rk-n2', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
    ]);
    for (let rw = 2; rw <= 4; rw += 1) {
      ts += 5_000;
      upsertIssue(dbB, { scopeKey, repo, number: issue, labels: ['stage:judge', 'P2'], ts });
      await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
        maxTotalWatchdogRetries: 10, localConversations: [],
      });
      ts += 5_000;
      upsertIssue(dbB, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
      const rwRes = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
        maxTotalWatchdogRetries: 10, localConversations: [],
      });
      if (rw <= 3) {
        assert.equal(rwRes.dispatched.filter((d) => d.subscriptionId === workerSubId).length, 1, `rework #${rw} must dispatch`);
        assert.equal(rwRes.escalations.filter((e) => e.kind === 'rework_limit_exceeded').length, 0);
      } else {
        assert.equal(rwRes.dispatched.filter((d) => d.subscriptionId === workerSubId).length, 0);
        assert.equal(rwRes.escalations.filter((e) => e.kind === 'rework_limit_exceeded').length, 1, '4th real rework must trip maxRework');
      }
    }
  }

  // Part 2: Explicit resetReworkCounter before late sent settles prevents pre-reset dispatch from taking post-reset quota
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rw-late-reset-'));
    const dbPath = path.join(dir, 'dispatch.db');
    const secretsPath = path.join(dir, 'channel-secrets.json');
    const dbA = new DispatchDb(dbPath);
    const dbB = new DispatchDb(dbPath);
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
    t.after(() => {
      dbA.close();
      dbB.close();
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const repo = 'acme/rw-late-reset';
    const scopeKey = `github.com|default|${repo}`;
    const workerSubId = `sub:${repo.replace('/', '__')}:worker`;
    const cfg = makeWorkerControlCfg(repo, { localPath: dir, maxRework: 3 });
    const h = makeHarness({ dir, secretsPath, repo });
    let ts = 1_802_000_000_000;
    let eventId = 4000;
    const issue = 496;

    upsertIssue(dbA, { scopeKey, repo, number: issue, labels: ['stage:work', 'P2'], ts });
    await evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxTotalWatchdogRetries: 1, localConversations: [],
    });

    const acq1 = ts + 5_000;
    const exp1 = acq1 + 30_000;
    dbA.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'rs-n1', acquiredAtMs: acq1, expiresAtMs: exp1, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp1 + 60_000;
    dbA.conn.exec(`
      CREATE TEMP TRIGGER fail_status BEFORE UPDATE OF status ON dispatch_log
      WHEN OLD.event_key LIKE 'watchdog:%' AND OLD.status='claimed'
      BEGIN SELECT RAISE(ABORT, 'judge dispatch fault'); END;
    `);
    await assert.rejects(
      () => evaluateAndDispatchRepo(dbA, cfg, cfg.repos[0], {
        nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
        maxTotalWatchdogRetries: 1, localConversations: [],
      }),
      /judge dispatch fault/
    );
    dbA.conn.exec('DROP TRIGGER fail_status;');

    // Explicit release-slot + reset while rs-n1 is still claimed, then rs-n1 confirms late 'sent', then rs-n2 expires
    dbB.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'rs-n1', status: 'released', expiresAtMs: ts + 2_000, eventId: ++eventId }),
    ]);
    ts += 5_000;
    dbB.releaseOccupancy({ subscriptionId: workerSubId, scopeKey, number: issue, slot: 'default' });
    resetReworkCounter(dbB, { subscriptionId: workerSubId, scopeKey, repo, number: issue, nowMs: ts });
    ts += 5_000;
    const afterRst = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxTotalWatchdogRetries: 1, localConversations: [],
    });
    assert.equal(afterRst.dispatched[0]?.status, 'sent');
    dbB.updateDispatchStatus(
      `watchdog:${workerSubId}:${scopeKey}#${issue}:default:rs-n1:retry`,
      'sent',
      { detail: 'late after reset', nextRetryAt: 0 },
      ts + 500
    );

    const acq2 = ts + 5_000;
    const exp2 = acq2 + 30_000;
    dbB.upsertRepoEvents(scopeKey, issue, [
      makeLeaseEvent({ issue, nonce: 'rs-n2', acquiredAtMs: acq2, expiresAtMs: exp2, status: 'active', eventId: ++eventId }),
    ]);
    ts = exp2 + 60_000;
    const resN2 = await evaluateAndDispatchRepo(dbB, cfg, cfg.repos[0], {
      nowMs: ts, execFn: h.execFn, fetchFn: h.fetchFn, notifyFn: h.notifyFn, secretsPath,
      maxTotalWatchdogRetries: 1, localConversations: [],
    });
    assert.equal(resN2.dispatched.length, 1, 'pre-reset rs-n1 must not consume post-reset maxTotal=1 quota');
    assert.equal(resN2.dispatched[0].status, 'sent');
    assert.equal(dbB.getLabelEpoch(workerSubId, scopeKey, issue, WATCHDOG_STALE_RETRY_EPOCH_KEY).epoch, 0);
    assert.equal(getTotalWatchdogRetryCount(dbB, workerSubId, { scopeKey, repo }, issue), 1);
    const rsLogs = dbB.listLeaseWatchdogLogs({ scopeKey, number: issue, subscriptionId: workerSubId });
    const rsN1Log = rsLogs.find((r) => r.nonce === 'rs-n1');
    assert.ok(rsN1Log && Number(rsN1Log.superseded) === 1);
  }
});
