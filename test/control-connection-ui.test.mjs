import assert from 'node:assert/strict';
import test from 'node:test';
import { bundleUiModule, readSrc } from './helpers/host-target-ui-harness.mjs';

const FAKE_FP = 'a1b2c3d4'.repeat(8);
const FAKE_PAIR_CODE = 'gtd-pair://v1/fakeSyntheticPayloadForUnitTestsOnly';

async function loadTabUi(t) {
  return bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ToastProvider } from '@/components/ui/toaster';
     export { ControlConnectionTab, formatShortFp, validateControlConnectionDraft, validateControlServerDraft } from '@/components/settings/ControlConnectionTab';`
  );
}

function mountTab(ui, props) {
  return ui.__mount(
    (p) =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.ControlConnectionTab, p)
      ),
    props
  );
}

function findButtonByText(m, textRe) {
  return m.findAll(
    (n) => n.tag === 'button' && textRe.test(m.textOf(n))
  )[0];
}

function findButtonsByText(m, textRe) {
  return m.findAll((n) => n.tag === 'button' && textRe.test(m.textOf(n)));
}

function findButtonByAriaLabel(m, label) {
  return m.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === label)[0];
}

test('formatShortFp, validateControlConnectionDraft backward-compat & registryUrl, and validateControlServerDraft boundaries', async (t) => {
  const ui = await loadTabUi(t);

  assert.equal(ui.formatShortFp(''), '');
  assert.equal(ui.formatShortFp('short16chars'), 'short16chars');
  assert.equal(ui.formatShortFp('0123456789abcdef'), '0123456789abcdef');
  assert.equal(ui.formatShortFp(FAKE_FP), 'a1b2c3d4...b2c3d4');

  const legacy3 = ui.validateControlConnectionDraft({
    discoveryMode: 'manual',
    manualUrl: 'https://192.168.1.10:49889/',
    expectedPubKeyFp: FAKE_FP,
  });
  assert.equal(legacy3.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(legacy3.parsed, 'registryUrl'), false);

  const badReg = ui.validateControlConnectionDraft({
    discoveryMode: 'lan',
    manualUrl: '',
    expectedPubKeyFp: '',
    registryUrl: 'http://insecure.example.com',
  });
  assert.equal(badReg.ok, false);
  assert.equal(badReg.field, 'registryUrl');

  const goodReg = ui.validateControlConnectionDraft({
    discoveryMode: 'lan',
    manualUrl: '',
    expectedPubKeyFp: '',
    registryUrl: 'https://registry.example.com:8443/',
  });
  assert.equal(goodReg.ok, true);
  assert.equal(goodReg.parsed.registryUrl, 'https://registry.example.com:8443');

  assert.equal(ui.validateControlServerDraft({ host: '', port: '', displayName: '' }).ok, true);
  assert.equal(ui.validateControlServerDraft({ host: 'https://bad', port: '0', displayName: '' }).field, 'host');
  assert.equal(ui.validateControlServerDraft({ host: '', port: '70000', displayName: '' }).field, 'port');
  assert.equal(ui.validateControlServerDraft({ host: '', port: '8443', displayName: 'x'.repeat(129) }).field, 'displayName');
  assert.equal(ui.validateControlServerDraft({ host: '', port: '8443', displayName: 'a\u00b7b' }).field, 'displayName');
});

test('AC-1 & AC-7: single-host minimal layout, scope->host sync preserving port, empty host keeps scope=lan, and Thin Client start confirmation', async (t) => {
  const ui = await loadTabUi(t);
  const calls = [];
  const updatedStates = [];

  const m = mountTab(ui, {
    open: true,
    controlMode: 'control',
    connectionState: 'online',
    controlServer: { enabled: false, host: '', port: 0, displayName: '' },
    controlRuntime: { listening: false, lastError: 'Previous bind error', url: '', host: '', port: 0, pid: null, mode: '', nodeId: '', instanceBootId: '', pubKeyFp: '', displayName: '' },
    diagnostics: [{ code: 'EPERM', iface: 'en0' }],
    callUiTool: async (name, args) => {
      calls.push({ name, args });
      if (name === 'ui_control_server_toggle') {
        return {
          ok: true,
          state: {
            config: { repos: [], subscriptions: [], dispatchEnabled: false },
            controlRuntime: {
              listening: true,
              url: 'https://0.0.0.0:9443',
              host: '0.0.0.0',
              port: 9443,
              pid: 42,
              mode: 'standalone-control',
              nodeId: 'node:1111222233334444',
              instanceBootId: 'boot-1',
              pubKeyFp: FAKE_FP,
              displayName: 'Studio Center',
              lastError: '',
            },
          },
        };
      }
      return { ok: true };
    },
    onStateUpdated: (next) => updatedStates.push(next),
  });

  const initialText = m.textOf();
  assert.match(initialText, /单机模式/);
  assert.match(initialText, /Previous bind error/);
  assert.match(initialText, /EPERM \(en0\)/);
  assert.match(initialText, /一键启动 Control 中心/);
  assert.match(initialText, /一键配对并接入/);
  assert.match(initialText, /高级自定义网络配置/);
  assert.equal(m.findAll((n) => n.tag === 'input' && n.props?.type === 'password').length, 1);
  // Collapsible is collapsed by default: advanced inputs are absent from DOM
  assert.equal(/Control 显示名称/.test(initialText), false);

  // Open advanced section, set custom port=9443 with empty host, switch scope to 'lan', then clear host back to ''
  m.clickElement(findButtonByText(m, /高级自定义网络配置/));
  assert.match(m.textOf(), /Control 显示名称/);
  assert.equal(Boolean(findButtonByText(m, /应用并重启/)), false, 'Must not show duplicate save button when stopped');

  const portInput = m.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-ctrl-port'))[0];
  m.changeValue(portInput, '9443');

  // Switch Card A scope to 'lan' -> syncs host draft to 0.0.0.0 while preserving port 9443
  const lanOpt = m.findAll((n) => n.tag === 'button' && n.props?.['data-value'] === 'lan' && /允许局域网/.test(m.textOf(n)))[0];
  m.clickElement(lanOpt);
  assert.match(m.textOf(), /0\.0\.0\.0/);
  assert.match(m.textOf(), /保留端口 9443/);

  // Clear host draft back to '' -> clicking Start MUST pass scope: 'lan' and port: 9443 (never downgrade to 127.0.0.1)
  const hostInput = m.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-ctrl-host'))[0];
  m.changeValue(hostInput, '');

  m.clickElement(findButtonByText(m, /一键启动 Control 中心/));
  await new Promise((r) => setTimeout(r, 10));
  m.settle();

  const toggleCall = calls.find((c) => c.name === 'ui_control_server_toggle');
  assert.ok(toggleCall);
  assert.equal(toggleCall.args.enabled, true);
  assert.equal(toggleCall.args.scope, 'lan');
  assert.equal(toggleCall.args.host, undefined);
  assert.equal(toggleCall.args.port, 9443);
  assert.equal(updatedStates.length, 1);

  // Switch to online Thin Client mode -> ControlCenterCard is hidden (Issue #343 AC-1);
  // switching to control_offline retains ControlCenterCard as offline escape hatch
  calls.length = 0;
  m.update({
    open: true,
    controlMode: 'thin-client',
    connectionState: 'online',
    controlServer: { enabled: false, host: '127.0.0.1', port: 0, displayName: '' },
    controlRuntime: null,
    callUiTool: async (name, args) => {
      calls.push({ name, args });
      return { ok: true };
    },
    onStateUpdated: () => {},
  });
  assert.match(m.textOf(), /已接入 Thin Client/);
  assert.equal(findButtonByText(m, /一键启动 Control 中心/), undefined, 'Online Thin Client must hide ControlCenterCard');
  assert.equal(/作为 Control 中心（本端托管）/.test(m.textOf()), false);

  m.update({
    open: true,
    controlMode: 'thin-client',
    connectionState: 'control_offline',
    readonlySnapshot: true,
    controlServer: { enabled: false, host: '127.0.0.1', port: 0, displayName: '' },
    controlRuntime: null,
    callUiTool: async (name, args) => {
      calls.push({ name, args });
      return { ok: true };
    },
    onStateUpdated: () => {},
  });
  assert.match(m.textOf(), /作为 Control 中心（本端托管）/);
  m.clickElement(findButtonByText(m, /一键启动 Control 中心/));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.some((c) => c.name === 'ui_control_server_toggle' && c.args.enabled === true), true);
  m.unmount();
});

test('AC-2, AC-6 & AC-8: running Center card, pairing code generation, candidate URL switch, clipboard error, revoke & countdown cleanup', async (t) => {
  const ui = await loadTabUi(t);
  const calls = [];
  const intervals = new Map();
  let nextTimerId = 1;
  let fakeNow = 1_700_000_000_000;
  const origDateNow = Date.now;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origNavigator = globalThis.navigator;
  const origDocument = globalThis.document;

  Date.now = () => fakeNow;
  globalThis.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => {
    intervals.delete(id);
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async () => { throw new Error('Clipboard denied'); } } },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: undefined,
  });
  t.after(() => {
    Date.now = origDateNow;
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNavigator });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument });
  });

  let createCount = 0;
  let revokeStatus = 'revoked';
  const baseProps = {
    open: true,
    controlMode: 'control',
    connectionState: 'online',
    controlServer: { enabled: true, host: '0.0.0.0', port: 9443, displayName: 'Main Center' },
    controlRuntime: {
      listening: true,
      url: 'https://0.0.0.0:9443',
      host: '0.0.0.0',
      port: 9443,
      pid: 100,
      mode: 'standalone-control',
      nodeId: 'node:1111222233334444',
      instanceBootId: 'b1',
      pubKeyFp: FAKE_FP,
      displayName: 'Main Center',
      lastError: '',
    },
    pairedPeersCount: 1,
    callUiTool: async (name, args) => {
      calls.push({ name, args });
      if (name === 'ui_control_peers_list') {
        return {
          ok: true,
          count: 2,
          peers: [
            { nodeId: 'node:abcdef1234567890', pubKeyFp: FAKE_FP, displayName: 'Worker Mac', locality: 'lan', pairedAt: fakeNow, revokedAt: null },
            { nodeId: 'node:1111000022223333', pubKeyFp: FAKE_FP, displayName: 'Backup Mac', locality: 'lan', pairedAt: fakeNow, revokedAt: null },
          ],
        };
      }
      if (name === 'ui_control_pair_create') {
        createCount += 1;
        return {
          ok: true,
          voucherId: `v-${createCount}`,
          url: args?.url || 'https://192.168.1.10:9443',
          candidateUrls: ['https://192.168.1.10:9443', 'https://10.0.0.5:9443'],
          pubKeyFp: FAKE_FP,
          pairingToken: 'secret-tok-should-never-appear',
          pairingCode: `${FAKE_PAIR_CODE}-${createCount}`,
          expiresAt: createCount === 1 ? fakeNow + 300_000 : fakeNow + 180_000,
        };
      }
      if (name === 'ui_control_peers_revoke') {
        return {
          ok: true,
          status: revokeStatus,
          nodeId: args.nodeId,
          ...(revokeStatus === 'revoked' ? { saltEpoch: 3 } : {}),
          state: { config: { repos: [], subscriptions: [], dispatchEnabled: false }, pairedPeersCount: 0 },
        };
      }
      return { ok: true };
    },
    onStateUpdated: () => {},
  };

  const m = mountTab(ui, baseProps);
  await new Promise((r) => setTimeout(r, 15));
  m.settle();

  const runText = m.textOf();
  assert.match(runText, /Control 中心运行中/);
  assert.match(runText, /standalone-control/);
  assert.match(runText, /dispatch control daemon stop/);
  assert.match(runText, /a1b2c3d4\.\.\.b2c3d4/);
  assert.match(runText, /Worker Mac/);

  // Generate pairing code
  m.clickElement(findButtonByText(m, /^生成配对码$/));
  await new Promise((r) => setTimeout(r, 15));
  m.settle();

  const pairInput1 = m.findAll((n) => n.tag === 'input' && n.props?.readOnly)[0];
  assert.equal(pairInput1.props.value, `${FAKE_PAIR_CODE}-1`);
  assert.equal(pairInput1.props.title, undefined);
  assert.equal(m.textOf().includes('secret-tok-should-never-appear'), false);
  assert.match(m.textOf(), /剩余 05:00/);
  fakeNow += 60_000;
  for (const tmr of Array.from(intervals.values())) tmr.fn();
  m.settle();
  assert.match(m.textOf(), /剩余 04:00/);

  // Switch candidate URL -> atomically replaces code & resets countdown to new expiresAt (03:00)
  const cand2Btn = m.findAll((n) => n.tag === 'button' && n.props?.['data-value'] === 'https://10.0.0.5:9443')[0];
  m.clickElement(cand2Btn);
  await new Promise((r) => setTimeout(r, 15));
  m.settle();

  const pairInput2 = m.findAll((n) => n.tag === 'input' && n.props?.readOnly)[0];
  assert.equal(pairInput2.props.value, `${FAKE_PAIR_CODE}-2`);
  assert.match(m.textOf(), /旧码不再显示/);
  assert.match(m.textOf(), /剩余 03:00/);

  // 4s polling update with new object references must NOT wipe active unexpired pairing code
  m.update({
    ...baseProps,
    controlServer: { ...baseProps.controlServer },
    controlRuntime: { ...baseProps.controlRuntime },
  });
  assert.equal(m.findAll((n) => n.tag === 'input' && n.props?.readOnly)[0].props.value, `${FAKE_PAIR_CODE}-2`);

  // Clipboard failure shows error without leaking pairingCode
  m.clickElement(findButtonByText(m, /^复制$/));
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  const afterCopyErr = m.textOf();
  assert.match(afterCopyErr, /自动复制失败/);
  assert.equal(afterCopyErr.includes(`${FAKE_PAIR_CODE}-2`), false, 'Error/toast must never leak pairingCode');

  // Countdown reaches zero -> clears pairingCode, shows expiry notice & clears timer
  fakeNow += 181_000;
  for (const tmr of Array.from(intervals.values())) tmr.fn();
  m.settle();
  assert.equal(m.findAll((n) => n.tag === 'input' && n.props?.readOnly).length, 0);
  assert.match(m.textOf(), /配对码已过期，请重新生成/);
  assert.equal(intervals.size, 0);

  // Revoke peer 1 (revoked + saltEpoch) -> then peer 2 (already_revoked)
  const revokeBtns = findButtonsByText(m, /^撤销$/);
  m.clickElement(revokeBtns[0]);
  assert.match(m.textOf(), /saltEpoch/);
  m.clickElement(findButtonByText(m, /确认撤销/));
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.match(m.textOf(), /已撤销配对设备/);
  assert.match(m.textOf(), /saltEpoch 3/);

  revokeStatus = 'already_revoked';
  m.clickElement(findButtonsByText(m, /^撤销$/)[1]);
  m.clickElement(findButtonByText(m, /确认撤销/));
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.match(m.textOf(), /未再次轮换盐值/);

  // Generate code then click Stop -> clears pairingCode & timer; then test open=false and direct unmount()
  m.clickElement(findButtonByText(m, /^生成配对码$/));
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.ok(intervals.size > 0);
  m.clickElement(findButtonByText(m, /^停止$/));
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.equal(m.findAll((n) => n.tag === 'input' && n.props?.readOnly).length, 0);
  assert.equal(intervals.size, 0);

  m.clickElement(findButtonByText(m, /^生成配对码$/));
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.ok(intervals.size > 0);
  m.update({ ...baseProps, open: false });
  assert.equal(intervals.size, 0, 'Countdown timers must clear when dialog closes');

  m.update({ ...baseProps, open: true });
  m.clickElement(findButtonByText(m, /^生成配对码$/));
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.ok(intervals.size > 0);
  m.unmount();
  assert.equal(intervals.size, 0, 'Direct unmount() must clear active countdown timer');
});

test('AC-3, AC-7 & AC-8: Thin Client pairing, MISSING_REPOS_ON_CENTER (100+ repos), PEER_REVOKED keeps dialog open, SCOPES_CHECK_FAILED & standaloneControlAlert', async (t) => {
  const ui = await loadTabUi(t);
  const calls = [];
  const appliedStates = [];
  const missing105 = Array.from({ length: 105 }, (_, i) => `github.com|default|org/repo-${i + 1}`);

  let step2Mode = 'peer_revoked';
  let step1Mode = 'missing';
  let getStateReject = false;
  const m = mountTab(ui, {
    open: true,
    controlMode: 'control',
    connectionState: 'online',
    callUiTool: async (name, args) => {
      calls.push({ name, args });
      if (name === 'ui_control_pair_accept') {
        if (args.confirmMissingRepos) {
          if (step2Mode === 'peer_revoked') {
            return { ok: false, code: 'PEER_REVOKED', error: 'Peer was revoked on center' };
          }
          if (step2Mode === 'stale_epoch') {
            return { ok: false, code: 'STALE_CONTROL_EPOCH', error: 'Control epoch changed on center' };
          }
          return {
            ok: true,
            confirmedMissingRepos: true,
            url: args.url,
            pubKeyFp: args.pubKeyFp,
            standaloneControlActive: true,
            hint: 'Standalone daemon still active; run dispatch control daemon stop.',
            state: {
              controlMode: 'thin-client',
              connectionState: 'online',
              config: { repos: [], subscriptions: [], dispatchEnabled: false },
            },
          };
        }
        if (step1Mode === 'scopes_failed') {
          return {
            ok: false,
            code: 'SCOPES_CHECK_FAILED',
            error: 'Scope check unreachable',
            pairingAccepted: true,
            url: 'https://192.168.1.20:49889',
            pubKeyFp: FAKE_FP,
            centerNodeId: 'node:9999888877776666',
            controlEpoch: 4,
          };
        }
        if (step1Mode === 'ok_refresh_fail') {
          return {
            ok: true,
            url: 'https://192.168.1.20:49889',
            pubKeyFp: FAKE_FP,
            state: {
              controlMode: 'thin-client',
              connectionState: 'online',
              config: { repos: [], subscriptions: [], dispatchEnabled: false },
            },
          };
        }
        return {
          ok: false,
          code: 'MISSING_REPOS_ON_CENTER',
          pairingAccepted: true,
          url: 'https://192.168.1.20:49889',
          pubKeyFp: FAKE_FP,
          centerNodeId: 'node:9999888877776666',
          centerDisplayName: 'Remote Center',
          controlEpoch: 4,
          missingScopeKeys: missing105,
          missingCount: 105,
        };
      }
      if (name === 'ui_get_state') {
        if (getStateReject) throw new Error('Snapshot RPC timeout');
        return {
          controlMode: 'thin-client',
          connectionState: 'online',
          centerNodeId: 'node:9999888877776666',
          config: { repos: [], subscriptions: [], dispatchEnabled: false },
        };
      }
      return { ok: true };
    },
    onStateUpdated: (next) => appliedStates.push(next),
  });

  const pwInput = m.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0];
  assert.equal(pwInput.props.autoComplete, 'off');
  m.changeValue(pwInput, FAKE_PAIR_CODE);
  const pairForm = m.findAll((n) => n.tag === 'form')[0];
  m.submitForm(pairForm);
  await new Promise((r) => setTimeout(r, 15));
  m.settle();

  // Pairing code must be cleared immediately after Step 1 pairingAccepted=true
  const pwAfterStep1 = m.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0];
  assert.equal(pwAfterStep1.props.value, '', 'pairingCode must be cleared immediately on pairingAccepted=true');
  const dialogText = m.textOf();
  assert.match(dialogText, /Center 缺少部分本地仓库/);
  assert.match(dialogText, /已完成 Center 侧信任注册/);
  assert.match(dialogText, /org\/repo-105/);
  const scrollBox = m.findAll((n) => n.tag === 'div' && String(n.props?.className || '').includes('max-h-36'))[0];
  assert.ok(scrollBox, 'Missing repos list must be height-bounded scrollable');

  // Step 2 returns PEER_REVOKED and then STALE_CONTROL_EPOCH -> AlertDialog stays open & config untouched
  assert.match(readSrc('src/ui/components/settings/ThinClientPairCard.tsx'), /e\.preventDefault\(\)/);
  m.clickElement(findButtonByText(m, /仍要切换/));
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.match(m.textOf(), /Peer was revoked on center/);
  assert.match(m.textOf(), /Center 缺少部分本地仓库/);
  assert.equal(appliedStates.length, 0);

  step2Mode = 'stale_epoch';
  m.clickElement(findButtonByText(m, /仍要切换/));
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.match(m.textOf(), /STALE_CONTROL_EPOCH/);
  assert.match(m.textOf(), /Control epoch changed on center/);
  assert.match(m.textOf(), /Center 缺少部分本地仓库/);
  assert.equal(appliedStates.length, 0);

  // Step 2 call must NOT include pairingCode
  const step2Call = calls.filter((c) => c.name === 'ui_control_pair_accept' && c.args.confirmMissingRepos)[0];
  assert.equal(step2Call.args.pairingCode, undefined);
  assert.equal(step2Call.args.url, 'https://192.168.1.20:49889');
  assert.equal(step2Call.args.pubKeyFp, FAKE_FP);
  assert.equal(step2Call.args.controlEpoch, 4);

  // Retry Step 2 -> success -> triggers ui_get_state & shows persistent standaloneControlAlert
  step2Mode = 'ok';
  m.clickElement(findButtonByText(m, /仍要切换/));
  await new Promise((r) => setTimeout(r, 20));
  m.settle();
  assert.equal(calls.some((c) => c.name === 'ui_get_state'), true);
  assert.equal(appliedStates.length >= 2, true);
  assert.match(m.textOf(), /dispatch control daemon stop/);

  // SCOPES_CHECK_FAILED with pairingAccepted=true also clears pairingCode and shows trust reminder + code
  step1Mode = 'scopes_failed';
  m.changeValue(m.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0], FAKE_PAIR_CODE);
  m.submitForm(m.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.equal(m.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0].props.value, '');
  assert.match(m.textOf(), /Scope check unreachable \[SCOPES_CHECK_FAILED\]/);
  assert.match(m.textOf(), /已完成 Center 侧信任注册/);

  // Post-pair ui_get_state rejection shows visible recheck warning without leaking pairingCode
  step1Mode = 'ok_refresh_fail';
  getStateReject = true;
  m.changeValue(m.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0], FAKE_PAIR_CODE);
  m.submitForm(m.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 20));
  m.settle();
  assert.match(m.textOf(), /刷新完整节点快照失败.*重新检测/);
  assert.equal(m.textOf().includes(FAKE_PAIR_CODE), false);
  m.unmount();
});

test('AC-4, AC-5 & AC-6: control_offline lock, Thin Client forbids DB actions, disconnect flow, and toggle ok:false configSaved sync', async (t) => {
  const ui = await loadTabUi(t);
  const calls = [];
  const applied = [];

  // 1. control_offline locks all write buttons while keeping 重新检测 & CollapsibleTrigger active
  const offlineMount = mountTab(ui, {
    open: true,
    controlMode: 'thin-client',
    connectionState: 'control_offline',
    readonlySnapshot: true,
    readonly: true,
    controlClient: { discoveryMode: 'manual', manualUrl: 'https://192.168.1.5:49889', expectedPubKeyFp: FAKE_FP, registryUrl: 'https://reg.example.com' },
    callUiTool: async (name, args) => {
      calls.push({ name, args });
      return { ok: true };
    },
    onStateUpdated: () => {},
  });

  assert.match(offlineMount.textOf(), /control_offline \(只读\)/);
  const recheckBtn = findButtonByText(offlineMount, /重新检测/);
  assert.equal(Boolean(recheckBtn.props.disabled), false, '重新检测 must stay enabled in control_offline');
  assert.equal(findButtonByAriaLabel(offlineMount, '修改配对码').props.disabled, true);
  assert.equal(findButtonByAriaLabel(offlineMount, '断开 Thin Client').props.disabled, true);
  assert.equal(offlineMount.findAll((n) => n.tag === 'button' && String(n.props?.id || '').endsWith('-center-scope'))[0].props.disabled, true);
  assert.equal(findButtonByText(offlineMount, /一键启动 Control 中心/).props.disabled, true);
  offlineMount.clickElement(findButtonByText(offlineMount, /高级自定义网络配置/));
  for (const suffix of ['-ctrl-host', '-ctrl-port', '-ctrl-display-name', '-manual-url', '-pub-fp', '-registry-url']) {
    const inp = offlineMount.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith(suffix))[0];
    assert.equal(inp?.props?.disabled, true, `${suffix} must be disabled in control_offline`);
  }
  assert.equal(offlineMount.findAll((n) => n.tag === 'button' && String(n.props?.id || '').endsWith('-discovery-mode'))[0].props.disabled, true);
  assert.equal(offlineMount.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-registry-url'))[0]?.props?.value, 'https://reg.example.com');
  assert.equal(findButtonByText(offlineMount, /保存客户端配置/).props.disabled, true);
  assert.equal(calls.length, 0, 'Must never call ui_control_peers_list or any DB action when control_offline');
  offlineMount.unmount();

  // 2. Online Thin Client forbids ui_control_peers_list / pair_create / toggle({enabled:false}) and supports disconnect
  calls.length = 0;
  const thinMount = mountTab(ui, {
    open: true,
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    centerNodeId: 'node:1111222233334444',
    controlRuntime: { listening: true, url: 'https://127.0.0.1:1', host: '127.0.0.1', port: 1, pid: 1, mode: 'host-managed', nodeId: 'x', instanceBootId: 'y', pubKeyFp: FAKE_FP, displayName: 'X', lastError: '' },
    controlClient: { discoveryMode: 'manual', manualUrl: 'https://192.168.1.5:49889', expectedPubKeyFp: FAKE_FP, registryUrl: 'https://reg.example.com' },
    callUiTool: async (name, args) => {
      calls.push({ name, args });
      return { ok: true, state: { config: { repos: [], subscriptions: [], dispatchEnabled: false } } };
    },
    onStateUpdated: (next) => applied.push(next),
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(calls.length, 0, 'Online Thin Client must never call ui_control_peers_list even if controlRuntime exists');
  assert.equal(findButtonsByText(thinMount, /生成配对码/).length, 0);

  thinMount.clickElement(findButtonByAriaLabel(thinMount, '断开 Thin Client'));
  thinMount.clickElement(findButtonByText(thinMount, /确认断开/));
  await new Promise((r) => setTimeout(r, 15));
  const disconnectCall = calls.find((c) => c.name === 'ui_save_config');
  assert.ok(disconnectCall);
  assert.deepEqual(disconnectCall.args, {
    controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '' },
  });
  thinMount.unmount();

  // 3. ui_control_server_toggle ok:false with configSaved:true syncs res.state & shows reason/guidance
  for (const code of ['STANDALONE_CONTROL_ACTIVE', 'SIDECAR_NOT_RUNNING', 'CONTROL_START_FAILED', 'CONTROL_STOP_TIMEOUT']) {
    const syncStates = [];
    const errMount = mountTab(ui, {
      open: true,
      controlMode: 'control',
      connectionState: 'online',
      controlRuntime: code === 'CONTROL_STOP_TIMEOUT'
        ? { listening: true, url: 'https://127.0.0.1:4444', host: '127.0.0.1', port: 4444, pid: 2, mode: 'host-managed', nodeId: 'node:1111222233334444', instanceBootId: 'b', pubKeyFp: FAKE_FP, displayName: 'C', lastError: '' }
        : null,
      callUiTool: async () => ({
        ok: false,
        code,
        configSaved: true,
        hint: `Hint for ${code}`,
        state: { config: { repos: [], subscriptions: [], dispatchEnabled: false }, marker: code },
      }),
      onStateUpdated: (next) => syncStates.push(next),
    });
    const btn = findButtonByText(errMount, code === 'CONTROL_STOP_TIMEOUT' ? /^停止$/ : /一键启动 Control 中心/);
    errMount.clickElement(btn);
    await new Promise((r) => setTimeout(r, 15));
    errMount.settle();
    assert.equal(syncStates.length, 1, `${code} must still sync res.state`);
    assert.equal(syncStates[0].marker, code);
    assert.match(errMount.textOf(), /配置已保存/);
    errMount.unmount();
  }

  // 4. Control advanced config never passes controlServer to ui_save_config
  const advSrc = readSrc('src/ui/components/settings/ControlAdvancedSection.tsx');
  assert.equal(advSrc.includes('controlServer'), false);
  const tabSrc = readSrc('src/ui/components/settings/ControlConnectionTab.tsx');
  assert.equal(tabSrc.includes('pairing.mjs'), false);
});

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
    `export { __mount, createElement } from 'react';
     export { ToastProvider } from '@/components/ui/toaster';
     export { TooltipProvider } from '@/components/ui/tooltip';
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
  const revokedTab = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ControlConnectionTab, p)),
    {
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
    }
  );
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

  // Clicking 断开并返回单机 -> 确认断开 invokes ui_save_config({ controlClient })
  revokedTab.clickElement(findButtonByText(revokedTab, /断开并返回单机/));
  assert.match(revokedTab.textOf(), /确认断开并返回单机模式/);
  revokedTab.clickElement(findButtonByText(revokedTab, /确认断开/));
  await new Promise((r) => setTimeout(r, 15));
  revokedTab.settle();
  assert.equal(
    recoveryCalls.some((c) => c.name === 'ui_save_config' && c.args?.controlClient?.manualUrl === '' && c.args?.controlClient?.expectedPubKeyFp === ''),
    true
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

  const dlgOffline = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.SettingsDialog, p))),
    dlgProps
  );
  const offlineFieldsets = dlgOffline.findAll((n) => n.tag === 'fieldset');
  assert.equal(offlineFieldsets.length >= 3, true);
  assert.equal(offlineFieldsets.every((fs) => Boolean(fs.props?.disabled)), true, 'Business tabs must stay readonly-locked when control_offline');
  assert.equal(Boolean(findButtonByText(dlgOffline, /一键启动 Control 中心/).props.disabled), false);
  assert.equal(Boolean(findButtonByText(dlgOffline, /断开并返回单机/).props.disabled), false);

  dlgOffline.update({ ...dlgProps, readonly: true });
  assert.equal(Boolean(findButtonByText(dlgOffline, /一键启动 Control 中心/).props.disabled), true, 'Explicit readonly=true must disable 一键启动 Control 中心');
  assert.equal(Boolean(findButtonByText(dlgOffline, /断开并返回单机/).props.disabled), true, 'Explicit readonly=true must disable 断开并返回单机');
  dlgOffline.unmount();

  // 4. App.tsx must not forward isReadonlyOffline as explicit readonly to SettingsDialog
  const appSrc = readSrc('src/ui/App.tsx');
  const settingsDialogBlock = appSrc.match(/<SettingsDialog\b[\s\S]*?<WindowBindDialog\b/)?.[0] || '';
  assert.ok(settingsDialogBlock.length > 0, 'Expected <SettingsDialog ... /> block in App.tsx');
  assert.equal(
    /\breadonly=\{isReadonlyOffline\}/.test(settingsDialogBlock),
    false,
    'App.tsx must not pass isReadonlyOffline as explicit readonly to SettingsDialog (which would lock ControlConnectionTab)'
  );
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
    `export { __mount, createElement } from 'react';
     export { ToastProvider } from '@/components/ui/toaster';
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
  const tabMount = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ControlConnectionTab, p)),
    {
      open: true,
      controlMode: 'thin-client',
      connectionState: 'online',
      diagnostics: [{ code: 'salt_epoch_mismatch', detail: 'salt mismatch' }],
      callUiTool: async () => ({ ok: true }),
      onStateUpdated: () => {},
    }
  );
  t.after(() => tabMount.unmount());
  assert.match(tabMount.textOf(), /需重新使用配对码配对/);
  assert.equal(tabMount.textOf().includes('扫码'), false);
  tabMount.clickElement(findButtonByText(tabMount, /高级自定义网络配置/));
  assert.match(tabMount.textOf(), /保留既有发现模式/);
  assert.equal(tabMount.textOf().includes('normalizeEndpointUrlStrict'), false);
  assert.equal(tabMount.textOf().includes('normalizeHttpsEndpointUrl'), false);

  // 2. ThinClientPairCard: symmetric global host pairing subtitle + clean disconnect modal copy
  const tcMount = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ThinClientPairCard, p)),
    {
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
    }
  );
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
        return { ok: true, state: { controlMode: 'control', connectionState: 'online', config: { repos: [], subscriptions: [], dispatchEnabled: false } } };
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

  // AC-3: Clicking 修改 expands pairing input + 取消 icon; typing dirty code + error then clicking 取消
  // clears input & error and collapses cleanly without calling callUiTool
  m.clickElement(findButtonByAriaLabel(m, '修改配对码'));
  assert.equal(m.findAll((n) => n.tag === 'input' && n.props?.type === 'password').length, 1);
  assert.ok(findButtonByText(m, /一键配对并接入/));
  const cancelEditBtn = findButtonByAriaLabel(m, '取消修改配对码');
  assert.ok(cancelEditBtn && !cancelEditBtn.props.disabled);
  assert.equal(cancelEditBtn.props.title, '取消修改配对码');

  m.changeValue(m.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0], 'invalid-code');
  m.submitForm(m.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 10));
  m.settle();
  assert.match(m.textOf(), /必须以 gtd-pair:\/\/v1\/ 开头/);

  m.clickElement(findButtonByAriaLabel(m, '取消修改配对码'));
  assert.equal(calls.length, 0, 'Canceling edit must not call RPC or disturb active connection');
  assert.equal(m.findAll((n) => n.tag === 'input' && n.props?.type === 'password').length, 0);
  assert.equal(/必须以 gtd-pair:\/\/v1\/ 开头/.test(m.textOf()), false);
  assert.match(m.textOf(), /gtd-pair:\/\/已生效/);

  // Re-opening 修改 starts with empty input and no stale error
  m.clickElement(findButtonByAriaLabel(m, '修改配对码'));
  const reopenedInput = m.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0];
  assert.equal(reopenedInput.props.value, '');

  // AC-3: Re-pairing success resets editingPairCode=false, collapses back to summary, and clears pairingCode
  m.changeValue(reopenedInput, FAKE_PAIR_CODE);
  m.submitForm(m.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.equal(calls.some((c) => c.name === 'ui_control_pair_accept' && c.args.pairingCode === FAKE_PAIR_CODE), true);
  assert.equal(m.findAll((n) => n.tag === 'input' && n.props?.type === 'password').length, 0);
  assert.match(m.textOf(), /gtd-pair:\/\/已生效/);
  assert.equal(m.textOf().includes(FAKE_PAIR_CODE), false);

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
