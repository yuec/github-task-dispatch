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
  CheckCircle2,
  Kanban,
  Layers,
  RefreshCw,
  Users,
  X,
} from 'lucide-react';
import type {
  AppState,
  BindingWaitState,
  BindWindowTarget,
  PoolMemberConfig,
  SubscriptionConfig,
  TaskEvent,
  TaskItem,
} from '@/types';
import { parseToolResponse } from '@/lib/utils';
import { BoardView } from '@/components/BoardView';
import { ConnectRepoView, type GithubRepoSummary } from '@/components/ConnectRepoView';
import { ControlChannelDialog } from '@/components/ControlChannelDialog';
import { FactoryInitDialog } from '@/components/FactoryInitDialog';
import { LogsView } from '@/components/LogsView';
import { ModeSetupView } from '@/components/ModeSetupView';
import { RepoSwitcher } from '@/components/RepoSwitcher';
import { RolesView } from '@/components/RolesView';
import { RoleSettingsSheet } from '@/components/RoleSettingsSheet';
import { TaskInspectorSheet } from '@/components/TaskInspectorSheet';
import { WindowBindDialog } from '@/components/WindowBindDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

declare const __GTD_VERSION__: string;

const ACTIVE_REPO_STORAGE_KEY = 'gtd.activeRepo';

function resolvePreferredRepo(next: AppState, prevActive: string): string {
  const configured = next.config.repos || [];
  if (configured.length === 0) return '';
  const hasRepo = (slug?: string) => Boolean(slug && configured.some((r) => r.repo === slug));

  if (hasRepo(next.initialFocus?.repo)) return next.initialFocus!.repo!;
  if (hasRepo(prevActive)) return prevActive;
  try {
    const saved = window.localStorage.getItem(ACTIVE_REPO_STORAGE_KEY) || '';
    if (hasRepo(saved)) return saved;
  } catch {
    // ignore storage access issues in sandboxed frames
  }
  if (hasRepo(next.workspaceContext?.repo)) return next.workspaceContext!.repo;
  return configured[0].repo;
}

export function App() {
  const appRef = React.useRef<McpExtApp | null>(null);
  const [state, setState] = React.useState<AppState | null>(null);
  const [activeRepo, setActiveRepo] = React.useState<string>('');
  const [tab, setTab] = React.useState<'board' | 'roles' | 'logs'>('roles');
  const [busyMsg, setBusyMsg] = React.useState('');
  const [errorMsg, setErrorMsg] = React.useState('');
  const [toastMsg, setToastMsg] = React.useState('');

  // Connect repo state (State 0 + Add Repo Dialog)
  const [showConnectDialog, setShowConnectDialog] = React.useState(false);
  const [connectingRepo, setConnectingRepo] = React.useState('');
  const [ghRepos, setGhRepos] = React.useState<GithubRepoSummary[]>([]);
  const [ghReposLoading, setGhReposLoading] = React.useState(false);
  const [ghReposFetched, setGhReposFetched] = React.useState(false);

  // Repo delete confirm
  const [confirmDeleteRepo, setConfirmDeleteRepo] = React.useState('');

  // Modals / Sheets
  const [bindTarget, setBindTarget] = React.useState<BindWindowTarget | null>(null);
  const [bindingWait, setBindingWait] = React.useState<BindingWaitState | null>(null);
  const [channelTargetSub, setChannelTargetSub] = React.useState<SubscriptionConfig | null>(null);
  const [initFactoryRepo, setInitFactoryRepo] = React.useState('');
  const [editingSub, setEditingSub] = React.useState<SubscriptionConfig | null>(null);

  // Task inspector drawer
  const [inspectTask, setInspectTask] = React.useState<TaskItem | null>(null);
  const [taskEvents, setTaskEvents] = React.useState<TaskEvent[]>([]);
  const [taskLogs, setTaskLogs] = React.useState<any[]>([]);
  const [triggerSubId, setTriggerSubId] = React.useState('');
  const [triggerSlot, setTriggerSlot] = React.useState('');
  const [dryRunResult, setDryRunResult] = React.useState<any>(null);

  const showToast = React.useCallback((msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg((cur) => (cur === msg ? '' : cur)), 3800);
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

  const applyNextState = React.useCallback((next: AppState) => {
    setState(next);
    setActiveRepo((prev) => {
      const resolved = resolvePreferredRepo(next, prev);
      try {
        if (resolved) window.localStorage.setItem(ACTIVE_REPO_STORAGE_KEY, resolved);
      } catch {
        // ignore
      }
      return resolved;
    });
  }, []);

  React.useEffect(() => {
    const app = new McpExtApp(
      {
        name: 'GitHub Task Dispatch',
        version: typeof __GTD_VERSION__ !== 'undefined' ? __GTD_VERSION__ : '1.0.0',
      },
      {}
    );
    appRef.current = app;

    app.ontoolresult = (params: any) => {
      try {
        const next = parseToolResponse<AppState>(params);
        if (next && next.config) {
          applyNextState(next);
          if (
            next.initialFocus?.view === 'board' ||
            next.initialFocus?.view === 'roles' ||
            next.initialFocus?.view === 'logs'
          ) {
            setTab(next.initialFocus.view);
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
          applyNextState(parsed);
        }
      })
      .catch((err) => {
        setErrorMsg(err?.message || '连接 MCP App Host 失败');
      });
  }, [applyHostTheme, applyNextState]);

  React.useEffect(() => {
    if (!activeRepo) return;
    try {
      window.localStorage.setItem(ACTIVE_REPO_STORAGE_KEY, activeRepo);
    } catch {
      // ignore
    }
  }, [activeRepo]);

  const refreshState = React.useCallback(async () => {
    setErrorMsg('');
    try {
      const next = await callUiTool('ui_get_state');
      if (next?.config) applyNextState(next);
      return next as AppState;
    } catch (err: any) {
      setErrorMsg(err?.message || '刷新状态失败');
      return null;
    }
  }, [callUiTool, applyNextState]);

  const loadGithubRepos = React.useCallback(async () => {
    setGhReposLoading(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_list_github_repos', {});
      setGhRepos(Array.isArray(res?.repos) ? res.repos : []);
      setGhReposFetched(true);
    } catch (err: any) {
      setErrorMsg(err?.message || '读取 GitHub 仓库列表失败（请确认 gh 登录状态）');
    } finally {
      setGhReposLoading(false);
    }
  }, [callUiTool]);

  React.useEffect(() => {
    if (!state) return;
    if ((state.config.repos.length === 0 || showConnectDialog) && !ghReposFetched && !ghReposLoading) {
      void loadGithubRepos();
    }
  }, [state, showConnectDialog, ghReposFetched, ghReposLoading, loadGithubRepos]);

  // Continuous 2s polling while waiting for conversation handshake binding
  React.useEffect(() => {
    if (!bindingWait) return;
    let cancelled = false;

    const checkOnce = async () => {
      if (cancelled) return;
      if (Date.now() - bindingWait.startedAt >= 45_000) {
        setBindingWait(null);
        showToast('等待绑定超时，若对话已回复成功请点右上角同步刷新');
        return;
      }
      try {
        const next = (await callUiTool('ui_get_state')) as AppState | null;
        if (cancelled || !next?.config) return;
        applyNextState(next);

        const targetSub = next.config.subscriptions.find(
          (s) => s.id === bindingWait.subscriptionId
        );
        const currentConvId = bindingWait.memberId
          ? targetSub?.poolMembers.find((m) => m.memberId === bindingWait.memberId)
              ?.conversationId || ''
          : targetSub?.conversationId || '';

        const matchedBindEvent =
          next.lastBindEvent &&
          next.lastBindEvent.subscriptionId === bindingWait.subscriptionId &&
          (next.lastBindEvent.memberId || '') === bindingWait.memberId &&
          Number(next.lastBindEvent.boundAt || 0) >= bindingWait.startedAt &&
          Boolean(next.lastBindEvent.conversationId);

        if ((currentConvId && currentConvId !== bindingWait.prevConvId) || matchedBindEvent) {
          const finalId = currentConvId || next.lastBindEvent?.conversationId || '';
          const title = next.conversationTitles?.[finalId] || finalId.slice(0, 8);
          setBindingWait(null);
          showToast(`${bindingWait.unitLabel} 已绑定到窗口「${title}」`);
        }
      } catch {
        // ignore transient poll errors while handshake completes
      }
    };

    const initialTimer = setTimeout(() => void checkOnce(), 1200);
    const interval = setInterval(() => void checkOnce(), 2000);
    return () => {
      cancelled = true;
      clearTimeout(initialTimer);
      clearInterval(interval);
    };
  }, [bindingWait, callUiTool, applyNextState, showToast]);

  const handleToggleDispatch = async (nextVal: boolean) => {
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_toggle_dispatch', { dispatchEnabled: nextVal });
      if (res?.state) applyNextState(res.state);
      showToast(nextVal ? '自动派发已开启' : '自动派发已暂停');
    } catch (err: any) {
      setErrorMsg(err?.message || '切换自动派发失败');
    }
  };

  const handleSyncNow = async () => {
    setBusyMsg('正在同步 GitHub...');
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_sync_now', activeRepo ? { repo: activeRepo } : {});
      if (res?.state) applyNextState(res.state);
      showToast('GitHub 同步完成');
    } catch (err: any) {
      setErrorMsg(err?.message || '同步失败');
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
      const cr = res?.connectResult;
      const connectedSlug = cr?.repo?.repo || cleanRepo;
      setActiveRepo(connectedSlug);
      if (res?.state) applyNextState(res.state);
      setShowConnectDialog(false);
      setTab('roles');
      if (cr?.mode === 'factory') {
        showToast(
          `已接入 ${connectedSlug}，并自动导入 ${cr.importedSubscriptions?.length || 0} 个 Factory v3 角色`
        );
      } else {
        showToast(`已接入 ${connectedSlug}`);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || `接入 ${cleanRepo} 失败`);
    } finally {
      setConnectingRepo('');
      setBusyMsg('');
    }
  };

  const handleApplySimplePreset = async () => {
    if (!activeRepo) return;
    setBusyMsg('正在启用极简模式...');
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_apply_preset', { repo: activeRepo, preset: 'simple' });
      if (res?.state) applyNextState(res.state);
      setTab('roles');
      showToast(`已为 ${activeRepo} 启用极简模式（Coder + Reviewer）`);
    } catch (err: any) {
      setErrorMsg(err?.message || '启用极简模式失败');
    } finally {
      setBusyMsg('');
    }
  };

  const handleSwitchWindowMode = async (
    target: BindWindowTarget,
    windowMode: 'ephemeral' | 'bound',
    conversationId = '',
    convTitle = ''
  ) => {
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_bind_conversation', {
        subscriptionId: target.subscriptionId,
        memberId: target.memberId,
        windowMode,
        conversationId: conversationId || undefined,
      });
      if (res?.state) applyNextState(res.state);
      const resolvedTitle =
        convTitle ||
        res?.state?.conversationTitles?.[conversationId] ||
        conversationId.slice(0, 8);
      showToast(
        windowMode === 'ephemeral'
          ? `「${target.label}」已设为自动新开窗口`
          : `「${target.label}」已绑定到窗口「${resolvedTitle}」`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || '设置窗口失败');
    }
  };

  const startBindCurrentHandshake = async (target: BindWindowTarget) => {
    setErrorMsg('');
    if (state?.currentConversationId) {
      await handleSwitchWindowMode(target, 'bound', state.currentConversationId);
      return;
    }

    const app = appRef.current;
    if (app) {
      try {
        const handshakeText = [
          `[GitHub Task Dispatch Bind] 请将当前 Antigravity 对话绑定为 ${target.label} 的接收窗口。`,
          `请立即获取环境变量 ANTIGRAVITY_CONVERSATION_ID 的值，然后调用一次 MCP 工具 gh_dispatch_bind_conversation(subscriptionId="${target.subscriptionId}"${target.memberId ? `, memberId="${target.memberId}"` : ''}, conversationId="<该值>")，最后简短回复已绑定即可（不要发评论到 GitHub）。`,
        ].join('\n');
        const sendRes = await app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: handshakeText }],
        });
        if (!sendRes?.isError) {
          setBindingWait({
            subscriptionId: target.subscriptionId,
            memberId: target.memberId,
            unitLabel: target.label,
            prevConvId: target.currentConvId,
            startedAt: Date.now(),
          });
          showToast(`已向当前对话发送绑定指令，等待「${target.label}」自动完成...`);
          return;
        }
      } catch {
        // Not inside an active conversation pane (e.g. New Conversation welcome screen)
      }
    }

    setBindTarget(target);
    showToast('当前不在活跃对话中，请从列表选择一个已有对话');
  };

  const openCreateCustomRole = () => {
    if (!activeRepo) return;
    setEditingSub({
      id: '',
      repo: activeRepo,
      name: 'New Role',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: 'ephemeral',
      conversationId: '',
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
    });
  };

  const openTaskInspector = async (task: TaskItem, refresh = false) => {
    setInspectTask(task);
    setDryRunResult(null);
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
      setErrorMsg(err?.message || '读取任务详情失败');
    }
  };

  const handleDeleteConfirmedRepo = async () => {
    const repo = confirmDeleteRepo;
    if (!repo) return;
    setBusyMsg(`正在移除 ${repo}...`);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_delete_repo', { repo });
      setConfirmDeleteRepo('');
      if (inspectTask?.repo === repo) setInspectTask(null);
      if (res?.state) applyNextState(res.state);
      showToast(`已移除 ${repo} 并清理本地缓存`);
    } catch (err: any) {
      setErrorMsg(err?.message || '移除仓库失败');
    } finally {
      setBusyMsg('');
    }
  };

  if (!state) {
    return (
      <div className="flex h-full items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
        <RefreshCw className="h-4 w-4 animate-spin" />
        <span>{errorMsg || '正在连接 GitHub Task Dispatch...'}</span>
      </div>
    );
  }

  const hasRepos = state.config.repos.length > 0;
  const activeSubs = state.config.subscriptions.filter((s) => s.repo === activeRepo);
  const activeSubIds = new Set(activeSubs.map((s) => s.id));
  const activeInboxItems = (state.channelInboxSummary?.items || []).filter((i) =>
    activeSubIds.has(i.subscription_id)
  );
  const activeFailedInboxCount = activeInboxItems.filter((i) => i.status === 'failed').length;
  const activeWaitingInboxCount = activeInboxItems.filter(
    (i) => i.status === 'waiting_target'
  ).length;
  const activeTasks = state.tasks.filter((t) => t.repo === activeRepo);
  const activeOccupancies = state.occupancies.filter((o) => o.repo === activeRepo);
  const activeLogs = state.dispatchLogs.filter((l) => l.repo === activeRepo);

  const flowState: 0 | 1 | 2 = !hasRepos ? 0 : activeSubs.length === 0 ? 1 : 2;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background text-foreground">
      {/* Compact 1-Row Global Header */}
      <header className="flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-2">
        {hasRepos ? (
          <RepoSwitcher
            repos={state.config.repos}
            subscriptions={state.config.subscriptions}
            activeRepo={activeRepo}
            onSelectRepo={setActiveRepo}
            onOpenConnect={() => setShowConnectDialog(true)}
            onOpenFactoryInit={(repo) => setInitFactoryRepo(repo)}
            onRequestDeleteRepo={(repo) => setConfirmDeleteRepo(repo)}
          />
        ) : (
          <div className="flex items-center gap-2">
            <div className="flex h-6 w-6 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <Layers className="h-3.5 w-3.5" />
            </div>
            <span className="font-semibold">GitHub Task Dispatch</span>
            <Badge variant="secondary">v{state.version}</Badge>
          </div>
        )}

        <div className="flex shrink-0 items-center gap-2">
          <div
            className="hidden items-center gap-1.5 text-[11px] text-muted-foreground sm:flex"
            title={`Sidecar: ${state.sidecar.running ? '运行中' : state.sidecar.status} | gh: ${state.auth.login || '未登录'}`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                state.sidecar.running && state.auth.ok ? 'bg-emerald-500' : 'bg-amber-500'
              }`}
            />
            <span>{state.auth.ok ? state.auth.login : 'gh 未登录'}</span>
          </div>

          {hasRepos && (
            <>
              <label
                className="flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-[11px]"
                title="开启或暂停后台自动向 Antigravity 窗口派发任务"
              >
                <span className="font-medium">自动派发</span>
                <Switch
                  checked={state.config.dispatchEnabled}
                  onCheckedChange={(v) => void handleToggleDispatch(v)}
                />
              </label>

              <Button
                variant="outline"
                size="icon"
                disabled={Boolean(busyMsg)}
                onClick={() => void handleSyncNow()}
                title="同步当前仓库"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${busyMsg ? 'animate-spin' : ''}`} />
              </Button>
            </>
          )}
        </div>
      </header>

      {/* Banners */}
      {errorMsg && (
        <div className="mx-3 mt-2 flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{errorMsg}</span>
          </span>
          <button
            onClick={() => setErrorMsg('')}
            className="cursor-pointer opacity-70 hover:opacity-100"
            aria-label="关闭错误提示"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {toastMsg && (
        <div className="mx-3 mt-2 flex items-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Linear 3-State Content */}
      {flowState === 0 && (
        <main className="flex-1 overflow-y-auto px-4 py-2">
          <ConnectRepoView
            isFirstRun
            repos={state.config.repos}
            workspaceContext={state.workspaceContext}
            ghRepos={ghRepos}
            ghReposLoading={ghReposLoading}
            connectingRepo={connectingRepo}
            onRefreshGithubRepos={() => void loadGithubRepos()}
            onConnectRepo={(repo, lp) => void handleConnectRepo(repo, lp)}
          />
        </main>
      )}

      {flowState === 1 && (
        <main className="flex-1 overflow-y-auto px-4 py-2">
          <ModeSetupView
            repo={activeRepo}
            busy={Boolean(busyMsg)}
            onApplySimple={() => void handleApplySimplePreset()}
            onOpenFactoryInit={() => setInitFactoryRepo(activeRepo)}
            onOpenCreateCustom={openCreateCustomRole}
          />
        </main>
      )}

      {flowState === 2 && (
        <Tabs
          value={tab}
          onValueChange={(v) => setTab(v as 'board' | 'roles' | 'logs')}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex items-center justify-between border-b border-border pr-3">
            <TabsList className="border-b-0">
              <TabsTrigger value="board">
                <Kanban className="h-3.5 w-3.5" />
                <span>任务看板 ({activeTasks.length})</span>
              </TabsTrigger>
              <TabsTrigger value="roles">
                <Users className="h-3.5 w-3.5" />
                <span>角色与窗口 ({activeSubs.length})</span>
              </TabsTrigger>
              <TabsTrigger value="logs">
                <Activity className="h-3.5 w-3.5" />
                <span>运行日志 ({activeLogs.length})</span>
                {activeFailedInboxCount > 0 ? (
                  <span
                    className="ml-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold text-destructive-foreground"
                    title={`有 ${activeFailedInboxCount} 条渠道消息投递失败`}
                  >
                    {activeFailedInboxCount}
                  </span>
                ) : activeWaitingInboxCount > 0 ? (
                  <span
                    className="ml-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-semibold text-white"
                    title={`有 ${activeWaitingInboxCount} 条渠道消息等待绑定窗口`}
                  >
                    {activeWaitingInboxCount}
                  </span>
                ) : null}
              </TabsTrigger>
            </TabsList>
            {busyMsg && <span className="shrink-0 text-[11px] text-primary">{busyMsg}</span>}
          </div>

          <TabsContent value="board" className="p-3">
            <BoardView
              repo={activeRepo}
              tasks={activeTasks}
              subscriptions={activeSubs}
              onInspectTask={(t) => void openTaskInspector(t)}
              onSyncNow={() => void handleSyncNow()}
            />
          </TabsContent>

          <TabsContent value="roles" className="p-3">
            <RolesView
              subscriptions={activeSubs}
              occupancies={activeOccupancies}
              conversationTitles={state.conversationTitles || {}}
              bindingWait={bindingWait}
              onBindCurrentWindow={(sub, member) =>
                void startBindCurrentHandshake({
                  subscriptionId: sub.id,
                  memberId: member?.memberId || '',
                  label: member ? member.unit : sub.name,
                  currentMode: sub.routeMode === 'ephemeral' ? 'ephemeral' : 'bound',
                  currentConvId: member ? member.conversationId : sub.conversationId,
                })
              }
              onOpenBindDialog={(target) => setBindTarget(target)}
              onOpenHumanChannel={(sub) => setChannelTargetSub(sub)}
              onOpenRoleSettings={(sub) => setEditingSub(sub)}
              onOpenCreateCustom={openCreateCustomRole}
            />
          </TabsContent>

          <TabsContent value="logs" className="p-3">
            <LogsView
              state={state}
              subscriptions={activeSubs}
              channelCursors={state.channelCursors || []}
              channelProviders={state.channelProviders || []}
              occupancies={activeOccupancies}
              dispatchLogs={activeLogs}
              channelInboxItems={activeInboxItems}
              onRefreshState={() => void refreshState()}
              onRetryChannelInbox={async (args) => {
                setErrorMsg('');
                try {
                  const res = await callUiTool('ui_channel_retry_inbox', args);
                  if (res?.state) applyNextState(res.state);
                  const sent = Number(res?.drainResult?.dispatchedCount || 0);
                  showToast(
                    sent > 0
                      ? `已重新投递 ${sent} 组渠道消息`
                      : `已重置 ${res?.resetCount || 0} 条消息等待投递`
                  );
                } catch (err: any) {
                  setErrorMsg(err?.message || '重试渠道消息失败');
                }
              }}
              onDismissChannelInbox={async (id) => {
                setErrorMsg('');
                try {
                  const res = await callUiTool('ui_channel_dismiss_inbox', { id });
                  if (res?.state) applyNextState(res.state);
                  showToast('已忽略该条未送达消息');
                } catch (err: any) {
                  setErrorMsg(err?.message || '忽略渠道消息失败');
                }
              }}
              onReleaseSlot={async (args) => {
                const res = await callUiTool('ui_release_slot', args);
                if (res?.state) applyNextState(res.state);
                showToast(`已释放 ${res?.released || 0} 个占用槽位`);
              }}
            />
          </TabsContent>
        </Tabs>
      )}

      {/* Connect Another Repo Dialog */}
      <Dialog open={showConnectDialog} onOpenChange={setShowConnectDialog}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>接入新 GitHub 仓库</DialogTitle>
            <DialogDescription>
              点「接入」后会自动检测仓库内的 factory/config.json 或作为普通仓库接入。
            </DialogDescription>
          </DialogHeader>
          <div className="p-4">
            <ConnectRepoView
              repos={state.config.repos}
              workspaceContext={state.workspaceContext}
              ghRepos={ghRepos}
              ghReposLoading={ghReposLoading}
              connectingRepo={connectingRepo}
              onRefreshGithubRepos={() => void loadGithubRepos()}
              onConnectRepo={(repo, lp) => void handleConnectRepo(repo, lp)}
            />
          </div>
        </DialogContent>
      </Dialog>

      {/* Delete Repo Confirmation Dialog */}
      <Dialog open={Boolean(confirmDeleteRepo)} onOpenChange={(o) => !o && setConfirmDeleteRepo('')}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>移除仓库</DialogTitle>
            <DialogDescription className="font-mono">{confirmDeleteRepo}</DialogDescription>
          </DialogHeader>
          <div className="p-4 text-xs text-muted-foreground">
            将从插件中移除该仓库、其全部角色订阅以及本地缓存的任务和派发记录（不会改动 GitHub 仓库或本地代码）。
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDeleteRepo('')}>
              取消
            </Button>
            <Button variant="destructive" onClick={() => void handleDeleteConfirmedRepo()}>
              确认移除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Window Bind Unified Dialog */}
      <WindowBindDialog
        target={bindTarget}
        callUiTool={callUiTool}
        onClose={() => setBindTarget(null)}
        onBindCurrent={(target) => void startBindCurrentHandshake(target)}
        onBindFixedId={(target, convId, convTitle) =>
          handleSwitchWindowMode(target, 'bound', convId, convTitle)
        }
        onSwitchEphemeral={(target) => handleSwitchWindowMode(target, 'ephemeral')}
      />

      {/* Control Human Communication Channel Dialog */}
      <ControlChannelDialog
        subscription={channelTargetSub}
        providers={state.channelProviders || []}
        accounts={state.config.channelAccounts || []}
        channelPollIntervalSec={state.config.channelPollIntervalSec ?? 5}
        callUiTool={callUiTool}
        onStateUpdated={applyNextState}
        onClose={() => setChannelTargetSub(null)}
        onSaved={(summary) => showToast(summary)}
      />

      {/* Factory v3 Initializer Dialog */}
      {initFactoryRepo && (
        <FactoryInitDialog
          repo={initFactoryRepo}
          initialLocalPath={
            state.config.repos.find((r) => r.repo === initFactoryRepo)?.localPath ||
            (state.workspaceContext?.repo === initFactoryRepo
              ? state.workspaceContext.localPath
              : '')
          }
          hasExistingSubs={state.config.subscriptions.some((s) => s.repo === initFactoryRepo)}
          callUiTool={callUiTool}
          onClose={() => setInitFactoryRepo('')}
          onSuccess={(nextState, summary) => {
            if (nextState) applyNextState(nextState);
            setInitFactoryRepo('');
            setTab('roles');
            showToast(summary);
          }}
        />
      )}

      {/* Role Settings Drawer */}
      <RoleSettingsSheet
        sub={editingSub}
        repos={state.config.repos.map((r) => r.repo)}
        onClose={() => setEditingSub(null)}
        onSave={async (sub) => {
          const res = await callUiTool('ui_save_subscription', { subscription: sub });
          if (res?.state) applyNextState(res.state);
          setEditingSub(null);
          setTab('roles');
          showToast(`已保存角色 ${sub.name}`);
        }}
        onDelete={async (subId) => {
          const res = await callUiTool('ui_delete_subscription', { subscriptionId: subId });
          if (res?.state) applyNextState(res.state);
          setEditingSub(null);
          showToast('已删除角色订阅');
        }}
      />

      {/* Task Inspector Drawer */}
      <TaskInspectorSheet
        task={inspectTask}
        events={taskEvents}
        taskLogs={taskLogs}
        subscriptions={activeSubs}
        triggerSubId={triggerSubId}
        triggerSlot={triggerSlot}
        dryRunResult={dryRunResult}
        busy={Boolean(busyMsg)}
        onChangeTriggerSubId={setTriggerSubId}
        onChangeTriggerSlot={setTriggerSlot}
        onClose={() => setInspectTask(null)}
        onRefreshTask={(t) => void openTaskInspector(t, true)}
        onTriggerDispatch={async (dryRun) => {
          if (!inspectTask) return;
          setBusyMsg(dryRun ? '预览调度...' : '正在派发...');
          setErrorMsg('');
          try {
            const res = await callUiTool('ui_trigger_dispatch', {
              repo: inspectTask.repo,
              number: inspectTask.number,
              subscriptionId: triggerSubId || undefined,
              slot: triggerSlot || undefined,
              dryRun,
            });
            if (res?.state) applyNextState(res.state);
            setDryRunResult(res?.triggerResult);
            if (!dryRun) {
              showToast(`派发结果: ${res?.triggerResult?.status || 'done'}`);
            }
          } catch (err: any) {
            setErrorMsg(err?.message || '调度失败');
          } finally {
            setBusyMsg('');
          }
        }}
        onPostComment={async (body) => {
          if (!inspectTask) return false;
          setBusyMsg('正在发布评论...');
          setErrorMsg('');
          try {
            const res = await callUiTool('ui_post_comment', {
              repo: inspectTask.repo,
              number: inspectTask.number,
              body,
            });
            if (res?.item) setInspectTask(res.item);
            if (res?.events) setTaskEvents(res.events);
            showToast('已发送评论到 GitHub');
            return true;
          } catch (err: any) {
            setErrorMsg(err?.message || '发送评论失败');
            return false;
          } finally {
            setBusyMsg('');
          }
        }}
      />
    </div>
  );
}
