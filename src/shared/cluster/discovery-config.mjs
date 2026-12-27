export const DISCOVERY_MODES = ['lan', 'manual', 'disabled'];

const MIDDLE_DOT = '\u00b7';
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PUB_KEY_FP_RE = /^[0-9a-f]{64}$/;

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
  };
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

  return {
    discoveryMode,
    manualUrl,
    expectedPubKeyFp,
    registryUrl,
    remoteDispatchEnabled,
  };
}
