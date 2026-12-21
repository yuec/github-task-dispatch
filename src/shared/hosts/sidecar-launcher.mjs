import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SIDECAR_PAUSED_MARKER = 'sidecar.paused';
const SIDECAR_LIFECYCLE_PAUSED_MARKER = 'sidecar.lifecycle.paused';

function hasSidecarMarker(dataDir, markerName) {
  if (!dataDir || !String(dataDir).trim()) return false;
  return fs.existsSync(path.join(path.resolve(dataDir), markerName));
}

function setSidecarMarker(dataDir, markerName, active) {
  if (!dataDir || !String(dataDir).trim()) {
    throw new Error(`Updating ${markerName} requires a non-empty dataDir`);
  }
  const resolvedDataDir = path.resolve(dataDir);
  const marker = path.join(resolvedDataDir, markerName);
  if (!active) {
    fs.rmSync(marker, { force: true });
    return;
  }
  fs.mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(marker, '', { mode: 0o600 });
}

// A manual stop must survive window changes, even if it happens during startup.
export function sidecarPaused(dataDir) {
  return hasSidecarMarker(dataDir, SIDECAR_PAUSED_MARKER);
}

export function setSidecarPaused(dataDir, paused) {
  setSidecarMarker(dataDir, SIDECAR_PAUSED_MARKER, Boolean(paused));
}

// Host lifecycle teardown pauses the managed child separately from explicit user stops
// so restarting a host plugin never overwrites an explicit user pause choice.
export function sidecarLifecyclePaused(dataDir) {
  return hasSidecarMarker(dataDir, SIDECAR_LIFECYCLE_PAUSED_MARKER);
}

export function setSidecarLifecyclePaused(dataDir, paused) {
  setSidecarMarker(dataDir, SIDECAR_LIFECYCLE_PAUSED_MARKER, Boolean(paused));
}

export function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readSidecarLockMetadata(lockPath) {
  try {
    if (!fs.existsSync(lockPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Acquire an atomic sidecar lock using linkSync + inode-verified stale reclaim.
 */
export function acquireManagedSidecarLock(
  lockPath,
  { pid = process.pid, dataDir = '', startedAt = Date.now(), isPidAlive = isProcessAlive } = {}
) {
  if (!lockPath || !String(lockPath).trim()) {
    throw new Error('acquireManagedSidecarLock requires a non-empty lockPath');
  }
  const target = path.resolve(lockPath);
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : path.dirname(target);
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const tryCreate = () => {
    const tmp = `${target}.tmp.${pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ pid, startedAt, dataDir: resolvedDataDir }),
      {
        encoding: 'utf8',
        mode: 0o600,
      }
    );
    try {
      fs.linkSync(tmp, target);
    } finally {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore temp cleanup failure
      }
    }
    return { acquired: true, lockPath: target, pid, startedAt, dataDir: resolvedDataDir };
  };

  try {
    return tryCreate();
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  let staleStat = null;
  let holder = null;
  try {
    staleStat = fs.statSync(target);
    holder = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    holder = null;
  }

  if (holder?.pid && holder.pid !== pid && isPidAlive(holder.pid)) {
    return { acquired: false, lockPath: target, holder };
  }

  const reclaimLockPath = `${target}.reclaim`;
  let reclaimFd = null;
  try {
    reclaimFd = fs.openSync(
      reclaimLockPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600
    );
  } catch (reclaimErr) {
    if (reclaimErr?.code === 'EEXIST') {
      return { acquired: false, lockPath: target, holder };
    }
    throw reclaimErr;
  }

  try {
    let curStat = null;
    try {
      curStat = fs.statSync(target);
    } catch (statErr) {
      if (statErr?.code === 'ENOENT') {
        return tryCreate();
      }
      throw statErr;
    }

    if (staleStat && curStat.ino !== staleStat.ino) {
      return { acquired: false, lockPath: target, holder };
    }

    let curHolder = holder;
    try {
      curHolder = JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch {
      curHolder = null;
    }
    if (curHolder?.pid && curHolder.pid !== pid && isPidAlive(curHolder.pid)) {
      return { acquired: false, lockPath: target, holder: curHolder };
    }

    fs.rmSync(target, { force: true });
    return tryCreate();
  } catch (err) {
    if (err?.code === 'EEXIST') {
      return { acquired: false, lockPath: target, holder };
    }
    throw err;
  } finally {
    if (reclaimFd !== null) {
      try {
        fs.closeSync(reclaimFd);
      } catch {
        // ignore close error
      }
      try {
        fs.rmSync(reclaimLockPath, { force: true });
      } catch {
        // ignore reclaim lock cleanup error
      }
    }
  }
}

export function releaseManagedSidecarLock(lockHandle) {
  if (!lockHandle?.acquired || !lockHandle?.lockPath) return false;
  try {
    if (!fs.existsSync(lockHandle.lockPath)) return false;
    const data = JSON.parse(fs.readFileSync(lockHandle.lockPath, 'utf8'));
    if (data?.pid && lockHandle.pid && data.pid !== lockHandle.pid) {
      return false;
    }
  } catch {
    // remove corrupted lock if owned
  }
  try {
    fs.rmSync(lockHandle.lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function computeBackoffDelayMs(
  attempt,
  { baseMs = 1000, maxMs = 30_000, factor = 2 } = {}
) {
  const cleanBase = Number.isFinite(Number(baseMs)) && Number(baseMs) >= 0 ? Number(baseMs) : 1000;
  const cleanMax =
    Number.isFinite(Number(maxMs)) && Number(maxMs) >= cleanBase
      ? Number(maxMs)
      : Math.max(cleanBase, 30_000);
  const cleanFactor =
    Number.isFinite(Number(factor)) && Number(factor) >= 1 ? Number(factor) : 2;
  const rawAttempt = Number(attempt);
  const cleanAttempt = Number.isFinite(rawAttempt) && rawAttempt > 0 ? Math.floor(rawAttempt) : 0;
  const delay = cleanBase * Math.pow(cleanFactor, cleanAttempt);
  if (!Number.isFinite(delay)) return cleanMax;
  return Math.min(cleanMax, Math.max(cleanBase, Math.round(delay)));
}

/**
 * Ensure a managed-child sidecar process is running for a specific isolated dataDir.
 * Child acquires its own sidecar.lock to avoid parent/child race overwrites.
 */
export async function ensureManagedSidecarRunning({
  dataDir,
  hostId = '',
  daemonScript,
  nodeBin = process.execPath,
  env = process.env,
  spawnFn = spawn,
  isPidAliveFn = isProcessAlive,
} = {}) {
  if (!dataDir || !String(dataDir).trim()) {
    throw new Error('ensureManagedSidecarRunning requires dataDir');
  }
  if (!daemonScript || !String(daemonScript).trim()) {
    throw new Error('ensureManagedSidecarRunning requires daemonScript');
  }

  const resolvedDataDir = path.resolve(dataDir);
  fs.mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(resolvedDataDir, 'sidecar.lock');
  const existing = readSidecarLockMetadata(lockPath);
  if (existing?.pid && isPidAliveFn(existing.pid)) {
    return {
      started: false,
      alreadyRunning: true,
      pid: existing.pid,
      lockPath,
      dataDir: resolvedDataDir,
    };
  }

  const childEnv = {
    ...(env && typeof env === 'object' ? env : {}),
    GITHUB_TASK_DISPATCH_DATA_DIR: resolvedDataDir,
  };
  delete childEnv.PLUGIN_DATA;
  if (hostId) {
    childEnv.GTD_HOST_ID = String(hostId).trim();
  }

  const child = spawnFn(nodeBin, [daemonScript], {
    detached: true,
    stdio: 'ignore',
    env: childEnv,
  });
  child?.unref?.();

  return {
    started: true,
    alreadyRunning: false,
    pid: child?.pid ?? null,
    lockPath,
    dataDir: resolvedDataDir,
  };
}

/**
 * Safely stop a managed-child sidecar using PID + startedAt verification against PID reuse.
 */
export function stopManagedSidecar({
  dataDir,
  expectedStartedAt = undefined,
  signal = 'SIGTERM',
  killFn = (p, sig) => process.kill(p, sig),
  isPidAliveFn = isProcessAlive,
} = {}) {
  if (!dataDir || !String(dataDir).trim()) {
    return { stopped: false, reason: 'missing_data_dir' };
  }
  const resolvedDataDir = path.resolve(dataDir);
  const lockPath = path.join(resolvedDataDir, 'sidecar.lock');
  const holder = readSidecarLockMetadata(lockPath);
  if (!holder?.pid) {
    return { stopped: false, reason: 'no_lock', dataDir: resolvedDataDir };
  }
  if (
    expectedStartedAt !== undefined &&
    expectedStartedAt !== null &&
    Number(holder.startedAt) !== Number(expectedStartedAt)
  ) {
    return {
      stopped: false,
      reason: 'started_at_mismatch',
      pid: holder.pid,
      dataDir: resolvedDataDir,
    };
  }
  if (!isPidAliveFn(holder.pid)) {
    return { stopped: false, reason: 'not_alive', pid: holder.pid, dataDir: resolvedDataDir };
  }

  killFn(holder.pid, signal);
  return {
    stopped: true,
    pid: holder.pid,
    signal,
    dataDir: resolvedDataDir,
  };
}
