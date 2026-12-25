import { assertValidScopeKey } from '../scope-key.mjs';
import { optionalScopeKey, parseJsonSafe } from './coordination.mjs';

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
  const rawScopeKey = item?.scopeKey ?? item?.scope_key;
  const scopeKey =
    rawScopeKey !== undefined && rawScopeKey !== null && rawScopeKey !== ''
      ? assertValidScopeKey(rawScopeKey).scopeKey
      : '';
  const attachmentsJson = JSON.stringify(Array.isArray(item.attachments) ? item.attachments : []);
  const textPreview = String(item.textPreview || '').trim().slice(0, 240);
  const status = String(item.status || 'pending').trim() || 'pending';
  const maxRetries = Math.max(0, Math.min(10, Number(item.maxRetries ?? 3)));
  const info = conn
    .prepare(
      `INSERT OR IGNORE INTO channel_inbox (
         event_key, subscription_id, scope_key, provider, channel_id, message_id, thread_id,
         sender_id, sender_name, text_preview, attachments_json, matched_reason,
         prompt, status, retry_count, max_retries, next_retry_at, claimed_at,
         last_error, ack_reacted, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      eventKey,
      String(item.subscriptionId || ''),
      scopeKey,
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

export function listDueChannelInbox(conn, opts = {}) {
  const { subscriptionId = '', subscriptionIds = null, nowMs = Date.now(), limit = 50 } = opts || {};
  const scopeKey = optionalScopeKey(opts, 'listDueChannelInbox');
  const where = [`((status = 'pending' AND next_retry_at <= ?) OR status = 'waiting_target')`];
  const params = [Number(nowMs)];
  if (subscriptionId) {
    where.push('subscription_id = ?');
    params.push(String(subscriptionId).trim());
  }
  if (scopeKey) {
    where.push('scope_key = ?');
    params.push(scopeKey);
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

export function listChannelInboxItems(conn, opts = {}) {
  const { subscriptionId = '', subscriptionIds = null, statuses = [], limit = 50 } = opts || {};
  const scopeKey = optionalScopeKey(opts, 'listChannelInboxItems');
  const where = [];
  const params = [];
  if (subscriptionId) {
    where.push('subscription_id = ?');
    params.push(String(subscriptionId).trim());
  }
  if (scopeKey) {
    where.push('scope_key = ?');
    params.push(scopeKey);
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
