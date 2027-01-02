import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { buildPresetSubscriptions } from '../src/shared/factory-init.mjs';
import { parseWakeMarkers } from '../src/shared/factory-protocol.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import {
  WATCHDOG_RETRY_EPOCH_KEY,
  recordWatchdogRetryEpochs,
} from '../src/shared/rework-watchdog.mjs';
import { evaluateEventTriggers } from '../src/shared/rule-engine.mjs';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import {
  createMockHostAdapter,
  installHostEnvIsolationHooks,
} from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const SCOPE_KEY = 'github.com|default|acme/app';
const T0 = 1_798_427_000_000;

function makeTempEnv(t, prefix = 'gtd-cwp-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  const secretsPath = path.join(dir, 'channel-secrets.json');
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

function makeWorkerPoolSub({
  id = 'sub:worker-pool',
  cooldownSec = 0,
  allLabels = ['stage:work'],
  anyLabels = [],
  respectLeases = true,
  claimReadback = false,
  watchMentions = [],
  scopeKey = SCOPE_KEY,
  githubAccountId = '',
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
    scopeKey,
    ...(githubAccountId ? { githubAccountId } : {}),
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
      watchMentions,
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

function makeControlSub({ allLabels = ['stage:spec'], anyLabels = [] } = {}) {
  return {
    id: 'sub:control',
    repo: 'acme/app',
    scopeKey: SCOPE_KEY,
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-ctrl-476',
    maxConcurrent: 20,
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue', 'pr'],
      allLabels,
      anyLabels,
      excludeLabels: ['叫停'],
      wakeAgentIds: ['control'],
      respectLeases: false,
    },
  };
}

function upsertIssue(db, {
  scopeKey = SCOPE_KEY,
  number = 476,
  kind = 'issue',
  labels = ['stage:work', 'P1'],
  ts = T0,
} = {}) {
  const stage = labels.find((l) => l.startsWith('stage:')) || '';
  db.upsertRepoItem(
    {
      scopeKey,
      repo: 'acme/app',
      number,
      kind,
      title: `Causal wake #${number}`,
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

function addComment(db, { scopeKey = SCOPE_KEY, number = 476, uid, author = 'judge-bot', body, createdAtMs }) {
  db.upsertRepoEvents(scopeKey, number, [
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
    return { stdout: JSON.stringify({ conversationId: `conv-${seq}` }), stderr: '' };
  };
  return { execFn, hostAdapter: createMockHostAdapter({ execFn }) };
}

function isSuppressedRow(row) {
  if (!row || row.status !== 'skipped') return false;
  return (
    row.rule_reason === 'superseded_by_stage_rule' ||
    String(row.detail || '').includes('superseded_by_stage_rule')
  );
}

test('parseWakeMarkers rejects ellipsis, all-dot, and double-dot placeholder tokens while keeping valid tokens', () => {
  const invalidSamples = [
    '<!-- wake:control:... -->',
    '<!-- wake:judge:... -->',
    '<!-- wake:planner:... -->',
    '<!-- wake:worker:... -->',
    '<!-- wake:control:... from=Judge -->',
    '<!-- wake:worker:. -->',
    '<!-- wake:worker:.. -->',
    '<!-- wake:worker:.... -->',
    '<!-- wake:worker:foo..bar -->',
    '<!-- wake:worker:rework... -->',
    '<!-- wake:worker:...rework -->',
  ];
  for (const sample of invalidSamples) {
    assert.deepEqual(parseWakeMarkers(sample), [], `Expected placeholder rejected: ${sample}`);
  }

  const validBody = [
    '<!-- wake:control:merge-queue -->',
    '<!-- wake:control:merge -->',
    '<!-- wake:control:merge-ready -->',
    '<!-- wake:control:w47 -->',
    '<!-- wake:control:clarify from=Worker-A -->',
    '<!-- wake:control:triage from=Sensor -->',
    '<!-- wake:control:cycle from=Sensor -->',
    '<!-- wake:control:rework from=Judge -->',
    '<!-- wake:worker:followup from=Control -->',
    '<!-- wake:worker:v1.2 from=Control -->',
  ].join('\n');
  assert.deepEqual(
    parseWakeMarkers(validBody).map((m) => `${m.agentId}:${m.delivery}`),
    [
      'control:merge-queue',
      'control:merge',
      'control:merge-ready',
      'control:w47',
      'control:clarify',
      'control:triage',
      'control:cycle',
      'control:rework',
      'worker:followup',
      'worker:v1.2',
    ]
  );
});

test('parseWakeMarkers strips unclosed Markdown fences and blockquote lines fail-closed and blocks dispatch', async (t) => {
  const rejected = [
    ['unclosed backtick fence', '```md\nconst x = 1;\n<!-- wake:worker:followup from=Control -->'],
    ['unclosed tilde fence', '~~~yaml\nkey: val\n<!-- wake:worker:followup from=Control -->'],
    ['single blockquote', '> <!-- wake:worker:followup from=Control -->'],
    ['nested blockquote', '> > <!-- wake:worker:followup from=Control -->'],
    ['list-wrapped blockquote', '- > <!-- wake:worker:followup from=Control -->'],
  ];
  for (const [label, body] of rejected) {
    assert.deepEqual(parseWakeMarkers(body), [], `Expected ${label} marker to be stripped`);
  }

  const mixedBody = '> <!-- wake:worker:quoted from=Judge -->\n\n<!-- wake:worker:real-followup from=Control -->';
  assert.deepEqual(
    parseWakeMarkers(mixedBody).map((m) => `${m.agentId}:${m.delivery}`),
    ['worker:real-followup']
  );

  const { db, secretsPath } = makeTempEnv(t, 'gtd-cwp-md-');
  const workerSub = makeWorkerPoolSub({ respectLeases: false });
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ repo: 'acme/app', enabled: true }],
    subscriptions: [workerSub],
  });
  const { execFn, hostAdapter } = makeExecRecorder();

  upsertIssue(db, { number: 101, labels: ['stage:work', 'P1'], ts: T0 });
  const tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0, execFn, hostAdapter, secretsPath });
  assert.equal(tick1.dispatched.filter((d) => d.status === 'sent').length, 1);

  db.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 101 });
  addComment(db, {
    number: 101,
    uid: 'comment:unclosed-fence',
    author: 'control-bot',
    body: '```markdown\nunclosed\n<!-- wake:worker:followup from=Control -->',
    createdAtMs: T0 + 5_000,
  });
  addComment(db, {
    number: 101,
    uid: 'comment:blockquote',
    author: 'control-bot',
    body: '> <!-- wake:worker:clarify from=Control -->\nquoted example',
    createdAtMs: T0 + 6_000,
  });
  const tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: T0 + 10_000,
    execFn,
    hostAdapter,
    secretsPath,
  });
  assert.equal(
    tick2.dispatched.filter((d) => d.subscriptionId === workerSub.id).length,
    0,
    'Unclosed fence and blockquote wake markers must not dispatch Worker'
  );
});

test('#465/#472 sequence: delayed wake:worker:rework (0.4s-2s) and historical rework never double-dispatch Worker-B', async (t) => {
  const scenarios = [
    { name: 'allLabels delayed 1.75s', allLabels: ['stage:work'], anyLabels: [], skewMs: 1_750, dropEnter: false },
    { name: 'allLabels delayed 0.4s no watermark', allLabels: ['stage:work'], anyLabels: [], skewMs: 400, dropEnter: true },
    { name: 'anyLabels stage-owning delayed 1.2s', allLabels: [], anyLabels: ['stage:work', 'stage:fix'], skewMs: 1_200, dropEnter: true },
  ];

  for (const [idx, sc] of scenarios.entries()) {
    const issueNum = 465 + idx;
    const { db, secretsPath } = makeTempEnv(t, `gtd-cwp-rw-${idx}-`);
    const workerSub = makeWorkerPoolSub({ allLabels: sc.allLabels, anyLabels: sc.anyLabels, respectLeases: true });
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo: 'acme/app', enabled: true }],
      subscriptions: [workerSub, makeJudgeSub()],
    });
    const { execFn, hostAdapter } = makeExecRecorder();

    upsertIssue(db, { number: issueNum, labels: ['stage:work', 'P1'], ts: T0 });
    const tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0, execFn, hostAdapter, secretsPath });
    assert.deepEqual(
      tick1.dispatched.filter((d) => d.subscriptionId === workerSub.id).map((d) => [d.unit, d.status]),
      [['Worker-A', 'sent']]
    );

    const tJudge = T0 + 60_000;
    upsertIssue(db, { number: issueNum, labels: ['stage:judge', 'P1'], ts: tJudge });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tJudge, execFn, hostAdapter, secretsPath });

    const tReentry = tJudge + 60_250;
    upsertIssue(db, { number: issueNum, labels: ['stage:work', 'P1'], ts: tReentry });
    const tickReentry = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: tReentry,
      execFn,
      hostAdapter,
      secretsPath,
    });
    const reentryWorkers = tickReentry.dispatched.filter((d) => d.subscriptionId === workerSub.id);
    assert.equal(reentryWorkers.length, 1, `${sc.name}: stage_reentry dispatches once`);
    assert.equal(
      db.getDispatchByEventKey(`rule:${workerSub.id}:${SCOPE_KEY}#${issueNum}:e2`)?.rule_reason,
      'stage_reentry'
    );

    const firstUnit = reentryWorkers[0].unit;
    const tClaim = tReentry + 2_000;
    const tRelease = tReentry + 60_000;
    addComment(db, {
      number: issueNum,
      uid: `comment:lease-acq-${issueNum}`,
      author: 'worker-bot',
      body: `<!-- factory:lease ${JSON.stringify({ issue: issueNum, slot: 'default', unit: firstUnit, nonce: `n-${issueNum}`, acquiredAt: new Date(tClaim).toISOString(), expiresAt: new Date(tClaim + 2_700_000).toISOString(), status: 'active' })} -->`,
      createdAtMs: tClaim,
    });
    addComment(db, {
      number: issueNum,
      uid: `comment:lease-rel-${issueNum}`,
      author: 'worker-bot',
      body: `<!-- factory:lease ${JSON.stringify({ issue: issueNum, slot: 'default', unit: firstUnit, nonce: `n-${issueNum}`, status: 'released' })} -->`,
      createdAtMs: tRelease,
    });
    addComment(db, {
      number: issueNum,
      uid: `comment:judge-rework-${issueNum}`,
      author: 'judge-bot',
      body: '<!-- wake:worker:rework from=Judge -->\nplease fix review comments',
      createdAtMs: tReentry + sc.skewMs,
    });
    db.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: issueNum });
    if (sc.dropEnter) {
      db.conn.prepare("DELETE FROM label_epochs WHERE rule_key = 'stage_rule_enter'").run();
    }

    const tickAfter = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: tRelease + 5_000,
      execFn,
      hostAdapter,
      secretsPath,
    });
    assert.equal(
      tickAfter.dispatched.filter((d) => d.subscriptionId === workerSub.id).length,
      0,
      `${sc.name}: delayed wake:worker:rework must not re-dispatch Worker-B after release`
    );

    addComment(db, {
      number: issueNum,
      uid: `comment:legacy-rework-${issueNum}`,
      author: 'judge-bot',
      body: '<!-- wake:worker:rework from=Judge -->\nhistorical rework',
      createdAtMs: T0 - 10_000,
    });
    const tickHist = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: tRelease + 15_000,
      execFn,
      hostAdapter,
      secretsPath,
    });
    assert.equal(
      tickHist.dispatched.filter((d) => d.subscriptionId === workerSub.id).length,
      0,
      `${sc.name}: historical wake:worker:rework must not replay without watermark`
    );
  }
});

test('historical wake:worker:rework seen during stage:work does not replay on subsequent stage:judge polls without watermark', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-cwp-judge-');
  const workerSub = makeWorkerPoolSub({ respectLeases: false });
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ repo: 'acme/app', enabled: true }],
    subscriptions: [workerSub, makeJudgeSub()],
  });
  const { execFn, hostAdapter } = makeExecRecorder();

  upsertIssue(db, { number: 472, labels: ['stage:work', 'P1'], ts: T0 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0, execFn, hostAdapter, secretsPath });

  const tJudge1 = T0 + 30_000;
  upsertIssue(db, { number: 472, labels: ['stage:judge', 'P1'], ts: tJudge1 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tJudge1, execFn, hostAdapter, secretsPath });

  const tReentry = tJudge1 + 30_250;
  upsertIssue(db, { number: 472, labels: ['stage:work', 'P1'], ts: tReentry });
  addComment(db, {
    number: 472,
    uid: 'comment:rework-e2',
    author: 'judge-bot',
    body: '<!-- wake:worker:rework from=Judge -->\nrework round 2',
    createdAtMs: tReentry + 1_100,
  });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tReentry, execFn, hostAdapter, secretsPath });

  const tJudge2 = tReentry + 60_000;
  db.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: 472 });
  db.conn.prepare("DELETE FROM label_epochs WHERE rule_key = 'stage_rule_enter'").run();
  upsertIssue(db, { number: 472, labels: ['stage:judge', 'P1'], ts: tJudge2 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tJudge2, execFn, hostAdapter, secretsPath });

  // Subsequent stage:judge poll (transition.exited is now false) must NOT replay old wake:worker:rework
  const tickJudgeFollow = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: tJudge2 + 10_000,
    execFn,
    hostAdapter,
    secretsPath,
  });
  assert.equal(
    tickJudgeFollow.dispatched.filter((d) => d.subscriptionId === workerSub.id).length,
    0,
    'Previously suppressed wake:worker:rework must not replay on subsequent stage:judge polls'
  );
});

test('committed stage_reentry persists skipped/superseded_by_stage_rule for same-tick wake_marker', async (t) => {
  const { db, secretsPath } = makeTempEnv(t, 'gtd-cwp-commit-');
  const workerSub = makeWorkerPoolSub({ respectLeases: false });
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ repo: 'acme/app', enabled: true }],
    subscriptions: [workerSub],
  });
  const { execFn, hostAdapter } = makeExecRecorder();

  upsertIssue(db, { number: 501, labels: ['stage:work', 'P1'], ts: T0 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0, execFn, hostAdapter, secretsPath });

  upsertIssue(db, { number: 501, labels: ['stage:judge', 'P1'], ts: T0 + 10_000 });
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0 + 10_000, execFn, hostAdapter, secretsPath });

  const tReentry = T0 + 20_000;
  upsertIssue(db, { number: 501, labels: ['stage:work', 'P1'], ts: tReentry });
  addComment(db, {
    number: 501,
    uid: 'comment:same-tick-followup',
    author: 'control-bot',
    body: '<!-- wake:worker:followup from=Control -->\nsame-tick followup',
    createdAtMs: tReentry + 500,
  });
  const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: tReentry,
    execFn,
    hostAdapter,
    secretsPath,
  });
  assert.equal(tick.dispatched.filter((d) => d.status === 'sent').length, 1);

  const followupKey = `wake:${workerSub.id}:${SCOPE_KEY}#501:comment:same-tick-followup:worker:followup`;
  const suppressedRow = db.getDispatchByEventKey(followupKey);
  assert.ok(
    isSuppressedRow(suppressedRow),
    `Expected skipped/superseded_by_stage_rule for ${followupKey}, got: ${JSON.stringify(suppressedRow)}`
  );
});

test('uncommitted transition (cooldown, claim_backoff, github_account_auth_failed) never swallows same-tick wake_marker', async (t) => {
  const cases = [
    { name: 'cooldown', expectedStatus: 'cooldown', expectedCode: '' },
    { name: 'claim_backoff', expectedStatus: 'claim_backoff', expectedCode: '' },
    { name: 'github_account_auth_failed', expectedStatus: 'failed', expectedCode: 'github_account_auth_failed' },
  ];

  for (const [idx, uc] of cases.entries()) {
    const isAuthFail = uc.name === 'github_account_auth_failed';
    const scopeKey = isAuthFail ? 'github.com|ghacct:missing01|acme/app' : SCOPE_KEY;
    const { db, secretsPath } = makeTempEnv(t, `gtd-cwp-nc-${uc.name}-`);
    const workerSub = makeWorkerPoolSub({
      scopeKey,
      cooldownSec: uc.name === 'cooldown' ? 60 : 0,
      respectLeases: uc.name === 'claim_backoff',
      claimReadback: uc.name === 'claim_backoff',
      githubAccountId: isAuthFail ? 'ghacct:missing01' : '',
    });
    const repoEntry = {
      repo: 'acme/app',
      enabled: true,
      ...(isAuthFail ? { scopeKey, githubAccountId: 'ghacct:missing01' } : {}),
    };
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [repoEntry],
      subscriptions: [workerSub],
    });
    const base = makeExecRecorder();
    const execFn = uc.name === 'claim_backoff'
      ? async (bin, args) => {
          if (args.includes('POST') || args.includes('comment')) {
            throw new Error('simulated transient GitHub 502 during lease claim');
          }
          if (args.some((a) => String(a).includes('/comments'))) {
            return { stdout: '[]', stderr: '' };
          }
          return base.execFn(bin, args);
        }
      : base.execFn;

    const issueNum = 510 + idx;
    if (uc.name === 'cooldown') {
      upsertIssue(db, { scopeKey, number: issueNum, labels: ['stage:work', 'P1'], ts: T0 });
      const firstTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
        nowMs: T0,
        execFn,
        hostAdapter: base.hostAdapter,
        secretsPath,
      });
      assert.equal(firstTick.dispatched.filter((d) => d.status === 'sent').length, 1);
      upsertIssue(db, { scopeKey, number: issueNum, labels: ['stage:judge', 'P1'], ts: T0 + 5_000 });
      await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
        nowMs: T0 + 5_000,
        execFn,
        hostAdapter: base.hostAdapter,
        secretsPath,
      });
    }

    const tAttempt = T0 + 10_000;
    const prevEpoch = Number(db.getLabelEpoch(workerSub.id, scopeKey, issueNum, 'stage_rule')?.epoch || 0);
    upsertIssue(db, { scopeKey, number: issueNum, labels: ['stage:work', 'P1'], ts: tAttempt });
    addComment(db, {
      scopeKey,
      number: issueNum,
      uid: `comment:followup-${uc.name}`,
      author: 'control-bot',
      body: '<!-- wake:worker:followup from=Control -->\nmust not be swallowed',
      createdAtMs: tAttempt + 200,
    });
    const attemptTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: tAttempt,
      execFn,
      hostAdapter: base.hostAdapter,
      secretsPath,
    });
    const workerOutcome = attemptTick.dispatched.find((d) => d.subscriptionId === workerSub.id);
    assert.ok(workerOutcome, `${uc.name}: expected worker dispatch outcome`);
    assert.equal(workerOutcome.status, uc.expectedStatus, `${uc.name}: unexpected outcome status`);
    if (uc.expectedCode) {
      assert.equal(workerOutcome.code, uc.expectedCode, `${uc.name}: unexpected error code`);
    }
    assert.equal(
      Number(db.getLabelEpoch(workerSub.id, scopeKey, issueNum, 'stage_rule')?.epoch || 0),
      prevEpoch,
      `${uc.name}: uncommitted transition must not advance stage_rule epoch`
    );
    const followupKey = `wake:${workerSub.id}:${scopeKey}#${issueNum}:comment:followup-${uc.name}:worker:followup`;
    assert.equal(db.getDispatchByEventKey(followupKey), null, `${uc.name}: must not persist skipped suppression`);
    assert.equal(db.hasProcessedDispatchForPrefix(followupKey), false, `${uc.name}: wake must remain eligible`);
  }
});

test('preserved contracts: wake:control:* (including risk-only merge-queue) and simple preset matchAllOpen:true still fire', async (t) => {
  {
    const { db, secretsPath } = makeTempEnv(t, 'gtd-cwp-ctrl-');
    const controlSub = makeControlSub({ allLabels: ['stage:spec'] });
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo: 'acme/app', enabled: true, approvalMode: 'risk-only' }],
      subscriptions: [controlSub],
    });
    const { execFn, hostAdapter } = makeExecRecorder();
    const deliveries = ['merge', 'merge-queue', 'merge-ready', 'w47', 'clarify', 'triage', 'cycle', 'rework'];
    for (const [i, delivery] of deliveries.entries()) {
      const issueNum = 600 + i;
      upsertIssue(db, { number: issueNum, labels: [i % 2 === 0 ? 'stage:work' : 'stage:merge-queue', 'P1'], ts: T0 });
      addComment(db, {
        number: issueNum,
        uid: `comment:ctrl-${delivery}`,
        author: 'judge-bot',
        body: `<!-- wake:control:${delivery} from=Judge -->\nhandle ${delivery}`,
        createdAtMs: T0 + 1_000,
      });
    }
    const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 2_000,
      execFn,
      hostAdapter,
      secretsPath,
    });
    assert.deepEqual(
      tick.dispatched.filter((d) => d.subscriptionId === controlSub.id && d.status === 'sent').map((d) => d.number).sort((a, b) => a - b),
      deliveries.map((_, i) => 600 + i)
    );
  }

  {
    const { db, secretsPath } = makeTempEnv(t, 'gtd-cwp-simple-');
    const simpleSubs = buildPresetSubscriptions('acme/app', 'simple', { scopeKey: SCOPE_KEY }).map((s) => ({
      ...s,
      cooldownSec: 0,
    }));
    assert.equal(simpleSubs.every((s) => s.rules.matchAllOpen === true), true);
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo: 'acme/app', enabled: true }],
      subscriptions: simpleSubs,
    });
    const { execFn, hostAdapter } = makeExecRecorder();

    upsertIssue(db, { number: 650, kind: 'issue', labels: ['P1'], ts: T0 });
    upsertIssue(db, { number: 651, kind: 'pr', labels: ['P1'], ts: T0 });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: T0, execFn, hostAdapter, secretsPath });
    db.releaseOccupancy({ subscriptionId: simpleSubs[0].id, scopeKey: SCOPE_KEY, number: 650 });
    db.releaseOccupancy({ subscriptionId: simpleSubs[1].id, scopeKey: SCOPE_KEY, number: 651 });

    addComment(db, {
      number: 650,
      uid: 'comment:simple-coder-rework',
      author: 'reviewer-bot',
      body: '<!-- wake:coder:rework from=Reviewer -->\nplease update',
      createdAtMs: T0 + 2_000,
    });
    addComment(db, {
      number: 651,
      uid: 'comment:simple-reviewer-rework',
      author: 'coder-bot',
      body: '<!-- wake:reviewer:rework from=Coder -->\nplease re-review',
      createdAtMs: T0 + 2_000,
    });
    const tick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: T0 + 3_000,
      execFn,
      hostAdapter,
      secretsPath,
    });
    assert.deepEqual(
      tick.dispatched.filter((d) => d.status === 'sent').map((d) => d.number).sort((a, b) => a - b),
      [650, 651]
    );
  }
});

test('preserved contracts: wakeMinCreatedAtMs is ignored while reworkBaseRow minCreatedAtMs, followup, clarify, and @mention remain active', async (t) => {
  const item = { repo: 'acme/app', number: 700, kind: 'issue', state: 'open', labels: ['stage:work'] };
  const sub = makeWorkerPoolSub({ watchMentions: ['worker-bot'] });
  const baseMs = T0 + 10_000;
  const events = [
    { event_uid: 'ev-before', author_login: 'control-bot', body: '<!-- wake:worker:followup from=Control -->\n@worker-bot old', created_at_ms: baseMs - 1_000 },
    { event_uid: 'ev-at-base', author_login: 'control-bot', body: '<!-- wake:worker:clarify from=Control -->\n@worker-bot base', created_at_ms: baseMs },
    { event_uid: 'ev-after', author_login: 'control-bot', body: '<!-- wake:worker:followup from=Control -->\n@worker-bot fresh', created_at_ms: baseMs + 1_000 },
  ];

  const triggers = evaluateEventTriggers(sub, item, events, {
    minCreatedAtMs: baseMs,
    wakeMinCreatedAtMs: baseMs + 60_000,
  });
  assert.deepEqual(
    triggers.map((tr) => `${tr.kind}:${tr.eventUid}:${tr.delivery || tr.mentionHandle}`),
    ['wake_marker:ev-after:followup', 'mention:ev-after:worker-bot'],
    'wakeMinCreatedAtMs must be removed while reworkBaseRow minCreatedAtMs remains effective'
  );

  const { db, secretsPath } = makeTempEnv(t, 'gtd-cwp-legal-');
  const workerSub = makeWorkerPoolSub({ respectLeases: false, watchMentions: ['worker-bot'] });
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ repo: 'acme/app', enabled: true }],
    subscriptions: [workerSub],
  });
  const { execFn, hostAdapter } = makeExecRecorder();

  for (const [offset, spec] of [
    { suffix: 'followup', body: '<!-- wake:worker:followup from=Control -->\nfollowup same sec', assertFn: (keys) => keys.some((k) => k.endsWith(':worker:followup')), msg: 'same-second followup must fire' },
    { suffix: 'clarify', body: '<!-- wake:worker:clarify from=Control -->\nclarify same sec', assertFn: (keys) => keys.some((k) => k.endsWith(':worker:clarify')), msg: 'same-second clarify must fire' },
    { suffix: 'mention', body: '@worker-bot check same sec', assertFn: (keys) => keys.some((k) => k.startsWith('mention:') && k.endsWith(':worker-bot')), msg: '@mention must fire' },
  ].entries()) {
    const num = 701 + offset;
    const tEnter = T0 + 500;
    const tEnterSec = Math.floor(tEnter / 1000) * 1000;
    upsertIssue(db, { number: num, labels: ['stage:work', 'P1'], ts: tEnter });
    await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: tEnter, execFn, hostAdapter, secretsPath });
    db.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: num });

    addComment(db, {
      number: num,
      uid: `comment:legal-same-sec-${spec.suffix}`,
      author: 'control-bot',
      body: spec.body,
      createdAtMs: tEnterSec,
    });
    const tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: tEnter + 5_000,
      execFn,
      hostAdapter,
      secretsPath,
    });
    const sentKeys = tick2.dispatched
      .filter((d) => d.subscriptionId === workerSub.id && d.number === num && d.status === 'sent')
      .map((d) => d.eventKey);
    assert.ok(spec.assertFn(sentKeys), spec.msg);
    db.releaseOccupancy({ subscriptionId: workerSub.id, scopeKey: SCOPE_KEY, number: num });
  }
});

test('boundary: watermark symbols removed, rework-watchdog decoupled from stage_rule_enter, and file line budgets hold', (t) => {
  const read = (rel) => fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
  const orchSrc = read('src/shared/orchestrator.mjs');
  const ruleSrc = read('src/shared/rule-engine.mjs');
  const wdSrc = read('src/shared/rework-watchdog.mjs');
  const protoSrc = read('src/shared/factory-protocol.mjs');
  const mdSrc = read('src/shared/factory-protocol-markdown.mjs');

  assert.equal(orchSrc.includes('resolveStageRuleEnterWatermarkMs'), false, 'orchestrator.mjs must remove resolveStageRuleEnterWatermarkMs');
  assert.equal(orchSrc.includes('wakeMinCreatedAtMs'), false, 'orchestrator.mjs must remove wakeMinCreatedAtMs');
  assert.equal(ruleSrc.includes('wakeMinCreatedAtMs'), false, 'rule-engine.mjs must remove wakeMinCreatedAtMs');
  assert.equal(wdSrc.includes('stage_rule_enter'), false, 'rework-watchdog.mjs must remove stage_rule_enter coupling');

  const { db } = makeTempEnv(t, 'gtd-cwp-wd-');
  const scope = { gitHost: 'github.com', accountId: 'default', repo: 'acme/app', scopeKey: SCOPE_KEY };
  const total = recordWatchdogRetryEpochs(db, {
    subscriptionId: 'sub:worker',
    scope,
    number: 800,
    prevEpoch: 1,
    nextEpoch: 2,
    nowMs: T0,
  });
  assert.equal(total, 1);
  assert.equal(db.getLabelEpoch('sub:worker', scope, 800, 'stage_rule')?.epoch, 2);
  assert.equal(db.getLabelEpoch('sub:worker', scope, 800, WATCHDOG_RETRY_EPOCH_KEY)?.epoch, 1);
  assert.equal(db.getLabelEpoch('sub:worker', scope, 800, 'stage_rule_enter')?.epoch, 0, 'must not write stage_rule_enter');
  assert.equal(
    db.conn
      .prepare("SELECT * FROM label_epochs WHERE subscription_id = ? AND number = ? AND rule_key = 'stage_rule_enter'")
      .get('sub:worker', 800),
    undefined,
    'must not insert stage_rule_enter row'
  );

  assert.ok(countFileLines(protoSrc) <= 1000, `factory-protocol.mjs <= 1000 (got ${countFileLines(protoSrc)})`);
  assert.ok(countFileLines(orchSrc) <= 3510, `orchestrator.mjs <= 3510 (got ${countFileLines(orchSrc)})`);
  assert.ok(countFileLines(wdSrc) <= 800, `rework-watchdog.mjs <= 800 (got ${countFileLines(wdSrc)})`);
  assert.ok(countFileLines(ruleSrc) <= 800, `rule-engine.mjs <= 800 (got ${countFileLines(ruleSrc)})`);
  assert.ok(countFileLines(mdSrc) <= 800, `factory-protocol-markdown.mjs <= 800 (got ${countFileLines(mdSrc)})`);
});
