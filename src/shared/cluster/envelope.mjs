import crypto from 'node:crypto';
import { runImmediateWithRetry } from '../db/migrations.mjs';
import { decodeEd25519Signature } from './identity.mjs';

export const ENVELOPE_PROTO_VERSION = 1;
export const ENVELOPE_TIME_WINDOW_MS = 60_000;
export const NONCE_RETENTION_MS = 120_000;

function compareUtf8CodePoints(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Deterministic canonical path helper shared between client and server.
 * Rejects `#fragment`, `..` path segments, and `//`; sorts query pairs by UTF-8 code points
 * and re-encodes with `encodeURIComponent`.
 */
export function buildCanonicalPath(rawUrlOrPath) {
  const raw = String(rawUrlOrPath ?? '');
  if (!raw) {
    throw new Error('Path must be a non-empty string');
  }
  if (raw.includes('#')) {
    throw new Error(`Path must not contain #fragment: ${raw}`);
  }

  const qIdx = raw.indexOf('?');
  const pathname = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const rawQuery = qIdx >= 0 ? raw.slice(qIdx + 1) : '';

  if (!pathname.startsWith('/')) {
    throw new Error(`Canonical path must start with '/': ${raw}`);
  }
  if (pathname.includes('//')) {
    throw new Error(`Canonical path must not contain '//': ${raw}`);
  }
  if (pathname.includes('\\')) {
    throw new Error(`Canonical path must not contain '\\': ${raw}`);
  }

  const segments = pathname.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      throw new Error(`Canonical path must not contain '..' segment: ${raw}`);
    }
    let decodedSeg = seg;
    try {
      decodedSeg = decodeURIComponent(seg);
    } catch {
      throw new Error(`Malformed percent-encoding in path segment: ${seg}`);
    }
    if (decodedSeg === '..') {
      throw new Error(`Canonical path must not contain encoded '..' segment: ${raw}`);
    }
    if (decodedSeg.includes('/') || decodedSeg.includes('\\')) {
      throw new Error(`Canonical path segment must not contain encoded separator: ${raw}`);
    }
  }

  if (!rawQuery) {
    return pathname;
  }

  const pairs = [];
  for (const part of rawQuery.split('&')) {
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : '';
    pairs.push([decodeURIComponent(rawKey), decodeURIComponent(rawVal)]);
  }

  if (pairs.length === 0) {
    return pathname;
  }

  pairs.sort((a, b) => compareUtf8CodePoints(a[0], b[0]) || compareUtf8CodePoints(a[1], b[1]));
  const serialized = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return `${pathname}?${serialized}`;
}

export function hashRawBody(rawBody) {
  let buf;
  if (rawBody === undefined || rawBody === null) {
    buf = Buffer.alloc(0);
  } else if (Buffer.isBuffer(rawBody)) {
    buf = rawBody;
  } else if (typeof rawBody === 'string') {
    buf = Buffer.from(rawBody, 'utf8');
  } else {
    buf = Buffer.from(rawBody);
  }
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function buildCanonicalEnvelopeHeader({
  method,
  canonicalPath,
  senderNodeId,
  targetNodeId,
  centerNodeId,
  controlEpoch,
  tsMs,
  nonce,
  bodySha256,
}) {
  return [
    `proto: ${ENVELOPE_PROTO_VERSION}`,
    String(method || '').toUpperCase(),
    canonicalPath,
    String(senderNodeId || ''),
    String(targetNodeId || ''),
    String(centerNodeId || ''),
    String(controlEpoch ?? ''),
    String(tsMs ?? ''),
    String(nonce || ''),
    String(bodySha256 || ''),
  ].join('\n');
}

/**
 * Sign a `proto: 1` control-plane envelope with the sender's Ed25519 private key.
 */
export function signEnvelope({
  method,
  path,
  rawBody = Buffer.alloc(0),
  senderNodeId,
  targetNodeId,
  centerNodeId,
  controlEpoch,
  privKeyPem,
  tsMs = Date.now(),
  nonce = crypto.randomBytes(16).toString('hex'),
} = {}) {
  const privKey = crypto.createPrivateKey(privKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Unsupported private key type "${privKey.asymmetricKeyType}": expected ed25519`);
  }
  const canonicalPath = buildCanonicalPath(path);
  const bodySha256 = hashRawBody(rawBody);
  const header = buildCanonicalEnvelopeHeader({
    method,
    canonicalPath,
    senderNodeId,
    targetNodeId,
    centerNodeId,
    controlEpoch,
    tsMs,
    nonce,
    bodySha256,
  });
  const signature = crypto.sign(null, Buffer.from(header, 'utf8'), privKey).toString('hex');

  return {
    proto: ENVELOPE_PROTO_VERSION,
    senderNodeId,
    targetNodeId,
    centerNodeId,
    controlEpoch: Number(controlEpoch),
    tsMs: Number(tsMs),
    nonce: String(nonce),
    bodySha256,
    signature,
  };
}

function checkEnvelopeCryptoProof(peer, { envelope, method, path, rawBody = Buffer.alloc(0), nowMs = Date.now() } = {}) {
  const senderNodeId = String(envelope?.senderNodeId || '').trim();
  const tsMs = typeof envelope?.tsMs === 'number' ? envelope.tsMs : Number.NaN;
  const clockSkewMs = Number.isFinite(nowMs) && Number.isFinite(tsMs) ? nowMs - tsMs : Number.NaN;
  if (!Number.isFinite(nowMs) || !Number.isFinite(tsMs) || Math.abs(clockSkewMs) > ENVELOPE_TIME_WINDOW_MS) {
    return {
      ok: false,
      code: 'TS_OUT_OF_WINDOW',
      clockSkewMs: Number.isFinite(clockSkewMs) ? clockSkewMs : 0,
    };
  }

  const canonicalPath = buildCanonicalPath(path);
  const expectedBodyHash = hashRawBody(rawBody);
  if (String(envelope.bodySha256 || '').toLowerCase() !== expectedBodyHash) {
    return { ok: false, code: 'BODY_HASH_MISMATCH' };
  }

  const nonce = String(envelope.nonce || '').trim();
  if (!nonce) {
    return { ok: false, code: 'BAD_SIGNATURE' };
  }

  let pubKey;
  try {
    pubKey = crypto.createPublicKey(peer.pub_key_pem);
  } catch {
    return { ok: false, code: 'BAD_SIGNATURE' };
  }
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    return { ok: false, code: 'BAD_SIGNATURE' };
  }

  const sigBuf = decodeEd25519Signature(envelope.signature);
  if (sigBuf.length !== 64) {
    return { ok: false, code: 'BAD_SIGNATURE' };
  }

  const header = buildCanonicalEnvelopeHeader({
    method,
    canonicalPath,
    senderNodeId,
    targetNodeId: envelope.targetNodeId,
    centerNodeId: envelope.centerNodeId,
    controlEpoch: envelope.controlEpoch,
    tsMs,
    nonce,
    bodySha256: expectedBodyHash,
  });

  if (!crypto.verify(null, Buffer.from(header, 'utf8'), pubKey, sigBuf)) {
    return { ok: false, code: 'BAD_SIGNATURE' };
  }

  return { ok: true, senderNodeId, peer, canonicalPath, tsMs, nonce };
}

/**
 * Verify-first cryptographic check for `STALE_CONTROL_EPOCH` / `WRONG_CENTER_NODE` observations.
 * Enforces `revoked_at IS NULL`, `controlEpoch >= 1`, `tsMs` window, `bodySha256`, and Ed25519 signature,
 * and NEVER writes to `nonce_cache`.
 */
export function verifyEpochObservationEnvelope(
  conn,
  { envelope, method, path, rawBody = Buffer.alloc(0), nowMs = Date.now() } = {}
) {
  if (!envelope || typeof envelope !== 'object' || envelope.proto !== ENVELOPE_PROTO_VERSION) {
    return { ok: false, code: 'BAD_SIGNATURE' };
  }
  const senderNodeId = String(envelope.senderNodeId || '').trim();
  if (!senderNodeId) {
    return { ok: false, code: 'UNTRUSTED_PEER' };
  }
  const peer = conn.prepare('SELECT * FROM trusted_peers WHERE node_id = ?').get(senderNodeId);
  if (!peer) {
    return { ok: false, code: 'UNTRUSTED_PEER' };
  }
  if (peer.revoked_at !== null && peer.revoked_at !== undefined) {
    return { ok: false, code: 'PEER_REVOKED' };
  }
  if (
    typeof envelope.controlEpoch !== 'number' ||
    !Number.isSafeInteger(envelope.controlEpoch) ||
    envelope.controlEpoch < 1
  ) {
    return { ok: false, code: 'INVALID_CONTROL_EPOCH' };
  }
  return checkEnvelopeCryptoProof(peer, { envelope, method, path, rawBody, nowMs });
}

/**
 * Verify a `proto: 1` signed envelope using the 4-step fail-closed sequence:
 * 1) trusted_peers active check; 2) centerNodeId + controlEpoch;
 * 3) time window + bodySha256 + Ed25519 signature; 4) BEGIN IMMEDIATE nonce_cache insert + prune.
 * Never inserts into nonce_cache before signature verification succeeds.
 */
export function verifyEnvelope(
  conn,
  {
    envelope,
    method,
    path,
    rawBody = Buffer.alloc(0),
    localCenterNodeId,
    localControlEpoch,
    nowMs = Date.now(),
  } = {}
) {
  if (!envelope || typeof envelope !== 'object' || envelope.proto !== ENVELOPE_PROTO_VERSION) {
    return { ok: false, code: 'BAD_SIGNATURE' };
  }

  const senderNodeId = String(envelope.senderNodeId || '').trim();
  if (!senderNodeId) {
    return { ok: false, code: 'UNTRUSTED_PEER' };
  }

  // Step 1: trusted_peers check
  const peer = conn.prepare('SELECT * FROM trusted_peers WHERE node_id = ?').get(senderNodeId);
  if (!peer) {
    return { ok: false, code: 'UNTRUSTED_PEER' };
  }
  if (peer.revoked_at !== null && peer.revoked_at !== undefined) {
    return { ok: false, code: 'PEER_REVOKED' };
  }

  // Step 2: centerNodeId and controlEpoch exact match
  if (String(envelope.centerNodeId || '') !== String(localCenterNodeId || '')) {
    return { ok: false, code: 'WRONG_CENTER_NODE' };
  }
  if (
    typeof envelope.controlEpoch !== 'number' ||
    !Number.isFinite(envelope.controlEpoch) ||
    envelope.controlEpoch !== Number(localControlEpoch)
  ) {
    return { ok: false, code: 'STALE_CONTROL_EPOCH' };
  }

  // Step 3: time window, body hash, and Ed25519 signature
  const proof = checkEnvelopeCryptoProof(peer, { envelope, method, path, rawBody, nowMs });
  if (!proof.ok) {
    return proof;
  }
  const { canonicalPath, tsMs, nonce } = proof;

  // Step 4: BEGIN IMMEDIATE re-check revocation, prune expired nonces, and insert nonce atomically
  return runImmediateWithRetry(conn, () => {
    const freshPeer = conn.prepare('SELECT * FROM trusted_peers WHERE node_id = ?').get(senderNodeId);
    if (!freshPeer) {
      return { ok: false, code: 'UNTRUSTED_PEER' };
    }
    if (freshPeer.revoked_at !== null && freshPeer.revoked_at !== undefined) {
      return { ok: false, code: 'PEER_REVOKED' };
    }

    conn.prepare('DELETE FROM nonce_cache WHERE expires_at <= ?').run(nowMs);

    const expiresAt = Math.max(nowMs, tsMs) + NONCE_RETENTION_MS;
    const insertRes = conn
      .prepare(
        `INSERT OR IGNORE INTO nonce_cache (sender_node_id, nonce, expires_at, seen_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(senderNodeId, nonce, expiresAt, nowMs);

    if (Number(insertRes?.changes || 0) !== 1) {
      return { ok: false, code: 'NONCE_REPLAY' };
    }

    return {
      ok: true,
      senderNodeId,
      peer: freshPeer,
      canonicalPath,
    };
  });
}
