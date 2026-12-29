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

function makeTempEnv(prefix = 'gtd-slice-d-') {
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
  const prevRAF = globalThis.requestAnimationFrame;

  const createdNodes = [];
  const execCalls = [];
  const docListeners = new Map();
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

  globalThis.requestAnimationFrame = (fn) => {
    fn();
    return 0;
  };

  globalThis.document = {
    hidden: false,
    body: mockBody,
    documentElement: { style: { setProperty() {} } },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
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
    docListeners,
    setHidden(hidden) {
      globalThis.document.hidden = Boolean(hidden);
    },
    dispatchVisibilityChange(hidden) {
      globalThis.document.hidden = Boolean(hidden);
      for (const fn of Array.from(docListeners.get('visibilitychange') || [])) {
        fn();
      }
    },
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
      if (prevRAF === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = prevRAF;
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
    const mergedClass = [props.className, children.props?.className].filter(Boolean).join(' ') || undefined;
    return React.cloneElement(children, {
      ...props,
      ...(mergedClass ? { className: mergedClass } : {}),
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
export const Slot = makeEl('span', { asChild: true });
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

async function loadSliceDUiHarness(tempDir) {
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
    async flushAsync() {
      await new Promise((r) => setTimeout(r, 15));
      settle();
    },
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
export class App {
  async connect() {}
  getHostContext() { return undefined; }
  getHostCapabilities() { return { message: {} }; }
  async callServerTool() { return {}; }
  async sendMessage() { return { isError: false }; }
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
export { ToastProvider, useToast } from '@/components/ui/toaster';
export { TooltipProvider } from '@/components/ui/tooltip';
export { ChannelMessagesView } from '@/components/ChannelMessagesView';
export { ChannelComposer, ChannelMessageRow, ChannelThreadSheet } from '@/components/ChannelMessageShared';
export { BotIdentityCard } from '@/components/slack/BotIdentityCard';
export { BotConnectStep } from '@/components/slack/BotConnectStep';
export { ChannelPickStep } from '@/components/slack/ChannelPickStep';
export {
  IssueRow,
  RefreshTokenRecoveryCard,
  ScopeFixControls,
  openManualAppNotFoundFallback,
  openManualFactoryFallback,
} from '@/components/slack/IssueRow';
export { PermissionsUpgradeView } from '@/components/slack/PermissionsUpgradeView';
export { RulesFields } from '@/components/slack/RulesFields';
export { SlackChannelPanel } from '@/components/slack/SlackChannelPanel';
export { useSlackChannelController } from '@/components/slack/useSlackChannelController';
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
    jsx: 'automatic',
    plugins: [shimAliasPlugin, createRadixInlineStubPlugin()],
    alias: {
      '@': path.join(PROJECT_ROOT, 'src', 'ui'),
    },
    loader: {
      '.ts': 'ts',
      '.tsx': 'tsx',
    },
  });

  return import(pathToFileURL(outPath).href);
}

function makeSub(overrides = {}) {
  return {
    id: 'sub:acme__app:control',
    repo: 'acme/app',
    name: 'Control',
    description: '总控',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-ctrl',
    maxConcurrent: 1,
    model: 'pro',
    fallbackModels: [],
    playbookPath: '',
    promptTemplate: '',
    cooldownSec: 15,
    rules: {
      itemKinds: ['issue', 'pr'],
      matchAllOpen: false,
      allLabels: [],
      anyLabels: ['stage:spec'],
      excludeLabels: [],
      wakeAgentIds: ['control'],
      watchMentions: [],
      allowSelfWakeMarkers: true,
      respectLeases: false,
      bestOf2Enabled: false,
      bestOf2Slots: [],
    },
    poolMembers: [],
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-1',
      channelId: 'C_CTRL',
      channelName: 'ctrl-app',
      triggerMode: 'all',
      triggerKeywords: [],
      notifyOnEscalation: true,
      ackReaction: true,
      maxAutomatedHops: 8,
    },
    ...overrides,
  };
}

function makeAccount(overrides = {}) {
  return {
    id: 'acct-1',
    provider: 'slack',
    label: 'Control Bot',
    accountId: 'U_BOT_1',
    botId: 'B_BOT_1',
    appId: 'A_APP_1',
    accountName: 'control-bot',
    workspaceName: 'AcmeWS',
    transportMode: 'polling',
    scopes: ['channels:read', 'channels:history', 'chat:write', 'files:read', 'files:write'],
    hasAppToken: false,
    ...overrides,
  };
}

function wrapProviders(ui, child) {
  return ui.createElement(
    ui.ToastProvider,
    null,
    ui.createElement(ui.TooltipProvider, null, child)
  );
}

test('P1-4 & P3-3: ChannelMessagesView surfaces assistant:write info banner with CTA and removes duplicate empty sync button', async () => {
  const env = makeTempEnv('gtd-sliced-p14-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceDUiHarness(env.dir);
    const sub = makeSub();
    const acct = makeAccount({
      workspaceId: 'T_SLICE_D',
      scopes: ['channels:read', 'channels:history', 'chat:write', 'files:read', 'files:write'],
    });
    const authorizedUserMap = {
      T_SLICE_D: {
        authorized: true,
        userId: 'U_SLICE_D',
        displayName: 'Alice',
        teamId: 'T_SLICE_D',
        scopes: ['chat:write', 'files:write'],
      },
    };
    const settingsCalls = [];

    // 1. Only assistant:write missing -> lightweight info Alert + 补齐权限 CTA + no duplicate 立即从 Slack 同步 button
    const mounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelMessagesView, props)),
      {
        repo: 'acme/app',
        subscriptions: [sub],
        controlSubscriptionId: sub.id,
        channelAccounts: [acct],
        channelAccountAvatars: {},
        channelUserAuth: authorizedUserMap,
        channelScopeGaps: {
          [acct.id]: {
            missing: ['assistant:write'],
            uses: ['显示轻量思考与处理状态'],
          },
        },
        inboxItems: [],
        tasks: [],
        active: true,
        callUiTool: async () => ({ messages: [], knownUsers: [] }),
        onOpenTask: () => {},
        onOpenChannelSettings: (sid, focus) => settingsCalls.push({ sid, focus }),
        onStateUpdated: () => {},
      }
    );
    await mounted.flushAsync();

    const text = mounted.textOf();
    assert.ok(text.includes('assistant:write'), 'Must display assistant:write scope gap');
    assert.ok(text.includes('显示轻量思考与处理状态'), 'Must display friendly scope usage');
    assert.equal(
      text.includes('立即从 Slack 同步'),
      false,
      'Must deduplicate empty-state sync button while keeping toolbar 刷新'
    );

    const alerts = mounted.findAll((el) => el.props?.role === 'alert');
    assert.equal(alerts.length, 1);
    assert.ok(
      String(alerts[0].props?.className || '').includes('sky-500'),
      'Non-file scope gap should use lightweight info Alert style'
    );

    const fixBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '补齐权限'
    )[0];
    assert.ok(fixBtn, 'Expected 补齐权限 button');
    mounted.clickElement(fixBtn);
    assert.deepEqual(settingsCalls, [{ sid: sub.id, focus: 'permissions' }]);

    // 2. When files:read + assistant:write missing -> warning Alert mentions both in single banner
    mounted.update({
      repo: 'acme/app',
      subscriptions: [sub],
      controlSubscriptionId: sub.id,
        channelAccounts: [acct],
        channelAccountAvatars: {},
        channelUserAuth: authorizedUserMap,
        channelScopeGaps: {
        [acct.id]: {
          missing: ['files:read', 'assistant:write'],
          uses: ['读取消息图片与附件', '显示轻量思考与处理状态'],
        },
      },
      inboxItems: [],
      tasks: [],
      active: true,
      callUiTool: async () => ({ messages: [], knownUsers: [] }),
      onOpenTask: () => {},
      onOpenChannelSettings: (sid, focus) => settingsCalls.push({ sid, focus }),
      onStateUpdated: () => {},
    });
    await mounted.flushAsync();

    const warnAlerts = mounted.findAll((el) => el.props?.role === 'alert');
    assert.equal(warnAlerts.length, 1, 'Should consolidate into one alert when files:* also missing');
    assert.ok(String(warnAlerts[0].props?.className || '').includes('amber-500'));
    assert.ok(mounted.textOf().includes('files:read'));
    assert.ok(mounted.textOf().includes('assistant:write'));

    mounted.unmount();
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('P1-5: Slack copy sites reuse copyTextToClipboard without false-positive copied states when clipboard fails', async () => {
  const env = makeTempEnv('gtd-sliced-p15-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceDUiHarness(env.dir);

    // 1. BotIdentityCard: falls back to execCommand when navigator.clipboard is missing; stays uncopied when execCommand fails
    mockEnv.setClipboard('missing');
    mockEnv.setExecCommandResult(true);
    const botCard = ui.__mount(
      (props) => ui.createElement(ui.BotIdentityCard, props),
      {
        botName: 'ControlBot',
        workspaceName: 'AcmeWS',
        botId: 'B_COPY_99',
        appId: 'A_123',
      }
    );
    const copyBotBtn = botCard.findAll((el) => el.props?.['aria-label'] === '复制 Bot ID')[0];
    assert.ok(copyBotBtn);

    // Failing execCommand -> must NOT mark copied and must show explicit failure alert (never swallow silently)
    mockEnv.setExecCommandResult(false);
    botCard.clickElement(copyBotBtn);
    await botCard.flushAsync();
    assert.equal(
      botCard.findAll((el) => String(el.props?.className || '').includes('text-emerald-600')).length,
      0,
      'BotIdentityCard must not flip to Check icon when copy fails'
    );
    const botAlertsOnFail = botCard.findAll((el) => el.props?.role === 'alert');
    assert.equal(botAlertsOnFail.length, 1, 'BotIdentityCard must render inline error alert on copy failure');
    assert.match(botCard.textOf(botAlertsOnFail[0]), /复制失败/);

    // Working execCommand fallback -> succeeds, clears alert, and flips to Check icon
    mockEnv.setExecCommandResult(true);
    botCard.clickElement(copyBotBtn);
    await botCard.flushAsync();
    assert.equal(mockEnv.execCalls.at(-1).activeValues[0], 'B_COPY_99');
    assert.equal(
      botCard.findAll((el) => el.props?.className && String(el.props.className).includes('text-emerald-600')).length,
      1,
      'BotIdentityCard should flip to Check icon via execCommand fallback'
    );
    assert.equal(
      botCard.findAll((el) => el.props?.role === 'alert').length,
      0,
      'BotIdentityCard inline copy error must clear after a successful copy'
    );
    botCard.unmount();

    // 1b. BotIdentityCard inside ToastProvider -> surfaces destructive toast + inline alert on copy failure
    const botSeenToasts = [];
    function BotCardWithToastProbe(props) {
      const { toasts } = ui.useToast();
      botSeenToasts.length = 0;
      botSeenToasts.push(...toasts);
      return ui.createElement(ui.BotIdentityCard, props);
    }
    mockEnv.setExecCommandResult(false);
    const botCardWithToast = ui.__mount(
      (props) => ui.createElement(ui.ToastProvider, null, ui.createElement(BotCardWithToastProbe, props)),
      {
        botName: 'ControlBot',
        workspaceName: 'AcmeWS',
        botId: 'B_COPY_TOAST',
        appId: 'A_123',
      }
    );
    const toastCopyBtn = botCardWithToast.findAll((el) => el.props?.['aria-label'] === '复制 Bot ID')[0];
    botCardWithToast.clickElement(toastCopyBtn);
    await botCardWithToast.flushAsync();
    assert.equal(
      botCardWithToast.findAll((el) => String(el.props?.className || '').includes('text-emerald-600')).length,
      0
    );
    assert.equal(botCardWithToast.findAll((el) => el.props?.role === 'alert').length, 1);
    assert.equal(botSeenToasts.length, 1);
    assert.equal(botSeenToasts[0].variant, 'destructive');
    assert.equal(botSeenToasts[0].title, '复制 Bot ID 失败');
    assert.match(String(botSeenToasts[0].description || ''), /复制失败/);
    botCardWithToast.unmount();

    // 2. ChannelMessageRow attachment copy path: checks toast error on failure & execCommand fallback on missing clipboard
    const seenToasts = [];
    function RowWithToastProbe(props) {
      const { toasts } = ui.useToast();
      seenToasts.length = 0;
      seenToasts.push(...toasts);
      return ui.createElement(ui.ChannelMessageRow, props);
    }

    const msgWithAtt = {
      subscription_id: 'sub:acme__app:control',
      provider: 'slack',
      channel_id: 'C_CTRL',
      message_id: '1700.1',
      thread_id: '',
      sender_id: 'U_1',
      sender_name: 'Alice',
      senderAvatarDataUrl: '',
      bot_id: '',
      is_bot: false,
      isSelfBot: false,
      direction: 'inbound',
      text: 'See attachment',
      created_at_ms: 1700000000,
      replyCount: 0,
      latestReplyAtMs: 0,
      linkedTask: null,
      inboxStatus: 'failed',
      inboxId: 1,
      inboxError: 'Dispatch timed out',
      attachments: [
        {
          id: 'F_ATT_1',
          name: 'report.txt',
          mimeType: 'text/plain',
          size: 128,
          isImage: false,
        },
      ],
    };

    const rowMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(RowWithToastProbe, props)),
      {
        message: msgWithAtt,
        previews: {
          'sub:acme__app:control::F_ATT_1': {
            fileId: 'F_ATT_1',
            loaded: true,
            loading: false,
            localPath: '/tmp/cached/report.txt',
          },
        },
        onLoadAttachment: () => {},
        onPreviewImage: () => {},
      }
    );

    // Also verify P3-3 TooltipTrigger keyboard focusability on inboxMeta Badge
    const focusableInboxBadge = rowMounted.findAll(
      (el) => el.props?.tabIndex === 0 && rowMounted.textOf(el).includes('派发失败')
    )[0];
    assert.ok(focusableInboxBadge, 'Inbox error Badge TooltipTrigger must be keyboard-focusable (tabIndex=0)');

    const copyPathBtn = rowMounted.findAll(
      (el) => el.tag === 'button' && rowMounted.textOf(el).includes('复制路径')
    )[0];
    assert.ok(copyPathBtn);

    mockEnv.setExecCommandResult(false);
    rowMounted.clickElement(copyPathBtn);
    await rowMounted.flushAsync();
    assert.equal(seenToasts.at(-1)?.title, '复制失败');
    assert.equal(rowMounted.textOf().includes('已复制'), false);

    mockEnv.setExecCommandResult(true);
    rowMounted.clickElement(copyPathBtn);
    await rowMounted.flushAsync();
    assert.equal(seenToasts.at(-1)?.title, '已复制本地路径');
    assert.equal(mockEnv.execCalls.at(-1).activeValues[0], '/tmp/cached/report.txt');
    rowMounted.unmount();

    // 3. ChannelMessagesView lightbox copy path
    function ViewWithToastProbe(props) {
      const { toasts } = ui.useToast();
      seenToasts.length = 0;
      seenToasts.push(...toasts);
      return ui.createElement(ui.ChannelMessagesView, props);
    }

    const sub = makeSub();
    const acct = makeAccount();
    const imgMsg = {
      ...msgWithAtt,
      inboxStatus: '',
      inboxError: '',
      attachments: [
        { id: 'F_IMG_1', name: 'shot.png', mimeType: 'image/png', size: 2048, isImage: true },
      ],
    };

    const viewMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ViewWithToastProbe, props)),
      {
        repo: 'acme/app',
        subscriptions: [sub],
        controlSubscriptionId: sub.id,
        channelAccounts: [acct],
        channelAccountAvatars: {},
        channelScopeGaps: {},
        inboxItems: [],
        tasks: [],
        active: true,
        callUiTool: async (name) => {
          if (name === 'ui_channel_list_messages') {
            return { messages: [imgMsg], knownUsers: [] };
          }
          if (name === 'ui_channel_read_attachment') {
            return {
              fileId: 'F_IMG_1',
              name: 'shot.png',
              mimeType: 'image/png',
              size: 2048,
              isImage: true,
              inlineImage: true,
              dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
              localPath: '/tmp/cached/shot.png',
            };
          }
          return {};
        },
        onOpenTask: () => {},
        onOpenChannelSettings: () => {},
        onStateUpdated: () => {},
      }
    );
    await viewMounted.flushAsync();
    const previewImgBtn = viewMounted.findAll(
      (el) => el.tag === 'button' && viewMounted.textOf(el).includes('预览')
    )[0] || viewMounted.findAll((el) => el.tag === 'img')[0]?.parent;
    assert.ok(previewImgBtn, 'Expected image preview trigger');
    viewMounted.clickElement(previewImgBtn);
    await viewMounted.flushAsync();

    const lbCopyBtn = viewMounted.findAll(
      (el) => el.tag === 'button' && viewMounted.textOf(el).includes('复制路径')
    )[0];
    assert.ok(lbCopyBtn, 'Expected lightbox 复制路径 button');

    mockEnv.setExecCommandResult(false);
    viewMounted.clickElement(lbCopyBtn);
    await viewMounted.flushAsync();
    assert.equal(seenToasts.at(-1)?.title, '复制失败');
    assert.equal(viewMounted.textOf(lbCopyBtn).includes('已复制'), false);

    mockEnv.setExecCommandResult(true);
    viewMounted.clickElement(lbCopyBtn);
    await viewMounted.flushAsync();
    assert.equal(seenToasts.at(-1)?.title, '已复制本地路径');
    assert.equal(mockEnv.execCalls.at(-1).activeValues[0], '/tmp/cached/shot.png');
    viewMounted.unmount();

    // 4. useSlackChannelController copyAuthLink & handleCopyInvite
    let ctlRef = null;
    function CtlProbe(props) {
      ctlRef = ui.useSlackChannelController(props);
      return ui.createElement('div', null, ctlRef.errors.bot || ctlRef.notice?.text || '');
    }
    const ctlMounted = ui.__mount(CtlProbe, {
      subscription: sub,
      allSubscriptions: [sub],
      providers: [],
      accounts: [acct],
      callUiTool: async () => ({ channels: [] }),
      onStateUpdated: () => {},
      onClose: () => {},
      onSaved: () => {},
    });
    await ctlMounted.flushAsync();

    mockEnv.setExecCommandResult(false);
    await ctlRef.copyAuthLink('https://slack.com/oauth/v2/authorize?client_id=test');
    ctlMounted.settle();
    assert.ok(ctlRef.errors.issue?.includes('复制失败') || ctlRef.errors.bot?.includes('复制失败'));
    assert.equal(ctlRef.notice, null, 'Must not show success notice when copyAuthLink fails');

    mockEnv.setExecCommandResult(true);
    await ctlRef.copyAuthLink('https://slack.com/oauth/v2/authorize?client_id=test');
    ctlMounted.settle();
    assert.ok(ctlRef.notice?.text?.includes('已复制授权链接'));
    assert.equal(
      mockEnv.execCalls.at(-1).activeValues[0],
      'https://slack.com/oauth/v2/authorize?client_id=test'
    );

    mockEnv.setExecCommandResult(false);
    await ctlRef.handleCopyInvite('control-bot');
    ctlMounted.settle();
    assert.equal(ctlRef.copiedInvite, false, 'copiedInvite must stay false when copy fails');

    mockEnv.setExecCommandResult(true);
    await ctlRef.handleCopyInvite('control-bot');
    ctlMounted.settle();
    assert.equal(ctlRef.copiedInvite, true);
    assert.equal(mockEnv.execCalls.at(-1).activeValues[0], '/invite @control-bot');
    ctlMounted.unmount();
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('P1-6(4), P2-8 & P3-3: ChannelComposer handles catch sendError with inline retry, linked-issue truncate, and >20 picker search', async () => {
  const env = makeTempEnv('gtd-sliced-composer-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceDUiHarness(env.dir);
    let shouldThrow = true;
    const sendPayloads = [];
    const openTasks = Array.from({ length: 25 }, (_, i) => ({
      repo: 'acme/app',
      number: i + 1,
      title:
        i === 23
          ? '超长标题测试：在 360px 窄栏中验证关联任务徽标截断不产生横向溢出问题 #24'
          : `开放任务条目 ${i + 1}`,
      state: 'open',
      is_draft: false,
      is_merged: false,
      author_login: 'alice',
      html_url: `https://github.com/acme/app/issues/${i + 1}`,
      labels: [],
      stage: 'stage:work',
      priority: 'P2',
      priority_rank: 2,
      track: 'track:fast',
      is_best_of_2: false,
      has_winner: false,
      has_human_override: false,
      active_leases: {},
      updated_at_iso: '2026-12-19T00:00:00Z',
    }));

    const seenToasts = [];
    function ComposerProbe(props) {
      const { toasts } = ui.useToast();
      seenToasts.length = 0;
      seenToasts.push(...toasts);
      return ui.createElement(ui.ChannelComposer, props);
    }

    let sentCalls = 0;
    const mounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ComposerProbe, props)),
      {
        subscriptionId: 'sub:acme__app:control',
        channelId: 'C_CTRL',
        repo: 'acme/app',
        knownUsers: [],
        openTasks,
        userAuth: {
          authorized: true,
          userId: 'U_CTRL_HUMAN',
          displayName: 'Alice',
          teamId: 'T_CTRL',
          scopes: ['chat:write', 'files:write'],
        },
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_send_message') {
            sendPayloads.push(args);
            if (shouldThrow) {
              throw new Error('Network connection reset');
            }
            return { ok: true };
          }
          return {};
        },
        onSent: () => {
          sentCalls += 1;
        },
      }
    );
    await mounted.flushAsync();

    // 1. P3-3 & P1-6(4): Open issue picker (>20 items), verify overflow hint, search #24, select, and check Badge truncate classes
    const pickerBtn = mounted.findAll((el) => el.props?.['aria-label'] === '关联 GitHub 任务')[0];
    assert.ok(pickerBtn);
    mounted.clickElement(pickerBtn);
    await mounted.flushAsync();

    assert.ok(
      mounted.textOf().includes('仅显示前 20 条（共 25 条）'),
      'Issue picker should show >20 overflow hint'
    );

    const searchInput = mounted.findAll((el) => el.props?.['aria-label'] === '搜索关联任务')[0];
    assert.ok(searchInput, 'Issue picker must render search input');
    mounted.changeValue(searchInput, '24');
    await mounted.flushAsync();

    const matchedBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('#24')
    )[0];
    assert.ok(matchedBtn, 'Filtering by 24 should reveal #24 beyond initial 20');
    mounted.clickElement(matchedBtn);
    await mounted.flushAsync();

    const badgeTextSpan = mounted.findAll(
      (el) =>
        el.tag === 'span' &&
        String(el.props?.className || '').includes('truncate') &&
        mounted.textOf(el).includes('关联任务 #24')
    )[0];
    assert.ok(badgeTextSpan, 'Inner span must have truncate class');
    assert.ok(String(badgeTextSpan.parent?.props?.className || '').includes('max-w-full'));
    assert.ok(String(badgeTextSpan.parent?.props?.className || '').includes('min-w-0'));

    // 2. P2-8: Send message when callUiTool throws -> sets sendError inline Alert with 重试 button, preserves draft
    const textarea = mounted.findAll((el) => el.tag === 'textarea')[0];
    mounted.changeValue(textarea, '请重试这条消息');
    const sendBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '发送'
    )[0];
    assert.ok(sendBtn);
    mounted.clickElement(sendBtn);
    await mounted.flushAsync();

    assert.equal(sentCalls, 0);
    assert.equal(mounted.findAll((el) => el.tag === 'textarea')[0].props.value, '请重试这条消息');
    const errorAlert = mounted.findAll((el) => el.props?.role === 'alert')[0];
    assert.ok(errorAlert, 'catch branch must render inline sendError Alert');
    assert.ok(mounted.textOf(errorAlert).includes('Network connection reset'));
    assert.equal(seenToasts.at(-1)?.title, '发送失败');

    const retryBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '重试'
    )[0];
    assert.ok(retryBtn, 'sendError Alert must include inline 重试 CTA');

    // Click inline 重试 after recovery
    shouldThrow = false;
    mounted.clickElement(retryBtn);
    await mounted.flushAsync();

    assert.equal(sentCalls, 1);
    assert.equal(sendPayloads.length, 2);
    assert.equal(sendPayloads[1].issueNumber, 24);
    assert.equal(mounted.findAll((el) => el.props?.role === 'alert').length, 0);
    assert.equal(mounted.findAll((el) => el.tag === 'textarea')[0].props.value, '');

    mounted.unmount();
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('P2-8: ChannelMessagesView and ChannelThreadSheet pause 3s polling on document.hidden and resume on visibilitychange', async () => {
  const env = makeTempEnv('gtd-sliced-poll-');
  const mockEnv = setupMockEnvironment();
  const prevSetInterval = globalThis.setInterval;
  const prevClearInterval = globalThis.clearInterval;
  const intervals = new Map();
  let nextIntervalId = 1;
  globalThis.setInterval = (fn, ms) => {
    const id = nextIntervalId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => {
    intervals.delete(id);
  };

  try {
    const ui = await loadSliceDUiHarness(env.dir);
    const sub = makeSub();
    const acct = makeAccount({ workspaceId: 'T_EXAMPLE' });
    let openedUrl;
    let olderPageRequest;

    // 1. ChannelMessagesView polling pause/resume
    let viewListCalls = 0;
    const seedMsg = {
      subscription_id: sub.id,
      provider: 'slack',
      channel_id: 'C_CTRL',
      message_id: '1700.10',
      thread_id: '',
      sender_id: 'U_1',
      sender_name: 'Alice',
      senderAvatarDataUrl: '',
      bot_id: '',
      is_bot: false,
      isSelfBot: false,
      direction: 'inbound',
      text: 'hello',
      created_at_ms: 1700000000,
      replyCount: 0,
      latestReplyAtMs: 0,
      linkedTask: null,
      inboxStatus: '',
      inboxId: null,
      inboxError: '',
      attachments: [],
    };

    const viewMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelMessagesView, props)),
      {
        repo: 'acme/app',
        subscriptions: [sub],
        controlSubscriptionId: sub.id,
        channelAccounts: [acct],
        channelAccountAvatars: {},
        channelScopeGaps: {},
        inboxItems: [],
        tasks: [],
        active: true,
        onBack: () => {},
        onOpenExternalUrl: async (url) => { openedUrl = url; return true; },
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_messages') {
            viewListCalls += 1;
            if (args.before) {
              olderPageRequest = args;
              return {
                messages: [{ ...seedMsg, message_id: '1700.09', text: 'Earlier message' }],
                knownUsers: [], hasMore: false,
              };
            }
            return { messages: [seedMsg], knownUsers: [], hasMore: true };
          }
          return {};
        },
        onOpenTask: () => {},
        onOpenChannelSettings: () => {},
        onStateUpdated: () => {},
      }
    );
    await viewMounted.flushAsync();
    assert.equal(viewListCalls, 1, 'Initial visible mount should fetch once');

    const poll3sView = [...intervals.values()].filter((i) => i.ms === 3000);
    assert.equal(poll3sView.length, 1, 'ChannelMessagesView should register one 3s interval');

    // Hide document -> 3s interval ticks must be skipped
    mockEnv.setHidden(true);
    poll3sView[0].fn();
    poll3sView[0].fn();
    await viewMounted.flushAsync();
    assert.equal(viewListCalls, 1, '3s polling must pause while document.hidden === true');

    // Unhide via visibilitychange -> resumes immediately
    mockEnv.dispatchVisibilityChange(false);
    await viewMounted.flushAsync();
    assert.equal(viewListCalls, 2, 'visibilitychange to visible must resume polling immediately');
    const findAction = (label) => viewMounted.findAll(
      el => el.tag === 'button' && viewMounted.textOf(el).includes(label)
    )[0];
    const findByAriaLabel = (label) => viewMounted.findAll(
      el => el.tag === 'button' && el.props?.['aria-label'] === label
    )[0];
    await findAction('加载更早的消息').props.onClick({ currentTarget: null });
    await viewMounted.flushAsync();
    assert.deepEqual(olderPageRequest.before, { createdAtMs: seedMsg.created_at_ms, messageId: seedMsg.message_id });
    assert.equal(olderPageRequest.refresh, false);
    assert.equal(olderPageRequest.channelId, sub.humanChannel.channelId);
    poll3sView[0].fn();
    await viewMounted.flushAsync();
    assert.equal(viewListCalls, 4);
    assert.match(viewMounted.textOf(), /Earlier message.*hello/s);
    assert.equal(viewMounted.textOf().split('hello').length, 2, 'A poll must not duplicate messages');
    assert.equal(findAction('加载更早的消息'), undefined, 'A poll must preserve the end of the cache');
    findByAriaLabel('在 Slack 中打开此频道').props.onClick();
    assert.equal(openedUrl, 'https://slack.com/app_redirect?channel=C_CTRL&team=T_EXAMPLE');
    viewMounted.unmount();

    // 2. ChannelThreadSheet polling pause/resume
    let threadListCalls = 0;
    const threadMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelThreadSheet, props)),
      {
        open: true,
        onOpenChange: () => {},
        subscriptionId: sub.id,
        channelId: 'C_CTRL',
        channelName: 'ctrl-app',
        threadId: '1700.10',
        repo: 'acme/app',
        knownUsers: [],
        previews: {},
        onLoadAttachment: () => {},
        onPreviewImage: () => {},
        onEnsurePreviews: () => {},
        callUiTool: async (name) => {
          if (name === 'ui_channel_list_messages') {
            threadListCalls += 1;
            return { messages: [seedMsg, { ...seedMsg, message_id: '1700.11', thread_id: '1700.10' }], knownUsers: [] };
          }
          return {};
        },
      }
    );
    await threadMounted.flushAsync();
    assert.equal(threadListCalls, 1);

    const poll3sThread = [...intervals.values()].filter((i) => i.ms === 3000);
    assert.equal(poll3sThread.length, 1, 'ChannelThreadSheet should register one 3s interval');

    mockEnv.setHidden(true);
    poll3sThread[0].fn();
    poll3sThread[0].fn();
    await threadMounted.flushAsync();
    assert.equal(threadListCalls, 1, 'ChannelThreadSheet 3s polling must pause while document.hidden === true');

    mockEnv.dispatchVisibilityChange(false);
    await threadMounted.flushAsync();
    assert.equal(threadListCalls, 2, 'ChannelThreadSheet must resume polling on visibilitychange');
    threadMounted.unmount();
  } finally {
    globalThis.setInterval = prevSetInterval;
    globalThis.clearInterval = prevClearInterval;
    mockEnv.restore();
    env.cleanup();
  }
});

test('P3-1 & P3-3: Slack Alert/Button primitives, shared manual fallback helpers, and Switch/Checkbox labels', async () => {
  const env = makeTempEnv('gtd-sliced-p3-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceDUiHarness(env.dir);
    const sub = makeSub();
    const acct = makeAccount({ scopes: ['channels:read', 'chat:write'] });

    // 1. Shared openManualFactoryFallback & openManualAppNotFoundFallback helpers
    const calls = [];
    const mockCtl = {
      onboarding: { configTokensUrl: 'https://api.slack.com/apps' },
      setUpgradeFactoryReauth: (v) => calls.push(['reauth', v]),
      setInlineRefreshTokenError: (v) => calls.push(['inlineErr', v]),
      setUpgradeManualApp: (v) => calls.push(['manual', v]),
      setUpgradeBotTokenInput: (v) => calls.push(['botInput', v]),
      setUpgradeAppMissing: (v) => calls.push(['appMissing', v]),
      setUpgradeAppTokenInput: (v) => calls.push(['appInput', v]),
      openExternalUrl: (u) => calls.push(['open', u]),
    };

    ui.openManualFactoryFallback(mockCtl, {
      appId: 'A_TEST',
      installPageUrl: 'https://api.slack.com/apps/A_TEST/oauth',
      addedScopes: ['assistant:write'],
    });
    assert.deepEqual(calls, [
      ['reauth', null],
      ['inlineErr', ''],
      [
        'manual',
        {
          appId: 'A_TEST',
          installPageUrl: 'https://api.slack.com/apps/A_TEST/oauth',
          factoryMissing: true,
          manualReason: 'factory_expired',
          addedScopes: ['assistant:write'],
        },
      ],
      ['botInput', ''],
      ['open', 'https://api.slack.com/apps/A_TEST/oauth'],
    ]);

    calls.length = 0;
    ui.openManualAppNotFoundFallback(mockCtl, ['files:read']);
    assert.deepEqual(calls, [
      ['appMissing', null],
      [
        'manual',
        {
          appId: '',
          installPageUrl: 'https://api.slack.com/apps',
          factoryMissing: true,
          manualReason: 'app_not_found',
          fromAppNotFound: true,
          addedScopes: ['files:read'],
        },
      ],
      ['botInput', ''],
      ['appInput', ''],
    ]);

    // 2. PermissionsUpgradeView & ScopeFixControls use <Alert role="alert"> and <Button asChild><a>
    const permMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.PermissionsUpgradeView, props)),
      {
        ctl: {
          selectedAccount: acct,
          accountId: acct.id,
          accountAvatars: {},
          effectiveScopeGap: { missing: ['assistant:write'], uses: ['显示轻量思考与处理状态'] },
          liveHealth: null,
          upgradeFactoryReauth: null,
          appFactory: null,
          upgradeAppMissing: null,
          upgradeManualApp: {
            appId: 'A_APP_1',
            installPageUrl: 'https://api.slack.com/apps/A_APP_1/oauth',
            factoryMissing: true,
            manualReason: 'factory_missing',
            addedScopes: ['assistant:write'],
          },
          oauthWaiting: false,
          notice: null,
          errors: { issue: '' },
          inlineRefreshTokenInput: '',
          inlineRefreshTokenError: '',
          upgradeBotTokenInput: '',
          savingFactory: false,
          upgradingScopes: false,
          verifying: false,
          view: 'permissions',
          onboarding: { configTokensUrl: 'https://api.slack.com/apps' },
          setUpgradeBotTokenInput: () => {},
          handleSaveManualAccount: async () => {},
          openHref: () => {},
          openExternalUrl: () => {},
        },
        onSwitchToManage: () => {},
      }
    );
    const permAlerts = permMounted.findAll((el) => el.props?.role === 'alert');
    assert.ok(permAlerts.length >= 2, 'PermissionsUpgradeView & ScopeFixControls must render Alert primitives');
    const installAnchor = permMounted.findAll(
      (el) => el.tag === 'a' && permMounted.textOf(el).includes('Reinstall to Workspace')
    )[0];
    assert.ok(installAnchor);
    assert.ok(
      String(installAnchor.props?.className || '').includes('bg-primary'),
      'Install link must be styled via Button asChild'
    );
    permMounted.unmount();

    // 3. ChannelPickStep uses Alert for non-member row and Label htmlFor for invite Checkboxes
    const pickMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelPickStep, props)),
      {
        ctl: {
          subscription: sub,
          selectedAccount: acct,
          accountId: acct.id,
          targets: [{ id: 'C_PUB', name: 'general', kind: 'channel', isMember: false }],
          targetsLoadedForAccount: acct.id,
          loadingTargets: false,
          showManualChannel: false,
          manualChannelConfirmed: false,
          channelId: 'C_PUB',
          effectiveChannelId: 'C_PUB',
          selectedTargetObj: { id: 'C_PUB', name: 'general', kind: 'channel', isMember: false },
          needsInviteSelection: true,
          pendingInviteChannelName: 'ctrl-app',
          workspaceUsers: [{ user_id: 'U_ALICE', display_name: 'Alice' }],
          selectedInviteUserIds: [],
          manualInviteUserIdsInput: '',
          creatingPrivateChannel: false,
          joiningChannel: false,
          saving: false,
          copiedInvite: false,
          fallbackFromChannel: null,
          nameTakenState: null,
          errors: {},
          notice: null,
          setSelectedInviteUserIds: () => {},
          setManualInviteUserIdsInput: () => {},
          setShowManualChannel: () => {},
          setManualChannelInput: () => {},
          loadTargets: async () => [],
          selectChannel: async () => true,
          handleCreatePrivateChannel: async () => {},
          handleJoinChannel: async () => {},
          handleCopyInvite: async () => {},
          cancelInviteSelection: () => {},
        },
      }
    );
    const nonMemberAlert = pickMounted.findAll(
      (el) => el.props?.role === 'alert' && pickMounted.textOf(el).includes('Bot 尚未加入公开频道 #general')
    )[0];
    assert.ok(nonMemberAlert, 'ChannelPickStep non-member row must use <Alert>');
    const inviteLabel = pickMounted.findAll(
      (el) => el.tag === 'label' && el.props?.htmlFor === 'slack-invite-user-U_ALICE'
    )[0];
    assert.ok(inviteLabel, 'ChannelPickStep invite user row must use <Label htmlFor>');
    pickMounted.unmount();

    // 4. SlackChannelDialog Manage Row 4 Switch & RulesFields Switch have Label htmlFor + aria-label
    const dlgMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: sub,
        allSubscriptions: [sub],
        providers: [],
        accounts: [acct],
        callUiTool: async () => ({ channels: [] }),
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await dlgMounted.flushAsync();
    const dlgSwitch = dlgMounted.findAll((el) => el.props?.role === 'switch')[0];
    assert.ok(dlgSwitch);
    assert.equal(dlgSwitch.props?.id, 'slack-notify-escalation');
    assert.equal(dlgSwitch.props?.['aria-label'], '阻塞与审批提醒');
    const dlgLabel = dlgMounted.findAll(
      (el) => el.tag === 'label' && el.props?.htmlFor === 'slack-notify-escalation'
    )[0];
    assert.ok(dlgLabel);
    dlgMounted.unmount();

    const rulesMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.RulesFields, props)),
      {
        ctl: {
          triggerMode: 'all',
          notifyOnEscalation: true,
          view: 'setup',
          keywordsCsv: '',
          saving: false,
          setTriggerTouched: () => {},
          setTriggerMode: () => {},
          setNotifyOnEscalation: () => {},
          setKeywordsCsv: () => {},
          applyConfig: async () => true,
          flushPendingKeywords: async () => true,
        },
        showEscalation: true,
      }
    );
    const rulesSwitch = rulesMounted.findAll((el) => el.props?.role === 'switch')[0];
    assert.ok(rulesSwitch);
    assert.equal(rulesSwitch.props?.id, 'slack-rules-notify-escalation');
    assert.equal(rulesSwitch.props?.['aria-label'], '阻塞与审批提醒');
    const rulesLabel = rulesMounted.findAll(
      (el) => el.tag === 'label' && el.props?.htmlFor === 'slack-rules-notify-escalation'
    )[0];
    assert.ok(rulesLabel);
    rulesMounted.unmount();
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});

test('Static hygiene & Slice D boundaries: zero U+00B7, no duplicate copyTextToClipboard, no leaked tokens or attachment links', () => {
  const sliceDFiles = [
    'src/ui/components/ChannelMessagesView.tsx',
    'src/ui/components/ChannelMessageShared.tsx',
    'src/ui/components/channel/formatters.ts',
    'src/ui/components/channel/ChannelMessageRow.tsx',
    'src/ui/components/channel/ChannelComposer.tsx',
    'src/ui/components/channel/ChannelThreadSheet.tsx',
    'src/ui/components/slack/AdvancedSettings.tsx',
    'src/ui/components/slack/BotConnectStep.tsx',
    'src/ui/components/slack/BotIdentityCard.tsx',
    'src/ui/components/slack/ChannelPickStep.tsx',
    'src/ui/components/slack/IssueRow.tsx',
    'src/ui/components/slack/PermissionsUpgradeView.tsx',
    'src/ui/components/slack/RulesFields.tsx',
    'src/ui/components/slack/SlackChannelPanel.tsx',
    'src/ui/components/slack/useSlackChannelController.ts',
    'test/slice-d-ui-fixes.test.mjs',
  ];

  const tokenRegex = /(xoxb|xapp|xoxe-1)-[0-9]{6,}/;
  const forbiddenDownloadKey = 'download' + 'Url';

  for (const rel of sliceDFiles) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.equal(content.includes('\u00b7'), false, `${rel} must not contain U+00B7`);
    assert.equal(tokenRegex.test(content), false, `${rel} must not contain token literals`);
    assert.equal(
      content.includes(forbiddenDownloadKey),
      false,
      `${rel} must not reference ${forbiddenDownloadKey}`
    );
    if (rel.startsWith('src/ui/components/')) {
      assert.equal(
        content.includes('navigator.clipboard'),
        false,
        `${rel} must reuse copyTextToClipboard instead of direct navigator.clipboard`
      );
      assert.equal(
        content.includes('function copyTextToClipboard'),
        false,
        `${rel} must not re-implement copyTextToClipboard`
      );
    }
  }

  const distHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'dist', 'app.html'), 'utf8');
  assert.equal(distHtml.includes('\u00b7'), false, 'dist/app.html must not contain U+00B7');
});

test('Issue #156: ChannelMessagesView converges 3-layer toolbar into 2 layers with single-row flex-nowrap icon header and full-width search bar', async () => {
  const env = makeTempEnv('gtd-issue156-toolbar-');
  const mockEnv = setupMockEnvironment();
  try {
    const ui = await loadSliceDUiHarness(env.dir);
    const subA = makeSub({
      id: 'sub:acme__app:control',
      unit: 'Control',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_CTRL',
        channelName: 'ctrl-app-very-long-channel-name',
        triggerMode: 'mention',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 4,
      },
    });
    const subB = makeSub({
      id: 'sub:acme__app:ops',
      unit: 'Ops',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_OPS',
        channelName: 'ops-app',
        triggerMode: 'mention',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 4,
      },
    });
    const acct = makeAccount({
      workspaceId: 'T_156',
      accountName: 'AlphaBot',
      botId: 'B_156',
      scopes: ['channels:read', 'channels:history', 'chat:write', 'files:read', 'files:write'],
    });

    let resolveManualRefresh = null;
    let backClicks = 0;
    const openedUrls = [];
    const settingsCalls = [];

    const baseProps = {
      repo: 'acme/app',
      subscriptions: [subA],
      controlSubscriptionId: subA.id,
      channelAccounts: [acct],
      channelAccountAvatars: {},
      channelScopeGaps: {},
      inboxItems: [],
      tasks: [],
      active: true,
      onBack: () => {
        backClicks += 1;
      },
      onOpenExternalUrl: async (url) => {
        openedUrls.push(url);
        return true;
      },
      callUiTool: async (_name, args) => {
        if (args.refresh) {
          return await new Promise((resolve) => {
            resolveManualRefresh = () => resolve({ messages: [], knownUsers: [] });
          });
        }
        return { messages: [], knownUsers: [] };
      },
      onOpenTask: () => {},
      onOpenChannelSettings: (sid, focus) => settingsCalls.push({ sid, focus }),
      onStateUpdated: () => {},
    };

    const mounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelMessagesView, props)),
      baseProps
    );
    await mounted.flushAsync();

    // 1. 3-layer toolbar converged into 2 layers: single-row flex-nowrap header + full-width search bar
    const header = mounted.findAll(
      (el) => el.tag === 'header' && el.props?.['data-slot'] === 'channel-messages-header'
    )[0];
    assert.ok(header, 'Expected single-row channel-messages-header');
    assert.ok(
      String(header.props?.className || '').includes('flex-nowrap'),
      'Header must enforce flex-nowrap'
    );
    assert.equal(
      String(header.props?.className || '').includes('flex-wrap'),
      false,
      'Header must not use flex-wrap'
    );

    const searchRow = mounted.findAll(
      (el) => el.props?.['data-slot'] === 'channel-messages-search'
    )[0];
    assert.ok(searchRow, 'Expected dedicated search bar row');
    assert.equal(
      mounted.findAll((el) => el.tag === 'button', searchRow).length,
      0,
      'Search bar row must not contain refresh or other buttons'
    );

    // 2. No bulky text buttons (在 Slack 打开 / 返回看板 / 刷新) in rendered buttons
    const allButtons = mounted.findAll((el) => el.tag === 'button');
    assert.equal(
      allButtons.some((b) => mounted.textOf(b).includes('在 Slack 打开')),
      false,
      'Must not render 在 Slack 打开 text button'
    );
    assert.equal(
      allButtons.some((b) => mounted.textOf(b).includes('返回看板')),
      false,
      'Must not render 返回看板 text button'
    );
    assert.equal(
      allButtons.some((b) => mounted.textOf(b).trim() === '刷新'),
      false,
      'Must not render standalone 刷新 text button'
    );

    // 3. Single-row header icon buttons with complete aria-labels and interactions
    const backBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '返回看板',
      header
    )[0];
    const extBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '在 Slack 中打开此频道',
      header
    )[0];
    const refreshBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '从 Slack 同步最新消息',
      header
    )[0];
    const settingsBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === 'Slack 渠道设置',
      header
    )[0];
    assert.ok(backBtn && extBtn && refreshBtn && settingsBtn, 'All 4 header icon buttons must exist with aria-labels');
    assert.ok(
      !backBtn.props?.autoFocus,
      'Back icon button inside TooltipTrigger must not set autoFocus (prevents tooltip popup on mount)'
    );

    // Bot info moved into tooltip rather than standalone inline badge
    assert.ok(
      mounted.textOf(header).includes('#ctrl-app-very-long-channel-name'),
      'Single-channel header shows truncated #channel badge'
    );
    const headerBadges = mounted.findAll(
      (el) => el.tag === 'span' && mounted.textOf(el).includes('由 AlphaBot 发送'),
      header
    );
    assert.equal(headerBadges.length, 0, 'Header must not render standalone 由 Bot 发送 badge');
    const tooltipContents = mounted.findAll(
      (el) => el.props?.['data-stub-content'] === '1',
      header
    );
    assert.ok(
      tooltipContents.some((el) =>
        mounted.textOf(el).includes('#ctrl-app-very-long-channel-name | 由 AlphaBot 发送 (Bot: B_156)')
      ),
      'Single-channel TooltipContent must include full channel name and Bot identity'
    );

    mounted.clickElement(backBtn);
    assert.equal(backClicks, 1);
    mounted.clickElement(extBtn);
    assert.deepEqual(openedUrls, ['https://slack.com/app_redirect?channel=C_CTRL&team=T_156']);
    mounted.clickElement(settingsBtn);
    assert.deepEqual(settingsCalls, [{ sid: subA.id, focus: '' }]);

    // 4. Refreshing state disables refresh button and spins RefreshCw icon
    mounted.clickElement(refreshBtn);
    const spinningBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '从 Slack 同步最新消息',
      header
    )[0];
    assert.equal(spinningBtn.props?.disabled, true, 'Refresh button must be disabled while refreshing');
    const refreshSvgs = mounted.findAll((el) => el.tag === 'svg', spinningBtn);
    assert.ok(
      refreshSvgs.some((svg) => String(svg.props?.className || '').includes('animate-spin')),
      'Refresh icon must spin while refreshing'
    );
    resolveManualRefresh?.();
    await mounted.flushAsync();
    const settledRefreshBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '从 Slack 同步最新消息'
    )[0];
    assert.equal(settledRefreshBtn.props?.disabled, false);

    // 5. Omitting onBack still renders single-row header and right-side icon buttons cleanly
    mounted.update({
      ...baseProps,
      onBack: undefined,
    });
    await mounted.flushAsync();
    const standaloneHeader = mounted.findAll(
      (el) => el.tag === 'header' && el.props?.['data-slot'] === 'channel-messages-header'
    )[0];
    assert.ok(standaloneHeader, 'Standalone mode without onBack must still render header');
    assert.equal(
      mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '返回看板', standaloneHeader).length,
      0
    );
    assert.equal(
      mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '从 Slack 同步最新消息', standaloneHeader).length,
      1
    );
    assert.equal(
      mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === 'Slack 渠道设置', standaloneHeader).length,
      1
    );

    // 6. Multi-channel subscriptions render compact Select switcher inside single-row header
    mounted.update({
      ...baseProps,
      subscriptions: [subA, subB],
    });
    await mounted.flushAsync();
    const multiHeader = mounted.findAll(
      (el) => el.tag === 'header' && el.props?.['data-slot'] === 'channel-messages-header'
    )[0];
    const switcher = mounted.findAll(
      (el) => el.props?.['aria-label'] === '切换订阅频道',
      multiHeader
    )[0];
    assert.ok(switcher, 'Multi-channel mode must keep compact Select channel switcher');
    assert.ok(
      String(switcher.props?.title || '').includes('由 AlphaBot 发送'),
      'Multi-channel switcher retains Bot identity tooltip'
    );

    mounted.unmount();
  } finally {
    mockEnv.restore();
    env.cleanup();
  }
});
