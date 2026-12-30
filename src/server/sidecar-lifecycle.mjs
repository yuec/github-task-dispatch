import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
import {
  capturePreThinClientSidecarSnapshot,
  stopPreThinClientSidecarSafely,
} from './thin-client-sidecar-stop.mjs';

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
    return capturePreThinClientSidecarSnapshot(sidecarLifecycleDataDir);
  }

  async function stopOrphanedManagedSidecarOnThinClient({
    expectedPairing = null,
    preSnapshot = null,
    timeoutMs = undefined,
  } = {}) {
    if (!panelManagedSidecar) return { attempted: false, stopped: false, reason: 'unsupported_host' };
    try {
      return await stopPreThinClientSidecarSafely({
        dataDir: sidecarLifecycleDataDir,
        expectedPairing,
        preSnapshot,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
    } catch (err) {
      console.error(
        `[${hostAdapter.id}-sidecar] failed stopping orphaned Sidecar in Thin Client mode:`,
        err?.message || err
      );
      return { attempted: true, stopped: false, reason: String(err?.code || 'stop_failed') };
    }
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
