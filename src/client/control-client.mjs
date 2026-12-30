import { pinnedHttpsRequest, pinnedHttpsStreamRequest } from '../control/tls-pin.mjs';
import { signEnvelope } from '../shared/cluster/envelope.mjs';
import { getDefaultHostRegistry, getHostAdapter } from '../shared/hosts/index.mjs';
import { DEFAULT_WRITE_TIMEOUT_MS, createControlClientMutations } from './control-client-mutations.mjs';
import { applyBareDirectoryMutation } from './control-client-directory.mjs';
import { sendStateGetWithEpochRecovery, syncEpochViaHealth } from './control-client-epoch.mjs';
import {
  abortStreamResources, buildClientEventsPath, buildClientHeartbeatPayload, buildClientSnapshotState,
  commitValidatedStateHeader, computeJitteredBackoffMs, consumeSseStream, createBoundedScopeCache,
  createInitialClientState, createInitialDirectoryState, executeCliDispatchOnce,
  executeResyncWithFenceBackoff, extractDirectoryPayload, extractScopePayload, failWithCode,
  mergeHostRuntimeEntry, normalizeFp, normalizeScopeKeyInput, parseNonNegativeSeq, readStreamErrorBody,
  resolveAgentLivenessInvalidation, resolveClientHostAdapter, resolveControlTarget,
  sendSignedClientRequest, syncHealthWithEpochGuard, toPositiveNumber, validateStateHeaderPayload,
} from './control-client-state.mjs';

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_TIMEOUT_MS = 20_000;
const RESYNC_EVENT_TYPES = new Set(['resync', 'host_runtime_updated', 'host_runtime', 'binding_updated', 'scope_updated']);

const resolveAdapter = ({ hostRegistry, hostAdapter, hostId }) =>
  resolveClientHostAdapter({ hostRegistry, hostAdapter, hostId, getDefaultHostRegistry, getHostAdapter });

/**
 * Create a Thin Client real-time subscription and heartbeat runtime.
 * Connects strictly over pinned HTTPS (`pinnedHttpsRequest` / `pinnedHttpsStreamRequest`),
 * validates `centerNodeId`, `pubKeyFp`, and monotonic `controlEpoch`, and fails closed
 * into `control_offline` with exponential backoff (`1s -> 2s -> 5s -> 15s`) on disconnect.
 */
export function createControlClient({
  identity = null, centerNodeId = '', expectedPubKeyFp = '', controlClient = {}, hostRegistry = null,
  hostAdapter = null, hostId = '', discovery = null, scopeKey = '', eventMode = 'sse',
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  writeTimeoutMs = DEFAULT_WRITE_TIMEOUT_MS, pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
  scheduleFn = setTimeout, clearScheduleFn = clearTimeout, randomFn = Math.random, pid = process.pid,
  onStateInvalidated = null,
} = {}) {
  const cleanCenterNodeId = String(centerNodeId || '').trim();
  const cleanExpectedFp = normalizeFp(expectedPubKeyFp || controlClient?.expectedPubKeyFp || '');
  const effectiveHeartbeatMs = toPositiveNumber(heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS);
  const effectiveRequestTimeoutMs = toPositiveNumber(requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
  const effectiveWriteTimeoutMs = toPositiveNumber(writeTimeoutMs, DEFAULT_WRITE_TIMEOUT_MS);
  const effectivePollTimeoutMs = toPositiveNumber(pollTimeoutMs, DEFAULT_POLL_TIMEOUT_MS, true);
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
  let fencedBackoffAttempt = 0;
  let fencedBackoffHandle = null;
  let fencedPendingConfirm = false;
  let heartbeatTimer = null;
  let activeStreamCtrl = null;
  let activeStreamHandle = null;
  let cacheGeneration = 0;
  let globalInvalidationGen = 0;
  let bareInvalidationGen = 0;
  let bareRequestSeq = 0;
  let bareCompletedSeq = 0;
  let bareDirectoryHash = '';
  let bareDirectoryInFlight = null;

  let directory = createInitialDirectoryState();
  const scopeCache = createBoundedScopeCache();
  const scopeInvalidationGen = new Map();
  const scopeRequestSeqMap = new Map();
  const scopeCompletedSeqMap = new Map();
  const eventListeners = new Set();

  function subscribeEvents(fn) {
    if (typeof fn !== 'function') return () => {};
    eventListeners.add(fn);
    return () => { eventListeners.delete(fn); };
  }
  function notifyEventListeners(evt) {
    for (const fn of [...eventListeners]) {
      try { fn(evt); }
      catch (err) { if (process.env.GTD_DEBUG === '1') console.error('[control-client] event listener error:', err); }
    }
  }

  const captureInvalidationToken = (sk) => ({
    globalGen: globalInvalidationGen,
    scopeGen: sk ? scopeInvalidationGen.get(sk) || 0 : 0,
    bareGen: bareInvalidationGen,
  });
  const isInvalidatedSince = (sk, token) =>
    sk
      ? globalInvalidationGen !== token.globalGen || (scopeInvalidationGen.get(sk) || 0) !== token.scopeGen
      : bareInvalidationGen !== token.bareGen;

  const isLifecycleAlive = (myEpoch) => running && !stopped && myEpoch === lifecycleEpoch;
  const isConnAlive = (myEpoch, myConnEpoch) =>
    running && !stopped && myEpoch === lifecycleEpoch && myConnEpoch === connEpoch;
  const captureEpochGuard = (myEpoch, myConnEpoch, reqEpoch = myEpoch ?? lifecycleEpoch, reqConn = myConnEpoch ?? connEpoch) =>
    () => !stopped && reqEpoch === lifecycleEpoch && reqConn === connEpoch && (myEpoch === undefined || running);

  const state = createInitialClientState(cleanCenterNodeId);

  const clearReconnectTimer = () => { if (reconnectTimer !== null) { clearScheduleFn(reconnectTimer); reconnectTimer = null; } };
  const clearFencedBackoff = () => { fencedPendingConfirm = false; fencedBackoffHandle?.cancel?.(); fencedBackoffHandle = null; };
  const clearHeartbeatTimer = () => { if (heartbeatTimer !== null) { clearScheduleFn(heartbeatTimer); heartbeatTimer = null; } };

  function abortActiveStream() {
    const errReason = abortStreamResources(activeStreamCtrl, activeStreamHandle);
    if (errReason && !state.offlineReason) state.offlineReason = errReason;
    activeStreamCtrl = null;
    activeStreamHandle = null;
  }

  function readDiagnostics() {
    if (!discovery || typeof discovery.getDiagnostics !== 'function') return state.networkDiagnostics;
    const list = discovery.getDiagnostics();
    return Array.isArray(list) ? list.map((d) => ({ ...d })) : [];
  }

  const getResolvedTarget = () =>
    resolveControlTarget({ controlClient, discovery, cleanCenterNodeId, cleanExpectedFp });

  const projectSnapshot = (scopeValue, scopeKeyValue) =>
    buildClientSnapshotState({
      state, directory, scope: scopeValue, activeScopeKey: scopeKeyValue,
      localNodeId: identity?.nodeId || '', networkDiagnostics: readDiagnostics(), resolvedTarget: getResolvedTarget(),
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
    bareInvalidationGen += 1;
    globalInvalidationGen += 1;
    bareDirectoryInFlight = null;
    clearHeartbeatTimer();
    clearFencedBackoff();
    abortActiveStream();
    activeEpoch = state.controlEpoch > 0 ? state.controlEpoch : 0;
    state.connectionState = 'control_offline';
    state.readonlySnapshot = true;
    state.offlineReason = String(reason || 'CONTROL_UNREACHABLE');
    notifyEventListeners({ type: 'control_offline', data: { reason: state.offlineReason }, seq: null });
    if (scheduleRetry) scheduleReconnect(myEpoch);
  }

  const getEnvelopeEpoch = () => (activeEpoch > 0 ? activeEpoch : state.controlEpoch > 0 ? state.controlEpoch : 1);

  const buildSignedHeaders = ({ method, path: reqPath, rawBody }) => {
    if (!identity?.nodeId || !identity?.privKeyPem) throw failWithCode('NODE_NOT_PAIRED', 'Missing Thin Client Ed25519 identity');
    return signEnvelope({
      method, path: reqPath, rawBody, senderNodeId: identity.nodeId,
      targetNodeId: cleanCenterNodeId, centerNodeId: cleanCenterNodeId, controlEpoch: getEnvelopeEpoch(), privKeyPem: identity.privKeyPem,
    });
  };

  const sendSignedJson = (targetUrl, method, reqPath, bodyObj = undefined) =>
    sendSignedClientRequest({
      targetUrl, method, reqPath, bodyObj, identity, cleanCenterNodeId, cleanExpectedFp,
      envelopeEpoch: getEnvelopeEpoch(), timeoutMs: effectiveRequestTimeoutMs,
    });

  const buildHeartbeatPayload = (opts = {}) =>
    buildClientHeartbeatPayload({
      adapter: resolveAdapter({ hostRegistry, hostAdapter, hostId }),
      identity, effectiveHeartbeatMs, pid, activePanes: opts?.activePanes,
    });

  const assertValidStateHeader = (body) =>
    validateStateHeaderPayload(body, { cleanCenterNodeId, currentControlEpoch: state.controlEpoch });

  const commitStateHeader = (validated) => {
    if (validated?.clusterRole !== undefined) fencedPendingConfirm = false;
    activeEpoch = commitValidatedStateHeader(state, validated, onStateInvalidated);
  };

  const isOnlineMarkAllowed = (markOnline) =>
    Boolean(markOnline) && running && !stopped && state.connectionState === 'online';

  function applyStatePayload(
    body,
    { requestedScopeKey = '', isBare = false, updateActiveScope = true, markOnline = true, validatedHeader = null } = {}
  ) {
    commitStateHeader(validatedHeader || assertValidStateHeader(body));
    directory = extractDirectoryPayload(body, directory, { isBare });
    if (isBare && directory.directoryHash) bareDirectoryHash = directory.directoryHash;
    if (!isBare && requestedScopeKey) {
      const nextScope = extractScopePayload(body, requestedScopeKey);
      scopeCache.set(requestedScopeKey, { scopeKey: requestedScopeKey, scope: nextScope, directoryHash: String(body?.directoryHash || ''), syncedAt: Date.now() });
      if (updateActiveScope && requestedScopeKey === activeScopeKey) state.scope = nextScope;
    }
    if (isOnlineMarkAllowed(markOnline)) {
      state.lastSyncedAt = Date.now();
      state.connectionState = 'online';
      state.readonlySnapshot = false;
      state.offlineReason = '';
    }
  }

  const verifyHealthAndEpoch = (targetUrl, target = null, { myEpoch, myConnEpoch } = {}) => syncHealthWithEpochGuard({
    syncFn: () => syncEpochViaHealth({ targetUrl, cleanExpectedFp, timeoutMs: effectiveRequestTimeoutMs, cleanCenterNodeId, currentControlEpoch: state.controlEpoch, activeEpoch, target }),
    isGuardAlive: captureEpochGuard(myEpoch, myConnEpoch),
    getControlEpoch: () => state.controlEpoch,
    commitActiveEpoch: (v) => { activeEpoch = v; },
  });

  const buildStatePath = (sk = activeScopeKey) => (sk ? `/v1/state?scopeKey=${encodeURIComponent(sk)}` : '/v1/state');

  const sendStateGetWithEpochSync = (targetUrl, statePath, { myEpoch, myConnEpoch } = {}) => {
    const isGuardAlive = captureEpochGuard(myEpoch, myConnEpoch);
    return sendStateGetWithEpochRecovery({
      targetUrl, statePath, sendSignedJson,
      getMinEpoch: () => (state.controlEpoch > 0 ? state.controlEpoch : 1),
      getActiveEpoch: () => activeEpoch,
      setActiveEpoch: (v) => { if (isGuardAlive()) activeEpoch = v; },
      syncHealthFn: (url) => verifyHealthAndEpoch(url, null, { myEpoch, myConnEpoch }),
      isAlive: isGuardAlive,
    });
  };

  async function ensureBareDirectory(
    targetUrl,
    responseDirectoryHash,
    { markOnline = true, myEpoch, myConnEpoch, callerInvalidated = null } = {}
  ) {
    const cleanHash = typeof responseDirectoryHash === 'string' ? responseDirectoryHash.trim() : '';
    const isCallerBlocked = () =>
      stopped || Boolean(callerInvalidated?.()) || (myEpoch !== undefined && !isConnAlive(myEpoch, myConnEpoch));
    if (!cleanHash || (directory._bareLoaded && bareDirectoryHash === cleanHash) || isCallerBlocked()) return;
    const entryGen = captureInvalidationToken('');
    if (bareDirectoryInFlight && bareDirectoryInFlight.targetUrl === targetUrl) {
      await bareDirectoryInFlight.promise.catch(() => {});
      if (isCallerBlocked() || isInvalidatedSince('', entryGen)) return;
      if (directory._bareLoaded && bareDirectoryHash === cleanHash) return;
    }
    const startGen = captureInvalidationToken('');
    const myBareSeq = ++bareRequestSeq;
    const p = (async () => {
      const bareBody = await sendStateGetWithEpochSync(targetUrl, '/v1/state', { myEpoch, myConnEpoch });
      if (!bareBody || isCallerBlocked()) return;
      const validatedHeader = assertValidStateHeader(bareBody);
      if (isCallerBlocked() || isInvalidatedSince('', startGen) || myBareSeq < bareCompletedSeq) return;
      bareCompletedSeq = myBareSeq;
      // Bare directory refresh NEVER clears active state.scope.
      applyStatePayload(bareBody, {
        isBare: true, updateActiveScope: false, markOnline: isOnlineMarkAllowed(markOnline), validatedHeader,
      });
    })();
    const entry = { targetUrl, targetHash: cleanHash, promise: p };
    bareDirectoryInFlight = entry;
    try { await p; }
    finally { if (bareDirectoryInFlight === entry) bareDirectoryInFlight = null; }
  }

  function handlePullInvalidScope(sk, startGen, myScopeSeq) {
    if (!sk) return;
    if (myScopeSeq !== null && (myScopeSeq < (scopeCompletedSeqMap.get(sk) || 0) || isInvalidatedSince(sk, startGen))) {
      return;
    }
    if (myScopeSeq !== null) scopeCompletedSeqMap.set(sk, myScopeSeq);
    scopeCache.delete(sk);
    if (sk === activeScopeKey) state.scope = null;
  }

  function beginPullRequest() {
    const reqScope = activeScopeKey;
    const startGen = captureInvalidationToken(reqScope);
    const myBareSeq = !reqScope ? ++bareRequestSeq : null;
    const myScopeSeq = reqScope ? (scopeRequestSeqMap.get(reqScope) || 0) + 1 : null;
    if (myScopeSeq !== null) scopeRequestSeqMap.set(reqScope, myScopeSeq);
    return { reqScope, startGen, myBareSeq, myScopeSeq };
  }

  async function finalizePulledState(targetUrl, body, reqScope, startGen, { markOnline = true, myEpoch, myConnEpoch, myBareSeq = null, myScopeSeq = null } = {}) {
    const isDead = () => stopped || (myEpoch !== undefined && !isConnAlive(myEpoch, myConnEpoch));
    if (!body || isDead()) return;
    const validatedHeader = assertValidStateHeader(body);
    if (isDead() || isInvalidatedSince(reqScope, startGen)) return;
    const isBare = !reqScope;
    if (isBare && myBareSeq !== null) {
      if (myBareSeq < bareCompletedSeq) return;
      bareCompletedSeq = myBareSeq;
    } else if (!isBare && myScopeSeq !== null) {
      if (myScopeSeq < (scopeCompletedSeqMap.get(reqScope) || 0)) return;
      scopeCompletedSeqMap.set(reqScope, myScopeSeq);
    }
    applyStatePayload(body, {
      requestedScopeKey: reqScope, isBare, updateActiveScope: reqScope === activeScopeKey,
      markOnline: isOnlineMarkAllowed(markOnline), validatedHeader,
    });
    if (!isBare && !isDead() && !isInvalidatedSince(reqScope, startGen)) {
      await ensureBareDirectory(targetUrl, body.directoryHash, {
        markOnline, myEpoch, myConnEpoch, callerInvalidated: () => isInvalidatedSince('', startGen),
      });
    }
  }

  async function pullStateWithEpochSync(targetUrl, { markOnline = true, myEpoch, myConnEpoch } = {}) {
    const { reqScope, startGen, myBareSeq, myScopeSeq } = beginPullRequest();
    try {
      const body = await sendStateGetWithEpochSync(targetUrl, buildStatePath(reqScope), { myEpoch, myConnEpoch });
      await finalizePulledState(targetUrl, body, reqScope, startGen, { markOnline, myEpoch, myConnEpoch, myBareSeq, myScopeSeq });
    } catch (err) {
      if (err?.code === 'INVALID_SCOPE_KEY') handlePullInvalidScope(reqScope, startGen, myScopeSeq);
      throw err;
    }
  }

  async function pullState(targetUrl, { myEpoch, myConnEpoch } = {}) {
    if (myEpoch !== undefined && !isConnAlive(myEpoch, myConnEpoch)) return;
    const { reqScope, startGen, myBareSeq, myScopeSeq } = beginPullRequest();
    const res = await sendSignedJson(targetUrl, 'GET', buildStatePath(reqScope));
    if (myEpoch !== undefined && !isConnAlive(myEpoch, myConnEpoch)) return;
    if (res.status !== 200 || !res.body?.ok) {
      const code = res.body?.code || 'STATE_SYNC_FAILED';
      if (code === 'INVALID_SCOPE_KEY') handlePullInvalidScope(reqScope, startGen, myScopeSeq);
      throw failWithCode(code, res.body?.error || `State sync failed (${res.status})`);
    }
    await finalizePulledState(targetUrl, res.body, reqScope, startGen, {
      markOnline: true, myEpoch, myConnEpoch, myBareSeq, myScopeSeq,
    });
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
    const startGen = captureInvalidationToken(targetScopeKey);
    const mySeq = (scopeRequestSeqMap.get(targetScopeKey) || 0) + 1;
    scopeRequestSeqMap.set(targetScopeKey, mySeq);

    let body;
    try {
      body = await sendStateGetWithEpochSync(targetUrl, buildStatePath(targetScopeKey));
    } catch (err) {
      if (err?.code === 'INVALID_SCOPE_KEY') {
        const prevCompletedSeq = scopeCompletedSeqMap.get(targetScopeKey) || 0;
        if (mySeq >= prevCompletedSeq && !isInvalidatedSince(targetScopeKey, startGen)) {
          scopeCompletedSeqMap.set(targetScopeKey, mySeq);
          scopeCache.delete(targetScopeKey);
          if ((expectedSetGen === null || expectedSetGen === activeScopeGeneration) && activeScopeKey === targetScopeKey) {
            state.scope = null;
          }
        }
      }
      throw err;
    }
    if (!body) return projectSnapshot(scopeCache.get(targetScopeKey)?.scope ?? null, targetScopeKey);
    const validatedHeader = assertValidStateHeader(body);
    const prevCompletedSeq = scopeCompletedSeqMap.get(targetScopeKey) || 0;
    const invalidated = isInvalidatedSince(targetScopeKey, startGen);
    if (mySeq < prevCompletedSeq || invalidated) {
      if (invalidated && updateActiveState && expectedSetGen === activeScopeGeneration && activeScopeKey === targetScopeKey) {
        state.scope = scopeCache.get(targetScopeKey)?.scope ?? null;
      }
      return projectSnapshot(scopeCache.get(targetScopeKey)?.scope ?? null, targetScopeKey);
    }

    commitStateHeader(validatedHeader);
    scopeCompletedSeqMap.set(targetScopeKey, mySeq);
    directory = extractDirectoryPayload(body, directory, { isBare: false });

    const nextScope = extractScopePayload(body, targetScopeKey);
    scopeCache.set(targetScopeKey, {
      scopeKey: targetScopeKey,
      scope: nextScope,
      directoryHash: String(body?.directoryHash || ''),
      syncedAt: Date.now(),
      seq: mySeq,
    });
    await ensureBareDirectory(targetUrl, body?.directoryHash, {
      markOnline: state.connectionState === 'online',
      callerInvalidated: () => isInvalidatedSince('', startGen),
    });

    const postInvalidated = isInvalidatedSince(targetScopeKey, startGen);
    if (postInvalidated || mySeq < (scopeCompletedSeqMap.get(targetScopeKey) || 0)) {
      if (postInvalidated && updateActiveState && expectedSetGen === activeScopeGeneration && activeScopeKey === targetScopeKey) {
        state.scope = scopeCache.get(targetScopeKey)?.scope ?? null;
      }
      return projectSnapshot(scopeCache.get(targetScopeKey)?.scope ?? null, targetScopeKey);
    }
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
          state.scope = scopeCache.get(targetScopeKey)?.scope ?? null;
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
  async function ackPendingDispatch({ eventKey, deliveryId, conversationId, sessionId, hostId: reqHostId, status, success, detail } = {}) {
    const adapter = resolveAdapter({ hostRegistry, hostAdapter, hostId: reqHostId || hostId });
    return await postControlAction('/v1/dispatches/ack', {
      nodeId: identity?.nodeId || '', eventKey, deliveryId, conversationId, ...(sessionId ? { sessionId } : {}),
      hostId: String(reqHostId || adapter?.id || '').trim(), ...(status !== undefined ? { status } : {}),
      success: Boolean(success), ...(detail !== undefined ? { detail } : {}),
    }, 'ACK_FAILED');
  }
  const runCliDispatchOnce = ({ scopeKey: reqScopeKey, conversationId, paneId, env = process.env, execFn = null } = {}) =>
    executeCliDispatchOnce({
      adapter: resolveAdapter({ hostRegistry, hostAdapter, hostId }), scopeKey: reqScopeKey,
      conversationId, paneId, env, execFn, claimFn: claimPendingDispatch, ackFn: ackPendingDispatch,
    });

  const invalidateSingleScope = (sk) => { scopeCache.delete(sk); scopeInvalidationGen.set(sk, (scopeInvalidationGen.get(sk) || 0) + 1); };

  function invalidateCaches(type, evtData = null) {
    if (type === 'agent_liveness') {
      const { scopeKeys, hasExplicitScopes, scopeKey: invScope } = resolveAgentLivenessInvalidation(evtData);
      if (hasExplicitScopes) { for (const sk of scopeKeys) invalidateSingleScope(sk); }
      else { scopeCache.clear(); globalInvalidationGen += 1; }
      cacheGeneration += 1;
      onStateInvalidated?.({ type, scopeKey: invScope, scopeKeys, cacheGeneration });
      return { scopeKeys, hasExplicitScopes };
    }
    const rawScope = evtData && typeof evtData === 'object' ? String(evtData.scopeKey || '').trim() : '';
    const normScope = rawScope ? normalizeScopeKeyInput(rawScope) : '';
    if ((type === 'scope_updated' || type === 'binding_updated') && normScope) invalidateSingleScope(normScope);
    else { scopeCache.clear(); globalInvalidationGen += 1; }
    // Force bare GET /v1/state revalidation on invalidation so non-hash fields (auth/avatars/scopeGaps) refresh.
    bareDirectoryHash = ''; bareDirectoryInFlight = null; bareInvalidationGen += 1; cacheGeneration += 1;
    onStateInvalidated?.({ type, scopeKey: normScope, cacheGeneration });
    return null;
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

  const buildEventsPath = (mode) => buildClientEventsPath({
    mode, lastSeq, instanceBootId: state.instanceBootId, saltEpoch: state.saltEpoch, effectivePollTimeoutMs,
  });

  async function resyncAndPull(targetUrl, type, evtData, myEpoch, myConnEpoch) {
    invalidateCaches(type, evtData);
    await verifyHealthAndEpoch(targetUrl, null, { myEpoch, myConnEpoch });
    if (myEpoch !== undefined && !isConnAlive(myEpoch, myConnEpoch)) return false;
    await pullState(targetUrl, { myEpoch, myConnEpoch });
    return myEpoch === undefined || isConnAlive(myEpoch, myConnEpoch);
  }

  const handleResyncEvent = (targetUrl, resyncData, seqOverride, myEpoch, myConnEpoch, onAfterPull = null) =>
    executeResyncWithFenceBackoff({
      resyncData, seqOverride, getLastSeq: () => lastSeq, onAfterPull,
      resyncAndPull: () => resyncAndPull(targetUrl, 'resync', resyncData, myEpoch, myConnEpoch),
      isAlive: () => isConnAlive(myEpoch, myConnEpoch) && state.connectionState === 'online',
      isFenced: () => state.clusterRole !== 'center' || fencedPendingConfirm,
      onFencedResync: () => { fencedPendingConfirm = true; },
      nextDelayMs: () => computeJitteredBackoffMs(fencedBackoffAttempt++, randomFn),
      resetBackoff: () => { fencedBackoffAttempt = 0; },
      scheduleFn, clearScheduleFn, setBackoffHandle: (h) => { fencedBackoffHandle = h; },
      onWakeup: async () => { await verifyHealthAndEpoch(targetUrl, null, { myEpoch, myConnEpoch }); if (isConnAlive(myEpoch, myConnEpoch)) await pullState(targetUrl, { myEpoch, myConnEpoch }); },
      notifyResync: (seq) => notifyEventListeners({ type: 'resync', data: null, seq }),
    });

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
    if (evtType === 'agent_liveness') {
      const { scopeKeys, hasExplicitScopes } = invalidateCaches(evtType, evtData);
      if (activeScopeKey && (!hasExplicitScopes || scopeKeys.includes(activeScopeKey))) {
        await pullState(targetUrl, { myEpoch, myConnEpoch });
      }
    } else if (RESYNC_EVENT_TYPES.has(evtType)) {
      await resyncAndPull(targetUrl, evtType, evtData, myEpoch, myConnEpoch);
    }
    if (myEpoch === undefined || isConnAlive(myEpoch, myConnEpoch)) {
      notifyEventListeners({ type: evtType, data: evtData, seq: seqNum });
    }
  }

  async function runSseOnce(targetUrl, myEpoch, myConnEpoch) {
    const reqPath = buildEventsPath('sse');
    const envelope = buildSignedHeaders({ method: 'GET', path: reqPath, rawBody: Buffer.alloc(0) });
    const streamAc = new AbortController();
    activeStreamCtrl = streamAc;

    const handle = await pinnedHttpsStreamRequest({
      url: targetUrl, expectedPubKeyFp: cleanExpectedFp, method: 'GET', path: reqPath,
      envelope, timeoutMs: effectiveRequestTimeoutMs, signal: streamAc.signal,
    });
    if (!isConnAlive(myEpoch, myConnEpoch)) { handle.destroy(); return; }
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

    const { needsResync, resyncData } = await consumeSseStream({
      handle, getControlEpoch: () => state.controlEpoch, isAlive: () => isConnAlive(myEpoch, myConnEpoch),
      onSeq: (seqVal, { force = false } = {}) => { lastSeq = force ? seqVal : Math.max(lastSeq, seqVal); },
      onEvent: (evtType, evtData) => handleEventItem(targetUrl, evtType, evtData, myEpoch, myConnEpoch),
    });

    if (activeStreamCtrl === streamAc) activeStreamCtrl = null;
    if (activeStreamHandle === handle) activeStreamHandle = null;

    if (!isConnAlive(myEpoch, myConnEpoch)) return;
    if (needsResync) { await handleResyncEvent(targetUrl, resyncData, undefined, myEpoch, myConnEpoch); return; }
    throw failWithCode('SSE_DISCONNECTED', 'Control SSE stream disconnected');
  }

  async function runPollOnce(targetUrl, myEpoch, myConnEpoch) {
    const reqPath = buildEventsPath('poll');
    const envelope = buildSignedHeaders({ method: 'GET', path: reqPath, rawBody: Buffer.alloc(0) });
    const pollAc = new AbortController();
    activeStreamCtrl = pollAc;
    let res;
    try {
      res = await pinnedHttpsRequest({
        url: targetUrl, expectedPubKeyFp: cleanExpectedFp, method: 'GET', path: reqPath,
        envelope, timeoutMs: Math.max(effectiveRequestTimeoutMs, effectivePollTimeoutMs + 5000),
        signal: pollAc.signal,
      });
    } finally {
      if (activeStreamCtrl === pollAc) activeStreamCtrl = null;
    }
    if (!isConnAlive(myEpoch, myConnEpoch)) return;
    if (res.status !== 200 || !res.body?.ok) {
      const code = res.body?.code || `POLL_HTTP_${res.status}`;
      if (code === 'STALE_CONTROL_EPOCH') {
        await verifyHealthAndEpoch(targetUrl, null, { myEpoch, myConnEpoch });
        if (isConnAlive(myEpoch, myConnEpoch)) await pullStateWithEpochSync(targetUrl, { markOnline: true, myEpoch, myConnEpoch });
        return;
      }
      if (res.status === 409 && (code === 'CONTROL_FENCED' || code === 'SPLIT_BRAIN_CONFLICT')) {
        return handleResyncEvent(targetUrl, { reason: code.toLowerCase() }, undefined, myEpoch, myConnEpoch);
      }
      throw failWithCode(code, res.body?.error || `Poll failed (${res.status})`);
    }
    if (res.body.resync) {
      const nextLatestSeq = parseNonNegativeSeq(res.body.latestSeq);
      await handleResyncEvent(targetUrl, res.body, nextLatestSeq, myEpoch, myConnEpoch, () => {
        if (nextLatestSeq !== null) lastSeq = nextLatestSeq;
      });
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
        if (mode === 'sse') await runSseOnce(targetUrl, myEpoch, myConnEpoch);
        else await runPollOnce(targetUrl, myEpoch, myConnEpoch);
      } catch (err) {
        if (!isConnAlive(myEpoch, myConnEpoch)) return;
        const code = err?.code || '';
        if (mode === 'sse' && (code === 'SSE_REJECTED' || code === 'INVALID_MODE')) { mode = 'poll'; continue; }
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
    if (!target.url || target.passive) return enterOffline(target.passive ? 'REGISTRY_PASSIVE_ONLY' : 'NO_CONTROL_TARGET', myEpoch, myConnEpoch);
    if (!cleanExpectedFp || !cleanCenterNodeId) return enterOffline('MISSING_TRUST_PIN', myEpoch, myConnEpoch);

    try {
      await verifyHealthAndEpoch(target.url, target, { myEpoch, myConnEpoch });
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      await pullStateWithEpochSync(target.url, { markOnline: false, myEpoch, myConnEpoch });
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      const runtime = await sendHeartbeat(target.url);
      if (!isConnAlive(myEpoch, myConnEpoch)) return;
      state.hostRuntimes = mergeHostRuntimeEntry(state.hostRuntimes, runtime);
      state.lastSyncedAt = Date.now();
      state.connectionState = 'online'; state.readonlySnapshot = false; state.offlineReason = '';
      connecting = false; reconnectAttempt = 0; fencedBackoffAttempt = 0; fencedPendingConfirm = false;
      startHeartbeatLoop(target.url, myEpoch, myConnEpoch);
      void runEventLoop(target.url, myEpoch, myConnEpoch);
      notifyEventListeners({ type: 'control_online', data: { centerNodeId: cleanCenterNodeId, controlEpoch: state.controlEpoch }, seq: lastSeq });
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
    bareInvalidationGen += 1;
    globalInvalidationGen += 1;
    bareDirectoryInFlight = null;
    lifecycleEpoch += 1;
    connEpoch += 1;
    clearReconnectTimer();
    clearHeartbeatTimer();
    clearFencedBackoff();
    abortActiveStream();
    notifyEventListeners({ type: 'control_offline', data: { reason: 'STOPPED' }, seq: null });
  }

  function commitMutationState({ targetScopeKey, nextScope, hasScopeField, directoryHash, nextDirectory = null, validatedHeader }) {
    if (stopped || state.connectionState !== 'online') return;
    if (validatedHeader) commitStateHeader(validatedHeader);
    let nextSeq = null;
    if (targetScopeKey) {
      scopeInvalidationGen.set(targetScopeKey, (scopeInvalidationGen.get(targetScopeKey) || 0) + 1);
      nextSeq = (scopeRequestSeqMap.get(targetScopeKey) || 0) + 1;
      scopeRequestSeqMap.set(targetScopeKey, nextSeq);
      scopeCompletedSeqMap.set(targetScopeKey, nextSeq);
    } else {
      globalInvalidationGen += 1;
    }
    cacheGeneration += 1;
    if (targetScopeKey && nextScope) {
      scopeCache.set(targetScopeKey, { scopeKey: targetScopeKey, scope: nextScope, directoryHash, syncedAt: Date.now(), seq: nextSeq });
      if (targetScopeKey === activeScopeKey) state.scope = nextScope;
    } else if (targetScopeKey && hasScopeField) {
      scopeCache.delete(targetScopeKey);
      if (targetScopeKey === activeScopeKey) state.scope = null;
    }
    ({ directory, bareDirectoryHash } = applyBareDirectoryMutation({
      nextDirectory, currentDirectory: directory, currentBareHash: bareDirectoryHash, directoryHash,
      bumpBareGuards: () => { bareInvalidationGen += 1; bareCompletedSeq = ++bareRequestSeq; bareDirectoryInFlight = null; },
      clearBareStaleHash: () => { bareDirectoryInFlight = null; bareInvalidationGen += 1; },
    }));
    state.lastSyncedAt = Date.now();
    onStateInvalidated?.({ type: 'mutation', scopeKey: targetScopeKey, cacheGeneration });
  }

  function getScopeSnapshot(requestedScopeKey = '') {
    const sk = normalizeScopeKeyInput(requestedScopeKey);
    if (!sk) return getState();
    if (sk === activeScopeKey && state.scope) return getState();
    return projectSnapshot(scopeCache.get(sk)?.scope ?? null, sk);
  }

  function findSubscriptionScopeKey(subscriptionId = '') {
    const cleanId = String(subscriptionId || '').trim();
    if (!cleanId) return '';
    const hasSub = (s) => Array.isArray(s?.subscriptions) && s.subscriptions.some((sub) => sub?.id === cleanId);
    if (activeScopeKey && hasSub(state.scope)) return activeScopeKey;
    for (const sk of [...(directory.configuredScopeKeys || []), ...(directory.repos || []).map((r) => r?.scopeKey)]) {
      if (sk && hasSub(scopeCache.get(sk)?.scope)) return sk;
    }
    return '';
  }

  const mutations = createControlClientMutations({
    identity, cleanCenterNodeId, cleanExpectedFp, writeTimeoutMs: effectiveWriteTimeoutMs,
    getEnvelopeEpoch, getControlEpoch: () => state.controlEpoch, requireControlTarget,
    isStopped: () => stopped, getConnectionState: () => state.connectionState,
    getLifecycleEpoch: () => lifecycleEpoch,
    resolveHostId: () => resolveAdapter({ hostRegistry, hostAdapter, hostId })?.id || '',
    commitMutationState,
    syncHealthFn: (url) => verifyHealthAndEpoch(url),
  });

  return {
    start, stop, getState, getScopeSnapshot, findSubscriptionScopeKey, getResolvedTarget, nudgeDiscovery,
    heartbeat, claimPendingDispatch, ackPendingDispatch, runCliDispatchOnce, fetchScopeState, setScopeKey,
    subscribeEvents, getCacheGeneration: () => cacheGeneration, ...mutations,
  };
}
