import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from '../paths.mjs';

export const DEFAULT_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_CACHE_MAX_BYTES = 200 * 1024 * 1024;
const CLEANUP_THROTTLE_MS = 10 * 60 * 1000;

const lastCleanupByRoot = new Map();

export function getAttachmentCacheDir(cacheDir = '') {
  if (cacheDir && String(cacheDir).trim()) {
    return path.resolve(String(cacheDir).trim());
  }
  return path.join(getDataDir(), 'channel-attachments');
}

function sanitizeSegment(raw, fallback = 'unknown') {
  const normalized = String(raw || '').trim().replace(/\\/g, '/');
  const base = path.posix.basename(normalized);
  let clean = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  if (!clean || clean === '.' || clean === '..') {
    clean = fallback;
  }
  return clean;
}

function sanitizeFileName(raw, fallback = 'attachment') {
  const normalized = String(raw || '').trim().replace(/\\/g, '/');
  const base = path.posix.basename(normalized);
  let clean = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  if (!clean || clean === '.' || clean === '..') {
    clean = fallback;
  }
  if (clean.length > 120) {
    const ext = path.posix.extname(clean);
    const stem = clean.slice(0, Math.max(1, 120 - ext.length));
    clean = `${stem}${ext}`.slice(0, 120);
  }
  return clean;
}

function assertInsideRoot(cacheRoot, targetPath) {
  const rootResolved = path.resolve(cacheRoot);
  const targetResolved = path.resolve(targetPath);
  if (!targetResolved.startsWith(rootResolved + path.sep)) {
    throw new Error('Invalid attachment cache path outside cache root');
  }
  return targetResolved;
}

function ensurePrivateDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // ignore on filesystems without POSIX permissions
  }
}

export function buildAttachmentCachePath(
  cacheDir = '',
  { provider = 'unknown', channelId = 'unknown', fileId, name = 'attachment' } = {}
) {
  const cacheRoot = getAttachmentCacheDir(cacheDir);
  const safeFileId = sanitizeSegment(fileId, '');
  if (!safeFileId) {
    throw new Error('fileId is required for attachment cache path');
  }
  const safeProvider = sanitizeSegment(provider, 'unknown');
  const safeChannel = sanitizeSegment(channelId, 'unknown');
  const safeName = sanitizeFileName(name, 'attachment');
  const targetPath = path.join(cacheRoot, safeProvider, safeChannel, `${safeFileId}_${safeName}`);
  return assertInsideRoot(cacheRoot, targetPath);
}

export function findCachedAttachment(
  cacheDir = '',
  { provider = 'unknown', channelId = 'unknown', fileId } = {}
) {
  const cacheRoot = getAttachmentCacheDir(cacheDir);
  const safeFileId = sanitizeSegment(fileId, '');
  if (!safeFileId) return null;
  const safeProvider = sanitizeSegment(provider, 'unknown');
  const safeChannel = sanitizeSegment(channelId, 'unknown');
  const channelDir = assertInsideRoot(cacheRoot, path.join(cacheRoot, safeProvider, safeChannel));

  if (!fs.existsSync(channelDir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(channelDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const prefix = `${safeFileId}_`;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith(prefix)) continue;
    if (entry.name.startsWith('.tmp.')) continue;
    const candidate = assertInsideRoot(cacheRoot, path.join(channelDir, entry.name));
    return candidate;
  }
  return null;
}

export function readCachedAttachment(cacheDirOrPath, spec = null) {
  let targetPath = '';
  let knownSafeFileId = '';

  if (spec && typeof spec === 'object' && ('fileId' in spec || 'provider' in spec || 'channelId' in spec)) {
    knownSafeFileId = sanitizeSegment(spec.fileId, '');
    targetPath = findCachedAttachment(cacheDirOrPath, spec) || '';
  } else if (typeof cacheDirOrPath === 'string' && cacheDirOrPath.trim()) {
    targetPath = path.resolve(cacheDirOrPath.trim());
  }

  if (!targetPath || !fs.existsSync(targetPath)) {
    return null;
  }
  try {
    const stat = fs.statSync(targetPath);
    if (!stat.isFile()) return null;
    const buffer = fs.readFileSync(targetPath);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const fileName = path.basename(targetPath);
    let cleanName = fileName;
    if (knownSafeFileId && fileName.startsWith(`${knownSafeFileId}_`)) {
      cleanName = fileName.slice(knownSafeFileId.length + 1);
    } else if (fileName.includes('_')) {
      cleanName = fileName.slice(fileName.indexOf('_') + 1);
    }
    return {
      filePath: targetPath,
      fileName,
      name: cleanName || fileName,
      buffer,
      size: buffer.length,
      sha256,
    };
  } catch {
    return null;
  }
}

export function writeCachedAttachment(cacheDir = '', item = {}, opts = {}) {
  let payload = item;
  let options = opts;
  if (Buffer.isBuffer(opts) || typeof opts === 'string') {
    payload = { ...item, buffer: opts };
    options = {};
  }

  const { provider = 'unknown', channelId = 'unknown', fileId, name = 'attachment', buffer } = payload || {};
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  const cacheRoot = getAttachmentCacheDir(cacheDir);
  const safeFileId = sanitizeSegment(fileId, '');
  if (!safeFileId) {
    throw new Error('fileId is required to write cached attachment');
  }

  const targetPath = buildAttachmentCachePath(cacheRoot, {
    provider,
    channelId,
    fileId: safeFileId,
    name,
  });
  const channelDir = path.dirname(targetPath);
  const providerDir = path.dirname(channelDir);

  ensurePrivateDir(cacheRoot);
  ensurePrivateDir(providerDir);
  ensurePrivateDir(channelDir);

  const tmpPath = path.join(
    channelDir,
    `.tmp.${safeFileId}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`
  );
  assertInsideRoot(cacheRoot, tmpPath);

  fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
  fs.renameSync(tmpPath, targetPath);
  try {
    fs.chmodSync(targetPath, 0o600);
  } catch {
    // ignore on filesystems without POSIX permissions
  }

  // Remove any stale cached version with the same fileId but different filename
  try {
    const prefix = `${safeFileId}_`;
    for (const entry of fs.readdirSync(channelDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
      const candidate = assertInsideRoot(cacheRoot, path.join(channelDir, entry.name));
      if (candidate !== targetPath) {
        fs.rmSync(candidate, { force: true });
      }
    }
  } catch {
    // non-fatal
  }

  const nowMs = options?.nowMs ?? Date.now();
  if (!options?.skipCleanup) {
    const lastCleanup = lastCleanupByRoot.get(cacheRoot) || 0;
    if (nowMs - lastCleanup >= CLEANUP_THROTTLE_MS) {
      lastCleanupByRoot.set(cacheRoot, nowMs);
      try {
        cleanupAttachmentCache(cacheRoot, { nowMs });
      } catch {
        // best-effort cleanup
      }
    }
  }

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return {
    filePath: targetPath,
    size: buf.length,
    sha256,
  };
}

export function cleanupAttachmentCache(
  cacheDir = '',
  {
    maxAgeMs = DEFAULT_CACHE_MAX_AGE_MS,
    maxTotalBytes = DEFAULT_CACHE_MAX_BYTES,
    nowMs = Date.now(),
  } = {}
) {
  const cacheRoot = getAttachmentCacheDir(cacheDir);
  if (!fs.existsSync(cacheRoot)) {
    return { removedCount: 0, removedBytes: 0, remainingCount: 0, remainingBytes: 0 };
  }

  const ageLimit = Number.isFinite(Number(maxAgeMs)) ? Number(maxAgeMs) : DEFAULT_CACHE_MAX_AGE_MS;
  const sizeLimit = Number.isFinite(Number(maxTotalBytes)) ? Math.max(0, Number(maxTotalBytes)) : DEFAULT_CACHE_MAX_BYTES;

  const files = [];
  const subdirs = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        subdirs.push(fullPath);
        walk(fullPath);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(fullPath);
          files.push({
            filePath: fullPath,
            name: entry.name,
            size: Number(st.size || 0),
            mtimeMs: Number(st.mtimeMs || 0),
          });
        } catch {
          // ignore vanished file
        }
      }
    }
  }

  walk(cacheRoot);

  let removedCount = 0;
  let removedBytes = 0;
  const remaining = [];

  for (const f of files) {
    const isStaleTmp = f.name.startsWith('.tmp.') && nowMs - f.mtimeMs > 60 * 60 * 1000;
    const isExpired = nowMs - f.mtimeMs > ageLimit;
    if (isStaleTmp || isExpired) {
      try {
        fs.rmSync(f.filePath, { force: true });
        removedCount++;
        removedBytes += f.size;
      } catch {
        remaining.push(f);
      }
    } else {
      remaining.push(f);
    }
  }

  let totalBytes = remaining.reduce((sum, f) => sum + f.size, 0);
  if (totalBytes > sizeLimit) {
    remaining.sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (totalBytes > sizeLimit && remaining.length > 0) {
      const oldest = remaining.shift();
      try {
        fs.rmSync(oldest.filePath, { force: true });
        removedCount++;
        removedBytes += oldest.size;
        totalBytes -= oldest.size;
      } catch {
        // ignore delete failure
      }
    }
  }

  // Best-effort clean up empty subdirectories (deepest first)
  subdirs.sort((a, b) => b.length - a.length);
  for (const dir of subdirs) {
    try {
      const entries = fs.readdirSync(dir);
      if (entries.length === 0) {
        fs.rmdirSync(dir);
      }
    } catch {
      // ignore non-empty or permission error
    }
  }

  return {
    removedCount,
    removedBytes,
    remainingCount: remaining.length,
    remainingBytes: totalBytes,
  };
}
