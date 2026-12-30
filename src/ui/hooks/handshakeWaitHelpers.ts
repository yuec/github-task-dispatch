import type { AppState, BindWindowTarget, BindingWaitState, PendingRebindRecord } from '@/types';
import { formatPendingRebindLabel } from '@/lib/pending-rebinds';
import {
  buildUnbindContextFromState,
  buildUnbindSuccessToast,
  createStructuredBindError,
  PENDING_UNBIND_TOAST_DESC,
  type UnbindConfirmContext,
} from '@/lib/per-role-bind-guard';
import { isUiWriteLocked } from '@/lib/scope';
import { isControlWritePending, WAVE2_READONLY_HINT } from '@/lib/utils';

export const HANDSHAKE_WAIT_WINDOW_MS = 20_000;
export const HANDSHAKE_SLOW_HINT_MS = 30_000;
export const HANDSHAKE_SLOW_HINT_TEXT = '当前模型耗时较长，完成后将自动刷新进入';
export const MAX_HANDSHAKE_TRANSIENT_RETRIES = 3;
export const HANDSHAKE_TRANSIENT_RETRY_DELAYS_MS = [500, 1500, 3000] as const;

const TRANSIENT_HANDSHAKE_CANCEL_REASONS = new Set([
  'shutdown',
  'exit',
  'aborted',
  'error',
]);

export interface HandshakeWaitResponse {
  matched?: boolean;
  pending?: boolean;
  noop?: boolean;
  pendingRebind?: PendingRebindRecord | null;
  timedOut?: boolean;
  cancelled?: boolean;
  reason?: string;
  error?: string;
  conversationId?: string;
  state?: AppState | null;
}

export interface MatchBindingResult {
  matched: boolean;
  pending: boolean;
  noop: boolean;
  pendingRebind: PendingRebindRecord | null;
  conversationId: string;
}

export function startSlowHintTimer(
  startedAt: number,
  setSlow: (val: boolean) => void,
  title: string,
  toast: (opts: any) => void,
  isCancelled: () => boolean
) {
  const elapsedAtStart = Math.max(0, Date.now() - startedAt);
  const slowDelay = Math.max(0, HANDSHAKE_SLOW_HINT_MS - elapsedAtStart);
  setSlow(slowDelay === 0);
  if (slowDelay <= 0) return null;
  return setTimeout(() => {
    if (isCancelled()) return;
    setSlow(true);
    toast({ title, description: HANDSHAKE_SLOW_HINT_TEXT });
  }, slowDelay);
}

export function notifyHandshakeWaitCancelled(
  res: HandshakeWaitResponse,
  {
    kindLabel,
    supersededDesc,
    retryHint,
    toast,
  }: {
    kindLabel: string;
    supersededDesc: string;
    retryHint: string;
    toast: (opts: any) => void;
  }
) {
  if (res.reason === 'superseded') {
    toast({
      title: `${kindLabel}等待已由新请求接管`,
      description: supersededDesc,
    });
    return;
  }
  toast({
    variant: 'destructive',
    title: `${kindLabel}等待已中断`,
    description: res.error ? `${res.error}（${retryHint}）` : `等待连接已关闭，${retryHint}`,
  });
}

export function isTransientHandshakeCancelReason(reason: unknown): boolean {
  return TRANSIENT_HANDSHAKE_CANCEL_REASONS.has(String(reason || '').trim());
}

export function getHandshakeTransientRetryDelayMs(retryIndex: number): number {
  const idx = Math.max(
    0,
    Math.min(HANDSHAKE_TRANSIENT_RETRY_DELAYS_MS.length - 1, Math.floor(retryIndex))
  );
  return HANDSHAKE_TRANSIENT_RETRY_DELAYS_MS[idx];
}

export function createCancelableSleep(isCancelled: () => boolean) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolveWait: (() => void) | null = null;

  const cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (resolveWait) {
      const done = resolveWait;
      resolveWait = null;
      done();
    }
  };

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (isCancelled()) {
        resolve();
        return;
      }
      cancel();
      resolveWait = () => {
        resolveWait = null;
        resolve();
      };
      timer = setTimeout(() => {
        timer = null;
        const done = resolveWait;
        resolveWait = null;
        if (done) done();
      }, ms);
    });

  return { sleep, cancel };
}

export function matchBindingFromState(
  next: AppState,
  wait: Pick<BindingWaitState, 'subscriptionId' | 'memberId' | 'prevConvId' | 'startedAt'>,
  explicitMatched = false,
  explicitConvId = '',
  explicitPending = false,
  explicitPendingRebind: PendingRebindRecord | null = null,
  explicitNoop = false
): MatchBindingResult {
  const statePending =
    (next.pendingRebinds || []).find(
      (p) =>
        p.subscriptionId === wait.subscriptionId &&
        (p.memberId || '') === wait.memberId &&
        Number(p.requestedAtMs || 0) >= wait.startedAt
    ) || null;
  const pendingRebind = explicitPending
    ? explicitPendingRebind || statePending
    : statePending;
  if (explicitPending || statePending) {
    return {
      matched: true,
      pending: true,
      noop: false,
      pendingRebind,
      conversationId: '',
    };
  }

  const matchedBindEvent = Boolean(
    next.lastBindEvent &&
      next.lastBindEvent.subscriptionId === wait.subscriptionId &&
      (next.lastBindEvent.memberId || '') === wait.memberId &&
      Number(next.lastBindEvent.boundAt || 0) >= wait.startedAt &&
      (Boolean(next.lastBindEvent.conversationId) || next.lastBindEvent.noop === true)
  );
  const isNoop = explicitNoop || Boolean(matchedBindEvent && next.lastBindEvent?.noop);
  if (isNoop) {
    return {
      matched: true,
      pending: false,
      noop: true,
      pendingRebind: null,
      conversationId: '',
    };
  }

  const targetSub = next.config.subscriptions.find((s) => s.id === wait.subscriptionId);
  const currentConvId = wait.memberId
    ? targetSub?.poolMembers.find((m) => m.memberId === wait.memberId)?.conversationId || ''
    : targetSub?.conversationId || '';

  const matched =
    explicitMatched ||
    Boolean(currentConvId && currentConvId !== wait.prevConvId) ||
    matchedBindEvent;

  return {
    matched,
    pending: false,
    noop: false,
    pendingRebind: null,
    conversationId: matched
      ? explicitConvId || currentConvId || next.lastBindEvent?.conversationId || ''
      : '',
  };
}

export function notifyPendingOrNoopBind(
  res: { pending?: boolean; noop?: boolean; pendingRebind?: PendingRebindRecord | null } | null | undefined,
  toast: (opts: any) => void
): boolean {
  if (res?.pending) {
    const label = formatPendingRebindLabel(res.pendingRebind) || '待生效';
    toast({ title: `「${label}」已进入待生效队列，空闲后自动切换` });
    return true;
  }
  if (res?.noop) {
    toast({ title: '目标绑定未变化，已清除待生效切换' });
    return true;
  }
  return false;
}

export async function executeResolvePendingRebind({
  record,
  action,
  callUiTool,
  applyNextState,
  toast,
  setErrorMsg,
  beginBusy,
  endBusy,
  isStale,
}: {
  record: PendingRebindRecord;
  action: 'apply' | 'cancel';
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  applyNextState: (next: AppState) => void;
  toast: (opts: any) => void;
  setErrorMsg: (msg: string) => void;
  beginBusy: (label: string) => number;
  endBusy: (id: number) => void;
  isStale?: () => boolean;
}) {
  if (!record?.subscriptionId) return;
  setErrorMsg('');
  const opId = beginBusy(action === 'apply' ? '正在立即生效...' : '正在取消待生效切换...');
  try {
    const res = await callUiTool('ui_pending_rebind', {
      subscriptionId: record.subscriptionId,
      memberId: record.memberId || '',
      action,
      expectedRevision: record.revision,
    });
    if (isStale?.() && !isUiWriteLocked(res?.state)) return;
    if (isControlWritePending(res) || res?.controlOffline) {
      toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
      return;
    }
    if (res?.state) applyNextState(res.state as AppState);
    if (res?.ok === false) {
      throw new Error(res?.error || res?.message || '处理待生效切换失败');
    }
    if (action === 'cancel') {
      toast({ title: '已取消待生效切换，恢复原窗口接单' });
      return;
    }
    const occ = Number(res?.activeOccupancyCount || 0);
    toast(
      occ > 0
        ? { title: `已立即生效；旧端仍有 ${occ} 个活跃占用，未强杀旧会话` }
        : { title: '待生效切换已立即生效' }
    );
  } catch (err: any) {
    if (isStale?.()) return;
    const msg = err?.message || '处理待生效切换失败';
    setErrorMsg(msg);
    toast({ variant: 'destructive', title: '操作失败', description: msg });
  } finally {
    endBusy(opId);
  }
}

export async function executeSwitchWindowMode({
  target,
  windowMode,
  conversationId = '',
  convTitle = '',
  callUiTool,
  applyNextState,
  toast,
  setErrorMsg,
  clearBindTarget,
  isStale,
}: {
  target: BindWindowTarget;
  windowMode: 'ephemeral' | 'bound';
  conversationId?: string;
  convTitle?: string;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  applyNextState: (next: AppState) => void;
  toast: (opts: any) => void;
  setErrorMsg: (msg: string) => void;
  clearBindTarget: () => void;
  isStale?: () => boolean;
}) {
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
    if (isStale?.() && !isUiWriteLocked(res?.state)) {
      clearBindTarget();
      return;
    }
    if (isControlWritePending(res)) {
      toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
      clearBindTarget();
      return;
    }
    if (res?.ok === false) {
      throw createStructuredBindError(res, '设置窗口失败');
    }
    if (res?.state) applyNextState(res.state as AppState);
    clearBindTarget();
    if (notifyPendingOrNoopBind(res, toast)) return;
    const resolvedTitle =
      convTitle || res?.state?.conversationTitles?.[conversationId] || conversationId.slice(0, 8);
    const displacedLabels =
      Array.isArray(res?.displaced) && res.displaced.length > 0
        ? res.displaced.map((d: { label: string }) => d.label).join('、')
        : '';
    const titleText =
      windowMode === 'ephemeral'
        ? `「${target.label}」已设为自动新开窗口`
        : `「${target.label}」已绑定到窗口「${resolvedTitle}」`;
    toast(displacedLabels ? { title: titleText, description: `${displacedLabels} 已变为待绑定` } : titleText);
  } catch (err: any) {
    if (isStale?.()) {
      clearBindTarget();
      return;
    }
    const msg = err?.message || '设置窗口失败';
    toast({ variant: 'destructive', title: '设置窗口失败', description: msg });
    throw err;
  }
}

export async function executeUnbindWindow({
  target,
  unbindContext,
  callUiTool,
  applyNextState,
  toast,
  setErrorMsg,
  beginBusy,
  endBusy,
  isStale,
}: {
  target: BindWindowTarget;
  unbindContext?: UnbindConfirmContext | null;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  applyNextState: (next: AppState) => void;
  toast: (opts: any) => void;
  setErrorMsg: (msg: string) => void;
  beginBusy: (label: string) => number;
  endBusy: (id: number) => void;
  isStale?: () => boolean;
}) {
  if (!target?.subscriptionId) return;
  setErrorMsg('');
  const opId = beginBusy('解除绑定...');
  try {
    const res = await callUiTool('ui_bind_conversation', {
      subscriptionId: target.subscriptionId,
      memberId: target.memberId,
      windowMode: 'unbind',
    });
    if (isStale?.() && !isUiWriteLocked(res?.state)) return;
    if (isControlWritePending(res)) {
      toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
      return;
    }
    if (res?.ok === false) {
      throw createStructuredBindError(res, '解除窗口绑定失败');
    }
    if (res?.state) applyNextState(res.state as AppState);
    if (res?.pending === true) {
      toast({
        title: '已加入待解绑队列',
        description: `${target.label} ${PENDING_UNBIND_TOAST_DESC}`,
      });
      return;
    }
    if (notifyPendingOrNoopBind(res, toast)) return;
    toast(
      buildUnbindSuccessToast(
        target,
        unbindContext ?? (res?.state ? buildUnbindContextFromState(res.state as AppState) : null)
      )
    );
  } catch (err: any) {
    if (isStale?.()) return;
    const msg = err?.message || '解除窗口绑定失败';
    setErrorMsg(msg);
    toast({ variant: 'destructive', title: '解除失败', description: msg });
  } finally {
    endBusy(opId);
  }
}

/**
 * Shared long-poll loop for identify and bind waits:
 * - Never retries `superseded` or non-transient cancellations;
 * - On transient cancellation (`shutdown`/`exit`/`aborted`/`error`) or transport error,
 *   re-checks the SQLite truth source first and retries with bounded backoff (`500 -> 1500 -> 3000ms`).
 */
export async function runHandshakeWaitLoop({
  isCancelled,
  callWait,
  onWaitResponse,
  recheckTruthSource,
  onSupersededOrNonTransientCancel,
  onExhaustedCancel,
  onExhaustedError,
  sleepWithCancel,
}: {
  isCancelled: () => boolean;
  callWait: () => Promise<HandshakeWaitResponse | null>;
  onWaitResponse: (res: HandshakeWaitResponse | null) => Promise<boolean>;
  recheckTruthSource: () => Promise<boolean>;
  onSupersededOrNonTransientCancel: (res: HandshakeWaitResponse) => void;
  onExhaustedCancel: (res: HandshakeWaitResponse) => void;
  onExhaustedError: (err: unknown) => void;
  sleepWithCancel: (ms: number) => Promise<void>;
}) {
  let transientRetries = 0;

  while (!isCancelled()) {
    const callStartedAt = Date.now();
    let res: HandshakeWaitResponse | null = null;
    let caughtErr: unknown = null;
    let threw = false;

    try {
      res = await callWait();
    } catch (err) {
      threw = true;
      caughtErr = err;
    }

    if (isCancelled()) return;

    if (!threw) {
      const completed = await onWaitResponse(res);
      if (isCancelled() || completed) return;

      if (res?.cancelled) {
        if (!isTransientHandshakeCancelReason(res.reason)) {
          onSupersededOrNonTransientCancel(res);
          return;
        }
      } else {
        transientRetries = 0;
        await paceHandshakeWaitLoop(res, callStartedAt);
        continue;
      }
    }

    let recheckError: unknown = null;
    let matchedOnRecheck = false;
    try {
      matchedOnRecheck = await recheckTruthSource();
    } catch (err) {
      recheckError = err;
    }
    if (isCancelled() || matchedOnRecheck) return;

    if (transientRetries < MAX_HANDSHAKE_TRANSIENT_RETRIES) {
      const delayMs = getHandshakeTransientRetryDelayMs(transientRetries);
      transientRetries += 1;
      await sleepWithCancel(delayMs);
      continue;
    }

    if (threw) {
      onExhaustedError(caughtErr ?? recheckError);
    } else if (res) {
      onExhaustedCancel(res);
    }
    return;
  }
}

export async function paceHandshakeWaitLoop(
  res: HandshakeWaitResponse | null,
  callStartedAt: number
) {
  const elapsed = Date.now() - callStartedAt;
  if (!res?.timedOut && !res?.matched) {
    if (elapsed < 50) await new Promise((r) => setTimeout(r, 50));
  } else if (elapsed < 20) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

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
