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

test('edge round3-1: late PR query returning old HEAD cannot supersede newer HEAD, and pass archive race + pr_list_failed keep active round deferred', async (t) => {
  const stateMod = await loadStateModule();
  const t0 = 1_700_850_000_000;

  // 1a. Old PR query (HEAD_SHA_1) hangs, HEAD moves to HEAD_SHA_2 & Tick B spawns, then Tick A releases HEAD_SHA_1
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-stalepr-');
    const cfg = makeCfg();
    const spy = makeSpyAdapter();
    let releaseTickA;
    const tickAGate = new Promise((resolve) => {
      releaseTickA = resolve;
    });
    let pullQueryCount = 0;
    const baseExec = makeGhExec({ openPrs: [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 }] });
    const execFn = async (bin, args = []) => {
      if (args[0] === 'api' && args.join(' ').includes('/pulls?')) {
        pullQueryCount += 1;
        if (pullQueryCount === 1) {
          await tickAGate;
          return {
            stdout: JSON.stringify([{ number: 201, state: 'open', body: 'Closes #101', head: { sha: HEAD_SHA_1 } }]),
            stderr: '',
          };
        }
        return {
          stdout: JSON.stringify([{ number: 201, state: 'open', body: 'Closes #101', head: { sha: HEAD_SHA_2 } }]),
          stderr: '',
        };
      }
      return baseExec(bin, args);
    };
    seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });

    const tickAPromise = evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    await new Promise((r) => setTimeout(r, 20));
    const tickB = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 2_000, execFn, hostAdapter: spy.adapter });
    assert.equal(spy.createCalls.length, 1);
    assert.equal(tickB.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);

    releaseTickA();
    const tickA = await tickAPromise;
    assert.equal(spy.createCalls.length, 1, 'late old PR query must NOT spawn HEAD_SHA_1');
    assert.equal(spy.archiveCalls.length, 0, 'late old PR query must NOT archive active HEAD_SHA_2');
    assert.equal(tickA.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);
    assert.deepEqual(stateMod.collectActiveSpecialistSessionIds(db, cfg, t0 + 3_000), [RAW_CHALLENGER_CONV]);

    const tickC = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 4_000, execFn, hostAdapter: spy.adapter });
    assert.equal(tickC.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);
    assert.equal(readRoundEntries(db).find((r) => r.headSha === HEAD_SHA_2)?.status, 'in_flight');
  }

  // 1b. r1 pass archiveSession hangs while same-SHA Spec-Rev upgrades to r2 and spawns -> old tick must still defer Judge
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-passarch-');
    const cfg = makeCfg();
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
    const execFn = makeGhExec({ openPrs: [{ number: 202, state: 'OPEN', body: 'Closes #102', headRefOid: HEAD_SHA_1 }] });
    seedIssue(db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r1', updatedAtMs: t0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    seedComment(db, {
      issueNumber: 102,
      eventUid: 'comment:r1-pass-race',
      body: makeChallengerMarker({ verdict: 'pass', issue: 102, commit: HEAD_SHA_1, round: 1, maxRounds: 2 }),
      createdAtMs: t0 + 1_000,
    });

    const r1PassPromise = evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 2_000, execFn, hostAdapter: spy.adapter });
    await new Promise((r) => setTimeout(r, 20));
    seedIssue(db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 4_000 });
    const r2Tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5_000, execFn, hostAdapter: spy.adapter });
    assert.equal(r2Tick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);

    releaseArchive();
    const r1PassTick = await r1PassPromise;
    assert.equal(r1PassTick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false, 'old tick must defer Judge when r2 is in_flight');
    assert.equal(readRoundEntries(db).some((r) => r.specRev === 'r2' && r.status === 'in_flight'), true);
  }

  // 1c. pr_list_failed while in_flight keeps Judge deferred until deadlineMs, then expires cleanly without ghost activeGuest
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-prfail-');
    const cfg = makeCfg();
    const spy = makeSpyAdapter();
    let failPulls = false;
    const baseExec = makeGhExec({ openPrs: [{ number: 203, state: 'OPEN', body: 'Closes #103', headRefOid: HEAD_SHA_1 }] });
    const execFn = async (bin, args = []) => {
      if (failPulls && args[0] === 'api' && args.join(' ').includes('/pulls?')) {
        throw new Error('503 GitHub pulls API unavailable');
      }
      return baseExec(bin, args);
    };
    seedIssue(db, { number: 103, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    const deadline = Number(readRoundEntries(db)[0].deadlineMs);

    failPulls = true;
    const tickFail = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5_000, execFn, hostAdapter: spy.adapter });
    assert.equal(tickFail.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);
    assert.equal(stateMod.collectActiveSpecialistSessionIds(db, cfg, t0 + 5_000).length, 1);
    assert.equal(readReceipts(db).some((r) => r.errorCode === 'pr_list_failed'), true);

    const tickExpired = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: deadline + 1_000, execFn, hostAdapter: spy.adapter });
    assert.equal(tickExpired.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), true);
    assert.equal(stateMod.collectActiveSpecialistSessionIds(db, cfg, deadline + 1_000).length, 0);
    assert.equal(readRoundEntries(db)[0].status, 'timed_out');
  }
});

test('edge round3-2: Spec-Rev bump between label POST and DELETE aborts DELETE stage:judge on newer active round', async (t) => {
  const { db } = makeDbEnv(t, 'gtd-ephem-labelrace-');
  const cfg = makeCfg({ challengerOpts: { maxRounds: 1 } });
  const t0 = 1_700_860_000_000;
  const labelCalls = [];
  const commentCalls = [];
  let releasePost;
  const postGate = new Promise((resolve) => {
    releasePost = resolve;
  });
  let postCount = 0;
  const spy = makeSpyAdapter();
  const execFn = makeGhExec({
    openPrs: [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 }],
    labelCalls,
    commentCalls,
    onLabelPost: async () => {
      postCount += 1;
      if (postCount === 1) await postGate;
    },
  });
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r1', updatedAtMs: t0 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
  seedComment(db, {
    issueNumber: 101,
    eventUid: 'comment:r1-lbl-race',
    body: makeChallengerMarker({ verdict: 'challenge', issue: 101, commit: HEAD_SHA_1, round: 1, maxRounds: 1 }),
    createdAtMs: t0 + 1_000,
  });

  const cbPromise = evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 2_000, execFn, hostAdapter: spy.adapter });
  await new Promise((r) => setTimeout(r, 20));
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 4_000 });
  const r2Tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5_000, execFn, hostAdapter: spy.adapter });
  assert.equal(spy.createCalls.length, 2);
  assert.equal(r2Tick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);

  releasePost();
  const cbTick = await cbPromise;
  assert.equal(labelCalls.some((c) => c.method === 'DELETE'), false, 'stale r1 circuit break must NOT delete r2 stage:judge');
  assert.equal(commentCalls.length, 0);
  assert.equal(readReceipts(db).some((r) => r.status === 'circuit_broken'), false);
  assert.equal(cbTick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);
  assert.equal(readRoundEntries(db).some((r) => r.specRev === 'r2' && r.status === 'in_flight'), true);
});

test('edge round3-3: circuit-break comment retry avoids cross-spec dedupe, quoted-text false positive, and duplicate POST on readback failure', async (t) => {
  const t0 = 1_700_870_000_000;

  // 3a. Cross-spec deduplication: r1 posted on same HEAD, exit human-gate -> r2 round 1 fails first POST -> retry must still POST r2
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-crossspec-');
    const cfg = makeCfg({ challengerOpts: { maxRounds: 1 } });
    const issueComments = [];
    const commentCalls = [];
    let failNextPost = false;
    const spy = makeSpyAdapter();
    const baseExec = makeGhExec({
      openPrs: [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 }],
      commentCalls,
      issueComments,
      onCommentPost: (args) => {
        if (failNextPost) throw new Error('503 transient post error');
        const bodyArg = args.find((a) => String(a).startsWith('body=')) || '';
        issueComments.push({ id: issueComments.length + 1, body: bodyArg.slice(5) });
      },
    });
    seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r1', updatedAtMs: t0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn: baseExec, hostAdapter: spy.adapter });
    seedComment(db, {
      issueNumber: 101,
      eventUid: 'comment:cs-r1',
      body: makeChallengerMarker({ verdict: 'challenge', issue: 101, commit: HEAD_SHA_1, round: 1, maxRounds: 1, summary: 'r1 flaw' }),
      createdAtMs: t0 + 1_000,
    });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 2_000, execFn: baseExec, hostAdapter: spy.adapter });
    assert.equal(commentCalls.length, 1);

    // Exit human-gate & bump to Spec-Rev: r2 on SAME HEAD_SHA_1
    seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 4_000 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5_000, execFn: baseExec, hostAdapter: spy.adapter });
    seedComment(db, {
      issueNumber: 101,
      eventUid: 'comment:cs-r2',
      body: makeChallengerMarker({ verdict: 'challenge', issue: 101, commit: HEAD_SHA_1, round: 1, maxRounds: 1, summary: 'r2 flaw' }),
      createdAtMs: t0 + 6_000,
    });
    failNextPost = true;
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 7_000, execFn: baseExec, hostAdapter: spy.adapter });
    assert.equal(commentCalls.length, 1);
    assert.equal(readReceipts(db).filter((r) => r.status === 'circuit_broken').length, 1);

    failNextPost = false;
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 9_000, execFn: baseExec, hostAdapter: spy.adapter });
    assert.equal(commentCalls.length, 2, 'r2 retry must NOT dedupe against r1 comment');
    assert.equal(readReceipts(db).filter((r) => r.status === 'circuit_broken').length, 2);
  }

  // 3b. Quoted legacy prefix + short SHA + fenced marker must NOT be treated as already posted
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-quotedcb-');
    const cfg = makeCfg({ challengerOpts: { maxRounds: 1 } });
    const commentCalls = [];
    let failPost = true;
    const issueComments = [
      {
        id: 1,
        body: [
          `> 【Challenger 熔断转交人工】#102 在第 1/1 轮仍存在未收敛质疑（commit \`${HEAD_SHA_1.slice(0, 7)}\`）`,
          `> <!-- factory:challenger-circuit-break ${JSON.stringify({ issue: 102, round: 1, commit: HEAD_SHA_1 })} -->`,
          '```md',
          `<!-- factory:challenger-circuit-break ${JSON.stringify({ issue: 102, round: 1, commit: HEAD_SHA_1 })} -->`,
          '```',
        ].join('\n'),
      },
    ];
    const spy = makeSpyAdapter();
    const execFn = makeGhExec({
      openPrs: [{ number: 202, state: 'OPEN', body: 'Closes #102', headRefOid: HEAD_SHA_1 }],
      commentCalls,
      issueComments,
      onCommentPost: () => {
        if (failPost) throw new Error('503 comment failed');
      },
    });
    seedIssue(db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    seedComment(db, {
      issueNumber: 102,
      eventUid: 'comment:q-r1',
      body: makeChallengerMarker({ verdict: 'challenge', issue: 102, commit: HEAD_SHA_1, round: 1, maxRounds: 1 }),
      createdAtMs: t0 + 1_000,
    });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 2_000, execFn, hostAdapter: spy.adapter });
    failPost = false;
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 4_000, execFn, hostAdapter: spy.adapter });
    assert.equal(commentCalls.length, 1, 'quoted/code-fenced markers must not suppress real circuit-break comment');
    assert.equal(readReceipts(db).some((r) => r.status === 'circuit_broken'), true);
  }

  // 3c. Landed POST with lost response + failing/truncated GET comments must NOT duplicate-POST
  {
    const { db } = makeDbEnv(t, 'gtd-ephem-readback-');
    const cfg = makeCfg({ challengerOpts: { maxRounds: 1 } });
    const issueComments = [];
    const postAttempts = [];
    let getCommentsMode = 'ok'; // 'ok' | 'fail' | 'truncated'
    const spy = makeSpyAdapter();
    const baseExec = makeGhExec({
      openPrs: [{ number: 203, state: 'OPEN', body: 'Closes #103', headRefOid: HEAD_SHA_1 }],
      issueComments,
    });
    const execFn = async (bin, args = []) => {
      const joined = args.join(' ');
      if (args[0] === 'api' && args.includes('POST') && joined.includes('/comments')) {
        const bodyArg = args.find((a) => String(a).startsWith('body=')) || '';
        postAttempts.push(bodyArg.slice(5));
        issueComments.push({ id: issueComments.length + 1, body: bodyArg.slice(5) });
        throw new Error('socket hang up after server committed comment');
      }
      if (args[0] === 'api' && joined.includes('/comments') && !args.includes('POST')) {
        if (getCommentsMode === 'fail') throw new Error('503 comments GET failed');
        if (getCommentsMode === 'truncated') {
          return {
            stdout: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: `noise ${i}` }))),
            stderr: '',
          };
        }
      }
      return baseExec(bin, args);
    };
    seedIssue(db, { number: 103, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    seedComment(db, {
      issueNumber: 103,
      eventUid: 'comment:rb-r1',
      body: makeChallengerMarker({ verdict: 'challenge', issue: 103, commit: HEAD_SHA_1, round: 1, maxRounds: 1 }),
      createdAtMs: t0 + 1_000,
    });

    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 2_000, execFn, hostAdapter: spy.adapter });
    assert.equal(postAttempts.length, 1);

    getCommentsMode = 'fail';
    const failGetTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 4_000, execFn, hostAdapter: spy.adapter });
    assert.equal(postAttempts.length, 1, 'comments GET failure must keep pending without re-POSTing');
    assert.equal(failGetTick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);
    assert.equal(readRoundEntries(db)[0].status, 'circuit_break_pending');

    getCommentsMode = 'truncated';
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 6_000, execFn, hostAdapter: spy.adapter });
    assert.equal(postAttempts.length, 1, 'incomplete comment pagination must keep pending without re-POSTing');
    assert.equal(readRoundEntries(db)[0].status, 'circuit_break_pending');

    getCommentsMode = 'ok';
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 8_000, execFn, hostAdapter: spy.adapter });
    assert.equal(postAttempts.length, 1, 'once GET succeeds and finds landed marker, total POSTs must remain 1');
    assert.equal(readRoundEntries(db)[0].status, 'completed');
    assert.equal(readReceipts(db).some((r) => r.status === 'circuit_broken'), true);
  }
});
