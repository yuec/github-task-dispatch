import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import { setChannelSecret } from '../src/shared/channels/secret-store.mjs';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import {
  STAGE_LABELS,
  extractItemSignals,
  getActiveLeasesBySlot,
} from '../src/shared/factory-protocol.mjs';
import { syncItemDetails, syncRepo, syncSingleTask } from '../src/shared/github-sync.mjs';
import {
  claimAndVerifyLeaseWithReadback,
  releaseClaimedLeaseOnAbort,
} from '../src/shared/lease-claim.mjs';
import { opReadTask, performManualTrigger } from '../src/shared/operations/tasks.mjs';
import { evaluateAndDispatchRepo, processDueRetries } from '../src/shared/orchestrator.mjs';
import { matchesLabelCompoundRule } from '../src/shared/rule-engine.mjs';
import { classifyLeaseForSubscription } from '../src/shared/stale-lease-guard.mjs';
import {
  createMockHostAdapter,
  installHostEnvIsolationHooks,
} from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const REPO = 'acme/takeover-app';
const OTHER_REPO = 'acme/other-app';
const SCOPE_KEY = `github.com|default|${REPO}`;
const OTHER_SCOPE_KEY = `github.com|default|${OTHER_REPO}`;
const ALERT_KV_KEY = 'stale_cross_stage_lease_alerts';
const T0 = Date.parse('2027-01-01T12:00:00.000Z');
const MOCK_SLACK_BOT_TOKEN = 'xoxb-mock-takeover-token';

const loadLeaseTakeover = () => import('../src/shared/lease-takeover.mjs');

function makeTempEnv(t, prefix = 'gtd-takeover-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const configPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  t.after(() => {
    db.close();
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, configPath, secretsPath, db };
}

function makeWorkerSub({
  id = 'sub:acme__takeover-app:worker-pool',
  scopeKey = SCOPE_KEY,
  repo = REPO,
  enabled = true,
  workerAUnit = 'Worker-A',
  workerBUnit = 'Worker-B',
  workerAEnabled = true,
  allLabels = ['stage:work'],
  claimReadback = false,
} = {}) {
  return {
    id,
    scopeKey,
    repo,
    name: 'Worker Pool',
    unit: 'Worker',
    role: 'worker',
    enabled,
    routeMode: 'pool',
    model: 'pro',
    fallbackModels: ['flash'],
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      allLabels,
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['worker'],
      respectLeases: true,
      claimReadback,
      bestOf2Enabled: false,
      bestOf2Slots: ['candidate-a', 'candidate-b'],
    },
    poolMembers: [
      {
        memberId: 'worker-a',
        unit: workerAUnit,
        windowMode: 'ephemeral',
        conversationId: '',
        model: 'pro',
        fallbackModels: ['flash'],
        modelFamily: 'gemini',
        capabilities: ['fullstack'],
        maxConcurrent: 1,
        enabled: workerAEnabled,
      },
      {
        memberId: 'worker-b',
        unit: workerBUnit,
        windowMode: 'ephemeral',
        conversationId: '',
        model: 'claude-sonnet',
        fallbackModels: [],
        modelFamily: 'claude',
        capabilities: ['fullstack'],
        maxConcurrent: 1,
        enabled: true,
      },
    ],
  };
}

function makeJudgeSub({
  id = 'sub:acme__takeover-app:judge',
  scopeKey = SCOPE_KEY,
  repo = REPO,
  unit = 'Judge',
  routeMode = 'ephemeral',
  enabled = true,
  allLabels = ['stage:judge'],
  claimReadback = true,
  poolMembers = [],
} = {}) {
  return {
    id,
    scopeKey,
    repo,
    name: unit,
    unit,
    role: 'judge',
    enabled,
    routeMode,
    conversationId: '',
    model: 'pro',
    fallbackModels: ['flash'],
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue', 'pr'],
      allLabels,
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['judge'],
      respectLeases: true,
      claimReadback,
    },
    poolMembers,
  };
}

function makePlannerSub({
  id = 'sub:acme__takeover-app:planner',
  scopeKey = SCOPE_KEY,
  repo = REPO,
} = {}) {
  return {
    id,
    scopeKey,
    repo,
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    enabled: true,
    routeMode: 'ephemeral',
    conversationId: '',
    model: 'pro',
    fallbackModels: ['flash'],
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:plan'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['planner'],
      respectLeases: true,
    },
  };
}

function makeControlSub({ channelId = 'C_CTRL_460', accountId = 'acct-ctrl-460' } = {}) {
  return {
    id: 'sub:acme__takeover-app:control',
    scopeKey: SCOPE_KEY,
    repo: REPO,
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-ctrl-460',
    model: 'pro',
    fallbackModels: [],
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue', 'pr'],
      allLabels: [],
      anyLabels: ['stage:spec', 'stage:blocked', 'stage:human-gate', 'stage:merge-queue'],
      excludeLabels: [],
      wakeAgentIds: ['control'],
      respectLeases: false,
    },
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId,
      channelId,
      notifyOnEscalation: true,
    },
  };
}

function makeItem({
  number = 460,
  scopeKey = SCOPE_KEY,
  repo = REPO,
  labels = ['stage:judge', 'P2'],
  stage = undefined,
  state = 'open',
  title = 'Cross-stage lease takeover test',
  body = 'Spec-Rev: r3',
  assignees = [],
  updatedAtMs = T0,
} = {}) {
  const resolvedStage =
    stage !== undefined
      ? stage
      : labels.find((l) => STAGE_LABELS.includes(l)) || labels.find((l) => l.startsWith('stage:')) || '';
  return {
    scope_key: scopeKey,
    scopeKey,
    git_host: 'github.com',
    account_id: 'default',
    repo,
    number,
    kind: 'issue',
    title,
    body,
    state,
    labels,
    assignees,
    stage: resolvedStage,
    priority: 'P2',
    priority_rank: 2,
    updated_at_iso: new Date(updatedAtMs).toISOString(),
    updated_at_ms: updatedAtMs,
    synced_at: updatedAtMs,
  };
}

function makeLeasePayload({
  issue = 460,
  slot = 'default',
  unit = 'Worker-A',
  subscriptionId = '',
  instanceId = 'inst-1',
  nonce = 'A1',
  stage = '',
  takeoverNonce = '',
  status = 'active',
  acquiredAtMs = T0,
  expiresAtMs = T0 + 45 * 60_000,
} = {}) {
  return {
    issue,
    slot,
    unit,
    ...(subscriptionId ? { subscriptionId } : {}),
    ...(instanceId ? { instanceId } : {}),
    nonce,
    ...(stage ? { stage } : {}),
    ...(takeoverNonce ? { takeoverNonce } : {}),
    status,
    ...(status === 'active'
      ? {
          acquiredAt: new Date(acquiredAtMs).toISOString(),
          expiresAt: new Date(expiresAtMs).toISOString(),
        }
      : {}),
  };
}

function makeLeaseEvent(payload, { id = 1, login = 'bot', createdAtMs = T0 } = {}) {
  const tag = `<!-- factory:lease ${JSON.stringify(payload)} -->`;
  const text =
    payload.status === 'released'
      ? `【${payload.unit}】释放租约 (slot=${payload.slot})`
      : `【${payload.unit}】【认领】占位 (slot=${payload.slot})`;
  return {
    event_uid: `comment:${id}`,
    commentId: id,
    event_type: 'comment',
    author_login: login,
    body: `${tag}\n${text}`,
    created_at_iso: new Date(createdAtMs).toISOString(),
    created_at_ms: createdAtMs,
  };
}

function parseLeasePayloadFromBody(body = '') {
  const match = String(body).match(/<!--\s*factory:lease\s*(\{[\s\S]*?\})\s*-->/);
  return match ? JSON.parse(match[1]) : null;
}

function makeHttpResponse(body, { status = 200, etag = '"etag-1"' } = {}) {
  const headerLines = [`HTTP/2.0 ${status} ${status === 304 ? 'Not Modified' : 'OK'}`];
  if (etag) headerLines.push(`etag: ${etag}`);
  if (status === 304) return `${headerLines.join('\r\n')}\r\n\r\n`;
  return `${headerLines.join('\r\n')}\r\n\r\n${JSON.stringify(body)}`;
}

function makeTakeoverCtx(mod, item, repoSubs, nowMs = T0) {
  return mod.buildLeaseTakeoverContext({
    item,
    repoSubs,
    matchRuleFn: matchesLabelCompoundRule,
    classifyLeaseFn: classifyLeaseForSubscription,
    stageLabels: STAGE_LABELS,
    nowMs,
  });
}

function makeMockGhCommentTracker({ rawIssue, initialComments = [], login = 'octocat', nowMs = T0 }) {
  const comments = [...initialComments];
  const postedBodies = [];
  let nextId = Math.max(5000, ...comments.map((c) => Number(c?.id || 0) + 1));

  const execFn = async (bin, args) => {
    const isGh = path.basename(String(bin)) === 'gh' || args[0] === 'api';
    if (!isGh) {
      throw new Error(`Unexpected binary in gh mock: ${bin} ${args.join(' ')}`);
    }
    const isPost = args.includes('-X') && args[args.indexOf('-X') + 1] === 'POST';
    const endpoint = args.find((a) => typeof a === 'string' && a.startsWith('/repos/')) || '';
    if (isPost && endpoint.endsWith('/comments')) {
      const bodyArg = args.find((a) => typeof a === 'string' && a.startsWith('body=')) || '';
      const body = bodyArg.slice('body='.length);
      postedBodies.push(body);
      const comment = {
        id: nextId++,
        body,
        user: { login },
        created_at: new Date(nowMs + postedBodies.length * 1000).toISOString(),
      };
      comments.push(comment);
      return { stdout: JSON.stringify(comment), stderr: '' };
    }
    if (endpoint.includes('/comments')) {
      const pageMatch = endpoint.match(/[?&]page=(\d+)/);
      const page = pageMatch ? Number(pageMatch[1]) : 1;
      const data = comments.slice((page - 1) * 100, page * 100);
      return {
        stdout: args.includes('-i') ? makeHttpResponse(data, { status: 200, etag: `"c-${comments.length}"` }) : JSON.stringify(data),
        stderr: '',
      };
    }
    if (/\/issues\/\d+$/.test(endpoint)) {
      return {
        stdout: args.includes('-i') ? makeHttpResponse(rawIssue, { status: 200 }) : JSON.stringify(rawIssue),
        stderr: '',
      };
    }
    return { stdout: JSON.stringify({}), stderr: '' };
  };

  return { execFn, comments, postedBodies };
}

test('lease-takeover: pure leaf buildLeaseTakeoverContext and canCrossStageTakeOver enforce ownership, scope, Path 1, Path 2, and anti-spoof rules', async () => {
  const mod = await loadLeaseTakeover();
  assert.equal(typeof mod.buildLeaseTakeoverContext, 'function');
  assert.equal(typeof mod.canCrossStageTakeOver, 'function');

  const workerSub = makeWorkerSub();
  const judgeSub = makeJudgeSub();
  const plannerSub = makePlannerSub();
  const otherRepoSub = makeWorkerSub({
    id: 'sub:acme__other-app:worker-pool',
    scopeKey: OTHER_SCOPE_KEY,
    repo: OTHER_REPO,
  });
  const disabledCollidingWorker = makeWorkerSub({
    id: 'sub:acme__takeover-app:worker-legacy',
    enabled: false,
    workerAUnit: 'Worker-A',
    workerBUnit: 'Worker-Legacy-B',
  });
  const secondEnabledWorker = makeWorkerSub({
    id: 'sub:acme__takeover-app:worker-dup',
    enabled: true,
    workerAUnit: 'Worker-A',
    workerBUnit: 'Worker-Dup-B',
  });
  const disabledMemberWorker = makeWorkerSub({ workerAEnabled: false });

  const judgeItem = makeItem({ number: 1, labels: ['stage:judge', 'P2'] });
  const workItem = makeItem({ number: 1, labels: ['stage:work', 'P2'] });

  // 1. Missing item or empty repoSubs -> null (conservative mode)
  assert.equal(mod.buildLeaseTakeoverContext({ item: null, repoSubs: [workerSub, judgeSub] }), null);
  assert.equal(mod.buildLeaseTakeoverContext({ item: judgeItem, repoSubs: [] }), null);
  assert.equal(mod.buildLeaseTakeoverContext({ item: judgeItem, repoSubs: null }), null);

  // 2. Scope filtering prevents raw item lacking repo/scopeKey from matching cross-repo subs
  const rawJudgeNoScope = { number: 1, kind: 'issue', labels: ['stage:judge', 'P2'] };
  const scopedCtx = makeTakeoverCtx(mod, judgeItem, [workerSub, judgeSub, otherRepoSub]);
  assert.ok(scopedCtx);
  const A1 = makeLeasePayload({ issue: 1, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1' });
  const J1NoNonce = makeLeasePayload({ issue: 1, unit: 'Judge', subscriptionId: judgeSub.id, nonce: 'J1', instanceId: 'inst-j' });
  assert.equal(mod.canCrossStageTakeOver(A1, J1NoNonce, null), false);
  // Path 1: even without takeoverNonce or stage, stale_cross_stage + matching candidate rule succeeds
  assert.equal(mod.canCrossStageTakeOver(A1, J1NoNonce, scopedCtx), true);
  // Candidate not matching current item rules -> denied
  const P1 = makeLeasePayload({ issue: 1, unit: 'Planner', subscriptionId: plannerSub.id, nonce: 'P1' });
  const ctxWithPlanner = makeTakeoverCtx(mod, judgeItem, [workerSub, judgeSub, plannerSub]);
  assert.equal(mod.canCrossStageTakeOver(A1, P1, ctxWithPlanner), false);
  // Raw item lacking repo/scopeKey with cross-repo sub having same unit cannot pollute ownership
  const crossScopeA1 = makeLeasePayload({ issue: 1, unit: 'Worker-A', subscriptionId: '', nonce: 'A1-raw' });
  const rawCtx = makeTakeoverCtx(mod, rawJudgeNoScope, [workerSub, judgeSub, otherRepoSub]);
  assert.equal(mod.canCrossStageTakeOver(crossScopeA1, J1NoNonce, rawCtx), false);

  // 3. Conservative rejections: non-active, expired, missing candidate sub/unit, same sub, disabled sub/member, multi-hit unit, unknown manual
  assert.equal(mod.canCrossStageTakeOver({ ...A1, status: 'released' }, J1NoNonce, scopedCtx), false);
  assert.equal(mod.canCrossStageTakeOver(A1, { ...J1NoNonce, status: 'released' }, scopedCtx), false);
  assert.equal(mod.canCrossStageTakeOver({ ...A1, expiresAt: new Date(T0 - 1000).toISOString() }, J1NoNonce, scopedCtx), false);
  assert.equal(mod.canCrossStageTakeOver(A1, { ...J1NoNonce, expiresAt: new Date(T0 - 1000).toISOString() }, scopedCtx), false);
  assert.equal(mod.canCrossStageTakeOver(A1, { ...J1NoNonce, subscriptionId: '' }, scopedCtx), false);
  assert.equal(mod.canCrossStageTakeOver(A1, { ...J1NoNonce, unit: '' }, scopedCtx), false);
  const sameSubA2 = makeLeasePayload({ issue: 1, unit: 'Worker-B', subscriptionId: workerSub.id, nonce: 'A2' });
  assert.equal(mod.canCrossStageTakeOver(A1, sameSubA2, scopedCtx), false);
  // Disabled current owner sub
  const disabledOwnerCtx = makeTakeoverCtx(mod, judgeItem, [disabledCollidingWorker, judgeSub]);
  const A1Disabled = makeLeasePayload({ issue: 1, unit: 'Worker-A', subscriptionId: disabledCollidingWorker.id, nonce: 'A1-dis' });
  assert.equal(mod.canCrossStageTakeOver(A1Disabled, J1NoNonce, disabledOwnerCtx), false);
  // Disabled current pool member
  const disabledMemberCtx = makeTakeoverCtx(mod, judgeItem, [disabledMemberWorker, judgeSub]);
  assert.equal(mod.canCrossStageTakeOver(A1, J1NoNonce, disabledMemberCtx), false);
  // Disabled candidate sub
  const disabledJudgeCtx = makeTakeoverCtx(mod, judgeItem, [workerSub, makeJudgeSub({ enabled: false })]);
  assert.equal(mod.canCrossStageTakeOver(A1, J1NoNonce, disabledJudgeCtx), false);
  // Missing subscriptionId + colliding disabled sub (unfiltered repoSubs MUST catch it!)
  const unfilteredCollisionCtx = makeTakeoverCtx(mod, judgeItem, [workerSub, disabledCollidingWorker, judgeSub]);
  assert.equal(mod.canCrossStageTakeOver(crossScopeA1, J1NoNonce, unfilteredCollisionCtx), false);
  // Missing subscriptionId + colliding TWO enabled subs (stricter than stale-lease-guard:119!)
  const multiEnabledCtx = makeTakeoverCtx(mod, judgeItem, [workerSub, secondEnabledWorker, judgeSub]);
  assert.equal(mod.canCrossStageTakeOver(crossScopeA1, J1NoNonce, multiEnabledCtx), false);
  // Unknown manual lease
  const manualLease = makeLeasePayload({ issue: 1, unit: 'ExternalHuman', subscriptionId: '', nonce: 'M1' });
  assert.equal(mod.canCrossStageTakeOver(manualLease, J1NoNonce, scopedCtx), false);

  // 4. Path 2: stage bounce anti-zombie + dual auth + compound rules + anti-spoof
  const bounceCtx = makeTakeoverCtx(mod, workItem, [workerSub, judgeSub, plannerSub]);
  const J1Bounce = makeLeasePayload({
    issue: 1,
    unit: 'Judge',
    subscriptionId: judgeSub.id,
    nonce: 'J1',
    stage: 'stage:judge',
    takeoverNonce: 'A1',
  });
  assert.equal(mod.canCrossStageTakeOver(A1, J1Bounce, bounceCtx), true);
  // Missing or mismatched takeoverNonce on bounced item -> denied
  assert.equal(mod.canCrossStageTakeOver(A1, { ...J1Bounce, takeoverNonce: '' }, bounceCtx), false);
  assert.equal(mod.canCrossStageTakeOver(A1, { ...J1Bounce, takeoverNonce: 'WRONG' }, bounceCtx), false);
  assert.equal(mod.canCrossStageTakeOver({ ...A1, nonce: '' }, J1Bounce, bounceCtx), false);
  // Non-whitelisted stage -> denied
  assert.equal(mod.canCrossStageTakeOver(A1, { ...J1Bounce, stage: 'stage:evil' }, bounceCtx), false);
  // Spoofed takeover by Planner or Worker-B claiming stage: 'stage:judge' -> denied
  const spoofPlanner = makeLeasePayload({
    issue: 1,
    unit: 'Planner',
    subscriptionId: plannerSub.id,
    nonce: 'SP1',
    stage: 'stage:judge',
    takeoverNonce: 'A1',
  });
  assert.equal(mod.canCrossStageTakeOver(A1, spoofPlanner, bounceCtx), false);
  const workerBSub = makeWorkerSub({
    id: 'sub:acme__takeover-app:worker-shard-b',
    workerAUnit: 'Worker-Shard-B',
    workerBUnit: 'Worker-Shard-B2',
  });
  const spoofShardCtx = makeTakeoverCtx(mod, workItem, [workerSub, workerBSub, judgeSub]);
  const spoofWorkerB = makeLeasePayload({
    issue: 1,
    unit: 'Worker-Shard-B',
    subscriptionId: workerBSub.id,
    nonce: 'SB1',
    stage: 'stage:judge',
    takeoverNonce: 'A1',
  });
  assert.equal(mod.canCrossStageTakeOver(A1, spoofWorkerB, spoofShardCtx), false);

  // Compound rule preservation on non-stage labels (e.g. cap:frontend / cap:backend)
  const feWorker = makeWorkerSub({ allLabels: ['stage:work', 'cap:frontend'] });
  const feJudge = makeJudgeSub({ allLabels: ['stage:judge', 'cap:frontend'] });
  const beJudge = makeJudgeSub({
    id: 'sub:acme__takeover-app:judge-be',
    unit: 'Judge-BE',
    allLabels: ['stage:judge', 'cap:backend'],
  });
  const feItem = makeItem({ number: 2, labels: ['stage:work', 'cap:frontend', 'P2'] });
  const compoundCtx = makeTakeoverCtx(mod, feItem, [feWorker, feJudge, beJudge]);
  const feA1 = makeLeasePayload({ issue: 2, unit: 'Worker-A', subscriptionId: feWorker.id, nonce: 'FEA1' });
  const feJ1 = makeLeasePayload({
    issue: 2,
    unit: 'Judge',
    subscriptionId: feJudge.id,
    nonce: 'FEJ1',
    stage: 'stage:judge',
    takeoverNonce: 'FEA1',
  });
  const beJ1 = makeLeasePayload({
    issue: 2,
    unit: 'Judge-BE',
    subscriptionId: beJudge.id,
    nonce: 'BEJ1',
    stage: 'stage:judge',
    takeoverNonce: 'FEA1',
  });
  assert.equal(mod.canCrossStageTakeOver(feA1, feJ1, compoundCtx), true);
  assert.equal(mod.canCrossStageTakeOver(feA1, beJ1, compoundCtx), false);

  // Dual stage:* transient blocks takeover via Path 1
  const dualStageItem = makeItem({ number: 3, labels: ['stage:work', 'stage:judge', 'P2'] });
  const dualCtx = makeTakeoverCtx(mod, dualStageItem, [workerSub, judgeSub]);
  assert.equal(mod.canCrossStageTakeOver(A1, J1NoNonce, dualCtx), false);

  // Same-stage non-stage rule shifts (cap:* change or assignee sharding change) MUST NOT take over
  const beWorker = makeWorkerSub({
    id: 'sub:acme__takeover-app:worker-be',
    workerAUnit: 'Worker-BE-A',
    workerBUnit: 'Worker-BE-B',
    allLabels: ['stage:work', 'cap:backend'],
  });
  const workCapBeItem = makeItem({ number: 4, labels: ['stage:work', 'cap:backend', 'P2'] });
  const sameStageCapCtx = makeTakeoverCtx(mod, workCapBeItem, [feWorker, beWorker]);
  const feA1Work = makeLeasePayload({
    issue: 4,
    unit: 'Worker-A',
    subscriptionId: feWorker.id,
    nonce: 'FE-A1',
    stage: 'stage:work',
  });
  const beB1Work = makeLeasePayload({
    issue: 4,
    unit: 'Worker-BE-A',
    subscriptionId: beWorker.id,
    nonce: 'BE-B1',
    stage: 'stage:work',
  });
  assert.equal(mod.canCrossStageTakeOver(feA1Work, beB1Work, sameStageCapCtx), false);
  assert.equal(
    mod.canCrossStageTakeOver({ ...feA1Work, stage: '' }, { ...beB1Work, stage: '' }, sameStageCapCtx),
    false
  );

  const aliceWorker = {
    ...makeWorkerSub({ id: 'sub:acme__takeover-app:worker-alice', workerAUnit: 'Worker-Alice', workerBUnit: 'Worker-Alice-2' }),
    rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: ['stage:blocked'], assignees: ['alice'], respectLeases: true },
  };
  const bobWorker = {
    ...makeWorkerSub({ id: 'sub:acme__takeover-app:worker-bob', workerAUnit: 'Worker-Bob', workerBUnit: 'Worker-Bob-2' }),
    rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: ['stage:blocked'], assignees: ['bob'], respectLeases: true },
  };
  const bobItem = makeItem({ number: 5, labels: ['stage:work', 'P2'], assignees: ['bob'] });
  const assigneeCtx = makeTakeoverCtx(mod, bobItem, [aliceWorker, bobWorker]);
  const aliceLease = makeLeasePayload({
    issue: 5,
    unit: 'Worker-Alice',
    subscriptionId: aliceWorker.id,
    nonce: 'ALICE-1',
    stage: 'stage:work',
  });
  const bobLease = makeLeasePayload({
    issue: 5,
    unit: 'Worker-Bob',
    subscriptionId: bobWorker.id,
    nonce: 'BOB-1',
    stage: 'stage:work',
  });
  assert.equal(mod.canCrossStageTakeOver(aliceLease, bobLease, assigneeCtx), false);
});

test('factory-protocol: getActiveLeasesBySlot and extractItemSignals support takeover, concurrency, release, bounce, and supersededNonces', async () => {
  const mod = await loadLeaseTakeover();
  const workerSub = makeWorkerSub();
  const judgeSub = makeJudgeSub();
  const repoSubs = [workerSub, judgeSub];
  const judgeItem = makeItem({ number: 10, labels: ['stage:judge', 'P2'] });
  const workItem = makeItem({ number: 10, labels: ['stage:work', 'P2'] });
  const judgeCtx = makeTakeoverCtx(mod, judgeItem, repoSubs, T0);
  const workCtx = makeTakeoverCtx(mod, workItem, repoSubs, T0);

  const evA1 = makeLeaseEvent(
    makeLeasePayload({
      issue: 10,
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'A1',
      acquiredAtMs: T0,
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 1, createdAtMs: T0 }
  );
  const evJ1NoNonce = makeLeaseEvent(
    makeLeasePayload({
      issue: 10,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1',
      acquiredAtMs: T0 + 60_000,
      expiresAtMs: T0 + 10 * 60_000,
    }),
    { id: 2, createdAtMs: T0 + 60_000 }
  );
  const evJ1 = makeLeaseEvent(
    makeLeasePayload({
      issue: 10,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1',
      stage: 'stage:judge',
      takeoverNonce: 'A1',
      acquiredAtMs: T0 + 60_000,
      expiresAtMs: T0 + 10 * 60_000,
    }),
    { id: 2, createdAtMs: T0 + 60_000 }
  );
  const evJ2 = makeLeaseEvent(
    makeLeasePayload({
      issue: 10,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j2',
      nonce: 'J2',
      stage: 'stage:judge',
      takeoverNonce: 'A1',
      acquiredAtMs: T0 + 65_000,
      expiresAtMs: T0 + 45 * 60_000,
    }),
    { id: 3, createdAtMs: T0 + 65_000 }
  );
  const evJ2Released = makeLeaseEvent(
    makeLeasePayload({
      issue: 10,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j2',
      nonce: 'J2',
      status: 'released',
    }),
    { id: 4, createdAtMs: T0 + 66_000 }
  );
  const evJ1Released = makeLeaseEvent(
    makeLeasePayload({
      issue: 10,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1',
      status: 'released',
    }),
    { id: 5, createdAtMs: T0 + 70_000 }
  );
  const evW2 = makeLeaseEvent(
    makeLeasePayload({
      issue: 10,
      unit: 'Worker-B',
      subscriptionId: workerSub.id,
      instanceId: 'inst-w2',
      nonce: 'W2',
      stage: 'stage:work',
      takeoverNonce: 'J1',
      acquiredAtMs: T0 + 120_000,
      expiresAtMs: T0 + 50 * 60_000,
    }),
    { id: 6, createdAtMs: T0 + 120_000 }
  );

  // Without opts: 100% first-come-first-served (existing CAS semantics preserved)
  assert.equal(getActiveLeasesBySlot([evA1, evJ1], T0 + 70_000).default?.nonce, 'A1');
  assert.equal(extractItemSignals(judgeItem, [evA1, evJ1], T0 + 70_000).activeLeases.default?.nonce, 'A1');

  // With takeoverCtx: Path 1 without takeoverNonce works
  assert.equal(
    getActiveLeasesBySlot([evA1, evJ1NoNonce], T0 + 70_000, { takeoverCtx: judgeCtx }).default?.nonce,
    'J1'
  );
  assert.equal(
    extractItemSignals(judgeItem, [evA1, evJ1NoNonce], T0 + 70_000, { takeoverCtx: judgeCtx }).activeLeases.default?.nonce,
    'J1'
  );

  // Concurrent [A1, J1, J2] and [A1, J1, J2, J2_released]: J1 stays winner
  assert.equal(
    getActiveLeasesBySlot([evA1, evJ1, evJ2], T0 + 70_000, { takeoverCtx: judgeCtx }).default?.nonce,
    'J1'
  );
  assert.equal(
    getActiveLeasesBySlot([evA1, evJ1, evJ2, evJ2Released], T0 + 70_000, { takeoverCtx: judgeCtx }).default?.nonce,
    'J1'
  );

  // [A1, J1, J1_released]: clears slot to {}, A1 does not resurrect
  assert.deepEqual(
    getActiveLeasesBySlot([evA1, evJ1, evJ1Released], T0 + 75_000, { takeoverCtx: judgeCtx }),
    {}
  );

  // Bounce back to stage:work: [A1, J1] holds J1 via Path 2; [A1, J1, W2] hands over to W2 via Path 1
  assert.equal(
    getActiveLeasesBySlot([evA1, evJ1], T0 + 130_000, { takeoverCtx: workCtx }).default?.nonce,
    'J1'
  );
  assert.equal(
    getActiveLeasesBySlot([evA1, evJ1, evW2], T0 + 130_000, { takeoverCtx: workCtx }).default?.nonce,
    'W2'
  );

  // TTL inversion: J1 expires at T0+10m while A1 expires at T0+60m -> A1 MUST NOT resurrect at T0+20m
  const judgeCtxLater = makeTakeoverCtx(mod, judgeItem, repoSubs, T0 + 20 * 60_000);
  assert.deepEqual(
    getActiveLeasesBySlot([evA1, evJ1], T0 + 20 * 60_000, { takeoverCtx: judgeCtxLater }),
    {}
  );
  // Explicit J1_expired record also keeps A1 suppressed
  const evJ1Expired = makeLeaseEvent(
    makeLeasePayload({ issue: 10, unit: 'Judge', subscriptionId: judgeSub.id, nonce: 'J1', status: 'expired' }),
    { id: 7, createdAtMs: T0 + 11 * 60_000 }
  );
  assert.deepEqual(
    getActiveLeasesBySlot([evA1, evJ1, evJ1Expired], T0 + 5 * 60_000, { takeoverCtx: judgeCtx }),
    {}
  );
  // Renewal of superseded A1 after J1 took over MUST NOT resurrect A1
  const evA1Renew = makeLeaseEvent(
    makeLeasePayload({
      issue: 10,
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'A1',
      acquiredAtMs: T0,
      expiresAtMs: T0 + 120 * 60_000,
    }),
    { id: 8, createdAtMs: T0 + 2 * 60_000 }
  );
  assert.equal(
    getActiveLeasesBySlot([evA1, evJ1, evA1Renew], T0 + 5 * 60_000, { takeoverCtx: judgeCtx }).default?.nonce,
    'J1'
  );

  // Negative guard: expired same-stage competitor MUST NOT delete or supersede active A1
  const evW2ExpiredSameStage = makeLeaseEvent(
    makeLeasePayload({
      issue: 10,
      unit: 'Worker-B',
      subscriptionId: workerSub.id,
      nonce: 'W2-exp',
      acquiredAtMs: T0 + 60_000,
      expiresAtMs: T0 + 10 * 60_000,
    }),
    { id: 9, createdAtMs: T0 + 60_000 }
  );
  const workCtxLater = makeTakeoverCtx(mod, workItem, repoSubs, T0 + 20 * 60_000);
  assert.equal(
    getActiveLeasesBySlot([evA1, evW2ExpiredSameStage], T0 + 20 * 60_000, { takeoverCtx: workCtxLater }).default?.nonce,
    'A1'
  );

  // Slot isolation: supersededNonces on candidate-a MUST NOT block identical nonce A1 on candidate-b
  const evA1CandA = makeLeaseEvent(
    makeLeasePayload({
      issue: 10,
      slot: 'candidate-a',
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'SHARED-A1',
      acquiredAtMs: T0,
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 10, createdAtMs: T0 }
  );
  const evJ1CandA = makeLeaseEvent(
    makeLeasePayload({
      issue: 10,
      slot: 'candidate-a',
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      nonce: 'J1-CA',
      stage: 'stage:judge',
      takeoverNonce: 'SHARED-A1',
      acquiredAtMs: T0 + 60_000,
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 11, createdAtMs: T0 + 60_000 }
  );
  const evA1CandB = makeLeaseEvent(
    makeLeasePayload({
      issue: 10,
      slot: 'candidate-b',
      unit: 'Worker-B',
      subscriptionId: workerSub.id,
      nonce: 'SHARED-A1',
      acquiredAtMs: T0 + 70_000,
      expiresAtMs: T0 + 30 * 60_000,
    }),
    { id: 12, createdAtMs: T0 + 70_000 }
  );
  const evA1CandBRenew = makeLeaseEvent(
    makeLeasePayload({
      issue: 10,
      slot: 'candidate-b',
      unit: 'Worker-B',
      subscriptionId: workerSub.id,
      nonce: 'SHARED-A1',
      acquiredAtMs: T0 + 70_000,
      expiresAtMs: T0 + 90 * 60_000,
    }),
    { id: 13, createdAtMs: T0 + 80_000 }
  );
  const multiSlotRes = getActiveLeasesBySlot(
    [evA1CandA, evJ1CandA, evA1CandB, evA1CandBRenew],
    T0 + 40 * 60_000,
    { takeoverCtx: judgeCtx }
  );
  assert.equal(multiSlotRes['candidate-a']?.nonce, 'J1-CA');
  assert.equal(multiSlotRes['candidate-b']?.nonce, 'SHARED-A1');

  // Confirmed first-claim order preservation across stage bounces, release orders, identity isolation, and unconfirmed fallback
  const evBaseA1 = makeLeaseEvent(
    makeLeasePayload({
      issue: 11,
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      instanceId: 'inst-w1',
      nonce: 'A1-ORD',
      stage: 'stage:work',
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 201, login: 'worker-bot', createdAtMs: T0 - 90_000 }
  );
  const evJ1NoHint = makeLeaseEvent(
    makeLeasePayload({
      issue: 11,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1-ORD',
      stage: 'stage:judge',
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 202, login: 'judge-bot', createdAtMs: T0 + 1_000 }
  );
  const evJ2Hint = makeLeaseEvent(
    makeLeasePayload({
      issue: 11,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j2',
      nonce: 'J2-ORD',
      stage: 'stage:judge',
      takeoverNonce: 'A1-ORD',
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 203, login: 'judge-bot', createdAtMs: T0 + 2_000 }
  );
  const evJ1Confirm = makeLeaseEvent(
    makeLeasePayload({
      issue: 11,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1-ORD',
      stage: 'stage:judge',
      takeoverNonce: 'A1-ORD',
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 204, login: 'judge-bot', createdAtMs: T0 + 3_000 }
  );
  const evJ2Rel = makeLeaseEvent(
    makeLeasePayload({
      issue: 11,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j2',
      nonce: 'J2-ORD',
      status: 'released',
    }),
    { id: 205, login: 'judge-bot', createdAtMs: T0 + 4_000 }
  );
  const evJ1Rel = makeLeaseEvent(
    makeLeasePayload({
      issue: 11,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1-ORD',
      status: 'released',
    }),
    { id: 206, login: 'judge-bot', createdAtMs: T0 + 5_000 }
  );
  const bounceWorkCtx = makeTakeoverCtx(mod, makeItem({ number: 11, labels: ['stage:work', 'P2'] }), [workerSub, judgeSub], T0 + 10_000);
  const bounceJudgeCtx = makeTakeoverCtx(mod, makeItem({ number: 11, labels: ['stage:judge', 'P2'] }), [workerSub, judgeSub], T0 + 10_000);

  // Interleaved [A1, J1(no hint), J2(hint), J1_confirm(hint), J2_released] keeps J1 on stage:work bounce
  assert.equal(
    getActiveLeasesBySlot([evBaseA1, evJ1NoHint, evJ2Hint, evJ1Confirm, evJ2Rel], T0 + 10_000, { takeoverCtx: bounceWorkCtx }).default?.nonce,
    'J1-ORD'
  );
  // Swapped last two comments [A1, J1, J2, J2_released, J1_confirm] also keeps J1
  assert.equal(
    getActiveLeasesBySlot([evBaseA1, evJ1NoHint, evJ2Hint, evJ2Rel, evJ1Confirm], T0 + 10_000, { takeoverCtx: bounceWorkCtx }).default?.nonce,
    'J1-ORD'
  );
  // Without takeoverCtx, legacy FCFS semantics remain unchanged
  assert.equal(
    getActiveLeasesBySlot([evBaseA1, evJ1NoHint, evJ2Hint, evJ1Confirm, evJ2Rel], T0 + 10_000).default?.nonce,
    'A1-ORD'
  );
  // Both release orders clear to {} on both stage:work and stage:judge without resurrecting A1 or J2
  for (const relOrder of [
    [evBaseA1, evJ1NoHint, evJ2Hint, evJ1Confirm, evJ2Rel, evJ1Rel],
    [evBaseA1, evJ1NoHint, evJ2Hint, evJ1Confirm, evJ1Rel, evJ2Rel],
  ]) {
    assert.deepEqual(getActiveLeasesBySlot(relOrder, T0 + 10_000, { takeoverCtx: bounceWorkCtx }), {});
    assert.deepEqual(getActiveLeasesBySlot(relOrder, T0 + 10_000, { takeoverCtx: bounceJudgeCtx }), {});
  }

  // Identity isolation: confirm with mismatched instanceId / stage / subscriptionId / githubUser MUST NOT promote J1
  for (const spoofedConfirm of [
    makeLeaseEvent(makeLeasePayload({ issue: 11, unit: 'Judge', subscriptionId: judgeSub.id, instanceId: 'inst-j2', nonce: 'J1-ORD', stage: 'stage:judge', takeoverNonce: 'A1-ORD', expiresAtMs: T0 + 60 * 60_000 }), { id: 207, login: 'judge-bot', createdAtMs: T0 + 3_000 }),
    makeLeaseEvent(makeLeasePayload({ issue: 11, unit: 'Judge', subscriptionId: judgeSub.id, instanceId: 'inst-j1', nonce: 'J1-ORD', stage: 'stage:plan', takeoverNonce: 'A1-ORD', expiresAtMs: T0 + 60 * 60_000 }), { id: 208, login: 'judge-bot', createdAtMs: T0 + 3_000 }),
    makeLeaseEvent(makeLeasePayload({ issue: 11, unit: 'Judge', subscriptionId: 'sub:other', instanceId: 'inst-j1', nonce: 'J1-ORD', stage: 'stage:judge', takeoverNonce: 'A1-ORD', expiresAtMs: T0 + 60 * 60_000 }), { id: 209, login: 'judge-bot', createdAtMs: T0 + 3_000 }),
    makeLeaseEvent(makeLeasePayload({ issue: 11, unit: 'Judge', subscriptionId: judgeSub.id, instanceId: 'inst-j1', nonce: 'J1-ORD', stage: 'stage:judge', takeoverNonce: 'A1-ORD', expiresAtMs: T0 + 60 * 60_000 }), { id: 210, login: 'spoof-bot', createdAtMs: T0 + 3_000 }),
  ]) {
    assert.equal(
      getActiveLeasesBySlot([evBaseA1, evJ1NoHint, evJ2Hint, spoofedConfirm], T0 + 10_000, { takeoverCtx: bounceWorkCtx }).default?.nonce,
      'J2-ORD'
    );
  }
  // Aborted J1 (released before late confirm) MUST NOT promote initial J1 over J2
  assert.equal(
    getActiveLeasesBySlot([evBaseA1, evJ1NoHint, evJ2Hint, evJ1Rel, evJ1Confirm], T0 + 10_000, { takeoverCtx: bounceWorkCtx }).default?.nonce,
    'J2-ORD'
  );
  // Same-stage mutex preserved even with takeoverNonce + confirmation
  const evW1Same = makeLeaseEvent(
    makeLeasePayload({ issue: 11, unit: 'Worker-A', subscriptionId: workerSub.id, instanceId: 'inst-w1', nonce: 'W1-SAME', stage: 'stage:work', expiresAtMs: T0 + 60 * 60_000 }),
    { id: 211, login: 'worker-bot', createdAtMs: T0 + 1_000 }
  );
  const evW2Same = makeLeaseEvent(
    makeLeasePayload({ issue: 11, unit: 'Worker-B', subscriptionId: workerSub.id, instanceId: 'inst-w2', nonce: 'W2-SAME', stage: 'stage:work', takeoverNonce: 'W1-SAME', expiresAtMs: T0 + 60 * 60_000 }),
    { id: 212, login: 'worker-bot', createdAtMs: T0 + 2_000 }
  );
  assert.equal(
    getActiveLeasesBySlot([evW1Same, evW2Same], T0 + 10_000, { takeoverCtx: bounceWorkCtx }).default?.nonce,
    'W1-SAME'
  );
});

test('lease-claim: readback takeover, Path 1 missing local A1, release, bounce, concurrent J1/J2, dual-stage guard, and never releasing A1', async (t) => {
  const { db } = makeTempEnv(t);
  const workerSub = makeWorkerSub();
  const judgeSub = makeJudgeSub({ claimReadback: true });
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerSub, judgeSub],
  });

  const evA1 = makeLeaseEvent(
    makeLeasePayload({
      issue: 20,
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'A1',
      acquiredAtMs: T0 - 60_000,
      expiresAtMs: T0 + 45 * 60_000,
    }),
    { id: 101, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const judgeItem = makeItem({ number: 20, labels: ['stage:judge', 'P2'] });
  db.upsertRepoItem(judgeItem, T0);
  db.upsertRepoEvents(SCOPE_KEY, 20, [evA1]);

  // 1. Positive takeover with local A1 synced -> writes stage + takeoverNonce: 'A1', wins readback, never releases A1
  const rawJudgeNoScope = {
    number: 20,
    title: 'Claim takeover',
    body: 'Spec-Rev: r3',
    state: 'open',
    labels: [{ name: 'stage:judge' }, { name: 'P2' }],
    assignees: [],
    updated_at: new Date(T0).toISOString(),
  };
  const gh1 = makeMockGhCommentTracker({
    rawIssue: rawJudgeNoScope,
    initialComments: [{ id: 101, body: evA1.body, user: { login: 'worker-bot' }, created_at: evA1.created_at_iso }],
    login: 'judge-bot',
    nowMs: T0,
  });
  const claimJ1 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: judgeItem,
    cfg,
    instanceId: 'inst-j1',
    nowMs: T0,
    execFn: gh1.execFn,
  });
  assert.equal(claimJ1.ok, true, claimJ1.reason);
  assert.equal(claimJ1.claimPayload.stage, 'stage:judge');
  assert.equal(claimJ1.claimPayload.takeoverNonce, 'A1');
  assert.equal(db.getRepoItem(SCOPE_KEY, 20)?.active_leases?.default?.nonce, claimJ1.claimNonce);
  assert.equal(
    gh1.postedBodies.some((b) => {
      const p = parseLeasePayloadFromBody(b);
      return p?.status === 'released' && p?.nonce === 'A1';
    }),
    false,
    'must never post status:released for someone else lease A1'
  );

  // 2. Release J1 -> clears slot to {} without resurrecting A1
  await releaseClaimedLeaseOnAbort(db, claimJ1, { reason: 'abort_test', nowMs: T0 + 5_000, execFn: gh1.execFn });
  assert.deepEqual(db.getRepoItem(SCOPE_KEY, 20)?.active_leases, {});

  // 3. Local DB missing remote A1 (no takeoverNonce), readback sees [A1, J1] -> Path 1 still wins & persists J1
  const item21 = makeItem({ number: 21, labels: ['stage:judge', 'P2'] });
  db.upsertRepoItem(item21, T0);
  const raw21 = { ...rawJudgeNoScope, number: 21 };
  const evA1_21 = makeLeaseEvent(
    makeLeasePayload({ issue: 21, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-21', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 201, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const gh2 = makeMockGhCommentTracker({
    rawIssue: raw21,
    initialComments: [{ id: 201, body: evA1_21.body, user: { login: 'worker-bot' }, created_at: evA1_21.created_at_iso }],
    login: 'judge-bot',
    nowMs: T0,
  });
  const claim21 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item21,
    cfg,
    instanceId: 'inst-j1',
    nowMs: T0,
    execFn: gh2.execFn,
  });
  assert.equal(claim21.ok, true, claim21.reason);
  assert.equal(claim21.claimPayload.takeoverNonce, undefined);
  assert.equal(claim21.claimPayload.stage, 'stage:judge');
  assert.equal(db.getRepoItem(SCOPE_KEY, 21)?.active_leases?.default?.nonce, claim21.claimNonce);

  // 4. Bounce back to stage:work after [A1-24, J1-24(takeoverNonce='A1-24')] -> W2 pre-check sees J1-24, writes takeoverNonce: J1-24, wins
  const item24Work = makeItem({ number: 24, labels: ['stage:work', 'P2'], updatedAtMs: T0 + 10_000 });
  const evA1_24 = makeLeaseEvent(
    makeLeasePayload({ issue: 24, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-24', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 241, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const evJ1_24 = makeLeaseEvent(
    makeLeasePayload({
      issue: 24,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1-24',
      stage: 'stage:judge',
      takeoverNonce: 'A1-24',
      expiresAtMs: T0 + 45 * 60_000,
    }),
    { id: 242, login: 'judge-bot', createdAtMs: T0 - 10_000 }
  );
  db.upsertRepoItem(item24Work, T0 + 10_000);
  db.upsertRepoEvents(SCOPE_KEY, 24, [evA1_24, evJ1_24]);
  const raw24Work = { ...raw21, number: 24, labels: [{ name: 'stage:work' }, { name: 'P2' }] };
  const ghBounce = makeMockGhCommentTracker({
    rawIssue: raw24Work,
    initialComments: [
      { id: 241, body: evA1_24.body, user: { login: 'worker-bot' }, created_at: evA1_24.created_at_iso },
      { id: 242, body: evJ1_24.body, user: { login: 'judge-bot' }, created_at: evJ1_24.created_at_iso },
    ],
    login: 'worker-bot',
    nowMs: T0 + 10_000,
  });
  const claimW2 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: workerSub,
    target: { status: 'ready', slot: 'default', unit: 'Worker-B', model: 'claude-sonnet' },
    item: item24Work,
    cfg,
    instanceId: 'inst-w2',
    nowMs: T0 + 10_000,
    execFn: ghBounce.execFn,
  });
  assert.equal(claimW2.ok, true, claimW2.reason);
  assert.equal(claimW2.claimPayload.stage, 'stage:work');
  assert.equal(claimW2.claimPayload.takeoverNonce, 'J1-24');
  assert.equal(db.getRepoItem(SCOPE_KEY, 24)?.active_leases?.default?.nonce, claimW2.claimNonce);

  // 5. Concurrent [A1, J1, J2]: J2 loses with lease_readback_conflict, releases only J2, SQLite stays J1 (NOT A1!)
  const item22 = makeItem({ number: 22, labels: ['stage:judge', 'P2'] });
  const evA1_22 = makeLeaseEvent(
    makeLeasePayload({ issue: 22, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-22', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 301, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const evJ1_22 = makeLeaseEvent(
    makeLeasePayload({
      issue: 22,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1-22',
      stage: 'stage:judge',
      takeoverNonce: 'A1-22',
      expiresAtMs: T0 + 45 * 60_000,
    }),
    { id: 302, login: 'judge-bot', createdAtMs: T0 - 10_000 }
  );
  db.upsertRepoItem(item22, T0);
  db.upsertRepoEvents(SCOPE_KEY, 22, [evA1_22]);
  const ghRace = makeMockGhCommentTracker({
    rawIssue: { ...rawJudgeNoScope, number: 22 },
    initialComments: [
      { id: 301, body: evA1_22.body, user: { login: 'worker-bot' }, created_at: evA1_22.created_at_iso },
      { id: 302, body: evJ1_22.body, user: { login: 'judge-bot' }, created_at: evJ1_22.created_at_iso },
    ],
    login: 'judge-bot',
    nowMs: T0,
  });
  const claimJ2 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item22,
    cfg,
    instanceId: 'inst-j2',
    nowMs: T0,
    execFn: ghRace.execFn,
  });
  assert.equal(claimJ2.ok, false);
  assert.equal(claimJ2.status, 'claim_backoff');
  assert.match(String(claimJ2.reason || ''), /lease_readback_conflict/);
  assert.equal(db.getRepoItem(SCOPE_KEY, 22)?.active_leases?.default?.nonce, 'J1-22');
  const releasedNonces = ghRace.postedBodies
    .map(parseLeasePayloadFromBody)
    .filter((p) => p?.status === 'released')
    .map((p) => p.nonce);
  assert.deepEqual(releasedNonces, [claimJ2.claimNonce]);

  // 6. Dual stage:* transient -> claimPayload.stage MUST be omitted/empty
  const item23 = makeItem({ number: 23, labels: ['stage:work', 'stage:judge', 'P2'] });
  db.upsertRepoItem(item23, T0);
  const ghDual = makeMockGhCommentTracker({
    rawIssue: { ...rawJudgeNoScope, number: 23, labels: [{ name: 'stage:work' }, { name: 'stage:judge' }, { name: 'P2' }] },
    initialComments: [],
    login: 'judge-bot',
    nowMs: T0,
  });
  const claimDual = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item23,
    cfg,
    instanceId: 'inst-j1',
    nowMs: T0,
    execFn: ghDual.execFn,
  });
  assert.equal(claimDual.ok, true, claimDual.reason);
  assert.equal(claimDual.claimPayload.stage, undefined);

  // 7. Same-stage cap change & assignee change preserve A1 and release loser B1/W2
  const feWorkerSub = makeWorkerSub({
    id: 'sub:acme__takeover-app:worker-fe',
    workerAUnit: 'Worker-FE',
    workerBUnit: 'Worker-FE-2',
    allLabels: ['stage:work', 'cap:frontend'],
    claimReadback: true,
  });
  const beWorkerSub = makeWorkerSub({
    id: 'sub:acme__takeover-app:worker-be',
    workerAUnit: 'Worker-BE',
    workerBUnit: 'Worker-BE-2',
    allLabels: ['stage:work', 'cap:backend'],
    claimReadback: true,
  });
  const cfgSameStageCap = normalizeConfig({
    dispatchEnabled: true,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [feWorkerSub, beWorkerSub],
  });
  const evFeA1 = makeLeaseEvent(
    makeLeasePayload({
      issue: 25,
      unit: 'Worker-FE',
      subscriptionId: feWorkerSub.id,
      nonce: 'FE-A1-25',
      stage: 'stage:work',
      expiresAtMs: T0 + 45 * 60_000,
    }),
    { id: 351, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const item25 = makeItem({ number: 25, labels: ['stage:work', 'cap:backend', 'P2'] });
  db.upsertRepoItem(item25, T0);
  db.upsertRepoEvents(SCOPE_KEY, 25, [evFeA1]);
  const ghSameCap = makeMockGhCommentTracker({
    rawIssue: {
      ...rawJudgeNoScope,
      number: 25,
      labels: [{ name: 'stage:work' }, { name: 'cap:backend' }, { name: 'P2' }],
    },
    initialComments: [{ id: 351, body: evFeA1.body, user: { login: 'worker-bot' }, created_at: evFeA1.created_at_iso }],
    login: 'worker-bot',
    nowMs: T0,
  });
  const claimBe25 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: beWorkerSub,
    target: { status: 'ready', slot: 'default', unit: 'Worker-BE', model: 'pro' },
    item: item25,
    cfg: cfgSameStageCap,
    instanceId: 'inst-be',
    nowMs: T0,
    execFn: ghSameCap.execFn,
  });
  assert.equal(claimBe25.ok, false);
  assert.equal(claimBe25.status, 'claim_backoff');
  assert.equal(db.getRepoItem(SCOPE_KEY, 25)?.active_leases?.default?.nonce, 'FE-A1-25');
  assert.deepEqual(
    ghSameCap.postedBodies.map(parseLeasePayloadFromBody).filter((p) => p?.status === 'released').map((p) => p.nonce),
    [claimBe25.claimNonce]
  );

  // Same-stage assignee sharding change (alice -> bob) also keeps A1 and releases loser W2
  const aliceSub = {
    ...makeWorkerSub({
      id: 'sub:acme__takeover-app:worker-alice-rb',
      workerAUnit: 'Worker-Alice',
      workerBUnit: 'Worker-Alice-2',
      claimReadback: true,
    }),
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:work'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      assignees: ['alice'],
      respectLeases: true,
      claimReadback: true,
    },
  };
  const bobSub = {
    ...makeWorkerSub({
      id: 'sub:acme__takeover-app:worker-bob-rb',
      workerAUnit: 'Worker-Bob',
      workerBUnit: 'Worker-Bob-2',
      claimReadback: true,
    }),
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:work'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      assignees: ['bob'],
      respectLeases: true,
      claimReadback: true,
    },
  };
  const cfgSameStageAssignee = normalizeConfig({
    dispatchEnabled: true,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [aliceSub, bobSub],
  });
  const evAlice25 = makeLeaseEvent(
    makeLeasePayload({
      issue: 34,
      unit: 'Worker-Alice',
      subscriptionId: aliceSub.id,
      nonce: 'ALICE-A1-34',
      stage: 'stage:work',
      expiresAtMs: T0 + 45 * 60_000,
    }),
    { id: 352, login: 'alice-bot', createdAtMs: T0 - 60_000 }
  );
  const item34 = makeItem({ number: 34, labels: ['stage:work', 'P2'], assignees: ['bob'] });
  db.upsertRepoItem(item34, T0);
  db.upsertRepoEvents(SCOPE_KEY, 34, [evAlice25]);
  const ghSameAssignee = makeMockGhCommentTracker({
    rawIssue: {
      ...rawJudgeNoScope,
      number: 34,
      labels: [{ name: 'stage:work' }, { name: 'P2' }],
      assignees: [{ login: 'bob' }],
    },
    initialComments: [{ id: 352, body: evAlice25.body, user: { login: 'alice-bot' }, created_at: evAlice25.created_at_iso }],
    login: 'bob-bot',
    nowMs: T0,
  });
  const claimBob34 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: bobSub,
    target: { status: 'ready', slot: 'default', unit: 'Worker-Bob', model: 'pro' },
    item: item34,
    cfg: cfgSameStageAssignee,
    instanceId: 'inst-bob',
    nowMs: T0,
    execFn: ghSameAssignee.execFn,
  });
  assert.equal(claimBob34.ok, false);
  assert.equal(claimBob34.status, 'claim_backoff');
  assert.equal(db.getRepoItem(SCOPE_KEY, 34)?.active_leases?.default?.nonce, 'ALICE-A1-34');
  assert.deepEqual(
    ghSameAssignee.postedBodies.map(parseLeasePayloadFromBody).filter((p) => p?.status === 'released').map((p) => p.nonce),
    [claimBob34.claimNonce]
  );

  // 8. Remote-only A1 -> J1 readback -> (a) release J1 + bounce to stage:work + syncItemDetails stays {}; (b) bounce + W2 wins
  const item26 = makeItem({ number: 26, labels: ['stage:judge', 'P2'] });
  db.upsertRepoItem(item26, T0);
  const evA1_26 = makeLeaseEvent(
    makeLeasePayload({
      issue: 26,
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'A1-26',
      stage: 'stage:work',
      expiresAtMs: T0 + 45 * 60_000,
    }),
    { id: 361, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const raw26 = { ...rawJudgeNoScope, number: 26 };
  const gh26 = makeMockGhCommentTracker({
    rawIssue: raw26,
    initialComments: [{ id: 361, body: evA1_26.body, user: { login: 'worker-bot' }, created_at: evA1_26.created_at_iso }],
    login: 'judge-bot',
    nowMs: T0,
  });
  const claimJ26 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item26,
    cfg,
    instanceId: 'inst-j1',
    nowMs: T0,
    execFn: gh26.execFn,
  });
  assert.equal(claimJ26.ok, true, claimJ26.reason);
  assert.equal(claimJ26.claimPayload.takeoverNonce, undefined);
  assert.equal(db.getRepoItem(SCOPE_KEY, 26)?.active_leases?.default?.nonce, claimJ26.claimNonce);
  await releaseClaimedLeaseOnAbort(db, claimJ26, { reason: 'abort_bounce', nowMs: T0 + 5_000, execFn: gh26.execFn });
  assert.deepEqual(db.getRepoItem(SCOPE_KEY, 26)?.active_leases, {});
  const raw26Work = { ...raw26, labels: [{ name: 'stage:work' }, { name: 'P2' }] };
  await syncItemDetails(db, cfg.repos[0], raw26Work, { cfg, nowMs: T0 + 6_000, execFn: gh26.execFn });
  assert.deepEqual(db.getRepoItem(SCOPE_KEY, 26)?.active_leases, {});
  assert.equal(
    gh26.postedBodies.some((b) => parseLeasePayloadFromBody(b)?.nonce === 'A1-26' && parseLeasePayloadFromBody(b)?.status === 'released'),
    false
  );

  // (b) Without releasing J1, bounce to stage:work -> W2 takes over J1 (never resurrecting A1)
  const item27 = makeItem({ number: 27, labels: ['stage:judge', 'P2'] });
  db.upsertRepoItem(item27, T0);
  const evA1_27 = makeLeaseEvent(
    makeLeasePayload({
      issue: 27,
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'A1-27',
      stage: 'stage:work',
      expiresAtMs: T0 + 45 * 60_000,
    }),
    { id: 371, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const raw27 = { ...rawJudgeNoScope, number: 27 };
  const gh27 = makeMockGhCommentTracker({
    rawIssue: raw27,
    initialComments: [{ id: 371, body: evA1_27.body, user: { login: 'worker-bot' }, created_at: evA1_27.created_at_iso }],
    login: 'judge-bot',
    nowMs: T0,
  });
  const claimJ27 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item27,
    cfg,
    instanceId: 'inst-j1',
    nowMs: T0,
    execFn: gh27.execFn,
  });
  assert.equal(claimJ27.ok, true, claimJ27.reason);
  const raw27Work = { ...raw27, labels: [{ name: 'stage:work' }, { name: 'P2' }] };
  const gh27Work = makeMockGhCommentTracker({
    rawIssue: raw27Work,
    initialComments: gh27.comments,
    login: 'worker-bot',
    nowMs: T0 + 10_000,
  });
  const item27Work = makeItem({ number: 27, labels: ['stage:work', 'P2'], updatedAtMs: T0 + 10_000 });
  db.upsertRepoItem(item27Work, T0 + 10_000);
  const claimW27 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: workerSub,
    target: { status: 'ready', slot: 'default', unit: 'Worker-B', model: 'claude-sonnet' },
    item: item27Work,
    cfg,
    instanceId: 'inst-w2',
    nowMs: T0 + 10_000,
    execFn: gh27Work.execFn,
  });
  assert.equal(claimW27.ok, true, claimW27.reason);
  assert.equal(claimW27.claimPayload.takeoverNonce, claimJ27.claimNonce);
  assert.equal(db.getRepoItem(SCOPE_KEY, 27)?.active_leases?.default?.nonce, claimW27.claimNonce);

  // 9. Zero stage label with stale residual item.stage MUST NOT emit stage or takeoverNonce
  const item28 = {
    ...makeItem({ number: 28, labels: ['P2'] }),
    stage: 'stage:judge',
  };
  const evA1_28 = makeLeaseEvent(
    makeLeasePayload({ issue: 28, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-28', stage: 'stage:work', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 381, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  db.upsertRepoItem(item28, T0);
  db.upsertRepoEvents(SCOPE_KEY, 28, [evA1_28]);
  const gh28 = makeMockGhCommentTracker({
    rawIssue: { ...rawJudgeNoScope, number: 28, labels: [{ name: 'P2' }] },
    initialComments: [{ id: 381, body: evA1_28.body, user: { login: 'worker-bot' }, created_at: evA1_28.created_at_iso }],
    login: 'judge-bot',
    nowMs: T0,
  });
  const claim28 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item28,
    cfg,
    instanceId: 'inst-j1',
    nowMs: T0,
    execFn: gh28.execFn,
  });
  assert.equal(claim28.ok, false);
  assert.equal(claim28.claimPayload.stage, undefined);
  assert.equal(claim28.claimPayload.takeoverNonce, undefined);

  // 10. labels_json-only row (no item.labels) MUST extract unique stage and takeoverNonce
  const item29 = {
    scope_key: SCOPE_KEY,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    number: 29,
    kind: 'issue',
    title: 'labels_json only',
    body: 'Spec-Rev: r3',
    state: 'open',
    labels_json: JSON.stringify(['stage:judge', 'P2']),
    assignees: [],
    updated_at_ms: T0,
  };
  const evA1_29 = makeLeaseEvent(
    makeLeasePayload({ issue: 29, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-29', stage: 'stage:work', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 391, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  db.upsertRepoItem({ ...item29, labels: ['stage:judge', 'P2'] }, T0);
  db.upsertRepoEvents(SCOPE_KEY, 29, [evA1_29]);
  const gh29 = makeMockGhCommentTracker({
    rawIssue: { ...rawJudgeNoScope, number: 29 },
    initialComments: [{ id: 391, body: evA1_29.body, user: { login: 'worker-bot' }, created_at: evA1_29.created_at_iso }],
    login: 'judge-bot',
    nowMs: T0,
  });
  const claim29 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item29,
    cfg,
    instanceId: 'inst-j1',
    nowMs: T0,
    execFn: gh29.execFn,
  });
  assert.equal(claim29.ok, true, claim29.reason);
  assert.equal(claim29.claimPayload.stage, 'stage:judge');
  assert.equal(claim29.claimPayload.takeoverNonce, 'A1-29');

  // 11. Multi-round [A1, J1, W2, J2 (no local W2 hint)] -> confirmBody writes takeoverNonce: W2 (NOT A1),
  //     subsequent bounce back to stage:work + syncItemDetails keeps J2 without resurrecting W2 or A1,
  //     and releasing J2 clears slot to {}
  const item35Judge = makeItem({ number: 35, labels: ['stage:judge', 'P2'], updatedAtMs: T0 + 20_000 });
  const evA1_35 = makeLeaseEvent(
    makeLeasePayload({
      issue: 35,
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'A1-35',
      stage: 'stage:work',
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 392, login: 'worker-bot', createdAtMs: T0 - 90_000 }
  );
  const evJ1_35 = makeLeaseEvent(
    makeLeasePayload({
      issue: 35,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1-35',
      stage: 'stage:judge',
      takeoverNonce: 'A1-35',
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 393, login: 'judge-bot', createdAtMs: T0 - 60_000 }
  );
  const evW2_35 = makeLeaseEvent(
    makeLeasePayload({
      issue: 35,
      unit: 'Worker-B',
      subscriptionId: workerSub.id,
      instanceId: 'inst-w2',
      nonce: 'W2-35',
      stage: 'stage:work',
      takeoverNonce: 'J1-35',
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 394, login: 'worker-bot', createdAtMs: T0 - 30_000 }
  );
  // Local DB only knows up to J1-35 (missing remote W2-35), so precheck cannot set takeoverNonce
  db.upsertRepoItem(item35Judge, T0 + 20_000);
  db.upsertRepoEvents(SCOPE_KEY, 35, [evA1_35, evJ1_35]);
  const raw35Judge = { ...rawJudgeNoScope, number: 35 };
  const gh35 = makeMockGhCommentTracker({
    rawIssue: raw35Judge,
    initialComments: [
      { id: 392, body: evA1_35.body, user: { login: 'worker-bot' }, created_at: evA1_35.created_at_iso },
      { id: 393, body: evJ1_35.body, user: { login: 'judge-bot' }, created_at: evJ1_35.created_at_iso },
      { id: 394, body: evW2_35.body, user: { login: 'worker-bot' }, created_at: evW2_35.created_at_iso },
    ],
    login: 'judge-bot',
    nowMs: T0 + 20_000,
  });
  const claimJ2_35 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item35Judge,
    cfg,
    instanceId: 'inst-j2',
    nowMs: T0 + 20_000,
    execFn: gh35.execFn,
  });
  assert.equal(claimJ2_35.ok, true, claimJ2_35.reason);
  assert.equal(claimJ2_35.claimPayload.takeoverNonce, undefined);
  const postedJ2Payloads = gh35.postedBodies.map(parseLeasePayloadFromBody);
  assert.equal(postedJ2Payloads.length, 2, 'must post initial claim and takeover confirmation');
  assert.equal(postedJ2Payloads[0]?.takeoverNonce, undefined);
  assert.equal(postedJ2Payloads[1]?.nonce, claimJ2_35.claimNonce);
  assert.equal(postedJ2Payloads[1]?.takeoverNonce, 'W2-35');
  assert.equal(db.getRepoItem(SCOPE_KEY, 35)?.active_leases?.default?.nonce, claimJ2_35.claimNonce);

  // Bounce back to stage:work while A1-35 and W2-35 are still unexpired -> J2 stays active, W2/A1 do NOT resurrect
  const raw35Work = { ...raw35Judge, labels: [{ name: 'stage:work' }, { name: 'P2' }] };
  await syncItemDetails(db, cfg.repos[0], raw35Work, { cfg, nowMs: T0 + 25_000, execFn: gh35.execFn });
  assert.equal(db.getRepoItem(SCOPE_KEY, 35)?.active_leases?.default?.nonce, claimJ2_35.claimNonce);
  await releaseClaimedLeaseOnAbort(db, claimJ2_35, { reason: 'done_bounce', nowMs: T0 + 30_000, execFn: gh35.execFn });
  assert.deepEqual(db.getRepoItem(SCOPE_KEY, 35)?.active_leases, {});

  // 12. Prior takeover already released [A1, J1(takeoverNonce='A1'), J1_released, J2] -> slot was empty,
  //     must NOT post redundant takeover confirmation with takeoverNonce: 'A1'
  const item36 = makeItem({ number: 36, labels: ['stage:judge', 'P2'], updatedAtMs: T0 + 20_000 });
  const evA1_36 = makeLeaseEvent(
    makeLeasePayload({
      issue: 36,
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'A1-36',
      stage: 'stage:work',
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 395, login: 'worker-bot', createdAtMs: T0 - 90_000 }
  );
  const evJ1_36 = makeLeaseEvent(
    makeLeasePayload({
      issue: 36,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1-36',
      stage: 'stage:judge',
      takeoverNonce: 'A1-36',
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 396, login: 'judge-bot', createdAtMs: T0 - 60_000 }
  );
  const evJ1Rel_36 = makeLeaseEvent(
    makeLeasePayload({
      issue: 36,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1-36',
      status: 'released',
    }),
    { id: 397, login: 'judge-bot', createdAtMs: T0 - 30_000 }
  );
  db.upsertRepoItem(item36, T0 + 20_000);
  const gh36 = makeMockGhCommentTracker({
    rawIssue: { ...rawJudgeNoScope, number: 36 },
    initialComments: [
      { id: 395, body: evA1_36.body, user: { login: 'worker-bot' }, created_at: evA1_36.created_at_iso },
      { id: 396, body: evJ1_36.body, user: { login: 'judge-bot' }, created_at: evJ1_36.created_at_iso },
      { id: 397, body: evJ1Rel_36.body, user: { login: 'judge-bot' }, created_at: evJ1Rel_36.created_at_iso },
    ],
    login: 'judge-bot',
    nowMs: T0 + 20_000,
  });
  const claimJ2_36 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item36,
    cfg,
    instanceId: 'inst-j2',
    nowMs: T0 + 20_000,
    execFn: gh36.execFn,
  });
  assert.equal(claimJ2_36.ok, true, claimJ2_36.reason);
  assert.equal(gh36.postedBodies.length, 1, 'empty slot after released takeover must not post redundant confirmation');
  assert.equal(parseLeasePayloadFromBody(gh36.postedBodies[0])?.takeoverNonce, undefined);
  assert.equal(db.getRepoItem(SCOPE_KEY, 36)?.active_leases?.default?.nonce, claimJ2_36.claimNonce);

  // 13. Concurrent [A1, J1, J2] without local A1 hint: J1 wins over later J2 (from another Judge sub),
  //     priorWinner must slice strictly before J1 to get A1 (NOT J2), so confirm writes takeoverNonce='A1-37'
  //     and subsequent bounce to stage:work does NOT resurrect A1-37
  const judgeSub2 = makeJudgeSub({ id: 'sub:acme__takeover-app:judge-peer', unit: 'Judge-Peer' });
  const cfgWithPeerJudge = normalizeConfig({
    dispatchEnabled: true,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerSub, judgeSub, judgeSub2],
  });
  const item37 = makeItem({ number: 37, labels: ['stage:judge', 'P2'], updatedAtMs: T0 + 20_000 });
  const evA1_37 = makeLeaseEvent(
    makeLeasePayload({
      issue: 37,
      unit: 'Worker-A',
      subscriptionId: workerSub.id,
      nonce: 'A1-37',
      stage: 'stage:work',
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 398, login: 'worker-bot', createdAtMs: T0 - 90_000 }
  );
  const evJ2_37 = makeLeaseEvent(
    makeLeasePayload({
      issue: 37,
      unit: 'Judge-Peer',
      subscriptionId: judgeSub2.id,
      instanceId: 'inst-j2-peer',
      nonce: 'J2-37',
      stage: 'stage:judge',
      expiresAtMs: T0 + 60 * 60_000,
    }),
    { id: 6000, login: 'judge-bot', createdAtMs: T0 + 21_500 }
  );
  db.upsertRepoItem(item37, T0 + 20_000);
  const raw37Judge = { ...rawJudgeNoScope, number: 37 };
  const gh37 = makeMockGhCommentTracker({
    rawIssue: raw37Judge,
    initialComments: [
      { id: 398, body: evA1_37.body, user: { login: 'worker-bot' }, created_at: evA1_37.created_at_iso },
    ],
    login: 'judge-bot',
    nowMs: T0 + 20_000,
  });
  let injectedJ2_37 = false;
  const execFn37 = async (bin, args) => {
    const res = await gh37.execFn(bin, args);
    const isPost = args.includes('-X') && args[args.indexOf('-X') + 1] === 'POST';
    if (isPost && !injectedJ2_37) {
      injectedJ2_37 = true;
      gh37.comments.push({
        id: 6000,
        body: evJ2_37.body,
        user: { login: 'judge-bot' },
        created_at: evJ2_37.created_at_iso,
      });
    }
    return res;
  };
  const claimJ1_37 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item37,
    cfg: cfgWithPeerJudge,
    instanceId: 'inst-j1',
    nowMs: T0 + 20_000,
    execFn: execFn37,
  });
  assert.equal(claimJ1_37.ok, true, claimJ1_37.reason);
  const posted37 = gh37.postedBodies.map(parseLeasePayloadFromBody);
  assert.equal(posted37.length, 2, 'must post initial claim and takeover confirmation');
  assert.equal(posted37[1]?.takeoverNonce, 'A1-37', 'must supersede A1-37, never later concurrent J2-37');
  assert.notEqual(posted37[1]?.takeoverNonce, 'J2-37');
  const raw37Work = { ...raw37Judge, labels: [{ name: 'stage:work' }, { name: 'P2' }] };
  await syncItemDetails(db, cfgWithPeerJudge.repos[0], raw37Work, {
    cfg: cfgWithPeerJudge,
    nowMs: T0 + 25_000,
    execFn: execFn37,
  });
  assert.equal(db.getRepoItem(SCOPE_KEY, 37)?.active_leases?.default?.nonce, claimJ1_37.claimNonce);

  // 14. Stale non-empty local hint ([A1] locally, [A1, J1->A1, W2->J1] remotely) MUST be corrected
  //     during readback to W2, survive bounce to stage:work, and clear to {} after release + sync;
  //     also verify dedup when local hint is already up-to-date or remote slot is empty
  const item38Judge = makeItem({ number: 38, labels: ['stage:judge', 'P2'], updatedAtMs: T0 + 20_000 });
  const evA1_38 = makeLeaseEvent(
    makeLeasePayload({ issue: 38, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-38', stage: 'stage:work', expiresAtMs: T0 + 60 * 60_000 }),
    { id: 4101, login: 'worker-bot', createdAtMs: T0 - 90_000 }
  );
  const evJ1_38 = makeLeaseEvent(
    makeLeasePayload({ issue: 38, unit: 'Judge', subscriptionId: judgeSub.id, instanceId: 'inst-j1', nonce: 'J1-38', stage: 'stage:judge', takeoverNonce: 'A1-38', expiresAtMs: T0 + 60 * 60_000 }),
    { id: 4102, login: 'judge-bot', createdAtMs: T0 - 60_000 }
  );
  const evW2_38 = makeLeaseEvent(
    makeLeasePayload({ issue: 38, unit: 'Worker-B', subscriptionId: workerSub.id, instanceId: 'inst-w2', nonce: 'W2-38', stage: 'stage:work', takeoverNonce: 'J1-38', expiresAtMs: T0 + 60 * 60_000 }),
    { id: 4103, login: 'worker-bot', createdAtMs: T0 - 30_000 }
  );
  db.upsertRepoItem(item38Judge, T0 + 20_000);
  db.upsertRepoEvents(SCOPE_KEY, 38, [evA1_38]);
  const raw38Judge = { ...rawJudgeNoScope, number: 38 };
  const gh38 = makeMockGhCommentTracker({
    rawIssue: raw38Judge,
    initialComments: [
      { id: 4101, body: evA1_38.body, user: { login: 'worker-bot' }, created_at: evA1_38.created_at_iso },
      { id: 4102, body: evJ1_38.body, user: { login: 'judge-bot' }, created_at: evJ1_38.created_at_iso },
      { id: 4103, body: evW2_38.body, user: { login: 'worker-bot' }, created_at: evW2_38.created_at_iso },
    ],
    login: 'judge-bot',
    nowMs: T0 + 20_000,
  });
  const claimJ2_38 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item38Judge,
    cfg,
    instanceId: 'inst-j2',
    nowMs: T0 + 20_000,
    execFn: gh38.execFn,
  });
  assert.equal(claimJ2_38.ok, true, claimJ2_38.reason);
  assert.equal(claimJ2_38.claimPayload.takeoverNonce, 'A1-38', 'stale local DB precheck wrote A1-38');
  const posted38 = gh38.postedBodies.map(parseLeasePayloadFromBody);
  assert.equal(posted38.length, 2, 'must post corrective confirmation when stale local hint != W2-38');
  assert.equal(posted38[1]?.nonce, claimJ2_38.claimNonce);
  assert.equal(posted38[1]?.takeoverNonce, 'W2-38');
  const raw38Work = { ...raw38Judge, labels: [{ name: 'stage:work' }, { name: 'P2' }] };
  await syncItemDetails(db, cfg.repos[0], raw38Work, { cfg, nowMs: T0 + 25_000, execFn: gh38.execFn });
  assert.equal(db.getRepoItem(SCOPE_KEY, 38)?.active_leases?.default?.nonce, claimJ2_38.claimNonce);
  await releaseClaimedLeaseOnAbort(db, claimJ2_38, { reason: 'done_38', nowMs: T0 + 30_000, execFn: gh38.execFn });
  assert.deepEqual(db.getRepoItem(SCOPE_KEY, 38)?.active_leases, {});
  await syncItemDetails(db, cfg.repos[0], raw38Work, { cfg, nowMs: T0 + 31_000, execFn: gh38.execFn });
  assert.deepEqual(db.getRepoItem(SCOPE_KEY, 38)?.active_leases, {});
  await syncItemDetails(db, cfg.repos[0], raw38Judge, { cfg, nowMs: T0 + 32_000, execFn: gh38.execFn });
  assert.deepEqual(db.getRepoItem(SCOPE_KEY, 38)?.active_leases, {});
  assert.equal(
    gh38.postedBodies.some((b) => {
      const p = parseLeasePayloadFromBody(b);
      return p?.status === 'released' && ['A1-38', 'J1-38', 'W2-38'].includes(p?.nonce);
    }),
    false
  );

  // Stale local [A1] while remote slot is empty [A1, J1->A1, J1_released] must NOT post confirmation
  const item39Judge = makeItem({ number: 39, labels: ['stage:judge', 'P2'], updatedAtMs: T0 + 20_000 });
  db.upsertRepoItem(item39Judge, T0 + 20_000);
  db.upsertRepoEvents(SCOPE_KEY, 39, [evA1_36]);
  const gh39 = makeMockGhCommentTracker({
    rawIssue: { ...rawJudgeNoScope, number: 39 },
    initialComments: [
      { id: 395, body: evA1_36.body, user: { login: 'worker-bot' }, created_at: evA1_36.created_at_iso },
      { id: 396, body: evJ1_36.body, user: { login: 'judge-bot' }, created_at: evJ1_36.created_at_iso },
      { id: 397, body: evJ1Rel_36.body, user: { login: 'judge-bot' }, created_at: evJ1Rel_36.created_at_iso },
    ],
    login: 'judge-bot',
    nowMs: T0 + 20_000,
  });
  const claimJ2_39 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item39Judge,
    cfg,
    instanceId: 'inst-j2',
    nowMs: T0 + 20_000,
    execFn: gh39.execFn,
  });
  assert.equal(claimJ2_39.ok, true, claimJ2_39.reason);
  assert.equal(gh39.postedBodies.length, 1, 'empty remote slot must not post redundant confirmation');

  // Up-to-date local hint ([A1, J1, W2] locally and remotely) posts only 1 comment (no duplicate confirm)
  const item39b = makeItem({ number: 390, labels: ['stage:judge', 'P2'], updatedAtMs: T0 + 20_000 });
  db.upsertRepoItem(item39b, T0 + 20_000);
  db.upsertRepoEvents(SCOPE_KEY, 390, [
    { ...evA1_38, body: evA1_38.body.replace('"issue":38', '"issue":390') },
    { ...evJ1_38, body: evJ1_38.body.replace('"issue":38', '"issue":390') },
    { ...evW2_38, body: evW2_38.body.replace('"issue":38', '"issue":390') },
  ]);
  const gh39b = makeMockGhCommentTracker({
    rawIssue: { ...rawJudgeNoScope, number: 390 },
    initialComments: [
      { id: 4101, body: evA1_38.body.replace('"issue":38', '"issue":390'), user: { login: 'worker-bot' }, created_at: evA1_38.created_at_iso },
      { id: 4102, body: evJ1_38.body.replace('"issue":38', '"issue":390'), user: { login: 'judge-bot' }, created_at: evJ1_38.created_at_iso },
      { id: 4103, body: evW2_38.body.replace('"issue":38', '"issue":390'), user: { login: 'worker-bot' }, created_at: evW2_38.created_at_iso },
    ],
    login: 'judge-bot',
    nowMs: T0 + 20_000,
  });
  const claimJ2_39b = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item39b,
    cfg,
    instanceId: 'inst-j2',
    nowMs: T0 + 20_000,
    execFn: gh39b.execFn,
  });
  assert.equal(claimJ2_39b.ok, true, claimJ2_39b.reason);
  assert.equal(gh39b.postedBodies.length, 1, 'matching local takeoverNonce must not post duplicate confirmation');
  assert.equal(parseLeasePayloadFromBody(gh39b.postedBodies[0])?.takeoverNonce, 'W2-38');

  // 15. Required takeover confirmation comment POST failure MUST fail-closed (never return ok=true),
  //     roll back ONLY own claim (never release A1/W2), and allow clean recovery retry across both
  //     single-round [A1] and multi-round [A1, J1, W2] (including recovery from a fresh DB)
  for (const scenario of [
    {
      num: 40,
      priorNonce: 'A1-40',
      initialComments: [
        {
          id: 4201,
          body: makeLeaseEvent(makeLeasePayload({ issue: 40, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-40', stage: 'stage:work', expiresAtMs: T0 + 60 * 60_000 }), { id: 4201, login: 'worker-bot', createdAtMs: T0 - 90_000 }).body,
          user: { login: 'worker-bot' },
          created_at: new Date(T0 - 90_000).toISOString(),
        },
      ],
    },
    {
      num: 41,
      priorNonce: 'W2-41',
      initialComments: [
        {
          id: 4301,
          body: makeLeaseEvent(makeLeasePayload({ issue: 41, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-41', stage: 'stage:work', expiresAtMs: T0 + 60 * 60_000 }), { id: 4301, login: 'worker-bot', createdAtMs: T0 - 90_000 }).body,
          user: { login: 'worker-bot' },
          created_at: new Date(T0 - 90_000).toISOString(),
        },
        {
          id: 4302,
          body: makeLeaseEvent(makeLeasePayload({ issue: 41, unit: 'Judge', subscriptionId: judgeSub.id, instanceId: 'inst-j1', nonce: 'J1-41', stage: 'stage:judge', takeoverNonce: 'A1-41', expiresAtMs: T0 + 60 * 60_000 }), { id: 4302, login: 'judge-bot', createdAtMs: T0 - 60_000 }).body,
          user: { login: 'judge-bot' },
          created_at: new Date(T0 - 60_000).toISOString(),
        },
        {
          id: 4303,
          body: makeLeaseEvent(makeLeasePayload({ issue: 41, unit: 'Worker-B', subscriptionId: workerSub.id, instanceId: 'inst-w2', nonce: 'W2-41', stage: 'stage:work', takeoverNonce: 'J1-41', expiresAtMs: T0 + 60 * 60_000 }), { id: 4303, login: 'worker-bot', createdAtMs: T0 - 30_000 }).body,
          user: { login: 'worker-bot' },
          created_at: new Date(T0 - 30_000).toISOString(),
        },
      ],
    },
    {
      num: 410,
      priorNonce: 'W2-410',
      localEvents: [
        makeLeaseEvent(makeLeasePayload({ issue: 410, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-410', stage: 'stage:work', expiresAtMs: T0 + 60 * 60_000 }), { id: 4311, login: 'worker-bot', createdAtMs: T0 - 90_000 }),
      ],
      initialComments: [
        {
          id: 4311,
          body: makeLeaseEvent(makeLeasePayload({ issue: 410, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-410', stage: 'stage:work', expiresAtMs: T0 + 60 * 60_000 }), { id: 4311, login: 'worker-bot', createdAtMs: T0 - 90_000 }).body,
          user: { login: 'worker-bot' },
          created_at: new Date(T0 - 90_000).toISOString(),
        },
        {
          id: 4312,
          body: makeLeaseEvent(makeLeasePayload({ issue: 410, unit: 'Judge', subscriptionId: judgeSub.id, instanceId: 'inst-j1', nonce: 'J1-410', stage: 'stage:judge', takeoverNonce: 'A1-410', expiresAtMs: T0 + 60 * 60_000 }), { id: 4312, login: 'judge-bot', createdAtMs: T0 - 60_000 }).body,
          user: { login: 'judge-bot' },
          created_at: new Date(T0 - 60_000).toISOString(),
        },
        {
          id: 4313,
          body: makeLeaseEvent(makeLeasePayload({ issue: 410, unit: 'Worker-B', subscriptionId: workerSub.id, instanceId: 'inst-w2', nonce: 'W2-410', stage: 'stage:work', takeoverNonce: 'J1-410', expiresAtMs: T0 + 60 * 60_000 }), { id: 4313, login: 'worker-bot', createdAtMs: T0 - 30_000 }).body,
          user: { login: 'worker-bot' },
          created_at: new Date(T0 - 30_000).toISOString(),
        },
      ],
    },
  ]) {
    const itemFail = makeItem({ number: scenario.num, labels: ['stage:judge', 'P2'], updatedAtMs: T0 + 20_000 });
    db.upsertRepoItem(itemFail, T0 + 20_000);
    if (scenario.localEvents?.length) {
      db.upsertRepoEvents(SCOPE_KEY, scenario.num, scenario.localEvents);
    }
    const rawFailJudge = { ...rawJudgeNoScope, number: scenario.num };
    const ghFail = makeMockGhCommentTracker({
      rawIssue: rawFailJudge,
      initialComments: scenario.initialComments,
      login: 'judge-bot',
      nowMs: T0 + 20_000,
    });
    let failConfirmPost = true;
    const execWithConfirmFailure = async (bin, args) => {
      const isPost = args.includes('-X') && args[args.indexOf('-X') + 1] === 'POST';
      const bodyStr = String(args.find((a) => typeof a === 'string' && a.startsWith('body=')) || '');
      if (isPost && failConfirmPost && bodyStr.includes(`"takeoverNonce":"${scenario.priorNonce}"`)) {
        throw new Error('502 Bad Gateway during takeover confirmation');
      }
      return ghFail.execFn(bin, args);
    };
    const claimFailed = await claimAndVerifyLeaseWithReadback(db, {
      subscription: judgeSub,
      target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
      item: itemFail,
      cfg,
      instanceId: 'inst-j2-fail',
      nowMs: T0 + 20_000,
      execFn: execWithConfirmFailure,
    });
    assert.equal(claimFailed.ok, false, `issue #${scenario.num}: confirm POST failure must fail-closed`);
    assert.equal(claimFailed.status, 'claim_backoff');
    assert.match(claimFailed.reason, /takeover_confirm_failed/);
    const failPosted = ghFail.postedBodies.map(parseLeasePayloadFromBody);
    assert.deepEqual(
      failPosted.map((p) => [p?.nonce, p?.status]),
      [
        [claimFailed.claimNonce, 'active'],
        [claimFailed.claimNonce, 'released'],
      ],
      `issue #${scenario.num}: must roll back ONLY own claim and never release ${scenario.priorNonce}`
    );

    // Recovery retry from a fresh empty local DB (worst case: did not record prior rollback locally)
    failConfirmPost = false;
    const { db: freshDb } = makeTempEnv(t);
    freshDb.upsertRepoItem(itemFail, T0 + 25_000);
    const claimRecovered = await claimAndVerifyLeaseWithReadback(freshDb, {
      subscription: judgeSub,
      target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
      item: itemFail,
      cfg,
      instanceId: 'inst-j3-recover',
      nowMs: T0 + 25_000,
      execFn: execWithConfirmFailure,
    });
    assert.equal(claimRecovered.ok, true, claimRecovered.reason);
    const confirmPosted = ghFail.postedBodies.slice(2).map(parseLeasePayloadFromBody);
    assert.equal(confirmPosted.length, 2, `issue #${scenario.num}: recovery must establish takeoverNonce=${scenario.priorNonce}`);
    assert.equal(confirmPosted[1]?.nonce, claimRecovered.claimNonce);
    assert.equal(confirmPosted[1]?.takeoverNonce, scenario.priorNonce);

    const rawBounceWork = { ...rawFailJudge, labels: [{ name: 'stage:work' }, { name: 'P2' }] };
    await syncItemDetails(freshDb, cfg.repos[0], rawBounceWork, { cfg, nowMs: T0 + 26_000, execFn: execWithConfirmFailure });
    assert.equal(freshDb.getRepoItem(SCOPE_KEY, scenario.num)?.active_leases?.default?.nonce, claimRecovered.claimNonce);

    await releaseClaimedLeaseOnAbort(freshDb, claimRecovered, { reason: 'done_recover', nowMs: T0 + 30_000, execFn: execWithConfirmFailure });
    assert.deepEqual(freshDb.getRepoItem(SCOPE_KEY, scenario.num)?.active_leases, {});
    await syncItemDetails(freshDb, cfg.repos[0], rawBounceWork, { cfg, nowMs: T0 + 31_000, execFn: execWithConfirmFailure });
    assert.deepEqual(freshDb.getRepoItem(SCOPE_KEY, scenario.num)?.active_leases, {});
  }

  // 16. Distinguish remote confirmation write succeeded vs local DB snapshot save failed:
  //     when confirm comment already landed on GitHub, do NOT abort/release own lease on local save error
  const item42Judge = makeItem({ number: 42, labels: ['stage:judge', 'P2'], updatedAtMs: T0 + 20_000 });
  const evA1_42 = makeLeaseEvent(
    makeLeasePayload({ issue: 42, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-42', stage: 'stage:work', expiresAtMs: T0 + 60 * 60_000 }),
    { id: 4401, login: 'worker-bot', createdAtMs: T0 - 90_000 }
  );
  const { db: localErrDb } = makeTempEnv(t);
  localErrDb.upsertRepoItem(item42Judge, T0 + 20_000);
  const raw42Judge = { ...rawJudgeNoScope, number: 42 };
  const gh42 = makeMockGhCommentTracker({
    rawIssue: raw42Judge,
    initialComments: [{ id: 4401, body: evA1_42.body, user: { login: 'worker-bot' }, created_at: evA1_42.created_at_iso }],
    login: 'judge-bot',
    nowMs: T0 + 20_000,
  });
  const origUpsertEvents = localErrDb.upsertRepoEvents.bind(localErrDb);
  let upsertCallCount = 0;
  localErrDb.upsertRepoEvents = (scopeArg, numArg, evsArg) => {
    upsertCallCount += 1;
    if (upsertCallCount === 2) {
      throw new Error('SQLITE_BUSY simulated on local confirm snapshot save');
    }
    return origUpsertEvents(scopeArg, numArg, evsArg);
  };
  const claim42 = await claimAndVerifyLeaseWithReadback(localErrDb, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: item42Judge,
    cfg,
    instanceId: 'inst-j2-localerr',
    nowMs: T0 + 20_000,
    execFn: gh42.execFn,
  });
  assert.equal(claim42.ok, true, claim42.reason);
  const posted42 = gh42.postedBodies.map(parseLeasePayloadFromBody);
  assert.equal(posted42.length, 2, 'must post initial claim and confirmation without rolling back');
  assert.equal(posted42[1]?.takeoverNonce, 'A1-42');
  assert.equal(posted42.some((p) => p?.status === 'released'), false);
  localErrDb.upsertRepoEvents = origUpsertEvents;
  const raw42Work = { ...raw42Judge, labels: [{ name: 'stage:work' }, { name: 'P2' }] };
  await syncItemDetails(localErrDb, cfg.repos[0], raw42Work, { cfg, nowMs: T0 + 25_000, execFn: gh42.execFn });
  assert.equal(localErrDb.getRepoItem(SCOPE_KEY, 42)?.active_leases?.default?.nonce, claim42.claimNonce);
  await releaseClaimedLeaseOnAbort(localErrDb, claim42, { reason: 'done_42', nowMs: T0 + 30_000, execFn: gh42.execFn });
  assert.deepEqual(localErrDb.getRepoItem(SCOPE_KEY, 42)?.active_leases, {});
  await syncItemDetails(localErrDb, cfg.repos[0], raw42Work, { cfg, nowMs: T0 + 31_000, execFn: gh42.execFn });
  assert.deepEqual(localErrDb.getRepoItem(SCOPE_KEY, 42)?.active_leases, {});
});

test('lease-claim: interleaved dual-instance Judge takeover (J1 blind, J2 hinted) preserves J1 across bounce, W2 takeover, both release orders, and controls', async (t) => {
  const workerSub = makeWorkerSub();
  const judgeSub = makeJudgeSub({ claimReadback: true });
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerSub, judgeSub],
  });
  const rawJudgeBase = {
    number: 43,
    title: 'Dual-instance interleaved takeover #43',
    body: 'Spec-Rev: r3',
    state: 'open',
    labels: [{ name: 'stage:judge' }, { name: 'P2' }],
    assignees: [],
    updated_at: new Date(T0 + 20_000).toISOString(),
  };

  async function runDualJudgeInterleave({
    issueNum,
    j1HasLocalA1,
    j2HasLocalA1,
    swapConfirmAndRelease = false,
    releaseOrder = 'j2-first',
    failJ1Confirm = false,
  }) {
    const { db: db1 } = makeTempEnv(t);
    const { db: db2 } = makeTempEnv(t);
    const { db: freshDb } = makeTempEnv(t);
    const itemJudge = makeItem({ number: issueNum, labels: ['stage:judge', 'P2'], updatedAtMs: T0 + 20_000 });
    const itemWork = makeItem({ number: issueNum, labels: ['stage:work', 'P2'], updatedAtMs: T0 + 25_000 });
    const evA1 = makeLeaseEvent(
      makeLeasePayload({
        issue: issueNum,
        unit: 'Worker-A',
        subscriptionId: workerSub.id,
        instanceId: 'inst-w1',
        nonce: `A1-${issueNum}`,
        stage: 'stage:work',
        expiresAtMs: T0 + 60 * 60_000,
      }),
      { id: 4500 + issueNum * 10, login: 'worker-bot', createdAtMs: T0 - 90_000 }
    );
    db1.upsertRepoItem(itemJudge, T0 + 20_000);
    db2.upsertRepoItem(itemJudge, T0 + 20_000);
    freshDb.upsertRepoItem(itemJudge, T0 + 20_000);
    if (j1HasLocalA1) db1.upsertRepoEvents(SCOPE_KEY, issueNum, [evA1]);
    if (j2HasLocalA1) db2.upsertRepoEvents(SCOPE_KEY, issueNum, [evA1]);

    const rawIssue = { ...rawJudgeBase, number: issueNum, title: `Dual-instance #${issueNum}` };
    const gh = makeMockGhCommentTracker({
      rawIssue,
      initialComments: [
        { id: 4500 + issueNum * 10, body: evA1.body, user: { login: 'worker-bot' }, created_at: evA1.created_at_iso },
      ],
      login: 'judge-bot',
      nowMs: T0 + 20_000,
    });

    // Coordinate barrier: J1 posts initial claim, then J2 posts initial claim, then J1 reads back & confirms, then J2 reads back & releases
    let j1PostedNotify;
    let j2PostedNotify;
    let j1ConfirmReadyNotify;
    let j2ReleasedNotify;
    let j1ReadbackDoneNotify;
    const j1Posted = new Promise((r) => { j1PostedNotify = r; });
    const j2Posted = new Promise((r) => { j2PostedNotify = r; });
    const j1ConfirmReady = new Promise((r) => { j1ConfirmReadyNotify = r; });
    const j2ReleasedDone = new Promise((r) => { j2ReleasedNotify = r; });
    const j1ReadbackDone = new Promise((r) => { j1ReadbackDoneNotify = r; });
    let j1ClaimCount = 0;
    let j2ClaimCount = 0;
    let heldJ2Release = null;

    const j1Exec = async (bin, args) => {
      const isPost = args.includes('-X') && args[args.indexOf('-X') + 1] === 'POST';
      const bodyStr = String(args.find((a) => typeof a === 'string' && a.startsWith('body=')) || '');
      if (isPost) {
        j1ClaimCount += 1;
        if (j1ClaimCount === 1) {
          const res = await gh.execFn(bin, args);
          j1PostedNotify();
          await j2Posted;
          return res;
        }
        if (failJ1Confirm && bodyStr.includes(`"takeoverNonce":"A1-${issueNum}"`)) {
          throw new Error('502 Bad Gateway during J1 confirm');
        }
        if (swapConfirmAndRelease && bodyStr.includes(`"takeoverNonce":"A1-${issueNum}"`)) {
          j1ConfirmReadyNotify();
          await j2ReleasedDone;
        }
      }
      const res = await gh.execFn(bin, args);
      if (isPost && j1ClaimCount >= 2) {
        j1ReadbackDoneNotify();
      }
      return res;
    };

    const j2Exec = async (bin, args) => {
      const isPost = args.includes('-X') && args[args.indexOf('-X') + 1] === 'POST';
      const bodyStr = String(args.find((a) => typeof a === 'string' && a.startsWith('body=')) || '');
      if (isPost) {
        j2ClaimCount += 1;
        if (j2ClaimCount === 1) {
          await j1Posted;
          const res = await gh.execFn(bin, args);
          j2PostedNotify();
          await (swapConfirmAndRelease ? j1ConfirmReady : j1ReadbackDone);
          return res;
        }
        if (bodyStr.includes('"status":"released"')) {
          if (releaseOrder === 'j1-first') {
            heldJ2Release = { bin, args };
            return {
              stdout: JSON.stringify({
                id: 99900 + issueNum,
                body: bodyStr.slice('body='.length),
                user: { login: 'judge-bot' },
                created_at: new Date(T0 + 29_000).toISOString(),
              }),
              stderr: '',
            };
          }
          const res = await gh.execFn(bin, args);
          j2ReleasedNotify();
          return res;
        }
      }
      return gh.execFn(bin, args);
    };

    const pJ1 = claimAndVerifyLeaseWithReadback(db1, {
      subscription: judgeSub,
      target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
      item: itemJudge,
      cfg,
      instanceId: 'inst-j1',
      nowMs: T0 + 20_000,
      execFn: j1Exec,
    }).then((res) => {
      j1ReadbackDoneNotify();
      return res;
    });

    const pJ2 = claimAndVerifyLeaseWithReadback(db2, {
      subscription: judgeSub,
      target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
      item: itemJudge,
      cfg,
      instanceId: 'inst-j2',
      nowMs: T0 + 20_000,
      execFn: j2Exec,
    });

    const [resJ1, resJ2] = await Promise.all([pJ1, pJ2]);
    return { db1, db2, freshDb, gh, resJ1, resJ2, itemWork, rawIssue, heldJ2Release };
  }

  // Main reproduction: J1 blind (no A1), J2 hinted (has A1) -> comment order: A1, J1, J2(A1), J1_confirm(A1), J2_released
  const mainRun = await runDualJudgeInterleave({
    issueNum: 43,
    j1HasLocalA1: false,
    j2HasLocalA1: true,
  });
  assert.equal(mainRun.resJ1.ok, true, mainRun.resJ1.reason);
  assert.equal(mainRun.resJ2.ok, false);
  assert.equal(mainRun.resJ2.status, 'claim_backoff');
  assert.equal(mainRun.gh.postedBodies.some((b) => parseLeasePayloadFromBody(b)?.nonce === 'A1-43' && parseLeasePayloadFromBody(b)?.status === 'released'), false);
  assert.deepEqual(
    mainRun.gh.comments.slice(1).map((c) => {
      const p = parseLeasePayloadFromBody(c.body);
      return [p?.nonce, p?.status, p?.takeoverNonce || null];
    }),
    [
      [mainRun.resJ1.claimNonce, 'active', null],
      [mainRun.resJ2.claimNonce, 'active', 'A1-43'],
      [mainRun.resJ1.claimNonce, 'active', 'A1-43'],
      [mainRun.resJ2.claimNonce, 'released', null],
    ]
  );

  // Fresh DB sync on stage:judge -> J1
  await syncItemDetails(mainRun.freshDb, cfg.repos[0], mainRun.rawIssue, { cfg, nowMs: T0 + 22_000, execFn: mainRun.gh.execFn });
  assert.equal(mainRun.freshDb.getRepoItem(SCOPE_KEY, 43)?.active_leases?.default?.nonce, mainRun.resJ1.claimNonce);

  // Bounce back to stage:work within TTL -> MUST retain J1 (not empty!)
  const rawWork43 = { ...mainRun.rawIssue, labels: [{ name: 'stage:work' }, { name: 'P2' }] };
  await syncItemDetails(mainRun.freshDb, cfg.repos[0], rawWork43, { cfg, nowMs: T0 + 24_000, execFn: mainRun.gh.execFn });
  assert.equal(mainRun.freshDb.getRepoItem(SCOPE_KEY, 43)?.active_leases?.default?.nonce, mainRun.resJ1.claimNonce);

  // Worker-B (W2) claims on stage:work -> explicitly carries takeoverNonce = J1
  const ghWork43 = makeMockGhCommentTracker({
    rawIssue: rawWork43,
    initialComments: mainRun.gh.comments,
    login: 'worker-bot',
    nowMs: T0 + 25_000,
  });
  const resW2 = await claimAndVerifyLeaseWithReadback(mainRun.freshDb, {
    subscription: { ...workerSub, rules: { ...workerSub.rules, claimReadback: true } },
    target: { status: 'ready', slot: 'default', unit: 'Worker-B', model: 'claude-sonnet' },
    item: mainRun.freshDb.getRepoItem(SCOPE_KEY, 43),
    cfg,
    instanceId: 'inst-w2',
    nowMs: T0 + 25_000,
    execFn: ghWork43.execFn,
  });
  assert.equal(resW2.ok, true, resW2.reason);
  assert.equal(resW2.claimPayload.takeoverNonce, mainRun.resJ1.claimNonce);

  // Bounce back to stage:judge -> MUST keep W2 (never revert to J1)
  await syncItemDetails(mainRun.freshDb, cfg.repos[0], mainRun.rawIssue, { cfg, nowMs: T0 + 27_000, execFn: ghWork43.execFn });
  assert.equal(mainRun.freshDb.getRepoItem(SCOPE_KEY, 43)?.active_leases?.default?.nonce, resW2.claimNonce);

  // Release order 1 (J2_released before J1_released) clears to {} on both stage:judge and stage:work
  const { db: relDb1 } = makeTempEnv(t);
  await releaseClaimedLeaseOnAbort(mainRun.db1, mainRun.resJ1, { reason: 'done_43', nowMs: T0 + 28_000, execFn: mainRun.gh.execFn });
  relDb1.upsertRepoItem(mainRun.itemWork, T0 + 28_000);
  await syncItemDetails(relDb1, cfg.repos[0], rawWork43, { cfg, nowMs: T0 + 29_000, execFn: mainRun.gh.execFn });
  assert.deepEqual(relDb1.getRepoItem(SCOPE_KEY, 43)?.active_leases, {});
  await syncItemDetails(relDb1, cfg.repos[0], mainRun.rawIssue, { cfg, nowMs: T0 + 29_500, execFn: mainRun.gh.execFn });
  assert.deepEqual(relDb1.getRepoItem(SCOPE_KEY, 43)?.active_leases, {});

  // Release order 2 (J1_released before J2_released) also clears to {} on both stage:work and stage:judge
  const relOrder2 = await runDualJudgeInterleave({
    issueNum: 44,
    j1HasLocalA1: false,
    j2HasLocalA1: true,
    releaseOrder: 'j1-first',
  });
  assert.equal(relOrder2.resJ1.ok, true);
  assert.equal(relOrder2.resJ2.ok, false);
  await releaseClaimedLeaseOnAbort(relOrder2.db1, relOrder2.resJ1, { reason: 'done_44', nowMs: T0 + 28_000, execFn: relOrder2.gh.execFn });
  assert.ok(relOrder2.heldJ2Release, 'J2 release must be captured to replay after J1 release');
  await relOrder2.gh.execFn(relOrder2.heldJ2Release.bin, relOrder2.heldJ2Release.args);
  await syncItemDetails(relOrder2.freshDb, cfg.repos[0], { ...relOrder2.rawIssue, labels: [{ name: 'stage:work' }, { name: 'P2' }] }, { cfg, nowMs: T0 + 30_000, execFn: relOrder2.gh.execFn });
  assert.deepEqual(relOrder2.freshDb.getRepoItem(SCOPE_KEY, 44)?.active_leases, {});
  await syncItemDetails(relOrder2.freshDb, cfg.repos[0], relOrder2.rawIssue, { cfg, nowMs: T0 + 31_000, execFn: relOrder2.gh.execFn });
  assert.deepEqual(relOrder2.freshDb.getRepoItem(SCOPE_KEY, 44)?.active_leases, {});

  // Control groups: swapped last two comments, both hinted, neither hinted, only J1 hinted
  for (const ctrl of [
    { issueNum: 45, j1HasLocalA1: false, j2HasLocalA1: true, swapConfirmAndRelease: true },
    { issueNum: 46, j1HasLocalA1: true, j2HasLocalA1: true },
    { issueNum: 47, j1HasLocalA1: false, j2HasLocalA1: false },
    { issueNum: 48, j1HasLocalA1: true, j2HasLocalA1: false },
  ]) {
    const run = await runDualJudgeInterleave(ctrl);
    assert.equal(run.resJ1.ok, true, `ctrl #${ctrl.issueNum}: ${run.resJ1.reason}`);
    assert.equal(run.resJ2.ok, false, `ctrl #${ctrl.issueNum}: J2 must back off`);
    if (ctrl.swapConfirmAndRelease) {
      assert.deepEqual(
        run.gh.comments.slice(1).map((c) => {
          const p = parseLeasePayloadFromBody(c.body);
          return [p?.nonce, p?.status, p?.takeoverNonce || null];
        }),
        [
          [run.resJ1.claimNonce, 'active', null],
          [run.resJ2.claimNonce, 'active', 'A1-45'],
          [run.resJ2.claimNonce, 'released', null],
          [run.resJ1.claimNonce, 'active', 'A1-45'],
        ]
      );
    }
    const rawWorkCtrl = { ...run.rawIssue, labels: [{ name: 'stage:work' }, { name: 'P2' }] };
    await syncItemDetails(run.freshDb, cfg.repos[0], rawWorkCtrl, { cfg, nowMs: T0 + 24_000, execFn: run.gh.execFn });
    assert.equal(run.freshDb.getRepoItem(SCOPE_KEY, ctrl.issueNum)?.active_leases?.default?.nonce, run.resJ1.claimNonce);
    const ghWorkCtrl = makeMockGhCommentTracker({
      rawIssue: rawWorkCtrl,
      initialComments: run.gh.comments,
      login: 'worker-bot',
      nowMs: T0 + 25_000,
    });
    const resW2Ctrl = await claimAndVerifyLeaseWithReadback(run.freshDb, {
      subscription: { ...workerSub, rules: { ...workerSub.rules, claimReadback: true } },
      target: { status: 'ready', slot: 'default', unit: 'Worker-B', model: 'claude-sonnet' },
      item: run.freshDb.getRepoItem(SCOPE_KEY, ctrl.issueNum),
      cfg,
      instanceId: 'inst-w2-ctrl',
      nowMs: T0 + 25_000,
      execFn: ghWorkCtrl.execFn,
    });
    assert.equal(resW2Ctrl.ok, true, resW2Ctrl.reason);
    assert.equal(resW2Ctrl.claimPayload.takeoverNonce, run.resJ1.claimNonce);
    await syncItemDetails(run.freshDb, cfg.repos[0], run.rawIssue, { cfg, nowMs: T0 + 27_000, execFn: ghWorkCtrl.execFn });
    assert.equal(run.freshDb.getRepoItem(SCOPE_KEY, ctrl.issueNum)?.active_leases?.default?.nonce, resW2Ctrl.claimNonce);
  }

  // Unconfirmed J1 (confirm POST fails) backs off & releases ONLY J1, never resurrects A1, and allows clean recovery retry
  const unconfirmedRun = await runDualJudgeInterleave({
    issueNum: 49,
    j1HasLocalA1: false,
    j2HasLocalA1: true,
    failJ1Confirm: true,
  });
  assert.equal(unconfirmedRun.resJ1.ok, false);
  assert.equal(unconfirmedRun.resJ1.status, 'claim_backoff');
  assert.equal(unconfirmedRun.resJ2.ok, false);
  assert.equal(unconfirmedRun.resJ2.status, 'claim_backoff');
  assert.equal(
    unconfirmedRun.gh.postedBodies.some((b) => parseLeasePayloadFromBody(b)?.nonce === 'A1-49' && parseLeasePayloadFromBody(b)?.status === 'released'),
    false
  );
  const rawWork49 = { ...unconfirmedRun.rawIssue, labels: [{ name: 'stage:work' }, { name: 'P2' }] };
  await syncItemDetails(unconfirmedRun.freshDb, cfg.repos[0], rawWork49, { cfg, nowMs: T0 + 24_000, execFn: unconfirmedRun.gh.execFn });
  assert.deepEqual(unconfirmedRun.freshDb.getRepoItem(SCOPE_KEY, 49)?.active_leases, {});

  // Recovery retry J3 after unconfirmed J1 + J2 backoff cleanly claims on stage:judge and survives bounce
  const resJ3 = await claimAndVerifyLeaseWithReadback(unconfirmedRun.freshDb, {
    subscription: judgeSub,
    target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
    item: { ...makeItem({ number: 49, labels: ['stage:judge', 'P2'], updatedAtMs: T0 + 25_000 }) },
    cfg,
    instanceId: 'inst-j3-recover',
    nowMs: T0 + 25_000,
    execFn: unconfirmedRun.gh.execFn,
  });
  assert.equal(resJ3.ok, true, resJ3.reason);
  await syncItemDetails(unconfirmedRun.freshDb, cfg.repos[0], rawWork49, { cfg, nowMs: T0 + 26_000, execFn: unconfirmedRun.gh.execFn });
  assert.equal(unconfirmedRun.freshDb.getRepoItem(SCOPE_KEY, 49)?.active_leases?.default?.nonce, resJ3.claimNonce);
});

test('github-sync: syncRepo (update & 304), syncItemDetails, and syncSingleTask preserve J1 with cfg or repoSubs-only and honor disabled sub guard', async (t) => {
  const { db } = makeTempEnv(t);
  const workerSub = makeWorkerSub();
  const judgeSub = makeJudgeSub();
  const repoSubs = [workerSub, judgeSub];
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: repoSubs,
  });
  const repoCfg = cfg.repos[0];

  const evA1 = makeLeaseEvent(
    makeLeasePayload({ issue: 30, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-30', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 401, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const evJ1 = makeLeaseEvent(
    makeLeasePayload({
      issue: 30,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1-30',
      stage: 'stage:judge',
      takeoverNonce: 'A1-30',
      expiresAtMs: T0 + 45 * 60_000,
    }),
    { id: 402, login: 'judge-bot', createdAtMs: T0 - 10_000 }
  );
  const updatedIso = new Date(T0).toISOString();
  const raw30 = {
    number: 30,
    title: 'Sync takeover preservation',
    body: 'Spec-Rev: r3',
    state: 'open',
    labels: [{ name: 'stage:judge' }, { name: 'P2' }],
    assignees: [],
    updated_at: updatedIso,
  };
  const comments30 = [
    { id: 401, body: evA1.body, user: { login: 'worker-bot' }, created_at: evA1.created_at_iso },
    { id: 402, body: evJ1.body, user: { login: 'judge-bot' }, created_at: evJ1.created_at_iso },
  ];

  db.upsertRepoItem(makeItem({ number: 30, labels: ['stage:judge', 'P2'], updatedAtMs: T0 }), T0);
  db.upsertRepoEvents(SCOPE_KEY, 30, [evA1, evJ1]);

  let return304 = false;
  const syncExec = async (_bin, args) => {
    const endpoint = args.find((a) => typeof a === 'string' && a.startsWith('/repos/')) || '';
    if (endpoint.includes('/issues?state=open')) {
      return {
        stdout: return304
          ? makeHttpResponse(null, { status: 304, etag: '"repo-30"' })
          : makeHttpResponse([raw30], { status: 200, etag: '"repo-30"' }),
        stderr: '',
      };
    }
    if (endpoint.includes('/comments')) {
      return { stdout: makeHttpResponse(comments30, { status: 200, etag: '"c-30"' }), stderr: '' };
    }
    if (endpoint.endsWith('/issues/30')) {
      return { stdout: JSON.stringify(raw30), stderr: '' };
    }
    return { stdout: makeHttpResponse([], { status: 200 }), stderr: '' };
  };

  // 1. syncRepo update branch (needDetails = false, raw30 missing repo/scopeKey) with cfg
  await syncRepo(db, repoCfg, { cfg, nowMs: T0 + 1000, execFn: syncExec });
  assert.equal(db.getRepoItem(SCOPE_KEY, 30)?.active_leases?.default?.nonce, 'J1-30');

  // 2. syncRepo 304 branch with repoSubs-only (no cfg)
  return304 = true;
  await syncRepo(db, repoCfg, { repoSubs, nowMs: T0 + 2000, execFn: syncExec });
  assert.equal(db.getRepoItem(SCOPE_KEY, 30)?.active_leases?.default?.nonce, 'J1-30');

  // 3. syncRepo update branch (needDetails = false) with repoSubs-only (no cfg)
  return304 = false;
  db.upsertRepoItem(
    { ...makeItem({ number: 30, labels: ['stage:judge', 'P2'], updatedAtMs: T0 }), active_leases: {} },
    T0 + 2500
  );
  await syncRepo(db, repoCfg, { repoSubs, nowMs: T0 + 3000, execFn: syncExec });
  assert.equal(db.getRepoItem(SCOPE_KEY, 30)?.active_leases?.default?.nonce, 'J1-30');

  // 4. syncRepo nested needDetails=true -> syncItemDetails & syncSingleTask preserve repoSubs-only
  db.upsertRepoItem(
    { ...makeItem({ number: 30, labels: ['stage:judge', 'P2'], updatedAtMs: T0 - 5000 }), events_synced_at: 0, active_leases: {} },
    T0 + 3500
  );
  await syncRepo(db, repoCfg, { repoSubs, nowMs: T0 + 4000, execFn: syncExec });
  assert.equal(db.getRepoItem(SCOPE_KEY, 30)?.active_leases?.default?.nonce, 'J1-30');

  await syncItemDetails(db, repoCfg, raw30, { repoSubs, nowMs: T0 + 4500, execFn: syncExec });
  assert.equal(db.getRepoItem(SCOPE_KEY, 30)?.active_leases?.default?.nonce, 'J1-30');

  await syncSingleTask(db, repoCfg, 30, { repoSubs, nowMs: T0 + 5000, execFn: syncExec });
  assert.equal(db.getRepoItem(SCOPE_KEY, 30)?.active_leases?.default?.nonce, 'J1-30');

  // 5. Disabled sub collision on missing subscriptionId keeps A1 conservatively
  const disabledCollision = makeWorkerSub({
    id: 'sub:acme__takeover-app:worker-disabled',
    enabled: false,
    workerAUnit: 'Worker-A',
    workerBUnit: 'Worker-Old-B',
  });
  const evA1NoSub = makeLeaseEvent(
    makeLeasePayload({ issue: 31, unit: 'Worker-A', subscriptionId: '', nonce: 'A1-31', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 411, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const evJ1_31 = makeLeaseEvent(
    makeLeasePayload({
      issue: 31,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      nonce: 'J1-31',
      stage: 'stage:judge',
      takeoverNonce: 'A1-31',
      expiresAtMs: T0 + 45 * 60_000,
    }),
    { id: 412, login: 'judge-bot', createdAtMs: T0 - 10_000 }
  );
  db.upsertRepoItem(makeItem({ number: 31, labels: ['stage:judge', 'P2'], updatedAtMs: T0 }), T0);
  db.upsertRepoEvents(SCOPE_KEY, 31, [evA1NoSub, evJ1_31]);
  await syncRepo(db, repoCfg, {
    repoSubs: [workerSub, disabledCollision, judgeSub],
    nowMs: T0 + 6000,
    execFn: async (_bin, args) => {
      const endpoint = args.find((a) => typeof a === 'string' && a.startsWith('/repos/')) || '';
      if (endpoint.includes('/issues?state=open')) {
        return { stdout: makeHttpResponse([{ ...raw30, number: 31 }], { status: 200, etag: '"repo-31"' }), stderr: '' };
      }
      return { stdout: makeHttpResponse([], { status: 200 }), stderr: '' };
    },
  });
  assert.equal(db.getRepoItem(SCOPE_KEY, 31)?.active_leases?.default?.nonce, 'A1-31');

  // 6. Raw GitHub PR payload (pull_request without kind) with itemKinds: ['pr'] subs
  const workerPrSub = {
    ...makeWorkerSub({ id: 'sub:acme__takeover-app:pr-worker', workerAUnit: 'PR-Worker-A', workerBUnit: 'PR-Worker-B', claimReadback: true }),
    rules: {
      itemKinds: ['pr'],
      allLabels: ['stage:work'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['worker'],
      respectLeases: true,
      claimReadback: true,
    },
  };
  const judgePrSub = {
    ...makeJudgeSub({ id: 'sub:acme__takeover-app:pr-judge', unit: 'PR-Judge', claimReadback: true }),
    rules: {
      itemKinds: ['pr'],
      allLabels: ['stage:judge'],
      anyLabels: [],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['judge'],
      respectLeases: true,
      claimReadback: true,
    },
  };
  const prCfg = normalizeConfig({
    dispatchEnabled: true,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerPrSub, judgePrSub],
  });
  const evPrA1 = makeLeaseEvent(
    makeLeasePayload({ issue: 32, unit: 'PR-Worker-A', subscriptionId: workerPrSub.id, nonce: 'PR-A1-32', stage: 'stage:work', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 421, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const rawPr32 = {
    number: 32,
    title: 'Raw PR without kind',
    body: 'Spec-Rev: r3',
    state: 'open',
    pull_request: { url: 'https://api.github.com/repos/acme/takeover-app/pulls/32' },
    labels: [{ name: 'stage:judge' }, { name: 'P2' }],
    assignees: [],
    updated_at: new Date(T0).toISOString(),
  };
  db.upsertRepoItem({ ...makeItem({ number: 32, labels: ['stage:judge', 'P2'], updatedAtMs: T0 }), kind: 'pr' }, T0);
  db.upsertRepoEvents(SCOPE_KEY, 32, [evPrA1]);
  const ghPr32 = makeMockGhCommentTracker({
    rawIssue: rawPr32,
    initialComments: [{ id: 421, body: evPrA1.body, user: { login: 'worker-bot' }, created_at: evPrA1.created_at_iso }],
    login: 'judge-bot',
    nowMs: T0,
  });
  const claimPr32 = await claimAndVerifyLeaseWithReadback(db, {
    subscription: judgePrSub,
    target: { status: 'ready', slot: 'default', unit: 'PR-Judge', model: 'pro' },
    item: { ...rawPr32, repo: REPO, scopeKey: SCOPE_KEY },
    cfg: prCfg,
    instanceId: 'inst-prj1',
    nowMs: T0,
    execFn: ghPr32.execFn,
  });
  assert.equal(claimPr32.ok, true, claimPr32.reason);
  assert.equal(claimPr32.refreshedSignals.activeLeases.default?.nonce, claimPr32.claimNonce);
  assert.equal(db.getRepoItem(SCOPE_KEY, 32)?.active_leases?.default?.nonce, claimPr32.claimNonce);
  assert.equal(db.getRepoItem(SCOPE_KEY, 32)?.kind, 'pr');
  await syncItemDetails(db, repoCfg, rawPr32, { cfg: prCfg, nowMs: T0 + 2000, execFn: ghPr32.execFn });
  assert.equal(db.getRepoItem(SCOPE_KEY, 32)?.active_leases?.default?.nonce, claimPr32.claimNonce);

  // Negative PR guard: active stage:work PR lease MUST NOT be stolen by issue+pr sub while still in stage:work
  const dualKindJudgeSub = makeJudgeSub({ id: 'sub:acme__takeover-app:pr-issue-work', unit: 'PR-Watch', allLabels: ['stage:work'] });
  const rawPr33 = {
    ...rawPr32,
    number: 33,
    labels: [{ name: 'stage:work' }, { name: 'P2' }],
  };
  const evPrA1_33 = makeLeaseEvent(
    makeLeasePayload({ issue: 33, unit: 'PR-Worker-A', subscriptionId: workerPrSub.id, nonce: 'PR-A1-33', stage: 'stage:work', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 431, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const evPrSteal_33 = makeLeaseEvent(
    makeLeasePayload({ issue: 33, unit: 'PR-Watch', subscriptionId: dualKindJudgeSub.id, nonce: 'STEAL-33', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 432, login: 'watch-bot', createdAtMs: T0 - 10_000 }
  );
  const prGuardCfg = normalizeConfig({
    dispatchEnabled: true,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerPrSub, dualKindJudgeSub],
  });
  await syncItemDetails(db, repoCfg, rawPr33, {
    cfg: prGuardCfg,
    nowMs: T0 + 3000,
    execFn: async (_bin, args) => {
      const endpoint = args.find((a) => typeof a === 'string' && a.startsWith('/repos/')) || '';
      if (endpoint.includes('/comments')) {
        const page = Number(endpoint.match(/[?&]page=(\d+)/)?.[1] || 1);
        const data = page === 1
          ? [
              { id: 431, body: evPrA1_33.body, user: { login: 'worker-bot' }, created_at: evPrA1_33.created_at_iso },
              { id: 432, body: evPrSteal_33.body, user: { login: 'watch-bot' }, created_at: evPrSteal_33.created_at_iso },
            ]
          : [];
        return { stdout: makeHttpResponse(data, { status: 200 }), stderr: '' };
      }
      return { stdout: makeHttpResponse([], { status: 200 }), stderr: '' };
    },
  });
  assert.equal(db.getRepoItem(SCOPE_KEY, 33)?.active_leases?.default?.nonce, 'PR-A1-33');
});

test('operations/tasks & orchestrator: all active recomputation call sites preserve J1 and disabled-sub guard', async (t) => {
  const { db, secretsPath } = makeTempEnv(t);
  setChannelSecret('acct-ctrl-460', { botToken: MOCK_SLACK_BOT_TOKEN }, secretsPath);

  const workerSub = makeWorkerSub();
  const judgeSub = makeJudgeSub({ claimReadback: true });
  const controlSub = makeControlSub();
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    defaultOccupancyTtlMin: 45,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerSub, judgeSub, controlSub],
  });
  const repoCfg = cfg.repos[0];

  const evA1_40 = makeLeaseEvent(
    makeLeasePayload({ issue: 40, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-40', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 501, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const evJ1_40 = makeLeaseEvent(
    makeLeasePayload({
      issue: 40,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1-40',
      stage: 'stage:judge',
      takeoverNonce: 'A1-40',
      expiresAtMs: T0 + 45 * 60_000,
    }),
    { id: 502, login: 'judge-bot', createdAtMs: T0 - 10_000 }
  );
  db.upsertRepoItem(makeItem({ number: 40, labels: ['stage:judge', 'P2'] }), T0);
  db.upsertRepoEvents(SCOPE_KEY, 40, [evA1_40, evJ1_40]);

  // 1. operations/tasks.mjs:81 (performManualTrigger) & :222 (opReadTask) with deterministic clock + expiry boundary
  const nowMock = t.mock.method(Date, 'now', () => T0);
  const triggerRes = await performManualTrigger(db, cfg, {
    repo: REPO,
    scopeKey: SCOPE_KEY,
    number: 40,
    subscriptionId: judgeSub.id,
    dryRun: true,
  });
  assert.equal(triggerRes.status, 'skipped_leased');
  assert.equal(triggerRes.reason, 'leased_on_github:Judge');
  assert.equal(triggerRes.ignoredStaleLeases, undefined);

  const readRes = await opReadTask(db, { repo: REPO, scopeKey: SCOPE_KEY, number: 40, cfg, refresh: false });
  assert.equal(readRes.signals.activeLeases.default?.nonce, 'J1-40');

  // Expiration boundary check: 1ms before expiry stays leased; at exact expiry becomes ready
  nowMock.mock.mockImplementation(() => T0 + 45 * 60_000 - 1);
  const beforeExpiryRes = await performManualTrigger(db, cfg, {
    repo: REPO,
    scopeKey: SCOPE_KEY,
    number: 40,
    subscriptionId: judgeSub.id,
    dryRun: true,
  });
  assert.equal(beforeExpiryRes.status, 'skipped_leased');
  nowMock.mock.mockImplementation(() => T0 + 45 * 60_000);
  const atExpiryRes = await performManualTrigger(db, cfg, {
    repo: REPO,
    scopeKey: SCOPE_KEY,
    number: 40,
    subscriptionId: judgeSub.id,
    dryRun: true,
  });
  assert.equal(atExpiryRes.status, 'ready');
  nowMock.mock.mockImplementation(() => T0);

  // Disabled sub collision in performManualTrigger keeps A1 conservatively (does not hand over to J1)
  const disabledCollision = makeWorkerSub({
    id: 'sub:acme__takeover-app:worker-legacy',
    enabled: false,
    workerAUnit: 'Worker-A',
    workerBUnit: 'Worker-Legacy-B',
  });
  const cfgWithDisabled = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerSub, disabledCollision, judgeSub, controlSub],
  });
  const evA1NoSub = makeLeaseEvent(
    makeLeasePayload({ issue: 41, unit: 'Worker-A', subscriptionId: '', nonce: 'A1-41', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 511, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const evJ1_41 = makeLeaseEvent(
    makeLeasePayload({
      issue: 41,
      unit: 'Judge',
      subscriptionId: judgeSub.id,
      nonce: 'J1-41',
      stage: 'stage:judge',
      takeoverNonce: 'A1-41',
      expiresAtMs: T0 + 45 * 60_000,
    }),
    { id: 512, login: 'judge-bot', createdAtMs: T0 - 10_000 }
  );
  db.upsertRepoItem(makeItem({ number: 41, labels: ['stage:judge', 'P2'] }), T0);
  db.upsertRepoEvents(SCOPE_KEY, 41, [evA1NoSub, evJ1_41]);
  const triggerDisabled = await performManualTrigger(db, cfgWithDisabled, {
    repo: REPO,
    scopeKey: SCOPE_KEY,
    number: 41,
    subscriptionId: judgeSub.id,
    dryRun: true,
  });
  assert.equal(triggerDisabled.reason, 'leased_on_github:Worker-A');
  nowMock.mock.restore();

  // 2. orchestrator.mjs:1796 — no duplicate Judge dispatch and no stale_cross_stage alert for #40
  const hostOk = createMockHostAdapter({
    execFn: async () => ({
      stdout: JSON.stringify({ conversationId: 'conv-j-unused' }),
      stderr: '',
    }),
  });
  const tick1 = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
    nowMs: T0,
    secretsPath,
    hostAdapter: hostOk,
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true, ts: '1.1' }) }),
  });
  assert.equal(tick1.dispatched.filter((d) => d.number === 40 && d.dispatched !== false).length, 0);
  assert.equal(tick1.dispatched.find((d) => d.number === 40)?.reason, 'leased_on_github:Judge');
  const alertStore = db.getKv(ALERT_KV_KEY, {});
  assert.equal(
    Object.keys(alertStore).some((k) => k.includes('#40:')),
    false,
    'taken-over J1 must not trigger stale_cross_stage alert'
  );

  // 3. orchestrator.mjs:1796 with disabled sub collision (#41) -> A1 stays owning, no Judge dispatch
  const tickDisabled = await evaluateAndDispatchRepo(db, cfgWithDisabled, repoCfg, {
    nowMs: T0,
    secretsPath,
    hostAdapter: hostOk,
  });
  assert.equal(tickDisabled.dispatched.filter((d) => d.number === 41 && d.dispatched !== false).length, 0);
  assert.equal(tickDisabled.dispatched.find((d) => d.number === 41)?.reason, 'leased_on_github:Worker-A');

  // 4. orchestrator.mjs:2241 — mid-tick itemChanged still preserves J1 on #42
  db.upsertRepoItem(makeItem({ number: 39, labels: ['stage:judge', 'P0'] }), T0);
  db.upsertRepoItem(makeItem({ number: 42, labels: ['stage:judge', 'P2'] }), T0);
  db.upsertRepoEvents(SCOPE_KEY, 42, [
    makeLeaseEvent(
      makeLeasePayload({ issue: 42, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-42', expiresAtMs: T0 + 45 * 60_000 }),
      { id: 521, createdAtMs: T0 - 60_000 }
    ),
    makeLeaseEvent(
      makeLeasePayload({
        issue: 42,
        unit: 'Judge',
        subscriptionId: judgeSub.id,
        nonce: 'J1-42',
        stage: 'stage:judge',
        takeoverNonce: 'A1-42',
        expiresAtMs: T0 + 45 * 60_000,
      }),
      { id: 522, createdAtMs: T0 - 10_000 }
    ),
  ]);
  const judgePlainCfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerSub, makeJudgeSub({ claimReadback: false }), controlSub],
  });
  const hostMutates42 = createMockHostAdapter({
    execFn: async () => {
      db.upsertRepoItem(makeItem({ number: 42, labels: ['stage:judge', 'P2'], updatedAtMs: T0 + 5000 }), T0 + 5000);
      return { stdout: JSON.stringify({ conversationId: 'conv-j-39' }), stderr: '' };
    },
  });
  const tickMidChange = await evaluateAndDispatchRepo(db, judgePlainCfg, repoCfg, {
    nowMs: T0,
    secretsPath,
    hostAdapter: hostMutates42,
  });
  assert.equal(tickMidChange.dispatched.filter((d) => d.number === 42 && d.dispatched !== false).length, 0);
  assert.equal(tickMidChange.dispatched.find((d) => d.number === 42)?.reason, 'leased_on_github:Judge');

  // 5. orchestrator.mjs:2339 — claimReadback Judge taking over A1 then aborting clears slot to {} (NOT A1)
  const item43 = makeItem({ number: 43, labels: ['stage:judge', 'P1'] });
  const evA1_43 = makeLeaseEvent(
    makeLeasePayload({ issue: 43, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-43', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 531, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const cfg43 = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerSub, makeJudgeSub({ claimReadback: true })],
  });
  db.upsertRepoItem(item43, T0);
  db.upsertRepoEvents(SCOPE_KEY, 43, [evA1_43]);
  const gh43 = makeMockGhCommentTracker({
    rawIssue: {
      number: 43,
      title: 'Abort takeover',
      body: 'Spec-Rev: r3',
      state: 'open',
      labels: [{ name: 'stage:judge' }, { name: 'P1' }],
      assignees: [],
      updated_at: new Date(T0).toISOString(),
    },
    initialComments: [{ id: 531, body: evA1_43.body, user: { login: 'worker-bot' }, created_at: evA1_43.created_at_iso }],
    login: 'judge-bot',
    nowMs: T0,
  });
  const hostFail43 = createMockHostAdapter({
    execFn: async () => {
      throw new Error('simulated_send_failure');
    },
  });
  await evaluateAndDispatchRepo(db, cfg43, repoCfg, {
    nowMs: T0,
    execFn: gh43.execFn,
    secretsPath,
    hostAdapter: hostFail43,
  });
  assert.deepEqual(db.getRepoItem(SCOPE_KEY, 43)?.active_leases, {});
  const claim43Posted = gh43.postedBodies.map(parseLeasePayloadFromBody).find((p) => p?.status === 'active');
  assert.equal(claim43Posted?.takeoverNonce, 'A1-43');
  assert.equal(claim43Posted?.stage, 'stage:judge');

  // 6. orchestrator.mjs:2808 — processDueRetries preserves J1 on #40 (must not dispatch duplicate Judge)
  const retryEventKey = `rule:${judgeSub.id}:${SCOPE_KEY}#40:retry-test`;
  db.claimDispatchEvent({
    eventKey: retryEventKey,
    subscriptionId: judgeSub.id,
    scopeKey: SCOPE_KEY,
    gitHost: 'github.com',
    accountId: 'default',
    repo: REPO,
    number: 40,
    unit: 'Judge',
    slot: 'default',
    routeMode: 'ephemeral',
    ruleReason: 'stage_enter',
    promptPreview: 'retry #40',
    nowMs: T0 - 5000,
  });
  db.updateDispatchStatus(
    retryEventKey,
    'failed',
    { detail: 'transient error', retryCount: 0, nextRetryAt: T0 - 1000 },
    T0 - 5000
  );
  const retries = await processDueRetries(db, cfg, {
    nowMs: T0,
    secretsPath,
    hostAdapter: hostOk,
  });
  assert.equal(retries.filter((r) => r.dispatched === true && r.number === 40).length, 0);

  // 7. orchestrator.mjs:649 — watchdog session_dead handoff releases J1 over stale A1 without resurrecting A1
  const { db: wdDb, secretsPath: wdSecrets } = makeTempEnv(t, 'gtd-takeover-wd-');
  const judgePoolSub = makeJudgeSub({
    routeMode: 'pool',
    claimReadback: false,
    poolMembers: [
      {
        memberId: 'judge-1',
        unit: 'Judge-1',
        windowMode: 'ephemeral',
        conversationId: '',
        model: 'pro',
        fallbackModels: [],
        modelFamily: 'gemini',
        capabilities: [],
        maxConcurrent: 1,
        enabled: true,
      },
      {
        memberId: 'judge-2',
        unit: 'Judge-2',
        windowMode: 'ephemeral',
        conversationId: '',
        model: 'pro',
        fallbackModels: [],
        modelFamily: 'claude',
        capabilities: [],
        maxConcurrent: 1,
        enabled: true,
      },
    ],
  });
  const wdCfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    defaultOccupancyTtlMin: 45,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerSub, judgePoolSub],
  });
  const item50 = makeItem({ number: 50, labels: ['stage:judge', 'P1'] });
  const evA1_50 = makeLeaseEvent(
    makeLeasePayload({ issue: 50, unit: 'Worker-A', subscriptionId: workerSub.id, nonce: 'A1-50', expiresAtMs: T0 + 45 * 60_000 }),
    { id: 601, login: 'worker-bot', createdAtMs: T0 - 60_000 }
  );
  const evJ1_50 = makeLeaseEvent(
    makeLeasePayload({
      issue: 50,
      unit: 'Judge-1',
      subscriptionId: judgePoolSub.id,
      instanceId: 'inst-j1',
      nonce: 'J1-50',
      stage: 'stage:judge',
      takeoverNonce: 'A1-50',
      expiresAtMs: T0 + 45 * 60_000,
    }),
    { id: 602, login: 'judge-bot', createdAtMs: T0 - 30_000 }
  );
  wdDb.upsertRepoItem(item50, T0);
  wdDb.upsertRepoEvents(SCOPE_KEY, 50, [evA1_50, evJ1_50]);
  wdDb.acquireOccupancy({
    memberId: 'judge-1',
    subscriptionId: judgePoolSub.id,
    scopeKey: SCOPE_KEY,
    gitHost: 'github.com',
    accountId: 'default',
    repo: REPO,
    number: 50,
    slot: 'default',
    conversationId: 'conv-j1-dead',
    unit: 'Judge-1',
    ttlMs: 45 * 60_000,
    nowMs: T0 - 30_000,
  });
  const wdEventKey = `rule:${judgePoolSub.id}:${SCOPE_KEY}#50:e1`;
  wdDb.claimDispatchEvent({
    eventKey: wdEventKey,
    subscriptionId: judgePoolSub.id,
    scopeKey: SCOPE_KEY,
    gitHost: 'github.com',
    accountId: 'default',
    repo: REPO,
    number: 50,
    unit: 'Judge-1',
    slot: 'default',
    routeMode: 'ephemeral',
    ruleReason: 'stage_enter',
    promptPreview: 'watchdog #50',
    nowMs: T0 - 200_000,
  });
  wdDb.updateDispatchStatus(
    wdEventKey,
    'sent',
    { targetConversationId: 'conv-j1-dead', detail: 'sent' },
    T0 - 200_000
  );
  wdDb.setLabelEpoch(judgePoolSub.id, SCOPE_KEY, 50, 'stage_rule', { isActive: true, epoch: 1 }, T0 - 200_000);
  const ghWd = makeMockGhCommentTracker({
    rawIssue: {
      number: 50,
      title: 'Watchdog handoff',
      body: 'Spec-Rev: r3',
      state: 'open',
      labels: [{ name: 'stage:judge' }, { name: 'P1' }],
      assignees: [],
      updated_at: new Date(T0).toISOString(),
    },
    initialComments: [
      { id: 601, body: evA1_50.body, user: { login: 'worker-bot' }, created_at: evA1_50.created_at_iso },
      { id: 602, body: evJ1_50.body, user: { login: 'judge-bot' }, created_at: evJ1_50.created_at_iso },
    ],
    login: 'judge-bot',
    nowMs: T0 + 310_000,
  });
  const baseHostWd = createMockHostAdapter();
  const hostWd = Object.freeze({
    ...baseHostWd,
    createSession: (opts = {}) =>
      baseHostWd.createSession({
        ...opts,
        execFn: async () => ({
          stdout: JSON.stringify({ conversationId: 'conv-j2-new' }),
          stderr: '',
        }),
      }),
  });
  const tickWd = await evaluateAndDispatchRepo(wdDb, wdCfg, repoCfg, {
    nowMs: T0 + 310_000,
    livenessGraceMs: 60_000,
    execFn: ghWd.execFn,
    secretsPath: wdSecrets,
    hostAdapter: hostWd,
    localConversations: [
      { id: 'conv-j1-dead', runState: 'RUN_STATE_IDLE', updateTime: new Date(T0 + 100_000).toISOString() },
    ],
  });
  assert.equal(tickWd.dispatched.length, 1);
  assert.equal(tickWd.dispatched[0].watchdogReason, 'session_dead');
  assert.equal(tickWd.dispatched[0].unit, 'Judge-2');
  assert.deepEqual(wdDb.getRepoItem(SCOPE_KEY, 50)?.active_leases, {});
});

test('pagination (>200 events): precheck, readback, rollback, sync, task read/trigger, dispatch, and retries read complete ordered lease history', async (t) => {
  const { db } = makeTempEnv(t, 'gtd-takeover-200-');
  const workerSub = makeWorkerSub();
  const judgeSub = makeJudgeSub({ claimReadback: true });
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    notifyDesktop: false,
    repos: [{ scopeKey: SCOPE_KEY, repo: REPO, enabled: true }],
    subscriptions: [workerSub, judgeSub],
  });
  const repoCfg = cfg.repos[0];

  const buildPadding = (issueNum, count) =>
    Array.from({ length: count }, (_, idx) => ({
      event_uid: `comment:${issueNum * 1000 + idx + 1}`,
      commentId: issueNum * 1000 + idx + 1,
      event_type: 'comment',
      author_login: 'chatter',
      body: `Noise comment #${idx + 1}`,
      created_at_iso: new Date(T0 - (count + 50 - idx) * 1000).toISOString(),
      created_at_ms: T0 - (count + 50 - idx) * 1000,
    }));

  // Cover boundary sizes 198, 199, 200, 201 padding events before A1 -> J1 -> J1_released
  for (const [offset, padCount] of [198, 199, 200, 201].entries()) {
    const num = 60 + offset;
    const padEvents = buildPadding(num, padCount);
    const evA1 = makeLeaseEvent(
      makeLeasePayload({
        issue: num,
        unit: 'Worker-A',
        subscriptionId: workerSub.id,
        nonce: `A1-${num}`,
        stage: 'stage:work',
        expiresAtMs: T0 + 45 * 60_000,
      }),
      { id: num * 1000 + padCount + 1, login: 'worker-bot', createdAtMs: T0 - 10_000 }
    );
    const item = makeItem({ number: num, labels: ['stage:judge', 'P2'], updatedAtMs: T0 });
    db.upsertRepoItem(item, T0);
    db.upsertRepoEvents(SCOPE_KEY, num, [...padEvents, evA1]);

    const initialComments = [...padEvents, evA1].map((ev) => ({
      id: ev.commentId,
      body: ev.body,
      user: { login: ev.author_login },
      created_at: ev.created_at_iso,
    }));
    const gh = makeMockGhCommentTracker({
      rawIssue: {
        number: num,
        title: `Paginated #${num}`,
        body: 'Spec-Rev: r3',
        state: 'open',
        labels: [{ name: 'stage:judge' }, { name: 'P2' }],
        assignees: [],
        updated_at: new Date(T0).toISOString(),
      },
      initialComments,
      login: 'judge-bot',
      nowMs: T0,
    });

    const claimRes = await claimAndVerifyLeaseWithReadback(db, {
      subscription: judgeSub,
      target: { status: 'ready', slot: 'default', unit: 'Judge', model: 'pro' },
      item,
      cfg,
      instanceId: 'inst-j1',
      nowMs: T0,
      execFn: gh.execFn,
    });
    assert.equal(claimRes.ok, true, `padCount=${padCount}: ${claimRes.reason}`);
    assert.equal(claimRes.claimPayload.takeoverNonce, `A1-${num}`);
    assert.equal(db.getRepoItem(SCOPE_KEY, num)?.active_leases?.default?.nonce, claimRes.claimNonce);

    // Sync, opReadTask, performManualTrigger, evaluateAndDispatchRepo, and processDueRetries all see J1 (>200 events)
    await syncRepo(db, repoCfg, {
      cfg,
      nowMs: T0 + 1000,
      execFn: async (_bin, args) => {
        const ep = args.find((a) => typeof a === 'string' && a.startsWith('/repos/')) || '';
        if (ep.includes('/issues?state=open')) {
          return {
            stdout: makeHttpResponse(
              [{ number: num, title: `Paginated #${num}`, body: 'Spec-Rev: r3', state: 'open', labels: [{ name: 'stage:judge' }, { name: 'P2' }], assignees: [], updated_at: new Date(T0).toISOString() }],
              { status: 200, etag: `"p-${num}"` }
            ),
            stderr: '',
          };
        }
        return { stdout: makeHttpResponse([], { status: 200 }), stderr: '' };
      },
    });
    assert.equal(db.getRepoItem(SCOPE_KEY, num)?.active_leases?.default?.nonce, claimRes.claimNonce);

    const nowMock = t.mock.method(Date, 'now', () => T0);
    const readRes = await opReadTask(db, { repo: REPO, scopeKey: SCOPE_KEY, number: num, cfg, refresh: false });
    assert.equal(readRes.events.length, padCount + 2);
    assert.equal(readRes.signals.activeLeases.default?.nonce, claimRes.claimNonce);
    const trigRes = await performManualTrigger(db, cfg, { repo: REPO, scopeKey: SCOPE_KEY, number: num, subscriptionId: judgeSub.id, dryRun: true });
    assert.equal(trigRes.status, 'skipped_leased');
    assert.equal(trigRes.reason, 'leased_on_github:Judge');
    nowMock.mock.restore();

    const tickRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      nowMs: T0 + 2000,
      hostAdapter: createMockHostAdapter({
        execFn: async () => ({ stdout: JSON.stringify({ conversationId: 'conv-unused' }), stderr: '' }),
      }),
    });
    assert.equal(tickRes.dispatched.filter((d) => d.number === num && d.dispatched !== false).length, 0);

    // syncItemDetails & processDueRetries also read complete >200 event history
    await syncItemDetails(
      db,
      repoCfg,
      { number: num, title: `Paginated #${num}`, body: 'Spec-Rev: r3', state: 'open', labels: [{ name: 'stage:judge' }, { name: 'P2' }], assignees: [], updated_at: new Date(T0).toISOString() },
      { cfg, nowMs: T0 + 2500, execFn: gh.execFn }
    );
    assert.equal(db.getRepoItem(SCOPE_KEY, num)?.active_leases?.default?.nonce, claimRes.claimNonce);

    const retryKey = `rule:${judgeSub.id}:${SCOPE_KEY}#${num}:retry-paginated`;
    db.claimDispatchEvent({
      eventKey: retryKey,
      subscriptionId: judgeSub.id,
      scopeKey: SCOPE_KEY,
      gitHost: 'github.com',
      accountId: 'default',
      repo: REPO,
      number: num,
      unit: 'Judge',
      slot: 'default',
      routeMode: 'ephemeral',
      ruleReason: 'stage_enter',
      promptPreview: `retry #${num}`,
      nowMs: T0 - 5000,
    });
    db.updateDispatchStatus(retryKey, 'failed', { detail: 'transient', retryCount: 0, nextRetryAt: T0 - 1000 }, T0 - 5000);
    const retryRes = await processDueRetries(db, cfg, {
      nowMs: T0 + 3000,
      hostAdapter: createMockHostAdapter({
        execFn: async () => ({ stdout: JSON.stringify({ conversationId: 'conv-unused' }), stderr: '' }),
      }),
    });
    assert.equal(retryRes.filter((r) => r.dispatched === true && r.number === num).length, 0);

    // Release J1 -> SQLite MUST clear to {} (not stuck on J1 and not reverting to A1)
    await releaseClaimedLeaseOnAbort(db, claimRes, { reason: 'done', nowMs: T0 + 5000, execFn: gh.execFn });
    assert.deepEqual(db.getRepoItem(SCOPE_KEY, num)?.active_leases, {});
  }
});

test('boundary: pure leaf acyclic imports and file line-count budgets hold', async () => {
  const takeoverPath = path.join(PROJECT_ROOT, 'src/shared/lease-takeover.mjs');
  assert.equal(fs.existsSync(takeoverPath), true, 'src/shared/lease-takeover.mjs must exist');
  const takeoverSrc = fs.readFileSync(takeoverPath, 'utf8');
  assert.doesNotMatch(takeoverSrc, /from\s+['"]\.\/factory-protocol\.mjs['"]/);
  assert.doesNotMatch(takeoverSrc, /from\s+['"]\.\/rule-engine\.mjs['"]/);
  assert.doesNotMatch(takeoverSrc, /from\s+['"]\.\/stale-lease-guard\.mjs['"]/);

  const fpSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src/shared/factory-protocol.mjs'), 'utf8');
  assert.doesNotMatch(fpSrc, /from\s+['"]\.\/rule-engine\.mjs['"]/);
  assert.doesNotMatch(fpSrc, /from\s+['"]\.\/stale-lease-guard\.mjs['"]/);

  await import('../src/shared/factory-protocol.mjs').then(() => import('../src/shared/rule-engine.mjs'));

  const readLines = (rel) => countFileLines(fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8'));
  assert.ok(readLines('src/shared/lease-takeover.mjs') <= 800, 'lease-takeover.mjs must be <= 800 lines');
  assert.ok(readLines('src/shared/factory-protocol.mjs') <= 1000, 'factory-protocol.mjs must be <= 1000 lines');
  assert.ok(readLines('src/shared/lease-claim.mjs') <= 800, 'lease-claim.mjs must be <= 800 lines');
  assert.ok(readLines('src/shared/github-sync.mjs') <= 1175, 'github-sync.mjs must be <= 1175 lines');
  assert.ok(readLines('src/shared/operations/tasks.mjs') <= 800, 'operations/tasks.mjs must be <= 800 lines');
  assert.ok(readLines('src/shared/orchestrator.mjs') <= 3534, 'orchestrator.mjs must be <= 3534 lines');
});
