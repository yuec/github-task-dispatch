import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalizePath, inspectManagedSidecarProcess } from './sidecar-process-inspect.mjs';

export { inspectManagedSidecarProcess };

const MANAGED_SIDECAR_OWNER_DIR = 'sidecar.owners';

function managedSidecarOwnerDir(dataDir) {
  return path.join(path.resolve(dataDir), MANAGED_SIDECAR_OWNER_DIR);
}

function writeManagedSidecarOwner(filePath, value) {
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(value), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

/**
 * Register one live plugin/MCP process as an owner of a panel-managed Sidecar.
 * Stale owner records are removed so a new plugin process can recover after a
 * host crash. The returned lease is safe to release more than once.
 */
export function registerManagedSidecarOwner(
  dataDir,
  { hostId = '', pid = process.pid, startedAt = Date.now(), token = randomUUID(), isPidAliveFn = isProcessAlive } = {}
) {
  if (!dataDir || !String(dataDir).trim()) {
    throw new Error('registerManagedSidecarOwner requires dataDir');
  }
  const ownerDir = managedSidecarOwnerDir(dataDir);
  fs.mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
  const activeBefore = listManagedSidecarOwners(dataDir, { isPidAliveFn });
  const safeHost = String(hostId || 'host').trim().replace(/[^a-z0-9._-]/gi, '_') || 'host';
  const ownerPath = path.join(ownerDir, `${safeHost}-${pid}-${token}.json`);
  const record = { hostId: String(hostId || '').trim(), pid: Number(pid), startedAt, token };
  writeManagedSidecarOwner(ownerPath, record);
  return {
    ownerPath,
    token,
    dataDir: path.resolve(dataDir),
    hostId: record.hostId,
    hadActiveOwners: activeBefore.length > 0,
    activeCount: activeBefore.length + 1,
  };
}

/**
 * Return live owner records and prune records whose process has exited.
 */
export function listManagedSidecarOwners(dataDir, { isPidAliveFn = isProcessAlive } = {}) {
  if (!dataDir || !String(dataDir).trim()) return [];
  const ownerDir = managedSidecarOwnerDir(dataDir);
  if (!fs.existsSync(ownerDir)) return [];
  const owners = [];
  let entries = [];
  try {
    entries = fs.readdirSync(ownerDir, { withFileTypes: true });
  } catch {
    return owners;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const ownerPath = path.join(ownerDir, entry.name);
    let record = null;
    try {
      record = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
    } catch {
      record = null;
    }
    const pid = Number(record?.pid);
    if (!record || !Number.isInteger(pid) || pid <= 0 || !isPidAliveFn(pid)) {
      fs.rmSync(ownerPath, { force: true });
      continue;
    }
    owners.push({ ...record, pid, ownerPath });
  }
  return owners;
}

/**
 * Release an owner lease and report whether this was the last live owner.
 */
export function releaseManagedSidecarOwner(lease, { isPidAliveFn = isProcessAlive } = {}) {
  if (!lease?.ownerPath) return { released: false, lastOwner: false, activeCount: 0 };
  let released = false;
  try {
    const record = JSON.parse(fs.readFileSync(lease.ownerPath, 'utf8'));
    if (!lease.token || record?.token === lease.token) {
      fs.rmSync(lease.ownerPath, { force: true });
      released = true;
    }
  } catch {
    fs.rmSync(lease.ownerPath, { force: true });
    released = true;
  }
  const owners = listManagedSidecarOwners(lease.dataDir, { isPidAliveFn });
  return { released, lastOwner: owners.length === 0, activeCount: owners.length };
}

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

const VALID_SIDECAR_LOCK_MODES = new Set(['host-managed', 'standalone-control']);

/**
 * Acquire an atomic sidecar lock using linkSync + inode-verified stale reclaim.
 */
export function acquireManagedSidecarLock(
  lockPath,
  { pid = process.pid, dataDir = '', startedAt = Date.now(), mode, isPidAlive = isProcessAlive } = {}
) {
  if (!lockPath || !String(lockPath).trim()) {
    throw new Error('acquireManagedSidecarLock requires a non-empty lockPath');
  }
  if (mode !== undefined && (typeof mode !== 'string' || !VALID_SIDECAR_LOCK_MODES.has(mode))) {
    throw new Error(
      `Invalid sidecar lock mode "${String(mode)}": expected "host-managed" or "standalone-control"`
    );
  }
  const target = path.resolve(lockPath);
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : path.dirname(target);
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const tryCreate = () => {
    const tmp = `${target}.tmp.${pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    const metadata = {
      pid,
      startedAt,
      dataDir: resolvedDataDir,
      ...(mode !== undefined ? { mode } : {}),
    };
    fs.writeFileSync(
      tmp,
      JSON.stringify(metadata),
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
    return {
      acquired: true,
      lockPath: target,
      pid,
      startedAt,
      dataDir: resolvedDataDir,
      ...(mode !== undefined ? { mode } : {}),
    };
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
  if (process.versions?.electron && nodeBin === process.execPath && !childEnv.ELECTRON_RUN_AS_NODE) {
    childEnv.ELECTRON_RUN_AS_NODE = '1';
  }

  const child = spawnFn(nodeBin, [daemonScript, '--data-dir', resolvedDataDir], {
    detached: true,
    stdio: 'ignore',
    env: childEnv,
  });
  // A failed spawn emits an asynchronous error (e.g. EAGAIN). Surface it
  // to the caller rather than crashing the MCP process.
  if (child?.once) {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
  }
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
 * Safely stop a managed-child sidecar using PID + startedAt + OS ownership verification.
 */
export function stopManagedSidecar({
  dataDir,
  skipModes = [],
  expectedStartedAt = undefined,
  expectedInstance = undefined,
  signal = 'SIGTERM',
  killFn = (p, sig) => process.kill(p, sig),
  isPidAliveFn = isProcessAlive,
  inspectProcessFn = undefined,
} = {}) {
  if (!dataDir || !String(dataDir).trim()) return { stopped: false, reason: 'missing_data_dir' };
  const resolvedDataDir = path.resolve(dataDir);
  const canonicalDataDir = canonicalizePath(resolvedDataDir);
  const hasExpectedInstance = expectedInstance !== undefined && expectedInstance !== null;
  if (hasExpectedInstance) {
    if (
      typeof expectedInstance !== 'object' ||
      typeof expectedInstance.dataDir !== 'string' ||
      !expectedInstance.dataDir.trim() ||
      canonicalizePath(expectedInstance.dataDir) !== canonicalDataDir
    ) {
      return { stopped: false, reason: 'data_dir_mismatch', dataDir: resolvedDataDir };
    }
  }

  const lockPath = path.join(resolvedDataDir, 'sidecar.lock');
  const holder = readSidecarLockMetadata(lockPath);
  if (!holder?.pid) return { stopped: false, reason: 'no_lock', dataDir: resolvedDataDir };
  const pid = Number(holder.pid);
  if (!Number.isInteger(pid) || pid <= 0) {
    return { stopped: false, reason: 'invalid_pid', dataDir: resolvedDataDir };
  }
  if (typeof holder.dataDir !== 'string' || !holder.dataDir.trim()) {
    return { stopped: false, reason: 'missing_lock_data_dir', pid, dataDir: resolvedDataDir };
  }
  if (canonicalizePath(holder.dataDir) !== canonicalDataDir) {
    return { stopped: false, reason: 'data_dir_mismatch', pid, dataDir: resolvedDataDir };
  }
  if (Array.isArray(skipModes) && holder.mode && skipModes.includes(holder.mode)) {
    return {
      stopped: false,
      reason: 'mode_skipped',
      mode: holder.mode,
      pid,
      dataDir: resolvedDataDir,
    };
  }
  if (pid === process.pid) {
    return { stopped: false, reason: 'invalid_pid', dataDir: resolvedDataDir };
  }
  const holderStartedAt = Number(holder.startedAt);
  if (!Number.isFinite(holderStartedAt) || holderStartedAt <= 0) {
    return { stopped: false, reason: 'missing_started_at', pid, dataDir: resolvedDataDir };
  }
  if (expectedStartedAt !== undefined && expectedStartedAt !== null && holderStartedAt !== Number(expectedStartedAt)) {
    return { stopped: false, reason: 'started_at_mismatch', pid, dataDir: resolvedDataDir };
  }
  if (hasExpectedInstance) {
    const expectedPid = Number(expectedInstance.pid);
    if (!Number.isInteger(expectedPid) || expectedPid <= 0 || expectedPid !== pid) {
      return { stopped: false, reason: 'pid_mismatch', pid, dataDir: resolvedDataDir };
    }
    const expectedInstStartedAt = Number(expectedInstance.startedAt);
    if (
      !Number.isFinite(expectedInstStartedAt) ||
      expectedInstStartedAt <= 0 ||
      holderStartedAt !== expectedInstStartedAt
    ) {
      return { stopped: false, reason: 'started_at_mismatch', pid, dataDir: resolvedDataDir };
    }
  }
  if (!isPidAliveFn(pid)) {
    return { stopped: false, reason: 'not_alive', pid, dataDir: resolvedDataDir };
  }

  if (typeof inspectProcessFn === 'function' || isPidAliveFn === isProcessAlive) {
    const proc = (inspectProcessFn || inspectManagedSidecarProcess)(pid, { dataDir: resolvedDataDir });
    if (!proc?.verified) {
      return {
        stopped: false,
        reason: proc?.reason || 'unverified_process_identity',
        pid,
        dataDir: resolvedDataDir,
      };
    }
    if (Number.isFinite(proc.startedAtMs) && proc.startedAtMs > 0) {
      if (proc.startedAtMs > holderStartedAt + 2000 || holderStartedAt - proc.startedAtMs > 15_000) {
        return { stopped: false, reason: 'process_start_mismatch', pid, dataDir: resolvedDataDir };
      }
    }
  }

  try {
    killFn(pid, signal);
  } catch (err) {
    if (err?.code === 'ESRCH') return { stopped: false, reason: 'not_alive', pid, dataDir: resolvedDataDir };
    throw err;
  }
  return {
    stopped: true,
    pid,
    startedAt: holderStartedAt,
    ...(holder.mode ? { mode: holder.mode } : {}),
    signal,
    dataDir: resolvedDataDir,
  };
}

const NON_ATTEMPTED_STOP_REASONS = new Set(['no_lock', 'not_alive', 'mode_skipped']);

function buildStopWithWaitResult(stopRes, { stopped, reason, dataDir }) {
  return {
    attempted: !NON_ATTEMPTED_STOP_REASONS.has(reason),
    stopped,
    reason,
    ...(stopRes?.pid ? { pid: stopRes.pid } : {}),
    ...(stopRes?.startedAt ? { startedAt: stopRes.startedAt } : {}),
    ...(stopRes?.mode ? { mode: stopRes.mode } : {}),
    dataDir: stopRes?.dataDir || dataDir,
  };
}

/**
 * Stop a managed Sidecar and wait for exit, escalating to SIGKILL with instance pinning on timeout.
 */
export async function stopManagedSidecarWithWait({
  dataDir,
  skipModes = [],
  expectedStartedAt = undefined,
  expectedInstance = undefined,
  timeoutMs = 5000,
  stopFn = stopManagedSidecar,
  waitFn = waitForManagedSidecarStopped,
} = {}) {
  const resolvedDataDir = dataDir && String(dataDir).trim() ? path.resolve(String(dataDir)) : '';
  const baseArgs = {
    dataDir,
    skipModes,
    ...(expectedStartedAt !== undefined ? { expectedStartedAt } : {}),
    ...(expectedInstance !== undefined ? { expectedInstance } : {}),
  };
  const stopRes = stopFn(baseArgs);
  if (!stopRes?.stopped) {
    const reason = stopRes?.reason || 'stop_failed';
    return buildStopWithWaitResult(stopRes, {
      stopped: false,
      reason,
      dataDir: resolvedDataDir,
    });
  }

  let stopped = await waitFn({
    dataDir: resolvedDataDir,
    pid: stopRes.pid,
    timeoutMs,
  });
  if (stopped) {
    return buildStopWithWaitResult(stopRes, {
      stopped: true,
      reason: 'stopped',
      dataDir: resolvedDataDir,
    });
  }

  let killRes = null;
  let killError = null;
  try {
    killRes = stopFn({
      ...baseArgs,
      signal: 'SIGKILL',
      expectedInstance: {
        pid: stopRes.pid,
        startedAt: stopRes.startedAt,
        dataDir: stopRes.dataDir || resolvedDataDir,
      },
    });
  } catch (err) {
    killError = err;
  }

  stopped = await waitFn({
    dataDir: resolvedDataDir,
    pid: stopRes.pid,
    timeoutMs,
  });
  if (stopped) {
    return buildStopWithWaitResult(stopRes, {
      stopped: true,
      reason: 'stopped',
      dataDir: resolvedDataDir,
    });
  }
  if (killError) {
    throw killError;
  }
  if (killRes?.stopped) {
    return buildStopWithWaitResult(killRes, {
      stopped: false,
      reason: 'timeout',
      dataDir: resolvedDataDir,
    });
  }
  return buildStopWithWaitResult(killRes, {
    stopped: false,
    reason: killRes?.reason || 'sigkill_failed',
    dataDir: resolvedDataDir,
  });
}

function isPosixZombieProcess(pid) {
  if (process.platform === 'win32') return false;
  try {
    const stat = execFileSync('ps', ['-p', String(pid), '-o', 'stat='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return stat.startsWith('Z');
  } catch {
    return false;
  }
}

export async function waitForManagedSidecarStopped({
  dataDir,
  pid: expectedPid = undefined,
  timeoutMs = 5000,
  intervalMs = 50,
  isPidAliveFn = isProcessAlive,
  sleepFn = delay,
} = {}) {
  if (!dataDir || !String(dataDir).trim()) return true;
  const lockPath = path.join(path.resolve(dataDir), 'sidecar.lock');
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  const pollMs = Math.max(10, Number(intervalMs) || 50);
  const parsedExpectedPid = Number(expectedPid);
  let trackedPid = Number.isInteger(parsedExpectedPid) && parsedExpectedPid > 0 ? parsedExpectedPid : 0;
  while (true) {
    // Pin to the caller-supplied or first-observed PID so a subsequent lock overwrite cannot hijack the wait.
    if (!trackedPid) {
      const holder = readSidecarLockMetadata(lockPath);
      const holderPid = Number(holder?.pid);
      if (Number.isInteger(holderPid) && holderPid > 0) trackedPid = holderPid;
    }
    if (!trackedPid || !isPidAliveFn(trackedPid)) return true;
    if (isPidAliveFn === isProcessAlive && isPosixZombieProcess(trackedPid)) {
      // Allow the current process one timer tick to reap its own child's SIGCHLD before returning.
      await sleepFn(Math.min(pollMs, Math.max(1, deadline - Date.now())));
      return true;
    }
    if (Date.now() >= deadline) return false;
    await sleepFn(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}
