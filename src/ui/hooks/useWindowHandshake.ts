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
import { resolveEntryScopeKey } from '@/lib/scope';
import { isControlWritePending, WAVE2_READONLY_HINT } from '@/lib/utils';
import { generatePaneNonce } from './useMcpSession';
import {
  HANDSHAKE_WAIT_WINDOW_MS,
  HANDSHAKE_SLOW_HINT_MS,
  HANDSHAKE_SLOW_HINT_TEXT,
  MAX_HANDSHAKE_TRANSIENT_RETRIES,
  HANDSHAKE_TRANSIENT_RETRY_DELAYS_MS,
  type HandshakeWaitResponse,
  type MatchBindingResult,
  buildBindHandshakePrompt,
  buildIdentifyHandshakePrompt,
  createCancelableSleep,
  executeResolvePendingRebind,
  matchBindingFromState,
  notifyHandshakeWaitCancelled,
  notifyPendingOrNoopBind,
  runHandshakeWaitLoop,
  startSlowHintTimer,
} from './handshakeWaitHelpers';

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
      if (isCancelled() || !next?.config) {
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
        if (!isCancelled() && fresh?.config) {
          finalState = fresh;
        }
      } catch {
        // Fall back to already fetched snapshot
      }
      if (isCancelled()) return { matched: true, state: finalState };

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
    let cancelled = false;
    const retrySleep = createCancelableSleep(() => cancelled);
    const slowTimer = startSlowHintTimer(
      bindingWait.startedAt,
      setBindingSlow,
      '仍在等待对话绑定',
      toast,
      () => cancelled
    );

    const completeMatchedBinding = async (next: AppState, match: MatchBindingResult): Promise<boolean> => {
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
        paneIdentifiedConvRef.current = nextIdentified;
        verifiedConvIdRef.current = finalId;
        setPaneIdentifiedConvRef.current(nextIdentified);
        if (next.currentConversationId !== finalId) {
          try {
            const fresh = (await callUiTool('ui_get_state', {
              conversationId: finalId,
              identifyNonce: paneNonceRef.current,
              ...(activeScopeKeyRef.current ? { scopeKey: activeScopeKeyRef.current } : {}),
            })) as AppState | null;
            if (!cancelled && fresh?.config) {
              finalState = fresh;
            }
          } catch {
            // Fall back to already fetched snapshot
          }
        }
        if (cancelled) return true;
      }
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
      notifyHandshakeWaitCancelled(res, {
        kindLabel: '绑定',
        supersededDesc: '当前窗口等待已让位，后台将继续同步最新状态',
        retryHint: '请重试或点右上角同步刷新',
        toast,
      });
    };

    void runHandshakeWaitLoop({
      isCancelled: () => cancelled,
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
          applyNextState(next, { fromPoll: true });
        } else if (res?.matched && (res.pending || res.noop)) {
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
        if (cancelled) return true;
        if (fresh?.config) {
          const match = matchBindingFromState(fresh, bindingWait);
          if (match.matched) {
            return completeMatchedBinding(fresh, match);
          }
          applyNextState(fresh, { fromPoll: true });
        }
        return false;
      },
      onSupersededOrNonTransientCancel: failBindingCancelled,
      onExhaustedCancel: failBindingCancelled,
      onExhaustedError: (err: any) => {
        const msg = err?.message || '等待窗口绑定时连接中断，请重试';
        setBindingWait(null);
        setErrorMsgRef.current(msg);
        toast({
          variant: 'destructive',
          title: '绑定等待中断',
          description: `${msg}（请重试或点右上角同步刷新）`,
        });
      },
      sleepWithCancel: retrySleep.sleep,
    });

    return () => {
      cancelled = true;
      retrySleep.cancel();
      if (slowTimer) clearTimeout(slowTimer);
    };
  }, [bindingWait, callUiTool, applyNextState, toast]);

  // Event-driven long-polling while waiting for current window identification
  React.useEffect(() => {
    if (!identifyWait) {
      setIdentifySlow(false);
      return;
    }
    let cancelled = false;
    const retrySleep = createCancelableSleep(() => cancelled);
    const slowTimer = startSlowHintTimer(
      identifyWait.startedAt,
      setIdentifySlow,
      '仍在等待对话识别',
      toast,
      () => cancelled
    );

    const failIdentifyCancelled = (res: HandshakeWaitResponse) => {
      setIdentifyWait(null);
      notifyHandshakeWaitCancelled(res, {
        kindLabel: '识别',
        supersededDesc: '当前窗口等待已让位，后台将继续检查识别结果',
        retryHint: '可点击重新检查状态或重试',
        toast,
      });
    };

    void runHandshakeWaitLoop({
      isCancelled: () => cancelled,
      callWait: () =>
        callUiTool('ui_wait_handshake', {
          action: 'identify',
          nonce: identifyWait.nonce,
          startedAt: identifyWait.startedAt,
          waitTimeoutMs: HANDSHAKE_WAIT_WINDOW_MS,
          ...(activeScopeKeyRef.current ? { scopeKey: activeScopeKeyRef.current } : {}),
        }) as Promise<HandshakeWaitResponse | null>,
      onWaitResponse: async (res) => {
        if (res?.matched && res?.state?.config) {
          const ns = res.state.identifiedSession;
          const matchedConvId =
            ns && ns.nonce === identifyWait.nonce && ns.conversationId ? ns.conversationId : '';
          if (matchedConvId) {
            applyIdentifiedWindowState(
              res.state,
              matchedConvId,
              Number(ns?.identifiedAt || Date.now())
            );
            return true;
          }
        }
        if (res?.state?.config) {
          applyNextState(res.state, { fromPoll: true });
        }
        return false;
      },
      recheckTruthSource: async () => {
        const probeRes = await probeIdentifyNonce(identifyWait.nonce, {
          isCancelled: () => cancelled,
        });
        if (cancelled) return true;
        if (probeRes.matched) return true;
        if (probeRes.state?.config) {
          applyNextState(probeRes.state, { fromPoll: true });
        }
        return false;
      },
      onSupersededOrNonTransientCancel: failIdentifyCancelled,
      onExhaustedCancel: failIdentifyCancelled,
      onExhaustedError: (err: any) => {
        const msg = err?.message || '等待窗口识别时连接中断，请重试';
        setIdentifyWait(null);
        setErrorMsgRef.current(msg);
        toast({
          variant: 'destructive',
          title: '识别等待中断',
          description: `${msg}（可点击重新检查状态或重试）`,
        });
      },
      sleepWithCancel: retrySleep.sleep,
    });

    return () => {
      cancelled = true;
      retrySleep.cancel();
      if (slowTimer) clearTimeout(slowTimer);
    };
  }, [identifyWait, callUiTool, applyNextState, applyIdentifiedWindowState, probeIdentifyNonce, toast]);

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
    async (
      target: BindWindowTarget,
      windowMode: 'ephemeral' | 'bound',
      conversationId = '',
      convTitle = ''
    ) => {
      setErrorMsgRef.current('');
      try {
        const res = await callUiTool('ui_bind_conversation', {
          subscriptionId: target.subscriptionId,
          memberId: target.memberId,
          windowMode,
          conversationId: conversationId || undefined,
          model: target.model || undefined,
          fallbackModels: target.fallbackModels,
        });
        if (isControlWritePending(res)) {
          toast({
            title: '当前为只读投影',
            description: WAVE2_READONLY_HINT,
          });
          setBindTarget(null);
          setBindPaneUnavailable(false);
          return;
        }
        if (res?.ok === false) {
          throw new Error(res?.error || res?.message || '设置窗口失败');
        }
        if (res?.state) applyNextState(res.state as AppState);
        setBindTarget(null);
        setBindPaneUnavailable(false);
        if (notifyPendingOrNoopBind(res, toast)) return;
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
      if (!target?.subscriptionId) return;
      setErrorMsgRef.current('');
      const opId = beginBusy('解除绑定...');
      try {
        const res = await callUiTool('ui_bind_conversation', {
          subscriptionId: target.subscriptionId,
          memberId: target.memberId,
          windowMode: 'unbind',
        });
        if (isControlWritePending(res)) {
          toast({
            title: '当前为只读投影',
            description: WAVE2_READONLY_HINT,
          });
          return;
        }
        if (res?.ok === false) {
          throw new Error(res?.error || res?.message || '解除窗口绑定失败');
        }
        if (res?.state) applyNextState(res.state as AppState);
        if (notifyPendingOrNoopBind(res, toast)) return;
        toast(`已解除 ${target.label} 的窗口绑定`);
      } catch (err: any) {
        const msg = err?.message || '解除窗口绑定失败';
        setErrorMsgRef.current(msg);
        toast({ variant: 'destructive', title: '解除失败', description: msg });
      } finally {
        endBusy(opId);
      }
    },
    [beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleResolvePendingRebind = React.useCallback(
    (record: PendingRebindRecord, action: 'apply' | 'cancel') =>
      executeResolvePendingRebind({
        record, action, callUiTool, applyNextState, toast,
        setErrorMsg: setErrorMsgRef.current, beginBusy, endBusy,
      }),
    [beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleSwitchThisWindowRole = React.useCallback(
    async (_from: BindWindowTarget | null, to: BindWindowTarget) => {
      if (!thisWindow.convId) return;
      await handleSwitchWindowMode(to, 'bound', thisWindow.convId).catch(() => {});
    },
    [thisWindow.convId, handleSwitchWindowMode]
  );

  const recheckIdentifyWindow = React.useCallback(async () => {
    setErrorMsgRef.current('');
    const nonce = paneNonceRef.current || pendingIdentifyNonce;
    if (!nonce || !appRef.current || recheckingIdentify) return;
    setRecheckingIdentify(true);
    try {
      const res = await probeIdentifyNonce(nonce);
      if (!res.matched) {
        toast({
          title: '尚未检测到识别结果',
          description: '当前对话可能仍在处理中，后台会继续自动检查',
        });
      }
    } catch (err: any) {
      toast({
        variant: 'destructive',
        title: '检查识别状态失败',
        description: err?.message || '请稍后重试',
      });
    } finally {
      setRecheckingIdentify(false);
    }
  }, [pendingIdentifyNonce, recheckingIdentify, probeIdentifyNonce, toast]);

  const startIdentifyWindow = React.useCallback(async () => {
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
    if (!thisWindow.convId && paneNonceRef.current) {
      try {
        const precheck = await probeIdentifyNonce(paneNonceRef.current);
        if (precheck.matched) {
          return;
        }
      } catch {
        // Fall through to sending a handshake message
      }
    }
    try {
      const nonce =
        !thisWindow.convId && paneNonceRef.current ? paneNonceRef.current : generatePaneNonce();
      paneNonceRef.current = nonce;
      const identifyText = buildIdentifyHandshakePrompt(nonce);
      const sendRes = await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: identifyText }],
      });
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
    toast({
      variant: 'destructive',
      title: '无法识别本窗口',
      description: '当前不在活跃对话中，无法识别',
    });
  }, [thisWindow.convId, probeIdentifyNonce, toast]);

  const startBindCurrentHandshake = React.useCallback(
    async (target: BindWindowTarget) => {
      setErrorMsgRef.current('');
      if ((thisWindow.source === 'host' || thisWindow.source === 'identified') && thisWindow.convId) {
        setIdentifyWait(null);
        setBindingWait(null);
        await handleSwitchWindowMode(target, 'bound', thisWindow.convId);
        return;
      }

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

      setBindPaneUnavailable(true);
      setBindTarget(target);
      toast('当前不在活跃对话中，请从列表选择一个已有对话');
    },
    [thisWindow, handleSwitchWindowMode, toast]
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
