import assert from 'node:assert/strict';
import test from 'node:test';
import { registerSidecarActions } from '../src/server/actions/sidecar.mjs';
import { saveConfig } from '../src/shared/config.mjs';
import { closeSharedDb, DispatchDb } from '../src/shared/db.mjs';
import { cleanupFinishedEphemeralSessions } from '../src/shared/ephemeral-cleanup.mjs';
import { opCleanupSessions } from '../src/shared/operations/session.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';
import {
  HEAD_SHA_1,
  HEAD_SHA_2,
  RAW_CHALLENGER_CONV,
  RAW_TOKEN_SENTINEL,
  SCOPE_ALPHA,
  assertSanitized,
  loadStateModule,
  makeCfg,
  makeChallengerMarker,
  makeDbEnv,
  makeFakeStateRuntime,
  makeGhExec,
  makeSpyAdapter,
  readReceipts,
  readRoundEntries,
  seedComment,
  seedIssue,
  seedPr,
} from './helpers/ephemeral-specialist-fixtures.mjs';

installHostEnvIsolationHooks(test);

function seedDispatchRow(db, { eventKey, scopeKey, repo, subscriptionId, unit, number, conversationId, updatedAtMs }) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId,
    scopeKey,
    repo,
    number,
    unit,
    slot: 'default',
    routeMode: 'ephemeral',
    nowMs: updatedAtMs,
  });
  db.updateDispatchStatus(eventKey, 'sent', { targetConversationId: conversationId }, updatedAtMs);
}

test('recovery 1: 5-scope scannable orphans survive 2000-cap across global/CLI/UI and reject 2001st before createSession', async (t) => {
  const stateMod = await loadStateModule();
  const { dir, db, dbPath, cfgPath } = makeDbEnv(t, 'gtd-ephem-5scope-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  closeSharedDb();
  t.after(() => {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const t0 = 1_700_800_000_000;
  const cfg = makeCfg({ includeChallenger: true });
  cfg.ephemeralSessionCleanup = 'delete';
  cfg.ephemeralSessionCleanupUpdatedAt = t0 - 120_000;
  const scopes = [
    { scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', count: 1 },
    { scopeKey: 'github.com|default|acme/beta', repo: 'acme/beta', count: 500 },
    { scopeKey: 'github.com|default|acme/gamma', repo: 'acme/gamma', count: 500 },
    { scopeKey: 'github.com|default|acme/delta', repo: 'acme/delta', count: 500 },
    { scopeKey: 'github.com|default|acme/epsilon', repo: 'acme/epsilon', count: 499 },
  ];
  for (const sc of scopes.slice(1)) {
    cfg.repos.push({ id: `repo:${sc.scopeKey}`, scopeKey: sc.scopeKey, repo: sc.repo, alias: sc.repo.split('/')[1], enabled: true });
  }
  saveConfig(cfg, cfgPath);

  const sessionsMap = {};
  let seq = 0;
  for (const sc of scopes) {
    for (let i = 0; i < sc.count; i += 1) {
      seq += 1;
      const ts = sc.scopeKey === SCOPE_ALPHA ? t0 - 50_000 : t0 - 40_000 + seq;
      const sid = sc.scopeKey === SCOPE_ALPHA ? 'conv-scope1-chal-orphan' : `conv-sc-${seq}`;
      seedDispatchRow(db, {
        eventKey: `ev-sc-${seq}`,
        scopeKey: sc.scopeKey,
        repo: sc.repo,
        subscriptionId: `sub:${sc.repo.replace('/', '__')}:deleted-challenger`,
        unit: 'Challenger',
        number: 500 + i,
        conversationId: sid,
        updatedAtMs: ts,
      });
      sessionsMap[sid] = {
        subscriptionId: `sub:${sc.repo.replace('/', '__')}:deleted-challenger`,
        cleanupPolicy: 'archive',
        scopeKey: sc.scopeKey,
        number: 500 + i,
        createdAtMs: ts,
      };
    }
  }
  db.setKv('ephemeral_specialist_sessions', sessionsMap, t0 - 5_000);

  // Closed orphan issue + positive normal Worker issue in scope 1 (after cutoff)
  seedIssue(db, { number: 500, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
  seedIssue(db, { number: 501, state: 'closed', labels: [], stage: '', updatedAtMs: t0 - 10_000 });
  seedDispatchRow(db, {
    eventKey: 'ev-worker-pos-1',
    scopeKey: SCOPE_ALPHA,
    repo: 'acme/alpha',
    subscriptionId: 'sub:acme__alpha:worker',
    unit: 'Worker',
    number: 501,
    conversationId: 'conv-scope1-worker-ok',
    updatedAtMs: t0 - 15_000,
  });

  // Direct 2001st write must be rejected without evicting scope 1 orphan
  assert.equal(
    stateMod.recordSpecialistSessionOwnership(db, {
      sessionId: 'conv-direct-2001',
      subscriptionId: 'sub:acme__alpha:challenger',
      scopeKey: SCOPE_ALPHA,
      number: 999,
    }, t0),
    null
  );
  assert.equal(stateMod.isDeleteForbiddenForSession(db, cfg, 'conv-scope1-chal-orphan'), true);

  // Runner must reject 2001st BEFORE createSession and fail open to Judge
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
  seedPr(db, { number: 201, issueNumber: 101, updatedAtMs: t0 });
  const runnerSpy = makeSpyAdapter();
  const execFn = makeGhExec({ openPrs: [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 }] });
  const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: runnerSpy.adapter });
  assert.equal(runnerSpy.createCalls.length, 0);
  assert.equal(tick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), true);
  assert.equal(readReceipts(db).some((r) => r.errorCode === 'session_capacity_exhausted'), true);

  // Path 1: Global cleanup by scopeKey
  const gSpy = makeSpyAdapter();
  await cleanupFinishedEphemeralSessions(db, cfg, { scopeKey: SCOPE_ALPHA, nowMs: t0 + 1000, hostAdapter: gSpy.adapter });
  assert.equal(gSpy.deleteCalls.some((c) => c.sessionId === 'conv-scope1-chal-orphan'), false);
  assert.equal(gSpy.archiveCalls.some((c) => c.sessionId === 'conv-scope1-chal-orphan'), true);
  assert.equal(gSpy.deleteCalls.some((c) => c.sessionId === 'conv-scope1-worker-ok'), true);

  // Path 2: CLI cleanup by repo
  const cSpy = makeSpyAdapter();
  await opCleanupSessions(db, cfg, { repo: 'acme/alpha', mode: 'delete', dryRun: false, hostAdapter: cSpy.adapter, nowMs: t0 + 2000 });
  assert.equal(cSpy.deleteCalls.some((c) => c.sessionId === 'conv-scope1-chal-orphan'), false);
  assert.equal(cSpy.deleteCalls.some((c) => c.sessionId === 'conv-scope1-worker-ok'), true);

  // Path 3: UI cleanup by scopeKey
  db.setKv('ephemeral_session_cleanups', {}, t0 + 3000);
  const uSpy = makeSpyAdapter();
  const handlers = new Map();
  registerSidecarActions((name, _def, handler) => handlers.set(name, handler), {
    hostAdapter: uSpy.adapter,
    sidecarWatch: { check: async () => {} },
    startManagedSidecar: async () => {},
    stateRuntime: makeFakeStateRuntime(uSpy.adapter),
  });
  const shared = new DispatchDb(dbPath);
  shared.close();
  await handlers.get('ui_cleanup_ephemeral_sessions')({ scopeKey: SCOPE_ALPHA, mode: 'delete', dryRun: false }, {});
  assert.equal(uSpy.deleteCalls.some((c) => c.sessionId === 'conv-scope1-chal-orphan'), false);
  assert.equal(uSpy.deleteCalls.some((c) => c.sessionId === 'conv-scope1-worker-ok'), true);
});

test('recovery 2: 500 live in_flight rounds reject 501st without dropping active claims, while completed rounds remain evictable', async (t) => {
  const stateMod = await loadStateModule();
  const { db } = makeDbEnv(t, 'gtd-ephem-500rounds-');
  const cfg = makeCfg();
  const t0 = 1_700_810_000_000;

  const rounds = {};
  for (let i = 0; i < 500; i += 1) {
    const sk = i < 250 ? SCOPE_ALPHA : 'github.com|default|acme/beta';
    rounds[`${sk}|${1000 + i}|sub:acme__alpha:challenger|${HEAD_SHA_1}`] = {
      claimId: `claim-${i}`,
      scopeKey: sk,
      issueNumber: 1000 + i,
      subscriptionId: 'sub:acme__alpha:challenger',
      headSha: HEAD_SHA_1,
      status: 'in_flight',
      sessionId: `conv-live-${i}`,
      round: 1,
      maxRounds: 2,
      deadlineMs: t0 + 600_000,
      createdAtMs: t0 - 10_000 + i,
      updatedAtMs: t0 - 10_000 + i,
    };
  }
  db.setKv('ephemeral_specialist_rounds', rounds, t0);
  seedIssue(db, { number: 1000, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
  seedIssue(db, { number: 2001, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
  const execFn = makeGhExec({
    openPrs: [
      { number: 3000, state: 'OPEN', body: 'Closes #1000', headRefOid: HEAD_SHA_1 },
      { number: 3001, state: 'OPEN', body: 'Closes #2001', headRefOid: HEAD_SHA_1 },
    ],
  });
  const spy = makeSpyAdapter();
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
  assert.equal(spy.createCalls.length, 0);
  assert.equal(new Set(stateMod.collectActiveSpecialistSessionIds(db, cfg, t0)).has('conv-live-0'), true);
  assert.equal(readReceipts(db).some((r) => r.errorCode === 'round_capacity_exhausted'), true);

  // When one entry is reclaimable (completed), 501st evicts it and spawns
  rounds[`${SCOPE_ALPHA}|1000|sub:acme__alpha:challenger|${HEAD_SHA_1}`].status = 'completed';
  db.setKv('ephemeral_specialist_rounds', rounds, t0 + 1000);
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 2000, execFn, hostAdapter: spy.adapter });
  assert.equal(spy.createCalls.length, 1);
  assert.equal(readRoundEntries(db).some((r) => r.issueNumber === 2001 && r.status === 'in_flight'), true);
});

test('recovery 3 & 4: late hung r1 createSession and stale r1 circuit-break archiveSession keep r2 Judge deferred with zero stale side effects', async (t) => {
  const t0 = 1_700_820_000_000;
  // Finding 3: late hung r1 createSession resolves after r2 is in_flight -> old tick must NOT dispatch Judge
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-latetick-');
    const cfg = makeCfg();
    let releaseR1;
    const r1Gate = new Promise((resolve) => {
      releaseR1 = resolve;
    });
    const spy = makeSpyAdapter({
      createSessionImpl: async (_opts, n) => {
        if (n === 1) {
          await r1Gate;
          return { sessionId: 'conv-r1-hung-tick1', stdout: '' };
        }
        return { sessionId: 'conv-r2-active', stdout: '' };
      },
    });
    seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r1', updatedAtMs: t0 });
    const execFn = makeGhExec({ openPrs: [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 }] });

    const tick1Promise = evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    await new Promise((r) => setTimeout(r, 20));
    seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 2_000 });
    const tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 3_000, execFn, hostAdapter: spy.adapter });
    assert.equal(tick2.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);

    releaseR1();
    const tick1 = await tick1Promise;
    assert.equal(tick1.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false, 'old tick must still defer Judge when r2 is in_flight');
    assert.equal(spy.archiveCalls.some((c) => c.sessionId === 'conv-r1-hung-tick1'), true);
  }

  // Finding 4: stale r1 circuit-break archiveSession resolves after r2 spawned -> zero labels/comments/circuit_broken
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-stalecb-');
    const cfg = makeCfg({ challengerOpts: { maxRounds: 1 } });
    const labelCalls = [];
    const commentCalls = [];
    let releaseArchive;
    const archiveGate = new Promise((resolve) => {
      releaseArchive = resolve;
    });
    const spy = makeSpyAdapter({
      archiveSessionImpl: async (opts) => {
        if (opts.sessionId === RAW_CHALLENGER_CONV) await archiveGate;
        return { ok: true, status: 'archived' };
      },
    });
    const execFn = makeGhExec({
      openPrs: [{ number: 202, state: 'OPEN', body: 'Closes #102', headRefOid: HEAD_SHA_1 }],
      labelCalls,
      commentCalls,
    });
    seedIssue(db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r1', updatedAtMs: t0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    seedComment(db, {
      issueNumber: 102,
      eventUid: 'comment:r1-cb',
      body: makeChallengerMarker({ verdict: 'challenge', issue: 102, commit: HEAD_SHA_1, round: 1, maxRounds: 1 }),
      createdAtMs: t0 + 1_000,
    });

    const staleCbPromise = evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 2_000, execFn, hostAdapter: spy.adapter });
    await new Promise((r) => setTimeout(r, 20));
    seedIssue(db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 4_000 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5_000, execFn, hostAdapter: spy.adapter });

    releaseArchive();
    const staleCbTick = await staleCbPromise;
    assert.equal(labelCalls.length, 0, 'stale circuit-break must NOT mutate labels');
    assert.equal(commentCalls.length, 0, 'stale circuit-break must NOT post comment');
    assert.equal(readReceipts(db).some((r) => r.status === 'circuit_broken'), false);
    assert.equal(staleCbTick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);
    assert.equal(readRoundEntries(db).some((r) => r.specRev === 'r2' && r.status === 'in_flight'), true);
  }
});

test('recovery 5: crashed circuit_break_pending recovers after DB reopen (1h/24h) and verifies remote idempotency', async (t) => {
  const t0 = 1_700_830_000_000;
  // Part A: Crash before remote calls with non-empty escalationToken, reopen DB after 1h & 24h
  for (const delayMs of [60 * 60_000, 24 * 60 * 60_000]) {
    const { db, dbPath } = makeDbEnv(t, 'gtd-ephem-crashcb-');
    const cfg = makeCfg({ challengerOpts: { maxRounds: 1 } });
    const labelCalls = [];
    const commentCalls = [];
    const spy = makeSpyAdapter();
    const execFn = makeGhExec({
      openPrs: [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 }],
      labelCalls,
      commentCalls,
    });
    seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
    db.setKv(
      'ephemeral_specialist_rounds',
      {
        [`${SCOPE_ALPHA}|101|sub:acme__alpha:challenger|${HEAD_SHA_1}`]: {
          claimId: 'claim-crash-1',
          scopeKey: SCOPE_ALPHA,
          issueNumber: 101,
          subscriptionId: 'sub:acme__alpha:challenger',
          headSha: HEAD_SHA_1,
          status: 'circuit_break_pending',
          sessionId: RAW_CHALLENGER_CONV,
          round: 1,
          maxRounds: 1,
          specRev: 'r1',
          circuitBroken: true,
          inHumanGate: false,
          labelsTransitioned: false,
          commentPosted: false,
          sessionCleaned: false,
          escalationToken: 'stuck-token-from-crash',
          summary: 'crashed mid-escalation',
          createdAtMs: t0,
          updatedAtMs: t0,
        },
      },
      t0
    );
    db.close();

    const reopened = new DispatchDb(dbPath);
    t.after(() => reopened.close());
    const tick = await evaluateAndDispatchRepo(reopened, cfg, cfg.repos[0], {
      nowMs: t0 + delayMs,
      execFn,
      hostAdapter: spy.adapter,
    });
    assert.equal(labelCalls.some((c) => c.method === 'POST'), true);
    assert.equal(commentCalls.length, 1);
    assert.equal(readReceipts(reopened).some((r) => r.status === 'circuit_broken'), true);
    assert.equal(tick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);
  }

  // Part B: Crash after remote archive/labels/comment succeeded before local KV update -> zero duplicate remote calls
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-idemp-');
    const cfg = makeCfg({ challengerOpts: { maxRounds: 1 } });
    const labelCalls = [];
    const commentCalls = [];
    const spy = makeSpyAdapter();
    spy.adapter.getSessionStatus = async () => ({ ok: true, status: 'archived', archived: true });
    const existingBody = `<!-- factory:challenger-circuit-break ${JSON.stringify({ issue: 102, round: 1, commit: HEAD_SHA_1 })} -->\n【Challenger 熔断转交人工】#102`;
    const baseExec = makeGhExec({
      openPrs: [{ number: 202, state: 'OPEN', body: 'Closes #102', headRefOid: HEAD_SHA_1 }],
      labelCalls,
      commentCalls,
      issueComments: [{ id: 1, body: existingBody }],
    });
    const execFn = async (bin, args = []) => {
      if (args[0] === 'api' && args.join(' ').includes('/issues/102/labels') && !args.includes('POST')) {
        return { stdout: JSON.stringify([{ name: 'stage:human-gate' }]), stderr: '' };
      }
      return baseExec(bin, args);
    };
    seedIssue(db, { number: 102, labels: ['stage:human-gate'], stage: 'stage:human-gate', updatedAtMs: t0 });
    db.setKv(
      'ephemeral_specialist_rounds',
      {
        [`${SCOPE_ALPHA}|102|sub:acme__alpha:challenger|${HEAD_SHA_1}`]: {
          claimId: 'claim-crash-2',
          scopeKey: SCOPE_ALPHA,
          issueNumber: 102,
          subscriptionId: 'sub:acme__alpha:challenger',
          headSha: HEAD_SHA_1,
          status: 'circuit_break_pending',
          sessionId: RAW_CHALLENGER_CONV,
          round: 1,
          maxRounds: 1,
          specRev: 'r1',
          circuitBroken: true,
          inHumanGate: false,
          labelsTransitioned: false,
          commentPosted: false,
          sessionCleaned: false,
          escalationToken: 'stuck-token-remote-done',
          escalationLeaseExpiresAtMs: t0 + 120_000,
          createdAtMs: t0,
          updatedAtMs: t0,
        },
      },
      t0
    );
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 60 * 60_000, execFn, hostAdapter: spy.adapter });
    assert.equal(spy.archiveCalls.length, 0, 'must not re-archive already archived session');
    assert.equal(labelCalls.length, 0, 'must not re-post/delete already transitioned remote labels');
    assert.equal(commentCalls.length, 0, 'must not re-post existing circuit-break comment');
    assert.equal(readReceipts(db).some((r) => r.status === 'circuit_broken'), true);
  }
});

test('recovery 6, 7, 8: external human-gate reset, post-deadline marker rejection, and stale/reset archive_failed receipts', async (t) => {
  const t0 = 1_700_840_000_000;

  // Finding 6: external human-gate entry (only stage:human-gate) after round 1 challenge resets to round 1 on exit
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-exthg-');
    const cfg = makeCfg({ challengerOpts: { maxRounds: 2 } });
    const headByPr = { 201: HEAD_SHA_1 };
    const spy = makeSpyAdapter();
    const execFn = makeGhExec({
      openPrs: [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 }],
      headShaByPr: headByPr,
    });
    seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    seedComment(db, {
      issueNumber: 101,
      eventUid: 'comment:hg-r1',
      body: makeChallengerMarker({ verdict: 'challenge', issue: 101, commit: HEAD_SHA_1, round: 1, maxRounds: 2 }),
      createdAtMs: t0 + 1_000,
    });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 2_000, execFn, hostAdapter: spy.adapter });

    // External transition to pure stage:human-gate, then exit to stage:judge with new HEAD
    seedIssue(db, { number: 101, labels: ['stage:human-gate'], stage: 'stage:human-gate', updatedAtMs: t0 + 4_000 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5_000, execFn, hostAdapter: spy.adapter });
    headByPr[201] = HEAD_SHA_2;
    seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 + 6_000 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 7_000, execFn, hostAdapter: spy.adapter });
    assert.equal(spy.createCalls.length, 2);
    assert.match(spy.createCalls[1].prompt, /Round: 1\/2/);
    assert.equal(readRoundEntries(db).find((r) => r.headSha === HEAD_SHA_2)?.round, 1);
  }

  // Finding 7: comment created after deadlineMs must be rejected and released as timed_out
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-postdl-');
    const cfg = makeCfg({ challengerOpts: { maxRounds: 1 } });
    const labelCalls = [];
    const commentCalls = [];
    const spy = makeSpyAdapter();
    const execFn = makeGhExec({
      openPrs: [{ number: 202, state: 'OPEN', body: 'Closes #102', headRefOid: HEAD_SHA_1 }],
      labelCalls,
      commentCalls,
    });
    seedIssue(db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    const deadline = Number(readRoundEntries(db)[0].deadlineMs);
    seedComment(db, {
      issueNumber: 102,
      eventUid: 'comment:late-after-dl',
      body: makeChallengerMarker({ verdict: 'challenge', issue: 102, commit: HEAD_SHA_1, round: 1, maxRounds: 1 }),
      createdAtMs: deadline + 3_000,
    });
    const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: deadline + 4_000, execFn, hostAdapter: spy.adapter });
    assert.equal(labelCalls.length, 0);
    assert.equal(commentCalls.length, 0);
    assert.equal(readRoundEntries(db)[0].status, 'timed_out');
    assert.equal(readReceipts(db).some((r) => r.status === 'timed_out'), true);
    assert.equal(readReceipts(db).some((r) => r.status === 'circuit_broken'), false);
    assert.equal(tick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), true);
  }

  // Finding 8: stale/reset archiveSession failure records sanitized archive_failed while keeping no_linked_pr & fail-open
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-stalearch-');
    const cfg = makeCfg();
    const openPrs = [{ number: 203, state: 'OPEN', body: 'Closes #103', headRefOid: HEAD_SHA_1 }];
    const spy = makeSpyAdapter({
      archiveSessionImpl: async (opts) => ({
        ok: false,
        status: 'error',
        error: `archive failed for ${opts.sessionId} token=${RAW_TOKEN_SENTINEL}`,
      }),
    });
    const execFn = makeGhExec({ openPrs });
    seedIssue(db, { number: 103, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r1', updatedAtMs: t0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });

    openPrs.length = 0;
    const tickClose = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 2_000, execFn, hostAdapter: spy.adapter });
    assert.equal(tickClose.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), true);
    const receiptsClose = readReceipts(db);
    assert.equal(receiptsClose.some((r) => r.status === 'no_linked_pr' && r.cleanupStatus === 'archive_failed'), true);
    assert.equal(receiptsClose.some((r) => r.errorCode === 'archive_failed'), true);
    assertSanitized(receiptsClose, [RAW_CHALLENGER_CONV, RAW_TOKEN_SENTINEL]);

    // Also on Spec-Rev reset archive failure
    openPrs.push({ number: 204, state: 'OPEN', body: 'Closes #104', headRefOid: HEAD_SHA_1 });
    seedIssue(db, { number: 104, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r1', updatedAtMs: t0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 4_000, execFn, hostAdapter: spy.adapter });
    seedIssue(db, { number: 104, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 6_000 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 7_000, execFn, hostAdapter: spy.adapter });
    const receiptsReset = readReceipts(db);
    assert.equal(receiptsReset.filter((r) => r.issueNumber === 104 && r.errorCode === 'archive_failed').length >= 1, true);
    assertSanitized(receiptsReset, [RAW_CHALLENGER_CONV, `${RAW_CHALLENGER_CONV}-2`, RAW_TOKEN_SENTINEL]);
  }
});
