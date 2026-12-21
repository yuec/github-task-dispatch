import crypto from 'node:crypto';
import { defaultSleep, slackApiCall } from './client.mjs';
import { normalizeSlackFile } from './messages.mjs';

const DEFAULT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
const MIN_ATTACHMENT_MAX_BYTES = 1024;
const MAX_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;
const MAX_ATTACHMENT_REDIRECTS = 3;

function clampMaxBytes(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_ATTACHMENT_MAX_BYTES;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_ATTACHMENT_MAX_BYTES;
  return Math.max(MIN_ATTACHMENT_MAX_BYTES, Math.min(MAX_ATTACHMENT_MAX_BYTES, Math.floor(n)));
}

function isLocalhostHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

function isSlackFirstPartyHost(host) {
  return host === 'slack.com' || host.endsWith('.slack.com');
}

function isAllowedHost(host, { allowLocalTestServer = false, allowedHosts = [] } = {}) {
  if (
    host === 'slack.com' ||
    host.endsWith('.slack.com') ||
    host === 'slack-files.com' ||
    host.endsWith('.slack-files.com') ||
    host.endsWith('.slack-edge.com')
  ) {
    return true;
  }
  if (allowLocalTestServer && isLocalhostHost(host)) {
    return true;
  }
  for (const rawPattern of Array.isArray(allowedHosts) ? allowedHosts : []) {
    const pattern = String(rawPattern || '').trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1);
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (host === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * Validate a Slack file download/upload URL against allowed Slack hosts and protocols.
 */
export function validateAttachmentUrl(rawUrl, { allowLocalTestServer = false, allowedHosts = [] } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Slack 附件下载地址格式无效');
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = isLocalhostHost(host);

  if (parsed.protocol === 'https:') {
    // allowed subject to host allowlist
  } else if (parsed.protocol === 'http:' && allowLocalTestServer === true && isLocal) {
    // explicitly allowed for local test server only
  } else {
    throw new Error(`不允许的附件下载协议: ${parsed.protocol}`);
  }

  if (!isAllowedHost(host, { allowLocalTestServer, allowedHosts })) {
    throw new Error(`不允许从非 Slack 域名下载附件: ${host}`);
  }

  return { url: parsed.toString(), host, isLocal };
}

async function readResponseBufferWithLimit(res, maxBytes) {
  const contentLengthHeader = res.headers?.get?.('content-length');
  if (contentLengthHeader !== undefined && contentLengthHeader !== null && contentLengthHeader !== '') {
    const contentLen = Number(contentLengthHeader);
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      try {
        await res.body?.cancel?.();
      } catch {
        // ignore cancel failure
      }
      throw new Error(`Slack 附件大小 (${contentLen} bytes) 超过限制 (${maxBytes} bytes)`);
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel error
          }
          throw new Error(`Slack 附件流大小超过限制 (${maxBytes} bytes)`);
        }
        chunks.push(buf);
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // ignore
      }
    }
    return Buffer.concat(chunks, totalBytes);
  }

  if (typeof res.arrayBuffer === 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`Slack 附件大小 (${buf.length} bytes) 超过限制 (${maxBytes} bytes)`);
    }
    return buf;
  }

  if (typeof res.text === 'function') {
    const buf = Buffer.from(await res.text(), 'utf8');
    if (buf.length > maxBytes) {
      throw new Error(`Slack 附件大小 (${buf.length} bytes) 超过限制 (${maxBytes} bytes)`);
    }
    return buf;
  }

  throw new Error('无法读取 Slack 附件响应流');
}

/**
 * Download a Slack attachment safely with host validation, redirect auth stripping, and byte limits.
 */
export async function downloadSlackAttachment(credentials = {}, attachmentOrId, opts = {}) {
  const botToken = String(credentials?.botToken || '').trim();
  if (!botToken) {
    throw new Error('Slack Bot Token 不能为空');
  }

  const fetchFn = opts.fetchFn || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('Runtime fetch is unavailable for Slack attachment download');
  }

  const grantedScopes = Array.isArray(opts.grantedScopes)
    ? opts.grantedScopes.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  if (grantedScopes.length > 0 && !grantedScopes.includes('files:read')) {
    const err = new Error(
      'Slack Bot 缺少 files:read 权限，请在 Slack App OAuth & Permissions 中添加 files:read 并重新安装应用'
    );
    err.slackError = 'missing_scope';
    err.needed = 'files:read';
    throw err;
  }

  let attachment = null;
  let fileId = '';
  if (typeof attachmentOrId === 'string') {
    fileId = attachmentOrId.trim();
  } else if (attachmentOrId && typeof attachmentOrId === 'object') {
    attachment = normalizeSlackFile(attachmentOrId);
    fileId = String(attachment?.id || attachmentOrId.id || attachmentOrId.fileId || '').trim();
  }

  if (!fileId && !attachment?.downloadUrl) {
    throw new Error('fileId is required to download Slack attachment');
  }

  if (!attachment?.downloadUrl) {
    try {
      const infoRes = await slackApiCall(
        'files.info',
        botToken,
        { file: fileId },
        {
          httpMethod: 'GET',
          fetchFn,
          sleepFn: opts.sleepFn,
          timeoutMs: opts.timeoutMs ?? 10_000,
        }
      );
      const norm = normalizeSlackFile(infoRes?.file);
      if (!norm || !norm.downloadUrl) {
        throw new Error(`Slack 文件不可用或缺少下载地址 (${fileId})`);
      }
      attachment = norm;
    } catch (err) {
      if (err?.slackError === 'missing_scope' || String(err?.message || '').includes('missing_scope')) {
        const scopeErr = new Error(
          'Slack Bot 缺少 files:read 权限，无法获取文件信息 (missing_scope: files:read)'
        );
        scopeErr.slackError = 'missing_scope';
        scopeErr.needed = 'files:read';
        throw scopeErr;
      }
      throw err;
    }
  }

  const maxBytes = clampMaxBytes(opts.maxBytes);
  if (Number(attachment.size || 0) > maxBytes) {
    throw new Error(`Slack 附件大小 (${attachment.size} bytes) 超过限制 (${maxBytes} bytes)`);
  }

  const allowLocalTestServer = opts.allowLocalTestServer === true;
  const allowedHosts = Array.isArray(opts.allowedHosts) ? opts.allowedHosts : [];
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : defaultSleep;
  const maxRetries = Math.max(0, Math.min(5, Number(opts.retries ?? 2)));

  const probeAuthOrScope = async () => {
    if (fileId) {
      try {
        await slackApiCall(
          'files.info',
          botToken,
          { file: fileId },
          { httpMethod: 'GET', retries: 0, fetchFn, sleepFn, timeoutMs: 5000 }
        );
      } catch (probeErr) {
        if (probeErr?.slackError === 'missing_scope') {
          return { slackError: 'missing_scope', needed: String(probeErr?.needed || 'files:read') };
        }
        if (
          ['invalid_auth', 'token_revoked', 'not_authed', 'account_inactive'].includes(
            probeErr?.slackError
          )
        ) {
          return { slackError: probeErr.slackError };
        }
      }
    }
    try {
      let probedScopes = [];
      await slackApiCall(
        'auth.test',
        botToken,
        {},
        {
          httpMethod: 'POST',
          retries: 0,
          fetchFn,
          sleepFn,
          timeoutMs: 5000,
          onHeaders: (headers) => {
            const rawScopes = headers?.get?.('x-oauth-scopes') || '';
            if (rawScopes) {
              probedScopes = rawScopes
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean);
            }
          },
        }
      );
      if (probedScopes.length > 0 && !probedScopes.includes('files:read')) {
        return { slackError: 'missing_scope', needed: 'files:read' };
      }
    } catch (authErr) {
      if (
        ['invalid_auth', 'token_revoked', 'not_authed', 'account_inactive'].includes(
          authErr?.slackError
        )
      ) {
        return { slackError: authErr.slackError };
      }
    }
    return null;
  };

  let res = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let currentUrl = attachment.downloadUrl;
    const initialValidated = validateAttachmentUrl(currentUrl, { allowLocalTestServer, allowedHosts });
    let sendAuth =
      isSlackFirstPartyHost(initialValidated.host) || (allowLocalTestServer && initialValidated.isLocal);

    res = null;
    for (let hop = 0; hop <= MAX_ATTACHMENT_REDIRECTS; hop++) {
      const validated = validateAttachmentUrl(currentUrl, { allowLocalTestServer, allowedHosts });
      const headers = sendAuth ? { Authorization: `Bearer ${botToken}` } : {};
      res = await fetchFn(validated.url, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });

      if (res.status >= 300 && res.status < 400) {
        if (hop >= MAX_ATTACHMENT_REDIRECTS) {
          throw new Error('下载 Slack 附件重定向次数过多');
        }
        const location = res.headers?.get?.('location');
        if (!location) {
          throw new Error(`Slack 附件下载返回重定向 (${res.status}) 但缺少 Location`);
        }
        const nextUrl = new URL(location, validated.url).toString();
        const nextValidated = validateAttachmentUrl(nextUrl, { allowLocalTestServer, allowedHosts });
        // Strip Authorization when redirecting off slack.com / *.slack.com
        sendAuth = isSlackFirstPartyHost(nextValidated.host);
        currentUrl = nextValidated.url;
        continue;
      }
      break;
    }

    if (res && res.status === 429 && attempt < maxRetries) {
      const retryAfter = Math.max(1, Math.min(15, Number(res.headers?.get?.('retry-after') || 2)));
      await sleepFn(retryAfter * 1000);
      continue;
    }
    break;
  }

  if (!res) {
    throw new Error('Slack 附件下载未收到响应');
  }

  if (res.status === 429) {
    const err = new Error('Slack 附件下载失败: HTTP 429');
    err.status = 429;
    err.slackError = 'ratelimited';
    throw err;
  }

  if (res.status === 401 || res.status === 403) {
    const err = new Error(
      `Slack 附件下载被拒绝 (HTTP ${res.status})，请检查 Bot Token 是否有效且已授予 files:read 权限`
    );
    err.status = res.status;
    const probed = await probeAuthOrScope();
    if (probed?.slackError) {
      err.slackError = probed.slackError;
      if (probed.needed) err.needed = probed.needed;
    } else if (res.status === 401) {
      err.slackError = 'invalid_auth';
    }
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`Slack 附件下载失败: HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const respContentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
  const expectedMime = String(attachment.mimeType || '').toLowerCase();
  if (respContentType.includes('text/html') && !expectedMime.includes('text/html')) {
    const err = new Error(
      'Slack 附件下载返回了 HTML 页面而非文件内容，请确认 Bot Token 有效并拥有 files:read 权限'
    );
    const probed = await probeAuthOrScope();
    if (probed?.slackError) {
      err.slackError = probed.slackError;
      if (probed.needed) err.needed = probed.needed;
    }
    throw err;
  }

  const buffer = await readResponseBufferWithLimit(res, maxBytes);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const resolvedMime =
    attachment.mimeType || respContentType.split(';')[0].trim() || 'application/octet-stream';
  const isImage = Boolean(attachment.isImage || resolvedMime.toLowerCase().startsWith('image/'));

  return {
    id: attachment.id || fileId,
    name: attachment.name || attachment.title || fileId || 'attachment',
    mimeType: resolvedMime,
    size: buffer.length,
    isImage,
    buffer,
    sha256,
  };
}
