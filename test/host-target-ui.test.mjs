import assert from 'node:assert/strict';
import test from 'node:test';
import { countFileLines, EXPECTED_PROD_DEPENDENCIES } from '../scripts/static-hygiene.mjs';
import {
  assertSrcExists,
  bundleUiModule,
  makeRuntime,
  makeSub,
  MIDDLE_DOT,
  readSrc,
} from './helpers/host-target-ui-harness.mjs';

test('Phase 1C-3 line budgets, prod dependencies, required modules, and zero U+00B7 hygiene hold', () => {
  const pkg = JSON.parse(readSrc('package.json'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [...EXPECTED_PROD_DEPENDENCIES].sort());

  const ceilings = {
    'src/ui/App.tsx': 1223,
    'src/ui/types.ts': 1000,
    'src/ui/components/RoleStationsView.tsx': 1366,
    'src/ui/components/RoleSettingsForm.tsx': 1267,
    'src/ui/lib/status.ts': 1518,
  };
  for (const [relPath, maxLines] of Object.entries(ceilings)) {
    const text = readSrc(relPath);
    assert.ok(countFileLines(text) <= maxLines, `${relPath} exceeded ${maxLines} lines`);
    assert.equal(text.includes(MIDDLE_DOT), false, `${relPath} contains forbidden U+00B7`);
  }

  const requiredNewFiles = [
    'src/ui/types-cluster.ts',
    'src/ui/components/HostTargetSelect.tsx',
    'src/ui/components/ControlStatusBanner.tsx',
    'src/ui/components/role-settings-bindings.ts',
    'src/ui/components/settings/ControlConnectionTab.tsx',
    'test/helpers/host-target-ui-harness.mjs',
    'test/host-target-ui.test.mjs',
    'test/multi-host-control-e2e.test.mjs',
  ];
  for (const relPath of requiredNewFiles) {
    assertSrcExists(relPath);
    const text = readSrc(relPath);
    assert.ok(countFileLines(text) <= 800, `${relPath} must stay <= 800 lines (got ${countFileLines(text)})`);
    assert.equal(text.includes(MIDDLE_DOT), false, `${relPath} contains forbidden U+00B7`);
  }

  const typesClusterSrc = readSrc('src/ui/types-cluster.ts');
  for (const name of [
    'HostRuntimeItem',
    'ClusterDiagnosticItem',
    'ControlConnectionState',
    'HostTargetOption',
  ]) {
    assert.match(typesClusterSrc, new RegExp(`export\\s+(interface|type)\\s+${name}\\b`));
  }
  assert.match(readSrc('src/ui/types.ts'), /types-cluster/);
});

test('useWorkspacePolling restricts cli-session to active-pane, pauses 2s/4s/30s timers with stable refs on control_offline, and auto-recovers via backoff ui_check_health probe', async (t) => {
  const pollingSrc = readSrc('src/ui/hooks/useWorkspacePolling.ts');
  assert.equal(pollingSrc.includes('DeepSeek'), false);

  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react'; export { useWorkspacePolling } from '@/hooks/useWorkspacePolling';`
  );

  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const intervals = new Map();
  const timeouts = new Map();
  let nextTimerId = 1;
  globalThis.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => {
    intervals.delete(id);
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    // Only intercept polling/backoff timers (>= 1000ms); keep microtask waits real.
    if (Number(ms) >= 1000) {
      const id = nextTimerId++;
      timeouts.set(id, { fn: () => fn(...args), ms });
      return id;
    }
    return origSetTimeout(fn, ms, ...args);
  };
  globalThis.clearTimeout = (id) => {
    if (timeouts.has(id)) {
      timeouts.delete(id);
      return;
    }
    origClearTimeout(id);
  };
  t.after(() => {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });

  const flushIntervalsByMs = async (ms) => {
    for (const entry of [...intervals.values()]) {
      if (entry.ms === ms) await entry.fn();
    }
  };
  const flushAllTimeouts = async () => {
    const entries = [...timeouts.entries()];
    timeouts.clear();
    for (const [, entry] of entries) {
      await entry.fn();
    }
  };

  const cliCalls = [];
  const appliedStates = [];
  let failNextComplete = false;
  let healthReturnsOnline = false;
  const cliState = {
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    pendingPaneCount: 1,
    hostInfo: { id: 'cli-local', name: 'CLI Local', capabilities: { dispatchTransport: 'cli-session' } },
    config: { repos: [], subscriptions: [], dispatchEnabled: true },
  };
  const stateRef = { current: cliState };
  const activeRepoRef = { current: 'acme/app' };
  const activeScopeKeyRef = { current: 'github.com|default|acme/app' };
  const verifiedConvIdRef = { current: 'conv-cli-1' };
  const stateEpochRef = { current: 1 };
  const pollInFlightRef = { current: false };
  const busyOpsCountRef = { current: 0 };
  const dispatchTogglingRef = { current: false };
  const appRef = {
    current: {
      sendMessage: async () => ({ isError: false }),
    },
  };
  // Pass STABLE function references like App.tsx does via useCallback.
  const callUiTool = async (name, args = {}) => {
    cliCalls.push({ name, args });
    if (name === 'ui_claim_pending_dispatch') {
      return {
        ok: true,
        dispatches: [
          {
            eventKey: 'evt-cli-pane-1',
            deliveryId: 'pane-deliv-101',
            routeMode: 'active-pane',
            prompt: 'Hello active pane',
          },
        ],
      };
    }
    if (name === 'ui_complete_pending_dispatch') {
      if (failNextComplete) {
        failNextComplete = false;
        throw new Error('temporary network drop');
      }
      return { ok: true, status: 'sent' };
    }
    if (name === 'ui_check_health') {
      const next = healthReturnsOnline
        ? { ...cliState, connectionState: 'online', readonlySnapshot: false, lastSyncedAt: Date.now() }
        : { ...cliState, connectionState: 'control_offline', readonlySnapshot: true };
      return { ok: healthReturnsOnline, state: next };
    }
    if (name === 'ui_get_state') return stateRef.current;
    return { ok: true };
  };
  const applyNextState = (next) => {
    appliedStates.push(next);
    stateRef.current = next;
  };

  const makeProps = (st) => ({
    state: st,
    activeScopeKey: 'github.com|default|acme/app',
    activeRepo: 'acme/app',
    showRepoWorkspace: true,
    shouldLivePoll: true,
    thisWindowConvId: 'conv-cli-1',
    canMessageConversation: true,
    appRef,
    stateRef,
    activeScopeKeyRef,
    activeRepoRef,
    verifiedConvIdRef,
    stateEpochRef,
    pollInFlightRef,
    busyOpsCountRef,
    dispatchTogglingRef,
    callUiTool,
    applyNextState,
  });

  const m = ui.__mount((props) => {
    ui.useWorkspacePolling(props);
    return null;
  }, makeProps(cliState));
  await new Promise((r) => origSetTimeout(r, 20));

  const cliClaim = cliCalls.find((c) => c.name === 'ui_claim_pending_dispatch');
  assert.ok(cliClaim, 'cli-session sidebar with pendingPaneCount > 0 should claim active-pane');
  assert.deepEqual(cliClaim.args.routeModes, ['active-pane']);
  const cliComplete = cliCalls.find((c) => c.name === 'ui_complete_pending_dispatch');
  assert.equal(cliComplete?.args.deliveryId, 'pane-deliv-101');
  assert.equal(String(cliComplete?.args.detail || '').includes('DeepSeek'), false);

  // 2) Transitioning to control_offline with STABLE refs MUST stop 2s claim, 4s ui_get_state, and 30s heartbeat.
  const offlineState = { ...cliState, connectionState: 'control_offline', readonlySnapshot: true };
  stateRef.current = offlineState;
  cliCalls.length = 0;
  m.update(makeProps(offlineState));
  await new Promise((r) => origSetTimeout(r, 20));
  await flushIntervalsByMs(2000);
  await flushIntervalsByMs(4000);
  await flushIntervalsByMs(30_000);
  assert.equal(
    cliCalls.length,
    0,
    `Expected ZERO 2s/4s/30s interval calls during control_offline with stable refs, got: ${cliCalls.map((c) => c.name).join(', ')}`
  );
  assert.ok(timeouts.size >= 1, 'Expected backoff recovery probe timer to be scheduled while control_offline');

  // 3) Backoff probe ui_check_health auto-recovers when Control comes back online.
  healthReturnsOnline = true;
  await flushAllTimeouts();
  await new Promise((r) => origSetTimeout(r, 20));
  assert.equal(
    cliCalls.some((c) => c.name === 'ui_check_health'),
    true,
    'Expected backoff probe to call ui_check_health'
  );
  assert.equal(
    appliedStates.some((s) => s.connectionState === 'online' && s.readonlySnapshot === false),
    true,
    'Expected automatic recovery to invoke applyNextState with online state'
  );

  // 4) Returning online on pull-only host keeps full claim modes and preserves deliveryId on retry.
  const pullState = {
    ...cliState,
    connectionState: 'online',
    readonlySnapshot: false,
    hostInfo: { id: 'pull-local', name: 'Pull Host', capabilities: { dispatchTransport: 'pull-only' } },
  };
  stateRef.current = pullState;
  failNextComplete = true;
  cliCalls.length = 0;
  m.update(makeProps(pullState));
  await new Promise((r) => origSetTimeout(r, 20));
  await flushIntervalsByMs(2000);
  await new Promise((r) => origSetTimeout(r, 20));

  const pullClaim = cliCalls.find((c) => c.name === 'ui_claim_pending_dispatch');
  assert.ok(pullClaim, 'pull-only host must resume claiming when online');
  assert.equal(pullClaim.args.routeModes, undefined);
  const pullCompletes = cliCalls.filter((c) => c.name === 'ui_complete_pending_dispatch');
  assert.ok(pullCompletes.length >= 2, 'Expected retry of failed ui_complete_pending_dispatch');
  assert.equal(pullCompletes[0].args.deliveryId, 'pane-deliv-101');
  assert.equal(pullCompletes[1].args.deliveryId, 'pane-deliv-101');
  m.unmount();
});

test('src/ui/lib/status.ts drops DeepSeek copy and handles offline target hosts consistently', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { DISPATCH_STATUS_META, getRoleReadiness, isTargetHostOffline } from '@/lib/status';`
  );

  assert.equal(String(ui.DISPATCH_STATUS_META.pending_pane?.label || '').includes('DeepSeek'), false);
  assert.equal(String(ui.DISPATCH_STATUS_META.pane_claimed?.label || '').includes('DeepSeek'), false);

  const subWithNode = makeSub({
    routeMode: 'ephemeral',
    nodeId: 'node:deadbeef00001111',
    hostId: 'offline-ide',
  });
  const offlineRuntime = makeRuntime({
    nodeId: 'node:deadbeef00001111',
    hostId: 'offline-ide',
    status: 'offline',
    online: false,
  });

  const readiness = ui.getRoleReadiness(subWithNode, null, [offlineRuntime]);
  assert.match(`${readiness.state} ${readiness.label}`, /offline|离线/i);
  assert.notEqual(readiness.state, 'ready');

  // Host-only target: offline when hostRuntimes is an array (including empty []) without active match, unless hostRuntimes is omitted, target is empty, or target matches online centerHostId.
  const hostOnlySub = makeSub({ routeMode: 'ephemeral', nodeId: '', hostId: 'missing-ide' });
  const otherOnlineRuntime = makeRuntime({ nodeId: 'node:center1111', hostId: 'active-ide', online: true });
  assert.equal(ui.isTargetHostOffline(hostOnlySub, [otherOnlineRuntime]), true);
  assert.equal(ui.isTargetHostOffline(hostOnlySub, []), true);
  assert.equal(ui.isTargetHostOffline(hostOnlySub, undefined), false);
  assert.equal(ui.isTargetHostOffline(makeSub({ routeMode: 'ephemeral', nodeId: '', hostId: '' }), []), false);
  assert.equal(
    ui.isTargetHostOffline(
      makeSub({ routeMode: 'ephemeral', nodeId: '', hostId: 'active-ide' }),
      [],
      { centerHostId: 'active-ide', controlOnline: true }
    ),
    false
  );
});

test('HostTargetSelect uses single dynamic selector, no hardcoded host IDs, and does not falsely mark un-heartbeated adapters online', async (t) => {
  assertSrcExists('src/ui/components/HostTargetSelect.tsx');
  const src = readSrc('src/ui/components/HostTargetSelect.tsx');

  const selectTags = src.match(/<Select\b/g) || [];
  assert.equal(selectTags.length, 1, 'HostTargetSelect must render a single combined <Select>');
  assert.match(src, /::/);
  assert.match(src, /本机默认宿主|跟随 Control/);
  assert.match(src, /离线/);
  assert.match(src, /pull-only/);
  assert.match(src, /Collapsible|collapsible|高级/);
  for (const hostId of ["'antigravity'", "'codex'", "'deepseek-harness'"]) {
    assert.equal(src.includes(hostId), false, `HostTargetSelect must not hardcode ${hostId}`);
  }
  assert.equal(src.includes('@/components/ui/'), true);

  const ui = await bundleUiModule(
    t,
    `export { buildHostTargetOptions } from '@/components/HostTargetSelect';`
  );
  const options = ui.buildHostTargetOptions({
    controlNodeId: 'node:center00001111',
    hostInfo: { id: 'local-active', name: 'Local Active', capabilities: { dispatchTransport: 'pull-only' } },
    hostRuntimes: [
      makeRuntime({ nodeId: 'node:center00001111', hostId: 'local-active', online: true }),
    ],
    availableHostAdapters: [
      { id: 'local-active', name: 'Local Active', capabilities: { dispatchTransport: 'pull-only' } },
      { id: 'unstarted-cli', name: 'Unstarted CLI', capabilities: { dispatchTransport: 'cli-session' } },
    ],
  });
  const unstarted = options.find((o) => o.hostId === 'unstarted-cli');
  assert.ok(unstarted, 'Expected availableHostAdapters option for unstarted-cli');
  assert.equal(
    unstarted.online,
    false,
    'availableHostAdapters without an active hostRuntimes heartbeat must NOT be marked online just because controlNodeId is non-empty'
  );
});

test('RoleSettingsForm integrates HostTargetSelect, protects dirty nodeId/hostId, derives isPullOnlyHost, and locks fieldset when readonly', async (t) => {
  assertSrcExists('src/ui/components/role-settings-bindings.ts');
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react'; export { RoleSettingsForm } from '@/components/RoleSettingsForm';`
  );

  const cliRuntime = makeRuntime({
    nodeId: 'node:1111222233334444',
    hostId: 'custom-cli',
    displayName: 'Custom CLI Host',
    dispatchTransport: 'cli-session',
    online: true,
  });
  const pullHostInfo = {
    id: 'local-pull',
    name: 'Local Pull Panel',
    capabilities: { dispatchTransport: 'pull-only', uiSurface: 'mcp-apps-sidebar' },
  };
  const saved = [];

  const mounted = ui.__mount((props) => ui.createElement(ui.RoleSettingsForm, props), {
    sub: makeSub({ routeMode: 'pool', nodeId: '', hostId: '' }),
    repos: ['acme/app'],
    hostInfo: pullHostInfo,
    hostRuntimes: [cliRuntime],
    availableHostAdapters: [],
    onSave: async (payload) => saved.push(payload),
    onDelete: async () => {},
  });

  const cliOption = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['data-value'] === 'node:1111222233334444::custom-cli'
  )[0];
  assert.ok(cliOption);
  mounted.clickElement(cliOption);

  const poolOption = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-value'] === 'pool')[0];
  assert.equal(Boolean(poolOption?.props?.disabled), false);

  mounted.update({
    sub: makeSub({ routeMode: 'pool', nodeId: 'node:9999888877776666', hostId: 'polled-other' }),
    repos: ['acme/app'],
    hostInfo: pullHostInfo,
    hostRuntimes: [cliRuntime],
    availableHostAdapters: [],
    onSave: async (payload) => saved.push(payload),
    onDelete: async () => {},
  });

  mounted.submitForm(mounted.findAll((el) => el.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(saved[0].nodeId, 'node:1111222233334444');
  assert.equal(saved[0].hostId, 'custom-cli');
  mounted.unmount();

  const offlineSaved = [];
  const offlineMounted = ui.__mount((props) => ui.createElement(ui.RoleSettingsForm, props), {
    sub: makeSub({ routeMode: 'per-role', nodeId: 'node:deadbeef00001111', hostId: 'offline-ide' }),
    repos: ['acme/app'],
    hostInfo: pullHostInfo,
    hostRuntimes: [cliRuntime],
    availableHostAdapters: [],
    readonly: true,
    onSave: async (payload) => offlineSaved.push(payload),
    onDelete: async () => {},
  });
  assert.match(offlineMounted.textOf(), /离线.*offline-ide|offline-ide.*离线/);
  const fieldsets = offlineMounted.findAll((el) => el.tag === 'fieldset');
  assert.ok(fieldsets.some((fs) => Boolean(fs.props?.disabled)), 'Expected disabled fieldset when readonly=true');
  offlineMounted.unmount();
});

test('ControlStatusBanner renders single alert without duplicate error codes and ControlConnectionTab enforces https:// + expectedPubKeyFp', async (t) => {
  const bannerSrc = readSrc('src/ui/components/ControlStatusBanner.tsx');
  assert.equal(bannerSrc.includes('@/components/ui/'), true);
  for (const code of ['EPERM', 'EACCES', 'ENETUNREACH', 'salt_epoch_mismatch', 'ONE_WAY_UNREACHABLE']) {
    assert.match(bannerSrc, new RegExp(code));
  }

  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ControlStatusBanner } from '@/components/ControlStatusBanner';
     export { validateControlConnectionDraft } from '@/components/settings/ControlConnectionTab';`
  );

  const offlineMount = ui.__mount((props) => ui.createElement(ui.ControlStatusBanner, props), {
    connectionState: 'control_offline',
    readonlySnapshot: true,
    lastSyncedAt: Date.now() - 30_000,
    offlineReason: 'CONTROL_UNREACHABLE',
    diagnostics: [],
    onOpenSettings: () => {},
  });
  assert.match(offlineMount.textOf(), /离线|只读/);
  assert.match(offlineMount.textOf(), /重连/);
  offlineMount.unmount();

  const diagMount = ui.__mount((props) => ui.createElement(ui.ControlStatusBanner, props), {
    connectionState: 'online',
    readonlySnapshot: false,
    lastSyncedAt: Date.now(),
    offlineReason: '',
    diagnostics: [{ code: 'EPERM', iface: 'en0', guidance: 'Check Local Network permission' }],
    onOpenSettings: () => {},
  });
  const diagText = diagMount.textOf();
  assert.match(diagText, /EPERM \(en0\)/);
  assert.equal(diagText.match(/EPERM/g)?.length, 1, `Expected EPERM code once, got: ${diagText}`);
  diagMount.unmount();

  assert.equal(
    ui.validateControlConnectionDraft({
      discoveryMode: 'manual',
      manualUrl: 'http://192.168.1.10:49889',
      expectedPubKeyFp: '',
    }).ok,
    false
  );
  assert.equal(
    ui.validateControlConnectionDraft({
      discoveryMode: 'manual',
      manualUrl: 'https://192.168.1.10:49889',
      expectedPubKeyFp: 'bad',
    }).ok,
    false
  );
  const valid = ui.validateControlConnectionDraft({
    discoveryMode: 'manual',
    manualUrl: 'https://192.168.1.10:49889/',
    expectedPubKeyFp: 'a'.repeat(64),
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.parsed.manualUrl, 'https://192.168.1.10:49889');
});

test('useRepoOperations suppresses local Sidecar alerts and reports thin-client connection status accurately', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react'; export { useRepoOperations } from '@/hooks/useRepoOperations';`
  );

  const toasts = [];
  const applied = [];
  let hookResult = null;
  const thinOfflineState = {
    controlMode: 'thin-client',
    connectionState: 'control_offline',
    readonlySnapshot: true,
    offlineReason: 'CONTROL_UNREACHABLE',
    sidecar: { running: false, status: 'stopped', pid: 0, lastTickAt: 0 },
    auth: { ok: false, login: '', error: 'not checked locally' },
    hostInfo: { id: 'local-pull', name: 'Local Pull', capabilities: { dispatchTransport: 'pull-only', sidecarControl: 'external-managed', sidecarHost: 'managed-child' } },
    config: { repos: [{ repo: 'acme/app', scopeKey: 'github.com|default|acme/app' }], subscriptions: [], dispatchEnabled: false },
  };
  const m = ui.__mount(
    (props) => {
      hookResult = ui.useRepoOperations(props);
      return null;
    },
    {
      state: thinOfflineState,
      activeScopeKey: 'github.com|default|acme/app',
      activeRepo: 'acme/app',
      thisWindowConvId: 'conv-1',
      hasRepos: true,
      beginBusy: () => 1,
      endBusy: () => {},
      callUiTool: async (name) => {
        if (name === 'ui_check_health') {
          return {
            ok: false,
            controlMode: 'thin-client',
            connectionState: 'control_offline',
            readonlySnapshot: true,
            offlineReason: 'CONTROL_UNREACHABLE',
            state: thinOfflineState,
          };
        }
        return { ok: true };
      },
      applyNextState: (next) => applied.push(next),
      setErrorMsg: () => {},
      setFactoryInitRepo: () => {},
      toast: (arg) => toasts.push(arg),
    }
  );

  assert.equal(hookResult.healthIssue, '', 'control_offline must suppress secondary healthIssue banner');
  await hookResult.handleCheckHealth();
  assert.equal(
    toasts.some((x) => String(x?.title || '').includes('Sidecar')),
    false,
    `thin-client handleCheckHealth must NOT report Sidecar toast, got ${JSON.stringify(toasts)}`
  );
  assert.equal(
    toasts.some((x) => String(x?.title || '').includes('Control 仍处于离线状态')),
    true
  );

  // Online thin-client also suppresses local Sidecar stopped warning.
  m.update({
    state: { ...thinOfflineState, connectionState: 'online', readonlySnapshot: false, offlineReason: '', clusterRole: 'center', auth: { ok: true, login: 'octocat', error: '' } },
    activeScopeKey: 'github.com|default|acme/app',
    activeRepo: 'acme/app',
    thisWindowConvId: 'conv-1',
    hasRepos: true,
    beginBusy: () => 1,
    endBusy: () => {},
    callUiTool: async () => ({ ok: true }),
    applyNextState: (next) => applied.push(next),
    setErrorMsg: () => {},
    setFactoryInitRepo: () => {},
    toast: (arg) => toasts.push(arg),
  });
  assert.equal(hookResult.healthIssue, '');
  m.unmount();
});

test('App, views, sheets, and dialogs enforce control_offline readonly guards and 360px narrow-screen visibility', () => {
  const appSrc = readSrc('src/ui/App.tsx');
  assert.equal(appSrc.includes('noopWrite'), false, 'App.tsx must not mask readonly buttons with noopWrite');
  assert.match(appSrc, /ControlStatusBanner/);
  assert.match(appSrc, /onReleaseSlot=\{isUiReadonly \? undefined :/);
  assert.match(appSrc, /onSyncNow=\{isUiReadonly \? undefined :/);
  assert.match(appSrc, /readonly=\{isUiReadonly\}/);

  for (const relPath of [
    'src/ui/components/AppHeader.tsx',
    'src/ui/components/RepoSwitcher.tsx',
    'src/ui/components/TasksView.tsx',
    'src/ui/components/RoleStationsView.tsx',
    'src/ui/components/ActivitySheet.tsx',
    'src/ui/components/ActivityView.tsx',
    'src/ui/components/ConnectRepoView.tsx',
    'src/ui/components/WindowBindDialog.tsx',
    'src/ui/components/FactoryInitDialog.tsx',
    'src/ui/components/ChannelMessagesView.tsx',
    'src/ui/components/channel/ChannelThreadSheet.tsx',
    'src/ui/components/channel/ChannelComposer.tsx',
    'src/ui/components/BusinessFlowSheet.tsx',
  ]) {
    const src = readSrc(relPath);
    assert.match(src, /\breadonly\b/, `${relPath} must support readonly offline locking`);
  }

  const stationsSrc = readSrc('src/ui/components/RoleStationsView.tsx');
  const officeSrc = readSrc('src/ui/components/TeamOffice.tsx');
  assert.equal(
    stationsSrc.includes('hidden sm:inline-flex'),
    false,
    'RoleStationsView must NOT hide target host/offline badge on 360px-480px sidebars'
  );
  assert.equal(
    officeSrc.includes('hidden sm:inline-flex'),
    false,
    'TeamOffice must NOT hide target host/offline badge on 360px-480px sidebars'
  );
  assert.match(officeSrc, /目标离线/);
  assert.match(stationsSrc, /hostRuntimes=\{hostRuntimes\}/);
  assert.equal(stationsSrc.includes('officeExpanded'), false, 'RoleStationsView must remove officeExpanded');
  assert.equal(stationsSrc.includes('showList'), false, 'RoleStationsView must remove showList');

  const detailSrc = readSrc('src/ui/components/RoleDetailSheet.tsx');
  assert.match(detailSrc, /flex-wrap/);

  const settingsSrc = readSrc('src/ui/components/settings/SettingsDialog.tsx');
  assert.match(settingsSrc, /ControlConnectionTab/);
  assert.match(settingsSrc, /hidden.*sm:inline-flex/);
});

test('useWorkspacePolling reschedules backoff probe when pollInFlightRef is busy and keeps exact 10s -> 20s -> 30s -> 60s backoff on errors', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react'; export { useWorkspacePolling } from '@/hooks/useWorkspacePolling';`
  );

  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origDocument = globalThis.document;
  const timeouts = [];
  const intervals = new Map();
  let nextTimerId = 1;
  globalThis.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => {
    intervals.delete(id);
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (Number(ms) >= 1000) {
      const id = nextTimerId++;
      const entry = { id, fn: () => fn(...args), ms: Number(ms), cleared: false };
      timeouts.push(entry);
      return id;
    }
    return origSetTimeout(fn, ms, ...args);
  };
  globalThis.clearTimeout = (id) => {
    const hit = timeouts.find((tEntry) => tEntry.id === id);
    if (hit) {
      hit.cleared = true;
      return;
    }
    origClearTimeout(id);
  };
  const docListeners = new Map();
  let docHidden = false;
  globalThis.document = {
    get hidden() {
      return docHidden;
    },
    addEventListener(ev, fn) {
      docListeners.set(ev, fn);
    },
    removeEventListener(ev) {
      docListeners.delete(ev);
    },
  };
  t.after(() => {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    globalThis.document = origDocument;
  });

  const healthCalls = [];
  let shouldThrow = true;
  const offlineState = {
    controlMode: 'thin-client',
    connectionState: 'control_offline',
    readonlySnapshot: true,
    pendingPaneCount: 0,
    hostInfo: { id: 'pull-local', name: 'Pull Local', capabilities: { dispatchTransport: 'pull-only' } },
    config: { repos: [], subscriptions: [], dispatchEnabled: false },
  };
  const pollInFlightRef = { current: true };
  const m = ui.__mount(
    (props) => {
      ui.useWorkspacePolling(props);
      return null;
    },
    {
      state: offlineState,
      activeScopeKey: 'github.com|default|acme/app',
      activeRepo: 'acme/app',
      showRepoWorkspace: true,
      shouldLivePoll: true,
      thisWindowConvId: 'conv-1',
      canMessageConversation: true,
      appRef: { current: null },
      stateRef: { current: offlineState },
      activeScopeKeyRef: { current: 'github.com|default|acme/app' },
      activeRepoRef: { current: 'acme/app' },
      verifiedConvIdRef: { current: 'conv-1' },
      stateEpochRef: { current: 1 },
      pollInFlightRef,
      busyOpsCountRef: { current: 0 },
      dispatchTogglingRef: { current: false },
      callUiTool: async (name) => {
        if (name === 'ui_check_health') {
          healthCalls.push(Date.now());
          if (shouldThrow) throw new Error('network timeout');
          return { ok: false, state: offlineState };
        }
        return { ok: true };
      },
      applyNextState: () => {},
    }
  );
  await new Promise((r) => origSetTimeout(r, 20));

  // Initial schedule: 10_000ms
  assert.equal(timeouts.filter((x) => !x.cleared).length, 1);
  assert.equal(timeouts[0].ms, 10_000);

  // 1) Fire timer while pollInFlightRef.current === true -> must NOT call ui_check_health, MUST reschedule next timer (20_000ms)
  await timeouts[0].fn();
  assert.equal(healthCalls.length, 0, 'busy pollInFlightRef must skip ui_check_health');
  assert.equal(timeouts.filter((x) => !x.cleared).length, 2, 'busy pollInFlightRef must reschedule next timer instead of breaking chain');
  assert.equal(timeouts[1].ms, 20_000);

  // 2) Fire timer while document.hidden === true -> must NOT call ui_check_health and must NOT spin timers
  pollInFlightRef.current = false;
  docHidden = true;
  await timeouts[1].fn();
  assert.equal(healthCalls.length, 0, 'hidden document must skip ui_check_health');
  assert.equal(timeouts.length, 2, 'hidden document must pause loop until visibilitychange');

  // 3) visibilitychange back to visible resumes probing, and consecutive throws follow 30s -> 60s -> 60s (reset with fresh mount for exact full [10s, 20s, 30s, 60s, 60s])
  m.unmount();
  timeouts.length = 0;
  healthCalls.length = 0;
  docHidden = false;
  pollInFlightRef.current = false;
  shouldThrow = true;

  const m2 = ui.__mount(
    (props) => {
      ui.useWorkspacePolling(props);
      return null;
    },
    {
      state: offlineState,
      activeScopeKey: 'github.com|default|acme/app',
      activeRepo: 'acme/app',
      showRepoWorkspace: true,
      shouldLivePoll: true,
      thisWindowConvId: 'conv-1',
      canMessageConversation: true,
      appRef: { current: null },
      stateRef: { current: offlineState },
      activeScopeKeyRef: { current: 'github.com|default|acme/app' },
      activeRepoRef: { current: 'acme/app' },
      verifiedConvIdRef: { current: 'conv-1' },
      stateEpochRef: { current: 1 },
      pollInFlightRef,
      busyOpsCountRef: { current: 0 },
      dispatchTogglingRef: { current: false },
      callUiTool: async (name) => {
        if (name === 'ui_check_health') {
          healthCalls.push(Date.now());
          throw new Error('offline still');
        }
        return { ok: true };
      },
      applyNextState: () => {},
    }
  );
  await new Promise((r) => origSetTimeout(r, 20));
  for (let i = 0; i < 4; i += 1) {
    await timeouts[i].fn();
  }
  assert.equal(healthCalls.length, 4);
  assert.deepEqual(
    timeouts.map((x) => x.ms),
    [10_000, 20_000, 30_000, 60_000, 60_000],
    'Error catch branch must NOT double-increment attempt; backoff must follow 10s -> 20s -> 30s -> 60s'
  );
  m2.unmount();
});
