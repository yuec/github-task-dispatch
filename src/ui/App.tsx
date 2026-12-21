import * as React from 'react';
import { AlertCircle, RefreshCw, X } from 'lucide-react';
import {
  App as McpExtApp,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostCapabilities,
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
  extractRepoAgentStates,
  extractRepoSyncSummary,
  findWindowAssignments,
  resolveActiveRepo,
  type ThisWindowInfo,
} from '@/lib/status';
import { cn, copyTextToClipboard, parseToolResponse } from '@/lib/utils';
import { ActivitySheet } from '@/components/ActivitySheet';
import { AppHeader } from '@/components/AppHeader';
import { ChannelMessagesView, type ChannelHealthSyncPatch } from '@/components/ChannelMessagesView';
import { ConnectRepoView, type GithubRepoSummary } from '@/components/ConnectRepoView';
import { FactoryInitDialog } from '@/components/FactoryInitDialog';
import { SlackChannelDialog } from '@/components/slack/SlackChannelDialog';
import type { SlackDialogFocus } from '@/components/slack/types';
import { IdentityBar } from '@/components/IdentityBar';
import { ModeSetupView } from '@/components/ModeSetupView';
import { NextStepCard } from '@/components/NextStepCard';
import { RepoSettingsDialog } from '@/components/RepoSettingsDialog';
import { RoleDetailSheet } from '@/components/RoleDetailSheet';
import { SessionGateView } from '@/components/SessionGateView';
import { TaskSheet } from '@/components/TaskSheet';
import { TasksView } from '@/components/TasksView';
import { TeamSheet } from '@/components/TeamSheet';
import { WindowBindDialog } from '@/components/WindowBindDialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { BossDesk } from '@/components/BossDesk';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toaster';

declare const __GTD_VERSION__: string;

function generatePaneNonce(): string {
  return `pane_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function App() {
  const { toast } = useToast();
  const [state, setState] = React.useState<AppState | null>(null);
  const [activeRepo, setActiveRepo] = React.useState<string>('');
  const [errorMsg, setErrorMsg] = React.useState<string>('');
  const [busyOps, setBusyOps] = React.useState<Array<{ id: number; label: string }>>([]);
  const [dispatchToggling, setDispatchToggling] = React.useState<boolean>(false);
  const [checkingHealth, setCheckingHealth] = React.useState<boolean>(false);
  const [retryingConnect, setRetryingConnect] = React.useState<boolean>(false);

  const nextBusyIdRef = React.useRef(1);
  const dispatchTogglingRef = React.useRef(false);
  const busyOpsCountRef = React.useRef(0);
  busyOpsCountRef.current = busyOps.length;
  const stateEpochRef = React.useRef(0);
  const pollInFlightRef = React.useRef(false);
  const consumedInitialFocusRef = React.useRef('');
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
  const [changingRepo, setChangingRepo] = React.useState<boolean>(false);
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
  const [identifyWait, setIdentifyWait] = React.useState<{ startedAt: number; nonce: string } | null>(null);
  const [paneIdentifiedConv, setPaneIdentifiedConv] = React.useState<{
    convId: string;
    identifiedAt: number;
  } | null>(null);
  const [hostContext, setHostContext] = React.useState<McpUiHostContext | undefined>(undefined);
  const [hostCapabilities, setHostCapabilities] = React.useState<McpUiHostCapabilities | undefined>(
    undefined
  );
  const [humanChannelSubId, setHumanChannelSubId] = React.useState<string>('');
  const [humanChannelFocus, setHumanChannelFocus] = React.useState<SlackDialogFocus>('');
  const [factoryInitRepo, setFactoryInitRepo] = React.useState<string>('');

  const openHumanChannel = React.useCallback((subId: string, focus: SlackDialogFocus = '') => {
    setHumanChannelSubId(subId);
    setHumanChannelFocus(focus);
  }, []);

  // Main view tabs & Slack thread navigation
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [officeScene, setOfficeScene] = React.useState(true);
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
  const hostConnectedRef = React.useRef<boolean>(false);
  const stateRef = React.useRef<AppState | null>(null);
  stateRef.current = state;
  const activeRepoRef = React.useRef<string>('');
  activeRepoRef.current = activeRepo;
  const paneNonceRef = React.useRef<string>(generatePaneNonce());
  const paneIdentifiedConvRef = React.useRef<{ convId: string; identifiedAt: number } | null>(null);
  paneIdentifiedConvRef.current = paneIdentifiedConv;
  const verifiedConvIdRef = React.useRef<string>('');
  const applyNextStateRef = React.useRef<
    (
      next: AppState,
      opts?: { allowClearConversationId?: boolean; resetActiveRepo?: boolean; fromPoll?: boolean }
    ) => void
  >(() => {});
  const taskReadReqIdRef = React.useRef(0);
  const inspectedTaskKeyRef = React.useRef<{ repo: string; number: number } | null>(null);
  inspectedTaskKeyRef.current = inspectedTaskKey;
  const paneClaimInFlightRef = React.useRef(false);
  const paneClaimRetryAtRef = React.useRef(0);
  const paneFinalizeRef = React.useRef<{
    eventKey: string;
    success: boolean;
    detail: string;
  } | null>(null);

  const callUiTool = React.useCallback(async (name: string, args: Record<string, any> = {}) => {
    const app = appRef.current;
    if (!app) throw new Error('MCP App bridge not connected');
    const convId = verifiedConvIdRef.current;
    const identifyNonce = paneNonceRef.current;
    const res =
      name === 'ui_get_state'
        ? await app.callServerTool({
            name: 'ui_get_state',
            arguments: {
              ...args,
              ...(convId && !args.conversationId ? { conversationId: convId } : {}),
              ...(identifyNonce && !args.identifyNonce ? { identifyNonce } : {}),
            },
          })
        : name.startsWith('ui_channel_')
          ? await app.callServerTool({
              name: 'ui_channel_action',
              arguments: {
                action: name,
                params: args,
                ...(convId ? { conversationId: convId } : {}),
                ...(identifyNonce ? { identifyNonce } : {}),
              },
            })
          : await app.callServerTool({
              name: 'ui_action',
              arguments: {
                action: name,
                params: args,
                ...(convId ? { conversationId: convId } : {}),
                ...(identifyNonce ? { identifyNonce } : {}),
              },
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
        await copyTextToClipboard(url);
        toast({
          title: '已复制链接',
          description: '未能直接拉起系统浏览器，请在浏览器中粘贴打开',
        });
        return false;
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
    (
      next: AppState,
      {
        allowClearConversationId = false,
        resetActiveRepo = false,
        fromPoll = false,
      }: { allowClearConversationId?: boolean; resetActiveRepo?: boolean; fromPoll?: boolean } = {}
    ) => {
      if (!next) return;
      if (!fromPoll) {
        stateEpochRef.current += 1;
      }
      const paneIdentified =
        next.identifiedSession?.nonce &&
        next.identifiedSession.nonce === paneNonceRef.current &&
        next.identifiedSession.conversationId
          ? {
              convId: next.identifiedSession.conversationId,
              identifiedAt: Number(next.identifiedSession.identifiedAt || Date.now()),
            }
          : null;
      if (paneIdentified) {
        paneIdentifiedConvRef.current = paneIdentified;
        verifiedConvIdRef.current = paneIdentified.convId;
        setPaneIdentifiedConv(paneIdentified);
      }

      const prevSnapshot = stateRef.current;
      const resolvedConvId = allowClearConversationId
        ? next.currentConversationId || ''
        : next.currentConversationId ||
          prevSnapshot?.currentConversationId ||
          paneIdentified?.convId ||
          paneIdentifiedConvRef.current?.convId ||
          '';

      const shouldPreservePrevContext =
        !next.currentConversationId &&
        !allowClearConversationId &&
        Boolean(prevSnapshot?.currentConversationId);

      const mergedNext: AppState = {
        ...next,
        currentConversationId: resolvedConvId,
        workspaceContext:
          shouldPreservePrevContext && !next.workspaceContext
            ? prevSnapshot?.workspaceContext || null
            : next.workspaceContext ?? null,
        sessionRepo:
          shouldPreservePrevContext && !next.sessionRepo
            ? prevSnapshot?.sessionRepo || ''
            : next.sessionRepo || '',
      };

      if (resolvedConvId && !verifiedConvIdRef.current) {
        verifiedConvIdRef.current = resolvedConvId;
      }

      stateRef.current = mergedNext;
      setState(mergedNext);

      const resolvedRepo = resolveActiveRepo(
        mergedNext,
        resetActiveRepo ? '' : activeRepoRef.current
      );
      const effectiveRepo = resolvedRepo;
      activeRepoRef.current = effectiveRepo;
      setActiveRepo(effectiveRepo);

      const focus = mergedNext.initialFocus;
      if (!focus || (!focus.view && !focus.subscriptionId)) {
        consumedInitialFocusRef.current = '';
        return;
      }
      const focusKey = `${focus.repo || ''}|${focus.view || ''}|${focus.subscriptionId || ''}`;
      if (focusKey === consumedInitialFocusRef.current) {
        return;
      }

      let consumed = false;
      if (focus.view === 'logs' || focus.view === 'activity') {
        setActivitySheetOpen(true);
        consumed = true;
      }

      if (focus.subscriptionId) {
        const targetSub = (mergedNext.config.subscriptions || []).find(
          (s) => s.id === focus.subscriptionId
        );
        if (targetSub) {
          setNewRoleDraft(null);
          setDetailSubId(targetSub.id);
          setDetailTab('overview');
          consumed = true;
        }
      }

      if (consumed) {
        consumedInitialFocusRef.current = focusKey;
      }
    },
    []
  );

  applyNextStateRef.current = applyNextState;

  const handleChannelHealthSync = React.useCallback((patch: ChannelHealthSyncPatch) => {
    setState((prev) => {
      if (!prev) return prev;
      let changed = false;
      let nextCursors = prev.channelCursors || [];
      if (patch.channelCursor && patch.channelId) {
        const curList = prev.channelCursors || [];
        const matchIdx = curList.findIndex(
          (c) =>
            c.subscription_id === patch.subscriptionId &&
            c.provider === patch.provider &&
            c.channel_id === patch.channelId
        );
        const cur = matchIdx >= 0 ? curList[matchIdx] : undefined;
        const incoming = patch.channelCursor;
        if (
          !cur ||
          (cur.last_error || '') !== (incoming.last_error || '') ||
          (cur.cursor || '') !== (incoming.cursor || '')
        ) {
          changed = true;
          nextCursors =
            matchIdx >= 0
              ? curList.map((c, i) => (i === matchIdx ? incoming : c))
              : [...curList, incoming];
        }
      }
      let nextRuntime = prev.channelRuntimeStatus || {};
      if (patch.accountRuntime && patch.accountId) {
        const prevRt = nextRuntime[patch.accountId];
        const incRt = patch.accountRuntime;
        if (
          !prevRt ||
          prevRt.status !== incRt.status ||
          (prevRt.lastError || '') !== (incRt.lastError || '') ||
          prevRt.transportMode !== incRt.transportMode
        ) {
          changed = true;
          nextRuntime = { ...nextRuntime, [patch.accountId]: incRt };
        }
      }
      if (!changed) return prev;
      return {
        ...prev,
        channelCursors: nextCursors,
        channelRuntimeStatus: nextRuntime,
      };
    });
  }, []);

  const connectAndLoadInitialState = React.useCallback(async () => {
    const app = appRef.current;
    if (!app) return;
    setErrorMsg('');
    try {
      if (!hostConnectedRef.current) {
        await app.connect();
        hostConnectedRef.current = true;
        const ctx = app.getHostContext();
        setHostContext(ctx);
        applyHostTheme(ctx);
        const caps =
          typeof app.getHostCapabilities === 'function'
            ? app.getHostCapabilities()
            : undefined;
        setHostCapabilities(caps);
      }
      const snapshot = await app.callServerTool({
        name: 'ui_get_state',
        arguments: {
          ...(verifiedConvIdRef.current ? { conversationId: verifiedConvIdRef.current } : {}),
          ...(paneNonceRef.current ? { identifyNonce: paneNonceRef.current } : {}),
        },
      });
      if (snapshot?.isError) {
        const first = snapshot?.content?.[0];
        const msg = first && first.type === 'text' ? first.text : '';
        throw new Error(msg || '读取初始状态失败');
      }
      const parsed = parseToolResponse<AppState>(snapshot);
      if (parsed?.config) {
        applyNextStateRef.current(parsed);
      } else {
        throw new Error('未获取到有效插件状态');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || '连接 MCP App Host 失败');
    }
  }, [applyHostTheme]);

  const handleRetryConnect = React.useCallback(async () => {
    setRetryingConnect(true);
    try {
      await connectAndLoadInitialState();
    } finally {
      setRetryingConnect(false);
    }
  }, [connectAndLoadInitialState]);

  React.useEffect(() => {
    const app = new McpExtApp(
      {
        name: 'GitHub Task Dispatch',
        version: typeof __GTD_VERSION__ !== 'undefined' ? __GTD_VERSION__ : '1.0.0',
      },
      {}
    );
    appRef.current = app;
    hostConnectedRef.current = false;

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

    void connectAndLoadInitialState();
  }, [applyHostTheme, connectAndLoadInitialState]);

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
    let inFlight = false;

    const checkOnce = async () => {
      if (cancelled || inFlight) return;
      if (Date.now() - bindingWait.startedAt >= 45_000) {
        setBindingWait(null);
        toast({
          variant: 'destructive',
          title: '等待绑定超时',
          description: '若对话已回复成功请点右上角同步刷新',
        });
        return;
      }
      inFlight = true;
      try {
        const next = (await callUiTool('ui_get_state')) as AppState | null;
        if (cancelled || !next?.config) return;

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
          let finalState = next;
          if (finalId && !verifiedConvIdRef.current) {
            const nextIdentified = {
              convId: finalId,
              identifiedAt: Number(next.lastBindEvent?.boundAt || Date.now()),
            };
            paneIdentifiedConvRef.current = nextIdentified;
            verifiedConvIdRef.current = finalId;
            setPaneIdentifiedConv(nextIdentified);
            try {
              const fresh = (await callUiTool('ui_get_state', {
                conversationId: finalId,
                identifyNonce: paneNonceRef.current,
              })) as AppState | null;
              if (!cancelled && fresh?.config) {
                finalState = fresh;
              }
            } catch {
              // Fall back to already fetched snapshot
            }
            if (cancelled) return;
          }
          applyNextState(finalState);
          const title = finalState.conversationTitles?.[finalId] || finalId.slice(0, 8);
          setBindingWait(null);
          toast({
            title: '窗口绑定成功',
            description: `${bindingWait.unitLabel} 已绑定到窗口「${title}」`,
          });
          return;
        }

        applyNextState(next);
      } catch {
        // ignore transient poll errors while handshake completes
      } finally {
        inFlight = false;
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
    let inFlight = false;

    const checkIdentifyOnce = async () => {
      if (cancelled || inFlight) return;
      if (Date.now() - identifyWait.startedAt >= 45_000) {
        setIdentifyWait(null);
        toast({
          variant: 'destructive',
          title: '识别本窗口超时',
          description: '请确认当前对话已开启且未中断后重试',
        });
        return;
      }
      inFlight = true;
      try {
        const next = (await callUiTool('ui_get_state', {
          identifyNonce: identifyWait.nonce,
        })) as AppState | null;
        if (cancelled || !next?.config) return;

        const ns = next.identifiedSession;
        const iw = next.identifiedWindow;
        const nonceMatch =
          ns && ns.nonce === identifyWait.nonce && ns.conversationId
            ? ns.conversationId
            : '';
        const legacyMatch =
          !nonceMatch &&
          iw?.conversationId &&
          (!iw.nonce || iw.nonce === identifyWait.nonce) &&
          Number(iw.identifiedAt || 0) >= identifyWait.startedAt
            ? iw.conversationId
            : '';
        const matchedConvId = nonceMatch || legacyMatch;

        if (matchedConvId) {
          let finalState = next;
          try {
            const fresh = (await callUiTool('ui_get_state', {
              conversationId: matchedConvId,
              identifyNonce: identifyWait.nonce,
            })) as AppState | null;
            if (!cancelled && fresh?.config) {
              finalState = fresh;
            }
          } catch {
            // Fall back to already fetched snapshot
          }
          if (cancelled) return;

          const nextIdentified = {
            convId: matchedConvId,
            identifiedAt: Number((nonceMatch ? ns?.identifiedAt : iw?.identifiedAt) || Date.now()),
          };
          paneIdentifiedConvRef.current = nextIdentified;
          verifiedConvIdRef.current = matchedConvId;
          setPaneIdentifiedConv(nextIdentified);
          setChangingRepo(false);
          setIdentifyWait(null);
          applyNextState(finalState, {
            allowClearConversationId: true,
            resetActiveRepo: true,
          });
          const title =
            finalState.conversationTitles?.[matchedConvId] || matchedConvId.slice(0, 8);
          toast({
            title: '已识别本窗口',
            description: `当前对话: ${title}`,
          });
          return;
        }

        applyNextState(next);
      } catch {
        // ignore transient poll errors while identify completes
      } finally {
        inFlight = false;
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
    }
  }, [callUiTool]);

  const repos = state?.config.repos || [];
  const hasRepos = repos.length > 0;
  const canMessageConversation =
    hostCapabilities === undefined ? true : Boolean(hostCapabilities?.message);

  const thisWindow = React.useMemo<ThisWindowInfo>(() => {
    if (state?.currentConversationId) {
      return {
        convId: state.currentConversationId,
        source:
          paneIdentifiedConv?.convId === state.currentConversationId ? 'identified' : 'host',
        identifiedAt:
          paneIdentifiedConv?.convId === state.currentConversationId
            ? paneIdentifiedConv.identifiedAt
            : 0,
      };
    }
    const hc = (hostContext || appRef.current?.getHostContext()) as
      | Record<string, unknown>
      | undefined;
    const rawHc =
      hc?.conversationId ??
      hc?.['com.google.antigravity/conversationId'] ??
      hc?.threadId ??
      hc?.['com.anthropic.claude/conversationId'] ??
      hc?.['openai/conversationId'] ??
      hc?.['openai/threadId'];
    const fromHostCtx = typeof rawHc === 'string' ? rawHc.trim() : '';
    if (fromHostCtx) {
      return { convId: fromHostCtx, source: 'host', identifiedAt: 0 };
    }
    if (paneIdentifiedConv?.convId) {
      return {
        convId: paneIdentifiedConv.convId,
        source: 'identified',
        identifiedAt: paneIdentifiedConv.identifiedAt,
      };
    }
    return { convId: '', source: '', identifiedAt: 0 };
  }, [state?.currentConversationId, paneIdentifiedConv, hostContext]);

  verifiedConvIdRef.current = thisWindow.convId;

  const showConnectView = Boolean(thisWindow.convId) && (!activeRepo || changingRepo);
  const showRepoWorkspace = Boolean(activeRepo) && !changingRepo;
  const isNativeSidebar = state?.hostInfo?.capabilities?.uiSurface === 'native-sidebar';
  const shouldLivePoll = Boolean(state) && showRepoWorkspace && !bindingWait && !identifyWait;

  const claimPendingPaneDispatch = React.useCallback(async () => {
    if (paneClaimInFlightRef.current) return;
    if (Date.now() < paneClaimRetryAtRef.current) return;
    const currentState = stateRef.current;
    const repo = activeRepoRef.current;
    const conversationId = verifiedConvIdRef.current;
    const app = appRef.current;
    if (
      !currentState ||
      !repo ||
      !conversationId ||
      currentState.hostInfo?.capabilities?.dispatchTransport !== 'pull-only' ||
      !currentState.pendingPaneCount ||
      !app ||
      !canMessageConversation
    ) {
      return;
    }

    paneClaimInFlightRef.current = true;
    try {
      const pendingFinalize = paneFinalizeRef.current;
      if (pendingFinalize) {
        const finalized = await callUiTool('ui_complete_pending_dispatch', pendingFinalize);
        if (finalized?.ok || finalized?.status === 'pending_pane') {
          paneFinalizeRef.current = null;
        } else {
          paneClaimRetryAtRef.current = Date.now() + 5000;
          return;
        }
      }

      const claimed = await callUiTool('ui_claim_pending_dispatch', { repo });
      const dispatch = claimed?.dispatches?.[0];
      if (!dispatch?.eventKey || !dispatch.prompt) return;

      let success = false;
      let detail = 'DeepSeek 侧栏已注入当前会话';
      try {
        const sendRes = await app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: String(dispatch.prompt) }],
        });
        success = !sendRes?.isError;
        if (!success) detail = 'DeepSeek 宿主拒绝了侧栏消息';
      } catch (err: any) {
        detail = String(err?.message || err || 'DeepSeek 侧栏消息注入失败').trim();
      }

      const finalize = {
        eventKey: String(dispatch.eventKey),
        success,
        detail,
      };
      paneFinalizeRef.current = finalize;
      try {
        const completed = await callUiTool('ui_complete_pending_dispatch', finalize);
        if (completed?.ok || completed?.status === 'pending_pane') {
          paneFinalizeRef.current = null;
        }
      } catch {
        // Keep the claim for the next heartbeat. The server reclaims stale claims safely.
      }
      if (!success) paneClaimRetryAtRef.current = Date.now() + 5000;
    } catch {
      paneClaimRetryAtRef.current = Date.now() + 5000;
    } finally {
      paneClaimInFlightRef.current = false;
    }
  }, [callUiTool, canMessageConversation]);

  // Keep the pull-only host pane alive independently from the regular board refresh.
  React.useEffect(() => {
    if (!state || state.hostInfo?.capabilities?.dispatchTransport !== 'pull-only') return;
    let cancelled = false;
    const beat = async () => {
      if (cancelled || (typeof document !== 'undefined' && document.hidden)) return;
      try {
        await callUiTool('ui_heartbeat', { repo: activeRepoRef.current || undefined });
      } catch {
        // A transient heartbeat failure must not interrupt the board.
      }
    };
    void beat();
    const interval = setInterval(() => void beat(), 30_000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [state?.hostInfo?.capabilities?.dispatchTransport, callUiTool]);

  // Pull one pending dispatch at a time and inject it into the active DeepSeek conversation.
  React.useEffect(() => {
    if (
      !state ||
      !showRepoWorkspace ||
      state.hostInfo?.capabilities?.dispatchTransport !== 'pull-only' ||
      !thisWindow.convId ||
      !activeRepo
    ) {
      return;
    }
    let cancelled = false;
    const tick = async () => {
      if (cancelled || (typeof document !== 'undefined' && document.hidden)) return;
      await claimPendingPaneDispatch();
    };
    void tick();
    const interval = setInterval(() => void tick(), 2000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [
    Boolean(state),
    state?.hostInfo?.capabilities?.dispatchTransport,
    Boolean(state?.pendingPaneCount),
    showRepoWorkspace,
    activeRepo,
    thisWindow.convId,
    claimPendingPaneDispatch,
  ]);

  // Lightweight 4s workspace polling (pauses when page is hidden, refreshes immediately on visible)
  React.useEffect(() => {
    if (!shouldLivePoll) return;
    let cancelled = false;

    const pollOnce = async () => {
      if (cancelled || pollInFlightRef.current) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (busyOpsCountRef.current > 0 || dispatchTogglingRef.current) return;

      pollInFlightRef.current = true;
      const pollEpoch = stateEpochRef.current;
      try {
        const next = (await callUiTool('ui_get_state')) as AppState | null;
        if (cancelled || pollEpoch !== stateEpochRef.current) return;
        if (next?.config) {
          applyNextState(next, { fromPoll: true });
        }
      } catch {
        // Silently ignore transient background poll errors
      } finally {
        pollInFlightRef.current = false;
      }
    };

    const interval = setInterval(() => {
      void pollOnce();
    }, 4000);

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void pollOnce();
      }
    };

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      cancelled = true;
      clearInterval(interval);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [shouldLivePoll, callUiTool, applyNextState]);

  const prevShowConnectRef = React.useRef<boolean>(false);
  React.useEffect(() => {
    if (!state) return;
    const entering = showConnectView && !prevShowConnectRef.current;
    prevShowConnectRef.current = showConnectView;
    if (showConnectView && (ghReposStatus === 'idle' || (entering && ghReposStatus === 'error'))) {
      void refreshGithubRepos();
    }
  }, [state, showConnectView, ghReposStatus, refreshGithubRepos]);

  const prevActiveRepoRef = React.useRef<string>('');
  React.useEffect(() => {
    const prev = prevActiveRepoRef.current;
    prevActiveRepoRef.current = activeRepo;
    if (prev && prev !== activeRepo) {
      setErrorMsg('');
      setConnectError('');
      setGhReposError('');
      setDetailSubId('');
      setNewRoleDraft(null);
      setHumanChannelSubId('');
      setHumanChannelFocus('');
      setInspectedTaskKey(null);
      setFallbackTask(null);
      setTeamSheetOpen(false);
      setActivitySheetOpen(false);
      setRepoSettingsOpen(false);
      setBindTarget(null);
      setBindPaneUnavailable(false);
      setRequestedThread(null);
      setFactoryInitRepo('');
      setHistoryOpen(false);
    }
  }, [activeRepo]);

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
      ).sort((a, b) =>
        Number(Boolean(b.humanChannel?.channelId)) - Number(Boolean(a.humanChannel?.channelId)) ||
        Number(b.role === 'control') - Number(a.role === 'control')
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
    if (activeChannelSubs.length === 0 && historyOpen) {
      setHistoryOpen(false);
    }
  }, [activeChannelSubs.length, historyOpen]);

  const detailSub = React.useMemo(() => {
    if (newRoleDraft) return newRoleDraft;
    if (!detailSubId) return null;
    return activeSubs.find((s) => s.id === detailSubId) || null;
  }, [newRoleDraft, detailSubId, activeSubs]);

  const humanChannelSub = React.useMemo(() => {
    if (!humanChannelSubId) return null;
    return activeSubs.find((s) => s.id === humanChannelSubId) || null;
  }, [humanChannelSubId, activeSubs]);

  const inspectedTask = React.useMemo(() => {
    if (!inspectedTaskKey || inspectedTaskKey.repo !== activeRepo) return null;
    return (
      activeTasks.find(
        (t) => t.repo === inspectedTaskKey.repo && t.number === inspectedTaskKey.number
      ) || fallbackTask
    );
  }, [inspectedTaskKey, activeRepo, activeTasks, fallbackTask]);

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
        const targetRepo = res?.connectResult?.repo?.repo || res?.state?.sessionRepo || repo;
        if (res?.state) {
          applyNextState(res.state as AppState);
        } else {
          await refreshState();
        }
        activeRepoRef.current = targetRepo;
        setActiveRepo(targetRepo);
        setChangingRepo(false);
        toast({ title: '仓库已接入', description: targetRepo });
      } catch (err: any) {
        const msg = err?.message || '接入仓库失败';
        setConnectError(msg);
        toast({ variant: 'destructive', title: '接入失败', description: msg });
      } finally {
        setConnectingRepo('');
      }
    },
    [callUiTool, applyNextState, refreshState, toast]
  );

  const handleLinkExistingRepo = React.useCallback(
    async (repo: string) => {
      setErrorMsg('');
      setConnectError('');
      setConnectingRepo(repo);
      try {
        const res = await callUiTool('ui_bind_conversation_repo', { repo });
        const targetRepo = res?.sessionRepo || res?.state?.sessionRepo || repo;
        if (res?.state) {
          applyNextState(res.state as AppState);
        } else {
          await refreshState();
        }
        activeRepoRef.current = targetRepo;
        setActiveRepo(targetRepo);
        setChangingRepo(false);
        toast({ title: '已关联到当前对话', description: targetRepo });
      } catch (err: any) {
        const msg = err?.message || '关联仓库失败';
        setConnectError(msg);
        toast({ variant: 'destructive', title: '关联失败', description: msg });
      } finally {
        setConnectingRepo('');
      }
    },
    [callUiTool, applyNextState, refreshState, toast]
  );

  const handleChangeConversationRepo = React.useCallback(() => {
    if (!thisWindow.convId) return;
    setErrorMsg('');
    setConnectError('');
    setDetailSubId('');
    setNewRoleDraft(null);
    setHumanChannelSubId('');
    setHumanChannelFocus('');
    setInspectedTaskKey(null);
    setFallbackTask(null);
    setTeamSheetOpen(false);
    setActivitySheetOpen(false);
    setRepoSettingsOpen(false);
    setBindTarget(null);
    setBindPaneUnavailable(false);
    setRequestedThread(null);
    setFactoryInitRepo('');
    setChangingRepo(true);
  }, [thisWindow.convId]);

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

  const handleToggleDispatch = React.useCallback(
    async (nextVal: boolean) => {
      if (dispatchTogglingRef.current) return;
      dispatchTogglingRef.current = true;
      stateEpochRef.current += 1;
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
          model: target.model || undefined,
          fallbackModels: target.fallbackModels,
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
      const nonce = generatePaneNonce();
      paneNonceRef.current = nonce;
      const identifyText = [
        '[GitHub Task Dispatch Identify] 请识别当前对话窗口。',
        `请立即调用 MCP 工具 \`window_handshake\`（\`action="identify"\`, \`nonce=${JSON.stringify(nonce)}\`）完成当前对话初始化，完成后简短回复已识别即可（不要发评论到 GitHub）。`,
      ].join('\n');
      const sendRes = await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: identifyText }],
      });
      if (!sendRes?.isError) {
        setIdentifyWait({ startedAt: Date.now(), nonce });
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
      if ((thisWindow.source === 'host' || thisWindow.source === 'identified') && thisWindow.convId) {
        await handleSwitchWindowMode(target, 'bound', thisWindow.convId);
        return;
      }

      const app = appRef.current;
      if (app) {
        try {
          const nonce = paneNonceRef.current || generatePaneNonce();
          paneNonceRef.current = nonce;
          const bindParams = [
            '`action="bind"`',
            `\`subscriptionId=${JSON.stringify(target.subscriptionId)}\``,
            ...(target.memberId ? [`\`memberId=${JSON.stringify(target.memberId)}\``] : []),
            ...(target.model ? [`\`model=${JSON.stringify(target.model)}\``] : []),
            ...(target.fallbackModels?.length
              ? [`\`fallbackModels=${JSON.stringify(target.fallbackModels)}\``]
              : []),
            `\`nonce=${JSON.stringify(nonce)}\``,
          ].join(', ');
          const handshakeText = [
            `[GitHub Task Dispatch Bind] 请将当前对话绑定为 ${target.label} 的接收窗口。`,
            `请立即调用 MCP 工具 \`window_handshake\`（${bindParams}）完成绑定，完成后简短回复已绑定即可（不要发评论到 GitHub）。`,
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
                    : st === 'unconfirmed'
                      ? '请检查原对话'
                      : '未触发派发';
          setDispatchError(detail);
          toast({ variant: 'destructive', title, description: detail });
          return false;
        }

        toast({ title: tr?.deliveryId ? tr.detail : '已触发手动派发', description: `#${inspectedTask.number}` });
        return true;
      } catch (err: any) {
        const msg = err?.message || '派发任务失败';
        setDispatchError(msg);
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
        setChangingRepo(false);
        setRepoSettingsOpen(false);
        toast({ title: '已移除仓库接入', description: repo });
      } catch (err: any) {
        const msg = err?.message || '移除仓库失败';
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
            title: dr?.lastDispatchResult?.status === 'unconfirmed' ? '投递结果待确认' : '重试投递失败',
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

  const canStartSidecar =
    state?.hostInfo?.capabilities?.sidecarControl === 'panel-managed' &&
    state.hostInfo.capabilities.sidecarHost === 'managed-child' &&
    !state.sidecar.running && state.sidecar.status !== 'unresponsive';
  const sidecarStarting = canStartSidecar && state.sidecar.status === 'starting';
  const sidecarPaused = canStartSidecar && state.sidecar.status === 'paused';
  const sidecarOptional = canStartSidecar && !state.config.dispatchEnabled;

  const handleCheckHealth = React.useCallback(async () => {
    setCheckingHealth(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_check_health', canStartSidecar ? { startSidecar: true } : {});
      if (res?.state) applyNextState(res.state as AppState);
      const sidecarOk = Boolean(res?.sidecar?.running ?? res?.state?.sidecar?.running);
      const authOk = Boolean(res?.auth?.ok ?? res?.state?.auth?.ok);
      if (authOk && showConnectView && ghReposStatus === 'error') void refreshGithubRepos();
      if (sidecarOk && authOk) {
        toast(canStartSidecar ? 'Sidecar 已启动' : '运行状态正常');
      } else if (!sidecarOk) {
        toast({
          variant: 'destructive',
          title: 'Sidecar 仍未运行',
          description: res?.sidecar?.lastError || '自动派发暂不可用',
        });
      } else {
        toast({
          variant: 'destructive',
          title: 'GitHub 连接检查失败',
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
  }, [callUiTool, applyNextState, canStartSidecar, showConnectView, ghReposStatus, refreshGithubRepos, toast]);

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

  const openRoleDetail = (sub: SubscriptionConfig) => {
    setNewRoleDraft(null);
    setDetailSubId(sub.id);
    setDetailTab('overview');
  };
  const openBindDialog = (target: BindWindowTarget) => {
    setBindPaneUnavailable(false);
    setBindTarget(target);
  };
  const officeActions = {
    scene: officeScene,
    onToggleScene: () => setOfficeScene(value => !value),
    onOpenRoleDetail: openRoleDetail,
    onOpenBindDialog: openBindDialog,
  };

  // Activity alert badge count (only actionable channel inbox issues, not normal occupancies)
  const alertCount = activeInboxItems.filter(
    (item) => ['failed', 'waiting_target', 'blocked_hop_limit', 'unconfirmed'].includes(item.status)
  ).length;
  const setupProgress = computeSetupProgress(
    activeSubs,
    Boolean(state?.config.dispatchEnabled),
    bindingWait
  );
  function healthMessage() {
    if (!state) return '';
    if (sidecarStarting) return '正在启动 Sidecar…';
    if (sidecarPaused) return 'Sidecar 已手动停止，自动恢复已暂停';
    if (sidecarOptional) return 'Sidecar 未运行，仍可手动操作';
    if (state.sidecar.status === 'unresponsive') return 'Sidecar 进程仍在，暂未收到心跳';
    if (!state.sidecar.running) {
      return state.sidecar.status === 'retrying'
        ? 'Sidecar 暂未就绪，将自动重试'
        : 'Sidecar 未运行，自动派发暂不可用';
    }
    return state.auth.ok ? '' : state.auth.error || 'GitHub CLI 登录状态待检查';
  }
  const healthIssue = healthMessage();

  // Initial loading / error screen
  if (!state) {
    return (
      <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3">
          <div className="text-[13px] font-semibold">GitHub Task Dispatch</div>
        </div>
        <div className="space-y-3 p-4">
          {errorMsg ? (
            <EmptyState
              icon={<AlertCircle className="h-7 w-7 text-destructive" />}
              title="连接失败"
              description={errorMsg}
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={retryingConnect}
                  onClick={() => void handleRetryConnect()}
                >
                  <RefreshCw className={cn('h-3.5 w-3.5', retryingConnect && 'animate-spin')} />
                  <span>{retryingConnect ? '重连中...' : '重试连接'}</span>
                </Button>
              }
            />
          ) : (
            <>
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-24 w-full" />
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
      <AppHeader
        state={state}
        activeRepo={showRepoWorkspace ? activeRepo : ''}
        activeSubs={activeSubs}
        busyMsg={busyMsg}
        dispatchToggling={dispatchToggling}
        highlightDispatch={
          showRepoWorkspace && activeSubs.length > 0 && setupProgress.nextAction?.kind === 'enable_dispatch'
        }
        alertCount={alertCount}
        onOpenRepoSettings={() => setRepoSettingsOpen(true)}
        onChangeRepo={thisWindow.convId ? () => handleChangeConversationRepo() : undefined}
        onToggleDispatch={handleToggleDispatch}
        onSyncNow={handleSyncNow}
        onOpenActivity={() => setActivitySheetOpen(true)}
      />

      {showRepoWorkspace && activeSubs.length > 0 && (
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
          onOpenRoleDetail={openRoleDetail}
          onOpenHumanChannel={(sub) => openHumanChannel(sub.id)}
          onOpenTeam={() => setTeamSheetOpen(true)}
        />
      )}

      {healthIssue && (
        <Alert
          variant={sidecarOptional || sidecarStarting || sidecarPaused ? 'default' : 'destructive'}
          className="shrink-0 items-center gap-1.5 rounded-none border-x-0 border-t-0 py-1.5"
        >
          {sidecarStarting ? <RefreshCw className="animate-spin" /> : <AlertCircle />}
          <span className="min-w-0 flex-1 text-[11px] leading-snug [overflow-wrap:anywhere]" title={healthIssue}>
            {healthIssue}
          </span>
          {!sidecarStarting && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={checkingHealth}
              onClick={() => void handleCheckHealth()}
              className="shrink-0"
            >
              <RefreshCw className={`h-3 w-3 ${checkingHealth ? 'animate-spin' : ''}`} />
              <span>{checkingHealth ? '检查中...' : canStartSidecar ? '启动 Sidecar' : '重新检查'}</span>
            </Button>
          )}
        </Alert>
      )}

      {errorMsg && showRepoWorkspace && (
        <div className="flex shrink-0 items-start justify-between gap-2 border-b border-destructive/20 bg-destructive/10 px-3 py-1.5 text-[11px] text-destructive">
          <div className="flex min-w-0 flex-1 items-start gap-1.5">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words leading-snug" title={errorMsg}>
              {errorMsg}
            </span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={() => setErrorMsg('')}
            aria-label="关闭错误提示"
            className="shrink-0 text-destructive/80 hover:bg-destructive/15 hover:text-destructive"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}

      {showRepoWorkspace && state.factoryConfigDrift?.[activeRepo]?.hasUpdate && (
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

      {showRepoWorkspace && activeSubs.length > 0 && (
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
          onOpenBindDialog={openBindDialog}
        />
      )}

      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {!showRepoWorkspace && !thisWindow.convId && !isNativeSidebar ? (
          <SessionGateView
            mode={canMessageConversation ? 'needs_identify' : 'global_isolated'}
            identifying={Boolean(identifyWait)}
            errorMsg={errorMsg}
            onIdentify={() => void startIdentifyWindow()}
            onCancelIdentify={() => setIdentifyWait(null)}
          />
        ) : showConnectView ? (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto w-full max-w-lg p-3">
                <ConnectRepoView
                  repos={repos}
                  workspaceContext={state.workspaceContext}
                  ghRepos={ghRepos}
                  ghReposLoading={ghReposLoading}
                  connectingRepo={connectingRepo}
                  errorMsg={connectError || ghReposError || errorMsg}
                  onRefreshGithubRepos={refreshGithubRepos}
                  onConnectRepo={handleConnectRepo}
                  onLinkExistingRepo={(repo) => void handleLinkExistingRepo(repo)}
                  sessionIsolated
                  isFirstRun={!hasRepos}
                />
              </div>
            </div>
            <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-muted/25 px-3 py-2 text-[11px]">
              <span className="min-w-0 truncate text-muted-foreground">
                当前对话: {state.conversationTitles?.[thisWindow.convId] || thisWindow.convId.slice(0, 8)}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                {changingRepo && activeRepo && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setErrorMsg('');
                      setConnectError('');
                      setGhReposError('');
                      setChangingRepo(false);
                    }}
                    className="shrink-0"
                  >
                    返回 {activeRepo}
                  </Button>
                )}
                {identifyWait ? (
                  <>
                    <Button type="button" size="xs" variant="ghost" disabled className="shrink-0">
                      识别中...
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => setIdentifyWait(null)}
                      className="shrink-0"
                    >
                      取消
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => void startIdentifyWindow()}
                    className="shrink-0"
                  >
                    重新识别
                  </Button>
                )}
              </div>
            </footer>
          </>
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
        ) : (
          <>
            <div
              className={historyOpen ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}
              hidden={historyOpen}
            >
              {activeChannelSubs.length > 0 && (
                <BossDesk
                  subscription={activeChannelSubs[0]}
                  preview={state.channelPreview}
                  inbox={activeInboxItems}
                  onOpen={() => activeChannelSubs[0].humanChannel?.channelId
                    ? setHistoryOpen(true)
                    : openHumanChannel(activeChannelSubs[0].id, 'channel')}
                />
              )}
              <div data-board-scroll="" className="min-h-0 flex-1 overflow-y-auto">
                <TasksView
                  officeActions={officeActions}
                  onOpenMessages={activeChannelSubs.length ? () => setHistoryOpen(true) : undefined}
                  onOpenActivity={() => setActivitySheetOpen(true)}
                  key={activeRepo}
                  repo={activeRepo}
                  tasks={activeTasks}
                  subscriptions={activeSubs}
                  occupancies={activeOccupancies}
                  dispatchLogs={activeDispatchLogs}
                  inboxItems={activeInboxItems}
                  syncStates={state.syncStates}
                  sidecar={state.sidecar}
                  channelCursors={state.channelCursors}
                  channelRuntimeStatus={state.channelRuntimeStatus}
                  channelAccountAvatars={state.channelAccountAvatars || {}}
                  agentStates={extractRepoAgentStates(state, activeRepo)}
                  syncSummary={extractRepoSyncSummary(state, activeRepo)}
                  taskSheetOpen={Boolean(inspectedTask)}
                  onInspectTask={(t) => void loadTaskDetails(t, false)}
                  onOpenTaskByNumber={openTaskByRepoAndNumber}
                  onOpenExternalUrl={openExternalUrl}
                  onReleaseSlot={(args) => void handleReleaseSlot(args)}
                  onSyncNow={() => void handleSyncNow()}
                />
              </div>
            </div>
            {historyOpen && activeChannelSubs.length > 0 && (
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
                active
                onBack={() => setHistoryOpen(false)}
                onOpenExternalUrl={openExternalUrl}
                requestedThread={requestedThread}
                onConsumeRequestedThread={() => setRequestedThread(null)}
                callUiTool={callUiTool}
                onOpenTask={openTaskByRepoAndNumber}
                onOpenChannelSettings={openHumanChannel}
                onOpenActivity={() => setActivitySheetOpen(true)}
                onBindSubscription={openBindForSubscription}
                onStateUpdated={applyNextState}
                onChannelHealthSync={handleChannelHealthSync}
              />
            )}
          </>
        )}
      </main>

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
        onOpenExternalUrl={openExternalUrl}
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
        allSubscriptions={state.config.subscriptions || []}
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
        onOpenBindDialog={openBindDialog}
        onOpenRoleDetail={openRoleDetail}
        onOpenHumanChannel={(sub) => openHumanChannel(sub.id)}
        onOpenCreateCustom={openCreateCustomRole}
      />

      {/* Role Detail & Settings Sheet */}
      <RoleDetailSheet
        sub={detailSub}
        repos={activeRepo ? [activeRepo] : []}
        occupancies={activeOccupancies}
        conversationTitles={state.conversationTitles || {}}
        bindingWait={bindingWait}
        hostInfo={state.hostInfo}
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
        onOpenBindDialog={openBindDialog}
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
          setHistoryOpen(true);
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
