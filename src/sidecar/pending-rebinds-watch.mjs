import { isThinClientConfig } from '../shared/cluster/discovery-config.mjs';
import { promoteReadyPendingRebinds } from '../shared/operations/pending-rebinds.mjs';
import { buildPendingRebindBucketKey, getPendingRebindsMap } from '../shared/pending-rebinds-store.mjs';

/**
 * Fetch host conversation liveness snapshot while explicitly preserving
 * `livenessAvailable: false` on probe failure or unavailable responses.
 */
export async function fetchDaemonConversationsSnapshot({
  localConversations = null,
  listLocalConversationsFn = null,
  activeHostAdapter = null,
  fetchFn = globalThis.fetch,
} = {}) {
  if (Array.isArray(localConversations)) {
    return {
      conversationsSnapshot: localConversations,
      conversationsFetched: true,
      livenessAvailable: true,
    };
  }
  if (typeof listLocalConversationsFn === 'function') {
    try {
      const convRes = await listLocalConversationsFn({ fetchFn, pageSize: 100 });
      if (Array.isArray(convRes)) {
        return {
          conversationsSnapshot: convRes,
          conversationsFetched: true,
          livenessAvailable: true,
        };
      }
      if (convRes && typeof convRes === 'object') {
        const livenessAvailable = Object.prototype.hasOwnProperty.call(convRes, 'available')
          ? convRes.available === true
          : true;
        const list = livenessAvailable
          ? Array.isArray(convRes.conversations)
            ? convRes.conversations
            : Array.isArray(convRes.sessions)
              ? convRes.sessions
              : []
          : [];
        return {
          conversationsSnapshot: list,
          conversationsFetched: true,
          livenessAvailable,
        };
      }
      return {
        conversationsSnapshot: [],
        conversationsFetched: true,
        livenessAvailable: false,
      };
    } catch (err) {
      console.warn('[sidecar] listLocalConversationsFn failed:', err?.message || err);
      return {
        conversationsSnapshot: [],
        conversationsFetched: true,
        livenessAvailable: false,
      };
    }
  }
  if (
    activeHostAdapter?.capabilities?.livenessProbe === 'api' &&
    typeof activeHostAdapter.listSessions === 'function'
  ) {
    try {
      const sessionRes = await activeHostAdapter.listSessions({
        background: true,
        fetchFn,
        pageSize: 100,
        env: process.env,
      });
      const livenessAvailable = sessionRes?.available === true;
      return {
        conversationsSnapshot:
          livenessAvailable && Array.isArray(sessionRes.sessions) ? sessionRes.sessions : [],
        conversationsFetched: true,
        livenessAvailable,
      };
    } catch (err) {
      console.warn('[sidecar] listSessions failed:', err?.message || err);
      return {
        conversationsSnapshot: [],
        conversationsFetched: true,
        livenessAvailable: false,
      };
    }
  }
  return {
    conversationsSnapshot: [],
    conversationsFetched: false,
    livenessAvailable: false,
  };
}

/**
 * Watch `pending_rebinds` KV for cross-process writes, emit non-spamming `binding_updated`
 * SSE notifications, and run serialized idle auto-promotion sweeps for the sidecar daemon.
 */
export function createSidecarPendingRebindsWatcher({
  getDbFn,
  loadConfigFn,
  configPath = '',
  hostAdapter = null,
  listLocalConversationsFn = null,
  localConversations = null,
  fetchFn = globalThis.fetch,
  controlHost = null,
  nowFn = () => Date.now(),
  onControlSettled = null,
  shouldAbortFn = null,
  onThinClientMode = null,
} = {}) {
  let lastSnapshotMap = new Map();
  let initialized = false;
  let inFlight = Promise.resolve();
  let selfPublishing = false;
  let stopped = false;
  const publishedPendingRevByKey = new Map();
  const settledRevByKey = new Map();

  const readWatchConfig = () => {
    if (stopped || shouldAbortFn?.()) return null;
    let cfg;
    try {
      cfg = loadConfigFn();
    } catch (err) {
      console.warn('[sidecar] pending-rebinds watch config read failed:', err?.message || err);
      return null;
    }
    if (!cfg) return null;
    if (isThinClientConfig(cfg)) {
      onThinClientMode?.(cfg);
      return null;
    }
    if (stopped || shouldAbortFn?.()) return null;
    return cfg;
  };

  const buildEventBus = () =>
    controlHost && typeof controlHost.publishEvent === 'function'
      ? {
          publish: (evt) => {
            selfPublishing = true;
            try {
              return controlHost.publishEvent(evt);
            } finally {
              selfPublishing = false;
            }
          },
        }
      : null;

  const readRoleBySub = (cfg) =>
    new Map((Array.isArray(cfg?.subscriptions) ? cfg.subscriptions : []).map((s) => [s.id, s.role || '']));

  const handleBusEvent = (evt) => {
    if (selfPublishing || !evt || evt.type !== 'binding_updated') return;
    const d = evt.data;
    if (!d || typeof d !== 'object') return;
    const subId = String(d.subscriptionId || '').trim();
    if (!subId) return;
    const memberId = String(d.memberId || '').trim();
    const key = buildPendingRebindBucketKey(subId, memberId);
    if (d.pending === true) {
      const rev = Number(d.revision || 0);
      if (rev > 0 && rev > (settledRevByKey.get(key) || 0)) {
        publishedPendingRevByKey.set(key, Math.max(publishedPendingRevByKey.get(key) || 0, rev));
        if (initialized) {
          let role = '';
          try {
            role = readRoleBySub(loadConfigFn()).get(subId) || '';
          } catch {
            role = '';
          }
          const cur = lastSnapshotMap.get(key);
          if (!cur || cur.revision < rev) {
            lastSnapshotMap.set(key, {
              revision: rev,
              scopeKey: String(d.scopeKey || ''),
              subscriptionId: subId,
              memberId,
              windowMode: String(d.windowMode || 'bound'),
              targetNodeId: String(d.nodeId || ''),
              targetHostId: String(d.hostId || ''),
              role,
            });
          }
        }
      }
      return;
    }
    const explicitRev = Number(d.revision || d.clearedRevision || 0);
    const isSettlement =
      d.cancelled === true ||
      d.applied === true ||
      d.promoted === true ||
      d.healed === true ||
      explicitRev > 0;
    if (!isSettlement) return;
    const curEntry = lastSnapshotMap.get(key);
    const effectiveRev = explicitRev > 0 ? explicitRev : Number(curEntry?.revision || 0);
    if (effectiveRev > 0) {
      settledRevByKey.set(key, Math.max(settledRevByKey.get(key) || 0, effectiveRev));
    }
    if (curEntry && (!effectiveRev || curEntry.revision <= effectiveRev)) {
      lastSnapshotMap.delete(key);
    }
  };

  const unsubControlEvents =
    typeof controlHost?.subscribeEvents === 'function'
      ? controlHost.subscribeEvents(handleBusEvent)
      : null;

  const readSnapshotMap = (db, cfg) => {
    const out = new Map();
    if (!db || typeof db.getKv !== 'function') return out;
    const roleBySub = readRoleBySub(cfg);
    const rawMap = getPendingRebindsMap(db);
    for (const [key, rec] of Object.entries(rawMap)) {
      if (!rec || typeof rec !== 'object' || !rec.subscriptionId) continue;
      out.set(key, {
        revision: Number(rec.revision || 0),
        scopeKey: String(rec.scopeKey || ''),
        subscriptionId: String(rec.subscriptionId || ''),
        memberId: String(rec.memberId || ''),
        windowMode: String(rec.windowMode || 'bound'),
        targetNodeId: String(rec.targetNodeId || ''),
        targetHostId: String(rec.targetHostId || ''),
        role: roleBySub.get(rec.subscriptionId) || '',
      });
    }
    return out;
  };

  const emitWatchDiffSse = async (prevMap, curMap) => {
    const bus = buildEventBus();
    for (const [key, rec] of curMap.entries()) {
      const prev = prevMap.get(key);
      if (!prev || prev.revision !== rec.revision) {
        const alreadyPublished = publishedPendingRevByKey.get(key) || 0;
        if (rec.revision > alreadyPublished || (rec.revision === 0 && !prev)) {
          if (rec.revision > 0) {
            publishedPendingRevByKey.set(key, rec.revision);
          }
          bus?.publish({
            type: 'binding_updated',
            data: {
              scopeKey: rec.scopeKey,
              subscriptionId: rec.subscriptionId,
              memberId: rec.memberId,
              windowMode: rec.windowMode,
              nodeId: rec.targetNodeId,
              hostId: rec.targetHostId,
              pending: true,
              revision: rec.revision,
            },
          });
        }
      }
    }
    for (const [key, prev] of prevMap.entries()) {
      if (curMap.has(key)) continue;
      const alreadySettled = settledRevByKey.get(key) || 0;
      if (prev.revision > alreadySettled || (prev.revision === 0 && !settledRevByKey.has(key))) {
        settledRevByKey.set(key, Math.max(alreadySettled, prev.revision));
        bus?.publish({
          type: 'binding_updated',
          data: {
            scopeKey: prev.scopeKey,
            subscriptionId: prev.subscriptionId,
            memberId: prev.memberId,
            windowMode: prev.windowMode,
            nodeId: prev.targetNodeId,
            hostId: prev.targetHostId,
            cancelled: true,
            ...(prev.revision > 0 ? { revision: prev.revision } : {}),
          },
        });
        if (prev.role === 'control' && typeof onControlSettled === 'function') {
          await onControlSettled({
            action: 'cancelled',
            subscriptionId: prev.subscriptionId,
            memberId: prev.memberId,
            scopeKey: prev.scopeKey,
            role: 'control',
          });
        }
      }
    }
  };

  const markPromoteOutcomesSettled = (res) => {
    for (const item of res?.promoted || []) {
      const key = buildPendingRebindBucketKey(item.subscriptionId, item.memberId || '');
      const rev = Number(item.revision || 0);
      if (rev > 0) settledRevByKey.set(key, Math.max(settledRevByKey.get(key) || 0, rev));
      const cur = lastSnapshotMap.get(key);
      if (cur && (!rev || cur.revision <= rev)) lastSnapshotMap.delete(key);
    }
    for (const item of res?.healed || []) {
      const key = buildPendingRebindBucketKey(item.subscription?.id, item.resolvedMemberId || '');
      const rev = Number(item.healedRevision || 0);
      if (rev > 0) settledRevByKey.set(key, Math.max(settledRevByKey.get(key) || 0, rev));
      const cur = lastSnapshotMap.get(key);
      if (cur && (!rev || cur.revision <= rev)) lastSnapshotMap.delete(key);
    }
    for (const item of res?.pruned || []) {
      const key = buildPendingRebindBucketKey(item.subscriptionId, item.memberId || '');
      const rev = Number(item.revision || 0);
      if (rev > 0) settledRevByKey.set(key, Math.max(settledRevByKey.get(key) || 0, rev));
      const cur = lastSnapshotMap.get(key);
      if (cur && (!rev || cur.revision <= rev)) lastSnapshotMap.delete(key);
    }
  };

  const runSerialized = (fn) => {
    const task = inFlight.then(fn);
    inFlight = task.catch((err) => {
      console.warn('[sidecar] pending-rebinds watch pass failed:', err?.message || err);
    });
    return task;
  };

  function init() {
    stopped = false;
    try {
      const db = getDbFn();
      const cfg = readWatchConfig();
      if (!cfg) return;
      lastSnapshotMap = readSnapshotMap(db, cfg);
      for (const [key, rec] of lastSnapshotMap.entries()) {
        if (rec.revision > 0) {
          publishedPendingRevByKey.set(key, Math.max(publishedPendingRevByKey.get(key) || 0, rec.revision));
        }
      }
      initialized = true;
    } catch (err) {
      console.warn('[sidecar] pending-rebinds watch init failed:', err?.message || err);
    }
  }

  function promoteWithSnapshot({ nowMs = nowFn(), livenessAvailable = true, localConversations: convs = [] } = {}) {
    return runSerialized(async () => {
      const db = getDbFn();
      if (!db || typeof db.getKv !== 'function' || db.conn?.open === false || db.conn?.isOpen === false) {
        return { promoted: [], deferred: [] };
      }
      const cfg = readWatchConfig();
      if (!cfg) return { promoted: [], deferred: [] };
      const preMap = readSnapshotMap(db, cfg);
      if (!initialized) {
        lastSnapshotMap = preMap;
        initialized = true;
      } else {
        await emitWatchDiffSse(lastSnapshotMap, preMap);
        lastSnapshotMap = preMap;
      }
      const activeCfg = readWatchConfig();
      if (!activeCfg) return { promoted: [], deferred: [] };
      const res = await promoteReadyPendingRebinds({
        db,
        cfg: activeCfg,
        configPath,
        centerNodeId: String(db?.getClusterState?.()?.centerNodeId || '').trim(),
        centerHostId: hostAdapter?.id || '',
        livenessProbe: hostAdapter?.capabilities?.livenessProbe || 'none',
        livenessAvailable,
        localConversations: convs,
        events: buildEventBus(),
        nowMs,
        onControlSettled,
        shouldAbort: () => !readWatchConfig(),
      });
      markPromoteOutcomesSettled(res);
      return res;
    });
  }

  function checkWatchTick() {
    return runSerialized(async () => {
      const db = getDbFn();
      if (!db || typeof db.getKv !== 'function' || db.conn?.open === false || db.conn?.isOpen === false) return;
      const cfg = readWatchConfig();
      if (!cfg) return;
      const curMap = readSnapshotMap(db, cfg);
      if (!initialized) {
        lastSnapshotMap = curMap;
        initialized = true;
      } else {
        await emitWatchDiffSse(lastSnapshotMap, curMap);
        lastSnapshotMap = curMap;
      }
      if (lastSnapshotMap.size > 0) {
        const preProbeCfg = readWatchConfig();
        if (!preProbeCfg) return;
        const isApi = hostAdapter?.capabilities?.livenessProbe === 'api';
        const snap = isApi
          ? await fetchDaemonConversationsSnapshot({
              localConversations,
              listLocalConversationsFn,
              activeHostAdapter: hostAdapter,
              fetchFn,
            })
          : { livenessAvailable: true, conversationsSnapshot: [] };
        const activeCfg = readWatchConfig();
        if (!activeCfg) return;
        const res = await promoteReadyPendingRebinds({
          db,
          cfg: activeCfg,
          configPath,
          centerNodeId: String(db?.getClusterState?.()?.centerNodeId || '').trim(),
          centerHostId: hostAdapter?.id || '',
          livenessProbe: isApi ? 'api' : 'none',
          livenessAvailable: snap.livenessAvailable,
          localConversations: snap.conversationsSnapshot,
          events: buildEventBus(),
          nowMs: nowFn(),
          onControlSettled,
          shouldAbort: () => !readWatchConfig(),
        });
        markPromoteOutcomesSettled(res);
      }
    });
  }

  async function waitForIdle() {
    await inFlight;
  }

  function stop() {
    stopped = true;
    unsubControlEvents?.();
  }

  return { init, promoteWithSnapshot, checkWatchTick, waitForIdle, stop };
}
