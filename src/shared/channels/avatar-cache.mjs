import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from '../paths.mjs';

export const AVATAR_MAX_BYTES = 128 * 1024;
export const AVATAR_CACHE_MAX_ENTRIES = 200;
export const AVATAR_ALLOWED_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
]);

const MAX_REDIRECT_HOPS = 3;
const memoryAvatarCache = new Map();

function isGravatarHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'gravatar.com' || host.endsWith('.gravatar.com');
}

function isSlackEdgeHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'slack-edge.com' || host.endsWith('.slack-edge.com');
}

function isWordPressPhotonUrl(parsed) {
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return false;
  }
  return /^i[0-3]\.wp\.com$/i.test(parsed.hostname);
}

/**
 * Unwrap Gravatar 3xx redirects through WordPress Photon (i[0-3].wp.com) back
 * to an allowlisted direct avatar URL without widening isAllowedSlackAvatarUrl.
 */
function resolveGravatarPhotonRedirect(currentUrl, nextUrl) {
  let currentParsed;
  let nextParsed;
  try {
    currentParsed = new URL(currentUrl);
    nextParsed = new URL(nextUrl);
  } catch {
    return nextUrl;
  }

  if (!isGravatarHost(currentParsed.hostname) || !isWordPressPhotonUrl(nextParsed)) {
    return nextUrl;
  }

  const fallbackParam = (currentParsed.searchParams.get('d') || '').trim();
  if (fallbackParam && isAllowedSlackAvatarUrl(fallbackParam)) {
    try {
      return new URL(fallbackParam).toString();
    } catch {
      // ignore invalid URL and fall through to Photon path unwrap
    }
  }

  const trimmedPath = nextParsed.pathname.replace(/^\/+/, '');
  const slashIdx = trimmedPath.indexOf('/');
  if (slashIdx > 0) {
    const targetHost = trimmedPath.slice(0, slashIdx).toLowerCase();
    const targetPath = trimmedPath.slice(slashIdx);
    if (isSlackEdgeHost(targetHost)) {
      try {
        const candidateParsed = new URL(`https://${targetHost}${targetPath}${nextParsed.search}`);
        if (
          candidateParsed.hostname.toLowerCase() === targetHost &&
          isAllowedSlackAvatarUrl(candidateParsed.toString())
        ) {
          return candidateParsed.toString();
        }
      } catch {
        return nextUrl;
      }
    }
  }

  return nextUrl;
}

export function isAllowedSlackAvatarUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (!host) return false;
    return isSlackEdgeHost(host) || host === 'slack.com' || host.endsWith('.slack.com') || isGravatarHost(host);
  } catch {
    return false;
  }
}

export function getAvatarCacheDir(dataDir = '') {
  const base = dataDir ? path.resolve(dataDir) : getDataDir();
  return path.join(base, 'channel-avatars');
}

function hashAvatarUrl(url) {
  return createHash('sha256').update(String(url || '')).digest('hex');
}

function buildAvatarCachePath(url, dataDir = '') {
  return path.join(getAvatarCacheDir(dataDir), `${hashAvatarUrl(url)}.txt`);
}

function pruneAvatarCacheDir(cacheDir) {
  try {
    const entries = fs
      .readdirSync(cacheDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.txt'))
      .map((e) => {
        const p = path.join(cacheDir, e.name);
        try {
          return { p, mtimeMs: fs.statSync(p).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const stale of entries.slice(AVATAR_CACHE_MAX_ENTRIES)) {
      try {
        fs.unlinkSync(stale.p);
      } catch {
        // ignore prune error
      }
    }
  } catch {
    // ignore prune error
  }
}

function rememberMemoryAvatar(cacheKey, dataUrl) {
  if (memoryAvatarCache.size >= AVATAR_CACHE_MAX_ENTRIES && !memoryAvatarCache.has(cacheKey)) {
    const oldestKey = memoryAvatarCache.keys().next().value;
    if (oldestKey) memoryAvatarCache.delete(oldestKey);
  }
  memoryAvatarCache.set(cacheKey, dataUrl);
}

export function readCachedAvatarDataUrl(url, { dataDir = '' } = {}) {
  const cleanUrl = String(url || '').trim();
  if (!isAllowedSlackAvatarUrl(cleanUrl)) return '';

  const cacheKey = `${dataDir || '__default__'}::${cleanUrl}`;
  const memHit = memoryAvatarCache.get(cacheKey);
  if (memHit && memHit.startsWith('data:image/')) {
    return memHit;
  }

  const filePath = buildAvatarCachePath(cleanUrl, dataDir);
  try {
    if (!fs.existsSync(filePath)) return '';
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw.startsWith('data:image/')) return '';
    rememberMemoryAvatar(cacheKey, raw);
    return raw;
  } catch {
    return '';
  }
}

export async function fetchSlackAvatarDataUrl(
  url,
  { dataDir = '', fetchFn = globalThis.fetch, timeoutMs = 4000 } = {}
) {
  const cleanUrl = String(url || '').trim();
  if (!isAllowedSlackAvatarUrl(cleanUrl)) return '';

  const cached = readCachedAvatarDataUrl(cleanUrl, { dataDir });
  if (cached) return cached;

  if (typeof fetchFn !== 'function') return '';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, Number(timeoutMs) || 4000));

  try {
    let currentUrl = cleanUrl;
    let res = null;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      if (!isAllowedSlackAvatarUrl(currentUrl)) return '';
      res = await fetchFn(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
      });
      const status = Number(res?.status || 0);
      if (status >= 300 && status < 400) {
        const loc = res.headers?.get?.('location') || '';
        if (!loc || hop === MAX_REDIRECT_HOPS) return '';
        const nextUrl = new URL(loc, currentUrl).toString();
        currentUrl = resolveGravatarPhotonRedirect(currentUrl, nextUrl);
        continue;
      }
      break;
    }

    if (!res?.ok) return '';
    const rawMime = String(res.headers?.get?.('content-type') || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (!AVATAR_ALLOWED_MIME.has(rawMime)) return '';
    const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;

    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.length === 0 || buf.length > AVATAR_MAX_BYTES) return '';

    const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
    const cacheDir = getAvatarCacheDir(dataDir);
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const targetPath = buildAvatarCachePath(cleanUrl, dataDir);
    const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`;
    try {
      fs.writeFileSync(tmpPath, dataUrl, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, targetPath);
      try {
        fs.chmodSync(targetPath, 0o600);
      } catch {
        // ignore on filesystems without POSIX permissions
      }
    } catch (writeErr) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup error
      }
      throw writeErr;
    }
    pruneAvatarCacheDir(cacheDir);

    const cacheKey = `${dataDir || '__default__'}::${cleanUrl}`;
    rememberMemoryAvatar(cacheKey, dataUrl);
    return dataUrl;
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}
