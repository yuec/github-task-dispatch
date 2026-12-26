import { pinnedHttpsRequest, pinnedHttpsStreamRequest } from '../control/tls-pin.mjs';
import { signEnvelope } from '../shared/cluster/envelope.mjs';
import { getDefaultHostRegistry, getHostAdapter } from '../shared/hosts/index.mjs';
import {
  buildClientSnapshotState,
  computeJitteredBackoffMs,
  consumeSseStream,
  createBoundedScopeCache,
  createInitialDirectoryState,
  extractDirectoryPayload,
  extractScopePayload,
  failWithCode,
  mergeHostRuntimeEntry,
  normalizeFp,
  normalizeScopeKeyInput,
  parseNonNegativeSeq,
  readStreamErrorBody,
  resolveControlTarget,
} from './control-client-state.mjs';

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_TIMEOUT_MS = 20_000;
const MAX_EPOCH_PROBE_ATTEMPTS = 16;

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
  onStateInvalidated = null,
} = {}) {
  const cleanCenterNodeId = String(centerNodeId || '').trim();
  const cleanExpectedFp = normalizeFp(expectedPubKeyFp || controlClient?.expectedPubKeyFp || '');
  const positiveNum = (val, fallback, allowZero = false) => {
    const n = Number(val);
    return Number.isFinite(n) && (allowZero ? n >= 0 : n > 0) ? n : fallback;
  };
  const effectiveHeartbeatMs = positiveNum(heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS);
  const effectiveRequestTimeoutMs = positiveNum(requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
  const effectivePollTimeoutMs = positiveNum(pollTimeoutMs, DEFAULT_POLL_TIMEOUT_MS, true);
  const preferredEventMode = String(eventMode || 'sse').trim().toLowerCase() === 'poll' ? 'poll' : 'sse';

  let activeScopeKey = normalizeScopeKeyInput(scopeKey);
  let activeScopeGeneration = 0;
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
  let cacheGeneration = 0;
  let bareDirectoryHash = '';
  let bareDirectoryInFlight = null;

  let directory = createInitialDirectoryState();
  const scopeCache = createBoundedScopeCache();
  const scopeRequestSeqMap = new Map();
  const scopeCompletedSeqMap = new Map();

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

  const getResolvedTarget = () =>
    resolveControlTarget({ controlClient, discovery, cleanCenterNodeId, cleanExpectedFp });

  const projectSnapshot = (scopeValue, scopeKeyValue) =>
    buildClientSnapshotState({
      state,
      directory,
      scope: scopeValue,
      activeScopeKey: scopeKeyValue,
      localNodeId: identity?.nodeId || '',
      networkDiagnostics: readDiagnostics(),
      resolvedTarget: getResolvedTarget(),
    });

  function getState() {
    return projectSnapshot(state.scope, activeScopeKey);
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

  function validateStateHeader(body) {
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
    if (Array.isArray(body?.hostRuntimes)) state.hostRuntimes = body.hostRuntimes;
  }

  function applyStatePayload(body, { requestedScopeKey = '', isBare = false, updateActiveScope = true, markOnline = true } = {}) {
    validateStateHeader(body);
    directory = extractDirectoryPayload(body, directory, { isBare });
    if (isBare && directory.directoryHash) {
      bareDirectoryHash = directory.directoryHash;
    }
    if (!isBare && requestedScopeKey) {
      const nextScope = extractScopePayload(body, requestedScopeKey);
      scopeCache.set(requestedScopeKey, {
        scopeKey: requestedScopeKey,
        scope: nextScope,
        directoryHash: String(body?.directoryHash || ''),
        syncedAt: Date.now(),
      });
      if (updateActiveScope && requestedScopeKey === activeScopeKey) {
        state.scope = nextScope;
      }
    }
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

  const buildStatePath = (sk = activeScopeKey) => (sk ? `/v1/state?scopeKey=${encodeURIComponent(sk)}` : '/v1/state');

  async function sendStateGetWithEpochSync(targetUrl, statePath, { myEpoch, myConnEpoch } = {}) {
    const minEpoch = state.controlEpoch > 0 ? state.controlEpoch : 1;
    if (activeEpoch < minEpoch) activeEpoch = minEpoch;
    for (let attempt = 0; attempt < MAX_EPOCH_PROBE_ATTEMPTS; attempt += 1) {
      if (myEpoch !== undefined && !isConnAlive(myEpoch, myConnEpoch)) return null;
      const res = await sendSignedJson(targetUrl, 'GET', statePath);
      if (myEpoch !== undefined && !isConnAlive(myEpoch, myConnEpoch)) return null;
      if (res.status === 200 && res.body?.ok) return res.body;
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

  async function ensureBareDirectory(targetUrl, responseDirectoryHash, { markOnline = true, myEpoch, myConnEpoch } = {}) {
    const cleanHash = typeof responseDirectoryHash === 'string' ? responseDirectoryHash.trim() : '';
    if (!cleanHash || (directory._bareLoaded && bareDirectoryHash === cleanHash)) return;
    if (bareDirectoryInFlight && bareDirectoryInFlight.targetUrl === targetUrl) {
      await bareDirectoryInFlight.promise.catch(() => {});
      if (directory._bareLoaded && bareDirectoryHash === cleanHash) return;
    }
    const p = (async () => {
      const bareBody = await sendStateGetWithEpochSync(targetUrl, '/v1/state', { myEpoch, myConnEpoch });
      if (!bareBody) return;
      // Bare directory refresh NEVER clears active state.scope.
      applyStatePayload(bareBody, { isBare: true, updateActiveScope: false, markOnline });
    })();
    const entry = { targetUrl, targetHash: cleanHash, promise: p };
    bareDirectoryInFlight = entry;
    try {
      await p;
    } finally {
      if (bareDirectoryInFlight === entry) bareDirectoryInFlight = null;
    }
  }

  async function pullStateWithEpochSync(targetUrl, { markOnline = true, myEpoch, myConnEpoch } = {}) {
    const reqScope = activeScopeKey;
    const body = await sendStateGetWithEpochSync(targetUrl, buildStatePath(reqScope), { myEpoch, myConnEpoch });
    if (!body) return;
    const isBare = !reqScope;
    applyStatePayload(body, {
      requestedScopeKey: reqScope,
      isBare,
      updateActiveScope: reqScope === activeScopeKey,
      markOnline,
    });
    if (!isBare) {
      await ensureBareDirectory(targetUrl, body.directoryHash, { markOnline, myEpoch, myConnEpoch });
    }
  }

  async function pullState(targetUrl) {
    const reqScope = activeScopeKey;
    const res = await sendSignedJson(targetUrl, 'GET', buildStatePath(reqScope));
    if (res.status !== 200 || !res.body?.ok) {
      throw failWithCode(res.body?.code || 'STATE_SYNC_FAILED', res.body?.error || `State sync failed (${res.status})`);
    }
    const isBare = !reqScope;
    applyStatePayload(res.body, {
      requestedScopeKey: reqScope,
      isBare,
      updateActiveScope: reqScope === activeScopeKey,
      markOnline: true,
    });
    if (!isBare) {
      await ensureBareDirectory(targetUrl, res.body.directoryHash, { markOnline: true });
    }
  }

  function requireControlTarget() {
    const target = getResolvedTarget();
    if (!target.url || target.passive) throw failWithCode('CONTROL_OFFLINE', 'Control target is unavailable');
    return target.url;
  }

  async function fetchScopeState(requestedScopeKey, { updateActiveState = false, expectedSetGen = null } = {}) {
    const targetScopeKey = normalizeScopeKeyInput(requestedScopeKey);
    if (!targetScopeKey) {
      if (updateActiveState && expectedSetGen === activeScopeGeneration) state.scope = null;
      return projectSnapshot(null, '');
    }
    const targetUrl = requireControlTarget();
    const mySeq = (scopeRequestSeqMap.get(targetScopeKey) || 0) + 1;
    scopeRequestSeqMap.set(targetScopeKey, mySeq);

    const body = await sendStateGetWithEpochSync(targetUrl, buildStatePath(targetScopeKey));
    validateStateHeader(body);
    directory = extractDirectoryPayload(body, directory, { isBare: false });

    const prevCompletedSeq = scopeCompletedSeqMap.get(targetScopeKey) || 0;
    if (mySeq < prevCompletedSeq) {
      return projectSnapshot(scopeCache.get(targetScopeKey)?.scope ?? null, targetScopeKey);
    }
    scopeCompletedSeqMap.set(targetScopeKey, mySeq);

    const nextScope = extractScopePayload(body, targetScopeKey);
    scopeCache.set(targetScopeKey, {
      scopeKey: targetScopeKey,
      scope: nextScope,
      directoryHash: String(body?.directoryHash || ''),
      syncedAt: Date.now(),
      seq: mySeq,
    });
    await ensureBareDirectory(targetUrl, body?.directoryHash, { markOnline: state.connectionState === 'online' });

    if (updateActiveState && expectedSetGen === activeScopeGeneration && activeScopeKey === targetScopeKey) {
      state.scope = nextScope;
      state.lastSyncedAt = Date.now();
    }
    return projectSnapshot(nextScope, targetScopeKey);
  }

  async function setScopeKey(nextScopeKey) {
    const targetScopeKey = normalizeScopeKeyInput(nextScopeKey);
    activeScopeGeneration += 1;
    const mySetGen = activeScopeGeneration;
    activeScopeKey = targetScopeKey;

    if (!targetScopeKey) {
      state.scope = null;
      return getState();
    }
    const cached = scopeCache.get(targetScopeKey);
    state.scope = cached ? cached.scope : null;

    if (running && !stopped && state.connectionState === 'online') {
      try {
        await fetchScopeState(targetScopeKey, { updateActiveState: true, expectedSetGen: mySetGen });
      } catch (err) {
        if (err?.code === 'INVALID_SCOPE_KEY' && mySetGen === activeScopeGeneration) {
          state.scope = null;
          return getState();
        }
        throw err;
      }
    }
    return getState();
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

  async function claimPendingDispatch({ scopeKey: reqScopeKey, hostId: reqHostId, conversationId, paneId, routeModes } = {}) {
    const adapter = resolveAdapter({ hostRegistry, hostAdapter, hostId: reqHostId || hostId });
    return await postControlAction('/v1/dispatches/claim', {
      nodeId: identity?.nodeId || '', scopeKey: reqScopeKey, hostId: String(reqHostId || adapter?.id || '').trim(),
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

  async function runCliDispatchOnce({ scopeKey: reqScopeKey, conversationId, paneId, env = process.env, execFn = null } = {}) {
    const adapter = resolveAdapter({ hostRegistry, hostAdapter, hostId });
    if (!adapter || adapter.capabilities.dispatchTransport !== 'cli-session') return null;
    const claimed = await claimPendingDispatch({
      scopeKey: reqScopeKey, hostId: adapter.id, conversationId, paneId, routeModes: ['pool', 'per-role', 'ephemeral'],
    });
    const dispatch = claimed?.dispatch || claimed?.dispatches?.[0] || null;
    if (!dispatch) return null;
    const ack = (status, detail) => ackPendingDispatch({
      eventKey: dispatch.eventKey, deliveryId: dispatch.deliveryId, conversationId,
      hostId: adapter.id, status, success: status !== 'failed', detail,
    });
    let res;
    try {
      const invokeArgs = { prompt: dispatch.prompt, model: dispatch.modelRequested, eventKey: dispatch.eventKey, env, execFn };
      res = dispatch.routeMode === 'ephemeral'
        ? await adapter.createSession(invokeArgs)
        : await adapter.sendMessage({ conversationId, ...invokeArgs });
    } catch (err) {
      await ack('failed', String(err?.message || err)).catch((ackErr) => {
        if (err && typeof err === 'object') err.ackError = ackErr?.message || String(ackErr);
      });
      throw err;
    }
    const nextStatus = ['queued', 'started', 'unconfirmed', 'failed'].includes(res?.status) ? res.status : 'sent';
    return await ack(nextStatus, res?.detail || res?.error || res?.stderr || '');
  }

  function invalidateCaches(type, evtData = null) {
    const rawScope = evtData && typeof evtData === 'object' ? String(evtData.scopeKey || '').trim() : '';
    if ((type === 'scope_updated' || type === 'binding_updated') && rawScope) {
      scopeCache.delete(normalizeScopeKeyInput(rawScope));
    } else {
      scopeCache.clear();
    }
    cacheGeneration += 1;
    onStateInvalidated?.({ type, scopeKey: rawScope ? normalizeScopeKeyInput(rawScope) : '', cacheGeneration });
  }

  function startHeartbeatLoop(targetUrl, myEpoch, myConnEpoch) {
    clearHeartbeatTimer();
    const scheduleNext = () => {
      if (!isConnAlive(myEpoch, myConnEpoch) || state.connectionState !== 'online') return;
      const handle = scheduleFn(async () => {
        heartbeatTimer = null;
        if (!isConnAlive(myEpoch, myConnEpoch) || state.connectionState !== 'online') return;
        try {
          const runtime = await sendHeartbeat(targetUrl);
          if (!isConnAlive(myEpoch, myConnEpoch) || state.connectionState !== 'online') return;
          state.hostRuntimes = mergeHostRuntimeEntry(state.hostRuntimes, runtime);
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
    if (evtType === 'host_runtime' || evtType === 'host_runtime_updated') {
      state.hostRuntimes = mergeHostRuntimeEntry(state.hostRuntimes, evtData);
    }
    if (evtType === 'resync' || evtType === 'host_runtime_updated' || evtType === 'host_runtime' || evtType === 'binding_updated' || evtType === 'scope_updated') {
      invalidateCaches(evtType, evtData);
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

    const { needsResync } = await consumeSseStream({
      handle,
      getControlEpoch: () => state.controlEpoch,
      isAlive: () => isConnAlive(myEpoch, myConnEpoch),
      onSeq: (seqVal, { force = false } = {}) => {
        lastSeq = force ? seqVal : Math.max(lastSeq, seqVal);
      },
      onEvent: (evtType, evtData) => handleEventItem(targetUrl, evtType, evtData, myEpoch, myConnEpoch),
    });

    if (activeStreamCtrl === streamAc) activeStreamCtrl = null;
    if (activeStreamHandle === handle) activeStreamHandle = null;

    if (!isConnAlive(myEpoch, myConnEpoch)) return;
    if (needsResync) {
      invalidateCaches('resync');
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
      invalidateCaches('resync');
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
      const runtime = await sendHeartbeat(target.url);
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      state.hostRuntimes = mergeHostRuntimeEntry(state.hostRuntimes, runtime);
      state.lastSyncedAt = Date.now();
      state.connectionState = 'online';
      state.readonlySnapshot = false;
      state.offlineReason = '';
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
    fetchScopeState,
    setScopeKey,
    getCacheGeneration: () => cacheGeneration,
  };
}
