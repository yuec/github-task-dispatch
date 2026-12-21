import path from 'node:path';
import { getDefaultHostRegistry } from './registry.mjs';

export const DEFAULT_PLUGIN_DIR_NAME = 'github-task-dispatch';

export const PROTECTED_HOST_HOME_SEGMENTS = Object.freeze([
  '.codex',
  '.dsh',
  '.opencode',
]);

export const PROTECTED_HOST_SUBPATHS = Object.freeze([
  Object.freeze(['.config', 'opencode']),
  Object.freeze(['.local', 'share', 'opencode']),
]);

function hasSubpathSegments(segments, pattern) {
  if (!Array.isArray(segments) || !Array.isArray(pattern) || pattern.length === 0) {
    return false;
  }
  const limit = segments.length - pattern.length;
  for (let i = 0; i <= limit; i++) {
    let matched = true;
    for (let j = 0; j < pattern.length; j++) {
      if (segments[i + j] !== pattern[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/**
 * Parse and normalize a candidate plugin data directory path.
 * Returns null for non-strings, empty/whitespace strings, control characters, or "." / "..".
 */
export function normalizeHostDataPath(candidatePath) {
  if (typeof candidatePath !== 'string') return null;
  if (/[\x00-\x1f\x7f]/.test(candidatePath)) return null;
  const trimmed = candidatePath.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    return null;
  }
  const resolved = path.resolve(trimmed);
  const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!normalized) return null;
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  return {
    resolved,
    normalized,
    segments,
    basename: path.basename(resolved).toLowerCase(),
  };
}

/**
 * Centralized cross-host data-directory safety check.
 * Rejects:
 * - Empty or illegal paths (non-string, blank, control chars, root/dot-only)
 * - Protected host home/config directories (.codex, .dsh, .opencode, .config/opencode,
 *   .local/share/opencode, and .gemini for any host other than "antigravity")
 * - Any /hosts/<otherId> data root belonging to another host (registered or unknown)
 * - Any <pluginDirName>-<otherId> segment belonging to another registered host
 */
export function isSafeHostDataDir(
  hostId,
  candidatePath,
  { pluginDirName = DEFAULT_PLUGIN_DIR_NAME, registry = getDefaultHostRegistry() } = {}
) {
  const normalizedHostId = typeof hostId === 'string' ? hostId.trim().toLowerCase() : '';
  if (!normalizedHostId) return false;

  const parsed = normalizeHostDataPath(candidatePath);
  if (!parsed) return false;

  const { segments } = parsed;

  if (normalizedHostId !== 'antigravity' && segments.includes('.gemini')) {
    return false;
  }

  for (const protectedSeg of PROTECTED_HOST_HOME_SEGMENTS) {
    if (segments.includes(protectedSeg)) return false;
  }

  for (const subpath of PROTECTED_HOST_SUBPATHS) {
    if (hasSubpathSegments(segments, subpath)) return false;
  }

  // Reject any /hosts/<otherId> data root regardless of whether <otherId> is already registered.
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i] === 'hosts') {
      const segmentHostId = segments[i + 1];
      if (segmentHostId && segmentHostId !== normalizedHostId) {
        return false;
      }
    }
  }

  const cleanPluginDir =
    typeof pluginDirName === 'string' && pluginDirName.trim()
      ? pluginDirName.trim().toLowerCase()
      : DEFAULT_PLUGIN_DIR_NAME;

  const registeredHosts =
    registry && typeof registry.listMeta === 'function' ? registry.listMeta() : [];
  for (const entry of registeredHosts) {
    const otherId = String(entry?.id || '').trim().toLowerCase();
    if (!otherId || otherId === normalizedHostId) continue;
    if (segments.includes(`${cleanPluginDir}-${otherId}`)) {
      return false;
    }
  }

  return true;
}

/**
 * Shared isOwnPluginDataDir() helper for isolated hosts storing data under
 * `.../hosts/<hostId>` (or compat `<pluginDirName>-<hostId>`).
 */
export function isManagedHostPluginDataDir(
  hostId,
  candidatePath,
  { pluginDirName = DEFAULT_PLUGIN_DIR_NAME, registry = getDefaultHostRegistry() } = {}
) {
  if (!isSafeHostDataDir(hostId, candidatePath, { pluginDirName, registry })) {
    return false;
  }
  const normalizedHostId = typeof hostId === 'string' ? hostId.trim().toLowerCase() : '';
  const cleanPluginDir =
    typeof pluginDirName === 'string' && pluginDirName.trim()
      ? pluginDirName.trim().toLowerCase()
      : DEFAULT_PLUGIN_DIR_NAME;
  const parsed = normalizeHostDataPath(candidatePath);
  if (!parsed) return false;
  return (
    parsed.normalized.endsWith(`/hosts/${normalizedHostId}`) ||
    parsed.basename === `${cleanPluginDir}-${normalizedHostId}`
  );
}
