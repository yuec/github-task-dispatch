import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createControlServer } from '../control/server.mjs';
import { isChannelScopedSlackError } from '../shared/channels/index.mjs';
import { loadOrCreateNodeIdentity } from '../shared/cluster/identity.mjs';
import { createLanDiscovery } from '../shared/cluster/lan-discovery.mjs';
import { isWildcardHost } from '../shared/cluster/pairing.mjs';
import { loadConfig, selectActiveControlChannelSubs } from '../shared/config.mjs';
import { getSharedDb } from '../shared/db.mjs';
import { getClusterState, initOrGetClusterState, listTrustedPeers } from '../shared/db/cluster-state.mjs';
import { getDataDir } from '../shared/paths.mjs';
import { createEpochFence } from './epoch-fence.mjs';

export { isWildcardHost };

const FORBIDDEN_CTRL_OR_MID_DOT_RE = /[\x00-\x1f\x7f\u00b7]/;
const SENSITIVE_ERROR_PATTERN =
  /(xoxb|xapp|xoxe-1|xoxp)-[0-9]{6,}|\bgh[opsur]_[A-Za-z0-9]{36,}|\bgithub_pat_[A-Za-z0-9_]{50,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

function sanitizeDisplayName(raw) {
  return String(raw || '')
    .replace(/[\x00-\x1f\x7f\u00b7]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 128)
    .trim();
}

function sanitizeRuntimeError(err) {
  const raw = String(err?.message || err || 'Control host error');
  return raw
    .replace(SENSITIVE_ERROR_PATTERN, '[REDACTED]')
    .replace(/[\x00-\x1f\x7f\u00b7]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 512);
}

/**
 * Derive a clean default Control display name from `hostAdapter?.name` and short local hostname.
 */
export function resolveDefaultControlDisplayName(hostAdapter) {
  const adapterName = sanitizeDisplayName(hostAdapter?.name || '');
  const rawHost = typeof os.hostname === 'function' ? String(os.hostname() || '') : '';
  const shortHost = sanitizeDisplayName(rawHost.split('.')[0] || '');
  if (adapterName && shortHost) {
    return sanitizeDisplayName(`${adapterName} - ${shortHost}`);
  }
  return adapterName || shortHost || 'Control Host';
}

/**
 * Collect candidate non-internal IPv4 `https://<ip>:<port>` URLs for wildcard bind hosts.
 * Accepts integer ports 1..65535 only and excludes wildcard, internal, loopback, and zone-ID addresses.
 */
export function collectLanCandidateUrls(port, { listInterfacesFn = os.networkInterfaces } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return [];
  }
  const ifaces = typeof listInterfacesFn === 'function' ? listInterfacesFn() : {};
  const urls = [];
  const seen = new Set();
  for (const addrs of Object.values(ifaces || {})) {
    for (const addr of Array.isArray(addrs) ? addrs : []) {
      if (!addr || addr.internal) continue;
      if (addr.family !== 'IPv4' && addr.family !== 4) continue;
      const ip = String(addr.address || '').trim();
      if (!ip || ip.includes('%')) continue;
      if (!net.isIPv4(ip) || isWildcardHost(ip) || ip.startsWith('127.')) continue;
      const candidate = `https://${ip}:${port}`;
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      urls.push(candidate);
    }
  }
  return urls;
}

/**
 * Validate an explicit `--host` / `hostOverride` argument (fail-closed on empty or malformed values).
 */
export function parseExplicitControlHost(raw, label = '--host') {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`Invalid ${label}: non-empty host is required`);
  }
  const trimmed = raw.trim();
  if (/\s/.test(trimmed) || FORBIDDEN_CTRL_OR_MID_DOT_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}: whitespace and control characters are forbidden`);
  }
  return trimmed;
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

function sameRestartTuple(a, b) {
  return (
    Boolean(a) &&
    Boolean(b) &&
    a.enabled === b.enabled &&
    a.host === b.host &&
    a.port === b.port &&
    a.discoveryMode === b.discoveryMode
  );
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
  configPath = '',
  hostAdapter = null,
  mode = 'host-managed',
  pid = process.pid,
  forceEnable = mode === 'standalone-control',
  host: hostOverride = undefined,
  port: portOverride = undefined,
  createDiscoveryFn = createLanDiscovery,
  onRebindSettled = null,
} = {}) {
  let lateOnRebindSettled = null;
  const fenceListeners = new Set();
  const handleRebindSettled = async (evt) => {
    if (typeof onRebindSettled === 'function') await onRebindSettled(evt);
    if (typeof lateOnRebindSettled === 'function') await lateOnRebindSettled(evt);
  };
  const notifyFenceListeners = (evt) => {
    for (const fn of [...fenceListeners]) {
      try {
        fn(evt);
      } catch (err) {
        console.error('[control-host] fence listener failed:', err?.message || err);
      }
    }
  };
  const eventSubscribers = new Set();
  let activeEventsUnsub = null;
  let activeServer = null;
  let activeDiscovery = null;
  let activeRuntime = null;
  let activeTuple = null;
  let lastAttemptKey = '';
  let lastFailedRuntime = null;
  let closed = false;
  let syncInFlight = null;
  let resyncNeeded = false;
  let forceRetryPending = false;
  let stopPromise = null;
  const revokedPeerTimes = new Map();

  const resolveEffectiveConfigPath = () => {
    const explicit = String(configPath || '').trim();
    if (explicit) return path.resolve(explicit);
    return path.join(path.resolve(getDataDirFn()), 'config.json');
  };

  const readConfig = () => {
    if (typeof loadConfigFn === 'function') {
      return loadConfigFn();
    }
    return loadConfig(resolveEffectiveConfigPath());
  };

  function syncRevokedPeers(conn, server) {
    if (!conn || conn.open === false || conn.isOpen === false || typeof conn.prepare !== 'function') return;
    if (!server?.events?.closePeer) return;
    const rows = conn
      .prepare('SELECT node_id, revoked_at FROM trusted_peers WHERE revoked_at IS NOT NULL')
      .all();
    const currentRevoked = new Map();
    for (const row of rows) {
      const nodeId = String(row?.node_id || '').trim();
      const revokedAt = Number(row?.revoked_at);
      if (!nodeId || !Number.isFinite(revokedAt)) continue;
      currentRevoked.set(nodeId, revokedAt);
    }
    for (const prevNodeId of [...revokedPeerTimes.keys()]) {
      if (!currentRevoked.has(prevNodeId)) {
        revokedPeerTimes.delete(prevNodeId);
      }
    }
    for (const [nodeId, revokedAt] of currentRevoked.entries()) {
      if (revokedPeerTimes.get(nodeId) !== revokedAt) {
        revokedPeerTimes.set(nodeId, revokedAt);
        server.events.closePeer(nodeId, 'PEER_REVOKED');
      }
    }
  }

  async function closeActiveResources({ clearKv = false } = {}) {
    const discoveryToStop = activeDiscovery;
    const serverToClose = activeServer;
    const hadActive = Boolean(serverToClose || activeRuntime || discoveryToStop || lastFailedRuntime);
    activeEventsUnsub?.();
    activeEventsUnsub = null;
    activeDiscovery = null;
    activeServer = null;
    activeRuntime = null;
    activeTuple = null;
    revokedPeerTimes.clear();
    if (discoveryToStop) {
      await discoveryToStop.stop();
    }
    if (serverToClose) {
      await serverToClose.close();
    }
    if (clearKv && hadActive) {
      lastFailedRuntime = null;
      try {
        clearControlRuntimeKv(getDbFn());
      } catch (err) {
        if (!/not open|closed/i.test(String(err?.message || ''))) {
          console.error('[control-host] failed clearing control_runtime:', err?.message || err);
        }
      }
    }
  }

  async function applyConfigOnce({ forceRetry = false } = {}) {
    if (closed) {
      return { started: false, runtime: null, server: null };
    }

    let cfg;
    try {
      cfg = readConfig();
    } catch (err) {
      return {
        started: Boolean(activeServer),
        runtime: activeRuntime ? { ...activeRuntime } : null,
        server: activeServer,
        error: err,
      };
    }

    const ctrlCfg = cfg?.controlServer || {};
    const effectiveEnabled = Boolean(forceEnable || ctrlCfg.enabled);
    const discoveryMode = cfg?.controlClient?.discoveryMode || 'lan';
    const rawDisplayName = typeof ctrlCfg.displayName === 'string' ? sanitizeDisplayName(ctrlCfg.displayName) : '';
    const effectiveDisplayName = rawDisplayName || resolveDefaultControlDisplayName(hostAdapter);

    if (!effectiveEnabled) {
      lastAttemptKey = JSON.stringify([false, '', 0, discoveryMode]);
      if (activeServer || activeDiscovery || activeRuntime || lastFailedRuntime) {
        await closeActiveResources({ clearKv: true });
      }
      return { started: false, runtime: null, server: null };
    }

    const rawHostInput = hostOverride !== undefined ? hostOverride : ctrlCfg.host !== undefined ? ctrlCfg.host : '127.0.0.1';
    const rawPortInput = portOverride !== undefined ? portOverride : ctrlCfg.port !== undefined ? ctrlCfg.port : 0;
    const attemptKey = JSON.stringify([true, rawHostInput, rawPortInput, discoveryMode]);

    if (!activeServer && !forceRetry && lastAttemptKey === attemptKey && lastFailedRuntime) {
      return { started: false, runtime: lastFailedRuntime, server: null, skippedRetry: true };
    }

    let listenHost = '127.0.0.1';
    let listenPort = 0;
    let paramsValid = false;
    try {
      listenHost =
        hostOverride !== undefined
          ? parseExplicitControlHost(hostOverride, 'hostOverride')
          : ctrlCfg.host !== undefined
            ? parseExplicitControlHost(ctrlCfg.host, 'controlServer.host')
            : '127.0.0.1';
      listenPort =
        portOverride !== undefined
          ? parseExplicitControlPort(portOverride, 'portOverride')
          : ctrlCfg.port !== undefined
            ? parseExplicitControlPort(ctrlCfg.port, 'controlServer.port')
            : 0;
      paramsValid = true;
    } catch (paramErr) {
      lastAttemptKey = attemptKey;
      await closeActiveResources({ clearKv: false });
      const dataDir = path.resolve(getDataDirFn());
      const db = getDbFn();
      const identity = loadOrCreateNodeIdentity(dataDir);
      const nowMs = Date.now();
      const errorRuntime = {
        listening: false,
        url: '',
        host: typeof rawHostInput === 'string' ? rawHostInput.trim() : '',
        port: Number.isInteger(Number(rawPortInput)) ? Number(rawPortInput) : 0,
        pid,
        mode,
        nodeId: identity.nodeId,
        pubKeyFp: identity.pubKeyFp,
        displayName: effectiveDisplayName,
        updatedAt: nowMs,
        lastError: sanitizeRuntimeError(paramErr),
      };
      lastFailedRuntime = errorRuntime;
      if (!closed && typeof db?.setKv === 'function') {
        db.setKv('control_runtime', errorRuntime, nowMs);
      }
      return { started: false, runtime: errorRuntime, server: null, error: paramErr };
    }

    const desiredTuple = {
      enabled: true,
      host: listenHost,
      port: listenPort,
      displayName: effectiveDisplayName,
      discoveryMode,
    };

    if (activeServer && activeRuntime && activeTuple && sameRestartTuple(activeTuple, desiredTuple)) {
      const db = getDbFn();
      const conn = db?.conn || db;
      if (activeTuple.displayName !== effectiveDisplayName) {
        const nowMs = Date.now();
        activeTuple = { ...activeTuple, displayName: effectiveDisplayName };
        activeRuntime = { ...activeRuntime, displayName: effectiveDisplayName, updatedAt: nowMs };
        if (!closed && typeof db?.setKv === 'function') {
          db.setKv('control_runtime', activeRuntime, nowMs);
        }
      }
      syncRevokedPeers(conn, activeServer);
      return { started: true, runtime: activeRuntime, server: activeServer };
    }

    if (activeServer || activeDiscovery || activeRuntime) {
      await closeActiveResources({ clearKv: false });
      if (closed) {
        return { started: false, runtime: null, server: null };
      }
    }

    lastAttemptKey = attemptKey;
    const dataDir = path.resolve(getDataDirFn());
    const effectiveConfigPath = resolveEffectiveConfigPath();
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

    let server = null;
    let discovery = null;
    try {
      server = await createControlServer({
        db,
        identity,
        clusterId: clusterState.clusterId,
        host: listenHost,
        port: listenPort,
        configPath: effectiveConfigPath,
        centerHostId: hostAdapter?.id || '',
        hostAdapter,
        livenessPollIntervalMs: hostAdapter?.capabilities?.livenessProbe === 'api' ? 4000 : 0,
        onRebindSettled: handleRebindSettled,
        onFenceChanged: notifyFenceListeners,
      });

      if (closed) {
        await server.close();
        return { started: false, runtime: null, server: null };
      }

      const startedAt = Date.now();
      const runtime = {
        listening: true,
        url: server.url,
        host: server.host,
        port: server.port,
        pid,
        mode,
        nodeId: identity.nodeId,
        instanceBootId: server.instanceBootId,
        pubKeyFp: server.pubKeyFp,
        displayName: effectiveDisplayName,
        startedAt,
        updatedAt: startedAt,
        lastError: '',
      };

      if (discoveryMode === 'lan' && typeof createDiscoveryFn === 'function') {
        const beaconFence = createEpochFence({
          getDbFn,
          getDataDirFn,
          getIdentityFn: () => identity,
          instanceBootId: server.instanceBootId,
          onFenceChanged: (evt) => {
            server?.events?.closeAllSessions?.(
              evt?.reason === 'SPLIT_BRAIN_CONFLICT' ? 'SPLIT_BRAIN_CONFLICT' : 'CONTROL_FENCED'
            );
            notifyFenceListeners(evt);
          },
        });
        discovery = createDiscoveryFn({
          nodeId: identity.nodeId,
          pubKeyFp: server.pubKeyFp,
          centerNodeId: clusterState.centerNodeId,
          controlEpoch: Number(clusterState.controlEpoch || 1),
          instanceBootId: server.instanceBootId,
          httpsPort: server.port,
          onBeacon: (beacon) => void beaconFence.handleBeacon(beacon),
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
        await discovery.start();
        if (closed) {
          await discovery.stop();
          await server.close();
          return { started: false, runtime: null, server: null };
        }
      }

      if (closed) {
        if (discovery) await discovery.stop();
        await server.close();
        return { started: false, runtime: null, server: null };
      }

      activeEventsUnsub?.();
      activeEventsUnsub =
        server.events?.subscribe?.((evt) => {
          for (const fn of [...eventSubscribers]) {
            try {
              fn(evt);
            } catch (err) {
              console.error('[control-host] event subscriber error:', err?.message || err);
            }
          }
        }) || null;
      activeServer = server;
      activeDiscovery = discovery;
      activeRuntime = runtime;
      activeTuple = { ...desiredTuple };
      lastFailedRuntime = null;

      if (typeof db?.setKv === 'function') {
        db.setKv('control_runtime', runtime, startedAt);
      }
      syncRevokedPeers(conn, server);
      return { started: true, runtime, server };
    } catch (err) {
      if (discovery) {
        await discovery.stop().catch((stopErr) => {
          console.error('[control-host] failed stopping discovery on error:', stopErr?.message || stopErr);
        });
      }
      if (server) {
        await server.close().catch((closeErr) => {
          console.error('[control-host] failed closing server on error:', closeErr?.message || closeErr);
        });
      }
      if (closed) {
        return { started: false, runtime: null, server: null };
      }
      const nowMs = Date.now();
      const errorRuntime = {
        listening: false,
        url: '',
        host: paramsValid ? listenHost : '',
        port: paramsValid ? listenPort : 0,
        pid,
        mode,
        nodeId: identity.nodeId,
        pubKeyFp: identity.pubKeyFp,
        displayName: effectiveDisplayName,
        updatedAt: nowMs,
        lastError: sanitizeRuntimeError(err),
      };
      lastFailedRuntime = errorRuntime;
      if (typeof db?.setKv === 'function') {
        db.setKv('control_runtime', errorRuntime, nowMs);
      }
      return { started: false, runtime: errorRuntime, server: null, error: err };
    }
  }

  async function syncWithConfig({ forceRetry = false } = {}) {
    if (closed) {
      return { started: false, runtime: null, server: null, stopped: true };
    }
    if (forceRetry) {
      forceRetryPending = true;
    }
    if (syncInFlight) {
      resyncNeeded = true;
      return syncInFlight;
    }
    syncInFlight = (async () => {
      let lastResult = {
        started: Boolean(activeServer),
        runtime: activeRuntime ? { ...activeRuntime } : null,
        server: activeServer,
      };
      try {
        do {
          resyncNeeded = false;
          if (closed) break;
          const retryNow = forceRetryPending;
          forceRetryPending = false;
          lastResult = await applyConfigOnce({ forceRetry: retryNow });
        } while (resyncNeeded && !closed);
        return lastResult;
      } finally {
        syncInFlight = null;
      }
    })();
    return syncInFlight;
  }

  async function start() {
    if (closed) {
      return { started: false, runtime: null, server: null };
    }
    if (activeServer && activeRuntime && !syncInFlight) {
      return { started: true, runtime: activeRuntime, server: activeServer };
    }
    const res = await syncWithConfig({ forceRetry: true });
    if (res?.error) {
      throw res.error;
    }
    return {
      started: Boolean(res?.started),
      runtime: res?.runtime || null,
      server: res?.server || null,
    };
  }

  async function stop() {
    closed = true;
    resyncNeeded = false;
    forceRetryPending = false;
    if (stopPromise) {
      return stopPromise;
    }
    stopPromise = (async () => {
      if (syncInFlight) {
        await syncInFlight.catch((err) => {
          console.error('[control-host] pending sync failed during stop:', err?.message || err);
        });
      }
      activeEventsUnsub?.();
      activeEventsUnsub = null;
      const discoveryToStop = activeDiscovery;
      const serverToClose = activeServer;
      const hadStarted = Boolean(serverToClose || activeRuntime || discoveryToStop);
      activeDiscovery = null;
      activeServer = null;
      activeRuntime = null;
      activeTuple = null;
      lastAttemptKey = '';
      lastFailedRuntime = null;
      revokedPeerTimes.clear();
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
    syncWithConfig,
    getStatus: () => (activeRuntime ? { ...activeRuntime } : null),
    publishEvent: (evt) => activeServer?.events?.publish?.(evt),
    subscribeEvents: (fn) => {
      if (typeof fn !== 'function') return () => {};
      eventSubscribers.add(fn);
      return () => eventSubscribers.delete(fn);
    },
    setOnRebindSettled: (fn) => {
      lateOnRebindSettled = typeof fn === 'function' ? fn : null;
    },
    setOnFenceChanged: (fn) => {
      if (typeof fn !== 'function') return () => {};
      fenceListeners.add(fn);
      return () => fenceListeners.delete(fn);
    },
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
