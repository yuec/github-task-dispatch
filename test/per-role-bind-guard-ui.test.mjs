import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import { makeSub, makeTempDir, MIDDLE_DOT } from './helpers/host-target-ui-harness.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCOPE_ALPHA = 'github.com|default|acme/alpha';
const CENTER_NODE_ID = 'node:center00001111';
const THIN_NODE_ID = 'node:thin00002222';
const CONTROL_PAUSE_WARNING = '解绑后将暂停老板待办与 Control 渠道回复写权限，直至重新绑定。';
const PENDING_UNBIND_COPY = '已加入待解绑队列，空闲后自动解除';
const REMOTE_REDACTED_LABEL = '远端节点（已脱敏）';

function readWt(relPath) {
  return fs.readFileSync(path.join(WORKTREE_ROOT, relPath), 'utf8');
}

function wtExists(relPath) {
  return fs.existsSync(path.join(WORKTREE_ROOT, relPath));
}

function createPerRoleRadixStubPlugin() {
  const makeStub = (pkgName) => {
    const isOpenable =
      pkgName === '@radix-ui/react-collapsible' || pkgName === '@radix-ui/react-popover';
    const isAlertDialog = pkgName === '@radix-ui/react-alert-dialog';
    const isDialog = pkgName === '@radix-ui/react-dialog';
    const contentKindAttr = isAlertDialog
      ? `'data-stub-alert-dialog': '1',`
      : isDialog
        ? `'data-stub-dialog': '1',`
        : '';

    return `
import * as React from 'react';

function renderSlotOrTag(Tag, { asChild, children, ...props }, ref) {
  if (asChild && React.isValidElement(children)) {
    return React.cloneElement(children, { ...props, ref });
  }
  return React.createElement(Tag, { ...props, ref }, children);
}

const makeEl = (Tag, extraProps = {}) =>
  React.forwardRef((props, ref) => renderSlotOrTag(Tag, { ...extraProps, ...props }, ref));

const ValueCtx = React.createContext({
  onOpenChange: () => {},
  open: true,
  onValueChange: () => {},
  disabled: false,
  value: undefined,
});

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
    ValueCtx.Provider,
    { value: { onOpenChange: onOpenChange || (() => {}), open: open !== false, value: value ?? defaultValue, onValueChange, disabled: Boolean(disabled) } },
    React.createElement('div', { 'data-stub-root': '1', ...(value !== undefined ? { 'data-value': value } : {}), ...(disabled ? { 'data-disabled': 'true' } : {}), ...rest }, content)
  );
};

const OpenableRoot = ({ open, onOpenChange, children, ...rest }) => {
  const content = typeof children === 'function' ? children() : children;
  return React.createElement(
    ValueCtx.Provider,
    { value: { onOpenChange: onOpenChange || (() => {}), open: Boolean(open), disabled: false } },
    React.createElement('div', { 'data-stub-openable': '1', ...rest }, content)
  );
};

export const Provider = ({ children }) => React.createElement(React.Fragment, null, children);
export const Portal = ({ children }) => React.createElement(React.Fragment, null, children);
export const Overlay = makeEl('div', { 'data-stub-overlay': '1' });
export const Content = React.forwardRef(({ children, onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown, onPointerDownOutside, onInteractOutside, sideOffset, align, side, position, ...props }, ref) => {
  const ctx = React.useContext(ValueCtx);
  if (ctx?.open === false) return null;
  return React.createElement('div', { 'data-stub-content': '1', ${contentKindAttr} ...props, ref }, children);
});
export const Trigger = React.forwardRef(({ asChild, children, onClick, disabled, ...props }, ref) => {
  const ctx = React.useContext(ValueCtx);
  const isDisabled = Boolean(disabled || ctx?.disabled);
  const handleClick = (e) => {
    if (isDisabled) return;
    onClick?.(e);
    ctx?.onOpenChange?.(!ctx.open);
  };
  return renderSlotOrTag('button', { type: 'button', 'data-stub-trigger': '1', disabled: isDisabled, asChild, children, ...props, onClick: handleClick }, ref);
});
export const Close = makeEl('button', { type: 'button', 'data-stub-close': '1' });
export const CollapsibleTrigger = Trigger;
export const CollapsibleContent = React.forwardRef(({ children, ...props }, ref) => {
  const ctx = React.useContext(ValueCtx);
  if (ctx.open === false) return null;
  return React.createElement('div', { 'data-stub-collapsible-content': '1', ...props, ref }, children);
});
export const Title = makeEl('h2');
export const Description = makeEl('p');
export const Header = makeEl('div');
export const Footer = makeEl('div');
export const Action = React.forwardRef(({ onClick, disabled, children, ...props }, ref) => {
  const ctx = React.useContext(ValueCtx);
  return React.createElement('button', {
    type: 'button',
    'data-stub-action': '1',
    disabled: Boolean(disabled),
    onClick: (e) => {
      if (disabled) return;
      onClick?.(e);
      ctx?.onOpenChange?.(false);
    },
    ...props,
    ref,
  }, children);
});
export const Cancel = React.forwardRef(({ onClick, disabled, children, ...props }, ref) => {
  const ctx = React.useContext(ValueCtx);
  return React.createElement('button', {
    type: 'button',
    'data-stub-cancel': '1',
    disabled: Boolean(disabled),
    onClick: (e) => {
      if (disabled) return;
      onClick?.(e);
      ctx?.onOpenChange?.(false);
    },
    ...props,
    ref,
  }, children);
});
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
  const ctx = React.useContext(ValueCtx);
  const isDisabled = Boolean(disabled || ctx?.disabled);
  const handleClick = (e) => {
    if (isDisabled) return;
    onClick?.(e);
    onSelect?.(e);
    if (value !== undefined) ctx?.onValueChange?.(value);
  };
  return React.createElement(
    'button',
    {
      type: 'button',
      role: 'menuitem',
      disabled: isDisabled,
      'data-value': value,
      'data-state': value !== undefined && ctx?.value === value ? 'checked' : undefined,
      onClick: handleClick,
      ...props,
      ref,
    },
    children
  );
});
export const Root = ${isOpenable ? 'OpenableRoot' : 'BaseRoot'};
`;
  };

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
    name: 'per-role-radix-stub',
    setup(build) {
      build.onResolve({ filter: /^@radix-ui\/react-/ }, (args) =>
        radixPackages.has(args.path) ? { path: args.path, namespace: 'per-role-radix-stub' } : null
      );
      build.onLoad({ filter: /.*/, namespace: 'per-role-radix-stub' }, (args) => ({
        contents: makeStub(args.path),
        loader: 'js',
      }));
    },
  };
}

const REACT_SHIM_SRC = `
export const Fragment = Symbol.for('react.fragment');
const ELEMENT_TYPE = Symbol.for('react.transitional.element');
let currentCtx = null;
let rootState = null;

function areDepsEqual(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return false;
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
export const memo = (Comp) => Comp;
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
  const owner = rootState;
  const idx = c.hookIdx++;
  if (idx >= c.hooks.length) c.hooks[idx] = typeof initial === 'function' ? initial() : initial;
  const setState = (updater) => {
    const prev = c.hooks[idx];
    const next = typeof updater === 'function' ? updater(prev) : updater;
    if (!Object.is(prev, next)) {
      c.hooks[idx] = next;
      if (owner) owner.dirty = true;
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

  function toFlatChildren(val) {
    if (val === null || val === undefined) return [];
    if (Array.isArray(val)) return val.flatMap(toFlatChildren);
    return [val];
  }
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
  function flushEffects() {
    let rounds = 0;
    while (state.pendingEffects.length > 0 && rounds < 20) {
      rounds++;
      const queue = state.pendingEffects.splice(0, state.pendingEffects.length);
      for (const rec of queue) {
        if (typeof rec.cleanup === 'function') rec.cleanup();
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
    let rounds = 0;
    while ((state.dirty || state.pendingEffects.length > 0) && rounds < 20) {
      rounds += 1;
      if (state.dirty) renderNow();
      flushEffects();
    }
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
  renderNow();
  flushEffects();
  return {
    get tree() { return tree; },
    settle,
    update(nextProps) { currentProps = nextProps; renderNow(); flushEffects(); },
    findAll,
    textOf,
    clickElement,
    changeValue(el, value) { el.props?.onChange?.({ target: { value } }); settle(); },
    submitForm(el) { el.props?.onSubmit?.({ preventDefault() {} }); settle(); },
    unmount() {
      for (const inst of instances.values()) {
        for (const h of inst.hooks) if (h && typeof h.cleanup === 'function') h.cleanup();
      }
    },
  };
}
export default { Fragment, createElement, isValidElement, cloneElement, forwardRef, memo, createContext, useContext, useState, useRef, useMemo, useCallback, useEffect, useId, Children };
`;

const JSX_RUNTIME_SRC = `
import { Fragment, createElement } from 'react';
export { Fragment };
export const jsx = (type, props, key) => createElement(type, key !== undefined ? { ...props, key } : props);
export const jsxs = jsx;
export const jsxDEV = jsx;
`;

async function bundleWtUiModule(t, entrySource) {
  const dir = makeTempDir(t, 'gtd-per-role-ui-');
  const entryPath = path.join(dir, 'entry.ts');
  const outPath = path.join(dir, 'bundle.mjs');
  fs.writeFileSync(entryPath, entrySource, 'utf8');
  const shimPlugin = {
    name: 'per-role-react-shim',
    setup(build) {
      build.onResolve({ filter: /^react$/ }, () => ({ path: 'react-shim', namespace: 'per-role-react' }));
      build.onResolve({ filter: /^react\/jsx-runtime$|^react\/jsx-dev-runtime$/ }, () => ({
        path: 'jsx-shim',
        namespace: 'per-role-jsx',
      }));
      build.onLoad({ filter: /.*/, namespace: 'per-role-react' }, () => ({
        contents: REACT_SHIM_SRC,
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'per-role-jsx' }, () => ({
        contents: JSX_RUNTIME_SRC,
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
    tsconfig: path.join(WORKTREE_ROOT, 'tsconfig.json'),
    alias: { '@': path.join(WORKTREE_ROOT, 'src', 'ui') },
    plugins: [shimPlugin, createPerRoleRadixStubPlugin()],
    define: { __GTD_VERSION__: '"1.0.0"' },
  });
  return import(pathToFileURL(outPath).href);
}

async function flushPromises(turns = 5) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function makePerRoleSub(overrides = {}) {
  return {
    ...makeSub(overrides),
    scopeKey: overrides.scopeKey || SCOPE_ALPHA,
    repo: overrides.repo || 'acme/alpha',
    windowBound: overrides.windowBound,
    boundNodeId: overrides.boundNodeId ?? '',
    boundHostId: overrides.boundHostId ?? '',
  };
}

function makeAgentForSub(sub, status = 'idle') {
  return {
    subscriptionId: sub.id,
    repo: sub.repo,
    name: sub.name,
    unit: sub.unit,
    role: sub.role,
    enabled: sub.enabled,
    routeMode: sub.routeMode,
    conversationId: sub.conversationId || '',
    windowBound: Boolean(sub.windowBound ?? Boolean(sub.conversationId)),
    boundNodeId: sub.boundNodeId || '',
    boundHostId: sub.boundHostId || '',
    status,
    activeTasks: [],
    pendingTasks: [],
    pendingInboxCount: 0,
    claimedInboxCount: 0,
    memberStates: (sub.poolMembers || []).map((m) => ({
      memberId: m.memberId,
      unit: m.unit,
      enabled: m.enabled !== false,
      windowMode: m.windowMode || 'bound',
      conversationId: m.conversationId || '',
      windowBound: Boolean(m.windowBound ?? Boolean(m.conversationId)),
      boundNodeId: m.boundNodeId || '',
      boundHostId: m.boundHostId || '',
      status: m.windowBound || m.conversationId || m.windowMode === 'ephemeral' ? 'idle' : 'unbound',
      activeTasks: [],
    })),
  };
}

function findButtonByText(mounted, matcher) {
  const testFn = typeof matcher === 'string' ? (txt) => txt.trim() === matcher : (txt) => matcher.test(txt);
  return mounted.findAll((n) => n.tag === 'button' && testFn(mounted.textOf(n)));
}

test('Contract: new helper and shared UnbindConfirmAlertDialog exist, reuse Radix AlertDialog, and respect line ceilings', () => {
  const ceilings = {
    'src/ui/App.tsx': 1223,
    'src/ui/types.ts': 1000,
    'src/ui/lib/binding-status.ts': 800,
    'src/ui/components/RoleDetailSheet.tsx': 800,
    'src/ui/components/TeamOfficeMenu.tsx': 800,
    'src/ui/components/TeamOffice.tsx': 800,
    'src/ui/components/WindowBindDialog.tsx': 800,
    'src/ui/components/RoleSettingsForm.tsx': 1267,
    'src/ui/hooks/useWindowHandshake.ts': 800,
    'src/ui/lib/per-role-bind-guard.ts': 800,
    'src/ui/components/UnbindConfirmAlertDialog.tsx': 800,
  };

  assert.equal(wtExists('src/ui/lib/per-role-bind-guard.ts'), true, 'Expected src/ui/lib/per-role-bind-guard.ts to exist');
  assert.equal(wtExists('src/ui/components/UnbindConfirmAlertDialog.tsx'), true, 'Expected src/ui/components/UnbindConfirmAlertDialog.tsx to exist');

  for (const [relPath, maxLines] of Object.entries(ceilings)) {
    assert.equal(wtExists(relPath), true, `Expected ${relPath} to exist`);
    const text = readWt(relPath);
    const lines = countFileLines(text);
    assert.ok(lines <= maxLines, `${relPath} has ${lines} lines (limit ${maxLines})`);
    assert.equal(text.includes(MIDDLE_DOT), false, `${relPath} must not contain U+00B7`);
  }

  const guardSrc = readWt('src/ui/lib/per-role-bind-guard.ts');
  for (const fnName of ['getPerRoleBindGuard', 'buildUnbindConfirmCopy', 'formatRoleAlreadyBoundError']) {
    assert.match(guardSrc, new RegExp(`export\\s+(?:function|const)\\s+${fnName}\\b`), `Missing export ${fnName}`);
  }
  assert.doesNotMatch(guardSrc, /from\s+['"]react['"]/, 'per-role-bind-guard.ts must stay pure without React imports');

  const alertCompSrc = readWt('src/ui/components/UnbindConfirmAlertDialog.tsx');
  assert.match(alertCompSrc, /@\/components\/ui\/alert-dialog/, 'UnbindConfirmAlertDialog must reuse Radix alert-dialog primitive');
  assert.doesNotMatch(alertCompSrc, /from\s+['"]@\/components\/ui\/dialog['"]/, 'UnbindConfirmAlertDialog must not downgrade to plain Dialog');
  assert.match(alertCompSrc, /export\s+(?:function|const)\s+UnbindConfirmAlertDialog\b/);

  assert.match(readWt('src/ui/components/RoleDetailSheet.tsx'), /UnbindConfirmAlertDialog/, 'RoleDetailSheet must reuse UnbindConfirmAlertDialog');
  assert.match(readWt('src/ui/components/TeamOfficeMenu.tsx'), /UnbindConfirmAlertDialog/, 'TeamOfficeMenu must reuse UnbindConfirmAlertDialog');
});

test('Contract: BindWindowTarget declares 6 optional fields and buildRoleBindTarget populates them', async (t) => {
  const typesSrc = readWt('src/ui/types.ts');
  const ifaceMatch = typesSrc.match(/export\s+interface\s+BindWindowTarget\s*\{([\s\S]*?)\}/);
  assert.ok(ifaceMatch, 'BindWindowTarget interface must exist in src/ui/types.ts');
  const body = ifaceMatch[1];
  for (const field of [
    /role\?:\s*RoleKind\b/,
    /routeMode\?:\s*RouteMode\b/,
    /nodeId\?:\s*string\b/,
    /hostId\?:\s*string\b/,
    /boundNodeId\?:\s*string\b/,
    /boundHostId\?:\s*string\b/,
  ]) {
    assert.match(body, field, `BindWindowTarget missing field matching ${field}`);
  }

  const ui = await bundleWtUiModule(
    t,
    `export { buildRoleBindTarget } from '@/lib/binding-status';`
  );

  const localBound = makePerRoleSub({
    id: 'sub:ctrl',
    name: 'Control',
    role: 'control',
    routeMode: 'per-role',
    conversationId: 'conv-local-12345678',
    windowBound: true,
    nodeId: CENTER_NODE_ID,
    hostId: 'antigravity',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'antigravity',
  });
  const localTarget = ui.buildRoleBindTarget(localBound);
  assert.equal(localTarget.role, 'control');
  assert.equal(localTarget.routeMode, 'per-role');
  assert.equal(localTarget.nodeId, CENTER_NODE_ID);
  assert.equal(localTarget.hostId, 'antigravity');
  assert.equal(localTarget.boundNodeId, CENTER_NODE_ID);
  assert.equal(localTarget.boundHostId, 'antigravity');
  assert.equal(localTarget.windowBound, true);
  assert.equal(localTarget.currentConvId, 'conv-local-12345678');

  const remoteBound = makePerRoleSub({
    id: 'sub:sensor',
    name: 'Sensor',
    role: 'sensor',
    routeMode: 'per-role',
    conversationId: '',
    windowBound: true,
    nodeId: CENTER_NODE_ID,
    hostId: 'codex',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'codex',
  });
  const remoteTarget = ui.buildRoleBindTarget(remoteBound);
  assert.equal(remoteTarget.role, 'sensor');
  assert.equal(remoteTarget.routeMode, 'per-role');
  assert.equal(remoteTarget.nodeId, CENTER_NODE_ID);
  assert.equal(remoteTarget.hostId, 'codex');
  assert.equal(remoteTarget.boundNodeId, CENTER_NODE_ID);
  assert.equal(remoteTarget.boundHostId, 'codex');
  assert.equal(remoteTarget.windowBound, true);
  assert.equal(remoteTarget.currentConvId, '');
});

test('Helper: formatRoleAlreadyBoundError preserves structured fields and redacts cross-node window IDs', async (t) => {
  assert.equal(wtExists('src/ui/lib/per-role-bind-guard.ts'), true, 'Expected src/ui/lib/per-role-bind-guard.ts to exist');
  const ui = await bundleWtUiModule(
    t,
    `export { formatRoleAlreadyBoundError } from '@/lib/per-role-bind-guard';`
  );

  const sameNodeMsg = ui.formatRoleAlreadyBoundError({
    code: 'ROLE_ALREADY_BOUND',
    errorCode: 'ROLE_ALREADY_BOUND',
    role: 'control',
    subscriptionId: 'sub:ctrl',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'antigravity',
    boundWindow: 'conv-old',
    error: 'Role "Control" is already bound (antigravity); unbind it before rebinding or changing mode.',
  });
  assert.equal(typeof sameNodeMsg, 'string');
  assert.match(sameNodeMsg, /antigravity/);
  assert.match(sameNodeMsg, /conv-old/);
  assert.match(sameNodeMsg, /解绑/);
  assert.equal(sameNodeMsg.includes(MIDDLE_DOT), false);

  const crossNodeMsg = ui.formatRoleAlreadyBoundError({
    code: 'ROLE_ALREADY_BOUND',
    errorCode: 'ROLE_ALREADY_BOUND',
    role: 'control',
    subscriptionId: 'sub:ctrl',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'codex',
    boundWindow: '',
    error: 'Role "Control" is already bound (codex); unbind it before rebinding or changing mode.',
  });
  assert.equal(typeof crossNodeMsg, 'string');
  assert.match(crossNodeMsg, /codex/);
  assert.match(crossNodeMsg, /解绑/);
  assert.equal(crossNodeMsg.includes(MIDDLE_DOT), false);
});

test('AC-1/AC-3 RoleDetailSheet: disables bind/replace for bound per-role, opens shared AlertDialog from any online host, keeps offline readonly and pool/ephemeral intact', async (t) => {
  const ui = await bundleWtUiModule(
    t,
    `
export { __mount, createElement } from 'react';
export { TooltipProvider } from '@/components/ui/tooltip';
export { RoleDetailSheet } from '@/components/RoleDetailSheet';
`
  );

  const controlLocal = makePerRoleSub({
    id: 'sub:ctrl',
    name: 'Control',
    role: 'control',
    routeMode: 'per-role',
    conversationId: 'conv-ctrl-12345678',
    windowBound: true,
    nodeId: CENTER_NODE_ID,
    hostId: 'antigravity',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'antigravity',
  });
  const sensorRemote = makePerRoleSub({
    id: 'sub:sensor',
    name: 'Sensor',
    role: 'sensor',
    routeMode: 'per-role',
    conversationId: '',
    windowBound: true,
    nodeId: CENTER_NODE_ID,
    hostId: 'antigravity',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'antigravity',
  });
  const controlRemote = makePerRoleSub({
    id: 'sub:ctrl-remote',
    name: 'Control',
    role: 'control',
    routeMode: 'per-role',
    conversationId: '',
    windowBound: true,
    nodeId: CENTER_NODE_ID,
    hostId: 'antigravity',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'antigravity',
  });
  const unboundSub = makePerRoleSub({
    id: 'sub:planner',
    name: 'Planner',
    role: 'planner',
    routeMode: 'per-role',
    conversationId: '',
    windowBound: false,
  });
  const ephemeralSub = makePerRoleSub({
    id: 'sub:ephem',
    name: 'EphemeralJudge',
    role: 'judge',
    routeMode: 'ephemeral',
  });
  const poolSub = makePerRoleSub({
    id: 'sub:pool',
    name: 'WorkerPool',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [
      {
        memberId: 'worker-a',
        unit: 'Worker-A',
        windowMode: 'bound',
        conversationId: 'conv-wa-12345678',
        windowBound: true,
        model: 'inherit',
        fallbackModels: [],
        modelFamily: '',
        capabilities: [],
        maxConcurrent: 1,
        enabled: true,
      },
    ],
  });

  const unbindCalls = [];
  const baseProps = {
    repos: ['acme/alpha'],
    occupancies: [],
    conversationTitles: { 'conv-ctrl-12345678': '控制总窗' },
    bindingWait: null,
    controlNodeId: CENTER_NODE_ID,
    centerNodeId: CENTER_NODE_ID,
    centerHostId: 'antigravity',
    localNodeId: CENTER_NODE_ID,
    controlOnline: true,
    isThinClient: false,
    hostRuntimes: [{ nodeId: CENTER_NODE_ID, hostId: 'antigravity', online: true, status: 'online' }],
    readonly: false,
    activeTab: 'overview',
    onTabChange: () => {},
    onClose: () => {},
    onOpenBindDialog: () => {},
    onUnbind: async (target) => {
      unbindCalls.push(target);
    },
    onOpenHumanChannel: () => {},
    onSaveSub: async () => {},
    onDeleteSub: async () => {},
  };

  // 1. Local bound Control: replace disabled, guidance shown, no force-takeover, AlertDialog warns on Control
  const m = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleDetailSheet, p)),
    { ...baseProps, sub: controlLocal }
  );
  const localText = m.textOf();
  assert.match(localText, /已绑定至.+请先手动解绑/, 'Local bound per-role must display manual unbind guidance');
  assert.doesNotMatch(localText, /强抢|自动解绑并重绑/, 'Must not expose force-takeover button');

  const replaceBtns = findButtonByText(m, /^(绑定|更换)$/);
  assert.ok(replaceBtns.length >= 1, 'Expected bind/replace button');
  assert.equal(Boolean(replaceBtns[0].props?.disabled), true, 'Bind/replace button must be disabled for bound per-role');

  const unbindBtns = findButtonByText(m, /^解除$/);
  assert.equal(unbindBtns.length, 1, 'Expected unbind button');
  assert.equal(Boolean(unbindBtns[0].props?.disabled), false, 'Unbind button must be enabled on online host');

  m.clickElement(unbindBtns[0]);
  const alertDialogs = m.findAll((n) => n.props?.['data-stub-alert-dialog'] === '1');
  assert.equal(alertDialogs.length, 1, 'Clicking unbind must open Radix AlertDialog');
  const dialogText = m.textOf(alertDialogs[0]);
  assert.match(dialogText, /Control/);
  assert.match(dialogText, /控制总窗|conv-ctrl/);
  assert.match(dialogText, new RegExp(CONTROL_PAUSE_WARNING.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // Cancel -> 0 calls, dialog closed
  const cancelBtn = findButtonByText(m, '取消')[0];
  assert.ok(cancelBtn, 'Expected cancel button in AlertDialog');
  m.clickElement(cancelBtn);
  await flushPromises();
  assert.equal(unbindCalls.length, 0, 'Canceling AlertDialog must not call onUnbind');
  assert.equal(m.findAll((n) => n.props?.['data-stub-alert-dialog'] === '1').length, 0, 'AlertDialog must close on cancel');

  // Reopen & confirm -> 1 call
  m.clickElement(findButtonByText(m, /^解除$/)[0]);
  const confirmBtn = findButtonByText(m, /^确认解绑$/)[0];
  assert.ok(confirmBtn, 'Expected 「确认解绑」 button in AlertDialog');
  m.clickElement(confirmBtn);
  await flushPromises();
  assert.equal(unbindCalls.length, 1, 'Confirming AlertDialog must invoke onUnbind once');
  assert.equal(unbindCalls[0].subscriptionId, 'sub:ctrl');

  // 2. Remote redacted Sensor viewed from Thin Client: redacted label shown, no Control warning, unbind enabled
  unbindCalls.length = 0;
  m.update({ ...baseProps, sub: sensorRemote, localNodeId: THIN_NODE_ID, isThinClient: true });
  const sensorUnbind = findButtonByText(m, /^解除$/)[0];
  assert.equal(Boolean(sensorUnbind?.props?.disabled), false, 'Remote bound role must allow unbind from online Thin Client');
  assert.equal(Boolean(findButtonByText(m, /^(绑定|更换)$/)[0]?.props?.disabled), true);
  m.clickElement(sensorUnbind);
  const sensorDialogText = m.textOf(m.findAll((n) => n.props?.['data-stub-alert-dialog'] === '1')[0]);
  assert.match(sensorDialogText, /Sensor/);
  assert.match(sensorDialogText, new RegExp(REMOTE_REDACTED_LABEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(sensorDialogText.includes(CONTROL_PAUSE_WARNING), false, 'Non-control role must not show Control write-permission warning');
  m.clickElement(findButtonByText(m, /^确认解绑$/)[0]);
  await flushPromises();
  assert.equal(unbindCalls.length, 1);

  // 3. Remote redacted Control viewed from Thin Client: both redacted label and Control pause warning
  m.update({ ...baseProps, sub: controlRemote, localNodeId: THIN_NODE_ID, isThinClient: true });
  m.clickElement(findButtonByText(m, /^解除$/)[0]);
  const remoteCtrlText = m.textOf(m.findAll((n) => n.props?.['data-stub-alert-dialog'] === '1')[0]);
  assert.match(remoteCtrlText, new RegExp(REMOTE_REDACTED_LABEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(remoteCtrlText, new RegExp(CONTROL_PAUSE_WARNING.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  m.clickElement(findButtonByText(m, '取消')[0]);

  // 4. Offline readonly: both replace and unbind disabled
  m.update({ ...baseProps, sub: controlLocal, readonly: true, controlOnline: false });
  assert.equal(Boolean(findButtonByText(m, /^(绑定|更换)$/)[0]?.props?.disabled), true);
  assert.equal(Boolean(findButtonByText(m, /^解除$/)[0]?.props?.disabled), true);

  // 5. Non-regression: unbound per-role, ephemeral, pool member remain enabled
  m.update({ ...baseProps, sub: unboundSub });
  assert.equal(Boolean(findButtonByText(m, /^绑定$/)[0]?.props?.disabled), false);
  m.update({ ...baseProps, sub: ephemeralSub });
  assert.equal(Boolean(findButtonByText(m, /^更换$/)[0]?.props?.disabled), false);
  m.update({ ...baseProps, sub: poolSub });
  assert.equal(Boolean(findButtonByText(m, /^更换$/)[0]?.props?.disabled), false);
  m.unmount();
});

test('AC-1/AC-3 TeamOffice & TeamOfficeMenu: blocks overwrite on !isThisWindow bound per-role (incl. remote redacted), adds unbind AlertDialog, derives readonly from controlOnline', async (t) => {
  const ui = await bundleWtUiModule(
    t,
    `
export { __mount, createElement } from 'react';
export { TooltipProvider } from '@/components/ui/tooltip';
export { TeamOffice } from '@/components/TeamOffice';
`
  );

  const remoteControl = makePerRoleSub({
    id: 'sub:ctrl',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    routeMode: 'per-role',
    conversationId: '',
    windowBound: true,
    nodeId: CENTER_NODE_ID,
    hostId: 'antigravity',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'antigravity',
  });
  const otherLocalSensor = makePerRoleSub({
    id: 'sub:sensor',
    name: 'Sensor',
    unit: 'Sensor',
    role: 'sensor',
    routeMode: 'per-role',
    conversationId: 'conv-sensor-other',
    windowBound: true,
    nodeId: THIN_NODE_ID,
    hostId: 'codex',
    boundNodeId: THIN_NODE_ID,
    boundHostId: 'codex',
  });
  const unboundPlanner = makePerRoleSub({
    id: 'sub:planner',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    routeMode: 'per-role',
    conversationId: '',
    windowBound: false,
  });
  const subsMap = new Map([
    [remoteControl.id, remoteControl],
    [otherLocalSensor.id, otherLocalSensor],
    [unboundPlanner.id, unboundPlanner],
  ]);

  const switchCalls = [];
  const bindDialogCalls = [];
  const unbindCalls = [];
  const baseProps = {
    agents: [
      makeAgentForSub(remoteControl, 'idle'),
      makeAgentForSub(otherLocalSensor, 'idle'),
      makeAgentForSub(unboundPlanner, 'unbound'),
    ],
    blocked: new Set(),
    subscriptions: subsMap,
    channelAccountAvatars: {},
    thisWindow: { convId: 'conv-this-window', source: 'host', identifiedAt: Date.now() },
    localNodeId: THIN_NODE_ID,
    localHostId: 'codex',
    centerNodeId: CENTER_NODE_ID,
    centerHostId: 'antigravity',
    controlOnline: true,
    isThinClient: true,
    conversationTitles: { 'conv-sensor-other': '其他传感器窗' },
    onInspect: () => {},
    onQueue: () => {},
    onOpenRoleDetail: () => {},
    onOpenBindDialog: (target) => bindDialogCalls.push(target),
    onSwitchRole: async (from, to) => switchCalls.push({ from, to }),
    onUnbind: async (target) => unbindCalls.push(target),
  };

  const m = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    baseProps
  );

  const menuTextAll = m.textOf();
  assert.match(menuTextAll, /已绑定至.+请先解绑/, 'Bound !isThisWindow stations must show unbind-first guidance');

  // Verify no active overwrite button exists for Control or Sensor stations
  const overwriteBtns = m.findAll(
    (n) =>
      n.tag === 'button' &&
      !n.props?.disabled &&
      /(?:切换|绑定)本窗口为\s*(Control|Sensor)/.test(m.textOf(n))
  );
  assert.equal(overwriteBtns.length, 0, 'Must not leave active overwrite switch/bind buttons for bound per-role stations');

  // Both remote Control and local-other Sensor must expose 「解除绑定」 menu item
  const unbindMenuItems = findButtonByText(m, /^解除绑定$/);
  assert.equal(unbindMenuItems.length, 2, 'Expected 「解除绑定」 menu item on both bound !isThisWindow per-role stations');
  assert.equal(Boolean(unbindMenuItems[0].props?.disabled), false);
  assert.equal(Boolean(unbindMenuItems[1].props?.disabled), false);

  // Clicking remote Control's 「解除绑定」 opens AlertDialog with redacted label & Control warning
  m.clickElement(unbindMenuItems[0]);
  const alertNode = m.findAll((n) => n.props?.['data-stub-alert-dialog'] === '1')[0];
  assert.ok(alertNode, 'Expected shared AlertDialog when clicking 「解除绑定」 in TeamOfficeMenu');
  const ctrlAlertText = m.textOf(alertNode);
  assert.match(ctrlAlertText, /Control/);
  assert.match(ctrlAlertText, new RegExp(REMOTE_REDACTED_LABEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(ctrlAlertText, new RegExp(CONTROL_PAUSE_WARNING.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // Cancel -> zero calls
  m.clickElement(findButtonByText(m, '取消')[0]);
  await flushPromises();
  assert.equal(unbindCalls.length, 0);

  // Confirm -> 1 call
  m.clickElement(findButtonByText(m, /^解除绑定$/)[0]);
  m.clickElement(findButtonByText(m, /^确认解绑$/)[0]);
  await flushPromises();
  m.settle();
  assert.equal(unbindCalls.length, 1);
  assert.equal(unbindCalls[0].subscriptionId, 'sub:ctrl');
  assert.equal(switchCalls.length, 0);
  assert.equal(bindDialogCalls.length, 0);

  // Unbound Planner station remains bindable when online
  const plannerBind = findButtonByText(m, /^绑定本窗口为 Planner$/);
  assert.equal(plannerBind.length, 1);
  assert.equal(Boolean(plannerBind[0].props?.disabled), false);

  // controlOnline === false derives readonly inside TeamOffice and disables unbind + bind items
  m.update({ ...baseProps, controlOnline: false });
  for (const btn of findButtonByText(m, /^解除绑定$/)) {
    assert.equal(Boolean(btn.props?.disabled), true, 'Unbind menu item must be disabled when controlOnline=false');
  }
  const plannerBindOffline = findButtonByText(m, /^绑定本窗口为 Planner$/)[0];
  if (plannerBindOffline) {
    assert.equal(Boolean(plannerBindOffline.props?.disabled), true, 'Bind menu item must be disabled when controlOnline=false');
  }

  // isThisWindow === true: keeps 「解除本窗口绑定」, disabled when controlOnline=false
  const thisWinControl = makePerRoleSub({
    ...remoteControl,
    conversationId: 'conv-this-window',
    nodeId: THIN_NODE_ID,
    hostId: 'codex',
    boundNodeId: THIN_NODE_ID,
    boundHostId: 'codex',
  });
  m.update({
    ...baseProps,
    agents: [makeAgentForSub(thisWinControl, 'idle')],
    subscriptions: new Map([[thisWinControl.id, thisWinControl]]),
    controlOnline: false,
  });
  const thisWinUnbindOffline = findButtonByText(m, /^解除本窗口绑定$/)[0];
  assert.ok(thisWinUnbindOffline, 'Expected 「解除本窗口绑定」 for isThisWindow station');
  assert.equal(Boolean(thisWinUnbindOffline.props?.disabled), true, 'isThisWindow unbind must be disabled when controlOnline=false');
  m.unmount();
});

test('AC-2/AC-3 WindowBindDialog: guides manual unbind, disables ephemeral/different targets, allows idempotent same-window confirm, surfaces ROLE_ALREADY_BOUND', async (t) => {
  const ui = await bundleWtUiModule(
    t,
    `
export { __mount, createElement } from 'react';
export { WindowBindDialog } from '@/components/WindowBindDialog';
`
  );

  const boundLocalTarget = {
    subscriptionId: 'sub:ctrl',
    memberId: '',
    label: 'Control',
    role: 'control',
    routeMode: 'per-role',
    currentMode: 'bound',
    currentConvId: 'conv-bound-12345678',
    windowBound: true,
    nodeId: CENTER_NODE_ID,
    hostId: 'antigravity',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'antigravity',
  };
  const boundRemoteTarget = {
    ...boundLocalTarget,
    subscriptionId: 'sub:sensor',
    label: 'Sensor',
    role: 'sensor',
    currentConvId: '',
  };
  const unboundTarget = {
    subscriptionId: 'sub:planner',
    memberId: '',
    label: 'Planner',
    role: 'planner',
    routeMode: 'per-role',
    currentMode: 'bound',
    currentConvId: '',
    windowBound: false,
  };

  const calls = { current: 0, fixed: [], ephem: 0 };
  const callUiTool = async (name) => {
    if (name === 'ui_list_conversations') {
      return {
        available: true,
        conversations: [
          { id: 'conv-bound-12345678', title: '原绑定窗', runState: 'idle' },
          { id: 'conv-other-99999999', title: '另一窗口', runState: 'idle' },
        ],
      };
    }
    return { ok: true };
  };

  const m = ui.__mount((p) => ui.createElement(ui.WindowBindDialog, p), {
    target: boundLocalTarget,
    callUiTool,
    onClose: () => {},
    onBindCurrent: () => {
      calls.current += 1;
    },
    onBindFixedId: async (target, convId) => {
      calls.fixed.push({ id: target.subscriptionId, convId });
    },
    onSwitchEphemeral: async () => {
      calls.ephem += 1;
    },
  });
  await flushPromises();
  m.settle();

  assert.match(m.textOf(), /已绑定|请先.*解绑/, 'WindowBindDialog must display top guidance alert for bound per-role target');

  const getConfirmBtn = () => findButtonByText(m, /^(确认|保存中\.\.\.)$/)[0];
  const pickRadio = (val) => {
    const radio = m.findAll((n) => n.tag === 'button' && n.props?.['data-value'] === val)[0];
    if (radio && !radio.props?.disabled) {
      m.clickElement(radio);
    }
    return radio;
  };

  // Current option cannot submit a different window
  const currentRadio = pickRadio('current');
  assert.ok(currentRadio?.props?.disabled || getConfirmBtn()?.props?.disabled, 'Bound per-role must block submitting current different window');

  // Ephemeral option cannot submit
  const ephemRadio = pickRadio('ephemeral');
  assert.ok(ephemRadio?.props?.disabled || getConfirmBtn()?.props?.disabled, 'Bound per-role must block switching directly to ephemeral');

  // Existing with DIFFERENT conversation ID cannot submit
  pickRadio('existing');
  const otherBtn = m.findAll((n) => n.tag === 'button' && /另一窗口/.test(m.textOf(n)))[0];
  assert.ok(otherBtn, 'Expected other conversation option');
  m.clickElement(otherBtn);
  assert.equal(Boolean(getConfirmBtn()?.props?.disabled), true, 'Bound per-role must disable confirm for a different existing conversation');

  // Existing with SAME conversation ID allows idempotent confirm
  const sameBtn = m.findAll((n) => n.tag === 'button' && /原绑定窗/.test(m.textOf(n)))[0];
  assert.ok(sameBtn, 'Expected same bound conversation option');
  m.clickElement(sameBtn);
  assert.equal(Boolean(getConfirmBtn()?.props?.disabled), false, 'Bound per-role must allow idempotent confirm for the exact same bound window');
  m.clickElement(getConfirmBtn());
  await flushPromises();
  assert.deepEqual(calls.fixed, [{ id: 'sub:ctrl', convId: 'conv-bound-12345678' }]);
  assert.equal(calls.current, 0);
  assert.equal(calls.ephem, 0);

  // Remote redacted bound target: cannot submit manual other ID, ephemeral, or current
  m.update({
    target: boundRemoteTarget,
    callUiTool,
    onClose: () => {},
    onBindCurrent: () => {},
    onBindFixedId: async () => {},
    onSwitchEphemeral: async () => {},
  });
  await flushPromises();
  m.settle();
  const remoteCurrentRadio = pickRadio('current');
  assert.ok(remoteCurrentRadio?.props?.disabled || getConfirmBtn()?.props?.disabled, 'Remote redacted bound per-role must block current window submit');
  const remoteEphemRadio = pickRadio('ephemeral');
  assert.ok(remoteEphemRadio?.props?.disabled || getConfirmBtn()?.props?.disabled, 'Remote redacted bound per-role must block ephemeral submit');
  pickRadio('existing');
  const manualToggle = findButtonByText(m, /手动输入对话 ID/)[0];
  assert.ok(manualToggle, 'Expected manual conversation ID toggle for remote redacted target');
  m.clickElement(manualToggle);
  const manualInput = m.findAll((n) => n.tag === 'input')[0];
  assert.ok(manualInput, 'Expected manual conversation ID input');
  m.changeValue(manualInput, 'conv-other-99999999');
  assert.equal(Boolean(getConfirmBtn()?.props?.disabled), true, 'Remote redacted bound per-role must block submitting a different conversation ID');

  // Concurrent race ROLE_ALREADY_BOUND displays structured error message
  m.update({
    target: unboundTarget,
    callUiTool,
    onClose: () => {},
    onBindCurrent: () => {},
    onBindFixedId: async () => {
      throw Object.assign(new Error('Role "Planner" is already bound'), {
        code: 'ROLE_ALREADY_BOUND',
        boundNodeId: CENTER_NODE_ID,
        boundHostId: 'antigravity',
        boundWindow: 'conv-race',
      });
    },
    onSwitchEphemeral: async () => {},
  });
  await flushPromises();
  m.settle();
  pickRadio('existing');
  const raceConv = m.findAll((n) => n.tag === 'button' && /另一窗口/.test(m.textOf(n)))[0];
  m.clickElement(raceConv);
  m.clickElement(getConfirmBtn());
  await flushPromises();
  m.settle();
  const raceText = m.textOf();
  assert.match(raceText, /antigravity/, 'Structured ROLE_ALREADY_BOUND error must show bound host');
  assert.match(raceText, /conv-race/, 'Structured ROLE_ALREADY_BOUND error must show bound window prefix');
  assert.match(raceText, /解绑/, 'Structured ROLE_ALREADY_BOUND error must guide user to unbind');
  m.unmount();
});

test('AC-2/AC-3 RoleSettingsForm: locks routeMode, conversationId, and HostTargetSelect for ALL bound per-role subs while keeping non-binding fields editable', async (t) => {
  const ui = await bundleWtUiModule(
    t,
    `
export { __mount, createElement } from 'react';
export { RoleSettingsForm } from '@/components/RoleSettingsForm';
`
  );

  const localBoundSub = makePerRoleSub({
    id: 'sub:ctrl',
    name: 'Control',
    role: 'control',
    routeMode: 'per-role',
    conversationId: 'conv-local-12345678',
    windowBound: true,
    nodeId: CENTER_NODE_ID,
    hostId: 'antigravity',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'antigravity',
  });
  const legacyLocalBoundSub = makePerRoleSub({
    id: 'sub:legacy',
    name: 'Sensor',
    role: 'sensor',
    routeMode: 'per-role',
    conversationId: 'conv-legacy-87654321',
    nodeId: CENTER_NODE_ID,
    hostId: 'codex',
  });
  const remoteBoundSub = makePerRoleSub({
    id: 'sub:remote',
    name: 'RemoteControl',
    role: 'control',
    routeMode: 'per-role',
    conversationId: '',
    windowBound: true,
    nodeId: CENTER_NODE_ID,
    hostId: 'antigravity',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'antigravity',
  });
  const unboundSub = makePerRoleSub({
    id: 'sub:planner',
    name: 'Planner',
    role: 'planner',
    routeMode: 'per-role',
    conversationId: '',
    windowBound: false,
  });
  const ephemeralSub = makePerRoleSub({
    id: 'sub:ephem',
    name: 'Judge',
    role: 'judge',
    routeMode: 'ephemeral',
  });
  const poolSub = makePerRoleSub({
    id: 'sub:pool',
    name: 'WorkerPool',
    role: 'worker',
    routeMode: 'pool',
    poolMembers: [],
  });

  const saved = [];
  const baseProps = {
    repos: ['acme/alpha'],
    controlNodeId: CENTER_NODE_ID,
    hostRuntimes: [
      { nodeId: CENTER_NODE_ID, hostId: 'antigravity', online: true, status: 'online' },
      { nodeId: CENTER_NODE_ID, hostId: 'codex', online: true, status: 'online' },
    ],
    readonly: false,
    onSave: async (payload) => saved.push(payload),
    onDelete: async () => {},
  };

  for (const sub of [localBoundSub, legacyLocalBoundSub, remoteBoundSub]) {
    saved.length = 0;
    const m = ui.__mount((p) => ui.createElement(ui.RoleSettingsForm, p), { ...baseProps, sub });
    const routeTrigger = m.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '路由模式')[0];
    const hostTrigger = m.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '执行宿主目标')[0];
    const convInput = m.findAll((n) => n.tag === 'input' && n.props?.value === sub.conversationId)[0];

    assert.equal(Boolean(routeTrigger?.props?.disabled), true, `${sub.id}: routeMode select must be locked`);
    assert.equal(Boolean(hostTrigger?.props?.disabled), true, `${sub.id}: HostTargetSelect must be locked`);
    assert.equal(Boolean(convInput?.props?.readOnly || convInput?.props?.disabled), true, `${sub.id}: conversationId input must be locked`);

    // Non-binding field (model / description) stays editable and savable
    const modelInput = m.findAll((n) => n.tag === 'input' && n.props?.placeholder === 'inherit / pro / flash')[0];
    assert.ok(modelInput, 'Expected model input');
    assert.equal(Boolean(modelInput.props?.disabled || modelInput.props?.readOnly), false);
    m.changeValue(modelInput, 'pro');

    const form = m.findAll((n) => n.tag === 'form')[0];
    m.submitForm(form);
    await flushPromises();
    assert.equal(saved.length, 1, 'Expected non-binding edits to save cleanly');
    assert.equal(saved[0].model, 'pro');
    assert.equal(saved[0].routeMode, 'per-role');
    assert.equal(saved[0].conversationId, sub.conversationId);
    assert.equal(saved[0].nodeId, sub.nodeId);
    assert.equal(saved[0].hostId, sub.hostId);
    m.unmount();
  }

  // Non-regression: unbound per-role, ephemeral, and pool keep routeMode and host target unlocked
  for (const sub of [unboundSub, ephemeralSub, poolSub]) {
    const mOpen = ui.__mount((p) => ui.createElement(ui.RoleSettingsForm, p), { ...baseProps, sub });
    const openRoute = mOpen.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '路由模式')[0];
    const openHost = mOpen.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '执行宿主目标')[0];
    assert.equal(Boolean(openRoute?.props?.disabled), false, `${sub.id}: routeMode must remain unlocked`);
    assert.equal(Boolean(openHost?.props?.disabled), false, `${sub.id}: host target must remain unlocked`);
    mOpen.unmount();
  }
});

test('AC-2/AC-3 useWindowHandshake: preserves ROLE_ALREADY_BOUND metadata without entering bindingWait and reports pending unbind accurately', async (t) => {
  const ui = await bundleWtUiModule(
    t,
    `
export { __mount, createElement } from 'react';
export { useWindowHandshake } from '@/hooks/useWindowHandshake';
`
  );

  const toasts = [];
  const errors = [];
  const sendCalls = [];
  let toolImpl = async () => ({ ok: true });
  let latestApi = null;

  function Harness() {
    const api = ui.useWindowHandshake({
      state: {
        config: {
          version: 1,
          subscriptions: [],
        },
        conversationTitles: {},
        localNodeId: THIN_NODE_ID,
        controlMode: 'thin-client',
        hostInfo: { id: 'codex', name: 'Codex' },
      },
      activeScopeKey: SCOPE_ALPHA,
      activeRepo: 'acme/alpha',
      thisWindow: { convId: 'conv-current-9999', source: 'host', identifiedAt: Date.now() },
      appRef: {
        current: {
          async sendMessage(msg) {
            sendCalls.push(msg);
            return { isError: false };
          },
        },
      },
      paneNonceRef: { current: 'nonce-1' },
      paneIdentifiedConvRef: { current: null },
      verifiedConvIdRef: { current: 'conv-current-9999' },
      setPaneIdentifiedConv: () => {},
      setErrorMsg: (msg) => errors.push(msg),
      setChangingRepo: () => {},
      onOpenRoleDetailById: () => {},
      onCloseActivitySheet: () => {},
      beginBusy: () => 1,
      endBusy: () => {},
      callUiTool: (...args) => toolImpl(...args),
      applyNextState: () => {},
      toast: (opts) => toasts.push(opts),
    });
    latestApi = api;
    return null;
  }

  const m = ui.__mount(Harness, {});
  const target = {
    subscriptionId: 'sub:ctrl',
    memberId: '',
    label: 'Control',
    role: 'control',
    routeMode: 'per-role',
    currentMode: 'bound',
    currentConvId: '',
    windowBound: true,
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'antigravity',
  };

  // 1. handleSwitchWindowMode preserves structured ROLE_ALREADY_BOUND fields
  toolImpl = async () => ({
    ok: false,
    code: 'ROLE_ALREADY_BOUND',
    errorCode: 'ROLE_ALREADY_BOUND',
    role: 'control',
    subscriptionId: 'sub:ctrl',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'antigravity',
    boundWindow: 'conv-old',
    error: 'Role "Control" is already bound (antigravity); unbind it before rebinding or changing mode.',
  });
  let caughtErr = null;
  try {
    await latestApi.handleSwitchWindowMode(target, 'bound', 'conv-current-9999');
  } catch (err) {
    caughtErr = err;
  }
  m.settle();
  assert.ok(caughtErr, 'Expected handleSwitchWindowMode to reject on ROLE_ALREADY_BOUND');
  assert.equal(caughtErr.code, 'ROLE_ALREADY_BOUND', 'Must preserve code on rejected error');
  assert.equal(caughtErr.boundNodeId, CENTER_NODE_ID, 'Must preserve boundNodeId');
  assert.equal(caughtErr.boundHostId, 'antigravity', 'Must preserve boundHostId');
  assert.equal(caughtErr.boundWindow, 'conv-old', 'Must preserve boundWindow');
  assert.equal(latestApi.bindingWait, null, 'Must not enter bindingWait on ROLE_ALREADY_BOUND');
  assert.equal(toasts.at(-1)?.variant, 'destructive');
  assert.match(String(toasts.at(-1)?.description || ''), /antigravity/);
  assert.match(String(toasts.at(-1)?.description || ''), /conv-old/);

  // 2. startBindCurrentHandshake on known window does not enter bindingWait or send message
  toasts.length = 0;
  try {
    await latestApi.startBindCurrentHandshake(target);
  } catch (err) {
    caughtErr = err;
  }
  m.settle();
  assert.equal(latestApi.bindingWait, null, 'startBindCurrentHandshake must not enter bindingWait when blocked');
  assert.equal(sendCalls.length, 0, 'Must not send handshake message on ROLE_ALREADY_BOUND rejection');

  // 3. handleUnbind with pending: true (with or without pendingRebind) must NOT toast 「已解除」 or 「自动切换」
  toasts.length = 0;
  errors.length = 0;
  toolImpl = async () => ({
    ok: true,
    pending: true,
    pendingRebind: {
      subscriptionId: 'sub:ctrl',
      memberId: '',
      scopeKey: SCOPE_ALPHA,
      targetNodeId: '',
      targetHostId: '',
      targetConversationId: '',
      windowMode: 'unbind',
      requestedAtMs: Date.now(),
      revision: 1,
      reason: 'busy',
    },
  });
  await latestApi.handleUnbind(target);
  m.settle();
  const pendingToastText =
    typeof toasts.at(-1) === 'string'
      ? toasts.at(-1)
      : `${toasts.at(-1)?.title || ''} ${toasts.at(-1)?.description || ''}`;
  assert.doesNotMatch(pendingToastText, /已解除/, 'Pending unbind must not falsely report 已解除');
  assert.doesNotMatch(pendingToastText, /空闲后自动切换/, 'Pending unbind must use unbind copy, not switch copy');
  assert.match(pendingToastText, new RegExp(PENDING_UNBIND_COPY));

  // 3b. handleUnbind with noop: true preserves pending-rebind clear toast
  toasts.length = 0;
  toolImpl = async () => ({ ok: true, pending: false, noop: true });
  await latestApi.handleUnbind(target);
  m.settle();
  const unbindNoopText =
    typeof toasts.at(-1) === 'string'
      ? toasts.at(-1)
      : `${toasts.at(-1)?.title || ''} ${toasts.at(-1)?.description || ''}`;
  assert.match(unbindNoopText, /目标绑定未变化，已清除待生效切换/);
  assert.doesNotMatch(unbindNoopText, /已解除/);

  // 3c. handleSwitchWindowMode preserves pending:true and noop:true toasts alongside ROLE_ALREADY_BOUND
  toasts.length = 0;
  toolImpl = async () => ({
    ok: true,
    pending: true,
    pendingRebind: {
      subscriptionId: 'sub:ctrl',
      memberId: '',
      scopeKey: SCOPE_ALPHA,
      targetNodeId: THIN_NODE_ID,
      targetHostId: 'codex',
      targetConversationId: 'conv-current-9999',
      windowMode: 'bound',
      requestedAtMs: Date.now(),
      revision: 2,
      reason: 'busy',
    },
  });
  await latestApi.handleSwitchWindowMode(target, 'bound', 'conv-current-9999');
  m.settle();
  const switchPendingText =
    typeof toasts.at(-1) === 'string'
      ? toasts.at(-1)
      : `${toasts.at(-1)?.title || ''} ${toasts.at(-1)?.description || ''}`;
  assert.match(switchPendingText, /「待生效 -> codex」已进入待生效队列，空闲后自动切换/);

  toasts.length = 0;
  toolImpl = async () => ({ ok: true, pending: false, noop: true });
  await latestApi.handleSwitchWindowMode(target, 'bound', 'conv-current-9999');
  m.settle();
  const switchNoopText =
    typeof toasts.at(-1) === 'string'
      ? toasts.at(-1)
      : `${toasts.at(-1)?.title || ''} ${toasts.at(-1)?.description || ''}`;
  assert.match(switchNoopText, /目标绑定未变化，已清除待生效切换/);

  // 4. handleUnbind immediate success keeps 「已解除」
  toasts.length = 0;
  toolImpl = async () => ({ ok: true });
  await latestApi.handleUnbind(target);
  m.settle();
  const doneToastText =
    typeof toasts.at(-1) === 'string'
      ? toasts.at(-1)
      : `${toasts.at(-1)?.title || ''} ${toasts.at(-1)?.description || ''}`;
  assert.match(doneToastText, /已解除 Control 的窗口绑定/);

  // 5. handleUnbind receiving ROLE_ALREADY_BOUND shows structured error
  toasts.length = 0;
  errors.length = 0;
  toolImpl = async () => ({
    ok: false,
    code: 'ROLE_ALREADY_BOUND',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'antigravity',
    boundWindow: 'conv-old',
    error: 'Role "Control" is already bound',
  });
  await latestApi.handleUnbind(target);
  m.settle();
  assert.match(String(errors.at(-1) || ''), /antigravity/);
  assert.match(String(toasts.at(-1)?.description || ''), /antigravity/);
  m.unmount();
});

test('AC-1 TeamSheet: clicking bound remote or offline per-role row opens RoleDetailSheet', async (t) => {
  const ui = await bundleWtUiModule(
    t,
    `
export { __mount, createElement } from 'react';
export { TeamSheet } from '@/components/TeamSheet';
`
  );

  const remoteSub = makePerRoleSub({
    id: 'sub:ctrl',
    name: 'Control',
    role: 'control',
    routeMode: 'per-role',
    conversationId: '',
    windowBound: true,
    nodeId: CENTER_NODE_ID,
    hostId: 'antigravity',
    boundNodeId: CENTER_NODE_ID,
    boundHostId: 'antigravity',
  });
  const offlineSub = makePerRoleSub({
    id: 'sub:sensor',
    name: 'Sensor',
    role: 'sensor',
    routeMode: 'per-role',
    conversationId: 'conv-offline-1234',
    windowBound: true,
    nodeId: 'node:dead99998888',
    hostId: 'codex',
  });

  const opened = [];
  let closed = 0;
  const m = ui.__mount((p) => ui.createElement(ui.TeamSheet, p), {
    open: true,
    onOpenChange: (open) => {
      if (!open) closed += 1;
    },
    subscriptions: [remoteSub, offlineSub],
    bindingWait: null,
    thisWindow: { convId: '', source: '', identifiedAt: 0 },
    thisWindowHasRole: false,
    conversationTitles: {},
    hostRuntimes: [{ nodeId: 'node:dead99998888', hostId: 'codex', online: false, status: 'offline' }],
    centerNodeId: CENTER_NODE_ID,
    centerHostId: 'antigravity',
    controlOnline: true,
    onBindThisWindow: () => {},
    onOpenBindDialog: () => {},
    onOpenRoleDetail: (sub) => opened.push(sub.id),
    onOpenCreateCustom: () => {},
  });

  const rows = m.findAll((n) => typeof n.props?.onClick === 'function' && /Control|Sensor/.test(m.textOf(n)));
  assert.ok(rows.length >= 2, 'Expected clickable rows for remote and offline per-role subscriptions');
  m.clickElement(rows[0]);
  m.clickElement(rows[1]);
  assert.deepEqual(opened, ['sub:ctrl', 'sub:sensor']);
  assert.equal(closed, 2);
  m.unmount();
});
