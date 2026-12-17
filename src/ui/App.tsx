import * as React from 'react';
import { AlertCircle, MessageSquare, RefreshCw, X } from 'lucide-react';
import {
  App as McpExtApp,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import type {
  AppState,
  BindWindowTarget,
  BindingWaitState,
  DispatchLogItem,
  RepoLabelInfo,
  SubscriptionConfig,
  TaskChannelThreadItem,
  TaskEvent,
  TaskItem,
} from '@/types';
import {
  buildMemberBindTarget,
  buildRoleBindTarget,
  computeSetupProgress,
  findWindowAssignments,
  resolveActiveRepo,
  type ThisWindowInfo,
} from '@/lib/status';
import { parseToolResponse } from '@/lib/utils';
import { ActivitySheet } from '@/components/ActivitySheet';
import { AppHeader } from '@/components/AppHeader';
import { ChannelMessagesView } from '@/components/ChannelMessagesView';
import { ConnectRepoView, type GithubRepoSummary } from '@/components/ConnectRepoView';
import { FactoryInitDialog } from '@/components/FactoryInitDialog';
import { SlackChannelDialog } from '@/components/slack/SlackChannelDialog';
import type { SlackDialogFocus } from '@/components/slack/types';
import { IdentityBar } from '@/components/IdentityBar';
import { ModeSetupView } from '@/components/ModeSetupView';
import { NextStepCard } from '@/components/NextStepCard';
import { RepoSettingsDialog } from '@/components/RepoSettingsDialog';
import { RoleDetailSheet } from '@/components/RoleDetailSheet';
import { TaskSheet } from '@/components/TaskSheet';
import { TasksView } from '@/components/TasksView';
import { TeamSheet } from '@/components/TeamSheet';
import { WindowBindDialog } from '@/components/WindowBindDialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useToast } from '@/components/ui/toaster';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

declare const __GTD_VERSION__: string;

const ACTIVE_REPO_STORAGE_KEY = 'gtd.activeRepo';

export function App() {
  const { toast } = useToast();
  const [state, setState] = React.useState<AppState | null>(null);
  const [activeRepo, setActiveRepo] = React.useState<string>('');
  const [errorMsg, setErrorMsg] = React.useState<string>('');
  const [busyOps, setBusyOps] = React.useState<Array<{ id: number; label: string }>>([]);
  const [dispatchToggling, setDispatchToggling] = React.useState<boolean>(false);
  const [checkingHealth, setCheckingHealth] = React.useState<boolean>(false);

  const nextBusyIdRef = React.useRef(1);
  const dispatchTogglingRef = React.useRef(false);
  const beginBusy = React.useCallback((label: string) => {
    const id = nextBusyIdRef.current++;
    setBusyOps((prev) => [...prev, { id, label }]);
    return id;
  }, []);
  const endBusy = React.useCallback((id: number) => {
    setBusyOps((prev) => prev.filter((op) => op.id !== id));
  }, []);
  const busyMsg = busyOps.length > 0 ? busyOps[busyOps.length - 1].label : '';

  // Connect & Repo dialogs
  const [connectDialogOpen, setConnectDialogOpen] = React.useState<boolean>(false);
  const [repoSettingsOpen, setRepoSettingsOpen] = React.useState<boolean>(false);
  const [ghRepos, setGhRepos] = React.useState<GithubRepoSummary[]>([]);
  const [ghReposStatus, setGhReposStatus] = React.useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const [ghReposError, setGhReposError] = React.useState<string>('');
  const [connectError, setConnectError] = React.useState<string>('');
  const [connectingRepo, setConnectingRepo] = React.useState<string>('');
  const ghReposLoading = ghReposStatus === 'loading';

  // Role detail sheet, Team sheet & Activity sheet
  const [teamSheetOpen, setTeamSheetOpen] = React.useState<boolean>(false);
  const [activitySheetOpen, setActivitySheetOpen] = React.useState<boolean>(false);
  const [detailSubId, setDetailSubId] = React.useState<string>('');
  const [newRoleDraft, setNewRoleDraft] = React.useState<SubscriptionConfig | null>(null);
  const [detailTab, setDetailTab] = React.useState<'overview' | 'settings'>('overview');
  const [repoLabelsMap, setRepoLabelsMap] = React.useState<Record<string, RepoLabelInfo[]>>({});
  const [loadingRepoLabels, setLoadingRepoLabels] = React.useState<boolean>(false);
  const [syncingFactoryDrift, setSyncingFactoryDrift] = React.useState<boolean>(false);

  // Binding & setup dialogs
  const [bindTarget, setBindTarget] = React.useState<BindWindowTarget | null>(null);
  const [bindPaneUnavailable, setBindPaneUnavailable] = React.useState<boolean>(false);
  const [bindingWait, setBindingWait] = React.useState<BindingWaitState | null>(null);
  const [identifyWait, setIdentifyWait] = React.useState<{ startedAt: number } | null>(null);
  const [hostContext, setHostContext] = React.useState<McpUiHostContext | undefined>(undefined);
  const [humanChannelSubId, setHumanChannelSubId] = React.useState<string>('');
  const [humanChannelFocus, setHumanChannelFocus] = React.useState<SlackDialogFocus>('');
  const [factoryInitRepo, setFactoryInitRepo] = React.useState<string>('');

  const openHumanChannel = React.useCallback((subId: string, focus: SlackDialogFocus = '') => {
    setHumanChannelSubId(subId);
    setHumanChannelFocus(focus);
  }, []);

  // Main view tabs & Slack thread navigation
  const [mainTab, setMainTab] = React.useState<'tasks' | 'messages'>('tasks');
  const [requestedThread, setRequestedThread] = React.useState<{
    subscriptionId: string;
    channelId: string;
    threadId: string;
  } | null>(null);

  // Task detail sheet
  const [inspectedTaskKey, setInspectedTaskKey] = React.useState<{
    repo: string;
    number: number;
  } | null>(null);
  const [fallbackTask, setFallbackTask] = React.useState<TaskItem | null>(null);
  const [taskEvents, setTaskEvents] = React.useState<TaskEvent[]>([]);
  const [taskLogs, setTaskLogs] = React.useState<DispatchLogItem[]>([]);
  const [triggerSubId, setTriggerSubId] = React.useState<string>('');
  const [triggerSlot, setTriggerSlot] = React.useState<string>('');
  const [dryRunResult, setDryRunResult] = React.useState<any>(null);
  const [taskError, setTaskError] = React.useState<string>('');
  const [dispatchError, setDispatchError] = React.useState<string>('');

  const appRef = React.useRef<McpExtApp | null>(null);
  const activeRepoRef = React.useRef<string>('');
  activeRepoRef.current = activeRepo;
  const applyNextStateRef = React.useRef<(next: AppState) => void>(() => {});
  const taskReadReqIdRef = React.useRef(0);
  const inspectedTaskKeyRef = React.useRef<{ repo: string; number: number } | null>(null);
  inspectedTaskKeyRef.current = inspectedTaskKey;

  const callUiTool = React.useCallback(async (name: string, args: Record<string, any> = {}) => {
    const app = appRef.current;
    if (!app) throw new Error('MCP App bridge not connected');
    const res =
      name === 'ui_get_state'
        ? await app.callServerTool({ name: 'ui_get_state', arguments: args })
        : name.startsWith('ui_channel_')
          ? await app.callServerTool({
              name: 'ui_channel_action',
              arguments: { action: name, params: args },
            })
          : await app.callServerTool({
              name: 'ui_action',
              arguments: { action: name, params: args },
            });
    if (res?.isError) {
      const first = res?.content?.[0];
      const msg = first && first.type === 'text' ? first.text : '';
      throw new Error(msg || `Tool ${name} failed`);
    }
    return parseToolResponse(res);
  }, []);

  const openExternalUrl = React.useCallback(
    async (rawUrl: string): Promise<boolean> => {
      const url = String(rawUrl || '').trim();
      if (!url) return false;
      try {
        await callUiTool('ui_open_external_url', { url });
        return true;
      } catch {
        // Fallback to MCP host openLink
      }
      try {
        const app = appRef.current;
        if (app && typeof app.openLink === 'function') {
          const res = await app.openLink({ url });
          if (!res?.isError) return true;
        }
      } catch {
        // Fallback to window.open
      }
      try {
        if (window.open(url, '_blank', 'noopener,noreferrer')) return true;
      } catch {
        // Fallback to clipboard copy
      }
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(url);
          toast({
            title: '已复制链接',
            description: '未能直接拉起系统浏览器，请在浏览器中粘贴打开',
          });
          return false;
        }
      } catch {
        // Clipboard unavailable
      }
      toast({
        variant: 'destructive',
        title: '无法打开外部链接',
        description: url,
      });
      return false;
    },
    [callUiTool, toast]
  );

  const applyHostTheme = React.useCallback((ctx?: McpUiHostContext) => {
    if (!ctx) return;
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
  }, []);

  const applyNextState = React.useCallback(
    (next: AppState, { allowClearConversationId = false }: { allowClearConversationId?: boolean } = {}) => {
      setState((prev) => {
        if (!next) return prev;
        const resolvedConvId = allowClearConversationId
          ? next.currentConversationId || ''
          : next.currentConversationId || prev?.currentConversationId || '';
        return {
          ...next,
          currentConversationId: resolvedConvId,
        };
      });
      let saved = '';
    try {
      saved = window.localStorage.getItem(ACTIVE_REPO_STORAGE_KEY) || '';
    } catch {
      saved = '';
    }
    const resolvedRepo = resolveActiveRepo(next, activeRepoRef.current, saved);

    setActiveRepo(resolvedRepo);
    if (resolvedRepo) {
      try {
        window.localStorage.setItem(ACTIVE_REPO_STORAGE_KEY, resolvedRepo);
      } catch {
        // Ignore storage errors
      }
    }

    if (next.initialFocus?.view === 'logs' || next.initialFocus?.view === 'activity') {
      setActivitySheetOpen(true);
    }

    if (next.initialFocus?.subscriptionId) {
      const targetSub = (next.config.subscriptions || []).find(
        (s) => s.id === next.initialFocus?.subscriptionId
      );
      if (targetSub) {
        setNewRoleDraft(null);
        setDetailSubId(targetSub.id);
        setDetailTab('overview');
      }
    }
  }, []);

  applyNextStateRef.current = applyNextState;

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
          applyNextStateRef.current(next);
        }
      } catch {
        // Ignore malformed tool result
      }
    };

    app.onhostcontextchanged = (ctx) => {
      setHostContext(ctx);
      applyHostTheme(ctx);
    };

    app
      .connect()
      .then(async () => {
        const ctx = app.getHostContext();
        setHostContext(ctx);
        applyHostTheme(ctx);
        const snapshot = await app.callServerTool({ name: 'ui_get_state', arguments: {} });
        const parsed = parseToolResponse<AppState>(snapshot);
        if (parsed?.config) {
          applyNextStateRef.current(parsed);
        }
      })
      .catch((err) => {
        setErrorMsg(err?.message || '连接 MCP App Host 失败');
      });
  }, [applyHostTheme]);

  const refreshState = React.useCallback(async () => {
    const res = await callUiTool('ui_get_state');
    if (res?.config) {
      applyNextState(res as AppState);
    }
    return res;
  }, [callUiTool, applyNextState]);

  // Continuous 2s polling while waiting for conversation handshake binding
  React.useEffect(() => {
    if (!bindingWait) return;
    let cancelled = false;

    const checkOnce = async () => {
      if (cancelled) return;
      if (Date.now() - bindingWait.startedAt >= 45_000) {
        setBindingWait(null);
        toast({
          variant: 'destructive',
          title: '等待绑定超时',
          description: '若对话已回复成功请点右上角同步刷新',
        });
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
          toast({
            title: '窗口绑定成功',
            description: `${bindingWait.unitLabel} 已绑定到窗口「${title}」`,
          });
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
  }, [bindingWait, callUiTool, applyNextState, toast]);

  // Continuous 2s polling while waiting for current window identification
  React.useEffect(() => {
    if (!identifyWait) return;
    let cancelled = false;

    const checkIdentifyOnce = async () => {
      if (cancelled) return;
      if (Date.now() - identifyWait.startedAt >= 45_000) {
        setIdentifyWait(null);
        toast({
          variant: 'destructive',
          title: '识别本窗口超时',
          description: '请确认当前对话已开启且未中断后重试',
        });
        return;
      }
      try {
        const next = (await callUiTool('ui_get_state')) as AppState | null;
        if (cancelled || !next?.config) return;
        applyNextState(next);

        const iw = next.identifiedWindow;
        if (iw?.conversationId && Number(iw.identifiedAt || 0) >= identifyWait.startedAt) {
          const title =
            next.conversationTitles?.[iw.conversationId] || iw.conversationId.slice(0, 8);
          setIdentifyWait(null);
          toast({
            title: '已识别本窗口',
            description: `当前对话: ${title}`,
          });
        }
      } catch {
        // ignore transient poll errors while identify completes
      }
    };

    const initialTimer = setTimeout(() => void checkIdentifyOnce(), 1200);
    const interval = setInterval(() => void checkIdentifyOnce(), 2000);
    return () => {
      cancelled = true;
      clearTimeout(initialTimer);
      clearInterval(interval);
    };
  }, [identifyWait, callUiTool, applyNextState, toast]);

  const refreshGithubRepos = React.useCallback(async () => {
    setGhReposStatus('loading');
    setGhReposError('');
    try {
      const res = await callUiTool('ui_list_github_repos');
      setGhRepos(Array.isArray(res?.repos) ? res.repos : []);
      setGhReposStatus('done');
    } catch (err: any) {
      const msg = err?.message || '拉取 GitHub 仓库列表失败';
      setGhReposError(msg);
      setGhReposStatus('error');
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '无法拉取仓库列表', description: msg });
    }
  }, [callUiTool, toast]);

  const repos = state?.config.repos || [];
  const hasRepos = repos.length > 0;

  const prevConnectOpenRef = React.useRef(false);
  React.useEffect(() => {
    const wasOpen = prevConnectOpenRef.current;
    prevConnectOpenRef.current = connectDialogOpen;
    if (connectDialogOpen && !wasOpen) {
      setConnectError('');
      setGhReposError('');
      if (ghReposStatus !== 'loading') {
        setGhReposStatus('idle');
      }
    }
  }, [connectDialogOpen, ghReposStatus]);

  React.useEffect(() => {
    if (!state) return;
    if ((!hasRepos || connectDialogOpen) && ghReposStatus === 'idle') {
      void refreshGithubRepos();
    }
  }, [state, hasRepos, connectDialogOpen, ghReposStatus, refreshGithubRepos]);

  const activeRepoConfig = React.useMemo(
    () => repos.find((r) => r.repo === activeRepo) || null,
    [repos, activeRepo]
  );

  const activeSubs = React.useMemo(
    () => (state?.config.subscriptions || []).filter((s) => s.repo === activeRepo),
    [state, activeRepo]
  );

  const activeTasks = React.useMemo(
    () => (state?.tasks || []).filter((t) => t.repo === activeRepo),
    [state, activeRepo]
  );

  const activeOccupancies = React.useMemo(
    () => (state?.occupancies || []).filter((o) => o.repo === activeRepo),
    [state, activeRepo]
  );

  const activeInboxItems = React.useMemo(() => {
    const subIds = new Set(activeSubs.map((s) => s.id));
    return (state?.channelInboxSummary?.items || []).filter((item) =>
      subIds.has(item.subscription_id)
    );
  }, [state, activeSubs]);

  const activeChannelSubs = React.useMemo(
    () =>
      activeSubs.filter((s) =>
        Boolean(s.humanChannel?.enabled && s.humanChannel?.provider && s.humanChannel?.accountId)
      ),
    [activeSubs]
  );

  const activeReadyChannelSubs = React.useMemo(
    () => activeChannelSubs.filter((s) => Boolean(s.humanChannel?.channelId)),
    [activeChannelSubs]
  );

  const activeDispatchLogs = React.useMemo(
    () => (state?.dispatchLogs || []).filter((l) => l.repo === activeRepo),
    [state, activeRepo]
  );

  const activeControlSubId = React.useMemo(
    () => activeSubs.find((s) => s.role === 'control')?.id || '',
    [activeSubs]
  );

  React.useEffect(() => {
    if (activeChannelSubs.length === 0 && mainTab === 'messages') {
      setMainTab('tasks');
    }
  }, [activeChannelSubs.length, mainTab]);

  const detailSub = React.useMemo(() => {
    if (newRoleDraft) return newRoleDraft;
    if (!detailSubId) return null;
    return (state?.config.subscriptions || []).find((s) => s.id === detailSubId) || null;
  }, [newRoleDraft, detailSubId, state]);

  const humanChannelSub = React.useMemo(() => {
    if (!humanChannelSubId) return null;
    return (state?.config.subscriptions || []).find((s) => s.id === humanChannelSubId) || null;
  }, [humanChannelSubId, state]);

  const inspectedTask = React.useMemo(() => {
    if (!inspectedTaskKey) return null;
    return (
      (state?.tasks || []).find(
        (t) => t.repo === inspectedTaskKey.repo && t.number === inspectedTaskKey.number
      ) || fallbackTask
    );
  }, [inspectedTaskKey, state, fallbackTask]);

  const inspectedTaskThread = React.useMemo((): TaskChannelThreadItem | null => {
    if (!inspectedTask) return null;
    const activeSubChannelMap = new Map(
      activeReadyChannelSubs.map((s) => [s.id, String(s.humanChannel?.channelId || '').trim()])
    );
    const matches = (state?.taskChannelThreads || []).filter(
      (t) => t.repo === inspectedTask.repo && Number(t.number) === Number(inspectedTask.number)
    );
    const activeMatch = matches.find((t) => {
      const activeChannelId = activeSubChannelMap.get(t.subscription_id);
      return Boolean(activeChannelId && activeChannelId === t.channel_id);
    });
    if (activeMatch) return activeMatch;
    return activeReadyChannelSubs.length === 0 ? matches[0] || null : null;
  }, [inspectedTask, state?.taskChannelThreads, activeReadyChannelSubs]);

  const handleSelectRepo = React.useCallback(
    (repo: string) => {
      setActiveRepo(repo);
      try {
        window.localStorage.setItem(ACTIVE_REPO_STORAGE_KEY, repo);
      } catch {
        // Ignore
      }
      if (repo) {
        void callUiTool('ui_set_active_repo', { repo }).catch(() => {});
      }
    },
    [callUiTool]
  );

  const handleToggleDispatch = React.useCallback(
    async (nextVal: boolean) => {
      if (dispatchTogglingRef.current) return;
      dispatchTogglingRef.current = true;
      setDispatchToggling(true);
      setErrorMsg('');
      const opId = beginBusy(nextVal ? '开启中...' : '暂停中...');
      try {
        const res = await callUiTool('ui_toggle_dispatch', { dispatchEnabled: nextVal });
        if (res?.state) applyNextState(res.state as AppState);
        toast(nextVal ? '已开启自动派发' : '已暂停自动派发');
      } catch (err: any) {
        const msg = err?.message || '切换自动派发状态失败';
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '操作失败', description: msg });
      } finally {
        endBusy(opId);
        dispatchTogglingRef.current = false;
        setDispatchToggling(false);
      }
    },
    [beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleSyncNow = React.useCallback(async () => {
    setErrorMsg('');
    const opId = beginBusy('同步中...');
    try {
      const res = await callUiTool('ui_sync_now', activeRepo ? { repo: activeRepo } : {});
      if (res?.state) applyNextState(res.state as AppState);
      const sr = res?.syncResult;
      const syncErr =
        sr?.error ||
        sr?.lastError ||
        (Array.isArray(sr?.syncResults)
          ? sr.syncResults.find((x: any) => x?.error)?.error
          : '') ||
        '';
      if (syncErr) {
        const msg = String(syncErr);
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '同步未完全成功', description: msg });
      } else {
        toast(activeRepo ? `已同步 ${activeRepo}` : '已完成同步');
      }
    } catch (err: any) {
      const msg = err?.message || '同步仓库任务失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '同步失败', description: msg });
    } finally {
      endBusy(opId);
    }
  }, [beginBusy, endBusy, callUiTool, activeRepo, applyNextState, toast]);

  const handleConnectRepo = React.useCallback(
    async (repo: string, localPath?: string) => {
      setErrorMsg('');
      setConnectError('');
      setConnectingRepo(repo);
      try {
        const res = await callUiTool('ui_connect_repo', {
          repo,
          ...(localPath ? { localPath } : {}),
        });
        if (res?.state) {
          applyNextState(res.state as AppState);
        } else {
          await refreshState();
        }
        setActiveRepo(repo);
        try {
          window.localStorage.setItem(ACTIVE_REPO_STORAGE_KEY, repo);
        } catch {
          // Ignore
        }
        setConnectDialogOpen(false);
        toast({ title: '仓库已接入', description: repo });
      } catch (err: any) {
        const msg = err?.message || '接入仓库失败';
        setConnectError(msg);
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '接入失败', description: msg });
      } finally {
        setConnectingRepo('');
      }
    },
    [callUiTool, applyNextState, refreshState, toast]
  );

  const handleApplySimplePreset = React.useCallback(async () => {
    if (!activeRepo) return;
    setErrorMsg('');
    const opId = beginBusy('套用模板中...');
    try {
      const res = await callUiTool('ui_apply_preset', { repo: activeRepo, preset: 'simple' });
      if (res?.state) applyNextState(res.state as AppState);
      toast({ title: '已启用极简双角色模式', description: '下一步为角色绑定或设置窗口。' });
    } catch (err: any) {
      const msg = err?.message || '应用极简模式失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '应用失败', description: msg });
    } finally {
      endBusy(opId);
    }
  }, [activeRepo, beginBusy, endBusy, callUiTool, applyNextState, toast]);

  const thisWindow = React.useMemo<ThisWindowInfo>(() => {
    if (state?.currentConversationId) {
      return { convId: state.currentConversationId, source: 'host', identifiedAt: 0 };
    }
    const hc = (hostContext || appRef.current?.getHostContext()) as
      | Record<string, unknown>
      | undefined;
    const rawHc = hc?.conversationId ?? hc?.['com.google.antigravity/conversationId'];
    const fromHostCtx = typeof rawHc === 'string' ? rawHc.trim() : '';
    if (fromHostCtx) {
      return { convId: fromHostCtx, source: 'host', identifiedAt: 0 };
    }
    const iw = state?.identifiedWindow;
    if (iw?.conversationId) {
      return {
        convId: iw.conversationId,
        source: 'identified',
        identifiedAt: Number(iw.identifiedAt || 0),
      };
    }
    return { convId: '', source: '', identifiedAt: 0 };
  }, [state?.currentConversationId, state?.identifiedWindow, hostContext]);

  const thisWindowHasRole = React.useMemo(
    () => findWindowAssignments(state?.config.subscriptions || [], thisWindow.convId).length > 0,
    [state?.config.subscriptions, thisWindow.convId]
  );

  const currentWindowOccupiedBy = React.useMemo(() => {
    if (!bindTarget || !thisWindow.convId) return '';
    const assignments = findWindowAssignments(
      state?.config.subscriptions || [],
      thisWindow.convId
    ).filter(
      (a) =>
        !(
          a.sub.id === bindTarget.subscriptionId &&
          (a.member?.memberId || '') === bindTarget.memberId
        )
    );
    return assignments
      .map((a) => `${a.sub.repo !== activeRepo ? `${a.sub.repo} ` : ''}${a.label}`)
      .join('、');
  }, [bindTarget, thisWindow.convId, state?.config.subscriptions, activeRepo]);

  const openBindForSubscription = React.useCallback(
    (subscriptionId: string) => {
      const sub = (state?.config.subscriptions || []).find((s) => s.id === subscriptionId);
      if (!sub) return;
      setActivitySheetOpen(false);
      if (sub.routeMode === 'pool') {
        const targetMember =
          (sub.poolMembers || []).find(
            (m) => m.enabled !== false && m.windowMode !== 'ephemeral' && !m.conversationId
          ) || sub.poolMembers?.[0];
        if (targetMember) {
          setBindPaneUnavailable(false);
          setBindTarget(buildMemberBindTarget(sub, targetMember));
        } else {
          setNewRoleDraft(null);
          setDetailSubId(sub.id);
          setDetailTab('overview');
        }
        return;
      }
      setBindPaneUnavailable(false);
      setBindTarget(buildRoleBindTarget(sub));
    },
    [state?.config.subscriptions]
  );

  const handleSwitchWindowMode = React.useCallback(
    async (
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
        if (res?.state) applyNextState(res.state as AppState);
        setBindTarget(null);
        setBindPaneUnavailable(false);
        const resolvedTitle =
          convTitle ||
          res?.state?.conversationTitles?.[conversationId] ||
          conversationId.slice(0, 8);
        const displacedLabels =
          Array.isArray(res?.displaced) && res.displaced.length > 0
            ? res.displaced.map((d: { label: string }) => d.label).join('、')
            : '';
        const titleText =
          windowMode === 'ephemeral'
            ? `「${target.label}」已设为自动新开窗口`
            : `「${target.label}」已绑定到窗口「${resolvedTitle}」`;
        if (displacedLabels) {
          toast({ title: titleText, description: `${displacedLabels} 已变为待绑定` });
        } else {
          toast(titleText);
        }
      } catch (err: any) {
        const msg = err?.message || '设置窗口失败';
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '设置窗口失败', description: msg });
        throw err;
      }
    },
    [callUiTool, applyNextState, toast]
  );

  const handleUnbind = React.useCallback(
    async (target: BindWindowTarget) => {
      const sub = (state?.config.subscriptions || []).find((s) => s.id === target.subscriptionId);
      if (!sub) return;
      setErrorMsg('');
      const opId = beginBusy('解除绑定...');
      try {
        const nextSub = structuredClone(sub);
        if (target.memberId) {
          const member = nextSub.poolMembers.find((m) => m.memberId === target.memberId);
          if (member) {
            member.conversationId = '';
            member.windowMode = 'bound';
          }
        } else {
          nextSub.conversationId = '';
        }
        const res = await callUiTool('ui_save_subscription', { subscription: nextSub });
        if (res?.state) applyNextState(res.state as AppState);
        toast(`已解除 ${target.label} 的窗口绑定`);
      } catch (err: any) {
        const msg = err?.message || '解除窗口绑定失败';
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '解除失败', description: msg });
      } finally {
        endBusy(opId);
      }
    },
    [state?.config.subscriptions, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleSwitchThisWindowRole = React.useCallback(
    async (_from: BindWindowTarget | null, to: BindWindowTarget) => {
      if (!thisWindow.convId) return;
      await handleSwitchWindowMode(to, 'bound', thisWindow.convId).catch(() => {});
    },
    [thisWindow.convId, handleSwitchWindowMode]
  );

  const startIdentifyWindow = React.useCallback(async () => {
    setErrorMsg('');
    const app = appRef.current;
    if (!app) {
      toast({ variant: 'destructive', title: '无法识别本窗口', description: '当前不在活跃对话中，无法识别' });
      return;
    }
    try {
      const identifyText = [
        '[GitHub Task Dispatch Identify] 请识别当前 Antigravity 对话窗口。',
        '请立即执行：`node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs window identify`（自动读取环境变量 ANTIGRAVITY_CONVERSATION_ID），完成后简短回复已识别即可（不要发评论到 GitHub）。',
      ].join('\n');
      const sendRes = await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: identifyText }],
      });
      if (!sendRes?.isError) {
        setIdentifyWait({ startedAt: Date.now() });
        toast({
          title: '已向当前对话发送识别指令',
          description: '等待当前对话自动上报身份...',
        });
        return;
      }
    } catch {
      // Not inside an active conversation pane
    }
    toast({
      variant: 'destructive',
      title: '无法识别本窗口',
      description: '当前不在活跃对话中，无法识别',
    });
  }, [toast]);

  const startBindCurrentHandshake = React.useCallback(
    async (target: BindWindowTarget) => {
      setErrorMsg('');
      if (thisWindow.source === 'host' && thisWindow.convId) {
        await handleSwitchWindowMode(target, 'bound', thisWindow.convId);
        return;
      }

      const app = appRef.current;
      if (app) {
        try {
          const handshakeText = [
            `[GitHub Task Dispatch Bind] 请将当前 Antigravity 对话绑定为 ${target.label} 的接收窗口。`,
            `请立即执行：\`node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs window bind --sub ${JSON.stringify(target.subscriptionId)}${target.memberId ? ` --member ${JSON.stringify(target.memberId)}` : ''}\`（自动读取环境变量 ANTIGRAVITY_CONVERSATION_ID），完成后简短回复已绑定即可（不要发评论到 GitHub）。`,
          ].join('\n');
          const sendRes = await app.sendMessage({
            role: 'user',
            content: [{ type: 'text', text: handshakeText }],
          });
          if (!sendRes?.isError) {
            setBindTarget(null);
            setBindPaneUnavailable(false);
            setBindingWait({
              subscriptionId: target.subscriptionId,
              memberId: target.memberId,
              unitLabel: target.label,
              prevConvId: target.currentConvId,
              startedAt: Date.now(),
            });
            toast({
              title: '已向当前对话发送绑定指令',
              description: `等待「${target.label}」自动完成...`,
            });
            return;
          }
        } catch {
          // Not inside an active conversation pane (e.g. New Conversation welcome screen)
        }
      }

      setBindPaneUnavailable(true);
      setBindTarget(target);
      toast('当前不在活跃对话中，请从列表选择一个已有对话');
    },
    [thisWindow, handleSwitchWindowMode, toast]
  );

  const openCreateCustomRole = React.useCallback(() => {
    setDetailSubId('');
    setNewRoleDraft({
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
    setDetailTab('settings');
  }, [activeRepo]);

  const handleSaveSub = React.useCallback(
    async (sub: SubscriptionConfig, opts?: { syncMissingLabels?: boolean }) => {
      setErrorMsg('');
      const opId = beginBusy('保存角色...');
      try {
        const prevIds = new Set((state?.config.subscriptions || []).map((s) => s.id));
        const res = await callUiTool('ui_save_subscription', {
          subscription: sub,
          ...(opts?.syncMissingLabels !== undefined
            ? { syncMissingLabels: opts.syncMissingLabels }
            : {}),
        });
        const nextState = res?.state as AppState | undefined;
        if (nextState) applyNextState(nextState);
        const created = !sub.id
          ? (nextState?.config?.subscriptions || []).find((s) => !prevIds.has(s.id)) ||
            (nextState?.config?.subscriptions || []).find(
              (s) => s.repo === sub.repo && s.unit === sub.unit && s.name === sub.name
            )
          : null;
        const savedId = sub.id || created?.id || '';
        setNewRoleDraft(null);
        if (savedId) {
          setDetailSubId(savedId);
          setDetailTab('overview');
        }
        const createdLabels: string[] = Array.isArray(res?.labelSyncResult?.created)
          ? res.labelSyncResult.created
          : [];
        if (createdLabels.length > 0) {
          setRepoLabelsMap((prev) => {
            const existing = prev[sub.repo] || [];
            const seen = new Set(existing.map((l) => l.name.toLowerCase()));
            const merged = [...existing];
            for (const name of createdLabels) {
              if (!seen.has(name.toLowerCase())) {
                seen.add(name.toLowerCase());
                merged.push({ name, color: '0EA5E9', description: '' });
              }
            }
            return { ...prev, [sub.repo]: merged };
          });
          toast({
            title: `角色设置已保存，并自动补齐 ${createdLabels.length} 个标签`,
            description: `${sub.name} (${createdLabels.join(', ')})`,
          });
        } else if (res?.labelSyncWarning) {
          toast({
            title: '角色设置已保存，但自动补齐标签失败',
            description: String(res.labelSyncWarning),
          });
        } else {
          toast({ title: '角色设置已保存', description: sub.name });
        }
      } catch (err: any) {
        const msg = err?.message || '保存角色设置失败';
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '保存失败', description: msg });
        throw err;
      } finally {
        endBusy(opId);
      }
    },
    [state, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const loadRepoLabels = React.useCallback(
    async (targetRepo: string, force = false) => {
      if (!targetRepo) return;
      if (!force && repoLabelsMap[targetRepo]) return;
      setLoadingRepoLabels(true);
      try {
        const res = await callUiTool('ui_list_repo_labels', { repo: targetRepo });
        if (Array.isArray(res?.labels)) {
          setRepoLabelsMap((prev) => ({ ...prev, [targetRepo]: res.labels }));
        }
      } catch {
        // non-fatal autocomplete fetch failure
      } finally {
        setLoadingRepoLabels(false);
      }
    },
    [repoLabelsMap, callUiTool]
  );

  React.useEffect(() => {
    if (detailSub?.repo && detailTab === 'settings') {
      void loadRepoLabels(detailSub.repo, false);
    }
  }, [detailSub?.repo, detailTab, loadRepoLabels]);

  const handleSyncFactoryDrift = React.useCallback(async () => {
    if (!activeRepo) return;
    setSyncingFactoryDrift(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_import_factory', {
        repo: activeRepo,
        syncMissingLabels: true,
      });
      if (res?.state) applyNextState(res.state as AppState);
      const createdLabels: string[] = Array.isArray(res?.labelSyncResult?.created)
        ? res.labelSyncResult.created
        : [];
      const subCount = res?.importResult?.subscriptions?.length ?? 0;
      const customCount = res?.importResult?.customRoleCount ?? 0;
      const parts = [`已同步 ${subCount} 个角色${customCount > 0 ? `（含 ${customCount} 个自定义角色）` : ''}`];
      if (createdLabels.length > 0) {
        parts.push(`并补齐 ${createdLabels.length} 个标签`);
      }
      toast({ title: 'Factory 配置已同步', description: parts.join('，') });
      if (createdLabels.length > 0) {
        void loadRepoLabels(activeRepo, true);
      }
    } catch (err: any) {
      const msg = err?.message || '同步 Factory 配置失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '同步失败', description: msg });
    } finally {
      setSyncingFactoryDrift(false);
    }
  }, [activeRepo, callUiTool, applyNextState, toast, loadRepoLabels]);

  const handleDismissFactoryDrift = React.useCallback(
    async (hash = '') => {
      if (!activeRepo) return;
      try {
        const res = await callUiTool('ui_dismiss_factory_drift', {
          repo: activeRepo,
          hash,
        });
        if (res?.state) applyNextState(res.state as AppState);
      } catch {
        // non-fatal
      }
    },
    [activeRepo, callUiTool, applyNextState]
  );

  const handleDeleteSub = React.useCallback(
    async (subscriptionId: string) => {
      setErrorMsg('');
      const opId = beginBusy('删除中...');
      try {
        const res = await callUiTool('ui_delete_subscription', { subscriptionId });
        if (res?.state) applyNextState(res.state as AppState);
        setNewRoleDraft(null);
        setDetailSubId('');
        toast('已移除角色订阅');
      } catch (err: any) {
        const msg = err?.message || '删除角色失败';
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '删除失败', description: msg });
        throw err;
      } finally {
        endBusy(opId);
      }
    },
    [beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const loadTaskDetails = React.useCallback(
    async (task: TaskItem, refresh = false) => {
      const reqId = ++taskReadReqIdRef.current;
      const prevKey = inspectedTaskKeyRef.current;
      const isSameTask =
        prevKey && prevKey.repo === task.repo && Number(prevKey.number) === Number(task.number);
      if (!isSameTask) {
        setTaskEvents([]);
        setTaskLogs([]);
      }
      setTaskError('');
      setDispatchError('');
      setInspectedTaskKey({ repo: task.repo, number: task.number });
      setFallbackTask(task);
      setDryRunResult(null);

      const defaultSub =
        activeSubs.find((s) => s.enabled)?.id || activeSubs[0]?.id || '';
      setTriggerSubId((prev) =>
        activeSubs.some((s) => s.id === prev) ? prev : defaultSub
      );
      setTriggerSlot('');

      try {
        const res = await callUiTool('ui_read_task', {
          repo: task.repo,
          number: task.number,
          refresh,
        });
        if (reqId !== taskReadReqIdRef.current) return;
        const nextItem = res?.item || res?.task;
        if (nextItem) setFallbackTask(nextItem);
        setTaskEvents(Array.isArray(res?.events) ? res.events : []);
        const nextLogs = res?.dispatchLogs || res?.logs;
        setTaskLogs(Array.isArray(nextLogs) ? nextLogs : []);
      } catch (err: any) {
        if (reqId !== taskReadReqIdRef.current) return;
        const msg = err?.message || '读取任务详情失败';
        setTaskError(msg);
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '读取失败', description: msg });
      }
    },
    [activeSubs, callUiTool, toast]
  );

  const openTaskByRepoAndNumber = React.useCallback(
    (repoSlug: string, num: number) => {
      const existing = (state?.tasks || []).find(
        (t) => t.repo === repoSlug && Number(t.number) === Number(num)
      );
      const targetTask: TaskItem = existing || {
        repo: repoSlug,
        number: Number(num),
        kind: 'issue',
        title: `#${num}`,
        body: '',
        state: 'open',
        is_draft: false,
        is_merged: false,
        author_login: '',
        html_url: `https://github.com/${repoSlug}/issues/${num}`,
        labels: [],
        stage: '',
        priority: '',
        priority_rank: 99,
        track: '',
        is_best_of_2: false,
        has_winner: false,
        has_human_override: false,
        active_leases: {},
        updated_at_iso: '',
        updated_at_ms: 0,
      };
      void loadTaskDetails(targetTask, !existing);
    },
    [state?.tasks, loadTaskDetails]
  );

  const handleTriggerDispatch = React.useCallback(
    async (dryRun: boolean): Promise<boolean> => {
      if (!inspectedTask || !triggerSubId) return false;
      const opId = beginBusy(dryRun ? '预演中...' : '派发中...');
      setErrorMsg('');
      setDispatchError('');
      try {
        const res = await callUiTool('ui_trigger_dispatch', {
          repo: inspectedTask.repo,
          number: inspectedTask.number,
          subscriptionId: triggerSubId,
          slot: triggerSlot || undefined,
          dryRun,
        });
        if (dryRun) {
          setDryRunResult(res?.triggerResult || res);
          return false;
        }
        if (res?.state) applyNextState(res.state as AppState);
        await loadTaskDetails(inspectedTask, false);

        const tr = res?.triggerResult;
        if (tr && tr.dispatched === false) {
          const st = String(tr.status || '');
          const detail = String(tr.detail || tr.reason || st || '未触发派发');
          const title =
            st === 'unconfigured'
              ? '角色尚未绑定窗口'
              : st === 'queued_busy'
                ? '角色忙碌，未立即派发'
                : st.startsWith('skipped_')
                  ? '派发已跳过'
                  : st === 'failed'
                    ? '手动派发失败'
                    : '未触发派发';
          setDispatchError(detail);
          setErrorMsg(detail);
          toast({ variant: 'destructive', title, description: detail });
          return false;
        }

        toast({ title: '已触发手动派发', description: `#${inspectedTask.number}` });
        return true;
      } catch (err: any) {
        const msg = err?.message || '派发任务失败';
        setDispatchError(msg);
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '派发失败', description: msg });
        return false;
      } finally {
        endBusy(opId);
      }
    },
    [
      inspectedTask,
      triggerSubId,
      triggerSlot,
      beginBusy,
      endBusy,
      callUiTool,
      applyNextState,
      loadTaskDetails,
      toast,
    ]
  );

  const handlePostComment = React.useCallback(
    async (body: string) => {
      if (!inspectedTask || !body.trim()) return false;
      const opId = beginBusy('发布中...');
      setErrorMsg('');
      setTaskError('');
      try {
        const res = await callUiTool('ui_post_comment', {
          repo: inspectedTask.repo,
          number: inspectedTask.number,
          body,
        });
        if (res?.state) applyNextState(res.state as AppState);
        if (res?.item) setFallbackTask(res.item as TaskItem);
        if (Array.isArray(res?.events)) setTaskEvents(res.events as TaskEvent[]);
        if (Array.isArray(res?.dispatchLogs)) setTaskLogs(res.dispatchLogs as DispatchLogItem[]);
        if (res?.syncWarning) {
          toast({
            variant: 'destructive',
            title: '评论已发布，但刷新任务详情失败',
            description: String(res.syncWarning),
          });
        } else {
          toast({ title: '评论已发布', description: `#${inspectedTask.number}` });
        }
        return true;
      } catch (err: any) {
        const msg = err?.message || '发布评论失败';
        setTaskError(msg);
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '发送失败', description: msg });
        return false;
      } finally {
        endBusy(opId);
      }
    },
    [inspectedTask, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleDeleteRepo = React.useCallback(
    async (repo: string) => {
      setErrorMsg('');
      const opId = beginBusy('移除仓库...');
      try {
        const res = await callUiTool('ui_delete_repo', { repo });
        if (res?.state) applyNextState(res.state as AppState);
        setRepoSettingsOpen(false);
        toast({ title: '已移除仓库接入', description: repo });
      } catch (err: any) {
        const msg = err?.message || '移除仓库失败';
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '移除失败', description: msg });
        throw err;
      } finally {
        endBusy(opId);
      }
    },
    [beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleReleaseSlot = React.useCallback(
    async (args: { repo?: string; number?: number; memberId?: string; slot?: string }) => {
      setErrorMsg('');
      const opId = beginBusy('释放中...');
      try {
        const res = await callUiTool('ui_release_slot', args);
        if (res?.state) applyNextState(res.state as AppState);
        toast('已释放槽位占用');
      } catch (err: any) {
        const msg = err?.message || '释放槽位失败';
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '操作失败', description: msg });
      } finally {
        endBusy(opId);
      }
    },
    [beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleRetryChannelInbox = React.useCallback(
    async (args: {
      id?: number;
      subscriptionId?: string;
      subscriptionIds?: string[];
      repo?: string;
    }) => {
      setErrorMsg('');
      const opId = beginBusy('重试投递...');
      try {
        const hasExplicitScope =
          args.id !== undefined ||
          Boolean(args.subscriptionId) ||
          args.subscriptionIds !== undefined;
        const payload =
          !hasExplicitScope && !args.repo && activeRepo
            ? { ...args, repo: activeRepo }
            : args;
        const res = await callUiTool('ui_channel_retry_inbox', payload);
        if (res?.state) applyNextState(res.state as AppState);
        const dr = res?.drainResult;
        const drainFailed = Number(dr?.failedCount || 0) > 0 || Boolean(dr?.error);
        const waitingTarget = Number(dr?.waitingTargetCount || 0) > 0;
        if (drainFailed) {
          const errDesc =
            dr?.error ||
            dr?.lastDispatchResult?.detail ||
            dr?.lastDispatchResult?.reason ||
            `仍有 ${dr.failedCount} 条消息投递失败`;
          setErrorMsg(String(errDesc));
          toast({
            variant: 'destructive',
            title: '重试投递失败',
            description: String(errDesc),
          });
        } else if (
          res?.dispatchEnabled === false ||
          res?.state?.config?.dispatchEnabled === false
        ) {
          toast({
            variant: 'destructive',
            title: '已重置为待投递，但自动派发已暂停',
            description: '请先开启右上角「自动派发」开关后才会投递到窗口',
          });
        } else if (waitingTarget && Number(dr?.dispatchedCount || 0) === 0) {
          toast({
            variant: 'destructive',
            title: 'Control 窗口尚未绑定',
            description: '请先为 Control 角色绑定接收窗口后再试',
          });
        } else {
          toast('已重新入队投递');
        }
      } catch (err: any) {
        const msg = err?.message || '重试外部渠道消息失败';
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '重试失败', description: msg });
      } finally {
        endBusy(opId);
      }
    },
    [activeRepo, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleCheckHealth = React.useCallback(async () => {
    setCheckingHealth(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_check_health');
      if (res?.state) applyNextState(res.state as AppState);
      const sidecarOk = Boolean(res?.sidecar?.running ?? res?.state?.sidecar?.running);
      const authOk = Boolean(res?.auth?.ok ?? res?.state?.auth?.ok);
      if (sidecarOk && authOk) {
        toast('运行状态正常');
      } else if (!sidecarOk) {
        toast({
          variant: 'destructive',
          title: 'Sidecar 仍未运行',
          description: res?.sidecar?.lastError || '自动派发暂不可用',
        });
      } else {
        toast({
          variant: 'destructive',
          title: 'GitHub CLI 仍未登录',
          description: res?.auth?.error || '请先执行 gh auth login',
        });
      }
    } catch (err: any) {
      const msg = err?.message || '检查运行健康状态失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '检查失败', description: msg });
    } finally {
      setCheckingHealth(false);
    }
  }, [callUiTool, applyNextState, toast]);

  const handleDismissChannelInbox = React.useCallback(
    async (id: number) => {
      setErrorMsg('');
      try {
        const res = await callUiTool('ui_channel_dismiss_inbox', { id });
        if (res?.state) applyNextState(res.state as AppState);
        toast('已忽略该告警消息');
      } catch (err: any) {
        const msg = err?.message || '忽略告警失败';
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '操作失败', description: msg });
      }
    },
    [callUiTool, applyNextState, toast]
  );

  const workspaceLocalPathForRepo = (targetRepo: string) => {
    const cfg = repos.find((r) => r.repo === targetRepo);
    if (cfg?.localPath) return cfg.localPath;
    if (state?.workspaceContext?.repo === targetRepo) {
      return state.workspaceContext.localPath || '';
    }
    return '';
  };

  // Activity alert badge count (only actionable channel inbox issues, not normal occupancies)
  const alertCount = activeInboxItems.filter(
    (item) => item.status === 'failed' || item.status === 'waiting_target'
  ).length;
  const setupProgress = computeSetupProgress(
    activeSubs,
    Boolean(state?.config.dispatchEnabled),
    bindingWait
  );
  const healthIssue =
    state && (!state.sidecar.running || !state.auth.ok)
      ? !state.sidecar.running
        ? 'Sidecar 未运行，自动派发暂不可用'
        : state.auth.error || 'GitHub CLI 未登录，请先执行 gh auth login'
      : '';

  // Initial loading / error screen
  if (!state) {
    return (
      <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3">
          <div className="text-[13px] font-semibold">GitHub Task Dispatch</div>
        </div>
        <div className="space-y-3 p-4">
          {errorMsg && (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertDescription>{errorMsg}</AlertDescription>
            </Alert>
          )}
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
      <AppHeader
        state={state}
        hasRepos={hasRepos}
        activeRepo={activeRepo}
        activeSubs={activeSubs}
        busyMsg={busyMsg}
        dispatchToggling={dispatchToggling}
        highlightDispatch={
          hasRepos && activeSubs.length > 0 && setupProgress.nextAction?.kind === 'enable_dispatch'
        }
        alertCount={alertCount}
        onSelectRepo={handleSelectRepo}
        onOpenConnect={() => setConnectDialogOpen(true)}
        onOpenRepoSettings={() => setRepoSettingsOpen(true)}
        onToggleDispatch={handleToggleDispatch}
        onSyncNow={handleSyncNow}
        onOpenActivity={() => setActivitySheetOpen(true)}
      />

      {healthIssue && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/20 bg-destructive/10 px-3 py-1.5 text-[11px] text-destructive">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">{healthIssue}</span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={checkingHealth}
            onClick={() => void handleCheckHealth()}
            className="shrink-0 border-destructive/30 bg-background/80 text-destructive hover:bg-background"
          >
            <RefreshCw className={`h-3 w-3 ${checkingHealth ? 'animate-spin' : ''}`} />
            <span>{checkingHealth ? '检查中...' : '重新检查'}</span>
          </Button>
        </div>
      )}

      {errorMsg && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/20 bg-destructive/10 px-3 py-1.5 text-[11px] text-destructive">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">{errorMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorMsg('')}
            aria-label="关闭错误提示"
            className="shrink-0 cursor-pointer rounded p-0.5 text-destructive/80 hover:bg-destructive/15"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {hasRepos && activeRepo && state.factoryConfigDrift?.[activeRepo]?.hasUpdate && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/25 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-800 dark:text-amber-300">
          <span className="min-w-0 flex-1 truncate">
            检测到仓库 factory/config.json 已更新，可同步新角色与缺失标签
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={syncingFactoryDrift}
              onClick={() => void handleSyncFactoryDrift()}
            >
              {syncingFactoryDrift ? '同步中...' : '一键同步'}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={syncingFactoryDrift}
              onClick={() =>
                void handleDismissFactoryDrift(
                  state.factoryConfigDrift?.[activeRepo]?.latestHash || ''
                )
              }
            >
              忽略
            </Button>
          </div>
        </div>
      )}

      {hasRepos && activeSubs.length > 0 && (
        <NextStepCard
          subscriptions={activeSubs}
          dispatchEnabled={state.config.dispatchEnabled}
          bindingWait={bindingWait}
          thisWindowHasRole={thisWindowHasRole}
          busy={Boolean(busyMsg)}
          onBindRole={(sub) => void startBindCurrentHandshake(buildRoleBindTarget(sub))}
          onBindMember={(sub, member) =>
            void startBindCurrentHandshake(buildMemberBindTarget(sub, member))
          }
          onOpenBindDialog={(target) => {
            setBindPaneUnavailable(false);
            setBindTarget(target);
          }}
        />
      )}

      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {!hasRepos ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-lg p-3">
              <ConnectRepoView
                repos={repos}
                workspaceContext={state.workspaceContext}
                ghRepos={ghRepos}
                ghReposLoading={ghReposLoading}
                connectingRepo={connectingRepo}
                errorMsg={connectError || ghReposError}
                onRefreshGithubRepos={refreshGithubRepos}
                onConnectRepo={handleConnectRepo}
                isFirstRun
              />
            </div>
          </div>
        ) : activeSubs.length === 0 ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-lg p-3">
              <ModeSetupView
                repo={activeRepo}
                busy={Boolean(busyMsg)}
                onApplySimple={() => void handleApplySimplePreset()}
                onOpenFactoryInit={() => setFactoryInitRepo(activeRepo)}
                onOpenCreateCustom={openCreateCustomRole}
              />
            </div>
          </div>
        ) : activeChannelSubs.length > 0 ? (
          <Tabs
            value={mainTab}
            onValueChange={(v) => setMainTab(v as 'tasks' | 'messages')}
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="flex shrink-0 items-center border-b border-border bg-background px-3 py-1.5">
              <TabsList className="grid w-full grid-cols-2">
                <TabsTrigger value="tasks" className="gap-1.5 text-xs">
                  <span>任务</span>
                  <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                    {activeTasks.length}
                  </Badge>
                </TabsTrigger>
                <TabsTrigger value="messages" className="gap-1.5 text-xs">
                  <MessageSquare className="h-3 w-3" />
                  <span>消息</span>
                  {(() => {
                    const inboxCount = activeInboxItems.length;
                    if (inboxCount <= 0) return null;
                    const hasInboxFailure = activeInboxItems.some(
                      (i) => i.status === 'failed' || i.status === 'blocked_hop_limit'
                    );
                    const hasInboxAttention = activeInboxItems.some(
                      (i) =>
                        i.status === 'failed' ||
                        i.status === 'waiting_target' ||
                        i.status === 'blocked_hop_limit'
                    );
                    return (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Badge
                            variant={
                              hasInboxFailure
                                ? 'destructive'
                                : hasInboxAttention
                                  ? 'warning'
                                  : 'info'
                            }
                            className="h-4 px-1.5 text-[10px]"
                          >
                            {hasInboxAttention
                              ? `${inboxCount} 待处理`
                              : `${inboxCount} 队列中`}
                          </Badge>
                        </TooltipTrigger>
                        <TooltipContent>
                          入站指令队列中有 {inboxCount} 条消息待派发或处理（非未读聊天数）
                        </TooltipContent>
                      </Tooltip>
                    );
                  })()}
                </TabsTrigger>
              </TabsList>
            </div>

            <TabsContent value="tasks" className="mt-0 min-h-0 flex-1 overflow-y-auto">
              <TasksView
                repo={activeRepo}
                tasks={activeTasks}
                subscriptions={activeSubs}
                onInspectTask={(t) => void loadTaskDetails(t, false)}
                onSyncNow={() => void handleSyncNow()}
              />
            </TabsContent>

            <TabsContent
              value="messages"
              className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              <ChannelMessagesView
                repo={activeRepo}
                subscriptions={activeChannelSubs}
                controlSubscriptionId={activeControlSubId}
                channelAccounts={state.config.channelAccounts || []}
                channelAccountAvatars={state.channelAccountAvatars || {}}
                channelScopeGaps={state.channelScopeGaps || {}}
                channelCursors={state.channelCursors || []}
                channelRuntimeStatus={state.channelRuntimeStatus || {}}
                inboxItems={activeInboxItems}
                tasks={activeTasks}
                active={mainTab === 'messages'}
                requestedThread={requestedThread}
                onConsumeRequestedThread={() => setRequestedThread(null)}
                callUiTool={callUiTool}
                onOpenTask={openTaskByRepoAndNumber}
                onOpenChannelSettings={openHumanChannel}
                onOpenActivity={() => setActivitySheetOpen(true)}
                onBindSubscription={openBindForSubscription}
                onStateUpdated={applyNextState}
              />
            </TabsContent>
          </Tabs>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <TasksView
              repo={activeRepo}
              tasks={activeTasks}
              subscriptions={activeSubs}
              onInspectTask={(t) => void loadTaskDetails(t, false)}
              onSyncNow={() => void handleSyncNow()}
            />
          </div>
        )}
      </main>

      {hasRepos && activeSubs.length > 0 && (
        <IdentityBar
          thisWindow={thisWindow}
          subscriptions={activeSubs}
          conversationTitles={state.conversationTitles || {}}
          bindingWait={bindingWait}
          identifying={Boolean(identifyWait)}
          channelCursors={state.channelCursors || []}
          channelRuntimeStatus={state.channelRuntimeStatus || {}}
          channelAccounts={state.config.channelAccounts || []}
          channelAccountAvatars={state.channelAccountAvatars || {}}
          onIdentify={() => void startIdentifyWindow()}
          onSwitchRole={handleSwitchThisWindowRole}
          onUnbind={handleUnbind}
          onOpenRoleDetail={(sub) => {
            setNewRoleDraft(null);
            setDetailSubId(sub.id);
            setDetailTab('overview');
          }}
          onOpenHumanChannel={(sub) => openHumanChannel(sub.id)}
          onOpenTeam={() => setTeamSheetOpen(true)}
        />
      )}

      {/* Connect New Repo Dialog */}
      <Dialog open={connectDialogOpen} onOpenChange={setConnectDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>接入新仓库</DialogTitle>
            <DialogDescription>
              搜索 GitHub 仓库或直接输入 owner/repo 建立监听。
            </DialogDescription>
          </DialogHeader>
          <div className="flex-1 overflow-y-auto p-4">
            <ConnectRepoView
              repos={repos}
              workspaceContext={state.workspaceContext}
              ghRepos={ghRepos}
              ghReposLoading={ghReposLoading}
              connectingRepo={connectingRepo}
              errorMsg={connectError || ghReposError}
              onRefreshGithubRepos={refreshGithubRepos}
              onConnectRepo={handleConnectRepo}
              isFirstRun={false}
            />
          </div>
        </DialogContent>
      </Dialog>

      {/* Repo Settings Dialog */}
      <RepoSettingsDialog
        open={repoSettingsOpen}
        repoConfig={activeRepoConfig}
        subscriptions={activeSubs}
        workspaceLocalPath={
          state.workspaceContext?.repo === activeRepo
            ? state.workspaceContext.localPath
            : ''
        }
        callUiTool={callUiTool}
        onStateUpdated={applyNextState}
        onClose={() => setRepoSettingsOpen(false)}
        onOpenFactoryInit={(repo) => setFactoryInitRepo(repo)}
        onDeleteRepo={handleDeleteRepo}
      />

      {/* Window Bind Dialog */}
      <WindowBindDialog
        target={bindTarget}
        currentWindowOccupiedBy={currentWindowOccupiedBy}
        currentPaneUnavailable={bindPaneUnavailable}
        callUiTool={callUiTool}
        onClose={() => {
          setBindTarget(null);
          setBindPaneUnavailable(false);
        }}
        onBindCurrent={(target) => {
          setBindPaneUnavailable(false);
          void startBindCurrentHandshake(target);
        }}
        onBindFixedId={(target, convId, convTitle) =>
          handleSwitchWindowMode(target, 'bound', convId, convTitle || '')
        }
        onSwitchEphemeral={(target) => handleSwitchWindowMode(target, 'ephemeral')}
      />

      {/* Control Human Channel Dialog */}
      <SlackChannelDialog
        subscription={humanChannelSub}
        providers={state.channelProviders || []}
        accounts={state.config.channelAccounts || []}
        accountAvatars={state.channelAccountAvatars || {}}
        appFactory={state.channelAppFactory?.slack || null}
        channelScopeGaps={state.channelScopeGaps || {}}
        initialOAuthStatus={state.channelOAuthStatus || null}
        channelCursors={state.channelCursors || []}
        channelRuntimeStatus={state.channelRuntimeStatus || {}}
        channelPollIntervalSec={state.config.channelPollIntervalSec || 3}
        focus={humanChannelFocus}
        callUiTool={callUiTool}
        onStateUpdated={applyNextState}
        onOpenExternalUrl={openExternalUrl}
        onClose={() => {
          setHumanChannelSubId('');
          setHumanChannelFocus('');
        }}
        onSaved={(summary) => toast({ title: '渠道配置已更新', description: summary })}
      />

      {/* Factory v3 Init Wizard Dialog */}
      {factoryInitRepo && (
        <FactoryInitDialog
          repo={factoryInitRepo}
          initialLocalPath={workspaceLocalPathForRepo(factoryInitRepo)}
          hasExistingSubs={(state?.config.subscriptions || []).some(
            (s) => s.repo === factoryInitRepo
          )}
          callUiTool={callUiTool}
          onClose={() => setFactoryInitRepo('')}
          onSuccess={(nextState, summary) => {
            if (nextState) applyNextState(nextState);
            setFactoryInitRepo('');
            toast({ title: 'Factory v3 初始化完成', description: summary });
          }}
        />
      )}

      {/* Activity & Runtime Sheet */}
      <ActivitySheet
        open={activitySheetOpen}
        onOpenChange={setActivitySheetOpen}
        repo={activeRepo}
        channelInboxItems={activeInboxItems}
        occupancies={activeOccupancies}
        dispatchLogs={activeDispatchLogs}
        onReleaseSlot={(args) => void handleReleaseSlot(args)}
        onRetryChannelInbox={(args) => void handleRetryChannelInbox(args)}
        onDismissChannelInbox={(id) => void handleDismissChannelInbox(id)}
        onBindSubscription={openBindForSubscription}
      />

      {/* Team Management Sheet */}
      <TeamSheet
        open={teamSheetOpen}
        onOpenChange={setTeamSheetOpen}
        subscriptions={activeSubs}
        bindingWait={bindingWait}
        thisWindow={thisWindow}
        thisWindowHasRole={thisWindowHasRole}
        conversationTitles={state.conversationTitles || {}}
        channelCursors={state.channelCursors || []}
        channelRuntimeStatus={state.channelRuntimeStatus || {}}
        channelAccounts={state.config.channelAccounts || []}
        channelAccountAvatars={state.channelAccountAvatars || {}}
        onBindThisWindow={(to) =>
          thisWindow.convId
            ? handleSwitchWindowMode(to, 'bound', thisWindow.convId).catch(() => {})
            : startBindCurrentHandshake(to)
        }
        onOpenBindDialog={(target) => {
          setBindPaneUnavailable(false);
          setBindTarget(target);
        }}
        onOpenRoleDetail={(sub) => {
          setNewRoleDraft(null);
          setDetailSubId(sub.id);
          setDetailTab('overview');
        }}
        onOpenHumanChannel={(sub) => openHumanChannel(sub.id)}
        onOpenCreateCustom={openCreateCustomRole}
      />

      {/* Role Detail & Settings Sheet */}
      <RoleDetailSheet
        sub={detailSub}
        repos={repos.map((r) => r.repo)}
        occupancies={activeOccupancies}
        conversationTitles={state.conversationTitles || {}}
        bindingWait={bindingWait}
        thisWindowConvId={thisWindow.convId}
        channelAccounts={state.config.channelAccounts || []}
        channelAccountAvatars={state.channelAccountAvatars || {}}
        repoLabels={detailSub?.repo ? repoLabelsMap[detailSub.repo] || [] : []}
        loadingRepoLabels={loadingRepoLabels}
        onRefreshRepoLabels={
          detailSub?.repo ? () => void loadRepoLabels(detailSub.repo, true) : undefined
        }
        activeTab={detailTab}
        onTabChange={setDetailTab}
        onClose={() => {
          setNewRoleDraft(null);
          setDetailSubId('');
        }}
        onOpenBindDialog={(target) => {
          setBindPaneUnavailable(false);
          setBindTarget(target);
        }}
        onUnbind={handleUnbind}
        onOpenHumanChannel={(sub) => openHumanChannel(sub.id)}
        onSaveSub={handleSaveSub}
        onDeleteSub={handleDeleteSub}
      />

      {/* Task Detail & Manual Dispatch Sheet */}
      <TaskSheet
        task={inspectedTask}
        events={taskEvents}
        taskLogs={taskLogs}
        subscriptions={activeSubs}
        triggerSubId={triggerSubId}
        triggerSlot={triggerSlot}
        dryRunResult={dryRunResult}
        busy={Boolean(busyMsg)}
        errorMsg={taskError}
        dispatchError={dispatchError}
        anchoredThread={inspectedTaskThread}
        onChangeTriggerSubId={(id) => {
          setTriggerSubId(id);
          setDryRunResult(null);
          setDispatchError('');
        }}
        onChangeTriggerSlot={(slot) => {
          setTriggerSlot(slot);
          setDryRunResult(null);
          setDispatchError('');
        }}
        onClose={() => {
          taskReadReqIdRef.current += 1;
          setInspectedTaskKey(null);
          setFallbackTask(null);
          setTaskEvents([]);
          setTaskLogs([]);
          setDryRunResult(null);
          setTaskError('');
          setDispatchError('');
        }}
        onRefreshTask={(t) => void loadTaskDetails(t, true)}
        onOpenExternalUrl={openExternalUrl}
        onOpenSlackThread={(thread) => {
          taskReadReqIdRef.current += 1;
          setInspectedTaskKey(null);
          setFallbackTask(null);
          setTaskEvents([]);
          setTaskLogs([]);
          setDryRunResult(null);
          setTaskError('');
          setDispatchError('');
          setMainTab('messages');
          setRequestedThread({
            subscriptionId: thread.subscription_id,
            channelId: thread.channel_id,
            threadId: thread.thread_id,
          });
        }}
        onTriggerDispatch={handleTriggerDispatch}
        onPostComment={handlePostComment}
        onClearDispatchError={() => setDispatchError('')}
      />
    </div>
  );
}
