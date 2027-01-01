import { projectSpecialistConfig } from '../shared/ephemeral-specialist.mjs';
import { sanitizeSpecialistReceipt, sanitizeSpecialistText } from '../shared/ephemeral-specialist-state.mjs';
import { normalizeRepoSlug, parseScopeKey } from '../shared/scope-key.mjs';

const EPHEMERAL_SECRET_KEYS = [
  'conversationId',
  'sessionId',
  'targetConversationId',
  'convId',
  'token',
  'accessToken',
  'botToken',
  'appToken',
  'pairingToken',
  'refreshToken',
  'clientSecret',
  'secret',
  'password',
  'apiKey',
  'api_key',
  'privateKey',
  'private_key',
];
const EPHEMERAL_PATH_KEYS = ['privatePath', 'localPath', 'filePath', 'path'];

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function pickArray(...candidates) {
  for (const c of candidates) {
    if (Array.isArray(c)) return c;
  }
  return null;
}

function cleanStr(value) {
  return typeof value === 'string'
    ? value.trim()
    : value === undefined || value === null
      ? ''
      : String(value).trim();
}

function normalizeScopeKeyCandidate(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  return parseScopeKey(trimmed)?.scopeKey || trimmed;
}

/**
 * Resolve the authoritative selected scopeKey for ephemeral projection filtering without letting
 * a stale `scope.scopeKey` override an explicitly selected `cs.activeScopeKey`.
 */
export function resolveEphemeralTargetScope(cs, scope, snapshot) {
  const csActive = normalizeScopeKeyCandidate(cs.activeScopeKey);
  if (csActive) return { scopeKey: csActive, explicitEmpty: false };
  const csKey = normalizeScopeKeyCandidate(cs.scopeKey);
  if (csKey) return { scopeKey: csKey, explicitEmpty: false };
  const scopeKey = normalizeScopeKeyCandidate(scope.scopeKey);
  if (scopeKey) return { scopeKey, explicitEmpty: false };
  const hasExplicitEmptyCs =
    (typeof cs.activeScopeKey === 'string' && cs.activeScopeKey.trim() === '') ||
    (typeof cs.scopeKey === 'string' && cs.scopeKey.trim() === '');
  if (hasExplicitEmptyCs) {
    return { scopeKey: '', explicitEmpty: true };
  }
  const snapKey =
    normalizeScopeKeyCandidate(snapshot.activeScopeKey) ||
    normalizeScopeKeyCandidate(snapshot.scopeKey) ||
    normalizeScopeKeyCandidate(snapshot.scope?.scopeKey);
  if (snapKey) return { scopeKey: snapKey, explicitEmpty: false };
  return { scopeKey: '', explicitEmpty: false };
}

function collectKnownRepoScopeMap(repos, configuredScopeKeys, extraScopeKeys = []) {
  const byRepo = new Map();
  const addScopeKey = (rawSk) => {
    const sk = normalizeScopeKeyCandidate(rawSk);
    const parsed = sk ? parseScopeKey(sk) : null;
    if (!parsed) return;
    const repoLower = parsed.repo.toLowerCase();
    let set = byRepo.get(repoLower);
    if (!set) {
      set = new Set();
      byRepo.set(repoLower, set);
    }
    set.add(parsed.scopeKey);
  };
  for (const r of Array.isArray(repos) ? repos : []) {
    addScopeKey(r?.scopeKey);
  }
  for (const rawSk of Array.isArray(configuredScopeKeys) ? configuredScopeKeys : []) {
    addScopeKey(rawSk);
  }
  for (const rawSk of extraScopeKeys) {
    addScopeKey(rawSk);
  }
  return byRepo;
}

function matchesEphemeralTargetScope(item, { targetScopeKey, targetParsed, repoScopesMap }) {
  if (!isPlainObject(item)) return false;
  if (!targetScopeKey) return true;
  const itemScopeKey = normalizeScopeKeyCandidate(item.scopeKey);
  const rawRepo = typeof item.repo === 'string' ? item.repo.trim() : '';
  const itemRepoSlug = rawRepo ? normalizeRepoSlug(rawRepo) : '';
  if (rawRepo && !itemRepoSlug) return false;
  const itemRepoLower = itemRepoSlug.toLowerCase();

  if (itemScopeKey) {
    if (itemScopeKey !== targetScopeKey) return false;
    if (itemRepoLower && targetParsed && itemRepoLower !== targetParsed.repo.toLowerCase()) {
      return false;
    }
    return true;
  }

  // Missing item.scopeKey: fail closed on missing repo, repo mismatch, non-default/non-github.com, or multi-scope ambiguity.
  if (!itemRepoLower || !targetParsed) return false;
  if (itemRepoLower !== targetParsed.repo.toLowerCase()) return false;
  if (targetParsed.accountId !== 'default' || targetParsed.gitHost !== 'github.com') return false;
  const knownScopesForRepo = repoScopesMap.get(itemRepoLower);
  if (
    knownScopesForRepo &&
    (knownScopesForRepo.size > 1 || (knownScopesForRepo.size === 1 && !knownScopesForRepo.has(targetScopeKey)))
  ) {
    return false;
  }
  return true;
}

function collectEphemeralSanitizeOpts(raw) {
  const knownSecretValues = [];
  const extraPrefixes = [];
  const visit = (node) => {
    if (!isPlainObject(node)) return;
    for (const key of EPHEMERAL_SECRET_KEYS) {
      const val = typeof node[key] === 'string' ? node[key].trim() : '';
      if (val) knownSecretValues.push(val);
    }
    for (const key of EPHEMERAL_PATH_KEYS) {
      const val = typeof node[key] === 'string' ? node[key].trim() : '';
      if (val) extraPrefixes.push(val);
    }
  };
  visit(raw);
  visit(raw?.activeGuest);
  visit(raw?.heterogeneityWarning);
  visit(raw?.specialist);
  return { knownSecretValues, extraPrefixes };
}

function sanitizeEphemeralText(raw, sanitizeOpts) {
  return sanitizeSpecialistText(raw, sanitizeOpts).replace(
    /(^|[\s"'=(])((?:\/(?:Users|home|private|var|tmp|opt|etc|mnt|srv|root|Volumes|Library|Applications|usr|workspace|workspaces|app|data)\/[^\s"':;,)>]+)|(?:[A-Za-z]:\\[^\s"':;,)>]+))/g,
    '$1[REDACTED_PATH]'
  );
}

function sanitizeHeterogeneityWarningProjection(raw, sanitizeOpts) {
  if (!isPlainObject(raw)) return null;
  return {
    sameHostModel: Boolean(raw.sameHostModel),
    matchedUnit: sanitizeEphemeralText(raw.matchedUnit || '', sanitizeOpts),
    hostId: cleanStr(raw.hostId),
    model: cleanStr(raw.model),
    message: sanitizeEphemeralText(raw.message || '', sanitizeOpts),
  };
}

function sanitizeActiveGuestProjection(raw, { targetScopeKey = '', sanitizeOpts = {} } = {}) {
  if (!isPlainObject(raw)) return null;
  const guestScopeKey = normalizeScopeKeyCandidate(raw.scopeKey);
  if (targetScopeKey && guestScopeKey && guestScopeKey !== targetScopeKey) return null;
  return {
    active: raw.active !== undefined ? Boolean(raw.active) : true,
    scopeKey: guestScopeKey,
    subscriptionId: cleanStr(raw.subscriptionId),
    unit: sanitizeEphemeralText(raw.unit || '', sanitizeOpts),
    issueNumber: Number(raw.issueNumber || 0),
    round: Number(raw.round || 0),
    maxRounds: Number(raw.maxRounds || 0),
    headSha: cleanStr(raw.headSha).toLowerCase(),
    status: cleanStr(raw.status),
    deadlineMs: Number(raw.deadlineMs || 0),
  };
}

function sanitizeEphemeralSpecialistEntry(raw, { targetScopeKey = '' } = {}) {
  if (!isPlainObject(raw)) return null;
  const sanitizeOpts = collectEphemeralSanitizeOpts(raw);
  const itemScopeKey = normalizeScopeKeyCandidate(raw.scopeKey);
  return {
    subscriptionId: cleanStr(raw.subscriptionId),
    scopeKey: itemScopeKey,
    repo: cleanStr(raw.repo),
    name: sanitizeEphemeralText(raw.name || '', sanitizeOpts),
    unit: sanitizeEphemeralText(raw.unit || '', sanitizeOpts),
    enabled: Boolean(raw.enabled),
    isTemplate: Boolean(raw.isTemplate),
    lifecycle: 'ephemeral',
    routeMode: 'ephemeral',
    hostId: cleanStr(raw.hostId),
    nodeId: cleanStr(raw.nodeId),
    model: cleanStr(raw.model),
    fallbackModels: Array.isArray(raw.fallbackModels)
      ? raw.fallbackModels.map(cleanStr).filter(Boolean)
      : [],
    specialist: projectSpecialistConfig(isPlainObject(raw.specialist) ? raw.specialist : {}),
    heterogeneityWarning: sanitizeHeterogeneityWarningProjection(raw.heterogeneityWarning, sanitizeOpts),
    activeGuest: sanitizeActiveGuestProjection(raw.activeGuest, { targetScopeKey, sanitizeOpts }),
  };
}

function sanitizeEphemeralReceiptEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const sanitizeOpts = collectEphemeralSanitizeOpts(raw);
  const sanitized = sanitizeSpecialistReceipt(raw, sanitizeOpts);
  const itemScopeKey = normalizeScopeKeyCandidate(sanitized.scopeKey);
  return {
    ...sanitized,
    ...(itemScopeKey ? { scopeKey: itemScopeKey } : {}),
    unit: sanitizeEphemeralText(sanitized.unit || '', sanitizeOpts),
    summary: sanitizeEphemeralText(sanitized.summary || '', sanitizeOpts),
    heterogeneityWarning: sanitizeHeterogeneityWarningProjection(sanitized.heterogeneityWarning, sanitizeOpts),
  };
}

function pickScopedEphemeralList(
  field,
  { cs, scope, snapshot, targetScope, repos, configuredScopeKeys, sanitizeFn }
) {
  if (targetScope.explicitEmpty) return [];
  const targetScopeKey = targetScope.scopeKey;
  const targetParsed = targetScopeKey ? parseScopeKey(targetScopeKey) : null;

  const scopeOwnKey = normalizeScopeKeyCandidate(scope.scopeKey);
  const snapOwnKey =
    normalizeScopeKeyCandidate(snapshot.activeScopeKey) ||
    normalizeScopeKeyCandidate(snapshot.scopeKey) ||
    normalizeScopeKeyCandidate(snapshot.scope?.scopeKey);

  const candidates = [];
  if (!targetScopeKey || !scopeOwnKey || scopeOwnKey === targetScopeKey) {
    candidates.push(scope[field]);
  }
  candidates.push(cs[field]);
  if (!targetScopeKey || !snapOwnKey || snapOwnKey === targetScopeKey) {
    candidates.push(snapshot[field]);
  }

  const selected = pickArray(...candidates);
  if (!selected) return [];

  const extraScopeKeys = [
    targetScopeKey,
    cs.activeScopeKey,
    cs.scopeKey,
    scope.scopeKey,
    snapshot.activeScopeKey,
    snapshot.scopeKey,
    snapshot.scope?.scopeKey,
    ...selected.map((item) => (isPlainObject(item) ? item.scopeKey : '')),
  ];
  const repoScopesMap = collectKnownRepoScopeMap(repos, configuredScopeKeys, extraScopeKeys);

  const out = [];
  for (const item of selected) {
    if (!matchesEphemeralTargetScope(item, { targetScopeKey, targetParsed, repoScopesMap })) {
      continue;
    }
    const sanitized = sanitizeFn(item, { targetScopeKey });
    if (sanitized) out.push(sanitized);
  }
  return out;
}

/**
 * Project `ephemeralSpecialists` and `ephemeralReceipts` for `buildClientUiState` in
 * `scope -> cs -> snapshot -> []` order while preserving explicit empty arrays to block stale
 * fallbacks, filtering out foreign/ambiguous scope records, and enforcing whitelist redaction.
 */
export function projectClientEphemeralLists({
  cs,
  scope,
  snapshot,
  repos,
  configuredScopeKeys,
}) {
  const targetScope = resolveEphemeralTargetScope(cs, scope, snapshot);
  const shared = { cs, scope, snapshot, targetScope, repos, configuredScopeKeys };
  return {
    ephemeralSpecialists: pickScopedEphemeralList('ephemeralSpecialists', {
      ...shared,
      sanitizeFn: sanitizeEphemeralSpecialistEntry,
    }),
    ephemeralReceipts: pickScopedEphemeralList('ephemeralReceipts', {
      ...shared,
      sanitizeFn: sanitizeEphemeralReceiptEntry,
    }),
  };
}
