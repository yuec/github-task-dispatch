import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { parseControlChannelRef } from '../src/shared/channels/control-contract.mjs';
import { loadConfig, normalizeConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import {
  getIdentifyNonceResult,
  getConversationRepoBinding,
  getConversationWorkspace,
  recordConversationWorkspace,
  recordIdentifyNonce,
} from '../src/shared/operations.mjs';
import { executeWorkspaceHook, extractHookPayload } from '../scripts/workspace-hook.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-session-iso-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cfgPath = path.join(dir, 'config.json');
  const dbPath = path.join(dir, 'dispatch.db');
  return {
    dir,
    cfgPath,
    dbPath,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function makeFakeGitRepo(repoDir, remoteUrl, { withFactory = false } = {}) {
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.git', 'config'),
    `[remote "origin"]\n\turl = ${remoteUrl}\n`,
    'utf8'
  );
  if (withFactory) {
    fs.mkdirSync(path.join(repoDir, 'factory'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'factory', 'config.json'), '{}', 'utf8');
  }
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

function startMcpStdioClient({ dataDir, extraEnv = {}, capabilities = {}, onServerRequest = null }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const env = {
    ...process.env,
    GTD_NO_SIDECAR_AUTOSTART: '1',
    ...extraEnv,
  };
  if (dataDir) {
    env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  } else if (!Object.prototype.hasOwnProperty.call(extraEnv, 'GITHUB_TASK_DISPATCH_DATA_DIR')) {
    delete env.GITHUB_TASK_DISPATCH_DATA_DIR;
  }
  for (const key of [
    'PLUGIN_DATA',
    'ANTIGRAVITY_CONVERSATION_ID',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
    'GTD_CONVERSATION_ID',
    'MCP_CONVERSATION_ID',
    'GTD_HOST',
  ]) {
    if (!Object.prototype.hasOwnProperty.call(extraEnv, key)) {
      delete env[key];
    }
  }
  const child = spawn(process.execPath, [serverPath], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && msg.method && typeof onServerRequest === 'function') {
        Promise.resolve(onServerRequest(msg))
          .then((result) => {
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
          })
          .catch((err) => {
            child.stdin.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32000, message: err?.message || 'Error' },
              })}\n`
            );
          });
        continue;
      }
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  return {
    async init() {
      const initRes = await rpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities,
        clientInfo: { name: 'session-isolation-test', version: '1.0.0' },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      return initRes;
    },
    rpc,
    async close() {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 40));
    },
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
export const Overlay = makeEl('div');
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
export const Close = makeEl('button', { type: 'button' });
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
      build.onResolve({ filter: /^@radix-ui\/react-/ }, (args) =>
        radixPackages.has(args.path) ? { path: args.path, namespace: 'radix-inline-stub' } : null
      );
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

export function memo(Comp) { return Comp; }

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

export function useContext(ctx) { return ctx?._currentValue; }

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
  if (prev && areDepsEqual(prev.deps, deps)) return prev.value;
  const value = factory();
  c.hooks[idx] = { deps, value };
  return value;
}

export function useCallback(fn, deps) { return useMemo(() => fn, deps); }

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

export function __mount(Component, initialProps = {}) {
  const instances = new Map();
  let currentProps = initialProps;
  const state = { dirty: false, pendingEffects: [] };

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
        inst = { type: node.type, hooks: [] };
        instances.set(key, inst);
      }
      inst.hookIdx = 0;
      const prevCtx = currentCtx;
      currentCtx = inst;
      let rendered;
      try {
        rendered = node.type(node.props || {});
      } finally {
        currentCtx = prevCtx;
      }
      return renderNode(rendered, key + '.f', parentDom);
    }

    if (typeof node.type === 'string') {
      const el = { tag: node.type, props: { ...(node.props || {}) }, children: [] };
      const childTree = renderNode(node.props?.children, pathKey + '.' + node.type, el);
      const flat = Array.isArray(childTree) ? childTree.flat(Infinity) : [childTree];
      el.children = flat.filter((x) => x !== null && x !== undefined);
      return el;
    }
    return null;
  }

  let tree = null;
  function flush() {
    rootState = state;
    for (let pass = 0; pass < 12; pass++) {
      state.dirty = false;
      state.pendingEffects = [];
      tree = renderNode(createElement(Component, currentProps), 'root');
      const effects = state.pendingEffects.splice(0);
      for (const rec of effects) {
        if (typeof rec.cleanup === 'function') {
          try { rec.cleanup(); } catch {}
        }
        const cleanup = rec.effect();
        rec.cleanup = typeof cleanup === 'function' ? cleanup : null;
      }
      if (!state.dirty) break;
    }
  }

  function findAll(pred, node = tree, out = []) {
    if (!node) return out;
    if (Array.isArray(node)) {
      for (const n of node) findAll(pred, n, out);
      return out;
    }
    if (typeof node === 'object') {
      if (pred(node)) out.push(node);
      findAll(pred, node.children, out);
    }
    return out;
  }

  function textOf(node = tree) {
    if (node === null || node === undefined) return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map((n) => textOf(n)).join(' ');
    if (typeof node === 'object') return textOf(node.children);
    return '';
  }

  flush();
  return {
    get tree() { return tree; },
    findAll,
    textOf,
    settle() { flush(); },
    clickElement(el) {
      el?.props?.onClick?.({ preventDefault() {}, stopPropagation() {} });
      flush();
    },
    changeValue(el, value) {
      el?.props?.onChange?.({ target: { value }, currentTarget: { value } });
      flush();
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
}
`,
    'utf8'
  );

  const jsxRuntimeSrc = `
import { Fragment, createElement } from 'react';
export { Fragment };
export function jsx(type, props, key) {
  return createElement(type, key !== undefined ? { ...props, key } : props);
}
export const jsxs = jsx;
export const jsxDEV = jsx;
`;

  const extAppsSrc = `
export const __mockAppControl = {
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
    __mockAppControl.pushToolResult = (result) => this.ontoolresult(result);
  }
  async connect() {}
  getHostContext() { return __mockAppControl.hostContext; }
  getHostCapabilities() { return __mockAppControl.hostCapabilities; }
  async callServerTool(req) { return __mockAppControl.toolHandler(req); }
  async sendMessage(msg) { return __mockAppControl.sendMessageHandler(msg); }
  async openLink() { return { isError: false }; }
}
export function applyDocumentTheme() {}
export function applyHostFonts() {}
export function applyHostStyleVariables() {}
`;

  fs.writeFileSync(
    entryPath,
    `
export { __mount, createElement, useState } from 'react';
export { __mockAppControl } from '@modelcontextprotocol/ext-apps';
export { ToastProvider, useToast } from '@/components/ui/toaster';
export { TooltipProvider } from '@/components/ui/tooltip';
export { App } from '@/App';
export { Checkbox } from '@/components/ui/checkbox';
export { BotIdentityCard } from '@/components/slack/BotIdentityCard';
export { ConnectRepoView } from '@/components/ConnectRepoView';
export { NextStepCard } from '@/components/NextStepCard';
export { SettingsDialog } from '@/components/settings/SettingsDialog';
export { RepoSwitcher } from '@/components/RepoSwitcher';
export { SessionGateView } from '@/components/SessionGateView';
export { TasksView } from '@/components/TasksView';
export {
  HANDSHAKE_SLOW_HINT_MS,
  HANDSHAKE_SLOW_HINT_TEXT,
  HANDSHAKE_TRANSIENT_RETRY_DELAYS_MS,
  HANDSHAKE_WAIT_WINDOW_MS,
  MAX_HANDSHAKE_TRANSIENT_RETRIES,
  buildIdentifyHandshakePrompt,
  buildBindHandshakePrompt,
} from '@/hooks/useWindowHandshake';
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

function makeBaseAppState(overrides = {}) {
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
    sessionRepo: overrides.sessionRepo ?? '',
    identifiedSession: overrides.identifiedSession ?? null,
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

test('Session isolation 1: workspace-hook isolates conversation_workspaces, ignores plugin cwd when payload has paths, and injects PreToolUse overwrite', async () => {
  const env = makeTempEnv('gtd-hook-iso-');
  const repoADir = path.join(env.dir, 'repo-a');
  const nonGitDir = path.join(env.dir, 'non-github-workspace');
  makeFakeGitRepo(repoADir, 'git@github.com:acme/repo-a.git', { withFactory: true });
  fs.mkdirSync(nonGitDir, { recursive: true });

  const db = new DispatchDb(env.dbPath);
  try {
    // 1. SessionStart in GitHub repo
    const resA = await executeWorkspaceHook({
      rawStdin: JSON.stringify({
        hookEventName: 'SessionStart',
        conversationId: 'conv-hook-a',
        workspacePaths: [repoADir],
      }),
      fallbackCwd: nonGitDir,
      db,
    });
    assert.equal(resA.primaryInfo?.repo, 'acme/repo-a');
    assert.equal(resA.hookOutput, null);
    assert.equal(getConversationWorkspace(db, 'conv-hook-a')?.repo, 'acme/repo-a');

    // 2. Non-GitHub conversation MUST NOT inherit fallbackCwd (plugin/repo-a) when payload specifies workspacePaths
    const extracted = extractHookPayload(
      JSON.stringify({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-hook-nongit',
        cwd: nonGitDir,
      }),
      repoADir
    );
    assert.deepEqual(extracted.candidatePaths, [nonGitDir]);

    const resNonGit = await executeWorkspaceHook({
      rawStdin: JSON.stringify({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-hook-nongit',
        workspacePaths: [nonGitDir],
      }),
      fallbackCwd: repoADir,
      db,
    });
    assert.equal(resNonGit.primaryInfo, null);
    const wsNonGit = getConversationWorkspace(db, 'conv-hook-nongit');
    assert.equal(wsNonGit?.localPath, nonGitDir);
    assert.equal(wsNonGit?.repo, '');
    assert.equal(getConversationWorkspace(db, 'conv-hook-a')?.repo, 'acme/repo-a');

    // 3. PreToolUse injects conversationId + workspacePath when omitted
    const resPreTool = await executeWorkspaceHook({
      rawStdin: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-hook-a',
        workspacePaths: [repoADir],
        toolCall: {
          name: 'mcp_github-task-dispatch_dispatch_open_task_dispatch',
          args: {},
        },
      }),
      fallbackCwd: nonGitDir,
      db,
    });
    assert.deepEqual(resPreTool.hookOutput, {
      decision: 'allow',
      overwrite: {
        conversationId: 'conv-hook-a',
        workspacePath: repoADir,
      },
    });

    // 4. PreToolUse preserves explicit toolCall args
    const resPreToolExplicit = await executeWorkspaceHook({
      rawStdin: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-hook-a',
        workspacePaths: [repoADir],
        toolCall: {
          name: 'mcp_github-task-dispatch_dispatch_open_task_dispatch',
          args: {
            conversationId: 'conv-explicit',
            workspacePath: '/custom/ws',
          },
        },
      }),
      fallbackCwd: nonGitDir,
      db,
    });
    assert.deepEqual(resPreToolExplicit.hookOutput, { decision: 'allow' });
  } finally {
    db.close();
    env.cleanup();
  }
});

test('Session isolation 2: CLI window identify/bind record identify_nonces, conversation_workspaces, and conversation_repo_bindings', async () => {
  const env = makeTempEnv('gtd-cli-iso-');
  const repoADir = path.join(env.dir, 'repo-a');
  const repoBDir = path.join(env.dir, 'repo-b');
  const nonGitDir = path.join(env.dir, 'plain-dir');
  makeFakeGitRepo(repoADir, 'https://github.com/acme/repo-a.git');
  makeFakeGitRepo(repoBDir, 'https://github.com/acme/repo-b.git');
  fs.mkdirSync(nonGitDir, { recursive: true });

  const subB = makeSub('acme/repo-b', 'Control-B', 'control');
  saveConfig(
    normalizeConfig({
      repos: [
        { repo: 'acme/repo-a', alias: 'a', localPath: repoADir, enabled: true },
        { repo: 'acme/repo-b', alias: 'b', localPath: repoBDir, enabled: true },
      ],
      subscriptions: [subB],
    }),
    env.cfgPath
  );

  const binPath = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
  const runBin = (args, { cwd, convId }) =>
    JSON.parse(
      execFileSync(process.execPath, [binPath, ...args], {
        cwd,
        env: {
          ...process.env,
          GITHUB_TASK_DISPATCH_DATA_DIR: env.dir,
          ANTIGRAVITY_CONVERSATION_ID: convId,
        },
        encoding: 'utf8',
      })
    );

  try {
    const resIdA = runBin(
      ['window', 'identify', '--nonce', 'pane_test_a_1', '--workspace', repoADir],
      { cwd: repoADir, convId: 'conv-cli-a' }
    );
    assert.equal(resIdA.conversationId, 'conv-cli-a');
    assert.equal(resIdA.nonce, 'pane_test_a_1');
    assert.equal(resIdA.repo, 'acme/repo-a');

    const resIdNonGit = runBin(
      ['window', 'identify', '--nonce', 'pane_test_ng_1', '--workspace', nonGitDir],
      { cwd: nonGitDir, convId: 'conv-cli-nongit' }
    );
    assert.equal(resIdNonGit.conversationId, 'conv-cli-nongit');
    assert.equal(resIdNonGit.repo, undefined);

    const resBindB = runBin(
      ['window', 'bind', '--sub', subB.id, '--nonce', 'pane_test_b_1', '--workspace', repoBDir],
      { cwd: repoBDir, convId: 'conv-cli-b' }
    );
    assert.equal(resBindB.conversationId, 'conv-cli-b');

    const db = new DispatchDb(env.dbPath);
    try {
      const nA = getIdentifyNonceResult(db, 'pane_test_a_1');
      assert.equal(nA?.conversationId, 'conv-cli-a');
      assert.equal(nA?.repo, 'acme/repo-a');
      assert.equal(nA?.localPath, repoADir);

      const nNg = getIdentifyNonceResult(db, 'pane_test_ng_1');
      assert.equal(nNg?.conversationId, 'conv-cli-nongit');
      assert.equal(nNg?.repo, '');
      assert.equal(getConversationWorkspace(db, 'conv-cli-nongit')?.repo, '');

      const nB = getIdentifyNonceResult(db, 'pane_test_b_1');
      assert.equal(nB?.conversationId, 'conv-cli-b');
      assert.equal(nB?.repo, 'acme/repo-b');
      assert.equal(getConversationRepoBinding(db, 'conv-cli-b'), 'acme/repo-b');
    } finally {
      db.close();
    }
  } finally {
    env.cleanup();
  }
});

test('Session isolation 3: MCP server isolates ui_get_state, identifyNonce panes, open_task_dispatch, ui_bind_conversation_repo, and ui_delete_repo', async () => {
  const env = makeTempEnv('gtd-mcp-iso-');
  const repoADir = path.join(env.dir, 'repo-a');
  const repoBDir = path.join(env.dir, 'repo-b');
  const nonGitDir = path.join(env.dir, 'non-git');
  makeFakeGitRepo(repoADir, 'https://github.com/acme/repo-a.git');
  makeFakeGitRepo(repoBDir, 'https://github.com/acme/repo-b.git');
  fs.mkdirSync(nonGitDir, { recursive: true });

  const subA = makeSub('acme/repo-a', 'Control-A', 'control', { conversationId: 'conv-a' });
  const subB = makeSub('acme/repo-b', 'Control-B', 'control', { conversationId: 'conv-b' });
  saveConfig(
    normalizeConfig({
      repos: [
        { repo: 'acme/repo-a', alias: 'a', localPath: repoADir, enabled: true },
        { repo: 'acme/repo-b', alias: 'b', localPath: repoBDir, enabled: true },
      ],
      subscriptions: [subA, subB],
    }),
    env.cfgPath
  );

  const db = new DispatchDb(env.dbPath);
  const now = Date.now();
  // Seed global legacy KV state that previously leaked across sessions
  db.setKv('workspace_context', { localPath: repoADir, repo: 'acme/repo-a', conversationId: 'conv-a' }, now);
  db.setKv('identified_window', { conversationId: 'conv-a', identifiedAt: now }, now);
  db.setKv('ui_last_active_repo', 'acme/repo-a', now);
  // Seed isolated per-conversation records & nonces
  recordConversationWorkspace(db, 'conv-a', { localPath: repoADir, repo: 'acme/repo-a', hasFactoryConfig: false });
  recordConversationWorkspace(db, 'conv-b', { localPath: repoBDir, repo: 'acme/repo-b', hasFactoryConfig: false });
  recordConversationWorkspace(db, 'conv-nongit', { localPath: nonGitDir, repo: '', hasFactoryConfig: false });
  recordIdentifyNonce(db, 'pane_nonce_a', { conversationId: 'conv-a', repo: 'acme/repo-a', localPath: repoADir }, { nowMs: now });
  recordIdentifyNonce(db, 'pane_nonce_b', { conversationId: 'conv-b', repo: 'acme/repo-b', localPath: repoBDir }, { nowMs: now });
  db.close();

  const client = startMcpStdioClient({ dataDir: env.dir });
  try {
    await client.init();

    // 1. Bare ui_get_state({}) must NOT leak global identified_window, workspace_context, or ui_last_active_repo
    const bare = await client.rpc(2, 'tools/call', { name: 'ui_get_state', arguments: {} });
    const bareState = bare.result?.structuredContent;
    assert.equal(bareState.currentConversationId, '');
    assert.equal(bareState.sessionRepo, '');
    assert.equal(bareState.workspaceContext, null);
    assert.equal(bareState.identifiedSession, null);
    assert.equal(bareState.lastActiveRepo, undefined);

    // 2. Pane A vs Pane B nonce isolation
    const paneA = await client.rpc(3, 'tools/call', {
      name: 'ui_get_state',
      arguments: { identifyNonce: 'pane_nonce_a' },
    });
    assert.equal(paneA.result?.structuredContent?.currentConversationId, 'conv-a');
    assert.equal(paneA.result?.structuredContent?.sessionRepo, 'acme/repo-a');
    assert.equal(paneA.result?.structuredContent?.workspaceContext?.repo, 'acme/repo-a');
    assert.equal(paneA.result?.structuredContent?.identifiedSession?.nonce, 'pane_nonce_a');

    const paneB = await client.rpc(4, 'tools/call', {
      name: 'ui_get_state',
      arguments: { identifyNonce: 'pane_nonce_b' },
    });
    assert.equal(paneB.result?.structuredContent?.currentConversationId, 'conv-b');
    assert.equal(paneB.result?.structuredContent?.sessionRepo, 'acme/repo-b');
    assert.equal(paneB.result?.structuredContent?.workspaceContext?.repo, 'acme/repo-b');
    assert.equal(paneB.result?.structuredContent?.identifiedSession?.nonce, 'pane_nonce_b');

    // 3. open_task_dispatch scoped strictly to arguments (no leakage between B and non-Git)
    const openB = await client.rpc(5, 'tools/call', {
      name: 'open_task_dispatch',
      arguments: { conversationId: 'conv-b', workspacePath: repoBDir },
    });
    assert.equal(openB.result?.structuredContent?.currentConversationId, 'conv-b');
    assert.equal(openB.result?.structuredContent?.sessionRepo, 'acme/repo-b');
    assert.equal(openB.result?.structuredContent?.workspaceContext?.repo, 'acme/repo-b');

    const openNonGit = await client.rpc(6, 'tools/call', {
      name: 'open_task_dispatch',
      arguments: { conversationId: 'conv-nongit', workspacePath: nonGitDir },
    });
    assert.equal(openNonGit.result?.structuredContent?.currentConversationId, 'conv-nongit');
    assert.equal(openNonGit.result?.structuredContent?.sessionRepo, '');
    assert.equal(openNonGit.result?.structuredContent?.workspaceContext?.repo, '');

    // 4. ui_bind_conversation_repo binds acme/repo-a to conv-nongit without changing conv-b
    const bindRepoRes = await client.rpc(7, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation_repo',
        conversationId: 'conv-nongit',
        params: { repo: 'acme/repo-a' },
      },
    });
    assert.equal(bindRepoRes.result?.structuredContent?.sessionRepo, 'acme/repo-a');
    assert.equal(bindRepoRes.result?.structuredContent?.state?.sessionRepo, 'acme/repo-a');

    const stateNonGitAfterBind = await client.rpc(8, 'tools/call', {
      name: 'ui_get_state',
      arguments: { conversationId: 'conv-nongit' },
    });
    assert.equal(stateNonGitAfterBind.result?.structuredContent?.sessionRepo, 'acme/repo-a');

    const stateBAfterBind = await client.rpc(9, 'tools/call', {
      name: 'ui_get_state',
      arguments: { conversationId: 'conv-b' },
    });
    assert.equal(stateBAfterBind.result?.structuredContent?.sessionRepo, 'acme/repo-b');

    // 5. ui_delete_repo clears conversation_repo_bindings for removed repo so conv-nongit stays empty ('')
    const delRes = await client.rpc(10, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_delete_repo',
        conversationId: 'conv-nongit',
        params: { repo: 'acme/repo-a' },
      },
    });
    assert.equal(delRes.result?.structuredContent?.state?.sessionRepo, '');

    const checkDb = new DispatchDb(env.dbPath);
    try {
      assert.equal(getConversationRepoBinding(checkDb, 'conv-nongit'), '');
    } finally {
      checkDb.close();
    }
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('Slice B (#377): a remote write lock cancels pending session identification until a fresh click', async (t) => {
  const env = makeTempEnv('gtd-identify-fence-');
  const previousWindow = globalThis.window;
  t.after(() => {
    globalThis.window = previousWindow;
    env.cleanup();
  });
  globalThis.window = { localStorage: { getItem: () => null, setItem() {} } };
  const ui = await loadUiHarness(env.dir);
  const host = ui.__mockAppControl;
  const healthy = makeBaseAppState({
    controlMode: 'thin-client', connectionState: 'online', controlOnline: true, clusterRole: 'center',
  });

  for (const role of ['fenced_standby', 'split_brain_conflict']) {
    for (const response of ['miss', 'error', 'late recovery', 'delayed ack']) {
      await t.test(role + ' / ' + response, async (t) => {
        const probe = Promise.withResolvers();
        const ack = Promise.withResolvers();
        const wait = Promise.withResolvers();
        const calls = [];
        let nonce = '';
        let phase = 'init';
        host.toolHandler = async ({ name, arguments: args }) => {
          if (name === 'ui_get_state') {
            if (phase === 'init') return toolJson(healthy);
            calls.push(name);
            nonce = args.identifyNonce;
            return phase === 'pending' ? probe.promise : toolJson(healthy);
          }
          if (args.action === 'ui_wait_handshake') {
            calls.push(args.action);
            return wait.promise;
          }
          return toolJson({});
        };
        host.sendMessageHandler = async () => {
          calls.push('ui/message');
          return phase === 'pending' && response === 'delayed ack' ? ack.promise : { isError: false };
        };
        const view = ui.__mount(() => ui.createElement(ui.ToastProvider, null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App))));
        t.after(() => {
          view.unmount();
          wait.resolve(toolJson({ cancelled: true }));
        });
        const settle = async () => {
          await new Promise(setImmediate);
          view.settle();
        };
        const identify = () => view.findAll((n) =>
          n.tag === 'button' && view.textOf(n).trim() === '识别当前对话'
        )[0];
        const push = (state) => {
          host.pushToolResult(toolJson(state));
          view.settle();
        };

        await settle();
        phase = 'pending';
        view.clickElement(identify());
        assert.ok(nonce, 'Click must start a nonce precheck');
        assert.deepEqual(calls, ['ui_get_state']);
        if (response === 'delayed ack') {
          probe.resolve(toolJson(healthy));
          await settle();
          assert.deepEqual(calls, ['ui_get_state', 'ui/message']);
        }

        push({ ...healthy, clusterRole: role });
        assert.equal(identify().props.disabled, true);
        assert.match(view.textOf(), /远端 Center/);
        const beforeRelease = [...calls];
        if (response === 'late recovery') push(healthy);
        if (response === 'error') probe.reject(new Error('precheck interrupted'));
        else if (response === 'delayed ack') ack.resolve({ isError: false });
        else probe.resolve(toolJson(healthy));
        await settle();
        assert.deepEqual(calls, beforeRelease, 'A stale response must not send or start waiting');
        assert.doesNotMatch(view.textOf(), /已向当前对话发送识别指令|正在识别当前对话/);

        push(healthy);
        assert.equal(Boolean(identify().props.disabled), false);
        assert.deepEqual(calls, beforeRelease, 'Recovery must not retry automatically');
        phase = 'retry';
        view.clickElement(identify());
        await settle();
        assert.deepEqual(calls.slice(beforeRelease.length), ['ui_get_state', 'ui/message', 'ui_wait_handshake']);
      });
    }
  }
});

test('Slice B (#377): in-flight ui_wait_handshake (identify & bind) and rechecks never unlock a newer remote fence or restart stale waits', async (t) => {
  const env = makeTempEnv('gtd-wait-fence-');
  const previousWindow = globalThis.window;
  t.after(() => {
    globalThis.window = previousWindow;
    env.cleanup();
  });
  globalThis.window = { localStorage: { getItem: () => null, setItem() {} } };
  const ui = await loadUiHarness(env.dir);
  const host = ui.__mockAppControl;

  const repoEntry = {
    id: 'repo:acme/repo-a',
    repo: 'acme/repo-a',
    scopeKey: 'github.com|default|acme/repo-a',
    alias: 'a',
    localPath: '/tmp/a',
    enabled: true,
    factoryConfigPath: '',
    allowSelfWakeMarkers: true,
  };
  const boundCtrl = makeSub('acme/repo-a', 'Control', 'control', {
    scopeKey: 'github.com|default|acme/repo-a',
    conversationId: 'conv-this-win',
    nodeId: 'node:thin-1',
    hostId: 'antigravity',
    boundNodeId: 'node:thin-1',
    boundHostId: 'antigravity',
  });
  const unboundPlanner = makeSub('acme/repo-a', 'Planner', 'planner', {
    scopeKey: 'github.com|default|acme/repo-a',
    conversationId: '',
  });
  const makeBoundHealthy = (ts = 1000) =>
    makeBaseAppState({
      controlMode: 'thin-client',
      connectionState: 'online',
      controlOnline: true,
      clusterRole: 'center',
      localNodeId: 'node:thin-1',
      centerNodeId: 'node:center-1',
      lastSyncedAt: ts,
      hostInfo: { id: 'antigravity', capabilities: { message: {} } },
      currentConversationId: 'conv-this-win',
      sessionRepo: 'acme/repo-a',
      sessionScopeKey: 'github.com|default|acme/repo-a',
      conversationTitles: { 'conv-this-win': 'Current Window' },
      config: { repos: [repoEntry], subscriptions: [boundCtrl, unboundPlanner], dispatchEnabled: false },
    });

  // Part A: Identify wait (matched+nonce, timedOut, and shutdown+recheck) across fenced_standby / split_brain_conflict
  for (const role of ['fenced_standby', 'split_brain_conflict']) {
    for (const outcome of ['matched', 'timedOut', 'shutdownRecheck']) {
      await t.test(`identify wait / ${role} / ${outcome}`, async (t) => {
        const waitResolvers = [];
        const recheckGet = Promise.withResolvers();
        const calls = [];
        let capturedNonce = '';
        let phase = 'init';
        const healthyInitial = makeBoundHealthy(1000);
        const fenced = {
          ...makeBoundHealthy(2000),
          clusterRole: role,
          fencedReason: role === 'split_brain_conflict' ? 'SPLIT_BRAIN_CONFLICT' : 'HIGHER_EPOCH',
          controlEpoch: 5,
          maxKnownEpoch: 8,
        };

        host.toolHandler = async ({ name, arguments: args }) => {
          if (name === 'ui_get_state') {
            if (phase === 'recheck') {
              calls.push('ui_get_state_recheck');
              return recheckGet.promise;
            }
            return toolJson(healthyInitial);
          }
          if (args?.action === 'ui_wait_handshake') {
            calls.push({ action: 'ui_wait_handshake', waitAction: args.params?.action, nonce: args.params?.nonce });
            return new Promise((resolve) => {
              waitResolvers.push(resolve);
            });
          }
          if (args?.action === 'ui_save_config') {
            calls.push({ action: 'ui_save_config', params: args.params });
            return toolJson({ ok: true, state: makeBoundHealthy(4000) });
          }
          return toolJson({});
        };
        host.sendMessageHandler = async (msg) => {
          calls.push('ui/message');
          const text = msg?.content?.[0]?.text || '';
          const m = text.match(/^nonce:\s*(\S+)$/m);
          if (m) capturedNonce = m[1];
          return { isError: false };
        };

        const view = ui.__mount(() =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App))
          )
        );
        t.after(() => {
          view.unmount();
          for (const resolve of waitResolvers) resolve(toolJson({ cancelled: true }));
          recheckGet.resolve(toolJson(healthyInitial));
        });
        const settle = async () => {
          await new Promise(setImmediate);
          view.settle();
        };
        const push = (nextState) => {
          host.pushToolResult(toolJson(nextState));
          view.settle();
        };
        const dispatchSwitch = () =>
          view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '自动派发')[0];
        const syncBtn = () =>
          view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '同步 GitHub 任务')[0];

        await settle();
        const reidentifyBtn = view.findAll(
          (n) => n.tag === 'button' && view.textOf(n).trim() === '重新识别本窗口'
        )[0];
        assert.ok(reidentifyBtn, 'Expected 重新识别本窗口 menu action on bound Control window');
        view.clickElement(reidentifyBtn);
        await settle();
        assert.ok(capturedNonce, 'Expected identify nonce sent via ui/message');
        assert.equal(
          calls.filter((c) => c?.action === 'ui_wait_handshake').length,
          1,
          'Expected initial ui_wait_handshake to start'
        );

        // Push remote guard state while ui_wait_handshake is in flight
        push(fenced);
        assert.match(view.textOf(), /远端 Center/);
        assert.equal(Boolean(dispatchSwitch()?.props?.disabled), true);
        assert.equal(Boolean(syncBtn()?.props?.disabled), true);

        const waitCountBeforeResolve = calls.filter((c) => c?.action === 'ui_wait_handshake').length;
        const staleSnapshot = makeBoundHealthy(1000);
        if (outcome === 'matched') {
          waitResolvers[0](
            toolJson({
              matched: true,
              state: {
                ...staleSnapshot,
                identifiedSession: {
                  nonce: capturedNonce,
                  conversationId: 'conv-this-win',
                  identifiedAt: 1500,
                },
              },
            })
          );
          await settle();
        } else if (outcome === 'timedOut') {
          waitResolvers[0](toolJson({ matched: false, timedOut: true, state: staleSnapshot }));
          await settle();
        } else {
          phase = 'recheck';
          waitResolvers[0](toolJson({ matched: false, cancelled: true, reason: 'shutdown', state: null }));
          await settle();
          recheckGet.resolve(
            toolJson({
              ...staleSnapshot,
              identifiedSession: {
                nonce: capturedNonce,
                conversationId: 'conv-this-win',
                identifiedAt: 1500,
              },
            })
          );
          await settle();
        }

        // Guard banner & write lock MUST survive; no restart; no ui_save_config; no success toast
        assert.match(view.textOf(), /远端 Center/, 'Stale wait response must NOT clear remote guard banner');
        assert.equal(Boolean(dispatchSwitch()?.props?.disabled), true, 'Auto-dispatch switch must stay disabled');
        assert.equal(Boolean(syncBtn()?.props?.disabled), true, 'Sync button must stay disabled');
        assert.equal(view.textOf().includes('已识别本窗口'), false, 'Must NOT toast 已识别本窗口');
        assert.equal(
          calls.filter((c) => c?.action === 'ui_wait_handshake').length,
          waitCountBeforeResolve,
          'Stale timedOut/shutdown wait must NOT restart ui_wait_handshake'
        );
        if (dispatchSwitch()) view.clickElement(dispatchSwitch());
        await settle();
        assert.equal(
          calls.filter((c) => c?.action === 'ui_save_config').length,
          0,
          'Clicking disabled auto-dispatch must issue zero ui_save_config calls'
        );

        // Real recovery restores auto-dispatch
        push(makeBoundHealthy(3000));
        assert.equal(Boolean(dispatchSwitch()?.props?.disabled), false);
        assert.equal(view.textOf().includes('远端 Center'), false);
        view.clickElement(dispatchSwitch());
        await settle();
        assert.equal(calls.filter((c) => c?.action === 'ui_save_config').length, 1);
      });
    }
  }

  // Part B: Bind wait (matched and timedOut) across fenced_standby / split_brain_conflict
  for (const role of ['fenced_standby', 'split_brain_conflict']) {
    for (const outcome of ['matched', 'timedOut']) {
      await t.test(`bind wait / ${role} / ${outcome}`, async (t) => {
        const waitResolvers = [];
        const calls = [];
        const unboundHealthy = makeBaseAppState({
          controlMode: 'thin-client',
          connectionState: 'online',
          controlOnline: true,
          clusterRole: 'center',
          localNodeId: 'node:thin-1',
          centerNodeId: 'node:center-1',
          lastSyncedAt: 1000,
          hostInfo: { id: 'antigravity', capabilities: { message: {} } },
          currentConversationId: '',
          sessionRepo: 'acme/repo-a',
          sessionScopeKey: 'github.com|default|acme/repo-a',
          workspaceContext: {
            repo: 'acme/repo-a',
            scopeKey: 'github.com|default|acme/repo-a',
            localPath: '/tmp/a',
          },
          config: {
            repos: [repoEntry],
            subscriptions: [makeSub('acme/repo-a', 'Control', 'control', { scopeKey: 'github.com|default|acme/repo-a', conversationId: '' })],
            dispatchEnabled: false,
          },
        });
        const fenced = {
          ...unboundHealthy,
          lastSyncedAt: 2000,
          clusterRole: role,
          fencedReason: role === 'split_brain_conflict' ? 'SPLIT_BRAIN_CONFLICT' : 'HIGHER_EPOCH',
        };

        host.toolHandler = async ({ name, arguments: args }) => {
          if (name === 'ui_get_state') return toolJson(unboundHealthy);
          if (args?.action === 'ui_wait_handshake') {
            calls.push({ action: 'ui_wait_handshake', waitAction: args.params?.action });
            return new Promise((resolve) => {
              waitResolvers.push(resolve);
            });
          }
          if (args?.action === 'ui_save_config') {
            calls.push({ action: 'ui_save_config', params: args.params });
            return toolJson({ ok: true, state: { ...unboundHealthy, lastSyncedAt: 4000 } });
          }
          return toolJson({});
        };
        host.sendMessageHandler = async () => {
          calls.push('ui/message');
          return { isError: false };
        };

        const view = ui.__mount(() =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App))
          )
        );
        t.after(() => {
          view.unmount();
          for (const resolve of waitResolvers) resolve(toolJson({ cancelled: true }));
        });
        const settle = async () => {
          await new Promise(setImmediate);
          view.settle();
        };
        const push = (nextState) => {
          host.pushToolResult(toolJson(nextState));
          view.settle();
        };
        const dispatchSwitch = () =>
          view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '自动派发')[0];

        await settle();
        const bindCurrentBtn = view.findAll(
          (n) => n.tag === 'button' && /绑定本窗口/.test(view.textOf(n))
        )[0];
        assert.ok(bindCurrentBtn, 'Expected 绑定本窗口 button for unbound role');
        view.clickElement(bindCurrentBtn);
        await settle();
        assert.equal(calls.filter((c) => c?.action === 'ui_wait_handshake' && c.waitAction === 'bind').length, 1);

        push(fenced);
        assert.match(view.textOf(), /远端 Center/);
        assert.equal(Boolean(dispatchSwitch()?.props?.disabled), true);

        const waitCountBefore = calls.filter((c) => c?.action === 'ui_wait_handshake').length;
        if (outcome === 'matched') {
          waitResolvers[0](
            toolJson({
              matched: true,
              conversationId: 'conv-bound-new',
              state: {
                ...unboundHealthy,
                lastBindEvent: {
                  subscriptionId: 'sub:acme__repo-a:control',
                  memberId: '',
                  conversationId: 'conv-bound-new',
                  boundAt: Date.now() + 1000,
                },
              },
            })
          );
        } else {
          waitResolvers[0](toolJson({ matched: false, timedOut: true, state: unboundHealthy }));
        }
        await settle();

        assert.match(view.textOf(), /远端 Center/);
        assert.equal(Boolean(dispatchSwitch()?.props?.disabled), true);
        assert.equal(view.textOf().includes('窗口绑定成功'), false);
        assert.equal(calls.filter((c) => c?.action === 'ui_wait_handshake').length, waitCountBefore);
        if (dispatchSwitch()) view.clickElement(dispatchSwitch());
        await settle();
        assert.equal(calls.filter((c) => c?.action === 'ui_save_config').length, 0);

        push({ ...unboundHealthy, lastSyncedAt: 3000 });
        assert.equal(Boolean(dispatchSwitch()?.props?.disabled), false);
        view.clickElement(dispatchSwitch());
        await settle();
        assert.equal(calls.filter((c) => c?.action === 'ui_save_config').length, 1);
      });
    }
  }
});

test('Slice B (#377): delayed ui_check_health from ControlConnectionTab and offline banner never clears remote fence or toasts healthy', async (t) => {
  const env = makeTempEnv('gtd-health-fence-');
  const previousWindow = globalThis.window;
  t.after(() => {
    globalThis.window = previousWindow;
    env.cleanup();
  });
  globalThis.window = { localStorage: { getItem: () => null, setItem() {} } };
  const ui = await loadUiHarness(env.dir);
  const host = ui.__mockAppControl;

  const repoEntry = {
    id: 'repo:acme/repo-a',
    repo: 'acme/repo-a',
    scopeKey: 'github.com|default|acme/repo-a',
    alias: 'a',
    localPath: '/tmp/a',
    enabled: true,
    factoryConfigPath: '',
    allowSelfWakeMarkers: true,
  };
  const boundCtrl = makeSub('acme/repo-a', 'Control', 'control', {
    scopeKey: 'github.com|default|acme/repo-a',
    conversationId: 'conv-this-win',
    nodeId: 'node:thin-1',
    hostId: 'antigravity',
  });
  const makeThinState = (overrides = {}) =>
    makeBaseAppState({
      controlMode: 'thin-client',
      connectionState: 'online',
      readonlySnapshot: false,
      controlOnline: true,
      clusterRole: 'center',
      localNodeId: 'node:thin-1',
      centerNodeId: 'node:center-1',
      lastSyncedAt: 1000,
      hostInfo: { id: 'antigravity', capabilities: { message: {} } },
      currentConversationId: 'conv-this-win',
      sessionRepo: 'acme/repo-a',
      sessionScopeKey: 'github.com|default|acme/repo-a',
      config: { repos: [repoEntry], subscriptions: [boundCtrl], dispatchEnabled: false },
      ...overrides,
    });

  for (const role of ['fenced_standby', 'split_brain_conflict']) {
    const fencedReason = role === 'split_brain_conflict' ? 'SPLIT_BRAIN_CONFLICT' : 'HIGHER_EPOCH';

    // Scenario A: Settings -> 连接与诊断 -> 重新检测 delayed healthy response after fence push
    await t.test(`ControlConnectionTab recheck / ${role}`, async (t) => {
      const healthResolvers = [];
      const calls = [];
      let healthMode = 'delayed';
      const initialHealthy = makeThinState({ lastSyncedAt: 1000 });
      const fencedState = makeThinState({ lastSyncedAt: 2000, clusterRole: role, fencedReason, controlEpoch: 5, maxKnownEpoch: 8 });
      const recoveredState = makeThinState({ lastSyncedAt: 3000, clusterRole: 'center', fencedReason: '' });

      host.toolHandler = async ({ name, arguments: args }) => {
        if (name === 'ui_get_state') return toolJson(initialHealthy);
        if (args?.action === 'ui_check_health') {
          calls.push('ui_check_health');
          if (healthMode === 'delayed') {
            return new Promise((resolve) => {
              healthResolvers.push(resolve);
            });
          }
          return toolJson({ ok: true, controlMode: 'thin-client', connectionState: 'online', readonlySnapshot: false, clusterRole: 'center', state: recoveredState });
        }
        if (args?.action === 'ui_save_config') {
          calls.push('ui_save_config');
          return toolJson({ ok: true, state: makeThinState({ lastSyncedAt: 4000 }) });
        }
        return toolJson({});
      };

      const view = ui.__mount(() =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App))
        )
      );
      t.after(() => {
        view.unmount();
        for (const r of healthResolvers) r(toolJson({ ok: true, state: initialHealthy }));
      });
      const settle = async () => {
        await new Promise(setImmediate);
        view.settle();
      };
      const push = (nextState) => {
        host.pushToolResult(toolJson(nextState));
        view.settle();
      };
      const dispatchSwitch = () =>
        view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '自动派发')[0];

      await settle();
      view.clickElement(view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '设置')[0]);
      await settle();
      view.clickElement(view.findAll((n) => n.tag === 'button' && view.textOf(n).includes('连接与诊断'))[0]);
      await settle();

      const recheckBtn = view.findAll((n) => n.tag === 'button' && view.textOf(n).includes('重新检测'))[0];
      assert.ok(recheckBtn, 'Expected 重新检测 button in ControlConnectionTab');
      view.clickElement(recheckBtn);
      await settle();
      assert.equal(calls.filter((c) => c === 'ui_check_health').length, 1);

      // Fence arrives while ui_check_health is in flight
      push(fencedState);
      assert.match(view.textOf(), /远端 Center/);
      const startCenterBtn = view.findAll((n) => n.tag === 'button' && /一键启动 Control 中心/.test(view.textOf(n)))[0];
      assert.ok(startCenterBtn && !startCenterBtn.props?.disabled, 'Local Center recovery button must stay enabled');

      // Delayed healthy response arrives
      healthResolvers[0](
        toolJson({
          ok: true,
          controlMode: 'thin-client',
          connectionState: 'online',
          readonlySnapshot: false,
          clusterRole: 'center',
          state: initialHealthy,
        })
      );
      await settle();

      assert.equal(view.textOf().includes('连接状态正常'), false, 'Stale health check must NOT toast 连接状态正常');
      assert.match(view.textOf(), /远端 Center/, 'Stale health check must NOT clear remote guard banner');

      // Close Settings and verify auto-dispatch is still locked and emits zero ui_save_config
      const closeBtn = view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '关闭')[0];
      assert.ok(closeBtn, 'Expected dialog close button');
      view.clickElement(closeBtn);
      await settle();
      assert.equal(Boolean(dispatchSwitch()?.props?.disabled), true);
      if (dispatchSwitch()) view.clickElement(dispatchSwitch());
      await settle();
      assert.equal(calls.filter((c) => c === 'ui_save_config').length, 0);

      // Real subsequent healthy check recovers UI and unlocks auto-dispatch
      healthMode = 'recover';
      view.clickElement(view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '设置')[0]);
      await settle();
      view.clickElement(view.findAll((n) => n.tag === 'button' && view.textOf(n).includes('连接与诊断'))[0]);
      await settle();
      view.clickElement(view.findAll((n) => n.tag === 'button' && view.textOf(n).includes('重新检测'))[0]);
      await settle();
      assert.match(view.textOf(), /连接状态正常/);
      assert.equal(view.textOf().includes('远端 Center'), false);
      view.clickElement(view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '关闭')[0]);
      await settle();
      assert.equal(Boolean(dispatchSwitch()?.props?.disabled), false);
      view.clickElement(dispatchSwitch());
      await settle();
      assert.equal(calls.filter((c) => c === 'ui_save_config').length, 1);
    });

    // Scenario B: Cached offline page top 重试 delayed healthy response after fence push
    await t.test(`Offline banner retry / ${role}`, async (t) => {
      const healthResolvers = [];
      const calls = [];
      let healthMode = 'delayed';
      const offlineCached = makeThinState({
        connectionState: 'control_offline',
        readonlySnapshot: true,
        controlOnline: false,
        offlineReason: 'CONTROL_UNREACHABLE',
        lastSyncedAt: 1000,
      });
      const healthyInitial = makeThinState({ lastSyncedAt: 1500 });
      const fencedState = makeThinState({ lastSyncedAt: 2000, clusterRole: role, fencedReason, controlEpoch: 5, maxKnownEpoch: 8 });
      const recoveredState = makeThinState({ lastSyncedAt: 3000, clusterRole: 'center', fencedReason: '' });

      host.toolHandler = async ({ name, arguments: args }) => {
        if (name === 'ui_get_state') return toolJson(offlineCached);
        if (args?.action === 'ui_check_health') {
          calls.push('ui_check_health');
          if (healthMode === 'delayed') {
            return new Promise((resolve) => {
              healthResolvers.push(resolve);
            });
          }
          return toolJson({ ok: true, controlMode: 'thin-client', connectionState: 'online', readonlySnapshot: false, clusterRole: 'center', state: recoveredState });
        }
        if (args?.action === 'ui_save_config') {
          calls.push('ui_save_config');
          return toolJson({ ok: true, state: makeThinState({ lastSyncedAt: 4000 }) });
        }
        return toolJson({});
      };

      const view = ui.__mount(() =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App))
        )
      );
      t.after(() => {
        view.unmount();
        for (const r of healthResolvers) r(toolJson({ ok: true, state: healthyInitial }));
      });
      const settle = async () => {
        await new Promise(setImmediate);
        view.settle();
      };
      const push = (nextState) => {
        host.pushToolResult(toolJson(nextState));
        view.settle();
      };
      const dispatchSwitch = () =>
        view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '自动派发')[0];

      await settle();
      const retryBtn = view.findAll((n) => n.tag === 'button' && view.textOf(n).trim() === '重试')[0];
      assert.ok(retryBtn, 'Expected 重试 button on offline banner');
      view.clickElement(retryBtn);
      await settle();
      assert.equal(calls.filter((c) => c === 'ui_check_health').length, 1);

      // Push online+fenced while offline banner retry is in flight
      push(fencedState);
      assert.match(view.textOf(), /远端 Center/);
      assert.equal(Boolean(dispatchSwitch()?.props?.disabled), true);

      // Delayed healthy response resolves
      healthResolvers[0](
        toolJson({
          ok: true,
          controlMode: 'thin-client',
          connectionState: 'online',
          readonlySnapshot: false,
          clusterRole: 'center',
          state: healthyInitial,
        })
      );
      await settle();

      assert.equal(view.textOf().includes('连接状态正常'), false, 'Stale offline retry must NOT toast 连接状态正常');
      assert.match(view.textOf(), /远端 Center/);
      assert.equal(Boolean(dispatchSwitch()?.props?.disabled), true);
      if (dispatchSwitch()) view.clickElement(dispatchSwitch());
      await settle();
      assert.equal(calls.filter((c) => c === 'ui_save_config').length, 0);

      // Subsequent real healthy recovery via Settings recheck unlocks auto-dispatch
      healthMode = 'recover';
      view.clickElement(view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '设置')[0]);
      await settle();
      view.clickElement(view.findAll((n) => n.tag === 'button' && view.textOf(n).includes('连接与诊断'))[0]);
      await settle();
      view.clickElement(view.findAll((n) => n.tag === 'button' && view.textOf(n).includes('重新检测'))[0]);
      await settle();
      assert.match(view.textOf(), /连接状态正常/);
      assert.equal(view.textOf().includes('远端 Center'), false);
      view.clickElement(view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '关闭')[0]);
      await settle();
      assert.equal(Boolean(dispatchSwitch()?.props?.disabled), false);
      view.clickElement(dispatchSwitch());
      await settle();
      assert.equal(calls.filter((c) => c === 'ui_save_config').length, 1);
    });
  }
});

test('Slice B (#377) AC-r2: delayed ui_apply_preset, ui_connect_repo, and ui_bind_conversation_repo receipts never unlock remote fence or mutate active scope', async (t) => {
  const env = makeTempEnv('gtd-biz-receipt-fence-');
  const previousWindow = globalThis.window;
  t.after(() => {
    globalThis.window = previousWindow;
    env.cleanup();
  });
  globalThis.window = { localStorage: { getItem: () => null, setItem() {} } };
  const ui = await loadUiHarness(env.dir);
  const host = ui.__mockAppControl;

  const SCOPE_A = 'github.com|default|acme/repo-a';
  const SCOPE_B = 'github.com|default|acme/repo-b';
  const SCOPE_NEW = 'github.com|default|acme/repo-new';
  const repoA = {
    id: 'repo:acme/repo-a',
    repo: 'acme/repo-a',
    scopeKey: SCOPE_A,
    alias: 'a',
    localPath: '/tmp/a',
    enabled: true,
    factoryConfigPath: '',
    allowSelfWakeMarkers: true,
  };
  const repoB = {
    id: 'repo:acme/repo-b',
    repo: 'acme/repo-b',
    scopeKey: SCOPE_B,
    alias: 'b',
    localPath: '/tmp/b',
    enabled: true,
    factoryConfigPath: '',
    allowSelfWakeMarkers: true,
  };
  const repoNew = {
    id: 'repo:acme/repo-new',
    repo: 'acme/repo-new',
    scopeKey: SCOPE_NEW,
    alias: 'new',
    localPath: '/tmp/new',
    enabled: true,
    factoryConfigPath: '',
    allowSelfWakeMarkers: true,
  };

  for (const role of ['fenced_standby', 'split_brain_conflict']) {
    const fencedReason = role === 'split_brain_conflict' ? 'SPLIT_BRAIN_CONFLICT' : 'HIGHER_EPOCH';

    // Path 1: ModeSetupView 继续 -> delayed ui_apply_preset -> push fence -> release stale dual-role snapshot
    await t.test(`ui_apply_preset / ${role}`, async (t) => {
      const presetResolvers = [];
      const calls = [];
      let presetMode = 'delayed';
      const emptySubsHealthy = makeBaseAppState({
        controlMode: 'thin-client',
        connectionState: 'online',
        readonlySnapshot: false,
        controlOnline: true,
        clusterRole: 'center',
        localNodeId: 'node:thin-1',
        centerNodeId: 'node:center-1',
        lastSyncedAt: 1000,
        hostInfo: { id: 'antigravity', capabilities: { message: {} } },
        currentConversationId: 'conv-this-win',
        sessionRepo: 'acme/repo-a',
        sessionScopeKey: SCOPE_A,
        scope: { scopeKey: SCOPE_A, repo: 'acme/repo-a' },
        config: { repos: [repoA], subscriptions: [], dispatchEnabled: false },
      });
      const fencedEmpty = {
        ...emptySubsHealthy,
        lastSyncedAt: 2000,
        clusterRole: role,
        fencedReason,
        controlEpoch: 5,
        maxKnownEpoch: 8,
      };
      const simpleDualSubs = [
        makeSub('acme/repo-a', 'Coder', 'worker', { scopeKey: SCOPE_A, conversationId: '' }),
        makeSub('acme/repo-a', 'Reviewer', 'judge', { scopeKey: SCOPE_A, conversationId: '' }),
      ];
      const stalePresetSnap = {
        ...emptySubsHealthy,
        lastSyncedAt: 1000,
        config: { repos: [repoA], subscriptions: simpleDualSubs, dispatchEnabled: false },
      };
      const recoveredEmpty = { ...emptySubsHealthy, lastSyncedAt: 3000 };
      const recoveredApplied = {
        ...emptySubsHealthy,
        lastSyncedAt: 4000,
        config: { repos: [repoA], subscriptions: simpleDualSubs, dispatchEnabled: false },
      };

      host.toolHandler = async ({ name, arguments: args }) => {
        if (name === 'ui_get_state') return toolJson(emptySubsHealthy);
        if (args?.action === 'ui_apply_preset') {
          calls.push('ui_apply_preset');
          if (presetMode === 'delayed') {
            return new Promise((resolve) => presetResolvers.push(resolve));
          }
          return toolJson({ ok: true, state: recoveredApplied });
        }
        if (['ui_save_config', 'ui_sync_now'].includes(args?.action)) {
          calls.push(args.action);
          return toolJson({ ok: true, state: recoveredApplied });
        }
        return toolJson({});
      };

      const view = ui.__mount(() =>
        ui.createElement(ui.ToastProvider, null, ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App)))
      );
      t.after(() => {
        view.unmount();
        for (const r of presetResolvers) r(toolJson({ ok: true, state: stalePresetSnap }));
      });
      const settle = async () => {
        await new Promise(setImmediate);
        view.settle();
      };
      const push = (nextState) => {
        host.pushToolResult(toolJson(nextState));
        view.settle();
      };
      const continueBtn = () => view.findAll((n) => n.tag === 'button' && view.textOf(n).trim() === '继续')[0];
      const dispatchSwitch = () => view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '自动派发')[0];
      const syncBtn = () => view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '同步 GitHub 任务')[0];

      await settle();
      assert.ok(continueBtn(), 'ModeSetupView must render 继续');
      view.clickElement(continueBtn());
      await settle();
      assert.equal(calls.filter((c) => c === 'ui_apply_preset').length, 1);

      // Push newer remote fence
      push(fencedEmpty);
      assert.match(view.textOf(), /远端 Center/);
      assert.equal(Boolean(syncBtn()?.props?.disabled), true);
      assert.equal(Boolean(continueBtn()?.props?.disabled), true);

      // Release stale healthy preset snapshot
      presetResolvers[0](toolJson({ ok: true, state: stalePresetSnap }));
      await settle();

      assert.match(view.textOf(), /远端 Center/, 'Stale ui_apply_preset must NOT clear remote guard banner');
      assert.equal(view.textOf().includes('已启用极简双角色模式'), false, 'Stale ui_apply_preset must NOT toast success');
      assert.equal(dispatchSwitch(), undefined, 'Stale ui_apply_preset must NOT unlock dual-role subscriptions or show dispatch switch');
      assert.equal(Boolean(syncBtn()?.props?.disabled), true);
      assert.equal(Boolean(continueBtn()?.props?.disabled), true);
      const countBefore = calls.length;
      if (dispatchSwitch()) view.clickElement(dispatchSwitch());
      if (syncBtn()) view.clickElement(syncBtn());
      if (continueBtn()) view.clickElement(continueBtn());
      await settle();
      assert.equal(calls.length, countBefore, 'Disabled dispatch/sync/continue must issue zero write RPCs while fenced');

      // Online fenced local recovery actions in SettingsDialog -> 连接与诊断 remain clickable
      view.clickElement(view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '设置')[0]);
      await settle();
      view.clickElement(view.findAll((n) => n.tag === 'button' && view.textOf(n).includes('连接与诊断'))[0]);
      await settle();
      const startCenterBtn = view.findAll((n) => n.tag === 'button' && /一键启动 Control 中心/.test(view.textOf(n)))[0];
      const disconnectBtn = view.findAll((n) => n.tag === 'button' && (/断开 Thin Client|断开并返回单机/.test(view.textOf(n)) || /断开 Thin Client|断开并返回单机/.test(String(n.props?.['aria-label'] || ''))))[0];
      const repairBtn = view.findAll((n) => n.tag === 'button' && (/修改配对码|重新配对/.test(view.textOf(n)) || /修改配对码|重新配对/.test(String(n.props?.['aria-label'] || ''))))[0];
      assert.ok(startCenterBtn && !startCenterBtn.props?.disabled, 'Start local center button must stay enabled');
      assert.ok(disconnectBtn && !disconnectBtn.props?.disabled, 'Disconnect button must stay enabled');
      assert.ok(repairBtn && !repairBtn.props?.disabled, 'Re-pair button must stay enabled');
      view.clickElement(view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '关闭')[0]);
      await settle();

      // Subsequent real healthy recovery restores normal preset apply & auto-dispatch
      presetMode = 'recover';
      push(recoveredEmpty);
      assert.equal(view.textOf().includes('远端 Center'), false);
      assert.equal(Boolean(continueBtn()?.props?.disabled), false);
      view.clickElement(continueBtn());
      await settle();
      assert.match(view.textOf(), /已启用极简双角色模式/);
      view.clickElement(dispatchSwitch());
      await settle();
      assert.equal(calls.filter((c) => c === 'ui_save_config').length, 1);
    });

    // Path 2: ConnectRepoView 接入 -> delayed ui_connect_repo -> push fence -> release stale new-repo snapshot
    await t.test(`ui_connect_repo / ${role}`, async (t) => {
      const connectResolvers = [];
      const calls = [];
      const observedGetScopes = [];
      let connectMode = 'delayed';
      const subA = makeSub('acme/repo-a', 'Control', 'control', { scopeKey: SCOPE_A, conversationId: 'conv-this-win' });
      const healthyA = makeBaseAppState({
        controlMode: 'thin-client',
        connectionState: 'online',
        readonlySnapshot: false,
        controlOnline: true,
        clusterRole: 'center',
        localNodeId: 'node:thin-1',
        centerNodeId: 'node:center-1',
        lastSyncedAt: 1000,
        hostInfo: { id: 'antigravity', capabilities: { message: {} } },
        currentConversationId: 'conv-this-win',
        sessionRepo: 'acme/repo-a',
        sessionScopeKey: SCOPE_A,
        scope: { scopeKey: SCOPE_A, repo: 'acme/repo-a' },
        config: { repos: [repoA], subscriptions: [subA], dispatchEnabled: false },
      });
      const fencedA = {
        ...healthyA,
        lastSyncedAt: 2000,
        clusterRole: role,
        fencedReason,
        controlEpoch: 5,
        maxKnownEpoch: 8,
      };
      const staleConnectSnap = {
        ...healthyA,
        lastSyncedAt: 1000,
        sessionRepo: 'acme/repo-new',
        sessionScopeKey: SCOPE_NEW,
        scope: { scopeKey: SCOPE_NEW, repo: 'acme/repo-new' },
        config: { repos: [repoA, repoNew], subscriptions: [subA], dispatchEnabled: false },
      };
      const recoveredA = { ...healthyA, lastSyncedAt: 3000 };
      const recoveredNew = { ...staleConnectSnap, lastSyncedAt: 4000 };

      host.toolHandler = async ({ name, arguments: args }) => {
        if (name === 'ui_get_state') {
          if (args?.scopeKey) observedGetScopes.push(args.scopeKey);
          return toolJson(healthyA);
        }
        if (args?.action === 'ui_list_github_repos') {
          return toolJson({
            ok: true,
            repos: [
              { nameWithOwner: 'acme/repo-a', description: '', isPrivate: false, updatedAt: '' },
              { nameWithOwner: 'acme/repo-new', description: '', isPrivate: false, updatedAt: '' },
            ],
          });
        }
        if (args?.action === 'ui_connect_repo') {
          calls.push({ action: 'ui_connect_repo', repo: args?.params?.repo });
          if (connectMode === 'delayed') {
            return new Promise((resolve) => connectResolvers.push(resolve));
          }
          return toolJson({ ok: true, connectResult: { repo: repoNew }, state: recoveredNew });
        }
        if (['ui_apply_preset', 'ui_save_config', 'ui_sync_now'].includes(args?.action)) {
          calls.push({ action: args.action });
          return toolJson({ ok: true, state: recoveredNew });
        }
        return toolJson({});
      };

      const view = ui.__mount(() =>
        ui.createElement(ui.ToastProvider, null, ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App)))
      );
      t.after(() => {
        view.unmount();
        for (const r of connectResolvers) r(toolJson({ ok: true, connectResult: { repo: repoNew }, state: staleConnectSnap }));
      });
      const settle = async () => {
        await new Promise(setImmediate);
        view.settle();
      };
      const push = (nextState) => {
        host.pushToolResult(toolJson(nextState));
        view.settle();
      };

      await settle();
      view.clickElement(view.findAll((n) => n.tag === 'button' && view.textOf(n).includes('更换当前对话仓库'))[0]);
      await settle();
      await new Promise((r) => setTimeout(r, 20));
      view.settle();

      const newRow = view.findAll((el) => el.tag === 'div' && view.textOf(el).includes('acme/repo-new') && view.textOf(el).includes('接入')).at(-1);
      const connectBtn = newRow ? view.findAll((el) => el.tag === 'button' && view.textOf(el).trim() === '接入', newRow)[0] : null;
      assert.ok(connectBtn, 'Expected 接入 button for acme/repo-new');
      view.clickElement(connectBtn);
      await settle();
      assert.equal(calls.filter((c) => c.action === 'ui_connect_repo').length, 1);

      // Push newer remote fence
      push(fencedA);
      assert.match(view.textOf(), /远端 Center/);
      const reIdBtn = view.findAll((n) => n.tag === 'button' && view.textOf(n).includes('重新识别'))[0];
      assert.equal(Boolean(reIdBtn?.props?.disabled), true);

      // Release stale healthy connect snapshot
      connectResolvers[0](toolJson({ ok: true, connectResult: { repo: repoNew }, state: staleConnectSnap }));
      await settle();

      assert.match(view.textOf(), /远端 Center/, 'Stale ui_connect_repo must NOT clear remote guard banner');
      assert.equal(view.textOf().includes('仓库已接入'), false, 'Stale ui_connect_repo must NOT toast 仓库已接入');
      assert.equal(observedGetScopes.includes(SCOPE_NEW), false, 'Stale ui_connect_repo must NOT switch activeScopeKey to SCOPE_NEW');
      assert.match(view.textOf(), /返回\s+acme\/repo-a/, 'ConnectRepoFooter must remain anchored on acme/repo-a');
      const continueBtn = view.findAll((n) => n.tag === 'button' && view.textOf(n).trim() === '继续')[0];
      assert.equal(continueBtn, undefined, 'Stale ui_connect_repo must NOT dismiss ConnectRepoView into ModeSetupView');
      const syncBtn = view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '同步 GitHub 任务')[0];
      const dispatchSwitch = view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '自动派发')[0];
      const countBefore = calls.length;
      if (syncBtn) view.clickElement(syncBtn);
      if (dispatchSwitch) view.clickElement(dispatchSwitch);
      await settle();
      assert.equal(calls.length, countBefore, 'Must issue zero business writes while fenced');

      // Real recovery restores normal connect
      connectMode = 'recover';
      push(recoveredA);
      assert.equal(view.textOf().includes('远端 Center'), false);
      const newRow2 = view.findAll((el) => el.tag === 'div' && view.textOf(el).includes('acme/repo-new') && view.textOf(el).includes('接入')).at(-1);
      const connectBtn2 = newRow2 ? view.findAll((el) => el.tag === 'button' && view.textOf(el).trim() === '接入', newRow2)[0] : null;
      assert.ok(connectBtn2 && !connectBtn2.props?.disabled);
      view.clickElement(connectBtn2);
      await settle();
      assert.match(view.textOf(), /仓库已接入/);
    });

    // Path 3: ConnectRepoView 关联本对话 -> delayed ui_bind_conversation_repo -> push fence -> release stale snapshot
    await t.test(`ui_bind_conversation_repo / ${role}`, async (t) => {
      const linkResolvers = [];
      const calls = [];
      const observedGetScopes = [];
      let linkMode = 'delayed';
      const subA = makeSub('acme/repo-a', 'Control', 'control', { scopeKey: SCOPE_A, conversationId: 'conv-this-win' });
      const subB = makeSub('acme/repo-b', 'Control', 'control', { scopeKey: SCOPE_B, conversationId: 'conv-other' });
      const healthyA = makeBaseAppState({
        controlMode: 'thin-client',
        connectionState: 'online',
        readonlySnapshot: false,
        controlOnline: true,
        clusterRole: 'center',
        localNodeId: 'node:thin-1',
        centerNodeId: 'node:center-1',
        lastSyncedAt: 1000,
        hostInfo: { id: 'antigravity', capabilities: { message: {} } },
        currentConversationId: 'conv-this-win',
        sessionRepo: 'acme/repo-a',
        sessionScopeKey: SCOPE_A,
        scope: { scopeKey: SCOPE_A, repo: 'acme/repo-a' },
        config: { repos: [repoA, repoB], subscriptions: [subA, subB], dispatchEnabled: false },
      });
      const fencedA = {
        ...healthyA,
        lastSyncedAt: 2000,
        clusterRole: role,
        fencedReason,
        controlEpoch: 5,
        maxKnownEpoch: 8,
      };
      const staleLinkedB = {
        ...healthyA,
        lastSyncedAt: 1000,
        sessionRepo: 'acme/repo-b',
        sessionScopeKey: SCOPE_B,
        scope: { scopeKey: SCOPE_B, repo: 'acme/repo-b' },
      };
      const recoveredA = { ...healthyA, lastSyncedAt: 3000 };
      const recoveredB = { ...staleLinkedB, lastSyncedAt: 4000 };

      host.toolHandler = async ({ name, arguments: args }) => {
        if (name === 'ui_get_state') {
          if (args?.scopeKey) observedGetScopes.push(args.scopeKey);
          return toolJson(healthyA);
        }
        if (args?.action === 'ui_list_github_repos') {
          return toolJson({ ok: true, repos: [] });
        }
        if (args?.action === 'ui_bind_conversation_repo') {
          calls.push({ action: 'ui_bind_conversation_repo', repo: args?.params?.repo });
          if (linkMode === 'delayed') {
            return new Promise((resolve) => linkResolvers.push(resolve));
          }
          return toolJson({ ok: true, sessionRepo: 'acme/repo-b', sessionScopeKey: SCOPE_B, state: recoveredB });
        }
        if (['ui_apply_preset', 'ui_save_config', 'ui_sync_now'].includes(args?.action)) {
          calls.push({ action: args.action });
          return toolJson({ ok: true, state: recoveredB });
        }
        return toolJson({});
      };

      const view = ui.__mount(() =>
        ui.createElement(ui.ToastProvider, null, ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App)))
      );
      t.after(() => {
        view.unmount();
        for (const r of linkResolvers) r(toolJson({ ok: true, sessionRepo: 'acme/repo-b', sessionScopeKey: SCOPE_B, state: staleLinkedB }));
      });
      const settle = async () => {
        await new Promise(setImmediate);
        view.settle();
      };
      const push = (nextState) => {
        host.pushToolResult(toolJson(nextState));
        view.settle();
      };

      await settle();
      view.clickElement(view.findAll((n) => n.tag === 'button' && view.textOf(n).includes('更换当前对话仓库'))[0]);
      await settle();
      await new Promise((r) => setTimeout(r, 20));
      view.settle();

      const rowB = view.findAll((el) => el.tag === 'div' && view.textOf(el).includes('acme/repo-b') && view.textOf(el).includes('关联本对话')).at(-1);
      const linkBtn = rowB ? view.findAll((el) => el.tag === 'button' && view.textOf(el).trim() === '关联本对话', rowB)[0] : null;
      assert.ok(linkBtn, 'Expected 关联本对话 button for acme/repo-b');
      view.clickElement(linkBtn);
      await settle();
      assert.equal(calls.filter((c) => c.action === 'ui_bind_conversation_repo').length, 1);

      push(fencedA);
      assert.match(view.textOf(), /远端 Center/);

      linkResolvers[0](toolJson({ ok: true, sessionRepo: 'acme/repo-b', sessionScopeKey: SCOPE_B, state: staleLinkedB }));
      await settle();

      assert.match(view.textOf(), /远端 Center/, 'Stale ui_bind_conversation_repo must NOT clear remote guard banner');
      assert.equal(view.textOf().includes('已关联到当前对话'), false, 'Stale link must NOT toast success');
      assert.equal(observedGetScopes.includes(SCOPE_B), false, 'Stale link must NOT switch activeScopeKey to SCOPE_B');
      assert.match(view.textOf(), /返回\s+acme\/repo-a/);
      const countBefore = calls.length;
      const syncBtn = view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '同步 GitHub 任务')[0];
      const dispatchSwitch = view.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '自动派发')[0];
      if (syncBtn) view.clickElement(syncBtn);
      if (dispatchSwitch) view.clickElement(dispatchSwitch);
      await settle();
      assert.equal(calls.length, countBefore, 'Must issue zero business writes while fenced');

      // Real recovery restores normal link
      linkMode = 'recover';
      push(recoveredA);
      const rowB2 = view.findAll((el) => el.tag === 'div' && view.textOf(el).includes('acme/repo-b') && view.textOf(el).includes('关联本对话')).at(-1);
      const linkBtn2 = rowB2 ? view.findAll((el) => el.tag === 'button' && view.textOf(el).trim() === '关联本对话', rowB2)[0] : null;
      assert.ok(linkBtn2 && !linkBtn2.props?.disabled);
      view.clickElement(linkBtn2);
      await settle();
      assert.match(view.textOf(), /已关联到当前对话/);
      assert.match(view.textOf(), /acme\/repo-b/);
    });
  }
});

test('Session isolation 4: UI aux_pane gate ignores legacy identifiedWindow and foreign nonce, resolves nonce handshake, hides multi-repo list, and isolates global view', async () => {
  const env = makeTempEnv('gtd-ui-iso-');
  const prevWin = globalThis.window;
  globalThis.window = {
    open: () => null,
    localStorage: {
      getItem: () => 'acme/repo-a',
      setItem: () => {},
    },
  };

  try {
    const ui = await loadUiHarness(env.dir);
    const subA = makeSub('acme/repo-a', 'Control-A', 'control', { conversationId: 'conv-other' });
    const subBReady = makeSub('acme/repo-b', 'Control-B', 'control', { conversationId: 'conv-b-ctrl' });
    const repos = [
      { id: 'repo:acme/repo-a', repo: 'acme/repo-a', alias: 'a', localPath: '/tmp/a', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
      { id: 'repo:acme/repo-b', repo: 'acme/repo-b', alias: 'b', localPath: '/tmp/b', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
    ];

    // --- Case U1 & U2: Fresh aux_pane -> SessionGateView -> Nonce handshake -> Single-repo locked view ---
    let sentMessages = [];
    let pollPhase = 'initial';
    let capturedNonce = '';

    ui.__mockAppControl.hostCapabilities = { message: {} };
    ui.__mockAppControl.hostContext = undefined;
    ui.__mockAppControl.sendMessageHandler = async (msg) => {
      sentMessages.push(msg);
      const text = msg?.content?.[0]?.text || '';
      const m = text.match(/(?:--nonce\s+|nonce=)"([^"]+)"|^nonce:\s*(\S+)$/m);
      if (m) capturedNonce = m[1] || m[2] || '';
      return { isError: false };
    };
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      const buildIdentifyPhaseState = (reqNonce = '') => {
        if (pollPhase === 'initial' || pollPhase === 'historical_poll' || pollPhase === 'foreign_nonce_poll') {
          return makeBaseAppState({
            config: { repos, subscriptions: [subA, subBReady] },
            currentConversationId: '',
            sessionRepo: '',
            conversationTitles: { 'conv-other': 'Other Session', 'conv-b-ctrl': 'B Control Win' },
            identifiedSession:
              pollPhase === 'foreign_nonce_poll'
                ? {
                    nonce: 'pane_other_999',
                    conversationId: 'conv-other',
                    repo: 'acme/repo-a',
                    localPath: '/tmp/a',
                    identifiedAt: Date.now() + 100,
                  }
                : null,
            identifiedWindow: {
              conversationId: 'conv-other',
              identifiedAt: Date.now() + 100,
            },
          });
        }
        return makeBaseAppState({
          config: { repos, subscriptions: [subA, subBReady] },
          currentConversationId: 'conv-b-new',
          sessionRepo: 'acme/repo-b',
          workspaceContext: { localPath: '/tmp/b', repo: 'acme/repo-b', hasFactoryConfig: false, factoryConfigPath: '' },
          conversationTitles: { 'conv-other': 'Other Session', 'conv-b-ctrl': 'B Control Win', 'conv-b-new': 'My B Chat' },
          identifiedSession: {
            nonce: capturedNonce || reqNonce || '',
            conversationId: 'conv-b-new',
            repo: 'acme/repo-b',
            localPath: '/tmp/b',
            identifiedAt: Date.now(),
          },
        });
      };

      if (name === 'ui_get_state') {
        return toolJson(buildIdentifyPhaseState(args?.identifyNonce || ''));
      }
      if (name === 'ui_action' && args?.action === 'ui_wait_handshake') {
        const phaseState = buildIdentifyPhaseState(args?.params?.nonce || args?.identifyNonce || '');
        if (pollPhase === 'matched_b') {
          return toolJson({
            matched: true,
            timedOut: false,
            cancelled: false,
            action: 'identify',
            conversationId: 'conv-b-new',
            state: phaseState,
          });
        }
        if (pollPhase === 'foreign_nonce_poll') {
          return toolJson({
            matched: true,
            timedOut: false,
            cancelled: false,
            action: 'identify',
            conversationId: 'conv-other',
            state: phaseState,
          });
        }
        return toolJson({
          matched: false,
          timedOut: true,
          cancelled: false,
          action: 'identify',
          state: phaseState,
        });
      }
      return toolJson({});
    };

    const auxMounted = ui.__mount(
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
      auxMounted.settle();

      // U1: Shows clean isolation gate, zero repos/sessions leaked
      const initialText = auxMounted.textOf();
      assert.ok(initialText.includes('未关联当前对话'));
      assert.ok(initialText.includes('识别当前对话'));
      assert.equal(initialText.includes('acme/repo-a'), false);
      assert.equal(initialText.includes('acme/repo-b'), false);
      assert.equal(initialText.includes('Control-A'), false);
      assert.equal(initialText.includes('conv-other'), false);
      assert.equal(sentMessages.length, 0, 'Opening aux_pane must NOT auto-send messages');

      // U2: Click 识别当前对话 -> sends host-agnostic window_handshake command with nonce
      const identifyBtn = auxMounted.findAll(
        (el) => el.tag === 'button' && auxMounted.textOf(el).includes('识别当前对话')
      )[0];
      assert.ok(identifyBtn);
      auxMounted.clickElement(identifyBtn);
      await new Promise((r) => setTimeout(r, 20));
      auxMounted.settle();
      assert.equal(sentMessages.length, 1);
      const identifyPrompt = sentMessages[0].content[0].text;
      assert.match(
        identifyPrompt,
        /^---\ngtd: handshake \| action: identify\nnonce: pane_[a-z0-9_]+\n---\n请识别当前对话窗口并完成初始化（调用 window_handshake，不要发评论到 GitHub）。$/
      );
      assert.equal(identifyPrompt.includes('[GitHub Task Dispatch Identify]'), false);
      assert.equal(parseControlChannelRef(identifyPrompt), null);
      assert.equal(identifyPrompt.includes('Antigravity'), false);
      assert.equal(identifyPrompt.includes('~/.gemini/'), false);
      assert.equal(identifyPrompt.includes('ANTIGRAVITY_CONVERSATION_ID'), false);
      assert.ok(capturedNonce.startsWith('pane_'));

      // First long-poll window returns historical identifiedWindow (before startedAt) -> must remain on gate!
      pollPhase = 'historical_poll';
      await new Promise((r) => setTimeout(r, 120));
      auxMounted.settle();
      assert.ok(auxMounted.textOf().includes('未关联当前对话'), 'Must ignore historical identifiedWindow from other session');

      // Second long-poll window returns a concurrent foreign nonce handshake -> must ALSO remain on gate!
      pollPhase = 'foreign_nonce_poll';
      await new Promise((r) => setTimeout(r, 120));
      auxMounted.settle();
      assert.ok(auxMounted.textOf().includes('未关联当前对话'), 'Must ignore concurrent identifiedWindow with foreign nonce');

      // Next long-poll window returns matching nonce for conv-b-new -> unlocks ONLY acme/repo-b!
      pollPhase = 'matched_b';
      await new Promise((r) => setTimeout(r, 120));
      auxMounted.settle();

      const lockedText = auxMounted.textOf();
      assert.ok(lockedText.includes('acme/repo-b'));
      assert.equal(lockedText.includes('acme/repo-a'), false, 'RepoSwitcher must not show other configured repos');
      assert.equal(lockedText.includes('切换工作仓库'), false);
      assert.equal(lockedText.includes('接入新仓库'), false);
      assert.equal(
        auxMounted.findAll((el) => el.props?.['data-this-window'] === 'true').length,
        0,
        'Unbound conv-b-new must not mark any TeamOffice desk as this-window'
      );
      assert.equal(lockedText.includes('绑定本窗口为 Control-B'), false, 'Bound per-role Control-B must not offer overwrite bind menu item');
      assert.match(lockedText, /已绑定至.+请先解绑/, 'Bound per-role Control-B menu must show unbind-first guidance');
      assert.ok(lockedText.includes('解除绑定'), 'Bound per-role Control-B menu must expose 解除绑定');
    } finally {
      auxMounted.unmount();
    }

    // --- Case U3: Unconnected workspace repo after identify + existing repo link button ---
    let bindRepoCalls = [];
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        return toolJson(
          makeBaseAppState({
            config: { repos, subscriptions: [subA] },
            currentConversationId: 'conv-new-repo',
            sessionRepo: '',
            workspaceContext: {
              localPath: '/tmp/unconnected',
              repo: 'acme/unconnected',
              hasFactoryConfig: true,
              factoryConfigPath: '/tmp/unconnected/factory/config.json',
            },
            conversationTitles: { 'conv-new-repo': 'Unconnected Session' },
          })
        );
      }
      if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
        return toolJson({
          repos: [
            { nameWithOwner: 'acme/repo-a', description: 'Configured repo', isPrivate: false, updatedAt: '' },
          ],
        });
      }
      if (name === 'ui_action' && args?.action === 'ui_bind_conversation_repo') {
        bindRepoCalls.push(args.params);
        return toolJson({
          sessionRepo: args.params.repo,
          state: makeBaseAppState({
            config: { repos, subscriptions: [subA] },
            currentConversationId: 'conv-new-repo',
            sessionRepo: args.params.repo,
            workspaceContext: { localPath: '/tmp/a', repo: args.params.repo, hasFactoryConfig: false, factoryConfigPath: '' },
          }),
        });
      }
      return toolJson({});
    };

    const connectMounted = ui.__mount(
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
      connectMounted.settle();

      // Workspace repo row must appear immediately even while ghRepos are still loading
      const loadingText = connectMounted.textOf();
      assert.ok(loadingText.includes('接入当前对话仓库'));
      assert.ok(loadingText.includes('当前对话工作区'));
      assert.ok(loadingText.includes('acme/unconnected'));

      await new Promise((r) => setTimeout(r, 40));
      connectMounted.settle();

      const connectText = connectMounted.textOf();
      assert.ok(connectText.includes('重新识别'));
      assert.ok(connectText.includes('Unconnected Session'));

      const linkExistingBtn = connectMounted.findAll(
        (el) => el.tag === 'button' && connectMounted.textOf(el).trim() === '关联本对话'
      )[0];
      assert.ok(linkExistingBtn, 'Existing configured repo must offer 关联本对话 button');
      connectMounted.clickElement(linkExistingBtn);
      await new Promise((r) => setTimeout(r, 30));
      connectMounted.settle();
      assert.deepEqual(bindRepoCalls, [
        { repo: 'acme/repo-a', scopeKey: 'github.com|default|acme/repo-a' },
      ]);
      assert.ok(connectMounted.textOf().includes('acme/repo-a'));
    } finally {
      connectMounted.unmount();
    }

    // --- Case U4: Global sidebar entrypoint (no message capability) shows strict isolation screen ---
    ui.__mockAppControl.hostCapabilities = { serverTools: {} };
    ui.__mockAppControl.toolHandler = async ({ name }) => {
      if (name === 'ui_get_state') {
        return toolJson(
          makeBaseAppState({
            config: { repos, subscriptions: [subA, subBReady] },
            currentConversationId: '',
            sessionRepo: '',
          })
        );
      }
      return toolJson({});
    };

    const globalMounted = ui.__mount(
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
      globalMounted.settle();

      const globalText = globalMounted.textOf();
      assert.ok(globalText.includes('会话隔离模式'));
      assert.equal(globalText.includes('识别当前对话'), false);
      assert.equal(globalText.includes('acme/repo-a'), false);
      assert.equal(globalText.includes('acme/repo-b'), false);
      assert.equal(globalText.includes('Control-A'), false);
    } finally {
      globalMounted.unmount();
    }
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    env.cleanup();
  }
});

test('Session isolation 5: P0/P1 backend + hook fixes prevent roots/list overwrite, support Lazy MCP hook injection, case-insensitive bind, and per-session unbind', async () => {
  const env = makeTempEnv('gtd-walkthrough-fix-');
  const repoADir = path.join(env.dir, 'repo-alpha');
  const repoBDir = path.join(env.dir, 'repo-beta');
  const nonGitDir = path.join(env.dir, 'non-git');
  makeFakeGitRepo(repoADir, 'https://github.com/acme/repo-a.git');
  makeFakeGitRepo(repoBDir, 'https://github.com/acme/repo-b.git');
  fs.mkdirSync(nonGitDir, { recursive: true });

  const subA = makeSub('acme/repo-a', 'Control-A', 'control');
  const subB = makeSub('acme/repo-b', 'Control-B', 'control');
  saveConfig(
    normalizeConfig({
      repos: [
        { repo: 'acme/repo-a', alias: 'a', localPath: repoADir, enabled: true },
        { repo: 'acme/repo-b', alias: 'b', localPath: repoBDir, enabled: true },
      ],
      subscriptions: [subA, subB],
    }),
    env.cfgPath
  );

  // P1-1: hooks.json matcher covers open_task_dispatch, window_handshake, and call_mcp_tool
  const hooksJson = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'hooks.json'), 'utf8'));
  const matcherRe = new RegExp(hooksJson['workspace-factory-sync'].PreToolUse[0].matcher);
  assert.ok(matcherRe.test('call_mcp_tool'));
  assert.ok(matcherRe.test('mcp_github-task-dispatch_dispatch_open_task_dispatch'));
  assert.ok(matcherRe.test('mcp_github-task-dispatch_dispatch_window_handshake'));

  const db = new DispatchDb(env.dbPath);
  const now = Date.now();
  recordConversationWorkspace(db, 'conv-alpha', {
    localPath: repoADir,
    repo: 'acme/repo-a',
    hasFactoryConfig: false,
  });
  recordConversationWorkspace(db, 'conv-blank', {
    localPath: nonGitDir,
    repo: '',
    hasFactoryConfig: false,
  });
  db.close();

  const hookDb = new DispatchDb(env.dbPath);
  try {
    const lazyRes = await executeWorkspaceHook({
      rawStdin: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-alpha',
        workspacePaths: [repoADir],
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'github-task-dispatch_dispatch',
            ToolName: 'open_task_dispatch',
            Arguments: { view: 'board' },
          },
        },
      }),
      fallbackCwd: nonGitDir,
      db: hookDb,
    });
    assert.deepEqual(lazyRes.hookOutput, {
      decision: 'allow',
      overwrite: {
        Arguments: {
          view: 'board',
          conversationId: 'conv-alpha',
          workspacePath: repoADir,
        },
      },
    });

    const otherLazyRes = await executeWorkspaceHook({
      rawStdin: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-alpha',
        workspacePaths: [repoADir],
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'slack-sidebar_slack-sidebar',
            ToolName: 'slack_read_messages',
            Arguments: { channelId: 'C1' },
          },
        },
      }),
      fallbackCwd: nonGitDir,
      db: hookDb,
    });
    assert.deepEqual(otherLazyRes.hookOutput, { decision: 'allow' });

    const directHandshakeRes = await executeWorkspaceHook({
      rawStdin: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-alpha',
        workspacePaths: [repoADir],
        toolCall: {
          name: 'mcp_github-task-dispatch_dispatch_window_handshake',
          args: {
            action: 'identify',
            nonce: 'pane_hook_direct_1',
          },
        },
      }),
      fallbackCwd: nonGitDir,
      db: hookDb,
    });
    assert.deepEqual(directHandshakeRes.hookOutput, {
      decision: 'allow',
      overwrite: {
        conversationId: 'conv-alpha',
        workspacePath: repoADir,
      },
    });

    const lazyHandshakeRes = await executeWorkspaceHook({
      rawStdin: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-alpha',
        workspacePaths: [repoADir],
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'github-task-dispatch_dispatch',
            ToolName: 'window_handshake',
            Arguments: {
              action: 'bind',
              subscriptionId: subA.id,
              nonce: 'pane_hook_lazy_1',
            },
          },
        },
      }),
      fallbackCwd: nonGitDir,
      db: hookDb,
    });
    assert.deepEqual(lazyHandshakeRes.hookOutput, {
      decision: 'allow',
      overwrite: {
        Arguments: {
          action: 'bind',
          subscriptionId: subA.id,
          nonce: 'pane_hook_lazy_1',
          conversationId: 'conv-alpha',
          workspacePath: repoADir,
        },
      },
    });
  } finally {
    hookDb.close();
  }

  // P0-1: roots/list capability advertised by host MUST NOT overwrite per-conversation workspace
  let rootsListCalls = 0;
  const client = startMcpStdioClient({
    dataDir: env.dir,
    capabilities: { roots: {} },
    onServerRequest: (msg) => {
      if (msg.method === 'roots/list') {
        rootsListCalls += 1;
        return { roots: [{ uri: pathToFileURL(repoBDir).href, name: 'repo-beta' }] };
      }
      return {};
    },
  });
  try {
    await client.init();

    const alphaStateRes = await client.rpc(20, 'tools/call', {
      name: 'ui_get_state',
      arguments: { conversationId: 'conv-alpha' },
    });
    const alphaState = alphaStateRes.result?.structuredContent;
    assert.equal(alphaState.workspaceContext?.repo, 'acme/repo-a');
    assert.equal(alphaState.sessionRepo, 'acme/repo-a');
    assert.equal(rootsListCalls, 0, 'ui_get_state with conversationId must not call global listRoots()');

    // P1-2: Case-insensitive ui_bind_conversation_repo resolves canonical configured slug
    const bindCaseRes = await client.rpc(21, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation_repo',
        conversationId: 'conv-blank',
        params: { repo: 'ACME/REPO-A' },
      },
    });
    assert.equal(bindCaseRes.result?.structuredContent?.sessionRepo, 'acme/repo-a');
    assert.equal(bindCaseRes.result?.structuredContent?.state?.sessionRepo, 'acme/repo-a');

    await client.rpc(22, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation_repo',
        conversationId: 'conv-other-session',
        params: { repo: 'acme/repo-a' },
      },
    });

    // P0-2: ui_unbind_conversation_repo clears only this conversation's binding without deleting repo or other sessions
    const unbindRes = await client.rpc(23, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_unbind_conversation_repo',
        conversationId: 'conv-blank',
        params: {},
      },
    });
    assert.equal(unbindRes.result?.structuredContent?.cleared, true);
    assert.equal(unbindRes.result?.structuredContent?.state?.sessionRepo, '');
    assert.ok(
      (unbindRes.result?.structuredContent?.state?.config?.repos || []).some((r) => r.repo === 'acme/repo-a'),
      'ui_unbind_conversation_repo must keep acme/repo-a in global config'
    );

    const otherAfterUnbind = await client.rpc(24, 'tools/call', {
      name: 'ui_get_state',
      arguments: { conversationId: 'conv-other-session' },
    });
    assert.equal(
      otherAfterUnbind.result?.structuredContent?.sessionRepo,
      'acme/repo-a',
      'Other sessions bound to acme/repo-a must remain untouched'
    );
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('Session isolation 6: UI fixes cover change-repo action, bindingWait conv sync, stale sheet reset, RepoSettingsDialog dedupe, SessionGate cancel & error dedupe', async () => {
  const env = makeTempEnv('gtd-ui-walkthrough-fix-');
  const prevWin = globalThis.window;
  globalThis.window = {
    open: () => null,
    localStorage: { getItem: () => '', setItem: () => {} },
  };

  const mounts = [];
  const track = (m) => {
    mounts.push(m);
    return m;
  };
  try {
    const ui = await loadUiHarness(env.dir);
    const subA = makeSub('acme/repo-a', 'Control-A', 'control', { conversationId: 'conv-a' });
    const subB = makeSub('acme/repo-b', 'Control-B', 'control', { conversationId: 'conv-b' });
    const repos = [
      { id: 'repo:acme/repo-a', repo: 'acme/repo-a', alias: 'a', localPath: '/tmp/a', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
      { id: 'repo:acme/repo-b', repo: 'acme/repo-b', alias: 'b', localPath: '/tmp/b', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
    ];

    // 1. P2-1: RepoSettingsDialog renders 标签与流程同步 strictly once
    const settingsMounted = track(ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(
            ui.TooltipProvider,
            null,
            ui.createElement(ui.SettingsDialog, {
              open: true,
              defaultTab: 'repo',
              repoConfig: repos[0],
              subscriptions: [subA],
              workspaceLocalPath: '/tmp/a',
              callUiTool: async () => ({}),
              onStateUpdated: () => {},
              onClose: () => {},
              onOpenFactoryInit: () => {},
              onDeleteRepo: async () => {},
            })
          )
        ),
      {}
    ));
    await new Promise((r) => setTimeout(r, 20));
    settingsMounted.settle();
    const syncMatches = settingsMounted.textOf().match(/标签与流程同步/g) || [];
    assert.equal(syncMatches.length, 1, '标签与流程同步 card must render strictly once');
    settingsMounted.unmount();

    // 2. P2-2: SessionGateView renders 取消 during identifying and invokes onCancelIdentify
    let cancelCalls = 0;
    const gateMounted = track(ui.__mount(
      () =>
        ui.createElement(ui.SessionGateView, {
          mode: 'needs_identify',
          identifying: true,
          onIdentify: () => {},
          onCancelIdentify: () => {
            cancelCalls += 1;
          },
        }),
      {}
    ));
    gateMounted.settle();
    const cancelBtn = gateMounted.findAll(
      (el) => el.tag === 'button' && gateMounted.textOf(el).trim() === '取消'
    )[0];
    assert.ok(cancelBtn, 'SessionGateView must render 取消 button while identifying');
    gateMounted.clickElement(cancelBtn);
    assert.equal(cancelCalls, 1);
    gateMounted.unmount();

    // 2b. Slice B (#377): SessionGateView readonly disables 识别当前对话 button (default remains enabled)
    for (const canRecheck of [false, true]) {
      const gateReadonly = track(ui.__mount(
        () =>
          ui.createElement(ui.SessionGateView, {
            mode: 'needs_identify',
            canRecheck,
            readonly: true,
            onIdentify: () => {},
          }),
        {}
      ));
      gateReadonly.settle();
      const identifyBtnRo = gateReadonly.findAll(
        (el) => el.tag === 'button' && gateReadonly.textOf(el).includes('识别当前对话')
      )[0];
      assert.ok(identifyBtnRo, `SessionGateView must render 识别当前对话 button (canRecheck=${canRecheck})`);
      assert.equal(
        Boolean(identifyBtnRo.props?.disabled),
        true,
        `SessionGateView must disable 识别当前对话 when readonly=true (canRecheck=${canRecheck})`
      );
      gateReadonly.unmount();
    }
    const gateDefault = track(ui.__mount(
      () =>
        ui.createElement(ui.SessionGateView, {
          mode: 'needs_identify',
          onIdentify: () => {},
        }),
      {}
    ));
    gateDefault.settle();
    const identifyBtnDefault = gateDefault.findAll(
      (el) => el.tag === 'button' && gateDefault.textOf(el).includes('识别当前对话')
    )[0];
    assert.ok(identifyBtnDefault);
    assert.equal(Boolean(identifyBtnDefault.props?.disabled), false, 'SessionGateView must keep 识别当前对话 enabled when readonly is omitted');
    gateDefault.unmount();

    // 3. P2-2: App on ConnectRepoView shows single inline error Alert without duplicate top banner when ghRepos fails
    ui.__mockAppControl.hostCapabilities = { message: {} };
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        return toolJson(
          makeBaseAppState({
            config: { repos, subscriptions: [subA] },
            currentConversationId: 'conv-err-connect',
            sessionRepo: '',
          })
        );
      }
      if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
        throw new Error('UNIQUE_GH_LIST_ERR_77');
      }
      return toolJson({});
    };
    const errConnectMounted = track(ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    ));
    await new Promise((r) => setTimeout(r, 30));
    errConnectMounted.settle();
    await new Promise((r) => setTimeout(r, 30));
    errConnectMounted.settle();
    const closeBannerBtns = errConnectMounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭错误提示'
    );
    assert.equal(closeBannerBtns.length, 0, 'Duplicate top error banner must be suppressed on ConnectRepoView');
    assert.ok(errConnectMounted.textOf().includes('UNIQUE_GH_LIST_ERR_77'));
    errConnectMounted.unmount();

    // Check ConnectRepoView case-insensitive manual slug direct link
    let linkedManual = '';
    const connectCaseMounted = track(ui.__mount(
      () =>
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.ConnectRepoView, {
            repos,
            workspaceContext: null,
            ghRepos: [],
            ghReposLoading: false,
            connectingRepo: '',
            onRefreshGithubRepos: () => {},
            onConnectRepo: () => {},
            onLinkExistingRepo: (repo) => {
              linkedManual = repo;
            },
            sessionIsolated: true,
          })
        ),
      {}
    ));
    connectCaseMounted.settle();
    const searchInput = connectCaseMounted.findAll((el) => el.tag === 'input')[0];
    connectCaseMounted.changeValue(searchInput, 'ACME/REPO-A');
    connectCaseMounted.settle();
    const assocBtn = connectCaseMounted.findAll(
      (el) => el.tag === 'button' && connectCaseMounted.textOf(el).includes('关联 acme/repo-a')
    )[0];
    assert.ok(assocBtn, 'ConnectRepoView manual input ACME/REPO-A should show canonical 关联 acme/repo-a button');
    connectCaseMounted.clickElement(assocBtn);
    assert.equal(linkedManual, 'acme/repo-a');
    connectCaseMounted.unmount();

    // 4. P0-2 + P1-4: Change repo from RepoSwitcher unbinds conversation without deleting global repo & closes stale sheets
    let unbindCalls = 0;
    let reidentifyPhase = false;
    ui.__mockAppControl.hostCapabilities = { message: {} };
    ui.__mockAppControl.sendMessageHandler = async (msg) => {
      const text = msg?.content?.[0]?.text || '';
      if (text.includes('gtd: handshake | action: identify')) {
        reidentifyPhase = true;
      }
      return { isError: false };
    };
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      const buildReidentifyState = (reqNonce = '') => {
        if (reidentifyPhase) {
          return makeBaseAppState({
            config: { repos, subscriptions: [subA, subB] },
            currentConversationId: 'conv-b',
            sessionRepo: 'acme/repo-b',
            identifiedSession: {
              nonce: reqNonce,
              conversationId: 'conv-b',
              repo: 'acme/repo-b',
              identifiedAt: Date.now(),
            },
          });
        }
        return makeBaseAppState({
          config: { repos, subscriptions: [subA, subB] },
          currentConversationId: 'conv-a',
          sessionRepo: 'acme/repo-a',
          initialFocus: { repo: 'acme/repo-a', subscriptionId: subA.id },
        });
      };
      if (name === 'ui_get_state') {
        return toolJson(buildReidentifyState(args?.identifyNonce || ''));
      }
      if (name === 'ui_action' && args?.action === 'ui_wait_handshake') {
        const reqNonce = args?.params?.nonce || args?.identifyNonce || '';
        return toolJson({
          matched: reidentifyPhase,
          timedOut: !reidentifyPhase,
          cancelled: false,
          action: 'identify',
          conversationId: reidentifyPhase ? 'conv-b' : '',
          state: buildReidentifyState(reqNonce),
        });
      }
      if (name === 'ui_action' && args?.action === 'ui_unbind_conversation_repo') {
        unbindCalls += 1;
        return toolJson({
          cleared: true,
          state: makeBaseAppState({
            config: { repos, subscriptions: [subA, subB] },
            currentConversationId: 'conv-a',
            sessionRepo: '',
          }),
        });
      }
      if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
        return toolJson({
          repos: [
            { nameWithOwner: 'acme/repo-a', description: '', isPrivate: false, updatedAt: '' },
            { nameWithOwner: 'acme/repo-b', description: '', isPrivate: false, updatedAt: '' },
          ],
        });
      }
      return toolJson({});
    };

    const appMounted = track(ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    ));
    await new Promise((r) => setTimeout(r, 40));
    appMounted.settle();
    // Stale RoleDetailSheet opened via initialFocus.subscriptionId for Control-A
    assert.ok(appMounted.textOf().includes('acme/repo-a'));
    assert.ok(appMounted.textOf().includes('Control-A'));

    // Click 更换当前对话仓库 in RepoSwitcher -> enters changingRepo without unbinding server sessionRepo, resets Control-A sheet, opens ConnectRepoView
    const changeBtn = appMounted.findAll(
      (el) => el.tag === 'button' && appMounted.textOf(el).includes('更换当前对话仓库')
    )[0];
    assert.ok(changeBtn, 'RepoSwitcher must expose 更换当前对话仓库 menu item');
    appMounted.clickElement(changeBtn);
    await new Promise((r) => setTimeout(r, 40));
    appMounted.settle();
    assert.equal(unbindCalls, 0);
    assert.ok(appMounted.textOf().includes('为当前对话关联 GitHub 仓库'));
    assert.match(appMounted.textOf(), /返回\s+acme\/repo-a/);

    // Re-identify into conv-b -> moves to acme/repo-b without leaking Control-A sheet
    const reIdBtn = appMounted.findAll(
      (el) => el.tag === 'button' && appMounted.textOf(el).includes('重新识别')
    )[0];
    assert.ok(reIdBtn);
    appMounted.clickElement(reIdBtn);
    await new Promise((r) => setTimeout(r, 20));
    appMounted.settle();
    await new Promise((r) => setTimeout(r, 60));
    appMounted.settle();
    assert.ok(appMounted.textOf().includes('acme/repo-b'));
    assert.equal(appMounted.textOf().includes('Control-A'), false, 'Old repo detail sheet must not leak into acme/repo-b');
    appMounted.unmount();

    // 5. P1-3: bindingWait without --nonce updates verified convId & removes 尚未识别本窗口 banner
    let bindCompleted = false;
    let capturedBindPrompt = '';
    const unboundSubA = makeSub('acme/repo-a', 'Control-A', 'control', { conversationId: '' });
    ui.__mockAppControl.hostCapabilities = { message: {} };
    ui.__mockAppControl.sendMessageHandler = async (msg) => {
      const text = msg?.content?.[0]?.text || '';
      if (text.includes('gtd: handshake | action: bind')) {
        capturedBindPrompt = text;
        bindCompleted = true;
      }
      return { isError: false };
    };
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      const buildBindSyncState = (convIdOverride = '') => {
        const boundSub = { ...unboundSubA, conversationId: 'conv-bound-win' };
        return makeBaseAppState({
          config: {
            repos: [repos[0]],
            subscriptions: [bindCompleted ? boundSub : unboundSubA],
          },
          currentConversationId: convIdOverride,
          sessionRepo: 'acme/repo-a',
          initialFocus: { repo: 'acme/repo-a' },
          conversationTitles: { 'conv-bound-win': 'Bound Control Window' },
          lastBindEvent: bindCompleted
            ? {
                subscriptionId: unboundSubA.id,
                memberId: '',
                conversationId: 'conv-bound-win',
                boundAt: Date.now() + 10,
              }
            : null,
        });
      };
      if (name === 'ui_get_state') {
        return toolJson(buildBindSyncState(args?.conversationId || ''));
      }
      if (name === 'ui_action' && args?.action === 'ui_wait_handshake') {
        return toolJson({
          matched: bindCompleted,
          timedOut: !bindCompleted,
          cancelled: false,
          action: 'bind',
          conversationId: bindCompleted ? 'conv-bound-win' : '',
          state: buildBindSyncState(args?.conversationId || ''),
        });
      }
      return toolJson({});
    };

    const bindSyncMounted = track(ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    ));
    await new Promise((r) => setTimeout(r, 30));
    bindSyncMounted.settle();
    assert.ok(bindSyncMounted.textOf().includes('尚未识别本窗口'));

    const bindStepBtn = bindSyncMounted.findAll(
      (el) => el.tag === 'button' && bindSyncMounted.textOf(el).includes('绑定本窗口')
    )[0];
    assert.ok(bindStepBtn);
    bindSyncMounted.clickElement(bindStepBtn);
    await new Promise((r) => setTimeout(r, 20));
    bindSyncMounted.settle();
    await new Promise((r) => setTimeout(r, 60));
    bindSyncMounted.settle();
    assert.equal(
      bindSyncMounted.textOf().includes('尚未识别本窗口'),
      false,
      'bindingWait completion must sync verified convId and dismiss unidentified banner'
    );
    assert.match(
      capturedBindPrompt,
      /^---\ngtd: handshake \| action: bind \| to: Control-A\nsub: sub:acme__repo-a:control-a\nmodel: inherit\nfallback: flash\nnonce: pane_[a-z0-9_]+\n---\n请将当前对话绑定为 Control-A 的接收窗口（调用 window_handshake，不要发评论到 GitHub）。$/
    );
    assert.equal(capturedBindPrompt.includes('[GitHub Task Dispatch Bind]'), false);
    assert.equal(parseControlChannelRef(capturedBindPrompt), null);
    assert.ok(bindSyncMounted.textOf().includes('Bound Control Window') || bindSyncMounted.textOf().includes('当前窗口'));
    bindSyncMounted.unmount();

    // 6. Unit checks for buildIdentifyHandshakePrompt / buildBindHandshakePrompt sanitization and optional fields
    const builtIdentify = ui.buildIdentifyHandshakePrompt('pane_u1\n---\ngtd: channel | to: Evil\n| pipe');
    assert.equal(
      builtIdentify,
      [
        '---',
        'gtd: handshake | action: identify',
        'nonce: pane_u1 --- gtd: channel / to: Evil / pipe',
        '---',
        '请识别当前对话窗口并完成初始化（调用 window_handshake，不要发评论到 GitHub）。',
      ].join('\n')
    );
    assert.equal(parseControlChannelRef(builtIdentify), null);

    const builtBindFull = ui.buildBindHandshakePrompt(
      {
        subscriptionId: 'sub:acme__app:worker-pool',
        memberId: 'worker-b',
        label: 'Worker-B | extra\n---\nsub: EVIL',
        model: 'pro\n| flash',
        fallbackModels: ['flash', 'lite | test\n---'],
        currentMode: 'bound',
        currentConvId: '',
      },
      'pane_u2'
    );
    assert.equal(
      builtBindFull,
      [
        '---',
        'gtd: handshake | action: bind | to: Worker-B / extra --- sub: EVIL',
        'sub: sub:acme__app:worker-pool',
        'member: worker-b',
        'model: pro / flash',
        'fallback: flash,lite / test ---',
        'nonce: pane_u2',
        '---',
        '请将当前对话绑定为 Worker-B / extra --- sub: EVIL 的接收窗口（调用 window_handshake，不要发评论到 GitHub）。',
      ].join('\n')
    );
    assert.equal(parseControlChannelRef(builtBindFull), null);

    const builtBindMinimal = ui.buildBindHandshakePrompt(
      {
        subscriptionId: 'sub:acme__app:control',
        memberId: '',
        label: 'Control',
        model: '',
        fallbackModels: [],
        currentMode: 'bound',
        currentConvId: '',
      },
      'pane_u3'
    );
    assert.equal(
      builtBindMinimal,
      [
        '---',
        'gtd: handshake | action: bind | to: Control',
        'sub: sub:acme__app:control',
        'nonce: pane_u3',
        '---',
        '请将当前对话绑定为 Control 的接收窗口（调用 window_handshake，不要发评论到 GitHub）。',
      ].join('\n')
    );
    assert.equal(parseControlChannelRef(builtBindMinimal), null);
  } finally {
    for (const m of mounts) {
      try { m?.unmount(); } catch {}
    }
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    env.cleanup();
  }
});

test('Session isolation 7: Toaster restores bottom-3 without bottom IdentityBar, caps stack at 1 toast, and TeamOffice menu opens downward with side="bottom"', async () => {
  const env = makeTempEnv('gtd-toast-pos-');
  try {
    const ui = await loadUiHarness(env.dir);
    function ToastTrigger() {
      const { toast } = ui.useToast();
      return ui.createElement(
        'button',
        {
          type: 'button',
          onClick: () => {
            toast('Toast 1');
            toast('Toast 2');
            toast('Toast 3');
          },
        },
        'fire-toasts'
      );
    }

    const mounted = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ToastTrigger, null)
        ),
      {}
    );
    try {
      const btn = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el) === 'fire-toasts')[0];
      assert.ok(btn);
      mounted.clickElement(btn);
      mounted.settle();

      const text = mounted.textOf();
      assert.ok(text.includes('Toast 3'), 'Latest toast must remain visible');
      assert.equal(text.includes('Toast 1'), false, 'Oldest toast must be evicted when cap is 1');
      assert.equal(text.includes('Toast 2'), false, 'Superseded toast must be evicted when cap is 1');

      const region = mounted.findAll((el) => el.props?.['aria-live'] === 'polite')[0];
      assert.ok(region, 'Toaster region must be rendered');
      const cls = String(region.props?.className || '');
      assert.ok(cls.includes('bottom-3'), `Expected bottom-3 when IdentityBar is removed, got: ${cls}`);
      assert.equal(/\bbottom-16\b/.test(cls), false, 'Must not retain bottom-16 spacing from bottom IdentityBar');

      const appSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'ui', 'App.tsx'), 'utf8');
      assert.equal(appSrc.includes('IdentityBar'), false, 'IdentityBar must be completely removed from App.tsx');
      const headerPos = appSrc.indexOf('<AppHeader');
      const identifyPos = appSrc.indexOf('aria-label="窗口识别提示"');
      const mainPos = appSrc.indexOf('<main className="flex min-h-0 flex-1 flex-col overflow-hidden">');
      assert.ok(headerPos >= 0 && identifyPos > headerPos && mainPos > identifyPos, 'Compact identify banner must be placed below AppHeader and above <main>');

      const menuSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'ui', 'components', 'TeamOfficeMenu.tsx'), 'utf8');
      assert.equal(menuSrc.includes('side="top"'), false, 'TeamOffice menus must not open upward with side="top"');
      assert.ok(menuSrc.includes('side="bottom"'), 'TeamOffice DropdownMenuContent must use side="bottom"');
    } finally {
      mounted.unmount();
    }
  } finally {
    env.cleanup();
  }
});

test('Session isolation 8: UI primitives consolidate native checkboxes, TasksView pill Tabs, and NextStepCard Button actions', async () => {
  const env = makeTempEnv('gtd-ui-shadcn-');
  const mounts = [];
  const track = (m) => {
    mounts.push(m);
    return m;
  };
  try {
    // 1. Verify zero native <input type="checkbox"> remain anywhere under src/ui
    const uiRoot = path.join(PROJECT_ROOT, 'src', 'ui');
    const scanTsx = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) scanTsx(p);
        else if (ent.name.endsWith('.tsx')) {
          const src = fs.readFileSync(p, 'utf8');
          assert.equal(/<input[^>]*type=["']checkbox["']/.test(src), false, `Found native checkbox in ${p}`);
        }
      }
    };
    scanTsx(uiRoot);

    const ui = await loadUiHarness(env.dir);

    // 2. Checkbox primitive accessibility, toggle, and disabled guard
    let disabledChanges = 0;
    function CheckboxHarness() {
      const [checked, setChecked] = ui.useState(false);
      return ui.createElement(
        'div',
        null,
        ui.createElement(ui.Checkbox, {
          'aria-label': 'active-cb',
          checked,
          onCheckedChange: setChecked,
        }),
        ui.createElement(ui.Checkbox, {
          'aria-label': 'disabled-cb',
          checked: true,
          disabled: true,
          onCheckedChange: () => {
            disabledChanges += 1;
          },
        })
      );
    }
    const cbMounted = track(ui.__mount(CheckboxHarness, {}));
    const activeCb = cbMounted.findAll((el) => el.props?.['aria-label'] === 'active-cb')[0];
    const disabledCb = cbMounted.findAll((el) => el.props?.['aria-label'] === 'disabled-cb')[0];
    assert.equal(activeCb?.props?.role, 'checkbox');
    assert.equal(activeCb?.props?.['aria-checked'], false);
    assert.equal(disabledCb?.props?.['aria-checked'], true);
    cbMounted.clickElement(activeCb);
    const activeCbAfter = cbMounted.findAll((el) => el.props?.['aria-label'] === 'active-cb')[0];
    assert.equal(activeCbAfter?.props?.['aria-checked'], true);
    cbMounted.clickElement(disabledCb);
    assert.equal(disabledChanges, 0, 'Disabled Checkbox must ignore clicks');

    // 3. TasksView uses shadcn Tabs (role="tablist") for pill filter switching
    const subs = [
      makeSub('acme/repo-a', 'Control', 'control'),
      makeSub('acme/repo-a', 'Coder', 'worker', { rules: { allLabels: ['stage:work'] } }),
    ];
    const tasks = [
      {
        repo: 'acme/repo-a',
        number: 101,
        kind: 'issue',
        title: 'Active stage issue',
        body: '',
        state: 'open',
        is_draft: false,
        is_merged: false,
        author_login: 'octocat',
        html_url: 'https://github.com/acme/repo-a/issues/101',
        labels: ['stage:work'],
        stage: 'stage:work',
        priority: 'P1',
        priority_rank: 1,
        track: '',
        is_best_of_2: false,
        has_winner: false,
        has_human_override: false,
        active_leases: {},
        updated_at_iso: new Date().toISOString(),
        updated_at_ms: Date.now(),
      },
    ];
    const tvMounted = track(
      ui.__mount(
        () =>
          ui.createElement(
            ui.TooltipProvider,
            null,
            ui.createElement(ui.TasksView, {
              repo: 'acme/repo-a',
              tasks,
              subscriptions: subs,
              onInspectTask: () => {},
              onSyncNow: () => {},
            })
          ),
        {}
      )
    );
    const tablist = tvMounted.findAll((el) => el.props?.role === 'tablist')[0];
    assert.ok(tablist, 'TasksView segmented filter must render shadcn TabsList (role="tablist")');
    const coderToggle = tvMounted.findAll(
      (el) =>
        el.tag === 'button' &&
        !el.props?.disabled &&
        tvMounted.textOf(el).includes('Coder')
    )[0];
    assert.ok(coderToggle, 'Coder role drawer button must exist and be enabled');
    tvMounted.clickElement(coderToggle);
    assert.ok(tvMounted.textOf().includes('Active stage issue'));
    const blockedTab = tvMounted.findAll(
      (el) => el.tag === 'button' && tvMounted.textOf(el).includes('阻塞 0')
    )[0];
    assert.ok(blockedTab, 'TasksView must render pill trigger 阻塞 0');
    tvMounted.clickElement(blockedTab);
    assert.equal(tvMounted.textOf().includes('Active stage issue'), false, 'Clicking pill TabsTrigger must filter list');

    // 4. NextStepCard renders inline Button CTAs and triggers callbacks cleanly
    let boundRoleId = '';
    let openedTargetSubId = '';
    const subUnbound = makeSub('acme/repo-a', 'Control', 'control', { conversationId: '' });
    const nsBindMounted = track(
      ui.__mount(
        () =>
          ui.createElement(ui.NextStepCard, {
            subscriptions: [subUnbound],
            dispatchEnabled: false,
            bindingWait: null,
            thisWindowHasRole: false,
            onBindRole: (s) => {
              boundRoleId = s.id;
            },
            onBindMember: () => {},
            onOpenBindDialog: (t) => {
              openedTargetSubId = t.subscriptionId;
            },
          }),
        {}
      )
    );
    const bindBtn = nsBindMounted.findAll(
      (el) => el.tag === 'button' && nsBindMounted.textOf(el).includes('绑定本窗口')
    )[0];
    assert.ok(bindBtn);
    nsBindMounted.clickElement(bindBtn);
    assert.equal(boundRoleId, subUnbound.id);

    const nsDialogMounted = track(
      ui.__mount(
        () =>
          ui.createElement(ui.NextStepCard, {
            subscriptions: [subUnbound],
            dispatchEnabled: false,
            bindingWait: null,
            thisWindowHasRole: true,
            onBindRole: () => {},
            onBindMember: () => {},
            onOpenBindDialog: (t) => {
              openedTargetSubId = t.subscriptionId;
            },
          }),
        {}
      )
    );
    const settingsBtn = nsDialogMounted.findAll(
      (el) => el.tag === 'button' && nsDialogMounted.textOf(el).includes('去设置')
    )[0];
    assert.ok(settingsBtn);
    nsDialogMounted.clickElement(settingsBtn);
    assert.equal(openedTargetSubId, subUnbound.id);

    // 5. BotIdentityCard shared component renders identity, channel, IDs, copy button, and src/ has zero legacy repo refs
    const botCardMounted = track(
      ui.__mount(
        () =>
          ui.createElement(ui.BotIdentityCard, {
            botName: 'ControlBot',
            workspaceName: 'AcmeWS',
            channelDisplay: '#ctrl-alpha',
            botId: 'B12345',
            appId: 'A67890',
          }),
        {}
      )
    );
    const cardText = botCardMounted.textOf();
    assert.ok(cardText.includes('ControlBot'));
    assert.ok(cardText.includes('AcmeWS'));
    assert.ok(cardText.includes('#ctrl-alpha'));
    assert.ok(cardText.includes('Bot ID: B12345'));
    assert.ok(cardText.includes('App ID: A67890'));
    assert.ok(
      botCardMounted.findAll((el) => el.props?.['aria-label'] === '复制 Bot ID').length === 1
    );

    const srcRoot = path.join(PROJECT_ROOT, 'src');
    const scanSrc = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) scanSrc(p);
        else if (/\.(m?js|tsx?)$/.test(ent.name)) {
          const s = fs.readFileSync(p, 'utf8');
          assert.equal(s.includes('ui_set_active_repo'), false, `Legacy ui_set_active_repo found in ${p}`);
          assert.equal(s.includes('lastActiveRepo'), false, `Legacy lastActiveRepo found in ${p}`);
          assert.equal(s.includes('_localStorageSaved'), false, `Legacy _localStorageSaved found in ${p}`);
        }
      }
    };
    scanSrc(srcRoot);
  } finally {
    for (const m of mounts) {
      try { m?.unmount(); } catch {}
    }
    env.cleanup();
  }
});

test('Session isolation 9: CLI ignores foreign agent-shell PLUGIN_DATA and writes identify nonce to github-task-dispatch DB visible to MCP', async () => {
  const env = makeTempEnv('gtd-foreign-pd-');
  const tempHome = env.dir;
  const agyParent = path.join(tempHome, '.gemini', 'antigravity', 'plugin_data');
  const ownDataDir = path.join(agyParent, 'github-task-dispatch');
  const foreignDataDir = path.join(agyParent, 'other-plugin');
  const repoDir = path.join(tempHome, 'workspace-repo');
  fs.mkdirSync(ownDataDir, { recursive: true });
  fs.mkdirSync(foreignDataDir, { recursive: true });
  makeFakeGitRepo(repoDir, 'https://github.com/acme/repo-a.git');

  saveConfig(
    normalizeConfig({
      repos: [{ repo: 'acme/repo-a', alias: 'a', localPath: repoDir, enabled: true }],
      subscriptions: [makeSub('acme/repo-a', 'Control-A', 'control')],
    }),
    path.join(ownDataDir, 'config.json')
  );

  const binPath = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
  const cliEnv = {
    ...process.env,
    HOME: tempHome,
    PLUGIN_DATA: foreignDataDir,
    ANTIGRAVITY_CONVERSATION_ID: 'conv-foreign-pd-1',
  };
  delete cliEnv.GITHUB_TASK_DISPATCH_DATA_DIR;

  const client = startMcpStdioClient({
    dataDir: '',
    extraEnv: {
      HOME: tempHome,
      PLUGIN_DATA: ownDataDir,
    },
  });

  try {
    const out = execFileSync(
      process.execPath,
      [binPath, 'window', 'identify', '--nonce', 'pane_foreign_pd_1', '--workspace', repoDir],
      {
        cwd: repoDir,
        env: cliEnv,
        encoding: 'utf8',
      }
    );
    const cliRes = JSON.parse(out);
    assert.equal(cliRes.conversationId, 'conv-foreign-pd-1');
    assert.equal(cliRes.repo, 'acme/repo-a');

    assert.equal(
      fs.existsSync(path.join(foreignDataDir, 'dispatch.db')),
      false,
      'Foreign PLUGIN_DATA directory must never receive github-task-dispatch DB writes'
    );
    assert.equal(
      fs.existsSync(path.join(ownDataDir, 'dispatch.db')),
      true,
      'CLI must resolve github-task-dispatch own plugin_data directory'
    );

    await client.init();
    const stateRes = await client.rpc(2, 'tools/call', {
      name: 'ui_get_state',
      arguments: { identifyNonce: 'pane_foreign_pd_1' },
    });
    const sc = stateRes.result?.structuredContent;
    assert.equal(sc?.currentConversationId, 'conv-foreign-pd-1');
    assert.equal(sc?.sessionRepo, 'acme/repo-a');
    assert.equal(sc?.workspaceContext?.repo, 'acme/repo-a');
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('Session isolation 10: cross-host window_handshake MCP tool and initialize instructions support Antigravity hooks, shell-less desktop hosts, and Antigravity fallback', async () => {
  const env = makeTempEnv('gtd-handshake-');
  const repoADir = path.join(env.dir, 'repo-a');
  makeFakeGitRepo(repoADir, 'https://github.com/acme/repo-a.git');
  const subA = makeSub('acme/repo-a', 'Control-A', 'control', { conversationId: '' });
  saveConfig(
    normalizeConfig({
      repos: [{ repo: 'acme/repo-a', alias: 'a', localPath: repoADir, enabled: true }],
      subscriptions: [subA],
    }),
    env.cfgPath
  );

  // 1. Hook-injected / explicit window_handshake identify + generic shell-less desktop host flow
  const desktopClient = startMcpStdioClient({ dataDir: env.dir });
  try {
    const initRes = await desktopClient.init();
    const instructions = String(initRes?.result?.instructions || '');
    assert.ok(instructions.includes('window_handshake'), 'initialize instructions must mention window_handshake');
    assert.ok(instructions.includes('gtd: handshake'));
    assert.ok(instructions.includes('action: identify'));
    assert.ok(instructions.includes('action: bind'));
    assert.equal(instructions.includes('[GitHub Task Dispatch Identify]'), false);
    assert.equal(instructions.includes('[GitHub Task Dispatch Bind]'), false);

    // 1a. Hook-injected conversationId + workspacePath unlocks ui_get_state to acme/repo-a
    const hookIdRes = await desktopClient.rpc(2, 'tools/call', {
      name: 'window_handshake',
      arguments: {
        action: 'identify',
        nonce: 'pane_hook_1',
        conversationId: 'conv-hook-a',
        workspacePath: repoADir,
      },
    });
    const hookIdPayload = hookIdRes.result?.structuredContent;
    assert.equal(hookIdPayload?.ok, true);
    assert.equal(hookIdPayload?.action, 'identify');
    assert.equal(hookIdPayload?.conversationId, 'conv-hook-a');
    assert.equal(hookIdPayload?.repo, 'acme/repo-a');
    assert.equal(hookIdPayload?.identitySource, 'explicit');

    const hookStateRes = await desktopClient.rpc(3, 'tools/call', {
      name: 'ui_get_state',
      arguments: { identifyNonce: 'pane_hook_1' },
    });
    const hookState = hookStateRes.result?.structuredContent;
    assert.equal(hookState?.currentConversationId, 'conv-hook-a');
    assert.equal(hookState?.sessionRepo, 'acme/repo-a');
    assert.equal(hookState?.identifiedSession?.nonce, 'pane_hook_1');

    // 1b. Generic shell-less MCP desktop client (no conversationId, no Antigravity LS env):
    //     identify synthesizes session:<nonce> and unlocks ui_get_state; bind reuses it!
    const desktopIdRes = await desktopClient.rpc(4, 'tools/call', {
      name: 'window_handshake',
      arguments: {
        action: 'identify',
        nonce: 'pane_desktop_1',
      },
    });
    const desktopIdPayload = desktopIdRes.result?.structuredContent;
    assert.equal(desktopIdPayload?.ok, true);
    assert.equal(desktopIdPayload?.conversationId, 'session:pane_desktop_1');
    assert.equal(desktopIdPayload?.identitySource, 'nonce_session');
    assert.equal(desktopIdPayload?.host, 'mcp');

    const desktopStateRes = await desktopClient.rpc(5, 'tools/call', {
      name: 'ui_get_state',
      arguments: { identifyNonce: 'pane_desktop_1' },
    });
    assert.equal(desktopStateRes.result?.structuredContent?.currentConversationId, 'session:pane_desktop_1');

    const desktopBindRes = await desktopClient.rpc(6, 'tools/call', {
      name: 'window_handshake',
      arguments: {
        action: 'bind',
        subscriptionId: subA.id,
        nonce: 'pane_desktop_1',
      },
    });
    const desktopBindPayload = desktopBindRes.result?.structuredContent;
    assert.equal(desktopBindPayload?.ok, true);
    assert.equal(desktopBindPayload?.action, 'bind');
    assert.equal(desktopBindPayload?.conversationId, 'session:pane_desktop_1');
    assert.equal(desktopBindPayload?.identitySource, 'nonce_lookup');

    const cfgAfter = loadConfig(env.cfgPath);
    const subAfter = cfgAfter.subscriptions.find((s) => s.id === subA.id);
    assert.equal(subAfter?.conversationId, 'session:pane_desktop_1');
  } finally {
    await desktopClient.close();
  }

  // 2. Antigravity LS env present WITHOUT hook injection must return needsCliFallback: true
  const agyMissClient = startMcpStdioClient({
    dataDir: env.dir,
    extraEnv: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41999',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-tok-1',
    },
  });
  try {
    await agyMissClient.init();
    const missRes = await agyMissClient.rpc(2, 'tools/call', {
      name: 'window_handshake',
      arguments: {
        action: 'identify',
        nonce: 'pane_agy_miss_1',
      },
    });
    const missPayload = missRes.result?.structuredContent;
    assert.equal(missPayload?.ok, false);
    assert.equal(missPayload?.action, 'identify');
    assert.equal(missPayload?.needsCliFallback, true);
    assert.equal(missPayload?.nonce, 'pane_agy_miss_1');
    assert.equal(Boolean(missPayload?.conversationId), false);
  } finally {
    await agyMissClient.close();
    env.cleanup();
  }
});

test('Session isolation 11: event-driven long-poll handshake waits without 180s hard timeout, shows 30s gentle hint, handles cancel/disconnect retry, and completes bind', async () => {
  const env = makeTempEnv('gtd-slow-handshake-');
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevDateNow = Date.now;
  const prevSetInterval = globalThis.setInterval;
  const prevClearInterval = globalThis.clearInterval;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;

  let virtualNow = 1_700_000_000_000;
  let nextTimerId = 1;
  const intervals = new Map();
  const timeouts = new Map();
  const docListeners = new Map();
  const fakeDocument = {
    hidden: false,
    addEventListener: (ev, fn) => {
      const list = docListeners.get(ev) || [];
      list.push(fn);
      docListeners.set(ev, list);
    },
    removeEventListener: (ev, fn) => {
      const list = docListeners.get(ev) || [];
      docListeners.set(
        ev,
        list.filter((f) => f !== fn)
      );
    },
  };

  Date.now = () => virtualNow;
  globalThis.document = fakeDocument;
  globalThis.window = {
    open: () => null,
    localStorage: { getItem: () => '', setItem: () => {} },
  };
  globalThis.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => {
    intervals.delete(id);
  };
  globalThis.setTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timeouts.set(id, { fn, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timeouts.delete(id);
  };

  const fireSlowHintTimers = async () => {
    for (const [id, entry] of Array.from(timeouts.entries())) {
      if (entry.ms === 30_000) {
        timeouts.delete(id);
        await entry.fn();
      }
    }
    await new Promise((r) => prevSetTimeout(r, 15));
  };

  const runRecoveryPolls = async () => {
    for (const entry of Array.from(intervals.values())) {
      if (entry.ms === 4000) {
        await entry.fn();
      }
    }
    await new Promise((r) => prevSetTimeout(r, 15));
  };

  const mounts = [];
  const track = (m) => {
    mounts.push(m);
    return m;
  };

  try {
    const ui = await loadUiHarness(env.dir);
    assert.equal(ui.HANDSHAKE_WAIT_TIMEOUT_MS, undefined, 'Legacy 180s hard timeout constant must be removed');
    assert.equal(ui.HANDSHAKE_SLOW_HINT_MS, 30_000);
    assert.equal(ui.HANDSHAKE_WAIT_WINDOW_MS, 20_000);
    assert.equal(ui.HANDSHAKE_SLOW_HINT_TEXT, '当前模型耗时较长，完成后将自动刷新进入');
    assert.equal(ui.MAX_HANDSHAKE_TRANSIENT_RETRIES, 3);
    assert.deepEqual(ui.HANDSHAKE_TRANSIENT_RETRY_DELAYS_MS, [500, 1500, 3000]);

    const subA = makeSub('acme/repo-a', 'Control-A', 'control', { conversationId: '' });
    const repos = [
      {
        id: 'repo:acme/repo-a',
        repo: 'acme/repo-a',
        alias: 'a',
        localPath: '/tmp/a',
        enabled: true,
        factoryConfigPath: '',
        allowSelfWakeMarkers: true,
      },
    ];

    const flushMicrotasks = () => new Promise((r) => prevSetTimeout(r, 15));

    // --- 1. Long-poll identify wait: no 2s interval, 30s gentle hint, waits past 180s, resolves via ui_wait_handshake ---
    let sentMessages = [];
    let persistedNonces = new Map();
    let stateGetCalls = [];
    let waitCalls = [];
    let pendingWaitResolver = null;

    ui.__mockAppControl.hostCapabilities = { message: {} };
    ui.__mockAppControl.hostContext = undefined;
    ui.__mockAppControl.sendMessageHandler = async (msg) => {
      sentMessages.push(msg);
      return { isError: false };
    };
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        stateGetCalls.push(args || {});
        const nonce = String(args?.identifyNonce || '');
        const convId = persistedNonces.get(nonce) || String(args?.conversationId || '');
        if (convId) {
          return toolJson(
            makeBaseAppState({
              config: { repos, subscriptions: [subA] },
              currentConversationId: convId,
              sessionRepo: 'acme/repo-a',
              conversationTitles: { [convId]: 'Slow Model Chat' },
              identifiedSession: nonce
                ? {
                    nonce,
                    conversationId: convId,
                    repo: 'acme/repo-a',
                    localPath: '/tmp/a',
                    identifiedAt: virtualNow,
                  }
                : null,
            })
          );
        }
        return toolJson(
          makeBaseAppState({
            config: { repos, subscriptions: [subA] },
            currentConversationId: '',
            sessionRepo: '',
          })
        );
      }
      if (name === 'ui_action' && args?.action === 'ui_wait_handshake') {
        waitCalls.push(args.params || {});
        return new Promise((resolve) => {
          pendingWaitResolver = resolve;
        });
      }
      return toolJson({});
    };

    const mounted1 = track(
      ui.__mount(
        () =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
          ),
        {}
      )
    );
    await flushMicrotasks();
    mounted1.settle();

    assert.ok(mounted1.textOf().includes('识别当前对话'));
    const idBtn1 = mounted1.findAll(
      (el) => el.tag === 'button' && mounted1.textOf(el).includes('识别当前对话')
    )[0];
    mounted1.clickElement(idBtn1);
    await flushMicrotasks();
    mounted1.settle();

    assert.equal(sentMessages.length, 1);
    const nonce1 = sentMessages[0].content[0].text.match(/^nonce:\s*(\S+)$/m)[1];
    assert.equal(waitCalls.length, 1, 'Must immediately open ui_wait_handshake long-poll');
    assert.equal(waitCalls[0].action, 'identify');
    assert.equal(waitCalls[0].nonce, nonce1);
    assert.equal(waitCalls[0].waitTimeoutMs, 20_000);
    assert.equal(
      Array.from(intervals.values()).some((entry) => entry.ms === 2000),
      false,
      'Must NOT register 2000ms short-poll interval during identifyWait'
    );

    // First 20s long-poll window expires naturally -> re-hangs ui_wait_handshake cleanly
    virtualNow += 20_000;
    pendingWaitResolver(
      toolJson({
        matched: false,
        timedOut: true,
        cancelled: false,
        action: 'identify',
        state: makeBaseAppState({
          config: { repos, subscriptions: [subA] },
          currentConversationId: '',
          sessionRepo: '',
        }),
      })
    );
    await flushMicrotasks();
    mounted1.settle();
    assert.equal(waitCalls.length, 2, 'Must re-hang ui_wait_handshake after timedOut window');
    assert.ok(mounted1.textOf().includes('正在识别当前对话'));
    assert.equal(mounted1.textOf().includes(ui.HANDSHAKE_SLOW_HINT_TEXT), false);

    // At 30s: smooth transition to gentle hint without interrupting wait, destroying nonce, or showing error box
    virtualNow += 10_000;
    await fireSlowHintTimers();
    mounted1.settle();
    assert.ok(mounted1.textOf().includes('正在识别当前对话'));
    assert.ok(mounted1.textOf().includes(ui.HANDSHAKE_SLOW_HINT_TEXT));
    assert.equal(mounted1.textOf().includes('识别本窗口超时'), false);
    assert.equal(mounted1.findAll((el) => el.props?.role === 'alert').length, 0);

    // Even at 240s (> legacy 180s): still waiting cleanly; signal resolves ui_wait_handshake -> unlocks immediately
    virtualNow += 210_000;
    persistedNonces.set(nonce1, 'conv-late-longpoll');
    pendingWaitResolver(
      toolJson({
        matched: true,
        timedOut: false,
        cancelled: false,
        action: 'identify',
        conversationId: 'conv-late-longpoll',
        state: makeBaseAppState({
          config: { repos, subscriptions: [subA] },
          currentConversationId: 'conv-late-longpoll',
          sessionRepo: 'acme/repo-a',
          conversationTitles: { 'conv-late-longpoll': 'Slow Model Chat' },
          identifiedSession: {
            nonce: nonce1,
            conversationId: 'conv-late-longpoll',
            repo: 'acme/repo-a',
            localPath: '/tmp/a',
            identifiedAt: virtualNow,
          },
        }),
      })
    );
    await flushMicrotasks();
    mounted1.settle();
    assert.ok(mounted1.textOf().includes('acme/repo-a'), 'Long-poll match must auto-enter repo workspace');
    assert.equal(mounted1.textOf().includes('未关联当前对话'), false);
    assert.equal(sentMessages.length, 1);
    mounted1.unmount();

    // --- 2. Manual cancel preserves nonce + background recovery / recheck / retry short-circuit ---
    sentMessages = [];
    persistedNonces = new Map();
    waitCalls = [];
    pendingWaitResolver = null;

    const mounted2 = track(
      ui.__mount(
        () =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
          ),
        {}
      )
    );
    await flushMicrotasks();
    mounted2.settle();

    const idBtn2 = mounted2.findAll(
      (el) => el.tag === 'button' && mounted2.textOf(el).includes('识别当前对话')
    )[0];
    mounted2.clickElement(idBtn2);
    await flushMicrotasks();
    mounted2.settle();
    const nonce2 = sentMessages[0].content[0].text.match(/^nonce:\s*(\S+)$/m)[1];

    const cancelBtn2 = mounted2.findAll(
      (el) => el.tag === 'button' && mounted2.textOf(el).trim() === '取消'
    )[0];
    assert.ok(cancelBtn2);
    mounted2.clickElement(cancelBtn2);
    await flushMicrotasks();
    mounted2.settle();
    assert.ok(mounted2.textOf().includes('重新检查状态'));

    // Background 4s recovery poll pauses while document.hidden === true, unlocks when visible
    const callsBeforeHidden = stateGetCalls.length;
    fakeDocument.hidden = true;
    await runRecoveryPolls();
    assert.equal(stateGetCalls.length, callsBeforeHidden, 'Background recovery poll must pause when hidden');
    fakeDocument.hidden = false;
    persistedNonces.set(nonce2, 'conv-cancel-recover');
    await runRecoveryPolls();
    await flushMicrotasks();
    mounted2.settle();
    assert.ok(mounted2.textOf().includes('acme/repo-a'));
    mounted2.unmount();

    // --- 3. Real MCP disconnect/error rechecks truth source & retries <= 3 times (500->1500->3000ms) before failing loud ---
    sentMessages = [];
    persistedNonces = new Map();
    const rejectWaitQueue = [];
    let waitAttemptCount3 = 0;
    let stateRecheckCalls3 = 0;
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        stateRecheckCalls3 += 1;
        const nonce = String(args?.identifyNonce || '');
        const convId = persistedNonces.get(nonce) || String(args?.conversationId || '');
        if (convId) {
          return toolJson(
            makeBaseAppState({
              config: { repos, subscriptions: [subA] },
              currentConversationId: convId,
              sessionRepo: 'acme/repo-a',
              conversationTitles: { [convId]: 'Recovered Chat' },
              identifiedSession: nonce
                ? { nonce, conversationId: convId, repo: 'acme/repo-a', identifiedAt: virtualNow }
                : null,
            })
          );
        }
        return toolJson(
          makeBaseAppState({
            config: { repos, subscriptions: [subA] },
            currentConversationId: '',
            sessionRepo: '',
          })
        );
      }
      if (name === 'ui_action' && args?.action === 'ui_wait_handshake') {
        waitAttemptCount3 += 1;
        return new Promise((_resolve, reject) => {
          rejectWaitQueue.push(reject);
        });
      }
      return toolJson({});
    };

    const mounted3 = track(
      ui.__mount(
        () =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
          ),
        {}
      )
    );
    await flushMicrotasks();
    mounted3.settle();

    const idBtn3 = mounted3.findAll(
      (el) => el.tag === 'button' && mounted3.textOf(el).includes('识别当前对话')
    )[0];
    mounted3.clickElement(idBtn3);
    await flushMicrotasks();
    mounted3.settle();
    const nonce3 = sentMessages[0].content[0].text.match(/^nonce:\s*(\S+)$/m)[1];

    const observedRetryBackoffs = [];
    for (const expectedDelay of [500, 1500, 3000]) {
      const stateCallsBeforeRecheck = stateRecheckCalls3;
      rejectWaitQueue.shift()(new Error('MCP transport closed'));
      await flushMicrotasks();
      mounted3.settle();
      assert.ok(stateRecheckCalls3 > stateCallsBeforeRecheck, 'Must re-check SQLite truth source on transport error');
      assert.equal(mounted3.textOf().includes('识别等待中断'), false, 'Must not fail loud before exhausting 3 retries');
      const backoffEntry = Array.from(timeouts.entries()).find(([, entry]) => entry.ms === expectedDelay);
      assert.ok(backoffEntry, `Expected ${expectedDelay}ms transient retry backoff timer`);
      observedRetryBackoffs.push(backoffEntry[1].ms);
      timeouts.delete(backoffEntry[0]);
      virtualNow += expectedDelay;
      await backoffEntry[1].fn();
      await flushMicrotasks();
      mounted3.settle();
    }
    assert.deepEqual(observedRetryBackoffs, [500, 1500, 3000]);
    assert.equal(waitAttemptCount3, 4, 'Must attempt 1 initial + 3 bounded retries before failing');

    // 4th consecutive failure exceeds MAX_HANDSHAKE_TRANSIENT_RETRIES -> fail loud and keep nonce for recheck
    rejectWaitQueue.shift()(new Error('MCP transport closed'));
    await flushMicrotasks();
    mounted3.settle();
    assert.ok(mounted3.textOf().includes('识别等待中断'));
    assert.ok(mounted3.textOf().includes('重新检查状态'));

    const recheckMissBtn = mounted3.findAll(
      (el) => el.tag === 'button' && mounted3.textOf(el).includes('重新检查状态')
    )[0];
    mounted3.clickElement(recheckMissBtn);
    await flushMicrotasks();
    mounted3.settle();
    assert.ok(mounted3.textOf().includes('尚未检测到识别结果'));

    persistedNonces.set(nonce3, 'conv-recheck-ok');
    const retryBtn3 = mounted3.findAll(
      (el) => el.tag === 'button' && mounted3.textOf(el).includes('识别当前对话')
    )[0];
    mounted3.clickElement(retryBtn3);
    await flushMicrotasks();
    mounted3.settle();
    assert.equal(sentMessages.length, 1, 'Retry must short-circuit without extra sendMessage when nonce is persisted');
    assert.ok(mounted3.textOf().includes('acme/repo-a'));
    mounted3.unmount();

    // --- 4. bindingWait uses ui_wait_handshake (no 2s interval), shows 30s gentle hint, completes past 180s ---
    sentMessages = [];
    waitCalls = [];
    pendingWaitResolver = null;
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        return toolJson(
          makeBaseAppState({
            config: { repos, subscriptions: [subA] },
            currentConversationId: '',
            sessionRepo: 'acme/repo-a',
            workspaceContext: {
              localPath: '/tmp/a',
              repo: 'acme/repo-a',
              hasFactoryConfig: false,
              factoryConfigPath: '',
            },
          })
        );
      }
      if (name === 'ui_action' && args?.action === 'ui_wait_handshake') {
        waitCalls.push(args.params || {});
        return new Promise((resolve) => {
          pendingWaitResolver = resolve;
        });
      }
      return toolJson({});
    };
    const mounted5 = track(
      ui.__mount(
        () =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
          ),
        {}
      )
    );
    await flushMicrotasks();
    mounted5.settle();
    const bindSlowBtn = mounted5.findAll(
      (el) => el.tag === 'button' && mounted5.textOf(el).includes('绑定本窗口')
    )[0];
    assert.ok(bindSlowBtn);
    mounted5.clickElement(bindSlowBtn);
    await flushMicrotasks();
    mounted5.settle();
    assert.equal(sentMessages.length, 1);
    assert.equal(waitCalls.length, 1);
    assert.equal(waitCalls[0].action, 'bind');
    assert.equal(waitCalls[0].subscriptionId, subA.id);
    assert.equal(
      Array.from(intervals.values()).some((entry) => entry.ms === 2000),
      false,
      'Must NOT register 2000ms short-poll interval during bindingWait'
    );

    virtualNow += 30_000;
    await fireSlowHintTimers();
    mounted5.settle();
    assert.ok(mounted5.textOf().includes(ui.HANDSHAKE_SLOW_HINT_TEXT));
    assert.equal(mounted5.textOf().includes('等待绑定超时'), false);

    virtualNow += 180_000;
    pendingWaitResolver(
      toolJson({
        matched: true,
        timedOut: false,
        cancelled: false,
        action: 'bind',
        conversationId: 'conv-bind-longpoll',
        state: makeBaseAppState({
          config: { repos, subscriptions: [{ ...subA, conversationId: 'conv-bind-longpoll' }] },
          currentConversationId: 'conv-bind-longpoll',
          sessionRepo: 'acme/repo-a',
          conversationTitles: { 'conv-bind-longpoll': 'Bound Slow Chat' },
          lastBindEvent: {
            subscriptionId: subA.id,
            memberId: '',
            conversationId: 'conv-bind-longpoll',
            boundAt: virtualNow,
          },
        }),
      })
    );
    await flushMicrotasks();
    mounted5.settle();
    assert.ok(mounted5.textOf().includes('窗口绑定成功'));
    assert.equal(mounted5.textOf().includes('等待绑定超时'), false);
    mounted5.unmount();

    // --- 5. Superseded identifyWait clears wait state, shows gentle toast, and resumes recovery polling ---
    sentMessages = [];
    persistedNonces = new Map();
    waitCalls = [];
    pendingWaitResolver = null;
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        stateGetCalls.push(args || {});
        const nonce = String(args?.identifyNonce || '');
        const convId = persistedNonces.get(nonce) || String(args?.conversationId || '');
        if (convId) {
          return toolJson(
            makeBaseAppState({
              config: { repos, subscriptions: [subA] },
              currentConversationId: convId,
              sessionRepo: 'acme/repo-a',
              conversationTitles: { [convId]: 'Superseded Recovered Chat' },
              identifiedSession: nonce
                ? { nonce, conversationId: convId, repo: 'acme/repo-a', identifiedAt: virtualNow }
                : null,
            })
          );
        }
        return toolJson(
          makeBaseAppState({
            config: { repos, subscriptions: [subA] },
            currentConversationId: '',
            sessionRepo: '',
          })
        );
      }
      if (name === 'ui_action' && args?.action === 'ui_wait_handshake') {
        waitCalls.push(args.params || {});
        return new Promise((resolve) => {
          pendingWaitResolver = resolve;
        });
      }
      return toolJson({});
    };

    const mounted6 = track(
      ui.__mount(
        () =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
          ),
        {}
      )
    );
    await flushMicrotasks();
    mounted6.settle();

    const idBtn6 = mounted6.findAll(
      (el) => el.tag === 'button' && mounted6.textOf(el).includes('识别当前对话')
    )[0];
    mounted6.clickElement(idBtn6);
    await flushMicrotasks();
    mounted6.settle();
    const nonce6 = sentMessages[0].content[0].text.match(/^nonce:\s*(\S+)$/m)[1];
    assert.ok(mounted6.textOf().includes('正在识别当前对话'));

    pendingWaitResolver(
      toolJson({
        matched: false,
        timedOut: false,
        cancelled: true,
        reason: 'superseded',
        action: 'identify',
        state: null,
      })
    );
    await flushMicrotasks();
    mounted6.settle();

    assert.ok(mounted6.textOf().includes('识别等待已由新请求接管'));
    assert.equal(mounted6.textOf().includes('正在识别当前对话'), false);
    assert.ok(mounted6.textOf().includes('重新检查状态'));
    assert.equal(mounted6.findAll((el) => el.props?.role === 'alert').length, 0);

    persistedNonces.set(nonce6, 'conv-superseded-recover');
    await runRecoveryPolls();
    await flushMicrotasks();
    mounted6.settle();
    assert.ok(mounted6.textOf().includes('acme/repo-a'));
    mounted6.unmount();

    // --- 6. Single-window identify -> bind clears identifyWait; external superseded bindingWait clears wait & resumes live poll ---
    sentMessages = [];
    waitCalls = [];
    const waitResolvers = [];
    let pollStateCalls = 0;
    let boundConvInServer = '';
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        pollStateCalls += 1;
        return toolJson(
          makeBaseAppState({
            config: {
              repos,
              subscriptions: [boundConvInServer ? { ...subA, conversationId: boundConvInServer } : subA],
            },
            currentConversationId: '',
            sessionRepo: 'acme/repo-a',
            workspaceContext: {
              localPath: '/tmp/a',
              repo: 'acme/repo-a',
              hasFactoryConfig: false,
              factoryConfigPath: '',
            },
          })
        );
      }
      if (name === 'ui_action' && args?.action === 'ui_wait_handshake') {
        waitCalls.push(args.params || {});
        return new Promise((resolve) => {
          waitResolvers.push(resolve);
        });
      }
      return toolJson({});
    };

    const mounted7 = track(
      ui.__mount(
        () =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
          ),
        {}
      )
    );
    await flushMicrotasks();
    mounted7.settle();

    // Start identify from compact unidentified banner
    const identityIdentifyBtn = mounted7.findAll(
      (el) => el.tag === 'button' && mounted7.textOf(el).includes('识别本窗口')
    )[0];
    assert.ok(identityIdentifyBtn);
    mounted7.clickElement(identityIdentifyBtn);
    await flushMicrotasks();
    mounted7.settle();
    assert.equal(waitCalls.length, 1);
    assert.equal(waitCalls[0].action, 'identify');
    assert.ok(mounted7.textOf().includes('识别中...'));

    // Switch to bind in the same window via NextStepCard -> must clear identifyWait and open bind wait
    const bindBtn7 = mounted7.findAll(
      (el) => el.tag === 'button' && mounted7.textOf(el).includes('绑定本窗口')
    )[0];
    assert.ok(bindBtn7);
    mounted7.clickElement(bindBtn7);
    await flushMicrotasks();
    mounted7.settle();
    assert.equal(waitCalls.length, 2);
    assert.equal(waitCalls[1].action, 'bind');
    assert.equal(mounted7.textOf().includes('识别中...'), false);
    assert.ok(mounted7.textOf().includes('绑定中'));

    // Late superseded response for the cleaned-up identify effect must be ignored (must NOT clear active bind wait)
    waitResolvers[0](
      toolJson({
        matched: false,
        timedOut: false,
        cancelled: true,
        reason: 'superseded',
        action: 'identify',
        state: null,
      })
    );
    await flushMicrotasks();
    mounted7.settle();
    assert.ok(mounted7.textOf().includes('绑定中'));
    assert.equal(mounted7.textOf().includes('识别等待已由新请求接管'), false);

    // External window supersedes the active bindingWait -> clears bindingWait, unlocks identify banner, and resumes live poll
    waitResolvers[1](
      toolJson({
        matched: false,
        timedOut: false,
        cancelled: true,
        reason: 'superseded',
        action: 'bind',
        state: null,
      })
    );
    await flushMicrotasks();
    mounted7.settle();

    assert.ok(mounted7.textOf().includes('绑定等待已由新请求接管'));
    assert.equal(mounted7.textOf().includes('绑定中'), false);
    const reenabledIdentifyBtn = mounted7.findAll(
      (el) => el.tag === 'button' && mounted7.textOf(el).includes('识别本窗口')
    )[0];
    assert.ok(reenabledIdentifyBtn && !reenabledIdentifyBtn.props?.disabled);

    const pollsBefore = pollStateCalls;
    boundConvInServer = 'conv-after-superseded';
    await runRecoveryPolls();
    await flushMicrotasks();
    mounted7.settle();
    assert.ok(pollStateCalls > pollsBefore, 'shouldLivePoll must resume after superseded wait clears');
    mounted7.unmount();
  } finally {
    for (const m of mounts) {
      try { m.unmount(); } catch {}
    }
    Date.now = prevDateNow;
    globalThis.setInterval = prevSetInterval;
    globalThis.clearInterval = prevClearInterval;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    env.cleanup();
  }
});

test('Static hygiene: test/session-isolation.test.mjs contains zero U+00B7 middle-dot', () => {
  const src = fs.readFileSync(path.join(PROJECT_ROOT, 'test', 'session-isolation.test.mjs'), 'utf8');
  assert.equal(src.includes('\u00b7'), false);
});

test('Session isolation 12: transient shutdown recheck & bounded backoff reconnect (identify + bind) and no retry on superseded/manual cancel', async () => {
  const env = makeTempEnv('gtd-transient-hs-');
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevDateNow = Date.now;
  const prevSetInterval = globalThis.setInterval;
  const prevClearInterval = globalThis.clearInterval;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;

  let virtualNow = 1_700_000_500_000;
  let nextTimerId = 1;
  const intervals = new Map();
  const timeouts = new Map();
  const fakeDocument = {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  Date.now = () => virtualNow;
  globalThis.document = fakeDocument;
  globalThis.window = {
    open: () => null,
    localStorage: { getItem: () => '', setItem: () => {} },
  };
  globalThis.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => {
    intervals.delete(id);
  };
  globalThis.setTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timeouts.set(id, { fn, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timeouts.delete(id);
  };

  const mounts = [];
  const track = (m) => {
    mounts.push(m);
    return m;
  };
  const flushMicrotasks = () => new Promise((r) => prevSetTimeout(r, 15));

  const fireNextBackoff = async (expectedMs) => {
    const hit = Array.from(timeouts.entries()).find(([, entry]) => entry.ms === expectedMs);
    assert.ok(hit, `Expected ${expectedMs}ms backoff timer in timeouts`);
    timeouts.delete(hit[0]);
    virtualNow += expectedMs;
    await hit[1].fn();
    await flushMicrotasks();
  };

  try {
    const ui = await loadUiHarness(env.dir);
    const subA = makeSub('acme/repo-a', 'Control-A', 'control', { conversationId: '' });
    const repos = [
      {
        id: 'repo:acme/repo-a',
        repo: 'acme/repo-a',
        alias: 'a',
        localPath: '/tmp/a',
        enabled: true,
        factoryConfigPath: '',
        allowSelfWakeMarkers: true,
      },
    ];

    // --- 1. Identify: shutdown -> truth-source recheck hits immediately -> converges without error toast or retries ---
    let sentMessages = [];
    let persistedNonces = new Map();
    let waitResolvers = [];
    let waitCalls = [];

    ui.__mockAppControl.hostCapabilities = { message: {} };
    ui.__mockAppControl.hostContext = undefined;
    ui.__mockAppControl.sendMessageHandler = async (msg) => {
      sentMessages.push(msg);
      return { isError: false };
    };
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        const nonce = String(args?.identifyNonce || '');
        const convId = persistedNonces.get(nonce) || String(args?.conversationId || '');
        return toolJson(
          makeBaseAppState({
            config: { repos, subscriptions: [subA] },
            currentConversationId: convId,
            sessionRepo: convId ? 'acme/repo-a' : '',
            conversationTitles: convId ? { [convId]: 'Shutdown Hit Chat' } : {},
            identifiedSession:
              nonce && convId
                ? { nonce, conversationId: convId, repo: 'acme/repo-a', identifiedAt: virtualNow }
                : null,
          })
        );
      }
      if (name === 'ui_action' && args?.action === 'ui_wait_handshake') {
        waitCalls.push(args.params || {});
        return new Promise((resolve) => {
          waitResolvers.push(resolve);
        });
      }
      return toolJson({});
    };

    const m1 = track(
      ui.__mount(
        () =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
          ),
        {}
      )
    );
    await flushMicrotasks();
    m1.settle();

    m1.clickElement(m1.findAll((el) => el.tag === 'button' && m1.textOf(el).includes('识别当前对话'))[0]);
    await flushMicrotasks();
    m1.settle();
    const nonce1 = sentMessages[0].content[0].text.match(/^nonce:\s*(\S+)$/m)[1];

    persistedNonces.set(nonce1, 'conv-shutdown-recheck-hit');
    waitResolvers[0](
      toolJson({ matched: false, timedOut: false, cancelled: true, reason: 'shutdown', action: 'identify', state: null })
    );
    await flushMicrotasks();
    m1.settle();
    assert.equal(waitCalls.length, 1, 'Must not re-hang ui_wait_handshake when recheck already matched');
    assert.ok(m1.textOf().includes('acme/repo-a'));
    assert.equal(m1.textOf().includes('识别等待已中断'), false);
    assert.equal(m1.findAll((el) => el.props?.role === 'alert').length, 0);
    m1.unmount();

    // --- 2. Identify: shutdown -> 2 transient retries (500ms -> 1500ms) -> recovers cleanly ---
    sentMessages = [];
    persistedNonces = new Map();
    waitResolvers = [];
    waitCalls = [];

    const m2 = track(
      ui.__mount(
        () =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
          ),
        {}
      )
    );
    await flushMicrotasks();
    m2.settle();
    m2.clickElement(m2.findAll((el) => el.tag === 'button' && m2.textOf(el).includes('识别当前对话'))[0]);
    await flushMicrotasks();
    m2.settle();
    const nonce2 = sentMessages[0].content[0].text.match(/^nonce:\s*(\S+)$/m)[1];

    waitResolvers[0](
      toolJson({ matched: false, timedOut: false, cancelled: true, reason: 'shutdown', action: 'identify', state: null })
    );
    await flushMicrotasks();
    m2.settle();
    assert.equal(m2.textOf().includes('识别等待已中断'), false);
    await fireNextBackoff(500);
    m2.settle();
    assert.equal(waitCalls.length, 2);

    waitResolvers[1](
      toolJson({ matched: false, timedOut: false, cancelled: true, reason: 'exit', action: 'identify', state: null })
    );
    await flushMicrotasks();
    m2.settle();
    await fireNextBackoff(1500);
    m2.settle();
    assert.equal(waitCalls.length, 3);

    persistedNonces.set(nonce2, 'conv-retry-recovered');
    waitResolvers[2](
      toolJson({
        matched: true,
        timedOut: false,
        cancelled: false,
        action: 'identify',
        conversationId: 'conv-retry-recovered',
        state: makeBaseAppState({
          config: { repos, subscriptions: [subA] },
          currentConversationId: 'conv-retry-recovered',
          sessionRepo: 'acme/repo-a',
          conversationTitles: { 'conv-retry-recovered': 'Recovered Chat' },
          identifiedSession: {
            nonce: nonce2,
            conversationId: 'conv-retry-recovered',
            repo: 'acme/repo-a',
            identifiedAt: virtualNow,
          },
        }),
      })
    );
    await flushMicrotasks();
    m2.settle();
    assert.ok(m2.textOf().includes('acme/repo-a'));
    assert.equal(m2.textOf().includes('识别等待已中断'), false);
    m2.unmount();

    // --- 3. Bind: shutdown -> recheck hit immediate success; and exhaustion (> 3 retries) fails loud ---
    sentMessages = [];
    waitResolvers = [];
    waitCalls = [];
    let boundConvInDb = '';

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        return toolJson(
          makeBaseAppState({
            config: {
              repos,
              subscriptions: [boundConvInDb ? { ...subA, conversationId: boundConvInDb } : subA],
            },
            currentConversationId: '',
            sessionRepo: 'acme/repo-a',
            workspaceContext: {
              localPath: '/tmp/a',
              repo: 'acme/repo-a',
              hasFactoryConfig: false,
              factoryConfigPath: '',
            },
            conversationTitles: boundConvInDb ? { [boundConvInDb]: 'Bind Recheck Win' } : {},
            lastBindEvent: boundConvInDb
              ? {
                  subscriptionId: subA.id,
                  memberId: '',
                  conversationId: boundConvInDb,
                  boundAt: virtualNow,
                }
              : null,
          })
        );
      }
      if (name === 'ui_action' && args?.action === 'ui_wait_handshake') {
        waitCalls.push(args.params || {});
        return new Promise((resolve) => {
          waitResolvers.push(resolve);
        });
      }
      return toolJson({});
    };

    const m3 = track(
      ui.__mount(
        () =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
          ),
        {}
      )
    );
    await flushMicrotasks();
    m3.settle();
    m3.clickElement(m3.findAll((el) => el.tag === 'button' && m3.textOf(el).includes('绑定本窗口'))[0]);
    await flushMicrotasks();
    m3.settle();
    assert.equal(waitCalls.length, 1);

    boundConvInDb = 'conv-bind-recheck-hit';
    waitResolvers[0](
      toolJson({ matched: false, timedOut: false, cancelled: true, reason: 'shutdown', action: 'bind', state: null })
    );
    await flushMicrotasks();
    m3.settle();
    assert.equal(waitCalls.length, 1, 'Bind recheck match must converge without extra wait call');
    assert.ok(m3.textOf().includes('窗口绑定成功'));
    assert.equal(m3.textOf().includes('绑定等待已中断'), false);
    m3.unmount();

    // --- 4. Bind: exceeds 3 transient retries -> clears wait state & shows error toast ---
    boundConvInDb = '';
    sentMessages = [];
    waitResolvers = [];
    waitCalls = [];
    const m4 = track(
      ui.__mount(
        () =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
          ),
        {}
      )
    );
    await flushMicrotasks();
    m4.settle();
    m4.clickElement(m4.findAll((el) => el.tag === 'button' && m4.textOf(el).includes('绑定本窗口'))[0]);
    await flushMicrotasks();
    m4.settle();

    for (const [idx, delay] of [500, 1500, 3000].entries()) {
      waitResolvers[idx](
        toolJson({ matched: false, timedOut: false, cancelled: true, reason: 'aborted', action: 'bind', state: null })
      );
      await flushMicrotasks();
      m4.settle();
      assert.equal(m4.textOf().includes('绑定等待已中断'), false);
      await fireNextBackoff(delay);
      m4.settle();
    }
    assert.equal(waitCalls.length, 4);
    waitResolvers[3](
      toolJson({ matched: false, timedOut: false, cancelled: true, reason: 'error', error: 'DB unavailable', action: 'bind', state: null })
    );
    await flushMicrotasks();
    m4.settle();
    assert.ok(m4.textOf().includes('绑定等待已中断'));
    assert.equal(m4.textOf().includes('绑定中'), false);
    m4.unmount();

    // --- 5. Superseded does NOT retry or recheck, and manual cancel during backoff clears timer without retrying ---
    sentMessages = [];
    waitResolvers = [];
    waitCalls = [];
    let recheckStateGets = 0;
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') {
        recheckStateGets += 1;
        return toolJson(
          makeBaseAppState({
            config: { repos, subscriptions: [subA] },
            currentConversationId: '',
            sessionRepo: '',
          })
        );
      }
      if (name === 'ui_action' && args?.action === 'ui_wait_handshake') {
        waitCalls.push(args.params || {});
        return new Promise((resolve) => {
          waitResolvers.push(resolve);
        });
      }
      return toolJson({});
    };

    const m5 = track(
      ui.__mount(
        () =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
          ),
        {}
      )
    );
    await flushMicrotasks();
    m5.settle();
    m5.clickElement(m5.findAll((el) => el.tag === 'button' && m5.textOf(el).includes('识别当前对话'))[0]);
    await flushMicrotasks();
    m5.settle();
    const stateGetsBeforeSuperseded = recheckStateGets;
    waitResolvers[0](
      toolJson({ matched: false, timedOut: false, cancelled: true, reason: 'superseded', action: 'identify', state: null })
    );
    await flushMicrotasks();
    m5.settle();
    assert.equal(waitCalls.length, 1, 'superseded must never retry');
    assert.equal(recheckStateGets, stateGetsBeforeSuperseded, 'superseded must not run transient recheck');
    assert.equal(
      Array.from(timeouts.values()).some((entry) => entry.ms === 500 || entry.ms === 1500 || entry.ms === 3000),
      false,
      'superseded must not schedule backoff timers'
    );
    assert.ok(m5.textOf().includes('识别等待已由新请求接管'));

    // Start again, enter 500ms backoff after shutdown, then click manual Cancel -> clears 500ms timer & stops loop
    m5.clickElement(m5.findAll((el) => el.tag === 'button' && m5.textOf(el).includes('识别当前对话'))[0]);
    await flushMicrotasks();
    m5.settle();
    assert.equal(waitCalls.length, 2);
    waitResolvers[1](
      toolJson({ matched: false, timedOut: false, cancelled: true, reason: 'shutdown', action: 'identify', state: null })
    );
    await flushMicrotasks();
    m5.settle();
    assert.equal(
      Array.from(timeouts.values()).some((entry) => entry.ms === 500),
      true,
      'Expected 500ms backoff timer to be pending before manual cancel'
    );
    const cancelBtn = m5.findAll((el) => el.tag === 'button' && m5.textOf(el).trim() === '取消')[0];
    assert.ok(cancelBtn);
    m5.clickElement(cancelBtn);
    await flushMicrotasks();
    m5.settle();
    assert.equal(
      Array.from(timeouts.values()).some((entry) => entry.ms === 500),
      false,
      'Manual cancel during backoff must clear the pending 500ms timer'
    );
    assert.equal(waitCalls.length, 2, 'Manual cancel during backoff must not issue another wait call');

    // Unmount during 500ms backoff must also clear the pending timer & never issue another wait call
    m5.clickElement(m5.findAll((el) => el.tag === 'button' && m5.textOf(el).includes('识别当前对话'))[0]);
    await flushMicrotasks();
    m5.settle();
    assert.equal(waitCalls.length, 3);
    waitResolvers[2](
      toolJson({ matched: false, timedOut: false, cancelled: true, reason: 'shutdown', action: 'identify', state: null })
    );
    await flushMicrotasks();
    m5.settle();
    assert.equal(
      Array.from(timeouts.values()).some((entry) => entry.ms === 500),
      true,
      'Expected 500ms backoff timer before unmount'
    );
    m5.unmount();
    await flushMicrotasks();
    assert.equal(
      Array.from(timeouts.values()).some((entry) => entry.ms === 500),
      false,
      'Component unmount during backoff must clear the pending 500ms timer'
    );
    assert.equal(waitCalls.length, 3, 'Component unmount during backoff must not retry');
  } finally {
    for (const m of mounts) {
      try {
        m.unmount();
      } catch (err) {
        assert.ok(err);
      }
    }
    Date.now = prevDateNow;
    globalThis.setInterval = prevSetInterval;
    globalThis.clearInterval = prevClearInterval;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    env.cleanup();
  }
});
