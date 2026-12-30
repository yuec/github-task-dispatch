import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveExecutedSidecarEntry,
  resolvePosixProcessCwd,
} from '../../src/shared/hosts/sidecar-process-inspect.mjs';
import { buildIsolatedEnv } from './env-isolation.mjs';

export const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
export const MCP_SERVER_PATH = path.join(WORKTREE_ROOT, 'src/server/mcp-server.mjs');
export const DAEMON_SCRIPT_PATH = path.join(WORKTREE_ROOT, 'src/sidecar/daemon.mjs');

const cleanupStacks = new WeakMap();
const ownedSidecarRegistry = new Map();

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function parseWindowsCreationDateMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const text = String(raw || '').trim();
  if (!text) return NaN;
  // PowerShell JSON serialization can emit "/Date(1798428792000)/" or ISO-8601 strings
  const msMatch = text.match(/\/Date\((\d+)(?:[+-]\d+)?\)\//);
  if (msMatch) return Number(msMatch[1]);
  return Date.parse(text);
}

export function inspectSidecarProcess(
  pid,
  {
    daemonScriptPath = DAEMON_SCRIPT_PATH,
    execFileSyncFn = execFileSync,
    platform = process.platform,
    processCwd = '',
  } = {}
) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { verified: false, reason: 'invalid_pid' };
  }
  const expectedScript = path.resolve(daemonScriptPath);

  if (platform === 'win32') {
    try {
      const psCmd = `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object ParentProcessId,CommandLine,CreationDate | ConvertTo-Json -Compress`;
      const raw = execFileSyncFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psCmd],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
      if (!raw) return { verified: false, reason: 'unverified_process_identity' };
      const info = JSON.parse(raw);
      const command = String(info?.CommandLine || '');
      const startedAtMs = parseWindowsCreationDateMs(info?.CreationDate);
      const ppid = Number(info?.ParentProcessId || 0);
      const entryCheck = resolveExecutedSidecarEntry({
        command,
        platform,
        expectedScripts: [expectedScript],
        processCwd,
      });
      if (!entryCheck.verified) {
        return { verified: false, reason: entryCheck.reason || 'not_sidecar_process', command };
      }
      if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) {
        return { verified: false, reason: 'unverified_process_start', command };
      }
      return { verified: true, ppid: Number.isInteger(ppid) ? ppid : 0, startedAtMs, command };
    } catch {
      return { verified: false, reason: 'unverified_process_identity' };
    }
  }

  try {
    const command = execFileSyncFn('ps', ['-ww', '-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const entryCheck = resolveExecutedSidecarEntry({
      command,
      platform,
      expectedScripts: [expectedScript],
      processCwd,
      resolveProcessCwd: () => resolvePosixProcessCwd(pid, { platform, execFileSyncFn }),
    });
    if (!entryCheck.verified) {
      return { verified: false, reason: entryCheck.reason || 'not_sidecar_process', command };
    }
    const lstartRaw = execFileSyncFn('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const startedAtMs = Date.parse(lstartRaw);
    if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) {
      return { verified: false, reason: 'unverified_process_start', command };
    }
    const ppidRaw = execFileSyncFn('ps', ['-p', String(pid), '-o', 'ppid='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const ppid = Number(ppidRaw);
    return {
      verified: true,
      ppid: Number.isInteger(ppid) ? ppid : 0,
      startedAtMs,
      command,
    };
  } catch {
    return { verified: false, reason: 'unverified_process_identity' };
  }
}

export function onCleanup(t, fn) {
  let stack = cleanupStacks.get(t);
  if (!stack) {
    stack = [];
    cleanupStacks.set(t, stack);
    // Node's t.after runs in FIFO registration order; drain a per-test stack in LIFO
    // order so MCP clients and Sidecar locks stop before temporary directories are removed.
    t.after(async () => {
      while (stack.length > 0) {
        const cb = stack.pop();
        await cb();
      }
    });
  }
  stack.push(fn);
}

export function registerOwnedSidecar(
  t,
  { dataDir, pid = null, createdAtMs = Date.now(), daemonScriptPath = DAEMON_SCRIPT_PATH }
) {
  const resolvedDataDir = path.resolve(dataDir);
  let entry = ownedSidecarRegistry.get(resolvedDataDir);
  if (!entry) {
    entry = {
      dataDir: resolvedDataDir,
      createdAtMs,
      daemonScriptPath,
      spawnedPids: new Set(),
      verifiedPids: new Set(),
      verifiedInstances: new Map(),
      blockedPids: new Set(),
      mcpAliveCheck: null,
      mcpPid: null,
      activeClientToken: null,
    };
    ownedSidecarRegistry.set(resolvedDataDir, entry);
    if (t) {
      onCleanup(t, async () => {
        try {
          await stopSidecarFromLock(resolvedDataDir);
        } finally {
          ownedSidecarRegistry.delete(resolvedDataDir);
        }
      });
    }
  } else if (createdAtMs < entry.createdAtMs) {
    entry.createdAtMs = createdAtMs;
  }
  if (Number.isInteger(pid) && pid > 0) {
    entry.spawnedPids.add(pid);
  }
  return entry;
}

async function terminateVerifiedSidecarPid(pid, dataDir, { killFn, isPidAliveFn }) {
  try {
    killFn(pid, 'SIGTERM');
  } catch (err) {
    if (err?.code === 'ESRCH') return { stopped: false, reason: 'not_alive', pid };
    throw err;
  }

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && isPidAliveFn(pid)) {
    await new Promise((r) => setTimeout(r, 25));
  }
  if (isPidAliveFn(pid)) {
    try {
      killFn(pid, 'SIGKILL');
    } catch (err) {
      if (err?.code !== 'ESRCH') throw err;
    }
    const killDeadline = Date.now() + 1000;
    while (Date.now() < killDeadline && isPidAliveFn(pid)) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  assert.equal(isPidAliveFn(pid), false, `Managed daemon.mjs PID ${pid} for ${dataDir} must exit on cleanup`);
  return { stopped: true, pid };
}

export async function stopSidecarFromLock(
  dataDir,
  {
    killFn = (p, sig) => process.kill(p, sig),
    isPidAliveFn = isPidAlive,
    inspectProcessFn = inspectSidecarProcess,
    daemonScriptPath = DAEMON_SCRIPT_PATH,
  } = {}
) {
  if (!dataDir) return { stopped: false, reason: 'missing_data_dir' };
  const resolvedDataDir = path.resolve(dataDir);
  const owned = ownedSidecarRegistry.get(resolvedDataDir);
  const lockPath = path.join(resolvedDataDir, 'sidecar.lock');
  if (!fs.existsSync(lockPath)) {
    // daemon.mjs deletes sidecar.lock just before process.exit(0); drain any tracked child PID still exiting.
    let lastResult = { stopped: false, reason: 'no_lock' };
    if (owned) {
      const trackedPids = [...new Set([...owned.spawnedPids, ...owned.verifiedPids])];
      for (const trackedPid of trackedPids) {
        if (!isPidAliveFn(trackedPid)) continue;
        const proc = inspectProcessFn(trackedPid, {
          daemonScriptPath: owned.daemonScriptPath || daemonScriptPath,
        });
        const exitingUnverified =
          !proc?.verified &&
          (!proc?.command ||
            proc?.reason === 'unverified_process_identity' ||
            proc?.reason === 'unverified_process_start');
        if (!proc?.verified && !exitingUnverified) {
          continue;
        }
        if (proc?.verified) {
          if (!Number.isFinite(proc.startedAtMs) || proc.startedAtMs < owned.createdAtMs - 2000) {
            continue;
          }
          const verifiedRecord = owned.verifiedInstances?.get(trackedPid);
          if (verifiedRecord && Math.abs(proc.startedAtMs - verifiedRecord.startedAtMs) > 2000) {
            continue;
          }
        }
        const exitWaitDeadline = Date.now() + 2500;
        while (Date.now() < exitWaitDeadline && isPidAliveFn(trackedPid)) {
          await new Promise((r) => setTimeout(r, 25));
        }
        if (proc?.verified && isPidAliveFn(trackedPid)) {
          lastResult = await terminateVerifiedSidecarPid(trackedPid, dataDir, {
            killFn,
            isPidAliveFn,
          });
        }
      }
    }
    return lastResult;
  }

  let lockMeta = null;
  try {
    lockMeta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return { stopped: false, reason: 'invalid_json' };
  }
  if (!lockMeta || typeof lockMeta !== 'object') {
    return { stopped: false, reason: 'invalid_lock' };
  }

  const pid = Number(lockMeta.pid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return { stopped: false, reason: 'invalid_pid' };
  }
  if (typeof lockMeta.dataDir !== 'string' || !lockMeta.dataDir.trim()) {
    return { stopped: false, reason: 'missing_lock_data_dir' };
  }
  if (path.resolve(lockMeta.dataDir) !== resolvedDataDir) {
    return { stopped: false, reason: 'data_dir_mismatch' };
  }
  const startedAt = Number(lockMeta.startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) {
    return { stopped: false, reason: 'missing_started_at' };
  }

  // Strictly limit cleanup to Sidecar instances created by this test for this dataDir.
  if (!owned) {
    return { stopped: false, reason: 'not_owned_by_test', pid };
  }
  if (owned.blockedPids.has(pid)) {
    return { stopped: false, reason: 'pid_not_owned_by_client', pid };
  }
  if (owned.spawnedPids.size > 0 && !owned.spawnedPids.has(pid)) {
    return { stopped: false, reason: 'pid_not_spawned_by_test', pid };
  }
  if (startedAt < owned.createdAtMs - 2000) {
    return { stopped: false, reason: 'started_at_before_test', pid };
  }

  if (!isPidAliveFn(pid)) {
    return { stopped: false, reason: 'not_alive', pid };
  }

  const proc = inspectProcessFn(pid, {
    daemonScriptPath: owned.daemonScriptPath || daemonScriptPath,
  });
  if (!proc?.verified) {
    return { stopped: false, reason: proc?.reason || 'unverified_process_identity', pid };
  }
  if (!Number.isFinite(proc.startedAtMs) || proc.startedAtMs <= 0) {
    return { stopped: false, reason: 'unverified_process_start', pid };
  }
  if (proc.startedAtMs < owned.createdAtMs - 2000) {
    return { stopped: false, reason: 'process_started_before_test', pid };
  }
  if (proc.startedAtMs > startedAt + 2000 || startedAt - proc.startedAtMs > 15_000) {
    return { stopped: false, reason: 'process_start_mismatch', pid };
  }
  const spawnedByTest = owned.spawnedPids.has(pid);
  const verifiedRecord = owned.verifiedInstances?.get(pid) || null;
  if (
    owned.verifiedPids.has(pid) &&
    verifiedRecord &&
    Math.abs(proc.startedAtMs - verifiedRecord.startedAtMs) > 2000
  ) {
    return { stopped: false, reason: 'process_start_mismatch', pid };
  }
  const verifiedByTest = owned.verifiedPids.has(pid);
  if (owned.spawnedPids.size === 0 && owned.verifiedPids.size > 0 && !verifiedByTest) {
    return { stopped: false, reason: 'pid_not_owned_by_client', pid };
  }
  const mcpAlive = typeof owned.mcpAliveCheck === 'function' && owned.mcpAliveCheck();
  if (mcpAlive) {
    const parentPid = typeof owned.mcpPid === 'function' ? owned.mcpPid() : 0;
    if (!parentPid || proc.ppid !== parentPid) {
      return { stopped: false, reason: 'pid_not_owned_by_client', pid };
    }
    if (!spawnedByTest && !verifiedByTest) {
      owned.verifiedPids.add(pid);
      owned.verifiedInstances?.set(pid, { pid, startedAtMs: proc.startedAtMs });
    }
  } else if (!spawnedByTest && !verifiedByTest) {
    return { stopped: false, reason: 'pid_not_owned_by_client', pid };
  }

  return terminateVerifiedSidecarPid(pid, dataDir, { killFn, isPidAliveFn });
}

export function makeTmpDir(t, prefix = 'gtd-ctrl-act-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const resolvedDir = path.resolve(dir);
  onCleanup(t, async () => {
    try {
      await stopSidecarFromLock(resolvedDir);
    } finally {
      ownedSidecarRegistry.delete(resolvedDir);
      fs.rmSync(resolvedDir, { recursive: true, force: true });
    }
  });
  return dir;
}

export function startMcpStdioClient(t, { dataDir, hostId = 'antigravity', extraEnv = {} }) {
  const resolvedDataDir = path.resolve(dataDir);
  const owned = registerOwnedSidecar(null, {
    dataDir: resolvedDataDir,
    createdAtMs: Date.now(),
    daemonScriptPath: DAEMON_SCRIPT_PATH,
  });
  const clientToken = Symbol('mcpClient');
  owned.verifiedPids.clear();
  owned.verifiedInstances?.clear();
  owned.blockedPids.clear();
  owned.activeClientToken = clientToken;

  const child = spawn(process.execPath, [MCP_SERVER_PATH], {
    cwd: WORKTREE_ROOT,
    env: buildIsolatedEnv({
      GTD_HOST_ID: hostId,
      GITHUB_TASK_DISPATCH_DATA_DIR: resolvedDataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
      GTD_NO_SIDECAR_AUTOSTART: '1',
      ...extraEnv,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  owned.mcpAliveCheck = () => child.exitCode === null && child.signalCode === null;
  owned.mcpPid = () => child.pid;
  onCleanup(t, () => {
    if (ownedSidecarRegistry.get(resolvedDataDir)?.activeClientToken === clientToken) {
      ownedSidecarRegistry.delete(resolvedDataDir);
    }
  });

  let watcher = null;
  const stopWatcher = () => {
    if (watcher) {
      try {
        watcher.close();
      } catch (err) {
        assert.match(String(err?.code || err), /ENOENT|EBADF/);
      }
      watcher = null;
    }
  };
  // Record child-owned Sidecar identity while MCP is still alive so cleanup still succeeds if MCP exits early,
  // while refusing to signal any unverified lock PID once MCP is already dead.
  const captureVerifiedSidecar = () => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid || !isPidAlive(child.pid)) return;
    const lockPath = path.join(resolvedDataDir, 'sidecar.lock');
    if (!fs.existsSync(lockPath)) return;
    try {
      const lockMeta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const lockPid = Number(lockMeta?.pid);
      if (!Number.isInteger(lockPid) || lockPid <= 0 || lockPid === process.pid) return;
      if (owned.verifiedPids.has(lockPid)) return;
      if (typeof lockMeta.dataDir !== 'string' || !lockMeta.dataDir.trim()) return;
      if (path.resolve(lockMeta.dataDir) !== resolvedDataDir) return;
      const startedAt = Number(lockMeta.startedAt);
      if (!Number.isFinite(startedAt) || startedAt < owned.createdAtMs - 2000) return;
      if (!isPidAlive(lockPid)) return;
      const proc = inspectSidecarProcess(lockPid, { daemonScriptPath: DAEMON_SCRIPT_PATH });
      if (!proc.verified) return;
      // Re-check child liveness after `ps`: if MCP exited concurrently, the detached child
      // immediately reparents to PID 1 and must not be misclassified as foreign (`blockedPids`).
      if (child.exitCode !== null || child.signalCode !== null || !isPidAlive(child.pid)) return;
      if (proc.ppid === child.pid) {
        if (
          Number.isFinite(proc.startedAtMs) &&
          proc.startedAtMs >= owned.createdAtMs - 2000 &&
          proc.startedAtMs <= startedAt + 2000 &&
          startedAt - proc.startedAtMs <= 15_000
        ) {
          owned.verifiedPids.add(lockPid);
          owned.verifiedInstances?.set(lockPid, { pid: lockPid, startedAtMs: proc.startedAtMs });
        }
      } else if (proc.ppid && proc.ppid !== child.pid) {
        owned.blockedPids.add(lockPid);
      }
    } catch (err) {
      assert.ok(
        err instanceof SyntaxError || err?.code === 'ENOENT',
        `Unexpected sidecar.lock read error: ${err?.message || err}`
      );
    }
  };
  const ensureWatcher = () => {
    if (watcher || child.exitCode !== null || child.signalCode !== null) return;
    if (!fs.existsSync(resolvedDataDir)) return;
    try {
      watcher = fs.watch(resolvedDataDir, (_event, filename) => {
        if (!filename || filename === 'sidecar.lock') captureVerifiedSidecar();
      });
      watcher.on('error', () => stopWatcher());
      watcher.unref?.();
    } catch {
      watcher = null;
    }
  };
  ensureWatcher();
  child.once('exit', stopWatcher);

  let stdoutBuf = '';
  const pending = new Map();
  let nextId = 1;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        ensureWatcher();
        captureVerifiedSidecar();
        entry.resolve(msg);
      }
    }
  });

  let closePromise = null;
  const close = () => {
    if (!closePromise) {
      closePromise = (async () => {
        // Capture child-to-daemon parentship before terminating MCP (detached daemon reparents to PID 1 on MCP exit).
        if (isPidAlive(child.pid)) captureVerifiedSidecar();
        await new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch (err) { assert.match(String(err?.code || err), /ESRCH|EPERM/); }
            resolve();
          }, 1500);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
          try { child.stdin.end(); child.kill('SIGTERM'); } catch { resolve(); }
        });
        stopWatcher();
        await stopSidecarFromLock(resolvedDataDir);
      })();
    }
    return closePromise;
  };
  onCleanup(t, close);

  const rpc = (method, params = {}, timeoutMs = 15_000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout: ${method}`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  return {
    pid: child.pid,
    rpc,
    close,
    async init() {
      const res = await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'control-actions-test', version: '1.0.0' },
      });
      assert.ok(res.result, 'Expected initialize result');
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      return res;
    },
  };
}
