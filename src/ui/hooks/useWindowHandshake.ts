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

export const HANDSHAKE_WAIT_WINDOW_MS = 20_000;
export const HANDSHAKE_SLOW_HINT_MS = 30_000;
export const HANDSHAKE_SLOW_HINT_TEXT = '当前模型耗时较长，完成后将自动刷新进入';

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
    const elapsedAtStart = Math.max(0, Date.now() - bindingWait.startedAt);
    const slowDelay = Math.max(0, HANDSHAKE_SLOW_HINT_MS - elapsedAtStart);
    setBindingSlow(slowDelay === 0);
    const slowTimer =
      slowDelay > 0
        ? setTimeout(() => {
            if (cancelled) return;
            setBindingSlow(true);
            toast({
              title: '仍在等待对话绑定',
              description: HANDSHAKE_SLOW_HINT_TEXT,
            });
          }, slowDelay)
        : null;

    const waitLoop = async () => {
      while (!cancelled) {
        const callStartedAt = Date.now();
        try {
          const res = (await callUiTool('ui_wait_handshake', {
            action: 'bind',
            subscriptionId: bindingWait.subscriptionId,
            memberId: bindingWait.memberId,
            prevConvId: bindingWait.prevConvId,
            startedAt: bindingWait.startedAt,
            nonce: paneNonceRef.current || undefined,
            waitTimeoutMs: HANDSHAKE_WAIT_WINDOW_MS,
          })) as {
            matched?: boolean;
            timedOut?: boolean;
            cancelled?: boolean;
            reason?: string;
            conversationId?: string;
            state?: AppState | null;
          } | null;
          if (cancelled) return;

          if (res?.state?.config) {
            const next = res.state;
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

            if (
              res.matched ||
              (currentConvId && currentConvId !== bindingWait.prevConvId) ||
              matchedBindEvent
            ) {
              const finalId =
                res.conversationId || currentConvId || next.lastBindEvent?.conversationId || '';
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
                    })) as AppState | null;
                    if (!cancelled && fresh?.config) {
                      finalState = fresh;
                    }
                  } catch {
                    // Fall back to already fetched snapshot
                  }
                }
                if (cancelled) return;
              }
              setBindingWait(null);
              applyNextState(finalState);
              const title = finalState.conversationTitles?.[finalId] || finalId.slice(0, 8);
              toast({
                title: '窗口绑定成功',
                description: `${bindingWait.unitLabel} 已绑定到窗口「${title}」`,
              });
              return;
            }

            applyNextState(next, { fromPoll: true });
          }

          if (res?.cancelled) {
            if (res.reason !== 'superseded') {
              setBindingWait(null);
              toast({
                variant: 'destructive',
                title: '绑定等待已中断',
                description: '等待连接已关闭，请重试或点右上角同步刷新',
              });
            }
            return;
          }

          const elapsed = Date.now() - callStartedAt;
          if (!res?.timedOut && !res?.matched) {
            if (elapsed < 50) {
              await new Promise((r) => setTimeout(r, 50));
            }
          } else if (elapsed < 20) {
            await new Promise((r) => setTimeout(r, 20));
          }
        } catch (err: any) {
          if (cancelled) return;
          const msg = err?.message || '等待窗口绑定时连接中断，请重试';
          setBindingWait(null);
          setErrorMsgRef.current(msg);
          toast({
            variant: 'destructive',
            title: '绑定等待中断',
            description: `${msg}（请重试或点右上角同步刷新）`,
          });
          return;
        }
      }
    };

    void waitLoop();
    return () => {
      cancelled = true;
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
    const elapsedAtStart = Math.max(0, Date.now() - identifyWait.startedAt);
    const slowDelay = Math.max(0, HANDSHAKE_SLOW_HINT_MS - elapsedAtStart);
    setIdentifySlow(slowDelay === 0);
    const slowTimer =
      slowDelay > 0
        ? setTimeout(() => {
            if (cancelled) return;
            setIdentifySlow(true);
            toast({
              title: '仍在等待对话识别',
              description: HANDSHAKE_SLOW_HINT_TEXT,
            });
          }, slowDelay)
        : null;

    const waitLoop = async () => {
      while (!cancelled) {
        const callStartedAt = Date.now();
        try {
          const res = (await callUiTool('ui_wait_handshake', {
            action: 'identify',
            nonce: identifyWait.nonce,
            startedAt: identifyWait.startedAt,
            waitTimeoutMs: HANDSHAKE_WAIT_WINDOW_MS,
          })) as {
            matched?: boolean;
            timedOut?: boolean;
            cancelled?: boolean;
            reason?: string;
            conversationId?: string;
            state?: AppState | null;
          } | null;
          if (cancelled) return;

          if (res?.matched && res?.state?.config) {
            const ns = res.state.identifiedSession;
            const matchedConvId =
              ns && ns.nonce === identifyWait.nonce && ns.conversationId
                ? ns.conversationId
                : '';
            if (matchedConvId) {
              applyIdentifiedWindowState(
                res.state,
                matchedConvId,
                Number(ns?.identifiedAt || Date.now())
              );
              return;
            }
          }

          if (res?.state?.config) {
            applyNextState(res.state, { fromPoll: true });
          }

          if (res?.cancelled) {
            if (res.reason !== 'superseded') {
              setIdentifyWait(null);
              toast({
                variant: 'destructive',
                title: '识别等待已中断',
                description: '等待连接已关闭，可点击重新检查状态或重试',
              });
            }
            return;
          }

          const elapsed = Date.now() - callStartedAt;
          if (!res?.timedOut && !res?.matched) {
            if (elapsed < 50) {
              await new Promise((r) => setTimeout(r, 50));
            }
          } else if (elapsed < 20) {
            await new Promise((r) => setTimeout(r, 20));
          }
        } catch (err: any) {
          if (cancelled) return;
          const msg = err?.message || '等待窗口识别时连接中断，请重试';
          setIdentifyWait(null);
          setErrorMsgRef.current(msg);
          toast({
            variant: 'destructive',
            title: '识别等待中断',
            description: `${msg}（可点击重新检查状态或重试）`,
          });
          return;
        }
      }
    };

    void waitLoop();
    return () => {
      cancelled = true;
      if (slowTimer) clearTimeout(slowTimer);
    };
  }, [identifyWait, callUiTool, applyNextState, applyIdentifiedWindowState, toast]);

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
    handleSwitchThisWindowRole,
    startIdentifyWindow,
    recheckIdentifyWindow,
    startBindCurrentHandshake,
  };
}
