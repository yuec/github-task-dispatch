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

if (typeof globalThis.requestAnimationFrame !== 'function') {
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
}

function makeTempDir(prefix = 'gtd-m5-ui-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

const BaseRoot = ({ open, onOpenChange, value, defaultValue, onValueChange, decorative: _dec, children, ...rest }) => {
  if (open === false) return null;
  const content = typeof children === 'function' ? children() : children;
  return React.createElement(
    DialogValueCtx.Provider,
    { value: { onOpenChange: onOpenChange || (() => {}), open: open !== false, value: value ?? defaultValue, onValueChange } },
    React.createElement('div', { 'data-stub-root': '1', ...(value !== undefined ? { 'data-value': value } : {}), ...rest }, content)
  );
};
const TriggeredRoot = ({ open, onOpenChange, value, defaultValue, onValueChange, children, ...rest }) => {
  const content = typeof children === 'function' ? children() : children;
  return React.createElement(
    DialogValueCtx.Provider,
    { value: { onOpenChange: onOpenChange || (() => {}), open: open !== false, value: value ?? defaultValue, onValueChange } },
    React.createElement('div', { 'data-stub-root': '1', ...(value !== undefined ? { 'data-value': value } : {}), ...rest }, content)
  );
};
const SwitchRoot = React.forwardRef(({ checked, defaultChecked, onCheckedChange, disabled, children, ...rest }, ref) => {
  const isChecked = Boolean(checked ?? defaultChecked);
  return React.createElement(
    'button',
    {
      type: 'button',
      role: 'switch',
      'aria-checked': isChecked,
      disabled,
      onClick: () => !disabled && onCheckedChange?.(!isChecked),
      ...rest,
      ref,
    },
    children
  );
});
export const Provider = ({ children }) => React.createElement(React.Fragment, null, children);
export const Portal = ({ children }) => React.createElement(React.Fragment, null, children);
export const Overlay = makeEl('div', { 'data-stub-overlay': '1' });
export const Content = React.forwardRef(({ children, onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown, onPointerDownOutside, onInteractOutside, sideOffset, align, side, position, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  if (ctx.open === false) return null;
  return React.createElement('div', { 'data-stub-content': '1', ...props, ref }, children);
});
export const Trigger = makeEl('button', { type: 'button', 'data-stub-trigger': '1' });
export const Close = makeEl('button', { type: 'button', 'data-stub-close': '1' });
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
      build.onLoad({ filter: /.*/, namespace: 'radix-inline-stub' }, (args) => {
        if (args.path === '@radix-ui/react-switch') {
          return {
            contents: `${inlineStubModule}\nexport { SwitchRoot as Root };`,
            loader: 'js',
          };
        }
        if (
          args.path === '@radix-ui/react-popover' ||
          args.path === '@radix-ui/react-tooltip' ||
          args.path === '@radix-ui/react-alert-dialog'
        ) {
          return {
            contents: `${inlineStubModule}\nexport { TriggeredRoot as Root };`,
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

async function loadM5UiHarness(tempDir) {
  const reactShimPath = path.join(tempDir, 'react-shim.mjs');
  const entryPath = path.join(tempDir, 'm5-entry.ts');
  const outPath = path.join(tempDir, 'm5-bundle.mjs');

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
  if (children.length === 1) {
    finalProps.children = children[0];
  } else if (children.length > 1) {
    finalProps.children = children;
  }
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
  const mountState = c.mountState;
  const idx = c.hookIdx++;
  if (idx >= c.hooks.length) {
    c.hooks[idx] = typeof initial === 'function' ? initial() : initial;
  }
  const setState = (updater) => {
    const prev = c.hooks[idx];
    const next = typeof updater === 'function' ? updater(prev) : updater;
    if (!Object.is(prev, next)) {
      c.hooks[idx] = next;
      if (mountState) mountState.dirty = true;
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

export const __mountedApis = [];

export function __unmountAll() {
  while (__mountedApis.length > 0) {
    const api = __mountedApis.pop();
    try { api.unmount(); } catch {}
  }
}

export function __mount(Component, initialProps = {}) {
  const instances = new Map();
  let seenKeys = new Set();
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
      seenKeys.add(key);
      let inst = instances.get(key);
      if (!inst || inst.type !== node.type) {
        if (inst) {
          for (const h of inst.hooks) {
            if (h && typeof h.cleanup === 'function') {
              try { h.cleanup(); } catch {}
            }
          }
        }
        inst = { type: node.type, hooks: [], hookIdx: 0, mountState: state };
        instances.set(key, inst);
      }
      inst.mountState = state;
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
    while ((state.pendingEffects.length > 0 || state.dirty) && rounds < 12) {
      rounds++;
      if (state.dirty && state.pendingEffects.length === 0) {
        renderNow();
        continue;
      }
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
    seenKeys = new Set();
    tree = renderNode(createElement(Component, currentProps), 'root', null);
    for (const [k, inst] of instances.entries()) {
      if (!seenKeys.has(k)) {
        for (const h of inst.hooks) {
          if (h && typeof h.cleanup === 'function') {
            try { h.cleanup(); } catch {}
          }
        }
        instances.delete(k);
      }
    }
  }

  function sync() {
    flushEffects();
    if (state.dirty) {
      renderNow();
      flushEffects();
    }
  }

  function update(nextProps) {
    currentProps = nextProps;
    renderNow();
    sync();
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
    sync();
    return { stopped };
  }

  function changeValue(el, value) {
    el.props?.onChange?.({ target: { value }, currentTarget: { value }, preventDefault() {} });
    sync();
  }

  function blurElement(el) {
    el.props?.onBlur?.({ target: { value: el.props?.value }, preventDefault() {} });
    sync();
  }

  async function settle(ms = 10) {
    await new Promise((r) => setTimeout(r, ms));
    if (state.dirty || state.pendingEffects.length > 0) {
      renderNow();
      sync();
    }
  }

  renderNow();
  sync();

  const api = {
    get tree() { return tree; },
    renderNow,
    flushEffects,
    sync,
    settle,
    update,
    findAll,
    textOf,
    clickElement,
    changeValue,
    blurElement,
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
  __mountedApis.push(api);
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
  lastApp: null,
  toolHandler: async () => ({ content: [{ type: 'text', text: '{}' }] }),
};
export class App {
  constructor() {
    this.ontoolresult = null;
    this.onhostcontextchanged = null;
    this.onerror = null;
    __mockAppControl.lastApp = this;
  }
  async connect() {}
  getHostContext() { return undefined; }
  async callServerTool(req) { return __mockAppControl.toolHandler(req); }
  async openLink() { return { isError: false }; }
}
export function applyDocumentTheme() {}
export function applyHostFonts() {}
export function applyHostStyleVariables() {}
`;

  fs.writeFileSync(
    entryPath,
    `
export { __mount, __unmountAll, createElement } from 'react';
export { __mockAppControl } from '@modelcontextprotocol/ext-apps';
export { ToastProvider } from '@/components/ui/toaster';
export { TooltipProvider } from '@/components/ui/tooltip';
export { SlackChannelPanel } from '@/components/slack/SlackChannelPanel';
export { BotConnectStep } from '@/components/slack/BotConnectStep';
export { ChannelPickStep } from '@/components/slack/ChannelPickStep';
export { RulesFields } from '@/components/slack/RulesFields';
export { AdvancedSettings } from '@/components/slack/AdvancedSettings';
export { IssueRow, ScopeFixControls } from '@/components/slack/IssueRow';
export { PermissionsUpgradeView } from '@/components/slack/PermissionsUpgradeView';
export { useSlackChannelController } from '@/components/slack/useSlackChannelController';
export { ChannelMessagesView } from '@/components/ChannelMessagesView';
export { ChannelMessageRow, ChannelComposer, ChannelThreadSheet } from '@/components/ChannelMessageShared';
export { getControlChannelHealth } from '@/lib/status';
export { App } from '@/App';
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

function makeAccount(id, overrides = {}) {
  return {
    id,
    provider: 'slack',
    label: `Workspace / ${overrides.accountName || 'Control'}`,
    appId: overrides.appId ?? 'A_CTRL_1',
    workspaceId: 'T_1',
    workspaceName: 'Acme',
    accountId: `U_${id}`,
    botId: `B_${id}`,
    accountName: overrides.accountName || 'Control',
    scopes:
      overrides.scopes !== undefined
        ? overrides.scopes
        : ['channels:read', 'channels:history', 'groups:read', 'groups:write', 'chat:write', 'files:read', 'files:write'],
    tokenMask: 'xoxb-***1111',
    transportMode: overrides.transportMode || 'polling',
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeSub(id, overrides = {}) {
  return {
    id,
    repo: overrides.repo || 'acme/app',
    name: overrides.name || 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-1',
    maxConcurrent: 1,
    model: 'inherit',
    fallbackModels: [],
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
      respectLeases: false,
      bestOf2Enabled: false,
      bestOf2Slots: [],
    },
    poolMembers: [],
    humanChannel: overrides.humanChannel,
  };
}

const SLACK_PROVIDER_META = {
  id: 'slack',
  name: 'Slack',
  status: 'ready',
  description: 'Slack',
  capabilities: {
    inbound: true,
    outbound: true,
    threads: true,
    mentions: true,
    channelDiscovery: true,
    attachments: true,
  },
  credentialFields: [{ key: 'botToken', label: 'Bot Token', type: 'password', required: true }],
  onboarding: {
    appFactorySupported: true,
    configTokensUrl: 'https://api.slack.com/apps',
    createAppLabel: 'Create',
    createAppUrl: 'https://api.slack.com/apps',
    requiredBotScopes: ['channels:read', 'groups:write', 'chat:write'],
    steps: [],
  },
};

function mountController(ui, initialProps) {
  let latestCtl = null;
  function Wrapper(props) {
    latestCtl = ui.useSlackChannelController(props);
    return null;
  }
  const mounted = ui.__mount(Wrapper, initialProps);
  return {
    mounted,
    get ctl() {
      return latestCtl;
    },
  };
}

function wrapProviders(ui, node) {
  return ui.createElement(
    ui.ToastProvider,
    null,
    ui.createElement(ui.TooltipProvider, null, node)
  );
}

test('M5.1 (P0-2 & P1-1): handleCreateSlackBotApp & handleUpgradeScopes clear factoryTokenInput on duplicate/refreshTokenSaved, pass subscriptionId, and handle create_error/manual_install', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const calls = [];
    const stateUpdates = [];
    const sub = makeSub('sub:acme__app:control');

    const { mounted } = mountController(ui, {
      subscription: sub,
      providers: [SLACK_PROVIDER_META],
      accounts: [],
      appFactory: { configured: false, hasRefreshToken: false, refreshTokenMask: '', tokenMask: '', teamId: '', userId: '', expiresAt: 0, oauthRedirectUri: '', authError: null, updatedAt: 0 },
      callUiTool: async (name, args) => {
        calls.push({ name, args });
        if (name === 'ui_channel_create_slack_app') {
          if (args.botName === 'DupBot') {
            return {
              duplicate: true,
              refreshTokenSaved: true,
              existingAccount: makeAccount('acct-dup', { accountName: 'DupBot' }),
              state: { channelAppFactory: { slack: { configured: true, authError: null } } },
            };
          }
          if (args.botName === 'FailCreate') {
            return {
              duplicate: false,
              mode: 'create_error',
              refreshTokenSaved: true,
              errorMessage: 'invalid_manifest',
              state: { channelAppFactory: { slack: { configured: true, authError: null } } },
            };
          }
          return {
            duplicate: false,
            mode: 'manual_install',
            appId: 'A_MANUAL_1',
            botName: args.botName,
            installPageUrl: 'https://api.slack.com/apps/A_MANUAL_1/oauth',
            oauthError: 'EADDRINUSE',
            refreshTokenSaved: true,
            state: { channelAppFactory: { slack: { configured: true, authError: null } } },
          };
        }
        if (name === 'ui_channel_upgrade_slack_scopes') {
          return {
            mode: 'manual_install',
            appId: 'A_UPG_1',
            installPageUrl: 'https://api.slack.com/apps/A_UPG_1/oauth',
            addedScopes: ['files:read'],
            oauthError: 'port_busy',
            refreshTokenSaved: true,
            state: { channelAppFactory: { slack: { configured: true, authError: null } } },
          };
        }
        return {};
      },
      onStateUpdated: (s) => stateUpdates.push(s),
      onClose: () => {},
      onSaved: () => {},
    });

    // Helper getter via wrapper re-access isn't needed if we re-read via render
    let ctlRef = null;
    function Probe(props) {
      ctlRef = ui.useSlackChannelController(props);
      return null;
    }
    mounted.unmount();
    const probeMounted = ui.__mount(Probe, {
      subscription: sub,
      providers: [SLACK_PROVIDER_META],
      accounts: [makeAccount('acct-1')],
      appFactory: { configured: false, hasRefreshToken: false, refreshTokenMask: '', tokenMask: '', teamId: '', userId: '', expiresAt: 0, oauthRedirectUri: '', authError: null, updatedAt: 0 },
      callUiTool: async (name, args) => {
        calls.push({ name, args });
        if (name === 'ui_channel_create_slack_app') {
          if (args.botName === 'DupBot') {
            return {
              duplicate: true,
              refreshTokenSaved: true,
              existingAccount: makeAccount('acct-dup', { accountName: 'DupBot' }),
              state: { channelAppFactory: { slack: { configured: true, authError: null } } },
            };
          }
          if (args.botName === 'FailCreate') {
            return {
              duplicate: false,
              mode: 'create_error',
              refreshTokenSaved: true,
              errorMessage: 'invalid_manifest',
              state: { channelAppFactory: { slack: { configured: true, authError: null } } },
            };
          }
          return {
            duplicate: false,
            mode: 'manual_install',
            appId: 'A_MANUAL_1',
            botName: args.botName,
            installPageUrl: 'https://api.slack.com/apps/A_MANUAL_1/oauth',
            oauthError: 'EADDRINUSE',
            refreshTokenSaved: true,
            state: { channelAppFactory: { slack: { configured: true, authError: null } } },
          };
        }
        if (name === 'ui_channel_upgrade_slack_scopes') {
          return {
            mode: 'manual_install',
            appId: 'A_UPG_1',
            installPageUrl: 'https://api.slack.com/apps/A_UPG_1/oauth',
            addedScopes: ['files:read'],
            oauthError: 'port_busy',
            refreshTokenSaved: true,
            state: { channelAppFactory: { slack: { configured: true, authError: null } } },
          };
        }
        return { channels: [] };
      },
      onStateUpdated: (s) => stateUpdates.push(s),
      onClose: () => {},
      onSaved: () => {},
    });

    // 1. Duplicate branch clears factoryTokenInput & editingFactoryToken
    ctlRef.setBotNameInput('DupBot');
    ctlRef.setFactoryTokenInput('xoxe-1-single-use-a');
    ctlRef.setEditingFactoryToken(true);
    probeMounted.sync();
    await ctlRef.handleCreateSlackBotApp(false);
    probeMounted.sync();
    assert.equal(ctlRef.factoryTokenInput, '');
    assert.equal(ctlRef.editingFactoryToken, false);
    assert.ok(ctlRef.duplicateBotAccount);
    assert.equal(calls.find((c) => c.name === 'ui_channel_create_slack_app').args.subscriptionId, sub.id);

    // 2. create_error branch clears token, updates state, and surfaces errorMessage
    ctlRef.setBotNameInput('FailCreate');
    ctlRef.setFactoryTokenInput('xoxe-1-single-use-b');
    ctlRef.setEditingFactoryToken(true);
    probeMounted.sync();
    await ctlRef.handleCreateSlackBotApp(false);
    probeMounted.sync();
    assert.equal(ctlRef.factoryTokenInput, '');
    assert.equal(ctlRef.editingFactoryToken, false);
    assert.match(ctlRef.errors.bot, /invalid_manifest/);
    assert.ok(stateUpdates.length >= 2);

    // 3. manual_install fallback renders createdManualApp & records oauthError
    ctlRef.setBotNameInput('ManBot');
    probeMounted.sync();
    await ctlRef.handleCreateSlackBotApp(false);
    probeMounted.sync();
    assert.equal(ctlRef.createdManualApp?.appId, 'A_MANUAL_1');
    assert.match(ctlRef.errors.bot, /EADDRINUSE/);

    // 4. handleUpgradeScopes passes subscriptionId & handles manual_install fallback
    ctlRef.setView('permissions');
    probeMounted.sync();
    await ctlRef.handleUpgradeScopes('xoxe-1-upg');
    probeMounted.sync();
    const upgCall = calls.find((c) => c.name === 'ui_channel_upgrade_slack_scopes');
    assert.equal(upgCall.args.subscriptionId, sub.id);
    assert.equal(ctlRef.upgradeManualApp?.appId, 'A_UPG_1');
    assert.match(ctlRef.errors.issue, /port_busy/);
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.2 (P1-4): OAuth polling and handleSaveManualAccount route errors/notices to channel during setupStep=1 and editing=channel', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const sub = makeSub('sub:acme__app:control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_1',
        channelName: 'ctrl-app',
        triggerMode: 'mention',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    const acct = makeAccount('acct-1', { scopes: ['channels:read', 'chat:write'] });

    let oauthTickStatus = {
      status: 'failed',
      error: 'oauth_cancelled_in_step1',
      existingAccountRecordId: 'acct-1',
      subscriptionId: sub.id,
    };

    const mounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: makeSub('sub:acme__app:control', {
          humanChannel: {
            enabled: false,
            provider: 'slack',
            accountId: 'acct-1',
            channelId: '',
            channelName: '',
            triggerMode: 'mention',
            triggerKeywords: [],
            notifyOnEscalation: true,
            maxAutomatedHops: 8,
          },
        }),
        providers: [SLACK_PROVIDER_META],
        accounts: [acct],
        focus: 'channel',
        initialOAuthStatus: {
          status: 'waiting',
          appId: 'A_CTRL_1',
          botName: 'Control',
          label: 'Control',
          socketMode: false,
          authorizeUrl: 'https://slack.com/oauth/authorize',
          redirectUri: 'https://example.com/cb',
          localCallbackUrl: '',
          port: 0,
          error: '',
          accountRecordId: '',
          existingAccountRecordId: 'acct-1',
          accountName: 'Control',
          workspaceName: 'Acme',
          expiresAt: Date.now() + 60_000,
          updatedAt: Date.now(),
          subscriptionId: sub.id,
        },
        callUiTool: async (name) => {
          if (name === 'ui_channel_list_targets') return { channels: [{ id: 'C_1', name: 'ctrl-app', kind: 'private_channel', isMember: true }] };
          if (name === 'ui_channel_oauth_status') return { oauthStatus: oauthTickStatus };
          if (name === 'ui_channel_save_account') throw new Error('bad_manual_token_in_channel');
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );

    // Wait >1500ms for OAuth poll tick while on setupStep === 1 (ChannelPickStep mounted)
    await mounted.settle(1650);
    assert.match(mounted.textOf(), /oauth_cancelled_in_step1/);

    // Now test manage mode with focus='channel' (editing === 'channel') + handleSaveManualAccount failure
    let ctlRef = null;
    const ctlMount = ui.__mount(
      (props) => {
        ctlRef = ui.useSlackChannelController(props);
        return null;
      },
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acct],
        focus: 'channel',
        callUiTool: async (name) => {
          if (name === 'ui_channel_list_targets') return { channels: [] };
          if (name === 'ui_channel_save_account') throw new Error('invalid_bot_token_channel_area');
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await ctlMount.settle(20);
    assert.equal(ctlRef.editing, 'channel');
    await ctlRef.handleSaveManualAccount({ accountRecordId: 'acct-1', botToken: 'xoxb-bad' });
    ctlMount.sync();
    assert.match(ctlRef.errors.channel, /invalid_bot_token_channel_area/);
    assert.equal(ctlRef.errors.bot, '');
    assert.equal(ctlRef.errors.issue, '');

    mounted.unmount();
    ctlMount.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.3 (P1-5): ChannelMessageRow renders 重试 on missingScope and ChannelMessagesView clears missingScope previews once files:read is granted', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const sub = makeSub('sub:acme__app:control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_1',
        channelName: 'ctrl-app',
        triggerMode: 'mention',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    let allowAttachment = false;
    let attachmentReadCalls = 0;

    const msgWithAttachments = {
      subscription_id: sub.id,
      provider: 'slack',
      channel_id: 'C_1',
      message_id: '1700.001',
      thread_id: '',
      sender_id: 'U_ALICE',
      sender_name: 'Alice',
      bot_id: '',
      is_bot: false,
      isSelfBot: false,
      direction: 'inbound',
      text: 'See files',
      created_at_ms: 1700001000,
      replyCount: 0,
      latestReplyAtMs: 0,
      linkedTask: null,
      inboxStatus: '',
      inboxId: null,
      inboxError: '',
      attachments: [
        { id: 'F_IMG', name: 'shot.png', mimeType: 'image/png', size: 128, isImage: true },
        { id: 'F_DOC', name: 'log.txt', mimeType: 'text/plain', size: 64, isImage: false },
      ],
    };

    // 1. ChannelMessageRow renders 重试 in both image & non-image missingScope branches
    const retryCalls = [];
    const rowMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelMessageRow, props)),
      {
        message: msgWithAttachments,
        previews: {
          [`${sub.id}::F_IMG`]: { fileId: 'F_IMG', loaded: true, missingScope: true, error: 'missing_scope' },
          [`${sub.id}::F_DOC`]: { fileId: 'F_DOC', loaded: true, missingScope: true, error: 'missing_scope' },
        },
        onLoadAttachment: (att, _m, refresh) => retryCalls.push({ id: att.id, refresh }),
        onPreviewImage: () => {},
        onOpenChannelSettings: () => {},
      }
    );
    const retryBtns = rowMounted.findAll(
      (el) => el.tag === 'button' && rowMounted.textOf(el).trim() === '重试'
    );
    assert.equal(retryBtns.length, 2);
    rowMounted.clickElement(retryBtns[0]);
    rowMounted.clickElement(retryBtns[1]);
    assert.deepEqual(retryCalls, [
      { id: 'F_IMG', refresh: true },
      { id: 'F_DOC', refresh: true },
    ]);
    rowMounted.unmount();

    // 2. ChannelMessagesView clears missingScope previews & reloads images once files:read gap clears
    const acctMissing = makeAccount('acct-1', { scopes: ['channels:read', 'chat:write'] });
    const acctGranted = makeAccount('acct-1', {
      scopes: ['channels:read', 'chat:write', 'files:read'],
    });
    const baseViewProps = {
      repo: 'acme/app',
      subscriptions: [sub],
      channelAccounts: [acctMissing],
      channelScopeGaps: {
        'acct-1': { missing: ['files:read'], uses: ['查看附件'] },
      },
      inboxItems: [],
      tasks: [],
      active: true,
      callUiTool: async (name, args) => {
        if (name === 'ui_channel_list_messages') {
          return {
            messages: [msgWithAttachments],
            knownUsers: [],
            channelId: 'C_1',
            channelName: 'ctrl-app',
            scopeGap: allowAttachment ? null : { missing: ['files:read'], uses: ['查看附件'] },
          };
        }
        if (name === 'ui_channel_read_attachment') {
          attachmentReadCalls += 1;
          if (!allowAttachment) {
            return { ok: false, missingScope: true, error: '缺少 files:read 权限' };
          }
          return {
            ok: true,
            name: 'shot.png',
            mimeType: 'image/png',
            size: 128,
            isImage: true,
            inlineImage: true,
            dataUrl: 'data:image/png;base64,AA==',
          };
        }
        return {};
      },
      onOpenTask: () => {},
      onOpenChannelSettings: () => {},
      onStateUpdated: () => {},
    };

    const viewMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelMessagesView, props)),
      baseViewProps
    );
    await viewMounted.settle(30);
    assert.equal(attachmentReadCalls, 1);
    assert.match(viewMounted.textOf(), /需要补充 files:read 权限/);

    // Upgrade scopes -> clear gap -> should automatically clear missingScope and re-fetch image!
    allowAttachment = true;
    viewMounted.update({
      ...baseViewProps,
      channelAccounts: [acctGranted],
      channelScopeGaps: {},
    });
    await viewMounted.settle(30);
    assert.equal(attachmentReadCalls, 2);
    assert.equal(viewMounted.textOf().includes('需要补充 files:read 权限'), false);
    viewMounted.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.4 (P1-6): unknown scopes (account.scopes=[]) shows 权限状态未知 warning badge and keeps ScopeFixControls visible', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const sub = makeSub('sub:acme__app:control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-empty-scopes',
        channelId: 'C_1',
        channelName: 'ctrl-app',
        triggerMode: 'mention',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    const acctEmptyScopes = makeAccount('acct-empty-scopes', { scopes: [] });

    const mounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acctEmptyScopes],
        channelScopeGaps: {},
        focus: 'permissions',
        callUiTool: async () => ({ channels: [] }),
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await mounted.settle(20);
    const text = mounted.textOf();
    assert.match(text, /权限状态未知/);
    assert.equal(text.includes('权限已齐全'), false);
    assert.match(text, /一键补[齐全]权限并前往授权/);
    mounted.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.5 (P1-7 & F44): Bot switch staging/rollback, isRecommendedEnabled strict check, invisible channel recovery, name_taken inline rename, setup guard, and IssueRow channel_not_found CTAs', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const acctA = makeAccount('acct-a', { accountName: 'OldControl' });
    const acctB = makeAccount('acct-b', { accountName: 'NewControl', appId: 'A_NEW_B' });
    const sub = makeSub('sub:acme__app:control', {
      repo: 'acme/app',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-a',
        channelId: 'C_OLD_PRIV',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });

    const configureCalls = [];
    const createTargetCalls = [];
    let botBHasOldChannel = false;
    let botBOldIsMember = false;
    let failConfigure = false;

    const dlgMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acctA, acctB],
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_targets') {
            if (args.accountId === 'acct-a') {
              return {
                channels: [
                  { id: 'C_OLD_PRIV', name: 'ctrl-app', kind: 'private_channel', isMember: true },
                ],
              };
            }
            return {
              channels: botBHasOldChannel
                ? [{ id: 'C_OLD_PRIV', name: 'ctrl-app', kind: 'private_channel', isMember: botBOldIsMember }]
                : [{ id: 'C_OTHER', name: 'general', kind: 'public_channel', isMember: true }],
            };
          }
          if (name === 'ui_channel_configure_control') {
            configureCalls.push(args);
            if (failConfigure) throw new Error('persist_failed');
            return {};
          }
          if (name === 'ui_channel_create_target') {
            createTargetCalls.push(args);
            if (!args.channelName) {
              return {
                ok: false,
                nameTaken: true,
                slackError: 'name_taken',
                channelName: 'ctrl-app',
                suggestedChannelName: 'ctrl-app-2',
                users: [],
              };
            }
            return {
              ok: true,
              created: true,
              channelId: 'G_NEW_2',
              channelName: args.channelName,
              kind: 'private_channel',
              isMember: true,
              inviteErrors: [{ userId: 'U_ERR', slackError: 'not_in_team' }],
            };
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await dlgMounted.settle(20);

    // Expand Row 1 (机器人) and click acct-b
    const botRowBtn = dlgMounted.findAll(
      (el) => dlgMounted.textOf(el).includes('机器人') && typeof el.props?.onClick === 'function'
    )[0];
    dlgMounted.clickElement(botRowBtn);
    const botBItem = dlgMounted.findAll(
      (el) => dlgMounted.textOf(el).includes('NewControl') && typeof el.props?.onClick === 'function'
    )[0];
    dlgMounted.clickElement(botBItem);
    await dlgMounted.settle(30);

    // 1. Must NOT have persisted (acct-b, C_OLD_PRIV), must auto-expand Row 2 with recovery card, and must NOT show green 已启用!
    assert.equal(configureCalls.length, 0);
    const stepText = dlgMounted.textOf();
    assert.match(stepText, /对当前 Bot 不可见/);
    assert.match(stepText, /复制 \/invite @NewControl 命令/);
    assert.match(stepText, /已邀请，刷新检查/);
    assert.equal(stepText.includes('已启用'), false);
    assert.match(stepText, /启用 #ctrl-app/);

    // 2. Click "启用 #ctrl-app" -> hits name_taken -> renders customName input pre-filled with ctrl-app-2
    const enablePrivBtn = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).includes('启用 #ctrl-app')
    )[0];
    dlgMounted.clickElement(enablePrivBtn);
    await dlgMounted.settle(20);
    assert.match(dlgMounted.textOf(), /已被工作区中不可见或已归档的频道占用/);
    const customInput = dlgMounted.findAll(
      (el) => el.tag === 'input' && el.props?.value === 'ctrl-app-2'
    )[0];
    assert.ok(customInput);
    dlgMounted.changeValue(customInput, 'ctrl-app-v2');
    const createAndBindBtn = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).includes('创建并绑定')
    )[0];
    dlgMounted.clickElement(createAndBindBtn);
    await dlgMounted.settle(20);
    assert.equal(createTargetCalls[1].channelName, 'ctrl-app-v2');
    assert.equal(configureCalls.length, 1);
    assert.equal(configureCalls[0].humanChannel.accountId, 'acct-b');
    assert.equal(configureCalls[0].humanChannel.channelId, 'G_NEW_2');
    // P1-2: inviteErrors warning surfaced
    assert.match(dlgMounted.textOf(), /自动邀请以下成员失败/);

    // 3. Test [已邀请，刷新检查] path & rollback on configure error
    const subForInvite = makeSub('sub:acme__app:control2', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-a',
        channelId: 'C_OLD_PRIV',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    let ctlRef = null;
    const ctlMount = ui.__mount(
      (props) => {
        ctlRef = ui.useSlackChannelController(props);
        return null;
      },
      {
        subscription: subForInvite,
        providers: [SLACK_PROVIDER_META],
        accounts: [acctA, acctB],
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_targets') {
            return {
              channels:
                args.accountId === 'acct-b' && botBHasOldChannel
                  ? [{ id: 'C_OLD_PRIV', name: 'ctrl-app', kind: 'private_channel', isMember: botBOldIsMember }]
                  : [],
            };
          }
          if (name === 'ui_channel_configure_control') {
            if (failConfigure) throw new Error('server_500');
            return {};
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await ctlMount.settle(20);
    await ctlRef.switchManageAccount('acct-b');
    ctlMount.sync();
    assert.equal(ctlRef.stagedAccountId, 'acct-b');
    assert.equal(ctlRef.editing, 'channel');

    // Now simulate user inviting NewControl in Slack, then clicking [已邀请，刷新检查]
    botBHasOldChannel = true;
    botBOldIsMember = true;
    failConfigure = true;
    await ctlRef.handleCheckInvisibleChannel();
    ctlMount.sync();
    // Apply failed -> rolled back channel/staged error surfaced
    assert.match(ctlRef.errors.general, /server_500/);

    // Retry when configure succeeds -> binds (acct-b, C_OLD_PRIV)
    failConfigure = false;
    await ctlRef.handleCheckInvisibleChannel();
    ctlMount.sync();
    assert.equal(ctlRef.stagedAccountId, '');

    // Also test rollback on switchManageAccount when channel IS already valid & member
    await ctlRef.switchManageAccount('acct-a');
    ctlMount.sync();
    failConfigure = true;
    await ctlRef.switchManageAccount('acct-b');
    ctlMount.sync();
    assert.equal(ctlRef.accountId, 'acct-a');
    ctlMount.unmount();

    // 4. setup Step 2 blocks 启用 when channelId is unverified stale channel
    const setupMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: makeSub('sub:acme__app:setup', {
          humanChannel: {
            enabled: false,
            provider: 'slack',
            accountId: 'acct-b',
            channelId: 'C_STALE_OLD',
            channelName: 'ctrl-app',
            triggerMode: 'all',
            triggerKeywords: [],
            notifyOnEscalation: true,
            maxAutomatedHops: 8,
          },
        }),
        providers: [SLACK_PROVIDER_META],
        accounts: [acctB],
        focus: 'channel',
        callUiTool: async () => ({ channels: [] }),
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await setupMounted.settle(20);
    const enableSetupBtn = setupMounted.findAll(
      (el) => el.tag === 'button' && setupMounted.textOf(el).trim() === '启用'
    )[0];
    assert.equal(enableSetupBtn.props.disabled, true);
    setupMounted.unmount();

    // 5. IssueRow connection with channel_not_found renders /invite + 切换 / 新建频道 + 重新测试
    let switchedToChannel = false;
    const issueRowMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.IssueRow, props)),
      {
        ctl: {
          topIssue: {
            kind: 'connection',
            text: '未找到目标 Slack 频道（可能已归档或 ID 有误）(channel_not_found)',
          },
          selectedAccount: acctB,
          showManualChannel: false,
          selectedTargetObj: null,
          effectiveChannelId: 'C_OLD_PRIV',
          effectiveScopeGap: null,
          joiningChannel: false,
          loadingTargets: false,
          testing: false,
          saving: false,
          copiedInvite: false,
          errors: { issue: '' },
          notice: null,
          handleCopyInvite: async () => {},
          handleJoinChannel: async () => {},
          handleTestSend: async () => {},
          setEditing: (row) => {
            if (row === 'channel') switchedToChannel = true;
          },
          setView: () => {},
        },
      }
    );
    const issueText = issueRowMounted.textOf();
    assert.match(issueText, /若刚更换或重建了 Bot，私有频道需在 Slack 内重新邀请该 Bot，或切换\/新建频道/);
    assert.match(issueText, /复制 \/invite @NewControl 命令/);
    assert.match(issueText, /切换 \/ 新建频道/);
    assert.match(issueText, /重新测试/);
    const switchBtn = issueRowMounted.findAll(
      (el) => el.tag === 'button' && issueRowMounted.textOf(el).includes('切换 / 新建频道')
    )[0];
    issueRowMounted.clickElement(switchBtn);
    assert.equal(switchedToChannel, true);
    issueRowMounted.unmount();
    dlgMounted.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.6 (P1-8): collapsing Row 1 mid-OAuth for new Bot does not hijack IssueRow and still binds new Bot on completion', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const acctOld = makeAccount('acct-old', { accountName: 'OldBot' });
    const acctNew = makeAccount('acct-new', { accountName: 'NewBot' });
    const sub = makeSub('sub:acme__app:control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-old',
        channelId: 'C_SHARED',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });

    const configureCalls = [];
    let pollStage = 'waiting';
    let ctlRef = null;

    const mounted = ui.__mount(
      (props) => {
        ctlRef = ui.useSlackChannelController(props);
        return null;
      },
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acctOld, acctNew],
        initialOAuthStatus: {
          status: 'waiting',
          appId: 'A_NEW',
          botName: 'NewBot',
          label: 'NewBot',
          socketMode: false,
          authorizeUrl: 'https://slack.com/oauth/new',
          redirectUri: 'https://example.com/cb',
          localCallbackUrl: '',
          port: 0,
          error: '',
          accountRecordId: '',
          existingAccountRecordId: '',
          accountName: '',
          workspaceName: '',
          expiresAt: Date.now() + 60_000,
          updatedAt: Date.now(),
          subscriptionId: sub.id,
        },
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_targets') {
            return {
              channels: [
                { id: 'C_SHARED', name: 'ctrl-app', kind: 'private_channel', isMember: true },
              ],
            };
          }
          if (name === 'ui_channel_oauth_status') {
            if (pollStage === 'succeeded') {
              return {
                oauthStatus: {
                  status: 'succeeded',
                  appId: 'A_NEW',
                  botName: 'NewBot',
                  label: 'NewBot',
                  socketMode: false,
                  authorizeUrl: '',
                  redirectUri: '',
                  localCallbackUrl: '',
                  port: 0,
                  error: '',
                  accountRecordId: 'acct-new',
                  existingAccountRecordId: '',
                  accountName: 'NewBot',
                  workspaceName: 'Acme',
                  expiresAt: Date.now() + 60_000,
                  updatedAt: Date.now(),
                  subscriptionId: sub.id,
                },
              };
            }
            return { oauthStatus: ctlRef.oauthStatus };
          }
          if (name === 'ui_channel_configure_control') {
            configureCalls.push(args);
            return {};
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );

    // Collapse Row 1 mid-OAuth (editing === null)
    ctlRef.setEditing(null);
    mounted.sync();
    // topIssue MUST remain null (IssueRow must NOT hijack new-Bot OAuth!)
    assert.equal(ctlRef.topIssue, null);

    // OAuth finishes -> even though editing === null, new Bot is bound!
    pollStage = 'succeeded';
    await mounted.settle(1650);
    assert.equal(configureCalls.length, 1);
    assert.equal(configureCalls[0].humanChannel.accountId, 'acct-new');
    mounted.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.7 (P1-9): applyConfig serializes queue, rolls back on error, RulesFields has 保存关键词, and 完成 flushes pending keywordsCsv', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const sub = makeSub('sub:acme__app:control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_1',
        channelName: 'ctrl-app',
        triggerMode: 'keyword',
        triggerKeywords: ['urgent'],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    const acct = makeAccount('acct-1');
    const savedPayloads = [];
    let closedCount = 0;
    let rejectNextSave = false;

    const dlgMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acct],
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_targets') {
            return { channels: [{ id: 'C_1', name: 'ctrl-app', kind: 'private_channel', isMember: true }] };
          }
          if (name === 'ui_channel_configure_control') {
            await new Promise((r) => setTimeout(r, 15));
            if (rejectNextSave) {
              throw new Error('save_conflict');
            }
            savedPayloads.push(args.humanChannel);
            return {};
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {
          closedCount += 1;
        },
        onSaved: () => {},
      }
    );
    await dlgMounted.settle(20);

    // Expand Row 3 (唤醒规则) -> renders 保存关键词 button
    const rulesRowBtn = dlgMounted.findAll(
      (el) => dlgMounted.textOf(el).includes('唤醒规则') && typeof el.props?.onClick === 'function'
    )[0];
    dlgMounted.clickElement(rulesRowBtn);
    assert.match(dlgMounted.textOf(), /保存关键词/);

    // Edit keywords and simultaneously toggle notifyOnEscalation Switch -> serialized!
    const kwInput = dlgMounted.findAll(
      (el) => el.tag === 'input' && el.props?.value === 'urgent'
    )[0];
    dlgMounted.changeValue(kwInput, 'urgent, blocker');
    const switchBtn = dlgMounted.findAll((el) => el.props?.role === 'switch')[0];
    dlgMounted.blurElement(kwInput);
    dlgMounted.clickElement(switchBtn);
    await dlgMounted.settle(60);

    assert.equal(savedPayloads.length, 2);
    assert.deepEqual(savedPayloads[1].triggerKeywords, ['urgent', 'blocker']);
    assert.equal(savedPayloads[1].notifyOnEscalation, false);

    // Type new keywords without clicking 保存关键词, then click 完成 while save fails -> stays open + rolls back!
    const kwInput2 = dlgMounted.findAll(
      (el) => el.tag === 'input' && typeof el.props?.value === 'string' && el.props.value.includes('urgent')
    )[0];
    dlgMounted.changeValue(kwInput2, 'urgent, blocker, deploy');
    rejectNextSave = true;
    const doneBtn = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).trim() === '完成'
    )[0];
    dlgMounted.clickElement(doneBtn);
    await dlgMounted.settle(40);
    assert.equal(closedCount, 0);
    assert.match(dlgMounted.textOf(), /save_conflict/);

    // Fix server error & click 完成 again -> succeeds & closes
    rejectNextSave = false;
    const kwInput3 = dlgMounted.findAll(
      (el) => el.tag === 'input' && typeof el.props?.value === 'string' && el.props.value.includes('urgent')
    )[0];
    dlgMounted.changeValue(kwInput3, 'urgent, deploy');
    dlgMounted.clickElement(doneBtn);
    await dlgMounted.settle(40);
    assert.equal(closedCount, 1);
    assert.deepEqual(savedPayloads[savedPayloads.length - 1].triggerKeywords, ['urgent', 'deploy']);

    dlgMounted.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.8 (P1-10): monotonic request-ID guards, ChannelThreadSheet reset, syncWarning preservation, keyed ChannelComposer, and orphaned activeThread cleanup', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const subA = makeSub('sub:a', {
      repo: 'acme/app',
      name: 'SubA',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_A',
        channelName: 'ctrl-a',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    const subB = makeSub('sub:b', {
      repo: 'acme/app',
      name: 'SubB',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_B',
        channelName: 'ctrl-b',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });

    const msgA = {
      subscription_id: 'sub:a',
      provider: 'slack',
      channel_id: 'C_A',
      message_id: '1700.1',
      thread_id: '',
      sender_id: 'U_1',
      sender_name: 'Alice',
      bot_id: '',
      is_bot: false,
      isSelfBot: false,
      direction: 'inbound',
      text: 'MSG_FROM_SUB_A',
      created_at_ms: 1700001000,
      replyCount: 1,
      latestReplyAtMs: 1700002000,
      linkedTask: null,
      inboxStatus: '',
      inboxId: null,
      inboxError: '',
      attachments: [],
    };
    const msgB = {
      ...msgA,
      subscription_id: 'sub:b',
      channel_id: 'C_B',
      message_id: '1700.2',
      text: 'MSG_FROM_SUB_B',
    };

    let resolveSlowA = null;
    let nextSyncWarning = '';
    const viewMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelMessagesView, props)),
      {
        repo: 'acme/app',
        subscriptions: [subA, subB],
        channelAccounts: [makeAccount('acct-1')],
        channelScopeGaps: {},
        inboxItems: [],
        tasks: [],
        active: true,
        callUiTool: async (_name, args) => {
          if (args.subscriptionId === 'sub:a' && !args.threadId) {
            return new Promise((resolve) => {
              resolveSlowA = () =>
                resolve({
                  messages: [msgA],
                  knownUsers: [],
                  channelId: 'C_A',
                  channelName: 'ctrl-a',
                  syncWarning: '',
                });
            });
          }
          if (args.subscriptionId === 'sub:b' && !args.threadId) {
            return {
              messages: [msgB],
              knownUsers: [],
              channelId: 'C_B',
              channelName: 'ctrl-b',
              syncWarning: args.refresh ? nextSyncWarning : '',
            };
          }
          return { messages: [], knownUsers: [] };
        },
        onOpenTask: () => {},
        onOpenChannelSettings: () => {},
        onStateUpdated: () => {},
      }
    );

    // Type draft in SubA composer, then switch to SubB while SubA request is still in-flight
    const taA = viewMounted.findAll((el) => el.tag === 'textarea')[0];
    viewMounted.changeValue(taA, 'unsent draft for A');
    const subSelectItemB = viewMounted.findAll(
      (el) => el.props?.['data-value'] === 'sub:b'
    )[0];
    viewMounted.clickElement(subSelectItemB);
    await viewMounted.settle(20);

    // Now resolve slow SubA response -> MUST be discarded by monotonic loadGenRef!
    resolveSlowA?.();
    await viewMounted.settle(20);
    assert.match(viewMounted.textOf(), /MSG_FROM_SUB_B/);
    assert.equal(viewMounted.textOf().includes('MSG_FROM_SUB_A'), false);

    // Keyed <ChannelComposer>: draft from SubA must NOT leak into SubB
    const taB = viewMounted.findAll((el) => el.tag === 'textarea')[0];
    assert.equal(taB.props.value, '');

    // Manual refresh warning must persist across background refresh=false poll!
    nextSyncWarning = 'slack_rate_limited';
    const refreshBtn = viewMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '从 Slack 同步最新消息'
    )[0];
    viewMounted.clickElement(refreshBtn);
    await viewMounted.settle(20);
    assert.match(viewMounted.textOf(), /slack_rate_limited/);

    // Wait >3s for background refresh=false poll -> warning must remain!
    await viewMounted.settle(3100);
    assert.match(viewMounted.textOf(), /slack_rate_limited/);

    // Test ChannelThreadSheet reset & monotonic threadGenRef
    let resolveSlowThread1 = null;
    const threadMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelThreadSheet, props)),
      {
        open: true,
        onOpenChange: () => {},
        subscriptionId: 'sub:a',
        channelId: 'C_A',
        channelName: 'ctrl-a',
        threadId: 'T_1',
        repo: 'acme/app',
        knownUsers: [],
        previews: {},
        onLoadAttachment: () => {},
        onPreviewImage: () => {},
        onEnsurePreviews: () => {},
        callUiTool: async (_name, args) => {
          if (args.threadId === 'T_1') {
            return new Promise((resolve) => {
              resolveSlowThread1 = () =>
                resolve({
                  messages: [{ ...msgA, message_id: 'T_1', text: 'THREAD_1_MSG' }],
                });
            });
          }
          return {
            messages: [{ ...msgB, message_id: 'T_2', text: 'THREAD_2_MSG' }],
          };
        },
      }
    );
    // Switch to T_2 while T_1 is slow
    threadMounted.update({
      open: true,
      onOpenChange: () => {},
      subscriptionId: 'sub:a',
      channelId: 'C_A',
      channelName: 'ctrl-a',
      threadId: 'T_2',
      repo: 'acme/app',
      knownUsers: [],
      previews: {},
      onLoadAttachment: () => {},
      onPreviewImage: () => {},
      onEnsurePreviews: () => {},
      callUiTool: async () => ({
        messages: [{ ...msgB, message_id: 'T_2', text: 'THREAD_2_MSG' }],
      }),
    });
    await threadMounted.settle(20);
    resolveSlowThread1?.();
    await threadMounted.settle(20);
    assert.match(threadMounted.textOf(), /THREAD_2_MSG/);
    assert.equal(threadMounted.textOf().includes('THREAD_1_MSG'), false);

    // Orphaned activeThread closes when channelSubs removes its subscription
    let consumed = false;
    const orphanView = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelMessagesView, props)),
      {
        repo: 'acme/app',
        subscriptions: [subA],
        channelAccounts: [makeAccount('acct-1')],
        channelScopeGaps: {},
        inboxItems: [],
        tasks: [],
        active: true,
        requestedThread: { subscriptionId: 'sub:missing', channelId: 'C_X', threadId: 'T_X' },
        onConsumeRequestedThread: () => {
          consumed = true;
        },
        callUiTool: async () => ({ messages: [msgA], knownUsers: [] }),
        onOpenTask: () => {},
        onOpenChannelSettings: () => {},
        onStateUpdated: () => {},
      }
    );
    await orphanView.settle(20);
    assert.equal(consumed, true);
    viewMounted.unmount();
    threadMounted.unmount();
    orphanView.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.9 (P2-1, P2-2, P2-5, P2-6, P2-7, P2-8): join missing_scope, OAuth subscriptionId filter, app_not_found manual appId="", permissions without channelId, AdvancedSettings authError, appendFiles break', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const sub1 = makeSub('sub:1', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: '',
        channelName: '',
        triggerMode: 'mention',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    const acct1 = makeAccount('acct-1', { appId: 'A_DEAD_OLD', transportMode: 'socket' });

    // P2-2 & P2-6: unrelated subscriptionId OAuth ignored; focus='permissions' opens permissions even when channelId === ''
    let ctlRef = null;
    const stateUpdates = [];
    const ctlMounted = ui.__mount(
      (props) => {
        ctlRef = ui.useSlackChannelController(props);
        return null;
      },
      {
        subscription: sub1,
        providers: [SLACK_PROVIDER_META],
        accounts: [acct1],
        focus: 'permissions',
        initialOAuthStatus: {
          status: 'waiting',
          appId: 'A_OTHER',
          botName: 'Other',
          label: 'Other',
          socketMode: false,
          authorizeUrl: 'https://slack.com/other',
          redirectUri: '',
          localCallbackUrl: '',
          port: 0,
          error: '',
          accountRecordId: '',
          accountName: '',
          workspaceName: '',
          expiresAt: Date.now() + 60_000,
          updatedAt: Date.now(),
          subscriptionId: 'sub:other',
        },
        callUiTool: async (name) => {
          if (name === 'ui_channel_join_target') {
            return {
              ok: false,
              slackError: 'missing_scope',
              needed: 'channels:join',
              error: '缺少 channels:join 权限',
            };
          }
          if (name === 'ui_channel_test_send') {
            return { ok: true, messageId: '1700.99', state: { updatedFromTestSend: true } };
          }
          if (name === 'ui_channel_list_targets') {
            return { channels: [] };
          }
          return {};
        },
        onStateUpdated: (s) => stateUpdates.push(s),
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await ctlMounted.settle(20);
    assert.equal(ctlRef.view, 'permissions');
    assert.equal(ctlRef.oauthStatus, null);

    // P2-1: handleJoinChannel structured missing_scope
    await ctlRef.selectChannel({ id: 'C_PUB', name: 'general', kind: 'public_channel' }, { fromManual: true });
    ctlMounted.sync();
    assert.equal(ctlRef.manualChannelConfirmed, true);
    await ctlRef.handleJoinChannel();
    ctlMounted.sync();
    assert.equal(ctlRef.joinTargetScopeMissing, 'channels:join');
    assert.ok(ctlRef.effectiveScopeGap?.missing?.includes('channels:join'));

    // P2-7: handleTestSend calls onStateUpdated
    await ctlRef.handleTestSend();
    ctlMounted.sync();
    assert.ok(stateUpdates.some((s) => s.updatedFromTestSend === true));

    // P2-5: PermissionsUpgradeView passes appId='' when entering manual fallback from app_not_found
    let manualAppSet = null;
    const permMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.PermissionsUpgradeView, props)),
      {
        ctl: {
          selectedAccount: acct1,
          accountId: acct1.id,
          accountAvatars: {},
          effectiveScopeGap: { missing: ['files:read'], uses: ['查看附件'] },
          liveHealth: null,
          upgradeFactoryReauth: null,
          appFactory: null,
          upgradeAppMissing: {
            appId: 'A_DEAD_OLD',
            installPageUrl: 'https://api.slack.com/apps/A_DEAD_OLD/oauth',
            addedScopes: ['files:read'],
            errorCode: 'app_not_found',
            errorMessage: 'app_not_found',
            refreshTokenSaved: false,
          },
          upgradeManualApp: null,
          oauthWaiting: false,
          notice: null,
          errors: { issue: '' },
          setUpgradeAppMissing: () => {},
          setUpgradeManualApp: (v) => {
            manualAppSet = v;
          },
          setUpgradeBotTokenInput: () => {},
        },
        onSwitchToManage: () => {},
      }
    );
    const manualFallbackBtn = permMounted.findAll(
      (el) => el.tag === 'button' && permMounted.textOf(el).includes('手动粘贴新 Bot Token')
    )[0];
    permMounted.clickElement(manualFallbackBtn);
    assert.equal(manualAppSet.appId, '');
    assert.equal(manualAppSet.fromAppNotFound, true);

    // P2-8: AdvancedSettings shows token editor when appFactory.authError is set
    const advMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.AdvancedSettings, props)),
      {
        ctl: {
          appFactory: { configured: true, authError: { code: 'token_revoked' }, refreshTokenMask: 'xoxe-***' },
          editingFactoryToken: false,
          factoryTokenInput: '',
          setFactoryTokenInput: () => {},
          setEditingFactoryToken: () => {},
          savingFactory: false,
          handleSaveAppFactory: async () => {},
          transportMode: 'polling',
          setTransportMode: () => {},
          saving: false,
          selectedAccount: acct1,
          applyTransport: async () => {},
          pollIntervalSecInput: '3',
          setPollIntervalSecInput: () => {},
          applyPollInterval: async () => {},
          factoryUriInput: '',
          setFactoryUriInput: () => {},
          handleSaveRedirectUri: async () => {},
          errors: { advanced: '' },
          notice: null,
        },
      }
    );
    assert.match(advMounted.textOf(), /验证并保存/);

    // P2-8: SlackChannelDialog Row 5 summary reads saved props (socket | 15s), not draft
    const subConfigured = makeSub('sub:cfg', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_1',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    const row5Dlg = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: subConfigured,
        providers: [SLACK_PROVIDER_META],
        accounts: [acct1],
        channelPollIntervalSec: 15,
        callUiTool: async () => ({ channels: [] }),
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await row5Dlg.settle(20);
    assert.match(row5Dlg.textOf(), /Socket \| 15s/);

    // P2-8: ChannelComposer.appendFiles uses break (preserves earlier valid files)
    const composerSrc = fs.readFileSync(
      path.join(PROJECT_ROOT, 'src/ui/components/channel/ChannelComposer.tsx'),
      'utf8'
    );
    assert.match(composerSrc, /if\s*\(totalSize\s*>\s*MAX_PANEL_BYTES\)\s*\{[\s\S]*?break;\s*\}/);

    ctlMounted.unmount();
    permMounted.unmount();
    advMounted.unmount();
    row5Dlg.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.11 (P1-9 & F44 Gate 2 fixes): selectChannel rolls back all channel/trigger fields on manage save failure and cancelling invite selection clears pendingInviteChannelName', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const acct = makeAccount('acct-1');
    const sub = makeSub('sub:acme__app:control', {
      repo: 'acme/app',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_OLD',
        channelName: 'ctrl-old',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });

    // 1. selectChannel in manage mode must NOT corrupt applyConfig rollback snapshot
    let ctlRef = null;
    const ctlMount = ui.__mount(
      (props) => {
        ctlRef = ui.useSlackChannelController(props);
        return null;
      },
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acct],
        callUiTool: async (name) => {
          if (name === 'ui_channel_list_targets') {
            return {
              channels: [
                { id: 'C_OLD', name: 'ctrl-old', kind: 'private_channel', isMember: true },
                { id: 'C_NEW', name: 'general', kind: 'public_channel', isMember: true },
              ],
            };
          }
          if (name === 'ui_channel_configure_control') {
            throw new Error('channel_save_failed');
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await ctlMount.settle(20);

    const ok = await ctlRef.selectChannel(
      { id: 'C_NEW', name: 'general', kind: 'public_channel' },
      { fromManual: true }
    );
    ctlMount.sync();
    assert.equal(ok, false);
    assert.equal(ctlRef.channelId, 'C_OLD');
    assert.equal(ctlRef.channelName, 'ctrl-old');
    assert.equal(ctlRef.manualChannelInput, 'C_OLD');
    assert.equal(ctlRef.manualChannelConfirmed, false);
    assert.equal(ctlRef.triggerMode, 'all');
    assert.match(ctlRef.errors.general, /channel_save_failed/);
    ctlMount.unmount();

    // 2. Cancelling invite selection after name_taken -> custom rename clears pendingInviteChannelName
    const createCalls = [];
    const dlgMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acct],
        focus: 'channel',
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_targets') {
            return { channels: [] };
          }
          if (name === 'ui_channel_create_target') {
            createCalls.push(args);
            if (!args.channelName) {
              return {
                ok: false,
                nameTaken: true,
                slackError: 'name_taken',
                channelName: 'ctrl-app',
                suggestedChannelName: 'ctrl-app-2',
                users: [{ user_id: 'U_ALICE', display_name: 'Alice' }],
              };
            }
            return {
              ok: false,
              needsInviteSelection: true,
              channelName: args.channelName,
              users: [{ user_id: 'U_ALICE', display_name: 'Alice' }],
            };
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await dlgMounted.settle(20);

    // Trigger name_taken -> customName 'ctrl-app-2' -> needsInviteSelection
    const enableBtn1 = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).includes('启用 #ctrl-app')
    )[0];
    dlgMounted.clickElement(enableBtn1);
    await dlgMounted.settle(20);

    const createBindBtn = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).includes('创建并绑定')
    )[0];
    dlgMounted.clickElement(createBindBtn);
    await dlgMounted.settle(20);
    assert.match(dlgMounted.textOf(), /#ctrl-app-2 - 选择邀请成员/);

    // Click 取消 inside invite selection panel -> clears pendingInviteChannelName
    const cancelInviteBtn = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).trim() === '取消'
    )[0];
    dlgMounted.clickElement(cancelInviteBtn);
    await dlgMounted.settle(10);
    assert.equal(dlgMounted.textOf().includes('选择邀请成员'), false);

    // Click "启用 #ctrl-app" again -> MUST NOT send channelName: 'ctrl-app-2'
    const enableBtn2 = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).includes('启用 #ctrl-app')
    )[0];
    dlgMounted.clickElement(enableBtn2);
    await dlgMounted.settle(20);
    assert.equal(createCalls.length, 3);
    assert.equal(createCalls[2].channelName, undefined);

    dlgMounted.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.12: SelectViewport uses min-h, empty targets disable Select and show /invite guidance, one-click autoSuffix shows fallback alert and unlocks setup 启用, loadTargets race cannot clobber created target, and existing suffixed private channel is reused directly', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const acct = makeAccount('acct-auto', { accountName: 'control' });
    const sub = makeSub('sub:acme__app:control', {
      repo: 'acme/app',
      humanChannel: {
        enabled: false,
        provider: '',
        accountId: '',
        channelId: '',
        channelName: '',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });

    // (a) + (b) Empty initial targets after advancing from Step 1 -> autoSuffix creation of ctrl-app-2
    const createCalls = [];
    const mounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acct],
        focus: 'channel',
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_targets') {
            return { channels: [] };
          }
          if (name === 'ui_channel_create_target') {
            createCalls.push(args);
            return {
              ok: true,
              created: true,
              reused: false,
              channelId: 'G_AUTO_2',
              channelName: 'ctrl-app-2',
              kind: 'private_channel',
              isMember: true,
              fallbackFromName: 'ctrl-app',
            };
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await mounted.settle(20);

    // Advance from Step 0 (bot already selected via fallback) to Step 1 (频道与规则)
    const nextStepBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '下一步'
    )[0];
    assert.ok(nextStepBtn, 'Expected 下一步 button on Step 0 when bot account exists');
    mounted.clickElement(nextStepBtn);
    await mounted.settle(20);

    // 1. Check SelectViewport uses min-h-[var(--radix-select-trigger-height)] instead of h-[...]
    const viewports = mounted.findAll(
      (el) =>
        typeof el.props?.className === 'string' &&
        el.props.className.includes('var(--radix-select-trigger-height)')
    );
    assert.ok(viewports.length > 0, 'Expected SelectViewport with radix-select-trigger-height class');
    for (const vp of viewports) {
      assert.match(vp.props.className, /min-h-\[var\(--radix-select-trigger-height\)\]/);
      assert.equal(/(?:^|\s)h-\[var\(--radix-select-trigger-height\)\]/.test(vp.props.className), false);
    }

    // 2. Empty targets disables Select root and surfaces /invite + 刷新频道列表 guidance
    const channelTrigger = mounted.findAll(
      (el) =>
        el.props?.['data-stub-trigger'] === '1' &&
        mounted.textOf(el).includes('暂无可见频道')
    )[0];
    assert.ok(channelTrigger, 'Expected empty-target placeholder on SelectTrigger');
    assert.equal(channelTrigger.parent?.props?.['data-stub-root'], '1');
    assert.equal(channelTrigger.parent?.props?.disabled, true);
    const initialText = mounted.textOf();
    assert.match(initialText, /当前 Bot 尚未加入任何频道/);
    assert.match(initialText, /复制 \/invite @control/);
    assert.match(initialText, /刷新频道列表/);

    const bottomEnableBefore = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '启用'
    )[0];
    assert.equal(bottomEnableBefore.props.disabled, true);

    // 3. Click "启用 #ctrl-app" -> autoSuffix creates #ctrl-app-2, shows fallback alert, and unlocks 启用
    const createPrivBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('启用 #ctrl-app')
    )[0];
    assert.ok(createPrivBtn);
    mounted.clickElement(createPrivBtn);
    await mounted.settle(20);

    assert.equal(createCalls.length, 1);
    assert.equal(createCalls[0].autoSuffixOnNameTaken, true);
    const afterCreateText = mounted.textOf();
    assert.match(afterCreateText, /已启用/);
    assert.match(afterCreateText, /原频道 #ctrl-app 已被占用，已自动创建新私有频道 #ctrl-app-2/);
    assert.match(afterCreateText, /复制 \/invite @control 命令/);

    const selectedTriggerAfter = mounted.findAll(
      (el) =>
        el.props?.['data-stub-trigger'] === '1' &&
        el.parent?.props?.['data-value'] === 'G_AUTO_2'
    )[0];
    assert.ok(selectedTriggerAfter, 'Expected Select root value to become G_AUTO_2');
    assert.equal(selectedTriggerAfter.parent?.props?.disabled, false);

    const bottomEnableAfter = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '启用'
    )[0];
    assert.equal(bottomEnableAfter.props.disabled, false);

    mounted.unmount();

    // (c) Verify in-flight slow loadTargets cannot overwrite newly created channel from handleCreatePrivateChannel
    let listReq = 0;
    let resolveSlowList = null;
    let ctlRef = null;
    const raceMount = ui.__mount(
      (props) => {
        ctlRef = ui.useSlackChannelController(props);
        return null;
      },
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acct],
        focus: 'channel',
        callUiTool: async (name) => {
          if (name === 'ui_channel_list_targets') {
            listReq += 1;
            if (listReq === 1) return { channels: [] };
            return new Promise((resolve) => {
              resolveSlowList = resolve;
            });
          }
          if (name === 'ui_channel_create_target') {
            return {
              ok: true,
              created: true,
              reused: false,
              channelId: 'G_RACE_2',
              channelName: 'ctrl-app-2',
              kind: 'private_channel',
              isMember: true,
              fallbackFromName: 'ctrl-app',
            };
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await raceMount.settle(20);
    const slowLoadPromise = ctlRef.loadTargets('acct-auto', { force: true });
    await raceMount.settle(5);
    await ctlRef.handleCreatePrivateChannel();
    raceMount.sync();
    resolveSlowList?.({ channels: [] });
    await slowLoadPromise;
    await raceMount.settle(20);
    assert.equal(ctlRef.targets.some((t) => t.id === 'G_RACE_2'), true);
    assert.equal(ctlRef.selectedTargetObj?.id, 'G_RACE_2');
    raceMount.unmount();

    // (d) When targets already contain joined private #ctrl-app-2, top card offers "启用 #ctrl-app-2" and selects directly without calling ui_channel_create_target
    let reusedCreateCalls = 0;
    const reuseMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acct],
        focus: 'channel',
        callUiTool: async (name) => {
          if (name === 'ui_channel_list_targets') {
            return {
              channels: [
                { id: 'G_EXIST_2', name: 'ctrl-app-2', kind: 'private_channel', isMember: true },
                { id: 'C_PUB', name: 'general', kind: 'public_channel', isMember: true },
              ],
            };
          }
          if (name === 'ui_channel_create_target') {
            reusedCreateCalls += 1;
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await reuseMounted.settle(20);

    const nextStepReuse = reuseMounted.findAll(
      (el) => el.tag === 'button' && reuseMounted.textOf(el).trim() === '下一步'
    )[0];
    reuseMounted.clickElement(nextStepReuse);
    await reuseMounted.settle(20);

    const reuseTopBtn = reuseMounted.findAll(
      (el) => el.tag === 'button' && reuseMounted.textOf(el).includes('启用 #ctrl-app-2')
    )[0];
    assert.ok(reuseTopBtn, 'Expected top button to promote already-joined #ctrl-app-2');
    reuseMounted.clickElement(reuseTopBtn);
    await reuseMounted.settle(20);

    assert.equal(reusedCreateCalls, 0);
    assert.match(reuseMounted.textOf(), /已启用/);
    const enableAfterSelect = reuseMounted.findAll(
      (el) => el.tag === 'button' && reuseMounted.textOf(el).trim() === '启用'
    )[0];
    assert.equal(enableAfterSelect.props.disabled, false);

    reuseMounted.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.10: static hygiene check (zero U+00B7 across M5 owned files and test)', () => {
  const files = [
    'src/ui/components/ChannelMessagesView.tsx',
    'src/ui/components/ChannelMessageShared.tsx',
    'src/ui/components/channel/formatters.ts',
    'src/ui/components/channel/ChannelMessageRow.tsx',
    'src/ui/components/channel/ChannelComposer.tsx',
    'src/ui/components/channel/ChannelThreadSheet.tsx',
    'src/ui/components/slack/types.ts',
    'src/ui/components/slack/useSlackChannelController.ts',
    'src/ui/components/slack/SlackChannelPanel.tsx',
    'src/ui/components/slack/BotConnectStep.tsx',
    'src/ui/components/slack/ChannelPickStep.tsx',
    'src/ui/components/slack/RulesFields.tsx',
    'src/ui/components/slack/AdvancedSettings.tsx',
    'src/ui/components/slack/IssueRow.tsx',
    'src/ui/components/slack/PermissionsUpgradeView.tsx',
    'test/m5-ui-slack-fixes.test.mjs',
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.equal(content.includes('\u00b7'), false, `${rel} must not contain U+00B7`);
  }
});

test('M5.13: IssueRow handles account_inactive, is_archived (without /invite), and factory_reauth with healthy test send + advanced navigation', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const acct = makeAccount('acct-1', { accountName: 'Control' });
    const editingCalls = [];
    let testSendCount = 0;

    const makeBaseCtl = (topIssue) => ({
      topIssue,
      selectedAccount: acct,
      selectedTargetObj: { id: 'C_1', name: 'ctrl-app', kind: 'private_channel', isMember: true },
      showManualChannel: false,
      effectiveChannelId: 'C_1',
      effectiveScopeGap: null,
      joiningChannel: false,
      loadingTargets: false,
      copiedInvite: false,
      testing: false,
      saving: false,
      errors: { issue: '' },
      notice: null,
      setEditing: (row) => editingCalls.push(row),
      setView: () => {},
      handleJoinChannel: async () => {},
      handleCopyInvite: async () => {},
      handleTestSend: async () => {
        testSendCount += 1;
      },
    });

    // 1. account_inactive -> 更换或新建 Bot -> setEditing('bot')
    const mounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.IssueRow, props)),
      { ctl: makeBaseCtl({ kind: 'connection', text: 'Slack error: account_inactive' }) }
    );
    assert.match(mounted.textOf(), /account_inactive/);
    const replaceBotBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('更换或新建 Bot')
    )[0];
    assert.ok(replaceBotBtn, 'Expected 更换或新建 Bot button on account_inactive');
    mounted.clickElement(replaceBotBtn);
    assert.deepEqual(editingCalls, ['bot']);

    // 2. is_archived -> 切换 / 新建频道 -> setEditing('channel'), without /invite button
    mounted.update({
      ctl: makeBaseCtl({ kind: 'connection', text: 'Slack error: is_archived' }),
    });
    const archivedText = mounted.textOf();
    assert.match(archivedText, /目标频道已在 Slack 中归档/);
    assert.equal(archivedText.includes('/invite'), false);
    const inviteBtns = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('/invite')
    );
    assert.equal(inviteBtns.length, 0);
    const switchChannelBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('切换 / 新建频道')
    )[0];
    assert.ok(switchChannelBtn, 'Expected 切换 / 新建频道 button on is_archived');
    mounted.clickElement(switchChannelBtn);
    assert.deepEqual(editingCalls, ['bot', 'channel']);

    // 3. factory_reauth -> shows 连接正常 + 发送测试 + 更新配置令牌 (setEditing('advanced'))
    mounted.update({
      ctl: makeBaseCtl({ kind: 'factory_reauth', text: 'token_revoked: Refresh Token invalid' }),
    });
    const reauthText = mounted.textOf();
    assert.match(reauthText, /连接正常/);
    assert.match(reauthText, /token_revoked: Refresh Token invalid/);

    const testBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '发送测试'
    )[0];
    assert.ok(testBtn, 'Expected 发送测试 button on factory_reauth');
    mounted.clickElement(testBtn);
    assert.equal(testSendCount, 1);

    const updateFactoryBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '更新配置令牌'
    )[0];
    assert.ok(updateFactoryBtn, 'Expected 更新配置令牌 button on factory_reauth');
    mounted.clickElement(updateFactoryBtn);
    assert.deepEqual(editingCalls, ['bot', 'channel', 'advanced']);

    mounted.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.14: useSlackChannelController handleSaveManualAccount preserves same-App socket, passes explicit appToken, and downgrades fromAppNotFound without appToken to polling', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const socketAcct = {
      ...makeAccount('acct-sock', { appId: 'A_OLD_SOCK', transportMode: 'socket' }),
      hasAppToken: true,
      appTokenMask: 'xapp-***111',
    };
    const sub = makeSub('sub:acme__app:control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-sock',
        channelId: 'C_1',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });

    const saveCalls = [];
    let nextSavedMode = 'socket';
    let nextSavedHasAppToken = true;
    let ctlRef = null;

    const mounted = ui.__mount(
      (props) => {
        ctlRef = ui.useSlackChannelController(props);
        return null;
      },
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [socketAcct],
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_targets') return { channels: [] };
          if (name === 'ui_channel_save_account') {
            saveCalls.push(args);
            return {
              account: {
                ...socketAcct,
                appId: args.appId,
                transportMode: nextSavedMode,
                hasAppToken: nextSavedHasAppToken,
              },
              verifyResult: { workspaceName: 'Acme', accountName: 'Control' },
            };
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await mounted.settle(20);

    // 1. Same-App reinstall preserves transportMode='socket' without sending empty appToken
    nextSavedMode = 'socket';
    nextSavedHasAppToken = true;
    const sameAppId = await ctlRef.handleSaveManualAccount({
      accountRecordId: 'acct-sock',
      appId: 'A_OLD_SOCK',
      botToken: 'xoxb-test-reinstall-a',
    });
    mounted.sync();
    assert.equal(sameAppId, 'acct-sock');
    assert.equal(saveCalls[0].transportMode, 'socket');
    assert.equal(saveCalls[0].appId, 'A_OLD_SOCK');
    assert.equal(saveCalls[0].credentials.botToken, 'xoxb-test-reinstall-a');
    assert.equal(Object.prototype.hasOwnProperty.call(saveCalls[0].credentials, 'appToken'), false);
    assert.equal(ctlRef.transportMode, 'socket');
    assert.equal((ctlRef.notice?.text || '').includes('已切换为 HTTP 轮询'), false);

    // 2. Explicit appToken uses transportMode='socket' and forwards appToken
    const explicitId = await ctlRef.handleSaveManualAccount({
      accountRecordId: 'acct-sock',
      appId: '',
      botToken: 'xoxb-test-explicit-b',
      appToken: 'xapp-test-explicit-b',
      fromAppNotFound: true,
    });
    mounted.sync();
    assert.equal(explicitId, 'acct-sock');
    assert.equal(saveCalls[1].transportMode, 'socket');
    assert.equal(saveCalls[1].appId, '');
    assert.equal(saveCalls[1].credentials.appToken, 'xapp-test-explicit-b');
    assert.equal(ctlRef.transportMode, 'socket');

    // 3. fromAppNotFound without appToken sends transportMode='polling' and credentials.appToken='', updates state, and emits downgrade notice
    nextSavedMode = 'polling';
    nextSavedHasAppToken = false;
    const downgradeId = await ctlRef.handleSaveManualAccount({
      accountRecordId: 'acct-sock',
      appId: '',
      botToken: 'xoxb-test-downgrade-c',
      appToken: '',
      fromAppNotFound: true,
    });
    mounted.sync();
    assert.equal(downgradeId, 'acct-sock');
    assert.equal(saveCalls[2].transportMode, 'polling');
    assert.equal(saveCalls[2].appId, '');
    assert.equal(Object.prototype.hasOwnProperty.call(saveCalls[2].credentials, 'appToken'), true);
    assert.equal(saveCalls[2].credentials.appToken, '');
    assert.equal(ctlRef.transportMode, 'polling');
    assert.match(ctlRef.notice?.text || '', /已切换为 HTTP 轮询/);

    mounted.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.15: PermissionsUpgradeView & ScopeFixControls handle app_not_found manualReason, socket xapp input, and single fallback button on invalid Refresh Token', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const socketAcct = {
      ...makeAccount('acct-sock', {
        appId: 'A_MISSING_1',
        transportMode: 'socket',
        scopes: ['channels:read'],
      }),
      hasAppToken: true,
    };
    const pollingAcct = makeAccount('acct-poll', {
      appId: 'A_MISSING_2',
      transportMode: 'polling',
      scopes: ['channels:read'],
    });
    const sub = makeSub('sub:acme__app:control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-sock',
        channelId: 'C_1',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });

    // 1. Real controller + PermissionsUpgradeView: app_not_found -> 手动粘贴新 Bot Token -> manualReason='app_not_found', socket xapp input
    let ctlRef = null;
    const saveAccountCalls = [];
    function PermWithController(props) {
      ctlRef = ui.useSlackChannelController(props);
      return wrapProviders(
        ui,
        ui.createElement(ui.PermissionsUpgradeView, {
          ctl: ctlRef,
          onSwitchToManage: () => {},
        })
      );
    }

    const permMounted = ui.__mount(PermWithController, {
      subscription: sub,
      providers: [SLACK_PROVIDER_META],
      accounts: [socketAcct],
      channelScopeGaps: { 'acct-sock': { missing: ['files:read'], uses: ['查看附件'] } },
      appFactory: {
        configured: true,
        hasRefreshToken: true,
        refreshTokenMask: 'xoxe-***',
        tokenMask: '',
        teamId: 'T_1',
        userId: 'U_1',
        expiresAt: 0,
        oauthRedirectUri: '',
        authError: null,
        updatedAt: 1000,
      },
      focus: 'permissions',
      callUiTool: async (name, args) => {
        if (name === 'ui_channel_list_targets') return { channels: [] };
        if (name === 'ui_channel_upgrade_slack_scopes') {
          return {
            mode: 'app_not_found',
            appId: 'A_MISSING_1',
            installPageUrl: 'https://api.slack.com/apps/A_MISSING_1/oauth',
            addedScopes: ['files:read'],
            errorCode: 'app_not_found',
            errorMessage: 'slack_app_not_found',
            refreshTokenSaved: false,
          };
        }
        if (name === 'ui_channel_save_account') {
          saveAccountCalls.push(args);
          return {
            account: { ...socketAcct, appId: args.appId, transportMode: args.transportMode },
            verifyResult: { workspaceName: 'Acme', accountName: 'Control' },
          };
        }
        return {};
      },
      onStateUpdated: () => {},
      onClose: () => {},
      onSaved: () => {},
    });
    await permMounted.settle(20);

    const upgradeBtn = permMounted.findAll(
      (el) => el.tag === 'button' && permMounted.textOf(el).includes('一键补齐权限并前往授权')
    )[0];
    assert.ok(upgradeBtn);
    permMounted.clickElement(upgradeBtn);
    await permMounted.settle(20);

    const manualPasteBtn = permMounted.findAll(
      (el) => el.tag === 'button' && permMounted.textOf(el).includes('手动粘贴新 Bot Token')
    )[0];
    assert.ok(manualPasteBtn, 'Expected 手动粘贴新 Bot Token button on app_not_found');
    permMounted.clickElement(manualPasteBtn);
    await permMounted.settle(10);

    assert.equal(ctlRef.upgradeManualApp?.manualReason, 'app_not_found');
    assert.equal(ctlRef.upgradeManualApp?.fromAppNotFound, true);
    assert.equal(ctlRef.upgradeManualApp?.appId, '');

    const manualText = permMounted.textOf();
    assert.match(manualText, /原 Slack App 已不存在/);
    assert.equal(manualText.includes('Config Refresh Token 已失效'), false);

    const xappInput = permMounted.findAll(
      (el) => el.tag === 'input' && String(el.props?.placeholder || '').includes('xapp-...')
    )[0];
    assert.ok(xappInput, 'Expected optional xapp-... input for socket account');
    const xoxbInput = permMounted.findAll(
      (el) => el.tag === 'input' && String(el.props?.placeholder || '').includes('xoxb-...')
    )[0];
    assert.ok(xoxbInput);

    permMounted.changeValue(xappInput, 'xapp-test-recovered');
    permMounted.changeValue(xoxbInput, 'xoxb-test-recovered');
    const updateBtn = permMounted.findAll(
      (el) => el.tag === 'button' && permMounted.textOf(el).trim() === '更新'
    )[0];
    permMounted.clickElement(updateBtn);
    await permMounted.settle(20);

    assert.equal(saveAccountCalls.length, 1);
    assert.equal(saveAccountCalls[0].appId, '');
    assert.equal(saveAccountCalls[0].transportMode, 'socket');
    assert.equal(saveAccountCalls[0].credentials.appToken, 'xapp-test-recovered');
    assert.equal(saveAccountCalls[0].credentials.botToken, 'xoxb-test-recovered');
    permMounted.unmount();

    // 2. ScopeFixControls on polling account hides xapp-... input and renders 原 Slack App 已不存在
    const pollControls = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ScopeFixControls, props)),
      {
        area: 'issue',
        ctl: {
          selectedAccount: pollingAcct,
          oauthWaiting: false,
          oauthStatus: null,
          editing: null,
          upgradeManualApp: {
            appId: '',
            installPageUrl: 'https://api.slack.com/apps',
            factoryMissing: true,
            manualReason: 'app_not_found',
            fromAppNotFound: true,
            addedScopes: ['files:read'],
          },
          upgradeAppMissing: null,
          upgradeFactoryReauth: null,
          effectiveScopeGap: { missing: ['files:read'], uses: ['查看附件'] },
          upgradeBotTokenInput: '',
          upgradeAppTokenInput: '',
          verifying: false,
          setUpgradeBotTokenInput: () => {},
          setUpgradeAppTokenInput: () => {},
          handleSaveManualAccount: async () => '',
          openHref: () => {},
        },
      }
    );
    assert.match(pollControls.textOf(), /原 Slack App 已不存在/);
    assert.equal(pollControls.textOf().includes('Config Refresh Token 已失效'), false);
    assert.equal(
      pollControls.findAll(
        (el) => el.tag === 'input' && String(el.props?.placeholder || '').includes('xapp-...')
      ).length,
      0
    );
    pollControls.unmount();

    // 3. ScopeFixControls app_not_found button sets manualReason='app_not_found'
    let scopeManualArg = null;
    const scopeMissingControls = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ScopeFixControls, props)),
      {
        area: 'issue',
        ctl: {
          selectedAccount: socketAcct,
          oauthWaiting: false,
          oauthStatus: null,
          editing: null,
          upgradeManualApp: null,
          upgradeAppMissing: {
            appId: 'A_MISSING_1',
            installPageUrl: 'https://api.slack.com/apps/A_MISSING_1/oauth',
            addedScopes: ['files:read'],
            errorCode: 'app_not_found',
            errorMessage: 'slack_app_not_found',
            refreshTokenSaved: false,
          },
          upgradeFactoryReauth: null,
          effectiveScopeGap: { missing: ['files:read'], uses: ['查看附件'] },
          setUpgradeAppMissing: () => {},
          setUpgradeManualApp: (v) => {
            scopeManualArg = v;
          },
          setUpgradeBotTokenInput: () => {},
          setUpgradeAppTokenInput: () => {},
        },
      }
    );
    const scopeManualBtn = scopeMissingControls.findAll(
      (el) => el.tag === 'button' && scopeMissingControls.textOf(el).includes('手动粘贴新 Bot Token')
    )[0];
    assert.ok(scopeManualBtn);
    scopeMissingControls.clickElement(scopeManualBtn);
    assert.equal(scopeManualArg?.manualReason, 'app_not_found');
    assert.equal(scopeManualArg?.fromAppNotFound, true);
    scopeMissingControls.unmount();

    // 4. Refresh Token invalid state renders 改用手动前往 App 后台补充 button only once (count === 1)
    const invalidTokenView = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.PermissionsUpgradeView, props)),
      {
        ctl: {
          selectedAccount: socketAcct,
          accountId: socketAcct.id,
          accountAvatars: {},
          effectiveScopeGap: { missing: ['files:read'], uses: ['查看附件'] },
          liveHealth: null,
          upgradeFactoryReauth: null,
          appFactory: {
            configured: true,
            hasRefreshToken: true,
            refreshTokenMask: 'xoxe-***',
            tokenMask: '',
            teamId: 'T_1',
            userId: 'U_1',
            expiresAt: 0,
            oauthRedirectUri: '',
            authError: { code: 'token_revoked', message: 'refresh_token_revoked' },
            updatedAt: 1000,
          },
          upgradeAppMissing: null,
          upgradeManualApp: null,
          oauthWaiting: false,
          notice: null,
          errors: { issue: '' },
          inlineRefreshTokenInput: '',
          inlineRefreshTokenError: '',
          savingFactory: false,
          upgradingScopes: false,
          onboarding: SLACK_PROVIDER_META.onboarding,
          setInlineRefreshTokenInput: () => {},
          setInlineRefreshTokenError: () => {},
          setUpgradeFactoryReauth: () => {},
          setUpgradeManualApp: () => {},
          setUpgradeBotTokenInput: () => {},
          handleSaveInlineRefreshToken: async () => {},
          openHref: () => {},
          openExternalUrl: () => {},
        },
        onSwitchToManage: () => {},
      }
    );
    const fallbackButtons = invalidTokenView.findAll(
      (el) => el.tag === 'button' && invalidTokenView.textOf(el).includes('改用手动前往 App 后台补充')
    );
    assert.equal(fallbackButtons.length, 1);
    const verifyRefreshButtons = invalidTokenView.findAll(
      (el) => el.tag === 'button' && invalidTokenView.textOf(el).includes('验证并更新 Refresh Token')
    );
    assert.equal(verifyRefreshButtons.length, 1);
    invalidTokenView.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.16: BotConnectStep, AdvancedSettings, and SlackChannelDialog render authError inline, allow deleting selected dead Bot only, route factory feedback to section 3, and show Row 5 badge with transport summary', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const authErrMsg = 'Slack Refresh Token 已被吊销 (token_revoked_test)';
    const healthyAcct = makeAccount('acct-healthy', { accountName: 'HealthyBot', transportMode: 'socket' });
    const deadAcct = makeAccount('acct-dead', { accountName: 'DeadBot', transportMode: 'polling' });
    const otherAcct = makeAccount('acct-other', { accountName: 'OtherBot', transportMode: 'polling' });

    // 1. BotConnectStep: inline authError.message + hides delete on selected healthy Bot
    const deletedIds = [];
    const makeBotStepCtl = (overrides = {}) => ({
      providerMeta: SLACK_PROVIDER_META,
      providerAccounts: [healthyAcct],
      accountId: healthyAcct.id,
      accountAvatars: {},
      channelRuntimeStatus: {},
      liveHealth: {
        enabled: true,
        provider: 'slack',
        providerLabel: 'Slack',
        channelDisplay: '#ctrl-app',
        transportMode: 'socket',
        healthState: 'connected',
        statusLabel: 'Socket 实时已连接',
        errorText: '',
        account: healthyAcct,
      },
      appFactory: {
        configured: true,
        hasRefreshToken: true,
        refreshTokenMask: 'xoxe-***',
        tokenMask: '',
        teamId: 'T_1',
        userId: 'U_1',
        expiresAt: 0,
        oauthRedirectUri: '',
        authError: { code: 'token_revoked', message: authErrMsg },
        updatedAt: 1000,
      },
      editingFactoryToken: false,
      botMode: 'auto',
      botNameInput: 'Control',
      botNameError: '',
      factoryTokenInput: '',
      creatingApp: false,
      oauthWaiting: false,
      oauthStatus: null,
      createdManualApp: null,
      createdBotTokenInput: '',
      duplicateBotAccount: null,
      accountLabel: '',
      credValues: {},
      verifying: false,
      onboarding: SLACK_PROVIDER_META.onboarding,
      onboardingUrl: SLACK_PROVIDER_META.onboarding.createAppUrl,
      errors: { bot: '' },
      notice: null,
      setBotNameInput: () => {},
      setDuplicateBotAccount: () => {},
      setFactoryTokenInput: () => {},
      setEditingFactoryToken: () => {},
      setCreatedBotTokenInput: () => {},
      setBotMode: () => {},
      setError: () => {},
      setAccountLabel: () => {},
      setCredValues: () => {},
      handleDeleteAccount: async (id) => {
        deletedIds.push(id);
      },
      handleCreateSlackBotApp: async () => {},
      handleCancelOAuth: async () => {},
      handleSaveManualAccount: async () => '',
      cancelCreatedManualApp: () => {},
      copyAuthLink: async () => {},
      openHref: () => {},
      ...overrides,
    });

    const botStepMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.BotConnectStep, props)),
      { ctl: makeBotStepCtl(), onConnected: () => {} }
    );
    assert.ok(botStepMounted.textOf().includes(authErrMsg));
    assert.equal(
      botStepMounted.findAll((el) => el.tag === 'button' && el.props?.title === '移除该凭证').length,
      0
    );

    // Selected healthy + unselected other -> only 1 delete button (for other)
    botStepMounted.update({
      ctl: makeBotStepCtl({ providerAccounts: [healthyAcct, otherAcct] }),
      onConnected: () => {},
    });
    assert.equal(
      botStepMounted.findAll((el) => el.tag === 'button' && el.props?.title === '移除该凭证').length,
      1
    );

    // Selected dead (account_inactive) Bot -> allows deleting and invokes handleDeleteAccount
    botStepMounted.update({
      ctl: makeBotStepCtl({
        providerAccounts: [deadAcct],
        accountId: deadAcct.id,
        channelRuntimeStatus: {
          [deadAcct.id]: {
            accountId: deadAcct.id,
            provider: 'slack',
            transportMode: 'polling',
            status: 'error',
            lastError: 'account_inactive',
            connectedAt: 0,
            lastEventAt: 0,
            nextRetryAt: 0,
            retryCount: 1,
            subscriptionIds: [],
            updatedAt: 1000,
          },
        },
        liveHealth: {
          enabled: true,
          provider: 'slack',
          providerLabel: 'Slack',
          channelDisplay: '#ctrl-app',
          transportMode: 'polling',
          healthState: 'error',
          statusLabel: '轮询异常',
          errorText: 'account_inactive',
          account: deadAcct,
        },
      }),
      onConnected: () => {},
    });
    const deadDeleteBtns = botStepMounted.findAll(
      (el) => el.tag === 'button' && el.props?.title === '移除该凭证'
    );
    assert.equal(deadDeleteBtns.length, 1);
    assert.match(botStepMounted.textOf(), /该失效凭证当前正被绑定/);
    const confirmDeleteBtn = botStepMounted.findAll(
      (el) => el.tag === 'button' && botStepMounted.textOf(el).trim() === '确认移除'
    )[0];
    assert.ok(confirmDeleteBtn);
    botStepMounted.clickElement(confirmDeleteBtn);
    await botStepMounted.settle(10);
    assert.deepEqual(deletedIds, [deadAcct.id]);
    botStepMounted.unmount();

    // 2. AdvancedSettings: inline authError.message + factory save error/notice routed to section 3 ('factory')
    let advCtlRef = null;
    let shouldFailFactorySave = true;
    const sub = makeSub('sub:acme__app:control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: healthyAcct.id,
        channelId: 'C_1',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    function AdvWithCtl(props) {
      advCtlRef = ui.useSlackChannelController(props);
      return wrapProviders(ui, ui.createElement(ui.AdvancedSettings, { ctl: advCtlRef }));
    }
    const advProps = {
      subscription: sub,
      providers: [SLACK_PROVIDER_META],
      accounts: [healthyAcct],
      appFactory: {
        configured: true,
        hasRefreshToken: true,
        refreshTokenMask: 'xoxe-***',
        tokenMask: '',
        teamId: 'T_1',
        userId: 'U_1',
        expiresAt: 0,
        oauthRedirectUri: '',
        authError: { code: 'token_revoked', message: authErrMsg },
        updatedAt: 1000,
      },
      callUiTool: async (name) => {
        if (name === 'ui_channel_list_targets') return { channels: [] };
        if (name === 'ui_channel_save_app_factory') {
          if (shouldFailFactorySave) {
            throw new Error('factory_save_rejected');
          }
          return {
            state: {
              channelAppFactory: {
                slack: {
                  configured: true,
                  hasRefreshToken: true,
                  refreshTokenMask: 'xoxe-***new',
                  authError: null,
                },
              },
            },
          };
        }
        return {};
      },
      onStateUpdated: () => {},
      onClose: () => {},
      onSaved: () => {},
    };
    const advMounted = ui.__mount(AdvWithCtl, advProps);
    await advMounted.settle(20);
    assert.ok(advMounted.textOf().includes(authErrMsg));

    const factoryInput = advMounted.findAll(
      (el) => el.tag === 'input' && String(el.props?.placeholder || '').includes('xoxe-1-...')
    )[0];
    assert.ok(factoryInput);
    advMounted.changeValue(factoryInput, 'xoxe-1-invalid-test');
    const saveFactoryBtn = advMounted.findAll(
      (el) => el.tag === 'button' && advMounted.textOf(el).trim() === '验证并保存'
    )[0];
    advMounted.clickElement(saveFactoryBtn);
    await advMounted.settle(20);

    assert.equal(advCtlRef.errors.factory, 'factory_save_rejected');
    assert.equal(advCtlRef.errors.advanced, '');
    const section3AfterErr = advMounted.findAll(
      (el) =>
        el.tag === 'div' &&
        el.props?.className === 'space-y-2' &&
        advMounted.textOf(el).includes('Slack 配置令牌')
    )[0];
    assert.ok(section3AfterErr);
    assert.match(advMounted.textOf(section3AfterErr), /factory_save_rejected/);

    // Now succeed -> notice routed to 'factory' inside section 3
    shouldFailFactorySave = false;
    const factoryInput2 = advMounted.findAll(
      (el) => el.tag === 'input' && String(el.props?.placeholder || '').includes('xoxe-1-...')
    )[0];
    advMounted.changeValue(factoryInput2, 'xoxe-1-valid-test');
    const saveFactoryBtn2 = advMounted.findAll(
      (el) => el.tag === 'button' && advMounted.textOf(el).trim() === '验证并保存'
    )[0];
    advMounted.clickElement(saveFactoryBtn2);
    await advMounted.settle(20);

    assert.equal(advCtlRef.notice?.area, 'factory');
    assert.equal(advCtlRef.notice?.text, '已验证并保存配置令牌');
    const section3AfterOk = advMounted.findAll(
      (el) =>
        el.tag === 'div' &&
        el.props?.className === 'space-y-2' &&
        advMounted.textOf(el).includes('Slack 配置令牌')
    )[0];
    assert.ok(section3AfterOk);
    assert.match(advMounted.textOf(section3AfterOk), /已验证并保存配置令牌/);
    advMounted.unmount();

    // 3. SlackChannelDialog Row 5 shows 配置令牌已失效 badge when appFactory.authError is set while preserving Socket | 15s / HTTP 轮询 | 3s
    const authErrorFactory = {
      configured: true,
      hasRefreshToken: true,
      refreshTokenMask: 'xoxe-***',
      tokenMask: '',
      teamId: 'T_1',
      userId: 'U_1',
      expiresAt: 0,
      oauthRedirectUri: '',
      authError: { code: 'token_revoked', message: authErrMsg },
      updatedAt: 1000,
    };
    const dlgSocket = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [healthyAcct],
        appFactory: authErrorFactory,
        channelPollIntervalSec: 15,
        callUiTool: async () => ({ channels: [] }),
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await dlgSocket.settle(20);
    const row5Socket = dlgSocket.findAll(
      (el) => typeof el.props?.onClick === 'function' && dlgSocket.textOf(el).includes('高级')
    )[0];
    assert.ok(row5Socket);
    assert.match(dlgSocket.textOf(row5Socket), /配置令牌已失效/);
    assert.match(dlgSocket.textOf(row5Socket), /Socket \| 15s/);
    dlgSocket.unmount();

    const subPolling = makeSub('sub:acme__app:control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: deadAcct.id,
        channelId: 'C_1',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    const dlgPolling = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: subPolling,
        providers: [SLACK_PROVIDER_META],
        accounts: [deadAcct],
        appFactory: authErrorFactory,
        channelPollIntervalSec: 3,
        callUiTool: async () => ({ channels: [] }),
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await dlgPolling.settle(20);
    const row5Polling = dlgPolling.findAll(
      (el) => typeof el.props?.onClick === 'function' && dlgPolling.textOf(el).includes('高级')
    )[0];
    assert.ok(row5Polling);
    assert.match(dlgPolling.textOf(row5Polling), /配置令牌已失效/);
    assert.match(dlgPolling.textOf(row5Polling), /HTTP 轮询 \| 3s/);
    dlgPolling.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.17: ChannelMessagesView renders destructive runtime connection banner on account_inactive and is_archived and routes settings CTA focus', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const acct = makeAccount('acct-1', { accountName: 'Control' });
    const sub = makeSub('sub:acme__app:control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_1',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    const settingsCalls = [];

    const baseProps = {
      repo: 'acme/app',
      subscriptions: [sub],
      channelAccounts: [acct],
      channelScopeGaps: {},
      channelCursors: [],
      channelRuntimeStatus: {
        'acct-1': {
          accountId: 'acct-1',
          provider: 'slack',
          transportMode: 'polling',
          status: 'error',
          lastError: 'account_inactive',
          connectedAt: 0,
          lastEventAt: 0,
          nextRetryAt: 0,
          retryCount: 1,
          subscriptionIds: [sub.id],
          updatedAt: 1000,
        },
      },
      inboxItems: [],
      tasks: [],
      active: false,
      callUiTool: async () => ({ messages: [], knownUsers: [] }),
      onOpenTask: () => {},
      onOpenChannelSettings: (subId, focus) => settingsCalls.push([subId, focus]),
      onStateUpdated: () => {},
    };

    const view = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelMessagesView, props)),
      baseProps
    );
    await view.settle(20);

    const inactiveAlert = view.findAll(
      (el) => el.props?.role === 'alert' && view.textOf(el).includes('account_inactive')
    )[0];
    assert.ok(inactiveAlert, 'Expected destructive alert for account_inactive');
    assert.match(String(inactiveAlert.props?.className || ''), /border-destructive/);
    const replaceBtn = view.findAll(
      (el) => el.tag === 'button' && view.textOf(el).includes('更换或新建 Bot'),
      inactiveAlert
    )[0];
    assert.ok(replaceBtn);
    view.clickElement(replaceBtn);
    assert.deepEqual(settingsCalls[0], [sub.id, 'bot']);

    // Update to is_archived -> destructive alert with 切换 / 新建频道 -> focus='channel'
    view.update({
      ...baseProps,
      channelRuntimeStatus: {
        'acct-1': {
          accountId: 'acct-1',
          provider: 'slack',
          transportMode: 'polling',
          status: 'error',
          lastError: 'is_archived',
          connectedAt: 0,
          lastEventAt: 0,
          nextRetryAt: 0,
          retryCount: 1,
          subscriptionIds: [sub.id],
          updatedAt: 2000,
        },
      },
    });
    await view.settle(20);

    const archivedAlert = view.findAll(
      (el) => el.props?.role === 'alert' && view.textOf(el).includes('is_archived')
    )[0];
    assert.ok(archivedAlert, 'Expected destructive alert for is_archived');
    assert.match(String(archivedAlert.props?.className || ''), /border-destructive/);
    const switchBtn = view.findAll(
      (el) => el.tag === 'button' && view.textOf(el).includes('切换 / 新建频道'),
      archivedAlert
    )[0];
    assert.ok(switchBtn);
    view.clickElement(switchBtn);
    assert.deepEqual(settingsCalls[1], [sub.id, 'channel']);

    view.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.18: App.tsx compiles and filters inspectedTaskThread to active channel_id while forwarding channelRuntimeStatus to ChannelMessagesView', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const acct = makeAccount('acct-1', { accountName: 'Control' });
    const makeControlSub = (channelId, enabled = true) =>
      makeSub('sub:acme__app:control', {
        humanChannel: {
          enabled,
          provider: 'slack',
          accountId: 'acct-1',
          channelId,
          channelName: channelId === 'C_NEW' ? 'ctrl-new' : 'ctrl-old',
          triggerMode: 'all',
          triggerKeywords: [],
          notifyOnEscalation: true,
          maxAutomatedHops: 8,
        },
      });

    const task42 = {
      repo: 'acme/app',
      number: 42,
      kind: 'issue',
      title: 'Channel switch thread guard',
      body: 'Issue body',
      state: 'open',
      is_draft: false,
      is_merged: false,
      author_login: 'alice',
      html_url: 'https://github.com/acme/app/issues/42',
      labels: ['stage:work'],
      stage: 'stage:work',
      priority: 'P1',
      priority_rank: 1,
      track: '',
      is_best_of_2: false,
      has_winner: false,
      has_human_override: false,
      active_leases: {},
      updated_at_iso: '2026-01-01T00:00:00Z',
      updated_at_ms: 1700000000000,
    };

    const makeMockState = ({ channelId = 'C_NEW', enabled = true, threads }) => ({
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
        repos: [
          {
            id: 'repo:acme/app',
            repo: 'acme/app',
            alias: 'app',
            localPath: '',
            enabled: true,
            factoryConfigPath: '',
            allowSelfWakeMarkers: true,
          },
        ],
        subscriptions: [makeControlSub(channelId, enabled)],
        channelAccounts: [acct],
      },
      currentConversationId: 'conv-1',
      workspaceContext: null,
      sessionRepo: 'acme/app',
      conversationTitles: { 'conv-1': 'Control Window' },
      channelProviders: [SLACK_PROVIDER_META],
      channelAccountAvatars: {},
      channelCursors: [],
      channelRuntimeStatus: {
        'acct-1': {
          accountId: 'acct-1',
          provider: 'slack',
          transportMode: 'polling',
          status: 'error',
          lastError: 'account_inactive',
          connectedAt: 0,
          lastEventAt: 0,
          nextRetryAt: 0,
          retryCount: 1,
          subscriptionIds: ['sub:acme__app:control'],
          updatedAt: 1000,
        },
      },
      channelInboxSummary: { pendingCount: 0, waitingTargetCount: 0, failedCount: 0, items: [] },
      channelScopeGaps: {},
      taskChannelThreads: threads,
      channelAppFactory: {},
      channelOAuthStatus: null,
      sidecar: { running: true, status: 'running', lastTickAt: 1000, lastError: '', updatedAt: 1000, stale: false },
      auth: { ok: true, login: 'octocat', error: '' },
      toolchain: {
        gh: { bin: 'gh', found: true },
        git: { bin: 'git', found: true },
        agentapi: { bin: 'agentapi', found: true },
      },
      syncStates: {},
      tasks: [task42],
      occupancies: [],
      dispatchLogs: [],
    });

    let currentMockState = makeMockState({
      channelId: 'C_NEW',
      enabled: true,
      threads: [
        {
          repo: 'acme/app',
          number: 42,
          subscription_id: 'sub:acme__app:control',
          provider: 'slack',
          channel_id: 'C_OLD',
          thread_id: '1700.old',
          created_at: 1000,
          updated_at: 1000,
        },
      ],
    });
    const listMessageCalls = [];

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        return { content: [{ type: 'text', text: JSON.stringify(currentMockState) }] };
      }
      if (name === 'ui_channel_action' && args?.action === 'ui_channel_list_messages') {
        listMessageCalls.push(args.params);
        return { content: [{ type: 'text', text: JSON.stringify({ messages: [], knownUsers: [] }) }] };
      }
      if (name === 'ui_action' && args?.action === 'ui_read_task') {
        return { content: [{ type: 'text', text: JSON.stringify({ task: task42, events: [], logs: [] }) }] };
      }
      return { content: [{ type: 'text', text: '{}' }] };
    };

    const appMounted = ui.__mount(
      () => wrapProviders(ui, ui.createElement(ui.App, null)),
      {}
    );
    await appMounted.settle(30);

    // 1. Entering the shared desk mounts ChannelMessagesView with the channel runtime status.
    assert.equal(listMessageCalls.length, 0, 'The closed desk must not poll the conversation');
    const bossDesk = appMounted.findAll(
      (el) => el.props?.['data-slot'] === 'boss-desk'
    )[0];
    assert.ok(bossDesk && appMounted.textOf(bossDesk).includes('老板席'));
    const desk = appMounted.findAll(
      (el) => el.tag === 'button' && el.props?.value === 'messages'
    )[0];
    assert.ok(desk && desk.props?.['aria-label'] === '打开全部对话');
    assert.equal(appMounted.textOf(desk).includes('全部对话'), false, 'MessageSquare button must not render visible 全部对话 text');
    appMounted.clickElement(desk);
    await appMounted.settle(20);
    assert.match(appMounted.textOf(), /account_inactive/);
    assert.match(appMounted.textOf(), /更换或新建 Bot/);
    const backToBoard = appMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '返回看板'
    )[0];
    assert.ok(backToBoard);
    appMounted.clickElement(backToBoard);
    await appMounted.settle(20);

    // 2. Open task #42 when active sub is C_NEW and only C_OLD thread exists -> Slack 讨论 must NOT appear
    const taskRowBtn = appMounted.findAll(
      (el) => el.tag === 'button' && appMounted.textOf(el).includes('Channel switch thread guard')
    )[0];
    assert.ok(taskRowBtn, 'Expected task #42 row button');
    appMounted.clickElement(taskRowBtn);
    await appMounted.settle(20);
    assert.equal(
      appMounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 Slack 讨论'
      ).length,
      0
    );

    // 3. Push state with both C_OLD and C_NEW threads -> picks active C_NEW thread
    currentMockState = makeMockState({
      channelId: 'C_NEW',
      enabled: true,
      threads: [
        {
          repo: 'acme/app',
          number: 42,
          subscription_id: 'sub:acme__app:control',
          provider: 'slack',
          channel_id: 'C_OLD',
          thread_id: '1700.old',
          created_at: 1000,
          updated_at: 1000,
        },
        {
          repo: 'acme/app',
          number: 42,
          subscription_id: 'sub:acme__app:control',
          provider: 'slack',
          channel_id: 'C_NEW',
          thread_id: '1700.new',
          created_at: 2000,
          updated_at: 2000,
        },
      ],
    });
    ui.__mockAppControl.lastApp.ontoolresult({
      content: [{ type: 'text', text: JSON.stringify(currentMockState) }],
    });
    await appMounted.settle(20);

    const slackDiscussBtn = appMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 Slack 讨论'
    )[0];
    assert.ok(slackDiscussBtn, 'Expected 查看 Slack 讨论 button when active channel C_NEW matches thread');
    appMounted.clickElement(slackDiscussBtn);
    await appMounted.settle(20);

    const threadCall = listMessageCalls.find((c) => c.threadId);
    assert.ok(threadCall, 'Expected ChannelThreadSheet to load requested thread');
    assert.equal(threadCall.channelId, 'C_NEW');
    assert.equal(threadCall.threadId, '1700.new');

    // 4. When activeReadyChannelSubs.length === 0 (channel disconnected), historical thread fallback renders Slack 讨论
    currentMockState = makeMockState({
      channelId: '',
      enabled: false,
      threads: [
        {
          repo: 'acme/app',
          number: 42,
          subscription_id: 'sub:acme__app:control',
          provider: 'slack',
          channel_id: 'C_OLD',
          thread_id: '1700.old',
          created_at: 1000,
          updated_at: 1000,
        },
      ],
    });
    ui.__mockAppControl.lastApp.ontoolresult({
      content: [{ type: 'text', text: JSON.stringify(currentMockState) }],
    });
    await appMounted.settle(20);

    const taskRowBtn2 = appMounted.findAll(
      (el) => el.tag === 'button' && appMounted.textOf(el).includes('Channel switch thread guard')
    )[0];
    appMounted.clickElement(taskRowBtn2);
    await appMounted.settle(20);
    assert.equal(
      appMounted.findAll(
        (el) => el.tag === 'button' && el.props?.['aria-label'] === '查看 Slack 讨论'
      ).length,
      1
    );

    appMounted.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.19: in-place Bot replacement verifies channel membership on botChanged and switchManageAccount -> applyConfig preserves Socket->Polling downgrade notice', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const socketAcct = {
      ...makeAccount('acct-sock', {
        appId: 'A_OLD_SOCK',
        transportMode: 'socket',
        accountName: 'OldSockBot',
      }),
      hasAppToken: true,
      appTokenMask: 'xapp-***111',
    };
    const sub = makeSub('sub:acme__app:control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-sock',
        channelId: 'C_PRIV_1',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });

    // 1. In-place Bot replacement (botChanged: true) calls loadTargets with subscriptionId and routes non-member to manage/channel
    const listTargetCalls = [];
    let channelsToReturn = [{ id: 'C_PRIV_1', name: 'ctrl-app', kind: 'private_channel', isMember: true }];
    let ctlRef1 = null;

    const mount1 = ui.__mount(
      (props) => {
        ctlRef1 = ui.useSlackChannelController(props);
        return null;
      },
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [socketAcct],
        focus: 'permissions',
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_targets') {
            listTargetCalls.push(args);
            return { channels: channelsToReturn };
          }
          if (name === 'ui_channel_save_account') {
            return {
              account: {
                ...socketAcct,
                appId: args.appId,
                botId: 'B_REPLACED_1',
                accountName: 'ReplacedBot',
                transportMode: 'polling',
                hasAppToken: false,
                appTokenMask: '',
              },
              verifyResult: { workspaceName: 'Acme', accountName: 'ReplacedBot' },
              botChanged: true,
            };
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await mount1.settle(20);
    assert.equal(ctlRef1.view, 'permissions');
    assert.equal(ctlRef1.editing, null);

    channelsToReturn = [{ id: 'C_PRIV_1', name: 'ctrl-app', kind: 'public_channel', isMember: false }];
    const priorCalls = listTargetCalls.length;
    const savedId = await ctlRef1.handleSaveManualAccount({
      accountRecordId: 'acct-sock',
      appId: '',
      botToken: 'xoxb-test-replace-bot',
      appToken: '',
      fromAppNotFound: true,
    });
    mount1.sync();

    assert.equal(savedId, 'acct-sock');
    const postSaveCalls = listTargetCalls.slice(priorCalls);
    assert.equal(postSaveCalls.length, 1);
    assert.equal(postSaveCalls[0].accountId, 'acct-sock');
    assert.equal(postSaveCalls[0].subscriptionId, sub.id);
    assert.equal(ctlRef1.view, 'manage');
    assert.equal(ctlRef1.editing, 'channel');
    assert.equal(ctlRef1.notice?.area, 'channel');
    assert.match(ctlRef1.notice?.text || '', /尚未加入原频道/);
    assert.match(ctlRef1.notice?.text || '', /已切换为 HTTP 轮询/);
    mount1.unmount();

    // 2. Socket->Polling downgrade sets pendingDowngradeNoticeRef so switchManageAccount -> applyConfig preserves downgrade notice
    const configureCalls = [];
    let ctlRef2 = null;
    const mount2 = ui.__mount(
      (props) => {
        ctlRef2 = ui.useSlackChannelController(props);
        return null;
      },
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [socketAcct],
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_targets') {
            return {
              channels: [{ id: 'C_PRIV_1', name: 'ctrl-app', kind: 'private_channel', isMember: true }],
            };
          }
          if (name === 'ui_channel_save_account') {
            return {
              account: {
                ...makeAccount('acct-new-poll', {
                  appId: 'A_NEW_POLL',
                  transportMode: 'polling',
                  accountName: 'NewPollBot',
                }),
                hasAppToken: false,
              },
              verifyResult: { workspaceName: 'Acme', accountName: 'NewPollBot' },
            };
          }
          if (name === 'ui_channel_configure_control') {
            configureCalls.push(args);
            return {};
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await mount2.settle(20);
    ctlRef2.setEditing('bot');
    mount2.sync();

    const newPollId = await ctlRef2.handleSaveManualAccount({
      botToken: 'xoxb-test-new-poll-bot',
    });
    assert.equal(newPollId, 'acct-new-poll');

    await ctlRef2.switchManageAccount(newPollId);
    await mount2.settle(20);

    assert.equal(configureCalls.length, 1);
    assert.equal(configureCalls[0].humanChannel.accountId, 'acct-new-poll');
    assert.equal(ctlRef2.editing, null);
    assert.equal(ctlRef2.notice?.area, 'general');
    assert.notEqual(ctlRef2.notice?.text, '已保存');
    assert.match(ctlRef2.notice?.text || '', /已切换为 HTTP 轮询/);

    // Subsequent applyConfig after pending notice consumption returns normal 已保存
    await ctlRef2.applyConfig({ notifyOnEscalation: false });
    mount2.sync();
    assert.equal(ctlRef2.notice?.area, 'general');
    assert.equal(ctlRef2.notice?.text, '已保存');

    mount2.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.20: SlackChannelDialog setup Step 2 blocks 启用 for unjoined public channel, ignores occupied #ctrl-app in existingRepoPrivateTarget, labels occupied channels in Select, and forwards subscriptionId on create', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const acct = makeAccount('acct-1', { accountName: 'Control' });
    const sub = makeSub('sub:acme__app:control', {
      repo: 'acme/app',
      humanChannel: {
        enabled: false,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: '',
        channelName: '',
        triggerMode: 'mention',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    const createTargetCalls = [];

    const dlgMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acct],
        focus: 'channel',
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_targets') {
            return {
              channels: [
                {
                  id: 'C_PRIV_OCCUPIED',
                  name: 'ctrl-app',
                  kind: 'private_channel',
                  isMember: true,
                  occupiedByRepo: 'orgA/app',
                  occupiedBySubscriptionId: 'sub:orgA__app:control',
                },
                {
                  id: 'D_DM_OCCUPIED',
                  name: 'owner',
                  kind: 'im',
                  isMember: true,
                  occupiedByRepo: 'orgB/dm',
                  occupiedBySubscriptionId: 'sub:orgB__dm:control',
                },
                {
                  id: 'C_PUB_UNJOINED',
                  name: 'general',
                  kind: 'public_channel',
                  isMember: false,
                },
              ],
            };
          }
          if (name === 'ui_channel_create_target') {
            createTargetCalls.push(args);
            return {
              ok: true,
              created: true,
              reused: false,
              channelId: 'G_NEW_CTRL_2',
              channelName: 'ctrl-app-2',
              kind: 'private_channel',
              isMember: true,
              fallbackFromName: 'ctrl-app',
            };
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await dlgMounted.settle(20);

    // 1. Select item labels occupied private channel AND occupied 1v1 DM with [已绑定 ...] and disabled=true
    const occupiedItem = dlgMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-value'] === 'C_PRIV_OCCUPIED'
    )[0];
    assert.ok(occupiedItem, 'Expected SelectItem for occupied #ctrl-app');
    assert.match(dlgMounted.textOf(occupiedItem), /#ctrl-app \(已进群\) \[已绑定 orgA\/app\]/);
    assert.equal(occupiedItem.props.disabled, true);
    const occupiedDmItem = dlgMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-value'] === 'D_DM_OCCUPIED'
    )[0];
    assert.ok(occupiedDmItem, 'Expected SelectItem for occupied 1v1 DM');
    assert.match(dlgMounted.textOf(occupiedDmItem), /私聊 @owner \(1v1 DM\) \[已绑定 orgB\/dm\]/);
    assert.equal(occupiedDmItem.props.disabled, true);
    assert.match(dlgMounted.textOf(), /旧私有频道（如 #ctrl-app）需在 Slack 执行/);

    // 2. Selecting unjoined public channel populates channelId while keeping 启用 disabled (setupChannelBlocked === true)
    const unjoinedItem = dlgMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-value'] === 'C_PUB_UNJOINED'
    )[0];
    assert.ok(unjoinedItem, 'Expected SelectItem for unjoined public channel');
    dlgMounted.clickElement(unjoinedItem);
    await dlgMounted.settle(20);

    const populatedTrigger = dlgMounted.findAll(
      (el) =>
        el.props?.['data-stub-trigger'] === '1' &&
        el.parent?.props?.['data-value'] === 'C_PUB_UNJOINED'
    )[0];
    assert.ok(populatedTrigger, 'Expected channelId populated to C_PUB_UNJOINED');
    assert.match(dlgMounted.textOf(), /Bot 尚未加入公开频道 #general/);

    const enableBtnBlocked = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).trim() === '启用'
    )[0];
    assert.ok(enableBtnBlocked);
    assert.equal(enableBtnBlocked.props.disabled, true);

    // 3. Top card keeps offering create (not reusing occupied #ctrl-app) and handleCreatePrivateChannel forwards subscriptionId
    const createPrivBtn = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).includes('启用 #ctrl-app')
    )[0];
    assert.ok(createPrivBtn);
    dlgMounted.clickElement(createPrivBtn);
    await dlgMounted.settle(20);

    assert.equal(createTargetCalls.length, 1);
    assert.equal(createTargetCalls[0].subscriptionId, sub.id);
    assert.equal(createTargetCalls[0].accountId, 'acct-1');
    assert.equal(createTargetCalls[0].repo, 'acme/app');

    const enableBtnReady = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).trim() === '启用'
    )[0];
    assert.equal(enableBtnReady.props.disabled, false);

    dlgMounted.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.21: SlackChannelDialog Manage stagedAccountId guard blocks 完成 close, surfaces badge/warning, and 取消切换 restores saved account and clears editing state', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const acctA = makeAccount('acct-a', { accountName: 'OldBot' });
    const acctB = makeAccount('acct-b', { accountName: 'NewBot', appId: 'A_NEW_B' });
    const sub = makeSub('sub:acme__app:control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-a',
        channelId: 'C_OLD_PRIV',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });

    let closeCalls = 0;
    const dlgMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acctA, acctB],
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_targets') {
            return {
              channels:
                args.accountId === 'acct-a'
                  ? [{ id: 'C_OLD_PRIV', name: 'ctrl-app', kind: 'private_channel', isMember: true }]
                  : [{ id: 'C_OTHER', name: 'general', kind: 'public_channel', isMember: true }],
            };
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {
          closeCalls += 1;
        },
        onSaved: () => {},
      }
    );
    await dlgMounted.settle(20);

    // Switch to acct-b (not in C_OLD_PRIV) -> stagedAccountId is set and editing='channel'
    const botRowBtn = dlgMounted.findAll(
      (el) => dlgMounted.textOf(el).includes('机器人') && typeof el.props?.onClick === 'function'
    )[0];
    assert.ok(botRowBtn);
    dlgMounted.clickElement(botRowBtn);
    const botBItem = dlgMounted.findAll(
      (el) => dlgMounted.textOf(el).includes('NewBot') && typeof el.props?.onClick === 'function'
    )[0];
    assert.ok(botBItem);
    dlgMounted.clickElement(botBItem);
    await dlgMounted.settle(30);

    const stagedText = dlgMounted.textOf();
    assert.match(stagedText, /待选频道（未生效）/);
    const stagedAlert = dlgMounted.findAll(
      (el) => el.props?.role === 'alert' && dlgMounted.textOf(el).includes('取消切换')
    )[0];
    assert.ok(stagedAlert, 'Expected warning alert with 取消切换 button');
    assert.match(dlgMounted.textOf(stagedAlert), /新机器人 @NewBot 尚未绑定可用频道/);
    assert.match(stagedText, /或选择已有频道/);

    // Collapse channel row first so clicking 完成 also verifies editing='channel' is re-opened/kept
    const channelRowBtn = dlgMounted.findAll(
      (el) =>
        el.props?.role === 'button' &&
        dlgMounted.textOf(el).startsWith('频道') &&
        typeof el.props?.onClick === 'function'
    )[0];
    assert.ok(channelRowBtn);
    dlgMounted.clickElement(channelRowBtn);
    await dlgMounted.settle(10);
    assert.equal(dlgMounted.textOf().includes('或选择已有频道'), false);

    // Clicking 完成 while stagedAccountId is set does NOT close, sets errors.general, and keeps editing='channel'
    const doneBtn = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).trim() === '完成'
    )[0];
    assert.ok(doneBtn);
    dlgMounted.clickElement(doneBtn);
    await dlgMounted.settle(20);

    assert.equal(closeCalls, 0);
    const generalAlert = dlgMounted.findAll(
      (el) =>
        el.props?.role === 'alert' &&
        String(el.props?.className || '').includes('border-destructive') &&
        dlgMounted.textOf(el).includes('新机器人尚未绑定可用频道')
    )[0];
    assert.ok(generalAlert, 'Expected errors.general destructive warning on 完成');
    assert.match(dlgMounted.textOf(), /或选择已有频道/);

    // Clicking 取消切换 restores OldBot (acct-a), clears stagedAccountId, clears errors.general, and closes editing row
    const cancelSwitchBtn = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).trim() === '取消切换'
    )[0];
    assert.ok(cancelSwitchBtn);
    dlgMounted.clickElement(cancelSwitchBtn);
    await dlgMounted.settle(30);

    const recoveredText = dlgMounted.textOf();
    assert.match(recoveredText, /@OldBot（Acme）/);
    assert.equal(recoveredText.includes('待选频道（未生效）'), false);
    assert.equal(recoveredText.includes('取消切换'), false);
    assert.equal(recoveredText.includes('新机器人尚未绑定可用频道'), false);
    assert.equal(recoveredText.includes('或选择已有频道'), false);
    assert.equal(recoveredText.includes('已连接的机器人'), false);

    // Now clicking 完成 closes cleanly
    const doneAfterCancel = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).trim() === '完成'
    )[0];
    dlgMounted.clickElement(doneAfterCancel);
    await dlgMounted.settle(10);
    assert.equal(closeCalls, 1);
    dlgMounted.unmount();

    // Direct controller check for cancelStagedAccountSwitch field state
    let ctlRef = null;
    const ctlMount = ui.__mount(
      (props) => {
        ctlRef = ui.useSlackChannelController(props);
        return null;
      },
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acctA, acctB],
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_targets') {
            return {
              channels:
                args.accountId === 'acct-a'
                  ? [{ id: 'C_OLD_PRIV', name: 'ctrl-app', kind: 'private_channel', isMember: true }]
                  : [],
            };
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await ctlMount.settle(20);
    await ctlRef.switchManageAccount('acct-b');
    ctlMount.sync();
    assert.equal(ctlRef.stagedAccountId, 'acct-b');
    assert.equal(ctlRef.accountId, 'acct-b');
    assert.equal(ctlRef.editing, 'channel');

    ctlRef.setError('general', '新机器人尚未绑定可用频道');
    ctlMount.sync();
    ctlRef.cancelStagedAccountSwitch();
    await ctlMount.settle(20);

    assert.equal(ctlRef.accountId, 'acct-a');
    assert.equal(ctlRef.stagedAccountId, '');
    assert.equal(ctlRef.errors.general, '');
    assert.equal(ctlRef.editing, null);
    ctlMount.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.22: handleDeleteAccount clears local channel state, stagedAccountId hides stale old-Bot IssueRow, and manual Bot switch rollback restores savedAcctId', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const acctDead = makeAccount('acct-a', { accountName: 'DeadOldBot', botId: 'B_DEAD', transportMode: 'socket' });
    const acctNew = makeAccount('acct-b', { accountName: 'FreshBot', botId: 'B_NEW', transportMode: 'polling' });
    const sub = makeSub('sub:acme__app:control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-a',
        channelId: 'C_OLD_PRIV',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });

    // 1. In Manage dialog with unhealthy DeadOldBot, staging acctNew hides IssueRow; 取消切换 restores it
    const dlgMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      {
        subscription: sub,
        providers: [SLACK_PROVIDER_META],
        accounts: [acctDead, acctNew],
        channelRuntimeStatus: {
          'acct-a': {
            accountId: 'acct-a',
            provider: 'slack',
            transportMode: 'socket',
            status: 'error',
            lastError: 'account_inactive',
            connectedAt: 0,
            lastEventAt: 0,
            nextRetryAt: 0,
            retryCount: 1,
            subscriptionIds: [sub.id],
            updatedAt: 1000,
          },
        },
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_targets') {
            return {
              channels:
                args.accountId === 'acct-a'
                  ? [{ id: 'C_OLD_PRIV', name: 'ctrl-app', kind: 'private_channel', isMember: true }]
                  : [],
            };
          }
          return {};
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onSaved: () => {},
      }
    );
    await dlgMounted.settle(20);
    assert.match(dlgMounted.textOf(), /account_inactive/);

    const botRowBtn = dlgMounted.findAll(
      (el) => dlgMounted.textOf(el).includes('机器人') && typeof el.props?.onClick === 'function'
    )[0];
    dlgMounted.clickElement(botRowBtn);
    const newBotItem = dlgMounted.findAll(
      (el) => dlgMounted.textOf(el).includes('FreshBot') && typeof el.props?.onClick === 'function'
    )[0];
    dlgMounted.clickElement(newBotItem);
    await dlgMounted.settle(30);

    const stagedViewText = dlgMounted.textOf();
    assert.match(stagedViewText, /待选频道（未生效）/);
    assert.equal(stagedViewText.includes('account_inactive'), false);

    const cancelBtn = dlgMounted.findAll(
      (el) => el.tag === 'button' && dlgMounted.textOf(el).trim() === '取消切换'
    )[0];
    dlgMounted.clickElement(cancelBtn);
    await dlgMounted.settle(30);
    assert.match(dlgMounted.textOf(), /account_inactive/);
    dlgMounted.unmount();

    // 2. switchManageAccount rollback after handleSaveManualAccount restores savedAcctId, and handleDeleteAccount clears local channel state
    let ctlRef = null;
    let currentAccounts = [acctDead, acctNew];
    let currentSub = sub;
    const makeCtlProps = () => ({
      subscription: currentSub,
      providers: [SLACK_PROVIDER_META],
      accounts: currentAccounts,
      callUiTool: async (name, args) => {
        if (name === 'ui_channel_save_account') {
          return {
            account: acctNew,
            verifyResult: { workspaceName: 'Acme', accountName: 'FreshBot' },
          };
        }
        if (name === 'ui_channel_list_targets') {
          return {
            channels:
              args.accountId === 'acct-b'
                ? [{ id: 'C_OLD_PRIV', name: 'ctrl-app', kind: 'private_channel', isMember: true }]
                : [{ id: 'C_OLD_PRIV', name: 'ctrl-app', kind: 'private_channel', isMember: true }],
          };
        }
        if (name === 'ui_channel_configure_control') {
          throw new Error('configure_failed_test');
        }
        if (name === 'ui_channel_delete_account') {
          currentAccounts = currentAccounts.filter((a) => a.id !== args.accountId);
          currentSub = {
            ...currentSub,
            humanChannel: { ...currentSub.humanChannel, enabled: false, accountId: '', channelId: '', channelName: '' },
          };
          return { removed: true, state: { config: { subscriptions: [currentSub], channelAccounts: currentAccounts } } };
        }
        return {};
      },
      onStateUpdated: () => {
        ctlMount.update(makeCtlProps());
      },
      onClose: () => {},
      onSaved: () => {},
    });
    const ctlMount = ui.__mount(
      (props) => {
        ctlRef = ui.useSlackChannelController(props);
        return null;
      },
      makeCtlProps()
    );
    await ctlMount.settle(20);
    assert.equal(ctlRef.accountId, 'acct-a');
    assert.equal(ctlRef.transportMode, 'socket');

    ctlRef.setCredValues({ botToken: 'xoxb-mock-manual-new' });
    ctlMount.sync();
    const savedNewId = await ctlRef.handleSaveManualAccount();
    assert.equal(savedNewId, 'acct-b');
    await ctlRef.switchManageAccount(savedNewId);
    ctlMount.sync();
    assert.equal(ctlRef.accountId, 'acct-a');
    assert.equal(ctlRef.transportMode, 'socket');

    // Delete acct-a (with acct-b still present -> auto-selects acct-b, clears stale channelId & returns to setup step 0)
    await ctlRef.handleDeleteAccount('acct-a');
    await ctlMount.settle(10);
    assert.equal(ctlRef.channelId, '');
    assert.equal(ctlRef.channelName, '');
    assert.equal(ctlRef.manualChannelInput, '');
    assert.equal(ctlRef.manualChannelConfirmed, false);
    assert.equal(ctlRef.showManualChannel, false);
    assert.equal(ctlRef.view, 'setup');
    assert.equal(ctlRef.setupStep, 0);

    // Delete remaining acct-b -> accountId also stays ''
    await ctlRef.handleDeleteAccount('acct-b');
    await ctlMount.settle(10);
    assert.equal(ctlRef.accountId, '');
    assert.equal(ctlRef.channelId, '');
    ctlMount.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.22: Shared-Bot UI lists bound repos in BotConnectStep delete warning, shows Socket recommendation in AdvancedSettings, and isolates leaked channel errors in getControlChannelHealth', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const sharedAcct = makeAccount('acct-shared-ui', {
      accountName: 'SharedBot',
      transportMode: 'polling',
      hasAppToken: false,
    });
    const subA = makeSub('sub:acme__app:control', {
      repo: 'acme/app',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-shared-ui',
        channelId: 'C_APP',
        channelName: 'ctrl-app',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    const subB = makeSub('sub:orgB__other:control', {
      repo: 'orgB/other',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-shared-ui',
        channelId: 'C_OTHER',
        channelName: 'ctrl-other',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });

    // 1. getControlChannelHealth ignores leaked channel error (is_archived) on shared runtime when subscriptionIds.length > 1
    const sharedRuntime = {
      'acct-shared-ui': {
        accountId: 'acct-shared-ui',
        provider: 'slack',
        transportMode: 'polling',
        status: 'error',
        lastError: 'is_archived',
        subscriptionIds: [subA.id, subB.id],
      },
    };
    const cursors = [
      { subscription_id: subA.id, provider: 'slack', channel_id: 'C_APP', last_error: '' },
      { subscription_id: subB.id, provider: 'slack', channel_id: 'C_OTHER', last_error: 'is_archived' },
    ];
    const healthA = ui.getControlChannelHealth(subA, cursors, sharedRuntime, [sharedAcct]);
    const healthB = ui.getControlChannelHealth(subB, cursors, sharedRuntime, [sharedAcct]);
    assert.equal(healthA.healthState, 'polling');
    assert.equal(healthA.errorText, '');
    assert.equal(healthB.healthState, 'error');
    assert.equal(healthB.errorText, 'is_archived');

    // Account-wide fatal invalid_auth still surfaces on subA
    const fatalHealthA = ui.getControlChannelHealth(
      subA,
      cursors,
      {
        'acct-shared-ui': { ...sharedRuntime['acct-shared-ui'], lastError: 'invalid_auth' },
      },
      [sharedAcct]
    );
    assert.equal(fatalHealthA.healthState, 'error');
    assert.match(fatalHealthA.errorText, /invalid_auth/);

    // 2. SlackChannelDialog Manage view -> expand Row 1 (BotConnectStep) and Row 5 (AdvancedSettings)
    const makeDlgProps = (overrides = {}) => ({
      subscription: subA,
      allSubscriptions: [subA, subB],
      providers: [SLACK_PROVIDER_META],
      accounts: [sharedAcct],
      focus: 'bot',
      callUiTool: async () => ({
        channels: [{ id: 'C_APP', name: 'ctrl-app', kind: 'private_channel', isMember: true }],
      }),
      onStateUpdated: () => {},
      onClose: () => {},
      onSaved: () => {},
      ...overrides,
    });
    const dlgMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.SlackChannelPanel, props)),
      makeDlgProps()
    );
    await dlgMounted.settle(20);

    const textWithBot = dlgMounted.textOf();
    assert.match(textWithBot, /共用 2 仓库/);
    assert.match(textWithBot, /已绑定 2 仓库 \(acme\/app, orgB\/other\)/);

    // Simulate dead account to verify delete AlertDialog lists sibling orgB/other
    dlgMounted.update(
      makeDlgProps({
        channelRuntimeStatus: {
          'acct-shared-ui': {
            accountId: 'acct-shared-ui',
            provider: 'slack',
            transportMode: 'polling',
            status: 'error',
            lastError: 'account_inactive',
            subscriptionIds: [subA.id, subB.id],
          },
        },
      })
    );
    await dlgMounted.settle(10);
    assert.match(dlgMounted.textOf(), /该机器人正被以下其他仓库共用：orgB\/other/);

    // Switch to Advanced row -> shared-bot info alert recommends Socket Mode while polling
    const advRow = dlgMounted.findAll(
      (el) => dlgMounted.textOf(el).includes('高级') && el.props?.onClick
    )[0];
    assert.ok(advRow, 'Expected Row 5 高级');
    dlgMounted.clickElement(advRow);
    await dlgMounted.settle(10);
    const textWithAdv = dlgMounted.textOf();
    assert.match(textWithAdv, /此 Bot 正被 2 个仓库共用/);
    assert.match(textWithAdv, /建议开启 Socket Mode（填写 xapp-\.\.\.）/);

    dlgMounted.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M5.23: ChannelComposer & ChannelMessagesView surface live Slack send/refresh errors, preserve drafts, sync cursor/runtime health, and open targeted recovery', async () => {
  const tmpDir = makeTempDir();
  let ui = null;
  try {
    ui = await loadM5UiHarness(tmpDir);
    const subA = makeSub('sub:acme__live:control', {
      repo: 'acme/live',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-live',
        channelId: 'C_LIVE',
        channelName: 'ctrl-live',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    const acct = makeAccount('acct-live', { accountName: 'LiveBot' });

    // 1. ChannelComposer receives { ok: false, error: 'is_archived', state } -> preserves draft, calls onStateUpdated, renders recovery button -> focus='channel'
    let receivedStateCount = 0;
    const composerFocusCalls = [];
    const compMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelComposer, props)),
      {
        subscriptionId: subA.id,
        channelId: 'C_LIVE',
        repo: 'acme/live',
        knownUsers: [],
        openTasks: [],
        userAuth: {
          authorized: true,
          userId: 'U_LIVE_HUMAN',
          displayName: 'Alice',
          teamId: 'T_LIVE',
          scopes: ['chat:write', 'files:write'],
        },
        callUiTool: async (name) => {
          if (name === 'ui_channel_send_message') {
            return {
              ok: false,
              slackError: 'is_archived',
              errorScope: 'channel',
              error: '目标 Slack 频道已归档，无法发送消息 (is_archived)',
              state: {
                config: { repos: [], subscriptions: [subA], channelAccounts: [acct] },
                channelCursors: [
                  {
                    subscription_id: subA.id,
                    provider: 'slack',
                    channel_id: 'C_LIVE',
                    last_error: '目标 Slack 频道已归档，无法发送消息 (is_archived)',
                  },
                ],
                channelRuntimeStatus: {},
              },
            };
          }
          return {};
        },
        onStateUpdated: () => {
          receivedStateCount += 1;
        },
        onOpenChannelSettings: (focus) => {
          composerFocusCalls.push(focus);
        },
        onSent: () => {
          throw new Error('onSent should not be called on failed send');
        },
      }
    );
    await compMounted.settle(10);

    const textarea = compMounted.findAll((el) => el.tag === 'textarea')[0];
    compMounted.changeValue(textarea, 'important unsent draft');
    const sendBtn = compMounted.findAll(
      (el) => el.tag === 'button' && compMounted.textOf(el).includes('发送')
    )[0];
    assert.ok(sendBtn, 'Expected Send button');
    compMounted.clickElement(sendBtn);
    await compMounted.settle(20);

    assert.equal(receivedStateCount, 1);
    const textareaAfter = compMounted.findAll((el) => el.tag === 'textarea')[0];
    assert.equal(textareaAfter.props.value, 'important unsent draft');
    assert.match(compMounted.textOf(), /目标 Slack 频道已归档/);
    const switchChanBtn = compMounted.findAll(
      (el) => el.tag === 'button' && compMounted.textOf(el).includes('切换 / 新建频道')
    )[0];
    assert.ok(switchChanBtn, 'Expected inline 切换 / 新建频道 recovery CTA');
    compMounted.clickElement(switchChanBtn);
    assert.deepEqual(composerFocusCalls, ['channel']);
    compMounted.unmount();

    // 2. ChannelMessagesView syncs channelCursor / accountRuntime on poll and attaches recovery CTA on syncWarning (deduped)
    const seedMsg = {
      subscription_id: subA.id,
      provider: 'slack',
      channel_id: 'C_LIVE',
      message_id: '1700.0',
      thread_id: '',
      sender_id: 'U_LIVE',
      sender_name: 'Alice',
      senderAvatarDataUrl: '',
      bot_id: '',
      is_bot: false,
      isSelfBot: false,
      direction: 'inbound',
      text: 'seed message',
      created_at_ms: 1700000000,
      replyCount: 0,
      latestReplyAtMs: 0,
      linkedTask: null,
      inboxStatus: '',
      inboxId: null,
      inboxError: '',
      attachments: [],
    };
    const syncPatches = [];
    const viewFocusCalls = [];
    let pollStep = 0;
    const msgMounted = ui.__mount(
      (props) => wrapProviders(ui, ui.createElement(ui.ChannelMessagesView, props)),
      {
        repo: 'acme/live',
        subscriptions: [subA],
        controlSubscriptionId: subA.id,
        channelAccounts: [acct],
        channelScopeGaps: {},
        channelCursors: [],
        channelRuntimeStatus: {},
        inboxItems: [],
        tasks: [],
        active: true,
        callUiTool: async (name, args) => {
          if (name === 'ui_channel_list_messages') {
            pollStep += 1;
            if (args?.refresh) {
              return {
                subscriptionId: subA.id,
                provider: 'slack',
                channelId: 'C_LIVE',
                channelName: 'ctrl-live',
                messages: [seedMsg],
                knownUsers: [],
                channelCursor: {
                  subscription_id: subA.id,
                  provider: 'slack',
                  channel_id: 'C_LIVE',
                  cursor: '1700.1',
                  last_error: '对应的 Slack Bot 账号未激活 (account_inactive)',
                },
                accountRuntime: {
                  accountId: 'acct-live',
                  provider: 'slack',
                  transportMode: 'polling',
                  status: 'error',
                  lastError: '对应的 Slack Bot 账号未激活 (account_inactive)',
                },
                syncWarning: '对应的 Slack Bot 账号未激活 (account_inactive)',
              };
            }
            return {
              subscriptionId: subA.id,
              provider: 'slack',
              channelId: 'C_LIVE',
              channelName: 'ctrl-live',
              messages: [seedMsg],
              knownUsers: [],
              channelCursor:
                pollStep >= 2
                  ? {
                      subscription_id: subA.id,
                      provider: 'slack',
                      channel_id: 'C_LIVE',
                      cursor: '1700.1',
                      last_error: '未找到目标 Slack 频道 (channel_not_found)',
                    }
                  : null,
              accountRuntime: null,
              syncWarning: '',
            };
          }
          return {};
        },
        onOpenTask: () => {},
        onOpenChannelSettings: (_subId, focus) => {
          viewFocusCalls.push(focus);
        },
        onStateUpdated: () => {},
        onChannelHealthSync: (patch) => {
          syncPatches.push(patch);
        },
      }
    );

    // Wait >3.2s so initial + first 3s poll run
    await msgMounted.settle(3250);
    assert.ok(syncPatches.some((p) => p.channelCursor?.last_error?.includes('channel_not_found')));
    const switchChanBannerBtn = msgMounted.findAll(
      (el) => el.tag === 'button' && msgMounted.textOf(el).includes('切换 / 新建频道')
    )[0];
    assert.ok(switchChanBannerBtn, 'Expected live-synced connection banner recovery button');

    // Click 刷新 encountering account_inactive -> updates to Bot recovery CTA and dedupes identical syncWarning
    const refreshBtn = msgMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '从 Slack 同步最新消息'
    )[0];
    msgMounted.clickElement(refreshBtn);
    await msgMounted.settle(20);

    const botBannerBtns = msgMounted.findAll(
      (el) => el.tag === 'button' && msgMounted.textOf(el).includes('更换或新建 Bot')
    );
    assert.equal(botBannerBtns.length, 1, 'Identical syncWarning & connectionErrorText should be deduped');
    msgMounted.clickElement(botBannerBtns[0]);
    assert.deepEqual(viewFocusCalls, ['bot']);
    msgMounted.unmount();
  } finally {
    ui?.__unmountAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
