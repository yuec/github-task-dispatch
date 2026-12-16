import crypto from 'node:crypto';

const SLACK_API_BASE = 'https://slack.com/api';

const DEFAULT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
const MIN_ATTACHMENT_MAX_BYTES = 1024;
const MAX_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;
const MAX_ATTACHMENT_REDIRECTS = 3;

export const SLACK_BOT_SCOPES = [
  'channels:read',
  'channels:history',
  'groups:read',
  'groups:history',
  'im:read',
  'im:history',
  'app_mentions:read',
  'chat:write',
  'reactions:write',
  'users:read',
  'files:read',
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
    'Slack Bot 权限 Scope 不足（需 channels:read / channels:history / chat:write / files:read，私有频道另需 groups:read / groups:history）',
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
      throw err;
    }

    onHeaders?.(res.headers);
    return data;
  }

  throw new Error(`Slack rate limit exhausted on ${method}`);
}

async function resolveSlackUserName(botToken, userId, { fetchFn, sleepFn } = {}) {
  const uid = String(userId || '').trim();
  if (!uid) return '';
  if (userDisplayCache.has(uid)) {
    return userDisplayCache.get(uid);
  }
  try {
    const res = await slackApiCall(
      'users.info',
      botToken,
      { user: uid },
      { httpMethod: 'GET', retries: 0, timeoutMs: 3000, fetchFn, sleepFn }
    );
    const u = res?.user || {};
    const profile = u.profile || {};
    const name = String(profile.display_name || u.real_name || u.name || uid).trim();
    if (userDisplayCache.size > 500) userDisplayCache.clear();
    userDisplayCache.set(uid, name);
    return name;
  } catch {
    return uid;
  }
}

export async function resolveSlackSenderNames(botToken, userIds = [], { fetchFn, sleepFn } = {}) {
  const uniqueUserIds = Array.from(
    new Set((Array.isArray(userIds) ? userIds : []).map((u) => String(u || '').trim()).filter(Boolean))
  ).slice(0, 12);

  const senderNames = new Map();
  if (!botToken || uniqueUserIds.length === 0) {
    return senderNames;
  }

  await Promise.all(
    uniqueUserIds.map(async (uid) => {
      const displayName = await resolveSlackUserName(botToken, uid, { fetchFn, sleepFn });
      senderNames.set(uid, displayName);
    })
  );
  return senderNames;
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

  return {
    messageId: ts,
    threadId: threadTs && threadTs !== ts ? threadTs : '',
    channelId,
    senderId,
    senderName,
    botId,
    isBot,
    isDirectMessage: String(channelId || '').startsWith('D'),
    text: String(m?.text || '').trim(),
    attachments,
    createdAtMs: slackTsToMs(ts),
    raw: {
      ts,
      thread_ts: threadTs || undefined,
      subtype: m?.subtype || undefined,
      reply_count: Number(m?.reply_count || 0),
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
    const res = await slackApiCall(
      'conversations.list',
      botToken,
      {
        types: 'public_channel,private_channel',
        exclude_archived: true,
        limit: 200,
      },
      { httpMethod: 'GET', fetchFn: opts.fetchFn, sleepFn: opts.sleepFn }
    );

    const channels = Array.isArray(res?.channels) ? res.channels : [];
    return channels
      .map((c) => ({
        id: String(c.id || '').trim(),
        name: String(c.name || c.id || '').trim(),
        kind: c.is_private ? 'private_channel' : 'public_channel',
        isMember: Boolean(c.is_member),
        memberCount: Number(c.num_members || 0),
      }))
      .filter((c) => c.id)
      .sort((a, b) => {
        if (a.isMember !== b.isMember) return a.isMember ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  },

  async fetchMessages(
    credentials = {},
    {
      channelId,
      oldestCursor = '',
      seededCursor = '',
      threadWatermarks = null,
      limit = 50,
      maxPages = 5,
      maxThreadsToSync = 15,
      maxThreadPages = 3,
      fetchFn,
      sleepFn,
    } = {}
  ) {
    const botToken = String(credentials.botToken || '').trim();
    const cleanChannel = String(channelId || '').trim();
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

    for (let page = 0; page < clampedMaxPages; page++) {
      const params = {
        channel: cleanChannel,
        limit: clampedLimit,
      };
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
            seenReplyCursors.add(nextReplyCursor);
            replyCursor = nextReplyCursor;
          }

          let maxReplyTs = String(parent.latest_reply || '').trim();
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
      const hasText = Boolean(String(m?.text || '').trim());
      const hasFiles = normalizeSlackFiles(m?.files).length > 0;
      if (!hasText && !hasFiles) continue;
      dedupMap.set(ts, m);
    }

    for (const [ts, r] of acceptedReplies.entries()) {
      if (SKIP_SUBTYPES.has(String(r?.subtype || ''))) continue;
      const hasText = Boolean(String(r?.text || '').trim());
      const hasFiles = normalizeSlackFiles(r?.files).length > 0;
      if (!hasText && !hasFiles) continue;
      dedupMap.set(ts, r);
    }

    const senderNames = await resolveSlackSenderNames(
      botToken,
      Array.from(dedupMap.values()).map((m) => m?.user),
      { fetchFn, sleepFn }
    );

    const messages = Array.from(dedupMap.values())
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
      if (ts && compareSlackTs(ts, nextCursor) > 0) {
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
    };
  },

  async fetchThread(credentials = {}, { channelId, threadId, limit = 50, fetchFn, sleepFn } = {}) {
    const botToken = String(credentials.botToken || '').trim();
    const cleanChannel = String(channelId || '').trim();
    const cleanThread = String(threadId || '').trim();
    if (!cleanChannel || !cleanThread) {
      return [];
    }
    const rep = await slackApiCall(
      'conversations.replies',
      botToken,
      {
        channel: cleanChannel,
        ts: cleanThread,
        limit: Math.max(1, Math.min(100, Number(limit) || 50)),
      },
      { httpMethod: 'GET', fetchFn, sleepFn }
    );
    const list = Array.isArray(rep?.messages) ? rep.messages : [];
    const senderNames = await resolveSlackSenderNames(
      botToken,
      list.map((m) => m?.user),
      { fetchFn, sleepFn }
    );
    return list
      .filter((m) => Boolean(String(m?.text || '').trim()) || normalizeSlackFiles(m?.files).length > 0)
      .map((m) => normalizeSlackMsg(m, cleanChannel, senderNames))
      .sort((a, b) => compareSlackTs(a.messageId, b.messageId));
  },

  async sendMessage(credentials = {}, { channelId, text, threadId = '', fetchFn, sleepFn } = {}) {
    const botToken = String(credentials.botToken || '').trim();
    const cleanChannel = String(channelId || '').trim();
    const cleanText = String(text || '').trim();
    if (!cleanChannel) throw new Error('Slack channelId 不能为空');
    if (!cleanText) throw new Error('发送消息内容不能为空');

    const body = {
      channel: cleanChannel,
      text: cleanText,
    };
    if (threadId && String(threadId).trim()) {
      body.thread_ts = String(threadId).trim();
    }

    const res = await slackApiCall('chat.postMessage', botToken, body, {
      httpMethod: 'POST',
      fetchFn,
      sleepFn,
    });

    return {
      ok: true,
      channelId: String(res.channel || cleanChannel),
      messageId: String(res.ts || ''),
      threadId: String(body.thread_ts || res?.message?.thread_ts || ''),
    };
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

    let currentUrl = attachment.downloadUrl;
    const initialValidated = validateAttachmentUrl(currentUrl, { allowLocalTestServer, allowedHosts });
    let sendAuth =
      isSlackFirstPartyHost(initialValidated.host) || (allowLocalTestServer && initialValidated.isLocal);

    let res = null;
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

    if (!res) {
      throw new Error('Slack 附件下载未收到响应');
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `Slack 附件下载被拒绝 (HTTP ${res.status})，请检查 Bot Token 是否有效且已授予 files:read 权限`
      );
    }
    if (!res.ok) {
      throw new Error(`Slack 附件下载失败: HTTP ${res.status}`);
    }

    const respContentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    const expectedMime = String(attachment.mimeType || '').toLowerCase();
    if (respContentType.includes('text/html') && !expectedMime.includes('text/html')) {
      throw new Error(
        'Slack 附件下载返回了 HTML 页面而非文件内容，请确认 Bot Token 有效并拥有 files:read 权限'
      );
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
