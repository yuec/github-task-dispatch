import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SIDECAR_BOOT_MS, watchManagedSidecar } from './managed-sidecar.mjs';
import { isThinClientConfig } from '../shared/cluster/discovery-config.mjs';
import { loadConfig } from '../shared/config.mjs';
import {
  ensureManagedSidecarRunning,
  readSidecarLockMetadata,
  registerManagedSidecarOwner,
  releaseManagedSidecarOwner,
  setSidecarLifecyclePaused,
  setSidecarPaused,
  stopManagedSidecar,
  stopManagedSidecarWithWait,
} from '../shared/hosts/index.mjs';
import { getSidecarHealth } from '../shared/operations.mjs';
import { getDataDir } from '../shared/paths.mjs';
import { capturePreThinClientBootMetadata } from './thin-client-sidecar-stop.mjs';

const STOP_WORKER_SCRIPT_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'thin-client-sidecar-stop-worker.mjs'
);

function runThinClientStopWorker({ dataDir, expectedPairing, preSnapshot, timeoutMs, pluginRoot, hostId }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [STOP_WORKER_SCRIPT_PATH], {
      cwd: pluginRoot || path.resolve(path.dirname(STOP_WORKER_SCRIPT_PATH), '../..'),
      env: {
        ...process.env,
        GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });

    let settled = false;
    let stderrBuf = '';
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk;
    });

    child.once('message', (msg) => {
      if (msg && msg.ok === true && msg.result) {
        finish(msg.result);
      } else if (msg && msg.ok === false) {
        console.error(
          `[${hostId}-sidecar] failed stopping orphaned Sidecar in Thin Client mode:`,
          msg.error?.message || 'stop_failed'
        );
        finish({
          attempted: true,
          stopped: false,
          reason: String(msg.error?.code || 'stop_failed'),
        });
      }
    });

    child.once('error', (err) => {
      console.error(
        `[${hostId}-sidecar] failed spawning orphaned Sidecar stop worker:`,
        err?.message || err
      );
      finish({ attempted: true, stopped: false, reason: String(err?.code || 'stop_failed') });
    });

    child.once('exit', (code, signal) => {
      if (settled) return;
      if (stderrBuf.trim()) {
        console.error(`[${hostId}-sidecar] orphan stop worker stderr:`, stderrBuf.trim());
      }
      finish({
        attempted: true,
        stopped: false,
        reason: code === 0 ? 'stop_worker_no_result' : `stop_worker_exit_${code ?? signal ?? 'unknown'}`,
      });
    });

    try {
      child.send({ dataDir, expectedPairing, preSnapshot, timeoutMs });
    } catch (err) {
      console.error(
        `[${hostId}-sidecar] failed sending payload to orphan stop worker:`,
        err?.message || err
      );
      try {
        child.kill('SIGTERM');
      } catch (killErr) {
        if (killErr?.code !== 'ESRCH') {
          console.error(`[${hostId}-sidecar] failed terminating orphan stop worker:`, killErr?.message || killErr);
        }
      }
      finish({ attempted: true, stopped: false, reason: String(err?.code || 'stop_failed') });
    }
  });
}

export function createManagedSidecarLifecycle({ hostAdapter, pluginRoot }) {
  const panelManagedSidecar =
    hostAdapter.capabilities.sidecarHost === 'managed-child' &&
    hostAdapter.capabilities.sidecarControl === 'panel-managed';
  const sidecarLifecycleDataDir = panelManagedSidecar ? getDataDir() : '';
  let sidecarOwner = null;
  let sidecarLifecycleReleased = false;
  let verifiedManagedInstance = null;

  async function startManagedSidecar(db, manual = false) {
    if (
      hostAdapter.capabilities.sidecarHost !== 'managed-child' ||
      hostAdapter.capabilities.sidecarControl !== 'panel-managed'
    ) {
      throw new Error('当前宿主不支持从面板启动 Sidecar。');
    }
    if (isThinClientConfig(loadConfig())) {
      throw new Error('当前处于 Thin Client 模式，禁止启动本地 Sidecar。');
    }
    if (manual) setSidecarPaused(getDataDir(), false);
    const { lockPath } = await ensureManagedSidecarRunning({
      dataDir: getDataDir(),
      hostId: hostAdapter.id,
      daemonScript: path.join(pluginRoot, 'src/sidecar/daemon.mjs'),
    });
    // Two panels can race to start. Only the lock owner's heartbeat confirms readiness.
    const deadline = Date.now() + SIDECAR_BOOT_MS;
    const cfg = loadConfig();
    do {
      if (sidecarLifecycleReleased) return;
      const owner = readSidecarLockMetadata(lockPath);
      const health = getSidecarHealth(db, { cfg });
      if (owner?.pid && health.running && health.pid === owner.pid) {
        verifiedManagedInstance = {
          pid: Number(owner.pid),
          startedAt: Number(owner.startedAt),
          dataDir: path.resolve(owner.dataDir || sidecarLifecycleDataDir),
        };
        return;
      }
      await delay(50);
    } while (Date.now() < deadline);
    throw new Error('未收到 Sidecar 启动心跳，请检查当前宿主的 Sidecar 状态。');
  }

  const sidecarWatch = watchManagedSidecar(hostAdapter, startManagedSidecar);

  async function prepareManagedSidecarLifecycle() {
    if (!panelManagedSidecar) return;
    sidecarOwner = registerManagedSidecarOwner(sidecarLifecycleDataDir, { hostId: hostAdapter.id });
    if (sidecarOwner.hadActiveOwners) return;

    setSidecarLifecyclePaused(sidecarLifecycleDataDir, true);
    let stopRes = null;
    try {
      stopRes = await stopManagedSidecarWithWait({
        dataDir: sidecarLifecycleDataDir,
        skipModes: ['standalone-control'],
      });
    } catch {
      // A concurrent shutdown can remove the lock before the signal is sent.
    }
    if (stopRes && !stopRes.stopped && (stopRes.reason === 'timeout' || stopRes.reason === 'sigkill_failed')) {
      throw new Error('旧 Sidecar 未能退出，已保留生命周期暂停状态');
    }
    sidecarWatch.resetBackoff();
  }

  function captureThinClientBootSnapshot() {
    if (!panelManagedSidecar) return null;
    return capturePreThinClientBootMetadata(sidecarLifecycleDataDir);
  }

  async function stopOrphanedManagedSidecarOnThinClient({
    expectedPairing = null,
    preSnapshot = null,
    timeoutMs = undefined,
  } = {}) {
    if (!panelManagedSidecar) return { attempted: false, stopped: false, reason: 'unsupported_host' };
    if (
      preSnapshot?.fromBootMetadata === true &&
      !preSnapshot.candidateInstance &&
      preSnapshot.lockMeta?.mode !== 'standalone-control'
    ) {
      return {
        attempted: false,
        stopped: false,
        reason: 'no_lock',
        dataDir: sidecarLifecycleDataDir,
      };
    }
    return await runThinClientStopWorker({
      dataDir: sidecarLifecycleDataDir,
      expectedPairing,
      preSnapshot,
      timeoutMs,
      pluginRoot,
      hostId: hostAdapter.id,
    });
  }

  function releaseManagedSidecarLifecycle() {
    if (!panelManagedSidecar || !sidecarOwner || sidecarLifecycleReleased) return;
    sidecarLifecycleReleased = true;
    const result = releaseManagedSidecarOwner(sidecarOwner);
    if (!result.lastOwner) return;
    setSidecarLifecyclePaused(sidecarLifecycleDataDir, true);
    try {
      stopManagedSidecar({
        dataDir: sidecarLifecycleDataDir,
        ...(verifiedManagedInstance ? { expectedInstance: verifiedManagedInstance } : {}),
      });
    } catch {
      // Process teardown remains best effort. A later plugin start retries cleanup.
    }
  }

  function resumeAfterConnect() {
    if (panelManagedSidecar) setSidecarLifecyclePaused(sidecarLifecycleDataDir, false);
    sidecarWatch.begin();
  }

  function ensureStandaloneLifecycleActive() {
    if (!panelManagedSidecar || sidecarLifecycleReleased || sidecarOwner) return;
    sidecarOwner = registerManagedSidecarOwner(sidecarLifecycleDataDir, { hostId: hostAdapter.id });
    if (!sidecarOwner.hadActiveOwners) {
      setSidecarLifecyclePaused(sidecarLifecycleDataDir, false);
    }
    sidecarWatch.resetBackoff();
    sidecarWatch.begin();
  }

  return {
    panelManagedSidecar,
    sidecarLifecycleDataDir,
    sidecarWatch,
    startManagedSidecar,
    prepareManagedSidecarLifecycle,
    captureThinClientBootSnapshot,
    stopOrphanedManagedSidecarOnThinClient,
    releaseManagedSidecarLifecycle,
    resumeAfterConnect,
    ensureStandaloneLifecycleActive,
  };
}
