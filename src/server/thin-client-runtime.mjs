import fs from 'node:fs';
import path from 'node:path';
import { createControlClient } from '../client/control-client.mjs';
import { DEFAULT_WRITE_TIMEOUT_MS } from '../client/control-client-mutations.mjs';
import { createRemoteDispatchWorker } from '../client/remote-dispatch-worker.mjs';
import {
  createEmptyChannelInboxSummary,
  createEmptyDependencySummary,
  normalizeInvalidationScopeKeys,
} from '../client/control-client-state.mjs';
import { deriveNodeId, loadOrCreateNodeIdentity } from '../shared/cluster/identity.mjs';
import { createLanDiscovery } from '../shared/cluster/lan-discovery.mjs';
import { loadConfig } from '../shared/config.mjs';
import { resolveActiveHostAdapter } from '../shared/hosts/index.mjs';
import { getDataDir } from '../shared/paths.mjs';
import { parseScopeKey, resolveScopeComponents } from '../shared/scope-key.mjs';
import { isThinClientConfig } from './client-state.mjs';

const MAX_CACHED_SCOPES = 32;

let activeThinClient = null;
let activeThinClientDiscovery = null;
let activeThinClientRemoteWorker = null;
let activeThinClientConfigKey = '';
let activeThinClientPairing = null;
let activeThinClientGeneration = 0;
let activeThinClientStartPromise = null;
let activeThinClientStartGeneration = 0;
let activeThinClientStartPairing = null;
let thinClientGeneration = 0;
const inFlightBootHandles = new Map();
const generationWaiters = new Set();

function notifyGenerationWaiters() {
  for (const fn of [...generationWaiters]) {
    try {
      fn();
    } catch (err) {
      if (process.env.GTD_DEBUG === '1') {
        console.warn('[thin-client-runtime] generation waiter failed:', err?.message || err);
      }
    }
  }
}

export function normalizeThinClientPairing(cc) {
  const obj = cc && typeof cc === 'object' ? cc : {};
  return {
    manualUrl: String(obj.manualUrl || '').trim(),
    expectedPubKeyFp: String(obj.expectedPubKeyFp || '').trim().toLowerCase(),
  };
}

export function sameThinClientPairing(a, b) {
  const na = normalizeThinClientPairing(a);
  const nb = normalizeThinClientPairing(b);
  return na.manualUrl === nb.manualUrl && na.expectedPubKeyFp === nb.expectedPubKeyFp;
}

const scopeSnapshotCache = new Map();
const scopeRequestSeq = new Map();
const scopeCompletedSeq = new Map();
let globalSnapshotInvalidationGen = 0;
const scopeSnapshotInvalidationGen = new Map();

function captureSnapshotInvalidationToken(scopeKey) {
  const clean = String(scopeKey || '').trim();
  return `${globalSnapshotInvalidationGen}:${clean ? scopeSnapshotInvalidationGen.get(clean) || 0 : 0}`;
}

function setBoundedScopeSnapshot(scopeKey, snapshot, seq) {
  if (!scopeKey) return;
  if (scopeSnapshotCache.has(scopeKey)) scopeSnapshotCache.delete(scopeKey);
  scopeSnapshotCache.set(scopeKey, { snapshot, seq, cachedAt: Date.now() });
  while (scopeSnapshotCache.size > MAX_CACHED_SCOPES) {
    const oldestKey = scopeSnapshotCache.keys().next().value;
    if (oldestKey === undefined) break;
    scopeSnapshotCache.delete(oldestKey);
  }
}

export function hasCachedScopeSnapshot(scopeKey = '') {
  const clean = typeof scopeKey === 'string' ? scopeKey.trim() : '';
  return Boolean(clean && scopeSnapshotCache.has(clean));
}

export function invalidateScopeSnapshotCache(scopeKey = '') {
  const clean = typeof scopeKey === 'string' ? scopeKey.trim() : '';
  if (clean) {
    scopeSnapshotCache.delete(clean);
    scopeSnapshotInvalidationGen.set(clean, (scopeSnapshotInvalidationGen.get(clean) || 0) + 1);
  } else {
    scopeSnapshotCache.clear();
    globalSnapshotInvalidationGen += 1;
  }
}

export function commitThinClientScopeSnapshot(scopeKey, snapshot) {
  const clean = String(scopeKey || '').trim();
  if (!clean || !snapshot || typeof snapshot !== 'object' || snapshot.scope == null) return;
  invalidateScopeSnapshotCache(clean);
  const nextSeq = (scopeRequestSeq.get(clean) || 0) + 1;
  scopeRequestSeq.set(clean, nextSeq);
  scopeCompletedSeq.set(clean, nextSeq);
  setBoundedScopeSnapshot(clean, snapshot, nextSeq);
}

export function getActiveThinClient() {
  return activeThinClient;
}

export function getThinClientRuntimeSnapshot() {
  return {
    generation: thinClientGeneration,
    activeClient: activeThinClient,
    activeGeneration: activeThinClientGeneration,
    activePairing: activeThinClientPairing ? { ...activeThinClientPairing } : null,
    booting: Boolean(activeThinClientStartPromise),
    bootGeneration: activeThinClientStartGeneration,
    bootPairing: activeThinClientStartPairing ? { ...activeThinClientStartPairing } : null,
  };
}

/**
 * Wait up to `timeoutMs` for an already-booting Thin Client matching the pinned generation
 * and pairing identity, without starting a new one or following a newer generation.
 */
export async function waitForActiveThinClient({
  timeoutMs = 2000,
  expectedGeneration = null,
  expectedPairing = null,
} = {}) {
  const isGenerationMismatch = () =>
    expectedGeneration !== null && thinClientGeneration !== expectedGeneration;
  const isPairingMismatch = (pairing) =>
    expectedPairing !== null && !sameThinClientPairing(pairing, expectedPairing);

  if (isGenerationMismatch()) {
    return { client: null, remoteWorker: null, timedOut: false, generationChanged: true };
  }
  if (activeThinClient) {
    if (
      (expectedGeneration !== null && activeThinClientGeneration !== expectedGeneration) ||
      isPairingMismatch(activeThinClientPairing)
    ) {
      return { client: null, remoteWorker: null, timedOut: false, generationChanged: true };
    }
    return {
      client: activeThinClient,
      remoteWorker: activeThinClientRemoteWorker,
      timedOut: false,
      generationChanged: false,
    };
  }
  if (!activeThinClientStartPromise) {
    return { client: null, remoteWorker: null, timedOut: false, generationChanged: false };
  }
  if (
    (expectedGeneration !== null && activeThinClientStartGeneration !== expectedGeneration) ||
    isPairingMismatch(activeThinClientStartPairing)
  ) {
    return { client: null, remoteWorker: null, timedOut: false, generationChanged: true };
  }

  const budgetMs = Math.max(0, Number(timeoutMs) || 0);
  const deadline = Date.now() + budgetMs;
  let timedOut = false;
  while (!activeThinClient && activeThinClientStartPromise) {
    if (isGenerationMismatch()) {
      return { client: null, remoteWorker: null, timedOut: false, generationChanged: true };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      timedOut = true;
      break;
    }
    const pending = activeThinClientStartPromise;
    let timer = null;
    let onGenChange = null;
    const raceRes = await Promise.race([
      pending.then(() => 'settled', () => 'settled'),
      new Promise((resolve) => {
        onGenChange = () => resolve('gen_changed');
        generationWaiters.add(onGenChange);
      }),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), remaining);
        timer.unref?.();
      }),
    ]);
    if (onGenChange) generationWaiters.delete(onGenChange);
    if (timer !== null) clearTimeout(timer);
    if (raceRes === 'gen_changed' || isGenerationMismatch()) {
      return { client: null, remoteWorker: null, timedOut: false, generationChanged: true };
    }
    if (raceRes === 'timeout') {
      timedOut = true;
      break;
    }
    if (pending === activeThinClientStartPromise && !activeThinClient) break;
  }

  if (isGenerationMismatch()) {
    return { client: null, remoteWorker: null, timedOut: false, generationChanged: true };
  }
  if (activeThinClient) {
    if (
      (expectedGeneration !== null && activeThinClientGeneration !== expectedGeneration) ||
      isPairingMismatch(activeThinClientPairing)
    ) {
      return { client: null, remoteWorker: null, timedOut: false, generationChanged: true };
    }
    return {
      client: activeThinClient,
      remoteWorker: activeThinClientRemoteWorker,
      timedOut: false,
      generationChanged: false,
    };
  }
  return {
    client: null,
    remoteWorker: null,
    timedOut,
    generationChanged: false,
  };
}

/**
 * Stop only the remote dispatch worker attached to the specified client instance and generation.
 */
export function stopRemoteWorkerForClient(client, expectedGeneration = null) {
  if (!client || activeThinClient !== client || !activeThinClientRemoteWorker) return false;
  if (expectedGeneration !== null && activeThinClientGeneration !== expectedGeneration) return false;
  activeThinClientRemoteWorker.stop();
  return true;
}

/**
 * Restart the remote dispatch worker only if `client` is still the active online client at its generation.
 */
export function restoreRemoteWorkerForClient(client, expectedGeneration = null) {
  if (!client || activeThinClient !== client || !activeThinClientRemoteWorker) return false;
  if (expectedGeneration !== null && activeThinClientGeneration !== expectedGeneration) return false;
  if (client.getState?.()?.connectionState !== 'online') return false;
  return Boolean(activeThinClientRemoteWorker.start());
}

export function detachActiveThinClient({ expectedGeneration = null, expectedPairing = null } = {}) {
  if (expectedGeneration !== null && thinClientGeneration !== expectedGeneration) {
    return Promise.resolve();
  }
  if (expectedPairing !== null) {
    if (activeThinClient) {
      if (!sameThinClientPairing(activeThinClientPairing, expectedPairing)) {
        return Promise.resolve();
      }
    } else if (activeThinClientStartPromise) {
      if (!sameThinClientPairing(activeThinClientStartPairing, expectedPairing)) {
        return Promise.resolve();
      }
    } else if (inFlightBootHandles.size === 0) {
      return Promise.resolve();
    }
  }
  thinClientGeneration += 1;
  notifyGenerationWaiters();
  const workerToStop = activeThinClientRemoteWorker;
  const clientToStop = activeThinClient;
  const discoveryToStop = activeThinClientDiscovery;
  const bootToStop = [...inFlightBootHandles.values()];
  inFlightBootHandles.clear();
  activeThinClientRemoteWorker = null;
  activeThinClient = null;
  activeThinClientDiscovery = null;
  activeThinClientConfigKey = '';
  activeThinClientPairing = null;
  activeThinClientGeneration = 0;
  activeThinClientStartPromise = null;
  activeThinClientStartGeneration = 0;
  activeThinClientStartPairing = null;
  scopeSnapshotCache.clear();
  scopeRequestSeq.clear();
  scopeCompletedSeq.clear();
  scopeSnapshotInvalidationGen.clear();
  globalSnapshotInvalidationGen += 1;
  const stopPromises = [];
  if (workerToStop) {
    workerToStop.stop();
  }
  if (clientToStop) {
    clientToStop.stop();
  }
  if (discoveryToStop) {
    stopPromises.push(discoveryToStop.stop().catch(() => {}));
  }
  for (const handles of bootToStop) {
    handles.remoteWorker?.stop?.();
    handles.client?.stop?.();
    if (handles.discovery) {
      stopPromises.push(handles.discovery.stop().catch(() => {}));
    }
  }
  if (stopPromises.length > 0) {
    return Promise.all(stopPromises).then(() => {});
  }
  return Promise.resolve();
}

async function waitForLatestThinClientState() {
  for (let i = 0; i < 4 && activeThinClientStartPromise; i += 1) {
    const pending = activeThinClientStartPromise;
    await pending.catch(() => null);
    if (pending === activeThinClientStartPromise) break;
  }
  return activeThinClient ? activeThinClient.getState() : null;
}

export function resolveRequestedScopeKey(baseState, { scopeKey = '', repo = '' } = {}) {
  const rawScope = String(scopeKey || '').trim();
  if (rawScope) {
    return parseScopeKey(rawScope)?.scopeKey || rawScope;
  }
  const rawRepo = String(repo || '').trim();
  if (!rawRepo) return '';
  const repos = Array.isArray(baseState?.directory?.repos)
    ? baseState.directory.repos
    : Array.isArray(baseState?.config?.repos)
      ? baseState.config.repos
      : [];
  const lower = rawRepo.toLowerCase();
  const matched = repos.find(
    (r) =>
      String(r?.scopeKey || '').trim() === rawRepo ||
      String(r?.repo || '').trim().toLowerCase() === lower
  );
  if (matched?.scopeKey) return String(matched.scopeKey).trim();
  const parsedAsScope = parseScopeKey(rawRepo);
  if (parsedAsScope?.scopeKey) return parsedAsScope.scopeKey;
  try {
    const resolved = resolveScopeComponents({ repo: rawRepo });
    if (resolved?.scopeKey) return resolved.scopeKey;
  } catch {
    // Pass unparseable repo strings through so Center fails closed with INVALID_SCOPE_KEY.
    return rawRepo;
  }
  return rawRepo;
}

function buildEmptyScopedState(baseState, targetScopeKey, { offline = false, offlineReason = '' } = {}) {
  const cleanBase = baseState && typeof baseState === 'object' ? baseState : {};
  const existingConfig = cleanBase.config && typeof cleanBase.config === 'object' ? cleanBase.config : {};
  return {
    ...cleanBase,
    ...(offline
      ? {
          connectionState: 'control_offline',
          readonlySnapshot: true,
          offlineReason: offlineReason || cleanBase.offlineReason || 'CONTROL_UNREACHABLE',
        }
      : {}),
    activeScopeKey: targetScopeKey,
    scopeKey: targetScopeKey,
    config: { ...existingConfig, subscriptions: [] },
    scope: null,
    tasks: [],
    tasksTruncated: false,
    occupancies: [],
    stageSummary: {},
    syncStates: {},
    agentStates: {},
    syncSummary: {},
    dependencySummary: createEmptyDependencySummary(),
    identityMismatches: {},
    dispatchLogs: [],
    channelCursors: [],
    channelRuntimeStatus: {},
    channelPreview: null,
    taskChannelThreads: [],
    pendingQuickReplyThreads: [],
    channelInboxItems: [],
    channelInboxSummary: createEmptyChannelInboxSummary(),
    factoryConfigDrift: {},
  };
}

function buildOfflineCachedScopeState(baseState, targetScopeKey, errCode = '') {
  const cached = scopeSnapshotCache.get(targetScopeKey)?.snapshot;
  const reason = errCode || baseState?.offlineReason || 'CONTROL_UNREACHABLE';
  if (!cached) {
    return buildEmptyScopedState(baseState, targetScopeKey, { offline: true, offlineReason: reason });
  }
  const hasBaseGuard = baseState && typeof baseState === 'object' && baseState.clusterRole !== undefined;
  return {
    ...cached,
    ...(hasBaseGuard
      ? {
          ...(baseState.controlEpoch !== undefined ? { controlEpoch: baseState.controlEpoch } : {}),
          clusterRole: baseState.clusterRole,
          maxKnownEpoch: baseState.maxKnownEpoch,
          fencedReason: baseState.fencedReason,
          conflict: baseState.conflict ? { ...baseState.conflict } : null,
          fencedAt: baseState.fencedAt,
        }
      : {}),
    connectionState: 'control_offline',
    readonlySnapshot: true,
    offlineReason: reason,
    lastSyncedAt: Math.max(Number(baseState?.lastSyncedAt || 0), Number(cached.lastSyncedAt || 0)),
    hostRuntimes: Array.isArray(baseState?.hostRuntimes) ? baseState.hostRuntimes : cached.hostRuntimes || [],
    networkDiagnostics: Array.isArray(baseState?.networkDiagnostics) ? baseState.networkDiagnostics : cached.networkDiagnostics || [],
    resolvedTarget: baseState?.resolvedTarget || cached.resolvedTarget,
  };
}

async function ensureActiveThinClient(cfg, hostAdapter = null) {
  const cc = cfg.controlClient || {};
  const { scopeMappings: _ignoredScopeMappings, ...ccKeyBase } = cc;
  const nextKey = JSON.stringify(ccKeyBase);
  if (activeThinClientConfigKey === nextKey) {
    if (activeThinClientStartPromise) {
      await activeThinClientStartPromise;
    }
    if (activeThinClientConfigKey !== nextKey) {
      return await waitForLatestThinClientState();
    }
    if (activeThinClient) {
      return activeThinClient.getState();
    }
  }

  const prevStopPromise = detachActiveThinClient();
  const myGen = ++thinClientGeneration;
  notifyGenerationWaiters();
  const myPairing = normalizeThinClientPairing(cc);
  activeThinClientConfigKey = nextKey;
  const bootHandles = { discovery: null, client: null, remoteWorker: null };
  inFlightBootHandles.set(myGen, bootHandles);

  const startPromise = (async () => {
    try {
      await prevStopPromise;
      if (myGen !== thinClientGeneration) return null;

    const dataDir = getDataDir();
    const keyPath = path.join(dataDir, 'identity', 'node.key');
    const identity = fs.existsSync(keyPath) ? loadOrCreateNodeIdentity(dataDir) : null;
    const expectedPubKeyFp = String(cc.expectedPubKeyFp || '').trim().toLowerCase();
    const centerNodeId = /^[0-9a-f]{64}$/.test(expectedPubKeyFp)
      ? deriveNodeId(expectedPubKeyFp)
      : '';

    let client = null;
    let discovery = null;
    const discoveryMode = String(cc.discoveryMode || 'lan').trim().toLowerCase();
    if (discoveryMode === 'lan') {
      const envLanPort = Number(process.env.GITHUB_TASK_DISPATCH_LAN_PORT || 0);
      const rawDiscovery = createLanDiscovery({
        nodeId: identity?.nodeId || '',
        pubKeyFp: identity?.pubKeyFp || '',
        centerNodeId,
        broadcastIntervalMs: 0,
        ...(Number.isInteger(envLanPort) && envLanPort > 0 && envLanPort <= 65535
          ? { port: envLanPort }
          : {}),
        onBeacon: (peer) => {
          if (
            client &&
            myGen === thinClientGeneration &&
            peer?.centerNodeId === centerNodeId &&
            peer?.pubKeyFp === expectedPubKeyFp
          ) {
            client.nudgeDiscovery?.();
          }
        },
      });
      try {
        await rawDiscovery.start();
        if (myGen !== thinClientGeneration) {
          await rawDiscovery.stop().catch(() => {});
          return null;
        }
        discovery = rawDiscovery;
        bootHandles.discovery = discovery;
      } catch (err) {
        await rawDiscovery.stop().catch(() => {});
        if (myGen !== thinClientGeneration) return null;
        const startErrDiag = {
          code: String(err?.code || 'DISCOVERY_START_FAILED'),
          iface: 'udp4',
          family: 'IPv4',
          message: String(err?.message || err),
          guidance:
            'LAN UDP discovery failed to start; configure manualUrl or check local network permissions.',
          tsMs: Date.now(),
        };
        discovery = {
          getPeers: () => [],
          getDiagnostics: () => [startErrDiag],
          stop: async () => {},
        };
      }
    }

    const effectiveAdapter = hostAdapter || resolveActiveHostAdapter(process.env);
    client = createControlClient({
      identity,
      centerNodeId,
      expectedPubKeyFp,
      controlClient: cc,
      hostAdapter: effectiveAdapter,
      discovery,
      requestTimeoutMs: 1500,
      writeTimeoutMs: DEFAULT_WRITE_TIMEOUT_MS,
      onStateInvalidated: ({ scopeKey: invScope, scopeKeys } = {}) => {
        if (Array.isArray(scopeKeys)) {
          const normScopes = normalizeInvalidationScopeKeys(scopeKeys);
          if (normScopes.length > 0) {
            for (const sk of normScopes) invalidateScopeSnapshotCache(sk);
          } else {
            invalidateScopeSnapshotCache('');
          }
          return;
        }
        invalidateScopeSnapshotCache(typeof invScope === 'string' ? invScope : '');
      },
    });
    const shouldStartRemoteWorker =
      effectiveAdapter?.capabilities?.dispatchTransport === 'cli-session' &&
      cc.remoteDispatchEnabled !== false &&
      process.env.GTD_DISABLE_REMOTE_DISPATCH !== '1';
    const readLatestCfgSafe = () => {
      try {
        return loadConfig();
      } catch {
        return null;
      }
    };
    const remoteWorker = shouldStartRemoteWorker
      ? createRemoteDispatchWorker({
          client,
          hostAdapter: effectiveAdapter,
          identity,
          env: process.env,
          getScopeMappings: () => {
            const latest = readLatestCfgSafe();
            return Array.isArray(latest?.controlClient?.scopeMappings)
              ? latest.controlClient.scopeMappings
              : [];
          },
          getLocalRepos: () => {
            const latest = readLatestCfgSafe();
            return Array.isArray(latest?.repos) ? latest.repos : [];
          },
        })
      : null;
    if (myGen !== thinClientGeneration) {
      remoteWorker?.stop();
      client.stop();
      if (discovery) await discovery.stop().catch(() => {});
      return null;
    }

    bootHandles.client = client;
    bootHandles.remoteWorker = remoteWorker;
    remoteWorker?.start();
    try {
      await client.start();
    } catch (err) {
      remoteWorker?.stop();
      client.stop();
      if (discovery) await discovery.stop().catch(() => {});
      throw err;
    }
    if (myGen !== thinClientGeneration) {
      remoteWorker?.stop();
      client.stop();
      if (discovery) await discovery.stop().catch(() => {});
      return null;
    }

    inFlightBootHandles.delete(myGen);
    activeThinClientDiscovery = discovery;
    activeThinClientRemoteWorker = remoteWorker;
    activeThinClientPairing = myPairing;
    activeThinClientGeneration = myGen;
    activeThinClient = client;
    return client.getState();
    } finally {
      inFlightBootHandles.delete(myGen);
    }
  })();

  activeThinClientStartGeneration = myGen;
  activeThinClientStartPairing = myPairing;
  activeThinClientStartPromise = startPromise;
  try {
    const res = await startPromise;
    if (myGen === thinClientGeneration && activeThinClient) {
      return activeThinClient.getState();
    }
    if (myGen !== thinClientGeneration) {
      return await waitForLatestThinClientState();
    }
    return res;
  } catch (err) {
    if (myGen === thinClientGeneration) {
      await detachActiveThinClient();
    }
    throw err;
  } finally {
    if (activeThinClientStartPromise === startPromise) {
      activeThinClientStartPromise = null;
      activeThinClientStartGeneration = 0;
      activeThinClientStartPairing = null;
    }
  }
}

export async function resolveThinClientState(cfg, { scopeKey = '', repo = '', hostAdapter = null } = {}) {
  if (!isThinClientConfig(cfg)) {
    await detachActiveThinClient();
    return null;
  }
  const baseState = await ensureActiveThinClient(cfg, hostAdapter);
  const clientAtCall = activeThinClient;
  const myGen = thinClientGeneration;
  if (!clientAtCall || !baseState) return baseState;

  const targetScopeKey = resolveRequestedScopeKey(baseState, { scopeKey, repo });
  if (!targetScopeKey) return baseState;

  if (baseState.connectionState !== 'online') {
    return buildOfflineCachedScopeState(baseState, targetScopeKey);
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const startInvToken = captureSnapshotInvalidationToken(targetScopeKey);
    const startCacheGen =
      typeof clientAtCall.getCacheGeneration === 'function' ? clientAtCall.getCacheGeneration() : 0;
    const mySeq = (scopeRequestSeq.get(targetScopeKey) || 0) + 1;
    scopeRequestSeq.set(targetScopeKey, mySeq);

    try {
      const scopedState = await clientAtCall.fetchScopeState(targetScopeKey);
      if (myGen !== thinClientGeneration || activeThinClient !== clientAtCall) {
        return await waitForLatestThinClientState();
      }
      const currentInvToken = captureSnapshotInvalidationToken(targetScopeKey);
      const currentCacheGen =
        typeof clientAtCall.getCacheGeneration === 'function' ? clientAtCall.getCacheGeneration() : 0;
      const wasInvalidated =
        currentInvToken !== startInvToken ||
        (currentCacheGen !== startCacheGen && scopedState?.scope == null);
      const scopeMissing = scopedState?.scope == null;
      const prevCompleted = scopeCompletedSeq.get(targetScopeKey) || 0;
      if (wasInvalidated || mySeq < prevCompleted || scopeMissing) {
        const cachedSnap = scopeSnapshotCache.get(targetScopeKey)?.snapshot;
        if (cachedSnap) return cachedSnap;
        if (
          (wasInvalidated || scopeMissing) &&
          attempt === 0 &&
          clientAtCall.getState()?.connectionState === 'online'
        ) {
          continue;
        }
        const latestBase = clientAtCall.getState();
        if (latestBase && latestBase.connectionState !== 'online') {
          return buildOfflineCachedScopeState(latestBase, targetScopeKey);
        }
        if (latestBase?.activeScopeKey === targetScopeKey && latestBase?.scope?.scopeKey === targetScopeKey) {
          return latestBase;
        }
        return wasInvalidated || scopeMissing
          ? buildEmptyScopedState(latestBase, targetScopeKey)
          : scopedState;
      }
      scopeCompletedSeq.set(targetScopeKey, mySeq);
      setBoundedScopeSnapshot(targetScopeKey, scopedState, mySeq);
      return scopedState;
    } catch (err) {
      if (myGen !== thinClientGeneration || activeThinClient !== clientAtCall) {
        return await waitForLatestThinClientState();
      }
      const latestBase = clientAtCall.getState();
      const prevCompleted = scopeCompletedSeq.get(targetScopeKey) || 0;
      if (err?.code === 'INVALID_SCOPE_KEY') {
        const currentInvToken = captureSnapshotInvalidationToken(targetScopeKey);
        if (mySeq < prevCompleted) {
          const cachedSnap = scopeSnapshotCache.get(targetScopeKey)?.snapshot;
          if (cachedSnap) return cachedSnap;
          if (latestBase?.activeScopeKey === targetScopeKey && latestBase?.scope?.scopeKey === targetScopeKey) {
            return latestBase;
          }
          return buildEmptyScopedState(latestBase, targetScopeKey);
        }
        if (currentInvToken !== startInvToken) {
          const cachedSnap = scopeSnapshotCache.get(targetScopeKey)?.snapshot;
          if (cachedSnap) return cachedSnap;
          if (attempt === 0 && latestBase?.connectionState === 'online') {
            continue;
          }
          return buildEmptyScopedState(latestBase, targetScopeKey);
        }
        scopeCompletedSeq.set(targetScopeKey, mySeq);
        invalidateScopeSnapshotCache(targetScopeKey);
        return buildEmptyScopedState(latestBase, targetScopeKey);
      }
      if (mySeq < prevCompleted) {
        const cachedSnap = scopeSnapshotCache.get(targetScopeKey)?.snapshot;
        if (cachedSnap && latestBase?.connectionState === 'online') return cachedSnap;
      }
      return buildOfflineCachedScopeState(latestBase, targetScopeKey, err?.code || 'CONTROL_UNREACHABLE');
    }
  }
  return buildEmptyScopedState(clientAtCall.getState(), targetScopeKey);
}
