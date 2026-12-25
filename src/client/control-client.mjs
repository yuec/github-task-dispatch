import { pinnedHttpsRequest, pinnedHttpsStreamRequest } from '../control/tls-pin.mjs';
import { signEnvelope } from '../shared/cluster/envelope.mjs';
import { normalizeHttpsEndpointUrl } from '../shared/cluster/discovery-config.mjs';
import { getDefaultHostRegistry, getHostAdapter } from '../shared/hosts/index.mjs';

const BACKOFF_STEPS_MS = [1000, 2000, 5000, 15_000];
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_TIMEOUT_MS = 20_000;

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
  const effectiveHeartbeatMs =
    Number.isFinite(Number(heartbeatIntervalMs)) && Number(heartbeatIntervalMs) > 0
      ? Number(heartbeatIntervalMs)
      : DEFAULT_HEARTBEAT_INTERVAL_MS;
  const effectiveRequestTimeoutMs =
    Number.isFinite(Number(requestTimeoutMs)) && Number(requestTimeoutMs) > 0
      ? Number(requestTimeoutMs)
      : DEFAULT_REQUEST_TIMEOUT_MS;
  const effectivePollTimeoutMs =
    Number.isFinite(Number(pollTimeoutMs)) && Number(pollTimeoutMs) >= 0
      ? Number(pollTimeoutMs)
      : DEFAULT_POLL_TIMEOUT_MS;
  const preferredEventMode = String(eventMode || 'sse').trim().toLowerCase() === 'poll' ? 'poll' : 'sse';

  let running = false;
  let stopped = false;
  let lifecycleEpoch = 0;
  let activeEpoch = 0;
  let lastSeq = 0;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let activeStreamCtrl = null;
  let activeStreamHandle = null;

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

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearScheduleFn(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearHeartbeatTimer() {
    if (heartbeatTimer !== null) {
      clearScheduleFn(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function abortActiveStream() {
    if (activeStreamCtrl) {
      try {
        activeStreamCtrl.abort(new Error('Stream closed'));
      } catch (err) {
        if (err?.name !== 'AbortError') {
          state.offlineReason = state.offlineReason || String(err?.message || err);
        }
      }
      activeStreamCtrl = null;
    }
    if (activeStreamHandle) {
      try {
        activeStreamHandle.destroy();
      } catch (err) {
        if (err?.code !== 'ERR_STREAM_DESTROYED') {
          state.offlineReason = state.offlineReason || String(err?.message || err);
        }
      }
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
      try {
        return {
          source: 'manual',
          url: normalizeHttpsEndpointUrl(rawManual, 'controlClient.manualUrl'),
          passive: false,
        };
      } catch {
        return { source: 'none', url: '', passive: false };
      }
    }

    const mode = String(controlClient?.discoveryMode || 'lan').trim().toLowerCase();
    if (mode !== 'disabled' && discovery) {
      const rawCandidates =
        typeof discovery.getCandidates === 'function'
          ? discovery.getCandidates()
          : typeof discovery.getPeers === 'function'
            ? discovery.getPeers()
            : [];
      const matching = (Array.isArray(rawCandidates) ? rawCandidates : [])
        .filter((c) => {
          if (!c || typeof c !== 'object') return false;
          const cNode = String(c.centerNodeId || '').trim();
          const cFp = normalizeFp(c.pubKeyFp);
          const cPort = Number(c.httpsPort);
          const cAddr = formatEndpointHost(c.address);
          return (
            Boolean(cleanCenterNodeId) &&
            cNode === cleanCenterNodeId &&
            Boolean(cleanExpectedFp) &&
            cFp === cleanExpectedFp &&
            Number.isInteger(cPort) &&
            cPort >= 1 &&
            cPort <= 65535 &&
            Boolean(cAddr)
          );
        })
        .sort(
          (a, b) =>
            Number(b.controlEpoch || 0) - Number(a.controlEpoch || 0) ||
            Number(b.lastSeenAt || 0) - Number(a.lastSeenAt || 0)
        );
      if (matching.length > 0) {
        const best = matching[0];
        const hostPart = formatEndpointHost(best.address);
        return {
          source: 'lan',
          url: `https://${hostPart}:${Number(best.httpsPort)}`,
          passive: false,
          candidate: { ...best },
        };
      }
    }

    const rawRegistry = String(controlClient?.registryUrl || '').trim();
    if (rawRegistry) {
      try {
        return {
          source: 'registry',
          url: normalizeHttpsEndpointUrl(rawRegistry, 'controlClient.registryUrl'),
          passive: true,
        };
      } catch {
        return { source: 'none', url: '', passive: false };
      }
    }

    return { source: 'none', url: '', passive: false };
  }

  function getState() {
    return {
      ...state,
      hostRuntimes: state.hostRuntimes.map((r) => ({ ...r })),
      networkDiagnostics: readDiagnostics(),
      resolvedTarget: getResolvedTarget(),
    };
  }

  function scheduleReconnect(myEpoch) {
    if (!running || stopped || myEpoch !== lifecycleEpoch) return;
    clearReconnectTimer();
    const delayMs = computeJitteredBackoffMs(reconnectAttempt, randomFn);
    reconnectAttempt += 1;
    const handle = scheduleFn(() => {
      reconnectTimer = null;
      if (!running || stopped || myEpoch !== lifecycleEpoch) return;
      void connectAndRun(myEpoch);
    }, delayMs);
    handle?.unref?.();
    reconnectTimer = handle;
  }

  function enterOffline(reason, myEpoch, { scheduleRetry = true } = {}) {
    clearHeartbeatTimer();
    abortActiveStream();
    state.connectionState = 'control_offline';
    state.readonlySnapshot = true;
    state.offlineReason = String(reason || 'CONTROL_UNREACHABLE');
    if (scheduleRetry) {
      scheduleReconnect(myEpoch);
    }
  }

  function buildSignedHeaders({ method, path: reqPath, rawBody }) {
    if (!identity?.nodeId || !identity?.privKeyPem) {
      const err = new Error('Missing Thin Client Ed25519 identity');
      err.code = 'NODE_NOT_PAIRED';
      throw err;
    }
    const envelopeEpoch = activeEpoch > 0 ? activeEpoch : state.controlEpoch > 0 ? state.controlEpoch : 1;
    return signEnvelope({
      method,
      path: reqPath,
      rawBody,
      senderNodeId: identity.nodeId,
      targetNodeId: cleanCenterNodeId,
      centerNodeId: cleanCenterNodeId,
      controlEpoch: envelopeEpoch,
      privKeyPem: identity.privKeyPem,
    });
  }

  async function sendSignedJson(targetUrl, method, reqPath, bodyObj = undefined) {
    const rawBody =
      bodyObj === undefined || bodyObj === null
        ? Buffer.alloc(0)
        : Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const envelope = buildSignedHeaders({ method, path: reqPath, rawBody });
    return pinnedHttpsRequest({
      url: targetUrl,
      expectedPubKeyFp: cleanExpectedFp,
      method,
      path: reqPath,
      body: rawBody.length > 0 ? rawBody : undefined,
      envelope,
      timeoutMs: effectiveRequestTimeoutMs,
    });
  }

  function buildHeartbeatPayload() {
    const adapter = resolveAdapter({ hostRegistry, hostAdapter, hostId });
    if (!adapter) {
      throw new Error('No HostAdapter available in HostAdapterRegistry');
    }
    const runtimeStatus = typeof adapter.getRuntimeStatus === 'function' ? adapter.getRuntimeStatus() : {};
    const runtimeAvailable =
      runtimeStatus?.available !== undefined
        ? Boolean(runtimeStatus.available)
        : runtimeStatus?.found !== undefined
          ? Boolean(runtimeStatus.found)
          : true;
    const ttlMs = Math.max(15_000, Math.min(300_000, Math.round(effectiveHeartbeatMs * 3)));
    return {
      nodeId: identity.nodeId,
      hostId: adapter.id,
      displayName: adapter.name || adapter.id,
      dispatchTransport: adapter.capabilities.dispatchTransport,
      uiSurface: adapter.capabilities.uiSurface,
      sidecarControl: adapter.capabilities.sidecarControl,
      pid: Number(pid) || process.pid,
      runtimeAvailable,
      capabilities: { ...adapter.capabilities },
      ttlMs,
      status: 'online',
    };
  }

  function applyStatePayload(body, { markOnline = true } = {}) {
    const srvCenter = String(body?.centerNodeId || '').trim();
    if (!srvCenter || srvCenter !== cleanCenterNodeId) {
      const err = new Error(`CENTER_NODE_MISMATCH: expected ${cleanCenterNodeId}, got ${srvCenter || 'empty'}`);
      err.code = 'CENTER_NODE_MISMATCH';
      throw err;
    }
    const srvEpoch = Number(body?.controlEpoch);
    if (!Number.isInteger(srvEpoch) || srvEpoch < 1) {
      const err = new Error('INVALID_CONTROL_EPOCH');
      err.code = 'INVALID_CONTROL_EPOCH';
      throw err;
    }
    if (state.controlEpoch > 0 && srvEpoch < state.controlEpoch) {
      const err = new Error(`CONTROL_EPOCH_ROLLBACK: received ${srvEpoch} < ${state.controlEpoch}`);
      err.code = 'CONTROL_EPOCH_ROLLBACK';
      throw err;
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
      const err = new Error(healthRes.body?.error || `Health check failed (${healthRes.status})`);
      err.code = healthRes.body?.code || 'HEALTH_CHECK_FAILED';
      throw err;
    }
    const srvCenter = String(healthRes.body.centerNodeId || '').trim();
    if (srvCenter && srvCenter !== cleanCenterNodeId) {
      const err = new Error(`CENTER_NODE_MISMATCH: expected ${cleanCenterNodeId}, got ${srvCenter}`);
      err.code = 'CENTER_NODE_MISMATCH';
      throw err;
    }
    const srvEpoch = Number(healthRes.body.controlEpoch || 0);
    if (Number.isInteger(srvEpoch) && srvEpoch > 0) {
      if (state.controlEpoch > 0 && srvEpoch < state.controlEpoch) {
        const err = new Error(`CONTROL_EPOCH_ROLLBACK: received ${srvEpoch} < ${state.controlEpoch}`);
        err.code = 'CONTROL_EPOCH_ROLLBACK';
        throw err;
      }
      activeEpoch = srvEpoch;
    } else if (Number.isInteger(Number(target?.candidate?.controlEpoch)) && Number(target.candidate.controlEpoch) > 0) {
      const candEpoch = Number(target.candidate.controlEpoch);
      if (state.controlEpoch > 0 && candEpoch < state.controlEpoch) {
        const err = new Error(`CONTROL_EPOCH_ROLLBACK: candidate ${candEpoch} < ${state.controlEpoch}`);
        err.code = 'CONTROL_EPOCH_ROLLBACK';
        throw err;
      }
      activeEpoch = candEpoch;
    } else if (activeEpoch <= 0) {
      activeEpoch = state.controlEpoch > 0 ? state.controlEpoch : 1;
    }
    return healthRes.body;
  }

  async function pullStateWithEpochSync(targetUrl, { markOnline = true } = {}) {
    const statePath = cleanScopeKey
      ? `/v1/state?scopeKey=${encodeURIComponent(cleanScopeKey)}`
      : '/v1/state';
    const minEpoch = state.controlEpoch > 0 ? state.controlEpoch : 1;
    const maxAttempts = state.controlEpoch > 0 ? 4 : 32;
    if (activeEpoch < minEpoch) activeEpoch = minEpoch;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const res = await sendSignedJson(targetUrl, 'GET', statePath);
      if (res.status === 200 && res.body?.ok) {
        applyStatePayload(res.body, { markOnline });
        return;
      }
      if (res.body?.code === 'STALE_CONTROL_EPOCH') {
        activeEpoch += 1;
        continue;
      }
      const err = new Error(res.body?.error || `State sync failed (${res.status})`);
      err.code = res.body?.code || 'STATE_SYNC_FAILED';
      throw err;
    }
    const err = new Error(
      state.controlEpoch > 0
        ? `CONTROL_EPOCH_ROLLBACK_OR_STALE: server rejected epoch >= ${state.controlEpoch}`
        : 'STALE_CONTROL_EPOCH: failed to synchronize controlEpoch'
    );
    err.code = 'STALE_CONTROL_EPOCH';
    throw err;
  }

  async function sendHeartbeat(targetUrl) {
    const payload = buildHeartbeatPayload();
    const res = await sendSignedJson(targetUrl, 'POST', '/v1/clients/heartbeat', payload);
    if (res.status !== 200 || !res.body?.ok) {
      const err = new Error(res.body?.error || `Heartbeat failed (${res.status})`);
      err.code = res.body?.code || 'HEARTBEAT_FAILED';
      throw err;
    }
    return res.body.runtime;
  }

  async function pullState(targetUrl) {
    const statePath = cleanScopeKey
      ? `/v1/state?scopeKey=${encodeURIComponent(cleanScopeKey)}`
      : '/v1/state';
    const res = await sendSignedJson(targetUrl, 'GET', statePath);
    if (res.status !== 200 || !res.body?.ok) {
      const err = new Error(res.body?.error || `State sync failed (${res.status})`);
      err.code = res.body?.code || 'STATE_SYNC_FAILED';
      throw err;
    }
    applyStatePayload(res.body);
  }

  function startHeartbeatLoop(targetUrl, myEpoch) {
    clearHeartbeatTimer();
    const scheduleNext = () => {
      if (!running || stopped || myEpoch !== lifecycleEpoch || state.connectionState !== 'online') return;
      const handle = scheduleFn(async () => {
        heartbeatTimer = null;
        if (!running || stopped || myEpoch !== lifecycleEpoch || state.connectionState !== 'online') return;
        try {
          await sendHeartbeat(targetUrl);
          scheduleNext();
        } catch (err) {
          enterOffline(err?.code || err?.message || 'HEARTBEAT_FAILED', myEpoch);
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

  async function handleEventItem(targetUrl, evtType, evtData) {
    const incomingEpoch = Number(evtData?.controlEpoch);
    if (Number.isInteger(incomingEpoch) && incomingEpoch > 0 && incomingEpoch < state.controlEpoch) {
      const err = new Error(`CONTROL_EPOCH_ROLLBACK: event epoch ${incomingEpoch} < ${state.controlEpoch}`);
      err.code = 'CONTROL_EPOCH_ROLLBACK';
      throw err;
    }
    const seqNum = Number(evtData?.seq);
    if (Number.isInteger(seqNum) && seqNum > lastSeq) {
      lastSeq = seqNum;
    }
    if (evtType === 'resync' || evtType === 'host_runtime_updated' || evtType === 'host_runtime' || evtType === 'binding_updated' || evtType === 'scope_updated') {
      await verifyHealthAndEpoch(targetUrl);
      await pullState(targetUrl);
    }
  }

  async function runSseOnce(targetUrl, myEpoch) {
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
    activeStreamHandle = handle;

    if (handle.status !== 200) {
      handle.destroy();
      const err = new Error(`SSE stream rejected with status ${handle.status}`);
      err.code = handle.status === 403 || handle.status === 409 ? 'STALE_CONTROL_EPOCH' : 'SSE_REJECTED';
      throw err;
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
          const parsed = parseSseBlock(block);
          if (!parsed) return;
          if (parsed.id && Number.isInteger(Number(parsed.id))) {
            lastSeq = Math.max(lastSeq, Number(parsed.id));
          }
          if (parsed.event === 'resync') {
            const incomingEpoch = Number(parsed.data?.controlEpoch);
            if (Number.isInteger(incomingEpoch) && incomingEpoch > 0 && incomingEpoch < state.controlEpoch) {
              const err = new Error(`CONTROL_EPOCH_ROLLBACK: resync epoch ${incomingEpoch} < ${state.controlEpoch}`);
              err.code = 'CONTROL_EPOCH_ROLLBACK';
              throw err;
            }
            if (Number.isInteger(Number(parsed.data?.latestSeq))) {
              lastSeq = Number(parsed.data.latestSeq);
            }
            needsResync = true;
            handle.destroy();
            return;
          }
          await handleEventItem(targetUrl, parsed.event, parsed.data);
        });
        processing.catch((err) => {
          handle.destroy();
          done(reject, err);
        });
      };

      const onData = (chunk) => {
        buffer += chunk.toString('utf8');
        let sepIdx;
        while ((sepIdx = buffer.search(/\r?\n\r?\n/)) >= 0) {
          const block = buffer.slice(0, sepIdx);
          const sepMatch = buffer.slice(sepIdx).match(/^\r?\n\r?\n/);
          buffer = buffer.slice(sepIdx + (sepMatch ? sepMatch[0].length : 2));
          if (block.trim()) enqueue(block);
        }
      };

      const onEnd = () => {
        processing.then(() => done(resolve)).catch((err) => done(reject, err));
      };

      const onError = (err) => {
        if (needsResync) {
          processing.then(() => done(resolve)).catch((pErr) => done(reject, pErr));
          return;
        }
        done(reject, err);
      };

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

    activeStreamCtrl = null;
    activeStreamHandle = null;

    if (!running || stopped || myEpoch !== lifecycleEpoch) return;
    if (needsResync) {
      await verifyHealthAndEpoch(targetUrl);
      await pullState(targetUrl);
      return;
    }
    const err = new Error('Control SSE stream disconnected');
    err.code = 'SSE_DISCONNECTED';
    throw err;
  }

  async function runPollOnce(targetUrl, myEpoch) {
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
    if (!running || stopped || myEpoch !== lifecycleEpoch) return;
    if (res.status !== 200 || !res.body?.ok) {
      const code = res.body?.code || `POLL_HTTP_${res.status}`;
      if (code === 'STALE_CONTROL_EPOCH') {
        activeEpoch = (state.controlEpoch > 0 ? state.controlEpoch : activeEpoch) + 1;
        await pullStateWithEpochSync(targetUrl);
        return;
      }
      const err = new Error(res.body?.error || `Poll failed (${res.status})`);
      err.code = code;
      throw err;
    }
    if (res.body.resync) {
      await verifyHealthAndEpoch(targetUrl);
      await pullState(targetUrl);
      if (Number.isInteger(Number(res.body.latestSeq))) {
        lastSeq = Number(res.body.latestSeq);
      }
      return;
    }
    if (Number.isInteger(Number(res.body.latestSeq)) && Number(res.body.latestSeq) > lastSeq) {
      lastSeq = Number(res.body.latestSeq);
    }
    const evts = Array.isArray(res.body.events) ? res.body.events : [];
    for (const evt of evts) {
      await handleEventItem(targetUrl, evt?.type || 'message', evt?.data || evt);
    }
  }

  async function runEventLoop(targetUrl, myEpoch) {
    let mode = preferredEventMode;
    while (running && !stopped && myEpoch === lifecycleEpoch && state.connectionState === 'online') {
      try {
        if (mode === 'sse') {
          await runSseOnce(targetUrl, myEpoch);
        } else {
          await runPollOnce(targetUrl, myEpoch);
        }
      } catch (err) {
        if (!running || stopped || myEpoch !== lifecycleEpoch) return;
        const code = err?.code || '';
        if (mode === 'sse' && code === 'SSE_REJECTED') {
          mode = 'poll';
          continue;
        }
        enterOffline(code || err?.message || 'CONTROL_UNREACHABLE', myEpoch);
        return;
      }
    }
  }

  async function connectAndRun(myEpoch) {
    if (!running || stopped || myEpoch !== lifecycleEpoch) return;
    const target = getResolvedTarget();
    if (!target.url || target.passive) {
      enterOffline(target.passive ? 'REGISTRY_PASSIVE_ONLY' : 'NO_CONTROL_TARGET', myEpoch);
      return;
    }
    if (!cleanExpectedFp || !cleanCenterNodeId) {
      enterOffline('MISSING_TRUST_PIN', myEpoch);
      return;
    }

    try {
      await verifyHealthAndEpoch(target.url, target);
      await pullStateWithEpochSync(target.url, { markOnline: false });
      await sendHeartbeat(target.url);
      await pullState(target.url);
      if (!running || stopped || myEpoch !== lifecycleEpoch) return;
      reconnectAttempt = 0;
      startHeartbeatLoop(target.url, myEpoch);
      void runEventLoop(target.url, myEpoch);
    } catch (err) {
      if (!running || stopped || myEpoch !== lifecycleEpoch) return;
      if (err?.code === 'STALE_CONTROL_EPOCH') {
        try {
          await verifyHealthAndEpoch(target.url);
        } catch (healthErr) {
          enterOffline(healthErr?.code || healthErr?.message || 'STALE_CONTROL_EPOCH', myEpoch);
          return;
        }
      }
      enterOffline(err?.code || err?.message || 'CONTROL_UNREACHABLE', myEpoch);
    }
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
    lifecycleEpoch += 1;
    clearReconnectTimer();
    clearHeartbeatTimer();
    abortActiveStream();
  }

  return {
    start,
    stop,
    getState,
    getResolvedTarget,
  };
}
