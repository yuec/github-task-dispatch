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

function makeTempEnv(prefix = 'gtd-slice-b-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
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
const OpenableRoot = ({ open, onOpenChange, children, ...rest }) => {
  const content = typeof children === 'function' ? children() : children;
  return React.createElement(
    DialogValueCtx.Provider,
    { value: { onOpenChange: onOpenChange || (() => {}), open: Boolean(open) } },
    React.createElement('div', { 'data-stub-openable': '1', ...rest }, content)
  );
};
export const Provider = ({ children }) => React.createElement(React.Fragment, null, children);
export const Portal = ({ children }) => React.createElement(React.Fragment, null, children);
export const Overlay = makeEl('div', { 'data-stub-overlay': '1' });
export const Content = React.forwardRef(({ children, onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown, onPointerDownOutside, onInteractOutside, sideOffset, align, side, position, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  if (ctx?.open === false) return null;
  return React.createElement('div', { 'data-stub-content': '1', ...props, ref }, children);
});
export const Trigger = React.forwardRef(({ asChild, children, onClick, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  const handleClick = (e) => {
    onClick?.(e);
    ctx?.onOpenChange?.(!ctx.open);
  };
  return renderSlotOrTag('button', { type: 'button', 'data-stub-trigger': '1', asChild, children, ...props, onClick: handleClick }, ref);
});
export const Close = makeEl('button', { type: 'button', 'data-stub-close': '1' });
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

async function loadSliceBUiHarness(tempDir) {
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
      let inst = instances.get(key);
      if (!inst || inst.type !== node.type) {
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
    tree = renderNode(createElement(Component, currentProps), 'root', null);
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

  function submitForm(el) {
    el.props?.onSubmit?.({ preventDefault() {} });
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
    submitForm,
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
export function jsxDEV(type, props, key) {
  return createElement(type, key !== undefined ? { ...props, key } : props);
}
`;

  fs.writeFileSync(
    entryPath,
    `
export { __mount, createElement } from 'react';
export { TooltipProvider } from '@/components/ui/tooltip';
export { BossDesk } from '@/components/BossDesk';
export { TeamOffice } from '@/components/TeamOffice';
export { resolveRepoAgentStates } from '@/lib/status';
export { RoleSettingsForm } from '@/components/RoleSettingsForm';
export { RoleDetailSheet } from '@/components/RoleDetailSheet';
export { WindowBindDialog } from '@/components/WindowBindDialog';
export { TeamSheet } from '@/components/TeamSheet';
export { NextStepCard } from '@/components/NextStepCard';
export { ActivityView } from '@/components/ActivityView';
export { buildRoleBindTarget } from '@/lib/status';
`,
    'utf8'
  );

  const reactShimSrc = fs.readFileSync(reactShimPath, 'utf8');
  const shimAliasPlugin = {
    name: 'react-shim',
    setup(build) {
      build.onResolve({ filter: /^react$/ }, () => ({
        path: 'react-shim',
        namespace: 'test-react-shim',
      }));
      build.onResolve({ filter: /^react\/jsx-runtime$|^react\/jsx-dev-runtime$/ }, () => ({
        path: 'jsx-runtime-shim',
        namespace: 'test-jsx-runtime',
      }));
      build.onLoad({ filter: /.*/, namespace: 'test-react-shim' }, () => ({
        contents: reactShimSrc,
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'test-jsx-runtime' }, () => ({
        contents: jsxRuntimeSrc,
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

test('P1-2: RoleSettingsForm syncs background conversationId and poolMembers bindings when untouched, without overwriting manual binding edits', async () => {
  const env = makeTempEnv('gtd-sliceb-p12-');
  try {
    const ui = await loadSliceBUiHarness(env.dir);

    // 1. per-role: user edits rule labels/name while background binding updates conversationId
    const perRoleInitial = makeSub('acme/alpha', 'Control', 'control', {
      routeMode: 'per-role',
      conversationId: '',
      rules: { allLabels: ['stage:spec'] },
    });
    const saved = [];
    const mounted = ui.__mount((props) => ui.createElement(ui.RoleSettingsForm, props), {
      sub: perRoleInitial,
      repos: ['acme/alpha'],
      onSave: async (payload) => {
        saved.push(payload);
      },
      onDelete: async () => {},
    });

    const nameInput = mounted.findAll((el) => el.tag === 'input' && el.props?.value === 'Control')[0];
    mounted.changeValue(nameInput, 'Control Edited');

    // Background polling / window_handshake binds conversationId to conv-live-1
    const perRolePolled = {
      ...structuredClone(perRoleInitial),
      conversationId: 'conv-live-1',
    };
    mounted.update({
      sub: perRolePolled,
      repos: ['acme/alpha'],
      onSave: async (payload) => {
        saved.push(payload);
      },
      onDelete: async () => {},
    });

    assert.ok(
      mounted.findAll((el) => el.tag === 'input' && el.props?.value === 'Control Edited').length === 1,
      'Unsaved display name must stay intact when background binding updates'
    );
    assert.ok(
      mounted.findAll((el) => el.tag === 'input' && el.props?.value === 'conv-live-1').length === 1,
      'Untouched conversationId must sync to latest external binding'
    );

    mounted.submitForm(mounted.findAll((el) => el.tag === 'form')[0]);
    await new Promise((r) => setTimeout(r, 15));
    mounted.settle();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].name, 'Control Edited');
    assert.equal(saved[0].conversationId, 'conv-live-1');

    // Bound per-role sub locks conversationId as readOnly; manual dirty protection applies to unbound per-role edits
    const boundConvInput = mounted.findAll((el) => el.tag === 'input' && el.props?.value === 'conv-live-1')[0];
    assert.equal(Boolean(boundConvInput?.props?.readOnly), true, 'Bound per-role conversationId must be readOnly');
    mounted.unmount();

    const perRoleUnbound = makeSub('acme/alpha', 'Planner', 'planner', {
      id: 'sub:acme__alpha:planner',
      routeMode: 'per-role',
      conversationId: '',
      rules: { allLabels: ['stage:plan'] },
    });
    const unboundMounted = ui.__mount((props) => ui.createElement(ui.RoleSettingsForm, props), {
      sub: perRoleUnbound,
      repos: ['acme/alpha'],
      onSave: async (payload) => {
        saved.push(payload);
      },
      onDelete: async () => {},
    });
    const convInput = unboundMounted.findAll(
      (el) => el.tag === 'input' && el.props?.placeholder === 'UUID / conversation_id'
    )[0];
    unboundMounted.changeValue(convInput, 'conv-manual-override');

    unboundMounted.update({
      sub: { ...structuredClone(perRoleUnbound), conversationId: 'conv-polled-other' },
      repos: ['acme/alpha'],
      onSave: async (payload) => {
        saved.push(payload);
      },
      onDelete: async () => {},
    });
    assert.ok(
      unboundMounted.findAll((el) => el.tag === 'input' && el.props?.value === 'conv-manual-override').length === 1,
      'Manually edited conversationId must not be overwritten by polling'
    );
    unboundMounted.unmount();

    // 2. pool: user edits Worker-A caps while Worker-B binds in background
    const poolInitial = makeSub('acme/alpha', 'Worker Pool', 'worker', {
      id: 'sub:acme__alpha:worker-pool',
      routeMode: 'pool',
      poolMembers: [
        {
          memberId: 'worker-a',
          unit: 'Worker-A',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'inherit',
          fallbackModels: ['flash'],
          modelFamily: '',
          capabilities: ['frontend'],
          maxConcurrent: 1,
          enabled: true,
        },
        {
          memberId: 'worker-b',
          unit: 'Worker-B',
          windowMode: 'bound',
          conversationId: '',
          model: 'inherit',
          fallbackModels: ['flash'],
          modelFamily: '',
          capabilities: ['backend'],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    });

    const poolSaved = [];
    const poolMounted = ui.__mount((props) => ui.createElement(ui.RoleSettingsForm, props), {
      sub: poolInitial,
      repos: ['acme/alpha'],
      onSave: async (payload) => {
        poolSaved.push(payload);
      },
      onDelete: async () => {},
    });

    const capsA = poolMounted.findAll((el) => el.tag === 'input' && el.props?.value === 'frontend')[0];
    poolMounted.changeValue(capsA, 'frontend, ui');

    const poolPolled = structuredClone(poolInitial);
    poolPolled.poolMembers[1].conversationId = 'conv-wb-bound';
    poolPolled.poolMembers[1].windowMode = 'bound';

    poolMounted.update({
      sub: poolPolled,
      repos: ['acme/alpha'],
      onSave: async (payload) => {
        poolSaved.push(payload);
      },
      onDelete: async () => {},
    });

    poolMounted.submitForm(poolMounted.findAll((el) => el.tag === 'form')[0]);
    await new Promise((r) => setTimeout(r, 15));
    poolMounted.settle();

    assert.equal(poolSaved.length, 1);
    assert.deepEqual(poolSaved[0].poolMembers[0].capabilities, ['frontend', 'ui']);
    assert.equal(poolSaved[0].poolMembers[1].conversationId, 'conv-wb-bound');
    assert.equal(poolSaved[0].poolMembers[1].windowMode, 'bound');
    poolMounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('P1-6(2) & P3-1: RoleSettingsForm adds 360px flex-wrap/min-w-0/shrink-0 classes on Pool row and associates Switch/Checkbox with Label htmlFor and aria-label', async () => {
  const env = makeTempEnv('gtd-sliceb-form-a11y-');
  try {
    const ui = await loadSliceBUiHarness(env.dir);
    const poolSub = makeSub('acme/alpha', 'Worker Pool', 'worker', {
      routeMode: 'pool',
      poolMembers: [
        {
          memberId: 'worker-a',
          unit: 'Worker-A',
          windowMode: 'bound',
          conversationId: 'conv-wa',
          model: 'inherit',
          fallbackModels: ['flash'],
          modelFamily: '',
          capabilities: ['ts'],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    });

    const mounted = ui.__mount((props) => ui.createElement(ui.RoleSettingsForm, props), {
      sub: poolSub,
      repos: ['acme/alpha'],
      onSave: async () => {},
      onDelete: async () => {},
    });

    // Pool member row responsive classes
    const wrapRows = mounted.findAll(
      (el) =>
        el.tag === 'div' &&
        String(el.props?.className || '').includes('flex-wrap') &&
        mounted.findAll((c) => c.tag === 'button' && c.props?.['aria-label'] === '移除成员', el).length === 1
    );
    assert.equal(wrapRows.length, 1, 'Pool member row must have flex-wrap');

    const convInput = mounted.findAll((el) => el.tag === 'input' && el.props?.value === 'conv-wa')[0];
    assert.ok(String(convInput.props?.className || '').includes('min-w-0'), 'Pool Conversation ID input must include min-w-0');

    const removeBtn = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '移除成员')[0];
    assert.ok(String(removeBtn.props?.className || '').includes('shrink-0'), 'Pool remove button must include shrink-0');

    // Switch htmlFor + aria-label association
    const switches = mounted.findAll((el) => el.tag === 'button' && el.props?.role === 'switch');
    assert.equal(switches.length, 2);
    for (const sw of switches) {
      assert.ok(sw.props?.id, 'Switch must have an id');
      assert.ok(sw.props?.['aria-label'], 'Switch must have aria-label');
      const matchingLabels = mounted.findAll(
        (el) => el.tag === 'label' && el.props?.htmlFor === sw.props.id
      );
      assert.equal(matchingLabels.length, 1, `Switch ${sw.props['aria-label']} must have matching Label htmlFor`);
    }

    // Checkbox htmlFor + aria-label association
    const checkboxes = mounted.findAll((el) => el.tag === 'button' && el.props?.role === 'checkbox');
    assert.equal(checkboxes.length, 7);
    for (const cb of checkboxes) {
      assert.ok(cb.props?.id, 'Checkbox must have an id');
      assert.ok(cb.props?.['aria-label'], 'Checkbox must have aria-label');
      const matchingLabels = mounted.findAll(
        (el) => el.tag === 'label' && el.props?.htmlFor === cb.props.id
      );
      assert.equal(matchingLabels.length, 1, `Checkbox ${cb.props['aria-label']} must have matching Label htmlFor`);
    }
    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('P2-5: WindowBindDialog disables current RadioCard when currentPaneUnavailable=true and renders error + Retry button when ui_list_conversations fails', async () => {
  const env = makeTempEnv('gtd-sliceb-wbd-');
  try {
    const ui = await loadSliceBUiHarness(env.dir);
    const sub = makeSub('acme/alpha', 'Planner', 'planner', { conversationId: '' });
    const target = ui.buildRoleBindTarget(sub);

    let listAttempts = 0;
    const mounted = ui.__mount((props) => ui.createElement(ui.WindowBindDialog, props), {
      target,
      currentWindowOccupiedBy: '',
      currentPaneUnavailable: true,
      callUiTool: async (name) => {
        if (name === 'ui_list_conversations') {
          listAttempts += 1;
          if (listAttempts === 1) {
            throw new Error('Antigravity LS offline');
          }
          return {
            available: true,
            conversations: [{ id: 'conv-recovered', title: 'Recovered Window', runState: 'idle' }],
          };
        }
        return {};
      },
      onClose: () => {},
      onBindCurrent: () => {},
      onBindFixedId: async () => {},
      onSwitchEphemeral: async () => {},
    });

    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();

    // 1. current option must be disabled
    const currentRadioBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-value'] === 'current'
    )[0];
    assert.ok(currentRadioBtn, 'Current RadioGroupItem button should exist');
    assert.equal(currentRadioBtn.props?.disabled, true, 'Current RadioCard item must be disabled when currentPaneUnavailable=true');

    // 2. listError must render Alert + 重试 button
    assert.ok(mounted.textOf().includes('Antigravity LS offline'), 'Must show list error message');
    const retryBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '重试'
    )[0];
    assert.ok(retryBtn, 'Must render 重试 button when ui_list_conversations fails');

    // 3. Clicking 重试 re-fetches and renders recovered conversations
    mounted.clickElement(retryBtn);
    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();

    assert.equal(listAttempts, 2);
    assert.ok(mounted.textOf().includes('Recovered Window'), 'Must display conversations after retry succeeds');
    assert.equal(mounted.textOf().includes('Antigravity LS offline'), false);
    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('P1-6(1) & P3-3: BossDesk compacts Slack pill on narrow layout and TeamOffice hover menus filter disabled/active-pane/notify-only roles & mount per pool member', async () => {
  const env = makeTempEnv('gtd-sliceb-office-');
  try {
    const ui = await loadSliceBUiHarness(env.dir);

    const controlSub = makeSub('acme/alpha', 'Control', 'control', {
      conversationId: 'conv-ctrl',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acc-1',
        channelId: 'C123',
        channelName: 'ctrl-very-long-channel-name',
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    });
    const plannerSub = makeSub('acme/alpha', 'Planner', 'planner', {
      routeMode: 'ephemeral',
      conversationId: '',
    });
    const sensorSub = makeSub('acme/alpha', 'Sensor', 'sensor', {
      routeMode: 'active-pane',
      conversationId: '',
    });
    const notifySub = makeSub('acme/alpha', 'Notifier', 'custom', {
      routeMode: 'notify-only',
      conversationId: '',
    });
    const disabledRole = makeSub('acme/alpha', 'DisabledRole', 'custom', {
      enabled: false,
      routeMode: 'per-role',
      conversationId: '',
    });
    const poolSub = makeSub('acme/alpha', 'Worker Pool', 'worker', {
      routeMode: 'pool',
      poolMembers: [
        {
          memberId: 'w-a',
          unit: 'Worker-A',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
        {
          memberId: 'w-unbound',
          unit: 'Worker-Unbound',
          windowMode: 'bound',
          conversationId: '',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
        {
          memberId: 'w-disabled',
          unit: 'Worker-Disabled',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: false,
        },
      ],
    });
    const subsList = [controlSub, plannerSub, sensorSub, notifySub, disabledRole, poolSub];
    const channelAccounts = [
      {
        id: 'acc-1',
        provider: 'slack',
        label: 'Bot',
        workspaceId: 'T1',
        workspaceName: 'WS',
        accountId: 'U1',
        botId: 'B1',
        accountName: 'bot',
        scopes: [],
        tokenMask: 'xoxb-***',
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    // 1. BossDesk compacts Slack pill classes for 360px
    const bossMounted = ui.__mount(
      (props) =>
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.BossDesk, props)
        ),
      {
        subscription: controlSub,
        preview: null,
        inbox: [],
        todos: [],
        channelCursors: [],
        channelRuntimeStatus: {},
        channelAccounts,
        onOpenChannel: () => {},
        onOpenChannelSettings: () => {},
        onOpenInbox: () => {},
        onOpenTodo: () => {},
      }
    );

    const slackPillBtn = bossMounted.findAll(
      (el) => el.tag === 'button' && String(el.props?.['aria-label'] || '').includes('Slack 渠道')
    )[0];
    assert.ok(slackPillBtn, 'BossDesk Slack pill button should exist');
    const pillBtnCls = String(slackPillBtn.props?.className || '');
    assert.ok(pillBtnCls.includes('min-w-0'), 'Slack pill button must use min-w-0 for 360px shrinking');
    assert.equal(pillBtnCls.includes('shrink-0'), false, 'Slack pill button must NOT use shrink-0 so it yields on 360px');
    const pillText = bossMounted.findAll(
      (el) => el.tag === 'span' && bossMounted.textOf(el).includes('#ctrl-very-long-channel-name'),
      slackPillBtn
    )[0];
    assert.ok(pillText);
    assert.ok(String(pillText.props?.className || '').includes('min-w-0'), 'Slack pill text must use min-w-0');
    assert.ok(String(pillText.props?.className || '').includes('truncate'), 'Slack pill text must truncate');
    bossMounted.unmount();

    // 2. TeamOffice renders 管理团队 badge, warm-glow 本窗 marker, and per-desk hover menus
    const agentStates = ui.resolveRepoAgentStates({
      repo: 'acme/alpha',
      subscriptions: subsList,
      tasks: [],
    });
    const officeMounted = ui.__mount(
      () =>
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.TeamOffice, {
            agents: agentStates,
            blocked: new Set(),
            subscriptions: new Map(subsList.map((s) => [s.id, s])),
            channelAccountAvatars: {},
            onInspect: () => {},
            onQueue: () => {},
            thisWindow: { convId: 'conv-ctrl', source: 'host', identifiedAt: 0 },
            conversationTitles: { 'conv-ctrl': 'Control Window' },
            onOpenTeam: () => {},
            onIdentify: () => {},
            onSwitchRole: () => {},
            onUnbind: () => {},
            onOpenHumanChannel: () => {},
            onOpenRoleDetail: () => {},
            onOpenBindDialog: () => {},
          })
        ),
      {}
    );

    const teamBtn = officeMounted.findAll(
      (el) => el.tag === 'button' && String(el.props?.['aria-label'] || '').includes('管理团队')
    )[0];
    assert.ok(teamBtn, '管理团队 button should exist in TeamOffice header');
    assert.ok(officeMounted.textOf(teamBtn).includes('1'), '管理团队 badge must show 1 unbound member');

    const ctrlStation = officeMounted.findAll(
      (el) => el.props?.className === 'gtd-office-station' && el.props?.['data-this-window'] === 'true'
    )[0];
    assert.ok(ctrlStation, 'Control station must be marked data-this-window="true"');
    assert.ok(officeMounted.textOf(ctrlStation).includes('本窗'));

    // Expand remaining seats so Worker-Unbound & Worker-Disabled are mounted too
    const showMoreBtn = officeMounted.findAll(
      (el) => el.tag === 'button' && officeMounted.textOf(el).includes('再看')
    )[0];
    if (showMoreBtn) officeMounted.clickElement(showMoreBtn);

    const allText = officeMounted.textOf();
    assert.equal(allText.includes('切换本窗口为 DisabledRole'), false, 'Disabled role must not offer switch');
    const toggleBtn = officeMounted.findAll(
      (el) => el.tag === 'button' && officeMounted.textOf(el).includes('团队工位')
    );
    assert.equal(toggleBtn.length, 0, 'TeamOffice header must not render collapse button');
    assert.equal(allText.includes('切换本窗口为 Worker-Disabled'), false, 'Disabled pool member must not offer switch');
    assert.equal(allText.includes('切换本窗口为 Sensor'), false, 'active-pane role must not offer switch');
    assert.equal(allText.includes('切换本窗口为 Notifier'), false, 'notify-only role must not offer switch');
    assert.ok(allText.includes('切换本窗口为 Planner'), 'ephemeral role should offer switch');
    assert.ok(allText.includes('切换本窗口为 Worker-A'), 'enabled pool member should offer switch');
    assert.ok(allText.includes('绑定其他对话'), 'unbound pool member should offer 绑定其他对话');

    officeMounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('P2-6, P3-2 & P3-3: TeamSheet distinguishes 绑本窗口 vs 绑定; RoleDetailSheet has truncate/flex-wrap & full trigger summary', async () => {
  const env = makeTempEnv('gtd-sliceb-sheets-');
  try {
    const ui = await loadSliceBUiHarness(env.dir);

    const unboundPerRole = makeSub('acme/alpha', 'Control', 'control', {
      routeMode: 'per-role',
      conversationId: '',
    });
    const poolSub = makeSub('acme/alpha', 'Worker Pool', 'worker', {
      routeMode: 'pool',
      rules: {
        allLabels: ['stage:work'],
        excludeLabels: ['stage:blocked', '叫停'],
        respectLeases: true,
        bestOf2Enabled: true,
      },
      poolMembers: [
        {
          memberId: 'worker-a',
          unit: 'Worker-A-Long-Unit-Name',
          windowMode: 'bound',
          conversationId: '',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    });

    // 1. TeamSheet with thisWindowHasRole=false -> per-role shows 绑本窗口, pool shows 绑定
    const teamMounted = ui.__mount((props) => ui.createElement(ui.TeamSheet, props), {
      open: true,
      onOpenChange: () => {},
      subscriptions: [unboundPerRole, poolSub],
      bindingWait: null,
      thisWindow: { convId: 'conv-free', source: 'host', identifiedAt: 0 },
      thisWindowHasRole: false,
      conversationTitles: {},
      onBindThisWindow: () => {},
      onOpenBindDialog: () => {},
      onOpenRoleDetail: () => {},
      onOpenCreateCustom: () => {},
    });

    assert.equal(
      teamMounted.findAll((el) => el.tag === 'button' && teamMounted.textOf(el).trim() === '绑本窗口').length,
      1,
      'TeamSheet must render 绑本窗口 for direct-bind per-role when window is free'
    );
    assert.equal(
      teamMounted.findAll((el) => el.tag === 'button' && teamMounted.textOf(el).trim() === '绑定').length,
      1,
      'TeamSheet must render 绑定 for pool member dialog bind'
    );
    teamMounted.unmount();

    // 2. RoleDetailSheet 360px layout classes & extended trigger summary
    const detailMounted = ui.__mount((props) => ui.createElement(ui.RoleDetailSheet, props), {
      sub: poolSub,
      repos: ['acme/alpha'],
      occupancies: [],
      conversationTitles: {},
      bindingWait: null,
      thisWindowConvId: '',
      activeTab: 'overview',
      onTabChange: () => {},
      onClose: () => {},
      onOpenBindDialog: () => {},
      onUnbind: async () => {},
      onOpenHumanChannel: () => {},
      onSaveSub: async () => {},
      onDeleteSub: async () => {},
    });

    const titleEl = detailMounted.findAll((el) => el.tag === 'h2')[0];
    assert.ok(String(titleEl.props?.className || '').includes('min-w-0'));
    assert.ok(String(titleEl.props?.className || '').includes('truncate'));

    const detailText = detailMounted.textOf();
    assert.ok(detailText.includes('排除: stage:blocked, 叫停'), 'Trigger summary must show excludeLabels');
    assert.ok(detailText.includes('识别 factory:lease'), 'Trigger summary must show respectLeases');
    assert.ok(detailText.includes('Best-of-2 双槽调度'), 'Trigger summary must show bestOf2Enabled');

    const wrappedPoolItems = detailMounted.findAll(
      (el) =>
        el.tag === 'div' &&
        String(el.props?.className || '').includes('flex-wrap') &&
        detailMounted.textOf(el).includes('Worker-A-Long-Unit-Name')
    );
    assert.ok(wrappedPoolItems.length >= 1, 'Pool member row in RoleDetailSheet must support flex-wrap');
    detailMounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('P1-6(3) & P3-2: ActivityView wraps action buttons on narrow view, renders 已过期 for expired leases, drops cursor-pointer on plain logs, and aligns inbox badges', async () => {
  const env = makeTempEnv('gtd-sliceb-activity-');
  try {
    const ui = await loadSliceBUiHarness(env.dir);
    const now = Date.now();
    const mounted = ui.__mount((props) => ui.createElement(ui.ActivityView, props), {
      repo: 'acme/alpha',
      channelInboxItems: [
        {
          id: 1,
          event_key: 'e1',
          subscription_id: 'sub:1',
          provider: 'slack',
          channel_id: 'C1',
          message_id: 'm1',
          thread_id: 't1',
          sender_id: 'U1',
          sender_name: 'Alice',
          text_preview: 'Please check',
          matched_reason: 'all',
          status: 'waiting_target',
          retry_count: 0,
          max_retries: 3,
          next_retry_at: 0,
          last_error: '',
          ack_reacted: false,
          created_at: now - 10_000,
          updated_at: now - 10_000,
        },
        {
          id: 2,
          event_key: 'e2',
          subscription_id: 'sub:1',
          provider: 'slack',
          channel_id: 'C1',
          message_id: 'm2',
          thread_id: 't2',
          sender_id: 'U1',
          sender_name: 'Bob',
          text_preview: 'Failed item',
          matched_reason: 'all',
          status: 'failed',
          retry_count: 3,
          max_retries: 3,
          next_retry_at: 0,
          last_error: 'timeout',
          ack_reacted: false,
          created_at: now - 5_000,
          updated_at: now - 5_000,
        },
        {
          id: 3,
          event_key: 'e3',
          subscription_id: 'sub:1',
          provider: 'slack',
          channel_id: 'C1',
          message_id: 'm3',
          thread_id: 't3',
          sender_id: 'U1',
          sender_name: 'Carol',
          text_preview: 'Blocked hop',
          matched_reason: 'all',
          status: 'blocked_hop_limit',
          retry_count: 0,
          max_retries: 3,
          next_retry_at: 0,
          last_error: '',
          ack_reacted: false,
          created_at: now - 2_000,
          updated_at: now - 2_000,
        },
      ],
      occupancies: [
        {
          member_id: 'worker-a',
          subscription_id: 'sub:1',
          repo: 'acme/alpha',
          number: 18,
          slot: 'default',
          conversation_id: 'conv-1',
          unit: 'Worker-A',
          acquired_at: now - 3600_000,
          expires_at: now - 60_000,
          status: 'active',
        },
      ],
      dispatchLogs: [
        {
          id: 101,
          event_key: 'k1',
          subscription_id: 'sub:1',
          repo: 'acme/alpha',
          number: 18,
          unit: 'Worker-A',
          slot: 'default',
          route_mode: 'ephemeral',
          target_conversation_id: '',
          model_requested: 'inherit',
          model_used: 'inherit',
          fallback_attempts: [],
          rule_reason: 'stage_enter',
          status: 'sent',
          detail: '',
          prompt_preview: '',
          retry_count: 0,
          created_at: now - 1000,
          updated_at: now - 1000,
        },
        {
          id: 102,
          event_key: 'k2',
          subscription_id: 'sub:1',
          repo: 'acme/alpha',
          number: 19,
          unit: 'Worker-B',
          slot: 'default',
          route_mode: 'ephemeral',
          target_conversation_id: '',
          model_requested: 'inherit',
          model_used: 'inherit',
          fallback_attempts: [],
          rule_reason: 'stage_enter',
          status: 'sent',
          detail: 'dispatched ok',
          prompt_preview: 'prompt body',
          retry_count: 0,
          created_at: now - 500,
          updated_at: now - 500,
        },
      ],
      onReleaseSlot: () => {},
      onRetryChannelInbox: () => {},
      onDismissChannelInbox: () => {},
      onBindSubscription: () => {},
    });

    const text = mounted.textOf();
    // 1. Aligned inbox badges
    assert.ok(text.includes('待绑定窗口'), 'waiting_target must display 待绑定窗口');
    assert.ok(text.includes('派发失败'), 'failed must display 派发失败');
    assert.ok(text.includes('已拦截防循环'), 'blocked_hop_limit must display 已拦截防循环');
    assert.equal(text.includes('投递失败'), false);
    assert.equal(text.includes('防循环拦截'), false);

    // 2. Narrow layout responsive classes on inbox rows
    const responsiveInboxRows = mounted.findAll(
      (el) =>
        el.tag === 'div' &&
        String(el.props?.className || '').includes('flex-col') &&
        String(el.props?.className || '').includes('sm:flex-row')
    );
    assert.equal(responsiveInboxRows.length, 3, 'All inbox items must stack vertically on narrow sidebar');

    // 3. Expired lease shows 已过期
    assert.ok(text.includes('已过期'), 'Expired occupancy must display 已过期');
    assert.equal(text.includes('剩余 0m'), false);

    // 4. Plain log (#18) has no cursor-pointer trigger button; detailed log (#19) has cursor-pointer button
    const logButtons = mounted.findAll(
      (el) => el.tag === 'button' && String(el.props?.className || '').includes('cursor-pointer') && mounted.textOf(el).includes('-> #')
    );
    assert.equal(logButtons.length, 1, 'Only log with detail/prompt_preview should have cursor-pointer button');
    assert.ok(mounted.textOf(logButtons[0]).includes('#19'));

    const plainLogRows = mounted.findAll(
      (el) =>
        el.tag === 'div' &&
        !String(el.props?.className || '').includes('cursor-pointer') &&
        mounted.textOf(el).includes('Worker-A -> #18')
    );
    assert.ok(plainLogRows.length >= 1, 'Plain log row without detail must render non-pointer div');
    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('Issue #178: office warm glow has no hard ring, BossDesk right actions vertically center across two rows, and Bot badge uses 1:1 h-4 w-4 circle', async () => {
  const officeCss = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'ui', 'office.css'), 'utf8');
  const glowBlocks = officeCss.match(/(?:\[data-theme="dark"\]\s*)?\.gtd-office-here-glow\s*\{[^}]*\}/g) || [];
  assert.equal(glowBlocks.length, 2, 'Expected light and dark .gtd-office-here-glow CSS blocks');
  assert.equal(officeCss.includes('0 0 0 1.5px'), false, '.gtd-office-here-glow must NOT use 0 0 0 1.5px hard ring');
  for (const block of glowBlocks) {
    assert.ok(block.includes('radial-gradient('), 'Glow block must use soft radial-gradient');
    assert.equal(block.includes('box-shadow'), false, 'Glow block must NOT use box-shadow');
    assert.equal(/\bborder\s*:/.test(block), false, 'Glow block must NOT use border');
  }
  assert.ok(glowBlocks[0].includes('z-index: 0;'), 'Glow must stay on z-index: 0 under person');

  const env = makeTempEnv('gtd-issue-178-');
  try {
    const ui = await loadSliceBUiHarness(env.dir);
    const controlSub = {
      id: 'sub:ctrl',
      repo: 'acme/alpha',
      role: 'control',
      name: 'Control',
      routeMode: 'bound',
      conversationId: 'conv-ctrl',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-slack',
        channelId: 'C_CTRL',
        channelName: 'ctrl-repo',
      },
    };
    const channelAccounts = [
      {
        id: 'acct-slack',
        provider: 'slack',
        label: 'Bot',
        workspaceId: 'T1',
        workspaceName: 'WS',
        accountId: 'U1',
        botId: 'B1',
        accountName: 'bot',
        scopes: [],
        tokenMask: 'xoxb-***',
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const baseBossProps = {
      subscription: controlSub,
      preview: {
        repo: 'acme/alpha',
        subscriptionId: 'sub:ctrl',
        provider: 'slack',
        accountId: 'acct-slack',
        channelId: 'C_CTRL',
        channelName: 'ctrl-repo',
        sender: 'Alice',
        isReply: false,
        text: 'Check status update',
        createdAtMs: Date.now() - 9 * 60_000,
      },
      inbox: [],
      todos: [],
      channelCursors: [],
      channelRuntimeStatus: {},
      channelAccounts,
      onOpenChannel: () => {},
      onOpenChannelSettings: () => {},
      onOpenInbox: () => {},
      onOpenTodo: () => {},
    };

    const assertBossLayout = (mounted, expectTodo) => {
      const rootRow = mounted.findAll(
        (el) =>
          el.tag === 'div' &&
          String(el.props?.className || '').includes('flex min-w-0 items-center gap-2')
      )[0];
      assert.ok(rootRow, 'BossDesk must render outer flex min-w-0 items-center gap-2 container');
      const directChildren = (rootRow.children || []).filter((c) => c && typeof c === 'object' && c.tag);
      assert.equal(directChildren.length, 3, 'Outer row must have portrait, two-row body, and right actions column');
      assert.ok(String(directChildren[0].props?.className || '').includes('gtd-boss-portrait'));
      assert.ok(String(directChildren[1].props?.className || '').includes('flex-col'));
      assert.equal(directChildren[2].props?.['data-slot'], 'boss-desk-actions');
      assert.ok(
        String(directChildren[2].props?.className || '').includes('items-center'),
        'Right actions column must use items-center'
      );
      const actionsInsideBody = mounted.findAll(
        (el) => el.props?.['data-slot'] === 'boss-desk-actions',
        directChildren[1]
      );
      assert.equal(actionsInsideBody.length, 0, 'Right actions column must NOT be nested inside two-row body');
      const msgBtn = mounted.findAll(
        (el) => el.tag === 'button' && el.props?.value === 'messages',
        directChildren[2]
      )[0];
      assert.ok(msgBtn, 'MessageSquare button must reside inside boss-desk-actions');
      const bodyText = mounted.textOf(directChildren[1]);
      assert.equal(bodyText.includes('无待办'), false, 'BossDesk must not show 无待办');
      assert.equal(bodyText.includes('全部对话'), false, 'BossDesk must not show 全部对话 text link');
      assert.equal(bodyText.includes('项待我处理'), false, 'BossDesk must not show duplicate 项待我处理');
      if (expectTodo) {
        assert.ok(mounted.textOf(directChildren[2]).includes('待办 1'), 'Todo state must show 待办 1 in boss-desk-actions');
        assert.ok(bodyText.includes('已等'), 'Todo state must keep elapsed duration in second row');
      } else {
        assert.equal(mounted.textOf(directChildren[2]).includes('待办'), false, 'No-todo state must not show 待办 button');
        assert.ok(bodyText.includes('9m'), 'No-todo state must keep 9m timestamp in second row');
      }
    };

    const bossNoTodo = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.BossDesk, props)),
      baseBossProps
    );
    assertBossLayout(bossNoTodo, false);
    bossNoTodo.unmount();

    const bossWithTodo = ui.__mount(
      (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.BossDesk, props)),
      {
        ...baseBossProps,
        todos: [
          {
            id: 'todo:blocked:101',
            category: 'blocked',
            number: 101,
            title: 'chore(db): 清理过期字段（需确认）',
            sourceKinds: ['blocked'],
            waitingSinceMs: Date.now() - 3 * 3600_000,
          },
        ],
      }
    );
    assertBossLayout(bossWithTodo, true);
    bossWithTodo.unmount();

    const agentStates = ui.resolveRepoAgentStates({
      repo: 'acme/alpha',
      subscriptions: [controlSub],
      tasks: [],
    });
    const officeMounted = ui.__mount(
      () =>
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.TeamOffice, {
            agents: agentStates,
            blocked: new Set(),
            subscriptions: new Map([[controlSub.id, controlSub]]),
            channelAccountAvatars: { 'acct-slack': 'https://example.com/bot.png' },
            onInspect: () => {},
            onQueue: () => {},
            thisWindow: { convId: 'conv-ctrl', source: 'host', identifiedAt: 0 },
            conversationTitles: { 'conv-ctrl': 'Control Window' },
            onOpenTeam: () => {},
            onIdentify: () => {},
            onSwitchRole: () => {},
            onUnbind: () => {},
            onOpenHumanChannel: () => {},
            onOpenRoleDetail: () => {},
            onOpenBindDialog: () => {},
          })
        ),
      {}
    );

    const botImg = officeMounted.findAll(
      (el) => el.tag === 'img' && el.props?.src === 'https://example.com/bot.png'
    )[0];
    assert.ok(botImg, 'TeamOffice Control station must render Bot avatar image');
    const avatarInner = botImg.parent;
    const avatarOuter = avatarInner?.parent;
    const badgeWrap = avatarOuter?.parent;
    const badgeWrapCls = String(badgeWrap?.props?.className || '');
    const avatarOuterCls = String(avatarOuter?.props?.className || '');
    const avatarInnerCls = String(avatarInner?.props?.className || '');
    assert.ok(badgeWrapCls.includes('h-4') && badgeWrapCls.includes('w-4'), 'Bot badge wrapper must enforce h-4 w-4');
    assert.ok(badgeWrapCls.includes('aspect-square') && badgeWrapCls.includes('overflow-hidden') && badgeWrapCls.includes('rounded-full'));
    assert.ok(avatarOuterCls.includes('h-4') && avatarOuterCls.includes('w-4'), 'RoleAvatar outer must resolve to h-4 w-4');
    assert.equal(avatarOuterCls.includes('h-6'), false, 'RoleAvatar outer must not retain conflicting h-6');
    assert.equal(avatarOuterCls.includes('w-6'), false, 'RoleAvatar outer must not retain conflicting w-6');
    assert.equal(avatarOuterCls.includes('size-4'), false, 'TeamOffice must pass h-4 w-4 instead of size-4');
    assert.ok(avatarInnerCls.includes('h-full') && avatarInnerCls.includes('w-full'), 'RoleAvatar inner circle must fill h-full w-full');
    assert.equal(avatarInnerCls.includes('h-6'), false, 'RoleAvatar inner circle must not hardcode h-6');
    assert.equal(avatarInnerCls.includes('w-6'), false, 'RoleAvatar inner circle must not hardcode w-6');
    officeMounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('Static hygiene: zero U+00B7 middle-dot in all Slice B files and test file', () => {
  const files = [
    'src/ui/office.css',
    'src/ui/components/RoleAvatar.tsx',
    'src/ui/components/BossDesk.tsx',
    'src/ui/components/TeamOffice.tsx',
    'src/ui/components/TeamOfficeMenu.tsx',
    'src/ui/components/RoleSettingsForm.tsx',
    'src/ui/components/RoleDetailSheet.tsx',
    'src/ui/components/WindowBindDialog.tsx',
    'src/ui/components/TeamSheet.tsx',
    'src/ui/components/NextStepCard.tsx',
    'src/ui/components/ActivityView.tsx',
    'test/slice-b-ui-fixes.test.mjs',
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.equal(content.includes('\u00B7'), false, `${rel} must not contain U+00B7`);
  }
});
