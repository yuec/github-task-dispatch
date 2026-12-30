import assert from 'node:assert/strict';
import test from 'node:test';
import { bundleUiModule, readSrc } from './helpers/host-target-ui-harness.mjs';
import {
  DISCONNECT_TEST_EXPORTS,
  FAKE_FP,
  FAKE_PAIR_CODE,
  loadTabUi,
  mountSettingsDialog,
  mountTab,
  findButtonByText,
} from './helpers/control-connection-ui-helpers.mjs';

test('AC-4, AC-6 & AC-8: 4s polling dirty-draft protection, double-click mutex, NO_LAN_CANDIDATE_URL, and running Apply & Restart / Thin Client clear-confirm', async (t) => {
  const ui = await loadTabUi(t);
  let resolveToggle;
  const calls = [];

  const initialProps = {
    open: true,
    controlMode: 'control',
    connectionState: 'online',
    controlServer: { enabled: false, host: '127.0.0.1', port: 0, displayName: 'OldName' },
    controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '', registryUrl: '' },
    callUiTool: (name, args) => {
      calls.push({ name, args });
      if (name === 'ui_control_server_toggle') {
        return new Promise((r) => {
          resolveToggle = r;
        });
      }
      return Promise.resolve({ ok: true });
    },
    onStateUpdated: () => {},
  };

  const m = mountTab(ui, initialProps);
  m.clickElement(findButtonByText(m, /高级自定义网络配置/));
  const nameInput = m.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-ctrl-display-name'))[0];
  const regInput = m.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-registry-url'))[0];
  const pwInput = m.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0];
  m.changeValue(nameInput, 'Dirty Name');
  m.changeValue(regInput, 'https://dirty-registry.example.com');
  m.changeValue(pwInput, 'gtd-pair://v1/userTypingInProgress');

  // Simulate 4s poll with new object references -> dirty drafts & pairingCode input MUST survive
  m.update({
    ...initialProps,
    controlServer: { enabled: false, host: '127.0.0.1', port: 0, displayName: 'PolledName' },
    controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '', registryUrl: 'https://polled.example.com' },
  });
  assert.equal(m.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-ctrl-display-name'))[0].props.value, 'Dirty Name');
  assert.equal(m.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-registry-url'))[0].props.value, 'https://dirty-registry.example.com');
  assert.equal(m.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0].props.value, 'gtd-pair://v1/userTypingInProgress');

  // Double-click start mutex: second click while in-flight must be ignored
  const startBtn = findButtonByText(m, /一键启动 Control 中心/);
  m.clickElement(startBtn);
  m.clickElement(startBtn);
  assert.equal(calls.filter((c) => c.name === 'ui_control_server_toggle').length, 1);
  resolveToggle({ ok: true, state: { config: { repos: [], subscriptions: [], dispatchEnabled: false } } });
  await new Promise((r) => setTimeout(r, 15));
  m.unmount();

  // Running Center Apply & Restart + NO_LAN_CANDIDATE_URL
  const runCalls = [];
  const runMount = mountTab(ui, {
    open: true,
    controlMode: 'control',
    connectionState: 'online',
    controlServer: { enabled: true, host: '0.0.0.0', port: 8443, displayName: 'Center' },
    controlRuntime: { listening: true, url: 'https://0.0.0.0:8443', host: '0.0.0.0', port: 8443, pid: 5, mode: 'host-managed', nodeId: 'node:1111222233334444', instanceBootId: 'b', pubKeyFp: FAKE_FP, displayName: 'Center', lastError: '' },
    callUiTool: async (name, args) => {
      runCalls.push({ name, args });
      if (name === 'ui_control_pair_create') {
        return { ok: false, code: 'NO_LAN_CANDIDATE_URL', candidateUrls: [] };
      }
      return { ok: true, peers: [] };
    },
    onStateUpdated: () => {},
  });
  await new Promise((r) => setTimeout(r, 15));
  runMount.settle();
  runMount.clickElement(findButtonByText(runMount, /^生成配对码$/));
  await new Promise((r) => setTimeout(r, 15));
  runMount.settle();
  assert.match(runMount.textOf(), /NO_LAN_CANDIDATE_URL/);
  runMount.clickElement(findButtonByText(runMount, /高级自定义网络配置/));
  runMount.clickElement(findButtonByText(runMount, /应用并重启/));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(runCalls.some((c) => c.name === 'ui_control_server_toggle' && c.args.enabled === true && c.args.host === '0.0.0.0' && c.args.port === 8443), true);
  runMount.unmount();

  // Online Thin Client clearing manualUrl + expectedPubKeyFp in Advanced section prompts confirmation
  const clearCalls = [];
  const thinClearMount = mountTab(ui, {
    open: true,
    controlMode: 'thin-client',
    connectionState: 'online',
    controlClient: { discoveryMode: 'lan', manualUrl: 'https://192.168.1.5:49889', expectedPubKeyFp: FAKE_FP, registryUrl: '' },
    callUiTool: async (name, args) => {
      clearCalls.push({ name, args });
      return { ok: true };
    },
    onStateUpdated: () => {},
  });
  thinClearMount.clickElement(findButtonByText(thinClearMount, /高级自定义网络配置/));
  thinClearMount.changeValue(thinClearMount.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-manual-url'))[0], '');
  thinClearMount.changeValue(thinClearMount.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-pub-fp'))[0], '');
  thinClearMount.submitForm(thinClearMount.findAll((n) => n.tag === 'form')[0]);
  assert.equal(clearCalls.length, 0);
  assert.match(thinClearMount.textOf(), /确认清空 Thin Client 连接配置/);
  assert.match(thinClearMount.textOf(), /断开并返回单机/);
  thinClearMount.clickElement(findButtonByText(thinClearMount, /仍要清空并保存/));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(clearCalls.some((c) => c.name === 'ui_save_config'), true);
  thinClearMount.unmount();
});

test('Issue #308 AC-1..AC-3: control_offline / PEER_REVOKED keeps recovery actions enabled, clarifies guidance, and keeps business tabs + explicit readonly locked', async (t) => {
  const ui = await bundleUiModule(
    t,
    `${DISCONNECT_TEST_EXPORTS}
     export { ControlStatusBanner, isControlRevokedOfflineReason } from '@/components/ControlStatusBanner';
     export { ControlConnectionTab } from '@/components/settings/ControlConnectionTab';
     export { SettingsDialog } from '@/components/settings/SettingsDialog';`
  );

  // 1. ControlStatusBanner under PEER_REVOKED: explicit Chinese recovery guidance, no misleading 自动重连中
  assert.equal(ui.isControlRevokedOfflineReason('PEER_REVOKED'), true);
  assert.equal(ui.isControlRevokedOfflineReason('CONTROL_UNREACHABLE'), false);

  let openedSettings = 0;
  const revokedBanner = ui.__mount(
    (p) => ui.createElement(ui.ControlStatusBanner, p),
    {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      lastSyncedAt: Date.now() - 60_000,
      offlineReason: 'PEER_REVOKED',
      diagnostics: [],
      onRetryHealth: () => {},
      onOpenSettings: () => {
        openedSettings += 1;
      },
    }
  );
  const bannerText = revokedBanner.textOf();
  assert.match(bannerText, /当前设备已被原 Control 撤销或移除（PEER_REVOKED），请点击连接诊断重新配对或切换为本机 Control 中心/);
  assert.equal(/自动重连中/.test(bannerText), false, 'PEER_REVOKED banner must not show misleading 自动重连中');
  const diagBtn = findButtonByText(revokedBanner, /连接诊断/);
  assert.equal(Boolean(diagBtn.props.disabled), false);
  revokedBanner.clickElement(diagBtn);
  assert.equal(openedSettings, 1);
  revokedBanner.unmount();

  // 2. ControlConnectionTab under control_offline + PEER_REVOKED (without explicit readonly=true):
  //    recovery controls (一键启动 Control 中心, pairing input + 一键配对并接入, 断开并返回单机, 保存客户端配置) MUST stay enabled!
  const recoveryCalls = [];
  const revokedTab = mountTab(ui, {
      open: true,
      controlMode: 'thin-client',
      connectionState: 'control_offline',
      readonlySnapshot: true,
      offlineReason: 'PEER_REVOKED',
      centerNodeId: 'node:1111222233334444',
      controlClient: { discoveryMode: 'manual', manualUrl: 'https://192.168.1.5:49889', expectedPubKeyFp: FAKE_FP, registryUrl: 'https://reg.example.com' },
      callUiTool: async (name, args) => {
        recoveryCalls.push({ name, args });
        if (name === 'ui_control_pair_accept') {
          return {
            ok: true,
            url: 'https://192.168.1.8:49889',
            pubKeyFp: FAKE_FP,
            state: { controlMode: 'thin-client', connectionState: 'online', readonlySnapshot: false, config: { repos: [], subscriptions: [], dispatchEnabled: false } },
          };
        }
        return { ok: true, state: { controlMode: 'control', connectionState: 'online', readonlySnapshot: false, config: { repos: [], subscriptions: [], dispatchEnabled: false } } };
      },
      onStateUpdated: () => {},
  });
  const tabText = revokedTab.textOf();
  assert.match(tabText, /当前设备已被原 Control 撤销或移除（PEER_REVOKED）/);
  assert.equal(/自动重连中/.test(tabText), false, 'PEER_REVOKED tab must not display 自动重连中');

  const startCenterBtn = findButtonByText(revokedTab, /一键启动 Control 中心/);
  const pairInput = revokedTab.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0];
  const pairSubmitBtn = findButtonByText(revokedTab, /一键配对并接入/);
  const disconnectBtn = findButtonByText(revokedTab, /断开并返回单机/);
  assert.ok(startCenterBtn && !startCenterBtn.props.disabled, '一键启动 Control 中心 must be clickable in PEER_REVOKED');
  assert.ok(pairInput && !pairInput.props.disabled, 'Pairing code input must be editable in PEER_REVOKED');
  assert.ok(disconnectBtn && !disconnectBtn.props.disabled, '断开并返回单机 must be visible and clickable in PEER_REVOKED');
  assert.equal(pairSubmitBtn.props.disabled, true, 'Empty pairing code keeps submit disabled until user enters code');

  // Typing pairing code enables 一键配对并接入 and submits ui_control_pair_accept
  revokedTab.changeValue(pairInput, FAKE_PAIR_CODE);
  const enabledPairBtn = findButtonByText(revokedTab, /一键配对并接入/);
  assert.equal(Boolean(enabledPairBtn.props.disabled), false, 'Typing pairing code must enable 一键配对并接入 in PEER_REVOKED');
  revokedTab.submitForm(revokedTab.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 15));
  revokedTab.settle();
  assert.equal(recoveryCalls.some((c) => c.name === 'ui_control_pair_accept' && c.args.pairingCode === FAKE_PAIR_CODE), true);

  // Clicking 一键启动 Control 中心 directly invokes ui_control_server_toggle({ enabled: true })
  revokedTab.clickElement(findButtonByText(revokedTab, /一键启动 Control 中心/));
  await new Promise((r) => setTimeout(r, 15));
  revokedTab.settle();
  assert.equal(recoveryCalls.some((c) => c.name === 'ui_control_server_toggle' && c.args.enabled === true), true);

  // Clicking 断开并返回单机 -> 确认断开 invokes ui_control_self_revoke({}) and never ui_save_config
  revokedTab.clickElement(findButtonByText(revokedTab, /断开并返回单机/));
  assert.match(revokedTab.textOf(), /确认断开并返回单机模式/);
  revokedTab.clickElement(findButtonByText(revokedTab, /确认断开/));
  await new Promise((r) => setTimeout(r, 15));
  revokedTab.settle();
  assert.equal(
    recoveryCalls.some((c) => c.name === 'ui_control_self_revoke'),
    true
  );
  assert.equal(
    recoveryCalls.some((c) => c.name === 'ui_save_config'),
    false
  );

  // Advanced section allows editing client config in control_offline while locking Control server inputs when thin-client
  revokedTab.clickElement(findButtonByText(revokedTab, /高级自定义网络配置/));
  assert.equal(
    Boolean(revokedTab.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-manual-url'))[0]?.props?.disabled),
    false
  );
  assert.equal(Boolean(findButtonByText(revokedTab, /保存客户端配置/).props.disabled), false);
  assert.equal(
    Boolean(revokedTab.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-ctrl-host'))[0]?.props?.disabled),
    true
  );
  assert.equal(recoveryCalls.some((c) => c.name === 'ui_control_peers_list'), false);
  revokedTab.unmount();

  // 3. SettingsDialog integration: under control_offline / PEER_REVOKED (readonly omitted),
  //    business tabs (repo/accounts/session) stay locked while connection tab recovery buttons stay enabled;
  //    when explicit readonly=true is passed, ALL tabs including connection recovery buttons are locked.
  const dlgProps = {
    open: true,
    activeTab: 'connection',
    controlMode: 'thin-client',
    connectionState: 'control_offline',
    readonlySnapshot: true,
    offlineReason: 'PEER_REVOKED',
    repoConfig: { id: 'repo:acme/app', repo: 'acme/app', alias: 'app', localPath: '/tmp/app', enabled: true, factoryConfigPath: 'factory/config.json', allowSelfWakeMarkers: true, githubAccountId: '' },
    subscriptions: [],
    globalConfig: { repos: [], subscriptions: [], dispatchEnabled: false, controlClient: { discoveryMode: 'manual', manualUrl: 'https://192.168.1.5:49889', expectedPubKeyFp: FAKE_FP, registryUrl: '' } },
    callUiTool: async () => ({ ok: true }),
    onStateUpdated: () => {},
    onClose: () => {},
    onOpenFactoryInit: () => {},
    onDeleteRepo: async () => {},
  };

  const dlgOffline = mountSettingsDialog(ui, dlgProps);
  const offlineFieldsets = dlgOffline.findAll((n) => n.tag === 'fieldset');
  assert.equal(offlineFieldsets.length >= 3, true);
  assert.equal(offlineFieldsets.every((fs) => Boolean(fs.props?.disabled)), true, 'Business tabs must stay readonly-locked when control_offline');
  assert.equal(Boolean(findButtonByText(dlgOffline, /一键启动 Control 中心/).props.disabled), false);
  assert.equal(Boolean(findButtonByText(dlgOffline, /断开并返回单机/).props.disabled), false);

  dlgOffline.update({ ...dlgProps, readonly: true });
  assert.equal(Boolean(findButtonByText(dlgOffline, /一键启动 Control 中心/).props.disabled), true, 'Explicit readonly=true must disable 一键启动 Control 中心');
  assert.equal(Boolean(findButtonByText(dlgOffline, /断开并返回单机/).props.disabled), true, 'Explicit readonly=true must disable 断开并返回单机');
  dlgOffline.unmount();

  // 4. App.tsx must not forward isReadonlyOffline or isUiReadonly as explicit readonly to SettingsDialog
  const appSrc = readSrc('src/ui/App.tsx');
  const settingsDialogBlock = appSrc.match(/<SettingsDialog\b[\s\S]*?<WindowBindDialog\b/)?.[0] || '';
  assert.ok(settingsDialogBlock.length > 0, 'Expected <SettingsDialog ... /> block in App.tsx');
  assert.equal(
    /\breadonly\s*=/.test(settingsDialogBlock),
    false,
    'App.tsx must not pass readonly (isReadonlyOffline or isUiReadonly) to SettingsDialog (which would lock ControlConnectionTab)'
  );
});

test('Issue #377 Slice B: SettingsDialog locks 3 business fieldsets on online+fenced Thin Client while keeping ControlConnectionTab recovery actions enabled', async (t) => {
  const ui = await bundleUiModule(
    t,
    `${DISCONNECT_TEST_EXPORTS}
     export { SettingsDialog } from '@/components/settings/SettingsDialog';`
  );

  const baseProps = {
    open: true,
    activeTab: 'connection',
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    clusterId: 'cluster:slice-b',
    repoConfig: { id: 'repo:acme/app', repo: 'acme/app', alias: 'app', localPath: '/tmp/app', enabled: true, factoryConfigPath: 'factory/config.json', allowSelfWakeMarkers: true, githubAccountId: '' },
    subscriptions: [],
    localRepos: [{ scopeKey: 'github.com|default|acme/app', gitHost: 'github.com', repo: 'acme/app', accountId: 'default', enabled: true, hasLocalPath: true, hasGithubAccount: true }],
    globalConfig: { repos: [], subscriptions: [], dispatchEnabled: false, controlClient: { discoveryMode: 'manual', manualUrl: 'https://192.168.1.5:49889', expectedPubKeyFp: FAKE_FP, registryUrl: '', scopeMappings: [] } },
    callUiTool: async () => ({ ok: true }),
    onStateUpdated: () => {},
    onClose: () => {},
    onOpenFactoryInit: () => {},
    onDeleteRepo: async () => {},
  };

  // Control check: healthy online thin-client keeps all 3 business fieldsets editable and hides ControlCenterCard (#343)
  const dlgHealthy = mountSettingsDialog(ui, { ...baseProps, clusterRole: 'center', fencedReason: '' });
  const healthyFieldsets = dlgHealthy.findAll((n) => n.tag === 'fieldset');
  assert.equal(healthyFieldsets.length >= 3, true);
  assert.equal(healthyFieldsets.every((fs) => !fs.props?.disabled), true, 'Healthy online thin-client must keep business fieldsets editable');
  assert.equal(findButtonByText(dlgHealthy, /一键启动 Control 中心/), undefined, 'Healthy online thin-client must keep ControlCenterCard hidden (#343)');
  dlgHealthy.unmount();

  // Online + fenced_standby / split_brain_conflict locks all 3 business fieldsets while keeping recovery actions, ScopeMappingSection, and local Center start (with confirm) enabled
  for (const tc of [
    { clusterRole: 'fenced_standby', fencedReason: 'HIGHER_EPOCH' },
    { clusterRole: 'split_brain_conflict', fencedReason: 'SPLIT_BRAIN_CONFLICT' },
  ]) {
    const calls = [];
    const dlg = mountSettingsDialog(ui, {
      ...baseProps,
      clusterRole: tc.clusterRole,
      fencedReason: tc.fencedReason,
      controlEpoch: 5,
      maxKnownEpoch: 8,
      callUiTool: async (name, args) => {
        calls.push({ name, args });
        return { ok: true, state: { controlMode: 'control', connectionState: 'online', config: { repos: [], subscriptions: [], dispatchEnabled: false } } };
      },
    });
    const fieldsets = dlg.findAll((n) => n.tag === 'fieldset');
    assert.equal(fieldsets.length >= 3, true);
    assert.equal(
      fieldsets.every((fs) => Boolean(fs.props?.disabled)),
      true,
      `All 3 business fieldsets (repo/accounts/session) must be disabled for online ${tc.clusterRole}`
    );

    const editPairBtn = dlg.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '修改配对码')[0];
    const disconnectIconBtn = dlg.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '断开 Thin Client')[0];
    const addMapBtn = findButtonByText(dlg, /添加映射|保存映射/);
    const startCenterBtn = findButtonByText(dlg, /一键启动 Control 中心/);
    assert.ok(editPairBtn && !editPairBtn.props?.disabled, 'Re-pair button must stay enabled during remote fence');
    assert.ok(disconnectIconBtn && !disconnectIconBtn.props?.disabled, 'Disconnect button must stay enabled during remote fence');
    assert.ok(addMapBtn && !addMapBtn.props?.disabled, 'ScopeMappingSection must stay editable during remote fence');
    assert.ok(startCenterBtn && !startCenterBtn.props?.disabled, `Local start Center button must stay enabled for online ${tc.clusterRole}`);
    assert.equal(findButtonByText(dlg, /接管为 Control/), undefined, 'Remote takeover button must NEVER render in Thin Client');

    // Clicking start opens confirmation first without immediate switch
    dlg.clickElement(startCenterBtn);
    assert.match(dlg.textOf(), /确认切换为本机 Control 中心？/);
    assert.equal(calls.some((c) => c.name === 'ui_control_server_toggle'), false, 'Clicking start must confirm before toggling');
    dlg.clickElement(findButtonByText(dlg, /^取消$/));
    assert.equal(calls.some((c) => c.name === 'ui_control_server_toggle'), false, 'Cancelling confirm must NOT toggle');

    // Confirming invokes ui_control_server_toggle({ enabled: true })
    dlg.clickElement(findButtonByText(dlg, /一键启动 Control 中心/));
    dlg.clickElement(findButtonByText(dlg, /确认断开并启动/));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(calls.some((c) => c.name === 'ui_control_server_toggle' && c.args?.enabled === true), true);
    dlg.unmount();
  }

  // Offline + fenced keeps ControlCenterCard start button and disconnect enabled too
  const dlgOfflineFenced = mountSettingsDialog(ui, {
    ...baseProps,
    connectionState: 'control_offline',
    readonlySnapshot: true,
    clusterRole: 'fenced_standby',
    fencedReason: 'HIGHER_EPOCH',
    offlineReason: 'CONTROL_UNREACHABLE',
  });
  assert.equal(Boolean(findButtonByText(dlgOfflineFenced, /一键启动 Control 中心/).props.disabled), false);
  const offlineDisconnectBtn = dlgOfflineFenced.findAll(
    (n) => n.tag === 'button' && n.props?.['aria-label'] === '断开 Thin Client'
  )[0];
  assert.ok(offlineDisconnectBtn && !offlineDisconnectBtn.props?.disabled, 'Disconnect button must stay enabled on offline+fenced');
  dlgOfflineFenced.unmount();
});

test('Issue #377 Slice B: ThinClientScopePlaceholder never renders offline copy when online+fenced and keeps settings button clickable', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ThinClientScopePlaceholder } from '@/components/ThinClientScopePlaceholder';`
  );

  let diagClicks = 0;
  // Online + fenced with no cached scope: must NOT say Control 离线
  const loadingFenced = ui.__mount(
    (p) => ui.createElement(ui.ThinClientScopePlaceholder, p),
    {
      isThinClient: true,
      isReadonlyOffline: false,
      hasScope: false,
      activeRepo: 'acme/app',
      offlineReason: '',
      busy: true,
      checkingHealth: false,
      onRetryHealth: () => {},
      onOpenConnectionSettings: () => { diagClicks += 1; },
      onApplySimple: () => {},
      onOpenFactoryInit: () => {},
      onOpenCreateCustom: () => {},
    }
  );
  assert.equal(loadingFenced.textOf().includes('Control 离线'), false, 'online+fenced without cache must NOT misrender Control 离线');
  loadingFenced.unmount();

  // Offline + busy=true: onOpenConnectionSettings must remain clickable
  const offlineBusy = ui.__mount(
    (p) => ui.createElement(ui.ThinClientScopePlaceholder, p),
    {
      isThinClient: true,
      isReadonlyOffline: true,
      hasScope: false,
      activeRepo: 'acme/app',
      offlineReason: 'CONTROL_UNREACHABLE',
      busy: true,
      checkingHealth: false,
      onRetryHealth: () => {},
      onOpenConnectionSettings: () => { diagClicks += 1; },
      onApplySimple: () => {},
      onOpenFactoryInit: () => {},
      onOpenCreateCustom: () => {},
    }
  );
  const diagBtn = findButtonByText(offlineBusy, /连接诊断/);
  assert.ok(diagBtn && !diagBtn.props?.disabled, 'onOpenConnectionSettings button must remain clickable when busy');
  offlineBusy.clickElement(diagBtn);
  assert.equal(diagClicks, 1);
  offlineBusy.unmount();
});

test('Issue #324 AC-1..AC-3: ThinClientScopePlaceholder renders revoked state without retry button, preserves ordinary offline, loading, and ModeSetupView', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ThinClientScopePlaceholder } from '@/components/ThinClientScopePlaceholder';`
  );

  const placeholderSrc = readSrc('src/ui/components/ThinClientScopePlaceholder.tsx');
  assert.match(
    placeholderSrc,
    /import\s*\{\s*isControlRevokedOfflineReason\s*\}\s*from\s*'@\/components\/ControlStatusBanner'/,
    'ThinClientScopePlaceholder must reuse isControlRevokedOfflineReason from ControlStatusBanner'
  );

  const baseProps = {
    isThinClient: true,
    isReadonlyOffline: true,
    hasScope: false,
    activeRepo: 'acme/app',
    busy: true,
    checkingHealth: false,
    onRetryHealth: () => {},
    onOpenConnectionSettings: () => {},
    onApplySimple: () => {},
    onOpenFactoryInit: () => {},
    onOpenCreateCustom: () => {},
  };

  // AC-1: All revoked offline codes render revoked card with unique primary 前往连接诊断 button and NO 重试连接
  for (const code of ['PEER_REVOKED', 'NODE_NOT_PAIRED', 'FORBIDDEN', 'SALT_EPOCH_MISMATCH', ' peer_revoked ']) {
    let retryClicks = 0;
    let diagClicks = 0;
    const m = ui.__mount(
      (p) => ui.createElement(ui.ThinClientScopePlaceholder, p),
      {
        ...baseProps,
        offlineReason: code,
        onRetryHealth: () => {
          retryClicks += 1;
        },
        onOpenConnectionSettings: () => {
          diagClicks += 1;
        },
      }
    );
    const text = m.textOf();
    const expectedCode = code.trim();
    assert.match(text, /当前设备已被原 Control 撤销或移除/);
    assert.ok(text.includes(expectedCode), `Expected offlineReason ${expectedCode} in description`);
    assert.match(text, /已保留本地绑定配置/);
    assert.equal(/重试连接|重连中/.test(text), false, `Revoked state (${code}) must NOT render 重试连接`);
    assert.equal(/Control 离线，暂无可用本地缓存/.test(text), false, `Revoked state (${code}) must NOT render ordinary offline title`);
    assert.equal(/选择协作模式/.test(text), false, `Revoked state (${code}) must NOT render ModeSetupView`);

    const allButtons = m.findAll((n) => n.tag === 'button');
    assert.equal(allButtons.length, 1, `Revoked state (${code}) must render exactly one button`);
    assert.match(m.textOf(allButtons[0]), /^前往连接诊断$/);
    assert.match(String(allButtons[0].props?.className || ''), /\bbg-primary\b/, '前往连接诊断 must use default primary button variant');

    m.clickElement(allButtons[0]);
    assert.equal(diagClicks, 1);
    assert.equal(retryClicks, 0);
    m.unmount();
  }

  // AC-2: Ordinary offline reasons preserve Control 离线，暂无可用本地缓存 + 重试连接 + 连接诊断
  for (const code of [undefined, '', 'CONTROL_UNREACHABLE', 'ECONNREFUSED', 'ETIMEDOUT']) {
    let retryClicks = 0;
    let diagClicks = 0;
    const m = ui.__mount(
      (p) => ui.createElement(ui.ThinClientScopePlaceholder, p),
      {
        ...baseProps,
        offlineReason: code,
        onRetryHealth: () => {
          retryClicks += 1;
        },
        onOpenConnectionSettings: () => {
          diagClicks += 1;
        },
      }
    );
    const text = m.textOf();
    assert.match(text, /Control 离线，暂无可用本地缓存/);
    assert.equal(/当前设备已被原 Control 撤销或移除/.test(text), false);
    assert.equal(/前往连接诊断/.test(text), false);

    const buttons = m.findAll((n) => n.tag === 'button');
    assert.equal(buttons.length, 2, 'Ordinary offline must preserve both 重试连接 and 连接诊断 buttons');
    assert.match(m.textOf(buttons[0]), /^重试连接$/);
    assert.match(m.textOf(buttons[1]), /^连接诊断$/);
    m.clickElement(buttons[0]);
    m.clickElement(buttons[1]);
    assert.equal(retryClicks, 1);
    assert.equal(diagClicks, 1);
    m.unmount();
  }

  // AC-3: Loading skeleton and ModeSetupView boundaries remain unchanged even if stale offlineReason is present
  const loadingMount = ui.__mount(
    (p) => ui.createElement(ui.ThinClientScopePlaceholder, p),
    { ...baseProps, isReadonlyOffline: false, hasScope: false, offlineReason: 'PEER_REVOKED' }
  );
  assert.match(loadingMount.textOf(), /正在同步\s+acme\/app\s+工作区状态/);
  assert.equal(/当前设备已被原 Control 撤销或移除/.test(loadingMount.textOf()), false);
  assert.equal(/重试连接/.test(loadingMount.textOf()), false);
  loadingMount.unmount();

  const setupMount = ui.__mount(
    (p) => ui.createElement(ui.ThinClientScopePlaceholder, p),
    { ...baseProps, isReadonlyOffline: false, hasScope: true, busy: false, offlineReason: '' }
  );
  assert.match(setupMount.textOf(), /为\s+acme\/app\s+选择协作模式/);
  assert.equal(/当前设备已被原 Control 撤销或移除/.test(setupMount.textOf()), false);
  setupMount.unmount();
});
