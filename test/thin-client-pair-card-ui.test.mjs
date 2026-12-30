import assert from 'node:assert/strict';
import test from 'node:test';
import { bundleUiModule, readSrc } from './helpers/host-target-ui-harness.mjs';
import {
  FAKE_FP,
  FAKE_PAIR_CODE,
  loadTabUi,
  mountTab,
  findButtonByText,
  findButtonByAriaLabel,
} from './helpers/control-connection-ui-helpers.mjs';

test('Issue #331 AC-1..AC-4: ThinClientPairCard pendingResume retry, cancel-after-missing-repos resume, PEER_REVOKED/NODE_NOT_PAIRED clear, and local-center/disconnect cleanup', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ToastProvider } from '@/components/ui/toaster';
     export { ControlConnectionTab } from '@/components/settings/ControlConnectionTab';
     export { ThinClientPairCard } from '@/components/settings/ThinClientPairCard';`
  );

  // Source-level security check: PendingPairResume must never reference pairingToken or pairingCode
  const pairCardSrc = readSrc('src/ui/components/settings/ThinClientPairCard.tsx');
  const pendingInterface = pairCardSrc.match(/export interface PendingPairResume\s*\{[\s\S]*?\}/)?.[0] || '';
  assert.ok(pendingInterface.length > 0);
  assert.equal(/pairingToken|pairingCode/.test(pendingInterface), false);

  // 1. SCOPES_CHECK_FAILED -> keeps pendingResume with 继续完成切换 & 清除并重来 -> transient fail preserves -> recovery succeeds
  const calls1 = [];
  let pairSuccessCount1 = 0;
  let resumeStage = 'transient_fail';
  const m1 = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ThinClientPairCard, p)),
    {
      baseId: 'tc-331-scopes',
      open: true,
      isOffline: false,
      isReadonly: false,
      isThinClient: false,
      centerNodeId: '',
      inFlightRef: { current: false },
      mountedRef: { current: true },
      callUiTool: async (name, args) => {
        calls1.push({ name, args });
        if (args.pairingCode) {
          return {
            ok: false,
            code: 'SCOPES_CHECK_FAILED',
            error: 'Temporary timeout',
            pairingAccepted: true,
            url: 'https://192.168.1.30:49889',
            pubKeyFp: FAKE_FP,
            centerNodeId: 'node:3333444455556666',
            centerDisplayName: 'Studio Center',
            controlEpoch: 5,
          };
        }
        if (args.resumeAfterPair) {
          if (resumeStage === 'transient_fail') {
            return {
              ok: false,
              code: 'SCOPES_CHECK_FAILED',
              error: 'Still unreachable',
              pairingAccepted: true,
              url: 'https://192.168.1.30:49889',
              pubKeyFp: FAKE_FP,
              centerNodeId: 'node:3333444455556666',
              controlEpoch: 5,
            };
          }
          return {
            ok: true,
            pairingAccepted: true,
            confirmedMissingRepos: false,
            url: 'https://192.168.1.30:49889',
            pubKeyFp: FAKE_FP,
            state: { controlMode: 'thin-client', connectionState: 'online', config: { repos: [], subscriptions: [], dispatchEnabled: false } },
          };
        }
        return { ok: true };
      },
      onStateUpdated: () => {},
      onPairSuccess: async () => {
        pairSuccessCount1 += 1;
      },
      onDisconnectSuccess: () => {},
      formatControlFailureMessage: (r, fb) => `${r?.error || fb}${r?.code ? ` [${r.code}]` : ''}`,
      sanitizeMessageSecret: (msg) => msg,
      formatShortFp: (fp) => String(fp || '').slice(0, 8),
    }
  );
  t.after(() => m1.unmount());

  m1.changeValue(m1.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0], FAKE_PAIR_CODE);
  m1.submitForm(m1.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 15));
  m1.settle();

  assert.match(m1.textOf(), /已完成 Center 侧信任注册/);
  assert.match(m1.textOf(), /Studio Center/);
  assert.equal(m1.textOf().includes(FAKE_PAIR_CODE), false);
  const resumeBtn1 = findButtonByText(m1, /^继续完成切换$/);
  const clearBtn1 = findButtonByText(m1, /^清除并重来$/);
  assert.ok(resumeBtn1 && clearBtn1);

  // First retry hits transient SCOPES_CHECK_FAILED -> keeps pendingResume & 继续完成切换
  m1.clickElement(resumeBtn1);
  await new Promise((r) => setTimeout(r, 15));
  m1.settle();
  assert.match(m1.textOf(), /Still unreachable \[SCOPES_CHECK_FAILED\]/);
  assert.ok(findButtonByText(m1, /^继续完成切换$/));
  const retryCall1 = calls1.find((c) => c.args?.resumeAfterPair === true);
  assert.deepEqual(retryCall1.args, {
    url: 'https://192.168.1.30:49889',
    pubKeyFp: FAKE_FP,
    controlEpoch: 5,
    resumeAfterPair: true,
  });

  // Network recovers -> second retry succeeds and clears pendingResume
  resumeStage = 'ok';
  m1.clickElement(findButtonByText(m1, /^继续完成切换$/));
  await new Promise((r) => setTimeout(r, 15));
  m1.settle();
  assert.equal(pairSuccessCount1, 1);
  assert.equal(findButtonByText(m1, /^继续完成切换$/), undefined);
  assert.equal(/Still unreachable/.test(m1.textOf()), false);

  // 2. Cancel MISSING_REPOS_ON_CENTER -> keeps 继续完成切换 -> retry does NOT skip confirmation -> opens modal again
  const calls2 = [];
  const m2 = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ThinClientPairCard, p)),
    {
      baseId: 'tc-331-missing',
      open: true,
      isOffline: false,
      isReadonly: false,
      isThinClient: true,
      centerNodeId: 'node:aaaa1111bbbb2222',
      inFlightRef: { current: false },
      mountedRef: { current: true },
      callUiTool: async (name, args) => {
        calls2.push({ name, args });
        if (name === 'ui_control_pair_accept' && !args.confirmMissingRepos) {
          return {
            ok: false,
            code: 'MISSING_REPOS_ON_CENTER',
            pairingAccepted: true,
            url: 'https://192.168.1.31:49889',
            pubKeyFp: FAKE_FP,
            centerNodeId: 'node:7777888899990000',
            centerDisplayName: args.resumeAfterPair ? '' : 'Missing Center',
            controlEpoch: 6,
            missingScopeKeys: ['github.com|default|acme/missing'],
            missingCount: 1,
          };
        }
        return {
          ok: true,
          centerRevoked: true,
          alreadyRevoked: false,
          state: { controlMode: 'control', connectionState: 'online', config: { repos: [], subscriptions: [], dispatchEnabled: false } },
        };
      },
      onStateUpdated: () => {},
      onPairSuccess: async () => {},
      onDisconnectSuccess: () => {},
      formatControlFailureMessage: (r, fb) => r?.error || fb,
      sanitizeMessageSecret: (msg) => msg,
      formatShortFp: (fp) => String(fp || '').slice(0, 8),
    }
  );
  t.after(() => m2.unmount());

  m2.clickElement(findButtonByAriaLabel(m2, '修改配对码'));
  m2.changeValue(m2.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0], FAKE_PAIR_CODE);
  m2.submitForm(m2.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 15));
  m2.settle();
  m2.clickElement(findButtonByText(m2, /^取消切换$/));
  assert.equal(/Center 缺少部分本地仓库/.test(m2.textOf()), false);
  assert.ok(findButtonByText(m2, /^继续完成切换$/));

  m2.clickElement(findButtonByText(m2, /^继续完成切换$/));
  await new Promise((r) => setTimeout(r, 15));
  m2.settle();
  const resumeMissingCall = calls2.find((c) => c.args?.resumeAfterPair === true);
  assert.equal(resumeMissingCall.args.confirmMissingRepos, undefined);
  assert.match(m2.textOf(), /Center 缺少部分本地仓库/);
  assert.match(m2.textOf(), /Missing Center/);

  // Cancelling again and clicking 断开并返回单机 clears pendingResume
  m2.clickElement(findButtonByText(m2, /^取消切换$/));
  assert.ok(findButtonByText(m2, /^继续完成切换$/));
  m2.clickElement(findButtonByText(m2, /断开并返回单机/));
  m2.clickElement(findButtonByText(m2, /确认断开/));
  await new Promise((r) => setTimeout(r, 15));
  m2.settle();
  assert.equal(findButtonByText(m2, /^继续完成切换$/), undefined);

  // 3. PEER_REVOKED / NODE_NOT_PAIRED on resume clears pendingResume and guides user to re-pair
  for (const revokeCode of ['PEER_REVOKED', 'NODE_NOT_PAIRED']) {
    const m3 = ui.__mount(
      (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ThinClientPairCard, p)),
      {
        baseId: `tc-331-${revokeCode}`,
        open: true,
        isOffline: false,
        isReadonly: false,
        isThinClient: false,
        centerNodeId: '',
        inFlightRef: { current: false },
        mountedRef: { current: true },
        callUiTool: async (_name, args) => {
          if (args.pairingCode) {
            return {
              ok: false,
              code: 'SCOPES_CHECK_FAILED',
              error: 'Net blip',
              pairingAccepted: true,
              url: 'https://192.168.1.32:49889',
              pubKeyFp: FAKE_FP,
              centerNodeId: 'node:1234123412341234',
              controlEpoch: 2,
            };
          }
          return {
            ok: false,
            code: revokeCode,
            error: `Rejected: ${revokeCode}`,
            pairingAccepted: false,
          };
        },
        onStateUpdated: () => {},
        onPairSuccess: async () => {},
        onDisconnectSuccess: () => {},
        formatControlFailureMessage: (r, fb) => r?.error || fb,
        sanitizeMessageSecret: (msg) => msg,
        formatShortFp: (fp) => String(fp || '').slice(0, 8),
      }
    );
    m3.changeValue(m3.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0], FAKE_PAIR_CODE);
    m3.submitForm(m3.findAll((n) => n.tag === 'form')[0]);
    await new Promise((r) => setTimeout(r, 15));
    m3.settle();
    assert.ok(findButtonByText(m3, /^继续完成切换$/));

    m3.clickElement(findButtonByText(m3, /^继续完成切换$/));
    await new Promise((r) => setTimeout(r, 15));
    m3.settle();
    assert.equal(findButtonByText(m3, /^继续完成切换$/), undefined, `${revokeCode} must clear pendingResume`);
    assert.match(m3.textOf(), new RegExp(`${revokeCode}.*已清除待续接状态`));
    assert.match(m3.textOf(), /重新生成配对码/);
    m3.unmount();
  }

  // 4. 清除并重来 clears pendingResume & errorMsg, and ControlConnectionTab start local Center clears pendingResume
  const tabMount = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ControlConnectionTab, p)),
    {
      open: true,
      controlMode: 'control',
      connectionState: 'online',
      controlServer: { enabled: false, host: '127.0.0.1', port: 0, displayName: '' },
      controlRuntime: null,
      callUiTool: async (name) => {
        if (name === 'ui_control_pair_accept') {
          return {
            ok: false,
            code: 'SCOPES_CHECK_FAILED',
            error: 'Net blip',
            pairingAccepted: true,
            url: 'https://192.168.1.33:49889',
            pubKeyFp: FAKE_FP,
            centerNodeId: 'node:5555666677778888',
            controlEpoch: 2,
          };
        }
        if (name === 'ui_control_server_toggle') {
          return {
            ok: true,
            state: {
              controlMode: 'control',
              connectionState: 'online',
              controlServer: { enabled: true, host: '127.0.0.1', port: 9555, displayName: 'Local' },
              controlRuntime: { listening: true, url: 'https://127.0.0.1:9555', host: '127.0.0.1', port: 9555, pid: 10, mode: 'host-managed', nodeId: 'node:1111222233334444', instanceBootId: 'b', pubKeyFp: FAKE_FP, displayName: 'Local', lastError: '' },
              config: { repos: [], subscriptions: [], dispatchEnabled: false },
            },
          };
        }
        return { ok: true, peers: [] };
      },
      onStateUpdated: () => {},
    }
  );
  t.after(() => tabMount.unmount());

  tabMount.changeValue(tabMount.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0], FAKE_PAIR_CODE);
  tabMount.submitForm(tabMount.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 15));
  tabMount.settle();
  assert.ok(findButtonByText(tabMount, /^继续完成切换$/));
  tabMount.clickElement(findButtonByText(tabMount, /^清除并重来$/));
  assert.equal(findButtonByText(tabMount, /^继续完成切换$/), undefined);
  assert.equal(/Net blip/.test(tabMount.textOf()), false);

  // Trigger pendingResume again, then start local Control Center -> clears pendingResume
  tabMount.changeValue(tabMount.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0], FAKE_PAIR_CODE);
  tabMount.submitForm(tabMount.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 15));
  tabMount.settle();
  assert.ok(findButtonByText(tabMount, /^继续完成切换$/));

  tabMount.clickElement(findButtonByText(tabMount, /一键启动 Control 中心/));
  await new Promise((r) => setTimeout(r, 15));
  tabMount.settle();
  assert.equal(findButtonByText(tabMount, /^继续完成切换$/), undefined, 'Starting local Control Center must clear pendingResume');
});

test('Issue #343 AC-1..AC-3: online Thin Client hides ControlCenterCard, collapses pairing input to sanitized summary with edit/cancel/disconnect icons, and auto-expands on PEER_REVOKED', async (t) => {
  const ui = await loadTabUi(t);
  const calls = [];
  const baseThinClientProps = {
    open: true,
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    centerNodeId: 'node:7c1a9b2e3d4f5061',
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: 'https://192.168.1.10:49889',
      expectedPubKeyFp: FAKE_FP,
      registryUrl: '',
    },
    callUiTool: async (name, args) => {
      calls.push({ name, args });
      if (name === 'ui_control_pair_accept') {
        return {
          ok: true,
          url: 'https://192.168.1.25:49889',
          pubKeyFp: FAKE_FP,
          state: {
            controlMode: 'thin-client',
            connectionState: 'online',
            centerNodeId: 'node:8888777766665555',
            config: {
              repos: [],
              subscriptions: [],
              dispatchEnabled: false,
              controlClient: {
                discoveryMode: 'manual',
                manualUrl: 'https://192.168.1.25:49889',
                expectedPubKeyFp: FAKE_FP,
                registryUrl: '',
              },
            },
          },
        };
      }
      return { ok: true };
    },
    onStateUpdated: () => {},
  };

  // AC-1 + AC-2: Online Thin Client hides ControlCenterCard, hides empty pairing input & disabled submit,
  // and renders sanitized summary row with 修改 / 断开 icon buttons
  const m = mountTab(ui, baseThinClientProps);
  t.after(() => m.unmount());

  const onlineText = m.textOf();
  assert.equal(/作为 Control 中心（本端托管）/.test(onlineText), false, 'Online Thin Client must hide ControlCenterCard');
  assert.equal(findButtonByText(m, /一键启动 Control 中心/), undefined);
  assert.equal(m.findAll((n) => n.tag === 'input' && n.props?.type === 'password').length, 0, 'Online paired state must hide pairing input by default');
  assert.equal(findButtonByText(m, /一键配对并接入/), undefined, 'Online paired state must hide disabled submit button');
  assert.equal(/gtd-pair:\/\/v1\//.test(onlineText), false, 'Summary must never contain any pairing code secret');

  assert.match(onlineText, /gtd-pair:\/\/已生效/);
  assert.match(onlineText, /Center: node:7c1\.\.\.4f5061/);
  assert.match(onlineText, /指纹: a1b2c3d4\.\.\.b2c3d4/);
  // Order check: summary row precedes advanced configuration section
  assert.ok(onlineText.indexOf('gtd-pair://已生效') < onlineText.indexOf('高级自定义网络配置'));

  const editBtn = findButtonByAriaLabel(m, '修改配对码');
  const disconnectIconBtn = findButtonByAriaLabel(m, '断开 Thin Client');
  assert.ok(editBtn && !editBtn.props.disabled);
  assert.equal(editBtn.props.title, '修改配对码');
  assert.ok(disconnectIconBtn && !disconnectIconBtn.props.disabled);
  assert.equal(disconnectIconBtn.props.title, '断开 Thin Client');
  assert.equal(findButtonByAriaLabel(m, '取消修改配对码'), undefined);

  // Boundary: empty expectedPubKeyFp omits 指纹: label without crashing
  m.update({
    ...baseThinClientProps,
    controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '', registryUrl: '' },
  });
  assert.equal(/指纹:/.test(m.textOf()), false);
  m.update(baseThinClientProps);

  // AC-3: Clicking 修改 expands pairing input + 取消 icon and focuses input; typing dirty code + error then clicking 取消
  // clears input & error and collapses cleanly without calling callUiTool
  m.clickElement(findButtonByAriaLabel(m, '修改配对码'));
  const expandedInput = m.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0];
  assert.ok(expandedInput);
  assert.equal(expandedInput.focusCalls >= 1, true, 'Clicking 修改配对码 must focus pairing input');
  assert.ok(findButtonByText(m, /一键配对并接入/));
  const cancelEditBtn = findButtonByAriaLabel(m, '取消修改配对码');
  assert.ok(cancelEditBtn && !cancelEditBtn.props.disabled);
  assert.equal(cancelEditBtn.props.title, '取消修改配对码');

  m.changeValue(expandedInput, 'invalid-code');
  m.submitForm(m.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 10));
  m.settle();
  assert.match(m.textOf(), /必须以 gtd-pair:\/\/v1\/ 开头/);

  m.clickElement(findButtonByAriaLabel(m, '取消修改配对码'));
  assert.equal(calls.length, 0, 'Canceling edit must not call RPC or disturb active connection');
  assert.equal(m.findAll((n) => n.tag === 'input' && n.props?.type === 'password').length, 0);
  assert.equal(/必须以 gtd-pair:\/\/v1\/ 开头/.test(m.textOf()), false);
  assert.match(m.textOf(), /gtd-pair:\/\/已生效/);

  // Re-opening 修改 starts with empty masked input, disabled submit, no stale error, and focuses input
  m.clickElement(findButtonByAriaLabel(m, '修改配对码'));
  const reopenedInput = m.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0];
  assert.equal(reopenedInput.props.value, '');
  assert.equal(reopenedInput.props.type, 'password');
  assert.equal(findButtonByText(m, /一键配对并接入/).props.disabled, true);
  assert.equal(reopenedInput.focusCalls >= 1, true);

  // AC-3: Re-pairing success (even after toggling plaintext) resets editingPairCode=false,
  // collapses back to summary, and reopening 修改 starts empty & masked
  m.clickElement(findButtonByAriaLabel(m, '显示配对码'));
  const plaintextInput = m.findAll((n) => n.tag === 'input' && n.props?.type === 'text')[0];
  assert.ok(plaintextInput);
  m.changeValue(plaintextInput, FAKE_PAIR_CODE);
  m.submitForm(m.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.equal(calls.some((c) => c.name === 'ui_control_pair_accept' && c.args.pairingCode === FAKE_PAIR_CODE), true);
  assert.equal(m.findAll((n) => n.tag === 'input' && (n.props?.type === 'password' || n.props?.type === 'text')).length, 0);
  assert.match(m.textOf(), /gtd-pair:\/\/已生效/);
  assert.equal(m.textOf().includes(FAKE_PAIR_CODE), false);

  m.clickElement(findButtonByAriaLabel(m, '修改配对码'));
  const afterSuccessReopen = m.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-pairing-code'))[0];
  assert.ok(afterSuccessReopen);
  assert.equal(afterSuccessReopen.props.value, '');
  assert.equal(afterSuccessReopen.props.type, 'password');
  assert.equal(findButtonByText(m, /一键配对并接入/).props.disabled, true);
  assert.equal(afterSuccessReopen.focusCalls >= 1, true);
  m.clickElement(findButtonByAriaLabel(m, '取消修改配对码'));

  // AC-3: Clicking 断开 icon opens existing disconnect confirmation AlertDialog
  m.clickElement(findButtonByAriaLabel(m, '断开 Thin Client'));
  assert.match(m.textOf(), /确认断开并返回单机模式？/);
  m.clickElement(findButtonByText(m, /^取消$/));
  assert.equal(/确认断开并返回单机模式？/.test(m.textOf()), false);

  // Boundary: explicit readonly=true disables 修改 & 断开 icons
  m.update({ ...baseThinClientProps, readonly: true });
  assert.equal(findButtonByAriaLabel(m, '修改配对码').props.disabled, true);
  assert.equal(findButtonByAriaLabel(m, '断开 Thin Client').props.disabled, true);

  // AC-1 & AC-2: PEER_REVOKED offline state retains ControlCenterCard AND auto-expands pairing input
  for (const revokedCode of ['PEER_REVOKED', 'NODE_NOT_PAIRED', 'FORBIDDEN', 'SALT_EPOCH_MISMATCH']) {
    m.update({
      ...baseThinClientProps,
      connectionState: 'control_offline',
      readonlySnapshot: true,
      offlineReason: revokedCode,
    });
    const revokedText = m.textOf();
    assert.match(revokedText, /作为 Control 中心（本端托管）/, `${revokedCode} must retain ControlCenterCard escape hatch`);
    assert.equal(Boolean(findButtonByText(m, /一键启动 Control 中心/)?.props?.disabled), false);
    assert.equal(m.findAll((n) => n.tag === 'input' && n.props?.type === 'password').length, 1, `${revokedCode} must auto-expand pairing input`);
    assert.ok(findButtonByText(m, /一键配对并接入/));
    assert.equal(/gtd-pair:\/\/已生效/.test(revokedText), false);
    assert.equal(findButtonByAriaLabel(m, '取消修改配对码'), undefined);
    // Order assertion: ControlCenterCard precedes ThinClientPairCard
    assert.ok(revokedText.indexOf('作为 Control 中心（本端托管）') < revokedText.indexOf('接入其他 Control（Thin Client）'));
  }

  // AC-1: Standalone mode (!isThinClient) renders ControlCenterCard BEFORE ThinClientPairCard with input directly visible
  m.update({
    ...baseThinClientProps,
    controlMode: 'control',
    connectionState: 'online',
    readonlySnapshot: false,
    offlineReason: '',
    centerNodeId: '',
  });
  const standaloneText = m.textOf();
  assert.match(standaloneText, /作为 Control 中心（本端托管）/);
  assert.equal(m.findAll((n) => n.tag === 'input' && n.props?.type === 'password').length, 1);
  assert.equal(findButtonByAriaLabel(m, '修改配对码'), undefined);
  assert.equal(findButtonByAriaLabel(m, '断开 Thin Client'), undefined);
  assert.equal(findButtonByAriaLabel(m, '取消修改配对码'), undefined);
  assert.ok(standaloneText.indexOf('作为 Control 中心（本端托管）') < standaloneText.indexOf('接入其他 Control（Thin Client）'));
});

test('Issue #343 regression: PEER_REVOKED recovery to online and confirmed disconnect clear dirty pairingCode & plaintext toggle, while disconnect cancel preserves editing', async (t) => {
  const ui = await loadTabUi(t);

  // Path 1: PEER_REVOKED auto-expands -> type code & show plaintext -> recheck recovers online -> summary -> click 修改配对码
  let currentProps1 = {
    open: true,
    controlMode: 'thin-client',
    connectionState: 'control_offline',
    readonlySnapshot: true,
    offlineReason: 'PEER_REVOKED',
    centerNodeId: 'node:7c1a9b2e3d4f5061',
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: 'https://192.168.1.10:49889',
      expectedPubKeyFp: FAKE_FP,
      registryUrl: '',
    },
    callUiTool: async (name) => {
      if (name === 'ui_check_health') {
        return {
          ok: true,
          connectionState: 'online',
          readonlySnapshot: false,
          offlineReason: '',
          state: {
            controlMode: 'thin-client',
            connectionState: 'online',
            readonlySnapshot: false,
            offlineReason: '',
            centerNodeId: 'node:7c1a9b2e3d4f5061',
            config: {
              repos: [],
              subscriptions: [],
              dispatchEnabled: false,
              controlClient: {
                discoveryMode: 'manual',
                manualUrl: 'https://192.168.1.10:49889',
                expectedPubKeyFp: FAKE_FP,
                registryUrl: '',
              },
            },
          },
        };
      }
      return { ok: true };
    },
    onStateUpdated: (next) => {
      currentProps1 = {
        ...currentProps1,
        controlMode: next.controlMode,
        connectionState: next.connectionState,
        readonlySnapshot: next.readonlySnapshot,
        offlineReason: next.offlineReason,
        centerNodeId: next.centerNodeId,
        controlClient: next.config?.controlClient,
      };
    },
  };

  const m1 = mountTab(ui, currentProps1);
  t.after(() => m1.unmount());

  const revokedInput = m1.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-pairing-code'))[0];
  assert.equal(revokedInput.props.type, 'password');
  m1.clickElement(findButtonByAriaLabel(m1, '显示配对码'));
  const revokedPlain = m1.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-pairing-code'))[0];
  assert.equal(revokedPlain.props.type, 'text');
  m1.changeValue(revokedPlain, FAKE_PAIR_CODE);
  assert.equal(m1.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-pairing-code'))[0].props.value, FAKE_PAIR_CODE);

  // Recheck recovers online -> form collapses -> clicking 修改配对码 must start empty, masked (password), submit disabled, and focused
  m1.clickElement(findButtonByText(m1, /重新检测/));
  await new Promise((r) => setTimeout(r, 15));
  m1.update(currentProps1);
  assert.match(m1.textOf(), /gtd-pair:\/\/已生效/);
  assert.equal(m1.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-pairing-code')).length, 0);

  m1.clickElement(findButtonByAriaLabel(m1, '修改配对码'));
  const afterRecheckInput = m1.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-pairing-code'))[0];
  assert.ok(afterRecheckInput);
  assert.equal(afterRecheckInput.props.value, '');
  assert.equal(afterRecheckInput.props.type, 'password');
  assert.equal(findButtonByAriaLabel(m1, '显示配对码').props['aria-pressed'], false);
  assert.equal(findButtonByText(m1, /一键配对并接入/).props.disabled, true);
  assert.equal(afterRecheckInput.focusCalls >= 1, true);

  // Path 2: Online 修改配对码 -> type code & show plaintext -> disconnect cancel preserves -> confirm disconnect clears standalone input
  let currentProps2 = {
    open: true,
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    offlineReason: '',
    centerNodeId: 'node:7c1a9b2e3d4f5061',
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: 'https://192.168.1.10:49889',
      expectedPubKeyFp: FAKE_FP,
      registryUrl: '',
    },
    callUiTool: async (name) => {
      if (name === 'ui_control_self_revoke') {
        return {
          ok: true,
          centerRevoked: true,
          alreadyRevoked: false,
          state: {
            controlMode: 'control',
            connectionState: 'online',
            readonlySnapshot: false,
            offlineReason: '',
            centerNodeId: '',
            config: {
              repos: [],
              subscriptions: [],
              dispatchEnabled: false,
              controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '', registryUrl: '' },
            },
          },
        };
      }
      return { ok: true };
    },
    onStateUpdated: (next) => {
      currentProps2 = {
        ...currentProps2,
        controlMode: next.controlMode,
        connectionState: next.connectionState,
        readonlySnapshot: next.readonlySnapshot,
        offlineReason: next.offlineReason,
        centerNodeId: next.centerNodeId,
        controlClient: next.config?.controlClient,
      };
    },
  };

  const m2 = mountTab(ui, currentProps2);
  t.after(() => m2.unmount());

  m2.clickElement(findButtonByAriaLabel(m2, '修改配对码'));
  m2.clickElement(findButtonByAriaLabel(m2, '显示配对码'));
  m2.changeValue(m2.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-pairing-code'))[0], FAKE_PAIR_CODE);

  // Cancel disconnect -> editing value, plaintext toggle, and enabled submit MUST remain intact
  m2.clickElement(findButtonByText(m2, /断开并返回单机/));
  assert.match(m2.textOf(), /确认断开并返回单机模式？/);
  m2.clickElement(findButtonByText(m2, /^取消$/));
  const preservedInput = m2.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-pairing-code'))[0];
  assert.equal(preservedInput.props.value, FAKE_PAIR_CODE);
  assert.equal(preservedInput.props.type, 'text');
  assert.equal(Boolean(findButtonByText(m2, /一键配对并接入/).props.disabled), false);

  // Confirm disconnect -> standalone input MUST appear empty, masked (password), and submit disabled
  m2.clickElement(findButtonByText(m2, /断开并返回单机/));
  m2.clickElement(findButtonByText(m2, /确认断开/));
  await new Promise((r) => setTimeout(r, 15));
  m2.update(currentProps2);
  assert.match(m2.textOf(), /作为 Control 中心（本端托管）/);
  const standaloneInput = m2.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-pairing-code'))[0];
  assert.ok(standaloneInput);
  assert.equal(standaloneInput.props.value, '');
  assert.equal(standaloneInput.props.type, 'password');
  assert.equal(findButtonByAriaLabel(m2, '显示配对码').props['aria-pressed'], false);
  assert.equal(findButtonByText(m2, /一键配对并接入/).props.disabled, true);
  assert.equal(m2.textOf().includes(FAKE_PAIR_CODE), false);
});
