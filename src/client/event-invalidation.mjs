import { parseScopeKey } from '../shared/scope-key.mjs';

/**
 * Normalize an `agent_liveness` `scopeKeys` list with `parseScopeKey`,
 * discarding non-strings, empty strings, and malformed items while deduplicating in order.
 */
export function normalizeInvalidationScopeKeys(rawScopeKeys) {
  if (!Array.isArray(rawScopeKeys)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawScopeKeys) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean) continue;
    const parsed = parseScopeKey(clean)?.scopeKey || '';
    if (!parsed || seen.has(parsed)) continue;
    seen.add(parsed);
    out.push(parsed);
  }
  return out;
}

/**
 * Build the cache invalidation plan for an `agent_liveness` event.
 * `hasExplicitScopes` is strictly `scopeKeys.length > 0` (never `Array.isArray(...)`).
 */
export function resolveAgentLivenessInvalidation(evtData = null) {
  const scopeKeys = normalizeInvalidationScopeKeys(evtData?.scopeKeys);
  const hasExplicitScopes = scopeKeys.length > 0;
  return {
    scopeKeys,
    hasExplicitScopes,
    scopeKey: scopeKeys.length === 1 ? scopeKeys[0] : '',
  };
}
