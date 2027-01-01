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

function hasExplicitEmptyValue(obj, key) {
  if (!isPlainObject(obj) || !Object.prototype.hasOwnProperty.call(obj, key)) return false;
  const val = obj[key];
  if (val === null) return true;
  return typeof val === 'string' && val.trim() === '';
}

/**
 * Resolve the authoritative selected scopeKey for ephemeral projection filtering, failing closed
 * when `cs` selection is explicitly cleared, conflicts with `scope.scopeKey`, or `snapshot`
 * carries conflicting scope headers.
 */
export function resolveEphemeralTargetScope(cs, scope, snapshot) {
  const csObj = isPlainObject(cs) ? cs : {};
  const scopeObj = isPlainObject(scope) ? scope : {};
  const snapObj = isPlainObject(snapshot) ? snapshot : {};

  const csActive = normalizeScopeKeyCandidate(csObj.activeScopeKey);
  const csKey = normalizeScopeKeyCandidate(csObj.scopeKey);
  const scopeKey = normalizeScopeKeyCandidate(scopeObj.scopeKey);
  const snapKeys = [
    ...new Set(
      [
        normalizeScopeKeyCandidate(snapObj.activeScopeKey),
        normalizeScopeKeyCandidate(snapObj.scopeKey),
        normalizeScopeKeyCandidate(snapObj.scope?.scopeKey),
      ].filter(Boolean)
    ),
  ];
  const hasSnapConflict = snapKeys.length > 1;
  const snapOwnKey = snapKeys.length === 1 ? snapKeys[0] : '';

  if (
    hasExplicitEmptyValue(csObj, 'activeScopeKey') ||
    (!csActive && hasExplicitEmptyValue(csObj, 'scopeKey'))
  ) {
    return { scopeKey: '', failClosed: true, reason: 'explicit_empty_cs', hasSnapConflict, snapOwnKey };
  }

  if (csActive && csKey && csActive !== csKey) {
    return { scopeKey: '', failClosed: true, reason: 'cs_scope_conflict', hasSnapConflict, snapOwnKey };
  }

  const csSelected = csActive || csKey;
  if (csSelected && scopeKey && csSelected !== scopeKey) {
    return { scopeKey: '', failClosed: true, reason: 'cs_vs_scope_conflict', hasSnapConflict, snapOwnKey };
  }

  if (csSelected) {
    return { scopeKey: csSelected, failClosed: false, reason: 'cs', hasSnapConflict, snapOwnKey };
  }

  if (scopeKey) {
    return { scopeKey, failClosed: false, reason: 'scope', hasSnapConflict, snapOwnKey };
  }

  if (hasExplicitEmptyValue(scopeObj, 'scopeKey')) {
    return { scopeKey: '', failClosed: true, reason: 'explicit_empty_scope', hasSnapConflict, snapOwnKey };
  }

  if (hasSnapConflict) {
    return { scopeKey: '', failClosed: true, reason: 'snapshot_scope_conflict', hasSnapConflict: true, snapOwnKey: '' };
  }

  if (snapOwnKey) {
    return { scopeKey: snapOwnKey, failClosed: false, reason: 'snapshot', hasSnapConflict: false, snapOwnKey };
  }

  if (
    hasExplicitEmptyValue(snapObj, 'activeScopeKey') ||
    hasExplicitEmptyValue(snapObj, 'scopeKey') ||
    hasExplicitEmptyValue(snapObj.scope, 'scopeKey')
  ) {
    return { scopeKey: '', failClosed: true, reason: 'explicit_empty_snapshot', hasSnapConflict: false, snapOwnKey: '' };
  }

  return { scopeKey: '', failClosed: false, reason: 'unscoped', hasSnapConflict: false, snapOwnKey: '' };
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
  if (!targetScopeKey) return false;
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

function selectCandidateArray(field, { cs, scope, snapshot, targetScope }) {
  const targetScopeKey = targetScope.scopeKey;
  const scopeOwnKey = normalizeScopeKeyCandidate(scope.scopeKey);
  const candidates = [];
  if (!targetScopeKey || !scopeOwnKey || scopeOwnKey === targetScopeKey) {
    candidates.push(scope[field]);
  }
  candidates.push(cs[field]);
  if (
    !targetScope.hasSnapConflict &&
    (!targetScopeKey || !targetScope.snapOwnKey || targetScope.snapOwnKey === targetScopeKey)
  ) {
    candidates.push(snapshot[field]);
  }
  return pickArray(...candidates);
}

function resolveUniqueUnscopedKey(items) {
  if (!Array.isArray(items) || items.length === 0) return '';
  const observedScopes = new Set();
  for (const item of items) {
    if (!isPlainObject(item)) return '';
    const itemScopeKey = normalizeScopeKeyCandidate(item.scopeKey);
    const parsed = itemScopeKey ? parseScopeKey(itemScopeKey) : null;
    if (!parsed) return '';
    const rawRepo = typeof item.repo === 'string' ? item.repo.trim() : '';
    if (rawRepo) {
      const itemRepoSlug = normalizeRepoSlug(rawRepo);
      if (!itemRepoSlug || itemRepoSlug.toLowerCase() !== parsed.repo.toLowerCase()) {
        return '';
      }
    }
    observedScopes.add(parsed.scopeKey);
    if (observedScopes.size > 1) return '';
  }
  return observedScopes.size === 1 ? [...observedScopes][0] : '';
}

function filterAndSanitizeEphemeralList(
  selected,
  { targetScopeKey, targetParsed, repoScopesMap, sanitizeFn }
) {
  if (!Array.isArray(selected) || !targetScopeKey) return [];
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
 * fallbacks, failing closed on scope conflicts / explicit empty selection / ambiguous unscoped
 * snapshots, filtering out foreign/ambiguous scope records, and enforcing whitelist redaction.
 */
export function projectClientEphemeralLists({
  cs,
  scope,
  snapshot,
  repos,
  configuredScopeKeys,
}) {
  const csObj = isPlainObject(cs) ? cs : {};
  const scopeObj = isPlainObject(scope) ? scope : {};
  const snapObj = isPlainObject(snapshot) ? snapshot : {};

  const targetScope = resolveEphemeralTargetScope(csObj, scopeObj, snapObj);
  if (targetScope.failClosed) {
    return { ephemeralSpecialists: [], ephemeralReceipts: [] };
  }

  const rawSpecialists = selectCandidateArray('ephemeralSpecialists', {
    cs: csObj,
    scope: scopeObj,
    snapshot: snapObj,
    targetScope,
  });
  const rawReceipts = selectCandidateArray('ephemeralReceipts', {
    cs: csObj,
    scope: scopeObj,
    snapshot: snapObj,
    targetScope,
  });

  const effectiveTargetScopeKey =
    targetScope.scopeKey ||
    resolveUniqueUnscopedKey([
      ...(Array.isArray(rawSpecialists) ? rawSpecialists : []),
      ...(Array.isArray(rawReceipts) ? rawReceipts : []),
    ]);

  if (!effectiveTargetScopeKey) {
    return { ephemeralSpecialists: [], ephemeralReceipts: [] };
  }

  const targetParsed = parseScopeKey(effectiveTargetScopeKey);
  const extraScopeKeys = [
    effectiveTargetScopeKey,
    csObj.activeScopeKey,
    csObj.scopeKey,
    scopeObj.scopeKey,
    snapObj.activeScopeKey,
    snapObj.scopeKey,
    snapObj.scope?.scopeKey,
    ...(Array.isArray(rawSpecialists) ? rawSpecialists : []).map((item) =>
      isPlainObject(item) ? item.scopeKey : ''
    ),
    ...(Array.isArray(rawReceipts) ? rawReceipts : []).map((item) =>
      isPlainObject(item) ? item.scopeKey : ''
    ),
  ];
  const repoScopesMap = collectKnownRepoScopeMap(repos, configuredScopeKeys, extraScopeKeys);

  return {
    ephemeralSpecialists: filterAndSanitizeEphemeralList(rawSpecialists, {
      targetScopeKey: effectiveTargetScopeKey,
      targetParsed,
      repoScopesMap,
      sanitizeFn: sanitizeEphemeralSpecialistEntry,
    }),
    ephemeralReceipts: filterAndSanitizeEphemeralList(rawReceipts, {
      targetScopeKey: effectiveTargetScopeKey,
      targetParsed,
      repoScopesMap,
      sanitizeFn: sanitizeEphemeralReceiptEntry,
    }),
  };
}
