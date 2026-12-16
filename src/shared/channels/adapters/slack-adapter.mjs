const SLACK_API_BASE = 'https://slack.com/api';

const USER_FRIENDLY_ERRORS = {
  not_authed: 'Slack Token 无效或为空，请重新输入',
  invalid_auth: 'Slack Token 认证失败，请检查 Bot Token 是否正确',
  token_revoked: 'Slack Token 已被撤销，请重新生成并更新凭证',
  account_inactive: '对应的 Slack Bot 账号未激活',
  not_in_channel: '该 Bot 尚未加入目标频道，请先在 Slack 频道内 /invite 邀请该机器人',
  channel_not_found: '未找到目标 Slack 频道（可能已归档或 ID 有误）',
  missing_scope: 'Slack Bot 权限 Scope 不足（需 channels:read / channels:history / chat:write，私有频道另需 groups:read / groups:history）',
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

function normalizeSlackMsg(m, channelId, senderNames = new Map()) {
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
    createdAtMs: slackTsToMs(ts),
    raw: {
      ts,
      thread_ts: threadTs || undefined,
      subtype: m?.subtype || undefined,
      reply_count: Number(m?.reply_count || 0),
    },
  };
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
    { channelId, oldestCursor = '', limit = 30, fetchFn, sleepFn } = {}
  ) {
    const botToken = String(credentials.botToken || '').trim();
    const cleanChannel = String(channelId || '').trim();
    if (!cleanChannel) {
      throw new Error('Slack channelId 不能为空');
    }

    const params = {
      channel: cleanChannel,
      limit: Math.max(1, Math.min(100, Number(limit) || 30)),
    };
    if (oldestCursor) {
      params.oldest = oldestCursor;
      params.inclusive = 'false';
    }

    const hist = await slackApiCall('conversations.history', botToken, params, {
      httpMethod: 'GET',
      fetchFn,
      sleepFn,
    });
    const rawList = Array.isArray(hist?.messages) ? [...hist.messages] : [];

    // Also poll active threads updated after oldestCursor so thread replies reach Control
    if (oldestCursor) {
      const updatedThreads = rawList
        .filter(
          (m) =>
            Number(m?.reply_count || 0) > 0 &&
            m?.latest_reply &&
            compareSlackTs(m.latest_reply, oldestCursor) > 0
        )
        .slice(0, 5);

      for (const parent of updatedThreads) {
        try {
          const rep = await slackApiCall(
            'conversations.replies',
            botToken,
            {
              channel: cleanChannel,
              ts: parent.ts,
              oldest: oldestCursor,
              inclusive: 'false',
              limit: 25,
            },
            { httpMethod: 'GET', fetchFn, sleepFn }
          );
          for (const replyMsg of rep?.messages || []) {
            if (replyMsg.ts === parent.ts) continue;
            rawList.push(replyMsg);
          }
        } catch {
          // thread read failure must not block channel history
        }
      }
    }

    const dedupMap = new Map();
    for (const m of rawList) {
      const ts = String(m?.ts || '').trim();
      if (!ts) continue;
      if (SKIP_SUBTYPES.has(String(m?.subtype || ''))) continue;
      if (oldestCursor && compareSlackTs(ts, oldestCursor) <= 0) continue;
      if (!String(m?.text || '').trim()) continue;
      dedupMap.set(ts, m);
    }

    const uniqueUserIds = Array.from(
      new Set(
        Array.from(dedupMap.values())
          .map((m) => String(m?.user || '').trim())
          .filter(Boolean)
      )
    ).slice(0, 12);

    const senderNames = new Map();
    await Promise.all(
      uniqueUserIds.map(async (uid) => {
        const displayName = await resolveSlackUserName(botToken, uid, { fetchFn, sleepFn });
        senderNames.set(uid, displayName);
      })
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
    // Include raw history timestamps (even if filtered by subtype) so cursor never stalls on noisy system events
    for (const m of rawList) {
      const ts = String(m?.ts || '').trim();
      if (ts && compareSlackTs(ts, nextCursor) > 0) {
        nextCursor = ts;
      }
    }

    return { messages, nextCursor };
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
    const senderNames = new Map();
    const uniqueUsers = Array.from(
      new Set(list.map((m) => String(m?.user || '').trim()).filter(Boolean))
    ).slice(0, 12);
    await Promise.all(
      uniqueUsers.map(async (uid) => {
        senderNames.set(uid, await resolveSlackUserName(botToken, uid, { fetchFn, sleepFn }));
      })
    );
    return list
      .filter((m) => String(m?.text || '').trim())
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
};
