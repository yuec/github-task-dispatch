import { isConversationRunStateBusy } from './agent-state.mjs';
import { normalizeConversationId } from './config.mjs';
import { FOREIGN_RECEIPT_TIMEOUT_MS, RECEIPT_TIMEOUT_MS } from './host-delivery.mjs';

const OWNER_NODE_EXPR = "CASE WHEN d.claimed_node_id <> '' THEN d.claimed_node_id ELSE d.target_node_id END";
const OWNER_HOST_EXPR = "LOWER(CASE WHEN d.claimed_host_id <> '' THEN d.claimed_host_id ELSE d.target_host_id END)";
const ACTIVE_DISPATCH_FILTER_SQL = `(
  d.status IN ('pending_pane', 'pane_claimed', 'claimed')
  OR (
    d.status IN ('queued', 'started')
    AND (
      CASE
        WHEN (
          d.delivery_id LIKE 'pane-%'
          OR (${OWNER_NODE_EXPR} <> '' AND (? = '' OR ${OWNER_NODE_EXPR} <> ?))
          OR (${OWNER_HOST_EXPR} <> '' AND ((? <> '' AND ${OWNER_HOST_EXPR} <> ?) OR (? = '' AND ${OWNER_HOST_EXPR} = 'codex')))
        )
        THEN d.updated_at > ?
        ELSE d.updated_at > ?
      END
    )
  )
)`;
const NOT_REVOKED_PEER_DISPATCH_SQL = `NOT EXISTS (
  SELECT 1 FROM trusted_peers tp
  WHERE tp.revoked_at IS NOT NULL
    AND tp.node_id = CASE WHEN d.claimed_node_id <> '' THEN d.claimed_node_id ELSE d.target_node_id END
)`;
const ACTIVE_INBOX_STATUSES = ['claimed', 'queued', 'started'];
const INBOX_STATUS_SQL = ACTIVE_INBOX_STATUSES.map(() => '?').join(', ');

export function resolveConn(dbOrConn) {
  const conn = dbOrConn?.conn || dbOrConn;
  return conn && typeof conn.prepare === 'function' ? conn : null;
}

/**
 * Pure read-only predicate determining whether a binding target is currently busy
 * across worker_occupancy, scoped dispatch_log, control channel_inbox, and Center API liveness.
 */
export function isBindingTargetBusy({
  conn,
  subscription,
  member = null,
  centerNodeId = '',
  centerHostId = '',
  nowMs = Date.now(),
  livenessProbe = 'none',
  livenessAvailable = true,
  localConversations = [],
} = {}) {
  const dbConn = resolveConn(conn);
  if (!dbConn || !subscription) return false;
  const subId = String(subscription.id || '').trim();
  if (!subId) return false;

  const isPool = subscription.routeMode === 'pool';
  const cleanMemberId = isPool ? String(member?.memberId || '').trim() : '';
  const cleanMemberUnit = isPool ? String(member?.unit || '').trim() : '';
  const currentConvId = isPool
    ? normalizeConversationId(member?.conversationId)
    : normalizeConversationId(subscription.conversationId);
  const isEphemeral = isPool
    ? member?.windowMode === 'ephemeral'
    : subscription.routeMode === 'ephemeral';

  // (1) Unexpired active worker_occupancy
  if (isPool) {
    if (cleanMemberId) {
      const occHit = dbConn
        .prepare(
          `SELECT 1 AS hit FROM worker_occupancy
           WHERE subscription_id = ? AND member_id = ? AND status = 'busy' AND expires_at > ? LIMIT 1`
        )
        .get(subId, cleanMemberId, nowMs);
      if (occHit) return true;
    }
  } else {
    const occHit = dbConn
      .prepare(
        `SELECT 1 AS hit FROM worker_occupancy
         WHERE subscription_id = ? AND status = 'busy' AND expires_at > ? LIMIT 1`
      )
      .get(subId, nowMs);
    if (occHit) return true;
  }

  // (2) Active dispatch_log rows (strictly scoped by subscription_id; local queued/started expire at
  // RECEIPT_TIMEOUT_MS, while pane-*/remote/cross-host/Codex rows align with FOREIGN_RECEIPT_TIMEOUT_MS)
  const effectiveNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const cleanCenterNode = String(centerNodeId || '').trim();
  const cleanCenterHost = String(centerHostId || '').trim().toLowerCase();
  const freshForeignReceiptAfter = effectiveNowMs - FOREIGN_RECEIPT_TIMEOUT_MS;
  const freshLocalReceiptAfter = effectiveNowMs - RECEIPT_TIMEOUT_MS;
  const activeDispatchParams = [
    cleanCenterNode,
    cleanCenterNode,
    cleanCenterHost,
    cleanCenterHost,
    cleanCenterHost,
    freshForeignReceiptAfter,
    freshLocalReceiptAfter,
  ];
  if (isPool) {
    if (cleanMemberUnit && currentConvId) {
      const hit = dbConn
        .prepare(
          `SELECT 1 AS hit FROM dispatch_log d
           WHERE d.subscription_id = ? AND ${ACTIVE_DISPATCH_FILTER_SQL}
             AND ${NOT_REVOKED_PEER_DISPATCH_SQL}
             AND (LOWER(d.unit) = LOWER(?) OR (d.target_conversation_id <> '' AND d.target_conversation_id = ?)) LIMIT 1`
        )
        .get(subId, ...activeDispatchParams, cleanMemberUnit, currentConvId);
      if (hit) return true;
    } else if (cleanMemberUnit) {
      const hit = dbConn
        .prepare(
          `SELECT 1 AS hit FROM dispatch_log d
           WHERE d.subscription_id = ? AND ${ACTIVE_DISPATCH_FILTER_SQL}
             AND ${NOT_REVOKED_PEER_DISPATCH_SQL}
             AND LOWER(d.unit) = LOWER(?) LIMIT 1`
        )
        .get(subId, ...activeDispatchParams, cleanMemberUnit);
      if (hit) return true;
    } else if (currentConvId) {
      const hit = dbConn
        .prepare(
          `SELECT 1 AS hit FROM dispatch_log d
           WHERE d.subscription_id = ? AND ${ACTIVE_DISPATCH_FILTER_SQL}
             AND ${NOT_REVOKED_PEER_DISPATCH_SQL}
             AND d.target_conversation_id <> '' AND d.target_conversation_id = ? LIMIT 1`
        )
        .get(subId, ...activeDispatchParams, currentConvId);
      if (hit) return true;
    }
  } else {
    const hit = dbConn
      .prepare(
        `SELECT 1 AS hit FROM dispatch_log d
         WHERE d.subscription_id = ? AND ${ACTIVE_DISPATCH_FILTER_SQL}
           AND ${NOT_REVOKED_PEER_DISPATCH_SQL}
         LIMIT 1`
      )
      .get(subId, ...activeDispatchParams);
    if (hit) return true;
  }

  // (3) Control active channel_inbox
  if (String(subscription.role || '').trim().toLowerCase() === 'control') {
    const inboxHit = dbConn
      .prepare(
        `SELECT 1 AS hit FROM channel_inbox WHERE subscription_id = ? AND status IN (${INBOX_STATUS_SQL}) LIMIT 1`
      )
      .get(subId, ...ACTIVE_INBOX_STATUSES);
    if (inboxHit) return true;
  }

  // (4) Center-owned bound conversation API liveness
  if (!isEphemeral && currentConvId && String(livenessProbe || '').trim().toLowerCase() === 'api') {
    const cleanCenter = String(centerNodeId || '').trim();
    const rawOwner = isPool
      ? String(member?.nodeId || '').trim() || String(subscription.nodeId || '').trim()
      : String(subscription.nodeId || '').trim();
    const isCenterOwned = !rawOwner || (Boolean(cleanCenter) && rawOwner === cleanCenter);
    if (isCenterOwned) {
      if (livenessAvailable !== true) return true;
      const convList = Array.isArray(localConversations) ? localConversations : [];
      const matched = convList.find(
        (c) => normalizeConversationId(c?.id ?? c?.conversationId) === currentConvId
      );
      if (matched && isConversationRunStateBusy(matched.runState)) return true;
    }
  }

  return false;
}
