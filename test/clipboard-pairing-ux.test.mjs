import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_PAIRING_CODE_BYTES as SERVER_MAX_PAIRING_CODE_BYTES,
  decodePairingCode,
} from '../src/shared/cluster/pairing.mjs';
import {
  bundleUiModule,
  makeTempDir,
  readSrc,
} from './helpers/host-target-ui-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const MIDDLE_DOT = '\u00b7';
const FAKE_FP = 'a1b2c3d4'.repeat(8);
const SYNTHETIC_SECRET_FRAG = 'SyntheticSecretPayloadSegmentForUnitTest99';
const SYNTHETIC_PAIR_CODE = `gtd-pair://v1/${SYNTHETIC_SECRET_FRAG}`;

async function startMcpStdioSession(dataDir) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 10_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const close = async () => {
    if (child.exitCode !== null) return;
    child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  return { rpc, close };
}

test('AC-1 & AC-4: MCP resource declares clipboardWrite without clipboardRead, preserves 5 tools, and keeps mcp-server.mjs <= 800 lines', async (t) => {
  const dataDir = makeTempDir(t, 'gtd-mcp-clip-');
  const session = await startMcpStdioSession(dataDir);
  t.after(() => session.close());

  const initRes = await session.rpc(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'clipboard-test', version: '1.0.0' },
  });
  assert.equal(initRes.result?.serverInfo?.name, 'github-task-dispatch');

  const toolsRes = await session.rpc(2, 'tools/list', {});
  const toolNames = (toolsRes.result?.tools || []).map((tool) => tool.name);
  assert.deepEqual(
    [...toolNames].sort(),
    ['open_task_dispatch', 'ui_action', 'ui_channel_action', 'ui_get_state', 'window_handshake']
  );
  for (const name of toolNames) {
    assert.ok(name.length <= 30, `MCP tool name exceeds 30 chars: ${name}`);
  }

  const listRes = await session.rpc(3, 'resources/list', {});
  const uiResEntry = (listRes.result?.resources || []).find((r) => r.uri === 'ui://task-dispatch/app.html');
  assert.ok(uiResEntry, 'ui://task-dispatch/app.html must appear in resources/list');
  assert.deepEqual(uiResEntry._meta?.ui?.permissions, { clipboardWrite: {} });
  assert.equal(Object.hasOwn(uiResEntry._meta?.ui?.permissions || {}, 'clipboardRead'), false);

  const readRes = await session.rpc(4, 'resources/read', { uri: 'ui://task-dispatch/app.html' });
  const content = readRes.result?.contents?.[0];
  assert.ok(content, 'resources/read must return contents[0]');
  assert.equal(content._meta?.ui?.prefersBorder, true);
  assert.deepEqual(content._meta?.ui?.permissions, { clipboardWrite: {} });
  assert.equal(Object.hasOwn(content._meta?.ui?.permissions || {}, 'clipboardRead'), false);

  const serverLineCount = readSrc('src/server/mcp-server.mjs').replace(/\r?\n$/, '').split(/\r?\n/).length;
  assert.ok(serverLineCount <= 800, `src/server/mcp-server.mjs (${serverLineCount}) must remain <= 800 lines`);
});

test('AC-2: copyTextToClipboard preserves selection/focus on fallback, throws diagnostic errors without leaking text, and succeeds via writeText', async (t) => {
  const ui = await bundleUiModule(t, `export { copyTextToClipboard } from '@/lib/utils';`);
  const prevDocument = globalThis.document;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  t.after(() => {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator);
    else delete globalThis.navigator;
  });

  // 1. writeText succeeds verbatim
  const written = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (txt) => {
          written.push(txt);
        },
      },
    },
  });
  await ui.copyTextToClipboard(SYNTHETIC_PAIR_CODE);
  assert.deepEqual(written, [SYNTHETIC_PAIR_CODE]);

  // 2. writeText rejects -> fallback execCommand succeeds and restores focus & selection
  let execResult = true;
  let restoredFocusCount = 0;
  let removedAllRangesCount = 0;
  const restoredRanges = [];
  const savedRange = { id: 'saved-range-1' };
  const prevActiveEl = {
    focus() {
      restoredFocusCount += 1;
    },
  };
  const bodyChildren = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async () => {
          throw new Error('NotAllowedError: clipboard-write blocked');
        },
      },
    },
  });
  globalThis.document = {
    activeElement: prevActiveEl,
    body: {
      appendChild(node) {
        bodyChildren.push(node);
      },
      removeChild(node) {
        const idx = bodyChildren.indexOf(node);
        if (idx >= 0) bodyChildren.splice(idx, 1);
      },
    },
    getSelection() {
      return {
        rangeCount: 1,
        getRangeAt(i) {
          assert.equal(i, 0);
          return savedRange;
        },
        removeAllRanges() {
          removedAllRangesCount += 1;
        },
        addRange(r) {
          restoredRanges.push(r);
        },
      };
    },
    createElement() {
      return {
        value: '',
        style: {},
        attrs: {},
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        focus() {},
        select() {},
        setSelectionRange() {},
      };
    },
    execCommand(cmd) {
      assert.equal(cmd, 'copy');
      assert.equal(bodyChildren.length, 1);
      assert.equal(bodyChildren[0].attrs['aria-hidden'], 'true');
      return execResult;
    },
  };

  await ui.copyTextToClipboard(SYNTHETIC_PAIR_CODE);
  assert.equal(bodyChildren.length, 0);
  assert.equal(restoredFocusCount, 1);
  assert.equal(removedAllRangesCount, 1);
  assert.deepEqual(restoredRanges, [savedRange]);

  // 3. writeText rejects AND execCommand returns false -> rejects with diagnostic error, zero secret echo
  execResult = false;
  let caughtErr = null;
  try {
    await ui.copyTextToClipboard(SYNTHETIC_PAIR_CODE);
  } catch (err) {
    caughtErr = err;
  }
  assert.ok(caughtErr instanceof Error);
  assert.match(caughtErr.message, /复制失败/);
  assert.match(caughtErr.message, /NotAllowedError/);
  assert.equal(caughtErr.message.includes(SYNTHETIC_SECRET_FRAG), false);
  assert.equal(bodyChildren.length, 0);
  assert.equal(restoredFocusCount, 2);

  // 4. writeText rejects AND document unavailable -> rejects with /复制失败/ & /剪贴板不可用/
  globalThis.document = undefined;
  await assert.rejects(
    () => ui.copyTextToClipboard(SYNTHETIC_PAIR_CODE),
    (err) =>
      err instanceof Error &&
      /复制失败/.test(err.message) &&
      /剪贴板不可用/.test(err.message) &&
      !err.message.includes(SYNTHETIC_SECRET_FRAG)
  );

  // 5. Cleanup/restoration exception in finally must not mask original execCommand failure
  globalThis.document = {
    activeElement: {
      focus() {
        throw new Error('focus restore blocked');
      },
    },
    body: {
      appendChild(node) {
        bodyChildren.push(node);
      },
      removeChild(node) {
        const idx = bodyChildren.indexOf(node);
        if (idx >= 0) bodyChildren.splice(idx, 1);
      },
    },
    getSelection() {
      return {
        rangeCount: 1,
        getRangeAt() {
          return savedRange;
        },
        removeAllRanges() {},
        addRange() {
          throw new Error('selection restore blocked');
        },
      };
    },
    createElement() {
      return {
        value: '',
        style: {},
        setAttribute() {},
        focus() {},
        select() {},
        setSelectionRange() {},
      };
    },
    execCommand() {
      return false;
    },
  };
  await assert.rejects(
    () => ui.copyTextToClipboard(SYNTHETIC_PAIR_CODE),
    (err) =>
      err instanceof Error &&
      /复制失败/.test(err.message) &&
      /NotAllowedError/.test(err.message) &&
      !err.message.includes('selection restore blocked') &&
      !err.message.includes('focus restore blocked') &&
      !err.message.includes(SYNTHETIC_SECRET_FRAG)
  );
});

test('AC-2: ControlCenterCard writes activePair.pairingCode on writeText success and selects input + shows Cmd+C guidance on double failure', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ToastProvider } from '@/components/ui/toaster';
     export { ControlCenterCard } from '@/components/settings/ControlCenterCard';`
  );

  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevDocument = globalThis.document;
  let clipboardImpl = async () => {
    throw new Error('Blocked by host permission policy');
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: (txt) => clipboardImpl(txt) } },
  });
  globalThis.document = undefined;
  t.after(() => {
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator);
    else delete globalThis.navigator;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  });

  const inFlightRef = { current: false };
  const mountedRef = { current: true };
  const openRef = { current: true };
  const m = ui.__mount(
    (props) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ControlCenterCard, props)),
    {
      baseId: 'cc-test',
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
        pid: 99,
        mode: 'standalone-control',
        nodeId: 'node:1111222233334444',
        instanceBootId: 'boot-1',
        pubKeyFp: FAKE_FP,
        displayName: 'Test Center',
        lastError: '',
      },
      scope: 'lan',
      scopeSyncHint: '',
      toggling: false,
      errorMsg: '',
      pairedPeersCount: 0,
      inFlightRef,
      mountedRef,
      openRef,
      callUiTool: async (name) => {
        if (name === 'ui_control_peers_list') return { ok: true, peers: [] };
        if (name === 'ui_control_pair_create') {
          return {
            ok: true,
            voucherId: 'v-321',
            url: 'https://192.168.1.10:9443',
            candidateUrls: ['https://192.168.1.10:9443'],
            pubKeyFp: FAKE_FP,
            pairingCode: SYNTHETIC_PAIR_CODE,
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
  t.after(() => m.unmount());

  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  const genBtn = m.findAll((n) => n.tag === 'button' && /生成配对码/.test(m.textOf(n)))[0];
  m.clickElement(genBtn);
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.match(m.textOf(), /全局宿主配对码（5 分钟有效）/);
  assert.match(m.textOf(), /各仓库数据仍按 scopeKey 严格隔离/);

  // Failure path: writeText rejects and document is undefined -> selects input & shows Cmd+C guidance, never 已复制
  const copyBtnBefore = m.findAll((n) => n.tag === 'button' && /^复制$/.test(m.textOf(n)))[0];
  m.clickElement(copyBtnBefore);
  await new Promise((r) => setTimeout(r, 15));
  m.settle();

  const pairInput = m.findAll((n) => n.tag === 'input' && n.props?.readOnly)[0];
  assert.equal(pairInput.focusCalls, 1, 'Copy failure must focus pairing code input');
  assert.equal(pairInput.selectCalls, 1, 'Copy failure must select pairing code input');
  assert.deepEqual(pairInput.selectionRanges, [[0, SYNTHETIC_PAIR_CODE.length]]);
  assert.equal(pairInput.props['aria-invalid'], true);
  assert.equal(m.findAll((n) => n.tag === 'button' && /已复制/.test(m.textOf(n))).length, 0);
  const errText = m.textOf();
  assert.match(errText, /自动复制失败/);
  assert.match(errText, /Cmd\+C/);
  assert.equal(errText.includes(SYNTHETIC_SECRET_FRAG), false);

  // Success path: writeText available -> writes exact activePair.pairingCode and flips to 已复制
  const written = [];
  clipboardImpl = async (txt) => {
    written.push(txt);
  };
  const copyBtnRetry = m.findAll((n) => n.tag === 'button' && /^复制$/.test(m.textOf(n)))[0];
  m.clickElement(copyBtnRetry);
  await new Promise((r) => setTimeout(r, 15));
  m.settle();

  assert.deepEqual(written, [SYNTHETIC_PAIR_CODE]);
  assert.equal(m.findAll((n) => n.tag === 'button' && /已复制/.test(m.textOf(n))).length, 1);
});

test('AC-3 & AC-4: ThinClientPairCard supports mask toggle, conditional clear button, Chinese error localization without secret echo, and decodePairingCode stays fail-closed', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ToastProvider } from '@/components/ui/toaster';
     export { ControlConnectionTab, sanitizeMessageSecret } from '@/components/settings/ControlConnectionTab';
     export { ThinClientPairCard, MAX_PAIRING_CODE_BYTES, diagnosePairingCodeInput, formatPairingCodeFailure } from '@/components/settings/ThinClientPairCard';`
  );

  // Align frontend MAX_PAIRING_CODE_BYTES with backend source of truth (pairing.mjs)
  assert.equal(ui.MAX_PAIRING_CODE_BYTES, SERVER_MAX_PAIRING_CODE_BYTES);
  assert.equal(SERVER_MAX_PAIRING_CODE_BYTES, 2048);

  const calls = [];
  const m = ui.__mount(
    (props) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ThinClientPairCard, props)),
    {
      baseId: 'tc-test',
      open: true,
      isOffline: false,
      isReadonly: false,
      isThinClient: false,
      centerNodeId: '',
      inFlightRef: { current: false },
      mountedRef: { current: true },
      callUiTool: async (name, args) => {
        calls.push({ name, args });
        return { ok: false, error: 'Invalid pairing code: forbidden whitespace or control characters' };
      },
      onStateUpdated: () => {},
      onPairSuccess: async () => {},
      onDisconnectSuccess: () => {},
      formatControlFailureMessage: (r, fb) => r?.error || fb,
      sanitizeMessageSecret: ui.sanitizeMessageSecret,
      formatShortFp: (fp) => String(fp || '').slice(0, 8),
    }
  );
  t.after(() => m.unmount());

  // Default state: masked (type="password") and Clear button hidden
  const getInput = () => m.findAll((n) => n.tag === 'input' && n.props?.id === 'tc-test-pairing-code')[0];
  const getToggleBtn = () => m.findAll((n) => n.tag === 'button' && /配对码$/.test(String(n.props?.['aria-label'] || '')) && (n.props['aria-label'] === '显示配对码' || n.props['aria-label'] === '隐藏配对码'))[0];
  const getClearBtn = () => m.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '清空配对码')[0];

  assert.equal(getInput().props.type, 'password');
  assert.equal(getToggleBtn().props['aria-pressed'], false);
  assert.equal(getClearBtn(), undefined, 'Clear button must be hidden when input is empty');

  // Toggle visibility to plain text and back
  m.clickElement(getToggleBtn());
  assert.equal(getInput().props.type, 'text');
  assert.equal(getToggleBtn().props['aria-label'], '隐藏配对码');
  assert.equal(getToggleBtn().props['aria-pressed'], true);
  m.clickElement(getToggleBtn());
  assert.equal(getInput().props.type, 'password');

  // Dirty submissions -> clear Chinese diagnosis & zero secret echo
  const secretTokenFrag = 'SuperSecretTokenPart888';
  const exact2048Code = `gtd-pair://v1/${'A'.repeat(SERVER_MAX_PAIRING_CODE_BYTES - 'gtd-pair://v1/'.length)}`;
  assert.equal(Buffer.byteLength(exact2048Code, 'utf8'), 2048);
  assert.equal(ui.diagnosePairingCodeInput(exact2048Code), null, '2048-byte input must pass length check');

  const exact2049PrefixLen = 'gtd-pair://v1/'.length + secretTokenFrag.length;
  const exact2049Code = `gtd-pair://v1/${secretTokenFrag}${'A'.repeat(2049 - exact2049PrefixLen)}`;
  assert.equal(Buffer.byteLength(exact2049Code, 'utf8'), 2049);

  const dirtyCases = [
    {
      name: 'duplicate gtd-pair://v1/',
      value: `gtd-pair://v1/${secretTokenFrag} gtd-pair://v1/SecondSegment999`,
      expectedRe: /多段配对码/,
    },
    {
      name: 'duplicate gtd-pair://v1/ after prefix junk',
      value: `junk-prefix-12345:gtd-pair://v1/${secretTokenFrag}gtd-pair://v1/SecondSegment999`,
      expectedRe: /多段配对码/,
    },
    {
      name: 'long prefix junk >= 14 chars + single gtd-pair://v1/ must not misreport multi-segment',
      value: `copied-from-log:gtd-pair://v1/${secretTokenFrag}`,
      expectedRe: /必须以 gtd-pair:\/\/v1\/ 开头/,
      forbiddenRe: /多段配对码/,
    },
    {
      name: 'newline',
      value: `gtd-pair://v1/${secretTokenFrag}\nextra-line-content`,
      expectedRe: /换行符/,
    },
    {
      name: 'internal space',
      value: `gtd-pair://v1/${secretTokenFrag} trailing-junk`,
      expectedRe: /空格或制表符/,
    },
    {
      name: 'control character',
      value: `gtd-pair://v1/${secretTokenFrag}\x07`,
      expectedRe: /控制字符/,
    },
    {
      name: 'U+00B7 middle dot',
      value: `gtd-pair://v1/${secretTokenFrag}${MIDDLE_DOT}`,
      expectedRe: /中点符号/,
    },
    {
      name: 'wrong prefix',
      value: `https://192.168.1.50:9443/${secretTokenFrag}`,
      expectedRe: /必须以 gtd-pair:\/\/v1\/ 开头/,
    },
    {
      name: 'oversized 2049 bytes (exact boundary +1)',
      value: exact2049Code,
      expectedRe: /2048 字节/,
    },
  ];

  for (const tc of dirtyCases) {
    m.changeValue(getInput(), tc.value);
    assert.ok(getClearBtn(), `Clear button must show when input has content (${tc.name})`);
    m.submitForm(m.findAll((n) => n.tag === 'form')[0]);
    await new Promise((r) => setTimeout(r, 10));
    m.settle();
    const text = m.textOf();
    assert.match(text, tc.expectedRe, `Expected Chinese error for ${tc.name}`);
    if (tc.forbiddenRe) {
      assert.equal(tc.forbiddenRe.test(text), false, `Must not match ${tc.forbiddenRe} for ${tc.name}`);
    }
    assert.equal(text.includes(secretTokenFrag), false, `Must never echo secret for ${tc.name}`);
    assert.equal(text.includes('Invalid pairing code:'), false, `Must localize error for ${tc.name}`);
  }
  assert.equal(calls.length, 0, 'Pre-validated dirty inputs must not send broken pairing code over RPC');

  // Plaintext mode adapts inspection hint without telling user to click eye icon again
  m.clickElement(getToggleBtn());
  m.changeValue(getInput(), `gtd-pair://v1/${secretTokenFrag}\nextra-line`);
  m.submitForm(m.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 10));
  m.settle();
  const plaintextErrText = m.textOf();
  assert.match(plaintextErrText, /检查上方明文内容/);
  assert.equal(/点击眼睛图标/.test(plaintextErrText), false);
  m.clickElement(getToggleBtn());

  // Clear button clears both value & errorMsg and hides itself
  m.clickElement(getClearBtn());
  assert.equal(getInput().props.value, '');
  assert.equal(getClearBtn(), undefined);
  assert.equal(/换行符/.test(m.textOf()), false);

  // Server-returned English decodePairingCode error is also localized with zero echo
  m.changeValue(getInput(), `gtd-pair://v1/${secretTokenFrag}`);
  m.submitForm(m.findAll((n) => n.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 15));
  m.settle();
  assert.equal(calls.length, 1);
  const afterRpcText = m.textOf();
  assert.match(afterRpcText, /非法空白字符|换行|控制字符/);
  assert.equal(afterRpcText.includes(secretTokenFrag), false);
  assert.equal(afterRpcText.includes('Invalid pairing code:'), false);

  // Direct formatter coverage for remaining decodePairingCode errors + dynamic byte limit extraction
  assert.match(
    ui.formatPairingCodeFailure(
      'Invalid pairing code: exceeds 2048 UTF-8 bytes',
      SYNTHETIC_PAIR_CODE,
      ui.sanitizeMessageSecret
    ),
    /2048 字节/
  );
  assert.match(
    ui.formatPairingCodeFailure(
      'Invalid pairing code: exceeds 1024 UTF-8 bytes',
      SYNTHETIC_PAIR_CODE,
      ui.sanitizeMessageSecret
    ),
    /1024 字节/
  );
  assert.match(
    ui.formatPairingCodeFailure('Invalid pairing code: malformed unpadded base64url payload', SYNTHETIC_PAIR_CODE, ui.sanitizeMessageSecret),
    /Base64URL/
  );
  assert.match(
    ui.formatPairingCodeFailure('Invalid pairing code: unsupported version', SYNTHETIC_PAIR_CODE, ui.sanitizeMessageSecret),
    /版本不受支持/
  );
  assert.match(
    ui.formatPairingCodeFailure('Invalid pairing code: wildcard listen host is forbidden', SYNTHETIC_PAIR_CODE, ui.sanitizeMessageSecret),
    /通配符监听地址/
  );

  // Real ControlConnectionTab.sanitizeMessageSecret coverage: partial/unrelated pairing token fragment without Invalid pairing code prefix
  const partialTokenFrag = 'PartialSecretFrag987654';
  const redactedDirect = ui.sanitizeMessageSecret(
    `Center rejected request containing gtd-pair://v1/${partialTokenFrag} in upstream log`,
    SYNTHETIC_PAIR_CODE
  );
  assert.equal(redactedDirect.includes(partialTokenFrag), false);
  assert.match(redactedDirect, /\[REDACTED\]/);

  // Real ControlConnectionTab mounted path: non-"Invalid pairing code:" RPC failure containing embedded gtd-pair://v1/... fragment is redacted in UI
  const tabMount = ui.__mount(
    (props) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ControlConnectionTab, props)),
    {
      open: true,
      controlMode: 'control',
      connectionState: 'online',
      controlServer: { enabled: false, host: '', port: 0, displayName: '' },
      controlRuntime: null,
      diagnostics: [],
      callUiTool: async (name) => {
        if (name === 'ui_control_pair_accept') {
          return {
            ok: false,
            code: 'PAIR_REJECTED',
            error: `Voucher check failed for gtd-pair://v1/${partialTokenFrag}`,
          };
        }
        return { ok: true };
      },
      onStateUpdated: () => {},
    }
  );
  t.after(() => tabMount.unmount());
  const tabInputBefore = tabMount.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-pairing-code'))[0];
  assert.ok(tabInputBefore, 'ControlConnectionTab must render ThinClientPairCard pairing input');
  tabMount.changeValue(tabInputBefore, SYNTHETIC_PAIR_CODE);
  const tabInputAfter = tabMount.findAll((n) => n.tag === 'input' && String(n.props?.id || '').endsWith('-pairing-code'))[0];
  let tabPairForm = tabInputAfter.parent;
  while (tabPairForm && tabPairForm.tag !== 'form') tabPairForm = tabPairForm.parent;
  assert.equal(tabPairForm?.tag, 'form');
  tabMount.submitForm(tabPairForm);
  await new Promise((r) => setTimeout(r, 15));
  tabMount.settle();
  const tabText = tabMount.textOf();
  assert.match(tabText, /\[REDACTED\]/);
  assert.equal(tabText.includes(partialTokenFrag), false);
  assert.equal(tabText.includes(SYNTHETIC_SECRET_FRAG), false);

  // decodePairingCode fail-closed contract check (AC-4)
  assert.throws(() => decodePairingCode(`gtd-pair://v1/${secretTokenFrag} bad`), /forbidden whitespace or control characters/);
  assert.throws(() => decodePairingCode(`gtd-pair://v1/${secretTokenFrag}\nbad`), /forbidden whitespace or control characters/);
  assert.throws(() => decodePairingCode(`gtd-pair://v1/${secretTokenFrag}\x07`), /forbidden whitespace or control characters/);
  assert.throws(() => decodePairingCode(`gtd-pair://v1/${secretTokenFrag}${MIDDLE_DOT}`), /forbidden whitespace or control characters/);
});
