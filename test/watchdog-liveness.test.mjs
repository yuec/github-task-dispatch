import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LIVENESS_GRACE_MS,
  isConversationRunStateInactive,
} from '../src/shared/agent-state.mjs';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { evaluateAndDispatchRepo, runTickOnce } from '../src/shared/orchestrator.mjs';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import { createMockHostAdapter, installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const EXPECTED_SUMMARY_PREFIX = '上次租约超时/中断，先检查遗留 worktree 与未提交改动';

const loadWatchdogLiveness = () => import('../src/shared/watchdog-liveness.mjs');

function makeTempEnv(t, prefix = 'gtd-wd-live-') {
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

function makeRepoAndCfg({ dir, repo = 'acme/live-repo', extraCfg = {}, hostId = undefined } = {}) {
  const sub = {
    id: `sub:${repo.replace('/', '__')}:worker`,
    repo,
    name: 'Worker',
    unit: 'Worker-A',
    role: 'worker',
    enabled: true,
    routeMode: 'ephemeral',
    cooldownSec: 0,
    ...(hostId !== undefined ? { hostId } : {}),
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:work'],
      excludeLabels: ['stage:blocked'],
      respectLeases: true,
    },
  };
  const cfg = {
    ...normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      defaultOccupancyTtlMin: 45,
      repos: [{ repo, localPath: dir, enabled: true }],
      subscriptions: [sub],
    }),
    ...extraCfg,
  };
  return { cfg, repoCfg: cfg.repos[0], sub: cfg.subscriptions[0], scopeKey: `github.com|default|${repo}` };
}

function seedIssueAndActiveLease(db, {
  scopeKey,
  repo,
  subId,
  number = 101,
  unit = 'Worker-A',
  slot = 'default',
  nonce = 'live-nonce-1',
  convId = 'conv-live-101',
  dispatchedAtMs,
  acquiredAtMs = dispatchedAtMs + 5_000,
  expiresAtMs = dispatchedAtMs + 90 * 60_000,
}) {
  const item = {
    scope_key: scopeKey,
    scopeKey,
    repo,
    number,
    kind: 'issue',
    title: `Liveness test #${number}`,
    state: 'open',
    html_url: `https://github.com/${repo}/issues/${number}`,
    labels: ['stage:work', 'P1'],
    stage: 'stage:work',
    priority: 'P1',
    priority_rank: 1,
    updated_at_ms: dispatchedAtMs,
  };
  db.upsertRepoItem(item, dispatchedAtMs);
  const scope = { scopeKey, gitHost: 'github.com', accountId: 'default', repo };
  db.setLabelEpoch(subId, scope, number, 'stage_rule', { isActive: true, epoch: 1 }, dispatchedAtMs);
  const evKey = `rule:${subId}:${scopeKey}#${number}:e1`;
  db.claimDispatchEvent({
    eventKey: evKey,
    subscriptionId: subId,
    scopeKey,
    gitHost: 'github.com',
    accountId: 'default',
    repo,
    number,
    unit,
    slot,
    routeMode: 'ephemeral',
    ruleReason: 'stage_enter',
    modelRequested: 'inherit',
    promptPreview: 'seed dispatch',
    nowMs: dispatchedAtMs,
  });
  db.updateDispatchStatus(
    evKey,
    'sent',
    { targetConversationId: convId, detail: 'dispatched' },
    dispatchedAtMs
  );
  const lease = {
    issue: number,
    slot,
    unit,
    nonce,
    acquiredAt: new Date(acquiredAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    status: 'active',
  };
  db.upsertRepoEvents(scopeKey, number, [makeLeaseComment(lease, 500 + number)]);
  return {
    item: db.getRepoItem(scopeKey, number),
    events: db.listRepoEvents(scopeKey, number, { limit: null }),
    signals: { activeLeases: { [slot]: lease } },
    lease,
  };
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
  fs.writeFileSync(transcriptPath, '{"event":"background_cmd"}\n', 'utf8');
  const dt = new Date(mtimeMs);
  fs.utimesSync(transcriptPath, dt, dt);
  return transcriptPath;
}

test('watchdog-liveness exports constants, moved helpers, and excludes WAITING from SOFT_IDLE_RUN_STATE_RE', async () => {
  const mod = await loadWatchdogLiveness();
  assert.equal(DEFAULT_LIVENESS_GRACE_MS, 120_000);
  assert.equal(mod.DEFAULT_IDLE_LIVENESS_GRACE_MS, 600_000);
  assert.ok(mod.HARD_INACTIVE_RUN_STATE_RE instanceof RegExp);
  assert.ok(mod.SOFT_IDLE_RUN_STATE_RE instanceof RegExp);

  for (const fnName of [
    'isOwnLeaseEvent',
    'hasProgressSinceDispatch',
    'buildWatchdogRecoverySummary',
    'pruneLivenessObservations',
    'detectStalledActiveLeasesForItem',
  ]) {
    assert.equal(typeof mod[fnName], 'function', `Expected export ${fnName} to be a function`);
  }

  for (const hardState of [
    'ERROR',
    'RUN_STATE_ERROR',
    'FAILED',
    'CANCELLED',
    'TERMINATED',
    'STOPPED',
    'RUN_STATE_STOPPED',
    'STOPPED_IDLE',
    'ERROR_IDLE',
    'FAILED_COMPLETED',
  ]) {
    assert.equal(mod.HARD_INACTIVE_RUN_STATE_RE.test(hardState), true, `hard regex should match ${hardState}`);
  }
  for (const softState of ['IDLE', 'RUN_STATE_IDLE', 'DONE', 'COMPLETED']) {
    assert.equal(mod.HARD_INACTIVE_RUN_STATE_RE.test(softState), false, `hard regex must not match ${softState}`);
    assert.equal(mod.SOFT_IDLE_RUN_STATE_RE.test(softState), true, `soft regex should match ${softState}`);
  }

  // WAITING was removed from SOFT_IDLE_RUN_STATE_RE and agent-state.mjs stays unchanged
  assert.equal(mod.SOFT_IDLE_RUN_STATE_RE.test('WAITING'), false);
  assert.equal(mod.HARD_INACTIVE_RUN_STATE_RE.test('WAITING'), false);
  assert.equal(isConversationRunStateInactive('WAITING'), false);
});

test('moved pure helpers preserve lease-event, progress, and observation-pruning behavior', async () => {
  const { isOwnLeaseEvent, hasProgressSinceDispatch, pruneLivenessObservations } =
    await loadWatchdogLiveness();
  const t0 = Date.parse('2027-01-02T00:00:00.000Z');
  const ownEv = makeLeaseComment({ issue: 25, slot: 'default', unit: 'Worker-A', nonce: 'n-own', status: 'active' }, 1, new Date(t0 + 10_000).toISOString());
  const otherLeaseEv = makeLeaseComment({ issue: 25, slot: 'default', unit: 'Worker-B', nonce: 'n-other', status: 'active' }, 2, new Date(t0 + 10_000).toISOString());
  const plainEv = { event_uid: 'comment:3', body: 'Progress update', created_at_ms: t0 + 10_000 };

  assert.equal(isOwnLeaseEvent(ownEv, 'n-own'), true);
  assert.equal(isOwnLeaseEvent(otherLeaseEv, 'n-own'), false);
  assert.equal(isOwnLeaseEvent(plainEv, 'n-own'), false);

  const item = { number: 25 };
  assert.equal(hasProgressSinceDispatch(item, [ownEv], [], t0, 'n-own'), false);
  assert.equal(hasProgressSinceDispatch(item, [{ ...plainEv, created_at_ms: t0 }], [], t0, 'n-own'), false);
  assert.equal(hasProgressSinceDispatch(item, [plainEv], [], t0, 'n-own'), true);
  assert.equal(hasProgressSinceDispatch(item, [otherLeaseEv], [], t0, 'n-own'), true);

  assert.equal(
    hasProgressSinceDispatch(
      item,
      [],
      [{ number: 26, kind: 'pr', state: 'open', title: 'fix(#250)', body: '', updated_at_ms: t0 + 1000 }],
      t0,
      'n-own'
    ),
    false
  );
  assert.equal(
    hasProgressSinceDispatch(
      item,
      [],
      [{ number: 26, kind: 'pr', state: 'closed', is_merged: false, title: 'fix #25', body: '', updated_at_ms: t0 + 1000 }],
      t0,
      'n-own'
    ),
    false
  );
  assert.equal(
    hasProgressSinceDispatch(
      item,
      [],
      [{ number: 26, kind: 'pr', state: 'open', title: 'fix #25', body: '', updated_at_ms: t0 + 1000 }],
      t0,
      'n-own'
    ),
    true
  );

  const pruned = pruneLivenessObservations(
    {
      stale: { lastBusyAt: t0 - 25 * 60 * 60_000, updatedAt: t0 - 24 * 60 * 60_000 },
      fresh: { lastBusyAt: t0 - 10_000, updatedAt: t0 - 5_000 },
    },
    t0
  );
  assert.deepEqual(Object.keys(pruned), ['fresh']);
});

test('buildWatchdogRecoverySummary distinguishes hard termination vs soft idle vs lease_expired and retains prefix and visit/total counts', async () => {
  const { buildWatchdogRecoverySummary } = await loadWatchdogLiveness();
  const baseArgs = {
    lease: { expiresAt: '2027-01-02T01:00:00.000Z' },
    unit: 'Worker-A',
    slot: 'default',
    nonce: 'sum-n1',
    attempt: 1,
    maxRetries: 2,
    totalWatchdogRetries: 1,
    maxTotalWatchdogRetries: 6,
  };

  for (const runState of ['RUN_STATE_STOPPED', 'RUN_STATE_ERROR', 'FAILED', 'CANCELLED', 'TERMINATED', 'STOPPED_IDLE', 'ERROR_IDLE']) {
    const text = buildWatchdogRecoverySummary({
      ...baseArgs,
      reason: 'session_dead',
      conv: { id: 'conv-hard-1', runState },
    });
    assert.ok(text.startsWith(EXPECTED_SUMMARY_PREFIX), `Prefix missing for ${runState}: ${text}`);
    assert.match(text, /会话异常终止/, `Expected hard termination label for ${runState}: ${text}`);
    assert.doesNotMatch(text, /会话疑似异常退出/);
    assert.doesNotMatch(text, /软空闲超时/);
    assert.match(text, /visit=\d+\/2/, `Expected visit count for ${runState}: ${text}`);
    assert.match(text, /total=\d+\/6/, `Expected total count for ${runState}: ${text}`);
    assert.equal(text.includes(os.homedir()), false);
  }

  for (const runState of ['RUN_STATE_IDLE', 'idle', 'DONE', 'COMPLETED']) {
    const text = buildWatchdogRecoverySummary({
      ...baseArgs,
      reason: 'session_dead',
      conv: { id: 'conv-idle-1', runState },
    });
    assert.ok(text.startsWith(EXPECTED_SUMMARY_PREFIX), `Prefix missing for ${runState}: ${text}`);
    assert.match(text, /软空闲超时/, `Expected soft idle label for ${runState}: ${text}`);
    assert.doesNotMatch(text, /会话疑似异常退出/);
    assert.doesNotMatch(text, /会话异常终止/);
    assert.match(text, /visit=\d+\/2/, `Expected visit count for ${runState}: ${text}`);
    assert.match(text, /total=\d+\/6/, `Expected total count for ${runState}: ${text}`);
    assert.equal(text.includes(os.homedir()), false);
  }

  const expiredText = buildWatchdogRecoverySummary({
    ...baseArgs,
    reason: 'lease_expired',
    conv: null,
  });
  assert.ok(expiredText.startsWith(EXPECTED_SUMMARY_PREFIX));
  assert.match(expiredText, /租约已过期/);
  assert.match(expiredText, /visit=\d+\/2/);
  assert.match(expiredText, /total=\d+\/6/);
});

test('detectStalledActiveLeasesForItem splits soft-idle (10m) vs hard/compound (2m) grace including dispatchedAtMs check', async (t) => {
  const { detectStalledActiveLeasesForItem } = await loadWatchdogLiveness();
  const { dir, db } = makeTempEnv(t);
  const { repoCfg, sub, scopeKey } = makeRepoAndCfg({ dir });
  const t0 = Date.parse('2027-01-02T01:00:00.000Z');
  const seeded = seedIssueAndActiveLease(db, {
    scopeKey,
    repo: repoCfg.repo,
    subId: sub.id,
    number: 101,
    convId: 'conv-tier-1',
    dispatchedAtMs: t0,
  });
  const updateTime = new Date(t0 + 10_000).toISOString();

  // Soft states: must stay alive at 160s, 350s, 599.999s and stall at 600s
  for (const runState of ['RUN_STATE_IDLE', 'idle', 'DONE', 'COMPLETED']) {
    const convMap = new Map([['conv-tier-1', { id: 'conv-tier-1', runState, updateTime }]]);
    for (const elapsedMs of [160_000, 350_000, 599_999]) {
      const res = detectStalledActiveLeasesForItem(
        db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
        { nowMs: t0 + 10_000 + elapsedMs }
      );
      assert.equal(res.length, 0, `${runState} must not stall at ${elapsedMs}ms`);
    }
    const stalled = detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
      { nowMs: t0 + 10_000 + 600_000 }
    );
    assert.equal(stalled.length, 1, `${runState} must stall at 600000ms`);
  }

  // Hard & compound states: must stay alive at 119.999s and stall at 120s
  for (const runState of ['RUN_STATE_STOPPED', 'RUN_STATE_ERROR', 'FAILED', 'CANCELLED', 'TERMINATED', 'STOPPED_IDLE', 'ERROR_IDLE', 'FAILED_COMPLETED']) {
    const convMap = new Map([['conv-tier-1', { id: 'conv-tier-1', runState, updateTime }]]);
    const alive = detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
      { nowMs: t0 + 10_000 + 119_999 }
    );
    assert.equal(alive.length, 0, `${runState} must not stall at 119999ms`);
    const stalled = detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
      { nowMs: t0 + 10_000 + 120_000 }
    );
    assert.equal(stalled.length, 1, `${runState} must stall at 120000ms`);
  }

  // Missing updateTime with lastBusyAt=0 anchors episodeInactiveAt once initial grace is reached (>= itemGraceMs)
  const softNoUpdate = new Map([['conv-tier-1', { id: 'conv-tier-1', runState: 'RUN_STATE_IDLE' }]]);
  const softObs = {};
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], softNoUpdate, softObs,
      { nowMs: t0 + 5_000 + 350_000 }
    ).length,
    0
  );
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], softNoUpdate, softObs,
      { nowMs: t0 + 5_000 + 600_000 }
    ).length,
    0
  );
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], softNoUpdate, softObs,
      { nowMs: t0 + 5_000 + 1_200_000 }
    ).length,
    1
  );
  const hardNoUpdate = new Map([['conv-tier-1', { id: 'conv-tier-1', runState: 'STOPPED_IDLE' }]]);
  const hardObs = {};
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], hardNoUpdate, hardObs,
      { nowMs: t0 + 5_000 + 120_000 }
    ).length,
    0
  );
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], hardNoUpdate, hardObs,
      { nowMs: t0 + 5_000 + 240_000 }
    ).length,
    1
  );
});

test('grace resolution defends against null/empty/bool/negative/NaN and honors cfg.leaseIdleGraceSec and explicit overrides', async (t) => {
  const { detectStalledActiveLeasesForItem } = await loadWatchdogLiveness();
  const { dir, db } = makeTempEnv(t);
  const { repoCfg, sub, scopeKey } = makeRepoAndCfg({ dir });
  const t0 = Date.parse('2027-01-02T01:30:00.000Z');
  const seeded = seedIssueAndActiveLease(db, {
    scopeKey,
    repo: repoCfg.repo,
    subId: sub.id,
    number: 102,
    convId: 'conv-grace-102',
    dispatchedAtMs: t0,
  });
  const updateTime = new Date(t0 + 10_000).toISOString();
  const softMap = new Map([['conv-grace-102', { id: 'conv-grace-102', runState: 'RUN_STATE_IDLE', updateTime }]]);
  const hardMap = new Map([['conv-grace-102', { id: 'conv-grace-102', runState: 'RUN_STATE_STOPPED', updateTime }]]);

  // cfg.leaseIdleGraceSec = 900 affects only soft idle (hard stays 120s)
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], softMap, {},
      { nowMs: t0 + 10_000 + 650_000, idleGraceSec: 900 }
    ).length,
    0
  );
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], softMap, {},
      { nowMs: t0 + 10_000 + 900_000, idleGraceSec: 900 }
    ).length,
    1
  );
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], hardMap, {},
      { nowMs: t0 + 10_000 + 125_000, idleGraceSec: 900 }
    ).length,
    1
  );

  // Invalid values must NOT trigger Number(null) === 0 / Number('') === 0 / boolean / negative instant kill
  for (const bad of [null, '', true, false, -10, 0, Number.NaN, Number.POSITIVE_INFINITY, 'abc']) {
    assert.equal(
      detectStalledActiveLeasesForItem(
        db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], softMap, {},
        { nowMs: t0 + 10_000 + 350_000, graceMs: bad, idleGraceSec: bad }
      ).length,
      0,
      `soft idle must fall back to 600s for invalid value ${String(bad)}`
    );
    assert.equal(
      detectStalledActiveLeasesForItem(
        db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], hardMap, {},
        { nowMs: t0 + 10_000 + 30_000, graceMs: bad, idleGraceSec: bad }
      ).length,
      0,
      `hard stop must fall back to 120s for invalid value ${String(bad)}`
    );
    assert.equal(
      detectStalledActiveLeasesForItem(
        db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], hardMap, {},
        { nowMs: t0 + 10_000 + 125_000, graceMs: bad, idleGraceSec: bad }
      ).length,
      1,
      `hard stop must still stall at 125s for invalid value ${String(bad)}`
    );
  }

  // Explicit graceMs overrides BOTH soft idle and hard termination (even when idleGraceSec=900)
  for (const convMap of [softMap, hardMap]) {
    assert.equal(
      detectStalledActiveLeasesForItem(
        db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
        { nowMs: t0 + 10_000 + 30_000, graceMs: 60_000, idleGraceSec: 900 }
      ).length,
      0
    );
    assert.equal(
      detectStalledActiveLeasesForItem(
        db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
        { nowMs: t0 + 10_000 + 65_000, graceMs: 60_000, idleGraceSec: 900 }
      ).length,
      1
    );
  }
});

test('secondary activity evidence honors getSessionActivityMs callback and isolates default transcript.jsonl probe to antigravity', async (t) => {
  const { detectStalledActiveLeasesForItem } = await loadWatchdogLiveness();
  const { dir, db } = makeTempEnv(t);
  const { repoCfg, sub, scopeKey } = makeRepoAndCfg({ dir });
  const t0 = Date.parse('2027-01-02T02:00:00.000Z');
  const convId = 'conv-activity-103';
  const seeded = seedIssueAndActiveLease(db, {
    scopeKey,
    repo: repoCfg.repo,
    subId: sub.id,
    number: 103,
    convId,
    dispatchedAtMs: t0,
  });
  const updateTime = new Date(t0 + 10_000).toISOString();
  const nowMs = t0 + 710_000;
  const convMap = new Map([[convId, { id: convId, runState: 'RUN_STATE_IDLE', updateTime }]]);

  // 1) Injected callback keeps active session alive when activityMs is recent
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
      { nowMs, hostAdapter: { id: 'codex' }, getSessionActivityMs: () => nowMs - 200_000 }
    ).length,
    0
  );
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
      { nowMs, hostAdapter: { id: 'codex' }, getSessionActivityMs: () => nowMs - 650_000 }
    ).length,
    1
  );

  // 2) Default transcript.jsonl probe enabled for antigravity hostAdapter or sub.hostId
  writeAntigravityTranscript(convId, nowMs - 200_000);
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
      { nowMs, hostAdapter: { id: 'antigravity' } }
    ).length,
    0
  );
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, { ...sub, hostId: 'antigravity' }, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
      { nowMs, hostAdapter: null }
    ).length,
    0
  );

  // 3) Non-antigravity or unknown hosts MUST NOT access ~/.gemini/antigravity/...
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, { ...sub, hostId: 'codex' }, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
      { nowMs, hostAdapter: { id: 'codex' } }
    ).length,
    1
  );
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
      { nowMs, hostAdapter: null }
    ).length,
    1
  );
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, { ...sub, hostId: 'antigravity' }, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
      { nowMs, hostAdapter: { id: 'codex' } }
    ).length,
    1
  );
});

test('default transcript.jsonl probe rejects path traversal convIds, symlinks, directories, and missing files', async (t) => {
  const { detectStalledActiveLeasesForItem } = await loadWatchdogLiveness();
  const { dir, db } = makeTempEnv(t);
  const { repoCfg, sub, scopeKey } = makeRepoAndCfg({ dir });
  const t0 = Date.parse('2027-01-02T02:30:00.000Z');
  const nowMs = t0 + 710_000;
  const updateTime = new Date(t0 + 10_000).toISOString();

  // Prepare a real fresh file outside brain dir for traversal & symlink attempts
  const outsideFile = path.join(dir, 'fresh-outside-transcript.jsonl');
  fs.writeFileSync(outsideFile, '{"event":"fake"}\n', 'utf8');
  const freshDt = new Date(nowMs - 30_000);
  fs.utimesSync(outsideFile, freshDt, freshDt);

  const traversalTarget = writeAntigravityTranscript('escape', nowMs - 30_000);
  assert.ok(fs.existsSync(traversalTarget));

  const badConvIds = [
    '../escape',
    'a/b',
    'a\\b',
    '.',
    '..',
    'conv.dot',
    'conv id',
    'a'.repeat(129),
    'missing-valid-conv-id',
  ];
  let issueNum = 200;
  for (const convId of badConvIds) {
    issueNum += 1;
    const seeded = seedIssueAndActiveLease(db, {
      scopeKey,
      repo: repoCfg.repo,
      subId: sub.id,
      number: issueNum,
      nonce: `sec-n-${issueNum}`,
      convId,
      dispatchedAtMs: t0,
    });
    const convMap = new Map([[convId, { id: convId, runState: 'RUN_STATE_IDLE', updateTime }]]);
    const stalled = detectStalledActiveLeasesForItem(
      db, sub, seeded.item, seeded.signals, seeded.events, [seeded.item], convMap, {},
      { nowMs, hostAdapter: { id: 'antigravity' } }
    );
    assert.equal(stalled.length, 1, `Invalid or missing convId ${JSON.stringify(convId)} must return activityMs=0`);
  }

  // Symlink transcript.jsonl must be rejected by lstatSync().isFile()
  const symlinkConvId = 'conv-symlink-guard';
  const symlinkDir = path.join(
    os.homedir(), '.gemini', 'antigravity', 'brain', symlinkConvId, '.system_generated', 'logs'
  );
  fs.mkdirSync(symlinkDir, { recursive: true });
  fs.symlinkSync(outsideFile, path.join(symlinkDir, 'transcript.jsonl'));
  const symlinkSeeded = seedIssueAndActiveLease(db, {
    scopeKey,
    repo: repoCfg.repo,
    subId: sub.id,
    number: 250,
    nonce: 'sec-symlink',
    convId: symlinkConvId,
    dispatchedAtMs: t0,
  });
  const symlinkMap = new Map([[symlinkConvId, { id: symlinkConvId, runState: 'RUN_STATE_IDLE', updateTime }]]);
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, symlinkSeeded.item, symlinkSeeded.signals, symlinkSeeded.events, [symlinkSeeded.item], symlinkMap, {},
      { nowMs, hostAdapter: { id: 'antigravity' } }
    ).length,
    1
  );

  // Directory named transcript.jsonl must be rejected by lstatSync().isFile()
  const dirConvId = 'conv-dir-guard';
  const dirTarget = path.join(
    os.homedir(), '.gemini', 'antigravity', 'brain', dirConvId, '.system_generated', 'logs', 'transcript.jsonl'
  );
  fs.mkdirSync(dirTarget, { recursive: true });
  fs.utimesSync(dirTarget, freshDt, freshDt);
  const dirSeeded = seedIssueAndActiveLease(db, {
    scopeKey,
    repo: repoCfg.repo,
    subId: sub.id,
    number: 251,
    nonce: 'sec-dir',
    convId: dirConvId,
    dispatchedAtMs: t0,
  });
  const dirMap = new Map([[dirConvId, { id: dirConvId, runState: 'RUN_STATE_IDLE', updateTime }]]);
  assert.equal(
    detectStalledActiveLeasesForItem(
      db, sub, dirSeeded.item, dirSeeded.signals, dirSeeded.events, [dirSeeded.item], dirMap, {},
      { nowMs, hostAdapter: { id: 'antigravity' } }
    ).length,
    1
  );
});

test('orchestrator and runTickOnce integrate soft-idle grace, compound hard stop, antigravity transcript activity, and invalid grace defense', async (t) => {
  const { dir, db, secretsPath } = makeTempEnv(t);
  const { cfg, repoCfg, sub, scopeKey } = makeRepoAndCfg({ dir, repo: 'acme/live-e2e' });
  const t0 = Date.parse('2027-01-02T03:00:00.000Z');
  const prompts = [];
  let convSeq = 0;
  const execFn = async (_bin, args) => {
    if (args[0] === 'new-conversation') {
      convSeq += 1;
      prompts.push(String(args.at(-1) || ''));
      return { stdout: JSON.stringify({ conversationId: `conv-e2e-new-${convSeq}` }), stderr: '' };
    }
    if (args[0] === 'auth') return { stdout: 'Logged in to github.com account octocat', stderr: '' };
    return { stdout: JSON.stringify({ login: 'octocat' }), stderr: '' };
  };

  // Issue #301: soft idle with antigravity transcript.jsonl activity
  const idleConvId = 'conv-e2e-idle-301';
  seedIssueAndActiveLease(db, {
    scopeKey,
    repo: repoCfg.repo,
    subId: sub.id,
    number: 301,
    nonce: 'e2e-n301',
    convId: idleConvId,
    dispatchedAtMs: t0,
  });
  const updateTime = new Date(t0 + 10_000).toISOString();
  const hostAdapter = createMockHostAdapter({ id: 'antigravity' });

  // 160s and 350s idle under default config -> MUST NOT trigger
  for (const offset of [170_000, 360_000]) {
    const r = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + offset,
      execFn,
      secretsPath,
      hostAdapter,
      localConversations: [{ id: idleConvId, runState: 'RUN_STATE_IDLE', updateTime }],
    });
    assert.equal(r.dispatched.length, 0);
  }

  // Invalid cfg.leaseLivenessGraceSec / livenessGraceMs -> MUST NOT instant-kill
  for (const bad of [null, '', -5, Number.NaN]) {
    const r = await evaluateAndDispatchRepo(db, { ...cfg, leaseLivenessGraceSec: bad, leaseIdleGraceSec: bad }, repoCfg, {
      nowMs: t0 + 360_000,
      livenessGraceMs: bad,
      execFn,
      secretsPath,
      hostAdapter,
      localConversations: [{ id: idleConvId, runState: 'RUN_STATE_IDLE', updateTime }],
    });
    assert.equal(r.dispatched.length, 0, `Invalid grace ${String(bad)} must not trigger early kill`);
  }

  // Fresh transcript.jsonl keeps session alive past 600s
  const transcriptPath = writeAntigravityTranscript(idleConvId, t0 + 500_000);
  const aliveByTranscript = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
    nowMs: t0 + 660_000,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [{ id: idleConvId, runState: 'RUN_STATE_IDLE', updateTime }],
  });
  assert.equal(aliveByTranscript.dispatched.length, 0);

  // Stale transcript.jsonl past 600s triggers recovery with soft idle wording and no path leakage
  const staleDt = new Date(t0 + 10_000);
  fs.utimesSync(transcriptPath, staleDt, staleDt);
  const softDead = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
    nowMs: t0 + 660_000,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [{ id: idleConvId, runState: 'RUN_STATE_IDLE', updateTime }],
  });
  assert.equal(softDead.dispatched.length, 1);
  assert.equal(softDead.dispatched[0].watchdogReason, 'session_dead');
  const softPrompt = prompts.at(-1) || '';
  assert.match(softPrompt, /上次租约超时\/中断，先检查遗留 worktree 与未提交改动/);
  assert.match(softPrompt, /软空闲超时/);
  assert.doesNotMatch(softPrompt, /会话疑似异常退出/);
  assert.match(softPrompt, /visit=\d+\/\d+/);
  assert.match(softPrompt, /total=\d+\/\d+/);
  assert.equal(softPrompt.includes(os.homedir()), false);

  // Clear #301 local occupancy before testing #302 on the same single-slot Worker-A subscription
  db.releaseOccupancy({ subscriptionId: sub.id, scopeKey, number: 301, slot: 'default' });

  // Issue #302: compound hard state STOPPED_IDLE triggers at 130s with hard termination wording
  const hardConvId = 'conv-e2e-hard-302';
  seedIssueAndActiveLease(db, {
    scopeKey,
    repo: repoCfg.repo,
    subId: sub.id,
    number: 302,
    nonce: 'e2e-n302',
    convId: hardConvId,
    dispatchedAtMs: t0,
  });
  const hardDead = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
    nowMs: t0 + 140_000,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [{ id: hardConvId, runState: 'STOPPED_IDLE', updateTime }],
  });
  assert.equal(hardDead.dispatched.length, 1);
  assert.equal(hardDead.dispatched[0].watchdogReason, 'session_dead');
  const hardPrompt = prompts.at(-1) || '';
  assert.match(hardPrompt, /上次租约超时\/中断，先检查遗留 worktree 与未提交改动/);
  assert.match(hardPrompt, /会话异常终止/);
  assert.doesNotMatch(hardPrompt, /会话疑似异常退出/);
  assert.doesNotMatch(hardPrompt, /软空闲超时/);

  // Clear #302 local occupancy before testing #303 on the same single-slot Worker-A subscription
  db.releaseOccupancy({ subscriptionId: sub.id, scopeKey, number: 302, slot: 'default' });

  // Issue #303: runTickOnce honors cfg.leaseIdleGraceSec = 900
  const tickConvId = 'conv-e2e-tick-303';
  seedIssueAndActiveLease(db, {
    scopeKey,
    repo: repoCfg.repo,
    subId: sub.id,
    number: 303,
    nonce: 'e2e-n303',
    convId: tickConvId,
    dispatchedAtMs: t0,
  });
  const customIdleCfg = { ...cfg, leaseIdleGraceSec: 900 };
  const tickBefore = await runTickOnce(db, customIdleCfg, {
    nowMs: t0 + 660_000,
    execFn,
    skipSync: true,
    includeChannels: false,
    secretsPath,
    hostAdapter,
    localConversations: [{ id: tickConvId, runState: 'RUN_STATE_IDLE', updateTime }],
  });
  assert.equal(tickBefore.dispatchResults.length, 0);
  const tickAfter = await runTickOnce(db, customIdleCfg, {
    nowMs: t0 + 920_000,
    execFn,
    skipSync: true,
    includeChannels: false,
    secretsPath,
    hostAdapter,
    localConversations: [{ id: tickConvId, runState: 'RUN_STATE_IDLE', updateTime }],
  });
  assert.equal(tickAfter.dispatchResults.length, 1);
  assert.equal(tickAfter.dispatchResults[0].number, 303);
  assert.equal(tickAfter.dispatchResults[0].watchdogReason, 'session_dead');
});

test('continuous polling after busy->inactive transition without updateTime honors exact dispatch and transition boundaries', async (t) => {
  const scenarios = [
    {
      name: 'RUN_STATE_IDLE default (600s)',
      issueNumber: 401,
      runState: 'RUN_STATE_IDLE',
      graceMs: 600_000,
      extraCfg: {},
      expectedLabel: /软空闲超时/,
    },
    {
      name: 'STOPPED_IDLE default (120s)',
      issueNumber: 402,
      runState: 'STOPPED_IDLE',
      graceMs: 120_000,
      extraCfg: {},
      expectedLabel: /会话异常终止/,
    },
    {
      name: 'ERROR default (120s)',
      issueNumber: 403,
      runState: 'ERROR',
      graceMs: 120_000,
      extraCfg: {},
      expectedLabel: /会话异常终止/,
    },
    {
      name: 'DONE with leaseIdleGraceSec=900',
      issueNumber: 404,
      runState: 'DONE',
      graceMs: 900_000,
      extraCfg: { leaseIdleGraceSec: 900 },
      expectedLabel: /软空闲超时/,
    },
    {
      name: 'COMPLETED with global leaseLivenessGraceSec=30',
      issueNumber: 405,
      runState: 'COMPLETED',
      graceMs: 30_000,
      extraCfg: { leaseLivenessGraceSec: 30 },
      expectedLabel: /软空闲超时/,
    },
  ];

  for (const sc of scenarios) {
    const { dir, db, secretsPath } = makeTempEnv(t, `gtd-wd-poll-${sc.issueNumber}-`);
    const { cfg, repoCfg, sub, scopeKey } = makeRepoAndCfg({
      dir,
      repo: `acme/poll-${sc.issueNumber}`,
      extraCfg: sc.extraCfg,
    });
    const t0 = Date.parse('2027-01-02T04:00:00.000Z');
    const convId = `conv-poll-${sc.issueNumber}`;
    seedIssueAndActiveLease(db, {
      scopeKey,
      repo: repoCfg.repo,
      subId: sub.id,
      number: sc.issueNumber,
      nonce: `poll-n-${sc.issueNumber}`,
      convId,
      dispatchedAtMs: t0,
      acquiredAtMs: t0 + 5_000,
      expiresAtMs: t0 + 90 * 60_000,
    });
    const prompts = [];
    let convSeq = 0;
    const execFn = async (_bin, args) => {
      if (args[0] === 'new-conversation') {
        convSeq += 1;
        prompts.push(String(args.at(-1) || ''));
        return { stdout: JSON.stringify({ conversationId: `conv-poll-next-${sc.issueNumber}-${convSeq}` }), stderr: '' };
      }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account octocat', stderr: '' };
      return { stdout: JSON.stringify({ login: 'octocat' }), stderr: '' };
    };
    const hostAdapter = createMockHostAdapter({ id: 'antigravity' });

    // 6s: busy
    const busyTick = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 6_000,
      execFn,
      secretsPath,
      hostAdapter,
      localConversations: [{ id: convId, runState: 'RUN_STATE_RUNNING' }],
    });
    assert.equal(busyTick.dispatched.length, 0, `${sc.name}: busy tick must not hand off`);

    // 10s -> (5s + grace - 1ms) -> (5s + grace) -> (10s + grace - 1ms): all MUST stay alive
    const preBoundaryOffsets = [
      10_000,
      Math.min(5_000 + sc.graceMs - 1, 10_000 + sc.graceMs - 1),
      5_000 + sc.graceMs,
      10_000 + sc.graceMs - 1,
    ];
    for (const offset of preBoundaryOffsets) {
      const aliveRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
        nowMs: t0 + offset,
        execFn,
        secretsPath,
        hostAdapter,
        localConversations: [{ id: convId, runState: sc.runState }],
      });
      assert.equal(aliveRes.dispatched.length, 0, `${sc.name}: must stay alive at +${offset}ms`);
    }

    // Exactly at 10s + grace: MUST hand off once
    const handoffRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 10_000 + sc.graceMs,
      execFn,
      secretsPath,
      hostAdapter,
      localConversations: [{ id: convId, runState: sc.runState }],
    });
    assert.equal(handoffRes.dispatched.length, 1, `${sc.name}: must hand off at +${10_000 + sc.graceMs}ms`);
    assert.equal(handoffRes.dispatched[0].watchdogReason, 'session_dead');
    assert.match(prompts.at(-1) || '', sc.expectedLabel);

    // Next poll must NOT hand off a second time
    const repeatRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: t0 + 15_000 + sc.graceMs,
      execFn,
      secretsPath,
      hostAdapter,
      localConversations: [{ id: convId, runState: sc.runState }],
    });
    assert.equal(repeatRes.dispatched.length, 0, `${sc.name}: must hand off only once`);
  }

  // Re-busy reset regression & controls (with updateTime vs never-busy)
  const { dir: rDir, db: rDb, secretsPath: rSecrets } = makeTempEnv(t, 'gtd-wd-rebusy-');
  const { cfg: rCfg, repoCfg: rRepoCfg, sub: rSub, scopeKey: rScopeKey } = makeRepoAndCfg({
    dir: rDir,
    repo: 'acme/rebusy-repo',
  });
  const t0 = Date.parse('2027-01-02T05:00:00.000Z');
  const hostAdapter = createMockHostAdapter({ id: 'antigravity' });
  let rSeq = 0;
  const rExecFn = async (_bin, args) => {
    if (args[0] === 'new-conversation') {
      rSeq += 1;
      return { stdout: JSON.stringify({ conversationId: `conv-rebusy-next-${rSeq}` }), stderr: '' };
    }
    if (args[0] === 'auth') return { stdout: 'Logged in to github.com account octocat', stderr: '' };
    return { stdout: JSON.stringify({ login: 'octocat' }), stderr: '' };
  };

  // Case A: busy(6s) -> idle(10s) -> busy(400s) -> idle(450s) => resets grace to 450s + 600s = 1050s
  seedIssueAndActiveLease(rDb, {
    scopeKey: rScopeKey,
    repo: rRepoCfg.repo,
    subId: rSub.id,
    number: 410,
    nonce: 'rebusy-n1',
    convId: 'conv-rebusy-410',
    dispatchedAtMs: t0,
    acquiredAtMs: t0 + 5_000,
    expiresAtMs: t0 + 90 * 60_000,
  });
  for (const [offset, runState] of [
    [6_000, 'RUN_STATE_RUNNING'],
    [10_000, 'RUN_STATE_IDLE'],
    [300_000, 'RUN_STATE_IDLE'],
    [400_000, 'RUN_STATE_RUNNING'],
    [450_000, 'RUN_STATE_IDLE'],
    [610_000, 'RUN_STATE_IDLE'],
    [1_049_999, 'RUN_STATE_IDLE'],
  ]) {
    const res = await evaluateAndDispatchRepo(rDb, rCfg, rRepoCfg, {
      nowMs: t0 + offset,
      execFn: rExecFn,
      secretsPath: rSecrets,
      hostAdapter,
      localConversations: [{ id: 'conv-rebusy-410', runState }],
    });
    assert.equal(res.dispatched.length, 0, `re-busy sequence must stay alive at +${offset}ms`);
  }
  const rebusyTriggered = await evaluateAndDispatchRepo(rDb, rCfg, rRepoCfg, {
    nowMs: t0 + 1_050_000,
    execFn: rExecFn,
    secretsPath: rSecrets,
    hostAdapter,
    localConversations: [{ id: 'conv-rebusy-410', runState: 'RUN_STATE_IDLE' }],
  });
  assert.equal(rebusyTriggered.dispatched.length, 1);

  rDb.releaseOccupancy({ subscriptionId: rSub.id, scopeKey: rScopeKey, number: 410, slot: 'default' });

  // Case B (control): accurate updateTime at 10s triggers at 610s even after busy(6s)
  seedIssueAndActiveLease(rDb, {
    scopeKey: rScopeKey,
    repo: rRepoCfg.repo,
    subId: rSub.id,
    number: 411,
    nonce: 'rebusy-n2',
    convId: 'conv-update-411',
    dispatchedAtMs: t0,
    acquiredAtMs: t0 + 5_000,
    expiresAtMs: t0 + 90 * 60_000,
  });
  const updateIso = new Date(t0 + 10_000).toISOString();
  for (const [offset, runState, updateTime] of [
    [6_000, 'RUN_STATE_RUNNING', undefined],
    [10_000, 'RUN_STATE_IDLE', updateIso],
    [609_999, 'RUN_STATE_IDLE', updateIso],
  ]) {
    const res = await evaluateAndDispatchRepo(rDb, rCfg, rRepoCfg, {
      nowMs: t0 + offset,
      execFn: rExecFn,
      secretsPath: rSecrets,
      hostAdapter,
      localConversations: [{ id: 'conv-update-411', runState, ...(updateTime ? { updateTime } : {}) }],
    });
    assert.equal(res.dispatched.length, 0);
  }
  const updateTriggered = await evaluateAndDispatchRepo(rDb, rCfg, rRepoCfg, {
    nowMs: t0 + 610_000,
    execFn: rExecFn,
    secretsPath: rSecrets,
    hostAdapter,
    localConversations: [{ id: 'conv-update-411', runState: 'RUN_STATE_IDLE', updateTime: updateIso }],
  });
  assert.equal(updateTriggered.dispatched.length, 1);

  rDb.releaseOccupancy({ subscriptionId: rSub.id, scopeKey: rScopeKey, number: 411, slot: 'default' });

  // Case C (control): never observed busy + no updateTime anchors episodeInactiveAt at dispatchedAt + 600s = 605s, then triggers at +1205s
  seedIssueAndActiveLease(rDb, {
    scopeKey: rScopeKey,
    repo: rRepoCfg.repo,
    subId: rSub.id,
    number: 412,
    nonce: 'rebusy-n3',
    convId: 'conv-neverbusy-412',
    dispatchedAtMs: t0,
    acquiredAtMs: t0 + 5_000,
    expiresAtMs: t0 + 90 * 60_000,
  });
  const neverBusyBefore = await evaluateAndDispatchRepo(rDb, rCfg, rRepoCfg, {
    nowMs: t0 + 604_999,
    execFn: rExecFn,
    secretsPath: rSecrets,
    hostAdapter,
    localConversations: [{ id: 'conv-neverbusy-412', runState: 'RUN_STATE_IDLE' }],
  });
  assert.equal(neverBusyBefore.dispatched.length, 0);
  const neverBusyAnchor = await evaluateAndDispatchRepo(rDb, rCfg, rRepoCfg, {
    nowMs: t0 + 605_000,
    execFn: rExecFn,
    secretsPath: rSecrets,
    hostAdapter,
    localConversations: [{ id: 'conv-neverbusy-412', runState: 'RUN_STATE_IDLE' }],
  });
  assert.equal(neverBusyAnchor.dispatched.length, 0);
  const neverBusyAt = await evaluateAndDispatchRepo(rDb, rCfg, rRepoCfg, {
    nowMs: t0 + 1_205_000,
    execFn: rExecFn,
    secretsPath: rSecrets,
    hostAdapter,
    localConversations: [{ id: 'conv-neverbusy-412', runState: 'RUN_STATE_IDLE' }],
  });
  assert.equal(neverBusyAt.dispatched.length, 1);
});

test('continuous polling after re-busy resists frozen, delayed-stale, and disappearing updateTime across soft and hard states', async (t) => {
  const modes = [
    {
      name: 'RUN_STATE_IDLE',
      runState: 'RUN_STATE_IDLE',
      graceMs: 600_000,
      rebusyOffsetMs: 600_000,
      inactiveOffsetMs: 610_000,
      expectedHandoffMs: 1_210_000,
    },
    {
      name: 'STOPPED_IDLE',
      runState: 'STOPPED_IDLE',
      graceMs: 120_000,
      rebusyOffsetMs: 120_000,
      inactiveOffsetMs: 130_000,
      expectedHandoffMs: 250_000,
    },
  ];

  const sequences = [
    {
      key: 'frozen-old',
      // 1) updateTime frozen at 10s even after session ran again at 600s/120s
      buildSteps: ({ t0, runState, rebusyOffsetMs, inactiveOffsetMs }) => [
        [6_000, 'RUN_STATE_RUNNING', undefined],
        [10_000, runState, new Date(t0 + 10_000).toISOString()],
        [rebusyOffsetMs, 'RUN_STATE_RUNNING', new Date(t0 + 10_000).toISOString()],
        [inactiveOffsetMs, runState, new Date(t0 + 10_000).toISOString()],
        [inactiveOffsetMs + 20_000, runState, new Date(t0 + 10_000).toISOString()],
      ],
      preBoundaryUpdateTime: ({ t0 }) => new Date(t0 + 10_000).toISOString(),
    },
    {
      key: 'missing-then-stale',
      // 2) inactive transition starts with missing updateTime, 20s later returns stale 10s
      buildSteps: ({ t0, runState, rebusyOffsetMs, inactiveOffsetMs }) => [
        [6_000, 'RUN_STATE_RUNNING', undefined],
        [10_000, runState, new Date(t0 + 10_000).toISOString()],
        [rebusyOffsetMs, 'RUN_STATE_RUNNING', undefined],
        [inactiveOffsetMs, runState, undefined],
        [inactiveOffsetMs + 20_000, runState, new Date(t0 + 10_000).toISOString()],
      ],
      preBoundaryUpdateTime: ({ t0 }) => new Date(t0 + 10_000).toISOString(),
    },
    {
      key: 'accurate-then-missing',
      // 3) first inactive poll has accurate updateTime, 20s later updateTime disappears
      buildSteps: ({ t0, runState, rebusyOffsetMs, inactiveOffsetMs }) => [
        [6_000, 'RUN_STATE_RUNNING', undefined],
        [10_000, runState, new Date(t0 + 10_000).toISOString()],
        [rebusyOffsetMs, 'RUN_STATE_RUNNING', new Date(t0 + 10_000).toISOString()],
        [inactiveOffsetMs, runState, new Date(t0 + inactiveOffsetMs).toISOString()],
        [inactiveOffsetMs + 20_000, runState, undefined],
      ],
      preBoundaryUpdateTime: () => undefined,
    },
  ];

  let issueSeq = 700;
  for (const mode of modes) {
    for (const seq of sequences) {
      issueSeq += 1;
      const issueNumber = issueSeq;
      const { dir, db, secretsPath } = makeTempEnv(t, `gtd-wd-seq-${issueNumber}-`);
      const { cfg, repoCfg, sub, scopeKey } = makeRepoAndCfg({
        dir,
        repo: `acme/seq-${issueNumber}`,
      });
      const t0 = Date.parse('2027-01-02T05:30:00.000Z');
      const convId = `conv-seq-${issueNumber}`;
      seedIssueAndActiveLease(db, {
        scopeKey,
        repo: repoCfg.repo,
        subId: sub.id,
        number: issueNumber,
        nonce: `seq-n-${issueNumber}`,
        convId,
        dispatchedAtMs: t0,
        acquiredAtMs: t0 + 5_000,
        expiresAtMs: t0 + 90 * 60_000,
      });
      let nextConvSeq = 0;
      const execFn = async (_bin, args) => {
        if (args[0] === 'new-conversation') {
          nextConvSeq += 1;
          return { stdout: JSON.stringify({ conversationId: `conv-seq-next-${issueNumber}-${nextConvSeq}` }), stderr: '' };
        }
        if (args[0] === 'auth') return { stdout: 'Logged in to github.com account octocat', stderr: '' };
        return { stdout: JSON.stringify({ login: 'octocat' }), stderr: '' };
      };
      const hostAdapter = createMockHostAdapter({ id: 'antigravity' });

      const steps = seq.buildSteps({ t0, ...mode });
      for (const [offset, runState, updateTime] of steps) {
        const res = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
          nowMs: t0 + offset,
          execFn,
          secretsPath,
          hostAdapter,
          localConversations: [{ id: convId, runState, ...(updateTime ? { updateTime } : {}) }],
        });
        assert.equal(
          res.dispatched.length,
          0,
          `${mode.name}/${seq.key}: must NOT hand off at +${offset}ms`
        );
      }

      const tailUpdateTime = seq.preBoundaryUpdateTime({ t0, ...mode });
      const convTail = {
        id: convId,
        runState: mode.runState,
        ...(tailUpdateTime ? { updateTime: tailUpdateTime } : {}),
      };

      // 1ms before boundary -> MUST NOT dispatch
      const beforeRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
        nowMs: t0 + mode.expectedHandoffMs - 1,
        execFn,
        secretsPath,
        hostAdapter,
        localConversations: [convTail],
      });
      assert.equal(
        beforeRes.dispatched.length,
        0,
        `${mode.name}/${seq.key}: must NOT hand off 1ms before boundary (+${mode.expectedHandoffMs - 1}ms)`
      );

      // Exactly at boundary -> MUST dispatch once
      const atRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
        nowMs: t0 + mode.expectedHandoffMs,
        execFn,
        secretsPath,
        hostAdapter,
        localConversations: [convTail],
      });
      assert.equal(
        atRes.dispatched.length,
        1,
        `${mode.name}/${seq.key}: must hand off once at +${mode.expectedHandoffMs}ms`
      );
      assert.equal(atRes.dispatched[0].watchdogReason, 'session_dead');

      // Subsequent poll -> MUST NOT dispatch again
      const afterRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
        nowMs: t0 + mode.expectedHandoffMs + 10_000,
        execFn,
        secretsPath,
        hostAdapter,
        localConversations: [convTail],
      });
      assert.equal(
        afterRes.dispatched.length,
        0,
        `${mode.name}/${seq.key}: must hand off only once`
      );
    }
  }

  // Control: never observed busy with accurate updateTime that later disappears still honors the accurate updateTime
  const { dir: cDir, db: cDb, secretsPath: cSecrets } = makeTempEnv(t, 'gtd-wd-neverbusy-disappear-');
  const { cfg: cCfg, repoCfg: cRepoCfg, sub: cSub, scopeKey: cScopeKey } = makeRepoAndCfg({
    dir: cDir,
    repo: 'acme/neverbusy-disappear',
  });
  const t0 = Date.parse('2027-01-02T05:45:00.000Z');
  seedIssueAndActiveLease(cDb, {
    scopeKey: cScopeKey,
    repo: cRepoCfg.repo,
    subId: cSub.id,
    number: 720,
    nonce: 'nb-disappear-n1',
    convId: 'conv-nb-disappear-720',
    dispatchedAtMs: t0,
    acquiredAtMs: t0 + 5_000,
    expiresAtMs: t0 + 90 * 60_000,
  });
  const cExecFn = async (_bin, args) => {
    if (args[0] === 'new-conversation') {
      return { stdout: JSON.stringify({ conversationId: 'conv-nb-disappear-next' }), stderr: '' };
    }
    if (args[0] === 'auth') return { stdout: 'Logged in to github.com account octocat', stderr: '' };
    return { stdout: JSON.stringify({ login: 'octocat' }), stderr: '' };
  };
  const hostAdapter = createMockHostAdapter({ id: 'antigravity' });
  const accurate10s = new Date(t0 + 10_000).toISOString();
  const c1 = await evaluateAndDispatchRepo(cDb, cCfg, cRepoCfg, {
    nowMs: t0 + 15_000,
    execFn: cExecFn,
    secretsPath: cSecrets,
    hostAdapter,
    localConversations: [{ id: 'conv-nb-disappear-720', runState: 'RUN_STATE_IDLE', updateTime: accurate10s }],
  });
  assert.equal(c1.dispatched.length, 0);
  const c2Before = await evaluateAndDispatchRepo(cDb, cCfg, cRepoCfg, {
    nowMs: t0 + 609_999,
    execFn: cExecFn,
    secretsPath: cSecrets,
    hostAdapter,
    localConversations: [{ id: 'conv-nb-disappear-720', runState: 'RUN_STATE_IDLE' }],
  });
  assert.equal(c2Before.dispatched.length, 0);
  const c2At = await evaluateAndDispatchRepo(cDb, cCfg, cRepoCfg, {
    nowMs: t0 + 610_000,
    execFn: cExecFn,
    secretsPath: cSecrets,
    hostAdapter,
    localConversations: [{ id: 'conv-nb-disappear-720', runState: 'RUN_STATE_IDLE' }],
  });
  assert.equal(c2At.dispatched.length, 1);
});

test('antigravity probe rejects symlinked session directory and intermediate subdirectories via evaluateAndDispatchRepo', async (t) => {
  const { dir, db, secretsPath } = makeTempEnv(t, 'gtd-wd-dirlink-');
  const { cfg, repoCfg, sub, scopeKey } = makeRepoAndCfg({ dir, repo: 'acme/symlink-dir-repo' });
  const t0 = Date.parse('2027-01-02T06:00:00.000Z');
  const nowMs = t0 + 790_000;
  const updateTime = new Date(t0).toISOString();
  const hostAdapter = createMockHostAdapter({ id: 'antigravity' });

  // Active other session updated 10s ago
  const otherConvId = 'conv-other-active-session';
  writeAntigravityTranscript(otherConvId, nowMs - 10_000);
  const otherBrainConvDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', otherConvId);

  let seq = 0;
  const execFn = async (_bin, args) => {
    if (args[0] === 'new-conversation') {
      seq += 1;
      return { stdout: JSON.stringify({ conversationId: `conv-dirlink-next-${seq}` }), stderr: '' };
    }
    if (args[0] === 'auth') return { stdout: 'Logged in to github.com account octocat', stderr: '' };
    return { stdout: JSON.stringify({ login: 'octocat' }), stderr: '' };
  };

  // 1) Session root dir itself is a symlink to another active session dir -> MUST be ignored and hand off
  const rootSymlinkConvId = 'conv-root-dir-symlink';
  const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.symlinkSync(otherBrainConvDir, path.join(brainDir, rootSymlinkConvId));
  seedIssueAndActiveLease(db, {
    scopeKey,
    repo: repoCfg.repo,
    subId: sub.id,
    number: 501,
    nonce: 'dirlink-n1',
    convId: rootSymlinkConvId,
    dispatchedAtMs: t0,
  });
  const rootSymlinkRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
    nowMs,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [{ id: rootSymlinkConvId, runState: 'RUN_STATE_IDLE', updateTime }],
  });
  assert.equal(rootSymlinkRes.dispatched.length, 1);
  assert.equal(rootSymlinkRes.dispatched[0].watchdogReason, 'session_dead');
  db.releaseOccupancy({ subscriptionId: sub.id, scopeKey, number: 501, slot: 'default' });

  // 2) .system_generated dir is a symlink -> MUST be ignored and hand off
  const sysGenSymlinkConvId = 'conv-sysgen-dir-symlink';
  const sysGenParent = path.join(brainDir, sysGenSymlinkConvId);
  fs.mkdirSync(sysGenParent, { recursive: true });
  fs.symlinkSync(path.join(otherBrainConvDir, '.system_generated'), path.join(sysGenParent, '.system_generated'));
  seedIssueAndActiveLease(db, {
    scopeKey,
    repo: repoCfg.repo,
    subId: sub.id,
    number: 502,
    nonce: 'dirlink-n2',
    convId: sysGenSymlinkConvId,
    dispatchedAtMs: t0,
  });
  const sysGenSymlinkRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
    nowMs,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [{ id: sysGenSymlinkConvId, runState: 'RUN_STATE_IDLE', updateTime }],
  });
  assert.equal(sysGenSymlinkRes.dispatched.length, 1);
  db.releaseOccupancy({ subscriptionId: sub.id, scopeKey, number: 502, slot: 'default' });

  // 3) logs dir is a symlink -> MUST be ignored and hand off
  const logsSymlinkConvId = 'conv-logs-dir-symlink';
  const logsParent = path.join(brainDir, logsSymlinkConvId, '.system_generated');
  fs.mkdirSync(logsParent, { recursive: true });
  fs.symlinkSync(path.join(otherBrainConvDir, '.system_generated', 'logs'), path.join(logsParent, 'logs'));
  seedIssueAndActiveLease(db, {
    scopeKey,
    repo: repoCfg.repo,
    subId: sub.id,
    number: 503,
    nonce: 'dirlink-n3',
    convId: logsSymlinkConvId,
    dispatchedAtMs: t0,
  });
  const logsSymlinkRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
    nowMs,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [{ id: logsSymlinkConvId, runState: 'RUN_STATE_IDLE', updateTime }],
  });
  assert.equal(logsSymlinkRes.dispatched.length, 1);
  db.releaseOccupancy({ subscriptionId: sub.id, scopeKey, number: 503, slot: 'default' });

  // 4) Control: real session dir + real fresh transcript keeps session alive; Codex host still ignores it
  seedIssueAndActiveLease(db, {
    scopeKey,
    repo: repoCfg.repo,
    subId: sub.id,
    number: 504,
    nonce: 'dirlink-n4',
    convId: otherConvId,
    dispatchedAtMs: t0,
  });
  const realAliveRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
    nowMs,
    execFn,
    secretsPath,
    hostAdapter,
    localConversations: [{ id: otherConvId, runState: 'RUN_STATE_IDLE', updateTime }],
  });
  assert.equal(realAliveRes.dispatched.length, 0);
  const codexRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
    nowMs,
    execFn,
    secretsPath,
    hostAdapter: createMockHostAdapter({ id: 'codex' }),
    localConversations: [{ id: otherConvId, runState: 'RUN_STATE_IDLE', updateTime }],
  });
  assert.equal(codexRes.dispatched.length, 1);
});

test('recovery summary and final new-conversation prompt omit or redact invalid path-like conversation IDs', async (t) => {
  const { buildWatchdogRecoverySummary } = await loadWatchdogLiveness();
  const { dir, db, secretsPath } = makeTempEnv(t, 'gtd-wd-redact-');
  const { cfg, repoCfg, sub, scopeKey } = makeRepoAndCfg({ dir, repo: 'acme/redact-repo' });
  const t0 = Date.parse('2027-01-02T07:00:00.000Z');
  const syntheticSegment = 'synthetic-secret-segment-466';
  const invalidAbsConvId = path.join(dir, syntheticSegment, 'conv-abs-leak-check');

  // Unit assertion on buildWatchdogRecoverySummary
  const summaryText = buildWatchdogRecoverySummary({
    reason: 'session_dead',
    lease: { expiresAt: new Date(t0 + 90 * 60_000).toISOString() },
    conv: { id: invalidAbsConvId, runState: 'RUN_STATE_IDLE' },
    unit: 'Worker-A',
    slot: 'default',
    nonce: 'redact-u1',
    attempt: 1,
    maxRetries: 2,
    totalWatchdogRetries: 1,
    maxTotalWatchdogRetries: 6,
  });
  assert.equal(summaryText.startsWith(EXPECTED_SUMMARY_PREFIX), true);
  assert.equal(/软空闲超时/.test(summaryText), true);
  assert.equal(/visit=1\/2/.test(summaryText), true);
  assert.equal(/total=2\/6/.test(summaryText), true);
  assert.equal(summaryText.includes(invalidAbsConvId), false);
  assert.equal(summaryText.includes(dir), false);
  assert.equal(summaryText.includes(syntheticSegment), false);
  assert.equal(summaryText.includes('conv-abs-leak-check'), false);

  // E2E assertion on final new-conversation prompt emitted by evaluateAndDispatchRepo
  seedIssueAndActiveLease(db, {
    scopeKey,
    repo: repoCfg.repo,
    subId: sub.id,
    number: 601,
    nonce: 'redact-e2e-1',
    convId: invalidAbsConvId,
    dispatchedAtMs: t0,
  });
  const prompts = [];
  const execFn = async (_bin, args) => {
    if (args[0] === 'new-conversation') {
      prompts.push(String(args.at(-1) || ''));
      return { stdout: JSON.stringify({ conversationId: 'conv-redact-next-1' }), stderr: '' };
    }
    if (args[0] === 'auth') return { stdout: 'Logged in to github.com account octocat', stderr: '' };
    return { stdout: JSON.stringify({ login: 'octocat' }), stderr: '' };
  };
  const res = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
    nowMs: t0 + 700_000,
    execFn,
    secretsPath,
    hostAdapter: createMockHostAdapter({ id: 'antigravity' }),
    localConversations: [{ id: invalidAbsConvId, runState: 'RUN_STATE_IDLE', updateTime: new Date(t0 + 10_000).toISOString() }],
  });
  assert.equal(res.dispatched.length, 1);
  assert.equal(res.dispatched[0].watchdogReason, 'session_dead');
  const finalPrompt = prompts.at(-1) || '';
  assert.equal(finalPrompt.includes(EXPECTED_SUMMARY_PREFIX), true);
  assert.equal(/软空闲超时/.test(finalPrompt), true);
  assert.equal(/visit=\d+\/\d+/.test(finalPrompt), true);
  assert.equal(/total=\d+\/\d+/.test(finalPrompt), true);
  assert.equal(finalPrompt.includes(invalidAbsConvId), false);
  assert.equal(finalPrompt.includes(dir), false);
  assert.equal(finalPrompt.includes(syntheticSegment), false);
  assert.equal(finalPrompt.includes('conv-abs-leak-check'), false);
});

test('structure and size caps: watchdog-liveness extracted, orchestrator <= 3510, watchdog-liveness <= 800, agent-state <= 1000', () => {
  const orchPath = path.join(PROJECT_ROOT, 'src/shared/orchestrator.mjs');
  const livenessPath = path.join(PROJECT_ROOT, 'src/shared/watchdog-liveness.mjs');
  const agentStatePath = path.join(PROJECT_ROOT, 'src/shared/agent-state.mjs');

  assert.equal(fs.existsSync(livenessPath), true, 'Expected src/shared/watchdog-liveness.mjs to exist');

  const orchSource = fs.readFileSync(orchPath, 'utf8');
  const livenessSource = fs.readFileSync(livenessPath, 'utf8');
  const agentStateSource = fs.readFileSync(agentStatePath, 'utf8');

  assert.ok(countFileLines(orchSource) <= 3510, `orchestrator.mjs exceeded 3510 lines: ${countFileLines(orchSource)}`);
  assert.ok(countFileLines(livenessSource) <= 800, `watchdog-liveness.mjs exceeded 800 lines: ${countFileLines(livenessSource)}`);
  assert.ok(countFileLines(agentStateSource) <= 1000, `agent-state.mjs exceeded 1000 lines: ${countFileLines(agentStateSource)}`);

  assert.match(orchSource, /from '\.\/watchdog-liveness\.mjs'/);
  for (const fnName of [
    'isOwnLeaseEvent',
    'hasProgressSinceDispatch',
    'pruneLivenessObservations',
    'detectStalledActiveLeasesForItem',
  ]) {
    assert.doesNotMatch(
      orchSource,
      new RegExp(`function\\s+${fnName}\\s*\\(`),
      `Expected ${fnName} to be extracted out of src/shared/orchestrator.mjs`
    );
  }
  assert.match(
    orchSource,
    /function\s+buildPromptWithWatchdogNotice\s*\(/,
    'buildPromptWithWatchdogNotice must remain in src/shared/orchestrator.mjs'
  );
});
