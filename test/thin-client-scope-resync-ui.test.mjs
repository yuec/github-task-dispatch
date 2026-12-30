import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import {
  MIDDLE_DOT,
  PROJECT_ROOT,
  createRadixInlineStubPlugin,
  readSrc,
} from './helpers/host-target-ui-harness.mjs';

const SCOPE_A = 'github.com|default|acme/alpha';
const SCOPE_B = 'github.com|default|acme/beta';
const SCOPE_C = 'github.com|default|acme/gamma';
const CENTER_A = 'node:center-a';
const CENTER_B = 'node:center-b';
const CLUSTER_A = 'cluster:alpha';
const CLUSTER_B = 'cluster:beta';
const SUB_CTRL_A = `sub:${SCOPE_A}:ctrl`;
const SUB_WORKER_A = `sub:${SCOPE_A}:worker`;
const CONV_ID = 'conv-394';
const T1 = 1798630000000;

function countLines(relPath) {
  const raw = readSrc(relPath);
  return raw ? raw.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
}

function makeTmpDir(t, prefix = 'gtd-resync-ui-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function bundleResyncUi(t) {
  const dir = makeTmpDir(t, 'gtd-resync-ui-bundle-');
  const reactShimPath = path.join(dir, 'react-shim.mjs');
  const entryPath = path.join(dir, 'entry.ts');
  const outPath = path.join(dir, 'bundle.mjs');

  fs.writeFileSync(
    reactShimPath,
    `
export const Fragment = Symbol.for('react.fragment');
const ELEMENT_TYPE = Symbol.for('react.transitional.element');
let currentCtx = null;
let rootState = null;

function areDepsEqual(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return false;
  return true;
}

export class Component {
  constructor(props) {
    this.props = props || {};
    this.state = null;
  }
  setState(partial) {
    const next = typeof partial === 'function' ? partial(this.state, this.props) : partial;
    this.state = { ...(this.state || {}), ...(next || {}) };
    if (rootState) rootState.dirty = true;
  }
  render() { return null; }
}
Component.prototype.isReactComponent = {};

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
export const StrictMode = ({ children }) => children;
export const Children = {
  toArray(children) {
    if (children === null || children === undefined || typeof children === 'boolean') return [];
    return Array.isArray(children) ? children.flat(Infinity) : [children];
  },
};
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

export function __mount(Comp, initialProps = {}) {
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
      try { return renderNode(children, pathKey + '.ctx', parentDom); }
      finally { ctx._currentValue = prevVal; }
    }
    if (typeof node.type === 'function') {
      const key = node.key !== null ? pathKey + ':' + String(node.key) : pathKey;
      const isClass = Boolean(node.type.prototype && node.type.prototype.isReactComponent);
      if (isClass) {
        let inst = instances.get(key);
        if (!inst || inst.type !== node.type) {
          inst = { type: node.type, hooks: [], classInst: new node.type(node.props || {}) };
          instances.set(key, inst);
        } else {
          inst.classInst.props = node.props || {};
        }
        try {
          return renderNode(inst.classInst.render(), key + '.c', parentDom);
        } catch (err) {
          if (typeof node.type.getDerivedStateFromError === 'function') {
            const derived = node.type.getDerivedStateFromError(err);
            inst.classInst.state = { ...(inst.classInst.state || {}), ...(derived || {}) };
            return renderNode(inst.classInst.render(), key + '.c-fallback', parentDom);
          }
          throw err;
        }
      }
      let inst = instances.get(key);
      if (!inst || inst.type !== node.type) {
        inst = { type: node.type, hooks: [] };
        instances.set(key, inst);
      }
      inst.hookIdx = 0;
      const prevCtx = currentCtx;
      currentCtx = inst;
      let rendered;
      try { rendered = node.type(node.props || {}); }
      finally { currentCtx = prevCtx; }
      return renderNode(rendered, key + '.f', parentDom);
    }
    if (typeof node.type === 'string') {
      const el = { tag: node.type, props: { ...(node.props || {}) }, parent: parentDom, children: [] };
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
      tree = renderNode(createElement(Comp, currentProps), 'root');
      const effects = state.pendingEffects.splice(0);
      for (const rec of effects) {
        if (typeof rec.cleanup === 'function') rec.cleanup();
        const cleanup = rec.effect();
        rec.cleanup = typeof cleanup === 'function' ? cleanup : null;
      }
      if (!state.dirty) break;
    }
  }

  function findAll(pred, node = tree, out = []) {
    if (!node) return out;
    if (Array.isArray(node)) { for (const n of node) findAll(pred, n, out); return out; }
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
    update(nextProps) { currentProps = nextProps; flush(); },
    settle() { flush(); },
    unmount() {
      for (const inst of instances.values()) {
        for (const h of inst.hooks) {
          if (h && typeof h.cleanup === 'function') h.cleanup();
        }
      }
      instances.clear();
    },
  };
}
export default {
  Fragment, Component, createElement, isValidElement, cloneElement, forwardRef, memo,
  StrictMode, Children, createContext, useContext, useState, useRef, useMemo, useCallback,
  useEffect, useId,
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
export const jsxs = jsx;
export const jsxDEV = jsx;
`;

  const extAppsSrc = `
export const __mockAppControl = {
  toolHandler: async () => ({ content: [{ type: 'text', text: '{}' }] }),
  sendMessageHandler: async () => ({ isError: false }),
  hostContext: undefined,
  hostCapabilities: { message: {} },
  latestApp: null,
};
export class App {
  constructor() {
    this.ontoolresult = null;
    this.onhostcontextchanged = null;
    this.onerror = null;
    __mockAppControl.latestApp = this;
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
export { __mount, createElement } from 'react';
export { __mockAppControl } from '@modelcontextprotocol/ext-apps';
export { TooltipProvider } from '@/components/ui/tooltip';
export { ToastProvider } from '@/components/ui/toaster';
export { App } from '@/App';
export { ControlStatusBanner } from '@/components/ControlStatusBanner';
export { useMcpSession } from '@/hooks/useMcpSession';
export { useWorkspacePolling } from '@/hooks/useWorkspacePolling';
`,
    'utf8'
  );

  const shimPlugin = {
    name: 'resync-react-and-ext-apps-shim',
    setup(build) {
      build.onResolve({ filter: /^react$/ }, () => ({ path: 'react-shim', namespace: 'resync-react' }));
      build.onResolve({ filter: /^react\/jsx-runtime$|^react\/jsx-dev-runtime$/ }, () => ({
        path: 'jsx-runtime-shim',
        namespace: 'resync-jsx',
      }));
      build.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({
        path: 'ext-apps-shim',
        namespace: 'resync-ext-apps',
      }));
      build.onLoad({ filter: /.*/, namespace: 'resync-react' }, () => ({
        contents: fs.readFileSync(reactShimPath, 'utf8'),
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'resync-jsx' }, () => ({
        contents: jsxRuntimeSrc,
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'resync-ext-apps' }, () => ({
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
    plugins: [shimPlugin, createRadixInlineStubPlugin()],
    define: { __GTD_VERSION__: '"1.0.0"' },
  });

  return import(pathToFileURL(outPath).href);
}

function makeRichWarmState(overrides = {}) {
  const scopeKey = overrides.activeScopeKey || SCOPE_A;
  const repo = scopeKey.split('|')[2] || 'acme/alpha';
  return {
    version: '1.0.0',
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    controlOnline: true,
    centerNodeId: CENTER_A,
    centerHostId: 'codex',
    clusterId: CLUSTER_A,
    clusterRole: 'center',
    controlEpoch: 5,
    maxKnownEpoch: 5,
    fencedReason: '',
    conflict: null,
    fencedAt: null,
    activeScopeKey: scopeKey,
    scopeKey,
    scope: { scopeKey },
    scopeResyncing: false,
    scopeError: '',
    lastSyncedAt: T1,
    currentConversationId: CONV_ID,
    workspaceContext: { scopeKey, repo, localPath: '/tmp/alpha' },
    directoryHash: 'dir-v1',
    pairedPeersCount: 1,
    config: {
      dispatchEnabled: false,
      pollIntervalSec: 60,
      channelPollIntervalSec: 3,
      ephemeralSessionCleanup: { enabled: false, maxAgeHours: 24 },
      repos: [
        { id: 'ra', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha', localPath: '/tmp/alpha', enabled: true },
        { id: 'rb', scopeKey: SCOPE_B, gitHost: 'github.com', accountId: 'default', repo: 'acme/beta', localPath: '/tmp/beta', enabled: true },
      ],
      githubAccounts: [{ id: 'default', gitHost: 'github.com', label: 'Default v1' }],
      channelAccounts: [{ id: 'acct-v1', provider: 'slack', label: 'Slack v1', enabled: true }],
      subscriptions: [
        {
          id: SUB_CTRL_A,
          scopeKey: SCOPE_A,
          repo: 'acme/alpha',
          name: 'Control',
          description: 'Control role',
          unit: 'Control',
          role: 'control',
          enabled: true,
          routeMode: 'per-role',
          conversationId: CONV_ID,
          nodeId: CENTER_A,
          hostId: 'codex',
          maxConcurrent: 1,
          model: 'inherit',
          fallbackModels: [],
          playbookPath: '',
          promptTemplate: '',
          cooldownSec: 0,
          rules: { itemKinds: ['issue'], allLabels: [], anyLabels: [], excludeLabels: [], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: [] },
          poolMembers: [],
          humanChannel: { provider: 'slack', accountId: 'acct-v1', channelId: 'C100', channelName: 'ctrl-alpha', enabled: true },
        },
        {
          id: SUB_WORKER_A,
          scopeKey: SCOPE_A,
          repo: 'acme/alpha',
          name: 'Worker',
          description: 'Worker role',
          unit: 'Worker',
          role: 'worker',
          enabled: true,
          routeMode: 'per-role',
          conversationId: 'conv-worker-a',
          nodeId: CENTER_A,
          hostId: 'codex',
          maxConcurrent: 1,
          model: 'inherit',
          fallbackModels: [],
          playbookPath: '',
          promptTemplate: '',
          cooldownSec: 0,
          rules: { itemKinds: ['issue'], allLabels: [], anyLabels: [], excludeLabels: [], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: [] },
          poolMembers: [],
        },
      ],
    },
    channelAccountAvatars: { 'acct-v1': 'https://example.com/v1.png' },
    channelScopeGaps: { 'acct-v1': { missingScopes: ['groups:read'] } },
    channelCursors: [{ subscription_id: SUB_CTRL_A, provider: 'slack', channel_id: 'C100', cursor: '100.1', last_error: '' }],
    channelRuntimeStatus: { 'acct-v1': { accountId: 'acct-v1', status: 'connected', transportMode: 'socket', lastError: '' } },
    channelPreview: {
      repo: 'acme/alpha',
      subscriptionId: SUB_CTRL_A,
      accountId: 'acct-v1',
      channelId: 'C100',
      sender: 'alice',
      text: 'Hello from ctrl-alpha',
      isReply: false,
      createdAtMs: T1 - 10_000,
    },
    taskChannelThreads: [{ number: 101, threadTs: '100.2', channelId: 'C100' }],
    pendingQuickReplyThreads: [{ threadTs: '100.3', prompt: 'reply?' }],
    channelInboxItems: [{ id: 'inb-1', status: 'pending', repo: 'acme/alpha', subscription_id: SUB_CTRL_A }],
    channelInboxSummary: { pendingCount: 1, waitingTargetCount: 0, failedCount: 0, blockedHopCount: 0, items: [{ id: 'inb-1', status: 'pending' }] },
    factoryConfigDrift: { [SCOPE_A]: { hasUpdate: true, latestHash: 'hash-v1' } },
    pendingRebinds: [
      {
        subscriptionId: SUB_WORKER_A,
        memberId: '',
        scopeKey: SCOPE_A,
        targetNodeId: 'node:worker-b',
        targetHostId: 'worker-host',
        targetConversationId: 'conv-worker-new',
        windowMode: 'bound',
        requestedAtMs: T1 - 5_000,
        revision: 1,
        reason: 'host_move',
      },
    ],
    tasks: [{ number: 101, scopeKey: SCOPE_A, repo: 'acme/alpha', kind: 'issue', title: 'Task Alpha 101', stage: 'stage:work', state: 'open' }],
    tasksTruncated: true,
    occupancies: [{ unit: 'Worker', slot: 'default', scopeKey: SCOPE_A, repo: 'acme/alpha', number: 101 }],
    stageSummary: { 'stage:work': 1 },
    syncStates: { [SCOPE_A]: { repo: 'acme/alpha', last_poll_at: T1, last_error: '' } },
    agentStates: {
      [SCOPE_A]: [
        { subscriptionId: SUB_CTRL_A, unit: 'Control', role: 'control', busyCount: 0, idleCount: 1, readyCount: 1, totalMembers: 1, memberStates: [], activeTasks: [], pendingTasks: [], pendingInboxCount: 0, pendingCount: 0 },
        { subscriptionId: SUB_WORKER_A, unit: 'Worker', role: 'worker', busyCount: 1, idleCount: 0, readyCount: 1, totalMembers: 1, memberStates: [], activeTasks: [{ number: 101, title: 'Task Alpha 101', slot: 'default' }], pendingTasks: [], pendingInboxCount: 0, pendingCount: 0 },
      ],
    },
    syncSummary: { [SCOPE_A]: { githubLastPollAt: T1, sidecarLastTickAt: T1, sidecarRunning: true, channelLastPollAt: T1, activeAgentCount: 1, totalAgentCount: 2 } },
    dependencySummary: { [SCOPE_A]: { readyCount: 1, blockedCount: 0 } },
    identityMismatches: { [SCOPE_A]: { default: { expected: 'alpha', actual: 'beta' } } },
    dispatchLogs: [{ id: 1, scopeKey: SCOPE_A, repo: 'acme/alpha', number: 101, unit: 'Worker', status: 'sent' }],
    sidecar: { running: true, status: 'ok', lastTickAt: T1, lastError: '', updatedAt: T1, stale: false },
    auth: { ok: false, login: 'old-login', error: '' },
    githubAccountsAuth: { default: { ok: false, login: 'old-login', error: '' } },
    toolchain: { gh: { bin: 'gh', found: true }, git: { bin: 'git', found: true }, agentapi: { bin: 'agentapi', found: true } },
    hostInfo: { id: 'codex', name: 'Codex', capabilities: { dispatchTransport: 'mcp-tool', uiSurface: 'panel', sidecarControl: 'none' } },
    networkDiagnostics: [],
    discoveryDiagnostics: [],
    ...overrides,
  };
}

function makeResyncingState(overrides = {}) {
  const scopeKey = overrides.activeScopeKey !== undefined ? overrides.activeScopeKey : SCOPE_A;
  const repo = scopeKey ? (scopeKey.split('|')[2] || '') : '';
  return {
    version: '1.0.0',
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    controlOnline: true,
    centerNodeId: CENTER_A,
    centerHostId: 'codex',
    clusterId: CLUSTER_A,
    clusterRole: 'center',
    controlEpoch: 6,
    maxKnownEpoch: 6,
    fencedReason: '',
    conflict: null,
    fencedAt: null,
    activeScopeKey: scopeKey,
    ...(scopeKey ? { scopeKey } : {}),
    scope: null,
    scopeResyncing: true,
    scopeError: '',
    lastSyncedAt: 0,
    currentConversationId: CONV_ID,
    workspaceContext: scopeKey ? { scopeKey, repo, localPath: '/tmp/alpha' } : null,
    directoryHash: 'dir-v2',
    pairedPeersCount: 2,
    config: {
      dispatchEnabled: true,
      pollIntervalSec: 120,
      channelPollIntervalSec: 9,
      ephemeralSessionCleanup: { enabled: true, maxAgeHours: 12 },
      repos: [
        { id: 'ra', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha', localPath: '/tmp/alpha', enabled: true },
        { id: 'rb', scopeKey: SCOPE_B, gitHost: 'github.com', accountId: 'default', repo: 'acme/beta', localPath: '/tmp/beta', enabled: true },
        { id: 'rc', scopeKey: SCOPE_C, gitHost: 'github.com', accountId: 'default', repo: 'acme/gamma', localPath: '/tmp/gamma', enabled: true },
      ],
      githubAccounts: [{ id: 'default', gitHost: 'github.com', label: 'Default v2' }],
      channelAccounts: [{ id: 'acct-v2', provider: 'slack', label: 'Slack v2', enabled: true }],
      subscriptions: [],
    },
    channelAccountAvatars: { 'acct-v2': 'https://example.com/v2.png' },
    channelScopeGaps: { 'acct-v2': { missingScopes: ['chat:write'] } },
    channelCursors: [],
    channelRuntimeStatus: {},
    channelPreview: null,
    taskChannelThreads: [],
    pendingQuickReplyThreads: [],
    channelInboxItems: [],
    channelInboxSummary: { pendingCount: 0, waitingTargetCount: 0, failedCount: 0, blockedHopCount: 0, items: [] },
    factoryConfigDrift: {},
    pendingRebinds: [],
    tasks: [],
    tasksTruncated: false,
    occupancies: [],
    stageSummary: {},
    syncStates: {},
    agentStates: {},
    syncSummary: {},
    dependencySummary: {},
    identityMismatches: {},
    dispatchLogs: [],
    sidecar: { running: true, status: 'ok', lastTickAt: T1 + 9_000, lastError: '', updatedAt: T1 + 9_000, stale: false },
    auth: { ok: true, login: 'new-login', error: '' },
    githubAccountsAuth: { default: { ok: true, login: 'new-login', error: '' } },
    toolchain: { gh: { bin: 'gh', found: true }, git: { bin: 'git', found: true }, agentapi: { bin: 'agentapi', found: true } },
    hostInfo: { id: 'codex', name: 'Codex', capabilities: { dispatchTransport: 'mcp-tool', uiSurface: 'panel', sidecarControl: 'none' } },
    networkDiagnostics: [],
    discoveryDiagnostics: [],
    ...overrides,
  };
}

test('positive AC-1 (App): online scopeResyncing preserves same-repo workspace, BossDesk, pendingRebinds, updates dispatchEnabled, and shows non-blocking banner', async (t) => {
  const ui = await bundleResyncUi(t);
  const warmState = makeRichWarmState();
  const resyncState = makeResyncingState();

  ui.__mockAppControl.hostContext = { conversationId: CONV_ID, theme: 'dark' };
  ui.__mockAppControl.toolHandler = async ({ name }) => {
    if (name === 'ui_get_state') {
      return { content: [{ type: 'text', text: JSON.stringify(warmState) }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };

  const appMount = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => appMount.unmount());

  await new Promise((r) => setTimeout(r, 30));
  appMount.settle();
  assert.match(appMount.textOf(), /Hello from ctrl-alpha/);
  assert.ok(
    appMount.findAll((n) => n.props?.['data-slot'] === 'boss-desk').length === 1,
    'Initial warm render must include BossDesk'
  );

  // Push online scopeResyncing=true with scope=null and empty scoped payloads
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(resyncState) }],
  });
  appMount.settle();

  const text = appMount.textOf();
  assert.match(text, /正在重新同步工作区\.\.\./, 'Must show lightweight top resync notice');
  assert.equal(
    appMount.findAll((n) => n.props?.['aria-label'] === '正在同步仓库工作区状态').length,
    0,
    'Must NOT replace warm workspace with Skeleton placeholder'
  );
  assert.equal(/选择协作模式/.test(text), false, 'Must NOT flash ModeSetupView during scopeResyncing');
  assert.ok(
    appMount.findAll((n) => n.props?.['data-slot'] === 'boss-desk').length === 1,
    'BossDesk must stay mounted while scopeResyncing=true'
  );
  assert.match(text, /Hello from ctrl-alpha/, 'BossDesk channelPreview must be retained');

  const workerDesk = appMount.findAll((n) => n.props?.['data-desk'] === SUB_WORKER_A)[0];
  assert.ok(workerDesk, 'Worker desk must stay rendered while scopeResyncing=true');
  assert.match(
    String(workerDesk.props?.['aria-label'] || ''),
    /待生效 -> worker-host/,
    'pendingRebinds must not be wiped by empty array during scopeResyncing'
  );

  const dispatchSwitch = appMount.findAll((n) => n.props?.id === 'header-dispatch-switch')[0];
  assert.ok(dispatchSwitch, 'Header dispatch switch must stay mounted');
  assert.equal(Boolean(dispatchSwitch.props?.disabled), false, 'Write controls must remain clickable during non-blocking scopeResyncing');
  assert.equal(dispatchSwitch.props?.['aria-checked'], true, 'Updated directory dispatchEnabled=true must apply immediately');
});

test('positive AC-1 & reverse AC-5 (ControlStatusBanner): shows lightweight notice only when thin-client + online + scopeResyncing, without swallowing guard or diag', async (t) => {
  const ui = await bundleResyncUi(t);

  // 1. Concurrent ClusterGuardAlert + primaryDiag + scopeResyncing
  const concurrent = ui.__mount((p) => ui.createElement(ui.ControlStatusBanner, p), {
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    scopeResyncing: true,
    clusterRole: 'fenced_standby',
    centerNodeId: CENTER_A,
    controlEpoch: 5,
    maxKnownEpoch: 6,
    fencedReason: 'HIGHER_EPOCH',
    conflict: { reason: 'HIGHER_EPOCH', remoteNodeId: CENTER_B, remoteEpoch: 6, localEpoch: 5 },
    diagnostics: [{ code: 'EPERM', message: 'permission denied' }],
  });
  const concurrentText = concurrent.textOf();
  assert.match(concurrentText, /正在重新同步工作区\.\.\./, 'Must render resync notice alongside guard alert and diag');
  assert.match(concurrentText, /HIGHER_EPOCH/, 'Must NOT swallow ClusterGuardAlert');
  assert.match(concurrentText, /EPERM/, 'Must NOT swallow primaryDiag');
  assert.equal(
    concurrent.findAll((n) => n.props?.['aria-label'] === '正在同步仓库工作区状态').length,
    0,
    'Resync notice aria-label must NOT collide with Skeleton placeholder aria-label'
  );
  concurrent.unmount();

  // 2. Solo scopeResyncing (no guard, no diag) still renders because early return checks !scopeResyncing
  const solo = ui.__mount((p) => ui.createElement(ui.ControlStatusBanner, p), {
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    scopeResyncing: true,
    clusterRole: 'center',
    diagnostics: [],
  });
  assert.match(solo.textOf(), /正在重新同步工作区\.\.\./, 'Solo scopeResyncing must bypass early return and render notice');
  solo.unmount();

  // 3. Non-thin-client must NOT render thin-client resync notice
  const localMode = ui.__mount((p) => ui.createElement(ui.ControlStatusBanner, p), {
    controlMode: 'control',
    connectionState: 'online',
    readonlySnapshot: false,
    scopeResyncing: true,
    clusterRole: 'center',
    diagnostics: [],
  });
  assert.equal(/正在重新同步工作区/.test(localMode.textOf()), false, 'Non-thin-client must not render resync notice');
  localMode.unmount();

  // 4. Offline & revoked codes must NEVER show online resync notice even if scopeResyncing=true
  for (const reason of ['', 'CONTROL_UNREACHABLE', 'PEER_REVOKED', 'SALT_EPOCH_MISMATCH', 'NODE_NOT_PAIRED', 'FORBIDDEN']) {
    const offMount = ui.__mount((p) => ui.createElement(ui.ControlStatusBanner, p), {
      controlMode: 'thin-client',
      connectionState: 'control_offline',
      readonlySnapshot: true,
      scopeResyncing: true,
      offlineReason: reason,
      clusterRole: 'center',
      diagnostics: [],
    });
    assert.equal(
      /正在重新同步工作区/.test(offMount.textOf()),
      false,
      `Offline/revoked state (${reason || 'empty'}) must never display online resync notice`
    );
    offMount.unmount();
  }
});

test('positive AC-2 (useWorkspacePolling): immediately invokes ui_get_state on mount when scopeResyncing=true even with non-null retained scope', async (t) => {
  const ui = await bundleResyncUi(t);

  const runPollingMount = async (scopeResyncing) => {
    const calls = [];
    const retainedState = makeRichWarmState({ scopeResyncing });
    const appRef = { current: null };
    const stateRef = { current: retainedState };
    const activeScopeKeyRef = { current: SCOPE_A };
    const activeRepoRef = { current: 'acme/alpha' };
    const verifiedConvIdRef = { current: CONV_ID };
    const stateEpochRef = { current: 1 };
    const pollInFlightRef = { current: false };
    const connectInFlightRef = { current: false };
    const busyOpsCountRef = { current: 0 };
    const dispatchTogglingRef = { current: false };

    const mounted = ui.__mount(() => {
      ui.useWorkspacePolling({
        state: retainedState,
        activeScopeKey: SCOPE_A,
        activeRepo: 'acme/alpha',
        showRepoWorkspace: true,
        shouldLivePoll: true,
        thisWindowConvId: CONV_ID,
        canMessageConversation: true,
        appRef,
        stateRef,
        activeScopeKeyRef,
        activeRepoRef,
        verifiedConvIdRef,
        stateEpochRef,
        pollInFlightRef,
        connectInFlightRef,
        busyOpsCountRef,
        dispatchTogglingRef,
        callUiTool: async (name, args) => {
          calls.push({ name, args });
          return makeRichWarmState({ scopeResyncing: false });
        },
        applyNextState: () => {},
      });
      return null;
    }, {});

    await new Promise((r) => setTimeout(r, 25));
    mounted.unmount();
    return calls;
  };

  const resyncCalls = await runPollingMount(true);
  assert.equal(
    resyncCalls.filter((c) => c.name === 'ui_get_state' && c.args?.scopeKey === SCOPE_A).length,
    1,
    'useWorkspacePolling must immediately poll ui_get_state({ scopeKey }) on mount when scopeResyncing=true'
  );

  const steadyCalls = await runPollingMount(false);
  assert.equal(
    steadyCalls.filter((c) => c.name === 'ui_get_state').length,
    0,
    'Steady state with non-null scope and scopeResyncing=false must wait for 4s interval'
  );
});

test('whitelist overlay & isolation guards (useMcpSession): preserves all 22 scoped fields, refreshes all directory fields, and enforces every isolation guard', async (t) => {
  const ui = await bundleResyncUi(t);

  async function runOverlayScenario({ prevState, nextState, applyOpts }) {
    let session = null;
    ui.__mockAppControl.hostContext = { conversationId: CONV_ID, theme: 'dark' };
    ui.__mockAppControl.toolHandler = async ({ name }) => {
      if (name === 'ui_get_state') {
        return { content: [{ type: 'text', text: JSON.stringify(prevState) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
    };
    const m = ui.__mount(() => {
      session = ui.useMcpSession({ onInitialFocus: () => true, toast: () => {} });
      return null;
    }, {});
    await new Promise((r) => setTimeout(r, 25));
    m.settle();
    session.applyNextState(nextState, applyOpts);
    m.settle();
    const out = session.stateRef.current;
    m.unmount();
    return out;
  }

  // 1. Positive whitelist overlay: verify every scoped field kept & every directory field updated
  const warm = makeRichWarmState();
  const resync = makeResyncingState();
  const merged = await runOverlayScenario({ prevState: warm, nextState: resync });

  // Scoped fields preserved from prevSnapshot
  assert.deepEqual(merged.scope, warm.scope);
  assert.equal(merged.lastSyncedAt, warm.lastSyncedAt);
  assert.deepEqual(merged.config.subscriptions, warm.config.subscriptions);
  assert.deepEqual(merged.tasks, warm.tasks);
  assert.equal(merged.tasksTruncated, true);
  assert.deepEqual(merged.occupancies, warm.occupancies);
  assert.deepEqual(merged.stageSummary, warm.stageSummary);
  assert.deepEqual(merged.syncStates, warm.syncStates);
  assert.deepEqual(merged.agentStates, warm.agentStates);
  assert.deepEqual(merged.syncSummary, warm.syncSummary);
  assert.deepEqual(merged.dependencySummary, warm.dependencySummary);
  assert.deepEqual(merged.identityMismatches, warm.identityMismatches);
  assert.deepEqual(merged.dispatchLogs, warm.dispatchLogs);
  assert.deepEqual(merged.channelCursors, warm.channelCursors);
  assert.deepEqual(merged.channelRuntimeStatus, warm.channelRuntimeStatus);
  assert.deepEqual(merged.channelPreview, warm.channelPreview);
  assert.deepEqual(merged.taskChannelThreads, warm.taskChannelThreads);
  assert.deepEqual(merged.pendingQuickReplyThreads, warm.pendingQuickReplyThreads);
  assert.deepEqual(merged.channelInboxItems, warm.channelInboxItems);
  assert.deepEqual(merged.channelInboxSummary, warm.channelInboxSummary);
  assert.deepEqual(merged.factoryConfigDrift, warm.factoryConfigDrift);
  assert.deepEqual(merged.pendingRebinds, warm.pendingRebinds);

  // Directory + connection/guard fields updated from next
  assert.equal(merged.scopeResyncing, true);
  assert.deepEqual(merged.config.repos, resync.config.repos);
  assert.equal(merged.config.dispatchEnabled, true);
  assert.equal(merged.config.pollIntervalSec, 120);
  assert.equal(merged.config.channelPollIntervalSec, 9);
  assert.deepEqual(merged.config.ephemeralSessionCleanup, resync.config.ephemeralSessionCleanup);
  assert.deepEqual(merged.config.githubAccounts, resync.config.githubAccounts);
  assert.deepEqual(merged.config.channelAccounts, resync.config.channelAccounts);
  assert.deepEqual(merged.channelAccountAvatars, resync.channelAccountAvatars);
  assert.deepEqual(merged.channelScopeGaps, resync.channelScopeGaps);
  assert.deepEqual(merged.auth, resync.auth);
  assert.deepEqual(merged.githubAccountsAuth, resync.githubAccountsAuth);
  assert.deepEqual(merged.sidecar, resync.sidecar);
  assert.equal(merged.pairedPeersCount, 2);

  // 2. Allowed: initialFocus targeting same SCOPE_A
  const sameFocus = await runOverlayScenario({
    prevState: warm,
    nextState: makeResyncingState({ initialFocus: { scopeKey: SCOPE_A, view: 'tasks' } }),
  });
  assert.equal(sameFocus.tasks.length, 1, 'initialFocus targeting same scopeKey must retain snapshot');

  // 3. Allowed: empty activeScopeKey when next.config.repos still contains SCOPE_A
  const emptySkRepoKept = await runOverlayScenario({
    prevState: warm,
    nextState: makeResyncingState({ activeScopeKey: '', scopeKey: '' }),
  });
  assert.equal(emptySkRepoKept.tasks.length, 1, 'Empty activeScopeKey with prevScopeKey still in repos must retain snapshot');

  // 4. Reverse isolation guards: none of these may retain warm snapshot
  const rejectCases = [
    { name: 'scopeResyncing omitted/false', nextState: makeResyncingState({ scopeResyncing: false }) },
    { name: 'cross-repo activeScopeKey B', nextState: makeResyncingState({ activeScopeKey: SCOPE_B, scopeKey: SCOPE_B }) },
    { name: 'different centerNodeId', nextState: makeResyncingState({ centerNodeId: CENTER_B }) },
    { name: 'double empty centerNodeId', prevState: makeRichWarmState({ centerNodeId: '' }), nextState: makeResyncingState({ centerNodeId: '' }) },
    { name: 'different clusterId', nextState: makeResyncingState({ clusterId: CLUSTER_B }) },
    { name: 'initialFocus scopeKey B', nextState: makeResyncingState({ initialFocus: { scopeKey: SCOPE_B } }) },
    { name: 'initialFocus repo acme/beta', nextState: makeResyncingState({ initialFocus: { repo: 'acme/beta' } }) },
    {
      name: 'empty activeScopeKey and repo deleted on Center',
      nextState: makeResyncingState({
        activeScopeKey: '',
        scopeKey: '',
        workspaceContext: null,
        config: {
          ...resync.config,
          repos: [{ id: 'rb', scopeKey: SCOPE_B, gitHost: 'github.com', accountId: 'default', repo: 'acme/beta', localPath: '/tmp/beta', enabled: true }],
        },
      }),
    },
    { name: 'scopeError INVALID_SCOPE_KEY', nextState: makeResyncingState({ scopeError: 'INVALID_SCOPE_KEY' }) },
    { name: 'resetActiveRepo=true', nextState: makeResyncingState(), applyOpts: { resetActiveRepo: true } },
    { name: 'prevSnapshot non-thin-client', prevState: makeRichWarmState({ controlMode: 'control' }), nextState: makeResyncingState() },
    { name: 'next non-thin-client', nextState: makeResyncingState({ controlMode: 'control' }) },
    { name: 'prevSnapshot scope is null', prevState: makeRichWarmState({ scope: null }), nextState: makeResyncingState() },
    { name: 'confirmed empty non-null scope', nextState: makeResyncingState({ scopeResyncing: false, scope: { scopeKey: SCOPE_A } }) },
  ];

  for (const tc of rejectCases) {
    const out = await runOverlayScenario({
      prevState: tc.prevState || warm,
      nextState: tc.nextState,
      applyOpts: tc.applyOpts,
    });
    assert.equal(out.tasks.length, 0, `${tc.name}: must NOT retain prevSnapshot tasks`);
    assert.equal(out.config.subscriptions.length, 0, `${tc.name}: must NOT retain prevSnapshot subscriptions`);
    assert.equal(out.pendingRebinds.length, 0, `${tc.name}: must NOT retain prevSnapshot pendingRebinds`);
    assert.deepEqual(out.scope, tc.nextState.scope, `${tc.name}: must pass through next.scope`);
  }
});

test('reverse AC-1..AC-5 (App): unreadyOnline Skeleton, cross-repo isolation, INVALID_SCOPE_KEY, confirmed empty ModeSetupView, and revoked/offline isolation', async (t) => {
  const ui = await bundleResyncUi(t);
  const warm = makeRichWarmState();

  const mountWarmApp = async () => {
    ui.__mockAppControl.hostContext = { conversationId: CONV_ID, theme: 'dark' };
    ui.__mockAppControl.toolHandler = async ({ name }) => {
      if (name === 'ui_get_state') {
        return { content: [{ type: 'text', text: JSON.stringify(warm) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
    };
    const m = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    t.after(() => m.unmount());
    await new Promise((r) => setTimeout(r, 30));
    m.settle();
    return m;
  };

  // 1. Reverse AC-1: online + scope:null WITHOUT scopeResyncing keeps Skeleton contract
  const m1 = await mountWarmApp();
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(makeResyncingState({ scopeResyncing: undefined })) }],
  });
  m1.settle();
  assert.match(m1.textOf(), /正在同步\s+acme\/alpha\s+工作区状态/);
  assert.equal(/正在重新同步工作区/.test(m1.textOf()), false);
  m1.unmount();

  // 2. Reverse AC-2: cross-repo A -> B with scopeResyncing=true must NOT leak A snapshot
  const m2 = await mountWarmApp();
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{
      type: 'text',
      text: JSON.stringify(
        makeResyncingState({
          activeScopeKey: SCOPE_B,
          scopeKey: SCOPE_B,
          initialFocus: { scopeKey: SCOPE_B },
          workspaceContext: { scopeKey: SCOPE_B, repo: 'acme/beta', localPath: '/tmp/beta' },
        })
      ),
    }],
  });
  m2.settle();
  const bText = m2.textOf();
  assert.match(bText, /正在同步\s+acme\/beta\s+工作区状态/);
  assert.equal(/Hello from ctrl-alpha/.test(bText), false, 'Repo B cold start must not leak repo A BossDesk preview');
  assert.equal(m2.findAll((n) => n.props?.['data-desk'] === SUB_WORKER_A).length, 0, 'Repo B must not render repo A worker desk');
  m2.unmount();

  // 3. Reverse AC-3: scopeError=INVALID_SCOPE_KEY drops old workspace
  const m3 = await mountWarmApp();
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(makeResyncingState({ scopeError: 'INVALID_SCOPE_KEY' })) }],
  });
  m3.settle();
  assert.equal(/Hello from ctrl-alpha/.test(m3.textOf()), false, 'INVALID_SCOPE_KEY must not retain old BossDesk preview');
  assert.equal(/正在重新同步工作区/.test(m3.textOf()), false, 'INVALID_SCOPE_KEY must not show resync notice');
  m3.unmount();

  // 4. Reverse AC-4: confirmed empty repo (non-null scope + subscriptions: []) renders ModeSetupView
  const m4 = await mountWarmApp();
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{
      type: 'text',
      text: JSON.stringify(makeResyncingState({ scopeResyncing: false, scope: { scopeKey: SCOPE_A } })),
    }],
  });
  m4.settle();
  assert.match(m4.textOf(), /为\s+acme\/alpha\s+选择协作模式/);
  assert.equal(/正在重新同步工作区/.test(m4.textOf()), false);
  m4.unmount();

  // 5. Reverse AC-5: revoked / offline even with scopeResyncing=true shows revoked/offline state, never resync notice
  for (const reason of ['PEER_REVOKED', 'SALT_EPOCH_MISMATCH', 'NODE_NOT_PAIRED', 'FORBIDDEN']) {
    const mRev = await mountWarmApp();
    ui.__mockAppControl.latestApp.ontoolresult({
      content: [{
        type: 'text',
        text: JSON.stringify(
          makeResyncingState({
            connectionState: 'control_offline',
            readonlySnapshot: true,
            controlOnline: false,
            offlineReason: reason,
            scopeResyncing: true,
          })
        ),
      }],
    });
    mRev.settle();
    const revText = mRev.textOf();
    assert.match(revText, /当前设备已被原 Control 撤销或移除/);
    assert.match(revText, new RegExp(reason));
    assert.equal(/正在重新同步工作区/.test(revText), false);
    mRev.unmount();
  }
});

test('rework #401 finding 1: multi-frame revocation & center-switch offline frames never leak or replay old workspace, while same-center offline preserves readonly cache', async (t) => {
  const ui = await bundleResyncUi(t);
  const warm = makeRichWarmState();
  const mountWarmWithResync = async () => {
    ui.__mockAppControl.hostContext = { conversationId: CONV_ID, theme: 'dark' };
    ui.__mockAppControl.toolHandler = async ({ name }) => {
      if (name === 'ui_get_state') {
        return { content: [{ type: 'text', text: JSON.stringify(warm) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
    };
    const m = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    t.after(() => m.unmount());
    await new Promise((r) => setTimeout(r, 30));
    m.settle();
    ui.__mockAppControl.latestApp.ontoolresult({
      content: [{ type: 'text', text: JSON.stringify(makeResyncingState()) }],
    });
    m.settle();
    assert.match(m.textOf(), /Hello from ctrl-alpha/);
    return m;
  };

  // 1. Multi-frame revocation (empty repos & kept repos with empty activeScopeKey) + subsequent online resync
  const revokeVariants = [
    ...['PEER_REVOKED', 'SALT_EPOCH_MISMATCH', 'NODE_NOT_PAIRED', 'FORBIDDEN'].map((reason) => ({
      label: `${reason} empty dir`,
      buildFrame: () =>
        makeResyncingState({
          connectionState: 'control_offline',
          readonlySnapshot: true,
          controlOnline: false,
          offlineReason: reason,
          scopeResyncing: false,
          scope: null,
          activeScopeKey: '',
          scopeKey: '',
          workspaceContext: null,
          lastSyncedAt: 0,
          config: { ...makeResyncingState().config, repos: [], subscriptions: [] },
        }),
      reason,
    })),
    {
      label: 'PEER_REVOKED kept dir + empty activeScopeKey',
      buildFrame: () =>
        makeResyncingState({
          connectionState: 'control_offline',
          readonlySnapshot: true,
          controlOnline: false,
          offlineReason: 'PEER_REVOKED',
          scopeResyncing: false,
          scope: null,
          activeScopeKey: '',
          scopeKey: '',
          workspaceContext: null,
          lastSyncedAt: 0,
        }),
      reason: 'PEER_REVOKED',
    },
  ];

  for (const tc of revokeVariants) {
    const m = await mountWarmWithResync();
    ui.__mockAppControl.latestApp.ontoolresult({
      content: [{ type: 'text', text: JSON.stringify(tc.buildFrame()) }],
    });
    m.settle();
    const revText = m.textOf();
    assert.match(revText, /当前设备已被原 Control 撤销或移除/, `${tc.label}: must show revoked empty state`);
    assert.match(revText, new RegExp(tc.reason));
    assert.equal(m.findAll((n) => Boolean(n.props?.['data-desk'])).length, 0, `${tc.label}: must drop all old desks`);
    assert.equal(m.findAll((n) => n.props?.['data-slot'] === 'boss-desk').length, 0, `${tc.label}: must drop BossDesk`);
    assert.equal(/Task Alpha 101|Hello from ctrl-alpha|正在重新同步工作区/.test(revText), false, `${tc.label}: must drop old tasks and preview`);

    // Next online resync frame must NOT replay old tasks or desks
    ui.__mockAppControl.latestApp.ontoolresult({
      content: [{ type: 'text', text: JSON.stringify(makeResyncingState({ scopeResyncing: true })) }],
    });
    m.settle();
    const afterText = m.textOf();
    assert.equal(m.findAll((n) => Boolean(n.props?.['data-desk'])).length, 0, `${tc.label} next frame: must NOT replay old desks`);
    assert.equal(/Task Alpha 101|Hello from ctrl-alpha/.test(afterText), false, `${tc.label} next frame: must NOT replay old tasks or preview`);
    m.unmount();
  }

  // 2. Center switch via offline empty frame (Center A -> Center B offline empty -> Center B online scopeResyncing)
  const mSwitch = await mountWarmWithResync();
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{
      type: 'text',
      text: JSON.stringify(
        makeResyncingState({
          centerNodeId: CENTER_B,
          clusterId: CLUSTER_B,
          connectionState: 'control_offline',
          readonlySnapshot: true,
          controlOnline: false,
          offlineReason: 'CONTROL_UNREACHABLE',
          scopeResyncing: false,
          scope: null,
          activeScopeKey: '',
          scopeKey: '',
          workspaceContext: null,
          lastSyncedAt: 0,
          config: { ...makeResyncingState().config, repos: [], subscriptions: [] },
        })
      ),
    }],
  });
  mSwitch.settle();
  assert.match(mSwitch.textOf(), /Control 离线，暂无可用本地缓存/);
  assert.equal(mSwitch.findAll((n) => Boolean(n.props?.['data-desk'])).length, 0, 'Center B offline empty must drop Center A desks');
  assert.equal(/Task Alpha 101|Hello from ctrl-alpha/.test(mSwitch.textOf()), false);

  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{
      type: 'text',
      text: JSON.stringify(
        makeResyncingState({
          centerNodeId: CENTER_B,
          clusterId: CLUSTER_B,
          activeScopeKey: SCOPE_A,
          scopeKey: SCOPE_A,
          scope: null,
          scopeResyncing: true,
        })
      ),
    }],
  });
  mSwitch.settle();
  const centerBOnlineText = mSwitch.textOf();
  assert.match(centerBOnlineText, /正在同步\s+acme\/alpha\s+工作区状态/, 'Center B online resync without prior B snapshot must show Skeleton');
  assert.equal(mSwitch.findAll((n) => Boolean(n.props?.['data-desk'])).length, 0, 'Center B must NOT replay Center A desks');
  assert.equal(/Task Alpha 101|Hello from ctrl-alpha/.test(centerBOnlineText), false, 'Center B must NOT replay Center A tasks or preview');
  mSwitch.unmount();

  // 3. Positive control: same-center normal offline preserves readonly cache
  const mSameOff = await mountWarmWithResync();
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{
      type: 'text',
      text: JSON.stringify(
        makeResyncingState({
          centerNodeId: CENTER_A,
          clusterId: CLUSTER_A,
          connectionState: 'control_offline',
          readonlySnapshot: true,
          controlOnline: false,
          offlineReason: 'CONTROL_UNREACHABLE',
          scopeResyncing: false,
          scope: null,
          activeScopeKey: '',
          scopeKey: '',
          workspaceContext: null,
          lastSyncedAt: 0,
          config: { ...makeResyncingState().config, repos: [], subscriptions: [] },
        })
      ),
    }],
  });
  mSameOff.settle();
  const sameOffText = mSameOff.textOf();
  assert.match(sameOffText, /只读快照/);
  assert.match(sameOffText, /Control 离线，自动重连中/);
  assert.match(sameOffText, /Hello from ctrl-alpha/, 'Same-center ordinary offline must preserve cached BossDesk');
  assert.equal(mSameOff.findAll((n) => n.props?.['data-desk'] === SUB_WORKER_A).length, 1, 'Same-center ordinary offline must preserve worker desk');
  assert.equal(/暂无可用本地缓存/.test(sameOffText), false);
  mSameOff.unmount();
});

test('rework #401 finding 2: cross-repo switch without initialFocus updates Skeleton, header, and 4s polling RPC scopeKey, and rejects stale in-flight poll/refresh', async (t) => {
  const ui = await bundleResyncUi(t);
  const warm = makeRichWarmState();

  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const intervals = [];
  let nextIntervalId = 1;
  globalThis.setInterval = (fn, ms, ...args) => {
    const id = nextIntervalId++;
    intervals.push({ id, fn: () => fn(...args), ms: Number(ms), cleared: false });
    return id;
  };
  globalThis.clearInterval = (id) => {
    const hit = intervals.find((x) => x.id === id);
    if (hit) hit.cleared = true;
  };
  t.after(() => {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  });

  const getStateArgs = [];
  ui.__mockAppControl.hostContext = { conversationId: CONV_ID, theme: 'dark' };
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') {
      getStateArgs.push(args || {});
      return {
        content: [{
          type: 'text',
          text: JSON.stringify(args?.scopeKey === SCOPE_B ? makeResyncingState({
            activeScopeKey: SCOPE_B,
            scopeKey: SCOPE_B,
            workspaceContext: { scopeKey: SCOPE_B, repo: 'acme/beta', localPath: '/tmp/beta' },
          }) : warm),
        }],
      };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };

  const m = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => m.unmount());

  await new Promise((r) => setTimeout(r, 30));
  m.settle();
  assert.match(m.textOf(), /acme\/alpha/);

  // Push switch to beta WITHOUT initialFocus
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{
      type: 'text',
      text: JSON.stringify(
        makeResyncingState({
          activeScopeKey: SCOPE_B,
          scopeKey: SCOPE_B,
          workspaceContext: { scopeKey: SCOPE_B, repo: 'acme/beta', localPath: '/tmp/beta' },
        })
      ),
    }],
  });
  m.settle();

  const switchedText = m.textOf();
  assert.match(switchedText, /正在同步\s+acme\/beta\s+工作区状态/, 'Skeleton must target acme/beta without initialFocus');
  assert.equal(/正在同步\s+acme\/alpha\s+工作区状态/.test(switchedText), false, 'Skeleton must NOT remain on acme/alpha');
  assert.equal(/acme\/alpha/.test(switchedText), false, 'Header and body must switch away from acme/alpha');
  assert.equal(m.findAll((n) => Boolean(n.props?.['data-desk'])).length, 0);

  // Trigger natural 4s interval poll and verify RPC uses SCOPE_B
  const pollTimer = intervals.find((x) => !x.cleared && x.ms === 4000);
  assert.ok(pollTimer, '4000ms workspace polling interval must be registered');
  const countBeforePoll = getStateArgs.length;
  await pollTimer.fn();
  m.settle();
  assert.equal(getStateArgs.length, countBeforePoll + 1);
  assert.equal(getStateArgs[getStateArgs.length - 1]?.scopeKey, SCOPE_B, '4s poll RPC must request SCOPE_B');

  // Stale in-flight refreshState/poll for SCOPE_A must be discarded after switching to SCOPE_B
  let session = null;
  let resolveStaleA = null;
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') {
      if (args?.scopeKey === SCOPE_A && !resolveStaleA) {
        return await new Promise((resolve) => {
          resolveStaleA = (payload) => resolve({ content: [{ type: 'text', text: JSON.stringify(payload) }] });
        });
      }
      return { content: [{ type: 'text', text: JSON.stringify(warm) }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };
  const sm = ui.__mount(() => {
    session = ui.useMcpSession({ onInitialFocus: () => false, toast: () => {} });
    return null;
  }, {});
  t.after(() => sm.unmount());
  await new Promise((r) => setTimeout(r, 30));
  sm.settle();

  const pendingA = session.refreshState({ scopeKey: SCOPE_A });
  assert.ok(resolveStaleA);
  session.setActiveScopeKey(SCOPE_B);
  sm.settle();
  resolveStaleA(warm);
  await pendingA;
  sm.settle();
  assert.equal(session.activeScopeKeyRef.current, SCOPE_B, 'Stale SCOPE_A refresh receipt must NOT overwrite user selection SCOPE_B');
});

test('boundary contracts: AppState fields, banner order, line budgets, and zero U+00B7', () => {
  const typesSrc = readSrc('src/ui/types.ts');
  const scopeSrc = readSrc('src/ui/lib/scope.ts');
  const sessionSrc = readSrc('src/ui/hooks/useMcpSession.ts');
  const pollingSrc = readSrc('src/ui/hooks/useWorkspacePolling.ts');
  const bannerSrc = readSrc('src/ui/components/ControlStatusBanner.tsx');
  const appSrc = readSrc('src/ui/App.tsx');

  assert.match(typesSrc, /scopeResyncing\?:\s*boolean/, 'AppState must declare optional scopeResyncing?: boolean');
  assert.match(typesSrc, /scopeError\?:\s*string/, 'AppState must declare optional scopeError?: string');
  assert.ok(countLines('src/ui/App.tsx') <= 1223, `src/ui/App.tsx must stay <= 1223 lines (got ${countLines('src/ui/App.tsx')})`);
  assert.ok(countLines('src/ui/types.ts') <= 1000, `src/ui/types.ts must stay <= 1000 lines (got ${countLines('src/ui/types.ts')})`);
  assert.ok(countLines('src/ui/components/ControlStatusBanner.tsx') <= 800, 'ControlStatusBanner.tsx must stay <= 800 lines');

  const statusBannerIdx = appSrc.indexOf('<ControlStatusBanner');
  const disconnectBannerIdx = appSrc.indexOf('<DisconnectNoticeBanner');
  const mainIdx = appSrc.indexOf('<main');
  assert.ok(statusBannerIdx !== -1 && disconnectBannerIdx > statusBannerIdx && disconnectBannerIdx < mainIdx);

  for (const [name, src] of [
    ['src/ui/types.ts', typesSrc],
    ['src/ui/lib/scope.ts', scopeSrc],
    ['src/ui/hooks/useMcpSession.ts', sessionSrc],
    ['src/ui/hooks/useWorkspacePolling.ts', pollingSrc],
    ['src/ui/components/ControlStatusBanner.tsx', bannerSrc],
    ['src/ui/App.tsx', appSrc],
  ]) {
    assert.equal(src.includes(MIDDLE_DOT), false, `${name} must not contain U+00B7`);
  }
});
