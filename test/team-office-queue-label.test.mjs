import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import { buildPresetSubscriptions } from '../src/shared/factory-init.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QUEUE_LABEL_PATH = path.join(PROJECT_ROOT, 'src', 'ui', 'lib', 'queue-label.ts');
const readSrc = (relPath) => fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8');

const MIDDLE_DOT = '\u00b7';
const REPO = 'acme/queue-label-repo';
const SCOPE_KEY = `github.com|default|${REPO}`;
const NOW = Date.parse('2027-01-01T08:00:00.000Z');

const SECRET_MACHINE = 'host-secret-455-mbp.local';
const SECRET_NONCE = 'nonce-455-deadbeef';
const SECRET_COMMENT_ID = '998877664455';
const SECRET_GH_USER = 'secret-gh-actor-455';

const withSecrets = (task) => ({
  ...task,
  machine: SECRET_MACHINE,
  nonce: SECRET_NONCE,
  commentId: SECRET_COMMENT_ID,
  githubUser: SECRET_GH_USER,
});

function assertNoSecretsOrMiddleDot(text, label) {
  assert.equal(text.includes(MIDDLE_DOT), false, `${label} must not contain U+00B7`);
  for (const [name, value] of [
    ['machine', SECRET_MACHINE],
    ['nonce', SECRET_NONCE],
    ['commentId', SECRET_COMMENT_ID],
    ['githubUser', SECRET_GH_USER],
  ]) {
    assert.equal(text.includes(value), false, `${label} must not leak ${name}`);
  }
}

const makeProgress = (stage, stepIndex = 2, stageLabel = '规划', isBlocked = false) => ({
  stepIndex,
  totalSteps: 6,
  currentStage: stage,
  stageLabel,
  isBlocked,
  steps: [
    { key: 'plan', label: '规划', state: stepIndex === 2 ? 'active' : 'done' },
    { key: 'sensor', label: '测试', state: stepIndex === 3 ? 'active' : 'pending' },
    { key: 'work', label: '实施', state: stepIndex === 4 ? 'active' : 'pending' },
    { key: 'judge', label: '验收', state: stepIndex === 5 ? 'active' : 'pending' },
    { key: 'merge', label: '合并', state: 'pending' },
    { key: 'done', label: '完成', state: 'pending' },
  ],
});

const makePendingTask = (overrides = {}) => {
  const num = Number(overrides.number || 450);
  const stage = overrides.stage ?? 'stage:plan';
  return {
    number: num,
    kind: 'issue',
    title: `Task #${num}`,
    htmlUrl: `https://github.com/${REPO}/issues/${num}`,
    stage,
    priority: 'P1',
    priorityRank: 1,
    assignees: [],
    queuedBusy: false,
    updatedAtMs: NOW - 60_000,
    dependencyState: 'ready',
    blockedByOpen: [],
    progress: makeProgress(stage),
    ...overrides,
  };
};

const makeActiveTask = (overrides = {}) => {
  const num = Number(overrides.number || 449);
  const stage = overrides.stage ?? 'stage:judge';
  return {
    number: num,
    kind: 'issue',
    title: `Task #${num}`,
    htmlUrl: `https://github.com/${REPO}/issues/${num}`,
    stage,
    priority: 'P1',
    assignees: [],
    slot: 'default',
    unit: 'Worker-A',
    memberId: 'worker-a',
    conversationId: '',
    acquiredAt: NOW - 10 * 60_000,
    expiresAt: NOW + 35 * 60_000,
    source: 'github_lease',
    liveness: 'unknown',
    isStalled: false,
    conversationRunState: '',
    lastActiveAt: 0,
    inactiveSinceAt: 0,
    dependencyState: 'ready',
    blockedByOpen: [],
    progress: makeProgress(stage, 5, '验收'),
    ...overrides,
  };
};

const makeTaskItem = (overrides = {}) => {
  const num = Number(overrides.number || 450);
  const stage = overrides.stage ?? 'stage:plan';
  return {
    scope_key: SCOPE_KEY,
    git_host: 'github.com',
    account_id: 'default',
    repo: REPO,
    number: num,
    kind: 'issue',
    title: `Issue #${num}`,
    body: '',
    state: 'open',
    is_draft: false,
    is_merged: false,
    author_login: 'alice',
    html_url: `https://github.com/${REPO}/issues/${num}`,
    labels: stage ? [stage, 'P1', 'track:full'] : ['P1'],
    assignees: [],
    reviewers: [],
    stage,
    priority: 'P1',
    priority_rank: 1,
    track: 'track:full',
    is_best_of_2: false,
    has_winner: false,
    has_human_override: false,
    active_leases: {},
    dependencyState: 'ready',
    blockedByOpen: [],
    updated_at_iso: new Date(NOW - 60_000).toISOString(),
    updated_at_ms: NOW - 60_000,
    ...overrides,
  };
};

const makeAgent = (sub, overrides = {}) => {
  const isPool = sub.routeMode === 'pool';
  return {
    subscriptionId: sub.id,
    repo: sub.repo,
    unit: sub.unit,
    name: sub.name || sub.unit,
    role: sub.role,
    routeMode: sub.routeMode,
    enabled: sub.enabled !== false,
    model: sub.model || 'inherit',
    conversationId: sub.conversationId || '',
    windowBound: true,
    maxConcurrent: sub.maxConcurrent || 1,
    status: sub.enabled === false ? 'disabled' : 'idle',
    busyCount: 0,
    idleCount: isPool ? (sub.poolMembers || []).length : 1,
    readyCount: isPool ? (sub.poolMembers || []).length : 1,
    totalMembers: isPool ? (sub.poolMembers || []).length : 1,
    memberStates: isPool
      ? (sub.poolMembers || []).map((m) => ({
          memberId: m.memberId,
          unit: m.unit,
          windowMode: m.windowMode || 'ephemeral',
          conversationId: '',
          windowBound: true,
          model: m.model || 'inherit',
          modelFamily: '',
          capabilities: [],
          maxConcurrent: m.maxConcurrent || 1,
          enabled: m.enabled !== false,
          status: m.enabled === false ? 'disabled' : 'idle',
          activeTasks: [],
        }))
      : [],
    activeTasks: [],
    pendingTasks: [],
    pendingInboxCount: 0,
    pendingCount: 0,
    ...overrides,
  };
};

const loadQueueLabelModule = async (harness) => {
  assert.ok(fs.existsSync(QUEUE_LABEL_PATH), 'src/ui/lib/queue-label.ts must exist');
  return harness.loadBundle({
    exports: [`export { needsAttention, phaseText, queueLabel } from '@/lib/queue-label';`],
  });
};

const loadUiBundle = (harness) =>
  harness.loadBundle({
    exports: [
      `export { resolveRepoAgentStates } from '@/lib/status';`,
      `export { TeamOffice, queueLabel } from '@/components/TeamOffice';`,
      `export { RoleStationsView } from '@/components/RoleStationsView';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
    ],
  });

test('queue-label.ts contract, TeamOffice re-export, line budgets, and static hygiene (#455)', () => {
  assert.ok(fs.existsSync(QUEUE_LABEL_PATH), 'src/ui/lib/queue-label.ts must exist');
  const queueLabelSrc = readSrc('src/ui/lib/queue-label.ts');
  assert.ok(countFileLines(queueLabelSrc) <= 800, `queue-label.ts must be <= 800 lines`);
  assert.equal(queueLabelSrc.includes(MIDDLE_DOT), false, 'queue-label.ts must not contain U+00B7');
  assert.equal(
    /@ts-ignore\b|@ts-expect-error\b|@ts-nocheck\b|\beslint-disable\b/.test(queueLabelSrc),
    false,
    'queue-label.ts must not contain lint/ts suppression directives'
  );

  const teamOfficeSrc = readSrc('src/ui/components/TeamOffice.tsx');
  assert.match(teamOfficeSrc, /queue-label/, 'TeamOffice.tsx must import helpers from src/ui/lib/queue-label.ts');
  assert.match(
    teamOfficeSrc,
    /export\s*\{[^}]*\bqueueLabel\b[^}]*\}\s*from\s*['"][^'"]*queue-label['"]/,
    'TeamOffice.tsx must re-export queueLabel by exact name from queue-label.ts'
  );

  for (const [rel, maxLines] of [
    ['src/ui/components/TeamOffice.tsx', 800],
    ['src/ui/components/RoleStationsView.tsx', 1366],
    ['src/ui/lib/status.ts', 1518],
    ['src/shared/agent-state.mjs', 1000],
    ['src/shared/agent-state-leases.mjs', 800],
  ]) {
    const src = readSrc(rel);
    const lines = countFileLines(src);
    assert.ok(lines <= maxLines, `${rel} must be <= ${maxLines} lines (got ${lines})`);
    assert.equal(src.includes(MIDDLE_DOT), false, `${rel} must not contain U+00B7`);
  }
});

test('queue-label.ts splits 待办 / 等依赖 / 阻塞 / 消息 with strict blocked priority and phaseText truncation (#455)', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-queue-label-unit-' });
  const ql = await loadQueueLabelModule(harness);

  const t450 = makePendingTask({
    number: 450,
    dependencyState: 'blocked',
    blockedByOpen: [{ number: 449 }],
  });
  const t451 = makePendingTask({
    number: 451,
    dependencyState: 'blocked',
    blockedByOpen: [{ number: 449 }, { number: 450 }],
  });
  const tReady = makePendingTask({ number: 470, dependencyState: 'ready' });
  const tStageBlocked = makePendingTask({
    number: 471,
    stage: 'stage:blocked',
    dependencyState: 'blocked',
    blockedByOpen: [{ number: 449 }],
  });
  const tHumanGate = makePendingTask({
    number: 472,
    stage: 'stage:human-gate',
    dependencyState: 'blocked',
    blockedByOpen: [{ number: 449 }],
  });
  const tProgressBlocked = makePendingTask({
    number: 473,
    dependencyState: 'blocked',
    blockedByOpen: [{ number: 449 }],
    progress: makeProgress('stage:plan', 2, '规划', true),
  });
  const tInBlockedSet = makePendingTask({
    number: 474,
    dependencyState: 'blocked',
    blockedByOpen: [{ number: 449 }],
  });
  const tNoBlockerNum = makePendingTask({
    number: 475,
    dependencyState: 'blocked',
    blockedByOpen: [],
  });
  const tManyBlockers3 = makePendingTask({
    number: 476,
    dependencyState: 'blocked',
    blockedByOpen: [{ number: 449 }, { number: 450 }, { number: 451 }],
  });
  const tManyBlockers4 = makePendingTask({
    number: 477,
    dependencyState: 'blocked',
    blockedByOpen: [{ number: 449 }, { number: 450 }, { number: 451 }, { number: 452 }],
  });

  // Positive: #450/#451 waiting on dependencies -> 2 等依赖
  assert.equal(ql.queueLabel([t450, t451], new Set()), '2 等依赖');
  assert.equal(ql.phaseText(t450, new Set()), '等前置 #449');
  const phase451 = ql.phaseText(t451, new Set());
  assert.ok(phase451.includes('等前置') && phase451.includes('#449') && phase451.includes('#450'), `unexpected phase451: ${phase451}`);
  assert.equal(phase451.includes(MIDDLE_DOT), false);

  // Fallback when dependencyState === 'blocked' without blocker numbers
  assert.equal(ql.phaseText(tNoBlockerNum, new Set()), '等依赖');

  // Truncation for > 2 blockers
  const phase3 = ql.phaseText(tManyBlockers3, new Set());
  assert.ok(
    phase3.includes('#449') && phase3.includes('#450') && !phase3.includes('#451') && phase3.includes('等 3 项'),
    `expected max 2 blocker refs + 等 3 项, got: ${phase3}`
  );
  const phase4 = ql.phaseText(tManyBlockers4, new Set());
  assert.ok(
    phase4.includes('#449') && phase4.includes('#450') && !phase4.includes('#451') && !phase4.includes('#452') && phase4.includes('等 4 项'),
    `expected max 2 blocker refs + 等 4 项, got: ${phase4}`
  );

  // Negative / Priority: real blocked states must NEVER be downgraded to 等依赖
  const blockedSet = new Set([474]);
  for (const [label, task] of [
    ['stage:blocked', tStageBlocked],
    ['stage:human-gate', tHumanGate],
    ['progress.isBlocked', tProgressBlocked],
    ['blocked Set', tInBlockedSet],
  ]) {
    assert.equal(ql.needsAttention(task, blockedSet), true, `${label} must trigger needsAttention`);
    assert.equal(ql.queueLabel([task], blockedSet), '1 阻塞', `${label} must count as 1 阻塞, never 等依赖`);
    assert.match(ql.phaseText(task, blockedSet), /阻塞/, `${label} phaseText must show 阻塞`);
  }

  // Mixed queue ordering: 待办 / 等依赖 / 阻塞 / 消息
  assert.equal(
    ql.queueLabel([tReady, t450, t451, tStageBlocked], new Set(), 1),
    '1 待办 / 2 等依赖 / 1 阻塞 / 1 消息'
  );
  assert.equal(ql.queueLabel([], new Set(), 2), '2 消息');
  assert.equal(ql.queueLabel([tReady], new Set(), 0), '1 待办');
});

test('All 3 queueLabel call sites (TeamOffice deskAction, PendingBubble, RoleStationsView drawer) render 2 等依赖 and 等前置 #449 (#455)', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-queue-label-sites-' });
  const ui = await loadUiBundle(harness);
  const subs = buildPresetSubscriptions(REPO, 'factory-v3', { scopeKey: SCOPE_KEY });
  const plannerSub = { ...subs.find((s) => s.role === 'planner'), routeMode: 'per-role', windowBound: true, conversationId: 'conv-planner' };
  const t450 = makePendingTask({
    number: 450,
    title: 'Slice 450',
    stage: 'stage:plan',
    dependencyState: 'blocked',
    blockedByOpen: [{ number: 449 }],
  });
  const t451 = makePendingTask({
    number: 451,
    title: 'Slice 451',
    stage: 'stage:plan',
    dependencyState: 'blocked',
    blockedByOpen: [{ number: 449 }, { number: 450 }],
  });
  const plannerAgent = makeAgent(plannerSub, {
    status: 'idle',
    pendingTasks: [t450, t451],
    pendingCount: 2,
  });

  // Check re-exported queueLabel parity on TeamOffice
  assert.equal(ui.queueLabel([t450, t451], new Set()), '2 等依赖');

  const mounted = await harness.mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, p)),
    {
      repo: REPO,
      tasks: [
        makeTaskItem({ number: 450, title: 'Slice 450', dependencyState: 'blocked', blockedByOpen: [{ number: 449 }] }),
        makeTaskItem({ number: 451, title: 'Slice 451', dependencyState: 'blocked', blockedByOpen: [{ number: 449 }, { number: 450 }] }),
      ],
      blockedTasks: [],
      subscriptions: [plannerSub],
      agentStates: [plannerAgent],
      onInspectTask: () => {},
    },
    { ui }
  );

  assertNoSecretsOrMiddleDot(mounted.textOf(), 'RoleStationsView waiting-dep');

  // Call site 1: TeamOffice.tsx deskAction aria-label
  const deskBtn = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === plannerSub.id)[0];
  assert.ok(deskBtn, 'Expected Planner desk button');
  assert.equal(deskBtn.props['data-status'], 'idle');
  assert.ok(
    String(deskBtn.props['aria-label'] || '').includes('查看 2 等依赖'),
    `deskAction aria-label must show 查看 2 等依赖, got: ${deskBtn.props['aria-label']}`
  );
  assert.equal(String(deskBtn.props['aria-label'] || '').includes('2 待办'), false);

  // Call site 2: TeamOffice.tsx PendingBubble text, aria-label, and neutral data-blocked
  const pendingBubble = mounted.findAll(
    (el) => el.tag === 'div' && String(el.props?.className || '').includes('gtd-desk-waiting')
  )[0];
  assert.ok(pendingBubble, 'Expected PendingBubble for Planner');
  assert.equal(Boolean(pendingBubble.props['data-blocked']), false, 'Pure dependency wait must not mark data-blocked');
  const pendingText = mounted.textOf(pendingBubble);
  assert.ok(pendingText.includes('2 等依赖') && !pendingText.includes('2 待办'), `PendingBubble must show 2 等依赖, got: ${pendingText}`);
  assert.ok(pendingText.includes('等前置 #449'), `PendingBubble meta must show 等前置 #449, got: ${pendingText}`);

  // Call site 3: RoleStationsView.tsx drawer header after clicking Planner desk
  mounted.clickElement(deskBtn);
  mounted.settle();
  const drawerText = mounted.textOf(
    mounted.findAll((el) => el.props?.['data-slot'] === 'sheet-content' || el.props?.role === 'dialog')[0] || null
  );
  assert.ok(drawerText.includes('2 等依赖') && !drawerText.includes('2 待办'), `Drawer header must show 2 等依赖, got: ${drawerText}`);
});

test('TeamOffice mixed queue bubble and >2 blocker truncation protect 360px layout (#455)', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-queue-label-mixed-' });
  const ui = await loadUiBundle(harness);
  const subs = buildPresetSubscriptions(REPO, 'factory-v3', { scopeKey: SCOPE_KEY });
  const controlSub = { ...subs.find((s) => s.role === 'control'), routeMode: 'per-role', windowBound: true, conversationId: 'conv-ctrl' };
  const pendingTasks = [
    makePendingTask({ number: 501, stage: 'stage:spec', dependencyState: 'ready', progress: makeProgress('stage:spec', 1, '澄清') }),
    makePendingTask({
      number: 502,
      stage: 'stage:spec',
      dependencyState: 'blocked',
      blockedByOpen: [{ number: 449 }, { number: 450 }, { number: 451 }, { number: 452 }],
      progress: makeProgress('stage:spec', 1, '澄清'),
    }),
    makePendingTask({ number: 503, stage: 'stage:spec', dependencyState: 'blocked', blockedByOpen: [{ number: 449 }], progress: makeProgress('stage:spec', 1, '澄清') }),
    makePendingTask({ number: 504, stage: 'stage:blocked', dependencyState: 'blocked', blockedByOpen: [{ number: 449 }], progress: makeProgress('stage:blocked', 1, '阻塞', true) }),
  ];
  const controlAgent = makeAgent(controlSub, {
    status: 'idle',
    pendingTasks,
    pendingInboxCount: 1,
    pendingCount: 5,
  });

  const mounted = await harness.mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: [controlAgent],
      blocked: new Set(),
      subscriptions: new Map([[controlSub.id, controlSub]]),
      channelAccountAvatars: {},
      onInspect: () => {},
      onQueue: () => {},
    },
    { ui }
  );

  const expected = '1 待办 / 2 等依赖 / 1 阻塞 / 1 消息';
  const deskBtn = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === controlSub.id)[0];
  assert.ok(String(deskBtn?.props?.['aria-label'] || '').includes(expected), `desk aria-label must include "${expected}", got: ${deskBtn?.props?.['aria-label']}`);

  const head = mounted.findAll((el) => el.tag === 'span' && String(el.props?.className || '').includes('gtd-job-head'))[0];
  assert.ok(head && mounted.textOf(head).includes(expected), `PendingBubble head must show "${expected}", got: ${mounted.textOf(head)}`);
  const countSpan = mounted.findAll((el) => el !== head && el.tag === 'span' && mounted.textOf(el).includes(expected), head)[0];
  assert.ok(String(countSpan?.props?.className || '').includes('truncate'), 'Queue count label must truncate cleanly on 360px screens');

  const bubbleText = mounted.textOf(mounted.findAll((el) => el.tag === 'div' && String(el.props?.className || '').includes('gtd-desk-waiting'))[0]);
  assert.ok(bubbleText.includes('#449') && bubbleText.includes('#450') && bubbleText.includes('等 4 项'), `Expected truncated blockers in bubble: ${bubbleText}`);
  assert.equal(bubbleText.includes('#451') || bubbleText.includes('#452'), false, `Bubble must not dump overflow blocker numbers: ${bubbleText}`);
  assertNoSecretsOrMiddleDot(mounted.textOf(), 'TeamOffice mixed queue');
});

test('TeamOffice ActiveBubble displays amber 遗留租约待释放 for stale cross-stage leases and preserves gtd-job-head structure (#455)', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-stale-lease-bubble-' });
  const ui = await loadUiBundle(harness);
  const subs = buildPresetSubscriptions(REPO, 'factory-v3', { scopeKey: SCOPE_KEY });
  const workerSub = subs.find((s) => s.role === 'worker');
  const judgeSub = { ...subs.find((s) => s.role === 'judge'), routeMode: 'per-role', windowBound: true, conversationId: 'conv-judge' };

  const staleLease449 = withSecrets(
    makeActiveTask({
      number: 449,
      unit: 'Worker-A',
      memberId: 'worker-a',
      stage: 'stage:judge',
      source: 'github_lease',
      isStaleCrossStageLease: true,
    })
  );
  const normalLease380 = withSecrets(
    makeActiveTask({
      number: 380,
      unit: 'Worker-B',
      memberId: 'worker-b',
      stage: 'stage:work',
      source: 'github_lease',
      progress: makeProgress('stage:work', 4, '实施'),
    })
  );
  const baseWorker = makeAgent(workerSub);
  const workerAgent = makeAgent(workerSub, {
    status: 'busy',
    activeTasks: [staleLease449, normalLease380],
    memberStates: [
      { ...baseWorker.memberStates[0], status: 'busy', activeTasks: [staleLease449] },
      { ...baseWorker.memberStates[1], status: 'busy', activeTasks: [normalLease380] },
    ],
  });
  const judgeAgent = makeAgent(judgeSub, {
    status: 'idle',
    pendingTasks: [makePendingTask({ number: 449, stage: 'stage:judge', dependencyState: 'ready', progress: makeProgress('stage:judge', 5, '验收') })],
    pendingCount: 1,
  });

  const mounted = await harness.mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: [workerAgent, judgeAgent],
      blocked: new Set(),
      subscriptions: new Map([[workerSub.id, workerSub], [judgeSub.id, judgeSub]]),
      channelAccountAvatars: {},
      onInspect: () => {},
      onQueue: () => {},
    },
    { ui }
  );

  assertNoSecretsOrMiddleDot(mounted.textOf(), 'TeamOffice stale lease');
  const workerADesk = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === 'worker-a')[0];
  assert.equal(workerADesk?.props?.['data-status'], 'busy', 'Worker-A holding stale lease must remain visibly busy');

  // Stale #449 bubble assertions
  const btn449 = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-job'] === 449)[0];
  assert.ok(btn449, 'Expected ActiveBubble for stale #449');
  const text449 = `${btn449.props?.['aria-label'] || ''} ${mounted.textOf(btn449)}`;
  assert.match(text449, /租约/, 'Stale #449 must keep 租约 wording');
  assert.ok(text449.includes('遗留租约待释放'), `Stale #449 must display 遗留租约待释放, got: ${text449}`);
  const hasAmberClass = mounted.findAll((el) => /amber/.test(String(el.props?.className || '')), btn449).length > 0;
  assert.equal(hasAmberClass, true, 'Stale #449 bubble must apply amber warning styling');

  // Preserve gtd-job-head two-child structure
  const head449 = mounted.findAll((el) => el.tag === 'span' && String(el.props?.className || '').includes('gtd-job-head'), btn449)[0];
  assert.ok(head449, 'Expected gtd-job-head on stale #449');
  const idGroup449 = head449.children?.[0];
  const stageSpan449 = head449.children?.[1];
  assert.ok(String(idGroup449?.props?.className || '').includes('shrink-0'), '#449 idGroup must use shrink-0');
  assert.equal(String(idGroup449?.props?.className || '').includes('truncate'), false, '#449 idGroup must not truncate');
  assert.ok(
    String(stageSpan449?.props?.className || '').includes('min-w-0') && String(stageSpan449?.props?.className || '').includes('truncate'),
    '#449 stageSpan must use min-w-0 truncate'
  );

  // Normal #380 lease must NOT show stale warning
  const btn380 = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-job'] === 380)[0];
  assert.ok(btn380, 'Expected ActiveBubble for normal #380');
  const text380 = `${btn380.props?.['aria-label'] || ''} ${mounted.textOf(btn380)}`;
  assert.match(text380, /租约/, 'Normal #380 must keep 租约 tag');
  assert.equal(text380.includes('遗留租约待释放'), false, 'Normal #380 must not show 遗留租约待释放');

  // Judge still sees #449 in pending queue
  const judgePending = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === judgeSub.id)[0];
  assert.ok(String(judgePending?.props?.['aria-label'] || '').includes('1 待办'), `Judge must still see #449 pending: ${judgePending?.props?.['aria-label']}`);
});
