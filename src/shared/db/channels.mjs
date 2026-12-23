import { parseJsonSafe } from './coordination.mjs';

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

function hydrateChannelInbox(row) {
  if (!row) return null;
  return {
    ...row,
    ack_reacted: Boolean(row.ack_reacted),
    attachments: parseJsonSafe(row.attachments_json, []),
  };
}

function normalizePositiveIds(ids) {
  return Array.from(
    new Set((Array.isArray(ids) ? ids : [ids]).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))
  );
}

function normalizeSubIds(subscriptionIds) {
  return Array.from(
    new Set(subscriptionIds.map((s) => String(s || '').trim()).filter(Boolean))
  );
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
  const next = {
    subscription_id: subscriptionId,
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
         subscription_id, provider, channel_id, cursor, seeded_cursor, thread_watermarks_json,
         last_poll_at, last_error, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(subscription_id, provider, channel_id) DO UPDATE SET
         cursor = excluded.cursor,
         seeded_cursor = excluded.seeded_cursor,
         thread_watermarks_json = excluded.thread_watermarks_json,
         last_poll_at = excluded.last_poll_at,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`
    )
    .run(
      next.subscription_id,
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

// ---------- Persistent Channel Inbox Queue ----------
export function getChannelInboxByEventKey(conn, eventKey) {
  const row = conn
    .prepare('SELECT * FROM channel_inbox WHERE event_key = ?')
    .get(String(eventKey || ''));
  return hydrateChannelInbox(row);
}

export function getChannelInboxById(conn, id) {
  const row = conn
    .prepare('SELECT * FROM channel_inbox WHERE id = ?')
    .get(Number(id));
  return hydrateChannelInbox(row);
}

export function enqueueChannelInbox(conn, item, nowMs = Date.now()) {
  const eventKey = String(item?.eventKey || '').trim();
  if (!eventKey) {
    throw new Error('channel_inbox requires eventKey');
  }
  const attachmentsJson = JSON.stringify(Array.isArray(item.attachments) ? item.attachments : []);
  const textPreview = String(item.textPreview || '').trim().slice(0, 240);
  const status = String(item.status || 'pending').trim() || 'pending';
  const maxRetries = Math.max(0, Math.min(10, Number(item.maxRetries ?? 3)));
  const info = conn
    .prepare(
      `INSERT OR IGNORE INTO channel_inbox (
         event_key, subscription_id, provider, channel_id, message_id, thread_id,
         sender_id, sender_name, text_preview, attachments_json, matched_reason,
         prompt, status, retry_count, max_retries, next_retry_at, claimed_at,
         last_error, ack_reacted, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      eventKey,
      String(item.subscriptionId || ''),
      String(item.provider || ''),
      String(item.channelId || ''),
      String(item.messageId || ''),
      String(item.threadId || ''),
      String(item.senderId || ''),
      String(item.senderName || ''),
      textPreview,
      attachmentsJson,
      String(item.matchedReason || ''),
      String(item.prompt || ''),
      status,
      Number(item.retryCount || 0),
      maxRetries,
      Number(item.nextRetryAt || 0),
      Number(item.claimedAt || 0),
      String(item.lastError || ''),
      item.ackReacted ? 1 : 0,
      Number(item.createdAt || nowMs),
      Number(item.updatedAt || nowMs)
    );
  return {
    inserted: Number(info?.changes || 0) > 0,
    row: getChannelInboxByEventKey(conn, eventKey),
  };
}

export function listDueChannelInbox(conn, { subscriptionId = '', subscriptionIds = null, nowMs = Date.now(), limit = 50 } = {}) {
  const where = [`((status = 'pending' AND next_retry_at <= ?) OR status = 'waiting_target')`];
  const params = [Number(nowMs)];
  if (subscriptionId) {
    where.push('subscription_id = ?');
    params.push(String(subscriptionId).trim());
  }
  if (Array.isArray(subscriptionIds)) {
    const cleanSubIds = normalizeSubIds(subscriptionIds);
    if (cleanSubIds.length === 0) return [];
    where.push(`subscription_id IN (${cleanSubIds.map(() => '?').join(', ')})`);
    params.push(...cleanSubIds);
  }
  params.push(Math.max(1, Math.min(200, Number(limit) || 50)));
  return conn
    .prepare(
      `SELECT * FROM channel_inbox
       WHERE ${where.join(' AND ')}
       ORDER BY created_at ASC, id ASC LIMIT ?`
    )
    .all(...params)
    .map((r) => hydrateChannelInbox(r));
}

export function listChannelInboxItems(conn, { subscriptionId = '', subscriptionIds = null, statuses = [], limit = 50 } = {}) {
  const where = [];
  const params = [];
  if (subscriptionId) {
    where.push('subscription_id = ?');
    params.push(String(subscriptionId).trim());
  }
  if (Array.isArray(subscriptionIds)) {
    const cleanSubIds = normalizeSubIds(subscriptionIds);
    if (cleanSubIds.length === 0) return [];
    where.push(`subscription_id IN (${cleanSubIds.map(() => '?').join(', ')})`);
    params.push(...cleanSubIds);
  }
  const cleanStatuses = Array.isArray(statuses)
    ? statuses.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  if (cleanStatuses.length > 0) {
    where.push(`status IN (${cleanStatuses.map(() => '?').join(', ')})`);
    params.push(...cleanStatuses);
  }
  const sql = `SELECT * FROM channel_inbox ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY updated_at DESC, id DESC LIMIT ?`;
  params.push(Math.max(1, Math.min(200, Number(limit) || 50)));
  return conn
    .prepare(sql)
    .all(...params)
    .map((r) => hydrateChannelInbox(r));
}

export function reclaimStaleChannelInboxClaims(conn, staleMs = 60_000, nowMs = Date.now()) {
  const cutoff = Number(nowMs) - Math.max(1000, Number(staleMs) || 60_000);
  const res = conn
    .prepare(
      `UPDATE channel_inbox
       SET status = 'pending', claimed_at = 0, next_retry_at = ?, updated_at = ?
       WHERE status = 'claimed' AND claimed_at > 0 AND claimed_at <= ?`
    )
    .run(Number(nowMs), Number(nowMs), cutoff);
  return Number(res?.changes || 0);
}

export function claimChannelInboxItems(conn, ids = [], nowMs = Date.now()) {
  const cleanIds = normalizePositiveIds(ids);
  if (cleanIds.length === 0) return [];
  const stmt = conn.prepare(
    `UPDATE channel_inbox
     SET status = 'claimed', claimed_at = ?, updated_at = ?
     WHERE id = ? AND status IN ('pending', 'waiting_target')`
  );
  const claimedIds = [];
  conn.exec('BEGIN IMMEDIATE');
  try {
    for (const id of cleanIds) {
      const res = stmt.run(Number(nowMs), Number(nowMs), id);
      if (Number(res?.changes || 0) > 0) {
        claimedIds.push(id);
      }
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
  return claimedIds;
}

export function touchChannelInboxClaim(conn, ids, nowMs = Date.now()) {
  const cleanIds = normalizePositiveIds(ids);
  if (cleanIds.length === 0) return 0;
  const stmt = conn.prepare(
    `UPDATE channel_inbox SET claimed_at = ?, updated_at = ? WHERE id = ? AND status = 'claimed'`
  );
  let touched = 0;
  conn.exec('BEGIN IMMEDIATE');
  try {
    for (const id of cleanIds) {
      const res = stmt.run(Number(nowMs), Number(nowMs), id);
      touched += Number(res?.changes || 0);
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
  return touched;
}

export function releaseChannelInboxClaims(conn, ids = [], nowMs = Date.now()) {
  const cleanIds = normalizePositiveIds(ids);
  if (cleanIds.length === 0) return 0;
  const stmt = conn.prepare(
    `UPDATE channel_inbox
     SET status = 'pending', claimed_at = 0, next_retry_at = 0, updated_at = ?
     WHERE id = ? AND status = 'claimed'`
  );
  let released = 0;
  conn.exec('BEGIN IMMEDIATE');
  try {
    for (const id of cleanIds) {
      const res = stmt.run(Number(nowMs), id);
      released += Number(res?.changes || 0);
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
  return released;
}

export function markChannelAckReacted(conn, ids) {
  // An asynchronous reaction must not roll back a newer delivery receipt.
  const stmt = conn.prepare('UPDATE channel_inbox SET ack_reacted = 1 WHERE id = ?');
  for (const id of ids) stmt.run(id);
}

export function updateChannelInboxStatus(conn, ids, status, patch = {}, nowMs = Date.now()) {
  const cleanIds = normalizePositiveIds(ids);
  if (cleanIds.length === 0) return 0;

  const sets = ['status = ?', 'updated_at = ?'];
  const params = [String(status), Number(nowMs)];
  if (patch.claimedAt !== undefined) {
    sets.push('claimed_at = ?');
    params.push(Number(patch.claimedAt));
  } else if (status !== 'claimed') {
    sets.push('claimed_at = 0');
  }
  if (patch.retryCount !== undefined) {
    sets.push('retry_count = ?');
    params.push(Number(patch.retryCount));
  }
  if (patch.nextRetryAt !== undefined) {
    sets.push('next_retry_at = ?');
    params.push(Number(patch.nextRetryAt));
  }
  if (patch.lastError !== undefined) {
    sets.push('last_error = ?');
    params.push(String(patch.lastError));
  }
  if (patch.ackReacted !== undefined) {
    sets.push('ack_reacted = ?');
    params.push(patch.ackReacted ? 1 : 0);
  }
  if (patch.attachments !== undefined) {
    sets.push('attachments_json = ?');
    params.push(JSON.stringify(Array.isArray(patch.attachments) ? patch.attachments : []));
  }
  if (patch.prompt !== undefined) {
    sets.push('prompt = ?');
    params.push(String(patch.prompt));
  }

  const stmt = conn.prepare(`UPDATE channel_inbox SET ${sets.join(', ')} WHERE id = ?`);
  let updated = 0;
  conn.exec('BEGIN IMMEDIATE');
  try {
    for (const id of cleanIds) {
      const res = stmt.run(...params, id);
      updated += Number(res?.changes || 0);
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
  return updated;
}

export function resetChannelInboxForRetry(conn, { id = null, subscriptionId = '', subscriptionIds = null } = {}, nowMs = Date.now()) {
  const where = [`status IN ('failed', 'waiting_target', 'pending', 'blocked_hop_limit')`];
  const params = [Number(nowMs)];
  if (id !== null && id !== undefined && Number(id) > 0) {
    where.push('id = ?');
    params.push(Number(id));
  }
  if (subscriptionId) {
    where.push('subscription_id = ?');
    params.push(String(subscriptionId).trim());
  }
  if (Array.isArray(subscriptionIds)) {
    const cleanSubIds = normalizeSubIds(subscriptionIds);
    if (cleanSubIds.length === 0) return 0;
    where.push(`subscription_id IN (${cleanSubIds.map(() => '?').join(', ')})`);
    params.push(...cleanSubIds);
  }
  const res = conn
    .prepare(
      `UPDATE channel_inbox
       SET status = 'pending', retry_count = 0, next_retry_at = 0, claimed_at = 0, last_error = '', updated_at = ?
       WHERE ${where.join(' AND ')}`
    )
    .run(...params);
  return Number(res?.changes || 0);
}

export function dismissChannelInboxItem(conn, id, nowMs = Date.now()) {
  const numId = Number(id);
  const ts = Number(nowMs);
  conn.exec('BEGIN IMMEDIATE');
  try {
    const row = conn.prepare('SELECT event_key FROM channel_inbox WHERE id = ?').get(numId);
    const res = conn
      .prepare(
        `UPDATE channel_inbox
         SET status = 'dismissed', claimed_at = 0, next_retry_at = 0, updated_at = ?
         WHERE id = ? AND status <> 'sent'`
      )
      .run(ts, numId);
    if (Number(res?.changes || 0) > 0 && row?.event_key) {
      conn
        .prepare(
          `UPDATE dispatch_log
           SET next_retry_at = 0, updated_at = ?
           WHERE event_key = ? AND event_key LIKE 'ch:%'`
        )
        .run(ts, row.event_key);
    }
    conn.exec('COMMIT');
    return Number(res?.changes || 0);
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

export function dismissChannelInboxForSubscription(conn, subscriptionId, nowMs = Date.now()) {
  const subId = String(subscriptionId || '').trim();
  if (!subId) return 0;
  const ts = Number(nowMs);
  conn.exec('BEGIN IMMEDIATE');
  try {
    const rows = conn
      .prepare(
        `SELECT event_key FROM channel_inbox
         WHERE subscription_id = ? AND status IN ('pending', 'waiting_target', 'claimed', 'failed')`
      )
      .all(subId);
    const res = conn
      .prepare(
        `UPDATE channel_inbox
         SET status = 'dismissed', claimed_at = 0, next_retry_at = 0, updated_at = ?
         WHERE subscription_id = ? AND status IN ('pending', 'waiting_target', 'claimed', 'failed')`
      )
      .run(ts, subId);
    if (Number(res?.changes || 0) > 0) {
      const clearStmt = conn.prepare(
        `UPDATE dispatch_log
         SET next_retry_at = 0, updated_at = ?
         WHERE event_key = ? AND event_key LIKE 'ch:%'`
      );
      for (const r of rows) {
        if (r?.event_key) {
          clearStmt.run(ts, r.event_key);
        }
      }
    }
    conn.exec('COMMIT');
    return Number(res?.changes || 0);
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

function buildPreserveRawScalarExpr(baseExpr, fieldName) {
  const path = `$.${fieldName}`;
  return `CASE
    WHEN json_valid(channel_messages.raw_json)
      AND json_valid(${baseExpr})
      AND json_extract(channel_messages.raw_json, '${path}') IS NOT NULL
      AND json_extract(channel_messages.raw_json, '${path}') <> ''
      AND (json_extract(excluded.raw_json, '${path}') IS NULL OR json_extract(excluded.raw_json, '${path}') = '')
    THEN json_set(${baseExpr}, '${path}', json_extract(channel_messages.raw_json, '${path}'))
    ELSE ${baseExpr}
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
  let mergedBaseExpr = 'excluded.raw_json';
  for (const field of ['source', 'repo', 'issueNumber', 'targetIssueNumber', 'replyToMessageId', 'replyKey']) {
    mergedBaseExpr = buildPreserveRawScalarExpr(mergedBaseExpr, field);
  }
  const mergedMetaExpr = `CASE
    WHEN json_valid(channel_messages.raw_json)
      AND json_valid(${mergedBaseExpr})
      AND json_type(channel_messages.raw_json, '$.quickReplies') = 'array'
      AND json_array_length(json_extract(channel_messages.raw_json, '$.quickReplies')) > 0
      AND json_extract(excluded.raw_json, '$.quickReplies') IS NULL
    THEN json_set(${mergedBaseExpr}, '$.quickReplies', json(json_extract(channel_messages.raw_json, '$.quickReplies')))
    ELSE ${mergedBaseExpr}
  END`;
  const rawJsonExpr = clearPendingEcho
    ? `CASE
         WHEN json_valid(${mergedMetaExpr}) THEN json_remove(${mergedMetaExpr}, '$.pendingEcho')
         ELSE ${mergedMetaExpr}
       END`
    : `CASE
         WHEN json_valid(channel_messages.raw_json)
           AND json_valid(excluded.raw_json)
           AND json_extract(channel_messages.raw_json, '$.pendingEcho') = 1
           AND json_extract(excluded.raw_json, '$.pendingEcho') IS NULL
         THEN json_set(${mergedMetaExpr}, '$.pendingEcho', json('true'))
         ELSE ${mergedMetaExpr}
       END`;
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

// ---------- Task <-> Channel Thread Anchors ----------
export function upsertTaskChannelThread(
  conn,
  { repo, number, subscriptionId, provider, channelId, threadId, decisionBaselineAt = undefined },
  nowMs = Date.now()
) {
  const cleanRepo = String(repo || '').trim();
  const num = Number(number);
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProvider = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (
    !cleanRepo ||
    !Number.isFinite(num) ||
    num <= 0 ||
    !cleanSub ||
    !cleanProvider ||
    !cleanChannel ||
    !cleanThread
  ) {
    throw new Error(
      'upsertTaskChannelThread requires repo, positive number, subscriptionId, provider, channelId, and threadId'
    );
  }

  const ts = Number(nowMs) || Date.now();
  const hasExplicitBaseline = decisionBaselineAt !== undefined && decisionBaselineAt !== null;
  const parsedBaseline = Number(decisionBaselineAt);
  const nextBaseline = hasExplicitBaseline && Number.isFinite(parsedBaseline) && parsedBaseline > 0 ? parsedBaseline : 0;
  conn
    .prepare(
      `INSERT INTO task_channel_threads (
         repo, number, subscription_id, provider, channel_id, thread_id,
         progress_message_id, progress_state_hash, decision_baseline_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, '', '', ?, ?, ?)
       ON CONFLICT(repo, number, subscription_id) DO UPDATE SET
         provider = excluded.provider,
         channel_id = excluded.channel_id,
         thread_id = excluded.thread_id,
         progress_message_id = CASE
           WHEN task_channel_threads.channel_id = excluded.channel_id
             AND task_channel_threads.thread_id = excluded.thread_id
           THEN task_channel_threads.progress_message_id
           ELSE ''
         END,
         progress_state_hash = CASE
           WHEN task_channel_threads.channel_id = excluded.channel_id
             AND task_channel_threads.thread_id = excluded.thread_id
           THEN task_channel_threads.progress_state_hash
           ELSE ''
         END,
         decision_baseline_at = CASE
           WHEN ? = 1 THEN CASE
             WHEN task_channel_threads.channel_id = excluded.channel_id
               AND task_channel_threads.thread_id = excluded.thread_id
               AND COALESCE(task_channel_threads.decision_baseline_at, 0) > excluded.decision_baseline_at
             THEN COALESCE(task_channel_threads.decision_baseline_at, 0)
             ELSE excluded.decision_baseline_at
           END
           WHEN task_channel_threads.channel_id = excluded.channel_id
             AND task_channel_threads.thread_id = excluded.thread_id
           THEN COALESCE(task_channel_threads.decision_baseline_at, 0)
           ELSE 0
         END,
         updated_at = excluded.updated_at`
    )
    .run(
      cleanRepo,
      num,
      cleanSub,
      cleanProvider,
      cleanChannel,
      cleanThread,
      nextBaseline,
      ts,
      ts,
      hasExplicitBaseline ? 1 : 0
    );

  return getTaskChannelThread(conn, {
    repo: cleanRepo,
    number: num,
    subscriptionId: cleanSub,
  });
}

export function advanceTaskChannelDecisionBaseline(
  conn,
  { repo, number, subscriptionId = '', baselineAt = Date.now() } = {}
) {
  const cleanRepo = String(repo || '').trim();
  const num = Number(number);
  const cleanSub = String(subscriptionId || '').trim();
  const nextBaseline = Number(baselineAt) || 0;
  if (!cleanRepo || !Number.isFinite(num) || num <= 0 || nextBaseline <= 0) {
    return 0;
  }
  const where = ['repo = ?', 'number = ?'];
  const params = [nextBaseline, nextBaseline, cleanRepo, num];
  if (cleanSub) {
    where.push('subscription_id = ?');
    params.push(cleanSub);
  }
  const res = conn
    .prepare(
      `UPDATE task_channel_threads
       SET decision_baseline_at = CASE
         WHEN COALESCE(decision_baseline_at, 0) >= ? THEN COALESCE(decision_baseline_at, 0)
         ELSE ?
       END
       WHERE ${where.join(' AND ')}`
    )
    .run(...params);
  return Number(res?.changes || 0);
}

export function updateTaskChannelThreadProgress(
  conn,
  { repo, number, subscriptionId, progressMessageId = '', progressStateHash = '' } = {},
  nowMs = Date.now()
) {
  const cleanRepo = String(repo || '').trim();
  const num = Number(number);
  const cleanSub = String(subscriptionId || '').trim();
  if (!cleanRepo || !Number.isFinite(num) || num <= 0 || !cleanSub) {
    return null;
  }
  const ts = Number(nowMs) || Date.now();
  conn
    .prepare(
      `UPDATE task_channel_threads
       SET progress_message_id = ?, progress_state_hash = ?, updated_at = ?
       WHERE repo = ? AND number = ? AND subscription_id = ?`
    )
    .run(
      String(progressMessageId || '').trim(),
      String(progressStateHash || '').trim(),
      ts,
      cleanRepo,
      num,
      cleanSub
    );
  return getTaskChannelThread(conn, { repo: cleanRepo, number: num, subscriptionId: cleanSub });
}

export function clearTaskChannelThreadProgress(conn, { repo, number, subscriptionId } = {}, nowMs = Date.now()) {
  return updateTaskChannelThreadProgress(
    conn,
    { repo, number, subscriptionId, progressMessageId: '', progressStateHash: '' },
    nowMs
  );
}

export function getTaskChannelThread(conn, { repo, number, subscriptionId = '', provider = '', channelId = '' } = {}) {
  const cleanRepo = String(repo || '').trim();
  const num = Number(number);
  if (!cleanRepo || !Number.isFinite(num) || num <= 0) return null;

  const where = ['repo = ?', 'number = ?'];
  const params = [cleanRepo, num];
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProvider = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  if (cleanSub) {
    where.push('subscription_id = ?');
    params.push(cleanSub);
  }
  if (cleanProvider) {
    where.push('provider = ?');
    params.push(cleanProvider);
  }
  if (cleanChannel) {
    where.push('channel_id = ?');
    params.push(cleanChannel);
  }

  const row = conn
    .prepare(
      `SELECT * FROM task_channel_threads WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 1`
    )
    .get(...params);
  return row || null;
}

export function getTaskByChannelThread(conn, { subscriptionId, provider = '', channelId, threadId } = {}) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProvider = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (!cleanSub || !cleanChannel || !cleanThread) return null;

  const where = ['subscription_id = ?', 'channel_id = ?', 'thread_id = ?'];
  const params = [cleanSub, cleanChannel, cleanThread];
  if (cleanProvider) {
    where.push('provider = ?');
    params.push(cleanProvider);
  }

  const row = conn
    .prepare(
      `SELECT * FROM task_channel_threads WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 1`
    )
    .get(...params);
  return row || null;
}

export function listTaskChannelThreads(conn, { subscriptionId = '', repo = '', limit = 100 } = {}) {
  const where = [];
  const params = [];
  const cleanSub = String(subscriptionId || '').trim();
  const cleanRepo = String(repo || '').trim();
  if (cleanSub) {
    where.push('subscription_id = ?');
    params.push(cleanSub);
  }
  if (cleanRepo) {
    where.push('repo = ?');
    params.push(cleanRepo);
  }
  const maxLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  params.push(maxLimit);
  return conn
    .prepare(
      `SELECT * FROM task_channel_threads ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY updated_at DESC LIMIT ?`
    )
    .all(...params);
}

export function listTasksAnchoredToThread(
  conn,
  { subscriptionId, provider = '', channelId, threadId } = {}
) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProvider = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (!cleanSub || !cleanChannel || !cleanThread) return [];

  const where = ['subscription_id = ?', 'channel_id = ?', 'thread_id = ?'];
  const params = [cleanSub, cleanChannel, cleanThread];
  if (cleanProvider) {
    where.push('provider = ?');
    params.push(cleanProvider);
  }

  return conn
    .prepare(
      `SELECT * FROM task_channel_threads WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, number ASC`
    )
    .all(...params);
}

export function hasControlBotParticipatedInThread(
  conn,
  subscriptionId,
  provider,
  channelId,
  threadId,
  { accountId = '', botId = '' } = {}
) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProv = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (!cleanSub || !cleanChannel || !cleanThread) return false;

  const anchor = getTaskByChannelThread(conn, {
    subscriptionId: cleanSub,
    provider: cleanProv,
    channelId: cleanChannel,
    threadId: cleanThread,
  });
  if (anchor) return true;

  const cleanAcctId = String(accountId || '').trim();
  const cleanBotId = String(botId || '').trim();
  const where = ['subscription_id = ?', 'channel_id = ?', '(thread_id = ? OR message_id = ?)'];
  const params = [cleanSub, cleanChannel, cleanThread, cleanThread];
  if (cleanProv) {
    where.push('provider = ?');
    params.push(cleanProv);
  }

  const rows = conn
    .prepare(
      `SELECT direction, sender_id, bot_id, raw_json
       FROM channel_messages
       WHERE ${where.join(' AND ')}`
    )
    .all(...params);

  for (const row of rows) {
    if (row.direction === 'outbound') return true;
    if (cleanAcctId && String(row.sender_id || '').trim() === cleanAcctId) return true;
    if (cleanBotId && String(row.bot_id || '').trim() === cleanBotId) return true;
    const raw = parseJsonSafe(row.raw_json, {}) || {};
    if (raw.source === 'agent_sent' || raw.source === 'escalation_push') {
      return true;
    }
  }
  return false;
}

export function getLatestHumanReplyAtForThread(
  conn,
  { subscriptionId, provider = '', channelId, threadId, targetIssueNumber = null } = {}
) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProv = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (!cleanSub || !cleanChannel || !cleanThread) return 0;

  const parsedTarget = Number(targetIssueNumber);
  const targetNum = Number.isFinite(parsedTarget) && parsedTarget > 0 ? Math.trunc(parsedTarget) : 0;

  const where = [
    'subscription_id = ?',
    'channel_id = ?',
    '(thread_id = ? OR message_id = ?)',
    'is_bot = 0',
    "direction = 'inbound'",
    "(bot_id = '' OR bot_id IS NULL)",
  ];
  const params = [cleanSub, cleanChannel, cleanThread, cleanThread];
  if (cleanProv) {
    where.push('provider = ?');
    params.push(cleanProv);
  }

  const rows = conn
    .prepare(
      `SELECT created_at_ms, raw_json
       FROM channel_messages
       WHERE ${where.join(' AND ')}
       ORDER BY created_at_ms DESC, message_id DESC
       LIMIT 100`
    )
    .all(...params);

  for (const row of rows) {
    const raw = parseJsonSafe(row.raw_json, {}) || {};
    if (
      raw.source !== 'ui_sent' &&
      (raw.source === 'agent_sent' ||
        raw.source === 'escalation_push' ||
        raw.source === 'assistant_relay' ||
        raw.subtype === 'bot_message')
    ) {
      continue;
    }
    if (targetNum > 0) {
      const rawTarget = Number(raw.targetIssueNumber);
      const msgTargetNum =
        Number.isFinite(rawTarget) && rawTarget > 0 ? Math.trunc(rawTarget) : 0;
      if (msgTargetNum > 0 && msgTargetNum !== targetNum) {
        continue;
      }
    }
    const ts = Number(row.created_at_ms || 0);
    if (Number.isFinite(ts) && ts > 0) {
      return ts;
    }
  }
  return 0;
}

export function getLatestExplicitDecisionAtForThread(
  conn,
  {
    subscriptionId, provider = '', channelId, threadId,
    targetIssueNumber = 0, afterMs = 0, allowQuickRepliesAfterMs = 0, stage = 'stage:human-gate',
  } = {}
) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProv = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (!cleanSub || !cleanChannel || !cleanThread) return 0;

  const targetStage = String(stage || 'stage:human-gate').trim() || 'stage:human-gate';
  const parsedTarget = Number(targetIssueNumber);
  const targetNum = Number.isFinite(parsedTarget) && parsedTarget > 0 ? Math.trunc(parsedTarget) : 0;
  const minTs = Number(afterMs) || 0;
  const qrBaselineMs = Number(allowQuickRepliesAfterMs) || 0;

  const where = [
    'subscription_id = ?',
    'channel_id = ?',
    '(thread_id = ? OR message_id = ?)',
    "direction = 'outbound'",
  ];
  const params = [cleanSub, cleanChannel, cleanThread, cleanThread];
  if (cleanProv) {
    where.push('provider = ?');
    params.push(cleanProv);
  }
  if (minTs > 0) {
    where.push('created_at_ms > ?');
    params.push(minTs);
  }

  const rows = conn
    .prepare(
      `SELECT created_at_ms, raw_json
       FROM channel_messages
       WHERE ${where.join(' AND ')}
       ORDER BY created_at_ms DESC, message_id DESC
       LIMIT 100`
    )
    .all(...params);

  for (const row of rows) {
    const raw = parseJsonSafe(row.raw_json, {}) || {};
    const msgStage = String(raw.stage || '').trim();
    const isEscalationForStage = raw.source === 'escalation_push' && msgStage === targetStage;
    const isExplicitDecisionFlag = Boolean(raw.decisionRequest) && (!msgStage || msgStage === targetStage);
    const ts = Number(row.created_at_ms || 0);
    const hasStructuredOptions =
      Array.isArray(raw.quickReplies) &&
      raw.quickReplies.length > 0 &&
      (msgStage === targetStage || (!msgStage && qrBaselineMs > 0 && ts > qrBaselineMs));

    if (!isEscalationForStage && !isExplicitDecisionFlag && !hasStructuredOptions) {
      continue;
    }
    if (targetNum > 0) {
      const rawTarget = Number(raw.targetIssueNumber || raw.issueNumber);
      const msgTargetNum =
        Number.isFinite(rawTarget) && rawTarget > 0 ? Math.trunc(rawTarget) : 0;
      if (msgTargetNum > 0 && msgTargetNum !== targetNum) {
        continue;
      }
    }
    if (Number.isFinite(ts) && ts > 0) {
      return ts;
    }
  }
  return 0;
}

// ---------- Channel Escalation Log ----------
export function claimEscalationPush(
  conn,
  {
    dedupKey,
    subscriptionId,
    repo,
    number,
    stage,
    eventMarker = '',
    channelId = '',
    threadId = '',
    retryCooldownMs = 60_000,
    staleClaimMs = 120_000,
    nowMs = Date.now(),
  }
) {
  const cleanKey = String(dedupKey || '').trim();
  const cleanSub = String(subscriptionId || '').trim();
  const cleanRepo = String(repo || '').trim();
  const num = Number(number);
  const cleanStage = String(stage || '').trim();
  if (!cleanKey || !cleanSub || !cleanRepo || !Number.isFinite(num) || num <= 0 || !cleanStage) {
    throw new Error('claimEscalationPush requires dedupKey, subscriptionId, repo, positive number, and stage');
  }

  const ts = Number(nowMs) || Date.now();
  const cooldownMs = Math.max(0, Number(retryCooldownMs ?? 60_000));
  const staleMs = Math.max(0, Number(staleClaimMs ?? 120_000));

  conn.exec('BEGIN IMMEDIATE');
  try {
    const existing = conn
      .prepare('SELECT status, updated_at FROM channel_escalation_log WHERE dedup_key = ?')
      .get(cleanKey);

    if (existing) {
      if (existing.status === 'sent') {
        conn.exec('COMMIT');
        return false;
      }
      const ageMs = ts - Number(existing.updated_at || 0);
      if (existing.status === 'claimed' && ageMs < staleMs) {
        conn.exec('COMMIT');
        return false;
      }
      if (existing.status === 'failed' && ageMs < cooldownMs) {
        conn.exec('COMMIT');
        return false;
      }
    }

    conn
      .prepare(
        `INSERT INTO channel_escalation_log (
           dedup_key, subscription_id, repo, number, stage, event_marker,
           channel_id, thread_id, message_id, status, detail, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 'claimed', '', ?, ?)
         ON CONFLICT(dedup_key) DO UPDATE SET
           subscription_id = excluded.subscription_id,
           repo = excluded.repo,
           number = excluded.number,
           stage = excluded.stage,
           event_marker = excluded.event_marker,
           channel_id = CASE WHEN excluded.channel_id <> '' THEN excluded.channel_id ELSE channel_escalation_log.channel_id END,
           thread_id = CASE WHEN excluded.thread_id <> '' THEN excluded.thread_id ELSE channel_escalation_log.thread_id END,
           status = 'claimed',
           detail = '',
           updated_at = excluded.updated_at`
      )
      .run(
        cleanKey,
        cleanSub,
        cleanRepo,
        num,
        cleanStage,
        String(eventMarker || ''),
        String(channelId || ''),
        String(threadId || ''),
        ts,
        ts
      );

    conn.exec('COMMIT');
    return true;
  } catch (err) {
    try {
      conn.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

export function updateEscalationPushStatus(
  conn,
  dedupKey,
  status,
  { channelId, threadId, messageId, detail } = {},
  nowMs = Date.now()
) {
  const cleanKey = String(dedupKey || '').trim();
  if (!cleanKey) return 0;
  const sets = ['status = ?', 'updated_at = ?'];
  const params = [String(status || '').trim(), Number(nowMs) || Date.now()];
  if (channelId !== undefined) {
    sets.push('channel_id = ?');
    params.push(String(channelId));
  }
  if (threadId !== undefined) {
    sets.push('thread_id = ?');
    params.push(String(threadId));
  }
  if (messageId !== undefined) {
    sets.push('message_id = ?');
    params.push(String(messageId));
  }
  if (detail !== undefined) {
    sets.push('detail = ?');
    params.push(String(detail));
  }
  params.push(cleanKey);
  const res = conn
    .prepare(`UPDATE channel_escalation_log SET ${sets.join(', ')} WHERE dedup_key = ?`)
    .run(...params);
  return Number(res?.changes || 0);
}

export function getEscalationPushByKey(conn, dedupKey) {
  const cleanKey = String(dedupKey || '').trim();
  if (!cleanKey) return null;
  return (
    conn.prepare('SELECT * FROM channel_escalation_log WHERE dedup_key = ?').get(cleanKey) || null
  );
}

export function listEscalationPushes(conn, { subscriptionId = '', repo = '', number = null, limit = 50 } = {}) {
  const where = [];
  const params = [];
  const cleanSub = String(subscriptionId || '').trim();
  const cleanRepo = String(repo || '').trim();
  if (cleanSub) {
    where.push('subscription_id = ?');
    params.push(cleanSub);
  }
  if (cleanRepo) {
    where.push('repo = ?');
    params.push(cleanRepo);
  }
  if (number !== null && number !== undefined) {
    where.push('number = ?');
    params.push(Number(number));
  }
  const maxLimit = Math.max(1, Math.min(500, Number(limit) || 50));
  params.push(maxLimit);
  return conn
    .prepare(
      `SELECT * FROM channel_escalation_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY updated_at DESC LIMIT ?`
    )
    .all(...params);
}
