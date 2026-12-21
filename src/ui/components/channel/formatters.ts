/**
 * Shared formatting and file-reading helpers for channel message UI components.
 */

export function formatFileSize(bytes: number): string {
  const n = Math.max(0, Number(bytes || 0));
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n >= 10 * 1024 ? 0 : 1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatClockTime(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function getInboxBadgeMeta(
  status: string
): { label: string; tone: string } | null {
  switch (status) {
    case 'pending':
    case 'claimed':
    case 'started':
    case 'queued':
      return {
        label: status === 'queued' ? '已排队' : '处理中',
        tone: 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300',
      };
    case 'waiting_target':
    case 'unconfirmed':
      return {
        label: status === 'unconfirmed' ? '待确认' : '待绑定窗口',
        tone: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
      };
    case 'failed':
      return {
        label: '派发失败',
        tone: 'border-destructive/40 bg-destructive/10 text-destructive',
      };
    case 'blocked_hop_limit':
      return {
        label: '已拦截防循环',
        tone: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
      };
    default:
      return null;
  }
}

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error(`读取文件「${file.name}」失败`));
    reader.readAsDataURL(file);
  });
}
