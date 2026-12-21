import { redactSensitiveText } from '../../../github-projects.mjs';

const SLACK_API_BASE = 'https://slack.com/api';

const USER_FRIENDLY_ERRORS = {
  not_authed: 'Slack Token 无效或为空，请重新输入',
  invalid_auth: 'Slack Token 认证失败，请检查 Bot Token 是否正确',
  token_revoked: 'Slack Token 已被撤销，请重新生成并更新凭证',
  account_inactive: '对应的 Slack Bot 账号未激活',
  not_in_channel: '该 Bot 尚未加入目标频道，请先在 Slack 频道内 /invite 邀请该机器人',
  channel_not_found: '未找到目标 Slack 频道（可能已归档或 ID 有误）',
  missing_scope:
    'Slack Bot 权限 Scope 不足（需 channels:read / channels:history / chat:write / files:read / files:write，私有频道另需 groups:read / groups:history / groups:write）',
  is_archived: '目标 Slack 频道已归档，无法发送消息',
};

export function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Compare two Slack timestamp strings chronologically.
 */
export function compareSlackTs(a = '', b = '') {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (sa === sb) return 0;
  if (!sa) return -1;
  if (!sb) return 1;
  const na = Number(sa);
  const nb = Number(sb);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) {
    return na - nb;
  }
  return sa < sb ? -1 : 1;
}

/**
 * Convert a Slack `ts` string into Unix epoch milliseconds.
 */
export function slackTsToMs(ts = '') {
  const n = Number(ts);
  return Number.isFinite(n) ? Math.round(n * 1000) : Date.now();
}

function sanitizeSlackDiagnosticLine(raw = '') {
  return redactSensitiveText(String(raw || ''))
    .replace(/https?:\/\/(?:files|downloads)\.slack\.com\/[^\s>|"']*/gi, '[REDACTED_URL]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractSlackErrorDiagnostics(data) {
  const rawList = [
    ...(Array.isArray(data?.response_metadata?.messages) ? data.response_metadata.messages : []),
    ...(Array.isArray(data?.errors) ? data.errors : []),
  ];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const clean = sanitizeSlackDiagnosticLine(item);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean.length > 300 ? `${clean.slice(0, 297)}...` : clean);
    if (out.length >= 10) break;
  }
  return out;
}

/**
 * Execute a Slack Web API request with rate-limit retry handling and friendly error mapping.
 */
export async function slackApiCall(
  method,
  botToken,
  params = {},
  {
    httpMethod = 'GET',
    form = false,
    retries = 2,
    timeoutMs = 10_000,
    fetchFn = globalThis.fetch,
    sleepFn = defaultSleep,
    onHeaders = null,
  } = {}
) {
  const token = String(botToken || '').trim();
  if (!token) {
    throw new Error('Slack Bot Token 不能为空');
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('Runtime fetch is unavailable for Slack API');
  }

  for (let attempt = 0; attempt <= retries; attempt++) {
    let url = `${SLACK_API_BASE}/${method}`;
    const headers = {
      Authorization: `Bearer ${token}`,
    };
    const init = {
      method: httpMethod,
      headers,
      signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
    };

    if (httpMethod === 'GET') {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params || {})) {
        if (v !== undefined && v !== null && v !== '') {
          qs.set(k, String(v));
        }
      }
      const queryStr = qs.toString();
      if (queryStr) url += `?${queryStr}`;
    } else if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=utf-8';
      const formParams = new URLSearchParams();
      for (const [k, v] of Object.entries(params || {})) {
        if (v !== undefined && v !== null) {
          formParams.set(k, String(v));
        }
      }
      init.body = formParams.toString();
    } else {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      init.body = JSON.stringify(params || {});
    }

    const res = await fetchFn(url, init);
    if (res.status === 429 && attempt < retries) {
      const retryAfter = Math.max(1, Math.min(15, Number(res.headers?.get?.('retry-after') || 2)));
      await sleepFn(retryAfter * 1000);
      continue;
    }

    if (!res.ok) {
      const err = new Error(`Slack HTTP ${res.status} on ${method}`);
      err.status = res.status;
      if (res.status === 429) {
        err.slackError = 'ratelimited';
        const retrySec = Math.max(1, Math.min(60, Number(res.headers?.get?.('retry-after') || 15)));
        err.retryAfterMs = retrySec * 1000;
      }
      throw err;
    }

    const data = await res.json();
    if (!data?.ok) {
      const code = String(data?.error || 'unknown_error');
      if (code === 'ratelimited' && attempt < retries) {
        const retryAfter = Math.max(1, Math.min(15, Number(res.headers?.get?.('retry-after') || 2)));
        await sleepFn(retryAfter * 1000);
        continue;
      }
      const diagnostics = extractSlackErrorDiagnostics(data);
      const friendly = USER_FRIENDLY_ERRORS[code];
      const baseMsg = friendly ? `${friendly} (${code})` : `Slack API error (${method}): ${code}`;
      const detailSuffix = diagnostics.length > 0 ? ` - ${diagnostics.join('; ')}` : '';
      const err = new Error(`${baseMsg}${detailSuffix}`);
      err.slackError = code;
      err.needed = data?.needed || '';
      if (diagnostics.length > 0) {
        err.slackMessages = diagnostics;
        err.responseMetadata = { messages: diagnostics };
      }
      if (code === 'ratelimited') {
        const retrySec = Math.max(1, Math.min(60, Number(res.headers?.get?.('retry-after') || 15)));
        err.retryAfterMs = retrySec * 1000;
      }
      throw err;
    }

    onHeaders?.(res.headers);
    return data;
  }

  throw new Error(`Slack rate limit exhausted on ${method}`);
}
