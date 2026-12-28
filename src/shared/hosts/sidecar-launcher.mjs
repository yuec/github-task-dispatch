import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_SIDECAR_DAEMON_SCRIPT = path.resolve(__dirname, '../../sidecar/daemon.mjs');
const DEFAULT_CONTROL_DAEMON_SCRIPT = path.resolve(__dirname, '../../control/daemon.mjs');
const SIDECAR_SCRIPT_RE =
  /(?:^|[\s"'\\/])src[\\/]sidecar[\\/]daemon\.mjs(?:$|[\s"'])|(?:^|[\s"'\\/])src[\\/]control[\\/]daemon\.mjs(?:$|[\s"'])/;
const SIDECAR_OPEN_FILE_NAMES = new Set([
  'dispatch.db',
  'dispatch.db-wal',
  'dispatch.db-shm',
  'sidecar.lock',
]);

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

function canonicalizePath(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  try {
    return fs.realpathSync(resolved);
  } catch {
    const tail = [];
    let cursor = resolved;
    while (cursor && cursor !== path.dirname(cursor)) {
      tail.unshift(path.basename(cursor));
      cursor = path.dirname(cursor);
      try {
        return path.join(fs.realpathSync(cursor), ...tail);
      } catch {
        tail[0] = tail[0];
      }
    }
    return resolved;
  }
}

function parseWindowsCreationDateMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const text = String(raw || '').trim();
  if (!text) return NaN;
  const msMatch = text.match(/\/Date\((\d+)(?:[+-]\d+)?\)\//);
  return msMatch ? Number(msMatch[1]) : Date.parse(text);
}

function runPosixCommand(execFileSyncFn, bins, args) {
  let lastErr = null;
  for (const bin of bins) {
    try {
      return execFileSyncFn(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (err) {
      lastErr = err;
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  if (lastErr) throw lastErr;
  return '';
}

function extractCliDataDirFromArgv(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir' && i + 1 < argv.length && argv[i + 1]) return argv[i + 1];
    if (arg.startsWith('--data-dir=')) return arg.slice('--data-dir='.length);
  }
  return '';
}

function matchBoundedToken(haystack, prefix, candidates, boundaryRe) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const needle = `${prefix}${candidate}`;
    let idx = haystack.indexOf(needle);
    while (idx >= 0) {
      const beforeOk = idx === 0 || boundaryRe.test(haystack[idx - 1]);
      const end = idx + needle.length;
      const afterOk = end === haystack.length || boundaryRe.test(haystack[end]);
      if (beforeOk && afterOk) return candidate;
      idx = haystack.indexOf(needle, idx + 1);
    }
  }
  return '';
}

function extractCliDataDirFromCommand(command, targetCandidates = []) {
  for (const prefix of ['--data-dir ', '--data-dir "', '--data-dir=', '--data-dir="']) {
    const matched = matchBoundedToken(command, prefix, targetCandidates, /[\s"']/);
    if (matched) return matched;
  }
  const m =
    command.match(/(?:^|\s)--data-dir(?:\s+|=)"([^"]+)"/) ||
    command.match(/(?:^|\s)--data-dir(?:\s+|=)'([^']+)'/) ||
    command.match(/(?:^|\s)--data-dir(?:\s+|=)(\S+)/);
  return m ? m[1] : '';
}

function extractEnvValueFromPsEww(raw, key, targetCandidates = []) {
  const matched = matchBoundedToken(raw, `${key}=`, targetCandidates, /\s/);
  if (matched) return matched;
  const m = raw.match(new RegExp(`(?:^|\\s)${key}=([^\\r\\n]*?)(?=\\s+[A-Za-z_][A-Za-z0-9_]*=|$)`));
  return m ? m[1].trim() : '';
}

function isExpectedSidecarCommand(command) {
  if (!command) return false;
  if (SIDECAR_SCRIPT_RE.test(command)) return true;
  return (
    command.includes(canonicalizePath(DEFAULT_SIDECAR_DAEMON_SCRIPT)) ||
    command.includes(canonicalizePath(DEFAULT_CONTROL_DAEMON_SCRIPT))
  );
}

/**
 * Inspect a live OS process and verify both script identity and dataDir ownership
 * before sending any termination signal.
 */
export function inspectManagedSidecarProcess(
  pid,
  {
    dataDir,
    execFileSyncFn = execFileSync,
    readFileSyncFn = fs.readFileSync,
    readdirSyncFn = fs.readdirSync,
    readlinkSyncFn = fs.readlinkSync,
    platform = process.platform,
  } = {}
) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) {
    return { verified: false, reason: 'invalid_pid' };
  }
  const resolvedTarget = path.resolve(String(dataDir || ''));
  const canonicalTarget = canonicalizePath(resolvedTarget);
  const targetCandidates = [...new Set([resolvedTarget, canonicalTarget])];

  if (platform === 'win32') {
    try {
      const psCmd = `Get-CimInstance Win32_Process -Filter "ProcessId=${numericPid}" | Select-Object ParentProcessId,CommandLine,CreationDate | ConvertTo-Json -Compress`;
      const raw = execFileSyncFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psCmd],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
      if (!raw) return { verified: false, reason: 'unverified_process_identity' };
      const info = JSON.parse(raw);
      const command = String(info?.CommandLine || '').trim();
      const startedAtMs = parseWindowsCreationDateMs(info?.CreationDate);
      if (!isExpectedSidecarCommand(command)) return { verified: false, reason: 'not_sidecar_process', command };
      if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) {
        return { verified: false, reason: 'unverified_process_start', command };
      }
      const cliDataDir = extractCliDataDirFromCommand(command, targetCandidates);
      if (!cliDataDir) return { verified: false, reason: 'unverified_process_ownership', command, startedAtMs };
      if (canonicalizePath(cliDataDir) !== canonicalTarget) {
        return { verified: false, reason: 'data_dir_mismatch', command, startedAtMs };
      }
      return { verified: true, command, startedAtMs, dataDir: canonicalTarget };
    } catch {
      return { verified: false, reason: 'unverified_process_identity' };
    }
  }

  let command = '';
  let cliDataDir = '';
  let envDataDir = '';
  let envPluginData = '';
  const openFileDirs = new Set();

  if (platform === 'linux' && execFileSyncFn === execFileSync) {
    try {
      const argv = readFileSyncFn(`/proc/${numericPid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      command = argv.join(' ').trim();
      cliDataDir = extractCliDataDirFromArgv(argv);
    } catch {
      command = '';
    }
    try {
      for (const entry of readFileSyncFn(`/proc/${numericPid}/environ`, 'utf8').split('\0')) {
        if (entry.startsWith('GITHUB_TASK_DISPATCH_DATA_DIR=')) envDataDir = entry.slice(30).trim();
        else if (entry.startsWith('PLUGIN_DATA=')) envPluginData = entry.slice(12).trim();
      }
    } catch {
      envDataDir = '';
    }
    try {
      for (const fdName of readdirSyncFn(`/proc/${numericPid}/fd`)) {
        try {
          const target = readlinkSyncFn(`/proc/${numericPid}/fd/${fdName}`);
          if (SIDECAR_OPEN_FILE_NAMES.has(path.basename(target))) {
            openFileDirs.add(canonicalizePath(path.dirname(target)));
          }
        } catch {
          continue;
        }
      }
    } catch {
      openFileDirs.clear();
    }
  }

  try {
    if (!command) {
      command = runPosixCommand(execFileSyncFn, ['ps', '/bin/ps'], ['-p', String(numericPid), '-o', 'command=']).trim();
      cliDataDir = extractCliDataDirFromCommand(command, targetCandidates);
    }
    if (!isExpectedSidecarCommand(command)) return { verified: false, reason: 'not_sidecar_process', command };
    const startedAtMs = Date.parse(
      runPosixCommand(execFileSyncFn, ['ps', '/bin/ps'], ['-p', String(numericPid), '-o', 'lstart=']).trim()
    );
    if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) {
      return { verified: false, reason: 'unverified_process_start', command };
    }

    if (!envDataDir && !envPluginData) {
      try {
        const psEnvRaw = runPosixCommand(execFileSyncFn, ['ps', '/bin/ps'], ['eww', '-p', String(numericPid), '-o', 'command=']).trim();
        if (psEnvRaw) {
          envDataDir = extractEnvValueFromPsEww(psEnvRaw, 'GITHUB_TASK_DISPATCH_DATA_DIR', targetCandidates);
          envPluginData = extractEnvValueFromPsEww(psEnvRaw, 'PLUGIN_DATA', targetCandidates);
        }
      } catch {
        envDataDir = '';
      }
    }

    if (openFileDirs.size === 0) {
      try {
        const lsofOut = runPosixCommand(execFileSyncFn, ['lsof', '/usr/sbin/lsof', '/usr/bin/lsof'], ['-Fn', '-p', String(numericPid)]);
        for (const line of lsofOut.split(/\r?\n/)) {
          if (!line.startsWith('n')) continue;
          const filePath = line.slice(1).trim();
          if (filePath && SIDECAR_OPEN_FILE_NAMES.has(path.basename(filePath))) {
            openFileDirs.add(canonicalizePath(path.dirname(filePath)));
          }
        }
      } catch {
        openFileDirs.clear();
      }
    }

    let matchedOwnership = false;
    for (const candidate of [cliDataDir, envDataDir || envPluginData]) {
      if (!candidate) continue;
      if (canonicalizePath(candidate) !== canonicalTarget) {
        return { verified: false, reason: 'data_dir_mismatch', command, startedAtMs };
      }
      matchedOwnership = true;
    }
    for (const openDir of openFileDirs) {
      if (openDir !== canonicalTarget) {
        return { verified: false, reason: 'data_dir_mismatch', command, startedAtMs };
      }
      matchedOwnership = true;
    }
    if (!matchedOwnership) {
      return { verified: false, reason: 'unverified_process_ownership', command, startedAtMs };
    }
    return { verified: true, command, startedAtMs, dataDir: canonicalTarget };
  } catch {
    return { verified: false, reason: 'unverified_process_identity' };
  }
}

/**
 * Safely stop a managed-child sidecar using PID + startedAt + OS ownership verification.
 */
export function stopManagedSidecar({
  dataDir,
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
  if (expectedInstance?.dataDir && canonicalizePath(expectedInstance.dataDir) !== canonicalDataDir) {
    return { stopped: false, reason: 'data_dir_mismatch', dataDir: resolvedDataDir };
  }

  const lockPath = path.join(resolvedDataDir, 'sidecar.lock');
  const holder = readSidecarLockMetadata(lockPath);
  if (!holder?.pid) return { stopped: false, reason: 'no_lock', dataDir: resolvedDataDir };
  const pid = Number(holder.pid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return { stopped: false, reason: 'invalid_pid', dataDir: resolvedDataDir };
  }
  if (typeof holder.dataDir !== 'string' || !holder.dataDir.trim()) {
    return { stopped: false, reason: 'missing_lock_data_dir', pid, dataDir: resolvedDataDir };
  }
  if (canonicalizePath(holder.dataDir) !== canonicalDataDir) {
    return { stopped: false, reason: 'data_dir_mismatch', pid, dataDir: resolvedDataDir };
  }
  const holderStartedAt = Number(holder.startedAt);
  if (!Number.isFinite(holderStartedAt) || holderStartedAt <= 0) {
    return { stopped: false, reason: 'missing_started_at', pid, dataDir: resolvedDataDir };
  }
  if (expectedStartedAt !== undefined && expectedStartedAt !== null && holderStartedAt !== Number(expectedStartedAt)) {
    return { stopped: false, reason: 'started_at_mismatch', pid, dataDir: resolvedDataDir };
  }
  if (
    expectedInstance &&
    Number(expectedInstance.pid) === pid &&
    expectedInstance.startedAt !== undefined &&
    expectedInstance.startedAt !== null &&
    holderStartedAt !== Number(expectedInstance.startedAt)
  ) {
    return { stopped: false, reason: 'started_at_mismatch', pid, dataDir: resolvedDataDir };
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
  return { stopped: true, pid, startedAt: holderStartedAt, signal, dataDir: resolvedDataDir };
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
    const holder = readSidecarLockMetadata(lockPath);
    const holderPid = Number(holder?.pid);
    if (Number.isInteger(holderPid) && holderPid > 0) trackedPid = holderPid;
    const activePid = Number.isInteger(holderPid) && holderPid > 0 ? holderPid : trackedPid;
    if (!activePid || !isPidAliveFn(activePid)) return true;
    if (Date.now() >= deadline) return false;
    await sleepFn(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}
