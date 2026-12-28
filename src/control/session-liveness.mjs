import { isConversationRunStateBusy } from '../shared/agent-state.mjs';
import { normalizeCenterHostId } from '../shared/cluster/target-binding.mjs';
import { normalizeConversationId } from '../shared/config.mjs';
import { listActiveOccupancy } from '../shared/db/layer2-subscriptions.mjs';
import { parseScopeKey, resolveSubscriptionScopeKey } from '../shared/scope-key.mjs';
import { readControlConfig } from './state-projection.mjs';

const DEFAULT_TTL_MS = 2500;
const DEFAULT_TIMEOUT_MS = 800;
const DEFAULT_MAX_STALE_MS = 10_000;
const DEFAULT_MIN_PUBLISH_INTERVAL_MS = 2000;
const CONFIG_WARN_INTERVAL_MS = 30_000;
const noneSnapshot = () => ({ livenessProbe: 'none', localConversations: [] });

const isPlainObject = (val) => Boolean(val && typeof val === 'object' && !Array.isArray(val));

function nonNegativeNum(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function positiveNum(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function buildFallbackMemberId(unit, idx) {
  return String(unit || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-') || `worker-${idx + 1}`;
}

/**
 * Strip `title`, `projectId`, and any extraneous fields from session entries,
 * retaining only `{ id, runState, updateTime }` for valid conversation IDs.
 */
export function sanitizeSessionLivenessEntries(sessions) {
  if (!Array.isArray(sessions) || sessions.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const s of sessions) {
    if (!isPlainObject(s)) continue;
    const id = normalizeConversationId(s.id ?? s.conversationId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const updateTime =
      typeof s.updateTime === 'number' && Number.isFinite(s.updateTime)
        ? s.updateTime
        : String(s.updateTime ?? '').trim();
    out.push({
      id,
      runState: String(s.runState || '').trim(),
      updateTime,
    });
  }
  return out;
}

/**
 * Check whether an ownership `ownerNode` belongs to the Center node.
 * Legacy empty `nodeId` defaults to Center ownership; unlike `isLocalNodeOwner`,
 * this never compares against a remote requesting `senderNodeId`.
 */
export function isCenterOwnedOwner(ownerNode, effectiveCenterNodeId = '') {
  const cleanOwner = String(ownerNode || '').trim();
  if (!cleanOwner) return true;
  const cleanCenter = String(effectiveCenterNodeId || '').trim();
  return Boolean(cleanCenter) && cleanOwner === cleanCenter;
}

/**
 * Resolve enabled, Center-owned conversation IDs and their normalized `scopeKey` sets
 * across configured subscriptions, pool members, and active `worker_occupancy` rows.
 */
export function resolveCenterOwnedConvScopes(
  rawCfg,
  { centerNodeId = '', centerHostId = '', activeOccupancies = [], scopeKey = '' } = {}
) {
  const cleanCenterNodeId = String(centerNodeId || '').trim();
  const cleanCenterHostId = normalizeCenterHostId(centerHostId);
  const targetScopeKey = scopeKey ? parseScopeKey(scopeKey)?.scopeKey || String(scopeKey).trim() : '';
  const isHostAllowed = (effectiveHostId) => {
    const cleanHost = String(effectiveHostId || '').trim();
    return !(cleanHost && cleanCenterHostId && cleanHost !== cleanCenterHostId);
  };

  const convToScopes = new Map();
  const addConvScope = (convId, sk) => {
    if (!convId || !sk) return;
    let set = convToScopes.get(convId);
    if (!set) {
      set = new Set();
      convToScopes.set(convId, set);
    }
    set.add(sk);
  };

  const subMetaById = new Map();
  const subs = Array.isArray(rawCfg?.subscriptions) ? rawCfg.subscriptions : [];
  for (const sub of subs) {
    if (!isPlainObject(sub)) continue;
    const subId = String(sub.id || '').trim();
    const subScopeKey = resolveSubscriptionScopeKey(sub);
    const enabled = sub.enabled !== false;
    const routeMode = String(sub.routeMode || 'per-role').trim();
    const subNodeId = String(sub.nodeId || '').trim();
    const subHostId = String(sub.hostId || '').trim();
    const subOwnerNode = subNodeId || cleanCenterNodeId;

    const memberByKey = new Map();
    const memberByConv = new Map();
    const memberByUnit = new Map();
    const poolMembers = Array.isArray(sub.poolMembers) ? sub.poolMembers : [];

    for (let idx = 0; idx < poolMembers.length; idx += 1) {
      const m = poolMembers[idx];
      if (!isPlainObject(m)) continue;
      const unit = String(m.unit || m.id || `Worker-${idx + 1}`).trim();
      const memberId = String(m.memberId || buildFallbackMemberId(unit, idx)).trim();
      const mNodeId = String(m.nodeId || '').trim();
      const mHostId = String(m.hostId || '').trim();
      const mConvId = normalizeConversationId(m.conversationId);
      const mOwnerNode = mNodeId || subNodeId || cleanCenterNodeId;
      const mEffectiveHostId = mHostId || subHostId;
      const mEnabled = m.enabled !== false;
      const mMeta = {
        memberId,
        unit,
        enabled: mEnabled,
        ownerNode: mOwnerNode,
        hostId: mEffectiveHostId,
      };
      if (memberId) memberByKey.set(memberId, mMeta);
      if (mConvId) memberByConv.set(mConvId, mMeta);
      if (unit) memberByUnit.set(unit.toLowerCase(), mMeta);

      if (
        enabled &&
        mEnabled &&
        routeMode === 'pool' &&
        subScopeKey &&
        (!targetScopeKey || subScopeKey === targetScopeKey) &&
        mConvId &&
        isCenterOwnedOwner(mOwnerNode, cleanCenterNodeId) &&
        isHostAllowed(mEffectiveHostId)
      ) {
        addConvScope(mConvId, subScopeKey);
      }
    }

    if (subId) {
      subMetaById.set(subId, {
        scopeKey: subScopeKey,
        enabled,
        routeMode,
        ownerNode: subOwnerNode,
        hostId: subHostId,
        memberByKey,
        memberByConv,
        memberByUnit,
      });
    }

    if (!enabled || !subScopeKey) continue;
    if (targetScopeKey && subScopeKey !== targetScopeKey) continue;
    if (routeMode === 'pool') continue;

    const subConvId = normalizeConversationId(sub.conversationId);
    if (subConvId && isCenterOwnedOwner(subOwnerNode, cleanCenterNodeId) && isHostAllowed(subHostId)) {
      addConvScope(subConvId, subScopeKey);
    }
  }

  for (const occ of Array.isArray(activeOccupancies) ? activeOccupancies : []) {
    if (!isPlainObject(occ)) continue;
    if (occ.status && occ.status !== 'busy') continue;
    const sid = String(occ.subscription_id || '').trim();
    const subMeta = sid ? subMetaById.get(sid) || null : null;
    if (subMeta && !subMeta.enabled) continue;

    const occScopeKey = subMeta?.scopeKey || parseScopeKey(occ.scope_key)?.scopeKey || '';
    if (!occScopeKey) continue;
    if (targetScopeKey && occScopeKey !== targetScopeKey) continue;

    const occConvId = normalizeConversationId(occ.conversation_id || occ.conversationId);
    if (!occConvId) continue;

    let mMeta = null;
    if (subMeta?.routeMode === 'pool') {
      const mid = String(occ.member_id || occ.memberId || '').trim();
      const ul = String(occ.unit || '').trim().toLowerCase();
      mMeta =
        (mid ? subMeta.memberByKey.get(mid) : null) ||
        subMeta.memberByConv.get(occConvId) ||
        (ul ? subMeta.memberByUnit.get(ul) : null) ||
        null;
      if (mMeta && !mMeta.enabled) continue;
    }

    const explicitNode = String(occ.target_node_id || '').trim();
    const occOwnerNode = explicitNode || mMeta?.ownerNode || subMeta?.ownerNode || cleanCenterNodeId;
    const occEffectiveHostId = String(occ.target_host_id || '').trim() || mMeta?.hostId || subMeta?.hostId || '';

    if (isCenterOwnedOwner(occOwnerNode, cleanCenterNodeId) && isHostAllowed(occEffectiveHostId)) {
      addConvScope(occConvId, occScopeKey);
    }
  }

  return {
    convToScopes,
    allowedConvIds: new Set(convToScopes.keys()),
  };
}

/**
 * Filter raw session entries to sanitized `{ id, runState, updateTime }` objects
 * whose conversation IDs belong to `allowedCenterConvIds`.
 */
export function selectCenterLocalConversations(rawConversations, allowedCenterConvIds) {
  if (!Array.isArray(rawConversations) || rawConversations.length === 0 || !allowedCenterConvIds) {
    return [];
  }
  const allowed =
    allowedCenterConvIds instanceof Set ? allowedCenterConvIds : new Set(allowedCenterConvIds);
  if (allowed.size === 0) return [];
  return sanitizeSessionLivenessEntries(rawConversations).filter((c) => allowed.has(c.id));
}

function cloneBusyMap(map) {
  const copy = new Map();
  for (const [scopeKey, convSet] of map.entries()) {
    if (convSet.size > 0) copy.set(scopeKey, new Set(convSet));
  }
  return copy;
}

function setsEqual(a, b) {
  const sizeA = a ? a.size : 0;
  const sizeB = b ? b.size : 0;
  if (sizeA !== sizeB) return false;
  if (sizeA === 0) return true;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function diffBusyScopes(nextMap, prevMap, available = true) {
  const keys = new Set([...nextMap.keys(), ...prevMap.keys()]);
  const changed = [];
  const idle = [];
  for (const k of keys) {
    const prevSet = prevMap.get(k);
    const nextSet = nextMap.get(k);
    if (!setsEqual(nextSet, prevSet)) {
      const normalized = parseScopeKey(k)?.scopeKey || '';
      if (normalized) {
        changed.push(normalized);
        if (available && prevSet && prevSet.size > 0) {
          for (const convId of prevSet) {
            if (!nextSet || !nextSet.has(convId)) {
              idle.push(normalized);
              break;
            }
          }
        }
      }
    }
  }
  return {
    changed: [...new Set(changed)].sort(),
    idle: [...new Set(idle)].sort(),
  };
}

/**
 * Create a sanitized, single-flight Center session liveness cache with optional
 * background watcher polling and coalesced/throttled `idle <-> busy` transition events.
 */
export function createSessionLivenessCache({
  hostAdapter = null,
  configPath = '',
  db = null,
  centerNodeId = '',
  centerHostId = '',
  env = process.env,
  fetchFn = globalThis.fetch,
  onTransition = null,
  onRawIdleTransition = null,
  ttlMs = DEFAULT_TTL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxStaleMs = DEFAULT_MAX_STALE_MS,
  minPublishIntervalMs = DEFAULT_MIN_PUBLISH_INTERVAL_MS,
  pollIntervalMs = 0,
  shouldPollFn = null,
  nowFn = () => Date.now(),
} = {}) {
  const isApiProbe =
    hostAdapter?.capabilities?.livenessProbe === 'api' &&
    typeof hostAdapter?.listSessions === 'function';
  const cleanCenterNodeId = String(centerNodeId || '').trim();
  const cleanCenterHostId = normalizeCenterHostId(centerHostId);
  const cleanConfigPath = String(configPath || '').trim();
  const effectiveTtlMs = nonNegativeNum(ttlMs, DEFAULT_TTL_MS);
  const effectiveTimeoutMs = positiveNum(timeoutMs, DEFAULT_TIMEOUT_MS);
  const effectiveMaxStaleMs = nonNegativeNum(maxStaleMs, DEFAULT_MAX_STALE_MS);
  const effectiveMinPublishMs = nonNegativeNum(minPublishIntervalMs, DEFAULT_MIN_PUBLISH_INTERVAL_MS);
  const effectivePollIntervalMs = nonNegativeNum(pollIntervalMs, 0);

  let closed = false;
  let hasProbed = false;
  let lastProbeAt = 0;
  let lastSuccessAt = 0;
  let cachedAvailable = false;
  let cachedSessions = [];
  let refreshSeq = 0;
  let inFlightPromise = null;
  let activeTimeoutCancel = null;
  let pollTimer = null;
  let throttleTimer = null;
  let hasPublished = false;
  let lastPublishAt = 0;
  let lastConfigWarnAt = -Infinity;
  let lastListWarnAt = -Infinity;
  let lastPublishedBusy = new Map();
  let latestObservedBusy = new Map();
  let prevObservedAvailable = false;
  let prevObservedBusy = new Map();

  const warnRateLimited = (kind, msg) => {
    const now = nowFn();
    if (kind === 'config') {
      if (now - lastConfigWarnAt < CONFIG_WARN_INTERVAL_MS) return;
      lastConfigWarnAt = now;
    } else {
      if (now - lastListWarnAt < CONFIG_WARN_INTERVAL_MS) return;
      lastListWarnAt = now;
    }
    console.warn(msg);
  };

  const publishChangedScopes = (scopeKeys, idleScopeKeys = []) => {
    if (closed || scopeKeys.length === 0) return;
    lastPublishedBusy = cloneBusyMap(latestObservedBusy);
    lastPublishAt = nowFn();
    hasPublished = true;
    if (typeof onTransition === 'function') {
      try {
        onTransition({
          scopeKeys,
          idleScopeKeys: cachedAvailable ? idleScopeKeys : [],
          cachedAvailable,
        });
      } catch (err) {
        console.warn('[session-liveness] onTransition error:', err?.message || err);
      }
    }
  };

  const scheduleOrEmitTransitions = () => {
    if (closed) return;
    const { changed: changedScopes, idle: idleScopes } = diffBusyScopes(
      latestObservedBusy,
      lastPublishedBusy,
      cachedAvailable
    );
    if (changedScopes.length === 0) {
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      return;
    }

    const now = nowFn();
    const elapsed = hasPublished ? Math.max(0, now - lastPublishAt) : effectiveMinPublishMs;
    if (!hasPublished || elapsed >= effectiveMinPublishMs) {
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      publishChangedScopes(changedScopes, idleScopes);
      return;
    }

    if (!throttleTimer) {
      const waitMs = Math.max(1, effectiveMinPublishMs - elapsed);
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (closed) return;
        const pending = diffBusyScopes(latestObservedBusy, lastPublishedBusy, cachedAvailable);
        if (pending.changed.length > 0) {
          publishChangedScopes(pending.changed, pending.idle);
        }
      }, waitMs);
      throttleTimer.unref?.();
    }
  };

  const readActiveOccupanciesSafe = (nowMs) => {
    const conn = db?.conn || db;
    if (conn && conn.open !== false && conn.isOpen !== false && typeof conn.prepare === 'function') {
      return listActiveOccupancy(conn, { nowMs });
    }
    if (typeof db?.listActiveOccupancy === 'function') {
      return db.listActiveOccupancy({ nowMs });
    }
    return [];
  };

  const evaluateTransitions = () => {
    if (closed) return;
    if (!cachedAvailable) {
      prevObservedAvailable = false;
      prevObservedBusy = new Map();
      latestObservedBusy = new Map();
      scheduleOrEmitTransitions();
      return;
    }

    let rawCfg = null;
    try {
      rawCfg = cleanConfigPath ? readControlConfig(cleanConfigPath) : null;
    } catch (err) {
      const label = err?.code === 'CONFIG_READ_ERROR' ? 'config read error' : 'config inspection error';
      warnRateLimited('config', `[session-liveness] ${label}: ${err?.message || err}`);
      return;
    }

    let activeOccupancies = [];
    try {
      activeOccupancies = readActiveOccupanciesSafe(nowFn());
    } catch (err) {
      warnRateLimited('list', `[session-liveness] failed reading active occupancies: ${err?.message || err}`);
      return;
    }

    const { convToScopes } = resolveCenterOwnedConvScopes(rawCfg, {
      centerNodeId: cleanCenterNodeId,
      centerHostId: cleanCenterHostId,
      activeOccupancies,
    });

    const busyConvIds = new Set();
    for (const s of cachedSessions) {
      if (isConversationRunStateBusy(s.runState)) {
        busyConvIds.add(s.id);
      }
    }

    const nextBusy = new Map();
    for (const [convId, scopes] of convToScopes.entries()) {
      if (!busyConvIds.has(convId)) continue;
      for (const sk of scopes) {
        const parsed = parseScopeKey(sk)?.scopeKey;
        if (!parsed) continue;
        let set = nextBusy.get(parsed);
        if (!set) {
          set = new Set();
          nextBusy.set(parsed, set);
        }
        set.add(convId);
      }
    }

    const wasAvailable = prevObservedAvailable;
    const prevObs = prevObservedBusy;
    prevObservedAvailable = cachedAvailable;
    prevObservedBusy = cloneBusyMap(nextBusy);
    latestObservedBusy = nextBusy;
    if (wasAvailable && cachedAvailable && typeof onRawIdleTransition === 'function') {
      const { idle: rawIdle } = diffBusyScopes(nextBusy, prevObs, true);
      if (rawIdle.length > 0) {
        try {
          onRawIdleTransition({ scopeKeys: rawIdle, cachedAvailable: true });
        } catch (err) {
          console.warn('[session-liveness] onRawIdleTransition error:', err?.message || err);
        }
      }
    }
    scheduleOrEmitTransitions();
  };

  const syncAndReadCachedSnapshot = () => {
    if (!isApiProbe || closed || !hasProbed || !cachedAvailable) {
      return noneSnapshot();
    }
    if (nowFn() - lastSuccessAt > effectiveMaxStaleMs) {
      cachedAvailable = false;
      cachedSessions = [];
      evaluateTransitions();
      return noneSnapshot();
    }
    evaluateTransitions();
    return { livenessProbe: 'api', localConversations: cachedSessions };
  };

  const applyProbeOutcome = (seq, res) => {
    if (closed || seq !== refreshSeq || res?.__stopped) {
      return noneSnapshot();
    }
    const now = nowFn();
    hasProbed = true;
    lastProbeAt = now;
    if (res && !res.__timedOut && res.available === true) {
      cachedAvailable = true;
      cachedSessions = sanitizeSessionLivenessEntries(res.sessions);
      lastSuccessAt = now;
    } else {
      cachedAvailable = false;
      cachedSessions = [];
    }
    evaluateTransitions();
    return cachedAvailable
      ? { livenessProbe: 'api', localConversations: cachedSessions }
      : noneSnapshot();
  };

  async function refresh({ force = true } = {}) {
    if (!isApiProbe || closed) return noneSnapshot();
    if (!force && hasProbed && nowFn() - lastProbeAt < effectiveTtlMs) {
      return syncAndReadCachedSnapshot();
    }
    if (inFlightPromise) return inFlightPromise;

    const seq = ++refreshSeq;
    inFlightPromise = (async () => {
      let timer = null;
      try {
        const listPromise = Promise.resolve()
          .then(() =>
            hostAdapter.listSessions({
              background: true,
              pageSize: 100,
              timeoutMs: effectiveTimeoutMs,
              env,
              fetchFn,
            })
          )
          .catch((err) => {
            warnRateLimited('list', `[session-liveness] listSessions failed: ${err?.message || err}`);
            return { available: false, sessions: [] };
          });

        const timeoutPromise = new Promise((resolve) => {
          timer = setTimeout(() => resolve({ __timedOut: true }), effectiveTimeoutMs);
          timer.unref?.();
          activeTimeoutCancel = () => {
            clearTimeout(timer);
            resolve({ __stopped: true });
          };
        });

        const res = await Promise.race([listPromise, timeoutPromise]);
        return applyProbeOutcome(seq, res);
      } finally {
        if (timer) clearTimeout(timer);
        activeTimeoutCancel = null;
        if (refreshSeq === seq) {
          inFlightPromise = null;
        }
      }
    })();

    return inFlightPromise;
  }

  async function getSnapshot() {
    if (!isApiProbe || closed) return noneSnapshot();
    if (!hasProbed || nowFn() - lastProbeAt >= effectiveTtlMs) {
      return refresh({ force: false });
    }
    return syncAndReadCachedSnapshot();
  }

  function getCachedSnapshot() {
    return syncAndReadCachedSnapshot();
  }

  function stop() {
    closed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (throttleTimer) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    if (activeTimeoutCancel) {
      const cancel = activeTimeoutCancel;
      activeTimeoutCancel = null;
      cancel();
    }
  }

  if (isApiProbe && effectivePollIntervalMs > 0) {
    pollTimer = setInterval(() => {
      if (closed) return;
      if (typeof shouldPollFn === 'function' && shouldPollFn() === false) return;
      void refresh({ force: true }).catch((err) => {
        warnRateLimited('list', `[session-liveness] poll refresh error: ${err?.message || err}`);
      });
    }, effectivePollIntervalMs);
    pollTimer.unref?.();
  }

  return {
    getSnapshot,
    getCachedSnapshot,
    refresh,
    stop,
  };
}

/**
 * Initialize or adapt the Control Server session liveness cache, wiring
 * `agent_liveness` SSE broadcasts and subscriber-gated background polling.
 */
export function setupControlSessionLiveness({
  sessionLiveness = null,
  hostAdapter = null,
  configPath = '',
  db = null,
  conn = null,
  centerNodeId = '',
  centerHostId = '',
  events = null,
  livenessPollIntervalMs = 0,
  env = process.env,
  fetchFn = globalThis.fetch,
  onIdleTransition = null,
} = {}) {
  if (sessionLiveness && typeof sessionLiveness.getSnapshot === 'function') {
    return {
      getSnapshot: () => sessionLiveness.getSnapshot(),
      getCachedSnapshot: () =>
        typeof sessionLiveness.getCachedSnapshot === 'function'
          ? sessionLiveness.getCachedSnapshot()
          : noneSnapshot(),
      refresh: (opts) =>
        typeof sessionLiveness.refresh === 'function'
          ? sessionLiveness.refresh(opts)
          : sessionLiveness.getSnapshot(),
      stop: () => sessionLiveness.stop?.(),
    };
  }

  return createSessionLivenessCache({
    hostAdapter,
    configPath,
    db: db || conn,
    centerNodeId,
    centerHostId,
    env,
    fetchFn,
    pollIntervalMs: livenessPollIntervalMs,
    shouldPollFn:
      events && typeof events.hasSubscribers === 'function' ? () => events.hasSubscribers() : null,
    onTransition: ({ scopeKeys }) => {
      if (Array.isArray(scopeKeys) && scopeKeys.length > 0) {
        events?.publish?.({ type: 'agent_liveness', data: { scopeKeys } });
      }
    },
    onRawIdleTransition: ({ scopeKeys, cachedAvailable }) => {
      if (
        cachedAvailable &&
        Array.isArray(scopeKeys) &&
        scopeKeys.length > 0 &&
        typeof onIdleTransition === 'function'
      ) {
        onIdleTransition({ scopeKeys, cachedAvailable });
      }
    },
  });
}
