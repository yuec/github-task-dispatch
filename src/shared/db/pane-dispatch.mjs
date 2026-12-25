import { optionalScopeKey, parseJsonSafe, requireScopeParts } from './coordination.mjs';

export const PANE_CLAIM_TTL_MS = 60_000;
const SETTLE_DEFAULT_DETAIL = Object.freeze({
  sent: 'Injected into active pane',
  queued: 'Pane dispatch queued',
  started: 'Pane dispatch started',
  unconfirmed: 'Pane injection unconfirmed',
  failed: 'Pane injection failed',
});

function rollbackQuietly(conn, originalErr) {
  try {
    conn.exec('ROLLBACK');
  } catch (rbErr) {
    if (originalErr && typeof originalErr === 'object') {
      originalErr.rollbackError = rbErr?.message || String(rbErr);
    }
  }
}

export function buildPaneDispatchTargetWhere(
  opts = {},
  { defaultMatchAll = true, label = 'paneDispatch' } = {}
) {
  const { targetNodeId, targetHostId, isControlLocal, routeModes } = opts || {};
  const where = [];
  const params = [];
  const scopeKey = optionalScopeKey(opts, label);
  if (scopeKey) {
    where.push('scope_key = ?');
    params.push(scopeKey);
  }

  const hasTargetIdentity =
    targetNodeId !== undefined || targetHostId !== undefined || isControlLocal !== undefined;
  const cleanNodeId = String(targetNodeId || '').trim();
  const cleanHostId = String(targetHostId || '').trim();

  if (!hasTargetIdentity) {
    if (!defaultMatchAll) {
      where.push("target_node_id = '' AND target_host_id = ''");
    }
  } else if (isControlLocal === true) {
    if (cleanNodeId || cleanHostId) {
      where.push(
        "((target_node_id = ? AND target_host_id = ?) OR (target_node_id = '' AND target_host_id = ''))"
      );
      params.push(cleanNodeId, cleanHostId);
    } else {
      where.push("target_node_id = '' AND target_host_id = ''");
    }
  } else if (cleanNodeId || cleanHostId) {
    where.push('target_node_id = ? AND target_host_id = ?');
    params.push(cleanNodeId, cleanHostId);
  } else {
    where.push('1 = 0');
  }

  if (Array.isArray(routeModes)) {
    const cleanModes = routeModes.map((m) => String(m || '').trim()).filter(Boolean);
    if (cleanModes.length === 0) {
      where.push('1 = 0');
    } else {
      where.push(`route_mode IN (${cleanModes.map(() => '?').join(', ')})`);
      params.push(...cleanModes);
    }
  }

  return { where, params };
}

function releaseMatchingOccupancy(conn, row) {
  const delivId = String(row?.delivery_id || '').trim();
  const subId = String(row?.subscription_id || '').trim();
  const scopeKey = String(row?.scope_key || '').trim();
  const num = Number(row?.number || 0);
  const slot = String(row?.slot || 'default');
  const createdAt = Number(row?.created_at);
  const hasValidCreatedAt = Number.isFinite(createdAt) && createdAt > 0;
  const hasScopeSlot = Boolean(subId && scopeKey && Number.isFinite(num) && num > 0);
  if (delivId) {
    if (hasScopeSlot && hasValidCreatedAt) {
      conn
        .prepare(
          `DELETE FROM worker_occupancy
           WHERE delivery_id = ?
              OR (subscription_id = ? AND scope_key = ? AND number = ? AND slot = ? AND delivery_id = '' AND acquired_at <= ?)`
        )
        .run(delivId, subId, scopeKey, num, slot, createdAt);
    } else {
      conn.prepare('DELETE FROM worker_occupancy WHERE delivery_id = ?').run(delivId);
    }
    return;
  }
  if (hasScopeSlot && hasValidCreatedAt) {
    conn
      .prepare(
        `DELETE FROM worker_occupancy
         WHERE subscription_id = ? AND scope_key = ? AND number = ? AND slot = ? AND delivery_id = '' AND acquired_at <= ?`
      )
      .run(subId, scopeKey, num, slot, createdAt);
  }
}

function reclaimStalePaneDispatchClaimsInTx(
  conn,
  nowMs,
  { scopeKey = '', maxRetries = 3 } = {}
) {
  const ts = Number(nowMs);
  const staleBefore = ts - PANE_CLAIM_TTL_MS;
  const limitRetries = Math.max(1, Number(maxRetries) || 3);
  const where = ["status = 'pane_claimed'", 'updated_at <= ?'];
  const params = [staleBefore];
  if (scopeKey) {
    where.push('scope_key = ?');
    params.push(scopeKey);
  }

  const staleRows = conn
    .prepare(
      `SELECT id, event_key, delivery_id, subscription_id, scope_key, number, slot, retry_count, created_at
       FROM dispatch_log
       WHERE ${where.join(' AND ')}`
    )
    .all(...params);

  let reclaimed = 0;
  const updStmt = conn.prepare(
    `UPDATE dispatch_log
     SET status = ?,
         target_conversation_id = '',
         delivery_id = '',
         claimed_node_id = '',
         claimed_host_id = '',
         retry_count = ?,
         next_retry_at = 0,
         detail = ?,
         updated_at = ?
     WHERE id = ? AND status = 'pane_claimed'`
  );

  for (const row of staleRows) {
    const nextRetry = Number(row.retry_count || 0) + 1;
    const exceeded = nextRetry >= limitRetries;
    const nextStatus = exceeded ? 'failed' : 'pending_pane';
    const nextDetail = exceeded
      ? `pane_claim_max_retries_exceeded:${nextRetry}`
      : 'pane_claim_expired';
    const res = updStmt.run(nextStatus, nextRetry, nextDetail, ts, Number(row.id));
    if (Number(res?.changes || 0) > 0) {
      reclaimed += 1;
      if (exceeded) {
        releaseMatchingOccupancy(conn, row);
      }
    }
  }
  return reclaimed;
}

// ---------- Pull-only Pane Dispatch ----------
export function reclaimStalePaneDispatchClaims(conn, nowMs = Date.now(), opts = {}) {
  const scopeKey = optionalScopeKey(opts, 'reclaimStalePaneDispatchClaims');
  const maxRetries = Math.max(1, Number(opts?.maxRetries) || 3);
  const manageTx = !conn.isTransaction;
  if (manageTx) conn.exec('BEGIN IMMEDIATE');
  try {
    const reclaimed = reclaimStalePaneDispatchClaimsInTx(conn, nowMs, { scopeKey, maxRetries });
    if (manageTx) conn.exec('COMMIT');
    return reclaimed;
  } catch (err) {
    if (manageTx) rollbackQuietly(conn, err);
    throw err;
  }
}

export function listPendingPaneDispatches(conn, opts = {}) {
  const { limit = 20, nowMs = Date.now() } = opts || {};
  const max = Math.max(1, Math.min(100, Number(limit) || 20));
  const staleBefore = Number(nowMs) - PANE_CLAIM_TTL_MS;
  const target = buildPaneDispatchTargetWhere(opts, {
    defaultMatchAll: true,
    label: 'listPendingPaneDispatches',
  });
  const where = [
    "(status = 'pending_pane' OR (status = 'pane_claimed' AND updated_at <= ?))",
    ...target.where,
  ];
  const params = [staleBefore, ...target.params, max];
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

export function claimPendingPaneDispatch(conn, opts = {}) {
  const {
    conversationId = '',
    paneId = '',
    targetNodeId = '',
    targetHostId = '',
    maxRetries = 3,
    nowMs = Date.now(),
  } = opts || {};
  const cleanConversationId = String(conversationId || '').trim();
  const cleanPaneId = String(paneId || '').trim() || `conversation:${cleanConversationId}`;
  const cleanNodeId = String(targetNodeId || '').trim();
  const cleanHostId = String(targetHostId || '').trim();
  if (!(opts?.scopeKey ?? opts?.scope_key) && !opts?.repo) return null;
  const scope = requireScopeParts(opts, 'claimPendingPaneDispatch');
  if (!cleanConversationId) return null;

  const target = buildPaneDispatchTargetWhere(
    { ...opts, scopeKey: scope.scopeKey, repo: undefined },
    { defaultMatchAll: false, label: 'claimPendingPaneDispatch' }
  );

  conn.exec('BEGIN IMMEDIATE');
  try {
    reclaimStalePaneDispatchClaimsInTx(conn, nowMs, {
      scopeKey: scope.scopeKey,
      maxRetries,
    });

    const row = conn
      .prepare(
        `SELECT * FROM dispatch_log
         WHERE status = 'pending_pane' AND ${target.where.join(' AND ')}
         ORDER BY created_at ASC, id ASC
         LIMIT 1`
      )
      .get(...target.params);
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
             claimed_node_id = ?,
             claimed_host_id = ?,
             detail = ?,
             updated_at = ?
         WHERE id = ? AND status = 'pending_pane'`
      )
      .run(
        cleanConversationId,
        deliveryId,
        cleanNodeId,
        cleanHostId,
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
      claimed_node_id: cleanNodeId,
      claimed_host_id: cleanHostId,
      detail: `pane_claimed:${cleanPaneId}`,
      updated_at: Number(nowMs),
      fallback_attempts: parseJsonSafe(row.fallback_attempts_json, []),
    };
  } catch (err) {
    rollbackQuietly(conn, err);
    throw err;
  }
}

export function settlePendingPaneDispatch(
  conn,
  {
    eventKey = '',
    deliveryId = '',
    requireDeliveryId = false,
    conversationId = '',
    nodeId = '',
    hostId = '',
    status = '',
    success = false,
    detail = '',
    maxRetries = 3,
    nowMs = Date.now(),
  } = {}
) {
  const cleanEventKey = String(eventKey || '').trim();
  const cleanConversationId = String(conversationId || '').trim();
  const cleanDeliveryId = String(deliveryId || '').trim();
  const cleanNodeId = String(nodeId || '').trim();
  const cleanHostId = String(hostId || '').trim();
  const explicitStatus = String(status || '').trim();
  if (!cleanEventKey || !cleanConversationId) return null;
  if (explicitStatus && !Object.hasOwn(SETTLE_DEFAULT_DETAIL, explicitStatus)) return null;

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
    if (String(row.target_conversation_id || '').trim() !== cleanConversationId) {
      conn.exec('COMMIT');
      return null;
    }

    const rowDeliveryId = String(row.delivery_id || '').trim();
    if (requireDeliveryId && (!cleanDeliveryId || cleanDeliveryId !== rowDeliveryId)) {
      conn.exec('COMMIT');
      return null;
    }
    if (!requireDeliveryId && cleanDeliveryId && rowDeliveryId && cleanDeliveryId !== rowDeliveryId) {
      conn.exec('COMMIT');
      return null;
    }

    const rowClaimedNode = String(row.claimed_node_id || '').trim();
    const rowClaimedHost = String(row.claimed_host_id || '').trim();
    if (rowClaimedNode && cleanNodeId !== rowClaimedNode) {
      conn.exec('COMMIT');
      return null;
    }
    if (rowClaimedHost && cleanHostId !== rowClaimedHost) {
      conn.exec('COMMIT');
      return null;
    }

    let nextStatus;
    let nextRetry = Number(row.retry_count || 0);
    let nextConvId = String(row.target_conversation_id || '');
    let nextDeliveryId = rowDeliveryId;
    let nextClaimedNode = rowClaimedNode;
    let nextClaimedHost = rowClaimedHost;
    let nextDetail;
    let shouldReleaseOccupancy = false;

    if (explicitStatus) {
      nextStatus = explicitStatus;
      nextDetail = String(detail || '').trim() || SETTLE_DEFAULT_DETAIL[explicitStatus];
      if (explicitStatus === 'failed') {
        nextConvId = '';
        nextDeliveryId = '';
        nextClaimedNode = '';
        nextClaimedHost = '';
        shouldReleaseOccupancy = true;
      }
    } else if (success) {
      nextStatus = 'sent';
      nextDetail = String(detail || '').trim() || SETTLE_DEFAULT_DETAIL.sent;
    } else {
      nextRetry += 1;
      const limitRetries = Math.max(1, Number(maxRetries) || 3);
      const exceeded = nextRetry >= limitRetries;
      nextStatus = exceeded ? 'failed' : 'pending_pane';
      nextConvId = '';
      nextDeliveryId = '';
      nextClaimedNode = '';
      nextClaimedHost = '';
      nextDetail = exceeded
        ? String(detail || '').trim() || `pane_claim_max_retries_exceeded:${nextRetry}`
        : String(detail || '').trim() || 'Pane injection failed';
      shouldReleaseOccupancy = exceeded;
    }

    conn
      .prepare(
        `UPDATE dispatch_log
         SET status = ?,
             target_conversation_id = ?,
             delivery_id = ?,
             claimed_node_id = ?,
             claimed_host_id = ?,
             detail = ?,
             retry_count = ?,
             next_retry_at = 0,
             updated_at = ?
         WHERE event_key = ? AND status = 'pane_claimed'`
      )
      .run(
        nextStatus,
        nextConvId,
        nextDeliveryId,
        nextClaimedNode,
        nextClaimedHost,
        nextDetail,
        nextRetry,
        Number(nowMs),
        cleanEventKey
      );
    if (shouldReleaseOccupancy) {
      releaseMatchingOccupancy(conn, row);
    }
    conn.exec('COMMIT');
    return {
      ...row,
      status: nextStatus,
      target_conversation_id: nextConvId,
      delivery_id: nextDeliveryId,
      claimed_node_id: nextClaimedNode,
      claimed_host_id: nextClaimedHost,
      detail: nextDetail,
      retry_count: nextRetry,
      next_retry_at: 0,
      updated_at: Number(nowMs),
    };
  } catch (err) {
    rollbackQuietly(conn, err);
    throw err;
  }
}
