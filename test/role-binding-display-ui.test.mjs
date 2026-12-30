import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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
    ['src/ui/components/RoleBindingBadge.tsx', 800],
    ['src/ui/components/TeamOffice.tsx', 800],
    ['src/ui/lib/binding-status.ts', 800],
    ['src/ui/components/TeamSheet.tsx', 800],
    ['src/ui/components/RoleDetailSheet.tsx', 800],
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
  assert.equal(dUnboundOffline.description, '待绑定窗口 | 指定端侧 offline-cli | 目标离线');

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

  // 7. bindingWindowTitle never exposes full conversationId
  assert.equal(ui.bindingWindowTitle('', {}), '固定窗口（远端节点）');
  assert.equal(ui.bindingWindowTitle(SECRET_CONV_THIS, { [SECRET_CONV_THIS]: `Title ${SECRET_CONV_THIS}` }), SECRET_CONV_THIS.slice(0, 8));
  assert.equal(ui.bindingWindowTitle(SECRET_CONV_THIS, { [SECRET_CONV_THIS]: 'Control Main' }), 'Control Main');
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
