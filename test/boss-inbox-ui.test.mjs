import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-boss-inbox-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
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

const DialogValueCtx = React.createContext({ onOpenChange: () => {}, open: true, isTabs: false });
const CollapsibleCtx = React.createContext({ onOpenChange: () => {}, open: false });

const CollapsibleRoot = ({ open, defaultOpen, onOpenChange, children, ...rest }) => {
  const [internalOpen, setInternalOpen] = React.useState(Boolean(defaultOpen));
  const isOpen = open !== undefined ? Boolean(open) : internalOpen;
  const handleChange = (next) => {
    if (open === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };
  const content = typeof children === 'function' ? children() : children;
  return React.createElement(
    CollapsibleCtx.Provider,
    { value: { onOpenChange: handleChange, open: isOpen } },
    React.createElement('div', { 'data-stub-collapsible': '1', ...rest }, content)
  );
};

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
    {
      value: {
        onOpenChange: onOpenChange || (() => {}),
        open: open !== false,
        value: value ?? defaultValue,
        onValueChange,
        isTabs: value !== undefined || defaultValue !== undefined,
      },
    },
    React.createElement('div', { 'data-stub-root': '1', ...(value !== undefined ? { 'data-value': value } : {}), ...rest }, content)
  );
};
const OpenableRoot = ({ open, onOpenChange, children, ...rest }) => {
  const content = typeof children === 'function' ? children() : children;
  return React.createElement(
    DialogValueCtx.Provider,
    { value: { onOpenChange: onOpenChange || (() => {}), open: Boolean(open), isTabs: false } },
    React.createElement('div', { 'data-stub-openable': '1', ...rest }, content)
  );
};
export const Provider = ({ children }) => React.createElement(React.Fragment, null, children);
export const Portal = ({ children }) => React.createElement(React.Fragment, null, children);
export const Overlay = makeEl('div', { 'data-stub-overlay': '1' });
export const Content = React.forwardRef(({ children, forceMount, value, onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown, onPointerDownOutside, onInteractOutside, sideOffset, align, side, position, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  if (ctx?.isTabs && value !== undefined) {
    const isActive = ctx.value === value;
    if (!forceMount && !isActive) return null;
    return React.createElement('div', { 'data-stub-content': '1', 'data-state': isActive ? 'active' : 'inactive', ...props, ref }, children);
  }
  if (ctx?.open === false) return null;
  return React.createElement('div', { 'data-stub-content': '1', ...props, ref }, children);
});
export const Trigger = React.forwardRef((props, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  const extraProps =
    !props.asChild && props.value !== undefined
      ? {
          'data-value': props.value,
          onClick: (e) => {
            props.onClick?.(e);
            ctx.onValueChange?.(props.value);
          },
        }
      : {};
  return renderSlotOrTag(
    'button',
    { type: 'button', 'data-stub-trigger': '1', ...props, ...extraProps },
    ref
  );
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
        ctx.onOpenChange?.(false);
      },
    },
    ref
  );
});
export const CollapsibleTrigger = React.forwardRef(({ onClick, ...props }, ref) => {
  const ctx = React.useContext(CollapsibleCtx);
  return renderSlotOrTag(
    'button',
    {
      type: 'button',
      'data-stub-trigger': '1',
      ...props,
      onClick: (e) => {
        onClick?.(e);
        ctx.onOpenChange?.(!ctx.open);
      },
    },
    ref
  );
});
export const CollapsibleContent = React.forwardRef(({ children, ...props }, ref) => {
  const ctx = React.useContext(CollapsibleCtx);
  if (!ctx.open) return null;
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
    onClick?.(e);
    onSelect?.(e);
    if (value !== undefined) ctx.onValueChange?.(value);
  };
  return React.createElement(
    'button',
    { type: 'button', disabled, 'data-value': value, onClick: handleClick, ...props, ref },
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
      build.onResolve({ filter: /^@radix-ui\/react-/ }, (args) => {
        if (radixPackages.has(args.path)) {
          return { path: args.path, namespace: 'radix-inline-stub' };
        }
        return null;
      });
      build.onLoad({ filter: /.*/, namespace: 'radix-inline-stub' }, (args) => ({
        contents:
          args.path === '@radix-ui/react-collapsible'
            ? `${inlineStubModule}\nexport { CollapsibleRoot as Root };`
            : args.path === '@radix-ui/react-popover' || args.path === '@radix-ui/react-tooltip'
              ? `${inlineStubModule}\nexport { OpenableRoot as Root };`
              : `${inlineStubModule}\nexport { BaseRoot as Root };`,
        loader: 'js',
      }));
    },
  };
}

async function loadBossUiHarness(tempDir) {
  const reactShimPath = path.join(tempDir, 'react-shim.mjs');
  const entryPath = path.join(tempDir, 'entry.ts');
  const outPath = path.join(tempDir, 'bundle.mjs');

  fs.writeFileSync(
    reactShimPath,
    `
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
  const idx = c.hookIdx++;
  if (idx >= c.hooks.length) {
    c.hooks[idx] = typeof initial === 'function' ? initial() : initial;
  }
  const setState = (updater) => {
    const prev = c.hooks[idx];
    const next = typeof updater === 'function' ? updater(prev) : updater;
    if (!Object.is(prev, next)) {
      c.hooks[idx] = next;
      if (rootState) rootState.dirty = true;
    }
  };
  return [c.hooks[idx], useMemo(() => setState, [])];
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
    if (rootState) {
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
  const state = { dirty: false, pendingEffects: [] };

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
    let rounds = 0;
    while (state.pendingEffects.length > 0 && rounds < 20) {
      rounds++;
      const queue = state.pendingEffects.splice(0, state.pendingEffects.length);
      for (const rec of queue) {
        if (typeof rec.cleanup === 'function') {
          try { rec.cleanup(); } catch {}
        }
        rec.cleanup = rec.effect();
      }
      if (state.dirty) {
        renderNow();
      }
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
    if (state.dirty) {
      renderNow();
      flushEffects();
    }
  }

  function update(nextProps) {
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

  renderNow();
  flushEffects();

  const api = {
    get tree() { return tree; },
    renderNow,
    flushEffects,
    settle: async (waitMs = 0) => {
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      settle();
    },
    update,
    findAll,
    textOf,
    clickElement,
    changeValue,
    unmount() {
      for (const inst of instances.values()) {
        for (const h of inst.hooks) {
          if (h && typeof h.cleanup === 'function') {
            try { h.cleanup(); } catch {}
          }
        }
      }
    },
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
`,
    'utf8'
  );

  const jsxRuntimeSrc = `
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

  const extAppsSrc = `
export const __mockAppControl = {
  toolHandler: async () => ({ content: [{ type: 'text', text: '{}' }] }),
  sendMessageHandler: async () => ({ isError: false }),
  openLinkHandler: async () => ({ isError: false }),
  hostContext: undefined,
  hostCapabilities: { message: {} },
  lastApp: null,
};
export class App {
  constructor() {
    this.ontoolresult = null;
    this.onhostcontextchanged = null;
    this.onerror = null;
    __mockAppControl.lastApp = this;
  }
  async connect() {}
  getHostContext() { return __mockAppControl.hostContext; }
  getHostCapabilities() { return __mockAppControl.hostCapabilities; }
  async callServerTool(req) {
    return __mockAppControl.toolHandler(req);
  }
  async sendMessage(msg) {
    return __mockAppControl.sendMessageHandler(msg);
  }
  async openLink(arg) {
    return __mockAppControl.openLinkHandler(arg);
  }
}
export function applyDocumentTheme() {}
export function applyHostFonts() {}
export function applyHostStyleVariables() {}
`;

  fs.writeFileSync(
    entryPath,
    `
export { __mount, createElement } from 'react';
export { __mockAppControl } from '@modelcontextprotocol/ext-apps';
export { ToastProvider, useToast } from '@/components/ui/toaster';
export { TooltipProvider } from '@/components/ui/tooltip';
export { App } from '@/App';
export { BossDesk } from '@/components/BossDesk';
export { BossInboxSheet } from '@/components/BossInboxSheet';
export { ChannelThreadSheet } from '@/components/ChannelMessageShared';
export { TodoDetailNav } from '@/components/TodoDetailNav';
export * as BossTodosLib from '@/lib/boss-todos';
`,
    'utf8'
  );

  const reactShimSrc = fs.readFileSync(reactShimPath, 'utf8');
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
        contents: reactShimSrc,
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'test-jsx-runtime' }, () => ({
        contents: jsxRuntimeSrc,
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'test-ext-apps' }, () => ({
        contents: extAppsSrc,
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
    plugins: [shimAliasPlugin, createRadixInlineStubPlugin()],
    define: { __GTD_VERSION__: '"1.0.0"' },
  });

  return import(pathToFileURL(outPath).href);
}

function setupMockBrowserEnv() {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const listeners = new Map();
  const store = new Map();
  const doc = {
    hidden: false,
    visibilityState: 'visible',
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  globalThis.document = doc;
  globalThis.window = {
    localStorage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
    },
    open: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.requestAnimationFrame = (cb) => {
    cb();
    return 1;
  };
  return {
    restore() {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = prevRaf;
    },
  };
}

function wrapProviders(ui, child) {
  return ui.createElement(
    ui.ToastProvider,
    null,
    ui.createElement(ui.TooltipProvider, null, child)
  );
}

function makeTask(repo, number, overrides = {}) {
  return {
    repo,
    number,
    kind: overrides.kind || 'issue',
    title: overrides.title || `Task #${number}`,
    body: overrides.body || '',
    state: overrides.state || 'open',
    is_draft: Boolean(overrides.is_draft),
    is_merged: Boolean(overrides.is_merged),
    author_login: overrides.author_login || 'alice',
    html_url: `https://github.com/${repo}/${overrides.kind === 'pr' ? 'pull' : 'issues'}/${number}`,
    labels: overrides.labels || [overrides.stage || 'stage:work', overrides.priority || 'P2'],
    assignees: overrides.assignees || [],
    stage: overrides.stage ?? 'stage:work',
    priority: overrides.priority ?? 'P2',
    priority_rank: overrides.priority_rank ?? 2,
    track: overrides.track || 'track:fast',
    is_best_of_2: false,
    has_winner: false,
    has_human_override: Boolean(overrides.has_human_override),
    active_leases: overrides.active_leases || {},
    ...(overrides.dependencyState ? { dependencyState: overrides.dependencyState } : {}),
    ...(overrides.blockedByOpen ? { blockedByOpen: overrides.blockedByOpen } : {}),
    ...(overrides.cyclePeers ? { cyclePeers: overrides.cyclePeers } : {}),
    ...(overrides.humanGateEnteredAt !== undefined ? { humanGateEnteredAt: overrides.humanGateEnteredAt } : {}),
    ...(overrides.blockedEnteredAt !== undefined ? { blockedEnteredAt: overrides.blockedEnteredAt } : {}),
    ...(overrides.lastHumanReplyAt !== undefined ? { lastHumanReplyAt: overrides.lastHumanReplyAt } : {}),
    updated_at_iso: overrides.updated_at_iso || '',
    updated_at_ms: overrides.updated_at_ms ?? 1_700_000_000_000,
  };
}

function makeSub(repo, unit, role, overrides = {}) {
  const slug = repo.replace('/', '__');
  return {
    id: overrides.id || `sub:${slug}:${unit.toLowerCase()}`,
    repo,
    name: overrides.name || unit,
    description: `${unit} role`,
    unit,
    role,
    enabled: overrides.enabled !== false,
    routeMode: overrides.routeMode || 'per-role',
    conversationId: overrides.conversationId ?? '',
    maxConcurrent: 1,
    model: 'inherit',
    fallbackModels: ['flash'],
    playbookPath: '',
    promptTemplate: '',
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      matchAllOpen: false,
      allLabels: [],
      anyLabels: [],
      excludeLabels: [],
      wakeAgentIds: [],
      watchMentions: [],
      allowSelfWakeMarkers: true,
      respectLeases: false,
      bestOf2Enabled: false,
      bestOf2Slots: [],
      ...(overrides.rules || {}),
    },
    poolMembers: overrides.poolMembers || [],
    ...(overrides.humanChannel ? { humanChannel: overrides.humanChannel } : {}),
  };
}

function makeFactorySubs(repo = 'acme/app') {
  return [
    makeSub(repo, 'Control', 'control', {
      id: `sub:${repo.replace('/', '__')}:control`,
      routeMode: 'per-role',
      conversationId: 'conv-ctrl',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_CTRL',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
      rules: {
        itemKinds: ['issue', 'pr'],
        anyLabels: ['stage:spec', 'stage:human-gate', 'stage:blocked', 'stage:merge-queue'],
        excludeLabels: ['叫停'],
      },
    }),
    makeSub(repo, 'Planner', 'planner', {
      routeMode: 'ephemeral',
      rules: { itemKinds: ['issue'], allLabels: ['stage:plan'] },
    }),
    makeSub(repo, 'Sensor', 'sensor', {
      routeMode: 'ephemeral',
      rules: { itemKinds: ['issue'], allLabels: ['stage:sensor'] },
    }),
    makeSub(repo, 'Worker', 'worker', {
      id: `sub:${repo.replace('/', '__')}:worker-pool`,
      name: 'Worker Pool',
      routeMode: 'pool',
      rules: { itemKinds: ['issue'], allLabels: ['stage:work'] },
      poolMembers: [
        {
          memberId: 'worker-a',
          unit: 'Worker-A',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'inherit',
          fallbackModels: ['flash'],
          modelFamily: 'gemini',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
        {
          memberId: 'worker-b',
          unit: 'Worker-B',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'inherit',
          fallbackModels: ['flash'],
          modelFamily: 'claude',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    }),
    makeSub(repo, 'Judge', 'judge', {
      routeMode: 'ephemeral',
      rules: { itemKinds: ['issue', 'pr'], allLabels: ['stage:judge'] },
    }),
  ];
}

test('boss-todos.ts: categorizes, sorts, deduplicates PR+Issue, isolates activeRepo, and de-noises done/normal tasks', async () => {
  const env = makeTempEnv('gtd-boss-todos-unit-');
  try {
    const ui = await loadBossUiHarness(env.dir);
    const { buildBossTodos } = ui.BossTodosLib;
    const repo = 'acme/app';
    const subs = makeFactorySubs(repo);
    const otherSubs = makeFactorySubs('acme/other');

    const now = 1_750_000_000_000;
    const tasks = [
      // Should enter: approval P2
      makeTask(repo, 10, {
        stage: 'stage:human-gate',
        priority: 'P2',
        priority_rank: 2,
        title: 'Approve deployment gate',
        updated_at_ms: now - 12 * 60_000,
      }),
      // Should enter: approval P0 (sorts first)
      makeTask(repo, 11, {
        stage: 'stage:human-gate',
        priority: 'P0',
        priority_rank: 0,
        title: 'Critical security approval',
        updated_at_ms: now - 5 * 60_000,
      }),
      // Should enter: blocked issue #20 + PR #21 referencing #20 in body (must dedup into 1)
      makeTask(repo, 20, {
        kind: 'issue',
        stage: 'stage:blocked',
        priority: 'P1',
        priority_rank: 1,
        title: 'Blocked parent issue',
        updated_at_ms: now - 30 * 60_000,
      }),
      makeTask(repo, 21, {
        kind: 'pr',
        stage: 'stage:blocked',
        priority: 'P1',
        priority_rank: 1,
        title: 'Fix parent issue',
        body: 'Closes #20',
        updated_at_ms: now - 10 * 60_000,
      }),
      // Should enter: PR #31 + Issue #30 linked via shared threadId (must dedup into 1, preserving approval + thread)
      makeTask(repo, 30, {
        kind: 'issue',
        stage: 'stage:blocked',
        priority: 'P2',
        priority_rank: 2,
        title: 'Thread-linked parent issue',
        updated_at_ms: now - 25 * 60_000,
      }),
      makeTask(repo, 31, {
        kind: 'pr',
        stage: 'stage:human-gate',
        priority: 'P2',
        priority_rank: 2,
        title: 'PR ready for human gate',
        updated_at_ms: now - 15 * 60_000,
      }),
      // De-noise: normal active stages
      makeTask(repo, 40, { stage: 'stage:work', title: 'Normal work' }),
      makeTask(repo, 41, { stage: 'stage:judge', title: 'Normal judge' }),
      makeTask(repo, 42, { stage: 'stage:plan', title: 'Normal plan' }),
      // De-noise: stage:done & closed
      makeTask(repo, 50, { stage: 'stage:done', labels: ['stage:done', 'stage:human-gate'], title: 'Already done' }),
      makeTask(repo, 51, { state: 'closed', stage: 'stage:blocked', title: 'Closed blocked' }),
      // De-noise: other repo
      makeTask('acme/other', 99, { stage: 'stage:human-gate', priority: 'P0', title: 'Other repo gate' }),
      // Open task #60 hit by stalled agent + identity mismatch
      makeTask(repo, 60, { stage: 'stage:work', priority: 'P1', priority_rank: 1, title: 'Stalled and mismatched' }),
    ];

    const agentStates = [
      {
        subscriptionId: 'sub:acme__app:worker-pool',
        repo,
        unit: 'Worker',
        name: 'Worker Pool',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 2,
        status: 'stalled',
        busyCount: 1,
        idleCount: 1,
        readyCount: 2,
        totalMembers: 2,
        memberStates: [
          {
            memberId: 'worker-a',
            unit: 'Worker-A',
            windowMode: 'ephemeral',
            conversationId: '',
            model: 'inherit',
            modelFamily: 'gemini',
            capabilities: [],
            maxConcurrent: 1,
            enabled: true,
            status: 'stalled',
            isStalled: true,
            activeTasks: [
              {
                number: 60,
                kind: 'issue',
                title: 'Stalled and mismatched',
                htmlUrl: '',
                stage: 'stage:work',
                priority: 'P1',
                slot: 'default',
                unit: 'Worker-A',
                acquiredAt: now - 40 * 60_000,
                inactiveSinceAt: now - 20 * 60_000,
                expiresAt: now + 10 * 60_000,
                isStalled: true,
                progress: { stepIndex: 1, totalSteps: 4, currentStage: 'stage:work', stageLabel: '实施', isBlocked: false, steps: [] },
              },
              // Closed #51 should remain de-noised even if listed in activeTasks
              {
                number: 51,
                kind: 'issue',
                title: 'Closed blocked',
                htmlUrl: '',
                stage: 'stage:blocked',
                priority: 'P0',
                slot: 'default',
                acquiredAt: now - 50 * 60_000,
                expiresAt: now,
                isStalled: true,
                progress: { stepIndex: 1, totalSteps: 4, currentStage: 'stage:blocked', stageLabel: '阻塞', isBlocked: true, steps: [] },
              },
            ],
          },
        ],
        activeTasks: [],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
      {
        subscriptionId: 'sub:acme__other:worker-pool',
        repo: 'acme/other',
        unit: 'Worker',
        name: 'Worker Pool',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'stalled',
        busyCount: 1,
        idleCount: 0,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [
          {
            number: 88,
            kind: 'issue',
            title: 'Other repo stalled',
            htmlUrl: '',
            stage: 'stage:work',
            priority: 'P0',
            slot: 'default',
            acquiredAt: now - 60_000,
            expiresAt: now + 60_000,
            isStalled: true,
            progress: { stepIndex: 1, totalSteps: 4, currentStage: 'stage:work', stageLabel: '实施', isBlocked: false, steps: [] },
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
    ];

    const identityMismatches = {
      'acme/app': {
        '60:lease': {
          repo: 'acme/app',
          number: 60,
          kind: 'issue',
          actionType: 'factory_lease',
          entityUid: '60:lease',
          accountId: 'gh-1',
          expectedLogin: 'bot-a',
          actualLogin: 'user-x',
          dedupKey: '60:lease',
          detectedAt: now - 35 * 60_000,
        },
      },
      'acme/other': {
        '99:lease': {
          repo: 'acme/other',
          number: 99,
          kind: 'issue',
          actionType: 'factory_lease',
          entityUid: '99:lease',
          accountId: 'gh-2',
          expectedLogin: 'bot-b',
          actualLogin: 'user-y',
          dedupKey: '99:lease',
          detectedAt: now - 60_000,
        },
      },
    };

    const taskChannelThreads = [
      {
        repo,
        number: 11,
        subscription_id: 'sub:acme__app:control',
        provider: 'slack',
        channel_id: 'C_CTRL',
        thread_id: '1700.11',
        created_at: now - 5 * 60_000,
        updated_at: now - 5 * 60_000,
      },
      // Stale thread from old channel C_OLD must NOT be attached
      {
        repo,
        number: 10,
        subscription_id: 'sub:acme__app:control',
        provider: 'slack',
        channel_id: 'C_OLD',
        thread_id: '1700.old',
        created_at: now - 10 * 60_000,
        updated_at: now - 10 * 60_000,
      },
      // Shared threadId linking Issue #30 and PR #31
      {
        repo,
        number: 30,
        subscription_id: 'sub:acme__app:control',
        provider: 'slack',
        channel_id: 'C_CTRL',
        thread_id: '1700.30',
        created_at: now - 25 * 60_000,
        updated_at: now - 25 * 60_000,
      },
      {
        repo,
        number: 31,
        subscription_id: 'sub:acme__app:control',
        provider: 'slack',
        channel_id: 'C_CTRL',
        thread_id: '1700.30',
        created_at: now - 15 * 60_000,
        updated_at: now - 15 * 60_000,
      },
    ];

    const channelInboxItems = [
      {
        id: 1,
        event_key: 'e1',
        subscription_id: 'sub:acme__app:control',
        provider: 'slack',
        channel_id: 'C_CTRL',
        message_id: '1700.200',
        thread_id: '1700.200',
        sender_id: 'U1',
        sender_name: 'Boss',
        text_preview: 'Please check delivery failure',
        matched_reason: 'all',
        status: 'failed',
        retry_count: 3,
        max_retries: 3,
        next_retry_at: 0,
        last_error: 'timeout',
        ack_reacted: true,
        created_at: now - 8 * 60_000,
        updated_at: now - 2 * 60_000,
      },
      // Normal pending item must NOT enter boss todos
      {
        id: 2,
        event_key: 'e2',
        subscription_id: 'sub:acme__app:control',
        provider: 'slack',
        channel_id: 'C_CTRL',
        message_id: '1700.201',
        thread_id: '1700.201',
        sender_id: 'U1',
        sender_name: 'Boss',
        text_preview: 'Pending queue item',
        matched_reason: 'all',
        status: 'pending',
        retry_count: 0,
        max_retries: 3,
        next_retry_at: 0,
        last_error: '',
        ack_reacted: false,
        created_at: now - 1 * 60_000,
        updated_at: now - 1 * 60_000,
      },
      // Other repo delivery item must NOT enter
      {
        id: 3,
        event_key: 'e3',
        subscription_id: 'sub:acme__other:control',
        provider: 'slack',
        channel_id: 'C_OTHER',
        message_id: '1700.202',
        thread_id: '',
        sender_id: 'U2',
        sender_name: 'Other',
        text_preview: 'Other repo failed',
        matched_reason: 'all',
        status: 'failed',
        retry_count: 1,
        max_retries: 3,
        next_retry_at: 0,
        last_error: 'err',
        ack_reacted: false,
        created_at: now - 10 * 60_000,
        updated_at: now - 10 * 60_000,
      },
    ];

    const todos = buildBossTodos({
      repo,
      tasks,
      subscriptions: [...subs, ...otherSubs],
      agentStates,
      taskChannelThreads,
      identityMismatches,
      channelInboxItems,
    });

    // Expected 6 items:
    // 1. #11 (approval, P0, has thread 1700.11)
    // 2. #31/#30 aggregated (approval, P2, waited 25m -> earlier than #10's 12m, has thread 1700.30)
    // 3. #10 (approval, P2, waited 12m, stale C_OLD thread -> thread null)
    // 4. #20/#21 aggregated (blocked, P1, waited 30m)
    // 5. #60 (blocked: stalled + identity-mismatch, P1, waited 35m -> wait: 35m < 30m, so #60 waited LONGER than #20 -> #60 comes BEFORE #20!)
    // 6. delivery #1 (delivery)
    assert.equal(todos.length, 6, `Expected 6 aggregated todos, got ${todos.length}: ${JSON.stringify(todos.map(t => t.id))}`);

    assert.equal(todos[0].category, 'approval');
    assert.equal(todos[0].number, 11);
    assert.equal(todos[0].thread?.threadId, '1700.11');

    assert.equal(todos[1].category, 'approval');
    assert.deepEqual(todos[1].relatedNumbers, [30, 31]);
    assert.equal(todos[1].thread?.threadId, '1700.30');
    assert.equal(todos[1].waitingSinceMs, now - 25 * 60_000);

    assert.equal(todos[2].category, 'approval');
    assert.equal(todos[2].number, 10);
    assert.equal(todos[2].thread, null, 'Stale thread on C_OLD must not attach');

    assert.equal(todos[3].category, 'blocked');
    assert.equal(todos[3].number, 60);
    assert.ok(todos[3].sourceKinds.includes('stalled'));
    assert.ok(todos[3].sourceKinds.includes('identity-mismatch'));
    assert.equal(todos[3].waitingSinceMs, now - 35 * 60_000);

    assert.equal(todos[4].category, 'blocked');
    assert.deepEqual(todos[4].relatedNumbers, [20, 21]);
    assert.equal(todos[4].waitingSinceMs, now - 30 * 60_000);

    assert.equal(todos[5].category, 'delivery');
    assert.equal(todos[5].inboxItemId, 1);
    assert.equal(todos[5].thread?.threadId, '1700.200');
  } finally {
    env.cleanup();
  }
});

test('boss-todos.ts: enforces single semantics for stage:blocked vs blocked_by and surfaces cycle dependencies', async () => {
  const env = makeTempEnv('gtd-boss-todos-cycle-');
  try {
    const ui = await loadBossUiHarness(env.dir);
    const { buildBossTodos, getBossTodoStatusLabel } = ui.BossTodosLib;
    const repo = 'acme/app';
    const subs = makeFactorySubs(repo);
    const now = 1_750_000_000_000;

    const tasks = [
      // Pure dependency waiting (stage:work + dependencyState: 'blocked') must NOT enter boss todos
      makeTask(repo, 201, {
        stage: 'stage:work',
        priority: 'P1',
        priority_rank: 1,
        title: 'Waiting on upstream dependency',
        dependencyState: 'blocked',
        blockedByOpen: [{ number: 200, title: 'Upstream PR', state: 'open', stage: 'stage:work' }],
        updated_at_ms: now - 30 * 60_000,
      }),
      // Real human/external block (stage:blocked even with dependencyState: 'blocked') MUST enter boss todos (no silent swallow)
      makeTask(repo, 202, {
        stage: 'stage:blocked',
        priority: 'P1',
        priority_rank: 1,
        title: 'Blocked by missing credentials and upstream',
        dependencyState: 'blocked',
        blockedByOpen: [{ number: 200, title: 'Upstream PR', state: 'open', stage: 'stage:work' }],
        updated_at_ms: now - 25 * 60_000,
      }),
      // Dependency cycle with cyclePeers MUST enter boss todos
      makeTask(repo, 203, {
        stage: 'stage:work',
        priority: 'P2',
        priority_rank: 2,
        title: 'Cycle with peers',
        dependencyState: 'cycle',
        cyclePeers: [204, 205],
        updated_at_ms: now - 20 * 60_000,
      }),
      // Dependency cycle without cyclePeers MUST enter boss todos with base reason
      makeTask(repo, 204, {
        stage: 'stage:work',
        priority: 'P2',
        priority_rank: 2,
        title: 'Cycle without peers list',
        dependencyState: 'cycle',
        cyclePeers: [],
        updated_at_ms: now - 15 * 60_000,
      }),
      // Closed or stage:done cycle tasks MUST still be excluded
      makeTask(repo, 205, {
        stage: 'stage:done',
        labels: ['stage:done'],
        dependencyState: 'cycle',
        cyclePeers: [203],
        title: 'Done cycle task',
      }),
      makeTask(repo, 206, {
        state: 'closed',
        stage: 'stage:work',
        dependencyState: 'cycle',
        cyclePeers: [203],
        title: 'Closed cycle task',
      }),
    ];

    const todos = buildBossTodos({ repo, tasks, subscriptions: subs });
    assert.deepEqual(
      todos.map((t) => t.number),
      [202, 203, 204],
      'Pure dependency waiting (#201) and closed/done cycles (#205/#206) must stay excluded while #202/#203/#204 enter'
    );

    const todo202 = todos.find((t) => t.number === 202);
    assert.equal(todo202?.category, 'blocked');
    assert.ok(todo202?.sourceKinds.includes('blocked'));
    assert.equal(getBossTodoStatusLabel(todo202), '阻塞');

    const todo203 = todos.find((t) => t.number === 203);
    assert.equal(todo203?.category, 'blocked');
    assert.deepEqual(todo203?.sourceKinds, ['cycle']);
    assert.equal(getBossTodoStatusLabel(todo203), '循环依赖');
    assert.ok(todo203?.reason.includes('循环依赖'), 'Cycle todo reason must describe cycle');
    assert.ok(todo203?.reason.includes('#204') && todo203?.reason.includes('#205'), 'Cycle todo reason must list cyclePeers');

    const todo204 = todos.find((t) => t.number === 204);
    assert.equal(todo204?.category, 'blocked');
    assert.deepEqual(todo204?.sourceKinds, ['cycle']);
    assert.equal(getBossTodoStatusLabel(todo204), '循环依赖');
    assert.equal(todo204?.reason, '存在循环依赖，需人工破环');

    // Status label precedence when cycle coexists with higher-priority kinds
    assert.equal(getBossTodoStatusLabel({ ...todo203, sourceKinds: ['blocked', 'cycle'] }), '阻塞');
    assert.equal(getBossTodoStatusLabel({ ...todo203, sourceKinds: ['stalled', 'cycle'] }), '停滞待确认');
    assert.equal(getBossTodoStatusLabel({ ...todo203, sourceKinds: ['identity-mismatch', 'cycle'] }), '串号告警');
    assert.equal(getBossTodoStatusLabel({ ...todo203, category: 'approval', sourceKinds: ['human-gate', 'cycle'] }), '需人工审批');
  } finally {
    env.cleanup();
  }
});

test('App + BossDesk + BossInboxSheet + ChannelThreadSheet: end-to-end thread jump, quick-reply prefill without auto-send, TaskSheet fallback, and live fadeout', async () => {
  const env = makeTempEnv('gtd-boss-inbox-ui-');
  const mockEnv = setupMockBrowserEnv();
  try {
    const ui = await loadBossUiHarness(env.dir);
    const repo = 'acme/app';
    const subs = makeFactorySubs(repo);
    const now = Date.now();

    let currentTasks = [
      makeTask(repo, 118, {
        stage: 'stage:human-gate',
        priority: 'P1',
        priority_rank: 1,
        title: 'Approve boss inbox design',
        updated_at_ms: now - 12 * 60_000,
      }),
      makeTask(repo, 119, {
        stage: 'stage:blocked',
        priority: 'P2',
        priority_rank: 2,
        title: 'Blocked task without thread',
        updated_at_ms: now - 6 * 60_000,
      }),
      makeTask(repo, 120, {
        stage: 'stage:work',
        priority: 'P2',
        priority_rank: 2,
        title: 'Active worker task',
        updated_at_ms: now - 3 * 60_000,
      }),
    ];

    const buildState = () => ({
      version: '1.0.0',
      currentConversationId: 'conv-ctrl',
      sessionRepo: repo,
      workspaceContext: { localPath: '/tmp/app', repo, hasFactoryConfig: false, factoryConfigPath: '' },
      config: {
        version: 3,
        dispatchEnabled: true,
        pollIntervalSec: 10,
        channelPollIntervalSec: 3,
        defaultModel: 'inherit',
        defaultFallbackModels: ['flash'],
        notifyDesktop: false,
        defaultOccupancyTtlMin: 30,
        repos: [
          {
            id: 'repo:acme/app',
            repo,
            alias: 'app',
            localPath: '/tmp/app',
            enabled: true,
            factoryConfigPath: '',
            allowSelfWakeMarkers: true,
          },
        ],
        subscriptions: subs,
        channelAccounts: [
          {
            id: 'acct-1',
            provider: 'slack',
            label: 'CtrlBot',
            workspaceId: 'T1',
            workspaceName: 'TestWS',
            accountId: 'U_BOT',
            botId: 'B_BOT',
            accountName: 'CtrlBot',
            scopes: ['channels:history', 'chat:write'],
            tokenMask: 'xoxb-***',
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
      },
      channelProviders: [],
      channelCursors: [],
      channelRuntimeStatus: {},
      channelScopeGaps: {},
      channelAccountAvatars: {},
      channelPreview: {
        repo,
        subscriptionId: 'sub:acme__app:control',
        accountId: 'acct-1',
        channelId: 'C_CTRL',
        sender: 'CtrlBot',
        text: 'Latest channel message',
        isReply: false,
        createdAtMs: now - 60_000,
      },
      channelInboxSummary: { pendingCount: 0, waitingTargetCount: 0, failedCount: 0, items: [] },
      taskChannelThreads: [
        {
          repo,
          number: 118,
          subscription_id: 'sub:acme__app:control',
          provider: 'slack',
          channel_id: 'C_CTRL',
          thread_id: '1700.118',
          created_at: now - 12 * 60_000,
          updated_at: now - 12 * 60_000,
        },
      ],
      sidecar: { running: true, status: 'running', lastTickAt: now, lastError: '', updatedAt: now, stale: false },
      auth: { ok: true, login: 'octocat', error: '' },
      toolchain: {
        gh: { bin: 'gh', found: true },
        git: { bin: 'git', found: true },
        agentapi: { bin: 'agentapi', found: true },
      },
      syncStates: { [repo]: { repo, last_poll_at: now, last_error: '' } },
      tasks: currentTasks,
      occupancies: [],
      dispatchLogs: [],
    });

    const sendMessageCalls = [];
    const listMessageCalls = [];
    const readTaskCalls = [];

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        return { content: [{ type: 'text', text: JSON.stringify(buildState()) }] };
      }
      if (name === 'ui_channel_action' && args?.action === 'ui_channel_list_messages') {
        listMessageCalls.push(args.params);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                messages: [
                  {
                    subscription_id: 'sub:acme__app:control',
                    provider: 'slack',
                    channel_id: 'C_CTRL',
                    message_id: '1700.118',
                    thread_id: '1700.118',
                    sender_id: 'B_BOT',
                    sender_name: 'CtrlBot',
                    bot_id: 'B_BOT',
                    is_bot: true,
                    isSelfBot: true,
                    direction: 'outbound',
                    text: 'Task #118 needs human approval before merge.',
                    created_at_ms: now - 12 * 60_000,
                    replyCount: 0,
                    latestReplyAtMs: 0,
                    linkedTask: { repo, number: 118, kind: 'issue', title: 'Approve boss inbox design', state: 'open' },
                    inboxStatus: '',
                    inboxId: null,
                    inboxError: '',
                    attachments: [],
                  },
                ],
                knownUsers: [],
              }),
            },
          ],
        };
      }
      if (name === 'ui_channel_action' && args?.action === 'ui_channel_send_message') {
        sendMessageCalls.push(args.params);
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, state: buildState() }) }] };
      }
      if (name === 'ui_action' && args?.action === 'ui_read_task') {
        readTaskCalls.push(args.params);
        const t = currentTasks.find((item) => item.number === args.params?.number) || currentTasks[0];
        return { content: [{ type: 'text', text: JSON.stringify({ task: t, events: [], logs: [] }) }] };
      }
      return { content: [{ type: 'text', text: '{}' }] };
    };

    const mounted = ui.__mount(
      () => wrapProviders(ui, ui.createElement(ui.App, null)),
      {}
    );

    try {
      await mounted.settle(30);

      // 1. BossDesk sits above TeamOffice (6 seats in 3x2 room), and TeamOffice stays permanently expanded without a collapse button
      const officeRoom = mounted.findAll((el) => String(el.props?.className || '').includes('gtd-office-room'))[0];
      assert.ok(officeRoom, 'TeamOffice room should render');
      assert.equal(officeRoom.props?.['data-seats'], 6, 'TeamOffice must remain 6 workstations');

      const bossText = mounted.textOf();
      assert.equal(bossText.includes('2 项待我处理'), false, 'BossDesk must NOT display duplicate 2 项待我处理');
      assert.ok(bossText.includes('#118 Approve boss inbox design'), 'BossDesk should preview top urgent #118');
      assert.ok(bossText.includes('待办 2'), 'BossDesk should show 待办 2 button');

      // 团队工位 header has no collapse toggle button and TeamOffice room remains visible
      const teamToggleBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('团队工位')
      );
      assert.equal(teamToggleBtn.length, 0, 'TeamOffice header must NOT render a collapse toggle button');
      assert.ok(mounted.textOf().includes('待办 2'), 'BossDesk must stay visible above TeamOffice');

      // Switch to 阶段列表 -> BossDesk still visible
      const stageListBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '阶段列表'
      )[0];
      assert.ok(stageListBtn);
      mounted.clickElement(stageListBtn);
      assert.ok(mounted.textOf().includes('待办 2'), 'BossDesk must stay visible in 阶段列表 view');

      // 2. Click top todo on BossDesk (#118 has thread) -> opens ChannelThreadSheet with context bar + quick replies
      const topTodoBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('#118 Approve boss inbox design')
      )[0];
      assert.ok(topTodoBtn);
      mounted.clickElement(topTodoBtn);
      await mounted.settle(30);

      assert.ok(
        listMessageCalls.some((c) => c.threadId === '1700.118'),
        'Clicking #118 todo must load thread 1700.118 in ChannelThreadSheet'
      );
      const threadText = mounted.textOf();
      assert.ok(threadText.includes('Task #118 needs human approval before merge.'), 'Should show thread context messages');
      assert.ok(threadText.includes('需人工审批'), 'Should show task context status bar');
      assert.equal(threadText.includes('在 Slack 打开'), false, 'Should NOT render bulky 在 Slack 打开 text button');
      const detailBtn118 = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 #118 详情'
      );
      assert.equal(detailBtn118.length, 1, 'Should render exactly 1 task detail entry button');
      assert.equal(mounted.textOf(detailBtn118[0]).trim(), '查看', 'Context bar button text should be 查看');

      // Click quick reply chip '按当前建议推进' -> fills textarea ONLY, does NOT send
      const approveChip = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '按当前建议推进'
      )[0];
      assert.ok(approveChip, 'Quick reply chip 按当前建议推进 should render');
      mounted.clickElement(approveChip);
      assert.equal(sendMessageCalls.length, 0, 'Clicking quick reply chip must NOT auto-send message');

      const composerTextarea = mounted.findAll((el) => el.tag === 'textarea')[0];
      assert.ok(composerTextarea);
      assert.equal(composerTextarea.props?.value, '按当前建议推进', 'Quick reply chip should fill ChannelComposer textarea');

      // Clicking a second chip after user edits draft preserves user draft
      mounted.changeValue(composerTextarea, '补充上下文：已核对测试结果');
      const holdChip = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '补充说明：'
      )[0];
      assert.ok(holdChip);
      mounted.clickElement(holdChip);
      assert.equal(
        mounted.findAll((el) => el.tag === 'textarea')[0].props?.value,
        '补充上下文：已核对测试结果\n补充说明：',
        'Quick reply chip must preserve edited user draft'
      );
      assert.equal(sendMessageCalls.length, 0, 'Quick reply chip must never auto-send');

      // Click 查看 inside ChannelThreadSheet -> closes thread sheet and opens TaskSheet for #118
      const detailBtn = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 #118 详情'
      )[0];
      assert.ok(detailBtn);
      mounted.clickElement(detailBtn);
      await mounted.settle(20);
      assert.ok(readTaskCalls.some((c) => c.number === 118), '查看 must open TaskSheet for #118');

      // Close TaskSheet
      const closeBtns = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭');
      for (const btn of closeBtns) mounted.clickElement(btn);

      // 3. Open BossInboxSheet via 待办 2, filter tabs, and click #119 (no thread) -> opens TaskSheet
      const inboxBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('待办 2')
      )[0];
      assert.ok(inboxBtn);
      mounted.clickElement(inboxBtn);
      const inboxSheet = mounted.findAll(
        (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('老板待办收件箱')
      )[0];
      assert.ok(inboxSheet, 'BossInboxSheet should open');

      const blockedTab = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('阻塞 (1)')
      )[0];
      assert.ok(blockedTab);
      mounted.clickElement(blockedTab);
      const inboxSheetAfterTab = mounted.findAll(
        (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('老板待办收件箱')
      )[0];
      assert.ok(mounted.textOf(inboxSheetAfterTab).includes('#119'), 'Blocked tab should show #119');
      assert.equal(mounted.textOf(inboxSheetAfterTab).includes('#118'), false, 'Blocked tab must filter out approval #118');

      const item119 = mounted.findAll(
        (el) => el.props?.role === 'button' && mounted.textOf(el).includes('#119')
      )[0];
      assert.ok(item119);
      mounted.clickElement(item119);
      await mounted.settle(20);
      assert.ok(readTaskCalls.some((c) => c.number === 119), 'Clicking no-thread todo #119 must open TaskSheet');

      // Close TaskSheet
      for (const btn of mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭')) {
        mounted.clickElement(btn);
      }

      // 4. Live update resolves todos -> BossDesk transitions to peaceful 无待办
      currentTasks = [
        makeTask(repo, 118, { stage: 'stage:done', state: 'closed', title: 'Approve boss inbox design' }),
        makeTask(repo, 119, { stage: 'stage:work', title: 'Resumed work' }),
      ];
      ui.__mockAppControl.lastApp.ontoolresult({
        content: [{ type: 'text', text: JSON.stringify(buildState()) }],
      });
      await mounted.settle(20);

      assert.equal(mounted.textOf().includes('无待办'), false, 'BossDesk must NOT show 无待办 once todos resolve');
      assert.equal(mounted.textOf().includes('全部对话'), false, 'BossDesk must NOT show 全部对话 text link');
      assert.ok(mounted.textOf().includes('Latest channel message'), 'BossDesk should show latest channel message when no todos');
    } finally {
      mounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('boss-todos.ts: epoch-based stage:human-gate dismissal preserves co-existing blockers, missing epochs/threads, and delivery exceptions', async () => {
  const env = makeTempEnv('gtd-boss-hg-unit-');
  try {
    const ui = await loadBossUiHarness(env.dir);
    const { buildBossTodos, getBossTodoStatusLabel } = ui.BossTodosLib;
    const repo = 'acme/app';
    const subs = makeFactorySubs(repo);
    const T1 = 1_750_000_100_000;
    const T2 = 1_750_000_200_000;

    const tasks = [
      // #301: human-gate entered at T1, no reply yet -> stays in approval
      makeTask(repo, 301, {
        stage: 'stage:human-gate',
        priority: 'P1',
        priority_rank: 1,
        title: 'Awaiting initial human reply',
        humanGateEnteredAt: T1,
        lastHumanReplyAt: 0,
      }),
      // #302: human-gate entered at T1, historical reply at T0 < T1 -> stays in approval
      makeTask(repo, 302, {
        stage: 'stage:human-gate',
        priority: 'P1',
        priority_rank: 1,
        title: 'Only stale historical reply',
        humanGateEnteredAt: T1,
        lastHumanReplyAt: T1 - 10_000,
      }),
      // #303: human-gate entered at T1, human replied at T2 > T1 -> dismissed!
      makeTask(repo, 303, {
        stage: 'stage:human-gate',
        priority: 'P0',
        priority_rank: 0,
        title: 'Approved by human reply',
        humanGateEnteredAt: T1,
        lastHumanReplyAt: T2,
      }),
      // #304: human-gate + 叫停, human replied at T2 > T1 -> human-gate removed, stays as blocked
      makeTask(repo, 304, {
        stage: 'stage:human-gate',
        labels: ['stage:human-gate', '叫停'],
        priority: 'P1',
        priority_rank: 1,
        title: 'Approved but halted',
        humanGateEnteredAt: T1,
        lastHumanReplyAt: T2,
      }),
      // #305: human-gate + cycle, human replied at T2 > T1 -> human-gate removed, stays as cycle
      makeTask(repo, 305, {
        stage: 'stage:human-gate',
        labels: ['stage:human-gate'],
        dependencyState: 'cycle',
        cyclePeers: [306],
        priority: 'P2',
        priority_rank: 2,
        title: 'Approved but cyclic',
        humanGateEnteredAt: T1,
        lastHumanReplyAt: T2,
      }),
      // #306: human-gate with humanGateEnteredAt === 0 (no label_epochs row) -> never dismissed
      makeTask(repo, 306, {
        stage: 'stage:human-gate',
        priority: 'P2',
        priority_rank: 2,
        title: 'Missing epoch row',
        humanGateEnteredAt: 0,
        lastHumanReplyAt: T2,
      }),
      // #307: human-gate + stalled agentState, human replied at T2 > T1 -> stays as stalled
      makeTask(repo, 307, {
        stage: 'stage:human-gate',
        priority: 'P2',
        priority_rank: 2,
        title: 'Approved but stalled',
        humanGateEnteredAt: T1,
        lastHumanReplyAt: T2,
      }),
    ];

    const agentStates = [
      {
        subscriptionId: 'sub:acme__app:worker',
        repo,
        unit: 'Worker-A',
        name: 'Worker',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'stalled',
        busyCount: 1,
        idleCount: 0,
        readyCount: 0,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [
          {
            number: 307,
            kind: 'issue',
            title: 'Approved but stalled',
            htmlUrl: `https://github.com/${repo}/issues/307`,
            stage: 'stage:human-gate',
            priority: 'P2',
            slot: 'default',
            unit: 'Worker-A',
            acquiredAt: T1 - 60_000,
            expiresAt: T1 + 600_000,
            isStalled: true,
            liveness: 'stalled',
            inactiveSinceAt: T1 - 30_000,
            progress: { stepIndex: 3, totalSteps: 5, currentStage: 'stage:human-gate', stageLabel: '人工门禁', isBlocked: true, steps: [] },
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
    ];

    const channelInboxItems = [
      {
        id: 901,
        event_key: 'e901',
        subscription_id: 'sub:acme__app:control',
        provider: 'slack',
        channel_id: 'C_CTRL',
        message_id: '1700.901',
        thread_id: '1700.303',
        sender_id: 'U_BOSS',
        sender_name: 'Boss',
        text_preview: 'LGTM ship it',
        matched_reason: 'thread',
        status: 'failed',
        retry_count: 3,
        max_retries: 3,
        next_retry_at: 0,
        last_error: 'target offline',
        ack_reacted: false,
        created_at: T2,
        updated_at: T2,
      },
    ];

    const todos = buildBossTodos({
      repo,
      tasks,
      subscriptions: subs,
      agentStates,
      channelInboxItems,
    });

    assert.equal(todos.find((t) => t.number === 303), undefined, '#303 must fade out after human reply > T1');

    const t301 = todos.find((t) => t.number === 301);
    assert.equal(t301?.category, 'approval');
    assert.deepEqual(t301?.sourceKinds, ['human-gate']);

    const t302 = todos.find((t) => t.number === 302);
    assert.equal(t302?.category, 'approval');

    const t306 = todos.find((t) => t.number === 306);
    assert.equal(t306?.category, 'approval', '#306 without epoch row must stay in approval');

    const t304 = todos.find((t) => t.number === 304);
    assert.equal(t304?.category, 'blocked', '#304 must downgrade from approval to blocked');
    assert.deepEqual(t304?.sourceKinds, ['blocked']);
    assert.equal(getBossTodoStatusLabel(t304), '阻塞');

    const t305 = todos.find((t) => t.number === 305);
    assert.equal(t305?.category, 'blocked');
    assert.deepEqual(t305?.sourceKinds, ['cycle']);
    assert.equal(getBossTodoStatusLabel(t305), '循环依赖');

    const t307 = todos.find((t) => t.number === 307);
    assert.equal(t307?.category, 'blocked');
    assert.deepEqual(t307?.sourceKinds, ['stalled']);
    assert.equal(getBossTodoStatusLabel(t307), '停滞待确认');

    const deliveryTodo = todos.find((t) => t.inboxItemId === 901);
    assert.equal(deliveryTodo?.category, 'delivery');
    assert.equal(getBossTodoStatusLabel(deliveryTodo), '投递异常');
  } finally {
    env.cleanup();
  }
});

test('server buildUiState + buildBossTodos: full label_epochs lifecycle (entry, bot ignore, Slack/ui_sent reply dismiss, re-entry re-appears, PR inheritance, repo isolation)', async () => {
  const env = makeTempEnv('gtd-boss-hg-server-');
  const uiEnv = makeTempEnv('gtd-boss-hg-ui-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  try {
    const ui = await loadBossUiHarness(uiEnv.dir);
    const { buildBossTodos } = ui.BossTodosLib;
    const { DispatchDb } = await import('../src/shared/db.mjs');
    const { createStateRuntime } = await import('../src/server/state.mjs');

    const db = new DispatchDb(path.join(env.dir, 'state.sqlite'));
    const repo = 'acme/app';
    const otherRepo = 'acme/other';
    const controlSubId = 'sub:acme__app:control';
    const otherControlSubId = 'sub:acme__other:control';
    const subs = makeFactorySubs(repo);
    const otherSubs = makeFactorySubs(otherRepo);

    const cfg = {
      version: 3,
      dispatchEnabled: true,
      pollIntervalSec: 10,
      channelPollIntervalSec: 3,
      defaultModel: 'inherit',
      defaultFallbackModels: ['flash'],
      notifyDesktop: false,
      defaultOccupancyTtlMin: 30,
      repos: [
        { id: 'repo:acme/app', repo, alias: 'app', localPath: '/tmp/app', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
        { id: 'repo:acme/other', repo: otherRepo, alias: 'other', localPath: '/tmp/other', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
      ],
      subscriptions: [...subs, ...otherSubs],
      channelAccounts: [],
    };

    const stateRuntime = createStateRuntime({
      hostAdapter: {
        id: 'antigravity',
        capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session' },
        parseConversationId: (v) => String(v || ''),
      },
      sidecarWatch: {
        check: async () => ({}),
        health: () => ({ running: true, status: 'running', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false }),
      },
      slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
      server: null,
    });

    const T0 = 1_750_000_000_000;
    const T1 = 1_750_000_100_000;
    const T2 = 1_750_000_200_000;
    const T3 = 1_750_000_300_000;
    const T4 = 1_750_000_400_000;

    // Seed Issue #41 (stage:human-gate, anchored thread 1700.41)
    const scopeKey = `github.com|default|${repo}`;
    const otherScopeKey = `github.com|default|${otherRepo}`;
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 41,
      kind: 'issue',
      title: 'Issue 41 human gate',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      priority: 'P1',
      priority_rank: 1,
      updated_at_ms: T1,
    });
    db.upsertTaskChannelThread({
      scopeKey,
      repo,
      number: 41,
      subscriptionId: controlSubId,
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.41',
    }, T0);

    // Seed PR #42 linked to Issue #41 (inherits 1700.41)
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 42,
      kind: 'pr',
      title: 'PR 42 (#41)',
      body: 'Closes #41',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      priority: 'P1',
      priority_rank: 1,
      updated_at_ms: T1,
    });

    // Seed Issue #43 (stage:human-gate, NO label_epochs, NO thread) & #44 (epoch=e1, NO thread)
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 43,
      kind: 'issue',
      title: 'Issue 43 no epoch',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P2'],
      priority: 'P2',
      priority_rank: 2,
      updated_at_ms: T1,
    });
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 44,
      kind: 'issue',
      title: 'Issue 44 no thread',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P2'],
      priority: 'P2',
      priority_rank: 2,
      updated_at_ms: T1,
    });

    // Seed otherRepo #41 with a newer human reply -> must NEVER leak into acme/app#41
    db.upsertRepoItem({
      scopeKey: otherScopeKey,
      repo: otherRepo,
      number: 41,
      kind: 'issue',
      title: 'Other repo #41',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate'],
      updated_at_ms: T1,
    });
    db.upsertTaskChannelThread({
      scopeKey: otherScopeKey,
      repo: otherRepo,
      number: 41,
      subscriptionId: otherControlSubId,
      provider: 'slack',
      channelId: 'C_OTHER',
      threadId: '1700.other41',
    }, T0);
    db.upsertChannelMessages(otherControlSubId, 'slack', 'C_OTHER', [
      {
        messageId: '1700.other41.1',
        threadId: '1700.other41',
        senderId: 'U_OTHER',
        senderName: 'OtherHuman',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: 'Other repo approval',
        createdAtMs: T2,
        raw: {},
      },
    ]);

    // Round 1 entry at T1 for #41, #42, #44
    db.setLabelEpoch(controlSubId, scopeKey, 41, 'escalation:stage:human-gate', { isActive: true, epoch: 1 }, T1);
    db.setLabelEpoch(controlSubId, scopeKey, 42, 'escalation:stage:human-gate', { isActive: true, epoch: 1 }, T1);
    db.setLabelEpoch(controlSubId, scopeKey, 44, 'escalation:stage:human-gate', { isActive: true, epoch: 1 }, T1);

    // Seed pre-entry human message (T0 < T1) + post-entry Bot message (T1 + 5000, isBot=true)
    db.upsertChannelMessages(controlSubId, 'slack', 'C_CTRL', [
      {
        messageId: '1700.41.0',
        threadId: '1700.41',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: 'Historical spec discussion',
        createdAtMs: T0,
        raw: {},
      },
      {
        messageId: '1700.41',
        threadId: '',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: '[需要人工审批] Issue acme/app #41',
        createdAtMs: T1,
        raw: { source: 'escalation_push' },
      },
      {
        messageId: '1700.41.bot',
        threadId: '1700.41',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'inbound',
        text: 'Bot follow-up summary',
        createdAtMs: T1 + 5_000,
        raw: { subtype: 'bot_message' },
      },
    ]);

    // Check state before human reply
    const state1 = stateRuntime.buildUiState(db, cfg, {});
    const task41_1 = state1.tasks.find((t) => t.repo === repo && t.number === 41);
    const task42_1 = state1.tasks.find((t) => t.repo === repo && t.number === 42);
    const task43_1 = state1.tasks.find((t) => t.repo === repo && t.number === 43);
    const task44_1 = state1.tasks.find((t) => t.repo === repo && t.number === 44);
    assert.equal(task41_1?.humanGateEnteredAt, T1);
    assert.equal(task41_1?.lastHumanReplyAt, T0);
    assert.equal(task42_1?.humanGateEnteredAt, T1);
    assert.equal(task42_1?.lastHumanReplyAt, T0, 'PR #42 must inherit Issue #41 thread human reply');
    assert.equal(task43_1?.humanGateEnteredAt, 0);
    assert.equal(task44_1?.lastHumanReplyAt, 0);

    const todos1 = buildBossTodos({
      repo,
      tasks: state1.tasks.filter((t) => t.repo === repo),
      subscriptions: subs,
      taskChannelThreads: state1.taskChannelThreads,
    });
    assert.ok(todos1.some((t) => t.relatedNumbers?.includes(41)), '#41/#42 must show in approval before reply');
    assert.ok(todos1.some((t) => t.number === 43), '#43 must show in approval');
    assert.ok(todos1.some((t) => t.number === 44), '#44 must show in approval');

    // Human replies via personal User Token (ui_sent) in anchored thread at T2 > T1
    db.upsertChannelMessages(controlSubId, 'slack', 'C_CTRL', [
      {
        messageId: '1700.41.2',
        threadId: '1700.41',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: '同意，合并吧',
        createdAtMs: T2,
        raw: { source: 'ui_sent', pendingEcho: true },
      },
    ]);

    const state2 = stateRuntime.buildUiState(db, cfg, {});
    const task41_2 = state2.tasks.find((t) => t.repo === repo && t.number === 41);
    const task42_2 = state2.tasks.find((t) => t.repo === repo && t.number === 42);
    assert.equal(task41_2?.lastHumanReplyAt, T2);
    assert.equal(task42_2?.lastHumanReplyAt, T2);

    const todos2 = buildBossTodos({
      repo,
      tasks: state2.tasks.filter((t) => t.repo === repo),
      subscriptions: subs,
      taskChannelThreads: state2.taskChannelThreads,
    });
    assert.equal(
      todos2.some((t) => t.relatedNumbers?.includes(41) || t.number === 41 || t.number === 42),
      false,
      '#41 and linked PR #42 must immediately fade out after T2 > T1 ui_sent reply'
    );
    assert.ok(todos2.some((t) => t.number === 43), '#43 without label_epochs must stay');
    assert.ok(todos2.some((t) => t.number === 44), '#44 without anchored thread must stay');

    // Control exits stage:human-gate -> stage:merge-queue at T2 + 10s (stage_rule stays active from T1!)
    db.setLabelEpoch(controlSubId, scopeKey, 41, 'stage_rule', { isActive: true, epoch: 1 }, T1);
    db.setLabelEpoch(controlSubId, scopeKey, 41, 'escalation:stage:human-gate', { isActive: false, epoch: 1 }, T2 + 10_000);

    // Before escalation pushes for round 2, stale stage_rule (T1 <= T2 + 10s) must NOT falsely dismiss round 2
    const stateMid = stateRuntime.buildUiState(db, cfg, {});
    assert.equal(
      stateMid.tasks.find((t) => t.repo === repo && t.number === 41)?.humanGateEnteredAt,
      0,
      'Stale stage_rule older than last escalation exit must not be treated as new humanGateEnteredAt'
    );

    // Re-enter stage:human-gate at T3 > T2 (epoch=2, last_transition_at=T3)
    db.setLabelEpoch(controlSubId, scopeKey, 41, 'escalation:stage:human-gate', { isActive: true, epoch: 2 }, T3);
    const state3 = stateRuntime.buildUiState(db, cfg, {});
    const task41_3 = state3.tasks.find((t) => t.repo === repo && t.number === 41);
    assert.equal(task41_3?.humanGateEnteredAt, T3);
    assert.equal(task41_3?.lastHumanReplyAt, T2);

    const todos3 = buildBossTodos({
      repo,
      tasks: state3.tasks.filter((t) => t.repo === repo),
      subscriptions: subs,
      taskChannelThreads: state3.taskChannelThreads,
    });
    const reappeared41 = todos3.find((t) => t.number === 41);
    assert.ok(reappeared41, '#41 must re-appear in approval on new epoch T3 > T2');
    assert.equal(reappeared41?.category, 'approval');

    // Slack inbound reply (non-ui_sent) at T4 > T3 dismisses round 2
    db.upsertChannelMessages(controlSubId, 'slack', 'C_CTRL', [
      {
        messageId: '1700.41.4',
        threadId: '1700.41',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: 'Second round approved from Slack',
        createdAtMs: T4,
        raw: {},
      },
    ]);
    const state4 = stateRuntime.buildUiState(db, cfg, {});
    const todos4 = buildBossTodos({
      repo,
      tasks: state4.tasks.filter((t) => t.repo === repo),
      subscriptions: subs,
      taskChannelThreads: state4.taskChannelThreads,
    });
    assert.equal(
      todos4.some((t) => t.number === 41),
      false,
      '#41 must fade out again after Slack inbound reply at T4 > T3'
    );

    // Broad Control stage_rule (anyLabels includes stage:spec/stage:human-gate/...) must NOT be used as fallback + stale channel isolation (C_OLD ignored)
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 45,
      kind: 'issue',
      title: 'Issue 45 broad stage_rule fail-safe & stale channel guard',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate'],
      updated_at_ms: T1,
    });
    db.setLabelEpoch(controlSubId, scopeKey, 45, 'stage_rule', { isActive: true, epoch: 1 }, T1);
    db.upsertTaskChannelThread({
      scopeKey,
      repo,
      number: 45,
      subscriptionId: controlSubId,
      provider: 'slack',
      channelId: 'C_OLD',
      threadId: '1700.45.old',
    }, T0);
    db.upsertChannelMessages(controlSubId, 'slack', 'C_OLD', [
      {
        messageId: '1700.45.old.1',
        threadId: '1700.45.old',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: 'Reply on stale channel',
        createdAtMs: T2,
        raw: {},
      },
    ]);
    const state5 = stateRuntime.buildUiState(db, cfg, {});
    const task45 = state5.tasks.find((t) => t.repo === repo && t.number === 45);
    assert.equal(task45?.humanGateEnteredAt, 0, 'Broad Control stage_rule must fail-safe to 0 when escalation:stage:human-gate is absent');
    assert.equal(task45?.lastHumanReplyAt, 0, 'Stale channel C_OLD thread must not leak lastHumanReplyAt');
    const todos5 = buildBossTodos({
      repo,
      tasks: state5.tasks.filter((t) => t.repo === repo),
      subscriptions: subs,
      taskChannelThreads: state5.taskChannelThreads,
    });
    assert.equal(todos5.find((t) => t.number === 45)?.category, 'approval', '#45 must stay in approval fail-safely');

    // Regression Scenario A: stage:spec (T0) -> historical human clarification (T1) -> stage:human-gate (T2, no escalation row) must NOT falsely dismiss
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 46,
      kind: 'issue',
      title: 'Issue 46 spec clarification before human-gate',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      priority: 'P1',
      priority_rank: 1,
      updated_at_ms: T2,
    });
    db.setLabelEpoch(controlSubId, scopeKey, 46, 'stage_rule', { isActive: true, epoch: 1 }, T0);
    db.upsertTaskChannelThread({
      scopeKey,
      repo,
      number: 46,
      subscriptionId: controlSubId,
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.46',
    }, T0);
    db.upsertChannelMessages(controlSubId, 'slack', 'C_CTRL', [
      {
        messageId: '1700.46.1',
        threadId: '1700.46',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: 'Clarified spec details',
        createdAtMs: T1,
        raw: {},
      },
    ]);
    const state6 = stateRuntime.buildUiState(db, cfg, {});
    const task46 = state6.tasks.find((t) => t.repo === repo && t.number === 46);
    assert.equal(task46?.humanGateEnteredAt, 0, 'Scenario A: stage:spec stage_rule must NOT act as humanGateEnteredAt');
    assert.equal(task46?.lastHumanReplyAt, T1);
    const todos6 = buildBossTodos({
      repo,
      tasks: state6.tasks.filter((t) => t.repo === repo),
      subscriptions: subs,
      taskChannelThreads: state6.taskChannelThreads,
    });
    assert.equal(todos6.find((t) => t.number === 46)?.category, 'approval', 'Scenario A: #46 must remain in approval despite prior spec reply');

    // Regression Scenario C: custom Control subscription without stage:human-gate in rules must NEVER fall back to stage_rule
    const customRepo = 'acme/custom-ctrl';
    const customControlSub = makeSub(customRepo, 'Control', 'control', {
      id: 'sub:acme__custom-ctrl:control',
      routeMode: 'per-role',
      conversationId: 'conv-custom-ctrl',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_CUSTOM',
        channelName: 'ctrl-custom',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: false,
        maxAutomatedHops: 8,
      },
      rules: {
        itemKinds: ['issue', 'pr'],
        anyLabels: ['stage:spec', 'stage:blocked'],
      },
    });
    // Dedicated stage:human-gate subscription (strictly requires stage:human-gate) + multi-sub thread alignment
    const strictGateRepo = 'acme/strict-gate';
    const strictControlSub = makeSub(strictGateRepo, 'Control', 'control', {
      id: 'sub:acme__strict-gate:control',
      routeMode: 'per-role',
      conversationId: 'conv-strict-ctrl',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_STRICT_CTRL',
        channelName: 'ctrl-strict',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: false,
        maxAutomatedHops: 8,
      },
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:human-gate'],
      },
    });
    const strictSensorSub = makeSub(strictGateRepo, 'Sensor', 'sensor', {
      id: 'sub:acme__strict-gate:sensor',
      routeMode: 'ephemeral',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_STRICT_SENSOR',
        channelName: 'sensor-strict',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: false,
        maxAutomatedHops: 8,
      },
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:sensor'],
      },
    });
    const extendedCfg = {
      ...cfg,
      repos: [
        ...cfg.repos,
        { id: `repo:${customRepo}`, repo: customRepo, alias: 'custom', localPath: '/tmp/custom', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
        { id: `repo:${strictGateRepo}`, repo: strictGateRepo, alias: 'strict', localPath: '/tmp/strict', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
      ],
      subscriptions: [...cfg.subscriptions, customControlSub, strictControlSub, strictSensorSub],
    };

    const customScopeKey = `github.com|default|${customRepo}`;
    const strictGateScopeKey = `github.com|default|${strictGateRepo}`;
    db.upsertRepoItem({
      scopeKey: customScopeKey,
      repo: customRepo,
      number: 47,
      kind: 'issue',
      title: 'Issue 47 custom control without human-gate rule',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate'],
      updated_at_ms: T2,
    });
    db.setLabelEpoch(customControlSub.id, customScopeKey, 47, 'stage_rule', { isActive: true, epoch: 1 }, T0);
    db.upsertTaskChannelThread({
      scopeKey: customScopeKey,
      repo: customRepo,
      number: 47,
      subscriptionId: customControlSub.id,
      provider: 'slack',
      channelId: 'C_CUSTOM',
      threadId: '1700.47',
    }, T0);
    db.upsertChannelMessages(customControlSub.id, 'slack', 'C_CUSTOM', [
      {
        messageId: '1700.47.1',
        threadId: '1700.47',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: 'Prior spec comment',
        createdAtMs: T1,
        raw: {},
      },
    ]);

    db.upsertRepoItem({
      scopeKey: strictGateScopeKey,
      repo: strictGateRepo,
      number: 48,
      kind: 'issue',
      title: 'Issue 48 strict human-gate rule & control thread priority',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate'],
      updated_at_ms: T1,
    });
    db.setLabelEpoch(strictControlSub.id, strictGateScopeKey, 48, 'stage_rule', { isActive: true, epoch: 1 }, T1);
    db.upsertTaskChannelThread({
      scopeKey: strictGateScopeKey,
      repo: strictGateRepo,
      number: 48,
      subscriptionId: strictControlSub.id,
      provider: 'slack',
      channelId: 'C_STRICT_CTRL',
      threadId: '1700.48.ctrl',
    }, T0);
    // Sensor thread has NEWER updated_at than Control thread, but Control thread must win consistently in both state and UI
    db.upsertTaskChannelThread({
      scopeKey: strictGateScopeKey,
      repo: strictGateRepo,
      number: 48,
      subscriptionId: strictSensorSub.id,
      provider: 'slack',
      channelId: 'C_STRICT_SENSOR',
      threadId: '1700.48.sensor',
    }, T2);
    db.upsertChannelMessages(strictControlSub.id, 'slack', 'C_STRICT_CTRL', [
      {
        messageId: '1700.48.ctrl.1',
        threadId: '1700.48.ctrl',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: 'Approved on strict human-gate thread',
        createdAtMs: T2,
        raw: {},
      },
    ]);

    const state7 = stateRuntime.buildUiState(db, extendedCfg, {});
    const task47 = state7.tasks.find((t) => t.repo === customRepo && t.number === 47);
    assert.equal(task47?.humanGateEnteredAt, 0, 'Scenario C: control sub without stage:human-gate must NOT fall back to stage_rule');
    const todosCustom = buildBossTodos({
      repo: customRepo,
      tasks: state7.tasks.filter((t) => t.repo === customRepo),
      subscriptions: [customControlSub],
      taskChannelThreads: state7.taskChannelThreads,
    });
    assert.equal(todosCustom.find((t) => t.number === 47)?.category, 'approval', 'Scenario C: #47 must stay in approval');

    const task48 = state7.tasks.find((t) => t.repo === strictGateRepo && t.number === 48);
    assert.equal(task48?.humanGateEnteredAt, T1, 'Dedicated stage:human-gate rule may fall back to active stage_rule');
    assert.equal(task48?.lastHumanReplyAt, T2, 'Control thread must take precedence over newer sensor thread');
    const todosStrict = buildBossTodos({
      repo: strictGateRepo,
      tasks: state7.tasks.filter((t) => t.repo === strictGateRepo),
      subscriptions: [strictControlSub, strictSensorSub],
      taskChannelThreads: state7.taskChannelThreads,
    });
    assert.equal(todosStrict.find((t) => t.number === 48), undefined, '#48 must fade out after T2 > T1 human reply on strict human-gate subscription');

    // Verify UI resolveThreadForTask also prioritizes control over newer sensor thread when not yet dismissed
    db.upsertRepoItem({
      scopeKey: strictGateScopeKey,
      repo: strictGateRepo,
      number: 49,
      kind: 'issue',
      title: 'Issue 49 control thread priority in boss todo',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate'],
      updated_at_ms: T1,
    });
    db.upsertTaskChannelThread({
      scopeKey: strictGateScopeKey,
      repo: strictGateRepo,
      number: 49,
      subscriptionId: strictControlSub.id,
      provider: 'slack',
      channelId: 'C_STRICT_CTRL',
      threadId: '1700.49.ctrl',
    }, T0);
    db.upsertTaskChannelThread({
      scopeKey: strictGateScopeKey,
      repo: strictGateRepo,
      number: 49,
      subscriptionId: strictSensorSub.id,
      provider: 'slack',
      channelId: 'C_STRICT_SENSOR',
      threadId: '1700.49.sensor',
    }, T2);
    const state8 = stateRuntime.buildUiState(db, extendedCfg, {});
    const todosStrict8 = buildBossTodos({
      repo: strictGateRepo,
      tasks: state8.tasks.filter((t) => t.repo === strictGateRepo),
      subscriptions: [strictControlSub, strictSensorSub],
      taskChannelThreads: state8.taskChannelThreads,
    });
    const todo49 = todosStrict8.find((t) => t.number === 49);
    assert.equal(todo49?.thread?.threadId, '1700.49.ctrl', 'buildBossTodos must also prioritize control thread over newer non-control thread');

    db.close();
  } finally {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    uiEnv.cleanup();
    env.cleanup();
  }
});

test('BossInboxSheet + ChannelThreadSheet: shared thread badges, direct task jump, header #N isolation, and distinct thread switching', async () => {
  const env = makeTempEnv('gtd-boss-shared-thread-');
  const mockEnv = setupMockBrowserEnv();
  try {
    const ui = await loadBossUiHarness(env.dir);
    const repo = 'acme/app';
    const subs = makeFactorySubs(repo);
    const now = Date.now();

    const currentTasks = [
      makeTask(repo, 301, {
        stage: 'stage:human-gate',
        priority: 'P1',
        priority_rank: 1,
        title: 'Task A approval on shared thread',
        updated_at_ms: now - 20 * 60_000,
      }),
      makeTask(repo, 302, {
        stage: 'stage:blocked',
        priority: 'P1',
        priority_rank: 1,
        title: 'Task B blocked on shared thread',
        updated_at_ms: now - 15 * 60_000,
      }),
      makeTask(repo, 303, {
        stage: 'stage:blocked',
        priority: 'P2',
        priority_rank: 2,
        title: 'Task C isolated thread',
        updated_at_ms: now - 10 * 60_000,
      }),
    ];

    const buildState = () => ({
      version: '1.0.0',
      currentConversationId: 'conv-ctrl',
      sessionRepo: repo,
      workspaceContext: { localPath: '/tmp/app', repo, hasFactoryConfig: false, factoryConfigPath: '' },
      config: {
        version: 3,
        dispatchEnabled: true,
        pollIntervalSec: 10,
        channelPollIntervalSec: 3,
        defaultModel: 'inherit',
        defaultFallbackModels: ['flash'],
        notifyDesktop: false,
        defaultOccupancyTtlMin: 30,
        repos: [
          {
            id: 'repo:acme/app',
            repo,
            alias: 'app',
            localPath: '/tmp/app',
            enabled: true,
            factoryConfigPath: '',
            allowSelfWakeMarkers: true,
          },
        ],
        subscriptions: subs,
        channelAccounts: [
          {
            id: 'acct-1',
            provider: 'slack',
            label: 'CtrlBot',
            workspaceId: 'T1',
            workspaceName: 'TestWS',
            accountId: 'U_BOT',
            botId: 'B_BOT',
            accountName: 'CtrlBot',
            scopes: ['channels:history', 'chat:write'],
            tokenMask: 'xoxb-***',
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
      },
      channelProviders: [],
      channelCursors: [],
      channelRuntimeStatus: {},
      channelScopeGaps: {},
      channelAccountAvatars: {},
      channelPreview: null,
      channelInboxSummary: { pendingCount: 0, waitingTargetCount: 0, failedCount: 0, items: [] },
      taskChannelThreads: [
        {
          repo,
          number: 301,
          subscription_id: 'sub:acme__app:control',
          provider: 'slack',
          channel_id: 'C_CTRL',
          thread_id: '1700.300',
          created_at: now - 20 * 60_000,
          updated_at: now - 20 * 60_000,
        },
        {
          repo,
          number: 302,
          subscription_id: 'sub:acme__app:control',
          provider: 'slack',
          channel_id: 'C_CTRL',
          thread_id: '1700.300',
          created_at: now - 15 * 60_000,
          updated_at: now - 15 * 60_000,
        },
        {
          repo,
          number: 303,
          subscription_id: 'sub:acme__app:control',
          provider: 'slack',
          channel_id: 'C_CTRL',
          thread_id: '1700.303',
          created_at: now - 10 * 60_000,
          updated_at: now - 10 * 60_000,
        },
      ],
      sidecar: { running: true, status: 'running', lastTickAt: now, lastError: '', updatedAt: now, stale: false },
      auth: { ok: true, login: 'octocat', error: '' },
      toolchain: {
        gh: { bin: 'gh', found: true },
        git: { bin: 'git', found: true },
        agentapi: { bin: 'agentapi', found: true },
      },
      syncStates: { [repo]: { repo, last_poll_at: now, last_error: '' } },
      tasks: currentTasks,
      occupancies: [],
      dispatchLogs: [],
    });

    const threadMessages = {
      '1700.300': [
        {
          subscription_id: 'sub:acme__app:control',
          provider: 'slack',
          channel_id: 'C_CTRL',
          message_id: '1700.300',
          thread_id: '1700.300',
          sender_id: 'B_BOT',
          sender_name: 'CtrlBot',
          bot_id: 'B_BOT',
          is_bot: true,
          isSelfBot: true,
          direction: 'outbound',
          text: 'Shared thread root anchored to #301 and #302.',
          created_at_ms: now - 20 * 60_000,
          replyCount: 1,
          latestReplyAtMs: now - 15 * 60_000,
          linkedTask: { repo, number: 301, kind: 'issue', title: 'Task A approval on shared thread', state: 'open' },
          inboxStatus: '',
          inboxId: null,
          inboxError: '',
          attachments: [],
        },
      ],
      '1700.303': [
        {
          subscription_id: 'sub:acme__app:control',
          provider: 'slack',
          channel_id: 'C_CTRL',
          message_id: '1700.303',
          thread_id: '1700.303',
          sender_id: 'B_BOT',
          sender_name: 'CtrlBot',
          bot_id: 'B_BOT',
          is_bot: true,
          isSelfBot: true,
          direction: 'outbound',
          text: 'Isolated thread message for #303 only.',
          created_at_ms: now - 10 * 60_000,
          replyCount: 0,
          latestReplyAtMs: 0,
          linkedTask: { repo, number: 303, kind: 'issue', title: 'Task C isolated thread', state: 'open' },
          inboxStatus: '',
          inboxId: null,
          inboxError: '',
          attachments: [],
        },
      ],
    };

    const readTaskCalls = [];
    const listMessageCalls = [];

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        return { content: [{ type: 'text', text: JSON.stringify(buildState()) }] };
      }
      if (name === 'ui_channel_action' && args?.action === 'ui_channel_list_messages') {
        listMessageCalls.push(args.params);
        const tid = args?.params?.threadId || '';
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                messages: threadMessages[tid] || [],
                knownUsers: [],
              }),
            },
          ],
        };
      }
      if (name === 'ui_action' && args?.action === 'ui_read_task') {
        readTaskCalls.push(args.params);
        const t = currentTasks.find((item) => item.number === args.params?.number) || currentTasks[0];
        return { content: [{ type: 'text', text: JSON.stringify({ task: t, events: [], logs: [] }) }] };
      }
      return { content: [{ type: 'text', text: '{}' }] };
    };

    const mounted = ui.__mount(
      () => wrapProviders(ui, ui.createElement(ui.App, null)),
      {}
    );

    const openInbox = () => {
      const btn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('待办 3')
      )[0];
      assert.ok(btn, '待办 3 button should exist');
      mounted.clickElement(btn);
      const sheet = mounted.findAll(
        (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('老板待办收件箱')
      )[0];
      assert.ok(sheet, 'BossInboxSheet should open');
      return sheet;
    };

    const closeAllSheets = () => {
      for (const btn of mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭')) {
        mounted.clickElement(btn);
      }
    };

    try {
      await mounted.settle(30);

      // 1. Verify BossInboxSheet marks shared thread (#301 & #302) and keeps #303 clean
      const inboxSheet = openInbox();
      const todoRows = mounted.findAll(
        (el) => el.props?.role === 'button',
        inboxSheet
      );
      const row301 = todoRows.find((el) => mounted.textOf(el).includes('Task A approval on shared thread'));
      const row302 = todoRows.find((el) => mounted.textOf(el).includes('Task B blocked on shared thread'));
      const row303 = todoRows.find((el) => mounted.textOf(el).includes('Task C isolated thread'));
      assert.ok(row301 && row302 && row303, 'All 3 todo rows should render');

      const text301 = mounted.textOf(row301);
      const text302 = mounted.textOf(row302);
      const text303 = mounted.textOf(row303);

      assert.ok(text301.includes('需人工审批'), '#301 must keep approval status');
      assert.ok(text301.includes('共享线程'), '#301 must display shared-thread badge');
      assert.ok(text301.includes('同线程含 #302'), '#301 must reference peer #302');
      assert.ok(text301.includes('查看 #301'), '#301 must expose direct task detail button');

      assert.ok(text302.includes('阻塞'), '#302 must keep blocked status');
      assert.ok(text302.includes('共享线程'), '#302 must display shared-thread badge');
      assert.ok(text302.includes('同线程含 #301'), '#302 must reference peer #301');
      assert.ok(text302.includes('查看 #302'), '#302 must expose direct task detail button');

      assert.equal(text303.includes('共享线程'), false, '#303 isolated thread must NOT show shared-thread badge');
      assert.equal(text303.includes('查看 #303'), false, '#303 isolated thread must NOT add redundant task button');

      // 2. Clicking 查看 #302 inside BossInboxSheet opens TaskSheet for #302 directly
      const directBtn302 = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '查看 #302',
        row302
      )[0];
      assert.ok(directBtn302, '查看 #302 button should exist');
      mounted.clickElement(directBtn302);
      await mounted.settle(20);
      assert.equal(readTaskCalls.at(-1)?.number, 302, '查看 #302 must open TaskSheet for #302');
      assert.equal(listMessageCalls.length, 0, '查看 #302 must not load ChannelThreadSheet');
      closeAllSheets();

      // 3. Open #302 thread -> header #N button AND context bar must show #302 (not #301 from linkedTask!)
      openInbox();
      const row302Again = mounted.findAll(
        (el) => el.props?.role === 'button' && mounted.textOf(el).includes('Task B blocked on shared thread')
      )[0];
      const openThread302Btn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('打开 Thread'),
        row302Again
      )[0];
      assert.ok(openThread302Btn);
      mounted.clickElement(openThread302Btn);
      await mounted.settle(30);

      const threadSheet302 = mounted.findAll(
        (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论')
      )[0];
      assert.ok(threadSheet302, 'ChannelThreadSheet should open for #302');
      const sheetText302 = mounted.textOf(threadSheet302);
      assert.ok(sheetText302.includes('Shared thread root anchored to #301 and #302.'), 'Should load shared thread 1700.300');
      const contextBar302 = mounted.findAll(
        (el) =>
          el.tag === 'div' &&
          el.props?.['data-slot'] === 'thread-task-context',
        threadSheet302
      )[0];
      assert.ok(contextBar302, 'Context bar should render');
      assert.ok(mounted.textOf(contextBar302).includes('#302'), 'Context bar must show #302');
      assert.ok(mounted.textOf(contextBar302).includes('Task B blocked on shared thread'), 'Context bar must show #302 title');
      assert.equal(mounted.textOf(contextBar302).includes('Task A approval on shared thread'), false, 'Context bar must not leak #301 title');

      assert.equal(
        mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '#302', threadSheet302).length,
        0,
        'Duplicate top-right header #302 button must be removed'
      );
      assert.equal(
        mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '#301', threadSheet302).length,
        0,
        'Duplicate top-right header #301 button must be removed'
      );
      const jump302Btns = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 #302 详情',
        threadSheet302
      );
      assert.equal(jump302Btns.length, 1, 'ChannelThreadSheet must have exactly 1 task detail entry for #302');
      assert.equal(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 #301 详情', threadSheet302).length,
        0,
        'Must not expose #301 detail entry when #302 taskContext is active'
      );

      mounted.clickElement(jump302Btns[0]);
      await mounted.settle(20);
      assert.equal(readTaskCalls.at(-1)?.number, 302, 'Clicking context bar 查看 must open Task #302');
      closeAllSheets();

      // 4. Open #301 on the same shared thread -> context bar shows #301
      openInbox();
      const row301Again = mounted.findAll(
        (el) => el.props?.role === 'button' && mounted.textOf(el).includes('Task A approval on shared thread')
      )[0];
      mounted.clickElement(row301Again);
      await mounted.settle(30);

      const threadSheet301 = mounted.findAll(
        (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论')
      )[0];
      assert.ok(threadSheet301);
      assert.ok(mounted.textOf(threadSheet301).includes('Task A approval on shared thread'));
      const jump301 = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 #301 详情',
        threadSheet301
      )[0];
      assert.ok(jump301, 'Context bar must display #301 detail entry when #301 is selected');
      mounted.clickElement(jump301);
      await mounted.settle(20);
      assert.equal(readTaskCalls.at(-1)?.number, 301, 'Clicking context bar #301 entry must open Task #301');
      closeAllSheets();

      // 5. Alternate between distinct threads (#303 -> #302 -> #303) to verify useMessageHistory & taskContext isolation
      openInbox();
      mounted.clickElement(
        mounted.findAll(
          (el) => el.props?.role === 'button' && mounted.textOf(el).includes('Task C isolated thread')
        )[0]
      );
      await mounted.settle(30);

      const sheet303First = mounted.findAll(
        (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论')
      )[0];
      const textSheet303First = mounted.textOf(sheet303First);
      assert.ok(textSheet303First.includes('Isolated thread message for #303 only.'));
      assert.equal(textSheet303First.includes('Shared thread root anchored to #301 and #302.'), false);
      assert.ok(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 #303 详情', sheet303First)[0]
      );
      closeAllSheets();

      openInbox();
      mounted.clickElement(
        mounted.findAll(
          (el) => el.props?.role === 'button' && mounted.textOf(el).includes('Task B blocked on shared thread')
        )[0]
      );
      await mounted.settle(30);

      const sheet302Second = mounted.findAll(
        (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论')
      )[0];
      const textSheet302Second = mounted.textOf(sheet302Second);
      assert.ok(textSheet302Second.includes('Shared thread root anchored to #301 and #302.'));
      assert.equal(textSheet302Second.includes('Isolated thread message for #303 only.'), false);
      assert.ok(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 #302 详情', sheet302Second)[0]
      );
      closeAllSheets();

      openInbox();
      mounted.clickElement(
        mounted.findAll(
          (el) => el.props?.role === 'button' && mounted.textOf(el).includes('Task C isolated thread')
        )[0]
      );
      await mounted.settle(30);

      const sheet303Second = mounted.findAll(
        (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论')
      )[0];
      const textSheet303Second = mounted.textOf(sheet303Second);
      assert.ok(textSheet303Second.includes('Isolated thread message for #303 only.'));
      assert.equal(textSheet303Second.includes('Shared thread root anchored to #301 and #302.'), false);
      assert.ok(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 #303 详情', sheet303Second)[0]
      );
    } finally {
      mounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('ChannelThreadSheet: single context bar entry prioritizes taskContext and falls back to linkedTask only when taskContext.number is absent', async () => {
  const env = makeTempEnv('gtd-thread-sheet-jump-');
  const mockEnv = setupMockBrowserEnv();
  try {
    const ui = await loadBossUiHarness(env.dir);
    const openedTasks = [];
    const callUiTool = async (name) => {
      if (name === 'ui_channel_list_messages') {
        return {
          messages: [
            {
              subscription_id: 'sub:acme__app:control',
              provider: 'slack',
              channel_id: 'C_CTRL',
              message_id: '1700.500',
              thread_id: '1700.500',
              sender_id: 'B_BOT',
              sender_name: 'CtrlBot',
              bot_id: 'B_BOT',
              is_bot: true,
              isSelfBot: true,
              direction: 'outbound',
              text: 'Message linked to #501',
              created_at_ms: 1000,
              replyCount: 0,
              latestReplyAtMs: 0,
              linkedTask: { repo: 'acme/other', number: 501, kind: 'issue', title: 'Other Task', state: 'open' },
              inboxStatus: '',
              inboxId: null,
              inboxError: '',
              attachments: [],
            },
          ],
          hasMore: false,
          knownUsers: [],
        };
      }
      return {};
    };

    // Case A: taskContext.number is set -> header #N uses taskContext (not linkedTask #501 / acme/other)
    const mountedA = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelThreadSheet, props)),
      {
        open: true,
        onOpenChange: () => {},
        subscriptionId: 'sub:acme__app:control',
        channelId: 'C_CTRL',
        channelName: 'ctrl-app',
        threadId: '1700.500',
        repo: 'acme/app',
        knownUsers: [],
        taskContext: {
          repo: 'acme/app',
          number: 502,
          kind: 'issue',
          title: 'Context Task 502',
          category: 'blocked',
          statusLabel: '阻塞',
        },
        previews: {},
        onLoadAttachment: () => {},
        onPreviewImage: () => {},
        onEnsurePreviews: () => {},
        onOpenTask: (r, num) => openedTasks.push({ r, num }),
        callUiTool,
      }
    );
    try {
      await mountedA.settle(20);
      assert.equal(
        mountedA.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭').length,
        1,
        'ChannelThreadSheet must render exactly 1 close button'
      );
      assert.equal(
        mountedA.textOf().includes('在 Slack 打开'),
        false,
        'ChannelThreadSheet must not render 在 Slack 打开 text button'
      );
      assert.equal(
        mountedA.findAll((el) => el.tag === 'button' && mountedA.textOf(el).trim() === '#502').length,
        0,
        'Header must not render duplicate #502 button'
      );
      const btn502 = mountedA.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 #502 详情'
      );
      assert.equal(btn502.length, 1, 'Context bar should render exactly 1 查看 button for #502 from taskContext');
      assert.equal(
        mountedA.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 #501 详情').length,
        0,
        'Context bar must not render #501 when taskContext.number is present'
      );
      mountedA.clickElement(btn502[0]);
      assert.deepEqual(openedTasks.at(-1), { r: 'acme/app', num: 502 });
    } finally {
      mountedA.unmount();
    }

    // Case B: taskContext has no number (delivery todo) -> falls back to linkedTask #501
    const mountedB = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelThreadSheet, props)),
      {
        open: true,
        onOpenChange: () => {},
        subscriptionId: 'sub:acme__app:control',
        channelId: 'C_CTRL',
        channelName: 'ctrl-app',
        threadId: '1700.500',
        repo: 'acme/app',
        knownUsers: [],
        taskContext: {
          repo: 'acme/app',
          title: 'Delivery exception without number',
          category: 'delivery',
          statusLabel: '投递异常',
        },
        previews: {},
        onLoadAttachment: () => {},
        onPreviewImage: () => {},
        onEnsurePreviews: () => {},
        onOpenTask: (r, num) => openedTasks.push({ r, num }),
        callUiTool,
      }
    );
    try {
      await mountedB.settle(20);
      assert.equal(
        mountedB.findAll((el) => el.tag === 'button' && mountedB.textOf(el).trim() === '#501').length,
        0,
        'Header must not render duplicate #501 button'
      );
      const btn501 = mountedB.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 #501 详情'
      );
      assert.equal(btn501.length, 1, 'Context bar should fall back to linkedTask #501 when taskContext.number is absent');
      mountedB.clickElement(btn501[0]);
      assert.deepEqual(openedTasks.at(-1), { r: 'acme/other', num: 501 });
    } finally {
      mountedB.unmount();
    }

    // Case C: no taskContext at all, but linkedTask #501 exists -> single context bar renders
    const mountedC = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelThreadSheet, props)),
      {
        open: true,
        onOpenChange: () => {},
        subscriptionId: 'sub:acme__app:control',
        channelId: 'C_CTRL',
        channelName: 'ctrl-app',
        threadId: '1700.500',
        repo: 'acme/app',
        knownUsers: [],
        previews: {},
        onLoadAttachment: () => {},
        onPreviewImage: () => {},
        onEnsurePreviews: () => {},
        onOpenTask: (r, num) => openedTasks.push({ r, num }),
        callUiTool,
      }
    );
    try {
      await mountedC.settle(20);
      const contextBars = mountedC.findAll((el) => el.props?.['data-slot'] === 'thread-task-context');
      assert.equal(contextBars.length, 1, 'Must render single context bar when linkedTask exists without taskContext');
      assert.ok(mountedC.textOf(contextBars[0]).includes('#501'));
      const btn501C = mountedC.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 #501 详情'
      );
      assert.equal(btn501C.length, 1);
      mountedC.clickElement(btn501C[0]);
      assert.deepEqual(openedTasks.at(-1), { r: 'acme/other', num: 501 });
    } finally {
      mountedC.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('TodoDetailNav: stepper states, tooltip previews, single-item hiding, and dismissed fadeout navigation', async () => {
  const env = makeTempEnv('gtd-todo-nav-unit-');
  const mockEnv = setupMockBrowserEnv();
  try {
    const ui = await loadBossUiHarness(env.dir);

    const makeNavTodo = (id, title, number) => ({
      id,
      repo: 'acme/app',
      category: number ? 'approval' : 'delivery',
      categoryRank: number ? 0 : 2,
      sourceKinds: [number ? 'human-gate' : 'delivery'],
      priority: number ? 'P1' : '',
      priorityRank: number ? 1 : 99,
      ...(number !== undefined ? { number } : {}),
      title,
      reason: '需处理',
      waitingSinceMs: 1000,
      thread: {
        subscriptionId: 'sub:acme__app:control',
        provider: 'slack',
        channelId: 'C_CTRL',
        channelName: 'ctrl-app',
        threadId: `1700.${id}`,
      },
      subscriptionId: 'sub:acme__app:control',
      channelId: 'C_CTRL',
    });

    const todos = [
      makeNavTodo('t1', 'First approval task', 101),
      makeNavTodo('t2', 'Delivery thread without number'),
      makeNavTodo('t3', 'Last blocked task', 103),
    ];

    const collectTooltipTexts = (node, out = []) => {
      if (!node || typeof node === 'string' || typeof node === 'number') return out;
      if (Array.isArray(node)) {
        for (const c of node) collectTooltipTexts(c, out);
        return out;
      }
      if (node.props?.children !== undefined) {
        if (typeof node.props.children === 'string') {
          out.push(node.props.children);
        }
        collectTooltipTexts(node.props.children, out);
      }
      return out;
    };

    // 1. First item (1/3): prev disabled, next enabled, tooltip previews #N or title
    const selected = [];
    let backCount = 0;
    const mounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.TodoDetailNav, props)),
      {
        todos,
        currentTodoId: 't1',
        onBackToList: () => {
          backCount += 1;
        },
        onSelectTodo: (t) => selected.push(t.id),
      }
    );

    try {
      const backBtn = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('待办列表'))[0];
      assert.ok(backBtn, 'Back to list button must render');
      mounted.clickElement(backBtn);
      assert.equal(backCount, 1);

      assert.ok(mounted.textOf().includes('1/3'), 'Should show 1/3 position');
      const prevBtn = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '上一条待办')[0];
      const nextBtn = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '下一条待办')[0];
      assert.equal(Boolean(prevBtn.props?.disabled), true, 'First item must disable prev button');
      assert.equal(Boolean(nextBtn.props?.disabled), false, 'First item must enable next button');
      mounted.clickElement(nextBtn);
      assert.equal(selected.at(-1), 't2');

      const tipsAt1 = collectTooltipTexts(
        ui.TodoDetailNav({
          todos,
          currentTodoId: 't1',
          onBackToList: () => {},
          onSelectTodo: () => {},
        })
      );
      assert.ok(
        tipsAt1.some((t) => String(t).includes('Delivery thread without number')),
        'Next tooltip without number must preview title only'
      );

      // 2. Middle item (2/3): both enabled, prev tooltip previews #101, next tooltip previews #103
      mounted.update({
        todos,
        currentTodoId: 't2',
        onBackToList: () => {},
        onSelectTodo: (t) => selected.push(t.id),
      });
      assert.ok(mounted.textOf().includes('2/3'), 'Should show 2/3 position');
      const prevAt2 = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '上一条待办')[0];
      const nextAt2 = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '下一条待办')[0];
      assert.equal(Boolean(prevAt2.props?.disabled), false);
      assert.equal(Boolean(nextAt2.props?.disabled), false);

      const tipsAt2 = collectTooltipTexts(
        ui.TodoDetailNav({
          todos,
          currentTodoId: 't2',
          onBackToList: () => {},
          onSelectTodo: () => {},
        })
      );
      assert.ok(tipsAt2.some((t) => String(t).includes('#101 First approval task')));
      assert.ok(tipsAt2.some((t) => String(t).includes('#103 Last blocked task')));

      // 3. Last item (3/3): prev enabled, next disabled (no wrap-around)
      mounted.update({
        todos,
        currentTodoId: 't3',
        onBackToList: () => {},
        onSelectTodo: (t) => selected.push(t.id),
      });
      assert.ok(mounted.textOf().includes('3/3'), 'Should show 3/3 position');
      const prevAt3 = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '上一条待办')[0];
      const nextAt3 = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '下一条待办')[0];
      assert.equal(Boolean(prevAt3.props?.disabled), false);
      assert.equal(Boolean(nextAt3.props?.disabled), true, 'Last item must disable next button');

      // 4. Single item: hides stepper, keeps back button
      mounted.update({
        todos: [todos[0]],
        currentTodoId: 't1',
        onBackToList: () => {},
        onSelectTodo: (t) => selected.push(t.id),
      });
      assert.ok(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('待办列表')).length === 1);
      assert.equal(mounted.findAll((el) => el.props?.['aria-label'] === '上一条待办').length, 0);
      assert.equal(mounted.findAll((el) => el.props?.['aria-label'] === '下一条待办').length, 0);

      // 5. Dismissed (currentIndex === -1) with remaining items -> shows 已处理 | 剩余 2 项 + clickable next
      mounted.update({
        todos: [todos[1], todos[2]],
        currentTodoId: 't1',
        onBackToList: () => {},
        onSelectTodo: (t) => selected.push(t.id),
      });
      assert.ok(mounted.textOf().includes('已处理 | 剩余 2 项'));
      const dismissedNextBtn = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '下一条待办'
      )[0];
      assert.ok(dismissedNextBtn);
      assert.equal(Boolean(dismissedNextBtn.props?.disabled), false);
      mounted.clickElement(dismissedNextBtn);
      assert.equal(selected.at(-1), 't2', 'Dismissed next button must jump to remaining first item');

      // 6. Dismissed with 0 remaining items -> hides stepper, shows 已全部处理 + back button
      mounted.update({
        todos: [],
        currentTodoId: 't1',
        onBackToList: () => {},
        onSelectTodo: (t) => selected.push(t.id),
      });
      assert.ok(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('待办列表')).length === 1);
      assert.ok(mounted.textOf().includes('已全部处理'));
      assert.equal(mounted.findAll((el) => el.props?.['aria-label'] === '下一条待办').length, 0);

      // 7. Inline variant: compact icon back button with aria-label="返回待办列表", preserves stepper and fadeout
      mounted.update({
        todos,
        currentTodoId: 't1',
        variant: 'inline',
        onBackToList: () => {
          backCount += 1;
        },
        onSelectTodo: (t) => selected.push(t.id),
      });
      const inlineBackBtn = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '返回待办列表'
      )[0];
      assert.ok(inlineBackBtn, 'Inline variant must keep aria-label="返回待办列表"');
      assert.equal(mounted.textOf().includes('待办列表'), false, 'Inline variant must use compact icon instead of 待办列表 text');
      assert.ok(mounted.textOf().includes('1/3'), 'Inline variant preserves 1/3 counter');
      mounted.clickElement(inlineBackBtn);
      assert.equal(backCount, 2);

      mounted.update({
        todos: [todos[1], todos[2]],
        currentTodoId: 't1',
        variant: 'inline',
        onBackToList: () => {},
        onSelectTodo: (t) => selected.push(t.id),
      });
      assert.ok(mounted.textOf().includes('已处理 | 剩余 2 项'));
      const inlineDismissedNext = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '下一条待办'
      )[0];
      assert.ok(inlineDismissedNext);
      mounted.clickElement(inlineDismissedNext);
      assert.equal(selected.at(-1), 't2');
    } finally {
      mounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('App + BossInboxSheet + ChannelThreadSheet + TaskSheet: TodoDetailNav back-to-inbox, cross-sheet prev/next switching, pure delivery exclusion, fadeout jump, and non-todo entry hiding', async () => {
  const env = makeTempEnv('gtd-todo-nav-e2e-');
  const mockEnv = setupMockBrowserEnv();
  try {
    const ui = await loadBossUiHarness(env.dir);
    const repo = 'acme/app';
    const subs = makeFactorySubs(repo);

    let currentTasks = [
      makeTask(repo, 401, {
        title: 'First approval thread',
        stage: 'stage:human-gate',
        priority: 'P0',
        priority_rank: 0,
        humanGateEnteredAt: 1000,
        lastHumanReplyAt: 0,
        updated_at_ms: 1000,
      }),
      makeTask(repo, 402, {
        title: 'Second blocked no thread',
        stage: 'stage:blocked',
        priority: 'P1',
        priority_rank: 1,
        updated_at_ms: 2000,
      }),
      makeTask(repo, 403, {
        title: 'Third blocked thread',
        stage: 'stage:blocked',
        priority: 'P2',
        priority_rank: 2,
        updated_at_ms: 3000,
      }),
      makeTask(repo, 404, {
        title: 'Normal work task',
        stage: 'stage:work',
        priority: 'P2',
        priority_rank: 2,
        updated_at_ms: 4000,
      }),
    ];

    let currentInboxItems = [
      {
        id: 9001,
        subscription_id: `sub:${repo.replace('/', '__')}:control`,
        provider: 'slack',
        channel_id: 'C_CTRL',
        message_id: '1700.9001',
        thread_id: '',
        sender_id: 'U_BOSS',
        sender_name: 'Boss',
        text_preview: 'Pure delivery exception without thread',
        status: 'failed',
        last_error: 'socket timeout',
        created_at: 5000,
        updated_at: 5000,
      },
    ];

    const taskThreads = [
      {
        repo,
        number: 401,
        subscription_id: `sub:${repo.replace('/', '__')}:control`,
        provider: 'slack',
        channel_id: 'C_CTRL',
        thread_id: '1700.401',
      },
      {
        repo,
        number: 403,
        subscription_id: `sub:${repo.replace('/', '__')}:control`,
        provider: 'slack',
        channel_id: 'C_CTRL',
        thread_id: '1700.403',
      },
    ];

    const threadMessages = {
      '1700.401': [
        {
          subscription_id: `sub:${repo.replace('/', '__')}:control`,
          provider: 'slack',
          channel_id: 'C_CTRL',
          message_id: '1700.401',
          thread_id: '1700.401',
          sender_id: 'B_BOT',
          sender_name: 'CtrlBot',
          bot_id: 'B_BOT',
          is_bot: true,
          isSelfBot: true,
          direction: 'outbound',
          text: 'Thread message for #401 only.',
          created_at_ms: 1000,
          replyCount: 0,
          latestReplyAtMs: 0,
          linkedTask: { repo, number: 401, kind: 'issue', title: 'First approval thread', state: 'open' },
          inboxStatus: '',
          inboxId: null,
          inboxError: '',
          attachments: [],
        },
      ],
      '1700.403': [
        {
          subscription_id: `sub:${repo.replace('/', '__')}:control`,
          provider: 'slack',
          channel_id: 'C_CTRL',
          message_id: '1700.403',
          thread_id: '1700.403',
          sender_id: 'B_BOT',
          sender_name: 'CtrlBot',
          bot_id: 'B_BOT',
          is_bot: true,
          isSelfBot: true,
          direction: 'outbound',
          text: 'Thread message for #403 only.',
          created_at_ms: 3000,
          replyCount: 0,
          latestReplyAtMs: 0,
          linkedTask: { repo, number: 403, kind: 'issue', title: 'Third blocked thread', state: 'open' },
          inboxStatus: '',
          inboxId: null,
          inboxError: '',
          attachments: [],
        },
      ],
    };

    const channelFeedMessages = [
      {
        subscription_id: `sub:${repo.replace('/', '__')}:control`,
        provider: 'slack',
        channel_id: 'C_CTRL',
        message_id: '1700.499',
        thread_id: '1700.499',
        sender_id: 'U_BOSS',
        sender_name: 'Boss',
        bot_id: '',
        is_bot: false,
        isSelfBot: false,
        direction: 'inbound',
        text: 'General channel discussion',
        created_at_ms: 4990,
        replyCount: 1,
        latestReplyAtMs: 4995,
        linkedTask: null,
        inboxStatus: '',
        inboxId: null,
        inboxError: '',
        attachments: [],
      },
    ];

    const now = Date.now();
    const buildState = () => ({
      version: '1.0.0',
      currentConversationId: 'conv-ctrl',
      sessionRepo: repo,
      workspaceContext: { repo, localPath: '/tmp/acme-app', hasFactoryConfig: false, factoryConfigPath: '' },
      conversationTitles: { 'conv-ctrl': 'Control' },
      auth: { ok: true, login: 'alice', error: '' },
      githubAccountsAuth: {},
      identityMismatches: {},
      config: {
        version: 3,
        dispatchEnabled: true,
        pollIntervalSec: 10,
        channelPollIntervalSec: 3,
        defaultModel: 'inherit',
        defaultFallbackModels: ['flash'],
        notifyDesktop: false,
        defaultOccupancyTtlMin: 30,
        githubAccounts: [],
        repos: [
          {
            id: `repo:${repo}`,
            repo,
            alias: 'app',
            localPath: '/tmp/acme-app',
            enabled: true,
            factoryConfigPath: '',
            allowSelfWakeMarkers: true,
          },
        ],
        subscriptions: subs,
        channelAccounts: [
          {
            id: 'acct-1',
            provider: 'slack',
            label: 'CtrlBot',
            workspaceId: 'T_1',
            workspaceName: 'Acme',
            accountId: 'U_BOT',
            botId: 'B_BOT',
            accountName: 'CtrlBot',
            scopes: ['channels:history', 'chat:write'],
            tokenMask: 'xoxb-***',
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
      },
      tasks: currentTasks,
      occupancies: [],
      dispatchLogs: [],
      syncStates: { [repo]: { repo, last_poll_at: now, last_error: '' } },
      sidecar: { running: true, status: 'running', lastTickAt: now, lastError: '', updatedAt: now, stale: false },
      toolchain: {
        gh: { bin: 'gh', found: true },
        git: { bin: 'git', found: true },
        agentapi: { bin: 'agentapi', found: true },
      },
      channelProviders: [{ id: 'slack', label: 'Slack', configured: true }],
      channelAccountAvatars: {},
      channelScopeGaps: {},
      channelUserAuth: { slack: {} },
      channelOAuthStatus: null,
      channelCursors: [],
      channelRuntimeStatus: {},
      channelInboxSummary: { pendingCount: 0, waitingTargetCount: 0, failedCount: 1, items: currentInboxItems },
      channelPreview: {
        repo,
        subscriptionId: `sub:${repo.replace('/', '__')}:control`,
        accountId: 'acct-1',
        channelId: 'C_CTRL',
        sender: 'CtrlBot',
        text: 'Latest channel message',
        isReply: false,
        createdAtMs: now - 60_000,
      },
      taskChannelThreads: taskThreads,
    });

    const readTaskCalls = [];
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        return { content: [{ type: 'text', text: JSON.stringify(buildState()) }] };
      }
      if (name === 'ui_channel_action' && args?.action === 'ui_channel_list_messages') {
        const tid = args?.params?.threadId || '';
        const messages = tid ? threadMessages[tid] || [] : channelFeedMessages;
        return {
          content: [{ type: 'text', text: JSON.stringify({ messages, knownUsers: [] }) }],
        };
      }
      if (name === 'ui_action' && args?.action === 'ui_read_task') {
        readTaskCalls.push(args.params);
        const t = currentTasks.find((item) => item.number === args.params?.number) || currentTasks[0];
        return { content: [{ type: 'text', text: JSON.stringify({ task: t, events: [], logs: [] }) }] };
      }
      return { content: [{ type: 'text', text: '{}' }] };
    };

    const mounted = ui.__mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {});

    const findSheetsWithText = (needle) =>
      mounted.findAll(
        (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes(needle)
      );
    const findTodoNav = (container) =>
      mounted.findAll((el) => el.props?.['data-slot'] === 'todo-detail-nav', container);

    try {
      await mounted.settle(30);

      // 1. Open #401 from BossDesk -> ChannelThreadSheet opens with TodoDetailNav 1/3 (pure delivery 9001 excluded!)
      const topBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('#401 First approval thread')
      )[0];
      assert.ok(topBtn);
      mounted.clickElement(topBtn);
      await mounted.settle(30);

      const sheet401 = findSheetsWithText('线程讨论')[0];
      assert.ok(sheet401, 'ChannelThreadSheet must open for #401');
      assert.ok(mounted.textOf(sheet401).includes('Thread message for #401 only.'));
      assert.equal(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭', sheet401).length,
        1,
        'Todo ChannelThreadSheet must render exactly 1 close button'
      );
      assert.equal(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '在 Slack 中打开此线程', sheet401).length,
        1,
        'Todo ChannelThreadSheet must render ExternalLink icon button'
      );
      assert.equal(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '同步 Slack 线程', sheet401).length,
        1,
        'Todo ChannelThreadSheet must render RefreshCw icon button'
      );
      assert.equal(mounted.textOf(sheet401).includes('在 Slack 打开'), false);
      const nav401 = findTodoNav(sheet401)[0];
      assert.ok(nav401, 'TodoDetailNav must render in ChannelThreadSheet');
      assert.ok(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '返回待办列表', nav401).length === 1
      );
      assert.ok(mounted.textOf(nav401).includes('1/3'), 'Pure delivery 9001 must not inflate count beyond 3');

      const prev401 = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '上一条待办', nav401)[0];
      const next401 = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '下一条待办', nav401)[0];
      assert.equal(Boolean(prev401.props?.disabled), true);
      assert.equal(Boolean(next401.props?.disabled), false);

      // Click next -> closes ChannelThreadSheet, opens TaskSheet for #402 (2/3)
      mounted.clickElement(next401);
      await mounted.settle(30);
      assert.equal(findSheetsWithText('线程讨论').length, 0, 'ChannelThreadSheet must close when switching to TaskSheet todo');
      const taskSheet402 = findSheetsWithText('Second blocked no thread')[0];
      assert.ok(taskSheet402, 'TaskSheet must open for #402');
      assert.equal(readTaskCalls.at(-1)?.number, 402);

      const nav402 = findTodoNav(taskSheet402)[0];
      assert.ok(nav402, 'TodoDetailNav must render in TaskSheet');
      assert.equal(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭', taskSheet402).length,
        1,
        'Todo TaskSheet must render exactly 1 close button'
      );
      assert.equal(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '刷新任务详情', taskSheet402).length,
        1
      );
      assert.equal(
        mounted.findAll((el) => el.tag === 'a' && el.props?.['aria-label'] === '在 GitHub 打开', taskSheet402).length,
        1
      );
      assert.ok(mounted.textOf(nav402).includes('2/3'));
      const prev402 = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '上一条待办', nav402)[0];
      const next402 = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '下一条待办', nav402)[0];
      assert.equal(Boolean(prev402.props?.disabled), false);
      assert.equal(Boolean(next402.props?.disabled), false);

      // Click next -> closes TaskSheet, opens ChannelThreadSheet for #403 (3/3), no #401 leakage
      mounted.clickElement(next402);
      await mounted.settle(30);
      assert.equal(findSheetsWithText('Second blocked no thread').length, 0, 'TaskSheet must close when switching to ChannelThreadSheet');
      const sheet403 = findSheetsWithText('线程讨论')[0];
      assert.ok(sheet403, 'ChannelThreadSheet must open for #403');
      const text403 = mounted.textOf(sheet403);
      assert.ok(text403.includes('Thread message for #403 only.'));
      assert.equal(text403.includes('Thread message for #401 only.'), false);

      const nav403 = findTodoNav(sheet403)[0];
      assert.ok(mounted.textOf(nav403).includes('3/3'));
      const prev403 = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '上一条待办', nav403)[0];
      const next403 = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '下一条待办', nav403)[0];
      assert.equal(Boolean(prev403.props?.disabled), false);
      assert.equal(Boolean(next403.props?.disabled), true, 'Last todo must disable next button');

      // Click prev twice: #403 -> #402 -> #401
      mounted.clickElement(prev403);
      await mounted.settle(30);
      const backTo402 = findSheetsWithText('Second blocked no thread')[0];
      assert.ok(backTo402);
      mounted.clickElement(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '上一条待办', backTo402)[0]
      );
      await mounted.settle(30);
      const backTo401 = findSheetsWithText('线程讨论')[0];
      assert.ok(backTo401);
      assert.ok(mounted.textOf(backTo401).includes('Thread message for #401 only.'));

      // 2. From #401 ChannelThreadSheet click 查看 -> TaskSheet keeps TodoDetailNav!
      const viewDetailBtn = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 #401 详情',
        backTo401
      )[0];
      assert.ok(viewDetailBtn);
      mounted.clickElement(viewDetailBtn);
      await mounted.settle(30);
      const detail401Sheet = findSheetsWithText('First approval thread')[0];
      assert.ok(detail401Sheet);
      assert.equal(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 Slack 讨论', detail401Sheet).length,
        1,
        'Todo TaskSheet with anchored thread must render Slack icon button'
      );
      const detail401Nav = findTodoNav(detail401Sheet)[0];
      assert.ok(detail401Nav, 'Viewing task details from todo ChannelThreadSheet must preserve TodoDetailNav');
      assert.ok(mounted.textOf(detail401Nav).includes('1/3'));

      // Click ← (返回待办列表) -> closes TaskSheet and opens BossInboxSheet
      const backToListBtn = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '返回待办列表',
        detail401Nav
      )[0];
      mounted.clickElement(backToListBtn);
      await mounted.settle(20);
      assert.equal(findSheetsWithText('正文描述').length, 0, 'TaskSheet must close on back-to-list');
      const inboxSheet = findSheetsWithText('老板待办收件箱')[0];
      assert.ok(inboxSheet, 'Clicking 返回待办列表 must open BossInboxSheet');

      // 3. Re-open #401 from BossInboxSheet, then live-fadeout #401 -> shows 已处理 | 剩余 2 项 and jumps to #402
      const row401 = mounted.findAll(
        (el) => el.props?.role === 'button' && mounted.textOf(el).includes('First approval thread'),
        inboxSheet
      )[0];
      mounted.clickElement(row401);
      await mounted.settle(30);
      assert.ok(findSheetsWithText('线程讨论')[0]);

      currentTasks = currentTasks.map((t) =>
        t.number === 401 ? { ...t, lastHumanReplyAt: 2000 } : t
      );
      ui.__mockAppControl.lastApp.ontoolresult({
        content: [{ type: 'text', text: JSON.stringify(buildState()) }],
      });
      await mounted.settle(20);

      const fadedSheet401 = findSheetsWithText('线程讨论')[0];
      assert.ok(fadedSheet401, 'ChannelThreadSheet stays open on live fadeout');
      const fadedNav = findTodoNav(fadedSheet401)[0];
      assert.ok(mounted.textOf(fadedNav).includes('已处理 | 剩余 2 项'));
      const jumpNextBtn = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '下一条待办',
        fadedNav
      )[0];
      assert.ok(jumpNextBtn);
      mounted.clickElement(jumpNextBtn);
      await mounted.settle(30);

      // Jumped to #402 (now 1/2)
      const jumped402 = findSheetsWithText('Second blocked no thread')[0];
      assert.ok(jumped402, 'Dismissed next button must jump to remaining first item (#402)');
      assert.ok(mounted.textOf(findTodoNav(jumped402)[0]).includes('1/2'));

      // 4. Resolve #402 as well -> only 1 navigable todo (#403) left + pure delivery 9001 -> open #403 shows NO stepper
      currentTasks = currentTasks.map((t) =>
        t.number === 402 ? { ...t, stage: 'stage:work', labels: ['stage:work', 'P1'] } : t
      );
      ui.__mockAppControl.lastApp.ontoolresult({
        content: [{ type: 'text', text: JSON.stringify(buildState()) }],
      });
      await mounted.settle(20);

      const faded402Nav = findTodoNav(findSheetsWithText('Second blocked no thread')[0])[0];
      assert.ok(mounted.textOf(faded402Nav).includes('已处理 | 剩余 1 项'));
      mounted.clickElement(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '下一条待办', faded402Nav)[0]
      );
      await mounted.settle(30);

      const single403Sheet = findSheetsWithText('线程讨论')[0];
      assert.ok(single403Sheet);
      const single403Nav = findTodoNav(single403Sheet)[0];
      assert.ok(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '返回待办列表', single403Nav).length === 1
      );
      assert.equal(
        mounted.findAll((el) => el.props?.['aria-label'] === '上一条待办' || el.props?.['aria-label'] === '下一条待办', single403Nav).length,
        0,
        'Single navigable todo must not render stepper controls'
      );

      // Resolve #403 too -> shows 返回待办列表 + 已全部处理
      currentTasks = currentTasks.map((t) =>
        t.number === 403 ? { ...t, stage: 'stage:done', state: 'closed', labels: ['stage:done', 'P2'] } : t
      );
      ui.__mockAppControl.lastApp.ontoolresult({
        content: [{ type: 'text', text: JSON.stringify(buildState()) }],
      });
      await mounted.settle(20);
      const emptyFadeNav = findTodoNav(findSheetsWithText('线程讨论')[0])[0];
      assert.ok(mounted.textOf(emptyFadeNav).includes('已全部处理'));
      mounted.clickElement(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '返回待办列表', emptyFadeNav)[0]
      );
      await mounted.settle(20);
      const inboxAfterAll = findSheetsWithText('老板待办收件箱')[0];
      assert.ok(inboxAfterAll);
      for (const btn of mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭')) {
        mounted.clickElement(btn);
      }

      // 5. Non-todo entries (TasksView & ChannelMessagesView) must NOT render TodoDetailNav
      const stageListBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '阶段列表'
      )[0];
      assert.ok(stageListBtn, '阶段列表 button should exist');
      mounted.clickElement(stageListBtn);
      const taskRow404 = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('Normal work task')
      )[0];
      assert.ok(taskRow404, 'Normal task #404 should appear in TasksView');
      mounted.clickElement(taskRow404);
      await mounted.settle(20);
      const nonTodoTaskSheet = findSheetsWithText('Normal work task')[0];
      assert.ok(nonTodoTaskSheet);
      assert.equal(findTodoNav(nonTodoTaskSheet).length, 0, 'TaskSheet opened from board must hide TodoDetailNav');
      assert.equal(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭', nonTodoTaskSheet).length,
        1,
        'Non-todo TaskSheet must render exactly 1 close button'
      );
      for (const btn of mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭')) {
        mounted.clickElement(btn);
      }

      // Open 全部对话 (ChannelMessagesView) via compact MessageSquare icon button and open a thread -> must hide TodoDetailNav
      const channelBtn = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.value === 'messages'
      )[0];
      assert.ok(channelBtn, 'BossDesk MessageSquare channel button (value="messages") should exist');
      assert.equal(channelBtn.props?.['aria-label'], '打开全部对话');
      mounted.clickElement(channelBtn);
      await mounted.settle(30);
      const threadReplyBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('回复')
      )[0];
      assert.ok(threadReplyBtn, 'Channel message row should expose thread reply button');
      mounted.clickElement(threadReplyBtn);
      await mounted.settle(30);
      const channelThreadSheet = findSheetsWithText('线程讨论')[0];
      assert.ok(channelThreadSheet);
      assert.equal(findTodoNav(channelThreadSheet).length, 0, 'ChannelThreadSheet opened from 全部频道对话 must hide TodoDetailNav');
      assert.equal(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭', channelThreadSheet).length,
        1,
        'Non-todo ChannelThreadSheet must render exactly 1 close button'
      );
      assert.ok(mounted.textOf(channelThreadSheet).includes('0 回复'), 'Non-todo ChannelThreadSheet shows compact reply count');
    } finally {
      mounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('boss-todos.ts: epoch-based stage:blocked dismissal preserves co-existing blockers, 叫停, human-gate, missing epochs, and delivery', async () => {
  const env = makeTempEnv('gtd-boss-blocked-todos-');
  try {
    const ui = await loadBossUiHarness(env.dir);
    const { buildBossTodos, getBossTodoStatusLabel } = ui.BossTodosLib;
    const repo = 'acme/app';
    const subs = makeFactorySubs(repo);
    const T1 = 1_750_000_100_000;
    const T2 = 1_750_000_200_000;
    const T3 = 1_750_000_300_000;

    const tasks = [
      // #501: stage:blocked entered at T1, no reply yet -> stays in blocked
      makeTask(repo, 501, {
        stage: 'stage:blocked',
        labels: ['stage:blocked', 'P1'],
        priority: 'P1',
        priority_rank: 1,
        title: 'Blocked awaiting reply',
        blockedEnteredAt: T1,
        lastHumanReplyAt: 0,
      }),
      // #502: stage:blocked entered at T1, stale reply T0 < T1 -> stays in blocked
      makeTask(repo, 502, {
        stage: 'stage:blocked',
        labels: ['stage:blocked', 'P1'],
        priority: 'P1',
        priority_rank: 1,
        title: 'Blocked with stale reply',
        blockedEnteredAt: T1,
        lastHumanReplyAt: T1 - 10_000,
      }),
      // #503: stage:blocked entered at T1, replied at T2 > T1 -> dismissed!
      makeTask(repo, 503, {
        stage: 'stage:blocked',
        labels: ['stage:blocked', 'P0'],
        priority: 'P0',
        priority_rank: 0,
        title: 'Blocked acknowledged by human',
        blockedEnteredAt: T1,
        lastHumanReplyAt: T2,
      }),
      // #504: stage:blocked with blockedEnteredAt === 0 -> never falsely dismissed
      makeTask(repo, 504, {
        stage: 'stage:blocked',
        labels: ['stage:blocked', 'P2'],
        priority: 'P2',
        priority_rank: 2,
        title: 'Blocked missing epoch',
        blockedEnteredAt: 0,
        lastHumanReplyAt: T2,
      }),
      // #505: stage:blocked + 叫停, replied at T2 > T1 -> blocked label dismissed, 叫停 still keeps todo!
      makeTask(repo, 505, {
        stage: 'stage:blocked',
        labels: ['stage:blocked', '叫停', 'P1'],
        priority: 'P1',
        priority_rank: 1,
        title: 'Blocked and halted',
        blockedEnteredAt: T1,
        lastHumanReplyAt: T2,
      }),
      // #506: stage:blocked + cycle, replied at T2 > T1 -> blocked dismissed, stays as cycle!
      makeTask(repo, 506, {
        stage: 'stage:blocked',
        labels: ['stage:blocked', 'P2'],
        dependencyState: 'cycle',
        cyclePeers: [501],
        priority: 'P2',
        priority_rank: 2,
        title: 'Blocked and cyclic',
        blockedEnteredAt: T1,
        lastHumanReplyAt: T2,
      }),
      // #507: stage:blocked + stalled agentState, replied at T2 > T1 -> stays as stalled!
      makeTask(repo, 507, {
        stage: 'stage:blocked',
        labels: ['stage:blocked', 'P2'],
        priority: 'P2',
        priority_rank: 2,
        title: 'Blocked and stalled',
        blockedEnteredAt: T1,
        lastHumanReplyAt: T2,
      }),
      // #508: stage:blocked + identity-mismatch, replied at T2 > T1 -> stays as identity-mismatch!
      makeTask(repo, 508, {
        stage: 'stage:blocked',
        labels: ['stage:blocked', 'P2'],
        priority: 'P2',
        priority_rank: 2,
        title: 'Blocked and identity mismatch',
        blockedEnteredAt: T1,
        lastHumanReplyAt: T2,
      }),
      // #509: stage:blocked (dismissed at T2 > T1) + unreplied stage:human-gate (entered at T3 > T2) -> stays as approval!
      makeTask(repo, 509, {
        stage: 'stage:human-gate',
        labels: ['stage:human-gate', 'stage:blocked', 'P1'],
        priority: 'P1',
        priority_rank: 1,
        title: 'Blocked dismissed but human-gate pending',
        blockedEnteredAt: T1,
        humanGateEnteredAt: T3,
        lastHumanReplyAt: T2,
      }),
    ];

    const agentStates = [
      {
        subscriptionId: 'sub:acme__app:worker',
        repo,
        unit: 'Worker-A',
        name: 'Worker',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'stalled',
        busyCount: 1,
        idleCount: 0,
        readyCount: 0,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [
          {
            number: 507,
            kind: 'issue',
            title: 'Blocked and stalled',
            htmlUrl: `https://github.com/${repo}/issues/507`,
            stage: 'stage:blocked',
            priority: 'P2',
            slot: 'default',
            unit: 'Worker-A',
            acquiredAt: T1 - 60_000,
            expiresAt: T1 + 600_000,
            isStalled: true,
            liveness: 'stalled',
            inactiveSinceAt: T1 - 30_000,
            progress: { stepIndex: 3, totalSteps: 5, currentStage: 'stage:blocked', stageLabel: '阻塞', isBlocked: true, steps: [] },
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
    ];

    const identityMismatches = {
      [repo]: {
        'issue:508': {
          repo,
          number: 508,
          kind: 'issue',
          actionType: 'factory_lease',
          entityUid: 'issue:508',
          accountId: 'gh-a',
          expectedLogin: 'worker-bot',
          actualLogin: 'other-bot',
          dedupKey: 'mismatch:508',
          detectedAt: T1,
        },
      },
    };

    const channelInboxItems = [
      {
        id: 951,
        event_key: 'e951',
        subscription_id: 'sub:acme__app:control',
        provider: 'slack',
        channel_id: 'C_CTRL',
        message_id: '1700.951',
        thread_id: '1700.503',
        sender_id: 'U_BOSS',
        sender_name: 'Boss',
        text_preview: 'Keep blocked until upstream fix lands',
        matched_reason: 'thread',
        status: 'failed',
        retry_count: 3,
        max_retries: 3,
        next_retry_at: 0,
        last_error: 'delivery error',
        ack_reacted: false,
        created_at: T2 + 5_000,
        updated_at: T2 + 5_000,
      },
    ];

    const todos = buildBossTodos({
      repo,
      tasks,
      subscriptions: subs,
      agentStates,
      identityMismatches,
      channelInboxItems,
    });

    const byNum = new Map(todos.filter((t) => t.number).map((t) => [t.number, t]));
    assert.equal(byNum.get(501)?.category, 'blocked');
    assert.deepEqual(byNum.get(501)?.sourceKinds, ['blocked']);
    assert.equal(byNum.get(502)?.category, 'blocked');
    assert.equal(byNum.get(503), undefined, '#503 stage:blocked must dismiss when lastHumanReplyAt > blockedEnteredAt');
    assert.equal(byNum.get(504)?.category, 'blocked', '#504 with blockedEnteredAt === 0 must not dismiss');

    const halted = byNum.get(505);
    assert.ok(halted, '#505 must stay because of 叫停');
    assert.equal(halted?.category, 'blocked');
    assert.deepEqual(halted?.sourceKinds, ['blocked']);
    assert.ok(halted?.reason.includes('任务已叫停'));

    const cyclic = byNum.get(506);
    assert.ok(cyclic, '#506 must stay because of cycle');
    assert.deepEqual(cyclic?.sourceKinds, ['cycle']);
    assert.equal(getBossTodoStatusLabel(cyclic), '循环依赖');

    const stalled = byNum.get(507);
    assert.ok(stalled, '#507 must stay because of stalled');
    assert.deepEqual(stalled?.sourceKinds, ['stalled']);
    assert.equal(getBossTodoStatusLabel(stalled), '停滞待确认');

    const mismatch = byNum.get(508);
    assert.ok(mismatch, '#508 must stay because of identity-mismatch');
    assert.deepEqual(mismatch?.sourceKinds, ['identity-mismatch']);
    assert.equal(getBossTodoStatusLabel(mismatch), '串号告警');

    const gatePending = byNum.get(509);
    assert.ok(gatePending, '#509 must stay because stage:human-gate is unreplied');
    assert.equal(gatePending?.category, 'approval');
    assert.deepEqual(gatePending?.sourceKinds, ['human-gate']);
    assert.equal(getBossTodoStatusLabel(gatePending), '需人工审批');

    assert.ok(todos.some((t) => t.id === 'delivery:951'), 'Delivery failure must remain visible');
  } finally {
    env.cleanup();
  }
});

test('server buildUiState + buildBossTodos + App: stage:blocked per-round dismissal, shared-thread isolation, epoch/baseline re-entry, stage_rule guard, human-gate independence, and office/stage visibility', async () => {
  const env = makeTempEnv('gtd-boss-blocked-srv-');
  const uiEnv = makeTempEnv('gtd-boss-blocked-ui-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  const mockEnv = setupMockBrowserEnv();
  try {
    const ui = await loadBossUiHarness(uiEnv.dir);
    const { buildBossTodos } = ui.BossTodosLib;
    const { DispatchDb } = await import('../src/shared/db.mjs');
    const { createStateRuntime } = await import('../src/server/state.mjs');
    const { sendControlChannelMessage, setChannelSecret } = await import('../src/shared/channels/index.mjs');

    const db = new DispatchDb(path.join(env.dir, 'state.sqlite'));
    const secretsPath = path.join(env.dir, 'secrets.json');
    setChannelSecret('acct-1', { botToken: 'xoxb-mock-blocked-token', appId: 'A_TEST', teamId: 'T1' }, secretsPath);
    const repo = 'acme/app';
    const strictRepo = 'acme/strict-blocked';
    const controlSubId = 'sub:acme__app:control';
    const subs = makeFactorySubs(repo);
    const strictControlSub = makeSub(strictRepo, 'Control', 'control', {
      id: 'sub:acme__strict-blocked:control',
      routeMode: 'per-role',
      conversationId: 'conv-strict-blk',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_STRICT_BLK',
        channelName: 'ctrl-strict-blk',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: false,
        maxAutomatedHops: 8,
      },
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:blocked'],
      },
    });
    const broadRepo = 'acme/broad-blocked';
    const broadControlSub = makeSub(broadRepo, 'Control', 'control', {
      id: 'sub:acme__broad-blocked:control',
      routeMode: 'per-role',
      conversationId: 'conv-broad-blk',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_BROAD_BLK',
        channelName: 'ctrl-broad-blk',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: false,
        maxAutomatedHops: 8,
      },
      rules: {
        itemKinds: ['issue'],
        anyLabels: ['stage:spec', 'stage:blocked'],
      },
    });

    const cfg = {
      version: 3,
      dispatchEnabled: true,
      pollIntervalSec: 10,
      channelPollIntervalSec: 3,
      defaultModel: 'inherit',
      defaultFallbackModels: ['flash'],
      notifyDesktop: false,
      defaultOccupancyTtlMin: 30,
      repos: [
        { id: 'repo:acme/app', repo, alias: 'app', localPath: '/tmp/app', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
        { id: 'repo:acme/strict-blocked', repo: strictRepo, alias: 'strict-blk', localPath: '/tmp/strict-blk', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
        { id: 'repo:acme/broad-blocked', repo: broadRepo, alias: 'broad-blk', localPath: '/tmp/broad-blk', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
      ],
      subscriptions: [...subs, strictControlSub, broadControlSub],
      channelAccounts: [
        {
          id: 'acct-1',
          provider: 'slack',
          label: 'CtrlBot',
          workspaceId: 'T1',
          workspaceName: 'TestWS',
          accountId: 'U_BOT',
          botId: 'B_BOT',
          accountName: 'CtrlBot',
          scopes: ['channels:history', 'chat:write'],
          tokenMask: 'xoxb-***',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    };

    const stateRuntime = createStateRuntime({
      hostAdapter: {
        id: 'antigravity',
        capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session' },
        parseConversationId: (v) => String(v || ''),
      },
      sidecarWatch: {
        check: async () => ({}),
        health: () => ({ running: true, status: 'running', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false }),
      },
      slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
      server: null,
    });

    const T0 = 1_750_000_000_000;
    const T1 = 1_750_000_100_000;
    const T2 = 1_750_000_200_000;
    const T3 = 1_750_000_300_000;
    const T4 = 1_750_000_400_000;
    const T5 = 1_750_000_500_000;

    // #601 & #602 share thread 1700.600, both in stage:blocked at T1
    const scopeKey = `github.com|default|${repo}`;
    const strictScopeKey = `github.com|default|${strictRepo}`;
    const broadScopeKey = `github.com|default|${broadRepo}`;
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 601,
      kind: 'issue',
      title: 'Shared thread blocked A',
      state: 'open',
      stage: 'stage:blocked',
      labels: ['stage:blocked', 'P1'],
      priority: 'P1',
      priority_rank: 1,
      updated_at_ms: T1,
    });
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 602,
      kind: 'issue',
      title: 'Shared thread blocked B',
      state: 'open',
      stage: 'stage:blocked',
      labels: ['stage:blocked', 'P1'],
      priority: 'P1',
      priority_rank: 1,
      updated_at_ms: T1,
    });
    db.upsertTaskChannelThread(
      { scopeKey, repo, number: 601, subscriptionId: controlSubId, provider: 'slack', channelId: 'C_CTRL', threadId: '1700.600' },
      T0
    );
    db.upsertTaskChannelThread(
      { scopeKey, repo, number: 602, subscriptionId: controlSubId, provider: 'slack', channelId: 'C_CTRL', threadId: '1700.600' },
      T0
    );
    db.setLabelEpoch(controlSubId, scopeKey, 601, 'escalation:stage:blocked', { isActive: true, epoch: 1 }, T1);
    db.setLabelEpoch(controlSubId, scopeKey, 602, 'escalation:stage:blocked', { isActive: true, epoch: 1 }, T1);

    // #603: independent 1:1 thread with BOTH escalation:stage:human-gate and escalation:stage:blocked
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 603,
      kind: 'issue',
      title: 'Dual stage independent epochs',
      state: 'open',
      stage: 'stage:blocked',
      labels: ['stage:human-gate', 'stage:blocked', 'P2'],
      priority: 'P2',
      priority_rank: 2,
      updated_at_ms: T1,
    });
    db.upsertTaskChannelThread(
      { scopeKey, repo, number: 603, subscriptionId: controlSubId, provider: 'slack', channelId: 'C_CTRL', threadId: '1700.603' },
      T0
    );
    db.setLabelEpoch(controlSubId, scopeKey, 603, 'escalation:stage:blocked', { isActive: true, epoch: 1 }, T1);
    db.setLabelEpoch(controlSubId, scopeKey, 603, 'escalation:stage:human-gate', { isActive: true, epoch: 1 }, T1);

    // #604 (strict stage:blocked subscription) & #605 (broad Control subscription) with stage_rule only
    db.upsertRepoItem({
      scopeKey: strictScopeKey,
      repo: strictRepo,
      number: 604,
      kind: 'issue',
      title: 'Strict blocked stage_rule',
      state: 'open',
      stage: 'stage:blocked',
      labels: ['stage:blocked', 'P2'],
      updated_at_ms: T1,
    });
    db.setLabelEpoch(strictControlSub.id, strictScopeKey, 604, 'stage_rule', { isActive: true, epoch: 1 }, T1);
    db.upsertTaskChannelThread(
      { scopeKey: strictScopeKey, repo: strictRepo, number: 604, subscriptionId: strictControlSub.id, provider: 'slack', channelId: 'C_STRICT_BLK', threadId: '1700.604' },
      T0
    );
    db.upsertChannelMessages(strictControlSub.id, 'slack', 'C_STRICT_BLK', [
      {
        messageId: '1700.604.1',
        threadId: '1700.604',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: 'Confirmed hold on strict blocked',
        createdAtMs: T2,
        raw: {},
      },
    ]);

    db.upsertRepoItem({
      scopeKey: broadScopeKey,
      repo: broadRepo,
      number: 605,
      kind: 'issue',
      title: 'Broad control stage_rule',
      state: 'open',
      stage: 'stage:blocked',
      labels: ['stage:blocked', 'P2'],
      updated_at_ms: T1,
    });
    db.setLabelEpoch(broadControlSub.id, broadScopeKey, 605, 'stage_rule', { isActive: true, epoch: 1 }, T1);
    db.upsertTaskChannelThread(
      { scopeKey: broadScopeKey, repo: broadRepo, number: 605, subscriptionId: broadControlSub.id, provider: 'slack', channelId: 'C_BROAD_BLK', threadId: '1700.605' },
      T0
    );
    db.upsertChannelMessages(broadControlSub.id, 'slack', 'C_BROAD_BLK', [
      {
        messageId: '1700.605.1',
        threadId: '1700.605',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: 'Prior spec comment',
        createdAtMs: T2,
        raw: {},
      },
    ]);

    // Case 1: Unreplied stage:blocked stays in bossTodos and BossDesk 待办 (3)
    const state1 = stateRuntime.buildUiState(db, cfg, { sessionRepo: repo, currentConversationId: 'conv-ctrl' });
    assert.equal(state1.tasks.find((t) => t.repo === repo && t.number === 601)?.blockedEnteredAt, T1);
    assert.equal(state1.tasks.find((t) => t.repo === repo && t.number === 602)?.blockedEnteredAt, T1);
    assert.equal(state1.tasks.find((t) => t.repo === strictRepo && t.number === 604)?.blockedEnteredAt, T1);
    assert.equal(state1.tasks.find((t) => t.repo === broadRepo && t.number === 605)?.blockedEnteredAt, 0, 'Broad stage_rule must fail-safe to 0');

    const todos1 = buildBossTodos({
      repo,
      tasks: state1.tasks,
      subscriptions: cfg.subscriptions,
      taskChannelThreads: state1.taskChannelThreads,
    });
    assert.deepEqual(todos1.map((t) => t.number).sort((a, b) => a - b), [601, 602, 603]);
    assert.equal(
      buildBossTodos({ repo: strictRepo, tasks: state1.tasks, subscriptions: cfg.subscriptions, taskChannelThreads: state1.taskChannelThreads }).length,
      0,
      'Strict stage:blocked rule dismissed by T2 > T1 reply'
    );
    assert.equal(
      buildBossTodos({ repo: broadRepo, tasks: state1.tasks, subscriptions: cfg.subscriptions, taskChannelThreads: state1.taskChannelThreads }).length,
      1,
      'Broad Control stage_rule must remain in blocked todos fail-safely'
    );

    // Mount App to verify BossDesk 待办 3, live fadeout to 待办 2, and TasksView -> 阻塞 visibility
    let currentState = state1;
    ui.__mockAppControl.toolHandler = async ({ name }) => {
      if (name === 'ui_get_state') {
        return { content: [{ type: 'text', text: JSON.stringify(currentState) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
    };
    const mounted = ui.__mount(
      () => wrapProviders(ui, ui.createElement(ui.App, null)),
      {}
    );
    try {
      await mounted.settle(30);
      assert.ok(mounted.textOf().includes('待办 3'), 'BossDesk must show 待办 3 before replies');

      // Case 2 + 3: ui_sent reply targeting #601 at T2 > T1 in shared thread 1700.600
      // #601 fades out immediately, GitHub stage:blocked label untouched, #602 stays in todo!
      db.upsertChannelMessages(controlSubId, 'slack', 'C_CTRL', [
        {
          messageId: '1700.600.2',
          threadId: '1700.600',
          senderId: 'U_BOSS',
          senderName: 'Boss',
          botId: '',
          isBot: false,
          direction: 'inbound',
          text: '[#601] 继续保持锁定等待依赖修复',
          createdAtMs: T2,
          raw: { source: 'ui_sent', pendingEcho: true, targetIssueNumber: 601 },
        },
      ]);

      const state2 = stateRuntime.buildUiState(db, cfg, { sessionRepo: repo, currentConversationId: 'conv-ctrl' });
      const todos2 = buildBossTodos({
        repo,
        tasks: state2.tasks,
        subscriptions: cfg.subscriptions,
        taskChannelThreads: state2.taskChannelThreads,
      });
      assert.equal(todos2.some((t) => t.number === 601), false, '#601 must fade out after targeted ui_sent reply');
      assert.equal(todos2.some((t) => t.number === 602), true, 'Shared thread reply to #601 must NOT dismiss #602');
      assert.equal(todos2.some((t) => t.number === 603), true, '#603 stays');
      assert.ok(db.getRepoItem(scopeKey, 601)?.labels.includes('stage:blocked'), 'GitHub stage:blocked label must stay untouched');

      currentState = state2;
      ui.__mockAppControl.lastApp.ontoolresult({
        content: [{ type: 'text', text: JSON.stringify(state2) }],
      });
      await mounted.settle(20);
      assert.ok(mounted.textOf().includes('待办 2'), 'BossDesk must drop to 待办 2 after #601 fades out');
      assert.ok(
        mounted.textOf().includes('3 阻塞'),
        'TeamOffice Control desk must still display 3 阻塞 after #601 fades out from boss-inbox'
      );

      // Invariant: #601 remains visible in TasksView -> 阻塞
      const stageListBtn = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '阶段列表')[0];
      assert.ok(stageListBtn);
      mounted.clickElement(stageListBtn);
      await mounted.settle(20);
      const blockedTab = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('阻塞'))[0];
      assert.ok(blockedTab, 'TasksView 阻塞 filter button must exist');
      mounted.clickElement(blockedTab);
      await mounted.settle(20);
      assert.ok(
        mounted.textOf().includes('Shared thread blocked A'),
        '#601 must remain visible in TasksView 阻塞 filter even after boss-inbox dismissal'
      );

      // Case 4a: #601 exits and re-enters stage:blocked (epoch=2 at T3 > T2) -> immediately reappears!
      db.setLabelEpoch(controlSubId, scopeKey, 601, 'escalation:stage:blocked', { isActive: false, epoch: 1 }, T2 + 5_000);
      db.setLabelEpoch(controlSubId, scopeKey, 601, 'escalation:stage:blocked', { isActive: true, epoch: 2 }, T3);

      // Case 4b: Reply to #602 at T2 + 2_000 -> #602 dismisses; then advance #602 decision_baseline_at to T4 -> #602 reappears!
      db.upsertChannelMessages(controlSubId, 'slack', 'C_CTRL', [
        {
          messageId: '1700.600.3',
          threadId: '1700.600',
          senderId: 'U_BOSS',
          senderName: 'Boss',
          botId: '',
          isBot: false,
          direction: 'inbound',
          text: '[#602] 暂缓处理',
          createdAtMs: T2 + 2_000,
          raw: { targetIssueNumber: 602 },
        },
      ]);
      const stateBeforeBaseline = stateRuntime.buildUiState(db, cfg, { sessionRepo: repo });
      const todosBeforeBaseline = buildBossTodos({
        repo,
        tasks: stateBeforeBaseline.tasks,
        subscriptions: cfg.subscriptions,
        taskChannelThreads: stateBeforeBaseline.taskChannelThreads,
      });
      assert.equal(todosBeforeBaseline.some((t) => t.number === 601), true, '#601 must reappear on epoch=2 at T3');
      assert.equal(todosBeforeBaseline.some((t) => t.number === 602), false, '#602 dismissed at T2 + 2_000');

      db.advanceTaskChannelDecisionBaseline({ scopeKey, number: 602, subscriptionId: controlSubId, baselineAt: T4 });
      const stateAfterBaseline = stateRuntime.buildUiState(db, cfg, { sessionRepo: repo });
      assert.equal(stateAfterBaseline.tasks.find((t) => t.repo === repo && t.number === 602)?.blockedEnteredAt, T4);
      const todosAfterBaseline = buildBossTodos({
        repo,
        tasks: stateAfterBaseline.tasks,
        subscriptions: cfg.subscriptions,
        taskChannelThreads: stateAfterBaseline.taskChannelThreads,
      });
      assert.equal(todosAfterBaseline.some((t) => t.number === 602), true, '#602 must reappear after advancing decision_baseline_at');

      // Case 6: Independent escalation:stage:human-gate vs escalation:stage:blocked (zero cross-contamination)
      // Reply to #603 at T2 -> both T1 timestamps dismissed.
      // Then sendControlChannelMessage(escalation_push, stage:human-gate) at T3 (sets decision_baseline_at = T3!) + escalation:stage:human-gate epoch=2 at T3.
      // Verify #603 humanGateEnteredAt === T3 (approval reappears), while blockedEnteredAt stays T1 (still dismissed)!
      db.upsertChannelMessages(controlSubId, 'slack', 'C_CTRL', [
        {
          messageId: '1700.603.1',
          threadId: '1700.603',
          senderId: 'U_BOSS',
          senderName: 'Boss',
          botId: '',
          isBot: false,
          direction: 'inbound',
          text: 'Confirmed #603',
          createdAtMs: T2,
          raw: {},
        },
      ]);
      const origFetch = globalThis.fetch;
      let postSeq = 0;
      globalThis.fetch = async (url, init = {}) => {
        if (String(url).includes('chat.postMessage')) {
          postSeq += 1;
          const body = JSON.parse(String(init.body || '{}'));
          return new Response(
            JSON.stringify({
              ok: true,
              channel: body.channel,
              ts: `1700.603.out.${postSeq}`,
              message: { ts: `1700.603.out.${postSeq}`, thread_ts: body.thread_ts || '' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      };
      try {
        await sendControlChannelMessage(db, cfg, {
          subscriptionId: controlSubId,
          channelId: 'C_CTRL',
          threadId: '1700.603',
          repo,
          issueNumber: 603,
          source: 'escalation_push',
          stage: 'stage:human-gate',
          options: ['[推荐] 同意推进 #603', '暂缓等待补充'],
          text: 'Round 2 human-gate push',
          nowMs: T3,
          secretsPath,
        });
        db.setLabelEpoch(controlSubId, scopeKey, 603, 'escalation:stage:human-gate', { isActive: true, epoch: 2 }, T3);

        const stateDual = stateRuntime.buildUiState(db, cfg, { sessionRepo: repo });
        const task603 = stateDual.tasks.find((t) => t.repo === repo && t.number === 603);
        assert.equal(task603?.humanGateEnteredAt, T3, 'humanGateEnteredAt must advance to T3');
        assert.equal(task603?.blockedEnteredAt, T1, 'blockedEnteredAt must stay T1 and NOT be polluted by stage:human-gate push/baseline');
        const todosDual = buildBossTodos({
          repo,
          tasks: stateDual.tasks,
          subscriptions: cfg.subscriptions,
          taskChannelThreads: stateDual.taskChannelThreads,
        });
        const todo603 = todosDual.find((t) => t.number === 603);
        assert.equal(todo603?.category, 'approval');
        assert.deepEqual(todo603?.sourceKinds, ['human-gate'], 'Dismissed stage:blocked must stay dismissed while unreplied human-gate appears');

        // Also verify stage:blocked --option message advances stage:blocked decision timestamp without polluting stage:human-gate
        await sendControlChannelMessage(db, cfg, {
          subscriptionId: controlSubId,
          channelId: 'C_CTRL',
          threadId: '1700.603',
          repo,
          issueNumber: 603,
          source: 'agent_sent',
          stage: 'stage:blocked',
          options: ['继续锁定', '解除阻塞'],
          text: '请确认阻塞处理方案',
          nowMs: T5,
          secretsPath,
        });
        assert.equal(
          db.getLatestExplicitDecisionAtForThread({
            subscriptionId: controlSubId,
            provider: 'slack',
            channelId: 'C_CTRL',
            threadId: '1700.603',
            targetIssueNumber: 603,
            stage: 'stage:blocked',
          }),
          T5
        );
        assert.equal(
          db.getLatestExplicitDecisionAtForThread({
            subscriptionId: controlSubId,
            provider: 'slack',
            channelId: 'C_CTRL',
            threadId: '1700.603',
            targetIssueNumber: 603,
            stage: 'stage:human-gate',
          }),
          T3
        );

        // Reverse direction regression (#606): dual-label task dismissed at T2, then stage:blocked + decisionRequest: true at T3
        // (even with >100 subsequent outbound messages) must advance blockedEnteredAt to T3 WITHOUT polluting humanGateEnteredAt (stays T1)!
        db.upsertRepoItem({
          scopeKey,
          repo,
          number: 606,
          kind: 'issue',
          title: 'Dual stage blocked decisionRequest isolation',
          state: 'open',
          stage: 'stage:blocked',
          labels: ['stage:human-gate', 'stage:blocked', 'P2'],
          priority: 'P2',
          priority_rank: 2,
          updated_at_ms: T1,
        });
        db.upsertTaskChannelThread(
          { scopeKey, repo, number: 606, subscriptionId: controlSubId, provider: 'slack', channelId: 'C_CTRL', threadId: '1700.606' },
          T0
        );
        db.setLabelEpoch(controlSubId, scopeKey, 606, 'escalation:stage:blocked', { isActive: true, epoch: 1 }, T1);
        db.setLabelEpoch(controlSubId, scopeKey, 606, 'escalation:stage:human-gate', { isActive: true, epoch: 1 }, T1);
        db.upsertChannelMessages(controlSubId, 'slack', 'C_CTRL', [
          {
            messageId: '1700.606.1',
            threadId: '1700.606',
            senderId: 'U_BOSS',
            senderName: 'Boss',
            botId: '',
            isBot: false,
            direction: 'inbound',
            text: 'Confirmed both #606 stages',
            createdAtMs: T2,
            raw: {},
          },
        ]);
        await sendControlChannelMessage(db, cfg, {
          subscriptionId: controlSubId,
          channelId: 'C_CTRL',
          threadId: '1700.606',
          repo,
          issueNumber: 606,
          source: 'agent_sent',
          stage: 'stage:blocked',
          decisionRequest: true,
          options: ['[推荐] 解除 #606 阻塞', '暂缓处理'],
          text: 'Round 2 blocked decision request',
          nowMs: T3,
          secretsPath,
        });
        // Add >100 newer outbound messages so createdAtMs exact lookup is exercised beyond a 100-row tail window
        db.upsertChannelMessages(
          controlSubId,
          'slack',
          'C_CTRL',
          Array.from({ length: 105 }, (_, idx) => ({
            messageId: `1700.606.noise.${idx + 1}`,
            threadId: '1700.606',
            senderId: 'U_BOT',
            senderName: 'CtrlBot',
            botId: 'B_BOT',
            isBot: true,
            direction: 'outbound',
            text: `Progress update ${idx + 1}`,
            createdAtMs: T3 + idx + 1,
            raw: { source: 'agent_sent' },
          }))
        );
        const stateDualBlocked = stateRuntime.buildUiState(db, cfg, { sessionRepo: repo });
        const task606 = stateDualBlocked.tasks.find((t) => t.repo === repo && t.number === 606);
        assert.equal(task606?.blockedEnteredAt, T3, 'blockedEnteredAt must advance to T3 on stage:blocked decisionRequest');
        assert.equal(task606?.humanGateEnteredAt, T1, 'humanGateEnteredAt must stay T1 and NOT be polluted by stage:blocked decisionRequest');
        const todosDualBlocked = buildBossTodos({
          repo,
          tasks: stateDualBlocked.tasks,
          subscriptions: cfg.subscriptions,
          taskChannelThreads: stateDualBlocked.taskChannelThreads,
        });
        const todo606 = todosDualBlocked.find((t) => t.number === 606);
        assert.equal(todo606?.category, 'blocked');
        assert.deepEqual(todo606?.sourceKinds, ['blocked'], 'Dismissed stage:human-gate must stay dismissed while stage:blocked reappears');
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      mounted.unmount();
    }
  } finally {
    mockEnv.restore();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    uiEnv.cleanup();
    env.cleanup();
  }
});

test('server listPendingQuickReplyThreads + buildBossTodos + App: promotes unreplied >=2 quickReplies to 待选择, isolates shared/cross-repo/closed items, and jumps to Thread', async () => {
  const env = makeTempEnv('gtd-pending-choice-');
  const uiEnv = makeTempEnv('gtd-pending-choice-ui-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  const mockEnv = setupMockBrowserEnv();

  let db = null;
  try {
    const ui = await loadBossUiHarness(uiEnv.dir);
    const { buildBossTodos, getBossTodoStatusLabel } = ui.BossTodosLib;
    const { DispatchDb } = await import('../src/shared/db.mjs');
    const { createStateRuntime } = await import('../src/server/state.mjs');
    const { createDefaultConfig, saveConfig, upsertChannelAccount } = await import('../src/shared/config.mjs');
    const { setChannelSecret } = await import('../src/shared/channels/index.mjs');

    const repo = 'acme/app';
    const scopeKey = `github.com|default|${repo}`;
    const subs = makeFactorySubs(repo);
    const controlSubId = subs[0].id;
    const dbPath = path.join(env.dir, 'dispatch.db');
    const cfgPath = path.join(env.dir, 'config.json');
    const secretsPath = path.join(env.dir, 'channel-secrets.json');

    let cfg = createDefaultConfig();
    cfg.repos.push({
      id: `repo:${repo}`,
      scopeKey,
      gitHost: 'github.com',
      accountId: 'default',
      repo,
      alias: 'app',
      localPath: env.dir,
      enabled: true,
      factoryConfigPath: '',
      allowSelfWakeMarkers: true,
    });
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-1',
      provider: 'slack',
      label: 'CtrlBot',
      workspaceId: 'T1',
      workspaceName: 'TestWS',
      accountId: 'U_BOT',
      botId: 'B_BOT',
      accountName: 'CtrlBot',
      scopes: ['channels:history', 'chat:write'],
      tokenMask: 'xoxb-***',
    }).config;
    cfg.subscriptions = subs;
    saveConfig(cfg, cfgPath);
    setChannelSecret('acct-1', { botToken: 'xoxb-mock-pending-choice', appId: 'A_TEST' }, secretsPath);

    db = new DispatchDb(dbPath);
    const now = 1_760_000_000_000;
    const seedTask = (number, { kind = 'issue', state = 'open', isMerged = false, stage = 'stage:work', labels = [stage, 'P2'], title = `Task #${number}` } = {}) => {
      db.upsertRepoItem({
        scopeKey,
        repo,
        number,
        kind,
        title,
        state,
        is_merged: isMerged,
        stage,
        labels,
        priority: 'P2',
        priority_rank: 2,
        updated_at_ms: now - 30 * 60_000,
      });
    };

    seedTask(701, { stage: 'stage:work', title: 'Normal task awaiting choice' });
    seedTask(702, { stage: 'stage:blocked', title: 'Blocked task with options' });
    seedTask(703, { stage: 'stage:work', title: 'Shared peer dismissed' });
    seedTask(704, { stage: 'stage:work', title: 'Shared peer kept' });
    seedTask(705, { stage: 'stage:human-gate', title: 'Human gate with options' });
    seedTask(706, { state: 'closed', stage: 'stage:work', title: 'Closed task' });
    seedTask(707, { kind: 'pr', state: 'open', isMerged: true, stage: 'stage:done', title: 'Merged PR' });
    seedTask(708, { stage: 'stage:work', title: 'Insufficient options' });
    seedTask(709, { stage: 'stage:work', title: 'No decision cleared' });
    seedTask(710, { stage: 'stage:work', title: 'UI sent dismissed' });
    seedTask(711, { stage: 'stage:blocked', title: 'Plain blocked task' });

    db.upsertChannelMessages(controlSubId, 'slack', 'C_CTRL', [
      {
        messageId: '1760.701',
        threadId: '1760.701',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'inbound',
        text: '请决策 #701 发布方案',
        raw: { repo, issueNumber: 701, quickReplies: ['[推荐] 合并发布', '延后处理'] },
        createdAtMs: now - 25 * 60_000,
      },
      {
        messageId: '1760.702',
        threadId: '1760.702',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: '请拍板 #702 阻塞解阻策略',
        raw: { source: 'agent_sent', repo, issueNumber: 702, quickReplies: ['[推荐] 重试授权', '人工接管'] },
        createdAtMs: now - 40 * 60_000,
      },
      {
        messageId: '1760.703.1',
        threadId: '1760.703',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: '请确认 #703',
        raw: { source: 'agent_sent', repo, targetIssueNumber: 703, quickReplies: ['同意 #703', '跳过 #703'] },
        createdAtMs: now - 20 * 60_000,
      },
      {
        messageId: '1760.703.2',
        threadId: '1760.703',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: '请确认 #704',
        raw: { source: 'agent_sent', repo, targetIssueNumber: 704, quickReplies: ['推进 #704', '暂停 #704'] },
        createdAtMs: now - 18 * 60_000,
      },
      {
        messageId: '1760.703.3',
        threadId: '1760.703',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: '同意 #703',
        raw: { source: 'ui_sent', repo, targetIssueNumber: 703 },
        createdAtMs: now - 10 * 60_000,
      },
      {
        messageId: '1760.705',
        threadId: '1760.705',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: '请审批 #705',
        raw: { source: 'agent_sent', repo, issueNumber: 705, quickReplies: ['通过审批', '打回修改'] },
        createdAtMs: now - 22 * 60_000,
      },
      {
        messageId: '1760.706',
        threadId: '1760.706',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: '旧单 #706',
        raw: { source: 'agent_sent', repo, issueNumber: 706, quickReplies: ['选项A', '选项B'] },
        createdAtMs: now - 19 * 60_000,
      },
      {
        messageId: '1760.707',
        threadId: '1760.707',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: '旧 PR #707',
        raw: { source: 'agent_sent', repo, issueNumber: 707, quickReplies: ['选项A', '选项B'] },
        createdAtMs: now - 17 * 60_000,
      },
      {
        messageId: '1760.708',
        threadId: '1760.708',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: '只有一条有效',
        raw: { source: 'agent_sent', repo, issueNumber: 708, quickReplies: ['唯一有效', '文案', '...'] },
        createdAtMs: now - 16 * 60_000,
      },
      {
        messageId: '1760.709.1',
        threadId: '1760.709',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: '旧选项 #709',
        raw: { source: 'agent_sent', repo, issueNumber: 709, quickReplies: ['选项1', '选项2'] },
        createdAtMs: now - 15 * 60_000,
      },
      {
        messageId: '1760.709.2',
        threadId: '1760.709',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: '已恢复无需决策',
        raw: { source: 'agent_sent', repo, issueNumber: 709, noDecision: true },
        createdAtMs: now - 5 * 60_000,
      },
      {
        messageId: '1760.710.1',
        threadId: '1760.710',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: '请选择 #710',
        raw: { source: 'agent_sent', repo, issueNumber: 710, quickReplies: ['选A', '选B'] },
        createdAtMs: now - 14 * 60_000,
      },
      {
        messageId: '1760.710.2',
        threadId: '1760.710',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: true,
        direction: 'inbound',
        text: '选A',
        raw: { source: 'ui_sent', repo, issueNumber: 710 },
        createdAtMs: now - 4 * 60_000,
      },
      {
        messageId: '1760.999',
        threadId: '1760.999',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: '他仓消息',
        raw: { source: 'agent_sent', repo: 'other/repo', issueNumber: 999, quickReplies: ['A', 'B'] },
        createdAtMs: now - 12 * 60_000,
      },
      {
        messageId: '1760.800',
        threadId: '1760.800',
        senderId: 'U_BOT',
        senderName: 'CtrlBot',
        botId: 'B_BOT',
        isBot: true,
        direction: 'inbound',
        text: '是否开启夜间自动巡检？',
        raw: { quickReplies: ['开启巡检', '暂不开启'] },
        createdAtMs: now - 8 * 60_000,
      },
    ]);

    const stateRuntime = createStateRuntime({
      hostAdapter: {
        id: 'antigravity',
        capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session' },
        parseConversationId: (v) => String(v || ''),
      },
      sidecarWatch: {
        check: async () => ({}),
        health: () => ({ running: true, status: 'running', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false }),
      },
      slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
      server: null,
    });
    const uiState = stateRuntime.buildUiState(db, cfg, { sessionRepo: repo });
    const pendingList = uiState.pendingQuickReplyThreads || [];
    const pendingIds = pendingList.map((p) => p.number || p.threadId).sort();
    assert.deepEqual(
      pendingIds,
      ['1760.800', 701, 702, 704, 705].sort(),
      `Unexpected pendingQuickReplyThreads: ${JSON.stringify(pendingList)}`
    );

    const todos = buildBossTodos({
      repo,
      scopeKey,
      tasks: uiState.tasks,
      subscriptions: cfg.subscriptions,
      taskChannelThreads: uiState.taskChannelThreads,
      pendingQuickReplyThreads: uiState.pendingQuickReplyThreads,
    });

    assert.equal(todos[todos.length - 1].number, 711);
    assert.equal(todos[todos.length - 1].category, 'blocked');
    assert.equal(todos.filter((item) => item.number === 702).length, 1, 'Merged #702 must appear only once');

    const todo701 = todos.find((item) => item.number === 701);
    const todo702 = todos.find((item) => item.number === 702);
    const todo704 = todos.find((item) => item.number === 704);
    const todo705 = todos.find((item) => item.number === 705);
    const todoPure = todos.find((item) => item.id === `thread:${controlSubId}:C_CTRL:1760.800`);

    assert.equal(todo701?.category, 'approval');
    assert.equal(getBossTodoStatusLabel(todo701), '待选择');
    assert.equal(todo701?.thread?.threadId, '1760.701');

    assert.equal(todo702?.category, 'approval');
    assert.ok(todo702?.sourceKinds.includes('blocked') && todo702?.sourceKinds.includes('pending-choice'));
    assert.equal(getBossTodoStatusLabel(todo702), '待选择');
    assert.equal(todo702?.thread?.threadId, '1760.702');

    assert.equal(getBossTodoStatusLabel(todo704), '待选择');
    assert.equal(todos.find((item) => item.number === 703), undefined, '#703 must be dismissed');
    assert.equal(getBossTodoStatusLabel(todo705), '需人工审批', 'human-gate takes priority over pending-choice');

    assert.ok(todoPure, 'Standalone pure channel thread must be promoted');
    assert.equal(todoPure?.category, 'approval');
    assert.equal(getBossTodoStatusLabel(todoPure), '待选择');

    const legacyTodos = buildBossTodos({
      repo,
      scopeKey,
      tasks: uiState.tasks.filter((item) => item.number === 701),
      subscriptions: cfg.subscriptions,
    });
    assert.deepEqual(legacyTodos, []);

    db.upsertChannelMessages(controlSubId, 'slack', 'C_CTRL', [
      {
        messageId: '1760.703.4',
        threadId: '1760.703',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: '全部确认完毕',
        raw: { repo },
        createdAtMs: now - 2 * 60_000,
      },
    ]);
    const afterGeneralReply = stateRuntime.buildUiState(db, cfg, { sessionRepo: repo });
    assert.equal(
      (afterGeneralReply.pendingQuickReplyThreads || []).some((p) => p.threadId === '1760.703'),
      false,
      'General human reply without targetIssueNumber must dismiss all pending choices in that thread'
    );

    // B1: Same #N with multiple unreplied pending-choice threads keeps latest threadId and earliest waitingSinceMs
    const multiTodosDesc = buildBossTodos({
      repo,
      scopeKey,
      tasks: uiState.tasks.filter((item) => item.number === 701),
      subscriptions: cfg.subscriptions,
      pendingQuickReplyThreads: [
        {
          subscriptionId: controlSubId,
          provider: 'slack',
          channelId: 'C_CTRL',
          channelName: 'ctrl-acme-app',
          threadId: '300.1',
          repo,
          scopeKey,
          number: 701,
          options: ['最新A', '最新B'],
          createdAtMs: 5000,
        },
        {
          subscriptionId: controlSubId,
          provider: 'slack',
          channelId: 'C_CTRL',
          channelName: 'ctrl-acme-app',
          threadId: '200.1',
          repo,
          scopeKey,
          number: 701,
          options: ['旧A', '旧B', '旧C'],
          createdAtMs: 1000,
        },
      ],
    });
    assert.equal(multiTodosDesc.length, 1);
    assert.equal(multiTodosDesc[0].thread?.threadId, '300.1');
    assert.equal(multiTodosDesc[0].waitingSinceMs, 1000);
    assert.ok(multiTodosDesc[0].reason.includes('待人工选择（2 项建议）'));
    assert.equal(multiTodosDesc[0].reason.includes('3 项建议'), false);

    const multiTodosAsc = buildBossTodos({
      repo,
      scopeKey,
      tasks: uiState.tasks.filter((item) => item.number === 701),
      subscriptions: cfg.subscriptions,
      pendingQuickReplyThreads: [
        {
          subscriptionId: controlSubId,
          provider: 'slack',
          channelId: 'C_CTRL',
          channelName: 'ctrl-acme-app',
          threadId: '200.1',
          repo,
          scopeKey,
          number: 701,
          options: ['旧A', '旧B', '旧C'],
          createdAtMs: 1000,
        },
        {
          subscriptionId: controlSubId,
          provider: 'slack',
          channelId: 'C_CTRL',
          channelName: 'ctrl-acme-app',
          threadId: '300.1',
          repo,
          scopeKey,
          number: 701,
          options: ['最新A', '最新B'],
          createdAtMs: 5000,
        },
      ],
    });
    assert.equal(multiTodosAsc[0].thread?.threadId, '300.1');
    assert.equal(multiTodosAsc[0].waitingSinceMs, 1000);
    assert.ok(multiTodosAsc[0].reason.includes('待人工选择（2 项建议）'));
    assert.equal(multiTodosAsc[0].reason.includes('3 项建议'), false);

    // B4: Direct listPendingQuickReplyThreads call omitting scopeKey or passing invalid scopeKey must not throw
    const noScopePending = db.listPendingQuickReplyThreads({
      subscriptionSpecs: [
        {
          subscriptionId: controlSubId,
          provider: 'slack',
          channelId: 'C_CTRL',
          repo,
        },
      ],
    });
    assert.ok(noScopePending.some((p) => p.number === 701));
    assert.equal(noScopePending.some((p) => p.number === 706), false, 'Closed #706 still suppressed via default scope lookup');
    assert.doesNotThrow(() =>
      db.listPendingQuickReplyThreads({
        subscriptionSpecs: [
          {
            subscriptionId: controlSubId,
            provider: 'slack',
            channelId: 'C_CTRL',
            repo,
            scopeKey: repo,
          },
        ],
      })
    );

    let listCalls = 0;
    let returnMessages = false;
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ...uiState,
                pendingQuickReplyThreads: [pendingList.find((p) => p.number === 701)].filter(Boolean),
                tasks: uiState.tasks.filter((item) => item.number === 701),
              }),
            },
          ],
        };
      }
      if (name === 'ui_channel_action' && args?.action === 'ui_channel_list_messages') {
        listCalls += 1;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                messages: returnMessages
                  ? [
                      {
                        subscription_id: controlSubId,
                        provider: 'slack',
                        channel_id: 'C_CTRL',
                        message_id: '1760.701',
                        thread_id: '1760.701',
                        sender_id: 'U_BOT',
                        sender_name: 'CtrlBot',
                        bot_id: 'B_BOT',
                        is_bot: true,
                        isSelfBot: true,
                        direction: 'inbound',
                        text: '请决策 #701 发布方案',
                        quickReplies: ['[推荐] 合并发布', '延后处理'],
                        created_at_ms: now - 25 * 60_000,
                        replyCount: 0,
                        latestReplyAtMs: 0,
                        linkedTask: { repo, number: 701, kind: 'issue', title: 'Normal task awaiting choice', state: 'open' },
                        inboxStatus: '',
                        inboxId: null,
                        inboxError: '',
                        attachments: [],
                      },
                    ]
                  : [],
                hasMore: false,
                knownUsers: [],
              }),
            },
          ],
        };
      }
      return { content: [{ type: 'text', text: '{}' }] };
    };

    const mounted = ui.__mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {});
    try {
      await mounted.settle(30);
      const bossDesk = mounted.findAll((el) => el.props?.['data-slot'] === 'boss-desk')[0];
      assert.ok(bossDesk);
      assert.equal(bossDesk.props?.['data-urgency'], 'urgent');
      assert.ok(String(bossDesk.props?.className || '').includes('border-l-destructive'));
      assert.ok(mounted.textOf(bossDesk).includes('待选择'));

      // Empty message load on pending-choice must NOT inject ['按当前建议推进', '补充说明：']
      const deskTodoBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('#701')
      )[0];
      assert.ok(deskTodoBtn);
      mounted.clickElement(deskTodoBtn);
      await mounted.settle(20);
      assert.ok(listCalls >= 1);
      assert.equal(mounted.textOf().includes('按当前建议推进'), false);

      // Refresh with actual Bot message -> renders 快捷回复 chips
      returnMessages = true;
      const syncThreadBtn = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '同步 Slack 线程'
      )[0];
      assert.ok(syncThreadBtn);
      mounted.clickElement(syncThreadBtn);
      await mounted.settle(20);
      assert.ok(mounted.textOf().includes('快捷回复'));
      assert.ok(
        mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '[推荐] 合并发布')[0]
      );
      assert.ok(
        mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '延后处理')[0]
      );
    } finally {
      mounted.unmount();
    }
  } finally {
    db?.close();
    mockEnv.restore();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    uiEnv.cleanup();
    env.cleanup();
  }
});
