import assert from 'node:assert/strict';

export const HOST_CAPABILITY_ENUMS = Object.freeze({
  dispatchTransport: Object.freeze(['cli-session', 'pull-only']),
  livenessProbe: Object.freeze(['api', 'none']),
  uiSurface: Object.freeze(['mcp-apps-sidebar', 'native-sidebar', 'external-or-none']),
  lifecycleHooks: Object.freeze(['native-hook', 'none']),
  sidecarHost: Object.freeze(['native-sidecar', 'managed-child']),
  sidecarControl: Object.freeze(['native', 'panel-managed', 'external-managed']),
});

export const REQUIRED_BASE_METHODS = Object.freeze([
  'resolveDataDir',
  'isOwnPluginDataDir',
  'getRuntimeStatus',
  'getCliCommand',
  'isActiveInEnv',
  'detectSessionId',
  'extractMetaConversationId',
  'getUiToolMeta',
  'getHandshakeFallbackHint',
  'getDefaultView',
  'getToolchainExtras',
  'getConversationEnvVar',
]);

const HOST_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/**
 * Shared contract assertion helper for any HostAdapter implementation.
 * Reusable across Phase 0 (Antigravity) and future host adapters.
 */
export function assertHostAdapterContract(adapter) {
  assert.ok(adapter && typeof adapter === 'object' && !Array.isArray(adapter), 'HostAdapter must be a non-null plain object');

  assert.equal(typeof adapter.id, 'string', 'HostAdapter.id must be a string');
  assert.ok(adapter.id.length > 0, 'HostAdapter.id must be non-empty');
  assert.equal(adapter.id, adapter.id.trim().toLowerCase(), 'HostAdapter.id must be trimmed lowercase');
  assert.match(adapter.id, HOST_ID_RE, `HostAdapter.id "${adapter.id}" must match ${HOST_ID_RE}`);

  assert.equal(typeof adapter.name, 'string', `HostAdapter "${adapter.id}" must declare string name`);
  assert.ok(adapter.name.trim().length > 0, `HostAdapter "${adapter.id}" name must be non-empty`);

  const caps = adapter.capabilities;
  assert.ok(caps && typeof caps === 'object' && !Array.isArray(caps), `HostAdapter "${adapter.id}" must declare capabilities object`);

  for (const [capKey, allowedValues] of Object.entries(HOST_CAPABILITY_ENUMS)) {
    const val = caps[capKey];
    assert.equal(
      typeof val,
      'string',
      `HostAdapter "${adapter.id}" capabilities.${capKey} must be a string`
    );
    assert.ok(
      allowedValues.includes(val),
      `HostAdapter "${adapter.id}" capabilities.${capKey}="${val}" must be one of: ${allowedValues.join(', ')}`
    );
  }

  for (const methodName of REQUIRED_BASE_METHODS) {
    assert.equal(
      typeof adapter[methodName],
      'function',
      `HostAdapter "${adapter.id}" must implement ${methodName}()`
    );
  }

  if (caps.dispatchTransport === 'cli-session') {
    assert.equal(
      typeof adapter.createSession,
      'function',
      `HostAdapter "${adapter.id}" with dispatchTransport="cli-session" must implement createSession()`
    );
    assert.equal(
      typeof adapter.sendMessage,
      'function',
      `HostAdapter "${adapter.id}" with dispatchTransport="cli-session" must implement sendMessage()`
    );
  }

  if (caps.livenessProbe === 'api') {
    assert.equal(
      typeof adapter.listSessions,
      'function',
      `HostAdapter "${adapter.id}" with livenessProbe="api" must implement listSessions()`
    );
  }

  return true;
}
