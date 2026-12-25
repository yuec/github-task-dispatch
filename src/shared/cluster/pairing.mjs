import crypto from 'node:crypto';
import { formatTrustedPeerRow } from '../db/cluster-state.mjs';
import { runImmediateWithRetry } from '../db/migrations.mjs';
import { computePublicKeyFingerprint, decodeEd25519Signature, deriveNodeId } from './identity.mjs';

export const DEFAULT_PAIRING_TTL_MS = 300_000;
export const DEFAULT_PAIRING_MAX_ATTEMPTS = 5;
export const PAIRING_TIME_WINDOW_MS = 60_000;
export const VALID_PAIRING_LOCALITIES = new Set(['local', 'lan', 'remote']);

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function sha256Bytes(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest();
}

function buildPairingProofPayload({ voucherId, centerNodeId, nodeId, pubKeyFp, tsMs, nonce }) {
  return [
    'proto: 1',
    'pairing-pop',
    String(voucherId || ''),
    String(centerNodeId || ''),
    String(nodeId || ''),
    String(pubKeyFp || ''),
    String(tsMs ?? ''),
    String(nonce || ''),
  ].join('\n');
}

/**
 * Create a single-use pairing voucher, storing only sha256(pairingToken) in SQLite.
 */
export function createPairingVoucher(
  conn,
  {
    clusterId,
    centerNodeId,
    pubKeyFp,
    ttlMs = DEFAULT_PAIRING_TTL_MS,
    maxAttempts = DEFAULT_PAIRING_MAX_ATTEMPTS,
    nowMs = Date.now(),
  } = {}
) {
  const cleanClusterId = String(clusterId || '').trim();
  const cleanCenterNodeId = String(centerNodeId || '').trim();
  const cleanPubKeyFp = String(pubKeyFp || '').trim().toLowerCase();
  if (!cleanClusterId || !cleanCenterNodeId || !/^[0-9a-f]{64}$/.test(cleanPubKeyFp)) {
    throw new Error('createPairingVoucher requires clusterId, centerNodeId, and 64-hex pubKeyFp');
  }
  if (!Number.isFinite(nowMs)) {
    throw new Error('nowMs must be a finite number');
  }
  const effectiveTtl = Number(ttlMs);
  const effectiveMaxAttempts = Number(maxAttempts);
  if (!Number.isFinite(effectiveTtl) || effectiveTtl <= 0) {
    throw new Error('ttlMs must be a positive number');
  }
  if (!Number.isInteger(effectiveMaxAttempts) || effectiveMaxAttempts <= 0) {
    throw new Error('maxAttempts must be a positive integer');
  }

  const voucherId = crypto.randomUUID();
  const pairingToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = sha256Hex(pairingToken);
  const expiresAt = nowMs + effectiveTtl;

  conn
    .prepare(
      `INSERT INTO pairing_vouchers (
         voucher_id, token_hash, cluster_id, center_node_id,
         failed_attempts, max_attempts, expires_at, consumed_at, consumed_by_node_id, created_at
       ) VALUES (?, ?, ?, ?, 0, ?, ?, NULL, NULL, ?)`
    )
    .run(voucherId, tokenHash, cleanClusterId, cleanCenterNodeId, effectiveMaxAttempts, expiresAt, nowMs);

  return {
    voucherId,
    clusterId: cleanClusterId,
    centerNodeId: cleanCenterNodeId,
    pubKeyFp: cleanPubKeyFp,
    pairingToken,
    expiresAt,
  };
}

/**
 * Sign a client's Ed25519 proof-of-possession (PoP) binding voucherId, centerNodeId, nodeId, pubKeyFp, tsMs, nonce.
 */
export function signPairingProof({ voucherId, centerNodeId, nodeId, pubKeyFp, tsMs, nonce, privKeyPem } = {}) {
  const privKey = crypto.createPrivateKey(privKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Unsupported private key type "${privKey.asymmetricKeyType}": expected ed25519`);
  }
  if (!voucherId || !centerNodeId || !nodeId || !pubKeyFp || !nonce || !Number.isFinite(Number(tsMs))) {
    throw new Error('signPairingProof requires voucherId, centerNodeId, nodeId, pubKeyFp, tsMs, and nonce');
  }
  const payload = Buffer.from(
    buildPairingProofPayload({ voucherId, centerNodeId, nodeId, pubKeyFp, tsMs, nonce }),
    'utf8'
  );
  return crypto.sign(null, payload, privKey).toString('hex');
}

/**
 * Atomically validate and redeem a one-time pairing voucher inside BEGIN IMMEDIATE.
 * Persists failed_attempts increments on wrong pairingToken and burns voucher at maxAttempts.
 * Never returns clusterSalt directly.
 */
export function redeemPairingVoucher(
  conn,
  {
    voucherId,
    pairingToken,
    nodeId,
    pubKeyPem,
    displayName = '',
    locality,
    tsMs,
    nonce,
    signature,
    nowMs = Date.now(),
  } = {}
) {
  if (!Number.isFinite(nowMs)) {
    throw new Error('nowMs must be a finite number');
  }
  const cleanLocality = String(locality || '').trim();
  if (!VALID_PAIRING_LOCALITIES.has(cleanLocality)) {
    throw new Error(`Invalid pairing locality "${cleanLocality}": expected local, lan, or remote`);
  }
  const cleanVoucherId = String(voucherId || '').trim();
  const cleanNodeId = String(nodeId || '').trim();
  const cleanNonce = String(nonce || '').trim();
  const numericTs = Number(tsMs);
  if (!cleanVoucherId || !cleanNodeId) {
    throw new Error('voucherId and nodeId are required');
  }

  let tokenMismatchError = null;
  const result = runImmediateWithRetry(conn, () => {
    const voucher = conn
      .prepare('SELECT * FROM pairing_vouchers WHERE voucher_id = ?')
      .get(cleanVoucherId);
    if (!voucher) {
      throw new Error(`Pairing voucher not found: ${cleanVoucherId}`);
    }
    if (voucher.consumed_at !== null && voucher.consumed_at !== undefined) {
      throw new Error(`Pairing voucher already consumed or burned: ${cleanVoucherId}`);
    }
    if (nowMs > Number(voucher.expires_at)) {
      throw new Error(`Pairing voucher expired: ${cleanVoucherId}`);
    }
    if (Number(voucher.failed_attempts) >= Number(voucher.max_attempts)) {
      throw new Error(`Pairing voucher burned after max failed attempts: ${cleanVoucherId}`);
    }

    const expectedHash = Buffer.from(String(voucher.token_hash || ''), 'hex');
    const presentedHash = sha256Bytes(pairingToken);
    const tokenMatches =
      expectedHash.length === 32 &&
      presentedHash.length === 32 &&
      crypto.timingSafeEqual(presentedHash, expectedHash);

    if (!tokenMatches) {
      const nextAttempts = Number(voucher.failed_attempts || 0) + 1;
      const burnedAt = nextAttempts >= Number(voucher.max_attempts) ? nowMs : null;
      conn
        .prepare(
          `UPDATE pairing_vouchers
             SET failed_attempts = ?,
                 consumed_at = COALESCE(consumed_at, ?)
           WHERE voucher_id = ?`
        )
        .run(nextAttempts, burnedAt, cleanVoucherId);
      tokenMismatchError = new Error(
        burnedAt !== null
          ? `Invalid pairingToken: voucher ${cleanVoucherId} burned after ${nextAttempts} attempts`
          : `Invalid pairingToken (attempt ${nextAttempts}/${voucher.max_attempts})`
      );
      return null;
    }

    const pubKeyObj = crypto.createPublicKey(String(pubKeyPem || ''));
    const pubKeyFp = computePublicKeyFingerprint(pubKeyObj);
    const expectedNodeId = deriveNodeId(pubKeyFp);
    if (cleanNodeId !== expectedNodeId) {
      throw new Error(`nodeId mismatch: expected ${expectedNodeId}, got ${cleanNodeId}`);
    }
    if (cleanNodeId === voucher.center_node_id) {
      throw new Error('Self-pairing is forbidden: client nodeId cannot equal centerNodeId');
    }

    const existingPeer = conn
      .prepare('SELECT node_id, revoked_at FROM trusted_peers WHERE node_id = ?')
      .get(cleanNodeId);
    if (existingPeer && (existingPeer.revoked_at === null || existingPeer.revoked_at === undefined)) {
      throw new Error(`Peer ${cleanNodeId} is already paired and active`);
    }

    if (
      !cleanNonce ||
      tsMs === null ||
      tsMs === '' ||
      typeof tsMs === 'boolean' ||
      !Number.isFinite(numericTs) ||
      Math.abs(nowMs - numericTs) > PAIRING_TIME_WINDOW_MS
    ) {
      throw new Error('Pairing proof timestamp out of 60s window or missing nonce');
    }

    const sigBuf = decodeEd25519Signature(signature);
    if (sigBuf.length !== 64) {
      throw new Error('Invalid Ed25519 pairing PoP signature length');
    }
    const proofPayload = Buffer.from(
      buildPairingProofPayload({
        voucherId: cleanVoucherId,
        centerNodeId: voucher.center_node_id,
        nodeId: cleanNodeId,
        pubKeyFp,
        tsMs: numericTs,
        nonce: cleanNonce,
      }),
      'utf8'
    );
    if (!crypto.verify(null, proofPayload, pubKeyObj, sigBuf)) {
      throw new Error('Invalid pairing PoP signature');
    }

    const clusterState = conn
      .prepare('SELECT cluster_id, center_node_id, control_epoch, salt_epoch FROM cluster_state WHERE id = 1')
      .get();
    if (!clusterState) {
      throw new Error('cluster_state is not initialized');
    }
    if (
      clusterState.cluster_id !== voucher.cluster_id ||
      clusterState.center_node_id !== voucher.center_node_id
    ) {
      throw new Error('Voucher cluster_id / center_node_id does not match local cluster_state');
    }

    const consumeRes = conn
      .prepare(
        `UPDATE pairing_vouchers
           SET consumed_at = ?, consumed_by_node_id = ?
         WHERE voucher_id = ? AND consumed_at IS NULL`
      )
      .run(nowMs, cleanNodeId, cleanVoucherId);
    if (Number(consumeRes?.changes || 0) !== 1) {
      throw new Error(`Pairing voucher concurrently consumed: ${cleanVoucherId}`);
    }

    const cleanDisplayName = String(displayName || '').trim();
    const cleanPubPem = String(pubKeyPem);
    conn
      .prepare(
        `INSERT INTO trusted_peers (
           node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(node_id) DO UPDATE SET
           pub_key_pem = excluded.pub_key_pem,
           pub_key_fp = excluded.pub_key_fp,
           display_name = excluded.display_name,
           cluster_id = excluded.cluster_id,
           locality = excluded.locality,
           paired_at = excluded.paired_at,
           revoked_at = NULL`
      )
      .run(
        cleanNodeId,
        cleanPubPem,
        pubKeyFp,
        cleanDisplayName,
        voucher.cluster_id,
        cleanLocality,
        nowMs
      );

    const peer = formatTrustedPeerRow(
      conn.prepare('SELECT * FROM trusted_peers WHERE node_id = ?').get(cleanNodeId)
    );
    return {
      peer,
      clusterId: voucher.cluster_id,
      controlEpoch: Number(clusterState.control_epoch),
      saltEpoch: Number(clusterState.salt_epoch),
    };
  });

  if (tokenMismatchError) {
    throw tokenMismatchError;
  }
  return result;
}
