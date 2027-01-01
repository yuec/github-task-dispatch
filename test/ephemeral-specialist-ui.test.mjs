import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { countFileLines, EXPECTED_PROD_DEPENDENCIES } from '../scripts/static-hygiene.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIDDLE_DOT = '\u00b7';
const REPO = 'acme/demo-app';
const SCOPE_KEY = `github.com|default|${REPO}`;
const NODE_CENTER = 'node:center-432';
const NOW = Date.parse('2027-01-01T00:00:00.000Z');
const EPHEMERAL_GUIDANCE = '临时岗位：每次任务自动新开干净窗口，用完自动归档';

const SECRET_CONV_RESIDENT = 'conv-resident-secret-432-aaaa1111';
const SECRET_CONV_STALE = 'conv-ephem-stale-432-bbbb2222';
const SECRET_CONV_RECEIPT = 'conv-receipt-secret-432-cccc3333';
const SECRET_SESS_RECEIPT = 'sess-receipt-secret-432-dddd4444';

const fileExists = (relPath) => fs.existsSync(path.join(PROJECT_ROOT, relPath));
const readText = (relPath) => fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8');

function walkFiles(dirAbs, out = []) {
  if (!fs.existsSync(dirAbs)) return out;
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function classOf(node) {
  return typeof node?.props?.className === 'string' ? node.props.className : '';
}

function hasClassToken(node, pattern) {
  return classOf(node).split(/\s+/).some((tok) => pattern.test(tok));
}

function assertNoMiddleDotOrSecrets(text, label, extraSecrets = []) {
  assert.equal(text.includes(MIDDLE_DOT), false, `${label} must not contain U+00B7`);
  for (const secret of [
    SECRET_CONV_RESIDENT,
    SECRET_CONV_STALE,
    SECRET_CONV_RECEIPT,
    SECRET_SESS_RECEIPT,
    ...extraSecrets,
  ]) {
    assert.equal(text.includes(secret), false, `${label} must not leak ${secret}`);
  }
}

function makeRules(overrides = {}) {
  return {
    itemKinds: ['issue'],
    matchAllOpen: false,
    allLabels: ['stage:work'],
    anyLabels: [],
    excludeLabels: ['stage:blocked'],
    wakeAgentIds: [],
    watchMentions: [],
    allowSelfWakeMarkers: true,
    respectLeases: true,
    bestOf2Enabled: false,
    bestOf2Slots: [],
    assignees: [],
    unassignedOnly: false,
    ...overrides,
  };
}

function makeSub(overrides = {}) {
  return {
    id: 'sub:worker',
    scopeKey: SCOPE_KEY,
    gitHost: 'github.com',
    accountId: 'default',
    repo: REPO,
    name: 'Worker',
    description: 'Implementation worker',
    unit: 'Worker',
    role: 'worker',
    enabled: true,
    routeMode: 'per-role',
    conversationId: SECRET_CONV_RESIDENT,
    windowBound: true,
    boundNodeId: NODE_CENTER,
    boundHostId: 'antigravity',
    nodeId: NODE_CENTER,
    hostId: 'antigravity',
    model: 'pro',
    fallbackModels: ['flash'],
    playbookPath: '',
    promptTemplate: '',
    cooldownSec: 20,
    maxConcurrent: 1,
    poolMembers: [],
    rules: makeRules(),
    ...overrides,
  };
}

function makeChallengerSub(overrides = {}) {
  return makeSub({
    id: 'sub:challenger',
    name: 'Challenger',
    description: 'PR 进入验收前执行独立只读挑战评审，用完自动归档',
    unit: 'Challenger',
    role: 'custom',
    enabled: true,
    routeMode: 'ephemeral',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
    nodeId: NODE_CENTER,
    hostId: 'antigravity',
    model: 'pro',
    fallbackModels: ['flash'],
    lifecycle: 'ephemeral',
    specialist: {
      readOnly: true,
      triggerStage: 'stage:judge',
      cleanupPolicy: 'archive',
      maxRounds: 2,
      builtinTemplate: 'challenger',
    },
    rules: makeRules({
      itemKinds: ['pr'],
      allLabels: ['stage:judge'],
      excludeLabels: ['stage:blocked'],
    }),
    ...overrides,
  });
}

function makeResidentTeamSubs() {
  const control = makeSub({
    id: 'sub:control',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    conversationId: SECRET_CONV_RESIDENT,
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-slack',
      channelId: 'C000CTRL',
      channelName: 'ctrl',
      triggerMode: 'mention',
      triggerKeywords: [],
      notifyOnEscalation: true,
      maxAutomatedHops: 2,
    },
  });
  const planner = makeSub({
    id: 'sub:planner',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    conversationId: 'conv-planner-other-432',
  });
  const sensor = makeSub({
    id: 'sub:sensor',
    name: 'Sensor',
    unit: 'Sensor',
    role: 'sensor',
    routeMode: 'ephemeral',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
    hostId: 'codex',
  });
  const workerA = makeSub({
    id: 'sub:worker-a',
    name: 'Worker-A',
    unit: 'Worker-A',
    role: 'worker',
    routeMode: 'ephemeral',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
    hostId: 'codex',
    model: 'pro',
  });
  const workerB = makeSub({
    id: 'sub:worker-b',
    name: 'Worker-B',
    unit: 'Worker-B',
    role: 'worker',
    routeMode: 'ephemeral',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
    hostId: 'codex',
    model: 'flash',
  });
  const judge = makeSub({
    id: 'sub:judge',
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    conversationId: 'conv-judge-other-432',
  });
  return [control, planner, sensor, workerA, workerB, judge];
}

function makeAgent(sub, overrides = {}) {
  return {
    subscriptionId: sub.id,
    repo: sub.repo,
    unit: sub.unit,
    name: sub.name,
    role: sub.role,
    routeMode: sub.routeMode,
    enabled: sub.enabled !== false,
    model: sub.model || 'inherit',
    conversationId: sub.conversationId || '',
    windowBound: Boolean(sub.windowBound),
    boundNodeId: sub.boundNodeId || '',
    boundHostId: sub.boundHostId || '',
    maxConcurrent: sub.maxConcurrent || 1,
    status: sub.enabled === false ? 'disabled' : 'idle',
    busyCount: 0,
    idleCount: 1,
    readyCount: 1,
    totalMembers: 1,
    memberStates: [],
    activeTasks: [],
    pendingTasks: [],
    pendingInboxCount: 0,
    pendingCount: 0,
    ...overrides,
  };
}

function makeHostRuntimes() {
  return [
    { nodeId: NODE_CENTER, hostId: 'antigravity', online: true, status: 'online' },
    { nodeId: NODE_CENTER, hostId: 'codex', online: true, status: 'online' },
  ];
}

function makeSpecialistProjection(sub, overrides = {}) {
  return {
    subscriptionId: sub.id,
    scopeKey: SCOPE_KEY,
    repo: REPO,
    name: sub.name,
    unit: sub.unit,
    enabled: sub.enabled !== false,
    isTemplate: false,
    lifecycle: 'ephemeral',
    routeMode: 'ephemeral',
    hostId: sub.hostId || 'antigravity',
    nodeId: sub.nodeId || NODE_CENTER,
    model: sub.model || 'pro',
    fallbackModels: sub.fallbackModels || ['flash'],
    specialist: sub.specialist,
    heterogeneityWarning: null,
    activeGuest: null,
    ...overrides,
  };
}

function makeReceiptsWithSecrets() {
  return [
    {
      scopeKey: SCOPE_KEY,
      repo: REPO,
      issueNumber: 101,
      subscriptionId: 'sub:challenger',
      unit: 'Challenger',
      verdict: 'pass',
      round: 1,
      maxRounds: 2,
      headSha: 'abc1234',
      heterogeneityWarning: null,
      cleanupStatus: 'archived',
      status: 'completed',
      errorCode: '',
      summary: 'Boundary checks verified cleanly',
      createdAtMs: NOW - 60_000,
      conversationId: SECRET_CONV_RECEIPT,
      sessionId: SECRET_SESS_RECEIPT,
    },
    {
      scopeKey: SCOPE_KEY,
      repo: REPO,
      issueNumber: 102,
      subscriptionId: 'sub:challenger',
      unit: 'Challenger',
      verdict: 'concern',
      round: 1,
      maxRounds: 2,
      headSha: 'def5678',
      heterogeneityWarning: null,
      cleanupStatus: 'kept',
      status: 'completed',
      errorCode: '',
      summary: 'Suggest extra edge test coverage',
      createdAtMs: NOW - 120_000,
    },
    {
      scopeKey: SCOPE_KEY,
      repo: REPO,
      issueNumber: 103,
      subscriptionId: 'sub:challenger',
      unit: 'Challenger',
      verdict: 'concern',
      round: 2,
      maxRounds: 2,
      headSha: '9876543',
      heterogeneityWarning: {
        sameHostModel: true,
        matchedUnit: 'Worker-A',
        hostId: 'codex',
        model: 'pro',
        message: '未形成异构视角',
      },
      cleanupStatus: 'archive_failed',
      status: 'completed',
      errorCode: 'archive_failed',
      summary: 'Archive call timed out',
      createdAtMs: NOW - 180_000,
    },
    {
      scopeKey: SCOPE_KEY,
      repo: REPO,
      issueNumber: 104,
      subscriptionId: 'sub:challenger',
      unit: 'Challenger',
      verdict: 'concern',
      round: 2,
      maxRounds: 2,
      headSha: '1122334',
      heterogeneityWarning: null,
      cleanupStatus: 'archived',
      status: 'circuit_broken',
      errorCode: 'circuit_broken',
      summary: 'Escalated to human gate after 2 rounds',
      createdAtMs: NOW - 240_000,
    },
  ];
}

function makeTaskItem(number = 101, overrides = {}) {
  return {
    scope_key: SCOPE_KEY,
    repo: REPO,
    number,
    kind: 'pr',
    title: `fix: 补齐边界空值校验 #${number}`,
    body: 'Spec-Rev: r1',
    state: 'open',
    is_draft: false,
    is_merged: false,
    author_login: 'demo-user',
    html_url: `https://github.com/${REPO}/pull/${number}`,
    labels: ['stage:judge', 'P2'],
    stage: 'stage:judge',
    priority: 'P2',
    priority_rank: 2,
    track: 'track:full',
    is_best_of_2: false,
    has_winner: false,
    has_human_override: false,
    active_leases: {},
    updated_at_iso: '2027-01-01T00:00:00Z',
    updated_at_ms: NOW,
    ...overrides,
  };
}

function findBotSvgs(mount, root = mount.tree) {
  return mount.findAll(
    (n) => n.tag === 'svg' && /\blucide-bot\b/i.test(classOf(n)),
    root
  );
}

function hasForbiddenDeskOrRowTint(node) {
  const cls = classOf(node);
  return /\b(?:bg-(?:sky|blue|cyan)-\d+|border-(?:sky|blue|cyan)-\d+|border-dashed)\b/.test(cls);
}

function findItemGroups(mount, root = mount.tree) {
  return mount.findAll(
    (n) =>
      n.tag === 'div' &&
      classOf(n).includes('divide-y') &&
      classOf(n).includes('rounded-lg'),
    root
  );
}

function findItemRowByText(mount, text, root = mount.tree) {
  return mount.findAll(
    (n) =>
      n.tag === 'div' &&
      n.props?.role === 'button' &&
      mount.textOf(n).includes(text),
    root
  );
}

function findButtonByLabelOrText(mount, matcher, root = mount.tree) {
  return mount.findAll((n) => {
    if (n.tag !== 'button') return false;
    const aria = String(n.props?.['aria-label'] || '');
    const txt = mount.textOf(n).trim();
    return matcher instanceof RegExp ? matcher.test(aria) || matcher.test(txt) : aria === matcher || txt === matcher;
  }, root);
}

let cachedCoreBundle = null;
async function loadCoreUiBundle(t) {
  const harness = createUiTestHarness(t, { prefix: 'gtd-ephem-ui-432-' });
  if (!cachedCoreBundle) {
    cachedCoreBundle = await harness.loadBundle({
      exports: [
        `export { RoleAvatar } from '@/components/RoleAvatar';`,
        `export { TeamOffice } from '@/components/TeamOffice';`,
        `export { TeamSheet } from '@/components/TeamSheet';`,
        `export { RoleDetailSheet } from '@/components/RoleDetailSheet';`,
        `export { useRoleManager } from '@/hooks/useRoleManager';`,
        `export { ActivityView } from '@/components/ActivityView';`,
        `export { TaskSheet } from '@/components/TaskSheet';`,
        `export { describeRoleBindingDisplay } from '@/lib/role-binding-display';`,
        `export { TooltipProvider } from '@/components/ui/tooltip';`,
      ],
    });
  }
  return { harness, ui: cachedCoreBundle };
}

test('hygiene & anti-goals: deprecated Slice 3 components absent, EphemeralReceiptList present, line limits and deps intact', () => {
  assert.equal(
    fileExists('src/ui/components/EphemeralGuestSlot.tsx'),
    false,
    'Deprecated EphemeralGuestSlot.tsx must NOT exist per #432 r2 / #436 r3'
  );
  assert.equal(
    fileExists('src/ui/components/EphemeralSpecialistsPanel.tsx'),
    false,
    'Deprecated EphemeralSpecialistsPanel.tsx must NOT exist per #432 r2 / #436 r3'
  );
  for (const full of walkFiles(path.join(PROJECT_ROOT, 'src', 'ui'))) {
    if (!/\.(?:tsx?|css)$/.test(full)) continue;
    const rel = path.relative(PROJECT_ROOT, full);
    const content = fs.readFileSync(full, 'utf8');
    assert.equal(
      /EphemeralGuestSlot|EphemeralSpecialistsPanel/.test(content),
      false,
      `${rel} must NOT reference deprecated EphemeralGuestSlot or EphemeralSpecialistsPanel`
    );
  }

  assert.equal(
    fileExists('src/ui/components/EphemeralReceiptList.tsx'),
    true,
    'src/ui/components/EphemeralReceiptList.tsx must exist for collapsible archive receipts'
  );

  const lineBudgets = [
    ['src/ui/components/TeamOffice.tsx', 800],
    ['src/ui/components/TeamSheet.tsx', 800],
    ['src/ui/components/RoleDetailSheet.tsx', 800],
    ['src/ui/components/RoleAvatar.tsx', 800],
    ['src/ui/components/EphemeralReceiptList.tsx', 800],
    ['src/ui/components/ActivityView.tsx', 800],
    ['src/ui/office.css', 800],
    ['src/ui/components/RoleSettingsForm.tsx', 1267],
    ['src/ui/components/TaskSheet.tsx', 1000],
    ['src/ui/App.tsx', 1223],
  ];
  for (const [relPath, maxLines] of lineBudgets) {
    assert.equal(fileExists(relPath), true, `Expected file ${relPath}`);
    const src = readText(relPath);
    const lines = countFileLines(src);
    assert.ok(lines <= maxLines, `${relPath} has ${lines} lines (limit ${maxLines})`);
    assert.equal(src.includes(MIDDLE_DOT), false, `${relPath} must not contain U+00B7`);
  }

  const pkg = JSON.parse(readText('package.json'));
  assert.deepEqual(
    Object.keys(pkg.dependencies || {}).sort(),
    [...EXPECTED_PROD_DEPENDENCIES].sort(),
    'Production dependencies must remain strictly the 3 allowed packages'
  );
});

test('assets & CSS: dedicated 1:1 ephemeral pixel portrait, 240ms reduced-motion fade, zero Bot fallback, zero blue halo/box', () => {
  const roleAvatarSrc = readText('src/ui/components/RoleAvatar.tsx');
  assert.equal(
    /\bBot\b/.test(roleAvatarSrc),
    false,
    'RoleAvatar.tsx must remove lucide-react Bot robot icon fallback per #436 r3'
  );

  const officeCss = readText('src/ui/office.css');
  assert.equal(
    /ephemeral|challenger|data-portrait=["']?6/i.test(officeCss),
    true,
    'office.css must define dedicated styling for ephemeral specialist desks/portraits'
  );
  assert.equal(
    /(?:240ms|0\.24s)/.test(officeCss),
    true,
    'office.css must define 240ms enter/exit fade transition or animation for ephemeral desks'
  );
  assert.equal(
    /prefers-reduced-motion\s*:\s*(?:reduce|no-preference)/.test(officeCss),
    true,
    'office.css must guard ephemeral desk motion with prefers-reduced-motion'
  );
  assert.equal(
    /ephemeral[\s\S]{0,240}(?:dashed|blue|sky|cyan|#0ea5e9|#38bdf8)/i.test(officeCss),
    false,
    'office.css must NOT apply blue/sky/cyan background, dashed box, or halo to ephemeral desks'
  );

  const buildUiSrc = readText('scripts/build-ui.mjs');
  const assetsFiles = walkFiles(path.join(PROJECT_ROOT, 'assets')).map((f) => path.basename(f));
  const hasDedicatedAsset =
    assetsFiles.some((name) => /challenger|ephemeral|6-(?:idle|busy)/i.test(name)) ||
    /challenger|ephemeral|--gtd-office-team[\s\S]*400%/.test(buildUiSrc + officeCss);
  assert.equal(
    hasDedicatedAsset,
    true,
    'Repository must supply a dedicated 1:1 ephemeral/Challenger pixel portrait asset (not reusing portrait 4)'
  );
});

test('RoleAvatar: ephemeral and custom roles render equal-sized human pixel avatars, never Bot SVG', async (t) => {
  const { harness, ui } = await loadCoreUiBundle(t);
  const { createElement, RoleAvatar } = ui;

  const ephemMounted = await harness.mount(
    (props) => createElement(RoleAvatar, props),
    { role: 'custom', label: 'Challenger', lifecycle: 'ephemeral', size: 'sm' },
    { ui }
  );
  const customMounted = await harness.mount(
    (props) => createElement(RoleAvatar, props),
    { role: 'custom', label: 'Custom Helper', size: 'md' },
    { ui }
  );

  assert.equal(findBotSvgs(ephemMounted).length, 0, 'Ephemeral RoleAvatar must NOT render Bot SVG');
  assert.equal(findBotSvgs(customMounted).length, 0, 'Custom RoleAvatar must NOT render Bot SVG');

  const ephemRoot = ephemMounted.findAll((n) => n.tag === 'span' && classOf(n).includes('h-6 w-6'))[0];
  assert.ok(ephemRoot, 'Ephemeral RoleAvatar size="sm" must keep identical h-6 w-6 circular box');

  const hasPixelElement = (mounted) =>
    mounted.findAll(
      (n) =>
        (n.tag === 'img' && Boolean(n.props?.src)) ||
        classOf(n).includes('gtd-office-person') ||
        n.props?.['data-portrait'] !== undefined ||
        n.props?.['data-avatar-kind'] === 'pixel'
    ).length > 0;
  assert.equal(hasPixelElement(ephemMounted), true, 'Ephemeral RoleAvatar must render a pixel human portrait');
  assert.equal(hasPixelElement(customMounted), true, 'Custom RoleAvatar must render a pixel human portrait');
});

test('describeRoleBindingDisplay: lifecycle="ephemeral" always resolves to 新窗 even with stale conversationId or per-role routeMode', async (t) => {
  const { ui } = await loadCoreUiBundle(t);
  const staleEphem = makeChallengerSub({
    routeMode: 'per-role',
    conversationId: SECRET_CONV_STALE,
    windowBound: true,
    boundNodeId: NODE_CENTER,
    boundHostId: 'antigravity',
  });
  const display = ui.describeRoleBindingDisplay({
    sub: staleEphem,
    thisWindowConvId: SECRET_CONV_STALE,
    localNodeId: NODE_CENTER,
    localHostId: 'antigravity',
    centerNodeId: NODE_CENTER,
    centerHostId: 'antigravity',
    hostRuntimes: makeHostRuntimes(),
    controlOnline: true,
  });
  assert.deepEqual(display.windows, ['ephemeral'], 'Ephemeral lifecycle must always resolve window kind to ephemeral (新窗)');
  assertNoMiddleDotOrSecrets(JSON.stringify(display), 'describeRoleBindingDisplay');
});

test('TeamOffice (idle): stays strictly 6 resident desks with zero 7th empty slot and excludes ephemeral roles from pendingTeamCount', async (t) => {
  const { harness, ui } = await loadCoreUiBundle(t);
  const { createElement, TeamOffice, TooltipProvider } = ui;
  const residentSubs = makeResidentTeamSubs();
  // Defensive edge: even if an ephemeral sub lacked conversationId with unexpected routeMode,
  // pendingTeamCount must ignore lifecycle === 'ephemeral'.
  const defensiveEphem = makeChallengerSub({
    routeMode: 'per-role',
    conversationId: '',
    windowBound: false,
  });
  const subMap = new Map([...residentSubs, defensiveEphem].map((s) => [s.id, s]));
  const agents = residentSubs.map((s) => makeAgent(s));

  const mounted = await harness.mount(
    () =>
      createElement(
        TooltipProvider,
        null,
        createElement(TeamOffice, {
          agents,
          blocked: new Set(),
          subscriptions: subMap,
          ephemeralSpecialists: [makeSpecialistProjection(defensiveEphem, { isTemplate: true, activeGuest: null })],
          channelAccountAvatars: {},
          hostRuntimes: makeHostRuntimes(),
          centerNodeId: NODE_CENTER,
          centerHostId: 'antigravity',
          localNodeId: NODE_CENTER,
          localHostId: 'antigravity',
          controlOnline: true,
          onOpenTeam: () => {},
          onInspect: () => {},
          onQueue: () => {},
        })
      ),
    {},
    { ui }
  );

  const room = mounted.findAll((n) => classOf(n).includes('gtd-office-room'))[0];
  assert.ok(room, 'Expected .gtd-office-room');
  assert.equal(String(room.props['data-seats']), '6', 'Idle office must stay at data-seats="6"');
  const stations = mounted.findAll((n) => classOf(n).includes('gtd-office-station'), room);
  assert.equal(stations.length, 6, 'Idle office must render strictly 6 desks with no 7th empty seat');
  assert.equal(mounted.textOf(room).includes('Challenger'), false, 'Idle Challenger must not render a desk');

  const teamBtn = findButtonByLabelOrText(mounted, /管理团队/)[0];
  assert.ok(teamBtn, 'Expected 管理团队 button');
  assert.equal(
    String(teamBtn.props['aria-label'] || ''),
    '管理团队',
    'pendingTeamCount must ignore lifecycle="ephemeral" subscriptions'
  );
  assertNoMiddleDotOrSecrets(mounted.textOf(), 'TeamOffice idle');
});

test('TeamOffice (active): Challenger joins .gtd-office-room as 7th 1:1 desk with zero 临时 tag in nameplate, zero glow/blue bg, #101 bubble, and no bind menu', async (t) => {
  const { harness, ui } = await loadCoreUiBundle(t);
  const { createElement, TeamOffice, TooltipProvider } = ui;
  const residentSubs = makeResidentTeamSubs();
  const challengerSub = makeChallengerSub({ hostId: 'antigravity' });
  const subMap = new Map([...residentSubs, challengerSub].map((s) => [s.id, s]));
  const agents = residentSubs.map((s) => makeAgent(s));
  const inspected = [];

  const activeSpecialist = makeSpecialistProjection(challengerSub, {
    activeGuest: {
      active: true,
      scopeKey: SCOPE_KEY,
      subscriptionId: challengerSub.id,
      unit: 'Challenger',
      issueNumber: 101,
      round: 1,
      maxRounds: 2,
      headSha: 'abc1234',
      status: 'in_flight',
      deadlineMs: NOW + 120_000,
    },
  });

  const mounted = await harness.mount(
    () =>
      createElement(
        TooltipProvider,
        null,
        createElement(TeamOffice, {
          agents,
          blocked: new Set(),
          subscriptions: subMap,
          ephemeralSpecialists: [activeSpecialist],
          channelAccountAvatars: {},
          hostRuntimes: makeHostRuntimes(),
          centerNodeId: NODE_CENTER,
          centerHostId: 'antigravity',
          localNodeId: NODE_CENTER,
          localHostId: 'antigravity',
          thisWindow: { convId: SECRET_CONV_RESIDENT },
          controlOnline: true,
          onInspect: (num) => inspected.push(num),
          onQueue: () => {},
          onOpenRoleDetail: () => {},
          onOpenBindDialog: () => {},
          onSwitchRole: () => {},
        })
      ),
    {},
    { ui }
  );

  const room = mounted.findAll((n) => classOf(n).includes('gtd-office-room'))[0];
  assert.ok(room, 'Expected .gtd-office-room');
  assert.equal(String(room.props['data-seats']), '7', 'Active Challenger must expand .gtd-office-room to data-seats="7"');

  const stations = mounted.findAll((n) => classOf(n).includes('gtd-office-station'), room);
  assert.equal(stations.length, 7, 'Active Challenger must render directly as the 7th station (not hidden behind showAll)');

  const challengerStation = stations.find((st) => mounted.textOf(st).includes('Challenger'));
  assert.ok(challengerStation, 'Expected Challenger station inside .gtd-office-room');
  assert.equal(hasForbiddenDeskOrRowTint(challengerStation), false, 'Challenger station must NOT have blue/dashed background');

  const deskBtn = mounted.findAll((n) => n.tag === 'button' && classOf(n).includes('gtd-office-desk'), challengerStation)[0];
  assert.ok(deskBtn, 'Challenger must reuse .gtd-office-desk button');
  assert.equal(hasForbiddenDeskOrRowTint(deskBtn), false, 'Challenger desk button must NOT have blue/dashed background');

  assert.equal(
    mounted.findAll((n) => classOf(n).includes('gtd-office-here-glow'), challengerStation).length,
    0,
    'Challenger desk must NOT render foot halo/glow'
  );
  assert.equal(findBotSvgs(mounted, challengerStation).length, 0, 'Challenger desk must NOT render robot/Bot icon');

  const portraitWrap = mounted.findAll((n) => classOf(n).includes('gtd-office-portrait'), challengerStation)[0];
  const person = mounted.findAll((n) => classOf(n).includes('gtd-office-person'), challengerStation)[0];
  assert.ok(portraitWrap && person, 'Challenger must use exact same .gtd-office-portrait / .gtd-office-person structure');
  assert.equal(
    /\b(?:scale-(?:50|75|90)|w-(?:6|7|8|9|10)|h-(?:6|7|8|9|10))\b/.test(classOf(portraitWrap) + ' ' + classOf(person)),
    false,
    'Challenger portrait must stay 1:1 equal size (no shrinking utility classes)'
  );
  assert.notEqual(
    String(person.props['data-portrait']),
    '4',
    'Challenger must use its own dedicated pixel portrait, not generic custom portrait 4'
  );

  const nameplate = mounted.findAll((n) => classOf(n).includes('gtd-office-nameplate'), challengerStation)[0];
  assert.ok(nameplate, 'Challenger must reuse .gtd-office-nameplate');
  const plateText = mounted.textOf(nameplate);
  assert.equal(plateText.includes('Challenger'), true, 'Nameplate must show Challenger');
  assert.equal(plateText.includes('新窗'), true, 'Nameplate must show 新窗');
  assert.equal(plateText.includes('忙碌'), true, 'Nameplate must show 忙碌');
  assert.equal(plateText.includes('antigravity'), true, 'Nameplate must show host antigravity');
  assert.equal(
    plateText.includes('临时'),
    false,
    'TeamOffice nameplate MUST NOT render 临时 tag or label per #432 r2 / #436 r3'
  );

  const bubble = mounted.findAll((n) => classOf(n).includes('gtd-desk-bubble'), challengerStation)[0];
  assert.ok(bubble, 'Active Challenger should reuse .gtd-desk-bubble');
  const bubbleText = mounted.textOf(bubble);
  assert.match(bubbleText, /#101/, 'Bubble must reference active PR #101');
  assert.match(bubbleText, /1\/2/, 'Bubble must show round 1/2');

  const menuText = mounted.textOf(challengerStation);
  assert.equal(/绑定本窗口为|绑定其他对话|切换本窗口为/.test(menuText), false, 'Ephemeral desk menu must NOT offer fixed-window binding actions');

  mounted.clickElement(deskBtn);
  assert.deepEqual(inspected, [101], 'Clicking active Challenger desk should inspect #101');
  assertNoMiddleDotOrSecrets(mounted.textOf(), 'TeamOffice active');
});

test('TeamSheet: single ItemGroup without Tabs/Separator, single add button, pixel avatar, 新窗 & 自动归档, and 360px Control #ctrl flex-wrap', async (t) => {
  const { harness, ui } = await loadCoreUiBundle(t);
  const { createElement, TeamSheet, TooltipProvider } = ui;
  const residentSubs = makeResidentTeamSubs();
  const staleChallenger = makeChallengerSub({
    routeMode: 'per-role',
    conversationId: SECRET_CONV_STALE,
    windowBound: true,
    boundNodeId: NODE_CENTER,
    boundHostId: 'antigravity',
  });
  const openedRoles = [];
  const openChanges = [];

  const mounted = await harness.mount(
    () =>
      createElement(
        TooltipProvider,
        null,
        createElement(TeamSheet, {
          open: true,
          onOpenChange: (next) => openChanges.push(next),
          subscriptions: [...residentSubs, staleChallenger],
          bindingWait: null,
          thisWindow: { convId: SECRET_CONV_RESIDENT },
          thisWindowHasRole: true,
          conversationTitles: { [SECRET_CONV_RESIDENT]: 'Control 主对话窗口' },
          hostRuntimes: makeHostRuntimes(),
          centerNodeId: NODE_CENTER,
          centerHostId: 'antigravity',
          localNodeId: NODE_CENTER,
          localHostId: 'antigravity',
          controlOnline: true,
          onBindThisWindow: () => {},
          onOpenBindDialog: () => {},
          onOpenRoleDetail: (s) => openedRoles.push(s.id),
          onOpenHumanChannel: () => {},
          onOpenCreateCustom: () => {},
        })
      ),
    {},
    { ui }
  );

  const itemGroups = findItemGroups(mounted);
  assert.equal(itemGroups.length, 1, 'TeamSheet must render a SINGLE flat <ItemGroup> for resident and ephemeral roles');
  assert.equal(
    mounted.findAll((n) => n.props?.role === 'tablist').length,
    0,
    'TeamSheet must NOT render segmented Tabs (常驻团队 | 临时专家)'
  );
  assert.equal(
    mounted.findAll((n) => n.tag === 'hr').length,
    0,
    'TeamSheet must NOT render Separator dividing resident and ephemeral roles'
  );
  assert.equal(
    /常驻团队|临时专家/.test(mounted.textOf()),
    false,
    'TeamSheet must NOT contain deprecated tab/section headings 常驻团队 or 临时专家'
  );

  const addButtons = findButtonByLabelOrText(mounted, /新增/);
  assert.equal(addButtons.length, 1, 'TeamSheet must keep strictly ONE add button (+ 新增自定义角色)');
  assert.match(mounted.textOf(addButtons[0]), /新增自定义角色/);

  const challengerRow = findItemRowByText(mounted, 'Challenger', itemGroups[0])[0];
  assert.ok(challengerRow, 'Challenger must sit inside the same <ItemGroup>');
  assert.equal(hasForbiddenDeskOrRowTint(challengerRow), false, 'Challenger row must NOT have blue/sky/cyan background tint');
  assert.equal(findBotSvgs(mounted, challengerRow).length, 0, 'Challenger row avatar must NOT render Bot robot icon');
  const challengerText = mounted.textOf(challengerRow);
  assert.equal(challengerText.includes('新窗'), true, 'Challenger row must always display 新窗');
  assert.equal(challengerText.includes('本窗') || challengerText.includes('他窗') || challengerText.includes('待绑定'), false, 'Challenger row must never show 本窗 / 他窗 / 待绑定');
  assert.equal(challengerText.includes('自动归档'), true, 'Challenger row must display 自动归档 for cleanupPolicy="archive"');
  assert.equal(findButtonByLabelOrText(mounted, /绑定|绑本窗口/, challengerRow).length, 0, 'Challenger row must NOT expose fixed-window bind button');

  mounted.clickElement(challengerRow);
  assert.deepEqual(openedRoles, ['sub:challenger'], 'Clicking Challenger row must open RoleDetailSheet');
  assert.equal(openChanges.includes(false), true, 'Clicking Challenger row must close TeamSheet');

  // 360px anti-clipping: Control row description must allow wrapping and keep #ctrl intact.
  const controlRow = findItemRowByText(mounted, 'Control', itemGroups[0])[0];
  assert.ok(controlRow, 'Expected Control row');
  const controlText = mounted.textOf(controlRow);
  assert.equal(controlText.includes('#ctrl'), true, 'Control row must display #ctrl');
  assert.equal(controlText.includes('本窗'), true, 'Control row must display 本窗');
  assert.equal(controlText.includes('渠道'), true, 'Control row must retain 渠道 button');
  const ctrlSpan = mounted.findAll((n) => n.tag === 'span' && mounted.textOf(n).includes('#ctrl'), controlRow);
  const descWithCtrl = mounted.findAll(
    (n) => n.tag === 'div' && classOf(n).includes('flex') && mounted.textOf(n).includes('#ctrl'),
    controlRow
  )[0];
  assert.ok(descWithCtrl, 'Expected Control row description flex container');
  assert.equal(
    hasClassToken(descWithCtrl, /^flex-wrap$/),
    true,
    'TeamSheet Control description container must include flex-wrap so #ctrl never clips at 360px'
  );
  assert.equal(
    ctrlSpan.some((s) => hasClassToken(s, /^truncate$/)),
    false,
    '#ctrl badge in Control row must NOT be truncated with single-line truncate class'
  );
  assertNoMiddleDotOrSecrets(mounted.textOf(), 'TeamSheet');
});

test('RoleDetailSheet (ephemeral overview): hides fixed bind/change/unbind actions and shows guidance text', async (t) => {
  const { harness, ui } = await loadCoreUiBundle(t);
  const { createElement, RoleDetailSheet, TooltipProvider } = ui;
  const challengerSub = makeChallengerSub();

  const mounted = await harness.mount(
    () =>
      createElement(
        TooltipProvider,
        null,
        createElement(RoleDetailSheet, {
          sub: challengerSub,
          repos: [REPO],
          allRepoSubs: [...makeResidentTeamSubs(), challengerSub],
          occupancies: [],
          conversationTitles: {},
          bindingWait: null,
          hostRuntimes: makeHostRuntimes(),
          centerNodeId: NODE_CENTER,
          centerHostId: 'antigravity',
          localNodeId: NODE_CENTER,
          controlOnline: true,
          activeTab: 'overview',
          onTabChange: () => {},
          onClose: () => {},
          onOpenBindDialog: () => {},
          onUnbind: () => {},
          onOpenHumanChannel: () => {},
          onSaveSub: async () => {},
          onDeleteSub: async () => {},
        })
      ),
    {},
    { ui }
  );

  const text = mounted.textOf();
  assert.equal(text.includes(EPHEMERAL_GUIDANCE), true, 'Overview must show ephemeral guidance copy');
  assert.equal(findButtonByLabelOrText(mounted, /^(?:绑定|更换|解除)$/).length, 0, 'Ephemeral overview must hide 绑定 / 更换 / 解除 buttons');
  assert.equal(findBotSvgs(mounted).length, 0, 'RoleDetailSheet header must NOT render Bot robot icon');
  assertNoMiddleDotOrSecrets(text, 'RoleDetailSheet overview');
});

test('RoleDetailSheet (ephemeral settings): hides routeMode/conversationId, forbids delete policy, shows trigger preview & heterogeneity warning, preserves lifecycle on save', async (t) => {
  const { harness, ui } = await loadCoreUiBundle(t);
  const { createElement, RoleDetailSheet, TooltipProvider } = ui;
  const workerSame = makeSub({
    id: 'sub:worker-match',
    name: 'Worker-A',
    unit: 'Worker-A',
    role: 'worker',
    hostId: 'codex',
    model: 'pro',
    conversationId: '',
    windowBound: false,
    routeMode: 'ephemeral',
  });
  const matchingChallenger = makeChallengerSub({ hostId: 'codex', model: 'pro' });
  const savedPayloads = [];

  const mounted = await harness.mount(
    (props) =>
      createElement(
        TooltipProvider,
        null,
        createElement(RoleDetailSheet, {
          sub: props.sub,
          repos: [REPO],
          allRepoSubs: props.allRepoSubs,
          occupancies: [],
          conversationTitles: {},
          bindingWait: null,
          hostRuntimes: makeHostRuntimes(),
          centerNodeId: NODE_CENTER,
          centerHostId: 'antigravity',
          localNodeId: NODE_CENTER,
          controlOnline: true,
          activeTab: 'settings',
          onTabChange: () => {},
          onClose: () => {},
          onOpenBindDialog: () => {},
          onUnbind: () => {},
          onOpenHumanChannel: () => {},
          onSaveSub: async (payload) => { savedPayloads.push(payload); },
          onDeleteSub: async () => {},
        })
      ),
    { sub: matchingChallenger, allRepoSubs: [workerSame, matchingChallenger] },
    { ui }
  );

  const text = mounted.textOf();
  assert.equal(text.includes(EPHEMERAL_GUIDANCE), true, 'Settings must show ephemeral guidance copy');
  assert.equal(text.includes('路由模式'), false, 'Ephemeral settings must hide 路由模式');
  assert.equal(text.includes('Conversation ID'), false, 'Ephemeral settings must hide Conversation ID input');
  assert.equal(text.includes('岗位类型'), false, 'Existing ephemeral role must NOT allow switching lifecycle');

  // Reused core controls
  assert.equal(text.includes('启用该角色订阅'), true, 'Must reuse enabled switch');
  assert.equal(text.includes('主模型'), true, 'Must reuse model field');
  assert.equal(text.includes('降级回退链'), true, 'Must reuse fallbackModels field');
  assert.equal(findButtonByLabelOrText(mounted, '删除角色').length, 1, 'Must reuse 删除角色 button');
  const saveBtn = findButtonByLabelOrText(mounted, '保存')[0];
  assert.ok(saveBtn, 'Must reuse 保存 button');
  assert.equal(Boolean(saveBtn.props.disabled), false, 'Heterogeneity warning must NOT block saving');

  // Cleanup policy: archive / keep only, never delete
  assert.equal(text.includes('会话回收策略'), true, 'Must show 会话回收策略 selector');
  const deletePolicyItems = mounted.findAll(
    (n) =>
      n.props?.['data-value'] === 'delete' ||
      ((n.tag === 'button' || n.props?.role === 'option') && /物理删除|删除会话/.test(mounted.textOf(n)))
  );
  assert.equal(deletePolicyItems.length, 0, 'Must NEVER expose delete cleanupPolicy option');
  const keepOption = mounted.findAll((n) => n.tag === 'button' && n.props?.['data-value'] === 'keep')[0];
  assert.ok(keepOption, 'Must expose keep option in 会话回收策略');

  // Trigger rule preview
  assert.equal(text.includes('触发规则预览'), true, 'Must show 触发规则预览');
  assert.match(text, /PR[\s\S]*stage:judge[\s\S]*2[\s\S]*只读/, 'Trigger preview must summarize PR, stage:judge, maxRounds 2, 只读');

  // Heterogeneity warning when matching Worker-A hostId + model
  assert.equal(text.includes('未形成异构'), true, 'Must show 未形成异构 warning when matching Worker hostId + model');

  // Switching cleanupPolicy to keep and submitting preserves immutable lifecycle
  mounted.clickElement(keepOption);
  const formEl = mounted.findAll((n) => n.tag === 'form')[0];
  assert.ok(formEl, 'Expected settings <form>');
  mounted.submitForm(formEl);
  await Promise.resolve();
  assert.equal(savedPayloads.length, 1, 'Expected onSaveSub to be called');
  assert.equal(savedPayloads[0].lifecycle, 'ephemeral');
  assert.equal(savedPayloads[0].routeMode, 'ephemeral');
  assert.equal(savedPayloads[0].conversationId, '');
  assert.equal(savedPayloads[0].specialist?.cleanupPolicy, 'keep');

  // Heterogeneous config clears warning
  const distinctChallenger = makeChallengerSub({ hostId: 'antigravity', model: 'flash' });
  mounted.update({ sub: distinctChallenger, allRepoSubs: [workerSame, distinctChallenger] });
  assert.equal(
    mounted.textOf().includes('未形成异构'),
    false,
    'Warning must disappear when Challenger uses a different host or model'
  );
  assertNoMiddleDotOrSecrets(mounted.textOf(), 'RoleDetailSheet settings');
});

test('RoleDetailSheet (new custom role): single 岗位类型 RadioGroup toggles fixed vs ephemeral fields and defaults archive', async (t) => {
  const { harness, ui } = await loadCoreUiBundle(t);
  const { createElement, RoleDetailSheet, TooltipProvider } = ui;
  const savedPayloads = [];
  const draft = makeSub({
    id: '',
    name: 'New Role',
    unit: 'Reviewer',
    role: 'custom',
    routeMode: 'per-role',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
    lifecycle: 'resident',
  });

  const mounted = await harness.mount(
    () =>
      createElement(
        TooltipProvider,
        null,
        createElement(RoleDetailSheet, {
          sub: draft,
          repos: [REPO],
          allRepoSubs: makeResidentTeamSubs(),
          occupancies: [],
          conversationTitles: {},
          bindingWait: null,
          hostRuntimes: makeHostRuntimes(),
          centerNodeId: NODE_CENTER,
          centerHostId: 'antigravity',
          localNodeId: NODE_CENTER,
          controlOnline: true,
          activeTab: 'settings',
          onTabChange: () => {},
          onClose: () => {},
          onOpenBindDialog: () => {},
          onUnbind: () => {},
          onOpenHumanChannel: () => {},
          onSaveSub: async (payload) => { savedPayloads.push(payload); },
          onDeleteSub: async () => {},
        })
      ),
    {},
    { ui }
  );

  const initText = mounted.textOf();
  assert.equal(initText.includes('岗位类型'), true, 'New custom role form must show 岗位类型 RadioGroup');
  assert.equal(initText.includes('固定岗位'), true, 'Must offer 固定岗位 option');
  assert.equal(initText.includes('临时岗位'), true, 'Must offer 临时岗位 option');
  assert.equal(initText.includes('路由模式'), true, 'Default 固定岗位 keeps 路由模式 visible');

  const ephemRadio = mounted.findAll(
    (n) => n.tag === 'button' && n.props?.['data-value'] === 'ephemeral'
  )[0];
  assert.ok(ephemRadio, 'Expected RadioGroup item with value="ephemeral"');
  mounted.clickElement(ephemRadio);

  const ephemText = mounted.textOf();
  assert.equal(ephemText.includes('路由模式'), false, 'Selecting 临时岗位 must hide 路由模式');
  assert.equal(ephemText.includes('Conversation ID'), false, 'Selecting 临时岗位 must hide Conversation ID');
  assert.equal(ephemText.includes(EPHEMERAL_GUIDANCE), true, 'Selecting 临时岗位 must show ephemeral guidance');
  assert.equal(ephemText.includes('会话回收策略'), true, 'Selecting 临时岗位 must show 会话回收策略');

  const formEl = mounted.findAll((n) => n.tag === 'form')[0];
  mounted.submitForm(formEl);
  await Promise.resolve();
  assert.equal(savedPayloads.length, 1);
  assert.equal(savedPayloads[0].lifecycle, 'ephemeral');
  assert.equal(savedPayloads[0].routeMode, 'ephemeral');
  assert.equal(savedPayloads[0].conversationId, '');
  assert.equal(savedPayloads[0].specialist?.cleanupPolicy, 'archive');
  assert.equal(savedPayloads[0].specialist?.readOnly, true);
  assertNoMiddleDotOrSecrets(ephemText, 'RoleDetailSheet new role');
});

test('EphemeralReceiptList, ActivityView, TaskSheet & App wiring: collapsible 4-state receipts with zero conversationId leak', async (t) => {
  assert.equal(
    fileExists('src/ui/components/EphemeralReceiptList.tsx'),
    true,
    'src/ui/components/EphemeralReceiptList.tsx must exist'
  );

  const receiptHarness = createUiTestHarness(t, { prefix: 'gtd-ephem-receipt-432-' });
  const receiptUi = await receiptHarness.loadBundle({
    exports: [
      `export { EphemeralReceiptList } from '@/components/EphemeralReceiptList';`,
    ],
  });
  const receipts = makeReceiptsWithSecrets();
  const receiptMounted = await receiptHarness.mount(
    () => receiptUi.createElement(receiptUi.EphemeralReceiptList, { receipts }),
    {},
    { ui: receiptUi }
  );

  // Toggle open if initially collapsed
  const triggers = receiptMounted.findAll((n) => n.tag === 'button' && n.props?.['data-stub-trigger'] === '1');
  if (triggers.length > 0 && !receiptMounted.textOf().includes('已归档')) {
    receiptMounted.clickElement(triggers[0]);
  }
  const receiptText = receiptMounted.textOf();
  for (const label of ['已归档', '已保留', '归档失败', '熔断', '未形成异构']) {
    assert.equal(receiptText.includes(label), true, `EphemeralReceiptList must display ${label}`);
  }
  assertNoMiddleDotOrSecrets(receiptText, 'EphemeralReceiptList');

  // Empty receipts render no noise
  const emptyMounted = await receiptHarness.mount(
    () => receiptUi.createElement(receiptUi.EphemeralReceiptList, { receipts: [] }),
    {},
    { ui: receiptUi }
  );
  assert.equal(emptyMounted.textOf().trim(), '', 'Empty EphemeralReceiptList should render nothing');

  // ActivityView integration
  const { harness, ui } = await loadCoreUiBundle(t);
  const activityWithReceipts = await harness.mount(
    () =>
      ui.createElement(ui.ActivityView, {
        repo: REPO,
        occupancies: [],
        dispatchLogs: [],
        ephemeralReceipts: receipts,
        onReleaseSlot: () => {},
      }),
    {},
    { ui }
  );
  assert.equal(
    activityWithReceipts.textOf().includes('暂无动态记录'),
    false,
    'ActivityView must render EphemeralReceiptList instead of empty state when receipts exist'
  );
  const actTriggers = activityWithReceipts.findAll((n) => n.tag === 'button' && n.props?.['data-stub-trigger'] === '1');
  if (actTriggers.length > 0 && !activityWithReceipts.textOf().includes('已归档')) {
    activityWithReceipts.clickElement(actTriggers[0]);
  }
  assert.equal(activityWithReceipts.textOf().includes('已归档'), true, 'ActivityView must surface 已归档 receipt');
  assertNoMiddleDotOrSecrets(activityWithReceipts.textOf(), 'ActivityView receipts');

  // TaskSheet integration (filters by task.number)
  const taskMounted = await harness.mount(
    () =>
      ui.createElement(
        ui.TooltipProvider,
        null,
        ui.createElement(ui.TaskSheet, {
          task: makeTaskItem(101),
          events: [],
          taskLogs: [],
          subscriptions: [...makeResidentTeamSubs(), makeChallengerSub()],
          ephemeralReceipts: receipts,
          triggerSubId: '',
          triggerSlot: 'default',
          dryRunResult: null,
          busy: false,
          onChangeTriggerSubId: () => {},
          onChangeTriggerSlot: () => {},
          onClose: () => {},
          onRefreshTask: () => {},
          onTriggerDispatch: async () => false,
          onPostComment: async () => false,
        })
      ),
    {},
    { ui }
  );
  const toggleReceiptsInTask = () => {
    const taskTriggers = taskMounted.findAll((n) => n.tag === 'button' && n.props?.['data-stub-trigger'] === '1');
    for (const tr of taskTriggers) {
      if (!taskMounted.textOf().includes('已归档')) taskMounted.clickElement(tr);
    }
  };
  toggleReceiptsInTask();
  if (!taskMounted.textOf().includes('已归档')) {
    const timelineTab = taskMounted.findAll((n) => n.tag === 'button' && n.props?.role === 'tab' && n.props?.['data-value'] === 'timeline')[0];
    if (timelineTab) {
      taskMounted.clickElement(timelineTab);
      toggleReceiptsInTask();
    }
  }
  const taskText = taskMounted.textOf();
  assert.equal(taskText.includes('已归档'), true, 'TaskSheet for #101 must render #101 receipt (已归档)');
  assert.equal(taskText.includes('已保留'), false, 'TaskSheet for #101 must filter out #102 receipt (已保留)');
  assertNoMiddleDotOrSecrets(taskText, 'TaskSheet receipts');

  // Verify App.tsx and RoleStationsView.tsx pass projected state through
  const appSrc = readText('src/ui/App.tsx');
  const stationsSrc = readText('src/ui/components/RoleStationsView.tsx');
  assert.equal(appSrc.includes('ephemeralSpecialists'), true, 'App.tsx must wire state.ephemeralSpecialists');
  assert.equal(appSrc.includes('ephemeralReceipts'), true, 'App.tsx must wire state.ephemeralReceipts');
  assert.equal(stationsSrc.includes('ephemeralSpecialists'), true, 'RoleStationsView.tsx must forward ephemeralSpecialists to TeamOffice');
});

test('regression (AC-4 new ephemeral role): useRoleManager openCreateCustomRole -> 临时岗位 defaults, preview, upsertSubscription & runner dispatch align', async (t) => {
  const { harness, ui } = await loadCoreUiBundle(t);
  const { createElement, RoleDetailSheet, TooltipProvider, useRoleManager } = ui;
  const { upsertSubscription } = await import('../src/shared/config.mjs');
  const { evaluateEphemeralSpecialistsForRepo } = await import('../src/shared/ephemeral-specialist-runner.mjs');
  const {
    HEAD_SHA_1,
    REPO_ALPHA,
    SCOPE_ALPHA,
    makeCfg,
    makeDbEnv,
    makeGhExec,
    makeSpyAdapter,
    seedIssue,
    seedPr,
  } = await import('./helpers/ephemeral-specialist-fixtures.mjs');

  const cfg = makeCfg({ includeChallenger: false });
  const savedRequests = [];
  let roleMgrApi = null;

  function NewRoleHarness() {
    const [subs, setSubs] = ui.useState(cfg.subscriptions);
    const mgr = useRoleManager({
      state: { config: { ...cfg, subscriptions: subs }, agentStates: {}, tasks: {} },
      activeScopeKey: SCOPE_ALPHA,
      activeRepo: REPO_ALPHA,
      activeSubs: subs,
      setErrorMsg: () => {},
      beginBusy: () => 1,
      endBusy: () => {},
      callUiTool: async (name, args) => {
        if (name === 'ui_save_subscription') {
          savedRequests.push(args);
          const upserted = upsertSubscription({ ...cfg, subscriptions: subs }, args.subscription, { ensureUniqueId: !args.subscription?.id });
          setSubs(upserted.config.subscriptions);
          return { ok: true, subscription: upserted.subscription, state: { config: upserted.config, agentStates: {}, tasks: {} } };
        }
        return { ok: true, labels: [] };
      },
      applyNextState: () => {},
      toast: () => {},
    });
    roleMgrApi = mgr;
    return createElement(
      TooltipProvider,
      null,
      createElement(RoleDetailSheet, {
        sub: mgr.detailSub,
        repos: [REPO_ALPHA],
        allRepoSubs: subs,
        occupancies: [],
        conversationTitles: {},
        bindingWait: null,
        hostRuntimes: [{ nodeId: NODE_CENTER, hostId: 'codex', online: true, status: 'online' }],
        centerNodeId: NODE_CENTER,
        centerHostId: 'codex',
        localNodeId: NODE_CENTER,
        controlOnline: true,
        activeTab: mgr.detailTab,
        onTabChange: mgr.setDetailTab,
        onClose: mgr.closeRoleDetail,
        onOpenBindDialog: () => {},
        onUnbind: () => {},
        onOpenHumanChannel: () => {},
        onSaveSub: mgr.handleSaveSub,
        onDeleteSub: mgr.handleDeleteSub,
      })
    );
  }

  const mounted = await harness.mount(() => createElement(NewRoleHarness), {}, { ui });
  roleMgrApi.openCreateCustomRole();
  mounted.update({});

  const ephemRadio = mounted.findAll((n) => n.tag === 'button' && n.props?.['data-value'] === 'ephemeral')[0];
  assert.ok(ephemRadio, 'Expected 临时岗位 RadioGroup choice');
  mounted.clickElement(ephemRadio);

  const previewText = mounted.textOf();
  assert.equal(previewText.includes('stage:work'), false, 'Ephemeral trigger preview must NOT display invalid stage:work Worker rule');
  assert.equal(previewText.includes('必须满足标签'), false, 'Ephemeral form must NOT expose resident Worker rule inputs');
  assert.match(previewText, /PR[\s\S]*stage:judge[\s\S]*2[\s\S]*只读/, 'Preview must state Issue entering stage:judge triggers associated PR read-only review');

  const formEl = mounted.findAll((n) => n.tag === 'form')[0];
  assert.ok(formEl, 'Expected RoleSettingsForm');
  mounted.submitForm(formEl);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(savedRequests.length, 1, 'Expected ui_save_subscription to be called once');
  const submitted = savedRequests[0].subscription;
  assert.equal(submitted.lifecycle, 'ephemeral');
  assert.equal(submitted.role, 'custom', 'Submitted ephemeral role must be custom, not worker');
  assert.deepEqual(submitted.rules.allLabels, ['stage:judge'], 'Submitted rules.allLabels must align with stage:judge');
  assert.deepEqual(submitted.rules.wakeAgentIds, [], 'Submitted rules.wakeAgentIds must NOT carry worker');
  assert.equal(submitted.specialist?.triggerStage, 'stage:judge');

  // Verify real upsertSubscription + evaluateEphemeralSpecialistsForRepo behavior across stage:work vs stage:judge
  const persisted = upsertSubscription(cfg, submitted, { ensureUniqueId: true });
  const savedSub = persisted.subscription;
  assert.equal(savedSub.role, 'custom');
  assert.deepEqual(savedSub.rules.allLabels, ['stage:judge']);
  assert.equal(savedSub.specialist.triggerStage, 'stage:judge');

  const { db } = makeDbEnv(t, 'gtd-432-r1-');
  const spy = makeSpyAdapter({ id: 'codex' });
  const ghExec = makeGhExec({
    openPrs: [{ number: 201, state: 'OPEN', body: 'Closes #101', headRefOid: HEAD_SHA_1, headRefName: 'work/issue-101', baseRefName: 'main', url: `https://github.com/${REPO_ALPHA}/pull/201` }],
  });
  seedPr(db, { number: 201, issueNumber: 101 });

  // 1) In stage:work -> 0 sessions created
  seedIssue(db, { number: 101, labels: ['stage:work'], stage: 'stage:work', updatedAtMs: 10_000 });
  const workRes = await evaluateEphemeralSpecialistsForRepo(db, persisted.config, persisted.config.repos[0], {
    specialistSubs: [savedSub],
    residentSubs: cfg.subscriptions,
    allRepoItems: [db.getRepoItem(SCOPE_ALPHA, 101), db.getRepoItem(SCOPE_ALPHA, 201)],
    hostAdapter: spy.adapter,
    execFn: ghExec,
    nowMs: 20_000,
  });
  assert.equal(spy.createCalls.length, 0, 'stage:work must create 0 ephemeral specialist sessions');
  assert.equal(workRes.deferredIssues.has(101), false);

  // 2) In stage:judge -> 1 session created & Judge deferred
  seedIssue(db, { number: 101, labels: ['stage:judge'], stage: 'stage:judge', updatedAtMs: 30_000 });
  const judgeRes = await evaluateEphemeralSpecialistsForRepo(db, persisted.config, persisted.config.repos[0], {
    specialistSubs: [savedSub],
    residentSubs: cfg.subscriptions,
    allRepoItems: [db.getRepoItem(SCOPE_ALPHA, 101), db.getRepoItem(SCOPE_ALPHA, 201)],
    hostAdapter: spy.adapter,
    execFn: ghExec,
    nowMs: 40_000,
  });
  assert.equal(spy.createCalls.length, 1, 'stage:judge must create 1 ephemeral specialist session');
  assert.equal(judgeRes.deferredIssues.get(101)?.has('stage:judge'), true, 'stage:judge must defer Judge');
});

test('regression (AC-4 heterogeneity): default host following Control (centerHostId) warns 未形成异构 without blocking save and clears on change', async (t) => {
  const { harness, ui } = await loadCoreUiBundle(t);
  const { createElement, RoleDetailSheet, TooltipProvider } = ui;
  const planner = makeSub({
    id: 'sub:planner',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    enabled: true,
    hostId: 'codex',
    model: 'pro',
    routeMode: 'ephemeral',
    conversationId: '',
    windowBound: false,
  });
  const defaultHostChallenger = makeChallengerSub({
    nodeId: '',
    hostId: '', // 本机默认宿主 | 跟随 Control
    model: 'pro',
  });
  const savedPayloads = [];

  const mounted = await harness.mount(
    (props) =>
      createElement(
        TooltipProvider,
        null,
        createElement(RoleDetailSheet, {
          sub: props.sub,
          repos: [REPO],
          allRepoSubs: [planner, props.sub],
          occupancies: [],
          conversationTitles: {},
          bindingWait: null,
          hostRuntimes: makeHostRuntimes(),
          centerNodeId: NODE_CENTER,
          centerHostId: 'codex',
          localNodeId: NODE_CENTER,
          controlOnline: true,
          activeTab: 'settings',
          onTabChange: () => {},
          onClose: () => {},
          onOpenBindDialog: () => {},
          onUnbind: () => {},
          onOpenHumanChannel: () => {},
          onSaveSub: async (payload) => { savedPayloads.push(payload); },
          onDeleteSub: async () => {},
        })
      ),
    { sub: defaultHostChallenger },
    { ui }
  );

  assert.equal(
    mounted.textOf().includes('未形成异构'),
    true,
    'Default host following Control (centerHostId="codex") with matching Planner codex+pro must show 未形成异构'
  );
  const saveBtn = findButtonByLabelOrText(mounted, '保存')[0];
  assert.ok(saveBtn);
  assert.equal(Boolean(saveBtn.props.disabled), false, 'Heterogeneity warning must NOT block save');
  mounted.submitForm(mounted.findAll((n) => n.tag === 'form')[0]);
  await Promise.resolve();
  assert.equal(savedPayloads.length, 1, 'Saving with 未形成异构 warning must succeed');

  // Explicit same host codex + pro also warns
  mounted.update({ sub: makeChallengerSub({ nodeId: NODE_CENTER, hostId: 'codex', model: 'pro' }) });
  assert.equal(mounted.textOf().includes('未形成异构'), true, 'Explicit codex + pro must show 未形成异构');

  // Switching to different host via HostTargetSelect clears warning
  const antigravityOpt = mounted.findAll((n) => n.tag === 'button' && n.props?.['data-value'] === `${NODE_CENTER}::antigravity`)[0];
  assert.ok(antigravityOpt, 'Expected antigravity host option in HostTargetSelect');
  mounted.clickElement(antigravityOpt);
  assert.equal(mounted.textOf().includes('未形成异构'), false, 'Different host antigravity must clear 未形成异构');

  // Switching back to default host (跟随 Control) restores warning, then changing 主模型 input to flash clears it
  const defaultHostOpt = mounted.findAll((n) => n.tag === 'button' && n.props?.['data-value'] === '__local_default__')[0];
  assert.ok(defaultHostOpt, 'Expected __local_default__ host option in HostTargetSelect');
  mounted.clickElement(defaultHostOpt);
  assert.equal(mounted.textOf().includes('未形成异构'), true, 'Switching back to default host must restore 未形成异构');

  const modelInput = mounted.findAll((n) => n.tag === 'input' && n.props?.value === 'pro')[0];
  assert.ok(modelInput, 'Expected 主模型 input');
  modelInput.props.onChange({ target: { value: 'flash' } });
  mounted.update({ sub: defaultHostChallenger });
  assert.equal(mounted.textOf().includes('未形成异构'), false, 'Different model flash must clear 未形成异构');
});

test('regression (AC-3/4 builtin Challenger template): TeamSheet + RoleDetailSheet surface read-only template, persist only on explicit enable with zero duplicates', async (t) => {
  const { harness, ui } = await loadCoreUiBundle(t);
  const { createElement, TeamOffice, TeamSheet, RoleDetailSheet, TooltipProvider, useRoleManager } = ui;
  const { projectEphemeralSpecialists } = await import('../src/shared/ephemeral-specialist-projection.mjs');
  const { upsertSubscription } = await import('../src/shared/config.mjs');
  const { makeCfg } = await import('./helpers/ephemeral-specialist-fixtures.mjs');

  const initialCfg = makeCfg({ includeChallenger: false });
  const scopeKey = initialCfg.repos[0].scopeKey;
  const repo = initialCfg.repos[0].repo;
  const initialProjection = projectEphemeralSpecialists(
    { config: initialCfg, agentStates: { [scopeKey]: [] }, configuredScopeKeys: [scopeKey] },
    { cfg: initialCfg, scopeKey, centerHostId: 'codex' }
  );
  assert.equal(initialProjection.ephemeralSpecialists.length, 1);
  assert.equal(initialProjection.ephemeralSpecialists[0].isTemplate, true);
  assert.equal(initialProjection.ephemeralSpecialists[0].enabled, false);

  const saveCalls = [];
  let mgrRef = null;
  let teamOpen = true;

  function TemplateLifecycleApp() {
    const [cfgState, setCfgState] = ui.useState(initialCfg);
    const [projState, setProjState] = ui.useState(initialProjection);
    const [isTeamOpen, setIsTeamOpen] = ui.useState(true);
    teamOpen = isTeamOpen;
    const subs = cfgState.subscriptions;

    const mgr = useRoleManager({
      state: { config: cfgState, agentStates: {}, tasks: {}, ephemeralSpecialists: projState.ephemeralSpecialists },
      activeScopeKey: scopeKey,
      activeRepo: repo,
      activeSubs: subs,
      setErrorMsg: () => {},
      beginBusy: () => 1,
      endBusy: () => {},
      callUiTool: async (name, args) => {
        if (name === 'ui_save_subscription') {
          saveCalls.push(args);
          const upserted = upsertSubscription(cfgState, args.subscription, { ensureUniqueId: !args.subscription?.id });
          const nextProj = projectEphemeralSpecialists(
            { config: upserted.config, agentStates: { [scopeKey]: [] }, configuredScopeKeys: [scopeKey] },
            { cfg: upserted.config, scopeKey, centerHostId: 'codex' }
          );
          setCfgState(upserted.config);
          setProjState(nextProj);
          return {
            ok: true,
            subscription: upserted.subscription,
            state: { config: upserted.config, agentStates: {}, tasks: {}, ephemeralSpecialists: nextProj.ephemeralSpecialists },
          };
        }
        return { ok: true, labels: [] };
      },
      applyNextState: () => {},
      toast: () => {},
    });
    mgrRef = mgr;

    const residentAgents = subs.map((s) => makeAgent(s));
    return createElement(
      TooltipProvider,
      null,
      createElement(
        'div',
        null,
        createElement(TeamOffice, {
          agents: residentAgents,
          blocked: new Set(),
          subscriptions: new Map(subs.map((s) => [s.id, s])),
          ephemeralSpecialists: projState.ephemeralSpecialists,
          channelAccountAvatars: {},
          hostRuntimes: makeHostRuntimes(),
          centerNodeId: NODE_CENTER,
          centerHostId: 'codex',
          localNodeId: NODE_CENTER,
          localHostId: 'codex',
          controlOnline: true,
          onInspect: () => {},
          onQueue: () => {},
        }),
        createElement(TeamSheet, {
          open: isTeamOpen,
          onOpenChange: setIsTeamOpen,
          subscriptions: subs,
          ephemeralSpecialists: projState.ephemeralSpecialists,
          bindingWait: null,
          thisWindow: { convId: '' },
          thisWindowHasRole: false,
          conversationTitles: {},
          hostRuntimes: makeHostRuntimes(),
          centerNodeId: NODE_CENTER,
          centerHostId: 'codex',
          localNodeId: NODE_CENTER,
          localHostId: 'codex',
          controlOnline: true,
          onBindThisWindow: () => {},
          onOpenBindDialog: () => {},
          onOpenRoleDetail: mgr.openRoleDetail,
          onOpenCreateCustom: mgr.openCreateCustomRole,
        }),
        createElement(RoleDetailSheet, {
          sub: mgr.detailSub,
          repos: [repo],
          allRepoSubs: subs,
          occupancies: [],
          conversationTitles: {},
          bindingWait: null,
          hostRuntimes: makeHostRuntimes(),
          centerNodeId: NODE_CENTER,
          centerHostId: 'codex',
          localNodeId: NODE_CENTER,
          controlOnline: true,
          activeTab: mgr.detailTab,
          onTabChange: mgr.setDetailTab,
          onClose: mgr.closeRoleDetail,
          onOpenBindDialog: () => {},
          onUnbind: () => {},
          onOpenHumanChannel: () => {},
          onSaveSub: mgr.handleSaveSub,
          onDeleteSub: mgr.handleDeleteSub,
        })
      )
    );
  }

  const mounted = await harness.mount(() => createElement(TemplateLifecycleApp), {}, { ui });

  // Idle office still strictly 6 seats
  const roomBefore = mounted.findAll((n) => classOf(n).includes('gtd-office-room'))[0];
  assert.equal(String(roomBefore.props['data-seats']), '6', 'Template Challenger must NOT occupy a 7th office desk');

  // TeamSheet shows Challenger template row in the single ItemGroup with single add button
  const itemGroupsBefore = findItemGroups(mounted);
  assert.equal(itemGroupsBefore.length, 1);
  assert.equal(findButtonByLabelOrText(mounted, /新增/).length, 1);
  const challengerRowsBefore = findItemRowByText(mounted, 'Challenger', itemGroupsBefore[0]);
  assert.equal(challengerRowsBefore.length, 1, 'TeamSheet must show built-in Challenger template row when only resident subs exist');
  const rowTextBefore = mounted.textOf(challengerRowsBefore[0]);
  assert.equal(rowTextBefore.includes('已停用'), true);
  assert.equal(rowTextBefore.includes('新窗'), true);
  assert.equal(rowTextBefore.includes('自动归档'), true);
  assert.equal(saveCalls.length, 0, 'Viewing template in TeamSheet must NOT persist anything');

  // Clicking template row opens RoleDetailSheet without persisting
  mounted.clickElement(challengerRowsBefore[0]);
  assert.equal(teamOpen, false);
  assert.ok(mgrRef.detailSub, 'Clicking template row must open RoleDetailSheet (detailSub non-null)');
  assert.equal(saveCalls.length, 0, 'Opening template RoleDetailSheet must NOT persist anything');

  // Switch to settings tab: delete button hidden, save disabled while enabled=false
  const settingsTab = mounted.findAll((n) => n.tag === 'button' && n.props?.role === 'tab' && n.props?.['data-value'] === 'settings')[0];
  assert.ok(settingsTab);
  mounted.clickElement(settingsTab);
  assert.equal(findButtonByLabelOrText(mounted, '删除角色').length, 0, 'Unsaved template must hide 删除角色 button');
  const saveDisabledBtn = findButtonByLabelOrText(mounted, '保存')[0];
  assert.equal(Boolean(saveDisabledBtn.props.disabled), true, 'Template cannot be saved before explicitly enabling');

  // Toggle 启用该角色订阅 ON and save -> persists and deduplicates
  const enableSwitch = mounted.findAll((n) => n.tag === 'button' && n.props?.role === 'switch' && n.props?.['aria-label'] === '启用该角色订阅')[0];
  assert.ok(enableSwitch);
  mounted.clickElement(enableSwitch);
  const saveReadyBtn = findButtonByLabelOrText(mounted, '保存')[0];
  assert.equal(Boolean(saveReadyBtn.props.disabled), false, 'Enabling template unlocks 保存 button');

  mounted.submitForm(mounted.findAll((n) => n.tag === 'form')[0]);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(saveCalls.length, 1, 'Explicit enable + save must persist template via ui_save_subscription');
  assert.equal(saveCalls[0].subscription.enabled, true);
  assert.equal(saveCalls[0].subscription.lifecycle, 'ephemeral');
  assert.equal(saveCalls[0].subscription.specialist?.builtinTemplate, 'challenger');
  assert.equal(Object.prototype.hasOwnProperty.call(saveCalls[0].subscription, 'isTemplate'), false, 'isTemplate must be stripped from saved payload');

  // Re-open TeamSheet: strictly 1 Challenger row (no duplicate), now enabled, and office still 6 desks when idle
  const roomAfter = mounted.findAll((n) => classOf(n).includes('gtd-office-room'))[0];
  assert.equal(String(roomAfter.props['data-seats']), '6', 'Enabled idle Challenger still leaves office at 6 desks');
  const openTeamAction = mounted.findAll((n) => n.tag === 'div').length;
  assert.ok(openTeamAction > 0);
  // Check TeamSheet directly with updated subscriptions & non-template projection
  const recheckMounted = await harness.mount(
    () =>
      createElement(
        TooltipProvider,
        null,
        createElement(TeamSheet, {
          open: true,
          onOpenChange: () => {},
          subscriptions: saveCalls.length ? upsertSubscription(initialCfg, saveCalls[0].subscription).config.subscriptions : initialCfg.subscriptions,
          ephemeralSpecialists: [makeSpecialistProjection(makeChallengerSub({ id: saveCalls[0].subscription.id }), { isTemplate: false, enabled: true })],
          bindingWait: null,
          thisWindow: { convId: '' },
          thisWindowHasRole: false,
          conversationTitles: {},
          hostRuntimes: makeHostRuntimes(),
          centerNodeId: NODE_CENTER,
          centerHostId: 'codex',
          localNodeId: NODE_CENTER,
          localHostId: 'codex',
          controlOnline: true,
          onBindThisWindow: () => {},
          onOpenBindDialog: () => {},
          onOpenRoleDetail: () => {},
          onOpenCreateCustom: () => {},
        })
      ),
    {},
    { ui }
  );
  const rowsAfter = findItemRowByText(recheckMounted, 'Challenger', findItemGroups(recheckMounted)[0]);
  assert.equal(rowsAfter.length, 1, 'After persisting Challenger, TeamSheet must show strictly ONE Challenger row (no duplicate)');
  assert.equal(recheckMounted.textOf(rowsAfter[0]).includes('已停用'), false, 'Persisted enabled Challenger must no longer show 已停用');
});

test('regression (TaskSheet receipt scroll & layout): multi/long-summary receipts live inside scrollable SheetBody without squeezing Tabs or footer, collapse/expand cleanly, and preserve repo/issue filtering & redaction', async (t) => {
  const { harness, ui } = await loadCoreUiBundle(t);
  const { createElement, TaskSheet, TooltipProvider } = ui;

  const shas = ['aaa1111', 'bbb2222', 'ccc3333', 'ddd4444', 'eee5555', 'fff6666'];
  const longSummary =
    '长摘要回归校验：在 360x800 与 540x800 视口下验证 TaskSheet 展开多条回执与长摘要文本时自动换行且不挤占 Tabs 与底部派发按钮空间。'.repeat(2);
  const multiReceipts = Array.from({ length: 12 }, (_, idx) => ({
    scopeKey: SCOPE_KEY,
    repo: REPO,
    issueNumber: 101,
    subscriptionId: 'sub:challenger',
    unit: 'Challenger',
    verdict: idx % 2 === 0 ? 'pass' : 'concern',
    round: (idx % 2) + 1,
    maxRounds: 2,
    headSha: shas[Math.floor(idx / 2) % shas.length],
    heterogeneityWarning: null,
    cleanupStatus: 'archived',
    status: 'completed',
    errorCode: '',
    summary: idx < 2 ? longSummary : `检查完成-${idx + 1}`,
    createdAtMs: NOW - (12 - idx) * 60_000,
    conversationId: SECRET_CONV_RECEIPT,
    sessionId: SECRET_SESS_RECEIPT,
  }));

  // Add out-of-repo and out-of-issue noise that must be filtered out
  multiReceipts.push(
    {
      scopeKey: 'github.com|default|other/repo',
      repo: 'other/repo',
      issueNumber: 101,
      subscriptionId: 'sub:challenger',
      unit: 'Challenger',
      verdict: 'concern',
      round: 1,
      maxRounds: 2,
      headSha: 'other11',
      heterogeneityWarning: null,
      cleanupStatus: 'archive_failed',
      status: 'completed',
      errorCode: 'archive_failed',
      summary: 'SHOULD_NOT_APPEAR_OTHER_REPO',
      createdAtMs: NOW - 30_000,
      conversationId: SECRET_CONV_RECEIPT,
    },
    {
      scopeKey: SCOPE_KEY,
      repo: REPO,
      issueNumber: 102,
      subscriptionId: 'sub:challenger',
      unit: 'Challenger',
      verdict: 'pass',
      round: 1,
      maxRounds: 2,
      headSha: 'other102',
      heterogeneityWarning: null,
      cleanupStatus: 'kept',
      status: 'completed',
      errorCode: '',
      summary: 'SHOULD_NOT_APPEAR_OTHER_ISSUE',
      createdAtMs: NOW - 20_000,
      sessionId: SECRET_SESS_RECEIPT,
    }
  );

  const mounted = await harness.mount(
    () =>
      createElement(
        TooltipProvider,
        null,
        createElement(TaskSheet, {
          task: makeTaskItem(101, { body: '详情正文内容：用于验证展开与折叠状态均可正常到达。' }),
          events: [],
          taskLogs: [],
          subscriptions: [...makeResidentTeamSubs(), makeChallengerSub()],
          ephemeralReceipts: multiReceipts,
          triggerSubId: '',
          triggerSlot: 'default',
          dryRunResult: null,
          busy: false,
          onChangeTriggerSubId: () => {},
          onChangeTriggerSlot: () => {},
          onClose: () => {},
          onRefreshTask: () => {},
          onTriggerDispatch: async () => false,
          onPostComment: async () => false,
        })
      ),
    {},
    { ui }
  );

  const sheetContent = mounted.findAll((n) => n.props?.['data-slot'] === 'sheet-content')[0];
  assert.ok(sheetContent, 'Expected SheetContent root');
  assert.equal(hasClassToken(sheetContent, /^overflow-hidden$/), true, 'SheetContent keeps overflow-hidden frame');

  const tablist = mounted.findAll((n) => n.props?.role === 'tablist', sheetContent)[0];
  assert.ok(tablist, 'Expected TabsList (详情 / 动态)');
  assert.equal(mounted.textOf(tablist).includes('详情'), true);
  assert.equal(mounted.textOf(tablist).includes('动态'), true);

  const detailsPanel = mounted.findAll(
    (n) => n.props?.role === 'tabpanel' && n.props?.['data-value'] === 'details',
    sheetContent
  )[0];
  assert.ok(detailsPanel, 'Expected details tabpanel');
  assert.equal(hasClassToken(detailsPanel, /^min-h-0$/) && hasClassToken(detailsPanel, /^flex-1$/), true, 'details tabpanel must be min-h-0 flex-1');

  const scrollBody = mounted.findAll(
    (n) => n.tag === 'div' && hasClassToken(n, /^overflow-y-auto$/) && hasClassToken(n, /^min-h-0$/),
    detailsPanel
  )[0];
  assert.ok(scrollBody, 'Expected scrollable SheetBody inside details tabpanel');

  // Negative check: EphemeralReceiptList must NOT sit directly between SheetHeader and Tabs
  const directChildren = Array.isArray(sheetContent.children) ? sheetContent.children : [];
  const receiptOutsideTabs = directChildren.some(
    (child) => child !== detailsPanel && !mounted.findAll((n) => n.props?.role === 'tablist', child).length && mounted.textOf(child).includes('临时岗位回执')
  );
  assert.equal(receiptOutsideTabs, false, 'EphemeralReceiptList must NOT sit outside Tabs/SheetBody');

  // All 12 receipts for repo+#101 must render inside the scrollable SheetBody
  const receiptItemsInBody = mounted.findAll((n) => Boolean(n.props?.['data-receipt-state']), scrollBody);
  assert.equal(receiptItemsInBody.length, 12, 'All 12 matching receipts must render inside scrollable SheetBody');
  assert.equal(mounted.textOf(scrollBody).includes('检查完成-12'), true, 'Last receipt (#12) must render inside SheetBody');
  assert.equal(mounted.textOf(scrollBody).includes('长摘要回归校验'), true, 'Long summary must render inside SheetBody');
  assert.equal(mounted.textOf(scrollBody).includes('详情正文内容'), true, 'Task body must remain inside SheetBody');

  // Long summary wraps cleanly without horizontal overflow
  const wrappedSummaries = mounted.findAll(
    (n) => n.tag === 'p' && classOf(n).includes('[overflow-wrap:anywhere]'),
    scrollBody
  );
  assert.equal(wrappedSummaries.length, 12, 'All receipt summaries must enforce [overflow-wrap:anywhere]');

  // Repo/issue filtering & secret sanitization
  const fullText = mounted.textOf();
  assert.equal(fullText.includes('SHOULD_NOT_APPEAR_OTHER_REPO'), false, 'Must filter out other repo receipts');
  assert.equal(fullText.includes('SHOULD_NOT_APPEAR_OTHER_ISSUE'), false, 'Must filter out other issue receipts');
  assertNoMiddleDotOrSecrets(fullText, 'TaskSheet multi-receipt regression');

  // Footer dispatch action remains accessible outside SheetBody
  const dispatchBtns = findButtonByLabelOrText(mounted, /派发/);
  assert.equal(dispatchBtns.length >= 1, true, 'Footer 派发... button must remain present and reachable');

  // Collapse receipts -> hides items while keeping body & dispatch reachable; re-expand restores 12 items
  const collapseTrigger = mounted.findAll(
    (n) => n.tag === 'button' && n.props?.['data-stub-trigger'] === '1' && mounted.textOf(n).includes('临时岗位回执'),
    scrollBody
  )[0];
  assert.ok(collapseTrigger, 'Expected EphemeralReceiptList collapsible trigger inside SheetBody');
  mounted.clickElement(collapseTrigger);
  assert.equal(mounted.findAll((n) => Boolean(n.props?.['data-receipt-state'])).length, 0, 'Collapsing must hide receipt rows');
  assert.equal(mounted.textOf().includes('详情正文内容'), true, 'Collapsing receipts must keep task body visible');
  assert.equal(findButtonByLabelOrText(mounted, /派发/).length >= 1, true, 'Collapsing receipts must keep footer dispatch reachable');

  const expandTrigger = mounted.findAll(
    (n) => n.tag === 'button' && n.props?.['data-stub-trigger'] === '1' && mounted.textOf(n).includes('临时岗位回执')
  )[0];
  mounted.clickElement(expandTrigger);
  assert.equal(mounted.findAll((n) => Boolean(n.props?.['data-receipt-state'])).length, 12, 'Re-expanding must restore all 12 receipt rows');

  // Switching to 动态 tab must remain functional
  const timelineTab = mounted.findAll(
    (n) => n.tag === 'button' && n.props?.role === 'tab' && n.props?.['data-value'] === 'timeline'
  )[0];
  assert.ok(timelineTab, 'Expected 动态 tab trigger');
  mounted.clickElement(timelineTab);
  const timelinePanel = mounted.findAll(
    (n) => n.props?.role === 'tabpanel' && n.props?.['data-value'] === 'timeline'
  )[0];
  assert.ok(timelinePanel, 'Switching to 动态 tab must render timeline tabpanel');
  assert.equal(mounted.textOf(timelinePanel).includes('回复到 GitHub'), true);
});
