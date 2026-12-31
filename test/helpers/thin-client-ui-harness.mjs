import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import {
  createPairingVoucher,
  redeemPairingVoucher,
  signPairingProof,
} from '../../src/shared/cluster/pairing.mjs';
import { createRadixInlineStubPlugin, PROJECT_ROOT } from './host-target-ui-harness.mjs';

export function makeTmpDir(t, prefix = 'gtd-tc-e2e-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function pairNode(db, clusterId, center, peer, displayName, locality = 'local') {
  const voucher = createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
    ttlMs: 60_000,
  });
  const tsMs = Date.now();
  const nonce = `pair-${peer.nodeId.slice(5)}-${tsMs}-${Math.random().toString(36).slice(2, 8)}`;
  const sig = signPairingProof({
    voucherId: voucher.voucherId,
    centerNodeId: center.nodeId,
    nodeId: peer.nodeId,
    pubKeyFp: peer.pubKeyFp,
    tsMs,
    nonce,
    privKeyPem: peer.privKeyPem,
  });
  return redeemPairingVoucher(db.conn, {
    voucherId: voucher.voucherId,
    pairingToken: voucher.pairingToken,
    nodeId: peer.nodeId,
    pubKeyPem: peer.pubKeyPem,
    displayName,
    locality,
    tsMs,
    nonce,
    signature: sig,
  });
}

export async function bundleThinClientUiHarness(t) {
  const dir = makeTmpDir(t, 'gtd-tc-ui-bundle-');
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
export function useId() {
  const ref = useRef(null);
  if (!ref.current) ref.current = 'id-' + Math.random().toString(36).slice(2, 8);
  return ref.current;
}

export function __mount(Comp, initialProps = {}) {
  const instances = new Map();
  let currentProps = initialProps;
  const state = { dirty: false, pendingEffects: [] };

  function renderNode(node, pathKey) {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map((child, i) => renderNode(child, pathKey + '.' + i));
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
        try {
          return renderNode(inst.classInst.render(), key + '.c');
        } catch (err) {
          if (typeof node.type.getDerivedStateFromError === 'function') {
            const derived = node.type.getDerivedStateFromError(err);
            inst.classInst.state = { ...(inst.classInst.state || {}), ...(derived || {}) };
            node.type.prototype.componentDidCatch?.call(inst.classInst, err, { componentStack: pathKey });
            return renderNode(inst.classInst.render(), key + '.c-fallback');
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
        const prevRoot = rootState;
        rootState = state;
        try { tree = renderNode(createElement(Comp, currentProps), 'root'); }
        finally { rootState = prevRoot; }
      }
    }
  }
  function renderNow() {
    state.dirty = false;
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
    changeInput(el, value) {
      el?.props?.onChange?.({ target: { value }, currentTarget: { value } });
      this.settle();
    },
    changeValue(el, value) {
      this.changeInput(el, value);
    },
    submitForm(el) {
      el?.props?.onSubmit?.({ preventDefault() {}, stopPropagation() {}, currentTarget: el, target: el });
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
export { AppErrorBoundary } from '@/components/AppErrorBoundary';
export { TeamOffice } from '@/components/TeamOffice';
export { TeamSheet } from '@/components/TeamSheet';
export { RoleDetailSheet } from '@/components/RoleDetailSheet';
export { RoleSettingsForm } from '@/components/RoleSettingsForm';
export {
  applyExternalSubscriptionSync,
  buildRoleSubmitPayload,
  createDirtyBindings,
} from '@/components/role-settings-bindings';
export { RepoGeneralTab } from '@/components/settings/RepoGeneralTab';
export { NextStepCard } from '@/components/NextStepCard';
export { useMcpSession } from '@/hooks/useMcpSession';
export { useWorkspacePolling } from '@/hooks/useWorkspacePolling';
export { useWindowHandshake } from '@/hooks/useWindowHandshake';
export { useRepoOperations } from '@/hooks/useRepoOperations';
export { useRoleManager } from '@/hooks/useRoleManager';
export {
  computeSetupProgress,
  getRoleReadiness,
  isBoundToLocalWindow,
  isMemberWindowBound,
  isRoleWindowBound,
  isTargetHostOffline,
  resolveRepoAgentStates,
} from '@/lib/status';
export { resolveRoleHostAvailability, resolveRoleHostDisplay } from '@/lib/binding-status';
`,
    'utf8'
  );

  const shimPlugin = {
    name: 'tc-e2e-react-shim',
    setup(build) {
      build.onResolve({ filter: /^react$/ }, () => ({ path: 'react-shim', namespace: 'tc-react' }));
      build.onResolve({ filter: /^react\/jsx-runtime$|^react\/jsx-dev-runtime$/ }, () => ({
        path: 'jsx-shim',
        namespace: 'tc-jsx',
      }));
      build.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({
        path: 'ext-apps-shim',
        namespace: 'tc-ext-apps',
      }));
      build.onLoad({ filter: /.*/, namespace: 'tc-react' }, () => ({
        contents: fs.readFileSync(reactShimPath, 'utf8'),
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'tc-jsx' }, () => ({
        contents: fs.readFileSync(jsxPath, 'utf8'),
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'tc-ext-apps' }, () => ({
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
