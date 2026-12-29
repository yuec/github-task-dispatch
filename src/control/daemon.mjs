import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../shared/config.mjs';
import { DispatchDb } from '../shared/db.mjs';
import { acquireManagedSidecarLock, releaseManagedSidecarLock } from '../shared/hosts/sidecar-launcher.mjs';
import { getDataDir } from '../shared/paths.mjs';
import {
  createControlHost,
  parseExplicitControlHost,
  parseExplicitControlPort,
} from '../sidecar/control-host.mjs';
import { createSidecarRunner } from '../sidecar/daemon.mjs';
import { createEpochFence } from '../sidecar/epoch-fence.mjs';
import { publishDispatchQueued } from './events.mjs';

const STANDALONE_MODE = 'standalone-control';

export function parseDaemonCliArgs(argv = []) {
  const out = {};
  const readValue = (flag, inlineVal, idx) => {
    if (inlineVal !== undefined) return { val: inlineVal, nextIdx: idx };
    if (idx + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { val: argv[idx + 1], nextIdx: idx + 1 };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      const inline = arg.startsWith('--data-dir=') ? arg.slice('--data-dir='.length) : undefined;
      const { val, nextIdx } = readValue('--data-dir', inline, i);
      i = nextIdx;
      if (!String(val).trim()) throw new Error('Invalid --data-dir: path is required');
      out.dataDir = val;
    } else if (arg === '--config' || arg.startsWith('--config=')) {
      const inline = arg.startsWith('--config=') ? arg.slice('--config='.length) : undefined;
      const { val, nextIdx } = readValue('--config', inline, i);
      i = nextIdx;
      if (!String(val).trim()) throw new Error('Invalid --config: path is required');
      out.configPath = val;
    } else if (arg === '--host' || arg.startsWith('--host=')) {
      const inline = arg.startsWith('--host=') ? arg.slice('--host='.length) : undefined;
      const { val, nextIdx } = readValue('--host', inline, i);
      i = nextIdx;
      out.host = parseExplicitControlHost(val, '--host');
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const inline = arg.startsWith('--port=') ? arg.slice('--port='.length) : undefined;
      const { val, nextIdx } = readValue('--port', inline, i);
      i = nextIdx;
      out.port = parseExplicitControlPort(val, '--port');
    } else {
      throw new Error(`Unknown argument for control daemon: ${arg}`);
    }
  }
  return out;
}

/**
 * Start the standalone lightweight Control Daemon sharing the `sidecar.lock`
 * mutex (`mode: 'standalone-control'`) so host-managed Sidecar and standalone
 * Control Daemon never run concurrently against the same `dataDir`.
 */
export async function startControlDaemon({
  dataDir = '',
  configPath = '',
  secretsPath = '',
  env = process.env,
  acquireLockFn = null,
  releaseLockFn = releaseManagedSidecarLock,
  createRunnerFn = createSidecarRunner,
  getDbFn = null,
  closeDbFn = null,
  loadConfigFn = null,
  processObj = process,
  host = undefined,
  port = undefined,
  unrefTimers = false,
} = {}) {
  const validatedHost = parseExplicitControlHost(host, 'host');
  const validatedPort = parseExplicitControlPort(port, 'port');
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : getDataDir({ env });
  fs.mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
  const resolvedConfigPath = configPath ? path.resolve(configPath) : path.join(resolvedDataDir, 'config.json');
  const resolvedSecretsPath = secretsPath ? path.resolve(secretsPath) : path.join(resolvedDataDir, 'channel-secrets.json');
  const lockPath = path.join(resolvedDataDir, 'sidecar.lock');

  const daemonLock =
    typeof acquireLockFn === 'function'
      ? acquireLockFn(lockPath)
      : acquireManagedSidecarLock(lockPath, {
          pid: processObj.pid,
          dataDir: resolvedDataDir,
          mode: STANDALONE_MODE,
        });

  if (!daemonLock?.acquired) {
    return {
      started: false,
      reason: 'lock_not_acquired',
      code: 'CONTROL_ALREADY_RUNNING',
      ...(daemonLock?.holder?.pid !== undefined ? { pid: daemonLock.holder.pid } : {}),
      ...(daemonLock?.holder?.mode !== undefined ? { mode: daemonLock.holder.mode } : {}),
    };
  }

  let ownedDb = null;
  const effectiveGetDbFn =
    typeof getDbFn === 'function'
      ? getDbFn
      : () => {
          if (!ownedDb) {
            ownedDb = new DispatchDb(path.join(resolvedDataDir, 'dispatch.db'));
          }
          return ownedDb;
        };

  const effectiveCloseDbFn = () => {
    if (typeof closeDbFn === 'function') {
      closeDbFn();
    } else if (ownedDb) {
      ownedDb.close();
      ownedDb = null;
    }
  };

  const effectiveLoadConfigFn =
    typeof loadConfigFn === 'function' ? loadConfigFn : () => loadConfig(resolvedConfigPath);

  const controlHost = createControlHost({
    getDbFn: effectiveGetDbFn,
    getDataDirFn: () => resolvedDataDir,
    loadConfigFn: effectiveLoadConfigFn,
    configPath: resolvedConfigPath,
    mode: STANDALONE_MODE,
    pid: processObj.pid,
    forceEnable: true,
    host: validatedHost,
    port: validatedPort,
  });

  try {
    const hostRes = await controlHost.start();
    const runner = createRunnerFn({
      loadConfigFn: effectiveLoadConfigFn,
      getDbFn: effectiveGetDbFn,
      closeDbFn: () => {},
      configPath: resolvedConfigPath,
      secretsPath: resolvedSecretsPath,
      unrefTimers,
      controlHost,
    });

    const daemonFence = createEpochFence({
      getDbFn: effectiveGetDbFn,
      onEnterFence: () => runner.reconcileNow?.(),
    });
    controlHost.setOnFenceChanged?.(() => {
      daemonFence.isFenced();
    });

    const bootDb = effectiveGetDbFn();
    if (typeof bootDb?.setDispatchQueuedListener === 'function') {
      bootDb.setDispatchQueuedListener((evt) => {
        if (daemonFence.isFenced()) return;
        const centerNodeId = bootDb.getClusterState?.()?.centerNodeId || '';
        publishDispatchQueued({ publish: (e) => controlHost.publishEvent?.(e) }, evt, centerNodeId);
      });
    }
    if (typeof bootDb?.setKv === 'function') {
      bootDb.setKv(
        'sidecar_heartbeat',
        {
          pid: processObj.pid,
          running: true,
          status: 'starting',
          mode: STANDALONE_MODE,
          lastTickAt: 0,
          lastError: '',
          updatedAt: Date.now(),
        },
        Date.now()
      );
    }

    let stopPromise = null;
    const handleSignal = (signal) => {
      stop(signal)
        .then(() => {
          processObj.exit(0);
        })
        .catch((err) => {
          console.error(`[control-daemon] shutdown on ${signal} failed:`, err?.message || err);
          processObj.exit(1);
        });
    };
    const onSigint = () => handleSignal('SIGINT');
    const onSigterm = () => handleSignal('SIGTERM');

    async function stop(signal = 'SIGTERM') {
      if (stopPromise) {
        return stopPromise;
      }
      stopPromise = (async () => {
        processObj.off?.('SIGINT', onSigint);
        processObj.off?.('SIGTERM', onSigterm);
        try {
          await controlHost.stop();
        } finally {
          try {
            await runner.stop({
              closeDb: false,
              writeStoppedHeartbeat: true,
              stoppedReason: signal,
            });
          } finally {
            try {
              effectiveGetDbFn()?.setDispatchQueuedListener?.(null);
            } catch (cleanupErr) {
              console.error('[control-daemon] failed clearing dispatchQueuedListener on stop:', cleanupErr?.message || cleanupErr);
            }
            effectiveCloseDbFn();
            releaseLockFn(daemonLock);
          }
        }
      })();
      return stopPromise;
    }

    processObj.on?.('SIGINT', onSigint);
    processObj.on?.('SIGTERM', onSigterm);

    runner.start();
    return {
      started: true,
      mode: STANDALONE_MODE,
      runtime: hostRes.runtime,
      server: hostRes.server,
      controlHost,
      runner,
      daemonLock,
      stop,
    };
  } catch (err) {
    try {
      effectiveGetDbFn()?.setDispatchQueuedListener?.(null);
    } catch (cleanupErr) {
      console.error('[control-daemon] failed clearing dispatchQueuedListener on error:', cleanupErr?.message || cleanupErr);
    }
    await controlHost.stop().catch((stopErr) => {
      console.error('[control-daemon] cleanup controlHost failed:', stopErr?.message || stopErr);
    });
    effectiveCloseDbFn();
    releaseLockFn(daemonLock);
    throw err;
  }
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  Promise.resolve()
    .then(() => parseDaemonCliArgs(process.argv.slice(2)))
    .then((cliOpts) => startControlDaemon(cliOpts))
    .then((res) => {
      if (!res.started) {
        process.stderr.write(
          `${JSON.stringify({
            ok: false,
            code: res.code || 'CONTROL_ALREADY_RUNNING',
            pid: res.pid ?? null,
            mode: res.mode || '',
            error: `${res.code || 'CONTROL_ALREADY_RUNNING'} (pid=${res.pid ?? 'unknown'}, mode=${res.mode || 'unknown'})`,
          })}\n`
        );
        process.exit(1);
      }
    })
    .catch((err) => {
      process.stderr.write(`${JSON.stringify({ ok: false, error: String(err?.message || err) })}\n`);
      process.exit(1);
    });
}
