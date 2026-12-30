import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_SIDECAR_DAEMON_SCRIPT = path.resolve(__dirname, '../../sidecar/daemon.mjs');
const DEFAULT_CONTROL_DAEMON_SCRIPT = path.resolve(__dirname, '../../control/daemon.mjs');
const TRUSTED_CACHE_PLUGIN_NAME = 'github-task-dispatch';
const TRUSTED_CACHE_KINDS = new Set(['sidecar', 'control']);
const TRUSTED_CACHE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Resolve symlinks on an existing path or its deepest existing ancestor.
 */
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

function resolveCodexCacheRoot(codexCacheRoot) {
  if (typeof codexCacheRoot === 'string' && codexCacheRoot.trim()) {
    return canonicalizePath(codexCacheRoot.trim());
  }
  return canonicalizePath(path.join(os.homedir(), '.codex', 'plugins', 'cache'));
}

function isValidCacheSegment(value) {
  return (
    typeof value === 'string' &&
    TRUSTED_CACHE_SEGMENT_RE.test(value) &&
    !value.includes('..')
  );
}

/**
 * Return canonicalized base sidecar and control daemon entrypoint paths.
 */
export function resolveDefaultExpectedSidecarScripts({
  baseSidecarScript = DEFAULT_SIDECAR_DAEMON_SCRIPT,
  baseControlScript = DEFAULT_CONTROL_DAEMON_SCRIPT,
  codexCacheRoot: _codexCacheRoot,
} = {}) {
  const sidecar =
    typeof baseSidecarScript === 'string' && baseSidecarScript.trim()
      ? baseSidecarScript.trim()
      : DEFAULT_SIDECAR_DAEMON_SCRIPT;
  const control =
    typeof baseControlScript === 'string' && baseControlScript.trim()
      ? baseControlScript.trim()
      : DEFAULT_CONTROL_DAEMON_SCRIPT;
  return [...new Set([canonicalizePath(sidecar), canonicalizePath(control)])];
}

/**
 * Check whether candidatePath is a real, non-escaped 6-segment daemon script
 * inside the user's `.codex/plugins/cache` directory.
 */
export function isTrustedCodexCacheDaemonScript(candidatePath, { codexCacheRoot } = {}) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
  const rawCandidate = candidatePath.trim();
  if (rawCandidate.includes('\0') || !path.isAbsolute(rawCandidate)) return false;
  const rawSegments = rawCandidate.split(/[\\/]/);
  if (rawSegments.includes('..') || rawSegments.includes('.')) return false;

  const resolvedCandidate = path.resolve(rawCandidate);
  let isSymlink = false;
  try {
    isSymlink = fs.lstatSync(resolvedCandidate).isSymbolicLink();
  } catch (err) {
    if (err?.code !== 'ENOENT') return false;
  }
  if (isSymlink) {
    try {
      fs.realpathSync(resolvedCandidate);
    } catch {
      return false;
    }
  }

  const canonicalCacheRoot = resolveCodexCacheRoot(codexCacheRoot);
  const canonicalCandidate = canonicalizePath(resolvedCandidate);
  const rootPrefix = canonicalCacheRoot.endsWith(path.sep)
    ? canonicalCacheRoot
    : `${canonicalCacheRoot}${path.sep}`;
  if (!canonicalCandidate.startsWith(rootPrefix)) return false;

  const rel = path.relative(canonicalCacheRoot, canonicalCandidate);
  if (!rel) return false;
  const segments = rel.split(path.sep);
  if (segments.length !== 6) return false;

  const [marketplace, pluginName, version, srcSegment, kindSegment, fileName] = segments;
  if (!isValidCacheSegment(marketplace)) return false;
  if (pluginName !== TRUSTED_CACHE_PLUGIN_NAME) return false;
  if (!isValidCacheSegment(version)) return false;
  if (srcSegment !== 'src') return false;
  if (!TRUSTED_CACHE_KINDS.has(kindSegment)) return false;
  if (fileName !== 'daemon.mjs') return false;
  return true;
}
