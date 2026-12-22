import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOST_CAPABILITY_ENUMS = Object.freeze({
  dispatchTransport: Object.freeze(['cli-session', 'pull-only']),
  livenessProbe: Object.freeze(['api', 'none']),
  uiSurface: Object.freeze(['mcp-apps-sidebar', 'native-sidebar', 'external-or-none']),
  lifecycleHooks: Object.freeze(['native-hook', 'none']),
  sidecarHost: Object.freeze(['native-sidecar', 'managed-child']),
  sidecarControl: Object.freeze(['native', 'panel-managed', 'external-managed']),
  receiptProbe: Object.freeze(['api', 'none']),
  replyRelay: Object.freeze(['bridge-event', 'none']),
  sessionCleanup: Object.freeze(['archive-and-delete', 'archive-only', 'none']),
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

  if (caps.receiptProbe === 'api') {
    assert.equal(
      typeof adapter.checkDeliveries,
      'function',
      `HostAdapter "${adapter.id}" with receiptProbe="api" must implement checkDeliveries()`
    );
  }

  if (adapter.checkDeliveries !== undefined) {
    assert.equal(
      typeof adapter.checkDeliveries,
      'function',
      `HostAdapter "${adapter.id}" checkDeliveries must be a function when defined`
    );
  }

  for (const methodName of ['archiveSession', 'deleteSession', 'getSessionStatus']) {
    if (adapter[methodName] !== undefined) {
      assert.equal(
        typeof adapter[methodName],
        'function',
        `HostAdapter "${adapter.id}" ${methodName} must be a function when defined`
      );
    }
  }

  if (caps.sessionCleanup === 'archive-and-delete') {
    for (const methodName of ['archiveSession', 'deleteSession', 'getSessionStatus']) {
      assert.equal(
        typeof adapter[methodName],
        'function',
        `HostAdapter "${adapter.id}" with sessionCleanup="archive-and-delete" must implement ${methodName}()`
      );
    }
  } else if (caps.sessionCleanup === 'archive-only') {
    for (const methodName of ['archiveSession', 'getSessionStatus']) {
      assert.equal(
        typeof adapter[methodName],
        'function',
        `HostAdapter "${adapter.id}" with sessionCleanup="archive-only" must implement ${methodName}()`
      );
    }
  }

  return true;
}

function expandManifestHomePath(rawPath, homeDir) {
  const raw = String(rawPath || '').trim();
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/') || raw.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, raw.slice(2));
  }
  return path.resolve(raw);
}

/**
 * Verify that an adapters/<host>/adapter.json manifest aligns with its registered HostAdapter metadata.
 */
export function assertHostAdapterManifestConsistency(manifest, adapter) {
  assert.ok(
    manifest && typeof manifest === 'object' && !Array.isArray(manifest),
    'adapter.json manifest must be a non-null plain object'
  );
  assertHostAdapterContract(adapter);

  assert.equal(manifest.id, adapter.id, `adapter.json id must match adapter.id "${adapter.id}"`);
  assert.equal(manifest.name, adapter.name, `adapter.json name must match adapter.name "${adapter.name}"`);
  assert.equal(
    manifest.sidecarHost,
    adapter.capabilities.sidecarHost,
    `adapter.json sidecarHost for "${adapter.id}" must match adapter.capabilities.sidecarHost`
  );

  assert.equal(typeof manifest.defaultInstallDir, 'string', `${adapter.id} defaultInstallDir must be a string`);
  assert.ok(manifest.defaultInstallDir.trim().length > 0, `${adapter.id} defaultInstallDir must be non-empty`);
  const installSubpath = manifest.defaultInstallDir.replace(/^~\//, '');
  assert.ok(
    adapter.getCliCommand({ env: {} }).includes(installSubpath),
    `${adapter.id} getCliCommand() must align with defaultInstallDir "${manifest.defaultInstallDir}"`
  );

  assert.equal(typeof manifest.defaultDataDir, 'string', `${adapter.id} defaultDataDir must be a string`);
  assert.ok(manifest.defaultDataDir.trim().length > 0, `${adapter.id} defaultDataDir must be non-empty`);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), `gtd-manifest-${adapter.id}-`));
  try {
    const expandedDataDir = expandManifestHomePath(manifest.defaultDataDir, tmpHome);
    if (adapter.id === 'antigravity') {
      fs.mkdirSync(path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data'), { recursive: true });
    }
    assert.equal(
      adapter.resolveDataDir({ homeDir: tmpHome }),
      expandedDataDir,
      `${adapter.id} resolveDataDir({ homeDir }) must match expanded defaultDataDir`
    );
    assert.equal(
      adapter.isOwnPluginDataDir(expandedDataDir),
      true,
      `${adapter.id} isOwnPluginDataDir() must accept expanded defaultDataDir`
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  assert.ok(Array.isArray(manifest.includeItems) && manifest.includeItems.length > 0);
  assert.ok(Array.isArray(manifest.cleanDirs) && manifest.cleanDirs.length > 0);
  assert.ok(
    Array.isArray(manifest.executableItems) && manifest.executableItems.includes('bin/dispatch.mjs'),
    `${adapter.id} executableItems must include bin/dispatch.mjs`
  );

  return true;
}
