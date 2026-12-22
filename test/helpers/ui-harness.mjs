import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../..');

const RADIX_PACKAGES = new Set([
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

const RADIX_TABS_BODY = `
import * as React from 'react';
const TabsCtx = React.createContext({ value: '', onValueChange: () => {} });
export const Root = ({ value, defaultValue, onValueChange, children, ...rest }) => {
  const [inner, setInner] = React.useState(defaultValue ?? '');
  const active = value !== undefined ? value : inner;
  const handleChange = (next) => {
    if (value === undefined) setInner(next);
    onValueChange?.(next);
  };
  return React.createElement(
    TabsCtx.Provider,
    { value: { value: active, onValueChange: handleChange } },
    React.createElement('div', { 'data-stub-root': '1', 'data-value': active, ...rest }, children)
  );
};
export const List = React.forwardRef(({ children, ...props }, ref) =>
  React.createElement('div', { role: 'tablist', ...props, ref }, children)
);
export const Trigger = React.forwardRef(({ value, disabled, onClick, children, ...props }, ref) => {
  const ctx = React.useContext(TabsCtx);
  const isActive = ctx.value === value;
  return React.createElement(
    'button',
    {
      type: 'button',
      role: 'tab',
      value,
      disabled: Boolean(disabled),
      'aria-selected': isActive,
      'data-state': isActive ? 'active' : 'inactive',
      'data-value': value,
      'data-stub-trigger': '1',
      onClick: (e) => {
        if (disabled) return;
        onClick?.(e);
        if (value !== undefined) ctx.onValueChange?.(value);
      },
      ...props,
      ref,
    },
    children
  );
});
export const Content = React.forwardRef(({ value, forceMount, children, ...props }, ref) => {
  const ctx = React.useContext(TabsCtx);
  if (!forceMount && value !== undefined && ctx.value !== value) return null;
  return React.createElement(
    'div',
    { role: 'tabpanel', 'data-stub-content': '1', 'data-value': value, ...props, ref },
    children
  );
});
`;

const RADIX_STUB_BODY = `
import * as React from 'react';

function renderSlotOrTag(Tag, { asChild, children, ...props }, ref) {
  if (asChild && React.isValidElement(children)) {
    const childOnClick = children.props?.onClick;
    const propOnClick = props.onClick;
    const mergedOnClick =
      childOnClick && propOnClick
        ? (e) => {
            childOnClick(e);
            propOnClick(e);
          }
        : propOnClick || childOnClick;
    return React.cloneElement(children, {
      ...props,
      ...(mergedOnClick ? { onClick: mergedOnClick } : {}),
      ref,
    });
  }
  return React.createElement(Tag, { ...props, ref }, children);
}

const makeEl = (Tag, extraProps = {}) =>
  React.forwardRef((props, ref) => renderSlotOrTag(Tag, { ...extraProps, ...props }, ref));

const DialogValueCtx = React.createContext({ onOpenChange: () => {}, open: true });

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
export const Close = React.forwardRef(({ onClick, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  return renderSlotOrTag(
    'button',
    {
      type: 'button',
      'data-stub-close': '1',
      ...props,
      onClick: (e) => {
        onClick?.(e);
        ctx?.onOpenChange?.(false);
      },
    },
    ref
  );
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

export const REACT_SHIM_SOURCE = `
export const Fragment = Symbol.for('react.fragment');
const ELEMENT_TYPE = Symbol.for('react.transitional.element');

let currentCtx = null;
let rootState = null;

function areDepsEqual(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return false;
  }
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

export function memo(Comp) {
  return Comp;
}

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

export function useContext(ctx) {
  return ctx?._currentValue;
}

export function useState(initial) {
  const c = currentCtx;
  const rs = rootState;
  const idx = c.hookIdx++;
  if (idx >= c.hooks.length) {
    c.hooks[idx] = typeof initial === 'function' ? initial() : initial;
  }
  const setState = (updater) => {
    if (rs?.unmounted) return;
    const prev = c.hooks[idx];
    const next = typeof updater === 'function' ? updater(prev) : updater;
    if (!Object.is(prev, next)) {
      c.hooks[idx] = next;
      if (rs) rs.dirty = true;
    }
  };
  return [c.hooks[idx], setState];
}

export function useRef(initial) {
  const c = currentCtx;
  const idx = c.hookIdx++;
  if (idx >= c.hooks.length) {
    c.hooks[idx] = { current: initial };
  }
  return c.hooks[idx];
}

export function useMemo(factory, deps) {
  const c = currentCtx;
  const idx = c.hookIdx++;
  const prev = c.hooks[idx];
  if (prev && areDepsEqual(prev.deps, deps)) {
    return prev.value;
  }
  const value = factory();
  c.hooks[idx] = { deps, value };
  return value;
}

export function useCallback(fn, deps) {
  return useMemo(() => fn, deps);
}

export function useEffect(effect, deps) {
  const c = currentCtx;
  const idx = c.hookIdx++;
  const prev = c.hooks[idx];
  if (!prev || !deps || !areDepsEqual(prev.deps, deps)) {
    const rec = { deps, cleanup: prev?.cleanup || null, effect };
    c.hooks[idx] = rec;
    if (rootState && !rootState.unmounted) {
      rootState.pendingEffects.push(rec);
    }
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
  const state = { dirty: false, pendingEffects: [], unmounted: false };

  function renderNode(node, pathKey, parentDom = null) {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) {
      return node.map((child, i) => renderNode(child, pathKey + '.' + i, parentDom));
    }
    if (!isValidElement(node)) return null;

    if (node.type === Fragment) {
      return renderNode(node.props?.children, pathKey + '.frag', parentDom);
    }

    if (node.type === '__CONTEXT_PROVIDER__') {
      const { ctx, value, children } = node.props;
      const prevVal = ctx._currentValue;
      ctx._currentValue = value;
      try {
        return renderNode(children, pathKey + '.ctx', parentDom);
      } finally {
        ctx._currentValue = prevVal;
      }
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
      try {
        rendered = node.type(node.props);
      } finally {
        currentCtx = prevCtx;
      }
      return renderNode(rendered, key + '>', parentDom);
    }

    const domEl = {
      tag: String(node.type),
      props: { ...(node.props || {}) },
      parent: parentDom,
      children: [],
    };
    domEl.children = toFlatChildren(renderNode(node.props?.children, pathKey + '/' + domEl.tag, domEl));
    return domEl;
  }

  function toFlatChildren(val) {
    if (val === null || val === undefined) return [];
    if (Array.isArray(val)) return val.flatMap(toFlatChildren);
    return [val];
  }

  function flushEffects() {
    if (state.unmounted) return;
    let rounds = 0;
    while (state.pendingEffects.length > 0 && rounds < 20 && !state.unmounted) {
      rounds++;
      const queue = state.pendingEffects.splice(0, state.pendingEffects.length);
      for (const rec of queue) {
        if (state.unmounted) break;
        if (typeof rec.cleanup === 'function') {
          try { rec.cleanup(); } catch {}
        }
        rec.cleanup = rec.effect();
      }
      if (state.dirty && !state.unmounted) {
        renderNow();
      }
    }
  }

  let tree = null;
  function renderNow() {
    if (state.unmounted) return;
    rootState = state;
    state.dirty = false;
    tree = renderNode(createElement(Component, currentProps), 'root', null);
  }

  function settle() {
    if (state.unmounted) return;
    if (state.dirty) renderNow();
    flushEffects();
    if (state.dirty) {
      renderNow();
      flushEffects();
    }
  }

  function update(nextProps) {
    if (state.unmounted) return api;
    currentProps = nextProps;
    renderNow();
    flushEffects();
    return api;
  }

  function findAll(predicate, node = tree, out = []) {
    if (!node || typeof node === 'string') return out;
    if (Array.isArray(node)) {
      for (const c of node) findAll(predicate, c, out);
      return out;
    }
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
      if (typeof cur.props?.onClick === 'function') {
        cur.props.onClick(event);
      }
      if (stopped) break;
      cur = cur.parent;
    }
    settle();
    return { stopped };
  }

  function changeValue(el, value) {
    el.props?.onChange?.({ target: { value } });
    settle();
  }

  function blurElement(el, value) {
    el.props?.onBlur?.({ target: { value: value ?? el.props?.value ?? '' } });
    settle();
  }

  function submitForm(el) {
    el.props?.onSubmit?.({ preventDefault() {} });
    settle();
  }

  function unmount() {
    if (state.unmounted) return;
    state.unmounted = true;
    state.dirty = false;
    state.pendingEffects.length = 0;
    for (const inst of instances.values()) {
      for (const h of inst.hooks) {
        if (h && typeof h.cleanup === 'function') {
          try {
            h.cleanup();
          } catch {
            // ignore hook cleanup error during test teardown
          }
          h.cleanup = null;
        }
      }
    }
    instances.clear();
    tree = null;
  }

  renderNow();
  flushEffects();

  const api = {
    get tree() { return tree; },
    get unmounted() { return state.unmounted; },
    renderNow,
    flushEffects,
    settle,
    update,
    findAll,
    textOf,
    clickElement,
    changeValue,
    blurElement,
    submitForm,
    unmount,
  };
  return api;
}

export default {
  Fragment,
  createElement,
  isValidElement,
  cloneElement,
  forwardRef,
  memo,
  createContext,
  useContext,
  useState,
  useRef,
  useMemo,
  useCallback,
  useEffect,
  useId,
  Children,
};
`;

const JSX_RUNTIME_SOURCE = `
import { Fragment, createElement } from 'react';
export { Fragment };
export function jsx(type, props, key) {
  return createElement(type, key !== undefined ? { ...props, key } : props);
}
export function jsxs(type, props, key) {
  return createElement(type, key !== undefined ? { ...props, key } : props);
}
export const jsxDEV = jsx;
`;

const EXT_APPS_SHIM_SOURCE = `
export const __mockAppControl = {
  toolHandler: async () => ({ content: [{ type: 'text', text: '{}' }] }),
  sendMessageHandler: async () => ({ isError: false }),
  openLinkHandler: async () => ({ isError: false }),
  hostContext: undefined,
};
export class App {
  constructor() {
    this.ontoolresult = null;
    this.onhostcontextchanged = null;
    this.onerror = null;
  }
  async connect() {}
  getHostContext() { return __mockAppControl.hostContext; }
  async callServerTool(req) {
    return __mockAppControl.toolHandler(req);
  }
  async sendMessage(msg) {
    return __mockAppControl.sendMessageHandler(msg);
  }
  async openLink(req) {
    return __mockAppControl.openLinkHandler(req);
  }
}
export function applyDocumentTheme() {}
export function applyHostFonts() {}
export function applyHostStyleVariables() {}
`;

export function createTrackedTimers({ installGlobals = false } = {}) {
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;

  const activeIntervals = new Set();
  const activeTimeouts = new Set();
  let installed = false;

  const trackedSetInterval = (fn, delay, ...args) => {
    const id = origSetInterval(fn, delay, ...args);
    activeIntervals.add(id);
    return id;
  };

  const trackedClearInterval = (id) => {
    activeIntervals.delete(id);
    return origClearInterval(id);
  };

  const trackedSetTimeout = (fn, delay, ...args) => {
    let id;
    const wrapped = (...cbArgs) => {
      activeTimeouts.delete(id);
      if (typeof fn === 'function') {
        return fn(...cbArgs);
      }
      return undefined;
    };
    id = origSetTimeout(wrapped, delay, ...args);
    activeTimeouts.add(id);
    return id;
  };

  const trackedClearTimeout = (id) => {
    activeTimeouts.delete(id);
    return origClearTimeout(id);
  };

  function clearAll() {
    for (const id of activeIntervals) {
      try {
        origClearInterval(id);
      } catch {
        // ignore timer cleanup errors
      }
    }
    activeIntervals.clear();
    for (const id of activeTimeouts) {
      try {
        origClearTimeout(id);
      } catch {
        // ignore timer cleanup errors
      }
    }
    activeTimeouts.clear();
  }

  function install() {
    if (installed) return restore;
    installed = true;
    globalThis.setInterval = trackedSetInterval;
    globalThis.clearInterval = trackedClearInterval;
    globalThis.setTimeout = trackedSetTimeout;
    globalThis.clearTimeout = trackedClearTimeout;
    return restore;
  }

  function restore() {
    clearAll();
    if (!installed) return;
    installed = false;
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }

  if (installGlobals) {
    install();
  }

  return {
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    clearAll,
    install,
    restore,
    activeCount: () => activeIntervals.size + activeTimeouts.size,
    getStats: () => ({
      intervals: activeIntervals.size,
      timeouts: activeTimeouts.size,
      total: activeIntervals.size + activeTimeouts.size,
    }),
  };
}

export function installUiGlobals({
  window: windowOverrides = {},
  document: documentOverrides = {},
  navigator: navigatorOverrides = {},
} = {}) {
  const keys = ['window', 'document', 'navigator'];
  const snapshots = new Map();
  for (const key of keys) {
    snapshots.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const store = new Map();
  const mockWindow = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
    },
    open: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    ...windowOverrides,
  };

  const mockDocument = {
    documentElement: {
      dataset: {},
      classList: { add: () => {}, remove: () => {}, toggle: () => {} },
      style: { setProperty: () => {} },
    },
    body: {
      appendChild: () => {},
      removeChild: () => {},
    },
    createElement: () => ({
      style: {},
      setAttribute: () => {},
      appendChild: () => {},
      click: () => {},
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    ...documentOverrides,
  };

  const mockNavigator = {
    userAgent: 'node-ui-test-harness',
    clipboard: {
      writeText: async () => {},
      readText: async () => '',
    },
    ...navigatorOverrides,
  };

  const setGlobalProp = (key, value) => {
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: true,
    });
  };

  setGlobalProp('window', mockWindow);
  setGlobalProp('document', mockDocument);
  setGlobalProp('navigator', mockNavigator);

  let restored = false;
  return function restoreUiGlobals() {
    if (restored) return;
    restored = true;
    for (const key of keys) {
      const desc = snapshots.get(key);
      if (!desc) {
        delete globalThis[key];
      } else {
        Object.defineProperty(globalThis, key, desc);
      }
    }
  };
}

export function registerUnmount(t, mounted, extraCleanup = null) {
  let cleaned = false;
  const origUnmount =
    mounted && typeof mounted.unmount === 'function' ? mounted.unmount.bind(mounted) : null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (typeof mounted === 'function') {
        mounted();
      } else if (origUnmount) {
        origUnmount();
      }
    } finally {
      if (typeof extraCleanup === 'function') {
        extraCleanup();
      }
    }
  };

  if (mounted && typeof mounted === 'object' && origUnmount) {
    mounted.unmount = () => {
      origUnmount();
    };
  }

  if (t && typeof t.after === 'function') {
    t.after(cleanup);
  }

  return cleanup;
}

export function createRadixInlineStubPlugin() {
  return {
    name: 'radix-inline-stub',
    setup(build) {
      build.onResolve({ filter: /^@radix-ui\/react-/ }, (args) => {
        if (RADIX_PACKAGES.has(args.path)) {
          return { path: args.path, namespace: 'radix-inline-stub' };
        }
        return null;
      });
      build.onLoad({ filter: /.*/, namespace: 'radix-inline-stub' }, (args) => {
        if (args.path === '@radix-ui/react-tabs') {
          return {
            contents: RADIX_TABS_BODY,
            loader: 'js',
          };
        }
        if (args.path === '@radix-ui/react-collapsible' || args.path === '@radix-ui/react-popover') {
          return {
            contents: `${RADIX_STUB_BODY}\nexport { OpenableRoot as Root };`,
            loader: 'js',
          };
        }
        return {
          contents: `${RADIX_STUB_BODY}\nexport { BaseRoot as Root };`,
          loader: 'js',
        };
      });
    },
  };
}

export async function buildUiBundle({
  tempDir,
  exports = [],
  entryCode = '',
  extraPlugins = [],
  define = {},
} = {}) {
  if (!tempDir) {
    throw new Error('buildUiBundle requires tempDir');
  }
  fs.mkdirSync(tempDir, { recursive: true });
  const entryPath = path.join(tempDir, 'entry.ts');
  const outPath = path.join(tempDir, `bundle-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.mjs`);

  const defaultExports = [
    `export { __mount, createElement, Fragment, useState, useEffect, useRef, useMemo, useCallback, useContext, createContext } from 'react';`,
    `export { __mockAppControl } from '@modelcontextprotocol/ext-apps';`,
  ];
  const lines = [...defaultExports, ...(Array.isArray(exports) ? exports : [])];
  if (entryCode) {
    lines.push(entryCode);
  }
  fs.writeFileSync(entryPath, lines.join('\n'), 'utf8');

  const shimAliasPlugin = {
    name: 'react-and-ext-apps-shim',
    setup(build) {
      build.onResolve({ filter: /^react$/ }, () => ({
        path: 'react-shim',
        namespace: 'test-react-shim',
      }));
      build.onResolve({ filter: /^react\/jsx-runtime$|^react\/jsx-dev-runtime$/ }, () => ({
        path: 'jsx-runtime-shim',
        namespace: 'test-jsx-runtime',
      }));
      build.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({
        path: 'ext-apps-shim',
        namespace: 'test-ext-apps',
      }));
      build.onLoad({ filter: /.*/, namespace: 'test-react-shim' }, () => ({
        contents: REACT_SHIM_SOURCE,
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'test-jsx-runtime' }, () => ({
        contents: JSX_RUNTIME_SOURCE,
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'test-ext-apps' }, () => ({
        contents: EXT_APPS_SHIM_SOURCE,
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
    plugins: [shimAliasPlugin, createRadixInlineStubPlugin(), ...extraPlugins],
    define: { __GTD_VERSION__: '"1.0.0"', ...define },
  });

  return import(pathToFileURL(outPath).href);
}

export function createUiTestHarness(
  t = null,
  {
    prefix = 'gtd-ui-harness-',
    tempDir: explicitTempDir = '',
    installGlobals = true,
    installTimers = true,
    window: windowOverrides = {},
    document: documentOverrides = {},
    navigator: navigatorOverrides = {},
  } = {}
) {
  const dir = explicitTempDir || fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const ownsTempDir = !explicitTempDir;
  const timers = createTrackedTimers({ installGlobals: installTimers });
  const restoreGlobals = installGlobals
    ? installUiGlobals({
        window: windowOverrides,
        document: documentOverrides,
        navigator: navigatorOverrides,
      })
    : null;

  const mountedCleanups = [];
  let loadedBundle = null;
  let cleaned = false;

  async function ensureDefaultShimModule() {
    if (loadedBundle) return loadedBundle;
    const shimPath = path.join(dir, 'standalone-react-shim.mjs');
    if (!fs.existsSync(shimPath)) {
      fs.writeFileSync(shimPath, REACT_SHIM_SOURCE, 'utf8');
    }
    loadedBundle = await import(pathToFileURL(shimPath).href);
    return loadedBundle;
  }

  async function loadBundle(options = {}) {
    loadedBundle = await buildUiBundle({ tempDir: dir, ...options });
    return loadedBundle;
  }

  function trackMounted(mounted) {
    const cleanOne = registerUnmount(null, mounted);
    mountedCleanups.push(cleanOne);
    return mounted;
  }

  async function mount(Component, initialProps = {}, { ui = null } = {}) {
    const mod = ui || (await ensureDefaultShimModule());
    const mounted = mod.__mount(Component, initialProps);
    return trackMounted(mounted);
  }

  function cleanup() {
    if (cleaned) return;
    cleaned = true;

    while (mountedCleanups.length > 0) {
      const fn = mountedCleanups.pop();
      try {
        fn?.();
      } catch {
        // ignore unmount errors during cleanup
      }
    }

    timers.restore();
    if (typeof restoreGlobals === 'function') {
      restoreGlobals();
    }

    if (ownsTempDir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore temp dir cleanup errors
      }
    }
  }

  if (t && typeof t.after === 'function') {
    t.after(cleanup);
  }

  return {
    dir,
    timers,
    loadBundle,
    mount,
    registerUnmount: (mounted) => trackMounted(mounted),
    cleanup,
    get isCleanedUp() {
      return cleaned;
    },
  };
}
