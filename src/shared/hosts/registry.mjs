export const HOST_CAPABILITY_ENUMS = Object.freeze({
  dispatchTransport: Object.freeze(['cli-session', 'pull-only']),
  livenessProbe: Object.freeze(['api', 'none']),
  uiSurface: Object.freeze(['mcp-apps-sidebar', 'native-sidebar', 'external-or-none']),
  lifecycleHooks: Object.freeze(['native-hook', 'none']),
  sidecarHost: Object.freeze(['native-sidecar', 'managed-child']),
  // Who owns the managed sidecar lifecycle. Runtime code should consume this
  // capability instead of branching on a concrete host identifier.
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

export const HOST_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const DEFAULT_HOST_ID = 'antigravity';

/**
 * Validate a HostAdapter object against the orthogonal capability contract.
 * Throws a descriptive Error on missing/invalid id, capability enums, or methods.
 */
export function validateHostAdapterContract(adapter) {
  if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) {
    throw new Error('HostAdapter must be a non-null plain object');
  }

  if (typeof adapter.id !== 'string' || !adapter.id.trim()) {
    throw new Error('HostAdapter must declare a non-empty string id');
  }
  const normalizedId = adapter.id.trim().toLowerCase();
  if (adapter.id !== normalizedId || !HOST_ID_RE.test(normalizedId)) {
    throw new Error(`Invalid HostAdapter id "${adapter.id}" (must match ${HOST_ID_RE})`);
  }

  if (typeof adapter.name !== 'string' || !adapter.name.trim()) {
    throw new Error(`HostAdapter "${normalizedId}" must declare a non-empty string name`);
  }

  const caps = adapter.capabilities;
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
    throw new Error(`HostAdapter "${normalizedId}" must declare a capabilities object`);
  }

  const normalizedCaps = {};
  for (const [capKey, allowedValues] of Object.entries(HOST_CAPABILITY_ENUMS)) {
    const val = caps[capKey];
    if (typeof val !== 'string' || !allowedValues.includes(val)) {
      throw new Error(
        `HostAdapter "${normalizedId}" capabilities.${capKey}="${String(val)}" must be one of: ${allowedValues.join(', ')}`
      );
    }
    normalizedCaps[capKey] = val;
  }

  for (const methodName of REQUIRED_BASE_METHODS) {
    if (typeof adapter[methodName] !== 'function') {
      throw new Error(`HostAdapter "${normalizedId}" must implement ${methodName}()`);
    }
  }

  if (normalizedCaps.dispatchTransport === 'cli-session') {
    if (typeof adapter.createSession !== 'function') {
      throw new Error(
        `HostAdapter "${normalizedId}" with dispatchTransport="cli-session" must implement createSession()`
      );
    }
    if (typeof adapter.sendMessage !== 'function') {
      throw new Error(
        `HostAdapter "${normalizedId}" with dispatchTransport="cli-session" must implement sendMessage()`
      );
    }
  }

  if (adapter.checkDeliveries !== undefined && typeof adapter.checkDeliveries !== 'function') {
    throw new Error(`HostAdapter "${normalizedId}" checkDeliveries must be a function`);
  }

  if (normalizedCaps.livenessProbe === 'api') {
    if (typeof adapter.listSessions !== 'function') {
      throw new Error(
        `HostAdapter "${normalizedId}" with livenessProbe="api" must implement listSessions()`
      );
    }
  }

  if (normalizedCaps.receiptProbe === 'api') {
    if (typeof adapter.checkDeliveries !== 'function') {
      throw new Error(
        `HostAdapter "${normalizedId}" with receiptProbe="api" must implement checkDeliveries()`
      );
    }
  }

  for (const methodName of ['archiveSession', 'deleteSession', 'getSessionStatus']) {
    if (adapter[methodName] !== undefined && typeof adapter[methodName] !== 'function') {
      throw new Error(`HostAdapter "${normalizedId}" ${methodName} must be a function`);
    }
  }

  if (normalizedCaps.sessionCleanup === 'archive-and-delete') {
    for (const methodName of ['archiveSession', 'deleteSession', 'getSessionStatus']) {
      if (typeof adapter[methodName] !== 'function') {
        throw new Error(
          `HostAdapter "${normalizedId}" with sessionCleanup="archive-and-delete" must implement ${methodName}()`
        );
      }
    }
  } else if (normalizedCaps.sessionCleanup === 'archive-only') {
    for (const methodName of ['archiveSession', 'getSessionStatus']) {
      if (typeof adapter[methodName] !== 'function') {
        throw new Error(
          `HostAdapter "${normalizedId}" with sessionCleanup="archive-only" must implement ${methodName}()`
        );
      }
    }
  }

  return {
    ...adapter,
    id: normalizedId,
    name: adapter.name.trim(),
    capabilities: Object.freeze(normalizedCaps),
  };
}

/**
 * Static registry of host runtime adapters.
 */
export class HostAdapterRegistry {
  constructor() {
    this.adapters = new Map();
  }

  register(adapter) {
    const validated = validateHostAdapterContract(adapter);
    this.adapters.set(validated.id, validated);
    return validated;
  }

  get(hostId) {
    const id = String(hostId || '').trim().toLowerCase();
    if (!id || !HOST_ID_RE.test(id)) return null;
    return this.adapters.get(id) || null;
  }

  listMeta() {
    return Array.from(this.adapters.values()).map((adapter) => ({
      id: adapter.id,
      name: adapter.name,
      capabilities: { ...adapter.capabilities },
    }));
  }

  listAdapters() {
    return Array.from(this.adapters.values());
  }

  resolveActive(env = process.env) {
    const source = env && typeof env === 'object' ? env : {};
    const rawHostId = source.GTD_HOST_ID;
    const trimmed = rawHostId === undefined || rawHostId === null ? '' : String(rawHostId).trim();
    const targetId = trimmed ? trimmed.toLowerCase() : DEFAULT_HOST_ID;
    const registered = Array.from(this.adapters.keys());

    if (!HOST_ID_RE.test(targetId) || !this.adapters.has(targetId)) {
      throw new Error(
        `Unknown or unsupported GTD_HOST_ID "${trimmed || targetId}". Registered hosts: ${registered.join(', ') || 'none'}`
      );
    }

    return this.adapters.get(targetId);
  }
}

const defaultRegistry = new HostAdapterRegistry();

export function getDefaultHostRegistry() {
  return defaultRegistry;
}

export function registerHostAdapter(adapter, registry = defaultRegistry) {
  return registry.register(adapter);
}

export function getHostAdapter(hostId, registry = defaultRegistry) {
  return registry.get(hostId);
}

export function listHostAdapters(registry = defaultRegistry) {
  return registry.listMeta();
}

export function getHostAdapters(registry = defaultRegistry) {
  return registry.listAdapters();
}

export function resolveActiveHostAdapter(env = process.env, registry = defaultRegistry) {
  return registry.resolveActive(env);
}
