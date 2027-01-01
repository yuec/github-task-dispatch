import * as React from 'react';
import { AlertCircle, RefreshCw, X } from 'lucide-react';
import type { AppState, BindWindowTarget } from '@/types';
import {
  buildBossTodos,
  getBossTodoStatusLabel,
  type BossTodoItem,
} from '@/lib/boss-todos';
import {
  buildMemberBindTarget,
  buildRoleBindTarget,
  canReplyInControlChannel,
  computeSetupProgress,
  extractRepoAgentStates,
  extractRepoSyncSummary,
  resolveControlAuthSubscription,
} from '@/lib/status';
import { buildUnbindContextFromState } from '@/lib/per-role-bind-guard';
import { cn } from '@/lib/utils';
import { ActivitySheet } from '@/components/ActivitySheet';
import { AppHeader } from '@/components/AppHeader';
import { BossInboxSheet } from '@/components/BossInboxSheet';
import { BusinessFlowSheet } from '@/components/BusinessFlowSheet';
import {
  ChannelThreadSheet,
  useChannelAttachments,
  type ChannelThreadTaskContext,
} from '@/components/ChannelMessageShared';
import { ChannelMessagesView } from '@/components/ChannelMessagesView';
import { ConnectRepoFooter, ConnectRepoView } from '@/components/ConnectRepoView';
import { ControlStatusBanner } from '@/components/ControlStatusBanner';
import { DisconnectNoticeBanner, type DisconnectNoticeState } from '@/components/DisconnectNoticeBanner';
import { FactoryInitDialog } from '@/components/FactoryInitDialog';
import { HostIdentityGuideCard } from '@/components/HostIdentityGuideCard';
import type { SlackDialogFocus } from '@/components/slack/types';
import { NextStepCard } from '@/components/NextStepCard';
import { SettingsDialog } from '@/components/settings/SettingsDialog';
import type { OpenSettingsOptions, SettingsTabId } from '@/components/settings/types';
import { RoleDetailSheet } from '@/components/RoleDetailSheet';
import { SessionGateView } from '@/components/SessionGateView';
import { TaskSheet } from '@/components/TaskSheet';
import { TasksView } from '@/components/TasksView';
import { TeamSheet } from '@/components/TeamSheet';
import { ThinClientScopePlaceholder } from '@/components/ThinClientScopePlaceholder';
import { WindowBindDialog } from '@/components/WindowBindDialog';
import { Alert } from '@/components/ui/alert';
import { BossDesk } from '@/components/BossDesk';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toaster';
import { useMcpSession } from '@/hooks/useMcpSession';
import { useWorkspacePolling } from '@/hooks/useWorkspacePolling';
import { useWindowHandshake } from '@/hooks/useWindowHandshake';
import { useRepoOperations } from '@/hooks/useRepoOperations';
import { useRoleManager } from '@/hooks/useRoleManager';
import { useTaskInspector } from '@/hooks/useTaskInspector';
import { useThinClientDisconnect } from '@/hooks/useThinClientDisconnect';
import {
  deriveScopedWorkspaceSlice,
  hasMatchingWorkspaceScope,
  isRemoteCenterFenced,
  resolveEntryScopeKey,
  resolveFactoryInitTarget,
  shouldEnableLivePolling,
  shouldHideOfflineBannerActions,
} from '@/lib/scope';

export function App() {
  const { toast } = useToast();

  // Sheet, dialog & main view layout state
  const [teamSheetOpen, setTeamSheetOpen] = React.useState<boolean>(false);
  const [activitySheetOpen, setActivitySheetOpen] = React.useState<boolean>(false);
  const [businessFlowOpen, setBusinessFlowOpen] = React.useState<boolean>(false);
  const [settingsState, setSettingsState] = React.useState<{
    open: boolean;
    tab: SettingsTabId;
    focus: SlackDialogFocus;
    channelSubId: string;
    focusEpoch: number;
  }>({
    open: false,
    tab: 'repo',
    focus: '',
    channelSubId: '',
    focusEpoch: 0,
  });
  const [factoryInitRepo, setFactoryInitRepo] = React.useState<string>('');
  const [identityGuideDismissed, setIdentityGuideDismissed] = React.useState<boolean>(false);
  const [disconnectNotice, setDisconnectNotice] = React.useState<DisconnectNoticeState | null>(null);
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [bossInboxOpen, setBossInboxOpen] = React.useState(false);
  const [activeBossTodoId, setActiveBossTodoId] = React.useState<string | null>(null);
  const [bossThreadTarget, setBossThreadTarget] = React.useState<{
    todoId: string;
    subscriptionId: string;
    channelId: string;
    channelName: string;
    threadId: string;
    fallbackContext: Omit<ChannelThreadTaskContext, 'onOpenTask'>;
  } | null>(null);
  const [requestedThread, setRequestedThread] = React.useState<{
    subscriptionId: string;
    channelId: string;
    threadId: string;
  } | null>(null);

  const hasActiveRepoRef = React.useRef<boolean>(false);
  const openSettings = React.useCallback((opts: OpenSettingsOptions = {}) => {
    const hasRepo = hasActiveRepoRef.current;
    const requestedTab = opts.tab;
    const resolvedTab: SettingsTabId =
      requestedTab === 'repo' && !hasRepo
        ? 'session'
        : requestedTab || (hasRepo ? 'repo' : 'session');
    setSettingsState((prev) => ({
      open: true,
      tab: resolvedTab,
      focus: opts.focus ?? '',
      channelSubId: opts.channelSubId ?? '',
      focusEpoch: prev.focusEpoch + 1,
    }));
  }, []);

  const closeSettings = React.useCallback(() => {
    setSettingsState((prev) => ({
      open: false,
      tab: 'repo',
      focus: '',
      channelSubId: '',
      focusEpoch: prev.focusEpoch,
    }));
  }, []);

  const openRoleDetailByIdRef = React.useRef<(subId: string) => void>(() => {});
  const onInitialFocus = React.useCallback(
    (focus: NonNullable<AppState['initialFocus']>, mergedNext: AppState) => {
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
          openRoleDetailByIdRef.current(targetSub.id);
          consumed = true;
        }
      }
      return consumed;
    },
    []
  );

  const session = useMcpSession({ onInitialFocus, toast });
  const {
    state, activeScopeKey, setActiveScopeKey, activeScopeKeyRef, activeRepo, setActiveRepo,
    activeRepoRef, errorMsg, setErrorMsg, busyMsg, beginBusy, endBusy, retryingConnect,
    handleRetryConnect, repos, hasRepos, canMessageConversation, thisWindow, isNativeSidebar,
    appRef, stateRef, paneNonceRef, paneIdentifiedConvRef, setPaneIdentifiedConv,
    verifiedConvIdRef, stateEpochRef, writeLockEpochRef, dispatchTogglingRef, busyOpsCountRef, pollInFlightRef,
    connectInFlightRef, callUiTool, openExternalUrl, applyNextState, refreshState,
    handleChannelHealthSync, workspaceLocalPathForRepo,
  } = session;

  // Derived active-repo slices (scoped by activeScopeKey)
  const {
    activeRepoConfig, effectiveScopeKey, activeSubs, activeTasks, activeOccupancies,
    activeDispatchLogs, activeIdentityMismatches, activeFactoryDrift, activePendingRebinds,
    activeWorkspaceLocalPath,
  } = React.useMemo(
    () => deriveScopedWorkspaceSlice(state, activeScopeKey, activeRepo),
    [state, activeScopeKey, activeRepo]
  );

  const activeInboxItems = React.useMemo(() => {
    const subIds = new Set(activeSubs.map((s) => s.id));
    return (state?.channelInboxSummary?.items || []).filter((item) =>
      subIds.has(item.subscription_id)
    );
  }, [state, activeSubs]);

  const activeChannelSubs = React.useMemo(
    () =>
      activeSubs
        .filter((s) =>
          Boolean(s.humanChannel?.enabled && s.humanChannel?.provider && s.humanChannel?.accountId)
        )
        .sort(
          (a, b) =>
            Number(Boolean(b.humanChannel?.channelId)) -
              Number(Boolean(a.humanChannel?.channelId)) ||
            Number(b.role === 'control') - Number(a.role === 'control')
        ),
    [activeSubs]
  );

  const activeReadyChannelSubs = React.useMemo(
    () => activeChannelSubs.filter((s) => Boolean(s.humanChannel?.channelId)),
    [activeChannelSubs]
  );

  const activeControlSub = React.useMemo(() => resolveControlAuthSubscription(activeSubs), [activeSubs]);
  const activeControlSubId = activeControlSub?.id || '';

  const activeAgentStates = React.useMemo(
    () => (state ? extractRepoAgentStates(state, effectiveScopeKey || activeRepo) : undefined),
    [state, effectiveScopeKey, activeRepo]
  );
  const activeEphemeral = React.useMemo(() => {
    const inScope = (x: { scopeKey?: string; repo?: string }) => (effectiveScopeKey && x.scopeKey ? x.scopeKey === effectiveScopeKey : x.repo === activeRepo);
    return { specialists: (state?.ephemeralSpecialists || []).filter(inScope), receipts: (state?.ephemeralReceipts || []).filter(inScope) };
  }, [state?.ephemeralSpecialists, state?.ephemeralReceipts, effectiveScopeKey, activeRepo]);

  const bossTodos = React.useMemo(
    () =>
      activeRepo
        ? buildBossTodos({
            repo: activeRepo,
            scopeKey: effectiveScopeKey,
            tasks: activeTasks,
            subscriptions: activeSubs,
            agentStates: activeAgentStates,
            taskChannelThreads: state?.taskChannelThreads || [],
            pendingQuickReplyThreads: state?.pendingQuickReplyThreads || [],
            identityMismatches: activeIdentityMismatches,
            channelInboxItems: activeInboxItems,
          })
        : [],
    [activeRepo, effectiveScopeKey, activeTasks, activeSubs, activeAgentStates, state?.taskChannelThreads, state?.pendingQuickReplyThreads, activeIdentityMismatches, activeInboxItems]
  );

  const navigableBossTodos = React.useMemo(
    () =>
      bossTodos.filter(
        (t) =>
          Boolean(t.thread?.subscriptionId && t.thread?.channelId && t.thread?.threadId) ||
          (t.category !== 'delivery' && Boolean(t.number))
      ),
    [bossTodos]
  );

  const bossAttachments = useChannelAttachments({
    defaultSubscriptionId: bossThreadTarget?.subscriptionId || activeChannelSubs[0]?.id || '',
    callUiTool,
    toast,
  });

  const roleMgr = useRoleManager({
    state,
    stateRef, stateEpochRef, writeLockEpochRef,
    activeScopeKey: effectiveScopeKey,
    activeRepo,
    activeSubs,
    setErrorMsg,
    beginBusy,
    endBusy,
    callUiTool,
    applyNextState,
    toast,
  });
  openRoleDetailByIdRef.current = roleMgr.openRoleDetailById;

  const taskInspector = useTaskInspector({
    state,
    activeScopeKey: effectiveScopeKey,
    activeRepo,
    activeTasks,
    activeSubs,
    activeReadyChannelSubs,
    setErrorMsg,
    beginBusy,
    endBusy,
    callUiTool,
    applyNextState,
    toast,
  });

  const resetForRepoChangeRef = React.useRef<() => void>(() => {});

  const repoOps = useRepoOperations({
    state, stateRef, writeLockEpochRef,
    activeScopeKey: effectiveScopeKey,
    activeScopeKeyRef,
    activeRepo,
    activeRepoRef,
    stateEpochRef,
    dispatchTogglingRef,
    thisWindowConvId: thisWindow.convId,
    setActiveScopeKey,
    setActiveRepo,
    setErrorMsg,
    onResetTransientOnRepoSwitch: () => resetForRepoChangeRef.current(),
    beginBusy,
    endBusy,
    callUiTool,
    applyNextState,
    refreshState,
    toast,
  });

  const handshake = useWindowHandshake({
    state,
    stateRef, writeLockEpochRef,
    activeScopeKey: effectiveScopeKey,
    activeRepo,
    thisWindow,
    appRef,
    paneNonceRef,
    paneIdentifiedConvRef,
    verifiedConvIdRef,
    setPaneIdentifiedConv,
    setErrorMsg,
    setChangingRepo: repoOps.setChangingRepo,
    onOpenRoleDetailById: roleMgr.openRoleDetailById,
    onCloseActivitySheet: () => setActivitySheetOpen(false),
    beginBusy,
    endBusy,
    callUiTool,
    applyNextState,
    toast,
  });

  resetForRepoChangeRef.current = () => {
    roleMgr.closeRoleDetail();
    closeSettings();
    taskInspector.resetTaskSelection();
    setTeamSheetOpen(false);
    setActivitySheetOpen(false);
    setBusinessFlowOpen(false);
    setBossInboxOpen(false);
    setActiveBossTodoId(null);
    setBossThreadTarget(null);
    handshake.setBindTarget(null);
    handshake.setBindPaneUnavailable(false);
    handshake.setBindingWait(null);
    setRequestedThread(null);
    setFactoryInitRepo('');
  };

  const showRepoWorkspace = Boolean(activeRepo) && !repoOps.changingRepo;
  hasActiveRepoRef.current = showRepoWorkspace && Boolean(activeRepoConfig);
  const shouldLivePoll = shouldEnableLivePolling({
    state, showRepoWorkspace, hasWindowConvId: Boolean(thisWindow.convId), isNativeSidebar,
    canMessageConversation, pendingIdentifyNonce: Boolean(handshake.pendingIdentifyNonce),
    identifyWait: Boolean(handshake.identifyWait), bindingWait: Boolean(handshake.bindingWait),
  });

  useWorkspacePolling({
    state,
    activeScopeKey: effectiveScopeKey,
    activeRepo,
    showRepoWorkspace,
    shouldLivePoll,
    thisWindowConvId: thisWindow.convId,
    canMessageConversation,
    appRef,
    stateRef,
    activeScopeKeyRef,
    activeRepoRef,
    verifiedConvIdRef,
    stateEpochRef,
    pollInFlightRef, connectInFlightRef,
    busyOpsCountRef,
    dispatchTogglingRef,
    callUiTool,
    applyNextState,
  });

  const prevActiveScopeRef = React.useRef<string>('');
  const activeScopeGuard = effectiveScopeKey || activeRepo;
  React.useEffect(() => {
    const prev = prevActiveScopeRef.current;
    prevActiveScopeRef.current = activeScopeGuard;
    if (prev && prev !== activeScopeGuard) {
      setErrorMsg('');
      repoOps.setConnectError('');
      repoOps.setGhReposError('');
      resetForRepoChangeRef.current();
      closeSettings();
      setHistoryOpen(false);
    }
  }, [activeScopeGuard]);

  React.useEffect(() => {
    if (activeChannelSubs.length === 0 && historyOpen) {
      setHistoryOpen(false);
    }
  }, [activeChannelSubs.length, historyOpen]);

  const handleDisconnectNotice = React.useCallback((notice: DisconnectNoticeState | null) => {
    setDisconnectNotice(notice);
    if (notice) closeSettings();
  }, [closeSettings]);

  const thinClientDisconnect = useThinClientDisconnect({ stateRef, callUiTool, onStateUpdated: applyNextState, onDisconnectNotice: handleDisconnectNotice, toast });

  React.useEffect(() => {
    if (state?.controlMode === 'thin-client' && state?.connectionState === 'online') {
      setDisconnectNotice((prev) => (prev && prev.clearOnThinClientOnline === false ? prev : null));
    }
  }, [state?.controlMode, state?.connectionState]);

  React.useEffect(() => {
    if (!bossThreadTarget) return;
    const valid = activeChannelSubs.some(
      (s) =>
        s.id === bossThreadTarget.subscriptionId &&
        s.humanChannel?.channelId === bossThreadTarget.channelId
    );
    if (!valid) {
      setBossThreadTarget(null);
      if (!taskInspector.inspectedTask) {
        setActiveBossTodoId(null);
      }
    }
  }, [bossThreadTarget, activeChannelSubs, taskInspector.inspectedTask]);

  const openBossChannel = React.useCallback(() => {
    const primarySub = activeChannelSubs[0];
    if (!primarySub) return;
    setBossInboxOpen(false);
    if (primarySub.humanChannel?.channelId) {
      setHistoryOpen(true);
    } else {
      openSettings({ tab: 'accounts', channelSubId: primarySub.id, focus: 'channel' });
    }
  }, [activeChannelSubs, openSettings]);

  const openBossTodo = React.useCallback(
    (todo: BossTodoItem) => {
      setBossInboxOpen(false);
      if (todo.thread?.subscriptionId && todo.thread?.channelId && todo.thread?.threadId) {
        taskInspector.closeTaskSheet();
        setActiveBossTodoId(todo.id);
        setBossThreadTarget({
          todoId: todo.id,
          subscriptionId: todo.thread.subscriptionId,
          channelId: todo.thread.channelId,
          channelName: todo.thread.channelName || todo.thread.channelId,
          threadId: todo.thread.threadId,
          fallbackContext: {
            repo: todo.repo,
            number: todo.number,
            kind: todo.kind,
            title: todo.title,
            category: todo.category,
            stage: todo.sourceKinds.includes('human-gate')
              ? 'stage:human-gate'
              : todo.sourceKinds.includes('blocked')
                ? 'stage:blocked'
                : undefined,
            statusLabel: getBossTodoStatusLabel(todo),
            waitingSinceMs: todo.waitingSinceMs,
          },
        });
        return;
      }
      if (todo.category === 'delivery') {
        setBossThreadTarget(null);
        taskInspector.closeTaskSheet();
        setActiveBossTodoId(null);
        setActivitySheetOpen(true);
        return;
      }
      if (todo.number) {
        setBossThreadTarget(null);
        setActiveBossTodoId(todo.id);
        taskInspector.openTaskByRepoAndNumber(todo.repo, todo.number);
        return;
      }
      setBossThreadTarget(null);
      taskInspector.closeTaskSheet();
      setActiveBossTodoId(null);
      setActivitySheetOpen(true);
    },
    [taskInspector]
  );

  const handleBackToBossInbox = React.useCallback(() => {
    setBossThreadTarget(null);
    taskInspector.closeTaskSheet();
    setActiveBossTodoId(null);
    setBossInboxOpen(true);
  }, [taskInspector]);

  const bossTodoNav = React.useMemo(
    () => activeBossTodoId ? { todos: navigableBossTodos, currentTodoId: activeBossTodoId, onBackToList: handleBackToBossInbox, onSelectTodo: openBossTodo } : null,
    [activeBossTodoId, navigableBossTodos, handleBackToBossInbox, openBossTodo]
  );

  const isThinClient = state?.controlMode === 'thin-client';
  const centerNodeId = state?.centerNodeId || state?.controlNodeId || '';
  const unbindContext = buildUnbindContextFromState(state);
  const isReadonlyOffline = Boolean(state?.readonlySnapshot || state?.connectionState === 'control_offline');
  const isUiReadonly = isReadonlyOffline || isRemoteCenterFenced(state);
  const controlOnline = state?.connectionState !== 'control_offline' && !state?.readonlySnapshot && state?.controlOnline !== false;
  const officeActions = {
    thisWindow,
    localNodeId: state?.localNodeId || '',
    localHostId: state?.hostInfo?.id || '',
    centerNodeId,
    centerHostId: state?.centerHostId || '',
    controlOnline,
    isThinClient,
    readonly: isUiReadonly,
    unbindContext,
    conversationTitles: state?.conversationTitles || {},
    pendingRebinds: activePendingRebinds,
    identifying: Boolean(handshake.identifyWait),
    onOpenTeam: () => setTeamSheetOpen(true),
    onIdentify: () => { if (!isUiReadonly) void handshake.startIdentifyWindow(); },
    onSwitchRole: (from: BindWindowTarget | null, to: BindWindowTarget) => (isUiReadonly ? Promise.resolve() : handshake.handleSwitchThisWindowRole(from, to)),
    onUnbind: (target: BindWindowTarget) => (isUiReadonly ? Promise.resolve() : handshake.handleUnbind(target)),
    onOpenHumanChannel: (sub: (typeof activeSubs)[number]) => openSettings({ tab: 'accounts', channelSubId: sub.id }),
    onOpenRoleDetail: roleMgr.openRoleDetail,
    onOpenBindDialog: (target: BindWindowTarget) => { if (!isUiReadonly) handshake.openBindDialog(target); },
  };

  // Activity alert badge count (only actionable channel inbox issues, not normal occupancies)
  const alertCount = activeInboxItems.filter((item) =>
    ['failed', 'waiting_target', 'blocked_hop_limit', 'unconfirmed'].includes(item.status)
  ).length;
  const setupProgress = computeSetupProgress(activeSubs, Boolean(state?.config.dispatchEnabled), handshake.bindingWait);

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

  const showHostIdentityGuide =
    !hasRepos &&
    !isThinClient &&
    state.controlRuntime?.listening !== true &&
    !isReadonlyOffline &&
    !identityGuideDismissed;
  const hasMatchingScope = hasMatchingWorkspaceScope(state, effectiveScopeKey, activeRepo);
  const hideBannerActions = shouldHideOfflineBannerActions({
    isThinClient, isReadonlyOffline, hasScope: hasMatchingScope, activeSubsCount: activeSubs.length,
    showRepoWorkspace, hasWindowConvId: Boolean(thisWindow.convId), isNativeSidebar, showConnectView: repoOps.showConnectView,
  });
  const clusterDiagnostics = state.networkDiagnostics || state.discoveryDiagnostics || [];

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
      <AppHeader
        state={state}
        activeRepo={showRepoWorkspace ? activeRepo : ''}
        activeSubs={activeSubs}
        busyMsg={busyMsg}
        dispatchToggling={repoOps.dispatchToggling || isUiReadonly}
        highlightDispatch={
          !isUiReadonly &&
          showRepoWorkspace &&
          activeSubs.length > 0 &&
          setupProgress.nextAction?.kind === 'enable_dispatch'
        }
        readonly={isUiReadonly}
        alertCount={alertCount}
        onOpenSettings={() => openSettings()}
        onChangeRepo={thisWindow.convId && !isUiReadonly ? () => repoOps.handleChangeConversationRepo() : undefined}
        onToggleDispatch={repoOps.handleToggleDispatch}
        onSyncNow={repoOps.handleSyncNow}
        onOpenActivity={() => setActivitySheetOpen(true)}
        onOpenBusinessFlow={() => setBusinessFlowOpen(true)}
      />

      <ControlStatusBanner
        controlMode={state.controlMode} clusterRole={state.clusterRole} centerNodeId={centerNodeId} controlEpoch={state.controlEpoch}
        maxKnownEpoch={state.maxKnownEpoch} fencedReason={state.fencedReason} conflict={state.conflict} fencedAt={state.fencedAt} callUiTool={callUiTool} onStateUpdated={applyNextState}
        connectionState={state.connectionState} readonlySnapshot={state.readonlySnapshot} lastSyncedAt={state.lastSyncedAt}
        offlineReason={state.offlineReason} scopeResyncing={Boolean(state.scopeResyncing && !state.scopeError)} diagnostics={clusterDiagnostics} retrying={repoOps.checkingHealth}
        onRetryHealth={hideBannerActions ? undefined : () => void repoOps.handleCheckHealth()}
        onOpenSettings={hideBannerActions ? undefined : () => openSettings({ tab: 'connection' })}
      />
      <DisconnectNoticeBanner notice={disconnectNotice} onDismiss={() => setDisconnectNotice(null)} />

      {showRepoWorkspace && activeSubs.length > 0 && !thisWindow.convId && (
        <div role="region" aria-label="窗口识别提示" className="flex shrink-0 items-center justify-between gap-2 border-b border-primary/25 bg-primary/[0.06] px-3 py-1.5 text-[11px]">
          <span className="min-w-0 truncate font-medium text-foreground">
            {handshake.identifyWait && handshake.identifySlow
              ? '尚未识别本窗口 | 当前模型耗时较长，完成后将自动刷新进入'
              : '尚未识别本窗口'}
          </span>
          <Button type="button" size="xs" disabled={isUiReadonly || Boolean(handshake.identifyWait)} onClick={() => void handshake.startIdentifyWindow()} className="shrink-0">
            {handshake.identifyWait ? (
              <>
                <Spinner className="h-3 w-3" />
                <span>识别中...</span>
              </>
            ) : (
              '识别本窗口'
            )}
          </Button>
        </div>
      )}

      {repoOps.healthIssue && (
        <Alert
          variant={repoOps.sidecarOptional || repoOps.sidecarStarting || repoOps.sidecarPaused ? 'default' : 'destructive'}
          className="shrink-0 items-center gap-1.5 rounded-none border-x-0 border-t-0 py-1.5"
        >
          {repoOps.sidecarStarting ? <RefreshCw className="animate-spin" /> : <AlertCircle />}
          <span className="min-w-0 flex-1 text-[11px] leading-snug [overflow-wrap:anywhere]" title={repoOps.healthIssue}>
            {repoOps.healthIssue}
          </span>
          {!repoOps.sidecarStarting && (
            <Button type="button" variant="outline" size="xs" disabled={repoOps.checkingHealth} onClick={() => void repoOps.handleCheckHealth()} className="shrink-0">
              <RefreshCw className={`h-3 w-3 ${repoOps.checkingHealth ? 'animate-spin' : ''}`} />
              <span>{repoOps.checkingHealth ? '检查中...' : repoOps.canStartSidecar ? '启动 Sidecar' : '重新检查'}</span>
            </Button>
          )}
        </Alert>
      )}

      {errorMsg && showRepoWorkspace && (
        <div className="flex shrink-0 items-start justify-between gap-2 border-b border-destructive/20 bg-destructive/10 px-3 py-1.5 text-[11px] text-destructive">
          <div className="flex min-w-0 flex-1 items-start gap-1.5">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words leading-snug" title={errorMsg}>{errorMsg}</span>
          </div>
          <Button type="button" variant="ghost" size="icon-xs" onClick={() => setErrorMsg('')} aria-label="关闭错误提示" className="shrink-0 text-destructive/80 hover:bg-destructive/15 hover:text-destructive">
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}

      {showRepoWorkspace && activeFactoryDrift?.hasUpdate && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/25 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-800 dark:text-amber-300">
          <span className="min-w-0 flex-1 truncate">检测到仓库 factory/config.json 已更新，可同步新角色与缺失标签</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button type="button" size="xs" variant="outline" disabled={isUiReadonly || roleMgr.syncingFactoryDrift} onClick={() => void roleMgr.handleSyncFactoryDrift()}>
              {roleMgr.syncingFactoryDrift ? '同步中...' : '一键同步'}
            </Button>
            <Button type="button" size="xs" variant="ghost" disabled={isUiReadonly || roleMgr.syncingFactoryDrift} onClick={() => void roleMgr.handleDismissFactoryDrift(activeFactoryDrift?.latestHash || '')}>
              忽略
            </Button>
          </div>
        </div>
      )}

      {showRepoWorkspace && activeSubs.length > 0 && (
        <NextStepCard
          subscriptions={activeSubs}
          dispatchEnabled={state.config.dispatchEnabled}
          bindingWait={handshake.bindingWait}
          bindingSlow={handshake.bindingSlow}
          thisWindowHasRole={handshake.thisWindowHasRole}
          busy={Boolean(busyMsg) || isUiReadonly}
          readonly={isUiReadonly}
          onBindRole={(sub) => void handshake.startBindCurrentHandshake(buildRoleBindTarget(sub))}
          onBindMember={(sub, member) =>
            void handshake.startBindCurrentHandshake(buildMemberBindTarget(sub, member))
          }
          onOpenBindDialog={handshake.openBindDialog}
        />
      )}

      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {!showRepoWorkspace && !thisWindow.convId && !isNativeSidebar ? (
          <SessionGateView
            mode={canMessageConversation ? 'needs_identify' : 'global_isolated'}
            identifying={Boolean(handshake.identifyWait)}
            identifySlow={handshake.identifySlow}
            canRecheck={Boolean(handshake.pendingIdentifyNonce)}
            rechecking={handshake.recheckingIdentify}
            readonly={isUiReadonly}
            errorMsg={errorMsg}
            onIdentify={() => void handshake.startIdentifyWindow()}
            onRecheck={() => void handshake.recheckIdentifyWindow()}
            onCancelIdentify={() => handshake.setIdentifyWait(null)}
          />
        ) : repoOps.showConnectView ? (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto w-full max-w-lg p-3">
                {showHostIdentityGuide && (
                  <HostIdentityGuideCard
                    onChooseControlCenter={() => openSettings({ tab: 'connection' })}
                    onChooseThinClient={() => openSettings({ tab: 'connection' })}
                    onDismiss={() => setIdentityGuideDismissed(true)}
                  />
                )}
                <ConnectRepoView
                  isThinClient={isThinClient}
                  repos={repos}
                  workspaceContext={state.workspaceContext}
                  ghRepos={repoOps.ghRepos}
                  ghReposLoading={repoOps.ghReposLoading}
                  ghReposError={repoOps.ghReposError}
                  connectingRepo={repoOps.connectingRepo}
                  readonly={isUiReadonly}
                  errorMsg={repoOps.connectError || errorMsg}
                  onRefreshGithubRepos={repoOps.refreshGithubRepos}
                  onConnectRepo={repoOps.handleConnectRepo}
                  onLinkExistingRepo={(repo, scopeKey) =>
                    void repoOps.handleLinkExistingRepo(repo, scopeKey)
                  }
                  sessionIsolated
                  isFirstRun={!hasRepos}
                />
              </div>
            </div>
            <ConnectRepoFooter
              convTitle={
                state.conversationTitles?.[thisWindow.convId] || thisWindow.convId.slice(0, 8)
              }
              changingRepo={repoOps.changingRepo}
              activeRepo={activeRepo}
              identifying={Boolean(handshake.identifyWait)}
              identifySlow={handshake.identifySlow}
              readonly={isUiReadonly}
              onReturnToRepo={() => {
                setErrorMsg('');
                repoOps.setConnectError('');
                repoOps.setGhReposError('');
                repoOps.setChangingRepo(false);
              }}
              onReidentify={() => void handshake.startIdentifyWindow()}
              onCancelIdentify={() => handshake.setIdentifyWait(null)}
            />
          </>
        ) : activeSubs.length === 0 ? (
          <ThinClientScopePlaceholder
            isThinClient={isThinClient}
            isReadonlyOffline={isReadonlyOffline}
            hasScope={hasMatchingScope}
            activeRepo={activeRepo}
            offlineReason={state.offlineReason}
            busy={Boolean(busyMsg) || isUiReadonly}
            checkingHealth={repoOps.checkingHealth}
            onRetryHealth={() => void repoOps.handleCheckHealth()}
            onOpenConnectionSettings={() => openSettings({ tab: 'connection' })}
            onApplySimple={() => void repoOps.handleApplySimplePreset()}
            onOpenFactoryInit={() => setFactoryInitRepo(effectiveScopeKey || activeRepo)}
            onOpenCreateCustom={roleMgr.openCreateCustomRole}
          />
        ) : (
          <>
            <div
              className={historyOpen ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}
              hidden={historyOpen}
            >
              {(activeChannelSubs.length > 0 || bossTodos.length > 0) && (
                <BossDesk
                  subscription={activeChannelSubs[0] || null}
                  preview={state.channelPreview}
                  inbox={activeInboxItems}
                  todos={bossTodos}
                  channelCursors={state.channelCursors || []}
                  channelRuntimeStatus={state.channelRuntimeStatus || {}}
                  channelAccounts={state.config.channelAccounts || []}
                  onOpenChannel={openBossChannel}
                  onOpenChannelSettings={(sub) =>
                    openSettings({ tab: 'accounts', channelSubId: sub.id })
                  }
                  onOpenInbox={() => setBossInboxOpen(true)}
                  onOpenTodo={openBossTodo}
                />
              )}
              <div data-board-scroll="" className="min-h-0 flex-1 overflow-y-auto">
                <TasksView
                  officeActions={officeActions}
                  onOpenMessages={activeChannelSubs.length ? () => setHistoryOpen(true) : undefined}
                  onOpenActivity={() => setActivitySheetOpen(true)}
                  key={effectiveScopeKey || activeRepo}
                  repo={activeRepo}
                  scopeKey={effectiveScopeKey}
                  tasks={activeTasks}
                  subscriptions={activeSubs}
                  repoConfig={activeRepoConfig}
                  identityMismatches={activeIdentityMismatches}
                  occupancies={activeOccupancies}
                  dispatchLogs={activeDispatchLogs}
                  inboxItems={activeInboxItems}
                  syncStates={state.syncStates}
                  sidecar={state.sidecar}
                  channelCursors={state.channelCursors}
                  channelRuntimeStatus={state.channelRuntimeStatus}
                  channelAccountAvatars={state.channelAccountAvatars || {}}
                  hostRuntimes={state.hostRuntimes || []}
                  readonly={isUiReadonly}
                  agentStates={activeAgentStates}
                  ephemeralSpecialists={activeEphemeral.specialists}
                  syncSummary={extractRepoSyncSummary(state, effectiveScopeKey || activeRepo)}
                  taskSheetOpen={Boolean(taskInspector.inspectedTask)}
                  onInspectTask={(t) => {
                    setActiveBossTodoId(null);
                    void taskInspector.loadTaskDetails(t, false);
                  }}
                  onOpenTaskByNumber={(r, num) => {
                    setActiveBossTodoId(null);
                    taskInspector.openTaskByRepoAndNumber(r, num);
                  }}
                  onOpenExternalUrl={openExternalUrl}
                  onReleaseSlot={isUiReadonly ? undefined : (args) => void roleMgr.handleReleaseSlot(args)}
                  onSyncNow={isUiReadonly ? undefined : () => void repoOps.handleSyncNow()}
                />
              </div>
            </div>
            {historyOpen && activeChannelSubs.length > 0 && (
              <ChannelMessagesView
                repo={activeRepo}
                subscriptions={activeChannelSubs}
                controlSubscriptionId={activeControlSubId}
                controlSubscription={activeControlSub}
                channelAccounts={state.config.channelAccounts || []}
                channelAccountAvatars={state.channelAccountAvatars || {}}
                channelScopeGaps={state.channelScopeGaps || {}}
                channelUserAuth={state.channelUserAuth?.slack || {}}
                channelOAuthStatus={state.channelOAuthStatus || null}
                channelCursors={state.channelCursors || []}
                channelRuntimeStatus={state.channelRuntimeStatus || {}}
                inboxItems={activeInboxItems}
                tasks={activeTasks}
                taskChannelThreads={state?.taskChannelThreads || []}
                bossTodos={bossTodos}
                active
                readonly={isUiReadonly}
                replyWindowContext={{ convId: thisWindow.convId, localNodeId: state.localNodeId || '', localHostId: state.hostInfo?.id || '', centerNodeId, centerHostId: state.centerHostId || '', hostRuntimes: state.hostRuntimes || [], controlOnline, isThinClient }}
                onBack={() => setHistoryOpen(false)}
                onOpenExternalUrl={openExternalUrl}
                requestedThread={requestedThread}
                onConsumeRequestedThread={() => setRequestedThread(null)}
                callUiTool={callUiTool}
                onOpenTask={(r, num) => {
                  setActiveBossTodoId(null);
                  taskInspector.openTaskByRepoAndNumber(r, num);
                }}
                onOpenChannelSettings={(subId, focus = '') =>
                  openSettings({ tab: 'accounts', channelSubId: subId, focus })
                }
                onOpenActivity={() => setActivitySheetOpen(true)}
                onBindSubscription={handshake.openBindForSubscription}
                onStateUpdated={applyNextState}
                onChannelHealthSync={handleChannelHealthSync}
              />
            )}
          </>
        )}
      </main>

      {/* Unified Settings Center Dialog */}
      <SettingsDialog
        open={settingsState.open}
        activeTab={settingsState.tab}
        onTabChange={(tab) => setSettingsState((prev) => ({ ...prev, tab }))}
        channelSubId={settingsState.channelSubId}
        channelFocus={settingsState.focus}
        channelFocusKey={settingsState.focusEpoch}
        repoConfig={showRepoWorkspace ? activeRepoConfig : null}
        subscriptions={showRepoWorkspace ? activeSubs : []}
        allSubscriptions={state.config.subscriptions || []}
        workspaceLocalPath={showRepoWorkspace ? activeWorkspaceLocalPath : ''}
        githubAccounts={state.config.githubAccounts || []}
        githubAccountsAuth={state.githubAccountsAuth || {}}
        defaultAuth={state.auth}
        identityMismatches={showRepoWorkspace ? activeIdentityMismatches : {}}
        channelProviders={state.channelProviders || []}
        channelAccounts={state.config.channelAccounts || []}
        channelAccountAvatars={state.channelAccountAvatars || {}}
        channelAppFactory={state.channelAppFactory?.slack || null}
        channelScopeGaps={state.channelScopeGaps || {}}
        channelUserAuth={state.channelUserAuth?.slack || {}}
        channelOAuthStatus={state.channelOAuthStatus || null}
        channelCursors={state.channelCursors || []}
        channelRuntimeStatus={state.channelRuntimeStatus || {}}
        channelPollIntervalSec={state.config.channelPollIntervalSec || 3}
        ephemeralSessionCleanup={state.config.ephemeralSessionCleanup}
        globalConfig={state.config}
        hostInfo={state.hostInfo}
        controlMode={state.controlMode}
        connectionState={state.connectionState}
        readonlySnapshot={state.readonlySnapshot}
        controlServer={state.controlServer ?? state.config.controlServer}
        controlRuntime={state.controlRuntime ?? null}
        pairedPeersCount={state.pairedPeersCount}
        lastSyncedAt={state.lastSyncedAt}
        offlineReason={state.offlineReason}
        centerNodeId={state.centerNodeId || state.controlNodeId}
        localNodeId={state.localNodeId || ''}
        controlEpoch={state.controlEpoch}
        clusterId={state.clusterId} clusterRole={state.clusterRole} maxKnownEpoch={state.maxKnownEpoch}
        fencedReason={state.fencedReason} conflict={state.conflict} fencedAt={state.fencedAt} localRepos={state.localRepos} repoApprovalStates={state.repoApprovalStates}
        networkDiagnostics={clusterDiagnostics}
        callUiTool={callUiTool}
        onStateUpdated={applyNextState} stateEpochRef={stateEpochRef}
        onDisconnectNotice={handleDisconnectNotice}
        disconnecting={thinClientDisconnect.disconnecting} disconnectError={thinClientDisconnect.disconnectError} disconnectSuccessSeq={thinClientDisconnect.disconnectSuccessSeq}
        onClearDisconnectError={thinClientDisconnect.clearDisconnectError} onDisconnectThinClient={thinClientDisconnect.executeDisconnect} onPairingCompleted={thinClientDisconnect.markPairingChanged}
        onClose={closeSettings}
        onOpenFactoryInit={(repo) => setFactoryInitRepo(repo)}
        onDeleteRepo={repoOps.handleDeleteRepo}
        onOpenExternalUrl={openExternalUrl}
        onChannelSaved={(summary) => toast({ title: '渠道配置已更新', description: summary })}
      />

      {/* Window Bind Dialog */}
      <WindowBindDialog
        target={handshake.bindTarget}
        currentWindowOccupiedBy={handshake.currentWindowOccupiedBy}
        currentPaneUnavailable={handshake.bindPaneUnavailable}
        readonly={isUiReadonly}
        callUiTool={callUiTool}
        onClose={() => {
          handshake.setBindTarget(null);
          handshake.setBindPaneUnavailable(false);
        }}
        onBindCurrent={(target) => {
          handshake.setBindPaneUnavailable(false);
          void handshake.startBindCurrentHandshake(target);
        }}
        onBindFixedId={(target, convId, convTitle) =>
          handshake.handleSwitchWindowMode(target, 'bound', convId, convTitle || '')
        }
        onSwitchEphemeral={(target) => handshake.handleSwitchWindowMode(target, 'ephemeral')}
      />

      {/* Factory v3 Init Wizard Dialog */}
      {factoryInitRepo && (() => {
        const initTarget = resolveFactoryInitTarget(factoryInitRepo, state?.config.subscriptions || []);
        return (
          <FactoryInitDialog
            repo={initTarget.repo}
            scopeKey={initTarget.scopeKey}
            initialLocalPath={workspaceLocalPathForRepo(factoryInitRepo)}
            hasExistingSubs={initTarget.hasExistingSubs}
            readonly={isUiReadonly}
            callUiTool={callUiTool}
            onClose={() => setFactoryInitRepo('')}
            onSuccess={(nextState, summary) => {
              if (nextState) applyNextState(nextState);
              setFactoryInitRepo('');
              toast({ title: 'Factory v3 初始化完成', description: summary });
            }}
          />
        );
      })()}

      {/* Activity & Runtime Sheet */}
      <ActivitySheet
        open={activitySheetOpen}
        onOpenChange={setActivitySheetOpen}
        repo={activeRepo}
        channelInboxItems={activeInboxItems}
        occupancies={activeOccupancies}
        agentStates={activeAgentStates}
        dispatchLogs={activeDispatchLogs}
        ephemeralReceipts={activeEphemeral.receipts}
        readonly={isUiReadonly}
        onReleaseSlot={(args) => void roleMgr.handleReleaseSlot(args)}
        onRetryChannelInbox={(args) => void roleMgr.handleRetryChannelInbox(args)}
        onDismissChannelInbox={(id) => void roleMgr.handleDismissChannelInbox(id)}
        onBindSubscription={handshake.openBindForSubscription}
      />
      <BusinessFlowSheet open={businessFlowOpen} onOpenChange={setBusinessFlowOpen} repo={showRepoWorkspace ? activeRepo : ''} scopeKey={showRepoWorkspace ? effectiveScopeKey : ''} readonly={isUiReadonly} callUiTool={callUiTool} onOpenTask={taskInspector.openTaskByRepoAndNumber} />

      {/* Team Management Sheet */}
      <TeamSheet
        open={teamSheetOpen}
        onOpenChange={setTeamSheetOpen}
        subscriptions={activeSubs} ephemeralSpecialists={activeEphemeral.specialists}
        repoConfig={activeRepoConfig}
        githubAccounts={state.config.githubAccounts || []}
        githubAccountsAuth={state.githubAccountsAuth || {}}
        defaultAuth={state.auth}
        identityMismatches={activeIdentityMismatches}
        bindingWait={handshake.bindingWait}
        thisWindow={thisWindow}
        thisWindowHasRole={handshake.thisWindowHasRole}
        conversationTitles={state.conversationTitles || {}}
        channelCursors={state.channelCursors || []}
        channelRuntimeStatus={state.channelRuntimeStatus || {}}
        channelAccounts={state.config.channelAccounts || []}
        channelAccountAvatars={state.channelAccountAvatars || {}}
        hostRuntimes={state.hostRuntimes || []}
        pendingRebinds={activePendingRebinds}
        controlNodeId={centerNodeId}
        centerNodeId={centerNodeId}
        centerHostId={state.centerHostId || ''}
        localNodeId={state.localNodeId || ''}
        localHostId={state.hostInfo?.id || ''}
        controlOnline={controlOnline}
        isThinClient={isThinClient}
        readonly={isUiReadonly}
        onBindThisWindow={(to) =>
          thisWindow.convId
            ? handshake.handleSwitchWindowMode(to, 'bound', thisWindow.convId).catch(() => {})
            : handshake.startBindCurrentHandshake(to)
        }
        onOpenBindDialog={handshake.openBindDialog}
        onOpenRoleDetail={roleMgr.openRoleDetail}
        onOpenHumanChannel={(sub) => openSettings({ tab: 'accounts', channelSubId: sub.id })}
        onOpenCreateCustom={roleMgr.openCreateCustomRole}
      />

      {/* Role Detail & Settings Sheet */}
      <RoleDetailSheet
        sub={roleMgr.detailSub}
        repos={activeRepo ? [activeRepo] : []}
        repoConfig={activeRepoConfig}
        allRepoSubs={activeSubs}
        githubAccounts={state.config.githubAccounts || []}
        githubAccountsAuth={state.githubAccountsAuth || {}}
        defaultAuth={state.auth}
        identityMismatches={activeIdentityMismatches}
        occupancies={activeOccupancies}
        agentStates={activeAgentStates}
        conversationTitles={state.conversationTitles || {}}
        bindingWait={handshake.bindingWait}
        bindingSlow={handshake.bindingSlow}
        hostInfo={state.hostInfo}
        controlNodeId={centerNodeId}
        centerNodeId={centerNodeId}
        centerHostId={state.centerHostId || ''}
        localNodeId={state.localNodeId || ''}
        controlOnline={controlOnline}
        isThinClient={isThinClient}
        hostRuntimes={state.hostRuntimes || []}
        availableHostAdapters={state.availableHostAdapters || []}
        unbindContext={unbindContext}
        pendingRebinds={activePendingRebinds}
        readonly={isUiReadonly}
        thisWindowConvId={thisWindow.convId}
        channelAccounts={state.config.channelAccounts || []}
        channelAccountAvatars={state.channelAccountAvatars || {}}
        repoLabels={roleMgr.detailSub?.repo ? roleMgr.repoLabelsMap[resolveEntryScopeKey(roleMgr.detailSub) || roleMgr.detailSub.repo] || [] : []}
        loadingRepoLabels={roleMgr.loadingRepoLabels}
        onRefreshRepoLabels={roleMgr.detailSub?.repo ? () => void roleMgr.loadRepoLabels(resolveEntryScopeKey(roleMgr.detailSub!) || roleMgr.detailSub!.repo, true) : undefined}
        activeTab={roleMgr.detailTab}
        onTabChange={roleMgr.setDetailTab}
        onClose={roleMgr.closeRoleDetail}
        onOpenBindDialog={handshake.openBindDialog}
        onUnbind={handshake.handleUnbind}
        onResolvePendingRebind={handshake.handleResolvePendingRebind}
        onOpenHumanChannel={(sub) => openSettings({ tab: 'accounts', channelSubId: sub.id })}
        onSaveSub={roleMgr.handleSaveSub}
        onDeleteSub={roleMgr.handleDeleteSub}
      />

      {/* Task Detail & Manual Dispatch Sheet */}
      <TaskSheet
        task={taskInspector.inspectedTask}
        events={taskInspector.taskEvents}
        taskLogs={taskInspector.taskLogs}
        ephemeralReceipts={activeEphemeral.receipts}
        subscriptions={activeSubs}
        repoConfig={activeRepoConfig}
        githubAccounts={state.config.githubAccounts || []}
        githubAccountsAuth={state.githubAccountsAuth || {}}
        defaultAuth={state.auth}
        identityMismatches={activeIdentityMismatches}
        triggerSubId={taskInspector.triggerSubId}
        triggerSlot={taskInspector.triggerSlot}
        dryRunResult={taskInspector.dryRunResult}
        busy={Boolean(busyMsg) || isUiReadonly}
        taskLoading={taskInspector.taskLoading}
        taskRefreshing={taskInspector.taskRefreshing}
        isPlaceholder={taskInspector.isTaskPlaceholder}
        hasLoadedDetails={taskInspector.hasLoadedTaskDetails}
        errorMsg={taskInspector.taskError}
        dispatchError={taskInspector.dispatchError}
        anchoredThread={taskInspector.inspectedTaskThread}
        todoNav={bossTodoNav}
        onChangeTriggerSubId={taskInspector.handleTriggerSubChange}
        onChangeTriggerSlot={taskInspector.handleTriggerSlotChange}
        onClose={() => {
          taskInspector.closeTaskSheet();
          setActiveBossTodoId(null);
        }}
        onRefreshTask={(t) => void taskInspector.loadTaskDetails(t, true)}
        onOpenExternalUrl={openExternalUrl}
        onOpenSlackThread={(thread) => {
          taskInspector.closeTaskSheet();
          setActiveBossTodoId(null);
          setHistoryOpen(true);
          setRequestedThread({ subscriptionId: thread.subscription_id, channelId: thread.channel_id, threadId: thread.thread_id });
        }}
        onTriggerDispatch={taskInspector.handleTriggerDispatch}
        onPostComment={taskInspector.handlePostComment}
        onClearDispatchError={() => taskInspector.setDispatchError('')}
      />

      {/* Boss Todo Inbox Sheet */}
      <BossInboxSheet
        open={bossInboxOpen} onOpenChange={setBossInboxOpen} repo={activeRepo} todos={bossTodos} onOpenTodo={openBossTodo}
        onOpenTask={(r, num) => { setBossInboxOpen(false); const matchedTodo = bossTodos.find((t) => t.repo === r && t.number === num); setActiveBossTodoId(matchedTodo?.id || null); taskInspector.openTaskByRepoAndNumber(r, num); }}
        onOpenChannel={openBossChannel} hasChannel={activeChannelSubs.length > 0}
      />

      {/* Direct Thread Sheet from BossDesk / BossInboxSheet */}
      {(() => {
        const targetSub = bossThreadTarget
          ? activeChannelSubs.find((s) => s.id === bossThreadTarget.subscriptionId) || null
          : null;
        const targetAccount = targetSub?.humanChannel?.accountId
          ? (state.config.channelAccounts || []).find(
              (a) => a.id === targetSub.humanChannel?.accountId
            ) || null
          : null;
        const normalizedTeamId = targetAccount?.workspaceId?.trim().toUpperCase() || '';
        const targetUserAuth = normalizedTeamId
          ? state.channelUserAuth?.slack?.[normalizedTeamId] || null
          : null;
        const liveTodo = bossThreadTarget
          ? bossTodos.find((t) => t.id === bossThreadTarget.todoId) || null
          : null;
        const taskContext: ChannelThreadTaskContext | null = bossThreadTarget
          ? liveTodo
            ? {
                repo: liveTodo.repo,
                number: liveTodo.number,
                kind: liveTodo.kind,
                title: liveTodo.title,
                category: liveTodo.category,
                stage: liveTodo.sourceKinds.includes('human-gate')
                  ? 'stage:human-gate'
                  : liveTodo.sourceKinds.includes('blocked')
                    ? 'stage:blocked'
                    : undefined,
                statusLabel: getBossTodoStatusLabel(liveTodo),
                waitingSinceMs: liveTodo.waitingSinceMs,
              }
            : bossThreadTarget.fallbackContext
          : null;
        const controlAuthSub = (targetSub?.role === 'control' ? targetSub : null) || activeControlSub;
        const bossReplyGate = canReplyInControlChannel({ controlSub: controlAuthSub, convId: thisWindow.convId, localNodeId: state.localNodeId || '', localHostId: state.hostInfo?.id || '', centerNodeId, centerHostId: state.centerHostId || '', hostRuntimes: state.hostRuntimes || [], controlOnline, isThinClient });
        return (
          <ChannelThreadSheet
            open={Boolean(bossThreadTarget)}
            onOpenChange={(open) => { if (!open) { setBossThreadTarget(null); setActiveBossTodoId(null); } }}
            subscriptionId={bossThreadTarget?.subscriptionId || ''}
            channelId={bossThreadTarget?.channelId || ''}
            channelName={bossThreadTarget?.channelName || ''}
            threadId={bossThreadTarget?.threadId || ''}
            repo={activeRepo}
            selfBotAvatarUrl={targetAccount ? state.channelAccountAvatars?.[targetAccount.id] || '' : ''}
            knownUsers={[]}
            scopeGap={targetAccount ? state.channelScopeGaps?.[targetAccount.id] || null : null}
            userAuth={targetUserAuth}
            oauthStatus={state.channelOAuthStatus || null}
            taskContext={taskContext}
            todoNav={bossTodoNav}
            readonly={isUiReadonly}
            replyDisabledReason={bossReplyGate && !bossReplyGate.allowed ? bossReplyGate.hint : ''}
            previews={bossAttachments.previews}
            onLoadAttachment={bossAttachments.handleLoadAttachment}
            onPreviewImage={bossAttachments.openPreviewImage}
            onEnsurePreviews={bossAttachments.ensurePreviews}
            onOpenExternalUrl={openExternalUrl}
            onOpenTask={(r, num) => {
              setBossThreadTarget(null);
              taskInspector.openTaskByRepoAndNumber(r, num);
            }}
            onOpenChannelSettings={(focus) => {
              if (bossThreadTarget?.subscriptionId) {
                openSettings({
                  tab: 'accounts',
                  channelSubId: bossThreadTarget.subscriptionId,
                  focus: focus ?? 'permissions',
                });
              }
            }}
            onOpenActivity={() => {
              setBossThreadTarget(null);
              setActiveBossTodoId(null);
              setActivitySheetOpen(true);
            }}
            onBindSubscription={(subId) => {
              setBossThreadTarget(null);
              setActiveBossTodoId(null);
              handshake.openBindForSubscription(subId);
            }}
            onStateUpdated={applyNextState}
            onChannelHealthSync={handleChannelHealthSync}
            callUiTool={callUiTool}
          />
        );
      })()}

      {bossAttachments.lightboxDialog}
    </div>
  );
}
