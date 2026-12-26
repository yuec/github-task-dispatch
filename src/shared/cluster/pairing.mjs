import crypto from 'node:crypto';
import net from 'node:net';
import { formatTrustedPeerRow } from '../db/cluster-state.mjs';
import { runImmediateWithRetry } from '../db/migrations.mjs';
import { normalizeExpectedPubKeyFp, normalizeHttpsEndpointUrl } from './discovery-config.mjs';
import { computePublicKeyFingerprint, decodeEd25519Signature, deriveNodeId } from './identity.mjs';

export const DEFAULT_PAIRING_TTL_MS = 300_000;
export const DEFAULT_PAIRING_MAX_ATTEMPTS = 5;
export const PAIRING_TIME_WINDOW_MS = 60_000;
export const VALID_PAIRING_LOCALITIES = new Set(['local', 'lan', 'remote']);
export const PAIRING_CODE_PREFIX = 'gtd-pair://v1/';
export const MAX_PAIRING_CODE_BYTES = 2048;

const MAX_JSON_DEPTH = 64;
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SIMPLE_JSON_ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const BASE64URL_NO_PAD_RE = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHAR_OR_MID_DOT_RE = /[\x00-\x1f\x7f\u00b7]/;
const SENSITIVE_PAIRING_VALUE_RE =
  /(xoxb|xapp|xoxe-1|xoxp)-[0-9]{6,}|\bgh[opsur]_[A-Za-z0-9]{36,}|\bgithub_pat_[A-Za-z0-9_]{50,}|-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY(?:\s+BLOCK)?-----/i;
const ALLOWED_PAIRING_CODE_KEYS = new Set([
  'v',
  'url',
  'voucherId',
  'pairingToken',
  'pubKeyFp',
  'displayName',
]);

/**
 * Strict RFC 8259 recursive-descent JSON validator over raw UTF-8 text.
 * Rejects duplicate keys and prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 * without false-positives on JSON-like content inside string values.
 */
export function assertStrictJsonText(rawText) {
  if (typeof rawText !== 'string') {
    throw new Error('Expected JSON text string');
  }
  const n = rawText.length;
  let i = 0;

  const skipWs = () => {
    while (i < n && (rawText[i] === ' ' || rawText[i] === '\t' || rawText[i] === '\n' || rawText[i] === '\r')) i += 1;
  };
  const readString = () => {
    if (rawText[i] !== '"') throw new Error('Expected JSON string');
    i += 1;
    let out = '';
    while (i < n) {
      const ch = rawText[i];
      if (ch === '"') { i += 1; return out; }
      if (rawText.charCodeAt(i) < 0x20) throw new Error('Unescaped control character in JSON string');
      if (ch === '\\') {
        i += 1;
        if (i >= n) throw new Error('Unterminated escape in JSON string');
        const esc = rawText[i];
        i += 1;
        if (Object.prototype.hasOwnProperty.call(SIMPLE_JSON_ESCAPES, esc)) out += SIMPLE_JSON_ESCAPES[esc];
        else if (esc === 'u') {
          const hex = rawText.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error('Invalid unicode escape in JSON string');
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else throw new Error(`Invalid escape sequence \\${esc} in JSON string`);
      } else { out += ch; i += 1; }
    }
    throw new Error('Unterminated JSON string');
  };
  const readDigits = (errMsg) => {
    if (!(rawText[i] >= '0' && rawText[i] <= '9')) throw new Error(errMsg);
    while (i < n && rawText[i] >= '0' && rawText[i] <= '9') i += 1;
  };
  const readNumber = () => {
    const start = i;
    if (rawText[i] === '-') i += 1;
    if (rawText[i] === '0') i += 1;
    else if (rawText[i] >= '1' && rawText[i] <= '9') readDigits('Invalid JSON number');
    else throw new Error('Invalid JSON number');
    if (rawText[i] === '.') { i += 1; readDigits('Invalid JSON fraction'); }
    if (rawText[i] === 'e' || rawText[i] === 'E') {
      i += 1;
      if (rawText[i] === '+' || rawText[i] === '-') i += 1;
      readDigits('Invalid JSON exponent');
    }
    if (i === start) throw new Error('Invalid JSON number');
  };
  const readObject = (depth) => {
    i += 1;
    skipWs();
    if (rawText[i] === '}') { i += 1; return; }
    const seenKeys = new Set();
    while (true) {
      skipWs();
      const key = readString();
      if (FORBIDDEN_JSON_KEYS.has(key)) throw new Error(`Forbidden prototype-pollution key "${key}" in JSON`);
      if (seenKeys.has(key)) throw new Error(`Duplicate JSON key "${key}"`);
      seenKeys.add(key);
      skipWs();
      if (rawText[i] !== ':') throw new Error('Expected ":" after JSON object key');
      i += 1;
      readValue(depth + 1);
      skipWs();
      if (rawText[i] === '}') { i += 1; return; }
      if (rawText[i] !== ',') throw new Error('Expected "," or "}" in JSON object');
      i += 1;
    }
  };
  const readArray = (depth) => {
    i += 1;
    skipWs();
    if (rawText[i] === ']') { i += 1; return; }
    while (true) {
      readValue(depth + 1);
      skipWs();
      if (rawText[i] === ']') { i += 1; return; }
      if (rawText[i] !== ',') throw new Error('Expected "," or "]" in JSON array');
      i += 1;
    }
  };
  const readValue = (depth) => {
    if (depth > MAX_JSON_DEPTH) throw new Error(`JSON nesting exceeds max depth (${MAX_JSON_DEPTH})`);
    skipWs();
    if (i >= n) throw new Error('Unexpected end of JSON input');
    const ch = rawText[i];
    if (ch === '"') return void readString();
    if (ch === '{') return void readObject(depth);
    if (ch === '[') return void readArray(depth);
    for (const lit of ['true', 'false', 'null']) {
      if (rawText.startsWith(lit, i)) { i += lit.length; return; }
    }
    readNumber();
  };

  readValue(0);
  skipWs();
  if (i !== n) throw new Error('Unexpected trailing characters after JSON value');
}

export function parseStrictJson(rawText) {
  assertStrictJsonText(rawText);
  return JSON.parse(rawText);
}

function expandIpv6WildcardGroups(ip) {
  const halves = String(ip || '').split('%')[0].toLowerCase().split('::');
  if (halves.length > 2) return null;
  const parsePart = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const groups = [];
    for (let idx = 0; idx < tokens.length; idx += 1) {
      const tok = tokens[idx];
      if (tok.includes('.')) {
        if (idx !== tokens.length - 1 || !net.isIPv4(tok)) return null;
        const o = tok.split('.').map(Number);
        groups.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (!left || !right) return null;
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    return missing >= 1 ? [...left, ...new Array(missing).fill(0), ...right] : null;
  }
  return left.length === 8 ? left : null;
}

/**
 * Return `true` when `host` is an unspecified/wildcard bind address (`0.0.0.0`, `::`, `[::]`, `::0`, `0:0:0:0:0:0:0:0`, etc.).
 */
export function isWildcardHost(host) {
  if (typeof host !== 'string') return false;
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return false;
  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  const noZone = unwrapped.split('%')[0];
  if (!noZone) return false;
  if (noZone === '0.0.0.0') return true;
  if (net.isIPv6(noZone)) {
    const groups = expandIpv6WildcardGroups(noZone);
    if (!groups) return false;
    if (groups.every((g) => g === 0)) return true;
    return (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff &&
      groups[6] === 0 &&
      groups[7] === 0
    );
  }
  return false;
}

function validateTokenField(value, fieldName) {
  if (typeof value !== 'string' || !value) {
    throw new Error(`Invalid pairing code: ${fieldName} is required`);
  }
  if (value.length > 256) {
    throw new Error(`Invalid pairing code: ${fieldName} exceeds 256 characters`);
  }
  if (/\s/.test(value) || CONTROL_CHAR_OR_MID_DOT_RE.test(value)) {
    throw new Error(`Invalid pairing code: ${fieldName} contains forbidden whitespace or control characters`);
  }
  if (SENSITIVE_PAIRING_VALUE_RE.test(value)) {
    throw new Error(`Invalid pairing code: ${fieldName} contains forbidden sensitive credentials`);
  }
  return value;
}

function validatePairingDisplayName(displayName) {
  if (displayName === undefined) return '';
  if (typeof displayName !== 'string') {
    throw new Error('Invalid pairing code: displayName must be a string');
  }
  if (CONTROL_CHAR_OR_MID_DOT_RE.test(displayName)) {
    throw new Error('Invalid pairing code: displayName contains forbidden characters');
  }
  if (displayName.length > 128) {
    throw new Error('Invalid pairing code: displayName exceeds 128 characters');
  }
  if (SENSITIVE_PAIRING_VALUE_RE.test(displayName)) {
    throw new Error('Invalid pairing code: displayName contains forbidden sensitive credentials');
  }
  return displayName.trim();
}

function validatePairingCodePayload({ url, voucherId, pairingToken, pubKeyFp, displayName } = {}) {
  if (typeof url !== 'string' || !url.trim()) {
    throw new Error('Invalid pairing code: url is required');
  }
  const trimmedUrl = url.trim();
  const normalizedUrl = normalizeHttpsEndpointUrl(trimmedUrl, 'url');
  if (!normalizedUrl) {
    throw new Error('Invalid pairing code: url is required');
  }
  const afterScheme = trimmedUrl.slice('https://'.length);
  const slashIdx = afterScheme.indexOf('/');
  const rawPath = slashIdx === -1 ? '' : afterScheme.slice(slashIdx);
  if (rawPath !== '' && rawPath !== '/') {
    throw new Error('Invalid pairing code: url must not include a non-root path');
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(normalizedUrl);
  } catch {
    throw new Error('Invalid pairing code: malformed url');
  }
  if (parsedUrl.pathname !== '' && parsedUrl.pathname !== '/') {
    throw new Error('Invalid pairing code: url must not include a non-root path');
  }
  if (isWildcardHost(parsedUrl.hostname)) {
    throw new Error('Invalid pairing code: wildcard listen host is forbidden');
  }

  const cleanVoucherId = validateTokenField(voucherId, 'voucherId');
  const cleanPairingToken = validateTokenField(pairingToken, 'pairingToken');

  if (typeof pubKeyFp !== 'string' || !pubKeyFp.trim()) {
    throw new Error('Invalid pairing code: pubKeyFp is required');
  }
  const cleanPubKeyFp = normalizeExpectedPubKeyFp(pubKeyFp, 'pubKeyFp');
  if (!cleanPubKeyFp) {
    throw new Error('Invalid pairing code: pubKeyFp is required');
  }

  const cleanDisplayName = validatePairingDisplayName(displayName);
  return {
    v: 1,
    url: normalizedUrl,
    voucherId: cleanVoucherId,
    pairingToken: cleanPairingToken,
    pubKeyFp: cleanPubKeyFp,
    ...(cleanDisplayName ? { displayName: cleanDisplayName } : {}),
  };
}

/**
 * Encode a compact, self-contained single-string pairing code (`gtd-pair://v1/<base64url>`).
 * Rejects wildcard hosts, non-HTTPS URLs, non-root paths, secrets, and oversized payloads fail-closed.
 */
export function encodePairingCode({ url, voucherId, pairingToken, pubKeyFp, displayName } = {}) {
  const payload = validatePairingCodePayload({
    url,
    voucherId,
    pairingToken,
    pubKeyFp,
    ...(displayName !== undefined && displayName !== null && displayName !== '' ? { displayName } : {}),
  });
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const code = `${PAIRING_CODE_PREFIX}${encoded}`;
  if (Buffer.byteLength(code, 'utf8') > MAX_PAIRING_CODE_BYTES) {
    throw new Error(`Invalid pairing code: exceeds ${MAX_PAIRING_CODE_BYTES} UTF-8 bytes`);
  }
  return code;
}

/**
 * Decode and fail-closed validate a single-string pairing code (`gtd-pair://v1/<base64url>`).
 * Error messages never echo the raw pairing code or pairingToken.
 */
export function decodePairingCode(raw) {
  if (typeof raw !== 'string' || !raw) {
    throw new Error('Invalid pairing code: expected non-empty string');
  }
  if (CONTROL_CHAR_OR_MID_DOT_RE.test(raw) || /\s/.test(raw)) {
    throw new Error('Invalid pairing code: forbidden whitespace or control characters');
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_PAIRING_CODE_BYTES) {
    throw new Error(`Invalid pairing code: exceeds ${MAX_PAIRING_CODE_BYTES} UTF-8 bytes`);
  }
  if (!raw.startsWith(PAIRING_CODE_PREFIX)) {
    throw new Error('Invalid pairing code: expected gtd-pair://v1/ prefix');
  }
  const encoded = raw.slice(PAIRING_CODE_PREFIX.length);
  if (!encoded || !BASE64URL_NO_PAD_RE.test(encoded)) {
    throw new Error('Invalid pairing code: malformed unpadded base64url payload');
  }
  const buf = Buffer.from(encoded, 'base64url');
  if (buf.length === 0 || buf.toString('base64url') !== encoded) {
    throw new Error('Invalid pairing code: non-canonical base64url payload');
  }

  let jsonText;
  try {
    jsonText = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new Error('Invalid pairing code: invalid UTF-8 payload');
  }

  let parsed;
  try {
    parsed = parseStrictJson(jsonText);
  } catch {
    throw new Error('Invalid pairing code: malformed JSON payload');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid pairing code: payload must be a JSON object');
  }
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_PAIRING_CODE_KEYS.has(key)) {
      throw new Error('Invalid pairing code: unsupported payload field');
    }
  }
  if (parsed.v !== 1) {
    throw new Error('Invalid pairing code: unsupported version');
  }

  const normalized = validatePairingCodePayload({
    url: parsed.url,
    voucherId: parsed.voucherId,
    pairingToken: parsed.pairingToken,
    pubKeyFp: parsed.pubKeyFp,
    ...(Object.prototype.hasOwnProperty.call(parsed, 'displayName') ? { displayName: parsed.displayName } : {}),
  });
  return {
    v: 1,
    url: normalized.url,
    voucherId: normalized.voucherId,
    pairingToken: normalized.pairingToken,
    pubKeyFp: normalized.pubKeyFp,
    displayName: normalized.displayName || '',
  };
}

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
