import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../shared/config.mjs';
import { DispatchDb } from '../shared/db.mjs';
import { acquireManagedSidecarLock, releaseManagedSidecarLock } from '../shared/hosts/sidecar-launcher.mjs';
import { getDataDir } from '../shared/paths.mjs';
import { createControlHost } from '../sidecar/control-host.mjs';
import { createSidecarRunner } from '../sidecar/daemon.mjs';

const STANDALONE_MODE = 'standalone-control';

function parseDaemonCliArgs(argv = []) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir' && argv[i + 1]) {
      out.dataDir = argv[++i];
    } else if (arg.startsWith('--data-dir=')) {
      out.dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--config' && argv[i + 1]) {
      out.configPath = argv[++i];
    } else if (arg.startsWith('--config=')) {
      out.configPath = arg.slice('--config='.length);
    } else if (arg === '--host' && argv[i + 1]) {
      out.host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      out.host = arg.slice('--host='.length);
    } else if (arg === '--port' && argv[i + 1]) {
      out.port = Number(argv[++i]);
    } else if (arg.startsWith('--port=')) {
      out.port = Number(arg.slice('--port='.length));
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
    mode: STANDALONE_MODE,
    pid: processObj.pid,
    forceEnable: true,
    host,
    port,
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
    });

    const bootDb = effectiveGetDbFn();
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
    const onSigint = () => {
      void stop('SIGINT').finally(() => processObj.exit(0));
    };
    const onSigterm = () => {
      void stop('SIGTERM').finally(() => processObj.exit(0));
    };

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
  const cliOpts = parseDaemonCliArgs(process.argv.slice(2));
  startControlDaemon(cliOpts)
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
