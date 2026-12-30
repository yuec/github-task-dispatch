import type * as React from 'react';
import type { AppState, BindingWaitState } from '@/types';
import { isUiWriteLocked } from '@/lib/scope';
import {
  HANDSHAKE_WAIT_WINDOW_MS,
  type HandshakeWaitResponse,
  type MatchBindingResult,
  createCancelableSleep,
  matchBindingFromState,
  notifyHandshakeWaitCancelled,
  notifyPendingOrNoopBind,
  runHandshakeWaitLoop,
  startSlowHintTimer,
} from './handshakeWaitHelpers';

export interface BindWaitSessionParams {
  bindingWait: BindingWaitState;
  isCancelled: () => boolean;
  activeScopeKeyRef: React.MutableRefObject<string>;
  paneNonceRef: React.MutableRefObject<string>;
  paneIdentifiedConvRef: React.MutableRefObject<{ convId: string; identifiedAt: number } | null>;
  verifiedConvIdRef: React.MutableRefObject<string>;
  setPaneIdentifiedConv: (val: { convId: string; identifiedAt: number } | null) => void;
  setBindingWait: (val: BindingWaitState | null) => void;
  setBindingSlow: (val: boolean) => void;
  setErrorMsg: (msg: string) => void;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  applyNextState: (
    next: AppState,
    opts?: { allowClearConversationId?: boolean; resetActiveRepo?: boolean; fromPoll?: boolean }
  ) => void;
  toast: (opts: any) => void;
}

export function startBindWaitSession({
  bindingWait,
  isCancelled,
  activeScopeKeyRef,
  paneNonceRef,
  paneIdentifiedConvRef,
  verifiedConvIdRef,
  setPaneIdentifiedConv,
  setBindingWait,
  setBindingSlow,
  setErrorMsg,
  callUiTool,
  applyNextState,
  toast,
}: BindWaitSessionParams): () => void {
  const retrySleep = createCancelableSleep(isCancelled);
  const slowTimer = startSlowHintTimer(
    bindingWait.startedAt,
    setBindingSlow,
    '仍在等待对话绑定',
    toast,
    isCancelled
  );

  const completeMatchedBinding = async (next: AppState, match: MatchBindingResult): Promise<boolean> => {
    if (isCancelled()) return true;
    if (isUiWriteLocked(next)) {
      setBindingWait(null);
      applyNextState(next, { fromPoll: true });
      return true;
    }
    if (match.pending || match.noop) {
      setBindingWait(null);
      applyNextState(next);
      notifyPendingOrNoopBind(match, toast);
      return true;
    }
    const finalId = match.conversationId;
    let finalState = next;
    if (finalId && !verifiedConvIdRef.current) {
      const nextIdentified = {
        convId: finalId,
        identifiedAt: Number(next.lastBindEvent?.boundAt || Date.now()),
      };
      if (next.currentConversationId !== finalId) {
        try {
          const fresh = (await callUiTool('ui_get_state', {
            conversationId: finalId,
            identifyNonce: paneNonceRef.current,
            ...(activeScopeKeyRef.current ? { scopeKey: activeScopeKeyRef.current } : {}),
          })) as AppState | null;
          if (isCancelled()) return true;
          if (fresh?.config && isUiWriteLocked(fresh)) {
            setBindingWait(null);
            applyNextState(fresh, { fromPoll: true });
            return true;
          }
          if (fresh?.config) {
            finalState = fresh;
          }
        } catch {
          finalState = next;
        }
      }
      if (isCancelled()) return true;
      paneIdentifiedConvRef.current = nextIdentified;
      verifiedConvIdRef.current = finalId;
      setPaneIdentifiedConv(nextIdentified);
    }
    if (isCancelled()) return true;
    setBindingWait(null);
    applyNextState(finalState);
    const title = finalState.conversationTitles?.[finalId] || finalId.slice(0, 8);
    toast({
      title: '窗口绑定成功',
      description: `${bindingWait.unitLabel} 已绑定到窗口「${title}」`,
    });
    return true;
  };

  const failBindingCancelled = (res: HandshakeWaitResponse) => {
    setBindingWait(null);
    if (isCancelled()) return;
    notifyHandshakeWaitCancelled(res, {
      kindLabel: '绑定',
      supersededDesc: '当前窗口等待已让位，后台将继续同步最新状态',
      retryHint: '请重试或点右上角同步刷新',
      toast,
    });
  };

  void runHandshakeWaitLoop({
    isCancelled,
    callWait: () =>
      callUiTool('ui_wait_handshake', {
        action: 'bind',
        subscriptionId: bindingWait.subscriptionId,
        memberId: bindingWait.memberId,
        prevConvId: bindingWait.prevConvId,
        startedAt: bindingWait.startedAt,
        nonce: paneNonceRef.current || undefined,
        waitTimeoutMs: HANDSHAKE_WAIT_WINDOW_MS,
        ...(activeScopeKeyRef.current ? { scopeKey: activeScopeKeyRef.current } : {}),
      }) as Promise<HandshakeWaitResponse | null>,
    onWaitResponse: async (res) => {
      if (isCancelled()) return true;
      if (res?.state?.config && isUiWriteLocked(res.state)) {
        setBindingWait(null);
        applyNextState(res.state, { fromPoll: true });
        return true;
      }
      if (res?.state?.config) {
        const next = res.state;
        const match = matchBindingFromState(
          next,
          bindingWait,
          Boolean(res.matched),
          res.conversationId || '',
          Boolean(res.pending),
          res.pendingRebind || null,
          Boolean(res.noop)
        );
        if (match.matched) {
          return completeMatchedBinding(next, match);
        }
        if (!isCancelled()) applyNextState(next, { fromPoll: true });
      } else if (res?.matched && (res.pending || res.noop)) {
        if (isCancelled()) return true;
        setBindingWait(null);
        notifyPendingOrNoopBind(res, toast);
        return true;
      }
      return false;
    },
    recheckTruthSource: async () => {
      const fresh = (await callUiTool(
        'ui_get_state',
        activeScopeKeyRef.current ? { scopeKey: activeScopeKeyRef.current } : {}
      )) as AppState | null;
      if (isCancelled()) return true;
      if (fresh?.config && isUiWriteLocked(fresh)) {
        setBindingWait(null);
        applyNextState(fresh, { fromPoll: true });
        return true;
      }
      if (fresh?.config) {
        const match = matchBindingFromState(fresh, bindingWait);
        if (match.matched) {
          return completeMatchedBinding(fresh, match);
        }
        if (!isCancelled()) applyNextState(fresh, { fromPoll: true });
      }
      return false;
    },
    onSupersededOrNonTransientCancel: failBindingCancelled,
    onExhaustedCancel: failBindingCancelled,
    onExhaustedError: (err: any) => {
      setBindingWait(null);
      if (isCancelled()) return;
      const msg = err?.message || '等待窗口绑定时连接中断，请重试';
      setErrorMsg(msg);
      toast({
        variant: 'destructive',
        title: '绑定等待中断',
        description: `${msg}（请重试或点右上角同步刷新）`,
      });
    },
    sleepWithCancel: retrySleep.sleep,
  });

  return () => {
    retrySleep.cancel();
    if (slowTimer) clearTimeout(slowTimer);
  };
}

export interface IdentifyWaitSessionParams {
  identifyWait: { startedAt: number; nonce: string };
  isCancelled: () => boolean;
  activeScopeKeyRef: React.MutableRefObject<string>;
  setIdentifyWait: (val: { startedAt: number; nonce: string } | null) => void;
  setIdentifySlow: (val: boolean) => void;
  setErrorMsg: (msg: string) => void;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  applyNextState: (
    next: AppState,
    opts?: { allowClearConversationId?: boolean; resetActiveRepo?: boolean; fromPoll?: boolean }
  ) => void;
  applyIdentifiedWindowState: (
    finalState: AppState,
    matchedConvId: string,
    identifiedAt: number,
    opts?: { showToast?: boolean }
  ) => void;
  probeIdentifyNonce: (
    nonce: string,
    opts?: { isCancelled?: () => boolean; showToast?: boolean }
  ) => Promise<{ matched: boolean; state: AppState | null }>;
  toast: (opts: any) => void;
}

export function startIdentifyWaitSession({
  identifyWait,
  isCancelled,
  activeScopeKeyRef,
  setIdentifyWait,
  setIdentifySlow,
  setErrorMsg,
  callUiTool,
  applyNextState,
  applyIdentifiedWindowState,
  probeIdentifyNonce,
  toast,
}: IdentifyWaitSessionParams): () => void {
  const retrySleep = createCancelableSleep(isCancelled);
  const slowTimer = startSlowHintTimer(
    identifyWait.startedAt,
    setIdentifySlow,
    '仍在等待对话识别',
    toast,
    isCancelled
  );

  const failIdentifyCancelled = (res: HandshakeWaitResponse) => {
    setIdentifyWait(null);
    if (isCancelled()) return;
    notifyHandshakeWaitCancelled(res, {
      kindLabel: '识别',
      supersededDesc: '当前窗口等待已让位，后台将继续检查识别结果',
      retryHint: '可点击重新检查状态或重试',
      toast,
    });
  };

  void runHandshakeWaitLoop({
    isCancelled,
    callWait: () =>
      callUiTool('ui_wait_handshake', {
        action: 'identify',
        nonce: identifyWait.nonce,
        startedAt: identifyWait.startedAt,
        waitTimeoutMs: HANDSHAKE_WAIT_WINDOW_MS,
        ...(activeScopeKeyRef.current ? { scopeKey: activeScopeKeyRef.current } : {}),
      }) as Promise<HandshakeWaitResponse | null>,
    onWaitResponse: async (res) => {
      if (isCancelled()) return true;
      if (res?.state?.config && isUiWriteLocked(res.state)) {
        setIdentifyWait(null);
        applyNextState(res.state, { fromPoll: true });
        return true;
      }
      if (res?.matched && res?.state?.config) {
        const ns = res.state.identifiedSession;
        const matchedConvId =
          ns && ns.nonce === identifyWait.nonce && ns.conversationId ? ns.conversationId : '';
        if (matchedConvId && !isCancelled()) {
          applyIdentifiedWindowState(
            res.state,
            matchedConvId,
            Number(ns?.identifiedAt || Date.now())
          );
          return true;
        }
      }
      if (res?.state?.config && !isCancelled()) {
        applyNextState(res.state, { fromPoll: true });
      }
      return false;
    },
    recheckTruthSource: async () => {
      const probeRes = await probeIdentifyNonce(identifyWait.nonce, {
        isCancelled,
      });
      if (isCancelled()) return true;
      if (probeRes.state?.config && isUiWriteLocked(probeRes.state)) {
        setIdentifyWait(null);
        applyNextState(probeRes.state, { fromPoll: true });
        return true;
      }
      if (probeRes.matched) return true;
      if (probeRes.state?.config && !isCancelled()) {
        applyNextState(probeRes.state, { fromPoll: true });
      }
      return false;
    },
    onSupersededOrNonTransientCancel: failIdentifyCancelled,
    onExhaustedCancel: failIdentifyCancelled,
    onExhaustedError: (err: any) => {
      setIdentifyWait(null);
      if (isCancelled()) return;
      const msg = err?.message || '等待窗口识别时连接中断，请重试';
      setErrorMsg(msg);
      toast({
        variant: 'destructive',
        title: '识别等待中断',
        description: `${msg}（可点击重新检查状态或重试）`,
      });
    },
    sleepWithCancel: retrySleep.sleep,
  });

  return () => {
    retrySleep.cancel();
    if (slowTimer) clearTimeout(slowTimer);
  };
}
