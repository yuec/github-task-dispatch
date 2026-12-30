export const DISCOVERY_MODES = ['lan', 'manual', 'disabled'];

const MIDDLE_DOT = '\u00b7';
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_RE = /\s/;
const PUB_KEY_FP_RE = /^[0-9a-f]{64}$/;
const SCOPE_HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SCOPE_ACCT_RE = /^[a-z0-9][a-z0-9._:@-]{0,63}$/;
const SCOPE_REPO_SEG_RE = /^[A-Za-z0-9._-]+$/;

function parseCanonicalScopeKeyPure(scopeKey) {
  if (typeof scopeKey !== 'string' || !scopeKey) return null;
  if (scopeKey.includes(MIDDLE_DOT) || CONTROL_CHAR_RE.test(scopeKey) || WHITESPACE_RE.test(scopeKey)) {
    return null;
  }
  const parts = scopeKey.split('|');
  if (parts.length !== 3) return null;
  const [rawHost, rawAccountId, rawRepo] = parts;
  if (!rawHost || rawHost !== rawHost.toLowerCase() || rawHost.includes('..')) return null;
  const hostMatch = rawHost.match(/^([^:]+)(?::([1-9]\d{0,4}))?$/);
  if (!hostMatch) return null;
  const [, hostname, portStr] = hostMatch;
  if (!hostname || hostname.length > 253 || hostname.split('.').some((l) => !SCOPE_HOST_LABEL_RE.test(l))) {
    return null;
  }
  if (portStr !== undefined) {
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  if (!rawAccountId || rawAccountId !== rawAccountId.toLowerCase()) return null;
  if (rawAccountId !== 'default' && (!SCOPE_ACCT_RE.test(rawAccountId) || rawAccountId.includes('..'))) {
    return null;
  }
  const repoSegs = rawRepo.split('/');
  if (
    rawRepo !== rawRepo.toLowerCase() ||
    repoSegs.length !== 2 ||
    repoSegs.some((s) => !s || s === '.' || s === '..' || s.includes('..') || !SCOPE_REPO_SEG_RE.test(s))
  ) {
    return null;
  }
  return { scopeKey, gitHost: rawHost, accountId: rawAccountId, repo: rawRepo };
}

/**
 * Validate and normalize a single `{ clusterId, remoteScopeKey, localScopeKey }` mapping entry.
 * Pure browser-safe validation: enforces canonical `scopeKey` syntax and rejects cross-host/cross-repo mappings.
 */
export function normalizeScopeMappingEntry(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid scopeMappings[${index}]: expected object`);
  }
  const rawClusterId = typeof raw.clusterId === 'string' ? raw.clusterId.trim() : '';
  if (
    !rawClusterId ||
    rawClusterId.includes(MIDDLE_DOT) ||
    CONTROL_CHAR_RE.test(rawClusterId) ||
    WHITESPACE_RE.test(rawClusterId)
  ) {
    throw new Error(`Invalid scopeMappings[${index}].clusterId: non-empty identifier required`);
  }
  const remoteScopeKey = typeof raw.remoteScopeKey === 'string' ? raw.remoteScopeKey.trim() : '';
  const localScopeKey = typeof raw.localScopeKey === 'string' ? raw.localScopeKey.trim() : '';
  const parsedRemote = parseCanonicalScopeKeyPure(remoteScopeKey);
  if (!parsedRemote) {
    throw new Error(`Invalid scopeMappings[${index}].remoteScopeKey "${remoteScopeKey}"`);
  }
  const parsedLocal = parseCanonicalScopeKeyPure(localScopeKey);
  if (!parsedLocal) {
    throw new Error(`Invalid scopeMappings[${index}].localScopeKey "${localScopeKey}"`);
  }
  if (parsedRemote.gitHost !== parsedLocal.gitHost) {
    throw new Error(
      `Scope mapping gitHost mismatch: remote "${parsedRemote.gitHost}" cannot map to local "${parsedLocal.gitHost}"`
    );
  }
  if (parsedRemote.repo !== parsedLocal.repo) {
    throw new Error(
      `Scope mapping repo mismatch: remote "${parsedRemote.repo}" cannot map to local "${parsedLocal.repo}"`
    );
  }
  return {
    clusterId: rawClusterId,
    remoteScopeKey: parsedRemote.scopeKey,
    localScopeKey: parsedLocal.scopeKey,
  };
}

/**
 * Validate and normalize `controlClient.scopeMappings`.
 */
export function normalizeScopeMappings(rawMappings) {
  if (rawMappings === undefined) return [];
  if (!Array.isArray(rawMappings)) {
    throw new Error('Invalid controlClient.scopeMappings: expected array');
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawMappings.length; i += 1) {
    const norm = normalizeScopeMappingEntry(rawMappings[i], i);
    const dedupKey = `${norm.clusterId}\0${norm.remoteScopeKey}`;
    if (seen.has(dedupKey)) {
      throw new Error(
        `Duplicate scope mapping conflict for clusterId="${norm.clusterId}" remoteScopeKey="${norm.remoteScopeKey}"`
      );
    }
    seen.add(dedupKey);
    out.push(norm);
  }
  return out;
}

/**
 * Return the default `controlClient` configuration block.
 */
export function createDefaultControlClientConfig() {
  return {
    discoveryMode: 'lan',
    manualUrl: '',
    expectedPubKeyFp: '',
    registryUrl: '',
    remoteDispatchEnabled: true,
    scopeMappings: [],
  };
}

/**
 * Determine whether `cfg.controlClient` contains any active pairing target
 * (`manualUrl` or `expectedPubKeyFp`), ignoring `controlServer.enabled`.
 * Half-paired states still return `true` so callers fail closed.
 */
export function hasControlClientPairing(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  const cc = cfg.controlClient;
  if (!cc || typeof cc !== 'object') return false;
  return Boolean(
    String(cc.manualUrl || '').trim() ||
      String(cc.expectedPubKeyFp || '').trim()
  );
}

/**
 * Determine whether a normalized config runs this host in Thin Client mode.
 */
export function isThinClientConfig(cfg) {
  if (!cfg || typeof cfg !== 'object' || cfg.controlServer?.enabled === true) {
    return false;
  }
  return hasControlClientPairing(cfg);
}

/**
 * Validate and normalize an HTTPS Control or Registry URL fail-closed.
 * Rejects non-HTTPS schemes, embedded credentials, query strings, fragments,
 * control characters, and U+00B7 middle-dot. Empty input normalizes to `''`.
 */
export function normalizeHttpsEndpointUrl(raw, fieldName = 'url') {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${fieldName}: expected string`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.includes(MIDDLE_DOT)) {
    throw new Error(`Invalid ${fieldName}: forbidden character`);
  }
  if (CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) {
    throw new Error(`Invalid ${fieldName}: control characters and whitespace are forbidden`);
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error(`Invalid ${fieldName}: query strings and fragments are forbidden`);
  }
  if (trimmed.includes('\\')) {
    throw new Error(`Invalid ${fieldName}: backslashes are forbidden`);
  }
  if (!/^https:\/\//i.test(trimmed) || /^https:\/\/\//i.test(trimmed)) {
    throw new Error(`Invalid ${fieldName}: only https:// is allowed`);
  }
  if (/^https:\/\/[^/]*@/i.test(trimmed)) {
    throw new Error(`Invalid ${fieldName}: embedded credentials are forbidden`);
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${fieldName}: malformed URL`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${fieldName}: only https:// is allowed`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${fieldName}: embedded credentials are forbidden`);
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid ${fieldName}: hostname is required`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Invalid ${fieldName}: query strings and fragments are forbidden`);
  }

  const normalizedScheme = `https://${trimmed.slice('https://'.length)}`;
  return normalizedScheme.replace(/\/+$/, '');
}

/**
 * Validate and normalize a pinned 64-character lowercase hex public key fingerprint.
 */
export function normalizeExpectedPubKeyFp(raw, fieldName = 'expectedPubKeyFp') {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${fieldName}: expected string`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!PUB_KEY_FP_RE.test(trimmed)) {
    throw new Error(`Invalid ${fieldName}: expected 64-character lowercase hex SHA-256 fingerprint`);
  }
  return trimmed;
}

/**
 * Normalize and fail-closed validate `cfg.controlClient`.
 * Note: `registryUrl` is stored passively as validated metadata in Phase 1B
 * without performing any network requests or polling.
 */
export function normalizeControlClientConfig(raw, fallback = createDefaultControlClientConfig()) {
  const baseObj =
    fallback && typeof fallback === 'object' && !Array.isArray(fallback)
      ? fallback
      : createDefaultControlClientConfig();
  const baseMode =
    typeof baseObj.discoveryMode === 'string' && DISCOVERY_MODES.includes(baseObj.discoveryMode)
      ? baseObj.discoveryMode
      : 'lan';
  const baseRemoteDispatchEnabled =
    typeof baseObj.remoteDispatchEnabled === 'boolean' ? baseObj.remoteDispatchEnabled : true;

  if (raw === undefined || raw === null) {
    return {
      discoveryMode: baseMode,
      manualUrl: normalizeHttpsEndpointUrl(baseObj.manualUrl, 'manualUrl'),
      expectedPubKeyFp: normalizeExpectedPubKeyFp(baseObj.expectedPubKeyFp, 'expectedPubKeyFp'),
      registryUrl: normalizeHttpsEndpointUrl(baseObj.registryUrl, 'registryUrl'),
      remoteDispatchEnabled: baseRemoteDispatchEnabled,
      scopeMappings: normalizeScopeMappings(baseObj.scopeMappings ?? []),
    };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid controlClient configuration: expected object');
  }

  let discoveryMode = baseMode;
  if (raw.discoveryMode !== undefined) {
    if (typeof raw.discoveryMode !== 'string') {
      throw new Error('Invalid controlClient.discoveryMode: expected string');
    }
    const trimmedMode = raw.discoveryMode.trim();
    if (!DISCOVERY_MODES.includes(trimmedMode)) {
      throw new Error(
        `Invalid controlClient.discoveryMode "${raw.discoveryMode}" (expected one of: ${DISCOVERY_MODES.join(', ')})`
      );
    }
    discoveryMode = trimmedMode;
  }

  let remoteDispatchEnabled = baseRemoteDispatchEnabled;
  if (raw.remoteDispatchEnabled !== undefined) {
    if (typeof raw.remoteDispatchEnabled !== 'boolean') {
      throw new Error('Invalid controlClient.remoteDispatchEnabled: expected boolean');
    }
    remoteDispatchEnabled = raw.remoteDispatchEnabled;
  }

  const manualUrl =
    raw.manualUrl !== undefined
      ? normalizeHttpsEndpointUrl(raw.manualUrl, 'controlClient.manualUrl')
      : normalizeHttpsEndpointUrl(baseObj.manualUrl, 'controlClient.manualUrl');
  const expectedPubKeyFp =
    raw.expectedPubKeyFp !== undefined
      ? normalizeExpectedPubKeyFp(raw.expectedPubKeyFp, 'controlClient.expectedPubKeyFp')
      : normalizeExpectedPubKeyFp(baseObj.expectedPubKeyFp, 'controlClient.expectedPubKeyFp');
  const registryUrl =
    raw.registryUrl !== undefined
      ? normalizeHttpsEndpointUrl(raw.registryUrl, 'controlClient.registryUrl')
      : normalizeHttpsEndpointUrl(baseObj.registryUrl, 'controlClient.registryUrl');
  const scopeMappings =
    raw.scopeMappings !== undefined
      ? normalizeScopeMappings(raw.scopeMappings)
      : normalizeScopeMappings(baseObj.scopeMappings ?? []);

  return {
    discoveryMode,
    manualUrl,
    expectedPubKeyFp,
    registryUrl,
    remoteDispatchEnabled,
    scopeMappings,
  };
}
