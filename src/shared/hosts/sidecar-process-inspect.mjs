import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_SIDECAR_DAEMON_SCRIPT = path.resolve(__dirname, '../../sidecar/daemon.mjs');
const DEFAULT_CONTROL_DAEMON_SCRIPT = path.resolve(__dirname, '../../control/daemon.mjs');
const CANONICAL_SIDECAR_DAEMON_SCRIPT = canonicalizePath(DEFAULT_SIDECAR_DAEMON_SCRIPT);
const CANONICAL_CONTROL_DAEMON_SCRIPT = canonicalizePath(DEFAULT_CONTROL_DAEMON_SCRIPT);
const DEFAULT_EXPECTED_SCRIPTS = Object.freeze([
  CANONICAL_SIDECAR_DAEMON_SCRIPT,
  CANONICAL_CONTROL_DAEMON_SCRIPT,
]);
const SCRIPT_EXTENSION_RE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx|py|sh|zsh|bash|rb|pl|php|bak)$/i;
const NODE_RUNTIME_BASE_RE = /^(?:node(?:js|[-_.]?v?\d+(?:\.\d+)*)?|iojs|electron)$/i;
const HOST_RUNTIME_BASE_RE = /^(?:antigravity|codex|deepseek(?:-harness)?)(?:[\s_-]+helper.*)?$/i;
const NODE_NON_SCRIPT_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-c',
  '--check',
  '-i',
  '--interactive',
  '-v',
  '--version',
  '-h',
  '--help',
  '--v8-options',
  '--completion-bash',
  '--prof-process',
  '--run',
]);
const NODE_VALUE_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-C',
  '--conditions',
  '--input-type',
  '--env-file',
  '--env-file-if-exists',
  '--diagnostic-dir',
  '--redirect-warnings',
  '--icu-data-dir',
  '--openssl-config',
  '--tls-cipher-list',
  '--tls-keylog',
  '--use-largepages',
  '--unhandled-rejections',
  '--disable-proto',
  '--disable-warning',
  '--dns-result-order',
  '--cpu-prof-dir',
  '--cpu-prof-interval',
  '--cpu-prof-name',
  '--heap-prof-dir',
  '--heap-prof-interval',
  '--heap-prof-name',
  '--heapsnapshot-near-heap-limit',
  '--heapsnapshot-signal',
  '--max-http-header-size',
  '--max-old-space-size',
  '--max-old-space-size-percentage',
  '--v8-pool-size',
  '--stack-size',
  '--title',
  '--watch-path',
  '--watch-kill-signal',
  '--report-directory',
  '--report-dir',
  '--report-filename',
  '--report-signal',
  '--trace-event-categories',
  '--trace-event-file-pattern',
  '--trace-require-module',
  '--experimental-package-map',
  '--experimental-config-file',
  '--experimental-sea-config',
  '--build-snapshot-config',
  '--snapshot-blob',
  '--localstorage-file',
  '--network-family-autoselection-attempt-timeout',
  '--secure-heap',
  '--secure-heap-min',
  '--permission-audit',
  '--allow-fs-read',
  '--allow-fs-write',
  '--inspect-port',
  '--debug-port',
  '--inspect-publish-uid',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-concurrency',
  '--test-shard',
  '--test-timeout',
  '--test-global-setup',
  '--test-isolation',
  '--test-rerun-failures',
  '--test-coverage-exclude',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-coverage-branches',
  '--test-coverage-functions',
]);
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

function tokenizeCommandLineWithStatus(command) {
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

  if (quote !== null) {
    return { tokens, unclosedQuote: true };
  }
  if (hasToken) tokens.push(current);
  return { tokens, unclosedQuote: false };
}

function tokenizeCommandLine(command) {
  const { tokens, unclosedQuote } = tokenizeCommandLineWithStatus(command);
  return unclosedQuote ? null : tokens;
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

function isExistingFile(filePath, statSyncFn = fs.statSync) {
  if (!filePath) return false;
  try {
    return statSyncFn(filePath).isFile();
  } catch {
    return false;
  }
}

function isLikelyNodeRuntime(exe, { envHasElectronRunAsNode = false } = {}) {
  const raw = String(exe || '').trim();
  if (!raw || raw.startsWith('-')) return false;
  if (SCRIPT_EXTENSION_RE.test(raw)) return false;
  const normalized = raw.replace(/\\/g, '/');
  const base = path.posix.basename(normalized).toLowerCase().replace(/\.exe$/i, '');
  if (!base) return false;
  if (NODE_RUNTIME_BASE_RE.test(base)) return true;
  if (envHasElectronRunAsNode) return true;
  if (HOST_RUNTIME_BASE_RE.test(base)) return true;
  return false;
}

function isPlatformAbsolute(targetPath, platform = process.platform) {
  const raw = String(targetPath || '').trim();
  if (!raw) return false;
  return platform === 'win32' ? path.win32.isAbsolute(raw) : path.posix.isAbsolute(raw);
}

function normalizeScriptPathForComparison(targetPath, { platform = process.platform, processCwd = '' } = {}) {
  const raw = String(targetPath || '').trim();
  if (!raw) return '';
  if (platform === 'win32') {
    let resolved = raw;
    if (!isPlatformAbsolute(raw, 'win32')) {
      const cleanCwd = String(processCwd || '').trim();
      if (!cleanCwd || !isPlatformAbsolute(cleanCwd, 'win32')) return '';
      resolved = path.win32.resolve(cleanCwd, raw);
    } else {
      resolved = path.win32.resolve(raw);
    }
    if (process.platform === 'win32') {
      return canonicalizePath(resolved).toLowerCase();
    }
    return path.win32.normalize(resolved).toLowerCase();
  }

  let resolved = raw;
  if (!isPlatformAbsolute(raw, platform)) {
    const cleanCwd = String(processCwd || '').trim();
    if (!cleanCwd || !isPlatformAbsolute(cleanCwd, platform)) return '';
    resolved = path.posix.resolve(cleanCwd, raw);
  } else {
    resolved = path.posix.resolve(raw);
  }
  return canonicalizePath(resolved);
}

export function isExpectedSidecarScriptPath(
  candidate,
  expectedScripts = null,
  { platform = process.platform, processCwd = '' } = {}
) {
  const raw = String(candidate || '').trim();
  if (!raw) return false;
  const targets =
    expectedScripts === null || expectedScripts === undefined ? DEFAULT_EXPECTED_SCRIPTS : expectedScripts;
  if (!Array.isArray(targets) || targets.length === 0) return false;
  const normalizedCandidate = normalizeScriptPathForComparison(raw, { platform, processCwd });
  if (!normalizedCandidate) return false;
  for (const target of targets) {
    const normalizedTarget = normalizeScriptPathForComparison(target, { platform });
    if (normalizedTarget && normalizedCandidate === normalizedTarget) {
      return true;
    }
  }
  return false;
}

function parseLsofCwdOutput(lsofOut) {
  let inCwd = false;
  for (const line of String(lsofOut || '').split(/\r?\n/)) {
    if (line === 'fcwd') {
      inCwd = true;
      continue;
    }
    if (inCwd && line.startsWith('n')) {
      return line.slice(1).trim();
    }
    if (line.startsWith('f') || line.startsWith('p')) {
      inCwd = false;
    }
  }
  return '';
}

export function resolvePosixProcessCwd(
  pid,
  {
    platform = process.platform,
    execFileSyncFn = execFileSync,
    readlinkSyncFn = fs.readlinkSync,
    useProcFs = platform === 'linux' && execFileSyncFn === execFileSync,
  } = {}
) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0 || platform === 'win32') return '';
  if (useProcFs) {
    let procCwd = '';
    try {
      procCwd = String(readlinkSyncFn(`/proc/${numericPid}/cwd`) || '').trim();
    } catch {
      procCwd = '';
    }
    if (isPlatformAbsolute(procCwd, 'posix')) return procCwd;
  }
  try {
    const lsofOut = runPosixCommand(
      execFileSyncFn,
      ['lsof', '/usr/sbin/lsof', '/usr/bin/lsof'],
      ['-a', '-d', 'cwd', '-Fn', '-p', String(numericPid)]
    );
    const cwdPath = parseLsofCwdOutput(lsofOut);
    return isPlatformAbsolute(cwdPath, 'posix') ? cwdPath : '';
  } catch {
    return '';
  }
}

function resolveUnquotedPosixRuntime(tokens, { envHasElectronRunAsNode = false, statSyncFn = fs.statSync } = {}) {
  if (!Array.isArray(tokens) || tokens.length === 0) return null;
  if (isLikelyNodeRuntime(tokens[0], { envHasElectronRunAsNode })) {
    return { runtimeExe: tokens[0], restStartIdx: 1 };
  }
  if (isExistingFile(tokens[0], statSyncFn)) {
    return null;
  }
  if (tokens[0].startsWith('/')) {
    for (let k = 1; k < tokens.length; k += 1) {
      if (tokens[k].startsWith('-')) break;
      const candidate = tokens.slice(0, k + 1).join(' ');
      if (isLikelyNodeRuntime(candidate, { envHasElectronRunAsNode })) {
        return { runtimeExe: candidate, restStartIdx: k + 1 };
      }
      if (isExistingFile(candidate, statSyncFn)) {
        return null;
      }
    }
  }
  return null;
}

function scanNodeEntryStart(rest) {
  let i = 0;
  while (i < rest.length) {
    const tok = rest[i];
    if (tok === '--') {
      i += 1;
      break;
    }
    if (tok === '-') {
      return -1;
    }
    if (!tok.startsWith('-')) {
      break;
    }
    const eqIdx = tok.indexOf('=');
    const flagName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
    if (NODE_NON_SCRIPT_FLAGS.has(flagName)) {
      return -1;
    }
    if (!tok.startsWith('--') && tok.length > 2 && /[epcivh]/.test(tok.slice(1))) {
      return -1;
    }
    if (eqIdx < 0 && NODE_VALUE_FLAGS.has(flagName)) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return i < rest.length ? i : -1;
}

function resolveUnquotedPosixEntryScript(rest, startIdx, statSyncFn = fs.statSync) {
  if (startIdx < 0 || startIdx >= rest.length) return '';
  let endIdx = startIdx + 1;
  while (endIdx < rest.length) {
    const prevCandidate = rest.slice(startIdx, endIdx).join(' ');
    const prevToken = rest[endIdx - 1];
    const nextToken = rest[endIdx];
    if (
      nextToken.startsWith('-') ||
      nextToken.startsWith('/') ||
      nextToken.startsWith('~/') ||
      nextToken.startsWith('./') ||
      nextToken.startsWith('../') ||
      SCRIPT_EXTENSION_RE.test(prevToken) ||
      isExistingFile(prevCandidate, statSyncFn)
    ) {
      break;
    }
    endIdx += 1;
  }
  return rest.slice(startIdx, endIdx).join(' ');
}

export function resolveExecutedSidecarEntry({
  argv = null,
  command = '',
  platform = process.platform,
  envHasElectronRunAsNode = false,
  statSyncFn = fs.statSync,
  expectedScripts = null,
  processCwd = '',
  resolveProcessCwd = null,
} = {}) {
  let tokens = null;
  let hasExactArgv = false;
  if (Array.isArray(argv) && argv.length > 0) {
    tokens = argv.map((t) => String(t || ''));
    hasExactArgv = true;
  } else {
    const text = String(command || '').trim();
    if (!text) {
      return { verified: false, reason: 'not_sidecar_process', argv: [] };
    }
    const parsed = tokenizeCommandLineWithStatus(text);
    tokens = parsed.tokens;
    if (tokens.length === 0) {
      return { verified: false, reason: 'not_sidecar_process', argv: [] };
    }
    hasExactArgv = platform === 'win32' || /["']/.test(text);
  }

  let runtimeExe = '';
  let restStartIdx = 1;
  if (hasExactArgv) {
    if (!isLikelyNodeRuntime(tokens[0], { envHasElectronRunAsNode })) {
      return { verified: false, reason: 'not_sidecar_process', argv: tokens };
    }
    runtimeExe = tokens[0];
  } else {
    const runtimeInfo = resolveUnquotedPosixRuntime(tokens, {
      envHasElectronRunAsNode,
      statSyncFn,
    });
    if (!runtimeInfo) {
      return { verified: false, reason: 'not_sidecar_process', argv: tokens };
    }
    runtimeExe = runtimeInfo.runtimeExe;
    restStartIdx = runtimeInfo.restStartIdx;
  }

  const rest = tokens.slice(restStartIdx);
  const entryStartIdx = scanNodeEntryStart(rest);
  if (entryStartIdx < 0) {
    return { verified: false, reason: 'not_sidecar_process', argv: tokens };
  }

  const entryScript = hasExactArgv
    ? rest[entryStartIdx]
    : resolveUnquotedPosixEntryScript(rest, entryStartIdx, statSyncFn);
  let effectiveProcessCwd = String(processCwd || '').trim();
  if (!isPlatformAbsolute(entryScript, platform)) {
    if (!effectiveProcessCwd && typeof resolveProcessCwd === 'function') {
      effectiveProcessCwd = String(resolveProcessCwd() || '').trim();
    }
    if (!effectiveProcessCwd || !isPlatformAbsolute(effectiveProcessCwd, platform)) {
      return { verified: false, reason: 'unverified_process_cwd', argv: tokens, entryScript };
    }
  }
  if (!isExpectedSidecarScriptPath(entryScript, expectedScripts, { platform, processCwd: effectiveProcessCwd })) {
    return { verified: false, reason: 'not_sidecar_process', argv: tokens, entryScript };
  }
  return {
    verified: true,
    runtimeExe,
    entryScript,
    argv: tokens,
  };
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
    statSyncFn = fs.statSync,
    platform = process.platform,
    expectedScripts = null,
    processCwd = '',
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
      const entryCheck = resolveExecutedSidecarEntry({
        command,
        platform,
        statSyncFn,
        expectedScripts,
        processCwd,
      });
      if (!entryCheck.verified) {
        return { verified: false, reason: entryCheck.reason || 'not_sidecar_process', command, argv: entryCheck.argv };
      }
      if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) {
        return { verified: false, reason: 'unverified_process_start', command, argv: entryCheck.argv };
      }
      const cliDataDir = extractCliDataDirFromCommand(command);
      if (!cliDataDir) {
        return {
          verified: false,
          reason: 'unverified_process_ownership',
          command,
          argv: entryCheck.argv,
          startedAtMs,
        };
      }
      if (canonicalizePath(cliDataDir) !== canonicalTarget) {
        return {
          verified: false,
          reason: 'data_dir_mismatch',
          command,
          argv: entryCheck.argv,
          startedAtMs,
        };
      }
      return {
        verified: true,
        command,
        entryScript: entryCheck.entryScript,
        argv: entryCheck.argv,
        startedAtMs,
        dataDir: canonicalTarget,
      };
    } catch {
      return { verified: false, reason: 'unverified_process_identity' };
    }
  }

  let command = '';
  let structuredArgv = null;
  let cliDataDir = '';
  let envDataDir = '';
  let envPluginData = '';
  let envHasElectronRunAsNode = false;
  const openFileDirs = new Set();

  if (platform === 'linux' && execFileSyncFn === execFileSync) {
    try {
      const argv = readFileSyncFn(`/proc/${numericPid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      if (argv.length > 0) {
        structuredArgv = argv;
        command = argv.join(' ').trim();
        cliDataDir = extractCliDataDirFromArgv(argv);
      }
    } catch {
      command = '';
    }
    try {
      for (const entry of readFileSyncFn(`/proc/${numericPid}/environ`, 'utf8').split('\0')) {
        if (entry.startsWith('GITHUB_TASK_DISPATCH_DATA_DIR=')) envDataDir = entry.slice(30).trim();
        else if (entry.startsWith('PLUGIN_DATA=')) envPluginData = entry.slice(12).trim();
        else if (entry === 'ELECTRON_RUN_AS_NODE=1' || entry === 'ELECTRON_RUN_AS_NODE=true') {
          envHasElectronRunAsNode = true;
        }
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
    const entryCheck = resolveExecutedSidecarEntry({
      argv: structuredArgv,
      command,
      platform,
      envHasElectronRunAsNode,
      statSyncFn,
      expectedScripts,
      processCwd,
      resolveProcessCwd: () =>
        resolvePosixProcessCwd(numericPid, {
          platform,
          execFileSyncFn,
          readlinkSyncFn,
          useProcFs: platform === 'linux' && execFileSyncFn === execFileSync,
        }),
    });
    if (!entryCheck.verified) {
      return { verified: false, reason: entryCheck.reason || 'not_sidecar_process', command, argv: entryCheck.argv };
    }
    const startedAtMs = Date.parse(
      runPosixCommand(execFileSyncFn, ['ps', '/bin/ps'], ['-p', String(numericPid), '-o', 'lstart=']).trim()
    );
    if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) {
      return { verified: false, reason: 'unverified_process_start', command, argv: entryCheck.argv };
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
        return { verified: false, reason: 'data_dir_mismatch', command, argv: entryCheck.argv, startedAtMs };
      }
      matchedOwnership = true;
    }
    for (const openDir of openFileDirs) {
      if (openDir !== canonicalTarget) {
        return { verified: false, reason: 'data_dir_mismatch', command, argv: entryCheck.argv, startedAtMs };
      }
      matchedOwnership = true;
    }
    if (!matchedOwnership) {
      return { verified: false, reason: 'unverified_process_ownership', command, argv: entryCheck.argv, startedAtMs };
    }
    return {
      verified: true,
      command,
      entryScript: entryCheck.entryScript,
      argv: entryCheck.argv,
      startedAtMs,
      dataDir: canonicalTarget,
    };
  } catch {
    return { verified: false, reason: 'unverified_process_identity' };
  }
}
