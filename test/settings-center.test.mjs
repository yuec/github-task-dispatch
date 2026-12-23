import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultConfig } from '../src/shared/config.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeControlSub(repo = 'acme/app', overrides = {}) {
  return {
    id: `sub:${repo.replace('/', '__')}:control`,
    repo,
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-ctrl',
    maxConcurrent: 1,
    model: 'inherit',
    fallbackModels: [],
    playbookPath: 'factory/playbooks/control.md',
    promptTemplate: '',
    cooldownSec: 15,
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
      bestOf2Slots: ['candidate-a', 'candidate-b'],
    },
    poolMembers: [],
    ...overrides,
  };
}

function makeRepoConfig(repo = 'acme/app') {
  return {
    id: `repo:${repo}`,
    repo,
    alias: repo.split('/')[1] || repo,
    localPath: `/tmp/${repo.split('/')[1] || 'repo'}`,
    enabled: true,
    factoryConfigPath: 'factory/config.json',
    allowSelfWakeMarkers: true,
    githubAccountId: '',
  };
}

function makeSlackProvider() {
  return {
    id: 'slack',
    name: 'Slack',
    status: 'ready',
    description: 'Slack Bot',
    capabilities: {
      inbound: true,
      outbound: true,
      threads: true,
      mentions: true,
      channelDiscovery: true,
    },
    credentialFields: [
      { key: 'botToken', label: 'Bot Token', secret: true, placeholder: 'xoxb-...' },
    ],
  };
}

function makeSlackAccount(id = 'acct-1', overrides = {}) {
  return {
    id,
    provider: 'slack',
    label: 'ControlBot',
    accountName: 'ControlBot',
    accountId: 'U_BOT_1',
    botId: 'B_BOT_1',
    appId: 'A_BOT_1',
    workspaceId: 'T_TEAM_1',
    workspaceName: 'Acme Workspace',
    scopes: ['channels:read', 'chat:write', 'app_mentions:read'],
    transportMode: 'polling',
    hasBotToken: true,
    hasAppToken: false,
    ...overrides,
  };
}

test('legacy RepoSettingsDialog.tsx and SlackChannelDialog.tsx shells are removed', () => {
  assert.equal(
    fs.existsSync(path.join(PROJECT_ROOT, 'src/ui/components/RepoSettingsDialog.tsx')),
    false,
    'RepoSettingsDialog.tsx must be deleted without compatibility wrapper'
  );
  assert.equal(
    fs.existsSync(path.join(PROJECT_ROOT, 'src/ui/components/slack/SlackChannelDialog.tsx')),
    false,
    'SlackChannelDialog.tsx must be deleted without compatibility wrapper'
  );
});

test('AppHeader exposes single 设置 gear entry (with and without activeRepo) and RepoSwitcher omits 仓库设置', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-settings-hdr-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { AppHeader } from '@/components/AppHeader';`,
      `export { RepoSwitcher } from '@/components/RepoSwitcher';`,
    ],
  });

  const baseState = {
    version: '1.0.0',
    config: { ...createDefaultConfig(), repos: [makeRepoConfig('acme/app')], subscriptions: [] },
    sidecar: { running: true, status: 'running', lastTickAt: Date.now(), lastError: '' },
    auth: { ok: true, login: 'octocat', error: '' },
    toolchain: {
      gh: { found: true, bin: 'gh' },
      agentapi: { found: true, bin: 'agy' },
      hostRuntime: { id: 'antigravity', label: 'Antigravity', bin: 'agy', found: true },
    },
    channelProviders: [],
    channelCursors: [],
    channelRuntimeStatus: {},
  };

  // 1. No activeRepo -> AppHeader still shows 设置 gear button
  let openCount = 0;
  const noRepoHdr = await harness.mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.AppHeader, p)),
    {
      state: baseState,
      activeRepo: '',
      activeSubs: [],
      busyMsg: '',
      alertCount: 0,
      onOpenSettings: () => {
        openCount += 1;
      },
      onToggleDispatch: () => {},
      onSyncNow: () => {},
      onOpenActivity: () => {},
    }
  );
  const noRepoGear = noRepoHdr.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '设置'
  )[0];
  assert.ok(noRepoGear, 'AppHeader must render 设置 gear button when no repo is active');
  noRepoHdr.clickElement(noRepoGear);
  assert.equal(openCount, 1);
  noRepoHdr.unmount();

  // 2. With activeRepo -> AppHeader renders 设置 gear button, RepoSwitcher has NO 仓库设置
  const withRepoHdr = await harness.mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.AppHeader, p)),
    {
      state: baseState,
      activeRepo: 'acme/app',
      activeSubs: [makeControlSub('acme/app')],
      busyMsg: '',
      alertCount: 0,
      onOpenSettings: () => {
        openCount += 1;
      },
      onChangeRepo: () => {},
      onToggleDispatch: () => {},
      onSyncNow: () => {},
      onOpenActivity: () => {},
    }
  );
  const withRepoGear = withRepoHdr.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '设置'
  )[0];
  assert.ok(withRepoGear, 'AppHeader must render 设置 gear button when activeRepo is set');
  withRepoHdr.clickElement(withRepoGear);
  assert.equal(openCount, 2);
  assert.equal(
    withRepoHdr.textOf().includes('仓库设置'),
    false,
    'RepoSwitcher dropdown must no longer contain duplicate 仓库设置 entry'
  );
  withRepoHdr.unmount();
});

test('SettingsDialog groups 3 module Tabs with scope labels, supports global-only mode without activeRepo, and guards Slack staged switch', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-settings-tabs-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { SettingsDialog } from '@/components/settings/SettingsDialog';`,
    ],
  });

  const wrap = (child) =>
    ui.createElement(ui.ToastProvider, null, ui.createElement(ui.TooltipProvider, null, child));

  // 1. Without active repo: repo tab is disabled, opens on global session tab, and accounts tab manages global GitHub pool
  const noRepoCalls = [];
  let noRepoState = {
    config: { ...createDefaultConfig(), repos: [], subscriptions: [], githubAccounts: [] },
    githubAccountsAuth: {},
  };
  const noRepoDlg = await harness.mount(
    (p) => wrap(ui.createElement(ui.SettingsDialog, p)),
    {
      open: true,
      repoConfig: null,
      subscriptions: [],
      githubAccounts: noRepoState.config.githubAccounts,
      githubAccountsAuth: noRepoState.githubAccountsAuth,
      defaultAuth: { ok: true, login: 'octocat', error: '' },
      ephemeralSessionCleanup: 'archive',
      callUiTool: async (name, args) => {
        noRepoCalls.push({ name, args });
        if (name === 'ui_discover_github_accounts') {
          return {
            count: 1,
            accounts: [{ host: 'github.com', login: 'global-alice', active: true, source: 'gh-cli' }],
          };
        }
        if (name === 'ui_add_github_account') {
          const acct = {
            id: 'ghacct:global-alice',
            label: 'global-alice',
            login: 'global-alice',
            host: 'github.com',
            source: 'gh-cli',
          };
          noRepoState = {
            config: { ...noRepoState.config, githubAccounts: [acct] },
            githubAccountsAuth: { [acct.id]: { ok: true, login: 'global-alice', error: '' } },
          };
          return { ok: true, account: acct, state: noRepoState };
        }
        return { state: noRepoState };
      },
      onStateUpdated: (next) => {
        noRepoState = next;
      },
      onClose: () => {},
      onOpenFactoryInit: () => {},
      onDeleteRepo: async () => {},
    }
  );

  const repoTab = noRepoDlg.findAll(
    (el) => el.props?.role === 'tab' && noRepoDlg.textOf(el).includes('常规与仓库')
  )[0];
  const accountsTab = noRepoDlg.findAll(
    (el) => el.props?.role === 'tab' && noRepoDlg.textOf(el).includes('账户与渠道')
  )[0];
  const sessionTab = noRepoDlg.findAll(
    (el) => el.props?.role === 'tab' && noRepoDlg.textOf(el).includes('会话与调度')
  )[0];
  assert.ok(repoTab && accountsTab && sessionTab);
  assert.equal(Boolean(repoTab.props?.disabled), true, '常规与仓库 tab must be disabled when no repo is open');
  assert.ok(noRepoDlg.textOf().includes('临时会话结束后'), 'No-repo mode must open global 会话与调度 tab');

  noRepoDlg.clickElement(accountsTab);
  noRepoDlg.settle();
  assert.ok(noRepoDlg.textOf().includes('全局池'));
  assert.ok(noRepoDlg.textOf().includes('外部沟通渠道按仓库角色绑定'));

  const globalDiscoverBtn = noRepoDlg.findAll(
    (el) => el.tag === 'button' && noRepoDlg.textOf(el).includes('一键发现 gh 账户')
  )[0];
  assert.ok(globalDiscoverBtn);
  noRepoDlg.clickElement(globalDiscoverBtn);
  await new Promise((r) => setTimeout(r, 20));
  noRepoDlg.settle();
  const addCall = noRepoCalls.find((c) => c.name === 'ui_add_github_account');
  assert.ok(addCall, 'Global discover must add account without bindRepo');
  assert.equal(addCall.args.bindRepo, undefined);
  noRepoDlg.unmount();

  // 2. With active repo + configured Slack + staged account switch guard across tab switch & close
  const repoConfig = makeRepoConfig('acme/app');
  const acct1 = makeSlackAccount('acct-1', { label: 'OldBot', accountName: 'OldBot' });
  const acct2 = makeSlackAccount('acct-2', { label: 'NewBot', accountName: 'NewBot', botId: 'B_BOT_2' });
  const sub = makeControlSub('acme/app', {
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-1',
      channelId: 'C_OLD',
      channelName: 'ctrl-app',
      triggerMode: 'mention',
      triggerKeywords: [],
      notifyOnEscalation: true,
      maxAutomatedHops: 8,
    },
  });

  let closeCalled = 0;
  let activeTab = 'accounts';
  const activeDlg = await harness.mount(
    (p) => wrap(ui.createElement(ui.SettingsDialog, p)),
    {
      open: true,
      activeTab,
      onTabChange: (tNext) => {
        activeTab = tNext;
        activeDlg.update({ ...activeDlgProps(), activeTab });
      },
      channelSubId: sub.id,
      channelFocus: 'bot',
      channelFocusKey: 1,
      repoConfig,
      subscriptions: [sub],
      allSubscriptions: [sub],
      channelProviders: [makeSlackProvider()],
      channelAccounts: [acct1, acct2],
      callUiTool: async (name, args) => {
        if (name === 'ui_channel_list_targets') {
          if (args?.accountId === 'acct-2') {
            return { targets: [{ id: 'C_OTHER', name: 'general', kind: 'channel', isMember: true }] };
          }
          return { targets: [{ id: 'C_OLD', name: 'ctrl-app', kind: 'channel', isMember: true }] };
        }
        return {};
      },
      onStateUpdated: () => {},
      onClose: () => {
        closeCalled += 1;
      },
      onOpenFactoryInit: () => {},
      onDeleteRepo: async () => {},
    }
  );
  function activeDlgProps() {
    return {
      open: true,
      activeTab,
      onTabChange: (tNext) => {
        activeTab = tNext;
        activeDlg.update({ ...activeDlgProps(), activeTab });
      },
      channelSubId: sub.id,
      channelFocus: 'bot',
      channelFocusKey: 1,
      repoConfig,
      subscriptions: [sub],
      allSubscriptions: [sub],
      channelProviders: [makeSlackProvider()],
      channelAccounts: [acct1, acct2],
      callUiTool: async (name, args) => {
        if (name === 'ui_channel_list_targets') {
          if (args?.accountId === 'acct-2') {
            return { targets: [{ id: 'C_OTHER', name: 'general', kind: 'channel', isMember: true }] };
          }
          return { targets: [{ id: 'C_OLD', name: 'ctrl-app', kind: 'channel', isMember: true }] };
        }
        return {};
      },
      onStateUpdated: () => {},
      onClose: () => {
        closeCalled += 1;
      },
      onOpenFactoryInit: () => {},
      onDeleteRepo: async () => {},
    };
  }
  await new Promise((r) => setTimeout(r, 20));
  activeDlg.settle();

  // Select acct-2 (not in C_OLD -> stagedAccountId set)
  const newBotBtn = activeDlg.findAll(
    (el) => el.props?.['data-stub-item'] !== undefined || activeDlg.textOf(el).includes('NewBot')
  ).find((el) => typeof el.props?.onClick === 'function' && activeDlg.textOf(el).includes('NewBot'));
  assert.ok(newBotBtn, 'Accounts tab should render Slack BotConnectStep with NewBot');
  activeDlg.clickElement(newBotBtn);
  await new Promise((r) => setTimeout(r, 20));
  activeDlg.settle();
  assert.ok(activeDlg.textOf().includes('待选频道（未生效）'));

  // Attempting to switch to 会话与调度 tab while stagedAccountId is active must be blocked!
  const sessionTab2 = activeDlg.findAll(
    (el) => el.props?.role === 'tab' && activeDlg.textOf(el).includes('会话与调度')
  )[0];
  activeDlg.clickElement(sessionTab2);
  await new Promise((r) => setTimeout(r, 20));
  activeDlg.settle();
  assert.equal(activeTab, 'accounts', 'Staged bot switch must block tab change');
  assert.ok(activeDlg.textOf().includes('新机器人尚未绑定可用频道'));

  // Attempting to close via 完成 must also be blocked
  const finishBtn = activeDlg.findAll(
    (el) => el.tag === 'button' && activeDlg.textOf(el).trim() === '完成'
  )[0];
  activeDlg.clickElement(finishBtn);
  await new Promise((r) => setTimeout(r, 20));
  activeDlg.settle();
  assert.equal(closeCalled, 0);

  // Cancel switch -> now tab switch to 会话与调度 and close succeed
  const cancelSwitchBtn = activeDlg.findAll(
    (el) => el.tag === 'button' && activeDlg.textOf(el).trim() === '取消切换'
  )[0];
  activeDlg.clickElement(cancelSwitchBtn);
  await new Promise((r) => setTimeout(r, 20));
  activeDlg.settle();
  activeDlg.clickElement(sessionTab2);
  await new Promise((r) => setTimeout(r, 20));
  activeDlg.settle();
  assert.equal(activeTab, 'session');
  assert.ok(activeDlg.textOf().includes('临时会话结束后'));
  activeDlg.unmount();
});

test('App integration routes AppHeader 设置 and Slack direct triggers through unified openSettings', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-settings-app-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { App } from '@/App';`,
    ],
  });

  const sub = makeControlSub('acme/app', {
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-1',
      channelId: 'C_CTRL',
      channelName: 'ctrl-app',
      triggerMode: 'mention',
      triggerKeywords: [],
      notifyOnEscalation: true,
      maxAutomatedHops: 8,
    },
  });
  const acct = makeSlackAccount('acct-1', { scopes: ['channels:read'] });
  const appState = {
    version: '1.0.0',
    sessionRepo: 'acme/app',
    currentConversationId: 'conv-ctrl',
    config: {
      ...createDefaultConfig(),
      repos: [makeRepoConfig('acme/app')],
      subscriptions: [sub],
      channelAccounts: [acct],
    },
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
    syncStates: [],
    sidecar: { running: true, status: 'running', lastTickAt: Date.now(), lastError: '' },
    auth: { ok: true, login: 'octocat', error: '' },
    toolchain: {
      gh: { found: true, bin: 'gh' },
      agentapi: { found: true, bin: 'agy' },
      hostRuntime: { id: 'antigravity', label: 'Antigravity', bin: 'agy', found: true },
    },
    channelProviders: [makeSlackProvider()],
    channelScopeGaps: {
      'acct-1': {
        accountId: 'acct-1',
        missing: ['files:read'],
        uses: ['读取附件'],
      },
    },
    channelCursors: [{ subscriptionId: sub.id, provider: 'slack', status: 'ok', lastSyncedAt: Date.now() }],
    channelRuntimeStatus: { 'acct-1': { status: 'polling', lastError: '' } },
    channelInboxSummary: { items: [] },
  };

  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') return { structuredContent: appState };
    if (name === 'ui_action' && args?.action === 'ui_channel_list_messages') {
      return { structuredContent: { messages: [], knownUsers: [], hasMore: false } };
    }
    if (name === 'ui_action' && args?.action === 'ui_channel_list_targets') {
      return { structuredContent: { targets: [{ id: 'C_CTRL', name: 'ctrl-app', kind: 'channel', isMember: true }] } };
    }
    return { structuredContent: {} };
  };

  const mounted = await harness.mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  await new Promise((r) => setTimeout(r, 40));
  mounted.settle();

  // 1. Click AppHeader gear -> opens 设置中心 on 常规与仓库
  const gearBtn = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '设置'
  )[0];
  assert.ok(gearBtn);
  mounted.clickElement(gearBtn);
  mounted.settle();
  assert.ok(mounted.textOf().includes('设置中心'));
  assert.ok(mounted.textOf().includes('标签与流程同步'));

  const closeBtn = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭'
  )[0];
  assert.ok(closeBtn);
  mounted.clickElement(closeBtn);
  mounted.settle();
  assert.equal(mounted.textOf().includes('设置中心'), false);

  // 2. Open 全部对话 -> click 补齐权限 -> opens 设置中心 directly on 账户与渠道 with permissions focus!
  const msgBtn = mounted.findAll(
    (el) => el.tag === 'button' && (el.props?.value === 'messages' || el.props?.['aria-label'] === '打开全部对话')
  )[0];
  assert.ok(msgBtn, 'BossDesk MessageSquare button should exist');
  if (msgBtn) {
    mounted.clickElement(msgBtn);
    await new Promise((r) => setTimeout(r, 30));
    mounted.settle();
    const fixPermBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '补齐权限'
    )[0];
    assert.ok(fixPermBtn, 'ChannelMessagesView should render 补齐权限 CTA');
    mounted.clickElement(fixPermBtn);
    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();
    assert.ok(mounted.textOf().includes('设置中心'));
    assert.ok(mounted.textOf().includes('补齐 Slack Bot 权限'));
    assert.ok(mounted.textOf().includes('files:read'));
  }

  mounted.unmount();
});

test('SessionScheduleTab renders 6 global running params, validates invalid values locally, and persists via ui_save_config', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-settings-params-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { SettingsDialog } from '@/components/settings/SettingsDialog';`,
    ],
  });

  let currentGlobal = {
    ...createDefaultConfig(),
    pollIntervalSec: 30,
    channelPollIntervalSec: 3,
    strictPriorityBarrier: false,
    defaultOccupancyTtlMin: 45,
    defaultModel: 'inherit',
    defaultFallbackModels: ['flash'],
    notifyDesktop: true,
  };
  const saveCalls = [];
  const makeProps = () => ({
    open: true,
    defaultTab: 'session',
    repoConfig: null,
    subscriptions: [],
    globalConfig: currentGlobal,
    channelPollIntervalSec: currentGlobal.channelPollIntervalSec,
    ephemeralSessionCleanup: currentGlobal.ephemeralSessionCleanup,
    callUiTool: async (name, args) => {
      saveCalls.push({ name, args });
      if (name === 'ui_save_config') {
        currentGlobal = { ...currentGlobal, ...args };
        return { state: { config: currentGlobal } };
      }
      return {};
    },
    onStateUpdated: (next) => {
      if (next?.config) {
        currentGlobal = next.config;
        mounted.update(makeProps());
      }
    },
    onClose: () => {},
    onOpenFactoryInit: () => {},
    onDeleteRepo: async () => {},
  });

  const mounted = await harness.mount(
    (p) =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.SettingsDialog, p))
      ),
    makeProps()
  );

  const txt = mounted.textOf();
  for (const label of [
    'GitHub 轮询周期（秒）',
    '外部渠道轮询周期（秒）',
    '槽位占用超时 TTL（分钟）',
    '全局默认模型',
    '全局回退模型链（逗号分隔）',
    '严格优先级栅栏',
    '桌面通知',
  ]) {
    assert.ok(txt.includes(label), `Missing label: ${label}`);
  }

  const inputs = mounted.findAll((el) => el.tag === 'input');
  assert.equal(inputs[0].props.value, '30');
  assert.equal(inputs[1].props.value, '3');
  assert.equal(inputs[2].props.value, '45');
  assert.equal(inputs[3].props.value, 'inherit');
  assert.equal(inputs[4].props.value, 'flash');

  // 1. Invalid values -> inline validation errors, ZERO ui_save_config calls
  mounted.changeValue(inputs[0], '5');
  mounted.changeValue(inputs[1], '1');
  mounted.changeValue(inputs[2], '999');
  mounted.changeValue(inputs[3], 'bad model!');
  mounted.changeValue(inputs[4], 'flash, bad@model!');
  mounted.settle();

  const form = mounted.findAll((el) => el.tag === 'form')[0];
  assert.ok(form);
  assert.equal(
    Boolean(form.props.noValidate),
    true,
    'Params form must set noValidate so browser validation does not swallow custom errors'
  );
  mounted.submitForm(form);
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();

  assert.equal(saveCalls.length, 0, 'Invalid values must not call ui_save_config');
  const errTxt = mounted.textOf();
  assert.ok(errTxt.includes('GitHub 轮询周期（秒）需为 10-3600 之间的整数'));
  assert.ok(errTxt.includes('外部渠道轮询周期（秒）需为 3-300 之间的整数'));
  assert.ok(errTxt.includes('槽位占用超时 TTL（分钟）需为 5-480 之间的整数'));
  assert.ok(errTxt.includes('全局默认模型格式无效'));
  assert.ok(errTxt.includes('回退模型链包含无效模型名称'));

  // 2. Valid normalized values ('060', 'flash,flash_lite') -> persists via ui_save_config & syncs normalized drafts
  const inputs2 = mounted.findAll((el) => el.tag === 'input');
  mounted.changeValue(inputs2[0], '060');
  mounted.changeValue(inputs2[1], '10');
  mounted.changeValue(inputs2[2], '120');
  mounted.changeValue(inputs2[3], 'pro');
  mounted.changeValue(inputs2[4], 'flash,flash_lite');
  mounted.settle();

  const form2 = mounted.findAll((el) => el.tag === 'form')[0];
  mounted.submitForm(form2);
  await new Promise((r) => setTimeout(r, 20));
  mounted.settle();

  assert.deepEqual(saveCalls[0], {
    name: 'ui_save_config',
    args: {
      pollIntervalSec: 60,
      channelPollIntervalSec: 10,
      defaultOccupancyTtlMin: 120,
      defaultModel: 'pro',
      defaultFallbackModels: ['flash', 'flash_lite'],
    },
  });
  const inputsAfterSave = mounted.findAll((el) => el.tag === 'input');
  assert.equal(inputsAfterSave[0].props.value, '60');
  assert.equal(inputsAfterSave[4].props.value, 'flash, flash_lite');
  assert.equal(
    mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '重置').length,
    0,
    'Reset button must disappear once normalized drafts match saved config'
  );

  // 3. Switches (strictPriorityBarrier & notifyDesktop) persist via ui_save_config
  const switches = mounted.findAll((el) => el.props?.role === 'switch');
  assert.equal(switches.length, 2);
  mounted.clickElement(switches[0]);
  await new Promise((r) => setTimeout(r, 15));
  mounted.clickElement(switches[1]);
  await new Promise((r) => setTimeout(r, 15));

  assert.deepEqual(saveCalls[1], {
    name: 'ui_save_config',
    args: { strictPriorityBarrier: true },
  });
  assert.deepEqual(saveCalls[2], {
    name: 'ui_save_config',
    args: { notifyDesktop: false },
  });
  mounted.unmount();
});

test('static hygiene gate: 3 prod deps, zero U+00B7 in settings center files and dist/app.html', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
  const files = [
    'src/server/actions/sidecar.mjs',
    'src/shared/config.mjs',
    'src/shared/global-config-rules.mjs',
    'src/ui/App.tsx',
    'src/ui/components/AppHeader.tsx',
    'src/ui/components/RepoSwitcher.tsx',
    'src/ui/components/ModeSetupView.tsx',
    'src/ui/hooks/useRepoOperations.ts',
    'src/ui/components/slack/types.ts',
    'src/ui/components/slack/useSlackChannelController.ts',
    'src/ui/components/slack/SlackChannelPanel.tsx',
    'src/ui/components/settings/types.ts',
    'src/ui/components/settings/SettingsDialog.tsx',
    'src/ui/components/settings/RepoGeneralTab.tsx',
    'src/ui/components/settings/AccountsAndChannelsTab.tsx',
    'src/ui/components/settings/SessionScheduleTab.tsx',
    'test/helpers/ui-harness.mjs',
    'test/settings-center.test.mjs',
    'dist/app.html',
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.equal(content.includes('\u00b7'), false, `${rel} must not contain U+00B7`);
    assert.equal(/(xoxb|xapp|xoxe-1)-[0-9]{6,}/.test(content), false, `${rel} must not contain tokens`);
    if (rel.startsWith('src/')) {
      assert.equal(content.includes('ui_toggle_dispatch'), false, `${rel} must not contain removed ui_toggle_dispatch`);
    }
  }
});
