import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function toolJson(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
  };
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTask(repo, number, overrides = {}) {
  return {
    repo,
    number,
    kind: 'issue',
    title: `Task #${number}`,
    body: `Body for #${number}`,
    state: 'open',
    is_draft: false,
    is_merged: false,
    author_login: 'alice',
    html_url: `https://github.com/${repo}/issues/${number}`,
    labels: ['stage:work', 'P2'],
    stage: 'stage:work',
    priority: 'P2',
    priority_rank: 2,
    track: 'track:fast',
    is_best_of_2: false,
    has_winner: false,
    has_human_override: false,
    active_leases: {},
    updated_at_iso: '2026-12-22T00:00:00Z',
    updated_at_ms: 1797900000000,
    ...overrides,
  };
}

function makeSub(repo, unit, role, overrides = {}) {
  return {
    id: `sub:${repo.replace('/', '__')}:${role}`,
    repo,
    name: unit,
    unit,
    role,
    enabled: true,
    routeMode: 'per-role',
    conversationId: '',
    maxConcurrent: 1,
    model: 'inherit',
    fallbackModels: [],
    playbookPath: '',
    promptTemplate: '',
    cooldownSec: 10,
    rules: {
      itemKinds: ['issue'],
      allLabels: [],
      anyLabels: [],
      excludeLabels: [],
      wakeAgentIds: [],
      watchMentions: [],
      allowSelfWakeMarkers: false,
      respectLeases: true,
      bestOf2Enabled: false,
      bestOf2Slots: [],
    },
    poolMembers: [],
    ...overrides,
  };
}

function makeAppState(overrides = {}) {
  const repo = 'acme/alpha';
  return {
    version: '1.0.0',
    config: {
      version: 1,
      dispatchEnabled: true,
      pollIntervalSec: 30,
      defaultModel: 'inherit',
      defaultFallbackModels: [],
      notifyDesktop: false,
      defaultOccupancyTtlMin: 30,
      repos: [
        {
          id: `repo:${repo}`,
          repo,
          alias: 'alpha',
          localPath: '/tmp/alpha',
          enabled: true,
          factoryConfigPath: 'factory/config.json',
          allowSelfWakeMarkers: true,
        },
      ],
      subscriptions: [
        makeSub(repo, 'Control', 'control', {
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acc-1',
            channelId: 'C100',
            channelName: 'ctrl-alpha',
            triggerMode: 'all',
            triggerKeywords: [],
            notifyOnEscalation: true,
            maxAutomatedHops: 2,
          },
        }),
        makeSub(repo, 'Worker-A', 'worker'),
      ],
      githubAccounts: [],
      channelAccounts: [
        {
          id: 'acc-1',
          provider: 'slack',
          label: 'Slack Bot',
          workspaceId: 'T1',
          workspaceName: 'Acme',
          accountId: 'U_BOT',
          botId: 'B_BOT',
          accountName: 'bot',
          scopes: [],
          tokenMask: 'xoxb-***',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    },
    currentConversationId: 'conv-main',
    workspaceContext: {
      localPath: '/tmp/alpha',
      repo,
      hasFactoryConfig: true,
      factoryConfigPath: 'factory/config.json',
    },
    sessionRepo: repo,
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
    syncStates: [],
    sidecar: { running: true, status: 'ok', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false },
    auth: { ok: true, login: 'octocat', error: '' },
    toolchain: {
      gh: { found: true, bin: 'gh' },
      agentapi: { found: true, bin: 'agy' },
      hostRuntime: { id: 'antigravity', label: 'Antigravity', bin: 'agy', found: true },
    },
    ...overrides,
  };
}

test('useTaskInspector + TaskSheet: uncached skeleton, cached timeline loading, refresh spin/disable, race guard, close reset, and failure retry', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-task-sheet-loading-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { App } from '@/App';`,
      `export { ToastProvider, useToast } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { TaskSheet } from '@/components/TaskSheet';`,
      `export { useTaskInspector } from '@/hooks/useTaskInspector';`,
    ],
  });

  const repo = 'acme/alpha';
  const cachedTask = makeTask(repo, 10, {
    title: 'Cached Task Ten',
    body: 'Cached Body Ten',
    stage: 'stage:work',
    priority: 'P1',
  });
  const uncachedTask101 = makeTask(repo, 101, {
    title: 'Uncached Issue 101',
    body: 'Full body from server 101',
    stage: 'stage:judge',
    priority: 'P0',
    labels: ['stage:judge', 'P0'],
  });
  const uncachedTask102 = makeTask(repo, 102, {
    title: 'Uncached Issue 102',
    body: 'Full body from server 102',
    stage: 'stage:done',
    priority: 'P2',
  });
  const uncachedTask103 = makeTask(repo, 103, {
    title: 'Recovered Issue 103',
    body: 'Recovered body 103',
    stage: 'stage:work',
    priority: 'P1',
  });

  const state = makeAppState({ tasks: [cachedTask] });
  const deferredQueue = new Map();
  let readCalls = [];

  const enqueueRead = (num) => {
    const d = makeDeferred();
    const list = deferredQueue.get(num) || [];
    list.push(d);
    deferredQueue.set(num, list);
    return d;
  };

  let inspectorApi = null;

  function HarnessApp() {
    const { toast } = ui.useToast();
    const [busyCount, setBusyCount] = ui.useState(0);
    const inspector = ui.useTaskInspector({
      state,
      activeRepo: repo,
      activeTasks: state.tasks,
      activeSubs: state.config.subscriptions,
      activeReadyChannelSubs: state.config.subscriptions.filter((s) => s.humanChannel?.channelId),
      setErrorMsg: () => {},
      beginBusy: () => {
        setBusyCount((c) => c + 1);
        return 1;
      },
      endBusy: () => setBusyCount((c) => Math.max(0, c - 1)),
      callUiTool: async (name, args) => {
        if (name === 'ui_read_task') {
          readCalls.push(args);
          const list = deferredQueue.get(args.number);
          if (list && list.length > 0) {
            const d = list.shift();
            return await d.promise;
          }
        }
        return {};
      },
      applyNextState: () => {},
      toast,
    });
    inspectorApi = inspector;

    return ui.createElement(ui.TaskSheet, {
      task: inspector.inspectedTask,
      events: inspector.taskEvents,
      taskLogs: inspector.taskLogs,
      subscriptions: state.config.subscriptions,
      triggerSubId: inspector.triggerSubId,
      triggerSlot: inspector.triggerSlot,
      dryRunResult: inspector.dryRunResult,
      busy: busyCount > 0,
      taskLoading: inspector.taskLoading,
      taskRefreshing: inspector.taskRefreshing,
      isPlaceholder: inspector.isTaskPlaceholder,
      hasLoadedDetails: inspector.hasLoadedTaskDetails,
      errorMsg: inspector.taskError,
      dispatchError: inspector.dispatchError,
      anchoredThread: inspector.inspectedTaskThread,
      onChangeTriggerSubId: inspector.handleTriggerSubChange,
      onChangeTriggerSlot: inspector.handleTriggerSlotChange,
      onClose: inspector.closeTaskSheet,
      onRefreshTask: (task) => void inspector.loadTaskDetails(task, true),
      onTriggerDispatch: inspector.handleTriggerDispatch,
      onPostComment: inspector.handlePostComment,
      onClearDispatchError: () => inspector.setDispatchError(''),
    });
  }

  const mounted = await harness.mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(HarnessApp, null))
      ),
    {}
  );

  // 1. Open uncached #101 -> immediate skeleton state without #101 #101 / (无正文描述) / 动态 (0) / 暂无评论记录
  const d101 = enqueueRead(101);
  inspectorApi.openTaskByRepoAndNumber(repo, 101);
  mounted.settle();

  assert.equal(inspectorApi.taskLoading, true, 'uncached task open must set taskLoading=true');
  assert.equal(inspectorApi.taskRefreshing, false, 'uncached task open must set taskRefreshing=false');
  assert.equal(inspectorApi.isTaskPlaceholder, true);

  const loadingText101 = mounted.textOf();
  assert.ok(loadingText101.includes('#101'), 'header must show #101 while loading');
  assert.equal(loadingText101.includes('#101 #101'), false, 'must NOT render duplicate #101 #101');
  assert.equal(loadingText101.includes('未贴阶段'), false, 'must NOT flash 未贴阶段');
  assert.equal(loadingText101.includes('未分级'), false, 'must NOT flash 未分级');
  assert.equal(loadingText101.includes('(无正文描述)'), false, 'must NOT flash (无正文描述)');
  assert.equal(loadingText101.includes('动态 (0)'), false, 'must NOT flash 动态 (0)');
  assert.equal(loadingText101.includes('暂无评论记录'), false, 'must NOT flash 暂无评论记录');
  assert.ok(
    mounted.findAll((el) => String(el.props?.className || '').includes('animate-pulse')).length >= 3,
    'must render Skeleton placeholders for title, description, body, and tags'
  );
  assert.ok(
    mounted.findAll((el) => el.props?.['aria-label'] === '正在加载任务正文').length === 1,
    'body card must render loading skeleton'
  );

  // Refresh button must be disabled & spinning while taskLoading=true
  const refreshBtnLoading = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '刷新任务详情'
  )[0];
  assert.ok(refreshBtnLoading);
  assert.equal(Boolean(refreshBtnLoading.props?.disabled), true, 'refresh button must be disabled during taskLoading');

  // Resolve #101 -> real content renders
  d101.resolve({
    item: uncachedTask101,
    events: [
      {
        repo,
        number: 101,
        event_uid: 'ev-101-1',
        event_type: 'comment',
        author_login: 'bob',
        is_bot: false,
        review_state: '',
        body: 'Comment on 101',
        created_at_iso: '2026-12-22T01:00:00Z',
        created_at_ms: 1797903600000,
      },
    ],
    dispatchLogs: [],
  });
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();

  assert.equal(inspectorApi.taskLoading, false);
  assert.equal(inspectorApi.taskRefreshing, false);
  assert.equal(inspectorApi.isTaskPlaceholder, false);
  assert.equal(inspectorApi.hasLoadedTaskDetails, true);
  assert.equal(
    mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭').length,
    1,
    'TaskSheet must render exactly 1 close button'
  );
  assert.equal(
    mounted.findAll((el) => el.props?.['data-slot'] === 'todo-detail-nav').length,
    0,
    'Non-todo TaskSheet must not render TodoDetailNav'
  );
  assert.equal(
    mounted.findAll((el) => el.tag === 'a' && el.props?.['aria-label'] === '在 GitHub 打开').length,
    1,
    'TaskSheet must expose GitHub external link icon with aria-label'
  );
  const loadedText101 = mounted.textOf();
  assert.ok(loadedText101.includes('Uncached Issue 101'));
  assert.ok(loadedText101.includes('Full body from server 101'));
  assert.ok(loadedText101.includes('动态 (1)'));

  // 2. Manual refresh on #101 -> taskRefreshing=true, button disabled & icon spinning
  const d101Refresh = enqueueRead(101);
  const refreshBtnReady = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '刷新任务详情'
  )[0];
  assert.equal(Boolean(refreshBtnReady.props?.disabled), false);
  mounted.clickElement(refreshBtnReady);
  mounted.settle();

  assert.equal(inspectorApi.taskLoading, false);
  assert.equal(inspectorApi.taskRefreshing, true, 'manual refresh must set taskRefreshing=true');
  const refreshBtnSpinning = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '刷新任务详情'
  )[0];
  assert.equal(Boolean(refreshBtnSpinning.props?.disabled), true, 'refresh button must be disabled while taskRefreshing=true');
  assert.ok(
    mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        el.props?.['aria-label'] === '刷新任务详情' &&
        mounted.findAll((c) => String(c.props?.className || '').includes('animate-spin'), el).length > 0
    ).length > 0,
    'refresh icon must spin while taskRefreshing=true'
  );

  d101Refresh.resolve({
    item: uncachedTask101,
    events: [
      {
        repo,
        number: 101,
        event_uid: 'ev-101-1',
        event_type: 'comment',
        author_login: 'bob',
        is_bot: false,
        review_state: '',
        body: 'Comment on 101',
        created_at_iso: '2026-12-22T01:00:00Z',
        created_at_ms: 1797903600000,
      },
    ],
    dispatchLogs: [],
  });
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();

  assert.equal(inspectorApi.taskRefreshing, false);
  const refreshBtnAfter = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '刷新任务详情'
  )[0];
  assert.equal(Boolean(refreshBtnAfter.props?.disabled), false);

  // 3. Cached Task #10 open -> shows cached title/body immediately, timeline shows loading state (no 动态 (0) / 暂无评论记录)
  const d10 = enqueueRead(10);
  void inspectorApi.loadTaskDetails(cachedTask, false);
  mounted.settle();

  assert.equal(inspectorApi.taskLoading, false);
  assert.equal(inspectorApi.taskRefreshing, true);
  assert.equal(inspectorApi.hasLoadedTaskDetails, false);
  const cachedLoadingText = mounted.textOf();
  assert.ok(cachedLoadingText.includes('Cached Task Ten'));
  assert.ok(cachedLoadingText.includes('Cached Body Ten'));
  assert.equal(cachedLoadingText.includes('动态 (0)'), false, 'cached task opening must NOT flash 动态 (0) while timeline loads');

  // Switch to timeline tab while still loading -> must show loading skeleton, NOT 暂无评论记录
  const timelineTab = mounted.findAll((el) => el.tag === 'button' && el.props?.value === 'timeline')[0];
  mounted.clickElement(timelineTab);
  mounted.settle();
  assert.equal(mounted.textOf().includes('暂无评论记录'), false, 'timeline tab must NOT flash 暂无评论记录 while loading');
  assert.ok(mounted.findAll((el) => el.props?.['aria-label'] === '正在加载动态').length === 1);

  d10.resolve({ item: cachedTask, events: [], dispatchLogs: [] });
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();
  assert.equal(inspectorApi.taskRefreshing, false);
  assert.ok(mounted.textOf().includes('动态 (0)'));
  assert.ok(mounted.textOf().includes('暂无评论记录'));

  // 4. Rapid switching race: open #101 (slow), immediately open #102 (still pending), resolve/reject #101 -> #102 loading & content unaffected
  inspectorApi.closeTaskSheet();
  mounted.settle();

  const dRace101 = enqueueRead(101);
  const dRace102 = enqueueRead(102);
  inspectorApi.openTaskByRepoAndNumber(repo, 101);
  inspectorApi.openTaskByRepoAndNumber(repo, 102);
  mounted.settle();

  assert.equal(inspectorApi.inspectedTask?.number, 102);
  assert.equal(inspectorApi.taskLoading, true);

  // Stale #101 fails after #102 started -> must NOT clear #102's taskLoading or set taskError!
  dRace101.reject(new Error('STALE_101_ERR'));
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();

  assert.equal(inspectorApi.inspectedTask?.number, 102);
  assert.equal(inspectorApi.taskLoading, true, 'stale request failure finally must NOT clear active #102 taskLoading');
  assert.equal(inspectorApi.taskError, '', 'stale request failure must NOT pollute active #102 taskError');
  assert.equal(mounted.textOf().includes('STALE_101_ERR'), false);

  // Now resolve #102 -> renders #102 cleanly
  dRace102.resolve({ item: uncachedTask102, events: [], dispatchLogs: [] });
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();
  assert.equal(inspectorApi.taskLoading, false);
  assert.ok(mounted.textOf().includes('Uncached Issue 102'));

  // 5. Close mid-flight resets taskLoading / taskRefreshing and ignores late resolution
  const dClose101 = enqueueRead(101);
  inspectorApi.openTaskByRepoAndNumber(repo, 101);
  mounted.settle();
  assert.equal(inspectorApi.taskLoading, true);

  inspectorApi.closeTaskSheet();
  mounted.settle();
  assert.equal(inspectorApi.inspectedTask, null);
  assert.equal(inspectorApi.taskLoading, false);
  assert.equal(inspectorApi.taskRefreshing, false);

  dClose101.resolve({ item: uncachedTask101, events: [], dispatchLogs: [] });
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();
  assert.equal(inspectorApi.inspectedTask, null, 'late response after closeTaskSheet must not reopen sheet');
  assert.equal(inspectorApi.taskLoading, false);

  // 6. Initial load failure on uncached #103 -> Alert + 重试 button -> click 重试 -> skeleton -> recovers!
  const dFail103 = enqueueRead(103);
  inspectorApi.openTaskByRepoAndNumber(repo, 103);
  mounted.settle();
  assert.equal(inspectorApi.taskLoading, true);

  dFail103.reject(new Error('GitHub API 502 Bad Gateway'));
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();

  assert.equal(inspectorApi.taskLoading, false);
  assert.equal(inspectorApi.taskRefreshing, false);
  const failedText = mounted.textOf();
  assert.ok(failedText.includes('GitHub API 502 Bad Gateway'), 'must render failure Alert message');
  assert.equal(failedText.includes('#103 #103'), false, 'failed placeholder must not show #103 #103');
  assert.equal(failedText.includes('(无正文描述)'), false, 'failed placeholder must not flash (无正文描述)');

  const retryBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '重试'
  )[0];
  assert.ok(retryBtn, 'must render 重试 button on failure Alert');

  const dRetry103 = enqueueRead(103);
  mounted.clickElement(retryBtn);
  mounted.settle();
  assert.equal(inspectorApi.taskLoading, true, 'clicking 重试 on failed placeholder must re-enter taskLoading');
  assert.equal(inspectorApi.taskError, '', 'clicking 重试 must clear prior error');
  assert.ok(mounted.findAll((el) => el.props?.['aria-label'] === '正在加载任务正文').length === 1);

  dRetry103.resolve({ item: uncachedTask103, events: [], dispatchLogs: [] });
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();

  assert.equal(inspectorApi.taskLoading, false);
  assert.equal(inspectorApi.isTaskPlaceholder, false);
  assert.ok(mounted.textOf().includes('Recovered Issue 103'));
  assert.ok(mounted.textOf().includes('Recovered body 103'));

  // 7. resetTaskSelection clears in-flight loading state
  enqueueRead(101);
  inspectorApi.openTaskByRepoAndNumber(repo, 101);
  mounted.settle();
  assert.equal(inspectorApi.taskLoading, true);
  inspectorApi.resetTaskSelection();
  mounted.settle();
  assert.equal(inspectorApi.inspectedTask, null);
  assert.equal(inspectorApi.taskLoading, false);
  assert.equal(inspectorApi.taskRefreshing, false);
  assert.equal(inspectorApi.isTaskPlaceholder, false);
  assert.equal(inspectorApi.hasLoadedTaskDetails, false);
});

test('App integration: opening uncached issue from ChannelMessagesView wires TaskSheet skeletons and refresh Spinner end-to-end', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-app-task-loading-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { App } from '@/App';`,
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
    ],
  });

  const repo = 'acme/alpha';
  const uncachedTask = makeTask(repo, 205, {
    title: 'Channel Linked Issue 205',
    body: 'Loaded body 205',
    stage: 'stage:work',
    priority: 'P1',
  });
  const appState = makeAppState({ tasks: [] });
  const readDeferred = makeDeferred();

  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') return toolJson(appState);
    if (name === 'ui_channel_action' && args?.action === 'ui_channel_list_messages') {
      return toolJson({
        messages: [
          {
            subscription_id: appState.config.subscriptions[0].id,
            provider: 'slack',
            channel_id: 'C100',
            message_id: '1700000000.000100',
            thread_id: '1700000000.000100',
            sender_id: 'U1',
            sender_name: 'Alice',
            bot_id: '',
            is_bot: false,
            isSelfBot: false,
            direction: 'inbound',
            text: 'Check #205 please',
            created_at_ms: 1797900000000,
            replyCount: 0,
            latestReplyAtMs: 0,
            linkedTask: {
              repo,
              number: 205,
              kind: 'issue',
              title: 'Channel Linked Issue 205',
              state: 'open',
            },
            inboxStatus: '',
            inboxId: null,
            inboxError: '',
            attachments: [],
          },
        ],
        knownUsers: [],
      });
    }
    if (name === 'ui_action' && args?.action === 'ui_read_task') {
      return toolJson(await readDeferred.promise);
    }
    return toolJson({});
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
  await new Promise((r) => setTimeout(r, 25));
  mounted.settle();

  // Navigate to ChannelMessagesView via BossDesk messages button
  const openMsgBtn = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.value === 'messages'
  )[0];
  assert.ok(openMsgBtn, 'must find button to open ChannelMessagesView');
  mounted.clickElement(openMsgBtn);
  await new Promise((r) => setTimeout(r, 25));
  mounted.settle();

  // Click linked task pill #205 -> opens TaskSheet with skeletons (no #205 #205 / (无正文描述) / 动态 (0))
  const taskPill = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('#205')
  )[0];
  assert.ok(taskPill, 'must find linked task #205 button in ChannelMessagesView');
  mounted.clickElement(taskPill);
  mounted.settle();

  const loadingText = mounted.textOf();
  assert.ok(loadingText.includes('#205'));
  assert.equal(loadingText.includes('#205 #205'), false);
  assert.equal(loadingText.includes('(无正文描述)'), false);
  assert.equal(loadingText.includes('动态 (0)'), false);
  assert.ok(mounted.findAll((el) => el.props?.['aria-label'] === '正在加载任务正文').length === 1);

  readDeferred.resolve({ item: uncachedTask, events: [], dispatchLogs: [] });
  await new Promise((r) => setTimeout(r, 25));
  mounted.settle();

  const loadedText = mounted.textOf();
  assert.ok(loadedText.includes('Channel Linked Issue 205'));
  assert.ok(loadedText.includes('Loaded body 205'));
  assert.ok(loadedText.includes('动态 (0)'));
});

test('WindowBindDialog does not flash empty state before ui_list_conversations resolves and shows Spinner while saving', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-wbd-loading-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { WindowBindDialog } from '@/components/WindowBindDialog';`,
    ],
  });

  const listDeferred = makeDeferred();
  const bindDeferred = makeDeferred();

  const mounted = await harness.mount(
    (props) => ui.createElement(ui.WindowBindDialog, props),
    {
      target: {
        subscriptionId: 'sub:acme__alpha:worker',
        memberId: 'm1',
        label: 'Worker-A',
        currentMode: 'bound',
        currentConvId: '',
      },
      currentWindowOccupiedBy: '',
      currentPaneUnavailable: true,
      callUiTool: async (name) => {
        if (name === 'ui_list_conversations') {
          return await listDeferred.promise;
        }
        return {};
      },
      onClose: () => {},
      onBindCurrent: () => {},
      onBindFixedId: async () => await bindDeferred.promise,
      onSwitchEphemeral: async () => {},
    }
  );

  // Immediately after mount/effect while ui_list_conversations is still pending:
  assert.ok(mounted.textOf().includes('正在读取对话列表...'));
  assert.equal(
    mounted.textOf().includes('暂未检测到运行中的对话列表'),
    false,
    'must NOT flash empty conversation list message before load completes'
  );

  // Resolve with 1 conversation -> select it -> click 确认 -> 保存中... + Spinner + disabled
  listDeferred.resolve({
    available: true,
    conversations: [{ id: 'conv-abc-123456', title: 'Alpha Chat', runState: 'idle' }],
  });
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();

  assert.ok(mounted.textOf().includes('Alpha Chat'));
  const convBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('Alpha Chat')
  )[0];
  assert.ok(convBtn);
  mounted.clickElement(convBtn);
  mounted.settle();

  const confirmBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '确认'
  )[0];
  assert.ok(confirmBtn);
  mounted.clickElement(confirmBtn);
  mounted.settle();

  assert.ok(mounted.textOf().includes('保存中...'));
  const savingBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('保存中...')
  )[0];
  assert.equal(Boolean(savingBtn?.props?.disabled), true);
  assert.ok(
    mounted.findAll((c) => String(c.props?.className || '').includes('animate-spin'), savingBtn).length > 0,
    'saving confirm button must show Spinner'
  );

  bindDeferred.resolve();
  await new Promise((r) => setTimeout(r, 15));
});

test('SettingsDialog shows Spinner + disabled feedback across async action buttons', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-reposettings-spin-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { SettingsDialog } from '@/components/settings/SettingsDialog';`,
    ],
  });

  const repoConfig = {
    id: 'repo:acme/alpha',
    repo: 'acme/alpha',
    alias: 'alpha',
    localPath: '/tmp/alpha',
    enabled: true,
    factoryConfigPath: 'factory/config.json',
    allowSelfWakeMarkers: true,
  };

  const discoverDeferred = makeDeferred();
  const labelsDeferred = makeDeferred();
  const workflowDeferred = makeDeferred();
  const projectDeferred = makeDeferred();

  const mounted = await harness.mount(
    (p) =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.SettingsDialog, p))
      ),
    {
      open: true,
      defaultTab: 'accounts',
      repoConfig,
      subscriptions: [makeSub('acme/alpha', 'Control', 'control')],
      callUiTool: async (name) => {
        if (name === 'ui_discover_github_accounts') return await discoverDeferred.promise;
        if (name === 'ui_sync_repo_labels') return await labelsDeferred.promise;
        if (name === 'ui_get_label_workflow_template') return await workflowDeferred.promise;
        if (name === 'ui_setup_github_project') return await projectDeferred.promise;
        return {};
      },
      onStateUpdated: () => {},
      onClose: () => {},
      onOpenFactoryInit: () => {},
      onDeleteRepo: async () => {},
    }
  );

  const findButtonWithText = (substr) =>
    mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes(substr))[0];

  const hasSpinner = (btn) =>
    mounted.findAll((c) => String(c.props?.className || '').includes('animate-spin'), btn).length > 0;

  // 1. Discover gh accounts (on accounts tab)
  mounted.clickElement(findButtonWithText('一键发现并绑定 gh 账户'));
  mounted.settle();
  const discoveringBtn = findButtonWithText('发现中...');
  assert.ok(discoveringBtn);
  assert.equal(Boolean(discoveringBtn.props?.disabled), true);
  assert.ok(hasSpinner(discoveringBtn), 'discover button must show Spinner while loading');
  discoverDeferred.resolve({ accounts: [] });
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();
  assert.ok(findButtonWithText('一键发现并绑定 gh 账户'));

  // Switch to repo tab for labels/workflow/project actions
  const repoTabBtn = mounted.findAll((el) => el.props?.role === 'tab' && mounted.textOf(el).includes('常规与仓库'))[0];
  assert.ok(repoTabBtn);
  mounted.clickElement(repoTabBtn);
  mounted.settle();

  // 2. Sync labels
  mounted.clickElement(findButtonWithText('同步缺失标签'));
  mounted.settle();
  const syncingLabelsBtn = findButtonWithText('同步中...');
  assert.ok(syncingLabelsBtn);
  assert.equal(Boolean(syncingLabelsBtn.props?.disabled), true);
  assert.ok(hasSpinner(syncingLabelsBtn), 'sync labels button must show Spinner while loading');
  labelsDeferred.resolve({ labelSyncResult: { created: [], failedCount: 0, desiredCount: 5, skippedExisting: [] } });
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();

  // 3. Load workflow template
  mounted.clickElement(findButtonWithText('导出 CI 同步模板'));
  mounted.settle();
  const loadingWfBtn = findButtonWithText('加载中...');
  assert.ok(loadingWfBtn);
  assert.equal(Boolean(loadingWfBtn.props?.disabled), true);
  assert.ok(hasSpinner(loadingWfBtn), 'workflow template button must show Spinner while loading');
  workflowDeferred.resolve({ path: '.github/workflows/sync.yml', yaml: 'name: sync' });
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();
  assert.ok(findButtonWithText('收起 CI 模板'));

  // 4. Setup GitHub Project
  mounted.clickElement(findButtonWithText('创建 / 同步 GitHub 看板'));
  mounted.settle();
  const setupProjectBtn = findButtonWithText('同步中...');
  assert.ok(setupProjectBtn);
  assert.equal(Boolean(setupProjectBtn.props?.disabled), true);
  assert.ok(hasSpinner(setupProjectBtn), 'setup GitHub Project button must show Spinner while loading');
  projectDeferred.resolve({ ok: true, project: { number: 7 } });
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();
  assert.ok(findButtonWithText('创建 / 同步 GitHub 看板'));
});

test('static hygiene: zero U+00B7 middle-dot in modified files and dist/app.html, 3 prod dependencies', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);

  const middleDot = '\u00b7';
  const files = [
    'src/ui/hooks/useTaskInspector.ts',
    'src/ui/components/TaskSheet.tsx',
    'src/ui/components/WindowBindDialog.tsx',
    'src/ui/components/settings/SettingsDialog.tsx',
    'src/ui/components/settings/RepoGeneralTab.tsx',
    'src/ui/components/settings/AccountsAndChannelsTab.tsx',
    'src/ui/components/ui/spinner.tsx',
    'src/ui/App.tsx',
    'test/task-sheet-loading.test.mjs',
    'dist/app.html',
  ];
  for (const rel of files) {
    const full = path.join(PROJECT_ROOT, rel);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    assert.equal(text.includes(middleDot), false, `${rel} must not contain U+00B7`);
  }
});
