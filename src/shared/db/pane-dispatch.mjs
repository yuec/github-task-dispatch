import { optionalScopeKey, parseJsonSafe, requireScopeParts } from './coordination.mjs';

export const PANE_CLAIM_TTL_MS = 60_000;
const SETTLE_DEFAULT_DETAIL = Object.freeze({
  sent: 'Injected into active pane',
  queued: 'Pane dispatch queued',
  started: 'Pane dispatch started',
  unconfirmed: 'Pane injection unconfirmed',
  failed: 'Pane injection failed',
});
const MONOTONIC_ACK_TRANSITIONS = Object.freeze({
  pane_claimed: new Set(['pending_pane', 'queued', 'started', 'sent', 'failed', 'unconfirmed']),
  queued: new Set(['started', 'sent', 'failed', 'unconfirmed']),
  started: new Set(['sent', 'failed', 'unconfirmed']),
});
const IDEMPOTENT_ACK_STATUSES = new Set(['queued', 'started', 'sent', 'failed', 'unconfirmed']);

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
      `SELECT id, event_key, delivery_id, subscription_id, scope_key, number, slot,
              route_mode, target_node_id, target_host_id, target_conversation_id,
              retry_count, created_at
       FROM dispatch_log
       WHERE ${where.join(' AND ')}`
    )
    .all(...params);

  let reclaimed = 0;
  const reclaimedRows = [];
  const updStmt = conn.prepare(
    `UPDATE dispatch_log
     SET status = ?,
         target_conversation_id = ?,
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
    const preserveConv =
      !exceeded && (row.route_mode === 'per-role' || row.route_mode === 'pool');
    const nextTargetConvId = preserveConv ? String(row.target_conversation_id || '') : '';
    const res = updStmt.run(
      nextStatus,
      nextTargetConvId,
      nextRetry,
      nextDetail,
      ts,
      Number(row.id)
    );
    if (Number(res?.changes || 0) > 0) {
      reclaimed += 1;
      reclaimedRows.push({
        ...row,
        status: nextStatus,
        target_conversation_id: nextTargetConvId,
        delivery_id: '',
        claimed_node_id: '',
        claimed_host_id: '',
        retry_count: nextRetry,
        next_retry_at: 0,
        detail: nextDetail,
        updated_at: ts,
      });
      if (exceeded) {
        releaseMatchingOccupancy(conn, row);
      }
    }
  }
  return { reclaimed, rows: reclaimedRows };
}

// ---------- Pull-only Pane Dispatch ----------
export function reclaimStalePaneDispatchClaimsWithRows(conn, nowMs = Date.now(), opts = {}) {
  const scopeKey = optionalScopeKey(opts, 'reclaimStalePaneDispatchClaims');
  const maxRetries = Math.max(1, Number(opts?.maxRetries) || 3);
  const manageTx = !conn.isTransaction;
  if (manageTx) conn.exec('BEGIN IMMEDIATE');
  try {
    const result = reclaimStalePaneDispatchClaimsInTx(conn, nowMs, { scopeKey, maxRetries });
    if (manageTx) conn.exec('COMMIT');
    return result;
  } catch (err) {
    if (manageTx) rollbackQuietly(conn, err);
    throw err;
  }
}

export function reclaimStalePaneDispatchClaims(conn, nowMs = Date.now(), opts = {}) {
  return reclaimStalePaneDispatchClaimsWithRows(conn, nowMs, opts).reclaimed;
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
    allowEmptyConversationId = false,
  } = opts || {};
  const cleanConversationId = String(conversationId || '').trim();
  const cleanPaneId =
    String(paneId || '').trim() || (cleanConversationId ? `conversation:${cleanConversationId}` : 'worker');
  const cleanNodeId = String(targetNodeId || '').trim();
  const cleanHostId = String(targetHostId || '').trim();
  if (!(opts?.scopeKey ?? opts?.scope_key) && !opts?.repo) return null;
  const scope = requireScopeParts(opts, 'claimPendingPaneDispatch');
  if (!cleanConversationId && !allowEmptyConversationId) return null;

  const effectiveRouteModes =
    !cleanConversationId && allowEmptyConversationId
      ? (Array.isArray(opts.routeModes) ? opts.routeModes : []).filter((m) =>
          ['pool', 'per-role', 'ephemeral'].includes(String(m || '').trim())
        )
      : opts.routeModes;
  if (!cleanConversationId && allowEmptyConversationId && (!Array.isArray(effectiveRouteModes) || effectiveRouteModes.length === 0)) {
    return null;
  }

  const target = buildPaneDispatchTargetWhere(
    { ...opts, routeModes: effectiveRouteModes, scopeKey: scope.scopeKey, repo: undefined },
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
    const nextTargetConvId = cleanConversationId || String(row.target_conversation_id || '');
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
        nextTargetConvId,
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
      target_conversation_id: nextTargetConvId,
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
    sessionId = '',
    allowEmptyConversationId = false,
    preserveTargetConversationId = undefined,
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
  const cleanSessionId = String(sessionId || '').trim();
  const cleanDeliveryId = String(deliveryId || '').trim();
  const cleanNodeId = String(nodeId || '').trim();
  const cleanHostId = String(hostId || '').trim();
  const explicitStatus = String(status || '').trim();
  if (!cleanEventKey) return null;
  if (!cleanConversationId && !requireDeliveryId && !allowEmptyConversationId) return null;
  if (explicitStatus && !Object.hasOwn(SETTLE_DEFAULT_DETAIL, explicitStatus)) return null;

  conn.exec('BEGIN IMMEDIATE');
  try {
    const row = conn
      .prepare(
        `SELECT * FROM dispatch_log
         WHERE event_key = ?
         LIMIT 1`
      )
      .get(cleanEventKey);
    if (!row) {
      conn.exec('COMMIT');
      return null;
    }

    const rowStatus = String(row.status || '').trim();
    const rowTargetConv = String(row.target_conversation_id || '').trim();
    const rowRouteMode = String(row.route_mode || '').trim();
    const canAcceptEmptyConvId =
      (requireDeliveryId === true || allowEmptyConversationId === true) &&
      !cleanConversationId &&
      !rowTargetConv &&
      (rowRouteMode === 'ephemeral' || explicitStatus === 'failed');
    if (cleanConversationId) {
      if (rowTargetConv !== cleanConversationId) {
        conn.exec('COMMIT');
        return null;
      }
    } else if (rowTargetConv && rowRouteMode === 'ephemeral' && cleanSessionId) {
      if (rowTargetConv !== cleanSessionId) {
        conn.exec('COMMIT');
        return null;
      }
    } else if (!canAcceptEmptyConvId) {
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
    const expectedNode =
      rowClaimedNode || (rowStatus !== 'pane_claimed' ? String(row.target_node_id || '').trim() : '');
    const expectedHost =
      rowClaimedHost || (rowStatus !== 'pane_claimed' ? String(row.target_host_id || '').trim() : '');
    if (expectedNode && cleanNodeId !== expectedNode) {
      conn.exec('COMMIT');
      return null;
    }
    if (expectedHost && cleanHostId !== expectedHost) {
      conn.exec('COMMIT');
      return null;
    }

    const limitRetries = Math.max(1, Number(maxRetries) || 3);
    const computedRetry = Number(row.retry_count || 0) + 1;
    let targetStatus;
    if (explicitStatus) {
      targetStatus = explicitStatus;
    } else if (success) {
      targetStatus = 'sent';
    } else if (rowStatus === 'pane_claimed') {
      targetStatus = computedRetry >= limitRetries ? 'failed' : 'pending_pane';
    } else {
      conn.exec('COMMIT');
      return null;
    }

    if (rowStatus === targetStatus && IDEMPOTENT_ACK_STATUSES.has(rowStatus)) {
      conn.exec('COMMIT');
      return { ...row, idempotent: true };
    }
    if (!MONOTONIC_ACK_TRANSITIONS[rowStatus]?.has(targetStatus)) {
      conn.exec('COMMIT');
      return null;
    }

    const shouldPreserveConv =
      preserveTargetConversationId !== undefined
        ? Boolean(preserveTargetConversationId)
        : rowRouteMode === 'per-role' || rowRouteMode === 'pool';

    let nextStatus;
    let nextRetry = Number(row.retry_count || 0);
    let nextConvId =
      rowRouteMode === 'ephemeral' && cleanSessionId
        ? cleanSessionId
        : String(row.target_conversation_id || '');
    let nextDeliveryId = rowDeliveryId;
    let nextClaimedNode = rowClaimedNode;
    let nextClaimedHost = rowClaimedHost;
    let nextDetail;
    let shouldReleaseOccupancy = false;
    const rawDetail = String(detail || '').trim();

    if (explicitStatus) {
      nextStatus = explicitStatus;
      nextDetail = rawDetail || SETTLE_DEFAULT_DETAIL[explicitStatus];
      if (explicitStatus === 'failed') {
        nextConvId = '';
        nextDeliveryId = '';
        nextClaimedNode = '';
        nextClaimedHost = '';
        shouldReleaseOccupancy = true;
        if (rowRouteMode === 'ephemeral' && cleanSessionId) {
          nextDetail = !rawDetail
            ? 'ephemeral_failed_after_session_created'
            : rawDetail.includes(cleanSessionId)
              ? rawDetail.split(cleanSessionId).join('[REDACTED_SESSION]')
              : rawDetail;
        }
      }
    } else if (success) {
      nextStatus = 'sent';
      nextDetail = rawDetail || SETTLE_DEFAULT_DETAIL.sent;
    } else {
      nextRetry = computedRetry;
      const exceeded = nextRetry >= limitRetries;
      nextStatus = exceeded ? 'failed' : 'pending_pane';
      nextConvId = !exceeded && shouldPreserveConv ? String(row.target_conversation_id || '') : '';
      nextDeliveryId = '';
      nextClaimedNode = '';
      nextClaimedHost = '';
      nextDetail = exceeded
        ? rawDetail || `pane_claim_max_retries_exceeded:${nextRetry}`
        : rawDetail || 'Pane injection failed';
      if (exceeded && rowRouteMode === 'ephemeral' && cleanSessionId) {
        nextDetail = !rawDetail
          ? 'ephemeral_failed_after_session_created'
          : rawDetail.includes(cleanSessionId)
            ? rawDetail.split(cleanSessionId).join('[REDACTED_SESSION]')
            : rawDetail;
      }
      shouldReleaseOccupancy = exceeded;
    }

    const updRes = conn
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
         WHERE event_key = ? AND status = ?`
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
        cleanEventKey,
        rowStatus
      );
    if (Number(updRes?.changes || 0) === 0) {
      conn.exec('COMMIT');
      return null;
    }
    if (rowStatus === 'queued' || rowStatus === 'started') {
      const inboxErr = nextStatus === 'failed' || nextStatus === 'unconfirmed' ? nextDetail : '';
      conn
        .prepare(
          `UPDATE channel_inbox SET status = ?, last_error = ?, updated_at = ?
           WHERE event_key = ? AND status IN ('queued', 'started')`
        )
        .run(nextStatus, inboxErr, Number(nowMs), cleanEventKey);
    }
    if (shouldReleaseOccupancy) {
      if (rowStatus === 'queued' || rowStatus === 'started') {
        if (rowDeliveryId) {
          conn.prepare('DELETE FROM worker_occupancy WHERE delivery_id = ?').run(rowDeliveryId);
        }
      } else {
        releaseMatchingOccupancy(conn, row);
      }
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

/**
 * Write conversation_id and delivery_id back onto active worker_occupancy after a non-failed pane ACK,
 * preserving occupancy on 'sent' while guarding against overwriting a newer slot round.
 */
export function syncOccupancyOnPaneAck(
  conn,
  settled,
  { conversationId = '', sessionId = '', deliveryId = '' } = {}
) {
  if (!conn || !settled || settled.idempotent) return 0;
  if (!['sent', 'queued', 'started', 'unconfirmed'].includes(settled.status)) return 0;
  const effectiveDeliveryId = String(deliveryId || settled.delivery_id || '').trim();
  const effectiveConvId =
    settled.route_mode === 'ephemeral' && sessionId
      ? String(sessionId).trim()
      : String(conversationId || settled.target_conversation_id || '').trim();
  const createdAt = Number(settled.created_at);
  const hasValidCreatedAt = Number.isFinite(createdAt) && createdAt > 0;
  const guardSql = hasValidCreatedAt
    ? `AND (delivery_id = ? OR (delivery_id = '' AND acquired_at <= ?))`
    : `AND delivery_id = ?`;
  const params = [
    effectiveConvId,
    effectiveDeliveryId,
    settled.subscription_id,
    settled.scope_key,
    Number(settled.number),
    settled.slot || 'default',
    effectiveDeliveryId,
    ...(hasValidCreatedAt ? [createdAt] : []),
  ];
  const res = conn
    .prepare(
      `UPDATE worker_occupancy SET conversation_id = ?, delivery_id = ?
       WHERE subscription_id = ? AND scope_key = ? AND number = ? AND slot = ? AND status = 'busy'
         ${guardSql}`
    )
    .run(...params);
  return Number(res?.changes || 0);
}
