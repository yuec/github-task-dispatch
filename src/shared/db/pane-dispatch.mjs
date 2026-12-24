import { parseJsonSafe } from './coordination.mjs';

export const PANE_CLAIM_TTL_MS = 60_000;

// ---------- Pull-only Pane Dispatch ----------
export function reclaimStalePaneDispatchClaims(conn, nowMs = Date.now(), { repo = '' } = {}) {
  const cleanRepo = String(repo || '').trim();
  const where = [
    "status = 'pane_claimed'",
    'updated_at <= ?',
  ];
  const params = [Number(nowMs) - PANE_CLAIM_TTL_MS];
  if (cleanRepo) {
    where.push('repo = ?');
    params.push(cleanRepo);
  }
  const result = conn
    .prepare(
      `UPDATE dispatch_log
       SET status = 'pending_pane',
           target_conversation_id = '',
           delivery_id = '',
           detail = 'pane_claim_expired',
           updated_at = ?
       WHERE ${where.join(' AND ')}`
    )
    .run(Number(nowMs), ...params);
  return Number(result?.changes || 0);
}

export function listPendingPaneDispatches(conn, { repo = '', limit = 20, nowMs = Date.now() } = {}) {
  const cleanRepo = String(repo || '').trim();
  const max = Math.max(1, Math.min(100, Number(limit) || 20));
  const staleBefore = Number(nowMs) - PANE_CLAIM_TTL_MS;
  const where = [
    "(status = 'pending_pane' OR (status = 'pane_claimed' AND updated_at <= ?))",
  ];
  const params = [staleBefore];
  if (cleanRepo) {
    where.push('repo = ?');
    params.push(cleanRepo);
  }
  params.push(max);
  return conn
    .prepare(
      `SELECT * FROM dispatch_log
       WHERE ${where.join(' AND ')}
       ORDER BY created_at ASC, id ASC
       LIMIT ?`
    )
    .all(...params)
    .map((row) => ({
      ...row,
      fallback_attempts: parseJsonSafe(row.fallback_attempts_json, []),
    }));
}

export function claimPendingPaneDispatch(
  conn,
  {
    repo = '',
    conversationId = '',
    paneId = '',
    nowMs = Date.now(),
  } = {}
) {
  const cleanRepo = String(repo || '').trim();
  const cleanConversationId = String(conversationId || '').trim();
  const cleanPaneId = String(paneId || '').trim() || `conversation:${cleanConversationId}`;
  if (!cleanRepo || !cleanConversationId) return null;

  const staleBefore = Number(nowMs) - PANE_CLAIM_TTL_MS;
  conn.exec('BEGIN IMMEDIATE');
  try {
    conn
      .prepare(
        `UPDATE dispatch_log
         SET status = 'pending_pane',
             target_conversation_id = '',
             delivery_id = '',
             detail = 'pane_claim_expired',
             updated_at = ?
         WHERE status = 'pane_claimed' AND updated_at <= ? AND repo = ?`
      )
      .run(Number(nowMs), staleBefore, cleanRepo);

    const row = conn
      .prepare(
        `SELECT * FROM dispatch_log
         WHERE status = 'pending_pane' AND repo = ?
         ORDER BY created_at ASC, id ASC
         LIMIT 1`
      )
      .get(cleanRepo);
    if (!row) {
      conn.exec('COMMIT');
      return null;
    }

    const deliveryId = `pane-${row.id}-${Number(nowMs)}`;
    conn
      .prepare(
        `UPDATE dispatch_log
         SET status = 'pane_claimed',
             target_conversation_id = ?,
             delivery_id = ?,
             detail = ?,
             updated_at = ?
         WHERE id = ? AND status = 'pending_pane'`
      )
      .run(
        cleanConversationId,
        deliveryId,
        `pane_claimed:${cleanPaneId}`,
        Number(nowMs),
        Number(row.id)
      );
    conn.exec('COMMIT');
    return {
      ...row,
      status: 'pane_claimed',
      target_conversation_id: cleanConversationId,
      delivery_id: deliveryId,
      detail: `pane_claimed:${cleanPaneId}`,
      updated_at: Number(nowMs),
      fallback_attempts: parseJsonSafe(row.fallback_attempts_json, []),
    };
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

export function settlePendingPaneDispatch(
  conn,
  {
    eventKey = '',
    conversationId = '',
    success = false,
    detail = '',
    nowMs = Date.now(),
  } = {}
) {
  const cleanEventKey = String(eventKey || '').trim();
  const cleanConversationId = String(conversationId || '').trim();
  if (!cleanEventKey) return null;

  conn.exec('BEGIN IMMEDIATE');
  try {
    const row = conn
      .prepare(
        `SELECT * FROM dispatch_log
         WHERE event_key = ? AND status = 'pane_claimed'
         LIMIT 1`
      )
      .get(cleanEventKey);
    if (!row) {
      conn.exec('COMMIT');
      return null;
    }
    if (
      cleanConversationId &&
      String(row.target_conversation_id || '').trim() !== cleanConversationId
    ) {
      conn.exec('COMMIT');
      return null;
    }

    const nextStatus = success ? 'sent' : 'pending_pane';
    const nextDetail =
      String(detail || '').trim() || (success ? 'Injected into active pane' : 'Pane injection failed');
    conn
      .prepare(
        `UPDATE dispatch_log
         SET status = ?,
             target_conversation_id = ?,
             delivery_id = ?,
             detail = ?,
             retry_count = ?,
             next_retry_at = 0,
             updated_at = ?
         WHERE event_key = ? AND status = 'pane_claimed'`
      )
      .run(
        nextStatus,
        success ? String(row.target_conversation_id || '') : '',
        success ? String(row.delivery_id || '') : '',
        nextDetail,
        success ? Number(row.retry_count || 0) : Number(row.retry_count || 0) + 1,
        Number(nowMs),
        cleanEventKey
      );
    conn.exec('COMMIT');
    return {
      ...row,
      status: nextStatus,
      target_conversation_id: success ? String(row.target_conversation_id || '') : '',
      delivery_id: success ? String(row.delivery_id || '') : '',
      detail: nextDetail,
      retry_count: success ? Number(row.retry_count || 0) : Number(row.retry_count || 0) + 1,
      next_retry_at: 0,
      updated_at: Number(nowMs),
    };
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}
