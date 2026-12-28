import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { decodePairingCode } from '../src/shared/cluster/pairing.mjs';
import {
  bundleUiModule,
  createRadixInlineStubPlugin,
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
});

test('AC-2: ControlCenterCard writes activePair.pairingCode on writeText success and selects input + shows Cmd+C guidance on double failure', async (t) => {
  // Use a ref-forwarding harness so pairCodeInputRef.current.focus()/select()/setSelectionRange() are directly observed
  const dir = makeTempDir(t, 'gtd-cc-ref-');
  const entryPath = path.join(dir, 'entry.ts');
  const outPath = path.join(dir, 'bundle.mjs');
  fs.writeFileSync(
    entryPath,
    `export { __mount, createElement } from 'react';
     export { ToastProvider } from '@/components/ui/toaster';
     export { ControlCenterCard } from '@/components/settings/ControlCenterCard';`,
    'utf8'
  );
  const reactShimWithRef = `
export const Fragment = Symbol.for('react.fragment');
const ELEMENT_TYPE = Symbol.for('react.transitional.element');
let currentCtx = null;
let rootState = null;
function areDepsEqual(a, b) { return a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])); }
export function createElement(type, props, ...children) {
  const finalProps = { ...(props || {}) };
  if (children.length === 1) finalProps.children = children[0];
  else if (children.length > 1) finalProps.children = children;
  return { $$typeof: ELEMENT_TYPE, type, props: finalProps, key: finalProps.key ?? null };
}
export function isValidElement(n) { return Boolean(n && typeof n === 'object' && n.$$typeof === ELEMENT_TYPE); }
export function cloneElement(el, extraProps = {}, ...children) {
  const merged = { ...el.props, ...extraProps };
  if (children.length === 1) merged.children = children[0];
  else if (children.length > 1) merged.children = children;
  return { ...el, props: merged };
}
export function forwardRef(renderFn) { return (props) => renderFn(props, props?.ref ?? null); }
export const memo = (c) => c;
export function createContext(d) {
  const ctx = { _currentValue: d };
  ctx.Provider = ({ value, children }) => ({ $$typeof: ELEMENT_TYPE, type: '__CTX__', props: { ctx, value, children }, key: null });
  return ctx;
}
export const useContext = (c) => c?._currentValue;
export function useState(init) {
  const c = currentCtx; const idx = c.hookIdx++;
  if (idx >= c.hooks.length) c.hooks[idx] = typeof init === 'function' ? init() : init;
  const set = (u) => { const next = typeof u === 'function' ? u(c.hooks[idx]) : u; if (!Object.is(c.hooks[idx], next)) { c.hooks[idx] = next; if (rootState) rootState.dirty = true; } };
  return [c.hooks[idx], set];
}
export function useRef(init) {
  const c = currentCtx; const idx = c.hookIdx++;
  if (idx >= c.hooks.length) c.hooks[idx] = { current: init };
  return c.hooks[idx];
}
export function useMemo(f, d) {
  const c = currentCtx; const idx = c.hookIdx++; const p = c.hooks[idx];
  if (p && areDepsEqual(p.deps, d)) return p.value;
  const v = f(); c.hooks[idx] = { deps: d, value: v }; return v;
}
export const useCallback = (fn, d) => useMemo(() => fn, d);
export function useEffect(effect, d) {
  const c = currentCtx; const idx = c.hookIdx++; const p = c.hooks[idx];
  if (!p || !d || !areDepsEqual(p.deps, d)) {
    const rec = { deps: d, cleanup: p?.cleanup || null, effect };
    c.hooks[idx] = rec; if (rootState) rootState.pendingEffects.push(rec);
  }
}
export function useId() { return 'id-cc-ref'; }
export const Children = { toArray: (c) => (c == null ? [] : Array.isArray(c) ? c.flat(Infinity) : [c]) };
export function __mount(Component, initialProps = {}) {
  const instances = new Map();
  let props = initialProps;
  const state = { dirty: false, pendingEffects: [] };
  const flat = (v) => (v == null ? [] : Array.isArray(v) ? v.flatMap(flat) : [v]);
  function renderNode(node, pk, parent = null) {
    if (node == null || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map((c, i) => renderNode(c, pk + '.' + i, parent));
    if (!isValidElement(node)) return null;
    if (node.type === Fragment) return renderNode(node.props?.children, pk + '.f', parent);
    if (node.type === '__CTX__') {
      const { ctx, value, children } = node.props;
      const prev = ctx._currentValue; ctx._currentValue = value;
      try { return renderNode(children, pk + '.c', parent); } finally { ctx._currentValue = prev; }
    }
    if (typeof node.type === 'function') {
      const key = node.key !== null ? pk + ':' + String(node.key) : pk;
      let inst = instances.get(key);
      if (!inst || inst.type !== node.type) { inst = { type: node.type, hooks: [], hookIdx: 0 }; instances.set(key, inst); }
      inst.hookIdx = 0; const prev = currentCtx; currentCtx = inst;
      let r; try { r = node.type(node.props); } finally { currentCtx = prev; }
      return renderNode(r, key + '>', parent);
    }
    const prevRefEl = node.props?.ref && typeof node.props.ref === 'object' ? node.props.ref.current : null;
    const domEl = {
      tag: String(node.type),
      props: { ...(node.props || {}) },
      parent,
      children: [],
      focusCalls: prevRefEl?.focusCalls ?? 0,
      selectCalls: prevRefEl?.selectCalls ?? 0,
      selectionRanges: prevRefEl?.selectionRanges ?? [],
      focus() { this.focusCalls += 1; },
      select() { this.selectCalls += 1; },
      setSelectionRange(s, e) { this.selectionRanges.push([s, e]); },
    };
    if (node.props?.ref && typeof node.props.ref === 'object') {
      node.props.ref.current = domEl;
    }
    domEl.children = flat(renderNode(node.props?.children, pk + '/' + domEl.tag, domEl));
    return domEl;
  }
  function flush() {
    let rounds = 0;
    while (state.pendingEffects.length > 0 && rounds++ < 10) {
      const q = state.pendingEffects.splice(0, state.pendingEffects.length);
      for (const r of q) { if (typeof r.cleanup === 'function') r.cleanup(); r.cleanup = r.effect(); }
      if (state.dirty) renderNow();
    }
  }
  let tree = null;
  function renderNow() { rootState = state; state.dirty = false; tree = renderNode(createElement(Component, props), 'root'); }
  function settle() { if (state.dirty) renderNow(); flush(); if (state.dirty) { renderNow(); flush(); } }
  renderNow(); flush();
  return {
    settle,
    findAll(pred, n = tree, out = []) {
      if (!n || typeof n === 'string') return out;
      if (Array.isArray(n)) { for (const c of n) this.findAll(pred, c, out); return out; }
      if (pred(n)) out.push(n);
      for (const c of n.children || []) this.findAll(pred, c, out);
      return out;
    },
    textOf(n = tree) {
      if (n == null) return '';
      if (typeof n === 'string') return n;
      if (Array.isArray(n)) return n.map((c) => this.textOf(c)).join('');
      return (n.children || []).map((c) => this.textOf(c)).join('');
    },
    clickElement(el) { el.props?.onClick?.({ preventDefault() {}, stopPropagation() {} }); settle(); },
    unmount() { for (const inst of instances.values()) for (const h of inst.hooks) if (typeof h?.cleanup === 'function') h.cleanup(); },
  };
}
export default { Fragment, createElement, isValidElement, cloneElement, forwardRef, memo, createContext, useContext, useState, useRef, useMemo, useCallback, useEffect, useId, Children };
`;
  await esbuild.build({
    entryPoints: [entryPath],
    outfile: outPath,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node22'],
    jsx: 'automatic',
    tsconfig: path.join(PROJECT_ROOT, 'tsconfig.json'),
    alias: { '@': path.join(PROJECT_ROOT, 'src', 'ui') },
    plugins: [
      {
        name: 'ref-shim',
        setup(build) {
          build.onResolve({ filter: /^react$/ }, () => ({ path: 'r', namespace: 'r' }));
          build.onResolve({ filter: /^react\/jsx-runtime$|^react\/jsx-dev-runtime$/ }, () => ({ path: 'j', namespace: 'j' }));
          build.onLoad({ filter: /.*/, namespace: 'r' }, () => ({ contents: reactShimWithRef, loader: 'js' }));
          build.onLoad({ filter: /.*/, namespace: 'j' }, () => ({
            contents: `import { Fragment, createElement } from 'react'; export { Fragment }; export const jsx = (t, p, k) => createElement(t, k !== undefined ? { ...p, key: k } : p); export const jsxs = jsx; export const jsxDEV = jsx;`,
            loader: 'js',
          }));
        },
      },
      createRadixInlineStubPlugin(),
    ],
  });
  const ui = await import(pathToFileURL(outPath).href);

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
     export { ThinClientPairCard, diagnosePairingCodeInput, formatPairingCodeFailure } from '@/components/settings/ThinClientPairCard';`
  );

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
      sanitizeMessageSecret: (msg, secret) =>
        String(msg || '').replaceAll(String(secret || '').trim(), '[REDACTED]').replace(/gtd-pair:\/\/v1\/[A-Za-z0-9_-]{8,}/gi, '[REDACTED]'),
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
  const dirtyCases = [
    {
      name: 'duplicate gtd-pair://v1/',
      value: `gtd-pair://v1/${secretTokenFrag} gtd-pair://v1/SecondSegment999`,
      expectedRe: /多段配对码/,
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
      name: 'oversized',
      value: `gtd-pair://v1/${secretTokenFrag}${'A'.repeat(4200)}`,
      expectedRe: /4096 字节/,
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
    assert.equal(text.includes(secretTokenFrag), false, `Must never echo secret for ${tc.name}`);
    assert.equal(text.includes('Invalid pairing code:'), false, `Must localize error for ${tc.name}`);
  }
  assert.equal(calls.length, 0, 'Pre-validated dirty inputs must not send broken pairing code over RPC');

  // Clear button clears both value & errorMsg and hides itself
  m.clickElement(getClearBtn());
  assert.equal(getInput().props.value, '');
  assert.equal(getClearBtn(), undefined);
  assert.equal(/4096 字节/.test(m.textOf()), false);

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

  // Direct formatter coverage for remaining decodePairingCode errors + fail-closed verify
  const sanitize = (msg, sec) => String(msg || '').replaceAll(sec, '[REDACTED]');
  assert.match(
    ui.formatPairingCodeFailure('Invalid pairing code: malformed unpadded base64url payload', SYNTHETIC_PAIR_CODE, sanitize),
    /Base64URL/
  );
  assert.match(
    ui.formatPairingCodeFailure('Invalid pairing code: unsupported version', SYNTHETIC_PAIR_CODE, sanitize),
    /版本不受支持/
  );
  assert.match(
    ui.formatPairingCodeFailure('Invalid pairing code: wildcard listen host is forbidden', SYNTHETIC_PAIR_CODE, sanitize),
    /通配符监听地址/
  );

  // decodePairingCode fail-closed contract check (AC-4)
  assert.throws(() => decodePairingCode(`gtd-pair://v1/${secretTokenFrag} bad`), /forbidden whitespace or control characters/);
  assert.throws(() => decodePairingCode(`gtd-pair://v1/${secretTokenFrag}\nbad`), /forbidden whitespace or control characters/);
  assert.throws(() => decodePairingCode(`gtd-pair://v1/${secretTokenFrag}\x07`), /forbidden whitespace or control characters/);
  assert.throws(() => decodePairingCode(`gtd-pair://v1/${secretTokenFrag}${MIDDLE_DOT}`), /forbidden whitespace or control characters/);
});
