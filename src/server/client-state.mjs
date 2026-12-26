import { getPluginVersion, buildHostInfo } from '../shared/operations.mjs';
import { getToolchainStatus } from '../shared/paths.mjs';
import { getDefaultHostRegistry, listHostAdapters } from '../shared/hosts/index.mjs';
import { applyGlobalConfigPatch, loadConfig, saveConfig, withConfigLock } from '../shared/config.mjs';

/**
 * Determine whether a normalized config runs this host in Thin Client mode.
 */
export function isThinClientConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  if (cfg.controlServer?.enabled === true) return false;
  const cc = cfg.controlClient;
  if (!cc || typeof cc !== 'object') return false;
  return Boolean(
    String(cc.manualUrl || '').trim() ||
      String(cc.expectedPubKeyFp || '').trim()
  );
}

/**
 * Project Thin Client runtime state into the UI state payload without touching local SQLite.
 */
export function buildClientUiState({
  clientState = null,
  cfg = null,
  hostAdapter = null,
  currentConversationId = '',
  workspaceContext = null,
} = {}) {
  const cs = clientState && typeof clientState === 'object' ? clientState : {};
  const connectionState = cs.connectionState === 'online' ? 'online' : 'control_offline';
  const readonlySnapshot =
    cs.readonlySnapshot !== undefined ? Boolean(cs.readonlySnapshot) : connectionState !== 'online';
  const hostRuntimes = Array.isArray(cs.hostRuntimes) ? cs.hostRuntimes : [];
  const networkDiagnostics = Array.isArray(cs.networkDiagnostics) ? cs.networkDiagnostics : [];
  const snapshot = cs.snapshot && typeof cs.snapshot === 'object' ? cs.snapshot : {};
  const scope = cs.scope && typeof cs.scope === 'object' ? cs.scope : {};

  let effectiveHostAdapter = hostAdapter;
  if (!effectiveHostAdapter) {
    try {
      effectiveHostAdapter = getDefaultHostRegistry().resolveActive(process.env);
    } catch {
      effectiveHostAdapter = null;
    }
  }

  return {
    ...snapshot,
    version: snapshot.version || getPluginVersion(),
    controlMode: 'thin-client',
    connectionState,
    readonlySnapshot,
    lastSyncedAt: Number(cs.lastSyncedAt || 0),
    offlineReason: String(cs.offlineReason || (connectionState === 'control_offline' ? 'CONTROL_UNREACHABLE' : '')),
    centerNodeId: String(cs.centerNodeId || ''),
    controlNodeId: String(cs.centerNodeId || ''),
    controlEpoch: Number(cs.controlEpoch || 0),
    hostRuntimes,
    availableHostAdapters: listHostAdapters(),
    networkDiagnostics,
    discoveryDiagnostics: Array.isArray(cs.discoveryDiagnostics) ? cs.discoveryDiagnostics : networkDiagnostics,
    currentConversationId: String(currentConversationId || snapshot.currentConversationId || ''),
    workspaceContext: workspaceContext ?? snapshot.workspaceContext ?? null,
    config: cfg || snapshot.config || { repos: [], subscriptions: [], dispatchEnabled: false },
    configuredScopeKeys: Array.isArray(snapshot.configuredScopeKeys) ? snapshot.configuredScopeKeys : [],
    tasks: Array.isArray(scope.tasks) ? scope.tasks : Array.isArray(snapshot.tasks) ? snapshot.tasks : [],
    occupancies: Array.isArray(scope.occupancies)
      ? scope.occupancies
      : Array.isArray(snapshot.occupancies)
        ? snapshot.occupancies
        : [],
    dispatchLogs: Array.isArray(snapshot.dispatchLogs) ? snapshot.dispatchLogs : [],
    agentStates: snapshot.agentStates || {},
    syncSummary: snapshot.syncSummary || {},
    ...(effectiveHostAdapter ? { hostInfo: buildHostInfo(effectiveHostAdapter) } : {}),
    toolchain: snapshot.toolchain || getToolchainStatus(),
  };
}

/**
 * Persist global config changes on a Thin Client without touching local SQLite.
 */
export async function saveThinClientConfigPatch({
  parsedParams,
  hostAdapter,
  currentConversationId = '',
  resolveThinClientState,
  detachActiveThinClient,
}) {
  const nowMs = Date.now();
  const saved = await withConfigLock(async () => {
    const latest = loadConfig();
    return saveConfig(applyGlobalConfigPatch(latest, parsedParams, { nowMs }));
  });
  if (!isThinClientConfig(saved)) {
    await detachActiveThinClient();
    return { thinClient: false, saved, nowMs };
  }
  const nextClientState = await resolveThinClientState(saved);
  return {
    thinClient: true,
    saved,
    nowMs,
    state: buildClientUiState({
      clientState: nextClientState,
      cfg: saved,
      hostAdapter,
      currentConversationId,
    }),
  };
}
