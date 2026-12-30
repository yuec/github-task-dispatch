import crypto from 'node:crypto';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { buildCanonicalPath, verifyEnvelope, verifyEpochObservationEnvelope } from '../shared/cluster/envelope.mjs';
import { CLUSTER_ROLES, FENCED_REASONS, evaluateEpochObservation, sanitizeConflictSummary } from '../shared/cluster/epoch-guard.mjs';
import { createSelfSignedTlsCert } from '../shared/cluster/identity.mjs';
import { parseStrictJson, redeemPairingVoucher } from '../shared/cluster/pairing.mjs';
import { normalizeCenterHostId } from '../shared/cluster/target-binding.mjs';
import { ROUTE_MODES } from '../shared/config.mjs';
import { getClusterState, initOrGetClusterState, recordClusterFence, recordSplitBrainConflict } from '../shared/db/cluster-state.mjs';
import { registerActivePaneOwner } from '../shared/db/coordination.mjs';
import { listHostRuntimes, upsertHostRuntime } from '../shared/db/host-runtimes.mjs';
import { checkBodyNodeId, parseHeartbeatActivePanes } from '../shared/dispatch-routing.mjs';
import { parseScopeKey } from '../shared/scope-key.mjs';
import { registerControlClaimRoutes } from './claim-routes.mjs';
import { DEFAULT_SSE_KEEPALIVE_MS, createControlEventBus, deriveLocalityFromRemoteAddress, handleControlEventsRequest, isAllowedHostHeader, normalizeAllowedHostEntries } from './events.mjs';
import { createScopesCheckHandler } from './scopes-check.mjs';
import { registerControlChannelRoutes } from './channel-routes.mjs';
import { registerControlMutationRoutes } from './mutations.mjs';
import { createControlAutoPromoter } from './pending-rebind-routes.mjs';
import { registerControlPeerRoutes } from './peer-routes.mjs';
import { registerControlRepoRoutes } from './repo-routes.mjs';
import { setupControlSessionLiveness } from './session-liveness.mjs';
import { buildSanitizedDirectoryProjection, buildSanitizedScopeProjection, readControlConfig, sanitizeProjectionText } from './state-projection.mjs';
import { CONTROL_ENVELOPE_HEADER } from './tls-pin.mjs';

export { deriveLocalityFromRemoteAddress };

export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
export const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const ALLOWED_AUTH_MODES = new Set(['public', 'pairing', 'envelope']);
const FENCED_BLOCKED_ROUTES = new Set([
  'POST /v1/pair/accept', 'POST /v1/dispatches/claim', 'POST /v1/handshakes/identify',
  'POST /v1/handshakes/bind', 'POST /v1/roles/bind', 'POST /v1/roles/pending-rebind',
  'POST /v1/subscriptions/save', 'POST /v1/subscriptions/delete', 'POST /v1/repos/preset',
  'POST /v1/slots/release', 'POST /v1/channels/send', 'POST /v1/repos/connect',
  'POST /v1/peers/self-revoke',
]);

const PairAcceptBodySchema = z.object({
  voucherId: z.string().trim().min(1), pairingToken: z.string().trim().min(1), nodeId: z.string().trim().min(1),
  pubKeyPem: z.string().min(1), displayName: z.string().optional().default(''), locality: z.string().optional(),
  tsMs: z.number().finite(), nonce: z.string().trim().min(1), signature: z.string().min(1),
}).strict();

const EnvelopeSchema = z.object({
  proto: z.literal(1), senderNodeId: z.string().trim().min(1), targetNodeId: z.string().trim().min(1),
  centerNodeId: z.string().trim().min(1), controlEpoch: z.number().int().nonnegative(),
  tsMs: z.number().finite(), nonce: z.string().trim().min(1),
  bodySha256: z.string().regex(/^[0-9a-f]{64}$/i), signature: z.string().min(1),
});

function parseProjectedConflict(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.trim() || rawJson.trim() === '{}') return null;
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) return null;
    return sanitizeConflictSummary(parsed, Number.isFinite(Number(parsed.detectedAt)) ? Number(parsed.detectedAt) : NaN);
  } catch {
    return null;
  }
}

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
    case 'INVALID_CONTROL_EPOCH':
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

function resolveClusterStateOrInit(db, conn, identity, clusterId, onFenceChanged = null) {
  const existing = db?.getClusterState ? db.getClusterState() : getClusterState(conn);
  if (!existing) {
    if (!String(clusterId || '').trim()) {
      throw new Error('clusterId is required when cluster_state is not yet initialized');
    }
    return db?.initOrGetClusterState
      ? db.initOrGetClusterState({ clusterId, centerNodeId: identity.nodeId })
      : initOrGetClusterState(conn, { clusterId, centerNodeId: identity.nodeId });
  }
  const cleanCid = String(clusterId || '').trim();
  if (cleanCid && existing.clusterId !== cleanCid) {
    recordSplitBrainConflict(conn, {
      reason: FENCED_REASONS.CLUSTER_IDENTITY_MISMATCH,
      maxKnownEpoch: existing.maxKnownEpoch,
      conflict: {
        reason: FENCED_REASONS.CLUSTER_IDENTITY_MISMATCH, source: 'startup_cluster_id_check',
        localNodeId: identity.nodeId, localClusterId: cleanCid, remoteClusterId: existing.clusterId,
        remoteCenterNodeId: existing.centerNodeId, localEpoch: existing.controlEpoch, localPubKeyFp: identity.pubKeyFp,
      },
    });
    onFenceChanged?.({ reason: FENCED_REASONS.CLUSTER_IDENTITY_MISMATCH });
    throw new Error(`clusterId mismatch: DB has ${existing.clusterId}, got ${clusterId}`);
  }
  if (existing.centerNodeId !== identity.nodeId) {
    recordSplitBrainConflict(conn, {
      reason: FENCED_REASONS.CLUSTER_IDENTITY_MISMATCH,
      maxKnownEpoch: existing.maxKnownEpoch,
      conflict: {
        reason: FENCED_REASONS.CLUSTER_IDENTITY_MISMATCH, source: 'startup_identity_check',
        localNodeId: identity.nodeId, remoteNodeId: existing.centerNodeId, localCenterNodeId: identity.nodeId,
        remoteCenterNodeId: existing.centerNodeId, localEpoch: existing.controlEpoch, localPubKeyFp: identity.pubKeyFp,
      },
    });
    onFenceChanged?.({ reason: FENCED_REASONS.CLUSTER_IDENTITY_MISMATCH });
    throw new Error(`centerNodeId mismatch: DB has ${existing.centerNodeId}, identity is ${identity.nodeId}`);
  }
  return existing;
}

function buildRouteTable(conn, instanceBootId, routes, { db = null, events, configPath, keepaliveIntervalMs, centerHostId = '', liveness = null, centerLivenessProbe = 'none', autoPromoter = null, onRebindSettled = null }) {
  const routeTable = new Map();

  routeTable.set('GET /v1/health', {
    authMode: 'public',
    handler: async () => {
      const cs = db?.getClusterState ? db.getClusterState() : getClusterState(conn);
      return {
        status: 200,
        body: {
          ok: true,
          proto: 1,
          status: 'ok',
          instanceBootId,
          centerNodeId: cs?.centerNodeId || '',
          controlEpoch: cs ? Number(cs.controlEpoch) : 1,
          clusterRole: cs?.clusterRole || CLUSTER_ROLES.CENTER,
          fencedReason: cs?.fencedReason || '',
        },
      };
    },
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

  registerControlClaimRoutes(routeTable, { conn, events, configPath, autoPromoter });
  registerControlPeerRoutes(routeTable, { conn, db, events, configPath, autoPromoter });

  routeTable.set('GET /v1/state', {
    authMode: 'envelope',
    handler: async (ctx) => {
      let requestedScopeKey = '';
      if (ctx.query.has('scopeKey')) {
        const scopeKeys = ctx.query.getAll('scopeKey');
        if (scopeKeys.length > 1) return { status: 400, body: { ok: false, code: 'INVALID_SCOPE_KEY', error: 'Duplicate scopeKey query parameter' } };
        const parsedScope = parseScopeKey(scopeKeys[0]);
        if (!parsedScope) return { status: 400, body: { ok: false, code: 'INVALID_SCOPE_KEY', error: 'Invalid scopeKey query parameter' } };
        requestedScopeKey = parsedScope.scopeKey;
      }
      try {
        const connOrDb = db || conn;
        const livenessSnap = requestedScopeKey && liveness ? await liveness.getSnapshot() : null;
        const nowMs = Date.now();
        const rawCfg = readControlConfig(configPath);
        const directory = buildSanitizedDirectoryProjection(connOrDb, configPath, {
          scopeKey: requestedScopeKey,
          nowMs,
          rawCfg,
          senderNodeId: ctx.senderNodeId,
          centerNodeId: ctx.clusterState.centerNodeId,
        });
        const scope = requestedScopeKey
          ? buildSanitizedScopeProjection(connOrDb, configPath, requestedScopeKey, nowMs, {
              db,
              senderNodeId: ctx.senderNodeId,
              centerNodeId: ctx.clusterState.centerNodeId,
              centerHostId,
              rawCfg,
              ...(livenessSnap || {}),
            })
          : null;
        return {
          status: 200,
          body: {
            ok: true,
            proto: 1,
            clusterId: ctx.clusterState.clusterId,
            centerNodeId: ctx.clusterState.centerNodeId,
            centerHostId,
            controlEpoch: ctx.clusterState.controlEpoch,
            saltEpoch: ctx.clusterState.saltEpoch,
            clusterRole: ctx.clusterState.clusterRole || CLUSTER_ROLES.CENTER,
            maxKnownEpoch: Number(ctx.clusterState.maxKnownEpoch ?? ctx.clusterState.controlEpoch ?? 1),
            fencedReason: String(ctx.clusterState.fencedReason || ''),
            conflict: parseProjectedConflict(ctx.clusterState.conflictJson),
            fencedAt: ctx.clusterState.fencedAt ?? null,
            instanceBootId,
            controlOnline: true,
            serverTimeMs: nowMs,
            hostRuntimes: listHostRuntimes(conn, { nowMs }),
            ...directory,
            scope,
          },
        };
      } catch (err) {
        const extraPrefixes = configPath ? [configPath, path.dirname(path.resolve(configPath))] : [];
        const safeError = err?.code === 'CONFIG_READ_ERROR'
          ? String(err.message || 'Failed to read config file')
          : sanitizeProjectionText(String(err?.message || err), { extraPrefixes });
        return { status: Number(err?.status) || 500, body: { ok: false, code: err?.code || 'CONFIG_READ_ERROR', error: safeError } };
      }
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

  routeTable.set('POST /v1/scopes/check', {
    authMode: 'envelope',
    handler: createScopesCheckHandler({ configPath }),
  });

  const getLivenessSnapshot = liveness ? () => liveness.getCachedSnapshot() : null;
  const routeDeps = { conn, db, events, configPath, instanceBootId, centerHostId, getLivenessSnapshot };
  registerControlMutationRoutes(routeTable, {
    ...routeDeps, getLiveLivenessSnapshot: liveness ? () => liveness.getSnapshot() : null,
    centerLivenessProbe, autoPromoter, onRebindSettled,
  });
  registerControlChannelRoutes(routeTable, { ...routeDeps, getLivenessSnapshotFresh: liveness ? () => liveness.refresh({ force: true }) : null });
  registerControlRepoRoutes(routeTable, routeDeps);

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
  centerHostId = '',
  hostAdapter = null,
  sessionLiveness = null,
  livenessPollIntervalMs = 0,
  onRebindSettled = null,
  onFenceChanged = null,
} = {}) {
  const cleanCenterHostId = normalizeCenterHostId(centerHostId);
  const conn = db?.conn || db;
  if (!conn || typeof conn.prepare !== 'function') throw new Error('createControlServer requires a DispatchDb instance or SQLite connection');
  if (!identity?.nodeId || !identity?.pubKeyFp || !identity?.pubKeyPem || !identity?.privKeyPem) {
    throw new Error('createControlServer requires a valid Ed25519 node identity');
  }
  const effectiveMaxBodyBytes = Number(maxBodyBytes);
  if (!Number.isInteger(effectiveMaxBodyBytes) || effectiveMaxBodyBytes <= 0) throw new Error('maxBodyBytes must be a positive integer');

  const initialClusterState = resolveClusterStateOrInit(db, conn, identity, clusterId, onFenceChanged);

  const cleanHost = String(host || '127.0.0.1').trim();
  const extraIps = net.isIP(cleanHost) !== 0 && cleanHost !== '0.0.0.0' && cleanHost !== '::' ? [cleanHost] : [];
  const tlsCert = createSelfSignedTlsCert({ privKeyPem: identity.privKeyPem, pubKeyPem: identity.pubKeyPem, nodeId: identity.nodeId, extraIps });

  const instanceBootId = crypto.randomUUID();
  const readLiveClusterState = () => (db?.getClusterState ? db.getClusterState() : getClusterState(conn));
  const events = createControlEventBus({
    instanceBootId,
    controlEpoch: initialClusterState.controlEpoch,
    centerNodeId: identity.nodeId,
    maxBufferSize: maxEventsBuffer,
    onPeerRevoked,
    getClusterStateFn: readLiveClusterState,
  });
  let autoPromoter = null;
  const liveness = setupControlSessionLiveness({
    sessionLiveness, hostAdapter, configPath: String(configPath || '').trim(), db, conn,
    centerNodeId: identity.nodeId, centerHostId: cleanCenterHostId, events, livenessPollIntervalMs,
    onIdleTransition: (evt) => void autoPromoter?.promote({ scopeKeys: evt.scopeKeys }),
  });
  const dbWithKv = db && typeof db.getKv === 'function' ? db : null;
  const centerLivenessProbe = hostAdapter?.capabilities?.livenessProbe || 'none';
  autoPromoter = createControlAutoPromoter({
    db: dbWithKv, conn, events, configPath: String(configPath || '').trim(),
    centerNodeId: identity.nodeId, centerHostId: cleanCenterHostId,
    getLivenessSnapshot: () => liveness.getCachedSnapshot(),
    getLiveLivenessSnapshot: () => liveness.getSnapshot(),
    centerLivenessProbe, onRebindSettled,
  });
  const allowedHostEntries = normalizeAllowedHostEntries(allowedHosts);
  const routeTable = buildRouteTable(conn, instanceBootId, routes, {
    db: dbWithKv, events, configPath: String(configPath || '').trim(), keepaliveIntervalMs,
    centerHostId: cleanCenterHostId, liveness, centerLivenessProbe, autoPromoter, onRebindSettled,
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
            if (verified.code === 'STALE_CONTROL_EPOCH' || verified.code === 'WRONG_CENTER_NODE') {
              const obs = verifyEpochObservationEnvelope(conn, {
                envelope: parsedEnv.envelope, method, path: canonicalPath, rawBody,
              });
              if (!obs.ok) {
                return void sendError(
                  res, mapVerifyFailureToStatus(obs.code), obs.code,
                  `Envelope verification failed: ${obs.code}`,
                  obs.clockSkewMs !== undefined ? { clockSkewMs: obs.clockSkewMs } : {}
                );
              }
              const decision = evaluateEpochObservation({
                localState: liveClusterState,
                incoming: {
                  nodeId: obs.senderNodeId, senderNodeId: obs.senderNodeId, pubKeyFp: obs.peer?.pub_key_fp || '',
                  centerNodeId: parsedEnv.envelope.centerNodeId, controlEpoch: parsedEnv.envelope.controlEpoch,
                },
                localNodeId: identity.nodeId, localPubKeyFp: identity.pubKeyFp, localBootId: instanceBootId,
                verified: true, source: 'envelope',
              });
              if (decision.fence) {
                const updated = recordClusterFence(conn, {
                  reason: decision.fencedReason, maxKnownEpoch: decision.maxKnownEpoch, conflict: decision.conflict,
                });
                const stateChanged =
                  updated.clusterRole !== liveClusterState.clusterRole ||
                  updated.fencedReason !== liveClusterState.fencedReason ||
                  updated.maxKnownEpoch !== liveClusterState.maxKnownEpoch ||
                  updated.fencedAt !== liveClusterState.fencedAt;
                if (stateChanged) {
                  events.closeAllSessions(updated.clusterRole === CLUSTER_ROLES.SPLIT_BRAIN_CONFLICT ? 'SPLIT_BRAIN_CONFLICT' : 'CONTROL_FENCED');
                  onFenceChanged?.(decision);
                }
              }
            }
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

        if (liveClusterState?.clusterRole && liveClusterState.clusterRole !== CLUSTER_ROLES.CENTER && FENCED_BLOCKED_ROUTES.has(`${method} ${pathname}`)) {
          const fenceCode = liveClusterState.clusterRole === CLUSTER_ROLES.SPLIT_BRAIN_CONFLICT ? 'SPLIT_BRAIN_CONFLICT' : 'CONTROL_FENCED';
          return void sendError(res, 409, fenceCode, `Control node is ${liveClusterState.clusterRole}`, {
            clusterRole: liveClusterState.clusterRole, fencedReason: liveClusterState.fencedReason || '',
          });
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

  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => { server.removeListener('listening', onListening); reject(err); };
      const onListening = () => { server.removeListener('error', onError); resolve(); };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, cleanHost);
    });
  } catch (err) {
    liveness.stop();
    events.close();
    throw err;
  }

  const addr = server.address();
  boundPort = typeof addr === 'object' && addr ? addr.port : Number(port);
  boundHost = typeof addr === 'object' && addr && addr.address ? addr.address : cleanHost;
  const formattedHost = boundHost.includes(':') ? `[${boundHost}]` : boundHost;
  const url = `https://${formattedHost}:${boundPort}`;

  let closePromise = null;
  const close = () => {
    if (!closePromise) {
      closePromise = new Promise((resolve) => {
        liveness.stop();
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
      subscribe: events.subscribe,
      getLatestSeq: events.getLatestSeq,
      getEventsSince: events.getEventsSince,
      closePeer: events.closePeer,
      closeAllSessions: events.closeAllSessions,
    },
    close,
  };
}
