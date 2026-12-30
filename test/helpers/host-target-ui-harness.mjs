import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
export const MIDDLE_DOT = '\u00b7';

export function makeTempDir(t, prefix = 'gtd-host-ui-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function readSrc(relPath) {
  return fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8');
}

export function srcExists(relPath) {
  return fs.existsSync(path.join(PROJECT_ROOT, relPath));
}

export function assertSrcExists(relPath) {
  assert.equal(srcExists(relPath), true, `Expected required Phase 1C-3 file to exist: ${relPath}`);
}

export function createRadixInlineStubPlugin() {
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
  const childOnClick = asChild && React.isValidElement(children) ? children.props?.onClick : undefined;
  const handleClick = (e) => {
    childOnClick?.(e);
    onClick?.(e);
    ctx?.onOpenChange?.(!ctx.open);
  };
  return renderSlotOrTag('button', { type: 'button', 'data-stub-trigger': '1', asChild, children, ...props, onClick: handleClick }, ref);
});
export const Close = React.forwardRef(({ asChild, children, onClick, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  const childOnClick = asChild && React.isValidElement(children) ? children.props?.onClick : undefined;
  const handleClick = (e) => {
    childOnClick?.(e);
    onClick?.(e);
    ctx?.onOpenChange?.(false);
  };
  return renderSlotOrTag('button', { type: 'button', 'data-stub-close': '1', asChild, children, ...props, onClick: handleClick }, ref);
});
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
    const prevRefEl = node.props?.ref && typeof node.props.ref === 'object' ? node.props.ref.current : null;
    const domEl = {
      tag: String(node.type),
      props: { ...(node.props || {}) },
      parent: parentDom,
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
    } else if (typeof node.props?.ref === 'function') {
      node.props.ref(domEl);
    }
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

export async function bundleUiModule(t, entrySource) {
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

export function makeSub(overrides = {}) {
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

export function makeRuntime(overrides = {}) {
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
