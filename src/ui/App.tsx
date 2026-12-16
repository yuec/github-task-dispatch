import * as React from 'react';
import {
  App as McpExtApp,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import {
  Activity,
  AlertTriangle,
  Bot,
  CheckCircle2,
  Clock,
  Cpu,
  Download,
  ExternalLink,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitPullRequest,
  Kanban,
  Layers,
  Lock,
  Play,
  Plus,
  Power,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Trash2,
  Unlock,
  Users,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AppState,
  DispatchLogItem,
  PoolMemberConfig,
  RouteMode,
  SubscriptionConfig,
  TaskEvent,
  TaskItem,
} from './types';

declare const __GTD_VERSION__: string;

const STAGE_META: Array<{ key: string; label: string; tone: string }> = [
  { key: 'stage:spec', label: 'Spec 澄清', tone: 'border-sky-500/40 bg-sky-500/10 text-sky-600 dark:text-sky-300' },
  { key: 'stage:plan', label: 'Plan 规划', tone: 'border-indigo-500/40 bg-indigo-500/10 text-indigo-600 dark:text-indigo-300' },
  { key: 'stage:sensor', label: 'Sensor 造测', tone: 'border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-300' },
  { key: 'stage:work', label: 'Work 实施', tone: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300' },
  { key: 'stage:judge', label: 'Judge 验收', tone: 'border-purple-500/40 bg-purple-500/10 text-purple-600 dark:text-purple-300' },
  { key: 'stage:human-gate', label: 'Human Gate', tone: 'border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300' },
  { key: 'stage:merge-queue', label: 'Merge Queue', tone: 'border-teal-500/40 bg-teal-500/10 text-teal-600 dark:text-teal-300' },
  { key: 'stage:blocked', label: 'Blocked 阻塞', tone: 'border-red-500/50 bg-red-500/15 text-red-600 dark:text-red-300' },
];

const PRIORITY_BADGE: Record<string, string> = {
  P0: 'bg-red-600 text-white',
  P1: 'bg-orange-500 text-white',
  P2: 'bg-sky-600 text-white',
  P3: 'bg-slate-500 text-white',
};

const ROLE_DESC_FALLBACK: Record<string, string> = {
  control: '项目总控：负责需求澄清、阻塞排查、人工审批卡点与合并队列。建议绑定到你的常驻总控对话窗口。',
  planner: '需求拆分师：将需求拆解为边界清晰的开发切片，补齐 P0-P3 优先级与验收标准。推荐按任务自动新开窗口（免绑定）。',
  sensor: '测试先行守卫：在业务开发前先编写红灯自动化验收测试，防止实现跑偏。推荐按任务自动新开窗口（免绑定）。',
  worker: '编码执行池：自动选空闲 Coder 抢锁、开独立 worktree 编码提 PR；Best-of-2 自动派发异构双 Coder 并行出双方案。',
  judge: '独立异构裁判：PR 通过 CI 后独立核验代码、测试与截图，通过即推进合并队列，不通过自动打回返工。推荐按任务自动新开窗口（免绑定）。',
};

function parseToolResponse<T = any>(res: any): T {
  if (res?.structuredContent) return res.structuredContent as T;
  const text = res?.content?.[0]?.text;
  if (typeof text === 'string' && text.trim().startsWith('{')) {
    return JSON.parse(text) as T;
  }
  return res as T;
}

function formatTimeAgo(ms: number): string {
  if (!ms) return 'never';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function formatLeaseRemaining(expiresAt?: string): string {
  if (!expiresAt) return '';
  const diffMin = Math.round((Date.parse(expiresAt) - Date.now()) / 60_000);
  if (!Number.isFinite(diffMin)) return '';
  return diffMin > 0 ? `${diffMin}m left` : 'expired';
}

function splitCsv(val: string): string[] {
  return val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function App() {
  const appRef = React.useRef<McpExtApp | null>(null);
  const [state, setState] = React.useState<AppState | null>(null);
  const [tab, setTab] = React.useState<'board' | 'roles' | 'logs'>('board');
  const [selectedRepo, setSelectedRepo] = React.useState<string>('');
  const [stageFilter, setStageFilter] = React.useState<string>('');
  const [query, setQuery] = React.useState<string>('');
  const [busyMsg, setBusyMsg] = React.useState<string>('');
  const [errorMsg, setErrorMsg] = React.useState<string>('');
  const [toastMsg, setToastMsg] = React.useState<string>('');

  // Task inspector drawer
  const [inspectTask, setInspectTask] = React.useState<TaskItem | null>(null);
  const [taskEvents, setTaskEvents] = React.useState<TaskEvent[]>([]);
  const [taskLogs, setTaskLogs] = React.useState<DispatchLogItem[]>([]);
  const [triggerSubId, setTriggerSubId] = React.useState<string>('');
  const [triggerSlot, setTriggerSlot] = React.useState<string>('');
  const [dryRunResult, setDryRunResult] = React.useState<any>(null);
  const [replyText, setReplyText] = React.useState<string>('');
  const [confirmReply, setConfirmReply] = React.useState<boolean>(false);

  // GitHub repo picker & smart onboarding state
  const [showRepoPicker, setShowRepoPicker] = React.useState<boolean>(false);
  const [connectingRepo, setConnectingRepo] = React.useState<string>('');
  const autoOnboardedRef = React.useRef<boolean>(false);
  const ghRepoFilterRef = React.useRef<HTMLInputElement | null>(null);
  const [ghRepos, setGhRepos] = React.useState<Array<{ nameWithOwner: string; description: string; isPrivate: boolean; updatedAt: string }>>([]);
  const [ghReposLoading, setGhReposLoading] = React.useState<boolean>(false);
  const [ghRepoQuery, setGhRepoQuery] = React.useState<string>('');
  const [ghReposFetched, setGhReposFetched] = React.useState<boolean>(false);

  // Subscription editor, factory initializer & conversation picker state
  const [editingSub, setEditingSub] = React.useState<SubscriptionConfig | null>(null);
  const [initFactoryRepo, setInitFactoryRepo] = React.useState<string>('');
  const [pickConvTarget, setPickConvTarget] = React.useState<{
    subscriptionId: string;
    memberId: string;
    label: string;
  } | null>(null);
  const [localConvs, setLocalConvs] = React.useState<
    Array<{ id: string; title: string; runState: string }>
  >([]);
  const [localConvsLoading, setLocalConvsLoading] = React.useState<boolean>(false);
  const [localConvsAvailable, setLocalConvsAvailable] = React.useState<boolean | null>(null);
  const [manualConvInput, setManualConvInput] = React.useState<string>('');

  // Log expanded preview
  const [expandedLogId, setExpandedLogId] = React.useState<number | null>(null);

  const showToast = React.useCallback((msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg((cur) => (cur === msg ? '' : cur)), 3500);
  }, []);

  const callUiTool = React.useCallback(async (name: string, args: Record<string, any> = {}) => {
    const app = appRef.current;
    if (!app) throw new Error('MCP App bridge not connected');
    const res = await app.callServerTool({ name, arguments: args });
    if (res?.isError) {
      const first = res?.content?.[0];
      const msg = first && first.type === 'text' ? first.text : '';
      throw new Error(msg || `Tool ${name} failed`);
    }
    return parseToolResponse(res);
  }, []);

  const applyHostTheme = React.useCallback((ctx?: McpUiHostContext) => {
    if (!ctx) return;
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
  }, []);

  React.useEffect(() => {
    const app = new McpExtApp(
      { name: 'GitHub Task Dispatch', version: typeof __GTD_VERSION__ !== 'undefined' ? __GTD_VERSION__ : '1.0.0' },
      {}
    );
    appRef.current = app;

    app.ontoolresult = (params: any) => {
      try {
        const next = parseToolResponse<AppState>(params);
        if (next && next.config) {
          setState(next);
          if (next.initialFocus?.view === 'roles' || next.initialFocus?.view === 'logs') {
            setTab(next.initialFocus.view);
          } else if (next.config.repos.length === 0 && !autoOnboardedRef.current) {
            autoOnboardedRef.current = true;
            setTab('roles');
            setShowRepoPicker(true);
          }
          if (next.initialFocus?.repo) {
            setSelectedRepo(next.initialFocus.repo);
          }
        }
      } catch {
        // ignore malformed tool result
      }
    };

    app.onhostcontextchanged = (ctx) => {
      applyHostTheme(ctx);
    };

    app
      .connect()
      .then(async () => {
        applyHostTheme(app.getHostContext());
        const snapshot = await app.callServerTool({ name: 'ui_get_state', arguments: {} });
        const parsed = parseToolResponse<AppState>(snapshot);
        if (parsed?.config) {
          setState(parsed);
          if (parsed.config.repos.length === 0 && !autoOnboardedRef.current) {
            autoOnboardedRef.current = true;
            setTab('roles');
            setShowRepoPicker(true);
          }
        }
      })
      .catch((err) => {
        setErrorMsg(err?.message || 'Failed to connect MCP App host');
      });
  }, [applyHostTheme]);

  const refreshState = async () => {
    setBusyMsg('Refreshing...');
    setErrorMsg('');
    try {
      const next = await callUiTool('ui_get_state');
      setState(next);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Refresh failed');
    } finally {
      setBusyMsg('');
    }
  };

  const handleSyncNow = async () => {
    setBusyMsg('Syncing GitHub...');
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_sync_now', selectedRepo ? { repo: selectedRepo } : {});
      if (res?.state) setState(res.state);
      showToast('GitHub 同步完成');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Sync failed');
    } finally {
      setBusyMsg('');
    }
  };

  const handleConnectRepo = async (repo: string, localPath = '') => {
    const cleanRepo = repo.trim();
    if (!cleanRepo) return;
    setConnectingRepo(cleanRepo);
    setBusyMsg(`正在接入 ${cleanRepo}...`);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_connect_repo', { repo: cleanRepo, localPath });
      if (res?.state) setState(res.state);
      const cr = res?.connectResult;
      if (cr?.mode === 'factory') {
        showToast(
          `已接入 ${cr.repo.repo}，并自动导入 ${cr.importedSubscriptions?.length || 0} 个 Factory v3 角色`
        );
      } else {
        showToast(`已将 ${cr?.repo?.repo || cleanRepo} 接入为普通仓库`);
      }
      setShowRepoPicker(false);
      setGhRepoQuery('');
      setTab('roles');
    } catch (err: any) {
      setErrorMsg(err?.message || `接入 ${cleanRepo} 失败`);
    } finally {
      setConnectingRepo('');
      setBusyMsg('');
    }
  };

  const openTaskInspector = async (task: TaskItem, refresh = false) => {
    setInspectTask(task);
    setDryRunResult(null);
    setConfirmReply(false);
    setReplyText('');
    const repoSubs = (state?.config?.subscriptions || []).filter((s) => s.repo === task.repo);
    const matchingSub =
      repoSubs.find(
        (s) =>
          s.rules.allLabels.includes(task.stage) ||
          s.rules.anyLabels.includes(task.stage) ||
          (s.rules.matchAllOpen && s.rules.itemKinds.includes(task.kind))
      ) || repoSubs[0];
    setTriggerSubId(matchingSub?.id || '');
    setTriggerSlot('');

    try {
      const res = await callUiTool('ui_read_task', {
        repo: task.repo,
        number: task.number,
        refresh,
      });
      if (res?.item) setInspectTask(res.item);
      setTaskEvents(res?.events || []);
      setTaskLogs(res?.dispatchLogs || []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to read task details');
    }
  };

  const handleToggleDispatch = async () => {
    if (!state) return;
    setErrorMsg('');
    try {
      const nextVal = !state.config.dispatchEnabled;
      const res = await callUiTool('ui_toggle_dispatch', { dispatchEnabled: nextVal });
      if (res?.state) setState(res.state);
      showToast(nextVal ? '自动调度已开启' : '自动调度已暂停（仅监控模式）');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Toggle failed');
    }
  };

  const handleSwitchWindowMode = async (
    subscriptionId: string,
    windowMode: 'ephemeral' | 'bound',
    memberId = '',
    conversationId = ''
  ) => {
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_bind_conversation', {
        subscriptionId,
        memberId,
        windowMode,
        conversationId: conversationId || undefined,
      });
      if (res?.state) setState(res.state);
      showToast(
        windowMode === 'ephemeral'
          ? '已设为「按任务自动新开窗口（免绑定）」'
          : `已绑定窗口 -> ${memberId || subscriptionId}`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || '切换窗口模式失败');
    }
  };

  const openConversationPicker = async (
    subscriptionId: string,
    memberId = '',
    label = ''
  ) => {
    setPickConvTarget({ subscriptionId, memberId, label });
    setManualConvInput('');
    setLocalConvsLoading(true);
    try {
      const res = await callUiTool('ui_list_conversations', {});
      setLocalConvsAvailable(Boolean(res?.available));
      setLocalConvs(Array.isArray(res?.conversations) ? res.conversations : []);
    } catch {
      setLocalConvsAvailable(false);
      setLocalConvs([]);
    } finally {
      setLocalConvsLoading(false);
    }
  };

  const handleBindCurrentWindow = async (
    subscriptionId: string,
    memberId = '',
    unitLabel = ''
  ) => {
    setErrorMsg('');
    if (state?.currentConversationId) {
      await handleSwitchWindowMode(
        subscriptionId,
        'bound',
        memberId,
        state.currentConversationId
      );
      return;
    }

    // No pre-detected conversationId: send handshake message into active conversation pane
    const app = appRef.current;
    if (app) {
      try {
        const handshakeText = [
          `[GitHub Task Dispatch Bind] 请将当前 Antigravity 对话绑定为 ${unitLabel || memberId || subscriptionId} 的接收窗口。`,
          `请立即获取环境变量 ANTIGRAVITY_CONVERSATION_ID 的值，然后调用一次 MCP 工具 gh_dispatch_bind_conversation(subscriptionId="${subscriptionId}"${memberId ? `, memberId="${memberId}"` : ''}, conversationId="<该值>")，最后简短回复已绑定即可（不要发评论到 GitHub）。`,
        ].join('\n');
        const sendRes = await app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: handshakeText }],
        });
        if (!sendRes?.isError) {
          showToast('已向当前对话发送自动绑定指令，等待数秒自动生效...');
          setTimeout(() => void refreshState(), 2500);
          setTimeout(() => void refreshState(), 6000);
          return;
        }
      } catch {
        // Host declined or not in an active conversation (e.g. New Conversation screen)
      }
    }

    // Graceful fallback: open conversation picker instead of failing with a red error
    await openConversationPicker(subscriptionId, memberId, unitLabel || subscriptionId);
    showToast('当前页不是已开始的对话窗口，请从列表选择已有窗口或先开启对话');
  };

  const handleTriggerDispatch = async (dryRun: boolean) => {
    if (!inspectTask) return;
    setBusyMsg(dryRun ? 'Running Dry-Run...' : 'Dispatching...');
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_trigger_dispatch', {
        repo: inspectTask.repo,
        number: inspectTask.number,
        subscriptionId: triggerSubId || undefined,
        slot: triggerSlot || undefined,
        dryRun,
      });
      if (res?.state) setState(res.state);
      if (dryRun) {
        setDryRunResult(res?.triggerResult);
      } else {
        setDryRunResult(res?.triggerResult);
        showToast(`派发结果: ${res?.triggerResult?.status || 'done'}`);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Dispatch failed');
    } finally {
      setBusyMsg('');
    }
  };

  const handleReleaseSlot = async (args: {
    repo?: string;
    number?: number;
    memberId?: string;
    slot?: string;
  }) => {
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_release_slot', args);
      if (res?.state) setState(res.state);
      showToast(`已释放 ${res?.released || 0} 个占用槽位`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Release slot failed');
    }
  };

  const handlePostComment = async () => {
    if (!inspectTask || !replyText.trim()) return;
    if (!confirmReply) {
      setConfirmReply(true);
      return;
    }
    setBusyMsg('Posting to GitHub...');
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_post_comment', {
        repo: inspectTask.repo,
        number: inspectTask.number,
        body: replyText.trim(),
      });
      if (res?.item) setInspectTask(res.item);
      if (res?.events) setTaskEvents(res.events);
      setReplyText('');
      setConfirmReply(false);
      showToast('已发送评论到 GitHub');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Post comment failed');
    } finally {
      setBusyMsg('');
    }
  };

  const loadGithubRepos = React.useCallback(async () => {
    setGhReposLoading(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_list_github_repos', {});
      setGhRepos(Array.isArray(res?.repos) ? res.repos : []);
      setGhReposFetched(true);
    } catch (err: any) {
      setErrorMsg(err?.message || '读取 GitHub 仓库列表失败（请确认 gh auth 状态）');
    } finally {
      setGhReposLoading(false);
    }
  }, [callUiTool]);

  React.useEffect(() => {
    if (tab === 'roles' && state && showRepoPicker && !ghReposFetched && !ghReposLoading) {
      void loadGithubRepos();
    }
  }, [tab, state, showRepoPicker, ghReposFetched, ghReposLoading, loadGithubRepos]);

  const handleSaveSubscription = async (sub: SubscriptionConfig) => {
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_save_subscription', { subscription: sub });
      if (res?.state) setState(res.state);
      setEditingSub(null);
      showToast(`已保存订阅 ${sub.name}`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Save subscription failed');
    }
  };

  const handleApplyPreset = async (
    repo: string,
    preset: 'simple' | 'factory-v3',
    replaceExisting = false
  ) => {
    setBusyMsg(`正在套用预设 (${preset})...`);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_apply_preset', { repo, preset, replaceExisting });
      if (res?.state) setState(res.state);
      showToast(
        preset === 'simple'
          ? `已为 ${repo} 启用极简研发双角色（Coder + Reviewer）`
          : `已为 ${repo} 套用 Factory v3 五角色规则`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || '套用预设失败');
    } finally {
      setBusyMsg('');
    }
  };

  const filteredTasks = React.useMemo(() => {
    const items = state?.tasks || [];
    const q = query.trim().toLowerCase();
    return items.filter((t) => {
      if (selectedRepo && t.repo !== selectedRepo) return false;
      if (stageFilter && t.stage !== stageFilter) return false;
      if (q) {
        const hay = `#${t.number} ${t.title} ${t.stage} ${t.priority} ${t.labels.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [state?.tasks, selectedRepo, stageFilter, query]);

  const tasksByStage = React.useMemo(() => {
    const map = new Map<string, TaskItem[]>();
    for (const s of STAGE_META) map.set(s.key, []);
    map.set('other', []);
    for (const t of filteredTasks) {
      const key = map.has(t.stage) ? t.stage : 'other';
      map.get(key)!.push(t);
    }
    return map;
  }, [filteredTasks]);

  if (!state) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm" style={{ color: 'var(--gtd-fg-muted)' }}>
        <RefreshCw className="mr-2 h-4 w-4 animate-spin" />
        <span>{errorMsg || 'Connecting to GitHub Task Dispatch...'}</span>
      </div>
    );
  }

  const ws = state.workspaceContext;
  const step1Done = state.config.repos.length > 0;
  const unboundSlotsCount = state.config.subscriptions.reduce((acc, s) => {
    if (!s.enabled) return acc;
    if (s.routeMode === 'per-role') return acc + (s.conversationId ? 0 : 1);
    if (s.routeMode === 'pool') {
      return (
        acc +
        s.poolMembers.filter(
          (m) => m.enabled && m.windowMode !== 'ephemeral' && !m.conversationId
        ).length
      );
    }
    return acc;
  }, 0);
  const step2Done =
    step1Done &&
    state.config.subscriptions.some(
      (s) =>
        Boolean(s.conversationId) ||
        s.routeMode === 'ephemeral' ||
        s.routeMode === 'notify-only' ||
        s.routeMode === 'active-pane' ||
        s.poolMembers.some((m) => m.windowMode === 'ephemeral' || Boolean(m.conversationId))
    );
  const step3Done = step1Done && step2Done && state.config.dispatchEnabled;
  const setupIncomplete = !step1Done || !step2Done || !step3Done;
  const reposWithoutSubs = state.config.repos.filter(
    (r) => !state.config.subscriptions.some((s) => s.repo === r.repo)
  );

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header Bar */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2" style={{ borderColor: 'var(--gtd-border)', background: 'var(--gtd-bg-subtle)' }}>
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-900 text-sky-400">
            <Layers className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <span>GitHub Task Dispatch</span>
              <span className="rounded px-1.5 py-0.5 text-[10px] font-medium" style={{ background: 'var(--gtd-bg-elevated)', color: 'var(--gtd-fg-muted)' }}>
                v{state.version}
              </span>
            </div>
            <div className="flex items-center gap-2 text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
              <span>{state.auth.ok ? `gh: ${state.auth.login}` : 'gh: 未登录'}</span>
              <span>|</span>
              <span>Sidecar: {state.sidecar.running ? '运行中' : state.sidecar.status}</span>
              <span>|</span>
              <span>Busy: {state.occupancies.length}</span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            onClick={handleToggleDispatch}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition ${
              state.config.dispatchEnabled
                ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                : 'border border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-300'
            }`}
            title="开启或暂停后台自动向会话投递唤醒"
          >
            <Power className="h-3.5 w-3.5" />
            <span>{state.config.dispatchEnabled ? '自动派发: 开' : '自动派发: 暂停'}</span>
          </button>

          <button
            onClick={handleSyncNow}
            disabled={Boolean(busyMsg)}
            className="gtd-card inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium hover:opacity-90 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busyMsg ? 'animate-spin' : ''}`} />
            <span>同步</span>
          </button>
        </div>
      </header>

      {/* Navigation Tabs */}
      <nav className="flex items-center justify-between border-b px-3" style={{ borderColor: 'var(--gtd-border)' }}>
        <div className="flex items-center gap-1">
          {[
            { id: 'board', label: `看板 (${state.tasks.length})`, icon: Kanban },
            { id: 'roles', label: `角色与池 (${state.config.subscriptions.length})`, icon: Users },
            { id: 'logs', label: `日志与健康 (${state.dispatchLogs.length})`, icon: Activity },
          ].map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setTab(item.id as any)}
                className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-medium transition ${
                  active
                    ? 'border-blue-500 text-blue-600 dark:text-sky-400'
                    : 'border-transparent opacity-70 hover:opacity-100'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        {busyMsg && <span className="text-[11px] text-blue-500">{busyMsg}</span>}
      </nav>

      {/* Banners */}
      {errorMsg && (
        <div className="mx-3 mt-2 flex items-center justify-between rounded-md border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs text-red-600 dark:text-red-300">
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            {errorMsg}
          </span>
          <button onClick={() => setErrorMsg('')} className="ml-2 opacity-70 hover:opacity-100">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {toastMsg && (
        <div className="mx-3 mt-2 flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-600 dark:text-emerald-300">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{toastMsg}</span>
        </div>
      )}

      {setupIncomplete && (
        <div className="mx-3 mt-2 rounded-lg border px-3 py-2 text-xs" style={{ borderColor: 'var(--gtd-border)', background: 'var(--gtd-bg-subtle)' }}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => {
                  setTab('roles');
                  setShowRepoPicker(true);
                }}
                className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium ${
                  step1Done ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-blue-600 text-white'
                }`}
              >
                <span>{step1Done ? '✓' : '1.'} 接入仓库</span>
              </button>
              <span className="opacity-40">{'→'}</span>
              <button
                onClick={() => setTab('roles')}
                className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium ${
                  step2Done
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : step1Done
                      ? 'bg-blue-600 text-white'
                      : 'opacity-50'
                }`}
              >
                <span>{step2Done ? '✓' : '2.'} 绑定窗口</span>
              </button>
              <span className="opacity-40">{'→'}</span>
              <button
                onClick={() => {
                  if (step1Done && step2Done) void handleToggleDispatch();
                }}
                className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium ${
                  step3Done
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : step2Done
                      ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                      : 'opacity-50'
                }`}
              >
                <span>{step3Done ? '✓' : '3.'} 开启派发</span>
              </button>
            </div>
            <span className="text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
              {!step1Done
                ? '先选一个仓库接入'
                : !step2Done
                  ? state.config.subscriptions.length === 0
                    ? '选一套角色模板，或初始化 Factory v3'
                    : '点卡片中的「绑定当前窗口」'
                  : '确认绑定后点右上角开启自动派发'}
            </span>
          </div>
        </div>
      )}

      {/* Main Content */}
      <main className="flex-1 overflow-auto p-3">
        {/* TAB 1: BOARD */}
        {tab === 'board' && (
          <div className="flex h-full flex-col gap-3">
            {/* Filters */}
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={selectedRepo}
                onChange={(e) => setSelectedRepo(e.target.value)}
                className="gtd-input rounded-md px-2 py-1 text-xs"
              >
                <option value="">全部仓库 ({state.config.repos.length})</option>
                {state.config.repos.map((r) => (
                  <option key={r.id} value={r.repo}>
                    {r.repo}
                  </option>
                ))}
              </select>

              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索 #号 / 标题 / 标签..."
                className="gtd-input min-w-[160px] flex-1 rounded-md px-2.5 py-1 text-xs"
              />

              <button
                onClick={() => setStageFilter('')}
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                  !stageFilter ? 'bg-blue-600 text-white' : 'gtd-card opacity-80'
                }`}
              >
                全部阶段
              </button>
            </div>

            {/* Stage pills */}
            <div className="flex flex-wrap gap-1.5">
              {STAGE_META.map((s) => {
                const count = (tasksByStage.get(s.key) || []).length;
                if (count === 0 && stageFilter !== s.key) return null;
                return (
                  <button
                    key={s.key}
                    onClick={() => setStageFilter(stageFilter === s.key ? '' : s.key)}
                    className={`rounded-full border px-2 py-0.5 text-[11px] font-medium transition ${
                      stageFilter === s.key ? 'ring-2 ring-blue-500' : ''
                    } ${s.tone}`}
                  >
                    {s.label} ({count})
                  </button>
                );
              })}
            </div>

            {filteredTasks.length === 0 ? (
              <div className="gtd-panel flex flex-1 flex-col items-center justify-center gap-3 rounded-lg p-8 text-center">
                <Kanban className="h-8 w-8 opacity-40" />
                <div className="text-sm font-medium">
                  {state.config.repos.length === 0 ? '尚未接入 GitHub 仓库' : '暂无匹配的开放 Issue 或 PR'}
                </div>
                <p className="max-w-sm text-xs" style={{ color: 'var(--gtd-fg-muted)' }}>
                  {state.config.repos.length === 0
                    ? '先在「角色与池」从你的 GitHub 仓库选择并一键导入 factory/config.json 或添加仓库。'
                    : '请点击右上角「同步」拉取仓库中的开放任务，或调整筛选条件。'}
                </p>
                {state.config.repos.length === 0 && (
                  <button
                    onClick={() => {
                      setTab('roles');
                      setShowRepoPicker(true);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>去第 1 步接入仓库</span>
                  </button>
                )}
              </div>
            ) : (
              /* Responsive Kanban: multi-column grid on wide screens, clean list on narrow pane */
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
                {[...STAGE_META, { key: 'other', label: '其他 / 未贴 Stage', tone: 'border-slate-500/30 bg-slate-500/10' }]
                  .filter((col) => (tasksByStage.get(col.key) || []).length > 0)
                  .map((col) => {
                    const colTasks = tasksByStage.get(col.key) || [];
                    return (
                      <section key={col.key} className="gtd-panel flex flex-col gap-2 rounded-lg p-2.5">
                        <div className="flex items-center justify-between border-b pb-1.5" style={{ borderColor: 'var(--gtd-border)' }}>
                          <span className={`rounded border px-2 py-0.5 text-[11px] font-semibold ${col.tone}`}>
                            {col.label}
                          </span>
                          <span className="text-xs font-medium" style={{ color: 'var(--gtd-fg-muted)' }}>
                            {colTasks.length}
                          </span>
                        </div>

                        <div className="flex flex-col gap-2">
                          {colTasks.map((t) => {
                            const leaseEntries = Object.entries(t.active_leases || {});
                            return (
                              <button
                                key={`${t.repo}#${t.number}`}
                                onClick={() => openTaskInspector(t)}
                                className="gtd-card flex flex-col gap-1.5 rounded-md p-2.5 text-left transition hover:border-blue-500/60"
                              >
                                <div className="flex items-center justify-between gap-1">
                                  <div className="flex items-center gap-1.5 text-[11px] font-medium" style={{ color: 'var(--gtd-fg-muted)' }}>
                                    {t.kind === 'pr' ? (
                                      <GitPullRequest className="h-3.5 w-3.5 text-purple-500" />
                                    ) : (
                                      <GitBranch className="h-3.5 w-3.5 text-emerald-500" />
                                    )}
                                    <span className="font-mono">#{t.number}</span>
                                    <span>{t.repo.split('/')[1]}</span>
                                  </div>

                                  <div className="flex items-center gap-1">
                                    {t.priority && (
                                      <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${PRIORITY_BADGE[t.priority] || 'bg-slate-500 text-white'}`}>
                                        {t.priority}
                                      </span>
                                    )}
                                    {t.is_best_of_2 && !t.has_winner && (
                                      <span className="rounded bg-fuchsia-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                                        Best-of-2
                                      </span>
                                    )}
                                  </div>
                                </div>

                                <div className="line-clamp-2 text-xs font-medium">{t.title}</div>

                                {t.has_human_override && (
                                  <div className="inline-flex items-center gap-1 rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-600 dark:text-rose-300">
                                    <ShieldAlert className="h-3 w-3" />
                                    <span>Human Override</span>
                                  </div>
                                )}

                                {leaseEntries.length > 0 && (
                                  <div className="flex flex-wrap gap-1">
                                    {leaseEntries.map(([slot, lease]) => (
                                      <span
                                        key={slot}
                                        className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300"
                                      >
                                        <Lock className="h-2.5 w-2.5" />
                                        <span>
                                          {lease.unit || 'Locked'} ({slot} {formatLeaseRemaining(lease.expiresAt)})
                                        </span>
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </section>
                    );
                  })}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: ROLES & POOLS */}
        {tab === 'roles' && (
          <div className="flex flex-col gap-3">
            {/* Minimal Toolbar (shown once at least 1 repo exists, or collapsed state) */}
            {(state.config.repos.length > 0 || !showRepoPicker) && (
              <div className="gtd-panel flex flex-wrap items-center justify-between gap-2 rounded-lg p-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={() => {
                      const next = !showRepoPicker;
                      setShowRepoPicker(next);
                      if (next) {
                        if (!ghReposFetched) void loadGithubRepos();
                        setTimeout(() => ghRepoFilterRef.current?.focus(), 30);
                      }
                    }}
                    className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition ${
                      showRepoPicker
                        ? 'gtd-card border-blue-500/60 text-blue-600 dark:text-sky-400'
                        : 'bg-blue-600 text-white hover:bg-blue-700'
                    }`}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{showRepoPicker ? '收起仓库列表' : '接入仓库'}</span>
                  </button>

                  {state.config.repos.length > 0 && (
                    <button
                      onClick={() =>
                        setEditingSub({
                          id: '',
                          repo: state.config.repos[0]?.repo || '',
                          name: 'New Role',
                          unit: 'Worker',
                          role: 'worker',
                          enabled: true,
                          routeMode: 'per-role',
                          conversationId: state.currentConversationId || '',
                          maxConcurrent: 1,
                          model: 'inherit',
                          fallbackModels: ['flash'],
                          playbookPath: '',
                          promptTemplate: '',
                          cooldownSec: 20,
                          rules: {
                            itemKinds: ['issue'],
                            matchAllOpen: false,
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
                        })
                      }
                      className="gtd-card inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>自定义角色</span>
                    </button>
                  )}
                </div>

                {state.currentConversationId && (
                  <div className="text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                    当前窗口: <code className="rounded px-1 py-0.5" style={{ background: 'var(--gtd-bg)' }}>{state.currentConversationId.slice(0, 12)}...</code>
                  </div>
                )}
              </div>
            )}

            {showRepoPicker && (
              <div className="gtd-panel space-y-2.5 rounded-lg p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold">第 1 步：选择或输入要接入的 GitHub 仓库</div>
                    <div className="text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                      点「接入」后会自动检测仓库内是否有 factory/config.json 并导入角色与任务
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={loadGithubRepos}
                      disabled={ghReposLoading}
                      className="gtd-card inline-flex items-center gap-1 rounded px-2 py-1 text-[11px]"
                    >
                      <RefreshCw className={`h-3 w-3 ${ghReposLoading ? 'animate-spin' : ''}`} />
                      <span>刷新</span>
                    </button>
                    {state.config.repos.length > 0 && (
                      <button
                        onClick={() => setShowRepoPicker(false)}
                        className="gtd-card rounded p-1 opacity-70 hover:opacity-100"
                        title="收起列表"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <div className="relative flex flex-1 items-center">
                    <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 opacity-50" />
                    <input
                      ref={ghRepoFilterRef}
                      type="text"
                      value={ghRepoQuery}
                      onChange={(e) => setGhRepoQuery(e.target.value)}
                      placeholder="搜索仓库名，或直接输入 owner/name..."
                      className="gtd-input w-full rounded-md py-1.5 pl-8 pr-2.5 text-xs"
                    />
                  </div>
                  {/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(ghRepoQuery.trim()) && (
                    <button
                      onClick={() => handleConnectRepo(ghRepoQuery.trim())}
                      disabled={Boolean(connectingRepo)}
                      className="shrink-0 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-40"
                    >
                      {connectingRepo === ghRepoQuery.trim() ? '接入中...' : `接入 ${ghRepoQuery.trim()}`}
                    </button>
                  )}
                </div>

                {ghReposLoading ? (
                  <div className="py-4 text-center text-xs" style={{ color: 'var(--gtd-fg-muted)' }}>
                    正在读取你的 GitHub 仓库列表（含个人/协作/组织）...
                  </div>
                ) : ghRepos.length === 0 ? (
                  <div className="gtd-card rounded p-3 text-center text-xs" style={{ color: 'var(--gtd-fg-muted)' }}>
                    暂未读取到仓库列表，请在上方输入框直接填写 owner/name 后点「接入」。
                  </div>
                ) : (
                  <div className="max-h-64 space-y-1.5 overflow-auto">
                    {ghRepos
                      .filter((r) => {
                        const q = ghRepoQuery.trim().toLowerCase();
                        if (!q) return true;
                        return `${r.nameWithOwner} ${r.description}`.toLowerCase().includes(q);
                      })
                      .sort((a, b) => {
                        const aWork = ws?.hasFactoryConfig && a.nameWithOwner === ws.repo ? 1 : 0;
                        const bWork = ws?.hasFactoryConfig && b.nameWithOwner === ws.repo ? 1 : 0;
                        return bWork - aWork;
                      })
                      .map((r) => {
                        const already = state.config.repos.some((cr) => cr.repo === r.nameWithOwner);
                        const isWorkspaceFactory = Boolean(ws?.hasFactoryConfig && r.nameWithOwner === ws.repo);
                        const isBusyThis = connectingRepo === r.nameWithOwner;
                        return (
                          <div
                            key={r.nameWithOwner}
                            className="gtd-card flex items-center justify-between gap-2 rounded-md px-2.5 py-2 text-xs"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5 font-medium">
                                <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-sky-500" />
                                <span className="truncate font-mono">{r.nameWithOwner}</span>
                                <span className="rounded px-1.5 py-0.2 text-[10px]" style={{ background: 'var(--gtd-bg-elevated)' }}>
                                  {r.isPrivate ? 'Private' : 'Public'}
                                </span>
                                {isWorkspaceFactory && (
                                  <span className="rounded bg-indigo-500/20 px-1.5 py-0.2 text-[10px] font-medium text-indigo-600 dark:text-indigo-300">
                                    含 Factory v3 配置
                                  </span>
                                )}
                                {already && (
                                  <span className="rounded bg-emerald-500/20 px-1.5 py-0.2 text-[10px] text-emerald-600 dark:text-emerald-300">
                                    已接入
                                  </span>
                                )}
                              </div>
                              {r.description && (
                                <div className="mt-0.5 truncate text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                                  {r.description}
                                </div>
                              )}
                            </div>
                            <button
                              onClick={() =>
                                handleConnectRepo(
                                  r.nameWithOwner,
                                  ws && ws.repo === r.nameWithOwner ? ws.localPath : ''
                                )
                              }
                              disabled={already || Boolean(connectingRepo)}
                              className={`shrink-0 rounded px-2.5 py-1 text-[11px] font-medium transition ${
                                already
                                  ? 'gtd-panel opacity-50'
                                  : 'bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40'
                              }`}
                            >
                              {isBusyThis ? '接入中...' : already ? '已接入' : '接入'}
                            </button>
                          </div>
                        );
                      })}
                  </div>
                )}
              </div>
            )}

            {/* Repositories List */}
            {state.config.repos.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {state.config.repos.map((r) => {
                  const hasFactorySubs = state.config.subscriptions.some(
                    (s) =>
                      s.repo === r.repo &&
                      (s.rules.allLabels.includes('stage:work') || s.role === 'control')
                  );
                  return (
                    <div key={r.id} className="gtd-card flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs">
                      <FolderGit2 className="h-3.5 w-3.5 text-sky-500" />
                      <span className="font-medium">{r.repo}</span>
                      {!hasFactorySubs && (
                        <button
                          onClick={() => setInitFactoryRepo(r.repo)}
                          className="inline-flex items-center gap-1 rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 hover:bg-indigo-500/25 dark:text-indigo-300"
                          title="为该仓库同步标准标签并生成本地 Factory v3 配置"
                        >
                          <Wrench className="h-2.5 w-2.5" />
                          <span>初始化 Factory v3</span>
                        </button>
                      )}
                      <button
                        onClick={async () => {
                          try {
                            const res = await callUiTool('ui_delete_repo', { repo: r.repo });
                            if (res?.state) setState(res.state);
                            if (selectedRepo === r.repo) setSelectedRepo('');
                            if (inspectTask?.repo === r.repo) setInspectTask(null);
                            showToast(`已移除仓库 ${r.repo} 并清理缓存`);
                          } catch (err: any) {
                            setErrorMsg(err?.message || '移除仓库失败');
                          }
                        }}
                        className="ml-1 opacity-50 hover:text-red-500 hover:opacity-100"
                        title="移除仓库及其订阅"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {reposWithoutSubs.map((plainRepo) => (
              <div key={plainRepo.id} className="gtd-panel space-y-2.5 rounded-lg p-3">
                <div>
                  <div className="text-xs font-semibold">
                    仓库 <span className="font-mono">{plainRepo.repo}</span> 尚未配置派发角色
                  </div>
                  <div className="mt-0.5 text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                    小项目可直接零改仓启用极简双角色；需要多角色流水线时可套用或初始化 Factory v3。
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                  <div className="gtd-card flex flex-col justify-between gap-2.5 rounded-md p-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold">
                        <span>极简研发双角色</span>
                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                          推荐小项目 / 零改仓
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed" style={{ color: 'var(--gtd-fg-muted)' }}>
                        Coder（接管所有开放 Issue）+ Reviewer（接管所有开放 PR），免贴标签、自动新开窗口即刻可用。
                      </p>
                    </div>
                    <div>
                      <button
                        onClick={() => handleApplyPreset(plainRepo.repo, 'simple')}
                        disabled={Boolean(busyMsg)}
                        className="rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-40"
                      >
                        一键启用双角色
                      </button>
                    </div>
                  </div>

                  <div className="gtd-card flex flex-col justify-between gap-2.5 rounded-md p-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold">
                        <span>标准 Factory v3 五角色流水线</span>
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed" style={{ color: 'var(--gtd-fg-muted)' }}>
                        Control / Planner / Sensor / Worker Pool / Judge 五角色，按 stage:* 标签驱动并支持 Best-of-2。
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        onClick={() => handleApplyPreset(plainRepo.repo, 'factory-v3')}
                        disabled={Boolean(busyMsg)}
                        className="gtd-panel rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-85 disabled:opacity-40"
                      >
                        仅套用五角色规则
                      </button>
                      <button
                        onClick={() => setInitFactoryRepo(plainRepo.repo)}
                        disabled={Boolean(busyMsg)}
                        className="inline-flex items-center gap-1 rounded bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-40"
                      >
                        <Wrench className="h-3.5 w-3.5" />
                        <span>初始化 Factory v3 仓库</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            ))}

            {state.config.subscriptions.length > 0 && unboundSlotsCount > 0 && (
              <div className="rounded-md border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs">
                第 2 步：有 <strong>{unboundSlotsCount}</strong> 个固定角色窗口待绑定（其余「自动新开窗口」角色免绑定即可用）。若想固定到某窗口，切到该对话点击「绑定当前窗口」，或点「改用自动新开」。
              </div>
            )}

            {/* Subscriptions Cards */}
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {state.config.subscriptions.map((sub) => {
                const ruleHighlights = [
                  ...sub.rules.allLabels,
                  ...sub.rules.anyLabels,
                  ...sub.rules.wakeAgentIds.map((w) => `wake:${w}`),
                ];
                const roleDesc = sub.description || ROLE_DESC_FALLBACK[sub.role] || '';
                return (
                  <div key={sub.id} className="gtd-card flex flex-col gap-2.5 rounded-lg p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Bot className="h-4 w-4 shrink-0 text-blue-500" />
                          <span className="font-semibold">{sub.name}</span>
                          <span className="rounded px-1.5 py-0.5 text-[10px] font-medium" style={{ background: 'var(--gtd-bg-elevated)' }}>
                            {sub.routeMode === 'ephemeral'
                              ? '自动新开窗口'
                              : sub.routeMode === 'pool'
                                ? '多人池调度'
                                : sub.routeMode === 'per-role'
                                  ? '固定窗口'
                                  : sub.routeMode}
                          </span>
                          {!sub.enabled && (
                            <span className="rounded bg-slate-500/20 px-1.5 py-0.5 text-[10px]">已禁用</span>
                          )}
                        </div>
                        {roleDesc && (
                          <div className="mt-1 text-[11px] leading-relaxed" style={{ color: 'var(--gtd-fg)' }}>
                            {roleDesc}
                          </div>
                        )}
                        <div className="mt-1 text-[10px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                          {sub.repo} | 触发:{' '}
                          {ruleHighlights.length > 0
                            ? ruleHighlights.join(', ')
                            : sub.rules.matchAllOpen
                              ? `全部开放 ${sub.rules.itemKinds.map((k) => (k === 'pr' ? 'PR' : 'Issue')).join(' / ')}${sub.rules.excludeLabels.length > 0 ? ` (排除: ${sub.rules.excludeLabels.join(', ')})` : ''}`
                              : '未设触发规则'}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          onClick={() => setEditingSub(structuredClone(sub))}
                          className="gtd-panel rounded px-2 py-1 text-[11px] hover:opacity-80"
                        >
                          配置
                        </button>
                        <button
                          onClick={async () => {
                            const res = await callUiTool('ui_delete_subscription', { subscriptionId: sub.id });
                            if (res?.state) setState(res.state);
                          }}
                          className="p-1 opacity-50 hover:text-red-500 hover:opacity-100"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Window bindings: ephemeral auto-open vs fixed bound */}
                    {sub.routeMode === 'ephemeral' && (
                      <div className="gtd-panel flex flex-wrap items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-xs">
                        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-300">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          <span>来活自动新开独立窗口（免绑定）</span>
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            onClick={() => openConversationPicker(sub.id, '', sub.name)}
                            className="gtd-card rounded px-2 py-0.5 text-[11px] hover:opacity-80"
                          >
                            选已有窗口
                          </button>
                          <button
                            onClick={() => handleBindCurrentWindow(sub.id, '', sub.name)}
                            className="gtd-card rounded px-2 py-0.5 text-[11px] hover:opacity-80"
                          >
                            改绑当前窗口
                          </button>
                        </div>
                      </div>
                    )}

                    {sub.routeMode === 'per-role' && (
                      <div className="gtd-panel flex flex-wrap items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-xs">
                        <div className="truncate font-mono text-[11px]">
                          {sub.conversationId ? `✓ 已绑窗口: ${sub.conversationId.slice(0, 14)}...` : '待绑定常驻窗口'}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            onClick={() => openConversationPicker(sub.id, '', sub.name)}
                            className="gtd-card rounded px-2 py-0.5 text-[11px] hover:opacity-80"
                          >
                            选窗口
                          </button>
                          <button
                            onClick={() => handleSwitchWindowMode(sub.id, 'ephemeral')}
                            className="gtd-card rounded px-2 py-0.5 text-[11px] hover:opacity-80"
                            title="无需绑定固定对话，每次任务自动新开"
                          >
                            自动新开
                          </button>
                          <button
                            onClick={() => handleBindCurrentWindow(sub.id, '', sub.name)}
                            className="shrink-0 rounded bg-blue-600 px-2 py-0.5 text-[11px] text-white hover:bg-blue-700"
                          >
                            绑定当前窗口
                          </button>
                        </div>
                      </div>
                    )}

                    {sub.routeMode === 'pool' && (
                      <div className="flex flex-col gap-1.5">
                        {sub.poolMembers.map((m) => {
                          const busyOcc = state.occupancies.filter(
                            (o) => o.subscription_id === sub.id && o.member_id === m.memberId
                          );
                          const isEphemMember = m.windowMode === 'ephemeral' && !m.conversationId;
                          return (
                            <div
                              key={m.memberId}
                              className="gtd-panel flex flex-wrap items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-xs"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5 font-medium">
                                  <Cpu className="h-3.5 w-3.5 text-indigo-500" />
                                  <span>{m.unit}</span>
                                  <span
                                    className={`rounded px-1.5 py-0.2 text-[10px] ${
                                      busyOcc.length >= m.maxConcurrent
                                        ? 'bg-amber-500/20 text-amber-600 dark:text-amber-300'
                                        : 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-300'
                                    }`}
                                  >
                                    {busyOcc.length >= m.maxConcurrent
                                      ? `忙碌 (${busyOcc.map((o) => `#${o.number}`).join(',')})`
                                      : `空闲 (${busyOcc.length}/${m.maxConcurrent})`}
                                  </span>
                                  {m.modelFamily && (
                                    <span className="text-[10px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                                      {m.modelFamily}
                                    </span>
                                  )}
                                </div>
                                <div className="truncate text-[10px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                                  {isEphemMember
                                    ? '✓ 自动按任务新开窗口（免绑定）'
                                    : m.conversationId
                                      ? `✓ 固定窗口: ${m.conversationId.slice(0, 14)}...`
                                      : '待绑定窗口'}
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  onClick={() => openConversationPicker(sub.id, m.memberId, m.unit)}
                                  className="gtd-card rounded px-1.5 py-0.5 text-[10px] hover:opacity-80"
                                >
                                  选窗口
                                </button>
                                {!isEphemMember && (
                                  <button
                                    onClick={() => handleSwitchWindowMode(sub.id, 'ephemeral', m.memberId)}
                                    className="gtd-card rounded px-1.5 py-0.5 text-[10px] hover:opacity-80"
                                  >
                                    自动新开
                                  </button>
                                )}
                                <button
                                  onClick={() => handleBindCurrentWindow(sub.id, m.memberId, m.unit)}
                                  className={`rounded px-2 py-0.5 text-[11px] ${
                                    isEphemMember
                                      ? 'gtd-card hover:opacity-80'
                                      : 'bg-blue-600 text-white hover:bg-blue-700'
                                  }`}
                                >
                                  绑定当前窗口
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* TAB 3: LOGS & HEALTH */}
        {tab === 'logs' && (
          <div className="flex flex-col gap-3">
            {Number(state.pendingPaneCount || 0) > 0 && (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                当前有 <strong>{state.pendingPaneCount}</strong> 条 active-pane 待认领派发。
              </div>
            )}

            {/* Health Grid */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <div className="gtd-card rounded-lg p-3">
                <div className="text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>Sidecar 守护进程</div>
                <div className="mt-1 flex items-center gap-1.5 font-semibold">
                  <span className={`h-2 w-2 rounded-full ${state.sidecar.running ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                  <span>{state.sidecar.running ? '运行中' : state.sidecar.status}</span>
                </div>
                <div className="mt-1 text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                  最近轮询: {formatTimeAgo(state.sidecar.lastTickAt)}
                </div>
              </div>

              <div className="gtd-card rounded-lg p-3">
                <div className="text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>工具链状态</div>
                <div className="mt-1 space-y-0.5 font-mono text-[11px]">
                  <div>gh: {state.toolchain.gh.found ? 'OK' : 'MISSING'} ({state.auth.login || 'unauth'})</div>
                  <div>agentapi: {state.toolchain.agentapi.found ? 'OK' : 'MISSING'}</div>
                </div>
              </div>

              <div className="gtd-card rounded-lg p-3">
                <div className="text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>轮询周期与自动派发</div>
                <div className="mt-1 flex items-center justify-between">
                  <span className="font-semibold">{state.config.pollIntervalSec}s</span>
                  <button
                    onClick={refreshState}
                    className="gtd-panel rounded px-2 py-0.5 text-[11px]"
                  >
                    刷新状态
                  </button>
                </div>
              </div>
            </div>

            {/* Active Occupancies */}
            {state.occupancies.length > 0 && (
              <div className="gtd-card rounded-lg p-3">
                <div className="mb-2 flex items-center justify-between text-xs font-semibold">
                  <span>活跃 Worker 占用槽位 ({state.occupancies.length})</span>
                </div>
                <div className="flex flex-col gap-1.5">
                  {state.occupancies.map((occ) => (
                    <div
                      key={`${occ.member_id}:${occ.repo}#${occ.number}:${occ.slot}`}
                      className="gtd-panel flex items-center justify-between rounded px-2.5 py-1.5 text-xs"
                    >
                      <div>
                        <strong>{occ.unit}</strong> {'→'} {occ.repo}#{occ.number} ({occ.slot})
                        <span className="ml-2 text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                          expires {Math.max(0, Math.round((occ.expires_at - Date.now()) / 60_000))}m
                        </span>
                      </div>
                      <button
                        onClick={() =>
                          handleReleaseSlot({
                            repo: occ.repo,
                            number: occ.number,
                            memberId: occ.member_id,
                            slot: occ.slot,
                          })
                        }
                        className="inline-flex items-center gap-1 rounded border border-amber-500/40 px-2 py-0.5 text-[11px] text-amber-600 dark:text-amber-300"
                      >
                        <Unlock className="h-3 w-3" />
                        <span>释放</span>
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Dispatch Logs */}
            <div className="gtd-card rounded-lg p-3">
              <div className="mb-2 text-xs font-semibold">最近派发日志</div>
              {state.dispatchLogs.length === 0 ? (
                <div className="py-6 text-center text-xs" style={{ color: 'var(--gtd-fg-muted)' }}>
                  暂无派发记录
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {state.dispatchLogs.map((log) => (
                    <div key={log.id} className="gtd-panel rounded-md p-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                              log.status === 'sent'
                                ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                                : log.status === 'queued_busy'
                                  ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                                  : log.status === 'failed'
                                    ? 'bg-red-500/20 text-red-700 dark:text-red-300'
                                    : 'bg-sky-500/20 text-sky-700 dark:text-sky-300'
                            }`}
                          >
                            {log.status}
                          </span>
                          <span className="font-medium">
                            {log.unit || log.subscription_id} ({log.slot}) {'→'} #{log.number}
                          </span>
                          {log.model_used && (
                            <span className="font-mono text-[10px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                              model: {log.model_used}
                              {log.fallback_attempts.length > 1 ? ` (fallback x${log.fallback_attempts.length})` : ''}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                          <span>{formatTimeAgo(log.updated_at)}</span>
                          <button
                            onClick={() => setExpandedLogId(expandedLogId === log.id ? null : log.id)}
                            className="underline"
                          >
                            {expandedLogId === log.id ? '收起' : 'Prompt'}
                          </button>
                        </div>
                      </div>
                      {log.detail && (
                        <div className="mt-1 truncate text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                          {log.detail}
                        </div>
                      )}
                      {expandedLogId === log.id && log.prompt_preview && (
                        <pre className="gtd-card mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded p-2 text-[11px]">
                          {log.prompt_preview}
                        </pre>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </main>

      {/* Task Inspector Drawer */}
      {inspectTask && (
        <div className="fixed inset-0 z-40 flex justify-end bg-black/40">
          <div className="gtd-card flex h-full w-full max-w-xl flex-col shadow-xl">
            <div className="flex items-center justify-between border-b px-4 py-2.5" style={{ borderColor: 'var(--gtd-border)' }}>
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs font-semibold">
                  <span className="font-mono">#{inspectTask.number}</span>
                  <span className="truncate">{inspectTask.title}</span>
                </div>
                <div className="text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                  {inspectTask.repo} | {inspectTask.stage || 'no-stage'} | {inspectTask.priority || 'unranked'}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => openTaskInspector(inspectTask, true)}
                  className="gtd-panel rounded px-2 py-1 text-[11px]"
                >
                  强制刷新
                </button>
                <a
                  href={inspectTask.html_url}
                  target="_blank"
                  rel="noreferrer"
                  className="gtd-panel inline-flex items-center gap-1 rounded px-2 py-1 text-[11px]"
                >
                  <ExternalLink className="h-3 w-3" />
                  <span>GitHub</span>
                </a>
                <button onClick={() => setInspectTask(null)} className="p-1 opacity-70 hover:opacity-100">
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 space-y-3 overflow-auto p-4">
              {/* Manual Dispatch Controls */}
              <div className="gtd-panel space-y-2 rounded-lg p-3">
                <div className="text-xs font-semibold">手动调度与 Dry-Run 预览</div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={triggerSubId}
                    onChange={(e) => setTriggerSubId(e.target.value)}
                    className="gtd-input flex-1 rounded px-2 py-1 text-xs"
                  >
                    {state.config.subscriptions
                      .filter((s) => s.repo === inspectTask.repo)
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.routeMode})
                        </option>
                      ))}
                  </select>
                  <input
                    type="text"
                    value={triggerSlot}
                    onChange={(e) => setTriggerSlot(e.target.value)}
                    placeholder="slot (如 default / candidate-a)"
                    className="gtd-input w-40 rounded px-2 py-1 text-xs"
                  />
                  <button
                    onClick={() => handleTriggerDispatch(true)}
                    className="gtd-card rounded px-2.5 py-1 text-xs font-medium"
                  >
                    Dry-Run
                  </button>
                  <button
                    onClick={() => handleTriggerDispatch(false)}
                    className="inline-flex items-center gap-1 rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700"
                  >
                    <Play className="h-3 w-3" />
                    <span>派发</span>
                  </button>
                </div>

                {dryRunResult && (
                  <div className="gtd-card space-y-1 rounded p-2 text-[11px]">
                    <div>
                      <strong>Target:</strong> {dryRunResult.unit} | Slot: {dryRunResult.slot} | Mode: {dryRunResult.routeMode} | Status: {dryRunResult.status}
                    </div>
                    {dryRunResult.modelChain && (
                      <div>
                        <strong>Models:</strong> {dryRunResult.modelChain.join(' -> ')}
                      </div>
                    )}
                    {dryRunResult.prompt && (
                      <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded p-2" style={{ background: 'var(--gtd-bg-subtle)' }}>
                        {dryRunResult.prompt}
                      </pre>
                    )}
                  </div>
                )}
              </div>

              {/* Body */}
              <div className="gtd-card rounded-lg p-3">
                <div className="mb-1 text-xs font-semibold">正文</div>
                <pre className="max-h-52 overflow-auto whitespace-pre-wrap text-xs" style={{ color: 'var(--gtd-fg)' }}>
                  {inspectTask.body || '(空)'}
                </pre>
              </div>

              {/* Timeline Events */}
              <div className="space-y-2">
                <div className="text-xs font-semibold">时间线 ({taskEvents.length})</div>
                {taskEvents.map((ev) => (
                  <div key={ev.event_uid} className="gtd-card rounded-md p-2.5 text-xs">
                    <div className="mb-1 flex items-center justify-between text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                      <span>
                        <strong>{ev.author_login}</strong> ({ev.event_type}{ev.review_state ? `:${ev.review_state}` : ''})
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3" />
                        {ev.created_at_iso}
                      </span>
                    </div>
                    <pre className="whitespace-pre-wrap font-sans text-xs">{ev.body}</pre>
                  </div>
                ))}
              </div>

              {/* Per-task Dispatch Logs */}
              {taskLogs.length > 0 && (
                <div className="space-y-2">
                  <div className="text-xs font-semibold">本任务调度历史 ({taskLogs.length})</div>
                  {taskLogs.map((log) => (
                    <div key={log.id} className="gtd-panel rounded-md p-2 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium">
                          {log.unit || log.subscription_id} ({log.slot}) {'→'} {log.status}
                        </span>
                        <span className="text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                          {log.model_used || log.model_requested} | {formatTimeAgo(log.updated_at)}
                        </span>
                      </div>
                      {log.detail && (
                        <div className="mt-0.5 truncate text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                          {log.detail}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* Reply to GitHub */}
              <div className="gtd-panel space-y-2 rounded-lg p-3">
                <div className="text-xs font-semibold">回复到 GitHub (需二次确认)</div>
                <textarea
                  rows={3}
                  value={replyText}
                  onChange={(e) => {
                    setReplyText(e.target.value);
                    setConfirmReply(false);
                  }}
                  placeholder="输入要发送到该 Issue/PR 的评论..."
                  className="gtd-input w-full rounded p-2 text-xs"
                />
                <div className="flex justify-end gap-2">
                  {confirmReply && (
                    <button
                      onClick={() => setConfirmReply(false)}
                      className="gtd-card rounded px-2.5 py-1 text-xs"
                    >
                      取消确认
                    </button>
                  )}
                  <button
                    onClick={handlePostComment}
                    disabled={!replyText.trim() || Boolean(busyMsg)}
                    className={`inline-flex items-center gap-1 rounded px-3 py-1 text-xs font-medium text-white disabled:opacity-40 ${
                      confirmReply ? 'bg-rose-600 hover:bg-rose-700' : 'bg-blue-600 hover:bg-blue-700'
                    }`}
                  >
                    <Send className="h-3 w-3" />
                    <span>{confirmReply ? '确认发送到 GitHub' : '发送评论'}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Conversation Picker Modal */}
      {pickConvTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3">
          <div className="gtd-card flex max-h-[85vh] w-full max-w-md flex-col rounded-lg shadow-xl">
            <div className="flex items-center justify-between border-b px-4 py-2.5" style={{ borderColor: 'var(--gtd-border)' }}>
              <span className="font-semibold">为「{pickConvTarget.label || pickConvTarget.subscriptionId}」选择接收窗口</span>
              <button onClick={() => setPickConvTarget(null)}>
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-3 overflow-auto p-4 text-xs">
              <div className="gtd-panel flex items-center justify-between gap-2 rounded-md p-2.5">
                <div>
                  <div className="font-medium">推荐：来活自动新开独立窗口（免绑定）</div>
                  <div className="text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                    每个任务自动创建独立干净对话，上下文不串台
                  </div>
                </div>
                <button
                  onClick={async () => {
                    const target = pickConvTarget;
                    setPickConvTarget(null);
                    await handleSwitchWindowMode(target.subscriptionId, 'ephemeral', target.memberId);
                  }}
                  className="shrink-0 rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700"
                >
                  启用自动新开
                </button>
              </div>

              <div>
                <div className="mb-1.5 font-semibold">或绑定到已有的 Antigravity 对话：</div>
                {localConvsLoading ? (
                  <div className="py-3 text-center" style={{ color: 'var(--gtd-fg-muted)' }}>
                    正在读取本地对话列表...
                  </div>
                ) : localConvsAvailable && localConvs.length > 0 ? (
                  <div className="max-h-52 space-y-1.5 overflow-auto">
                    {localConvs.map((c) => (
                      <button
                        key={c.id}
                        onClick={async () => {
                          const target = pickConvTarget;
                          setPickConvTarget(null);
                          await handleSwitchWindowMode(target.subscriptionId, 'bound', target.memberId, c.id);
                        }}
                        className="gtd-panel flex w-full items-center justify-between gap-2 rounded px-2.5 py-2 text-left hover:border-blue-500/60"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium">{c.title}</div>
                          <div className="truncate font-mono text-[10px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                            {c.id}
                          </div>
                        </div>
                        <span className="shrink-0 rounded bg-blue-600 px-2 py-0.5 text-[11px] text-white">
                          绑定
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="space-y-2 rounded border p-2.5" style={{ borderColor: 'var(--gtd-border)' }}>
                    <div className="text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                      在左侧进入目标对话并打开右侧面板点「绑定当前窗口」，或直接把该对话发一句「绑定到 {pickConvTarget.label || pickConvTarget.subscriptionId}」即可自动完成；也可在此手动粘贴对话 ID：
                    </div>
                    <div className="flex gap-2">
                      <input
                        value={manualConvInput}
                        onChange={(e) => setManualConvInput(e.target.value)}
                        placeholder="粘贴会话 UUID..."
                        className="gtd-input flex-1 rounded px-2 py-1 font-mono text-xs"
                      />
                      <button
                        disabled={!manualConvInput.trim()}
                        onClick={async () => {
                          const target = pickConvTarget;
                          const val = manualConvInput.trim();
                          setPickConvTarget(null);
                          await handleSwitchWindowMode(target.subscriptionId, 'bound', target.memberId, val);
                        }}
                        className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white disabled:opacity-40"
                      >
                        绑定
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Subscription Editor Modal */}
      {editingSub && (
        <SubscriptionModal
          sub={editingSub}
          repos={state.config.repos.map((r) => r.repo)}
          onClose={() => setEditingSub(null)}
          onSave={handleSaveSubscription}
        />
      )}

      {/* Factory v3 Initializer Modal */}
      {initFactoryRepo && (
        <FactoryInitModal
          repo={initFactoryRepo}
          initialLocalPath={
            state.config.repos.find((r) => r.repo === initFactoryRepo)?.localPath ||
            (ws && ws.repo === initFactoryRepo ? ws.localPath : '')
          }
          hasExistingSubs={state.config.subscriptions.some((s) => s.repo === initFactoryRepo)}
          callUiTool={callUiTool}
          onClose={() => setInitFactoryRepo('')}
          onSuccess={(nextState, summary) => {
            if (nextState) setState(nextState);
            setInitFactoryRepo('');
            showToast(summary);
          }}
        />
      )}
    </div>
  );
}

function SubscriptionModal({
  sub,
  repos,
  onClose,
  onSave,
}: {
  sub: SubscriptionConfig;
  repos: string[];
  onClose: () => void;
  onSave: (sub: SubscriptionConfig) => void;
}) {
  const [form, setForm] = React.useState<SubscriptionConfig>(sub);

  const updateMember = (idx: number, patch: Partial<PoolMemberConfig>) => {
    const next = [...form.poolMembers];
    next[idx] = { ...next[idx], ...patch };
    setForm({ ...form, poolMembers: next });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3">
      <div className="gtd-card flex max-h-[90vh] w-full max-w-lg flex-col rounded-lg shadow-xl">
        <div className="flex items-center justify-between border-b px-4 py-2.5" style={{ borderColor: 'var(--gtd-border)' }}>
          <span className="font-semibold">编辑角色订阅</span>
          <button onClick={onClose}>
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-2.5 overflow-auto p-4 text-xs">
          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span>仓库</span>
              <select
                value={form.repo}
                onChange={(e) => setForm({ ...form, repo: e.target.value })}
                className="gtd-input w-full rounded px-2 py-1"
              >
                {repos.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span>路由模式</span>
              <select
                value={form.routeMode}
                onChange={(e) => setForm({ ...form, routeMode: e.target.value as RouteMode })}
                className="gtd-input w-full rounded px-2 py-1"
              >
                <option value="pool">pool (多 Worker 池)</option>
                <option value="per-role">per-role (固定角色窗口)</option>
                <option value="ephemeral">ephemeral (临时独立会话)</option>
                <option value="active-pane">active-pane (当前窗格)</option>
                <option value="notify-only">notify-only (仅通知)</option>
              </select>
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span>显示名称</span>
              <input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                className="gtd-input w-full rounded px-2 py-1"
              />
            </label>
            <label className="space-y-1">
              <span>Unit 单元标识</span>
              <input
                value={form.unit}
                onChange={(e) => setForm({ ...form, unit: e.target.value })}
                className="gtd-input w-full rounded px-2 py-1"
              />
            </label>
          </div>

          <label className="block space-y-1">
            <span>角色能力说明</span>
            <input
              value={form.description || ''}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              className="gtd-input w-full rounded px-2 py-1"
              placeholder="简要介绍该角色负责哪些任务"
            />
          </label>

          {form.routeMode === 'per-role' && (
            <label className="block space-y-1">
              <span>目标会话 Conversation ID</span>
              <input
                value={form.conversationId}
                onChange={(e) => setForm({ ...form, conversationId: e.target.value })}
                className="gtd-input w-full rounded px-2 py-1 font-mono"
                placeholder="UUID / conversation_id"
              />
            </label>
          )}

          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span>主模型 (Model)</span>
              <input
                value={form.model}
                onChange={(e) => setForm({ ...form, model: e.target.value })}
                className="gtd-input w-full rounded px-2 py-1 font-mono"
                placeholder="inherit / pro / flash"
              />
            </label>
            <label className="space-y-1">
              <span>降级备选链 (逗号分隔)</span>
              <input
                value={form.fallbackModels.join(', ')}
                onChange={(e) => setForm({ ...form, fallbackModels: splitCsv(e.target.value) })}
                className="gtd-input w-full rounded px-2 py-1 font-mono"
                placeholder="flash, flash_lite"
              />
            </label>
          </div>

          <label className="block space-y-1">
            <span>Playbook 路径</span>
            <input
              value={form.playbookPath}
              onChange={(e) => setForm({ ...form, playbookPath: e.target.value })}
              className="gtd-input w-full rounded px-2 py-1 font-mono"
              placeholder="factory/playbooks/worker.md"
            />
          </label>

          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span>必须同时满足标签 (ALL)</span>
              <input
                value={form.rules.allLabels.join(', ')}
                onChange={(e) =>
                  setForm({ ...form, rules: { ...form.rules, allLabels: splitCsv(e.target.value) } })
                }
                className="gtd-input w-full rounded px-2 py-1 font-mono"
              />
            </label>
            <label className="space-y-1">
              <span>命中任一标签 (ANY)</span>
              <input
                value={form.rules.anyLabels.join(', ')}
                onChange={(e) =>
                  setForm({ ...form, rules: { ...form.rules, anyLabels: splitCsv(e.target.value) } })
                }
                className="gtd-input w-full rounded px-2 py-1 font-mono"
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span>排除标签 (NOT)</span>
              <input
                value={form.rules.excludeLabels.join(', ')}
                onChange={(e) =>
                  setForm({ ...form, rules: { ...form.rules, excludeLabels: splitCsv(e.target.value) } })
                }
                className="gtd-input w-full rounded px-2 py-1 font-mono"
              />
            </label>
            <label className="space-y-1">
              <span>Wake 标记 IDs</span>
              <input
                value={form.rules.wakeAgentIds.join(', ')}
                onChange={(e) =>
                  setForm({ ...form, rules: { ...form.rules, wakeAgentIds: splitCsv(e.target.value) } })
                }
                className="gtd-input w-full rounded px-2 py-1 font-mono"
              />
            </label>
          </div>

          <div className="flex flex-wrap gap-3 pt-1">
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={form.rules.itemKinds.includes('issue')}
                onChange={(e) => {
                  const hasPr = form.rules.itemKinds.includes('pr');
                  const nextKinds: Array<'issue' | 'pr'> = e.target.checked
                    ? hasPr
                      ? ['issue', 'pr']
                      : ['issue']
                    : ['pr'];
                  setForm({ ...form, rules: { ...form.rules, itemKinds: nextKinds } });
                }}
              />
              <span>监听 Issue</span>
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={form.rules.itemKinds.includes('pr')}
                onChange={(e) => {
                  const hasIssue = form.rules.itemKinds.includes('issue');
                  const nextKinds: Array<'issue' | 'pr'> = e.target.checked
                    ? hasIssue
                      ? ['issue', 'pr']
                      : ['pr']
                    : ['issue'];
                  setForm({ ...form, rules: { ...form.rules, itemKinds: nextKinds } });
                }}
              />
              <span>监听 PR</span>
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={Boolean(form.rules.matchAllOpen)}
                onChange={(e) =>
                  setForm({ ...form, rules: { ...form.rules, matchAllOpen: e.target.checked } })
                }
              />
              <span>无标签全量匹配 (matchAllOpen)</span>
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={form.rules.allowSelfWakeMarkers}
                onChange={(e) =>
                  setForm({ ...form, rules: { ...form.rules, allowSelfWakeMarkers: e.target.checked } })
                }
              />
              <span>单账号跨角色唤醒</span>
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={form.rules.respectLeases}
                onChange={(e) =>
                  setForm({ ...form, rules: { ...form.rules, respectLeases: e.target.checked } })
                }
              />
              <span>识别 factory:lease</span>
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={form.rules.bestOf2Enabled}
                onChange={(e) =>
                  setForm({ ...form, rules: { ...form.rules, bestOf2Enabled: e.target.checked } })
                }
              />
              <span>Best-of-2 双槽调度</span>
            </label>
          </div>

          {form.routeMode === 'pool' && (
            <div className="space-y-2 border-t pt-2" style={{ borderColor: 'var(--gtd-border)' }}>
              <div className="flex items-center justify-between font-semibold">
                <span>Worker Pool 成员 ({form.poolMembers.length})</span>
                <button
                  onClick={() =>
                    setForm({
                      ...form,
                      poolMembers: [
                        ...form.poolMembers,
                        {
                          memberId: `worker-${form.poolMembers.length + 1}`,
                          unit: `Worker-${form.poolMembers.length + 1}`,
                          windowMode: 'ephemeral',
                          conversationId: '',
                          model: 'inherit',
                          fallbackModels: ['flash'],
                          modelFamily: '',
                          capabilities: [],
                          maxConcurrent: 1,
                          enabled: true,
                        },
                      ],
                    })
                  }
                  className="rounded bg-blue-600 px-2 py-0.5 text-[11px] text-white"
                >
                  + 添加成员
                </button>
              </div>
              {form.poolMembers.map((m, idx) => (
                <div key={m.memberId} className="gtd-panel space-y-1.5 rounded p-2">
                  <div className="grid grid-cols-3 gap-1.5">
                    <input
                      value={m.unit}
                      onChange={(e) => updateMember(idx, { unit: e.target.value })}
                      placeholder="Unit (Worker-A)"
                      className="gtd-input rounded px-1.5 py-0.5"
                    />
                    <input
                      value={m.model}
                      onChange={(e) => updateMember(idx, { model: e.target.value })}
                      placeholder="Model"
                      className="gtd-input rounded px-1.5 py-0.5 font-mono"
                    />
                    <input
                      value={m.modelFamily}
                      onChange={(e) => updateMember(idx, { modelFamily: e.target.value })}
                      placeholder="Family (gemini/codex)"
                      className="gtd-input rounded px-1.5 py-0.5"
                    />
                  </div>
                  <div className="flex gap-1.5">
                    <select
                      value={m.windowMode || (m.conversationId ? 'bound' : 'ephemeral')}
                      onChange={(e) =>
                        updateMember(idx, {
                          windowMode: e.target.value as 'ephemeral' | 'bound',
                          ...(e.target.value === 'ephemeral' ? { conversationId: '' } : {}),
                        })
                      }
                      className="gtd-input rounded px-1.5 py-0.5 text-[11px]"
                    >
                      <option value="ephemeral">自动新开</option>
                      <option value="bound">固定窗口</option>
                    </select>
                    <input
                      value={m.conversationId}
                      onChange={(e) =>
                        updateMember(idx, {
                          conversationId: e.target.value,
                          windowMode: e.target.value.trim() ? 'bound' : m.windowMode,
                        })
                      }
                      placeholder={m.windowMode === 'ephemeral' ? '免绑定 (自动新开)' : 'Conversation ID'}
                      disabled={m.windowMode === 'ephemeral'}
                      className="gtd-input flex-1 rounded px-1.5 py-0.5 font-mono disabled:opacity-50"
                    />
                    <input
                      value={m.capabilities.join(', ')}
                      onChange={(e) => updateMember(idx, { capabilities: splitCsv(e.target.value) })}
                      placeholder="caps (cap:worker-a)"
                      className="gtd-input w-36 rounded px-1.5 py-0.5 font-mono"
                    />
                    <button
                      onClick={() =>
                        setForm({
                          ...form,
                          poolMembers: form.poolMembers.filter((_, i) => i !== idx),
                        })
                      }
                      className="text-red-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t px-4 py-2.5" style={{ borderColor: 'var(--gtd-border)' }}>
          <button onClick={onClose} className="gtd-panel rounded px-3 py-1 text-xs">
            取消
          </button>
          <button
            onClick={() => onSave(form)}
            className="rounded bg-blue-600 px-3 py-1 text-xs font-medium text-white hover:bg-blue-700"
          >
            保存配置
          </button>
        </div>
      </div>
    </div>
  );
}

function FactoryInitModal({
  repo,
  initialLocalPath,
  hasExistingSubs,
  callUiTool,
  onClose,
  onSuccess,
}: {
  repo: string;
  initialLocalPath: string;
  hasExistingSubs: boolean;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onClose: () => void;
  onSuccess: (nextState: AppState | null, summary: string) => void;
}) {
  const [localPath, setLocalPath] = React.useState<string>(initialLocalPath);
  const [syncLabels, setSyncLabels] = React.useState<boolean>(true);
  const [writeScaffold, setWriteScaffold] = React.useState<boolean>(true);
  const [overwrite, setOverwrite] = React.useState<boolean>(false);
  const [replaceExisting, setReplaceExisting] = React.useState<boolean>(hasExistingSubs);
  const [preview, setPreview] = React.useState<any>(null);
  const [loadingPreview, setLoadingPreview] = React.useState<boolean>(false);
  const [submitting, setSubmitting] = React.useState<boolean>(false);
  const [pickingDir, setPickingDir] = React.useState<boolean>(false);
  const [autoDetectedPath, setAutoDetectedPath] = React.useState<boolean>(Boolean(initialLocalPath));
  const [modalError, setModalError] = React.useState<string>('');
  const userEditedPathRef = React.useRef<boolean>(Boolean(initialLocalPath));
  const lastLoadedPathRef = React.useRef<string | null>(null);

  const loadPreview = React.useCallback(async () => {
    setLoadingPreview(true);
    setModalError('');
    try {
      const res = await callUiTool('ui_init_factory', {
        repo,
        localPath,
        syncLabels,
        writeScaffold,
        overwrite,
        applySubscriptions: true,
        replaceExisting,
        dryRun: true,
      });
      const initRes = res?.initResult || null;
      setPreview(initRes);
      if (!userEditedPathRef.current && initRes?.localPath && initRes.localPath !== localPath) {
        lastLoadedPathRef.current = initRes.localPath;
        setLocalPath(initRes.localPath);
        setAutoDetectedPath(Boolean(initRes.autoDetected || initRes.localPathValid));
      } else if (initRes?.localPathValid && initRes?.autoDetected) {
        setAutoDetectedPath(true);
      }
    } catch (err: any) {
      setModalError(err?.message || '加载预览失败');
    } finally {
      setLoadingPreview(false);
    }
  }, [callUiTool, repo, localPath, syncLabels, writeScaffold, overwrite, replaceExisting]);

  React.useEffect(() => {
    if (lastLoadedPathRef.current !== null && lastLoadedPathRef.current === localPath) {
      lastLoadedPathRef.current = null;
      return;
    }
    const timer = setTimeout(() => {
      void loadPreview();
    }, 200);
    return () => clearTimeout(timer);
  }, [loadPreview, localPath]);

  const handlePickDirectory = async () => {
    setPickingDir(true);
    setModalError('');
    try {
      const res = await callUiTool('ui_pick_directory', {
        defaultPath: localPath || undefined,
        prompt: `选择 ${repo} 本地仓库目录`,
      });
      if (res?.ok && res?.path) {
        userEditedPathRef.current = true;
        lastLoadedPathRef.current = null;
        setAutoDetectedPath(false);
        setLocalPath(res.path);
      } else if (res?.unsupported || (res?.error && !res?.canceled)) {
        setModalError(res.error || '当前系统不支持弹窗选目录，请直接粘贴本地绝对路径');
      }
    } catch (err: any) {
      setModalError(err?.message || '打开文件夹选择器失败');
    } finally {
      setPickingDir(false);
    }
  };

  const handleConfirm = async () => {
    setSubmitting(true);
    setModalError('');
    try {
      const res = await callUiTool('ui_init_factory', {
        repo,
        localPath,
        syncLabels,
        writeScaffold,
        overwrite,
        applySubscriptions: true,
        replaceExisting,
        dryRun: false,
      });
      const r = res?.initResult;
      const parts = [`已为 ${repo} 完成 Factory v3 初始化`];
      if (r?.labelResult) {
        parts.push(`标签 ${r.labelResult.syncedCount}/${r.labelResult.total}`);
      }
      if (Array.isArray(r?.fileResults) && r.fileResults.length > 0) {
        const created = r.fileResults.filter((f: any) => f.action === 'created' || f.action === 'overwritten').length;
        const skipped = r.fileResults.filter((f: any) => f.action === 'skipped_exists').length;
        parts.push(`文件写入 ${created} 份${skipped ? `（跳过已有 ${skipped} 份）` : ''}`);
      }
      if (r?.labelResult?.failedCount > 0) {
        parts.push(`有 ${r.labelResult.failedCount} 个标签同步失败`);
      }
      onSuccess(res?.state || null, parts.join('，'));
    } catch (err: any) {
      setModalError(err?.message || '初始化失败');
    } finally {
      setSubmitting(false);
    }
  };

  const canSubmit =
    !submitting &&
    !loadingPreview &&
    (syncLabels || writeScaffold) &&
    (!writeScaffold || Boolean(preview?.localPathValid));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3">
      <div className="gtd-card flex max-h-[90vh] w-full max-w-lg flex-col rounded-lg shadow-xl">
        <div className="flex items-center justify-between border-b px-4 py-2.5" style={{ borderColor: 'var(--gtd-border)' }}>
          <div className="min-w-0">
            <div className="font-semibold">初始化 Factory v3 仓库</div>
            <div className="truncate font-mono text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
              {repo}
            </div>
          </div>
          <button onClick={onClose}>
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-auto p-4 text-xs">
          {modalError && (
            <div className="rounded border border-red-500/40 bg-red-500/10 px-2.5 py-2 text-red-600 dark:text-red-300">
              {modalError}
            </div>
          )}

          <div className="rounded border border-sky-500/30 bg-sky-500/10 px-2.5 py-2 text-[11px] text-sky-700 dark:text-sky-300">
            安全边界：仅写入本地工作区与幂等补齐 GitHub 标签，绝不自动执行 git commit 或 git push。
          </div>

          <div className="space-y-2">
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={syncLabels}
                onChange={(e) => setSyncLabels(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong>同步 {preview?.labelsPlan?.length || 23} 个标准 GitHub 标签</strong>
                <span className="block text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                  使用 --force 幂等补齐 stage:* / P0-P3 / track:* / mode:best-of-2 / rc:* / 叫停，不删已有标签
                </span>
              </span>
            </label>

            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={writeScaffold}
                onChange={(e) => setWriteScaffold(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong>在本地仓库生成 factory/ 脚手架（8 份文件）</strong>
                <span className="block text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                  含 config.json、5 份角色手册、advisories.md 与独立无依赖锁脚本 lease.mjs
                </span>
              </span>
            </label>

            {writeScaffold && (
              <div className="gtd-panel space-y-2 rounded-md p-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    value={localPath}
                    onChange={(e) => {
                      userEditedPathRef.current = true;
                      lastLoadedPathRef.current = null;
                      setAutoDetectedPath(false);
                      setLocalPath(e.target.value);
                    }}
                    placeholder="填写该仓库本地路径（如 /Users/.../repo）"
                    className="gtd-input min-w-[180px] flex-1 rounded px-2 py-1 font-mono text-xs"
                  />
                  <button
                    type="button"
                    onClick={handlePickDirectory}
                    disabled={pickingDir || loadingPreview}
                    className="gtd-card inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-[11px] hover:opacity-90 disabled:opacity-40"
                    title="打开系统文件夹选择框"
                  >
                    <FolderOpen className="h-3 w-3" />
                    <span>{pickingDir ? '选择中...' : '选择文件夹'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void loadPreview()}
                    disabled={loadingPreview}
                    className="gtd-card shrink-0 rounded px-2 py-1 text-[11px]"
                  >
                    刷新预览
                  </button>
                </div>
                {preview?.localPathValid && autoDetectedPath && (
                  <div className="text-[11px] text-emerald-600 dark:text-emerald-300">
                    ✓ 已自动识别本机目录
                  </div>
                )}
                {preview && !preview.localPathValid && (
                  <div className="text-[11px] text-amber-600 dark:text-amber-300">
                    {preview.localPathHint || '请输入有效的本地仓库目录'}
                  </div>
                )}
                <label className="inline-flex items-center gap-1.5 text-[11px]">
                  <input
                    type="checkbox"
                    checked={overwrite}
                    onChange={(e) => setOverwrite(e.target.checked)}
                  />
                  <span>覆盖已有同名文件（默认跳过不覆盖）</span>
                </label>
              </div>
            )}

            {hasExistingSubs && (
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={replaceExisting}
                  onChange={(e) => setReplaceExisting(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  <strong>替换该仓库已有角色订阅</strong>
                  <span className="block text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                    升级时移除极简双角色等旧订阅，切换为 Factory v3 五角色流水线
                  </span>
                </span>
              </label>
            )}
          </div>

          {/* Preview List */}
          {preview && (
            <div className="gtd-panel space-y-2 rounded-md p-2.5">
              <div className="font-semibold">
                {loadingPreview ? '正在生成预览...' : '执行计划预览'}
              </div>
              {syncLabels && Array.isArray(preview.labelsPlan) && (
                <div>
                  <div className="mb-1 text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                    GitHub 标签 ({preview.labelsPlan.length})
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {preview.labelsPlan.map((lbl: any) => (
                      <span
                        key={lbl.name}
                        className="rounded px-1.5 py-0.5 font-mono text-[10px]"
                        style={{ background: 'var(--gtd-bg-elevated)' }}
                      >
                        {lbl.name}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {writeScaffold && Array.isArray(preview.filesPlan) && (
                <div>
                  <div className="mb-1 text-[11px]" style={{ color: 'var(--gtd-fg-muted)' }}>
                    本地脚手架文件 ({preview.filesPlan.length})
                  </div>
                  <div className="space-y-1">
                    {preview.filesPlan.map((f: any) => (
                      <div key={f.relPath} className="flex items-center justify-between font-mono text-[11px]">
                        <span className="truncate">{f.relPath}</span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] ${
                            f.action === 'skip_exists'
                              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                              : f.action === 'overwrite'
                                ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          }`}
                        >
                          {f.action === 'skip_exists' ? '已存在跳过' : f.action === 'overwrite' ? '覆盖' : '新建'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t px-4 py-2.5" style={{ borderColor: 'var(--gtd-border)' }}>
          <button onClick={onClose} className="gtd-panel rounded px-3 py-1 text-xs">
            取消
          </button>
          <button
            onClick={handleConfirm}
            disabled={!canSubmit}
            className="rounded bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-40"
          >
            {submitting ? '初始化中...' : '确认初始化'}
          </button>
        </div>
      </div>
    </div>
  );
}
