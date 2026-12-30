import path from 'node:path';
import { isThinClientConfig } from '../shared/cluster/discovery-config.mjs';
import { loadConfig, withConfigLock } from '../shared/config.mjs';
import {
  isProcessAlive,
  readSidecarLockMetadata,
  stopManagedSidecar,
  waitForManagedSidecarStopped,
} from '../shared/hosts/index.mjs';
import { canonicalizePath, inspectManagedSidecarProcess } from '../shared/hosts/sidecar-process-inspect.mjs';
import { getDataDir } from '../shared/paths.mjs';

const NON_ATTEMPTED_STOP_REASONS = new Set(['no_lock', 'not_alive', 'mode_skipped', 'config_changed']);

function buildStopReceipt({ attempted, stopped, reason, pid = undefined, mode = undefined, dataDir = '' }) {
  return {
    attempted: attempted !== undefined ? Boolean(attempted) : !NON_ATTEMPTED_STOP_REASONS.has(reason),
    stopped: Boolean(stopped),
    reason: String(reason || 'unknown'),
    ...(pid ? { pid } : {}),
    ...(mode ? { mode } : {}),
    ...(dataDir ? { dataDir } : {}),
  };
}

function ownsThinClientPairing(cfg, expectedPairing) {
  if (!isThinClientConfig(cfg)) return false;
  if (!expectedPairing) return true;
  const cc = cfg?.controlClient || {};
  return (
    String(cc.manualUrl || '').trim() === String(expectedPairing.manualUrl || '').trim() &&
    String(cc.expectedPubKeyFp || '').trim() === String(expectedPairing.expectedPubKeyFp || '').trim()
  );
}

function isReplacedLiveLock(lockMeta, expected) {
  if (!lockMeta?.pid || !isProcessAlive(lockMeta.pid)) return false;
  return (
    lockMeta.mode === 'standalone-control' ||
    Number(lockMeta.pid) !== expected.pid ||
    Number(lockMeta.startedAt) !== expected.startedAt
  );
}

/**
 * Inspect whether `sidecar.lock` currently points to a live, verified host-managed Sidecar for `dataDir`.
 */
export function inspectVerifiedHostManagedInstance(dataDir) {
  const resolvedDataDir = path.resolve(dataDir);
  const canonicalTarget = canonicalizePath(resolvedDataDir);
  const lockMeta = readSidecarLockMetadata(path.join(resolvedDataDir, 'sidecar.lock'));
  const pid = Number(lockMeta?.pid);
  if (!lockMeta || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  if (lockMeta.mode === 'standalone-control') return null;
  if (typeof lockMeta.dataDir !== 'string' || !lockMeta.dataDir.trim()) return null;
  if (canonicalizePath(lockMeta.dataDir) !== canonicalTarget) return null;
  const startedAt = Number(lockMeta.startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return null;
  if (!isProcessAlive(pid)) return null;
  const proc = inspectManagedSidecarProcess(pid, { dataDir: resolvedDataDir });
  if (!proc?.verified) return null;
  if (Number.isFinite(proc.startedAtMs) && proc.startedAtMs > 0) {
    if (proc.startedAtMs > startedAt + 2000 || startedAt - proc.startedAtMs > 15_000) return null;
  }
  return { pid, startedAt, dataDir: resolvedDataDir };
}

/**
 * Capture pure `sidecar.lock` metadata before MCP transport connect without running `ps`.
 */
export function capturePreThinClientBootMetadata(dataDir) {
  const resolvedDataDir = path.resolve(dataDir);
  const canonicalTarget = canonicalizePath(resolvedDataDir);
  const lockMeta = readSidecarLockMetadata(path.join(resolvedDataDir, 'sidecar.lock'));
  if (!lockMeta || typeof lockMeta !== 'object') {
    return {
      dataDir: resolvedDataDir,
      fromBootMetadata: true,
      lockMeta: null,
      lockAlive: false,
      candidateInstance: null,
      verifiedInstance: null,
    };
  }
  const pid = Number(lockMeta.pid);
  const startedAt = Number(lockMeta.startedAt);
  const validLockDataDir =
    typeof lockMeta.dataDir === 'string' &&
    lockMeta.dataDir.trim() &&
    canonicalizePath(lockMeta.dataDir) === canonicalTarget;
  const candidateInstance =
    lockMeta.mode !== 'standalone-control' &&
    Number.isInteger(pid) &&
    pid > 0 &&
    pid !== process.pid &&
    validLockDataDir &&
    Number.isFinite(startedAt) &&
    startedAt > 0
      ? { pid, startedAt, dataDir: resolvedDataDir }
      : null;
  return {
    dataDir: resolvedDataDir,
    fromBootMetadata: true,
    lockMeta,
    lockAlive: false,
    candidateInstance,
    verifiedInstance: null,
  };
}

/**
 * Capture lock metadata and verified host-managed instance under `withConfigLock` before Thin Client transition.
 */
export function capturePreThinClientSidecarSnapshot(dataDir) {
  const resolvedDataDir = path.resolve(dataDir);
  const lockMeta = readSidecarLockMetadata(path.join(resolvedDataDir, 'sidecar.lock'));
  const lockAlive = Boolean(lockMeta?.pid && isProcessAlive(lockMeta.pid));
  const verifiedInstance = inspectVerifiedHostManagedInstance(resolvedDataDir);
  return {
    dataDir: resolvedDataDir,
    lockMeta,
    lockAlive,
    verifiedInstance,
  };
}

/**
 * Stop a pre-transition host-managed Sidecar only while config ownership and instance identity still hold.
 */
export async function stopPreThinClientSidecarSafely({
  dataDir = getDataDir(),
  expectedPairing = null,
  preSnapshot = null,
  timeoutMs = 5000,
} = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const verifiedInstance = preSnapshot?.verifiedInstance || null;
  const candidateInstance = preSnapshot?.candidateInstance || null;
  const pinnedInstance = verifiedInstance || candidateInstance;
  const fromBootMetadata = Boolean(preSnapshot?.fromBootMetadata);
  const preLockMeta = preSnapshot?.lockMeta ?? null;
  const preLockAlive = Boolean(preSnapshot?.lockAlive);

  if (fromBootMetadata && !pinnedInstance && preLockMeta?.mode !== 'standalone-control') {
    return buildStopReceipt({
      attempted: false,
      stopped: false,
      reason: 'no_lock',
      dataDir: resolvedDataDir,
    });
  }

  let configOwned = false;
  let initialStop = null;
  await withConfigLock(async () => {
    const currentCfg = loadConfig();
    configOwned = ownsThinClientPairing(currentCfg, expectedPairing);
    if (!configOwned) return;

    if (pinnedInstance) {
      initialStop = stopManagedSidecar({
        dataDir: resolvedDataDir,
        skipModes: ['standalone-control'],
        expectedInstance: pinnedInstance,
      });
      return;
    }

    if (preLockMeta?.mode === 'standalone-control' && (preLockAlive || fromBootMetadata)) {
      const curLock = readSidecarLockMetadata(path.join(resolvedDataDir, 'sidecar.lock'));
      if (curLock?.mode === 'standalone-control' && isProcessAlive(curLock.pid)) {
        initialStop = {
          stopped: false,
          reason: 'mode_skipped',
          mode: 'standalone-control',
          pid: Number(curLock.pid),
          dataDir: resolvedDataDir,
        };
        return;
      }
      if (fromBootMetadata) {
        initialStop = {
          stopped: false,
          reason: 'no_lock',
          dataDir: resolvedDataDir,
        };
        return;
      }
    }

    initialStop = stopManagedSidecar({
      dataDir: resolvedDataDir,
      skipModes: ['standalone-control'],
    });
  });

  if (!configOwned) {
    if (verifiedInstance) {
      const exited = await waitForManagedSidecarStopped({
        dataDir: resolvedDataDir,
        pid: verifiedInstance.pid,
        timeoutMs: 300,
      });
      if (exited) {
        return buildStopReceipt({
          attempted: false,
          stopped: true,
          reason: 'already_exited',
          pid: verifiedInstance.pid,
          dataDir: resolvedDataDir,
        });
      }
      return buildStopReceipt({
        attempted: false,
        stopped: false,
        reason: 'config_changed',
        dataDir: resolvedDataDir,
      });
    }
    if (preLockMeta?.mode === 'standalone-control' && (preLockAlive || fromBootMetadata)) {
      const curLock = readSidecarLockMetadata(path.join(resolvedDataDir, 'sidecar.lock'));
      if (
        curLock?.mode === 'standalone-control' &&
        Number(curLock.pid) === Number(preLockMeta.pid) &&
        isProcessAlive(curLock.pid)
      ) {
        return buildStopReceipt({
          attempted: false,
          stopped: false,
          reason: 'mode_skipped',
          mode: 'standalone-control',
          pid: Number(curLock.pid),
          dataDir: resolvedDataDir,
        });
      }
    }
    return buildStopReceipt({
      attempted: false,
      stopped: false,
      reason: 'config_changed',
      dataDir: resolvedDataDir,
    });
  }

  if (!initialStop?.stopped) {
    const reason = String(initialStop?.reason || 'stop_failed');
    if (verifiedInstance && reason !== 'mode_skipped') {
      const curLock = readSidecarLockMetadata(path.join(resolvedDataDir, 'sidecar.lock'));
      const replaced = isReplacedLiveLock(curLock, verifiedInstance);
      if (!replaced) {
        const exited = await waitForManagedSidecarStopped({
          dataDir: resolvedDataDir,
          pid: verifiedInstance.pid,
          timeoutMs: 300,
        });
        const postLock = readSidecarLockMetadata(path.join(resolvedDataDir, 'sidecar.lock'));
        if (exited && !isReplacedLiveLock(postLock, verifiedInstance)) {
          return buildStopReceipt({
            attempted: false,
            stopped: true,
            reason: 'already_exited',
            pid: verifiedInstance.pid,
            dataDir: resolvedDataDir,
          });
        }
      } else if (
        await waitForManagedSidecarStopped({
          dataDir: resolvedDataDir,
          pid: verifiedInstance.pid,
          timeoutMs: 100,
        })
      ) {
        return buildStopReceipt({
          attempted: false,
          stopped: true,
          reason: 'already_exited',
          pid: verifiedInstance.pid,
          dataDir: resolvedDataDir,
        });
      }
    }
    const safePid =
      pinnedInstance && (reason === 'pid_mismatch' || reason === 'started_at_mismatch')
        ? undefined
        : initialStop?.pid;
    return buildStopReceipt({
      attempted: !NON_ATTEMPTED_STOP_REASONS.has(reason),
      stopped: false,
      reason,
      pid: safePid,
      mode: initialStop?.mode,
      dataDir: initialStop?.dataDir || resolvedDataDir,
    });
  }

  const targetPid = initialStop.pid;
  const targetInstance = {
    pid: targetPid,
    startedAt: initialStop.startedAt,
    dataDir: initialStop.dataDir || resolvedDataDir,
  };
  let exited = await waitForManagedSidecarStopped({
    dataDir: resolvedDataDir,
    pid: targetPid,
    timeoutMs,
  });
  if (exited) {
    return buildStopReceipt({
      attempted: true,
      stopped: true,
      reason: 'stopped',
      pid: targetPid,
      dataDir: resolvedDataDir,
    });
  }

  let killRes = null;
  let killError = null;
  let killSkippedConfigChanged = false;
  await withConfigLock(async () => {
    const currentCfg = loadConfig();
    if (!ownsThinClientPairing(currentCfg, expectedPairing)) {
      killSkippedConfigChanged = true;
      return;
    }
    try {
      killRes = stopManagedSidecar({
        dataDir: resolvedDataDir,
        skipModes: ['standalone-control'],
        signal: 'SIGKILL',
        expectedInstance: targetInstance,
      });
    } catch (err) {
      killError = err;
    }
  });

  if (killSkippedConfigChanged) {
    if (!isProcessAlive(targetPid)) {
      return buildStopReceipt({
        attempted: true,
        stopped: true,
        reason: 'stopped',
        pid: targetPid,
        dataDir: resolvedDataDir,
      });
    }
    return buildStopReceipt({
      attempted: true,
      stopped: false,
      reason: 'config_changed',
      pid: targetPid,
      dataDir: resolvedDataDir,
    });
  }

  exited = await waitForManagedSidecarStopped({
    dataDir: resolvedDataDir,
    pid: targetPid,
    timeoutMs,
  });
  if (exited) {
    return buildStopReceipt({
      attempted: true,
      stopped: true,
      reason: 'stopped',
      pid: targetPid,
      dataDir: resolvedDataDir,
    });
  }
  if (killError) {
    throw killError;
  }
  if (killRes?.stopped) {
    return buildStopReceipt({
      attempted: true,
      stopped: false,
      reason: 'timeout',
      pid: targetPid,
      dataDir: resolvedDataDir,
    });
  }
  return buildStopReceipt({
    attempted: true,
    stopped: false,
    reason: killRes?.reason || 'sigkill_failed',
    pid: targetPid,
    dataDir: resolvedDataDir,
  });
}
