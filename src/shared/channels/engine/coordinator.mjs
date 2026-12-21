import path from 'node:path';
import { compareSlackTs } from '../adapters/slack/client.mjs';

export const INLINE_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export const CHANNEL_INBOX_RETRY_DELAYS_MS = [5_000, 15_000, 45_000];
export const DEFAULT_INBOX_MAX_RETRIES = 3;

/**
 * Create an in-memory coordinator tracking active channel dispatch claims and busy targets.
 */
export function createChannelDispatchCoordinator({ onBusyReleased = null } = {}) {
  const activeEntries = new Map();
  const busyKeys = new Set();
  let nextRunId = 1;

  function isBusy(busyKey) {
    const clean = String(busyKey || '').trim();
    return Boolean(clean && busyKeys.has(clean));
  }

  function begin({ ids = [], eventKeys = [], busyKey = '', db = null } = {}) {
    const cleanBusyKey = String(busyKey || '').trim();
    const runId = nextRunId++;
    const entry = {
      runId,
      ids: Array.isArray(ids) ? [...ids] : [],
      eventKeys: Array.isArray(eventKeys) ? [...eventKeys] : [],
      busyKey: cleanBusyKey,
      db,
      released: false,
      heartbeatTimer: null,
      promise: null,
    };
    activeEntries.set(runId, entry);
    if (cleanBusyKey) {
      busyKeys.add(cleanBusyKey);
    }
    return entry;
  }

  function setHeartbeat(entry, timer) {
    if (!entry) return;
    if (entry.released) {
      if (timer) clearInterval(timer);
      return;
    }
    entry.heartbeatTimer = timer || null;
  }

  function attachPromise(entry, promise) {
    if (!entry) return;
    entry.promise = promise || null;
  }

  function end(entry) {
    if (!entry) return;
    if (entry.heartbeatTimer) {
      clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = null;
    }
    activeEntries.delete(entry.runId);
    if (entry.busyKey) {
      let stillBusy = false;
      for (const other of activeEntries.values()) {
        if (other.busyKey === entry.busyKey) {
          stillBusy = true;
          break;
        }
      }
      if (!stillBusy && busyKeys.delete(entry.busyKey)) {
        if (typeof onBusyReleased === 'function') {
          try {
            onBusyReleased(entry.busyKey, entry);
          } catch {
            // ignore hook error
          }
        }
      }
    }
  }

  function activeCount() {
    return activeEntries.size;
  }

  function activeItemIds() {
    const ids = new Set();
    for (const entry of activeEntries.values()) {
      for (const id of entry.ids || []) {
        ids.add(id);
      }
    }
    return Array.from(ids);
  }

  function releaseAll(dbOverride = null, nowMs = Date.now()) {
    const snapshot = Array.from(activeEntries.values());
    if (snapshot.length === 0) return 0;

    const byDb = new Map();
    for (const entry of snapshot) {
      entry.released = true;
      if (entry.heartbeatTimer) {
        clearInterval(entry.heartbeatTimer);
        entry.heartbeatTimer = null;
      }
      const targetDb = dbOverride || entry.db;
      if (!targetDb) continue;
      let bucket = byDb.get(targetDb);
      if (!bucket) {
        bucket = { ids: [], eventKeys: [] };
        byDb.set(targetDb, bucket);
      }
      if (Array.isArray(entry.ids)) {
        for (const id of entry.ids) {
          bucket.ids.push(id);
        }
      }
      if (Array.isArray(entry.eventKeys)) {
        for (const ek of entry.eventKeys) {
          if (ek) bucket.eventKeys.push(ek);
        }
      }
    }
    activeEntries.clear();
    busyKeys.clear();

    let totalReleased = 0;
    for (const [targetDb, bucket] of byDb.entries()) {
      if (bucket.ids.length > 0 && typeof targetDb.releaseChannelInboxClaims === 'function') {
        totalReleased += Number(targetDb.releaseChannelInboxClaims(bucket.ids, nowMs) || 0);
      }
      if (bucket.eventKeys.length > 0 && typeof targetDb.releaseClaimedDispatches === 'function') {
        targetDb.releaseClaimedDispatches(bucket.eventKeys, nowMs);
      }
    }
    return totalReleased;
  }

  async function waitForIdle() {
    const pending = Array.from(activeEntries.values())
      .map((e) => e.promise)
      .filter(Boolean);
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }

  return {
    isBusy,
    begin,
    setHeartbeat,
    attachPromise,
    end,
    activeCount,
    activeItemIds,
    releaseAll,
    waitForIdle,
  };
}

export const defaultDispatchCoordinator = createChannelDispatchCoordinator();

/**
 * Compare two channel cursors chronologically for the given provider.
 */
export function compareChannelCursor(providerId, candidate, current) {
  const a = String(candidate || '').trim();
  const b = String(current || '').trim();
  if (!a) return -1;
  if (!b) return 1;
  if (a === b) return 0;
  if (providerId === 'slack' || (/^\d+(\.\d+)?$/.test(a) && /^\d+(\.\d+)?$/.test(b))) {
    return compareSlackTs(a, b);
  }
  return a > b ? 1 : -1;
}

/**
 * Merge thread watermark maps keeping the newest timestamp per thread.
 */
export function mergeWatermarks(...maps) {
  const merged = {};
  for (const map of maps) {
    if (!map || typeof map !== 'object') continue;
    const entries = map instanceof Map ? Array.from(map.entries()) : Object.entries(map);
    for (const [k, v] of entries) {
      const key = String(k || '').trim();
      const val = String(v || '').trim();
      if (!key || !val) continue;
      if (!merged[key] || compareChannelCursor('slack', val, merged[key]) > 0) {
        merged[key] = val;
      }
    }
  }
  return merged;
}

/**
 * Infer a MIME type from an attachment filename extension.
 */
export function inferMimeTypeFromName(name = '') {
  const ext = path.extname(String(name || '')).toLowerCase();
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.svg':
      return 'image/svg+xml';
    case '.bmp':
      return 'image/bmp';
    case '.pdf':
      return 'application/pdf';
    case '.json':
      return 'application/json';
    case '.md':
      return 'text/markdown';
    case '.txt':
    case '.log':
      return 'text/plain';
    case '.csv':
      return 'text/csv';
    default:
      return 'application/octet-stream';
  }
}
