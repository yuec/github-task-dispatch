import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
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

export function canonicalizePath(targetPath) {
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

function tokenizeCommandLine(command) {
  const text = String(command || '');
  const tokens = [];
  let current = '';
  let hasToken = false;
  let quote = null;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === null) {
      if (/\s/.test(ch)) {
        if (hasToken) {
          tokens.push(current);
          current = '';
          hasToken = false;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        hasToken = true;
      } else {
        current += ch;
        hasToken = true;
      }
      continue;
    }

    if (quote === '"' && ch === '\\') {
      let slashCount = 1;
      while (i + slashCount < text.length && text[i + slashCount] === '\\') {
        slashCount += 1;
      }
      if (i + slashCount < text.length && text[i + slashCount] === '"') {
        current += '\\'.repeat(Math.floor(slashCount / 2));
        if (slashCount % 2 === 1) {
          current += '"';
          i += slashCount;
        } else {
          i += slashCount - 1;
        }
        continue;
      }
      current += '\\'.repeat(slashCount);
      i += slashCount - 1;
      continue;
    }

    if (ch === quote) {
      quote = null;
    } else {
      current += ch;
    }
  }

  if (quote !== null) return null;
  if (hasToken) tokens.push(current);
  return tokens;
}

function extractCliDataDirFromArgv(argv) {
  let found = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let value = '';
    if (arg === '--data-dir') {
      if (i + 1 >= argv.length || !argv[i + 1]) return '';
      value = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      value = arg.slice('--data-dir='.length);
      if (!value) return '';
    } else {
      continue;
    }
    if (found && canonicalizePath(found) !== canonicalizePath(value)) {
      return '';
    }
    found = value;
  }
  return found;
}

function extractCliDataDirFromCommand(command, { preserveUnquotedSpaces = false } = {}) {
  const text = String(command || '').trim();
  if (!text) return '';
  const tokens = tokenizeCommandLine(text);
  if (!tokens) return '';
  const hasQuotes = /["']/.test(text);
  if (!hasQuotes && preserveUnquotedSpaces) {
    // POSIX `ps -o command=` flattens argv with spaces and strips quotes, so include
    // trailing unquoted tokens up to the next `--` option to avoid truncating paths with spaces.
    for (let i = 0; i < tokens.length; i += 1) {
      const arg = tokens[i];
      if (arg === '--data-dir') {
        if (i + 1 >= tokens.length) return '';
        const parts = [];
        for (let j = i + 1; j < tokens.length && !tokens[j].startsWith('--'); j += 1) {
          parts.push(tokens[j]);
        }
        return parts.join(' ');
      }
      if (arg.startsWith('--data-dir=')) {
        const first = arg.slice('--data-dir='.length);
        if (!first) return '';
        const parts = [first];
        for (let j = i + 1; j < tokens.length && !tokens[j].startsWith('--'); j += 1) {
          parts.push(tokens[j]);
        }
        return parts.join(' ');
      }
    }
    return '';
  }
  return extractCliDataDirFromArgv(tokens);
}

function extractEnvValueFromPsEww(raw, key) {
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
      const cliDataDir = extractCliDataDirFromCommand(command);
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
      cliDataDir = extractCliDataDirFromCommand(command, { preserveUnquotedSpaces: true });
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
          envDataDir = extractEnvValueFromPsEww(psEnvRaw, 'GITHUB_TASK_DISPATCH_DATA_DIR');
          envPluginData = extractEnvValueFromPsEww(psEnvRaw, 'PLUGIN_DATA');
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
