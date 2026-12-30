import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigAtDataDir, shouldBlockSidecarStart } from '../../sidecar/thin-client-guard.mjs';
import {
  ensureManagedSidecarRunning,
  getHostAdapter,
  isProcessAlive,
  readSidecarLockMetadata,
  setSidecarPaused,
  sidecarLifecyclePaused,
  sidecarPaused,
  stopManagedSidecar,
} from './index.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DAEMON_SCRIPT = path.resolve(__dirname, '../../sidecar/daemon.mjs');
const VALID_COMMANDS = new Set(['start', 'stop', 'status']);

/**
 * Expand `~` and `~/...` against `homeDir`, otherwise resolve relative to cwd.
 */
export function expandHomePath(rawPath, homeDir = os.homedir()) {
  const raw = String(rawPath || '').trim();
  if (!raw) return '';
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/') || raw.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, raw.slice(2));
  }
  return path.resolve(raw);
}

/**
 * Resolve a host adapter and verify it uses a `managed-child` sidecar.
 */
export function resolveManagedSidecarAdapter(hostId, { registry = null } = {}) {
  const cleanId = String(hostId || '').trim().toLowerCase();
  const adapter = registry ? registry.get(cleanId) : getHostAdapter(cleanId);
  if (!adapter) {
    throw new Error(`Unknown host adapter "${hostId}"`);
  }
  if (adapter.capabilities?.sidecarHost !== 'managed-child') {
    throw new Error(
      `Host adapter "${adapter.id}" uses "${adapter.capabilities?.sidecarHost}" and cannot be controlled by sidecar-ctl`
    );
  }
  return adapter;
}

/**
 * Resolve the effective sidecar data directory from `--data-dir`,
 * `GITHUB_TASK_DISPATCH_DATA_DIR`, or the host adapter's default path.
 */
export function resolveSidecarDataDir(
  adapter,
  { dataDir = '', env = process.env, homeDir = os.homedir() } = {}
) {
  const explicitDataDir = String(dataDir || '').trim();
  if (explicitDataDir) {
    return expandHomePath(explicitDataDir, homeDir);
  }
  const envDataDir = String(env?.GITHUB_TASK_DISPATCH_DATA_DIR || '').trim();
  if (envDataDir) {
    return expandHomePath(envDataDir, homeDir);
  }
  return path.resolve(adapter.resolveDataDir({ homeDir }));
}

/**
 * Parse `<start|stop|status> [--data-dir <dir>]` CLI arguments and resolve `dataDir`.
 */
export function parseSidecarCtlArgs(
  argv,
  { hostId, env = process.env, homeDir = os.homedir(), registry = null } = {}
) {
  const adapter = resolveManagedSidecarAdapter(hostId, { registry });
  let command = '';
  let dataDir = '';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --data-dir');
      }
      dataDir = next;
      i++;
    } else if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length);
      if (!val) {
        throw new Error('Missing value for --data-dir=');
      }
      dataDir = val;
    } else if (!arg.startsWith('-') && !command) {
      command = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!VALID_COMMANDS.has(command)) {
    throw new Error('Usage: sidecar-ctl.mjs <start|stop|status> [--data-dir <dir>]');
  }

  const resolvedDataDir = resolveSidecarDataDir(adapter, { dataDir, env, homeDir });

  return { command, dataDir: resolvedDataDir, hostId: adapter.id };
}

/**
 * Execute a `start`, `stop`, or `status` command for a `managed-child` host sidecar.
 */
export async function runSidecarCtl({
  hostId,
  command,
  dataDir = '',
  daemonScript = DEFAULT_DAEMON_SCRIPT,
  env = process.env,
  homeDir = os.homedir(),
  registry = null,
  ensureRunningFn = ensureManagedSidecarRunning,
  stopSidecarFn = stopManagedSidecar,
  isPidAliveFn = isProcessAlive,
  readLockMetadataFn = readSidecarLockMetadata,
  setPausedFn = setSidecarPaused,
  isPausedFn = sidecarPaused,
  isLifecyclePausedFn = sidecarLifecyclePaused,
  loadConfigFn = loadConfigAtDataDir,
} = {}) {
  const adapter = resolveManagedSidecarAdapter(hostId, { registry });
  const resolvedDataDir = resolveSidecarDataDir(adapter, { dataDir, env, homeDir });
  const lockPath = path.join(resolvedDataDir, 'sidecar.lock');

  if (command === 'start') {
    const cfg = loadConfigFn(resolvedDataDir);
    if (shouldBlockSidecarStart(cfg)) {
      return {
        ok: false,
        action: 'start',
        started: false,
        reason: 'thin_client_mode',
        code: 'THIN_CLIENT_MODE',
        dataDir: resolvedDataDir,
      };
    }
    setPausedFn(resolvedDataDir, false);
    const res = await ensureRunningFn({
      dataDir: resolvedDataDir,
      hostId: adapter.id,
      daemonScript,
      env,
    });
    return { ok: true, action: 'start', ...res };
  }

  if (command === 'stop') {
    setPausedFn(resolvedDataDir, true);
    const res = stopSidecarFn({ dataDir: resolvedDataDir });
    return { ok: true, action: 'stop', ...res };
  }

  if (command === 'status') {
    const meta = readLockMetadataFn(lockPath);
    const running = Boolean(meta?.pid && isPidAliveFn(meta.pid));
    const paused = Boolean(isPausedFn(resolvedDataDir));
    const lifecyclePaused = Boolean(isLifecyclePausedFn(resolvedDataDir));
    return {
      ok: true,
      action: 'status',
      running,
      paused,
      lifecyclePaused,
      pid: running ? meta.pid : null,
      startedAt: running ? meta.startedAt || null : null,
      dataDir: resolvedDataDir,
      lockPath,
    };
  }

  throw new Error('Usage: sidecar-ctl.mjs <start|stop|status> [--data-dir <dir>]');
}

/**
 * Shared CLI entrypoint used by `adapters/<hostId>/sidecar-ctl.mjs` thin proxies.
 */
export async function runSidecarCtlCli({
  hostId,
  daemonScript = DEFAULT_DAEMON_SCRIPT,
  argv = process.argv.slice(2),
  env = process.env,
  homeDir = os.homedir(),
  registry = null,
  stdout = console.log,
  processObj = process,
} = {}) {
  const parsed = parseSidecarCtlArgs(argv, { hostId, env, homeDir, registry });
  const result = await runSidecarCtl({
    hostId: parsed.hostId,
    command: parsed.command,
    dataDir: parsed.dataDir,
    daemonScript,
    env,
    homeDir,
    registry,
  });
  stdout(JSON.stringify(result));
  if (result?.ok === false && processObj) {
    processObj.exitCode = 1;
  }
  return result;
}
