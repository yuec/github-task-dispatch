import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildHardFloorSummaryLines } from '../src/shared/approval-mode.mjs';
import { buildControlWritePendingResponse } from '../src/server/thin-client-writes.mjs';
import { countFileLines, REAL_TOKEN_PATTERN } from '../scripts/static-hygiene.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const APPROVAL_MODES = ['strict', 'balanced', 'risk-only', 'full-auto'];
const MIDDLE_DOT = '\u00b7';
const WAVE2_READONLY_HINT = 'Wave 2 将支持从 Thin Client 回写 Center';
const SCOPE_KEY = 'github.com|ghacct:test01|acme/app';

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8');
}

function makeRepoConfig(overrides = {}) {
  return {
    id: 'repo:acme/app',
    scopeKey: SCOPE_KEY,
    repo: 'acme/app',
    alias: 'app',
    localPath: '/tmp/acme-app',
    enabled: true,
    factoryConfigPath: 'factory/config.json',
    allowSelfWakeMarkers: true,
    ...overrides,
  };
}

function makeApprovalState(overrides = {}) {
  return {
    approvalMode: 'risk-only',
    allowSingleAccount: false,
    isSingleAccountRepo: false,
    singleAccountReason: '',
    hardFloorItems: buildHardFloorSummaryLines(),
    ...overrides,
  };
}

async function loadSettingsBundle(harness) {
  return harness.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { SettingsDialog } from '@/components/settings/SettingsDialog';`,
    ],
  });
}

async function flushAsync(ms = 20) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function findApprovalSelectRoots(mounted) {
  return mounted.findAll((el) => {
    if (el.props?.['data-stub-root'] !== '1') return false;
    if (!APPROVAL_MODES.includes(el.props?.['data-value'])) return false;
    const itemValues = new Set(
      mounted
        .findAll(
          (child) =>
            child.tag === 'button' && APPROVAL_MODES.includes(child.props?.['data-value']),
          el
        )
        .map((child) => child.props['data-value'])
    );
    return APPROVAL_MODES.every((mode) => itemValues.has(mode));
  });
}

function findSelectItemButton(mounted, selectRoot, mode) {
  return mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['data-value'] === mode,
    selectRoot
  )[0];
}

function findFullAutoConfirmContent(mounted) {
  return mounted.findAll((el) => {
    if (el.props?.['data-stub-content'] !== '1') return false;
    const text = mounted.textOf(el);
    return text.includes('full-auto') && text.includes('硬底线');
  })[0];
}

function findSelfReviewCheckboxes(mounted) {
  return mounted.findAll((el) => {
    if (el.props?.role !== 'checkbox') return false;
    let cur = el.parent;
    while (cur) {
      const txt = mounted.textOf(cur);
      if (txt.includes('允许单账号自审自动合入')) return true;
      if (cur.props?.role === 'tabpanel') break;
      cur = cur.parent;
    }
    return false;
  });
}

function findWarningAlerts(mounted) {
  return mounted.findAll((el) => el.props?.role === 'alert');
}

function createMountedSettingsHarness(t, { repoConfig, repoApprovalStates, toolHandler } = {}) {
  let currentRepo = repoConfig ?? makeRepoConfig();
  let currentApprovalStates = repoApprovalStates ?? {};
  const calls = [];

  return {
    get calls() {
      return calls;
    },
    get currentRepo() {
      return currentRepo;
    },
    get currentApprovalStates() {
      return currentApprovalStates;
    },
    async mount(harness, extraProps = {}) {
      const ui = await loadSettingsBundle(harness);
      let mounted;
      const makeProps = (overrides = {}) => ({
        open: true,
        defaultTab: 'repo',
        repoConfig: currentRepo,
        subscriptions: [],
        repoApprovalStates: currentApprovalStates,
        callUiTool: async (name, args) => {
          calls.push({ name, args });
          if (toolHandler) {
            return toolHandler(name, args, {
              setRepo: (nextRepo) => {
                currentRepo = nextRepo;
              },
              setApprovalStates: (nextMap) => {
                currentApprovalStates = nextMap;
              },
              getRepo: () => currentRepo,
              getApprovalStates: () => currentApprovalStates,
            });
          }
          if (name === 'ui_save_repo') {
            const nextApprovalMode = args.approvalMode ?? currentRepo.approvalMode ?? 'risk-only';
            const nextAllowSingle =
              args.autoMergeAllowSingleAccount !== undefined
                ? Boolean(args.autoMergeAllowSingleAccount)
                : Boolean(currentRepo.autoMergeAllowSingleAccount);
            currentRepo = {
              ...currentRepo,
              ...(args.localPath !== undefined ? { localPath: args.localPath } : {}),
              ...(args.approvalMode !== undefined ? { approvalMode: args.approvalMode } : {}),
              ...(args.autoMergeAllowSingleAccount !== undefined
                ? { autoMergeAllowSingleAccount: Boolean(args.autoMergeAllowSingleAccount) }
                : {}),
            };
            const prevEntry = currentApprovalStates[SCOPE_KEY];
            currentApprovalStates = {
              ...currentApprovalStates,
              [SCOPE_KEY]: makeApprovalState({
                ...(prevEntry || {}),
                approvalMode: nextApprovalMode,
                allowSingleAccount: nextAllowSingle,
              }),
            };
            return {
              ok: true,
              state: {
                config: { repos: [currentRepo] },
                repoApprovalStates: currentApprovalStates,
              },
            };
          }
          return { ok: true };
        },
        onStateUpdated: (next) => {
          if (next?.config?.repos?.[0]) {
            currentRepo = next.config.repos[0];
          }
          if (next?.repoApprovalStates) {
            currentApprovalStates = next.repoApprovalStates;
          }
          mounted.update(makeProps(extraProps));
        },
        onClose: () => {},
        onOpenFactoryInit: () => {},
        onDeleteRepo: async () => {},
        ...overrides,
      });

      mounted = await harness.mount(
        (p) =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.SettingsDialog, p))
          ),
        makeProps(extraProps)
      );
      return { mounted, rerender: (overrides = {}) => mounted.update(makeProps({ ...extraProps, ...overrides })) };
    },
  };
}

test('contract: approval-mode UI files, prop-drilling chain, and shadcn/ui primitive reuse', () => {
  const approvalTypesPath = 'src/ui/types/approval-mode.ts';
  const approvalCardPath = 'src/ui/components/settings/ApprovalModeCard.tsx';
  assert.equal(
    fs.existsSync(path.join(PROJECT_ROOT, approvalTypesPath)),
    true,
    `${approvalTypesPath} must exist`
  );
  assert.equal(
    fs.existsSync(path.join(PROJECT_ROOT, approvalCardPath)),
    true,
    `${approvalCardPath} must exist`
  );

  const approvalTypesSrc = readRepoFile(approvalTypesPath);
  for (const symbol of ['ApprovalMode', 'SingleAccountReason', 'RepoApprovalStateView']) {
    assert.match(
      approvalTypesSrc,
      new RegExp(`export\\s+(type|interface)\\s+${symbol}\\b`),
      `${approvalTypesPath} must export ${symbol}`
    );
  }

  const uiTypesSrc = readRepoFile('src/ui/types.ts');
  assert.match(uiTypesSrc, /repoApprovalStates\?\s*:/, 'AppState must declare optional repoApprovalStates');
  assert.match(uiTypesSrc, /approvalMode\?\s*:/, 'RepoConfig must declare optional approvalMode');
  assert.match(
    uiTypesSrc,
    /autoMergeAllowSingleAccount\?\s*:/,
    'RepoConfig must declare optional autoMergeAllowSingleAccount'
  );

  const settingsTypesSrc = readRepoFile('src/ui/components/settings/types.ts');
  assert.match(
    settingsTypesSrc,
    /repoApprovalStates\?\s*:/,
    'SettingsDialogProps must declare optional repoApprovalStates'
  );

  const settingsDialogSrc = readRepoFile('src/ui/components/settings/SettingsDialog.tsx');
  assert.match(
    settingsDialogSrc,
    /<RepoGeneralTab[\s\S]*?repoApprovalStates\s*=\s*\{repoApprovalStates\}/,
    'SettingsDialog must forward repoApprovalStates to RepoGeneralTab'
  );

  const appSrc = readRepoFile('src/ui/App.tsx');
  assert.match(
    appSrc,
    /<SettingsDialog[\s\S]*?repoApprovalStates\s*=\s*\{state\.repoApprovalStates\}/,
    'App.tsx must pass state.repoApprovalStates to SettingsDialog'
  );

  const cardSrc = readRepoFile(approvalCardPath);
  assert.match(cardSrc, /export\s+function\s+ApprovalModeCard\b/, 'ApprovalModeCard must be exported');
  for (const primitiveImport of [
    '@/components/ui/card',
    '@/components/ui/select',
    '@/components/ui/alert-dialog',
    '@/components/ui/alert',
    '@/components/ui/checkbox',
  ]) {
    assert.equal(
      cardSrc.includes(primitiveImport),
      true,
      `${approvalCardPath} must reuse shadcn/ui primitive ${primitiveImport}`
    );
  }
  assert.equal(
    cardSrc.includes('autoMergeQueue'),
    false,
    `${approvalCardPath} must not contain legacy autoMergeQueue toggle`
  );
  assert.equal(cardSrc.includes('min-w-0'), true, `${approvalCardPath} must include min-w-0 for 360px narrow layout`);
  assert.equal(
    cardSrc.includes('break-words') ||
      cardSrc.includes('overflow-wrap:anywhere') ||
      cardSrc.includes('flex-wrap'),
    true,
    `${approvalCardPath} must wrap/break long content cleanly on 360px narrow viewports`
  );

  const repoGeneralSrc = readRepoFile('src/ui/components/settings/RepoGeneralTab.tsx');
  assert.match(
    repoGeneralSrc,
    /<ApprovalModeCard\b/,
    'RepoGeneralTab.tsx must mount <ApprovalModeCard />'
  );
  assert.equal(
    repoGeneralSrc.includes('autoMergeQueue'),
    false,
    'RepoGeneralTab.tsx must not contain legacy autoMergeQueue toggle'
  );
});

test('positive: unique 4-mode Select defaults legacy snapshots to risk-only and switches strict/balanced/risk-only directly', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-amode-ui-modes-' });
  const ctrl = createMountedSettingsHarness(t, {
    // Legacy repo snapshot without approvalMode and without repoApprovalStates entry
    repoConfig: makeRepoConfig(),
    repoApprovalStates: {},
  });
  const { mounted } = await ctrl.mount(harness);

  const selectRoots = findApprovalSelectRoots(mounted);
  assert.equal(selectRoots.length, 1, 'Must render exactly one 4-mode approval Select');
  assert.equal(
    selectRoots[0].props['data-value'],
    'risk-only',
    'Legacy snapshot without approvalMode must default to risk-only'
  );

  const initialText = mounted.textOf();
  for (const label of ['严格审批', '平衡模式', '仅高风险审批', '全自动模式']) {
    assert.equal(initialText.includes(label), true, `Missing approval mode label: ${label}`);
  }
  assert.equal(initialText.includes('autoMergeQueue'), false, 'UI must not show autoMergeQueue toggle');
  assert.equal(
    /老仓|过渡|legacy/i.test(initialText),
    false,
    'UI must not display legacy migration/transition badges for existing repos'
  );
  assert.equal(
    mounted.findAll((el) => el.props?.role === 'switch').length,
    0,
    'RepoGeneralTab must not render a parallel switch for autoMergeQueue'
  );

  // Switch risk-only -> strict
  mounted.clickElement(findSelectItemButton(mounted, selectRoots[0], 'strict'));
  await flushAsync();
  mounted.settle();

  assert.equal(ctrl.calls.length, 1);
  assert.equal(ctrl.calls[0].name, 'ui_save_repo');
  assert.equal(ctrl.calls[0].args.repo, 'acme/app');
  assert.equal(ctrl.calls[0].args.scopeKey, SCOPE_KEY);
  assert.equal(ctrl.calls[0].args.approvalMode, 'strict');
  assert.notEqual(ctrl.calls[0].args.confirmFullAuto, true);
  assert.equal(findApprovalSelectRoots(mounted)[0].props['data-value'], 'strict');
  assert.equal(
    mounted.textOf().includes('gtd:approved'),
    true,
    'Strict mode 1-line summary must describe gtd:approved gate'
  );

  // Switch strict -> balanced
  mounted.clickElement(findSelectItemButton(mounted, findApprovalSelectRoots(mounted)[0], 'balanced'));
  await flushAsync();
  mounted.settle();

  assert.equal(ctrl.calls.length, 2);
  assert.equal(ctrl.calls[1].name, 'ui_save_repo');
  assert.equal(ctrl.calls[1].args.approvalMode, 'balanced');
  assert.notEqual(ctrl.calls[1].args.confirmFullAuto, true);
  assert.equal(findApprovalSelectRoots(mounted)[0].props['data-value'], 'balanced');

  // Switch balanced -> risk-only
  mounted.clickElement(findSelectItemButton(mounted, findApprovalSelectRoots(mounted)[0], 'risk-only'));
  await flushAsync();
  mounted.settle();

  assert.equal(ctrl.calls.length, 3);
  assert.equal(ctrl.calls[2].name, 'ui_save_repo');
  assert.equal(ctrl.calls[2].args.approvalMode, 'risk-only');
  assert.notEqual(ctrl.calls[2].args.confirmFullAuto, true);
  assert.equal(findApprovalSelectRoots(mounted)[0].props['data-value'], 'risk-only');
  assert.equal(
    mounted.textOf().includes('自动合入'),
    true,
    'risk-only 1-line summary must describe automatic merge behavior'
  );
  mounted.unmount();
});

test('positive/negative: full-auto AlertDialog lists backend hardFloorItems, cancel aborts without write, confirm sends confirmFullAuto: true', async (t) => {
  const hardFloorItems = buildHardFloorSummaryLines();
  const harness = createUiTestHarness(t, { prefix: 'gtd-amode-ui-fullauto-' });
  const ctrl = createMountedSettingsHarness(t, {
    repoConfig: makeRepoConfig({ approvalMode: 'risk-only' }),
    repoApprovalStates: {
      [SCOPE_KEY]: makeApprovalState({
        approvalMode: 'risk-only',
        hardFloorItems,
      }),
    },
  });
  const { mounted } = await ctrl.mount(harness);

  assert.equal(
    findFullAutoConfirmContent(mounted),
    undefined,
    'full-auto AlertDialog must stay closed initially'
  );

  const selectRoots = findApprovalSelectRoots(mounted);
  assert.equal(selectRoots.length, 1, 'Must render exactly one 4-mode approval Select');

  // Trigger non-full-auto -> full-auto
  mounted.clickElement(findSelectItemButton(mounted, selectRoots[0], 'full-auto'));
  await flushAsync();
  mounted.settle();

  assert.equal(ctrl.calls.length, 0, 'Opening full-auto confirmation dialog must not call ui_save_repo');
  assert.equal(
    findApprovalSelectRoots(mounted)[0].props['data-value'],
    'risk-only',
    'Displayed mode must stay at risk-only until confirmed'
  );

  const confirmContent = findFullAutoConfirmContent(mounted);
  assert.ok(confirmContent, 'Selecting full-auto must open AlertDialog listing hard floor restrictions');
  const dialogText = mounted.textOf(confirmContent);
  for (const line of hardFloorItems) {
    assert.equal(dialogText.includes(line), true, `AlertDialog must render backend hardFloorItem: ${line}`);
  }
  assert.equal(dialogText.includes('mcp-server.mjs'), true, 'AlertDialog must list mcp-server.mjs');
  assert.equal(dialogText.includes('approval-mode.mjs'), true, 'AlertDialog must list approval-mode.mjs');

  // Cancel must send zero writes and preserve old mode
  const cancelBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('取消'),
    confirmContent
  )[0];
  assert.ok(cancelBtn, 'full-auto AlertDialog must render a cancel button');
  mounted.clickElement(cancelBtn);
  await flushAsync();
  mounted.settle();

  assert.equal(ctrl.calls.length, 0, 'Canceling full-auto AlertDialog must not send ui_save_repo');
  assert.equal(
    findApprovalSelectRoots(mounted)[0].props['data-value'],
    'risk-only',
    'Mode must remain risk-only after cancel'
  );
  // Follow ThinClientDisconnectDialog.tsx convention: wire onClick on AlertDialogCancel so ui-harness closes dialog
  assert.equal(findFullAutoConfirmContent(mounted), undefined, 'AlertDialog must close after cancel');

  // Select full-auto again and confirm
  mounted.clickElement(findSelectItemButton(mounted, findApprovalSelectRoots(mounted)[0], 'full-auto'));
  await flushAsync();
  mounted.settle();

  const confirmContent2 = findFullAutoConfirmContent(mounted);
  assert.ok(confirmContent2, 'Re-selecting full-auto must reopen AlertDialog');
  const confirmBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('确认'),
    confirmContent2
  )[0];
  assert.ok(confirmBtn, 'full-auto AlertDialog must render a confirm action button');
  mounted.clickElement(confirmBtn);
  await flushAsync();
  mounted.settle();

  assert.equal(ctrl.calls.length, 1, 'Confirming full-auto must send exactly one ui_save_repo call');
  assert.equal(ctrl.calls[0].name, 'ui_save_repo');
  assert.equal(ctrl.calls[0].args.approvalMode, 'full-auto');
  assert.equal(ctrl.calls[0].args.confirmFullAuto, true);
  assert.equal(findFullAutoConfirmContent(mounted), undefined, 'AlertDialog must close after confirm');
  assert.equal(findApprovalSelectRoots(mounted)[0].props['data-value'], 'full-auto');

  // Switching full-auto -> risk-only must NOT reopen confirmation dialog
  mounted.clickElement(findSelectItemButton(mounted, findApprovalSelectRoots(mounted)[0], 'risk-only'));
  await flushAsync();
  mounted.settle();
  assert.equal(findFullAutoConfirmContent(mounted), undefined);
  assert.equal(ctrl.calls.length, 2);
  assert.equal(ctrl.calls[1].args.approvalMode, 'risk-only');
  mounted.unmount();
});

test('positive: single-account warning Alert and Checkbox render in risk-only/full-auto and persist autoMergeAllowSingleAccount', async (t) => {
  for (const scenario of [
    { mode: 'risk-only', reason: 'shared_worker_judge_account' },
    { mode: 'full-auto', reason: 'single_global_account' },
  ]) {
    const harness = createUiTestHarness(t, { prefix: `gtd-amode-ui-single-${scenario.mode}-` });
    const ctrl = createMountedSettingsHarness(t, {
      repoConfig: makeRepoConfig({ approvalMode: scenario.mode, autoMergeAllowSingleAccount: false }),
      repoApprovalStates: {
        [SCOPE_KEY]: makeApprovalState({
          approvalMode: scenario.mode,
          allowSingleAccount: false,
          isSingleAccountRepo: true,
          singleAccountReason: scenario.reason,
        }),
      },
    });
    const { mounted } = await ctrl.mount(harness);

    const alertsText = findWarningAlerts(mounted).map((el) => mounted.textOf(el)).join('\n');
    assert.equal(
      alertsText.includes('AUTO_MERGE_SINGLE_ACCOUNT_BLOCKED'),
      true,
      `[${scenario.mode}/${scenario.reason}] Warning alert must explain AUTO_MERGE_SINGLE_ACCOUNT_BLOCKED`
    );

    const boxes = findSelfReviewCheckboxes(mounted);
    assert.equal(
      boxes.length,
      1,
      `[${scenario.mode}/${scenario.reason}] Must render exactly one single-account Checkbox`
    );
    assert.equal(Boolean(boxes[0].props.disabled), false);
    assert.equal(boxes[0].props['aria-checked'], false);

    // Check -> true
    mounted.clickElement(boxes[0]);
    await flushAsync();
    mounted.settle();

    assert.equal(ctrl.calls.length, 1);
    assert.equal(ctrl.calls[0].name, 'ui_save_repo');
    assert.equal(ctrl.calls[0].args.autoMergeAllowSingleAccount, true);
    assert.equal(findFullAutoConfirmContent(mounted), undefined, 'Toggling checkbox in full-auto must not reopen confirm dialog');
    assert.equal(findSelfReviewCheckboxes(mounted)[0].props['aria-checked'], true);

    // Uncheck -> false
    mounted.clickElement(findSelfReviewCheckboxes(mounted)[0]);
    await flushAsync();
    mounted.settle();

    assert.equal(ctrl.calls.length, 2);
    assert.equal(ctrl.calls[1].name, 'ui_save_repo');
    assert.equal(ctrl.calls[1].args.autoMergeAllowSingleAccount, false);
    assert.equal(findSelfReviewCheckboxes(mounted)[0].props['aria-checked'], false);
    mounted.unmount();
  }
});

test('negative: single-account Checkbox is hidden in strict/balanced or multi-account repos', async (t) => {
  const cases = [
    { name: 'strict-single', mode: 'strict', isSingle: true, reason: 'shared_worker_judge_account' },
    { name: 'balanced-single', mode: 'balanced', isSingle: true, reason: 'single_global_account' },
    { name: 'risk-only-multi', mode: 'risk-only', isSingle: false, reason: '' },
    { name: 'full-auto-multi', mode: 'full-auto', isSingle: false, reason: '' },
  ];
  for (const c of cases) {
    const harness = createUiTestHarness(t, { prefix: `gtd-amode-ui-hide-${c.name}-` });
    const ctrl = createMountedSettingsHarness(t, {
      repoConfig: makeRepoConfig({ approvalMode: c.mode }),
      repoApprovalStates: {
        [SCOPE_KEY]: makeApprovalState({
          approvalMode: c.mode,
          isSingleAccountRepo: c.isSingle,
          singleAccountReason: c.reason,
        }),
      },
    });
    const { mounted } = await ctrl.mount(harness);
    assert.equal(
      findSelfReviewCheckboxes(mounted).length,
      0,
      `[${c.name}] Must not render single-account self-review Checkbox`
    );
    assert.equal(
      mounted.textOf().includes('允许单账号自审自动合入'),
      false,
      `[${c.name}] Must not render single-account Checkbox label`
    );
    mounted.unmount();
  }
});

test('boundary: no_judge_account renders guidance warning and disables invalid Checkbox', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-amode-ui-nojudge-' });
  const ctrl = createMountedSettingsHarness(t, {
    repoConfig: makeRepoConfig({ approvalMode: 'risk-only', autoMergeAllowSingleAccount: false }),
    repoApprovalStates: {
      [SCOPE_KEY]: makeApprovalState({
        approvalMode: 'risk-only',
        isSingleAccountRepo: true,
        singleAccountReason: 'no_judge_account',
      }),
    },
  });
  const { mounted } = await ctrl.mount(harness);

  const alertsText = findWarningAlerts(mounted).map((el) => mounted.textOf(el)).join('\n');
  assert.equal(
    alertsText.includes('Judge') && (alertsText.includes('绑定') || alertsText.includes('账号')),
    true,
    'no_judge_account warning must instruct user to bind an independent Judge GitHub account'
  );

  const boxes = findSelfReviewCheckboxes(mounted);
  assert.equal(boxes.length, 1, 'no_judge_account should render one disabled Checkbox');
  assert.equal(Boolean(boxes[0].props.disabled), true, 'no_judge_account Checkbox must be disabled');

  mounted.clickElement(boxes[0]);
  await flushAsync();
  mounted.settle();
  assert.equal(ctrl.calls.length, 0, 'Clicking disabled no_judge_account Checkbox must not call ui_save_repo');
  mounted.unmount();
});

test('negative: Thin Client CONTROL_WRITE_PENDING surfaces WAVE2_READONLY_HINT without faking success', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-amode-ui-readonly-' });
  const ctrl = createMountedSettingsHarness(t, {
    repoConfig: makeRepoConfig({ approvalMode: 'risk-only', autoMergeAllowSingleAccount: false }),
    repoApprovalStates: {
      [SCOPE_KEY]: makeApprovalState({
        approvalMode: 'risk-only',
        allowSingleAccount: false,
        isSingleAccountRepo: true,
        singleAccountReason: 'shared_worker_judge_account',
      }),
    },
    toolHandler: async (name) => {
      if (name === 'ui_save_repo') {
        return { ok: false, code: 'CONTROL_WRITE_PENDING' };
      }
      return { ok: true };
    },
  });
  const { mounted } = await ctrl.mount(harness);

  const selectRoots = findApprovalSelectRoots(mounted);
  assert.equal(selectRoots.length, 1, 'Must render exactly one 4-mode approval Select');

  // Try switching mode
  mounted.clickElement(findSelectItemButton(mounted, selectRoots[0], 'strict'));
  await flushAsync();
  mounted.settle();

  assert.equal(ctrl.calls.length, 1);
  const txtAfterMode = mounted.textOf();
  assert.equal(
    txtAfterMode.includes(WAVE2_READONLY_HINT),
    true,
    'CONTROL_WRITE_PENDING must surface WAVE2_READONLY_HINT'
  );
  assert.equal(
    /已更新审批模式|已保存审批模式|审批模式已更新/.test(txtAfterMode),
    false,
    'Must not display a fake success toast on CONTROL_WRITE_PENDING'
  );
  assert.equal(
    findApprovalSelectRoots(mounted)[0].props['data-value'],
    'risk-only',
    'Mode must remain risk-only on CONTROL_WRITE_PENDING'
  );

  // Try toggling single-account checkbox
  const boxes = findSelfReviewCheckboxes(mounted);
  assert.equal(boxes.length, 1, 'Must render one single-account Checkbox');
  mounted.clickElement(boxes[0]);
  await flushAsync();
  mounted.settle();

  assert.equal(ctrl.calls.length, 2);
  assert.equal(
    mounted.textOf().includes(WAVE2_READONLY_HINT),
    true,
    'CONTROL_WRITE_PENDING on Checkbox must surface WAVE2_READONLY_HINT'
  );
  assert.equal(
    findSelfReviewCheckboxes(mounted)[0].props['aria-checked'],
    false,
    'Checkbox must stay unchecked on CONTROL_WRITE_PENDING'
  );

  // Also verify SettingsDialog fieldset disables writes when readonly=true
  const readonlyHarness = createUiTestHarness(t, { prefix: 'gtd-amode-ui-ro-fs-' });
  const readonlyCtrl = createMountedSettingsHarness(t, {
    repoConfig: makeRepoConfig({ approvalMode: 'risk-only' }),
    repoApprovalStates: {
      [SCOPE_KEY]: makeApprovalState({ approvalMode: 'risk-only' }),
    },
  });
  const { mounted: roMounted } = await readonlyCtrl.mount(readonlyHarness, { readonly: true });
  const fieldsets = roMounted.findAll((el) => el.tag === 'fieldset' && Boolean(el.props?.disabled));
  assert.equal(fieldsets.length >= 1, true, 'readonly SettingsDialog must wrap repo tab in disabled fieldset');
  roMounted.unmount();
  mounted.unmount();
});

test('negative: full buildControlWritePendingResponse and coded error keep WAVE2_READONLY_HINT intact', async (t) => {
  const realPending = buildControlWritePendingResponse('ui_save_repo').structuredContent;
  assert.equal(Boolean(realPending?.error), true, 'backend response must carry non-empty error');
  for (const mode of ['response', 'throw']) {
    const harness = createUiTestHarness(t, { prefix: `gtd-amode-ui-real-ro-${mode}-` });
    const ctrl = createMountedSettingsHarness(t, {
      repoConfig: makeRepoConfig({ approvalMode: 'risk-only', autoMergeAllowSingleAccount: false }),
      repoApprovalStates: {
        [SCOPE_KEY]: makeApprovalState({
          approvalMode: 'risk-only', allowSingleAccount: false, isSingleAccountRepo: true, singleAccountReason: 'shared_worker_judge_account',
        }),
      },
      toolHandler: async (name) => {
        if (name !== 'ui_save_repo') return { ok: true };
        if (mode === 'throw') throw Object.assign(new Error(realPending.error), { code: 'CONTROL_WRITE_PENDING' });
        return realPending;
      },
    });
    const { mounted } = await ctrl.mount(harness);
    const assertReadonly = async (step, act) => {
      await act(); await flushAsync(); mounted.settle();
      const txt = mounted.textOf();
      assert.equal(txt.includes(WAVE2_READONLY_HINT), true, `[${mode}:${step}] must show WAVE2_READONLY_HINT`);
      assert.equal(txt.includes(realPending.error), false, `[${mode}:${step}] must not leak English error`);
      assert.equal(/已更新审批模式|已启用全自动审批模式|已允许单账号自审自动合入/.test(txt), false, `[${mode}:${step}] no fake success`);
      assert.equal(findApprovalSelectRoots(mounted)[0].props['data-value'], 'risk-only');
      assert.equal(findSelfReviewCheckboxes(mounted)[0].props['aria-checked'], false);
    };
    await assertReadonly('switch', () => mounted.clickElement(findSelectItemButton(mounted, findApprovalSelectRoots(mounted)[0], 'strict')));
    await assertReadonly('checkbox', () => mounted.clickElement(findSelfReviewCheckboxes(mounted)[0]));
    await assertReadonly('full-auto', async () => {
      mounted.clickElement(findSelectItemButton(mounted, findApprovalSelectRoots(mounted)[0], 'full-auto'));
      await flushAsync(); mounted.settle();
      mounted.clickElement(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('确认启用 full-auto'), findFullAutoConfirmContent(mounted))[0]);
    });
    assert.equal(ctrl.calls.length, 3); mounted.unmount();
  }
});

test('boundary: saving localPath omits unmodified approvalMode and autoMergeAllowSingleAccount', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-amode-ui-localpath-' });
  const ctrl = createMountedSettingsHarness(t, {
    repoConfig: makeRepoConfig({
      localPath: '/tmp/old-app',
      approvalMode: 'strict',
      autoMergeAllowSingleAccount: true,
    }),
    repoApprovalStates: {
      [SCOPE_KEY]: makeApprovalState({
        approvalMode: 'strict',
        allowSingleAccount: true,
      }),
    },
  });
  const { mounted } = await ctrl.mount(harness);

  const pathInput = mounted.findAll(
    (el) => el.tag === 'input' && el.props?.value === '/tmp/old-app'
  )[0];
  assert.ok(pathInput, 'Local path input must be rendered');
  mounted.changeValue(pathInput, '/tmp/new-app');
  mounted.settle();

  const saveBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '保存路径'
  )[0];
  assert.ok(saveBtn, '保存路径 button must be rendered');
  mounted.clickElement(saveBtn);
  await flushAsync();
  mounted.settle();

  assert.equal(ctrl.calls.length, 1);
  assert.equal(ctrl.calls[0].name, 'ui_save_repo');
  assert.equal(ctrl.calls[0].args.localPath, '/tmp/new-app');
  assert.equal(
    Object.prototype.hasOwnProperty.call(ctrl.calls[0].args, 'approvalMode'),
    false,
    'handleSaveLocalPath must omit approvalMode'
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(ctrl.calls[0].args, 'autoMergeAllowSingleAccount'),
    false,
    'handleSaveLocalPath must omit autoMergeAllowSingleAccount'
  );
  mounted.unmount();
});

test('hygiene: line-count ceilings, zero U+00B7, and zero real tokens across touched approval-mode UI files', () => {
  const limits = [
    ['src/ui/types/approval-mode.ts', 800],
    ['src/ui/types.ts', 1000],
    ['src/ui/components/settings/types.ts', 800],
    ['src/ui/components/settings/SettingsDialog.tsx', 800],
    ['src/ui/App.tsx', 1223],
    ['src/ui/components/settings/ApprovalModeCard.tsx', 800],
    ['src/ui/components/settings/RepoGeneralTab.tsx', 800],
    ['test/approval-mode-ui.test.mjs', 800],
  ];

  for (const [relPath, maxLines] of limits) {
    const absPath = path.join(PROJECT_ROOT, relPath);
    assert.equal(fs.existsSync(absPath), true, `${relPath} must exist`);
    const content = fs.readFileSync(absPath, 'utf8');
    const lines = countFileLines(content);
    assert.equal(lines <= maxLines, true, `${relPath} has ${lines} lines (limit <= ${maxLines})`);
    assert.equal(content.includes(MIDDLE_DOT), false, `${relPath} must not contain U+00B7`);
    assert.equal(REAL_TOKEN_PATTERN.test(content), false, `${relPath} must not contain real tokens`);
  }
});
