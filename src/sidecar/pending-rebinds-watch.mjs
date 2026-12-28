import { promoteReadyPendingRebinds } from '../shared/operations/pending-rebinds.mjs';
import { getPendingRebindsMap } from '../shared/pending-rebinds-store.mjs';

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
} = {}) {
  let lastSnapshotMap = new Map();
  let initialized = false;
  let inFlight = Promise.resolve();

  const buildEventBus = () =>
    controlHost && typeof controlHost.publishEvent === 'function'
      ? { publish: (evt) => controlHost.publishEvent(evt) }
      : null;

  const readSnapshotMap = (db, cfg) => {
    const out = new Map();
    if (!db || typeof db.getKv !== 'function') return out;
    const roleBySub = new Map(
      (Array.isArray(cfg?.subscriptions) ? cfg.subscriptions : []).map((s) => [s.id, s.role || ''])
    );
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
    for (const [key, prev] of prevMap.entries()) {
      if (curMap.has(key)) continue;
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
  };

  const runSerialized = (fn) => {
    const task = inFlight.then(fn);
    inFlight = task.catch((err) => {
      console.warn('[sidecar] pending-rebinds watch pass failed:', err?.message || err);
    });
    return task;
  };

  function init() {
    try {
      const db = getDbFn();
      const cfg = loadConfigFn();
      lastSnapshotMap = readSnapshotMap(db, cfg);
      initialized = true;
    } catch (err) {
      console.warn('[sidecar] pending-rebinds watch init failed:', err?.message || err);
    }
  }

  function promoteWithSnapshot({ nowMs = nowFn(), livenessAvailable = true, localConversations: convs = [] } = {}) {
    return runSerialized(async () => {
      const db = getDbFn();
      if (!db || typeof db.getKv !== 'function') return { promoted: [], deferred: [] };
      const cfg = loadConfigFn();
      const res = await promoteReadyPendingRebinds({
        db,
        cfg,
        configPath,
        centerNodeId: String(db?.getClusterState?.()?.centerNodeId || '').trim(),
        centerHostId: hostAdapter?.id || '',
        livenessProbe: hostAdapter?.capabilities?.livenessProbe || 'none',
        livenessAvailable,
        localConversations: convs,
        events: buildEventBus(),
        nowMs,
        onControlSettled,
      });
      lastSnapshotMap = readSnapshotMap(db, loadConfigFn());
      initialized = true;
      return res;
    });
  }

  function checkWatchTick() {
    return runSerialized(async () => {
      const db = getDbFn();
      if (!db || typeof db.getKv !== 'function') return;
      const cfg = loadConfigFn();
      const curMap = readSnapshotMap(db, cfg);
      if (!initialized) {
        lastSnapshotMap = curMap;
        initialized = true;
      } else {
        await emitWatchDiffSse(lastSnapshotMap, curMap);
      }
      if (curMap.size > 0) {
        const isApi = hostAdapter?.capabilities?.livenessProbe === 'api';
        const snap = isApi
          ? await fetchDaemonConversationsSnapshot({
              localConversations,
              listLocalConversationsFn,
              activeHostAdapter: hostAdapter,
              fetchFn,
            })
          : { livenessAvailable: true, conversationsSnapshot: [] };
        await promoteReadyPendingRebinds({
          db,
          cfg,
          configPath,
          centerNodeId: String(db?.getClusterState?.()?.centerNodeId || '').trim(),
          centerHostId: hostAdapter?.id || '',
          livenessProbe: isApi ? 'api' : 'none',
          livenessAvailable: snap.livenessAvailable,
          localConversations: snap.conversationsSnapshot,
          events: buildEventBus(),
          nowMs: nowFn(),
          onControlSettled,
        });
        lastSnapshotMap = readSnapshotMap(db, loadConfigFn());
      } else {
        lastSnapshotMap = curMap;
      }
    });
  }

  async function waitForIdle() {
    await inFlight;
  }

  return { init, promoteWithSnapshot, checkWatchTick, waitForIdle };
}
