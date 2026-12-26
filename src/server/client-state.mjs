import { getPluginVersion, buildHostInfo } from '../shared/operations.mjs';
import { getToolchainStatus } from '../shared/paths.mjs';
import { getDefaultHostRegistry, listHostAdapters } from '../shared/hosts/index.mjs';
import { applyGlobalConfigPatch, loadConfig, saveConfig, withConfigLock } from '../shared/config.mjs';
import { listChannelProviders } from '../shared/channels/index.mjs';

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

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
  const cs = isPlainObject(clientState) ? clientState : {};
  const connectionState = cs.connectionState === 'online' ? 'online' : 'control_offline';
  const readonlySnapshot =
    cs.readonlySnapshot !== undefined ? Boolean(cs.readonlySnapshot) : connectionState !== 'online';
  const lastSyncedAt = Number(cs.lastSyncedAt || 0);
  const offlineReason = String(
    cs.offlineReason || (connectionState === 'control_offline' ? 'CONTROL_UNREACHABLE' : '')
  );
  const hostRuntimes = Array.isArray(cs.hostRuntimes) ? cs.hostRuntimes : [];
  const networkDiagnostics = Array.isArray(cs.networkDiagnostics) ? cs.networkDiagnostics : [];
  const snapshot = isPlainObject(cs.snapshot) ? cs.snapshot : {};
  const scope = isPlainObject(cs.scope) ? cs.scope : {};

  let effectiveHostAdapter = hostAdapter;
  if (!effectiveHostAdapter) {
    try {
      effectiveHostAdapter = getDefaultHostRegistry().resolveActive(process.env);
    } catch {
      effectiveHostAdapter = null;
    }
  }

  const rawConfig = isPlainObject(cfg)
    ? cfg
    : isPlainObject(snapshot.config)
      ? snapshot.config
      : {};
  const config = {
    repos: [],
    subscriptions: [],
    dispatchEnabled: false,
    pollIntervalSec: 60,
    channelPollIntervalSec: 3,
    githubAccounts: [],
    channelAccounts: [],
    ...rawConfig,
  };

  // Thin Client never fakes a local sidecar PID; sidecar status mirrors Control connectivity.
  const sidecar = {
    running: connectionState === 'online',
    status: connectionState === 'online' ? 'ok' : 'control_offline',
    lastTickAt: lastSyncedAt,
    lastError: offlineReason,
    updatedAt: lastSyncedAt,
    stale: connectionState !== 'online',
  };

  const auth = isPlainObject(snapshot.auth)
    ? {
        ok: Boolean(snapshot.auth.ok),
        login: String(snapshot.auth.login || ''),
        error: String(snapshot.auth.error || ''),
      }
    : { ok: false, login: '', error: '' };

  const channelInboxItems = Array.isArray(scope.channelInboxItems)
    ? scope.channelInboxItems
    : Array.isArray(snapshot.channelInboxItems)
      ? snapshot.channelInboxItems
      : [];

  const channelInboxSummary = isPlainObject(snapshot.channelInboxSummary)
    ? {
        pendingCount: Number(snapshot.channelInboxSummary.pendingCount || 0),
        waitingTargetCount: Number(snapshot.channelInboxSummary.waitingTargetCount || 0),
        failedCount: Number(snapshot.channelInboxSummary.failedCount || 0),
        blockedHopCount: Number(snapshot.channelInboxSummary.blockedHopCount || 0),
        items: Array.isArray(snapshot.channelInboxSummary.items)
          ? snapshot.channelInboxSummary.items
          : channelInboxItems,
      }
    : {
        pendingCount: 0,
        waitingTargetCount: 0,
        failedCount: 0,
        blockedHopCount: 0,
        items: channelInboxItems,
      };

  const controlServer = isPlainObject(snapshot.controlServer)
    ? snapshot.controlServer
    : isPlainObject(config.controlServer)
      ? {
          enabled: Boolean(config.controlServer.enabled),
          host: String(config.controlServer.host || '127.0.0.1'),
          port: Number(config.controlServer.port ?? 0),
          displayName: String(config.controlServer.displayName || ''),
        }
      : { enabled: false, host: '127.0.0.1', port: 0, displayName: '' };

  return {
    ...snapshot,
    version: snapshot.version || getPluginVersion(),
    schemaVersion: Number(snapshot.schemaVersion ?? 0),
    controlMode: 'thin-client',
    connectionState,
    readonlySnapshot,
    lastSyncedAt,
    offlineReason,
    centerNodeId: String(cs.centerNodeId || ''),
    controlNodeId: String(cs.centerNodeId || ''),
    controlEpoch: Number(cs.controlEpoch || 0),
    hostRuntimes,
    availableHostAdapters: listHostAdapters(),
    networkDiagnostics,
    discoveryDiagnostics: Array.isArray(cs.discoveryDiagnostics)
      ? cs.discoveryDiagnostics
      : networkDiagnostics,
    currentConversationId: String(currentConversationId || snapshot.currentConversationId || ''),
    workspaceContext: workspaceContext ?? snapshot.workspaceContext ?? null,
    sessionRepo: String(snapshot.sessionRepo || ''),
    sessionScopeKey: String(snapshot.sessionScopeKey || ''),
    identifiedSession: snapshot.identifiedSession ?? null,
    factoryConfigDrift: isPlainObject(snapshot.factoryConfigDrift)
      ? snapshot.factoryConfigDrift
      : {},
    conversationTitles: isPlainObject(snapshot.conversationTitles)
      ? snapshot.conversationTitles
      : {},
    lastBindEvent: snapshot.lastBindEvent ?? null,
    config,
    configuredScopeKeys: Array.isArray(snapshot.configuredScopeKeys)
      ? snapshot.configuredScopeKeys
      : [],
    channelProviders: Array.isArray(snapshot.channelProviders)
      ? snapshot.channelProviders
      : listChannelProviders(),
    channelAccountAvatars: isPlainObject(snapshot.channelAccountAvatars)
      ? snapshot.channelAccountAvatars
      : {},
    channelCursors: Array.isArray(scope.channelCursors)
      ? scope.channelCursors
      : Array.isArray(snapshot.channelCursors)
        ? snapshot.channelCursors
        : [],
    channelRuntimeStatus: isPlainObject(scope.channelRuntimeStatus)
      ? scope.channelRuntimeStatus
      : isPlainObject(snapshot.channelRuntimeStatus)
        ? snapshot.channelRuntimeStatus
        : {},
    channelInboxItems,
    channelInboxSummary,
    channelPreview: snapshot.channelPreview ?? null,
    channelScopeGaps: isPlainObject(snapshot.channelScopeGaps) ? snapshot.channelScopeGaps : {},
    taskChannelThreads: Array.isArray(scope.taskChannelThreads)
      ? scope.taskChannelThreads
      : Array.isArray(snapshot.taskChannelThreads)
        ? snapshot.taskChannelThreads
        : [],
    pendingQuickReplyThreads: Array.isArray(scope.pendingQuickReplyThreads)
      ? scope.pendingQuickReplyThreads
      : Array.isArray(snapshot.pendingQuickReplyThreads)
        ? snapshot.pendingQuickReplyThreads
        : [],
    channelAppFactory: isPlainObject(snapshot.channelAppFactory) ? snapshot.channelAppFactory : {},
    channelUserAuth: isPlainObject(snapshot.channelUserAuth)
      ? snapshot.channelUserAuth
      : { slack: {} },
    channelOAuthStatus: snapshot.channelOAuthStatus ?? null,
    sidecar,
    sidecarPause: isPlainObject(snapshot.sidecarPause)
      ? {
          paused: Boolean(snapshot.sidecarPause.paused),
          lifecyclePaused: Boolean(snapshot.sidecarPause.lifecyclePaused),
        }
      : { paused: false, lifecyclePaused: false },
    unconfirmedDeliveries: Number(snapshot.unconfirmedDeliveries || 0),
    auth,
    githubAccountsAuth: isPlainObject(snapshot.githubAccountsAuth)
      ? snapshot.githubAccountsAuth
      : {},
    identityMismatches: isPlainObject(snapshot.identityMismatches)
      ? snapshot.identityMismatches
      : {},
    syncStates: isPlainObject(scope.syncStates)
      ? scope.syncStates
      : isPlainObject(snapshot.syncStates)
        ? snapshot.syncStates
        : {},
    tasks: Array.isArray(scope.tasks)
      ? scope.tasks
      : Array.isArray(snapshot.tasks)
        ? snapshot.tasks
        : [],
    occupancies: Array.isArray(scope.occupancies)
      ? scope.occupancies
      : Array.isArray(snapshot.occupancies)
        ? snapshot.occupancies
        : [],
    dispatchLogs: Array.isArray(snapshot.dispatchLogs) ? snapshot.dispatchLogs : [],
    pendingPaneCount: Number(snapshot.pendingPaneCount || 0),
    agentStates: isPlainObject(scope.agentStates)
      ? scope.agentStates
      : isPlainObject(snapshot.agentStates)
        ? snapshot.agentStates
        : {},
    syncSummary: isPlainObject(scope.syncSummary)
      ? scope.syncSummary
      : isPlainObject(snapshot.syncSummary)
        ? snapshot.syncSummary
        : {},
    dependencySummary: isPlainObject(scope.dependencySummary)
      ? scope.dependencySummary
      : isPlainObject(snapshot.dependencySummary)
        ? snapshot.dependencySummary
        : {
            readyCount: 0,
            blockedCount: 0,
            cycleCount: 0,
            cycles: [],
            blockedTasks: [],
            cycleTasks: [],
          },
    localConversations: Array.isArray(snapshot.localConversations)
      ? snapshot.localConversations
      : [],
    controlServer,
    controlRuntime: isPlainObject(snapshot.controlRuntime) ? snapshot.controlRuntime : null,
    pairedPeersCount: Number(snapshot.pairedPeersCount || 0),
    ...(effectiveHostAdapter
      ? { hostInfo: buildHostInfo(effectiveHostAdapter) }
      : isPlainObject(snapshot.hostInfo)
        ? { hostInfo: snapshot.hostInfo }
        : {}),
    toolchain: isPlainObject(snapshot.toolchain) ? snapshot.toolchain : getToolchainStatus(),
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
