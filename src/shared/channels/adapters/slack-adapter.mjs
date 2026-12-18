import crypto from 'node:crypto';
import { isAllowedSlackAvatarUrl } from '../avatar-cache.mjs';

const SLACK_API_BASE = 'https://slack.com/api';

const DEFAULT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
const MIN_ATTACHMENT_MAX_BYTES = 1024;
const MAX_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;
const MAX_ATTACHMENT_REDIRECTS = 3;

export const SLACK_BOT_SCOPES = [
  'channels:read',
  'channels:history',
  'channels:join',
  'groups:read',
  'groups:history',
  'groups:write',
  'im:read',
  'im:history',
  'app_mentions:read',
  'chat:write',
  'reactions:write',
  'users:read',
  'files:read',
  'files:write',
  'assistant:write',
];

export const SLACK_SOCKET_BOT_EVENTS = [
  'message.channels',
  'message.groups',
  'message.im',
  'app_mention',
];

export const SLACK_APP_LEVEL_SCOPES = ['connections:write'];

export function buildSlackAppManifest({
  appName = 'GitHub Task Dispatch Control',
  displayName = 'Control',
  description = 'GitHub Task Dispatch Control channel bridge',
  socketMode = false,
  redirectUri = '',
} = {}) {
  const cleanName =
    String(appName || 'GitHub Task Dispatch Control').trim().slice(0, 35) || 'GitHub Task Dispatch';
  const cleanDisplayName =
    String(displayName || 'Control').trim().slice(0, 80) || 'Control';
  const cleanDesc =
    String(description || 'GitHub Task Dispatch Control channel bridge').trim().slice(0, 175) ||
    'GitHub Task Dispatch Control channel bridge';
  const cleanRedirect = String(redirectUri || '').trim();

  const oauthConfig = {
    ...(cleanRedirect ? { redirect_urls: [cleanRedirect] } : {}),
    scopes: {
      bot: [...SLACK_BOT_SCOPES],
    },
  };

  const manifest = {
    display_information: {
      name: cleanName,
      description: cleanDesc,
    },
    features: {
      bot_user: {
        display_name: cleanDisplayName,
        always_online: Boolean(socketMode),
      },
      agent_view: {
        agent_description: cleanDesc,
      },
    },
    oauth_config: oauthConfig,
    settings: {
      org_deploy_enabled: false,
      socket_mode_enabled: Boolean(socketMode),
      token_rotation_enabled: false,
    },
  };
  if (socketMode) {
    manifest.settings.event_subscriptions = {
      bot_events: [...SLACK_SOCKET_BOT_EVENTS],
    };
  }
  return manifest;
}

export function buildSlackAppCreateUrl({
  appName = 'GitHub Task Dispatch Control',
  socketMode = false,
} = {}) {
  const manifest = buildSlackAppManifest({ appName, socketMode });
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
}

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

const SKIP_SUBTYPES = new Set([
  'channel_join',
  'channel_leave',
  'channel_topic',
  'channel_purpose',
  'channel_name',
  'channel_archive',
  'channel_unarchive',
]);

const userDisplayCache = new Map();

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function normalizeSlackControlChannelName(repoOrName = '') {
  const raw = String(repoOrName || '').trim();
  const shortPart = raw.includes('/') ? raw.split('/').pop() : raw;
  let slug = String(shortPart || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  if (!slug) slug = 'repo';
  const prefixed = slug.startsWith('ctrl-') && slug.length > 5 ? slug : `ctrl-${slug}`;
  return prefixed.slice(0, 80).replace(/[-_]+$/g, '') || 'ctrl-repo';
}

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

function slackTsToMs(ts = '') {
  const n = Number(ts);
  return Number.isFinite(n) ? Math.round(n * 1000) : Date.now();
}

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
      const friendly = USER_FRIENDLY_ERRORS[code];
      const msg = friendly ? `${friendly} (${code})` : `Slack API error (${method}): ${code}`;
      const err = new Error(msg);
      err.slackError = code;
      err.needed = data?.needed || '';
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

export function normalizeSlackUser(u) {
  const profile = u?.profile || {};
  const id = String(u?.id || u?.user_id || '').trim();
  const name = String(u?.name || id).trim();
  const displayName = String(profile.display_name || u?.real_name || name || id).trim();
  const avatarUrl = String(
    profile.image_72 || profile.image_48 || profile.image_32 || profile.image_192 || ''
  ).trim();
  return {
    id,
    user_id: id,
    name,
    display_name: displayName,
    real_name: String(u?.real_name || '').trim(),
    avatar_url: avatarUrl,
    bot_id: String(profile.bot_id || u?.bot_id || '').trim(),
    is_bot: Boolean(u?.is_bot || u?.is_app_user),
  };
}

export async function fetchSlackBotAvatarUrl({
  botToken,
  botId = '',
  userId = '',
  fetchFn,
  sleepFn,
} = {}) {
  const token = String(botToken || '').trim();
  const cleanBotId = String(botId || '').trim();
  const cleanUserId = String(userId || '').trim();
  if (!token) return '';

  if (cleanBotId) {
    try {
      const botRes = await slackApiCall(
        'bots.info',
        token,
        { bot: cleanBotId },
        { httpMethod: 'GET', retries: 0, timeoutMs: 2500, fetchFn, sleepFn }
      );
      const icons = botRes?.bot?.icons || {};
      const candidate = String(icons.image_72 || icons.image_48 || icons.image_36 || '').trim();
      if (isAllowedSlackAvatarUrl(candidate)) return candidate;
    } catch {
      // Fall back to users.info
    }
  }

  if (cleanUserId) {
    try {
      const userRes = await slackApiCall(
        'users.info',
        token,
        { user: cleanUserId },
        { httpMethod: 'GET', retries: 0, timeoutMs: 2500, fetchFn, sleepFn }
      );
      const profile = userRes?.user?.profile || {};
      const candidate = String(
        profile.image_72 || profile.image_48 || profile.image_32 || profile.image_192 || ''
      ).trim();
      if (isAllowedSlackAvatarUrl(candidate)) return candidate;
    } catch {
      // Best-effort only
    }
  }

  return '';
}

export function extractSlackMentionUserIds(rawMessages = []) {
  const ids = new Set();
  for (const m of Array.isArray(rawMessages) ? rawMessages : []) {
    if (!m) continue;
    const sender = String(m.user || '').trim();
    if (sender) ids.add(sender);
    const matches = String(m.text || '').matchAll(/<@([A-Z0-9_]+)(?:\|[^>]+)?>/g);
    for (const match of matches) {
      const mentioned = String(match[1] || '').trim();
      if (mentioned) ids.add(mentioned);
    }
  }
  return Array.from(ids);
}

export async function syncSlackWorkspaceUsers(
  credentials = {},
  { maxPages = 5, fetchFn, sleepFn } = {}
) {
  const botToken = String(credentials?.botToken || '').trim();
  if (!botToken) return [];
  const clampedPages = Math.max(1, Math.min(20, Number(maxPages) || 5));
  const users = [];
  const seenCursors = new Set();
  let cursor = '';

  for (let page = 0; page < clampedPages; page++) {
    const res = await slackApiCall(
      'users.list',
      botToken,
      {
        limit: 200,
        ...(cursor ? { cursor } : {}),
      },
      { httpMethod: 'GET', fetchFn, sleepFn, retries: 1 }
    );
    for (const rawUser of Array.isArray(res?.members) ? res.members : []) {
      if (!rawUser || rawUser.deleted) continue;
      const norm = normalizeSlackUser(rawUser);
      if (norm.id) users.push(norm);
    }
    const next = String(res?.response_metadata?.next_cursor || '').trim();
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }

  return users;
}

export async function resolveSlackUserDirectory(
  botToken,
  { db = null, accountId = '', userIds = [], fetchFn, sleepFn } = {}
) {
  const namesMap = new Map();
  if (db && accountId && typeof db.listChannelUsers === 'function') {
    for (const u of db.listChannelUsers(accountId, { includeBots: true })) {
      const label = String(u.display_name || u.real_name || u.name || '').trim();
      if (u.user_id && label) {
        namesMap.set(u.user_id, label);
      }
    }
  }

  const missingIds = Array.from(
    new Set(
      (Array.isArray(userIds) ? userIds : [])
        .map((u) => String(u || '').trim())
        .filter((u) => u && (!namesMap.has(u) || namesMap.get(u) === u))
    )
  ).slice(0, 15);

  if (!botToken || missingIds.length === 0) {
    return namesMap;
  }

  const resolvedRecords = [];
  await Promise.all(
    missingIds.map(async (uid) => {
      if (userDisplayCache.has(uid)) {
        const cached = userDisplayCache.get(uid);
        if (cached && cached !== uid) {
          namesMap.set(uid, cached);
          return;
        }
      }
      try {
        const res = await slackApiCall(
          'users.info',
          botToken,
          { user: uid },
          { httpMethod: 'GET', retries: 0, timeoutMs: 3000, fetchFn, sleepFn }
        );
        const norm = normalizeSlackUser(res?.user || { id: uid });
        const label = norm.display_name || norm.name || uid;
        if (userDisplayCache.size > 500) userDisplayCache.clear();
        userDisplayCache.set(uid, label);
        namesMap.set(uid, label);
        resolvedRecords.push(norm);
      } catch {
        if (!namesMap.has(uid)) namesMap.set(uid, uid);
      }
    })
  );

  if (db && accountId && resolvedRecords.length > 0 && typeof db.upsertChannelUsers === 'function') {
    try {
      db.upsertChannelUsers(accountId, resolvedRecords, Date.now());
    } catch {
      // ignore non-fatal DB cache write error
    }
  }

  return namesMap;
}

export async function resolveSlackSenderNames(botToken, userIds = [], { fetchFn, sleepFn } = {}) {
  return resolveSlackUserDirectory(botToken, { userIds, fetchFn, sleepFn });
}

const IMAGE_FILETYPES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);

function normalizeSlackFile(f) {
  if (!f || f.mode === 'tombstone') return null;
  const id = String(f.id || f.fileId || '').trim();
  if (!id) return null;
  const mimeType = String(f.mimeType || f.mimetype || f.mime_type || 'application/octet-stream').trim();
  const filetype = String(f.filetype || '').trim();
  const isImage = Boolean(
    f.isImage ?? (mimeType.toLowerCase().startsWith('image/') || IMAGE_FILETYPES.has(filetype.toLowerCase()))
  );
  return {
    id,
    name: String(f.name || f.title || id).trim(),
    title: String(f.title || f.name || '').trim(),
    mimeType,
    filetype,
    size: Math.max(0, Number(f.size || 0) || 0),
    isImage,
    downloadUrl: String(f.downloadUrl || f.url_private_download || f.url_private || '').trim(),
    permalink: String(f.permalink || '').trim(),
    mode: String(f.mode || '').trim(),
  };
}

function normalizeSlackFiles(files) {
  if (!Array.isArray(files)) return [];
  const out = [];
  for (const f of files) {
    const norm = normalizeSlackFile(f);
    if (norm) out.push(norm);
  }
  return out;
}

export function decodeSlackEntities(str) {
  return String(str || '').replace(/&(amp|lt|gt);/g, (m, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    return m;
  });
}

export function cleanSlackMessageText(rawText, resolvedNamesMap = null) {
  const raw = String(rawText || '');
  if (!raw.trim()) return '';
  let text = raw.replace(/<@([A-Z0-9_]+)(?:\|([^>]+))?>/g, (full, uid, inlineLabel) => {
    const resolved =
      resolvedNamesMap && typeof resolvedNamesMap.get === 'function'
        ? String(resolvedNamesMap.get(uid) || '').trim()
        : '';
    if (resolved && resolved !== uid) return `@${resolved}`;
    const fallback = String(inlineLabel || '').trim();
    return fallback ? `@${fallback}` : full;
  });
  text = text
    .replace(/<mailto:([^|>\s]+)\|([^>]+)>/g, '$2')
    .replace(/<mailto:([^>\s]+)>/g, '$1')
    .replace(/<(https?:\/\/[^|>\s]+)\|([^>]+)>/g, (_, url, label) =>
      label.trim() === url.trim() ? url : `${label} (${url})`
    )
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
    .replace(/<#[A-Z0-9_]+\|([^>]+)>/g, '#$1')
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/gi, (_, kind) => `@${kind.toLowerCase()}`);
  return decodeSlackEntities(text);
}

export function formatSlackOutgoingMentions(text, users = []) {
  const src = String(text || '');
  const byLowerKey = new Map([
    ['here', { key: 'here', slack: '<!here>', display: '@here', isBot: false }],
    ['channel', { key: 'channel', slack: '<!channel>', display: '@channel', isBot: false }],
    ['everyone', { key: 'everyone', slack: '<!everyone>', display: '@everyone', isBot: false }],
  ]);
  const idToDisplay = new Map();
  for (const u of Array.isArray(users) ? users : []) {
    const uid = String(u?.id || u?.user_id || '').trim();
    if (!uid || uid === 'USLACKBOT') continue;
    const label = String(u.display_name || u.real_name || u.name || uid).trim();
    if (!label) continue;
    idToDisplay.set(uid, label);
    for (const candidateRaw of [u.display_name, u.name, u.real_name]) {
      const candidate = String(candidateRaw || '').trim();
      if (!candidate) continue;
      const lower = candidate.toLowerCase();
      const existing = byLowerKey.get(lower);
      if (!existing || (!u.is_bot && existing.isBot)) {
        byLowerKey.set(lower, {
          key: candidate,
          slack: `<@${uid}>`,
          display: `@${label}`,
          isBot: Boolean(u.is_bot),
        });
      }
    }
  }

  const candidates = Array.from(byLowerKey.values()).sort((a, b) => b.key.length - a.key.length);
  const codeSegments = src.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  let slackOut = '';
  let displayOut = '';
  let resolvedCount = 0;

  for (const seg of codeSegments) {
    if (!seg) continue;
    if (
      (seg.startsWith('```') && seg.endsWith('```') && seg.length >= 6) ||
      (seg.startsWith('`') && seg.endsWith('`') && seg.length >= 2)
    ) {
      slackOut += seg;
      displayOut += seg;
      continue;
    }

    const tokenParts = seg.split(/(<@[A-Z0-9_]+>|<!(?:here|channel|everyone)(?:\|[^>]+)?>)/g);
    for (const part of tokenParts) {
      if (!part) continue;
      const userTok = part.match(/^<@([A-Z0-9_]+)>$/);
      if (userTok) {
        slackOut += part;
        displayOut += `@${idToDisplay.get(userTok[1]) || userTok[1]}`;
        continue;
      }
      const bcTok = part.match(/^<!(here|channel|everyone)(?:\|[^>]+)?>$/);
      if (bcTok) {
        slackOut += part;
        displayOut += `@${bcTok[1]}`;
        continue;
      }

      const partLower = part.toLowerCase();
      let idx = 0;
      while (idx < part.length) {
        const at = part.indexOf('@', idx);
        if (at === -1) {
          const tail = part.slice(idx);
          slackOut += tail;
          displayOut += tail;
          break;
        }
        if (at > idx) {
          const head = part.slice(idx, at);
          slackOut += head;
          displayOut += head;
        }
        const prevCh = at > 0 ? part[at - 1] : '';
        if (prevCh && /[A-Za-z0-9._+-]/.test(prevCh)) {
          slackOut += '@';
          displayOut += '@';
          idx = at + 1;
          continue;
        }
        let matched = null;
        for (const c of candidates) {
          const kLower = c.key.toLowerCase();
          if (!partLower.startsWith(kLower, at + 1)) continue;
          const endPos = at + 1 + c.key.length;
          const nextCh = endPos < part.length ? part[endPos] : '';
          if (!nextCh || !/[A-Za-z0-9._-]/.test(nextCh)) {
            matched = { entry: c, endPos };
            break;
          }
        }
        if (matched) {
          slackOut += matched.entry.slack;
          displayOut += matched.entry.display;
          resolvedCount += 1;
          idx = matched.endPos;
        } else {
          slackOut += '@';
          displayOut += '@';
          idx = at + 1;
        }
      }
    }
  }

  return { slackText: slackOut, displayText: displayOut, resolvedCount };
}

export function normalizeSlackMsg(m, channelId, senderNames = new Map()) {
  const ts = String(m?.ts || '').trim();
  const threadTs = String(m?.thread_ts || '').trim();
  const senderId = String(m?.user || m?.bot_id || '').trim();
  const botId = String(m?.bot_id || '').trim();
  const isBot = Boolean(botId || m?.subtype === 'bot_message');
  const senderName =
    String(m?.username || '').trim() ||
    senderNames.get(senderId) ||
    senderId ||
    'unknown';
  const attachments = normalizeSlackFiles(m?.files);

  let rawText = String(m?.text || '').trim();
  if (!rawText && Array.isArray(m?.attachments) && m.attachments.length > 0) {
    rawText = m.attachments
      .map((a) => String(a?.fallback || a?.text || a?.title || '').trim())
      .filter(Boolean)
      .join('\n');
  }
  const text = cleanSlackMessageText(rawText, senderNames).trim();

  return {
    messageId: ts,
    threadId: threadTs && threadTs !== ts ? threadTs : '',
    channelId,
    senderId,
    senderName,
    botId,
    isBot,
    isDirectMessage: String(channelId || '').startsWith('D'),
    text,
    attachments,
    createdAtMs: slackTsToMs(ts),
    raw: {
      ts,
      thread_ts: threadTs || undefined,
      subtype: m?.subtype || undefined,
      reply_count: Number(m?.reply_count || 0),
      bot_id: botId || undefined,
      text: rawText || undefined,
    },
  };
}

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

function validateAttachmentUrl(rawUrl, { allowLocalTestServer = false, allowedHosts = [] } = {}) {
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

  throw new Error('Slack 附件响应体不可读取');
}

export const slackAdapter = {
  id: 'slack',
  name: 'Slack',
  status: 'available',
  description: '通过 Slack Bot 在指定频道或线程接收 @Control 指令，并将高风险阻塞或合并提醒发回频道。',
  normalizeControlChannelName: normalizeSlackControlChannelName,
  capabilities: {
    inbound: true,
    outbound: true,
    threads: true,
    mentions: true,
    channelDiscovery: true,
    attachments: true,
    reactions: true,
  },
  credentialFields: [
    {
      key: 'botToken',
      label: 'Slack Bot Token (xoxb-...)',
      type: 'password',
      required: true,
      placeholder: 'xoxb-...',
      helpText:
        '在 Slack App 的 OAuth & Permissions 复制 Bot Token，并将 Bot (/invite @你的机器人) 拉入目标频道。',
    },
  ],
  onboarding: {
    appFactorySupported: true,
    configTokensUrl: 'https://api.slack.com/apps',
    createAppLabel: '一键创建 Slack App（预填 Manifest）',
    createAppUrl: buildSlackAppCreateUrl({ socketMode: false }),
    socketCreateAppUrl: buildSlackAppCreateUrl({ socketMode: true }),
    requiredBotScopes: [...SLACK_BOT_SCOPES],
    appLevelScopes: [...SLACK_APP_LEVEL_SCOPES],
    socketBotEvents: [...SLACK_SOCKET_BOT_EVENTS],
    steps: [
      '点击上方链接使用预设 Manifest 一键创建 Slack App（已自动勾选所需 Bot Scopes）。',
      '在 OAuth & Permissions 页面安装到工作区并复制 Bot User OAuth Token (xoxb-...)。',
      '在 Slack 目标频道内执行 /invite @Control 将机器人拉入频道。',
    ],
    socketSteps: [
      '使用 Socket Mode Manifest 一键创建 Slack App（已开启 Socket Mode 并订阅频道消息与 @提及事件）。',
      '在 Basic Information -> App-Level Tokens 生成带有 connections:write 权限的 Token (xapp-...)。',
      '在 OAuth & Permissions 安装应用并复制 Bot Token (xoxb-...)，两项 Token 均填入下方配置。',
    ],
  },

  async verifyCredentials(credentials = {}, opts = {}) {
    const botToken = String(credentials.botToken || '').trim();
    let scopes = [];
    const res = await slackApiCall(
      'auth.test',
      botToken,
      {},
      {
        httpMethod: 'POST',
        fetchFn: opts.fetchFn,
        sleepFn: opts.sleepFn,
        onHeaders: (headers) => {
          const granted = headers?.get?.('x-oauth-scopes') || '';
          if (granted) {
            scopes = granted
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
          }
        },
      }
    );

    if (!res?.user_id) {
      throw new Error('Slack auth.test 未返回有效的 user_id');
    }

    return {
      accountId: String(res.user_id || '').trim(),
      botId: String(res.bot_id || '').trim(),
      accountName: String(res.user || '').trim(),
      workspaceId: String(res.team_id || '').trim(),
      workspaceName: String(res.team || '').trim(),
      scopes,
    };
  },

  async listConversations(credentials = {}, opts = {}) {
    const botToken = String(credentials.botToken || '').trim();
    const maxPages = Math.max(1, Math.min(20, Number(opts.maxPages) || 5));

    const fetchPages = async (types) => {
      const items = [];
      const seenIds = new Set();
      const seenCursors = new Set();
      let cursor = '';

      for (let page = 0; page < maxPages; page++) {
        const res = await slackApiCall(
          'conversations.list',
          botToken,
          {
            types,
            exclude_archived: true,
            limit: 200,
            ...(cursor ? { cursor } : {}),
          },
          { httpMethod: 'GET', fetchFn: opts.fetchFn, sleepFn: opts.sleepFn }
        );

        const pageChannels = Array.isArray(res?.channels) ? res.channels : [];
        for (const c of pageChannels) {
          const id = String(c?.id || '').trim();
          if (!id || seenIds.has(id)) continue;
          seenIds.add(id);
          items.push(c);
        }

        const next = String(res?.response_metadata?.next_cursor || '').trim();
        if (!next || pageChannels.length === 0 || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
      return items;
    };

    let rawChannels;
    try {
      rawChannels = await fetchPages('public_channel,private_channel,im');
    } catch (err) {
      if (err?.slackError === 'missing_scope') {
        try {
          rawChannels = await fetchPages('public_channel,private_channel');
        } catch (err2) {
          if (err2?.slackError !== 'missing_scope') {
            throw err2;
          }
          const merged = [];
          const seenIds = new Set();
          let scopeErrorCount = 0;
          let lastScopeErr = err2;
          for (const singleType of ['public_channel', 'private_channel', 'im']) {
            try {
              const part = await fetchPages(singleType);
              for (const ch of part) {
                const cid = String(ch?.id || '').trim();
                if (!cid || seenIds.has(cid)) continue;
                seenIds.add(cid);
                merged.push(ch);
              }
            } catch (singleErr) {
              if (singleErr?.slackError !== 'missing_scope') {
                throw singleErr;
              }
              scopeErrorCount += 1;
              lastScopeErr = singleErr;
            }
          }
          if (scopeErrorCount === 3) {
            throw lastScopeErr;
          }
          rawChannels = merged;
        }
      } else {
        throw err;
      }
    }

    const activeChannels = rawChannels.filter((c) => !(c?.is_im && c?.is_user_deleted));
    const imUserIds = Array.from(
      new Set(
        activeChannels
          .filter((c) => c?.is_im && c?.user)
          .map((c) => String(c.user || '').trim())
          .filter(Boolean)
      )
    );

    const userNames =
      imUserIds.length > 0
        ? await resolveSlackUserDirectory(botToken, {
            db: opts.db || null,
            accountId: opts.accountId || '',
            userIds: imUserIds,
            fetchFn: opts.fetchFn,
            sleepFn: opts.sleepFn,
          })
        : new Map();

    return activeChannels
      .map((c) => {
        const id = String(c.id || '').trim();
        const isIm = Boolean(c.is_im);
        const userId = isIm ? String(c.user || '').trim() : '';
        const name = isIm
          ? String((userId && userNames.get(userId)) || userId || id).trim()
          : String(c.name || id).trim();
        return {
          id,
          name,
          kind: isIm ? 'im' : c.is_private ? 'private_channel' : 'public_channel',
          isMember: isIm ? true : Boolean(c.is_member),
          userId,
          memberCount: Number(c.num_members || 0),
        };
      })
      .filter((c) => c.id)
      .sort((a, b) => {
        if (a.isMember !== b.isMember) return a.isMember ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  },

  async ensurePrivateChannel(
    credentials = {},
    {
      repo = '',
      channelName = '',
      inviteUserIds = [],
      botUserId = '',
      autoSuffixOnNameTaken = false,
      maxAutoSuffixAttempts = 10,
      excludeChannelIds = [],
      privateOnly = false,
      fetchFn,
      sleepFn,
    } = {}
  ) {
    const botToken = String(credentials?.botToken || '').trim();
    if (!botToken) {
      throw new Error('Slack Bot Token 不能为空');
    }

    const excludedIds = new Set(
      (Array.isArray(excludeChannelIds) ? excludeChannelIds : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean)
    );
    const targetName = normalizeSlackControlChannelName(channelName || repo);
    const visibleChannelNames = new Set();
    const visibleChannelsByName = new Map();
    const recordVisibleChannel = (c) => {
      const cname = String(c?.name || '').trim().toLowerCase();
      if (!cname) return;
      visibleChannelNames.add(cname);
      const prev = visibleChannelsByName.get(cname);
      if (!prev || (!prev.is_member && c?.is_member)) {
        visibleChannelsByName.set(cname, c);
      }
    };

    const findChannelByTypes = async (types) => {
      const seenCursors = new Set();
      let cursor = '';
      for (let page = 0; page < 5; page++) {
        const res = await slackApiCall(
          'conversations.list',
          botToken,
          {
            types,
            exclude_archived: true,
            limit: 200,
            ...(cursor ? { cursor } : {}),
          },
          { httpMethod: 'GET', fetchFn, sleepFn }
        );
        const list = Array.isArray(res?.channels) ? res.channels : [];
        for (const c of list) {
          recordVisibleChannel(c);
        }
        const found = list.find(
          (c) => String(c?.name || '').trim().toLowerCase() === targetName
        );
        if (found) return found;
        const next = String(res?.response_metadata?.next_cursor || '').trim();
        if (!next || list.length === 0 || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
      return null;
    };

    const findReusableSuffixedPrivateChannel = (baseName) => {
      const escapedBase = String(baseName || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!escapedBase) return null;
      const re = new RegExp(`^${escapedBase}-([2-9]\\d*)$`);
      let best = null;
      let bestNum = Infinity;
      for (const [cname, c] of visibleChannelsByName.entries()) {
        if (!c?.is_private || !c?.is_member) continue;
        if (excludedIds.has(String(c?.id || '').trim())) continue;
        const match = cname.match(re);
        if (!match) continue;
        const num = Number(match[1]);
        if (Number.isFinite(num) && num < bestNum) {
          bestNum = num;
          best = c;
        }
      }
      return best;
    };

    const suggestNextChannelName = (baseName) => {
      const match = String(baseName || '').match(/^(.*?)-([2-9]\d*)$/);
      const base = (match ? match[1] : String(baseName || 'ctrl-repo')).replace(/[-_]+$/g, '') || 'ctrl';
      let nextNum = match ? Number(match[2]) + 1 : 2;
      for (let i = 0; i < 100; i++) {
        const suffix = `-${nextNum}`;
        const maxBaseLen = Math.max(1, 80 - suffix.length);
        const trimmedBase = base.slice(0, maxBaseLen).replace(/[-_]+$/g, '') || 'ctrl';
        const candidate = `${trimmedBase}${suffix}`;
        if (!visibleChannelNames.has(candidate)) {
          return candidate;
        }
        nextNum += 1;
      }
      return `${base.slice(0, 74)}-${Date.now().toString(36).slice(-4)}`;
    };

    const findChannelByName = async () => {
      try {
        return await findChannelByTypes('public_channel,private_channel');
      } catch (err) {
        if (err?.slackError !== 'missing_scope') throw err;
        let scopeErrorCount = 0;
        let lastScopeErr = err;
        for (const singleType of ['private_channel', 'public_channel']) {
          try {
            const found = await findChannelByTypes(singleType);
            if (found) return found;
          } catch (singleErr) {
            if (singleErr?.slackError !== 'missing_scope') throw singleErr;
            scopeErrorCount += 1;
            lastScopeErr = singleErr;
          }
        }
        if (scopeErrorCount === 2) throw lastScopeErr;
        return null;
      }
    };

    const isReusableVisibleChannel = (c) =>
      Boolean(
        c &&
          c.id &&
          !excludedIds.has(String(c.id).trim()) &&
          (privateOnly ? c.is_private && c.is_member : !c.is_private || c.is_member)
      );

    let channelId = '';
    let resolvedName = targetName;
    let isPrivate = true;
    let created = false;
    let reused = false;
    let fallbackFromName = '';

    const existing = await findChannelByName();
    if (isReusableVisibleChannel(existing)) {
      channelId = String(existing.id || '').trim();
      resolvedName = String(existing.name || targetName).trim();
      isPrivate = Boolean(existing.is_private);
      created = false;
      reused = true;
      if (!isPrivate && !existing.is_member) {
        await this.joinConversation({ botToken }, { channelId, fetchFn, sleepFn });
      }
    } else {
      try {
        const createdRes = await slackApiCall(
          'conversations.create',
          botToken,
          { name: targetName, is_private: true },
          { httpMethod: 'POST', fetchFn, sleepFn }
        );
        channelId = String(createdRes?.channel?.id || '').trim();
        resolvedName = String(createdRes?.channel?.name || targetName).trim();
        isPrivate = createdRes?.channel?.is_private !== false;
        created = true;
        reused = false;
      } catch (err) {
        if (err?.slackError === 'name_taken') {
          const raced = await findChannelByName();
          if (isReusableVisibleChannel(raced)) {
            channelId = String(raced.id || '').trim();
            resolvedName = String(raced.name || targetName).trim();
            isPrivate = Boolean(raced.is_private);
            created = false;
            reused = true;
            if (!isPrivate && !raced.is_member) {
              await this.joinConversation({ botToken }, { channelId, fetchFn, sleepFn });
            }
          } else {
            let resolvedFallback = false;
            if (autoSuffixOnNameTaken === true) {
              const reusableSuffix = findReusableSuffixedPrivateChannel(targetName);
              if (reusableSuffix) {
                channelId = String(reusableSuffix.id || '').trim();
                resolvedName = String(reusableSuffix.name || targetName).trim();
                isPrivate = true;
                created = false;
                reused = true;
                fallbackFromName = targetName;
                resolvedFallback = Boolean(channelId);
              } else {
                const maxAttempts = Math.max(1, Math.min(20, Number(maxAutoSuffixAttempts) || 10));
                for (let attempt = 0; attempt < maxAttempts; attempt++) {
                  const candidate = suggestNextChannelName(targetName);
                  visibleChannelNames.add(candidate);
                  try {
                    const fallbackRes = await slackApiCall(
                      'conversations.create',
                      botToken,
                      { name: candidate, is_private: true },
                      { httpMethod: 'POST', fetchFn, sleepFn }
                    );
                    channelId = String(fallbackRes?.channel?.id || '').trim();
                    resolvedName = String(fallbackRes?.channel?.name || candidate).trim();
                    isPrivate = fallbackRes?.channel?.is_private !== false;
                    created = true;
                    reused = false;
                    fallbackFromName = targetName;
                    resolvedFallback = Boolean(channelId);
                    break;
                  } catch (err2) {
                    if (err2?.slackError === 'name_taken') {
                      continue;
                    }
                    throw err2;
                  }
                }
              }
            }

            if (!resolvedFallback) {
              const suggestedChannelName = suggestNextChannelName(targetName);
              return {
                ok: false,
                nameTaken: true,
                slackError: 'name_taken',
                channelName: targetName,
                suggestedChannelName,
                error: `频道名 #${targetName} 已被工作区中不可见或已归档的频道占用，可改用 #${suggestedChannelName} 或在 Slack 中先邀请该 Bot 加入`,
              };
            }
          }
        } else {
          throw err;
        }
      }
    }

    if (!channelId) {
      throw new Error(`未能创建或解析 Slack 频道 #${targetName}`);
    }

    const cleanBotUserId = String(botUserId || '').trim();
    const uniqueInviteIds = Array.from(
      new Set(
        (Array.isArray(inviteUserIds) ? inviteUserIds : [])
          .map((u) => String(u || '').trim())
          .filter((u) => u && (!cleanBotUserId || u !== cleanBotUserId))
      )
    );

    const invitedUserIds = [];
    const inviteErrors = [];
    for (const uid of uniqueInviteIds) {
      try {
        await slackApiCall(
          'conversations.invite',
          botToken,
          { channel: channelId, users: uid },
          { httpMethod: 'POST', fetchFn, sleepFn }
        );
        invitedUserIds.push(uid);
      } catch (err) {
        if (err?.slackError === 'already_in_channel') {
          invitedUserIds.push(uid);
          continue;
        }
        if (err?.slackError === 'cant_invite_self') {
          continue;
        }
        inviteErrors.push({
          userId: uid,
          error: err?.message || String(err),
          slackError: err?.slackError || '',
        });
      }
    }

    return {
      ok: true,
      created,
      reused,
      channelId,
      channelName: resolvedName,
      kind: isPrivate ? 'private_channel' : 'public_channel',
      isMember: true,
      invitedUserIds,
      ...(fallbackFromName ? { fallbackFromName } : {}),
      ...(inviteErrors.length > 0 ? { inviteErrors } : {}),
    };
  },

  async fetchMessages(
    credentials = {},
    {
      channelId,
      oldestCursor = '',
      latestCursor = '',
      seededCursor = '',
      threadWatermarks = null,
      limit = 50,
      maxPages = 5,
      maxThreadsToSync = 15,
      maxThreadPages = 3,
      db = null,
      accountId = '',
      fetchFn,
      sleepFn,
    } = {}
  ) {
    const botToken = String(credentials.botToken || '').trim();
    const cleanChannel = String(channelId || '').trim();
    const cleanLatest = String(latestCursor || '').trim();
    if (!cleanChannel) {
      throw new Error('Slack channelId 不能为空');
    }

    const clampedLimit = Math.max(1, Math.min(100, Number(limit) || 50));
    const clampedMaxPages = Math.max(1, Math.min(20, Number(maxPages) || 5));
    const clampedMaxThreads = Math.max(1, Math.min(50, Number(maxThreadsToSync) || 15));
    const clampedMaxThreadPages = Math.max(1, Math.min(10, Number(maxThreadPages) || 3));

    const watermarksIn =
      threadWatermarks instanceof Map
        ? Object.fromEntries(threadWatermarks.entries())
        : threadWatermarks && typeof threadWatermarks === 'object'
          ? threadWatermarks
          : {};

    const topLevelMsgs = [];
    const seenTopTs = new Set();
    const seenHistoryCursors = new Set();
    let pageCursor = '';
    let truncated = false;
    let minTopLevelTs = '';

    for (let page = 0; page < clampedMaxPages; page++) {
      const params = {
        channel: cleanChannel,
        limit: clampedLimit,
      };
      if (cleanLatest) {
        params.latest = cleanLatest;
        params.inclusive = 'false';
      }
      if (pageCursor) {
        params.cursor = pageCursor;
      }

      const hist = await slackApiCall('conversations.history', botToken, params, {
        httpMethod: 'GET',
        fetchFn,
        sleepFn,
      });

      const pageMsgs = Array.isArray(hist?.messages) ? hist.messages : [];
      let newInPage = 0;
      let minPageTs = '';

      for (const m of pageMsgs) {
        const ts = String(m?.ts || '').trim();
        if (!ts) continue;
        if (!minPageTs || compareSlackTs(ts, minPageTs) < 0) {
          minPageTs = ts;
        }
        if (
          (!cleanLatest || compareSlackTs(ts, cleanLatest) < 0) &&
          (!minTopLevelTs || compareSlackTs(ts, minTopLevelTs) < 0)
        ) {
          minTopLevelTs = ts;
        }
        if (!seenTopTs.has(ts)) {
          seenTopTs.add(ts);
          topLevelMsgs.push(m);
          newInPage++;
        }
      }

      const nextPageCursor = String(hist?.response_metadata?.next_cursor || '').trim();
      if (!oldestCursor || !nextPageCursor || pageMsgs.length === 0 || newInPage === 0) {
        break;
      }
      if (minPageTs && compareSlackTs(minPageTs, oldestCursor) <= 0) {
        break;
      }
      if (seenHistoryCursors.has(nextPageCursor)) {
        break;
      }
      seenHistoryCursors.add(nextPageCursor);

      if (page + 1 >= clampedMaxPages) {
        truncated = true;
        break;
      }
      pageCursor = nextPageCursor;
    }

    const updatedThreadWatermarks = {};
    const acceptedReplies = new Map();

    const getThreadBaseline = (parentTs) => {
      const base = String(seededCursor || oldestCursor || '').trim();
      const wm = String(watermarksIn[parentTs] || '').trim();
      if (wm && (!base || compareSlackTs(wm, base) > 0)) {
        return wm;
      }
      return base;
    };

    if (!oldestCursor) {
      // Cold start: seed latest_reply watermarks for active threads so old history is not replayed
      for (const m of topLevelMsgs) {
        const ts = String(m?.ts || '').trim();
        const latestReply = String(m?.latest_reply || '').trim();
        if (ts && Number(m?.reply_count || 0) > 0 && latestReply) {
          updatedThreadWatermarks[ts] = latestReply;
        }
      }
    } else {
      // Poll updated threads even when parent.ts <= oldestCursor (Slack history omits parent when oldest is set)
      const updatedThreads = topLevelMsgs
        .filter((m) => {
          const ts = String(m?.ts || '').trim();
          const latestReply = String(m?.latest_reply || '').trim();
          if (!ts || Number(m?.reply_count || 0) <= 0 || !latestReply) return false;
          const baseline = getThreadBaseline(ts);
          return !baseline || compareSlackTs(latestReply, baseline) > 0;
        })
        .sort((a, b) => compareSlackTs(String(b.latest_reply || ''), String(a.latest_reply || '')))
        .slice(0, clampedMaxThreads);

      for (const parent of updatedThreads) {
        const parentTs = String(parent.ts || '').trim();
        const baseline = getThreadBaseline(parentTs);
        try {
          const threadMsgs = [];
          const seenReplyTs = new Set();
          const seenReplyCursors = new Set();
          let replyCursor = '';
          let hitMaxThreadPages = false;

          for (let rPage = 0; rPage < clampedMaxThreadPages; rPage++) {
            const repParams = {
              channel: cleanChannel,
              ts: parentTs,
              limit: 100,
            };
            if (baseline) {
              repParams.oldest = baseline;
              repParams.inclusive = 'false';
            }
            if (replyCursor) {
              repParams.cursor = replyCursor;
            }

            const rep = await slackApiCall('conversations.replies', botToken, repParams, {
              httpMethod: 'GET',
              fetchFn,
              sleepFn,
            });
            const repPageMsgs = Array.isArray(rep?.messages) ? rep.messages : [];
            let newReplyCount = 0;
            for (const replyMsg of repPageMsgs) {
              const rTs = String(replyMsg?.ts || '').trim();
              if (!rTs || seenReplyTs.has(rTs)) continue;
              seenReplyTs.add(rTs);
              threadMsgs.push(replyMsg);
              newReplyCount++;
            }

            const nextReplyCursor = String(rep?.response_metadata?.next_cursor || '').trim();
            if (!nextReplyCursor || repPageMsgs.length === 0 || newReplyCount === 0) {
              break;
            }
            if (seenReplyCursors.has(nextReplyCursor)) {
              break;
            }
            if (rPage + 1 >= clampedMaxThreadPages) {
              hitMaxThreadPages = true;
              break;
            }
            seenReplyCursors.add(nextReplyCursor);
            replyCursor = nextReplyCursor;
          }

          let maxReplyTs = hitMaxThreadPages ? '' : String(parent.latest_reply || '').trim();
          for (const replyMsg of threadMsgs) {
            const rTs = String(replyMsg?.ts || '').trim();
            if (!rTs || rTs === parentTs) continue;
            if (!maxReplyTs || compareSlackTs(rTs, maxReplyTs) > 0) {
              maxReplyTs = rTs;
            }
            if (!baseline || compareSlackTs(rTs, baseline) > 0) {
              acceptedReplies.set(rTs, replyMsg);
            }
          }
          if (maxReplyTs) {
            updatedThreadWatermarks[parentTs] = maxReplyTs;
          }
        } catch {
          // Leave updatedThreadWatermarks[parentTs] unset so next poll retries this thread
        }
      }
    }

    const dedupMap = new Map();
    for (const m of topLevelMsgs) {
      const ts = String(m?.ts || '').trim();
      if (!ts) continue;
      if (SKIP_SUBTYPES.has(String(m?.subtype || ''))) continue;
      if (oldestCursor && compareSlackTs(ts, oldestCursor) <= 0) continue;
      if (cleanLatest && compareSlackTs(ts, cleanLatest) >= 0) continue;
      const hasText = Boolean(String(m?.text || '').trim());
      const hasFiles = normalizeSlackFiles(m?.files).length > 0;
      const hasSlackAtts = Array.isArray(m?.attachments) && m.attachments.length > 0;
      if (!hasText && !hasFiles && !hasSlackAtts) continue;
      dedupMap.set(ts, m);
    }

    for (const [ts, r] of acceptedReplies.entries()) {
      if (SKIP_SUBTYPES.has(String(r?.subtype || ''))) continue;
      const hasText = Boolean(String(r?.text || '').trim());
      const hasFiles = normalizeSlackFiles(r?.files).length > 0;
      const hasSlackAtts = Array.isArray(r?.attachments) && r.attachments.length > 0;
      if (!hasText && !hasFiles && !hasSlackAtts) continue;
      dedupMap.set(ts, r);
    }

    const rawValues = Array.from(dedupMap.values());
    const userIdsToResolve = extractSlackMentionUserIds(rawValues);
    const senderNames =
      db && accountId
        ? await resolveSlackUserDirectory(botToken, {
            db,
            accountId,
            userIds: userIdsToResolve,
            fetchFn,
            sleepFn,
          })
        : await resolveSlackSenderNames(botToken, userIdsToResolve, { fetchFn, sleepFn });

    const messages = rawValues
      .map((m) => normalizeSlackMsg(m, cleanChannel, senderNames))
      .sort((a, b) => compareSlackTs(a.messageId, b.messageId));

    let nextCursor = String(oldestCursor || '');
    for (const m of messages) {
      if (compareSlackTs(m.messageId, nextCursor) > 0) {
        nextCursor = m.messageId;
      }
    }
    // Include raw top-level history timestamps (even if filtered by subtype) so cursor never stalls on noisy system events
    for (const m of topLevelMsgs) {
      const ts = String(m?.ts || '').trim();
      if (ts && (!cleanLatest || compareSlackTs(ts, cleanLatest) < 0) && compareSlackTs(ts, nextCursor) > 0) {
        nextCursor = ts;
      }
      if (!oldestCursor) {
        const latestReply = String(m?.latest_reply || '').trim();
        if (latestReply && compareSlackTs(latestReply, nextCursor) > 0) {
          nextCursor = latestReply;
        }
      }
    }

    return {
      messages,
      nextCursor,
      threadWatermarks: updatedThreadWatermarks,
      truncated,
      minTopLevelTs,
    };
  },

  async fetchThread(
    credentials = {},
    { channelId, threadId, limit = 50, maxPages = 5, db = null, accountId = '', fetchFn, sleepFn } = {}
  ) {
    const botToken = String(credentials.botToken || '').trim();
    const cleanChannel = String(channelId || '').trim();
    const cleanThread = String(threadId || '').trim();
    if (!cleanChannel || !cleanThread) {
      return [];
    }
    const clampedLimit = Math.max(1, Math.min(100, Number(limit) || 50));
    const clampedMaxPages = Math.max(1, Math.min(10, Number(maxPages) || 5));

    const list = [];
    const seenTs = new Set();
    const seenCursors = new Set();
    let cursor = '';

    for (let page = 0; page < clampedMaxPages; page++) {
      const rep = await slackApiCall(
        'conversations.replies',
        botToken,
        {
          channel: cleanChannel,
          ts: cleanThread,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        },
        { httpMethod: 'GET', fetchFn, sleepFn }
      );
      const pageList = Array.isArray(rep?.messages) ? rep.messages : [];
      let newCount = 0;
      for (const m of pageList) {
        const ts = String(m?.ts || '').trim();
        if (!ts || seenTs.has(ts)) continue;
        seenTs.add(ts);
        list.push(m);
        newCount += 1;
      }
      const next = String(rep?.response_metadata?.next_cursor || '').trim();
      if (!next || pageList.length === 0 || newCount === 0 || seenCursors.has(next)) {
        break;
      }
      seenCursors.add(next);
      cursor = next;
    }

    const userIdsToResolve = extractSlackMentionUserIds(list);
    const senderNames =
      db && accountId
        ? await resolveSlackUserDirectory(botToken, {
            db,
            accountId,
            userIds: userIdsToResolve,
            fetchFn,
            sleepFn,
          })
        : await resolveSlackSenderNames(botToken, userIdsToResolve, { fetchFn, sleepFn });
    return list
      .filter(
        (m) =>
          Boolean(String(m?.text || '').trim()) ||
          normalizeSlackFiles(m?.files).length > 0 ||
          (Array.isArray(m?.attachments) && m.attachments.length > 0)
      )
      .map((m) => normalizeSlackMsg(m, cleanChannel, senderNames))
      .sort((a, b) => compareSlackTs(a.messageId, b.messageId))
      .slice(-clampedLimit);
  },

  async joinConversation(credentials = {}, { channelId, fetchFn, sleepFn } = {}) {
    const botToken = String(credentials.botToken || '').trim();
    const cleanChannel = String(channelId || '').trim();
    if (!cleanChannel) throw new Error('Slack channelId 不能为空');
    try {
      const res = await slackApiCall(
        'conversations.join',
        botToken,
        { channel: cleanChannel },
        { httpMethod: 'POST', fetchFn, sleepFn }
      );
      return {
        ok: true,
        alreadyInChannel: Boolean(res?.already_in_channel),
        channelId: String(res?.channel?.id || cleanChannel),
      };
    } catch (err) {
      const code = err?.slackError || '';
      if (code === 'already_in_channel') {
        return { ok: true, alreadyInChannel: true, channelId: cleanChannel };
      }
      if (code === 'method_not_supported_for_channel_type' || code === 'channel_not_found') {
        const privErr = new Error('私有频道不支持自动加入，请在目标频道内手动发送 /invite 邀请该机器人');
        privErr.slackError = code;
        throw privErr;
      }
      throw err;
    }
  },

  async sendMessage(
    credentials = {},
    {
      channelId,
      text = '',
      threadId = '',
      blocks = null,
      knownUsers = [],
      files = [],
      pollDelaysMs = [0, 500, 1000, 1500, 2000, 3000],
      uploadTimeoutMs = 120_000,
      allowLocalTestServer = false,
      allowedHosts = [],
      fetchFn = globalThis.fetch,
      sleepFn = defaultSleep,
    } = {}
  ) {
    const botToken = String(credentials.botToken || '').trim();
    const cleanChannel = String(channelId || '').trim();
    const rawText = String(text || '').trim();
    const fileList = Array.isArray(files)
      ? files.filter((f) => f && Buffer.isBuffer(f.bytes) && f.bytes.length > 0)
      : [];
    const cleanThread = String(threadId || '').trim();

    if (!cleanChannel) throw new Error('Slack channelId 不能为空');
    if (!rawText && fileList.length === 0) throw new Error('发送消息内容不能为空');

    const { slackText } = rawText ? formatSlackOutgoingMentions(rawText, knownUsers) : { slackText: '' };

    if (fileList.length > 0) {
      if (typeof fetchFn !== 'function') {
        throw new Error('Runtime fetch is unavailable for Slack file upload');
      }

      const uploadErrors = {
        file_uploads_disabled: '这个工作区关闭了上传文件。',
        file_uploads_except_images_disabled: '这个工作区只允许上传图片。',
        file_type_not_allowed: '这个工作区不允许上传这种类型的文件。',
        blocked_file_type: '这个工作区不允许上传这种类型的文件。',
        file_upload_size_restricted: '文件超过了这个工作区的大小限制。',
        storage_limit_reached: '这个工作区的文件空间已满。',
        file_upload_quota_exceeded: '这个账号本月的上传额度已用完。',
        slack_connect_blocked_file_type: '与外部组织共享的频道不接收这种类型的文件。',
        slack_connect_file_upload_sharing_blocked: '与外部组织共享的频道不允许上传文件。',
        posting_to_channel_denied: '这个身份不能在这个频道发消息。',
        not_in_channel: '这个身份还没有加入这个频道。',
      };

      const extractFileShares = (fileObj) =>
        [fileObj?.shares?.public, fileObj?.shares?.private].flatMap((byChannel) =>
          Object.entries(byChannel || {}).flatMap(([cid, list]) =>
            (Array.isArray(list) ? list : []).map((share) => ({
              channelId: cid,
              ts: String(share?.ts || '').trim(),
            }))
          )
        );

      let uploaded = [];
      try {
        uploaded = await Promise.all(
          fileList.map(async ({ name, bytes }) => {
            const slot = await slackApiCall(
              'files.getUploadURLExternal',
              botToken,
              { filename: name, length: bytes.length },
              { httpMethod: 'POST', form: true, fetchFn, sleepFn }
            );
            const validatedUrl = validateAttachmentUrl(slot?.upload_url, {
              allowLocalTestServer,
              allowedHosts,
            });
            const uploadRes = await fetchFn(validatedUrl.url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/octet-stream' },
              body: bytes,
              signal: uploadTimeoutMs > 0 ? AbortSignal.timeout(uploadTimeoutMs) : undefined,
            });
            if (!uploadRes.ok) {
              throw new Error(`上传「${name}」失败：HTTP ${uploadRes.status}`);
            }
            return { id: String(slot?.file_id || '').trim(), title: name };
          })
        );

        const sharePayload = {
          files: uploaded,
          channel_id: cleanChannel,
        };
        if (slackText || rawText) {
          sharePayload.initial_comment = slackText || rawText;
        }
        if (cleanThread) {
          sharePayload.thread_ts = cleanThread;
        }

        await slackApiCall('files.completeUploadExternal', botToken, sharePayload, {
          httpMethod: 'POST',
          timeoutMs: 30_000,
          fetchFn,
          sleepFn,
        });
      } catch (err) {
        if (uploadErrors[err?.slackError]) {
          err.message = `附件没有发出：${uploadErrors[err.slackError]}`;
        }
        throw err;
      }

      const delays =
        Array.isArray(pollDelaysMs) && pollDelaysMs.length > 0
          ? pollDelaysMs
          : [0, 500, 1000, 1500, 2000, 3000];
      const readFileInfo = (fileId) =>
        slackApiCall(
          'files.info',
          botToken,
          { file: fileId },
          { httpMethod: 'GET', retries: 0, fetchFn, sleepFn }
        ).then((res) => res?.file);

      for (const waitMs of delays) {
        if (waitMs > 0) {
          await sleepFn(waitMs);
        }
        let first = null;
        try {
          first = await readFileInfo(uploaded[0].id);
        } catch (err) {
          if (err?.slackError === 'missing_scope') {
            break;
          }
          continue;
        }
        const share = extractFileShares(first).find((s) => s.channelId === cleanChannel && s.ts);
        if (!share) continue;

        const rest = await Promise.all(
          uploaded
            .slice(1)
            .map(({ id, title }) => readFileInfo(id).catch(() => ({ id, name: title, title })))
        );
        const attachments = normalizeSlackFiles([first, ...rest]);
        return {
          ok: true,
          pending: false,
          channelId: cleanChannel,
          messageId: share.ts,
          threadId: cleanThread,
          attachments,
        };
      }

      return {
        ok: true,
        pending: true,
        channelId: cleanChannel,
        messageId: '',
        threadId: cleanThread,
        attachments: normalizeSlackFiles(
          uploaded.map(({ id, title }) => ({ id, name: title, title }))
        ),
      };
    }

    const body = {
      channel: cleanChannel,
      text: slackText || rawText,
    };
    if (cleanThread) {
      body.thread_ts = cleanThread;
    }
    if (Array.isArray(blocks) && blocks.length > 0) {
      body.blocks = blocks;
    }

    const res = await slackApiCall('chat.postMessage', botToken, body, {
      httpMethod: 'POST',
      fetchFn,
      sleepFn,
    });

    return {
      ok: true,
      pending: false,
      channelId: String(res.channel || cleanChannel),
      messageId: String(res.ts || ''),
      threadId: String(body.thread_ts || res?.message?.thread_ts || ''),
      attachments: [],
    };
  },

  async updateMessage(
    credentials = {},
    {
      channelId,
      messageId,
      text = '',
      blocks = null,
      knownUsers = [],
      fetchFn = globalThis.fetch,
      sleepFn = defaultSleep,
    } = {}
  ) {
    const botToken = String(credentials.botToken || '').trim();
    const cleanChannel = String(channelId || '').trim();
    const cleanTs = String(messageId || '').trim();
    const rawText = String(text || '').trim();

    if (!cleanChannel) throw new Error('Slack channelId 不能为空');
    if (!cleanTs) throw new Error('Slack messageId 不能为空');
    if (!rawText && (!Array.isArray(blocks) || blocks.length === 0)) {
      throw new Error('更新消息内容不能为空');
    }

    const { slackText } = rawText ? formatSlackOutgoingMentions(rawText, knownUsers) : { slackText: '' };
    const body = {
      channel: cleanChannel,
      ts: cleanTs,
      text: slackText || rawText || '任务进度更新',
    };
    if (Array.isArray(blocks) && blocks.length > 0) {
      body.blocks = blocks;
    }

    const res = await slackApiCall('chat.update', botToken, body, {
      httpMethod: 'POST',
      retries: 1,
      fetchFn,
      sleepFn,
    });

    return {
      ok: true,
      channelId: String(res.channel || cleanChannel),
      messageId: String(res.ts || cleanTs),
    };
  },

  async setAssistantStatus(
    credentials = {},
    {
      channelId,
      threadId = '',
      status = '',
      title = '',
      loadingMessages = [],
      fetchFn = globalThis.fetch,
      sleepFn = defaultSleep,
    } = {}
  ) {
    const botToken = String(credentials.botToken || '').trim();
    const cleanChannel = String(channelId || '').trim();
    const cleanThread = String(threadId || '').trim();
    const rawStatus = String(status || '').trim();
    const cleanTitle = String(title || '').trim();
    if (!botToken || !cleanChannel || !cleanThread || typeof fetchFn !== 'function') {
      return { ok: false, skipped: true, reason: 'missing_params' };
    }

    const isClearing = !rawStatus || rawStatus === 'active' || rawStatus === 'closed';
    const agentStatus = isClearing ? (rawStatus === 'closed' ? 'closed' : 'active') : 'processing';
    const assistantStatus = isClearing
      ? ''
      : rawStatus === 'processing'
        ? '正在思考并处理...'
        : rawStatus;

    const agentBody = {
      channel_id: cleanChannel,
      thread_ts: cleanThread,
      status: agentStatus,
      ...(!isClearing && cleanTitle ? { title: cleanTitle.slice(0, 200) } : {}),
    };

    try {
      await slackApiCall('agents.sessions.setStatus', botToken, agentBody, {
        httpMethod: 'POST',
        retries: 0,
        timeoutMs: 5_000,
        fetchFn,
        sleepFn,
      });
      return { ok: true, method: 'agents.sessions.setStatus', status: agentStatus };
    } catch (agentErr) {
      const code = String(agentErr?.slackError || '').trim();
      const needed = String(agentErr?.needed || '').trim();
      if (code === 'missing_scope' && needed.includes('assistant:write')) {
        return { ok: false, skipped: true, reason: code };
      }
      const assistantBody = {
        channel_id: cleanChannel,
        thread_ts: cleanThread,
        status: assistantStatus,
        ...(!isClearing && Array.isArray(loadingMessages) && loadingMessages.length > 0
          ? { loading_messages: loadingMessages }
          : {}),
      };
      try {
        await slackApiCall('assistant.threads.setStatus', botToken, assistantBody, {
          httpMethod: 'POST',
          retries: 0,
          timeoutMs: 5_000,
          fetchFn,
          sleepFn,
        });
        return { ok: true, method: 'assistant.threads.setStatus', status: assistantStatus };
      } catch (assistErr) {
        return {
          ok: false,
          skipped: true,
          reason: String(assistErr?.slackError || code || 'status_error'),
        };
      }
    }
  },

  async addReaction(credentials = {}, { channelId, messageId, reaction = 'eyes', fetchFn, sleepFn } = {}) {
    const botToken = String(credentials.botToken || '').trim();
    const cleanChannel = String(channelId || '').trim();
    const cleanTs = String(messageId || '').trim();
    const cleanName = String(reaction || 'eyes').trim() || 'eyes';
    if (!cleanChannel) throw new Error('Slack channelId 不能为空');
    if (!cleanTs) throw new Error('Slack messageId 不能为空');

    try {
      await slackApiCall(
        'reactions.add',
        botToken,
        {
          channel: cleanChannel,
          timestamp: cleanTs,
          name: cleanName,
        },
        {
          httpMethod: 'POST',
          retries: 1,
          fetchFn,
          sleepFn,
        }
      );
      return { ok: true, alreadyReacted: false };
    } catch (err) {
      if (err?.slackError === 'already_reacted') {
        return { ok: true, alreadyReacted: true };
      }
      throw err;
    }
  },

  async removeReaction(credentials = {}, { channelId, messageId, reaction = 'eyes', fetchFn, sleepFn } = {}) {
    const botToken = String(credentials.botToken || '').trim();
    const cleanChannel = String(channelId || '').trim();
    const cleanTs = String(messageId || '').trim();
    const cleanName = String(reaction || 'eyes').trim() || 'eyes';
    if (!cleanChannel) throw new Error('Slack channelId 不能为空');
    if (!cleanTs) throw new Error('Slack messageId 不能为空');

    try {
      await slackApiCall(
        'reactions.remove',
        botToken,
        {
          channel: cleanChannel,
          timestamp: cleanTs,
          name: cleanName,
        },
        {
          httpMethod: 'POST',
          retries: 0,
          fetchFn,
          sleepFn,
        }
      );
      return { ok: true, notPresent: false };
    } catch (err) {
      if (err?.slackError === 'no_reaction') {
        return { ok: true, notPresent: true };
      }
      throw err;
    }
  },

  async downloadAttachment(credentials = {}, attachmentOrId, opts = {}) {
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
  },

  async openSocketConnection(credentials = {}, opts = {}) {
    const appToken = String(credentials?.appToken || '').trim();
    if (!appToken) {
      throw new Error('Slack App-Level Token (xapp-...) 不能为空');
    }
    const res = await slackApiCall(
      'apps.connections.open',
      appToken,
      {},
      {
        httpMethod: 'POST',
        fetchFn: opts.fetchFn,
        sleepFn: opts.sleepFn,
        timeoutMs: opts.timeoutMs ?? 10_000,
      }
    );
    const wsUrl = String(res?.url || '').trim();
    if (!wsUrl) {
      throw new Error('Slack apps.connections.open 未返回 WebSocket URL');
    }
    return {
      url: wsUrl,
      raw: res,
    };
  },
};
