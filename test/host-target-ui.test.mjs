import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { countFileLines, EXPECTED_PROD_DEPENDENCIES } from '../scripts/static-hygiene.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const MIDDLE_DOT = '\u00b7';

function makeTempDir(t, prefix = 'gtd-host-ui-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readSrc(relPath) {
  return fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8');
}

function srcExists(relPath) {
  return fs.existsSync(path.join(PROJECT_ROOT, relPath));
}

function assertSrcExists(relPath) {
  assert.equal(srcExists(relPath), true, `Expected required Phase 1C-3 file to exist: ${relPath}`);
}

function createRadixInlineStubPlugin() {
  const inlineStubModule = `
import * as React from 'react';

function renderSlotOrTag(Tag, { asChild, children, ...props }, ref) {
  if (asChild && React.isValidElement(children)) {
    return React.cloneElement(children, { ...props, ref });
  }
  return React.createElement(Tag, { ...props, ref }, children);
}

const makeEl = (Tag, extraProps = {}) =>
  React.forwardRef((props, ref) => renderSlotOrTag(Tag, { ...extraProps, ...props }, ref));

const DialogValueCtx = React.createContext({ onOpenChange: () => {}, open: true, onValueChange: () => {} });

const BaseRoot = ({ open, onOpenChange, value, defaultValue, onValueChange, checked, onCheckedChange, disabled, decorative: _dec, children, ...rest }) => {
  if (open === false) return null;
  if (checked !== undefined || onCheckedChange !== undefined) {
    return React.createElement('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': Boolean(checked),
      disabled: Boolean(disabled),
      onClick: () => !disabled && onCheckedChange?.(!checked),
      ...rest,
    }, children);
  }
  const content = typeof children === 'function' ? children() : children;
  return React.createElement(
    DialogValueCtx.Provider,
    { value: { onOpenChange: onOpenChange || (() => {}), open: open !== false, value: value ?? defaultValue, onValueChange } },
    React.createElement('div', { 'data-stub-root': '1', ...(value !== undefined ? { 'data-value': value } : {}), ...rest }, content)
  );
};
const OpenableRoot = ({ open, onOpenChange, children, ...rest }) => {
  const content = typeof children === 'function' ? children() : children;
  return React.createElement(
    DialogValueCtx.Provider,
    { value: { onOpenChange: onOpenChange || (() => {}), open: Boolean(open) } },
    React.createElement('div', { 'data-stub-openable': '1', ...rest }, content)
  );
};
export const Provider = ({ children }) => React.createElement(React.Fragment, null, children);
export const Portal = ({ children }) => React.createElement(React.Fragment, null, children);
export const Overlay = makeEl('div', { 'data-stub-overlay': '1' });
export const Content = React.forwardRef(({ children, onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown, onPointerDownOutside, onInteractOutside, sideOffset, align, side, position, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  if (ctx?.open === false) return null;
  return React.createElement('div', { 'data-stub-content': '1', ...props, ref }, children);
});
export const Trigger = React.forwardRef(({ asChild, children, onClick, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  const handleClick = (e) => {
    onClick?.(e);
    ctx?.onOpenChange?.(!ctx.open);
  };
  return renderSlotOrTag('button', { type: 'button', 'data-stub-trigger': '1', asChild, children, ...props, onClick: handleClick }, ref);
});
export const Close = makeEl('button', { type: 'button', 'data-stub-close': '1' });
export const CollapsibleTrigger = Trigger;
export const CollapsibleContent = React.forwardRef(({ children, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  if (ctx.open === false) return null;
  return React.createElement('div', { 'data-stub-collapsible-content': '1', ...props, ref }, children);
});
export const Title = makeEl('h2');
export const Description = makeEl('p');
export const Header = makeEl('div');
export const Footer = makeEl('div');
export const Action = makeEl('button', { type: 'button' });
export const Cancel = makeEl('button', { type: 'button' });
export const Anchor = makeEl('div');
export const List = makeEl('div', { role: 'tablist' });
export const Group = makeEl('div');
export const Label = makeEl('div');
export const Separator = React.forwardRef(({ decorative, ...props }, ref) =>
  React.createElement('hr', { ...props, ref })
);
export const Icon = makeEl('span');
export const Viewport = makeEl('div');
export const Value = ({ placeholder, children }) => React.createElement('span', null, children ?? placeholder ?? '');
export const ItemText = makeEl('span');
export const ItemIndicator = makeEl('span');
export const Indicator = makeEl('span');
export const Thumb = makeEl('span');
export const Slot = makeEl('span');
export const Item = React.forwardRef(({ value, disabled, onSelect, onClick, children, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  const handleClick = (e) => {
    if (disabled) return;
    onClick?.(e);
    onSelect?.(e);
    if (value !== undefined) ctx.onValueChange?.(value);
  };
  return React.createElement(
    'button',
    { type: 'button', disabled: Boolean(disabled), 'data-value': value, onClick: handleClick, ...props, ref },
    children
  );
});
`;

  const radixPackages = new Set([
    '@radix-ui/react-alert-dialog',
    '@radix-ui/react-collapsible',
    '@radix-ui/react-dialog',
    '@radix-ui/react-dropdown-menu',
    '@radix-ui/react-popover',
    '@radix-ui/react-radio-group',
    '@radix-ui/react-select',
    '@radix-ui/react-separator',
    '@radix-ui/react-slot',
    '@radix-ui/react-switch',
    '@radix-ui/react-tabs',
    '@radix-ui/react-tooltip',
  ]);

  return {
    name: 'radix-inline-stub',
    setup(build) {
      build.onResolve({ filter: /^@radix-ui\/react-/ }, (args) =>
        radixPackages.has(args.path) ? { path: args.path, namespace: 'radix-inline-stub' } : null
      );
      build.onLoad({ filter: /.*/, namespace: 'radix-inline-stub' }, (args) => ({
        contents:
          args.path === '@radix-ui/react-collapsible' || args.path === '@radix-ui/react-popover'
            ? `${inlineStubModule}\nexport { OpenableRoot as Root };`
            : `${inlineStubModule}\nexport { BaseRoot as Root };`,
        loader: 'js',
      }));
    },
  };
}

const REACT_SHIM_SRC = `
export const Fragment = Symbol.for('react.fragment');
const ELEMENT_TYPE = Symbol.for('react.transitional.element');
let currentCtx = null;
let rootState = null;

function areDepsEqual(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return false;
  return true;
}

export function createElement(type, props, ...children) {
  const finalProps = { ...(props || {}) };
  if (children.length === 1) finalProps.children = children[0];
  else if (children.length > 1) finalProps.children = children;
  return { $$typeof: ELEMENT_TYPE, type, props: finalProps, key: finalProps.key ?? null };
}
export function isValidElement(node) {
  return Boolean(node && typeof node === 'object' && node.$$typeof === ELEMENT_TYPE);
}
export function cloneElement(el, extraProps = {}, ...children) {
  if (!isValidElement(el)) return el;
  const merged = { ...el.props, ...extraProps };
  if (children.length === 1) merged.children = children[0];
  else if (children.length > 1) merged.children = children;
  return { ...el, props: merged };
}
export function forwardRef(renderFn) {
  const comp = (props) => renderFn(props, props?.ref ?? null);
  comp.__isForwardRef = true;
  return comp;
}
export const memo = (Comp) => Comp;
export function createContext(defaultValue) {
  const ctx = { _currentValue: defaultValue };
  ctx.Provider = ({ value, children }) => ({
    $$typeof: ELEMENT_TYPE,
    type: '__CONTEXT_PROVIDER__',
    props: { ctx, value, children },
    key: null,
  });
  return ctx;
}
export const useContext = (ctx) => ctx?._currentValue;
export function useState(initial) {
  const c = currentCtx;
  const idx = c.hookIdx++;
  if (idx >= c.hooks.length) c.hooks[idx] = typeof initial === 'function' ? initial() : initial;
  const setState = (updater) => {
    const prev = c.hooks[idx];
    const next = typeof updater === 'function' ? updater(prev) : updater;
    if (!Object.is(prev, next)) {
      c.hooks[idx] = next;
      if (rootState) rootState.dirty = true;
    }
  };
  return [c.hooks[idx], setState];
}
export function useRef(initial) {
  const c = currentCtx;
  const idx = c.hookIdx++;
  if (idx >= c.hooks.length) c.hooks[idx] = { current: initial };
  return c.hooks[idx];
}
export function useMemo(factory, deps) {
  const c = currentCtx;
  const idx = c.hookIdx++;
  const prev = c.hooks[idx];
  if (prev && areDepsEqual(prev.deps, deps)) return prev.value;
  const value = factory();
  c.hooks[idx] = { deps, value };
  return value;
}
export const useCallback = (fn, deps) => useMemo(() => fn, deps);
export function useEffect(effect, deps) {
  const c = currentCtx;
  const idx = c.hookIdx++;
  const prev = c.hooks[idx];
  if (!prev || !deps || !areDepsEqual(prev.deps, deps)) {
    const rec = { deps, cleanup: prev?.cleanup || null, effect };
    c.hooks[idx] = rec;
    if (rootState) rootState.pendingEffects.push(rec);
  }
}
export function useId() {
  const ref = useRef(null);
  if (!ref.current) ref.current = 'id-' + Math.random().toString(36).slice(2, 8);
  return ref.current;
}
export const Children = {
  toArray(children) {
    if (children === null || children === undefined || typeof children === 'boolean') return [];
    return Array.isArray(children) ? children.flat(Infinity) : [children];
  },
};
export function __mount(Component, initialProps = {}) {
  const instances = new Map();
  let currentProps = initialProps;
  const state = { dirty: false, pendingEffects: [] };

  function toFlatChildren(val) {
    if (val === null || val === undefined) return [];
    if (Array.isArray(val)) return val.flatMap(toFlatChildren);
    return [val];
  }
  function renderNode(node, pathKey, parentDom = null) {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map((child, i) => renderNode(child, pathKey + '.' + i, parentDom));
    if (!isValidElement(node)) return null;
    if (node.type === Fragment) return renderNode(node.props?.children, pathKey + '.frag', parentDom);
    if (node.type === '__CONTEXT_PROVIDER__') {
      const { ctx, value, children } = node.props;
      const prevVal = ctx._currentValue;
      ctx._currentValue = value;
      try { return renderNode(children, pathKey + '.ctx', parentDom); }
      finally { ctx._currentValue = prevVal; }
    }
    if (typeof node.type === 'function') {
      const key = node.key !== null ? pathKey + ':' + String(node.key) : pathKey;
      let inst = instances.get(key);
      if (!inst || inst.type !== node.type) {
        inst = { type: node.type, hooks: [], hookIdx: 0 };
        instances.set(key, inst);
      }
      inst.hookIdx = 0;
      const prevCtx = currentCtx;
      currentCtx = inst;
      let rendered;
      try { rendered = node.type(node.props); }
      finally { currentCtx = prevCtx; }
      return renderNode(rendered, key + '>', parentDom);
    }
    const domEl = { tag: String(node.type), props: { ...(node.props || {}) }, parent: parentDom, children: [] };
    domEl.children = toFlatChildren(renderNode(node.props?.children, pathKey + '/' + domEl.tag, domEl));
    return domEl;
  }
  function flushEffects() {
    let rounds = 0;
    while (state.pendingEffects.length > 0 && rounds < 20) {
      rounds++;
      const queue = state.pendingEffects.splice(0, state.pendingEffects.length);
      for (const rec of queue) {
        if (typeof rec.cleanup === 'function') rec.cleanup();
        rec.cleanup = rec.effect();
      }
      if (state.dirty) renderNow();
    }
  }
  let tree = null;
  function renderNow() {
    rootState = state;
    state.dirty = false;
    tree = renderNode(createElement(Component, currentProps), 'root', null);
  }
  function settle() {
    if (state.dirty) renderNow();
    flushEffects();
    if (state.dirty) { renderNow(); flushEffects(); }
  }
  function findAll(predicate, node = tree, out = []) {
    if (!node || typeof node === 'string') return out;
    if (Array.isArray(node)) { for (const c of node) findAll(predicate, c, out); return out; }
    if (predicate(node)) out.push(node);
    for (const c of node.children || []) findAll(predicate, c, out);
    return out;
  }
  function textOf(node = tree) {
    if (node === null || node === undefined) return '';
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map(textOf).join('');
    return (node.children || []).map(textOf).join('');
  }
  function clickElement(el, extraEvent = {}) {
    let stopped = false;
    let cur = el;
    const event = {
      ...extraEvent,
      target: extraEvent.target || { closest: () => null },
      currentTarget: el,
      preventDefault() {},
      stopPropagation() { stopped = true; },
    };
    while (cur) {
      if (typeof cur.props?.onClick === 'function') cur.props.onClick(event);
      if (stopped) break;
      cur = cur.parent;
    }
    settle();
    return { stopped };
  }
  renderNow();
  flushEffects();
  return {
    get tree() { return tree; },
    settle,
    update(nextProps) { currentProps = nextProps; renderNow(); flushEffects(); },
    findAll,
    textOf,
    clickElement,
    changeValue(el, value) { el.props?.onChange?.({ target: { value } }); settle(); },
    submitForm(el) { el.props?.onSubmit?.({ preventDefault() {} }); settle(); },
    unmount() {
      for (const inst of instances.values()) {
        for (const h of inst.hooks) if (h && typeof h.cleanup === 'function') h.cleanup();
      }
    },
  };
}
export default { Fragment, createElement, isValidElement, cloneElement, forwardRef, memo, createContext, useContext, useState, useRef, useMemo, useCallback, useEffect, useId, Children };
`;

const JSX_RUNTIME_SRC = `
import { Fragment, createElement } from 'react';
export { Fragment };
export const jsx = (type, props, key) => createElement(type, key !== undefined ? { ...props, key } : props);
export const jsxs = jsx;
export const jsxDEV = jsx;
`;

async function bundleUiModule(t, entrySource) {
  const dir = makeTempDir(t);
  const entryPath = path.join(dir, 'entry.ts');
  const outPath = path.join(dir, 'bundle.mjs');
  fs.writeFileSync(entryPath, entrySource, 'utf8');
  const shimPlugin = {
    name: 'react-shim',
    setup(build) {
      build.onResolve({ filter: /^react$/ }, () => ({ path: 'react-shim', namespace: 'test-react-shim' }));
      build.onResolve({ filter: /^react\/jsx-runtime$|^react\/jsx-dev-runtime$/ }, () => ({
        path: 'jsx-runtime-shim',
        namespace: 'test-jsx-runtime',
      }));
      build.onLoad({ filter: /.*/, namespace: 'test-react-shim' }, () => ({
        contents: REACT_SHIM_SRC,
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'test-jsx-runtime' }, () => ({
        contents: JSX_RUNTIME_SRC,
        loader: 'js',
      }));
    },
  };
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
    plugins: [shimPlugin, createRadixInlineStubPlugin()],
    define: { __GTD_VERSION__: '"1.0.0"' },
  });
  return import(pathToFileURL(outPath).href);
}

function makeSub(overrides = {}) {
  return {
    id: overrides.id || 'sub:acme__app:worker',
    repo: overrides.repo || 'acme/app',
    name: overrides.name || 'Worker',
    description: 'Worker role',
    unit: overrides.unit || 'Worker',
    role: overrides.role || 'worker',
    enabled: overrides.enabled !== false,
    routeMode: overrides.routeMode || 'per-role',
    conversationId: overrides.conversationId ?? '',
    nodeId: overrides.nodeId ?? '',
    hostId: overrides.hostId ?? '',
    maxConcurrent: 1,
    model: 'inherit',
    fallbackModels: ['flash'],
    playbookPath: '',
    promptTemplate: '',
    cooldownSec: 0,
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
      ...(overrides.rules || {}),
    },
    poolMembers: overrides.poolMembers || [],
  };
}

function makeRuntime(overrides = {}) {
  return {
    nodeId: overrides.nodeId || 'node:1111222233334444',
    hostId: overrides.hostId || 'custom-ide',
    displayName: overrides.displayName || 'Custom Dynamic IDE',
    dispatchTransport: overrides.dispatchTransport || 'cli-session',
    uiSurface: overrides.uiSurface || 'mcp-apps-sidebar',
    sidecarControl: overrides.sidecarControl || 'panel-managed',
    pid: 1234,
    runtimeAvailable: true,
    capabilities: {
      dispatchTransport: overrides.dispatchTransport || 'cli-session',
      livenessProbe: 'none',
      uiSurface: overrides.uiSurface || 'mcp-apps-sidebar',
      lifecycleHooks: 'none',
      sidecarHost: 'managed-child',
      sidecarControl: overrides.sidecarControl || 'panel-managed',
      receiptProbe: 'none',
      replyRelay: 'none',
      sessionCleanup: 'none',
    },
    lastHeartbeatAt: Date.now(),
    ttlMs: 90_000,
    status: overrides.status || 'online',
    online: overrides.online !== undefined ? overrides.online : true,
  };
}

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
  ];
  for (const relPath of requiredNewFiles) {
    assertSrcExists(relPath);
    const text = readSrc(relPath);
    assert.ok(countFileLines(text) <= 800, `${relPath} must stay <= 800 lines`);
    assert.equal(text.includes(MIDDLE_DOT), false, `${relPath} contains forbidden U+00B7`);
  }

  // types-cluster exports and types.ts re-export contract.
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

test('useWorkspacePolling restricts cli-session to active-pane, passes deliveryId through finalize and retry, drops DeepSeek copy, and pauses timers on control_offline', async (t) => {
  const pollingSrc = readSrc('src/ui/hooks/useWorkspacePolling.ts');
  assert.equal(
    pollingSrc.includes('DeepSeek'),
    false,
    'useWorkspacePolling.ts must not contain hardcoded DeepSeek copy'
  );

  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react'; export { useWorkspacePolling } from '@/hooks/useWorkspacePolling';`
  );

  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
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
  t.after(() => {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  });

  const flushByMs = async (ms) => {
    for (const entry of [...intervals.values()]) {
      if (entry.ms === ms) await entry.fn();
    }
  };

  // 1) cli-session host must strictly pass routeModes: ['active-pane'] and forward deliveryId.
  const cliCalls = [];
  const sentMessages = [];
  let failNextComplete = false;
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
  const appRef = {
    current: {
      sendMessage: async (msg) => {
        sentMessages.push(msg);
        return { isError: false };
      },
    },
  };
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
    if (name === 'ui_get_state') return cliState;
    return { ok: true };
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
    stateEpochRef: { current: 1 },
    pollInFlightRef: { current: false },
    busyOpsCountRef: { current: 0 },
    dispatchTogglingRef: { current: false },
    callUiTool,
    applyNextState: () => {},
  });

  const m = ui.__mount((props) => {
    ui.useWorkspacePolling(props);
    return null;
  }, makeProps(cliState));
  await new Promise((r) => setTimeout(r, 20));

  const cliClaim = cliCalls.find((c) => c.name === 'ui_claim_pending_dispatch');
  assert.ok(cliClaim, 'cli-session sidebar with pendingPaneCount > 0 should claim active-pane');
  assert.deepEqual(
    cliClaim.args.routeModes,
    ['active-pane'],
    'cli-session sidebar MUST strictly restrict claim to routeModes: [active-pane]'
  );
  const cliComplete = cliCalls.find((c) => c.name === 'ui_complete_pending_dispatch');
  assert.ok(cliComplete, 'Expected ui_complete_pending_dispatch call after sendMessage');
  assert.equal(cliComplete.args.deliveryId, 'pane-deliv-101');
  assert.equal(String(cliComplete.args.detail || '').includes('DeepSeek'), false);

  // 2) control_offline pauses 2s claim, 4s ui_get_state, and 30s ui_heartbeat polls.
  const offlineState = { ...cliState, connectionState: 'control_offline', readonlySnapshot: true };
  stateRef.current = offlineState;
  cliCalls.length = 0;
  m.update(makeProps(offlineState));
  await new Promise((r) => setTimeout(r, 20));
  await flushByMs(2000);
  await flushByMs(4000);
  await flushByMs(30_000);
  assert.equal(
    cliCalls.length,
    0,
    `Expected zero polling calls during control_offline, got: ${cliCalls.map((c) => c.name).join(', ')}`
  );

  // 3) Returning online on pull-only host keeps full claim modes and preserves deliveryId on retry.
  const pullState = {
    ...cliState,
    connectionState: 'online',
    readonlySnapshot: false,
    hostInfo: { id: 'pull-local', name: 'Pull Host', capabilities: { dispatchTransport: 'pull-only' } },
  };
  stateRef.current = pullState;
  failNextComplete = true;
  m.update(makeProps(pullState));
  await new Promise((r) => setTimeout(r, 20));
  await flushByMs(2000);
  await new Promise((r) => setTimeout(r, 20));

  const pullClaim = cliCalls.find((c) => c.name === 'ui_claim_pending_dispatch');
  assert.ok(pullClaim, 'pull-only host must resume claiming when online');
  assert.equal(
    pullClaim.args.routeModes,
    undefined,
    'pull-only host should allow full pending_pane modes without forcing active-pane only'
  );
  const pullCompletes = cliCalls.filter((c) => c.name === 'ui_complete_pending_dispatch');
  assert.ok(pullCompletes.length >= 2, 'Expected retry of failed ui_complete_pending_dispatch');
  assert.equal(pullCompletes[0].args.deliveryId, 'pane-deliv-101');
  assert.equal(pullCompletes[1].args.deliveryId, 'pane-deliv-101');
  m.unmount();
});

test('src/ui/lib/status.ts drops DeepSeek copy and reflects offline target host in getRoleReadiness', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { DISPATCH_STATUS_META, getRoleReadiness } from '@/lib/status';`
  );

  assert.equal(
    String(ui.DISPATCH_STATUS_META.pending_pane?.label || '').includes('DeepSeek'),
    false
  );
  assert.equal(
    String(ui.DISPATCH_STATUS_META.pane_claimed?.label || '').includes('DeepSeek'),
    false
  );

  const sub = makeSub({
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

  const readiness = ui.getRoleReadiness(sub, null, [offlineRuntime]);
  assert.match(
    `${readiness.state} ${readiness.label}`,
    /offline|离线/i,
    `Expected getRoleReadiness to reflect offline target host, got ${JSON.stringify(readiness)}`
  );
  assert.notEqual(readiness.state, 'ready');
});

test('HostTargetSelect uses a single combined dynamic selector without hardcoded host IDs and keeps offline targets readonly', () => {
  assertSrcExists('src/ui/components/HostTargetSelect.tsx');
  const src = readSrc('src/ui/components/HostTargetSelect.tsx');

  // Minimize User Actions: one combined Select, not split nodeId + hostId Selects.
  const selectTags = src.match(/<Select\b/g) || [];
  assert.equal(selectTags.length, 1, 'HostTargetSelect must render a single combined <Select>');
  assert.match(src, /::/);
  assert.match(src, /本机默认宿主|跟随 Control/);
  assert.match(src, /离线/);
  assert.match(src, /pull-only/);
  assert.match(src, /Collapsible|collapsible|高级/);

  // Must NOT hardcode builtin host ID lists.
  for (const hostId of ["'antigravity'", "'codex'", "'deepseek-harness'"]) {
    assert.equal(src.includes(hostId), false, `HostTargetSelect must not hardcode ${hostId}`);
  }
  assert.equal(src.includes('@/components/ui/'), true, 'HostTargetSelect must reuse ui primitives');
});

test('RoleSettingsForm integrates HostTargetSelect, protects dirty nodeId/hostId from 4s polls, preserves offline targets, and derives isPullOnlyHost from selected target', async (t) => {
  assertSrcExists('src/ui/components/role-settings-bindings.ts');
  assertSrcExists('src/ui/components/HostTargetSelect.tsx');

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

  const initialSub = makeSub({
    routeMode: 'pool',
    nodeId: '',
    hostId: '',
  });
  const mounted = ui.__mount((props) => ui.createElement(ui.RoleSettingsForm, props), {
    sub: initialSub,
    repos: ['acme/app'],
    hostInfo: pullHostInfo,
    hostRuntimes: [cliRuntime],
    availableHostAdapters: [],
    onSave: async (payload) => {
      saved.push(payload);
    },
    onDelete: async () => {},
  });

  // Selecting cli-session target from a pull-only panel enables pool/per-role/ephemeral.
  const cliOption = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['data-value'] === 'node:1111222233334444::custom-cli'
  )[0];
  assert.ok(cliOption, 'Expected dynamic option node:1111222233334444::custom-cli in HostTargetSelect');
  mounted.clickElement(cliOption);

  const poolOption = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-value'] === 'pool')[0];
  assert.equal(
    Boolean(poolOption?.props?.disabled),
    false,
    'Selecting a cli-session target from a pull-only panel must enable pool routeMode'
  );

  // Background 4s poll changing sub.nodeId/hostId must NOT overwrite user's dirty choice.
  mounted.update({
    sub: makeSub({
      routeMode: 'pool',
      nodeId: 'node:9999888877776666',
      hostId: 'polled-other',
    }),
    repos: ['acme/app'],
    hostInfo: pullHostInfo,
    hostRuntimes: [cliRuntime],
    availableHostAdapters: [],
    onSave: async (payload) => {
      saved.push(payload);
    },
    onDelete: async () => {},
  });

  mounted.submitForm(mounted.findAll((el) => el.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].nodeId, 'node:1111222233334444');
  assert.equal(saved[0].hostId, 'custom-cli');
  mounted.unmount();

  // Offline saved target stays displayed as readonly item and is preserved on save.
  const offlineSaved = [];
  const offlineMounted = ui.__mount((props) => ui.createElement(ui.RoleSettingsForm, props), {
    sub: makeSub({
      routeMode: 'per-role',
      nodeId: 'node:deadbeef00001111',
      hostId: 'offline-ide',
    }),
    repos: ['acme/app'],
    hostInfo: pullHostInfo,
    hostRuntimes: [cliRuntime],
    availableHostAdapters: [],
    onSave: async (payload) => {
      offlineSaved.push(payload);
    },
    onDelete: async () => {},
  });
  assert.match(offlineMounted.textOf(), /离线.*offline-ide|offline-ide.*离线/);
  offlineMounted.submitForm(offlineMounted.findAll((el) => el.tag === 'form')[0]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(offlineSaved[0].nodeId, 'node:deadbeef00001111');
  assert.equal(offlineSaved[0].hostId, 'offline-ide');
  offlineMounted.unmount();
});

test('ControlStatusBanner renders single compact offline/LAN alert and ControlConnectionTab enforces https:// and expectedPubKeyFp', async (t) => {
  assertSrcExists('src/ui/components/ControlStatusBanner.tsx');
  assertSrcExists('src/ui/components/settings/ControlConnectionTab.tsx');

  const bannerSrc = readSrc('src/ui/components/ControlStatusBanner.tsx');
  assert.equal(bannerSrc.includes('@/components/ui/'), true);
  assert.match(bannerSrc, /control_offline/);
  for (const code of ['EPERM', 'EACCES', 'ENETUNREACH', 'salt_epoch_mismatch', 'ONE_WAY_UNREACHABLE']) {
    assert.match(bannerSrc, new RegExp(code), `ControlStatusBanner must handle ${code}`);
  }

  const tabSrc = readSrc('src/ui/components/settings/ControlConnectionTab.tsx');
  assert.equal(tabSrc.includes('@/components/ui/'), true);
  assert.match(tabSrc, /https:\/\//);
  assert.match(tabSrc, /expectedPubKeyFp/);

  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react'; export { ControlStatusBanner } from '@/components/ControlStatusBanner';`
  );
  const offlineMount = ui.__mount((props) => ui.createElement(ui.ControlStatusBanner, props), {
    connectionState: 'control_offline',
    readonlySnapshot: true,
    lastSyncedAt: Date.now() - 30_000,
    offlineReason: 'CONTROL_UNREACHABLE',
    diagnostics: [],
    onOpenSettings: () => {},
  });
  const offlineText = offlineMount.textOf();
  assert.match(offlineText, /离线|只读/);
  assert.match(offlineText, /重连/);
  offlineMount.unmount();

  const diagMount = ui.__mount((props) => ui.createElement(ui.ControlStatusBanner, props), {
    connectionState: 'online',
    readonlySnapshot: false,
    lastSyncedAt: Date.now(),
    offlineReason: '',
    diagnostics: [{ code: 'EPERM', iface: 'en0', guidance: 'Check Local Network permission' }],
    onOpenSettings: () => {},
  });
  assert.match(diagMount.textOf(), /EPERM|en0|本地网络/);
  diagMount.unmount();
});

test('App, useMcpSession, RoleDetailSheet, TeamSheet, RoleStationsView, and SettingsDialog wire cluster state and offline write guards', () => {
  const appSrc = readSrc('src/ui/App.tsx');
  const sessionSrc = readSrc('src/ui/hooks/useMcpSession.ts');
  const detailSrc = readSrc('src/ui/components/RoleDetailSheet.tsx');
  const teamSrc = readSrc('src/ui/components/TeamSheet.tsx');
  const stationsSrc = readSrc('src/ui/components/RoleStationsView.tsx');
  const settingsSrc = readSrc('src/ui/components/settings/SettingsDialog.tsx');

  assert.equal(/ControlStatusBanner/.test(appSrc), true, 'App.tsx must mount ControlStatusBanner');
  assert.equal(/hostRuntimes/.test(appSrc), true, 'App.tsx must forward hostRuntimes');
  assert.equal(
    /readonlySnapshot|control_offline/.test(appSrc),
    true,
    'App.tsx must guard write controls during control_offline / readonlySnapshot'
  );
  assert.equal(
    /control_offline|readonlySnapshot/.test(sessionSrc),
    true,
    'useMcpSession.ts must preserve readonlySnapshot during control_offline'
  );
  assert.equal(/hostRuntimes/.test(detailSrc), true, 'RoleDetailSheet.tsx must accept/forward hostRuntimes');
  assert.equal(/hostRuntimes/.test(teamSrc), true, 'TeamSheet.tsx must accept/display hostRuntimes');
  assert.equal(/hostRuntimes/.test(stationsSrc), true, 'RoleStationsView.tsx must accept/display hostRuntimes');
  assert.equal(/ControlConnectionTab/.test(settingsSrc), true, 'SettingsDialog.tsx must integrate ControlConnectionTab');
});

test('360px narrow-screen responsive guards exist in HostTargetSelect, ControlStatusBanner, and RoleSettingsForm', () => {
  assertSrcExists('src/ui/components/HostTargetSelect.tsx');
  assertSrcExists('src/ui/components/ControlStatusBanner.tsx');

  const selectSrc = readSrc('src/ui/components/HostTargetSelect.tsx');
  const bannerSrc = readSrc('src/ui/components/ControlStatusBanner.tsx');
  const formSrc = readSrc('src/ui/components/RoleSettingsForm.tsx');

  assert.match(selectSrc, /min-w-0|truncate|w-full/);
  assert.match(bannerSrc, /min-w-0|flex-wrap|truncate|overflow-wrap/);
  assert.match(formSrc, /flex-wrap/);
  assert.match(formSrc, /min-w-0/);
});

test('ControlConnectionTab runtime validation rejects http:// and invalid expectedPubKeyFp and accepts valid https:// + 64-hex', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { validateControlConnectionDraft } from '@/components/settings/ControlConnectionTab';`
  );
  const badUrl = ui.validateControlConnectionDraft({
    discoveryMode: 'manual',
    manualUrl: 'http://192.168.1.10:49889',
    expectedPubKeyFp: '',
  });
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.field, 'manualUrl');

  const badFp = ui.validateControlConnectionDraft({
    discoveryMode: 'manual',
    manualUrl: 'https://192.168.1.10:49889',
    expectedPubKeyFp: 'not-a-hex-fp',
  });
  assert.equal(badFp.ok, false);
  assert.equal(badFp.field, 'expectedPubKeyFp');

  const valid = ui.validateControlConnectionDraft({
    discoveryMode: 'manual',
    manualUrl: 'https://192.168.1.10:49889/',
    expectedPubKeyFp: 'a'.repeat(64),
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.parsed.manualUrl, 'https://192.168.1.10:49889');
  assert.equal(valid.parsed.expectedPubKeyFp, 'a'.repeat(64));
});
