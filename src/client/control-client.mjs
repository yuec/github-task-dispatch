import { pinnedHttpsRequest, pinnedHttpsStreamRequest } from '../control/tls-pin.mjs';
import { signEnvelope } from '../shared/cluster/envelope.mjs';
import { normalizeHttpsEndpointUrl } from '../shared/cluster/discovery-config.mjs';
import { getDefaultHostRegistry, getHostAdapter } from '../shared/hosts/index.mjs';

const BACKOFF_STEPS_MS = [1000, 2000, 5000, 15_000];
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_TIMEOUT_MS = 20_000;
const MAX_EPOCH_PROBE_ATTEMPTS = 16;

function failWithCode(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function parseNonNegativeSeq(raw) {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) return null;
    return raw === 0 ? 0 : raw;
  }
  if (typeof raw === 'string') {
    if (!/^\d+$/.test(raw)) return null;
    const num = Number(raw);
    return Number.isSafeInteger(num) && num >= 0 ? num : null;
  }
  return null;
}

async function readStreamErrorBody(handle, maxBytes = 16_384, timeoutMs = 1000) {
  const stream = handle?.stream;
  if (!stream || stream.destroyed) { handle?.destroy?.(); return null; }
  return await new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const finish = (parsed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off('data', onData).off('end', onEnd).off('close', onEnd).off('error', onError);
      handle.destroy();
      resolve(parsed);
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes <= maxBytes) chunks.push(buf);
      else finish(null);
    };
    const onEnd = () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return finish(null);
      try { finish(JSON.parse(raw)); } catch { finish(null); }
    };
    const onError = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    stream.on('data', onData).on('end', onEnd).on('close', onEnd).on('error', onError);
  });
}

function formatEndpointHost(address) {
  const clean = String(address || '').trim();
  if (!clean) return '';
  return clean.includes(':') && !clean.startsWith('[') ? `[${clean}]` : clean;
}

function normalizeFp(fp) {
  const clean = String(fp || '').trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(clean) ? clean : '';
}

function resolveAdapter({ hostRegistry, hostAdapter, hostId }) {
  if (hostAdapter && typeof hostAdapter === 'object') {
    return hostAdapter;
  }
  const registry = hostRegistry || getDefaultHostRegistry();
  const cleanHostId = String(hostId || '').trim().toLowerCase();
  if (cleanHostId) {
    const found = getHostAdapter(cleanHostId, registry);
    if (found) return found;
  }
  try {
    return registry.resolveActive(process.env);
  } catch {
    const all = typeof registry.listAdapters === 'function' ? registry.listAdapters() : [];
    return all[0] || null;
  }
}

function computeJitteredBackoffMs(attemptIndex, randomFn = Math.random) {
  const idx = Math.max(0, Math.min(BACKOFF_STEPS_MS.length - 1, attemptIndex));
  const base = BACKOFF_STEPS_MS[idx];
  const roll = Number(typeof randomFn === 'function' ? randomFn() : Math.random());
  const clampedRoll = Number.isFinite(roll) ? Math.max(0, Math.min(1, roll)) : 0.5;
  const factor = 0.8 + clampedRoll * 0.4;
  return Math.max(1, Math.round(base * factor));
}

function parseSseBlock(blockText) {
  let id = '';
  let event = 'message';
  const dataLines = [];
  for (const rawLine of blockText.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    const colonIdx = rawLine.indexOf(':');
    const field = colonIdx >= 0 ? rawLine.slice(0, colonIdx) : rawLine;
    let value = colonIdx >= 0 ? rawLine.slice(colonIdx + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  const rawData = dataLines.join('\n');
  let parsed = null;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    parsed = { raw: rawData };
  }
  return { id, event, data: parsed };
}

/**
 * Create a Thin Client real-time subscription and heartbeat runtime.
 * Connects strictly over pinned HTTPS (`pinnedHttpsRequest` / `pinnedHttpsStreamRequest`),
 * validates `centerNodeId`, `pubKeyFp`, and monotonic `controlEpoch`, and fails closed
 * into `control_offline` with exponential backoff (`1s -> 2s -> 5s -> 15s`) on disconnect.
 */
export function createControlClient({
  identity = null,
  centerNodeId = '',
  expectedPubKeyFp = '',
  controlClient = {},
  hostRegistry = null,
  hostAdapter = null,
  hostId = '',
  discovery = null,
  scopeKey = '',
  eventMode = 'sse',
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
  scheduleFn = setTimeout,
  clearScheduleFn = clearTimeout,
  randomFn = Math.random,
  pid = process.pid,
} = {}) {
  const cleanCenterNodeId = String(centerNodeId || '').trim();
  const cleanExpectedFp = normalizeFp(expectedPubKeyFp || controlClient?.expectedPubKeyFp || '');
  const cleanScopeKey = String(scopeKey || '').trim();
  const positiveNum = (val, fallback, allowZero = false) => {
    const n = Number(val);
    return Number.isFinite(n) && (allowZero ? n >= 0 : n > 0) ? n : fallback;
  };
  const effectiveHeartbeatMs = positiveNum(heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS);
  const effectiveRequestTimeoutMs = positiveNum(requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
  const effectivePollTimeoutMs = positiveNum(pollTimeoutMs, DEFAULT_POLL_TIMEOUT_MS, true);
  const preferredEventMode = String(eventMode || 'sse').trim().toLowerCase() === 'poll' ? 'poll' : 'sse';

  let running = false;
  let stopped = false;
  let connecting = false;
  let lifecycleEpoch = 0;
  let connEpoch = 0;
  let activeEpoch = 0;
  let lastSeq = 0;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let activeStreamCtrl = null;
  let activeStreamHandle = null;

  const isLifecycleAlive = (myEpoch) => running && !stopped && myEpoch === lifecycleEpoch;
  const isConnAlive = (myEpoch, myConnEpoch) =>
    running && !stopped && myEpoch === lifecycleEpoch && myConnEpoch === connEpoch;

  const state = {
    controlMode: 'thin-client',
    connectionState: 'control_offline',
    readonlySnapshot: true,
    lastSyncedAt: 0,
    offlineReason: 'NOT_STARTED',
    centerNodeId: cleanCenterNodeId,
    controlEpoch: 0,
    saltEpoch: 0,
    instanceBootId: '',
    hostRuntimes: [],
    scope: null,
    networkDiagnostics: [],
  };

  const clearReconnectTimer = () => { if (reconnectTimer !== null) { clearScheduleFn(reconnectTimer); reconnectTimer = null; } };
  const clearHeartbeatTimer = () => { if (heartbeatTimer !== null) { clearScheduleFn(heartbeatTimer); heartbeatTimer = null; } };

  function abortActiveStream() {
    if (activeStreamCtrl) {
      try { activeStreamCtrl.abort(new Error('Stream closed')); }
      catch (err) { if (err?.name !== 'AbortError') state.offlineReason = state.offlineReason || String(err?.message || err); }
      activeStreamCtrl = null;
    }
    if (activeStreamHandle) {
      try { activeStreamHandle.destroy(); }
      catch (err) { if (err?.code !== 'ERR_STREAM_DESTROYED') state.offlineReason = state.offlineReason || String(err?.message || err); }
      activeStreamHandle = null;
    }
  }

  function readDiagnostics() {
    if (!discovery || typeof discovery.getDiagnostics !== 'function') {
      return state.networkDiagnostics;
    }
    const list = discovery.getDiagnostics();
    return Array.isArray(list) ? list.map((d) => ({ ...d })) : [];
  }

  /**
   * Resolve Control URL with strict priority:
   * 1. explicit `controlClient.manualUrl`
   * 2. trusted LAN discovery candidate (matching BOTH `centerNodeId` and `pubKeyFp`)
   * 3. passive `controlClient.registryUrl` metadata (no active Phase 1B requests)
   */
  function getResolvedTarget() {
    const rawManual = String(controlClient?.manualUrl || '').trim();
    if (rawManual) {
      try { return { source: 'manual', url: normalizeHttpsEndpointUrl(rawManual, 'controlClient.manualUrl'), passive: false }; }
      catch { return { source: 'none', url: '', passive: false }; }
    }

    const mode = String(controlClient?.discoveryMode || 'lan').trim().toLowerCase();
    if (mode !== 'disabled' && discovery) {
      const rawCandidates = typeof discovery.getCandidates === 'function'
        ? discovery.getCandidates()
        : typeof discovery.getPeers === 'function' ? discovery.getPeers() : [];
      const matching = (Array.isArray(rawCandidates) ? rawCandidates : [])
        .filter((c) => {
          if (!c || typeof c !== 'object') return false;
          const cPort = Number(c.httpsPort);
          return (
            Boolean(cleanCenterNodeId) && String(c.centerNodeId || '').trim() === cleanCenterNodeId &&
            Boolean(cleanExpectedFp) && normalizeFp(c.pubKeyFp) === cleanExpectedFp &&
            Number.isInteger(cPort) && cPort >= 1 && cPort <= 65535 && Boolean(formatEndpointHost(c.address))
          );
        })
        .sort((a, b) => Number(b.controlEpoch || 0) - Number(a.controlEpoch || 0) || Number(b.lastSeenAt || 0) - Number(a.lastSeenAt || 0));
      if (matching.length > 0) {
        const best = matching[0];
        return { source: 'lan', url: `https://${formatEndpointHost(best.address)}:${Number(best.httpsPort)}`, passive: false, candidate: { ...best } };
      }
    }

    const rawRegistry = String(controlClient?.registryUrl || '').trim();
    if (rawRegistry) {
      try { return { source: 'registry', url: normalizeHttpsEndpointUrl(rawRegistry, 'controlClient.registryUrl'), passive: true }; }
      catch { return { source: 'none', url: '', passive: false }; }
    }
    return { source: 'none', url: '', passive: false };
  }

  function getState() {
    return { ...state, hostRuntimes: state.hostRuntimes.map((r) => ({ ...r })), networkDiagnostics: readDiagnostics(), resolvedTarget: getResolvedTarget() };
  }

  function scheduleReconnect(myEpoch) {
    if (!isLifecycleAlive(myEpoch)) return;
    clearReconnectTimer();
    const delayMs = computeJitteredBackoffMs(reconnectAttempt, randomFn);
    reconnectAttempt += 1;
    const handle = scheduleFn(() => {
      reconnectTimer = null;
      if (!isLifecycleAlive(myEpoch)) return;
      void connectAndRun(myEpoch);
    }, delayMs);
    handle?.unref?.();
    reconnectTimer = handle;
  }

  function enterOffline(reason, myEpoch, myConnEpoch = undefined, { scheduleRetry = true } = {}) {
    if (!isLifecycleAlive(myEpoch)) return;
    if (myConnEpoch !== undefined && myConnEpoch !== connEpoch) return;
    connEpoch += 1;
    connecting = false;
    clearHeartbeatTimer();
    abortActiveStream();
    activeEpoch = state.controlEpoch > 0 ? state.controlEpoch : 0;
    state.connectionState = 'control_offline';
    state.readonlySnapshot = true;
    state.offlineReason = String(reason || 'CONTROL_UNREACHABLE');
    if (scheduleRetry) {
      scheduleReconnect(myEpoch);
    }
  }

  function buildSignedHeaders({ method, path: reqPath, rawBody }) {
    if (!identity?.nodeId || !identity?.privKeyPem) {
      throw failWithCode('NODE_NOT_PAIRED', 'Missing Thin Client Ed25519 identity');
    }
    const envelopeEpoch = activeEpoch > 0 ? activeEpoch : state.controlEpoch > 0 ? state.controlEpoch : 1;
    return signEnvelope({
      method, path: reqPath, rawBody, senderNodeId: identity.nodeId,
      targetNodeId: cleanCenterNodeId, centerNodeId: cleanCenterNodeId, controlEpoch: envelopeEpoch, privKeyPem: identity.privKeyPem,
    });
  }

  async function sendSignedJson(targetUrl, method, reqPath, bodyObj = undefined) {
    const rawBody = bodyObj === undefined || bodyObj === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const envelope = buildSignedHeaders({ method, path: reqPath, rawBody });
    return pinnedHttpsRequest({
      url: targetUrl, expectedPubKeyFp: cleanExpectedFp, method, path: reqPath,
      body: rawBody.length > 0 ? rawBody : undefined, envelope, timeoutMs: effectiveRequestTimeoutMs,
    });
  }

  function buildHeartbeatPayload({ activePanes } = {}) {
    const adapter = resolveAdapter({ hostRegistry, hostAdapter, hostId });
    if (!adapter) throw new Error('No HostAdapter available in HostAdapterRegistry');
    const runtimeStatus = typeof adapter.getRuntimeStatus === 'function' ? adapter.getRuntimeStatus() : {};
    const runtimeAvailable = runtimeStatus?.available !== undefined ? Boolean(runtimeStatus.available) : runtimeStatus?.found !== undefined ? Boolean(runtimeStatus.found) : true;
    const ttlMs = Math.max(15_000, Math.min(300_000, Math.round(effectiveHeartbeatMs * 3)));
    return {
      nodeId: identity.nodeId, hostId: adapter.id, displayName: adapter.name || adapter.id,
      dispatchTransport: adapter.capabilities.dispatchTransport, uiSurface: adapter.capabilities.uiSurface,
      sidecarControl: adapter.capabilities.sidecarControl, pid: Number(pid) || process.pid, runtimeAvailable,
      capabilities: { ...adapter.capabilities }, ttlMs, status: 'online',
      ...(Array.isArray(activePanes) ? { activePanes: activePanes.slice(0, 50) } : {}),
    };
  }

  function applyStatePayload(body, { markOnline = true } = {}) {
    const srvCenter = String(body?.centerNodeId || '').trim();
    if (!srvCenter || srvCenter !== cleanCenterNodeId) {
      throw failWithCode('CENTER_NODE_MISMATCH', `CENTER_NODE_MISMATCH: expected ${cleanCenterNodeId}, got ${srvCenter || 'empty'}`);
    }
    const srvEpoch = Number(body?.controlEpoch);
    if (!Number.isInteger(srvEpoch) || srvEpoch < 1) {
      throw failWithCode('INVALID_CONTROL_EPOCH', 'INVALID_CONTROL_EPOCH');
    }
    if (state.controlEpoch > 0 && srvEpoch < state.controlEpoch) {
      throw failWithCode('CONTROL_EPOCH_ROLLBACK', `CONTROL_EPOCH_ROLLBACK: received ${srvEpoch} < ${state.controlEpoch}`);
    }
    activeEpoch = srvEpoch;
    state.controlEpoch = srvEpoch;
    state.saltEpoch = Number(body?.saltEpoch || 0);
    state.instanceBootId = String(body?.instanceBootId || '');
    state.hostRuntimes = Array.isArray(body?.hostRuntimes) ? body.hostRuntimes : [];
    state.scope = body?.scope ?? null;
    if (markOnline) {
      state.lastSyncedAt = Date.now();
      state.connectionState = 'online';
      state.readonlySnapshot = false;
      state.offlineReason = '';
    }
  }

  async function verifyHealthAndEpoch(targetUrl, target = null) {
    const healthRes = await pinnedHttpsRequest({
      url: targetUrl,
      expectedPubKeyFp: cleanExpectedFp,
      method: 'GET',
      path: '/v1/health',
      timeoutMs: effectiveRequestTimeoutMs,
    });
    if (healthRes.status !== 200 || !healthRes.body?.ok) {
      throw failWithCode(healthRes.body?.code || 'HEALTH_CHECK_FAILED', healthRes.body?.error || `Health check failed (${healthRes.status})`);
    }
    const srvCenter = String(healthRes.body.centerNodeId || '').trim();
    if (srvCenter && srvCenter !== cleanCenterNodeId) {
      throw failWithCode('CENTER_NODE_MISMATCH', `CENTER_NODE_MISMATCH: expected ${cleanCenterNodeId}, got ${srvCenter}`);
    }
    const srvEpoch = Number(healthRes.body.controlEpoch || 0);
    const candEpoch = Number(target?.candidate?.controlEpoch || 0);
    const hintedEpoch = Number.isInteger(srvEpoch) && srvEpoch > 0
      ? srvEpoch
      : Number.isInteger(candEpoch) && candEpoch > 0
        ? candEpoch
        : 0;
    if (hintedEpoch > 0) {
      if (state.controlEpoch > 0 && hintedEpoch < state.controlEpoch) {
        throw failWithCode('CONTROL_EPOCH_ROLLBACK', `CONTROL_EPOCH_ROLLBACK: received ${hintedEpoch} < ${state.controlEpoch}`);
      }
      activeEpoch = hintedEpoch;
    } else if (activeEpoch <= 0) {
      activeEpoch = state.controlEpoch > 0 ? state.controlEpoch : 1;
    }
    return healthRes.body;
  }

  const getStatePath = () => (cleanScopeKey ? `/v1/state?scopeKey=${encodeURIComponent(cleanScopeKey)}` : '/v1/state');

  async function pullStateWithEpochSync(targetUrl, { markOnline = true, myEpoch, myConnEpoch } = {}) {
    const statePath = getStatePath();
    const minEpoch = state.controlEpoch > 0 ? state.controlEpoch : 1;
    if (activeEpoch < minEpoch) activeEpoch = minEpoch;

    for (let attempt = 0; attempt < MAX_EPOCH_PROBE_ATTEMPTS; attempt += 1) {
      if (myEpoch !== undefined && !isConnAlive(myEpoch, myConnEpoch)) return;
      const res = await sendSignedJson(targetUrl, 'GET', statePath);
      if (myEpoch !== undefined && !isConnAlive(myEpoch, myConnEpoch)) return;
      if (res.status === 200 && res.body?.ok) {
        applyStatePayload(res.body, { markOnline });
        return;
      }
      if (res.body?.code === 'STALE_CONTROL_EPOCH') {
        activeEpoch += 1;
        continue;
      }
      throw failWithCode(res.body?.code || 'STATE_SYNC_FAILED', res.body?.error || `State sync failed (${res.status})`);
    }
    throw failWithCode(
      'STALE_CONTROL_EPOCH',
      state.controlEpoch > 0
        ? `STALE_CONTROL_EPOCH: server rejected epoch in [${minEpoch}, ${minEpoch + MAX_EPOCH_PROBE_ATTEMPTS - 1}]`
        : `STALE_CONTROL_EPOCH: controlEpoch exceeds bounded probe window (${MAX_EPOCH_PROBE_ATTEMPTS})`
    );
  }

  function requireControlTarget() {
    const target = getResolvedTarget();
    if (!target.url || target.passive) throw failWithCode('CONTROL_OFFLINE', 'Control target is unavailable');
    return target.url;
  }

  async function postControlAction(reqPath, bodyObj, errCode, targetUrl = requireControlTarget()) {
    const res = await sendSignedJson(targetUrl, 'POST', reqPath, bodyObj);
    if (res.status !== 200 || !res.body?.ok) {
      throw failWithCode(res.body?.code || errCode, res.body?.error || `${reqPath} failed (${res.status})`);
    }
    return res.body;
  }

  async function sendHeartbeat(targetUrl, opts = {}) {
    return (await postControlAction('/v1/clients/heartbeat', buildHeartbeatPayload(opts), 'HEARTBEAT_FAILED', targetUrl)).runtime;
  }

  async function heartbeat(opts = {}) {
    return await sendHeartbeat(requireControlTarget(), opts);
  }

  async function claimPendingDispatch({ scopeKey, hostId: reqHostId, conversationId, paneId, routeModes } = {}) {
    const adapter = resolveAdapter({ hostRegistry, hostAdapter, hostId: reqHostId || hostId });
    return await postControlAction('/v1/dispatches/claim', {
      nodeId: identity?.nodeId || '', scopeKey, hostId: String(reqHostId || adapter?.id || '').trim(),
      conversationId, ...(paneId ? { paneId } : {}), ...(Array.isArray(routeModes) ? { routeModes } : {}),
    }, 'CLAIM_FAILED');
  }

  async function ackPendingDispatch({ eventKey, deliveryId, conversationId, hostId: reqHostId, status, success, detail } = {}) {
    const adapter = resolveAdapter({ hostRegistry, hostAdapter, hostId: reqHostId || hostId });
    return await postControlAction('/v1/dispatches/ack', {
      nodeId: identity?.nodeId || '', eventKey, deliveryId, conversationId,
      hostId: String(reqHostId || adapter?.id || '').trim(),
      ...(status !== undefined ? { status } : {}), success: Boolean(success), ...(detail !== undefined ? { detail } : {}),
    }, 'ACK_FAILED');
  }

  async function runCliDispatchOnce({ scopeKey, conversationId, paneId, env = process.env, execFn = null } = {}) {
    const adapter = resolveAdapter({ hostRegistry, hostAdapter, hostId });
    if (!adapter || adapter.capabilities.dispatchTransport !== 'cli-session') return null;
    const claimed = await claimPendingDispatch({
      scopeKey,
      hostId: adapter.id,
      conversationId,
      paneId,
      routeModes: ['pool', 'per-role', 'ephemeral'],
    });
    const dispatch = claimed?.dispatch || claimed?.dispatches?.[0] || null;
    if (!dispatch) return null;
    try {
      const res =
        dispatch.routeMode === 'ephemeral'
          ? await adapter.createSession({ prompt: dispatch.prompt, model: dispatch.modelRequested, eventKey: dispatch.eventKey, env, execFn })
          : await adapter.sendMessage({ conversationId, prompt: dispatch.prompt, model: dispatch.modelRequested, eventKey: dispatch.eventKey, env, execFn });
      const nextStatus = res?.status === 'queued' || res?.status === 'started' || res?.status === 'unconfirmed' ? res.status : 'sent';
      return await ackPendingDispatch({ eventKey: dispatch.eventKey, deliveryId: dispatch.deliveryId, conversationId, hostId: adapter.id, status: nextStatus, success: nextStatus !== 'failed', detail: res?.detail || '' });
    } catch (err) {
      await ackPendingDispatch({ eventKey: dispatch.eventKey, deliveryId: dispatch.deliveryId, conversationId, hostId: adapter.id, status: 'failed', success: false, detail: String(err?.message || err) });
      throw err;
    }
  }

  async function pullState(targetUrl) {
    const res = await sendSignedJson(targetUrl, 'GET', getStatePath());
    if (res.status !== 200 || !res.body?.ok) {
      throw failWithCode(res.body?.code || 'STATE_SYNC_FAILED', res.body?.error || `State sync failed (${res.status})`);
    }
    applyStatePayload(res.body);
  }

  function startHeartbeatLoop(targetUrl, myEpoch, myConnEpoch) {
    clearHeartbeatTimer();
    const scheduleNext = () => {
      if (!isConnAlive(myEpoch, myConnEpoch) || state.connectionState !== 'online') return;
      const handle = scheduleFn(async () => {
        heartbeatTimer = null;
        if (!isConnAlive(myEpoch, myConnEpoch) || state.connectionState !== 'online') return;
        try {
          await sendHeartbeat(targetUrl);
          if (!isConnAlive(myEpoch, myConnEpoch) || state.connectionState !== 'online') return;
          scheduleNext();
        } catch (err) {
          if (!isConnAlive(myEpoch, myConnEpoch) || state.connectionState !== 'online') return;
          enterOffline(err?.code || err?.message || 'HEARTBEAT_FAILED', myEpoch, myConnEpoch);
        }
      }, effectiveHeartbeatMs);
      handle?.unref?.();
      heartbeatTimer = handle;
    };
    scheduleNext();
  }

  function buildEventsPath(mode) {
    const params = new URLSearchParams();
    params.set('mode', mode);
    params.set('sinceSeq', String(lastSeq));
    if (state.instanceBootId) params.set('bootId', state.instanceBootId);
    if (state.saltEpoch > 0) params.set('saltEpoch', String(state.saltEpoch));
    if (mode === 'poll') params.set('timeoutMs', String(effectivePollTimeoutMs));
    return `/v1/events?${params.toString()}`;
  }

  async function handleEventItem(targetUrl, evtType, evtData, myEpoch, myConnEpoch) {
    if (myEpoch !== undefined && !isConnAlive(myEpoch, myConnEpoch)) return;
    const incomingEpoch = Number(evtData?.controlEpoch);
    if (Number.isInteger(incomingEpoch) && incomingEpoch > 0 && incomingEpoch < state.controlEpoch) {
      throw failWithCode('CONTROL_EPOCH_ROLLBACK', `CONTROL_EPOCH_ROLLBACK: event epoch ${incomingEpoch} < ${state.controlEpoch}`);
    }
    const seqNum = parseNonNegativeSeq(evtData?.seq);
    if (seqNum !== null && seqNum > lastSeq) lastSeq = seqNum;
    if (evtType === 'resync' || evtType === 'host_runtime_updated' || evtType === 'host_runtime' || evtType === 'binding_updated' || evtType === 'scope_updated') {
      await verifyHealthAndEpoch(targetUrl);
      if (myEpoch !== undefined && !isConnAlive(myEpoch, myConnEpoch)) return;
      await pullState(targetUrl);
    }
  }

  async function runSseOnce(targetUrl, myEpoch, myConnEpoch) {
    const reqPath = buildEventsPath('sse');
    const envelope = buildSignedHeaders({ method: 'GET', path: reqPath, rawBody: Buffer.alloc(0) });
    const streamAc = new AbortController();
    activeStreamCtrl = streamAc;

    const handle = await pinnedHttpsStreamRequest({
      url: targetUrl,
      expectedPubKeyFp: cleanExpectedFp,
      method: 'GET',
      path: reqPath,
      envelope,
      timeoutMs: effectiveRequestTimeoutMs,
      signal: streamAc.signal,
    });
    if (!isConnAlive(myEpoch, myConnEpoch)) {
      handle.destroy();
      return;
    }
    activeStreamHandle = handle;

    if (handle.status !== 200) {
      const errBody = await readStreamErrorBody(handle);
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      if (activeStreamCtrl === streamAc) activeStreamCtrl = null;
      if (activeStreamHandle === handle) activeStreamHandle = null;
      const parsedCode = typeof errBody?.code === 'string' ? errBody.code.trim() : '';
      const parsedMsg = typeof errBody?.error === 'string' ? errBody.error.trim() : '';
      const fallbackCode = handle.status === 409 ? 'STALE_CONTROL_EPOCH' : handle.status === 403 ? 'FORBIDDEN' : 'SSE_REJECTED';
      throw failWithCode(parsedCode || fallbackCode, parsedMsg || `SSE stream rejected with status ${handle.status}`);
    }

    let buffer = '';
    let needsResync = false;

    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(arg);
      };

      let processing = Promise.resolve();
      const enqueue = (block) => {
        processing = processing.then(async () => {
          if (needsResync || !isConnAlive(myEpoch, myConnEpoch)) return;
          const parsed = parseSseBlock(block);
          if (!parsed) return;
          const parsedIdSeq = parseNonNegativeSeq(parsed.id);
          if (parsedIdSeq !== null) lastSeq = Math.max(lastSeq, parsedIdSeq);
          if (parsed.event === 'resync') {
            const incomingEpoch = Number(parsed.data?.controlEpoch);
            if (Number.isInteger(incomingEpoch) && incomingEpoch > 0 && incomingEpoch < state.controlEpoch) {
              throw failWithCode('CONTROL_EPOCH_ROLLBACK', `CONTROL_EPOCH_ROLLBACK: resync epoch ${incomingEpoch} < ${state.controlEpoch}`);
            }
            const nextLatestSeq = parseNonNegativeSeq(parsed.data?.latestSeq);
            if (nextLatestSeq !== null) lastSeq = nextLatestSeq;
            needsResync = true;
            handle.destroy();
            return;
          }
          await handleEventItem(targetUrl, parsed.event, parsed.data, myEpoch, myConnEpoch);
        });
        processing.catch((err) => {
          handle.destroy();
          done(reject, err);
        });
      };

      const onData = (chunk) => {
        if (needsResync) return;
        buffer += chunk.toString('utf8');
        let sepIdx;
        while (!needsResync && (sepIdx = buffer.search(/\r?\n\r?\n/)) >= 0) {
          const block = buffer.slice(0, sepIdx);
          const sepMatch = buffer.slice(sepIdx).match(/^\r?\n\r?\n/);
          buffer = buffer.slice(sepIdx + (sepMatch ? sepMatch[0].length : 2));
          if (block.trim()) enqueue(block);
        }
      };
      const onEnd = () => processing.then(() => done(resolve)).catch((err) => done(reject, err));
      const onError = (err) => (needsResync ? onEnd() : done(reject, err));
      const cleanup = () => {
        handle.stream.off('data', onData);
        handle.stream.off('end', onEnd);
        handle.stream.off('close', onEnd);
        handle.stream.off('error', onError);
      };

      handle.stream.on('data', onData);
      handle.stream.on('end', onEnd);
      handle.stream.on('close', onEnd);
      handle.stream.on('error', onError);
    });

    if (activeStreamCtrl === streamAc) activeStreamCtrl = null;
    if (activeStreamHandle === handle) activeStreamHandle = null;

    if (!isConnAlive(myEpoch, myConnEpoch)) return;
    if (needsResync) {
      await verifyHealthAndEpoch(targetUrl);
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      await pullState(targetUrl);
      return;
    }
    throw failWithCode('SSE_DISCONNECTED', 'Control SSE stream disconnected');
  }

  async function runPollOnce(targetUrl, myEpoch, myConnEpoch) {
    const reqPath = buildEventsPath('poll');
    const envelope = buildSignedHeaders({ method: 'GET', path: reqPath, rawBody: Buffer.alloc(0) });
    const res = await pinnedHttpsRequest({
      url: targetUrl,
      expectedPubKeyFp: cleanExpectedFp,
      method: 'GET',
      path: reqPath,
      envelope,
      timeoutMs: Math.max(effectiveRequestTimeoutMs, effectivePollTimeoutMs + 5000),
    });
    if (!isConnAlive(myEpoch, myConnEpoch)) return;
    if (res.status !== 200 || !res.body?.ok) {
      const code = res.body?.code || `POLL_HTTP_${res.status}`;
      if (code === 'STALE_CONTROL_EPOCH') {
        activeEpoch = state.controlEpoch > 0 ? state.controlEpoch : 1;
        await pullStateWithEpochSync(targetUrl, { markOnline: true, myEpoch, myConnEpoch });
        return;
      }
      throw failWithCode(code, res.body?.error || `Poll failed (${res.status})`);
    }
    if (res.body.resync) {
      await verifyHealthAndEpoch(targetUrl);
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      await pullState(targetUrl);
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      const nextLatestSeq = parseNonNegativeSeq(res.body.latestSeq);
      if (nextLatestSeq !== null) lastSeq = nextLatestSeq;
      return;
    }
    const nextLatestSeq = parseNonNegativeSeq(res.body.latestSeq);
    if (nextLatestSeq !== null && nextLatestSeq > lastSeq) lastSeq = nextLatestSeq;
    for (const evt of Array.isArray(res.body.events) ? res.body.events : []) {
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      await handleEventItem(targetUrl, evt?.type || 'message', evt?.data || evt, myEpoch, myConnEpoch);
    }
  }

  async function runEventLoop(targetUrl, myEpoch, myConnEpoch) {
    let mode = preferredEventMode;
    while (isConnAlive(myEpoch, myConnEpoch) && state.connectionState === 'online') {
      try {
        if (mode === 'sse') {
          await runSseOnce(targetUrl, myEpoch, myConnEpoch);
        } else {
          await runPollOnce(targetUrl, myEpoch, myConnEpoch);
        }
      } catch (err) {
        if (!isConnAlive(myEpoch, myConnEpoch)) return;
        const code = err?.code || '';
        if (mode === 'sse' && (code === 'SSE_REJECTED' || code === 'INVALID_MODE')) {
          mode = 'poll';
          continue;
        }
        enterOffline(code || err?.message || 'CONTROL_UNREACHABLE', myEpoch, myConnEpoch);
        return;
      }
    }
  }

  async function connectAndRun(myEpoch) {
    if (!isLifecycleAlive(myEpoch)) return;
    const myConnEpoch = ++connEpoch;
    connecting = true;
    const target = getResolvedTarget();
    if (!target.url || target.passive) {
      enterOffline(target.passive ? 'REGISTRY_PASSIVE_ONLY' : 'NO_CONTROL_TARGET', myEpoch, myConnEpoch);
      return;
    }
    if (!cleanExpectedFp || !cleanCenterNodeId) {
      enterOffline('MISSING_TRUST_PIN', myEpoch, myConnEpoch);
      return;
    }

    try {
      await verifyHealthAndEpoch(target.url, target);
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      await pullStateWithEpochSync(target.url, { markOnline: false, myEpoch, myConnEpoch });
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      await sendHeartbeat(target.url);
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      await pullState(target.url);
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      connecting = false;
      reconnectAttempt = 0;
      startHeartbeatLoop(target.url, myEpoch, myConnEpoch);
      void runEventLoop(target.url, myEpoch, myConnEpoch);
    } catch (err) {
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      enterOffline(err?.code || err?.message || 'CONTROL_UNREACHABLE', myEpoch, myConnEpoch);
    }
  }

  function nudgeDiscovery() {
    if (!running || stopped || connecting) return;
    if (state.connectionState !== 'control_offline' || state.offlineReason !== 'NO_CONTROL_TARGET') return;
    const target = getResolvedTarget();
    if (!target.url || target.passive) return;
    clearReconnectTimer();
    void connectAndRun(lifecycleEpoch);
  }

  async function start() {
    if (running) return getState();
    stopped = false;
    running = true;
    reconnectAttempt = 0;
    const myEpoch = ++lifecycleEpoch;
    await connectAndRun(myEpoch);
    return getState();
  }

  function stop() {
    stopped = true;
    running = false;
    connecting = false;
    lifecycleEpoch += 1;
    connEpoch += 1;
    clearReconnectTimer();
    clearHeartbeatTimer();
    abortActiveStream();
  }

  return {
    start,
    stop,
    getState,
    getResolvedTarget,
    nudgeDiscovery,
    heartbeat,
    claimPendingDispatch,
    ackPendingDispatch,
    runCliDispatchOnce,
  };
}
