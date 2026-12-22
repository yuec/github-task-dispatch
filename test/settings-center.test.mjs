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
    (el) => el.tag === 'button' && mounted.textOf(el).includes('全部对话')
  )[0];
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

test('static hygiene gate: 3 prod deps, zero U+00B7 in settings center files and dist/app.html', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
  const files = [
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
  }
});
