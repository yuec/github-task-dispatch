import crypto from 'node:crypto';
import https from 'node:https';
import net from 'node:net';
import { z } from 'zod';
import { buildCanonicalPath, verifyEnvelope } from '../shared/cluster/envelope.mjs';
import { createSelfSignedTlsCert } from '../shared/cluster/identity.mjs';
import { redeemPairingVoucher } from '../shared/cluster/pairing.mjs';
import { ROUTE_MODES, normalizeConversationId } from '../shared/config.mjs';
import { getClusterState, initOrGetClusterState } from '../shared/db/cluster-state.mjs';
import { registerActivePaneOwner } from '../shared/db/coordination.mjs';
import { listHostRuntimes, upsertHostRuntime } from '../shared/db/host-runtimes.mjs';
import { claimPendingPaneDispatch, settlePendingPaneDispatch } from '../shared/db/pane-dispatch.mjs';
import {
  checkBodyNodeId,
  formatSanitizedClaimedDispatch,
  isValidControlHostId,
  parseHeartbeatActivePanes,
} from '../shared/dispatch-routing.mjs';
import { parseScopeKey } from '../shared/scope-key.mjs';
import {
  DEFAULT_SSE_KEEPALIVE_MS,
  buildSanitizedScopeProjection,
  createControlEventBus,
  deriveLocalityFromRemoteAddress,
  handleControlEventsRequest,
  isAllowedHostHeader,
  normalizeAllowedHostEntries,
} from './events.mjs';
import { CONTROL_ENVELOPE_HEADER } from './tls-pin.mjs';

export { deriveLocalityFromRemoteAddress };

export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
export const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const MAX_JSON_DEPTH = 64;
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_AUTH_MODES = new Set(['public', 'pairing', 'envelope']);
const ALLOWED_ACK_STATUSES = new Set(['sent', 'queued', 'started', 'unconfirmed', 'failed']);
const SIMPLE_JSON_ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

const PairAcceptBodySchema = z
  .object({
    voucherId: z.string().trim().min(1),
    pairingToken: z.string().trim().min(1),
    nodeId: z.string().trim().min(1),
    pubKeyPem: z.string().min(1),
    displayName: z.string().optional().default(''),
    locality: z.string().optional(),
    tsMs: z.number().finite(),
    nonce: z.string().trim().min(1),
    signature: z.string().min(1),
  })
  .strict();

const EnvelopeSchema = z.object({
  proto: z.literal(1),
  senderNodeId: z.string().trim().min(1),
  targetNodeId: z.string().trim().min(1),
  centerNodeId: z.string().trim().min(1),
  controlEpoch: z.number().int().nonnegative(),
  tsMs: z.number().finite(),
  nonce: z.string().trim().min(1),
  bodySha256: z.string().regex(/^[0-9a-f]{64}$/i),
  signature: z.string().min(1),
});

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, status, code, error, extraFields = {}, extraHeaders = {}) {
  sendJson(res, status, { ok: false, code, error, ...extraFields }, extraHeaders);
}

function rejectPayloadTooLarge(req, res, maxBodyBytes) {
  req.pause();
  sendError(res, 413, 'PAYLOAD_TOO_LARGE', `Payload exceeds ${maxBodyBytes} byte limit`, {}, { Connection: 'close' });
}

/**
 * Strict RFC 8259 recursive-descent JSON validator over raw UTF-8 text.
 * Rejects duplicate keys and prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 * without false-positives on JSON-like content inside string values.
 */
function assertStrictJsonText(rawText) {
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

function parseStrictJson(rawText) {
  assertStrictJsonText(rawText);
  return JSON.parse(rawText);
}

function readRawBodyStream(req, res, maxBodyBytes) {
  return new Promise((resolve) => {
    const contentLenRaw = req.headers['content-length'];
    if (contentLenRaw !== undefined) {
      const contentLen = Number(contentLenRaw);
      if (!Number.isInteger(contentLen) || contentLen < 0) {
        sendJson(res, 400, { ok: false, code: 'INVALID_CONTENT_LENGTH', error: 'Invalid Content-Length header' });
        resolve(null);
        return;
      }
      if (contentLen > maxBodyBytes) {
        rejectPayloadTooLarge(req, res, maxBodyBytes);
        resolve(null);
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let finished = false;

    req.on('data', (chunk) => {
      if (finished) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBodyBytes) {
        finished = true;
        rejectPayloadTooLarge(req, res, maxBodyBytes);
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (finished) return;
      finished = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (finished) return;
      finished = true;
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, 400, { ok: false, code: 'REQUEST_STREAM_ERROR', error: String(err?.message || err) });
      }
      resolve(null);
    });
  });
}

function parseEnvelopeHeader(rawHeader) {
  if (rawHeader === undefined || rawHeader === null) {
    return { error: { status: 401, code: 'MISSING_ENVELOPE', message: 'Missing signed proto: 1 envelope header' } };
  }
  const text = Array.isArray(rawHeader) ? String(rawHeader[0] || '').trim() : String(rawHeader).trim();
  if (!text) {
    return { error: { status: 401, code: 'MISSING_ENVELOPE', message: 'Empty signed proto: 1 envelope header' } };
  }

  let jsonText = text;
  if (!text.startsWith('{')) {
    try {
      jsonText = Buffer.from(text, 'base64url').toString('utf8');
    } catch {
      return { error: { status: 401, code: 'BAD_SIGNATURE', message: 'Malformed envelope encoding' } };
    }
  }

  let parsed;
  try {
    parsed = parseStrictJson(jsonText);
  } catch (err) {
    return { error: { status: 401, code: 'BAD_SIGNATURE', message: `Invalid envelope JSON: ${err.message}` } };
  }

  const checked = EnvelopeSchema.safeParse(parsed);
  if (!checked.success) {
    return { error: { status: 401, code: 'BAD_SIGNATURE', message: 'Envelope failed schema validation' } };
  }
  return { envelope: checked.data };
}

function mapVerifyFailureToStatus(code) {
  switch (code) {
    case 'PEER_REVOKED':
    case 'UNTRUSTED_PEER':
    case 'WRONG_CENTER_NODE':
      return 403;
    case 'NONCE_REPLAY':
    case 'STALE_CONTROL_EPOCH':
      return 409;
    case 'BODY_HASH_MISMATCH':
    case 'BAD_SIGNATURE':
    case 'TS_OUT_OF_WINDOW':
      return 401;
    default:
      return 403;
  }
}

function mapPairingErrorStatus(message) {
  if (/already consumed|burned|already paired|concurrently consumed/i.test(message)) return 409;
  if (/invalid pairingtoken|invalid pairing pop|expired|self-pairing/i.test(message)) return 403;
  return 400;
}

function resolveClusterStateOrInit(db, conn, identity, clusterId) {
  const existing = db?.getClusterState ? db.getClusterState() : getClusterState(conn);
  if (!existing) {
    if (!String(clusterId || '').trim()) {
      throw new Error('clusterId is required when cluster_state is not yet initialized');
    }
    return db?.initOrGetClusterState
      ? db.initOrGetClusterState({ clusterId, centerNodeId: identity.nodeId })
      : initOrGetClusterState(conn, { clusterId, centerNodeId: identity.nodeId });
  }
  if (clusterId && existing.clusterId !== String(clusterId).trim()) {
    throw new Error(`clusterId mismatch: DB has ${existing.clusterId}, got ${clusterId}`);
  }
  if (existing.centerNodeId !== identity.nodeId) {
    throw new Error(`centerNodeId mismatch: DB has ${existing.centerNodeId}, identity is ${identity.nodeId}`);
  }
  return existing;
}

function buildRouteTable(conn, instanceBootId, routes, { events, configPath, keepaliveIntervalMs }) {
  const routeTable = new Map();

  routeTable.set('GET /v1/health', {
    authMode: 'public',
    handler: async () => ({ status: 200, body: { ok: true, proto: 1, status: 'ok', instanceBootId } }),
  });

  routeTable.set('POST /v1/pair/accept', {
    authMode: 'pairing',
    handler: async (ctx) => {
      const parsed = PairAcceptBodySchema.safeParse(ctx.json);
      if (!parsed.success) return { status: 400, body: { ok: false, code: 'INVALID_PAIR_PAYLOAD', error: 'Invalid pairing acceptance payload' } };
      const p = parsed.data;
      try {
        const redeemed = redeemPairingVoucher(conn, {
          voucherId: p.voucherId, pairingToken: p.pairingToken, nodeId: p.nodeId, pubKeyPem: p.pubKeyPem,
          displayName: p.displayName, locality: ctx.locality, tsMs: p.tsMs, nonce: p.nonce, signature: p.signature,
        });
        return {
          status: 200,
          body: {
            ok: true,
            peer: { nodeId: redeemed.peer.nodeId, pubKeyFp: redeemed.peer.pubKeyFp, displayName: redeemed.peer.displayName, locality: redeemed.peer.locality, pairedAt: redeemed.peer.pairedAt },
            clusterId: redeemed.clusterId, controlEpoch: redeemed.controlEpoch, saltEpoch: redeemed.saltEpoch,
          },
        };
      } catch (err) {
        const message = String(err?.message || err);
        return { status: mapPairingErrorStatus(message), body: { ok: false, code: 'PAIRING_FAILED', error: message } };
      }
    },
  });

  routeTable.set('POST /v1/clients/heartbeat', {
    authMode: 'envelope',
    handler: async (ctx) => {
      const payload = ctx.json;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { status: 400, body: { ok: false, code: 'INVALID_HEARTBEAT', error: 'Heartbeat body must be a JSON object' } };
      }
      const nodeErr = checkBodyNodeId(payload, ctx.senderNodeId);
      if (nodeErr) return nodeErr;
      const parsedPanes = parseHeartbeatActivePanes(payload.activePanes);
      if (parsedPanes.error) {
        return { status: 400, body: { ok: false, code: parsedPanes.error.code, error: parsedPanes.error.message } };
      }
      try {
        const nowMs = Date.now();
        const sanitizedPayload = { ...payload };
        delete sanitizedPayload.node_id;
        delete sanitizedPayload.last_heartbeat_at;
        delete sanitizedPayload.activePanes;
        const runtime = upsertHostRuntime(
          conn,
          { ...sanitizedPayload, nodeId: ctx.senderNodeId, lastHeartbeatAt: nowMs },
          nowMs
        );
        for (const pane of parsedPanes.panes) {
          registerActivePaneOwner(conn, pane.scopeKey, pane.paneId, {
            nodeId: ctx.senderNodeId,
            hostId: runtime.hostId,
            conversationId: pane.conversationId,
            ...(pane.ttlMs !== undefined ? { ttlMs: pane.ttlMs } : {}),
            nowMs,
          });
        }
        events.publish({ type: 'host_runtime', data: runtime });
        return { status: 200, body: { ok: true, proto: 1, runtime, activePanesRegistered: parsedPanes.panes.length } };
      } catch (err) {
        return { status: 400, body: { ok: false, code: 'INVALID_HEARTBEAT', error: String(err?.message || err) } };
      }
    },
  });

  routeTable.set('POST /v1/dispatches/claim', {
    authMode: 'envelope',
    handler: async (ctx) => {
      const payload = ctx.json;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { status: 400, body: { ok: false, code: 'INVALID_CLAIM', error: 'Claim body must be a JSON object' } };
      }
      const nodeErr = checkBodyNodeId(payload, ctx.senderNodeId);
      if (nodeErr) return nodeErr;
      const parsedScope = parseScopeKey(payload.scopeKey);
      if (!parsedScope) return { status: 400, body: { ok: false, code: 'INVALID_SCOPE_KEY', error: 'Invalid scopeKey' } };
      const hostId = typeof payload.hostId === 'string' ? payload.hostId.trim() : '';
      if (!isValidControlHostId(hostId)) {
        return { status: 400, body: { ok: false, code: 'INVALID_HOST_ID', error: 'Invalid hostId' } };
      }
      const conversationId = normalizeConversationId(payload.conversationId);
      if (!conversationId) {
        return { status: 400, body: { ok: false, code: 'INVALID_CONVERSATION_ID', error: 'Invalid conversationId' } };
      }
      let routeModes;
      if (payload.routeModes !== undefined) {
        if (!Array.isArray(payload.routeModes) || payload.routeModes.some((m) => typeof m !== 'string' || !ROUTE_MODES.includes(m.trim()))) {
          return { status: 400, body: { ok: false, code: 'INVALID_ROUTE_MODES', error: 'Invalid routeModes' } };
        }
        routeModes = payload.routeModes.map((m) => m.trim());
      }
      const nowMs = Date.now();
      const paneId = typeof payload.paneId === 'string' ? payload.paneId.trim() : '';
      const row = claimPendingPaneDispatch(conn, {
        scopeKey: parsedScope.scopeKey,
        conversationId,
        paneId: paneId || `conversation:${conversationId}`,
        targetNodeId: ctx.senderNodeId,
        targetHostId: hostId,
        isControlLocal: ctx.senderNodeId === ctx.clusterState.centerNodeId,
        ...(routeModes !== undefined ? { routeModes } : {}),
        nowMs,
      });
      if (!row) {
        return { status: 200, body: { ok: true, proto: 1, dispatch: null, dispatches: [] } };
      }
      const dispatch = formatSanitizedClaimedDispatch(row, conn, configPath);
      events.publish({ type: 'dispatch_claimed', data: { eventKey: dispatch.eventKey, scopeKey: dispatch.scopeKey, claimedNodeId: ctx.senderNodeId, claimedHostId: hostId } });
      return { status: 200, body: { ok: true, proto: 1, dispatch, dispatches: [dispatch] } };
    },
  });

  routeTable.set('POST /v1/dispatches/ack', {
    authMode: 'envelope',
    handler: async (ctx) => {
      const payload = ctx.json;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { status: 400, body: { ok: false, code: 'INVALID_ACK', error: 'Ack body must be a JSON object' } };
      }
      const nodeErr = checkBodyNodeId(payload, ctx.senderNodeId);
      if (nodeErr) return nodeErr;
      const eventKey = typeof payload.eventKey === 'string' ? payload.eventKey.trim() : '';
      const deliveryId = typeof payload.deliveryId === 'string' ? payload.deliveryId.trim() : '';
      const conversationId = normalizeConversationId(payload.conversationId);
      const hostId = typeof payload.hostId === 'string' ? payload.hostId.trim() : '';
      const status = payload.status !== undefined ? String(payload.status || '').trim() : '';
      if (!eventKey || !deliveryId || !conversationId || !isValidControlHostId(hostId)) {
        return { status: 400, body: { ok: false, code: 'INVALID_ACK', error: 'eventKey, deliveryId, conversationId, and valid hostId are required' } };
      }
      if (status && !ALLOWED_ACK_STATUSES.has(status)) {
        return { status: 400, body: { ok: false, code: 'INVALID_ACK', error: `Invalid ack status "${status}"` } };
      }
      const nowMs = Date.now();
      const settled = settlePendingPaneDispatch(conn, {
        eventKey,
        deliveryId,
        requireDeliveryId: true,
        conversationId,
        nodeId: ctx.senderNodeId,
        hostId,
        status,
        success: Boolean(payload.success),
        detail: typeof payload.detail === 'string' ? payload.detail : '',
        nowMs,
      });
      if (!settled) {
        return { status: 409, body: { ok: false, code: 'ACK_REJECTED', error: 'Dispatch claim not found or mismatched deliveryId/nodeId/hostId/conversationId' } };
      }
      if (['sent', 'queued', 'started', 'unconfirmed'].includes(settled.status)) {
        const createdAt = Number(settled.created_at);
        const hasValidCreatedAt = Number.isFinite(createdAt) && createdAt > 0;
        const guardSql = hasValidCreatedAt
          ? `AND (delivery_id = ? OR (delivery_id = '' AND acquired_at <= ?))`
          : `AND delivery_id = ?`;
        const params = [
          conversationId,
          deliveryId,
          settled.subscription_id,
          settled.scope_key,
          Number(settled.number),
          settled.slot || 'default',
          deliveryId,
          ...(hasValidCreatedAt ? [createdAt] : []),
        ];
        conn
          .prepare(
            `UPDATE worker_occupancy SET conversation_id = ?, delivery_id = ?
             WHERE subscription_id = ? AND scope_key = ? AND number = ? AND slot = ? AND status = 'busy'
               ${guardSql}`
          )
          .run(...params);
      }
      events.publish({ type: 'dispatch_acked', data: { eventKey: settled.event_key, scopeKey: settled.scope_key, status: settled.status, nodeId: ctx.senderNodeId, hostId } });
      return { status: 200, body: { ok: true, proto: 1, eventKey: settled.event_key, status: settled.status, detail: settled.detail } };
    },
  });

  routeTable.set('GET /v1/state', {
    authMode: 'envelope',
    handler: async (ctx) => {
      const nowMs = Date.now();
      let scope = null;
      if (ctx.query.has('scopeKey')) {
        const scopeKeys = ctx.query.getAll('scopeKey');
        if (scopeKeys.length > 1) {
          return {
            status: 400,
            body: { ok: false, code: 'INVALID_SCOPE_KEY', error: 'Duplicate scopeKey query parameter' },
          };
        }
        const parsedScope = parseScopeKey(scopeKeys[0]);
        if (!parsedScope) {
          return {
            status: 400,
            body: { ok: false, code: 'INVALID_SCOPE_KEY', error: 'Invalid scopeKey query parameter' },
          };
        }
        try {
          scope = buildSanitizedScopeProjection(conn, configPath, parsedScope.scopeKey, nowMs);
        } catch (err) {
          return {
            status: Number(err?.status) || 500,
            body: {
              ok: false,
              code: err?.code || 'CONFIG_READ_ERROR',
              error: String(err?.message || err),
            },
          };
        }
      }
      return {
        status: 200,
        body: {
          ok: true,
          proto: 1,
          centerNodeId: ctx.clusterState.centerNodeId,
          controlEpoch: ctx.clusterState.controlEpoch,
          saltEpoch: ctx.clusterState.saltEpoch,
          instanceBootId,
          controlOnline: true,
          serverTimeMs: nowMs,
          hostRuntimes: listHostRuntimes(conn, { nowMs }),
          scope,
        },
      };
    },
  });

  routeTable.set('GET /v1/events', {
    authMode: 'envelope',
    handler: (ctx) => handleControlEventsRequest(ctx, events, { keepaliveIntervalMs, sendJson, sendError }),
  });

  routeTable.set('GET /v1/cluster/salt', {
    authMode: 'envelope',
    handler: async (ctx) => ({
      status: 200,
      body: { ok: true, clusterId: ctx.clusterState.clusterId, saltEpoch: ctx.clusterState.saltEpoch, clusterSalt: ctx.clusterState.clusterSalt },
    }),
  });

  const extraEntries = routes instanceof Map ? [...routes.entries()] : Object.entries(routes || {});
  for (const [rawKey, entry] of extraEntries) {
    const cleanKey = String(rawKey || '').trim();
    const spaceIdx = cleanKey.indexOf(' ');
    if (spaceIdx <= 0) throw new Error(`Invalid route key "${cleanKey}": expected "<METHOD> <pathname>"`);
    const normKey = `${cleanKey.slice(0, spaceIdx).toUpperCase()} ${cleanKey.slice(spaceIdx + 1).trim()}`;
    if (routeTable.has(normKey)) throw new Error(`Cannot override built-in control route "${normKey}"`);
    const handler = typeof entry === 'function' ? entry : entry?.handler;
    if (typeof handler !== 'function') throw new Error(`Route "${normKey}" requires a handler function`);
    let authMode = 'envelope';
    if (entry && typeof entry === 'object' && entry.authMode !== undefined) {
      if (typeof entry.authMode !== 'string' || !ALLOWED_AUTH_MODES.has(entry.authMode)) {
        throw new Error(`Invalid authMode "${String(entry.authMode)}" for route "${normKey}"`);
      }
      authMode = entry.authMode;
    }
    routeTable.set(normKey, { authMode, handler });
  }

  return routeTable;
}

/**
 * Create and start the unified Control Plane `proto: 1` HTTPS Server.
 * Uses only Node 22 built-in `node:https`, `node:crypto`, `node:net`, and `zod`.
 */
export async function createControlServer({
  db,
  identity,
  clusterId = '',
  host = '127.0.0.1',
  port = 0,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  routes = new Map(),
  configPath = '',
  allowedHosts = [],
  maxEventsBuffer,
  keepaliveIntervalMs = DEFAULT_SSE_KEEPALIVE_MS,
  onPeerRevoked = null,
} = {}) {
  const conn = db?.conn || db;
  if (!conn || typeof conn.prepare !== 'function') throw new Error('createControlServer requires a DispatchDb instance or SQLite connection');
  if (!identity?.nodeId || !identity?.pubKeyFp || !identity?.pubKeyPem || !identity?.privKeyPem) {
    throw new Error('createControlServer requires a valid Ed25519 node identity');
  }
  const effectiveMaxBodyBytes = Number(maxBodyBytes);
  if (!Number.isInteger(effectiveMaxBodyBytes) || effectiveMaxBodyBytes <= 0) throw new Error('maxBodyBytes must be a positive integer');

  const initialClusterState = resolveClusterStateOrInit(db, conn, identity, clusterId);

  const cleanHost = String(host || '127.0.0.1').trim();
  const extraIps = net.isIP(cleanHost) !== 0 && cleanHost !== '0.0.0.0' && cleanHost !== '::' ? [cleanHost] : [];
  const tlsCert = createSelfSignedTlsCert({ privKeyPem: identity.privKeyPem, pubKeyPem: identity.pubKeyPem, nodeId: identity.nodeId, extraIps });

  const instanceBootId = crypto.randomUUID();
  const events = createControlEventBus({
    instanceBootId,
    controlEpoch: initialClusterState.controlEpoch,
    maxBufferSize: maxEventsBuffer,
    onPeerRevoked,
  });
  const allowedHostEntries = normalizeAllowedHostEntries(allowedHosts);
  const routeTable = buildRouteTable(conn, instanceBootId, routes, {
    events,
    configPath: String(configPath || '').trim(),
    keepaliveIntervalMs,
  });

  let boundPort = 0;
  let boundHost = cleanHost;

  const server = https.createServer(
    { key: identity.privKeyPem, cert: tlsCert.certPem, minVersion: 'TLSv1.2', handshakeTimeout: DEFAULT_HEADERS_TIMEOUT_MS },
    async (req, res) => {
      try {
        if (!isAllowedHostHeader(req.headers.host, { boundHost, boundPort, localAddress: req.socket?.localAddress, allowedHostEntries })) {
          return void sendError(res, 403, 'HOST_REJECTED', 'Rejected Host header');
        }

        const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
        if (Object.prototype.hasOwnProperty.call(req.headers, 'origin') || secFetchSite === 'cross-site') {
          return void sendError(res, 403, 'ORIGIN_REJECTED', 'Cross-origin requests are forbidden');
        }

        let canonicalPath;
        try {
          canonicalPath = buildCanonicalPath(req.url || '/');
        } catch (err) {
          return void sendError(res, 400, 'INVALID_PATH', String(err?.message || err));
        }

        const qIdx = canonicalPath.indexOf('?');
        const pathname = qIdx >= 0 ? canonicalPath.slice(0, qIdx) : canonicalPath;
        const query = new URLSearchParams(qIdx >= 0 ? canonicalPath.slice(qIdx + 1) : '');
        const method = String(req.method || 'GET').toUpperCase();
        const route = routeTable.get(`${method} ${pathname}`);
        if (!route) return void sendError(res, 404, 'NOT_FOUND', `Unknown route ${method} ${pathname}`);

        if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
          const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
          if (contentType !== 'application/json') return void sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
        }

        const rawBody = await readRawBodyStream(req, res, effectiveMaxBodyBytes);
        if (rawBody === null) return;

        let json = null;
        if (method === 'POST' || method === 'PUT' || method === 'PATCH' || rawBody.length > 0) {
          if (rawBody.length === 0) return void sendError(res, 400, 'INVALID_JSON', 'Request body must be valid JSON');
          try {
            json = parseStrictJson(rawBody.toString('utf8'));
          } catch (err) {
            return void sendError(res, 400, 'INVALID_JSON', String(err?.message || err));
          }
        }

        const liveClusterState = db?.getClusterState ? db.getClusterState() : getClusterState(conn);
        let authInfo = null;
        if (route.authMode === 'envelope') {
          if (!liveClusterState) return void sendError(res, 503, 'CLUSTER_UNINITIALIZED', 'cluster_state is not initialized');
          const parsedEnv = parseEnvelopeHeader(req.headers[CONTROL_ENVELOPE_HEADER]);
          if (parsedEnv.error) return void sendError(res, parsedEnv.error.status, parsedEnv.error.code, parsedEnv.error.message);
          if (parsedEnv.envelope.targetNodeId !== identity.nodeId) {
            return void sendError(res, 403, 'WRONG_TARGET_NODE', 'Envelope targetNodeId does not match local control node');
          }
          const verified = verifyEnvelope(conn, {
            envelope: parsedEnv.envelope, method, path: canonicalPath, rawBody,
            localCenterNodeId: liveClusterState.centerNodeId, localControlEpoch: liveClusterState.controlEpoch,
          });
          if (!verified.ok) {
            return void sendError(
              res, mapVerifyFailureToStatus(verified.code), verified.code,
              `Envelope verification failed: ${verified.code}`,
              verified.clockSkewMs !== undefined ? { clockSkewMs: verified.clockSkewMs } : {}
            );
          }
          authInfo = { envelope: parsedEnv.envelope, senderNodeId: verified.senderNodeId, peer: verified.peer };
        } else if (route.authMode !== 'public' && route.authMode !== 'pairing') {
          return void sendError(res, 500, 'INTERNAL_ERROR', 'Unsupported route authMode');
        }

        const locality = deriveLocalityFromRemoteAddress(req.socket?.remoteAddress);
        const result = await route.handler({
          req, res, method, pathname, canonicalPath, query, rawBody, json, locality,
          senderNodeId: authInfo?.senderNodeId || '', peer: authInfo?.peer || null, envelope: authInfo?.envelope || null,
          clusterState: liveClusterState, db, conn, identity, instanceBootId,
        });
        if (result?.handled) return;

        const status = Number(result?.status) || 200;
        const body = result && Object.prototype.hasOwnProperty.call(result, 'body') ? result.body : result;
        sendJson(res, status, body, result?.headers || {});
      } catch (err) {
        if (!res.writableEnded && !res.destroyed) {
          sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR', error: String(err?.message || err) });
        }
      }
    }
  );

  server.headersTimeout = DEFAULT_HEADERS_TIMEOUT_MS;
  server.requestTimeout = DEFAULT_REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = DEFAULT_KEEP_ALIVE_TIMEOUT_MS;

  await new Promise((resolve, reject) => {
    const onError = (err) => { server.removeListener('listening', onListening); reject(err); };
    const onListening = () => { server.removeListener('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, cleanHost);
  });

  const addr = server.address();
  boundPort = typeof addr === 'object' && addr ? addr.port : Number(port);
  boundHost = typeof addr === 'object' && addr && addr.address ? addr.address : cleanHost;
  const formattedHost = boundHost.includes(':') ? `[${boundHost}]` : boundHost;
  const url = `https://${formattedHost}:${boundPort}`;

  let closePromise = null;
  const close = () => {
    if (!closePromise) {
      closePromise = new Promise((resolve) => {
        events.close();
        if (!server.listening) { resolve(); return; }
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
    return closePromise;
  };

  return {
    url, host: boundHost, port: boundPort, instanceBootId, pubKeyFp: identity.pubKeyFp,
    events: {
      publish: events.publish,
      getLatestSeq: events.getLatestSeq,
      getEventsSince: events.getEventsSince,
      closePeer: events.closePeer,
    },
    close,
  };
}
