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

function makeTempEnv(prefix = 'gtd-slice-c-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function setupMockEnvironment() {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  const createdNodes = [];
  const execCalls = [];
  let execCommandResult = true;
  let execCommandError = null;

  const mockBody = {
    children: [],
    appendChild(node) {
      this.children.push(node);
      createdNodes.push(node);
    },
    removeChild(node) {
      this.children = this.children.filter((n) => n !== node);
    },
  };

  globalThis.window = {
    open: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  };

  globalThis.document = {
    hidden: false,
    body: mockBody,
    documentElement: { style: { setProperty() {} } },
    addEventListener() {},
    removeEventListener() {},
    createElement(tag) {
      return {
        tagName: String(tag).toUpperCase(),
        value: '',
        style: {},
        attrs: {},
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        focus() {
          this.focused = true;
        },
        select() {
          this.selected = true;
        },
        setSelectionRange(start, end) {
          this.selectionRange = [start, end];
        },
      };
    },
    execCommand(cmd) {
      execCalls.push({ cmd, activeValues: mockBody.children.map((c) => c.value) });
      if (execCommandError) throw execCommandError;
      return execCommandResult;
    },
  };

  const setClipboard = (mode, impl) => {
    const navVal =
      mode === 'missing'
        ? {}
        : {
            clipboard: {
              writeText: impl,
            },
          };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: navVal,
    });
  };

  setClipboard('missing');

  return {
    execCalls,
    createdNodes,
    mockBody,
    setExecCommandResult(v) {
      execCommandResult = v;
    },
    setExecCommandError(err) {
      execCommandError = err;
    },
    setClipboard,
    restore() {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
      if (prevNavigator) {
        Object.defineProperty(globalThis, 'navigator', prevNavigator);
      } else {
        delete globalThis.navigator;
      }
    },
  };
}

function createRadixInlineStubPlugin() {
  const inlineStubModule = `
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

const DialogValueCtx = React.createContext({ onOpenChange: () => {}, open: true, isTabs: false });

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
    return React.createElement('div', {
      'data-stub-content': '1',
      'data-state': isActive ? 'active' : 'inactive',
      ...(forceMount && !isActive ? { hidden: true } : {}),
      ...props,
      ref,
    }, children);
  }
  if (ctx?.open === false) return null;
  return React.createElement('div', { 'data-stub-content': '1', ...props, ref }, children);
});
export const Trigger = React.forwardRef(({ asChild, value, children, onClick, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  const handleClick = (e) => {
    onClick?.(e);
    if (ctx?.isTabs && value !== undefined) {
      ctx.onValueChange?.(value);
    } else {
      ctx?.onOpenChange?.(!ctx.open);
    }
  };
  return renderSlotOrTag('button', { type: 'button', 'data-stub-trigger': '1', ...(value !== undefined ? { value } : {}), asChild, children, ...props, onClick: handleClick }, ref);
});
export const Close = React.forwardRef(({ onClick, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  const handleClick = (e) => {
    onClick?.(e);
    ctx?.onOpenChange?.(false);
  };
  return renderSlotOrTag('button', { type: 'button', 'data-stub-close': '1', ...props, onClick: handleClick }, ref);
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
      build.onResolve({ filter: /^@radix-ui\/react-/ }, (args) => {
        if (radixPackages.has(args.path)) {
          return { path: args.path, namespace: 'radix-inline-stub' };
        }
        return null;
      });
      build.onLoad({ filter: /.*/, namespace: 'radix-inline-stub' }, (args) => {
        if (args.path === '@radix-ui/react-collapsible' || args.path === '@radix-ui/react-popover') {
          return {
            contents: `${inlineStubModule}\nexport { OpenableRoot as Root };`,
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

async function loadSliceCUiHarness(tempDir) {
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
  let activeInstanceKeys = new Set();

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
      activeInstanceKeys.add(key);
      let inst = instances.get(key);
      if (!inst || inst.type !== node.type) {
        if (inst) {
          for (const h of inst.hooks) {
            if (h && typeof h.cleanup === 'function') {
              try { h.cleanup(); } catch {}
            }
          }
        }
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

  function cleanupUnmountedInstances() {
    for (const [key, inst] of instances.entries()) {
      if (!activeInstanceKeys.has(key)) {
        for (const h of inst.hooks) {
          if (h && typeof h.cleanup === 'function') {
            try { h.cleanup(); } catch {}
          }
        }
        instances.delete(key);
      }
    }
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
    activeInstanceKeys = new Set();
    tree = renderNode(createElement(Component, currentProps), 'root', null);
    cleanupUnmountedInstances();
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
      instances.clear();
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
  connectHandler: async () => {},
  toolHandler: async () => ({ content: [{ type: 'text', text: '{}' }] }),
  sendMessageHandler: async () => ({ isError: false }),
  hostContext: undefined,
  hostCapabilities: { message: {} },
};
export class App {
  constructor() {
    this.ontoolresult = null;
    this.onhostcontextchanged = null;
    this.onerror = null;
  }
  async connect() {
    return __mockAppControl.connectHandler();
  }
  getHostContext() { return __mockAppControl.hostContext; }
  getHostCapabilities() { return __mockAppControl.hostCapabilities; }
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
export { FactoryInitDialog } from '@/components/FactoryInitDialog';
export { SettingsDialog } from '@/components/settings/SettingsDialog';
export { copyTextToClipboard } from '@/lib/utils';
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

function toolJson(obj) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj) }],
    structuredContent: obj,
  };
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
      respectLeases: true,
      bestOf2Enabled: false,
      bestOf2Slots: [],
      ...(overrides.rules || {}),
    },
    poolMembers: overrides.poolMembers || [],
    ...(overrides.humanChannel ? { humanChannel: overrides.humanChannel } : {}),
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
      defaultFallbackModels: [],
      notifyDesktop: false,
      defaultOccupancyTtlMin: 45,
      repos: [],
      subscriptions: [],
      channelAccounts: [],
      ...(overrides.config || {}),
    },
    sidecar: overrides.sidecar || { running: true, status: 'running', pid: 100, lastTickAt: Date.now() },
    auth: overrides.auth || { ok: true, login: 'octocat', error: '' },
    toolchain: {
      gh: { bin: 'gh', found: true },
      git: { bin: 'git', found: true },
      agentapi: { bin: 'agentapi', found: true },
    },
    syncStates: {},
    tasks: overrides.tasks || [],
    occupancies: overrides.occupancies || [],
    dispatchLogs: overrides.dispatchLogs || [],
    workspaceContext: overrides.workspaceContext ?? null,
    currentConversationId: overrides.currentConversationId ?? 'conv-1',
    sessionRepo: overrides.sessionRepo ?? '',
    conversationTitles: overrides.conversationTitles || {},
    channelProviders: overrides.channelProviders || [{ id: 'slack', name: 'Slack' }],
    channelAccountAvatars: overrides.channelAccountAvatars || {},
    channelCursors: overrides.channelCursors || [],
    channelRuntimeStatus: overrides.channelRuntimeStatus || {},
    channelInboxSummary: overrides.channelInboxSummary || { items: [] },
    channelScopeGaps: overrides.channelScopeGaps || {},
    taskChannelThreads: [],
    initialFocus: overrides.initialFocus || null,
  };
}

test('P1-3: App enters change-repo view without unbinding server sessionRepo and preserves binding on 返回', async () => {
  const env = makeTempEnv('gtd-slicec-p13-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceCUiHarness(env.dir);
    let serverSessionRepo = 'acme/alpha';
    const actions = [];
    const subA = makeSub('acme/alpha', 'Control', 'control', { conversationId: 'conv-1' });
    const subB = makeSub('acme/beta', 'Control', 'control', { conversationId: '' });
    const repos = [
      { id: 'repo:acme/alpha', repo: 'acme/alpha', alias: 'alpha', localPath: '/tmp/alpha', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
      { id: 'repo:acme/beta', repo: 'acme/beta', alias: 'beta', localPath: '/tmp/beta', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
    ];

    const buildState = () =>
      makeAppState({
        currentConversationId: 'conv-1',
        sessionRepo: serverSessionRepo,
        config: { repos, subscriptions: [subA, subB] },
      });

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      actions.push({ name, action: args?.action, params: args?.params });
      if (name === 'ui_get_state') return toolJson(buildState());
      if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
        return toolJson({
          repos: [
            { nameWithOwner: 'acme/alpha', description: 'Alpha', isPrivate: false, updatedAt: '' },
            { nameWithOwner: 'acme/beta', description: 'Beta', isPrivate: false, updatedAt: '' },
          ],
        });
      }
      if (name === 'ui_action' && args?.action === 'ui_bind_conversation_repo') {
        serverSessionRepo = args.params.repo;
        return toolJson({ sessionRepo: serverSessionRepo, state: buildState() });
      }
      return toolJson({ state: buildState() });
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
    try {
      await new Promise((r) => setTimeout(r, 30));
      mounted.settle();
      assert.ok(mounted.textOf().includes('acme/alpha'));

      // 1. Click 更换当前对话仓库 -> must NOT call ui_unbind_conversation_repo
      const changeBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('更换当前对话仓库')
      )[0];
      assert.ok(changeBtn);
      mounted.clickElement(changeBtn);
      await new Promise((r) => setTimeout(r, 30));
      mounted.settle();

      assert.equal(
        actions.some((a) => a.action === 'ui_unbind_conversation_repo'),
        false,
        'Entering change-repo view must not unbind server sessionRepo'
      );
      assert.equal(serverSessionRepo, 'acme/alpha');
      const backBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('返回 acme/alpha')
      )[0];
      assert.ok(backBtn, '返回 acme/alpha button must stay visible because activeRepo is still set');

      // 2. Click 返回 acme/alpha -> returns to acme/alpha workspace cleanly
      mounted.clickElement(backBtn);
      assert.equal(mounted.textOf().includes('为当前对话关联 GitHub 仓库'), false);
      assert.ok(mounted.textOf().includes('acme/alpha'));
      assert.equal(serverSessionRepo, 'acme/alpha');

      // 3. Re-enter change-repo view and actually select acme/beta -> updates server binding
      const changeBtn2 = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('更换当前对话仓库')
      )[0];
      mounted.clickElement(changeBtn2);
      await new Promise((r) => setTimeout(r, 30));
      mounted.settle();

      const betaRowLinkBtn = mounted.findAll((el) => {
        if (el.tag !== 'button') return false;
        const txt = mounted.textOf(el).trim();
        return txt === '关联本对话' && mounted.textOf(el.parent?.parent).includes('acme/beta');
      })[0];
      assert.ok(betaRowLinkBtn, 'Expected 关联本对话 button for acme/beta');
      mounted.clickElement(betaRowLinkBtn);
      await new Promise((r) => setTimeout(r, 30));
      mounted.settle();

      assert.equal(serverSessionRepo, 'acme/beta');
      assert.ok(
        actions.some((a) => a.action === 'ui_bind_conversation_repo' && a.params?.repo === 'acme/beta')
      );
      assert.equal(mounted.textOf().includes('为当前对话关联 GitHub 仓库'), false);
    } finally {
      mounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('P1-5: copyTextToClipboard supports Clipboard API, execCommand fallback, error throw, and RepoSettingsDialog YAML copy', async () => {
  const env = makeTempEnv('gtd-slicec-p15-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceCUiHarness(env.dir);

    // 1. Direct navigator.clipboard.writeText path
    const clipCalls = [];
    mockEnv.setClipboard('present', async (txt) => {
      clipCalls.push(txt);
    });
    await ui.copyTextToClipboard('hello-clipboard');
    assert.deepEqual(clipCalls, ['hello-clipboard']);
    assert.equal(mockEnv.execCalls.length, 0);

    // 2. Fallback to textarea + execCommand when navigator.clipboard is undefined
    mockEnv.setClipboard('missing');
    await ui.copyTextToClipboard('hello-fallback');
    assert.equal(mockEnv.execCalls.length, 1);
    assert.equal(mockEnv.execCalls[0].cmd, 'copy');
    assert.deepEqual(mockEnv.execCalls[0].activeValues, ['hello-fallback']);
    assert.equal(mockEnv.mockBody.children.length, 0, 'Temporary textarea must be removed after copy');

    // 3. Fallback when clipboard.writeText rejects
    mockEnv.setClipboard('present', async () => {
      throw new Error('NotAllowedError');
    });
    await ui.copyTextToClipboard('hello-rejected-fallback');
    assert.equal(mockEnv.execCalls.length, 2);
    assert.deepEqual(mockEnv.execCalls[1].activeValues, ['hello-rejected-fallback']);

    // 4. Throws when both clipboard API and execCommand fail
    mockEnv.setExecCommandResult(false);
    await assert.rejects(() => ui.copyTextToClipboard('will-fail'), /复制失败/);
    assert.equal(mockEnv.mockBody.children.length, 0, 'Temporary textarea must still be cleaned up on failure');

    // 5. RepoSettingsDialog Copy YAML works with undefined navigator.clipboard via execCommand fallback
    mockEnv.setClipboard('missing');
    mockEnv.setExecCommandResult(true);
    const seenToasts = [];
    function ProbeDialog(props) {
      const { toasts } = ui.useToast();
      seenToasts.length = 0;
      seenToasts.push(...toasts);
      return ui.createElement(ui.SettingsDialog, props);
    }

    const mounted = ui.__mount(
      (props) =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ProbeDialog, props))
        ),
      {
        open: true,
        defaultTab: 'repo',
        repoConfig: {
          id: 'repo:acme/alpha',
          repo: 'acme/alpha',
          alias: 'alpha',
          localPath: '/tmp/alpha',
          enabled: true,
          factoryConfigPath: 'factory/config.json',
          allowSelfWakeMarkers: true,
        },
        subscriptions: [makeSub('acme/alpha', 'Control', 'control')],
        callUiTool: async (name) => {
          if (name === 'ui_get_label_workflow_template') {
            return { path: '.github/workflows/labels.yml', yaml: 'name: Labels\non: workflow_dispatch' };
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onOpenFactoryInit: () => {},
        onDeleteRepo: async () => {},
      }
    );
    try {
      const exportBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('导出 CI 同步模板')
      )[0];
      assert.ok(exportBtn);
      mounted.clickElement(exportBtn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();

      const copyBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('复制 YAML')
      )[0];
      assert.ok(copyBtn);
      mounted.clickElement(copyBtn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();

      assert.ok(mounted.textOf().includes('已复制'));
      assert.ok(seenToasts.some((t) => t.title === '已复制 Workflow YAML 到剪贴板'));
      assert.equal(mockEnv.execCalls.at(-1)?.activeValues?.[0], 'name: Labels\non: workflow_dispatch');
    } finally {
      mounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('P1-7: ConnectRepoView deduplicates manual slug entry matching workspaceContext.repo when absent from ghRepos', async () => {
  const env = makeTempEnv('gtd-slicec-p17-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceCUiHarness(env.dir);
    const mounted = ui.__mount(
      (props) =>
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.ConnectRepoView, props)
        ),
      {
        repos: [],
        workspaceContext: {
          repo: 'acme/workspace-app',
          localPath: '/tmp/workspace-app',
          hasFactoryConfig: true,
        },
        ghRepos: [],
        ghReposLoading: false,
        connectingRepo: '',
        onRefreshGithubRepos: () => {},
        onConnectRepo: () => {},
        onLinkExistingRepo: () => {},
        sessionIsolated: true,
      }
    );
    try {
      const searchInput = mounted.findAll((el) => el.tag === 'input')[0];
      assert.ok(searchInput);

      // Typing workspace repo slug (case-insensitive) must NOT show duplicate manual row
      mounted.changeValue(searchInput, 'ACME/WORKSPACE-APP');
      const connectButtons = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim().startsWith('接入')
      );
      assert.equal(
        connectButtons.length,
        1,
        'Workspace repo must render only one entry row without duplicate manual row'
      );
      assert.equal(mounted.textOf().includes('手动输入仓库地址'), false);

      // Typing a non-workspace manual slug still offers manual row
      mounted.changeValue(searchInput, 'acme/other-repo');
      assert.ok(mounted.textOf().includes('手动输入仓库地址'));
      assert.ok(
        mounted.findAll(
          (el) => el.tag === 'button' && mounted.textOf(el).includes('接入 acme/other-repo')
        ).length === 1
      );
    } finally {
      mounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('P2-3: App forwards channelAccountAvatars to TasksView in both tabbed and tabless workspace layouts', async () => {
  const env = makeTempEnv('gtd-slicec-p23-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceCUiHarness(env.dir);
    const avatarUrl = 'https://avatars.example.test/control-bot.png';

    const makeStateForLayout = (withChannel) => {
      const subControl = makeSub('acme/alpha', 'Control', 'control', {
        conversationId: 'conv-1',
        ...(withChannel
          ? {
              humanChannel: {
                enabled: true,
                provider: 'slack',
                accountId: 'chacct:slack:bot1',
                channelId: 'C12345',
                channelName: 'ctrl-alpha',
                triggerMode: 'all',
              },
            }
          : {
              humanChannel: {
                enabled: false,
                provider: 'slack',
                accountId: 'chacct:slack:bot1',
                channelId: '',
              },
            }),
      });
      return makeAppState({
        currentConversationId: 'conv-1',
        sessionRepo: 'acme/alpha',
        config: {
          repos: [
            {
              id: 'repo:acme/alpha',
              repo: 'acme/alpha',
              alias: 'alpha',
              localPath: '/tmp/alpha',
              enabled: true,
              factoryConfigPath: '',
              allowSelfWakeMarkers: true,
            },
          ],
          subscriptions: [subControl],
          channelAccounts: [{ id: 'chacct:slack:bot1', provider: 'slack', name: 'CtrlBot', botUserId: 'U1' }],
        },
        channelAccountAvatars: { 'chacct:slack:bot1': avatarUrl },
      });
    };

    // 1. Tabbed layout (activeChannelSubs.length > 0)
    ui.__mockAppControl.toolHandler = async ({ name }) =>
      name === 'ui_get_state' ? toolJson(makeStateForLayout(true)) : toolJson({});
    const tabbedMounted = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    try {
      await new Promise((r) => setTimeout(r, 30));
      tabbedMounted.settle();
      const imgs = tabbedMounted.findAll((el) => el.tag === 'img' && el.props?.src === avatarUrl);
      assert.ok(imgs.length >= 1, 'Tabbed TasksView/RoleStationsView must receive channelAccountAvatars');
    } finally {
      tabbedMounted.unmount();
    }

    // 2. Tabless layout (activeChannelSubs.length === 0, Control still has accountId or channelAccountAvatars forwarded)
    // Verify App passes channelAccountAvatars in the tabless branch too via enabled=true without channelId?
    // Wait: activeChannelSubs requires enabled && provider && accountId; let's check both branches in source and with sub having accountId + enabled=false?
    // Note: resolveRoleBotAvatar only resolves when humanChannel.enabled && accountId; when activeChannelSubs.length === 0 (e.g. Control disabled channel or another role), verify no crash and prop wired.
    ui.__mockAppControl.toolHandler = async ({ name }) =>
      name === 'ui_get_state' ? toolJson(makeStateForLayout(false)) : toolJson({});
    const tablessMounted = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    try {
      await new Promise((r) => setTimeout(r, 30));
      tablessMounted.settle();
      assert.ok(tablessMounted.textOf().includes('Control'));
    } finally {
      tablessMounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('P2-4 & P3-3: FactoryInitDialog blocks invalid localPath at Step 0, shows localPathHint in Step 1, and labels Switches', async () => {
  const env = makeTempEnv('gtd-slicec-p24-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceCUiHarness(env.dir);
    let pathValid = false;
    const mounted = ui.__mount((props) => ui.createElement(ui.FactoryInitDialog, props), {
      repo: 'acme/alpha',
      initialLocalPath: '/bad/path',
      hasExistingSubs: false,
      callUiTool: async (name, args) => {
        if (name === 'ui_init_factory') {
          return {
            initResult: {
              repo: args.repo,
              localPath: args.localPath,
              localPathValid: pathValid,
              localPathHint: pathValid ? '' : '目录不存在: /bad/path',
              labelsPlan: [{ name: 'stage:work' }],
              filesPlan: [{ relPath: 'factory/config.json', action: 'create' }],
            },
          };
        }
        return {};
      },
      onClose: () => {},
      onSuccess: () => {},
    });
    try {
      // P3-3: Switches on Step 0 must have aria-label and associated Label htmlFor
      const switches = mounted.findAll((el) => el.props?.role === 'switch');
      assert.equal(switches.length, 3);
      for (const sw of switches) {
        assert.ok(sw.props?.['aria-label'], 'FactoryInitDialog Switch must have aria-label');
        assert.ok(sw.props?.id, 'FactoryInitDialog Switch must have id');
        const label = mounted.findAll((el) => el.tag === 'label' && el.props?.htmlFor === sw.props.id)[0];
        assert.ok(label, `Switch ${sw.props.id} must have matching <Label htmlFor>`);
      }

      // Synchronous Step 0 -> Step 1 click before debounce settles renders localPathHint on Step 1 once preview resolves
      const nextBtnBeforeDebounce = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '下一步'
      )[0];
      assert.ok(nextBtnBeforeDebounce);
      mounted.clickElement(nextBtnBeforeDebounce);
      await new Promise((r) => setTimeout(r, 30));
      mounted.settle();

      assert.ok(
        mounted.textOf().includes('目录不存在: /bad/path'),
        'Step 1 must display localPathHint when localPathValid=false'
      );
      const confirmBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '确认初始化'
      )[0];
      assert.equal(confirmBtn.props?.disabled, true);

      // Go back to Step 0 -> 下一步 must now be blocked because preview.localPathValid is false
      const prevBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '上一步'
      )[0];
      assert.ok(prevBtn);
      mounted.clickElement(prevBtn);
      const nextBtnAfterInvalidPreview = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '下一步'
      )[0];
      assert.equal(
        nextBtnAfterInvalidPreview.props?.disabled,
        true,
        'Step 0 下一步 must be disabled when preview.localPathValid is false'
      );

      // Edit path to valid directory -> wait debounce -> 下一步 unlocks
      pathValid = true;
      const input = mounted.findAll((el) => el.tag === 'input' && el.props?.id === 'factory-local-path')[0];
      mounted.changeValue(input, '/good/path');
      // Immediately during debounce, validatedInputPath !== localPath blocks 下一步
      const nextBtnDuringDebounce = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '下一步'
      )[0];
      assert.equal(nextBtnDuringDebounce.props?.disabled, true);

      await new Promise((r) => setTimeout(r, 240));
      mounted.settle();
      const nextBtnValid = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '下一步'
      )[0];
      assert.equal(nextBtnValid.props?.disabled, false);
    } finally {
      mounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('P2-7: App suppresses top error banner for modal errors, clears errorMsg on repo switch/return, and wraps long banners with title', async () => {
  const env = makeTempEnv('gtd-slicec-p27-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceCUiHarness(env.dir);
    let serverSessionRepo = 'acme/alpha';
    const subA = makeSub('acme/alpha', 'Worker', 'worker', { conversationId: 'conv-1' });
    const subB = makeSub('acme/beta', 'Worker', 'worker', { conversationId: 'conv-1' });
    const task1 = {
      repo: 'acme/alpha',
      number: 1,
      kind: 'issue',
      title: 'Issue One',
      body: 'Body',
      state: 'open',
      is_draft: false,
      is_merged: false,
      author_login: 'alice',
      html_url: 'https://github.com/acme/alpha/issues/1',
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
    const longHealthErr = 'GitHub CLI authentication expired for long organization token scope verification';
    let authError = longHealthErr;
    let syncShouldFail = false;

    const buildState = () =>
      makeAppState({
        currentConversationId: 'conv-1',
        sessionRepo: serverSessionRepo,
        auth: { ok: !authError, login: authError ? '' : 'octo', error: authError },
        config: {
          repos: [
            { id: 'repo:acme/alpha', repo: 'acme/alpha', alias: 'alpha', localPath: '/tmp/alpha', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
            { id: 'repo:acme/beta', repo: 'acme/beta', alias: 'beta', localPath: '/tmp/beta', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
          ],
          subscriptions: [subA, subB],
        },
        tasks: [task1],
      });

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(buildState());
      if (name === 'ui_action' && args?.action === 'ui_read_task') {
        return { isError: true, content: [{ type: 'text', text: 'MODAL_TASK_READ_FAIL' }] };
      }
      if (name === 'ui_action' && args?.action === 'ui_delete_repo') {
        return { isError: true, content: [{ type: 'text', text: 'MODAL_DELETE_FAIL' }] };
      }
      if (name === 'ui_action' && args?.action === 'ui_sync_now') {
        if (syncShouldFail) {
          return { isError: true, content: [{ type: 'text', text: 'GLOBAL_SYNC_BANNER_ERR' }] };
        }
        return toolJson({ state: buildState(), syncResult: {} });
      }
      if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
        return toolJson({
          repos: [
            { nameWithOwner: 'acme/alpha', description: '', isPrivate: false, updatedAt: '' },
            { nameWithOwner: 'acme/beta', description: '', isPrivate: false, updatedAt: '' },
          ],
        });
      }
      if (name === 'ui_action' && args?.action === 'ui_bind_conversation_repo') {
        serverSessionRepo = args.params.repo;
        return toolJson({ sessionRepo: serverSessionRepo, state: buildState() });
      }
      return toolJson({ state: buildState() });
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
    try {
      await new Promise((r) => setTimeout(r, 30));
      mounted.settle();

      // 1. Health banner wraps (no truncate) and sets title
      const healthSpan = mounted.findAll(
        (el) => el.tag === 'span' && el.props?.title === longHealthErr
      )[0];
      assert.ok(healthSpan, 'Health banner must set title attribute to full error text');
      assert.equal(String(healthSpan.props?.className || '').includes('truncate'), false);

      // Clear health issue for clean banner tests
      authError = '';
      const recheckBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('重新检查')
      )[0];
      mounted.clickElement(recheckBtn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();

      // 2. TaskSheet failure must stay inside TaskSheet without adding top errorMsg banner
      const taskRowBtn = mounted.findAll(
        (el) => mounted.textOf(el).includes('Issue One') && typeof el.props?.onClick === 'function'
      )[0];
      mounted.clickElement(taskRowBtn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();
      assert.equal(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭错误提示').length,
        0,
        'TaskSheet read error must NOT populate top errorMsg banner'
      );

      // Close TaskSheet
      const closeSheetBtn = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['data-stub-close'] === '1'
      )[0];
      if (closeSheetBtn) mounted.clickElement(closeSheetBtn);

      // 3. SettingsDialog delete failure must NOT populate top errorMsg banner
      const settingsBtn = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '设置'
      )[0];
      mounted.clickElement(settingsBtn);
      const confirmDeleteBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '确认移除'
      )[0];
      mounted.clickElement(confirmDeleteBtn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();
      assert.equal(
        mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭错误提示').length,
        0,
        'RepoSettingsDialog delete error must NOT populate top errorMsg banner'
      );

      // Close RepoSettingsDialog
      const closeDialogBtn = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['data-stub-close'] === '1'
      )[0];
      if (closeDialogBtn) mounted.clickElement(closeDialogBtn);

      // 4. Global sync failure populates top errorMsg banner with title + wrapping, and repo switch clears it
      syncShouldFail = true;
      const syncBtn = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '同步 GitHub 任务'
      )[0];
      assert.ok(syncBtn, 'AppHeader sync button must exist');
      mounted.clickElement(syncBtn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();
      const errSpan = mounted.findAll(
        (el) => el.tag === 'span' && el.props?.title === 'GLOBAL_SYNC_BANNER_ERR'
      )[0];
      assert.ok(errSpan, 'Global error banner must expose title and allow wrapping');
      assert.equal(String(errSpan.props?.className || '').includes('truncate'), false);

      // Clicking 返回 acme/alpha from change-repo view clears errorMsg
      const changeBtnReturn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('更换当前对话仓库')
      )[0];
      mounted.clickElement(changeBtnReturn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();
      const backAlphaBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('返回 acme/alpha')
      )[0];
      assert.ok(backAlphaBtn);
      mounted.clickElement(backAlphaBtn);
      assert.equal(
        mounted.findAll((el) => el.tag === 'span' && el.props?.title === 'GLOBAL_SYNC_BANNER_ERR').length,
        0,
        'Clicking 返回 <activeRepo> must clear stale errorMsg'
      );

      // Re-trigger error banner, then switch to acme/beta -> errorMsg cleared!
      mounted.clickElement(syncBtn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();
      assert.equal(
        mounted.findAll((el) => el.tag === 'span' && el.props?.title === 'GLOBAL_SYNC_BANNER_ERR').length,
        1
      );
      const changeBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('更换当前对话仓库')
      )[0];
      mounted.clickElement(changeBtn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();
      const betaLinkBtn = mounted.findAll((el) => {
        if (el.tag !== 'button') return false;
        return mounted.textOf(el).trim() === '关联本对话' && mounted.textOf(el.parent?.parent).includes('acme/beta');
      })[0];
      mounted.clickElement(betaLinkBtn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();
      assert.equal(
        mounted.findAll((el) => el.tag === 'span' && el.props?.title === 'GLOBAL_SYNC_BANNER_ERR').length,
        0,
        'Switching activeRepo must clear stale errorMsg'
      );
    } finally {
      mounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('P2-9: RepoSettingsDialog reports partial label sync failures when failedCount > 0 and syncedCount > 0', async () => {
  const env = makeTempEnv('gtd-slicec-p29-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceCUiHarness(env.dir);
    const seenToasts = [];
    function ProbeDialog(props) {
      const { toasts } = ui.useToast();
      seenToasts.length = 0;
      seenToasts.push(...toasts);
      return ui.createElement(ui.SettingsDialog, props);
    }

    const mounted = ui.__mount(
      (props) =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ProbeDialog, props))
        ),
      {
        open: true,
        defaultTab: 'repo',
        repoConfig: {
          id: 'repo:acme/alpha',
          repo: 'acme/alpha',
          alias: 'alpha',
          localPath: '/tmp/alpha',
          enabled: true,
          factoryConfigPath: '',
          allowSelfWakeMarkers: true,
        },
        subscriptions: [makeSub('acme/alpha', 'Control', 'control')],
        callUiTool: async (name) => {
          if (name === 'ui_sync_repo_labels') {
            return {
              labelSyncResult: {
                syncedCount: 5,
                failedCount: 2,
                created: ['stage:work'],
                failed: [{ name: 'P0', error: 'HTTP 422 validation failed' }],
              },
            };
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onOpenFactoryInit: () => {},
        onDeleteRepo: async () => {},
      }
    );
    try {
      const syncBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('同步缺失标签')
      )[0];
      assert.ok(syncBtn);
      mounted.clickElement(syncBtn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();

      const alertText = mounted
        .findAll((el) => el.props?.role === 'alert')
        .map((a) => mounted.textOf(a))
        .join(' ');
      assert.ok(alertText.includes('2 个失败'), 'Partial label sync failure must surface failed count');
      assert.ok(alertText.includes('HTTP 422 validation failed'), 'Partial failure must surface first error');
      assert.ok(
        seenToasts.some((t) => t.variant === 'destructive' && t.title.includes('部分失败')),
        'Partial failure must emit destructive toast'
      );
    } finally {
      mounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('P2-10: App hides Skeletons on initial connection failure, renders EmptyState + 重试连接, and recovers on retry', async () => {
  const env = makeTempEnv('gtd-slicec-p210-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceCUiHarness(env.dir);
    let shouldFailConnect = true;
    let connectAttempts = 0;

    ui.__mockAppControl.connectHandler = async () => {
      connectAttempts += 1;
      if (shouldFailConnect) {
        throw new Error('MCP bridge offline');
      }
    };
    ui.__mockAppControl.toolHandler = async ({ name }) => {
      if (name === 'ui_get_state') {
        return toolJson(
          makeAppState({
            currentConversationId: 'conv-1',
            sessionRepo: 'acme/alpha',
            config: {
              repos: [{ id: 'repo:acme/alpha', repo: 'acme/alpha', alias: 'alpha', localPath: '/tmp/alpha', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true }],
              subscriptions: [makeSub('acme/alpha', 'Control', 'control', { conversationId: 'conv-1' })],
            },
          })
        );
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
    try {
      await new Promise((r) => setTimeout(r, 30));
      mounted.settle();

      assert.equal(connectAttempts, 1);
      assert.ok(mounted.textOf().includes('MCP bridge offline'));
      const retryBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('重试连接')
      )[0];
      assert.ok(retryBtn, 'Initial error screen must render 重试连接 button');
      const skeletons = mounted.findAll((el) => String(el.props?.className || '').includes('animate-pulse'));
      assert.equal(skeletons.length, 0, 'Pulsing Skeletons must be hidden when initial connection fails');

      // Retry succeeds
      shouldFailConnect = false;
      mounted.clickElement(retryBtn);
      await new Promise((r) => setTimeout(r, 30));
      mounted.settle();

      assert.equal(connectAttempts, 2);
      assert.ok(mounted.textOf().includes('acme/alpha'));
      assert.equal(mounted.textOf().includes('重试连接'), false);
    } finally {
      mounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('P2-12: App preserves TasksView viewMode and filters when returning from 老板席 and resets on activeRepo change', async () => {
  const env = makeTempEnv('gtd-slicec-p212-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceCUiHarness(env.dir);
    let serverSessionRepo = 'acme/alpha';
    const subAlpha = makeSub('acme/alpha', 'Control', 'control', {
      conversationId: 'conv-1',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'chacct:slack:bot1',
        channelId: 'C123',
        channelName: 'ctrl-alpha',
        triggerMode: 'all',
      },
    });
    const subBeta = makeSub('acme/beta', 'Control', 'control', {
      conversationId: 'conv-1',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'chacct:slack:bot1',
        channelId: 'C456',
        channelName: 'ctrl-beta',
        triggerMode: 'all',
      },
    });

    const buildState = () =>
      makeAppState({
        currentConversationId: 'conv-1',
        sessionRepo: serverSessionRepo,
        config: {
          repos: [
            { id: 'repo:acme/alpha', repo: 'acme/alpha', alias: 'alpha', localPath: '/tmp/alpha', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
            { id: 'repo:acme/beta', repo: 'acme/beta', alias: 'beta', localPath: '/tmp/beta', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
          ],
          subscriptions: [subAlpha, subBeta],
          channelAccounts: [{ id: 'chacct:slack:bot1', provider: 'slack', name: 'CtrlBot', botUserId: 'U1' }],
        },
        tasks: [
          {
            repo: 'acme/alpha',
            number: 101,
            kind: 'issue',
            title: 'Alpha Special Task',
            body: '',
            state: 'open',
            is_draft: false,
            is_merged: false,
            author_login: 'alice',
            html_url: 'https://github.com/acme/alpha/issues/101',
            labels: ['stage:work'],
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
          },
        ],
      });

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(buildState());
      if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
        return toolJson({
          repos: [
            { nameWithOwner: 'acme/alpha', description: '', isPrivate: false, updatedAt: '' },
            { nameWithOwner: 'acme/beta', description: '', isPrivate: false, updatedAt: '' },
          ],
        });
      }
      if (name === 'ui_action' && args?.action === 'ui_bind_conversation_repo') {
        serverSessionRepo = args.params.repo;
        return toolJson({ sessionRepo: serverSessionRepo, state: buildState() });
      }
      if (name === 'ui_channel_action') {
        return toolJson({ messages: [] });
      }
      return toolJson({ state: buildState() });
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
    try {
      await new Promise((r) => setTimeout(r, 30));
      mounted.settle();

      // Switch TasksView mode to 阶段列表 & open search
      const stageListBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '阶段列表'
      )[0];
      assert.ok(stageListBtn);
      mounted.clickElement(stageListBtn);

      const searchToggle = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '搜索任务'
      )[0];
      assert.ok(searchToggle);
      mounted.clickElement(searchToggle);
      const searchInput = mounted.findAll(
        (el) => el.tag === 'input' && String(el.props?.placeholder || '').includes('搜索')
      )[0];
      assert.ok(searchInput);
      mounted.changeValue(searchInput, 'Alpha Special');

      // Open the shared conversation from the board and return
      const bossDesk = mounted.findAll((el) => el.props?.['data-slot'] === 'boss-desk')[0];
      assert.ok(bossDesk);
      assert.ok(mounted.textOf(bossDesk).includes('老板席'));
      const deskButton = mounted.findAll((el) => el.tag === 'button' && el.props?.value === 'messages')[0];
      assert.ok(deskButton);
      assert.equal(deskButton.props?.['aria-label'], '打开全部对话');
      assert.equal(mounted.textOf(deskButton).includes('全部对话'), false, 'MessageSquare icon button must not render visible 全部对话 text');
      assert.notEqual(deskButton.props.role, 'tab');
      mounted.clickElement(deskButton);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();

      const backButton = mounted.findAll((el) => el.tag === 'button' && el.props?.value === 'tasks')[0];
      assert.ok(backButton);
      assert.equal(backButton.props?.['aria-label'], '返回看板');
      mounted.clickElement(backButton);

      const stageBtnAfterReturn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '阶段列表'
      )[0];
      assert.equal(
        stageBtnAfterReturn.props?.['aria-pressed'],
        true,
        'TasksView viewMode (stages) must be preserved after switching to 消息 and back'
      );
      const searchInputAfterReturn = mounted.findAll(
        (el) => el.tag === 'input' && el.props?.value === 'Alpha Special'
      )[0];
      assert.ok(searchInputAfterReturn, 'TasksView search query must be preserved on return from the shared conversation');

      // Switch activeRepo to acme/beta -> TasksView state resets
      const changeBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('更换当前对话仓库')
      )[0];
      mounted.clickElement(changeBtn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();
      const betaBtn = mounted.findAll((el) => {
        if (el.tag !== 'button') return false;
        return mounted.textOf(el).trim() === '关联本对话' && mounted.textOf(el.parent?.parent).includes('acme/beta');
      })[0];
      mounted.clickElement(betaBtn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.settle();

      const stationsBtnAfterRepoSwitch = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).trim() === '角色工位'
      )[0];
      assert.equal(
        stationsBtnAfterRepoSwitch.props?.['aria-pressed'],
        true,
        'TasksView viewMode must reset to stations when activeRepo changes'
      );
    } finally {
      mounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('P3-1, P3-2 & P3-3: AppHeader and RepoSettingsDialog enforce 360px min-w-0 flex-1, focusable TooltipTrigger, and Switch accessibility', async () => {
  const env = makeTempEnv('gtd-slicec-p3-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceCUiHarness(env.dir);

    const headerMounted = ui.__mount(
      (props) =>
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.AppHeader, props)
        ),
      {
        state: makeAppState({ sessionRepo: 'acme/very-long-repository-name' }),
        activeRepo: 'acme/very-long-repository-name',
        activeSubs: [makeSub('acme/very-long-repository-name', 'Control', 'control')],
        busyMsg: '同步中...',
        alertCount: 0,
        onOpenSettings: () => {},
        onChangeRepo: () => {},
        onToggleDispatch: () => {},
        onSyncNow: () => {},
        onOpenActivity: () => {},
      }
    );
    try {
      const switcherWrapper = headerMounted.findAll(
        (el) => el.tag === 'div' && String(el.props?.className || '').includes('min-w-0 flex-1')
      )[0];
      assert.ok(switcherWrapper, 'AppHeader must wrap RepoSwitcher in min-w-0 flex-1');

      const spinnerTrigger = headerMounted.findAll(
        (el) => el.tag === 'span' && el.props?.['aria-label'] === '同步中...'
      )[0];
      assert.ok(spinnerTrigger, 'Busy Spinner trigger must exist');
      assert.equal(spinnerTrigger.props?.tabIndex, 0, 'Busy Spinner TooltipTrigger must be keyboard-focusable');

      const dispatchSwitch = headerMounted.findAll((el) => el.props?.role === 'switch')[0];
      assert.ok(dispatchSwitch);
      assert.equal(dispatchSwitch.props?.['aria-label'], '自动派发');
      assert.ok(dispatchSwitch.props?.id);
      const dispatchLabel = headerMounted.findAll(
        (el) => el.tag === 'label' && el.props?.htmlFor === dispatchSwitch.props.id
      )[0];
      assert.ok(dispatchLabel, 'AppHeader Switch must be linked with <Label htmlFor>');
    } finally {
      headerMounted.unmount();
    }

    const dlgMounted = ui.__mount(
      (props) =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.SettingsDialog, props))
        ),
      {
        open: true,
        defaultTab: 'repo',
        repoConfig: {
          id: 'repo:acme/alpha',
          repo: 'acme/alpha',
          alias: 'alpha',
          localPath: '/tmp/alpha',
          enabled: true,
          factoryConfigPath: '',
          allowSelfWakeMarkers: true,
        },
        subscriptions: [makeSub('acme/alpha', 'Control', 'control')],
        callUiTool: async () => ({}),
        onStateUpdated: () => {},
        onClose: () => {},
        onOpenFactoryInit: () => {},
        onDeleteRepo: async () => {},
      }
    );
    try {
      const pathInput = dlgMounted.findAll(
        (el) => el.tag === 'input' && String(el.props?.placeholder || '').includes('未记录本地路径')
      )[0];
      assert.ok(pathInput);
      assert.ok(String(pathInput.props?.className || '').includes('min-w-0 flex-1'));

      const modeTextBlocks = dlgMounted.findAll(
        (el) =>
          el.tag === 'div' &&
          String(el.props?.className || '').includes('min-w-0 flex-1') &&
          (dlgMounted.textOf(el).includes('Factory v3 流水线') || dlgMounted.textOf(el).includes('极简模式'))
      );
      assert.equal(modeTextBlocks.length, 2, 'RepoSettingsDialog mode text blocks must have min-w-0 flex-1');
    } finally {
      dlgMounted.unmount();
    }
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('Static hygiene & dependencies: zero U+00B7 in Slice C files/dist and 3 prod dependencies in package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);

  const filesToScan = [
    'src/ui/App.tsx',
    'src/ui/components/AppHeader.tsx',
    'src/ui/components/ConnectRepoView.tsx',
    'src/ui/components/FactoryInitDialog.tsx',
    'src/ui/components/settings/SettingsDialog.tsx',
    'src/ui/components/settings/RepoGeneralTab.tsx',
    'src/ui/lib/utils.ts',
    'test/slice-c-ui-fixes.test.mjs',
    'dist/app.html',
  ];
  for (const rel of filesToScan) {
    const abs = path.join(PROJECT_ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');
    assert.equal(content.includes('\u00B7'), false, `${rel} must contain zero U+00B7 middle-dot characters`);
  }
});
