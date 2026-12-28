import { normalizeConversationId, normalizeRepoSlug } from '../config.mjs';
import { getKv, setKv } from '../db/coordination.mjs';
import { runImmediateWithRetry } from '../db/migrations.mjs';
import { resolveScopeComponents } from '../scope-key.mjs';

export const IDENTIFY_NONCE_TTL_MS = 30 * 60_000;
export const MAX_IDENTIFY_NONCE_ENTRIES = 50;
export const MAX_BIND_EVENT_ENTRIES = 100;
const MAX_CONVERSATION_REPO_BINDINGS = 200;

export function normalizeHostAdapter(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (!val || !/^[a-z0-9._-]{1,32}$/.test(val)) return '';
  return val;
}

export function normalizeIdentifyNonce(raw) {
  const val = String(raw || '').trim();
  if (!val || val.length < 6 || val.length > 80 || !/^[a-zA-Z0-9._:-]+$/.test(val)) return '';
  return val;
}

export function trimKvMapByUpdatedAt(entriesMap, maxEntries, tsKey = 'updatedAt') {
  const sorted = Object.entries(entriesMap || {})
    .filter(([, val]) => val && typeof val === 'object')
    .sort((a, b) => Number(b[1]?.[tsKey] || 0) - Number(a[1]?.[tsKey] || 0))
    .slice(0, maxEntries);
  return Object.fromEntries(sorted);
}

export function buildBindEventBucketKey(subscriptionId, memberId = '') {
  return `${String(subscriptionId || '').trim()}:${String(memberId || '').trim()}`;
}

function readKvFromTarget(dbOrConn, key, fallback = null) {
  const conn = dbOrConn?.conn || dbOrConn;
  if (conn && typeof conn.prepare === 'function') {
    return getKv(conn, key, fallback);
  }
  if (typeof dbOrConn?.getKv === 'function') {
    return dbOrConn.getKv(key, fallback);
  }
  return fallback;
}

function runImmediateKvTx(dbOrConn, fn) {
  const conn = dbOrConn?.conn || dbOrConn;
  if (conn && typeof conn.exec === 'function' && typeof conn.prepare === 'function') {
    return runImmediateWithRetry(conn, () =>
      fn({
        getKv: (key, fallback = null) => getKv(conn, key, fallback),
        setKv: (key, value, ts) => setKv(conn, key, value, ts),
      })
    );
  }
  return fn({
    getKv: (key, fallback = null) => (typeof dbOrConn?.getKv === 'function' ? dbOrConn.getKv(key, fallback) : fallback),
    setKv: (key, value, ts) => {
      if (typeof dbOrConn?.setKv === 'function') {
        dbOrConn.setKv(key, value, ts);
      }
    },
  });
}

function sanitizeRemoteIdentifyEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const cleanNonce = normalizeIdentifyNonce(entry.nonce);
  const convId = normalizeConversationId(entry.conversationId);
  if (!cleanNonce || !convId) return null;
  const cleanHost = normalizeHostAdapter(entry.host || entry.hostId || '');
  const cleanHostId = String(entry.hostId || '').trim();
  const cleanNodeId = String(entry.nodeId || '').trim();
  return {
    nonce: cleanNonce,
    conversationId: convId,
    ...(cleanHost ? { host: cleanHost } : {}),
    ...(cleanHostId ? { hostId: cleanHostId } : {}),
    ...(cleanNodeId ? { nodeId: cleanNodeId } : {}),
    identifiedAt: Number(entry.identifiedAt || 0),
  };
}

/**
 * Atomically record an identify nonce entry inside `BEGIN IMMEDIATE`, optionally enforcing
 * per-node ownership against unexpired entries.
 */
export function recordIdentifyNonce(
  dbOrConn,
  nonce,
  payload = {},
  { nowMs = Date.now(), ownerNodeId = '', enforceOwnership = false, omitWorkspaceFields = false } = {}
) {
  const cleanNonce = normalizeIdentifyNonce(nonce);
  const convId = normalizeConversationId(payload?.conversationId || '');
  if (!dbOrConn || !cleanNonce || !convId) return null;

  const cleanHost = normalizeHostAdapter(payload?.host || payload?.hostId || '');
  const cleanHostId = String(payload?.hostId || '').trim();
  const cleanOwnerNode = String(ownerNodeId || payload?.nodeId || '').trim();

  const entry = omitWorkspaceFields
    ? {
        nonce: cleanNonce,
        conversationId: convId,
        ...(cleanHost ? { host: cleanHost } : {}),
        ...(cleanHostId ? { hostId: cleanHostId } : {}),
        ...(cleanOwnerNode ? { nodeId: cleanOwnerNode } : {}),
        identifiedAt: nowMs,
      }
    : {
        nonce: cleanNonce,
        conversationId: convId,
        repo: normalizeRepoSlug(payload?.repo || ''),
        localPath: String(payload?.localPath || '').trim(),
        hasFactoryConfig: Boolean(payload?.hasFactoryConfig),
        factoryConfigPath: String(payload?.factoryConfigPath || '').trim(),
        ...(cleanHost ? { host: cleanHost } : {}),
        ...(cleanHostId ? { hostId: cleanHostId } : {}),
        ...(cleanOwnerNode ? { nodeId: cleanOwnerNode } : {}),
        identifiedAt: nowMs,
      };

  const commitWrite = () =>
    runImmediateKvTx(dbOrConn, ({ getKv: txGetKv, setKv: txSetKv }) => {
      const prev = txGetKv('identify_nonces', {});
      const map = {};
      if (prev && typeof prev === 'object') {
        for (const [k, v] of Object.entries(prev)) {
          if (v && typeof v === 'object' && nowMs - Number(v.identifiedAt || 0) <= IDENTIFY_NONCE_TTL_MS) {
            map[k] = v;
          }
        }
      }
      const existing = map[cleanNonce];
      if (enforceOwnership && existing && String(existing.nodeId || '').trim() !== cleanOwnerNode) {
        const err = new Error('Identify nonce is already owned by another node');
        err.code = 'NONCE_OWNERSHIP_CONFLICT';
        err.status = 409;
        throw err;
      }
      map[cleanNonce] = entry;
      txSetKv('identify_nonces', trimKvMapByUpdatedAt(map, MAX_IDENTIFY_NONCE_ENTRIES, 'identifiedAt'), nowMs);
      return entry;
    });

  if (enforceOwnership) {
    return commitWrite();
  }
  try {
    return commitWrite();
  } catch (err) {
    if (process.env.GTD_DEBUG === '1') {
      console.error('[handshake-store] recordIdentifyNonce non-fatal failure:', err?.message || err);
    }
    return entry;
  }
}

/**
 * Look up an unexpired identify nonce entry, optionally enforcing strict ownerNodeId matching (anti-oracle).
 */
export function getIdentifyNonceResult(
  dbOrConn,
  nonce,
  { nowMs = Date.now(), ownerNodeId = '', enforceOwnership = false, sanitizeForRemote = false } = {}
) {
  const cleanNonce = normalizeIdentifyNonce(nonce);
  if (!dbOrConn || !cleanNonce) return null;
  try {
    const map = readKvFromTarget(dbOrConn, 'identify_nonces', {});
    const entry = map && typeof map === 'object' ? map[cleanNonce] : null;
    if (!entry || typeof entry !== 'object') return null;
    if (nowMs - Number(entry.identifiedAt || 0) > IDENTIFY_NONCE_TTL_MS) {
      return null;
    }
    if (!normalizeConversationId(entry.conversationId)) {
      return null;
    }
    if (enforceOwnership) {
      const expectedOwner = String(ownerNodeId || '').trim();
      if (!expectedOwner || String(entry.nodeId || '').trim() !== expectedOwner) {
        return null;
      }
    }
    return sanitizeForRemote ? sanitizeRemoteIdentifyEntry(entry) : entry;
  } catch (err) {
    if (process.env.GTD_DEBUG === '1') {
      console.error('[handshake-store] getIdentifyNonceResult failed:', err?.message || err);
    }
    return null;
  }
}

/**
 * Atomically record a bind event into bucketed `bind_events["${subscriptionId}:${memberId}"]`
 * inside `BEGIN IMMEDIATE` while mirroring `last_bind_event` for backwards compatibility.
 */
export function recordBindEvent(
  dbOrConn,
  {
    subscriptionId = '',
    memberId = '',
    conversationId = '',
    windowMode = '',
    host = '',
    hostId = '',
    nodeId = '',
    noop = false,
  } = {},
  { nowMs = Date.now() } = {}
) {
  const cleanSubId = String(subscriptionId || '').trim();
  if (!dbOrConn || !cleanSubId) return null;
  const cleanMemberId = String(memberId || '').trim();
  const cleanConvId = normalizeConversationId(conversationId || '');
  const cleanMode = String(windowMode || '').trim();
  const cleanHost = normalizeHostAdapter(host || hostId || '');
  const cleanHostId = String(hostId || '').trim();
  const cleanNodeId = String(nodeId || '').trim();

  const entry = {
    subscriptionId: cleanSubId,
    memberId: cleanMemberId,
    conversationId: cleanConvId,
    windowMode: cleanMode,
    ...(cleanHost ? { host: cleanHost } : {}),
    ...(cleanHostId ? { hostId: cleanHostId } : {}),
    ...(cleanNodeId ? { nodeId: cleanNodeId } : {}),
    ...(noop ? { noop: true } : {}),
    boundAt: nowMs,
  };
  const bucketKey = buildBindEventBucketKey(cleanSubId, cleanMemberId);

  return runImmediateKvTx(dbOrConn, ({ getKv: txGetKv, setKv: txSetKv }) => {
    const prev = txGetKv('bind_events', {});
    const nextMap = prev && typeof prev === 'object' && !Array.isArray(prev) ? { ...prev } : {};
    nextMap[bucketKey] = entry;
    txSetKv('bind_events', trimKvMapByUpdatedAt(nextMap, MAX_BIND_EVENT_ENTRIES, 'boundAt'), nowMs);
    txSetKv('last_bind_event', entry, nowMs);
    return entry;
  });
}

/**
 * Retrieve the latest bind event for `(subscriptionId, memberId)` from bucketed `bind_events`,
 * falling back to `last_bind_event` when matching.
 */
export function getBindEventRecord(dbOrConn, { subscriptionId = '', memberId = '' } = {}) {
  const cleanSubId = String(subscriptionId || '').trim();
  const cleanMemberId = String(memberId || '').trim();
  if (!dbOrConn || !cleanSubId) return null;

  const bucketKey = buildBindEventBucketKey(cleanSubId, cleanMemberId);
  const map = readKvFromTarget(dbOrConn, 'bind_events', {});
  const bucketEntry = map && typeof map === 'object' && !Array.isArray(map) ? map[bucketKey] : null;
  if (bucketEntry && typeof bucketEntry === 'object') {
    return bucketEntry;
  }

  const last = readKvFromTarget(dbOrConn, 'last_bind_event', null);
  if (
    last &&
    typeof last === 'object' &&
    String(last.subscriptionId || '').trim() === cleanSubId &&
    String(last.memberId || '').trim() === cleanMemberId
  ) {
    return last;
  }
  return null;
}

/**
 * Persist a conversationId -> repo/scopeKey binding into `conversation_repo_bindings` KV.
 */
export function writeConversationRepoBinding(
  dbOrConn,
  conversationId,
  repoOrSub,
  { nowMs = Date.now(), throwOnError = false } = {}
) {
  const convId = normalizeConversationId(conversationId);
  const scope = resolveScopeComponents(
    typeof repoOrSub === 'string' ? { repo: repoOrSub } : repoOrSub || {},
    { allowSubscriptionOverride: true }
  );
  if (!dbOrConn || !convId || !scope?.repo || !scope?.scopeKey) return '';
  try {
    runImmediateKvTx(dbOrConn, ({ getKv: txGetKv, setKv: txSetKv }) => {
      const prev = txGetKv('conversation_repo_bindings', {});
      const map = prev && typeof prev === 'object' ? { ...prev } : {};
      map[convId] = {
        scopeKey: scope.scopeKey,
        gitHost: scope.gitHost,
        accountId: scope.accountId,
        repo: scope.repo,
        updatedAt: nowMs,
      };
      txSetKv(
        'conversation_repo_bindings',
        trimKvMapByUpdatedAt(map, MAX_CONVERSATION_REPO_BINDINGS, 'updatedAt'),
        nowMs
      );
    });
  } catch (err) {
    if (throwOnError) throw err;
    if (process.env.GTD_DEBUG === '1') {
      console.error('[handshake-store] writeConversationRepoBinding failed:', err?.message || err);
    }
  }
  return scope.repo;
}
