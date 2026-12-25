import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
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
  if (res.writableEnded || res.destroyed) return false;
  const payload =
    evt.data && typeof evt.data === 'object' && !Array.isArray(evt.data)
      ? { ...evt.data, seq: evt.seq, type: evt.type, tsMs: evt.tsMs }
      : { seq: evt.seq, type: evt.type, tsMs: evt.tsMs, data: evt.data };
  res.write(`id: ${evt.seq}\nevent: ${evt.type}\ndata: ${JSON.stringify(payload)}\n\n`);
  return true;
}

function writeResyncSseEvent(res, payload) {
  if (res.writableEnded || res.destroyed) return false;
  res.write(`event: resync\ndata: ${JSON.stringify(payload)}\n\n`);
  return true;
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

  const rawSaltEpoch = query.get('saltEpoch');
  let clientSaltEpoch = null;
  if (rawSaltEpoch !== null && rawSaltEpoch !== '') {
    clientSaltEpoch = Number(rawSaltEpoch);
    if (!Number.isInteger(clientSaltEpoch) || clientSaltEpoch < 1) {
      sendError(res, 400, 'INVALID_SALT_EPOCH', 'saltEpoch must be a positive integer');
      return { handled: true };
    }
  }
  const baselineSaltEpoch = clientSaltEpoch !== null ? clientSaltEpoch : Number(clusterState.saltEpoch);

  const bootId = query.has('bootId') ? query.get('bootId') : undefined;
  const initial = bus.getEventsSince({ bootId, sinceSeq });
  const expectedEpoch = Number(clusterState.controlEpoch);

  const buildSaltResync = (saltEpoch) => ({
    reason: 'salt_epoch_changed',
    latestSeq: bus.getLatestSeq(),
    instanceBootId: bus.instanceBootId,
    saltEpoch,
  });

  const sendPollBody = (payload) => sendJson(res, 200, { ok: true, proto: 1, ...payload });

  const checkPollPeer = () => {
    const active = checkPeerStillActive(conn, senderNodeId, expectedEpoch);
    if (!active.ok) {
      sendError(res, 403, active.code, active.error);
      return null;
    }
    if (active.saltEpoch !== baselineSaltEpoch) {
      sendPollBody({ resync: true, ...buildSaltResync(active.saltEpoch), events: [] });
      return null;
    }
    return active;
  };

  if (mode === 'poll') {
    if (initial.resync) {
      sendPollBody({
        resync: true,
        reason: initial.reason,
        latestSeq: initial.latestSeq,
        instanceBootId: initial.instanceBootId,
        events: [],
      });
      return { handled: true };
    }

    if (Number(clusterState.saltEpoch) !== baselineSaltEpoch) {
      sendPollBody({ resync: true, ...buildSaltResync(Number(clusterState.saltEpoch)), events: [] });
      return { handled: true };
    }

    if (initial.events.length > 0) {
      if (!checkPollPeer()) return { handled: true };
      sendPollBody({
        resync: false,
        latestSeq: initial.latestSeq,
        instanceBootId: initial.instanceBootId,
        events: initial.events,
      });
      return { handled: true };
    }

    const timeoutMs = resolveEventPollTimeoutMs(query.get('timeoutMs'));
    if (timeoutMs === 0) {
      if (!checkPollPeer()) return { handled: true };
      sendPollBody({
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
        if (!checkPollPeer()) {
          resolve();
          return;
        }
        if (isTimeout) {
          sendPollBody({
            resync: false,
            latestSeq: bus.getLatestSeq(),
            instanceBootId: bus.instanceBootId,
            events: [],
          });
          resolve();
          return;
        }
        const nextSlice = bus.getEventsSince({ bootId, sinceSeq });
        sendPollBody({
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

  if (initial.resync || Number(clusterState.saltEpoch) !== baselineSaltEpoch) {
    const payload = initial.resync
      ? { reason: initial.reason, latestSeq: initial.latestSeq, instanceBootId: initial.instanceBootId }
      : buildSaltResync(Number(clusterState.saltEpoch));
    writeResyncSseEvent(res, payload);
    if (!res.writableEnded && !res.destroyed) res.end();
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
    if (closed || res.writableEnded || res.destroyed) {
      closeStream(false);
      return false;
    }
    const active = checkPeerStillActive(conn, senderNodeId, expectedEpoch);
    if (!active.ok) {
      closeStream(true);
      return false;
    }
    if (active.saltEpoch !== baselineSaltEpoch) {
      writeResyncSseEvent(res, buildSaltResync(active.saltEpoch));
      closeStream(false);
      return false;
    }
    return true;
  };

  if (initial.events.length > 0) {
    if (!verifyOrCut()) return { handled: true };
    for (const evt of initial.events) {
      if (closed || res.writableEnded || res.destroyed) {
        closeStream(false);
        break;
      }
      writeSseEvent(res, evt);
    }
  }

  if (closed) return { handled: true };

  unsub = bus.subscribe((evt) => {
    if (closed || res.writableEnded || res.destroyed) {
      closeStream(false);
      return;
    }
    if (!verifyOrCut()) return;
    if (closed || res.writableEnded || res.destroyed) {
      closeStream(false);
      return;
    }
    writeSseEvent(res, evt);
  });
  unregister = bus.registerPeerSession(senderNodeId, () => closeStream(true));
  req.on('close', onClose);
  res.on('close', onClose);

  const effectiveKeepalive = Number.isFinite(Number(keepaliveIntervalMs)) && Number(keepaliveIntervalMs) > 0
    ? Math.floor(Number(keepaliveIntervalMs))
    : DEFAULT_SSE_KEEPALIVE_MS;
  keepaliveTimer = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) {
      closeStream(false);
      return;
    }
    if (!verifyOrCut()) return;
    if (closed || res.writableEnded || res.destroyed) {
      closeStream(false);
      return;
    }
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
  if (configPath) {
    let rawText = null;
    try {
      rawText = fs.readFileSync(configPath, 'utf8');
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        const readErr = new Error(`Failed to read config file "${configPath}": ${String(err?.message || err)}`);
        readErr.code = 'CONFIG_READ_ERROR';
        readErr.status = 500;
        throw readErr;
      }
    }
    if (rawText !== null) {
      try {
        rawCfg = JSON.parse(rawText);
      } catch (err) {
        const parseErr = new Error(`Failed to parse config file "${configPath}": ${String(err?.message || err)}`);
        parseErr.code = 'CONFIG_READ_ERROR';
        parseErr.status = 500;
        throw parseErr;
      }
      if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
        const shapeErr = new Error(`Invalid config JSON root in "${configPath}": expected object`);
        shapeErr.code = 'CONFIG_READ_ERROR';
        shapeErr.status = 500;
        throw shapeErr;
      }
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
  const stageRows = conn
    .prepare(
      `SELECT stage, COUNT(*) AS cnt
         FROM repo_items
        WHERE scope_key = ? AND state = 'open' AND stage <> ''
        GROUP BY stage`
    )
    .all(scopeKey);
  for (const row of stageRows) {
    if (row?.stage) stageSummary[String(row.stage)] = Number(row.cnt || 0);
  }

  return { scopeKey, control, subscriptions, occupancy, items, stageSummary };
}

function expandIpv6Groups(ip) {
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

function canonicalizeIpv6(ip) {
  const groups = expandIpv6Groups(ip);
  return groups ? groups.map((g) => g.toString(16)).join(':') : '';
}

function normalizeRemoteIp(remoteAddress) {
  const raw = String(remoteAddress || '').split('%')[0].trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('::ffff:')) {
    const rest = raw.slice('::ffff:'.length);
    if (net.isIPv4(rest)) return rest;
    const g = expandIpv6Groups(raw);
    if (g) return [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff].join('.');
  }
  return raw;
}

/**
 * Derive pairing locality (`local` | `lan` | `remote`) strictly from socket peer IP.
 */
export function deriveLocalityFromRemoteAddress(remoteAddress) {
  const ip = normalizeRemoteIp(remoteAddress);
  if (!ip) return 'remote';

  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 127) return 'local';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) {
      return 'lan';
    }
    return 'remote';
  }

  if (net.isIPv6(ip)) {
    const groups = expandIpv6Groups(ip);
    if (!groups) return 'remote';
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return 'local';
    if ((groups[0] & 0xfe00) === 0xfc00 || (groups[0] & 0xffc0) === 0xfe80) return 'lan';
  }

  return 'remote';
}

function isLoopbackBindHost(cleanBound) {
  if (!cleanBound) return true;
  if (cleanBound === 'localhost' || cleanBound === '127.0.0.1' || cleanBound === '::1') return true;
  if (net.isIPv4(cleanBound)) return cleanBound.startsWith('127.');
  if (net.isIPv6(cleanBound)) return canonicalizeIpv6(cleanBound) === '0:0:0:0:0:0:0:1';
  return false;
}

export function normalizeAllowedHostEntries(allowedHosts = []) {
  const entries = [];
  for (const raw of Array.isArray(allowedHosts) ? allowedHosts : []) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || /[\s/\\@]/.test(trimmed)) continue;
    if (trimmed.startsWith('[')) {
      const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
      if (!m || !net.isIPv6(m[1])) continue;
      entries.push({ kind: 'ipv6', addr: canonicalizeIpv6(m[1]), mapped: normalizeRemoteIp(m[1]), port: m[2] || '' });
      continue;
    }
    if (net.isIPv6(trimmed)) {
      entries.push({ kind: 'ipv6', addr: canonicalizeIpv6(trimmed), mapped: normalizeRemoteIp(trimmed), port: '' });
      continue;
    }
    const colon = trimmed.indexOf(':');
    if (colon >= 0 && trimmed.indexOf(':', colon + 1) >= 0) continue;
    const host = (colon >= 0 ? trimmed.slice(0, colon) : trimmed).toLowerCase();
    const port = colon >= 0 ? trimmed.slice(colon + 1) : '';
    if (host && (!port || /^\d+$/.test(port))) entries.push({ kind: 'host', host, port });
  }
  return entries;
}

function getLocalInterfaceIps() {
  const ipv4 = new Set();
  const ipv6 = new Set();
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs || []) {
      const raw = String(addr?.address || '').split('%')[0].trim().toLowerCase();
      if (!raw) continue;
      if (net.isIPv4(raw)) ipv4.add(raw);
      else if (net.isIPv6(raw)) {
        const canon = canonicalizeIpv6(raw);
        if (canon) ipv6.add(canon);
        const mapped = normalizeRemoteIp(raw);
        if (net.isIPv4(mapped)) ipv4.add(mapped);
      }
    }
  }
  return { ipv4, ipv6 };
}

export function isAllowedHostHeader(hostHeader, { boundHost, boundPort, localAddress, allowedHostEntries = [] }) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s/\\@]/.test(trimmed)) return false;

  const isPortAllowed = (portStr) => portStr === String(boundPort) || (boundPort === 443 && portStr === '');
  const cleanBound = String(boundHost || '').trim().toLowerCase();
  const loopbackOnly = isLoopbackBindHost(cleanBound);

  if (trimmed.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
    if (!match) return false;
    const inside = match[1].toLowerCase();
    const portStr = match[2] ?? '';
    if (!net.isIPv6(inside) || !isPortAllowed(portStr)) return false;

    const canonInside = canonicalizeIpv6(inside);
    if (canonInside === '0:0:0:0:0:0:0:1') return true;
    const mappedIpv4 = normalizeRemoteIp(inside);
    const matchesAllowed = allowedHostEntries.some((e) => {
      if (e.port && e.port !== portStr) return false;
      if (e.kind === 'ipv6') return e.addr === canonInside || (net.isIPv4(mappedIpv4) && e.mapped === mappedIpv4);
      return net.isIPv4(mappedIpv4) && e.host === mappedIpv4;
    });
    if (matchesAllowed) return true;

    if (net.isIPv4(mappedIpv4)) {
      if (mappedIpv4 === '127.0.0.1') return true;
      if (net.isIPv4(cleanBound) && cleanBound !== '0.0.0.0' && mappedIpv4 === cleanBound) return true;
      if ((cleanBound === '::' || cleanBound === '0.0.0.0') && localAddress && normalizeRemoteIp(localAddress) === mappedIpv4) {
        return true;
      }
      return !loopbackOnly && getLocalInterfaceIps().ipv4.has(mappedIpv4);
    }
    if (net.isIPv6(cleanBound) && cleanBound !== '::' && canonInside === canonicalizeIpv6(cleanBound)) return true;
    if ((cleanBound === '::' || cleanBound === '0.0.0.0') && localAddress) {
      const localIp = normalizeRemoteIp(localAddress);
      if (net.isIPv6(localIp) && canonInside === canonicalizeIpv6(localIp)) return true;
    }
    return !loopbackOnly && getLocalInterfaceIps().ipv6.has(canonInside);
  }

  // Unbracketed IPv6 (multiple colons) is strictly rejected.
  const firstColon = trimmed.indexOf(':');
  if (firstColon >= 0 && trimmed.indexOf(':', firstColon + 1) >= 0) return false;

  const hostname = (firstColon >= 0 ? trimmed.slice(0, firstColon) : trimmed).toLowerCase();
  const portStr = firstColon >= 0 ? trimmed.slice(firstColon + 1) : '';
  if ((portStr && !/^\d+$/.test(portStr)) || !isPortAllowed(portStr)) return false;
  if (hostname === 'localhost' || hostname === '127.0.0.1') return true;
  if (allowedHostEntries.some((e) => e.kind === 'host' && e.host === hostname && (!e.port || e.port === portStr))) {
    return true;
  }
  if (net.isIPv4(cleanBound) && cleanBound !== '0.0.0.0' && hostname === cleanBound) return true;
  if ((cleanBound === '::' || cleanBound === '0.0.0.0') && localAddress) {
    const localIp = normalizeRemoteIp(localAddress);
    if (net.isIPv4(localIp) && hostname === localIp) return true;
  }
  return !loopbackOnly && getLocalInterfaceIps().ipv4.has(hostname);
}
