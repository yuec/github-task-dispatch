import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  isConversationRunStateBusy,
  isConversationRunStateInactive,
} from '../src/shared/agent-state.mjs';
import { setChannelSecret } from '../src/shared/channels/index.mjs';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { extractItemSignals, getExpiredLeases } from '../src/shared/factory-protocol.mjs';
import { evaluateAndDispatchRepo, runTickOnce } from '../src/shared/orchestrator.mjs';
import { createSidecarRunner } from '../src/sidecar/daemon.mjs';
import {
  createTrackedTimers,
  createUiTestHarness,
  installUiGlobals,
} from './helpers/ui-harness.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function createIsolatedEnv(prefix = 'gtd-watchdog-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  const secretsPath = path.join(dir, 'channel-secrets.json');
  return {
    dir,
    db,
    secretsPath,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeLeaseComment(payload, id = 1, createdAtIso = '') {
  return {
    event_uid: `comment:${id}`,
    event_type: 'comment',
    author_login: 'octocat',
    body: `<!-- factory:lease ${JSON.stringify(payload)} -->\n【${payload.unit}】租约记录`,
    created_at_iso: createdAtIso || payload.acquiredAt || '',
    created_at_ms: Date.parse(createdAtIso || payload.acquiredAt || '') || 0,
  };
}

function makeSensorAndControlCfg({ dir, accountId = 'chacct:slack:test1' } = {}) {
  return normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    defaultOccupancyTtlMin: 45,
    repos: [
      {
        repo: 'acme/watchdog-repo',
        localPath: dir,
        enabled: true,
      },
    ],
    channelAccounts: [
      {
        id: accountId,
        provider: 'slack',
        label: 'Test Slack',
        workspaceId: 'T123',
        accountId: 'U_BOT',
        botId: 'B_BOT',
      },
    ],
    subscriptions: [
      {
        id: 'sub:acme__watchdog-repo:sensor',
        repo: 'acme/watchdog-repo',
        name: 'Sensor',
        unit: 'Sensor',
        role: 'sensor',
        enabled: true,
        routeMode: 'ephemeral',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue'],
          allLabels: ['stage:sensor'],
          excludeLabels: ['stage:blocked'],
          respectLeases: true,
        },
      },
      {
        id: 'sub:acme__watchdog-repo:control',
        repo: 'acme/watchdog-repo',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-control-1',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue', 'pr'],
          anyLabels: ['stage:blocked', 'stage:human-gate'],
          excludeLabels: ['叫停'],
          respectLeases: false,
        },
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId,
          channelId: 'C_CTRL',
          channelName: 'ctrl-test',
          triggerMode: 'all',
          notifyOnEscalation: true,
        },
      },
    ],
  });
}

test('expiredLeases triggers idempotent retry #1/#2 with worktree recovery hint and trips circuit breaker after maxRetries', async () => {
  const env = createIsolatedEnv('gtd-wd-exp-');
  try {
    const { db, dir, secretsPath } = env;
    // Align maxRetries from factory/config.json (2)
    fs.mkdirSync(path.join(dir, 'factory'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'factory', 'config.json'),
      JSON.stringify({ leases: { ttlMinutes: 45, maxRetries: 2 } }),
      'utf8'
    );

    setChannelSecret('chacct:slack:test1', { botToken: 'xoxb-fake-unit-test' }, secretsPath);

    const cfg = makeSensorAndControlCfg({ dir });
    const repoCfg = cfg.repos[0];
    const t0 = Date.parse('2026-12-19T00:00:00.000Z');

    db.upsertRepoItem(
      {
        scopeKey: 'github.com|default|acme/watchdog-repo',
        repo: 'acme/watchdog-repo',
        number: 19,
        kind: 'issue',
        title: 'Sensor silent stall test',
        state: 'open',
        html_url: 'https://github.com/acme/watchdog-repo/issues/19',
        labels: ['stage:sensor', 'P1'],
        stage: 'stage:sensor',
        priority: 'P1',
        priority_rank: 1,
        updated_at_ms: t0,
      },
      t0
    );

    // Anchor a task Slack thread so escalation goes into the anchored thread
    db.upsertTaskChannelThread(
      {
        scopeKey: 'github.com|default|acme/watchdog-repo',
        repo: 'acme/watchdog-repo',
        number: 19,
        subscriptionId: 'sub:acme__watchdog-repo:control',
        provider: 'slack',
        channelId: 'C_CTRL',
        threadId: '1700000000.000100',
      },
      t0
    );

    const execCalls = [];
    let convSeq = 0;
    const execFn = async (bin, args) => {
      execCalls.push({ bin, args });
      if (args[0] === 'new-conversation') {
        convSeq += 1;
        return {
          stdout: JSON.stringify({
            conversationId: `conv-sensor-${convSeq}`,
          }),
          stderr: '',
        };
      }
      return { stdout: 'ok', stderr: '' };
    };

    const slackPosts = [];
    const fetchFn = async (url, init = {}) => {
      if (String(url).includes('chat.postMessage')) {
        const body = JSON.parse(String(init.body || '{}'));
        slackPosts.push(body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            channel: body.channel,
            ts: `1700000001.000${slackPosts.length}`,
            message: { ts: `1700000001.000${slackPosts.length}`, thread_ts: body.thread_ts },
          }),
        };
      }
      throw new Error(`Unexpected fetch URL in unit test: ${url}`);
    };

    const notifyCalls = [];
    const notifyFn = async (title, body) => {
      notifyCalls.push({ title, body });
    };

    // Tick 1: initial stage_enter dispatch
    const r1 = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath,
    });
    assert.equal(r1.dispatched.length, 1);
    assert.equal(r1.dispatched[0].status, 'sent');
    assert.equal(r1.dispatched[0].conversationId, 'conv-sensor-1');

    // Lease #1 acquired and expires at t0 + 45m
    db.upsertRepoEvents('github.com|default|acme/watchdog-repo', 19, [
      makeLeaseComment({
        issue: 19,
        slot: 'default',
        unit: 'Sensor',
        nonce: 'nonce-1',
        acquiredAt: new Date(t0 + 60_000).toISOString(),
        expiresAt: new Date(t0 + 45 * 60_000).toISOString(),
        status: 'active',
      }, 101),
    ]);

    // Tick 2 at t0 + 46m: 1st expiry triggers retry #1
    const tExpire1 = t0 + 46 * 60_000;
    const r2 = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: tExpire1,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath,
    });
    assert.equal(r2.dispatched.length, 1);
    assert.equal(r2.dispatched[0].watchdogReason, 'lease_expired');
    assert.equal(r2.dispatched[0].watchdogAction, 'retry');
    assert.equal(r2.dispatched[0].retryAttempt, 1);
    assert.equal(r2.dispatched[0].conversationId, 'conv-sensor-2');
    const retryPrompt1 = execCalls[execCalls.length - 1].args.at(-1);
    assert.match(retryPrompt1, /上次租约超时\/中断，先检查遗留 worktree 与未提交改动/);

    // Tick 3 at t0 + 46m + 30s: SAME nonce-1 must NOT re-dispatch
    const r3 = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: tExpire1 + 30_000,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath,
    });
    assert.equal(r3.dispatched.length, 0);
    assert.equal(r3.watchdog.length, 0);
    assert.equal(slackPosts.filter((p) => /租约看门狗熔断/.test(p.text)).length, 0);

    // Lease #2 acquired and expires at t0 + 91m
    db.upsertRepoEvents('github.com|default|acme/watchdog-repo', 19, [
      makeLeaseComment({
        issue: 19,
        slot: 'default',
        unit: 'Sensor',
        nonce: 'nonce-2',
        acquiredAt: new Date(tExpire1 + 60_000).toISOString(),
        expiresAt: new Date(t0 + 91 * 60_000).toISOString(),
        status: 'active',
      }, 102),
    ]);

    // Tick 4 at t0 + 92m: 2nd expiry triggers retry #2
    const tExpire2 = t0 + 92 * 60_000;
    const r4 = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: tExpire2,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath,
    });
    assert.equal(r4.dispatched.length, 1);
    assert.equal(r4.dispatched[0].watchdogAction, 'retry');
    assert.equal(r4.dispatched[0].retryAttempt, 2);
    assert.equal(r4.dispatched[0].conversationId, 'conv-sensor-3');

    // Lease #3 acquired and expires at t0 + 137m -> exceeds maxRetries (2)
    db.upsertRepoEvents('github.com|default|acme/watchdog-repo', 19, [
      makeLeaseComment({
        issue: 19,
        slot: 'default',
        unit: 'Sensor',
        nonce: 'nonce-3',
        acquiredAt: new Date(tExpire2 + 60_000).toISOString(),
        expiresAt: new Date(t0 + 137 * 60_000).toISOString(),
        status: 'active',
      }, 103),
    ]);

    const tExpire3 = t0 + 138 * 60_000;
    const r5 = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: tExpire3,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath,
    });
    // Must NOT re-dispatch Sensor again
    assert.equal(r5.dispatched.length, 0);
    assert.equal(r5.watchdog.length, 1);
    assert.equal(r5.watchdog[0].watchdogAction, 'escalated');
    assert.equal(r5.escalations.length, 1);
    assert.equal(r5.escalations[0].kind, 'lease_watchdog_exhausted');

    // Terminal dispatch_log recorded
    const terminalLog = db.getDispatchByEventKey(r5.watchdog[0].terminalDispatchEventKey);
    assert.ok(terminalLog);
    assert.equal(terminalLog.status, 'failed');
    assert.equal(terminalLog.next_retry_at, 0);
    assert.equal(terminalLog.rule_reason, 'lease_expired_exhausted');

    // Exactly ONE Slack escalation alert sent to anchored thread + ONE notifyFn + ONE Control send-message
    const escPosts = slackPosts.filter((p) => /租约看门狗熔断/.test(p.text));
    assert.equal(escPosts.length, 1);
    assert.equal(escPosts[0].channel, 'C_CTRL');
    assert.equal(escPosts[0].thread_ts, '1700000000.000100');
    assert.equal(notifyCalls.length, 1);
    assert.equal(
      execCalls.filter((c) => c.args[0] === 'send-message' && c.args.includes('conv-control-1')).length,
      1
    );

    // Tick 6 at t0 + 138m + 30s: SAME nonce-3 must NOT emit duplicate alert or terminal log
    const r6 = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: tExpire3 + 30_000,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath,
    });
    assert.equal(r6.dispatched.length, 0);
    assert.equal(r6.escalations.length, 0);
    assert.equal(slackPosts.filter((p) => /租约看门狗熔断/.test(p.text)).length, 1);
    assert.equal(notifyCalls.length, 1);
  } finally {
    env.cleanup();
  }
});

test('getExpiredLeases preserves expired CAS winner when conflict loser backs off, and Best-of-2 only recovers expired slot', async () => {
  const t0 = Date.parse('2026-12-19T01:00:00.000Z');
  const events = [
    makeLeaseComment({
      issue: 5,
      slot: 'default',
      unit: 'Worker-A',
      nonce: 'win-1',
      acquiredAt: new Date(t0).toISOString(),
      expiresAt: new Date(t0 + 45 * 60_000).toISOString(),
      status: 'active',
    }, 1),
    makeLeaseComment({
      issue: 5,
      slot: 'default',
      unit: 'Worker-B',
      nonce: 'lose-2',
      acquiredAt: new Date(t0 + 1000).toISOString(),
      expiresAt: new Date(t0 + 46 * 60_000).toISOString(),
      status: 'active',
    }, 2),
    makeLeaseComment({
      issue: 5,
      slot: 'default',
      unit: 'Worker-B',
      nonce: 'lose-2',
      status: 'released',
    }, 3, new Date(t0 + 2000).toISOString()),
  ];

  // Before expiry -> none expired
  assert.equal(getExpiredLeases(events, t0 + 10 * 60_000).length, 0);
  // Right after winner expires (45.5m) while conflict loser TTL (46m) is still > nowMs -> win-1 must still be reported expired
  const expiredMid = getExpiredLeases(events, t0 + 45.5 * 60_000);
  assert.equal(expiredMid.length, 1);
  assert.equal(expiredMid[0].nonce, 'win-1');
  assert.equal(expiredMid[0].unit, 'Worker-A');
  // After winner expires (50m) -> win-1 is reported expired despite lose-2 release comment
  const expired = getExpiredLeases(events, t0 + 50 * 60_000);
  assert.equal(expired.length, 1);
  assert.equal(expired[0].nonce, 'win-1');
  assert.equal(expired[0].unit, 'Worker-A');

  // Best-of-2: candidate-a expired, candidate-b still active -> recover only candidate-a
  const env = createIsolatedEnv('gtd-wd-bo2-');
  try {
    const { db, dir } = env;
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo: 'acme/bo2-repo', localPath: dir, enabled: true }],
      subscriptions: [
        {
          id: 'sub:acme__bo2-repo:worker-pool',
          repo: 'acme/bo2-repo',
          name: 'Worker Pool',
          unit: 'Worker',
          role: 'worker',
          enabled: true,
          routeMode: 'pool',
          cooldownSec: 0,
          rules: {
            itemKinds: ['issue'],
            allLabels: ['stage:work'],
            excludeLabels: ['stage:blocked'],
            respectLeases: true,
            bestOf2Enabled: true,
            bestOf2Slots: ['candidate-a', 'candidate-b'],
          },
          poolMembers: [
            { memberId: 'worker-a', unit: 'Worker-A', windowMode: 'ephemeral', modelFamily: 'gemini' },
            { memberId: 'worker-b', unit: 'Worker-B', windowMode: 'ephemeral', modelFamily: 'claude' },
          ],
        },
      ],
    });
    db.upsertRepoItem(
      {
        scopeKey: 'github.com|default|acme/bo2-repo',
        repo: 'acme/bo2-repo',
        number: 7,
        kind: 'issue',
        title: 'Best-of-2 partial recovery',
        state: 'open',
        labels: ['stage:work', 'mode:best-of-2'],
        stage: 'stage:work',
        is_best_of_2: 1,
        updated_at_ms: t0,
      },
      t0
    );
    db.setLabelEpoch('sub:acme__bo2-repo:worker-pool', 'github.com|default|acme/bo2-repo', 7, 'stage_rule', { isActive: true, epoch: 1 }, t0);
    db.upsertRepoEvents('github.com|default|acme/bo2-repo', 7, [
      makeLeaseComment({
        issue: 7,
        slot: 'candidate-a',
        unit: 'Worker-A',
        nonce: 'ca-1',
        acquiredAt: new Date(t0).toISOString(),
        expiresAt: new Date(t0 + 45 * 60_000).toISOString(),
        status: 'active',
      }, 11),
      makeLeaseComment({
        issue: 7,
        slot: 'candidate-b',
        unit: 'Worker-B',
        nonce: 'cb-1',
        acquiredAt: new Date(t0).toISOString(),
        expiresAt: new Date(t0 + 90 * 60_000).toISOString(),
        status: 'active',
      }, 12),
    ]);

    const dispatchedUnits = [];
    const execFn = async (_bin, args) => {
      dispatchedUnits.push(args);
      return { stdout: JSON.stringify({ conversationId: `conv-bo2-${dispatchedUnits.length}` }), stderr: '' };
    };

    const res = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: t0 + 50 * 60_000,
      execFn,
    });
    assert.equal(res.dispatched.length, 1);
    assert.equal(res.dispatched[0].slot, 'candidate-a');
    assert.equal(res.dispatched[0].unit, 'Worker-A');
    assert.equal(res.dispatched[0].watchdogAction, 'retry');
  } finally {
    env.cleanup();
  }
});

test('localConversations runState triggers early dead-session recovery after grace period and never false-kills active/missing/grace/progressing sessions', async () => {
  const env = createIsolatedEnv('gtd-wd-live-');
  try {
    const { db, dir, secretsPath } = env;
    const cfg = makeSensorAndControlCfg({ dir });
    const repoCfg = cfg.repos[0];
    const t0 = Date.parse('2026-12-19T02:00:00.000Z');

    assert.equal(isConversationRunStateBusy('RUN_STATE_RUNNING'), true);
    assert.equal(isConversationRunStateInactive('idle'), true);
    assert.equal(isConversationRunStateInactive('RUN_STATE_STOPPED'), true);
    assert.equal(isConversationRunStateInactive('error'), true);
    assert.equal(isConversationRunStateInactive('RUN_STATE_RUNNING'), false);
    assert.equal(isConversationRunStateInactive(''), false);

    db.upsertRepoItem(
      {
        scopeKey: 'github.com|default|acme/watchdog-repo',
        repo: 'acme/watchdog-repo',
        number: 25,
        kind: 'issue',
        title: 'Early liveness detection',
        state: 'open',
        html_url: 'https://github.com/acme/watchdog-repo/issues/25',
        labels: ['stage:sensor', 'P0'],
        stage: 'stage:sensor',
        priority: 'P0',
        priority_rank: 0,
        updated_at_ms: t0,
      },
      t0
    );

    let convCounter = 0;
    const execCalls = [];
    const execFn = async (_bin, args) => {
      execCalls.push(args);
      convCounter += 1;
      return { stdout: JSON.stringify({ conversationId: `conv-live-${convCounter}` }), stderr: '' };
    };

    // Tick 1: initial dispatch -> conv-live-1
    await evaluateAndDispatchRepo(db, cfg, repoCfg, { nowMs: t0, execFn, secretsPath });
    assert.equal(convCounter, 1);

    // Active 45m lease acquired right after dispatch
    db.upsertRepoEvents('github.com|default|acme/watchdog-repo', 25, [
      makeLeaseComment({
        issue: 25,
        slot: 'default',
        unit: 'Sensor',
        nonce: 'live-n1',
        acquiredAt: new Date(t0 + 5_000).toISOString(),
        expiresAt: new Date(t0 + 45 * 60_000).toISOString(),
        status: 'active',
      }, 201),
    ]);

    // 1) Missing localConversations -> MUST NOT kill
    const missRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 180_000,
      execFn,
      secretsPath,
      localConversations: [],
    });
    assert.equal(missRes.dispatched.length, 0);

    // 2) Cross-machine / unreported session ID -> MUST NOT kill
    const otherRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 180_000,
      execFn,
      secretsPath,
      localConversations: [{ id: 'conv-unrelated', runState: 'idle' }],
    });
    assert.equal(otherRes.dispatched.length, 0);

    // 3) Busy state -> MUST NOT kill
    const busyRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 180_000,
      execFn,
      secretsPath,
      localConversations: [{ id: 'conv-live-1', runState: 'RUN_STATE_RUNNING' }],
    });
    assert.equal(busyRes.dispatched.length, 0);

    // 4) Just transitioned to idle within 120s grace period -> MUST NOT kill
    const graceRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 210_000,
      execFn,
      secretsPath,
      localConversations: [{ id: 'conv-live-1', runState: 'idle', updateTime: new Date(t0 + 190_000).toISOString() }],
    });
    assert.equal(graceRes.dispatched.length, 0);

    // 5) Under default 10m soft-idle grace, 160s idle (t0 + 350_000) MUST NOT trigger early recovery!
    const softIdleAliveRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 350_000,
      execFn,
      secretsPath,
      localConversations: [{ id: 'conv-live-1', runState: 'idle', updateTime: new Date(t0 + 190_000).toISOString() }],
    });
    assert.equal(softIdleAliveRes.dispatched.length, 0);

    // 5b) Reaching >= 600s soft-idle grace with NO progress -> SHOULD trigger recovery!
    const deadRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 790_000,
      execFn,
      secretsPath,
      localConversations: [{ id: 'conv-live-1', runState: 'idle', updateTime: new Date(t0 + 190_000).toISOString() }],
    });
    assert.equal(deadRes.dispatched.length, 1);
    assert.equal(deadRes.dispatched[0].watchdogReason, 'session_dead');
    assert.equal(deadRes.dispatched[0].watchdogAction, 'retry');
    assert.equal(deadRes.dispatched[0].conversationId, 'conv-live-2');
    assert.match(execCalls.at(-1).at(-1), /上次租约超时\/中断，先检查遗留 worktree 与未提交改动/);
    assert.match(execCalls.at(-1).at(-1), /软空闲超时/);

    // 6) For conv-live-2 with active lease live-n2: if a PR referencing #25 is opened, MUST NOT kill even if stopped!
    db.upsertRepoEvents('github.com|default|acme/watchdog-repo', 25, [
      makeLeaseComment({
        issue: 25,
        slot: 'default',
        unit: 'Sensor',
        nonce: 'live-n2',
        acquiredAt: new Date(t0 + 795_000).toISOString(),
        expiresAt: new Date(t0 + 120 * 60_000).toISOString(),
        status: 'active',
      }, 202),
    ]);
    db.upsertRepoItem(
      {
        scopeKey: 'github.com|default|acme/watchdog-repo',
        repo: 'acme/watchdog-repo',
        number: 26,
        kind: 'pr',
        title: 'test(sensor): add red tests for #25',
        body: 'Implements tests for #25',
        state: 'open',
        updated_at_ms: t0 + 840_000,
      },
      t0 + 840_000
    );
    const prProgressRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 1_140_000,
      execFn,
      secretsPath,
      localConversations: [
        { id: 'conv-live-2', runState: 'stopped', updateTime: new Date(t0 + 890_000).toISOString() },
      ],
    });
    assert.equal(prProgressRes.dispatched.length, 0);
  } finally {
    env.cleanup();
  }
});

test('evaluateAndDispatchRepo and runTickOnce honor cfg.leaseLivenessGraceSec when livenessGraceMs is omitted', async () => {
  const env = createIsolatedEnv('gtd-wd-grace-cfg-');
  try {
    const { db, dir, secretsPath } = env;
    const cfg = { ...makeSensorAndControlCfg({ dir }), leaseLivenessGraceSec: 30 };
    const repoCfg = cfg.repos[0];
    const t0 = Date.parse('2026-12-19T03:00:00.000Z');

    db.upsertRepoItem(
      {
        scopeKey: 'github.com|default|acme/watchdog-repo',
        repo: 'acme/watchdog-repo',
        number: 28,
        kind: 'issue',
        title: 'Custom grace sec config',
        state: 'open',
        html_url: 'https://github.com/acme/watchdog-repo/issues/28',
        labels: ['stage:sensor', 'P1'],
        stage: 'stage:sensor',
        priority: 'P1',
        priority_rank: 1,
        updated_at_ms: t0,
      },
      t0
    );

    let convCounter = 0;
    const execFn = async (_bin, args) => {
      if (args[0] === 'new-conversation') {
        convCounter += 1;
        return { stdout: JSON.stringify({ conversationId: `conv-grace-${convCounter}` }), stderr: '' };
      }
      if (args[0] === 'auth') {
        return { stdout: 'Logged in to github.com account octocat', stderr: '' };
      }
      return { stdout: JSON.stringify({ login: 'octocat' }), stderr: '' };
    };

    const initRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, { nowMs: t0, execFn, secretsPath });
    assert.equal(initRes.dispatched.length, 1);
    assert.equal(initRes.dispatched[0].conversationId, 'conv-grace-1');

    db.upsertRepoEvents('github.com|default|acme/watchdog-repo', 28, [
      makeLeaseComment({
        issue: 28,
        slot: 'default',
        unit: 'Sensor',
        nonce: 'grace-cfg-n1',
        acquiredAt: new Date(t0 + 5_000).toISOString(),
        expiresAt: new Date(t0 + 120 * 60_000).toISOString(),
        status: 'active',
      }, 301),
    ]);

    // 20s idle (< 30s leaseLivenessGraceSec) via evaluateAndDispatchRepo -> must NOT trigger
    const shortGraceBefore = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 30_000,
      execFn,
      secretsPath,
      localConversations: [
        { id: 'conv-grace-1', runState: 'idle', updateTime: new Date(t0 + 10_000).toISOString() },
      ],
    });
    assert.equal(shortGraceBefore.dispatched.length, 0);

    // 45s idle (> 30s leaseLivenessGraceSec, < default 120s) via runTickOnce -> MUST trigger early recovery
    const tickGraceAfter = await runTickOnce(db, cfg, {
      nowMs: t0 + 55_000,
      execFn,
      skipSync: true,
      includeChannels: false,
      secretsPath,
      localConversations: [
        { id: 'conv-grace-1', runState: 'idle', updateTime: new Date(t0 + 10_000).toISOString() },
      ],
    });
    assert.equal(tickGraceAfter.dispatchResults.length, 1);
    assert.equal(tickGraceAfter.dispatchResults[0].number, 28);
    assert.equal(tickGraceAfter.dispatchResults[0].watchdogReason, 'session_dead');
    assert.equal(tickGraceAfter.dispatchResults[0].conversationId, 'conv-grace-2');
  } finally {
    env.cleanup();
  }
});

test('pool session_dead handoff extracts nested conversationId accurately, releases stale Worker-B GitHub lease, and keeps worker_occupancy consistent', async () => {
  const env = createIsolatedEnv('gtd-wd-pool-handoff-');
  try {
    const { db, dir, secretsPath } = env;
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      defaultOccupancyTtlMin: 45,
      repos: [{ repo: 'acme/pool-repo', localPath: dir, enabled: true }],
      subscriptions: [
        {
          id: 'sub:acme__pool-repo:worker-pool',
          repo: 'acme/pool-repo',
          name: 'Worker Pool',
          unit: 'Worker',
          role: 'worker',
          enabled: true,
          routeMode: 'pool',
          cooldownSec: 0,
          rules: {
            itemKinds: ['issue'],
            allLabels: ['stage:work'],
            excludeLabels: ['stage:blocked'],
            respectLeases: true,
          },
          poolMembers: [
            {
              memberId: 'worker-a',
              unit: 'Worker-A',
              windowMode: 'ephemeral',
              conversationId: '',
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
              modelFamily: 'claude-or-codex',
              capabilities: ['fullstack'],
              maxConcurrent: 1,
              enabled: true,
            },
          ],
        },
      ],
    });
    const repoCfg = cfg.repos[0];
    const t0 = Date.parse('2026-12-21T03:10:00.000Z');

    // Occupy worker-a on another issue so #52 initially routes to Worker-B
    db.upsertRepoItem(
      {
        scopeKey: 'github.com|default|acme/pool-repo',
        repo: 'acme/pool-repo',
        number: 51,
        kind: 'issue',
        title: 'First issue',
        state: 'open',
        labels: ['stage:work', 'P1'],
        stage: 'stage:work',
        priority: 'P1',
        priority_rank: 1,
        updated_at_ms: t0,
      },
      t0
    );
    db.upsertRepoItem(
      {
        scopeKey: 'github.com|default|acme/pool-repo',
        repo: 'acme/pool-repo',
        number: 52,
        kind: 'issue',
        title: 'Pool handoff consistency',
        state: 'open',
        labels: ['stage:work', 'P2'],
        stage: 'stage:work',
        priority: 'P2',
        priority_rank: 2,
        updated_at_ms: t0 + 1000,
      },
      t0 + 1000
    );

    const workerAUuid51 = 'aaaaaaaa-1111-4111-8111-111111111151';
    const workerBUuid52 = 'd4d7b4b5-af6a-4a3e-b2c8-facf4eb091ba';
    const workerAUuid52 = '019d14c5-256a-4637-8f88-bb16f9246eb5';
    const ghReleaseComments = [];
    let newConvIndex = 0;
    const convIds = [workerAUuid51, workerBUuid52, workerAUuid52];

    const execFn = async (bin, args) => {
      if (bin === 'gh' || args[0] === 'api') {
        const bodyArg = args.find((a) => typeof a === 'string' && a.startsWith('body=')) || '';
        const body = bodyArg.slice('body='.length);
        ghReleaseComments.push(body);
        return {
          stdout: JSON.stringify({
            id: 9000 + ghReleaseComments.length,
            user: { login: 'octocat' },
            created_at: new Date(t0 + 310_000).toISOString(),
          }),
          stderr: '',
        };
      }
      const prompt = String(args.at(-1) || '');
      const convId = convIds[newConvIndex++] || `conv-extra-${newConvIndex}`;
      return {
        stdout: JSON.stringify({
          response: {
            newConversation: {
              prompt,
              conversationId: convId,
            },
          },
        }),
        stderr: '',
      };
    };

    // Tick 1: #51 -> Worker-A, #52 -> Worker-B
    const tick1 = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0,
      execFn,
      secretsPath,
    });
    assert.equal(tick1.dispatched.length, 2);
    const occ52Init = db.listActiveOccupancy({ scopeKey: 'github.com|default|acme/pool-repo', repo: 'acme/pool-repo', number: 52, nowMs: t0 });
    assert.equal(occ52Init.length, 1);
    assert.equal(occ52Init[0].member_id, 'worker-b');
    assert.equal(occ52Init[0].unit, 'Worker-B');
    assert.equal(occ52Init[0].conversation_id, workerBUuid52);

    // Worker-B acquires GitHub factory:lease for #52; Worker-A finishes #51
    db.upsertRepoEvents('github.com|default|acme/pool-repo', 52, [
      makeLeaseComment(
        {
          issue: 52,
          slot: 'default',
          unit: 'Worker-B',
          nonce: 'a0aeb0e3',
          acquiredAt: new Date(t0 + 29_000).toISOString(),
          expiresAt: new Date(t0 + 46 * 60_000).toISOString(),
          status: 'active',
        },
        7900312624
      ),
    ]);
    db.upsertRepoItem(
      {
        ...db.getRepoItem('github.com|default|acme/pool-repo', 51),
        labels: ['stage:judge', 'P1'],
        stage: 'stage:judge',
        updated_at_ms: t0 + 60_000,
      },
      t0 + 60_000
    );

    // Tick 2 while Worker-B is running: Worker-B occupancy MUST NOT be overwritten by Worker-A
    const tick2 = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 90_000,
      execFn,
      secretsPath,
      localConversations: [{ id: workerBUuid52, runState: 'RUN_STATE_RUNNING' }],
    });
    assert.equal(tick2.dispatched.length, 0);
    const occ52Running = db.listActiveOccupancy({
      scopeKey: 'github.com|default|acme/pool-repo',
      repo: 'acme/pool-repo',
      number: 52,
      nowMs: t0 + 90_000,
    });
    assert.equal(occ52Running.length, 1);
    assert.equal(occ52Running[0].member_id, 'worker-b');
    assert.equal(occ52Running[0].unit, 'Worker-B');
    assert.equal(occ52Running[0].conversation_id, workerBUuid52);

    // Worker-B at 180s IDLE under default 10m soft-idle grace MUST NOT be killed
    const tickSoftAlive = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 310_000,
      execFn,
      secretsPath,
      localConversations: [
        {
          id: workerBUuid52,
          runState: 'RUN_STATE_IDLE',
          updateTime: new Date(t0 + 130_000).toISOString(),
        },
      ],
    });
    assert.equal(tickSoftAlive.dispatched.length, 0);

    // Worker-B goes IDLE past 600s soft-idle grace -> watchdog session_dead hands off to Worker-A
    const tDead = t0 + 730_000;
    const tickDead = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: tDead,
      execFn,
      secretsPath,
      localConversations: [
        {
          id: workerBUuid52,
          runState: 'RUN_STATE_IDLE',
          updateTime: new Date(t0 + 130_000).toISOString(),
        },
      ],
    });
    assert.equal(tickDead.dispatched.length, 1);
    assert.equal(tickDead.dispatched[0].watchdogReason, 'session_dead');
    assert.equal(tickDead.dispatched[0].unit, 'Worker-A');
    assert.equal(tickDead.dispatched[0].conversationId, workerAUuid52);

    // Regression assertions:
    // 1. worker_occupancy MUST belong solely to Worker-A with Worker-A's NEW conversationId (not Worker-B's!)
    const occ52After = db.listActiveOccupancy({
      scopeKey: 'github.com|default|acme/pool-repo',
      repo: 'acme/pool-repo',
      number: 52,
      nowMs: tDead,
    });
    assert.equal(occ52After.length, 1);
    assert.equal(occ52After[0].member_id, 'worker-a');
    assert.equal(occ52After[0].unit, 'Worker-A');
    assert.equal(occ52After[0].conversation_id, workerAUuid52);

    // 2. Worker-B's stale GitHub factory:lease MUST be released on GitHub & local active_leases
    assert.equal(ghReleaseComments.length, 1);
    assert.match(ghReleaseComments[0], /"unit":"Worker-B"/);
    assert.match(ghReleaseComments[0], /"status":"released"/);
    assert.match(ghReleaseComments[0], /"nonce":"a0aeb0e3"/);
    const item52After = db.getRepoItem('github.com|default|acme/pool-repo', 52);
    assert.deepEqual(item52After.active_leases, {});
  } finally {
    env.cleanup();
  }
});

test('handleWatchdogRecovery logs lightweight warning when GitHub lease release comment fails during session_dead handoff', async () => {
  const env = createIsolatedEnv('gtd-wd-warn-');
  const origWarn = console.warn;
  const warnCalls = [];
  console.warn = (...args) => warnCalls.push(args.map((a) => String(a)).join(' '));
  try {
    const { db, dir, secretsPath } = env;
    const t0 = Date.parse('2026-12-19T02:00:00.000Z');
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo: 'acme/warn-repo', localPath: dir, enabled: true }],
      subscriptions: [
        {
          id: 'sub:acme__warn-repo:worker-pool',
          repo: 'acme/warn-repo',
          name: 'Worker Pool',
          unit: 'Worker',
          role: 'worker',
          enabled: true,
          routeMode: 'pool',
          cooldownSec: 0,
          rules: {
            itemKinds: ['issue'],
            allLabels: ['stage:work'],
            excludeLabels: ['stage:blocked'],
            wakeAgentIds: ['worker'],
            respectLeases: true,
          },
          poolMembers: [
            {
              memberId: 'worker-a',
              unit: 'Worker-A',
              windowMode: 'ephemeral',
              modelFamily: 'gemini',
              maxConcurrent: 1,
              enabled: true,
            },
            {
              memberId: 'worker-b',
              unit: 'Worker-B',
              windowMode: 'ephemeral',
              modelFamily: 'claude-or-codex',
              maxConcurrent: 1,
              enabled: true,
            },
          ],
        },
      ],
    });
    const repoCfg = cfg.repos[0];
    db.upsertRepoItem(
      {
        scopeKey: 'github.com|default|acme/warn-repo',
        repo: 'acme/warn-repo',
        number: 77,
        kind: 'issue',
        title: 'Watchdog warn test',
        state: 'open',
        labels: ['stage:work', 'P1'],
        stage: 'stage:work',
        priority: 'P1',
        priority_rank: 1,
        updated_at_ms: t0,
      },
      t0
    );

    const oldConv = 'bbbbbbbb-1111-4111-8111-111111111177';
    const newConv = 'aaaaaaaa-2222-4222-8222-222222222277';
    let convSeq = 0;
    const execFn = async (bin, args) => {
      if (bin === 'gh' || args[0] === 'api') {
        throw new Error('gh api timeout 502');
      }
      const prompt = String(args.at(-1) || '');
      const conversationId = convSeq++ === 0 ? oldConv : newConv;
      return {
        stdout: JSON.stringify({ response: { newConversation: { prompt, conversationId } } }),
        stderr: '',
      };
    };

    // Tick 1 assigns Worker-A, then simulate Worker-A lease on GitHub
    const tick1 = await evaluateAndDispatchRepo(db, cfg, repoCfg, { nowMs: t0, execFn, secretsPath });
    assert.equal(tick1.dispatched.length, 1);
    const firstUnit = tick1.dispatched[0].unit;
    db.upsertRepoEvents('github.com|default|acme/warn-repo', 77, [
      makeLeaseComment(
        {
          issue: 77,
          slot: 'default',
          unit: firstUnit,
          nonce: 'warnnonce1',
          acquiredAt: new Date(t0 + 10_000).toISOString(),
          expiresAt: new Date(t0 + 46 * 60_000).toISOString(),
          status: 'active',
        },
        7900999
      ),
    ]);

    // 190s RUN_STATE_IDLE under default 10m soft-idle grace -> MUST NOT trigger handoff
    const tickSoftAlive = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 310_000,
      execFn,
      secretsPath,
      localConversations: [
        {
          id: oldConv,
          runState: 'RUN_STATE_IDLE',
          updateTime: new Date(t0 + 120_000).toISOString(),
        },
      ],
    });
    assert.equal(tickSoftAlive.dispatched.length, 0);

    // First session exceeds 600s soft-idle grace -> hands off to sibling while gh comment fails
    const tDead = t0 + 720_000;
    const tickDead = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: tDead,
      execFn,
      secretsPath,
      localConversations: [
        {
          id: oldConv,
          runState: 'RUN_STATE_IDLE',
          updateTime: new Date(t0 + 120_000).toISOString(),
        },
      ],
    });
    assert.equal(tickDead.dispatched.length, 1);
    assert.equal(tickDead.dispatched[0].watchdogReason, 'session_dead');
    assert.notEqual(tickDead.dispatched[0].unit, firstUnit);
    assert.equal(tickDead.dispatched[0].conversationId, newConv);
    assert.ok(
      warnCalls.some(
        (line) =>
          line.includes('acme/warn-repo#77') &&
          line.includes('warnnonce1') &&
          line.includes('gh api timeout 502')
      ),
      `Expected lightweight warning log, got: ${JSON.stringify(warnCalls)}`
    );
  } finally {
    console.warn = origWarn;
    env.cleanup();
  }
});

test('createSidecarRunner snapshots localConversations into runTickFn and degrades safely on error', async () => {
  const env = createIsolatedEnv('gtd-wd-daemon-');
  try {
    const configPath = path.join(env.dir, 'config.json');
    const received = [];
    const cfg = normalizeConfig({ dispatchEnabled: false, pollIntervalSec: 60, repos: [], subscriptions: [] });
    const runner = createSidecarRunner({
      configPath,
      secretsPath: env.secretsPath,
      loadConfigFn: () => cfg,
      getDbFn: () => env.db,
      closeDbFn: () => {},
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      listLocalConversationsFn: async () => ({
        available: true,
        conversations: [{ id: 'conv-snap-1', runState: 'idle' }],
      }),
      runTickFn: async (_db, _cfg, opts) => {
        received.push(opts.localConversations);
        return {};
      },
    });
    runner.start();
    await new Promise((r) => setTimeout(r, 40));
    await runner.stop();
    assert.equal(received.length >= 1, true);
    assert.deepEqual(received[0], [{ id: 'conv-snap-1', runState: 'idle' }]);

    // Error fallback case
    const errReceived = [];
    const errRunner = createSidecarRunner({
      configPath,
      secretsPath: env.secretsPath,
      loadConfigFn: () => cfg,
      getDbFn: () => env.db,
      closeDbFn: () => {},
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      listLocalConversationsFn: async () => {
        throw new Error('LS offline');
      },
      runTickFn: async (_db, _cfg, opts) => {
        errReceived.push(opts.localConversations);
        return {};
      },
    });
    errRunner.start();
    await new Promise((r) => setTimeout(r, 40));
    await errRunner.stop();
    assert.equal(errReceived.length >= 1, true);
    assert.deepEqual(errReceived[0], []);
  } finally {
    env.cleanup();
  }
});

test('ui-harness automatically unmounts omitted roots, clears intervals/timeouts, restores globals, and deletes temp dirs idempotently', async (t) => {
  // 1. Snapshot global descriptors before harness runs
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');

  const harness = createUiTestHarness(t, { prefix: 'gtd-harness-verify-' });
  const tempDir = harness.dir;
  assert.equal(fs.existsSync(tempDir), true);

  // Confirm navigator/window/document are mocked safely (even Node 22 getter-only navigator)
  assert.equal(globalThis.navigator.userAgent, 'node-ui-test-harness');
  assert.equal(typeof globalThis.window.localStorage.setItem, 'function');

  // 2. Mount a real UI component bundle and a component with an active setInterval, intentionally omitting unmount()
  const ui = await harness.loadBundle({
    exports: [`export { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';`],
  });

  let cleanupsRun = 0;
  function TickerAlert() {
    ui.useEffect(() => {
      const iv = setInterval(() => {}, 20);
      const to = setTimeout(() => {}, 5000);
      return () => {
        cleanupsRun += 1;
        clearInterval(iv);
        clearTimeout(to);
      };
    }, []);
    return ui.createElement(
      ui.Alert,
      null,
      ui.createElement(ui.AlertTitle, null, 'Watchdog Alert'),
      ui.createElement(ui.AlertDescription, null, 'Auto-cleanup test')
    );
  }

  const mounted = await harness.mount(TickerAlert);
  assert.match(mounted.textOf(), /Watchdog Alert/);
  assert.equal(harness.timers.activeCount(), 2);

  // Intentionally DO NOT call mounted.unmount(); test idempotent cleanup() directly too
  harness.cleanup();
  harness.cleanup(); // Second call must be safe no-op

  assert.equal(cleanupsRun, 1);
  assert.equal(mounted.unmounted, true);
  assert.equal(harness.timers.activeCount(), 0);
  assert.equal(fs.existsSync(tempDir), false);

  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'navigator'), prevNavDesc);
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'window'), prevWinDesc);
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'document'), prevDocDesc);

  // 3. Subprocess check: a node --test file using createUiTestHarness(t) that omits unmount() with setInterval exits 0 quickly without hanging
  const subDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-harness-subproc-'));
  try {
    const subTestFile = path.join(subDir, 'auto-exit.test.mjs');
    const harnessUrl = new URL('./helpers/ui-harness.mjs', import.meta.url).href;
    fs.writeFileSync(
      subTestFile,
      `
import assert from 'node:assert/strict';
import test from 'node:test';
import { createUiTestHarness } from ${JSON.stringify(harnessUrl)};

test('omitting unmount with active setInterval exits cleanly via t.after', async (t) => {
  const harness = createUiTestHarness(t);
  let ticks = 0;
  const ui = await harness.loadBundle();
  function LeakingComponent() {
    ui.useEffect(() => {
      setInterval(() => { ticks += 1; }, 10);
      // Intentionally omit return cleanup to prove trackedTimers.clearAll() saves the event loop!
    }, []);
    return ui.createElement('div', null, 'polling');
  }
  const mounted = await harness.mount(LeakingComponent);
  assert.equal(mounted.textOf(), 'polling');
  assert.equal(harness.timers.activeCount() > 0, true);
  // Deliberately omit mounted.unmount() and harness.cleanup()
});
`,
      'utf8'
    );

    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--test', '--test-reporter=tap', '--test-timeout=10000', subTestFile],
      {
        encoding: 'utf8',
        env: childEnv,
        timeout: 15_000,
      }
    );
    assert.match(stdout, /# pass 1/);
  } finally {
    fs.rmSync(subDir, { recursive: true, force: true });
  }
});

test('createTrackedTimers and installUiGlobals work standalone and package.json enforces test timeout and 3-dep constraint', () => {
  const timers = createTrackedTimers();
  const id1 = timers.setInterval(() => {}, 100);
  const id2 = timers.setTimeout(() => {}, 1000);
  assert.equal(timers.getStats().total, 2);
  timers.clearInterval(id1);
  assert.equal(timers.getStats().intervals, 0);
  assert.equal(timers.getStats().timeouts, 1);
  timers.clearAll();
  timers.clearAll();
  assert.equal(timers.activeCount(), 0);
  timers.clearTimeout(id2);

  const restore = installUiGlobals({ window: { customFlag: true } });
  assert.equal(globalThis.window.customFlag, true);
  restore();
  restore();

  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.test, /--test-timeout=60000/);
  assert.equal(pkg.scripts.test.includes('--test-force-exit'), false);
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
});
