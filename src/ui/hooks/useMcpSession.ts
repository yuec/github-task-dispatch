import * as React from 'react';
import {
  App as McpExtApp,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostCapabilities,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import type { AppState } from '@/types';
import {
  applyScopeResyncOverlay,
  hasMatchingWorkspaceScope,
  isAmbiguousRepoSlug,
  isUiWriteLocked,
  parseScopeKeyUi,
  resolveActiveRepoFromScope,
  resolveActiveScopeKey,
  resolveEntryScopeKey,
  shouldKeepPrevOfflineSnapshot,
  shouldRejectStaleHealthySnapshot,
  shouldRetainScopeResyncSnapshot,
} from '@/lib/scope';
import type { ThisWindowInfo } from '@/lib/status';
import { copyTextToClipboard, parseToolResponse } from '@/lib/utils';
import type { ChannelHealthSyncPatch } from '@/components/ChannelMessagesView';

declare const __GTD_VERSION__: string;

export function generatePaneNonce(): string {
  return `pane_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export interface UseMcpSessionParams {
  onInitialFocus: (
    focus: NonNullable<AppState['initialFocus']>,
    mergedNext: AppState
  ) => boolean;
  toast: (opts: any) => void;
}

export function useMcpSession({ onInitialFocus, toast }: UseMcpSessionParams) {
  const [state, setState] = React.useState<AppState | null>(null);
  const [activeScopeKey, setActiveScopeKeyState] = React.useState<string>('');
  const [errorMsg, setErrorMsg] = React.useState<string>('');
  const [busyOps, setBusyOps] = React.useState<Array<{ id: number; label: string }>>([]);
  const [retryingConnect, setRetryingConnect] = React.useState<boolean>(false);
  const [paneIdentifiedConv, setPaneIdentifiedConv] = React.useState<{
    convId: string;
    identifiedAt: number;
  } | null>(null);
  const [hostContext, setHostContext] = React.useState<McpUiHostContext | undefined>(undefined);
  const [hostCapabilities, setHostCapabilities] = React.useState<McpUiHostCapabilities | undefined>(
    undefined
  );

  const nextBusyIdRef = React.useRef(1);
  const dispatchTogglingRef = React.useRef(false);
  const busyOpsCountRef = React.useRef(0);
  busyOpsCountRef.current = busyOps.length;
  const stateEpochRef = React.useRef(0);
  const writeLockEpochRef = React.useRef(0);
  const pollInFlightRef = React.useRef(false);
  const connectInFlightCountRef = React.useRef(0);
  const connectInFlightRef = React.useRef(false);
  const consumedInitialFocusRef = React.useRef('');

  const appRef = React.useRef<McpExtApp | null>(null);
  const hostConnectedRef = React.useRef<boolean>(false);
  const stateRef = React.useRef<AppState | null>(null);
  stateRef.current = state;
  const activeScopeKeyRef = React.useRef<string>('');
  activeScopeKeyRef.current = activeScopeKey;
  const activeRepo = React.useMemo(() => {
    if (!activeScopeKey) return '';
    if (!state) return parseScopeKeyUi(activeScopeKey)?.repo || activeScopeKey;
    const matched = (state.config?.repos || []).find(
      (r) => resolveEntryScopeKey(r) === activeScopeKey
    );
    if (matched?.repo) return matched.repo;
    return resolveActiveRepoFromScope(state, activeScopeKey);
  }, [activeScopeKey, state]);
  const activeRepoRef = React.useRef<string>('');
  activeRepoRef.current = activeRepo;

  const setActiveScopeKey = React.useCallback((next: React.SetStateAction<string>) => {
    const prev = activeScopeKeyRef.current;
    const resolved = typeof next === 'function' ? next(prev) : next;
    if (resolved !== prev) {
      stateEpochRef.current += 1;
    }
    activeScopeKeyRef.current = resolved;
    setActiveScopeKeyState(resolved);
  }, []);

  const setActiveRepo = React.useCallback(
    (next: React.SetStateAction<string>) => {
      const curRepo = activeRepoRef.current;
      const resolved = typeof next === 'function' ? next(curRepo) : next;
      if (!resolved) {
        activeRepoRef.current = '';
        setActiveScopeKey('');
        return;
      }
      const cfgRepos = stateRef.current?.config?.repos || [];
      const exactScope = cfgRepos.find(
        (r) => r.scopeKey === resolved || resolveEntryScopeKey(r) === resolved
      );
      if (exactScope) {
        const sk = resolveEntryScopeKey(exactScope);
        activeRepoRef.current = exactScope.repo;
        setActiveScopeKey(sk);
        return;
      }
      const matchesBySlug = cfgRepos.filter((r) => r.repo === resolved);
      if (matchesBySlug.length === 1) {
        activeRepoRef.current = matchesBySlug[0].repo;
        setActiveScopeKey(resolveEntryScopeKey(matchesBySlug[0]));
        return;
      }
      if (matchesBySlug.length >= 2) {
        const curMatch =
          matchesBySlug.find((r) => resolveEntryScopeKey(r) === activeScopeKeyRef.current) ||
          matchesBySlug[0];
        activeRepoRef.current = curMatch.repo;
        setActiveScopeKey(resolveEntryScopeKey(curMatch));
        return;
      }
      activeRepoRef.current = resolved;
      setActiveScopeKey(resolved);
    },
    [setActiveScopeKey]
  );
  const paneNonceRef = React.useRef<string>(generatePaneNonce());
  const paneIdentifiedConvRef = React.useRef<{ convId: string; identifiedAt: number } | null>(null);
  paneIdentifiedConvRef.current = paneIdentifiedConv;
  const verifiedConvIdRef = React.useRef<string>('');
  const onInitialFocusRef = React.useRef(onInitialFocus);
  onInitialFocusRef.current = onInitialFocus;
  const applyNextStateRef = React.useRef<
    (
      next: AppState,
      opts?: { allowClearConversationId?: boolean; resetActiveRepo?: boolean; fromPoll?: boolean }
    ) => void
  >(() => {});

  const beginBusy = React.useCallback((label: string) => {
    const id = nextBusyIdRef.current++;
    setBusyOps((prev) => [...prev, { id, label }]);
    return id;
  }, []);
  const endBusy = React.useCallback((id: number) => {
    setBusyOps((prev) => prev.filter((op) => op.id !== id));
  }, []);
  const busyMsg = busyOps.length > 0 ? busyOps[busyOps.length - 1].label : '';

  const callUiTool = React.useCallback(async (name: string, args: Record<string, any> = {}) => {
    const app = appRef.current;
    if (!app) throw new Error('MCP App bridge not connected');
    const convId = verifiedConvIdRef.current;
    const identifyNonce = paneNonceRef.current;
    const activeSk = activeScopeKeyRef.current;
    const res =
      name === 'ui_get_state'
        ? await app.callServerTool({
            name: 'ui_get_state',
            arguments: {
              ...args,
              ...(args.scopeKey === undefined && activeSk ? { scopeKey: activeSk } : {}),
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
      const prevSnapshot = stateRef.current;
      if (shouldRejectStaleHealthySnapshot(prevSnapshot, next)) {
        return;
      }
      void fromPoll;
      stateEpochRef.current += 1;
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

      const isOfflineSnapshot =
        next.connectionState === 'control_offline' || Boolean(next.readonlySnapshot);
      const prevScopeKey = prevSnapshot
        ? resolveActiveScopeKey(prevSnapshot, activeScopeKeyRef.current)
        : '';
      const keepPrevCachedSnapshot = shouldKeepPrevOfflineSnapshot({
        prevSnapshot,
        next,
        prevScopeKey,
        currentActiveScopeKey: activeScopeKeyRef.current,
        resetActiveRepo,
      });

      const retainScopeResyncSnapshot =
        !keepPrevCachedSnapshot &&
        shouldRetainScopeResyncSnapshot({
          prevSnapshot,
          next,
          prevScopeKey,
          currentActiveScopeKey: activeScopeKeyRef.current,
          resetActiveRepo,
        });

      const baseNext: AppState = retainScopeResyncSnapshot
        ? applyScopeResyncOverlay(prevSnapshot!, next)
        : {
            ...next,
            ...(isOfflineSnapshot ? { connectionState: 'control_offline', readonlySnapshot: true, controlOnline: false } : {}),
            ...(keepPrevCachedSnapshot
              ? {
                  config: prevSnapshot!.config,
                  tasks: prevSnapshot!.tasks,
                  tasksTruncated: prevSnapshot!.tasksTruncated ?? next.tasksTruncated,
                  occupancies: prevSnapshot!.occupancies,
                  stageSummary: prevSnapshot!.stageSummary ?? next.stageSummary,
                  syncStates: prevSnapshot!.syncStates,
                  dispatchLogs: prevSnapshot!.dispatchLogs,
                  agentStates: prevSnapshot!.agentStates,
                  syncSummary: prevSnapshot!.syncSummary,
                  dependencySummary: prevSnapshot!.dependencySummary,
                  identityMismatches: prevSnapshot!.identityMismatches,
                  channelCursors: prevSnapshot!.channelCursors,
                  channelRuntimeStatus: prevSnapshot!.channelRuntimeStatus,
                  channelPreview: next.channelPreview ?? prevSnapshot!.channelPreview ?? null,
                  taskChannelThreads: prevSnapshot!.taskChannelThreads,
                  pendingQuickReplyThreads: prevSnapshot!.pendingQuickReplyThreads,
                  channelInboxItems: prevSnapshot!.channelInboxItems,
                  channelInboxSummary: prevSnapshot!.channelInboxSummary,
                  factoryConfigDrift: prevSnapshot!.factoryConfigDrift,
                  pendingRebinds: prevSnapshot!.pendingRebinds,
                  lastSyncedAt: prevSnapshot!.lastSyncedAt || 0,
                  centerHostId: next.centerHostId || prevSnapshot!.centerHostId || '',
                  centerNodeId: next.centerNodeId || prevSnapshot!.centerNodeId || '',
                  controlNodeId: next.controlNodeId || prevSnapshot!.controlNodeId || '',
                  clusterId: next.clusterId || prevSnapshot!.clusterId || '',
                  ...(prevSnapshot!.scope !== undefined ? { scope: prevSnapshot!.scope } : {}),
                }
              : {}),
          };

      const mergedNext: AppState = {
        ...baseNext,
        currentConversationId: resolvedConvId,
        workspaceContext:
          shouldPreservePrevContext && !next.workspaceContext
            ? prevSnapshot?.workspaceContext || null
            : next.workspaceContext ?? null,
        sessionRepo:
          shouldPreservePrevContext && !next.sessionRepo
            ? prevSnapshot?.sessionRepo || ''
            : next.sessionRepo || '',
        sessionScopeKey:
          shouldPreservePrevContext && !next.sessionScopeKey
            ? prevSnapshot?.sessionScopeKey || ''
            : next.sessionScopeKey || '',
      };

      if (resolvedConvId && !verifiedConvIdRef.current) {
        verifiedConvIdRef.current = resolvedConvId;
      }

      if (isUiWriteLocked(mergedNext)) {
        writeLockEpochRef.current += 1;
      }
      stateRef.current = mergedNext;
      setState(mergedNext);
      if (isOfflineSnapshot) {
        setErrorMsg('');
      }

      const resolvedScopeKey = resolveActiveScopeKey(
        mergedNext,
        resetActiveRepo ? '' : activeScopeKeyRef.current,
        { fromPoll }
      );
      const matchedRepoEntry = (mergedNext.config?.repos || []).find(
        (r) => resolveEntryScopeKey(r) === resolvedScopeKey
      );
      const effectiveRepo =
        matchedRepoEntry?.repo || resolveActiveRepoFromScope(mergedNext, resolvedScopeKey);
      activeScopeKeyRef.current = resolvedScopeKey;
      setActiveScopeKeyState(resolvedScopeKey);
      activeRepoRef.current = effectiveRepo;

      const focus = mergedNext.initialFocus;
      if (!focus || (!focus.view && !focus.subscriptionId)) {
        consumedInitialFocusRef.current = '';
        return;
      }
      const focusKey = `${focus.scopeKey || ''}|${focus.repo || ''}|${focus.view || ''}|${focus.subscriptionId || ''}`;
      if (focusKey === consumedInitialFocusRef.current) {
        return;
      }

      if (onInitialFocusRef.current(focus, mergedNext)) {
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
    connectInFlightCountRef.current += 1;
    connectInFlightRef.current = true;
    setErrorMsg('');
    let expectedEpoch = ++stateEpochRef.current;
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
      const initialScopeKey = activeScopeKeyRef.current;
      const snapshot = await app.callServerTool({
        name: 'ui_get_state',
        arguments: {
          ...(initialScopeKey ? { scopeKey: initialScopeKey } : {}),
          ...(verifiedConvIdRef.current ? { conversationId: verifiedConvIdRef.current } : {}),
          ...(paneNonceRef.current ? { identifyNonce: paneNonceRef.current } : {}),
        },
      });
      if (expectedEpoch !== stateEpochRef.current) {
        return;
      }
      if (snapshot?.isError) {
        const first = snapshot?.content?.[0];
        const msg = first && first.type === 'text' ? first.text : '';
        throw new Error(msg || '读取初始状态失败');
      }
      const parsed = parseToolResponse<AppState>(snapshot);
      if (parsed?.config) {
        applyNextStateRef.current(parsed);
        const resolvedSk = activeScopeKeyRef.current;
        if (
          parsed.controlMode === 'thin-client' &&
          parsed.connectionState !== 'control_offline' &&
          resolvedSk &&
          (!parsed.activeScopeKey || !hasMatchingWorkspaceScope(parsed, resolvedSk)) &&
          expectedEpoch + 1 === stateEpochRef.current
        ) {
          const followEpoch = stateEpochRef.current;
          expectedEpoch = followEpoch;
          const scopedSnap = await app.callServerTool({
            name: 'ui_get_state',
            arguments: {
              scopeKey: resolvedSk,
              ...(verifiedConvIdRef.current ? { conversationId: verifiedConvIdRef.current } : {}),
              ...(paneNonceRef.current ? { identifyNonce: paneNonceRef.current } : {}),
            },
          });
          if (!scopedSnap?.isError && followEpoch === stateEpochRef.current && resolvedSk === activeScopeKeyRef.current) {
            const scopedParsed = parseToolResponse<AppState>(scopedSnap);
            if (scopedParsed?.config && followEpoch === stateEpochRef.current && resolvedSk === activeScopeKeyRef.current) {
              applyNextStateRef.current(scopedParsed);
            }
          }
        }
      } else {
        throw new Error('未获取到有效插件状态');
      }
    } catch (err: any) {
      if (expectedEpoch !== stateEpochRef.current) {
        return;
      }
      const prev = stateRef.current;
      if (prev) {
        stateEpochRef.current += 1;
        writeLockEpochRef.current += 1;
        const offlineFallback: AppState = {
          ...prev,
          connectionState: 'control_offline',
          readonlySnapshot: true,
          controlOnline: false,
          offlineReason: prev.offlineReason || err?.message || 'CONTROL_UNREACHABLE',
        };
        stateRef.current = offlineFallback;
        setState(offlineFallback);
        setErrorMsg('');
      } else {
        setErrorMsg(err?.message || '连接 MCP App Host 失败');
      }
    } finally {
      connectInFlightCountRef.current = Math.max(0, connectInFlightCountRef.current - 1);
      connectInFlightRef.current = connectInFlightCountRef.current > 0;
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

  const refreshState = React.useCallback(async (opts?: { scopeKey?: string }) => {
    const startScopeKey = activeScopeKeyRef.current;
    const reqScopeKey =
      opts?.scopeKey !== undefined ? String(opts.scopeKey || '').trim() : startScopeKey;
    const reqEpoch = stateEpochRef.current;
    try {
      const res = await callUiTool(
        'ui_get_state',
        reqScopeKey ? { scopeKey: reqScopeKey } : {}
      );
      if (reqEpoch !== stateEpochRef.current || activeScopeKeyRef.current !== startScopeKey) {
        return res;
      }
      if (res?.config) {
        applyNextState(res as AppState);
      }
      return res;
    } catch (err: any) {
      if (reqEpoch !== stateEpochRef.current || activeScopeKeyRef.current !== startScopeKey) {
        return stateRef.current;
      }
      const prev = stateRef.current;
      if (prev) {
        stateEpochRef.current += 1;
        writeLockEpochRef.current += 1;
        const offlineFallback: AppState = {
          ...prev,
          connectionState: 'control_offline',
          readonlySnapshot: true,
          controlOnline: false,
          offlineReason: prev.offlineReason || err?.message || 'CONTROL_UNREACHABLE',
        };
        stateRef.current = offlineFallback;
        setState(offlineFallback);
        return offlineFallback;
      }
      throw err;
    }
  }, [callUiTool, applyNextState]);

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

  const isNativeSidebar = state?.hostInfo?.capabilities?.uiSurface === 'native-sidebar';

  const workspaceLocalPathForRepo = (targetScopeOrRepo: string) => {
    const byScope = repos.find((r) => resolveEntryScopeKey(r) === targetScopeOrRepo);
    const byRepo =
      !byScope && !isAmbiguousRepoSlug(repos, targetScopeOrRepo)
        ? repos.find((r) => r.repo === targetScopeOrRepo)
        : undefined;
    const cfg = byScope || byRepo;
    if (cfg?.localPath) return cfg.localPath;
    if (state?.workspaceContext?.scopeKey) {
      return state.workspaceContext.scopeKey === targetScopeOrRepo
        ? state.workspaceContext.localPath || ''
        : '';
    }
    if (
      state?.workspaceContext?.repo === targetScopeOrRepo &&
      !isAmbiguousRepoSlug(repos, targetScopeOrRepo)
    ) {
      return state.workspaceContext.localPath || '';
    }
    return '';
  };

  return {
    state,
    activeScopeKey,
    setActiveScopeKey,
    activeScopeKeyRef,
    activeRepo,
    setActiveRepo,
    activeRepoRef,
    errorMsg,
    setErrorMsg,
    busyMsg,
    beginBusy,
    endBusy,
    retryingConnect,
    handleRetryConnect,
    repos,
    hasRepos,
    canMessageConversation,
    thisWindow,
    isNativeSidebar,
    appRef,
    stateRef,
    paneNonceRef,
    paneIdentifiedConvRef,
    setPaneIdentifiedConv,
    verifiedConvIdRef,
    stateEpochRef,
    writeLockEpochRef,
    dispatchTogglingRef,
    busyOpsCountRef,
    pollInFlightRef,
    connectInFlightRef,
    callUiTool,
    openExternalUrl,
    applyNextState,
    refreshState,
    handleChannelHealthSync,
    workspaceLocalPathForRepo,
  };
}
