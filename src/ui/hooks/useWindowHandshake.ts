import * as React from 'react';
import type { App as McpExtApp } from '@modelcontextprotocol/ext-apps';
import type {
  AppState,
  BindWindowTarget,
  BindingWaitState,
  SubscriptionConfig,
} from '@/types';
import {
  buildMemberBindTarget,
  buildRoleBindTarget,
  findWindowAssignments,
  type ThisWindowInfo,
} from '@/lib/status';
import { generatePaneNonce } from './useMcpSession';

export const HANDSHAKE_WAIT_TIMEOUT_MS = 180_000;

function sanitizeFrontmatterValue(value: unknown, { stripPipes = true } = {}): string {
  let clean = String(value ?? '')
    .replace(/[\r\n\v\f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripPipes) {
    clean = clean.replace(/\|/g, '/').trim();
  }
  return clean;
}

/**
 * Build the YAML Frontmatter prompt envelope for identifying the current conversation window.
 */
export function buildIdentifyHandshakePrompt(nonce: string): string {
  const cleanNonce = sanitizeFrontmatterValue(nonce);
  return [
    '---',
    'gtd: handshake | action: identify',
    ...(cleanNonce ? [`nonce: ${cleanNonce}`] : []),
    '---',
    '请识别当前对话窗口并完成初始化（调用 window_handshake，不要发评论到 GitHub）。',
  ].join('\n');
}

/**
 * Build the YAML Frontmatter prompt envelope for binding the current conversation window to a role or worker member.
 */
export function buildBindHandshakePrompt(target: BindWindowTarget, nonce: string): string {
  const cleanLabel =
    sanitizeFrontmatterValue(target.label || target.subscriptionId || 'Role') || 'Role';
  const cleanSub = sanitizeFrontmatterValue(target.subscriptionId);
  const cleanMember = sanitizeFrontmatterValue(target.memberId || '');
  const cleanModel = sanitizeFrontmatterValue(target.model || '');
  const cleanFallbacks = Array.isArray(target.fallbackModels)
    ? target.fallbackModels.map((m) => sanitizeFrontmatterValue(m)).filter(Boolean)
    : [];
  const cleanNonce = sanitizeFrontmatterValue(nonce);

  return [
    '---',
    `gtd: handshake | action: bind | to: ${cleanLabel}`,
    `sub: ${cleanSub}`,
    ...(cleanMember ? [`member: ${cleanMember}`] : []),
    ...(cleanModel ? [`model: ${cleanModel}`] : []),
    ...(cleanFallbacks.length > 0 ? [`fallback: ${cleanFallbacks.join(',')}`] : []),
    ...(cleanNonce ? [`nonce: ${cleanNonce}`] : []),
    '---',
    `请将当前对话绑定为 ${cleanLabel} 的接收窗口（调用 window_handshake，不要发评论到 GitHub）。`,
  ].join('\n');
}

export interface UseWindowHandshakeParams {
  state: AppState | null;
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
  const [identifyWait, setIdentifyWait] = React.useState<{ startedAt: number; nonce: string } | null>(
    null
  );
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

  const probeIdentifyNonce = React.useCallback(
    async (
      nonce: string,
      { isCancelled = () => false, showToast = true } = {}
    ): Promise<{ matched: boolean; state: AppState | null }> => {
      const cleanNonce = String(nonce || '').trim();
      if (!cleanNonce) return { matched: false, state: null };

      const next = (await callUiTool('ui_get_state', {
        identifyNonce: cleanNonce,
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
        })) as AppState | null;
        if (!isCancelled() && fresh?.config) {
          finalState = fresh;
        }
      } catch {
        // Fall back to already fetched snapshot
      }
      if (isCancelled()) return { matched: true, state: finalState };

      const nextIdentified = {
        convId: matchedConvId,
        identifiedAt: Number(ns?.identifiedAt || Date.now()),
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
      return { matched: true, state: finalState };
    },
    [callUiTool, applyNextState, toast]
  );

  // Clear pendingIdentifyNonce & show completion toast when background recovery poll unlocks the window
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
  }, [thisWindow.convId, pendingIdentifyNonce, identifyWait, state?.conversationTitles, toast]);

  // Continuous 2s polling while waiting for conversation handshake binding
  React.useEffect(() => {
    if (!bindingWait) return;
    let cancelled = false;
    let inFlight = false;

    const checkOnce = async () => {
      if (cancelled || inFlight) return;
      if (Date.now() - bindingWait.startedAt >= HANDSHAKE_WAIT_TIMEOUT_MS) {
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
            setPaneIdentifiedConvRef.current(nextIdentified);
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
      if (Date.now() - identifyWait.startedAt >= HANDSHAKE_WAIT_TIMEOUT_MS) {
        setIdentifyWait(null);
        toast({
          variant: 'destructive',
          title: '识别本窗口超时',
          description: '后台将继续检查状态，也可点击重新检查状态或重试',
        });
        return;
      }
      inFlight = true;
      try {
        const res = await probeIdentifyNonce(identifyWait.nonce, {
          isCancelled: () => cancelled,
        });
        if (!res.matched && !cancelled && res.state?.config) {
          applyNextState(res.state);
        }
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
  }, [identifyWait, probeIdentifyNonce, applyNextState, toast]);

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
            (m) => m.enabled !== false && m.windowMode !== 'ephemeral' && !m.conversationId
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
      setErrorMsgRef.current('');
      const opId = beginBusy('解除绑定...');
      try {
        const nextSub: SubscriptionConfig = structuredClone(sub);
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
        setErrorMsgRef.current(msg);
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
    identifyWait,
    setIdentifyWait,
    pendingIdentifyNonce,
    recheckingIdentify,
    thisWindowHasRole,
    currentWindowOccupiedBy,
    openBindDialog,
    openBindForSubscription,
    handleSwitchWindowMode,
    handleUnbind,
    handleSwitchThisWindowRole,
    startIdentifyWindow,
    recheckIdentifyWindow,
    startBindCurrentHandshake,
  };
}
