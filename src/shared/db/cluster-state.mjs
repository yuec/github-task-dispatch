import crypto from 'node:crypto';
import {
  CLUSTER_ROLES,
  FENCED_REASONS,
  VALID_FENCED_REASONS,
  computeNextClaimEpoch,
  serializeConflictJson,
} from '../cluster/epoch-guard.mjs';
import { runImmediateWithRetry } from './migrations.mjs';

function formatClusterStateRow(row) {
  if (!row) return null;
  const controlEpoch = Number(row.control_epoch);
  return {
    id: Number(row.id),
    clusterId: row.cluster_id,
    centerNodeId: row.center_node_id,
    controlEpoch,
    clusterSalt: row.cluster_salt,
    saltEpoch: Number(row.salt_epoch),
    clusterRole: row.cluster_role || CLUSTER_ROLES.CENTER,
    maxKnownEpoch: Number(row.max_known_epoch ?? controlEpoch ?? 1),
    fencedReason: row.fenced_reason || '',
    conflictJson: row.conflict_json || '{}',
    fencedAt: row.fenced_at === null || row.fenced_at === undefined ? null : Number(row.fenced_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function formatTrustedPeerRow(row) {
  if (!row) return null;
  return {
    nodeId: row.node_id,
    pubKeyPem: row.pub_key_pem,
    pubKeyFp: row.pub_key_fp,
    displayName: row.display_name || '',
    clusterId: row.cluster_id,
    locality: row.locality,
    pairedAt: Number(row.paired_at),
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
  };
}

/**
 * Read the singleton cluster_state row (id = 1) if initialized.
 */
export function getClusterState(conn) {
  const row = conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get();
  return formatClusterStateRow(row);
}

/**
 * Idempotently initialize or retrieve the singleton cluster_state row (id = 1).
 */
export function initOrGetClusterState(conn, { clusterId = '', centerNodeId = '', nowMs = Date.now() } = {}) {
  return runImmediateWithRetry(conn, () => {
    const existing = conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get();
    if (existing) {
      return formatClusterStateRow(existing);
    }

    const cleanClusterId = String(clusterId || '').trim();
    const cleanCenterNodeId = String(centerNodeId || '').trim();
    if (!cleanClusterId || !cleanCenterNodeId) {
      throw new Error('clusterId and centerNodeId are required to initialize cluster_state');
    }

    const clusterSalt = crypto.randomBytes(32).toString('hex');
    conn
      .prepare(
        `INSERT INTO cluster_state (
           id, cluster_id, center_node_id, control_epoch, cluster_salt, salt_epoch, created_at, updated_at
         ) VALUES (1, ?, ?, 1, ?, 1, ?, ?)`
      )
      .run(cleanClusterId, cleanCenterNodeId, clusterSalt, nowMs, nowMs);

    return formatClusterStateRow(conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get());
  });
}

/**
 * Fetch a single trusted_peers record by nodeId.
 */
export function getTrustedPeer(conn, nodeId) {
  const cleanNodeId = String(nodeId || '').trim();
  if (!cleanNodeId) return null;
  const row = conn.prepare('SELECT * FROM trusted_peers WHERE node_id = ?').get(cleanNodeId);
  return formatTrustedPeerRow(row);
}

/**
 * List trusted peers, optionally including revoked peers.
 */
export function listTrustedPeers(conn, { includeRevoked = false } = {}) {
  const sql = includeRevoked
    ? 'SELECT * FROM trusted_peers ORDER BY paired_at ASC'
    : 'SELECT * FROM trusted_peers WHERE revoked_at IS NULL ORDER BY paired_at ASC';
  return conn.prepare(sql).all().map(formatTrustedPeerRow);
}

function hasTable(conn, tableName) {
  return Boolean(
    conn
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName)
  );
}

/**
 * Return true if the given nodeId exists in trusted_peers and is marked revoked.
 */
export function isTrustedPeerRevoked(conn, nodeId) {
  const cleanNodeId = String(nodeId || '').trim();
  if (!conn || !cleanNodeId || !hasTable(conn, 'trusted_peers')) return false;
  const peer = getTrustedPeer(conn, cleanNodeId);
  return Boolean(peer && peer.revokedAt !== null);
}

function releaseRevokedDispatchOccupancy(conn, row, ownerNodeId) {
  if (!hasTable(conn, 'worker_occupancy')) return 0;
  let released = 0;
  const delivId = String(row?.delivery_id || '').trim();
  if (delivId) {
    const res = conn.prepare('DELETE FROM worker_occupancy WHERE delivery_id = ?').run(delivId);
    released += Number(res?.changes || 0);
  }

  const subId = String(row?.subscription_id || '').trim();
  const scopeKey = String(row?.scope_key || '').trim();
  const num = Number(row?.number || 0);
  const slot = String(row?.slot || 'default');
  const rowCreatedAt = Number(row?.created_at || 0);
  const targetConvId = String(row?.target_conversation_id || '').trim();
  const routeMode = String(row?.route_mode || '').trim();
  const rowTargetNodeId = String(row?.target_node_id || '').trim();
  const cleanOwnerNodeId = String(ownerNodeId || '').trim();
  if (
    subId &&
    scopeKey &&
    Number.isFinite(num) &&
    num > 0 &&
    Number.isFinite(rowCreatedAt) &&
    rowCreatedAt > 0
  ) {
    const convClause = targetConvId
      ? routeMode === 'ephemeral'
        ? "(conversation_id = ? OR conversation_id = '')"
        : 'conversation_id = ?'
      : "conversation_id = ''";
    const nodeClause = rowTargetNodeId
      ? 'target_node_id = ?'
      : cleanOwnerNodeId
        ? "(target_node_id = '' OR target_node_id = ?)"
        : "target_node_id = ''";
    const nodeParams = rowTargetNodeId
      ? [rowTargetNodeId]
      : cleanOwnerNodeId
        ? [cleanOwnerNodeId]
        : [];
    const params = [
      subId,
      scopeKey,
      num,
      slot,
      rowCreatedAt,
      ...nodeParams,
      ...(targetConvId ? [targetConvId] : []),
    ];
    const res = conn
      .prepare(
        `DELETE FROM worker_occupancy
         WHERE subscription_id = ? AND scope_key = ? AND number = ? AND slot = ?
           AND delivery_id = ''
           AND acquired_at <= ?
           AND ${nodeClause}
           AND ${convClause}`
      )
      .run(...params);
    released += Number(res?.changes || 0);
  }
  return released;
}

function buildRevokedDispatchQueryParts({ nodeId = '' } = {}) {
  const cleanNodeId = String(nodeId || '').trim();
  const where = [
    'p.revoked_at IS NOT NULL',
    "d.status IN ('pending_pane', 'pane_claimed', 'queued', 'started')",
  ];
  const params = [];
  if (cleanNodeId) {
    where.push('p.node_id = ?');
    params.push(cleanNodeId);
  }
  return { whereSql: where.join(' AND '), params };
}

function reconcileRevokedPeerDispatchesInTx(
  conn,
  { nodeId = '', nowMs = Date.now() } = {}
) {
  if (!hasTable(conn, 'trusted_peers') || !hasTable(conn, 'dispatch_log')) {
    return {
      reconciledDispatchCount: 0,
      failedCount: 0,
      unconfirmedCount: 0,
      releasedOccupancyCount: 0,
    };
  }
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const { whereSql, params } = buildRevokedDispatchQueryParts({ nodeId });

  const rows = conn
    .prepare(
      `SELECT d.id, d.event_key, d.subscription_id, d.scope_key, d.number, d.slot,
              d.route_mode, d.target_node_id, d.target_conversation_id, d.delivery_id, d.status,
              d.created_at, d.updated_at, p.node_id AS owner_node_id
       FROM dispatch_log d
       JOIN trusted_peers p
         ON p.node_id = CASE WHEN d.claimed_node_id <> '' THEN d.claimed_node_id ELSE d.target_node_id END
       WHERE ${whereSql}`
    )
    .all(...params);

  const failStmt = conn.prepare(
    `UPDATE dispatch_log
       SET status = 'failed',
           detail = 'target_node_revoked',
           claimed_node_id = '',
           claimed_host_id = '',
           delivery_id = '',
           next_retry_at = 0,
           updated_at = ?
     WHERE id = ? AND status IN ('pending_pane', 'pane_claimed')`
  );
  const unconfirmStmt = conn.prepare(
    `UPDATE dispatch_log
       SET status = 'unconfirmed',
           detail = 'target_node_revoked',
           updated_at = ?
     WHERE id = ? AND status IN ('queued', 'started')`
  );
  const hasInboxTable = hasTable(conn, 'channel_inbox');
  const inboxStmt = hasInboxTable
    ? conn.prepare(
        `UPDATE channel_inbox
           SET status = 'unconfirmed',
               last_error = 'target_node_revoked',
               updated_at = ?
         WHERE event_key = ? AND status IN ('queued', 'started')`
      )
    : null;

  let failedCount = 0;
  let unconfirmedCount = 0;
  let releasedOccupancyCount = 0;

  for (const row of rows) {
    if (row.status === 'pending_pane' || row.status === 'pane_claimed') {
      const upd = failStmt.run(ts, Number(row.id));
      if (Number(upd?.changes || 0) > 0) {
        failedCount += 1;
        releasedOccupancyCount += releaseRevokedDispatchOccupancy(conn, row, row.owner_node_id);
      }
    } else if (row.status === 'queued' || row.status === 'started') {
      const upd = unconfirmStmt.run(ts, Number(row.id));
      if (Number(upd?.changes || 0) > 0) {
        unconfirmedCount += 1;
        if (inboxStmt && row.event_key) {
          inboxStmt.run(ts, String(row.event_key));
        }
      }
    }
  }

  return {
    reconciledDispatchCount: failedCount + unconfirmedCount,
    failedCount,
    unconfirmedCount,
    releasedOccupancyCount,
  };
}

/**
 * Reconcile any lingering in-flight dispatch_log rows owned by currently-revoked peers.
 * Strictly guards on `trusted_peers.revoked_at IS NOT NULL` so active and re-paired
 * (`revoked_at IS NULL`) peers are never affected, while catching both pre- and
 * post-revocation orphan rows for currently-revoked peers.
 */
export function reconcileRevokedPeerDispatches(conn, { nodeId = '', nowMs = Date.now() } = {}) {
  if (!hasTable(conn, 'trusted_peers') || !hasTable(conn, 'dispatch_log')) {
    return {
      reconciledDispatchCount: 0,
      failedCount: 0,
      unconfirmedCount: 0,
      releasedOccupancyCount: 0,
    };
  }
  const { whereSql, params } = buildRevokedDispatchQueryParts({ nodeId });
  const candidate = conn
    .prepare(
      `SELECT 1 AS hit
       FROM dispatch_log d
       JOIN trusted_peers p
         ON p.node_id = CASE WHEN d.claimed_node_id <> '' THEN d.claimed_node_id ELSE d.target_node_id END
       WHERE ${whereSql}
       LIMIT 1`
    )
    .get(...params);
  if (!candidate) {
    return {
      reconciledDispatchCount: 0,
      failedCount: 0,
      unconfirmedCount: 0,
      releasedOccupancyCount: 0,
    };
  }
  return runImmediateWithRetry(conn, () =>
    reconcileRevokedPeerDispatchesInTx(conn, {
      nodeId,
      nowMs,
    })
  );
}

/**
 * Atomically revoke an active peer, rotate cluster_salt + increment salt_epoch,
 * and reconcile any lingering dispatches/occupancy owned by the revoked peer.
 * Returns { status: 'not_found' | 'already_revoked' | 'revoked', ... }.
 */
export function revokePeerAndRotateSalt(conn, nodeId, { nowMs = Date.now() } = {}) {
  const cleanNodeId = String(nodeId || '').trim();
  if (!cleanNodeId) {
    throw new Error('nodeId is required to revoke peer');
  }

  return runImmediateWithRetry(conn, () => {
    const peer = conn.prepare('SELECT * FROM trusted_peers WHERE node_id = ?').get(cleanNodeId);
    if (!peer) {
      return { status: 'not_found' };
    }
    if (peer.revoked_at !== null && peer.revoked_at !== undefined) {
      return { status: 'already_revoked' };
    }

    conn
      .prepare('UPDATE trusted_peers SET revoked_at = ? WHERE node_id = ? AND revoked_at IS NULL')
      .run(nowMs, cleanNodeId);

    const state = conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get();
    if (!state) {
      throw new Error('cluster_state is not initialized');
    }

    const newSalt = crypto.randomBytes(32).toString('hex');
    const nextSaltEpoch = Number(state.salt_epoch || 1) + 1;
    conn
      .prepare(
        `UPDATE cluster_state
           SET cluster_salt = ?, salt_epoch = ?, updated_at = ?
         WHERE id = 1`
      )
      .run(newSalt, nextSaltEpoch, nowMs);

    const reconciled = reconcileRevokedPeerDispatchesInTx(conn, {
      nodeId: cleanNodeId,
      nowMs,
    });

    return {
      status: 'revoked',
      nodeId: cleanNodeId,
      revokedAt: nowMs,
      saltEpoch: nextSaltEpoch,
      clusterSalt: newSalt,
      reconciledDispatchCount: reconciled.reconciledDispatchCount,
      failedDispatchCount: reconciled.failedCount,
      unconfirmedDispatchCount: reconciled.unconfirmedCount,
      releasedOccupancyCount: reconciled.releasedOccupancyCount,
    };
  });
}

function normalizePositiveEpoch(val, fallback = 1) {
  const n = Number(val);
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
}

/**
 * Monotonically raise `cluster_state.max_known_epoch` inside a serialized transaction.
 */
export function recordMaxKnownEpoch(conn, { epoch, nowMs = Date.now() } = {}) {
  const candidate = Number(epoch);
  if (!Number.isSafeInteger(candidate) || candidate < 1) {
    throw new Error('epoch must be a positive integer');
  }
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return runImmediateWithRetry(conn, () => {
    const row = conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get();
    if (!row) {
      throw new Error('cluster_state is not initialized');
    }
    const curMax = Math.max(normalizePositiveEpoch(row.max_known_epoch, 1), normalizePositiveEpoch(row.control_epoch, 1));
    if (candidate > curMax) {
      conn
        .prepare('UPDATE cluster_state SET max_known_epoch = ?, updated_at = ? WHERE id = 1')
        .run(candidate, ts);
    }
    return formatClusterStateRow(conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get());
  });
}

/**
 * Atomically transition `cluster_state` into `fenced_standby` (preserving `split_brain_conflict` if already set).
 */
export function recordClusterFence(
  conn,
  { reason = FENCED_REASONS.HIGHER_EPOCH, maxKnownEpoch = undefined, conflict = {}, nowMs = Date.now() } = {}
) {
  const cleanReason = String(reason || FENCED_REASONS.HIGHER_EPOCH).trim();
  if (!cleanReason || !VALID_FENCED_REASONS.has(cleanReason)) {
    throw new Error(`Invalid fenced reason: ${cleanReason}`);
  }
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const safeConflictJson = serializeConflictJson({ ...conflict, reason: cleanReason }, ts);
  return runImmediateWithRetry(conn, () => {
    const row = conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get();
    if (!row) {
      throw new Error('cluster_state is not initialized');
    }
    const curMax = Math.max(
      normalizePositiveEpoch(row.max_known_epoch, 1),
      normalizePositiveEpoch(row.control_epoch, 1)
    );
    const nextMax = Math.max(curMax, normalizePositiveEpoch(maxKnownEpoch, 1));
    const curRole = String(row.cluster_role || CLUSTER_ROLES.CENTER);
    const curReason = String(row.fenced_reason || '');

    if (curRole === CLUSTER_ROLES.SPLIT_BRAIN_CONFLICT) {
      if (nextMax > curMax) {
        conn
          .prepare('UPDATE cluster_state SET max_known_epoch = ?, updated_at = ? WHERE id = 1')
          .run(nextMax, ts);
        return formatClusterStateRow(conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get());
      }
      return formatClusterStateRow(row);
    }

    const preserveHigherOverSame =
      curRole === CLUSTER_ROLES.FENCED_STANDBY &&
      curReason === FENCED_REASONS.HIGHER_EPOCH &&
      cleanReason === FENCED_REASONS.SAME_EPOCH_CENTER_CONFLICT;
    if (
      preserveHigherOverSame ||
      (curRole === CLUSTER_ROLES.FENCED_STANDBY && curReason === cleanReason && nextMax <= curMax)
    ) {
      if (nextMax > curMax) {
        conn
          .prepare('UPDATE cluster_state SET max_known_epoch = ?, updated_at = ? WHERE id = 1')
          .run(nextMax, ts);
        return formatClusterStateRow(conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get());
      }
      return formatClusterStateRow(row);
    }

    conn
      .prepare(
        `UPDATE cluster_state
            SET cluster_role = ?,
                fenced_reason = ?,
                max_known_epoch = ?,
                conflict_json = ?,
                fenced_at = ?,
                updated_at = ?
          WHERE id = 1`
      )
      .run(CLUSTER_ROLES.FENCED_STANDBY, cleanReason, nextMax, safeConflictJson, ts, ts);
    return formatClusterStateRow(conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get());
  });
}

/**
 * Atomically transition `cluster_state` into `split_brain_conflict` with sanitized diagnostics.
 */
export function recordSplitBrainConflict(
  conn,
  { reason = FENCED_REASONS.SPLIT_BRAIN_CONFLICT, maxKnownEpoch = undefined, conflict = {}, nowMs = Date.now() } = {}
) {
  const cleanReason = String(reason || FENCED_REASONS.SPLIT_BRAIN_CONFLICT).trim();
  if (!cleanReason || !VALID_FENCED_REASONS.has(cleanReason)) {
    throw new Error(`Invalid split-brain reason: ${cleanReason}`);
  }
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const safeConflictJson = serializeConflictJson({ ...conflict, reason: cleanReason }, ts);
  return runImmediateWithRetry(conn, () => {
    const row = conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get();
    if (!row) {
      throw new Error('cluster_state is not initialized');
    }
    const nextMax = Math.max(
      normalizePositiveEpoch(row.max_known_epoch, 1),
      normalizePositiveEpoch(row.control_epoch, 1),
      normalizePositiveEpoch(maxKnownEpoch, 1)
    );
    conn
      .prepare(
        `UPDATE cluster_state
            SET cluster_role = ?,
                fenced_reason = ?,
                max_known_epoch = ?,
                conflict_json = ?,
                fenced_at = ?,
                updated_at = ?
          WHERE id = 1`
      )
      .run(CLUSTER_ROLES.SPLIT_BRAIN_CONFLICT, cleanReason, nextMax, safeConflictJson, ts, ts);
    return formatClusterStateRow(conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get());
  });
}

/**
 * Atomically promote this node to active `center` with `control_epoch = max(...) + 1` and clear fence state.
 */
export function claimControlEpoch(
  conn,
  { centerNodeId = '', explicitMaxKnownEpoch = undefined, reason = '', nowMs = Date.now() } = {}
) {
  const cleanCenterNodeId = String(centerNodeId || '').trim();
  if (!cleanCenterNodeId) {
    throw new Error('centerNodeId is required to claim control epoch');
  }
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return runImmediateWithRetry(conn, () => {
    const row = conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get();
    if (!row) {
      throw new Error('cluster_state is not initialized');
    }
    const nextEpoch = computeNextClaimEpoch({
      controlEpoch: row.control_epoch,
      maxKnownEpoch: row.max_known_epoch,
      explicitMaxKnownEpoch,
    });
    void reason;
    conn
      .prepare(
        `UPDATE cluster_state
            SET center_node_id = ?,
                control_epoch = ?,
                max_known_epoch = ?,
                cluster_role = ?,
                fenced_reason = '',
                conflict_json = '{}',
                fenced_at = NULL,
                updated_at = ?
          WHERE id = 1`
      )
      .run(cleanCenterNodeId, nextEpoch, nextEpoch, CLUSTER_ROLES.CENTER, ts);
    return formatClusterStateRow(conn.prepare('SELECT * FROM cluster_state WHERE id = 1').get());
  });
}
