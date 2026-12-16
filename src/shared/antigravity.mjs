import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function validateExternalHttpUrl(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 32_768 ||
    !/^https?:\/\/[^/\s]/i.test(value) ||
    /[\\\x00-\x1f\x7f]/.test(value)
  ) {
    return '';
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname || parsed.username || parsed.password) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

export async function openInSystemBrowser(
  value,
  { platform = process.platform, runFileFn = execFileAsync } = {}
) {
  const href = validateExternalHttpUrl(String(value || '').trim());
  if (!href) return false;
  const options = { timeout: 10_000, windowsHide: true };
  try {
    if (platform === 'darwin') {
      await runFileFn('/usr/bin/open', ['-u', href], options);
    } else if (platform === 'win32') {
      await runFileFn('rundll32.exe', ['url.dll,FileProtocolHandler', href], options);
    } else if (platform === 'linux') {
      await runFileFn('xdg-open', [href], options);
    } else {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function listLocalConversations({
  fetchFn = globalThis.fetch,
  pageSize = 30,
  timeoutMs = 2000,
} = {}) {
  const lsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddr || !csrf || typeof fetchFn !== 'function') {
    return { available: false, conversations: [] };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchFn(
      `http://${lsAddr}/product.v1.ConversationService/ListConversations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({ pageSize, includeArchived: false }),
        signal: controller.signal,
      }
    );

    if (!res.ok) {
      return { available: false, conversations: [] };
    }

    const data = await res.json();
    const list = Array.isArray(data?.conversations) ? data.conversations : [];
    const mapped = list
      .map((c) => {
        const id = String(c?.id || c?.conversationId || '').trim();
        if (!id) return null;
        const rawTitle =
          c?.annotations?.title ||
          c?.metadata?.title ||
          c?.state?.summary ||
          `会话 ${id.slice(0, 8)}`;
        return {
          id,
          title: String(rawTitle).replace(/\s+/g, ' ').trim().slice(0, 100),
          runState: String(c?.state?.runState || ''),
          updateTime: String(c?.state?.updateTime || ''),
          projectId: String(c?.metadata?.projectId || ''),
        };
      })
      .filter(Boolean);

    return { available: true, conversations: mapped };
  } catch {
    return { available: false, conversations: [] };
  } finally {
    clearTimeout(timer);
  }
}
