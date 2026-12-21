#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deepseekHarnessAdapter } from '../../src/shared/hosts/adapters/deepseek-harness-adapter.mjs';
import {
  ensureManagedSidecarRunning,
  isProcessAlive,
  readSidecarLockMetadata,
  setSidecarPaused,
  stopManagedSidecar,
} from '../../src/shared/hosts/sidecar-launcher.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DAEMON_SCRIPT = path.resolve(__dirname, '../../src/sidecar/daemon.mjs');

function expandHomePath(rawPath) {
  const raw = String(rawPath || '').trim();
  if (!raw) return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

function parseArgs(argv) {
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

  if (!['start', 'stop', 'status'].includes(command)) {
    throw new Error('Usage: sidecar-ctl.mjs <start|stop|status> [--data-dir <dir>]');
  }

  const envDataDir = String(process.env.GITHUB_TASK_DISPATCH_DATA_DIR || '').trim();
  const resolvedDataDir = dataDir
    ? expandHomePath(dataDir)
    : envDataDir
      ? expandHomePath(envDataDir)
      : path.resolve(deepseekHarnessAdapter.resolveDataDir({ homeDir: os.homedir() }));

  return { command, dataDir: resolvedDataDir };
}

async function main() {
  const { command, dataDir } = parseArgs(process.argv.slice(2));
  const lockPath = path.join(dataDir, 'sidecar.lock');

  if (command === 'start') {
    setSidecarPaused(dataDir, false);
    const res = await ensureManagedSidecarRunning({
      dataDir,
      hostId: 'deepseek-harness',
      daemonScript: DAEMON_SCRIPT,
      env: process.env,
    });
    console.log(JSON.stringify({ ok: true, action: 'start', ...res }));
    return;
  }

  if (command === 'stop') {
    setSidecarPaused(dataDir, true);
    const res = stopManagedSidecar({ dataDir });
    console.log(JSON.stringify({ ok: true, action: 'stop', ...res }));
    return;
  }

  const meta = readSidecarLockMetadata(lockPath);
  const running = Boolean(meta?.pid && isProcessAlive(meta.pid));
  console.log(
    JSON.stringify({
      ok: true,
      action: 'status',
      running,
      pid: running ? meta.pid : null,
      startedAt: running ? meta.startedAt || null : null,
      dataDir,
      lockPath,
    })
  );
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
