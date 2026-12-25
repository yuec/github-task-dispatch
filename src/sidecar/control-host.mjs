import crypto from 'node:crypto';
import path from 'node:path';
import { createControlServer } from '../control/server.mjs';
import { isChannelScopedSlackError } from '../shared/channels/index.mjs';
import { loadOrCreateNodeIdentity } from '../shared/cluster/identity.mjs';
import { createLanDiscovery } from '../shared/cluster/lan-discovery.mjs';
import { loadConfig, selectActiveControlChannelSubs } from '../shared/config.mjs';
import { getSharedDb } from '../shared/db.mjs';
import { getClusterState, initOrGetClusterState, listTrustedPeers } from '../shared/db/cluster-state.mjs';
import { getDataDir } from '../shared/paths.mjs';

/**
 * Validate an explicit `--host` / `hostOverride` argument (fail-closed on empty values).
 */
export function parseExplicitControlHost(raw, label = '--host') {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`Invalid ${label}: non-empty host is required`);
  }
  return raw.trim();
}

/**
 * Validate an explicit `--port` / `portOverride` argument (must be integer 0..65535).
 */
export function parseExplicitControlPort(raw, label = '--port') {
  if (raw === undefined) return undefined;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw > 65535) {
      throw new Error(`Invalid ${label} "${raw}": expected integer between 0 and 65535`);
    }
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`Invalid ${label} "${raw}": expected integer between 0 and 65535`);
    }
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < 0 || n > 65535) {
      throw new Error(`Invalid ${label} "${raw}": expected integer between 0 and 65535`);
    }
    return n;
  }
  throw new Error(`Invalid ${label} "${String(raw)}": expected integer between 0 and 65535`);
}

function clearControlRuntimeKv(db) {
  if (!db) return;
  if (db.conn && db.conn.open !== false && db.conn.isOpen !== false && typeof db.conn.prepare === 'function') {
    db.conn.prepare('DELETE FROM kv_store WHERE key = ?').run('control_runtime');
    return;
  }
  if (typeof db.setKv === 'function') {
    db.setKv('control_runtime', null, Date.now());
  }
}

/**
 * Create a thin host lifecycle hook that manages the `proto: 1` Control HTTPS Server
 * according to `cfg.controlServer.enabled` (opt-in by default) and persists runtime
 * discovery metadata strictly in `kv_store['control_runtime']`.
 */
export function createControlHost({
  getDbFn = getSharedDb,
  getDataDirFn = getDataDir,
  loadConfigFn = null,
  mode = 'host-managed',
  pid = process.pid,
  forceEnable = mode === 'standalone-control',
  host: hostOverride = undefined,
  port: portOverride = undefined,
  createDiscoveryFn = createLanDiscovery,
} = {}) {
  let activeServer = null;
  let activeDiscovery = null;
  let activeRuntime = null;
  let startPromise = null;
  let stopPromise = null;

  const readConfig = () => {
    if (typeof loadConfigFn === 'function') {
      return loadConfigFn();
    }
    const dir = getDataDirFn();
    return loadConfig(path.join(dir, 'config.json'));
  };

  async function start() {
    if (activeServer && activeRuntime) {
      return { started: true, runtime: activeRuntime, server: activeServer };
    }
    if (startPromise) {
      return startPromise;
    }

    stopPromise = null;
    startPromise = (async () => {
      const cfg = readConfig();
      const ctrlCfg = cfg?.controlServer || {};
      if (!forceEnable && !ctrlCfg.enabled) {
        return { started: false, runtime: null, server: null };
      }

      const dataDir = path.resolve(getDataDirFn());
      const db = getDbFn();
      const conn = db?.conn || db;
      const identity = loadOrCreateNodeIdentity(dataDir);
      const existingCluster = db?.getClusterState ? db.getClusterState() : getClusterState(conn);
      const clusterState = existingCluster
        ? existingCluster
        : db?.initOrGetClusterState
          ? db.initOrGetClusterState({
              clusterId: `cluster:${crypto.randomUUID()}`,
              centerNodeId: identity.nodeId,
            })
          : initOrGetClusterState(conn, {
              clusterId: `cluster:${crypto.randomUUID()}`,
              centerNodeId: identity.nodeId,
            });

      const listenHost =
        hostOverride !== undefined
          ? parseExplicitControlHost(hostOverride, 'hostOverride')
          : ctrlCfg.host || '127.0.0.1';
      let listenPort;
      if (portOverride !== undefined) {
        listenPort = parseExplicitControlPort(portOverride, 'portOverride');
      } else {
        const rawPort = Number(ctrlCfg.port ?? 0);
        listenPort = Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 0;
      }

      const server = await createControlServer({
        db,
        identity,
        clusterId: clusterState.clusterId,
        host: listenHost,
        port: listenPort,
      });

      const startedAt = Date.now();
      const runtime = {
        url: server.url,
        host: server.host,
        port: server.port,
        pid,
        mode,
        instanceBootId: server.instanceBootId,
        pubKeyFp: server.pubKeyFp,
        startedAt,
      };
      activeServer = server;
      activeRuntime = runtime;

      const discoveryMode = cfg?.controlClient?.discoveryMode || 'lan';
      if (discoveryMode === 'lan' && typeof createDiscoveryFn === 'function') {
        const discovery = createDiscoveryFn({
          nodeId: identity.nodeId,
          pubKeyFp: server.pubKeyFp,
          centerNodeId: clusterState.centerNodeId,
          controlEpoch: Number(clusterState.controlEpoch || 1),
          instanceBootId: server.instanceBootId,
          httpsPort: server.port,
          getBeaconSnapshot: () => {
            const curConn = db?.conn || db;
            let curState = null;
            if (curConn && curConn.open !== false && curConn.isOpen !== false) {
              try {
                curState = db?.getClusterState ? db.getClusterState() : getClusterState(curConn);
              } catch (err) {
                console.error('[control-host] failed reading cluster_state:', err?.message || err);
                curState = null;
              }
            }
            let curCfg = null;
            try {
              curCfg = readConfig();
            } catch (err) {
              console.error('[control-host] failed reading config for beacon snapshot:', err?.message || err);
            }
            const scopeKeys = Array.isArray(curCfg?.repos)
              ? curCfg.repos.map((r) => r?.scopeKey).filter(Boolean)
              : [];
            return {
              onlineHostIds: [],
              scopeKeys,
              clusterSalt: curState?.clusterSalt || '',
              saltEpoch: Number(curState?.saltEpoch ?? clusterState.saltEpoch ?? 1),
              centerNodeId: curState?.centerNodeId || clusterState.centerNodeId,
              controlEpoch: Number(curState?.controlEpoch ?? clusterState.controlEpoch ?? 1),
              httpsPort: server.port,
            };
          },
          getPairedPeerIdsFn: () => {
            const curConn = db?.conn || db;
            if (!curConn || curConn.open === false || curConn.isOpen === false) return [];
            try {
              return listTrustedPeers(curConn).map((p) => p.nodeId);
            } catch (err) {
              console.error('[control-host] failed reading trusted_peers:', err?.message || err);
              return [];
            }
          },
        });
        try {
          await discovery.start();
          activeDiscovery = discovery;
        } catch (err) {
          activeServer = null;
          activeRuntime = null;
          await server.close();
          throw err;
        }
      }

      if (typeof db?.setKv === 'function') {
        db.setKv('control_runtime', runtime, startedAt);
      }

      return { started: true, runtime, server };
    })();

    try {
      return await startPromise;
    } finally {
      startPromise = null;
    }
  }

  async function stop() {
    if (stopPromise) {
      return stopPromise;
    }
    stopPromise = (async () => {
      if (startPromise) {
        await startPromise.catch((err) => {
          console.error('[control-host] pending start failed during stop:', err?.message || err);
        });
      }
      const discoveryToStop = activeDiscovery;
      const serverToClose = activeServer;
      const hadStarted = Boolean(serverToClose || activeRuntime || discoveryToStop);
      activeDiscovery = null;
      activeServer = null;
      activeRuntime = null;
      if (discoveryToStop) {
        await discoveryToStop.stop();
      }
      if (serverToClose) {
        await serverToClose.close();
      }
      if (!hadStarted) {
        return;
      }
      try {
        const db = getDbFn();
        clearControlRuntimeKv(db);
      } catch (err) {
        if (!/not open|closed/i.test(String(err?.message || ''))) {
          console.error('[control-host] failed clearing control_runtime:', err?.message || err);
        }
      }
    })();
    return stopPromise;
  }

  return {
    start,
    stop,
    getStatus: () => (activeRuntime ? { ...activeRuntime } : null),
  };
}

/**
 * Update per-account polling status snapshots in `kv_store['channel_runtime_status']`.
 */
export function updatePollingRuntimeStatus(db, cfg, results = [], nowMs = Date.now()) {
  if (typeof db?.getKv !== 'function' || typeof db?.setKv !== 'function') return;

  const activeSubs = selectActiveControlChannelSubs(cfg);
  const accountMap = new Map((cfg?.channelAccounts || []).map((a) => [a.id, a]));
  const resultBySub = new Map((Array.isArray(results) ? results : []).map((r) => [r.subscriptionId, r]));

  const activePollingAccounts = new Map();
  for (const sub of activeSubs) {
    const ch = sub.humanChannel;
    const acct = accountMap.get(ch.accountId);
    if (acct?.transportMode === 'socket') continue;
    let entry = activePollingAccounts.get(ch.accountId);
    if (!entry) {
      entry = {
        accountId: ch.accountId,
        provider: ch.provider,
        subscriptionIds: [],
        accountError: '',
        polledAny: false,
        resultsCount: 0,
      };
      activePollingAccounts.set(ch.accountId, entry);
    }
    entry.subscriptionIds.push(sub.id);
    const subRes = resultBySub.get(sub.id);
    if (subRes) {
      entry.resultsCount += 1;
      if (!subRes.skipped) {
        entry.polledAny = true;
      }
      if (subRes.error) {
        const isChannelErr =
          subRes.errorScope === 'channel' ||
          isChannelScopedSlackError(subRes.error, subRes.slackError);
        if (!isChannelErr && !entry.accountError) {
          entry.accountError = String(subRes.error);
        }
      }
    }
  }

  const cur = db.getKv('channel_runtime_status', {}) || {};
  const next = { ...cur };
  let changed = false;

  for (const [k, v] of Object.entries(cur)) {
    if (v?.transportMode === 'polling' && !activePollingAccounts.has(k)) {
      delete next[k];
      changed = true;
    }
  }

  for (const [accountId, info] of activePollingAccounts.entries()) {
    const prev = cur[accountId] || {};
    const allSkipped = info.resultsCount > 0 && !info.polledAny && !info.accountError;
    next[accountId] = {
      accountId,
      provider: info.provider,
      transportMode: 'polling',
      status: info.accountError
        ? 'error'
        : allSkipped
          ? prev.status || 'polling'
          : 'polling',
      lastError: info.accountError
        ? info.accountError
        : allSkipped
          ? String(prev.lastError || '')
          : '',
      connectedAt: 0,
      lastEventAt: Number(prev.lastEventAt || 0),
      lastPollAt: allSkipped ? Number(prev.lastPollAt || 0) : nowMs,
      nextRetryAt: 0,
      retryCount: 0,
      subscriptionIds: info.subscriptionIds,
      updatedAt: nowMs,
    };
    changed = true;
  }

  if (changed) {
    db.setKv('channel_runtime_status', next, nowMs);
  }
}
