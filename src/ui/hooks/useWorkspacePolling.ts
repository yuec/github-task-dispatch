import * as React from 'react';
import type { App as McpExtApp } from '@modelcontextprotocol/ext-apps';
import type { AppState } from '@/types';

export interface UseWorkspacePollingParams {
  state: AppState | null;
  activeScopeKey?: string;
  activeRepo: string;
  showRepoWorkspace: boolean;
  shouldLivePoll: boolean;
  thisWindowConvId: string;
  canMessageConversation: boolean;
  appRef: React.MutableRefObject<McpExtApp | null>;
  stateRef: React.MutableRefObject<AppState | null>;
  activeScopeKeyRef?: React.MutableRefObject<string>;
  activeRepoRef: React.MutableRefObject<string>;
  verifiedConvIdRef: React.MutableRefObject<string>;
  stateEpochRef: React.MutableRefObject<number>;
  pollInFlightRef: React.MutableRefObject<boolean>;
  connectInFlightRef?: React.MutableRefObject<boolean>;
  busyOpsCountRef: React.MutableRefObject<number>;
  dispatchTogglingRef: React.MutableRefObject<boolean>;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  applyNextState: (
    next: AppState,
    opts?: { allowClearConversationId?: boolean; resetActiveRepo?: boolean; fromPoll?: boolean }
  ) => void;
}

export function useWorkspacePolling({
  state,
  activeScopeKey = '',
  activeRepo,
  showRepoWorkspace,
  shouldLivePoll,
  thisWindowConvId,
  canMessageConversation,
  appRef,
  stateRef,
  activeScopeKeyRef,
  activeRepoRef,
  verifiedConvIdRef,
  stateEpochRef,
  pollInFlightRef,
  connectInFlightRef,
  busyOpsCountRef,
  dispatchTogglingRef,
  callUiTool,
  applyNextState,
}: UseWorkspacePollingParams) {
  const latestScopeKeyRef = React.useRef(activeScopeKey);
  latestScopeKeyRef.current = activeScopeKeyRef?.current || activeScopeKey;
  const paneClaimInFlightRef = React.useRef(false);
  const paneClaimRetryAtRef = React.useRef(0);
  const paneFinalizeRef = React.useRef<{
    eventKey: string;
    deliveryId?: string;
    success: boolean;
    detail: string;
  } | null>(null);

  const claimPendingPaneDispatch = React.useCallback(async () => {
    if (paneClaimInFlightRef.current) return;
    if (Date.now() < paneClaimRetryAtRef.current) return;
    const currentState = stateRef.current;
    const repo = activeRepoRef.current;
    const scopeKey = activeScopeKeyRef?.current || '';
    const conversationId = verifiedConvIdRef.current;
    const app = appRef.current;
    const transport = currentState?.hostInfo?.capabilities?.dispatchTransport;
    const isOffline =
      currentState?.connectionState === 'control_offline' ||
      Boolean(currentState?.readonlySnapshot);
    if (
      !currentState ||
      isOffline ||
      !repo ||
      !conversationId ||
      (transport !== 'pull-only' && transport !== 'cli-session') ||
      !currentState.pendingPaneCount ||
      !app ||
      !canMessageConversation
    ) {
      return;
    }

    const isPullOnly = transport === 'pull-only';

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

      const claimed = await callUiTool('ui_claim_pending_dispatch', {
        repo,
        ...(scopeKey ? { scopeKey } : {}),
        ...(isPullOnly ? {} : { routeModes: ['active-pane'] }),
      });
      const dispatch = claimed?.dispatches?.[0];
      if (!dispatch?.eventKey || !dispatch.prompt) return;

      let success = false;
      let detail = '侧栏已注入当前会话';
      try {
        const sendRes = await app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: String(dispatch.prompt) }],
        });
        success = !sendRes?.isError;
        if (!success) detail = '宿主拒绝了侧栏消息';
      } catch (err: any) {
        detail = String(err?.message || err || '侧栏消息注入失败').trim();
      }

      const deliveryId = dispatch.deliveryId ? String(dispatch.deliveryId) : '';
      const finalize = {
        eventKey: String(dispatch.eventKey),
        ...(deliveryId ? { deliveryId } : {}),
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

  const isControlOffline =
    state?.connectionState === 'control_offline' || Boolean(state?.readonlySnapshot);
  const dispatchTransport = state?.hostInfo?.capabilities?.dispatchTransport;

  // Keep the pull-only host pane (and Thin Client active panes) alive independently from board refresh.
  React.useEffect(() => {
    if (!state || isControlOffline || dispatchTransport !== 'pull-only') return;
    let cancelled = false;
    const beat = async () => {
      if (cancelled || (typeof document !== 'undefined' && document.hidden)) return;
      try {
        await callUiTool('ui_heartbeat', {
          repo: activeRepoRef.current || undefined,
          ...(activeScopeKeyRef?.current ? { scopeKey: activeScopeKeyRef.current } : {}),
        });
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
  }, [Boolean(state), isControlOffline, dispatchTransport, callUiTool]);

  // Pull one pending dispatch at a time and inject it into the active conversation.
  React.useEffect(() => {
    if (
      !state ||
      isControlOffline ||
      !showRepoWorkspace ||
      (dispatchTransport !== 'pull-only' && dispatchTransport !== 'cli-session') ||
      !thisWindowConvId ||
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
    isControlOffline,
    dispatchTransport,
    Boolean(state?.pendingPaneCount),
    showRepoWorkspace,
    activeScopeKey,
    activeRepo,
    thisWindowConvId,
    claimPendingPaneDispatch,
  ]);

  // Lightweight 4s workspace polling (pauses when page is hidden or control_offline)
  React.useEffect(() => {
    if (!shouldLivePoll || isControlOffline) return;
    let cancelled = false;

    const pollOnce = async () => {
      if (cancelled || pollInFlightRef.current || connectInFlightRef?.current) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (busyOpsCountRef.current > 0 || dispatchTogglingRef.current) return;

      pollInFlightRef.current = true;
      const pollEpoch = stateEpochRef.current;
      const pollScopeKey = activeScopeKeyRef?.current || latestScopeKeyRef.current || '';
      try {
        const next = (await callUiTool(
          'ui_get_state',
          pollScopeKey ? { scopeKey: pollScopeKey } : {}
        )) as AppState | null;
        const currentScope = activeScopeKeyRef?.current || '';
        if (cancelled || pollEpoch !== stateEpochRef.current) return;
        if (pollScopeKey && currentScope && pollScopeKey !== currentScope) return;
        if (next?.config) {
          applyNextState(next, { fromPoll: true });
        }
      } catch {
        // Silently ignore transient background poll errors
      } finally {
        pollInFlightRef.current = false;
      }
    };

    if (
      !pollInFlightRef.current &&
      !connectInFlightRef?.current &&
      stateRef.current?.controlMode === 'thin-client' &&
      (stateRef.current?.scope === null || Boolean(stateRef.current?.scopeResyncing)) &&
      (activeScopeKeyRef?.current || latestScopeKeyRef.current)
    ) {
      void pollOnce();
    }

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
  }, [shouldLivePoll, isControlOffline, callUiTool, applyNextState]);

  // Low-frequency exponential-backoff recovery probe while control_offline so banner clears automatically
  React.useEffect(() => {
    if (!shouldLivePoll || !isControlOffline) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    const BACKOFF_MS = [10_000, 20_000, 30_000, 60_000];

    const scheduleNext = () => {
      if (cancelled) return;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
      attempt += 1;
      timer = setTimeout(() => {
        timer = null;
        void probeOnce();
      }, delay);
    };

    const probeOnce = async () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (pollInFlightRef.current || connectInFlightRef?.current) {
        scheduleNext();
        return;
      }

      pollInFlightRef.current = true;
      const pollEpoch = stateEpochRef.current;
      const probeScopeKey = activeScopeKeyRef?.current || latestScopeKeyRef.current || '';
      const probeParams =
        stateRef.current?.controlMode === 'thin-client' && probeScopeKey
          ? { scopeKey: probeScopeKey }
          : {};
      try {
        const res = (await callUiTool('ui_check_health', probeParams)) as {
          connectionState?: string;
          readonlySnapshot?: boolean;
          state?: AppState;
        } | null;
        const currentScope = activeScopeKeyRef?.current || '';
        if (cancelled || pollEpoch !== stateEpochRef.current) return;
        if (probeScopeKey && currentScope && probeScopeKey !== currentScope) return;
        const next = res?.state;
        if (next?.config) {
          const recovered =
            next.connectionState !== 'control_offline' && !next.readonlySnapshot;
          const prev = stateRef.current;
          const metaChanged =
            next.offlineReason !== prev?.offlineReason ||
            Number(next.lastSyncedAt || 0) !== Number(prev?.lastSyncedAt || 0);
          if (recovered || metaChanged) {
            pollInFlightRef.current = false;
            applyNextState(next, { fromPoll: true });
          }
          if (recovered) return;
        }
      } catch (err) {
        if (cancelled) return;
        void err;
      } finally {
        pollInFlightRef.current = false;
      }
      if (!cancelled) {
        scheduleNext();
      }
    };

    scheduleNext();

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        void probeOnce();
      }
    };

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [shouldLivePoll, isControlOffline, callUiTool, applyNextState]);
}
