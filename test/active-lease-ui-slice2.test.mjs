import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (relPath) => fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8');

const MIDDLE_DOT = '\u00b7';
const REPO = 'acme/app';
const SCOPE_KEY = `github.com|default|${REPO}`;
const NOW = Date.parse('2026-12-30T14:00:00Z');

// Synthetic sensitive fields that must never leak into rendered UI output.
const SECRET_CONV = 'conv-secret-384-aaaa1111';
const SECRET_MACHINE = 'host-secret-384-mbp.local';
const SECRET_NONCE = 'nonce-384-beef';
const SECRET_COMMENT_ID = '998877665544';
const SECRET_GH_USER = 'secret-gh-actor-384';

const withSecrets = (task) => ({
  ...task,
  conversationId: SECRET_CONV,
  machine: SECRET_MACHINE,
  nonce: SECRET_NONCE,
  commentId: SECRET_COMMENT_ID,
  githubUser: SECRET_GH_USER,
});

function assertNoSecretsOrMiddleDot(text, label) {
  assert.equal(text.includes(MIDDLE_DOT), false, `${label} must not contain U+00B7`);
  for (const [name, value] of [
    ['conversationId', SECRET_CONV],
    ['machine', SECRET_MACHINE],
    ['nonce', SECRET_NONCE],
    ['commentId', SECRET_COMMENT_ID],
    ['githubUser', SECRET_GH_USER],
  ]) {
    assert.equal(text.includes(value), false, `${label} must not leak ${name}`);
  }
}

const makeProgress = (stage, stepIndex = 4, stageLabel = '实施中') => ({
  stepIndex,
  totalSteps: 6,
  currentStage: stage,
  stageLabel,
  isBlocked: false,
  steps: [
    { key: 'plan', label: '规划', state: 'done' },
    { key: 'sensor', label: '测试', state: 'done' },
    { key: 'work', label: '实施', state: stepIndex === 3 ? 'active' : 'done' },
    { key: 'judge', label: '验收', state: stepIndex === 4 ? 'active' : 'pending' },
    { key: 'merge', label: '合并', state: 'pending' },
    { key: 'done', label: '完成', state: 'pending' },
  ],
});

const makeActiveTask = (overrides = {}) => {
  const num = Number(overrides.number || 100);
  const stage = overrides.stage || 'stage:work';
  return {
    number: num, kind: 'issue', title: `Task #${num}`,
    htmlUrl: `https://github.com/${REPO}/issues/${num}`,
    stage, priority: 'P2', assignees: [], slot: 'default', unit: 'Worker-A',
    memberId: '', conversationId: '',
    acquiredAt: NOW - 10 * 60_000, expiresAt: NOW + 35 * 60_000,
    liveness: overrides.isStalled ? 'stalled' : 'unknown',
    isStalled: false, conversationRunState: '', lastActiveAt: 0, inactiveSinceAt: 0,
    progress: makeProgress(stage), ...overrides,
  };
};

const makeSub = (overrides = {}) => ({
  id: 'sub:worker', scopeKey: SCOPE_KEY, gitHost: 'github.com', accountId: 'default',
  repo: REPO, name: 'Worker Pool', unit: 'Worker Pool', role: 'worker', enabled: true,
  routeMode: 'pool', conversationId: '', windowBound: false, boundNodeId: '', boundHostId: '',
  model: 'inherit', fallbackModels: [], maxConcurrent: 1, poolMembers: [],
  rules: {
    itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [],
    wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true,
    bestOf2Enabled: false, bestOf2Slots: [],
  },
  ...overrides,
});

const makeAgent = (sub, overrides = {}) => {
  const isPool = sub.routeMode === 'pool';
  return {
    subscriptionId: sub.id, repo: sub.repo, unit: sub.unit, name: sub.name, role: sub.role,
    routeMode: sub.routeMode, enabled: sub.enabled !== false, model: sub.model || 'inherit',
    conversationId: sub.conversationId || '', windowBound: Boolean(sub.windowBound),
    maxConcurrent: sub.maxConcurrent || 1,
    status: sub.enabled === false ? 'disabled' : 'idle',
    busyCount: 0, idleCount: 1, readyCount: 1,
    totalMembers: isPool ? (sub.poolMembers || []).length : 1,
    memberStates: isPool
      ? (sub.poolMembers || []).map((m) => ({
          memberId: m.memberId, unit: m.unit, windowMode: m.windowMode || 'bound',
          conversationId: m.conversationId || '', windowBound: Boolean(m.windowBound),
          model: m.model || 'inherit', modelFamily: '', capabilities: [],
          maxConcurrent: m.maxConcurrent || 1, enabled: m.enabled !== false,
          status: m.enabled === false ? 'disabled' : 'idle', activeTasks: [],
        }))
      : [],
    activeTasks: [], pendingTasks: [], pendingInboxCount: 0, pendingCount: 0, ...overrides,
  };
};

const makeOccupancy = (overrides = {}) => ({
  member_id: 'm-a', subscription_id: 'sub:worker', repo: REPO, number: 101,
  slot: 'default', conversation_id: SECRET_CONV, unit: 'Worker-A',
  acquired_at: NOW - 5 * 60_000, expires_at: NOW + 40 * 60_000, status: 'active',
  ...overrides,
});

const makeTaskItem = (overrides = {}) => {
  const num = Number(overrides.number || 700);
  const stage = overrides.stage ?? 'stage:work';
  return {
    scope_key: SCOPE_KEY, git_host: 'github.com', account_id: 'default', repo: REPO,
    number: num, kind: 'issue', title: `Issue #${num}`, body: '', state: 'open',
    is_draft: false, is_merged: false, author_login: 'alice',
    html_url: `https://github.com/${REPO}/issues/${num}`,
    labels: stage ? [stage] : [], assignees: [], reviewers: [],
    stage, priority: 'P2', priority_rank: 2, track: 'track:full',
    is_best_of_2: false, has_winner: false, has_human_override: false, active_leases: {},
    updated_at_iso: new Date(NOW - 60_000).toISOString(), updated_at_ms: NOW - 60_000,
    ...overrides,
  };
};

const loadSlice2Bundle = (harness) => harness.loadBundle({
  exports: [
    `export { ActivitySheet } from '@/components/ActivitySheet';`,
    `export { ActivityView } from '@/components/ActivityView';`,
    `export { RoleDetailSheet } from '@/components/RoleDetailSheet';`,
    `export { RoleStationsView } from '@/components/RoleStationsView';`,
    `export { TeamOffice, getOfficeDesks } from '@/components/TeamOffice';`,
    `export { TooltipProvider } from '@/components/ui/tooltip';`,
  ],
});

const makeWorkerSub = (maxConcurrent = 1) => makeSub({
  poolMembers: [
    { memberId: 'm-a', unit: 'Worker-A', windowMode: 'ephemeral', maxConcurrent, enabled: true },
    { memberId: 'm-b', unit: 'Worker-B', windowMode: 'ephemeral', maxConcurrent, enabled: true },
  ],
});

const makeJudgeSub = () => makeSub({
  id: 'sub:judge', name: 'Judge', unit: 'Judge', role: 'judge',
  routeMode: 'per-role', windowBound: true, conversationId: SECRET_CONV, poolMembers: [],
});

const DETAIL_BASE_PROPS = {
  repos: [REPO], conversationTitles: {}, bindingWait: null, activeTab: 'overview',
  onTabChange: () => {}, onClose: () => {}, onOpenBindDialog: () => {},
  onUnbind: async () => {}, onOpenHumanChannel: () => {},
  onSaveSub: async () => {}, onDeleteSub: async () => {},
};

function makeOfficeFixture() {
  const workerSub = makeWorkerSub(2);
  const judgeSub = makeJudgeSub();
  const sensorSub = makeSub({ id: 'sub:sensor', name: 'Sensor', unit: 'Sensor', role: 'sensor', routeMode: 'ephemeral' });
  const plannerSub = makeSub({ id: 'sub:planner', name: 'Planner', unit: 'Planner', role: 'planner', routeMode: 'ephemeral' });

  const stalledOcc101 = withSecrets(makeActiveTask({ number: 101, slot: 'a', unit: 'Worker-A', memberId: 'm-a', source: 'occupancy', isStalled: true, lastActiveAt: NOW - 15 * 60_000 }));
  const lease202 = withSecrets(makeActiveTask({ number: 202, slot: 'b', unit: 'Worker-A', memberId: 'm-a', source: 'github_lease', isStalled: false }));
  const slot500A = withSecrets(makeActiveTask({ number: 500, slot: 'a', unit: 'Worker-B', memberId: 'm-b', source: 'occupancy', title: 'Best-of-2 slot A' }));
  const slot500BOrphan = withSecrets(makeActiveTask({ number: 500, slot: 'b', unit: 'Worker-Orphan', memberId: '', source: 'github_lease', title: 'Best-of-2 orphan slot B' }));
  const judgeStalled = withSecrets(makeActiveTask({ number: 301, slot: 'default', unit: 'Judge', source: 'occupancy', isStalled: true, lastActiveAt: NOW - 15 * 60_000 }));
  const judgeLease377 = withSecrets(makeActiveTask({ number: 377, slot: 'default', unit: 'Judge', stage: 'stage:judge', source: 'github_lease' }));
  const sensorLease404 = withSecrets(makeActiveTask({ number: 404, slot: 'default', unit: 'Sensor', source: 'github_lease' }));
  const plannerStalled = withSecrets(makeActiveTask({ number: 405, slot: 'default', unit: 'Planner', source: 'occupancy', isStalled: true }));
  const plannerRunning = withSecrets(makeActiveTask({ number: 406, slot: 'default', unit: 'Planner', source: 'occupancy', isStalled: false }));

  const workerBase = makeAgent(workerSub);
  const agents = [
    makeAgent(workerSub, {
      status: 'stalled',
      activeTasks: [stalledOcc101, lease202, slot500A, slot500BOrphan],
      memberStates: [
        { ...workerBase.memberStates[0], status: 'stalled', activeTasks: [stalledOcc101, lease202] },
        { ...workerBase.memberStates[1], status: 'busy', activeTasks: [slot500A] },
      ],
    }),
    makeAgent(judgeSub, { status: 'stalled', activeTasks: [judgeStalled, judgeLease377] }),
    makeAgent(sensorSub, { status: 'busy', activeTasks: [sensorLease404] }),
    makeAgent(plannerSub, { status: 'busy', activeTasks: [plannerStalled, plannerRunning] }),
  ];
  const subscriptions = new Map([[workerSub.id, workerSub], [judgeSub.id, judgeSub], [sensorSub.id, sensorSub], [plannerSub.id, plannerSub]]);
  return { agents, subscriptions };
}

test('Slice 2 contract: App.tsx wires agentStates, no duplicate lease matching, TeamOffice <= 800 lines, zero U+00B7', () => {
  for (const rel of [
    'src/ui/App.tsx', 'src/ui/components/ActivitySheet.tsx', 'src/ui/components/ActivityView.tsx',
    'src/ui/components/RoleDetailSheet.tsx', 'src/ui/components/RoleStationsView.tsx', 'src/ui/components/TeamOffice.tsx',
  ]) {
    assert.equal(readSrc(rel).includes(MIDDLE_DOT), false, `${rel} must not contain U+00B7`);
  }
  const teamOfficeLines = countFileLines(readSrc('src/ui/components/TeamOffice.tsx'));
  assert.ok(teamOfficeLines <= 800, `TeamOffice.tsx must stay <= 800 lines (got ${teamOfficeLines})`);

  const appSrc = readSrc('src/ui/App.tsx');
  const activitySheetTag = appSrc.match(/<ActivitySheet\b[\s\S]*?\/>/)?.[0] || '';
  assert.match(activitySheetTag, /\bagentStates=\{activeAgentStates\}/, 'App.tsx must pass agentStates={activeAgentStates} to <ActivitySheet />');
  const roleDetailTag = appSrc.match(/<RoleDetailSheet\b[\s\S]*?\/>/)?.[0] || '';
  assert.match(roleDetailTag, /\bagentStates=\{activeAgentStates\}/, 'App.tsx must pass agentStates={activeAgentStates} to <RoleDetailSheet />');

  assert.equal(readSrc('src/ui/components/ActivityView.tsx').includes('active_leases'), false, 'ActivityView must not hand-roll active_leases matching');
  assert.equal(readSrc('src/ui/components/RoleDetailSheet.tsx').includes('active_leases'), false, 'RoleDetailSheet must not hand-roll active_leases matching');
});

test('ActivitySheet & ActivityView: separates 本地并发占用 from deduped readonly GitHub 活跃租约 without leaking secrets', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-s2-activity-' });
  const ui = await loadSlice2Bundle(harness);
  const workerSub = makeWorkerSub();
  const judgeSub = makeJudgeSub();
  const workerBase = makeAgent(workerSub);

  const occ101 = makeOccupancy({ number: 101, member_id: 'm-a', unit: 'Worker-A', slot: 'default' });
  const lease202A = withSecrets(makeActiveTask({ number: 202, slot: 'a', unit: 'Worker-A', memberId: 'm-a', source: 'github_lease' }));
  const lease202B = withSecrets(makeActiveTask({ number: 202, slot: 'b', unit: 'Worker-B', memberId: 'm-b', source: 'github_lease' }));
  const lease377 = withSecrets(makeActiveTask({ number: 377, slot: 'default', unit: 'Judge', stage: 'stage:judge', source: 'github_lease' }));

  const workerAgent = makeAgent(workerSub, {
    status: 'busy',
    activeTasks: [withSecrets(makeActiveTask({ number: 101, slot: 'default', memberId: 'm-a', source: 'occupancy' })), lease202A, lease202B],
    memberStates: [
      { ...workerBase.memberStates[0], status: 'busy', activeTasks: [withSecrets({ ...lease202A })] },
      { ...workerBase.memberStates[1], status: 'busy', activeTasks: [lease202B] },
    ],
  });
  const judgeAgent = makeAgent(judgeSub, { status: 'busy', activeTasks: [lease377] });

  const mounted = await harness.mount(
    (p) => ui.createElement(ui.ActivitySheet, p),
    {
      open: true, onOpenChange: () => {}, repo: REPO, channelInboxItems: [],
      occupancies: [occ101], dispatchLogs: [], agentStates: [workerAgent, judgeAgent], onReleaseSlot: () => {},
    },
    { ui }
  );

  assertNoSecretsOrMiddleDot(mounted.textOf(), 'ActivitySheet');
  const sections = mounted.findAll((el) => el.tag === 'section');
  const headingOf = (sec) => mounted.textOf(sec.children?.[0]);
  const localSection = sections.find((sec) => headingOf(sec).includes('本地并发占用'));
  assert.ok(localSection, 'ActivityView must label local occupancy section heading with 本地并发占用');
  assert.ok(mounted.textOf(localSection).includes('#101') && !mounted.textOf(localSection).includes('#202'));
  assert.equal(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '释放', localSection).length, 1);

  const leaseSection = sections.find((sec) => /GitHub\s*活跃租约/.test(headingOf(sec)));
  assert.ok(leaseSection, 'ActivityView must render readonly GitHub 活跃租约 section');
  const leaseText = mounted.textOf(leaseSection);
  assert.ok(leaseText.includes('#202') && leaseText.includes('#377') && !leaseText.includes('#101'));
  assert.equal((leaseText.match(/#202\b/g) || []).length, 2, 'GitHub lease #202 must deduplicate by (subscriptionId, number, slot) to 2 rows');
  assert.equal(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('释放'), leaseSection).length, 0);
});

test('ActivityView: lease-only state does not collapse into 暂无动态记录 empty state', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-s2-activity-only-' });
  const ui = await loadSlice2Bundle(harness);
  const judgeSub = makeJudgeSub();
  const mounted = await harness.mount(
    (p) => ui.createElement(ui.ActivityView, p),
    {
      repo: REPO, channelInboxItems: [], occupancies: [], dispatchLogs: [],
      agentStates: [makeAgent(judgeSub, { status: 'busy', activeTasks: [withSecrets(makeActiveTask({ number: 404, unit: 'Judge', source: 'github_lease' }))] })],
      onReleaseSlot: () => {},
    },
    { ui }
  );
  const text = mounted.textOf();
  assertNoSecretsOrMiddleDot(text, 'ActivityView lease-only');
  assert.equal(text.includes('暂无动态记录'), false, 'Lease-only ActivityView must not render empty state');
  assert.match(text, /GitHub\s*活跃租约/);
  assert.ok(text.includes('#404'));
  assert.equal(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('释放')).length, 0);
});

test('ActivitySheet: omitted agentStates falls back cleanly to local occupancies', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-s2-activity-fb-' });
  const ui = await loadSlice2Bundle(harness);
  const mounted = await harness.mount(
    (p) => ui.createElement(ui.ActivitySheet, p),
    { open: true, onOpenChange: () => {}, repo: REPO, channelInboxItems: [], occupancies: [makeOccupancy({ number: 101 })], dispatchLogs: [], onReleaseSlot: () => {} },
    { ui }
  );
  assert.ok(mounted.textOf().includes('#101'));
  assert.equal(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '释放').length, 1);
});

test('RoleDetailSheet: pool members reuse activeTasks and distinguish 本地占用 vs GitHub 租约', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-s2-detail-pool-' });
  const ui = await loadSlice2Bundle(harness);
  const poolSub = makeSub({
    poolMembers: [
      { memberId: 'm-a', unit: 'Worker-A', windowMode: 'ephemeral', maxConcurrent: 1, enabled: true },
      { memberId: 'm-b', unit: 'Worker-B', windowMode: 'ephemeral', maxConcurrent: 1, enabled: true },
      { memberId: 'm-c', unit: 'Worker-C', windowMode: 'ephemeral', maxConcurrent: 2, enabled: true },
    ],
  });
  const base = makeAgent(poolSub);
  const poolAgent = makeAgent(poolSub, {
    status: 'busy',
    memberStates: [
      { ...base.memberStates[0], status: 'busy', activeTasks: [withSecrets(makeActiveTask({ number: 202, unit: 'Worker-A', memberId: 'm-a', source: 'github_lease' }))] },
      { ...base.memberStates[1], status: 'busy', activeTasks: [withSecrets(makeActiveTask({ number: 102, unit: 'Worker-B', memberId: 'm-b', source: 'occupancy' }))] },
      {
        ...base.memberStates[2], status: 'busy',
        activeTasks: [
          withSecrets(makeActiveTask({ number: 103, slot: 'a', unit: 'Worker-C', memberId: 'm-c', source: 'occupancy' })),
          withSecrets(makeActiveTask({ number: 203, slot: 'b', unit: 'Worker-C', memberId: 'm-c', source: 'github_lease' })),
        ],
      },
    ],
  });

  const mounted = await harness.mount(
    (p) => ui.createElement(ui.RoleDetailSheet, p),
    {
      ...DETAIL_BASE_PROPS, sub: poolSub, agentStates: [poolAgent],
      occupancies: [makeOccupancy({ number: 102, member_id: 'm-b', unit: 'Worker-B' }), makeOccupancy({ number: 103, member_id: 'm-c', unit: 'Worker-C', slot: 'a' })],
    },
    { ui }
  );

  assertNoSecretsOrMiddleDot(mounted.textOf(), 'RoleDetailSheet pool');
  const rowOf = (unit) => mounted.findAll(
    (el) => el.tag === 'div' && String(el.props?.className || '').includes('flex-wrap') &&
      mounted.findAll((c) => c.tag === 'span' && mounted.textOf(c).trim() === unit, el).length > 0
  )[0];
  const textA = mounted.textOf(rowOf('Worker-A'));
  const textB = mounted.textOf(rowOf('Worker-B'));
  const textC = mounted.textOf(rowOf('Worker-C'));

  assert.ok(textA.includes('#202'), 'Worker-A must show github_lease task #202');
  assert.match(textA, /GitHub\s*租约/, 'Worker-A must label #202 as GitHub 租约');
  assert.equal(textA.includes('空闲 0/1'), false, 'Worker-A holding github_lease must not display 空闲 0/1');
  assert.ok(textB.includes('#102') && /本地/.test(textB) && !/GitHub\s*租约/.test(textB), 'Worker-B must distinguish local occupancy #102');
  assert.ok(textC.includes('#103') && textC.includes('#203') && /本地/.test(textC) && /GitHub\s*租约/.test(textC), 'Worker-C must show both local and lease tags');
  assert.equal(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('释放')).length, 0);
});

test('RoleDetailSheet: per-role displays github_lease activeTasks without secrets', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-s2-detail-role-' });
  const ui = await loadSlice2Bundle(harness);
  const judgeSub = makeJudgeSub();
  const judgeAgent = makeAgent(judgeSub, {
    status: 'busy',
    activeTasks: [withSecrets(makeActiveTask({ number: 377, unit: 'Judge', stage: 'stage:judge', source: 'github_lease' }))],
  });
  const mounted = await harness.mount(
    (p) => ui.createElement(ui.RoleDetailSheet, p),
    { ...DETAIL_BASE_PROPS, sub: judgeSub, occupancies: [], agentStates: [judgeAgent] },
    { ui }
  );
  const text = mounted.textOf();
  assertNoSecretsOrMiddleDot(text, 'RoleDetailSheet per-role');
  assert.ok(text.includes('#377'), 'Per-role RoleDetailSheet must display active github_lease #377');
  assert.match(text, /GitHub\s*租约/);
  assert.equal(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('释放')).length, 0);
});

test('RoleDetailSheet: omitted agentStates falls back cleanly to occupancies', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-s2-detail-fb-' });
  const ui = await loadSlice2Bundle(harness);
  const poolSub = makeWorkerSub();
  const mounted = await harness.mount(
    (p) => ui.createElement(ui.RoleDetailSheet, p),
    { ...DETAIL_BASE_PROPS, sub: poolSub, occupancies: [makeOccupancy({ number: 102, member_id: 'm-b', unit: 'Worker-B' })] },
    { ui }
  );
  const text = mounted.textOf();
  assert.ok(text.includes('忙碌 (#102)') && text.includes('空闲 0/1'));
});

test('TeamOffice: deskFor keeps stalled when stalled occupancy coexists with github_lease', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-s2-office-stall-' });
  const ui = await loadSlice2Bundle(harness);
  const { agents, subscriptions } = makeOfficeFixture();
  const desks = ui.getOfficeDesks(agents);
  const statusOf = (pred) => desks.find(pred)?.status;

  assert.equal(statusOf((d) => d.member?.memberId === 'm-a'), 'stalled', 'Pool desk with stalled occupancy + github_lease must stay stalled');
  assert.equal(statusOf((d) => d.agent.subscriptionId === 'sub:judge'), 'stalled', 'Non-pool desk with stalled occupancy + github_lease must stay stalled');
  assert.equal(statusOf((d) => d.agent.subscriptionId === 'sub:sensor'), 'busy', 'Desk with only github_lease must be busy');
  assert.equal(statusOf((d) => d.agent.subscriptionId === 'sub:planner'), 'busy', 'Desk with stalled + confirmed running occupancy must stay busy');

  const mounted = await harness.mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    { agents, blocked: new Set(), subscriptions, channelAccountAvatars: {}, onInspect: () => {}, onQueue: () => {} },
    { ui }
  );
  assertNoSecretsOrMiddleDot(mounted.textOf(), 'TeamOffice stalled');
  const deskStatus = (id) => mounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === id)[0]?.props?.['data-status'];
  assert.equal(deskStatus('m-a'), 'stalled');
  assert.equal(deskStatus('sub:judge'), 'stalled');
  assert.equal(deskStatus('sub:sensor'), 'busy');
});

test('TeamOffice: best-of-2 unassigned pool bubbles key by number:slot to preserve orphan slot', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-s2-office-slot-' });
  const ui = await loadSlice2Bundle(harness);
  const { agents, subscriptions } = makeOfficeFixture();
  const mounted = await harness.mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    { agents, blocked: new Set(), subscriptions, channelAccountAvatars: {}, onInspect: () => {}, onQueue: () => {} },
    { ui }
  );
  const job500Btns = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-job'] === 500);
  assert.equal(job500Btns.length, 2, `Expected 2 ActiveBubbles for best-of-2 #500 (Worker-B slot a + orphan slot b), got ${job500Btns.length}`);
  const labels500 = job500Btns.map((b) => String(b.props?.['aria-label'] || ''));
  assert.ok(labels500.some((l) => l.startsWith('Worker-B ')), 'Worker-B desk must show #500 slot a');
  assert.ok(labels500.some((l) => l.startsWith('Worker Pool ')), 'Pool unassigned row must keep orphan #500 slot b');
});

test('TeamOffice: ActiveBubble shows lightweight readonly 租约 tag only on github_lease tasks', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-s2-office-tag-' });
  const ui = await loadSlice2Bundle(harness);
  const { agents, subscriptions } = makeOfficeFixture();
  const mounted = await harness.mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    { agents, blocked: new Set(), subscriptions, channelAccountAvatars: {}, onInspect: () => {}, onQueue: () => {} },
    { ui }
  );
  assertNoSecretsOrMiddleDot(mounted.textOf(), 'TeamOffice lease tag');
  const bubbleText = (num, prefix = '') => {
    const btn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-job'] === num && (!prefix || String(el.props?.['aria-label'] || '').startsWith(prefix))
    )[0];
    assert.ok(btn, `Missing ActiveBubble for #${num} ${prefix}`);
    return `${btn.props?.['aria-label'] || ''} ${mounted.textOf(btn)}`;
  };
  assert.match(bubbleText(377), /租约/, 'Cross-stage github_lease #377 must show lightweight 租约 tag');
  assert.match(bubbleText(404), /租约/, 'github_lease #404 must show lightweight 租约 tag');
  assert.equal(/租约/.test(bubbleText(101)), false, 'Occupancy #101 must not show 租约 tag');
  assert.equal(/租约/.test(bubbleText(500, 'Worker-B ')), false, 'Occupancy #500 slot a must not show 租约 tag');
  assert.equal(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('释放')).length, 0);
});

test('RoleStationsView: never shows stalled notice or 释放占用 on github_lease cards even when agent is stalled', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-s2-stations-stall-' });
  const ui = await loadSlice2Bundle(harness);
  const poolSub = makeWorkerSub();
  const base = makeAgent(poolSub);
  const occ601 = makeActiveTask({ number: 601, slot: 'a', unit: 'Worker-A', memberId: 'm-a', source: 'occupancy', isStalled: true, lastActiveAt: NOW - 20 * 60_000 });
  const lease602 = withSecrets(makeActiveTask({ number: 602, slot: 'b', unit: 'Worker-B', memberId: 'm-b', source: 'github_lease', isStalled: false }));
  const lease603 = withSecrets(makeActiveTask({ number: 603, slot: 'c', unit: 'Worker-B', memberId: 'm-b', source: 'github_lease', isStalled: true }));
  const agent = makeAgent(poolSub, {
    status: 'stalled',
    activeTasks: [occ601, lease602, lease603],
    memberStates: [
      { ...base.memberStates[0], status: 'stalled', activeTasks: [occ601] },
      { ...base.memberStates[1], status: 'busy', activeTasks: [lease602, lease603] },
    ],
  });
  const released = [];
  const mounted = await harness.mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, p)),
    {
      repo: REPO,
      tasks: [makeTaskItem({ number: 601 }), makeTaskItem({ number: 602 }), makeTaskItem({ number: 603 })],
      subscriptions: [poolSub], agentStates: [agent], hasActiveFilter: true, matchesFilter: () => true,
      onInspectTask: () => {}, onReleaseSlot: (args) => released.push(args),
    },
    { ui }
  );
  assertNoSecretsOrMiddleDot(mounted.textOf(), 'RoleStationsView stalled');
  assert.equal(mounted.findAll((el) => el.props?.['data-stalled-notice'] === 'true').length, 1, 'Only occupancy #601 may render stalled notice');
  const releaseBtns = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '释放占用');
  assert.equal(releaseBtns.length, 1, 'Only occupancy #601 may render 释放占用');
  mounted.clickElement(releaseBtns[0]);
  assert.equal(released.length, 1);
  assert.equal(released[0].number, 601);
});

test('RoleStationsView: filters pending and unmatched tasks strictly via hasActiveLease', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-s2-stations-filter-' });
  const ui = await loadSlice2Bundle(harness);
  const poolSub = makeWorkerSub();
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  const futureIso = new Date(Date.now() + 600_000).toISOString();
  const numericFuture = String(Date.now() + 600_000);

  const pendingTasks = [701, 702, 703, 704].map((number) => ({
    number, kind: 'issue', title: `Pending #${number}`, stage: 'stage:work', priority: 'P2', assignees: [], progress: makeProgress('stage:work'),
  }));
  const tasks = [
    makeTaskItem({ number: 701, active_leases: { default: { status: 'active', expiresAt: pastIso } } }),
    makeTaskItem({ number: 702, active_leases: { default: { status: 'active', expiresAt: numericFuture } } }),
    makeTaskItem({ number: 703, active_leases: { default: { status: 'released', expiresAt: futureIso } } }),
    makeTaskItem({ number: 704, active_leases: { default: { status: 'active', expiresAt: futureIso } } }),
    makeTaskItem({ number: 705, stage: '', labels: [], active_leases: { default: { status: 'active', expiresAt: pastIso } } }),
    makeTaskItem({ number: 706, stage: '', labels: [], active_leases: { default: { status: 'active', expiresAt: futureIso } } }),
  ];
  const seen = new Map();
  const mounted = await harness.mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, p)),
    {
      repo: REPO, tasks, subscriptions: [poolSub],
      agentStates: [makeAgent(poolSub, { pendingTasks, pendingCount: pendingTasks.length })],
      hasActiveFilter: true,
      matchesFilter: (c) => { seen.set(c.number, Boolean(c.hasLeases)); return Boolean(c.hasLeases); },
      onInspectTask: () => {},
    },
    { ui }
  );
  for (const expiredNum of [701, 702, 703, 705]) {
    assert.equal(seen.get(expiredNum), false, `Task #${expiredNum} must pass hasLeases=false`);
  }
  for (const activeNum of [704, 706]) {
    assert.equal(seen.get(activeNum), true, `Task #${activeNum} must pass hasLeases=true`);
  }
  const text = mounted.textOf();
  assert.ok(text.includes('#704') && text.includes('#706'));
  for (const hiddenNum of [701, 702, 703, 705]) {
    assert.equal(text.includes(`#${hiddenNum}`), false, `Task #${hiddenNum} must be filtered out`);
  }
});
