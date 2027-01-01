import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { buildClientUiState, saveThinClientConfigPatch } from '../src/server/client-state.mjs';
import {
  buildClientSnapshotState,
  buildPublicDirectory,
  createInitialClientState,
  createInitialDirectoryState,
  extractDirectoryPayload,
  extractScopePayload,
} from '../src/client/control-client-state.mjs';
import { projectEphemeralSpecialists } from '../src/shared/ephemeral-specialist-state.mjs';
import { buildSanitizedScopeProjection } from '../src/control/state-projection.mjs';
import { registerControlActions } from '../src/server/actions/control.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { createPairingVoucher, encodePairingCode } from '../src/shared/cluster/pairing.mjs';
import { DEFAULT_EPHEMERAL_SESSION_CLEANUP } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import { createRadixInlineStubPlugin, PROJECT_ROOT } from './helpers/host-target-ui-harness.mjs';

function makeTmpDir(t, prefix = 'gtd-client-ui-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function bundleFullAppAndBoundary(t) {
  const dir = makeTmpDir(t, 'gtd-app-bundle-');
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
  render() {
    return null;
  }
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
          const rendered = inst.classInst.render();
          return renderNode(rendered, key + '.c', parentDom);
        } catch (err) {
          if (typeof node.type.getDerivedStateFromError === 'function') {
            const derived = node.type.getDerivedStateFromError(err);
            inst.classInst.state = { ...(inst.classInst.state || {}), ...(derived || {}) };
            if (typeof inst.classInst.componentDidCatch === 'function') {
              inst.classInst.componentDidCatch(err, { componentStack: pathKey });
            }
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
        if (typeof rec.cleanup === 'function') {
          try { rec.cleanup(); } catch (err) { state.lastCleanupError = err; }
        }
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
    clickElement(el) {
      el?.props?.onClick?.({ preventDefault() {}, stopPropagation() {} });
      flush();
    },
    unmount() {
      for (const inst of instances.values()) {
        for (const h of inst.hooks) {
          if (h && typeof h.cleanup === 'function') {
            try { h.cleanup(); } catch (err) { state.lastCleanupError = err; }
          }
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
export { AppErrorBoundary, sanitizeErrorBoundaryMessage } from '@/components/AppErrorBoundary';
export { RepoSwitcher } from '@/components/RepoSwitcher';
export { useRepoOperations } from '@/hooks/useRepoOperations';
export { useMcpSession } from '@/hooks/useMcpSession';
export { useWorkspacePolling } from '@/hooks/useWorkspacePolling';
export { hasMatchingWorkspaceScope } from '@/lib/scope';
`,
    'utf8'
  );

  const shimPlugin = {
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
        contents: fs.readFileSync(reactShimPath, 'utf8'),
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
    plugins: [shimPlugin, createRadixInlineStubPlugin()],
    define: { __GTD_VERSION__: '"1.0.0"' },
  });

  return import(pathToFileURL(outPath).href);
}

test('buildClientUiState fulfills complete AppState contract without faking local pid or auth', () => {
  const codexAdapter = getHostAdapter('codex');
  const coldOffline = buildClientUiState({ hostAdapter: codexAdapter });

  assert.equal(coldOffline.controlMode, 'thin-client');
  assert.equal(coldOffline.connectionState, 'control_offline');
  assert.equal(coldOffline.readonlySnapshot, true);
  assert.equal(coldOffline.offlineReason, 'CONTROL_UNREACHABLE');
  assert.deepEqual(coldOffline.sidecar, {
    running: false,
    status: 'control_offline',
    lastTickAt: 0,
    lastError: 'CONTROL_UNREACHABLE',
    updatedAt: 0,
    stale: true,
  });
  assert.equal('pid' in coldOffline.sidecar, false, 'Thin Client sidecar must not fake local pid');
  assert.deepEqual(coldOffline.auth, { ok: false, login: '', error: '' });
  assert.deepEqual(coldOffline.syncStates, {});
  assert.deepEqual(coldOffline.channelCursors, []);
  assert.deepEqual(coldOffline.channelRuntimeStatus, {});
  assert.deepEqual(coldOffline.channelInboxItems, []);
  assert.ok(Array.isArray(coldOffline.channelInboxSummary?.items));
  assert.ok(Array.isArray(coldOffline.channelProviders) && coldOffline.channelProviders.length > 0);
  assert.deepEqual(coldOffline.channelAccountAvatars, {});
  assert.deepEqual(coldOffline.taskChannelThreads, []);
  assert.deepEqual(coldOffline.pendingQuickReplyThreads, []);
  assert.deepEqual(coldOffline.identityMismatches, {});
  assert.equal(typeof coldOffline.dependencySummary, 'object');
  assert.deepEqual(coldOffline.localConversations, []);
  assert.equal(coldOffline.hostInfo?.id, 'codex');

  const syncedAt = 1798264000000;
  const online = buildClientUiState({
    clientState: {
      connectionState: 'online',
      readonlySnapshot: false,
      centerNodeId: 'node:1111222233334444',
      controlEpoch: 3,
      lastSyncedAt: syncedAt,
      offlineReason: '',
    },
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-codex-online',
  });
  assert.equal(online.sidecar.running, true);
  assert.equal(online.sidecar.status, 'ok');
  assert.equal(online.sidecar.lastTickAt, syncedAt);
  assert.equal(online.sidecar.lastError, '');
  assert.equal(online.sidecar.stale, false);
  assert.equal('pid' in online.sidecar, false);
  assert.deepEqual(online.auth, { ok: false, login: '', error: '' });
});

test('real buildClientUiState output (online, control_offline, and ui_control_pair_accept confirmMissingRepos) renders <App /> and <RepoSwitcher /> with zero exceptions', async (t) => {
  const ui = await bundleFullAppAndBoundary(t);
  const codexAdapter = getHostAdapter('codex');

  // Spin up a real Control Center server & invoke real ui_control_pair_accept(confirmMissingRepos: true)
  const centerDir = makeTmpDir(t, 'gtd-pair-center-');
  const clientDir = makeTmpDir(t, 'gtd-pair-client-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const centerIdentity = loadOrCreateNodeIdentity(centerDir);
  const db = new DispatchDb(path.join(centerDir, 'dispatch.db'));
  t.after(() => {
    try {
      db.close();
    } catch (err) {
      assert.match(String(err?.message || err), /closed|not open/i);
    }
  });
  db.initOrGetClusterState({
    clusterId: 'cluster:issue260',
    centerNodeId: centerIdentity.nodeId,
    nowMs: Date.now(),
  });
  const centerConfigPath = path.join(centerDir, 'config.json');
  fs.writeFileSync(centerConfigPath, JSON.stringify({ version: 3, repos: [], subscriptions: [] }), 'utf8');

  const srv = await createControlServer({
    db,
    identity: centerIdentity,
    clusterId: 'cluster:issue260',
    host: '127.0.0.1',
    port: 0,
    configPath: centerConfigPath,
  });
  t.after(() => srv.close());

  const voucher = createPairingVoucher(db.conn, {
    clusterId: 'cluster:issue260',
    centerNodeId: centerIdentity.nodeId,
    pubKeyFp: centerIdentity.pubKeyFp,
  });

  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = clientDir;
  fs.writeFileSync(
    path.join(clientDir, 'config.json'),
    JSON.stringify({
      version: 3,
      dispatchEnabled: false,
      repos: [
        {
          repo: 'acme/codex-client',
          scopeKey: 'github.com|default|acme/codex-client',
          enabled: true,
        },
      ],
      subscriptions: [],
    }),
    'utf8'
  );

  const actions = new Map();
  registerControlActions((name, _schema, handler) => actions.set(name, handler), {
    hostAdapter: codexAdapter,
    startManagedSidecar: async () => {},
    stateRuntime: {
      buildStateForCall: async (_db, savedCfg, _extra, overrides) =>
        buildClientUiState({
          clientState: overrides?.clientState,
          cfg: savedCfg,
          hostAdapter: codexAdapter,
          currentConversationId: 'conv-codex-pair',
        }),
    },
    detachThinClient: async () => {},
  });
  const pairAcceptHandler = actions.get('ui_control_pair_accept');
  const pairCode = encodePairingCode({
    url: srv.url,
    voucherId: voucher.voucherId,
    pairingToken: voucher.pairingToken,
    pubKeyFp: centerIdentity.pubKeyFp,
    displayName: 'Antigravity Control',
  });

  const step1Raw = await pairAcceptHandler({ pairingCode: pairCode }, {});
  const step1 = JSON.parse(step1Raw.content[0].text);
  assert.equal(step1.code, 'MISSING_REPOS_ON_CENTER');

  const step2Raw = await pairAcceptHandler(
    {
      url: step1.url,
      pubKeyFp: step1.pubKeyFp,
      confirmMissingRepos: true,
      controlEpoch: step1.controlEpoch,
    },
    {}
  );
  const step2 = JSON.parse(step2Raw.content[0].text);
  assert.equal(step2.ok, true);
  assert.equal(step2.state.controlMode, 'thin-client');
  assert.equal(step2.state.connectionState, 'online');
  assert.equal(step2.state.controlOnline, true);
  assert.deepEqual(step2.state.config.repos, [], 'before pulling Center snapshot, paired Thin Client must not fall back to local cfg.repos');
  assert.equal(step2.state.sidecar.running, true);
  assert.equal('pid' in step2.state.sidecar, false);
  assert.deepEqual(step2.state.auth, { ok: false, login: '', error: '' });

  // Prepare real buildClientUiState outputs for online & control_offline driven by authoritative Center directory/scope
  const repoCfg = {
    version: 3,
    dispatchEnabled: false,
    pollIntervalSec: 60,
    channelPollIntervalSec: 3,
    repos: [
      {
        repo: 'acme/codex-client',
        scopeKey: 'github.com|default|acme/codex-client',
        enabled: true,
      },
    ],
    subscriptions: [
      {
        id: 'sub:acme__codex-client:worker',
        repo: 'acme/codex-client',
        scopeKey: 'github.com|default|acme/codex-client',
        name: 'Worker',
        unit: 'Worker',
        role: 'worker',
        enabled: true,
        routeMode: 'ephemeral',
        conversationId: '',
        model: 'inherit',
        fallbackModels: ['flash'],
        maxConcurrent: 1,
        rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [] },
      },
    ],
  };
  const staleLocalCfg = {
    version: 3,
    dispatchEnabled: true,
    pollIntervalSec: 5,
    repos: [{ repo: 'stale/local-only', scopeKey: 'github.com|default|stale/local-only', enabled: true }],
    subscriptions: [{ id: 'sub:stale', repo: 'stale/local-only', unit: 'Stale', role: 'worker', enabled: true }],
    controlClient: { discoveryMode: 'manual', manualUrl: srv.url, expectedPubKeyFp: centerIdentity.pubKeyFp },
  };
  const centerDirectory = {
    directoryHash: 'hash-codex-1',
    configuredScopeKeys: ['github.com|default|acme/codex-client'],
    repos: repoCfg.repos,
    dispatchEnabled: false,
    pollIntervalSec: 60,
    channelPollIntervalSec: 3,
    githubAccounts: [],
    channelAccounts: [],
  };
  const centerScope = {
    scopeKey: 'github.com|default|acme/codex-client',
    subscriptions: repoCfg.subscriptions,
    tasks: [],
    occupancies: [],
  };

  const realOnlineState = buildClientUiState({
    clientState: {
      connectionState: 'online',
      readonlySnapshot: false,
      localNodeId: 'node:codex-local-01',
      centerNodeId: centerIdentity.nodeId,
      controlEpoch: 2,
      lastSyncedAt: Date.now() - 5000,
      directory: centerDirectory,
      scope: centerScope,
    },
    cfg: staleLocalCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-codex-online',
    workspaceContext: {
      repo: 'acme/codex-client',
      scopeKey: 'github.com|default|acme/codex-client',
      localPath: '/tmp/codex-client',
    },
  });

  const realOfflineState = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      localNodeId: 'node:codex-local-01',
      centerNodeId: centerIdentity.nodeId,
      controlEpoch: 2,
      lastSyncedAt: Date.now() - 30_000,
      offlineReason: 'CONTROL_UNREACHABLE',
      directory: centerDirectory,
      scope: centerScope,
    },
    cfg: staleLocalCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-codex-online',
    workspaceContext: {
      repo: 'acme/codex-client',
      scopeKey: 'github.com|default|acme/codex-client',
      localPath: '/tmp/codex-client',
    },
  });
  assert.equal(realOnlineState.config.repos.some((r) => r.repo === 'stale/local-only'), false);
  assert.equal(realOfflineState.config.repos.some((r) => r.repo === 'stale/local-only'), false);
  assert.equal(realOnlineState.localNodeId, 'node:codex-local-01');
  assert.equal(realOnlineState.controlOnline, true);
  assert.equal(realOfflineState.controlOnline, false);

  // 1. Mount <App /> wrapped in <AppErrorBoundary> receiving REAL step2.state from ui_control_pair_accept
  const boundaryErrors = [];
  let activeStatePayload = step2.state;
  ui.__mockAppControl.hostContext = { conversationId: 'conv-codex-pair', theme: 'light' };
  ui.__mockAppControl.toolHandler = async (req) => {
    if (req.name === 'ui_get_state') {
      return { content: [{ type: 'text', text: JSON.stringify(activeStatePayload) }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };

  const appMount = ui.__mount(
    () =>
      ui.createElement(
        ui.AppErrorBoundary,
        { onError: (err) => boundaryErrors.push(err) },
        ui.createElement(
          ui.TooltipProvider,
          { delayDuration: 300 },
          ui.createElement(ui.ToastProvider, null, ui.createElement(ui.App, null))
        )
      ),
    {}
  );
  await new Promise((r) => setTimeout(r, 20));
  appMount.settle();

  const pairText = appMount.textOf();
  assert.equal(boundaryErrors.length, 0, 'ui_control_pair_accept transient state must not throw in <App />');
  assert.equal(/界面渲染异常/.test(pairText), false);
  assert.match(pairText, /GitHub Task Dispatch/);
  assert.equal(/GitHub CLI 登录状态待检查/.test(pairText), false);
  assert.equal(/Sidecar 未运行/.test(pairText), false);

  // 2. Push REAL online Thin Client state into <App /> via ontoolresult
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(realOnlineState) }],
  });
  appMount.settle();
  const onlineText = appMount.textOf();
  assert.equal(boundaryErrors.length, 0);
  assert.equal(/界面渲染异常/.test(onlineText), false);
  assert.match(onlineText, /acme\/codex-client/);
  assert.equal(/GitHub CLI 登录状态待检查/.test(onlineText), false);
  assert.equal(/Sidecar 未运行/.test(onlineText), false);

  // 3. Push REAL control_offline Thin Client state into <App /> via ontoolresult
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(realOfflineState) }],
  });
  appMount.settle();
  const offlineText = appMount.textOf();
  assert.equal(boundaryErrors.length, 0);
  assert.equal(/界面渲染异常/.test(offlineText), false);
  assert.match(offlineText, /Control 离线，自动重连中/);
  assert.match(offlineText, /只读快照/);
  assert.match(offlineText, /CONTROL_UNREACHABLE/);
  appMount.unmount();

  // 4. Mount <RepoSwitcher /> directly with REAL online & offline buildClientUiState() payloads
  const rsOnline = ui.__mount(
    (p) => ui.createElement(ui.RepoSwitcher, p),
    {
      state: realOnlineState,
      activeRepo: 'acme/codex-client',
      activeSubs: repoCfg.subscriptions,
      busy: false,
      onSyncNow: () => {},
    }
  );
  const rsOnlineText = rsOnline.textOf();
  assert.match(rsOnlineText, /Control 中心/);
  assert.match(rsOnlineText, /已连接/);
  assert.match(rsOnlineText, /由 Control 托管/);
  assert.equal(/Sidecar/.test(rsOnlineText), false);
  assert.equal(/未登录/.test(rsOnlineText), false);

  rsOnline.update({
    state: realOfflineState,
    activeRepo: 'acme/codex-client',
    activeSubs: repoCfg.subscriptions,
    busy: false,
    readonly: true,
    onSyncNow: () => {},
  });
  const rsOfflineText = rsOnline.textOf();
  assert.match(rsOfflineText, /Control 中心/);
  assert.match(rsOfflineText, /离线 \| CONTROL_UNREACHABLE/);
  assert.match(rsOfflineText, /由 Control 托管/);

  // 5. Boundary test: legacy partial Thin Client state missing sidecar/auth/toolchain/hostInfo must not crash RepoSwitcher or useRepoOperations
  const partialLegacyState = {
    version: '1.0.0',
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    config: repoCfg,
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
    syncStates: {},
    currentConversationId: 'conv-legacy',
    workspaceContext: null,
  };
  rsOnline.update({
    state: partialLegacyState,
    activeRepo: 'acme/codex-client',
    activeSubs: repoCfg.subscriptions,
    busy: false,
    onSyncNow: () => {},
  });
  assert.match(rsOnline.textOf(), /Control 中心/);
  rsOnline.unmount();

  let hookVal = null;
  const hookMount = ui.__mount(
    (p) => {
      hookVal = ui.useRepoOperations(p);
      return null;
    },
    {
      state: realOnlineState,
      activeScopeKey: 'github.com|default|acme/codex-client',
      activeRepo: 'acme/codex-client',
      activeRepoRef: { current: 'acme/codex-client' },
      stateEpochRef: { current: 0 },
      dispatchTogglingRef: { current: false },
      thisWindowConvId: 'conv-codex-online',
      setActiveRepo: () => {},
      setErrorMsg: () => {},
      onResetTransientOnRepoSwitch: () => {},
      beginBusy: () => 1,
      endBusy: () => {},
      callUiTool: async () => ({ ok: true }),
      applyNextState: () => {},
      refreshState: async () => ({}),
      toast: () => {},
    }
  );
  assert.equal(hookVal.canStartSidecar, false, 'Codex Thin Client must never try to start local sidecar');
  assert.equal(hookVal.healthIssue, '', 'Online Thin Client with unpopulated local auth must not show false-positive auth alert');
  hookMount.update({
    state: partialLegacyState,
    activeScopeKey: 'github.com|default|acme/codex-client',
    activeRepo: 'acme/codex-client',
    activeRepoRef: { current: 'acme/codex-client' },
    stateEpochRef: { current: 0 },
    dispatchTogglingRef: { current: false },
    thisWindowConvId: 'conv-legacy',
    setActiveRepo: () => {},
    setErrorMsg: () => {},
    onResetTransientOnRepoSwitch: () => {},
    beginBusy: () => 1,
    endBusy: () => {},
    callUiTool: async () => ({ ok: true }),
    applyNextState: () => {},
    refreshState: async () => ({}),
    toast: () => {},
  });
  assert.equal(hookVal.canStartSidecar, false);
  assert.equal(hookVal.healthIssue, '');
  hookMount.unmount();
});

test('AppErrorBoundary catches render errors, redacts secrets/stacks, and recovers on reload click', async (t) => {
  const ui = await bundleFullAppAndBoundary(t);

  // Unit assertions on sanitizeErrorBoundaryMessage
  assert.match(ui.sanitizeErrorBoundaryMessage(null), /界面遇到未预期的渲染异常/);
  const redacted = ui.sanitizeErrorBoundaryMessage(
    new Error('Crash token=xoxb-fake-secret Bearer abc.def.ghi gtd-pair://v1/secretPayload\n    at Bomb (App.tsx:99)')
  );
  assert.equal(redacted.includes('xoxb-fake-secret'), false);
  assert.equal(redacted.includes('abc.def.ghi'), false);
  assert.equal(redacted.includes('secretPayload'), false);
  assert.equal(redacted.includes('at Bomb'), false);
  assert.match(redacted, /\[REDACTED\]/);

  const longMsg = ui.sanitizeErrorBoundaryMessage(new Error('x'.repeat(300)));
  assert.ok(longMsg.length <= 220);

  // Component boundary catch + reload recovery
  let shouldThrow = true;
  let reloadCount = 0;
  const caught = [];

  function FragileChild() {
    if (shouldThrow) {
      throw new Error('Render crashed with token=xoxb-demo-12345\n    at FragileChild (Demo.tsx:12)');
    }
    return ui.createElement('div', null, 'Recovered Workspace Ready');
  }

  const m = ui.__mount(
    () =>
      ui.createElement(
        ui.AppErrorBoundary,
        {
          onError: (err) => caught.push(err),
          onReload: () => {
            reloadCount += 1;
          },
        },
        ui.createElement(FragileChild, null)
      ),
    {}
  );

  const fallbackText = m.textOf();
  assert.equal(caught.length, 1);
  assert.match(fallbackText, /界面渲染异常/);
  assert.match(fallbackText, /重新加载/);
  assert.match(fallbackText, /\[REDACTED\]/);
  assert.equal(fallbackText.includes('xoxb-demo-12345'), false);
  assert.equal(fallbackText.includes('at FragileChild'), false);

  shouldThrow = false;
  const reloadBtn = m.findAll((n) => n.tag === 'button' && /重新加载/.test(m.textOf(n)))[0];
  assert.ok(reloadBtn, 'AppErrorBoundary must render 重新加载 button');
  m.clickElement(reloadBtn);

  assert.equal(reloadCount, 1);
  assert.match(m.textOf(), /Recovered Workspace Ready/);
  assert.equal(/界面渲染异常/.test(m.textOf()), false);
  m.unmount();
});

test('buildClientUiState ignores stale local config.json in online & offline states, preserves full Wave 1 Center projection, and saveThinClientConfigPatch blocks non-cluster keys', async (t) => {
  const staleCfg = {
    version: 3,
    dispatchEnabled: true,
    pollIntervalSec: 5,
    channelPollIntervalSec: 99,
    repos: [{ scopeKey: 'github.com|default|stale/repo', repo: 'stale/repo', enabled: true }],
    subscriptions: [{ id: 'sub:stale', repo: 'stale/repo', unit: 'Stale', role: 'worker', enabled: true }],
    githubAccounts: [{ id: 'gh-stale', label: 'StaleGH', login: 'stale-user', host: 'github.com', source: 'gh' }],
    channelAccounts: [{ id: 'ch-stale', provider: 'slack', label: 'StaleSlack' }],
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: 'https://127.0.0.1:49443',
      expectedPubKeyFp: 'a'.repeat(64),
      registryUrl: '',
    },
    controlServer: { enabled: false, host: '127.0.0.1', port: 0, displayName: '' },
  };

  // 1. Cold offline with stale local cfg -> empty config shell, zero stale repos/subs/accounts, controlClient/controlServer preserved.
  const coldOffline = buildClientUiState({ cfg: staleCfg, hostAdapter: getHostAdapter('codex') });
  assert.equal(coldOffline.connectionState, 'control_offline');
  assert.equal(coldOffline.controlOnline, false);
  assert.equal(coldOffline.readonlySnapshot, true);
  assert.deepEqual(coldOffline.config.repos, []);
  assert.deepEqual(coldOffline.config.subscriptions, []);
  assert.equal(coldOffline.config.dispatchEnabled, false);
  assert.equal(coldOffline.config.pollIntervalSec, 60);
  assert.deepEqual(coldOffline.config.githubAccounts, []);
  assert.deepEqual(coldOffline.config.channelAccounts, []);
  assert.equal(coldOffline.config.controlClient.manualUrl, 'https://127.0.0.1:49443');
  assert.equal(coldOffline.config.controlServer.enabled, false);
  assert.deepEqual(coldOffline.configuredScopeKeys, []);
  // Wave 1 non-projected fields keep safe empty defaults.
  assert.deepEqual(coldOffline.channelAppFactory, {});
  assert.deepEqual(coldOffline.channelUserAuth, { slack: {} });
  assert.equal(coldOffline.channelOAuthStatus, null);
  assert.deepEqual(coldOffline.localConversations, []);

  // 2. Online with Center directory + scope -> Center authoritative projection wins over staleCfg and blind snapshot keys cannot override normalized fields.
  const centerScopeKey = 'github.com|default|acme/center';
  const centerProjection = {
    connectionState: 'online',
    readonlySnapshot: false,
    localNodeId: 'node:thin-001',
    centerNodeId: 'node:center-001',
    controlEpoch: 4,
    lastSyncedAt: 1798270000000,
    directory: {
      directoryHash: 'dirhash-123',
      configuredScopeKeys: [centerScopeKey],
      repos: [{ id: 'r1', scopeKey: centerScopeKey, repo: 'acme/center', enabled: true }],
      dispatchEnabled: false,
      pollIntervalSec: 45,
      channelPollIntervalSec: 8,
      githubAccounts: [{ id: 'gh-center', label: 'CenterGH', login: 'center-bot', host: 'github.com', source: 'gh' }],
      channelAccounts: [{ id: 'ch-center', provider: 'slack', label: 'CenterSlack' }],
      channelProviders: ['slack'],
      channelAccountAvatars: { 'ch-center': 'data:image/png;base64,AAA' },
      channelScopeGaps: { 'ch-center': { missing: ['reactions:read'] } },
      sidecar: { running: true, status: 'ok', lastTickAt: 1798269999000, lastError: '', updatedAt: 1798269999000, stale: false },
      auth: { ok: true, login: 'center-bot', error: '' },
      githubAccountsAuth: { 'gh-center': { ok: true, login: 'center-bot', error: '' } },
    },
    scope: {
      scopeKey: centerScopeKey,
      subscriptions: [{ id: 'sub:center:ctrl', repo: 'acme/center', scopeKey: centerScopeKey, unit: 'Control', role: 'control', enabled: true, windowBound: true, boundNodeId: 'node:center-001', boundHostId: 'antigravity' }],
      syncStates: { [centerScopeKey]: { scope_key: centerScopeKey, last_poll_at: 1798269998000, last_error: '' } },
      agentStates: { [centerScopeKey]: [{ subscriptionId: 'sub:center:ctrl', unit: 'Control', windowBound: true }] },
      syncSummary: { [centerScopeKey]: { lastPollAt: 1798269998000 } },
      dependencySummary: { readyCount: 2, blockedCount: 1, cycleCount: 0, cycles: [], blockedTasks: [], cycleTasks: [] },
      identityMismatches: { [centerScopeKey]: { k1: { accountId: 'gh-center', expectedLogin: 'center-bot', actualLogin: 'other' } } },
      tasks: [{ scope_key: centerScopeKey, number: 12, title: 'Center task' }],
      occupancies: [{ scope_key: centerScopeKey, number: 12, unit: 'Worker-A', status: 'busy' }],
      dispatchLogs: [{ id: 1, scope_key: centerScopeKey, number: 12, status: 'sent' }],
      channelCursors: [{ subscription_id: 'sub:center:ctrl', channel_id: 'C123', last_poll_at: 1798269997000 }],
      channelRuntimeStatus: { 'ch-center': { accountId: 'ch-center', status: 'connected' } },
      channelPreview: { scopeKey: centerScopeKey, text: 'hello' },
      taskChannelThreads: [{ scope_key: centerScopeKey, number: 12, thread_id: '17000.1' }],
      pendingQuickReplyThreads: [{ threadId: '17000.2', options: ['Yes', 'No'] }],
      channelInboxItems: [{ id: 9, status: 'pending' }],
      channelInboxSummary: { pendingCount: 1, waitingTargetCount: 0, failedCount: 0, blockedHopCount: 0, items: [{ id: 9, status: 'pending' }] },
      factoryConfigDrift: { [centerScopeKey]: { hasUpdate: true, latestHash: 'abc' } },
    },
    snapshot: {
      controlMode: 'standalone',
      channelAppFactory: { slack: { leaked: true } },
      localConversations: [{ id: 'leaked-conv' }],
    },
  };
  const onlineProjected = buildClientUiState({ clientState: centerProjection, cfg: staleCfg, hostAdapter: getHostAdapter('codex') });
  assert.equal(onlineProjected.controlMode, 'thin-client');
  assert.equal(onlineProjected.controlOnline, true);
  assert.equal(onlineProjected.localNodeId, 'node:thin-001');
  assert.deepEqual(onlineProjected.configuredScopeKeys, [centerScopeKey]);
  assert.equal(onlineProjected.config.repos[0]?.repo, 'acme/center');
  assert.equal(onlineProjected.config.dispatchEnabled, false);
  assert.equal(onlineProjected.config.pollIntervalSec, 45);
  assert.equal(onlineProjected.config.channelPollIntervalSec, 8);
  assert.equal(onlineProjected.config.subscriptions[0]?.windowBound, true);
  assert.equal(onlineProjected.tasks[0]?.number, 12);
  assert.equal(onlineProjected.occupancies[0]?.unit, 'Worker-A');
  assert.equal(onlineProjected.dispatchLogs[0]?.id, 1);
  assert.equal(onlineProjected.syncStates[centerScopeKey]?.last_poll_at, 1798269998000);
  assert.equal(onlineProjected.agentStates[centerScopeKey]?.[0]?.windowBound, true);
  assert.equal(onlineProjected.dependencySummary.readyCount, 2);
  assert.equal(onlineProjected.identityMismatches[centerScopeKey]?.k1?.expectedLogin, 'center-bot');
  assert.equal(onlineProjected.channelPreview?.text, 'hello');
  assert.equal(onlineProjected.channelInboxSummary.pendingCount, 1);
  assert.equal(onlineProjected.factoryConfigDrift[centerScopeKey]?.hasUpdate, true);
  assert.equal(onlineProjected.auth.login, 'center-bot');
  // Wave 1 non-projected fields must not leak from snapshot or local DB.
  assert.deepEqual(onlineProjected.channelAppFactory, {});
  assert.deepEqual(onlineProjected.localConversations, []);

  // 3. saveThinClientConfigPatch strictly rejects non-{controlClient, controlServer} keys with CONTROL_WRITE_PENDING without touching disk.
  const tmpDir = makeTmpDir(t, 'gtd-thin-patch-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  const prevCfgPath = process.env.GITHUB_TASK_DISPATCH_CONFIG;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = tmpDir;
  process.env.GITHUB_TASK_DISPATCH_CONFIG = path.join(tmpDir, 'config.json');
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    if (prevCfgPath === undefined) delete process.env.GITHUB_TASK_DISPATCH_CONFIG;
    else process.env.GITHUB_TASK_DISPATCH_CONFIG = prevCfgPath;
  });
  fs.writeFileSync(process.env.GITHUB_TASK_DISPATCH_CONFIG, JSON.stringify(staleCfg, null, 2), 'utf8');

  await assert.rejects(
    () =>
      saveThinClientConfigPatch({
        parsedParams: { dispatchEnabled: false, pollIntervalSec: 10 },
        hostAdapter: getHostAdapter('codex'),
        resolveThinClientState: async () => centerProjection,
        detachActiveThinClient: async () => {},
      }),
    (err) => err?.code === 'CONTROL_WRITE_PENDING'
  );
  assert.equal(fs.existsSync(path.join(tmpDir, 'dispatch.db')), false);
  const diskCfg = JSON.parse(fs.readFileSync(process.env.GITHUB_TASK_DISPATCH_CONFIG, 'utf8'));
  assert.equal(diskCfg.dispatchEnabled, true);
  assert.equal(diskCfg.pollIntervalSec, 5);
});

test('AC-1/AC-5/AC-6: buildClientUiState propagates authoritative centerHostId without hostInfo fallback or snapshot shadowing', () => {
  const codexAdapter = getHostAdapter('codex');
  const baseCfg = {
    controlClient: { discoveryMode: 'lan', manualUrl: 'https://127.0.0.1:49443', expectedPubKeyFp: 'a'.repeat(64) },
    controlServer: { enabled: false },
  };

  // 1. Center centerHostId='antigravity' wins even when Thin Client runs on codex
  const fromCenter = buildClientUiState({
    clientState: {
      connectionState: 'online',
      centerNodeId: 'node:center-001',
      centerHostId: 'antigravity',
      snapshot: { centerHostId: 'other-host' },
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
  });
  assert.equal(fromCenter.centerHostId, 'antigravity');
  assert.equal(fromCenter.hostInfo.id, 'codex');

  // 2. Explicit empty cs.centerHostId === '' (Standalone Center) is NOT shadowed by stale snapshot.centerHostId and never falls back to hostAdapter.id
  const fromStandalone = buildClientUiState({
    clientState: {
      connectionState: 'online',
      centerNodeId: 'node:center-001',
      centerHostId: '',
      snapshot: { centerHostId: 'antigravity' },
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
  });
  assert.equal(fromStandalone.centerHostId, '');

  // 3. Cold offline / partial state with cs.centerHostId === undefined falls back to snapshot.centerHostId, NOT hostAdapter.id
  const fromSnapshot = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      centerNodeId: 'node:center-001',
      snapshot: { centerHostId: 'antigravity' },
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
  });
  assert.equal(fromSnapshot.centerHostId, 'antigravity');

  const bothEmpty = buildClientUiState({
    clientState: { connectionState: 'control_offline', centerNodeId: 'node:codex-001' },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
  });
  assert.equal(bothEmpty.centerHostId, '');
});

test('issue #302 (AC-1..AC-3): Thin Client scope=null renders Skeleton/Offline instead of ModeSetupView, while confirmed empty scope still renders ModeSetupView', async (t) => {
  const ui = await bundleFullAppAndBoundary(t);
  const codexAdapter = getHostAdapter('codex');
  const scopeKey = 'github.com|default|acme/codex-client';
  const baseCfg = {
    controlClient: { discoveryMode: 'manual', manualUrl: 'https://127.0.0.1:49443', expectedPubKeyFp: 'a'.repeat(64) },
    controlServer: { enabled: false },
  };
  const baseDirectory = {
    directoryHash: 'dir-302',
    configuredScopeKeys: [scopeKey],
    repos: [{ id: 'r1', scopeKey, repo: 'acme/codex-client', enabled: true }],
    dispatchEnabled: false,
    pollIntervalSec: 60,
    channelPollIntervalSec: 3,
    githubAccounts: [],
    channelAccounts: [],
    sidecar: { running: true, status: 'ok', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false },
    auth: { ok: true, login: 'codex-bot', error: '' },
  };

  // 0. buildClientUiState must explicitly project scope: null vs scope: { scopeKey }.
  const unreadyOnline = buildClientUiState({
    clientState: {
      connectionState: 'online',
      readonlySnapshot: false,
      centerNodeId: 'node:center-302',
      controlEpoch: 1,
      lastSyncedAt: Date.now(),
      activeScopeKey: scopeKey,
      directory: baseDirectory,
      scope: null,
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-302',
    workspaceContext: { scopeKey, repo: 'acme/codex-client', localPath: '/tmp/codex-302' },
  });
  assert.equal(unreadyOnline.scope, null, 'buildClientUiState must emit scope: null when cs.scope is null');
  assert.deepEqual(unreadyOnline.config.subscriptions, []);

  const unreadyOffline = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      offlineReason: 'CONTROL_UNREACHABLE',
      centerNodeId: 'node:center-302',
      controlEpoch: 1,
      lastSyncedAt: 0,
      activeScopeKey: scopeKey,
      directory: baseDirectory,
      scope: null,
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-302',
    workspaceContext: { scopeKey, repo: 'acme/codex-client', localPath: '/tmp/codex-302' },
  });
  assert.equal(unreadyOffline.scope, null, 'offline without cached scope must emit scope: null');

  const confirmedEmptyOnline = buildClientUiState({
    clientState: {
      connectionState: 'online',
      readonlySnapshot: false,
      centerNodeId: 'node:center-302',
      controlEpoch: 1,
      lastSyncedAt: Date.now(),
      activeScopeKey: scopeKey,
      directory: baseDirectory,
      scope: { scopeKey, subscriptions: [], tasks: [], occupancies: [] },
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-302',
    workspaceContext: { scopeKey, repo: 'acme/codex-client', localPath: '/tmp/codex-302' },
  });
  assert.deepEqual(confirmedEmptyOnline.scope, { scopeKey }, 'confirmed empty scope must emit non-null scope');

  const readyWorkstationOnline = buildClientUiState({
    clientState: {
      connectionState: 'online',
      readonlySnapshot: false,
      centerNodeId: 'node:center-302',
      controlEpoch: 1,
      lastSyncedAt: Date.now(),
      activeScopeKey: scopeKey,
      directory: baseDirectory,
      scope: {
        scopeKey,
        subscriptions: [
          {
            id: 'sub:302:ctrl',
            scopeKey,
            repo: 'acme/codex-client',
            unit: 'Control',
            role: 'control',
            enabled: true,
            routeMode: 'active-pane',
            conversationId: 'conv-302',
            poolMembers: [],
          },
        ],
        tasks: [],
        occupancies: [],
      },
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-302',
    workspaceContext: { scopeKey, repo: 'acme/codex-client', localPath: '/tmp/codex-302' },
  });
  assert.deepEqual(readyWorkstationOnline.scope, { scopeKey });

  // 1. AC-1: initial online state with scope: null shows Skeleton loading state, NEVER ModeSetupView,
  //    and connectAndLoadInitialState immediately issues a follow-up ui_get_state({ scopeKey }) that recovers to TeamOffice.
  let stateCallIdx = 0;
  const recordedCalls = [];
  ui.__mockAppControl.hostContext = { conversationId: 'conv-302', theme: 'dark' };
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    recordedCalls.push({ name, args });
    if (name === 'ui_get_state') {
      stateCallIdx += 1;
      const payload = stateCallIdx === 1 ? unreadyOnline : readyWorkstationOnline;
      return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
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

  // Wait first flush after 1st ui_get_state? Actually connectAndLoadInitialState runs both async calls fast;
  // also verify direct ontoolresult with unreadyOnline (e.g. idle session return or SSE retry) renders Skeleton and NOT ModeSetupView.
  await new Promise((r) => setTimeout(r, 40));
  appMount.settle();
  assert.ok(
    recordedCalls.filter((c) => c.name === 'ui_get_state').length >= 2,
    'connectAndLoadInitialState must immediately follow up with ui_get_state({ scopeKey }) when scope === null'
  );
  assert.match(appMount.textOf(), /Control/);
  assert.equal(/选择协作模式/.test(appMount.textOf()), false);

  // Push AC-1 state: online + scope: null + activeRepo non-empty -> Skeleton loading state, no ModeSetupView.
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(unreadyOnline) }],
  });
  appMount.settle();
  const loadingText = appMount.textOf();
  assert.match(loadingText, /正在同步\s+acme\/codex-client\s+工作区状态/);
  assert.ok(
    appMount.findAll((n) => n.props?.role === 'status' && n.props?.['aria-label'] === '正在同步仓库工作区状态').length === 1,
    'AC-1 must render accessible Skeleton status container'
  );
  assert.equal(/选择协作模式/.test(loadingText), false, 'AC-1 must NOT flash ModeSetupView');
  assert.equal(/极简模式/.test(loadingText), false, 'AC-1 must NOT render ModeSetupView options');

  // 2. AC-2: offline + scope: null -> readonly offline EmptyState, NEVER ModeSetupView.
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(unreadyOffline) }],
  });
  appMount.settle();
  const offlineText = appMount.textOf();
  assert.match(offlineText, /Control 离线，暂无可用本地缓存/);
  assert.match(offlineText, /重试连接/);
  assert.match(offlineText, /连接诊断/);
  assert.equal(
    appMount.findAll((n) => n.tag === 'button' && /重试/.test(appMount.textOf(n))).length,
    1,
    'AC-2 must keep only a single retry button across banner and body'
  );
  assert.equal(
    appMount.findAll((n) => n.tag === 'button' && /连接诊断/.test(appMount.textOf(n))).length,
    1,
    'AC-2 must keep only a single connection diagnostics button across banner and body'
  );
  assert.equal(/选择协作模式/.test(offlineText), false, 'AC-2 must NOT render ModeSetupView');
  assert.equal(/极简模式/.test(offlineText), false, 'AC-2 must NOT render ModeSetupView options');

  // 3. AC-3: confirmed empty repo (scope !== null && subscriptions: []) -> ModeSetupView renders normally.
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(confirmedEmptyOnline) }],
  });
  appMount.settle();
  const emptyConfirmedText = appMount.textOf();
  assert.match(emptyConfirmedText, /为\s+acme\/codex-client\s+选择协作模式/);
  assert.match(emptyConfirmedText, /极简模式/);
  assert.match(emptyConfirmedText, /Factory v3 多角色流水线/);

  // 4. AC-3 negative/compat: non-thin-client local mode with subscriptions: [] and no scope still renders ModeSetupView.
  const localEmptyState = {
    ...confirmedEmptyOnline,
    controlMode: 'standalone',
    scope: undefined,
  };
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(localEmptyState) }],
  });
  appMount.settle();
  assert.match(appMount.textOf(), /为\s+acme\/codex-client\s+选择协作模式/);
});

test('issue #302 rework: empty-dir cold start offline, backoff recovery, cached offline, online first connect, session isolation, and cross-scope mismatch', async (t) => {
  const ui = await bundleFullAppAndBoundary(t);
  const codexAdapter = getHostAdapter('codex');
  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';
  const baseCfg = {
    controlClient: { discoveryMode: 'manual', manualUrl: 'https://127.0.0.1:49443', expectedPubKeyFp: 'a'.repeat(64) },
    controlServer: { enabled: false },
  };
  const twoRepoDirectory = {
    directoryHash: 'dir-302-ab',
    configuredScopeKeys: [SCOPE_A, SCOPE_B],
    repos: [
      { id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
      { id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true },
    ],
    dispatchEnabled: false,
    pollIntervalSec: 60,
    channelPollIntervalSec: 3,
    githubAccounts: [],
    channelAccounts: [],
    sidecar: { running: true, status: 'ok', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false },
    auth: { ok: true, login: 'codex-bot', error: '' },
  };

  // Intercept >=1000ms timers so we can verify & trigger the 10s recovery probe deterministically.
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const timeouts = [];
  let nextTimerId = 1;
  globalThis.setInterval = () => nextTimerId++;
  globalThis.clearInterval = () => {};
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (Number(ms) >= 1000) {
      const id = nextTimerId++;
      const entry = { id, fn: () => fn(...args), ms: Number(ms), cleared: false };
      timeouts.push(entry);
      return id;
    }
    return origSetTimeout(fn, ms, ...args);
  };
  globalThis.clearTimeout = (id) => {
    const hit = timeouts.find((x) => x.id === id);
    if (hit) {
      hit.cleared = true;
      return;
    }
    origClearTimeout(id);
  };
  t.after(() => {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });

  const emptyDirColdOffline = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      offlineReason: 'CONTROL_UNREACHABLE',
      lastSyncedAt: 0,
      directory: { repos: [] },
      scope: null,
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-cold-302',
  });
  assert.equal(emptyDirColdOffline.config.repos.length, 0);
  assert.equal(emptyDirColdOffline.scope, null);
  assert.equal(emptyDirColdOffline.lastSyncedAt, 0);

  const recoveredBareOnline = buildClientUiState({
    clientState: {
      connectionState: 'online',
      readonlySnapshot: false,
      centerNodeId: 'node:center-302',
      controlEpoch: 2,
      lastSyncedAt: Date.now(),
      directory: twoRepoDirectory,
      scope: null,
      workspaceContext: { scopeKey: SCOPE_A, repo: 'acme/alpha', localPath: '/tmp/alpha' },
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-cold-302',
  });

  const recoveredScopedAOnline = buildClientUiState({
    clientState: {
      connectionState: 'online',
      readonlySnapshot: false,
      centerNodeId: 'node:center-302',
      controlEpoch: 2,
      lastSyncedAt: Date.now(),
      activeScopeKey: SCOPE_A,
      directory: twoRepoDirectory,
      workspaceContext: { scopeKey: SCOPE_A, repo: 'acme/alpha', localPath: '/tmp/alpha' },
      scope: {
        scopeKey: SCOPE_A,
        subscriptions: [
          {
            id: 'sub:alpha:ctrl',
            scopeKey: SCOPE_A,
            repo: 'acme/alpha',
            unit: 'Control',
            role: 'control',
            enabled: true,
            routeMode: 'active-pane',
            conversationId: 'conv-cold-302',
            poolMembers: [],
          },
        ],
        tasks: [],
        occupancies: [],
      },
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-cold-302',
  });

  const cachedOfflineA = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      offlineReason: 'CONTROL_UNREACHABLE',
      centerNodeId: 'node:center-302',
      controlEpoch: 2,
      lastSyncedAt: Date.now() - 5000,
      activeScopeKey: SCOPE_A,
      directory: twoRepoDirectory,
      workspaceContext: { scopeKey: SCOPE_A, repo: 'acme/alpha', localPath: '/tmp/alpha' },
      scope: {
        scopeKey: SCOPE_A,
        subscriptions: [
          {
            id: 'sub:alpha:ctrl',
            scopeKey: SCOPE_A,
            repo: 'acme/alpha',
            unit: 'Control',
            role: 'control',
            enabled: true,
            routeMode: 'active-pane',
            conversationId: 'conv-cold-302',
            poolMembers: [],
          },
        ],
        tasks: [],
        occupancies: [],
      },
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-cold-302',
  });

  // 1. Empty directory cold start offline -> offline placeholder (NO ConnectRepoView, NO ui_list_github_repos, single CTA set, recovery probe scheduled).
  let healthCenterOnline = false;
  let healthReturnsEmptyCenter = false;
  const toolCalls = [];
  ui.__mockAppControl.hostContext = { conversationId: 'conv-cold-302', theme: 'light' };
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    toolCalls.push({ name, args });
    if (name === 'ui_get_state') {
      if (!healthCenterOnline) {
        return { content: [{ type: 'text', text: JSON.stringify(emptyDirColdOffline) }] };
      }
      if (args?.scopeKey === SCOPE_A) {
        return { content: [{ type: 'text', text: JSON.stringify(recoveredScopedAOnline) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify(recoveredBareOnline) }] };
    }
    if (name === 'ui_action' && args?.action === 'ui_check_health') {
      if (!healthCenterOnline) {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: false, connectionState: 'control_offline', readonlySnapshot: true, state: emptyDirColdOffline }) }] };
      }
      if (healthReturnsEmptyCenter) {
        const emptyOnline = { ...emptyDirColdOffline, connectionState: 'online', readonlySnapshot: false, controlOnline: true, lastSyncedAt: Date.now() };
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, connectionState: 'online', readonlySnapshot: false, state: emptyOnline }) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, connectionState: 'online', readonlySnapshot: false, state: recoveredBareOnline }) }] };
    }
    if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, repos: [{ nameWithOwner: 'acme/new-repo', description: 'New', updatedAt: '' }] }) }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };

  const coldMount = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => coldMount.unmount());

  await new Promise((r) => origSetTimeout(r, 40));
  coldMount.settle();
  const coldText = coldMount.textOf();
  assert.match(coldText, /Control 离线，暂无可用本地缓存/);
  assert.equal(/为当前对话关联 GitHub 仓库/.test(coldText), false, 'Cold offline start must NOT render ConnectRepoView');
  assert.equal(/选择协作模式/.test(coldText), false, 'Cold offline start must NOT render ModeSetupView');
  assert.equal(
    toolCalls.filter((c) => c.name === 'ui_action' && c.args?.action === 'ui_list_github_repos').length,
    0,
    'Cold offline start must NOT auto-query ui_list_github_repos'
  );
  assert.equal(
    coldMount.findAll((n) => n.tag === 'button' && /重试/.test(coldMount.textOf(n))).length,
    1,
    'Cold offline start must render only one retry button'
  );
  assert.equal(
    coldMount.findAll((n) => n.tag === 'button' && /连接诊断/.test(coldMount.textOf(n))).length,
    1,
    'Cold offline start must render only one diagnostics button'
  );
  const activeBackoffTimers = timeouts.filter((x) => !x.cleared && x.ms === 10_000);
  assert.equal(activeBackoffTimers.length, 1, 'Cold offline start must schedule 10s ui_check_health recovery probe');

  // 2. Center recovers via backoff ui_check_health -> immediately pulls scoped state and enters TeamOffice.
  healthCenterOnline = true;
  await activeBackoffTimers[0].fn();
  await new Promise((r) => origSetTimeout(r, 40));
  coldMount.settle();
  assert.ok(
    toolCalls.some((c) => c.name === 'ui_action' && c.args?.action === 'ui_check_health'),
    'Recovery probe must call ui_check_health'
  );
  assert.ok(
    toolCalls.some((c) => c.name === 'ui_get_state' && c.args?.scopeKey === SCOPE_A),
    'Recovery from bare directory must immediately follow up with ui_get_state({ scopeKey })'
  );
  assert.match(coldMount.textOf(), /Control/, 'Recovered workspace must enter TeamOffice');
  assert.equal(/为当前对话关联 GitHub 仓库/.test(coldMount.textOf()), false);

  // 3. Cached offline snapshot preserves TeamOffice (readonly) + ControlStatusBanner actions, even if unscoped offline check arrives.
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(cachedOfflineA) }],
  });
  coldMount.settle();
  assert.match(coldMount.textOf(), /Control/);
  assert.match(coldMount.textOf(), /只读快照/);
  assert.equal(/暂无可用本地缓存/.test(coldMount.textOf()), false);
  assert.equal(
    coldMount.findAll((n) => n.tag === 'button' && /重试/.test(coldMount.textOf(n))).length,
    1
  );
  // Unscoped offline health snapshot without scope must NOT clobber cached TeamOffice for activeScopeKey.
  const unscopedOffline = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      offlineReason: 'CONTROL_UNREACHABLE',
      lastSyncedAt: Date.now(),
      directory: twoRepoDirectory,
      scope: null,
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-cold-302',
  });
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(unscopedOffline) }],
  });
  coldMount.settle();
  assert.match(coldMount.textOf(), /Control/, 'Unscoped offline snapshot must preserve cached TeamOffice');
  assert.equal(/暂无可用本地缓存/.test(coldMount.textOf()), false);

  // 4. Cross-scope stale snapshot boundary: active workspace is A, returned non-null scope belongs to B, A has no snapshot yet.
  const crossScopeBProjection = buildClientUiState({
    clientState: {
      connectionState: 'online',
      readonlySnapshot: false,
      centerNodeId: 'node:center-302',
      controlEpoch: 2,
      lastSyncedAt: Date.now(),
      activeScopeKey: SCOPE_B,
      directory: twoRepoDirectory,
      workspaceContext: { scopeKey: SCOPE_A, repo: 'acme/alpha', localPath: '/tmp/alpha' },
      scope: {
        scopeKey: SCOPE_B,
        subscriptions: [
          {
            id: 'sub:beta:ctrl',
            scopeKey: SCOPE_B,
            repo: 'acme/beta',
            unit: 'Control',
            role: 'control',
            enabled: true,
            routeMode: 'active-pane',
            conversationId: 'conv-other',
            poolMembers: [],
          },
        ],
        tasks: [],
        occupancies: [],
      },
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-cold-302',
  });
  assert.equal(ui.hasMatchingWorkspaceScope(crossScopeBProjection, SCOPE_A, 'acme/alpha'), false);
  assert.equal(ui.hasMatchingWorkspaceScope(crossScopeBProjection, SCOPE_B, 'acme/beta'), true);

  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(crossScopeBProjection) }],
  });
  coldMount.settle();
  const crossOnlineText = coldMount.textOf();
  assert.match(crossOnlineText, /正在同步\s+acme\/alpha\s+工作区状态/, 'Cross-scope B projection while viewing A must show A Skeleton');
  assert.equal(/为\s+acme\/alpha\s+选择协作模式/.test(crossOnlineText), false, 'Cross-scope B projection must NEVER flash ModeSetupView for A');
  assert.equal(/极简模式/.test(crossOnlineText), false);

  const crossScopeBOffline = {
    ...crossScopeBProjection,
    connectionState: 'control_offline',
    readonlySnapshot: true,
    controlOnline: false,
  };
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(crossScopeBOffline) }],
  });
  coldMount.settle();
  assert.match(coldMount.textOf(), /Control 离线，暂无可用本地缓存/);
  assert.equal(/为\s+acme\/alpha\s+选择协作模式/.test(coldMount.textOf()), false);

  // Confirm contrast: matching empty scope for A DOES show ModeSetupView for A.
  const confirmedEmptyA = buildClientUiState({
    clientState: {
      connectionState: 'online',
      readonlySnapshot: false,
      centerNodeId: 'node:center-302',
      controlEpoch: 2,
      lastSyncedAt: Date.now(),
      activeScopeKey: SCOPE_A,
      directory: twoRepoDirectory,
      workspaceContext: { scopeKey: SCOPE_A, repo: 'acme/alpha', localPath: '/tmp/alpha' },
      scope: { scopeKey: SCOPE_A, subscriptions: [], tasks: [], occupancies: [] },
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-cold-302',
  });
  assert.equal(ui.hasMatchingWorkspaceScope(confirmedEmptyA, SCOPE_A, 'acme/alpha'), true);
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(confirmedEmptyA) }],
  });
  coldMount.settle();
  assert.match(coldMount.textOf(), /为\s+acme\/alpha\s+选择协作模式/);

  // 5. Online first-time repo association (empty directory, online, identified session) -> renders ConnectRepoView and queries ui_list_github_repos.
  healthReturnsEmptyCenter = true;
  const emptyOnlineState = {
    ...emptyDirColdOffline,
    connectionState: 'online',
    readonlySnapshot: false,
    controlOnline: true,
    lastSyncedAt: Date.now(),
  };
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    toolCalls.push({ name, args });
    if (name === 'ui_get_state') {
      return { content: [{ type: 'text', text: JSON.stringify(emptyOnlineState) }] };
    }
    if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, repos: [{ nameWithOwner: 'acme/new-repo', description: 'New', updatedAt: '' }] }) }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };
  const emptyMount2 = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => emptyMount2.unmount());
  await new Promise((r) => origSetTimeout(r, 40));
  emptyMount2.settle();
  await new Promise((r) => origSetTimeout(r, 40));
  emptyMount2.settle();
  assert.match(emptyMount2.textOf(), /为当前对话关联 GitHub 仓库/);
  assert.match(emptyMount2.textOf(), /acme\/new-repo/);

  // 6. Session isolation preserved: unidentified session with empty repos stays on SessionGateView.
  ui.__mockAppControl.hostContext = { theme: 'dark' };
  const unidentifiedOffline = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      offlineReason: 'CONTROL_UNREACHABLE',
      lastSyncedAt: 0,
      directory: { repos: [] },
      scope: null,
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: '',
  });
  ui.__mockAppControl.toolHandler = async ({ name }) => {
    if (name === 'ui_get_state') {
      return { content: [{ type: 'text', text: JSON.stringify(unidentifiedOffline) }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };
  const gateMount = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => gateMount.unmount());
  await new Promise((r) => origSetTimeout(r, 40));
  gateMount.settle();
  assert.match(gateMount.textOf(), /未关联当前对话/);
  assert.equal(/为当前对话关联 GitHub 仓库/.test(gateMount.textOf()), false);
  assert.equal(/Control 离线，暂无可用本地缓存/.test(gateMount.textOf()), false);
});

test('issue #302 round-2: initial scoped fetch deduplicates concurrent polling, advances epoch on fromPoll, and discards out-of-order stale empty/null responses frame-by-frame', async (t) => {
  const ui = await bundleFullAppAndBoundary(t);
  const codexAdapter = getHostAdapter('codex');
  const SCOPE_A = 'github.com|default|acme/alpha';
  const baseCfg = {
    controlClient: { discoveryMode: 'manual', manualUrl: 'https://127.0.0.1:49443', expectedPubKeyFp: 'a'.repeat(64) },
    controlServer: { enabled: false },
  };
  const dirA = {
    directoryHash: 'dir-302-r2',
    configuredScopeKeys: [SCOPE_A],
    repos: [{ id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true }],
    dispatchEnabled: false,
    pollIntervalSec: 60,
    channelPollIntervalSec: 3,
    githubAccounts: [],
    channelAccounts: [],
    sidecar: { running: true, status: 'ok', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false },
    auth: { ok: true, login: 'codex-bot', error: '' },
  };

  const bareOnline = buildClientUiState({
    clientState: {
      connectionState: 'online',
      readonlySnapshot: false,
      centerNodeId: 'node:center-302',
      controlEpoch: 2,
      lastSyncedAt: Date.now(),
      directory: dirA,
      scope: null,
      workspaceContext: { scopeKey: SCOPE_A, repo: 'acme/alpha', localPath: '/tmp/alpha' },
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-r2-302',
  });

  const confirmedEmptyA = buildClientUiState({
    clientState: {
      connectionState: 'online',
      readonlySnapshot: false,
      centerNodeId: 'node:center-302',
      controlEpoch: 2,
      lastSyncedAt: Date.now(),
      activeScopeKey: SCOPE_A,
      directory: dirA,
      workspaceContext: { scopeKey: SCOPE_A, repo: 'acme/alpha', localPath: '/tmp/alpha' },
      scope: { scopeKey: SCOPE_A, subscriptions: [], tasks: [], occupancies: [] },
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-r2-302',
  });

  const readyWorkstationA = buildClientUiState({
    clientState: {
      connectionState: 'online',
      readonlySnapshot: false,
      centerNodeId: 'node:center-302',
      controlEpoch: 2,
      lastSyncedAt: Date.now(),
      activeScopeKey: SCOPE_A,
      directory: dirA,
      workspaceContext: { scopeKey: SCOPE_A, repo: 'acme/alpha', localPath: '/tmp/alpha' },
      scope: {
        scopeKey: SCOPE_A,
        subscriptions: [
          {
            id: 'sub:alpha:ctrl',
            scopeKey: SCOPE_A,
            repo: 'acme/alpha',
            unit: 'Control',
            role: 'control',
            enabled: true,
            routeMode: 'active-pane',
            conversationId: 'conv-r2-302',
            poolMembers: [],
          },
        ],
        tasks: [],
        occupancies: [],
      },
    },
    cfg: baseCfg,
    hostAdapter: codexAdapter,
    currentConversationId: 'conv-r2-302',
  });

  // Intercept 4s intervals so background ticks only run when explicitly triggered.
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

  // 1. Single-flight initial scoped request + out-of-order stale empty scope discarded after newer workstation arrives.
  const scopedResolvers1 = [];
  const stateRequests1 = [];
  ui.__mockAppControl.hostContext = { conversationId: 'conv-r2-302', theme: 'dark' };
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') {
      stateRequests1.push(args || {});
      if (!args?.scopeKey) {
        return { content: [{ type: 'text', text: JSON.stringify(bareOnline) }] };
      }
      return await new Promise((resolve) => {
        scopedResolvers1.push((payload) =>
          resolve({ content: [{ type: 'text', text: JSON.stringify(payload) }] })
        );
      });
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };

  const mount1 = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => mount1.unmount());

  await new Promise((r) => setTimeout(r, 25));
  mount1.settle();
  await new Promise((r) => setTimeout(r, 25));
  mount1.settle();

  // Frame 1: bareOnline settled, follow-up pending -> Skeleton only, and strictly ONE scoped request in flight (no duplicate pollOnce).
  assert.equal(
    stateRequests1.filter((a) => a.scopeKey === SCOPE_A).length,
    1,
    'Initial bare-directory load must issue strictly 1 scoped ui_get_state request (no concurrent pollOnce duplicate)'
  );
  assert.match(mount1.textOf(), /正在同步\s+acme\/alpha\s+工作区状态/);
  assert.equal(/选择协作模式/.test(mount1.textOf()), false);

  // Frame 2: newer workstation state arrives out-of-order while the older scoped follow-up is still pending.
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(readyWorkstationA) }],
  });
  mount1.settle();
  assert.match(mount1.textOf(), /Control/);
  assert.equal(/正在同步\s+acme\/alpha\s+工作区状态/.test(mount1.textOf()), false);
  assert.equal(/选择协作模式/.test(mount1.textOf()), false);

  // Frame 3: suspended older scoped follow-up now resolves with stale confirmedEmptyA -> MUST be discarded, never flashing ModeSetupView.
  assert.equal(scopedResolvers1.length, 1);
  scopedResolvers1[0](confirmedEmptyA);
  await new Promise((r) => setTimeout(r, 25));
  mount1.settle();
  assert.match(mount1.textOf(), /Control/, 'Stale confirmedEmptyA response must not overwrite workstation');
  assert.equal(/选择协作模式/.test(mount1.textOf()), false, 'Stale confirmedEmptyA must NEVER flash ModeSetupView');
  assert.equal(/极简模式/.test(mount1.textOf()), false);
  mount1.unmount();

  // 2. Out-of-order stale scope=null response arriving after newer workstation must NOT regress workstation back to Skeleton.
  const scopedResolvers2 = [];
  const stateRequests2 = [];
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') {
      stateRequests2.push(args || {});
      if (!args?.scopeKey) {
        return { content: [{ type: 'text', text: JSON.stringify(bareOnline) }] };
      }
      return await new Promise((resolve) => {
        scopedResolvers2.push((payload) =>
          resolve({ content: [{ type: 'text', text: JSON.stringify(payload) }] })
        );
      });
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };

  const mount2 = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => mount2.unmount());

  await new Promise((r) => setTimeout(r, 25));
  mount2.settle();
  assert.equal(stateRequests2.filter((a) => a.scopeKey === SCOPE_A).length, 1);
  assert.match(mount2.textOf(), /正在同步\s+acme\/alpha\s+工作区状态/);

  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify(readyWorkstationA) }],
  });
  mount2.settle();
  assert.match(mount2.textOf(), /Control/);

  // Delayed follow-up returns stale scope=null -> must be discarded, keeping TeamOffice intact.
  scopedResolvers2[0](bareOnline);
  await new Promise((r) => setTimeout(r, 25));
  mount2.settle();
  assert.match(mount2.textOf(), /Control/, 'Stale scope=null response must not overwrite workstation');
  assert.equal(/正在同步\s+acme\/alpha\s+工作区状态/.test(mount2.textOf()), false, 'Stale scope=null must NOT regress to Skeleton');
  assert.equal(/选择协作模式/.test(mount2.textOf()), false);
  mount2.unmount();

  // 3. Direct hook test: applyNextState({ fromPoll: true }) MUST advance stateEpochRef so an older in-flight refreshState / follow-up cannot overwrite with stale empty/null.
  let sessionHook = null;
  let refreshCallCount = 0;
  const refreshResolvers = [];
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') {
      refreshCallCount += 1;
      if (refreshCallCount === 1) {
        return { content: [{ type: 'text', text: JSON.stringify(bareOnline) }] };
      }
      if (refreshCallCount === 2) {
        return { content: [{ type: 'text', text: JSON.stringify(readyWorkstationA) }] };
      }
      return await new Promise((resolve) => {
        refreshResolvers.push((payload) =>
          resolve({ content: [{ type: 'text', text: JSON.stringify(payload) }] })
        );
      });
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };
  const hookMount = ui.__mount(
    () => {
      sessionHook = ui.useMcpSession({ onInitialFocus: () => false, toast: () => {} });
      return ui.createElement('div', null, sessionHook.state ? 'ready' : 'init');
    },
    {}
  );
  t.after(() => hookMount.unmount());
  await new Promise((r) => setTimeout(r, 25));
  hookMount.settle();
  assert.equal(sessionHook.state?.config?.subscriptions?.length, 1);

  // Start an older refreshState() while a newer fromPoll state is about to arrive.
  const pendingRefresh1 = sessionHook.refreshState({ scopeKey: SCOPE_A });
  const epochBeforePoll = sessionHook.stateEpochRef.current;
  sessionHook.applyNextState(readyWorkstationA, { fromPoll: true });
  assert.ok(
    sessionHook.stateEpochRef.current > epochBeforePoll,
    'applyNextState({ fromPoll: true }) must advance stateEpochRef to reject older in-flight responses'
  );
  assert.equal(refreshResolvers.length, 1);
  refreshResolvers[0](confirmedEmptyA);
  await pendingRefresh1;
  hookMount.settle();
  assert.equal(
    sessionHook.state?.config?.subscriptions?.length,
    1,
    'Older refreshState resolving with stale empty scope after fromPoll commit must be discarded'
  );

  // Repeat with stale scope=null resolving after a newer fromPoll commit.
  const pendingRefresh2 = sessionHook.refreshState({ scopeKey: SCOPE_A });
  sessionHook.applyNextState(readyWorkstationA, { fromPoll: true });
  assert.equal(refreshResolvers.length, 2);
  refreshResolvers[1](bareOnline);
  await pendingRefresh2;
  hookMount.settle();
  assert.equal(sessionHook.state?.scope?.scopeKey, SCOPE_A);
  assert.equal(
    sessionHook.state?.config?.subscriptions?.length,
    1,
    'Older refreshState resolving with stale scope=null after fromPoll commit must be discarded'
  );
  hookMount.unmount();

  // 4. Positive case preserved: normal confirmed empty repo (scope !== null, subscriptions: []) transitions Skeleton -> ModeSetupView cleanly.
  const stateRequests4 = [];
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') {
      stateRequests4.push(args || {});
      return {
        content: [
          { type: 'text', text: JSON.stringify(args?.scopeKey ? confirmedEmptyA : bareOnline) },
        ],
      };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };
  const emptyConfirmedMount = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => emptyConfirmedMount.unmount());
  await new Promise((r) => setTimeout(r, 25));
  emptyConfirmedMount.settle();
  assert.equal(stateRequests4.filter((a) => a.scopeKey === SCOPE_A).length, 1);
  assert.match(emptyConfirmedMount.textOf(), /为\s+acme\/alpha\s+选择协作模式/);
  assert.match(emptyConfirmedMount.textOf(), /极简模式/);
});

test('Issue #324 App integration: PEER_REVOKED thin_client_offline renders revoked placeholder without 重试连接 and opens connection diagnostics tab', async (t) => {
  const ui = await bundleFullAppAndBoundary(t);
  const codexAdapter = getHostAdapter('codex');

  const revokedOfflineState = {
    controlMode: 'thin-client',
    connectionState: 'control_offline',
    readonlySnapshot: true,
    controlOnline: false,
    offlineReason: 'PEER_REVOKED',
    lastSyncedAt: Date.now() - 60_000,
    hostInfo: { id: 'codex', label: 'Codex' },
    workspaceContext: { repo: 'acme/app', scopeKey: 'github.com|default|acme/app', localPath: '/tmp/app' },
    activeScopeKey: 'github.com|default|acme/app',
    sessionRepo: 'acme/app',
    sessionScopeKey: 'github.com|default|acme/app',
    currentConversationId: 'conv-324-revoked',
    conversationTitles: { 'conv-324-revoked': 'Revoked Client' },
    scope: null,
    config: {
      repos: [{ repo: 'acme/app', scopeKey: 'github.com|default|acme/app', gitHost: 'github.com', accountId: 'default', localPath: '/tmp/app' }],
      subscriptions: [],
      dispatchEnabled: false,
      channelAccounts: [],
      controlClient: { discoveryMode: 'manual', manualUrl: 'https://192.168.1.5:49889', expectedPubKeyFp: 'a1b2c3d4'.repeat(8), registryUrl: '' },
    },
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
    identityMismatches: {},
    pendingRebinds: [],
    channelCursors: [],
    channelRuntimeStatus: {},
  };

  ui.__mockAppControl.hostContext = { conversationId: 'conv-324-revoked', theme: 'dark' };
  ui.__mockAppControl.hostCapabilities = codexAdapter.capabilities;
  ui.__mockAppControl.toolHandler = async ({ name }) => {
    if (name === 'ui_get_state') {
      return { content: [{ type: 'text', text: JSON.stringify(revokedOfflineState) }] };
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

  await new Promise((r) => setTimeout(r, 40));
  appMount.settle();

  const revokedText = appMount.textOf();
  assert.match(revokedText, /当前设备已被原 Control 撤销或移除/);
  assert.match(revokedText, /PEER_REVOKED/);
  assert.equal(/Control 离线，暂无可用本地缓存/.test(revokedText), false);
  assert.equal(
    appMount.findAll((n) => n.tag === 'button' && /重试/.test(appMount.textOf(n))).length,
    0,
    'PEER_REVOKED thin_client_offline must render zero retry buttons across banner and placeholder'
  );
  const diagButtons = appMount.findAll((n) => n.tag === 'button' && /前往连接诊断/.test(appMount.textOf(n)));
  assert.equal(diagButtons.length, 1, 'PEER_REVOKED thin_client_offline must render exactly one 前往连接诊断 button');

  // Clicking 前往连接诊断 opens SettingsDialog directly on the connection tab with recovery actions enabled
  appMount.clickElement(diagButtons[0]);
  appMount.settle();
  const dialogText = appMount.textOf();
  assert.match(dialogText, /一键配对并接入/);
  assert.match(dialogText, /断开并返回单机/);

  // Switching to ordinary offline restores Control 离线，暂无可用本地缓存 + 重试连接 + 连接诊断
  ui.__mockAppControl.latestApp.ontoolresult({
    content: [{ type: 'text', text: JSON.stringify({ ...revokedOfflineState, offlineReason: 'CONTROL_UNREACHABLE' }) }],
  });
  appMount.settle();
  const ordinaryText = appMount.textOf();
  assert.match(ordinaryText, /Control 离线，暂无可用本地缓存/);
  assert.match(ordinaryText, /重试连接/);
  assert.equal(
    appMount.findAll((n) => n.tag === 'button' && /前往连接诊断/.test(appMount.textOf(n))).length,
    0
  );
});

test('Issue #347: control-client-state and buildClientUiState propagate normalized ephemeralSessionCleanup without stale local fallback', () => {
  const initDir = createInitialDirectoryState();
  assert.equal(initDir.ephemeralSessionCleanup, DEFAULT_EPHEMERAL_SESSION_CLEANUP);

  const bareDir = extractDirectoryPayload(
    {
      directoryHash: 'hash-dir-1',
      configuredScopeKeys: ['github.com|default|acme/alpha'],
      repos: [{ id: 'r1', scopeKey: 'github.com|default|acme/alpha', repo: 'acme/alpha', enabled: true }],
      dispatchEnabled: true,
      pollIntervalSec: 30,
      channelPollIntervalSec: 3,
      ephemeralSessionCleanup: ' DELETE ',
      channelAccounts: [],
      githubAccounts: [],
    },
    initDir,
    { isBare: true }
  );
  assert.equal(bareDir.ephemeralSessionCleanup, 'delete');

  // Scoped payload with changed hash must preserve previous bare ephemeralSessionCleanup until bare refresh completes
  const scopedMismatch = extractDirectoryPayload(
    {
      directoryHash: 'hash-dir-2',
      ephemeralSessionCleanup: 'keep',
      configuredScopeKeys: ['github.com|default|acme/alpha'],
      repos: [{ id: 'r1', scopeKey: 'github.com|default|acme/alpha', repo: 'acme/alpha', enabled: true }],
    },
    bareDir,
    { isBare: false }
  );
  assert.equal(scopedMismatch.ephemeralSessionCleanup, 'delete');

  const pubDir = buildPublicDirectory(bareDir);
  assert.equal(pubDir.ephemeralSessionCleanup, 'delete');

  const snapshot = buildClientSnapshotState({
    state: createInitialClientState('node:0123456789abcdef'),
    directory: bareDir,
    scope: { scopeKey: 'github.com|default|acme/alpha', subscriptions: [] },
    activeScopeKey: 'github.com|default|acme/alpha',
    localNodeId: 'node:fedcba9876543210',
  });
  assert.equal(snapshot.directory.ephemeralSessionCleanup, 'delete');
  assert.equal(snapshot.config.ephemeralSessionCleanup, 'delete');

  const uiState = buildClientUiState({
    clientState: { ...snapshot, connectionState: 'online' },
    cfg: { ephemeralSessionCleanup: 'keep', controlClient: { manualUrl: 'https://127.0.0.1:9999' } },
    hostAdapter: getHostAdapter('codex'),
  });
  assert.equal(uiState.config.ephemeralSessionCleanup, 'delete', 'must project authoritative Center policy and ignore stale local cfg');

  // Cold offline state without Center snapshot must default rather than leaking local cfg
  const coldUi = buildClientUiState({
    clientState: { connectionState: 'control_offline' },
    cfg: { ephemeralSessionCleanup: 'delete', controlClient: { manualUrl: 'https://127.0.0.1:9999' } },
    hostAdapter: getHostAdapter('codex'),
  });
  assert.equal(coldUi.config.ephemeralSessionCleanup, DEFAULT_EPHEMERAL_SESSION_CLEANUP);
});

test('Issue #376: buildClientUiState projects 5 remote Center guard fields without redundant keys, stale resurrection, or secret leaks', () => {
  const adapter = getHostAdapter('codex');
  const cfg = { controlClient: { manualUrl: 'https://127.0.0.1:9999' } };
  const syntheticToken = 'ghp_' + 'Z'.repeat(38);
  const syntheticPem = '-----BEGIN PRIVATE KEY-----\nMIIFakeKeyMaterialForRedLightTestOnly\n-----END PRIVATE KEY-----';
  const fakePosixPath = path.join('/Users', 'fake-dev', 'secret-dir', 'node.key');

  // 1. Cold offline defaults (lastSyncedAt === 0 / missing guard fields)
  const cold = buildClientUiState({
    clientState: { connectionState: 'control_offline', lastSyncedAt: 0 },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(cold.clusterRole, 'center');
  assert.equal(cold.maxKnownEpoch, 0);
  assert.equal(cold.fencedReason, '');
  assert.equal(cold.conflict, null);
  assert.equal(cold.fencedAt, null);
  assert.equal('remoteCenterFenced' in cold, false, 'must not introduce redundant remoteCenterFenced field');
  assert.equal('guardSource' in cold, false, 'must not introduce redundant guardSource field');

  // 2. Projects fenced_standby / split_brain_conflict with defensive sanitization and no fabricated detectedAt
  const fenced = buildClientUiState({
    clientState: {
      connectionState: 'online',
      lastSyncedAt: 1798626000000,
      controlEpoch: 5,
      clusterRole: 'fenced_standby',
      maxKnownEpoch: 8,
      fencedReason: `HIGHER_EPOCH ${syntheticToken} ${fakePosixPath}`,
      conflict: {
        reason: `HIGHER_EPOCH ${syntheticPem}`,
        source: `beacon ${fakePosixPath}`,
        localEpoch: 5,
        remoteEpoch: 8,
        extraLeak: 'DROP_ME',
      },
      fencedAt: 1798626000000,
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(fenced.clusterRole, 'fenced_standby');
  assert.equal(fenced.maxKnownEpoch, 8);
  assert.equal(fenced.fencedAt, 1798626000000);
  assert.equal(fenced.fencedReason.includes(syntheticToken), false);
  assert.equal(fenced.fencedReason.includes(fakePosixPath), false);
  assert.equal(fenced.conflict?.detectedAt, undefined, 'must not fabricate detectedAt when omitted');
  assert.equal(fenced.conflict?.extraLeak, undefined);
  assert.equal(fenced.conflict?.reason?.includes('BEGIN PRIVATE KEY'), false);
  assert.equal(fenced.conflict?.source?.includes(fakePosixPath), false);

  // 3. Explicit '' / null on clientState MUST NOT fall back to stale snapshot values
  const explicitCleared = buildClientUiState({
    clientState: {
      connectionState: 'online',
      controlEpoch: 5,
      clusterRole: 'split_brain_conflict',
      maxKnownEpoch: 5,
      fencedReason: '',
      conflict: null,
      fencedAt: null,
      snapshot: {
        clusterRole: 'fenced_standby',
        maxKnownEpoch: 9,
        fencedReason: 'HIGHER_EPOCH',
        conflict: { reason: 'HIGHER_EPOCH', localEpoch: 5, remoteEpoch: 9 },
        fencedAt: 1798626000000,
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(explicitCleared.clusterRole, 'split_brain_conflict');
  assert.equal(explicitCleared.maxKnownEpoch, 5);
  assert.equal(explicitCleared.fencedReason, '');
  assert.equal(explicitCleared.conflict, null);
  assert.equal(explicitCleared.fencedAt, null);

  // 4. Resolved clusterRole === 'center' MUST force fencedReason='', conflict=null, fencedAt=null
  const recovered = buildClientUiState({
    clientState: {
      connectionState: 'online',
      controlEpoch: 6,
      clusterRole: 'center',
      maxKnownEpoch: 6,
      fencedReason: 'STALE_REASON',
      conflict: { reason: 'STALE_CONFLICT', remoteEpoch: 9 },
      fencedAt: 1798626000000,
      snapshot: {
        clusterRole: 'fenced_standby',
        maxKnownEpoch: 9,
        fencedReason: 'HIGHER_EPOCH',
        conflict: { reason: 'HIGHER_EPOCH' },
        fencedAt: 1798626000000,
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(recovered.clusterRole, 'center');
  assert.equal(recovered.maxKnownEpoch, 6);
  assert.equal(recovered.fencedReason, '');
  assert.equal(recovered.conflict, null);
  assert.equal(recovered.fencedAt, null);

  // 5. Invalid conflict ({}, [], string, null) and invalid fencedAt (0, negative, NaN, Infinity, string) normalize to null
  for (const badConflict of [{}, [], 'bad', null]) {
    const out = buildClientUiState({
      clientState: { connectionState: 'online', controlEpoch: 5, clusterRole: 'fenced_standby', conflict: badConflict },
      cfg,
      hostAdapter: adapter,
    });
    assert.equal(out.conflict, null, `expected null conflict for ${JSON.stringify(badConflict)}`);
  }
  for (const badTs of [0, -1, NaN, Infinity, '1798626000000', null]) {
    const out = buildClientUiState({
      clientState: { connectionState: 'online', controlEpoch: 5, clusterRole: 'fenced_standby', fencedAt: badTs },
      cfg,
      hostAdapter: adapter,
    });
    assert.equal(out.fencedAt, null, `expected null fencedAt for ${String(badTs)}`);
  }
});

test('Issue #440: buildClientUiState passes through ephemeralSpecialists and ephemeralReceipts with pickArray priority, safe [] fallback, redaction boundary, offline snapshot, and multi-scope isolation', () => {
  const adapter = getHostAdapter('codex');
  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';
  const SCOPE_C = 'github.com|default|acme/gamma';
  const cfg = {
    controlClient: {
      discoveryMode: 'lan',
      manualUrl: 'https://127.0.0.1:49443',
      expectedPubKeyFp: 'a'.repeat(64),
      registryUrl: '',
    },
    controlServer: { enabled: false, host: '127.0.0.1', port: 0, displayName: '' },
  };

  // Produce realistic sanitized projections through projectEphemeralSpecialists (verifying secret stripping)
  const kvStore = {
    ephemeral_specialist_rounds: {
      [`${SCOPE_A}#101`]: {
        scopeKey: SCOPE_A,
        issueNumber: 101,
        subscriptionId: 'sub:alpha:challenger',
        round: 1,
        maxRounds: 2,
        headSha: 'abc1234',
        status: 'in_flight',
        sessionId: 'conv-secret-specialist-alpha-101',
        createdAtMs: 1798700000000,
        deadlineMs: 1798799999000,
      },
    },
    ephemeral_specialist_receipts: [
      {
        scopeKey: SCOPE_A,
        repo: 'acme/alpha',
        issueNumber: 100,
        subscriptionId: 'sub:alpha:challenger',
        unit: 'Challenger',
        verdict: 'challenge',
        round: 1,
        maxRounds: 2,
        headSha: 'def5678',
        cleanupStatus: 'archived',
        status: 'completed',
        summary: 'Found edge-case failure in conv-secret-specialist-alpha-101',
        conversationId: 'conv-secret-specialist-alpha-101',
        sessionId: 'sess-secret-alpha-100',
        createdAtMs: 1798699000000,
      },
      {
        scopeKey: SCOPE_B,
        repo: 'acme/beta',
        issueNumber: 202,
        subscriptionId: 'sub:beta:challenger',
        unit: 'Challenger',
        verdict: 'pass',
        round: 1,
        maxRounds: 2,
        headSha: '999aaaa',
        cleanupStatus: 'archived',
        status: 'completed',
        summary: 'All checks passed for beta',
        createdAtMs: 1798699500000,
      },
    ],
    ephemeral_specialist_sessions: {
      'conv-secret-specialist-alpha-101': { scopeKey: SCOPE_A },
    },
  };
  const fakeDb = { getKv: (key, def) => (key in kvStore ? kvStore[key] : def) };
  const centerCfg = {
    repos: [
      { scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
      { scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true },
    ],
    subscriptions: [
      {
        id: 'sub:alpha:challenger',
        scopeKey: SCOPE_A,
        repo: 'acme/alpha',
        unit: 'Challenger',
        name: 'Challenger',
        enabled: true,
        lifecycle: 'ephemeral',
        routeMode: 'ephemeral',
        hostId: 'codex',
        model: 'gpt-5',
        specialist: { enabled: true, maxRounds: 2, timeoutSec: 120 },
      },
    ],
  };

  const projectedScopeA = projectEphemeralSpecialists(
    { scopeKey: SCOPE_A, subscriptions: centerCfg.subscriptions, agentStates: { [SCOPE_A]: [] } },
    { db: fakeDb, cfg: centerCfg, scopeKey: SCOPE_A, centerHostId: 'antigravity', nowMs: 1798700010000 }
  );
  const projectedScopeB = projectEphemeralSpecialists(
    { scopeKey: SCOPE_B, subscriptions: [], agentStates: { [SCOPE_B]: [] } },
    { db: fakeDb, cfg: centerCfg, scopeKey: SCOPE_B, centerHostId: 'antigravity', nowMs: 1798700010000 }
  );

  // 1. AC-1: Online scope passthrough via extractScopePayload -> buildClientSnapshotState -> buildClientUiState
  const extractedA = extractScopePayload({ scope: projectedScopeA }, SCOPE_A);
  const clientSnapA = buildClientSnapshotState({
    state: { ...createInitialClientState('node:center'), connectionState: 'online', readonlySnapshot: false, lastSyncedAt: 1798700010000 },
    directory: { ...createInitialDirectoryState(), configuredScopeKeys: [SCOPE_A, SCOPE_B], repos: centerCfg.repos },
    scope: extractedA,
    activeScopeKey: SCOPE_A,
  });
  const onlineUiA = buildClientUiState({
    clientState: {
      ...clientSnapA,
      ephemeralSpecialists: [{ subscriptionId: 'shadow-cs', scopeKey: SCOPE_A }],
      ephemeralReceipts: [{ issueNumber: 999, scopeKey: SCOPE_A }],
      snapshot: {
        ephemeralSpecialists: [{ subscriptionId: 'shadow-snapshot', scopeKey: SCOPE_A }],
        ephemeralReceipts: [{ issueNumber: 888, scopeKey: SCOPE_A }],
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(onlineUiA.ephemeralSpecialists.length, 1);
  assert.equal(onlineUiA.ephemeralSpecialists[0].subscriptionId, 'sub:alpha:challenger');
  assert.equal(onlineUiA.ephemeralSpecialists[0].activeGuest?.issueNumber, 101);
  assert.equal(onlineUiA.ephemeralSpecialists[0].activeGuest?.status, 'in_flight');
  assert.equal(onlineUiA.ephemeralReceipts.length, 1);
  assert.equal(onlineUiA.ephemeralReceipts[0].issueNumber, 100);
  assert.equal(onlineUiA.ephemeralReceipts[0].verdict, 'challenge');

  // AC-3: Verify sensitive keys are never present or restored on ephemeralSpecialists / ephemeralReceipts
  const forbiddenKeys = new Set(['conversationId', 'sessionId', 'token', 'targetConversationId', 'convId']);
  const assertNoForbiddenKeys = (node, label) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => assertNoForbiddenKeys(item, `${label}[${idx}]`));
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      assert.equal(forbiddenKeys.has(k), false, `${label} must not expose sensitive key "${k}"`);
      assertNoForbiddenKeys(v, `${label}.${k}`);
    }
  };
  assertNoForbiddenKeys(onlineUiA.ephemeralSpecialists, 'onlineUiA.ephemeralSpecialists');
  assertNoForbiddenKeys(onlineUiA.ephemeralReceipts, 'onlineUiA.ephemeralReceipts');
  assert.equal(
    onlineUiA.ephemeralReceipts[0].summary.includes('conv-secret-specialist-alpha-101'),
    false,
    'Sanitized receipt summary must remain redacted'
  );

  // Verify pickArray priority order: scope -> cs -> snapshot -> []
  const fromCsOnly = buildClientUiState({
    clientState: {
      connectionState: 'online',
      scope: { scopeKey: SCOPE_A },
      ephemeralSpecialists: [{ subscriptionId: 'from-cs', scopeKey: SCOPE_A }],
      ephemeralReceipts: [{ issueNumber: 2, scopeKey: SCOPE_A }],
      snapshot: {
        ephemeralSpecialists: [{ subscriptionId: 'from-snapshot', scopeKey: SCOPE_A }],
        ephemeralReceipts: [{ issueNumber: 3, scopeKey: SCOPE_A }],
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(fromCsOnly.ephemeralSpecialists[0]?.subscriptionId, 'from-cs');
  assert.equal(fromCsOnly.ephemeralReceipts[0]?.issueNumber, 2);

  const fromSnapshotOnly = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      scope: null,
      snapshot: {
        ephemeralSpecialists: [{ subscriptionId: 'from-snapshot-offline', scopeKey: SCOPE_A }],
        ephemeralReceipts: [{ issueNumber: 3, scopeKey: SCOPE_A }],
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(fromSnapshotOnly.ephemeralSpecialists.length, 1);
  assert.equal(fromSnapshotOnly.ephemeralSpecialists[0]?.subscriptionId, 'from-snapshot-offline');
  assert.equal(fromSnapshotOnly.ephemeralReceipts.length, 1);
  assert.equal(fromSnapshotOnly.ephemeralReceipts[0]?.issueNumber, 3);

  // 2. AC-2: Missing / undefined / non-array values safely fall back to []
  const coldEmpty = buildClientUiState({ cfg, hostAdapter: adapter });
  assert.deepEqual(coldEmpty.ephemeralSpecialists, []);
  assert.deepEqual(coldEmpty.ephemeralReceipts, []);

  for (const invalidVal of [undefined, null, 'bad', 42, false, { items: [] }]) {
    const fallbackOut = buildClientUiState({
      clientState: {
        connectionState: 'online',
        scope: { scopeKey: SCOPE_A, ephemeralSpecialists: invalidVal, ephemeralReceipts: invalidVal },
        ephemeralSpecialists: invalidVal,
        ephemeralReceipts: invalidVal,
        snapshot: { ephemeralSpecialists: invalidVal, ephemeralReceipts: invalidVal },
      },
      cfg,
      hostAdapter: adapter,
    });
    assert.deepEqual(fallbackOut.ephemeralSpecialists, [], `non-array ${String(invalidVal)} must fall back to []`);
    assert.deepEqual(fallbackOut.ephemeralReceipts, [], `non-array ${String(invalidVal)} must fall back to []`);
  }

  // 3. AC-4: Offline cached scope fallback & multi-scope switch isolation (no cross-repo leak)
  const offlineCachedA = buildClientUiState({
    clientState: {
      ...clientSnapA,
      connectionState: 'control_offline',
      readonlySnapshot: true,
      offlineReason: 'CONTROL_UNREACHABLE',
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(offlineCachedA.ephemeralSpecialists.length, 1);
  assert.equal(offlineCachedA.ephemeralSpecialists[0].scopeKey, SCOPE_A);
  assert.equal(offlineCachedA.ephemeralReceipts.length, 1);
  assert.equal(offlineCachedA.ephemeralReceipts[0].scopeKey, SCOPE_A);

  const extractedB = extractScopePayload({ scope: projectedScopeB }, SCOPE_B);
  const clientSnapB = buildClientSnapshotState({
    state: { ...createInitialClientState('node:center'), connectionState: 'online', readonlySnapshot: false, lastSyncedAt: 1798700020000 },
    directory: { ...createInitialDirectoryState(), configuredScopeKeys: [SCOPE_A, SCOPE_B], repos: centerCfg.repos },
    scope: extractedB,
    activeScopeKey: SCOPE_B,
  });
  const onlineUiB = buildClientUiState({ clientState: clientSnapB, cfg, hostAdapter: adapter });
  assert.equal(onlineUiB.activeScopeKey, SCOPE_B);
  assert.equal(onlineUiB.ephemeralSpecialists.length, 1);
  assert.equal(onlineUiB.ephemeralSpecialists[0].scopeKey, SCOPE_B);
  assert.equal(onlineUiB.ephemeralSpecialists[0].isTemplate, true);
  assert.equal(onlineUiB.ephemeralSpecialists.some((s) => s.scopeKey === SCOPE_A), false);
  assert.equal(onlineUiB.ephemeralReceipts.length, 1);
  assert.equal(onlineUiB.ephemeralReceipts[0].scopeKey, SCOPE_B);
  assert.equal(onlineUiB.ephemeralReceipts[0].issueNumber, 202);
  assert.equal(onlineUiB.ephemeralReceipts.some((r) => r.scopeKey === SCOPE_A), false);

  const unreadyScopeC = buildClientUiState({
    clientState: buildClientSnapshotState({
      state: { ...createInitialClientState('node:center'), connectionState: 'online', readonlySnapshot: false },
      directory: { ...createInitialDirectoryState(), configuredScopeKeys: [SCOPE_A, SCOPE_B, SCOPE_C], repos: centerCfg.repos },
      scope: null,
      activeScopeKey: SCOPE_C,
    }),
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(unreadyScopeC.activeScopeKey, SCOPE_C);
  assert.deepEqual(unreadyScopeC.ephemeralSpecialists, []);
  assert.deepEqual(unreadyScopeC.ephemeralReceipts, []);
});

test('Issue #440: buildClientUiState enforces scope isolation, account/missing-key disambiguation, explicit empty array priority, and projection whitelist across all sources', (t) => {
  const adapter = getHostAdapter('codex');
  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_A_ALT = 'github.com|ghacct:work|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';
  const cfg = {
    controlClient: {
      discoveryMode: 'lan',
      manualUrl: 'https://127.0.0.1:49443',
      expectedPubKeyFp: 'a'.repeat(64),
      registryUrl: '',
    },
    controlServer: { enabled: false, host: '127.0.0.1', port: 0, displayName: '' },
  };

  // Real temp SQLite DB + buildSanitizedScopeProjection for A, B, and same-repo alt account
  const tmpDir = makeTmpDir(t, 'gtd-440-iso-');
  const dbPath = path.join(tmpDir, 'dispatch.db');
  const cfgPath = path.join(tmpDir, 'config.json');
  const centerCfg = {
    repos: [
      { scopeKey: SCOPE_A, gitHost: 'github.com', repo: 'acme/alpha', enabled: true },
      { scopeKey: SCOPE_A_ALT, gitHost: 'github.com', accountId: 'ghacct:work', githubAccountId: 'ghacct:work', repo: 'acme/alpha', enabled: true },
      { scopeKey: SCOPE_B, gitHost: 'github.com', repo: 'acme/beta', enabled: true },
    ],
    subscriptions: [
      {
        id: 'sub:alpha:challenger',
        scopeKey: SCOPE_A,
        repo: 'acme/alpha',
        unit: 'Challenger',
        name: 'Challenger',
        enabled: true,
        lifecycle: 'ephemeral',
        routeMode: 'ephemeral',
        hostId: 'codex',
        model: 'gpt-5',
        specialist: { cleanupPolicy: 'archive', maxRounds: 2 },
      },
    ],
  };
  fs.writeFileSync(cfgPath, JSON.stringify(centerCfg, null, 2));
  const db = new DispatchDb(dbPath);
  t.after(() => db.close());

  const nowMs = 1798700010000;
  db.setKv('ephemeral_specialist_rounds', {
    [`${SCOPE_A}#101`]: {
      scopeKey: SCOPE_A,
      issueNumber: 101,
      subscriptionId: 'sub:alpha:challenger',
      round: 1,
      maxRounds: 2,
      headSha: 'abc1234',
      status: 'in_flight',
      sessionId: 'conv-secret-db-alpha-101',
      createdAtMs: nowMs - 10000,
      deadlineMs: nowMs + 900000,
    },
  });
  db.setKv('ephemeral_specialist_receipts', [
    {
      scopeKey: SCOPE_A,
      repo: 'acme/alpha',
      issueNumber: 100,
      subscriptionId: 'sub:alpha:challenger',
      unit: 'Challenger',
      verdict: 'challenge',
      round: 1,
      maxRounds: 2,
      headSha: 'def5678',
      cleanupStatus: 'archived',
      status: 'completed',
      summary: 'A normal receipt',
      createdAtMs: nowMs - 20000,
    },
    {
      // Missing scopeKey but explicit repo: 'acme/alpha' (must NEVER leak to B or alt account)
      scopeKey: '',
      repo: 'acme/alpha',
      issueNumber: 105,
      subscriptionId: 'sub:alpha:challenger',
      unit: 'Challenger',
      verdict: 'challenge',
      round: 1,
      maxRounds: 2,
      headSha: 'aaa1111',
      cleanupStatus: 'archived',
      status: 'completed',
      summary: 'Legacy missing scopeKey receipt for alpha',
      createdAtMs: nowMs - 15000,
    },
    {
      scopeKey: SCOPE_B,
      repo: 'acme/beta',
      issueNumber: 202,
      subscriptionId: 'sub:beta:challenger',
      unit: 'Challenger',
      verdict: 'pass',
      round: 1,
      maxRounds: 2,
      headSha: '999aaaa',
      cleanupStatus: 'archived',
      status: 'completed',
      summary: 'B normal receipt',
      createdAtMs: nowMs - 5000,
    },
  ]);

  const projA = buildSanitizedScopeProjection(db, cfgPath, SCOPE_A, nowMs, { rawCfg: centerCfg, centerHostId: 'antigravity' });
  const projB = buildSanitizedScopeProjection(db, cfgPath, SCOPE_B, nowMs, { rawCfg: centerCfg, centerHostId: 'antigravity' });
  const projAlt = buildSanitizedScopeProjection(db, cfgPath, SCOPE_A_ALT, nowMs, { rawCfg: centerCfg, centerHostId: 'antigravity' });

  const extractedA = extractScopePayload({ scope: projA }, SCOPE_A);
  const clientSnapA = buildClientSnapshotState({
    state: { ...createInitialClientState('node:center'), connectionState: 'online', readonlySnapshot: false, lastSyncedAt: nowMs },
    directory: { ...createInitialDirectoryState(), configuredScopeKeys: [SCOPE_A, SCOPE_A_ALT, SCOPE_B], repos: centerCfg.repos },
    scope: extractedA,
    activeScopeKey: SCOPE_A,
  });

  // 1. Offline B selected, scope: null, snapshot holds A's scopeKey & A's arrays -> must NOT leak A to B
  const offlineBWithSnapA = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      offlineReason: 'CONTROL_UNREACHABLE',
      activeScopeKey: SCOPE_B,
      scope: null,
      snapshot: {
        ...clientSnapA,
        ephemeralSpecialists: projA.ephemeralSpecialists,
        ephemeralReceipts: projA.ephemeralReceipts,
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(offlineBWithSnapA.activeScopeKey, SCOPE_B);
  assert.deepEqual(offlineBWithSnapA.ephemeralSpecialists, []);
  assert.deepEqual(offlineBWithSnapA.ephemeralReceipts, []);

  // 2. Same repo, different account (SCOPE_A_ALT) selected, snapshot holds SCOPE_A -> must NOT leak A
  const offlineAltWithSnapA = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      activeScopeKey: SCOPE_A_ALT,
      scope: null,
      snapshot: {
        ...clientSnapA,
        ephemeralSpecialists: projA.ephemeralSpecialists,
        ephemeralReceipts: projA.ephemeralReceipts,
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(offlineAltWithSnapA.activeScopeKey, SCOPE_A_ALT);
  assert.deepEqual(offlineAltWithSnapA.ephemeralSpecialists, []);
  assert.deepEqual(offlineAltWithSnapA.ephemeralReceipts, []);

  // 3. Online B where scope omits the two fields while cs top-level still holds A's arrays -> must NOT leak A
  const onlineBOmittedWithStaleCs = buildClientUiState({
    clientState: {
      connectionState: 'online',
      activeScopeKey: SCOPE_B,
      scope: { scopeKey: SCOPE_B, subscriptions: [] },
      ephemeralSpecialists: projA.ephemeralSpecialists,
      ephemeralReceipts: projA.ephemeralReceipts,
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.deepEqual(onlineBOmittedWithStaleCs.ephemeralSpecialists, []);
  assert.deepEqual(onlineBOmittedWithStaleCs.ephemeralReceipts, []);

  // 4. Mixed array in B's scope containing both B and A items -> only B survives
  const mixedScopeB = buildClientUiState({
    clientState: {
      connectionState: 'online',
      activeScopeKey: SCOPE_B,
      scope: {
        scopeKey: SCOPE_B,
        ephemeralSpecialists: [...projB.ephemeralSpecialists, ...projA.ephemeralSpecialists],
        ephemeralReceipts: [
          ...projB.ephemeralReceipts.filter((r) => r.scopeKey === SCOPE_B),
          ...projA.ephemeralReceipts,
        ],
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(mixedScopeB.ephemeralSpecialists.length, 1);
  assert.equal(mixedScopeB.ephemeralSpecialists[0].scopeKey, SCOPE_B);
  assert.equal(mixedScopeB.ephemeralReceipts.length, 1);
  assert.equal(mixedScopeB.ephemeralReceipts[0].scopeKey, SCOPE_B);
  assert.equal(mixedScopeB.ephemeralReceipts[0].issueNumber, 202);

  // 5. Real Center projection for B when DB has missing-scopeKey receipt with repo=A -> B must NOT receive A's receipt
  const extractedBFromDb = extractScopePayload({ scope: projB }, SCOPE_B);
  const clientSnapBFromDb = buildClientSnapshotState({
    state: { ...createInitialClientState('node:center'), connectionState: 'online', readonlySnapshot: false, lastSyncedAt: nowMs },
    directory: { ...createInitialDirectoryState(), configuredScopeKeys: [SCOPE_A, SCOPE_A_ALT, SCOPE_B], repos: centerCfg.repos },
    scope: extractedBFromDb,
    activeScopeKey: SCOPE_B,
  });
  const uiBFromDb = buildClientUiState({ clientState: clientSnapBFromDb, cfg, hostAdapter: adapter });
  assert.equal(uiBFromDb.ephemeralReceipts.length, 1);
  assert.equal(uiBFromDb.ephemeralReceipts[0].issueNumber, 202);
  assert.equal(uiBFromDb.ephemeralReceipts.some((r) => r.issueNumber === 105), false);

  // Same missing-scopeKey receipt with repo=A must also be rejected for SCOPE_A_ALT (account mismatch) and ambiguous multi-account SCOPE_A
  const uiAltFromDb = buildClientUiState({
    clientState: buildClientSnapshotState({
      state: { ...createInitialClientState('node:center'), connectionState: 'online', readonlySnapshot: false, lastSyncedAt: nowMs },
      directory: { ...createInitialDirectoryState(), configuredScopeKeys: [SCOPE_A, SCOPE_A_ALT, SCOPE_B], repos: centerCfg.repos },
      scope: extractScopePayload({ scope: projAlt }, SCOPE_A_ALT),
      activeScopeKey: SCOPE_A_ALT,
    }),
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(uiAltFromDb.ephemeralReceipts.some((r) => r.issueNumber === 105), false);

  const uiAWithAmbiguousRepo = buildClientUiState({ clientState: clientSnapA, cfg, hostAdapter: adapter });
  assert.equal(uiAWithAmbiguousRepo.ephemeralReceipts.some((r) => r.issueNumber === 105), false);

  // Unambiguous single-repo default scope preserves legacy receipt missing scopeKey when repo matches
  const unambiguousSingleRepoUi = buildClientUiState({
    clientState: {
      connectionState: 'online',
      activeScopeKey: SCOPE_A,
      directory: { repos: [{ scopeKey: SCOPE_A, repo: 'acme/alpha' }] },
      scope: {
        scopeKey: SCOPE_A,
        ephemeralReceipts: [{ scopeKey: '', repo: 'acme/alpha', issueNumber: 106, summary: 'legacy single-repo receipt' }],
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(unambiguousSingleRepoUi.ephemeralReceipts.length, 1);
  assert.equal(unambiguousSingleRepoUi.ephemeralReceipts[0].issueNumber, 106);

  // Missing both scopeKey and repo -> rejected
  const unattributedOut = buildClientUiState({
    clientState: {
      connectionState: 'online',
      activeScopeKey: SCOPE_A,
      scope: {
        scopeKey: SCOPE_A,
        ephemeralSpecialists: [{ subscriptionId: 'sub:missing-keys' }],
        ephemeralReceipts: [{ issueNumber: 555, summary: 'no scopeKey or repo' }],
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.deepEqual(unattributedOut.ephemeralSpecialists, []);
  assert.deepEqual(unattributedOut.ephemeralReceipts, []);

  // 6. Conflicting cs.activeScopeKey (B) vs stale scope.scopeKey (A) -> must NOT leak A's arrays
  const conflictScopeOut = buildClientUiState({
    clientState: {
      connectionState: 'online',
      activeScopeKey: SCOPE_B,
      scope: {
        scopeKey: SCOPE_A,
        ephemeralSpecialists: projA.ephemeralSpecialists,
        ephemeralReceipts: projA.ephemeralReceipts,
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.deepEqual(conflictScopeOut.ephemeralSpecialists, []);
  assert.deepEqual(conflictScopeOut.ephemeralReceipts, []);

  // 7. Explicit empty arrays on matching scope must block fallback to cs and snapshot
  const explicitEmptyBlocksFallback = buildClientUiState({
    clientState: {
      connectionState: 'online',
      activeScopeKey: SCOPE_B,
      scope: {
        scopeKey: SCOPE_B,
        ephemeralSpecialists: [],
        ephemeralReceipts: [],
      },
      ephemeralSpecialists: projB.ephemeralSpecialists,
      ephemeralReceipts: projB.ephemeralReceipts.filter((r) => r.scopeKey === SCOPE_B),
      snapshot: {
        scopeKey: SCOPE_B,
        ephemeralSpecialists: projB.ephemeralSpecialists,
        ephemeralReceipts: projB.ephemeralReceipts.filter((r) => r.scopeKey === SCOPE_B),
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.deepEqual(explicitEmptyBlocksFallback.ephemeralSpecialists, []);
  assert.deepEqual(explicitEmptyBlocksFallback.ephemeralReceipts, []);

  // Foreign-only array on matching scope also blocks fallback to snapshot
  const foreignOnlyOnScopeBlocksFallback = buildClientUiState({
    clientState: {
      connectionState: 'online',
      activeScopeKey: SCOPE_B,
      scope: {
        scopeKey: SCOPE_B,
        ephemeralSpecialists: projA.ephemeralSpecialists,
        ephemeralReceipts: projA.ephemeralReceipts,
      },
      snapshot: {
        scopeKey: SCOPE_B,
        ephemeralSpecialists: projB.ephemeralSpecialists,
        ephemeralReceipts: projB.ephemeralReceipts.filter((r) => r.scopeKey === SCOPE_B),
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.deepEqual(foreignOnlyOnScopeBlocksFallback.ephemeralSpecialists, []);
  assert.deepEqual(foreignOnlyOnScopeBlocksFallback.ephemeralReceipts, []);

  // 8. AC-3: Whitelist projection & secret stripping across scope, cs, and snapshot (including nested objects)
  const forbiddenKeys = new Set([
    'conversationId',
    'sessionId',
    'token',
    'privatePath',
    'targetConversationId',
    'convId',
  ]);
  const assertNoForbiddenKeysDeep = (node, label) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((entry, idx) => assertNoForbiddenKeysDeep(entry, `${label}[${idx}]`));
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      assert.equal(forbiddenKeys.has(k), false, `${label} must strip key "${k}"`);
      assertNoForbiddenKeysDeep(v, `${label}.${k}`);
    }
  };

  const dirtySpecialist = {
    ...projA.ephemeralSpecialists[0],
    token: 'tok-leak-top',
    privatePath: '/Users/dev/secret-top',
    specialist: {
      ...projA.ephemeralSpecialists[0].specialist,
      token: 'tok-leak-spec',
    },
    heterogeneityWarning: {
      sameHostModel: true,
      matchedUnit: 'Worker-A',
      hostId: 'codex',
      model: 'gpt-5',
      message: 'Warn with tok-leak-hw and /Users/dev/secret-hw',
      token: 'tok-leak-hw',
      privatePath: '/Users/dev/secret-hw',
    },
    activeGuest: {
      ...projA.ephemeralSpecialists[0].activeGuest,
      sessionId: 'sess-guest-secret-999',
      conversationId: 'conv-guest-secret-999',
      token: 'tok-guest-secret',
    },
  };
  const dirtyReceipt = {
    scopeKey: SCOPE_A,
    repo: 'acme/alpha',
    issueNumber: 109,
    subscriptionId: 'sub:alpha:challenger',
    unit: 'Challenger',
    verdict: 'challenge',
    round: 1,
    maxRounds: 2,
    headSha: 'abc9999',
    cleanupStatus: 'archived',
    status: 'completed',
    errorCode: '',
    summary: 'Saw conv-receipt-secret-109 and tok-receipt-secret at /Users/dev/secret-receipt and /Users/other/inline-path',
    conversationId: 'conv-receipt-secret-109',
    sessionId: 'sess-receipt-secret-109',
    token: 'tok-receipt-secret',
    privatePath: '/Users/dev/secret-receipt',
    heterogeneityWarning: {
      sameHostModel: false,
      matchedUnit: '',
      hostId: 'codex',
      model: 'gpt-5',
      message: 'Nested hw',
      sessionId: 'sess-hw-secret',
    },
    createdAtMs: nowMs,
  };

  for (const [sourceLabel, makeClientState] of [
    [
      'scope',
      () => ({
        connectionState: 'online',
        activeScopeKey: SCOPE_A,
        scope: { scopeKey: SCOPE_A, ephemeralSpecialists: [dirtySpecialist], ephemeralReceipts: [dirtyReceipt] },
      }),
    ],
    [
      'cs',
      () => ({
        connectionState: 'online',
        activeScopeKey: SCOPE_A,
        scope: { scopeKey: SCOPE_A },
        ephemeralSpecialists: [dirtySpecialist],
        ephemeralReceipts: [dirtyReceipt],
      }),
    ],
    [
      'snapshot',
      () => ({
        connectionState: 'control_offline',
        readonlySnapshot: true,
        activeScopeKey: SCOPE_A,
        scope: null,
        snapshot: { scopeKey: SCOPE_A, ephemeralSpecialists: [dirtySpecialist], ephemeralReceipts: [dirtyReceipt] },
      }),
    ],
  ]) {
    const out = buildClientUiState({ clientState: makeClientState(), cfg, hostAdapter: adapter });
    assert.equal(out.ephemeralSpecialists.length, 1, `${sourceLabel}: expected 1 specialist`);
    assert.equal(out.ephemeralReceipts.length, 1, `${sourceLabel}: expected 1 receipt`);
    assertNoForbiddenKeysDeep(out.ephemeralSpecialists, `${sourceLabel}.ephemeralSpecialists`);
    assertNoForbiddenKeysDeep(out.ephemeralReceipts, `${sourceLabel}.ephemeralReceipts`);
    assert.equal(out.ephemeralSpecialists[0].activeGuest?.issueNumber, 101);
    assert.equal(out.ephemeralSpecialists[0].activeGuest?.status, 'in_flight');
    assert.equal(out.ephemeralSpecialists[0].heterogeneityWarning?.message.includes('tok-leak-hw'), false);
    assert.equal(out.ephemeralSpecialists[0].heterogeneityWarning?.message.includes('/Users/dev/secret-hw'), false);
    assert.equal(out.ephemeralReceipts[0].summary.includes('conv-receipt-secret-109'), false);
    assert.equal(out.ephemeralReceipts[0].summary.includes('tok-receipt-secret'), false);
    assert.equal(out.ephemeralReceipts[0].summary.includes('/Users/dev/secret-receipt'), false);
    assert.equal(out.ephemeralReceipts[0].summary.includes('/Users/other/inline-path'), false);
    assert.equal(out.ephemeralReceipts[0].issueNumber, 109);
    assert.equal(out.ephemeralReceipts[0].verdict, 'challenge');
  }

  // 9. Judge Round 2 AC-4 regressions:
  // 9a. Selected B (or alt account) vs stale scope=A when cs or snapshot provides B's fallback arrays
  const receiptsBOnly = projB.ephemeralReceipts.filter((r) => r.scopeKey === SCOPE_B);
  const altSpecialists = projAlt.ephemeralSpecialists;
  const altReceipts = [
    {
      scopeKey: SCOPE_A_ALT,
      repo: 'acme/alpha',
      issueNumber: 112,
      subscriptionId: 'sub:alpha-alt:challenger',
      unit: 'Challenger',
      verdict: 'pass',
      round: 1,
      maxRounds: 2,
      headSha: 'alt1122',
      cleanupStatus: 'archived',
      status: 'completed',
      summary: 'Alt account receipt',
      createdAtMs: nowMs,
    },
  ];

  for (const [label, selectedScope, selectedSpecs, selectedReceipts] of [
    ['cross-repo B vs stale scope A', SCOPE_B, projB.ephemeralSpecialists, receiptsBOnly],
    ['same-repo alt account vs stale scope A', SCOPE_A_ALT, altSpecialists, altReceipts],
  ]) {
    const withCsFallback = buildClientUiState({
      clientState: {
        connectionState: 'online',
        activeScopeKey: selectedScope,
        scope: { scopeKey: SCOPE_A },
        ephemeralSpecialists: selectedSpecs,
        ephemeralReceipts: selectedReceipts,
      },
      cfg,
      hostAdapter: adapter,
    });
    assert.equal(withCsFallback.activeScopeKey, SCOPE_A, `${label} (cs): preserves existing activeScopeKey ownership`);
    assert.equal(withCsFallback.scopeKey, SCOPE_A);
    assert.equal(withCsFallback.scope?.scopeKey, SCOPE_A);
    assert.deepEqual(withCsFallback.ephemeralSpecialists, [], `${label} (cs): must fail closed on scope conflict`);
    assert.deepEqual(withCsFallback.ephemeralReceipts, [], `${label} (cs): must fail closed on scope conflict`);

    const withSnapshotFallback = buildClientUiState({
      clientState: {
        connectionState: 'online',
        activeScopeKey: selectedScope,
        scope: { scopeKey: SCOPE_A },
        snapshot: {
          scopeKey: selectedScope,
          ephemeralSpecialists: selectedSpecs,
          ephemeralReceipts: selectedReceipts,
        },
      },
      cfg,
      hostAdapter: adapter,
    });
    assert.equal(withSnapshotFallback.activeScopeKey, SCOPE_A, `${label} (snapshot): preserves existing activeScopeKey ownership`);
    assert.deepEqual(withSnapshotFallback.ephemeralSpecialists, [], `${label} (snapshot): must fail closed on scope conflict`);
    assert.deepEqual(withSnapshotFallback.ephemeralReceipts, [], `${label} (snapshot): must fail closed on scope conflict`);
  }

  // Internal cs.activeScopeKey vs cs.scopeKey conflict also fails closed
  const internalCsConflict = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      activeScopeKey: SCOPE_B,
      scopeKey: SCOPE_A,
      scope: null,
      ephemeralSpecialists: projB.ephemeralSpecialists,
      ephemeralReceipts: receiptsBOnly,
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.deepEqual(internalCsConflict.ephemeralSpecialists, []);
  assert.deepEqual(internalCsConflict.ephemeralReceipts, []);

  // 9b. Explicitly cleared cs.activeScopeKey / cs.scopeKey must NOT resurrect stale scope A records
  for (const [clearLabel, clearedPatch] of [
    ['empty strings', { activeScopeKey: '', scopeKey: '' }],
    ['empty activeScopeKey only', { activeScopeKey: '' }],
    ['null values', { activeScopeKey: null, scopeKey: null }],
  ]) {
    const clearedOut = buildClientUiState({
      clientState: {
        connectionState: 'online',
        ...clearedPatch,
        scope: {
          scopeKey: SCOPE_A,
          ephemeralSpecialists: projA.ephemeralSpecialists,
          ephemeralReceipts: projA.ephemeralReceipts.filter((r) => r.scopeKey === SCOPE_A),
        },
        snapshot: {
          scopeKey: SCOPE_A,
          ephemeralSpecialists: projA.ephemeralSpecialists,
          ephemeralReceipts: projA.ephemeralReceipts.filter((r) => r.scopeKey === SCOPE_A),
        },
      },
      cfg,
      hostAdapter: adapter,
    });
    assert.deepEqual(clearedOut.ephemeralSpecialists, [], `${clearLabel}: must not return stale A specialists`);
    assert.deepEqual(clearedOut.ephemeralReceipts, [], `${clearLabel}: must not return stale A receipts`);
  }

  // 9c. Unscoped offline snapshot (no top-level scopeKey) with mixed scopes or missing scopeKey fails closed
  const unscopedCrossRepoMixed = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      scope: null,
      snapshot: {
        ephemeralSpecialists: [
          { subscriptionId: 'from-snapshot-a', scopeKey: SCOPE_A },
          { subscriptionId: 'from-snapshot-b', scopeKey: SCOPE_B },
        ],
        ephemeralReceipts: [
          { issueNumber: 3, scopeKey: SCOPE_A },
          { issueNumber: 4, scopeKey: SCOPE_B },
        ],
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(unscopedCrossRepoMixed.activeScopeKey, '');
  assert.deepEqual(unscopedCrossRepoMixed.ephemeralSpecialists, []);
  assert.deepEqual(unscopedCrossRepoMixed.ephemeralReceipts, []);

  const unscopedAltAccountMixed = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      scope: null,
      snapshot: {
        ephemeralSpecialists: [
          { subscriptionId: 'from-snapshot-a', scopeKey: SCOPE_A },
          { subscriptionId: 'from-snapshot-alt', scopeKey: SCOPE_A_ALT },
        ],
        ephemeralReceipts: [
          { issueNumber: 3, scopeKey: SCOPE_A },
          { issueNumber: 5, scopeKey: SCOPE_A_ALT },
        ],
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.equal(unscopedAltAccountMixed.activeScopeKey, '');
  assert.deepEqual(unscopedAltAccountMixed.ephemeralSpecialists, []);
  assert.deepEqual(unscopedAltAccountMixed.ephemeralReceipts, []);

  // Cross-list mismatch on unscoped snapshot (specialists=A, receipts=B) also fails closed
  const unscopedCrossListMismatch = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      scope: null,
      snapshot: {
        ephemeralSpecialists: [{ subscriptionId: 'from-snapshot-a', scopeKey: SCOPE_A }],
        ephemeralReceipts: [{ issueNumber: 4, scopeKey: SCOPE_B }],
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.deepEqual(unscopedCrossListMismatch.ephemeralSpecialists, []);
  assert.deepEqual(unscopedCrossListMismatch.ephemeralReceipts, []);

  // Unscoped snapshot with missing item.scopeKey fails closed
  const unscopedMissingItemScope = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      scope: null,
      snapshot: {
        ephemeralSpecialists: [{ subscriptionId: 'from-snapshot-a', scopeKey: SCOPE_A }],
        ephemeralReceipts: [{ issueNumber: 6, repo: 'acme/alpha' }],
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.deepEqual(unscopedMissingItemScope.ephemeralSpecialists, []);
  assert.deepEqual(unscopedMissingItemScope.ephemeralReceipts, []);

  // Snapshot with conflicting top-level scope headers fails closed
  const snapshotTopConflict = buildClientUiState({
    clientState: {
      connectionState: 'control_offline',
      readonlySnapshot: true,
      scope: null,
      snapshot: {
        activeScopeKey: SCOPE_A,
        scopeKey: SCOPE_B,
        ephemeralSpecialists: [{ subscriptionId: 'from-snapshot-a', scopeKey: SCOPE_A }],
        ephemeralReceipts: [{ issueNumber: 3, scopeKey: SCOPE_A }],
      },
    },
    cfg,
    hostAdapter: adapter,
  });
  assert.deepEqual(snapshotTopConflict.ephemeralSpecialists, []);
  assert.deepEqual(snapshotTopConflict.ephemeralReceipts, []);

  // Positive consistency check: returned records always match out.activeScopeKey when a scope is active
  for (const [targetScope, snapInput] of [
    [SCOPE_A, clientSnapA],
    [SCOPE_B, clientSnapBFromDb],
  ]) {
    const out = buildClientUiState({ clientState: snapInput, cfg, hostAdapter: adapter });
    assert.equal(out.activeScopeKey, targetScope);
    assert.equal(out.scopeKey, targetScope);
    assert.equal(out.scope?.scopeKey, targetScope);
    for (const spec of out.ephemeralSpecialists) {
      assert.equal(spec.scopeKey, out.activeScopeKey);
    }
    for (const rec of out.ephemeralReceipts) {
      assert.equal(rec.scopeKey, out.activeScopeKey);
    }
  }
});
