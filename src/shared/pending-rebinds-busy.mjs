import { isConversationRunStateBusy } from './agent-state.mjs';
import { normalizeConversationId } from './config.mjs';

const ACTIVE_DISPATCH_STATUSES = ['pending_pane', 'pane_claimed', 'claimed', 'queued', 'started'];
const ACTIVE_INBOX_STATUSES = ['claimed', 'queued', 'started'];
const DISPATCH_STATUS_SQL = ACTIVE_DISPATCH_STATUSES.map(() => '?').join(', ');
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

  // (2) Active dispatch_log rows (strictly scoped by subscription_id)
  if (isPool) {
    if (cleanMemberUnit && currentConvId) {
      const hit = dbConn
        .prepare(
          `SELECT 1 AS hit FROM dispatch_log
           WHERE subscription_id = ? AND status IN (${DISPATCH_STATUS_SQL})
             AND (LOWER(unit) = LOWER(?) OR (target_conversation_id <> '' AND target_conversation_id = ?)) LIMIT 1`
        )
        .get(subId, ...ACTIVE_DISPATCH_STATUSES, cleanMemberUnit, currentConvId);
      if (hit) return true;
    } else if (cleanMemberUnit) {
      const hit = dbConn
        .prepare(
          `SELECT 1 AS hit FROM dispatch_log
           WHERE subscription_id = ? AND status IN (${DISPATCH_STATUS_SQL})
             AND LOWER(unit) = LOWER(?) LIMIT 1`
        )
        .get(subId, ...ACTIVE_DISPATCH_STATUSES, cleanMemberUnit);
      if (hit) return true;
    } else if (currentConvId) {
      const hit = dbConn
        .prepare(
          `SELECT 1 AS hit FROM dispatch_log
           WHERE subscription_id = ? AND status IN (${DISPATCH_STATUS_SQL})
             AND target_conversation_id <> '' AND target_conversation_id = ? LIMIT 1`
        )
        .get(subId, ...ACTIVE_DISPATCH_STATUSES, currentConvId);
      if (hit) return true;
    }
  } else {
    const hit = dbConn
      .prepare(
        `SELECT 1 AS hit FROM dispatch_log WHERE subscription_id = ? AND status IN (${DISPATCH_STATUS_SQL}) LIMIT 1`
      )
      .get(subId, ...ACTIVE_DISPATCH_STATUSES);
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
