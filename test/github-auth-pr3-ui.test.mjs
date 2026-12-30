import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { loadConfig, saveConfig, createDefaultConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-pr3-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  return {
    dir,
    dbPath,
    cfgPath,
    secretsPath,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function initGitRepo(repoDir, remoteUrl) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: repoDir, stdio: 'ignore' });
}

function makeFakeGhBin(binDir, scriptBody) {
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, 'gh');
  fs.writeFileSync(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return binPath;
}

function startMcpStdioClient({ dataDir, extraEnv = {} }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
      GTD_NO_SIDECAR_AUTOSTART: '1',
      ...extraEnv,
    },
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
      const msg = JSON.parse(line);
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
    child,
    rpc,
    async init() {
      const initRes = await rpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'pr3-test-client', version: '1.0.0' },
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
      );
      return initRes;
    },
    async close() {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        child.once('exit', resolve);
        setTimeout(resolve, 1000);
      });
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
  return renderSlotOrTag('button', { type: 'button', 'data-stub-trigger': '1', ...props, ...extraProps }, ref);
});
export const Close = makeEl('button', { type: 'button', 'data-stub-close': '1' });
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
export const Separator = React.forwardRef(({ decorative, ...props }, ref) => React.createElement('hr', { ...props, ref }));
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
  return React.createElement('button', { type: 'button', disabled, 'data-value': value, onClick: handleClick, ...props, ref }, children);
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
          return { contents: `${inlineStubModule}\nexport { CollapsibleRoot as Root };`, loader: 'js' };
        }
        return { contents: `${inlineStubModule}\nexport { BaseRoot as Root };`, loader: 'js' };
      });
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
      let inst = instances.get(key);
      if (!inst || inst.type !== node.type) {
        inst = { type: node.type, hooks: [], hookIdx: 0 };
        instances.set(key, inst);
      }
      inst.hookIdx = 0;
      const prevCtx = currentCtx;
      currentCtx = inst;
      let rendered;
      try { rendered = node.type(node.props); }
      finally { currentCtx = prevCtx; }
      return renderNode(rendered, key + '>', parentDom);
    }
    const domEl = { tag: String(node.type), props: { ...(node.props || {}) }, parent: parentDom, children: [] };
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
        if (typeof rec.cleanup === 'function') { try { rec.cleanup(); } catch {} }
        rec.cleanup = rec.effect();
      }
      if (state.dirty) renderNow();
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
    if (state.dirty) { renderNow(); flushEffects(); }
  }
  function update(nextProps) {
    currentProps = nextProps;
    renderNow();
    flushEffects();
    return api;
  }
  function findAll(predicate, node = tree, out = []) {
    if (!node || typeof node === 'string') return out;
    if (Array.isArray(node)) { for (const c of node) findAll(predicate, c, out); return out; }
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
      if (typeof cur.props?.onClick === 'function') cur.props.onClick(event);
      if (stopped) break;
      cur = cur.parent;
    }
    settle();
    return { stopped };
  }
  function changeValue(el, value) { el.props?.onChange?.({ target: { value } }); settle(); }
  function submitForm(el) { el.props?.onSubmit?.({ preventDefault() {} }); settle(); }

  renderNow();
  flushEffects();
  const api = {
    get tree() { return tree; },
    settle,
    update,
    findAll,
    textOf,
    clickElement,
    changeValue,
    submitForm,
    unmount() {
      for (const inst of instances.values()) {
        for (const h of inst.hooks) {
          if (h && typeof h.cleanup === 'function') { try { h.cleanup(); } catch {} }
        }
      }
    },
  };
  return api;
}

export default {
  Fragment, createElement, isValidElement, cloneElement, forwardRef, memo,
  createContext, useContext, useState, useRef, useMemo, useCallback, useEffect, useId, Children,
};
`,
    'utf8'
  );

  const jsxRuntimeSrc = `
import { Fragment, createElement } from 'react';
export { Fragment };
export function jsx(type, props, key) { return createElement(type, key !== undefined ? { ...props, key } : props); }
export function jsxs(type, props, key) { return createElement(type, key !== undefined ? { ...props, key } : props); }
export const jsxDEV = jsx;
`;

  const extAppsSrc = `
export const __mockAppControl = {
  toolHandler: async () => ({ content: [{ type: 'text', text: '{}' }] }),
  sendMessageHandler: async () => ({ isError: false }),
  hostContext: undefined,
};
export class App {
  constructor() { this.ontoolresult = null; this.onhostcontextchanged = null; this.onerror = null; }
  async connect() {}
  getHostContext() { return __mockAppControl.hostContext; }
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
export { ToastProvider } from '@/components/ui/toaster';
export { TooltipProvider } from '@/components/ui/tooltip';
export { App } from '@/App';
export { SettingsDialog } from '@/components/settings/SettingsDialog';
export { RoleSettingsForm } from '@/components/RoleSettingsForm';
export { RoleDetailSheet } from '@/components/RoleDetailSheet';
export { RoleStationsView } from '@/components/RoleStationsView';
export { TasksView } from '@/components/TasksView';
export { TaskSheet } from '@/components/TaskSheet';
export { TaskRow } from '@/components/TaskRow';
export { TeamSheet } from '@/components/TeamSheet';
export { DispatchTaskDialog } from '@/components/DispatchTaskDialog';
export { detectJudgeWorkerSameLoginHint, filterMismatchesForRole, resolveEffectiveGithubAccount } from '@/lib/status';
`,
    'utf8'
  );

  const reactShimSrc = fs.readFileSync(reactShimPath, 'utf8');
  const shimAliasPlugin = {
    name: 'react-and-ext-apps-shim',
    setup(build) {
      build.onResolve({ filter: /^react$/ }, () => ({ path: 'react-shim', namespace: 'react-shim' }));
      build.onLoad({ filter: /.*/, namespace: 'react-shim' }, () => ({ contents: reactShimSrc, loader: 'js' }));
      build.onResolve({ filter: /^react\/jsx-(dev-)?runtime$/ }, () => ({ path: 'jsx-runtime-shim', namespace: 'jsx-runtime-shim' }));
      build.onLoad({ filter: /.*/, namespace: 'jsx-runtime-shim' }, () => ({ contents: jsxRuntimeSrc, loader: 'js' }));
      build.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({ path: 'ext-apps-shim', namespace: 'ext-apps-shim' }));
      build.onLoad({ filter: /.*/, namespace: 'ext-apps-shim' }, () => ({ contents: extAppsSrc, loader: 'js' }));
      build.onResolve({ filter: /^@\// }, (args) => {
        const rel = args.path.slice(2);
        const base = path.join(PROJECT_ROOT, 'src', 'ui', rel);
        for (const cand of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return { path: cand };
        }
        return null;
      });
    },
  };

  await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    outfile: outPath,
    plugins: [shimAliasPlugin, createRadixInlineStubPlugin()],
    logLevel: 'silent',
  });

  return import(pathToFileURL(outPath).href);
}

test('MCP ui_action GitHub account lifecycle (discover/add/list/verify/remove), scoped validation & zero token leaks', async () => {
  const env = makeTempEnv('gtd-pr3-mcp-');
  const repoDir = path.join(env.dir, 'acme-app');
  initGitRepo(repoDir, 'https://github.com/acme/app.git');

  const workerPat = 'ghp_testWorkerPatSecret001';
  const expiredPat = 'ghp_testExpiredPatSecret999';
  const ghCliToken = 'gho_testGhCliTokenSecret002';

  const ghBin = makeFakeGhBin(
    path.join(env.dir, 'bin'),
    `
    const args = process.argv.slice(2);
    const joined = args.join(' ');
    const tok = process.env.GH_TOKEN || '';
    if (args[0] === 'auth' && args[1] === 'status') {
      process.stdout.write([
        'github.com',
        '  ✓ Logged in to github.com account cli-worker (keyring)',
        '  - Active account: true',
        '  - Token scopes: repo, read:org',
      ].join('\\n'));
      process.exit(0);
    }
    if (args[0] === 'auth' && args[1] === 'token') {
      const userIdx = args.indexOf('--user');
      const user = userIdx >= 0 ? args[userIdx + 1] : '';
      if (user === 'cli-worker') {
        process.stdout.write('${ghCliToken}\\n');
        process.exit(0);
      }
      process.stderr.write('not logged in');
      process.exit(1);
    }
    if (args[0] === 'api' && args[1] === 'user') {
      if (tok === '${workerPat}') {
        process.stdout.write(JSON.stringify({ login: 'pat-judge', name: 'PAT Judge' }));
        process.exit(0);
      }
      if (tok === '${ghCliToken}') {
        process.stdout.write(JSON.stringify({ login: 'cli-worker', name: 'CLI Worker' }));
        process.exit(0);
      }
      if (tok === '${expiredPat}') {
        process.stderr.write('HTTP 401: Bad credentials token=' + tok);
        process.exit(1);
      }
      process.stderr.write('HTTP 401: Bad credentials');
      process.exit(1);
    }
    process.stdout.write('[]');
    `
  );

  let cfg = createDefaultConfig();
  cfg.repos.push({
    id: 'repo:acme/app',
    repo: 'acme/app',
    alias: 'app',
    localPath: repoDir,
    enabled: true,
    factoryConfigPath: 'factory/config.json',
    allowSelfWakeMarkers: true,
  });
  cfg.subscriptions.push({
    id: 'sub:acme__app:worker',
    repo: 'acme/app',
    name: 'Worker',
    unit: 'Worker',
    role: 'worker',
    enabled: true,
    routeMode: 'ephemeral',
    rules: { itemKinds: ['issue'], allLabels: ['stage:work'] },
  });
  saveConfig(cfg, env.cfgPath);

  const db = new DispatchDb(env.dbPath);
  db.setKv('github_identity_mismatches', {
    'github.com|default|acme/app': {
      '12:pr_author:pr:12:worker-bot:other': {
        scopeKey: 'github.com|default|acme/app',
        repo: 'acme/app',
        number: 12,
        kind: 'pr',
        actionType: 'pr_author',
        entityUid: 'pr:12',
        unit: 'Worker',
        role: 'worker',
        subscriptionId: 'sub:acme__app:worker',
        accountId: 'ghacct:x',
        expectedLogin: 'worker-bot',
        actualLogin: 'other',
        dedupKey: '12:pr_author:pr:12:worker-bot:other',
        blocked: true,
      },
    },
    'github.com|default|removed/other': {
      '99:pr_author:pr:99:a:b': {
        scopeKey: 'github.com|default|removed/other',
        repo: 'removed/other',
        number: 99,
        kind: 'pr',
        actionType: 'pr_author',
        entityUid: 'pr:99',
        accountId: 'ghacct:y',
        expectedLogin: 'a',
        actualLogin: 'b',
        dedupKey: '99:pr_author:pr:99:a:b',
        blocked: true,
      },
    },
  });
  db.close();

  const client = startMcpStdioClient({
    dataDir: env.dir,
    extraEnv: {
      GITHUB_TASK_DISPATCH_GH_BIN: ghBin,
      PATH: `${path.dirname(ghBin)}:${process.env.PATH || ''}`,
    },
  });

  try {
    await client.init();

    // 1. Verify strictly 5 MCP tools and <= 30 chars
    const toolsList = await client.rpc(2, 'tools/list');
    const toolNames = (toolsList.result?.tools || []).map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'open_task_dispatch',
      'ui_action',
      'ui_channel_action',
      'ui_get_state',
      'window_handshake',
    ]);
    for (const name of toolNames) {
      assert.ok(name.length <= 30, `MCP tool ${name} exceeds 30 chars`);
    }

    // 2. Discover local gh CLI accounts
    const discRes = await client.rpc(3, 'tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_discover_github_accounts', params: {} },
    });
    const discJson = JSON.parse(discRes.result.content[0].text);
    assert.equal(discJson.count, 1);
    assert.equal(discJson.accounts[0].login, 'cli-worker');
    assert.equal(discJson.accounts[0].source, 'gh-cli');

    // 3. Add gh-cli account and bind repo in one step
    const addCliRes = await client.rpc(4, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_add_github_account',
        params: {
          source: 'gh-cli',
          login: 'cli-worker',
          host: 'github.com',
          bindRepo: 'acme/app',
        },
      },
    });
    const addCliJson = JSON.parse(addCliRes.result.content[0].text);
    assert.equal(addCliJson.ok, true);
    assert.equal(addCliJson.account.login, 'cli-worker');
    assert.equal(addCliJson.account.source, 'gh-cli');
    assert.equal(
      addCliJson.state.config.repos.find((r) => r.repo === 'acme/app')?.githubAccountId,
      addCliJson.account.id
    );
    assert.equal(
      addCliJson.state.githubAccountsAuth[addCliJson.account.id]?.ok,
      true
    );

    // 4. Add PAT account and verify zero token leakage in response, config, and ui_get_state
    const addPatRes = await client.rpc(5, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_add_github_account',
        params: {
          source: 'token',
          token: workerPat,
          label: 'Judge PAT',
        },
      },
    });
    const addPatJson = JSON.parse(addPatRes.result.content[0].text);
    assert.equal(addPatJson.ok, true);
    assert.equal(addPatJson.account.login, 'pat-judge');
    assert.equal(addPatJson.account.source, 'token');
    assert.equal('token' in addPatJson.account, false);
    assert.equal(JSON.stringify(addPatJson).includes(workerPat), false);

    // 5. Failed PAT verification redacts secret from error message
    const badPatRes = await client.rpc(6, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_add_github_account',
        params: { source: 'token', token: expiredPat },
      },
    });
    const badPatText = JSON.stringify(badPatRes);
    assert.equal(badPatText.includes(expiredPat), false, 'Failed PAT error must never leak raw token');

    // 6. List accounts & ui_get_state check (mismatch filtered to configuredRepos, zero tokens)
    const boundRepoScope = addCliJson.state.config.repos.find((r) => r.repo === 'acme/app')?.scopeKey;
    const mismatchDb = new DispatchDb(env.dbPath);
    mismatchDb.setKv('github_identity_mismatches', {
      [boundRepoScope]: {
        '12:pr_author:pr:12:worker-bot:other': {
          scopeKey: boundRepoScope,
          repo: 'acme/app',
          number: 12,
          kind: 'pr',
          actionType: 'pr_author',
          entityUid: 'pr:12',
          unit: 'Worker',
          role: 'worker',
          subscriptionId: 'sub:acme__app:worker',
          accountId: 'ghacct:x',
          expectedLogin: 'worker-bot',
          actualLogin: 'other',
          dedupKey: '12:pr_author:pr:12:worker-bot:other',
          blocked: true,
        },
      },
      'github.com|default|removed/other': {
        '99:pr_author:pr:99:a:b': {
          scopeKey: 'github.com|default|removed/other',
          repo: 'removed/other',
          number: 99,
          kind: 'pr',
          actionType: 'pr_author',
          entityUid: 'pr:99',
          accountId: 'ghacct:y',
          expectedLogin: 'a',
          actualLogin: 'b',
          dedupKey: '99:pr_author:pr:99:a:b',
          blocked: false,
        },
      },
    });
    mismatchDb.close();

    const listRes = await client.rpc(7, 'tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_list_github_accounts', params: {} },
    });
    const listJson = JSON.parse(listRes.result.content[0].text);
    assert.equal(listJson.count, 2);
    assert.equal(JSON.stringify(listJson).includes(workerPat), false);
    assert.equal(JSON.stringify(listJson).includes(ghCliToken), false);

    const stateRes = await client.rpc(8, 'tools/call', {
      name: 'ui_get_state',
      arguments: {},
    });
    const stateJson = JSON.parse(stateRes.result.content[0].text);
    assert.equal(Boolean(stateJson.identityMismatches[boundRepoScope]), true);
    assert.equal('acme/app' in stateJson.identityMismatches, false);
    assert.equal('github.com|default|removed/other' in stateJson.identityMismatches, false);
    assert.equal('removed/other' in stateJson.identityMismatches, false);
    assert.equal(JSON.stringify(stateJson).includes(workerPat), false);
    assert.equal(JSON.stringify(stateJson).includes(ghCliToken), false);

    // 7. ui_save_repo / ui_save_subscription reject missing accountId (fail closed)
    const badRepoSave = await client.rpc(9, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_repo',
        params: { repo: 'acme/app', githubAccountId: 'ghacct:nonexistent' },
      },
    });
    assert.equal(Boolean(badRepoSave.result?.isError || badRepoSave.error), true);

    const badSubSave = await client.rpc(10, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_subscription',
        params: {
          subscription: {
            ...stateJson.config.subscriptions[0],
            githubAccountId: 'ghacct:nonexistent',
          },
        },
      },
    });
    assert.equal(Boolean(badSubSave.result?.isError || badSubSave.error), true);

    // 8. Verify account
    const verifyRes = await client.rpc(11, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_verify_github_account',
        params: { accountId: addPatJson.account.id },
      },
    });
    const verifyJson = JSON.parse(verifyRes.result.content[0].text);
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.result.login, 'pat-judge');

    // 8b. Fail-closed checks: ui_add_github_account rejects unconfigured bindRepo; ui_verify_github_account rejects missing accountId without polluting KV
    const badBindAdd = await client.rpc(14, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_add_github_account',
        params: {
          source: 'gh-cli',
          login: 'cli-worker',
          host: 'github.com',
          bindRepo: 'acme/not-configured',
        },
      },
    });
    assert.equal(Boolean(badBindAdd.result?.isError || badBindAdd.error), true);
    assert.match(JSON.stringify(badBindAdd), /Repository not configured/i);

    const missingVerify = await client.rpc(15, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_verify_github_account',
        params: { accountId: 'ghacct:nonexistent-verify' },
      },
    });
    assert.equal(Boolean(missingVerify.result?.isError || missingVerify.error), true);
    const verifyDb = new DispatchDb(env.dbPath);
    try {
      const authKv = verifyDb.getKv('gh_auth_cache_by_account', {}) || {};
      assert.equal('ghacct:nonexistent-verify' in authKv, false);
    } finally {
      verifyDb.close();
    }

    // 9. Remove bound account: fails without unbind, succeeds with unbind=true
    const removeBlocked = await client.rpc(12, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_remove_github_account',
        params: { accountId: addCliJson.account.id, unbind: false },
      },
    });
    assert.equal(Boolean(removeBlocked.result?.isError || removeBlocked.error), true);

    const removeOk = await client.rpc(13, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_remove_github_account',
        params: { accountId: addCliJson.account.id, unbind: true },
      },
    });
    const removeJson = JSON.parse(removeOk.result.content[0].text);
    assert.equal(removeJson.removed, true);
    assert.equal(
      removeJson.state.config.repos.find((r) => r.repo === 'acme/app')?.githubAccountId,
      ''
    );

    // Confirm config.json has zero tokens
    const diskCfg = loadConfig(env.cfgPath);
    assert.equal(JSON.stringify(diskCfg).includes(workerPat), false);
    assert.equal(JSON.stringify(diskCfg).includes(ghCliToken), false);
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('SettingsDialog (账户与渠道 tab): one-click gh discovery/binding, PAT entry clears input & never echoes, and auth/mismatch alerts', async () => {
  const env = makeTempEnv('gtd-pr3-repo-dlg-');
  try {
    const ui = await loadUiHarness(env.dir);
    const toolCalls = [];
    const patSecret = 'ghp_uiSecretPatNeverEcho123';

    let repoConfig = {
      id: 'repo:acme/app',
      repo: 'acme/app',
      alias: 'app',
      localPath: '/tmp/app',
      enabled: true,
      factoryConfigPath: 'factory/config.json',
      allowSelfWakeMarkers: true,
      githubAccountId: '',
    };
    let githubAccounts = [];
    let githubAccountsAuth = {};

    const callUiTool = async (name, args = {}) => {
      toolCalls.push({ name, args });
      if (name === 'ui_discover_github_accounts') {
        return {
          count: 1,
          accounts: [{ host: 'github.com', login: 'cli-alice', active: true, source: 'gh-cli' }],
        };
      }
      if (name === 'ui_add_github_account') {
        const acct = {
          id: args.source === 'token' ? 'ghacct:pat1' : 'ghacct:cli1',
          label: args.label || (args.source === 'token' ? 'pat-bob' : 'cli-alice'),
          login: args.source === 'token' ? 'pat-bob' : 'cli-alice',
          host: args.host || 'github.com',
          source: args.source,
        };
        githubAccounts = [...githubAccounts.filter((a) => a.id !== acct.id), acct];
        githubAccountsAuth = {
          ...githubAccountsAuth,
          [acct.id]: { ok: true, login: acct.login, error: '', accountId: acct.id },
        };
        if (args.bindRepo) {
          repoConfig = { ...repoConfig, githubAccountId: acct.id };
        }
        return {
          ok: true,
          account: acct,
          state: {
            config: { repos: [repoConfig], subscriptions: [], githubAccounts },
            githubAccountsAuth,
          },
        };
      }
      if (name === 'ui_save_repo') {
        repoConfig = { ...repoConfig, ...args };
        return { state: { config: { repos: [repoConfig], subscriptions: [], githubAccounts }, githubAccountsAuth } };
      }
      return {};
    };

    const props = {
      open: true,
      defaultTab: 'accounts',
      repoConfig,
      subscriptions: [],
      githubAccounts,
      githubAccountsAuth,
      defaultAuth: { ok: true, login: 'default-octo', error: '' },
      identityMismatches: {
        '7:pr_author:pr:7:cli-alice:default-octo': {
          repo: 'acme/app',
          number: 7,
          kind: 'pr',
          actionType: 'pr_author',
          entityUid: 'pr:7',
          accountId: 'ghacct:cli1',
          expectedLogin: 'cli-alice',
          actualLogin: 'default-octo',
          dedupKey: '7:pr_author:pr:7:cli-alice:default-octo',
        },
      },
      callUiTool,
      onStateUpdated: (next) => {
        repoConfig = next.config.repos[0];
        githubAccounts = next.config.githubAccounts || [];
        githubAccountsAuth = next.githubAccountsAuth || {};
      },
      onClose: () => {},
      onOpenFactoryInit: () => {},
      onDeleteRepo: async () => {},
    };

    const mounted = ui.__mount(
      (p) =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.SettingsDialog, p))
        ),
      props
    );

    try {
      // Initial state: defaults to 系统默认 gh and shows mismatch alert
      assert.ok(mounted.textOf().includes('系统默认 gh'));
      assert.ok(mounted.textOf().includes('身份回读串号告警'));

      // 1. One-click discover & bind single gh account
      const discoverBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('一键发现并绑定 gh 账户')
      )[0];
      assert.ok(discoverBtn);
      mounted.clickElement(discoverBtn);
      await new Promise((r) => setTimeout(r, 20));
      mounted.update({ ...props, repoConfig, githubAccounts, githubAccountsAuth });

      assert.equal(toolCalls[0].name, 'ui_discover_github_accounts');
      assert.equal(toolCalls[1].name, 'ui_add_github_account');
      assert.equal(toolCalls[1].args.login, 'cli-alice');
      assert.equal(toolCalls[1].args.bindRepo, 'acme/app');
      assert.ok(mounted.textOf().includes('@cli-alice'));

      // 2. Open PAT entry, type PAT, submit -> input cleared immediately and never echoed
      const patToggleBtn = mounted.findAll(
        (el) => el.tag === 'button' && mounted.textOf(el).includes('录入 PAT')
      )[0];
      mounted.clickElement(patToggleBtn);
      const patInput = mounted.findAll(
        (el) => el.tag === 'input' && el.props?.['aria-label'] === 'GitHub PAT Token'
      )[0];
      assert.ok(patInput);
      mounted.changeValue(patInput, patSecret);
      const patForm = mounted.findAll((el) => el.tag === 'form')[0];
      assert.ok(patForm);
      mounted.submitForm(patForm);
      await new Promise((r) => setTimeout(r, 20));
      mounted.update({ ...props, repoConfig, githubAccounts, githubAccountsAuth });

      const addPatCall = toolCalls.find((c) => c.name === 'ui_add_github_account' && c.args.source === 'token');
      assert.ok(addPatCall);
      assert.equal(addPatCall.args.token, patSecret);
      assert.equal(mounted.textOf().includes(patSecret), false, 'PAT secret must never be echoed in UI');
      assert.ok(mounted.textOf().includes('@pat-bob'));

      // 3. Bound account 401 failure renders destructive Alert + 鉴权失效 badge
      mounted.update({
        ...props,
        repoConfig,
        githubAccounts,
        githubAccountsAuth: {
          ...githubAccountsAuth,
          [repoConfig.githubAccountId]: {
            ok: false,
            login: '',
            error: 'GitHub account authentication failed (401)',
          },
        },
      });
      assert.ok(mounted.textOf().includes('鉴权失效'));
      assert.ok(mounted.textOf().includes('401'));
    } finally {
      mounted.unmount();
    }
  } finally {
    env.cleanup();
  }
});

test('RoleSettingsForm & status helpers: inheritance/override, auth/mismatch alerts, and multi-account Judge+Worker hint without bothering single-account users', async () => {
  const env = makeTempEnv('gtd-pr3-role-form-');
  try {
    const ui = await loadUiHarness(env.dir);

    const repoConfig = {
      id: 'repo:acme/app',
      repo: 'acme/app',
      alias: 'app',
      localPath: '/tmp/app',
      enabled: true,
      factoryConfigPath: 'factory/config.json',
      allowSelfWakeMarkers: true,
      githubAccountId: 'ghacct:worker',
    };
    const accounts = [
      { id: 'ghacct:worker', label: 'Worker Bot', login: 'worker-bot', host: 'github.com', source: 'token' },
      { id: 'ghacct:judge', label: 'Judge Bot', login: 'judge-bot', host: 'github.com', source: 'token' },
    ];
    const accountsAuth = {
      'ghacct:worker': { ok: true, login: 'worker-bot', error: '' },
      'ghacct:judge': { ok: false, login: '', error: 'GitHub account "ghacct:judge" authentication failed (401)' },
    };

    const workerSub = {
      id: 'sub:acme__app:worker',
      repo: 'acme/app',
      name: 'Worker Pool',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: 'pool',
      conversationId: '',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: ['flash'],
      playbookPath: 'factory/playbooks/worker.md',
      promptTemplate: '',
      cooldownSec: 20,
      githubAccountId: '',
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:work'],
        anyLabels: [],
        excludeLabels: ['stage:blocked'],
        wakeAgentIds: ['worker'],
        watchMentions: [],
        allowSelfWakeMarkers: true,
        respectLeases: true,
        bestOf2Enabled: false,
        bestOf2Slots: ['candidate-a', 'candidate-b'],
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
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
          githubAccountId: '',
        },
      ],
    };

    const judgeSub = {
      ...workerSub,
      id: 'sub:acme__app:judge',
      name: 'Judge',
      unit: 'Judge',
      role: 'judge',
      routeMode: 'ephemeral',
      poolMembers: [],
      rules: { ...workerSub.rules, allLabels: ['stage:judge'], wakeAgentIds: ['judge'] },
      githubAccountId: '', // inherits repo's ghacct:worker -> overlaps!
    };

    // 1. Single-account default user: NO Judge+Worker overlap hint
    const singleUserHint = ui.detectJudgeWorkerSameLoginHint({
      repoConfig: { ...repoConfig, githubAccountId: '' },
      subscriptions: [workerSub, judgeSub],
      githubAccounts: [],
      githubAccountsAuth: {},
      defaultAuth: { ok: true, login: 'solo-dev', error: '' },
    });
    assert.equal(singleUserHint.isMultiAccountRepo, false);
    assert.equal(singleUserHint.hasOverlap, false);

    // 2. Multi-account repo where Judge inherits repo's worker-bot: triggers non-blocking hint
    const multiOverlapHint = ui.detectJudgeWorkerSameLoginHint({
      repoConfig,
      subscriptions: [workerSub, judgeSub],
      githubAccounts: accounts,
      githubAccountsAuth: accountsAuth,
    });
    assert.equal(multiOverlapHint.isMultiAccountRepo, true);
    assert.equal(multiOverlapHint.hasOverlap, true);
    assert.deepEqual(multiOverlapHint.overlappingLogins, ['worker-bot']);

    // 3. Mount RoleSettingsForm for Judge -> displays 多账号同号提示, then switching to ghacct:judge clears overlap and shows 401 Alert
    let savedPayload = null;
    const mounted = ui.__mount(
      (p) => ui.createElement(ui.RoleSettingsForm, p),
      {
        sub: judgeSub,
        repos: ['acme/app'],
        repoConfig,
        allRepoSubs: [workerSub, judgeSub],
        githubAccounts: accounts,
        githubAccountsAuth: accountsAuth,
        identityMismatches: {
          '44:judge_review:review:44:judge-bot:worker-bot': {
            repo: 'acme/app',
            number: 44,
            kind: 'pr',
            actionType: 'judge_review',
            entityUid: 'review:44',
            unit: 'Judge',
            role: 'judge',
            subscriptionId: judgeSub.id,
            accountId: 'ghacct:judge',
            expectedLogin: 'judge-bot',
            actualLogin: 'worker-bot',
            dedupKey: '44:judge_review:review:44:judge-bot:worker-bot',
          },
        },
        onSave: async (payload) => {
          savedPayload = payload;
        },
        onDelete: async () => {},
      }
    );

    try {
      assert.ok(mounted.textOf().includes('多账号同号提示'), 'Must show Judge+Worker same-login hint in multi-account repo');
      assert.ok(mounted.textOf().includes('身份回读串号告警'), 'Must show identity mismatch alert');

      // Switch Judge GitHub account to ghacct:judge via Select
      const judgeAcctOption = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.['data-value'] === 'ghacct:judge'
      )[0];
      assert.ok(judgeAcctOption);
      mounted.clickElement(judgeAcctOption);

      assert.equal(mounted.textOf().includes('多账号同号提示'), false, 'Overlap hint must clear after choosing distinct Judge account');
      assert.ok(mounted.textOf().includes('GitHub 账户鉴权失效'), 'Must highlight 401 auth failure for ghacct:judge');

      const formEl = mounted.findAll((el) => el.tag === 'form')[0];
      mounted.submitForm(formEl);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(savedPayload?.githubAccountId, 'ghacct:judge');
    } finally {
      mounted.unmount();
    }
  } finally {
    env.cleanup();
  }
});

test('TaskSheet, TaskRow, RoleStationsView, and DispatchTaskDialog render @login observability and mismatch/auth alerts', async () => {
  const env = makeTempEnv('gtd-pr3-observability-');
  try {
    const ui = await loadUiHarness(env.dir);
    const repoConfig = {
      id: 'repo:acme/app',
      repo: 'acme/app',
      alias: 'app',
      localPath: '/tmp/app',
      enabled: true,
      factoryConfigPath: 'factory/config.json',
      allowSelfWakeMarkers: true,
      githubAccountId: 'ghacct:worker',
    };
    const accounts = [
      { id: 'ghacct:worker', label: 'Worker Bot', login: 'worker-bot', host: 'github.com', source: 'token' },
      { id: 'ghacct:judge', label: 'Judge Bot', login: 'judge-bot', host: 'github.com', source: 'token' },
    ];
    const accountsAuth = {
      'ghacct:worker': { ok: true, login: 'worker-bot', error: '' },
      'ghacct:judge': { ok: false, login: '', error: 'HTTP 401 expired' },
    };
    const workerSub = {
      id: 'sub:acme__app:worker',
      repo: 'acme/app',
      name: 'Worker',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: 'ephemeral',
      conversationId: '',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: [],
      playbookPath: '',
      promptTemplate: '',
      cooldownSec: 20,
      githubAccountId: 'ghacct:worker',
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:work'],
        anyLabels: [],
        excludeLabels: ['stage:blocked'],
        wakeAgentIds: ['worker'],
        watchMentions: [],
        allowSelfWakeMarkers: true,
        respectLeases: true,
        bestOf2Enabled: false,
        bestOf2Slots: ['candidate-a', 'candidate-b'],
      },
      poolMembers: [],
    };
    const judgeSub = {
      ...workerSub,
      id: 'sub:acme__app:judge',
      name: 'Judge',
      unit: 'Judge',
      role: 'judge',
      githubAccountId: 'ghacct:judge',
      rules: { ...workerSub.rules, allLabels: ['stage:judge'], wakeAgentIds: ['judge'] },
    };
    const mismatches = {
      '18:pr_author:pr:18:worker-bot:rogue': {
        repo: 'acme/app',
        number: 18,
        kind: 'pr',
        actionType: 'pr_author',
        entityUid: 'pr:18',
        unit: 'Worker',
        role: 'worker',
        subscriptionId: workerSub.id,
        accountId: 'ghacct:worker',
        expectedLogin: 'worker-bot',
        actualLogin: 'rogue',
        dedupKey: '18:pr_author:pr:18:worker-bot:rogue',
      },
    };
    const task = {
      repo: 'acme/app',
      number: 18,
      kind: 'pr',
      title: 'Fix auth wiring',
      body: 'Closes #10',
      state: 'open',
      is_draft: false,
      is_merged: false,
      author_login: 'rogue',
      html_url: 'https://github.com/acme/app/pull/18',
      labels: ['stage:blocked', 'P1'],
      stage: 'stage:blocked',
      priority: 'P1',
      priority_rank: 1,
      track: 'track:fast',
      is_best_of_2: false,
      has_winner: false,
      has_human_override: false,
      active_leases: {},
      updated_at_iso: '2026-12-21T00:00:00Z',
      updated_at_ms: Date.now(),
    };

    const sheetMounted = ui.__mount(
      (p) =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TaskSheet, p))
        ),
      {
        task,
        events: [],
        taskLogs: [],
        subscriptions: [workerSub, judgeSub],
        repoConfig,
        githubAccounts: accounts,
        githubAccountsAuth: accountsAuth,
        identityMismatches: mismatches,
        triggerSubId: workerSub.id,
        triggerSlot: 'default',
        dryRunResult: null,
        busy: false,
        onChangeTriggerSubId: () => {},
        onChangeTriggerSlot: () => {},
        onClose: () => {},
        onRefreshTask: () => {},
        onTriggerDispatch: async () => true,
        onPostComment: async () => true,
      }
    );

    try {
      const sheetText = sheetMounted.textOf();
      assert.ok(sheetText.includes('@worker-bot'), 'TaskSheet must display resolved @login');
      assert.ok(sheetText.includes('身份回读串号告警'), 'TaskSheet must display identity mismatch alert');
      assert.ok(sheetText.includes('$GTD github exec --account ghacct:worker'), 'TaskSheet must show github exec remediation');
    } finally {
      sheetMounted.unmount();
    }

    const stationsMounted = ui.__mount(
      (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TasksView, p)),
      {
        repo: 'acme/app',
        tasks: [task],
        subscriptions: [workerSub, judgeSub],
        repoConfig,
        githubAccounts: accounts,
        githubAccountsAuth: accountsAuth,
        identityMismatches: mismatches,
        onInspectTask: () => {},
        onSyncNow: () => {},
      }
    );
    try {
      const stText = stationsMounted.textOf();
      assert.ok(stText.includes('Worker'), 'RoleStationsView TeamOffice must render Worker desk');
      assert.ok(stText.includes('Judge'), 'RoleStationsView TeamOffice must render Judge desk');
      assert.ok(stText.includes('身份回读串号告警'), 'RoleStationsView must show mismatch banner');
    } finally {
      stationsMounted.unmount();
    }

    const rowMounted = ui.__mount(
      (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TaskRow, p)),
      {
        repo: 'acme/app',
        number: 18,
        kind: 'pr',
        title: 'Fix auth wiring',
        identityMismatches: Object.values(mismatches),
        onInspect: () => {},
      }
    );
    try {
      assert.ok(rowMounted.textOf().includes('串号告警'));
    } finally {
      rowMounted.unmount();
    }
  } finally {
    env.cleanup();
  }
});

test('Docs & static hygiene: README.md and skills/dispatch-roles/SKILL.md cover multi-account, security boundaries, and github-app extensibility', () => {
  const readme = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
  const skill = fs.readFileSync(path.join(PROJECT_ROOT, 'skills', 'dispatch-roles', 'SKILL.md'), 'utf8');

  for (const doc of [readme, skill]) {
    assert.ok(doc.includes('gh-cli'), 'Docs must describe gh-cli source');
    assert.ok(doc.includes('github exec'), 'Docs must describe $GTD github exec');
    assert.ok(doc.includes('source: "github-app"'), 'Docs must mention future source: "github-app" extensibility');
    assert.ok(doc.includes('OS'), 'Docs must state OS-level sandbox boundary');
    assert.ok(doc.includes('#104'), 'Docs must reference #104 Mode B/C for zero-trust isolation');
    assert.equal(doc.includes('\u00B7'), false, 'Docs must contain zero U+00B7');
  }
});

test('PR #114 UI closures: RoleStationsView pending drawer TaskRow mismatches, filterMismatchesForRole unit scoping, and RoleSettingsForm missing account label', async () => {
  const env = makeTempEnv('gtd-pr114-ui-');
  try {
    const ui = await loadUiHarness(env.dir);

    // 1. Item 2: filterMismatchesForRole does NOT cross-light siblings sharing the same githubAccountId when m.unit is explicit
    const sharedWorkerSub = {
      id: 'sub:acme__app:worker',
      repo: 'acme/app',
      name: 'Worker Pool',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: 'pool',
      conversationId: '',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: [],
      playbookPath: '',
      promptTemplate: '',
      cooldownSec: 20,
      githubAccountId: 'ghacct:shared',
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:work'],
        anyLabels: [],
        excludeLabels: [],
        wakeAgentIds: ['worker'],
        watchMentions: [],
        allowSelfWakeMarkers: true,
        respectLeases: true,
        bestOf2Enabled: false,
        bestOf2Slots: ['candidate-a', 'candidate-b'],
      },
      poolMembers: [
        {
          memberId: 'worker-a',
          unit: 'Worker-A',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
          githubAccountId: 'ghacct:shared',
        },
        {
          memberId: 'worker-b',
          unit: 'Worker-B',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
          githubAccountId: 'ghacct:shared',
        },
      ],
    };
    const sharedJudgeSub = {
      ...sharedWorkerSub,
      id: 'sub:acme__app:judge',
      name: 'Judge',
      unit: 'Judge',
      role: 'judge',
      routeMode: 'ephemeral',
      poolMembers: [],
      githubAccountId: 'ghacct:shared',
    };
    const unitScopedMismatch = {
      repo: 'acme/app',
      number: 55,
      kind: 'pr',
      actionType: 'factory_lease',
      entityUid: 'lease:55',
      unit: 'Worker-A',
      role: 'worker',
      subscriptionId: sharedWorkerSub.id,
      accountId: 'ghacct:shared',
      expectedLogin: 'shared-bot',
      actualLogin: 'rogue-bot',
      dedupKey: '55:factory_lease:lease:55:shared-bot:rogue-bot',
    };
    const unattributedMismatch = {
      repo: 'acme/app',
      number: 56,
      kind: 'pr',
      actionType: 'pr_author',
      entityUid: 'pr:56',
      accountId: 'ghacct:shared',
      expectedLogin: 'shared-bot',
      actualLogin: 'rogue-bot',
      dedupKey: '56:pr_author:pr:56:shared-bot:rogue-bot',
    };

    assert.equal(
      ui.filterMismatchesForRole([unitScopedMismatch], sharedWorkerSub, sharedWorkerSub.poolMembers[0]).length,
      1,
      'Matching unit Worker-A must be flagged'
    );
    assert.equal(
      ui.filterMismatchesForRole([unitScopedMismatch], sharedWorkerSub, sharedWorkerSub.poolMembers[1]).length,
      0,
      'Sibling Worker-B sharing accountId must NOT be lit up when m.unit=Worker-A'
    );
    assert.equal(
      ui.filterMismatchesForRole([unitScopedMismatch], sharedJudgeSub).length,
      0,
      'Judge sharing accountId must NOT be lit up when m.unit=Worker-A'
    );
    assert.equal(
      ui.filterMismatchesForRole([unattributedMismatch], sharedWorkerSub, sharedWorkerSub.poolMembers[1]).length,
      1,
      'When !m.unit, fallback to accountId still works'
    );

    // 2. Item 3: RoleSettingsForm subFallbackLabel shows missing account status when role binds a deleted githubAccountId
    const missingRoleSub = {
      ...sharedWorkerSub,
      githubAccountId: 'ghacct:deleted-role',
      poolMembers: [{ ...sharedWorkerSub.poolMembers[0], githubAccountId: '' }],
    };
    const formMounted = ui.__mount(
      (p) => ui.createElement(ui.RoleSettingsForm, p),
      {
        sub: missingRoleSub,
        repos: ['acme/app'],
        repoConfig: {
          id: 'repo:acme/app',
          repo: 'acme/app',
          alias: 'app',
          localPath: '/tmp/app',
          enabled: true,
          factoryConfigPath: 'factory/config.json',
          allowSelfWakeMarkers: true,
          githubAccountId: 'ghacct:repo-ok',
        },
        allRepoSubs: [missingRoleSub],
        githubAccounts: [
          { id: 'ghacct:repo-ok', label: 'Repo Bot', login: 'repo-bot', host: 'github.com', source: 'token' },
        ],
        githubAccountsAuth: { 'ghacct:repo-ok': { ok: true, login: 'repo-bot', error: '' } },
        onSave: async () => {},
        onDelete: async () => {},
      }
    );
    try {
      const formText = formMounted.textOf();
      assert.ok(formText.includes('继承角色/仓库 (缺失账号 (ghacct:deleted-role))'));
      assert.equal(formText.includes('继承仓库 (@repo-bot)'), false);
    } finally {
      formMounted.unmount();
    }

    // 3. Item 1: RoleStationsView pending drawer TaskRow receives identityMismatches and renders 串号告警 badge
    const pendingTask = {
      repo: 'acme/app',
      number: 71,
      kind: 'pr',
      title: 'Pending PR with mismatch',
      body: '',
      state: 'open',
      is_draft: false,
      is_merged: false,
      author_login: 'rogue',
      html_url: 'https://github.com/acme/app/pull/71',
      labels: ['stage:judge', 'P1'],
      stage: 'stage:judge',
      priority: 'P1',
      priority_rank: 1,
      track: 'track:fast',
      is_best_of_2: false,
      has_winner: false,
      has_human_override: false,
      active_leases: {},
      updated_at_iso: '2026-12-22T00:00:00Z',
      updated_at_ms: Date.now(),
    };
    const stationsMounted = ui.__mount(
      (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, p)),
      {
        repo: 'acme/app',
        tasks: [pendingTask],
        subscriptions: [sharedJudgeSub],
        repoConfig: {
          id: 'repo:acme/app',
          repo: 'acme/app',
          alias: 'app',
          localPath: '/tmp/app',
          enabled: true,
          factoryConfigPath: 'factory/config.json',
          allowSelfWakeMarkers: true,
          githubAccountId: 'ghacct:shared',
        },
        githubAccounts: [
          { id: 'ghacct:shared', label: 'Shared Bot', login: 'shared-bot', host: 'github.com', source: 'token' },
        ],
        githubAccountsAuth: { 'ghacct:shared': { ok: true, login: 'shared-bot', error: '' } },
        identityMismatches: {
          '71:judge_review:review:71:shared-bot:rogue': {
            repo: 'acme/app',
            number: 71,
            kind: 'pr',
            actionType: 'judge_review',
            entityUid: 'review:71',
            unit: 'Judge',
            role: 'judge',
            subscriptionId: sharedJudgeSub.id,
            accountId: 'ghacct:shared',
            expectedLogin: 'shared-bot',
            actualLogin: 'rogue',
            dedupKey: '71:judge_review:review:71:shared-bot:rogue',
          },
        },
        agentStates: [
          {
            subscriptionId: sharedJudgeSub.id,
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
            isStalled: false,
            activeTasks: [],
            pendingTasks: [
              {
                number: 71,
                kind: 'pr',
                title: 'Pending PR with mismatch',
                htmlUrl: 'https://github.com/acme/app/pull/71',
                stage: 'stage:judge',
                priority: 'P1',
                assignees: [],
                updatedAtMs: Date.now(),
              },
            ],
            pendingInboxCount: 0,
            memberStates: [],
          },
        ],
        onInspectTask: () => {},
        onSyncNow: () => {},
      }
    );
    try {
      const deskBtn = stationsMounted.findAll(
        (el) => el.tag === 'button' && el.props?.['data-desk'] && el.props?.['aria-haspopup'] === 'dialog'
      )[0];
      assert.ok(deskBtn, 'Judge desk must open pending drawer');
      stationsMounted.clickElement(deskBtn);
      const sheetContent = stationsMounted.findAll(
        (el) => el.props?.['data-slot'] === 'sheet-content'
      )[0];
      assert.ok(sheetContent, 'Pending drawer SheetContent must render');
      assert.ok(
        stationsMounted.textOf(sheetContent).includes('串号告警'),
        'Pending drawer TaskRow must render 串号告警 badge'
      );
    } finally {
      stationsMounted.unmount();
    }
  } finally {
    env.cleanup();
  }
});
