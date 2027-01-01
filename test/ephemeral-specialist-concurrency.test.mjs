import assert from 'node:assert/strict';
import test from 'node:test';
import { syncItemDetails } from '../src/shared/github-sync.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';
import {
  HEAD_SHA_1,
  HEAD_SHA_2,
  RAW_CHALLENGER_CONV,
  RAW_JUDGE_CONV,
  SCOPE_ALPHA,
  makeCfg,
  makeChallengerMarker,
  makeDbEnv,
  makeGhExec,
  makeSpyAdapter,
  readReceipts,
  readRoundEntries,
  seedComment,
  seedIssue,
} from './helpers/ephemeral-specialist-fixtures.mjs';

installHostEnvIsolationHooks(test);

function countJudgeSends(spy, issueNumber) {
  return spy.sendCalls.filter(
    (c) => c.sessionId === RAW_JUDGE_CONV && String(c.prompt || '').includes(`num: ${issueNumber} `)
  ).length;
}

function makeHoldablePrExec(baseExec) {
  let holdNextPr = false;
  let holdEnteredResolve = null;
  let holdGateResolve = null;
  const armPrHold = () => {
    holdNextPr = true;
    const entered = new Promise((resolve) => {
      holdEnteredResolve = resolve;
    });
    const gate = new Promise((resolve) => {
      holdGateResolve = resolve;
    });
    return { entered, release: () => holdGateResolve?.(), _gate: gate };
  };
  let currentHold = null;
  const execFn = async (bin, args = []) => {
    if (args.join(' ').includes('pulls?state=open') && holdNextPr) {
      holdNextPr = false;
      const h = currentHold;
      holdEnteredResolve?.();
      await h._gate;
    }
    return baseExec(bin, args);
  };
  return {
    execFn,
    arm: () => {
      currentHold = armPrHold();
      return currentHold;
    },
  };
}

test('concurrency 1 (Judge R6): stale stage:judge snapshot after fast 2/2 circuit-break must NOT falsely exit stage:human-gate or send Judge, while real exit resets', async (t) => {
  const t0 = 1_700_910_000_000;
  const { db } = makeDbEnv(t, 'gtd-ephem-r6-hg-');
  const cfg = makeCfg({ challengerOpts: { maxRounds: 2 } });
  const labelCalls = [];
  const commentCalls = [];
  const headShaByPr = { 201: HEAD_SHA_1, 202: HEAD_SHA_1 };
  const openPrs = [
    { number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 },
    { number: 202, state: 'OPEN', body: 'Closes #102', headRefOid: HEAD_SHA_1 },
  ];
  const baseExec = makeGhExec({ openPrs, headShaByPr, labelCalls, commentCalls });
  const holdable = makeHoldablePrExec(baseExec);
  const spy = makeSpyAdapter();

  // Round 1 challenge on HEAD_SHA_1 for issue #101
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 1_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 1_100, execFn: baseExec, hostAdapter: spy.adapter });
  seedComment(db, {
    issueNumber: 101,
    eventUid: 'comment:hg-r1',
    body: makeChallengerMarker({ verdict: 'challenge', issue: 101, commit: HEAD_SHA_1, round: 1, maxRounds: 2, summary: 'r1 flaw' }),
    createdAtMs: t0 + 1_500,
  });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 1_600, execFn: baseExec, hostAdapter: spy.adapter });
  assert.equal(spy.archiveCalls.length, 1);

  // Move to HEAD_SHA_2 and spawn round 2/2, then seed round 2 challenge
  headShaByPr[201] = HEAD_SHA_2;
  seedIssue(db, { number: 101, labels: ['stage:work'], stage: 'stage:work', body: 'Spec-Rev: r2', updatedAtMs: t0 + 2_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 2_100, execFn: baseExec, hostAdapter: spy.adapter });
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 2_500 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 2_600, execFn: baseExec, hostAdapter: spy.adapter });
  seedComment(db, {
    issueNumber: 101,
    eventUid: 'comment:hg-r2',
    body: makeChallengerMarker({ verdict: 'challenge', issue: 101, commit: HEAD_SHA_2, round: 2, maxRounds: 2, summary: 'r2 unresolved' }),
    createdAtMs: t0 + 2_800,
  });

  // Set A (#101) updated_at_ms=+3000 and B (#102) updated_at_ms=+3100 so B runs first in allRepoItems
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 3_000 });
  seedIssue(db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 3_100 });

  // Slow tick (+3200) reads A & B, processes B first, and hangs on PR list
  const hold = holdable.arm();
  const slowPromise = evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: t0 + 3_200,
    execFn: holdable.execFn,
    hostAdapter: spy.adapter,
  });
  await hold.entered;

  // Fast tick (+3500) completes circuit break for A and updates local repo_items to stage:human-gate (updated_at_ms stays +3000, synced_at=+3500)
  const fastTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: t0 + 3_500,
    execFn: baseExec,
    hostAdapter: spy.adapter,
  });
  assert.equal(db.getRepoItem(SCOPE_ALPHA, 101)?.stage, 'stage:human-gate');
  assert.equal(fastTick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge' && Number(d.number) === 101), false);
  assert.equal(countJudgeSends(spy, 101), 0);
  const archivesAfterFast = spy.archiveCalls.length;
  const sendsAfterFast = spy.sendCalls.length;

  // Release slow tick: must NOT falsely exit human-gate, clear rounds, or send Judge for A
  hold.release();
  const slowTick = await slowPromise;
  assert.equal(db.getRepoItem(SCOPE_ALPHA, 101)?.stage, 'stage:human-gate');
  assert.equal(slowTick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge' && Number(d.number) === 101), false);
  assert.equal(countJudgeSends(spy, 101), 0);
  assert.equal(spy.sendCalls.length, sendsAfterFast);
  assert.equal(spy.archiveCalls.length, archivesAfterFast);

  const aRounds = readRoundEntries(db).filter((r) => r.issueNumber === 101);
  assert.equal(aRounds.length, 2);
  const round2Entry = aRounds.find((r) => r.headSha === HEAD_SHA_2);
  assert.equal(round2Entry?.status, 'completed');
  assert.equal(round2Entry?.circuitBroken, true);
  assert.equal(round2Entry?.inHumanGate, true);
  assert.equal(readReceipts(db).some((r) => r.issueNumber === 101 && r.status === 'circuit_broken'), true);

  // Control: genuine human-gate exit resets rounds and starts round 1/2 once while keeping Judge deferred
  const createsBeforeExit = spy.createCalls.length;
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 4_000 });
  const exitTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: t0 + 4_100,
    execFn: baseExec,
    hostAdapter: spy.adapter,
  });
  assert.equal(spy.createCalls.length, createsBeforeExit + 1);
  assert.match(spy.createCalls.at(-1).prompt, /Round: 1\/2/);
  assert.equal(exitTick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge' && Number(d.number) === 101), false);
  assert.equal(countJudgeSends(spy, 101), 0);
});

test('concurrency 2 (Judge R6): same-updated_at_ms syncItemDetails stage:work->stage:judge race preserves in_flight round and zero archives, while real work archives', async (t) => {
  const t0 = 1_700_920_000_000;
  for (const newRawUpdatedAtOffset of [2_000, 3_000]) {
    const { db } = makeDbEnv(t, `gtd-ephem-r6-samets-${newRawUpdatedAtOffset}-`);
    const cfg = makeCfg();
    const openPrs = [
      { number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 },
      { number: 202, state: 'OPEN', body: 'Closes #102', headRefOid: HEAD_SHA_1 },
    ];
    const baseExec = makeGhExec({ openPrs });
    const holdable = makeHoldablePrExec(baseExec);
    const spy = makeSpyAdapter();

    // A (#101) enters stage:judge and spawns Challenger round 1
    seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 1_000 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 1_100, execFn: baseExec, hostAdapter: spy.adapter });
    assert.equal(spy.createCalls.length, 1);
    assert.equal(spy.archiveCalls.length, 0);

    // +2100: syncItemDetails syncs stage:work with raw.updated_at = +2000
    await syncItemDetails(
      db,
      cfg.repos[0],
      {
        number: 101,
        title: 'Issue #101',
        body: 'Spec-Rev: r2',
        state: 'open',
        labels: [{ name: 'stage:work' }],
        updated_at: new Date(t0 + 2_000).toISOString(),
      },
      { nowMs: t0 + 2_100, execFn: baseExec }
    );
    seedIssue(db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 2_200 });

    // +2300: slow tick reads A(stage:work, synced_at=+2100) and B(+2200), hangs on PR list while processing B first
    const hold = holdable.arm();
    const slowPromise = evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: t0 + 2_300,
      execFn: holdable.execFn,
      hostAdapter: spy.adapter,
    });
    await hold.entered;

    // +2500: syncItemDetails syncs stage:judge with raw.updated_at = +2000 (or +3000 control)
    const fastOffset = newRawUpdatedAtOffset === 2_000 ? 2_700 : 3_200;
    const syncOffset = newRawUpdatedAtOffset === 2_000 ? 2_500 : 3_100;
    await syncItemDetails(
      db,
      cfg.repos[0],
      {
        number: 101,
        title: 'Issue #101',
        body: 'Spec-Rev: r2',
        state: 'open',
        labels: [{ name: 'stage:judge' }],
        updated_at: new Date(t0 + newRawUpdatedAtOffset).toISOString(),
      },
      { nowMs: t0 + syncOffset, execFn: baseExec }
    );
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: t0 + fastOffset,
      execFn: baseExec,
      hostAdapter: spy.adapter,
    });
    assert.equal(spy.archiveCalls.length, 0);

    // Release slow tick: A must stay in_flight with original sessionId and zero archives
    hold.release();
    await slowPromise;
    assert.equal(spy.archiveCalls.length, 0, 'stale stage:work snapshot must trigger zero archives');
    const aRound = readRoundEntries(db).find((r) => r.issueNumber === 101);
    assert.equal(aRound?.status, 'in_flight');
    assert.equal(aRound?.sessionId, RAW_CHALLENGER_CONV);
    assert.equal(countJudgeSends(spy, 101), 0);

    // +4000: next tick with no marker & before timeout keeps Judge deferred
    const t4000 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: t0 + 4_000,
      execFn: baseExec,
      hostAdapter: spy.adapter,
    });
    assert.equal(t4000.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge' && Number(d.number) === 101), false);
    assert.equal(countJudgeSends(spy, 101), 0);
    assert.equal(spy.archiveCalls.length, 0);

    // Control: genuine stage:work transition (even with same raw.updated_at = +2000) archives normally
    await syncItemDetails(
      db,
      cfg.repos[0],
      {
        number: 101,
        title: 'Issue #101',
        body: 'Spec-Rev: r2',
        state: 'open',
        labels: [{ name: 'stage:work' }],
        updated_at: new Date(t0 + newRawUpdatedAtOffset).toISOString(),
      },
      { nowMs: t0 + 4_500, execFn: baseExec }
    );
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: t0 + 4_600,
      execFn: baseExec,
      hostAdapter: spy.adapter,
    });
    assert.equal(spy.archiveCalls.length, 1);
    assert.equal(spy.archiveCalls[0].sessionId, RAW_CHALLENGER_CONV);
    assert.equal(readRoundEntries(db).find((r) => r.issueNumber === 101)?.status, 'superseded');
  }
});

test('concurrency 3 (Judge R6): stale stage:judge candidate must NOT dispatch Judge after fast tick moved issue to stage:work and archived', async (t) => {
  const t0 = 1_700_930_000_000;
  const { db } = makeDbEnv(t, 'gtd-ephem-r6-staledisp-');
  const cfg = makeCfg();
  const openPrs = [
    { number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 },
    { number: 202, state: 'OPEN', body: 'Closes #102', headRefOid: HEAD_SHA_1 },
  ];
  const baseExec = makeGhExec({ openPrs });
  const holdable = makeHoldablePrExec(baseExec);
  const spy = makeSpyAdapter();

  // A (#101) enters stage:judge at +1000 and spawns Challenger round 1; B (#102) has +2100 so B runs first
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 1_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 1_100, execFn: baseExec, hostAdapter: spy.adapter });
  assert.equal(spy.createCalls.length, 1);

  seedIssue(db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 2_100 });
  const hold = holdable.arm();
  const slowPromise = evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: t0 + 2_200,
    execFn: holdable.execFn,
    hostAdapter: spy.adapter,
  });
  await hold.entered;

  // +3000: A transitions to stage:work; +3100 fast tick archives Challenger & dispatches Worker
  seedIssue(db, { number: 101, labels: ['stage:work'], stage: 'stage:work', body: 'Spec-Rev: r2', updatedAtMs: t0 + 3_000 });
  const fastTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: t0 + 3_100,
    execFn: baseExec,
    hostAdapter: spy.adapter,
  });
  assert.equal(spy.archiveCalls.length, 1);
  assert.equal(spy.archiveCalls[0].sessionId, RAW_CHALLENGER_CONV);
  assert.equal(readRoundEntries(db).find((r) => r.issueNumber === 101)?.status, 'superseded');
  assert.equal(fastTick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:worker' && Number(d.number) === 101), true);
  assert.equal(countJudgeSends(spy, 101), 0);

  // Release slow tick: A is still stage:work, Judge sends for A must remain 0, archive count stays 1
  hold.release();
  const slowTick = await slowPromise;
  assert.equal(db.getRepoItem(SCOPE_ALPHA, 101)?.stage, 'stage:work');
  assert.equal(slowTick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge' && Number(d.number) === 101), false);
  assert.equal(countJudgeSends(spy, 101), 0);
  assert.equal(spy.archiveCalls.length, 1);
  assert.equal(db.getLabelEpoch('sub:acme__alpha:worker', SCOPE_ALPHA, 101, 'stage_rule')?.is_active, 1);
});
