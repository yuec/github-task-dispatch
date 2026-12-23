import type { AppState, BindWindowTarget } from '@/types';

export const HANDSHAKE_WAIT_WINDOW_MS = 20_000;
export const HANDSHAKE_SLOW_HINT_MS = 30_000;
export const HANDSHAKE_SLOW_HINT_TEXT = '当前模型耗时较长，完成后将自动刷新进入';

export interface HandshakeWaitResponse {
  matched?: boolean;
  timedOut?: boolean;
  cancelled?: boolean;
  reason?: string;
  error?: string;
  conversationId?: string;
  state?: AppState | null;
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
