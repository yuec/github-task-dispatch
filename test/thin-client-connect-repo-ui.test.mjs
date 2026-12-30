import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { createRadixInlineStubPlugin, PROJECT_ROOT } from './helpers/host-target-ui-harness.mjs';

function makeTmpDir(t, prefix = 'gtd-tc-connect-ui-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function toolJson(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj) }] };
}

function makeRepoEntry(repo, opts = {}) {
  const gitHost = opts.gitHost || 'github.com';
  const accountId = opts.accountId || 'default';
  const scopeKey = opts.scopeKey || `${gitHost}|${accountId}|${repo.toLowerCase()}`;
  return {
    id: opts.id || `repo:${scopeKey}`,
    scopeKey,
    gitHost,
    accountId,
    githubAccountId: opts.githubAccountId ?? (accountId === 'default' ? '' : accountId),
    repo,
    alias: opts.alias || '',
    localPath: opts.localPath || '',
    enabled: opts.enabled !== false,
    factoryConfigPath: opts.factoryConfigPath || '',
    allowSelfWakeMarkers: true,
  };
}

function makeThinClientAppState(overrides = {}) {
  const repos = overrides.repos ?? [];
  const subs = overrides.subscriptions ?? [];
  return {
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    controlOnline: true,
    localNodeId: 'node-client',
    centerNodeId: 'node-center',
    controlNodeId: 'node-center',
    centerHostId: 'antigravity',
    lastSyncedAt: Date.now(),
    offlineReason: '',
    currentConversationId: 'conv-tc-1',
    sessionRepo: '',
    sessionScopeKey: '',
    activeScopeKey: '',
    scope: null,
    workspaceContext: null,
    conversationTitles: { 'conv-tc-1': 'Thin Client Test Chat' },
    hostInfo: {
      id: 'codex',
      label: 'Codex',
      capabilities: {
        uiSurface: 'aux-pane',
        sidecarControl: 'external',
        sidecarHost: 'external',
      },
    },
    config: {
      version: 3,
      dispatchEnabled: false,
      pollIntervalSec: 15,
      defaultModel: 'inherit',
      defaultFallbackModels: [],
      notifyDesktop: false,
      defaultOccupancyTtlMin: 45,
      repos,
      subscriptions: subs,
      githubAccounts: [],
      channelAccounts: [],
    },
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
    auth: { ok: true, login: 'center-bot', error: '' },
    githubAccountsAuth: {},
    sidecar: { running: true, status: 'running', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false },
    hostRuntimes: [],
    pendingRebinds: [],
    identityMismatches: {},
    factoryConfigDrift: {},
    channelProviders: [],
    channelCursors: [],
    channelRuntimeStatus: {},
    channelInboxSummary: { pendingCount: 0, waitingTargetCount: 0, failedCount: 0, items: [] },
    taskChannelThreads: [],
    pendingQuickReplyThreads: [],
    ...overrides,
  };
}

async function bundleConnectRepoUiHarness(t) {
  const dir = makeTmpDir(t, 'gtd-tc-connect-bundle-');
  const reactShimPath = path.join(dir, 'react-shim.mjs');
  const jsxPath = path.join(dir, 'jsx-runtime.mjs');
  const extAppsPath = path.join(dir, 'ext-apps.mjs');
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
  constructor(props) { this.props = props || {}; this.state = null; }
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
  return { ...el, props: merged, key: extraProps.key ?? el.key ?? null };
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
  const ownerState = rootState;
  const idx = c.hookIdx++;
  if (idx >= c.hooks.length) c.hooks[idx] = typeof initial === 'function' ? initial() : initial;
  const setState = (updater) => {
    const prev = c.hooks[idx];
    const next = typeof updater === 'function' ? updater(prev) : updater;
    if (!Object.is(prev, next)) {
      c.hooks[idx] = next;
      if (ownerState) ownerState.dirty = true;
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
export const useLayoutEffect = useEffect;
export function useId() {
  const ref = useRef(null);
  if (!ref.current) ref.current = 'id-' + Math.random().toString(36).slice(2, 8);
  return ref.current;
}

export function __mount(Comp, initialProps = {}) {
  const instances = new Map();
  let currentProps = initialProps;
  const state = { dirty: false, pendingEffects: [], duplicateKeys: [] };

  function renderNode(node, pathKey) {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) {
      const seenKeys = new Set();
      for (const child of node) {
        if (isValidElement(child) && child.key !== null && child.key !== undefined) {
          const k = String(child.key);
          if (seenKeys.has(k)) {
            state.duplicateKeys.push({ pathKey, key: k });
          }
          seenKeys.add(k);
        }
      }
      return node.map((child, i) => renderNode(child, pathKey + '.' + i));
    }
    if (!isValidElement(node)) return null;
    if (node.type === Fragment) return renderNode(node.props?.children, pathKey + '.frag');
    if (node.type === '__CONTEXT_PROVIDER__') {
      const { ctx, value, children } = node.props;
      const prevVal = ctx._currentValue;
      ctx._currentValue = value;
      try { return renderNode(children, pathKey + '.ctx'); }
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
        return renderNode(inst.classInst.render(), key + '.c');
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
      return renderNode(rendered, key + '.f');
    }
    const { children, ...restProps } = node.props || {};
    return {
      tag: node.type,
      props: restProps,
      children: renderNode(children, pathKey + '.' + String(node.type)),
    };
  }

  let tree = null;
  function flushEffects() {
    let guard = 0;
    while (state.pendingEffects.length > 0 && guard < 20) {
      guard += 1;
      const batch = state.pendingEffects.splice(0, state.pendingEffects.length);
      for (const rec of batch) {
        if (typeof rec.cleanup === 'function') rec.cleanup();
        const cleanup = rec.effect();
        rec.cleanup = typeof cleanup === 'function' ? cleanup : null;
      }
      if (state.dirty) {
        state.dirty = false;
        state.duplicateKeys = [];
        const prevRoot = rootState;
        rootState = state;
        try { tree = renderNode(createElement(Comp, currentProps), 'root'); }
        finally { rootState = prevRoot; }
      }
    }
  }
  function renderNow() {
    state.dirty = false;
    state.duplicateKeys = [];
    const prevRoot = rootState;
    rootState = state;
    try { tree = renderNode(createElement(Comp, currentProps), 'root'); }
    finally { rootState = prevRoot; }
    flushEffects();
    return tree;
  }
  renderNow();

  function textOf(node = tree) {
    if (node === null || node === undefined) return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    return textOf(node.children);
  }
  function findAll(pred, node = tree, out = []) {
    if (!node || typeof node === 'string' || typeof node === 'number') return out;
    if (Array.isArray(node)) { for (const c of node) findAll(pred, c, out); return out; }
    if (pred(node)) out.push(node);
    findAll(pred, node.children, out);
    return out;
  }
  return {
    textOf,
    findAll,
    getDuplicateKeys() { return [...state.duplicateKeys]; },
    settle() {
      renderNow();
      let guard = 0;
      while ((state.dirty || state.pendingEffects.length > 0) && guard < 20) {
        guard += 1;
        renderNow();
      }
      return tree;
    },
    update(nextProps) { currentProps = nextProps; return renderNow(); },
    clickElement(el) {
      el?.props?.onClick?.({ stopPropagation() {}, preventDefault() {}, currentTarget: el, target: el });
      this.settle();
    },
    changeValue(el, value) {
      el?.props?.onChange?.({ target: { value }, currentTarget: { value } });
      this.settle();
    },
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
`,
    'utf8'
  );

  fs.writeFileSync(
    jsxPath,
    `
import { createElement, Fragment } from 'react';
export { Fragment };
export function jsx(type, props, key) {
  return createElement(type, key !== undefined ? { ...(props || {}), key } : (props || {}));
}
export const jsxs = jsx;
export const jsxDEV = jsx;
`,
    'utf8'
  );

  fs.writeFileSync(
    extAppsPath,
    `
export const __mockAppControl = {
  hostContext: { theme: 'light' },
  hostCapabilities: { message: { text: true } },
  toolHandler: async () => ({ content: [{ type: 'text', text: '{}' }] }),
};
export class App {
  constructor() { this.ontoolresult = null; this.onhostcontextchanged = null; }
  async connect() {}
  getHostContext() { return __mockAppControl.hostContext; }
  getHostCapabilities() { return __mockAppControl.hostCapabilities; }
  async callServerTool(req) { return __mockAppControl.toolHandler(req); }
  async sendMessage() { return { isError: false }; }
  async openLink() { return { isError: false }; }
}
export function applyDocumentTheme() {}
export function applyHostFonts() {}
export function applyHostStyleVariables() {}
`,
    'utf8'
  );

  fs.writeFileSync(
    entryPath,
    `
export { __mount, createElement } from 'react';
export { __mockAppControl } from '@modelcontextprotocol/ext-apps';
export { TooltipProvider } from '@/components/ui/tooltip';
export { ToastProvider } from '@/components/ui/toaster';
export { App } from '@/App';
export { ConnectRepoView } from '@/components/ConnectRepoView';
export { useRepoOperations } from '@/hooks/useRepoOperations';
`,
    'utf8'
  );

  const shimPlugin = {
    name: 'tc-connect-react-shim',
    setup(build) {
      build.onResolve({ filter: /^react$/ }, () => ({ path: 'react-shim', namespace: 'tcc-react' }));
      build.onResolve({ filter: /^react\/jsx-runtime$|^react\/jsx-dev-runtime$/ }, () => ({
        path: 'jsx-shim',
        namespace: 'tcc-jsx',
      }));
      build.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({
        path: 'ext-apps-shim',
        namespace: 'tcc-ext-apps',
      }));
      build.onLoad({ filter: /.*/, namespace: 'tcc-react' }, () => ({
        contents: fs.readFileSync(reactShimPath, 'utf8'),
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'tcc-jsx' }, () => ({
        contents: fs.readFileSync(jsxPath, 'utf8'),
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'tcc-ext-apps' }, () => ({
        contents: fs.readFileSync(extAppsPath, 'utf8'),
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

async function waitForAppText(mounted, pattern, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    mounted.settle();
    const txt = mounted.textOf();
    if (typeof pattern === 'string' ? txt.includes(pattern) : pattern.test(txt)) return txt;
    await new Promise((r) => setTimeout(r, 15));
  }
  mounted.settle();
  return mounted.textOf();
}

test('issue #338: useRepoOperations removes CONTROL_WRITE_PENDING fake fallback', async (t) => {
  const ui = await bundleConnectRepoUiHarness(t);

  const alpha = makeRepoEntry('acme/alpha');
  const baseState = makeThinClientAppState({ repos: [alpha] });
  const activeScopeKeyRef = { current: '' };
  const activeRepoRef = { current: '' };
  const stateEpochRef = { current: 0 };
  const dispatchTogglingRef = { current: false };

  let hookVal = null;
  const Harness = (props) => {
    hookVal = ui.useRepoOperations(props);
    return null;
  };
  const mounted = ui.__mount(Harness, {
    state: baseState,
    activeScopeKey: '',
    activeScopeKeyRef,
    activeRepo: '',
    activeRepoRef,
    stateEpochRef,
    dispatchTogglingRef,
    thisWindowConvId: 'conv-tc-1',
    setActiveScopeKey: (sk) => { activeScopeKeyRef.current = sk; },
    setActiveRepo: (repo) => { activeRepoRef.current = repo; },
    setErrorMsg: () => {},
    onResetTransientOnRepoSwitch: () => {},
    beginBusy: () => 1,
    endBusy: () => {},
    callUiTool: async (name) => {
      if (name === 'ui_list_github_repos') {
        return {
          ok: false,
          code: 'CONTROL_WRITE_PENDING',
          errorCode: 'CONTROL_WRITE_PENDING',
          error: 'Center list endpoint unavailable',
        };
      }
      return { ok: true };
    },
    applyNextState: () => {},
    refreshState: async () => null,
    toast: () => {},
  });
  t.after(() => mounted.unmount());

  await hookVal.refreshGithubRepos();
  mounted.settle();
  assert.equal(hookVal.ghRepos.length, 0, 'CONTROL_WRITE_PENDING must NOT fake state.config.repos as ghRepos');
  assert.equal(hookVal.ghReposLoading, false);
  assert.match(hookVal.ghReposError, /Center list endpoint unavailable|CONTROL_WRITE_PENDING/);
});

test('issue #338: useRepoOperations strips localPath on thin-client connect and clears stale connectError synchronously on refresh', async (t) => {
  const ui = await bundleConnectRepoUiHarness(t);

  const alpha = makeRepoEntry('acme/alpha');
  const baseState = makeThinClientAppState({ repos: [alpha] });
  const activeScopeKeyRef = { current: '' };
  const activeRepoRef = { current: '' };
  const stateEpochRef = { current: 0 };
  const dispatchTogglingRef = { current: false };
  const toolCalls = [];
  let pendingListResolver = null;

  let hookVal = null;
  const Harness = (props) => {
    hookVal = ui.useRepoOperations(props);
    return null;
  };
  const mounted = ui.__mount(Harness, {
    state: baseState,
    activeScopeKey: '',
    activeScopeKeyRef,
    activeRepo: '',
    activeRepoRef,
    stateEpochRef,
    dispatchTogglingRef,
    thisWindowConvId: 'conv-tc-1',
    setActiveScopeKey: (sk) => { activeScopeKeyRef.current = sk; },
    setActiveRepo: (repo) => { activeRepoRef.current = repo; },
    setErrorMsg: () => {},
    onResetTransientOnRepoSwitch: () => {},
    beginBusy: () => 1,
    endBusy: () => {},
    callUiTool: async (name, args = {}) => {
      toolCalls.push({ name, args });
      if (name === 'ui_list_github_repos') {
        return await new Promise((_, reject) => {
          pendingListResolver = reject;
        });
      }
      if (name === 'ui_connect_repo') {
        return {
          ok: false,
          code: 'REPO_ACCOUNT_AMBIGUOUS',
          errorCode: 'REPO_ACCOUNT_AMBIGUOUS',
          error: '409 REPO_ACCOUNT_AMBIGUOUS: 同名仓库存在多个账号',
        };
      }
      return { ok: true };
    },
    applyNextState: () => {},
    refreshState: async () => null,
    toast: () => {},
  });
  t.after(() => mounted.unmount());

  await hookVal.handleConnectRepo('acme/ws-repo', '/Users/secret/local-ws-repo');
  mounted.settle();
  const connectCall = toolCalls.find((c) => c.name === 'ui_connect_repo');
  assert.ok(connectCall, 'ui_connect_repo must be called');
  assert.equal(
    Object.hasOwn(connectCall.args, 'localPath'),
    false,
    'Thin Client handleConnectRepo must NOT forward localPath to ui_connect_repo'
  );
  assert.match(hookVal.connectError, /REPO_ACCOUNT_AMBIGUOUS/);

  const refreshPromise = hookVal.refreshGithubRepos();
  mounted.settle();
  assert.equal(hookVal.connectError, '', 'refreshGithubRepos must clear stale connectError synchronously');
  assert.equal(hookVal.ghReposError, '', 'refreshGithubRepos must clear stale ghReposError synchronously');
  assert.ok(pendingListResolver, 'deferred ui_list_github_repos promise must be pending');
  pendingListResolver(new Error('GH_TIMEOUT: Center 列表超时'));
  await refreshPromise;
  mounted.settle();
  assert.equal(hookVal.connectError, '');
  assert.match(hookVal.ghReposError, /GH_TIMEOUT: Center 列表超时/);
});

test('issue #338: useRepoOperations keeps targetScopeKey on empty sessionScopeKey and warns on factoryProbeError', async (t) => {
  const ui = await bundleConnectRepoUiHarness(t);

  const alpha = makeRepoEntry('acme/alpha');
  const baseState = makeThinClientAppState({ repos: [alpha] });
  const activeScopeKeyRef = { current: '' };
  const activeRepoRef = { current: '' };
  const stateEpochRef = { current: 0 };
  const dispatchTogglingRef = { current: false };
  const appliedStates = [];
  const toasts = [];

  let hookVal = null;
  const Harness = (props) => {
    hookVal = ui.useRepoOperations(props);
    return null;
  };
  const mounted = ui.__mount(Harness, {
    state: baseState,
    activeScopeKey: '',
    activeScopeKeyRef,
    activeRepo: '',
    activeRepoRef,
    stateEpochRef,
    dispatchTogglingRef,
    thisWindowConvId: 'conv-tc-1',
    setActiveScopeKey: (sk) => { activeScopeKeyRef.current = sk; },
    setActiveRepo: (repo) => { activeRepoRef.current = repo; },
    setErrorMsg: () => {},
    onResetTransientOnRepoSwitch: () => {},
    beginBusy: () => 1,
    endBusy: () => {},
    callUiTool: async (name) => {
      if (name === 'ui_connect_repo') {
        const newRepo = makeRepoEntry('acme/plain-repo');
        return {
          ok: true,
          connectResult: {
            repo: newRepo,
            factoryProbeError: 'GH_TIMEOUT: factory probe timed out',
          },
          state: makeThinClientAppState({
            repos: [alpha, newRepo],
            sessionScopeKey: '',
            sessionRepo: '',
          }),
        };
      }
      return { ok: true };
    },
    applyNextState: (next) => { appliedStates.push(next); },
    refreshState: async () => null,
    toast: (opts) => { toasts.push(opts); },
  });
  t.after(() => mounted.unmount());

  await hookVal.handleConnectRepo('acme/plain-repo');
  mounted.settle();
  assert.equal(activeScopeKeyRef.current, 'github.com|default|acme/plain-repo');
  assert.equal(appliedStates.length, 1);
  assert.ok(toasts.length >= 1, 'handleConnectRepo must emit toast when factoryProbeError is present');
  const probeToast = toasts.at(-1);
  const probeToastText = typeof probeToast === 'string' ? probeToast : `${probeToast?.title || ''} ${probeToast?.description || ''}`;
  assert.match(probeToastText, /GH_TIMEOUT: factory probe timed out/, 'Toast must surface factoryProbeError reason');
  assert.match(probeToastText, /普通仓库|探测|异常|警告/, 'Toast must clarify fallback to plain repo or probe failure');
  assert.ok(
    probeToast && typeof probeToast === 'object' && ['warning', 'destructive'].includes(probeToast.variant),
    `Toast variant must be warning or destructive on factoryProbeError, got: ${JSON.stringify(probeToast)}`
  );
});

test('issue #338: ConnectRepoView Thin Client separates sections, hides local paths and gh CLI copy, keeps rows clickable while loading, and disables actions when readonly', async (t) => {
  const ui = await bundleConnectRepoUiHarness(t);

  const alpha = makeRepoEntry('acme/alpha');
  const beta = makeRepoEntry('acme/beta', { accountId: 'acct-a', githubAccountId: 'acct-a' });
  const connectCalls = [];
  const linkCalls = [];

  // 2a. Online with configured + available repos + workspaceContext containing localPath
  const mounted = ui.__mount(
    (props) =>
      ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.ConnectRepoView, props)),
    {
      isThinClient: true,
      repos: [alpha, beta],
      workspaceContext: {
        repo: 'acme/ws-only',
        localPath: '/Users/secret/ws-only',
        hasFactoryConfig: false,
        factoryConfigPath: '',
      },
      ghRepos: [
        { nameWithOwner: 'acme/alpha', description: 'Alpha configured', isPrivate: false, updatedAt: '' },
        { nameWithOwner: 'acme/gamma', description: 'Gamma available', isPrivate: true, updatedAt: '' },
      ],
      ghReposLoading: false,
      ghReposError: '',
      errorMsg: '',
      connectingRepo: '',
      readonly: false,
      sessionIsolated: true,
      onRefreshGithubRepos: () => {},
      onConnectRepo: (...args) => connectCalls.push(args),
      onLinkExistingRepo: (...args) => linkCalls.push(args),
    }
  );
  t.after(() => mounted.unmount());

  const fullText = mounted.textOf();
  assert.equal(fullText.includes('切换包含 git remote 的项目目录'), false, 'Thin Client copy must not mention local git remote directory');
  assert.equal(fullText.includes('检查 gh CLI 登录状态'), false, 'Thin Client copy must not mention local gh CLI login');
  assert.equal(fullText.includes('/Users/secret/ws-only'), false, 'Thin Client must NOT display workspaceContext.localPath');
  assert.match(fullText, /已接入 Center/);
  assert.match(fullText, /可接入仓库/);
  assert.match(fullText, /acct-a/, 'Non-default account badge/label must be shown for acme/beta');

  // Clicking 接入 on synthesized workspace row must NOT pass localPath as second argument
  const wsItem = mounted
    .findAll((el) => el.tag === 'div' && mounted.textOf(el).includes('acme/ws-only') && mounted.textOf(el).includes('接入'))
    .at(-1);
  assert.ok(wsItem, 'Workspace row acme/ws-only must render');
  const wsConnectBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '接入',
    wsItem
  )[0];
  assert.ok(wsConnectBtn, 'Workspace row must have 接入 button');
  mounted.clickElement(wsConnectBtn);
  assert.equal(connectCalls.length, 1);
  assert.equal(connectCalls[0][0], 'acme/ws-only');
  assert.equal(Boolean(connectCalls[0][1]), false, 'Thin Client onConnectRepo must NOT receive localPath second arg');

  // 2b. Loading state keeps 已接入 Center and manual owner/name clickable
  connectCalls.length = 0;
  linkCalls.length = 0;
  mounted.update({
    isThinClient: true,
    repos: [alpha],
    workspaceContext: null,
    ghRepos: [],
    ghReposLoading: true,
    ghReposError: '',
    errorMsg: '',
    connectingRepo: '',
    readonly: false,
    sessionIsolated: true,
    onRefreshGithubRepos: () => {},
    onConnectRepo: (...args) => connectCalls.push(args),
    onLinkExistingRepo: (...args) => linkCalls.push(args),
  });
  const loadingText = mounted.textOf();
  assert.match(loadingText, /已接入 Center/, '已接入 Center must remain visible while ghReposLoading=true');
  assert.match(loadingText, /acme\/alpha/, 'Configured repo must remain visible while ghReposLoading=true');
  const alphaLinkBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '关联本对话'
  )[0];
  assert.ok(alphaLinkBtn, '已接入 Center repo must remain clickable while ghReposLoading=true');
  assert.equal(Boolean(alphaLinkBtn.props?.disabled), false);
  mounted.clickElement(alphaLinkBtn);
  assert.deepEqual(linkCalls, [['acme/alpha', alpha.scopeKey]]);

  const searchInput = mounted.findAll((el) => el.tag === 'input')[0];
  assert.ok(searchInput);
  mounted.changeValue(searchInput, 'acme/manual-tc');
  const manualConnectBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('接入 acme/manual-tc')
  )[0];
  assert.ok(manualConnectBtn, 'Manual owner/name must remain clickable while ghReposLoading=true');
  assert.equal(Boolean(manualConnectBtn.props?.disabled), false);
  mounted.clickElement(manualConnectBtn);
  assert.equal(connectCalls.length, 1);
  assert.equal(connectCalls[0][0], 'acme/manual-tc');
  assert.equal(Boolean(connectCalls[0][1]), false);

  // 2c. Empty state keeps 已接入 Center visible and omits gh CLI login hint & duplicate retry button
  mounted.changeValue(searchInput, '');
  mounted.update({
    isThinClient: true,
    repos: [alpha],
    workspaceContext: null,
    ghRepos: [],
    ghReposLoading: false,
    ghReposError: '',
    errorMsg: '',
    connectingRepo: '',
    readonly: false,
    sessionIsolated: true,
    onRefreshGithubRepos: () => {},
    onConnectRepo: (...args) => connectCalls.push(args),
    onLinkExistingRepo: (...args) => linkCalls.push(args),
  });
  const emptyText = mounted.textOf();
  assert.match(emptyText, /为当前对话关联 GitHub 仓库/);
  assert.match(emptyText, /Center/);
  assert.equal(emptyText.includes('切换包含 git remote 的项目目录'), false, 'Thin Client copy must not mention local git remote directory');
  assert.match(emptyText, /已接入 Center/);
  assert.match(emptyText, /acme\/alpha/);
  assert.equal(emptyText.includes('检查 gh CLI 登录状态'), false, 'Thin Client empty state must not mention gh CLI login');
  const retryBtnsEmpty = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('重试')
  );
  assert.equal(retryBtnsEmpty.length, 0, 'Empty state without ghReposError must not render 重试 button');

  // 2d. Readonly mode disables link/connect/refresh buttons
  mounted.update({
    isThinClient: true,
    repos: [alpha],
    workspaceContext: null,
    ghRepos: [{ nameWithOwner: 'acme/gamma', description: 'Gamma', isPrivate: false, updatedAt: '' }],
    ghReposLoading: false,
    ghReposError: '',
    errorMsg: '',
    connectingRepo: '',
    readonly: true,
    sessionIsolated: true,
    onRefreshGithubRepos: () => {},
    onConnectRepo: (...args) => connectCalls.push(args),
    onLinkExistingRepo: (...args) => linkCalls.push(args),
  });
  const actionButtons = mounted.findAll(
    (el) =>
      el.tag === 'button' &&
      (/关联本对话|^接入$|刷新 GitHub 仓库列表/.test(mounted.textOf(el).trim()) ||
        el.props?.['aria-label'] === '刷新 GitHub 仓库列表')
  );
  assert.ok(actionButtons.length >= 3);
  for (const btn of actionButtons) {
    assert.equal(Boolean(btn.props?.disabled), true, `Button must be disabled in readonly mode: ${mounted.textOf(btn) || btn.props?.['aria-label']}`);
  }
});

test('issue #338: ConnectRepoView handles multi-account same-slug repos without React key collisions, wrong dedup, or manualMatched/connectingRepo mixups', async (t) => {
  const ui = await bundleConnectRepoUiHarness(t);

  const fooAcctA = makeRepoEntry('acme/foo', { accountId: 'acct-a', githubAccountId: 'acct-a' });
  const fooAcctB = makeRepoEntry('acme/foo', { accountId: 'acct-b', githubAccountId: 'acct-b' });
  const barDefault = makeRepoEntry('acme/bar');
  const linkCalls = [];
  const connectCalls = [];

  // 3a. Two configured accounts for acme/foo: no duplicate React keys, scoped connectingRepo busy state, no silent match to matchingConfigured[0]
  const mounted = ui.__mount(
    (props) =>
      ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.ConnectRepoView, props)),
    {
      isThinClient: true,
      repos: [fooAcctA, fooAcctB],
      workspaceContext: null,
      ghRepos: [],
      ghReposLoading: false,
      ghReposError: '',
      errorMsg: '',
      connectingRepo: fooAcctA.scopeKey,
      readonly: false,
      sessionIsolated: true,
      onRefreshGithubRepos: () => {},
      onConnectRepo: (...args) => connectCalls.push(args),
      onLinkExistingRepo: (...args) => linkCalls.push(args),
    }
  );
  t.after(() => mounted.unmount());

  assert.deepEqual(mounted.getDuplicateKeys(), [], 'Multi-account same-slug repos must NOT produce duplicate React keys');
  const allTxt = mounted.textOf();
  assert.match(allTxt, /acct-a/);
  assert.match(allTxt, /acct-b/);

  const acctARow = mounted
    .findAll((el) => el.tag === 'div' && mounted.textOf(el).includes('acct-a') && !mounted.textOf(el).includes('acct-b'))
    .find((el) => mounted.findAll((b) => b.tag === 'button', el).length === 1);
  const acctBRow = mounted
    .findAll((el) => el.tag === 'div' && mounted.textOf(el).includes('acct-b') && !mounted.textOf(el).includes('acct-a'))
    .find((el) => mounted.findAll((b) => b.tag === 'button', el).length === 1);
  assert.ok(acctARow, 'acct-a row must render distinctly');
  assert.ok(acctBRow, 'acct-b row must render distinctly');
  assert.match(mounted.textOf(acctARow), /关联中\.\.\./, 'Only acct-a row should show 关联中...');
  assert.match(mounted.textOf(acctBRow), /关联本对话/, 'acct-b row must stay 关联本对话 while acct-a is connecting');

  // Typing ambiguous acme/foo must NOT silently link acct-a (matchingConfigured[0])
  mounted.update({
    isThinClient: true,
    repos: [fooAcctA, fooAcctB],
    workspaceContext: null,
    ghRepos: [],
    ghReposLoading: false,
    ghReposError: '',
    errorMsg: '',
    connectingRepo: '',
    readonly: false,
    sessionIsolated: true,
    onRefreshGithubRepos: () => {},
    onConnectRepo: (...args) => connectCalls.push(args),
    onLinkExistingRepo: (...args) => linkCalls.push(args),
  });
  const searchInput = mounted.findAll((el) => el.tag === 'input')[0];
  mounted.changeValue(searchInput, 'acme/foo');
  const silentManualLinkBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '关联 acme/foo'
  )[0];
  if (silentManualLinkBtn) {
    mounted.clickElement(silentManualLinkBtn);
    assert.equal(
      linkCalls.length,
      0,
      'Typing ambiguous acme/foo must NOT silently link matchingConfigured[0] (acct-a)'
    );
  }

  // 3b. acme/foo configured ONLY under non-default acct-a while ghRepos returns acme/foo (default scope)
  mounted.changeValue(searchInput, '');
  mounted.update({
    isThinClient: true,
    repos: [fooAcctA],
    workspaceContext: null,
    ghRepos: [{ nameWithOwner: 'acme/foo', description: 'Default foo', isPrivate: false, updatedAt: '' }],
    ghReposLoading: false,
    ghReposError: '',
    errorMsg: '',
    connectingRepo: '',
    readonly: false,
    sessionIsolated: true,
    onRefreshGithubRepos: () => {},
    onConnectRepo: (...args) => connectCalls.push(args),
    onLinkExistingRepo: (...args) => linkCalls.push(args),
  });
  const dedupText = mounted.textOf();
  assert.match(dedupText, /已接入 Center/);
  assert.match(dedupText, /可接入仓库/, 'Default acme/foo from ghRepos must NOT be hidden when only acct-a|acme/foo is configured');
  const connectFooBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '接入'
  )[0];
  assert.ok(connectFooBtn, 'Unconfigured default acme/foo from ghRepos must offer 接入 button');
  mounted.clickElement(connectFooBtn);
  assert.equal(connectCalls.length, 1);
  assert.equal(connectCalls[0][0], 'acme/foo');
  assert.equal(Boolean(connectCalls[0][1]), false, 'Thin Client onConnectRepo must NOT receive localPath second arg');

  // 3c. Manual button connectingRepo must match by scopeKey, not bare repo slug
  mounted.update({
    isThinClient: true,
    repos: [barDefault],
    workspaceContext: null,
    ghRepos: [],
    ghReposLoading: false,
    ghReposError: '',
    errorMsg: '',
    connectingRepo: 'github.com|acct-other|acme/bar',
    readonly: false,
    sessionIsolated: true,
    onRefreshGithubRepos: () => {},
    onConnectRepo: (...args) => connectCalls.push(args),
    onLinkExistingRepo: (...args) => linkCalls.push(args),
  });
  mounted.changeValue(searchInput, 'acme/bar');
  const manualBarOtherRow = mounted
    .findAll(
      (el) =>
        el.tag === 'div' &&
        mounted.textOf(el).includes('已接入仓库，关联到当前对话') &&
        mounted.findAll((b) => b.tag === 'button', el).length === 1
    )
    .at(-1);
  const manualBarOtherBtn = manualBarOtherRow
    ? mounted.findAll(
        (el) => el.tag === 'button' && /关联\s+acme\/bar|关联中\.\.\./.test(mounted.textOf(el).trim()),
        manualBarOtherRow
      )[0]
    : null;
  assert.ok(manualBarOtherBtn, 'Default acme/bar manual link button should render');
  assert.equal(
    mounted.textOf(manualBarOtherBtn).includes('关联中...'),
    false,
    'Different scopeKey connectingRepo must NOT mark default acme/bar manual button as 关联中...'
  );

  mounted.update({
    isThinClient: true,
    repos: [barDefault],
    workspaceContext: null,
    ghRepos: [],
    ghReposLoading: false,
    ghReposError: '',
    errorMsg: '',
    connectingRepo: barDefault.scopeKey,
    readonly: false,
    sessionIsolated: true,
    onRefreshGithubRepos: () => {},
    onConnectRepo: (...args) => connectCalls.push(args),
    onLinkExistingRepo: (...args) => linkCalls.push(args),
  });
  const manualBarSameRow = mounted
    .findAll(
      (el) =>
        el.tag === 'div' &&
        mounted.textOf(el).includes('已接入仓库，关联到当前对话') &&
        mounted.findAll((b) => b.tag === 'button', el).length === 1
    )
    .at(-1);
  const manualBarSameBtn = manualBarSameRow
    ? mounted.findAll(
        (el) => el.tag === 'button' && /关联\s+acme\/bar|关联中\.\.\./.test(mounted.textOf(el).trim()),
        manualBarSameRow
      )[0]
    : null;
  assert.ok(manualBarSameBtn);
  assert.equal(
    mounted.textOf(manualBarSameBtn).includes('关联中...'),
    true,
    'Matching scopeKey connectingRepo MUST mark default acme/bar manual button as 关联中...'
  );
});

test('issue #338: ConnectRepoView renders single 重试 button only inside ghReposError Alert and never on connectError Alert or EmptyState', async (t) => {
  const ui = await bundleConnectRepoUiHarness(t);

  const alpha = makeRepoEntry('acme/alpha');
  let refreshCount = 0;

  // 4a. ghReposError only -> Alert with single 重试 button + 已接入 Center fallback
  const mounted = ui.__mount(
    (props) =>
      ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.ConnectRepoView, props)),
    {
      isThinClient: true,
      repos: [alpha],
      workspaceContext: null,
      ghRepos: [],
      ghReposLoading: false,
      ghReposError: 'Center GitHub 鉴权失效',
      errorMsg: '',
      connectingRepo: '',
      readonly: false,
      sessionIsolated: true,
      onRefreshGithubRepos: () => {
        refreshCount += 1;
      },
      onConnectRepo: () => {},
      onLinkExistingRepo: () => {},
    }
  );
  t.after(() => mounted.unmount());

  const alertsA = mounted.findAll((el) => el.props?.role === 'alert');
  assert.equal(alertsA.length, 1, 'Exactly one Alert should render when only ghReposError is set');
  assert.match(mounted.textOf(alertsA[0]), /Center GitHub 鉴权失效/);
  const allRetryBtnsA = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('重试')
  );
  assert.equal(allRetryBtnsA.length, 1, 'Must render exactly ONE 重试 button (no duplicate in EmptyState)');
  const alertRetryBtnsA = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('重试'),
    alertsA[0]
  );
  assert.equal(alertRetryBtnsA.length, 1, 'Single 重试 button must live inside ghReposError Alert');
  mounted.clickElement(alertRetryBtnsA[0]);
  assert.equal(refreshCount, 1);
  assert.match(mounted.textOf(), /已接入 Center/);
  assert.match(mounted.textOf(), /acme\/alpha/);

  // 4b. connectError only -> Alert with zero 重试 buttons
  mounted.update({
    isThinClient: true,
    repos: [alpha],
    workspaceContext: null,
    ghRepos: [],
    ghReposLoading: false,
    ghReposError: '',
    errorMsg: '409 REPO_ACCOUNT_AMBIGUOUS: 账号冲突',
    connectingRepo: '',
    readonly: false,
    sessionIsolated: true,
    onRefreshGithubRepos: () => {
      refreshCount += 1;
    },
    onConnectRepo: () => {},
    onLinkExistingRepo: () => {},
  });
  const alertsB = mounted.findAll((el) => el.props?.role === 'alert');
  assert.equal(alertsB.length, 1);
  assert.match(mounted.textOf(alertsB[0]), /REPO_ACCOUNT_AMBIGUOUS/);
  const allRetryBtnsB = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('重试')
  );
  assert.equal(allRetryBtnsB.length, 0, 'connectError Alert must NOT render list refresh 重试 button');

  // 4c. Both errors present -> separated Alerts, only ghReposError Alert has single 重试 button
  mounted.update({
    isThinClient: true,
    repos: [alpha],
    workspaceContext: null,
    ghRepos: [],
    ghReposLoading: false,
    ghReposError: '列表拉取失败',
    errorMsg: '接入失败: 409',
    connectingRepo: '',
    readonly: false,
    sessionIsolated: true,
    onRefreshGithubRepos: () => {
      refreshCount += 1;
    },
    onConnectRepo: () => {},
    onLinkExistingRepo: () => {},
  });
  const alertsC = mounted.findAll((el) => el.props?.role === 'alert');
  assert.equal(alertsC.length, 2, 'ghReposError and connectError must render in separate Alerts');
  const ghAlert = alertsC.find((a) => mounted.textOf(a).includes('列表拉取失败'));
  const connectAlert = alertsC.find((a) => mounted.textOf(a).includes('接入失败: 409'));
  assert.ok(ghAlert && connectAlert);
  assert.equal(
    mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('重试'), ghAlert).length,
    1
  );
  assert.equal(
    mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('重试'), connectAlert).length,
    0
  );
});

test('issue #338: App Thin Client E2E covers remote connect, single-fetch gh error with fallback link, split connectError reset, and offline readonly guard', async (t) => {
  const ui = await bundleConnectRepoUiHarness(t);

  const alpha = makeRepoEntry('acme/alpha');
  const alphaSub = {
    id: 'sub:alpha:control',
    scopeKey: alpha.scopeKey,
    gitHost: 'github.com',
    accountId: 'default',
    repo: 'acme/alpha',
    name: 'Control-Alpha',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-tc-1',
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
      respectLeases: true,
      bestOf2Enabled: false,
      bestOf2Slots: [],
    },
    poolMembers: [],
  };

  // 5a. Forward case: online Thin Client connects new repo remotely without localPath and transitions into it
  const toolCalls5a = [];
  const base5a = makeThinClientAppState({
    repos: [alpha],
    workspaceContext: {
      repo: 'acme/ws-leak',
      localPath: '/Users/secret/ws-leak',
      hasFactoryConfig: false,
      factoryConfigPath: '',
    },
  });
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    toolCalls5a.push({ name, args });
    if (name === 'ui_get_state') {
      if (args?.scopeKey === alpha.scopeKey) {
        return toolJson(
          makeThinClientAppState({
            repos: [alpha],
            subscriptions: [alphaSub],
            activeScopeKey: alpha.scopeKey,
            scope: { scopeKey: alpha.scopeKey, subscriptions: [alphaSub], tasks: [] },
          })
        );
      }
      return toolJson(base5a);
    }
    if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
      return toolJson({
        ok: true,
        repos: [{ nameWithOwner: 'acme/gamma', description: 'Remote gamma', isPrivate: true, updatedAt: '' }],
      });
    }
    if (name === 'ui_action' && args?.action === 'ui_connect_repo') {
      const newRepo = makeRepoEntry(args?.params?.repo || 'acme/new-tc');
      return toolJson({
        ok: true,
        alreadyConfigured: false,
        connectResult: { repo: newRepo, factoryProbeError: '' },
        state: makeThinClientAppState({
          repos: [alpha, newRepo],
          sessionScopeKey: '',
          sessionRepo: '',
          workspaceContext: null,
        }),
      });
    }
    return toolJson({ ok: true });
  };
  const mount5a = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  const text5a = await waitForAppText(mount5a, /acme\/gamma/);
  assert.match(text5a, /已接入 Center/);
  assert.match(text5a, /可接入仓库/);
  assert.equal(text5a.includes('/Users/secret/ws-leak'), false, 'App must NOT leak localPath in Thin Client ConnectRepoView');

  const input5a = mount5a.findAll((el) => el.tag === 'input')[0];
  mount5a.changeValue(input5a, 'acme/new-tc');
  const connectBtn5a = mount5a.findAll(
    (el) => el.tag === 'button' && mount5a.textOf(el).includes('接入 acme/new-tc')
  )[0];
  assert.ok(connectBtn5a);
  mount5a.clickElement(connectBtn5a);
  const afterConnect5a = await waitForAppText(mount5a, /仓库已接入|正在同步\s+acme\/new-tc/);
  const connectCall5a = toolCalls5a.find((c) => c.name === 'ui_action' && c.args?.action === 'ui_connect_repo');
  assert.ok(connectCall5a);
  assert.equal(Object.hasOwn(connectCall5a.args?.params || {}, 'localPath'), false);
  assert.equal(
    /为当前对话关联 GitHub 仓库|接入当前对话仓库/.test(afterConnect5a),
    false,
    'After connecting acme/new-tc with empty sessionScopeKey, App must stay in new repo view'
  );
  mount5a.unmount();

  // 5b. Reverse case 1: Center gh error fetches once, renders single 重试 Alert, keeps 已接入 Center clickable
  let listCalls5b = 0;
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') {
      if (args?.scopeKey === alpha.scopeKey) {
        return toolJson(
          makeThinClientAppState({
            repos: [alpha],
            subscriptions: [alphaSub],
            activeScopeKey: alpha.scopeKey,
            scope: { scopeKey: alpha.scopeKey, subscriptions: [alphaSub], tasks: [] },
          })
        );
      }
      return toolJson(makeThinClientAppState({ repos: [alpha] }));
    }
    if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
      listCalls5b += 1;
      return toolJson({
        ok: false,
        code: 'github_account_auth_failed',
        errorCode: 'github_account_auth_failed',
        error: 'Center gh 登录态失效',
      });
    }
    if (name === 'ui_action' && args?.action === 'ui_bind_conversation_repo') {
      return toolJson({
        ok: true,
        sessionRepo: 'acme/alpha',
        sessionScopeKey: alpha.scopeKey,
        state: makeThinClientAppState({
          repos: [alpha],
          subscriptions: [alphaSub],
          sessionRepo: 'acme/alpha',
          sessionScopeKey: alpha.scopeKey,
          activeScopeKey: alpha.scopeKey,
          scope: { scopeKey: alpha.scopeKey, subscriptions: [alphaSub], tasks: [] },
        }),
      });
    }
    return toolJson({ ok: true });
  };
  const mount5b = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  await waitForAppText(mount5b, /Center gh 登录态失效/);
  await new Promise((r) => setTimeout(r, 60));
  mount5b.settle();
  assert.equal(listCalls5b, 1, 'ui_list_github_repos must be called exactly once on gh error');
  const alerts5b = mount5b.findAll((el) => el.props?.role === 'alert');
  assert.ok(alerts5b.some((a) => mount5b.textOf(a).includes('Center gh 登录态失效')));
  assert.equal(
    mount5b.findAll((el) => el.tag === 'button' && mount5b.textOf(el).includes('重试')).length,
    1
  );
  assert.match(mount5b.textOf(), /已接入 Center/);
  const linkAlphaBtn5b = mount5b.findAll(
    (el) => el.tag === 'button' && mount5b.textOf(el).trim() === '关联本对话'
  )[0];
  assert.ok(linkAlphaBtn5b, '已接入 Center repo must stay clickable on gh error');
  mount5b.clickElement(linkAlphaBtn5b);
  const enteredAlphaText = await waitForAppText(mount5b, /Control-Alpha|Control/);
  assert.equal(enteredAlphaText.includes('为当前对话关联 GitHub 仓库'), false);
  mount5b.unmount();

  // 5c. Reverse case 2: connectError shows Alert without 重试, and refresh clears stale connectError so new ghReposError is visible
  let listCalls5c = 0;
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') return toolJson(makeThinClientAppState({ repos: [alpha] }));
    if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
      listCalls5c += 1;
      if (listCalls5c === 1) {
        return toolJson({
          ok: true,
          repos: [{ nameWithOwner: 'acme/conflict', description: 'Conflict repo', isPrivate: false, updatedAt: '' }],
        });
      }
      return toolJson({
        ok: false,
        code: 'GH_RATE_LIMIT',
        errorCode: 'GH_RATE_LIMIT',
        error: 'Center gh 限流 429',
      });
    }
    if (name === 'ui_action' && args?.action === 'ui_connect_repo') {
      return toolJson({
        ok: false,
        code: 'REPO_ACCOUNT_AMBIGUOUS',
        errorCode: 'REPO_ACCOUNT_AMBIGUOUS',
        error: '409 REPO_ACCOUNT_AMBIGUOUS',
      });
    }
    return toolJson({ ok: true });
  };
  const mount5c = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  await waitForAppText(mount5c, /acme\/conflict/);
  const conflictBtn = mount5c.findAll(
    (el) => el.tag === 'button' && mount5c.textOf(el).trim() === '接入'
  )[0];
  assert.ok(conflictBtn);
  mount5c.clickElement(conflictBtn);
  await waitForAppText(mount5c, /REPO_ACCOUNT_AMBIGUOUS/);
  assert.equal(
    mount5c.findAll((el) => el.tag === 'button' && mount5c.textOf(el).includes('重试')).length,
    0,
    'connectError Alert in App must NOT show list refresh 重试 button'
  );
  const refreshIconBtn = mount5c.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '刷新 GitHub 仓库列表'
  )[0];
  assert.ok(refreshIconBtn);
  mount5c.clickElement(refreshIconBtn);
  const afterRefresh5c = await waitForAppText(mount5c, /Center gh 限流 429/);
  assert.equal(
    afterRefresh5c.includes('REPO_ACCOUNT_AMBIGUOUS'),
    false,
    'Refreshing repo list must clear stale connectError so new ghReposError is unmasked'
  );
  assert.equal(
    mount5c.findAll((el) => el.tag === 'button' && mount5c.textOf(el).includes('重试')).length,
    1
  );
  mount5c.unmount();

  // 5d. Reverse case 3: offline Thin Client keeps readonly placeholder and never calls ui_list_github_repos
  let listCalls5d = 0;
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') {
      return toolJson(
        makeThinClientAppState({
          connectionState: 'control_offline',
          readonlySnapshot: true,
          controlOnline: false,
          offlineReason: 'CONTROL_UNREACHABLE',
          repos: [],
          lastSyncedAt: 0,
        })
      );
    }
    if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
      listCalls5d += 1;
      return toolJson({ ok: true, repos: [] });
    }
    return toolJson({ ok: true });
  };
  const mount5d = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  const offlineText = await waitForAppText(mount5d, /Control 离线/);
  assert.equal(offlineText.includes('为当前对话关联 GitHub 仓库'), false);
  assert.equal(listCalls5d, 0, 'Offline Thin Client must NOT trigger ui_list_github_repos');
  mount5d.unmount();
});

test('issue #338 rework: ConnectRepoView keeps bare default same-slug repo visible when acct-a workspace is configured or unconfigured, and avoids nested max-h-[340px] scroll clip', async (t) => {
  const ui = await bundleConnectRepoUiHarness(t);

  const fooAcctA = makeRepoEntry('acme/foo', { accountId: 'acct-a', githubAccountId: 'acct-a' });
  const connectCalls = [];

  // 1. acct-a is BOTH configured AND active workspaceContext, while ghRepos returns bare acme/foo (default scope)
  const mounted = ui.__mount(
    (props) =>
      ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.ConnectRepoView, props)),
    {
      isThinClient: true,
      repos: [fooAcctA],
      workspaceContext: {
        repo: 'acme/foo',
        scopeKey: fooAcctA.scopeKey,
        hasFactoryConfig: true,
        factoryConfigPath: 'factory/config.json',
      },
      ghRepos: [
        { nameWithOwner: 'acme/foo', description: 'Default foo from Center', isPrivate: false, updatedAt: '' },
      ],
      ghReposLoading: false,
      ghReposError: '',
      errorMsg: '',
      connectingRepo: '',
      readonly: false,
      sessionIsolated: true,
      onRefreshGithubRepos: () => {},
      onConnectRepo: (...args) => connectCalls.push(args),
      onLinkExistingRepo: () => {},
    }
  );
  t.after(() => mounted.unmount());

  const txt1 = mounted.textOf();
  assert.match(txt1, /已接入 Center/);
  assert.match(txt1, /acct-a/);
  assert.equal(txt1.includes('当前对话工作区'), false, 'Configured workspace in Thin Client must stay in 已接入 Center only');
  assert.match(txt1, /可接入仓库/, 'Bare default acme/foo must NOT be hidden by workspaceSlugLower filter');
  assert.match(txt1, /Default foo from Center/);

  // Negative check: inner list wrapper must NOT re-introduce nested max-h-[340px] overflow-y-auto clipping
  const clippedWrappers = mounted.findAll(
    (el) =>
      el.tag === 'div' &&
      typeof el.props?.className === 'string' &&
      (el.props.className.includes('max-h-[340px]') || el.props.className.includes('overflow-y-auto'))
  );
  assert.equal(clippedWrappers.length, 0, 'ConnectRepoView must NOT wrap sections in nested max-h-[340px] overflow-y-auto container');

  // Default acme/foo in 可接入仓库 must remain connectable without Factory badge leakage
  const availableSection = mounted
    .findAll(
      (el) =>
        el.tag === 'div' &&
        mounted.textOf(el).startsWith('可接入仓库') &&
        mounted.textOf(el).includes('Default foo from Center')
    )
    .at(-1);
  assert.ok(availableSection);
  assert.equal(
    mounted.textOf(availableSection).includes('含 Factory v3'),
    false,
    'Default acme/foo must NOT inherit acct-a workspace 含 Factory v3 badge'
  );
  const connectDefaultBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '接入',
    availableSection
  )[0];
  assert.ok(connectDefaultBtn, 'Bare default acme/foo must render 接入 button');
  mounted.clickElement(connectDefaultBtn);
  assert.deepEqual(connectCalls, [['acme/foo']]);

  // 2. acct-a is active workspaceContext (not yet configured), while ghRepos returns bare acme/foo (default scope)
  mounted.update({
    isThinClient: true,
    repos: [],
    workspaceContext: {
      repo: 'acme/foo',
      scopeKey: fooAcctA.scopeKey,
      hasFactoryConfig: true,
      factoryConfigPath: 'factory/config.json',
    },
    ghRepos: [
      { nameWithOwner: 'acme/foo', description: 'Default foo from Center', isPrivate: false, updatedAt: '' },
    ],
    ghReposLoading: false,
    ghReposError: '',
    errorMsg: '',
    connectingRepo: '',
    readonly: false,
    sessionIsolated: true,
    onRefreshGithubRepos: () => {},
    onConnectRepo: (...args) => connectCalls.push(args),
    onLinkExistingRepo: () => {},
  });
  const txt2 = mounted.textOf();
  assert.match(txt2, /当前对话工作区/);
  assert.match(txt2, /可接入仓库/);
  assert.match(txt2, /Default foo from Center/, 'Bare default acme/foo must remain visible alongside unconfigured acct-a workspace');
  const wsSection = mounted
    .findAll(
      (el) =>
        el.tag === 'div' &&
        mounted.textOf(el).startsWith('当前对话工作区') &&
        mounted.textOf(el).includes('acme/foo')
    )
    .at(-1);
  const availSection2 = mounted
    .findAll(
      (el) =>
        el.tag === 'div' &&
        mounted.textOf(el).startsWith('可接入仓库') &&
        mounted.textOf(el).includes('Default foo from Center')
    )
    .at(-1);
  assert.ok(wsSection && availSection2);
  assert.equal(mounted.textOf(wsSection).includes('含 Factory v3'), true);
  assert.equal(mounted.textOf(availSection2).includes('含 Factory v3'), false);

  // 3a. Under current onConnectRepo(repo) contract, unconfigured ghRepos holding acct-b|acme/foo must expose ONE connect entry (no duplicate manual row)
  connectCalls.length = 0;
  const linkCalls = [];
  mounted.update({
    isThinClient: true,
    repos: [],
    workspaceContext: null,
    ghRepos: [
      {
        nameWithOwner: 'acme/foo',
        scopeKey: 'github.com|acct-b|acme/foo',
        description: 'Acct-B foo from Center',
        isPrivate: false,
        updatedAt: '',
      },
    ],
    ghReposLoading: false,
    ghReposError: '',
    errorMsg: '',
    connectingRepo: '',
    readonly: false,
    sessionIsolated: true,
    onRefreshGithubRepos: () => {},
    onConnectRepo: (...args) => connectCalls.push(args),
    onLinkExistingRepo: (...args) => linkCalls.push(args),
  });
  const search3 = mounted.findAll((el) => el.tag === 'input')[0];
  mounted.changeValue(search3, 'acme/foo');
  const manualConnectBtns3a = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '接入 acme/foo'
  );
  const listConnectBtns3a = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '接入'
  );
  assert.equal(manualConnectBtns3a.length, 0, 'Duplicate manual connect row must NOT appear alongside list connect row under single-repo contract');
  assert.equal(listConnectBtns3a.length, 1, 'Exactly one connect button must be rendered for acme/foo');
  mounted.clickElement(listConnectBtns3a[0]);
  assert.deepEqual(connectCalls, [['acme/foo']]);

  // 3b. Default-account fallback: when acct-b|acme/foo is already configured (filtered from availableGhRepos), manual default connect row remains available alongside link-existing
  connectCalls.length = 0;
  const fooAcctB = makeRepoEntry('acme/foo', { accountId: 'acct-b', githubAccountId: 'acct-b' });
  mounted.update({
    isThinClient: true,
    repos: [fooAcctB],
    workspaceContext: null,
    ghRepos: [
      {
        nameWithOwner: 'acme/foo',
        scopeKey: 'github.com|acct-b|acme/foo',
        description: 'Acct-B foo from Center',
        isPrivate: false,
        updatedAt: '',
      },
    ],
    ghReposLoading: false,
    ghReposError: '',
    errorMsg: '',
    connectingRepo: '',
    readonly: false,
    sessionIsolated: true,
    onRefreshGithubRepos: () => {},
    onConnectRepo: (...args) => connectCalls.push(args),
    onLinkExistingRepo: (...args) => linkCalls.push(args),
  });
  const manualConnectBtns3b = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '接入 acme/foo'
  );
  const listConnectBtns3b = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '接入'
  );
  const linkBtns3b = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '关联本对话'
  );
  assert.equal(listConnectBtns3b.length, 0);
  assert.equal(linkBtns3b.length, 1);
  assert.equal(manualConnectBtns3b.length, 1, 'Manual default fallback connect row must appear when only acct-b|acme/foo is configured');
  mounted.clickElement(linkBtns3b[0]);
  mounted.clickElement(manualConnectBtns3b[0]);
  assert.deepEqual(linkCalls, [['acme/foo', 'github.com|acct-b|acme/foo']]);
  assert.deepEqual(connectCalls, [['acme/foo']]);
});
