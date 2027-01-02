import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { evaluateAndDispatchRepo, processDueRetries } from '../src/shared/orchestrator.mjs';
import {
  createMockHostAdapter,
  installHostEnvIsolationHooks,
} from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const SCOPE_KEY = 'github.com|default|acme/app';
const T0 = 1_798_500_000_000;

function makeTempDb(t, prefix = 'gtd-cwrb-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  const db = new DispatchDb(dbPath);
  t.after(() => {
    db.close();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, secretsPath };
}

function makeWorkerSub({ respectLeases = true, claimReadback = false } = {}) {
  return {
    id: 'sub:worker-pool',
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
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:work'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['worker'],
      allowSelfWakeMarkers: true,
      respectLeases,
      ...(claimReadback ? { claimReadback: true } : {}),
    },
    poolMembers: Array.from({ length: 20 }, (_, i) => ({
      memberId: `worker-${i + 1}`,
      unit: `Worker-${i + 1}`,
      windowMode: 'ephemeral',
      conversationId: '',
      model: 'pro',
      fallbackModels: ['flash'],
      maxConcurrent: 5,
      enabled: true,
    })),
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
    maxConcurrent: 25,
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
    conversationId: 'conv-ctrl-batch',
    maxConcurrent: 25,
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

function upsertIssue(db, { number, labels, ts = T0 }) {
  const stage = labels.find((l) => l.startsWith('stage:')) || '';
  db.upsertRepoItem(
    {
      scopeKey: SCOPE_KEY,
      repo: 'acme/app',
      number,
      kind: 'issue',
      title: `Issue #${number}`,
      body: 'Spec-Rev: r1',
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

function makeActiveLeaseComment({ number, uid, unit = 'Worker-1', slot = 'default', ts = T0 }) {
  const payload = {
    issue: number,
    slot,
    unit,
    nonce: `nonce-${number}`,
    acquiredAt: new Date(ts).toISOString(),
    expiresAt: new Date(ts + 45 * 60_000).toISOString(),
    status: 'active',
  };
  return {
    event_uid: uid,
    event_type: 'comment',
    author_login: 'worker-bot',
    body: `<!-- factory:lease ${JSON.stringify(payload)} -->\nactive lease`,
    created_at_iso: new Date(ts).toISOString(),
    created_at_ms: ts,
  };
}

function makeReleasedLeaseComment({ number, uid, unit = 'Worker-1', slot = 'default', ts }) {
  const payload = {
    issue: number,
    slot,
    unit,
    nonce: `nonce-${number}`,
    status: 'released',
  };
  return {
    event_uid: uid,
    event_type: 'comment',
    author_login: 'worker-bot',
    body: `<!-- factory:lease ${JSON.stringify(payload)} -->\nreleased`,
    created_at_iso: new Date(ts).toISOString(),
    created_at_ms: ts,
  };
}

test('batch defer (N=14,15,16) preserves deferred Worker retries while dispatching trailing Control merge-queue wake, then converges on exit or commit', async (t) => {
  const matrix = [
    { count: 14, mode: 'skipped_leased', arm: 'exit', delivery: 'rework' },
    { count: 15, mode: 'skipped_leased', arm: 'exit', delivery: 'rework' },
    { count: 16, mode: 'skipped_leased', arm: 'exit', delivery: 'rework' },
    { count: 15, mode: 'skipped_leased', arm: 'commit', delivery: 'rework' },
    { count: 16, mode: 'skipped_leased', arm: 'commit', delivery: 'followup' },
    { count: 15, mode: 'claim_backoff', arm: 'exit', delivery: 'rework' },
    { count: 16, mode: 'claim_backoff', arm: 'commit', delivery: 'rework' },
  ];

  for (const [idx, sc] of matrix.entries()) {
    const { db, secretsPath } = makeTempDb(t, `gtd-cwrb-n${sc.count}-${idx}-`);
    const isClaimBackoff = sc.mode === 'claim_backoff';
    const workerSub = makeWorkerSub({
      respectLeases: true,
      claimReadback: false,
    });
    const judgeSub = makeJudgeSub();
    const controlSub = makeControlSub();
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo: 'acme/app', enabled: true }],
      subscriptions: [workerSub, judgeSub, controlSub],
    });

    let seq = 0;
    let failDispatch = false;
    let failLeasePost = false;
    const postedCommentsByNum = new Map();
    const dispatchedEventKeys = [];
    const dispatchExec = async () => {
      if (failDispatch) throw new Error('simulated transient host failure');
      seq += 1;
      return { stdout: JSON.stringify({ conversationId: `conv-batch-${idx}-${seq}` }), stderr: '' };
    };
    const hostAdapter = createMockHostAdapter({
      execFn: async (bin, args) => dispatchExec(bin, args),
    });
    const execFn = async (bin, args) => {
      const apiPath = args.find((a) => String(a).startsWith('/repos/') || String(a).startsWith('repos/')) || '';
      if (isClaimBackoff && apiPath) {
        const numMatch = apiPath.match(/\/issues\/(\d+)/);
        const num = numMatch ? Number(numMatch[1]) : 1;
        if (args.includes('POST') && apiPath.includes('/comments')) {
          if (failLeasePost) throw new Error('simulated GitHub 502 during lease claim');
          const bodyArg = args.find((a) => String(a).startsWith('body=')) || '';
          const entry = {
            id: 9000 + seq,
            body: bodyArg.slice('body='.length),
            created_at: new Date(T0 + seq * 1_000).toISOString(),
            user: { login: 'worker-bot' },
            html_url: `https://github.com/acme/app/issues/${num}#issuecomment-${9000 + seq}`,
          };
          seq += 1;
          const list = postedCommentsByNum.get(num) || [];
          list.push(entry);
          postedCommentsByNum.set(num, list);
          return { stdout: JSON.stringify(entry), stderr: '' };
        }
        if (apiPath.includes('/comments')) {
          return { stdout: JSON.stringify(postedCommentsByNum.get(num) || []), stderr: '' };
        }
        const currentItem = db.getRepoItem(SCOPE_KEY, num);
        const currentLabels = currentItem ? JSON.parse(currentItem.labels_json || '[]') : ['stage:work', 'P1'];
        return {
          stdout: JSON.stringify({
            number: num,
            state: 'open',
            title: `Issue #${num}`,
            labels: currentLabels.map((name) => ({ name })),
            assignees: [],
            updated_at: new Date(T0).toISOString(),
          }),
          stderr: '',
        };
      }
      return dispatchExec(bin, args);
    };

    const workerNumbers = Array.from({ length: sc.count }, (_, i) => i + 1);
    const controlNumber = 900;

    // t=T0: Seed N issues in stage:judge and 1 issue in stage:merge-queue; run initial poll so Judge/Control enter cleanly
    for (const num of workerNumbers) {
      upsertIssue(db, { number: num, labels: ['stage:judge', 'P1'], ts: T0 });
    }
    upsertIssue(db, { number: controlNumber, labels: ['stage:merge-queue', 'P1'], ts: T0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0, execFn, hostAdapter, secretsPath });
    for (const num of workerNumbers) {
      db.releaseOccupancy({ subscriptionId: judgeSub.id, scopeKey: SCOPE_KEY, number: num });
    }

    // t=T0+1s: N Worker wake markers fail transiently -> due at T0+16s
    const tWorkerWake = T0 + 1_000;
    for (const num of workerNumbers) {
      addComment(db, {
        number: num,
        uid: `comment:w-${num}`,
        body: `<!-- wake:worker:${sc.delivery} from=Judge -->\nworker wake #${num}`,
        createdAtMs: tWorkerWake,
      });
    }
    failDispatch = true;
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tWorkerWake, execFn, hostAdapter, secretsPath });

    // t=T0+2s: Independent Control merge-queue wake fails transiently -> due at T0+17s (after all N Worker rows!)
    const tCtrlWake = T0 + 2_000;
    addComment(db, {
      number: controlNumber,
      uid: 'comment:ctrl-mq',
      body: '<!-- wake:control:merge-queue from=Judge -->\nready to merge',
      createdAtMs: tCtrlWake,
    });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tCtrlWake, execFn, hostAdapter, secretsPath });
    failDispatch = false;

    const workerKeys = workerNumbers.map((num) => `wake:${workerSub.id}:${SCOPE_KEY}#${num}:comment:w-${num}:worker:${sc.delivery}`);
    const controlKey = `wake:${controlSub.id}:${SCOPE_KEY}#${controlNumber}:comment:ctrl-mq:control:merge-queue`;
    for (const key of workerKeys) {
      assert.equal(db.getDispatchByEventKey(key)?.status, 'failed');
      assert.equal(db.getDispatchByEventKey(key)?.next_retry_at, tWorkerWake + 15_000);
    }
    assert.equal(db.getDispatchByEventKey(controlKey)?.status, 'failed');
    assert.equal(db.getDispatchByEventKey(controlKey)?.next_retry_at, tCtrlWake + 15_000);

    // Move first N issues to stage:work with awaiting-commit blocker (active lease or claim_backoff), epoch stays 0
    if (isClaimBackoff) {
      cfg.subscriptions.find((s) => s.id === workerSub.id).rules.claimReadback = true;
      failLeasePost = true;
    }
    for (const num of workerNumbers) {
      if (!isClaimBackoff) {
        db.upsertRepoEvents(SCOPE_KEY, num, [
          makeActiveLeaseComment({ number: num, uid: `lease:active-${num}`, unit: `Worker-${num}`, ts: T0 + 10_000 }),
        ]);
      }
      upsertIssue(db, { number: num, labels: ['stage:work', 'P1'], ts: T0 + 15_000 });
    }

    // t=T0+18s and T0+78s: evaluateAndDispatchRepo -> processDueRetries
    for (const tickOffset of [18_000, 78_000]) {
      const nowMs = T0 + tickOffset;
      await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs, execFn, hostAdapter, secretsPath });
      const retryRes = await processDueRetries(db, cfg, { nowMs, execFn, hostAdapter, secretsPath });
      for (const r of retryRes) dispatchedEventKeys.push(r.eventKey);
      if (tickOffset === 18_000) {
        assert.equal(
          retryRes.filter((r) => r.eventKey === controlKey && r.status === 'sent').length,
          1,
          `N=${sc.count} (${sc.mode}): Control merge-queue wake must not starve on tick 1`
        );
      } else {
        assert.equal(retryRes.length, 0, `N=${sc.count} (${sc.mode}): Control must not double-send on tick 2`);
      }
      assert.equal(db.getDispatchByEventKey(controlKey)?.status, 'sent');
      for (const key of workerKeys) {
        const row = db.getDispatchByEventKey(key);
        assert.equal(row?.status, 'failed', `N=${sc.count} (${sc.mode}): deferred Worker retry must stay failed`);
        assert.equal(row?.next_retry_at, tWorkerWake + 15_000, `N=${sc.count} (${sc.mode}): deferred Worker next_retry_at must stay unchanged`);
      }
    }

    // Unblock lease/claim_backoff and test exit vs commit convergence
    failLeasePost = false;
    if (!isClaimBackoff) {
      for (const num of workerNumbers) {
        db.upsertRepoEvents(SCOPE_KEY, num, [
          makeReleasedLeaseComment({ number: num, uid: `lease:rel-${num}`, unit: `Worker-${num}`, ts: T0 + 120_000 }),
        ]);
      }
    }

    if (sc.arm === 'exit') {
      for (const num of workerNumbers) {
        upsertIssue(db, { number: num, labels: ['stage:judge', 'P1'], ts: T0 + 125_000 });
      }
      await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 130_000, execFn, hostAdapter, secretsPath });
      const retry1 = await processDueRetries(db, cfg, { nowMs: T0 + 130_000, execFn, hostAdapter, secretsPath });
      assert.equal(retry1.filter((r) => r.status === 'sent').length, Math.min(sc.count, 15));
      if (sc.count > 15) {
        const retry2 = await processDueRetries(db, cfg, { nowMs: T0 + 131_000, execFn, hostAdapter, secretsPath });
        assert.equal(retry2.filter((r) => r.status === 'sent').length, sc.count - 15);
      }
      for (const key of workerKeys) {
        assert.equal(db.getDispatchByEventKey(key)?.status, 'sent');
      }
    } else {
      await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 130_000, execFn, hostAdapter, secretsPath });
      for (const num of workerNumbers) {
        assert.equal(db.getLabelEpoch(workerSub.id, SCOPE_KEY, num, 'stage_rule')?.epoch, 1);
      }
      const postCommitRetries = await processDueRetries(db, cfg, { nowMs: T0 + 130_000, execFn, hostAdapter, secretsPath });
      assert.equal(postCommitRetries.length, 0);
      for (const key of workerKeys) {
        assert.equal(db.getDispatchByEventKey(key)?.status, 'skipped');
        assert.equal(db.getDispatchByEventKey(key)?.next_retry_at, 0);
      }
    }
  }
});

test('processDueRetries enforces per-tick actual dispatch cap (15), avoids same-tick duplicates, and bounds scan with cursor wrap-around (>150 deferred)', async (t) => {
  // 1. 20 ready executable retries: tick 1 dispatches exactly 15, tick 2 dispatches remaining 5, zero duplicates
  {
    const { db, secretsPath } = makeTempDb(t, 'gtd-cwrb-cap-');
    const controlSub = makeControlSub();
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo: 'acme/app', enabled: true }],
      subscriptions: [controlSub],
    });
    const execFn = async () => ({ stdout: JSON.stringify({ ok: true }), stderr: '' });
    const hostAdapter = createMockHostAdapter({ execFn });
    for (let i = 1; i <= 20; i += 1) {
      upsertIssue(db, { number: i, labels: ['stage:merge-queue', 'P1'], ts: T0 });
      addComment(db, {
        number: i,
        uid: `comment:c-${i}`,
        body: `<!-- wake:control:merge-queue from=Judge -->\ncap test #${i}`,
        createdAtMs: T0 + i * 100,
      });
      const eventKey = `wake:${controlSub.id}:${SCOPE_KEY}#${i}:comment:c-${i}:control:merge-queue`;
      db.claimDispatchEvent({
        eventKey,
        subscriptionId: controlSub.id,
        scopeKey: SCOPE_KEY,
        gitHost: 'github.com',
        accountId: 'default',
        repo: 'acme/app',
        number: i,
        unit: 'Control',
        slot: 'default',
        routeMode: 'per-role',
        ruleReason: 'wake:control:merge-queue',
        nowMs: T0,
      });
      db.updateDispatchStatus(eventKey, 'failed', { detail: 'transient', nextRetryAt: T0 + 10_000 + i }, T0);
    }

    const r1 = await processDueRetries(db, cfg, { nowMs: T0 + 20_000, execFn, hostAdapter, secretsPath });
    assert.equal(r1.length, 15, 'per-tick dispatch cap must remain 15');
    assert.equal(new Set(r1.map((r) => r.eventKey)).size, 15, 'no duplicate processing in same tick');

    const r2 = await processDueRetries(db, cfg, { nowMs: T0 + 21_000, execFn, hostAdapter, secretsPath });
    assert.equal(r2.length, 5, 'remaining 5 retries must complete on second tick');
    assert.equal(new Set([...r1, ...r2].map((r) => r.eventKey)).size, 20);
  }

  // 2. 160 deferred Worker retries (> 150 scan cap) + 1 Control retry at #161: bounded scan per tick + zero starvation across ticks
  {
    const { db, secretsPath } = makeTempDb(t, 'gtd-cwrb-wrap-');
    const workerSub = makeWorkerSub({ respectLeases: true });
    const controlSub = makeControlSub();
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo: 'acme/app', enabled: true }],
      subscriptions: [workerSub, controlSub],
    });
    const execFn = async () => ({ stdout: JSON.stringify({ ok: true }), stderr: '' });
    const hostAdapter = createMockHostAdapter({ execFn });

    for (let i = 1; i <= 160; i += 1) {
      upsertIssue(db, { number: i, labels: ['stage:work', 'P1'], ts: T0 });
      addComment(db, {
        number: i,
        uid: `comment:d-${i}`,
        body: `<!-- wake:worker:rework from=Judge -->\ndeferred #${i}`,
        createdAtMs: T0 + 1_000,
      });
      const eventKey = `wake:${workerSub.id}:${SCOPE_KEY}#${i}:comment:d-${i}:worker:rework`;
      db.claimDispatchEvent({
        eventKey,
        subscriptionId: workerSub.id,
        scopeKey: SCOPE_KEY,
        gitHost: 'github.com',
        accountId: 'default',
        repo: 'acme/app',
        number: i,
        unit: 'Worker',
        slot: 'default',
        routeMode: 'pool',
        ruleReason: 'wake:worker:rework',
        nowMs: T0,
      });
      db.updateDispatchStatus(eventKey, 'failed', { detail: 'transient', nextRetryAt: T0 + 16_000 }, T0);
    }

    const ctrlNum = 999;
    upsertIssue(db, { number: ctrlNum, labels: ['stage:merge-queue', 'P1'], ts: T0 });
    addComment(db, {
      number: ctrlNum,
      uid: 'comment:ctrl-tail',
      body: '<!-- wake:control:merge-queue from=Judge -->\ntail control wake',
      createdAtMs: T0 + 2_000,
    });
    const ctrlKey = `wake:${controlSub.id}:${SCOPE_KEY}#${ctrlNum}:comment:ctrl-tail:control:merge-queue`;
    db.claimDispatchEvent({
      eventKey: ctrlKey,
      subscriptionId: controlSub.id,
      scopeKey: SCOPE_KEY,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/app',
      number: ctrlNum,
      unit: 'Control',
      slot: 'default',
      routeMode: 'per-role',
      ruleReason: 'wake:control:merge-queue',
      nowMs: T0,
    });
    db.updateDispatchStatus(ctrlKey, 'failed', { detail: 'transient', nextRetryAt: T0 + 17_000 }, T0);

    // Tick 1 scans bounded 150 rows and saves cursor without starving #161 permanently
    const t1 = await processDueRetries(db, cfg, { nowMs: T0 + 20_000, execFn, hostAdapter, secretsPath });
    assert.equal(t1.length, 0);
    assert.ok(db.getKv('process_due_retries_cursor', null), 'bounded scan must persist cursor for next tick');

    // Tick 2 resumes past row 150 and dispatches #161 Control notification!
    const t2 = await processDueRetries(db, cfg, { nowMs: T0 + 21_000, execFn, hostAdapter, secretsPath });
    assert.equal(t2.filter((r) => r.eventKey === ctrlKey && r.status === 'sent').length, 1);
    assert.equal(db.getDispatchByEventKey(ctrlKey)?.status, 'sent');
  }
});
