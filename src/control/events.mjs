import crypto from 'node:crypto';
import fs from 'node:fs';
import { listRepoItems } from '../shared/db/layer1-repos.mjs';
import { listActiveOccupancy } from '../shared/db/layer2-subscriptions.mjs';
import { parseScopeKey, resolveScopeComponents } from '../shared/scope-key.mjs';

export const DEFAULT_EVENTS_BUFFER_SIZE = 256;
export const DEFAULT_SSE_KEEPALIVE_MS = 20_000;
export const DEFAULT_EVENT_POLL_TIMEOUT_MS = 20_000;
export const MAX_EVENT_POLL_TIMEOUT_MS = 25_000;

/**
 * Clamp long-poll wait timeout to `[0, MAX_EVENT_POLL_TIMEOUT_MS]`, defaulting to `20_000ms`.
 */
export function resolveEventPollTimeoutMs(rawTimeout) {
  if (rawTimeout === undefined || rawTimeout === null || rawTimeout === '') {
    return DEFAULT_EVENT_POLL_TIMEOUT_MS;
  }
  const num = Number(rawTimeout);
  if (!Number.isFinite(num)) {
    return DEFAULT_EVENT_POLL_TIMEOUT_MS;
  }
  return Math.max(0, Math.min(MAX_EVENT_POLL_TIMEOUT_MS, Math.floor(num)));
}

/**
 * Create an in-memory bounded ring-buffer event bus with monotonic `seq`,
 * `instanceBootId` resync detection, and per-peer stream/poll session tracking.
 */
export function createControlEventBus({
  instanceBootId = crypto.randomUUID(),
  controlEpoch = 1,
  maxBufferSize = DEFAULT_EVENTS_BUFFER_SIZE,
  onPeerRevoked = null,
} = {}) {
  const effectiveMax = Number.isInteger(Number(maxBufferSize)) && Number(maxBufferSize) > 0
    ? Number(maxBufferSize)
    : DEFAULT_EVENTS_BUFFER_SIZE;
  const bootId = String(instanceBootId || crypto.randomUUID());
  let latestSeq = 0;
  const buffer = [];
  const listeners = new Set();
  const peerSessions = new Map();

  function publish(eventOrType, maybeData = undefined) {
    let type = 'message';
    let data = {};
    if (typeof eventOrType === 'string') {
      type = eventOrType.trim() || 'message';
      data = maybeData && typeof maybeData === 'object' ? maybeData : { value: maybeData };
    } else if (eventOrType && typeof eventOrType === 'object') {
      type = String(eventOrType.type || 'message').trim() || 'message';
      if (Object.prototype.hasOwnProperty.call(eventOrType, 'data')) {
        data = eventOrType.data ?? {};
      } else {
        const rest = { ...eventOrType };
        delete rest.type;
        data = rest;
      }
    }

    latestSeq += 1;
    const evt = { seq: latestSeq, type, tsMs: Date.now(), data };
    buffer.push(evt);
    while (buffer.length > effectiveMax) {
      buffer.shift();
    }
    for (const listener of [...listeners]) {
      listener(evt);
    }
    return evt;
  }

  function getEventsSince({ bootId: clientBootId, sinceSeq = 0 } = {}) {
    if (
      clientBootId !== undefined &&
      clientBootId !== null &&
      String(clientBootId) !== '' &&
      String(clientBootId) !== bootId
    ) {
      return { resync: true, reason: 'boot_id_mismatch', latestSeq, instanceBootId: bootId, events: [] };
    }
    const seqNum = Number(sinceSeq);
    if (!Number.isInteger(seqNum) || seqNum < 0) {
      return { resync: true, reason: 'invalid_since_seq', latestSeq, instanceBootId: bootId, events: [] };
    }
    if (seqNum > latestSeq) {
      return { resync: true, reason: 'since_seq_ahead', latestSeq, instanceBootId: bootId, events: [] };
    }
    if (buffer.length > 0) {
      const oldestSeq = buffer[0].seq;
      if (seqNum < oldestSeq - 1) {
        return { resync: true, reason: 'buffer_overflow', latestSeq, instanceBootId: bootId, events: [] };
      }
    }
    const events = buffer.filter((evt) => evt.seq > seqNum);
    return { resync: false, reason: '', latestSeq, instanceBootId: bootId, events };
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function registerPeerSession(nodeId, closeFn) {
    const cleanNodeId = String(nodeId || '').trim();
    if (!cleanNodeId) return () => {};
    let set = peerSessions.get(cleanNodeId);
    if (!set) {
      set = new Set();
      peerSessions.set(cleanNodeId, set);
    }
    set.add(closeFn);
    return () => {
      const current = peerSessions.get(cleanNodeId);
      if (!current) return;
      current.delete(closeFn);
      if (current.size === 0) peerSessions.delete(cleanNodeId);
    };
  }

  function closePeer(nodeId, code = 'PEER_REVOKED') {
    const cleanNodeId = String(nodeId || '').trim();
    const sessions = peerSessions.get(cleanNodeId);
    if (sessions) {
      for (const closeFn of [...sessions]) {
        closeFn(code);
      }
      peerSessions.delete(cleanNodeId);
    }
    if (typeof onPeerRevoked === 'function') {
      onPeerRevoked(cleanNodeId, code);
    }
  }

  function close() {
    for (const sessions of [...peerSessions.values()]) {
      for (const closeFn of [...sessions]) {
        closeFn('SERVER_CLOSING');
      }
    }
    peerSessions.clear();
    listeners.clear();
  }

  return {
    instanceBootId: bootId,
    controlEpoch: Number(controlEpoch) || 1,
    maxBufferSize: effectiveMax,
    publish,
    getLatestSeq: () => latestSeq,
    getEventsSince,
    subscribe,
    registerPeerSession,
    closePeer,
    close,
  };
}

function checkPeerStillActive(conn, senderNodeId, expectedControlEpoch) {
  const peer = conn.prepare('SELECT revoked_at FROM trusted_peers WHERE node_id = ?').get(senderNodeId);
  if (!peer || (peer.revoked_at !== null && peer.revoked_at !== undefined)) {
    return { ok: false, code: 'PEER_REVOKED', error: 'Peer has been revoked' };
  }
  const cs = conn.prepare('SELECT control_epoch, salt_epoch FROM cluster_state WHERE id = 1').get();
  if (!cs || Number(cs.control_epoch) !== Number(expectedControlEpoch)) {
    return { ok: false, code: 'STALE_CONTROL_EPOCH', error: 'Control epoch changed' };
  }
  return { ok: true, saltEpoch: Number(cs.salt_epoch) };
}

function writeSseEvent(res, evt) {
  const payload =
    evt.data && typeof evt.data === 'object' && !Array.isArray(evt.data)
      ? { seq: evt.seq, type: evt.type, tsMs: evt.tsMs, ...evt.data }
      : { seq: evt.seq, type: evt.type, tsMs: evt.tsMs, data: evt.data };
  res.write(`id: ${evt.seq}\nevent: ${evt.type}\ndata: ${JSON.stringify(payload)}\n\n`);
}

/**
 * Handle `GET /v1/events` (`mode=sse` or `mode=poll`), including ring-buffer `resync`,
 * SSE keepalive comments, long-poll wakeup/timeout, and cross-process peer revocation checks.
 */
export async function handleControlEventsRequest(
  ctx,
  bus,
  { keepaliveIntervalMs = DEFAULT_SSE_KEEPALIVE_MS, sendJson, sendError }
) {
  const { req, res, query, conn, senderNodeId, clusterState } = ctx;
  const mode = String(query.get('mode') || 'sse').trim().toLowerCase();
  if (mode !== 'sse' && mode !== 'poll') {
    sendError(res, 400, 'INVALID_MODE', `Unsupported events mode "${mode}"`);
    return { handled: true };
  }

  const rawSince = query.get('sinceSeq');
  const sinceSeq = rawSince === null || rawSince === '' ? 0 : Number(rawSince);
  if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
    sendError(res, 400, 'INVALID_SINCE_SEQ', 'sinceSeq must be a non-negative integer');
    return { handled: true };
  }

  const bootId = query.has('bootId') ? query.get('bootId') : undefined;
  const initial = bus.getEventsSince({ bootId, sinceSeq });
  const expectedEpoch = Number(clusterState.controlEpoch);

  if (mode === 'poll') {
    if (initial.resync) {
      sendJson(res, 200, {
        ok: true,
        proto: 1,
        resync: true,
        reason: initial.reason,
        latestSeq: initial.latestSeq,
        instanceBootId: initial.instanceBootId,
        events: [],
      });
      return { handled: true };
    }

    if (initial.events.length > 0) {
      const active = checkPeerStillActive(conn, senderNodeId, expectedEpoch);
      if (!active.ok) {
        sendError(res, 403, active.code, active.error);
        return { handled: true };
      }
      sendJson(res, 200, {
        ok: true,
        proto: 1,
        resync: false,
        latestSeq: initial.latestSeq,
        instanceBootId: initial.instanceBootId,
        events: initial.events,
      });
      return { handled: true };
    }

    const timeoutMs = resolveEventPollTimeoutMs(query.get('timeoutMs'));
    if (timeoutMs === 0) {
      const active = checkPeerStillActive(conn, senderNodeId, expectedEpoch);
      if (!active.ok) {
        sendError(res, 403, active.code, active.error);
        return { handled: true };
      }
      sendJson(res, 200, {
        ok: true,
        proto: 1,
        resync: false,
        latestSeq: initial.latestSeq,
        instanceBootId: initial.instanceBootId,
        events: [],
      });
      return { handled: true };
    }

    await new Promise((resolve) => {
      let finished = false;
      let timer = null;
      let unsub = null;
      let unregister = null;

      const cleanup = () => {
        if (finished) return false;
        finished = true;
        if (timer) clearTimeout(timer);
        unsub?.();
        unregister?.();
        req.removeListener('close', onReqClose);
        res.removeListener('close', onReqClose);
        return true;
      };

      const finishWithAuthCheck = (isTimeout) => {
        if (!cleanup()) return;
        const active = checkPeerStillActive(conn, senderNodeId, expectedEpoch);
        if (!active.ok) {
          sendError(res, 403, active.code, active.error);
          resolve();
          return;
        }
        if (isTimeout) {
          sendJson(res, 200, {
            ok: true,
            proto: 1,
            resync: false,
            latestSeq: bus.getLatestSeq(),
            instanceBootId: bus.instanceBootId,
            events: [],
          });
          resolve();
          return;
        }
        const nextSlice = bus.getEventsSince({ bootId, sinceSeq });
        sendJson(res, 200, {
          ok: true,
          proto: 1,
          resync: nextSlice.resync,
          ...(nextSlice.reason ? { reason: nextSlice.reason } : {}),
          latestSeq: nextSlice.latestSeq,
          instanceBootId: nextSlice.instanceBootId,
          events: nextSlice.events,
        });
        resolve();
      };

      const onPeerClosed = (code) => {
        if (!cleanup()) return;
        if (code === 'SERVER_CLOSING') {
          sendError(res, 503, 'SERVER_CLOSING', 'Control server closing');
        } else {
          sendError(res, 403, code || 'PEER_REVOKED', 'Peer session closed');
        }
        resolve();
      };

      const onReqClose = () => {
        if (cleanup()) resolve();
      };

      unsub = bus.subscribe(() => finishWithAuthCheck(false));
      unregister = bus.registerPeerSession(senderNodeId, onPeerClosed);
      req.on('close', onReqClose);
      res.on('close', onReqClose);
      timer = setTimeout(() => finishWithAuthCheck(true), timeoutMs);
      timer.unref?.();
    });
    return { handled: true };
  }

  // mode === 'sse'
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  req.setTimeout?.(0);
  res.setTimeout?.(0);

  if (initial.resync) {
    res.write(
      `event: resync\ndata: ${JSON.stringify({
        reason: initial.reason,
        latestSeq: initial.latestSeq,
        instanceBootId: initial.instanceBootId,
      })}\n\n`
    );
    res.end();
    return { handled: true };
  }

  let closed = false;
  let keepaliveTimer = null;
  let unsub = null;
  let unregister = null;

  const closeStream = (destroySocket = false) => {
    if (closed) return;
    closed = true;
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    unsub?.();
    unregister?.();
    req.removeListener('close', onClose);
    res.removeListener('close', onClose);
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
    if (destroySocket && res.socket && !res.socket.destroyed) {
      res.socket.destroy();
    }
  };

  function onClose() {
    closeStream(false);
  }

  const verifyOrCut = () => {
    const active = checkPeerStillActive(conn, senderNodeId, expectedEpoch);
    if (!active.ok) {
      closeStream(true);
      return false;
    }
    return true;
  };

  if (initial.events.length > 0) {
    if (!verifyOrCut()) return { handled: true };
    for (const evt of initial.events) {
      if (closed) break;
      writeSseEvent(res, evt);
    }
  }

  if (closed) return { handled: true };

  unsub = bus.subscribe((evt) => {
    if (closed || !verifyOrCut()) return;
    writeSseEvent(res, evt);
  });
  unregister = bus.registerPeerSession(senderNodeId, () => closeStream(true));
  req.on('close', onClose);
  res.on('close', onClose);

  const effectiveKeepalive = Number.isFinite(Number(keepaliveIntervalMs)) && Number(keepaliveIntervalMs) > 0
    ? Math.floor(Number(keepaliveIntervalMs))
    : DEFAULT_SSE_KEEPALIVE_MS;
  keepaliveTimer = setInterval(() => {
    if (closed || !verifyOrCut()) return;
    res.write(`: keepalive ${Date.now()}\n\n`);
  }, effectiveKeepalive);
  keepaliveTimer.unref?.();

  return { handled: true };
}

function resolveSubscriptionScope(sub) {
  if (!sub || typeof sub !== 'object') return '';
  if (typeof sub.scopeKey === 'string' && sub.scopeKey.trim()) {
    return parseScopeKey(sub.scopeKey.trim())?.scopeKey || '';
  }
  try {
    return resolveScopeComponents(sub, { allowSubscriptionOverride: true })?.scopeKey || '';
  } catch {
    return '';
  }
}

/**
 * Project sanitized Control binding, role/pool `(nodeId, hostId)` targets,
 * active `worker_occupancy`, and open item stages strictly for `scopeKey`.
 * Never exposes tokens, private download URLs, clusterSalt, or unrelated scopes.
 */
export function buildSanitizedScopeProjection(conn, configPath, scopeKey, nowMs = Date.now()) {
  let rawCfg = null;
  if (configPath && fs.existsSync(configPath)) {
    try {
      rawCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      rawCfg = null;
    }
  }
  const rawSubs = Array.isArray(rawCfg?.subscriptions) ? rawCfg.subscriptions : [];
  const subscriptions = [];
  for (const sub of rawSubs) {
    if (resolveSubscriptionScope(sub) !== scopeKey) continue;
    subscriptions.push({
      id: String(sub.id || ''),
      unit: String(sub.unit || ''),
      role: String(sub.role || ''),
      enabled: sub.enabled !== false,
      routeMode: String(sub.routeMode || 'per-role'),
      nodeId: String(sub.nodeId || ''),
      hostId: String(sub.hostId || ''),
      poolMembers: (Array.isArray(sub.poolMembers) ? sub.poolMembers : []).map((m) => ({
        memberId: String(m?.memberId || ''),
        displayName: String(m?.displayName || m?.unit || ''),
        unit: String(m?.unit || ''),
        nodeId: String(m?.nodeId || ''),
        hostId: String(m?.hostId || ''),
        enabled: m?.enabled !== false,
      })),
      ...(sub.humanChannel?.enabled
        ? {
            humanChannel: {
              enabled: true,
              provider: String(sub.humanChannel.provider || ''),
              channelId: String(sub.humanChannel.channelId || ''),
            },
          }
        : {}),
    });
  }

  const controlSub =
    subscriptions.find((s) => s.role === 'control' && s.enabled) ||
    subscriptions.find((s) => s.role === 'control') ||
    null;
  const control = controlSub
    ? {
        bound: controlSub.enabled,
        subscriptionId: controlSub.id,
        nodeId: controlSub.nodeId,
        hostId: controlSub.hostId,
        humanChannel: controlSub.humanChannel || null,
      }
    : null;

  const occupancy = listActiveOccupancy(conn, { scopeKey, nowMs }).map((o) => ({
    memberId: String(o.member_id || ''),
    subscriptionId: String(o.subscription_id || ''),
    number: Number(o.number || 0),
    slot: String(o.slot || 'default'),
    unit: String(o.unit || ''),
    acquiredAt: Number(o.acquired_at || 0),
    expiresAt: Number(o.expires_at || 0),
  }));

  const items = listRepoItems(conn, { scopeKey, state: 'open', limit: 200 }).map((it) => ({
    number: Number(it.number),
    kind: String(it.kind || 'issue'),
    title: String(it.title || ''),
    state: String(it.state || 'open'),
    stage: String(it.stage || ''),
    priority: String(it.priority || ''),
  }));
  const stageSummary = {};
  for (const it of items) {
    if (it.stage) stageSummary[it.stage] = (stageSummary[it.stage] || 0) + 1;
  }

  return { scopeKey, control, subscriptions, occupancy, items, stageSummary };
}
