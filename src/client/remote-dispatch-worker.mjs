import { sanitizeRemoteDispatchText } from '../shared/cluster/remote-task-envelope.mjs';
import { prepareRemoteDispatchExecution } from '../shared/cluster/scope-mapping.mjs';
import { normalizeScopeKeyInput } from './control-client-state.mjs';
import { createRemoteDeliveryProbe } from './remote-delivery-probe.mjs';

export const DEFAULT_FALLBACK_SCAN_MS = 30_000;
export const DEFAULT_BACKOFF_STEPS_MS = Object.freeze([1000, 2000, 5000, 15_000]);
const WORKER_ROUTE_MODES = Object.freeze(['pool', 'per-role', 'ephemeral']);
const WORKER_ROUTE_MODE_SET = new Set(WORKER_ROUTE_MODES);
const ALLOWED_ACK_STATUSES = new Set(['sent', 'queued', 'started', 'unconfirmed', 'failed']);
const COMPLETION_TERMINAL_STATUSES = new Set(['sent', 'failed', 'unconfirmed']);

function normalizeCompletionOutcome(value) {
  const s = String(typeof value === 'string' ? value : value?.status || '').trim().toLowerCase();
  const rawDetail = value && typeof value === 'object' ? value.detail || value.error || value.stderr || '' : '';
  return { status: COMPLETION_TERMINAL_STATUSES.has(s) ? s : 'unconfirmed', detail: rawDetail ? sanitizeWorkerDetail(rawDetail) : '' };
}

/**
 * Redact tokens, private URLs, and local absolute paths before sending ack details to Control.
 */
export function sanitizeWorkerDetail(rawText = '') {
  return sanitizeRemoteDispatchText(String(rawText ?? ''), {
    extraPrefixes: [process.cwd()],
    stripGhAccount: false,
  })
    .trim()
    .slice(0, 500);
}

/**
 * Assemble a safe ephemeral session title on the Thin Client without `#0`.
 */
export function buildEphemeralTitle(dispatch) {
  const unit = String(dispatch?.unit || '').trim() || 'Worker';
  const repo = String(dispatch?.repo || '').trim();
  const num = Number(dispatch?.number || 0);
  if (repo) return num > 0 ? `[${unit}] ${repo}#${num}` : `[${unit}] ${repo}`;
  return num > 0 ? `[${unit}] #${num}` : `[${unit}]`;
}

function collectScopeKeys(state) {
  const raw = [
    ...(Array.isArray(state?.configuredScopeKeys) ? state.configuredScopeKeys : []),
    ...(Array.isArray(state?.directory?.configuredScopeKeys) ? state.directory.configuredScopeKeys : []),
    ...(Array.isArray(state?.directory?.repos) ? state.directory.repos.map((r) => r?.scopeKey) : []),
    state?.activeScopeKey,
  ];
  return [...new Set(raw.map(normalizeScopeKeyInput).filter(Boolean))];
}

const isAckRejectedError = (err) =>
  err?.code === 'ACK_REJECTED' || Number(err?.status) === 409 || /\bACK_REJECTED\b/i.test(String(err?.message || ''));

function normalizeBackoffSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return [...DEFAULT_BACKOFF_STEPS_MS];
  const valid = steps.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0);
  return valid.length > 0 ? valid : [...DEFAULT_BACKOFF_STEPS_MS];
}

/**
 * Autonomous Thin Client worker for `cli-session` hosts.
 * Listens for `control_online`, `dispatch_queued`, `scope_updated`, `resync`, and `control_offline`,
 * flushes in-memory `pendingAck` before claiming new dispatches, and executes `per-role`, `pool`,
 * and `ephemeral` tasks via the active `hostAdapter`.
 */
export function createRemoteDispatchWorker({
  client, hostAdapter, identity = null, env = process.env, execFn = null,
  getScopeMappings = null, getLocalRepos = null,
  fallbackScanIntervalMs = DEFAULT_FALLBACK_SCAN_MS, backoffStepsMs = DEFAULT_BACKOFF_STEPS_MS,
  scheduleFn = setTimeout, clearScheduleFn = clearTimeout,
} = {}) {
  const rawInterval = Number(fallbackScanIntervalMs);
  const effectiveFallbackMs = Number.isFinite(rawInterval) && rawInterval >= 0 ? Math.floor(rawInterval) : DEFAULT_FALLBACK_SCAN_MS;
  const effectiveBackoffSteps = normalizeBackoffSteps(backoffStepsMs);

  let started = false, stopped = false, unsubscribe = null, draining = false, drainScheduled = false, scanAll = false, runGen = 0;
  let fallbackTimer = null, ackRetryTimer = null, failureBackoffTimer = null, failureBackoffAttempt = 0;
  const pendingScopes = new Set();
  const pendingAcks = new Map();
  const pendingCompletions = new Set();

  const isEligible = () =>
    Boolean(client && hostAdapter) && hostAdapter?.capabilities?.dispatchTransport === 'cli-session' && env?.GTD_DISABLE_REMOTE_DISPATCH !== '1';
  const isOnline = () => started && !stopped && client?.getState?.()?.connectionState === 'online';
  const resolveLocalNodeId = () => String(identity?.nodeId || client?.getState?.()?.localNodeId || '').trim();
  const clearTimer = (handle) => { if (handle !== null) clearScheduleFn(handle); return null; };
  const clearAllTimers = () => { fallbackTimer = clearTimer(fallbackTimer); ackRetryTimer = clearTimer(ackRetryTimer); failureBackoffTimer = clearTimer(failureBackoffTimer); };

  function armFallbackTimer() {
    if (!isOnline() || effectiveFallbackMs <= 0 || fallbackTimer !== null) return;
    const h = scheduleFn(() => { fallbackTimer = null; if (!isOnline()) return; scanAll = true; scheduleDrain(); void deliveryProbe.probeDue(); armFallbackTimer(); }, effectiveFallbackMs);
    h?.unref?.();
    fallbackTimer = h;
  }

  function armAckRetryTimer() {
    ackRetryTimer = clearTimer(ackRetryTimer);
    if (!isOnline() || pendingAcks.size === 0) return;
    let earliest = Infinity;
    for (const entry of pendingAcks.values()) {
      if (!entry.inFlight) earliest = Math.min(earliest, entry.nextRetryAt);
    }
    if (!Number.isFinite(earliest)) return;
    const delayMs = Math.max(1, earliest - Date.now());
    const h = scheduleFn(() => { ackRetryTimer = null; if (isOnline()) scheduleDrain(); }, delayMs);
    h?.unref?.();
    ackRetryTimer = h;
  }

  function armFailureBackoff(scopeKey) {
    if (scopeKey) pendingScopes.add(scopeKey);
    failureBackoffTimer = clearTimer(failureBackoffTimer);
    if (!isOnline()) return;
    const delayMs = effectiveBackoffSteps[Math.min(failureBackoffAttempt, effectiveBackoffSteps.length - 1)];
    failureBackoffAttempt += 1;
    const h = scheduleFn(() => { failureBackoffTimer = null; if (isOnline()) scheduleDrain(); }, delayMs);
    h?.unref?.();
    failureBackoffTimer = h;
  }

  function scheduleDrain() {
    if (!isOnline() || draining || drainScheduled) return;
    drainScheduled = true;
    queueMicrotask(() => { drainScheduled = false; void runDrain(); });
  }

  async function attemptAck(key, entry, initial = false) {
    entry.inFlight = true;
    try {
      await client.ackPendingDispatch(entry.payload);
      if (pendingAcks.get(key) === entry) pendingAcks.delete(key);
      return 'ok';
    } catch (err) {
      const rejected = isAckRejectedError(err);
      if (pendingAcks.get(key) === entry) {
        if (rejected) { pendingAcks.delete(key); deliveryProbe.drop(key); }
        else {
          entry.attempts = initial ? 1 : entry.attempts + 1;
          entry.nextRetryAt = Date.now() + effectiveBackoffSteps[Math.min(entry.attempts - 1, effectiveBackoffSteps.length - 1)];
        }
      }
      return rejected ? 'rejected' : 'queued';
    } finally {
      entry.inFlight = false;
    }
  }

  async function flushPendingAcks() {
    if (pendingAcks.size === 0) return true;
    if (!isOnline()) return false;
    const now = Date.now();
    for (const [key, entry] of [...pendingAcks.entries()]) {
      if (!isOnline()) return false;
      if (pendingAcks.get(key) === entry && !entry.inFlight && entry.nextRetryAt <= now) await attemptAck(key, entry, false);
    }
    if (pendingAcks.size > 0) { if (isOnline()) armAckRetryTimer(); return false; }
    ackRetryTimer = clearTimer(ackRetryTimer);
    return true;
  }

  async function sendOrEnqueueAck(ackPayload) {
    const key = `${ackPayload.eventKey}\0${ackPayload.deliveryId}`;
    const entry = { payload: ackPayload, attempts: 0, nextRetryAt: 0, inFlight: false };
    pendingAcks.set(key, entry);
    if (!isOnline()) return 'queued';
    const outcome = await attemptAck(key, entry, true);
    if (outcome === 'queued' && pendingAcks.get(key) === entry && isOnline()) armAckRetryTimer();
    else if (pendingAcks.size === 0 && isOnline() && (scanAll || pendingScopes.size > 0)) scheduleDrain();
    return outcome;
  }

  const deliveryProbe = createRemoteDeliveryProbe({
    hostAdapter, env, isOnline, sendAck: sendOrEnqueueAck, probeIntervalMs: effectiveFallbackMs > 0 ? effectiveFallbackMs : DEFAULT_FALLBACK_SCAN_MS,
  });

  async function invokeHostAdapter(dispatch, routeMode, targetConvId) {
    const repoPath = String(dispatch?.repoPath || '').trim();
    const common = { prompt: dispatch.prompt, model: dispatch.modelRequested, eventKey: dispatch.eventKey, recovering: Number(dispatch?.retryCount || 0) > 0, ...(repoPath ? { repoPath } : {}), env, execFn };
    if (routeMode === 'ephemeral') return await hostAdapter.createSession({ ...common, title: buildEphemeralTitle(dispatch) });
    return await hostAdapter.sendMessage({ ...common, conversationId: targetConvId });
  }

  async function executeClaimedDispatch(dispatch, dispatchGen = runGen) {
    const routeMode = String(dispatch?.routeMode || '').trim();
    const adapterId = String(hostAdapter?.id || '').trim();
    const baseAck = { eventKey: dispatch.eventKey, deliveryId: dispatch.deliveryId, hostId: adapterId };
    const isTargeted = routeMode === 'per-role' || routeMode === 'pool';
    const targetConvId = isTargeted ? String(dispatch?.targetConversationId || '').trim() : '';

    if (isTargeted && !targetConvId) {
      await sendOrEnqueueAck({ ...baseAck, conversationId: '', status: 'failed', success: false, detail: 'Missing targetConversationId for remote dispatch' });
      return true;
    }
    if (!isTargeted && routeMode !== 'ephemeral') {
      await sendOrEnqueueAck({ ...baseAck, status: 'failed', success: false, detail: `Unsupported remote dispatch routeMode: ${routeMode || 'empty'}` });
      return true;
    }
    let effectiveDispatch = dispatch;
    if (typeof getScopeMappings === 'function' || typeof getLocalRepos === 'function') {
      const prep = prepareRemoteDispatchExecution({ dispatch, clientState: client?.getState?.(), localNodeId: resolveLocalNodeId(), getScopeMappings, getLocalRepos });
      if (!prep.ok) {
        await sendOrEnqueueAck({ ...baseAck, ...(targetConvId ? { conversationId: targetConvId } : {}), status: 'failed', success: false, detail: prep.detail });
        return true;
      }
      effectiveDispatch = { ...dispatch, prompt: prep.prompt, ...(prep.localPath ? { repoPath: prep.localPath } : {}) };
    }
    let res;
    try { res = await invokeHostAdapter(effectiveDispatch, routeMode, targetConvId); } catch (err) {
      if (dispatchGen !== runGen || stopped) return true;
      await sendOrEnqueueAck({ ...baseAck, ...(targetConvId ? { conversationId: targetConvId } : {}), status: 'failed', success: false, detail: sanitizeWorkerDetail(err?.message || err) || 'Host adapter execution failed' });
      return false;
    }
    if (dispatchGen !== runGen || stopped) {
      if (typeof res?.completion?.catch === 'function') res.completion.catch(() => {});
      return true;
    }

    failureBackoffAttempt = 0;
    const status = ALLOWED_ACK_STATUSES.has(res?.status) ? res.status : 'sent';
    const rawDetail = res?.detail || res?.error || res?.stderr || '';
    const safeDetail = rawDetail ? sanitizeWorkerDetail(rawDetail) : '';
    const sessionId = routeMode === 'ephemeral' ? String(res?.sessionId || '').trim() : '';
    const hasCompletion = (status === 'queued' || status === 'started') && res?.completion && typeof res.completion.then === 'function';
    const completionPromise = hasCompletion
      ? Promise.resolve(res.completion).then(normalizeCompletionOutcome, (err) => ({ status: 'unconfirmed', detail: sanitizeWorkerDetail(err?.message || err) }))
      : null;
    if (!completionPromise && res?.completion && typeof res.completion.catch === 'function') res.completion.catch(() => {});
    const ackBase = { ...baseAck, ...(targetConvId ? { conversationId: targetConvId } : {}), ...(sessionId ? { sessionId } : {}) };
    const ackOutcome = await sendOrEnqueueAck({ ...ackBase, status, success: status !== 'failed', ...(safeDetail ? { detail: safeDetail } : {}) });
    if (completionPromise && dispatchGen === runGen && !stopped) {
      const task = completionPromise
        .then((out) => (!stopped && dispatchGen === runGen ? sendOrEnqueueAck({ ...ackBase, status: out.status, success: out.status !== 'failed', ...(out.detail ? { detail: out.detail } : {}) }) : undefined))
        .catch((err) => { if (process.env.GTD_DEBUG === '1') console.error('[remote-dispatch-worker] completion ack error:', err); })
        .finally(() => { pendingCompletions.delete(task); });
      pendingCompletions.add(task);
    } else if (!hasCompletion && dispatchGen === runGen && !stopped && ackOutcome !== 'rejected') {
      deliveryProbe.enqueue({ ackBase, status, adapterDeliveryId: res?.deliveryId, probeConvId: routeMode === 'ephemeral' ? sessionId : targetConvId });
    }
    return true;
  }

  async function drainSingleScope(scopeKey) {
    const adapterId = String(hostAdapter?.id || '').trim();
    while (isOnline()) {
      const claimGen = runGen;
      if (!(await flushPendingAcks()) || stopped || claimGen !== runGen || !isOnline()) return true;
      let claimed;
      try { claimed = await client.claimPendingDispatch({ scopeKey, hostId: adapterId, routeModes: WORKER_ROUTE_MODES }); } catch {
        if (stopped || claimGen !== runGen) return true;
        if (isOnline()) armFailureBackoff(scopeKey);
        return false;
      }
      if (stopped || claimGen !== runGen || !isOnline()) return true;
      const dispatch = claimed?.dispatch || claimed?.dispatches?.[0] || null;
      if (!dispatch) break;
      if (!(await executeClaimedDispatch(dispatch, claimGen))) {
        if (stopped || claimGen !== runGen) return true;
        armFailureBackoff(scopeKey);
        return false;
      }
    }
    return true;
  }

  async function runDrain() {
    if (draining || !isOnline()) return;
    draining = true;
    const drainGen = runGen;
    try {
      while (isOnline() && drainGen === runGen) {
        if (!(await flushPendingAcks()) || !isOnline() || drainGen !== runGen) break;
        let scopesToDrain;
        if (scanAll) { scanAll = false; pendingScopes.clear(); scopesToDrain = collectScopeKeys(client.getState?.()); }
        else if (pendingScopes.size > 0) { scopesToDrain = [...pendingScopes]; pendingScopes.clear(); }
        else break;
        let backedOff = false;
        for (const sk of scopesToDrain) {
          if (!isOnline() || drainGen !== runGen) break;
          if (!(await drainSingleScope(sk))) { backedOff = true; break; }
        }
        if (backedOff) break;
      }
    } finally {
      draining = false;
    }
    if (isOnline() && !failureBackoffTimer && ((pendingAcks.size === 0 && (scanAll || pendingScopes.size > 0)) || drainGen !== runGen)) scheduleDrain();
  }

  function handleOnlineSignal() {
    for (const entry of pendingAcks.values()) entry.nextRetryAt = 0;
    failureBackoffAttempt = 0;
    failureBackoffTimer = clearTimer(failureBackoffTimer);
    scanAll = true;
    armFallbackTimer();
    scheduleDrain();
    void deliveryProbe.probeDue();
  }

  function onClientEvent(evt) {
    if (!started || stopped || !evt || typeof evt !== 'object') return;
    const type = String(evt.type || '').trim();
    if (type === 'control_offline') return clearAllTimers();
    if (type === 'control_online') return handleOnlineSignal();
    if (type === 'scope_updated' || type === 'resync') { scanAll = true; return scheduleDrain(); }
    if (type === 'dispatch_queued') {
      const d = evt.data && typeof evt.data === 'object' ? evt.data : {};
      const myNodeId = resolveLocalNodeId();
      const myHostId = String(hostAdapter?.id || '').trim();
      if (!myNodeId || !myHostId || String(d.targetNodeId || '').trim() !== myNodeId || String(d.targetHostId || '').trim() !== myHostId) return;
      const rm = String(d.routeMode || '').trim();
      if (rm && !WORKER_ROUTE_MODE_SET.has(rm)) return;
      failureBackoffTimer = clearTimer(failureBackoffTimer);
      const sk = normalizeScopeKeyInput(d.scopeKey);
      if (sk) pendingScopes.add(sk); else scanAll = true;
      scheduleDrain();
    }
  }

  function start() {
    if (!isEligible()) return false;
    if (started && !stopped) return true;
    stopped = false;
    started = true;
    unsubscribe = client.subscribeEvents(onClientEvent);
    if (client.getState?.()?.connectionState === 'online') handleOnlineSignal();
    return true;
  }

  function stop() {
    runGen += 1;
    stopped = true;
    started = false;
    clearAllTimers();
    deliveryProbe.stop();
    pendingCompletions.clear();
    if (unsubscribe) {
      try { unsubscribe(); } catch (err) { if (process.env.GTD_DEBUG === '1') console.error('[remote-dispatch-worker] unsubscribe error:', err); }
      unsubscribe = null;
    }
  }

  return { start, stop, getStatus: () => ({ started, stopped, draining, pendingAckCount: pendingAcks.size, pendingCompletionCount: pendingCompletions.size, pendingScopes: [...pendingScopes] }) };
}
