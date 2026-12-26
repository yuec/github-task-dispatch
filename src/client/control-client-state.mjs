import { normalizeHttpsEndpointUrl } from '../shared/cluster/discovery-config.mjs';
import { parseScopeKey } from '../shared/scope-key.mjs';

export const MAX_CACHED_SCOPES = 32;
const BACKOFF_STEPS_MS = [1000, 2000, 5000, 15_000];

const isPlainObject = (val) => Boolean(val && typeof val === 'object' && !Array.isArray(val));

export function failWithCode(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function parseNonNegativeSeq(raw) {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) return null;
    return raw === 0 ? 0 : raw;
  }
  if (typeof raw === 'string') {
    if (!/^\d+$/.test(raw)) return null;
    const num = Number(raw);
    return Number.isSafeInteger(num) && num >= 0 ? num : null;
  }
  return null;
}

export async function readStreamErrorBody(handle, maxBytes = 16_384, timeoutMs = 1000) {
  const stream = handle?.stream;
  if (!stream || stream.destroyed) { handle?.destroy?.(); return null; }
  return await new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const finish = (parsed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off('data', onData).off('end', onEnd).off('close', onEnd).off('error', onError);
      handle.destroy();
      resolve(parsed);
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes <= maxBytes) chunks.push(buf);
      else finish(null);
    };
    const onEnd = () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return finish(null);
      try { finish(JSON.parse(raw)); } catch { finish(null); }
    };
    const onError = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    stream.on('data', onData).on('end', onEnd).on('close', onEnd).on('error', onError);
  });
}

export function formatEndpointHost(address) {
  const clean = String(address || '').trim();
  if (!clean) return '';
  return clean.includes(':') && !clean.startsWith('[') ? `[${clean}]` : clean;
}

export function normalizeFp(fp) {
  const clean = String(fp || '').trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(clean) ? clean : '';
}

export function computeJitteredBackoffMs(attemptIndex, randomFn = Math.random) {
  const idx = Math.max(0, Math.min(BACKOFF_STEPS_MS.length - 1, attemptIndex));
  const base = BACKOFF_STEPS_MS[idx];
  const roll = Number(typeof randomFn === 'function' ? randomFn() : Math.random());
  const clampedRoll = Number.isFinite(roll) ? Math.max(0, Math.min(1, roll)) : 0.5;
  const factor = 0.8 + clampedRoll * 0.4;
  return Math.max(1, Math.round(base * factor));
}

export function parseSseBlock(blockText) {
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

export async function consumeSseStream({ handle, getControlEpoch, isAlive, onSeq, onEvent }) {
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
        if (needsResync || !isAlive()) return;
        const parsed = parseSseBlock(block);
        if (!parsed) return;
        const parsedIdSeq = parseNonNegativeSeq(parsed.id);
        if (parsedIdSeq !== null) onSeq(parsedIdSeq);
        if (parsed.event === 'resync') {
          const incomingEpoch = Number(parsed.data?.controlEpoch);
          const currentEpoch = getControlEpoch();
          if (Number.isInteger(incomingEpoch) && incomingEpoch > 0 && incomingEpoch < currentEpoch) {
            throw failWithCode(
              'CONTROL_EPOCH_ROLLBACK',
              `CONTROL_EPOCH_ROLLBACK: resync epoch ${incomingEpoch} < ${currentEpoch}`
            );
          }
          const nextLatestSeq = parseNonNegativeSeq(parsed.data?.latestSeq);
          if (nextLatestSeq !== null) onSeq(nextLatestSeq, { force: true });
          needsResync = true;
          handle.destroy();
          return;
        }
        await onEvent(parsed.event, parsed.data);
      });
      processing.catch((err) => {
        handle.destroy();
        done(reject, err);
      });
    };

    const onData = (chunk) => {
      if (needsResync) return;
      buffer += chunk.toString('utf8');
      let sepIdx;
      while (!needsResync && (sepIdx = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const block = buffer.slice(0, sepIdx);
        const sepMatch = buffer.slice(sepIdx).match(/^\r?\n\r?\n/);
        buffer = buffer.slice(sepIdx + (sepMatch ? sepMatch[0].length : 2));
        if (block.trim()) enqueue(block);
      }
    };
    const onEnd = () => processing.then(() => done(resolve)).catch((err) => done(reject, err));
    const onError = (err) => (needsResync ? onEnd() : done(reject, err));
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
  return { needsResync };
}

/**
 * Resolve Control URL with strict priority:
 * 1. explicit `controlClient.manualUrl`
 * 2. trusted LAN discovery candidate (matching BOTH `centerNodeId` and `pubKeyFp`)
 * 3. passive `controlClient.registryUrl` metadata (no active Phase 1B requests)
 */
export function resolveControlTarget({ controlClient, discovery, cleanCenterNodeId, cleanExpectedFp }) {
  const rawManual = String(controlClient?.manualUrl || '').trim();
  if (rawManual) {
    try { return { source: 'manual', url: normalizeHttpsEndpointUrl(rawManual, 'controlClient.manualUrl'), passive: false }; }
    catch { return { source: 'none', url: '', passive: false }; }
  }

  const mode = String(controlClient?.discoveryMode || 'lan').trim().toLowerCase();
  if (mode !== 'disabled' && discovery) {
    const rawCandidates = typeof discovery.getCandidates === 'function'
      ? discovery.getCandidates()
      : typeof discovery.getPeers === 'function' ? discovery.getPeers() : [];
    const matching = (Array.isArray(rawCandidates) ? rawCandidates : [])
      .filter((c) => {
        if (!c || typeof c !== 'object') return false;
        const cPort = Number(c.httpsPort);
        return (
          Boolean(cleanCenterNodeId) && String(c.centerNodeId || '').trim() === cleanCenterNodeId &&
          Boolean(cleanExpectedFp) && normalizeFp(c.pubKeyFp) === cleanExpectedFp &&
          Number.isInteger(cPort) && cPort >= 1 && cPort <= 65535 && Boolean(formatEndpointHost(c.address))
        );
      })
      .sort((a, b) => Number(b.controlEpoch || 0) - Number(a.controlEpoch || 0) || Number(b.lastSeenAt || 0) - Number(a.lastSeenAt || 0));
    if (matching.length > 0) {
      const best = matching[0];
      return { source: 'lan', url: `https://${formatEndpointHost(best.address)}:${Number(best.httpsPort)}`, passive: false, candidate: { ...best } };
    }
  }

  const rawRegistry = String(controlClient?.registryUrl || '').trim();
  if (rawRegistry) {
    try { return { source: 'registry', url: normalizeHttpsEndpointUrl(rawRegistry, 'controlClient.registryUrl'), passive: true }; }
    catch { return { source: 'none', url: '', passive: false }; }
  }
  return { source: 'none', url: '', passive: false };
}

export function normalizeScopeKeyInput(rawScopeKey) {
  const clean = String(rawScopeKey || '').trim();
  if (!clean) return '';
  return parseScopeKey(clean)?.scopeKey || clean;
}

export function createEmptyDependencySummary() {
  return {
    readyCount: 0,
    blockedCount: 0,
    cycleCount: 0,
    cycles: [],
    blockedTasks: [],
    cycleTasks: [],
  };
}

export function createEmptyChannelInboxSummary() {
  return {
    pendingCount: 0,
    waitingTargetCount: 0,
    failedCount: 0,
    blockedHopCount: 0,
    items: [],
  };
}

export function createInitialDirectoryState() {
  return {
    directoryHash: '',
    configuredScopeKeys: [],
    repos: [],
    dispatchEnabled: false,
    pollIntervalSec: 60,
    channelPollIntervalSec: 3,
    channelProviders: [],
    channelAccounts: [],
    channelAccountAvatars: {},
    channelScopeGaps: {},
    githubAccounts: [],
    sidecar: { running: false, status: 'not_started', lastTickAt: 0, lastError: '', updatedAt: 0, stale: false },
    auth: { ok: false, login: '', error: '' },
    githubAccountsAuth: {},
    pairedPeersCount: 0,
  };
}

export function extractDirectoryPayload(body, prevDirectory = createInitialDirectoryState(), { isBare = false } = {}) {
  if (!isPlainObject(body)) return prevDirectory;
  const base = createInitialDirectoryState();
  const next = {
    directoryHash: typeof body.directoryHash === 'string' ? body.directoryHash : prevDirectory.directoryHash || '',
    configuredScopeKeys: Array.isArray(body.configuredScopeKeys) ? [...body.configuredScopeKeys] : [...(prevDirectory.configuredScopeKeys || [])],
    repos: Array.isArray(body.repos) ? body.repos.map((r) => ({ ...r })) : [...(prevDirectory.repos || [])],
    dispatchEnabled: body.dispatchEnabled !== undefined ? Boolean(body.dispatchEnabled) : Boolean(prevDirectory.dispatchEnabled),
    pollIntervalSec: Number(body.pollIntervalSec ?? prevDirectory.pollIntervalSec ?? base.pollIntervalSec),
    channelPollIntervalSec: Number(body.channelPollIntervalSec ?? prevDirectory.channelPollIntervalSec ?? base.channelPollIntervalSec),
    channelProviders: Array.isArray(body.channelProviders) ? [...body.channelProviders] : [...(prevDirectory.channelProviders || [])],
    channelAccounts: Array.isArray(body.channelAccounts) ? body.channelAccounts.map((a) => ({ ...a })) : [...(prevDirectory.channelAccounts || [])],
    channelAccountAvatars: isPlainObject(body.channelAccountAvatars) ? { ...body.channelAccountAvatars } : { ...(prevDirectory.channelAccountAvatars || {}) },
    channelScopeGaps: isPlainObject(body.channelScopeGaps) ? { ...body.channelScopeGaps } : { ...(prevDirectory.channelScopeGaps || {}) },
    githubAccounts: Array.isArray(body.githubAccounts) ? body.githubAccounts.map((g) => ({ ...g })) : [...(prevDirectory.githubAccounts || [])],
    sidecar: isPlainObject(body.sidecar) ? { ...body.sidecar } : { ...(prevDirectory.sidecar || base.sidecar) },
    auth: isPlainObject(body.auth) ? { ...body.auth } : { ...(prevDirectory.auth || base.auth) },
    githubAccountsAuth: isPlainObject(body.githubAccountsAuth) ? { ...body.githubAccountsAuth } : { ...(prevDirectory.githubAccountsAuth || {}) },
    pairedPeersCount: Number(body.pairedPeersCount ?? prevDirectory.pairedPeersCount ?? 0),
  };
  // When a full bare directory with matching hash is already loaded, keep multi-repo collections intact.
  if (!isBare && prevDirectory._bareLoaded && next.directoryHash && next.directoryHash === prevDirectory.directoryHash) {
    next.configuredScopeKeys = [...prevDirectory.configuredScopeKeys];
    next.repos = prevDirectory.repos.map((r) => ({ ...r }));
    next.channelAccounts = prevDirectory.channelAccounts.map((a) => ({ ...a }));
    next.channelAccountAvatars = { ...prevDirectory.channelAccountAvatars };
    next.channelScopeGaps = { ...prevDirectory.channelScopeGaps };
    next.githubAccounts = prevDirectory.githubAccounts.map((g) => ({ ...g }));
    next.auth = { ...prevDirectory.auth };
    next.githubAccountsAuth = { ...prevDirectory.githubAccountsAuth };
    next._bareLoaded = true;
  } else if (isBare) {
    next._bareLoaded = true;
  } else {
    next._bareLoaded = Boolean(prevDirectory._bareLoaded);
  }
  return next;
}

export function extractScopePayload(body, fallbackScopeKey = '') {
  if (!isPlainObject(body?.scope)) return null;
  const s = body.scope;
  const scopeKey = normalizeScopeKeyInput(s.scopeKey || fallbackScopeKey);
  return {
    ...s,
    scopeKey,
    control: isPlainObject(s.control) ? { ...s.control } : null,
    subscriptions: Array.isArray(s.subscriptions) ? s.subscriptions : [],
    tasks: Array.isArray(s.tasks) ? s.tasks : [],
    tasksTruncated: Boolean(s.tasksTruncated),
    occupancies: Array.isArray(s.occupancies) ? s.occupancies : [],
    stageSummary: isPlainObject(s.stageSummary) ? { ...s.stageSummary } : {},
    syncStates: isPlainObject(s.syncStates) ? { ...s.syncStates } : {},
    agentStates: isPlainObject(s.agentStates) ? { ...s.agentStates } : {},
    syncSummary: isPlainObject(s.syncSummary) ? { ...s.syncSummary } : {},
    dependencySummary: isPlainObject(s.dependencySummary) ? { ...s.dependencySummary } : createEmptyDependencySummary(),
    identityMismatches: isPlainObject(s.identityMismatches) ? { ...s.identityMismatches } : {},
    dispatchLogs: Array.isArray(s.dispatchLogs) ? s.dispatchLogs : [],
    channelCursors: Array.isArray(s.channelCursors) ? s.channelCursors : [],
    channelRuntimeStatus: isPlainObject(s.channelRuntimeStatus) ? { ...s.channelRuntimeStatus } : {},
    channelPreview: isPlainObject(s.channelPreview) ? { ...s.channelPreview } : null,
    taskChannelThreads: Array.isArray(s.taskChannelThreads) ? s.taskChannelThreads : [],
    pendingQuickReplyThreads: Array.isArray(s.pendingQuickReplyThreads) ? s.pendingQuickReplyThreads : [],
    channelInboxItems: Array.isArray(s.channelInboxItems) ? s.channelInboxItems : [],
    channelInboxSummary: isPlainObject(s.channelInboxSummary) ? { ...s.channelInboxSummary } : createEmptyChannelInboxSummary(),
    factoryConfigDrift: isPlainObject(s.factoryConfigDrift) ? { ...s.factoryConfigDrift } : {},
  };
}

export function mergeHostRuntimeEntry(hostRuntimes, runtime) {
  const list = Array.isArray(hostRuntimes) ? hostRuntimes.map((r) => ({ ...r })) : [];
  if (!isPlainObject(runtime)) return list;
  const nodeId = String(runtime.nodeId || runtime.node_id || '').trim();
  const hostId = String(runtime.hostId || runtime.host_id || '').trim();
  if (!hostId) return list;
  const idx = list.findIndex(
    (r) => String(r.nodeId || r.node_id || '').trim() === nodeId && String(r.hostId || r.host_id || '').trim() === hostId
  );
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...runtime };
  } else {
    list.unshift({ ...runtime });
  }
  return list;
}

export function createBoundedScopeCache(maxSize = MAX_CACHED_SCOPES) {
  const map = new Map();
  return {
    get(key) {
      if (!key || !map.has(key)) return undefined;
      const entry = map.get(key);
      map.delete(key);
      map.set(key, entry);
      return entry;
    },
    set(key, val) {
      if (!key) return;
      if (map.has(key)) map.delete(key);
      map.set(key, val);
      while (map.size > maxSize) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        map.delete(oldestKey);
      }
    },
    delete(key) {
      return key ? map.delete(key) : false;
    },
    clear() {
      map.clear();
    },
    get size() {
      return map.size;
    },
  };
}

export function buildPublicDirectory(directory) {
  const d = directory || createInitialDirectoryState();
  const { _bareLoaded: _ignored, ...rest } = d;
  return {
    ...rest,
    configuredScopeKeys: [...(d.configuredScopeKeys || [])],
    repos: (d.repos || []).map((r) => ({ ...r })),
    channelProviders: [...(d.channelProviders || [])],
    channelAccounts: (d.channelAccounts || []).map((a) => ({ ...a })),
    channelAccountAvatars: { ...(d.channelAccountAvatars || {}) },
    channelScopeGaps: { ...(d.channelScopeGaps || {}) },
    githubAccounts: (d.githubAccounts || []).map((g) => ({ ...g })),
    sidecar: { ...(d.sidecar || {}) },
    auth: { ...(d.auth || {}) },
    githubAccountsAuth: { ...(d.githubAccountsAuth || {}) },
  };
}

export function buildClientSnapshotState({
  state,
  directory,
  scope,
  activeScopeKey,
  localNodeId = '',
  networkDiagnostics = [],
  resolvedTarget = { source: 'none', url: '', passive: false },
}) {
  const pubDir = buildPublicDirectory(directory);
  const s = isPlainObject(scope) ? scope : null;
  const config = {
    repos: pubDir.repos,
    subscriptions: s ? [...s.subscriptions] : [],
    dispatchEnabled: Boolean(pubDir.dispatchEnabled),
    pollIntervalSec: Number(pubDir.pollIntervalSec || 60),
    channelPollIntervalSec: Number(pubDir.channelPollIntervalSec || 3),
    githubAccounts: pubDir.githubAccounts,
    channelAccounts: pubDir.channelAccounts,
  };
  return {
    ...state,
    localNodeId: String(localNodeId || ''),
    activeScopeKey: String(activeScopeKey || ''),
    scopeKey: String(activeScopeKey || ''),
    directoryHash: pubDir.directoryHash,
    directory: pubDir,
    config,
    configuredScopeKeys: pubDir.configuredScopeKeys,
    hostRuntimes: (state.hostRuntimes || []).map((r) => ({ ...r })),
    scope: s,
    channelProviders: pubDir.channelProviders,
    channelAccountAvatars: pubDir.channelAccountAvatars,
    channelScopeGaps: pubDir.channelScopeGaps,
    sidecar: pubDir.sidecar,
    auth: pubDir.auth,
    githubAccountsAuth: pubDir.githubAccountsAuth,
    pairedPeersCount: pubDir.pairedPeersCount,
    tasks: s ? s.tasks : [],
    tasksTruncated: s ? Boolean(s.tasksTruncated) : false,
    occupancies: s ? s.occupancies : [],
    stageSummary: s ? s.stageSummary : {},
    syncStates: s ? s.syncStates : {},
    agentStates: s ? s.agentStates : {},
    syncSummary: s ? s.syncSummary : {},
    dependencySummary: s ? s.dependencySummary : createEmptyDependencySummary(),
    identityMismatches: s ? s.identityMismatches : {},
    dispatchLogs: s ? s.dispatchLogs : [],
    channelCursors: s ? s.channelCursors : [],
    channelRuntimeStatus: s ? s.channelRuntimeStatus : {},
    channelPreview: s ? s.channelPreview : null,
    taskChannelThreads: s ? s.taskChannelThreads : [],
    pendingQuickReplyThreads: s ? s.pendingQuickReplyThreads : [],
    channelInboxItems: s ? s.channelInboxItems : [],
    channelInboxSummary: s ? s.channelInboxSummary : createEmptyChannelInboxSummary(),
    factoryConfigDrift: s ? s.factoryConfigDrift : {},
    networkDiagnostics,
    resolvedTarget,
  };
}
