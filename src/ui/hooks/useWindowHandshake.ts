import * as React from 'react';
import type { App as McpExtApp } from '@modelcontextprotocol/ext-apps';
import type {
  AppState,
  BindWindowTarget,
  BindingWaitState,
  PendingRebindRecord,
} from '@/types';
import {
  buildMemberBindTarget,
  buildRoleBindTarget,
  findWindowAssignments,
  isMemberWindowBound,
  type ThisWindowInfo,
} from '@/lib/status';
import { isUiWriteLocked, resolveEntryScopeKey } from '@/lib/scope';
import {
  buildUnbindContextFromState,
  formatRoleAlreadyBoundError,
  getPerRoleBindGuard,
} from '@/lib/per-role-bind-guard';
import { generatePaneNonce } from './useMcpSession';
import {
  HANDSHAKE_WAIT_WINDOW_MS,
  HANDSHAKE_SLOW_HINT_MS,
  HANDSHAKE_SLOW_HINT_TEXT,
  MAX_HANDSHAKE_TRANSIENT_RETRIES,
  HANDSHAKE_TRANSIENT_RETRY_DELAYS_MS,
  buildBindHandshakePrompt,
  buildIdentifyHandshakePrompt,
  executeResolvePendingRebind,
  executeSwitchWindowMode,
  executeUnbindWindow,
} from './handshakeWaitHelpers';
import {
  startBindWaitSession,
  startIdentifyWaitSession,
} from './handshakeSessionRunners';

export {
  HANDSHAKE_WAIT_WINDOW_MS,
  HANDSHAKE_SLOW_HINT_MS,
  HANDSHAKE_SLOW_HINT_TEXT,
  MAX_HANDSHAKE_TRANSIENT_RETRIES,
  HANDSHAKE_TRANSIENT_RETRY_DELAYS_MS,
  buildBindHandshakePrompt,
  buildIdentifyHandshakePrompt,
};

export interface UseWindowHandshakeParams {
  state: AppState | null;
  stateRef?: React.MutableRefObject<AppState | null>;
  writeLockEpochRef?: React.MutableRefObject<number>;
  activeScopeKey?: string;
  activeRepo: string;
  thisWindow: ThisWindowInfo;
  appRef: React.MutableRefObject<McpExtApp | null>;
  paneNonceRef: React.MutableRefObject<string>;
  paneIdentifiedConvRef: React.MutableRefObject<{ convId: string; identifiedAt: number } | null>;
  verifiedConvIdRef: React.MutableRefObject<string>;
  setPaneIdentifiedConv: (val: { convId: string; identifiedAt: number } | null) => void;
  setErrorMsg: (msg: string) => void;
  setChangingRepo: (val: boolean) => void;
  onOpenRoleDetailById: (subId: string) => void;
  onCloseActivitySheet: () => void;
  beginBusy: (label: string) => number;
  endBusy: (id: number) => void;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  applyNextState: (
    next: AppState,
    opts?: { allowClearConversationId?: boolean; resetActiveRepo?: boolean; fromPoll?: boolean }
  ) => void;
  toast: (opts: any) => void;
}

export function useWindowHandshake({
  state,
  stateRef,
  writeLockEpochRef,
  activeScopeKey = '',
  activeRepo,
  thisWindow,
  appRef,
  paneNonceRef,
  paneIdentifiedConvRef,
  verifiedConvIdRef,
  setPaneIdentifiedConv,
  setErrorMsg,
  setChangingRepo,
  onOpenRoleDetailById,
  onCloseActivitySheet,
  beginBusy,
  endBusy,
  callUiTool,
  applyNextState,
  toast,
}: UseWindowHandshakeParams) {
  const [bindTarget, setBindTarget] = React.useState<BindWindowTarget | null>(null);
  const [bindPaneUnavailable, setBindPaneUnavailable] = React.useState<boolean>(false);
  const [bindingWait, setBindingWait] = React.useState<BindingWaitState | null>(null);
  const [bindingSlow, setBindingSlow] = React.useState<boolean>(false);
  const [identifyWait, setIdentifyWait] = React.useState<{ startedAt: number; nonce: string } | null>(
    null
  );
  const [identifySlow, setIdentifySlow] = React.useState<boolean>(false);
  const [pendingIdentifyNonce, setPendingIdentifyNonce] = React.useState<string>('');
  const [recheckingIdentify, setRecheckingIdentify] = React.useState<boolean>(false);

  const setPaneIdentifiedConvRef = React.useRef(setPaneIdentifiedConv);
  setPaneIdentifiedConvRef.current = setPaneIdentifiedConv;
  const setErrorMsgRef = React.useRef(setErrorMsg);
  setErrorMsgRef.current = setErrorMsg;
  const setChangingRepoRef = React.useRef(setChangingRepo);
  setChangingRepoRef.current = setChangingRepo;
  const onOpenRoleDetailByIdRef = React.useRef(onOpenRoleDetailById);
  onOpenRoleDetailByIdRef.current = onOpenRoleDetailById;
  const onCloseActivitySheetRef = React.useRef(onCloseActivitySheet);
  onCloseActivitySheetRef.current = onCloseActivitySheet;
  const prevWindowConvIdRef = React.useRef<string>(thisWindow.convId);
  const activeScopeKeyRef = React.useRef<string>(activeScopeKey);
  activeScopeKeyRef.current = activeScopeKey;
  const latestStateRef = React.useRef<AppState | null>(state);
  latestStateRef.current = state;
  const isWriteLockedNow = React.useCallback(
    () => isUiWriteLocked(stateRef?.current ?? latestStateRef.current),
    [stateRef]
  );
  const getWriteLockEpoch = React.useCallback(
    () => writeLockEpochRef?.current ?? 0,
    [writeLockEpochRef]
  );
  // Precheck, send-ack, and long-poll waits can outlive both the lock and its recovery.
  const identifyAttemptRef = React.useRef(0);
  const bindAttemptRef = React.useRef(0);
  const writeLocked = isUiWriteLocked(state);
  React.useEffect(() => {
    if (writeLocked) {
      identifyAttemptRef.current += 1;
      bindAttemptRef.current += 1;
      setIdentifyWait(null);
      setBindingWait(null);
    }
  }, [writeLocked]);

  const applyIdentifiedWindowState = React.useCallback(
    (
      finalState: AppState,
      matchedConvId: string,
      identifiedAt: number,
      { showToast = true } = {}
    ) => {
      const nextIdentified = {
        convId: matchedConvId,
        identifiedAt: Number(identifiedAt || Date.now()),
      };
      paneIdentifiedConvRef.current = nextIdentified;
      verifiedConvIdRef.current = matchedConvId;
      setPaneIdentifiedConvRef.current(nextIdentified);
      setChangingRepoRef.current(false);
      setIdentifyWait(null);
      setPendingIdentifyNonce('');
      applyNextState(finalState, {
        allowClearConversationId: true,
        resetActiveRepo: true,
      });
      if (showToast) {
        const title =
          finalState.conversationTitles?.[matchedConvId] || matchedConvId.slice(0, 8);
        toast({
          title: '已识别本窗口',
          description: `当前对话: ${title}`,
        });
      }
    },
    [applyNextState, toast]
  );

  const probeIdentifyNonce = React.useCallback(
    async (
      nonce: string,
      { isCancelled = () => false, showToast = true } = {}
    ): Promise<{ matched: boolean; state: AppState | null }> => {
      const cleanNonce = String(nonce || '').trim();
      if (!cleanNonce) return { matched: false, state: null };

      const next = (await callUiTool('ui_get_state', {
        identifyNonce: cleanNonce,
        ...(activeScopeKeyRef.current ? { scopeKey: activeScopeKeyRef.current } : {}),
      })) as AppState | null;
      if (isCancelled() || !next?.config || isUiWriteLocked(next)) {
        return { matched: false, state: next };
      }

      const ns = next.identifiedSession;
      const matchedConvId =
        ns && ns.nonce === cleanNonce && ns.conversationId ? ns.conversationId : '';
      if (!matchedConvId) {
        return { matched: false, state: next };
      }

      let finalState = next;
      try {
        const fresh = (await callUiTool('ui_get_state', {
          conversationId: matchedConvId,
          identifyNonce: cleanNonce,
          ...(activeScopeKeyRef.current ? { scopeKey: activeScopeKeyRef.current } : {}),
        })) as AppState | null;
        if (isCancelled() || (fresh?.config && isUiWriteLocked(fresh))) {
          return { matched: false, state: fresh || next };
        }
        if (fresh?.config) {
          finalState = fresh;
        }
      } catch {
        // Fall back to already fetched snapshot
      }
      if (isCancelled() || isUiWriteLocked(finalState)) {
        return { matched: false, state: finalState };
      }

      applyIdentifiedWindowState(
        finalState,
        matchedConvId,
        Number(ns?.identifiedAt || Date.now()),
        { showToast }
      );
      return { matched: true, state: finalState };
    },
    [callUiTool, applyIdentifiedWindowState]
  );

  // Clear pendingIdentifyNonce & stop stale waits when host window identity changes
  React.useEffect(() => {
    const prevConvId = prevWindowConvIdRef.current;
    prevWindowConvIdRef.current = thisWindow.convId;
    if (!prevConvId && thisWindow.convId && pendingIdentifyNonce) {
      setPendingIdentifyNonce('');
      if (!identifyWait) {
        const title =
          state?.conversationTitles?.[thisWindow.convId] || thisWindow.convId.slice(0, 8);
        toast({
          title: '已识别本窗口',
          description: `当前对话: ${title}`,
        });
      }
    }
    if (prevConvId !== thisWindow.convId) {
      if (identifyWait && thisWindow.convId) {
        setIdentifyWait(null);
      }
      if (bindingWait && prevConvId && thisWindow.convId !== prevConvId) {
        setBindingWait(null);
      }
    }
  }, [
    thisWindow.convId,
    pendingIdentifyNonce,
    identifyWait,
    bindingWait,
    state?.conversationTitles,
    toast,
  ]);

  // Event-driven long-polling while waiting for conversation handshake binding
  React.useEffect(() => {
    if (!bindingWait) {
      setBindingSlow(false);
      return;
    }
    if (isWriteLockedNow()) {
      setBindingWait(null);
      setBindingSlow(false);
      return;
    }
    let cancelled = false;
    const waitAttempt = bindAttemptRef.current;
    const startLockEpoch = getWriteLockEpoch();
    const stop = startBindWaitSession({
      bindingWait,
      isCancelled: () =>
        cancelled ||
        waitAttempt !== bindAttemptRef.current ||
        isWriteLockedNow() ||
        getWriteLockEpoch() !== startLockEpoch,
      activeScopeKeyRef,
      paneNonceRef,
      paneIdentifiedConvRef,
      verifiedConvIdRef,
      setPaneIdentifiedConv: (val) => setPaneIdentifiedConvRef.current(val),
      setBindingWait,
      setBindingSlow,
      setErrorMsg: (msg) => setErrorMsgRef.current(msg),
      callUiTool,
      applyNextState,
      toast,
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [bindingWait, callUiTool, applyNextState, toast, isWriteLockedNow, getWriteLockEpoch]);

  // Event-driven long-polling while waiting for current window identification
  React.useEffect(() => {
    if (!identifyWait) {
      setIdentifySlow(false);
      return;
    }
    if (isWriteLockedNow()) {
      setIdentifyWait(null);
      setIdentifySlow(false);
      return;
    }
    let cancelled = false;
    const waitAttempt = identifyAttemptRef.current;
    const startLockEpoch = getWriteLockEpoch();
    const stop = startIdentifyWaitSession({
      identifyWait,
      isCancelled: () =>
        cancelled ||
        waitAttempt !== identifyAttemptRef.current ||
        isWriteLockedNow() ||
        getWriteLockEpoch() !== startLockEpoch,
      activeScopeKeyRef,
      setIdentifyWait,
      setIdentifySlow,
      setErrorMsg: (msg) => setErrorMsgRef.current(msg),
      callUiTool,
      applyNextState,
      applyIdentifiedWindowState,
      probeIdentifyNonce,
      toast,
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [identifyWait, callUiTool, applyNextState, applyIdentifiedWindowState, probeIdentifyNonce, toast, isWriteLockedNow, getWriteLockEpoch]);

  const thisWindowHasRole = React.useMemo(
    () =>
      findWindowAssignments(
        state?.config.subscriptions || [],
        thisWindow.convId,
        state?.localNodeId || '',
        state?.controlMode === 'thin-client',
        state?.hostInfo?.id || ''
      ).length > 0,
    [state?.config.subscriptions, state?.localNodeId, state?.controlMode, state?.hostInfo?.id, thisWindow.convId]
  );

  const currentWindowOccupiedBy = React.useMemo(() => {
    if (!bindTarget || !thisWindow.convId) return '';
    const assignments = findWindowAssignments(
      state?.config.subscriptions || [],
      thisWindow.convId,
      state?.localNodeId || '',
      state?.controlMode === 'thin-client',
      state?.hostInfo?.id || ''
    ).filter(
      (a) =>
        !(
          a.sub.id === bindTarget.subscriptionId &&
          (a.member?.memberId || '') === bindTarget.memberId
        )
    );
    return assignments
      .map((a) => {
        const subScope = resolveEntryScopeKey(a.sub);
        const sameScope = activeScopeKey ? subScope === activeScopeKey : a.sub.repo === activeRepo;
        return `${!sameScope ? `${a.sub.repo} ` : ''}${a.label}`;
      })
      .join('、');
  }, [bindTarget, thisWindow.convId, state?.config.subscriptions, state?.localNodeId, state?.controlMode, activeScopeKey, activeRepo]);

  const openBindDialog = (target: BindWindowTarget) => {
    setBindPaneUnavailable(false);
    setBindTarget(target);
  };

  const openBindForSubscription = React.useCallback(
    (subscriptionId: string) => {
      const sub = (state?.config.subscriptions || []).find((s) => s.id === subscriptionId);
      if (!sub) return;
      onCloseActivitySheetRef.current();
      if (sub.routeMode === 'pool') {
        const targetMember =
          (sub.poolMembers || []).find(
            (m) => m.enabled !== false && m.windowMode !== 'ephemeral' && !isMemberWindowBound(m)
          ) || sub.poolMembers?.[0];
        if (targetMember) {
          setBindPaneUnavailable(false);
          setBindTarget(buildMemberBindTarget(sub, targetMember));
        } else {
          onOpenRoleDetailByIdRef.current(sub.id);
        }
        return;
      }
      setBindPaneUnavailable(false);
      setBindTarget(buildRoleBindTarget(sub));
    },
    [state?.config.subscriptions]
  );

  const handleSwitchWindowMode = React.useCallback(
    (
      target: BindWindowTarget,
      windowMode: 'ephemeral' | 'bound',
      conversationId = '',
      convTitle = ''
    ) => {
      if (isWriteLockedNow()) return Promise.resolve();
      const attempt = bindAttemptRef.current;
      const startLockEpoch = getWriteLockEpoch();
      return executeSwitchWindowMode({
        target,
        windowMode,
        conversationId,
        convTitle,
        callUiTool,
        applyNextState,
        toast,
        setErrorMsg: setErrorMsgRef.current,
        clearBindTarget: () => {
          setBindTarget(null);
          setBindPaneUnavailable(false);
        },
        isStale: () =>
          attempt !== bindAttemptRef.current ||
          isWriteLockedNow() ||
          getWriteLockEpoch() !== startLockEpoch,
      });
    },
    [isWriteLockedNow, getWriteLockEpoch, callUiTool, applyNextState, toast]
  );

  const handleUnbind = React.useCallback(
    (target: BindWindowTarget) => {
      if (isWriteLockedNow()) return Promise.resolve();
      const attempt = bindAttemptRef.current;
      const startLockEpoch = getWriteLockEpoch();
      const curState = stateRef?.current ?? latestStateRef.current;
      return executeUnbindWindow({
        target,
        unbindContext: buildUnbindContextFromState(curState),
        callUiTool,
        applyNextState,
        toast,
        setErrorMsg: setErrorMsgRef.current,
        beginBusy,
        endBusy,
        isStale: () =>
          attempt !== bindAttemptRef.current ||
          isWriteLockedNow() ||
          getWriteLockEpoch() !== startLockEpoch,
      });
    },
    [isWriteLockedNow, getWriteLockEpoch, stateRef, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleResolvePendingRebind = React.useCallback(
    (record: PendingRebindRecord, action: 'apply' | 'cancel') => {
      if (isWriteLockedNow()) return Promise.resolve();
      const attempt = bindAttemptRef.current;
      const startLockEpoch = getWriteLockEpoch();
      return executeResolvePendingRebind({
        record, action, callUiTool, applyNextState, toast,
        setErrorMsg: setErrorMsgRef.current, beginBusy, endBusy,
        isStale: () =>
          attempt !== bindAttemptRef.current ||
          isWriteLockedNow() ||
          getWriteLockEpoch() !== startLockEpoch,
      });
    },
    [isWriteLockedNow, getWriteLockEpoch, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleSwitchThisWindowRole = React.useCallback(
    async (_from: BindWindowTarget | null, to: BindWindowTarget) => {
      if (isWriteLockedNow() || !thisWindow.convId) return;
      await handleSwitchWindowMode(to, 'bound', thisWindow.convId).catch(() => {});
    },
    [isWriteLockedNow, thisWindow.convId, handleSwitchWindowMode]
  );

  const recheckIdentifyWindow = React.useCallback(async () => {
    if (isWriteLockedNow()) return;
    setErrorMsgRef.current('');
    const nonce = paneNonceRef.current || pendingIdentifyNonce;
    if (!nonce || !appRef.current || recheckingIdentify) return;
    const attempt = identifyAttemptRef.current;
    const startLockEpoch = getWriteLockEpoch();
    const isCancelled = () =>
      attempt !== identifyAttemptRef.current ||
      isWriteLockedNow() ||
      getWriteLockEpoch() !== startLockEpoch;
    setRecheckingIdentify(true);
    try {
      const res = await probeIdentifyNonce(nonce, { isCancelled });
      if (isCancelled()) return;
      if (res.state?.config && isUiWriteLocked(res.state)) {
        applyNextState(res.state, { fromPoll: true });
        return;
      }
      if (!res.matched) {
        toast({
          title: '尚未检测到识别结果',
          description: '当前对话可能仍在处理中，后台会继续自动检查',
        });
      }
    } catch (err: any) {
      if (isCancelled()) return;
      toast({
        variant: 'destructive',
        title: '检查识别状态失败',
        description: err?.message || '请稍后重试',
      });
    } finally {
      setRecheckingIdentify(false);
    }
  }, [isWriteLockedNow, getWriteLockEpoch, pendingIdentifyNonce, recheckingIdentify, probeIdentifyNonce, applyNextState, toast]);

  const startIdentifyWindow = React.useCallback(async () => {
    if (isWriteLockedNow()) return;
    setErrorMsgRef.current('');
    const app = appRef.current;
    if (!app) {
      toast({
        variant: 'destructive',
        title: '无法识别本窗口',
        description: '当前不在活跃对话中，无法识别',
      });
      return;
    }
    const attempt = ++identifyAttemptRef.current;
    const startLockEpoch = getWriteLockEpoch();
    const isCancelled = () =>
      attempt !== identifyAttemptRef.current ||
      isWriteLockedNow() ||
      getWriteLockEpoch() !== startLockEpoch;
    if (!thisWindow.convId && paneNonceRef.current) {
      try {
        const precheck = await probeIdentifyNonce(paneNonceRef.current, { isCancelled });
        if (isCancelled()) return;
        if (isUiWriteLocked(precheck.state)) {
          if (precheck.state?.config) applyNextState(precheck.state, { fromPoll: true });
          return;
        }
        if (precheck.matched) return;
      } catch {
        // Fall through to sending a handshake message
      }
    }
    if (isCancelled()) return;
    try {
      const nonce =
        !thisWindow.convId && paneNonceRef.current ? paneNonceRef.current : generatePaneNonce();
      paneNonceRef.current = nonce;
      const identifyText = buildIdentifyHandshakePrompt(nonce);
      const sendRes = await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: identifyText }],
      });
      if (isCancelled()) return;
      if (!sendRes?.isError) {
        if (!thisWindow.convId) {
          setPendingIdentifyNonce(nonce);
        }
        setBindingWait(null);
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
    if (isCancelled()) return;
    toast({
      variant: 'destructive',
      title: '无法识别本窗口',
      description: '当前不在活跃对话中，无法识别',
    });
  }, [isWriteLockedNow, getWriteLockEpoch, thisWindow.convId, probeIdentifyNonce, applyNextState, toast]);

  const startBindCurrentHandshake = React.useCallback(
    async (target: BindWindowTarget) => {
      if (isWriteLockedNow()) return;
      setErrorMsgRef.current('');
      if ((thisWindow.source === 'host' || thisWindow.source === 'identified') && thisWindow.convId) {
        setIdentifyWait(null);
        setBindingWait(null);
        await handleSwitchWindowMode(target, 'bound', thisWindow.convId);
        return;
      }

      if (getPerRoleBindGuard(target).isBoundPerRole) {
        const msg = formatRoleAlreadyBoundError({
          code: 'ROLE_ALREADY_BOUND',
          role: target.role,
          subscriptionId: target.subscriptionId,
          boundNodeId: target.boundNodeId || target.nodeId,
          boundHostId: target.boundHostId || target.hostId,
          boundWindow: target.currentConvId ? target.currentConvId.slice(0, 8) : '',
        });
        setErrorMsgRef.current(msg);
        toast({ variant: 'destructive', title: '设置窗口失败', description: msg });
        return;
      }

      const attempt = ++bindAttemptRef.current;
      const startLockEpoch = getWriteLockEpoch();
      const isCancelled = () =>
        attempt !== bindAttemptRef.current ||
        isWriteLockedNow() ||
        getWriteLockEpoch() !== startLockEpoch;

      const app = appRef.current;
      if (app) {
        try {
          const nonce = paneNonceRef.current || generatePaneNonce();
          paneNonceRef.current = nonce;
          const handshakeText = buildBindHandshakePrompt(target, nonce);
          const sendRes = await app.sendMessage({
            role: 'user',
            content: [{ type: 'text', text: handshakeText }],
          });
          if (isCancelled()) return;
          if (!sendRes?.isError) {
            setBindTarget(null);
            setBindPaneUnavailable(false);
            setIdentifyWait(null);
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

      if (isCancelled()) return;
      setBindPaneUnavailable(true);
      setBindTarget(target);
      toast('当前不在活跃对话中，请从列表选择一个已有对话');
    },
    [isWriteLockedNow, getWriteLockEpoch, thisWindow, handleSwitchWindowMode, toast]
  );

  return {
    bindTarget,
    setBindTarget,
    bindPaneUnavailable,
    setBindPaneUnavailable,
    bindingWait,
    setBindingWait,
    bindingSlow,
    identifyWait,
    setIdentifyWait,
    identifySlow,
    pendingIdentifyNonce,
    recheckingIdentify,
    thisWindowHasRole,
    currentWindowOccupiedBy,
    openBindDialog,
    openBindForSubscription,
    handleSwitchWindowMode,
    handleUnbind,
    handleResolvePendingRebind,
    handleSwitchThisWindowRole,
    startIdentifyWindow,
    recheckIdentifyWindow,
    startBindCurrentHandshake,
  };
}
