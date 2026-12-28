import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSensitiveText } from '../shared/github-projects-helpers.mjs';
import { normalizeScopeKeyInput } from './control-client-state.mjs';

export const DEFAULT_FALLBACK_SCAN_MS = 30_000;
export const DEFAULT_BACKOFF_STEPS_MS = Object.freeze([1000, 2000, 5000, 15_000]);
const WORKER_ROUTE_MODES = Object.freeze(['pool', 'per-role', 'ephemeral']);
const WORKER_ROUTE_MODE_SET = new Set(WORKER_ROUTE_MODES);
const ALLOWED_ACK_STATUSES = new Set(['sent', 'queued', 'started', 'unconfirmed', 'failed']);
const COMPLETION_TERMINAL_STATUSES = new Set(['sent', 'failed', 'unconfirmed']);

function normalizeCompletionOutcome(value) {
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    return { status: COMPLETION_TERMINAL_STATUSES.has(s) ? s : 'unconfirmed', detail: '' };
  }
  if (value && typeof value === 'object') {
    const s = String(value.status || '').trim().toLowerCase();
    const rawDetail = value.detail || value.error || value.stderr || '';
    return { status: COMPLETION_TERMINAL_STATUSES.has(s) ? s : 'unconfirmed', detail: rawDetail ? sanitizeWorkerDetail(rawDetail) : '' };
  }
  return { status: 'unconfirmed', detail: '' };
}

const escapeRegExp = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Redact tokens, private URLs, and local absolute paths before sending ack details to Control.
 */
export function sanitizeWorkerDetail(rawText = '') {
  let out = redactSensitiveText(String(rawText ?? ''))
    .replace(/((?:api_?key|private_?key|csrf|credential|auth_?key)\s*[:=]\s*)[^\s"',;]+/gi, '$1[REDACTED_TOKEN]')
    .replace(/((?:download_?url|url_private(?:_download)?|private_?url|permalink_public)\s*[:=]\s*["']?)https?:\/\/[^\s"',;>]+(["']?)/gi, '$1[REDACTED_URL]$2')
    .replace(/https?:\/\/(?:files|downloads)\.[^\s"',;>|]+/gi, '[REDACTED_URL]');

  const prefixes = new Set([os.homedir(), os.tmpdir(), process.cwd()].map((p) => String(p || '').trim()).filter((p) => p.length >= 3));
  for (const p of [...prefixes]) {
    if (!fs.existsSync(p)) continue;
    try { prefixes.add(fs.realpathSync(p)); } catch { prefixes.add(path.resolve(p)); }
  }
  for (const prefix of [...prefixes].sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(escapeRegExp(prefix), 'g'), '[REDACTED_PATH]');
  }
  return out
    .replace(/(^|[\s"'=(])(\/(?:Users|home|private\/var\/folders|var\/folders|tmp)\/[^\s"':;,)>]+)/g, '$1[REDACTED_PATH]')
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
  const seen = new Set();
  const list = [
    ...(Array.isArray(state?.configuredScopeKeys) ? state.configuredScopeKeys : []),
    ...(Array.isArray(state?.directory?.configuredScopeKeys) ? state.directory.configuredScopeKeys : []),
    ...(Array.isArray(state?.directory?.repos) ? state.directory.repos.map((r) => r?.scopeKey) : []),
    state?.activeScopeKey,
  ];
  for (const raw of list) {
    const sk = normalizeScopeKeyInput(raw);
    if (sk) seen.add(sk);
  }
  return [...seen];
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
  fallbackScanIntervalMs = DEFAULT_FALLBACK_SCAN_MS, backoffStepsMs = DEFAULT_BACKOFF_STEPS_MS,
  scheduleFn = setTimeout, clearScheduleFn = clearTimeout,
} = {}) {
  const rawInterval = Number(fallbackScanIntervalMs);
  const effectiveFallbackMs = Number.isFinite(rawInterval) && rawInterval >= 0 ? Math.floor(rawInterval) : DEFAULT_FALLBACK_SCAN_MS;
  const effectiveBackoffSteps = normalizeBackoffSteps(backoffStepsMs);

  let started = false, stopped = false, unsubscribe = null, draining = false, drainScheduled = false, scanAll = false;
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
    const h = scheduleFn(() => { fallbackTimer = null; if (!isOnline()) return; scanAll = true; scheduleDrain(); armFallbackTimer(); }, effectiveFallbackMs);
    h?.unref?.();
    fallbackTimer = h;
  }

  function armAckRetryTimer() {
    ackRetryTimer = clearTimer(ackRetryTimer);
    if (!isOnline() || pendingAcks.size === 0) return;
    let earliest = Infinity;
    for (const entry of pendingAcks.values()) earliest = Math.min(earliest, entry.nextRetryAt);
    const delayMs = Number.isFinite(earliest) ? Math.max(1, earliest - Date.now()) : effectiveBackoffSteps[0];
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

  async function flushPendingAcks() {
    if (pendingAcks.size === 0) return true;
    if (!isOnline()) return false;
    const now = Date.now();
    for (const [key, entry] of [...pendingAcks.entries()]) {
      if (!isOnline()) return false;
      if (entry.nextRetryAt > now) continue;
      try {
        await client.ackPendingDispatch(entry.payload);
        pendingAcks.delete(key);
      } catch (err) {
        if (isAckRejectedError(err)) pendingAcks.delete(key);
        else {
          entry.attempts += 1;
          entry.nextRetryAt = Date.now() + effectiveBackoffSteps[Math.min(entry.attempts - 1, effectiveBackoffSteps.length - 1)];
        }
      }
    }
    if (pendingAcks.size > 0) { if (isOnline()) armAckRetryTimer(); return false; }
    ackRetryTimer = clearTimer(ackRetryTimer);
    return true;
  }

  async function sendOrEnqueueAck(ackPayload) {
    const key = `${ackPayload.eventKey}\0${ackPayload.deliveryId}`;
    pendingAcks.set(key, { payload: ackPayload, attempts: 0, nextRetryAt: 0 });
    if (!isOnline()) return false;
    try {
      await client.ackPendingDispatch(ackPayload);
      pendingAcks.delete(key);
      return true;
    } catch (err) {
      if (isAckRejectedError(err)) { pendingAcks.delete(key); return true; }
      const entry = pendingAcks.get(key);
      if (entry) { entry.attempts = 1; entry.nextRetryAt = Date.now() + effectiveBackoffSteps[0]; }
      if (isOnline()) armAckRetryTimer();
      return false;
    }
  }

  async function invokeHostAdapter(dispatch, routeMode, targetConvId) {
    const recovering = Number(dispatch?.retryCount || 0) > 0;
    const common = { prompt: dispatch.prompt, model: dispatch.modelRequested, eventKey: dispatch.eventKey, recovering, env, execFn };
    if (routeMode === 'ephemeral') return await hostAdapter.createSession({ ...common, title: buildEphemeralTitle(dispatch) });
    return await hostAdapter.sendMessage({ ...common, conversationId: targetConvId });
  }

  async function executeClaimedDispatch(dispatch) {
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

    let res;
    try {
      res = await invokeHostAdapter(dispatch, routeMode, targetConvId);
    } catch (err) {
      const detail = sanitizeWorkerDetail(err?.message || err) || 'Host adapter execution failed';
      await sendOrEnqueueAck({ ...baseAck, ...(targetConvId ? { conversationId: targetConvId } : {}), status: 'failed', success: false, detail });
      return false;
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
    await sendOrEnqueueAck({ ...ackBase, status, success: status !== 'failed', ...(safeDetail ? { detail: safeDetail } : {}) });
    if (completionPromise && !stopped) {
      const task = completionPromise
        .then((out) => (!stopped ? sendOrEnqueueAck({ ...ackBase, status: out.status, success: out.status !== 'failed', ...(out.detail ? { detail: out.detail } : {}) }) : undefined))
        .catch((err) => { if (process.env.GTD_DEBUG === '1') console.error('[remote-dispatch-worker] completion ack error:', err); })
        .finally(() => { pendingCompletions.delete(task); });
      pendingCompletions.add(task);
    }
    return true;
  }

  async function drainSingleScope(scopeKey) {
    const adapterId = String(hostAdapter?.id || '').trim();
    while (isOnline()) {
      if (!(await flushPendingAcks()) || !isOnline()) return true;
      let claimed;
      try {
        claimed = await client.claimPendingDispatch({ scopeKey, hostId: adapterId, routeModes: WORKER_ROUTE_MODES });
      } catch {
        if (isOnline()) armFailureBackoff(scopeKey);
        return false;
      }
      const dispatch = claimed?.dispatch || claimed?.dispatches?.[0] || null;
      if (!dispatch) break;
      if (!(await executeClaimedDispatch(dispatch))) {
        armFailureBackoff(scopeKey);
        return false;
      }
    }
    return true;
  }

  async function runDrain() {
    if (draining || !isOnline()) return;
    draining = true;
    try {
      while (isOnline()) {
        if (!(await flushPendingAcks()) || !isOnline()) break;
        let scopesToDrain;
        if (scanAll) {
          scanAll = false;
          pendingScopes.clear();
          scopesToDrain = collectScopeKeys(client.getState?.());
        } else if (pendingScopes.size > 0) {
          scopesToDrain = [...pendingScopes];
          pendingScopes.clear();
        } else break;

        let backedOff = false;
        for (const sk of scopesToDrain) {
          if (!isOnline()) break;
          if (!(await drainSingleScope(sk))) { backedOff = true; break; }
        }
        if (backedOff) break;
      }
    } finally {
      draining = false;
    }
    if (isOnline() && !failureBackoffTimer && pendingAcks.size === 0 && (scanAll || pendingScopes.size > 0)) scheduleDrain();
  }

  function handleOnlineSignal() {
    for (const entry of pendingAcks.values()) entry.nextRetryAt = 0;
    failureBackoffAttempt = 0;
    failureBackoffTimer = clearTimer(failureBackoffTimer);
    scanAll = true;
    armFallbackTimer();
    scheduleDrain();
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
    stopped = true;
    started = false;
    clearAllTimers();
    pendingCompletions.clear();
    if (unsubscribe) {
      try { unsubscribe(); } catch (err) { if (process.env.GTD_DEBUG === '1') console.error('[remote-dispatch-worker] unsubscribe error:', err); }
      unsubscribe = null;
    }
  }

  return { start, stop, getStatus: () => ({ started, stopped, draining, pendingAckCount: pendingAcks.size, pendingCompletionCount: pendingCompletions.size, pendingScopes: [...pendingScopes] }) };
}
