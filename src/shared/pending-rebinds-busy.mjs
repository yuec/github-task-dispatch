import { isConversationRunStateBusy } from './agent-state.mjs';
import { normalizeConversationId } from './config.mjs';
import { RECEIPT_TIMEOUT_MS } from './host-delivery.mjs';

const ACTIVE_DISPATCH_FILTER_SQL =
  "(d.status IN ('pending_pane', 'pane_claimed', 'claimed') OR (d.status IN ('queued', 'started') AND d.updated_at > ?))";
const NOT_REVOKED_PEER_DISPATCH_SQL = `NOT EXISTS (
  SELECT 1 FROM trusted_peers tp
  WHERE tp.revoked_at IS NOT NULL
    AND d.created_at <= tp.revoked_at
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

  // (2) Active dispatch_log rows (strictly scoped by subscription_id; queued/started expire at RECEIPT_TIMEOUT_MS)
  const effectiveNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const freshReceiptAfter = effectiveNowMs - RECEIPT_TIMEOUT_MS;
  if (isPool) {
    if (cleanMemberUnit && currentConvId) {
      const hit = dbConn
        .prepare(
          `SELECT 1 AS hit FROM dispatch_log d
           WHERE d.subscription_id = ? AND ${ACTIVE_DISPATCH_FILTER_SQL}
             AND ${NOT_REVOKED_PEER_DISPATCH_SQL}
             AND (LOWER(d.unit) = LOWER(?) OR (d.target_conversation_id <> '' AND d.target_conversation_id = ?)) LIMIT 1`
        )
        .get(subId, freshReceiptAfter, cleanMemberUnit, currentConvId);
      if (hit) return true;
    } else if (cleanMemberUnit) {
      const hit = dbConn
        .prepare(
          `SELECT 1 AS hit FROM dispatch_log d
           WHERE d.subscription_id = ? AND ${ACTIVE_DISPATCH_FILTER_SQL}
             AND ${NOT_REVOKED_PEER_DISPATCH_SQL}
             AND LOWER(d.unit) = LOWER(?) LIMIT 1`
        )
        .get(subId, freshReceiptAfter, cleanMemberUnit);
      if (hit) return true;
    } else if (currentConvId) {
      const hit = dbConn
        .prepare(
          `SELECT 1 AS hit FROM dispatch_log d
           WHERE d.subscription_id = ? AND ${ACTIVE_DISPATCH_FILTER_SQL}
             AND ${NOT_REVOKED_PEER_DISPATCH_SQL}
             AND d.target_conversation_id <> '' AND d.target_conversation_id = ? LIMIT 1`
        )
        .get(subId, freshReceiptAfter, currentConvId);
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
      .get(subId, freshReceiptAfter);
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
