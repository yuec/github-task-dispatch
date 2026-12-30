import fs from 'node:fs';
import path from 'node:path';
import { isThinClientConfig } from '../shared/cluster/discovery-config.mjs';
import {
  loadConfig,
  saveConfig,
  selectActiveControlChannelSubs,
  upsertChannelAccount,
  withConfigLock,
} from '../shared/config.mjs';

/**
 * Load normalized configuration from `<dataDir>/config.json`.
 * `loadConfig` returns a default non-Thin-Client config when the file is absent (`ENOENT`).
 */
export function loadConfigAtDataDir(dataDir) {
  const trimmed = String(dataDir || '').trim();
  if (!trimmed) {
    return loadConfig();
  }
  return loadConfig(path.join(path.resolve(trimmed), 'config.json'));
}

/**
 * Determine whether a sidecar process must refuse to start because the host is configured as a Thin Client.
 */
export function shouldBlockSidecarStart(cfg) {
  return isThinClientConfig(cfg);
}

/**
 * Wrap an async shutdown handler so concurrent triggers share a single in-flight/settled Promise.
 */
export function createSingleFlightShutdown(fn) {
  let shutdownPromise = null;
  return (...args) => {
    if (!shutdownPromise) {
      try {
        shutdownPromise = Promise.resolve(fn(...args));
      } catch (err) {
        shutdownPromise = Promise.reject(err);
      }
    }
    return shutdownPromise;
  };
}

export function getGithubDelayMs(cfg) {
  const raw = Number(cfg?.pollIntervalSec ?? 30);
  const sec = Number.isFinite(raw) ? Math.max(10, Math.min(3600, raw)) : 30;
  return sec * 1000;
}

export function getChannelDelayMs(cfg) {
  const raw = Number(cfg?.channelPollIntervalSec ?? 3);
  const sec = Number.isFinite(raw) ? Math.max(3, Math.min(300, Math.round(raw))) : 3;
  return sec * 1000;
}

export function readMtimeMs(filePath) {
  if (!filePath) return null;
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

export function refreshSidecarHeartbeatRecord(db, pid, nowMs = Date.now(), { clearError = false } = {}) {
  if (typeof db?.getKv !== 'function' || typeof db?.setKv !== 'function') return false;
  try {
    const prev = db.getKv('sidecar_heartbeat', null);
    if (prev?.status === 'stopped') return false;
    const isErrorReset = clearError && prev?.status === 'error';
    db.setKv(
      'sidecar_heartbeat',
      {
        ...(prev && typeof prev === 'object' ? prev : {}),
        pid,
        running: true,
        status: isErrorReset ? 'ok' : prev?.status || 'ok',
        lastTickAt: Number(prev?.lastTickAt || 0),
        lastError: isErrorReset ? '' : String(prev?.lastError || ''),
        updatedAt: nowMs,
      },
      nowMs
    );
    return true;
  } catch {
    return false;
  }
}

export function recordConfigErrorHeartbeat(db, pid, errMsg, nowMs = Date.now()) {
  if (typeof db?.getKv !== 'function' || typeof db?.setKv !== 'function') return false;
  try {
    const prev = db.getKv('sidecar_heartbeat', null);
    if (prev?.status === 'stopped') return false;
    db.setKv(
      'sidecar_heartbeat',
      {
        ...(prev && typeof prev === 'object' ? prev : {}),
        pid,
        running: true,
        status: 'error',
        lastError: String(errMsg || 'Config read failed'),
        updatedAt: nowMs,
      },
      nowMs
    );
    return true;
  } catch {
    return false;
  }
}

export function writeStoppedSidecarHeartbeat(db, stoppedReason = 'stopped', nowMs = Date.now()) {
  if (typeof db?.getKv !== 'function' || typeof db?.setKv !== 'function') return false;
  try {
    const prev = db.getKv('sidecar_heartbeat', {});
    db.setKv(
      'sidecar_heartbeat',
      {
        ...prev,
        running: false,
        status: 'stopped',
        stoppedReason,
        updatedAt: nowMs,
      },
      nowMs
    );
    return true;
  } catch {
    return false;
  }
}

export function writeStartingSidecarHeartbeat(db, pid, nowMs = Date.now()) {
  if (typeof db?.setKv !== 'function') return false;
  db.setKv(
    'sidecar_heartbeat',
    {
      pid,
      running: true,
      status: 'starting',
      lastTickAt: 0,
      lastError: '',
      updatedAt: nowMs,
    },
    nowMs
  );
  return true;
}

export function recordGithubTickErrorHeartbeat(db, pid, err, nowMs = Date.now()) {
  try {
    db.setKv(
      'sidecar_heartbeat',
      {
        pid,
        running: true,
        status: 'error',
        lastTickAt: nowMs,
        lastError: String(err?.message || err || 'Unknown daemon error'),
        updatedAt: nowMs,
      },
      nowMs
    );
    return true;
  } catch {
    return false;
  }
}

export function recordChannelTickErrorHeartbeat(db, pid, errMsg, errNow = Date.now()) {
  try {
    if (typeof db?.getKv !== 'function' || typeof db?.setKv !== 'function') return false;
    const prevHb = db.getKv('sidecar_heartbeat', {});
    db.setKv(
      'sidecar_heartbeat',
      {
        ...(prevHb && typeof prevHb === 'object' ? prevHb : {}),
        pid,
        running: true,
        status: 'degraded',
        lastChannelError: errMsg,
        lastError: errMsg,
        updatedAt: errNow,
      },
      errNow
    );
    const curRuntime = db.getKv('channel_runtime_status', {}) || {};
    const nextRuntime = { ...curRuntime };
    let runtimeChanged = false;
    for (const [acctId, entry] of Object.entries(curRuntime)) {
      if (entry?.transportMode === 'polling') {
        nextRuntime[acctId] = {
          ...entry,
          status: 'error',
          lastError: errMsg,
          updatedAt: errNow,
        };
        runtimeChanged = true;
      }
    }
    if (runtimeChanged) {
      db.setKv('channel_runtime_status', nextRuntime, errNow);
    }
    return true;
  } catch {
    return false;
  }
}

export async function persistSlackBotAvatar({
  acctId,
  botAvatarUrl,
  configPath,
  readActiveCfgFn,
  saveConfigFn = null,
}) {
  try {
    await withConfigLock(
      () => {
        const freshCfg = readActiveCfgFn();
        if (!freshCfg) return;
        const freshAcct = (freshCfg?.channelAccounts || []).find((a) => a.id === acctId);
        if (!freshAcct || freshAcct.provider !== 'slack' || botAvatarUrl === freshAcct.avatarUrl) {
          return;
        }
        const { config: nextCfg } = upsertChannelAccount(freshCfg, {
          ...freshAcct,
          avatarUrl: botAvatarUrl,
        });
        if (typeof saveConfigFn === 'function') {
          saveConfigFn(nextCfg);
        } else {
          saveConfig(nextCfg, configPath);
        }
      },
      { configPath }
    );
  } catch (err) {
    console.warn('[sidecar] failed persisting Slack bot avatar:', err?.message || err);
  }
}

export function buildChannelPollContext(activeCfg, mgr) {
  const prePollCatchUpSnapshot = new Map();
  for (const s of activeCfg?.subscriptions || []) {
    if (!s?.id) continue;
    prePollCatchUpSnapshot.set(s.id, {
      needs: Boolean(mgr?.needsCatchUp?.(s.id)),
      epoch: mgr?.getCatchUpEpoch?.(s.id) ?? 0,
    });
  }
  const accountMap = new Map((activeCfg?.channelAccounts || []).map((a) => [a.id, a]));
  const pollingAccountSubCounts = new Map();
  const activeControlSubs = selectActiveControlChannelSubs(activeCfg);
  const activeSubById = new Map(activeControlSubs.map((s) => [s.id, s]));
  for (const sub of activeControlSubs) {
    const acctId = sub.humanChannel.accountId;
    const acct = accountMap.get(acctId);
    if (acct?.transportMode === 'socket') continue;
    pollingAccountSubCounts.set(acctId, (pollingAccountSubCounts.get(acctId) || 0) + 1);
  }
  return { prePollCatchUpSnapshot, pollingAccountSubCounts, activeSubById };
}

export async function drainAndReleaseCoordinator(coordinator, getDbFn, effectiveGraceMs) {
  if (!coordinator) return;
  if (coordinator.activeCount() > 0 && effectiveGraceMs > 0) {
    let graceTimer = null;
    const gracePromise = new Promise((resolve) => {
      graceTimer = setTimeout(resolve, effectiveGraceMs);
    });
    try {
      await Promise.race([coordinator.waitForIdle(), gracePromise]);
    } finally {
      if (graceTimer) clearTimeout(graceTimer);
    }
  }
  try {
    const db = getDbFn();
    const releaseNowMs = Date.now();
    const activeIds = coordinator.activeItemIds?.() || [];
    const activeEventKeys = activeIds
      .map((id) => db.getChannelInboxById?.(id)?.event_key)
      .filter(Boolean);
    coordinator.releaseAll(db, releaseNowMs);
    if (activeEventKeys.length > 0 && typeof db.releaseClaimedDispatches === 'function') {
      db.releaseClaimedDispatches(activeEventKeys, releaseNowMs);
    }
  } catch (cleanupErr) {
    console.warn('[sidecar] claim release cleanup failed during shutdown:', cleanupErr?.message || cleanupErr);
  }
}
