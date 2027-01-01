import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSanitizedScopeProjection } from '../src/control/state-projection.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { runImmediateKvTx } from '../src/shared/pending-rebinds-store.mjs';
import { countFileLines, runStaticHygiene } from '../scripts/static-hygiene.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';
import {
  HEAD_SHA_1,
  HEAD_SHA_2,
  RAW_CHALLENGER_CONV,
  RAW_TOKEN_SENTINEL,
  SCOPE_ALPHA,
  STATE_PROJECTION_BASELINE_LINES,
  STATE_PROJECTION_MAX_NET_GROWTH,
  assertSanitized,
  loadRunnerModule,
  loadStateModule,
  makeCfg,
  makeDbEnv,
  makeFakeStateRuntime,
  makeGhExec,
  makeChallengerMarker,
  makeSpyAdapter,
  readReceipts,
  readRoundEntries,
  seedComment,
  seedIssue,
  seedPr,
} from './helpers/ephemeral-specialist-fixtures.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');

test('state: atomic kv_store guards protect deleted sub === null orphans and track only live in_flight sessions', async (t) => {
  const stateMod = await loadStateModule();
  const { db } = makeDbEnv(t);
  const cfg = makeCfg({ includeChallenger: true });
  const nowMs = 1_700_500_000_000;

  assert.equal(typeof stateMod.isDeleteForbiddenForSession, 'function');
  assert.equal(typeof stateMod.collectActiveSpecialistSessionIds, 'function');
  assert.equal(typeof stateMod.projectEphemeralSpecialists, 'function');

  assert.equal(
    stateMod.isDeleteForbiddenForSession(db, cfg, {
      conversationId: 'conv-ephem-active-sub',
      subscriptionId: 'sub:acme__alpha:challenger',
      scopeKey: SCOPE_ALPHA,
      number: 101,
    }),
    true
  );

  assert.equal(
    stateMod.isDeleteForbiddenForSession(db, cfg, {
      conversationId: 'conv-worker-ephem-normal',
      subscriptionId: 'sub:acme__alpha:worker',
      scopeKey: SCOPE_ALPHA,
      number: 102,
    }),
    false
  );

  db.setKv(
    'ephemeral_specialist_sessions',
    {
      [RAW_CHALLENGER_CONV]: {
        subscriptionId: 'sub:acme__alpha:deleted-challenger',
        cleanupPolicy: 'archive',
        scopeKey: SCOPE_ALPHA,
        number: 103,
      },
    },
    nowMs
  );
  assert.equal(
    stateMod.isDeleteForbiddenForSession(db, { ...cfg, subscriptions: [] }, {
      conversationId: RAW_CHALLENGER_CONV,
      subscriptionId: 'sub:acme__alpha:deleted-challenger',
      scopeKey: SCOPE_ALPHA,
      number: 103,
    }),
    true
  );

  db.setKv(
    'ephemeral_specialist_rounds',
    {
      live: { scopeKey: SCOPE_ALPHA, issueNumber: 101, subscriptionId: 'sub:acme__alpha:challenger', headSha: HEAD_SHA_1, status: 'in_flight', sessionId: 'conv-live-inflight', round: 1, deadlineMs: nowMs + 60_000 },
      done: { scopeKey: SCOPE_ALPHA, issueNumber: 102, subscriptionId: 'sub:acme__alpha:challenger', headSha: HEAD_SHA_1, status: 'completed', sessionId: 'conv-done-round', round: 1, deadlineMs: nowMs + 60_000 },
      expired: { scopeKey: SCOPE_ALPHA, issueNumber: 103, subscriptionId: 'sub:acme__alpha:challenger', headSha: HEAD_SHA_1, status: 'in_flight', sessionId: 'conv-expired-inflight', round: 1, deadlineMs: nowMs - 1 },
      timedOut: { scopeKey: SCOPE_ALPHA, issueNumber: 104, subscriptionId: 'sub:acme__alpha:challenger', headSha: HEAD_SHA_1, status: 'timed_out', sessionId: 'conv-timed-out', round: 1, deadlineMs: nowMs + 60_000 },
    },
    nowMs
  );
  const activeIds = new Set(stateMod.collectActiveSpecialistSessionIds(db, cfg, nowMs));
  assert.equal(activeIds.has('conv-live-inflight'), true);
  assert.equal(activeIds.has('conv-done-round'), false);
  assert.equal(activeIds.has('conv-expired-inflight'), false);
  assert.equal(activeIds.has('conv-timed-out'), false);
});

test('state: concurrent Sidecar and MCP Server writes via runImmediateKvTx have zero lost updates', async (t) => {
  const { dbPath } = makeDbEnv(t, 'gtd-ephem-tx-');
  const sidecarDb = new DispatchDb(dbPath);
  const mcpDb = new DispatchDb(dbPath);
  t.after(() => {
    sidecarDb.close();
    mcpDb.close();
  });

  const total = 40;
  await Promise.all(
    Array.from({ length: total }, (_, i) =>
      Promise.resolve().then(() => {
        const target = i % 2 === 0 ? sidecarDb : mcpDb;
        const writer = i % 2 === 0 ? 'sidecar' : 'mcp';
        runImmediateKvTx(target, ({ getKv, setKv }) => {
          const prev = getKv('ephemeral_specialist_sessions', {});
          const next = {
            ...prev,
            [`sess-${writer}-${i}`]: {
              subscriptionId: 'sub:acme__alpha:challenger',
              cleanupPolicy: 'archive',
              scopeKey: SCOPE_ALPHA,
              number: i + 1,
            },
          };
          setKv('ephemeral_specialist_sessions', next, Date.now());
        });
      })
    )
  );

  const stored = sidecarDb.getKv('ephemeral_specialist_sessions', {});
  assert.equal(Object.keys(stored).length, total);
});

test('projection: server/state.mjs and control/state-projection.mjs strip Challenger from 6 resident agentStates and expose sanitized specialist fields', async (t) => {
  await loadStateModule();
  const { dir, db, cfgPath } = makeDbEnv(t, 'gtd-ephem-proj-');
  const center = loadOrCreateNodeIdentity(path.join(dir, 'center'));
  const nodeA = loadOrCreateNodeIdentity(path.join(dir, 'node-a'));
  db.initOrGetClusterState({ clusterId: 'cluster-spec-s2', centerNodeId: center.nodeId });
  const nowMs = Date.now();
  const cfg = makeCfg({
    centerNodeId: center.nodeId,
    includeChallenger: true,
    includeSixth: true,
    challengerOpts: { hostId: 'codex', model: 'gpt-5.4' },
  });
  saveConfig(cfg, cfgPath);

  db.setKv(
    'ephemeral_specialist_rounds',
    {
      active: { scopeKey: SCOPE_ALPHA, issueNumber: 101, subscriptionId: 'sub:acme__alpha:challenger', headSha: HEAD_SHA_1, status: 'in_flight', sessionId: RAW_CHALLENGER_CONV, round: 1, deadlineMs: nowMs + 60_000 },
    },
    nowMs
  );
  db.setKv(
    'ephemeral_specialist_receipts',
    [
      {
        scopeKey: SCOPE_ALPHA,
        issueNumber: 101,
        verdict: 'pass',
        round: 1,
        maxRounds: 2,
        heterogeneityWarning: { sameHostModel: true },
        cleanupStatus: 'archived',
        status: 'completed',
        errorCode: '',
        summary: 'verified cleanly',
        createdAtMs: nowMs,
      },
    ],
    nowMs
  );

  const spy = makeSpyAdapter({ id: 'antigravity' });
  const runtime = makeFakeStateRuntime(spy.adapter);
  const serverState = runtime.buildUiState(db, cfg, { localConversations: [] });
  assert.equal(serverState.agentStates[SCOPE_ALPHA].length, 6);
  assert.equal(serverState.agentStates[SCOPE_ALPHA].some((a) => a.unit === 'Challenger'), false);
  assert.ok(Array.isArray(serverState.ephemeralSpecialists));
  assert.ok(serverState.ephemeralSpecialists.length >= 1);
  assert.ok(serverState.ephemeralSpecialists.some((s) => s.heterogeneityWarning?.sameHostModel === true));
  assert.ok(Array.isArray(serverState.ephemeralReceipts));
  assertSanitized(serverState.ephemeralReceipts, [RAW_CHALLENGER_CONV, RAW_TOKEN_SENTINEL]);

  const controlState = buildSanitizedScopeProjection(db, cfgPath, SCOPE_ALPHA, nowMs, {
    senderNodeId: nodeA.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
  });
  assert.equal(controlState.agentStates[SCOPE_ALPHA].length, 6);
  assert.equal(controlState.agentStates[SCOPE_ALPHA].some((a) => a.unit === 'Challenger'), false);
  assert.ok(Array.isArray(controlState.ephemeralSpecialists));
  assert.ok(controlState.ephemeralSpecialists.length >= 1);
  assert.ok(Array.isArray(controlState.ephemeralReceipts));
  assertSanitized(controlState.ephemeralReceipts, [RAW_CHALLENGER_CONV, RAW_TOKEN_SENTINEL]);
  assertSanitized(controlState.ephemeralSpecialists, [RAW_CHALLENGER_CONV]);
});

test('gate happy path (archive default): defers Judge on Tick 1, stays single-flight on Tick 2, releases Judge and archives on valid marker', async (t) => {
  await loadRunnerModule();
  const { db } = makeDbEnv(t, 'gtd-ephem-happy-');
  const cfg = makeCfg({ includeChallenger: true, challengerOpts: { cleanupPolicy: 'archive', maxRounds: 2 } });
  const t0 = 1_700_600_000_000;
  const labelCalls = [];
  const commentCalls = [];
  const spy = makeSpyAdapter({ id: 'antigravity' });
  const execFn = makeGhExec({
    openPrs: [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1 }],
    headShaByPr: { 201: HEAD_SHA_1 },
    labelCalls,
    commentCalls,
  });
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
  seedPr(db, { number: 201, issueNumber: 101, updatedAtMs: t0 });

  const tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
  assert.equal(spy.createCalls.length, 1);
  const prompt = String(spy.createCalls[0]?.prompt || '');
  assert.match(prompt, /factory:challenger/);
  assert.match(prompt, /只读|read-only|read only/i);
  assert.equal(tick1.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);
  assert.equal(commentCalls.some((c) => c.body.includes('factory:lease')), false);
  const sessions = db.getKv('ephemeral_specialist_sessions', {});
  assert.equal(sessions[RAW_CHALLENGER_CONV]?.subscriptionId, 'sub:acme__alpha:challenger');
  assert.equal(sessions[RAW_CHALLENGER_CONV]?.cleanupPolicy, 'archive');
  assert.equal(sessions[RAW_CHALLENGER_CONV]?.scopeKey, SCOPE_ALPHA);
  assert.equal(sessions[RAW_CHALLENGER_CONV]?.number, 101);
  const roundsAfter1 = readRoundEntries(db);
  assert.equal(roundsAfter1.some((r) => r.status === 'in_flight' && r.sessionId === RAW_CHALLENGER_CONV && Number(r.deadlineMs) > t0), true);

  const tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5_000, execFn, hostAdapter: spy.adapter });
  assert.equal(spy.createCalls.length, 1);
  assert.equal(tick2.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);

  seedComment(db, {
    issueNumber: 101,
    eventUid: 'comment:challenger-pass',
    body: `${makeChallengerMarker({ verdict: 'pass', issue: 101, commit: HEAD_SHA_1, round: 1, maxRounds: 2, summary: 'all checks verified' })}\nLooks solid.`,
    createdAtMs: t0 + 10_000,
  });
  const tick3 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 12_000, execFn, hostAdapter: spy.adapter });
  assert.equal(tick3.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), true);
  assert.equal(spy.archiveCalls.some((c) => c.sessionId === RAW_CHALLENGER_CONV), true);
  assert.equal(spy.deleteCalls.length, 0);
  const receipts = readReceipts(db);
  assert.equal(receipts.some((r) => r.verdict === 'pass' && r.round === 1), true);
  assertSanitized(receipts);
});

test('gate happy path (keep policy) and archive failure warning do not block Judge or swallow errors', async (t) => {
  await loadRunnerModule();
  const keepEnv = makeDbEnv(t, 'gtd-ephem-keep-');
  const keepCfg = makeCfg({ includeChallenger: true, challengerOpts: { cleanupPolicy: 'keep', maxRounds: 2 } });
  const t0 = 1_700_610_000_000;
  const keepSpy = makeSpyAdapter({ id: 'antigravity' });
  const keepExec = makeGhExec({ openPrs: [{ number: 202, state: 'OPEN', body: 'Closes #102', headRefOid: HEAD_SHA_1 }] });
  seedIssue(keepEnv.db, { number: 102, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
  seedPr(keepEnv.db, { number: 202, issueNumber: 102, updatedAtMs: t0 });
  await evaluateAndDispatchRepo(keepEnv.db, keepCfg, keepCfg.repos[0], { nowMs: t0, execFn: keepExec, hostAdapter: keepSpy.adapter });
  seedComment(keepEnv.db, {
    issueNumber: 102,
    eventUid: 'comment:keep-pass',
    body: makeChallengerMarker({ verdict: 'pass', issue: 102, commit: HEAD_SHA_1, round: 1, maxRounds: 2, summary: 'keep review' }),
    createdAtMs: t0 + 2_000,
  });
  const keepTick2 = await evaluateAndDispatchRepo(keepEnv.db, keepCfg, keepCfg.repos[0], { nowMs: t0 + 5_000, execFn: keepExec, hostAdapter: keepSpy.adapter });
  assert.equal(keepTick2.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), true);
  assert.equal(keepSpy.archiveCalls.length, 0);
  assert.equal(keepSpy.deleteCalls.length, 0);
  assert.equal(readReceipts(keepEnv.db).some((r) => r.cleanupStatus === 'kept'), true);

  const failEnv = makeDbEnv(t, 'gtd-ephem-archfail-');
  const failCfg = makeCfg({ includeChallenger: true, challengerOpts: { cleanupPolicy: 'archive', maxRounds: 2 } });
  const failSpy = makeSpyAdapter({
    id: 'antigravity',
    archiveSessionImpl: async () => ({ ok: false, status: 'unsupported', error: 'archive unsupported' }),
  });
  const failExec = makeGhExec({ openPrs: [{ number: 203, state: 'OPEN', body: 'Closes #103', headRefOid: HEAD_SHA_1 }] });
  seedIssue(failEnv.db, { number: 103, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
  seedPr(failEnv.db, { number: 203, issueNumber: 103, updatedAtMs: t0 });
  await evaluateAndDispatchRepo(failEnv.db, failCfg, failCfg.repos[0], { nowMs: t0, execFn: failExec, hostAdapter: failSpy.adapter });
  seedComment(failEnv.db, {
    issueNumber: 103,
    eventUid: 'comment:archfail-pass',
    body: makeChallengerMarker({ verdict: 'pass', issue: 103, commit: HEAD_SHA_1, round: 1, maxRounds: 2, summary: 'arch fail pass' }),
    createdAtMs: t0 + 2_000,
  });
  const failTick2 = await evaluateAndDispatchRepo(failEnv.db, failCfg, failCfg.repos[0], { nowMs: t0 + 5_000, execFn: failExec, hostAdapter: failSpy.adapter });
  assert.equal(failTick2.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), true);
  assert.equal(readReceipts(failEnv.db).some((r) => r.cleanupStatus === 'archive_failed'), true);
  assertSanitized(readReceipts(failEnv.db));
});

test('circuit breaker: round 2/2 challenge escalates to stage:human-gate and resets on exit or Spec-Rev bump', async (t) => {
  await loadRunnerModule();
  const { db } = makeDbEnv(t, 'gtd-ephem-cb-');
  const cfg = makeCfg({ includeChallenger: true, challengerOpts: { cleanupPolicy: 'archive', maxRounds: 2 } });
  const t0 = 1_700_620_000_000;
  const labelCalls = [];
  const commentCalls = [];
  const headShaByPr = { 204: HEAD_SHA_1 };
  const spy = makeSpyAdapter({ id: 'antigravity' });
  const execFn = makeGhExec({
    openPrs: [{ number: 204, state: 'OPEN', body: 'Closes #104', headRefOid: HEAD_SHA_1 }],
    headShaByPr,
    labelCalls,
    commentCalls,
  });
  seedIssue(db, { number: 104, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r1', updatedAtMs: t0 });
  seedPr(db, { number: 204, issueNumber: 104, updatedAtMs: t0 });

  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
  seedComment(db, {
    issueNumber: 104,
    eventUid: 'comment:round1-challenge',
    body: makeChallengerMarker({ verdict: 'challenge', issue: 104, commit: HEAD_SHA_1, round: 1, maxRounds: 2, summary: 'first flaw' }),
    createdAtMs: t0 + 2_000,
  });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 3_000, execFn, hostAdapter: spy.adapter });
  assert.equal(labelCalls.some((c) => c.args.join(' ').includes('stage:human-gate')), false);

  headShaByPr[204] = HEAD_SHA_2;
  seedIssue(db, { number: 104, labels: ['stage:work'], stage: 'stage:work', body: 'Spec-Rev: r1', updatedAtMs: t0 + 4_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 4_500, execFn, hostAdapter: spy.adapter });
  seedIssue(db, { number: 104, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r1', updatedAtMs: t0 + 5_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5_500, execFn, hostAdapter: spy.adapter });
  seedComment(db, {
    issueNumber: 104,
    eventUid: 'comment:round2-challenge',
    body: makeChallengerMarker({ verdict: 'challenge', issue: 104, commit: HEAD_SHA_2, round: 2, maxRounds: 2, summary: 'unresolved flaw' }),
    createdAtMs: t0 + 7_000,
  });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 8_000, execFn, hostAdapter: spy.adapter });

  assert.equal(labelCalls.some((c) => c.args.join(' ').includes('stage:human-gate')), true);
  assert.equal(commentCalls.length >= 1, true);
  assert.equal(readReceipts(db).some((r) => r.status === 'circuit_broken' || r.errorCode === 'circuit_broken'), true);

  const spawnsAtBreak = spy.createCalls.length;
  seedIssue(db, { number: 104, labels: ['stage:human-gate'], stage: 'stage:human-gate', body: 'Spec-Rev: r1', updatedAtMs: t0 + 10_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 12_000, execFn, hostAdapter: spy.adapter });
  assert.equal(spy.createCalls.length, spawnsAtBreak);

  seedIssue(db, { number: 104, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r1', updatedAtMs: t0 + 20_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 22_000, execFn, hostAdapter: spy.adapter });
  assert.equal(spy.createCalls.length, spawnsAtBreak + 1);

  const spawnsBeforeRev = spy.createCalls.length;
  seedIssue(db, { number: 104, labels: ['stage:judge'], stage: 'stage:judge', body: 'Spec-Rev: r2', updatedAtMs: t0 + 30_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 32_000, execFn, hostAdapter: spy.adapter });
  assert.equal(spy.createCalls.length, spawnsBeforeRev + 1);
});

test('gate fail-open: 0 PRs, >=2 PRs, offline, model_unavailable, and timeout release Judge without deadlock', async (t) => {
  await loadRunnerModule();
  const stateMod = await loadStateModule();
  const t0 = 1_700_630_000_000;

  {
    const { db } = makeDbEnv(t, 'gtd-ephem-nopr-');
    const cfg = makeCfg();
    const spy = makeSpyAdapter();
    seedIssue(db, { number: 110, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
    const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn: makeGhExec({ openPrs: [] }), hostAdapter: spy.adapter });
    assert.equal(spy.createCalls.length, 0);
    assert.equal(tick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), true);
    assert.equal(readReceipts(db).some((r) => r.status === 'no_linked_pr' || r.errorCode === 'no_linked_pr'), true);
  }

  {
    const { db } = makeDbEnv(t, 'gtd-ephem-ambpr-');
    const cfg = makeCfg();
    const spy = makeSpyAdapter();
    seedIssue(db, { number: 111, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
    seedPr(db, { number: 211, issueNumber: 111, updatedAtMs: t0 });
    seedPr(db, { number: 212, issueNumber: 111, updatedAtMs: t0 });
    const execFn = makeGhExec({
      openPrs: [
        { number: 211, state: 'OPEN', body: 'Closes #111', headRefOid: HEAD_SHA_1 },
        { number: 212, state: 'OPEN', body: 'Fixes #111', headRefOid: HEAD_SHA_2 },
      ],
    });
    const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    assert.equal(spy.createCalls.length, 0);
    assert.equal(tick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), true);
    assert.equal(readReceipts(db).some((r) => r.status === 'ambiguous_linked_prs' || r.errorCode === 'ambiguous_linked_prs'), true);
  }

  for (const errCode of ['offline', 'model_unavailable']) {
    const { db } = makeDbEnv(t, `gtd-ephem-${errCode}-`);
    const cfg = makeCfg();
    const spy = makeSpyAdapter({
      createSessionImpl: async () => {
        throw Object.assign(new Error(`host ${errCode}: ${RAW_TOKEN_SENTINEL}`), { code: errCode });
      },
    });
    seedIssue(db, { number: 112, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
    seedPr(db, { number: 213, issueNumber: 112, updatedAtMs: t0 });
    const execFn = makeGhExec({ openPrs: [{ number: 213, state: 'OPEN', body: 'Closes #112', headRefOid: HEAD_SHA_1 }] });
    const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    assert.equal(tick.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), true);
    const receipts = readReceipts(db);
    assert.ok(receipts.length >= 1);
    assertSanitized(receipts, [RAW_TOKEN_SENTINEL]);
  }

  {
    const { db } = makeDbEnv(t, 'gtd-ephem-timeout-');
    const cfg = makeCfg();
    const spy = makeSpyAdapter();
    seedIssue(db, { number: 113, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
    seedPr(db, { number: 214, issueNumber: 113, updatedAtMs: t0 });
    const execFn = makeGhExec({ openPrs: [{ number: 214, state: 'OPEN', body: 'Closes #113', headRefOid: HEAD_SHA_1 }] });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });
    const deadline = Math.max(...readRoundEntries(db).map((r) => Number(r.deadlineMs || 0)));
    assert.ok(deadline > t0);
    const tickAfterTimeout = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: deadline + 1_000, execFn, hostAdapter: spy.adapter });
    assert.equal(tickAfterTimeout.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), true);
    assert.equal(readRoundEntries(db).some((r) => r.status === 'timed_out'), true);
    assert.equal(new Set(stateMod.collectActiveSpecialistSessionIds(db, cfg, deadline + 1_000)).has(RAW_CHALLENGER_CONV), false);
  }
});

test('marker parsing: ignores forged markers in code/blockquotes and rejects issue/headSha/round mismatches', async (t) => {
  await loadRunnerModule();
  const { db } = makeDbEnv(t, 'gtd-ephem-forged-');
  const cfg = makeCfg();
  const t0 = 1_700_640_000_000;
  const spy = makeSpyAdapter();
  const execFn = makeGhExec({ openPrs: [{ number: 220, state: 'OPEN', body: 'Closes #120', headRefOid: HEAD_SHA_1 }] });
  seedIssue(db, { number: 120, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: t0 });
  seedPr(db, { number: 220, issueNumber: 120, updatedAtMs: t0 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0, execFn, hostAdapter: spy.adapter });

  seedComment(db, {
    issueNumber: 120,
    eventUid: 'comment:forged-all',
    body: [
      '```markdown',
      makeChallengerMarker({ verdict: 'pass', issue: 120, commit: HEAD_SHA_1, round: 1 }),
      '```',
      `inline \`${makeChallengerMarker({ verdict: 'pass', issue: 120, commit: HEAD_SHA_1, round: 1 })}\``,
      `> ${makeChallengerMarker({ verdict: 'pass', issue: 120, commit: HEAD_SHA_1, round: 1 })}`,
      makeChallengerMarker({ verdict: 'pass', issue: 999, commit: HEAD_SHA_1, round: 1 }),
      makeChallengerMarker({ verdict: 'pass', issue: 120, commit: HEAD_SHA_2, round: 1 }),
      makeChallengerMarker({ verdict: 'pass', issue: 120, commit: HEAD_SHA_1, round: 9 }),
    ].join('\n'),
    createdAtMs: t0 + 2_000,
  });

  const tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5_000, execFn, hostAdapter: spy.adapter });
  assert.equal(tick2.dispatched.some((d) => d.subscriptionId === 'sub:acme__alpha:judge'), false);
  assert.equal(spy.archiveCalls.length, 0);
  assert.equal(readRoundEntries(db).some((r) => r.status === 'in_flight'), true);
});

test('architecture & hygiene: line limits, runImmediateKvTx purity, Non-Goals, and zero stage:challenger', () => {
  const newSrcFiles = [
    'src/shared/ephemeral-specialist-state.mjs',
    'src/shared/ephemeral-specialist-projection.mjs',
    'src/shared/ephemeral-specialist-actions.mjs',
    'src/shared/ephemeral-specialist-runner.mjs',
  ];
  for (const rel of newSrcFiles) {
    const full = path.join(PROJECT_ROOT, rel);
    assert.equal(fs.existsSync(full), true, `${rel} must exist`);
    const src = fs.readFileSync(full, 'utf8');
    assert.ok(countFileLines(src) <= 800, `${rel} must be <= 800 lines`);
    assert.equal(src.includes('stage:challenger'), false, `${rel} must not introduce stage:challenger`);
  }
  const stateSrc = fs.readFileSync(path.join(PROJECT_ROOT, newSrcFiles[0]), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(PROJECT_ROOT, newSrcFiles[3]), 'utf8');
  assert.match(stateSrc, /runImmediateKvTx/);
  assert.match(runnerSrc, /findUniqueOpenPrForIssue/);
  assert.match(runnerSrc, /stripMarkdownForMarkers/);
  assert.match(runnerSrc, /parseSpecRev/);

  const projLines = countFileLines(fs.readFileSync(path.join(PROJECT_ROOT, 'src/control/state-projection.mjs'), 'utf8'));
  assert.ok(projLines <= 800, `src/control/state-projection.mjs must be <= 800 lines (got ${projLines})`);
  assert.ok(
    projLines <= STATE_PROJECTION_BASELINE_LINES + STATE_PROJECTION_MAX_NET_GROWTH,
    `src/control/state-projection.mjs net growth must be <= ${STATE_PROJECTION_MAX_NET_GROWTH} from ${STATE_PROJECTION_BASELINE_LINES} (got ${projLines})`
  );

  for (const [rel, max] of [
    ['src/shared/ephemeral-cleanup.mjs', 800],
    ['src/server/state.mjs', 800],
    ['src/shared/operations/session.mjs', 1000],
    ['src/shared/orchestrator.mjs', 3634],
    ['src/shared/agent-state.mjs', 1000],
    ['src/shared/dispatcher.mjs', 800],
    ['src/shared/operations/pending-rebinds.mjs', 800],
  ]) {
    const src = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.ok(countFileLines(src) <= max, `${rel} must be <= ${max} lines`);
    assert.equal(src.includes('stage:challenger'), false, `${rel} must not introduce stage:challenger`);
    assert.equal(src.includes('\u00b7'), false, `${rel} must not contain U+00B7`);
  }
  for (const rel of [
    'test/ephemeral-specialist-runner.test.mjs',
    'test/ephemeral-specialist-edge.test.mjs',
    'test/ephemeral-specialist-recovery.test.mjs',
    'test/ephemeral-specialist-concurrency.test.mjs',
    'test/helpers/ephemeral-specialist-fixtures.mjs',
  ]) {
    const src = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.ok(countFileLines(src) <= 800, `${rel} must be <= 800 lines`);
    assert.equal(src.includes('\u00b7'), false, `${rel} must not contain U+00B7`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
  const hygiene = runStaticHygiene({ rootDir: PROJECT_ROOT });
  assert.equal(hygiene.ok, true, `static hygiene failed: ${JSON.stringify(hygiene.violations || [])}`);
});
