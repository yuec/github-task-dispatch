import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { buildSanitizedScopeProjection } from '../src/control/state-projection.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { saveConfig } from '../src/shared/config.mjs';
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

test('edge: same-SHA Spec-Rev r1->r2 ignores prior comments and late hung r1 createSession cannot overwrite r2 sessionId', async (t) => {
  const { db } = makeDbEnv(t, 'gtd-ephem-r1r2-');
  const cfg = makeCfg();
  const t0 = 1_700_700_000_000;
  const spy = makeSpyAdapter();
  const execFn = makeGhExec({ openPrs: [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 }] });
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r1', updatedAtMs: t0 });
  seedPr(db, { number: 201, issueNumber: 101, updatedAtMs: t0 });

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
  seedComment(db, {
    issueNumber: 101,
    eventUid: 'comment:r1-pass',
    body: makeChallengerMarker({ verdict: 'pass', issue: 101, commit: HEAD_SHA_1, round: 1, maxRounds: 2, summary: 'r1 ok' }),
    createdAtMs: t0 + 2_000,
  });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 3_000, execFn, hostAdapter: spy.adapter });
  assert.equal(spy.archiveCalls.length, 1);

  // Bump Spec-Rev r1 -> r2 without posting any new comment; run 2 ticks
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 10_000 });
  const r2Tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 12_000, execFn, hostAdapter: spy.adapter });
  const r2Tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 15_000, execFn, hostAdapter: spy.adapter });
  assert.equal(spy.createCalls.length, 2);
  assert.equal(spy.archiveCalls.length, 1, 'r2 must NOT archive from old r1 comment');
  assert.equal(r2Tick1.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);
  assert.equal(r2Tick2.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);
  assert.equal(readRoundEntries(db).some((r) => r.status === 'in_flight' && r.specRev === 'r2'), true);

  // Part B: Hung r1 createSession resolves AFTER r2 already claimed & wrote its sessionId
  const envB = makeDbEnv(t, 'gtd-ephem-hung-');
  let releaseR1;
  const r1Gate = new Promise((resolve) => {
    releaseR1 = resolve;
  });
  const hungSpy = makeSpyAdapter({
    createSessionImpl: async (_opts, callNum) => {
      if (callNum === 1) {
        await r1Gate;
        return { sessionId: 'conv-r1-late-hung', stdout: '' };
      }
      return { sessionId: 'conv-r2-fresh-win', stdout: '' };
    },
  });
  seedIssue(envB.db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r1', updatedAtMs: t0 });
  seedPr(envB.db, { number: 202, issueNumber: 102, updatedAtMs: t0 });
  const execB = makeGhExec({ openPrs: [{ number: 202, state: 'OPEN', body: 'Closes #102', headRefOid: HEAD_SHA_1 }] });

  const pendingR1 = evaluateAndDispatchRepo(envB.db, cfg, cfg.repos[0], { nowMs: t0, execFn: execB, hostAdapter: hungSpy.adapter });
  await new Promise((r) => setTimeout(r, 20));
  seedIssue(envB.db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 5_000 });
  await evaluateAndDispatchRepo(envB.db, cfg, cfg.repos[0], { nowMs: t0 + 6_000, execFn: execB, hostAdapter: hungSpy.adapter });
  assert.equal(readRoundEntries(envB.db).find((r) => r.specRev === 'r2')?.sessionId, 'conv-r2-fresh-win');

  releaseR1();
  await pendingR1;

  const finalR2 = readRoundEntries(envB.db).find((r) => r.specRev === 'r2');
  assert.equal(finalR2?.sessionId, 'conv-r2-fresh-win', 'late r1 must never overwrite r2 sessionId');
  assert.equal(finalR2?.status, 'in_flight');
  assert.equal(hungSpy.archiveCalls.some((c) => c.sessionId === 'conv-r1-late-hung'), true, 'late r1 session must be archived');
  assert.equal(hungSpy.deleteCalls.length, 0);
  const stateMod = await loadStateModule();
  assert.equal(stateMod.isDeleteForbiddenForSession(envB.db, cfg, 'conv-r1-late-hung'), true);
  assertSanitized(readReceipts(envB.db), ['conv-r1-late-hung', 'conv-r2-fresh-win']);
});

test('edge: Promise.all concurrent completion and concurrent circuit-break run side effects strictly once', async (t) => {
  const { db } = makeDbEnv(t, 'gtd-ephem-conc-pass-');
  const cfg = makeCfg();
  const t0 = 1_700_710_000_000;
  const spy = makeSpyAdapter();
  const execFn = makeGhExec({ openPrs: [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 }] });
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
  seedPr(db, { number: 201, issueNumber: 101, updatedAtMs: t0 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });

  seedComment(db, {
    issueNumber: 101,
    eventUid: 'comment:conc-pass',
    body: makeChallengerMarker({ verdict: 'pass', issue: 101, commit: HEAD_SHA_1, round: 1, maxRounds: 2, summary: 'concurrent pass' }),
    createdAtMs: t0 + 2_000,
  });

  await Promise.all([
    evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5_000, execFn, hostAdapter: spy.adapter }),
    evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5_001, execFn, hostAdapter: spy.adapter }),
  ]);
  assert.equal(spy.archiveCalls.length, 1, 'concurrent completion must archive strictly once');
  assert.equal(readReceipts(db).filter((r) => r.status === 'completed').length, 1, 'must emit only 1 completed receipt');

  // Concurrent circuit-break under Promise.all
  const cbEnv = makeDbEnv(t, 'gtd-ephem-conc-cb-');
  const cbCfg = makeCfg({ challengerOpts: { maxRounds: 1 } });
  const cbLabels = [];
  const cbComments = [];
  const cbSpy = makeSpyAdapter();
  const cbExec = makeGhExec({
    openPrs: [{ number: 202, state: 'OPEN', body: 'Closes #102', headRefOid: HEAD_SHA_1 }],
    labelCalls: cbLabels,
    commentCalls: cbComments,
  });
  seedIssue(cbEnv.db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
  seedPr(cbEnv.db, { number: 202, issueNumber: 102, updatedAtMs: t0 });
  await evaluateAndDispatchRepo(cbEnv.db, cbCfg, cbCfg.repos[0], { nowMs: t0, execFn: cbExec, hostAdapter: cbSpy.adapter });
  seedComment(cbEnv.db, {
    issueNumber: 102,
    eventUid: 'comment:conc-cb',
    body: makeChallengerMarker({ verdict: 'challenge', issue: 102, commit: HEAD_SHA_1, round: 1, maxRounds: 1, summary: 'cb flaw' }),
    createdAtMs: t0 + 2_000,
  });

  await Promise.all([
    evaluateAndDispatchRepo(cbEnv.db, cbCfg, cbCfg.repos[0], { nowMs: t0 + 5_000, execFn: cbExec, hostAdapter: cbSpy.adapter }),
    evaluateAndDispatchRepo(cbEnv.db, cbCfg, cbCfg.repos[0], { nowMs: t0 + 5_001, execFn: cbExec, hostAdapter: cbSpy.adapter }),
  ]);
  assert.equal(cbSpy.archiveCalls.length, 1);
  assert.equal(cbLabels.filter((c) => c.method === 'POST').length, 1);
  assert.equal(cbComments.length, 1);
  assert.equal(readReceipts(cbEnv.db).filter((r) => r.status === 'circuit_broken').length, 1);
});

test('edge: circuit-break label failure does not flip local state, prevents respawn, and retries cleanly including partial write failures and 2/2', async (t) => {
  const { db } = makeDbEnv(t, 'gtd-ephem-cbfail-');
  const cfg = makeCfg({ challengerOpts: { maxRounds: 1 } });
  const t0 = 1_700_720_000_000;
  let failAddLabel = true;
  let failDeleteLabel = false;
  let failComment = false;
  const labelCalls = [];
  const commentCalls = [];
  const spy = makeSpyAdapter();
  const execFn = makeGhExec({
    openPrs: [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 }],
    labelCalls,
    commentCalls,
    onLabelPost: () => {
      if (failAddLabel) throw new Error('503 label post failed');
    },
    onLabelDelete: () => {
      if (failDeleteLabel) throw new Error('503 label delete failed');
    },
    onCommentPost: () => {
      if (failComment) throw new Error('503 comment post failed');
    },
  });

  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
  seedPr(db, { number: 201, issueNumber: 101, updatedAtMs: t0 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
  seedComment(db, {
    issueNumber: 101,
    eventUid: 'comment:cb-fail',
    body: makeChallengerMarker({ verdict: 'challenge', issue: 101, commit: HEAD_SHA_1, round: 1, maxRounds: 1, summary: 'needs human' }),
    createdAtMs: t0 + 2_000,
  });

  // Tick 2: POST stage:human-gate fails -> no local flip, no comment, no circuit_broken receipt
  const failTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5_000, execFn, hostAdapter: spy.adapter });
  assert.equal(db.getRepoItem(SCOPE_ALPHA, 101)?.stage, 'stage:judge');
  assert.equal(commentCalls.length, 0);
  assert.equal(readReceipts(db).some((r) => r.status === 'circuit_broken'), false);
  assert.equal(readReceipts(db).some((r) => r.status === 'circuit_break_failed' && r.errorCode === 'human_gate_label_failed'), true);
  assert.equal(failTick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);

  // Sync back stage:judge; partial failure: POST stage:human-gate succeeds, DELETE stage:judge fails
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 + 8_000 });
  failAddLabel = false;
  failDeleteLabel = true;
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 10_000, execFn, hostAdapter: spy.adapter });
  assert.equal(spy.createCalls.length, 1, 'must NOT spawn 2nd Challenger on stage:judge sync');
  assert.equal(commentCalls.length, 0);
  assert.equal(readReceipts(db).some((r) => r.status === 'circuit_broken'), false);

  // Even if remote now reflects stage:human-gate + stage:judge, next retry removes stage:judge; then comment fails
  seedIssue(db, { number: 101, labels: ['stage:human-gate', 'stage:judge'], stage: 'stage:human-gate', updatedAtMs: t0 + 12_000 });
  failDeleteLabel = false;
  failComment = true;
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 15_000, execFn, hostAdapter: spy.adapter });
  assert.equal(db.getRepoItem(SCOPE_ALPHA, 101)?.stage, 'stage:human-gate');
  assert.equal(readReceipts(db).some((r) => r.status === 'circuit_broken'), false);
  assert.equal(readReceipts(db).some((r) => r.errorCode === 'circuit_break_comment_failed'), true);

  // Retry succeeds posting comment -> emits circuit_broken without re-calling label POST or archive
  const labelPostsBefore = labelCalls.filter((c) => c.method === 'POST').length;
  failComment = false;
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 20_000, execFn, hostAdapter: spy.adapter });
  assert.equal(labelCalls.filter((c) => c.method === 'POST').length, labelPostsBefore);
  assert.equal(commentCalls.length, 1);
  assert.equal(spy.archiveCalls.length, 1);
  assert.equal(readReceipts(db).some((r) => r.status === 'circuit_broken'), true);

  // Default maxRounds=2 (2/2) label failure & retry
  const env2 = makeDbEnv(t, 'gtd-ephem-cb22-');
  const cfg2 = makeCfg({ challengerOpts: { maxRounds: 2 } });
  let fail2 = true;
  const headByPr = { 210: HEAD_SHA_1 };
  const spy2 = makeSpyAdapter();
  const exec2 = makeGhExec({
    openPrs: [{ number: 210, state: 'OPEN', body: 'Closes #110', headRefOid: HEAD_SHA_1 }],
    headShaByPr: headByPr,
    onLabelPost: () => {
      if (fail2) throw new Error('422 label rejected');
    },
  });
  seedIssue(env2.db, { number: 110, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
  seedPr(env2.db, { number: 210, issueNumber: 110, updatedAtMs: t0 });
  await evaluateAndDispatchRepo(env2.db, cfg2, cfg2.repos[0], { nowMs: t0, execFn: exec2, hostAdapter: spy2.adapter });
  seedComment(env2.db, { issueNumber: 110, eventUid: 'comment:22-r1', body: makeChallengerMarker({ verdict: 'challenge', issue: 110, commit: HEAD_SHA_1, round: 1, maxRounds: 2 }), createdAtMs: t0 + 1_000 });
  await evaluateAndDispatchRepo(env2.db, cfg2, cfg2.repos[0], { nowMs: t0 + 2_000, execFn: exec2, hostAdapter: spy2.adapter });
  headByPr[210] = HEAD_SHA_2;
  await evaluateAndDispatchRepo(env2.db, cfg2, cfg2.repos[0], { nowMs: t0 + 4_000, execFn: exec2, hostAdapter: spy2.adapter });
  seedComment(env2.db, { issueNumber: 110, eventUid: 'comment:22-r2', body: makeChallengerMarker({ verdict: 'challenge', issue: 110, commit: HEAD_SHA_2, round: 2, maxRounds: 2 }), createdAtMs: t0 + 5_000 });
  await evaluateAndDispatchRepo(env2.db, cfg2, cfg2.repos[0], { nowMs: t0 + 6_000, execFn: exec2, hostAdapter: spy2.adapter });
  assert.equal(readReceipts(env2.db).some((r) => r.status === 'circuit_broken'), false);
  fail2 = false;
  await evaluateAndDispatchRepo(env2.db, cfg2, cfg2.repos[0], { nowMs: t0 + 8_000, execFn: exec2, hostAdapter: spy2.adapter });
  assert.equal(spy2.createCalls.length, 2);
  assert.equal(readReceipts(env2.db).some((r) => r.status === 'circuit_broken' && r.round === 2), true);
});

test('edge: stale in_flight retires on PR close, 1->2 PRs, HEAD change, and paginated open PRs > 100', async (t) => {
  const stateMod = await loadStateModule();
  const t0 = Date.now();

  // A. Unique PR closes -> no_linked_pr clears activeGuest and archives session
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-closepr-');
    const cfg = makeCfg();
    const spy = makeSpyAdapter();
    const openPrs = [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 }];
    const execFn = makeGhExec({ openPrs });
    seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    const runtime = makeFakeStateRuntime(spy.adapter);
    assert.equal(runtime.buildUiState(db, cfg, { localConversations: [] }).ephemeralSpecialists[0].activeGuest?.status, 'in_flight');

    openPrs.length = 0;
    const tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5_000, execFn, hostAdapter: spy.adapter });
    assert.equal(tick2.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), true);
    assert.equal(runtime.buildUiState(db, cfg, { localConversations: [] }).ephemeralSpecialists[0].activeGuest, null);
    assert.equal(stateMod.collectActiveSpecialistSessionIds(db, cfg, t0 + 5_000).length, 0);
    assert.equal(spy.archiveCalls.length, 1);
  }

  // B. 1 PR -> 2 PRs -> ambiguous_linked_prs clears activeGuest; HEAD change supersedes old round
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-ambhead-');
    const cfg = makeCfg();
    const spy = makeSpyAdapter();
    const headByPr = { 201: HEAD_SHA_1 };
    const openPrs = [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 }];
    const execFn = makeGhExec({ openPrs, headShaByPr: headByPr });
    seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });

    // Force-push HEAD_SHA_1 -> HEAD_SHA_2
    headByPr[201] = HEAD_SHA_2;
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 3_000, execFn, hostAdapter: spy.adapter });
    assert.equal(spy.archiveCalls.some((c) => c.sessionId === RAW_CHALLENGER_CONV), true);
    assert.deepEqual(stateMod.collectActiveSpecialistSessionIds(db, cfg, t0 + 3_000), [`${RAW_CHALLENGER_CONV}-2`]);

    // Add 2nd open PR -> ambiguous_linked_prs retires HEAD_SHA_2 in_flight too
    openPrs.push({ number: 202, state: 'OPEN', body: 'Fixes #101', headRefOid: HEAD_SHA_2 });
    const tick3 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 6_000, execFn, hostAdapter: spy.adapter });
    assert.equal(tick3.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), true);
    assert.equal(stateMod.collectActiveSpecialistSessionIds(db, cfg, t0 + 6_000).length, 0);
  }

  // C. Paginated open PRs > 100 (linked PR on page 2)
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-page2-');
    const cfg = makeCfg();
    const spy = makeSpyAdapter();
    const pullPageCalls = [];
    const openPrs = Array.from({ length: 104 }, (_, i) => ({
      number: 500 + i,
      state: 'OPEN',
      body: i === 102 ? 'Closes #130' : `Closes #${900 + i}`,
      headRefOid: HEAD_SHA_2,
    }));
    const execFn = makeGhExec({ openPrs, pullPageCalls });
    seedIssue(db, { number: 130, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
    const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    assert.deepEqual(pullPageCalls.map((c) => c.page), [1, 2]);
    assert.equal(spy.createCalls.length, 1);
    assert.match(spy.createCalls[0].prompt, /Linked PR: #602/);
    assert.equal(tick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);
  }
});

test('edge: sanitization strips sessionIds and tokens from failed createSession, receipts, dual projections, and circuit-break GitHub comment', async (t) => {
  const { dir, db, cfgPath } = makeDbEnv(t, 'gtd-ephem-sanitize-');
  const center = loadOrCreateNodeIdentity(path.join(dir, 'center'));
  const nodeA = loadOrCreateNodeIdentity(path.join(dir, 'node-a'));
  db.initOrGetClusterState({ clusterId: 'cluster-sanitize-edge', centerNodeId: center.nodeId });
  const t0 = 1_700_740_000_000;
  const cfg = makeCfg({ centerNodeId: center.nodeId, challengerOpts: { maxRounds: 1 } });
  saveConfig(cfg, cfgPath);

  // 1. Failed createSession returning sessionId + error containing sessionId + token as code
  const leakedCreateId = 'conv-leaked-create-777';
  const failSpy = makeSpyAdapter({
    createSessionImpl: async () => ({
      ok: false,
      sessionId: leakedCreateId,
      error: `create failed for ${leakedCreateId} with ${RAW_TOKEN_SENTINEL}`,
      code: RAW_TOKEN_SENTINEL,
    }),
  });
  const commentCalls = [];
  const execFn = makeGhExec({
    openPrs: [
      { number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 },
      { number: 202, state: 'OPEN', body: 'Closes #102', headRefOid: HEAD_SHA_1 },
    ],
    commentCalls,
  });
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: failSpy.adapter });

  const failReceipts = readReceipts(db);
  assert.equal(failReceipts[0]?.errorCode, 'create_session_failed');
  assertSanitized(failReceipts, [leakedCreateId, RAW_TOKEN_SENTINEL]);

  // 2. Circuit break where marker.summary contains current sessionId and token
  const cbSpy = makeSpyAdapter();
  seedIssue(db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 1_000, execFn, hostAdapter: cbSpy.adapter });
  seedComment(db, {
    issueNumber: 102,
    eventUid: 'comment:cb-leak',
    body: makeChallengerMarker({
      verdict: 'challenge',
      issue: 102,
      commit: HEAD_SHA_1,
      round: 1,
      maxRounds: 1,
      summary: `flaw in ${RAW_CHALLENGER_CONV} with ${RAW_TOKEN_SENTINEL}`,
    }),
    createdAtMs: t0 + 2_000,
  });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 3_000, execFn, hostAdapter: cbSpy.adapter });

  assert.equal(commentCalls.length, 1);
  assertSanitized(commentCalls[0].body, [RAW_CHALLENGER_CONV, RAW_TOKEN_SENTINEL, leakedCreateId]);
  assertSanitized(readReceipts(db), [RAW_CHALLENGER_CONV, RAW_TOKEN_SENTINEL, leakedCreateId]);
  assertSanitized(readRoundEntries(db).map((r) => r.summary), [RAW_CHALLENGER_CONV, RAW_TOKEN_SENTINEL, leakedCreateId]);

  const serverState = makeFakeStateRuntime(cbSpy.adapter).buildUiState(db, cfg, { localConversations: [] });
  assertSanitized(serverState.ephemeralReceipts, [RAW_CHALLENGER_CONV, RAW_TOKEN_SENTINEL, leakedCreateId]);

  const controlState = buildSanitizedScopeProjection(db, cfgPath, SCOPE_ALPHA, t0 + 4_000, {
    senderNodeId: nodeA.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
  });
  assertSanitized(controlState.ephemeralReceipts, [RAW_CHALLENGER_CONV, RAW_TOKEN_SENTINEL, leakedCreateId]);
});
