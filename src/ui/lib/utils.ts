import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import type { SubscriptionConfig } from '@/types';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export const STAGE_META: Array<{ key: string; label: string; tone: string }> = [
  { key: 'stage:spec', label: '澄清', tone: 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300' },
  { key: 'stage:plan', label: '规划', tone: 'border-indigo-500/40 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300' },
  { key: 'stage:sensor', label: '造测', tone: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300' },
  { key: 'stage:work', label: '实施', tone: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' },
  { key: 'stage:judge', label: '验收', tone: 'border-purple-500/40 bg-purple-500/10 text-purple-700 dark:text-purple-300' },
  { key: 'stage:human-gate', label: '人工门禁', tone: 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300' },
  { key: 'stage:merge-queue', label: '待合并', tone: 'border-teal-500/40 bg-teal-500/10 text-teal-700 dark:text-teal-300' },
  { key: 'stage:blocked', label: '阻塞', tone: 'border-red-500/50 bg-red-500/15 text-red-700 dark:text-red-300' },
  { key: 'stage:done', label: '已完成', tone: 'border-emerald-600/40 bg-emerald-600/10 text-emerald-700 dark:text-emerald-300' },
];

export const PRIORITY_BADGE: Record<string, string> = {
  P0: 'bg-red-600 text-white',
  P1: 'bg-orange-500 text-white',
  P2: 'bg-sky-600 text-white',
  P3: 'bg-slate-500 text-white',
};

export const ROLE_DESC_FALLBACK: Record<string, string> = {
  control: '负责需求澄清、阻塞排查与合并队列把关，建议绑定常驻总控窗口。',
  planner: '将需求拆分为边界清晰的开发切片，补齐 P0-P3 优先级与验收标准。',
  sensor: '先于编码编写红灯验收测试，防止实现偏离验收口径。',
  worker: '自动选空闲 Coder 在隔离分支编码并提 PR，支持 Best-of-2 双方案并行。',
  judge: '独立审查 PR 变更、测试与证据，通过推进合入，不通过打回返工。',
};

export const WAVE2_READONLY_HINT = 'Wave 2 将支持从 Thin Client 回写 Center';

export function isControlWritePending(res: any): boolean {
  return res?.code === 'CONTROL_WRITE_PENDING' || res?.errorCode === 'CONTROL_WRITE_PENDING';
}

export function parseToolResponse<T = any>(res: any): T {
  if (res?.structuredContent) return res.structuredContent as T;
  const text = res?.content?.[0]?.text;
  if (typeof text === 'string' && text.trim().startsWith('{')) {
    return JSON.parse(text) as T;
  }
  return res as T;
}

export function formatTimeAgo(ms: number): string {
  if (!ms) return '从未';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s 前`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m 前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h 前`;
  return `${Math.floor(diffSec / 86400)}d 前`;
}

export function formatCompactTimeAgo(ms: number): string {
  if (!ms) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

export function formatElapsedDuration(acquiredAt: number, nowMs = Date.now()): string {
  if (!acquiredAt || acquiredAt <= 0) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - acquiredAt) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

export function getShortUnitCode(unit: string): string {
  const compact = String(unit || '').replace(/\s+/g, '');
  if (!compact) return '';
  if (compact.includes('-')) {
    const joined = compact
      .split('-')
      .filter(Boolean)
      .map((part) => part[0])
      .join('')
      .slice(0, 2);
    return (joined || compact.slice(0, 2)).toUpperCase();
  }
  return compact.slice(0, 2).toUpperCase();
}

export function formatLeaseRemaining(expiresAt?: string): string {
  if (!expiresAt) return '';
  const diffMin = Math.round((Date.parse(expiresAt) - Date.now()) / 60_000);
  if (!Number.isFinite(diffMin)) return '';
  return diffMin > 0 ? `剩余 ${diffMin}m` : '已过期';
}

export function splitCsv(val: string): string[] {
  return val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isFactoryConfiguredSubs(subs: SubscriptionConfig[]): boolean {
  return subs.some(
    (s) => s.role === 'control' || s.rules.allLabels.includes('stage:work') || s.rules.anyLabels.includes('stage:spec')
  );
}

export function getRepoModeBadge(subs: SubscriptionConfig[]): {
  label: string;
  variant: 'info' | 'success' | 'secondary' | 'warning';
} {
  if (!subs || subs.length === 0) {
    return { label: '待配置', variant: 'warning' };
  }
  if (isFactoryConfiguredSubs(subs)) {
    return { label: 'Factory v3', variant: 'info' };
  }
  if (subs.every((s) => s.rules.matchAllOpen)) {
    return { label: '极简模式', variant: 'success' };
  }
  return { label: `${subs.length} 角色`, variant: 'secondary' };
}

export function formatTriggerSummary(sub: SubscriptionConfig): string {
  const highlights = [
    ...sub.rules.allLabels,
    ...sub.rules.anyLabels,
    ...sub.rules.wakeAgentIds.map((w) => `wake:${w}`),
  ];
  if (highlights.length > 0) {
    return highlights.join(', ');
  }
  if (sub.rules.matchAllOpen) {
    const kinds = sub.rules.itemKinds.map((k) => (k === 'pr' ? 'PR' : 'Issue')).join(' / ');
    return `全部开放 ${kinds}`;
  }
  return '未设触发规则';
}

function extractClipboardErrorReason(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return '';
}

export async function copyTextToClipboard(text: string): Promise<void> {
  let clipboardReason = '';
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (err) {
      clipboardReason = extractClipboardErrorReason(err);
    }
  }
  if (
    typeof document === 'undefined' ||
    !document.body ||
    typeof document.createElement !== 'function' ||
    typeof document.execCommand !== 'function'
  ) {
    throw new Error(clipboardReason ? `复制失败：剪贴板不可用（${clipboardReason}）` : '复制失败：剪贴板不可用');
  }

  const prevActive = document.activeElement as { focus?: () => void } | null;
  const selection = typeof document.getSelection === 'function' ? document.getSelection() : null;
  const savedRanges: Range[] = [];
  if (selection && selection.rangeCount > 0 && typeof selection.getRangeAt === 'function') {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      savedRanges.push(selection.getRangeAt(i));
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  let appended = false;
  let copied = false;
  let execReason = '';
  try {
    document.body.appendChild(textarea);
    appended = true;
    textarea.focus?.();
    textarea.select?.();
    textarea.setSelectionRange?.(0, text.length);
    copied = Boolean(document.execCommand('copy'));
  } catch (err) {
    execReason = extractClipboardErrorReason(err);
  } finally {
    if (appended) {
      try {
        document.body.removeChild(textarea);
      } catch (rmErr) {
        if (copied && typeof console !== 'undefined') {
          console.debug?.('clipboard textarea cleanup skipped', rmErr);
        }
      }
    }
    if (selection && typeof selection.removeAllRanges === 'function') {
      try {
        selection.removeAllRanges();
        if (typeof selection.addRange === 'function') {
          for (const range of savedRanges) {
            selection.addRange(range);
          }
        }
      } catch (restoreErr) {
        if (copied && typeof console !== 'undefined') {
          console.debug?.('clipboard selection restore skipped', restoreErr);
        }
      }
    }
    if (prevActive && typeof prevActive.focus === 'function' && prevActive !== textarea) {
      try {
        prevActive.focus();
      } catch (focusErr) {
        if (copied && typeof console !== 'undefined') {
          console.debug?.('clipboard focus restore skipped', focusErr);
        }
      }
    }
  }
  if (!copied) {
    const detail = execReason || clipboardReason;
    throw new Error(detail ? `复制失败：${detail}` : '复制失败');
  }
}
