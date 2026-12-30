import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isThinClientConfig } from '../shared/cluster/discovery-config.mjs';
import { loadConfig } from '../shared/config.mjs';
import { getSharedDb } from '../shared/db.mjs';
import { getDataDir } from '../shared/paths.mjs';
import {
  computeBackoffDelayMs,
  isProcessAlive,
  readSidecarLockMetadata,
  sidecarLifecyclePaused,
  sidecarPaused,
} from '../shared/hosts/sidecar-launcher.mjs';

export const SIDECAR_BOOT_MS = 5000;
const CHECK_MS = 2500;

function getSidecarPauseReason(dataDir) {
  if (sidecarPaused(dataDir)) return 'manual';
  if (sidecarLifecyclePaused(dataDir)) return 'lifecycle';
  return '';
}

function shouldManageLocalSidecar(cfg) {
  return !isThinClientConfig(cfg) && Boolean(cfg?.dispatchEnabled || cfg?.controlServer?.enabled);
}

// Each MCP connection can take over. The normal path reads only the process lock.
// Only one contender launches, even before the child creates its own sidecar.lock.
export function watchManagedSidecar(host, start) {
  const enabled = host.capabilities.sidecarHost === 'managed-child'
    && host.capabilities.sidecarControl === 'panel-managed'
    && process.env.GTD_NO_SIDECAR_AUTOSTART !== '1';
  const attemptKey = `${host.id}_sidecar_attempt`;
  const lockKey = `${host.id}-sidecar-start`;
  let pending = false;
  let closed = false;
  let activeLockOwner = '';
  let lastFailure = 0;
  let timer;

  async function check() {
    if (!enabled || pending || closed) return;
    pending = true;
    try {
      const dir = getDataDir();
      const alive = () => isProcessAlive(readSidecarLockMetadata(path.join(dir, 'sidecar.lock'))?.pid);
      if (alive() || Boolean(getSidecarPauseReason(dir)) || !shouldManageLocalSidecar(loadConfig())) return;
      const db = getSharedDb();
      const owner = `${process.pid}:${randomUUID()}`;
      let acquired = db.tryAcquireLock(lockKey, owner, SIDECAR_BOOT_MS + CHECK_MS);
      if (!acquired && db.releaseDeadOwnerLock?.(lockKey, isProcessAlive)) {
        acquired = db.tryAcquireLock(lockKey, owner, SIDECAR_BOOT_MS + CHECK_MS);
      }
      if (!acquired) return;
      activeLockOwner = owner;
      try {
        const now = Date.now();
        const prev = db.getKv(attemptKey);
        if (closed || alive() || Boolean(getSidecarPauseReason(dir)) || !shouldManageLocalSidecar(loadConfig())) return;
        if (prev && now >= prev.at && now < prev.retryAt) return;
        // A quick crash after a valid first heartbeat still counts toward backoff.
        const failures = prev && now >= prev.at && now - prev.at < 60_000 ? prev.failures + 1 : 0;
        const delay = computeBackoffDelayMs(failures, { baseMs: SIDECAR_BOOT_MS, maxMs: 30_000 });
        db.setKv(attemptKey, { at: now, failures, retryAt: now + delay });
        await start(db);
      } finally {
        if (activeLockOwner === owner) activeLockOwner = '';
        db.releaseLock(lockKey, owner);
      }
    } catch (err) {
      // A temporary config, SQLite or spawn failure must not terminate the MCP transport.
      lastFailure = Date.now();
      console.error(`[${host.id}-sidecar] background startup failed:`, err?.code || err?.name);
    } finally {
      pending = false;
    }
  }

  function health(db, cfg, current) {
    if (!enabled || !shouldManageLocalSidecar(cfg) || current.running) return current;
    const pauseReason = getSidecarPauseReason(getDataDir());
    if (pauseReason) return { ...current, status: 'paused', pauseReason };
    const attempt = db.getKv(attemptKey);
    const now = Date.now();
    if ((lastFailure && lastFailure >= (attempt?.at ?? 0)) ||
        (attempt && now - attempt.at >= SIDECAR_BOOT_MS && now < attempt.retryAt)) {
      return { ...current, status: 'retrying' };
    }
    const lock = readSidecarLockMetadata(path.join(getDataDir(), 'sidecar.lock'));
    // A live PID can be unresponsive. Never hide a stale heartbeat or start a second daemon.
    if (isProcessAlive(lock?.pid) && now - Number(lock.startedAt || 0) >= SIDECAR_BOOT_MS) {
      return { ...current, status: 'unresponsive' };
    }
    return { ...current, status: 'starting' };
  }

  function begin() {
    if (!enabled || closed || timer) return;
    void check();
    timer = setInterval(check, CHECK_MS);
    timer.unref();
  }

  function resetBackoff() {
    try {
      const db = getSharedDb();
      db.setKv(attemptKey, null);
      db.releaseDeadOwnerLock?.(lockKey, isProcessAlive);
    } catch {
      // A fresh plugin process can still start once the shared database opens.
    }
  }

  function close() {
    closed = true;
    clearInterval(timer);
    timer = undefined;
    if (activeLockOwner) {
      const ownerToRelease = activeLockOwner;
      activeLockOwner = '';
      try {
        getSharedDb().releaseLock(lockKey, ownerToRelease);
      } catch {
        // Best-effort cleanup during shutdown; lock TTL remains as fallback.
      }
    }
  }

  return { begin, check, health, resetBackoff, close };
}
