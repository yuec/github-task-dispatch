import { extractDirectoryPayload } from './control-client-state.mjs';

const isPlainObject = (val) => Boolean(val && typeof val === 'object' && !Array.isArray(val));

/**
 * Validate that a mutation response carries a complete bare `directory` projection
 * (`repos` and `configuredScopeKeys` arrays) before replacing client directory state.
 */
export function isValidBareDirectoryPayload(nextDirectory) {
  return (
    isPlainObject(nextDirectory) &&
    Array.isArray(nextDirectory.repos) &&
    Array.isArray(nextDirectory.configuredScopeKeys)
  );
}

/**
 * Atomically commit a validated bare `directory` payload on mutation response while advancing
 * bare invalidation/sequence guards before extraction so delayed `GET /v1/state` cannot roll back.
 */
export function applyBareDirectoryMutation({
  nextDirectory,
  currentDirectory,
  currentBareHash,
  directoryHash,
  bumpBareGuards,
  clearBareStaleHash,
}) {
  if (isValidBareDirectoryPayload(nextDirectory)) {
    bumpBareGuards();
    const updated = extractDirectoryPayload(nextDirectory, currentDirectory, { isBare: true });
    return { directory: updated, bareDirectoryHash: updated.directoryHash };
  }
  const prevDirHash = String(currentBareHash || currentDirectory?.directoryHash || '').trim();
  if (directoryHash && directoryHash !== prevDirHash) {
    clearBareStaleHash();
    return { directory: currentDirectory, bareDirectoryHash: '' };
  }
  return { directory: currentDirectory, bareDirectoryHash: currentBareHash };
}
