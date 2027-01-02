import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { buildPresetSubscriptions } from '../src/shared/factory-init.mjs';
import { evaluateAndDispatchRepo, processDueRetries } from '../src/shared/orchestrator.mjs';
import {
  createMockHostAdapter,
  installHostEnvIsolationHooks,
} from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const SCOPE_KEY = 'github.com|default|acme/app';
const T0 = 1_798_500_000_000;

function makeTempDbPath(t, prefix = 'gtd-cwc-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  const openDbs = new Set();
  const openDb = () => {
    const db = new DispatchDb(dbPath);
    openDbs.add(db);
    return db;
  };
  const closeDb = (db) => {
    if (!db) return;
    openDbs.delete(db);
    db.close();
  };
  t.after(() => {
    for (const db of openDbs) {
      db.close();
    }
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, secretsPath, openDb, closeDb };
}

function makeWorkerSub({
  id = 'sub:worker-pool',
  allLabels = ['stage:work'],
  anyLabels = [],
  respectLeases = false,
  cooldownSec = 0,
  claimReadback = false,
} = {}) {
  const member = (memberId, unit) => ({
    memberId,
    unit,
    windowMode: 'ephemeral',
    conversationId: '',
    model: 'pro',
    fallbackModels: ['flash'],
    maxConcurrent: 1,
    enabled: true,
  });
  return {
    id,
    repo: 'acme/app',
    scopeKey: SCOPE_KEY,
    name: 'Worker Pool',
    unit: 'Worker',
    role: 'worker',
    enabled: true,
    routeMode: 'pool',
    model: 'pro',
    fallbackModels: ['flash'],
    playbookPath: 'factory/playbooks/worker.md',
    cooldownSec,
    rules: {
      itemKinds: ['issue'],
      allLabels,
      anyLabels,
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['worker'],
      allowSelfWakeMarkers: true,
      respectLeases,
      ...(claimReadback ? { claimReadback: true } : {}),
    },
    poolMembers: [member('worker-a', 'Worker-A'), member('worker-b', 'Worker-B')],
  };
}

function makeJudgeSub() {
  return {
    id: 'sub:judge',
    repo: 'acme/app',
    scopeKey: SCOPE_KEY,
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    enabled: true,
    routeMode: 'ephemeral',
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
}

function makeControlSub() {
  return {
    id: 'sub:control',
    repo: 'acme/app',
    scopeKey: SCOPE_KEY,
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-ctrl-cwc',
    maxConcurrent: 20,
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue', 'pr'],
      allLabels: ['stage:spec'],
      anyLabels: [],
      excludeLabels: ['叫停'],
      wakeAgentIds: ['control'],
      respectLeases: false,
    },
  };
}

function upsertIssue(db, { number, kind = 'issue', labels = ['stage:work', 'P1'], ts = T0 } = {}) {
  const stage = labels.find((l) => l.startsWith('stage:')) || '';
  db.upsertRepoItem(
    {
      scopeKey: SCOPE_KEY,
      repo: 'acme/app',
      number,
      kind,
      title: `Convergence #${number}`,
      state: 'open',
      labels,
      stage,
      priority: 'P1',
      priority_rank: 1,
      updated_at_ms: ts,
    },
    ts
  );
}

function addComment(db, { number, uid, author = 'judge-bot', body, createdAtMs }) {
  db.upsertRepoEvents(SCOPE_KEY, number, [
    {
      event_uid: uid,
      event_type: 'comment',
      author_login: author,
      body,
      created_at_iso: new Date(createdAtMs).toISOString(),
      created_at_ms: createdAtMs,
    },
  ]);
}

function makeExecRecorder() {
  let seq = 0;
  const execFn = async () => {
    seq += 1;
    return { stdout: JSON.stringify({ conversationId: `conv-cwc-${seq}` }), stderr: '' };
  };
  return { execFn, hostAdapter: createMockHostAdapter({ execFn }) };
}

function recordLegacyQueued(db, { eventKey, subId, unit = 'Worker', number, ruleReason, slot = 'default', nowMs }) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId: subId,
    scopeKey: SCOPE_KEY,
    repo: 'acme/app',
    number,
    unit,
    slot,
    routeMode: 'pool',
    ruleReason,
    nowMs,
  });
  db.updateDispatchStatus(eventKey, 'queued_busy', { detail: 'All pool members busy', unit, slot }, nowMs);
}

function recordLegacyFailedRetry(db, { eventKey, subId, unit = 'Worker', number, ruleReason, slot = 'default', nowMs, nextRetryAt }) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId: subId,
    scopeKey: SCOPE_KEY,
    repo: 'acme/app',
    number,
    unit,
    slot,
    routeMode: 'pool',
    ruleReason,
    nowMs,
  });
  db.updateDispatchStatus(
    eventKey,
    'failed',
    { detail: 'transient 503', retryCount: 1, nextRetryAt, unit, slot },
    nowMs
  );
}

test('upgrade reopen SQLite: legacy queued_busy rework/placeholder/blockquote are skipped while valid queues still send', async (t) => {
  const variants = [
    { name: 'allLabels+noLease', allLabels: ['stage:work'], anyLabels: [], respectLeases: false },
    { name: 'anyLabels+respectLeases', allLabels: [], anyLabels: ['stage:work', 'stage:fix'], respectLeases: true },
  ];

  for (const [idx, v] of variants.entries()) {
    const { secretsPath, openDb, closeDb } = makeTempDbPath(t, `gtd-cwc-qb-${idx}-`);
    const workerSub = makeWorkerSub({
      id: 'sub:worker-pool',
      allLabels: v.allLabels,
      anyLabels: v.anyLabels,
      respectLeases: v.respectLeases,
    });
    const judgeSub = makeJudgeSub();
    const controlSub = makeControlSub();
    const simpleCoder = { ...buildPresetSubscriptions('acme/app', 'simple', { scopeKey: SCOPE_KEY })[0], cooldownSec: 0, maxConcurrent: 5 };
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo: 'acme/app', enabled: true }],
      subscriptions: [workerSub, judgeSub, controlSub, simpleCoder],
    });
    const { execFn, hostAdapter } = makeExecRecorder();

    const db1 = openDb();
    // 1. Run work -> judge -> work (e2) and release occupancy + lease
    upsertIssue(db1, { number: 10, labels: ['stage:work', 'P1'], ts: T0 });
    await evaluateAndDispatchRepo(db1, cfg, cfg.repos[0], { nowMs: T0, execFn, hostAdapter, secretsPath });
    upsertIssue(db1, { number: 10, labels: ['stage:judge', 'P1'], ts: T0 + 10_000 });
    await evaluateAndDispatchRepo(db1, cfg, cfg.repos[0], { nowMs: T0 + 10_000, execFn, hostAdapter, secretsPath });

    const tReentry = T0 + 20_000;
    upsertIssue(db1, { number: 10, labels: ['stage:work', 'P1'], ts: tReentry });
    const reentryTick = await evaluateAndDispatchRepo(db1, cfg, cfg.repos[0], { nowMs: tReentry, execFn, hostAdapter, secretsPath });
    const e2Unit = reentryTick.dispatched.find((d) => d.subscriptionId === workerSub.id)?.unit || 'Worker-A';
    assert.equal(db1.getDispatchByEventKey(`rule:${workerSub.id}:${SCOPE_KEY}#10:e2`)?.status, 'sent');

    if (v.respectLeases) {
      addComment(db1, {
        number: 10,
        uid: 'comment:l-acq',
        author: 'worker-bot',
        body: `<!-- factory:lease ${JSON.stringify({ issue: 10, slot: 'default', unit: e2Unit, nonce: 'n10', acquiredAt: new Date(tReentry + 100).toISOString(), expiresAt: new Date(tReentry + 1_800_000).toISOString(), status: 'active' })} -->`,
        createdAtMs: tReentry + 100,
      });
      addComment(db1, {
        number: 10,
        uid: 'comment:l-rel',
        author: 'worker-bot',
        body: `<!-- factory:lease ${JSON.stringify({ issue: 10, slot: 'default', unit: e2Unit, nonce: 'n10', status: 'released' })} -->`,
        createdAtMs: tReentry + 500,
      });
    }
    db1.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 10 });

    // 2. Two other issues saturate the worker pool; legacy queued_busy rows recorded pre-upgrade
    upsertIssue(db1, { number: 11, labels: ['stage:work', 'P1'], ts: tReentry + 1_000 });
    upsertIssue(db1, { number: 12, labels: ['stage:work', 'P1'], ts: tReentry + 1_000 });
    await evaluateAndDispatchRepo(db1, cfg, cfg.repos[0], { nowMs: tReentry + 1_000, execFn, hostAdapter, secretsPath });

    const tQueued = tReentry + 1_200;
    addComment(db1, { number: 10, uid: 'comment:legacy-rw', author: 'judge-bot', body: '<!-- wake:worker:rework from=Judge -->\nrework', createdAtMs: tReentry + 1_000 });
    addComment(db1, { number: 10, uid: 'comment:legacy-dots', author: 'judge-bot', body: '<!-- wake:worker:... from=Judge -->\ndots', createdAtMs: tReentry + 1_100 });
    addComment(db1, { number: 10, uid: 'comment:legacy-quote', author: 'judge-bot', body: '> <!-- wake:worker:followup from=Control -->\nquoted', createdAtMs: tReentry + 1_150 });
    addComment(db1, { number: 10, uid: 'comment:legal-fu', author: 'control-bot', body: '<!-- wake:worker:followup from=Control -->\nvalid followup', createdAtMs: tReentry + 1_200 });

    const legacyReworkKey = `wake:${workerSub.id}:${SCOPE_KEY}#10:comment:legacy-rw:worker:rework`;
    const legacyDotsKey = `wake:${workerSub.id}:${SCOPE_KEY}#10:comment:legacy-dots:worker:...`;
    const legacyQuoteKey = `wake:${workerSub.id}:${SCOPE_KEY}#10:comment:legacy-quote:worker:followup`;
    const legalFollowupKey = `wake:${workerSub.id}:${SCOPE_KEY}#10:comment:legal-fu:worker:followup`;
    const simpleReworkKey = `wake:${simpleCoder.id}:${SCOPE_KEY}#13:comment:simple-rw:coder:rework`;

    recordLegacyQueued(db1, { eventKey: legacyReworkKey, subId: workerSub.id, number: 10, ruleReason: 'wake:worker:rework', nowMs: tQueued });
    recordLegacyQueued(db1, { eventKey: legacyDotsKey, subId: workerSub.id, number: 10, ruleReason: 'wake:worker:...', nowMs: tQueued + 1 });
    recordLegacyQueued(db1, { eventKey: legacyQuoteKey, subId: workerSub.id, number: 10, ruleReason: 'wake:worker:followup', nowMs: tQueued + 2 });
    recordLegacyQueued(db1, { eventKey: legalFollowupKey, subId: workerSub.id, number: 10, ruleReason: 'wake:worker:followup', nowMs: tQueued + 3 });

    // Control placeholder vs valid Control rework + simple preset rework + normal stage queue (#14)
    upsertIssue(db1, { number: 13, labels: ['P1'], ts: tQueued });
    upsertIssue(db1, { number: 14, labels: ['stage:work', 'P1'], ts: tQueued });
    upsertIssue(db1, { number: 15, labels: ['stage:spec', 'P1'], ts: tQueued });
    await evaluateAndDispatchRepo(db1, cfg, cfg.repos[0], { nowMs: tQueued + 5, execFn, hostAdapter, secretsPath });
    addComment(db1, { number: 15, uid: 'comment:ctrl-dots', author: 'judge-bot', body: '<!-- wake:control:... from=Judge -->\ndots', createdAtMs: tQueued + 8 });
    addComment(db1, { number: 15, uid: 'comment:ctrl-rw', author: 'judge-bot', body: '<!-- wake:control:rework from=Judge -->\nrework ctrl', createdAtMs: tQueued + 9 });
    const ctrlDotsKey2 = `wake:${controlSub.id}:${SCOPE_KEY}#15:comment:ctrl-dots:control:...`;
    const ctrlReworkKey2 = `wake:${controlSub.id}:${SCOPE_KEY}#15:comment:ctrl-rw:control:rework`;
    recordLegacyQueued(db1, { eventKey: ctrlDotsKey2, subId: controlSub.id, unit: 'Control', number: 15, ruleReason: 'wake:control:...', nowMs: tQueued + 10 });
    recordLegacyQueued(db1, { eventKey: ctrlReworkKey2, subId: controlSub.id, unit: 'Control', number: 15, ruleReason: 'wake:control:rework', nowMs: tQueued + 11 });
    recordLegacyQueued(db1, { eventKey: simpleReworkKey, subId: simpleCoder.id, unit: 'Coder', number: 13, ruleReason: 'wake:coder:rework', nowMs: tQueued + 12 });

    // Close DB before reopening to simulate process upgrade
    closeDb(db1);

    const db2 = openDb();
    // Free Worker-B and Control on #15 (release #11, #12, #13, #15 occupancy cleanly)
    db2.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 11 });
    db2.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 12 });
    db2.releaseOccupancy({ subscriptionId: simpleCoder.id, scopeKey: SCOPE_KEY });
    db2.releaseOccupancy({ subscriptionId: controlSub.id, scopeKey: SCOPE_KEY, number: 15 });
    upsertIssue(db2, { number: 11, labels: ['stage:done'], ts: tQueued + 5_000 });
    upsertIssue(db2, { number: 12, labels: ['stage:done'], ts: tQueued + 5_000 });
    upsertIssue(db2, { number: 13, labels: ['P1'], ts: tQueued + 5_000 });

    const postTick = await evaluateAndDispatchRepo(db2, cfg, cfg.repos[0], {
      nowMs: tQueued + 6_000,
      execFn,
      hostAdapter,
      secretsPath,
    });

    // Legacy rework, placeholder dots, and quoted followup are suppressed to skipped
    for (const k of [legacyReworkKey, legacyDotsKey, legacyQuoteKey, ctrlDotsKey2]) {
      const row = db2.getDispatchByEventKey(k);
      assert.equal(row?.status, 'skipped', `${v.name}: expected skipped for ${k}, got ${row?.status}`);
      assert.equal(row?.next_retry_at, 0);
    }
    assert.equal(db2.getDispatchByEventKey(`rule:${workerSub.id}:${SCOPE_KEY}#10:e2`)?.status, 'sent');

    // Positive controls: legal followup, normal stage queue (#14), Control rework, and simple preset rework all sent
    assert.equal(db2.getDispatchByEventKey(legalFollowupKey)?.status, 'sent', `${v.name}: valid followup must send`);
    assert.equal(db2.getDispatchByEventKey(`rule:${workerSub.id}:${SCOPE_KEY}#14:e1`)?.status, 'sent', `${v.name}: stage queue #14 must send`);
    assert.equal(db2.getDispatchByEventKey(ctrlReworkKey2)?.status, 'sent', `${v.name}: wake:control:rework must send`);
    assert.equal(db2.getDispatchByEventKey(simpleReworkKey)?.status, 'sent', `${v.name}: simple matchAllOpen rework must send`);
    assert.equal(
      postTick.dispatched.some((d) => d.eventKey === legacyReworkKey),
      false,
      `${v.name}: suppressed rework must not appear in dispatched`
    );
    closeDb(db2);
  }
});

test('upgrade reopen SQLite: processDueRetries skips legacy rework/placeholders/blockquotes while retrying valid wakes', async (t) => {
  const { secretsPath, openDb, closeDb } = makeTempDbPath(t, 'gtd-cwc-retry-');
  const workerSub = makeWorkerSub({ respectLeases: false });
  const judgeSub = makeJudgeSub();
  const controlSub = makeControlSub();
  const simpleCoder = { ...buildPresetSubscriptions('acme/app', 'simple', { scopeKey: SCOPE_KEY })[0], cooldownSec: 0, maxConcurrent: 5 };
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ repo: 'acme/app', enabled: true }],
    subscriptions: [workerSub, judgeSub, controlSub, simpleCoder],
  });
  const { execFn, hostAdapter } = makeExecRecorder();

  const db1 = openDb();
  // #20 enters stage:work (e1) and stays in stage:work
  upsertIssue(db1, { number: 20, labels: ['stage:work', 'P1'], ts: T0 });
  await evaluateAndDispatchRepo(db1, cfg, cfg.repos[0], { nowMs: T0, execFn, hostAdapter, secretsPath });
  db1.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 20 });

  // #21 enters stage:work (e1) then exits to stage:judge (epoch=1, !matchesStageRule)
  upsertIssue(db1, { number: 21, labels: ['stage:work', 'P1'], ts: T0 });
  await evaluateAndDispatchRepo(db1, cfg, cfg.repos[0], { nowMs: T0, execFn, hostAdapter, secretsPath });
  db1.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 21 });
  upsertIssue(db1, { number: 21, labels: ['stage:judge', 'P1'], ts: T0 + 5_000 });
  await evaluateAndDispatchRepo(db1, cfg, cfg.repos[0], { nowMs: T0 + 5_000, execFn, hostAdapter, secretsPath });

  // #22 is first seen in stage:judge (epoch=0, !matchesStageRule)
  upsertIssue(db1, { number: 22, labels: ['stage:judge', 'P1'], ts: T0 });
  // #23 is simple preset open issue (initial enter + release so Coder is free for retry)
  upsertIssue(db1, { number: 23, labels: ['P1'], ts: T0 });
  await evaluateAndDispatchRepo(db1, cfg, cfg.repos[0], { nowMs: T0, execFn, hostAdapter, secretsPath });
  db1.releaseOccupancy({ subscriptionId: simpleCoder.id, scopeKey: SCOPE_KEY, number: 23 });

  addComment(db1, { number: 20, uid: 'comment:r20-rw', body: '<!-- wake:worker:rework from=Judge -->\nrework', createdAtMs: T0 + 1_000 });
  addComment(db1, { number: 20, uid: 'comment:r20-dots', body: '<!-- wake:worker:... from=Judge -->\ndots', createdAtMs: T0 + 1_100 });
  addComment(db1, { number: 20, uid: 'comment:r20-quote', body: '> <!-- wake:worker:followup from=Control -->\nquoted', createdAtMs: T0 + 1_200 });
  addComment(db1, { number: 20, uid: 'comment:r20-fu', author: 'control-bot', body: '<!-- wake:worker:followup from=Control -->\nvalid followup', createdAtMs: T0 + 1_300 });
  addComment(db1, { number: 21, uid: 'comment:r21-rw', body: '<!-- wake:worker:rework from=Judge -->\nhist rework', createdAtMs: T0 + 6_000 });
  addComment(db1, { number: 22, uid: 'comment:r22-rw', body: '<!-- wake:worker:rework from=Judge -->\nepoch0 rework', createdAtMs: T0 + 6_000 });

  const dueAt = T0 + 10_000;
  const kWorkRework = `wake:${workerSub.id}:${SCOPE_KEY}#20:comment:r20-rw:worker:rework`;
  const kWorkDots = `wake:${workerSub.id}:${SCOPE_KEY}#20:comment:r20-dots:worker:...`;
  const kWorkQuote = `wake:${workerSub.id}:${SCOPE_KEY}#20:comment:r20-quote:worker:followup`;
  const kWorkFollowup = `wake:${workerSub.id}:${SCOPE_KEY}#20:comment:r20-fu:worker:followup`;
  const kExitedRework = `wake:${workerSub.id}:${SCOPE_KEY}#21:comment:r21-rw:worker:rework`;
  const kEpoch0Rework = `wake:${workerSub.id}:${SCOPE_KEY}#22:comment:r22-rw:worker:rework`;
  const kCtrlDots = `wake:${controlSub.id}:${SCOPE_KEY}#20:comment:ctrl-dots:control:..`;
  const kCtrlMerge = `wake:${controlSub.id}:${SCOPE_KEY}#20:comment:ctrl-mq:control:merge-queue`;
  const kSimpleRework = `wake:${simpleCoder.id}:${SCOPE_KEY}#23:comment:s23-rw:coder:rework`;

  recordLegacyFailedRetry(db1, { eventKey: kWorkRework, subId: workerSub.id, number: 20, ruleReason: 'wake:worker:rework', nowMs: T0 + 2_000, nextRetryAt: dueAt });
  recordLegacyFailedRetry(db1, { eventKey: kWorkDots, subId: workerSub.id, number: 20, ruleReason: 'wake:worker:...', nowMs: T0 + 2_000, nextRetryAt: dueAt });
  recordLegacyFailedRetry(db1, { eventKey: kWorkQuote, subId: workerSub.id, number: 20, ruleReason: 'wake:worker:followup', nowMs: T0 + 2_000, nextRetryAt: dueAt });
  recordLegacyFailedRetry(db1, { eventKey: kWorkFollowup, subId: workerSub.id, number: 20, ruleReason: 'wake:worker:followup', nowMs: T0 + 2_000, nextRetryAt: dueAt });
  recordLegacyFailedRetry(db1, { eventKey: kExitedRework, subId: workerSub.id, number: 21, ruleReason: 'wake:worker:rework', nowMs: T0 + 7_000, nextRetryAt: dueAt });
  recordLegacyFailedRetry(db1, { eventKey: kEpoch0Rework, subId: workerSub.id, number: 22, ruleReason: 'wake:worker:rework', nowMs: T0 + 7_000, nextRetryAt: dueAt });
  recordLegacyFailedRetry(db1, { eventKey: kCtrlDots, subId: controlSub.id, unit: 'Control', number: 20, ruleReason: 'wake:control:..', nowMs: T0 + 2_000, nextRetryAt: dueAt });
  recordLegacyFailedRetry(db1, { eventKey: kCtrlMerge, subId: controlSub.id, unit: 'Control', number: 20, ruleReason: 'wake:control:merge-queue', nowMs: T0 + 2_000, nextRetryAt: dueAt });
  recordLegacyFailedRetry(db1, { eventKey: kSimpleRework, subId: simpleCoder.id, unit: 'Coder', number: 23, ruleReason: 'wake:coder:rework', nowMs: T0 + 2_000, nextRetryAt: dueAt });

  closeDb(db1);

  const db2 = openDb();
  // Normal poll before dueAt must not dispatch suppressed items
  const pollBefore = await evaluateAndDispatchRepo(db2, cfg, cfg.repos[0], { nowMs: T0 + 8_000, execFn, hostAdapter, secretsPath });
  assert.equal(pollBefore.dispatched.filter((d) => d.eventKey === kWorkRework).length, 0);

  const retried = await processDueRetries(db2, cfg, { nowMs: dueAt + 1_000, execFn, hostAdapter, secretsPath });
  const sentKeys = new Set(retried.filter((r) => r.status === 'sent').map((r) => r.eventKey));

  for (const skippedKey of [kWorkRework, kWorkDots, kWorkQuote, kExitedRework, kCtrlDots]) {
    assert.equal(sentKeys.has(skippedKey), false, `Suppressed retry must not send: ${skippedKey}`);
    const row = db2.getDispatchByEventKey(skippedKey);
    assert.equal(row?.status, 'skipped', `Expected skipped for ${skippedKey}, got ${row?.status}`);
    assert.equal(row?.next_retry_at, 0);
  }

  for (const validKey of [kWorkFollowup, kEpoch0Rework, kCtrlMerge, kSimpleRework]) {
    assert.equal(sentKeys.has(validKey), true, `Valid retry must send: ${validKey}`);
    assert.equal(db2.getDispatchByEventKey(validKey)?.status, 'sent');
  }
  closeDb(db2);
});

test('full new version: queued_busy and failed followup from e2 converge on committed e3 (including slot suffix) while leaving sent/in-flight untouched and never swallowing on uncommitted cooldown', async (t) => {
  const { secretsPath, openDb, closeDb } = makeTempDbPath(t, 'gtd-cwc-reentry-');
  const workerSub = makeWorkerSub({ cooldownSec: 60, respectLeases: false });
  const judgeSub = makeJudgeSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ repo: 'acme/app', enabled: true }],
    subscriptions: [workerSub, judgeSub],
  });
  const { execFn, hostAdapter } = makeExecRecorder();

  const db = openDb();
  // 1. e1 -> stage:judge -> e2 on #30
  upsertIssue(db, { number: 30, labels: ['stage:work', 'P1'], ts: T0 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0, execFn, hostAdapter, secretsPath });
  upsertIssue(db, { number: 30, labels: ['stage:judge', 'P1'], ts: T0 + 120_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 120_000, execFn, hostAdapter, secretsPath });
  upsertIssue(db, { number: 30, labels: ['stage:work', 'P1'], ts: T0 + 240_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 240_000, execFn, hostAdapter, secretsPath });

  // Already-sent clarify during e2 must stay 'sent' across e3
  db.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 30 });
  addComment(db, { number: 30, uid: 'comment:e2-clarify', author: 'control-bot', body: '<!-- wake:worker:clarify from=Control -->\nclarify', createdAtMs: T0 + 250_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 310_000, execFn, hostAdapter, secretsPath });
  const clarifyKey = `wake:${workerSub.id}:${SCOPE_KEY}#30:comment:e2-clarify:worker:clarify`;
  assert.equal(db.getDispatchByEventKey(clarifyKey)?.status, 'sent');
  db.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 30 });

  // Saturate pool with #31 and #32 so followup enters queued_busy during e2
  upsertIssue(db, { number: 31, labels: ['stage:work', 'P1'], ts: T0 + 320_000 });
  upsertIssue(db, { number: 32, labels: ['stage:work', 'P1'], ts: T0 + 320_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 320_000, execFn, hostAdapter, secretsPath });

  addComment(db, { number: 30, uid: 'comment:e2-followup', author: 'control-bot', body: '<!-- wake:worker:followup from=Control -->\nqueued followup', createdAtMs: T0 + 321_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 322_000, execFn, hostAdapter, secretsPath });
  const followupBaseKey = `wake:${workerSub.id}:${SCOPE_KEY}#30:comment:e2-followup:worker:followup`;
  assert.equal(db.getDispatchByEventKey(followupBaseKey)?.status, 'queued_busy');

  // Also add a slot-suffixed queued_busy wake and a failed-retry wake from e2, plus an in-flight pending_pane wake
  addComment(db, { number: 30, uid: 'comment:e2-fu-slot', author: 'control-bot', body: '<!-- wake:worker:followup from=Control -->\nslot followup', createdAtMs: T0 + 323_000 });
  const slotFollowupKey = `wake:${workerSub.id}:${SCOPE_KEY}#30:comment:e2-fu-slot:worker:followup:worker-b`;
  recordLegacyQueued(db, { eventKey: slotFollowupKey, subId: workerSub.id, unit: 'Worker-B', slot: 'worker-b', number: 30, ruleReason: 'wake:worker:followup', nowMs: T0 + 323_500 });
  // Co-existing sent and in-flight slots must remain untouched
  const slotSentKey = `wake:${workerSub.id}:${SCOPE_KEY}#30:comment:e2-fu-slot:worker:followup:worker-a`;
  db.claimDispatchEvent({ eventKey: slotSentKey, subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, repo: 'acme/app', number: 30, unit: 'Worker-A', slot: 'worker-a', ruleReason: 'wake:worker:followup', nowMs: T0 + 323_500 });
  db.updateDispatchStatus(slotSentKey, 'sent', { detail: 'already sent' }, T0 + 323_500);
  const slotInflightKey = `wake:${workerSub.id}:${SCOPE_KEY}#30:comment:e2-fu-slot:worker:followup:candidate-c`;
  db.claimDispatchEvent({ eventKey: slotInflightKey, subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, repo: 'acme/app', number: 30, unit: 'Worker-C', slot: 'candidate-c', ruleReason: 'wake:worker:followup', nowMs: T0 + 323_500 });
  db.updateDispatchStatus(slotInflightKey, 'pending_pane', { detail: 'in-flight pane' }, T0 + 323_500);

  addComment(db, { number: 30, uid: 'comment:e2-fu-failed', author: 'control-bot', body: '<!-- wake:worker:followup from=Control -->\nfailed followup', createdAtMs: T0 + 324_000 });
  const failedFollowupKey = `wake:${workerSub.id}:${SCOPE_KEY}#30:comment:e2-fu-failed:worker:followup`;
  recordLegacyFailedRetry(db, { eventKey: failedFollowupKey, subId: workerSub.id, number: 30, ruleReason: 'wake:worker:followup', nowMs: T0 + 324_500, nextRetryAt: T0 + 500_000 });

  // Move out to stage:judge then back to stage:work BEFORE cooldown expires -> uncommitted e3 must NOT swallow pending wakes!
  upsertIssue(db, { number: 30, labels: ['stage:judge', 'P1'], ts: T0 + 330_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 330_000, execFn, hostAdapter, secretsPath });
  // Free pool so e3 can attempt dispatch (hits cooldown at T0 + 335_000 < T0 + 310_000 + 60_000)
  db.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 31 });
  db.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 32 });
  upsertIssue(db, { number: 31, labels: ['stage:done'], ts: T0 + 335_000 });
  upsertIssue(db, { number: 32, labels: ['stage:done'], ts: T0 + 335_000 });

  upsertIssue(db, { number: 30, labels: ['stage:work', 'P1'], ts: T0 + 335_000 });
  const cooldownTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 335_000, execFn, hostAdapter, secretsPath });
  assert.equal(cooldownTick.dispatched.find((d) => d.subscriptionId === workerSub.id)?.status, 'cooldown');
  assert.equal(db.getDispatchByEventKey(followupBaseKey)?.status, 'queued_busy', 'cooldown must not swallow queued_busy followup');
  assert.equal(db.getDispatchByEventKey(slotFollowupKey)?.status, 'queued_busy', 'cooldown must not swallow slot queued_busy');
  assert.equal(db.getDispatchByEventKey(failedFollowupKey)?.status, 'failed', 'cooldown must not swallow failed retry');

  // After cooldown elapses, e3 commits and converges all pending e2 followups while keeping sent rows intact
  const e3Tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 400_000, execFn, hostAdapter, secretsPath });
  assert.equal(e3Tick.dispatched.filter((d) => d.subscriptionId === workerSub.id && d.status === 'sent').length, 1);
  assert.equal(db.getDispatchByEventKey(`rule:${workerSub.id}:${SCOPE_KEY}#30:e3`)?.status, 'sent');

  for (const k of [followupBaseKey, slotFollowupKey, failedFollowupKey]) {
    const row = db.getDispatchByEventKey(k);
    assert.equal(row?.status, 'skipped', `Committed e3 must converge ${k} to skipped, got ${row?.status}`);
    assert.equal(row?.next_retry_at, 0);
  }
  assert.equal(db.getDispatchByEventKey(clarifyKey)?.status, 'sent', 'Sent clarify must not be overwritten');
  assert.equal(db.getDispatchByEventKey(slotSentKey)?.status, 'sent', 'Sent slot row must not be overwritten');
  assert.equal(db.getDispatchByEventKey(slotInflightKey)?.status, 'pending_pane', 'In-flight slot row must not be overwritten');

  // Reopen SQLite, release Worker lock, poll and run processDueRetries -> zero duplicate dispatches!
  closeDb(db);
  const dbReopen = openDb();
  dbReopen.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 30 });
  const afterReleaseTick = await evaluateAndDispatchRepo(dbReopen, cfg, cfg.repos[0], { nowMs: T0 + 510_000, execFn, hostAdapter, secretsPath });
  assert.equal(afterReleaseTick.dispatched.filter((d) => d.subscriptionId === workerSub.id).length, 0);
  const dueRes = await processDueRetries(dbReopen, cfg, { nowMs: T0 + 510_000, execFn, hostAdapter, secretsPath });
  assert.equal(dueRes.length, 0);
  closeDb(dbReopen);
});

test('scope boundary: !matchesStageRule && epoch===0 never writes superseded_by_stage_rule, while epoch>0 after leaving stage stays suppressed', async (t) => {
  const { secretsPath, openDb, closeDb } = makeTempDbPath(t, 'gtd-cwc-epoch0-');
  const workerSub = makeWorkerSub({ respectLeases: false });
  const judgeSub = makeJudgeSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ repo: 'acme/app', enabled: true }],
    subscriptions: [workerSub, judgeSub],
  });
  const { execFn, hostAdapter } = makeExecRecorder();

  const db = openDb();
  // #40 first seen in stage:judge (Worker never matched -> stage_rule epoch=0)
  upsertIssue(db, { number: 40, labels: ['stage:judge', 'P1'], ts: T0 });
  addComment(db, { number: 40, uid: 'comment:j40-rw', author: 'judge-bot', body: '<!-- wake:worker:rework from=Judge -->\nepoch 0 wake', createdAtMs: T0 + 1_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 2_000, execFn, hostAdapter, secretsPath });

  const epoch0Key = `wake:${workerSub.id}:${SCOPE_KEY}#40:comment:j40-rw:worker:rework`;
  const epoch0Row = db.getDispatchByEventKey(epoch0Key);
  assert.equal(db.getLabelEpoch(workerSub.id, SCOPE_KEY, 40, 'stage_rule')?.epoch, 0);
  assert.notEqual(epoch0Row?.status, 'skipped', 'epoch=0 & unmatched must not write skipped/superseded_by_stage_rule');
  assert.notEqual(epoch0Row?.rule_reason, 'superseded_by_stage_rule');
  assert.equal(epoch0Row?.status, 'sent');

  // Contrast: #41 entered stage:work (epoch=1), moved to stage:judge, then historical wake:worker:rework arrives
  upsertIssue(db, { number: 41, labels: ['stage:work', 'P1'], ts: T0 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0, execFn, hostAdapter, secretsPath });
  db.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 41 });
  upsertIssue(db, { number: 41, labels: ['stage:judge', 'P1'], ts: T0 + 10_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 10_000, execFn, hostAdapter, secretsPath });
  assert.equal(db.getLabelEpoch(workerSub.id, SCOPE_KEY, 41, 'stage_rule')?.epoch, 1);

  addComment(db, { number: 41, uid: 'comment:j41-rw', author: 'judge-bot', body: '<!-- wake:worker:rework from=Judge -->\nhistorical rework after leave', createdAtMs: T0 + 12_000 });
  const exitedTick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 15_000, execFn, hostAdapter, secretsPath });
  const exitedTick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 20_000, execFn, hostAdapter, secretsPath });
  assert.equal(exitedTick1.dispatched.filter((d) => d.subscriptionId === workerSub.id).length, 0);
  assert.equal(exitedTick2.dispatched.filter((d) => d.subscriptionId === workerSub.id).length, 0);
  const histRow = db.getDispatchByEventKey(`wake:${workerSub.id}:${SCOPE_KEY}#41:comment:j41-rw:worker:rework`);
  assert.equal(histRow?.status, 'skipped');
  assert.equal(histRow?.rule_reason, 'superseded_by_stage_rule');
  closeDb(db);
});
