import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const QUOTA_ERROR_RE =
  /(quota|rate.?limit|429|capacity|exhausted|overloaded|resource_exhausted|unavailable|too many requests|model.*not.*found)/i;

export function isQuotaOrCapacityError(errText = '') {
  return QUOTA_ERROR_RE.test(String(errText || ''));
}

const PRIMARY_SESSION_ID_KEYS = Object.freeze([
  'conversationId',
  'conversation_id',
  'sessionId',
  'session_id',
  'threadId',
  'thread_id',
]);
const FALLBACK_SESSION_ID_KEYS = Object.freeze(['id']);
const IGNORED_TEXT_PAYLOAD_KEYS = new Set([
  'prompt',
  'input',
  'message',
  'text',
  'body',
  'content',
  'summary',
  'title',
  'description',
]);

function findSessionIdInJson(root, keys) {
  if (!root || typeof root !== 'object') return '';
  const queue = [root];
  const seen = new Set();
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item && typeof item === 'object') queue.push(item);
      }
      continue;
    }
    for (const key of keys) {
      const val = node[key];
      if (typeof val === 'string' && val.trim()) {
        return val.trim();
      }
    }
    for (const [k, val] of Object.entries(node)) {
      if (IGNORED_TEXT_PAYLOAD_KEYS.has(k)) continue;
      if (val && typeof val === 'object') {
        queue.push(val);
      }
    }
  }
  return '';
}

export function extractSessionIdFromOutput(output = '') {
  const text = String(output || '').trim();
  if (!text) return '';
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      return (
        findSessionIdInJson(parsed, PRIMARY_SESSION_ID_KEYS) ||
        findSessionIdInJson(parsed, FALLBACK_SESSION_ID_KEYS)
      );
    }
  } catch {
    // fallback regex match for non-JSON CLI output
  }
  const uuidMatch = text.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
  );
  if (uuidMatch) return uuidMatch[1];
  const kvMatch = text.match(/conversation(?:_?id)?[:=]\s*([a-zA-Z0-9._:-]+)/i);
  return kvMatch ? kvMatch[1] : '';
}

function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve a CLI binary using an explicit env object without leaking global process.env.
 */
export function resolveBinary(
  name,
  { envVar = '', preferredPaths = [], env = process.env } = {}
) {
  const sourceEnv = env && typeof env === 'object' ? env : {};
  const envVal = envVar ? String(sourceEnv[envVar] || '').trim() : '';
  if (envVal) {
    const isPath = envVal.includes(path.sep) || envVal.startsWith('.');
    return {
      bin: envVal,
      found: isPath ? isExecutableFile(path.resolve(envVal)) : true,
      source: 'env',
    };
  }

  for (const candidate of preferredPaths) {
    if (candidate && isExecutableFile(candidate)) {
      return {
        bin: candidate,
        found: true,
        source: 'preferred_path',
      };
    }
  }

  const pathDirs = String(sourceEnv.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) {
      return {
        bin: candidate,
        found: true,
        source: 'path',
      };
    }
  }

  return {
    bin: name,
    found: false,
    source: 'fallback',
  };
}

/**
 * Execute a host CLI command with uniform timeout, output trimming, and error normalization.
 */
export async function execHostCli(
  bin,
  args = [],
  {
    timeoutMs = 30_000,
    env,
    cwd,
    maxBuffer = 10 * 1024 * 1024,
    encoding = 'utf8',
    execFn = null,
  } = {}
) {
  const opts = {
    encoding,
    timeout: timeoutMs,
    maxBuffer,
    killSignal: 'SIGTERM',
    ...(env ? { env } : {}),
    ...(cwd ? { cwd } : {}),
  };

  if (typeof execFn === 'function') {
    const res = await execFn(bin, args, opts);
    return {
      stdout: String(res?.stdout || '').trim(),
      stderr: String(res?.stderr || '').trim(),
    };
  }

  return new Promise((resolve, reject) => {
    execFile(bin, args, opts, (err, stdout = '', stderr = '') => {
      const cleanStdout = String(stdout || '').trim();
      const cleanStderr = String(stderr || '').trim();
      if (!err) {
        resolve({ stdout: cleanStdout, stderr: cleanStderr });
        return;
      }
      const timedOut = Boolean(err.killed || err.signal);
      const detail = cleanStderr || cleanStdout || err.message || 'Host CLI command failed';
      const msg = timedOut
        ? `Host CLI timed out / killed (${err.signal || 'SIGTERM'})${detail ? `: ${detail}` : ''}`
        : detail;
      const wrapped = new Error(msg);
      wrapped.stdout = cleanStdout;
      wrapped.stderr = cleanStderr;
      wrapped.code = err.code;
      wrapped.signal = err.signal;
      wrapped.killed = Boolean(err.killed);
      wrapped.cause = err;
      reject(wrapped);
    });
  });
}

export function validateExternalHttpUrl(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 32_768 ||
    !/^https?:\/\/[^/\s]/i.test(value) ||
    /[\\\x00-\x1f\x7f]/.test(value)
  ) {
    return '';
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname || parsed.username || parsed.password) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

export async function openInSystemBrowser(
  value,
  { platform = process.platform, runFileFn = execFileAsync } = {}
) {
  const href = validateExternalHttpUrl(String(value || '').trim());
  if (!href) return false;
  const options = { timeout: 10_000, windowsHide: true };
  try {
    if (platform === 'darwin') {
      await runFileFn('/usr/bin/open', ['-u', href], options);
    } else if (platform === 'win32') {
      await runFileFn('rundll32.exe', ['url.dll,FileProtocolHandler', href], options);
    } else if (platform === 'linux') {
      await runFileFn('xdg-open', [href], options);
    } else {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
