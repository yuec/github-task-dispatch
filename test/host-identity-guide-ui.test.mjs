import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { bundleThinClientUiHarness } from './helpers/thin-client-ui-harness.mjs';
import { PROJECT_ROOT, readSrc } from './helpers/host-target-ui-harness.mjs';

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

function makeBaseState(overrides = {}) {
  const repos = overrides.repos ?? [];
  const subs = overrides.subscriptions ?? [];
  return {
    controlMode: 'control',
    connectionState: 'online',
    readonlySnapshot: false,
    controlOnline: true,
    localNodeId: 'node-local',
    centerNodeId: '',
    controlNodeId: '',
    centerHostId: '',
    lastSyncedAt: Date.now(),
    offlineReason: '',
    currentConversationId: 'conv-first-run-1',
    sessionRepo: '',
    sessionScopeKey: '',
    activeScopeKey: '',
    scope: null,
    workspaceContext: null,
    conversationTitles: { 'conv-first-run-1': 'First Run Session' },
    hostInfo: {
      id: 'codex',
      label: 'Codex',
      capabilities: {
        uiSurface: 'aux-pane',
        sidecarControl: 'external',
        sidecarHost: 'external',
      },
    },
    controlServer: { enabled: false, host: '', port: 0, displayName: '' },
    controlRuntime: {
      listening: false,
      url: '',
      host: '',
      port: 0,
      pid: null,
      mode: '',
      nodeId: '',
      instanceBootId: '',
      pubKeyFp: '',
      displayName: '',
      lastError: '',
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
    auth: { ok: true, login: 'dev-user', error: '' },
    githubAccountsAuth: {},
    sidecar: {
      running: true,
      status: 'running',
      lastTickAt: Date.now(),
      lastError: '',
      updatedAt: Date.now(),
      stale: false,
    },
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

function mountApp(ui) {
  return ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
}

test('issue #342: architectural guardrails — reuses SettingsDialog connection tab without localStorage or U+00B7', () => {
  const cardSrc = readSrc('src/ui/components/HostIdentityGuideCard.tsx');
  const appSrc = readSrc('src/ui/App.tsx');

  assert.equal(cardSrc.includes('\u00b7'), false, 'HostIdentityGuideCard must not contain U+00B7');
  assert.equal(cardSrc.includes('localStorage'), false, 'HostIdentityGuideCard must not touch localStorage');
  assert.equal(appSrc.includes('localStorage'), false, 'App.tsx must not persist guide dismissal in localStorage');
  assert.equal(
    cardSrc.includes('ui_control_server_toggle') || cardSrc.includes('ui_control_pair_accept'),
    false,
    'HostIdentityGuideCard must NOT duplicate Control Center or Thin Client pairing logic'
  );
  assert.equal(
    fs.existsSync(path.join(PROJECT_ROOT, 'src/ui/components/HostIdentityGuideCard.tsx')),
    true
  );
});

test('issue #342 AC-1/AC-2/AC-3: first-run guide shows above ConnectRepoView, opens connection tab on both buttons, dismisses per-session without blocking repo connect', async (t) => {
  const ui = await bundleThinClientUiHarness(t);
  const toolCalls = [];

  const firstRunState = makeBaseState({
    repos: [],
    controlMode: 'control',
    controlRuntime: null,
  });

  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    toolCalls.push({ name, args });
    if (name === 'ui_get_state') {
      return toolJson(firstRunState);
    }
    if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
      return toolJson({
        ok: true,
        repos: [
          {
            nameWithOwner: 'acme/starter-repo',
            description: 'Starter standalone repository',
            isPrivate: false,
            updatedAt: '',
          },
        ],
      });
    }
    if (name === 'ui_action' && args?.action === 'ui_connect_repo') {
      const repoEntry = makeRepoEntry(args?.params?.repo || 'acme/starter-repo');
      return toolJson({
        ok: true,
        connectResult: { repo: repoEntry, factoryProbeError: '' },
        state: makeBaseState({
          repos: [repoEntry],
          sessionRepo: repoEntry.repo,
          sessionScopeKey: repoEntry.scopeKey,
        }),
      });
    }
    return toolJson({ ok: true });
  };

  const mounted = mountApp(ui);
  const text1 = await waitForAppText(mounted, /acme\/starter-repo/);

  // Guide card must render AND appear strictly above ConnectRepoView heading
  const guideIdx = text1.indexOf('首次使用？可先选择本端运行角色');
  const connectHeadingIdx = text1.indexOf('为当前对话关联 GitHub 仓库');
  assert.ok(guideIdx !== -1, 'Guide card title must be visible on unconfigured first run');
  assert.ok(connectHeadingIdx !== -1, 'ConnectRepoView heading must remain visible');
  assert.ok(
    guideIdx < connectHeadingIdx,
    `HostIdentityGuideCard (${guideIdx}) must render above ConnectRepoView (${connectHeadingIdx})`
  );

  // Must NOT be blocked: ConnectRepoView's 接入 button must be enabled immediately while guide is visible
  const connectRepoBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '接入'
  )[0];
  assert.ok(connectRepoBtn, 'ConnectRepoView 接入 button must be rendered while guide card is open');
  assert.equal(Boolean(connectRepoBtn.props?.disabled), false, '接入 button must NOT be blocked by guide card');

  // Click button 1: 作为 Control 中心 -> opens SettingsDialog on connection tab
  const centerBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('作为 Control 中心')
  )[0];
  assert.ok(centerBtn, '作为 Control 中心 button must exist');
  mounted.clickElement(centerBtn);
  const afterCenterClick = mounted.textOf();
  assert.match(afterCenterClick, /设置中心/);
  assert.match(afterCenterClick, /全局宿主连接、配对与网络诊断/);
  assert.match(afterCenterClick, /一键启动 Control 中心/);
  assert.match(afterCenterClick, /一键配对并接入/);
  mounted.unmount();

  // Fresh mount: Click button 2: 接入已有 Control -> opens SettingsDialog on connection tab
  const mounted2 = mountApp(ui);
  await waitForAppText(mounted2, /acme\/starter-repo/);
  const thinClientBtn = mounted2.findAll(
    (el) => el.tag === 'button' && mounted2.textOf(el).includes('接入已有 Control')
  )[0];
  assert.ok(thinClientBtn, '接入已有 Control button must exist');
  mounted2.clickElement(thinClientBtn);
  const afterThinClick = mounted2.textOf();
  assert.match(afterThinClick, /设置中心/);
  assert.match(afterThinClick, /全局宿主连接、配对与网络诊断/);
  assert.match(afterThinClick, /粘贴配对码/);
  mounted2.unmount();

  // Fresh mount: Dismiss guide card via 暂不设置 -> hides only for current session and leaves ConnectRepoView working
  const mounted3 = mountApp(ui);
  await waitForAppText(mounted3, /acme\/starter-repo/);
  const dismissBtn = mounted3.findAll(
    (el) => el.tag === 'button' && mounted3.textOf(el).includes('暂不设置')
  )[0];
  assert.ok(dismissBtn, '暂不设置 dismiss button must exist');
  mounted3.clickElement(dismissBtn);
  const afterDismiss = mounted3.textOf();
  assert.equal(afterDismiss.includes('首次使用？可先选择本端运行角色'), false, 'Guide card must hide after dismiss');
  assert.match(afterDismiss, /acme\/starter-repo/, 'ConnectRepoView must remain usable after dismiss');

  // Unmount & re-mount (new session) -> guide card must reappear because dismissal is session-only
  mounted3.unmount();
  const remounted = mountApp(ui);
  const remountText = await waitForAppText(remounted, /acme\/starter-repo/);
  assert.match(
    remountText,
    /首次使用？可先选择本端运行角色/,
    'Guide card must reappear in a fresh session when still unconfigured'
  );

  // Directly connect a repo while guide is visible (verifying non-blocking standalone flow)
  const connectDirectlyBtn = remounted.findAll(
    (el) => el.tag === 'button' && remounted.textOf(el).trim() === '接入'
  )[0];
  assert.ok(connectDirectlyBtn);
  remounted.clickElement(connectDirectlyBtn);
  await waitForAppText(remounted, /仓库已接入|acme\/starter-repo/);
  const connectCall = toolCalls.find((c) => c.name === 'ui_action' && c.args?.action === 'ui_connect_repo');
  assert.ok(connectCall, 'Clicking 接入 directly while guide is visible must call ui_connect_repo');
  remounted.unmount();
});

test('issue #342 AC-1 negative/boundary cases: hidden when hasRepos, isThinClient, controlRuntime.listening, or readonlyOffline', async (t) => {
  const ui = await bundleThinClientUiHarness(t);
  const alpha = makeRepoEntry('acme/alpha');

  const scenarios = [
    {
      name: 'hasRepos=true (existing repo configured, viewing ConnectRepoView)',
      state: makeBaseState({ repos: [alpha], sessionRepo: '', sessionScopeKey: '' }),
      waitPattern: /关联本对话|为当前对话关联 GitHub 仓库/,
    },
    {
      name: 'isThinClient=true (already paired as Thin Client with 0 repos)',
      state: makeBaseState({ repos: [], controlMode: 'thin-client', centerNodeId: 'node-center' }),
      waitPattern: /为当前对话关联 GitHub 仓库/,
    },
    {
      name: 'controlRuntime.listening=true (Control center already listening with 0 repos)',
      state: makeBaseState({
        repos: [],
        controlMode: 'control',
        controlRuntime: {
          listening: true,
          url: 'https://127.0.0.1:49889',
          host: '127.0.0.1',
          port: 49889,
          pid: 123,
          mode: 'embedded',
          nodeId: 'node-local',
          instanceBootId: 'boot-1',
          pubKeyFp: 'a'.repeat(64),
          displayName: 'Local Center',
          lastError: '',
        },
      }),
      waitPattern: /为当前对话关联 GitHub 仓库/,
    },
    {
      name: 'isReadonlyOffline=true (control_offline with 0 repos)',
      state: makeBaseState({
        repos: [],
        controlMode: 'control',
        connectionState: 'control_offline',
        readonlySnapshot: true,
        offlineReason: 'NETWORK_DOWN',
      }),
      waitPattern: /Control 离线/,
    },
  ];

  for (const scenario of scenarios) {
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(scenario.state);
      if (name === 'ui_action' && args?.action === 'ui_list_github_repos') {
        return toolJson({ ok: true, repos: [] });
      }
      return toolJson({ ok: true });
    };

    const mounted = mountApp(ui);
    const txt = await waitForAppText(mounted, scenario.waitPattern);
    assert.equal(
      txt.includes('首次使用？可先选择本端运行角色'),
      false,
      `Guide card MUST NOT render when ${scenario.name}`
    );
    assert.equal(
      txt.includes('作为 Control 中心'),
      false,
      `作为 Control 中心 button MUST NOT render in main view when ${scenario.name}`
    );
    mounted.unmount();
  }
});
