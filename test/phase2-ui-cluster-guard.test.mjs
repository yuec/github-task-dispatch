import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  MIDDLE_DOT,
  PROJECT_ROOT,
  bundleUiModule,
  readSrc,
  srcExists,
} from './helpers/host-target-ui-harness.mjs';
import { findButtonByText, findButtonsByText, loadTabUi, mountTab } from './helpers/control-connection-ui-helpers.mjs';

const CLUSTER_ID = 'cluster:phase2c-ui';
const REMOTE_SCOPE = 'github.com|acct-center|acme/service';
const LOCAL_SCOPE_A = 'github.com|acct-worker-a|acme/service';
const LOCAL_SCOPE_B = 'github.com|acct-worker-b|acme/service';
const LONG_NODE_ID = 'node:' + 'ab12cd34'.repeat(4);

function countLines(relPath) {
  const raw = readSrc(relPath);
  return raw ? raw.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
}

test('Phase 2C UI: ClusterGuardAlert exists, handles fenced_standby / split_brain_conflict / center, and confirms takeover via AlertDialog', async (t) => {
  assert.equal(
    srcExists('src/ui/components/ClusterGuardAlert.tsx'),
    true,
    'Expected src/ui/components/ClusterGuardAlert.tsx to exist'
  );
  assert.ok(countLines('src/ui/components/ClusterGuardAlert.tsx') <= 800);
  const src = readSrc('src/ui/components/ClusterGuardAlert.tsx');
  assert.equal(src.includes(MIDDLE_DOT), false, 'ClusterGuardAlert.tsx must not contain U+00B7');
  assert.match(src, /AlertDialog/, 'ClusterGuardAlert must use shadcn/ui AlertDialog for takeover confirmation');

  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ControlStatusBanner } from '@/components/ControlStatusBanner';
     export { ClusterGuardAlert } from '@/components/ClusterGuardAlert';`
  );

  // 1. Normal center online state renders null (no extra warning or placeholder)
  const centerMount = ui.__mount(
    (p) => ui.createElement(ui.ControlStatusBanner, p),
    {
      connectionState: 'online',
      readonlySnapshot: false,
      clusterRole: 'center',
      centerNodeId: 'node:1111222233334444',
      controlEpoch: 5,
      maxKnownEpoch: 5,
      fencedReason: '',
      conflict: null,
      fencedAt: null,
      diagnostics: [],
    }
  );
  assert.equal(centerMount.textOf().trim(), '', 'Online center state must render no guard alert or placeholder');

  // 2. fenced_standby renders warning alert, metadata, dispatch control claim guidance, and single takeover button
  const calls = [];
  const updatedStates = [];
  const fencedMount = ui.__mount(
    (p) => ui.createElement(ui.ControlStatusBanner, p),
    {
      connectionState: 'online',
      readonlySnapshot: false,
      clusterRole: 'fenced_standby',
      centerNodeId: LONG_NODE_ID,
      controlEpoch: 5,
      maxKnownEpoch: 6,
      fencedReason: 'HIGHER_EPOCH',
      conflict: {
        reason: 'HIGHER_EPOCH',
        remoteNodeId: LONG_NODE_ID,
        remoteEpoch: 6,
        localEpoch: 5,
      },
      fencedAt: Date.now() - 5000,
      callUiTool: async (name, args) => {
        calls.push({ name, args });
        return {
          ok: true,
          clusterRole: 'center',
          controlEpoch: 7,
          state: { clusterRole: 'center', controlEpoch: 7, fencedReason: '', fencedAt: null },
        };
      },
      onStateUpdated: (next) => updatedStates.push(next),
    }
  );
  const fencedText = fencedMount.textOf();
  assert.match(fencedText, /HIGHER_EPOCH/);
  assert.match(fencedText, /6/);
  assert.match(fencedText, /dispatch control claim/);
  assert.match(fencedText, new RegExp(LONG_NODE_ID.slice(0, 16)));
  const takeoverButtons = findButtonsByText(fencedMount, /接管为 Control/);
  assert.equal(takeoverButtons.length, 1, 'Must render exactly one takeover primary button');

  // Clicking primary button opens AlertDialog; must NOT invoke ui_control_claim_epoch immediately
  fencedMount.clickElement(takeoverButtons[0]);
  assert.equal(calls.length, 0, 'Opening confirmation AlertDialog must not call ui_control_claim_epoch');
  const cancelBtn = findButtonByText(fencedMount, /^取消$/);
  assert.ok(cancelBtn, 'AlertDialog must provide a Cancel button');
  fencedMount.clickElement(cancelBtn);
  assert.equal(calls.length, 0, 'Canceling AlertDialog must not call ui_control_claim_epoch');

  // Re-open and test preventDefault + pending loading state + failure keeps dialog open
  const reopenErrBtn = findButtonByText(fencedMount, /接管为 Control/);
  fencedMount.clickElement(reopenErrBtn);
  let resolveSlowClaim = null;
  fencedMount.update({
    connectionState: 'online',
    readonlySnapshot: false,
    clusterRole: 'fenced_standby',
    centerNodeId: LONG_NODE_ID,
    controlEpoch: 5,
    maxKnownEpoch: 6,
    fencedReason: 'HIGHER_EPOCH',
    conflict: { reason: 'HIGHER_EPOCH', remoteNodeId: LONG_NODE_ID, remoteEpoch: 6, localEpoch: 5 },
    fencedAt: Date.now() - 5000,
    callUiTool: async (name, args) => {
      calls.push({ name, args });
      if (calls.length === 1) {
        return new Promise((resolve) => { resolveSlowClaim = resolve; });
      }
      return {
        ok: true,
        clusterRole: 'center',
        controlEpoch: 7,
        state: { clusterRole: 'center', controlEpoch: 7, fencedReason: '', fencedAt: null },
      };
    },
    onStateUpdated: (next) => updatedStates.push(next),
  });
  const confirmFailBtn = findButtonsByText(fencedMount, /确认接管|接管为 Control/).at(-1);
  assert.ok(confirmFailBtn, 'AlertDialog must provide a confirm action button');
  let prevented = false;
  confirmFailBtn.props.onClick({ preventDefault() { prevented = true; } });
  fencedMount.settle();
  assert.equal(prevented, true, 'AlertDialogAction must call e.preventDefault() so async loading/error states stay visible');
  assert.match(fencedMount.textOf(), /接管中\.\.\./, 'Pending takeover must show loading label inside open AlertDialog');
  resolveSlowClaim({ ok: false, code: 'EPOCH_STALE', error: 'EPOCH_STALE: remote epoch advanced' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  fencedMount.settle();
  assert.match(fencedMount.textOf(), /确认接管为活跃 Control 中心/, 'Failed takeover must keep AlertDialog open');
  assert.match(fencedMount.textOf(), /EPOCH_STALE/, 'Failed takeover error must be visible inside AlertDialog');

  // Re-confirm after error -> calls ui_control_claim_epoch and closes on success
  const confirmBtn = findButtonsByText(fencedMount, /确认接管/).at(-1);
  assert.ok(confirmBtn, 'AlertDialog must still show confirm action button after failure');
  fencedMount.clickElement(confirmBtn);
  await new Promise((resolve) => setTimeout(resolve, 20));
  fencedMount.settle();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].name, 'ui_control_claim_epoch');
  assert.equal(updatedStates.length, 1);

  // 3. split_brain_conflict renders destructive alert variant, conflict details, and high-contrast dark classes
  assert.equal(src.includes('text-current/90'), false, 'ClusterGuardAlert must not dim text with text-current/90');
  assert.equal(src.includes('opacity-85'), false, 'ClusterGuardAlert must not dim text with opacity-85');
  assert.match(src, /dark:text-red-100|dark:text-red-200/, 'split_brain_conflict must provide high-contrast dark text');
  const splitMount = ui.__mount(
    (p) => ui.createElement(ui.ControlStatusBanner, p),
    {
      connectionState: 'online',
      readonlySnapshot: false,
      clusterRole: 'split_brain_conflict',
      centerNodeId: LONG_NODE_ID,
      controlEpoch: 5,
      maxKnownEpoch: 5,
      fencedReason: 'SPLIT_BRAIN_CONFLICT',
      conflict: {
        reason: 'SPLIT_BRAIN_CONFLICT',
        localBootId: 'boot-local-1',
        remoteBootId: 'boot-remote-2',
        localEpoch: 5,
        remoteEpoch: 5,
      },
      fencedAt: Date.now() - 2000,
    }
  );
  const splitAlert = splitMount.findAll((n) => n.props?.role === 'alert')[0];
  assert.ok(splitAlert, 'split_brain_conflict must render an alert element');
  assert.match(String(splitAlert.props?.className || ''), /destructive/);
  assert.match(splitMount.textOf(), /SPLIT_BRAIN_CONFLICT/);
  assert.match(splitMount.textOf(), /dispatch control claim/);

  // 4. Thin Client must NOT render local takeover button
  const thinMount = ui.__mount(
    (p) => ui.createElement(ui.ControlStatusBanner, p),
    {
      controlMode: 'thin-client',
      connectionState: 'online',
      readonlySnapshot: false,
      clusterRole: 'fenced_standby',
      centerNodeId: LONG_NODE_ID,
      controlEpoch: 5,
      maxKnownEpoch: 6,
      fencedReason: 'HIGHER_EPOCH',
    }
  );
  assert.equal(findButtonsByText(thinMount, /接管为 Control/).length, 0, 'Thin Client must not render local takeover button');
});

test('Phase 2C UI: ScopeMappingSection uses localRepos only, shows EmptyState when empty, validates fail-closed, and persists via ui_save_config', async (t) => {
  assert.equal(
    srcExists('src/ui/components/settings/ScopeMappingSection.tsx'),
    true,
    'Expected src/ui/components/settings/ScopeMappingSection.tsx to exist'
  );
  assert.ok(countLines('src/ui/components/settings/ScopeMappingSection.tsx') <= 800);
  const src = readSrc('src/ui/components/settings/ScopeMappingSection.tsx');
  assert.equal(src.includes(MIDDLE_DOT), false, 'ScopeMappingSection.tsx must not contain U+00B7');
  assert.match(src, /EmptyState/, 'ScopeMappingSection must reuse EmptyState when localRepos is empty');
  assert.match(src, /ui_save_config/, 'ScopeMappingSection must persist via ui_save_config');
  assert.equal(/接管为 Control/.test(src), false, 'ScopeMappingSection must not duplicate the takeover button');
  assert.equal(src.includes('sm:grid-cols-2'), false, 'ScopeMappingSection must use single-column full-width inputs without sm:grid-cols-2 truncation');

  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ToastProvider } from '@/components/ui/toaster';
     export { ScopeMappingSection } from '@/components/settings/ScopeMappingSection';`
  );

  // Boundary: empty localRepos renders EmptyState & CLI guidance (never fakes local repos from Center)
  const emptyMount = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ScopeMappingSection, p)),
    {
      clusterId: CLUSTER_ID,
      controlClient: { discoveryMode: 'manual', manualUrl: 'https://127.0.0.1:9443', expectedPubKeyFp: 'a'.repeat(64), scopeMappings: [] },
      localRepos: [],
      callUiTool: async () => ({ ok: true }),
      onStateUpdated: () => {},
    }
  );
  assert.match(emptyMount.textOf(), /尚未配置本地授权仓库|暂无本地仓库|未配置本地/);
  assert.match(emptyMount.textOf(), /dispatch|repo/i);

  // Positive + Negative: add/reject invalid/edit/delete
  const saveCalls = [];
  const localRepos = [
    { scopeKey: LOCAL_SCOPE_A, gitHost: 'github.com', repo: 'acme/service', accountId: 'acct-worker-a', enabled: true, hasLocalPath: true, hasGithubAccount: true },
    { scopeKey: LOCAL_SCOPE_B, gitHost: 'github.com', repo: 'acme/service', accountId: 'acct-worker-b', enabled: true, hasLocalPath: true, hasGithubAccount: true },
  ];
  const m = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ScopeMappingSection, p)),
    {
      clusterId: CLUSTER_ID,
      controlClient: {
        discoveryMode: 'manual',
        manualUrl: 'https://127.0.0.1:9443',
        expectedPubKeyFp: 'a'.repeat(64),
        scopeMappings: [],
      },
      localRepos,
      callUiTool: async (name, args) => {
        saveCalls.push({ name, args });
        return { ok: true, state: { config: { controlClient: args.controlClient } } };
      },
      onStateUpdated: () => {},
    }
  );
  assert.match(m.textOf(), new RegExp(LOCAL_SCOPE_A.replace(/\|/g, '\\|')));
  assert.match(m.textOf(), new RegExp(LOCAL_SCOPE_B.replace(/\|/g, '\\|')));

  // Attempt invalid remote scopeKey -> must fail-closed without calling ui_save_config
  const inputs = m.findAll((n) => n.tag === 'input');
  const remoteInput = inputs.find((n) => /remoteScopeKey|远端/.test(String(n.props?.placeholder || '') + String(n.props?.id || '') + String(n.props?.['aria-label'] || ''))) || inputs[0];
  assert.ok(remoteInput, 'ScopeMappingSection must render remoteScopeKey input');
  m.changeValue(remoteInput, 'invalid-scope-key');
  const addBtn = findButtonByText(m, /添加|新增|保存映射/);
  assert.ok(addBtn, 'ScopeMappingSection must provide an Add/Save mapping button');
  m.clickElement(addBtn);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(saveCalls.length, 0, 'Invalid remoteScopeKey must be rejected without calling ui_save_config');
  assert.match(m.textOf(), /无效|格式|Invalid|mismatch|错误/i);

  // Attempt cross-repo mapping -> fail-closed
  m.changeValue(remoteInput, 'github.com|acct-center|acme/other');
  m.clickElement(findButtonByText(m, /添加|新增|保存映射/));
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(saveCalls.length, 0, 'Cross-repo mapping must be rejected without calling ui_save_config');
  assert.match(m.textOf(), /mismatch|无效|格式/i);

  // Clear clusterId input -> must NOT immediately snap back to prop clusterId; rejects empty clusterId, accepts custom clusterId
  const clusterInput = inputs.find((n) => String(n.props?.id || '').endsWith('-cluster-id')) || inputs[0];
  assert.ok(clusterInput, 'ScopeMappingSection must render clusterId input');
  m.changeValue(clusterInput, '');
  const clearedClusterInput = m.findAll((n) => n.tag === 'input').find((n) => String(n.props?.id || '').endsWith('-cluster-id'));
  assert.equal(clearedClusterInput.props.value, '', 'Clearing clusterId input must stay empty instead of snapping back');
  m.changeValue(remoteInput, REMOTE_SCOPE);
  m.clickElement(findButtonByText(m, /添加|新增|保存映射/));
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(saveCalls.length, 0, 'Empty clusterId after manual clear must be rejected fail-closed');
  m.changeValue(clearedClusterInput, 'cluster:custom-override');
  const customClusterInput = m.findAll((n) => n.tag === 'input').find((n) => String(n.props?.id || '').endsWith('-cluster-id'));
  assert.equal(customClusterInput.props.value, 'cluster:custom-override');
  m.changeValue(customClusterInput, CLUSTER_ID);

  // Valid add -> calls ui_save_config once
  m.changeValue(remoteInput, REMOTE_SCOPE);
  m.clickElement(findButtonByText(m, /添加|新增|保存映射/));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(saveCalls.length, 1);
  assert.deepEqual(saveCalls[0], {
    name: 'ui_save_config',
    args: {
      controlClient: {
        scopeMappings: [{ clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_SCOPE, localScopeKey: LOCAL_SCOPE_A }],
      },
    },
  });

  // Duplicate conflict on existing mapping -> fail-closed
  const mDup = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ScopeMappingSection, p)),
    {
      clusterId: CLUSTER_ID,
      controlClient: {
        discoveryMode: 'manual',
        manualUrl: 'https://127.0.0.1:9443',
        expectedPubKeyFp: 'a'.repeat(64),
        scopeMappings: [{ clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_SCOPE, localScopeKey: LOCAL_SCOPE_A }],
      },
      localRepos,
      callUiTool: async (name, args) => {
        saveCalls.push({ name, args });
        return { ok: true, state: { config: { controlClient: args.controlClient } } };
      },
      onStateUpdated: () => {},
    }
  );
  const dupInput = mDup.findAll((n) => n.tag === 'input')[1] || mDup.findAll((n) => n.tag === 'input')[0];
  mDup.changeValue(dupInput, REMOTE_SCOPE);
  mDup.clickElement(findButtonByText(mDup, /添加|新增|保存映射/));
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(saveCalls.length, 1, 'Duplicate (clusterId, remoteScopeKey) must be rejected without calling ui_save_config');
  assert.match(mDup.textOf(), /Duplicate|冲突|无效/i);

  // Delete AlertDialogAction must preventDefault, show loading text, and keep dialog open on failure
  let resolveSlowDelete = null;
  const mDel = ui.__mount(
    (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.ScopeMappingSection, p)),
    {
      clusterId: CLUSTER_ID,
      controlClient: {
        discoveryMode: 'manual',
        manualUrl: 'https://127.0.0.1:9443',
        expectedPubKeyFp: 'a'.repeat(64),
        scopeMappings: [{ clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_SCOPE, localScopeKey: LOCAL_SCOPE_A }],
      },
      localRepos,
      callUiTool: async () => new Promise((resolve) => { resolveSlowDelete = resolve; }),
      onStateUpdated: () => {},
    }
  );
  const delIconBtn = mDel.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '删除映射')[0];
  assert.ok(delIconBtn);
  mDel.clickElement(delIconBtn);
  const confirmDelBtn = findButtonByText(mDel, /^确认删除$/);
  assert.ok(confirmDelBtn);
  let delPrevented = false;
  confirmDelBtn.props.onClick({ preventDefault() { delPrevented = true; } });
  mDel.settle();
  assert.equal(delPrevented, true, 'Delete AlertDialogAction must call e.preventDefault()');
  assert.match(mDel.textOf(), /删除中\.\.\./);
  resolveSlowDelete({ ok: false, error: 'SAVE_FAILED_TEST' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  mDel.settle();
  assert.match(mDel.textOf(), /确认删除作用域映射/, 'Failed delete must keep AlertDialog open');
  assert.match(mDel.textOf(), /SAVE_FAILED_TEST/, 'Failed delete error must be visible inside AlertDialog');
});

test('Phase 2C UI: ControlConnectionTab mounts ScopeMappingSection without duplicating takeover button and respects < 800 lines', async (t) => {
  assert.ok(countLines('src/ui/components/settings/ControlConnectionTab.tsx') < 800);
  const tabSrc = readSrc('src/ui/components/settings/ControlConnectionTab.tsx');
  assert.match(tabSrc, /ScopeMappingSection/, 'ControlConnectionTab must mount ScopeMappingSection');
  assert.equal(/ui_control_claim_epoch/.test(tabSrc), false, 'ControlConnectionTab must not duplicate takeover action');

  const ui = await loadTabUi(t);
  const m = mountTab(ui, {
    open: true,
    controlMode: 'control',
    connectionState: 'online',
    clusterRole: 'fenced_standby',
    clusterId: CLUSTER_ID,
    centerNodeId: LONG_NODE_ID,
    controlEpoch: 5,
    maxKnownEpoch: 6,
    fencedReason: 'HIGHER_EPOCH',
    localRepos: [],
    callUiTool: async () => ({ ok: true }),
    onStateUpdated: () => {},
  });
  assert.equal(
    findButtonsByText(m, /接管为 Control/).length,
    0,
    'ControlConnectionTab must NOT duplicate the takeover button (only ClusterGuardAlert has it)'
  );
  assert.equal(
    /尚未配置本地授权仓库/.test(m.textOf()),
    false,
    'Control/standalone mode with empty scopeMappings must NOT falsely render ScopeMappingSection empty-repo warning'
  );

  // Thin Client mode renders ScopeMappingSection even when localRepos is empty
  const thinTab = mountTab(ui, {
    open: true,
    controlMode: 'thin-client',
    connectionState: 'online',
    clusterId: CLUSTER_ID,
    controlClient: { discoveryMode: 'manual', manualUrl: 'https://127.0.0.1:9443', expectedPubKeyFp: 'a'.repeat(64), scopeMappings: [] },
    localRepos: [],
    callUiTool: async () => ({ ok: true }),
    onStateUpdated: () => {},
  });
  assert.match(thinTab.textOf(), /远端显式作用域映射/);
  assert.match(thinTab.textOf(), /尚未配置本地授权仓库/);

  // Control mode with non-empty scopeMappings still renders ScopeMappingSection for visibility/cleanup
  const ctrlWithMaps = mountTab(ui, {
    open: true,
    controlMode: 'control',
    connectionState: 'online',
    clusterId: CLUSTER_ID,
    controlClient: {
      discoveryMode: 'lan',
      scopeMappings: [{ clusterId: CLUSTER_ID, remoteScopeKey: REMOTE_SCOPE, localScopeKey: LOCAL_SCOPE_A }],
    },
    localRepos: [],
    callUiTool: async () => ({ ok: true }),
    onStateUpdated: () => {},
  });
  assert.match(ctrlWithMaps.textOf(), /远端显式作用域映射/);
});

test('Phase 2C UI: ActivityView and status.ts render structured badges and guidance for UNCONFIGURED_LOCAL_SCOPE and AMBIGUOUS_LOCAL_SCOPE', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ActivityView } from '@/components/ActivityView';
     export { parseDispatchFailureReceipt } from '@/lib/status';`
  );
  // Negative check: non-failed statuses must NEVER emit failure receipt even when detail contains error codes
  for (const nonFailedStatus of ['sent', 'pending_pane', 'pane_claimed', 'skipped']) {
    assert.equal(
      ui.parseDispatchFailureReceipt(nonFailedStatus, 'UNCONFIGURED_LOCAL_SCOPE: stale note'),
      null,
      `Non-failed status "${nonFailedStatus}" must not trigger UNCONFIGURED_LOCAL_SCOPE receipt`
    );
    assert.equal(
      ui.parseDispatchFailureReceipt(nonFailedStatus, 'AMBIGUOUS_LOCAL_SCOPE: stale note'),
      null,
      `Non-failed status "${nonFailedStatus}" must not trigger AMBIGUOUS_LOCAL_SCOPE receipt`
    );
  }
  const ambigReceipt = ui.parseDispatchFailureReceipt('failed', 'AMBIGUOUS_LOCAL_SCOPE: multiple');
  assert.ok(ambigReceipt);
  assert.match(ambigReceipt.guidance, /dispatch control scope-map set/);
  assert.equal(ambigReceipt.guidance.includes('scope-map add'), false, 'Guidance must not reference non-existent scope-map add');
  assert.equal(ambigReceipt.guidance.includes('->'), false, 'Receipt guidance must avoid split-prone -> arrows');

  const m = ui.__mount(
    (p) => ui.createElement(ui.ActivityView, p),
    {
      repo: 'acme/service',
      channelInboxItems: [],
      occupancies: [],
      dispatchLogs: [
        {
          id: 100,
          event_key: 'evt:sent-with-code',
          subscription_id: 'sub:acme__service:worker',
          repo: 'acme/service',
          number: 10,
          unit: 'Worker-C',
          slot: 'default',
          route_mode: 'ephemeral',
          target_conversation_id: '',
          model_requested: 'inherit',
          model_used: 'inherit',
          fallback_attempts: [],
          rule_reason: 'stage_enter',
          status: 'sent',
          detail: 'note mentioning UNCONFIGURED_LOCAL_SCOPE should not trigger warning badge when sent',
          prompt_preview: '',
          retry_count: 0,
          created_at: Date.now() - 20_000,
          updated_at: Date.now() - 20_000,
        },
        {
          id: 101,
          event_key: 'evt:unconf',
          subscription_id: 'sub:acme__service:worker',
          repo: 'acme/service',
          number: 11,
          unit: 'Worker-A',
          slot: 'default',
          route_mode: 'ephemeral',
          target_conversation_id: '',
          model_requested: 'inherit',
          model_used: 'inherit',
          fallback_attempts: [],
          rule_reason: 'stage_enter',
          status: 'failed',
          detail: 'UNCONFIGURED_LOCAL_SCOPE: No authorized local repository matches remote scope',
          prompt_preview: '',
          retry_count: 0,
          created_at: Date.now() - 10_000,
          updated_at: Date.now() - 10_000,
        },
        {
          id: 102,
          event_key: 'evt:ambig',
          subscription_id: 'sub:acme__service:worker',
          repo: 'acme/service',
          number: 12,
          unit: 'Worker-B',
          slot: 'default',
          route_mode: 'ephemeral',
          target_conversation_id: '',
          model_requested: 'inherit',
          model_used: 'inherit',
          fallback_attempts: [],
          rule_reason: 'stage_enter',
          status: 'failed',
          detail: 'AMBIGUOUS_LOCAL_SCOPE: Multiple authorized local scopes match remote repository',
          prompt_preview: '',
          retry_count: 0,
          created_at: Date.now() - 5_000,
          updated_at: Date.now() - 5_000,
        },
      ],
      onReleaseSlot: () => {},
    }
  );
  const text = m.textOf();
  assert.match(text, /UNCONFIGURED_LOCAL_SCOPE|未配置本地仓库|本地未授权/);
  assert.match(text, /AMBIGUOUS_LOCAL_SCOPE|多账号歧义|映射歧义/);
  assert.match(text, /dispatch control scope-map set/);
  assert.equal(text.includes('scope-map add'), false);
  const receiptBadges = m.findAll((n) => n.tag === 'span' && /UNCONFIGURED_LOCAL_SCOPE|AMBIGUOUS_LOCAL_SCOPE/.test(String(n.children?.[0] || '')));
  assert.equal(receiptBadges.length, 2, 'Only the 2 failed dispatch logs (not the sent log) may render failure receipt badges');
});

test('Phase 2C structural contracts: types-cluster.ts exports Phase 2C types and App.tsx / package.json stay within bounds', () => {
  const typesSrc = readSrc('src/ui/types-cluster.ts');
  for (const symbol of ['clusterRole', 'maxKnownEpoch', 'fencedReason', 'conflict', 'fencedAt', 'clusterId', 'localRepos', 'ScopeMappingItem']) {
    assert.ok(typesSrc.includes(symbol), `Expected src/ui/types-cluster.ts to define "${symbol}"`);
  }
  const appLines = countLines('src/ui/App.tsx');
  assert.ok(appLines <= 1223, `src/ui/App.tsx (${appLines}) exceeds ratchet baseline 1223`);
  const pkg = JSON.parse(readSrc('package.json'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
  const projSrc = readSrc('src/control/state-projection.mjs');
  assert.ok(path.isAbsolute(PROJECT_ROOT));
  assert.ok(countLines('src/control/state-projection.mjs') <= 800 && projSrc.length > 0);
});

test('Slice B (#377): scope.ts exports isRemoteCenterFenced and isUiWriteLocked with strict gating', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export * as scope from '@/lib/scope';`
  );
  const { isRemoteCenterFenced, isUiWriteLocked } = ui.scope;
  assert.equal(typeof isRemoteCenterFenced, 'function', 'scope.ts must export isRemoteCenterFenced');
  assert.equal(typeof isUiWriteLocked, 'function', 'scope.ts must export isUiWriteLocked');

  // Positive cases: online thin-client with fenced_standby / split_brain_conflict
  for (const clusterRole of ['fenced_standby', 'split_brain_conflict']) {
    const fencedOnline = {
      controlMode: 'thin-client',
      connectionState: 'online',
      readonlySnapshot: false,
      clusterRole,
    };
    assert.equal(isRemoteCenterFenced(fencedOnline), true, `Expected fenced=true for online thin-client ${clusterRole}`);
    assert.equal(isUiWriteLocked(fencedOnline), true, `Expected writeLocked=true for online thin-client ${clusterRole}`);
  }

  // Negative & boundary cases for isRemoteCenterFenced
  assert.equal(isRemoteCenterFenced(null), false);
  assert.equal(isRemoteCenterFenced(undefined), false);
  assert.equal(isRemoteCenterFenced({ controlMode: 'control', connectionState: 'online', readonlySnapshot: false, clusterRole: 'fenced_standby' }), false);
  assert.equal(isRemoteCenterFenced({ controlMode: 'control', connectionState: 'online', readonlySnapshot: false, clusterRole: 'split_brain_conflict' }), false);
  assert.equal(isRemoteCenterFenced({ controlMode: 'thin-client', connectionState: 'online', readonlySnapshot: false, clusterRole: 'center' }), false);
  assert.equal(isRemoteCenterFenced({ controlMode: 'thin-client', connectionState: 'control_offline', readonlySnapshot: false, clusterRole: 'fenced_standby' }), false);
  assert.equal(isRemoteCenterFenced({ controlMode: 'thin-client', connectionState: 'online', readonlySnapshot: true, clusterRole: 'split_brain_conflict' }), false);

  // Write lock covers readonlySnapshot, control_offline, and online remote fenced; unlocks healthy center & healthy thin-client
  assert.equal(isUiWriteLocked(null), false);
  assert.equal(isUiWriteLocked(undefined), false);
  assert.equal(isUiWriteLocked({ controlMode: 'control', connectionState: 'online', readonlySnapshot: false, clusterRole: 'center' }), false);
  assert.equal(isUiWriteLocked({ controlMode: 'thin-client', connectionState: 'online', readonlySnapshot: false, clusterRole: 'center' }), false);
  assert.equal(isUiWriteLocked({ controlMode: 'thin-client', connectionState: 'control_offline', readonlySnapshot: false, clusterRole: 'center' }), true);
  assert.equal(isUiWriteLocked({ controlMode: 'thin-client', connectionState: 'online', readonlySnapshot: true, clusterRole: 'center' }), true);
  assert.equal(isUiWriteLocked({ controlMode: 'control', connectionState: 'online', readonlySnapshot: true, clusterRole: 'center' }), true);

  // AC-r2 shared receipt validity & monotonic snapshot helpers
  const { isStaleBusinessReceipt, shouldRejectStaleHealthySnapshot } = ui.scope;
  assert.equal(typeof isStaleBusinessReceipt, 'function');
  assert.equal(typeof shouldRejectStaleHealthySnapshot, 'function');
  const healthySnap = { controlMode: 'thin-client', connectionState: 'online', readonlySnapshot: false, clusterRole: 'center', lastSyncedAt: 1000 };
  const fencedSnap = { controlMode: 'thin-client', connectionState: 'online', readonlySnapshot: false, clusterRole: 'fenced_standby', lastSyncedAt: 2000 };
  const splitSnap = { controlMode: 'thin-client', connectionState: 'online', readonlySnapshot: false, clusterRole: 'split_brain_conflict', lastSyncedAt: 2000 };
  assert.equal(isStaleBusinessReceipt({ startWriteLockEpoch: 0, currentWriteLockEpoch: 1, latestState: fencedSnap, incomingState: healthySnap }), true);
  assert.equal(isStaleBusinessReceipt({ startWriteLockEpoch: 0, currentWriteLockEpoch: 1, latestState: splitSnap, incomingState: undefined }), true);
  assert.equal(isStaleBusinessReceipt({ startWriteLockEpoch: 0, currentWriteLockEpoch: 0, startStateEpoch: 1, currentStateEpoch: 2, latestState: fencedSnap, incomingState: healthySnap }), true);
  assert.equal(isStaleBusinessReceipt({ startWriteLockEpoch: 0, currentWriteLockEpoch: 1, latestState: healthySnap, incomingState: healthySnap }), false);
  assert.equal(isStaleBusinessReceipt({ startWriteLockEpoch: 0, currentWriteLockEpoch: 1, latestState: fencedSnap, incomingState: fencedSnap }), false);
  assert.equal(isStaleBusinessReceipt({ startWriteLockEpoch: 0, currentWriteLockEpoch: 0, startStateEpoch: 1, currentStateEpoch: 1, latestState: fencedSnap, incomingState: healthySnap }), false);

  assert.equal(shouldRejectStaleHealthySnapshot(fencedSnap, { ...healthySnap, lastSyncedAt: 1000 }), true);
  assert.equal(shouldRejectStaleHealthySnapshot(splitSnap, { ...healthySnap, lastSyncedAt: 1999 }), true);
  assert.equal(shouldRejectStaleHealthySnapshot(fencedSnap, { ...healthySnap, lastSyncedAt: 2000 }), false);
  assert.equal(shouldRejectStaleHealthySnapshot(fencedSnap, { ...healthySnap, lastSyncedAt: 3000 }), false);
  assert.equal(shouldRejectStaleHealthySnapshot(fencedSnap, { ...healthySnap, lastSyncedAt: 0 }), false);
  assert.equal(shouldRejectStaleHealthySnapshot(fencedSnap, { ...healthySnap, lastSyncedAt: undefined }), false);
  assert.equal(shouldRejectStaleHealthySnapshot({ ...fencedSnap, lastSyncedAt: 0 }, { ...healthySnap, lastSyncedAt: 1000 }), false);
  assert.equal(shouldRejectStaleHealthySnapshot(healthySnap, { ...healthySnap, lastSyncedAt: 500 }), false);
  assert.equal(shouldRejectStaleHealthySnapshot({ ...fencedSnap, connectionState: 'control_offline', readonlySnapshot: true }, { ...healthySnap, lastSyncedAt: 500 }), false);
  assert.equal(shouldRejectStaleHealthySnapshot(fencedSnap, { ...splitSnap, lastSyncedAt: 500 }), false);
});

test('Slice B (#377): Thin Client ClusterGuardAlert distinguishes remote Center semantics, offline single-banner hint, and preserves local Center copy', async (t) => {
  assert.equal(readSrc('src/ui/components/ClusterGuardAlert.tsx').includes(MIDDLE_DOT), false);
  assert.equal(readSrc('src/ui/components/ControlStatusBanner.tsx').includes(MIDDLE_DOT), false);

  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ControlStatusBanner } from '@/components/ControlStatusBanner';
     export { ClusterGuardAlert } from '@/components/ClusterGuardAlert';`
  );

  // 1. Online Thin Client + fenced_standby
  const fencedThin = ui.__mount(
    (p) => ui.createElement(ui.ControlStatusBanner, p),
    {
      controlMode: 'thin-client',
      connectionState: 'online',
      readonlySnapshot: false,
      clusterRole: 'fenced_standby',
      centerNodeId: LONG_NODE_ID,
      controlEpoch: 5,
      maxKnownEpoch: 8,
      fencedReason: 'HIGHER_EPOCH',
      conflict: {
        reason: 'HIGHER_EPOCH',
        remoteNodeId: LONG_NODE_ID,
        localEpoch: 5,
        remoteEpoch: 8,
      },
      fencedAt: Date.now() - 5000,
    }
  );
  const fencedThinText = fencedThin.textOf();
  assert.match(fencedThinText, /远端 Center 已退让只读/, 'Thin Client fenced_standby badge/title must label 远端 Center 已退让只读');
  assert.equal(fencedThinText.includes('当前节点'), false, 'Thin Client fenced_standby must not refer to 当前节点');
  assert.match(fencedThinText, /epoch:\s*远端\s*5\s*\|\s*观测最大\s*8/, 'Thin Client fenced_standby epoch summary must label 远端 instead of 本地');
  assert.equal(fencedThinText.includes('epoch: 本地'), false);
  assert.match(fencedThinText, /请在远端 Center 主机执行[:：]?\s*dispatch control claim/, 'Thin Client recovery command must point to remote Center host');
  assert.equal(findButtonsByText(fencedThin, /接管为 Control/).length, 0, 'Thin Client must not render local takeover button');

  // 2. Online Thin Client + split_brain_conflict + primaryDiag
  const splitThin = ui.__mount(
    (p) => ui.createElement(ui.ControlStatusBanner, p),
    {
      controlMode: 'thin-client',
      connectionState: 'online',
      readonlySnapshot: false,
      clusterRole: 'split_brain_conflict',
      centerNodeId: LONG_NODE_ID,
      controlEpoch: 5,
      maxKnownEpoch: 5,
      fencedReason: 'SPLIT_BRAIN_CONFLICT',
      conflict: {
        reason: 'SPLIT_BRAIN_CONFLICT',
        localBootId: 'boot-local-1',
        remoteBootId: 'boot-remote-2',
        localEpoch: 5,
        remoteEpoch: 5,
      },
      diagnostics: [{ code: 'ONE_WAY_UNREACHABLE', message: 'diag test' }],
      fencedAt: Date.now() - 2000,
    }
  );
  const splitThinAlert = splitThin.findAll((n) => n.props?.role === 'alert')[0];
  assert.ok(splitThinAlert, 'split_brain_conflict must render alert');
  assert.match(String(splitThinAlert.props?.className || ''), /destructive/);
  const splitThinText = splitThin.textOf();
  assert.match(splitThinText, /远端 Center 双主脑裂冲突/, 'Thin Client split_brain_conflict badge/title must label 远端 Center 双主脑裂冲突');
  assert.equal(splitThinText.includes('当前节点'), false);
  assert.equal(splitThinText.includes('当前 Control 写接口已熔断'), false);
  assert.match(splitThinText, /epoch:\s*远端\s*5\s*\|\s*观测最大\s*5/);
  assert.equal(splitThinText.includes('epoch: 本地'), false);
  assert.match(splitThinText, /请在远端 Center 主机执行[:：]?\s*dispatch control claim/);
  assert.equal(findButtonsByText(splitThin, /接管为 Control/).length, 0);
  const diagStatus = splitThin.findAll((n) => n.props?.role === 'status')[0];
  assert.ok(diagStatus, 'Online fenced Thin Client should still display primaryDiag status strip');
  assert.match(splitThin.textOf(diagStatus), /ONE_WAY_UNREACHABLE/);

  for (const [mount, color] of [[fencedThin, 'amber'], [splitThin, 'red']]) {
    const [badge, title] = mount.findAll((node) =>
      (node.tag === 'span' && mount.textOf(node).startsWith('远端 Center')) || node.tag === 'h5'
    );
    assert.equal(badge?.tag, 'span');
    assert.equal(title?.tag, 'h5');
    for (const node of [badge, title]) {
      const classes = node.props.className.split(/\s+/);
      assert.ok(classes.includes('text-' + color + '-900'));
      assert.ok(classes.includes('dark:text-' + color + '-100'));
      assert.ok(!classes.includes('text-destructive'), 'Avoid low-contrast text on a tinted background');
    }
  }

  // 3. Local Center regression guard: keeps local copy and takeover button
  const localFenced = ui.__mount(
    (p) => ui.createElement(ui.ControlStatusBanner, p),
    {
      controlMode: 'control',
      connectionState: 'online',
      readonlySnapshot: false,
      clusterRole: 'fenced_standby',
      centerNodeId: LONG_NODE_ID,
      controlEpoch: 5,
      maxKnownEpoch: 6,
      fencedReason: 'HIGHER_EPOCH',
    }
  );
  const localFencedText = localFenced.textOf();
  assert.match(localFencedText, /当前节点/);
  assert.match(localFencedText, /epoch:\s*本地\s*5\s*\|\s*观测最大\s*6/);
  assert.equal(findButtonsByText(localFenced, /接管为 Control/).length, 1);

  // 4. Offline + last-known fenced state: single offline Alert with one-line 离线前远端护栏态 hint (no stacked double Alerts)
  const offlineFenced = ui.__mount(
    (p) => ui.createElement(ui.ControlStatusBanner, p),
    {
      controlMode: 'thin-client',
      connectionState: 'control_offline',
      readonlySnapshot: true,
      lastSyncedAt: Date.now() - 8000,
      offlineReason: 'CONTROL_UNREACHABLE',
      clusterRole: 'fenced_standby',
      centerNodeId: LONG_NODE_ID,
      controlEpoch: 5,
      maxKnownEpoch: 8,
      fencedReason: 'HIGHER_EPOCH',
    }
  );
  const offlineAlerts = offlineFenced.findAll((n) => n.props?.role === 'alert' || n.props?.role === 'status');
  assert.equal(offlineAlerts.length, 1, 'Offline + last-known fenced must render strictly ONE banner Alert, not stacked double Alerts');
  const offlineFencedText = offlineFenced.textOf();
  assert.match(offlineFencedText, /只读快照/);
  assert.match(offlineFencedText, /Control 离线/);
  assert.match(offlineFencedText, /离线前远端护栏态[:：]\s*HIGHER_EPOCH/);
  assert.equal(findButtonsByText(offlineFenced, /接管为 Control/).length, 0);

  // Fallback to clusterRole when fencedReason is empty while offline
  const offlineSplitNoReason = ui.__mount(
    (p) => ui.createElement(ui.ControlStatusBanner, p),
    {
      controlMode: 'thin-client',
      connectionState: 'control_offline',
      readonlySnapshot: true,
      lastSyncedAt: Date.now() - 8000,
      offlineReason: 'CONTROL_UNREACHABLE',
      clusterRole: 'split_brain_conflict',
      fencedReason: '',
    }
  );
  assert.match(offlineSplitNoReason.textOf(), /离线前远端护栏态[:：]\s*split_brain_conflict/);

  // 5. Cold offline (clusterRole='center', lastSyncedAt=0): no guard alert or pre-offline hint
  const coldOffline = ui.__mount(
    (p) => ui.createElement(ui.ControlStatusBanner, p),
    {
      controlMode: 'thin-client',
      connectionState: 'control_offline',
      readonlySnapshot: true,
      lastSyncedAt: 0,
      offlineReason: 'CONTROL_UNREACHABLE',
      clusterRole: 'center',
      fencedReason: '',
    }
  );
  const coldText = coldOffline.textOf();
  assert.match(coldText, /Control 离线/);
  assert.equal(coldText.includes('离线前远端护栏态'), false);
  assert.equal(coldText.includes('fenced_standby'), false);
  assert.equal(coldText.includes('split_brain_conflict'), false);
  assert.equal(coldText.includes('dispatch control claim'), false);
});

test('Slice B (#377): ControlConnectionTab marks remote fenced/pre-offline badges and rejects healthy toast on fenced health check', async (t) => {
  assert.ok(countLines('src/ui/components/settings/ControlConnectionTab.tsx') < 800);
  assert.equal(readSrc('src/ui/components/settings/ControlConnectionTab.tsx').includes(MIDDLE_DOT), false);

  const ui = await loadTabUi(t);

  for (const tc of [
    { clusterRole: 'fenced_standby', fencedReason: 'HIGHER_EPOCH', maxKnownEpoch: 8 },
    { clusterRole: 'split_brain_conflict', fencedReason: 'SPLIT_BRAIN_CONFLICT', maxKnownEpoch: 5 },
  ]) {
    const m = mountTab(ui, {
      open: true,
      controlMode: 'thin-client',
      connectionState: 'online',
      readonlySnapshot: false,
      clusterRole: tc.clusterRole,
      clusterId: CLUSTER_ID,
      centerNodeId: LONG_NODE_ID,
      controlEpoch: 5,
      maxKnownEpoch: tc.maxKnownEpoch,
      fencedReason: tc.fencedReason,
      localRepos: [],
      callUiTool: async (name) => {
        if (name === 'ui_check_health') {
          return {
            ok: true,
            state: {
              controlMode: 'thin-client',
              connectionState: 'online',
              readonlySnapshot: false,
              clusterRole: tc.clusterRole,
              fencedReason: tc.fencedReason,
              controlEpoch: 5,
              maxKnownEpoch: tc.maxKnownEpoch,
            },
          };
        }
        return { ok: true };
      },
      onStateUpdated: () => {},
    });

    const text = m.textOf();
    assert.equal(text.includes('已接入 Thin Client'), false, `Online fenced ${tc.clusterRole} must not show healthy badge 已接入 Thin Client`);
    assert.match(text, /远端 Center/, `Online fenced ${tc.clusterRole} Alert must attribute guard state to remote Center`);
    assert.match(text, /请前往远端 Center 主机排查并执行\s*dispatch control claim\s*恢复/);
    assert.equal(findButtonsByText(m, /接管为 Control/).length, 0);

    const checkBtn = findButtonByText(m, /重新检测/);
    assert.ok(checkBtn, 'ControlConnectionTab must provide 重新检测 button');
    m.clickElement(checkBtn);
    await new Promise((resolve) => setTimeout(resolve, 25));
    m.settle();
    const afterCheckText = m.textOf();
    assert.equal(afterCheckText.includes('连接状态正常'), false, `Health check on fenced ${tc.clusterRole} must NOT toast 连接状态正常`);
    assert.match(afterCheckText, /远端 Center 处于护栏保护态/, `Health check on fenced ${tc.clusterRole} must warn 远端 Center 处于护栏保护态`);
    m.unmount();
  }

  // Offline with last-known fenced state marks badge with 离线前
  const offlineFencedTab = mountTab(ui, {
    open: true,
    controlMode: 'thin-client',
    connectionState: 'control_offline',
    readonlySnapshot: true,
    lastSyncedAt: Date.now() - 10_000,
    offlineReason: 'CONTROL_UNREACHABLE',
    clusterRole: 'fenced_standby',
    clusterId: CLUSTER_ID,
    centerNodeId: LONG_NODE_ID,
    controlEpoch: 5,
    maxKnownEpoch: 8,
    fencedReason: 'HIGHER_EPOCH',
    localRepos: [],
    callUiTool: async () => ({ ok: true }),
    onStateUpdated: () => {},
  });
  const offlineTabText = offlineFencedTab.textOf();
  assert.match(offlineTabText, /离线前.*fenced_standby/, 'Offline tab badge with last-known fenced state must label 离线前');
  offlineFencedTab.unmount();

  // Cold offline shows no pre-offline fenced badge
  const coldOfflineTab = mountTab(ui, {
    open: true,
    controlMode: 'thin-client',
    connectionState: 'control_offline',
    readonlySnapshot: true,
    lastSyncedAt: 0,
    offlineReason: 'CONTROL_UNREACHABLE',
    clusterRole: 'center',
    clusterId: CLUSTER_ID,
    localRepos: [],
    callUiTool: async () => ({ ok: true }),
    onStateUpdated: () => {},
  });
  const coldTabText = coldOfflineTab.textOf();
  assert.equal(coldTabText.includes('离线前'), false);
  assert.equal(coldTabText.includes('fenced_standby'), false);
  assert.equal(coldTabText.includes('split_brain_conflict'), false);
  coldOfflineTab.unmount();
});

test('Slice B (#377): useRepoOperations skips auto github repo fetch and suppresses healthy toast on online+fenced Thin Client', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react'; export { useRepoOperations } from '@/hooks/useRepoOperations';`
  );

  for (const tc of [
    { clusterRole: 'fenced_standby', fencedReason: 'HIGHER_EPOCH' },
    { clusterRole: 'split_brain_conflict', fencedReason: 'SPLIT_BRAIN_CONFLICT' },
  ]) {
    const calls = [];
    const toasts = [];
    let hookResult = null;
    const fencedState = {
      controlMode: 'thin-client',
      connectionState: 'online',
      readonlySnapshot: false,
      offlineReason: '',
      clusterRole: tc.clusterRole,
      fencedReason: tc.fencedReason,
      controlEpoch: 5,
      maxKnownEpoch: 8,
      auth: { ok: true, login: 'octocat', error: '' },
      config: { repos: [{ repo: 'acme/app', scopeKey: 'github.com|default|acme/app' }], subscriptions: [], dispatchEnabled: false },
    };
    const m = ui.__mount(
      (props) => {
        hookResult = ui.useRepoOperations(props);
        return null;
      },
      {
        state: fencedState,
        activeScopeKey: 'github.com|default|acme/app',
        activeRepo: '',
        activeRepoRef: { current: '' },
        stateEpochRef: { current: 0 },
        dispatchTogglingRef: { current: false },
        thisWindowConvId: 'conv-1',
        setActiveRepo: () => {},
        setErrorMsg: () => {},
        onResetTransientOnRepoSwitch: () => {},
        beginBusy: () => 1,
        endBusy: () => {},
        callUiTool: async (name) => {
          calls.push(name);
          if (name === 'ui_check_health') {
            return {
              ok: true,
              controlMode: 'thin-client',
              connectionState: 'online',
              readonlySnapshot: false,
              clusterRole: tc.clusterRole,
              fencedReason: tc.fencedReason,
              state: fencedState,
            };
          }
          return { ok: true, repos: [] };
        },
        applyNextState: () => {},
        refreshState: async () => fencedState,
        toast: (arg) => toasts.push(arg),
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    m.settle();
    assert.equal(
      calls.includes('ui_list_github_repos'),
      false,
      `useRepoOperations must skip auto refreshGithubRepos when online Thin Client is ${tc.clusterRole}`
    );

    await hookResult.handleCheckHealth();
    const lastToast = toasts.at(-1);
    const toastText = typeof lastToast === 'string' ? lastToast : `${lastToast?.title || ''} ${lastToast?.description || ''}`;
    assert.equal(toastText.includes('连接状态正常'), false, `handleCheckHealth on ${tc.clusterRole} must NOT toast 连接状态正常`);
    assert.match(toastText, /远端 Center 处于护栏保护态/, `handleCheckHealth on ${tc.clusterRole} must warn 远端 Center 处于护栏保护态`);
    assert.equal(lastToast?.variant, 'destructive');
    m.unmount();
  }

  // Control check: healthy online Thin Client auto-fetches repos and toasts 连接状态正常
  const healthyCalls = [];
  const healthyToasts = [];
  let healthyHook = null;
  const healthyState = {
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    offlineReason: '',
    clusterRole: 'center',
    fencedReason: '',
    auth: { ok: true, login: 'octocat', error: '' },
    config: { repos: [], subscriptions: [], dispatchEnabled: false },
  };
  const mHealthy = ui.__mount(
    (props) => {
      healthyHook = ui.useRepoOperations(props);
      return null;
    },
    {
      state: healthyState,
      activeScopeKey: '',
      activeRepo: '',
      activeRepoRef: { current: '' },
      stateEpochRef: { current: 0 },
      dispatchTogglingRef: { current: false },
      thisWindowConvId: 'conv-1',
      setActiveRepo: () => {},
      setErrorMsg: () => {},
      onResetTransientOnRepoSwitch: () => {},
      beginBusy: () => 1,
      endBusy: () => {},
      callUiTool: async (name) => {
        healthyCalls.push(name);
        if (name === 'ui_check_health') {
          return { ok: true, controlMode: 'thin-client', connectionState: 'online', readonlySnapshot: false, clusterRole: 'center', state: healthyState };
        }
        return { ok: true, repos: [] };
      },
      applyNextState: () => {},
      refreshState: async () => healthyState,
      toast: (arg) => healthyToasts.push(arg),
    }
  );
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(healthyCalls.includes('ui_list_github_repos'), true);
  await healthyHook.handleCheckHealth();
  assert.equal(healthyToasts.at(-1)?.title, '连接状态正常');
  mHealthy.unmount();
});

test('Slice B (#377): App.tsx locks every remote write surface with isUiReadonly while preserving isReadonlyOffline connectivity semantics', () => {
  const appSrc = readSrc('src/ui/App.tsx');
  assert.match(
    appSrc,
    /const isUiReadonly\s*=\s*(?:isReadonlyOffline\s*\|\|\s*isRemoteCenterFenced\(state\)|isUiWriteLocked\(state\))/
  );
  assert.match(appSrc, /!isReadonlyOffline &&[\s\S]*?!identityGuideDismissed/);
  assert.match(appSrc, /shouldHideOfflineBannerActions\(\{[\s\S]*?\bisReadonlyOffline\b/);
  assert.match(appSrc, /<ThinClientScopePlaceholder[\s\S]*?isReadonlyOffline=\{isReadonlyOffline\}[\s\S]*?busy=\{Boolean\(busyMsg\) \|\| isUiReadonly\}/);
  assert.match(appSrc, /const controlOnline\s*=\s*state\?\.connectionState !== 'control_offline' &&\s*!state\?\.readonlySnapshot &&\s*state\?\.controlOnline !== false/);
  for (const tag of [
    'AppHeader',
    'SessionGateView',
    'ConnectRepoView',
    'ConnectRepoFooter',
    'TasksView',
    'ChannelMessagesView',
    'WindowBindDialog',
    'FactoryInitDialog',
    'ActivitySheet',
    'BusinessFlowSheet',
    'TeamSheet',
    'RoleDetailSheet',
    'ChannelThreadSheet',
  ]) {
    const block = appSrc.match(new RegExp(`<${tag}\\b[\\s\\S]*?\\/>`))?.[0] || '';
    assert.ok(block.length > 0, `Expected <${tag} ... /> in App.tsx`);
    assert.match(block, /\breadonly=\{isUiReadonly\}/, `<${tag}> must receive readonly={isUiReadonly}`);
  }
  const appHeaderBlock = appSrc.match(/<AppHeader\b[\s\S]*?\/>/)?.[0] || '';
  assert.match(appHeaderBlock, /dispatchToggling=\{repoOps\.dispatchToggling \|\| isUiReadonly\}/);
  assert.match(appHeaderBlock, /highlightDispatch=\{\s*!isUiReadonly &&[^}]*'enable_dispatch'/);
  assert.match(appHeaderBlock, /onChangeRepo=\{thisWindow\.convId && !isUiReadonly/);
  assert.match(appSrc, /disabled=\{isUiReadonly \|\| Boolean\(handshake\.identifyWait\)\}/);
  assert.match(appSrc, /disabled=\{isUiReadonly \|\| roleMgr\.syncingFactoryDrift\}/);
  const nextStepBlock = appSrc.match(/<NextStepCard\b[\s\S]*?\/>/)?.[0] || '';
  assert.match(nextStepBlock, /busy=\{Boolean\(busyMsg\) \|\| isUiReadonly\}/);
  assert.match(nextStepBlock, /readonly=\{isUiReadonly\}/);
  assert.match(appSrc, /officeActions\s*=\s*\{[\s\S]*?readonly:\s*isUiReadonly/);
  const taskSheetBlock = appSrc.match(/<TaskSheet\b[\s\S]*?\/>/)?.[0] || '';
  assert.match(taskSheetBlock, /busy=\{Boolean\(busyMsg\) \|\| isUiReadonly\}/);
  const settingsDialogBlock = appSrc.match(/<SettingsDialog\b[\s\S]*?<WindowBindDialog\b/)?.[0] || '';
  assert.equal(/\breadonly\s*=/.test(settingsDialogBlock), false, 'App.tsx must not pass readonly to SettingsDialog');
});

test('Slice B (#377): TeamOffice, NextStepCard, RoleDetailSheet, RoleSettingsForm & useWindowHandshake enforce write lock and block in-flight confirms across dynamic fence transitions', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { TooltipProvider } from '@/components/ui/tooltip';
     export { RoleStationsView } from '@/components/RoleStationsView';
     export { TeamOffice } from '@/components/TeamOffice';
     export { NextStepCard } from '@/components/NextStepCard';
     export { RoleDetailSheet } from '@/components/RoleDetailSheet';
     export { RoleSettingsForm } from '@/components/RoleSettingsForm';
     export { useWindowHandshake } from '@/hooks/useWindowHandshake';`
  );

  const localNodeId = 'node:local-thin-client';
  const centerNodeId = 'node:remote-center-host';
  const controlSub = {
    id: 'sub:ctrl',
    repo: 'acme/service',
    scopeKey: REMOTE_SCOPE,
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-this-win',
    nodeId: localNodeId,
    hostId: 'antigravity',
    boundNodeId: localNodeId,
    boundHostId: 'antigravity',
    maxConcurrent: 1,
    model: 'inherit',
    fallbackModels: [],
    playbookPath: '',
    promptTemplate: '',
    cooldownSec: 20,
    rules: { itemKinds: ['issue'], matchAllOpen: false, allLabels: [], anyLabels: [], excludeLabels: [], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: [], assignees: [], unassignedOnly: false },
    poolMembers: [],
  };
  const plannerSub = {
    ...controlSub,
    id: 'sub:planner',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    conversationId: '',
    nodeId: '',
    hostId: '',
    boundNodeId: '',
    boundHostId: '',
  };
  const subsList = [controlSub, plannerSub];
  const subsMap = new Map(subsList.map((s) => [s.id, s]));
  const agents = [
    {
      subscriptionId: 'sub:ctrl',
      repo: 'acme/service',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      status: 'idle',
      conversationId: 'conv-this-win',
      boundNodeId: localNodeId,
      boundHostId: 'antigravity',
      activeTasks: [],
      pendingTasks: [],
      pendingInboxCount: 0,
      claimedInboxCount: 0,
      memberStates: [],
    },
    {
      subscriptionId: 'sub:planner',
      repo: 'acme/service',
      name: 'Planner',
      unit: 'Planner',
      role: 'planner',
      enabled: true,
      routeMode: 'per-role',
      status: 'unbound',
      conversationId: '',
      activeTasks: [],
      pendingTasks: [],
      pendingInboxCount: 0,
      claimedInboxCount: 0,
      memberStates: [],
    },
  ];

  // 1. RoleStationsView -> TeamOffice: online+fenced (controlOnline: true, readonly: true) locks identify/unbind/bind while keeping details & channel enabled
  let identifyCalls = 0;
  let unbindCalls = 0;
  let switchCalls = 0;
  let bindDialogCalls = 0;
  let detailCalls = 0;
  let channelCalls = 0;
  const fencedOfficeMount = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.RoleStationsView, p)),
    {
      repo: 'acme/service',
      tasks: [],
      subscriptions: subsList,
      agentStates: agents,
      readonly: true,
      onInspectTask: () => {},
      officeActions: {
        thisWindow: { convId: 'conv-this-win', source: 'host' },
        localNodeId,
        localHostId: 'antigravity',
        centerNodeId,
        centerHostId: 'codex',
        controlOnline: true,
        isThinClient: true,
        readonly: true,
        conversationTitles: { 'conv-this-win': 'Current Window' },
        identifying: false,
        onIdentify: () => { identifyCalls += 1; },
        onUnbind: () => { unbindCalls += 1; },
        onSwitchRole: () => { switchCalls += 1; },
        onOpenBindDialog: () => { bindDialogCalls += 1; },
        onOpenRoleDetail: () => { detailCalls += 1; },
        onOpenHumanChannel: () => { channelCalls += 1; },
      },
    }
  );
  const reidentifyBtn = findButtonByText(fencedOfficeMount, /^重新识别本窗口$/);
  const unbindWinBtn = findButtonByText(fencedOfficeMount, /^解除本窗口绑定$/);
  const switchPlannerBtn = findButtonByText(fencedOfficeMount, /^切换本窗口为 Planner$/);
  const bindOtherBtn = findButtonByText(fencedOfficeMount, /^绑定其他对话$/);
  const detailBtns = findButtonsByText(fencedOfficeMount, /^查看角色详情与设置$/);
  const channelBtn = findButtonByText(fencedOfficeMount, /^外部沟通渠道设置$/);
  assert.ok(reidentifyBtn && reidentifyBtn.props?.disabled, '重新识别本窗口 must be disabled during fenced readonly');
  assert.ok(unbindWinBtn && unbindWinBtn.props?.disabled, '解除本窗口绑定 must be disabled during fenced readonly');
  assert.ok(switchPlannerBtn && switchPlannerBtn.props?.disabled, '切换本窗口为 Planner must be disabled during fenced readonly');
  assert.ok(bindOtherBtn && bindOtherBtn.props?.disabled, '绑定其他对话 must be disabled during fenced readonly');
  assert.ok(detailBtns.length > 0 && !detailBtns[0].props?.disabled, '查看角色详情与设置 must remain enabled');
  assert.ok(channelBtn && !channelBtn.props?.disabled, '外部沟通渠道设置 must remain enabled');
  fencedOfficeMount.clickElement(reidentifyBtn);
  fencedOfficeMount.clickElement(unbindWinBtn);
  fencedOfficeMount.clickElement(switchPlannerBtn);
  fencedOfficeMount.clickElement(bindOtherBtn);
  assert.equal(identifyCalls + unbindCalls + switchCalls + bindDialogCalls, 0);
  fencedOfficeMount.clickElement(detailBtns[0]);
  fencedOfficeMount.clickElement(channelBtn);
  assert.equal(detailCalls, 1);
  assert.equal(channelCalls, 1);
  fencedOfficeMount.unmount();

  // 2. NextStepCard collapses enable_dispatch prompt when readonly=true
  const boundControlOnly = [{ ...controlSub }];
  const nextStepHealthy = ui.__mount((p) => ui.createElement(ui.NextStepCard, p), {
    subscriptions: boundControlOnly,
    dispatchEnabled: false,
    bindingWait: null,
    thisWindowHasRole: true,
    busy: false,
    readonly: false,
    onBindRole: () => {},
    onBindMember: () => {},
    onOpenBindDialog: () => {},
  });
  assert.match(nextStepHealthy.textOf(), /打开右上角「自动派发」开关即可开始/);
  nextStepHealthy.update({
    subscriptions: boundControlOnly,
    dispatchEnabled: false,
    bindingWait: null,
    thisWindowHasRole: true,
    busy: true,
    readonly: true,
    onBindRole: () => {},
    onBindMember: () => {},
    onOpenBindDialog: () => {},
  });
  assert.equal(nextStepHealthy.textOf().includes('自动派发'), false, 'NextStepCard must collapse enable_dispatch guidance when readonly');
  nextStepHealthy.unmount();

  // 3. Dynamic healthy -> fenced -> healthy transition closes/blocks in-flight unbind confirm dialogs and restores afterwards
  let dynUnbindCalls = 0;
  const officeProps = {
    agents: [agents[0]],
    blocked: new Set(),
    subscriptions: subsMap,
    channelAccountAvatars: {},
    thisWindow: { convId: 'conv-this-win', source: 'host' },
    localNodeId,
    localHostId: 'antigravity',
    centerNodeId,
    centerHostId: 'codex',
    controlOnline: true,
    isThinClient: true,
    readonly: false,
    conversationTitles: { 'conv-this-win': 'Current Window' },
    onInspect: () => {},
    onQueue: () => {},
    onUnbind: () => { dynUnbindCalls += 1; },
    onOpenRoleDetail: () => {},
    onOpenBindDialog: () => {},
  };
  const dynOffice = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    officeProps
  );
  dynOffice.clickElement(findButtonByText(dynOffice, /^解除本窗口绑定$/));
  assert.ok(findButtonByText(dynOffice, /^确认解除$/), 'Confirm dialog opens while healthy');
  dynOffice.update({ ...officeProps, readonly: true });
  assert.equal(findButtonByText(dynOffice, /^确认解除$/), undefined, 'In-flight unbind confirm dialog must close when transitioning to readonly');
  assert.equal(dynUnbindCalls, 0);
  dynOffice.update({ ...officeProps, readonly: false });
  assert.equal(findButtonByText(dynOffice, /^确认解除$/), undefined, 'Recovery must require a fresh unbind request');
  dynOffice.clickElement(findButtonByText(dynOffice, /^解除本窗口绑定$/));
  dynOffice.clickElement(findButtonByText(dynOffice, /^确认解除$/));
  assert.equal(dynUnbindCalls, 1, 'Unbind confirm works again after recovery to healthy');
  dynOffice.unmount();

  let detailUnbindCalls = 0;
  const detailProps = {
    sub: controlSub,
    repos: ['acme/service'],
    occupancies: [],
    conversationTitles: { 'conv-this-win': 'Current Window' },
    bindingWait: null,
    controlOnline: true,
    isThinClient: true,
    readonly: false,
    thisWindowConvId: 'conv-this-win',
    activeTab: 'overview',
    onTabChange: () => {},
    onClose: () => {},
    onOpenBindDialog: () => {},
    onUnbind: () => { detailUnbindCalls += 1; },
    onOpenHumanChannel: () => {},
    onSaveSub: async () => {},
    onDeleteSub: async () => {},
  };
  const dynDetail = ui.__mount((p) => ui.createElement(ui.RoleDetailSheet, p), detailProps);
  dynDetail.clickElement(findButtonByText(dynDetail, /^解除$/));
  assert.ok(findButtonByText(dynDetail, /^确认解绑$/), 'RoleDetailSheet unbind confirm opens while healthy');
  dynDetail.update({ ...detailProps, readonly: true });
  assert.equal(findButtonByText(dynDetail, /^确认解绑$/), undefined, 'RoleDetailSheet unbind confirm must close when transitioning to readonly');
  assert.equal(detailUnbindCalls, 0);
  dynDetail.update({ ...detailProps, readonly: false });
  assert.equal(findButtonByText(dynDetail, /^确认解绑$/), undefined, 'Recovery must not reopen the role confirmation');
  dynDetail.clickElement(findButtonByText(dynDetail, /^解除$/));
  dynDetail.clickElement(findButtonByText(dynDetail, /^确认解绑$/));
  assert.equal(detailUnbindCalls, 1, 'RoleDetailSheet unbind works again after recovery');
  dynDetail.unmount();

  let deleteCalls = 0;
  const formProps = {
    sub: plannerSub,
    repos: ['acme/service'],
    readonly: false,
    onSave: async () => {},
    onDelete: async () => { deleteCalls += 1; },
  };
  const dynForm = ui.__mount((p) => ui.createElement(ui.RoleSettingsForm, p), formProps);
  dynForm.clickElement(findButtonByText(dynForm, /^删除角色$/));
  assert.ok(findButtonByText(dynForm, /^确认删除$/), 'RoleSettingsForm delete confirm opens while healthy');
  dynForm.update({ ...formProps, readonly: true });
  assert.equal(findButtonByText(dynForm, /^确认删除$/), undefined, 'RoleSettingsForm delete confirm must close when transitioning to readonly');
  assert.equal(deleteCalls, 0);
  dynForm.update({ ...formProps, readonly: false });
  dynForm.clickElement(findButtonByText(dynForm, /^删除角色$/));
  dynForm.clickElement(findButtonByText(dynForm, /^确认删除$/));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(deleteCalls, 1, 'RoleSettingsForm delete works again after recovery');
  dynForm.unmount();

  // 4. useWindowHandshake checks synchronous stateRef at submit/call time
  const rpcCalls = [];
  const sentMessages = [];
  const healthyState = {
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    clusterRole: 'center',
    config: { repos: [], subscriptions: subsList, dispatchEnabled: false },
  };
  const fencedState = {
    ...healthyState,
    clusterRole: 'fenced_standby',
    fencedReason: 'HIGHER_EPOCH',
  };
  const sharedStateRef = { current: healthyState };
  let hookHandle = null;
  const hookMount = ui.__mount(
    (p) => {
      hookHandle = ui.useWindowHandshake(p);
      return null;
    },
    {
      state: healthyState,
      stateRef: sharedStateRef,
      activeScopeKey: REMOTE_SCOPE,
      activeRepo: 'acme/service',
      thisWindow: { convId: 'conv-this-win', source: 'host' },
      appRef: {
        current: {
          sendMessage: async (msg) => {
            sentMessages.push(msg);
            return { isError: false };
          },
        },
      },
      paneNonceRef: { current: 'nonce-1' },
      paneIdentifiedConvRef: { current: null },
      verifiedConvIdRef: { current: 'conv-this-win' },
      setPaneIdentifiedConv: () => {},
      setErrorMsg: () => {},
      setChangingRepo: () => {},
      onOpenRoleDetailById: () => {},
      onCloseActivitySheet: () => {},
      beginBusy: () => 1,
      endBusy: () => {},
      callUiTool: async (name, args) => {
        rpcCalls.push({ name, args });
        return { ok: true, state: sharedStateRef.current };
      },
      applyNextState: () => {},
      toast: () => {},
    }
  );
  // Synchronous transition of stateRef before React re-render
  sharedStateRef.current = fencedState;
  await hookHandle.handleUnbind({ subscriptionId: 'sub:ctrl', memberId: '', label: 'Control', role: 'control', currentConvId: 'conv-this-win', currentMode: 'bound' });
  await hookHandle.startIdentifyWindow();
  await hookHandle.handleSwitchThisWindowRole(null, { subscriptionId: 'sub:planner', memberId: '', label: 'Planner', role: 'planner', currentConvId: '', currentMode: 'bound' });
  assert.equal(rpcCalls.length, 0, 'useWindowHandshake must block all write RPCs when stateRef is fenced');
  assert.equal(sentMessages.length, 0, 'useWindowHandshake must block app.sendMessage when stateRef is fenced');

  // Recover stateRef -> unbind succeeds
  sharedStateRef.current = healthyState;
  await hookHandle.handleUnbind({ subscriptionId: 'sub:ctrl', memberId: '', label: 'Control', role: 'control', currentConvId: 'conv-this-win', currentMode: 'bound' });
  assert.equal(rpcCalls.some((c) => c.name === 'ui_bind_conversation'), true, 'useWindowHandshake unbind recovers once stateRef returns to center');
  hookMount.unmount();
});

test('Slice B (#377) AC-r2: useRoleManager & useRepoOperations reject stale receipts/errors across fence transitions and work normally when healthy', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { useRoleManager } from '@/hooks/useRoleManager';
     export { useRepoOperations } from '@/hooks/useRepoOperations';`
  );

  const sub = {
    id: 'sub:worker',
    repo: 'acme/service',
    scopeKey: REMOTE_SCOPE,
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
    rules: { itemKinds: ['issue'], matchAllOpen: false, allLabels: [], anyLabels: [], excludeLabels: [], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: [], assignees: [], unassignedOnly: false },
    poolMembers: [],
  };
  const makeState = (clusterRole = 'center', lastSyncedAt = 1000) => ({
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    clusterRole,
    fencedReason: clusterRole === 'center' ? '' : clusterRole === 'split_brain_conflict' ? 'SPLIT_BRAIN_CONFLICT' : 'HIGHER_EPOCH',
    lastSyncedAt,
    config: {
      repos: [
        { id: 'repo:service', repo: 'acme/service', scopeKey: REMOTE_SCOPE, alias: 's', localPath: '/tmp/s', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
        { id: 'repo:other', repo: 'acme/other', scopeKey: 'github.com|default|acme/other', alias: 'o', localPath: '/tmp/o', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
      ],
      subscriptions: [sub],
      dispatchEnabled: false,
    },
  });

  // 1. All 7 useRoleManager write entry points reject stale receipts & stale errors when fence activates in-flight
  const roleCases = [
    { name: 'ui_save_subscription', invoke: (h) => h.handleSaveSub(sub) },
    { name: 'ui_import_factory', invoke: (h) => h.handleSyncFactoryDrift() },
    { name: 'ui_dismiss_factory_drift', invoke: (h) => h.handleDismissFactoryDrift('hash-1') },
    { name: 'ui_delete_subscription', invoke: (h) => h.handleDeleteSub('sub:worker') },
    { name: 'ui_release_slot', invoke: (h) => h.handleReleaseSlot({ number: 1, slot: 'default' }) },
    { name: 'ui_channel_retry_inbox', invoke: (h) => h.handleRetryChannelInbox({ id: 9 }) },
    { name: 'ui_channel_dismiss_inbox', invoke: (h) => h.handleDismissChannelInbox(9) },
  ];

  for (const role of ['fenced_standby', 'split_brain_conflict']) {
    for (const outcome of ['resolve', 'reject']) {
      for (const tc of roleCases) {
        if (tc.name === 'ui_dismiss_factory_drift' && outcome === 'reject') continue;
        const healthy = makeState('center', 1000);
        const fenced = makeState(role, 2000);
        const stateRef = { current: healthy };
        const stateEpochRef = { current: 1 };
        const writeLockEpochRef = { current: 0 };
        const applied = [];
        const toasts = [];
        const errors = [];
        let pendingDeferred = null;
        let hookHandle = null;

        const m = ui.__mount(
          (p) => {
            hookHandle = ui.useRoleManager(p);
            return null;
          },
          {
            state: healthy,
            stateRef,
            stateEpochRef,
            writeLockEpochRef,
            activeScopeKey: REMOTE_SCOPE,
            activeRepo: 'acme/service',
            activeSubs: [sub],
            setErrorMsg: (msg) => { if (msg) errors.push(msg); },
            beginBusy: () => 1,
            endBusy: () => {},
            callUiTool: async () => new Promise((resolve, reject) => { pendingDeferred = { resolve, reject }; }),
            applyNextState: (next) => { applied.push(next); },
            toast: (tArg) => { toasts.push(tArg); },
          }
        );

        const p = tc.invoke(hookHandle);
        assert.ok(pendingDeferred, `Expected ${tc.name} to invoke callUiTool`);
        stateRef.current = fenced;
        stateEpochRef.current += 1;
        writeLockEpochRef.current += 1;

        if (outcome === 'resolve') {
          pendingDeferred.resolve({ ok: true, state: healthy, importResult: { subscriptions: [sub] }, drainResult: { dispatchedCount: 1 } });
        } else {
          pendingDeferred.reject(new Error(`late-${tc.name}-error`));
        }
        await p;
        assert.equal(applied.length, 0, `${tc.name} (${role}/${outcome}) must NOT applyNextState after fence`);
        assert.equal(toasts.length, 0, `${tc.name} (${role}/${outcome}) must NOT toast after fence`);
        assert.equal(errors.length, 0, `${tc.name} (${role}/${outcome}) must NOT overwrite errorMsg after fence`);
        m.unmount();
      }
    }
  }

  // 2. Healthy control: useRoleManager operations succeed and update state + toast when center is healthy
  {
    const healthy = makeState('center', 1000);
    const updated = makeState('center', 1500);
    const stateRef = { current: healthy };
    const stateEpochRef = { current: 1 };
    const writeLockEpochRef = { current: 0 };
    const applied = [];
    const toasts = [];
    let hookHandle = null;
    const m = ui.__mount(
      (p) => {
        hookHandle = ui.useRoleManager(p);
        return null;
      },
      {
        state: healthy,
        stateRef,
        stateEpochRef,
        writeLockEpochRef,
        activeScopeKey: REMOTE_SCOPE,
        activeRepo: 'acme/service',
        activeSubs: [sub],
        setErrorMsg: () => {},
        beginBusy: () => 1,
        endBusy: () => {},
        callUiTool: async () => ({ ok: true, state: updated }),
        applyNextState: (next) => { applied.push(next); },
        toast: (tArg) => { toasts.push(tArg); },
      }
    );
    await hookHandle.handleSaveSub(sub);
    assert.equal(applied.length, 1);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0]?.title, '角色设置已保存');
    m.unmount();
  }

  // 3. useRepoOperations stale error suppression & writePending delayed refreshState race
  for (const role of ['fenced_standby', 'split_brain_conflict']) {
    const healthy = makeState('center', 1000);
    const fenced = makeState(role, 2000);
    const stateRef = { current: healthy };
    const stateEpochRef = { current: 1 };
    const writeLockEpochRef = { current: 0 };
    const activeScopeKeyRef = { current: REMOTE_SCOPE };
    const activeRepoRef = { current: 'acme/service' };
    const applied = [];
    const toasts = [];
    const errors = [];
    let refreshDeferred = null;
    let hookHandle = null;

    const m = ui.__mount(
      (p) => {
        hookHandle = ui.useRepoOperations(p);
        return null;
      },
      {
        state: healthy,
        stateRef,
        activeScopeKey: REMOTE_SCOPE,
        activeScopeKeyRef,
        activeRepo: 'acme/service',
        activeRepoRef,
        stateEpochRef,
        writeLockEpochRef,
        dispatchTogglingRef: { current: false },
        thisWindowConvId: 'conv-1',
        setActiveScopeKey: (sk) => { activeScopeKeyRef.current = sk; },
        setActiveRepo: (r) => { activeRepoRef.current = r; },
        setErrorMsg: (msg) => { if (msg) errors.push(msg); },
        onResetTransientOnRepoSwitch: () => {},
        beginBusy: () => 1,
        endBusy: () => {},
        callUiTool: async (name) => {
          if (name === 'ui_bind_conversation_repo') {
            return { ok: false, code: 'CONTROL_WRITE_PENDING', errorCode: 'CONTROL_WRITE_PENDING' };
          }
          if (name === 'ui_sync_now') {
            return new Promise((_, reject) => {
              setTimeout(() => {
                stateRef.current = fenced;
                stateEpochRef.current += 1;
                writeLockEpochRef.current += 1;
                reject(new Error('late-sync-err'));
              }, 10);
            });
          }
          return { ok: true, state: healthy };
        },
        applyNextState: (next) => { applied.push(next); },
        refreshState: () => new Promise((resolve) => { refreshDeferred = resolve; }),
        toast: (tArg) => { toasts.push(tArg); },
      }
    );

    const linkPromise = hookHandle.handleLinkExistingRepo('acme/other', 'github.com|default|acme/other');
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(refreshDeferred, 'writePending handleLinkExistingRepo must call refreshState');
    stateRef.current = fenced;
    stateEpochRef.current += 1;
    writeLockEpochRef.current += 1;
    refreshDeferred(healthy);
    await linkPromise;
    assert.equal(activeScopeKeyRef.current, REMOTE_SCOPE, `${role} writePending stale refresh must NOT mutate activeScopeKey`);
    assert.equal(activeRepoRef.current, 'acme/service', `${role} writePending stale refresh must NOT mutate activeRepo`);
    assert.equal(toasts.length, 0, `${role} writePending stale refresh must NOT toast 已切换预览仓库`);

    // Reset back to healthy and verify stale sync error is suppressed
    stateRef.current = healthy;
    await hookHandle.handleSyncNow();
    assert.equal(errors.length, 0, `${role} stale ui_sync_now error must NOT overwrite errorMsg`);
    assert.equal(toasts.length, 0, `${role} stale ui_sync_now error must NOT toast failure`);
    m.unmount();
  }
});
