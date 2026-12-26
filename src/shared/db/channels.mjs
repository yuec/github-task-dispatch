import { normalizeQuickReplies } from '../channels/engine/decision-options.mjs';
import {
  assertValidScopeKey,
  normalizeRepoSlug,
  parseScopeKey,
  resolveScopeComponents,
} from '../scope-key.mjs';
import { parseJsonSafe } from './coordination.mjs';
import { getRepoItem } from './layer1-repos.mjs';

function compareWatermarkTs(a = '', b = '') {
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

function capThreadWatermarks(input = {}, maxEntries = 100) {
  const entries =
    input instanceof Map
      ? Array.from(input.entries())
      : input && typeof input === 'object'
        ? Object.entries(input)
        : [];
  const merged = new Map();
  for (const [k, v] of entries) {
    const key = String(k || '').trim();
    const val = String(v || '').trim();
    if (!key || !val) continue;
    const prev = merged.get(key);
    if (!prev || compareWatermarkTs(val, prev) > 0) {
      merged.set(key, val);
    }
  }
  const sorted = Array.from(merged.entries()).sort((a, b) => compareWatermarkTs(b[1], a[1]));
  const capped = {};
  for (const [k, v] of sorted.slice(0, maxEntries)) {
    capped[k] = v;
  }
  return capped;
}

function hydrateChannelCursor(row) {
  if (!row) return null;
  const threadWatermarks = capThreadWatermarks(
    parseJsonSafe(row.thread_watermarks_json, {}),
    100
  );
  return {
    ...row,
    seeded_cursor: String(row.seeded_cursor || ''),
    thread_watermarks_json: JSON.stringify(threadWatermarks),
    thread_watermarks: threadWatermarks,
  };
}

// ---------- External Human Channel Cursors ----------
export function getChannelCursor(conn, subscriptionId, provider, channelId) {
  const row = conn
    .prepare(
      `SELECT * FROM channel_cursors WHERE subscription_id = ? AND provider = ? AND channel_id = ?`
    )
    .get(subscriptionId, provider, channelId);
  if (!row) {
    return {
      subscription_id: subscriptionId,
      scope_key: '',
      provider,
      channel_id: channelId,
      cursor: '',
      seeded_cursor: '',
      thread_watermarks_json: '{}',
      thread_watermarks: {},
      last_poll_at: 0,
      last_error: '',
      updated_at: 0,
    };
  }
  return hydrateChannelCursor(row);
}

export function upsertChannelCursor(conn, subscriptionId, provider, channelId, patch = {}) {
  const prev = getChannelCursor(conn, subscriptionId, provider, channelId);
  const nowMs = patch.nowMs ?? Date.now();
  let nextWatermarks = prev.thread_watermarks || {};
  if (patch.threadWatermarks !== undefined) {
    if (patch.replaceThreadWatermarks === true) {
      nextWatermarks = capThreadWatermarks(patch.threadWatermarks, 100);
    } else {
      const incoming =
        patch.threadWatermarks instanceof Map
          ? Object.fromEntries(patch.threadWatermarks.entries())
          : patch.threadWatermarks && typeof patch.threadWatermarks === 'object'
            ? patch.threadWatermarks
            : {};
      nextWatermarks = capThreadWatermarks({ ...nextWatermarks, ...incoming }, 100);
    }
  }
  const rawScopeKey = patch.scopeKey ?? patch.scope_key;
  const scopeKey =
    rawScopeKey !== undefined && rawScopeKey !== null && rawScopeKey !== ''
      ? assertValidScopeKey(rawScopeKey).scopeKey
      : String(prev.scope_key || '');
  const next = {
    subscription_id: subscriptionId,
    scope_key: scopeKey,
    provider,
    channel_id: channelId,
    cursor: patch.cursor !== undefined ? String(patch.cursor) : String(prev.cursor || ''),
    seeded_cursor:
      patch.seededCursor !== undefined
        ? String(patch.seededCursor)
        : String(prev.seeded_cursor || ''),
    thread_watermarks_json: JSON.stringify(nextWatermarks),
    last_poll_at:
      patch.lastPollAt !== undefined ? Number(patch.lastPollAt) : Number(prev.last_poll_at || 0),
    last_error:
      patch.lastError !== undefined ? String(patch.lastError) : String(prev.last_error || ''),
    updated_at: nowMs,
  };
  conn
    .prepare(
      `INSERT INTO channel_cursors (
         subscription_id, scope_key, provider, channel_id, cursor, seeded_cursor, thread_watermarks_json,
         last_poll_at, last_error, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(subscription_id, provider, channel_id) DO UPDATE SET
         scope_key = CASE WHEN excluded.scope_key <> '' THEN excluded.scope_key ELSE channel_cursors.scope_key END,
         cursor = excluded.cursor,
         seeded_cursor = excluded.seeded_cursor,
         thread_watermarks_json = excluded.thread_watermarks_json,
         last_poll_at = excluded.last_poll_at,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`
    )
    .run(
      next.subscription_id,
      next.scope_key,
      next.provider,
      next.channel_id,
      next.cursor,
      next.seeded_cursor,
      next.thread_watermarks_json,
      next.last_poll_at,
      next.last_error,
      next.updated_at
    );
  return {
    ...next,
    thread_watermarks: nextWatermarks,
  };
}

export function getChannelThreadLatestMap(conn, subscriptionId, provider, channelId) {
  const rows = conn
    .prepare(
      `SELECT thread_id, MAX(message_id) AS latest_ts
       FROM channel_messages
       WHERE subscription_id = ? AND provider = ? AND channel_id = ? AND thread_id <> ''
         AND (NOT json_valid(raw_json) OR COALESCE(json_extract(raw_json, '$.pendingEcho'), 0) = 0)
       GROUP BY thread_id`
    )
    .all(subscriptionId, provider, channelId);
  const out = {};
  for (const r of rows) {
    if (r.thread_id && r.latest_ts) {
      out[r.thread_id] = String(r.latest_ts);
    }
  }
  return capThreadWatermarks(out, 100);
}

export function resetChannelCursor(conn, subscriptionId) {
  const subId = String(subscriptionId || '').trim();
  if (!subId) return 0;
  const res = conn.prepare('DELETE FROM channel_cursors WHERE subscription_id = ?').run(subId);
  return Number(res?.changes || 0);
}

export function clearChannelCursorError(conn, subscriptionId, provider = '', channelId = '') {
  const subId = String(subscriptionId || '').trim();
  if (!subId) return 0;
  const where = ['subscription_id = ?'];
  const params = [Date.now(), subId];
  const cleanProvider = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  if (cleanProvider) {
    where.push('provider = ?');
    params.push(cleanProvider);
  }
  if (cleanChannel) {
    where.push('channel_id = ?');
    params.push(cleanChannel);
  }
  const res = conn
    .prepare(`UPDATE channel_cursors SET last_error = '', updated_at = ? WHERE ${where.join(' AND ')}`)
    .run(...params);
  return Number(res?.changes || 0);
}

export function listChannelCursors(conn, { subscriptionId = '' } = {}) {
  const rows = subscriptionId
    ? conn
        .prepare('SELECT * FROM channel_cursors WHERE subscription_id = ? ORDER BY updated_at DESC')
        .all(subscriptionId)
    : conn.prepare('SELECT * FROM channel_cursors ORDER BY updated_at DESC').all();
  return rows.map((r) => hydrateChannelCursor(r));
}

function buildPreserveRawScalarPatch(fieldName) {
  const path = `$.${fieldName}`;
  return `CASE
    WHEN json_extract(channel_messages.raw_json, '${path}') IS NOT NULL
      AND json_extract(channel_messages.raw_json, '${path}') <> ''
      AND (json_extract(excluded.raw_json, '${path}') IS NULL OR json_extract(excluded.raw_json, '${path}') = '')
    THEN json_object('${fieldName}', json_extract(channel_messages.raw_json, '${path}'))
    ELSE '{}'
  END`;
}

function buildPreserveRawBoolPatch(fieldName) {
  const path = `$.${fieldName}`;
  return `CASE
    WHEN json_type(channel_messages.raw_json, '${path}') IN ('true', 'false')
      AND (json_type(excluded.raw_json, '${path}') IS NULL OR json_type(excluded.raw_json, '${path}') = 'null')
    THEN json_object(
      '${fieldName}',
      CASE json_type(channel_messages.raw_json, '${path}')
        WHEN 'true' THEN json('true')
        ELSE json('false')
      END
    )
    ELSE '{}'
  END`;
}

// ---------- Channel Messages ----------
export function upsertChannelMessages(
  conn,
  subscriptionId,
  provider,
  channelId,
  messages = [],
  { clearPendingEcho = false } = {}
) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  let patchedExpr = 'excluded.raw_json';
  for (const field of [
    'source',
    'repo',
    'issueNumber',
    'targetIssueNumber',
    'replyToMessageId',
    'replyKey',
    'stage',
    'originThreadId',
  ]) {
    patchedExpr = `json_patch(${patchedExpr}, ${buildPreserveRawScalarPatch(field)})`;
  }
  for (const boolField of ['decisionRequest', 'noDecision']) {
    patchedExpr = `json_patch(${patchedExpr}, ${buildPreserveRawBoolPatch(boolField)})`;
  }
  patchedExpr = `json_patch(${patchedExpr}, CASE
    WHEN json_type(channel_messages.raw_json, '$.quickReplies') = 'array'
      AND json_array_length(json_extract(channel_messages.raw_json, '$.quickReplies')) > 0
      AND json_extract(excluded.raw_json, '$.quickReplies') IS NULL
    THEN json_object('quickReplies', json(json_extract(channel_messages.raw_json, '$.quickReplies')))
    ELSE '{}'
  END)`;
  if (!clearPendingEcho) {
    patchedExpr = `json_patch(${patchedExpr}, CASE
      WHEN json_extract(channel_messages.raw_json, '$.pendingEcho') = 1
        AND json_extract(excluded.raw_json, '$.pendingEcho') IS NULL
      THEN json_object('pendingEcho', json('true'))
      ELSE '{}'
    END)`;
  }
  const mergedExpr = `CASE
    WHEN json_valid(channel_messages.raw_json) AND json_valid(excluded.raw_json)
    THEN ${patchedExpr}
    ELSE excluded.raw_json
  END`;
  const rawJsonExpr = clearPendingEcho
    ? `CASE WHEN json_valid(${mergedExpr}) THEN json_remove(${mergedExpr}, '$.pendingEcho') ELSE ${mergedExpr} END`
    : mergedExpr;
  const stmt = conn.prepare(
    `INSERT INTO channel_messages (
       subscription_id, provider, channel_id, message_id, thread_id,
       sender_id, sender_name, bot_id, is_bot, direction, text, raw_json, attachments_json, created_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(subscription_id, provider, channel_id, message_id) DO UPDATE SET
       sender_name = excluded.sender_name,
       text = excluded.text,
       raw_json = ${rawJsonExpr},
       attachments_json = CASE
         WHEN excluded.attachments_json <> '[]' THEN excluded.attachments_json
         ELSE channel_messages.attachments_json
       END`
  );
  let inserted = 0;
  conn.exec('BEGIN IMMEDIATE');
  try {
    for (const m of messages) {
      const attachments = Array.isArray(m.attachments)
        ? m.attachments
        : parseJsonSafe(m.attachments_json, []);
      stmt.run(
        subscriptionId,
        provider,
        channelId,
        String(m.messageId),
        String(m.threadId || ''),
        String(m.senderId || ''),
        String(m.senderName || ''),
        String(m.botId || ''),
        m.isBot ? 1 : 0,
        String(m.direction || 'inbound'),
        String(m.text || ''),
        JSON.stringify(m.raw || {}),
        JSON.stringify(Array.isArray(attachments) ? attachments : []),
        Number(m.createdAtMs || 0)
      );
      inserted++;
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
  return inserted;
}

export function getChannelMessage(
  conn,
  { subscriptionId, provider = '', channelId = '', messageId } = {}
) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProv = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanMsgId = String(messageId || '').trim();
  if (!cleanSub || !cleanMsgId) return null;

  const where = ['subscription_id = ?', 'message_id = ?'];
  const params = [cleanSub, cleanMsgId];
  if (cleanProv) {
    where.push('provider = ?');
    params.push(cleanProv);
  }
  if (cleanChannel) {
    where.push('channel_id = ?');
    params.push(cleanChannel);
  }

  const row = conn
    .prepare(
      `SELECT * FROM channel_messages
       WHERE ${where.join(' AND ')}
       ORDER BY created_at_ms DESC
       LIMIT 1`
    )
    .get(...params);
  if (!row) return null;
  return {
    ...row,
    is_bot: Boolean(row.is_bot),
    raw: parseJsonSafe(row.raw_json, {}),
    attachments: parseJsonSafe(row.attachments_json, []),
  };
}

export function listChannelMessages(conn, opts = {}) {
  return listChannelMessagePage(conn, opts).messages;
}

export function listChannelMessagePage(
  conn,
  {
    subscriptionId,
    provider = '',
    channelId = '',
    threadId = '',
    limit = 40,
    topLevelOnly = false,
    query = '', before = null, createdAtMs = 0,
  } = {}
) {
  const where = ['subscription_id = ?'];
  const params = [subscriptionId];
  if (provider) {
    where.push('provider = ?');
    params.push(provider);
  }
  if (channelId) {
    where.push('channel_id = ?');
    params.push(channelId);
  }
  if (threadId) {
    where.push('(thread_id = ? OR message_id = ?)');
    params.push(threadId, threadId);
  } else if (topLevelOnly) {
    where.push("(thread_id = '' OR thread_id = message_id)");
  }
  if (before) {
    // Slack timestamps can share a millisecond. Match both sort keys.
    where.push('(created_at_ms, message_id) < (?, ?)');
    params.push(before.createdAtMs, before.messageId);
  }
  if (Number(createdAtMs) > 0) {
    where.push('created_at_ms = ?');
    params.push(Number(createdAtMs));
  }
  const q = String(query || '').trim().toLowerCase();
  if (q) {
    const pattern = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
    if (!threadId && topLevelOnly) {
      where.push(
        `(LOWER(text) LIKE ? ESCAPE '\\' OR LOWER(sender_name) LIKE ? ESCAPE '\\' OR EXISTS (` +
          `SELECT 1 FROM channel_messages r ` +
          `WHERE r.subscription_id = channel_messages.subscription_id ` +
          `AND r.provider = channel_messages.provider ` +
          `AND r.channel_id = channel_messages.channel_id ` +
          `AND r.thread_id = channel_messages.message_id ` +
          `AND (LOWER(r.text) LIKE ? ESCAPE '\\' OR LOWER(r.sender_name) LIKE ? ESCAPE '\\')` +
          `))`
      );
      params.push(pattern, pattern, pattern, pattern);
    } else {
      where.push("(LOWER(text) LIKE ? ESCAPE '\\' OR LOWER(sender_name) LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern);
    }
  }
  const maxLimit = Math.max(1, Math.min(200, Number(limit) || 40));
  params.push(maxLimit + 1);
  const rows = conn
    .prepare(
      `SELECT * FROM (
         SELECT * FROM channel_messages WHERE ${where.join(' AND ')}
         ORDER BY created_at_ms DESC, message_id DESC LIMIT ?
       ) sub ORDER BY created_at_ms ASC, message_id ASC`
    )
    .all(...params);
  const hasMore = rows.length > maxLimit;
  if (hasMore) rows.shift();
  const messages = rows.map((r) => ({
    ...r,
    is_bot: Boolean(r.is_bot),
    raw: parseJsonSafe(r.raw_json, {}),
    attachments: parseJsonSafe(r.attachments_json, []),
  }));
  return { messages, hasMore };
}

export function getChannelThreadReplyCounts(conn, subscriptionId, provider = '', channelId = '') {
  const where = ['subscription_id = ?', "thread_id != ''", 'thread_id != message_id'];
  const params = [subscriptionId];
  if (provider) {
    where.push('provider = ?');
    params.push(provider);
  }
  if (channelId) {
    where.push('channel_id = ?');
    params.push(channelId);
  }
  const rows = conn
    .prepare(
      `SELECT thread_id, COUNT(*) AS cnt, MAX(created_at_ms) AS latest_at_ms
       FROM channel_messages
       WHERE ${where.join(' AND ')}
       GROUP BY thread_id`
    )
    .all(...params);
  const counts = {};
  for (const row of rows) {
    const tid = String(row.thread_id || '').trim();
    if (!tid) continue;
    counts[tid] = {
      count: Number(row.cnt || 0),
      latestAtMs: Number(row.latest_at_ms || 0),
    };
  }
  return counts;
}

export function findChannelAttachment(conn, subscriptionId, fileId, { provider = '', channelId = '', messageId = '' } = {}) {
  const subId = String(subscriptionId || '').trim();
  const targetId = String(fileId || '').trim();
  if (!subId || !targetId) return null;

  const where = [
    'subscription_id = ?',
    'attachments_json IS NOT NULL',
    "attachments_json <> '[]'",
    "attachments_json <> ''",
  ];
  const params = [subId];
  if (provider) {
    where.push('provider = ?');
    params.push(String(provider).trim());
  }
  if (channelId) {
    where.push('channel_id = ?');
    params.push(String(channelId).trim());
  }
  if (messageId) {
    where.push('message_id = ?');
    params.push(String(messageId).trim());
  }

  const rows = conn
    .prepare(
      `SELECT subscription_id, provider, channel_id, message_id, attachments_json
       FROM channel_messages
       WHERE ${where.join(' AND ')}
       ORDER BY created_at_ms DESC, message_id DESC
       LIMIT 500`
    )
    .all(...params);

  for (const r of rows) {
    const list = parseJsonSafe(r.attachments_json, []);
    if (!Array.isArray(list)) continue;
    const matched = list.find((a) => a && String(a.id || '').trim() === targetId);
    if (matched) {
      return {
        subscriptionId: r.subscription_id,
        provider: r.provider,
        channelId: r.channel_id,
        messageId: r.message_id,
        attachment: matched,
      };
    }
  }
  return null;
}

export function countTrailingAutomatedMessages(
  conn,
  subscriptionId,
  provider,
  channelId,
  threadId = '',
  { automatedUserIds = new Set(), automatedBotIds = new Set(), limit = 25 } = {}
) {
  const subId = String(subscriptionId || '').trim();
  const prov = String(provider || '').trim();
  const chan = String(channelId || '').trim();
  if (!subId || !prov || !chan) return 0;

  const cleanThread = String(threadId || '').trim();
  const maxLimit = Math.max(1, Math.min(100, Number(limit) || 25));

  const rows = cleanThread
    ? conn
        .prepare(
          `SELECT sender_id, bot_id, is_bot, direction, raw_json
           FROM channel_messages
           WHERE subscription_id = ? AND provider = ? AND channel_id = ?
             AND (thread_id = ? OR message_id = ?)
           ORDER BY created_at_ms DESC, message_id DESC
           LIMIT ?`
        )
        .all(subId, prov, chan, cleanThread, cleanThread, maxLimit)
    : conn
        .prepare(
          `SELECT sender_id, bot_id, is_bot, direction, raw_json
           FROM channel_messages
           WHERE subscription_id = ? AND provider = ? AND channel_id = ?
             AND (thread_id = '' OR thread_id IS NULL)
           ORDER BY created_at_ms DESC, message_id DESC
           LIMIT ?`
        )
        .all(subId, prov, chan, maxLimit);

  let count = 0;
  for (const row of rows) {
    const raw = parseJsonSafe(row.raw_json, {}) || {};
    if (raw.source === 'ui_sent') break;
    const isAutomated =
      row.direction === 'outbound' ||
      Boolean(row.is_bot) ||
      Boolean(String(row.bot_id || '').trim()) ||
      raw.source === 'agent_sent' ||
      raw.subtype === 'bot_message' ||
      (row.sender_id && automatedUserIds.has(String(row.sender_id))) ||
      (row.bot_id && automatedBotIds.has(String(row.bot_id)));
    if (isAutomated) {
      count++;
    } else {
      break;
    }
  }
  return count;
}

// ---------- Channel Users ----------
export function upsertChannelUsers(conn, accountId, users = [], nowMs = Date.now()) {
  const cleanAcct = String(accountId || '').trim();
  if (!cleanAcct || !Array.isArray(users) || users.length === 0) return 0;
  const stmt = conn.prepare(
    `INSERT INTO channel_users (account_id, user_id, name, display_name, real_name, avatar_url, bot_id, is_bot, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, user_id) DO UPDATE SET
       name = excluded.name,
       display_name = excluded.display_name,
       real_name = excluded.real_name,
       avatar_url = CASE WHEN excluded.avatar_url != '' THEN excluded.avatar_url ELSE channel_users.avatar_url END,
       bot_id = CASE WHEN excluded.bot_id != '' THEN excluded.bot_id ELSE channel_users.bot_id END,
       is_bot = excluded.is_bot,
       updated_at = excluded.updated_at`
  );
  let upserted = 0;
  conn.exec('BEGIN IMMEDIATE');
  try {
    for (const u of users) {
      const uid = String(u?.userId || u?.id || '').trim();
      if (!uid) continue;
      stmt.run(
        cleanAcct,
        uid,
        String(u?.name || '').trim(),
        String(u?.displayName || u?.display_name || '').trim(),
        String(u?.realName || u?.real_name || '').trim(),
        String(u?.avatarUrl || u?.avatar_url || '').trim(),
        String(u?.botId || u?.bot_id || '').trim(),
        u?.isBot || u?.is_bot ? 1 : 0,
        Number(nowMs)
      );
      upserted++;
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
  return upserted;
}

export function listChannelUsers(conn, accountId, { includeBots = true } = {}) {
  const cleanAcct = String(accountId || '').trim();
  if (!cleanAcct) return [];
  const sql = includeBots
    ? 'SELECT * FROM channel_users WHERE account_id = ? ORDER BY display_name ASC, name ASC'
    : 'SELECT * FROM channel_users WHERE account_id = ? AND is_bot = 0 ORDER BY display_name ASC, name ASC';
  return conn
    .prepare(sql)
    .all(cleanAcct)
    .map((r) => ({
      user_id: r.user_id,
      id: r.user_id,
      name: r.name || '',
      display_name: r.display_name || '',
      real_name: r.real_name || '',
      avatar_url: r.avatar_url || '',
      bot_id: r.bot_id || '',
      is_bot: Boolean(r.is_bot),
      updated_at: Number(r.updated_at || 0),
    }));
}

export function getChannelUser(conn, accountId, userId) {
  const cleanAcct = String(accountId || '').trim();
  const cleanUid = String(userId || '').trim();
  if (!cleanAcct || !cleanUid) return null;
  const r = conn
    .prepare('SELECT * FROM channel_users WHERE account_id = ? AND user_id = ?')
    .get(cleanAcct, cleanUid);
  if (!r) return null;
  return {
    user_id: r.user_id,
    id: r.user_id,
    name: r.name || '',
    display_name: r.display_name || '',
    real_name: r.real_name || '',
    avatar_url: r.avatar_url || '',
    bot_id: r.bot_id || '',
    is_bot: Boolean(r.is_bot),
    updated_at: Number(r.updated_at || 0),
  };
}

export function deleteChannelUsers(conn, accountId) {
  const cleanAcct = String(accountId || '').trim();
  if (!cleanAcct) return 0;
  const res = conn.prepare('DELETE FROM channel_users WHERE account_id = ?').run(cleanAcct);
  return Number(res?.changes || 0);
}

function toPositiveIssueNum(val) {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function isRepoItemClosedOrDone(item) {
  if (!item) return false;
  if (item.state && item.state !== 'open') return true;
  if (item.is_merged) return true;
  if (String(item.stage || '').trim() === 'stage:done') return true;
  return Array.isArray(item.labels) && item.labels.includes('stage:done');
}

function cleanQuickReplyTextPreview(text) {
  const clean = String(text || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\u00b7/g, ' | ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  const chars = Array.from(clean);
  return chars.length > 120 ? `${chars.slice(0, 117).join('').trimEnd()}...` : clean;
}

export function listPendingQuickReplyThreads(
  conn,
  { subscriptionSpecs = [], perChannelLimit = 100, limit = 100 } = {}
) {
  if (!Array.isArray(subscriptionSpecs) || subscriptionSpecs.length === 0) return [];
  const maxPerChannel = Math.max(1, Math.min(500, Number(perChannelLimit) || 100));
  const maxTotal = Math.max(1, Math.min(500, Number(limit) || 100));

  const uniqueSpecs = [];
  const seenSpecKeys = new Set();
  for (const rawSpec of subscriptionSpecs) {
    const subscriptionId = String(rawSpec?.subscriptionId || '').trim();
    const provider = String(rawSpec?.provider || '').trim();
    const channelId = String(rawSpec?.channelId || '').trim();
    if (!subscriptionId || !provider || !channelId) continue;
    const dedupKey = `${subscriptionId}\0${provider}\0${channelId}`;
    if (seenSpecKeys.has(dedupKey)) continue;
    seenSpecKeys.add(dedupKey);
    const repo =
      normalizeRepoSlug(rawSpec?.repo || '') || String(rawSpec?.repo || '').trim();
    const rawScopeKey = String(rawSpec?.scopeKey || '').trim();
    const parsedScope = rawScopeKey ? parseScopeKey(rawScopeKey) : null;
    let lookupScopeKey = parsedScope ? parsedScope.scopeKey : '';
    if (!lookupScopeKey && !rawScopeKey && repo) {
      try {
        lookupScopeKey =
          resolveScopeComponents({
            repo,
            gitHost: rawSpec?.gitHost,
            accountId: rawSpec?.accountId,
            githubAccountId: rawSpec?.githubAccountId,
          })?.scopeKey || '';
      } catch {
        lookupScopeKey = '';
      }
    }
    uniqueSpecs.push({
      subscriptionId,
      provider,
      channelId,
      channelName: String(rawSpec?.channelName || channelId).trim() || channelId,
      repo,
      scopeKey: parsedScope ? parsedScope.scopeKey : '',
      lookupScopeKey,
    });
  }
  if (uniqueSpecs.length === 0) return [];

  const stmt = conn.prepare(
    `SELECT message_id, thread_id, sender_id, sender_name, bot_id, is_bot, direction, text, raw_json, created_at_ms
     FROM channel_messages
     WHERE subscription_id = ? AND provider = ? AND channel_id = ?
     ORDER BY created_at_ms DESC, message_id DESC
     LIMIT ?`
  );

  const repoItemCache = new Map();
  const readCachedRepoItem = (scopeKey, num) => {
    if (!parseScopeKey(scopeKey) || !(num > 0)) return null;
    const key = `${scopeKey}#${num}`;
    if (!repoItemCache.has(key)) {
      repoItemCache.set(key, getRepoItem(conn, scopeKey, num));
    }
    return repoItemCache.get(key);
  };

  const results = [];
  for (const spec of uniqueSpecs) {
    const rows = stmt.all(spec.subscriptionId, spec.provider, spec.channelId, maxPerChannel);
    if (!Array.isArray(rows) || rows.length === 0) continue;

    const byThread = new Map();
    for (const row of rows) {
      const threadId = String(row.thread_id || row.message_id || '').trim();
      if (!threadId) continue;
      let bucket = byThread.get(threadId);
      if (!bucket) {
        bucket = [];
        byThread.set(threadId, bucket);
      }
      bucket.push(row);
    }

    const subRepoLower = spec.repo.toLowerCase();
    for (const [threadId, threadRows] of byThread.entries()) {
      threadRows.sort((a, b) => {
        const ta = Number(a.created_at_ms || 0);
        const tb = Number(b.created_at_ms || 0);
        if (ta !== tb) return ta - tb;
        return compareWatermarkTs(a.message_id, b.message_id);
      });

      const pendingByScope = new Map();
      for (const row of threadRows) {
        const raw = parseJsonSafe(row.raw_json, {}) || {};
        const rawRepoStr = String(raw.repo || '').trim();
        const normRawRepo = rawRepoStr ? normalizeRepoSlug(rawRepoStr) || rawRepoStr : '';
        if (normRawRepo && subRepoLower && normRawRepo.toLowerCase() !== subRepoLower) {
          continue;
        }
        const targetNum =
          toPositiveIssueNum(raw.targetIssueNumber) || toPositiveIssueNum(raw.issueNumber);
        const source = String(raw.source || '').trim();
        const isHuman = !row.is_bot || source === 'ui_sent';

        if (isHuman) {
          if (targetNum === 0) {
            pendingByScope.clear();
          } else {
            pendingByScope.delete(targetNum);
          }
          continue;
        }

        if (raw.noDecision === true) {
          if (targetNum === 0) {
            pendingByScope.clear();
          } else {
            pendingByScope.delete(targetNum);
          }
          continue;
        }

        const options = normalizeQuickReplies(raw.quickReplies);
        if (options.length >= 2) {
          pendingByScope.set(targetNum, {
            row,
            options,
            targetNum,
            repo: spec.repo || normRawRepo,
          });
        }
      }

      for (const [scopeNum, pending] of pendingByScope.entries()) {
        let repoItem = null;
        if (scopeNum > 0) {
          let itemScopeKey = spec.lookupScopeKey;
          if (!itemScopeKey && !spec.scopeKey && pending.repo) {
            try {
              itemScopeKey = resolveScopeComponents({ repo: pending.repo })?.scopeKey || '';
            } catch {
              itemScopeKey = '';
            }
          }
          repoItem = readCachedRepoItem(itemScopeKey, scopeNum);
          if (isRepoItemClosedOrDone(repoItem)) continue;
        }
        results.push({
          subscriptionId: spec.subscriptionId,
          provider: spec.provider,
          channelId: spec.channelId,
          channelName: spec.channelName,
          threadId,
          messageId: String(pending.row.message_id || ''),
          repo: pending.repo,
          ...(spec.scopeKey ? { scopeKey: spec.scopeKey } : {}),
          ...(scopeNum > 0 ? { number: scopeNum } : {}),
          ...(repoItem?.kind ? { kind: repoItem.kind } : {}),
          ...(repoItem?.title ? { title: String(repoItem.title) } : {}),
          ...(repoItem?.priority ? { priority: String(repoItem.priority) } : {}),
          ...(Number.isFinite(Number(repoItem?.priority_rank))
            ? { priorityRank: Number(repoItem.priority_rank) }
            : {}),
          options: pending.options,
          textPreview: cleanQuickReplyTextPreview(pending.row.text),
          createdAtMs: Number(pending.row.created_at_ms || 0),
        });
      }
    }
  }

  results.sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0));
  return results.slice(0, maxTotal);
}
