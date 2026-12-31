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
            : `${inlineStubModule}\nexport { BaseRoot as Root };`,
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
  // Match React's stable setter identity across preview renders and effect cleanups.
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
export { RoleStationsView } from '@/components/RoleStationsView';
export { TaskSheet } from '@/components/TaskSheet';
export { DispatchTaskDialog } from '@/components/DispatchTaskDialog';
export { RoleWorkstationSvg } from '@/components/RoleWorkstationSvg';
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

function isSheetContent(el) {
  return (
    el?.props?.['data-stub-content'] === '1' &&
    el.props['data-slot'] === 'sheet-content' &&
    ['details', 'settings', 'thread'].includes(el.props['data-variant']) &&
    String(el.props.className).includes('fixed inset-x-0 bottom-') &&
    !String(el.props.className).includes('h-full')
  );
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

// Give the mock trigger the same parent geometry as an edge desk in the sidebar.
function officeBubble(view, match) {
  const trigger = view.findAll(el => el.tag === 'button' &&
    el.props?.['aria-pressed'] !== undefined && match(el.props))[0];
  assert.ok(trigger, 'Expected a bubble preview trigger');
  const surface = trigger.parent;
  surface.parentElement = { getBoundingClientRect: () =>
    ({ width: 90, height: 48, left: 210, top: 340, bottom: 388 }) };
  surface.closest = selector => ({ getBoundingClientRect: () => selector === '.gtd-office'
    ? { width: 300, left: 10, right: 310 } : { top: 100, bottom: 660 } });
  surface.querySelector = () => null;
  surface.contains = node => node != null && findInSubtree(surface, entry => entry === node).length > 0;
  surface.props.ref.current = surface;
  trigger.matches = selector => selector === ':focus-visible';
  const detail = findInSubtree(surface, el => el.tag === 'button' && el.props?.['aria-haspopup'] === 'dialog');
  assert.equal(detail.length, 1);
  assert.equal(findInSubtree(trigger, el => el.tag === 'button').length, 1, 'Buttons must not be nested');
  return { trigger, surface, detail: detail[0] };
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
  const browser = setupMockBrowserEnv();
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

    // In TeamOffice mode, Control desk opens Blocked Task drawer & Worker Pool shared bubble opens Paused Task drawer
    const ctrlDeskBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-desk'] === subs[0].id
    )[0];
    assert.ok(ctrlDeskBtn, 'Control desk must render in TeamOffice');
    mounted.clickElement(ctrlDeskBtn);
    assert.ok(mounted.textOf(mounted.findAll(isSheetContent)[0]).includes('Blocked Task'));
    mounted.clickElement(
      findInSubtree(
        mounted.findAll(isSheetContent)[0],
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭'
      )[0]
    );

    const poolBubble = officeBubble(mounted, (p) => p['aria-label']?.includes('Worker Pool 共享'));
    assert.ok(poolBubble.trigger, 'Worker Pool shared queue bubble must render');
    mounted.clickElement(poolBubble.trigger);
    mounted.clickElement(poolBubble.detail);
    assert.ok(mounted.textOf(mounted.findAll(isSheetContent)[0]).includes('Paused Task'));
    mounted.clickElement(
      findInSubtree(
        mounted.findAll(isSheetContent)[0],
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭'
      )[0]
    );

    const blockedTrigger = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('阻塞 2')
    )[0];
    assert.ok(blockedTrigger);
    mounted.clickElement(blockedTrigger);
    const blockedViewText = mounted.textOf();
    assert.equal(blockedViewText.includes('Work Active Task'), false, 'Blocked filter must hide non-blocked active task');
    assert.ok(blockedViewText.includes('Blocked Task'), 'Blocked filter must render matching Control pending task');
    assert.ok(blockedViewText.includes('Paused Task'), 'Blocked filter must render matching Worker Pool pending task');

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
    browser.restore();
    env.cleanup();
  }
});

// =====================================================================
// 4. Factory 5 Roles + Custom, SVG Animations, Pool Members, Collapse & Fold
// =====================================================================

test('Workstation 4: renders all 5 Factory roles + custom, animated vs idle SVGs, Worker Pool members, disabled 0-pending tabs, and full-list right-side Sheet drawer', async () => {
  const env = makeTempEnv('gtd-ws-stations-');
  try {
    const ui = await loadUiHarness(env.dir);
    const css = fs.readFileSync(path.join(PROJECT_ROOT, 'src/ui/globals.css'), 'utf8');
    const cssAnimClasses = new Set(
      [...extractCssAnimationClasses(css)].filter((c) => !c.startsWith('gtd-px-idle-'))
    );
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
    for (const label of ['Control', 'Planner', 'Sensor', 'Worker-A', 'Worker-B', 'Judge']) {
      assert.ok(text.includes(label), `TeamOffice must render desk ${label}`);
    }
    assert.equal(
      mounted.findAll((el) => el.props?.['data-pool-idle-pills'] === 'true').length,
      0,
      'Deleted showList idle pool pills must not render'
    );
    assert.equal(
      mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('团队工位')).length,
      0,
      'TeamOffice header must not render a collapse toggle button'
    );

    // Reveal 7th+ seats (SecurityBot, DisabledRole) via 再看 2 个工位
    const moreSeatsBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('再看')
    )[0];
    assert.ok(moreSeatsBtn, 'TeamOffice must show 再看 N 个工位 button when > 6 desks');
    mounted.clickElement(moreSeatsBtn);
    const expandedText = mounted.textOf();
    assert.ok(expandedText.includes('SecurityBot'));
    assert.ok(expandedText.includes('DisabledRole'));

    // Active bubbles show task titles and pipeline step progress; Worker-A bubble shows 4/6 实施
    assert.ok(expandedText.includes('Plan Architecture'));
    assert.ok(expandedText.includes('Implement Station UI'));
    assert.ok(expandedText.includes('Verify Station PR'));
    assert.ok(expandedText.includes('Security Audit PR'));
    assert.ok(expandedText.includes('4/6'), 'Worker-A bubble must display step progress 4/6');
    assert.ok(expandedText.includes('实施'));

    // Search filter activates showResults with ActiveWorkstationCard + RoleWorkstationSvg (32x20, crispEdges, transparent)
    const searchBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '搜索任务'
    )[0];
    assert.ok(searchBtn);
    mounted.clickElement(searchBtn);
    const searchInput = mounted.findAll((el) => el.tag === 'input')[0];
    mounted.changeValue(searchInput, 'Implement');

    const resultSvgs = mounted.findAll(isWorkstationSvg);
    assert.ok(resultSvgs.length >= 1, 'Filtered showResults must render ActiveWorkstationCard RoleWorkstationSvg');
    for (const svg of resultSvgs) {
      const cls = String(svg.props?.className || '');
      assert.equal(svg.props?.viewBox, '0 0 32 20', 'Pixel workstation SVG must use 32x20 grid');
      assert.equal(svg.props?.shapeRendering, 'crispEdges', 'Pixel workstation SVG must use crispEdges');
      assert.ok(cls.includes('h-7') && cls.includes('aspect-[32/20]'));
      assert.ok(cls.includes('bg-transparent'));
      assert.equal(cls.includes('bg-slate-950'), false);
    }
    assert.match(mounted.textOf(), /7m|07:0|已耗时|已运行/, 'Busy ActiveWorkstationCard must display elapsed time');
    assert.ok(
      mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '在 GitHub 打开 #401').length === 1,
      'ActiveWorkstationCard must expose GitHub external link button for #401'
    );

    const closeSearchBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭搜索'
    )[0];
    mounted.clickElement(closeSearchBtn);

    // 0-pending Planner, Control desks do NOT open Sheet drawer
    const plannerDesk = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === subs[1].id)[0];
    assert.ok(plannerDesk);
    mounted.clickElement(plannerDesk);
    assert.equal(mounted.findAll(isSheetContent).length, 0, 'Clicking 0-pending Planner desk must NOT open Sheet drawer');

    // Sensor has 5 pending tasks: 4th/5th tasks stay hidden until Sheet drawer opens via Sensor desk
    assert.equal(mounted.textOf().includes('Sensor Spec 4'), false, 'Sensor 4th pending task must stay hidden before drawer opens');
    assert.equal(mounted.textOf().includes('Sensor Spec 5'), false, 'Sensor 5th pending task must stay hidden before drawer opens');
    const sensorDesk = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === subs[2].id)[0];
    assert.ok(sensorDesk, 'Sensor desk with 5 pending tasks must be clickable');
    mounted.clickElement(sensorDesk);
    const sheetContents = mounted.findAll(isSheetContent);
    assert.equal(sheetContents.length, 1, 'Clicking Sensor desk must open right-side Sheet drawer');
    const drawerText = mounted.textOf(sheetContents[0]);
    assert.ok(drawerText.includes('Sensor'));
    assert.ok(drawerText.includes('5 待办'));
    assert.ok(drawerText.includes('空闲'));
    assert.ok(drawerText.includes('Sensor Spec 1'));
    assert.ok(drawerText.includes('Sensor Spec 3'));
    assert.ok(drawerText.includes('Sensor Spec 4'), 'Drawer must show full list without 3-item fold');
    assert.ok(drawerText.includes('Sensor Spec 5'), 'Drawer must show 5th task directly');
    assert.ok(drawerText.includes('排队中'), 'queuedBusy pending task must render 排队中 badge inside drawer');
    assert.equal(/展开其余/.test(drawerText), false, 'Drawer must NOT render 展开其余 N 条 button');
    assert.equal(
      findInSubtree(sheetContents[0], isWorkstationSvg).length,
      0,
      'Drawer must NOT render ActiveWorkstationCard SVG'
    );

    // Close Sensor drawer
    const closeSensorBtn = findInSubtree(
      sheetContents[0],
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭'
    )[0];
    assert.ok(closeSensorBtn);
    mounted.clickElement(closeSensorBtn);
    assert.equal(mounted.findAll(isSheetContent).length, 0);
    assert.equal(mounted.textOf().includes('Sensor Spec 4'), false);

    // When all 6 active roles are busy, TeamOffice shows 忙碌 on each desk and DisabledRole stays 已停用
    mounted.update({
      repo: 'acme/app',
      tasks,
      subscriptions: subs,
      agentStates: makeAgentStates({ allBusy: true }),
      onInspectTask: () => {},
      onSyncNow: () => {},
      onOpenExternalUrl: () => {},
    });
    const busyText = mounted.textOf();
    assert.ok(busyText.includes('忙碌'));
    const disabledDesk = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-desk'] === subs[6].id
    )[0];
    assert.ok(disabledDesk);
    assert.equal(disabledDesk.props?.['data-status'], 'disabled', 'Disabled role desk must remain disabled');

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

    // 0. Search #401 -> ActiveWorkstationCard dual entry in showResults does NOT open any drawer
    const searchBtn5 = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '搜索任务'
    )[0];
    assert.ok(searchBtn5);
    mounted.clickElement(searchBtn5);
    const searchInput5 = mounted.findAll((el) => el.tag === 'input')[0];
    mounted.changeValue(searchInput5, '#401');

    const workerTaskBtn = mounted.findAll(
      (el) =>
        (el.tag === 'button' || el.props?.role === 'button') &&
        typeof el.props?.onClick === 'function' &&
        el.props?.['aria-haspopup'] === undefined &&
        mounted.textOf(el).includes('Active Worker Issue')
    )[0];
    assert.ok(workerTaskBtn, 'ActiveWorkstationCard task #401 must be clickable in search results');
    const extBtn401 = findSiblingExternalBtn(workerTaskBtn);
    assert.ok(extBtn401, 'ActiveWorkstationCard task #401 must render ExternalLink button');
    const res401Ext = mounted.clickElement(extBtn401);
    assert.equal(res401Ext.stopped, true);
    assert.deepEqual(externalUrls, [task401.html_url]);
    assert.equal(inspected.length, 0);

    mounted.clickElement(workerTaskBtn);
    assert.equal(inspected.length, 1);
    assert.equal(inspected[0].number, 401);
    assert.equal(
      mounted.findAll(isSheetContent).length,
      0,
      'Clicking #401 or ExternalLink must NOT open any Sheet drawer'
    );

    mounted.clickElement(
      mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭搜索')[0]
    );

    // Open Sensor drawer via Sensor desk to inspect pending TaskRows (#301, #999, #998)
    const sensorBtn = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['data-desk'] === subs[2].id
    )[0];
    assert.ok(sensorBtn);
    mounted.clickElement(sensorBtn);
    assert.equal(mounted.findAll(isSheetContent).length, 1);

    // 1. Distinct icons on TaskRow for Issue (#998) vs PR (#301) inside drawer
    const sensorSheet = mounted.findAll(isSheetContent)[0];
    const prRowBtn = findInSubtree(
      sensorSheet,
      (el) => el.tag === 'button' && mounted.textOf(el).includes('Pending Sensor PR')
    )[0];
    const issueTaskRowBtn = findInSubtree(
      sensorSheet,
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

    // 3. Click ExternalLink button on #301 inside drawer -> calls onOpenExternalUrl ONLY (stopPropagation) and keeps drawer open
    const extBtn301 = findSiblingExternalBtn(prRowBtn);
    assert.ok(extBtn301, 'TaskRow for #301 must render sibling ExternalLink button');
    const res301 = mounted.clickElement(extBtn301);
    assert.equal(res301.stopped, true, 'ExternalLink click must call stopPropagation()');
    assert.deepEqual(externalUrls, [task401.html_url, task301.html_url]);
    assert.equal(inspected.length, 2, 'ExternalLink click must NOT trigger onInspectTask');
    assert.equal(
      mounted.findAll(isSheetContent).length,
      1,
      'Clicking ExternalLink inside drawer must NOT close the drawer'
    );

    // 4. Detached task #999 (not in tasks, htmlUrl='') -> main click triggers onOpenTaskByNumber, ext click builds /pull/999
    const row999Btn = findInSubtree(
      sensorSheet,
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
    const cssAnimClasses = new Set(
      [...extractCssAnimationClasses(css)].filter((c) => !c.startsWith('gtd-px-idle-'))
    );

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
    const sensorDeskBtn = fallbackMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-desk'] === subs[2].id
    )[0];
    assert.ok(sensorDeskBtn, 'Sensor desk must exist in TeamOffice');
    assert.equal(
      sensorDeskBtn.props.disabled,
      true,
      'Sensor with only stage:blocked / 叫停 tasks must have 0 pending tasks and stay disabled when no detail handler'
    );
    fallbackMounted.clickElement(
      fallbackMounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '搜索任务')[0]
    );
    fallbackMounted.changeValue(fallbackMounted.findAll((el) => el.tag === 'input')[0], '#888');
    assert.ok(
      fallbackMounted.textOf().includes('Unmatched Stage Task'),
      'Open tasks matching no subscription must render when searched'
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
    assert.match(ctrlText, /投递中|对话中/);
    const ctrlDeskBtn6b = ctrlBusyMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-desk'] === ctrlSub.id
    )[0];
    assert.ok(ctrlDeskBtn6b);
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
    const coderBtn = simpleMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-desk'] === simpleSubs[0].id
    )[0];
    const reviewerBtn = simpleMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-desk'] === simpleSubs[1].id
    )[0];
    assert.ok(coderBtn && reviewerBtn);
    assert.ok(simpleMounted.textOf().includes('1 待办'));

    simpleMounted.clickElement(coderBtn);
    const coderDrawer = simpleMounted.findAll(isSheetContent)[0];
    assert.ok(coderDrawer);
    assert.ok(simpleMounted.textOf(coderDrawer).includes('Coder'));
    assert.ok(simpleMounted.textOf(coderDrawer).includes('Shared Open Issue'));
    simpleMounted.clickElement(
      findInSubtree(coderDrawer, (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭')[0]
    );

    simpleMounted.clickElement(reviewerBtn);
    const reviewerDrawer = simpleMounted.findAll(isSheetContent)[0];
    assert.ok(reviewerDrawer);
    assert.ok(simpleMounted.textOf(reviewerDrawer).includes('Reviewer'));
    assert.ok(
      simpleMounted.textOf(reviewerDrawer).includes('Shared Open Issue'),
      'matchAllOpen task matching both Coder and Reviewer must render in each role drawer independently'
    );
    simpleMounted.clickElement(
      findInSubtree(reviewerDrawer, (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭')[0]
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
      if (name === 'ui_action' && args?.action === 'ui_save_config') {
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

    // 6. Only the explicit details action hydrates a task absent from state.tasks.
    const station777 = () => officeBubble(mounted, p => p['data-job'] === 777);
    assert.match(mounted.textOf(station777().trigger), /Station Active #777/);
    assert.equal(station777().detail.props.disabled, true);
    mounted.clickElement(station777().trigger);
    await flushMicrotasks();
    mounted.settle();
    assert.equal(mounted.findAll(isSheetContent).length, 0);
    assert.equal(rpcLog.some(c => c.args?.action === 'ui_read_task' && c.args?.params?.number === 777), false);
    assert.equal(station777().detail.props.disabled, false);
    assert.equal(mounted.textOf(station777().detail), '详情');
    mounted.clickElement(station777().detail);
    await flushMicrotasks();
    mounted.settle();
    const read777Call = rpcLog.find(
      (c) => c.args?.action === 'ui_read_task' && c.args?.params?.number === 777
    );
    assert.ok(read777Call, 'Opening details outside tasks[] must call ui_read_task');
    assert.equal(rpcLog.filter(c => c.args?.action === 'ui_read_task' && c.args?.params?.number === 777).length, 1);
    assert.equal(read777Call.args.params.refresh, true, 'Missing task hydration must pass refresh=true');
    assert.ok(mounted.textOf().includes('HYDRATED_BODY_777'));
    assert.equal(mounted.findAll(isSheetContent).length, 1);
    assert.equal(mounted.findAll(isSheetContent)[0].props['data-variant'], 'details');

    const closeTaskSheetBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭'
    )[0];
    mounted.clickElement(closeTaskSheetBtn);

    // 7. Open Worker Pool drawer -> ExternalLink on #101 calls ui_open_external_url without closing drawer;
    //    clicking #101 opens TaskSheet (hiding Worker Pool drawer, zero double overlay), closing TaskSheet restores Worker Pool drawer
    const workerPool = () => officeBubble(mounted, p => p['aria-label']?.includes('Worker Pool 共享'));
    assert.ok(!workerPool().trigger.props.disabled, 'Worker Pool with 1 pending task must be clickable');
    assert.match(mounted.textOf(workerPool().trigger), /Worker Pool.*1 待办/);
    mounted.clickElement(workerPool().trigger);
    assert.equal(mounted.findAll(isSheetContent).length, 0);
    assert.equal(mounted.textOf(workerPool().detail), '队列详情');
    assert.equal(workerPool().detail.props.disabled, false);
    mounted.clickElement(workerPool().detail);
    assert.equal(mounted.findAll(isSheetContent).length, 1);

    // The queue preview also names this task. Verify the actual row inside the drawer.
    const row101Btn = findInSubtree(
      mounted.findAll(isSheetContent)[0],
      (el) => el.tag === 'button' && mounted.textOf(el).includes('Poll Visible Task')
    )[0];
    assert.ok(row101Btn);
    const ext101Btn = findSiblingExternalBtn(row101Btn);
    assert.ok(ext101Btn, 'TaskRow for #101 inside drawer must render sibling ExternalLink button');
    const readCallsBeforeExt = rpcLog.filter((c) => c.args?.action === 'ui_read_task').length;
    mounted.clickElement(ext101Btn);
    await flushMicrotasks();
    mounted.settle();
    assert.equal(
      rpcLog.filter((c) => c.args?.action === 'ui_read_task').length,
      readCallsBeforeExt,
      'ExternalLink click inside drawer must NOT trigger ui_read_task / TaskSheet'
    );
    assert.ok(
      rpcLog.some(
        (c) => c.args?.action === 'ui_open_external_url' && c.args?.params?.url === task101.html_url
      )
    );
    assert.equal(
      mounted.findAll(isSheetContent).length,
      1,
      'ExternalLink click inside Worker Pool drawer must keep drawer open'
    );

    // Click #101 inside Worker Pool drawer -> opens TaskSheet, temporarily hides RoleStationsView Sheet
    mounted.clickElement(row101Btn);
    await flushMicrotasks();
    mounted.settle();
    const openSheetsDuringInspect = mounted.findAll(isSheetContent);
    assert.equal(
      openSheetsDuringInspect.length,
      1,
      'Must only render 1 open Sheet (TaskSheet) without double Radix Dialog overlay/focus trap'
    );
    assert.ok(mounted.textOf(openSheetsDuringInspect[0]).includes('Poll Visible Task'));

    // Close TaskSheet -> automatically returns to Worker Pool drawer
    const closeTask101Btn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭'
    )[0];
    mounted.clickElement(closeTask101Btn);
    const restoredSheets = mounted.findAll(isSheetContent);
    assert.equal(restoredSheets.length, 1, 'Closing TaskSheet must automatically restore Worker Pool drawer');
    assert.ok(mounted.textOf(restoredSheets[0]).includes('Worker Pool'));
    assert.ok(mounted.textOf(restoredSheets[0]).includes('Poll Visible Task'));

    const closeRestoredDrawerBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭'
    )[0];
    mounted.clickElement(closeRestoredDrawerBtn);
    assert.equal(mounted.findAll(isSheetContent).length, 0);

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
    'src/ui/components/TaskSheet.tsx',
    'src/ui/components/DispatchTaskDialog.tsx',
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

// =====================================================================
// 9. Right-Side Sheet Drawer: Control Inbox, Filter Match, Return Stack & Repo Switch Reset
// =====================================================================

test('Workstation 9: Sheet drawer handles Control pendingInboxCount, filter-matched pending tabs, taskSheetOpen return stack, and repo switch reset', async () => {
  const env = makeTempEnv('gtd-ws-drawer-');
  const browser = setupMockBrowserEnv();
  try {
    const ui = await loadUiHarness(env.dir);
    const subs = makeFactorySubs('acme/alpha');
    const task201 = makeTask('acme/alpha', 201, { title: 'Plan Active Item', stage: 'stage:plan' });
    const task202 = makeTask('acme/alpha', 202, { title: 'Plan Urgent Needle', stage: 'stage:plan' });
    const task203 = makeTask('acme/alpha', 203, { title: 'Plan Secondary Item', stage: 'stage:plan' });
    const task401 = makeTask('acme/alpha', 401, { title: 'Pool Pending Item', stage: 'stage:work' });
    const now = Date.now();

    const makeAlphaAgentStates = () => [
      {
        subscriptionId: subs[0].id,
        repo: 'acme/alpha',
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
        pendingTasks: [],
        pendingInboxCount: 3,
        pendingCount: 3,
      },
      {
        subscriptionId: subs[1].id,
        repo: 'acme/alpha',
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
            title: task201.title,
            htmlUrl: task201.html_url,
            stage: 'stage:plan',
            priority: 'P1',
            slot: 'default',
            unit: 'Planner',
            acquiredAt: now - 60_000,
            expiresAt: now + 600_000,
            progress: makeStepList('stage:plan'),
          },
        ],
        pendingTasks: [
          {
            number: 202,
            kind: 'issue',
            title: task202.title,
            htmlUrl: task202.html_url,
            stage: 'stage:plan',
            priority: 'P1',
            priorityRank: 1,
            queuedBusy: false,
            updatedAtMs: task202.updated_at_ms,
            progress: makeStepList('stage:plan'),
          },
          {
            number: 203,
            kind: 'issue',
            title: task203.title,
            htmlUrl: task203.html_url,
            stage: 'stage:plan',
            priority: 'P2',
            priorityRank: 2,
            queuedBusy: false,
            updatedAtMs: task203.updated_at_ms,
            progress: makeStepList('stage:plan'),
          },
        ],
        pendingInboxCount: 0,
        pendingCount: 2,
      },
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
        status: 'idle',
        busyCount: 0,
        idleCount: 2,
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
            status: 'idle',
            activeTasks: [],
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
        activeTasks: [],
        pendingTasks: [
          {
            number: 401,
            kind: 'issue',
            title: task401.title,
            htmlUrl: task401.html_url,
            stage: 'stage:work',
            priority: 'P1',
            priorityRank: 1,
            queuedBusy: false,
            updatedAtMs: task401.updated_at_ms,
            progress: makeStepList('stage:work'),
          },
        ],
        pendingInboxCount: 0,
        pendingCount: 1,
      },
    ];

    const mounted = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TasksView, props)),
      {
        repo: 'acme/alpha',
        tasks: [task201, task202, task203, task401],
        subscriptions: subs,
        agentStates: makeAlphaAgentStates(),
        taskSheetOpen: false,
        onInspectTask: () => {},
        onSyncNow: () => {},
        onOpenExternalUrl: () => {},
      }
    );

    // 1. Control with 0 pending tasks + 3 pendingInboxCount: desk opens drawer with inbox banner
    const ctrlBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-desk'] === subs[0].id
    )[0];
    assert.ok(ctrlBtn, 'Control desk with pendingInboxCount > 0 must be clickable');
    mounted.clickElement(ctrlBtn);
    const ctrlSheet = mounted.findAll(isSheetContent)[0];
    assert.ok(ctrlSheet);
    assert.ok(mounted.textOf(ctrlSheet).includes('3 条渠道消息待处理'));
    mounted.clickElement(
      findInSubtree(ctrlSheet, (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭')[0]
    );

    // 2. Filter matching ONLY Planner's pending task #202: showResults displays Plan Urgent Needle directly
    const searchBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '搜索任务'
    )[0];
    mounted.clickElement(searchBtn);
    const input = mounted.findAll((el) => el.tag === 'input')[0];
    mounted.changeValue(input, 'Needle');

    const filteredText = mounted.textOf();
    assert.ok(filteredText.includes('Planner'), 'Planner group with matching pending task must stay visible during search');
    assert.ok(filteredText.includes('Plan Urgent Needle'));
    assert.equal(filteredText.includes('Plan Active Item'), false);
    assert.equal(filteredText.includes('Plan Secondary Item'), false);

    // Clear filter and open Worker Pool pending drawer to test taskSheetOpen return stack
    mounted.clickElement(
      mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭搜索')[0]
    );
    const poolQBubble = officeBubble(mounted, (p) => p['aria-label']?.includes('Worker Pool 共享'));
    mounted.clickElement(poolQBubble.trigger);
    mounted.clickElement(poolQBubble.detail);
    const filteredSheet = mounted.findAll(isSheetContent)[0];
    assert.ok(filteredSheet);
    assert.ok(mounted.textOf(filteredSheet).includes('Pool Pending Item'));

    // 3. taskSheetOpen return stack: true hides Sheet while keeping target, false restores exact Sheet
    mounted.update({
      repo: 'acme/alpha',
      tasks: [task201, task202, task203, task401],
      subscriptions: subs,
      agentStates: makeAlphaAgentStates(),
      taskSheetOpen: true,
      onInspectTask: () => {},
      onSyncNow: () => {},
      onOpenExternalUrl: () => {},
    });
    assert.equal(
      mounted.findAll(isSheetContent).length,
      0,
      'Setting taskSheetOpen=true must temporarily hide role drawer'
    );

    mounted.update({
      repo: 'acme/alpha',
      tasks: [task201, task202, task203, task401],
      subscriptions: subs,
      agentStates: makeAlphaAgentStates(),
      taskSheetOpen: false,
      onInspectTask: () => {},
      onSyncNow: () => {},
      onOpenExternalUrl: () => {},
    });
    const restoredSheet = mounted.findAll(isSheetContent)[0];
    assert.ok(restoredSheet, 'Setting taskSheetOpen=false must restore the original role drawer');
    assert.ok(mounted.textOf(restoredSheet).includes('Worker Pool'));
    assert.ok(mounted.textOf(restoredSheet).includes('Pool Pending Item'));

    // 4. Switching repo must reset drawerTarget to null (returning to alpha keeps drawer closed)
    mounted.update({
      repo: 'acme/beta',
      tasks: [makeTask('acme/beta', 501, { title: 'Beta Task' })],
      subscriptions: makeFactorySubs('acme/beta'),
      taskSheetOpen: false,
      onInspectTask: () => {},
      onSyncNow: () => {},
      onOpenExternalUrl: () => {},
    });
    assert.equal(mounted.findAll(isSheetContent).length, 0);

    mounted.update({
      repo: 'acme/alpha',
      tasks: [task201, task202, task203, task401],
      subscriptions: subs,
      agentStates: makeAlphaAgentStates(),
      taskSheetOpen: false,
      onInspectTask: () => {},
      onSyncNow: () => {},
      onOpenExternalUrl: () => {},
    });
    assert.equal(
      mounted.findAll(isSheetContent).length,
      0,
      'Switching back to previous repo must keep drawer closed (drawerTarget was reset)'
    );

    mounted.unmount();
  } finally {
    browser.restore();
    env.cleanup();
  }
});

// =====================================================================
// 10. Slice A: Pixel-Art Stepped Animations, Flat Hierarchy, P1-1, P2-1, P2-2, P2-3, P3
// =====================================================================

test('Workstation 10: Slice A pixel-art stepped CSS, flat card hierarchy, RoleAvatar status, P1-1 filter, P2-1 Control actions, P2-2 active parity, and P2-3 avatars', async () => {
  const env = makeTempEnv('gtd-ws-slice-a-');
  try {
    const css = fs.readFileSync(path.join(PROJECT_ROOT, 'src/ui/globals.css'), 'utf8');
    assert.match(css, /steps\(/, 'globals.css must use CSS steps(...) for pixel-art animations');
    assert.match(css, /\.gtd-pipe-shimmer/, 'globals.css must define .gtd-pipe-shimmer');
    assert.match(
      css,
      /@layer\s+base\s*\{\s*\*\s*\{[^}]*border-color:\s*var\(--border\)/s,
      'globals.css must wrap wildcard border-color reset inside @layer base so Tailwind border-* utilities work'
    );
    const reducedSection = css.split('@media (prefers-reduced-motion: reduce)')[1] || '';
    for (const cls of ['.gtd-px-bob', '.gtd-px-hand-l', '.gtd-px-radar', '.gtd-px-scale', '.gtd-pipe-shimmer']) {
      assert.ok(reducedSection.includes(cls), `prefers-reduced-motion must disable ${cls}`);
    }

    const ui = await loadUiHarness(env.dir);
    const subs = makeFactorySubs('acme/app');
    subs[0].humanChannel = {
      enabled: true,
      provider: 'slack',
      accountId: 'chacct:slack:bot1',
      channelId: 'C123',
      channelName: 'ctrl-app',
      triggerMode: 'all',
      triggerKeywords: [],
      notifyOnEscalation: true,
      maxAutomatedHops: 8,
    };

    const now = Date.now();
    const blockedSensorTask = makeTask('acme/app', 301, {
      title: 'Blocked Sensor Spec',
      stage: 'stage:sensor',
      labels: ['stage:sensor', 'stage:blocked'],
    });
    const busyWorkTask = makeTask('acme/app', 401, {
      title: 'Active Coding Work',
      stage: 'stage:work',
    });
    const stagelessOpenTask = makeTask('acme/app', 701, {
      title: 'Unstaged Open Issue',
      stage: '',
      labels: [],
    });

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
        pendingTasks: [],
        pendingInboxCount: 4,
        pendingCount: 4,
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
        pendingTasks: [
          {
            number: 301,
            kind: 'issue',
            title: blockedSensorTask.title,
            htmlUrl: blockedSensorTask.html_url,
            stage: 'stage:sensor',
            priority: 'P1',
            priorityRank: 1,
            queuedBusy: false,
            updatedAtMs: blockedSensorTask.updated_at_ms,
            progress: makeStepList('stage:sensor', 'track:full', true),
          },
        ],
        pendingInboxCount: 0,
        pendingCount: 1,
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
                title: busyWorkTask.title,
                htmlUrl: busyWorkTask.html_url,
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
            number: 401,
            kind: 'issue',
            title: busyWorkTask.title,
            htmlUrl: busyWorkTask.html_url,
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
            title: 'Judge Busy Task',
            htmlUrl: 'https://github.com/acme/app/pull/501',
            stage: 'stage:judge',
            priority: 'P1',
            slot: 'default',
            unit: 'Judge',
            acquiredAt: now - 60_000,
            expiresAt: now + 600_000,
            progress: makeStepList('stage:judge', 'track:full', false),
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
    ];

    let msgClicks = 0;
    let actClicks = 0;
    const mounted = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TasksView, props)),
      {
        repo: 'acme/app',
        tasks: [blockedSensorTask, busyWorkTask, stagelessOpenTask],
        subscriptions: subs,
        agentStates,
        channelAccountAvatars: { 'chacct:slack:bot1': 'https://avatars.example.test/bot1.png' },
        onInspectTask: () => {},
        onSyncNow: () => {},
        onOpenMessages: () => { msgClicks++; },
        onOpenActivity: () => { actClicks++; },
      }
    );

    // 1. P2-3: Control Bot avatar rendered from channelAccountAvatars on TeamOffice desk
    const botImgs = mounted.findAll(
      (el) => el.tag === 'img' && el.props?.src === 'https://avatars.example.test/bot1.png'
    );
    assert.equal(botImgs.length, 1, 'Control desk must render channelAccountAvatars image');

    // 2. RoleAvatar status="none" removes redundant green dot (no bg-emerald-500 dot inside avatar spans)
    const greenDots = mounted.findAll(
      (el) =>
        el.tag === 'span' &&
        String(el.props?.className || '').includes('rounded-full ring-2 ring-background') &&
        String(el.props?.className || '').includes('bg-emerald-500')
    );
    assert.equal(greenDots.length, 0, 'RoleStationsView/TeamOffice must pass status="none" to remove redundant green dots');

    // 3. P2-1: Control drawer header shows "4 消息" (not "0 待办") + clickable quick buttons
    const ctrlBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-desk'] === subs[0].id
    )[0];
    assert.ok(ctrlBtn);
    mounted.clickElement(ctrlBtn);
    const ctrlSheet = mounted.findAll(isSheetContent)[0];
    assert.ok(ctrlSheet);
    const ctrlSheetText = mounted.textOf(ctrlSheet);
    assert.ok(ctrlSheetText.includes('4 消息'), 'Control drawer header must show "4 消息"');
    assert.equal(ctrlSheetText.includes('0 待办'), false, 'Control drawer header must NOT show "0 待办"');
    assert.equal(
      findInSubtree(ctrlSheet, (el) => el.tag === 'img' && el.props?.src === 'https://avatars.example.test/bot1.png').length,
      1,
      'Control drawer header must render Bot avatar'
    );
    const goMsgBtn = findInSubtree(ctrlSheet, (el) => el.tag === 'button' && mounted.textOf(el).includes('前往消息'))[0];
    const goActBtn = findInSubtree(ctrlSheet, (el) => el.tag === 'button' && mounted.textOf(el).includes('查看活动'))[0];
    assert.ok(goMsgBtn && goActBtn, 'Control inbox banner must render quick navigation buttons');
    mounted.clickElement(goActBtn);
    assert.equal(actClicks, 1);
    assert.equal(mounted.findAll(isSheetContent).length, 0, 'Quick navigation must close drawer');

    mounted.clickElement(
      mounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === subs[0].id)[0]
    );
    const goMsgBtn2 = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('前往消息'))[0];
    mounted.clickElement(goMsgBtn2);
    assert.equal(msgClicks, 1);

    // 4. P1-1: Switching to "阻塞" filter hides empty Worker Pool, busy Judge without match, and Control inbox
    const blockedTab = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('阻塞 1')
    )[0];
    assert.ok(blockedTab);
    mounted.clickElement(blockedTab);
    const blockedText = mounted.textOf();
    assert.ok(blockedText.includes('Sensor'), 'Sensor with matching blocked task stays visible');
    assert.equal(blockedText.includes('Worker Pool'), false, 'P1-1: empty Worker Pool must be hidden when filter has no matches');
    assert.equal(blockedText.includes('Judge'), false, 'P1-1: busy Judge without matching task must be hidden');
    assert.equal(blockedText.includes('Control'), false, 'P1-1: Control without matching task must be hidden when filtered');

    // 5. P2-2: "进行中" filter excludes stageless open issue (#701) in RoleStationsView showResults too
    const activeTab = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('进行中 1')
    )[0];
    assert.ok(activeTab, 'Active count must be 1 (excluding blocked #301 and unstaged #701)');
    mounted.clickElement(activeTab);
    const activeText = mounted.textOf();
    assert.ok(activeText.includes('Active Coding Work'));
    assert.equal(activeText.includes('Unstaged Open Issue'), false, 'P2-2: unstaged issue #701 must be excluded under 进行中 filter in stations view');

    // 6. PipelineProgressBar keyboard focusable steps + shimmer class on active step in showResults
    const stepSpans = mounted.findAll(
      (el) => el.tag === 'span' && el.props?.tabIndex === 0 && Boolean(el.props?.['aria-label'])
    );
    assert.ok(stepSpans.length >= 6, 'PipelineProgressBar segments must be keyboard-focusable (tabIndex=0)');
    assert.ok(
      mounted.findAll((el) => el.tag === 'span' && String(el.props?.className || '').includes('gtd-pipe-shimmer')).length >= 1,
      'Active pipeline segment must render shimmer animation class'
    );

    mounted.unmount();

    // 7. Regression: RoleStationsView filter-aware showResults hides running section when Pool only matches pending task under active filter
    const poolPendingOnlyState = {
      ...agentStates[3],
      pendingTasks: [
        {
          number: 402,
          kind: 'issue',
          title: 'Filtered Pending Work',
          htmlUrl: 'https://github.com/acme/app/issues/402',
          stage: 'stage:work',
          priority: 'P1',
          priorityRank: 1,
          queuedBusy: false,
          updatedAtMs: now - 10_000,
          progress: makeStepList('stage:work', 'track:full', true),
        },
      ],
      pendingCount: 1,
    };
    const poolFilteredMounted = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, props)),
      {
        repo: 'acme/app',
        tasks: [busyWorkTask, makeTask('acme/app', 402, { title: 'Filtered Pending Work', stage: 'stage:work' })],
        subscriptions: subs,
        agentStates: [poolPendingOnlyState],
        hasActiveFilter: true,
        matchesFilter: (c) => c.number === 402,
        onInspectTask: () => {},
        onSyncNow: () => {},
      }
    );
    const filteredPoolText = poolFilteredMounted.textOf();
    assert.ok(filteredPoolText.includes('Worker Pool'), 'Worker Pool with matching pending task must stay visible under filter');
    assert.ok(filteredPoolText.includes('Filtered Pending Work'));
    assert.equal(filteredPoolText.includes('正在执行'), false, 'Filtered Worker Pool with only pending match must NOT show 正在执行');
    poolFilteredMounted.unmount();

    // 9. Regression: RoleWorkstationSvg md/sm keeps 32:20 aspect lock, transparent backdrop, crispEdges & gtd-px-* animations across all 6 roles
    for (const role of ['control', 'planner', 'sensor', 'worker', 'judge', 'custom']) {
      const svgMounted = ui.__mount(
        (props) => ui.createElement(ui.RoleWorkstationSvg, props),
        { role, busy: true, size: 'md' }
      );
      const svgEl = svgMounted.findAll(isWorkstationSvg)[0];
      assert.ok(svgEl, `RoleWorkstationSvg md must render for ${role}`);
      const cls = String(svgEl.props?.className || '');
      assert.ok(cls.includes('aspect-[32/20]'), `RoleWorkstationSvg md must lock 32:20 aspect ratio, got: ${cls}`);
      assert.equal(cls.includes('w-[70px]'), false, 'RoleWorkstationSvg md must not mix rem height with fixed w-[70px]');
      assert.ok(cls.includes('bg-transparent'), `RoleWorkstationSvg ${role} must use bg-transparent, got: ${cls}`);
      assert.equal(cls.includes('bg-slate-950'), false, `RoleWorkstationSvg ${role} must not use bg-slate-950`);
      const rects = svgMounted.findAll((el) => el.tag === 'rect');
      const hasDarkBackdropRect = rects.some((r) => {
        const w = String(r.props?.width || '');
        const h = String(r.props?.height || '');
        const fill = String(r.props?.fill || '').toLowerCase();
        return (
          (w === '32' && h === '20' && (fill === '#0f172a' || fill === '#131d33')) ||
          (w === '30' && h === '16' && fill === '#131d33') ||
          (w === '32' && h === '3' && fill === '#1e293b')
        );
      });
      assert.equal(hasDarkBackdropRect, false, `RoleWorkstationSvg ${role} must not render full-canvas dark backdrop rects`);
      const hasAnimClass = svgMounted
        .findAll((el) => typeof el.props?.className === 'string' && el.props.className.includes('gtd-px-'))
        .length > 0;
      assert.equal(hasAnimClass, true, `RoleWorkstationSvg ${role} busy=true must preserve gtd-px-* animation classes`);
      svgMounted.unmount();
    }
  } finally {
    env.cleanup();
  }
});

test('Workstation 11: Slice A TaskSheet Collapsible dispatch logs & narrow title, and DispatchTaskDialog disabled/pool hints', async () => {
  const env = makeTempEnv('gtd-ws-tasksheet-');
  try {
    const ui = await loadUiHarness(env.dir);
    const subs = makeFactorySubs('acme/app');
    subs[1].enabled = false; // Disabled Planner
    const task = makeTask('acme/app', 42, { title: 'Very Long Task Title For Narrow Sidebar Checking', stage: 'stage:work' });
    const logs = [
      {
        id: 1,
        event_key: 'ev-1',
        subscription_id: subs[3].id,
        repo: 'acme/app',
        number: 42,
        unit: 'Worker-A',
        slot: 'default',
        route_mode: 'pool',
        target_conversation_id: 'conv-wa',
        model_requested: 'inherit',
        model_used: 'pro',
        rule_reason: 'stage_enter',
        status: 'sent',
        detail: 'FULL_DISPATCH_DETAIL_PAYLOAD_XYZ',
        prompt_preview: 'FULL_PROMPT_PREVIEW_ABC',
        retry_count: 0,
        next_retry_at: 0,
        created_at: Date.now() - 30_000,
        updated_at: Date.now() - 30_000,
      },
    ];

    const sheetMounted = ui.__mount(
      (props) =>
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.TaskSheet, props)
        ),
      {
        task,
        events: [],
        taskLogs: logs,
        subscriptions: subs,
        triggerSubId: subs[3].id,
        triggerSlot: '',
        dryRunResult: null,
        busy: false,
        onChangeTriggerSubId: () => {},
        onChangeTriggerSlot: () => {},
        onClose: () => {},
        onRefreshTask: () => {},
        onTriggerDispatch: async () => false,
        onPostComment: async () => true,
      }
    );

    const titleEl = sheetMounted.findAll((el) => el.tag === 'h2')[0];
    assert.ok(String(titleEl?.props?.className || '').includes('min-w-0'));

    const timelineTab = sheetMounted.findAll(
      (el) => el.tag === 'button' && sheetMounted.textOf(el).includes('动态')
    )[0];
    assert.ok(timelineTab);
    sheetMounted.clickElement(timelineTab);

    const logBtn = sheetMounted.findAll(
      (el) => el.tag === 'button' && sheetMounted.textOf(el).includes('Worker-A')
    )[0];
    assert.ok(logBtn, 'Dispatch log with detail/prompt_preview must render expandable Collapsible trigger');
    assert.equal(sheetMounted.textOf().includes('FULL_PROMPT_PREVIEW_ABC'), false, 'Prompt preview hidden before expand');

    sheetMounted.clickElement(logBtn);
    assert.ok(sheetMounted.textOf().includes('FULL_DISPATCH_DETAIL_PAYLOAD_XYZ'), 'Expanded log shows full detail');
    assert.ok(sheetMounted.textOf().includes('FULL_PROMPT_PREVIEW_ABC'), 'Expanded log shows prompt_preview');
    sheetMounted.unmount();

    let currentSlot = '';
    const dlgMounted = ui.__mount(
      (props) => ui.createElement(ui.DispatchTaskDialog, props),
      {
        open: true,
        task,
        subscriptions: subs,
        triggerSubId: subs[3].id,
        triggerSlot: currentSlot,
        dryRunResult: null,
        busy: false,
        onChangeTriggerSubId: () => {},
        onChangeTriggerSlot: (s) => { currentSlot = s; },
        onClose: () => {},
        onTriggerDispatch: async () => false,
      }
    );

    const dlgText = dlgMounted.textOf();
    assert.ok(dlgText.includes('(已停用)'), 'DispatchTaskDialog must label disabled subscriptions with (已停用)');
    assert.ok(dlgText.includes('Worker-A') && dlgText.includes('Worker-B'), 'DispatchTaskDialog must list pool members');
    assert.ok(dlgText.includes('candidate-a'), 'DispatchTaskDialog must hint pool slot options');

    const advBtn = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).includes('高级选项')
    )[0];
    dlgMounted.clickElement(advBtn);
    const candBtn = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el) === 'candidate-b'
    )[0];
    assert.ok(candBtn, 'Expanded advanced options must expose clickable slot quick-fill buttons');
    dlgMounted.clickElement(candBtn);
    assert.equal(currentSlot, 'candidate-b');
    dlgMounted.unmount();
  } finally {
    env.cleanup();
  }
});

// =====================================================================
// 12. Issue #26: Pixel Character Follows Latest Pipeline Progress Node
// =====================================================================

test('Workstation 12: pixel character tracks latest pipeline node (1/4 -> 2/4 -> 4/4), clamps 360px edges, degrades safely on 0/0 or empty steps, and keeps inline fallback', async () => {
  const env = makeTempEnv('gtd-ws-char-track-');
  try {
    const ui = await loadUiHarness(env.dir);
    const subs = makeFactorySubs('acme/app');
    const now = Date.now();

    const makeWorkerPoolState = (progress, overrides = {}) => ({
      subscriptionId: subs[3].id,
      repo: 'acme/app',
      unit: 'Worker',
      name: 'Worker Pool',
      role: 'worker',
      routeMode: 'pool',
      enabled: true,
      model: 'inherit',
      conversationId: '',
      maxConcurrent: 2,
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
          capabilities: ['cap:worker-a'],
          maxConcurrent: 1,
          enabled: true,
          status: 'busy',
          activeTasks:
            overrides.noActiveTask === true
              ? []
              : [
                  {
                    number: 26,
                    kind: 'issue',
                    title: 'Pixel Character Node Tracking',
                    htmlUrl: 'https://github.com/acme/app/issues/26',
                    stage: progress?.currentStage || 'stage:work',
                    priority: 'P1',
                    slot: 'default',
                    unit: 'Worker-A',
                    acquiredAt: now - 30_000,
                    expiresAt: now + 600_000,
                    progress,
                  },
                ],
        },
      ],
      activeTasks: [],
      pendingTasks: [],
      pendingInboxCount: 0,
      pendingCount: 0,
    });

    const mountWithProgress = (progress, overrides = {}) =>
      ui.__mount(
        (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, props)),
        {
          repo: 'acme/app',
          tasks: [makeTask('acme/app', 26, { title: 'Pixel Character Node Tracking', stage: 'stage:work' })],
          subscriptions: [subs[0], subs[3]],
          hasActiveFilter: true,
          matchesFilter: () => true,
          agentStates: [
            ...(overrides.includeControlBusy
              ? [
                  {
                    subscriptionId: subs[0].id,
                    repo: 'acme/app',
                    unit: 'Control',
                    name: 'Control',
                    role: 'control',
                    routeMode: 'per-role',
                    enabled: true,
                    model: 'pro',
                    conversationId: 'conv-ctrl',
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
                ]
              : []),
            makeWorkerPoolState(progress, overrides),
          ],
          onInspectTask: () => {},
          onSyncNow: () => {},
        }
      );

    const readTrackInfo = (mounted) => {
      const tracks = mounted.findAll((el) => el.props?.['data-pipeline-character-track'] === 'true');
      assert.equal(tracks.length, 1, 'Active task must render exactly one character track above PipelineProgressBar');
      const track = tracks[0];
      assert.ok(
        String(track.props?.className || '').includes('relative') &&
          String(track.props?.className || '').includes('w-full'),
        'Track container must use relative w-full'
      );
      const posWrappers = findInSubtree(
        track,
        (el) => el.props?.['data-pipeline-character-pos'] !== undefined
      );
      assert.equal(posWrappers.length, 1, 'Track must wrap RoleWorkstationSvg in a positioned element');
      const wrapper = posWrappers[0];
      const wrapperCls = String(wrapper.props?.className || '');
      assert.ok(wrapperCls.includes('-translate-x-1/2'), 'Character must center on target node with -translate-x-1/2');
      assert.ok(
        wrapperCls.includes('transition-[left]') &&
          wrapperCls.includes('duration-500') &&
          wrapperCls.includes('motion-reduce:transition-none'),
        `Character must animate left smoothly while respecting prefers-reduced-motion, got: ${wrapperCls}`
      );
      const svgCount = findInSubtree(wrapper, isWorkstationSvg).length;
      assert.equal(svgCount, 1, 'Positioned wrapper must contain the transparent RoleWorkstationSvg');
      const leftStyle = String(wrapper.props?.style?.left || '');
      assert.equal(leftStyle.includes('NaN'), false, `left style must never contain NaN: ${leftStyle}`);
      assert.match(leftStyle, /^clamp\(24px,\s*[\d.]+%,\s*calc\(100% - 24px\)\)$/);

      // Ensure SVG is inside PipelineProgressBar track rather than fixed left of title row
      const titleButtons = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('Pixel Character Node Tracking')
      );
      assert.equal(titleButtons.length, 1);
      const cardRoot = titleButtons[0].parent?.parent?.parent;
      assert.equal(
        (cardRoot?.children || []).some((child) => isWorkstationSvg(child)),
        false,
        'ActiveWorkstationCard must NOT place RoleWorkstationSvg in fixed left column when activeTask exists'
      );

      return {
        activeIdx: Number(track.props?.['data-active-step-index']),
        total: Number(track.props?.['data-total-steps']),
        leftPercent: Number(wrapper.props?.['data-pipeline-character-pos']),
        leftStyle,
      };
    };

    // 1. Progress 1/4, 2/4, 4/4: positioning percentage increases monotonically across nodes
    const m1 = mountWithProgress(makeStepList('stage:work', 'track:fast', false));
    const p1 = readTrackInfo(m1);
    assert.equal(p1.activeIdx, 0);
    assert.equal(p1.total, 4);
    assert.equal(p1.leftPercent, 12.5);
    m1.unmount();

    const m2 = mountWithProgress(makeStepList('stage:judge', 'track:fast', false));
    const p2 = readTrackInfo(m2);
    assert.equal(p2.activeIdx, 1);
    assert.equal(p2.total, 4);
    assert.equal(p2.leftPercent, 37.5);
    m2.unmount();

    const m4 = mountWithProgress(makeStepList('stage:done', 'track:fast', false));
    const p4 = readTrackInfo(m4);
    assert.equal(p4.activeIdx, 3);
    assert.equal(p4.total, 4);
    assert.equal(p4.leftPercent, 87.5);
    m4.unmount();

    assert.ok(p1.leftPercent < p2.leftPercent && p2.leftPercent < p4.leftPercent);

    // 2. Priority fallback: blocked when no active, last done when no active/blocked, stepIndex when all pending
    const mBlocked = mountWithProgress(makeStepList('stage:judge', 'track:fast', true));
    const pBlocked = readTrackInfo(mBlocked);
    assert.equal(pBlocked.activeIdx, 1);
    assert.equal(pBlocked.leftPercent, 37.5);
    mBlocked.unmount();

    const allDoneProgress = {
      stepIndex: 4,
      totalSteps: 4,
      currentStage: 'stage:done',
      stageLabel: '已完成',
      isBlocked: false,
      steps: [
        { key: 'stage:work', label: '实施', state: 'done' },
        { key: 'stage:judge', label: '验收', state: 'done' },
        { key: 'stage:merge-queue', label: '待合并', state: 'done' },
        { key: 'stage:done', label: '已完成', state: 'done' },
      ],
    };
    const mAllDone = mountWithProgress(allDoneProgress);
    const pAllDone = readTrackInfo(mAllDone);
    assert.equal(pAllDone.activeIdx, 3);
    assert.equal(pAllDone.leftPercent, 87.5);
    mAllDone.unmount();

    const allPendingProgress = {
      stepIndex: 3,
      totalSteps: 4,
      currentStage: 'stage:merge-queue',
      stageLabel: '待合并',
      isBlocked: false,
      steps: [
        { key: 'stage:work', label: '实施', state: 'pending' },
        { key: 'stage:judge', label: '验收', state: 'pending' },
        { key: 'stage:merge-queue', label: '待合并', state: 'pending' },
        { key: 'stage:done', label: '已完成', state: 'pending' },
      ],
    };
    const mAllPending = mountWithProgress(allPendingProgress);
    const pAllPending = readTrackInfo(mAllPending);
    assert.equal(pAllPending.activeIdx, 2);
    assert.equal(pAllPending.leftPercent, 62.5);
    mAllPending.unmount();

    // 3. Safe degradation: 0/0, empty steps, and undefined progress never throw or emit NaN
    const mZero = mountWithProgress({
      stepIndex: 0,
      totalSteps: 0,
      currentStage: '',
      stageLabel: '',
      isBlocked: false,
      steps: [],
    });
    const pZero = readTrackInfo(mZero);
    assert.equal(Number.isFinite(pZero.leftPercent), true);
    assert.equal(pZero.leftStyle.includes('NaN'), false);
    mZero.unmount();

    const mNoSteps = mountWithProgress({
      stepIndex: 2,
      totalSteps: 4,
      currentStage: 'stage:judge',
      stageLabel: '验收',
      isBlocked: false,
      steps: [],
    });
    const pNoSteps = readTrackInfo(mNoSteps);
    assert.equal(pNoSteps.activeIdx, 1);
    assert.equal(pNoSteps.leftPercent, 37.5);
    mNoSteps.unmount();

    const mNullProgress = mountWithProgress(undefined);
    const pNull = readTrackInfo(mNullProgress);
    assert.equal(Number.isFinite(pNull.leftPercent), true);
    assert.equal(pNull.leftStyle.includes('NaN'), false);
    mNullProgress.unmount();
  } finally {
    env.cleanup();
  }
});

test('Workstation 13: Issue #38 compact single-layer busy cards, compact track/bar, idle rows, and all-idle Worker Pool pill collapse', async () => {
  const env = makeTempEnv('gtd-ws-compact-38-');
  try {
    const ui = await loadUiHarness(env.dir);
    const subs = makeFactorySubs('acme/app');
    const now = Date.now();

    const makeAllIdleStates = () => [
      {
        subscriptionId: subs[0].id,
        repo: 'acme/app',
        unit: 'Control',
        name: 'Control',
        role: 'control',
        routeMode: 'per-role',
        enabled: true,
        model: 'pro',
        conversationId: 'conv-ctrl',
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
        maxConcurrent: 2,
        status: 'idle',
        busyCount: 0,
        idleCount: 2,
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
            capabilities: ['cap:worker-a'],
            maxConcurrent: 1,
            enabled: true,
            status: 'idle',
            activeTasks: [],
          },
          {
            memberId: 'worker-b',
            unit: 'Worker-B',
            windowMode: 'ephemeral',
            conversationId: '',
            model: 'inherit',
            modelFamily: 'claude-or-codex',
            capabilities: ['cap:worker-b'],
            maxConcurrent: 1,
            enabled: true,
            status: 'idle',
            activeTasks: [],
          },
        ],
        activeTasks: [],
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
        model: 'pro',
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
            number: 38,
            kind: 'pr',
            title: 'Compact UI Redesign',
            htmlUrl: 'https://github.com/acme/app/pull/38',
            stage: 'stage:judge',
            priority: 'P1',
            slot: 'default',
            unit: 'Judge',
            acquiredAt: now - 120_000,
            expiresAt: now + 600_000,
            progress: makeStepList('stage:judge', 'track:fast', false),
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
    ];

    const mounted = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, props)),
      {
        repo: 'acme/app',
        tasks: [makeTask('acme/app', 38, { kind: 'pr', title: 'Compact UI Redesign', stage: 'stage:judge' })],
        subscriptions: [subs[0], subs[3], subs[4]],
        agentStates: makeAllIdleStates(),
        onInspectTask: () => {},
        onSyncNow: () => {},
      }
    );

    // 1. TeamOffice mode renders desks permanently without deleted showList / idle pills / collapse toggle
    assert.equal(
      mounted.findAll((el) => el.props?.['data-pool-idle-pills'] === 'true').length,
      0,
      'Deleted showList idle pill strip must not render'
    );
    assert.equal(
      mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('团队工位')).length,
      0,
      'TeamOffice header must not render collapse toggle button'
    );
    const officeText = mounted.textOf();
    assert.ok(officeText.includes('Control') && officeText.includes('Worker-A') && officeText.includes('Worker-B') && officeText.includes('Judge'));

    // 2. In filtered showResults mode, ActiveWorkstationCard keeps single-layer surface & compact track/bar
    mounted.update({
      repo: 'acme/app',
      tasks: [makeTask('acme/app', 38, { kind: 'pr', title: 'Compact UI Redesign', stage: 'stage:judge' })],
      subscriptions: [subs[0], subs[3], subs[4]],
      agentStates: makeAllIdleStates(),
      hasActiveFilter: true,
      matchesFilter: () => true,
      onInspectTask: () => {},
      onSyncNow: () => {},
    });

    const nestedBoxes = mounted.findAll((el) =>
      String(el.props?.className || '').includes('bg-background/75')
    );
    assert.equal(nestedBoxes.length, 0, 'Busy cards must remove nested bg-background/75 inner box');

    const track = mounted.findAll((el) => el.props?.['data-pipeline-character-track'] === 'true')[0];
    assert.ok(track);
    const trackCls = String(track.props?.className || '');
    assert.ok(trackCls.includes('h-7') && trackCls.includes('-mb-0.5'), `Expected compact h-7 -mb-0.5 track, got: ${trackCls}`);
    assert.equal(trackCls.includes('h-10'), false, 'Track must not retain h-10');

    const progressSegments = mounted.findAll(
      (el) => el.tag === 'span' && el.props?.tabIndex === 0 && Boolean(el.props?.['aria-label'])
    );
    assert.ok(progressSegments.length > 0);
    for (const seg of progressSegments) {
      assert.ok(String(seg.props?.className || '').includes('h-1.5'), 'Progress segments must use h-1.5');
    }

    // 3. Once Worker-A becomes busy in filtered mode, Expand Busy Member Only card renders cleanly
    const mixedStates = makeAllIdleStates();
    mixedStates[1].status = 'busy';
    mixedStates[1].busyCount = 1;
    mixedStates[1].idleCount = 1;
    mixedStates[1].memberStates[0].status = 'busy';
    mixedStates[1].memberStates[0].activeTasks = [
      {
        number: 40,
        kind: 'issue',
        title: 'Expand Busy Member Only',
        htmlUrl: 'https://github.com/acme/app/issues/40',
        stage: 'stage:work',
        priority: 'P1',
        slot: 'default',
        unit: 'Worker-A',
        acquiredAt: now - 60_000,
        expiresAt: now + 600_000,
        progress: makeStepList('stage:work', 'track:fast', false),
      },
    ];
    mixedStates[1].activeTasks = [...mixedStates[1].memberStates[0].activeTasks];

    mounted.update({
      repo: 'acme/app',
      tasks: [
        makeTask('acme/app', 38, { kind: 'pr', title: 'Compact UI Redesign', stage: 'stage:judge' }),
        makeTask('acme/app', 40, { kind: 'issue', title: 'Expand Busy Member Only', stage: 'stage:work' }),
      ],
      subscriptions: [subs[0], subs[3], subs[4]],
      agentStates: mixedStates,
      hasActiveFilter: true,
      matchesFilter: () => true,
      onInspectTask: () => {},
      onSyncNow: () => {},
    });

    assert.ok(mounted.textOf().includes('Expand Busy Member Only'));

    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('Workstation 14: Issue #38 idle slacking pixel characters (xs, 6 distinct actions, gtd-px-idle-* CSS & reduced-motion, idle role rows)', async () => {
  const env = makeTempEnv('gtd-ws-idle-px-38-');
  try {
    const ui = await loadUiHarness(env.dir);
    const roles = ['control', 'planner', 'sensor', 'worker', 'judge', 'custom'];
    const expectedIdleClasses = {
      control: ['gtd-px-idle-steam-1', 'gtd-px-idle-steam-2', 'gtd-px-idle-bob'],
      planner: ['gtd-px-idle-dots', 'gtd-px-idle-bob'],
      sensor: ['gtd-px-idle-zzz-1', 'gtd-px-idle-zzz-2', 'gtd-px-idle-nod'],
      worker: ['gtd-px-idle-game', 'gtd-px-idle-press', 'gtd-px-idle-bob'],
      judge: ['gtd-px-idle-toss', 'gtd-px-idle-bob'],
      custom: ['gtd-px-idle-sway', 'gtd-px-idle-blink', 'gtd-px-idle-note'],
    };
    const busyAnimClasses = [
      'gtd-px-bob',
      'gtd-px-hand-l',
      'gtd-px-hand-r',
      'gtd-px-cursor',
      'gtd-px-spark',
      'gtd-px-wave-1',
      'gtd-px-wave-2',
      'gtd-px-node-1',
      'gtd-px-node-2',
      'gtd-px-pointer',
      'gtd-px-radar',
      'gtd-px-blip',
      'gtd-px-scale',
      'gtd-px-antenna',
      'gtd-px-eye',
    ];

    const idleShapes = new Set();
    for (const role of roles) {
      const idleMount = ui.__mount((props) => ui.createElement(ui.RoleWorkstationSvg, props), {
        role,
        busy: false,
        size: 'xs',
      });
      const busyMount = ui.__mount((props) => ui.createElement(ui.RoleWorkstationSvg, props), {
        role,
        busy: true,
        size: 'sm',
      });

      const idleSvg = idleMount.findAll(isWorkstationSvg)[0];
      const busySvg = busyMount.findAll(isWorkstationSvg)[0];
      assert.ok(idleSvg && busySvg, `Must render idle xs and busy sm SVGs for ${role}`);

      const idleCls = String(idleSvg.props?.className || '');
      assert.ok(
        idleCls.includes('h-6') && idleCls.includes('aspect-[32/20]') && idleCls.includes('bg-transparent'),
        `size="xs" must use h-6 aspect-[32/20] bg-transparent for ${role}, got: ${idleCls}`
      );
      assert.equal(idleSvg.props?.shapeRendering, 'crispEdges');
      assert.equal(idleSvg.props?.['data-busy'], 'false');

      const idleShape = serializeElShape(idleSvg);
      const busyShape = serializeElShape(busySvg);
      assert.notEqual(idleShape, busyShape, `Idle ${role} scene must differ from busy ${role} scene`);
      idleShapes.add(idleShape);

      const allClassStrings = idleMount
        .findAll((el) => typeof el.props?.className === 'string')
        .map((el) => el.props.className);
      for (const expectedCls of expectedIdleClasses[role]) {
        assert.ok(
          allClassStrings.some((s) => s.split(/\s+/).includes(expectedCls)),
          `Idle ${role} must use ${expectedCls}`
        );
      }
      for (const busyCls of busyAnimClasses) {
        assert.equal(
          allClassStrings.some((s) => s.split(/\s+/).includes(busyCls)),
          false,
          `Idle ${role} must NOT use busy class ${busyCls}`
        );
      }

      idleMount.unmount();
      busyMount.unmount();
    }
    assert.equal(idleShapes.size, 6, 'All 6 idle role scenes must have distinct pixel geometry');

    // Verify globals.css defines slow 2.4s-3.6s steps(...) gtd-px-idle-* animations & reduced-motion disablement
    const cssText = fs.readFileSync(path.join(PROJECT_ROOT, 'src/ui/globals.css'), 'utf8');
    const allExpectedIdleCssClasses = [...new Set(Object.values(expectedIdleClasses).flat())];
    const reduceBlockMatch = cssText.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*)\}\s*$/);
    assert.ok(reduceBlockMatch, 'globals.css must declare prefers-reduced-motion: reduce block');
    const reduceBlock = reduceBlockMatch[1];

    for (const clsName of allExpectedIdleCssClasses) {
      const ruleRegex = new RegExp(`\\.${clsName}\\s*\\{[^}]*animation:[^;]*?(\\d+(?:\\.\\d+)?)s\\s+steps\\(`, 'm');
      const m = cssText.match(ruleRegex);
      assert.ok(m, `globals.css must define .${clsName} with steps(...) animation`);
      const duration = Number(m[1]);
      assert.ok(
        duration >= 2.4 && duration <= 3.6,
        `.${clsName} duration must be in slow 2.4s-3.6s idle range, got ${duration}s`
      );
      assert.ok(
        reduceBlock.includes(`.${clsName}`),
        `prefers-reduced-motion block must include .${clsName}`
      );
    }

    // Verify RoleStationsView renders size="xs" busy={false} pixel characters on all idle role rows & idle pool pills
    const subs = [
      ...makeFactorySubs('acme/app'),
      makeSub('acme/app', 'SecurityBot', 'custom', {
        id: 'sub:acme__app:custom-sec',
        routeMode: 'ephemeral',
        rules: { itemKinds: ['pr'], allLabels: ['sec:review'] },
      }),
    ];
    const idleAgentStates = [
      {
        subscriptionId: subs[0].id,
        repo: 'acme/app',
        unit: 'Control',
        name: 'Control',
        role: 'control',
        routeMode: 'per-role',
        enabled: true,
        model: 'pro',
        conversationId: 'conv-ctrl',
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
        subscriptionId: subs[1].id,
        repo: 'acme/app',
        unit: 'Planner',
        name: 'Planner',
        role: 'planner',
        routeMode: 'ephemeral',
        enabled: true,
        model: 'pro',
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
        model: 'pro',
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
        maxConcurrent: 2,
        status: 'idle',
        busyCount: 0,
        idleCount: 2,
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
            capabilities: ['cap:worker-a'],
            maxConcurrent: 1,
            enabled: true,
            status: 'idle',
            activeTasks: [],
          },
          {
            memberId: 'worker-b',
            unit: 'Worker-B',
            windowMode: 'ephemeral',
            conversationId: '',
            model: 'inherit',
            modelFamily: 'claude-or-codex',
            capabilities: ['cap:worker-b'],
            maxConcurrent: 1,
            enabled: true,
            status: 'idle',
            activeTasks: [],
          },
        ],
        activeTasks: [],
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
        model: 'pro',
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
    ];

    const mountedView = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, props)),
      {
        repo: 'acme/app',
        tasks: [],
        subscriptions: subs,
        agentStates: idleAgentStates,
        onInspectTask: () => {},
        onSyncNow: () => {},
      }
    );

    // RoleStationsView now renders TeamOffice permanently (no idle role list rows / pills)
    assert.equal(
      mountedView.findAll((el) => String(el.props?.className || '').includes('gtd-office-room')).length,
      1,
      'RoleStationsView must always render TeamOffice room'
    );
    assert.equal(
      mountedView.findAll((el) => el.props?.['data-pool-idle-pills'] === 'true').length,
      0,
      'RoleStationsView must not render deleted idle pool pills'
    );
    for (const label of ['Control', 'Planner', 'Sensor', 'Worker-A', 'Worker-B', 'Judge']) {
      assert.ok(mountedView.textOf().includes(label), `TeamOffice must render idle desk ${label}`);
    }

    mountedView.unmount();
  } finally {
    env.cleanup();
  }
});

test('Team desks keep member order and route busy, idle, unbound and disabled seats without dispatching', async () => {
  const env = makeTempEnv('gtd-office-');
  const browser = setupMockBrowserEnv();
  try {
    const ui = await loadUiHarness(env.dir);
    const repo = 'acme/app';
    const subscriptions = makeFactorySubs(repo);
    const [control, planner, sensor, pool, judge] = subscriptions;
    Object.assign(planner, { routeMode: 'per-role', conversationId: '' });
    Object.assign(pool.poolMembers[1], { windowMode: 'bound', conversationId: '' });
    judge.enabled = false;
    const tasks = [
      makeTask(repo, 11, { stage: 'stage:work' }),
      makeTask(repo, 12, { stage: 'stage:blocked' }),
      makeTask(repo, 13, { stage: 'stage:work' }),
    ];
    const calls = [];
    const officeActions = {
      thisWindow: { convId: control.conversationId, source: 'host', identifiedAt: 0 },
      conversationTitles: { [control.conversationId]: 'Control Window' },
      onOpenTeam: () => calls.push('team'),
      onIdentify: () => calls.push('identify'),
      onSwitchRole: (from, to) => calls.push(['switch', from?.label || null, to.label]),
      onUnbind: t => calls.push(['unbind', t.label]),
      onOpenHumanChannel: s => calls.push(['channel', s.id]),
      onOpenBindDialog: t => calls.push([t.subscriptionId, t.memberId]),
      onOpenRoleDetail: s => calls.push(s.id),
    };
    const props = {
      repo, tasks, subscriptions, officeActions,
      occupancies: [{
        subscription_id: pool.id, member_id: 'worker-a', unit: 'Worker-A',
        repo, number: 11, slot: 'default', status: 'busy', acquired_at: Date.now(),
      }],
      onInspectTask: t => calls.push(t.number),
      onSyncNow: () => assert.fail('Navigation must not start a sync'),
    };
    const view = ui.__mount(
      p => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TasksView, p)), props
    );
    const desks = () => view.findAll(el => el.tag === 'button' && el.props['data-desk']);
    const button = text => view.findAll(el => el.tag === 'button' && view.textOf(el).includes(text))[0];
    const ids = [control.id, planner.id, sensor.id, 'worker-a', 'worker-b', judge.id];
    assert.deepEqual(desks().map(el => el.props['data-desk']), ids);
    assert.deepEqual(desks().map(el => el.props['data-status']),
      ['idle', 'unbound', 'idle', 'busy', 'unbound', 'disabled']);
    assert.match(view.textOf(button('团队工位')), /1 忙碌.*2 空闲.*2 待绑定.*1 已停用/);
    const deskMotions = () => view.findAll(el => el.props?.className === 'gtd-office-person')
      .map(el => el.props['data-motion']);
    assert.deepEqual(deskMotions(), ['0-idle', undefined, '2-idle', '3-busy', undefined, undefined]);
    assert.equal(view.findAll(el => el.props?.className === 'gtd-office-room').length, 1);
    assert.equal(view.findAll(el => el.props?.className === 'gtd-office-roster').length, 0);
    assert.equal(button('紧凑工位'), undefined);
    assert.equal(button('办公室'), undefined);
    assert.ok(button('管理团队'), '管理团队 button must render in TeamOffice header');
    assert.ok(view.textOf(button('管理团队')).includes('2'), '管理团队 badge must show 2 unbound roles');
    const thisWindowStation = view.findAll(el => el.props?.className === 'gtd-office-station' && el.props?.['data-this-window'] === 'true');
    assert.equal(thisWindowStation.length, 1);
    assert.ok(view.textOf(thisWindowStation[0]).includes('本窗'));
    assert.equal(view.findAll(el => el.props?.className === 'gtd-office-here-glow', thisWindowStation[0]).length, 1);
    assert.equal(view.textOf().includes('角色待办'), false);
    assert.equal(button('1 项阻塞'), undefined, 'RoleStationsView must not render duplicate yellow blocked banner');
    const job = () => officeBubble(view, p => p['data-job'] === 11);
    const queue = () => officeBubble(view, p => p['aria-label']?.includes('Worker Pool 共享'));
    const enter = (bubble, pointerType = 'mouse') => {
      const { surface } = bubble();
      surface.props.onPointerEnter({ pointerType, currentTarget: surface });
      view.settle();
    };
    const leave = bubble => {
      const { surface } = bubble();
      surface.props.onPointerLeave({ currentTarget: surface });
      view.settle();
    };
    const focusJob = () => {
      const { trigger } = job();
      trigger.props.onFocus({ currentTarget: trigger });
      view.settle();
    };
    assert.match(job().trigger.props['aria-label'], /Worker-A.*#11.*实施.*4\/6/);
    assert.equal(findInSubtree(job().trigger, el => el.props?.['data-step'] === 'active').length, 1);
    assert.equal(job().trigger.props['aria-haspopup'], undefined);
    enter(job, 'touch');
    assert.equal(job().trigger.props['aria-expanded'], false);
    assert.equal(job().detail.props.disabled, true);
    view.clickElement(job().trigger);
    assert.equal(job().trigger.props['aria-pressed'], true, 'A tap pins the preview');
    leave(job);
    enter(queue);
    assert.equal(queue().trigger.props['aria-expanded'], false, 'Passing another desk must not steal a pinned preview');
    assert.equal(job().trigger.props['aria-expanded'], true);
    view.clickElement(job().trigger);
    assert.equal(job().trigger.props['aria-expanded'], false);
    assert.equal(view.findAll(isSheetContent).length, 0);
    assert.deepEqual(calls, [], 'Tapping the bubble never opens a sheet');
    enter(job);
    assert.equal(job().trigger.props['aria-expanded'], true);
    assert.match(view.textOf(job().surface), /Task #11.*Worker-A.*已耗时/);
    assert.equal(view.findAll(el => el.props?.['data-job'] === 11).length, 1);
    assert.equal(view.textOf().includes('点击查看任务'), false);
    assert.equal(210 + job().surface.props.style.left + job().surface.props.style.width, 310);
    assert.deepEqual(calls, [], 'Hovering does not open a sheet or start a request');
    assert.equal(job().detail.props.disabled, false);
    assert.equal(view.textOf(job().detail), '详情');
    view.clickElement(job().detail);
    assert.deepEqual(calls.splice(0), [11]);
    assert.equal(job().trigger.props['aria-expanded'], false);
    assert.equal(job().detail.props.disabled, true);
    focusJob();
    assert.equal(job().trigger.props['aria-expanded'], true);
    const { surface, detail } = job();
    surface.props.onBlur({ currentTarget: surface, relatedTarget: detail });
    browser.document.emit('pointerdown', { target: detail });
    view.settle();
    assert.equal(job().trigger.props['aria-expanded'], true, 'Tab can reach details without losing the preview');
    enter(queue);
    assert.equal(job().trigger.props['aria-expanded'], false, 'Only one job may remain expanded after focus returns');
    assert.equal(queue().trigger.props['aria-expanded'], true);
    leave(queue);
    assert.equal(queue().trigger.props['aria-expanded'], false);
    focusJob();
    assert.equal(job().trigger.props['aria-expanded'], true);
    browser.document.emit('keydown', { key: 'Escape' });
    view.settle();
    assert.equal(job().trigger.props['aria-expanded'], false);
    enter(job);
    view.clickElement(job().trigger);
    leave(job);
    assert.equal(job().trigger.props['aria-pressed'], true);
    browser.document.emit('pointerdown', { target: {} });
    view.settle();
    assert.equal(job().trigger.props['aria-expanded'], false);
    assert.equal(view.findAll(el => el.props?.['aria-pressed'] !== undefined &&
      el.props?.['aria-label']?.includes('Worker Pool 共享')).length, 1);
    const pending = () => officeBubble(view, p => p['aria-label']?.includes('1 阻塞'));
    view.clickElement(pending().trigger);
    assert.equal(view.textOf(pending().detail), '详情');
    assert.deepEqual(calls, []);
    view.clickElement(pending().detail);
    assert.deepEqual(calls.splice(0), [12]);
    const rollup = () => view.findAll(el => el.tag === 'button' && /^(执行中|待办|阻塞|未分配) \d+ 项$/.test(el.props?.['aria-label']));
    assert.deepEqual(rollup().map(el => el.props['aria-label']), ['执行中 1 项', '待办 1 项', '阻塞 1 项', '未分配 0 项']);
    view.clickElement(rollup()[1]);
    assert.equal(rollup()[1].props['aria-expanded'], true);
    assert.ok(button('Task #13'));
    view.clickElement(rollup()[1]);
    assert.equal(rollup()[1].props['aria-expanded'], false);
    assert.match(desks()[3].props['aria-label'], /Worker-A.*#11/);
    view.clickElement(desks()[3]);
    view.clickElement(desks()[4]);
    view.clickElement(desks()[1]);
    view.clickElement(desks()[2]);
    view.clickElement(desks()[5]);
    view.clickElement(button('管理团队'));
    assert.deepEqual(calls.splice(0), [11, [pool.id, 'worker-b'], [planner.id, ''], sensor.id, judge.id, 'team']);

    // Verify ⋯ hover menus: Control (this window) vs Worker-B (other unbound) vs switch/unbind AlertDialogs
    const controlMenu = view.findAll(el => el.props?.['aria-label'] === 'Control 操作菜单')[0]?.parent;
    assert.ok(controlMenu, 'Control ⋯ menu must exist');
    assert.ok(view.textOf(controlMenu).includes(control.conversationId.slice(0, 8)), 'This-window menu must show short window ID');
    view.clickElement(view.findAll(el => el.tag === 'button' && view.textOf(el) === '外部沟通渠道设置', controlMenu)[0]);
    view.clickElement(view.findAll(el => el.tag === 'button' && view.textOf(el) === '重新识别本窗口', controlMenu)[0]);
    assert.deepEqual(calls.splice(0), [['channel', control.id], 'identify']);

    view.clickElement(view.findAll(el => el.tag === 'button' && view.textOf(el) === '解除本窗口绑定', controlMenu)[0]);
    const unbindConfirmBtn = view.findAll(el => el.tag === 'button' && view.textOf(el) === '确认解除')[0];
    assert.ok(unbindConfirmBtn, 'Unbind must open AlertDialog confirmation');
    view.clickElement(unbindConfirmBtn);
    assert.deepEqual(calls.splice(0), [['unbind', 'Control']]);

    const workerBMenu = view.findAll(el => el.props?.['aria-label'] === 'Worker-B 操作菜单')[0]?.parent;
    assert.ok(workerBMenu, 'Worker-B pool member must mount independent ⋯ menu');
    view.clickElement(view.findAll(el => el.tag === 'button' && view.textOf(el) === '切换本窗口为 Worker-B', workerBMenu)[0]);
    const switchConfirmBtn = view.findAll(el => el.tag === 'button' && view.textOf(el) === '确认切换')[0];
    assert.ok(switchConfirmBtn, 'Switch role must open AlertDialog confirmation');
    view.clickElement(switchConfirmBtn);
    assert.deepEqual(calls.splice(0), [['switch', 'Control', 'Worker-B']]);

    // TaskSummary 阻塞 1 项 still expands blocked task #12 directly
    view.clickElement(rollup()[2]);
    const summarySection = view.findAll(el => el.props?.['aria-label'] === '任务总览')[0];
    const summaryTask12 = view.findAll(el => el.tag === 'button' && view.textOf(el).includes('Task #12'), summarySection)[0];
    assert.ok(summaryTask12);
    view.clickElement(summaryTask12);
    assert.deepEqual(calls.splice(0), [12]);
    assert.equal(view.findAll(el => el.props?.className === 'gtd-office-room').length, 1);
    assert.deepEqual(desks().map(el => el.props['data-desk']), ids);
    view.clickElement(desks()[0]);
    assert.match(view.textOf(view.findAll(isSheetContent)[0]), /Task #12/);
    assert.match(view.textOf(view.findAll(isSheetContent)[0]), /1 阻塞/);
    view.clickElement(view.findAll(el => el.props?.['aria-label'] === '关闭')[0]);
    // 团队工位 has no collapse button; TeamOffice room stays mounted with all 6 desks
    assert.equal(button('团队工位'), undefined, 'TeamOffice header must not render collapse toggle button');
    assert.equal(view.findAll(el => el.props?.className === 'gtd-office-room').length, 1);
    assert.equal(desks().length, 6);
    view.update({ ...props, occupancies: [] });
    assert.deepEqual(desks().map(el => el.props['data-desk']), ids);
    assert.equal(desks()[3].props['data-status'], 'idle');
    assert.deepEqual(deskMotions(), ['0-idle', undefined, '2-idle', '3-idle', undefined, undefined]);
    view.unmount();
  } finally {
    browser.restore();
    env.cleanup();
  }
});

test('RoleStationsView forwards hostRuntimes to TeamOffice and renders hostId / 目标离线 badges visibly on desks', async () => {
  const env = makeTempEnv('gtd-office-host-target-');
  try {
    const ui = await loadUiHarness(env.dir);
    const repo = 'acme/app';
    const subs = makeFactorySubs(repo);
    subs[1].nodeId = 'node:online01';
    subs[1].hostId = 'mac-mini-01';
    subs[4].nodeId = 'node:offline02';
    subs[4].hostId = 'remote-judge';
    const hostRuntimes = [
      { nodeId: 'node:online01', hostId: 'mac-mini-01', displayName: 'Mac Mini', status: 'online', online: true, lastSeenAt: Date.now() },
      { nodeId: 'node:offline02', hostId: 'remote-judge', displayName: 'Remote Judge', status: 'offline', online: false, lastSeenAt: Date.now() - 300_000 },
    ];
    const agentStates = ui.StatusLib.resolveRepoAgentStates({
      repo,
      subscriptions: subs,
      tasks: [],
    });
    const mounted = ui.__mount(
      (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, p)),
      {
        repo,
        tasks: [],
        subscriptions: subs,
        agentStates,
        hostRuntimes,
        onInspectTask: () => {},
      }
    );
    const text = mounted.textOf();
    assert.ok(text.includes('mac-mini-01'), 'Online target host desk must display hostId badge');
    const offlineDesk = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-host-offline'] === 'true')[0];
    assert.ok(offlineDesk, 'Offline target host desk must expose data-host-offline="true"');
    assert.ok(mounted.textOf(offlineDesk).includes('离线'), 'Offline target host desk must display 离线 status');
    const offlineBadge = mounted.findAll((el) => el.props?.['data-target-offline'] === 'true', offlineDesk)[0];
    assert.ok(offlineBadge, 'Offline desk must expose data-target-offline="true"');
    assert.equal(mounted.textOf(offlineBadge), 'remote-judge', 'Offline badge must preserve visible host label');
    assert.ok(String(offlineDesk.props['aria-label'] || '').includes('目标离线: remote-judge'));
    const placeholders = mounted.findAll((el) => el.props?.['data-host-slot'] === 'placeholder');
    assert.equal(
      placeholders.length,
      4,
      'Local desks in a room with remote hosts must reserve equal-height host slot placeholders'
    );
    assert.equal(
      mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('团队工位')).length,
      0,
      'TeamOffice must stay expanded without collapse toggle button'
    );
    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('TeamOffice prioritizes pool member hostId over subscription hostId, truncates long hostId, and omits placeholder in all-local rooms', async () => {
  const env = makeTempEnv('gtd-office-host-member-');
  try {
    const ui = await loadUiHarness(env.dir);
    const repo = 'acme/app';
    const subs = makeFactorySubs(repo);
    const workerSub = subs.find((s) => s.role === 'worker');
    assert.ok(workerSub && workerSub.poolMembers?.length >= 2);
    workerSub.nodeId = 'node:role-default';
    workerSub.hostId = 'role-fallback-host';
    const longMemberHost = 'very-long-worker-a-remote-host-identifier-0123456789';
    workerSub.poolMembers[0].nodeId = 'node:worker-a';
    workerSub.poolMembers[0].hostId = longMemberHost;
    workerSub.poolMembers[1].nodeId = '';
    workerSub.poolMembers[1].hostId = '';
    const hostRuntimes = [
      { nodeId: 'node:role-default', hostId: 'role-fallback-host', displayName: 'Role Host', status: 'online', online: true, lastSeenAt: Date.now() },
      { nodeId: 'node:worker-a', hostId: longMemberHost, displayName: 'Worker A Host', status: 'online', online: true, lastSeenAt: Date.now() },
    ];
    const agentStates = ui.StatusLib.resolveRepoAgentStates({
      repo,
      subscriptions: subs,
      tasks: [],
    });
    const mounted = ui.__mount(
      (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, p)),
      {
        repo,
        tasks: [],
        subscriptions: subs,
        agentStates,
        hostRuntimes,
        onInspectTask: () => {},
      }
    );
    const workerADesk = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === workerSub.poolMembers[0].memberId)[0];
    const workerBDesk = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === workerSub.poolMembers[1].memberId)[0];
    assert.ok(workerADesk && workerBDesk);
    const longBadge = mounted.findAll((el) => el.props?.['data-target-host'] === longMemberHost, workerADesk)[0];
    assert.ok(longBadge, 'Pool member hostId must override role-level hostId');
    assert.ok(String(longBadge.props?.className || '').includes('max-w-full'), 'Host badge must constrain max-w-full');
    const longBadgeLabel = mounted.findAll((el) => el.tag === 'span' && String(el.props?.className || '').includes('truncate'), longBadge)[0];
    assert.ok(longBadgeLabel && mounted.textOf(longBadgeLabel).includes(longMemberHost), 'Long hostId text must be wrapped in truncate span');
    const fallbackBadge = mounted.findAll((el) => el.props?.['data-target-host'] === 'role-fallback-host', workerBDesk)[0];
    assert.ok(fallbackBadge, 'Pool member without member-level host must inherit role-level hostId');
    assert.equal(
      mounted.findAll((el) => el.props?.['data-host-slot'] === 'placeholder').length,
      4,
      'Remaining local desks must keep alignment placeholder slots'
    );
    mounted.unmount();

    // All-local default room: zero placeholders and zero host badges
    const localSubs = makeFactorySubs(repo);
    const localAgents = ui.StatusLib.resolveRepoAgentStates({
      repo,
      subscriptions: localSubs,
      tasks: [],
    });
    const localMounted = ui.__mount(
      (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, p)),
      {
        repo,
        tasks: [],
        subscriptions: localSubs,
        agentStates: localAgents,
        hostRuntimes: [],
        onInspectTask: () => {},
      }
    );
    assert.equal(localMounted.findAll((el) => el.props?.['data-target-host']).length, 0);
    assert.equal(
      localMounted.findAll((el) => el.props?.['data-host-slot'] === 'placeholder').length,
      0,
      'All-local room must NOT render extra host slot placeholders'
    );
    localMounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('Team desks reveal large teams, search pending tasks directly and review multiple blocked tasks', async () => {
  const env = makeTempEnv('gtd-office-search-');
  const browser = setupMockBrowserEnv();
  try {
    const ui = await loadUiHarness(env.dir);
    const repo = 'acme/app';
    const subscriptions = [...makeFactorySubs(repo), makeSub(repo, 'Extra', 'custom', { enabled: false })];
    const tasks = [
      makeTask(repo, 21, { title: 'Find this spec', stage: 'stage:spec' }),
      makeTask(repo, 22, { title: 'Review access', stage: 'stage:human-gate' }),
      makeTask(repo, 23, { title: 'Waiting for approval', stage: 'stage:blocked' }),
    ];
    const opened = [];
    const props = {
      repo, tasks, subscriptions,
      officeActions: { onOpenBindDialog() {}, onOpenRoleDetail() {} },
      onInspectTask: item => opened.push(item.number),
      onSyncNow: () => assert.fail('Resetting filters must not start a sync'),
    };
    const view = ui.__mount(
      p => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TasksView, p)), props
    );
    const desks = () => view.findAll(el => el.tag === 'button' && el.props['data-desk']);
    const button = text => view.findAll(el => el.tag === 'button' && view.textOf(el).includes(text))[0];
    assert.equal(desks().length, 6);
    view.clickElement(button('再看 1 个工位'));
    assert.equal(desks().length, 7);
    view.clickElement(button('仅显示前 6 个工位'));
    assert.equal(desks().length, 6);
    view.clickElement(view.findAll(el => el.props?.['aria-label'] === '搜索任务')[0]);
    const input = () => view.findAll(el => el.tag === 'input')[0];
    view.changeValue(input(), '#21');
    assert.equal(desks().length, 0);
    assert.ok(button('Find this spec'));
    view.clickElement(button('Find this spec'));
    assert.deepEqual(opened, [21]);
    view.changeValue(input(), 'missing title');
    view.clickElement(button('清除筛选'));
    assert.equal(desks().length, 6);
    assert.equal(button('2 项阻塞'), undefined, 'Duplicate yellow blocked banner must not render');
    view.clickElement(button('阶段列表'));
    view.clickElement(button('阻塞 2'));
    assert.equal(button('阶段列表').props['aria-pressed'], true);
    assert.ok(button('Review access') && button('Waiting for approval'));
    assert.equal(button('Find this spec'), undefined);
    view.unmount();
  } finally {
    browser.restore();
  }
});

test('Workstation 15: Issue #57 stalled worker displays 停滞待确认, last active time, non-busy sprite, summary count, and quick release action', async () => {
  const env = makeTempEnv('gtd-ws15-stalled-');
  try {
    const ui = await loadUiHarness(env.dir);
    const repo = 'acme/app';
    const nowMs = Date.now();
    const subs = makeFactorySubs(repo);
    const tasks = [
      makeTask({
        repo,
        number: 52,
        title: 'Stalled worker task',
        stage: 'stage:work',
        priority: 'P1',
        track: 'track:fast',
      }),
      makeTask({
        repo,
        number: 55,
        title: 'Active sensor task',
        stage: 'stage:sensor',
        priority: 'P0',
        track: 'track:full',
      }),
    ];

    const agentStates = [
      {
        subscriptionId: subs[0].id,
        repo,
        unit: 'Control',
        name: 'Control',
        role: 'control',
        routeMode: 'per-role',
        enabled: true,
        model: 'pro',
        conversationId: 'conv-ctrl',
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
        subscriptionId: subs[1].id,
        repo,
        unit: 'Planner',
        name: 'Planner',
        role: 'planner',
        routeMode: 'ephemeral',
        enabled: true,
        model: 'pro',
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
        repo,
        unit: 'Sensor',
        name: 'Sensor',
        role: 'sensor',
        routeMode: 'ephemeral',
        enabled: true,
        model: 'pro',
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
            number: 55,
            kind: 'issue',
            title: 'Active sensor task',
            htmlUrl: `https://github.com/${repo}/issues/55`,
            stage: 'stage:sensor',
            priority: 'P0',
            slot: 'default',
            unit: 'Sensor',
            memberId: `ephemeral:${subs[2].id}`,
            conversationId: 'conv-sensor-55',
            acquiredAt: nowMs - 60_000,
            expiresAt: nowMs + 2_400_000,
            liveness: 'running',
            isStalled: false,
            lastActiveAt: nowMs - 5_000,
            progress: ui.StatusLib.computeTaskPipelineProgress(tasks[1]),
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
      {
        subscriptionId: subs[3].id,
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
        isStalled: true,
        stalledCount: 1,
        busyCount: 0,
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
            capabilities: ['cap:worker-a'],
            maxConcurrent: 1,
            enabled: true,
            status: 'stalled',
            isStalled: true,
            lastActiveAt: nowMs - 5 * 60_000,
            activeTasks: [
              {
                number: 52,
                kind: 'issue',
                title: 'Stalled worker task',
                htmlUrl: `https://github.com/${repo}/issues/52`,
                stage: 'stage:work',
                priority: 'P1',
                slot: 'default',
                unit: 'Worker-A',
                memberId: 'worker-a',
                conversationId: 'conv-wa-52',
                acquiredAt: nowMs - 7 * 60_000,
                expiresAt: nowMs + 2_000_000,
                liveness: 'stalled',
                isStalled: true,
                conversationRunState: 'RUN_STATE_IDLE',
                lastActiveAt: nowMs - 5 * 60_000,
                progress: ui.StatusLib.computeTaskPipelineProgress(tasks[0]),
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
            capabilities: ['cap:worker-b'],
            maxConcurrent: 1,
            enabled: true,
            status: 'idle',
            activeTasks: [],
          },
        ],
        activeTasks: [],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
      {
        subscriptionId: subs[4].id,
        repo,
        unit: 'Judge',
        name: 'Judge',
        role: 'judge',
        routeMode: 'ephemeral',
        enabled: true,
        model: 'pro',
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
    ];

    const releasedCalls = [];
    const mounted = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TasksView, props)),
      {
        repo,
        tasks,
        subscriptions: subs,
        agentStates,
        syncSummary: {
          githubLastPollAt: nowMs - 5_000,
          sidecarLastTickAt: nowMs - 2_000,
          sidecarRunning: true,
          channelLastPollAt: 0,
          activeAgentCount: 1,
          totalAgentCount: 5,
        },
        onInspectTask: () => {},
        onReleaseSlot: (args) => releasedCalls.push(args),
        onSyncNow: () => {},
      }
    );

    const fullText = mounted.textOf();
    assert.ok(fullText.includes('1/5 忙碌'), 'Summary bar must show 1/5 忙碌 (excluding stalled worker)');
    assert.ok(fullText.includes('1 停滞'), 'Summary bar must show 1 停滞');
    assert.ok(fullText.includes('停滞待确认'), 'Must show 停滞待确认 status for stalled worker');
    assert.ok(fullText.includes('最后活跃'), 'Must show last active time in TeamOffice bubble');

    // Filter to search results so ActiveWorkstationCard renders stalled banner, non-busy sprite, and 释放占用 action
    const searchBtn15 = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '搜索任务'
    )[0];
    assert.ok(searchBtn15);
    mounted.clickElement(searchBtn15);
    mounted.changeValue(mounted.findAll((el) => el.tag === 'input')[0], 'task');

    const filtered15Text = mounted.textOf();
    assert.ok(filtered15Text.includes('持有租约但会话已停滞'), 'Must show stalled notice in filtered ActiveWorkstationCard');
    assert.ok(filtered15Text.includes('最后活跃'), 'Must show last active time in stalled notice');

    // Verify Sensor sprite is busy while Worker-A sprite is non-busy
    const workerSvgs = mounted.findAll(
      (el) => el.tag === 'svg' && el.props?.['data-role'] === 'worker'
    );
    assert.ok(workerSvgs.length >= 1);
    assert.ok(
      workerSvgs.every((s) => s.props?.['data-busy'] === 'false'),
      'Stalled Worker-A must not animate as busy'
    );

    const sensorSvgs = mounted.findAll(
      (el) => el.tag === 'svg' && el.props?.['data-role'] === 'sensor'
    );
    assert.ok(sensorSvgs.some((s) => s.props?.['data-busy'] === 'true'));

    // Quick release button triggers onReleaseSlot with exact occupancy parameters
    const releaseBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('释放占用')
    )[0];
    assert.ok(releaseBtn, 'Must render 释放占用 button on stalled card');
    mounted.clickElement(releaseBtn);
    assert.deepEqual(releasedCalls, [
      { repo, number: 52, memberId: 'worker-a', slot: 'default' },
    ]);

    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('RoleStationsView attaches Radix Tooltip on truncated stalled notice and resolves fallback memberId by routeMode', async () => {
  const env = makeTempEnv('gtd-ui-stalled-ephem-');
  try {
    const ui = await loadUiHarness(env.dir);
    const repo = 'acme/ephem-stalled-repo';
    const nowMs = Date.now();
    const sensorSub = {
      id: 'sub:acme__ephem-stalled-repo:sensor',
      repo,
      name: 'Sensor',
      unit: 'Sensor',
      role: 'sensor',
      enabled: true,
      routeMode: 'ephemeral',
      model: 'pro',
      conversationId: '',
      maxConcurrent: 1,
      rules: { itemKinds: ['issue'], allLabels: ['stage:sensor'] },
      poolMembers: [],
    };
    const controlSub = {
      id: 'sub:acme__ephem-stalled-repo:control',
      repo,
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      model: 'pro',
      conversationId: 'conv-control-bound',
      maxConcurrent: 1,
      rules: { itemKinds: ['issue'], allLabels: ['stage:control'] },
      poolMembers: [],
    };
    const plannerSub = {
      id: 'sub:acme__ephem-stalled-repo:planner',
      repo,
      name: 'Planner',
      unit: 'Planner',
      role: 'planner',
      enabled: true,
      routeMode: 'active-pane',
      model: 'inherit',
      conversationId: '',
      maxConcurrent: 1,
      rules: { itemKinds: ['issue'], allLabels: ['stage:plan'] },
      poolMembers: [],
    };
    const sensorTask = {
      repo,
      number: 88,
      kind: 'issue',
      title: 'Stalled sensor item',
      html_url: `https://github.com/${repo}/issues/88`,
      stage: 'stage:sensor',
      priority: 'P1',
      labels: ['stage:sensor', 'P1'],
      updated_at_ms: nowMs - 10_000,
      has_human_override: false,
      active_leases: {},
    };
    const controlTask = {
      repo,
      number: 89,
      kind: 'issue',
      title: 'Stalled per-role control item',
      html_url: `https://github.com/${repo}/issues/89`,
      stage: 'stage:control',
      priority: 'P1',
      labels: ['stage:control', 'P1'],
      updated_at_ms: nowMs - 12_000,
      has_human_override: false,
      active_leases: {},
    };
    const plannerTask = {
      repo,
      number: 90,
      kind: 'issue',
      title: 'Stalled active-pane planner item',
      html_url: `https://github.com/${repo}/issues/90`,
      stage: 'stage:plan',
      priority: 'P2',
      labels: ['stage:plan', 'P2'],
      updated_at_ms: nowMs - 15_000,
      has_human_override: false,
      active_leases: {},
    };
    const agentStates = [
      {
        subscriptionId: sensorSub.id,
        repo,
        unit: 'Sensor',
        name: 'Sensor',
        role: 'sensor',
        routeMode: 'ephemeral',
        enabled: true,
        model: 'pro',
        conversationId: '',
        maxConcurrent: 1,
        status: 'stalled',
        isStalled: true,
        stalledCount: 1,
        busyCount: 0,
        idleCount: 0,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [
          {
            number: 88,
            kind: 'issue',
            title: 'Stalled sensor item',
            htmlUrl: `https://github.com/${repo}/issues/88`,
            stage: 'stage:sensor',
            priority: 'P1',
            slot: 'default',
            unit: 'Sensor',
            memberId: '', // omit memberId to exercise RoleStationsView fallback
            conversationId: 'conv-sensor-88',
            acquiredAt: nowMs - 600_000,
            expiresAt: nowMs + 1_800_000,
            liveness: 'stalled',
            isStalled: true,
            lastActiveAt: 0,
            progress: ui.StatusLib.computeTaskPipelineProgress(sensorTask),
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
      {
        subscriptionId: controlSub.id,
        repo,
        unit: 'Control',
        name: 'Control',
        role: 'control',
        routeMode: 'per-role',
        enabled: true,
        model: 'pro',
        conversationId: 'conv-control-bound',
        maxConcurrent: 1,
        status: 'stalled',
        isStalled: true,
        stalledCount: 1,
        busyCount: 0,
        idleCount: 0,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [
          {
            number: 89,
            kind: 'issue',
            title: 'Stalled per-role control item',
            htmlUrl: `https://github.com/${repo}/issues/89`,
            stage: 'stage:control',
            priority: 'P1',
            slot: 'default',
            unit: 'Control',
            memberId: '', // omit memberId to verify per-role uses subscriptionId without ephemeral: prefix
            conversationId: 'conv-control-bound',
            acquiredAt: nowMs - 600_000,
            expiresAt: nowMs + 1_800_000,
            liveness: 'stalled',
            isStalled: true,
            lastActiveAt: 0,
            progress: ui.StatusLib.computeTaskPipelineProgress(controlTask),
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
      {
        subscriptionId: plannerSub.id,
        repo,
        unit: 'Planner',
        name: 'Planner',
        role: 'planner',
        routeMode: 'active-pane',
        enabled: true,
        model: 'inherit',
        conversationId: '',
        maxConcurrent: 1,
        status: 'stalled',
        isStalled: true,
        stalledCount: 1,
        busyCount: 0,
        idleCount: 0,
        readyCount: 1,
        totalMembers: 1,
        memberStates: [],
        activeTasks: [
          {
            number: 90,
            kind: 'issue',
            title: 'Stalled active-pane planner item',
            htmlUrl: `https://github.com/${repo}/issues/90`,
            stage: 'stage:plan',
            priority: 'P2',
            slot: 'default',
            unit: 'Planner',
            memberId: '', // omit memberId to verify active-pane falls back to empty string
            conversationId: '',
            acquiredAt: nowMs - 600_000,
            expiresAt: nowMs + 1_800_000,
            liveness: 'stalled',
            isStalled: true,
            lastActiveAt: 0,
            progress: ui.StatusLib.computeTaskPipelineProgress(plannerTask),
          },
        ],
        pendingTasks: [],
        pendingInboxCount: 0,
        pendingCount: 0,
      },
    ];

    const releasedCalls = [];
    const mounted = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, props)),
      {
        repo,
        tasks: [sensorTask, controlTask, plannerTask],
        subscriptions: [sensorSub, controlSub, plannerSub],
        agentStates,
        hasActiveFilter: true,
        matchesFilter: () => true,
        onInspectTask: () => {},
        onReleaseSlot: (args) => releasedCalls.push(args),
        onSyncNow: () => {},
      }
    );

    // 1. Stalled notice truncated span uses Radix Tooltip trigger & TooltipContent without duplicate native title
    const stalledNotice = mounted.findAll(
      (el) => el.props?.['data-stalled-notice'] === 'true'
    )[0];
    assert.ok(stalledNotice, 'Must render stalled notice banner');
    const truncatedSpan = mounted.findAll(
      (el) =>
        el.tag === 'span' &&
        typeof el.props?.className === 'string' &&
        el.props.className.includes('truncate') &&
        typeof el.props?.['aria-label'] === 'string' &&
        el.props['aria-label'].includes('持有租约但会话已停滞'),
      stalledNotice
    )[0];
    assert.ok(truncatedSpan, 'Truncated stalled notice span must expose full text via aria-label');
    assert.match(truncatedSpan.props['aria-label'], /持有租约但会话已停滞 \| 请核查或释放占用/);
    assert.equal(truncatedSpan.props.title, undefined, 'Must not set native title alongside Radix Tooltip');
    assert.equal(truncatedSpan.props['data-stub-trigger'], '1', 'Radix TooltipTrigger must wrap truncated span');
    const tooltipContent = mounted.findAll(
      (el) => el.props?.['data-stub-content'] === '1' && mounted.textOf(el).includes('持有租约但会话已停滞'),
      stalledNotice
    )[0];
    assert.ok(tooltipContent, 'Must render TooltipContent with full stalled notice text');
    assert.match(mounted.textOf(tooltipContent), /持有租约但会话已停滞 \| 请核查或释放占用/);

    // 2. Fallback memberId matches pool-scheduler.mjs per routeMode
    const releaseBtns = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('释放占用')
    );
    assert.equal(releaseBtns.length, 3, 'Must render 释放占用 button for all three stalled cards');
    for (const btn of releaseBtns) {
      mounted.clickElement(btn);
    }
    assert.deepEqual(releasedCalls, [
      { repo, number: 88, memberId: `ephemeral:${sensorSub.id}`, slot: 'default' },
      { repo, number: 89, memberId: controlSub.id, slot: 'default' },
      { repo, number: 90, memberId: '', slot: 'default' },
    ]);

    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('TeamOffice shows centerHostId on implicit ephemeral/bound desks while keeping unbound per-role and active-pane empty with alignment placeholders', async () => {
  const env = makeTempEnv('gtd-office-center-host-');
  try {
    const ui = await loadUiHarness(env.dir);
    const repo = 'acme/app';
    const subs = makeFactorySubs(repo);
    // Control (bound, implicit), Planner (ephemeral), Sensor (ephemeral), Worker (pool: bound unbound + ephemeral), Judge (per-role unbound), ActivePane
    subs[0].conversationId = 'conv-ctrl';
    subs[0].windowBound = true;
    subs[0].boundNodeId = 'node:center';
    subs[0].boundHostId = 'antigravity';
    subs[3].poolMembers[0].windowMode = 'bound';
    subs[3].poolMembers[0].conversationId = '';
    subs[3].poolMembers[0].windowBound = false;
    subs[3].poolMembers[1].windowMode = 'ephemeral';
    subs[3].poolMembers[1].conversationId = '';
    subs[4].routeMode = 'per-role';
    subs[4].conversationId = '';
    subs[4].windowBound = false;
    subs.push(makeSub(repo, 'ActivePane', 'custom', { id: 'sub:active-pane', routeMode: 'active-pane' }));
    const agentStates = ui.StatusLib.resolveRepoAgentStates({
      repo,
      subscriptions: subs,
      tasks: [],
    });
    const mounted = ui.__mount(
      (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, p)),
      {
        repo,
        tasks: [],
        subscriptions: subs,
        agentStates,
        hostRuntimes: [],
        officeActions: {
          centerNodeId: 'node:center',
          centerHostId: 'antigravity',
          controlOnline: true,
          localNodeId: 'node:center',
          thisWindow: { convId: 'conv-ctrl', source: 'host', identifiedAt: 0 },
        },
        onInspectTask: () => {},
      }
    );
    const deskBadge = (id) => {
      const d = mounted.findAll((el) => el.tag === 'button' && el.props?.['data-desk'] === id)[0];
      assert.ok(d, `Missing desk ${id}`);
      return {
        desk: d,
        host: mounted.findAll((el) => el.props?.['data-target-host'] !== undefined, d)[0]?.props?.['data-target-host'],
        placeholder: mounted.findAll((el) => el.props?.['data-host-slot'] === 'placeholder', d).length,
      };
    };
    assert.equal(deskBadge(subs[0].id).host, 'antigravity');
    assert.equal(deskBadge(subs[0].id).desk.props?.['data-this-window'], 'true');
    assert.equal(deskBadge(subs[1].id).host, 'antigravity');
    assert.equal(deskBadge(subs[1].id).desk.props?.['data-this-window'], undefined);
    assert.equal(deskBadge(subs[2].id).host, 'antigravity');
    assert.equal(deskBadge(subs[3].poolMembers[0].memberId).host, undefined);
    assert.equal(deskBadge(subs[3].poolMembers[0].memberId).placeholder, 1);
    assert.equal(deskBadge(subs[3].poolMembers[1].memberId).host, 'antigravity');
    assert.equal(deskBadge(subs[4].id).host, undefined);
    assert.equal(deskBadge(subs[4].id).placeholder, 1);
    assert.equal(mounted.textOf().includes('目标离线'), false);
    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('TasksView clicking 角色工位 resets stageSeg and simpleSeg to all, restores TeamOffice, and preserves active search query', async () => {
  const env = makeTempEnv('gtd-ws-reset-stations-');
  try {
    const ui = await loadUiHarness(env.dir);
    const repo = 'acme/app';

    // 1. Stage mode: 阶段列表 -> 进行中 / 阻塞 (including empty 0) -> 角色工位
    const stageSubs = makeFactorySubs(repo);
    const stageTasks = [
      makeTask(repo, 11, { title: 'Stage Work Eleven', stage: 'stage:work' }),
      makeTask(repo, 12, { title: 'Untagged Twelve', stage: '', labels: [] }),
    ];
    const stageAgents = ui.StatusLib.resolveRepoAgentStates({
      repo,
      subscriptions: stageSubs,
      tasks: stageTasks,
    });

    const stageMounted = ui.__mount(
      (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TasksView, p)),
      {
        repo,
        tasks: stageTasks,
        subscriptions: stageSubs,
        agentStates: stageAgents,
        officeActions: {},
        onInspectTask: () => {},
      }
    );

    const clickBtn = (mounted, label) => {
      const btn = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes(label))[0];
      assert.ok(btn, `Expected button "${label}"`);
      mounted.clickElement(btn);
    };

    assert.ok(stageMounted.findAll((el) => el.props?.['aria-label'] === '成员工位').length > 0);
    assert.equal(stageMounted.findAll((el) => el.props?.role === 'tablist').length, 0);

    clickBtn(stageMounted, '阶段列表');
    clickBtn(stageMounted, '进行中 1');
    assert.ok(stageMounted.textOf().includes('Stage Work Eleven'));
    assert.equal(stageMounted.textOf().includes('Untagged Twelve'), false);

    clickBtn(stageMounted, '角色工位');
    assert.equal(stageMounted.findAll((el) => el.props?.role === 'tablist').length, 0, 'Stage mode filter bar must hide in deskMode');
    assert.ok(stageMounted.findAll((el) => el.props?.['aria-label'] === '成员工位').length > 0, 'TeamOffice must render after clicking 角色工位 from 进行中');

    // Empty 阻塞 0 -> 角色工位 -> back to 阶段列表 verifies stageSeg reset to 'all'
    clickBtn(stageMounted, '阶段列表');
    clickBtn(stageMounted, '阻塞 0');
    assert.ok(stageMounted.textOf().includes('清除筛选'));
    clickBtn(stageMounted, '角色工位');
    assert.ok(stageMounted.findAll((el) => el.props?.['aria-label'] === '成员工位').length > 0);
    assert.equal(stageMounted.textOf().includes('清除筛选'), false);

    // Search query is preserved when clicking 角色工位
    const searchBtn = stageMounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '搜索任务')[0];
    assert.ok(searchBtn);
    stageMounted.clickElement(searchBtn);
    const searchInput = stageMounted.findAll((el) => el.tag === 'input')[0];
    stageMounted.changeValue(searchInput, 'Stage Work Eleven');
    clickBtn(stageMounted, '阶段列表');
    clickBtn(stageMounted, '角色工位');
    const searchInputAfter = stageMounted.findAll((el) => el.tag === 'input')[0];
    assert.equal(searchInputAfter?.props?.value, 'Stage Work Eleven', 'Non-empty search query must be preserved when switching to 角色工位');
    assert.equal(stageMounted.findAll((el) => el.props?.['aria-label'] === '成员工位').length, 0, 'TeamOffice stays hidden while search query is active');
    assert.ok(stageMounted.textOf().includes('Stage Work Eleven'));

    stageMounted.unmount();

    // 2. Simple mode: simpleSeg ('issue' / 'pr' / 'blocked') -> 角色工位 resets simpleSeg to 'all'
    const simpleSubs = [
      makeSub(repo, 'Triage', 'custom', { id: 'sub:simple:triage', rules: { itemKinds: ['issue'], allLabels: [], anyLabels: [], excludeLabels: [] } }),
    ];
    const simpleTasks = [
      makeTask(repo, 21, { kind: 'issue', title: 'Simple Issue 21', stage: '', labels: [] }),
    ];
    const simpleAgents = ui.StatusLib.resolveRepoAgentStates({
      repo,
      subscriptions: simpleSubs,
      tasks: simpleTasks,
    });
    const simpleMounted = ui.__mount(
      (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TasksView, p)),
      {
        repo,
        tasks: simpleTasks,
        subscriptions: simpleSubs,
        agentStates: simpleAgents,
        officeActions: {},
        onInspectTask: () => {},
      }
    );

    clickBtn(simpleMounted, '阶段列表');
    clickBtn(simpleMounted, 'PR 0');
    assert.ok(simpleMounted.textOf().includes('清除筛选'), 'PR 0 in simple mode must show EmptyState');
    clickBtn(simpleMounted, '角色工位');
    assert.equal(simpleMounted.findAll((el) => el.props?.role === 'tablist').length, 0, 'Simple mode filter bar must hide in deskMode');
    assert.equal(simpleMounted.textOf().includes('清除筛选'), false);
    assert.ok(simpleMounted.findAll((el) => el.props?.['aria-label'] === '成员工位').length > 0, 'TeamOffice must render after clicking 角色工位 from PR 0');

    clickBtn(simpleMounted, '阶段列表');
    clickBtn(simpleMounted, 'Issue 1');
    assert.ok(simpleMounted.textOf().includes('Simple Issue 21'));
    clickBtn(simpleMounted, '角色工位');
    assert.equal(simpleMounted.findAll((el) => el.props?.role === 'tablist').length, 0);
    assert.ok(simpleMounted.findAll((el) => el.props?.['aria-label'] === '成员工位').length > 0, 'TeamOffice must render after clicking 角色工位 from Issue 1');

    simpleMounted.unmount();
  } finally {
    env.cleanup();
  }
});
