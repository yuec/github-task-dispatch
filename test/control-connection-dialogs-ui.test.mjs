import assert from 'node:assert/strict';
import test from 'node:test';
import { bundleUiModule, readSrc } from './helpers/host-target-ui-harness.mjs';
import {
  DISCONNECT_TEST_EXPORTS,
  FAKE_FP,
  FAKE_PAIR_CODE,
  loadTabUi,
  mountPairCard,
  mountTab,
  findButtonByText,
  findButtonsByText,
  findButtonByAriaLabel,
} from './helpers/control-connection-ui-helpers.mjs';

test('Issue #327 AC-1..AC-3: SettingsDialog connection badge, ControlCenterCard global pairing copy, and MISSING_REPOS_ON_CENTER cancel label by isThinClient', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ToastProvider } from '@/components/ui/toaster';
     export { TooltipProvider } from '@/components/ui/tooltip';
     export { SettingsDialog } from '@/components/settings/SettingsDialog';
     export { ControlCenterCard } from '@/components/settings/ControlCenterCard';
     export { ThinClientPairCard } from '@/components/settings/ThinClientPairCard';`
  );

  // AC-1: SettingsDialog shows repo badge on repo/accounts tabs, 全局设置 on connection tab, and restores repo badge when switching back
  const dlgBaseProps = {
    open: true,
    activeTab: 'repo',
    controlMode: 'control',
    connectionState: 'online',
    repoConfig: {
      id: 'repo:acme/app',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      alias: 'app',
      localPath: '/tmp/app',
      enabled: true,
      factoryConfigPath: 'factory/config.json',
      allowSelfWakeMarkers: true,
      githubAccountId: '',
    },
    subscriptions: [],
    globalConfig: { repos: [], subscriptions: [], dispatchEnabled: false },
    callUiTool: async () => ({ ok: true }),
    onStateUpdated: () => {},
    onClose: () => {},
    onOpenFactoryInit: () => {},
    onDeleteRepo: async () => {},
  };

  const dlg = ui.__mount(
    (p) =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.SettingsDialog, p))
      ),
    dlgBaseProps
  );
  t.after(() => dlg.unmount());

  const getHeaderText = () => {
    const titleNode = dlg.findAll((n) => n.tag === 'h2' && /设置中心/.test(dlg.textOf(n)))[0];
    return titleNode?.parent?.parent ? dlg.textOf(titleNode.parent.parent) : dlg.textOf();
  };

  assert.match(getHeaderText(), /acme\/app/);
  assert.match(getHeaderText(), /按模块管理仓库配置/);
  assert.equal(/全局设置/.test(getHeaderText()), false);

  dlg.update({ ...dlgBaseProps, activeTab: 'accounts' });
  assert.match(getHeaderText(), /acme\/app/);
  assert.equal(/全局设置/.test(getHeaderText()), false);

  dlg.update({ ...dlgBaseProps, activeTab: 'session' });
  const sessionHeaderText = getHeaderText();
  assert.match(sessionHeaderText, /全局设置/);
  assert.match(sessionHeaderText, /全局会话、轮询与调度策略（作用于本机所有仓库）/);
  assert.equal(/acme\/app/.test(sessionHeaderText), false, 'Session tab header must not show single repo badge');

  dlg.update({ ...dlgBaseProps, activeTab: 'connection' });
  const connHeaderText = getHeaderText();
  assert.match(connHeaderText, /全局设置/);
  assert.match(connHeaderText, /全局宿主连接、配对与网络诊断（覆盖本机全部托管仓库）/);
  assert.equal(/acme\/app/.test(connHeaderText), false, 'Connection tab header must not show single repo badge');

  dlg.update({ ...dlgBaseProps, activeTab: 'repo' });
  assert.match(getHeaderText(), /acme\/app/);
  assert.equal(/全局设置/.test(getHeaderText()), false);

  // Boundary: no active repoConfig on session vs connection tabs
  dlg.update({ ...dlgBaseProps, repoConfig: null, activeTab: 'session' });
  assert.match(getHeaderText(), /全局设置/);
  assert.match(getHeaderText(), /未打开仓库，当前仅可配置全局账户与会话策略/);
  dlg.update({ ...dlgBaseProps, repoConfig: null, activeTab: 'connection' });
  assert.match(getHeaderText(), /全局设置/);
  assert.match(getHeaderText(), /全局宿主连接、配对与网络诊断（覆盖本机全部托管仓库）/);

  // AC-2: ControlCenterCard highlights global host pairing code and scopeKey isolation
  const ccMount = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ControlCenterCard, p)),
    {
      baseId: 'cc-327',
      open: true,
      isOffline: false,
      isReadonly: false,
      isThinClient: false,
      isCenterRunning: true,
      controlRuntime: {
        listening: true,
        url: 'https://192.168.1.10:9443',
        host: '0.0.0.0',
        port: 9443,
        pid: 101,
        mode: 'standalone-control',
        nodeId: 'node:1111222233334444',
        instanceBootId: 'boot-327',
        pubKeyFp: FAKE_FP,
        displayName: 'Center 327',
        lastError: '',
      },
      scope: 'lan',
      scopeSyncHint: '',
      toggling: false,
      errorMsg: '',
      pairedPeersCount: 0,
      inFlightRef: { current: false },
      mountedRef: { current: true },
      openRef: { current: true },
      callUiTool: async (name) => {
        if (name === 'ui_control_peers_list') return { ok: true, peers: [] };
        if (name === 'ui_control_pair_create') {
          return {
            ok: true,
            voucherId: 'v-327',
            url: 'https://192.168.1.10:9443',
            candidateUrls: ['https://192.168.1.10:9443'],
            pubKeyFp: FAKE_FP,
            pairingCode: FAKE_PAIR_CODE,
            expiresAt: Date.now() + 300_000,
          };
        }
        return { ok: true };
      },
      onStateUpdated: () => {},
      onScopeChange: () => {},
      onExecuteToggleServer: async () => true,
      onClearServerError: () => {},
      onSetServerError: () => {},
      formatControlFailureMessage: (r, fb) => r?.error || fb,
      formatShortFp: (fp) => String(fp || '').slice(0, 8),
    }
  );
  t.after(() => ccMount.unmount());

  await new Promise((r) => setTimeout(r, 15));
  ccMount.settle();
  assert.match(ccMount.textOf(), /全局宿主一次性配对码/);
  ccMount.clickElement(findButtonByText(ccMount, /^生成配对码$/));
  await new Promise((r) => setTimeout(r, 15));
  ccMount.settle();
  const ccText = ccMount.textOf();
  assert.match(ccText, /全局宿主配对码（5 分钟有效）/);
  assert.match(ccText, /一次配对覆盖本中心全部托管仓库；各仓库数据仍按 scopeKey 严格隔离/);
  const ccInput = ccMount.findAll((n) => n.tag === 'input' && n.props?.readOnly)[0];
  assert.equal(ccInput?.props?.['aria-label'], '全局宿主配对码');

  // AC-3: ThinClientPairCard MISSING_REPOS_ON_CENTER distinguishes standalone vs re-pair cancel label
  const makePairProps = (isThinClient) => ({
    baseId: isThinClient ? 'tc-repair' : 'tc-standalone',
    open: true,
    isOffline: false,
    isReadonly: false,
    isThinClient,
    centerNodeId: isThinClient ? 'node:aaaa1111bbbb2222' : '',
    inFlightRef: { current: false },
    mountedRef: { current: true },
    callUiTool: async (name) => {
      if (name === 'ui_control_pair_accept') {
        return {
          ok: false,
          code: 'MISSING_REPOS_ON_CENTER',
          pairingAccepted: true,
          url: 'https://192.168.1.20:49889',
          pubKeyFp: FAKE_FP,
          centerNodeId: 'node:9999888877776666',
          centerDisplayName: 'Remote Center',
          controlEpoch: 4,
          missingScopeKeys: ['github.com|default|acme/alpha', 'github.com|default|acme/beta'],
          missingCount: 2,
        };
      }
      return { ok: true };
    },
    onStateUpdated: () => {},
    onPairSuccess: async () => {},
    onDisconnectSuccess: () => {},
    formatControlFailureMessage: (r, fb) => r?.error || fb,
    sanitizeMessageSecret: (msg) => msg,
    formatShortFp: (fp) => String(fp || '').slice(0, 8),
  });

  // Standalone (isThinClient=false) -> cancel button says 保留当前单机模式
  const standalonePair = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ThinClientPairCard, p)),
    makePairProps(false)
  );
  t.after(() => standalonePair.unmount());
  standalonePair.changeValue(standalonePair.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0], FAKE_PAIR_CODE);
  standalonePair.submitForm(standalonePair.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 15));
  standalonePair.settle();
  const standaloneText = standalonePair.textOf();
  assert.match(standaloneText, /配对作用于整个宿主（各仓库数据仍按 scopeKey 隔离）；接入后侧栏将显示 Center 托管的仓库列表/);
  assert.match(standaloneText, /github\.com\|default\|acme\/alpha/);
  assert.match(standaloneText, /github\.com\|default\|acme\/beta/);
  assert.ok(findButtonByText(standalonePair, /^保留当前单机模式$/));
  assert.equal(findButtonByText(standalonePair, /^取消切换$/), undefined);
  assert.ok(findButtonByText(standalonePair, /^仍要切换$/));

  // Re-pairing (isThinClient=true) -> cancel button says 取消切换 (must NOT say 保留当前单机模式)
  const repairCalls = [];
  const repairMount = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ThinClientPairCard, p)),
    {
      ...makePairProps(true),
      callUiTool: async (name, args) => {
        repairCalls.push({ name, args });
        return makePairProps(true).callUiTool(name, args);
      },
    }
  );
  t.after(() => repairMount.unmount());
  repairMount.clickElement(findButtonByAriaLabel(repairMount, '修改配对码'));
  repairMount.changeValue(repairMount.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0], FAKE_PAIR_CODE);
  repairMount.submitForm(repairMount.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 15));
  repairMount.settle();
  const repairText = repairMount.textOf();
  assert.match(repairText, /配对作用于整个宿主（各仓库数据仍按 scopeKey 隔离）；接入后侧栏将显示 Center 托管的仓库列表/);
  assert.match(repairText, /github\.com\|default\|acme\/alpha/);
  assert.equal(/保留当前单机模式/.test(repairText), false, 'Re-pairing Thin Client modal must NOT show 保留当前单机模式');
  const cancelSwitchBtn = findButtonByText(repairMount, /^取消切换$/);
  assert.ok(cancelSwitchBtn, 'Re-pairing modal cancel button must say 取消切换');
  assert.ok(findButtonByText(repairMount, /^仍要切换$/));

  // Clicking 取消切换 closes the modal cleanly without calling confirmMissingRepos
  repairMount.clickElement(cancelSwitchBtn);
  assert.equal(/Center 缺少部分本地仓库/.test(repairMount.textOf()), false);
  assert.equal(repairCalls.some((c) => c.args?.confirmMissingRepos), false);
});

test('Issue #329 (AC-2 & AC-3): clean user-facing copy in connection tab, advanced section, center card, and thin client pair card', async (t) => {
  const ui = await bundleUiModule(
    t,
    `${DISCONNECT_TEST_EXPORTS}
     export { ControlConnectionTab } from '@/components/settings/ControlConnectionTab';
     export { ControlCenterCard } from '@/components/settings/ControlCenterCard';
     export { ThinClientPairCard } from '@/components/settings/ThinClientPairCard';`
  );

  // Source-level negative checks (no stale 扫码 or internal validation fn names)
  const tabSrc = readSrc('src/ui/components/settings/ControlConnectionTab.tsx');
  assert.equal(tabSrc.includes('扫码'), false, 'ControlConnectionTab.tsx must not mention 扫码');
  const advSrc = readSrc('src/ui/components/settings/ControlAdvancedSection.tsx');
  assert.equal(advSrc.includes('normalizeEndpointUrlStrict'), false);
  assert.equal(advSrc.includes('normalizeHttpsEndpointUrl'), false);
  assert.match(advSrc, /保留既有发现模式/);
  assert.match(advSrc, /根路径合法 HTTPS 非通配地址/);

  // 1. ControlConnectionTab: salt_epoch_mismatch guidance uses 配对码配对 + ControlAdvancedSection clean note
  const tabMount = mountTab(ui, {
    open: true,
    controlMode: 'thin-client',
    connectionState: 'online',
    diagnostics: [{ code: 'salt_epoch_mismatch', detail: 'salt mismatch' }],
    callUiTool: async () => ({ ok: true }),
    onStateUpdated: () => {},
  });
  t.after(() => tabMount.unmount());
  assert.match(tabMount.textOf(), /需重新使用配对码配对/);
  assert.equal(tabMount.textOf().includes('扫码'), false);
  tabMount.clickElement(findButtonByText(tabMount, /高级自定义网络配置/));
  assert.match(tabMount.textOf(), /保留既有发现模式/);
  assert.equal(tabMount.textOf().includes('normalizeEndpointUrlStrict'), false);
  assert.equal(tabMount.textOf().includes('normalizeHttpsEndpointUrl'), false);

  // 2. ThinClientPairCard: symmetric global host pairing subtitle + clean disconnect modal copy
  const tcMount = mountPairCard(ui, {
    baseId: 'tc-329',
    open: true,
    isOffline: false,
    isReadonly: false,
    isThinClient: true,
    centerNodeId: 'node:1111222233334444',
    inFlightRef: { current: false },
    mountedRef: { current: true },
    callUiTool: async () => ({ ok: true }),
    onStateUpdated: () => {},
    onPairSuccess: async () => {},
    onDisconnectSuccess: () => {},
    formatControlFailureMessage: (r, fb) => r?.error || fb,
    sanitizeMessageSecret: (m) => m,
    formatShortFp: (fp) => String(fp || '').slice(0, 8),
  });
  t.after(() => tcMount.unmount());
  assert.match(tcMount.textOf(), /全局宿主配对，一次接入覆盖 Center 全部托管仓库；各仓库数据仍按 scopeKey 严格隔离/);
  tcMount.clickElement(findButtonByAriaLabel(tcMount, '断开 Thin Client'));
  const disconnectDialogText = tcMount.textOf();
  assert.match(disconnectDialogText, /保留局域网自动发现模式与已保存的 Registry 地址/);
  assert.equal(disconnectDialogText.includes('discoveryMode'), false);
  assert.equal(disconnectDialogText.includes('registryUrl'), false);

  // 3. ControlCenterCard: switch-to-center modal & revoke peer modal copy
  const ccSwitchMount = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ControlCenterCard, p)),
    {
      baseId: 'cc-329-switch',
      open: true,
      isOffline: false,
      isReadonly: false,
      isThinClient: true,
      isCenterRunning: false,
      controlRuntime: null,
      scope: 'lan',
      scopeSyncHint: '',
      toggling: false,
      errorMsg: '',
      pairedPeersCount: 0,
      inFlightRef: { current: false },
      mountedRef: { current: true },
      openRef: { current: true },
      callUiTool: async () => ({ ok: true }),
      onStateUpdated: () => {},
      onScopeChange: () => {},
      onExecuteToggleServer: async () => true,
      onClearServerError: () => {},
      onSetServerError: () => {},
      formatControlFailureMessage: (r, fb) => r?.error || fb,
      formatShortFp: (fp) => String(fp || '').slice(0, 8),
    }
  );
  t.after(() => ccSwitchMount.unmount());
  ccSwitchMount.clickElement(findButtonByText(ccSwitchMount, /一键启动 Control 中心/));
  const switchDialogText = ccSwitchMount.textOf();
  assert.match(switchDialogText, /清空本地远程连接目标地址（保留当前发现模式与 Registry 地址）/);
  assert.equal(switchDialogText.includes('controlClient'), false);
  assert.equal(switchDialogText.includes('discoveryMode'), false);
  assert.equal(switchDialogText.includes('registryUrl'), false);

  const ccRevokeMount = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ControlCenterCard, p)),
    {
      baseId: 'cc-329-revoke',
      open: true,
      isOffline: false,
      isReadonly: false,
      isThinClient: false,
      isCenterRunning: true,
      controlRuntime: {
        listening: true,
        url: 'https://192.168.1.10:9443',
        host: '0.0.0.0',
        port: 9443,
        pid: 101,
        mode: 'standalone-control',
        nodeId: 'node:1111222233334444',
        instanceBootId: 'boot-329',
        pubKeyFp: FAKE_FP,
        displayName: 'Center 329',
        lastError: '',
      },
      scope: 'lan',
      scopeSyncHint: '',
      toggling: false,
      errorMsg: '',
      pairedPeersCount: 1,
      inFlightRef: { current: false },
      mountedRef: { current: true },
      openRef: { current: true },
      callUiTool: async (name) => {
        if (name === 'ui_control_peers_list') {
          return {
            ok: true,
            peers: [
              {
                nodeId: 'node:peer111122223333',
                displayName: 'Peer Laptop',
                status: 'active',
                lastSeenAt: Date.now(),
              },
            ],
          };
        }
        return { ok: true };
      },
      onStateUpdated: () => {},
      onScopeChange: () => {},
      onExecuteToggleServer: async () => true,
      onClearServerError: () => {},
      onSetServerError: () => {},
      formatControlFailureMessage: (r, fb) => r?.error || fb,
      formatShortFp: (fp) => String(fp || '').slice(0, 8),
    }
  );
  t.after(() => ccRevokeMount.unmount());
  await new Promise((r) => setTimeout(r, 15));
  ccRevokeMount.settle();
  ccRevokeMount.clickElement(findButtonByText(ccRevokeMount, /^撤销$/));
  const revokeDialogText = ccRevokeMount.textOf();
  assert.match(revokeDialogText, /PEER_REVOKED/);
  assert.match(revokeDialogText, /需在对方端重新配对或断开返回单机/);
});

test('Issue #332 AC-3: SettingsDialog & ControlCenterCard display sanitized affected bound roles in revoke dialog and toast', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ToastProvider } from '@/components/ui/toaster';
     export { TooltipProvider } from '@/components/ui/tooltip';
     export { SettingsDialog } from '@/components/settings/SettingsDialog';`
  );

  const peer1Id = 'node:peer111122223333';
  const peer2Id = 'node:peer444455556666';
  const secretConvA = 'conv-secret-judge-9999';
  const secretConvB = 'conv-secret-worker-8888';

  const dlg = ui.__mount(
    (p) =>
      ui.createElement(
        ui.TooltipProvider,
        null,
        ui.createElement(ui.ToastProvider, null, ui.createElement(ui.SettingsDialog, p))
      ),
    {
      open: true,
      activeTab: 'connection',
      controlMode: 'control',
      connectionState: 'online',
      repoConfig: {
        id: 'repo:acme/alpha',
        scopeKey: 'github.com|default|acme/alpha',
        repo: 'acme/alpha',
        alias: 'alpha',
        localPath: '/tmp/alpha',
        enabled: true,
        factoryConfigPath: 'factory/config.json',
        allowSelfWakeMarkers: true,
        githubAccountId: '',
      },
      subscriptions: [],
      allSubscriptions: [
        {
          id: 'sub:alpha:judge',
          name: 'Judge',
          repo: 'acme/alpha',
          scopeKey: 'github.com|default|acme/alpha',
          unit: 'Judge',
          role: 'judge',
          routeMode: 'per-role',
          enabled: true,
          conversationId: '',
          windowBound: true,
          boundNodeId: peer1Id,
          nodeId: peer1Id,
          hostId: 'codex',
          maxConcurrent: 1,
          model: 'inherit',
          fallbackModels: [],
          playbookPath: '',
          promptTemplate: '',
          cooldownSec: 0,
          rules: {
            itemKinds: ['pr'],
            allLabels: [],
            anyLabels: [],
            excludeLabels: [],
            wakeAgentIds: [],
            watchMentions: [],
            allowSelfWakeMarkers: false,
            respectLeases: true,
            bestOf2Enabled: false,
            bestOf2Slots: [],
          },
        },
        {
          id: 'sub:beta:worker',
          name: 'Worker',
          repo: 'acme/beta',
          scopeKey: 'github.com|default|acme/beta',
          unit: 'Worker',
          role: 'worker',
          routeMode: 'pool',
          enabled: true,
          conversationId: '',
          windowBound: true,
          boundNodeId: peer1Id,
          maxConcurrent: 1,
          model: 'inherit',
          fallbackModels: [],
          playbookPath: '',
          promptTemplate: '',
          cooldownSec: 0,
          poolMembers: [
            {
              memberId: 'w-a',
              unit: 'Worker-A',
              windowMode: 'bound',
              conversationId: secretConvB,
              windowBound: true,
              boundNodeId: peer1Id,
              nodeId: peer1Id,
              hostId: 'codex',
              model: 'inherit',
              fallbackModels: [],
              modelFamily: '',
              capabilities: [],
              maxConcurrent: 1,
              enabled: true,
            },
          ],
          rules: {
            itemKinds: ['issue'],
            allLabels: [],
            anyLabels: [],
            excludeLabels: [],
            wakeAgentIds: [],
            watchMentions: [],
            allowSelfWakeMarkers: false,
            respectLeases: true,
            bestOf2Enabled: false,
            bestOf2Slots: [],
          },
        },
      ],
      controlServer: { enabled: true, host: '0.0.0.0', port: 9443, displayName: 'Center 332' },
      controlRuntime: {
        listening: true,
        url: 'https://192.168.1.10:9443',
        host: '0.0.0.0',
        port: 9443,
        pid: 101,
        mode: 'standalone-control',
        nodeId: 'node:1111222233334444',
        instanceBootId: 'boot-332',
        pubKeyFp: FAKE_FP,
        displayName: 'Center 332',
        lastError: '',
      },
      pairedPeersCount: 2,
      globalConfig: { repos: [], subscriptions: [], dispatchEnabled: false },
      callUiTool: async (name, args) => {
        if (name === 'ui_control_peers_list') {
          return {
            ok: true,
            peers: [
              { nodeId: peer1Id, pubKeyFp: FAKE_FP, displayName: 'Peer One', locality: 'lan', pairedAt: 1000, revokedAt: null },
              { nodeId: peer2Id, pubKeyFp: FAKE_FP, displayName: 'Peer Two', locality: 'lan', pairedAt: 1000, revokedAt: null },
            ],
          };
        }
        if (name === 'ui_control_peers_revoke') {
          if (args?.nodeId === peer1Id) {
            return {
              ok: true,
              status: 'revoked',
              nodeId: peer1Id,
              saltEpoch: 4,
              affectedBoundCount: 2,
              affectedRoles: [
                { repo: 'acme/alpha', unit: 'Judge', role: 'judge' },
                { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a' },
              ],
            };
          }
          return {
            ok: true,
            status: 'revoked',
            nodeId: peer2Id,
            saltEpoch: 5,
            affectedBoundCount: 0,
            affectedRoles: [],
          };
        }
        return { ok: true };
      },
      onStateUpdated: () => {},
      onClose: () => {},
      onOpenFactoryInit: () => {},
      onDeleteRepo: async () => {},
    }
  );
  t.after(() => dlg.unmount());
  await new Promise((r) => setTimeout(r, 20));
  dlg.settle();

  // Open revoke dialog for Peer One (has 2 bound roles)
  const revokeBtns = findButtonsByText(dlg, /^撤销$/);
  assert.equal(revokeBtns.length, 2);
  dlg.clickElement(revokeBtns[0]);
  const dialogText = dlg.textOf();
  assert.match(dialogText, /该设备名下仍有 2 个已绑定角色或池成员/);
  assert.match(dialogText, /acme\/alpha \/ Judge/);
  assert.match(dialogText, /acme\/beta \/ Worker-A/);
  assert.match(dialogText, /撤销不会自动解绑角色/);
  assert.equal(dialogText.includes(secretConvA), false);
  assert.equal(dialogText.includes(secretConvB), false);

  // Confirm revoke -> toast includes affected roles & no auto-unbind hint
  dlg.clickElement(findButtonByText(dlg, /确认撤销/));
  await new Promise((r) => setTimeout(r, 20));
  dlg.settle();
  const afterToastText = dlg.textOf();
  assert.match(afterToastText, /已撤销配对设备/);
  assert.match(afterToastText, /saltEpoch 4/);
  assert.match(afterToastText, /名下仍有 2 个已绑定角色/);
  assert.match(afterToastText, /acme\/alpha \/ Judge/);
  assert.match(afterToastText, /acme\/beta \/ Worker-A/);
  assert.match(afterToastText, /不会自动解绑/);
  assert.equal(afterToastText.includes(secretConvA), false);
  assert.equal(afterToastText.includes(secretConvB), false);

  // Open revoke dialog for Peer Two (0 bound roles) -> no affected warning alert
  dlg.clickElement(findButtonsByText(dlg, /^撤销$/)[1]);
  const dialog2Text = dlg.textOf();
  assert.equal(dialog2Text.includes('该设备名下仍有'), false);
  dlg.clickElement(findButtonByText(dlg, /确认撤销/));
  await new Promise((r) => setTimeout(r, 20));
  dlg.settle();
  assert.match(dlg.textOf(), /saltEpoch 5/);
});

test('Issue #362 AC-1 & AC-2: Center stop confirmation with paired peers (cancel/pending/error/confirm), direct stop when 0 active peers, and symmetric ThinClientPairCard hiding', async (t) => {
  const ui = await loadTabUi(t);
  assert.match(readSrc('src/ui/components/settings/ControlCenterDialogs.tsx'), /e\.preventDefault\(\)/);

  const calls = [];
  let toggleMode = 'ok';
  let resolveToggle = null;
  let peersPayload = [
    { nodeId: 'node:1111222233334444', pubKeyFp: FAKE_FP, displayName: 'Office Mac', locality: 'lan', pairedAt: 1000, revokedAt: null },
    { nodeId: 'node:5555666677778888', pubKeyFp: FAKE_FP, displayName: 'Home Studio', locality: 'lan', pairedAt: 1000, revokedAt: null },
  ];

  const makeProps = (overrides = {}) => ({
    open: true,
    controlMode: 'control',
    connectionState: 'online',
    controlServer: { enabled: true, host: '0.0.0.0', port: 9443, displayName: 'Main Center' },
    controlRuntime: {
      listening: true,
      url: 'https://0.0.0.0:9443',
      host: '0.0.0.0',
      port: 9443,
      pid: 200,
      mode: 'host-managed',
      nodeId: 'node:9999aaaabbbbcccc',
      instanceBootId: 'boot-362',
      pubKeyFp: FAKE_FP,
      displayName: 'Main Center',
      lastError: '',
    },
    pairedPeersCount: 2,
    callUiTool: async (name, args) => {
      calls.push({ name, args });
      if (name === 'ui_control_peers_list') {
        return { ok: true, peers: peersPayload };
      }
      if (name === 'ui_control_server_toggle') {
        if (toggleMode === 'deferred') {
          return new Promise((r) => {
            resolveToggle = r;
          });
        }
        if (toggleMode === 'fail') {
          return { ok: false, code: 'CONTROL_STOP_TIMEOUT', error: 'Stop timed out' };
        }
        return {
          ok: true,
          state: {
            controlMode: 'control',
            connectionState: 'online',
            controlServer: { enabled: false, host: '0.0.0.0', port: 9443, displayName: 'Main Center' },
            controlRuntime: { listening: false, lastError: '' },
            pairedPeersCount: 2,
            config: { repos: [], subscriptions: [], dispatchEnabled: false },
          },
        };
      }
      return { ok: true };
    },
    onStateUpdated: () => {},
    ...overrides,
  });

  // 1. Center running (!isThinClient) hides ThinClientPairCard while showing ControlCenterCard
  const m = mountTab(ui, makeProps());
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  const runningText = m.textOf();
  assert.match(runningText, /作为 Control 中心（本端托管）/);
  assert.equal(/接入其他 Control（Thin Client）/.test(runningText), false, 'Running Center must hide ThinClientPairCard');
  assert.equal(findButtonByText(m, /一键配对并接入/), undefined);

  // 2. Clicking Stop with paired peers opens confirmation AlertDialog; cancel does NOT stop
  m.clickElement(findButtonByText(m, /^停止$/));
  const confirmText = m.textOf();
  assert.match(confirmText, /确认停止 Control 中心？/);
  assert.match(confirmText, /2 台已配对设备/);
  assert.match(confirmText, /Office Mac/);
  assert.match(confirmText, /Home Studio/);
  assert.match(confirmText, /暂时进入离线只读态/);
  assert.match(confirmText, /保留信任与配对关系，不会撤销授权/);
  assert.match(confirmText, /重启 Center 后自动恢复连接/);
  assert.equal(calls.some((c) => c.name === 'ui_control_server_toggle'), false);

  m.clickElement(findButtonByText(m, /^取消$/));
  assert.equal(/确认停止 Control 中心？/.test(m.textOf()), false);
  assert.equal(calls.some((c) => c.name === 'ui_control_server_toggle'), false);

  // 3. Failure during stop keeps confirmation dialog open and renders error inside dialog
  toggleMode = 'fail';
  m.clickElement(findButtonByText(m, /^停止$/));
  m.clickElement(findButtonByText(m, /^确认停止$/));
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.match(m.textOf(), /确认停止 Control 中心？/);
  assert.match(m.textOf(), /CONTROL_STOP_TIMEOUT|Stop timed out/);

  // 4. Deferred confirm prevents double-submit, keeps dialog open while pending, closes on success, and restores ThinClientPairCard
  calls.length = 0;
  toggleMode = 'deferred';
  m.clickElement(findButtonByText(m, /^确认停止$/));
  assert.equal(calls.filter((c) => c.name === 'ui_control_server_toggle').length, 1);
  assert.match(m.textOf(), /确认停止 Control 中心？/);
  assert.equal(findButtonByText(m, /^取消$/).props.disabled, true);
  // Second click while in-flight is ignored
  const confirmBtns = findButtonsByText(m, /停止中\.\.\./);
  assert.ok(confirmBtns.length >= 1);
  m.clickElement(confirmBtns[confirmBtns.length - 1]);
  assert.equal(calls.filter((c) => c.name === 'ui_control_server_toggle').length, 1);

  resolveToggle({ ok: true, state: { config: { repos: [], subscriptions: [], dispatchEnabled: false } } });
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.equal(/确认停止 Control 中心？/.test(m.textOf()), false, 'Dialog must close after stop succeeds');

  // When Center stops (!isCenterRunning), ThinClientPairCard is restored after ControlCenterCard
  m.update(makeProps({ controlServer: { enabled: false, host: '0.0.0.0', port: 9443, displayName: 'Main Center' }, controlRuntime: { listening: false, lastError: '' } }));
  const stoppedText = m.textOf();
  assert.match(stoppedText, /接入其他 Control（Thin Client）/);
  assert.ok(findButtonByText(m, /一键配对并接入/));
  assert.ok(stoppedText.indexOf('作为 Control 中心（本端托管）') < stoppedText.indexOf('接入其他 Control（Thin Client）'));

  // 5. Thin Client mode keeps ThinClientPairCard visible even if controlRuntime.listening is true
  m.update(makeProps({ controlMode: 'thin-client', connectionState: 'online', centerNodeId: 'node:9999aaaabbbbcccc' }));
  assert.match(m.textOf(), /接入其他 Control（Thin Client）/);
  assert.equal(/作为 Control 中心（本端托管）/.test(m.textOf()), false);

  // 6. Zero active peers (pairedPeersCount=0 and only revoked peers) stops directly without confirmation dialog
  calls.length = 0;
  toggleMode = 'ok';
  peersPayload = [{ nodeId: 'node:deadbeef00001111', pubKeyFp: FAKE_FP, displayName: 'Revoked Old', locality: 'lan', pairedAt: 1000, revokedAt: 2000 }];
  m.update(makeProps({ pairedPeersCount: 0 }));
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  m.clickElement(findButtonByText(m, /^停止$/));
  assert.equal(/确认停止 Control 中心？/.test(m.textOf()), false, '0 active peers must stop directly without confirmation dialog');
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.equal(calls.some((c) => c.name === 'ui_control_server_toggle' && c.args.enabled === false), true);
  m.unmount();
});

test('Issue #368: ControlCenterDialogs revokeTarget Alert sits outside AlertDialogHeader as direct AlertDialogContent child', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ControlCenterDialogs } from '@/components/settings/ControlCenterDialogs';`
  );

  const makeDialogProps = (previewAffectedRoles) => ({
    thinClientConfirmOpen: false,
    onThinClientConfirmOpenChange: () => {},
    onConfirmThinClientStart: () => {},
    revokeTarget: {
      nodeId: 'node:peer111122223333',
      pubKeyFp: FAKE_FP,
      displayName: 'Office Mac',
      locality: 'lan',
      pairedAt: 1000,
      revokedAt: null,
    },
    onCloseRevokeTarget: () => {},
    previewAffectedRoles,
    formatAffectedRolesSummary: (roles) => roles.map((r) => `${r.repo} / ${r.unit}`).join('、'),
    onConfirmRevoke: () => {},
    stopConfirmOpen: false,
    onStopConfirmOpenChange: () => {},
    affectedPeersCount: 0,
    activePeers: [],
    toggling: false,
    stopDisabled: false,
    stopErrorMsg: '',
    onConfirmStop: () => {},
    formatShortFp: (fp) => String(fp || '').slice(0, 8),
  });

  const m = ui.__mount(
    (p) => ui.createElement(ui.ControlCenterDialogs, p),
    makeDialogProps([
      { repo: 'acme/alpha', unit: 'Judge', role: 'judge' },
      { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a' },
    ])
  );
  t.after(() => m.unmount());

  const openDialogs = m.findAll((n) => n.tag === 'div' && n.props?.['data-stub-content'] === '1');
  assert.equal(openDialogs.length, 1, 'Only revokeTarget dialog should be open');
  const directChildren = (openDialogs[0].children || []).filter((c) => c && typeof c === 'object');
  assert.equal(directChildren.length, 3, 'revokeTarget AlertDialogContent must have Header, Alert, and Footer as direct children');

  const [headerNode, alertNode, footerNode] = directChildren;
  assert.match(String(headerNode.props?.className || ''), /\bshrink-0\b/);
  assert.equal(
    (headerNode.children || []).filter((c) => c && typeof c === 'object').map((c) => c.tag).join(','),
    'h2,p',
    'AlertDialogHeader must contain only Title (h2) and Description (p)'
  );
  assert.equal(headerNode.children?.includes(alertNode), false);
  assert.equal(alertNode.props?.role, 'alert');
  assert.match(String(alertNode.props?.className || ''), /\bshrink-0\b/);
  assert.equal(/\bmt-2\b/.test(String(alertNode.props?.className || '')), false);
  assert.match(m.textOf(alertNode), /该设备名下仍有 2 个已绑定角色或池成员/);
  assert.match(m.textOf(footerNode), /确认撤销/);

  // Boundary: empty previewAffectedRoles renders only Header and Footer with zero Alerts
  m.update(makeDialogProps([]));
  const emptyDialogs = m.findAll((n) => n.tag === 'div' && n.props?.['data-stub-content'] === '1');
  assert.equal(emptyDialogs.length, 1);
  const emptyChildren = (emptyDialogs[0].children || []).filter((c) => c && typeof c === 'object');
  assert.equal(emptyChildren.length, 2);
  assert.equal(m.findAll((n) => n.props?.role === 'alert').length, 0);
});
