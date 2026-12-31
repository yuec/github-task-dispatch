import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildPresetSubscriptions } from '../src/shared/factory-init.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const TASKS_VIEW_PATH = path.join(PROJECT_ROOT, 'src', 'ui', 'components', 'TasksView.tsx');

const EXPECTED_UNASSIGNED_HINT = '未命中角色规则或无 stage:* 阶段标签，不会自动派发';

let cachedUiBundle = null;
async function loadSharedUiBundle(t) {
  const harness = createUiTestHarness(t, { prefix: 'gtd-task-summary-ui-' });
  if (!cachedUiBundle) {
    cachedUiBundle = await harness.loadBundle({
      exports: [
        `export { TasksView } from '@/components/TasksView';`,
        `export { TooltipProvider } from '@/components/ui/tooltip';`,
      ],
    });
  }
  return { harness, ui: cachedUiBundle };
}

function makeActiveLease(nowMs, overrides = {}) {
  return {
    issue: 101,
    slot: 'default',
    unit: 'Worker-A',
    machine: 'dev-box.local',
    model: 'pro',
    nonce: 'nonce-summary-1',
    acquiredAt: new Date(nowMs - 60_000).toISOString(),
    expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
    status: 'active',
    commentId: 'comment:77001',
    createdAt: new Date(nowMs - 55_000).toISOString(),
    githubUser: 'octocat',
    ...overrides,
  };
}

function makeTask(repo, scopeKey, number, overrides = {}) {
  return {
    scope_key: scopeKey,
    repo,
    number,
    kind: 'issue',
    title: `Task #${number}`,
    html_url: `https://github.com/${repo}/issues/${number}`,
    state: 'open',
    labels: ['P2'],
    stage: '',
    priority: 'P2',
    priority_rank: 2,
    track: '',
    is_best_of_2: false,
    has_winner: false,
    has_human_override: false,
    updated_at_ms: 1_798_600_000_000,
    active_leases: {},
    ...overrides,
  };
}

function getSummarySection(mount) {
  const sections = mount.findAll(
    (n) => n.tag === 'section' && n.props?.['aria-label'] === '任务总览'
  );
  assert.equal(sections.length, 1, 'expected single 任务总览 section');
  return sections[0];
}

function getSummaryButtons(mount, section) {
  return mount.findAll(
    (n) => n.tag === 'button' && /^(?:执行中|待办|阻塞|未分配) \d+ 项$/.test(n.props?.['aria-label'] || ''),
    section
  );
}

function findNoStageBadges(mount, root) {
  return mount.findAll(
    (n) => n.tag === 'span' && mount.textOf(n).trim() === '无阶段',
    root
  );
}

test('TasksView.tsx respects <= 800 line budget and contains zero U+00B7', () => {
  const src = fs.readFileSync(TASKS_VIEW_PATH, 'utf8');
  const lines = src.replace(/\r?\n$/, '').split(/\r?\n/).length;
  assert.ok(lines <= 800, `TasksView.tsx must stay <= 800 lines, got ${lines}`);
  assert.equal(src.includes('\u00b7'), false, 'TasksView.tsx must not contain U+00B7');
});

test('AC-1/AC-2/AC-3: unassigned expanded view shows non-auto-dispatch hint above list and deterministic 无阶段 badges for string & object labels', async (t) => {
  const { harness, ui } = await loadSharedUiBundle(t);
  const repo = 'acme/task-summary-ui';
  const scopeKey = `github.com|default|${repo}`;
  const fixedNow = Date.parse('2026-12-31T06:00:00.000Z');
  const origDateNow = Date.now;
  Date.now = () => fixedNow;
  t.after(() => {
    Date.now = origDateNow;
  });

  const subs = buildPresetSubscriptions(repo, 'factory-v3', { scopeKey }).map((s) =>
    s.role === 'judge' || s.role === 'planner' ? { ...s, enabled: false } : s
  );
  const tasks = [
    // #101 running
    makeTask(repo, scopeKey, 101, {
      stage: 'stage:work',
      labels: ['stage:work', 'P1'],
      active_leases: {
        default: makeActiveLease(fixedNow, { issue: 101, unit: 'Worker-A' }),
      },
    }),
    // #102 blocked
    makeTask(repo, scopeKey, 102, {
      stage: 'stage:blocked',
      labels: ['stage:blocked', 'P0'],
    }),
    // #103 unassigned without any stage:* label (string labels only) -> shows 无阶段
    makeTask(repo, scopeKey, 103, {
      title: '[跟踪态父单] 阶段总览追踪',
      stage: '',
      labels: ['enhancement', 'P2'],
    }),
    // #104 unassigned without any stage:* label ({ name } object labels + malformed entries) -> shows 无阶段
    makeTask(repo, scopeKey, 104, {
      title: 'Wave 2 占位单',
      stage: '',
      labels: [null, { name: '' }, { name: 'P2' }, { name: 'docs' }],
    }),
    // #105 unassigned WITH { name: 'stage:judge' } object label -> must NOT show 无阶段
    makeTask(repo, scopeKey, 105, {
      title: '已有阶段标签但未分配条目',
      stage: 'stage:judge',
      labels: [{ name: 'stage:judge' }, { name: 'P2' }],
    }),
  ];

  const mount = await harness.mount(
    (props) =>
      ui.createElement(
        ui.TooltipProvider,
        null,
        ui.createElement(ui.TasksView, props)
      ),
    {
      repo,
      scopeKey,
      subscriptions: subs,
      tasks,
      occupancies: [],
      officeActions: {},
      onInspectTask: () => {},
    },
    { ui }
  );
  mount.settle();

  const section = getSummarySection(mount);
  const summaryButtons = getSummaryButtons(mount, section);
  assert.deepEqual(
    summaryButtons.map((b) => b.props['aria-label']),
    ['执行中 1 项', '待办 0 项', '阻塞 1 项', '未分配 3 项'],
    'AC-1: summary button labels and counts must remain unchanged'
  );
  const unassignedBtn = summaryButtons.find((b) => b.props['aria-label'] === '未分配 3 项');
  assert.equal(unassignedBtn.props['aria-expanded'], true, '1 <= unassigned <= 3 must auto-expand');

  // AC-2: secondary muted hint above the list
  const hintNodes = mount.findAll(
    (n) => n.tag === 'p' && mount.textOf(n).trim() === EXPECTED_UNASSIGNED_HINT,
    section
  );
  assert.equal(hintNodes.length, 1, 'AC-2: expected single unassigned explanation paragraph');
  const hintNode = hintNodes[0];
  const hintClass = String(hintNode.props?.className || '');
  assert.ok(hintClass.includes('text-muted-foreground'), 'AC-2: hint must use text-muted-foreground');
  assert.ok(hintClass.includes('text-[11px]'), 'AC-2: hint must use 11px text size');
  assert.equal(/\bborder\b/.test(hintClass), false, 'AC-2: hint must not stack extra borders');
  assert.equal(mount.textOf(hintNode).includes('\u00b7'), false, 'AC-2: hint must contain zero U+00B7');

  // Ordering assertion: hint appears above list container in section tree
  const listContainers = mount.findAll(
    (n) => n.tag === 'div' && String(n.props?.className || '').includes('divide-y'),
    section
  );
  assert.equal(listContainers.length, 1, 'expected single expanded list container');
  const sectionNodes = mount.findAll(() => true, section);
  const hintIndex = sectionNodes.indexOf(hintNode);
  const listIndex = sectionNodes.indexOf(listContainers[0]);
  assert.ok(hintIndex >= 0 && listIndex > hintIndex, 'AC-2: hint must render above the expanded list');

  // AC-3: deterministic 无阶段 Badge per row (positive & negative cases)
  const listContainer = listContainers[0];
  const allBadges = findNoStageBadges(mount, listContainer);
  assert.equal(allBadges.length, 2, 'AC-3: only #103 and #104 without stage:* should show 无阶段');

  const row103Btn = mount.findAll(
    (n) => n.tag === 'button' && mount.textOf(n).includes('#103'),
    listContainer
  )[0];
  const row104Btn = mount.findAll(
    (n) => n.tag === 'button' && mount.textOf(n).includes('#104'),
    listContainer
  )[0];
  const row105Btn = mount.findAll(
    (n) => n.tag === 'button' && mount.textOf(n).includes('#105'),
    listContainer
  )[0];
  assert.ok(row103Btn && row104Btn && row105Btn, 'expected #103, #104, #105 in unassigned list');

  const wrapper103 = row103Btn.parent.parent.parent;
  const wrapper104 = row104Btn.parent.parent.parent;
  assert.equal(findNoStageBadges(mount, wrapper103).length, 1, '#103 (string labels without stage:) must show 无阶段');
  assert.equal(findNoStageBadges(mount, wrapper104).length, 1, '#104 (object labels without stage:) must show 无阶段');
  assert.equal(
    findNoStageBadges(mount, row105Btn.parent).length,
    0,
    'AC-3 negative: #105 with { name: "stage:judge" } must NOT show 无阶段'
  );

  // AC-4 360px narrow screen layout classes: wrapping hint + non-shrinking badge + min-w-0 row
  assert.ok(String(section.props?.className || '').includes('min-w-0'), 'section must include min-w-0');
  assert.ok(hintClass.includes('break-words'), 'hint must allow wrapping on 360px narrow screens');
  assert.equal(
    hintClass.includes('whitespace-nowrap') || hintClass.includes('truncate'),
    false,
    'hint must not force single-line truncation on narrow screens'
  );
  for (const badge of allBadges) {
    const badgeCls = String(badge.props?.className || '');
    assert.ok(badgeCls.includes('bg-secondary'), 'AC-3: badge must use lightweight neutral secondary variant');
    assert.ok(badgeCls.includes('text-muted-foreground'), 'AC-3: badge must use muted foreground');
    assert.ok(badgeCls.includes('shrink-0'), 'AC-4: 无阶段 badge must not shrink/clip on 360px');
    assert.ok(badgeCls.includes('whitespace-nowrap'), 'AC-4: 无阶段 badge must not wrap onto 2 lines');
  }
});

test('AC-3/AC-4: string stage:* label suppresses 无阶段; running/pending/blocked/collapsed/empty states hide AC-2 hint & 无阶段', async (t) => {
  const { harness, ui } = await loadSharedUiBundle(t);
  const repo = 'acme/task-summary-groups';
  const scopeKey = `github.com|default|${repo}`;
  const fixedNow = Date.parse('2026-12-31T06:00:00.000Z');
  const origDateNow = Date.now;
  Date.now = () => fixedNow;
  t.after(() => {
    Date.now = origDateNow;
  });

  const subs = buildPresetSubscriptions(repo, 'factory-v3', { scopeKey }).map((s) =>
    s.role === 'judge' || s.role === 'planner' ? { ...s, enabled: false } : s
  );
  const tasks = [
    // #201 running
    makeTask(repo, scopeKey, 201, {
      stage: 'stage:work',
      labels: ['stage:work', 'P1'],
      active_leases: {
        default: makeActiveLease(fixedNow, { issue: 201, unit: 'Worker-A' }),
      },
    }),
    // #202 pending (stage:work matched worker subscription, no lease)
    makeTask(repo, scopeKey, 202, {
      stage: 'stage:work',
      labels: ['stage:work', 'P2'],
    }),
    // #203 blocked
    makeTask(repo, scopeKey, 203, {
      stage: 'stage:blocked',
      labels: ['stage:blocked', 'P0'],
    }),
    // #204 unassigned WITH string 'stage:plan' label (negative case for 无阶段)
    makeTask(repo, scopeKey, 204, {
      stage: 'stage:plan',
      labels: [' stage:plan ', 'P2'],
    }),
    // #205 unassigned WITHOUT stage:* label (empty labels)
    makeTask(repo, scopeKey, 205, {
      stage: '',
      labels: [],
    }),
    // #206 unassigned WITHOUT stage:* label
    makeTask(repo, scopeKey, 206, {
      stage: '',
      labels: ['P3'],
    }),
    // #207 unassigned WITHOUT stage:* label -> total unassigned = 4 (> 3, initially collapsed!)
    makeTask(repo, scopeKey, 207, {
      stage: '',
      labels: ['bug'],
    }),
  ];

  const baseProps = {
    repo,
    scopeKey,
    subscriptions: subs,
    tasks,
    occupancies: [],
    officeActions: {},
    onInspectTask: () => {},
  };

  const mount = await harness.mount(
    (props) =>
      ui.createElement(
        ui.TooltipProvider,
        null,
        ui.createElement(ui.TasksView, props)
      ),
    baseProps,
    { ui }
  );
  mount.settle();

  const section = () => getSummarySection(mount);
  const buttons = () => getSummaryButtons(mount, section());

  // 1. Initially unassigned count = 4 (> 3) -> selected === null
  assert.deepEqual(
    buttons().map((b) => b.props['aria-label']),
    ['执行中 1 项', '待办 1 项', '阻塞 1 项', '未分配 4 项']
  );
  assert.equal(mount.textOf(section()).includes(EXPECTED_UNASSIGNED_HINT), false, 'selected=null must not render hint');
  assert.equal(findNoStageBadges(mount, section()).length, 0, 'selected=null must not render 无阶段');

  // 2. Expand unassigned -> shows hint and exactly 3 无阶段 badges (#205, #206, #207), NOT #204
  mount.clickElement(buttons()[3]);
  mount.settle();
  assert.equal(buttons()[3].props['aria-expanded'], true);
  assert.ok(mount.textOf(section()).includes(EXPECTED_UNASSIGNED_HINT), 'expanded unassigned must render hint');
  assert.equal(findNoStageBadges(mount, section()).length, 3, 'string " stage:plan " on #204 must suppress 无阶段');
  assert.ok(mount.textOf(section()).includes('#204'), '#204 must still be listed in unassigned');

  // 3. Switch to running, pending, blocked -> must NOT render hint or 无阶段, and must render rows normally
  for (const [idx, expectedNum] of [
    [0, '#201'],
    [1, '#202'],
    [2, '#203'],
  ]) {
    mount.clickElement(buttons()[idx]);
    mount.settle();
    assert.equal(buttons()[idx].props['aria-expanded'], true);
    assert.equal(
      mount.textOf(section()).includes(EXPECTED_UNASSIGNED_HINT),
      false,
      `group index ${idx} must not render unassigned hint`
    );
    assert.equal(findNoStageBadges(mount, section()).length, 0, `group index ${idx} must not render 无阶段`);
    assert.ok(mount.textOf(section()).includes(expectedNum), `group index ${idx} must still render ${expectedNum}`);
  }

  // 4. Expand unassigned again then collapse back to null
  mount.clickElement(buttons()[3]);
  mount.settle();
  assert.ok(mount.textOf(section()).includes(EXPECTED_UNASSIGNED_HINT));
  mount.clickElement(buttons()[3]);
  mount.settle();
  assert.equal(buttons()[3].props['aria-expanded'], false);
  assert.equal(mount.textOf(section()).includes(EXPECTED_UNASSIGNED_HINT), false, 'collapsed state must hide hint');
  assert.equal(findNoStageBadges(mount, section()).length, 0, 'collapsed state must hide 无阶段');

  // 5. Boundary: when selected === 'unassigned' and tasks update so unassigned becomes empty (visible.length === 0)
  mount.clickElement(buttons()[3]);
  mount.settle();
  assert.ok(mount.textOf(section()).includes(EXPECTED_UNASSIGNED_HINT));
  mount.update({
    ...baseProps,
    tasks: [tasks[0], tasks[1], tasks[2]],
  });
  mount.settle();
  assert.equal(
    mount.textOf(section()).includes(EXPECTED_UNASSIGNED_HINT),
    false,
    'when unassigned becomes empty (visible.length === 0), hint must not render'
  );
  assert.equal(findNoStageBadges(mount, section()).length, 0);
});
