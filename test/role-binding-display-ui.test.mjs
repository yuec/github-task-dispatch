import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildClientHeartbeatPayload } from '../src/client/control-client-state.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (relPath) => fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8');

const NODE_CENTER = 'node:center-380';
const NODE_PEER = 'node:peer-380';
const MIDDLE_DOT = '\u00b7';
const SECRET_CONV_THIS = 'conv-this-secret-11112222';
const SECRET_CONV_OTHER = 'conv-other-secret-33334444';
const SECRET_CONV_REMOTE = 'conv-remote-secret-55556666';
const SECRET_CONV_STALE = 'conv-stale-secret-77778888';

function makeSub(overrides = {}) {
  return {
    id: 'sub:worker',
    scopeKey: 'github.com|default|acme/app',
    gitHost: 'github.com',
    accountId: 'default',
    repo: 'acme/app',
    name: 'Worker',
    unit: 'Worker',
    role: 'worker',
    enabled: true,
    routeMode: 'per-role',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
    nodeId: '',
    hostId: '',
    model: 'inherit',
    fallbackModels: [],
    maxConcurrent: 1,
    poolMembers: [],
    rules: {
      itemKinds: ['issue'],
      allLabels: [],
      anyLabels: [],
      excludeLabels: [],
      wakeAgentIds: [],
      watchMentions: [],
      allowSelfWakeMarkers: true,
      respectLeases: true,
      bestOf2Enabled: false,
      bestOf2Slots: [],
    },
    ...overrides,
  };
}

function makeAgent(sub, overrides = {}) {
  const isPool = sub.routeMode === 'pool';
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
    status: sub.enabled === false ? 'disabled' : isPool || sub.routeMode !== 'per-role' || sub.windowBound ? 'idle' : 'unbound',
    busyCount: 0,
    idleCount: 1,
    readyCount: 1,
    totalMembers: isPool ? (sub.poolMembers || []).length : 1,
    memberStates: isPool
      ? (sub.poolMembers || []).map((m) => ({
          memberId: m.memberId,
          unit: m.unit,
          windowMode: m.windowMode || 'bound',
          conversationId: m.conversationId || '',
          windowBound: Boolean(m.windowBound),
          boundNodeId: m.boundNodeId || '',
          boundHostId: m.boundHostId || '',
          model: m.model || 'inherit',
          modelFamily: '',
          capabilities: [],
          maxConcurrent: m.maxConcurrent || 1,
          enabled: m.enabled !== false,
          status: m.enabled === false ? 'disabled' : m.windowBound || m.windowMode === 'ephemeral' ? 'idle' : 'unbound',
          activeTasks: [],
        }))
      : [],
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
    { nodeId: NODE_PEER, hostId: 'codex', online: true, status: 'online' },
    { nodeId: NODE_PEER, hostId: 'offline-cli', online: false, status: 'offline' },
  ];
}

function assertNoSecretOrMiddleDot(text, label) {
  assert.equal(text.includes(MIDDLE_DOT), false, `${label} must not contain U+00B7`);
  for (const secret of [SECRET_CONV_THIS, SECRET_CONV_OTHER, SECRET_CONV_REMOTE, SECRET_CONV_STALE]) {
    assert.equal(text.includes(secret), false, `${label} must not leak full conversationId ${secret}`);
  }
}

test('Issue #380 line limits and zero U+00B7 hygiene hold', () => {
  const checked = [
    ['src/ui/lib/role-binding-display.ts', 800],
    ['src/ui/lib/per-role-bind-guard.ts', 800],
    ['src/ui/components/RoleBindingBadge.tsx', 800],
    ['src/ui/components/TeamOffice.tsx', 800],
    ['src/ui/components/TeamOfficeMenu.tsx', 800],
    ['src/ui/lib/binding-status.ts', 800],
    ['src/ui/components/TeamSheet.tsx', 800],
    ['src/ui/components/RoleDetailSheet.tsx', 800],
    ['src/ui/office.css', 800],
  ];
  for (const [relPath, maxLines] of checked) {
    const src = readSrc(relPath);
    assert.ok(countFileLines(src) <= maxLines, `${relPath} exceeded ${maxLines} lines (${countFileLines(src)})`);
    assert.equal(src.includes(MIDDLE_DOT), false, `${relPath} contains forbidden U+00B7`);
  }
});

test('describeRoleBindingDisplay covers 5 window kinds, 4 host sources, pool aggregation, and edge guards', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-role-binding-unit-' });
  const ui = await harness.loadBundle({
    entryCode: `export * from '@/lib/role-binding-display';`,
  });

  const baseCtx = {
    thisWindowConvId: SECRET_CONV_THIS,
    localNodeId: NODE_CENTER,
    localHostId: 'antigravity',
    centerNodeId: NODE_CENTER,
    centerHostId: 'antigravity',
    hostRuntimes: makeHostRuntimes(),
    controlOnline: true,
    isThinClient: false,
  };

  // 1. this window + bound host
  const subThis = makeSub({
    id: 'sub:ctrl',
    name: 'Control',
    role: 'control',
    windowBound: true,
    conversationId: SECRET_CONV_THIS,
    boundNodeId: NODE_CENTER,
    boundHostId: 'antigravity',
  });
  const dThis = ui.describeRoleBindingDisplay({ sub: subThis, ...baseCtx });
  assert.deepEqual(dThis.windows, ['this']);
  assert.equal(dThis.host.source, 'bound');
  assert.equal(dThis.host.label, 'antigravity');
  assert.equal(dThis.description, '已绑本窗 | 绑定端侧 antigravity');
  assertNoSecretOrMiddleDot(dThis.description, 'this description');

  // 2. other window + bound host
  const subOther = makeSub({
    id: 'sub:plan',
    name: 'Planner',
    role: 'planner',
    windowBound: true,
    conversationId: SECRET_CONV_OTHER,
    boundNodeId: NODE_CENTER,
    boundHostId: 'codex',
  });
  const dOther = ui.describeRoleBindingDisplay({ sub: subOther, ...baseCtx });
  assert.deepEqual(dOther.windows, ['other']);
  assert.equal(dOther.host.source, 'bound');
  assert.equal(dOther.description, '已绑他窗 | 绑定端侧 codex');

  // 3. remote window (even with redacted conversationId & nodeId != host.label)
  const subRemote = makeSub({
    id: 'sub:judge',
    name: 'Judge',
    role: 'judge',
    windowBound: true,
    conversationId: '',
    boundNodeId: NODE_PEER,
    boundHostId: 'codex',
  });
  const dRemote = ui.describeRoleBindingDisplay({ sub: subRemote, ...baseCtx });
  assert.deepEqual(dRemote.windows, ['remote']);
  assert.equal(dRemote.host.source, 'bound');
  assert.equal(dRemote.host.label, 'codex');
  assert.ok(dRemote.description.startsWith('已绑远端 | 绑定端侧 codex'));

  // Remote with empty boundHostId does not duplicate nodeId
  const subRemoteNodeOnly = makeSub({
    id: 'sub:remote-node',
    windowBound: true,
    conversationId: SECRET_CONV_REMOTE,
    boundNodeId: NODE_PEER,
    boundHostId: '',
  });
  const dRemoteNodeOnly = ui.describeRoleBindingDisplay({ sub: subRemoteNodeOnly, ...baseCtx });
  assert.deepEqual(dRemoteNodeOnly.windows, ['remote']);
  assert.equal(dRemoteNodeOnly.description, `已绑远端 | 绑定端侧 ${NODE_PEER}`);
  assertNoSecretOrMiddleDot(dRemoteNodeOnly.description, 'remote node-only description');

  // 4. ephemeral with stale conversationId/windowBound must NEVER become this/other/bound
  const subEphemDefault = makeSub({
    id: 'sub:ephem-default',
    routeMode: 'ephemeral',
    windowBound: true,
    conversationId: SECRET_CONV_THIS,
    boundNodeId: NODE_CENTER,
    boundHostId: 'codex',
  });
  const dEphemDefault = ui.describeRoleBindingDisplay({ sub: subEphemDefault, ...baseCtx });
  assert.deepEqual(dEphemDefault.windows, ['ephemeral']);
  assert.equal(dEphemDefault.host.source, 'center-default');
  assert.equal(dEphemDefault.host.label, 'antigravity');
  assert.equal(dEphemDefault.description, '自动新窗 | 默认 Center（antigravity），未指定固定端侧');

  const subEphemExplicit = makeSub({
    id: 'sub:ephem-explicit',
    routeMode: 'ephemeral',
    nodeId: NODE_PEER,
    hostId: 'codex',
  });
  const dEphemExplicit = ui.describeRoleBindingDisplay({ sub: subEphemExplicit, ...baseCtx });
  assert.deepEqual(dEphemExplicit.windows, ['ephemeral']);
  assert.equal(dEphemExplicit.host.source, 'explicit');
  assert.equal(dEphemExplicit.description, '自动新窗 | 指定端侧 codex');

  // 5. unbound + explicit offline target
  const subUnboundOffline = makeSub({
    id: 'sub:unbound',
    routeMode: 'per-role',
    windowBound: false,
    conversationId: SECRET_CONV_STALE,
    nodeId: NODE_PEER,
    hostId: 'offline-cli',
  });
  const dUnboundOffline = ui.describeRoleBindingDisplay({
    sub: subUnboundOffline,
    status: 'unbound',
    ...baseCtx,
  });
  assert.deepEqual(dUnboundOffline.windows, ['unbound']);
  assert.equal(dUnboundOffline.host.source, 'explicit');
  assert.equal(dUnboundOffline.host.offline, true);
  assert.equal(dUnboundOffline.description, '待绑定窗口 | 指定端侧 offline-cli | 目标离线: offline-cli');

  // 6. pool aggregation skips disabled members & aggregates distinct window kinds
  const subPool = makeSub({
    id: 'sub:pool',
    routeMode: 'pool',
    poolMembers: [
      { memberId: 'w-1', unit: 'Worker-1', windowMode: 'bound', windowBound: true, conversationId: SECRET_CONV_THIS, boundNodeId: NODE_CENTER, boundHostId: 'antigravity', maxConcurrent: 1, enabled: true },
      { memberId: 'w-2', unit: 'Worker-2', windowMode: 'ephemeral', maxConcurrent: 1, enabled: true },
      { memberId: 'w-3', unit: 'Worker-3', windowMode: 'bound', windowBound: true, conversationId: SECRET_CONV_OTHER, boundNodeId: NODE_PEER, boundHostId: 'codex', maxConcurrent: 1, enabled: false },
    ],
  });
  const dPool = ui.describeRoleBindingDisplay({ sub: subPool, ...baseCtx });
  assert.deepEqual(dPool.windows, ['this', 'ephemeral']);
  assert.equal(dPool.host.source, 'none');
  assert.equal(dPool.description.includes('Worker-3'), false);

  // 7. bindingWindowTitle & formatBoundWindowLabel never expose full conversationId (leaking title or <=8 char ID)
  assert.equal(ui.bindingWindowTitle('', {}), '固定窗口（远端节点）');
  assert.equal(ui.bindingWindowTitle(SECRET_CONV_THIS, { [SECRET_CONV_THIS]: `Title ${SECRET_CONV_THIS}` }), SECRET_CONV_THIS.slice(0, 8));
  assert.equal(ui.bindingWindowTitle(SECRET_CONV_THIS, { [SECRET_CONV_THIS]: 'Control Main' }), 'Control Main');
  assert.equal(ui.bindingWindowTitle('cid-123', {}), '固定窗口');
  assert.equal(ui.bindingWindowTitle('cid-123', { 'cid-123': 'Title cid-123' }), '固定窗口');
  assert.equal(ui.bindingWindowTitle('cid-123', { 'cid-123': 'Short Window' }), 'Short Window');

  assert.equal(ui.formatBoundWindowLabel('synthetic-conv-1234567890', { 'synthetic-conv-1234567890': 'Planner synthetic-conv-1234567890' }), '窗口 syntheti');
  assert.equal(ui.formatBoundWindowLabel('cid-123', {}), '固定窗口');
  assert.equal(ui.formatBoundWindowLabel('cid-123', { 'cid-123': 'Planner Main' }), 'Planner Main');
  assert.equal(ui.formatBoundWindowLabel(SECRET_CONV_THIS, { [SECRET_CONV_THIS]: 'Control Main' }, 'paren'), 'Control Main (conv-thi)');
  assert.equal(ui.formatBoundWindowLabel(SECRET_CONV_THIS, { [SECRET_CONV_THIS]: 'Control Main' }, 'pipe'), 'Control Main | 窗口 conv-thi');
});

test('TeamOffice, TeamSheet, and RoleDetailSheet render consistent dual-axis semantics without regressions', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-role-binding-views-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { TeamOffice } from '@/components/TeamOffice';
      export { TeamSheet } from '@/components/TeamSheet';
      export { RoleDetailSheet } from '@/components/RoleDetailSheet';
    `,
  });

  const subs = [
    makeSub({
      id: 'sub:ctrl',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      windowBound: true,
      conversationId: SECRET_CONV_THIS,
      boundNodeId: NODE_CENTER,
      boundHostId: 'antigravity',
    }),
    makeSub({
      id: 'sub:plan',
      name: 'Planner',
      unit: 'Planner',
      role: 'planner',
      windowBound: true,
      conversationId: SECRET_CONV_OTHER,
      boundNodeId: NODE_CENTER,
      boundHostId: 'codex',
    }),
    makeSub({
      id: 'sub:judge',
      name: 'Judge',
      unit: 'Judge',
      role: 'judge',
      windowBound: true,
      conversationId: SECRET_CONV_REMOTE,
      boundNodeId: NODE_PEER,
      boundHostId: 'codex',
    }),
    makeSub({
      id: 'sub:sensor',
      name: 'Sensor',
      unit: 'Sensor',
      role: 'sensor',
      routeMode: 'ephemeral',
      nodeId: NODE_PEER,
      hostId: 'offline-cli',
    }),
    makeSub({
      id: 'sub:pool',
      name: 'WorkerPool',
      unit: 'WorkerPool',
      role: 'worker',
      routeMode: 'pool',
      poolMembers: [
        { memberId: 'w-ephem', unit: 'Worker-Ephem', windowMode: 'ephemeral', windowBound: true, conversationId: SECRET_CONV_THIS, maxConcurrent: 1, enabled: true },
        { memberId: 'w-unbound', unit: 'Worker-Unbound', windowMode: 'bound', windowBound: false, nodeId: NODE_CENTER, hostId: 'codex', maxConcurrent: 1, enabled: true },
        { memberId: 'w-offline', unit: 'Worker-Offline', windowMode: 'ephemeral', nodeId: NODE_PEER, hostId: 'offline-cli', maxConcurrent: 1, enabled: true },
        { memberId: 'w-disabled', unit: 'Worker-Disabled', windowMode: 'bound', windowBound: false, maxConcurrent: 1, enabled: false },
      ],
    }),
  ];

  const agents = subs.map((s) => makeAgent(s));
  const subMap = new Map(subs.map((s) => [s.id, s]));
  const hostRuntimes = makeHostRuntimes();
  const pendingRebinds = [
    {
      subscriptionId: 'sub:plan',
      memberId: '',
      scopeKey: 'github.com|default|acme/app',
      targetNodeId: NODE_PEER,
      targetHostId: 'codex',
      targetConversationId: '',
      windowMode: 'bound',
      requestedAtMs: 1_700_000_000_000,
      revision: 1,
      reason: 'busy',
    },
  ];
  const titles = {
    [SECRET_CONV_THIS]: 'Control Main',
    [SECRET_CONV_OTHER]: 'Planner Codex',
    [SECRET_CONV_REMOTE]: 'Remote Judge',
  };

  // 1. TeamOffice
  const officeMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents,
      blocked: new Set(),
      subscriptions: subMap,
      channelAccountAvatars: {},
      hostRuntimes,
      pendingRebinds,
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      localNodeId: NODE_CENTER,
      localHostId: 'antigravity',
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      controlOnline: true,
      isThinClient: false,
      conversationTitles: titles,
      onInspect: () => {},
      onQueue: () => {},
      onOpenRoleDetail: () => {},
      onOpenBindDialog: () => {},
    }
  );

  // Check all 7 desks (>6 requires clicking showAll)
  const expandBtn = officeMounted.findAll((el) => el.tag === 'button' && officeMounted.textOf(el).includes('再看'))[0];
  assert.ok(expandBtn, 'Expected expand button when desks > 6');
  officeMounted.clickElement(expandBtn);

  const deskById = (id) =>
    officeMounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === id)[0];

  const ctrlDesk = deskById('sub:ctrl');
  const planDesk = deskById('sub:plan');
  const judgeDesk = deskById('sub:judge');
  const ephemDesk = deskById('w-ephem');
  const unboundDesk = deskById('w-unbound');
  const offlineDesk = deskById('w-offline');
  const disabledDesk = deskById('w-disabled');

  assert.equal(ctrlDesk.props['data-this-window'], 'true');
  assert.ok(officeMounted.findAll((el) => el.props?.['data-window-binding'] === 'this', ctrlDesk).length === 1);
  assert.ok(officeMounted.findAll((el) => el.props?.['data-host-source'] === 'bound', ctrlDesk).length === 1);

  assert.equal(planDesk.props['data-this-window'], undefined);
  assert.ok(officeMounted.findAll((el) => el.props?.['data-window-binding'] === 'other', planDesk).length === 1);
  assert.ok(officeMounted.findAll((el) => el.props?.['data-pending-rebind'] === '待生效 -> codex', planDesk).length === 1);

  assert.ok(officeMounted.findAll((el) => el.props?.['data-window-binding'] === 'remote', judgeDesk).length === 1);
  assert.ok(officeMounted.findAll((el) => el.props?.['data-host-source'] === 'bound', judgeDesk).length === 1);

  // Ephemeral negative checks: must NOT mark this-window or other, and default Center must use border-dashed
  assert.equal(ephemDesk.props['data-this-window'], undefined);
  assert.ok(officeMounted.findAll((el) => el.props?.['data-window-binding'] === 'ephemeral', ephemDesk).length === 1);
  assert.equal(officeMounted.findAll((el) => el.props?.['data-window-binding'] === 'this' || el.props?.['data-window-binding'] === 'other', ephemDesk).length, 0);
  const ephemHost = officeMounted.findAll((el) => el.props?.['data-host-source'] === 'center-default', ephemDesk)[0];
  assert.ok(ephemHost && String(ephemHost.props.className).includes('border-dashed'), 'center-default host must use border-dashed');

  // Bound & explicit hosts must NOT have border-dashed
  const unboundHost = officeMounted.findAll((el) => el.props?.['data-host-source'] === 'explicit', unboundDesk)[0];
  assert.ok(unboundHost && !String(unboundHost.props.className).includes('border-dashed'), 'explicit host must be solid');
  assert.equal(officeMounted.textOf(unboundDesk).match(/待绑定/g)?.length, 1, 'unbound desk must not repeat 待绑定');

  // Offline host preserves data-target-host and data-target-offline
  const offlineHost = officeMounted.findAll((el) => el.props?.['data-target-host'] === 'offline-cli', offlineDesk)[0];
  assert.equal(offlineHost?.props['data-target-offline'], 'true');

  // Disabled desk preserves 已停用
  assert.ok(officeMounted.textOf(disabledDesk).includes('已停用'));

  // Ordering inside nameplate: window tag precedes runtime status, and responsive @container/plate is present
  const ctrlPlate = officeMounted.findAll((el) => String(el.props?.className || '').includes('@container/plate'), ctrlDesk)[0];
  assert.ok(ctrlPlate, 'Nameplate must declare @container/plate for narrow-card responsiveness');
  const ctrlStateText = officeMounted.textOf(officeMounted.findAll((el) => String(el.props?.className || '').includes('gtd-office-state'), ctrlDesk)[0]);
  assert.ok(ctrlStateText.indexOf('本窗') < ctrlStateText.indexOf('空闲'), `Expected 本窗 before 空闲, got "${ctrlStateText}"`);

  assertNoSecretOrMiddleDot(officeMounted.textOf(), 'TeamOffice text');
  for (const d of [ctrlDesk, planDesk, judgeDesk, ephemDesk, unboundDesk, offlineDesk, disabledDesk]) {
    assertNoSecretOrMiddleDot(String(d.props['aria-label'] || ''), 'TeamOffice aria-label');
  }
  officeMounted.unmount();

  // 2. TeamSheet
  const teamMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamSheet, p)),
    {
      open: true,
      onOpenChange: () => {},
      subscriptions: subs,
      bindingWait: null,
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      thisWindowHasRole: true,
      conversationTitles: titles,
      hostRuntimes,
      pendingRebinds,
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      localNodeId: NODE_CENTER,
      localHostId: 'antigravity',
      controlOnline: true,
      isThinClient: false,
      onBindThisWindow: () => {},
      onOpenBindDialog: () => {},
      onOpenRoleDetail: () => {},
      onOpenCreateCustom: () => {},
    }
  );
  const teamText = teamMounted.textOf();
  for (const tag of ['this', 'other', 'remote', 'ephemeral', 'unbound']) {
    assert.ok(teamMounted.findAll((el) => el.props?.['data-window-binding'] === tag).length >= 1, `TeamSheet missing ${tag} window tag`);
  }
  assert.ok(teamMounted.findAll((el) => el.props?.['data-host-source'] === 'bound').length >= 1);
  assert.ok(teamMounted.findAll((el) => el.props?.['data-target-offline'] === 'true').length >= 1);
  assertNoSecretOrMiddleDot(teamText, 'TeamSheet');
  teamMounted.unmount();

  // 3. RoleDetailSheet on WorkerPool
  const detailMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleDetailSheet, p)),
    {
      sub: subs[4],
      repos: ['acme/app'],
      occupancies: [],
      conversationTitles: titles,
      bindingWait: null,
      hostInfo: { id: 'antigravity', name: 'Antigravity' },
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      localNodeId: NODE_CENTER,
      controlOnline: true,
      isThinClient: false,
      hostRuntimes,
      pendingRebinds: [],
      thisWindowConvId: SECRET_CONV_THIS,
      activeTab: 'overview',
      onTabChange: () => {},
      onClose: () => {},
      onOpenBindDialog: () => {},
      onUnbind: () => {},
      onOpenHumanChannel: () => {},
      onSaveSub: async () => {},
      onDeleteSub: async () => {},
    }
  );
  const detailText = detailMounted.textOf();
  assert.ok(detailMounted.findAll((el) => el.props?.['data-window-binding'] === 'ephemeral').length >= 1);
  assert.ok(detailMounted.findAll((el) => el.props?.['data-window-binding'] === 'unbound').length >= 1);
  assert.ok(detailMounted.findAll((el) => el.props?.['data-host-source'] === 'center-default').length >= 1);
  assert.ok(detailMounted.findAll((el) => el.props?.['data-host-source'] === 'explicit').length >= 1);
  assert.ok(detailText.includes('已停用'), 'RoleDetailSheet must mark disabled pool member as 已停用');
  assertNoSecretOrMiddleDot(detailText, 'RoleDetailSheet');
  detailMounted.unmount();
});

function assertNoFullIdAnywhere(mounted, fullId, label) {
  const visible = mounted.textOf();
  assert.equal(visible.includes(fullId), false, `${label} visible text leaked full conversationId "${fullId}": ${visible}`);
  assert.equal(visible.includes(MIDDLE_DOT), false, `${label} must not contain U+00B7`);
  const allNodes = mounted.findAll(() => true);
  for (const node of allNodes) {
    for (const attr of ['aria-label', 'aria-description', 'title']) {
      const val = node.props?.[attr];
      if (typeof val === 'string') {
        assert.equal(val.includes(fullId), false, `${label} ${attr} leaked full conversationId "${fullId}": ${val}`);
        assert.equal(val.includes(MIDDLE_DOT), false, `${label} ${attr} must not contain U+00B7`);
      }
    }
  }
}

test('Issue #380 regression: fixed per-role RoleDetailSheet and TeamOffice/DeskMoreMenu redact titles containing full ID and short IDs <= 8 chars', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-role-binding-redact-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { TeamOffice } from '@/components/TeamOffice';
      export { RoleDetailSheet } from '@/components/RoleDetailSheet';
    `,
  });

  const LEAK_CONV_ID = 'synthetic-conv-1234567890';
  const SHORT_CONV_ID = 'cid-123';
  const SHORT_NAMED_ID = 'cid-456';
  const THIS_LEAK_ID = 'this-conv-9876543210';

  const makePerRoleProps = (sub, titles, thisWindowConvId = 'conv-other-host-window') => ({
    sub,
    repos: ['acme/app'],
    occupancies: [],
    conversationTitles: titles,
    bindingWait: null,
    hostInfo: { id: 'antigravity', name: 'Antigravity' },
    centerNodeId: NODE_CENTER,
    centerHostId: 'antigravity',
    localNodeId: NODE_CENTER,
    controlOnline: true,
    isThinClient: false,
    hostRuntimes: makeHostRuntimes(),
    pendingRebinds: [],
    thisWindowConvId,
    activeTab: 'overview',
    onTabChange: () => {},
    onClose: () => {},
    onOpenBindDialog: () => {},
    onUnbind: async () => {},
    onOpenHumanChannel: () => {},
    onSaveSub: async () => {},
    onDeleteSub: async () => {},
  });

  // 1. RoleDetailSheet on fixed per-role with title containing full conversationId
  const leakSub = makeSub({
    id: 'sub:plan-leak',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    routeMode: 'per-role',
    windowBound: true,
    conversationId: LEAK_CONV_ID,
    boundNodeId: NODE_CENTER,
    boundHostId: 'codex',
  });
  const leakTitles = { [LEAK_CONV_ID]: `Planner ${LEAK_CONV_ID}` };

  const detailLeak = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleDetailSheet, p)),
    makePerRoleProps(leakSub, leakTitles)
  );
  const leakText = detailLeak.textOf();
  assert.match(leakText, /已绑定至 codex \| 窗口 syntheti，请先手动解绑/);
  assert.ok(leakText.includes('syntheti'));
  assertNoFullIdAnywhere(detailLeak, LEAK_CONV_ID, 'RoleDetailSheet(leaking-title)');

  // Unbind protection & dialog stay intact without leaking
  const replaceLeakBtn = detailLeak.findAll((el) => el.tag === 'button' && /^(绑定|更换)$/.test(detailLeak.textOf(el)))[0];
  assert.equal(Boolean(replaceLeakBtn?.props?.disabled), true, 'Bound per-role replace button must stay disabled');
  const unbindLeakBtn = detailLeak.findAll((el) => el.tag === 'button' && /^解除$/.test(detailLeak.textOf(el)))[0];
  assert.ok(unbindLeakBtn, 'Expected unbind button in RoleDetailSheet');
  detailLeak.clickElement(unbindLeakBtn);
  assertNoFullIdAnywhere(detailLeak, LEAK_CONV_ID, 'RoleDetailSheet(leaking-title-unbind-dialog)');
  assert.ok(detailLeak.textOf().includes('codex | 窗口 syntheti'));
  detailLeak.unmount();

  // 2. RoleDetailSheet on fixed per-role with short ID (<= 8 chars) and NO title
  const shortSub = makeSub({
    id: 'sub:plan-short',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    routeMode: 'per-role',
    windowBound: true,
    conversationId: SHORT_CONV_ID,
    boundNodeId: NODE_CENTER,
    boundHostId: 'codex',
  });
  const detailShort = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleDetailSheet, p)),
    makePerRoleProps(shortSub, {})
  );
  const shortText = detailShort.textOf();
  assert.match(shortText, /已绑定至 codex \| 固定窗口，请先手动解绑/);
  assertNoFullIdAnywhere(detailShort, SHORT_CONV_ID, 'RoleDetailSheet(short-id-no-title)');

  const replaceShortBtn = detailShort.findAll((el) => el.tag === 'button' && /^(绑定|更换)$/.test(detailShort.textOf(el)))[0];
  assert.equal(Boolean(replaceShortBtn?.props?.disabled), true);
  detailShort.clickElement(detailShort.findAll((el) => el.tag === 'button' && /^解除$/.test(detailShort.textOf(el)))[0]);
  assertNoFullIdAnywhere(detailShort, SHORT_CONV_ID, 'RoleDetailSheet(short-id-unbind-dialog)');
  assert.ok(detailShort.textOf().includes('codex | 固定窗口'));
  detailShort.unmount();

  // 3. RoleDetailSheet on fixed per-role with short ID (<= 8 chars) and normal title preserves normal title
  const shortNamedSub = makeSub({
    ...shortSub,
    id: 'sub:plan-short-named',
    conversationId: SHORT_NAMED_ID,
  });
  const detailShortNamed = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleDetailSheet, p)),
    makePerRoleProps(shortNamedSub, { [SHORT_NAMED_ID]: 'Planner Main' })
  );
  assert.match(detailShortNamed.textOf(), /已绑定至 codex \| Planner Main，请先手动解绑/);
  assertNoFullIdAnywhere(detailShortNamed, SHORT_NAMED_ID, 'RoleDetailSheet(short-id-normal-title)');
  detailShortNamed.unmount();

  // 4. TeamOffice + DeskMoreMenu covering !isThisWindow (leaking title & short ID) AND isThisWindow (leaking title & short ID)
  const ctrlThisLeak = makeSub({
    id: 'sub:ctrl-this-leak',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    routeMode: 'per-role',
    windowBound: true,
    conversationId: THIS_LEAK_ID,
    boundNodeId: NODE_CENTER,
    boundHostId: 'antigravity',
  });
  const judgeShort = makeSub({
    id: 'sub:judge-short',
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    routeMode: 'per-role',
    windowBound: true,
    conversationId: SHORT_CONV_ID,
    boundNodeId: NODE_CENTER,
    boundHostId: 'codex',
  });

  const officeMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: [ctrlThisLeak, leakSub, judgeShort].map((s) => makeAgent(s)),
      blocked: new Set(),
      subscriptions: new Map([
        [ctrlThisLeak.id, ctrlThisLeak],
        [leakSub.id, leakSub],
        [judgeShort.id, judgeShort],
      ]),
      channelAccountAvatars: {},
      hostRuntimes: makeHostRuntimes(),
      pendingRebinds: [],
      thisWindow: { convId: THIS_LEAK_ID, source: 'host', identifiedAt: 1 },
      localNodeId: NODE_CENTER,
      localHostId: 'antigravity',
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      controlOnline: true,
      isThinClient: false,
      conversationTitles: {
        ...leakTitles,
        [THIS_LEAK_ID]: `Control ${THIS_LEAK_ID}`,
      },
      onInspect: () => {},
      onQueue: () => {},
      onOpenRoleDetail: () => {},
      onOpenBindDialog: () => {},
      onUnbind: async () => {},
    }
  );

  // Open each station's menu trigger and inspect rendered menu + aria-labels
  for (const roleName of ['Control', 'Planner', 'Judge']) {
    const trigger = officeMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === `${roleName} 操作菜单`
    )[0];
    assert.ok(trigger, `Expected DeskMoreMenu trigger for ${roleName}`);
    officeMounted.clickElement(trigger);
  }

  const officeText = officeMounted.textOf();
  assert.match(officeText, /窗口 this-con/);
  assert.match(officeText, /已绑定至 codex \| 窗口 syntheti，请先解绑/);
  assert.match(officeText, /已绑定至 codex \| 固定窗口，请先解绑/);
  assertNoFullIdAnywhere(officeMounted, THIS_LEAK_ID, 'TeamOffice(this-window-leaking-title)');
  assertNoFullIdAnywhere(officeMounted, LEAK_CONV_ID, 'TeamOffice(other-window-leaking-title)');
  assertNoFullIdAnywhere(officeMounted, SHORT_CONV_ID, 'TeamOffice(other-window-short-id)');

  // Clicking unbind in TeamOffice menu opens UnbindConfirmAlertDialog without leaking IDs
  const unbindMenuBtns = officeMounted.findAll((el) => el.tag === 'button' && /^解除绑定$/.test(officeMounted.textOf(el)));
  assert.equal(unbindMenuBtns.length, 2, 'Both bound other-window stations must expose 解除绑定');
  officeMounted.clickElement(unbindMenuBtns[0]);
  assertNoFullIdAnywhere(officeMounted, LEAK_CONV_ID, 'TeamOffice(unbind-dialog-leaking-title)');
  officeMounted.unmount();

  // 5. TeamOffice isThisWindow with short ID <= 8 and no title
  const ctrlThisShort = makeSub({
    ...ctrlThisLeak,
    id: 'sub:ctrl-this-short',
    conversationId: SHORT_CONV_ID,
  });
  const officeShortThis = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: [makeAgent(ctrlThisShort)],
      blocked: new Set(),
      subscriptions: new Map([[ctrlThisShort.id, ctrlThisShort]]),
      channelAccountAvatars: {},
      hostRuntimes: makeHostRuntimes(),
      pendingRebinds: [],
      thisWindow: { convId: SHORT_CONV_ID, source: 'host', identifiedAt: 1 },
      localNodeId: NODE_CENTER,
      localHostId: 'antigravity',
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      controlOnline: true,
      isThinClient: false,
      conversationTitles: {},
      onInspect: () => {},
      onQueue: () => {},
      onOpenRoleDetail: () => {},
      onOpenBindDialog: () => {},
      onUnbind: async () => {},
    }
  );
  const ctrlTrigger = officeShortThis.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === 'Control 操作菜单'
  )[0];
  officeShortThis.clickElement(ctrlTrigger);
  assert.ok(officeShortThis.textOf().includes('固定窗口'));
  assertNoFullIdAnywhere(officeShortThis, SHORT_CONV_ID, 'TeamOffice(this-window-short-id)');
  officeShortThis.unmount();
});

test('Issue #403 3-state host availability UI: bound offline desk greyed with heartbeat hint, runtime_unavailable kept full-color with CLI warning, mixed vs all-offline pool', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-host-avail-403-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { TeamOffice } from '@/components/TeamOffice';
      export { TeamSheet } from '@/components/TeamSheet';
      export { RoleDetailSheet } from '@/components/RoleDetailSheet';
      export { describeRoleBindingDisplay, resolveRoleHostAvailability } from '@/lib/role-binding-display';
    `,
  });

  const nowMs = Date.now();
  const hostRuntimes = [
    { nodeId: NODE_CENTER, hostId: 'antigravity', online: true, status: 'online', runtimeAvailable: true, lastHeartbeatAt: nowMs - 5_000 },
    { nodeId: NODE_CENTER, hostId: 'codex', online: true, status: 'online', runtimeAvailable: false, lastHeartbeatAt: nowMs - 10_000 },
    { nodeId: NODE_PEER, hostId: 'codex', online: false, status: 'offline', runtimeAvailable: false, lastHeartbeatAt: nowMs - 185_000 },
  ];

  // AC-1: bound Judge on offline remote codex with empty sub.nodeId/sub.hostId
  const boundOfflineJudge = makeSub({
    id: 'sub:judge-403',
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    routeMode: 'per-role',
    windowBound: true,
    conversationId: SECRET_CONV_REMOTE,
    boundNodeId: NODE_PEER,
    boundHostId: 'codex',
    nodeId: '',
    hostId: '',
  });
  // AC-2: Planner on online Center codex with runtimeAvailable === false
  const cliUnavailablePlanner = makeSub({
    id: 'sub:plan-403',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    routeMode: 'per-role',
    windowBound: true,
    conversationId: SECRET_CONV_OTHER,
    boundNodeId: NODE_CENTER,
    boundHostId: 'codex',
  });
  // AC-3: Control on online Center with empty hostRuntimes check handled separately; here online antigravity
  const onlineControl = makeSub({
    id: 'sub:ctrl-403',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    routeMode: 'per-role',
    windowBound: true,
    conversationId: SECRET_CONV_THIS,
    boundNodeId: NODE_CENTER,
    boundHostId: 'antigravity',
  });
  // AC-4: Mixed pool (one offline bound remote, one online ephemeral)
  const mixedPool = makeSub({
    id: 'sub:pool-403',
    name: 'WorkerPool',
    unit: 'WorkerPool',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [
      { memberId: 'w-off', unit: 'Worker-Off', windowMode: 'bound', windowBound: true, conversationId: SECRET_CONV_REMOTE, boundNodeId: NODE_PEER, boundHostId: 'codex', maxConcurrent: 1, enabled: true },
      { memberId: 'w-on', unit: 'Worker-On', windowMode: 'ephemeral', windowBound: false, maxConcurrent: 1, enabled: true },
    ],
  });

  const baseCtx = {
    thisWindowConvId: SECRET_CONV_THIS,
    localNodeId: NODE_CENTER,
    localHostId: 'antigravity',
    centerNodeId: NODE_CENTER,
    centerHostId: 'antigravity',
    hostRuntimes,
    controlOnline: true,
    isThinClient: false,
  };

  // Unit checks for 3-state availability & mixed pool
  const judgeAvail = ui.resolveRoleHostAvailability({ sub: boundOfflineJudge, ...baseCtx });
  assert.equal(judgeAvail.state, 'offline');
  assert.equal(judgeAvail.offline, true);
  assert.ok(judgeAvail.lastHeartbeatAt > 0);

  const planAvail = ui.resolveRoleHostAvailability({ sub: cliUnavailablePlanner, ...baseCtx });
  assert.equal(planAvail.state, 'runtime_unavailable');
  assert.equal(planAvail.offline, false);
  assert.equal(planAvail.runtimeUnavailable, true);

  const mixedParentDisplay = ui.describeRoleBindingDisplay({ sub: mixedPool, ...baseCtx });
  assert.equal(mixedParentDisplay.host.offline, false, 'Mixed pool parent must stay non-offline');

  // TeamOffice renders all three states distinctly
  const subs = [onlineControl, cliUnavailablePlanner, boundOfflineJudge, mixedPool];
  const officeMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: subs.map((s) => makeAgent(s)),
      blocked: new Set(),
      subscriptions: new Map(subs.map((s) => [s.id, s])),
      channelAccountAvatars: {},
      hostRuntimes,
      pendingRebinds: [],
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      localNodeId: NODE_CENTER,
      localHostId: 'antigravity',
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      controlOnline: true,
      isThinClient: false,
      conversationTitles: {},
      onInspect: () => {},
      onQueue: () => {},
      onOpenRoleDetail: () => {},
      onOpenBindDialog: () => {},
    }
  );
  t.after(() => officeMounted.unmount());

  const deskById = (id) =>
    officeMounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === id)[0];

  const ctrlDesk = deskById('sub:ctrl-403');
  const planDesk = deskById('sub:plan-403');
  const judgeDesk = deskById('sub:judge-403');
  const workerOffDesk = deskById('w-off');
  const workerOnDesk = deskById('w-on');

  assert.equal(ctrlDesk.props['data-host-offline'], undefined);
  assert.equal(ctrlDesk.props['data-host-availability'], 'online');

  assert.equal(planDesk.props['data-host-offline'], undefined, 'runtime_unavailable must NOT be greyed out as offline');
  assert.equal(planDesk.props['data-host-availability'], 'runtime_unavailable');
  assert.ok(officeMounted.textOf(planDesk).includes('CLI 不可用'));
  assert.ok(String(planDesk.props['aria-label']).includes('CLI 不可用'));

  assert.equal(judgeDesk.props['data-host-offline'], 'true');
  assert.equal(judgeDesk.props['data-host-availability'], 'offline');
  assert.equal(Boolean(judgeDesk.props.disabled), false, 'Offline desk must remain clickable');
  assert.ok(officeMounted.textOf(judgeDesk).includes('离线'));
  assert.ok(officeMounted.textOf(judgeDesk).includes('codex'), 'Offline desk pill must preserve visible host label');
  assert.equal(officeMounted.textOf(judgeDesk).includes('目标离线'), false, 'Offline desk pill must NOT collapse host label to bare 目标离线');
  const judgeOfflineBadge = officeMounted.findAll((el) => el.props?.['data-target-offline'] === 'true', judgeDesk)[0];
  assert.ok(judgeOfflineBadge && officeMounted.textOf(judgeOfflineBadge) === 'codex');
  assert.ok(String(judgeDesk.props['aria-label']).includes('目标离线: codex'));
  assert.match(String(judgeDesk.props['aria-label']), /最近心跳 \d+[smhd]前 \| 请打开对应端侧插件/);

  assert.equal(workerOffDesk.props['data-host-offline'], 'true');
  const workerOffBadge = officeMounted.findAll((el) => el.props?.['data-target-offline'] === 'true', workerOffDesk)[0];
  assert.ok(workerOffBadge && officeMounted.textOf(workerOffBadge) === 'codex');
  assert.ok(String(workerOffDesk.props['aria-label']).includes('目标离线: codex'));
  assert.equal(workerOnDesk.props['data-host-offline'], undefined);
  assertNoFullIdAnywhere(officeMounted, SECRET_CONV_REMOTE, 'TeamOffice-403');
  officeMounted.unmount();

  // TeamSheet & RoleDetailSheet surface 3-state badges consistently without leaking full conversationId
  const teamMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamSheet, p)),
    {
      open: true,
      onOpenChange: () => {},
      subscriptions: subs,
      bindingWait: null,
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      thisWindowHasRole: true,
      conversationTitles: {},
      hostRuntimes,
      pendingRebinds: [],
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      localNodeId: NODE_CENTER,
      localHostId: 'antigravity',
      controlOnline: true,
      isThinClient: false,
      onBindThisWindow: () => {},
      onOpenBindDialog: () => {},
      onOpenRoleDetail: () => {},
      onOpenCreateCustom: () => {},
    }
  );
  t.after(() => teamMounted.unmount());
  const teamText = teamMounted.textOf();
  assert.ok(teamText.includes('目标离线: codex'));
  assert.ok(teamText.includes('CLI 不可用: codex'));
  assert.equal(teamText.includes('目标离线: antigravity'), false);
  assertNoFullIdAnywhere(teamMounted, SECRET_CONV_REMOTE, 'TeamSheet-403');
  teamMounted.unmount();

  const detailMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleDetailSheet, p)),
    {
      sub: mixedPool,
      repos: ['acme/app'],
      occupancies: [],
      conversationTitles: {},
      bindingWait: null,
      hostInfo: { id: 'antigravity', name: 'Antigravity' },
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      localNodeId: NODE_CENTER,
      controlOnline: true,
      isThinClient: false,
      hostRuntimes,
      pendingRebinds: [],
      thisWindowConvId: SECRET_CONV_THIS,
      activeTab: 'overview',
      onTabChange: () => {},
      onClose: () => {},
      onOpenBindDialog: () => {},
      onUnbind: () => {},
      onOpenHumanChannel: () => {},
      onSaveSub: async () => {},
      onDeleteSub: async () => {},
    }
  );
  t.after(() => detailMounted.unmount());
  const detailText = detailMounted.textOf();
  assert.ok(detailText.includes('目标离线: codex'), 'RoleDetailSheet must mark offline pool member');
  assert.ok(detailText.includes('antigravity'), 'RoleDetailSheet must keep online pool member');
  assertNoFullIdAnywhere(detailMounted, SECRET_CONV_REMOTE, 'RoleDetailSheet-403');
  detailMounted.unmount();

  // AC-4 boundary: aggregate pool desk with all enabled members offline on heterogeneous hosts
  const allOfflinePool = makeSub({
    id: 'sub:pool-all-off-403',
    name: 'AllOffPool',
    unit: 'AllOffPool',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [
      { memberId: 'm1', unit: 'W1', windowMode: 'bound', windowBound: true, conversationId: SECRET_CONV_REMOTE, boundNodeId: NODE_PEER, boundHostId: 'codex', maxConcurrent: 1, enabled: true },
      { memberId: 'm2', unit: 'W2', windowMode: 'bound', windowBound: true, conversationId: SECRET_CONV_OTHER, boundNodeId: 'node:missing', boundHostId: 'other-cli', maxConcurrent: 1, enabled: true },
    ],
  });
  const aggAgent = { ...makeAgent(allOfflinePool), memberStates: [] };
  const aggOffice = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: [aggAgent],
      blocked: new Set(),
      subscriptions: new Map([[allOfflinePool.id, allOfflinePool]]),
      channelAccountAvatars: {},
      hostRuntimes,
      pendingRebinds: [],
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      localNodeId: NODE_CENTER,
      localHostId: 'antigravity',
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      controlOnline: true,
      isThinClient: false,
      conversationTitles: {},
      onInspect: () => {},
      onQueue: () => {},
      onOpenRoleDetail: () => {},
      onOpenBindDialog: () => {},
    }
  );
  t.after(() => aggOffice.unmount());
  const aggDesk = aggOffice.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === allOfflinePool.id)[0];
  assert.equal(aggDesk.props['data-host-offline'], 'true');
  assert.ok(aggOffice.textOf(aggDesk).includes('离线'));
  assert.ok(aggOffice.textOf(aggDesk).includes('目标离线'));
  assert.equal(aggOffice.textOf(aggDesk).includes('codex'), false, 'Heterogeneous offline pool must NOT fabricate single host label');
  assert.equal(aggOffice.textOf(aggDesk).includes('other-cli'), false, 'Heterogeneous offline pool must NOT fabricate single host label');
  aggOffice.unmount();

  // AC-4 + r2: homogeneous all-offline pool preserves common host label in amber pill and 目标离线: codex in Tooltip/aria-label
  const sameHostOfflinePool = makeSub({
    id: 'sub:pool-same-off-403',
    name: 'SameOffPool',
    unit: 'SameOffPool',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [
      { memberId: 'sm1', unit: 'SW1', windowMode: 'bound', windowBound: true, conversationId: SECRET_CONV_REMOTE, boundNodeId: NODE_PEER, boundHostId: 'codex', maxConcurrent: 1, enabled: true },
      { memberId: 'sm2', unit: 'SW2', windowMode: 'bound', windowBound: true, conversationId: SECRET_CONV_OTHER, boundNodeId: 'node:peer-other-off', boundHostId: 'codex', maxConcurrent: 1, enabled: true },
    ],
  });
  const sameAggAgent = { ...makeAgent(sameHostOfflinePool), memberStates: [] };
  const sameAggOffice = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: [sameAggAgent],
      blocked: new Set(),
      subscriptions: new Map([[sameHostOfflinePool.id, sameHostOfflinePool]]),
      channelAccountAvatars: {},
      hostRuntimes,
      pendingRebinds: [],
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      localNodeId: NODE_CENTER,
      localHostId: 'antigravity',
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      controlOnline: true,
      isThinClient: false,
      conversationTitles: {},
      onInspect: () => {},
      onQueue: () => {},
      onOpenRoleDetail: () => {},
      onOpenBindDialog: () => {},
    }
  );
  t.after(() => sameAggOffice.unmount());
  const sameAggDesk = sameAggOffice.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === sameHostOfflinePool.id)[0];
  assert.equal(sameAggDesk.props['data-host-offline'], 'true');
  assert.ok(sameAggOffice.textOf(sameAggDesk).includes('离线'));
  assert.equal(sameAggOffice.textOf(sameAggDesk).includes('目标离线'), false, 'Homogeneous offline pool pill must display codex instead of 目标离线');
  const sameAggBadge = sameAggOffice.findAll((el) => el.props?.['data-target-offline'] === 'true', sameAggDesk)[0];
  assert.ok(sameAggBadge && sameAggOffice.textOf(sameAggBadge) === 'codex');
  assert.ok(String(sameAggDesk.props['aria-label']).includes('目标离线: codex'));
  sameAggOffice.unmount();
});

test('Issue #403 AC-2 real DB heartbeat projection: runtime_unavailable vs TTL boundary vs explicit offline & recovery across explicit/bound/Center/readiness', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-host-avail-db-403-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { TeamOffice } from '@/components/TeamOffice';
      export { TeamSheet } from '@/components/TeamSheet';
      export { RoleDetailSheet } from '@/components/RoleDetailSheet';
      export { describeRoleBindingDisplay, resolveHostAvailability, resolveRoleHostAvailability } from '@/lib/role-binding-display';
      export { getRoleReadiness, isTargetHostOffline } from '@/lib/binding-status';
    `,
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-db-403-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const db = new DispatchDb(path.join(tmpDir, 'state.sqlite'));
  t.after(() => db.close());

  const hbAt = Date.now() - 5_000;
  const checkNow = hbAt + 5_000;
  const mkAdapter = (id, available) => ({
    ...getHostAdapter(id),
    getRuntimeStatus: () => ({ available }),
  });

  const centerHb = buildClientHeartbeatPayload({
    adapter: mkAdapter('antigravity', false),
    identity: { nodeId: NODE_CENTER },
    effectiveHeartbeatMs: 30_000,
  });
  const remoteHb = buildClientHeartbeatPayload({
    adapter: mkAdapter('codex', false),
    identity: { nodeId: NODE_PEER },
    effectiveHeartbeatMs: 30_000,
  });
  db.upsertHostRuntime({ ...centerHb, lastHeartbeatAt: hbAt }, checkNow);
  db.upsertHostRuntime({ ...remoteHb, lastHeartbeatAt: hbAt }, checkNow);

  const freshRuntimes = db.listHostRuntimes({ nowMs: checkNow });
  // Backend scheduling contract must keep online === false when runtimeAvailable === false
  assert.equal(freshRuntimes.find((r) => r.nodeId === NODE_CENTER)?.online, false);
  assert.equal(freshRuntimes.find((r) => r.nodeId === NODE_PEER)?.online, false);
  assert.equal(freshRuntimes.find((r) => r.nodeId === NODE_PEER)?.status, 'online');
  assert.equal(freshRuntimes.find((r) => r.nodeId === NODE_PEER)?.ttlMs, 90_000);

  const centerBoundPlan = makeSub({
    id: 'sub:plan-center-db',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    routeMode: 'per-role',
    windowBound: true,
    conversationId: SECRET_CONV_OTHER,
    boundNodeId: NODE_CENTER,
    boundHostId: 'antigravity',
  });
  const remoteBoundJudge = makeSub({
    id: 'sub:judge-remote-db',
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    routeMode: 'per-role',
    windowBound: true,
    conversationId: SECRET_CONV_REMOTE,
    boundNodeId: NODE_PEER,
    boundHostId: 'codex',
  });
  const remoteExplicitSensor = makeSub({
    id: 'sub:sensor-explicit-db',
    name: 'Sensor',
    unit: 'Sensor',
    role: 'sensor',
    routeMode: 'ephemeral',
    nodeId: NODE_PEER,
    hostId: 'codex',
  });
  const centerEphemWorker = makeSub({
    id: 'sub:worker-center-ephem-db',
    name: 'CenterWorker',
    unit: 'CenterWorker',
    role: 'worker',
    routeMode: 'ephemeral',
  });

  const baseCtx = {
    thisWindowConvId: SECRET_CONV_THIS,
    localNodeId: NODE_CENTER,
    localHostId: 'antigravity',
    centerNodeId: NODE_CENTER,
    centerHostId: 'antigravity',
    controlOnline: true,
    isThinClient: false,
  };

  // Fresh heartbeat + runtimeAvailable=false (online=false in DB): ALL 4 surfaces report runtime_unavailable, NOT offline
  for (const [label, sub] of [
    ['centerBound', centerBoundPlan],
    ['remoteBound', remoteBoundJudge],
    ['remoteExplicit', remoteExplicitSensor],
    ['centerEphemeral', centerEphemWorker],
  ]) {
    const avail = ui.resolveRoleHostAvailability({ sub, ...baseCtx, hostRuntimes: freshRuntimes, nowMs: checkNow });
    assert.equal(avail.state, 'runtime_unavailable', `${label} fresh must be runtime_unavailable`);
    assert.equal(avail.offline, false, `${label} fresh must not be offline`);
    assert.equal(avail.runtimeUnavailable, true, `${label} fresh must set runtimeUnavailable`);
    const readiness = ui.getRoleReadiness(sub, null, freshRuntimes, { centerNodeId: NODE_CENTER, controlOnline: true, nowMs: checkNow });
    assert.notEqual(readiness.state, 'offline', `${label} readiness must not be offline`);
    assert.equal(readiness.label, 'CLI 不可用', `${label} readiness label must be CLI 不可用`);
  }
  assert.equal(
    ui.isTargetHostOffline(remoteExplicitSensor, freshRuntimes, { centerNodeId: NODE_CENTER, controlOnline: true, nowMs: checkNow }),
    false
  );

  // TeamOffice & TeamSheet render runtime_unavailable without greying out Center or remote desks
  const allSubs = [centerBoundPlan, remoteBoundJudge, remoteExplicitSensor, centerEphemWorker];
  const officeFresh = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: allSubs.map((s) => makeAgent(s)),
      blocked: new Set(),
      subscriptions: new Map(allSubs.map((s) => [s.id, s])),
      channelAccountAvatars: {},
      hostRuntimes: freshRuntimes,
      pendingRebinds: [],
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      ...baseCtx,
      conversationTitles: {},
      onInspect: () => {},
      onQueue: () => {},
      onOpenRoleDetail: () => {},
      onOpenBindDialog: () => {},
    }
  );
  for (const s of allSubs) {
    const desk = officeFresh.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === s.id)[0];
    assert.equal(desk.props['data-host-offline'], undefined, `${s.name} must NOT be greyed out as offline`);
    assert.equal(desk.props['data-host-availability'], 'runtime_unavailable', `${s.name} must carry runtime_unavailable`);
    assert.ok(officeFresh.textOf(desk).includes('CLI 不可用'), `${s.name} desk must show CLI 不可用`);
  }
  officeFresh.unmount();

  const teamFresh = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamSheet, p)),
    {
      open: true,
      onOpenChange: () => {},
      subscriptions: allSubs,
      bindingWait: null,
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      thisWindowHasRole: true,
      conversationTitles: {},
      hostRuntimes: freshRuntimes,
      pendingRebinds: [],
      ...baseCtx,
      onBindThisWindow: () => {},
      onOpenBindDialog: () => {},
      onOpenRoleDetail: () => {},
      onOpenCreateCustom: () => {},
    }
  );
  const teamFreshRows = teamFresh.findAll((el) => el.props?.role === 'button');
  for (const s of allSubs) {
    const row = teamFreshRows.find((r) => teamFresh.textOf(r).includes(s.name));
    assert.ok(row, `Missing TeamSheet row for ${s.name}`);
    const rowText = teamFresh.textOf(row);
    assert.ok(rowText.includes('CLI 不可用'), `${s.name} row must show CLI 不可用, got ${rowText}`);
    assert.equal(rowText.includes('目标离线'), false, `${s.name} row must NOT show 目标离线`);
    assert.equal(rowText.includes('已就绪'), false, `${s.name} row must NOT show 已就绪`);
  }
  teamFresh.unmount();

  // TTL boundary: 1ms before TTL -> still runtime_unavailable; exact TTL equality -> remote becomes offline
  const beforeTtlNow = hbAt + 90_000 - 1;
  const exactTtlNow = hbAt + 90_000;
  const beforeTtlRuntimes = db.listHostRuntimes({ nowMs: beforeTtlNow });
  const exactTtlRuntimes = db.listHostRuntimes({ nowMs: exactTtlNow });
  assert.equal(
    ui.resolveRoleHostAvailability({ sub: remoteBoundJudge, ...baseCtx, hostRuntimes: beforeTtlRuntimes, nowMs: beforeTtlNow }).state,
    'runtime_unavailable'
  );
  assert.equal(
    ui.resolveRoleHostAvailability({ sub: remoteBoundJudge, ...baseCtx, hostRuntimes: exactTtlRuntimes, nowMs: exactTtlNow }).state,
    'offline'
  );
  assert.equal(
    ui.isTargetHostOffline(remoteExplicitSensor, exactTtlRuntimes, { centerNodeId: NODE_CENTER, controlOnline: true, nowMs: exactTtlNow }),
    true
  );
  assert.equal(
    ui.getRoleReadiness(remoteBoundJudge, null, exactTtlRuntimes, { centerNodeId: NODE_CENTER, controlOnline: true, nowMs: exactTtlNow }).state,
    'offline'
  );

  // Explicit status='offline' even with fresh heartbeat -> remote becomes offline
  db.upsertHostRuntime({ ...remoteHb, status: 'offline', lastHeartbeatAt: checkNow }, checkNow);
  const explicitOfflineRuntimes = db.listHostRuntimes({ nowMs: checkNow });
  assert.equal(
    ui.resolveRoleHostAvailability({ sub: remoteBoundJudge, ...baseCtx, hostRuntimes: explicitOfflineRuntimes, nowMs: checkNow }).state,
    'offline'
  );

  // Recovery: runtimeAvailable=true, status='online' -> recovers to online & ready
  const recoveredCenter = buildClientHeartbeatPayload({
    adapter: mkAdapter('antigravity', true),
    identity: { nodeId: NODE_CENTER },
    effectiveHeartbeatMs: 30_000,
  });
  const recoveredRemote = buildClientHeartbeatPayload({
    adapter: mkAdapter('codex', true),
    identity: { nodeId: NODE_PEER },
    effectiveHeartbeatMs: 30_000,
  });
  const recoverNow = checkNow + 1_000;
  db.upsertHostRuntime({ ...recoveredCenter, lastHeartbeatAt: recoverNow }, recoverNow);
  db.upsertHostRuntime({ ...recoveredRemote, lastHeartbeatAt: recoverNow }, recoverNow);
  const recoveredRuntimes = db.listHostRuntimes({ nowMs: recoverNow });
  for (const sub of allSubs) {
    assert.equal(
      ui.resolveRoleHostAvailability({ sub, ...baseCtx, hostRuntimes: recoveredRuntimes, nowMs: recoverNow }).state,
      'online'
    );
    assert.equal(
      ui.getRoleReadiness(sub, null, recoveredRuntimes, { centerNodeId: NODE_CENTER, controlOnline: true, nowMs: recoverNow }).state,
      'ready'
    );
  }
});

test('Issue #403 AC-4 bidirectional pool aggregation & readiness: parent vs enabled member overrides across TeamOffice, TeamSheet, and RoleDetailSheet', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-pool-403-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { TeamOffice } from '@/components/TeamOffice';
      export { TeamSheet } from '@/components/TeamSheet';
      export { RoleDetailSheet } from '@/components/RoleDetailSheet';
      export { describeRoleBindingDisplay, resolveRoleHostAvailability } from '@/lib/role-binding-display';
      export { getRoleReadiness } from '@/lib/binding-status';
    `,
  });

  const nowMs = Date.now();
  const hostRuntimes = [
    { nodeId: NODE_CENTER, hostId: 'antigravity', online: true, status: 'online', runtimeAvailable: true, lastHeartbeatAt: nowMs - 5_000, ttlMs: 90_000 },
    { nodeId: NODE_PEER, hostId: 'codex', online: false, status: 'online', runtimeAvailable: true, lastHeartbeatAt: nowMs - 120_000, ttlMs: 90_000 },
  ];

  // Unrelated offline role to ensure pool row assertions never match another role's badge
  const decoyOfflineSensor = makeSub({
    id: 'sub:sensor-decoy',
    name: 'DecoySensor',
    unit: 'DecoySensor',
    role: 'sensor',
    routeMode: 'ephemeral',
    nodeId: NODE_PEER,
    hostId: 'codex',
  });

  // Direction 1: Parent offline target, one enabled member overrides to online node, one inherits offline
  const poolParentOffMemberOn = makeSub({
    id: 'sub:pool-dir1',
    name: 'Dir1Pool',
    unit: 'Dir1Pool',
    role: 'worker',
    routeMode: 'pool',
    nodeId: NODE_PEER,
    hostId: 'codex',
    poolMembers: [
      { memberId: 'd1-on', unit: 'Worker-Dir1-On', windowMode: 'bound', windowBound: true, conversationId: SECRET_CONV_THIS, nodeId: NODE_CENTER, hostId: 'antigravity', boundNodeId: NODE_CENTER, boundHostId: 'antigravity', maxConcurrent: 1, enabled: true },
      { memberId: 'd1-off', unit: 'Worker-Dir1-Off', windowMode: 'bound', windowBound: true, conversationId: SECRET_CONV_REMOTE, boundNodeId: NODE_PEER, boundHostId: 'codex', maxConcurrent: 1, enabled: true },
      { memberId: 'd1-dis', unit: 'Worker-Dir1-Dis', windowMode: 'bound', windowBound: false, maxConcurrent: 1, enabled: false },
    ],
  });

  // Direction 2: Parent online target, all enabled members override to expired and missing nodes
  const poolParentOnAllMembersOff = makeSub({
    id: 'sub:pool-dir2',
    name: 'Dir2Pool',
    unit: 'Dir2Pool',
    role: 'worker',
    routeMode: 'pool',
    nodeId: NODE_CENTER,
    hostId: 'antigravity',
    poolMembers: [
      { memberId: 'd2-exp', unit: 'Worker-Dir2-Exp', windowMode: 'bound', windowBound: true, conversationId: SECRET_CONV_REMOTE, nodeId: NODE_PEER, hostId: 'codex', boundNodeId: NODE_PEER, boundHostId: 'codex', maxConcurrent: 1, enabled: true },
      { memberId: 'd2-miss', unit: 'Worker-Dir2-Miss', windowMode: 'bound', windowBound: true, conversationId: SECRET_CONV_OTHER, nodeId: 'node:missing-403', hostId: 'missing-cli', boundNodeId: 'node:missing-403', boundHostId: 'missing-cli', maxConcurrent: 1, enabled: true },
    ],
  });

  const baseCtx = {
    thisWindowConvId: SECRET_CONV_THIS,
    localNodeId: NODE_CENTER,
    localHostId: 'antigravity',
    centerNodeId: NODE_CENTER,
    centerHostId: 'antigravity',
    hostRuntimes,
    controlOnline: true,
    isThinClient: false,
  };

  assert.equal(ui.resolveRoleHostAvailability({ sub: poolParentOffMemberOn, ...baseCtx }).offline, false);
  assert.equal(ui.getRoleReadiness(poolParentOffMemberOn, null, hostRuntimes, { centerNodeId: NODE_CENTER, controlOnline: true }).state, 'ready');
  assert.equal(ui.getRoleReadiness(poolParentOffMemberOn, null, hostRuntimes, { centerNodeId: NODE_CENTER, controlOnline: true }).label, '已就绪 1/2');

  assert.equal(ui.resolveRoleHostAvailability({ sub: poolParentOnAllMembersOff, ...baseCtx }).offline, true);
  assert.equal(ui.getRoleReadiness(poolParentOnAllMembersOff, null, hostRuntimes, { centerNodeId: NODE_CENTER, controlOnline: true }).state, 'offline');
  assert.equal(ui.getRoleReadiness(poolParentOnAllMembersOff, null, hostRuntimes, { centerNodeId: NODE_CENTER, controlOnline: true }).label, '目标离线');

  const subs = [decoyOfflineSensor, poolParentOffMemberOn, poolParentOnAllMembersOff];
  const officeMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: subs.map((s) => makeAgent(s)),
      blocked: new Set(),
      subscriptions: new Map(subs.map((s) => [s.id, s])),
      channelAccountAvatars: {},
      hostRuntimes,
      pendingRebinds: [],
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      ...baseCtx,
      conversationTitles: {},
      onInspect: () => {},
      onQueue: () => {},
      onOpenRoleDetail: () => {},
      onOpenBindDialog: () => {},
    }
  );
  const deskById = (id) => officeMounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === id)[0];
  assert.equal(deskById('d1-on').props['data-host-offline'], undefined);
  assert.equal(deskById('d1-off').props['data-host-offline'], 'true');
  assert.equal(deskById('d2-exp').props['data-host-offline'], 'true');
  assert.equal(deskById('d2-miss').props['data-host-offline'], 'true');
  officeMounted.unmount();

  // TeamSheet scoped by role row
  const teamMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamSheet, p)),
    {
      open: true,
      onOpenChange: () => {},
      subscriptions: subs,
      bindingWait: null,
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      thisWindowHasRole: true,
      conversationTitles: {},
      hostRuntimes,
      pendingRebinds: [],
      ...baseCtx,
      onBindThisWindow: () => {},
      onOpenBindDialog: () => {},
      onOpenRoleDetail: () => {},
      onOpenCreateCustom: () => {},
    }
  );
  const roleRows = teamMounted.findAll((el) => el.props?.role === 'button');
  const dir1Row = roleRows.find((r) => teamMounted.textOf(r).includes('Dir1Pool'));
  const dir2Row = roleRows.find((r) => teamMounted.textOf(r).includes('Dir2Pool'));
  assert.ok(dir1Row && dir2Row, 'Expected both pool rows in TeamSheet');
  const dir1Text = teamMounted.textOf(dir1Row);
  assert.ok(dir1Text.includes('已就绪 1/2'), `Dir1Pool row must show 已就绪 1/2, got ${dir1Text}`);
  assert.equal(
    teamMounted.findAll((el) => el.props?.['data-target-offline'] === 'true', dir1Row).length,
    0,
    `Dir1Pool row must NOT render offline host badge, got ${dir1Text}`
  );
  assert.equal(
    teamMounted.findAll((el) => typeof el.props?.className === 'string' && el.props.className.includes('font-medium leading-snug'), dir1Row)
      .some((tEl) => teamMounted.textOf(tEl).includes('目标离线')),
    false,
    `Dir1Pool ItemTitle must NOT render 目标离线 readiness badge`
  );
  const dir2Text = teamMounted.textOf(dir2Row);
  assert.ok(
    teamMounted.findAll((el) => el.props?.['data-target-offline'] === 'true', dir2Row).length >= 1,
    `Dir2Pool row must render offline host badge, got ${dir2Text}`
  );
  assert.equal(dir2Text.includes('已就绪'), false, `Dir2Pool row must NOT report 已就绪 alongside 目标离线, got ${dir2Text}`);
  teamMounted.unmount();

  // RoleDetailSheet scoped per pool and per member row
  const mountDetail = (sub) =>
    ui.__mount(
      (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleDetailSheet, p)),
      {
        sub,
        repos: ['acme/app'],
        occupancies: [],
        conversationTitles: {},
        bindingWait: null,
        hostInfo: { id: 'antigravity', name: 'Antigravity' },
        ...baseCtx,
        pendingRebinds: [],
        thisWindowConvId: SECRET_CONV_THIS,
        activeTab: 'overview',
        onTabChange: () => {},
        onClose: () => {},
        onOpenBindDialog: () => {},
        onUnbind: () => {},
        onOpenHumanChannel: () => {},
        onSaveSub: async () => {},
        onDeleteSub: async () => {},
      }
    );

  const detail1 = mountDetail(poolParentOffMemberOn);
  const d1Members = detail1.findAll((el) => typeof el.props?.className === 'string' && el.props.className.includes('flex-wrap gap-2'));
  const d1OnRow = d1Members.find((el) => detail1.textOf(el).includes('Worker-Dir1-On'));
  const d1OffRow = d1Members.find((el) => detail1.textOf(el).includes('Worker-Dir1-Off'));
  assert.ok(detail1.textOf().includes('已就绪 1/2'));
  assert.ok(d1OnRow && detail1.textOf(d1OnRow).includes('antigravity') && !detail1.textOf(d1OnRow).includes('目标离线'));
  assert.ok(d1OffRow && detail1.textOf(d1OffRow).includes('目标离线: codex'));
  detail1.unmount();

  const detail2 = mountDetail(poolParentOnAllMembersOff);
  const d2Text = detail2.textOf();
  assert.equal(d2Text.includes('已就绪'), false, `Dir2Pool detail must NOT show 已就绪, got ${d2Text}`);
  const d2Members = detail2.findAll((el) => typeof el.props?.className === 'string' && el.props.className.includes('flex-wrap gap-2'));
  const d2ExpRow = d2Members.find((el) => detail2.textOf(el).includes('Worker-Dir2-Exp'));
  const d2MissRow = d2Members.find((el) => detail2.textOf(el).includes('Worker-Dir2-Miss'));
  assert.ok(d2ExpRow && detail2.textOf(d2ExpRow).includes('目标离线: codex'));
  assert.ok(d2MissRow && detail2.textOf(d2MissRow).includes('目标离线: missing-cli'));
  detail2.unmount();
});

test('Issue #403 r2 cached snapshot TTL expiration: online=true snapshot expires at TTL without re-projection while keeping Center exemption & simplified fixture compat', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-cached-ttl-403-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { resolveRoleHostAvailability, describeRoleBindingDisplay, isHostPluginAlive } from '@/lib/role-binding-display';
      export { getRoleReadiness, isTargetHostOffline } from '@/lib/binding-status';
    `,
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-cached-ttl-db-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const db = new DispatchDb(path.join(tmpDir, 'state.sqlite'));
  t.after(() => db.close());

  const hbAt = 1_700_000_000_000;
  const fetchNow = hbAt + 5_000;
  const adapterOnline = (id) => ({
    ...getHostAdapter(id),
    getRuntimeStatus: () => ({ available: true }),
  });

  db.upsertHostRuntime(
    {
      ...buildClientHeartbeatPayload({ adapter: adapterOnline('antigravity'), identity: { nodeId: NODE_CENTER }, effectiveHeartbeatMs: 30_000 }),
      lastHeartbeatAt: hbAt,
    },
    fetchNow
  );
  db.upsertHostRuntime(
    {
      ...buildClientHeartbeatPayload({ adapter: adapterOnline('codex'), identity: { nodeId: NODE_PEER }, effectiveHeartbeatMs: 30_000 }),
      lastHeartbeatAt: hbAt,
    },
    fetchNow
  );

  // Single cached snapshot fetched while alive: both entries carry online: true
  const cachedSnapshotRuntimes = db.listHostRuntimes({ nowMs: fetchNow });
  assert.equal(cachedSnapshotRuntimes.find((r) => r.nodeId === NODE_PEER)?.online, true);

  const remoteJudge = makeSub({
    id: 'sub:judge-cached',
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    routeMode: 'per-role',
    windowBound: true,
    conversationId: SECRET_CONV_REMOTE,
    boundNodeId: NODE_PEER,
    boundHostId: 'codex',
  });
  const centerCtrl = makeSub({
    id: 'sub:ctrl-cached',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    routeMode: 'per-role',
    windowBound: true,
    conversationId: SECRET_CONV_THIS,
    boundNodeId: NODE_CENTER,
    boundHostId: 'antigravity',
  });

  const beforeTtl = hbAt + 90_000 - 1;
  const exactTtl = hbAt + 90_000;
  const afterTtl = hbAt + 95_000;

  // 1ms before TTL -> online
  assert.equal(
    ui.resolveRoleHostAvailability({ sub: remoteJudge, centerNodeId: NODE_CENTER, centerHostId: 'antigravity', hostRuntimes: cachedSnapshotRuntimes, controlOnline: true, nowMs: beforeTtl }).state,
    'online'
  );
  assert.equal(
    ui.getRoleReadiness(remoteJudge, null, cachedSnapshotRuntimes, { centerNodeId: NODE_CENTER, centerHostId: 'antigravity', controlOnline: true, nowMs: beforeTtl }).state,
    'ready'
  );

  // Exact TTL boundary on SAME cached snapshot (despite online: true) -> offline
  assert.equal(
    ui.resolveRoleHostAvailability({ sub: remoteJudge, centerNodeId: NODE_CENTER, centerHostId: 'antigravity', hostRuntimes: cachedSnapshotRuntimes, controlOnline: true, nowMs: exactTtl }).state,
    'offline'
  );
  assert.equal(
    ui.getRoleReadiness(remoteJudge, null, cachedSnapshotRuntimes, { centerNodeId: NODE_CENTER, centerHostId: 'antigravity', controlOnline: true, nowMs: exactTtl }).state,
    'offline'
  );
  assert.equal(
    ui.isTargetHostOffline({ nodeId: NODE_PEER, hostId: 'codex' }, cachedSnapshotRuntimes, { centerNodeId: NODE_CENTER, controlOnline: true, nowMs: exactTtl }),
    true
  );

  // 5s past TTL on SAME cached snapshot -> still offline, while online Center stays exempted
  assert.equal(
    ui.resolveRoleHostAvailability({ sub: remoteJudge, centerNodeId: NODE_CENTER, centerHostId: 'antigravity', hostRuntimes: cachedSnapshotRuntimes, controlOnline: true, nowMs: afterTtl }).state,
    'offline'
  );
  assert.equal(
    ui.describeRoleBindingDisplay({ sub: remoteJudge, centerNodeId: NODE_CENTER, centerHostId: 'antigravity', hostRuntimes: cachedSnapshotRuntimes, controlOnline: true, nowMs: afterTtl }).host.offline,
    true
  );
  assert.equal(
    ui.resolveRoleHostAvailability({ sub: centerCtrl, centerNodeId: NODE_CENTER, centerHostId: 'antigravity', hostRuntimes: cachedSnapshotRuntimes, controlOnline: true, nowMs: afterTtl }).offline,
    false,
    'Online Center exemption must still hold when cached Center heartbeat passes TTL'
  );

  // Simplified projection without lastHeartbeatAt/ttlMs remains compatible; explicit status='offline' overrides
  assert.equal(ui.isHostPluginAlive({ nodeId: NODE_PEER, hostId: 'codex', online: true, status: 'online' }, afterTtl), true);
  assert.equal(ui.isHostPluginAlive({ nodeId: NODE_PEER, hostId: 'codex', online: true, status: 'offline', lastHeartbeatAt: afterTtl, ttlMs: 90_000 }, afterTtl), false);

  // Fresh heartbeat recovery
  const recoverNow = afterTtl + 1_000;
  db.upsertHostRuntime(
    {
      ...buildClientHeartbeatPayload({ adapter: adapterOnline('codex'), identity: { nodeId: NODE_PEER }, effectiveHeartbeatMs: 30_000 }),
      lastHeartbeatAt: recoverNow,
    },
    recoverNow
  );
  const recoveredSnap = db.listHostRuntimes({ nowMs: recoverNow });
  assert.equal(
    ui.resolveRoleHostAvailability({ sub: remoteJudge, centerNodeId: NODE_CENTER, centerHostId: 'antigravity', hostRuntimes: recoveredSnap, controlOnline: true, nowMs: recoverNow }).state,
    'online'
  );
});

test('Issue #403 AC-2 multi-host Center readiness consistency: default centerHostId CLI unavailable vs healthy sibling host', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-center-host-readiness-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { TeamSheet } from '@/components/TeamSheet';
      export { RoleDetailSheet } from '@/components/RoleDetailSheet';
      export { getRoleReadiness } from '@/lib/binding-status';
    `,
  });

  const nowMs = Date.now();
  // Same Center node runs two hosts: default centerHostId='codex' has runtimeAvailable=false, sibling 'antigravity' is healthy
  const hostRuntimes = [
    { nodeId: NODE_CENTER, hostId: 'codex', online: false, status: 'online', runtimeAvailable: false, lastHeartbeatAt: nowMs - 3_000, ttlMs: 90_000 },
    { nodeId: NODE_CENTER, hostId: 'antigravity', online: true, status: 'online', runtimeAvailable: true, lastHeartbeatAt: nowMs - 3_000, ttlMs: 90_000 },
  ];

  const ephemPlanner = makeSub({
    id: 'sub:ephem-planner',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    routeMode: 'ephemeral',
  });
  const ephemPool = makeSub({
    id: 'sub:ephem-pool',
    name: 'EphemPool',
    unit: 'EphemPool',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [
      { memberId: 'ep-1', unit: 'Worker-Ep1', windowMode: 'ephemeral', windowBound: false, maxConcurrent: 1, enabled: true },
      { memberId: 'ep-2', unit: 'Worker-Ep2', windowMode: 'ephemeral', windowBound: false, maxConcurrent: 1, enabled: true },
    ],
  });
  const mixedCenterPool = makeSub({
    id: 'sub:mixed-center-pool',
    name: 'MixedCenterPool',
    unit: 'MixedCenterPool',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [
      { memberId: 'mc-1', unit: 'Worker-DefaultCodex', windowMode: 'ephemeral', windowBound: false, maxConcurrent: 1, enabled: true },
      { memberId: 'mc-2', unit: 'Worker-SiblingAnti', windowMode: 'bound', windowBound: true, conversationId: SECRET_CONV_THIS, boundNodeId: NODE_CENTER, boundHostId: 'antigravity', maxConcurrent: 1, enabled: true },
    ],
  });

  const targetCtx = { centerNodeId: NODE_CENTER, centerHostId: 'codex', controlOnline: true, nowMs };
  const planReadiness = ui.getRoleReadiness(ephemPlanner, null, hostRuntimes, targetCtx);
  assert.equal(planReadiness.state, 'other');
  assert.equal(planReadiness.label, 'CLI 不可用');

  const ephemPoolReadiness = ui.getRoleReadiness(ephemPool, null, hostRuntimes, targetCtx);
  assert.equal(ephemPoolReadiness.state, 'other');
  assert.equal(ephemPoolReadiness.label, 'CLI 不可用');

  const mixedReadiness = ui.getRoleReadiness(mixedCenterPool, null, hostRuntimes, targetCtx);
  assert.equal(mixedReadiness.state, 'ready');
  assert.equal(mixedReadiness.label, '已就绪 1/2');

  // TeamSheet: ephemeral role and all-ephemeral pool must show CLI 不可用: codex and NEVER co-show 已就绪
  const teamMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamSheet, p)),
    {
      open: true,
      onOpenChange: () => {},
      subscriptions: [ephemPlanner, ephemPool, mixedCenterPool],
      bindingWait: null,
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      thisWindowHasRole: true,
      conversationTitles: {},
      hostRuntimes,
      pendingRebinds: [],
      centerNodeId: NODE_CENTER,
      centerHostId: 'codex',
      localNodeId: NODE_CENTER,
      localHostId: 'codex',
      controlOnline: true,
      isThinClient: false,
      onBindThisWindow: () => {},
      onOpenBindDialog: () => {},
      onOpenRoleDetail: () => {},
      onOpenCreateCustom: () => {},
    }
  );
  const rows = teamMounted.findAll((el) => el.props?.role === 'button');
  const planRow = rows.find((r) => teamMounted.textOf(r).includes('Planner'));
  const ephemPoolRow = rows.find((r) => teamMounted.textOf(r).includes('EphemPool'));
  const mixedRow = rows.find((r) => teamMounted.textOf(r).includes('MixedCenterPool'));
  assert.ok(planRow && ephemPoolRow && mixedRow);
  assert.ok(teamMounted.textOf(planRow).includes('CLI 不可用: codex'));
  assert.equal(teamMounted.textOf(planRow).includes('已就绪'), false, 'Planner row must NOT co-render 已就绪 alongside CLI 不可用: codex');
  assert.ok(teamMounted.textOf(ephemPoolRow).includes('CLI 不可用: codex'));
  assert.equal(teamMounted.textOf(ephemPoolRow).includes('已就绪'), false, 'EphemPool row must NOT co-render 已就绪 alongside CLI 不可用: codex');
  assert.ok(teamMounted.textOf(mixedRow).includes('已就绪 1/2'));
  teamMounted.unmount();

  // RoleDetailSheet: ephemeral role and all-ephemeral pool header must NOT co-render 已就绪 alongside CLI 不可用: codex
  const mountDetail = (sub) =>
    ui.__mount(
      (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleDetailSheet, p)),
      {
        sub,
        repos: ['acme/app'],
        occupancies: [],
        conversationTitles: {},
        bindingWait: null,
        hostInfo: { id: 'codex', name: 'Codex' },
        centerNodeId: NODE_CENTER,
        centerHostId: 'codex',
        localNodeId: NODE_CENTER,
        controlOnline: true,
        isThinClient: false,
        hostRuntimes,
        pendingRebinds: [],
        thisWindowConvId: SECRET_CONV_THIS,
        activeTab: 'overview',
        onTabChange: () => {},
        onClose: () => {},
        onOpenBindDialog: () => {},
        onUnbind: () => {},
        onOpenHumanChannel: () => {},
        onSaveSub: async () => {},
        onDeleteSub: async () => {},
      }
    );

  const planDetail = mountDetail(ephemPlanner);
  assert.ok(planDetail.textOf().includes('CLI 不可用: codex'));
  assert.equal(planDetail.textOf().includes('已就绪'), false, 'RoleDetailSheet must NOT show 已就绪 on unavailable default Center');
  planDetail.unmount();

  const mixedDetail = mountDetail(mixedCenterPool);
  assert.ok(mixedDetail.textOf().includes('已就绪 1/2'));
  const mRows = mixedDetail.findAll((el) => typeof el.props?.className === 'string' && el.props.className.includes('flex-wrap gap-2'));
  const mCodex = mRows.find((el) => mixedDetail.textOf(el).includes('Worker-DefaultCodex'));
  const mAnti = mRows.find((el) => mixedDetail.textOf(el).includes('Worker-SiblingAnti'));
  assert.ok(mCodex && mixedDetail.textOf(mCodex).includes('CLI 不可用: codex'));
  assert.ok(mAnti && mixedDetail.textOf(mAnti).includes('antigravity') && !mixedDetail.textOf(mAnti).includes('CLI 不可用'));
  mixedDetail.unmount();
});

test('Issue #403 r2 round-3: offline long host/node badge wraps without truncate and mixed-source same-host all-offline pool preserves label in both orders', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-r2-wrap-pool-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { TeamOffice } from '@/components/TeamOffice';
      export { TeamSheet } from '@/components/TeamSheet';
      export { RoleDetailSheet } from '@/components/RoleDetailSheet';
      export { describeRoleBindingDisplay, resolveRoleHostDisplay } from '@/lib/role-binding-display';
    `,
  });

  const nowMs = Date.now();
  const NODE_DEEPSEEK = 'node:peer-deepseek-403';
  const NODE_LONG = 'node:b38ecbaa5531a273';
  const hostRuntimes = [
    { nodeId: NODE_CENTER, hostId: 'antigravity', online: true, status: 'online', runtimeAvailable: true, lastHeartbeatAt: nowMs - 2_000, ttlMs: 90_000 },
    { nodeId: NODE_PEER, hostId: 'codex', online: false, status: 'online', runtimeAvailable: true, lastHeartbeatAt: nowMs - 125_000, ttlMs: 90_000 },
    { nodeId: NODE_DEEPSEEK, hostId: 'deepseek-harness', online: false, status: 'online', runtimeAvailable: true, lastHeartbeatAt: nowMs - 125_000, ttlMs: 90_000 },
    { nodeId: NODE_LONG, hostId: 'codex', online: false, status: 'online', runtimeAvailable: true, lastHeartbeatAt: nowMs - 125_000, ttlMs: 90_000 },
  ];

  const baseCtx = {
    thisWindowConvId: SECRET_CONV_THIS,
    localNodeId: NODE_CENTER,
    localHostId: 'antigravity',
    centerNodeId: NODE_CENTER,
    centerHostId: 'antigravity',
    hostRuntimes,
    controlOnline: true,
    isThinClient: false,
    nowMs,
  };

  // 1. Mixed-source (bound + explicit) same-target all-offline pool preserves label in BOTH aggregation paths & BOTH orders
  const memberBound = { memberId: 'mb', unit: 'W-Bound', windowMode: 'bound', windowBound: true, conversationId: SECRET_CONV_REMOTE, boundNodeId: NODE_PEER, boundHostId: 'codex', maxConcurrent: 1, enabled: true };
  const memberExplicit = { memberId: 'me', unit: 'W-Explicit', windowMode: 'ephemeral', windowBound: false, nodeId: NODE_PEER, hostId: 'codex', maxConcurrent: 1, enabled: true };
  const poolMixedOrder = makeSub({
    id: 'sub:pool-mixed-order',
    name: 'MixedOrderPool',
    unit: 'MixedOrderPool',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [memberBound, memberExplicit],
  });
  const poolReversedOrder = makeSub({
    id: 'sub:pool-rev-order',
    name: 'RevOrderPool',
    unit: 'RevOrderPool',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [memberExplicit, memberBound],
  });
  const poolHetero = makeSub({
    id: 'sub:pool-hetero',
    name: 'HeteroPool',
    unit: 'HeteroPool',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [
      memberBound,
      { memberId: 'mh', unit: 'W-DeepSeek', windowMode: 'ephemeral', windowBound: false, nodeId: NODE_DEEPSEEK, hostId: 'deepseek-harness', maxConcurrent: 1, enabled: true },
    ],
  });
  const poolMixedOnline = makeSub({
    id: 'sub:pool-mixed-online',
    name: 'MixedOnlinePool',
    unit: 'MixedOnlinePool',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [
      memberBound,
      { memberId: 'mo', unit: 'W-Online', windowMode: 'ephemeral', windowBound: false, nodeId: NODE_CENTER, hostId: 'antigravity', maxConcurrent: 1, enabled: true },
    ],
  });

  for (const [label, pool] of [['forward', poolMixedOrder], ['reverse', poolReversedOrder]]) {
    const rDisplay = ui.resolveRoleHostDisplay({ sub: pool, ...baseCtx });
    assert.equal(rDisplay.offline, true, `${label} resolveRoleHostDisplay must be offline`);
    assert.equal(rDisplay.label, 'codex', `${label} resolveRoleHostDisplay must keep common codex label across bound+explicit`);

    const dDisplay = ui.describeRoleBindingDisplay({ sub: pool, ...baseCtx });
    assert.equal(dDisplay.host.offline, true, `${label} describeRoleBindingDisplay must be offline`);
    assert.equal(dDisplay.host.label, 'codex', `${label} describeRoleBindingDisplay must keep common codex label across bound+explicit`);
  }

  // Heterogeneous all-offline pool must NOT fabricate a host label; mixed online/offline pool must stay non-offline
  assert.equal(ui.resolveRoleHostDisplay({ sub: poolHetero, ...baseCtx }).label, '');
  assert.equal(ui.describeRoleBindingDisplay({ sub: poolHetero, ...baseCtx }).host.label, '');
  assert.equal(ui.resolveRoleHostDisplay({ sub: poolMixedOnline, ...baseCtx }).offline, false);
  assert.equal(ui.describeRoleBindingDisplay({ sub: poolMixedOnline, ...baseCtx }).host.offline, false);

  // 2. TeamOffice renders wrapped non-truncated offline badges for deepseek-harness & long node fallback, plus mixed-source pools
  const judgeDeepseek = makeSub({
    id: 'sub:judge-ds',
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    windowBound: true,
    conversationId: SECRET_CONV_REMOTE,
    boundNodeId: NODE_DEEPSEEK,
    boundHostId: 'deepseek-harness',
  });
  const workerLongNode = makeSub({
    id: 'sub:worker-long-node',
    name: 'Sensor',
    unit: 'Sensor',
    role: 'sensor',
    windowBound: true,
    conversationId: SECRET_CONV_OTHER,
    boundNodeId: NODE_LONG,
    boundHostId: '',
  });
  const onlineAnti = makeSub({
    id: 'sub:ctrl-online',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    windowBound: true,
    conversationId: SECRET_CONV_THIS,
    boundNodeId: NODE_CENTER,
    boundHostId: 'antigravity',
  });

  const officeSubs = [onlineAnti, judgeDeepseek, workerLongNode, poolMixedOrder, poolReversedOrder, poolHetero];
  const officeAgents = officeSubs.map((s) => ({ ...makeAgent(s), memberStates: [] }));
  const officeMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: officeAgents,
      blocked: new Set(),
      subscriptions: new Map(officeSubs.map((s) => [s.id, s])),
      channelAccountAvatars: {},
      hostRuntimes,
      pendingRebinds: [],
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      localNodeId: NODE_CENTER,
      localHostId: 'antigravity',
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      controlOnline: true,
      isThinClient: false,
      conversationTitles: {},
      onInspect: () => {},
      onQueue: () => {},
      onOpenRoleDetail: () => {},
      onOpenBindDialog: () => {},
    }
  );
  t.after(() => officeMounted.unmount());

  const deskById = (id) => officeMounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === id)[0];

  for (const [deskId, expectedLabel] of [
    ['sub:judge-ds', 'deepseek-harness'],
    ['sub:worker-long-node', NODE_LONG],
    ['sub:pool-mixed-order', 'codex'],
    ['sub:pool-rev-order', 'codex'],
  ]) {
    const desk = deskById(deskId);
    assert.ok(desk, `Expected desk ${deskId}`);
    assert.equal(desk.props['data-host-offline'], 'true');
    const plate = officeMounted.findAll((el) => String(el.props?.className || '').includes('gtd-office-nameplate'), desk)[0];
    assert.ok(plate && String(plate.props.className).includes('w-fit') && !String(plate.props.className).includes('w-[100px]'), `${deskId} nameplate must allow dynamic fit width`);
    const slot = officeMounted.findAll((el) => String(el.props?.className || '').includes('gtd-office-host-slot'), desk)[0];
    assert.ok(slot && String(slot.props.className).includes('min-h-4') && !/(?:^|\s)h-4(?:\s|$)/.test(String(slot.props.className)), `${deskId} host slot must use min-h-4 for wrapped height`);
    const badge = officeMounted.findAll((el) => el.props?.['data-target-offline'] === 'true', desk)[0];
    assert.ok(badge, `${deskId} must render offline badge`);
    assert.equal(officeMounted.textOf(badge), expectedLabel);
    assert.equal(String(badge.props.className).includes('overflow-hidden'), false, `${deskId} wrapped offline badge must NOT hide overflow`);
    assert.ok(String(badge.props.className).includes('whitespace-normal'), `${deskId} offline badge must wrap`);
    const labelSpan = badge.children.find((c) => c?.tag === 'span');
    assert.ok(labelSpan && String(labelSpan.props.className).includes('[overflow-wrap:anywhere]') && !String(labelSpan.props.className).includes('truncate'), `${deskId} offline badge span must wrap instead of truncate`);
  }

  // Heterogeneous offline pool must stay 目标离线 without fabricating a host name
  const heteroDesk = deskById('sub:pool-hetero');
  const heteroBadge = officeMounted.findAll((el) => el.props?.['data-target-offline'] === 'true', heteroDesk)[0];
  assert.equal(officeMounted.textOf(heteroBadge), '目标离线');

  // Online desk badge keeps truncate class for long-online compatibility
  const ctrlDesk = deskById('sub:ctrl-online');
  const ctrlBadge = officeMounted.findAll((el) => el.props?.['data-target-host'] === 'antigravity', ctrlDesk)[0];
  const ctrlSpan = ctrlBadge.children.find((c) => c?.tag === 'span');
  assert.ok(String(ctrlSpan?.props?.className || '').includes('truncate'));
  officeMounted.unmount();

  // Line-count ratchet verification
  assert.ok(countFileLines(path.join(PROJECT_ROOT, 'src/ui/lib/binding-status.ts')) <= 800);
  assert.ok(countFileLines(path.join(PROJECT_ROOT, 'src/ui/components/TeamOffice.tsx')) <= 800);
});

test('Issue #484: resolveHostAvailability recognizes online Center centerHostId for ephemeral roles without host_runtimes row while preserving offline and runtime_unavailable boundaries', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-center-host-484-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { TeamOffice } from '@/components/TeamOffice';
      export { TeamSheet } from '@/components/TeamSheet';
      export { RoleDetailSheet } from '@/components/RoleDetailSheet';
      export { describeRoleBindingDisplay, resolveHostAvailability, resolveRoleHostAvailability } from '@/lib/role-binding-display';
      export { getRoleReadiness, isTargetHostOffline } from '@/lib/binding-status';
    `,
  });

  const nowMs = Date.now();
  // Remote peer codex is the ONLY entry in host_runtimes; online Center antigravity does not write heartbeats.
  const remoteOnlyRuntimes = [
    {
      nodeId: NODE_PEER,
      hostId: 'codex',
      online: true,
      status: 'online',
      runtimeAvailable: true,
      lastHeartbeatAt: nowMs - 3_000,
      ttlMs: 90_000,
    },
  ];

  // AC-1: nodeId='', hostId === centerHostId, controlOnline !== false -> online (even with remote-only host_runtimes)
  const centerAvail = ui.resolveHostAvailability(
    { nodeId: '', hostId: 'antigravity' },
    remoteOnlyRuntimes,
    { centerNodeId: NODE_CENTER, centerHostId: 'antigravity', controlOnline: true, nowMs }
  );
  assert.deepEqual(centerAvail, {
    state: 'online',
    offline: false,
    runtimeUnavailable: false,
    lastHeartbeatAt: 0,
  });

  // Generic (non-hardcoded) centerHostId works identically (AC-4)
  const customCenterAvail = ui.resolveHostAvailability(
    { nodeId: '', hostId: 'Custom-IDE' },
    remoteOnlyRuntimes,
    { centerNodeId: NODE_CENTER, centerHostId: 'custom-ide', controlOnline: true, nowMs }
  );
  assert.equal(customCenterAvail.state, 'online');
  assert.equal(customCenterAvail.offline, false);

  // AC-2 negative cases:
  // 2a. nodeId='' and hostId !== centerHostId (absent from active host_runtimes) -> offline
  const otherHostOffline = ui.resolveHostAvailability(
    { nodeId: '', hostId: 'deepseek-harness' },
    remoteOnlyRuntimes,
    { centerNodeId: NODE_CENTER, centerHostId: 'antigravity', controlOnline: true, nowMs }
  );
  assert.equal(otherHostOffline.state, 'offline');
  assert.equal(otherHostOffline.offline, true);

  // 2b. nodeId non-empty !== centerNodeId without heartbeat -> offline even when hostId === centerHostId
  const remoteSameHostOffline = ui.resolveHostAvailability(
    { nodeId: 'node:remote-anti-484', hostId: 'antigravity' },
    remoteOnlyRuntimes,
    { centerNodeId: NODE_CENTER, centerHostId: 'antigravity', controlOnline: true, nowMs }
  );
  assert.equal(remoteSameHostOffline.state, 'offline');
  assert.equal(remoteSameHostOffline.offline, true);

  // AC-3 boundary cases:
  // 3a. controlOnline === false disables online Center exemption
  const centerOfflineAvail = ui.resolveHostAvailability(
    { nodeId: '', hostId: 'antigravity' },
    remoteOnlyRuntimes,
    { centerNodeId: NODE_CENTER, centerHostId: 'antigravity', controlOnline: false, nowMs }
  );
  assert.equal(centerOfflineAvail.state, 'offline');
  assert.equal(centerOfflineAvail.offline, true);

  // 3b. Matching local host entry with runtimeAvailable=false continues to return runtime_unavailable
  const localUnavailableRuntimes = [
    ...remoteOnlyRuntimes,
    {
      nodeId: NODE_CENTER,
      hostId: 'antigravity',
      online: false,
      status: 'online',
      runtimeAvailable: false,
      lastHeartbeatAt: nowMs - 2_000,
      ttlMs: 90_000,
    },
  ];
  const centerUnavailableAvail = ui.resolveHostAvailability(
    { nodeId: '', hostId: 'antigravity' },
    localUnavailableRuntimes,
    { centerNodeId: NODE_CENTER, centerHostId: 'antigravity', controlOnline: true, nowMs }
  );
  assert.equal(centerUnavailableAvail.state, 'runtime_unavailable');
  assert.equal(centerUnavailableAvail.offline, false);
  assert.equal(centerUnavailableAvail.runtimeUnavailable, true);

  // Ephemeral role with explicit hostId='antigravity' and empty nodeId across display, readiness, and UI components
  const ephemCenterRole = makeSub({
    id: 'sub:challenger-484',
    name: 'Challenger',
    unit: 'Challenger',
    role: 'custom',
    routeMode: 'ephemeral',
    lifecycle: 'ephemeral',
    nodeId: '',
    hostId: 'antigravity',
    model: 'pro',
    specialist: {
      readOnly: true,
      triggerStage: 'stage:judge',
      cleanupPolicy: 'archive',
      maxRounds: 2,
      builtinTemplate: 'challenger',
    },
  });
  const ephemOfflineOther = makeSub({
    id: 'sub:ephem-offline-484',
    name: 'RemoteReviewer',
    unit: 'RemoteReviewer',
    role: 'custom',
    routeMode: 'ephemeral',
    lifecycle: 'ephemeral',
    nodeId: '',
    hostId: 'deepseek-harness',
    model: 'pro',
  });

  const baseCtx = {
    thisWindowConvId: SECRET_CONV_THIS,
    localNodeId: NODE_CENTER,
    localHostId: 'antigravity',
    centerNodeId: NODE_CENTER,
    centerHostId: 'antigravity',
    hostRuntimes: remoteOnlyRuntimes,
    controlOnline: true,
    isThinClient: false,
    nowMs,
  };

  const roleAvail = ui.resolveRoleHostAvailability({ sub: ephemCenterRole, ...baseCtx });
  assert.equal(roleAvail.state, 'online');
  assert.equal(roleAvail.offline, false);
  assert.equal(roleAvail.runtimeUnavailable, false);

  const roleDisplay = ui.describeRoleBindingDisplay({ sub: ephemCenterRole, ...baseCtx });
  assert.equal(roleDisplay.host.label, 'antigravity');
  assert.equal(roleDisplay.host.offline, false);
  assert.equal(roleDisplay.host.availability, 'online');
  assert.equal(roleDisplay.description.includes('目标离线'), false);

  const readiness = ui.getRoleReadiness(ephemCenterRole, null, remoteOnlyRuntimes, {
    centerNodeId: NODE_CENTER,
    centerHostId: 'antigravity',
    controlOnline: true,
    nowMs,
  });
  assert.equal(readiness.state, 'ready');
  assert.equal(readiness.label, '已就绪');

  assert.equal(
    ui.isTargetHostOffline(ephemCenterRole, remoteOnlyRuntimes, {
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      controlOnline: true,
      nowMs,
    }),
    false
  );
  assert.equal(
    ui.isTargetHostOffline(ephemOfflineOther, remoteOnlyRuntimes, {
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      controlOnline: true,
      nowMs,
    }),
    true
  );

  // TeamOffice active guest desk for Challenger must NOT show 离线
  const subs = [ephemCenterRole, ephemOfflineOther];
  const officeMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: subs.map((s) => makeAgent(s)),
      blocked: new Set(),
      subscriptions: new Map(subs.map((s) => [s.id, s])),
      ephemeralSpecialists: [
        {
          subscriptionId: ephemCenterRole.id,
          scopeKey: ephemCenterRole.scopeKey,
          repo: ephemCenterRole.repo,
          name: ephemCenterRole.name,
          unit: ephemCenterRole.unit,
          enabled: true,
          model: 'pro',
          nodeId: '',
          hostId: 'antigravity',
          specialist: ephemCenterRole.specialist,
          isTemplate: false,
          activeGuest: {
            active: true,
            issueNumber: 484,
            round: 1,
            maxRounds: 2,
            deadlineMs: nowMs + 60_000,
          },
        },
        {
          subscriptionId: ephemOfflineOther.id,
          scopeKey: ephemOfflineOther.scopeKey,
          repo: ephemOfflineOther.repo,
          name: ephemOfflineOther.name,
          unit: ephemOfflineOther.unit,
          enabled: true,
          model: 'pro',
          nodeId: '',
          hostId: 'deepseek-harness',
          specialist: {
            readOnly: true,
            triggerStage: 'stage:judge',
            cleanupPolicy: 'archive',
            maxRounds: 2,
            builtinTemplate: '',
          },
          isTemplate: false,
          activeGuest: {
            active: true,
            issueNumber: 485,
            round: 1,
            maxRounds: 2,
            deadlineMs: nowMs + 60_000,
          },
        },
      ],
      channelAccountAvatars: {},
      hostRuntimes: remoteOnlyRuntimes,
      pendingRebinds: [],
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      ...baseCtx,
      conversationTitles: {},
      onInspect: () => {},
      onQueue: () => {},
      onOpenRoleDetail: () => {},
      onOpenBindDialog: () => {},
    }
  );
  const challengerDesk = officeMounted.findAll(
    (el) => el.tag === 'button' && el.props?.['data-desk'] === ephemCenterRole.id
  )[0];
  assert.ok(challengerDesk, 'Expected Challenger desk in TeamOffice');
  assert.equal(challengerDesk.props['data-host-offline'], undefined);
  assert.equal(challengerDesk.props['data-host-availability'], 'online');
  assert.equal(officeMounted.textOf(challengerDesk).includes('离线'), false);

  const remoteOtherDesk = officeMounted.findAll(
    (el) => el.tag === 'button' && el.props?.['data-desk'] === ephemOfflineOther.id
  )[0];
  assert.ok(remoteOtherDesk, 'Expected RemoteReviewer desk in TeamOffice');
  assert.equal(remoteOtherDesk.props['data-host-offline'], 'true');
  officeMounted.unmount();

  // TeamSheet shows Challenger ready and RemoteReviewer offline
  const teamMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamSheet, p)),
    {
      open: true,
      onOpenChange: () => {},
      subscriptions: subs,
      bindingWait: null,
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      thisWindowHasRole: true,
      conversationTitles: {},
      ...baseCtx,
      pendingRebinds: [],
      onBindThisWindow: () => {},
      onOpenBindDialog: () => {},
      onOpenRoleDetail: () => {},
      onOpenCreateCustom: () => {},
    }
  );
  const rows = teamMounted.findAll((el) => el.props?.role === 'button');
  const challengerRow = rows.find((r) => teamMounted.textOf(r).includes('Challenger'));
  const remoteOtherRow = rows.find((r) => teamMounted.textOf(r).includes('RemoteReviewer'));
  assert.ok(challengerRow && remoteOtherRow);
  assert.ok(teamMounted.textOf(challengerRow).includes('已就绪'));
  assert.equal(teamMounted.textOf(challengerRow).includes('目标离线'), false);
  assert.ok(teamMounted.textOf(remoteOtherRow).includes('目标离线'));
  teamMounted.unmount();

  // RoleDetailSheet uses effectiveCenterHostId (falls back to hostInfo.id on non-thin-client)
  const detailMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleDetailSheet, p)),
    {
      sub: ephemCenterRole,
      repos: ['acme/app'],
      occupancies: [],
      conversationTitles: {},
      bindingWait: null,
      hostInfo: { id: 'antigravity', name: 'Antigravity' },
      centerNodeId: NODE_CENTER,
      centerHostId: '',
      localNodeId: NODE_CENTER,
      controlOnline: true,
      isThinClient: false,
      hostRuntimes: remoteOnlyRuntimes,
      pendingRebinds: [],
      thisWindowConvId: SECRET_CONV_THIS,
      activeTab: 'overview',
      onTabChange: () => {},
      onClose: () => {},
      onOpenBindDialog: () => {},
      onUnbind: () => {},
      onOpenHumanChannel: () => {},
      onSaveSub: async () => {},
      onDeleteSub: async () => {},
    }
  );
  const detailText = detailMounted.textOf();
  assert.ok(detailText.includes('已就绪'));
  assert.equal(detailText.includes('目标离线'), false);
  detailMounted.unmount();

  // AC-4: no hardcoded Challenger or antigravity special-casing in resolveHostAvailability
  const displayLibSrc = readSrc('src/ui/lib/role-binding-display.ts');
  const fnMatch = displayLibSrc.match(/export function resolveHostAvailability\([\s\S]*?\n\}/);
  assert.ok(fnMatch, 'Expected resolveHostAvailability source');
  assert.equal(/challenger|antigravity/i.test(fnMatch[0]), false, 'resolveHostAvailability must not hardcode Challenger or antigravity');
});

test('Issue #484 Judge regressions: expired/explicitly offline local Center rows, same-hostId remote isolation & case-insensitivity, and empty hostRuntimes vs omitted', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-center-host-484-reg-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { TeamOffice } from '@/components/TeamOffice';
      export { TeamSheet } from '@/components/TeamSheet';
      export { RoleDetailSheet } from '@/components/RoleDetailSheet';
      export { describeRoleBindingDisplay, resolveHostAvailability, resolveRoleHostAvailability } from '@/lib/role-binding-display';
      export { getRoleReadiness, isTargetHostOffline } from '@/lib/binding-status';
    `,
  });

  const hbAt = 1_700_000_000_000;
  const freshLocalRow = {
    nodeId: NODE_CENTER,
    hostId: 'antigravity',
    online: true,
    status: 'online',
    runtimeAvailable: true,
    lastHeartbeatAt: hbAt,
    ttlMs: 90_000,
  };
  const baseCtx = { centerNodeId: NODE_CENTER, centerHostId: 'antigravity', controlOnline: true };

  // 1. Expired (90000ms, 90001ms) and explicitly offline (status='offline' or online=false) local Center entries must NOT be forced online when target nodeId is empty
  assert.equal(
    ui.resolveHostAvailability({ nodeId: '', hostId: 'antigravity' }, [freshLocalRow], { ...baseCtx, nowMs: hbAt + 89_999 }).state,
    'online'
  );
  for (const expiredOffset of [90_000, 90_001]) {
    const expiredRes = ui.resolveHostAvailability(
      { nodeId: '', hostId: 'antigravity' },
      [freshLocalRow],
      { ...baseCtx, nowMs: hbAt + expiredOffset }
    );
    assert.equal(expiredRes.state, 'offline', `Expected offline at TTL+${expiredOffset}ms`);
    assert.equal(expiredRes.offline, true);
    assert.equal(expiredRes.lastHeartbeatAt, hbAt);
  }
  const statusOfflineRes = ui.resolveHostAvailability(
    { nodeId: '', hostId: 'antigravity' },
    [{ ...freshLocalRow, status: 'offline' }],
    { ...baseCtx, nowMs: hbAt + 1_000 }
  );
  assert.equal(statusOfflineRes.state, 'offline');
  assert.equal(statusOfflineRes.offline, true);

  const onlineFalseRes = ui.resolveHostAvailability(
    { nodeId: '', hostId: 'antigravity' },
    [{ ...freshLocalRow, online: false }],
    { ...baseCtx, nowMs: hbAt + 1_000 }
  );
  assert.equal(onlineFalseRes.state, 'offline');
  assert.equal(onlineFalseRes.offline, true);

  // Preserve compatibility: explicit nodeId bound to online Center remains online after TTL
  assert.equal(
    ui.resolveHostAvailability(
      { nodeId: NODE_CENTER, hostId: 'antigravity' },
      [freshLocalRow],
      { ...baseCtx, nowMs: hbAt + 95_000 }
    ).offline,
    false
  );

  // 2. Same-hostId remote peer must NOT override local evidence, and case-insensitive matching applies to heartbeat rows too
  const localUnavailPlusRemoteOnline = [
    { ...freshLocalRow, online: false, runtimeAvailable: false },
    { nodeId: NODE_PEER, hostId: 'antigravity', online: true, status: 'online', runtimeAvailable: true, lastHeartbeatAt: hbAt, ttlMs: 90_000 },
  ];
  assert.equal(
    ui.resolveHostAvailability({ nodeId: '', hostId: 'antigravity' }, localUnavailPlusRemoteOnline, { ...baseCtx, nowMs: hbAt + 1_000 }).state,
    'runtime_unavailable',
    'Online remote peer with same hostId must not override local runtime_unavailable'
  );
  assert.equal(
    ui.resolveHostAvailability({ nodeId: '', hostId: 'Antigravity' }, [{ ...freshLocalRow, online: false, runtimeAvailable: false }], { ...baseCtx, nowMs: hbAt + 1_000 }).state,
    'runtime_unavailable',
    'Mixed-case target hostId must still match local runtime_unavailable row'
  );

  const remoteUnavailOnly = [
    { nodeId: NODE_PEER, hostId: 'antigravity', online: false, status: 'online', runtimeAvailable: false, lastHeartbeatAt: hbAt, ttlMs: 90_000 },
  ];
  assert.equal(
    ui.resolveHostAvailability({ nodeId: '', hostId: 'antigravity' }, remoteUnavailOnly, { ...baseCtx, nowMs: hbAt + 1_000 }).state,
    'online',
    'Remote-only runtime_unavailable with same hostId must not poison online Center when local row is absent'
  );
  assert.equal(
    ui.resolveHostAvailability({ nodeId: NODE_PEER, hostId: 'antigravity' }, remoteUnavailOnly, { ...baseCtx, nowMs: hbAt + 1_000 }).state,
    'runtime_unavailable',
    'Explicit remote nodeId must still follow that remote node heartbeat'
  );
  assert.equal(
    ui.resolveHostAvailability({ nodeId: NODE_PEER, hostId: 'Antigravity' }, localUnavailPlusRemoteOnline, { ...baseCtx, nowMs: hbAt + 1_000 }).state,
    'online',
    'Explicit remote nodeId with healthy remote heartbeat remains online'
  );

  // 3. Empty hostRuntimes ([]) vs omitted (undefined) vs empty target ({ nodeId: '', hostId: '' })
  const unrelatedRemote = [
    { nodeId: NODE_PEER, hostId: 'codex', online: true, status: 'online', runtimeAvailable: true, lastHeartbeatAt: hbAt, ttlMs: 90_000 },
  ];
  for (const runtimes of [[], unrelatedRemote]) {
    const otherTarget = ui.resolveHostAvailability(
      { nodeId: '', hostId: 'deepseek-harness' },
      runtimes,
      { ...baseCtx, nowMs: hbAt + 1_000 }
    );
    assert.equal(otherTarget.state, 'offline', `Unregistered host must be offline for runtimes length=${runtimes.length}`);
    assert.equal(otherTarget.offline, true);

    const centerOffline = ui.resolveHostAvailability(
      { nodeId: '', hostId: 'antigravity' },
      runtimes,
      { centerNodeId: NODE_CENTER, centerHostId: 'antigravity', controlOnline: false, nowMs: hbAt + 1_000 }
    );
    assert.equal(centerOffline.state, 'offline', `controlOnline=false must be offline for runtimes length=${runtimes.length}`);
    assert.equal(centerOffline.offline, true);
  }
  assert.equal(
    ui.resolveHostAvailability({ nodeId: '', hostId: 'antigravity' }, [], { ...baseCtx, nowMs: hbAt + 1_000 }).state,
    'online'
  );
  assert.equal(
    ui.resolveHostAvailability({ nodeId: '', hostId: '' }, [], { centerNodeId: NODE_CENTER, centerHostId: 'antigravity', controlOnline: false, nowMs: hbAt + 1_000 }).state,
    'online'
  );
  assert.equal(
    ui.resolveHostAvailability({ nodeId: '', hostId: 'deepseek-harness' }, undefined, { ...baseCtx, nowMs: hbAt + 1_000 }).state,
    'online'
  );

  // UI regression across TeamOffice, TeamSheet, and RoleDetailSheet when local Center heartbeat is expired vs local CLI unavailable
  const challengerSub = makeSub({
    id: 'sub:challenger-484-reg',
    name: 'Challenger',
    unit: 'Challenger',
    role: 'custom',
    routeMode: 'ephemeral',
    lifecycle: 'ephemeral',
    nodeId: '',
    hostId: 'antigravity',
    model: 'pro',
    specialist: {
      readOnly: true,
      triggerStage: 'stage:judge',
      cleanupPolicy: 'archive',
      maxRounds: 2,
      builtinTemplate: 'challenger',
    },
  });
  const expiredCtx = {
    thisWindowConvId: SECRET_CONV_THIS,
    localNodeId: NODE_CENTER,
    localHostId: 'antigravity',
    centerNodeId: NODE_CENTER,
    centerHostId: 'antigravity',
    hostRuntimes: [freshLocalRow],
    controlOnline: true,
    isThinClient: false,
    nowMs: hbAt + 90_001,
  };
  assert.equal(ui.resolveRoleHostAvailability({ sub: challengerSub, ...expiredCtx }).state, 'offline');

  const officeExpired = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: [makeAgent(challengerSub)],
      blocked: new Set(),
      subscriptions: new Map([[challengerSub.id, challengerSub]]),
      ephemeralSpecialists: [
        {
          subscriptionId: challengerSub.id,
          scopeKey: challengerSub.scopeKey,
          repo: challengerSub.repo,
          name: challengerSub.name,
          unit: challengerSub.unit,
          enabled: true,
          model: 'pro',
          nodeId: '',
          hostId: 'antigravity',
          specialist: challengerSub.specialist,
          isTemplate: false,
          activeGuest: {
            active: true,
            issueNumber: 484,
            round: 1,
            maxRounds: 2,
            deadlineMs: hbAt + 120_000,
          },
        },
      ],
      channelAccountAvatars: {},
      pendingRebinds: [],
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      ...expiredCtx,
      conversationTitles: {},
      onInspect: () => {},
      onQueue: () => {},
      onOpenRoleDetail: () => {},
      onOpenBindDialog: () => {},
    }
  );
  const expiredDesk = officeExpired.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === challengerSub.id)[0];
  assert.equal(expiredDesk.props['data-host-offline'], 'true');
  assert.ok(officeExpired.textOf(expiredDesk).includes('离线'));
  assert.equal(officeExpired.textOf(expiredDesk).includes('忙碌'), false);
  officeExpired.unmount();

  const teamExpired = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamSheet, p)),
    {
      open: true,
      onOpenChange: () => {},
      subscriptions: [challengerSub],
      bindingWait: null,
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      thisWindowHasRole: true,
      conversationTitles: {},
      ...expiredCtx,
      pendingRebinds: [],
      onBindThisWindow: () => {},
      onOpenBindDialog: () => {},
      onOpenRoleDetail: () => {},
      onOpenCreateCustom: () => {},
    }
  );
  const expiredRow = teamExpired.findAll((el) => el.props?.role === 'button').find((r) => teamExpired.textOf(r).includes('Challenger'));
  assert.ok(expiredRow && teamExpired.textOf(expiredRow).includes('目标离线'));
  assert.equal(teamExpired.textOf(expiredRow).includes('已就绪'), false);
  teamExpired.unmount();

  const detailExpired = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleDetailSheet, p)),
    {
      sub: challengerSub,
      repos: ['acme/app'],
      occupancies: [],
      conversationTitles: {},
      bindingWait: null,
      hostInfo: { id: 'antigravity', name: 'Antigravity' },
      ...expiredCtx,
      pendingRebinds: [],
      activeTab: 'overview',
      onTabChange: () => {},
      onClose: () => {},
      onOpenBindDialog: () => {},
      onUnbind: () => {},
      onOpenHumanChannel: () => {},
      onSaveSub: async () => {},
      onDeleteSub: async () => {},
    }
  );
  const detailExpiredText = detailExpired.textOf();
  assert.ok(detailExpiredText.includes('目标离线'));
  assert.equal(detailExpiredText.includes('已就绪'), false);
  detailExpired.unmount();

  // TeamSheet and TeamOffice fallback to localHostId when centerHostId is omitted on non-Thin-Client
  const fallbackTeam = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamSheet, p)),
    {
      open: true,
      onOpenChange: () => {},
      subscriptions: [challengerSub],
      bindingWait: null,
      thisWindow: { convId: SECRET_CONV_THIS, source: 'host', identifiedAt: 1 },
      thisWindowHasRole: true,
      conversationTitles: {},
      localNodeId: NODE_CENTER,
      localHostId: 'antigravity',
      centerNodeId: NODE_CENTER,
      centerHostId: '',
      hostRuntimes: unrelatedRemote,
      controlOnline: true,
      isThinClient: false,
      pendingRebinds: [],
      onBindThisWindow: () => {},
      onOpenBindDialog: () => {},
      onOpenRoleDetail: () => {},
      onOpenCreateCustom: () => {},
    }
  );
  const fallbackRow = fallbackTeam.findAll((el) => el.props?.role === 'button').find((r) => fallbackTeam.textOf(r).includes('Challenger'));
  assert.ok(fallbackRow && fallbackTeam.textOf(fallbackRow).includes('已就绪'));
  assert.equal(fallbackTeam.textOf(fallbackRow).includes('目标离线'), false);
  fallbackTeam.unmount();
});
