import crypto from 'node:crypto';
import { runImmediateWithRetry } from './migrations.mjs';

function formatClusterStateRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    clusterId: row.cluster_id,
    centerNodeId: row.center_node_id,
    controlEpoch: Number(row.control_epoch),
    clusterSalt: row.cluster_salt,
    saltEpoch: Number(row.salt_epoch),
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

/**
 * Atomically revoke an active peer and rotate cluster_salt + increment salt_epoch.
 * Returns { status: 'not_found' | 'already_revoked' | 'revoked', saltEpoch?, clusterSalt? }.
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

    return {
      status: 'revoked',
      nodeId: cleanNodeId,
      revokedAt: nowMs,
      saltEpoch: nextSaltEpoch,
      clusterSalt: newSalt,
    };
  });
}
