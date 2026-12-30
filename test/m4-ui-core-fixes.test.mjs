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

function makeTempEnv(prefix = 'gtd-m4-') {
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
const CollapsibleRoot = ({ open, onOpenChange, children, ...rest }) => {
  const content = typeof children === 'function' ? children() : children;
  return React.createElement(
    DialogValueCtx.Provider,
    { value: { onOpenChange: onOpenChange || (() => {}), open: Boolean(open) } },
    React.createElement('div', { 'data-stub-collapsible': '1', ...rest }, content)
  );
};
export const Provider = ({ children }) => React.createElement(React.Fragment, null, children);
export const Portal = ({ children }) => React.createElement(React.Fragment, null, children);
export const Overlay = makeEl('div', { 'data-stub-overlay': '1' });
export const Content = React.forwardRef(({ children, onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown, onPointerDownOutside, onInteractOutside, sideOffset, align, side, position, ...props }, ref) =>
  React.createElement('div', { 'data-stub-content': '1', ...props, ref }, children)
);
export const Trigger = makeEl('button', { type: 'button', 'data-stub-trigger': '1' });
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
      build.onLoad({ filter: /.*/, namespace: 'radix-inline-stub' }, (args) => {
        if (args.path === '@radix-ui/react-collapsible') {
          return {
            contents: `${inlineStubModule}\nexport { CollapsibleRoot as Root };`,
            loader: 'js',
          };
        }
        return {
          contents: `${inlineStubModule}\nexport { BaseRoot as Root };`,
          loader: 'js',
        };
      });
    },
  };
}

async function loadM4UiHarness(tempDir) {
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

  function blurElement(el, value) {
    el.props?.onBlur?.({ target: { value: value ?? el.props?.value ?? '' } });
    settle();
  }

  function submitForm(el) {
    el.props?.onSubmit?.({ preventDefault() {} });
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
    blurElement,
    submitForm,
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
  async openLink() { return { isError: false }; }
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
export { AppHeader } from '@/components/AppHeader';
export { ConnectRepoView } from '@/components/ConnectRepoView';
export { DispatchTaskDialog } from '@/components/DispatchTaskDialog';
export { FactoryInitDialog } from '@/components/FactoryInitDialog';
export { SettingsDialog } from '@/components/settings/SettingsDialog';
export { RoleSettingsForm } from '@/components/RoleSettingsForm';
export { RepoSwitcher } from '@/components/RepoSwitcher';
export { TaskSheet } from '@/components/TaskSheet';
export { WindowBindDialog } from '@/components/WindowBindDialog';
export { buildRoleBindTarget } from '@/lib/status';
export * as statusLib from '@/lib/status';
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
  };
}

function makeAppState(overrides = {}) {
  return {
    version: '1.0.0',
    config: {
      version: 1,
      dispatchEnabled: false,
      pollIntervalSec: 30,
      channelPollIntervalSec: 3,
      defaultModel: 'inherit',
      defaultFallbackModels: [],
      notifyDesktop: false,
      defaultOccupancyTtlMin: 45,
      repos: [],
      subscriptions: [],
      channelAccounts: [],
      ...(overrides.config || {}),
    },
    currentConversationId: overrides.currentConversationId ?? '',
    workspaceContext: overrides.workspaceContext ?? null,
    conversationTitles: overrides.conversationTitles ?? {},
    lastBindEvent: null,
    channelProviders: [],
    channelCursors: [],
    channelRuntimeStatus: {},
    channelAppFactory: {},
    channelScopeGaps: {},
    channelAccountAvatars: {},
    channelOAuthStatus: null,
    channelInboxSummary: { pendingCount: 0, waitingTargetCount: 0, failedCount: 0, items: [] },
    sidecar: { running: true, status: 'running', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false },
    auth: { ok: true, login: 'octocat', error: '' },
    toolchain: {
      gh: { bin: 'gh', found: true },
      git: { bin: 'git', found: true },
      agentapi: { bin: 'agentapi', found: true },
    },
    syncStates: {},
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
    ...overrides,
  };
}

function toolJson(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj) }] };
}

function setupMockWindow() {
  const prevWindow = globalThis.window;
  const store = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
    },
    open: () => null,
  };
  return () => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  };
}

test('P0-1: App fetches ui_list_github_repos once on gh error or empty [] without looping, and ConnectRepoView keeps manual owner/name interactive + shows inline error Alert', async () => {
  const env = makeTempEnv('gtd-m4-p01-');
  const restoreWindow = setupMockWindow();
  try {
    const ui = await loadM4UiHarness(env.dir);

    let listCalls = 0;
    const emptyState = makeAppState({
      currentConversationId: 'conv-first-run',
      config: { repos: [], subscriptions: [] },
    });
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(emptyState);
      if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
        listCalls += 1;
        return { isError: true, content: [{ type: 'text', text: 'gh not authenticated' }] };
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
    await new Promise((r) => setTimeout(r, 30));
    mounted.settle();
    await new Promise((r) => setTimeout(r, 30));
    mounted.settle();
    await new Promise((r) => setTimeout(r, 30));
    mounted.settle();

    assert.equal(listCalls, 1, 'ui_list_github_repos must be called exactly once on error (no infinite loop)');
    const alerts = mounted.findAll((el) => el.props?.role === 'alert');
    assert.ok(
      alerts.some((a) => mounted.textOf(a).includes('gh not authenticated')),
      'ConnectRepoView must display inline error Alert on gh error'
    );
    mounted.unmount();

    // Empty [] response also fetches once
    listCalls = 0;
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(emptyState);
      if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
        listCalls += 1;
        return toolJson({ repos: [] });
      }
      return toolJson({});
    };
    const mountedEmpty = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    await new Promise((r) => setTimeout(r, 30));
    mountedEmpty.settle();
    await new Promise((r) => setTimeout(r, 30));
    mountedEmpty.settle();
    await new Promise((r) => setTimeout(r, 30));
    mountedEmpty.settle();
    assert.equal(listCalls, 1, 'ui_list_github_repos must be called exactly once on empty []');
    mountedEmpty.unmount();

    // ConnectRepoView manual owner/name remains visible and clickable while ghReposLoading=true
    const connectedRepos = [];
    const manualMounted = ui.__mount(
      (props) =>
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.ConnectRepoView, props)
        ),
      {
        repos: [],
        workspaceContext: null,
        ghRepos: [],
        ghReposLoading: true,
        connectingRepo: '',
        errorMsg: 'gh auth expired',
        onRefreshGithubRepos: () => {},
        onConnectRepo: (repo) => connectedRepos.push(repo),
      }
    );

    const searchInput = manualMounted.findAll((el) => el.tag === 'input')[0];
    assert.ok(searchInput);
    manualMounted.changeValue(searchInput, 'acme/manual-repo');

    const connectBtn = manualMounted.findAll(
      (el) => el.tag === 'button' && manualMounted.textOf(el).includes('接入 acme/manual-repo')
    )[0];
    assert.ok(connectBtn, 'Manual owner/name button must render even while ghReposLoading=true');
    manualMounted.clickElement(connectBtn);
    assert.deepEqual(connectedRepos, ['acme/manual-repo']);

    const manualAlerts = manualMounted.findAll((el) => el.props?.role === 'alert');
    assert.ok(
      manualAlerts.some((a) => manualMounted.textOf(a).includes('gh auth expired')),
      'ConnectRepoView must render inline error Alert'
    );
    manualMounted.unmount();
  } finally {
    restoreWindow();
    env.cleanup();
  }
});

test('Codex panel distinguishes startup, retry and manual pause without launching from the UI', async () => {
  const env = makeTempEnv('gtd-sidecar-ui-');
  const restoreWindow = setupMockWindow();
  try {
    const ui = await loadM4UiHarness(env.dir);
    for (const [status, message] of [
      ['starting', '正在启动 Sidecar'],
      ['retrying', '将自动重试'],
      ['unresponsive', '暂未收到心跳'],
      ['paused', '自动恢复已暂停'],
    ]) {
      const state = makeAppState({
        hostInfo: { id: 'codex', capabilities: { sidecarHost: 'managed-child', sidecarControl: 'panel-managed' } },
        sidecar: { running: false, status },
      });
      state.config.dispatchEnabled = true;
      const actions = [];
      ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
        if (name === 'ui_get_state') return toolJson(state);
        if (args?.action === 'ui_list_github_repos') return toolJson({ repos: [] });
        actions.push(args?.action);
        return toolJson({});
      };
      const mounted = ui.__mount(() => ui.createElement(ui.ToastProvider, null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))), {});
      try {
        await new Promise(resolve => setImmediate(resolve));
        mounted.settle();
        assert.ok(mounted.textOf().includes(message));
        assert.doesNotMatch(mounted.textOf(), /Sidecar 未运行/);
        assert.equal(mounted.findAll(el => el.tag === 'button' && mounted.textOf(el) === '启动 Sidecar').length,
          ['starting', 'unresponsive'].includes(status) ? 0 : 1);
        assert.ok(!actions.includes('ui_check_health'));
      } finally {
        mounted.unmount();
      }
    }
  } finally {
    restoreWindow();
    env.cleanup();
  }
});

test('Codex setup keeps the workspace usable offline and starts Sidecar only on a click', async () => {
  const env = makeTempEnv('gtd-panel-setup-');
  const restoreWindow = setupMockWindow();
  let mounted;
  try {
    const ui = await loadM4UiHarness(env.dir);
    const state = makeAppState({
      currentConversationId: 'conv-setup',
      workspaceContext: { repo: 'example/board' },
      hostInfo: { id: 'codex', capabilities: { sidecarHost: 'managed-child', sidecarControl: 'panel-managed' } },
      sidecar: { running: false },
    });
    const actions = [];
    let reads = 0;
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(state);
      if (args?.action === 'ui_list_github_repos') {
        if (++reads === 1) return { isError: true, content: [{ type: 'text', text: 'GitHub 连接中断' }] };
        return toolJson({ repos: [{ nameWithOwner: 'example/board', isPrivate: true }] });
      }
      actions.push([name, args.action, args.params]);
      return toolJson({ state: { ...state, sidecar: { running: true } } });
    };
    mounted = ui.__mount(
      () => ui.createElement(ui.ToastProvider, null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))),
      {}
    );
    const settle = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      mounted.settle();
    };
    await settle();
    await settle();
    assert.match(mounted.textOf(), /GitHub 连接中断/);
    assert.doesNotMatch(mounted.textOf(), /Public|Private|自动派发暂不可用/);
    assert.ok(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el) === '接入' && !el.props.disabled).length);
    assert.deepEqual(actions, []);
    const start = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('启动 Sidecar'));
    assert.equal(start.length, 1);
    mounted.clickElement(start[0]);
    await settle();
    await settle();
    assert.deepEqual(actions, [['ui_action', 'ui_check_health', { startSidecar: true }]]);
    assert.equal(reads, 2);
    assert.match(mounted.textOf(), /Private/);
    assert.doesNotMatch(mounted.textOf(), /Sidecar 未运行|GitHub 连接中断/);
  } finally {
    mounted?.unmount();
    restoreWindow();
    env.cleanup();
  }
});

test('P0-3: App.applyNextState preserves prev currentConversationId when action response omits it', async () => {
  const env = makeTempEnv('gtd-m4-p03-');
  const restoreWindow = setupMockWindow();
  try {
    const ui = await loadM4UiHarness(env.dir);
    const sub = makeSub('acme/alpha', 'Planner', 'planner', { conversationId: 'conv-window-a' });
    const baseState = makeAppState({
      currentConversationId: 'conv-window-a',
      conversationTitles: { 'conv-window-a': 'Window A' },
      config: {
        repos: [{ id: 'repo:acme/alpha', repo: 'acme/alpha', alias: 'alpha', localPath: '', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true }],
        subscriptions: [sub],
      },
    });

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(baseState);
      if (name === 'ui_action' && args?.action === 'ui_save_config') {
        // Simulate a response whose state omits/empties currentConversationId
        return toolJson({
          state: {
            ...baseState,
            currentConversationId: '',
            config: { ...baseState.config, dispatchEnabled: true },
          },
        });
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
    await new Promise((r) => setTimeout(r, 30));
    mounted.settle();

    assert.ok(mounted.textOf().includes('Window A'), 'Initial TeamOffice menu must show Window A');

    const sw = mounted.findAll((el) => el.props?.role === 'switch')[0];
    assert.ok(sw);
    mounted.clickElement(sw);
    await new Promise((r) => setTimeout(r, 30));
    mounted.settle();

    assert.ok(mounted.textOf().includes('Window A'), 'TeamOffice menu must preserve Window A after omitted currentConversationId');
    assert.equal(mounted.textOf().includes('尚未识别本窗口'), false);
    mounted.unmount();
  } finally {
    restoreWindow();
    env.cleanup();
  }
});

test('P1-11, P1-12, P1-13 & P2-4: RoleSettingsForm preserves edits on polling, allows CSV typing with commas, scans unused worker-N, and shows inline error Alert', async () => {
  const env = makeTempEnv('gtd-m4-roleform-');
  try {
    const ui = await loadM4UiHarness(env.dir);
    const sub1 = makeSub('acme/alpha', 'Worker', 'worker', {
      id: 'sub:acme__alpha:worker',
      routeMode: 'pool',
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:work'],
        anyLabels: [],
        excludeLabels: [],
        wakeAgentIds: [],
        watchMentions: [],
        allowSelfWakeMarkers: true,
        respectLeases: true,
        bestOf2Enabled: false,
        bestOf2Slots: [],
      },
      poolMembers: [
        {
          memberId: 'worker-1',
          unit: 'Worker-1',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'inherit',
          fallbackModels: ['flash'],
          modelFamily: '',
          capabilities: ['ts'],
          maxConcurrent: 1,
          enabled: true,
        },
        {
          memberId: 'worker-2',
          unit: 'Worker-2',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'inherit',
          fallbackModels: ['flash'],
          modelFamily: '',
          capabilities: ['py'],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    });

    const savedPayloads = [];
    let shouldFailSave = true;

    const mounted = ui.__mount(
      (props) => ui.createElement(ui.RoleSettingsForm, props),
      {
        sub: sub1,
        repos: ['acme/alpha'],
        onSave: async (payload) => {
          savedPayloads.push(payload);
          if (shouldFailSave) throw new Error('保存被拒绝');
        },
        onDelete: async () => {
          throw new Error('删除失败');
        },
      }
    );

    // 1. Edit name & type trailing comma in ALL labels (P1-12)
    const inputs = () => mounted.findAll((el) => el.tag === 'input');
    const nameInput = inputs().find((i) => i.props?.value === 'Worker');
    assert.ok(nameInput);
    mounted.changeValue(nameInput, 'Edited Worker');

    const allLabelsInput = inputs().find((i) => i.props?.value === 'stage:work');
    assert.ok(allLabelsInput);
    mounted.changeValue(allLabelsInput, 'stage:work, ');
    const afterCommaInput = inputs().find((i) => i.props?.value === 'stage:work, ');
    assert.ok(afterCommaInput, 'Comma and trailing space must not be stripped mid-input');

    // 2. Simulate 2s polling returning a cloned sub with same id (P1-11)
    mounted.update({
      sub: structuredClone(sub1),
      repos: ['acme/alpha'],
      onSave: async (payload) => {
        savedPayloads.push(payload);
        if (shouldFailSave) throw new Error('保存被拒绝');
      },
      onDelete: async () => {},
    });

    assert.ok(
      inputs().some((i) => i.props?.value === 'Edited Worker'),
      '2s polling clone with same sub.id must NOT wipe unsaved name edit'
    );
    assert.ok(
      inputs().some((i) => i.props?.value === 'stage:work, '),
      '2s polling clone with same sub.id must NOT wipe unsaved CSV draft'
    );

    // Complete CSV value & member capabilities draft
    const draftInput = inputs().find((i) => i.props?.value === 'stage:work, ');
    mounted.changeValue(draftInput, 'stage:work, priority:P0');
    mounted.blurElement(draftInput, 'stage:work, priority:P0');

    // 3. Delete worker-1 and click 添加成员 -> must pick worker-1 (unused index) instead of worker-2 (P1-13)
    const removeButtons = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '移除成员'
    );
    assert.equal(removeButtons.length, 2);
    mounted.clickElement(removeButtons[0]);

    const addBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('添加成员')
    )[0];
    assert.ok(addBtn);
    mounted.clickElement(addBtn);

    // Submit while failing -> inline Alert must render (P2-4)
    const formEl = mounted.findAll((el) => el.tag === 'form')[0];
    mounted.submitForm(formEl);
    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();

    assert.equal(savedPayloads.length, 1);
    const submitted = savedPayloads[0];
    assert.equal(submitted.name, 'Edited Worker');
    assert.deepEqual(submitted.rules.allLabels, ['stage:work', 'priority:P0']);
    const memberIds = submitted.poolMembers.map((m) => m.memberId);
    assert.equal(new Set(memberIds).size, 2, 'Pool memberIds must be unique after delete + add');
    assert.ok(memberIds.includes('worker-1') && memberIds.includes('worker-2'));

    const alerts = mounted.findAll((el) => el.props?.role === 'alert');
    assert.ok(
      alerts.some((a) => mounted.textOf(a).includes('保存被拒绝')),
      'RoleSettingsForm must show inline Alert on save error'
    );

    // 4. Switching to a different sub.id resets form cleanly
    const sub2 = makeSub('acme/alpha', 'Judge', 'judge', { id: 'sub:acme__alpha:judge' });
    mounted.update({
      sub: sub2,
      repos: ['acme/alpha'],
      onSave: async () => {},
      onDelete: async () => {},
    });
    assert.ok(
      inputs().some((i) => i.props?.value === 'Judge'),
      'Changing sub.id must sync RoleSettingsForm to new role'
    );
    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('P1-14: FactoryInitDialog resets replaceExisting, localPath, userEditedPathRef, and modalError across reopen and repo switch', async () => {
  const env = makeTempEnv('gtd-m4-factoryinit-');
  try {
    const ui = await loadM4UiHarness(env.dir);
    const previewCalls = [];

    const mounted = ui.__mount(
      (props) => ui.createElement(ui.FactoryInitDialog, props),
      {
        repo: 'acme/alpha',
        initialLocalPath: '',
        hasExistingSubs: false,
        callUiTool: async (name, args) => {
          previewCalls.push({ name, args });
          return {
            initResult: {
              repo: args.repo,
              localPath: args.localPath || `/detected/${args.repo}`,
              localPathValid: true,
              autoDetected: !args.localPath,
              labelsPlan: [],
              filesPlan: [],
            },
          };
        },
        onClose: () => {},
        onSuccess: () => {},
      }
    );

    // Edit path in Repo A
    const pathInputA = mounted.findAll((el) => el.tag === 'input' && el.props?.id === 'factory-local-path')[0];
    assert.ok(pathInputA);
    mounted.changeValue(pathInputA, '/custom/alpha');

    // Switch to Repo B with hasExistingSubs=true and empty initialLocalPath
    mounted.update({
      repo: 'acme/beta',
      initialLocalPath: '',
      hasExistingSubs: true,
      callUiTool: async (name, args) => {
        previewCalls.push({ name, args });
        return {
          initResult: {
            repo: args.repo,
            localPath: args.localPath || '/detected/acme/beta',
            localPathValid: true,
            autoDetected: !args.localPath,
            labelsPlan: [],
            filesPlan: [],
          },
        };
      },
      onClose: () => {},
      onSuccess: () => {},
    });

    // Immediately after switch, localPath must be '' (not '/custom/alpha') and replaceExisting switch must be true
    const pathInputB = mounted.findAll((el) => el.tag === 'input' && el.props?.id === 'factory-local-path')[0];
    assert.equal(pathInputB.props?.value, '', 'localPath must reset across repo switch');
    const switches = mounted.findAll((el) => el.props?.role === 'switch');
    assert.equal(switches.length, 4, 'replaceExisting and githubProject switches must render for hasExistingSubs=true');
    assert.equal(switches[2].props?.['aria-checked'], true, 'replaceExisting must reset to true from hasExistingSubs');

    // Wait for debounced preview -> since userEditedPathRef reset to false, autoDetected path fills Repo B's path
    await new Promise((r) => setTimeout(r, 250));
    mounted.settle();
    const pathAfterPreview = mounted.findAll((el) => el.tag === 'input' && el.props?.id === 'factory-local-path')[0];
    assert.equal(pathAfterPreview.props?.value, '/detected/acme/beta', 'userEditedPathRef reset allows auto-detect for Repo B');
    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('P1-15, P1-18 & P2-4: TaskSheet clears stale logs/events, guards out-of-order reads, checks triggerResult.dispatched, reuses ui_post_comment response, and renders inline Alerts', async () => {
  const env = makeTempEnv('gtd-m4-task-');
  const restoreWindow = setupMockWindow();
  try {
    const ui = await loadM4UiHarness(env.dir);

    const sub = makeSub('acme/alpha', 'Worker', 'worker', { id: 'sub-w', enabled: true });
    const task10 = {
      repo: 'acme/alpha',
      number: 10,
      kind: 'issue',
      title: 'Task Ten',
      body: 'Body 10',
      state: 'open',
      is_draft: false,
      is_merged: false,
      author_login: 'alice',
      html_url: 'https://github.com/acme/alpha/issues/10',
      labels: [],
      stage: 'stage:work',
      priority: 'P1',
      priority_rank: 1,
      track: '',
      is_best_of_2: false,
      has_winner: false,
      has_human_override: false,
      active_leases: {},
      updated_at_iso: '',
      updated_at_ms: 0,
    };
    const task20 = { ...task10, number: 20, title: 'Task Twenty', body: 'Body 20' };

    const appState = makeAppState({
      currentConversationId: 'conv-task-test',
      sessionRepo: 'acme/alpha',
      config: {
        repos: [{ id: 'repo:acme/alpha', repo: 'acme/alpha', alias: 'alpha', localPath: '', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true }],
        subscriptions: [sub],
      },
      tasks: [task10, task20],
    });

    const rpcLog = [];
    const seenToasts = [];
    let resolveSlowTask10 = null;
    let triggerOutcome = { dispatched: false, status: 'failed', detail: 'agentapi crashed' };

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      rpcLog.push({ name, args });
      if (name === 'ui_get_state') return toolJson(appState);
      if (name === 'ui_action' && args?.action === 'ui_read_task') {
        if (args.params.number === 10) {
          return await new Promise((resolve) => {
            resolveSlowTask10 = () =>
              resolve(
                toolJson({
                  item: task10,
                  events: [{ event_uid: 'ev-10', event_type: 'comment', author_login: 'bob', is_bot: false, review_state: '', body: 'STALE_TASK_10_COMMENT', created_at_iso: '2026-01-01', created_at_ms: 1 }],
                  dispatchLogs: [],
                })
              );
          });
        }
        return toolJson({
          item: task20,
          events: [{ event_uid: 'ev-20', event_type: 'comment', author_login: 'carol', is_bot: false, review_state: '', body: 'FRESH_TASK_20_COMMENT', created_at_iso: '2026-01-02', created_at_ms: 2 }],
          dispatchLogs: [],
        });
      }
      if (name === 'ui_action' && args?.action === 'ui_trigger_dispatch') {
        if (args.params.dryRun) {
          return toolJson({
            triggerResult: { unit: 'Worker', slot: 'default', routeMode: 'per-role', status: 'dry_run', prompt: 'PREVIEW_PROMPT' },
          });
        }
        return toolJson({ triggerResult: triggerOutcome, state: appState });
      }
      if (name === 'ui_action' && args?.action === 'ui_post_comment') {
        return toolJson({
          posted: true,
          commentId: 999,
          item: task20,
          events: [
            { event_uid: 'ev-20', event_type: 'comment', author_login: 'carol', is_bot: false, review_state: '', body: 'FRESH_TASK_20_COMMENT', created_at_iso: '2026-01-02', created_at_ms: 2 },
            { event_uid: 'ev-999', event_type: 'comment', author_login: 'octocat', is_bot: false, review_state: '', body: 'POSTED_VIA_RESPONSE', created_at_iso: '2026-01-03', created_at_ms: 3 },
          ],
          syncWarning: '',
          state: appState,
        });
      }
      return toolJson({});
    };

    function ProbeApp() {
      const { toasts } = ui.useToast();
      seenToasts.length = 0;
      seenToasts.push(...toasts);
      return ui.createElement(ui.App, null);
    }

    const mounted = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ProbeApp, null))
        ),
      {}
    );
    await new Promise((r) => setTimeout(r, 30));
    mounted.settle();

    // Click Task #10 (slow request stays pending), then click Task #20 immediately
    const taskBtn10 = mounted.findAll((el) => mounted.textOf(el).includes('Task Ten') && typeof el.props?.onClick === 'function')[0];
    assert.ok(taskBtn10);
    mounted.clickElement(taskBtn10);

    const taskBtn20 = mounted.findAll((el) => mounted.textOf(el).includes('Task Twenty') && typeof el.props?.onClick === 'function')[0];
    assert.ok(taskBtn20);
    mounted.clickElement(taskBtn20);

    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();

    // Now resolve slow Task #10 response -> must be ignored by request-ID guard!
    resolveSlowTask10?.();
    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();

    const timelineTab = mounted.findAll((el) => el.tag === 'button' && el.props?.value === 'timeline')[0];
    assert.ok(timelineTab);
    mounted.clickElement(timelineTab);

    assert.ok(mounted.textOf().includes('FRESH_TASK_20_COMMENT'));
    assert.equal(mounted.textOf().includes('STALE_TASK_10_COMMENT'), false, 'Out-of-order Task #10 read must not overwrite Task #20');

    // Test ui_post_comment reuses response without issuing duplicate ui_read_task
    const readCountBeforeComment = rpcLog.filter((c) => c.args?.action === 'ui_read_task').length;
    const replyBox = mounted.findAll((el) => el.tag === 'textarea')[0];
    assert.ok(replyBox);
    mounted.changeValue(replyBox, 'Looks good');
    const confirmSendBtn = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '确认发送')[0];
    assert.ok(confirmSendBtn);
    mounted.clickElement(confirmSendBtn);
    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();

    const readCountAfterComment = rpcLog.filter((c) => c.args?.action === 'ui_read_task').length;
    assert.equal(readCountAfterComment, readCountBeforeComment, 'handlePostComment must NOT call duplicate ui_read_task');
    assert.ok(mounted.textOf().includes('POSTED_VIA_RESPONSE'));

    // Open DispatchTaskDialog -> preview -> failed dispatch keeps dialog open + shows inline Alert + no false success toast
    const openDispatchBtn = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('派发...'))[0];
    assert.ok(openDispatchBtn);
    mounted.clickElement(openDispatchBtn);

    const previewBtn = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '预览')[0];
    mounted.clickElement(previewBtn);
    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();
    assert.ok(mounted.textOf().includes('PREVIEW_PROMPT'));

    // Changing triggerSlot clears dryRunResult
    const slotInput = mounted.findAll((el) => el.tag === 'input' && el.props?.placeholder?.includes('candidate-a'))[0];
    if (slotInput) {
      mounted.changeValue(slotInput, 'candidate-a');
      assert.equal(mounted.textOf().includes('PREVIEW_PROMPT'), false, 'Changing slot must clear dryRunResult');
    }

    // Dispatch fails (dispatched: false, status: 'failed')
    const dispatchBtn = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '派发')[0];
    mounted.clickElement(dispatchBtn);
    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();

    assert.equal(seenToasts.some((t) => t.title === '已触发手动派发'), false, 'Failed dispatch must NOT show success toast');
    assert.ok(seenToasts.some((t) => t.variant === 'destructive' && t.title.includes('失败')));
    assert.ok(mounted.textOf().includes('手动派发 #20'), 'DispatchTaskDialog must remain open on failed dispatch');
    assert.ok(
      mounted.findAll((el) => el.props?.role === 'alert').some((a) => mounted.textOf(a).includes('agentapi crashed')),
      'DispatchTaskDialog must show inline error Alert on non-dispatched outcome'
    );

    // Now dispatch succeeds (dispatched: true) -> closes DispatchTaskDialog
    triggerOutcome = { dispatched: true, status: 'sent', unit: 'Worker' };
    const dispatchBtn2 = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '派发')[0];
    mounted.clickElement(dispatchBtn2);
    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();
    assert.equal(mounted.textOf().includes('手动派发 #20'), false, 'DispatchTaskDialog must close after handled dispatch');
    assert.ok(seenToasts.some((t) => t.title === '已触发手动派发'));

    mounted.unmount();
  } finally {
    restoreWindow();
    env.cleanup();
  }
});

test('P1-16 & P2-4: WindowBindDialog and RepoSettingsDialog stay open with inline Alert on failure; WindowBindDialog respects currentPaneUnavailable', async () => {
  const env = makeTempEnv('gtd-m4-dialogs-');
  const restoreWindow = setupMockWindow();
  try {
    const ui = await loadM4UiHarness(env.dir);
    const sub = makeSub('acme/alpha', 'Planner', 'planner', { id: 'sub-p', conversationId: '' });
    const appState = makeAppState({
      currentConversationId: 'conv-dialog-test',
      sessionRepo: 'acme/alpha',
      config: {
        repos: [{ id: 'repo:acme/alpha', repo: 'acme/alpha', alias: 'alpha', localPath: '', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true }],
        subscriptions: [sub],
      },
    });

    // 1. Standalone WindowBindDialog with currentPaneUnavailable=true defaults choice to 'existing' and hides '推荐'
    const target = ui.buildRoleBindTarget(sub);
    let closeCount = 0;
    const wbd = ui.__mount(
      (props) => ui.createElement(ui.WindowBindDialog, props),
      {
        target,
        currentWindowOccupiedBy: '',
        currentPaneUnavailable: true,
        callUiTool: async () => ({ available: false, conversations: [] }),
        onClose: () => {
          closeCount += 1;
        },
        onBindCurrent: () => {},
        onBindFixedId: async () => {
          throw new Error('No conversationId available to bind');
        },
        onSwitchEphemeral: async () => {
          throw new Error('Bind failed');
        },
      }
    );

    const radioRoot = wbd.findAll((el) => el.props?.['data-stub-root'] && el.props?.['data-value'] !== undefined)[0];
    assert.equal(radioRoot?.props?.['data-value'], 'existing', 'WindowBindDialog must default to existing when currentPaneUnavailable=true');
    assert.equal(wbd.textOf().includes('推荐'), false, 'WindowBindDialog must NOT show 推荐 when currentPaneUnavailable=true');

    // Switch to ephemeral and confirm -> rejects -> stays open with inline Alert
    const ephemCard = wbd.findAll((el) => el.props?.['data-value'] === 'ephemeral' && typeof el.props?.onClick === 'function')[0];
    wbd.clickElement(ephemCard);
    const confirmBtn = wbd.findAll((el) => el.tag === 'button' && wbd.textOf(el).trim() === '确认')[0];
    wbd.clickElement(confirmBtn);
    await new Promise((r) => setTimeout(r, 20));
    wbd.settle();

    assert.equal(closeCount, 0, 'WindowBindDialog must NOT call onClose when submit rejects');
    assert.ok(wbd.findAll((el) => el.props?.role === 'alert').some((a) => wbd.textOf(a).includes('Bind failed')));
    wbd.unmount();

    // 2. App integration: handleDeleteRepo rethrows so RepoSettingsDialog stays open with inline Alert
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(appState);
      if (name === 'ui_action' && args?.action === 'ui_delete_repo') {
        return { isError: true, content: [{ type: 'text', text: 'delete repo blocked' }] };
      }
      return toolJson({});
    };

    const appMounted = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    await new Promise((r) => setTimeout(r, 30));
    appMounted.settle();

    const settingsBtn = appMounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '设置')[0];
    assert.ok(settingsBtn);
    appMounted.clickElement(settingsBtn);

    const confirmDeleteBtn = appMounted.findAll((el) => el.tag === 'button' && appMounted.textOf(el).trim() === '确认移除')[0];
    assert.ok(confirmDeleteBtn);
    appMounted.clickElement(confirmDeleteBtn);
    await new Promise((r) => setTimeout(r, 20));
    appMounted.settle();

    assert.ok(appMounted.textOf().includes('设置中心'), 'SettingsDialog must stay open on delete failure');
    assert.ok(
      appMounted.findAll((el) => el.props?.role === 'alert').some((a) => appMounted.textOf(a).includes('delete repo blocked')),
      'SettingsDialog must render inline error Alert when handleDeleteRepo rejects'
    );
    appMounted.unmount();
  } finally {
    restoreWindow();
    env.cleanup();
  }
});

test('P1-17: thisWindowHasRole checks all repos so cross-repo occupied windows route through WindowBindDialog', async () => {
  const env = makeTempEnv('gtd-m4-p117-');
  const restoreWindow = setupMockWindow();
  try {
    const ui = await loadM4UiHarness(env.dir);
    const subAlpha = makeSub('acme/alpha', 'Control', 'control', { conversationId: 'conv-shared' });
    const subBeta = makeSub('acme/beta', 'Planner', 'planner', { conversationId: '' });

    const appState = makeAppState({
      currentConversationId: 'conv-shared',
      initialFocus: { repo: 'acme/beta' },
      config: {
        repos: [
          { id: 'repo:acme/alpha', repo: 'acme/alpha', alias: 'alpha', localPath: '', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
          { id: 'repo:acme/beta', repo: 'acme/beta', alias: 'beta', localPath: '', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
        ],
        subscriptions: [subAlpha, subBeta],
      },
    });

    ui.__mockAppControl.toolHandler = async ({ name }) => {
      if (name === 'ui_get_state') return toolJson(appState);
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
    await new Promise((r) => setTimeout(r, 30));
    mounted.settle();

    // Active repo is acme/beta; conv-shared is bound in acme/alpha -> NextStepCard must show 去设置 >
    const goSettingsBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('去设置')
    )[0];
    assert.ok(goSettingsBtn, 'NextStepCard must render 去设置 > when current window is occupied in another repo');
    assert.equal(mounted.textOf().includes('绑定本窗口 >'), false);

    mounted.clickElement(goSettingsBtn);
    assert.ok(
      mounted.textOf().includes('当前对话正由 acme/alpha Control 占用'),
      'WindowBindDialog must warn about cross-repo occupation'
    );
    mounted.unmount();
  } finally {
    restoreWindow();
    env.cleanup();
  }
});

test('P2-1 & P2-3: App surfaces sync/retry errors accurately, preserves overlapping busyOps spinner, and disables AppHeader Switch while toggling', async () => {
  const env = makeTempEnv('gtd-m4-p21-');
  const restoreWindow = setupMockWindow();
  try {
    const ui = await loadM4UiHarness(env.dir);
    const sub = makeSub('acme/alpha', 'Control', 'control', { conversationId: 'conv-1' });
    const appState = makeAppState({
      currentConversationId: 'conv-1',
      config: {
        dispatchEnabled: false,
        repos: [{ id: 'repo:acme/alpha', repo: 'acme/alpha', alias: 'alpha', localPath: '', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true }],
        subscriptions: [sub],
      },
    });

    let resolveSync = null;
    let resolveToggle = null;
    const seenToasts = [];

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(appState);
      if (name === 'ui_action' && args?.action === 'ui_sync_now') {
        return await new Promise((resolve) => {
          resolveSync = () =>
            resolve(toolJson({ syncResult: { repo: 'acme/alpha', error: 'rate limit exceeded' }, state: appState }));
        });
      }
      if (name === 'ui_action' && args?.action === 'ui_save_config') {
        return await new Promise((resolve) => {
          resolveToggle = () =>
            resolve(toolJson({ state: { ...appState, config: { ...appState.config, dispatchEnabled: true } } }));
        });
      }
      return toolJson({});
    };

    function ProbeApp() {
      const { toasts } = ui.useToast();
      seenToasts.length = 0;
      seenToasts.push(...toasts);
      return ui.createElement(ui.App, null);
    }

    const mounted = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ProbeApp, null))
        ),
      {}
    );
    await new Promise((r) => setTimeout(r, 30));
    mounted.settle();

    // Start sync AND toggle concurrently
    const syncBtn = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '同步 GitHub 任务')[0];
    const sw = mounted.findAll((el) => el.props?.role === 'switch')[0];
    assert.ok(syncBtn && sw);

    mounted.clickElement(syncBtn);
    mounted.clickElement(sw);

    const swWhileToggling = mounted.findAll((el) => el.props?.role === 'switch')[0];
    assert.equal(swWhileToggling.props?.disabled, true, 'AppHeader Switch must be disabled while dispatchToggling=true');

    // Finish toggle first -> sync is still running, so busy spinner must remain visible!
    resolveToggle?.();
    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();

    const swAfterToggle = mounted.findAll((el) => el.props?.role === 'switch')[0];
    assert.equal(swAfterToggle.props?.disabled, false);
    const syncBtnWhileStillRunning = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '同步 GitHub 任务')[0];
    assert.equal(syncBtnWhileStillRunning.props?.disabled, true, 'Overlapping sync busy state must NOT be clobbered by toggle completion');

    // Now finish sync with error -> destructive toast must surface syncResult.error
    resolveSync?.();
    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();

    assert.ok(
      seenToasts.some((t) => t.variant === 'destructive' && t.description === 'rate limit exceeded'),
      'handleSyncNow must surface syncResult.error as destructive toast'
    );
    mounted.unmount();

    // Also verify handleRetryChannelInbox surfaces drainResult.failedCount / dispatchEnabled === false
    let retryResponse = {
      resetCount: 1,
      dispatchEnabled: true,
      drainResult: { dispatchedCount: 0, failedCount: 1, error: 'slack channel unreachable' },
      state: appState,
    };
    const retryState = makeAppState({
      currentConversationId: 'conv-1',
      config: {
        dispatchEnabled: true,
        repos: [{ id: 'repo:acme/alpha', repo: 'acme/alpha', alias: 'alpha', localPath: '', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true }],
        subscriptions: [sub],
      },
      channelInboxSummary: {
        pendingCount: 0,
        waitingTargetCount: 0,
        failedCount: 1,
        items: [
          {
            id: 77,
            event_key: 'ch:77',
            subscription_id: sub.id,
            provider: 'slack',
            channel_id: 'C_CTRL',
            message_id: '1700000077.000100',
            thread_id: '1700000077.000100',
            sender_id: 'U_ALICE',
            sender_name: 'Alice',
            text_preview: 'Retry me',
            matched_reason: 'mention',
            status: 'failed',
            retry_count: 1,
            max_retries: 3,
            next_retry_at: 0,
            last_error: 'timeout',
            ack_reacted: false,
            created_at: Date.now(),
            updated_at: Date.now(),
          },
        ],
      },
    });
    const retryToasts = [];
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(retryState);
      if (name === 'ui_channel_action' && args?.action === 'ui_channel_retry_inbox') {
        return toolJson(retryResponse);
      }
      return toolJson({});
    };
    function ProbeRetryApp() {
      const { toasts } = ui.useToast();
      retryToasts.length = 0;
      retryToasts.push(...toasts);
      return ui.createElement(ui.App, null);
    }
    const retryMounted = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ProbeRetryApp, null))
        ),
      {}
    );
    await new Promise((r) => setTimeout(r, 30));
    retryMounted.settle();

    const actBtn = retryMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label']?.includes('活动与运行')
    )[0];
    assert.ok(actBtn);
    retryMounted.clickElement(actBtn);

    const retryBtn = retryMounted.findAll(
      (el) => el.tag === 'button' && retryMounted.textOf(el).trim() === '重试'
    )[0];
    assert.ok(retryBtn);
    retryMounted.clickElement(retryBtn);
    await new Promise((r) => setTimeout(r, 20));
    retryMounted.settle();

    assert.ok(
      retryToasts.some((t) => t.variant === 'destructive' && t.description === 'slack channel unreachable'),
      'handleRetryChannelInbox must surface drainResult.error / failedCount > 0'
    );

    retryResponse = {
      resetCount: 1,
      dispatchEnabled: false,
      drainResult: { dispatchedCount: 0, failedCount: 0, waitingTargetCount: 0 },
      state: { ...retryState, config: { ...retryState.config, dispatchEnabled: false } },
    };
    retryMounted.clickElement(retryBtn);
    await new Promise((r) => setTimeout(r, 20));
    retryMounted.settle();
    assert.ok(
      retryToasts.some((t) => t.variant === 'destructive' && t.title.includes('自动派发已暂停')),
      'handleRetryChannelInbox must warn when dispatchEnabled === false'
    );
    retryMounted.unmount();
  } finally {
    restoreWindow();
    env.cleanup();
  }
});

test('Issue #370 AC-1/AC-2/AC-3/AC-4: watchManagedSidecar reports pauseReason for lifecycle, manual, both markers, and controlServer-only mode', async () => {
  const env = makeTempEnv('gtd-370-watch-');
  const prevDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  const prevNoAuto = process.env.GTD_NO_SIDECAR_AUTOSTART;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  delete process.env.GTD_NO_SIDECAR_AUTOSTART;

  const [
    { loadConfig, saveConfig },
    { DispatchDb },
    { getHostAdapter },
    { setSidecarLifecyclePaused, setSidecarPaused },
    { watchManagedSidecar },
  ] = await Promise.all([
    import('../src/shared/config.mjs'),
    import('../src/shared/db.mjs'),
    import('../src/shared/hosts/index.mjs'),
    import('../src/shared/hosts/sidecar-launcher.mjs'),
    import('../src/server/managed-sidecar.mjs'),
  ]);

  const cfgPath = path.join(env.dir, 'config.json');
  const db = new DispatchDb(path.join(env.dir, 'dispatch.db'));
  let startCount = 0;
  const watch = watchManagedSidecar(getHostAdapter('codex'), async () => {
    startCount += 1;
  });

  try {
    const baseCurrent = { running: false, status: 'not_started', lastTickAt: 123 };

    // AC-1: only sidecar.lifecycle.paused
    saveConfig({ version: 1, dispatchEnabled: true, controlServer: { enabled: false }, repos: [], subscriptions: [] }, cfgPath);
    setSidecarPaused(env.dir, false);
    setSidecarLifecyclePaused(env.dir, true);
    await watch.check();
    assert.equal(startCount, 0, 'check() must stay blocked when sidecar.lifecycle.paused exists');
    const lifecycleHealth = watch.health(db, loadConfig(cfgPath), baseCurrent);
    assert.deepEqual(lifecycleHealth, {
      ...baseCurrent,
      status: 'paused',
      pauseReason: 'lifecycle',
    });

    // AC-2: only sidecar.paused
    setSidecarLifecyclePaused(env.dir, false);
    setSidecarPaused(env.dir, true);
    await watch.check();
    assert.equal(startCount, 0, 'check() must stay blocked when sidecar.paused exists');
    const manualHealth = watch.health(db, loadConfig(cfgPath), baseCurrent);
    assert.deepEqual(manualHealth, {
      ...baseCurrent,
      status: 'paused',
      pauseReason: 'manual',
    });

    // AC-3: both markers present -> manual wins
    setSidecarPaused(env.dir, true);
    setSidecarLifecyclePaused(env.dir, true);
    await watch.check();
    assert.equal(startCount, 0, 'check() must stay blocked when both pause markers exist');
    const bothHealth = watch.health(db, loadConfig(cfgPath), baseCurrent);
    assert.deepEqual(bothHealth, {
      ...baseCurrent,
      status: 'paused',
      pauseReason: 'manual',
    });

    // AC-4: dispatchEnabled=false + controlServer.enabled=true + sidecar.lifecycle.paused
    saveConfig({ version: 1, dispatchEnabled: false, controlServer: { enabled: true }, repos: [], subscriptions: [] }, cfgPath);
    setSidecarPaused(env.dir, false);
    setSidecarLifecyclePaused(env.dir, true);
    await watch.check();
    assert.equal(startCount, 0, 'check() must stay blocked for controlServer-only lifecycle pause');
    const ctrlLifecycleHealth = watch.health(db, loadConfig(cfgPath), baseCurrent);
    assert.deepEqual(ctrlLifecycleHealth, {
      ...baseCurrent,
      status: 'paused',
      pauseReason: 'lifecycle',
    });

    // Cleared markers fall back to starting without pauseReason
    setSidecarLifecyclePaused(env.dir, false);
    setSidecarPaused(env.dir, false);
    const clearedHealth = watch.health(db, loadConfig(cfgPath), baseCurrent);
    assert.equal(clearedHealth.status, 'starting');
    assert.equal(clearedHealth.pauseReason, undefined);
  } finally {
    watch.close();
    db.close();
    if (prevDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDir;
    if (prevNoAuto === undefined) delete process.env.GTD_NO_SIDECAR_AUTOSTART;
    else process.env.GTD_NO_SIDECAR_AUTOSTART = prevNoAuto;
    env.cleanup();
  }
});

test('Issue #370 AC-1/AC-2/AC-3/AC-4: resolveSidecarPauseReason enforces priority and fallback rules', async () => {
  const env = makeTempEnv('gtd-370-resolve-');
  try {
    const ui = await loadM4UiHarness(env.dir);
    const resolve = ui.statusLib.resolveSidecarPauseReason;
    assert.equal(typeof resolve, 'function', 'src/ui/lib/status.ts must export resolveSidecarPauseReason');

    const cases = [
      ['explicit manual overrides lifecyclePaused', { status: 'paused', pauseReason: 'manual' }, { paused: false, lifecyclePaused: true }, 'manual'],
      ['malformed lifecycle pauseReason with sidecarPause.paused=true returns manual', { status: 'paused', pauseReason: 'lifecycle' }, { paused: true, lifecyclePaused: true }, 'manual'],
      ['missing pauseReason with both flags true returns manual', { status: 'paused' }, { paused: true, lifecyclePaused: true }, 'manual'],
      ['explicit lifecycle wins when sidecarPause flags are false', { status: 'paused', pauseReason: 'lifecycle' }, { paused: false, lifecyclePaused: false }, 'lifecycle'],
      ['explicit lifecycle wins when sidecarPause is missing', { status: 'paused', pauseReason: 'lifecycle' }, undefined, 'lifecycle'],
      ['missing pauseReason with lifecyclePaused=true returns lifecycle', { status: 'paused' }, { paused: false, lifecyclePaused: true }, 'lifecycle'],
      ['missing pauseReason and missing sidecarPause defaults to manual', { status: 'paused' }, undefined, 'manual'],
      ['missing pauseReason with both flags false defaults to manual', { status: 'paused' }, { paused: false, lifecyclePaused: false }, 'manual'],
      ['undefined inputs default to manual', undefined, undefined, 'manual'],
    ];

    for (const [label, sidecar, sidecarPause, expected] of cases) {
      assert.equal(resolve(sidecar, sidecarPause), expected, label);
    }
  } finally {
    env.cleanup();
  }
});

test('Issue #370 AC-1/AC-2/AC-3/AC-4: App healthIssue and RepoSwitcher distinguish lifecycle pause from manual stop', async () => {
  const env = makeTempEnv('gtd-370-ui-');
  const restoreWindow = setupMockWindow();
  try {
    const ui = await loadM4UiHarness(env.dir);
    const lifecycleIssue = 'Sidecar 随宿主周期暂停，重载宿主后自动恢复，也可点击手动启动';
    const manualIssue = 'Sidecar 已手动停止，自动恢复已暂停';

    const cases = [
      {
        name: 'AC-1 lifecycle pauseReason',
        dispatchEnabled: true,
        controlServer: { enabled: false },
        sidecar: { running: false, status: 'paused', pauseReason: 'lifecycle' },
        sidecarPause: { paused: false, lifecyclePaused: true },
        expectedIssue: lifecycleIssue,
        forbiddenIssue: manualIssue,
        expectedLabel: '随宿主周期暂停',
        forbiddenLabel: '已手动停止',
      },
      {
        name: 'AC-2 manual pauseReason',
        dispatchEnabled: true,
        controlServer: { enabled: false },
        sidecar: { running: false, status: 'paused', pauseReason: 'manual' },
        sidecarPause: { paused: true, lifecyclePaused: false },
        expectedIssue: manualIssue,
        forbiddenIssue: lifecycleIssue,
        expectedLabel: '已手动停止',
        forbiddenLabel: '随宿主周期暂停',
      },
      {
        name: 'AC-3 malformed lifecycle pauseReason with sidecarPause.paused=true',
        dispatchEnabled: true,
        controlServer: { enabled: false },
        sidecar: { running: false, status: 'paused', pauseReason: 'lifecycle' },
        sidecarPause: { paused: true, lifecyclePaused: true },
        expectedIssue: manualIssue,
        forbiddenIssue: lifecycleIssue,
        expectedLabel: '已手动停止',
        forbiddenLabel: '随宿主周期暂停',
      },
      {
        name: 'AC-4 missing pauseReason and missing sidecarPause defaults to manual',
        dispatchEnabled: true,
        controlServer: { enabled: false },
        sidecar: { running: false, status: 'paused' },
        sidecarPause: undefined,
        expectedIssue: manualIssue,
        forbiddenIssue: lifecycleIssue,
        expectedLabel: '已手动停止',
        forbiddenLabel: '随宿主周期暂停',
      },
      {
        name: 'AC-4 missing pauseReason with sidecarPause.lifecyclePaused=true resolves lifecycle',
        dispatchEnabled: true,
        controlServer: { enabled: false },
        sidecar: { running: false, status: 'paused' },
        sidecarPause: { paused: false, lifecyclePaused: true },
        expectedIssue: lifecycleIssue,
        forbiddenIssue: manualIssue,
        expectedLabel: '随宿主周期暂停',
        forbiddenLabel: '已手动停止',
      },
      {
        name: 'AC-4 dispatchEnabled=false with controlServer.enabled=true prioritizes lifecycle pause over sidecarOptional',
        dispatchEnabled: false,
        controlServer: { enabled: true },
        sidecar: { running: false, status: 'paused', pauseReason: 'lifecycle' },
        sidecarPause: { paused: false, lifecyclePaused: true },
        expectedIssue: lifecycleIssue,
        forbiddenIssue: 'Sidecar 未运行，仍可手动操作',
        expectedLabel: '随宿主周期暂停',
        forbiddenLabel: '已手动停止',
      },
    ];

    for (const tc of cases) {
      const state = makeAppState({
        hostInfo: { id: 'codex', capabilities: { sidecarHost: 'managed-child', sidecarControl: 'panel-managed' } },
        sidecar: tc.sidecar,
        ...(tc.sidecarPause !== undefined ? { sidecarPause: tc.sidecarPause } : {}),
      });
      state.config.dispatchEnabled = tc.dispatchEnabled;
      state.config.controlServer = tc.controlServer;

      const actions = [];
      ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
        if (name === 'ui_get_state') return toolJson(state);
        if (args?.action === 'ui_list_github_repos') return toolJson({ repos: [] });
        actions.push(args?.action);
        return toolJson({});
      };

      const appMounted = ui.__mount(
        () => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))),
        {}
      );
      try {
        await new Promise((resolve) => setImmediate(resolve));
        appMounted.settle();
        const text = appMounted.textOf();
        assert.ok(text.includes(tc.expectedIssue), `${tc.name}: App healthIssue must include "${tc.expectedIssue}" (got: ${text})`);
        assert.equal(text.includes(tc.forbiddenIssue), false, `${tc.name}: App healthIssue must not include "${tc.forbiddenIssue}"`);
        assert.doesNotMatch(text, /Sidecar 未运行/, `${tc.name}: App must not match /Sidecar 未运行/`);
        assert.equal(
          appMounted.findAll((el) => el.tag === 'button' && appMounted.textOf(el) === '启动 Sidecar').length,
          1,
          `${tc.name}: App must keep 启动 Sidecar action button`
        );
        assert.equal(actions.includes('ui_check_health'), false, `${tc.name}: App must not auto-trigger ui_check_health`);
      } finally {
        appMounted.unmount();
      }

      const switcherMounted = ui.__mount(
        (props) => ui.createElement(ui.RepoSwitcher, props),
        {
          state,
          activeRepo: 'acme/alpha',
          activeSubs: [],
          busy: false,
          onSyncNow: () => {},
        }
      );
      try {
        const switcherText = switcherMounted.textOf();
        assert.ok(switcherText.includes(tc.expectedLabel), `${tc.name}: RepoSwitcher must display "${tc.expectedLabel}"`);
        assert.equal(switcherText.includes(tc.forbiddenLabel), false, `${tc.name}: RepoSwitcher must not display "${tc.forbiddenLabel}"`);
        const labelSpan = switcherMounted.findAll(
          (el) => el.tag === 'span' && switcherMounted.textOf(el).trim() === tc.expectedLabel
        )[0];
        assert.ok(labelSpan, `${tc.name}: RepoSwitcher must render status span for "${tc.expectedLabel}"`);
        assert.equal(
          String(labelSpan.props?.className || '').includes('text-destructive'),
          false,
          `${tc.name}: RepoSwitcher paused status must not use text-destructive`
        );
      } finally {
        switcherMounted.unmount();
      }
    }
  } finally {
    restoreWindow();
    env.cleanup();
  }
});

test('Static hygiene: zero U+00B7 middle-dot in all M4 owned files and test file', () => {
  const files = [
    'src/ui/App.tsx',
    'src/ui/types.ts',
    'src/ui/lib/status.ts',
    'src/ui/lib/utils.ts',
    'src/ui/components/AppHeader.tsx',
    'src/ui/components/ConnectRepoView.tsx',
    'src/ui/components/DispatchTaskDialog.tsx',
    'src/ui/components/FactoryInitDialog.tsx',
    'src/ui/components/NextStepCard.tsx',
    'src/ui/components/settings/SettingsDialog.tsx',
    'src/ui/components/settings/RepoGeneralTab.tsx',
    'src/ui/components/RepoSwitcher.tsx',
    'src/ui/components/RoleSettingsForm.tsx',
    'src/ui/components/SessionGateView.tsx',
    'src/ui/components/TaskSheet.tsx',
    'src/ui/components/TeamSheet.tsx',
    'src/ui/components/WindowBindDialog.tsx',
    'test/m4-ui-core-fixes.test.mjs',
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.equal(content.includes('\u00b7'), false, `Found forbidden U+00B7 in ${rel}`);
  }
});
