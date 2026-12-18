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

function makeTempEnv(prefix = 'gtd-workstation-') {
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
export const Provider = ({ children }) => React.createElement(React.Fragment, null, children);
export const Portal = ({ children }) => React.createElement(React.Fragment, null, children);
export const Overlay = makeEl('div', { 'data-stub-overlay': '1' });
export const Content = React.forwardRef(({ children, onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown, onPointerDownOutside, onInteractOutside, sideOffset, align, side, position, ...props }, ref) =>
  React.createElement('div', { 'data-stub-content': '1', ...props, ref }, children)
);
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
export const CollapsibleTrigger = Trigger;
export const CollapsibleContent = Content;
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
      build.onLoad({ filter: /.*/, namespace: 'radix-inline-stub' }, () => ({
        contents: `${inlineStubModule}\nexport { BaseRoot as Root };`,
        loader: 'js',
      }));
    },
  };
}

async function loadUiHarness(tempDir) {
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
    settle,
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
};
export class App {
  constructor() {
    this.ontoolresult = null;
    this.onhostcontextchanged = null;
    this.onerror = null;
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
export { TasksView } from '@/components/TasksView';
export * as StatusLib from '@/lib/status';
export * as UtilsLib from '@/lib/utils';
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
    emit(type, evt = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn(evt);
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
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
  return {
    document: doc,
    restore() {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    },
  };
}

function toolJson(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj) }] };
}

function makeSub(repo, unit, role, overrides = {}) {
  const slug = repo.replace('/', '__');
  return {
    id: overrides.id || `sub:${slug}:${unit.toLowerCase()}`,
    repo,
    name: overrides.name || unit,
    description: overrides.description || `${unit} role`,
    unit,
    role,
    enabled: overrides.enabled !== false,
    routeMode: overrides.routeMode || 'per-role',
    conversationId: overrides.conversationId ?? '',
    maxConcurrent: overrides.maxConcurrent ?? 1,
    model: overrides.model || 'inherit',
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
      rules: {
        itemKinds: ['issue', 'pr'],
        anyLabels: ['stage:spec', 'stage:human-gate', 'stage:blocked', 'stage:merge-queue'],
        excludeLabels: ['叫停'],
      },
    }),
    makeSub(repo, 'Planner', 'planner', {
      id: `sub:${repo.replace('/', '__')}:planner`,
      routeMode: 'ephemeral',
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:plan'],
        excludeLabels: ['stage:blocked', '叫停'],
      },
    }),
    makeSub(repo, 'Sensor', 'sensor', {
      id: `sub:${repo.replace('/', '__')}:sensor`,
      routeMode: 'ephemeral',
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:sensor'],
        excludeLabels: ['stage:blocked', '叫停'],
      },
    }),
    makeSub(repo, 'Worker', 'worker', {
      id: `sub:${repo.replace('/', '__')}:worker-pool`,
      name: 'Worker Pool',
      routeMode: 'pool',
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:work'],
        excludeLabels: ['stage:blocked', '叫停'],
      },
      poolMembers: [
        {
          memberId: 'worker-a',
          unit: 'Worker-A',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'inherit',
          fallbackModels: ['flash'],
          modelFamily: 'gemini',
          capabilities: ['cap:worker-a', 'fullstack'],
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
          modelFamily: 'claude-or-codex',
          capabilities: ['cap:worker-b', 'fullstack'],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    }),
    makeSub(repo, 'Judge', 'judge', {
      id: `sub:${repo.replace('/', '__')}:judge`,
      routeMode: 'ephemeral',
      rules: {
        itemKinds: ['issue', 'pr'],
        allLabels: ['stage:judge'],
        excludeLabels: ['stage:blocked', '叫停'],
      },
    }),
  ];
}

function makeTask(repo, number, overrides = {}) {
  const kind = overrides.kind || 'issue';
  const stage = overrides.stage ?? 'stage:work';
  const labels = overrides.labels ?? (stage ? [stage] : []);
  return {
    repo,
    number,
    kind,
    title: overrides.title || `Task #${number}`,
    body: overrides.body || `Body #${number}`,
    state: overrides.state || 'open',
    is_draft: false,
    is_merged: Boolean(overrides.is_merged),
    author_login: 'octocat',
    html_url:
      overrides.html_url ??
      `https://github.com/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${number}`,
    labels,
    stage,
    priority: overrides.priority ?? 'P1',
    priority_rank: overrides.priority_rank ?? 1,
    track: overrides.track ?? 'track:full',
    is_best_of_2: Boolean(overrides.is_best_of_2),
    has_winner: Boolean(overrides.has_winner),
    has_human_override: Boolean(overrides.has_human_override),
    active_leases: overrides.active_leases || {},
    updated_at_iso: new Date().toISOString(),
    updated_at_ms: overrides.updated_at_ms ?? Date.now() - 60_000,
  };
}

function makeAppState(overrides = {}) {
  return {
    version: '1.0.0',
    config: {
      version: 1,
      dispatchEnabled: true,
      pollIntervalSec: 30,
      channelPollIntervalSec: 3,
      defaultModel: 'inherit',
      defaultFallbackModels: ['flash'],
      notifyDesktop: false,
      defaultOccupancyTtlMin: 45,
      repos: [],
      subscriptions: [],
      channelAccounts: [],
      ...(overrides.config || {}),
    },
    currentConversationId: overrides.currentConversationId ?? 'conv-main',
    workspaceContext: overrides.workspaceContext ?? null,
    sessionRepo: overrides.sessionRepo ?? '',
    conversationTitles: overrides.conversationTitles || { 'conv-main': 'Main Pane' },
    channelProviders: [],
    channelAccountAvatars: {},
    channelCursors: overrides.channelCursors || [],
    channelRuntimeStatus: overrides.channelRuntimeStatus || {},
    channelInboxSummary: overrides.channelInboxSummary || {
      pendingCount: 0,
      waitingTargetCount: 0,
      failedCount: 0,
      items: [],
    },
    channelScopeGaps: {},
    taskChannelThreads: [],
    channelAppFactory: {},
    channelOAuthStatus: null,
    sidecar: overrides.sidecar || {
      running: true,
      status: 'running',
      lastTickAt: Date.now() - 5_000,
      lastError: '',
      updatedAt: Date.now() - 5_000,
      stale: false,
    },
    auth: { ok: true, login: 'octocat', error: '' },
    toolchain: {
      gh: { bin: 'gh', found: true },
      git: { bin: 'git', found: true },
      agentapi: { bin: 'agentapi', found: true },
    },
    syncStates: overrides.syncStates || {},
    tasks: overrides.tasks || [],
    occupancies: overrides.occupancies || [],
    dispatchLogs: overrides.dispatchLogs || [],
    initialFocus: overrides.initialFocus,
    ...(overrides.agentStates !== undefined ? { agentStates: overrides.agentStates } : {}),
    ...(overrides.syncSummary !== undefined ? { syncSummary: overrides.syncSummary } : {}),
  };
}

function makeStepList(currentStage, track = 'track:full', isBlocked = false) {
  const full = [
    ['stage:spec', '澄清'],
    ['stage:plan', '规划'],
    ['stage:sensor', '造测'],
    ['stage:work', '实施'],
    ['stage:judge', '验收'],
    ['stage:merge-queue', '待合并'],
  ];
  const fast = [
    ['stage:work', '实施'],
    ['stage:judge', '验收'],
    ['stage:merge-queue', '待合并'],
    ['stage:done', '已完成'],
  ];
  const base = track === 'track:fast' ? fast : full;
  const activeIdx = base.findIndex(([k]) => k === currentStage);
  const steps = base.map(([key, label], idx) => ({
    key,
    label,
    state:
      activeIdx >= 0
        ? idx < activeIdx
          ? 'done'
          : idx === activeIdx
            ? isBlocked
              ? 'blocked'
              : 'active'
            : 'pending'
        : 'pending',
  }));
  const stageLabel =
    (base.find(([k]) => k === currentStage)?.[1]) ||
    (currentStage === 'stage:blocked' ? '阻塞' : '未贴阶段');
  return {
    stepIndex: activeIdx >= 0 ? activeIdx + 1 : 0,
    totalSteps: steps.length,
    currentStage,
    stageLabel,
    isBlocked,
    steps,
  };
}

function extractCssAnimationClasses(cssText) {
  const stripped = cssText.replace(
    /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{[\s\S]*?\}\s*\}/g,
    ''
  );
  const animClasses = new Set();
  const blockRe = /([^{}@]+)\{([^{}]*)\}/g;
  let m;
  while ((m = blockRe.exec(stripped)) !== null) {
    const selector = m[1];
    const body = m[2];
    if (/\banimation(?:-name)?\s*:/.test(body) && !/\banimation\s*:\s*none\b/.test(body)) {
      for (const clsMatch of selector.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
        animClasses.add(clsMatch[1]);
      }
    }
  }
  return animClasses;
}

function isWorkstationSvg(el) {
  if (!el || el.tag !== 'svg') return false;
  const cls = String(el.props?.className || '');
  if (cls.includes('lucide')) return false;
  const vb = String(el.props?.viewBox || '');
  if (vb === '0 0 14 14' || vb === '0 0 13 12' || vb === '0 0 24 24') return false;
  return true;
}

function hasAnimationInSubtree(node, cssAnimClasses) {
  if (!node || typeof node === 'string') return false;
  const cls = String(node.props?.className || '');
  const tokens = cls.split(/\s+/).filter(Boolean);
  if (tokens.some((t) => t.startsWith('animate-') || cssAnimClasses.has(t))) {
    return true;
  }
  if (node.props?.style?.animation || node.props?.style?.animationName) {
    return true;
  }
  return (node.children || []).some((c) => hasAnimationInSubtree(c, cssAnimClasses));
}

function collectSvgs(node, out = []) {
  if (!node || typeof node === 'string') return out;
  if (node.tag === 'svg') out.push(node);
  for (const c of node.children || []) collectSvgs(c, out);
  return out;
}

function hasClassInSubtree(node, token) {
  if (!node || typeof node === 'string') return false;
  if (String(node.props?.className || '').includes(token)) return true;
  return (node.children || []).some((c) => hasClassInSubtree(c, token));
}

function findInSubtree(node, predicate, out = []) {
  if (!node || typeof node === 'string') return out;
  if (predicate(node)) out.push(node);
  for (const c of node.children || []) findInSubtree(c, predicate, out);
  return out;
}

function findSiblingExternalBtn(mainRowBtn) {
  let cur = mainRowBtn?.parent;
  for (let depth = 0; cur && depth < 4; depth++) {
    const extButtons = [];
    const walk = (n) => {
      if (!n || typeof n === 'string') return;
      if (n.tag === 'button' && n !== mainRowBtn) {
        if (
          hasClassInSubtree(n, 'lucide-external-link') ||
          /GitHub|外链|打开/i.test(String(n.props?.['aria-label'] || n.props?.title || ''))
        ) {
          extButtons.push(n);
        }
      }
      for (const c of n.children || []) walk(c);
    };
    walk(cur);
    if (extButtons.length === 1) return extButtons[0];
    if (extButtons.length > 1) return null;
    cur = cur.parent;
  }
  return null;
}

function serializeElShape(node) {
  if (!node || typeof node === 'string') return '';
  const attrs = Object.keys(node.props || {})
    .filter((k) =>
      ['viewBox', 'cx', 'cy', 'r', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height', 'd', 'points'].includes(k)
    )
    .sort()
    .map((k) => `${k}=${String(node.props[k])}`)
    .join(' ');
  const children = (node.children || []).map(serializeElShape).join('');
  return `<${node.tag}${attrs ? ' ' + attrs : ''}>${children}</${node.tag}>`;
}

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

// =====================================================================
// 1. New Module Boundaries, CSS Animations, and Dependency Guard
// =====================================================================

test('Workstation 1: required UI modules exist, globals.css defines @keyframes with prefers-reduced-motion, no Collapsible/extra runtime deps', () => {
  const requiredFiles = [
    'src/ui/components/RoleWorkstationSvg.tsx',
    'src/ui/components/RoleStationsView.tsx',
    'src/ui/components/TaskRow.tsx',
  ];
  for (const rel of requiredFiles) {
    const abs = path.join(PROJECT_ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Missing required module: ${rel}`);
  }

  const css = fs.readFileSync(path.join(PROJECT_ROOT, 'src/ui/globals.css'), 'utf8');
  assert.match(css, /@keyframes\s+[a-zA-Z0-9_-]+/, 'src/ui/globals.css must define CSS @keyframes animations');
  assert.match(
    css,
    /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/,
    'src/ui/globals.css must respect @media (prefers-reduced-motion: reduce)'
  );
  const animClasses = extractCssAnimationClasses(css);
  assert.equal(animClasses.size > 0 || /@keyframes/.test(css), true);

  const stationsSrc = fs.readFileSync(
    path.join(PROJECT_ROOT, 'src/ui/components/RoleStationsView.tsx'),
    'utf8'
  );
  assert.equal(
    stationsSrc.includes('@/components/ui/collapsible') || /\bCollapsible\b/.test(stationsSrc),
    false,
    'RoleStationsView must NOT use Collapsible (breaks Radix test stub when collapsed)'
  );

  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(
    Object.keys(pkg.dependencies || {}).sort(),
    ['@modelcontextprotocol/ext-apps', '@modelcontextprotocol/sdk', 'zod'],
    'Runtime dependencies must remain strictly the 3 approved packages'
  );
});

// =====================================================================
// 2. Pipeline Progress Contract & STAGE_META Parity
// =====================================================================

test('Workstation 2: STAGE_META supports stage:done and computeTaskPipelineProgress computes authentic track steps & blocked states', async () => {
  const env = makeTempEnv('gtd-ws-progress-');
  try {
    const ui = await loadUiHarness(env.dir);
    const stageMeta = ui.UtilsLib.STAGE_META || [];
    const doneMeta = stageMeta.find((s) => s.key === 'stage:done');
    assert.ok(doneMeta, 'STAGE_META must include stage:done');
    assert.equal(doneMeta.label, '已完成');

    const computeProgress =
      ui.StatusLib.computeTaskPipelineProgress || ui.UtilsLib.computeTaskPipelineProgress;
    assert.equal(
      typeof computeProgress,
      'function',
      'computeTaskPipelineProgress must be exported for frontend fallback progress'
    );

    const fullWork = computeProgress(makeTask('acme/app', 1, { stage: 'stage:work', track: 'track:full' }));
    assert.equal(fullWork.stepIndex, 4);
    assert.equal(fullWork.totalSteps, 6);
    assert.equal(fullWork.currentStage, 'stage:work');
    assert.equal(fullWork.stageLabel, '实施');
    assert.equal(fullWork.isBlocked, false);
    assert.deepEqual(
      fullWork.steps.map((s) => s.state),
      ['done', 'done', 'done', 'active', 'pending', 'pending']
    );

    const fastJudge = computeProgress(makeTask('acme/app', 2, { stage: 'stage:judge', track: 'track:fast' }));
    assert.equal(fastJudge.stepIndex, 2);
    assert.equal(fastJudge.totalSteps, 4);
    assert.equal(fastJudge.stageLabel, '验收');
    assert.deepEqual(
      fastJudge.steps.map((s) => s.state),
      ['done', 'active', 'pending', 'pending']
    );

    const fastSpec = computeProgress(makeTask('acme/app', 3, { stage: 'stage:spec', track: 'track:fast' }));
    assert.equal(fastSpec.stepIndex, 1);
    assert.equal(fastSpec.totalSteps, 5);
    assert.equal(fastSpec.steps[0].key, 'stage:spec');

    const humanGate = computeProgress(makeTask('acme/app', 4, { stage: 'stage:human-gate', track: 'track:full' }));
    const hgIdx = humanGate.steps.findIndex((s) => s.key === 'stage:human-gate');
    const mqIdx = humanGate.steps.findIndex((s) => s.key === 'stage:merge-queue');
    assert.ok(hgIdx >= 0 && mqIdx === hgIdx + 1, 'stage:human-gate must insert directly before stage:merge-queue');
    assert.equal(humanGate.steps[hgIdx].state, 'active');

    const doneProg = computeProgress(makeTask('acme/app', 5, { stage: 'stage:done', track: 'track:fast' }));
    assert.equal(doneProg.stepIndex, doneProg.totalSteps);
    assert.equal(doneProg.stageLabel, '已完成');
    assert.ok(doneProg.steps.every((s) => s.state === 'done'));

    const blockedProg = computeProgress(
      makeTask('acme/app', 6, {
        stage: 'stage:blocked',
        labels: ['stage:work', 'stage:blocked'],
        track: 'track:full',
      })
    );
    assert.equal(blockedProg.isBlocked, true);
    assert.ok(blockedProg.steps.some((s) => s.state === 'blocked'));

    const pausedProg = computeProgress(
      makeTask('acme/app', 7, {
        stage: 'stage:work',
        labels: ['stage:work', '叫停'],
        track: 'track:full',
      })
    );
    assert.equal(pausedProg.isBlocked, true);
    assert.ok(pausedProg.steps.some((s) => s.state === 'blocked'));
  } finally {
    env.cleanup();
  }
});

// =====================================================================
// 3. TasksView Sync Bar, View Switcher, tablist[0] Preservation & Search
// =====================================================================

test('Workstation 3: TasksView renders readonly sync bar, defaults to 角色工位, preserves tablist[0], and filters/searches both views', async () => {
  const env = makeTempEnv('gtd-ws-view-switch-');
  try {
    const ui = await loadUiHarness(env.dir);
    const subs = makeFactorySubs('acme/app');
    const tasks = [
      makeTask('acme/app', 101, { title: 'Work Active Task', stage: 'stage:work' }),
      makeTask('acme/app', 102, { title: 'Paused Task', stage: 'stage:work', labels: ['stage:work', '叫停'] }),
      makeTask('acme/app', 103, { title: 'Blocked Task', stage: 'stage:blocked', labels: ['stage:blocked'] }),
    ];
    const now = Date.now();
    const agentStates = [
      {
        subscriptionId: subs[0].id,
        repo: 'acme/app',
        unit: 'Control',
        name: 'Control',
        role: 'control',
        routeMode: 'per-role',
        enabled: true,
        model: 'inherit',
        conversationId: 'conv-ctrl',
        maxConcurrent: 1,
        status: 'idle',
        busyCount: 0,
        idleCount: 1,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [],
        pendingTasks: [
          {
            number: 103,
            kind: 'issue',
            title: 'Blocked Task',
            htmlUrl: tasks[2].html_url,
            stage: 'stage:blocked',
            priority: 'P1',
            priorityRank: 1,
            queuedBusy: false,
            updatedAtMs: tasks[2].updated_at_ms,
            progress: makeStepList('stage:blocked', 'track:full', true),
          },
        ],
        pendingInboxCount: 0,
        pendingCount: 1,
      },
      {
        subscriptionId: subs[1].id,
        repo: 'acme/app',
        unit: 'Planner',
        name: 'Planner',
        role: 'planner',
        routeMode: 'ephemeral',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'idle',
        busyCount: 0,
        idleCount: 1,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
      {
        subscriptionId: subs[2].id,
        repo: 'acme/app',
        unit: 'Sensor',
        name: 'Sensor',
        role: 'sensor',
        routeMode: 'ephemeral',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'idle',
        busyCount: 0,
        idleCount: 1,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
      {
        subscriptionId: subs[3].id,
        repo: 'acme/app',
        unit: 'Worker',
        name: 'Worker Pool',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'busy',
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
            status: 'busy',
            activeTasks: [
              {
                number: 101,
                kind: 'issue',
                title: 'Work Active Task',
                htmlUrl: tasks[0].html_url,
                stage: 'stage:work',
                priority: 'P1',
                slot: 'default',
                unit: 'Worker-A',
                memberId: 'worker-a',
                acquiredAt: now - 120_000,
                expiresAt: now + 600_000,
                progress: makeStepList('stage:work', 'track:full', false),
              },
            ],
          },
          {
            memberId: 'worker-b',
            unit: 'Worker-B',
            windowMode: 'ephemeral',
            conversationId: '',
            model: 'inherit',
            modelFamily: 'claude-or-codex',
            capabilities: [],
            maxConcurrent: 1,
            enabled: true,
            status: 'idle',
            activeTasks: [],
          },
        ],
        activeTasks: [
          {
            number: 101,
            kind: 'issue',
            title: 'Work Active Task',
            htmlUrl: tasks[0].html_url,
            stage: 'stage:work',
            priority: 'P1',
            slot: 'default',
            unit: 'Worker-A',
            memberId: 'worker-a',
            acquiredAt: now - 120_000,
            expiresAt: now + 600_000,
            progress: makeStepList('stage:work', 'track:full', false),
          },
        ],
        pendingTasks: [
          {
            number: 102,
            kind: 'issue',
            title: 'Paused Task',
            htmlUrl: tasks[1].html_url,
            stage: 'stage:work',
            priority: 'P1',
            priorityRank: 1,
            queuedBusy: false,
            updatedAtMs: tasks[1].updated_at_ms,
            progress: makeStepList('stage:work', 'track:full', true),
          },
        ],
        pendingInboxCount: 0,
        pendingCount: 1,
      },
      {
        subscriptionId: subs[4].id,
        repo: 'acme/app',
        unit: 'Judge',
        name: 'Judge',
        role: 'judge',
        routeMode: 'ephemeral',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'busy',
        busyCount: 1,
        idleCount: 0,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
    ];
    const syncSummary = {
      githubLastPollAt: now - 10_000,
      sidecarLastTickAt: now - 5_000,
      sidecarRunning: true,
      channelLastPollAt: now - 25_000,
      activeAgentCount: 2,
      totalAgentCount: 5,
    };

    const mounted = ui.__mount(
      (props) =>
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.TasksView, props)
        ),
      {
        repo: 'acme/app',
        tasks,
        subscriptions: subs,
        agentStates,
        syncSummary,
        onInspectTask: () => {},
        onSyncNow: () => {},
        onOpenExternalUrl: () => {},
      }
    );

    const text = mounted.textOf();
    assert.match(text, /GitHub|GH/i, 'Sync summary bar must show GitHub sync timestamp');
    assert.match(text, /Slack/i, 'Sync summary bar must show Slack sync timestamp');
    assert.match(text, /2\s*\/\s*5/, 'Sync summary bar must show active/total agent ratio 2/5');
    assert.equal(
      mounted.findAll((el) => el.props?.['aria-label'] === '同步 GitHub 任务').length,
      0,
      'TasksView sync bar must stay readonly and not duplicate AppHeader sync button'
    );

    const tablist0 = mounted.findAll((el) => el.props?.role === 'tablist')[0];
    assert.ok(tablist0, 'Filter Tabs must remain first role="tablist"');
    assert.ok(mounted.textOf(tablist0).includes('全部 3'));
    assert.ok(
      mounted.textOf(tablist0).includes('阻塞 2'),
      'Blocked count must include both stage:blocked and 叫停 label tasks'
    );

    const modeGroup = mounted.findAll(
      (el) =>
        el.props?.role === 'group' &&
        mounted.textOf(el).includes('工位') &&
        mounted.textOf(el).includes('阶段')
    )[0];
    assert.ok(modeGroup, 'View mode switcher must render inside role="group"');

    assert.ok(text.includes('Worker-A'), 'Default view must be 角色工位');

    const blockedTrigger = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('阻塞 2')
    )[0];
    assert.ok(blockedTrigger);
    mounted.clickElement(blockedTrigger);
    const blockedViewText = mounted.textOf();
    assert.equal(blockedViewText.includes('Work Active Task'), false, 'Blocked filter must hide non-blocked active task');
    assert.ok(blockedViewText.includes('Blocked Task'));
    assert.ok(blockedViewText.includes('Paused Task'));

    const allTrigger = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('全部 3')
    )[0];
    mounted.clickElement(allTrigger);
    assert.ok(mounted.textOf().includes('Work Active Task'));

    const stageBtn = findInSubtree(
      modeGroup,
      (el) => el.tag === 'button' && mounted.textOf(el).includes('阶段')
    )[0];
    assert.ok(stageBtn);
    mounted.clickElement(stageBtn);
    const stageViewText = mounted.textOf();
    assert.ok(stageViewText.includes('实施'), 'Stage list view must render stage section headers');
    assert.ok(stageViewText.includes('Work Active Task'));

    const searchBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '搜索任务'
    )[0];
    assert.ok(searchBtn);
    mounted.clickElement(searchBtn);
    const input = mounted.findAll((el) => el.tag === 'input')[0];
    assert.ok(input);
    mounted.changeValue(input, '#103');
    assert.equal(mounted.textOf().includes('Work Active Task'), false);
    assert.ok(mounted.textOf().includes('Blocked Task'));

    mounted.update({
      repo: 'acme/app',
      tasks,
      subscriptions: subs,
      agentStates,
      syncSummary,
      onInspectTask: () => {},
      onSyncNow: () => {},
      onOpenExternalUrl: () => {},
    });
    const inputSameRepo = mounted.findAll((el) => el.tag === 'input')[0];
    assert.equal(inputSameRepo?.props?.value, '#103', 'Search query must persist across same-repo polling');

    mounted.update({
      repo: 'acme/other',
      tasks: [makeTask('acme/other', 201, { title: 'Other Repo Task' })],
      subscriptions: makeFactorySubs('acme/other'),
      onInspectTask: () => {},
      onSyncNow: () => {},
      onOpenExternalUrl: () => {},
    });
    assert.ok(mounted.textOf().includes('Other Repo Task'), 'Repo change must reset search filter');

    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

// =====================================================================
// 4. Factory 5 Roles + Custom, SVG Animations, Pool Members, Collapse & Fold
// =====================================================================

test('Workstation 4: renders all 5 Factory roles + custom, animated vs idle SVGs, Worker Pool members, idle collapse, and >3 task folding', async () => {
  const env = makeTempEnv('gtd-ws-stations-');
  try {
    const ui = await loadUiHarness(env.dir);
    const css = fs.readFileSync(path.join(PROJECT_ROOT, 'src/ui/globals.css'), 'utf8');
    const cssAnimClasses = extractCssAnimationClasses(css);
    const subs = [
      ...makeFactorySubs('acme/app'),
      makeSub('acme/app', 'SecurityBot', 'custom', {
        id: 'sub:acme__app:custom-sec',
        routeMode: 'ephemeral',
        rules: { itemKinds: ['pr'], allLabels: ['sec:review'] },
      }),
      makeSub('acme/app', 'DisabledRole', 'custom', {
        id: 'sub:acme__app:disabled',
        enabled: false,
        routeMode: 'ephemeral',
      }),
    ];

    const now = Date.now();
    const sensorPendingTasks = [1, 2, 3, 4, 5].map((n) =>
      makeTask('acme/app', 300 + n, { title: `Sensor Spec ${n}`, stage: 'stage:sensor' })
    );
    const activePlannerTask = makeTask('acme/app', 201, { title: 'Plan Architecture', stage: 'stage:plan' });
    const activeWorkerTask = makeTask('acme/app', 401, { title: 'Implement Station UI', stage: 'stage:work' });
    const activeJudgeTask = makeTask('acme/app', 501, {
      kind: 'pr',
      title: 'Verify Station PR',
      stage: 'stage:judge',
    });
    const customTask = makeTask('acme/app', 601, {
      kind: 'pr',
      title: 'Security Audit PR',
      stage: 'stage:judge',
      labels: ['sec:review'],
    });

    const tasks = [
      activePlannerTask,
      ...sensorPendingTasks,
      activeWorkerTask,
      activeJudgeTask,
      customTask,
    ];

    const makeAgentStates = ({ allBusy = false } = {}) => [
      {
        subscriptionId: subs[0].id,
        repo: 'acme/app',
        unit: 'Control',
        name: 'Control',
        role: 'control',
        routeMode: 'per-role',
        enabled: true,
        model: 'inherit',
        conversationId: 'conv-ctrl',
        maxConcurrent: 1,
        status: allBusy ? 'busy' : 'idle',
        claimedInboxCount: allBusy ? 1 : 0,
        busyCount: allBusy ? 1 : 0,
        idleCount: allBusy ? 0 : 1,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
      {
        subscriptionId: subs[1].id,
        repo: 'acme/app',
        unit: 'Planner',
        name: 'Planner',
        role: 'planner',
        routeMode: 'ephemeral',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'busy',
        busyCount: 1,
        idleCount: 0,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [
          {
            number: 201,
            kind: 'issue',
            title: activePlannerTask.title,
            htmlUrl: activePlannerTask.html_url,
            stage: 'stage:plan',
            priority: 'P1',
            slot: 'default',
            unit: 'Planner',
            acquiredAt: now - 125_000,
            expiresAt: now + 600_000,
            progress: makeStepList('stage:plan', 'track:full', false),
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
      {
        subscriptionId: subs[2].id,
        repo: 'acme/app',
        unit: 'Sensor',
        name: 'Sensor',
        role: 'sensor',
        routeMode: 'ephemeral',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: allBusy ? 'busy' : 'idle',
        busyCount: allBusy ? 1 : 0,
        idleCount: allBusy ? 0 : 1,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: allBusy
          ? [
              {
                number: 301,
                kind: 'issue',
                title: sensorPendingTasks[0].title,
                htmlUrl: sensorPendingTasks[0].html_url,
                stage: 'stage:sensor',
                priority: 'P1',
                slot: 'default',
                unit: 'Sensor',
                acquiredAt: now - 60_000,
                expiresAt: now + 600_000,
                progress: makeStepList('stage:sensor', 'track:full', false),
              },
            ]
          : [],
        pendingTasks: sensorPendingTasks.map((t, idx) => ({
          number: t.number,
          kind: 'issue',
          title: t.title,
          htmlUrl: t.html_url,
          stage: t.stage,
          priority: 'P1',
          priorityRank: 1,
          queuedBusy: idx === 0 && !allBusy,
          updatedAtMs: t.updated_at_ms,
          progress: makeStepList('stage:sensor', 'track:full', false),
        })),
        pendingInboxCount: 0,
        pendingCount: sensorPendingTasks.length,
      },
      {
        subscriptionId: subs[3].id,
        repo: 'acme/app',
        unit: 'Worker',
        name: 'Worker Pool',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'busy',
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
            status: 'busy',
            activeTasks: [
              {
                number: 401,
                kind: 'issue',
                title: activeWorkerTask.title,
                htmlUrl: activeWorkerTask.html_url,
                stage: 'stage:work',
                priority: 'P1',
                slot: 'default',
                unit: 'Worker-A',
                memberId: 'worker-a',
                acquiredAt: now - 425_000,
                expiresAt: now + 600_000,
                progress: makeStepList('stage:work', 'track:full', false),
              },
            ],
          },
          {
            memberId: 'worker-b',
            unit: 'Worker-B',
            windowMode: 'ephemeral',
            conversationId: '',
            model: 'inherit',
            modelFamily: 'claude-or-codex',
            capabilities: [],
            maxConcurrent: 1,
            enabled: true,
            status: 'idle',
            activeTasks: [],
          },
        ],
        activeTasks: [
          {
            number: 401,
            kind: 'issue',
            title: activeWorkerTask.title,
            htmlUrl: activeWorkerTask.html_url,
            stage: 'stage:work',
            priority: 'P1',
            slot: 'default',
            unit: 'Worker-A',
            memberId: 'worker-a',
            acquiredAt: now - 425_000,
            expiresAt: now + 600_000,
            progress: makeStepList('stage:work', 'track:full', false),
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
      {
        subscriptionId: subs[4].id,
        repo: 'acme/app',
        unit: 'Judge',
        name: 'Judge',
        role: 'judge',
        routeMode: 'ephemeral',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'busy',
        busyCount: 1,
        idleCount: 0,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [
          {
            number: 501,
            kind: 'pr',
            title: activeJudgeTask.title,
            htmlUrl: activeJudgeTask.html_url,
            stage: 'stage:judge',
            priority: 'P1',
            slot: 'default',
            unit: 'Judge',
            acquiredAt: now - 90_000,
            expiresAt: now + 600_000,
            progress: makeStepList('stage:judge', 'track:full', false),
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
      {
        subscriptionId: subs[5].id,
        repo: 'acme/app',
        unit: 'SecurityBot',
        name: 'SecurityBot',
        role: 'custom',
        routeMode: 'ephemeral',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'busy',
        busyCount: 1,
        idleCount: 0,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [
          {
            number: 601,
            kind: 'pr',
            title: customTask.title,
            htmlUrl: customTask.html_url,
            stage: 'stage:judge',
            priority: 'P1',
            slot: 'default',
            unit: 'SecurityBot',
            acquiredAt: now - 30_000,
            expiresAt: now + 600_000,
            progress: makeStepList('stage:judge', 'track:full', false),
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
      {
        subscriptionId: subs[6].id,
        repo: 'acme/app',
        unit: 'DisabledRole',
        name: 'DisabledRole',
        role: 'custom',
        routeMode: 'ephemeral',
        enabled: false,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'disabled',
        busyCount: 0,
        idleCount: 0,
        readyCount: 0,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
    ];

    const mounted = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TasksView, props)),
      {
        repo: 'acme/app',
        tasks,
        subscriptions: subs,
        agentStates: makeAgentStates({ allBusy: false }),
        onInspectTask: () => {},
        onSyncNow: () => {},
        onOpenExternalUrl: () => {},
      }
    );

    const text = mounted.textOf();
    for (const label of ['Control', 'Planner', 'Sensor', 'Worker-A', 'Worker-B', 'Judge', 'SecurityBot']) {
      assert.ok(text.includes(label), `RoleStationsView must render role/member ${label}`);
    }
    assert.equal(
      text.includes('当前空闲，等待任务触发'),
      false,
      'Idle role/member Tabs must remain compact without placeholder card'
    );

    // Compact SVG size check (default sm -> h-6 w-10, no h-10 w-16)
    const initialSvgs = mounted.findAll(isWorkstationSvg);
    assert.ok(initialSvgs.length >= 4, 'Busy role/member Tabs must render workstation SVGs while collapsed');
    for (const svg of initialSvgs) {
      const cls = String(svg.props?.className || '');
      assert.ok(cls.includes('h-6') && cls.includes('w-10'), `Expected compact h-6 w-10 SVG, got: ${cls}`);
      assert.equal(cls.includes('h-10 w-16'), false, `RoleWorkstationSvg must not use oversized h-10 w-16: ${cls}`);
    }

    // Active roles & Pool members start collapsed yet display active task, progress, elapsed time & external link on Tab
    for (const [roleLabel, taskTitle] of [
      ['Planner', 'Plan Architecture'],
      ['Worker-A', 'Implement Station UI'],
      ['Judge', 'Verify Station PR'],
      ['SecurityBot', 'Security Audit PR'],
    ]) {
      const toggle = mounted.findAll(
        (el) =>
          el.tag === 'button' &&
          el.props?.['aria-expanded'] !== undefined &&
          mounted.textOf(el).includes(roleLabel)
      )[0];
      assert.ok(toggle, `${roleLabel} toggle button must exist`);
      assert.equal(toggle.props['aria-expanded'], false, `${roleLabel} must start collapsed`);
      assert.ok(text.includes(taskTitle), `${roleLabel} active task "${taskTitle}" must be visible in Tab while collapsed`);
    }
    assert.ok(text.includes('4/6'), 'Worker-A active task must display real step progress 4/6 while collapsed');
    assert.ok(text.includes('实施'));
    assert.match(text, /7m|07:0|已耗时|已运行/, 'Busy workstation must display elapsed time while collapsed');
    assert.ok(
      mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '在 GitHub 打开 #401').length === 1,
      'Collapsed Worker-A Tab must expose GitHub external link button for active task #401'
    );

    // Expanding Planner must NOT duplicate ActiveWorkstationCard / #201 inside expanded drawer
    const plannerToggle = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-expanded'] !== undefined &&
        mounted.textOf(el).includes('Planner')
    )[0];
    mounted.clickElement(plannerToggle);
    const plannerToggleAfter = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-expanded'] !== undefined &&
        mounted.textOf(el).includes('Planner')
    )[0];
    assert.equal(plannerToggleAfter.props['aria-expanded'], true);
    const plannerCardEl = plannerToggleAfter?.parent;
    assert.ok(plannerCardEl);
    assert.equal(
      findInSubtree(plannerCardEl, isWorkstationSvg).length,
      1,
      'Expanded Planner card must render ActiveWorkstationCard SVG only once (no duplicate in expanded drawer)'
    );
    assert.equal(
      findInSubtree(
        plannerCardEl,
        (el) => el.tag === 'button' && mounted.textOf(el).includes('Plan Architecture')
      ).length,
      1,
      'Expanded Planner card must not duplicate active task in expanded drawer'
    );
    assert.ok(mounted.textOf(plannerCardEl).includes('暂无待处理任务'));

    // Expanding Worker-A must NOT duplicate ActiveWorkstationCard / #401 inside expanded drawer
    const workerAToggle = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-expanded'] !== undefined &&
        mounted.textOf(el).includes('Worker-A')
    )[0];
    mounted.clickElement(workerAToggle);
    const workerAToggleAfter = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-expanded'] !== undefined &&
        mounted.textOf(el).includes('Worker-A')
    )[0];
    assert.equal(workerAToggleAfter.props['aria-expanded'], true);
    const workerACardEl = workerAToggleAfter?.parent;
    assert.ok(workerACardEl);
    assert.equal(
      findInSubtree(workerACardEl, isWorkstationSvg).length,
      1,
      'Expanded Worker-A card must not duplicate ActiveWorkstationCard SVG'
    );
    assert.ok(mounted.textOf(workerACardEl).includes('暂无待处理任务'));

    const ctrlToggle = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-expanded'] !== undefined &&
        mounted.textOf(el).includes('Control')
    )[0];
    assert.ok(ctrlToggle, 'Idle 0-task Control must render collapsible header button');
    assert.equal(ctrlToggle.props['aria-expanded'], false);

    mounted.clickElement(ctrlToggle);
    const ctrlToggleAfter = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-expanded'] !== undefined &&
        mounted.textOf(el).includes('Control')
    )[0];
    assert.equal(ctrlToggleAfter.props['aria-expanded'], true);
    const ctrlCardEl = (() => {
      let cur = ctrlToggleAfter?.parent;
      while (cur && mounted.textOf(cur).includes('Planner')) {
        cur = null;
      }
      return ctrlToggleAfter?.parent;
    })();
    if (ctrlCardEl) {
      assert.ok(mounted.textOf(ctrlCardEl).includes('暂无待处理任务'));
      const idleSvgs = findInSubtree(ctrlCardEl, isWorkstationSvg);
      assert.equal(
        idleSvgs.some((svg) => hasAnimationInSubtree(svg, cssAnimClasses)),
        false,
        'Expanded idle Control workstation SVG must NOT play busy animation'
      );
    }

    // Sensor starts collapsed (pendingTasks hidden until expanded)
    const sensorToggle = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-expanded'] !== undefined &&
        mounted.textOf(el).includes('Sensor')
    )[0];
    assert.ok(sensorToggle);
    assert.equal(sensorToggle.props['aria-expanded'], false, 'Sensor pending list must start collapsed');
    assert.ok(mounted.textOf(sensorToggle).includes('5 待办'));
    assert.equal(text.includes('Sensor Spec 1'), false, 'Sensor pending tasks must stay hidden while collapsed');

    mounted.clickElement(sensorToggle);
    const sensorExpandedText = mounted.textOf();
    assert.ok(sensorExpandedText.includes('Sensor Spec 1'));
    assert.ok(sensorExpandedText.includes('Sensor Spec 3'));
    assert.equal(sensorExpandedText.includes('Sensor Spec 4'), false, '>3 tasks must fold 4th+ tasks by default');
    assert.ok(sensorExpandedText.includes('排队中'), 'queuedBusy pending task must render 排队中 badge');
    const expandMoreBtn = mounted.findAll(
      (el) => el.tag === 'button' && /展开其余\s*2\s*条/.test(mounted.textOf(el))
    )[0];
    assert.ok(expandMoreBtn, 'Must render 展开其余 2 条 button');
    mounted.clickElement(expandMoreBtn);
    assert.ok(mounted.textOf().includes('Sensor Spec 4'));
    assert.ok(mounted.textOf().includes('Sensor Spec 5'));

    mounted.update({
      repo: 'acme/app',
      tasks,
      subscriptions: subs,
      agentStates: makeAgentStates({ allBusy: true }),
      onInspectTask: () => {},
      onSyncNow: () => {},
      onOpenExternalUrl: () => {},
    });
    const workstationSvgs = mounted.findAll(isWorkstationSvg);
    const animatedSvgs = workstationSvgs.filter(
      (svg) =>
        hasAnimationInSubtree(svg, cssAnimClasses) ||
        hasAnimationInSubtree(svg.parent, cssAnimClasses)
    );
    assert.ok(
      animatedSvgs.length >= 6,
      `Expected animated workstation SVGs for all 6 busy roles (5 core + custom), got ${animatedSvgs.length}`
    );
    const uniqueShapes = new Set(animatedSvgs.map(serializeElShape));
    assert.ok(
      uniqueShapes.size >= 5,
      `Expected distinct SVG scenes per role, got ${uniqueShapes.size}`
    );

    const disabledCard = mounted.findAll(
      (el) => el.tag === 'div' && mounted.textOf(el).includes('DisabledRole')
    );
    for (const node of disabledCard) {
      if (mounted.textOf(node).includes('Planner')) continue;
      assert.equal(mounted.textOf(node).includes('忙碌'), false, 'Disabled role must never be busy');
    }

    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

// =====================================================================
// 5. Dual-Entry Clicks, ExternalLink stopPropagation, Hydration & Issue/PR Icons
// =====================================================================

test('Workstation 5: dual-entry clicks open TaskSheet or GitHub URL with stopPropagation, hydrate missing tasks, synthesize fallback URLs, and distinguish Issue vs PR', async () => {
  const env = makeTempEnv('gtd-ws-dual-entry-');
  try {
    const ui = await loadUiHarness(env.dir);
    const subs = makeFactorySubs('acme/app');
    const task401 = makeTask('acme/app', 401, { kind: 'issue', title: 'Active Worker Issue', stage: 'stage:work' });
    const task301 = makeTask('acme/app', 301, { kind: 'pr', title: 'Pending Sensor PR', stage: 'stage:sensor' });
    const now = Date.now();

    const agentStates = [
      {
        subscriptionId: subs[2].id,
        repo: 'acme/app',
        unit: 'Sensor',
        name: 'Sensor',
        role: 'sensor',
        routeMode: 'ephemeral',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'idle',
        busyCount: 0,
        idleCount: 1,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [],
        pendingTasks: [
          {
            number: 301,
            kind: 'pr',
            title: 'Pending Sensor PR',
            htmlUrl: task301.html_url,
            stage: 'stage:sensor',
            priority: 'P1',
            priorityRank: 1,
            queuedBusy: false,
            updatedAtMs: task301.updated_at_ms,
            progress: makeStepList('stage:sensor'),
          },
          {
            number: 999,
            kind: 'pr',
            title: 'Detached PR Not In Tasks',
            htmlUrl: '',
            stage: 'stage:sensor',
            priority: 'P2',
            priorityRank: 2,
            queuedBusy: false,
            updatedAtMs: now - 10_000,
            progress: makeStepList('stage:sensor'),
          },
          {
            number: 998,
            kind: 'issue',
            title: 'Detached Issue Not In Tasks',
            htmlUrl: '',
            stage: 'stage:sensor',
            priority: 'P2',
            priorityRank: 2,
            queuedBusy: false,
            updatedAtMs: now - 20_000,
            progress: makeStepList('stage:sensor'),
          },
        ],
        pendingInboxCount: 0,
        pendingCount: 3,
      },
      {
        subscriptionId: subs[3].id,
        repo: 'acme/app',
        unit: 'Worker',
        name: 'Worker Pool',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'busy',
        busyCount: 1,
        idleCount: 0,
        readyCount: 1,
        totalMembers: 1,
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
            status: 'busy',
            activeTasks: [
              {
                number: 401,
                kind: 'issue',
                title: task401.title,
                htmlUrl: task401.html_url,
                stage: 'stage:work',
                priority: 'P1',
                slot: 'default',
                unit: 'Worker-A',
                memberId: 'worker-a',
                acquiredAt: now - 100_000,
                expiresAt: now + 600_000,
                progress: makeStepList('stage:work'),
              },
            ],
          },
        ],
        activeTasks: [
          {
            number: 401,
            kind: 'issue',
            title: task401.title,
            htmlUrl: task401.html_url,
            stage: 'stage:work',
            priority: 'P1',
            slot: 'default',
            unit: 'Worker-A',
            memberId: 'worker-a',
            acquiredAt: now - 100_000,
            expiresAt: now + 600_000,
            progress: makeStepList('stage:work'),
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
    ];

    const inspected = [];
    const openedByNumber = [];
    const externalUrls = [];

    const mounted = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TasksView, props)),
      {
        repo: 'acme/app',
        tasks: [task401, task301],
        subscriptions: subs,
        agentStates,
        onInspectTask: (t) => inspected.push(t),
        onOpenTaskByNumber: (repo, num) => openedByNumber.push({ repo, num }),
        onOpenExternalUrl: (url) => externalUrls.push(url),
        onSyncNow: () => {},
      }
    );

    function hasButtonAncestor(n) {
      let cur = n;
      while (cur) {
        if (cur.tag === 'button') return true;
        cur = cur.parent;
      }
      return false;
    }
    const nestedButtons = mounted.findAll(
      (el) => el.tag === 'button' && el.parent && hasButtonAncestor(el.parent)
    );
    assert.equal(nestedButtons.length, 0, 'Must never nest <button> inside <button>');

    // 0. Worker-A active task #401 dual entry on collapsed Tab does NOT trigger expand
    const workerAToggleBefore = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-expanded'] !== undefined &&
        mounted.textOf(el).includes('Worker-A')
    )[0];
    assert.ok(workerAToggleBefore);
    assert.equal(workerAToggleBefore.props['aria-expanded'], false);

    const workerTaskBtn = mounted.findAll(
      (el) =>
        (el.tag === 'button' || el.props?.role === 'button') &&
        typeof el.props?.onClick === 'function' &&
        el.props?.['aria-expanded'] === undefined &&
        mounted.textOf(el).includes('Active Worker Issue')
    )[0];
    assert.ok(workerTaskBtn, 'Busy workstation card task #401 must be clickable on collapsed Tab');
    const extBtn401 = findSiblingExternalBtn(workerTaskBtn);
    assert.ok(extBtn401, 'Busy workstation active task #401 must render ExternalLink button');
    const res401Ext = mounted.clickElement(extBtn401);
    assert.equal(res401Ext.stopped, true);
    assert.deepEqual(externalUrls, [task401.html_url]);
    assert.equal(inspected.length, 0);

    mounted.clickElement(workerTaskBtn);
    assert.equal(inspected.length, 1);
    assert.equal(inspected[0].number, 401);
    const workerAToggleAfter = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-expanded'] !== undefined &&
        mounted.textOf(el).includes('Worker-A')
    )[0];
    assert.equal(
      workerAToggleAfter.props['aria-expanded'],
      false,
      'Clicking #401 or ExternalLink on Tab must NOT toggle Worker-A expand state'
    );

    // Expand Sensor to inspect pending TaskRows (#301, #999, #998)
    const sensorToggle = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-expanded'] !== undefined &&
        mounted.textOf(el).includes('Sensor')
    )[0];
    assert.ok(sensorToggle);
    assert.equal(sensorToggle.props['aria-expanded'], false);
    mounted.clickElement(sensorToggle);

    // 1. Distinct icons on TaskRow for Issue (#998) vs PR (#301)
    const prRowBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('Pending Sensor PR')
    )[0];
    const issueTaskRowBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('Detached Issue Not In Tasks')
    )[0];
    assert.ok(prRowBtn && issueTaskRowBtn);
    assert.equal(
      hasClassInSubtree(prRowBtn, 'lucide-git-pull-request'),
      true,
      'PR TaskRow must render GitPullRequest icon'
    );
    const issueSvgs = collectSvgs(issueTaskRowBtn);
    const prSvgs = collectSvgs(prRowBtn);
    assert.ok(issueSvgs.length > 0, 'Issue TaskRow must render an explicit Issue icon');
    assert.notDeepEqual(
      issueSvgs.map((s) => s.props?.className),
      prSvgs.map((s) => s.props?.className),
      'Issue and PR TaskRows must have visually distinct icons'
    );

    // 2. Click main button on #301 -> calls onInspectTask with full TaskItem
    mounted.clickElement(prRowBtn);
    assert.equal(inspected.length, 2);
    assert.equal(inspected[1].number, 301);
    assert.equal(inspected[1].body, task301.body);
    assert.deepEqual(externalUrls, [task401.html_url]);

    // 3. Click ExternalLink button on #301 -> calls onOpenExternalUrl ONLY (stopPropagation)
    const extBtn301 = findSiblingExternalBtn(prRowBtn);
    assert.ok(extBtn301, 'TaskRow for #301 must render sibling ExternalLink button');
    const res301 = mounted.clickElement(extBtn301);
    assert.equal(res301.stopped, true, 'ExternalLink click must call stopPropagation()');
    assert.deepEqual(externalUrls, [task401.html_url, task301.html_url]);
    assert.equal(inspected.length, 2, 'ExternalLink click must NOT trigger onInspectTask');

    // 4. Detached task #999 (not in tasks, htmlUrl='') -> main click triggers onOpenTaskByNumber, ext click builds /pull/999
    const row999Btn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('Detached PR Not In Tasks')
    )[0];
    assert.ok(row999Btn);
    mounted.clickElement(row999Btn);
    assert.equal(inspected.length, 2, 'Missing task must NOT pass fabricated partial TaskItem to onInspectTask');
    assert.deepEqual(openedByNumber, [{ repo: 'acme/app', num: 999 }]);

    const extBtn999 = findSiblingExternalBtn(row999Btn);
    assert.ok(extBtn999);
    mounted.clickElement(extBtn999);
    assert.equal(externalUrls[externalUrls.length - 1], 'https://github.com/acme/app/pull/999');

    const extBtn998 = findSiblingExternalBtn(issueTaskRowBtn);
    assert.ok(extBtn998);
    mounted.clickElement(extBtn998);
    assert.equal(externalUrls[externalUrls.length - 1], 'https://github.com/acme/app/issues/998');

    // 5. Stage List mode shares TaskRow with ExternalLink button
    const modeGroup = mounted.findAll(
      (el) =>
        el.props?.role === 'group' &&
        mounted.textOf(el).includes('工位') &&
        mounted.textOf(el).includes('阶段')
    )[0];
    assert.ok(modeGroup);
    const stageModeBtn = findInSubtree(
      modeGroup,
      (el) => el.tag === 'button' && mounted.textOf(el).includes('阶段')
    )[0];
    mounted.clickElement(stageModeBtn);
    const stagePrBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('Pending Sensor PR')
    )[0];
    const stageExt301 = findSiblingExternalBtn(stagePrBtn);
    assert.ok(stageExt301, 'Stage list view must reuse TaskRow with ExternalLink button');
    mounted.clickElement(stageExt301);
    assert.equal(externalUrls[externalUrls.length - 1], task301.html_url);
    assert.equal(inspected.length, 2);

    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

// =====================================================================
// 6. Safe Fallback Without agentStates/syncSummary, Control 0-task Busy & Edge States
// =====================================================================

test('Workstation 6: degrades safely without agentStates/syncSummary, handles Control 0-task busy, matchAllOpen, unmatched tasks, and empty 2-role repos', async () => {
  const env = makeTempEnv('gtd-ws-fallback-');
  const browser = setupMockBrowserEnv();
  try {
    const ui = await loadUiHarness(env.dir);
    const css = fs.readFileSync(path.join(PROJECT_ROOT, 'src/ui/globals.css'), 'utf8');
    const cssAnimClasses = extractCssAnimationClasses(css);

    // 6a. Standalone TasksView without agentStates / syncSummary
    const subs = makeFactorySubs('acme/app');
    subs[0].conversationId = ''; // Control per-role unbound
    const tasks = [
      makeTask('acme/app', 401, { title: 'Worker Occupied Task', stage: 'stage:work' }),
      makeTask('acme/app', 301, { title: 'Sensor Blocked Task', stage: 'stage:sensor', labels: ['stage:sensor', 'stage:blocked'] }),
      makeTask('acme/app', 302, { title: 'Sensor Paused Task', stage: 'stage:sensor', labels: ['stage:sensor', '叫停'] }),
      makeTask('acme/app', 888, { title: 'Unmatched Stage Task', stage: 'stage:custom-triage', labels: ['stage:custom-triage'] }),
    ];
    const occupancies = [
      {
        member_id: 'worker-a',
        subscription_id: subs[3].id,
        repo: 'acme/app',
        number: 401,
        slot: 'default',
        conversation_id: 'conv-wa',
        unit: 'Worker-A',
        acquired_at: Date.now() - 180_000,
        expires_at: Date.now() + 600_000,
        status: 'busy',
      },
    ];

    const fallbackMounted = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TasksView, props)),
      {
        repo: 'acme/app',
        tasks,
        subscriptions: subs,
        occupancies,
        onInspectTask: () => {},
        onSyncNow: () => {},
      }
    );
    const fbText = fallbackMounted.textOf();
    assert.ok(fbText.includes('Worker-A'), 'Fallback derivation must show Worker-A');
    assert.ok(fbText.includes('Worker Occupied Task'), 'Fallback must derive Worker-A active task from occupancies');
    assert.ok(fbText.includes('待绑定'), 'Unbound per-role Control must reflect unbound status');
    assert.ok(
      fbText.includes('Unmatched Stage Task'),
      'Open tasks matching no subscription must render in bottom fallback section'
    );
    const sensorHeaderBtn = fallbackMounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-expanded'] !== undefined &&
        fallbackMounted.textOf(el).includes('Sensor')
    )[0];
    assert.ok(sensorHeaderBtn, 'Sensor role header button must exist');
    assert.equal(
      sensorHeaderBtn.props['aria-expanded'],
      false,
      'Sensor with only stage:blocked / 叫停 tasks must have 0 pending tasks and stay collapsed'
    );
    fallbackMounted.unmount();

    // 6b. Control busy with 0 activeTasks (claimedInboxCount > 0 + pendingInboxCount > 0)
    const ctrlSub = subs[0];
    const ctrlBusyMounted = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TasksView, props)),
      {
        repo: 'acme/app',
        tasks: [],
        subscriptions: [ctrlSub],
        agentStates: [
          {
            subscriptionId: ctrlSub.id,
            repo: 'acme/app',
            unit: 'Control',
            name: 'Control',
            role: 'control',
            routeMode: 'per-role',
            enabled: true,
            model: 'inherit',
            conversationId: 'conv-ctrl',
            maxConcurrent: 1,
            status: 'busy',
            isConversationActive: true,
            claimedInboxCount: 1,
            busyCount: 1,
            idleCount: 0,
            readyCount: 1,
            totalMembers: 1,
            memberStates: [],
            activeTasks: [],
            pendingTasks: [],
            pendingInboxCount: 2,
            pendingCount: 2,
          },
        ],
        onInspectTask: () => {},
        onSyncNow: () => {},
      }
    );
    const ctrlText = ctrlBusyMounted.textOf();
    assert.match(ctrlText, /正在投递渠道消息|窗口对话运行中/);
    assert.match(ctrlText, /2\s*条渠道消息待处理/);
    assert.ok(ctrlBusyMounted.findAll(isWorkstationSvg).length >= 1);
    ctrlBusyMounted.unmount();

    // 6c. 2-role simple mode (matchAllOpen) with 1 task -> shown under both roles; 0 tasks -> empty & no busy anim
    const simpleSubs = [
      makeSub('acme/simple', 'Coder', 'worker', {
        id: 'sub:acme__simple:coder',
        routeMode: 'ephemeral',
        rules: { itemKinds: ['issue'], matchAllOpen: true },
      }),
      makeSub('acme/simple', 'Reviewer', 'judge', {
        id: 'sub:acme__simple:reviewer',
        routeMode: 'ephemeral',
        rules: { itemKinds: ['issue'], matchAllOpen: true },
      }),
    ];
    const simpleTask = makeTask('acme/simple', 10, { title: 'Shared Open Issue', stage: '' });
    const simpleMounted = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TasksView, props)),
      {
        repo: 'acme/simple',
        tasks: [simpleTask],
        subscriptions: simpleSubs,
        onInspectTask: () => {},
        onSyncNow: () => {},
      }
    );
    const coderToggle = simpleMounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-expanded'] !== undefined &&
        simpleMounted.textOf(el).includes('Coder')
    )[0];
    const reviewerToggle = simpleMounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-expanded'] !== undefined &&
        simpleMounted.textOf(el).includes('Reviewer')
    )[0];
    assert.ok(coderToggle && reviewerToggle);
    assert.equal(coderToggle.props['aria-expanded'], false);
    assert.equal(reviewerToggle.props['aria-expanded'], false);
    simpleMounted.clickElement(coderToggle);
    simpleMounted.clickElement(reviewerToggle);

    const sharedOccurrences = simpleMounted.findAll(
      (el) => el.tag === 'button' && simpleMounted.textOf(el).includes('Shared Open Issue')
    );
    assert.equal(
      sharedOccurrences.length,
      2,
      'matchAllOpen task matching both Coder and Reviewer must render independently under both roles'
    );
    assert.equal(
      simpleMounted.findAll((el) => hasAnimationInSubtree(el, cssAnimClasses)).length,
      0,
      'Idle 2-role mode must never render fake busy animations'
    );

    simpleMounted.update({
      repo: 'acme/simple',
      tasks: [],
      subscriptions: simpleSubs,
      onInspectTask: () => {},
      onSyncNow: () => {},
    });
    assert.equal(
      simpleMounted.findAll((el) => hasAnimationInSubtree(el, cssAnimClasses)).length,
      0,
      '0-task empty repo must have zero busy animations'
    );
    simpleMounted.unmount();
  } finally {
    browser.restore();
    env.cleanup();
  }
});

// =====================================================================
// 7. App.tsx Polling (3-5s), visibilitychange, inFlight, stateEpoch, initialFocus & Hydration
// =====================================================================

test('Workstation 7: App polls ui_get_state every 3-5s, pauses when hidden, guards inFlight & stateEpoch, keeps closed initialFocus closed, and hydrates missing tasks', async (t) => {
  const env = makeTempEnv('gtd-ws-app-poll-');
  const browser = setupMockBrowserEnv();
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  try {
    const ui = await loadUiHarness(env.dir);
    const subs = makeFactorySubs('acme/alpha');
    const task101 = makeTask('acme/alpha', 101, { title: 'Poll Visible Task', stage: 'stage:work' });
    const missingTask777 = makeTask('acme/alpha', 777, {
      title: 'Hydrated Historical Task',
      body: 'HYDRATED_BODY_777',
      stage: 'stage:work',
    });

    const baseAgentStates = [
      {
        subscriptionId: subs[3].id,
        repo: 'acme/alpha',
        unit: 'Worker',
        name: 'Worker Pool',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'busy',
        busyCount: 1,
        idleCount: 0,
        readyCount: 1,
        totalMembers: 1,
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
            status: 'busy',
            activeTasks: [
              {
                number: 777,
                kind: 'issue',
                title: 'Station Active #777',
                htmlUrl: missingTask777.html_url,
                stage: 'stage:work',
                priority: 'P1',
                slot: 'default',
                unit: 'Worker-A',
                memberId: 'worker-a',
                acquiredAt: Date.now() - 60_000,
                expiresAt: Date.now() + 600_000,
                progress: makeStepList('stage:work'),
              },
            ],
          },
        ],
        activeTasks: [
          {
            number: 777,
            kind: 'issue',
            title: 'Station Active #777',
            htmlUrl: missingTask777.html_url,
            stage: 'stage:work',
            priority: 'P1',
            slot: 'default',
            unit: 'Worker-A',
            memberId: 'worker-a',
            acquiredAt: Date.now() - 60_000,
            expiresAt: Date.now() + 600_000,
            progress: makeStepList('stage:work'),
          },
        ],
        pendingTasks: [
          {
            number: 101,
            kind: 'issue',
            title: task101.title,
            htmlUrl: task101.html_url,
            stage: 'stage:work',
            priority: 'P1',
            priorityRank: 1,
            queuedBusy: false,
            updatedAtMs: task101.updated_at_ms,
            progress: makeStepList('stage:work'),
          },
        ],
        pendingInboxCount: 0,
        pendingCount: 1,
      },
    ];

    let serverDispatchEnabled = false;
    let deferredPollResolve = null;
    const rpcLog = [];

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      rpcLog.push({ name, args });
      if (name === 'ui_get_state') {
        if (deferredPollResolve) {
          return await new Promise((resolve) => {
            const finish = deferredPollResolve;
            deferredPollResolve = null;
            finish(resolve);
          });
        }
        return toolJson(
          makeAppState({
            currentConversationId: 'conv-main',
            sessionRepo: 'acme/alpha',
            initialFocus: { repo: 'acme/alpha', subscriptionId: subs[1].id },
            config: {
              dispatchEnabled: serverDispatchEnabled,
              repos: [
                {
                  id: 'repo:acme/alpha',
                  repo: 'acme/alpha',
                  alias: 'alpha',
                  localPath: '',
                  enabled: true,
                  factoryConfigPath: '',
                  allowSelfWakeMarkers: true,
                },
              ],
              subscriptions: subs,
            },
            tasks: [task101],
            agentStates: { 'acme/alpha': baseAgentStates },
            syncSummary: {
              'acme/alpha': {
                githubLastPollAt: Date.now() - 5_000,
                sidecarLastTickAt: Date.now() - 3_000,
                sidecarRunning: true,
                channelLastPollAt: 0,
                activeAgentCount: 1,
                totalAgentCount: 5,
              },
            },
          })
        );
      }
      if (name === 'ui_action' && args?.action === 'ui_toggle_dispatch') {
        serverDispatchEnabled = Boolean(args.params?.dispatchEnabled);
        return toolJson({
          state: makeAppState({
            currentConversationId: 'conv-main',
            sessionRepo: 'acme/alpha',
            config: {
              dispatchEnabled: serverDispatchEnabled,
              repos: [
                {
                  id: 'repo:acme/alpha',
                  repo: 'acme/alpha',
                  alias: 'alpha',
                  localPath: '',
                  enabled: true,
                  factoryConfigPath: '',
                  allowSelfWakeMarkers: true,
                },
              ],
              subscriptions: subs,
            },
            tasks: [task101],
            agentStates: { 'acme/alpha': baseAgentStates },
          }),
        });
      }
      if (name === 'ui_action' && args?.action === 'ui_read_task') {
        return toolJson({
          item: missingTask777,
          events: [],
          dispatchLogs: [],
        });
      }
      if (name === 'ui_action' && args?.action === 'ui_open_external_url') {
        return toolJson({ ok: true });
      }
      return toolJson({});
    };

    const mounted = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    await flushMicrotasks();
    mounted.settle();

    // 1. RoleDetailSheet opened once from initialFocus -> close it
    assert.ok(mounted.textOf().includes('接收窗口'));
    const closeSheetBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭'
    )[0];
    assert.ok(closeSheetBtn);
    mounted.clickElement(closeSheetBtn);
    assert.equal(mounted.textOf().includes('接收窗口'), false);

    // 2. Verify polling cadence (3-5s): no poll by 2s, >=1 poll by 5s, no ui_sync_now
    const initialGetCount = rpcLog.filter((c) => c.name === 'ui_get_state').length;
    t.mock.timers.tick(2000);
    await flushMicrotasks();
    mounted.settle();
    assert.equal(
      rpcLog.filter((c) => c.name === 'ui_get_state').length,
      initialGetCount,
      'Polling must NOT fire faster than 3s'
    );

    t.mock.timers.tick(3000);
    await flushMicrotasks();
    mounted.settle();
    const afterFirstPoll = rpcLog.filter((c) => c.name === 'ui_get_state').length;
    assert.ok(afterFirstPoll > initialGetCount, 'Polling must fire within 3-5s interval');
    assert.equal(
      rpcLog.filter((c) => c.args?.action === 'ui_sync_now').length,
      0,
      'Background polling must call lightweight ui_get_state, never ui_sync_now'
    );
    assert.equal(
      mounted.textOf().includes('接收窗口'),
      false,
      'Closed initialFocus RoleDetailSheet must NOT reopen after polling'
    );

    // 3. Preserve TasksView search query across same-repo polling
    const searchBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '搜索任务'
    )[0];
    assert.ok(searchBtn);
    mounted.clickElement(searchBtn);
    const searchInput = mounted.findAll((el) => el.tag === 'input')[0];
    mounted.changeValue(searchInput, '777');
    t.mock.timers.tick(5000);
    await flushMicrotasks();
    mounted.settle();
    const searchInputAfterPoll = mounted.findAll((el) => el.tag === 'input')[0];
    assert.equal(searchInputAfterPoll?.props?.value, '777');
    const clearSearchBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭搜索'
    )[0];
    mounted.clickElement(clearSearchBtn);

    // 4. Pause when document.hidden === true, immediate refresh on visibilitychange -> visible
    browser.document.hidden = true;
    browser.document.visibilityState = 'hidden';
    browser.document.emit('visibilitychange');
    const countBeforeHidden = rpcLog.filter((c) => c.name === 'ui_get_state').length;
    t.mock.timers.tick(12_000);
    await flushMicrotasks();
    mounted.settle();
    assert.equal(
      rpcLog.filter((c) => c.name === 'ui_get_state').length,
      countBeforeHidden,
      'Polling must pause while document.hidden is true'
    );

    browser.document.hidden = false;
    browser.document.visibilityState = 'visible';
    browser.document.emit('visibilitychange');
    await flushMicrotasks();
    mounted.settle();
    assert.equal(
      rpcLog.filter((c) => c.name === 'ui_get_state').length,
      countBeforeHidden + 1,
      'Returning visible must immediately trigger one ui_get_state refresh'
    );

    // 5. In-flight guard + stateEpoch discard when user mutation happens mid-poll
    let resolveSlowPoll = null;
    deferredPollResolve = (resolve) => {
      resolveSlowPoll = () =>
        resolve(
          toolJson(
            makeAppState({
              currentConversationId: 'conv-main',
              sessionRepo: 'acme/alpha',
              config: {
                dispatchEnabled: false,
                repos: [
                  {
                    id: 'repo:acme/alpha',
                    repo: 'acme/alpha',
                    alias: 'alpha',
                    localPath: '',
                    enabled: true,
                    factoryConfigPath: '',
                    allowSelfWakeMarkers: true,
                  },
                ],
                subscriptions: subs,
              },
              tasks: [task101],
              agentStates: { 'acme/alpha': baseAgentStates },
            })
          )
        );
    };

    const countBeforeSlow = rpcLog.filter((c) => c.name === 'ui_get_state').length;
    t.mock.timers.tick(5000);
    await flushMicrotasks();
    assert.equal(rpcLog.filter((c) => c.name === 'ui_get_state').length, countBeforeSlow + 1);

    t.mock.timers.tick(10_000);
    await flushMicrotasks();
    assert.equal(
      rpcLog.filter((c) => c.name === 'ui_get_state').length,
      countBeforeSlow + 1,
      'inFlight guard must prevent overlapping ui_get_state polls'
    );

    const dispatchSwitch = mounted.findAll((el) => el.props?.role === 'switch')[0];
    assert.equal(dispatchSwitch.props['aria-checked'], false);
    mounted.clickElement(dispatchSwitch);
    await flushMicrotasks();
    mounted.settle();
    assert.equal(
      mounted.findAll((el) => el.props?.role === 'switch')[0].props['aria-checked'],
      true
    );

    resolveSlowPoll?.();
    await flushMicrotasks();
    mounted.settle();
    assert.equal(
      mounted.findAll((el) => el.props?.role === 'switch')[0].props['aria-checked'],
      true,
      'Stale poll response superseded by user mutation must be discarded by stateEpoch guard'
    );

    // 6. Click station task #777 absent from state.tasks -> hydrates via ui_read_task(refresh=true)
    const station777Btn = mounted.findAll(
      (el) =>
        (el.tag === 'button' || el.props?.role === 'button') &&
        typeof el.props?.onClick === 'function' &&
        el.props?.['aria-expanded'] === undefined &&
        mounted.textOf(el).includes('Station Active #777')
    )[0];
    assert.ok(station777Btn);
    mounted.clickElement(station777Btn);
    await flushMicrotasks();
    mounted.settle();
    const read777Call = rpcLog.find(
      (c) => c.args?.action === 'ui_read_task' && c.args?.params?.number === 777
    );
    assert.ok(read777Call, 'Clicking station task outside tasks[] must call ui_read_task');
    assert.equal(read777Call.args.params.refresh, true, 'Missing task hydration must pass refresh=true');
    assert.ok(mounted.textOf().includes('HYDRATED_BODY_777'));

    const closeTaskSheetBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭'
    )[0];
    mounted.clickElement(closeTaskSheetBtn);

    // 7. Click ExternalLink on #101 -> calls ui_open_external_url without opening TaskSheet
    const row101Btn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('Poll Visible Task')
    )[0];
    assert.ok(row101Btn);
    const ext101Btn = findSiblingExternalBtn(row101Btn);
    assert.ok(ext101Btn, 'TaskRow for #101 inside App must render sibling ExternalLink button');
    const readCallsBeforeExt = rpcLog.filter((c) => c.args?.action === 'ui_read_task').length;
    mounted.clickElement(ext101Btn);
    await flushMicrotasks();
    mounted.settle();
    assert.equal(
      rpcLog.filter((c) => c.args?.action === 'ui_read_task').length,
      readCallsBeforeExt,
      'ExternalLink click inside App must NOT trigger ui_read_task / TaskSheet'
    );
    assert.ok(
      rpcLog.some(
        (c) => c.args?.action === 'ui_open_external_url' && c.args?.params?.url === task101.html_url
      )
    );

    mounted.unmount();
    assert.equal(
      browser.document.listenerCount('visibilitychange'),
      0,
      'Unmount must remove visibilitychange listener'
    );

    // 8. Safe when document is undefined (Node/non-DOM tests)
    delete globalThis.document;
    const noDocMounted = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    await flushMicrotasks();
    noDocMounted.settle();
    t.mock.timers.tick(5000);
    await flushMicrotasks();
    noDocMounted.settle();
    noDocMounted.unmount();
  } finally {
    t.mock.timers.reset();
    browser.restore();
    env.cleanup();
  }
});

// =====================================================================
// 8. 360px Narrow Viewport Guards & Static Hygiene (Zero U+00B7)
// =====================================================================

test('Workstation 8: narrow 360px viewport classes, no Card onClick, and zero U+00B7 in all workstation UI & test files', () => {
  const uiFiles = [
    'src/ui/App.tsx',
    'src/ui/globals.css',
    'src/ui/lib/status.ts',
    'src/ui/lib/utils.ts',
    'src/ui/components/TasksView.tsx',
    'src/ui/components/RoleWorkstationSvg.tsx',
    'src/ui/components/RoleStationsView.tsx',
    'src/ui/components/TaskRow.tsx',
    'test/role-workstation-ui.test.mjs',
  ];

  for (const rel of uiFiles) {
    const abs = path.join(PROJECT_ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected file to exist: ${rel}`);
    const content = fs.readFileSync(abs, 'utf8');
    assert.equal(content.includes('\u00b7'), false, `Found forbidden U+00B7 in ${rel}`);
  }

  const stationsSrc = fs.readFileSync(
    path.join(PROJECT_ROOT, 'src/ui/components/RoleStationsView.tsx'),
    'utf8'
  );
  assert.equal(/<Card[^>]*onClick/.test(stationsSrc), false, 'Outer <Card> must never bind onClick');
  assert.match(stationsSrc, /min-w-0|truncate/, 'RoleStationsView must guard narrow 360px truncation');

  const taskRowSrc = fs.readFileSync(
    path.join(PROJECT_ROOT, 'src/ui/components/TaskRow.tsx'),
    'utf8'
  );
  assert.match(taskRowSrc, /min-w-0/, 'TaskRow must include min-w-0 for 360px truncation');
  assert.match(taskRowSrc, /truncate/, 'TaskRow must truncate long titles');
});
