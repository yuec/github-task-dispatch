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
  await waitB2Text((txt) => txt.includes('目标离线'));
  const ctrlOfflineDesk = appB2.findAll((el) => el.props?.['data-desk'] === 'sub:ctrl')[0];
  assert.ok(ctrlOfflineDesk, 'Expected Control desk when offline');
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
