import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { MIDDLE_DOT, PROJECT_ROOT } from './helpers/host-target-ui-harness.mjs';
import { bundleThinClientUiHarness } from './helpers/thin-client-ui-harness.mjs';

const SCOPE_ALPHA = 'github.com|default|acme/alpha';
const SCOPE_BETA = 'github.com|default|acme/beta';

test('Boundary: isTargetHostOffline, isBoundToLocalWindow, TeamOffice/TeamSheet/RoleDetailSheet remote windowBound, and hooks scopeKey passthrough', async (t) => {
  const ui = await bundleThinClientUiHarness(t);

  // 1. isTargetHostOffline boundary cases
  const centerNodeId = 'node:center00001111';
  const controlSub = { nodeId: centerNodeId, hostId: 'antigravity' };
  assert.equal(
    ui.isTargetHostOffline(controlSub, [], { centerNodeId, controlOnline: true }),
    false,
    'Online Center with empty hostRuntimes must NOT mark Control as 目标离线'
  );
  assert.equal(
    ui.isTargetHostOffline(controlSub, [], { centerNodeId, controlOnline: false }),
    true,
    'Offline Center with empty hostRuntimes must mark target offline'
  );
  assert.equal(
    ui.isTargetHostOffline(
      { nodeId: '', hostId: 'offline-thin' },
      [{ nodeId: centerNodeId, hostId: 'antigravity', online: true, status: 'online' }],
      { centerNodeId, controlOnline: true }
    ),
    true,
    'Legacy nodeId="" pointing to offline Thin Client must NOT be exempted'
  );

  // 2. isBoundToLocalWindow boundary cases
  assert.equal(ui.isBoundToLocalWindow({ conversationId: '', boundNodeId: centerNodeId }, 'c1', 'n1', true), false);
  assert.equal(ui.isBoundToLocalWindow({ conversationId: 'c1', boundNodeId: centerNodeId }, 'c1', 'n1', true), false);
  assert.equal(ui.isBoundToLocalWindow({ conversationId: 'c1', boundNodeId: centerNodeId }, 'c1', '', true), false);
  assert.equal(ui.isBoundToLocalWindow({ conversationId: 'c1', boundNodeId: 'n1' }, 'c1', 'n1', true), true);
  assert.equal(ui.isBoundToLocalWindow({ conversationId: 'c1', boundNodeId: '' }, 'c1', '', false), true);

  // 3. Remote bound (windowBound: true, conversationId: '') in TeamOffice / TeamSheet / RoleDetailSheet
  const remoteControlSub = {
    id: 'sub:ctrl',
    repo: 'acme/alpha',
    scopeKey: SCOPE_ALPHA,
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: '',
    windowBound: true,
    boundNodeId: centerNodeId,
    boundHostId: 'antigravity',
    nodeId: centerNodeId,
    hostId: 'antigravity',
    maxConcurrent: 1,
    model: 'inherit',
    fallbackModels: [],
    playbookPath: '',
    promptTemplate: '',
    cooldownSec: 20,
    rules: { itemKinds: ['issue'], allLabels: [], anyLabels: [], excludeLabels: [], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: [] },
    poolMembers: [],
  };
  const remotePoolSub = {
    id: 'sub:pool',
    repo: 'acme/alpha',
    scopeKey: SCOPE_ALPHA,
    name: 'WorkerPool',
    unit: 'Worker',
    role: 'worker',
    enabled: true,
    routeMode: 'pool',
    conversationId: '',
    windowBound: true,
    maxConcurrent: 1,
    model: 'inherit',
    fallbackModels: [],
    playbookPath: '',
    promptTemplate: '',
    cooldownSec: 20,
    rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: [] },
    poolMembers: [
      {
        memberId: 'worker-b',
        unit: 'Worker-B',
        windowMode: 'bound',
        conversationId: '',
        windowBound: true,
        boundNodeId: centerNodeId,
        boundHostId: 'antigravity',
        model: 'inherit',
        fallbackModels: [],
        modelFamily: '',
        capabilities: [],
        maxConcurrent: 1,
        enabled: true,
      },
    ],
  };

  // Fallback resolveRepoAgentStates must use windowBound so status is idle (not unbound)
  const fallbackAgents = ui.resolveRepoAgentStates({
    repo: 'acme/alpha',
    scopeKey: SCOPE_ALPHA,
    subscriptions: [remoteControlSub, remotePoolSub],
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
  });
  assert.equal(fallbackAgents[0].status, 'idle');
  assert.equal(fallbackAgents[1].status, 'idle');
  assert.equal(fallbackAgents[1].memberStates[0].status, 'idle');

  const officeMounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: fallbackAgents,
      blocked: new Set(),
      subscriptions: new Map([
        [remoteControlSub.id, remoteControlSub],
        [remotePoolSub.id, remotePoolSub],
      ]),
      channelAccountAvatars: {},
      hostRuntimes: [],
      centerNodeId,
      localNodeId: 'node:thin1',
      controlOnline: true,
      isThinClient: true,
      thisWindow: { convId: 'conv-thin', source: 'host', identifiedAt: 0 },
      onOpenTeam: () => {},
      onInspect: () => {},
      onQueue: () => {},
    }
  );
  t.after(() => officeMounted.unmount());
  const teamBtn = officeMounted.findAll(
    (el) => el.tag === 'button' && officeMounted.textOf(el).includes('管理团队')
  )[0];
  assert.ok(teamBtn);
  assert.equal(teamBtn.props?.['aria-label'], '管理团队', 'Remote bound roles must NOT be counted in pendingTeamCount');
  assert.equal(officeMounted.textOf().includes('待绑定'), false);
  assert.equal(officeMounted.textOf().includes('目标离线'), false);
  officeMounted.unmount();

  const teamSheetMounted = ui.__mount(
    (p) => ui.createElement(ui.TeamSheet, p),
    {
      open: true,
      onOpenChange: () => {},
      subscriptions: [remoteControlSub, remotePoolSub],
      bindingWait: null,
      thisWindow: { convId: 'conv-thin', source: 'host', identifiedAt: 0 },
      thisWindowHasRole: false,
      conversationTitles: {},
      hostRuntimes: [],
      centerNodeId,
      localNodeId: 'node:thin1',
      controlOnline: true,
      isThinClient: true,
      onBindThisWindow: () => {},
      onOpenBindDialog: () => {},
      onOpenRoleDetail: () => {},
      onOpenCreateCustom: () => {},
    }
  );
  t.after(() => teamSheetMounted.unmount());
  const teamSheetText = teamSheetMounted.textOf();
  assert.match(teamSheetText, /固定窗口（远端节点）/);
  assert.match(teamSheetText, /已就绪/);
  assert.equal(teamSheetText.includes('待绑定'), false);
  teamSheetMounted.unmount();

  const detailMounted = ui.__mount(
    (p) => ui.createElement(ui.RoleDetailSheet, p),
    {
      sub: remoteControlSub,
      repos: ['acme/alpha'],
      occupancies: [],
      conversationTitles: {},
      bindingWait: null,
      centerNodeId,
      localNodeId: 'node:thin1',
      controlOnline: true,
      isThinClient: true,
      hostRuntimes: [],
      thisWindowConvId: 'conv-thin',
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
  assert.match(detailText, /固定窗口（远端节点）/);
  assert.match(detailText, /解除/, 'RoleDetailSheet must keep 解除 button visible for remote bound role');
  assert.equal(detailText.includes('待绑定'), false);

  detailMounted.update({
    sub: remotePoolSub,
    repos: ['acme/alpha'],
    occupancies: [],
    conversationTitles: {},
    bindingWait: null,
    centerNodeId,
    localNodeId: 'node:thin1',
    controlOnline: true,
    isThinClient: true,
    hostRuntimes: [],
    thisWindowConvId: 'conv-thin',
    activeTab: 'overview',
    onTabChange: () => {},
    onClose: () => {},
    onOpenBindDialog: () => {},
    onUnbind: () => {},
    onOpenHumanChannel: () => {},
    onSaveSub: async () => {},
    onDeleteSub: async () => {},
  });
  const poolDetailText = detailMounted.textOf();
  assert.match(poolDetailText, /固定窗口（远端节点）/);
  assert.match(poolDetailText, /解除/, 'RoleDetailSheet must keep 解除 button visible for remote bound pool member');
  detailMounted.unmount();

  // 4. Verify useWindowHandshake passes activeScopeKey on all 4 ui_get_state call sites & blocks fake toast on CONTROL_WRITE_PENDING
  const handshakeCalls = [];
  const handshakeToasts = [];
  let hsHook = null;
  const hsMount = ui.__mount(
    (p) => {
      hsHook = ui.useWindowHandshake(p);
      return null;
    },
    {
      state: {
        controlMode: 'thin-client',
        localNodeId: 'node:thin1',
        config: { repos: [], subscriptions: [remoteControlSub] },
      },
      activeScopeKey: SCOPE_BETA,
      activeRepo: 'acme/beta',
      thisWindow: { convId: 'conv-thin', source: 'host', identifiedAt: 0 },
      appRef: { current: { sendMessage: async () => ({ isError: false }) } },
      paneNonceRef: { current: 'nonce-1' },
      paneIdentifiedConvRef: { current: null },
      verifiedConvIdRef: { current: '' },
      setPaneIdentifiedConv: () => {},
      setErrorMsg: () => {},
      setChangingRepo: () => {},
      onOpenRoleDetailById: () => {},
      onCloseActivitySheet: () => {},
      beginBusy: () => 1,
      endBusy: () => {},
      callUiTool: async (name, args) => {
        handshakeCalls.push({ name, args });
        if (name === 'ui_get_state') {
          return {
            config: { repos: [], subscriptions: [] },
            identifiedSession: { nonce: 'nonce-1', conversationId: 'conv-found', identifiedAt: Date.now() },
          };
        }
        if (name === 'ui_save_subscription' || name === 'ui_bind_conversation') {
          return { ok: false, code: 'CONTROL_WRITE_PENDING' };
        }
        return { ok: true };
      },
      applyNextState: () => {},
      toast: (tArg) => handshakeToasts.push(tArg),
    }
  );
  t.after(() => hsMount.unmount());
  await hsHook.recheckIdentifyWindow();
  assert.ok(
    handshakeCalls.filter((c) => c.name === 'ui_get_state').length >= 2 &&
      handshakeCalls.filter((c) => c.name === 'ui_get_state').every((c) => c.args?.scopeKey === SCOPE_BETA),
    'All probeIdentifyNonce ui_get_state calls must forward activeScopeKey'
  );
  await hsHook.handleUnbind({ subscriptionId: remoteControlSub.id, memberId: '', label: 'Control', currentMode: 'bound', currentConvId: '' });
  assert.equal(handshakeToasts.some((tArg) => String(tArg?.title || tArg).includes('已解除')), false);
  await hsHook.handleSwitchWindowMode({ subscriptionId: remoteControlSub.id, memberId: '', label: 'Control', currentMode: 'bound', currentConvId: '' }, 'bound', 'conv-thin');
  assert.equal(handshakeToasts.some((tArg) => String(tArg?.title || tArg).includes('已绑定到窗口')), false);
  hsMount.unmount();

  // Trigger bind-wait recheckTruthSource + completeMatchedBinding (other 2 ui_get_state sites)
  let hsBindHook = null;
  const hsMountBind = ui.__mount(
    (p) => {
      hsBindHook = ui.useWindowHandshake(p);
      return null;
    },
    {
      state: {
        controlMode: 'thin-client',
        localNodeId: 'node:thin1',
        config: { repos: [], subscriptions: [remoteControlSub] },
      },
      activeScopeKey: SCOPE_BETA,
      activeRepo: 'acme/beta',
      thisWindow: { convId: '', source: '', identifiedAt: 0 },
      appRef: { current: { sendMessage: async () => ({ isError: false }) } },
      paneNonceRef: { current: 'nonce-bind-1' },
      paneIdentifiedConvRef: { current: null },
      verifiedConvIdRef: { current: '' },
      setPaneIdentifiedConv: () => {},
      setErrorMsg: () => {},
      setChangingRepo: () => {},
      onOpenRoleDetailById: () => {},
      onCloseActivitySheet: () => {},
      beginBusy: () => 1,
      endBusy: () => {},
      callUiTool: async (name, args) => {
        handshakeCalls.push({ name, args });
        if (name === 'ui_wait_handshake') {
          return { ok: true, matched: false, cancelled: true, reason: 'shutdown' };
        }
        if (name === 'ui_get_state') {
          return {
            currentConversationId: args?.conversationId || '',
            config: {
              repos: [],
              subscriptions: [{ ...remoteControlSub, conversationId: 'conv-bound-new' }],
            },
          };
        }
        return { ok: true };
      },
      applyNextState: () => {},
      toast: (tArg) => handshakeToasts.push(tArg),
    }
  );
  t.after(() => hsMountBind.unmount());
  await hsBindHook.startBindCurrentHandshake({
    subscriptionId: remoteControlSub.id,
    memberId: '',
    label: 'Control',
    currentMode: 'bound',
    currentConvId: '',
  });
  hsMountBind.settle();
  await new Promise((r) => setTimeout(r, 40));
  const hsStateCalls = handshakeCalls.filter((c) => c.name === 'ui_get_state');
  assert.ok(hsStateCalls.length >= 4, `Expected all 4 ui_get_state call sites in useWindowHandshake, got ${hsStateCalls.length}`);
  assert.ok(hsStateCalls.every((c) => c.args?.scopeKey === SCOPE_BETA), 'All 4 useWindowHandshake ui_get_state calls must pass activeScopeKey');
  hsMountBind.unmount();

  // 4b. Verify 4s polling in useWorkspacePolling forwards activeScopeKey to ui_get_state
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const pollTimers = [];
  globalThis.setInterval = (fn, ms) => {
    const id = pollTimers.length + 1;
    pollTimers.push({ id, fn, ms });
    return id;
  };
  globalThis.clearInterval = () => {};
  try {
    const pollCalls = [];
    const pollMount = ui.__mount(
      (p) => {
        ui.useWorkspacePolling(p);
        return null;
      },
      {
        state: {
          controlMode: 'thin-client',
          connectionState: 'online',
          readonlySnapshot: false,
          hostInfo: { id: 'codex', name: 'Codex', capabilities: { dispatchTransport: 'pull-only' } },
          config: { repos: [], subscriptions: [] },
        },
        activeScopeKey: SCOPE_BETA,
        activeRepo: 'acme/beta',
        showRepoWorkspace: true,
        shouldLivePoll: true,
        thisWindowConvId: 'conv-thin',
        canMessageConversation: true,
        appRef: { current: null },
        stateRef: { current: null },
        activeScopeKeyRef: { current: SCOPE_BETA },
        activeRepoRef: { current: 'acme/beta' },
        verifiedConvIdRef: { current: 'conv-thin' },
        stateEpochRef: { current: 1 },
        pollInFlightRef: { current: false },
        busyOpsCountRef: { current: 0 },
        dispatchTogglingRef: { current: false },
        callUiTool: async (name, args) => {
          pollCalls.push({ name, args });
          return { config: { repos: [], subscriptions: [] } };
        },
        applyNextState: () => {},
      }
    );
    const poll4s = pollTimers.find((tItem) => tItem.ms === 4000);
    assert.ok(poll4s, 'useWorkspacePolling must register 4s poll timer');
    await poll4s.fn();
    assert.ok(
      pollCalls.some((c) => c.name === 'ui_get_state' && c.args?.scopeKey === SCOPE_BETA),
      '4s polling must pass activeScopeKey to ui_get_state'
    );
    pollMount.unmount();
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }

  // 4c. Verify useRoleManager blocks fake success toasts on CONTROL_WRITE_PENDING
  const rmToasts = [];
  let rmHook = null;
  const rmMount = ui.__mount(
    (p) => {
      rmHook = ui.useRoleManager(p);
      return null;
    },
    {
      state: { config: { repos: [], subscriptions: [remoteControlSub] } },
      activeScopeKey: SCOPE_ALPHA,
      activeRepo: 'acme/alpha',
      activeSubs: [remoteControlSub],
      setErrorMsg: () => {},
      beginBusy: () => 1,
      endBusy: () => {},
      callUiTool: async () => ({ ok: false, code: 'CONTROL_WRITE_PENDING' }),
      applyNextState: () => {},
      toast: (tArg) => rmToasts.push(tArg),
    }
  );
  t.after(() => rmMount.unmount());
  await rmHook.handleSaveSub(remoteControlSub);
  await rmHook.handleDeleteSub(remoteControlSub.id);
  await rmHook.handleSyncFactoryDrift();
  assert.equal(rmToasts.some((tArg) => String(tArg?.title || tArg).includes('已保存')), false);
  assert.equal(rmToasts.some((tArg) => String(tArg?.title || tArg).includes('已移除')), false);
  assert.equal(rmToasts.some((tArg) => String(tArg?.title || tArg).includes('已同步')), false);
  assert.ok(rmToasts.every((tArg) => String(tArg?.description || '').includes('Wave 2')));
  rmMount.unmount();

  // 4d. B2 regression: online -> offlineFallback across applyNextState / connectAndLoadInitialState / refreshState must set controlOnline: false and stop exempting Center
  const onlineBoundaryState = {
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    controlOnline: true,
    centerNodeId,
    localNodeId: 'node:thin1',
    currentConversationId: 'conv-thin',
    sessionRepo: 'acme/alpha',
    sessionScopeKey: SCOPE_ALPHA,
    activeScopeKey: SCOPE_ALPHA,
    hostRuntimes: [],
    config: {
      version: 3,
      dispatchEnabled: true,
      repos: [{ scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', enabled: true }],
      subscriptions: [remoteControlSub],
    },
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
    agentStates: fallbackAgents,
    syncSummary: { lastPollAt: Date.now() },
    lastSyncedAt: Date.now(),
  };
  let shouldFailGetState = false;
  ui.__mockAppControl.toolHandler = async ({ name }) => {
    if (name === 'ui_get_state') {
      if (shouldFailGetState) throw new Error('CONTROL_UNREACHABLE');
      return { content: [{ type: 'text', text: JSON.stringify(onlineBoundaryState) }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };
  let sessionHook = null;
  const sessionMount = ui.__mount(
    () => {
      sessionHook = ui.useMcpSession({ onInitialFocus: () => false, toast: () => {} });
      return null;
    },
    {}
  );
  t.after(() => sessionMount.unmount());
  const waitSession = async (pred) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      sessionMount.settle();
      if (pred(sessionHook?.state)) return sessionHook.state;
      await new Promise((r) => setTimeout(r, 15));
    }
    sessionMount.settle();
    return sessionHook?.state;
  };
  const onlineLoaded = await waitSession((s) => s?.connectionState === 'online');
  assert.equal(onlineLoaded?.controlOnline, true);
  assert.equal(
    ui.isTargetHostOffline(remoteControlSub, [], { centerNodeId, controlOnline: onlineLoaded?.controlOnline }),
    false
  );

  // refreshState catch -> offlineFallback must set controlOnline: false
  shouldFailGetState = true;
  await sessionHook.refreshState();
  const afterRefreshFail = await waitSession((s) => s?.connectionState === 'control_offline');
  assert.equal(afterRefreshFail?.controlOnline, false, 'refreshState catch must set controlOnline: false');
  assert.equal(
    ui.isTargetHostOffline(remoteControlSub, [], { centerNodeId, controlOnline: afterRefreshFail?.controlOnline }),
    true,
    'Offline Center must NOT remain exempted after refreshState catch'
  );

  // Recover to online, then connectAndLoadInitialState catch -> offlineFallback must set controlOnline: false
  shouldFailGetState = false;
  await sessionHook.handleRetryConnect();
  const recovered = await waitSession((s) => s?.connectionState === 'online');
  assert.equal(recovered?.controlOnline, true);
  shouldFailGetState = true;
  await sessionHook.handleRetryConnect();
  const afterConnectFail = await waitSession((s) => s?.connectionState === 'control_offline');
  assert.equal(afterConnectFail?.controlOnline, false, 'connectAndLoadInitialState catch must set controlOnline: false');
  assert.equal(
    ui.isTargetHostOffline(remoteControlSub, [], { centerNodeId, controlOnline: afterConnectFail?.controlOnline }),
    true
  );

  // applyNextState offline snapshot with omitted controlOnline must set controlOnline: false
  sessionHook.applyNextState(onlineBoundaryState);
  await waitSession((s) => s?.connectionState === 'online');
  sessionHook.applyNextState({
    ...onlineBoundaryState,
    connectionState: 'control_offline',
    readonlySnapshot: true,
    controlOnline: undefined,
  });
  const afterApplyOffline = await waitSession((s) => s?.connectionState === 'control_offline');
  assert.equal(afterApplyOffline?.controlOnline, false, 'applyNextState offline snapshot must set controlOnline: false');
  sessionMount.unmount();

  // App-level regression: online Control -> offline snapshot (even if controlOnline omitted) marks Control 目标离线
  const appOnlineState = {
    ...onlineBoundaryState,
    auth: { ok: false, error: 'gh auth expired' },
  };
  shouldFailGetState = false;
  ui.__mockAppControl.toolHandler = async ({ name }) => {
    if (name === 'ui_get_state') {
      return { content: [{ type: 'text', text: JSON.stringify(appOnlineState) }] };
    }
    if (name === 'ui_action') {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            controlMode: 'thin-client',
            connectionState: 'control_offline',
            readonlySnapshot: true,
            state: {
              ...appOnlineState,
              connectionState: 'control_offline',
              readonlySnapshot: true,
              controlOnline: undefined,
            },
          }),
        }],
      };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };
  const appB2 = ui.__mount(
    () => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))),
    {}
  );
  t.after(() => appB2.unmount());
  const waitB2Text = async (pred) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      appB2.settle();
      if (pred(appB2.textOf())) return appB2.textOf();
      await new Promise((r) => setTimeout(r, 15));
    }
    appB2.settle();
    return appB2.textOf();
  };
  await waitB2Text((txt) => txt.includes('acme/alpha'));
  const ctrlOnlineDesk = appB2.findAll((el) => el.props?.['data-desk'] === 'sub:ctrl')[0];
  assert.ok(ctrlOnlineDesk, 'Expected Control desk when online');
  assert.equal(
    appB2.findAll((el) => el.props?.['data-target-offline'] !== undefined, ctrlOnlineDesk).length,
    0,
    'Online Control desk must not have data-target-offline'
  );
  const recheckBtn = appB2.findAll((el) => el.tag === 'button' && appB2.textOf(el).includes('重新检查'))[0];
  assert.ok(recheckBtn, 'Expected 重新检查 button in health alert');
  appB2.clickElement(recheckBtn);
  await waitB2Text(
    (txt) =>
      txt.includes('离线') &&
      appB2.findAll((el) => el.props?.['data-desk'] === 'sub:ctrl' && el.props?.['data-host-offline'] === 'true').length >= 1
  );
  const ctrlOfflineDesk = appB2.findAll((el) => el.props?.['data-desk'] === 'sub:ctrl')[0];
  assert.ok(ctrlOfflineDesk, 'Expected Control desk when offline');
  assert.equal(ctrlOfflineDesk.props['data-host-offline'], 'true');
  assert.ok(appB2.textOf(ctrlOfflineDesk).includes('离线'));
  assert.ok(appB2.textOf(ctrlOfflineDesk).includes('antigravity'));
  assert.ok(String(ctrlOfflineDesk.props['aria-label'] || '').includes('目标离线: antigravity'));
  assert.ok(
    appB2.findAll((el) => el.props?.['data-target-offline'] === 'true', ctrlOfflineDesk).length >= 1,
    'Offline Center must mark Control desk data-target-offline="true"'
  );
  appB2.unmount();

  // 4e. B3 regression: TeamOffice currentTarget useMemo must recompute when localNodeId or isThinClient changes
  const sharedConvControl = { ...remoteControlSub, conversationId: 'conv-shared', boundNodeId: centerNodeId };
  const unboundPlanner = {
    ...remoteControlSub,
    id: 'sub:planner',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
  };
  const b3Agents = ui.resolveRepoAgentStates({
    repo: 'acme/alpha',
    scopeKey: SCOPE_ALPHA,
    subscriptions: [sharedConvControl, unboundPlanner],
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
  });
  const b3PropsBase = {
    agents: b3Agents,
    blocked: new Set(),
    subscriptions: new Map([
      [sharedConvControl.id, sharedConvControl],
      [unboundPlanner.id, unboundPlanner],
    ]),
    channelAccountAvatars: {},
    hostRuntimes: [],
    centerNodeId,
    thisWindow: { convId: 'conv-shared', source: 'host', identifiedAt: 0 },
    onOpenTeam: () => {},
    onInspect: () => {},
    onQueue: () => {},
    onOpenRoleDetail: () => {},
    onOpenBindDialog: () => {},
  };
  const b3Mounted = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    { ...b3PropsBase, localNodeId: centerNodeId, isThinClient: false }
  );
  t.after(() => b3Mounted.unmount());
  assert.match(b3Mounted.textOf(), /切换本窗口为 Planner/, 'When localNodeId matches boundNodeId, currentTarget is Control');
  b3Mounted.update({ ...b3PropsBase, localNodeId: 'node:thin1', isThinClient: true });
  b3Mounted.settle();
  assert.match(b3Mounted.textOf(), /绑定本窗口为 Planner/, 'When localNodeId/isThinClient changes without convId/subscriptions change, currentTarget must recompute to null');
  b3Mounted.unmount();

  // 5. Verify built dist/app.html (if present) contains zero U+00B7 middle-dots
  const distHtmlPath = path.join(PROJECT_ROOT, 'dist', 'app.html');
  if (fs.existsSync(distHtmlPath)) {
    const html = fs.readFileSync(distHtmlPath, 'utf8');
    assert.equal(html.includes(MIDDLE_DOT), false, 'dist/app.html must contain zero U+00B7 middle-dot');
  }
});

test('Boundary: resolveRoleHostDisplay truth table, TeamOffice/TeamSheet/RoleDetailSheet alignment, offline safety, and useMcpSession centerHostId cache fallback', async (t) => {
  const ui = await bundleThinClientUiHarness(t);
  const centerNodeId = 'node:center00001111';
  const codexNodeId = 'node:codex00002222';
  const baseRules = {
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
  };
  const mkSub = (overrides = {}) => ({
    id: overrides.id || 'sub:role',
    repo: 'acme/alpha',
    scopeKey: SCOPE_ALPHA,
    name: overrides.name || 'Role',
    unit: overrides.unit || 'Role',
    role: overrides.role || 'custom',
    enabled: overrides.enabled !== false,
    routeMode: overrides.routeMode || 'per-role',
    conversationId: overrides.conversationId ?? '',
    windowBound: overrides.windowBound,
    boundNodeId: overrides.boundNodeId ?? '',
    boundHostId: overrides.boundHostId ?? '',
    nodeId: overrides.nodeId ?? '',
    hostId: overrides.hostId ?? '',
    maxConcurrent: 1,
    model: 'inherit',
    fallbackModels: [],
    playbookPath: '',
    promptTemplate: '',
    cooldownSec: 20,
    rules: baseRules,
    poolMembers: overrides.poolMembers || [],
  });
  const mkMember = (overrides = {}) => ({
    memberId: overrides.memberId || 'm-1',
    unit: overrides.unit || 'Worker-1',
    windowMode: overrides.windowMode || 'bound',
    conversationId: overrides.conversationId ?? '',
    windowBound: overrides.windowBound,
    boundNodeId: overrides.boundNodeId ?? '',
    boundHostId: overrides.boundHostId ?? '',
    nodeId: overrides.nodeId ?? '',
    hostId: overrides.hostId ?? '',
    model: 'inherit',
    fallbackModels: [],
    modelFamily: '',
    capabilities: [],
    maxConcurrent: 1,
    enabled: overrides.enabled !== false,
  });

  // 1. Explicit configuration & cross-node inheritance guard
  assert.deepEqual(
    ui.resolveRoleHostDisplay({
      sub: mkSub({ nodeId: centerNodeId, hostId: 'antigravity' }),
      member: mkMember({ nodeId: codexNodeId, hostId: '' }),
      centerNodeId,
      centerHostId: 'antigravity',
      hostRuntimes: [{ nodeId: codexNodeId, hostId: 'codex', online: true, status: 'online' }],
      controlOnline: true,
    }),
    { label: codexNodeId, source: 'explicit', offline: false, rawNodeId: codexNodeId, rawHostId: '' },
    'Member targeting another node must NOT inherit parent sub.hostId or guess hostId from hostRuntimes'
  );

  assert.deepEqual(
    ui.resolveRoleHostDisplay({
      sub: mkSub({ nodeId: centerNodeId, hostId: '' }),
      centerNodeId,
      centerHostId: 'antigravity',
      hostRuntimes: [],
      controlOnline: true,
    }),
    { label: 'antigravity', source: 'center-default', offline: false, rawNodeId: centerNodeId, rawHostId: '' },
    'Explicit centerNodeId with empty hostId resolves to centerHostId when available'
  );

  // 2. Bound roles without explicit nodeId/hostId
  assert.deepEqual(
    ui.resolveRoleHostDisplay({
      sub: mkSub({ routeMode: 'per-role', windowBound: true, boundNodeId: centerNodeId, boundHostId: 'antigravity' }),
      centerNodeId,
      centerHostId: 'antigravity',
      hostRuntimes: [{ nodeId: codexNodeId, hostId: 'codex', online: true, status: 'online' }],
      controlOnline: true,
    }),
    { label: 'antigravity', source: 'bound', offline: false, rawNodeId: '', rawHostId: '' }
  );

  assert.deepEqual(
    ui.resolveRoleHostDisplay({
      sub: mkSub({ routeMode: 'per-role', windowBound: true, boundNodeId: codexNodeId, boundHostId: '' }),
      centerNodeId,
      centerHostId: 'antigravity',
      hostRuntimes: [],
      controlOnline: true,
    }),
    { label: codexNodeId, source: 'bound', offline: true, rawNodeId: '', rawHostId: '' },
    'Remote boundNodeId with empty boundHostId must NOT fall back to centerHostId and must report offline when missing from hostRuntimes'
  );
  assert.deepEqual(
    ui.resolveRoleHostDisplay({
      sub: mkSub({ routeMode: 'per-role', windowBound: true, boundNodeId: codexNodeId, boundHostId: '' }),
      centerNodeId,
      centerHostId: 'antigravity',
      hostRuntimes: [{ nodeId: codexNodeId, hostId: 'codex', online: true, status: 'online' }],
      controlOnline: true,
    }),
    { label: codexNodeId, source: 'bound', offline: false, rawNodeId: '', rawHostId: '' },
    'Remote boundNodeId with online hostRuntimes entry must report online without falling back to centerHostId'
  );

  // 3. Ephemeral, notify-only, active-pane, unbound per-role/member, disabled
  assert.deepEqual(
    ui.resolveRoleHostDisplay({
      sub: mkSub({ routeMode: 'ephemeral', enabled: false }),
      centerNodeId,
      centerHostId: 'antigravity',
      hostRuntimes: [{ nodeId: codexNodeId, hostId: 'codex', online: true, status: 'online' }],
      controlOnline: true,
    }),
    { label: 'antigravity', source: 'center-default', offline: false, rawNodeId: '', rawHostId: '' },
    'Disabled ephemeral role retains centerHostId display without false offline alert'
  );
  assert.equal(
    ui.resolveRoleHostDisplay({
      sub: mkSub({ routeMode: 'notify-only' }),
      centerNodeId,
      centerHostId: 'antigravity',
    }).label,
    'antigravity'
  );
  assert.equal(
    ui.resolveRoleHostDisplay({
      sub: mkSub({ routeMode: 'ephemeral' }),
      centerNodeId,
      centerHostId: '',
    }).label,
    '',
    'Empty centerHostId must yield empty label (never hardcode antigravity)'
  );
  assert.equal(
    ui.resolveRoleHostDisplay({
      sub: mkSub({ routeMode: 'active-pane' }),
      centerNodeId,
      centerHostId: 'antigravity',
    }).label,
    ''
  );
  assert.equal(
    ui.resolveRoleHostDisplay({
      sub: mkSub({ routeMode: 'per-role', windowBound: false }),
      centerNodeId,
      centerHostId: 'antigravity',
    }).label,
    ''
  );

  // 4. Offline safety redline: control_online vs control_offline & legacy offline-thin
  assert.equal(
    ui.resolveRoleHostDisplay({
      sub: mkSub({ routeMode: 'ephemeral' }),
      centerNodeId,
      centerHostId: 'antigravity',
      hostRuntimes: [{ nodeId: codexNodeId, hostId: 'codex', online: true, status: 'online' }],
      controlOnline: false,
    }).offline,
    false,
    'Implicit nodeId="" / hostId="" role must NOT be flagged offline even when controlOnline=false'
  );
  assert.equal(
    ui.resolveRoleHostDisplay({
      sub: mkSub({ routeMode: 'per-role', nodeId: centerNodeId, hostId: 'antigravity' }),
      centerNodeId,
      centerHostId: 'antigravity',
      hostRuntimes: [],
      controlOnline: false,
    }).offline,
    true,
    'Explicit Center-bound role must be flagged offline when controlOnline=false'
  );
  assert.equal(
    ui.resolveRoleHostDisplay({
      sub: mkSub({ routeMode: 'per-role', nodeId: '', hostId: 'offline-thin' }),
      centerNodeId,
      centerHostId: 'antigravity',
      hostRuntimes: [{ nodeId: codexNodeId, hostId: 'codex', online: true, status: 'online' }],
      controlOnline: true,
    }).offline,
    true,
    'Legacy explicit hostId="offline-thin" must remain flagged offline'
  );

  // 5. Pool parent aggregation: homogeneous vs mixed vs disabled member
  const mixedPoolSub = mkSub({
    id: 'sub:mixed-pool',
    name: 'Worker',
    unit: 'Worker',
    role: 'worker',
    routeMode: 'pool',
    windowBound: true,
    poolMembers: [
      mkMember({ memberId: 'worker-a', unit: 'Worker-A', windowMode: 'bound', windowBound: true, boundNodeId: codexNodeId, boundHostId: 'codex', nodeId: codexNodeId, hostId: 'codex' }),
      mkMember({ memberId: 'worker-b', unit: 'Worker-B', windowMode: 'ephemeral', windowBound: false }),
      mkMember({ memberId: 'worker-c', unit: 'Worker-C', windowMode: 'bound', windowBound: false }),
    ],
  });
  assert.equal(
    ui.resolveRoleHostDisplay({ sub: mixedPoolSub, centerNodeId, centerHostId: 'antigravity' }).label,
    '',
    'Mixed-host pool parent must return empty label'
  );

  const homogeneousEphemPool = mkSub({
    id: 'sub:ephem-pool',
    name: 'EphemWorker',
    unit: 'Worker',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [
      mkMember({ memberId: 'w1', unit: 'Worker-1', windowMode: 'ephemeral' }),
      mkMember({ memberId: 'w2', unit: 'Worker-2', windowMode: 'ephemeral' }),
      mkMember({ memberId: 'w3', unit: 'Worker-3', windowMode: 'bound', nodeId: codexNodeId, hostId: 'codex', enabled: false }),
    ],
  });
  assert.equal(
    ui.resolveRoleHostDisplay({ sub: homogeneousEphemPool, centerNodeId, centerHostId: 'antigravity' }).label,
    'antigravity',
    'Pool with all enabled members resolving to antigravity (ignoring disabled codex member) must display antigravity'
  );

  const homogeneousCodexPool = mkSub({
    id: 'sub:codex-pool',
    name: 'CodexWorker',
    unit: 'Worker',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [
      mkMember({ memberId: 'c1', unit: 'Worker-1', windowMode: 'bound', nodeId: codexNodeId, hostId: 'codex', windowBound: true, boundNodeId: codexNodeId, boundHostId: 'codex' }),
      mkMember({ memberId: 'c2', unit: 'Worker-2', windowMode: 'ephemeral', nodeId: codexNodeId, hostId: 'codex' }),
    ],
  });
  assert.equal(
    ui.resolveRoleHostDisplay({ sub: homogeneousCodexPool, centerNodeId, centerHostId: 'antigravity' }).label,
    'codex'
  );

  // 6. UI Surface alignment: TeamOffice, TeamSheet, RoleDetailSheet (including long hostId, offline label, placeholder, and 本窗 isolation)
  const longOfflineHost = 'very-long-offline-thin-client-host-identifier-0123456789';
  const implicitCtrl = mkSub({
    id: 'sub:ctrl',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    routeMode: 'per-role',
    conversationId: '',
    windowBound: true,
    boundNodeId: centerNodeId,
    boundHostId: 'antigravity',
  });
  const ephemPlanner = mkSub({
    id: 'sub:planner',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    routeMode: 'ephemeral',
  });
  const activePaneSub = mkSub({
    id: 'sub:active',
    name: 'ActivePane',
    unit: 'ActivePane',
    role: 'custom',
    routeMode: 'active-pane',
  });
  const offlineJudge = mkSub({
    id: 'sub:judge',
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    routeMode: 'per-role',
    windowBound: true,
    boundNodeId: '',
    boundHostId: longOfflineHost,
    nodeId: '',
    hostId: longOfflineHost,
  });
  const allSubs = [implicitCtrl, ephemPlanner, mixedPoolSub, homogeneousCodexPool, activePaneSub, offlineJudge];
  const onlineRuntimes = [{ nodeId: codexNodeId, hostId: 'codex', online: true, status: 'online' }];
  const agents = ui.resolveRepoAgentStates({
    repo: 'acme/alpha',
    scopeKey: SCOPE_ALPHA,
    subscriptions: [implicitCtrl, ephemPlanner, mixedPoolSub, activePaneSub, offlineJudge],
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
  });

  const office = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents,
      blocked: new Set(),
      subscriptions: new Map(allSubs.map((s) => [s.id, s])),
      channelAccountAvatars: {},
      hostRuntimes: onlineRuntimes,
      centerNodeId,
      centerHostId: 'antigravity',
      localNodeId: codexNodeId,
      controlOnline: true,
      isThinClient: true,
      thisWindow: { convId: 'conv-thin', source: 'host', identifiedAt: 0 },
      onOpenTeam: () => {},
      onInspect: () => {},
      onQueue: () => {},
    }
  );
  t.after(() => office.unmount());
  const deskHostOf = (deskId) => {
    const desk = office.findAll((el) => el.props?.['data-desk'] === deskId)[0];
    assert.ok(desk, `Expected desk ${deskId}`);
    const badge = office.findAll((el) => el.props?.['data-target-host'] !== undefined, desk)[0];
    const placeholder = office.findAll((el) => el.props?.['data-host-slot'] === 'placeholder', desk)[0];
    return { desk, badge, placeholder, text: office.textOf(desk) };
  };
  assert.equal(deskHostOf('sub:ctrl').badge?.props?.['data-target-host'], 'antigravity');
  assert.equal(deskHostOf('sub:ctrl').desk.props?.['data-this-window'], undefined, 'Control must NOT show 本窗 on Thin Client');
  assert.equal(deskHostOf('sub:planner').badge?.props?.['data-target-host'], 'antigravity');
  assert.equal(deskHostOf('sub:planner').desk.props?.['data-this-window'], undefined, 'Ephemeral Planner must NOT show 本窗');
  assert.equal(deskHostOf('worker-a').badge?.props?.['data-target-host'], 'codex');
  assert.equal(deskHostOf('worker-b').badge?.props?.['data-target-host'], 'antigravity');
  assert.equal(deskHostOf('worker-c').badge, undefined, 'Unbound bound pool member must NOT mislabel as antigravity');
  assert.ok(deskHostOf('worker-c').placeholder, 'Unbound bound pool member must keep alignment placeholder');
  assert.equal(deskHostOf('sub:active').badge, undefined, 'active-pane must NOT mislabel as antigravity');
  assert.ok(deskHostOf('sub:active').placeholder, 'active-pane must keep alignment placeholder');
  office.unmount();

  const teamSheet = ui.__mount(
    (p) => ui.createElement(ui.TeamSheet, p),
    {
      open: true,
      onOpenChange: () => {},
      subscriptions: allSubs,
      bindingWait: null,
      thisWindow: { convId: 'conv-thin', source: 'host', identifiedAt: 0 },
      thisWindowHasRole: false,
      conversationTitles: {},
      hostRuntimes: onlineRuntimes,
      centerNodeId,
      centerHostId: 'antigravity',
      localNodeId: codexNodeId,
      controlOnline: true,
      isThinClient: true,
      onBindThisWindow: () => {},
      onOpenBindDialog: () => {},
      onOpenRoleDetail: () => {},
      onOpenCreateCustom: () => {},
    }
  );
  t.after(() => teamSheet.unmount());
  const teamItems = teamSheet.findAll((el) => el.props?.className?.includes('cursor-pointer') || (el.tag === 'div' && teamSheet.textOf(el).includes('Control') && !teamSheet.textOf(el).includes('Judge')));
  assert.ok(teamItems.length >= 1);
  const teamText = teamSheet.textOf();
  assert.match(teamText, /固定窗口（远端节点）/);
  assert.match(teamText, new RegExp(`离线: ${longOfflineHost}`));
  assert.equal(teamText.includes('离线: 目标离线'), false, 'Offline badge must keep 离线: label without duplicating 目标离线');
  const teamHostBadges = teamSheet.findAll((el) => el.props?.['data-target-host'] !== undefined);
  assert.deepEqual(
    teamHostBadges.map((b) => b.props['data-target-host']),
    ['antigravity', 'antigravity', 'codex', longOfflineHost],
    'TeamSheet must render badges for Control, Planner, homogeneous codex pool, and Judge (omitting mixed pool and active-pane)'
  );
  assert.ok(String(teamHostBadges[3].props?.className || '').includes('max-w-full'), 'Long hostId badge in TeamSheet must constrain max-w-full');
  teamSheet.unmount();

  // RoleDetailSheet: mixed pool header omits single host, member rows show codex / antigravity / none
  const detailSheet = ui.__mount(
    (p) => ui.createElement(ui.RoleDetailSheet, p),
    {
      sub: mixedPoolSub,
      repos: ['acme/alpha'],
      occupancies: [],
      conversationTitles: {},
      bindingWait: null,
      centerNodeId,
      centerHostId: 'antigravity',
      localNodeId: codexNodeId,
      controlOnline: true,
      isThinClient: true,
      hostRuntimes: onlineRuntimes,
      thisWindowConvId: 'conv-thin',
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
  t.after(() => detailSheet.unmount());
  const detailMemberBadges = detailSheet.findAll((el) => el.props?.['data-target-host'] !== undefined);
  assert.deepEqual(
    detailMemberBadges.map((b) => b.props['data-target-host']),
    ['codex', 'antigravity'],
    'RoleDetailSheet mixed pool must omit parent header badge and display codex + antigravity on member rows'
  );
  // Offline Judge in RoleDetailSheet
  detailSheet.update({
    sub: offlineJudge,
    repos: ['acme/alpha'],
    occupancies: [],
    conversationTitles: {},
    bindingWait: null,
    centerNodeId,
    centerHostId: 'antigravity',
    localNodeId: codexNodeId,
    controlOnline: true,
    isThinClient: true,
    hostRuntimes: onlineRuntimes,
    thisWindowConvId: 'conv-thin',
    activeTab: 'overview',
    onTabChange: () => {},
    onClose: () => {},
    onOpenBindDialog: () => {},
    onUnbind: () => {},
    onOpenHumanChannel: () => {},
    onSaveSub: async () => {},
    onDeleteSub: async () => {},
  });
  const judgeDetailText = detailSheet.textOf();
  assert.match(judgeDetailText, new RegExp(`离线: ${longOfflineHost}`));
  assert.match(judgeDetailText, /固定窗口（远端节点）/);
  detailSheet.unmount();

  // 7. useMcpSession keepPrevCachedSnapshot preserves centerHostId when offline snapshot clears it
  let sessionRef = null;
  ui.__mockAppControl.toolHandler = async ({ name }) => {
    if (name === 'ui_get_state') {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            controlMode: 'thin-client',
            connectionState: 'online',
            readonlySnapshot: false,
            controlOnline: true,
            centerNodeId,
            centerHostId: 'antigravity',
            localNodeId: codexNodeId,
            config: { repos: [{ scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', enabled: true }], subscriptions: [implicitCtrl] },
            tasks: [],
            occupancies: [],
            dispatchLogs: [],
            lastSyncedAt: Date.now(),
          }),
        }],
      };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };
  const sessMount = ui.__mount(
    () => {
      sessionRef = ui.useMcpSession({ onInitialFocus: () => false, toast: () => {} });
      return null;
    },
    {}
  );
  t.after(() => sessMount.unmount());
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    sessMount.settle();
    if (sessionRef?.state?.centerHostId === 'antigravity') break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(sessionRef?.state?.centerHostId, 'antigravity');
  sessionRef.applyNextState({
    controlMode: 'thin-client',
    connectionState: 'control_offline',
    readonlySnapshot: true,
    controlOnline: false,
    centerNodeId,
    centerHostId: '',
    config: { repos: [], subscriptions: [] },
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
    lastSyncedAt: 0,
  });
  sessMount.settle();
  assert.equal(
    sessionRef?.state?.centerHostId,
    'antigravity',
    'keepPrevCachedSnapshot offline fallback must preserve cached centerHostId'
  );
  sessMount.unmount();
});

test('Issue #403 boundary: boundNodeId/boundHostId offline detection, runtime_unavailable separation, Center exemption, and pool aggregation', async (t) => {
  const ui = await bundleThinClientUiHarness(t);
  const centerNodeId = 'node:center00001111';
  const remoteNodeId = 'node:remote00002222';
  const baseRules = {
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
  };
  const mkSub = (overrides = {}) => ({
    id: overrides.id || 'sub:judge',
    repo: 'acme/alpha',
    scopeKey: SCOPE_ALPHA,
    name: overrides.name || 'Judge',
    unit: overrides.unit || 'Judge',
    role: overrides.role || 'judge',
    enabled: overrides.enabled !== false,
    routeMode: overrides.routeMode || 'per-role',
    conversationId: overrides.conversationId ?? '',
    windowBound: overrides.windowBound,
    boundNodeId: overrides.boundNodeId ?? '',
    boundHostId: overrides.boundHostId ?? '',
    nodeId: overrides.nodeId ?? '',
    hostId: overrides.hostId ?? '',
    maxConcurrent: 1,
    model: 'inherit',
    fallbackModels: [],
    playbookPath: '',
    promptTemplate: '',
    cooldownSec: 20,
    rules: baseRules,
    poolMembers: overrides.poolMembers || [],
  });

  // AC-1: bound remote role with empty sub.nodeId/sub.hostId and offline runtime -> offline: true
  const boundJudge = mkSub({
    id: 'sub:judge',
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    routeMode: 'per-role',
    windowBound: true,
    boundNodeId: remoteNodeId,
    boundHostId: 'codex',
    nodeId: '',
    hostId: '',
  });
  const offlineRuntimes = [
    { nodeId: centerNodeId, hostId: 'antigravity', online: true, status: 'online', runtimeAvailable: true },
    { nodeId: remoteNodeId, hostId: 'codex', online: false, status: 'offline', runtimeAvailable: false, lastHeartbeatAt: Date.now() - 180_000 },
  ];
  assert.equal(
    ui.resolveRoleHostDisplay({ sub: boundJudge, centerNodeId, centerHostId: 'antigravity', hostRuntimes: offlineRuntimes, controlOnline: true }).offline,
    true
  );
  assert.equal(
    ui.getRoleReadiness(boundJudge, null, offlineRuntimes, { centerNodeId, controlOnline: true }).state,
    'offline'
  );

  // AC-3: bound Center role with empty hostRuntimes & controlOnline=true stays online
  const boundCtrl = mkSub({
    id: 'sub:ctrl',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    windowBound: true,
    boundNodeId: centerNodeId,
    boundHostId: 'antigravity',
  });
  assert.equal(
    ui.resolveRoleHostDisplay({ sub: boundCtrl, centerNodeId, centerHostId: 'antigravity', hostRuntimes: [], controlOnline: true }).offline,
    false
  );

  // AC-4: mixed pool keeps aggregate non-offline; all-offline pool (even heterogeneous hosts) marks aggregate offline
  const mixedPool = mkSub({
    id: 'sub:worker-mixed',
    name: 'Worker',
    unit: 'Worker',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [
      { memberId: 'w-a', unit: 'Worker-A', windowMode: 'bound', windowBound: true, conversationId: '', boundNodeId: remoteNodeId, boundHostId: 'codex', model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
      { memberId: 'w-b', unit: 'Worker-B', windowMode: 'ephemeral', windowBound: false, model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
      { memberId: 'w-disabled', unit: 'Worker-Disabled', windowMode: 'bound', windowBound: true, boundNodeId: remoteNodeId, boundHostId: 'codex', model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: false },
    ],
  });
  assert.equal(
    ui.resolveRoleHostDisplay({ sub: mixedPool, centerNodeId, centerHostId: 'antigravity', hostRuntimes: offlineRuntimes, controlOnline: true }).offline,
    false
  );
  assert.equal(
    ui.getRoleReadiness(mixedPool, null, offlineRuntimes, { centerNodeId, controlOnline: true }).state,
    'ready'
  );

  const allOfflinePool = mkSub({
    id: 'sub:worker-all-off',
    name: 'WorkerOff',
    unit: 'WorkerOff',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [
      { memberId: 'w-1', unit: 'Worker-1', windowMode: 'bound', windowBound: true, conversationId: '', boundNodeId: remoteNodeId, boundHostId: 'codex', model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
      { memberId: 'w-2', unit: 'Worker-2', windowMode: 'bound', windowBound: true, conversationId: '', boundNodeId: 'node:other-off', boundHostId: 'other-cli', model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
    ],
  });
  assert.equal(
    ui.resolveRoleHostDisplay({ sub: allOfflinePool, centerNodeId, centerHostId: 'antigravity', hostRuntimes: offlineRuntimes, controlOnline: true }).offline,
    true
  );
  assert.equal(
    ui.getRoleReadiness(allOfflinePool, null, offlineRuntimes, { centerNodeId, controlOnline: true }).state,
    'offline'
  );

  // AC-2 boundary: real DB projection where runtimeAvailable=false yields online=false with status='online' and fresh TTL
  const baseNow = Date.now();
  const dbProjectedRuntimes = [
    { nodeId: centerNodeId, hostId: 'antigravity', online: false, status: 'online', runtimeAvailable: false, lastHeartbeatAt: baseNow - 5_000, ttlMs: 90_000 },
    { nodeId: remoteNodeId, hostId: 'codex', online: false, status: 'online', runtimeAvailable: false, lastHeartbeatAt: baseNow - 5_000, ttlMs: 90_000 },
  ];
  assert.equal(
    ui.isTargetHostOffline({ nodeId: remoteNodeId, hostId: 'codex' }, dbProjectedRuntimes, { centerNodeId, controlOnline: true, nowMs: baseNow }),
    false,
    'Explicit remote target with fresh status=online & runtimeAvailable=false must NOT be marked offline'
  );
  assert.equal(
    ui.resolveRoleHostDisplay({ sub: boundJudge, centerNodeId, centerHostId: 'antigravity', hostRuntimes: dbProjectedRuntimes, controlOnline: true, nowMs: baseNow }).offline,
    false
  );
  assert.equal(
    ui.getRoleReadiness(boundJudge, null, dbProjectedRuntimes, { centerNodeId, controlOnline: true, nowMs: baseNow }).label,
    'CLI 不可用'
  );
  assert.equal(
    ui.resolveRoleHostAvailability({ sub: boundCtrl, centerNodeId, centerHostId: 'antigravity', hostRuntimes: dbProjectedRuntimes, controlOnline: true, nowMs: baseNow }).state,
    'runtime_unavailable',
    'Online Center with runtimeAvailable=false must NOT drop CLI 不可用 warning'
  );
  // Exact TTL boundary equality (lastHeartbeatAt + ttlMs === nowMs) flips to offline
  assert.equal(
    ui.isTargetHostOffline({ nodeId: remoteNodeId, hostId: 'codex' }, dbProjectedRuntimes, { centerNodeId, controlOnline: true, nowMs: baseNow - 5_000 + 90_000 }),
    true
  );

  // AC-4 boundary: parent offline + online member override -> ready; parent online + all members offline -> offline
  const onlineRuntimes = [
    { nodeId: centerNodeId, hostId: 'antigravity', online: true, status: 'online', runtimeAvailable: true, lastHeartbeatAt: baseNow - 5_000, ttlMs: 90_000 },
    { nodeId: remoteNodeId, hostId: 'codex', online: false, status: 'online', runtimeAvailable: true, lastHeartbeatAt: baseNow - 120_000, ttlMs: 90_000 },
  ];
  const poolParentOffOverrideOn = mkSub({
    id: 'sub:pool-p-off',
    name: 'PoolPOff',
    unit: 'PoolPOff',
    role: 'worker',
    routeMode: 'pool',
    nodeId: remoteNodeId,
    hostId: 'codex',
    poolMembers: [
      { memberId: 'm-on', unit: 'W-On', windowMode: 'bound', windowBound: true, nodeId: centerNodeId, hostId: 'antigravity', boundNodeId: centerNodeId, boundHostId: 'antigravity', model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
      { memberId: 'm-off', unit: 'W-Off', windowMode: 'bound', windowBound: true, boundNodeId: remoteNodeId, boundHostId: 'codex', model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
    ],
  });
  assert.equal(
    ui.resolveRoleHostDisplay({ sub: poolParentOffOverrideOn, centerNodeId, centerHostId: 'antigravity', hostRuntimes: onlineRuntimes, controlOnline: true }).offline,
    false
  );
  assert.equal(
    ui.getRoleReadiness(poolParentOffOverrideOn, null, onlineRuntimes, { centerNodeId, controlOnline: true }).label,
    '已就绪 1/2'
  );

  const poolParentOnOverrideAllOff = mkSub({
    id: 'sub:pool-p-on',
    name: 'PoolPOn',
    unit: 'PoolPOn',
    role: 'worker',
    routeMode: 'pool',
    nodeId: centerNodeId,
    hostId: 'antigravity',
    poolMembers: [
      { memberId: 'm-exp', unit: 'W-Exp', windowMode: 'bound', windowBound: true, nodeId: remoteNodeId, hostId: 'codex', boundNodeId: remoteNodeId, boundHostId: 'codex', model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
      { memberId: 'm-miss', unit: 'W-Miss', windowMode: 'bound', windowBound: true, nodeId: 'node:missing-403', hostId: 'other-cli', boundNodeId: 'node:missing-403', boundHostId: 'other-cli', model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
    ],
  });
  assert.equal(
    ui.resolveRoleHostDisplay({ sub: poolParentOnOverrideAllOff, centerNodeId, centerHostId: 'antigravity', hostRuntimes: onlineRuntimes, controlOnline: true }).offline,
    true
  );
  assert.equal(
    ui.getRoleReadiness(poolParentOnOverrideAllOff, null, onlineRuntimes, { centerNodeId, controlOnline: true }).state,
    'offline'
  );

  // AC-4 boundary: all-offline homogeneous pool with mixed binding sources (bound vs explicit) preserves label regardless of order
  const boundOffMember = { memberId: 'm-bound-codex', unit: 'W-B', windowMode: 'bound', windowBound: true, conversationId: 'conv-bound-off', boundNodeId: remoteNodeId, boundHostId: 'codex', model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true };
  const explicitOffMember = { memberId: 'm-exp-codex', unit: 'W-E', windowMode: 'ephemeral', windowBound: false, nodeId: remoteNodeId, hostId: 'codex', model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true };
  for (const members of [[boundOffMember, explicitOffMember], [explicitOffMember, boundOffMember]]) {
    const sameOffMixedSource = mkSub({
      id: 'sub:pool-same-off-mixed-src',
      name: 'SameOffMixedSrc',
      unit: 'SameOffMixedSrc',
      role: 'worker',
      routeMode: 'pool',
      poolMembers: members,
    });
    const res = ui.resolveRoleHostDisplay({ sub: sameOffMixedSource, centerNodeId, centerHostId: 'antigravity', hostRuntimes: onlineRuntimes, controlOnline: true });
    assert.equal(res.offline, true);
    assert.equal(res.label, 'codex');
  }
});
