import { getPluginVersion, buildHostInfo } from '../shared/operations.mjs';
import { getDataDir, getToolchainStatus } from '../shared/paths.mjs';
import { getDefaultHostRegistry, listHostAdapters } from '../shared/hosts/index.mjs';
import {
  capturePreThinClientSidecarSnapshot,
  stopPreThinClientSidecarSafely,
} from './thin-client-sidecar-stop.mjs';
import { hasControlClientPairing, isThinClientConfig, normalizeScopeMappingEntry } from '../shared/cluster/discovery-config.mjs';
import { parseScopeKey, resolveScopeComponents } from '../shared/scope-key.mjs';
import { resolveApprovalMode } from '../shared/approval-mode.mjs';
import { applyGlobalConfigPatch, loadConfig, resolveEphemeralSessionCleanup, saveConfig, withConfigLock } from '../shared/config.mjs';
import { listChannelProviders } from '../shared/channels/index.mjs';
import { CLUSTER_ROLES, VALID_CLUSTER_ROLES, sanitizeConflictText } from '../shared/cluster/epoch-guard.mjs';
import { normalizeFencedAt, normalizeGuardConflict } from '../client/control-client-headers.mjs';
import { projectClientEphemeralLists } from './client-ephemeral-projection.mjs';

const ALLOWED_THIN_CLIENT_CONFIG_KEYS = new Set(['controlClient', 'controlServer']);

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function pickPlainObject(...candidates) {
  for (const c of candidates) {
    if (isPlainObject(c)) return c;
  }
  return null;
}

function pickArray(...candidates) {
  for (const c of candidates) {
    if (Array.isArray(c)) return c;
  }
  return null;
}

function sanitizeRepoApprovalStatesMap(rawMap) {
  if (!isPlainObject(rawMap)) return {};
  const out = {};
  for (const [scopeKey, entry] of Object.entries(rawMap)) {
    const cleanKey = String(scopeKey || '').trim();
    if (!cleanKey || cleanKey === '__proto__' || cleanKey === 'constructor' || cleanKey === 'prototype') continue;
    if (!isPlainObject(entry)) continue;
    out[cleanKey] = {
      approvalMode: resolveApprovalMode(entry.approvalMode),
      allowSingleAccount: entry.allowSingleAccount === true,
      isSingleAccountRepo: entry.isSingleAccountRepo === true,
      singleAccountReason: typeof entry.singleAccountReason === 'string' ? entry.singleAccountReason : '',
      hardFloorItems: Array.isArray(entry.hardFloorItems)
        ? entry.hardFloorItems.filter((item) => typeof item === 'string')
        : [],
    };
  }
  return out;
}

function sanitizeLocalScopeMappings(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < raw.length; i += 1) {
    let norm;
    try {
      norm = normalizeScopeMappingEntry(raw[i], i);
    } catch (err) {
      if (process.env.GTD_DEBUG === '1') {
        console.warn('[client-state] dropped invalid scopeMapping entry:', err?.message || err);
      }
      continue;
    }
    const dedupKey = `${norm.clusterId}\0${norm.remoteScopeKey}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(norm);
  }
  return out;
}

function sanitizeLocalControlClient(raw) {
  if (!isPlainObject(raw)) {
    return {
      discoveryMode: 'lan',
      manualUrl: '',
      expectedPubKeyFp: '',
      registryUrl: '',
      remoteDispatchEnabled: true,
      scopeMappings: [],
    };
  }
  return {
    discoveryMode: String(raw.discoveryMode || 'lan').trim() || 'lan',
    manualUrl: String(raw.manualUrl || '').trim(),
    expectedPubKeyFp: String(raw.expectedPubKeyFp || '').trim(),
    registryUrl: String(raw.registryUrl || '').trim(),
    remoteDispatchEnabled: raw.remoteDispatchEnabled !== false,
    scopeMappings: sanitizeLocalScopeMappings(raw.scopeMappings),
  };
}

function sanitizeLocalControlServer(raw) {
  if (!isPlainObject(raw)) {
    return { enabled: false, host: '127.0.0.1', port: 0, displayName: '' };
  }
  return {
    enabled: Boolean(raw.enabled),
    host: String(raw.host || '127.0.0.1'),
    port: Number(raw.port ?? 0),
    displayName: String(raw.displayName || ''),
  };
}

function projectSanitizedLocalRepos(rawRepos) {
  if (!Array.isArray(rawRepos)) return [];
  const out = [];
  const seen = new Set();
  for (const r of rawRepos) {
    if (!isPlainObject(r)) continue;
    let scope = null;
    try {
      scope = resolveScopeComponents(r);
    } catch {
      scope = null;
    }
    const rawSk = String(r.scopeKey || '').trim();
    const parsedSk = rawSk ? parseScopeKey(rawSk) : null;
    const scopeKey = parsedSk?.scopeKey || scope?.scopeKey || '';
    if (!scopeKey || seen.has(scopeKey)) continue;
    seen.add(scopeKey);
    const gitHost = parsedSk?.gitHost || scope?.gitHost || String(r.gitHost || '').trim().toLowerCase();
    const repo = parsedSk?.repo || scope?.repo || String(r.repo || '').trim().toLowerCase();
    const accountId = parsedSk?.accountId || scope?.accountId || String(r.accountId || 'default').trim().toLowerCase();
    const rawGhAcct = String(r.githubAccountId || '').trim();
    out.push({
      scopeKey,
      gitHost,
      repo,
      accountId,
      enabled: r.enabled !== false,
      hasLocalPath: Boolean(String(r.localPath || '').trim()),
      hasGithubAccount: Boolean(rawGhAcct && rawGhAcct.toLowerCase() !== 'default'),
    });
  }
  return out;
}

export { isThinClientConfig };

/**
 * Project Thin Client runtime state into the UI state payload using Center's authoritative
 * projection (`cs.config` / `cs.directory` / `cs.snapshot` / `cs.scope`) without falling back
 * to stale local `config.json` fields or touching local SQLite.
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
  const controlOnline = connectionState === 'online';
  const readonlySnapshot =
    cs.readonlySnapshot !== undefined ? Boolean(cs.readonlySnapshot) : !controlOnline;
  const lastSyncedAt = Number(cs.lastSyncedAt || 0);
  const offlineReason = String(
    cs.offlineReason || (!controlOnline ? 'CONTROL_UNREACHABLE' : '')
  );
  const hostRuntimes = Array.isArray(cs.hostRuntimes) ? cs.hostRuntimes : [];
  const networkDiagnostics = Array.isArray(cs.networkDiagnostics) ? cs.networkDiagnostics : [];
  const snapshot = isPlainObject(cs.snapshot) ? cs.snapshot : {};
  const directory = isPlainObject(cs.directory) ? cs.directory : {};
  const hasScope = isPlainObject(cs.scope);
  const scope = hasScope ? cs.scope : {};
  const authConfig = isPlainObject(cs.config)
    ? cs.config
    : isPlainObject(snapshot.config)
      ? snapshot.config
      : {};

  let effectiveHostAdapter = hostAdapter;
  if (!effectiveHostAdapter) {
    try {
      effectiveHostAdapter = getDefaultHostRegistry().resolveActive(process.env);
    } catch {
      effectiveHostAdapter = null;
    }
  }

  // Local cfg is strictly limited to cluster connection settings (controlClient/controlServer).
  const localControlClient = sanitizeLocalControlClient(cfg?.controlClient);
  const localControlServer = sanitizeLocalControlServer(
    isPlainObject(cfg?.controlServer) ? cfg.controlServer : snapshot.controlServer
  );

  const repos = pickArray(directory.repos, authConfig.repos, cs.repos, snapshot.repos) || [];
  const subscriptions =
    pickArray(scope.subscriptions, authConfig.subscriptions, cs.subscriptions, snapshot.subscriptions) || [];
  const githubAccounts =
    pickArray(directory.githubAccounts, authConfig.githubAccounts, cs.githubAccounts, snapshot.githubAccounts) || [];
  const channelAccounts =
    pickArray(directory.channelAccounts, authConfig.channelAccounts, cs.channelAccounts, snapshot.channelAccounts) || [];
  const rawDispatchEnabled =
    directory.dispatchEnabled ?? authConfig.dispatchEnabled ?? cs.dispatchEnabled ?? snapshot.dispatchEnabled;
  const rawPollInterval =
    directory.pollIntervalSec ?? authConfig.pollIntervalSec ?? cs.pollIntervalSec ?? snapshot.pollIntervalSec;
  const rawChannelPollInterval =
    directory.channelPollIntervalSec ??
    authConfig.channelPollIntervalSec ??
    cs.channelPollIntervalSec ??
    snapshot.channelPollIntervalSec;
  const rawEphemeralSessionCleanup =
    directory.ephemeralSessionCleanup ??
    authConfig.ephemeralSessionCleanup ??
    cs.ephemeralSessionCleanup ??
    snapshot.ephemeralSessionCleanup;

  const config = {
    ...authConfig,
    repos,
    subscriptions,
    dispatchEnabled: Boolean(rawDispatchEnabled),
    pollIntervalSec: Number(rawPollInterval ?? 60),
    channelPollIntervalSec: Number(rawChannelPollInterval ?? 3),
    ephemeralSessionCleanup: resolveEphemeralSessionCleanup(rawEphemeralSessionCleanup),
    githubAccounts,
    channelAccounts,
    controlClient: localControlClient,
    controlServer: localControlServer,
  };

  const explicitConfiguredScopes = pickArray(
    directory.configuredScopeKeys,
    cs.configuredScopeKeys,
    snapshot.configuredScopeKeys
  );
  const configuredScopeKeys = explicitConfiguredScopes
    ? explicitConfiguredScopes
    : repos.map((r) => String(r?.scopeKey || '').trim()).filter(Boolean);

  // Thin Client never fakes a local sidecar PID; sidecar status reflects Control connectivity & Center health.
  const rawSidecar = pickPlainObject(directory.sidecar, cs.sidecar, snapshot.sidecar);
  const sidecar = !controlOnline
    ? {
        running: false,
        status: 'control_offline',
        lastTickAt: lastSyncedAt,
        lastError: offlineReason,
        updatedAt: lastSyncedAt,
        stale: true,
      }
    : rawSidecar
      ? {
          running: Boolean(rawSidecar.running),
          status: String(rawSidecar.status || 'ok'),
          lastTickAt: Number(rawSidecar.lastTickAt || 0),
          lastError: String(rawSidecar.lastError || ''),
          updatedAt: Number(rawSidecar.updatedAt || 0),
          stale: Boolean(rawSidecar.stale),
        }
      : {
          running: true,
          status: 'ok',
          lastTickAt: lastSyncedAt,
          lastError: offlineReason,
          updatedAt: lastSyncedAt,
          stale: false,
        };

  const rawAuth = pickPlainObject(directory.auth, cs.auth, snapshot.auth);
  const auth = rawAuth
    ? {
        ok: Boolean(rawAuth.ok),
        login: String(rawAuth.login || ''),
        ...(rawAuth.name ? { name: String(rawAuth.name) } : {}),
        error: String(rawAuth.error || ''),
        ...(rawAuth.code ? { code: String(rawAuth.code) } : {}),
        ...(rawAuth.accountId ? { accountId: String(rawAuth.accountId) } : {}),
        ...(rawAuth.checkedAt !== undefined ? { checkedAt: Number(rawAuth.checkedAt || 0) } : {}),
      }
    : { ok: false, login: '', error: '' };

  const channelInboxItems =
    pickArray(scope.channelInboxItems, cs.channelInboxItems, snapshot.channelInboxItems) || [];
  const rawInboxSummary = pickPlainObject(
    scope.channelInboxSummary,
    cs.channelInboxSummary,
    snapshot.channelInboxSummary
  );
  const channelInboxSummary = rawInboxSummary
    ? {
        pendingCount: Number(rawInboxSummary.pendingCount || 0),
        waitingTargetCount: Number(rawInboxSummary.waitingTargetCount || 0),
        failedCount: Number(rawInboxSummary.failedCount || 0),
        blockedHopCount: Number(rawInboxSummary.blockedHopCount || 0),
        items: Array.isArray(rawInboxSummary.items) ? rawInboxSummary.items : channelInboxItems,
      }
    : {
        pendingCount: 0,
        waitingTargetCount: 0,
        failedCount: 0,
        blockedHopCount: 0,
        items: channelInboxItems,
      };

  const rawDepSummary = pickPlainObject(
    scope.dependencySummary,
    cs.dependencySummary,
    snapshot.dependencySummary
  );
  const dependencySummary = rawDepSummary
    ? {
        readyCount: Number(rawDepSummary.readyCount || 0),
        blockedCount: Number(rawDepSummary.blockedCount || 0),
        cycleCount: Number(rawDepSummary.cycleCount || 0),
        cycles: Array.isArray(rawDepSummary.cycles) ? rawDepSummary.cycles : [],
        blockedTasks: Array.isArray(rawDepSummary.blockedTasks) ? rawDepSummary.blockedTasks : [],
        cycleTasks: Array.isArray(rawDepSummary.cycleTasks) ? rawDepSummary.cycleTasks : [],
        ...(typeof rawDepSummary.strictPriorityBarrier === 'boolean'
          ? { strictPriorityBarrier: rawDepSummary.strictPriorityBarrier }
          : {}),
        ...(rawDepSummary.warning ? { warning: String(rawDepSummary.warning) } : {}),
      }
    : {
        readyCount: 0,
        blockedCount: 0,
        cycleCount: 0,
        cycles: [],
        blockedTasks: [],
        cycleTasks: [],
      };

  const rawPause = pickPlainObject(cs.sidecarPause, snapshot.sidecarPause);
  const activeScopeKey = String(scope.scopeKey || cs.activeScopeKey || cs.scopeKey || '');
  const { ephemeralSpecialists, ephemeralReceipts } = projectClientEphemeralLists({
    cs,
    scope,
    snapshot,
    repos,
    configuredScopeKeys,
  });
  const controlEpoch = Number(cs.controlEpoch || snapshot.controlEpoch || 0);
  // In Thin Client mode, these 5 ClusterGuardState fields project remote Center's authoritative guard state (never reading local SQLite).
  const rawClusterRole = cs.clusterRole !== undefined ? cs.clusterRole : snapshot.clusterRole;
  const clusterRole =
    typeof rawClusterRole === 'string' && VALID_CLUSTER_ROLES.has(rawClusterRole)
      ? rawClusterRole
      : CLUSTER_ROLES.CENTER;
  const rawMaxKnownEpoch = cs.maxKnownEpoch !== undefined ? cs.maxKnownEpoch : snapshot.maxKnownEpoch;
  const maxKnownEpoch =
    typeof rawMaxKnownEpoch === 'number' && Number.isSafeInteger(rawMaxKnownEpoch) && rawMaxKnownEpoch >= 0
      ? Math.max(controlEpoch, rawMaxKnownEpoch)
      : controlEpoch;
  const isCenterRole = clusterRole === CLUSTER_ROLES.CENTER;
  const rawFencedReason = cs.fencedReason !== undefined ? cs.fencedReason : snapshot.fencedReason;
  const fencedReason = isCenterRole
    ? ''
    : rawFencedReason !== undefined && rawFencedReason !== null
      ? sanitizeConflictText(rawFencedReason)
      : '';
  const rawConflict = cs.conflict !== undefined ? cs.conflict : snapshot.conflict;
  const conflict = isCenterRole ? null : normalizeGuardConflict(rawConflict);
  const rawFencedAt = cs.fencedAt !== undefined ? cs.fencedAt : snapshot.fencedAt;
  const fencedAt = isCenterRole ? null : normalizeFencedAt(rawFencedAt);

  return {
    version: String(cs.version || snapshot.version || getPluginVersion()),
    schemaVersion: Number(cs.schemaVersion ?? snapshot.schemaVersion ?? 0),
    controlMode: 'thin-client',
    connectionState,
    controlOnline,
    readonlySnapshot,
    lastSyncedAt,
    offlineReason,
    localNodeId: String(cs.localNodeId || snapshot.localNodeId || ''),
    clusterId: String(cs.clusterId || snapshot.clusterId || ''),
    centerNodeId: String(cs.centerNodeId || snapshot.centerNodeId || ''),
    centerHostId: cs.centerHostId !== undefined ? String(cs.centerHostId || '') : String(snapshot.centerHostId || ''),
    controlNodeId: String(cs.centerNodeId || snapshot.centerNodeId || ''),
    controlEpoch,
    clusterRole,
    maxKnownEpoch,
    fencedReason,
    conflict,
    fencedAt,
    activeScopeKey,
    ...(activeScopeKey ? { scopeKey: activeScopeKey } : {}),
    scope: hasScope ? { scopeKey: String(scope.scopeKey || activeScopeKey || '') } : null,
    scopeResyncing: Boolean(cs.scopeResyncing),
    scopeError: String(cs.scopeError || ''),
    directoryHash: String(directory.directoryHash || cs.directoryHash || snapshot.directoryHash || ''),
    hostRuntimes,
    availableHostAdapters: listHostAdapters(),
    networkDiagnostics,
    discoveryDiagnostics: Array.isArray(cs.discoveryDiagnostics)
      ? cs.discoveryDiagnostics
      : networkDiagnostics,
    currentConversationId: String(
      currentConversationId || cs.currentConversationId || snapshot.currentConversationId || ''
    ),
    workspaceContext: workspaceContext ?? cs.workspaceContext ?? snapshot.workspaceContext ?? null,
    sessionRepo: String(cs.sessionRepo || snapshot.sessionRepo || ''),
    sessionScopeKey: String(cs.sessionScopeKey || snapshot.sessionScopeKey || ''),
    identifiedSession: cs.identifiedSession ?? snapshot.identifiedSession ?? null,
    factoryConfigDrift:
      pickPlainObject(scope.factoryConfigDrift, cs.factoryConfigDrift, snapshot.factoryConfigDrift) || {},
    conversationTitles:
      pickPlainObject(cs.conversationTitles, snapshot.conversationTitles) || {},
    lastBindEvent: cs.lastBindEvent ?? snapshot.lastBindEvent ?? null,
    config,
    localRepos: projectSanitizedLocalRepos(cfg?.repos),
    configuredScopeKeys,
    channelProviders:
      pickArray(directory.channelProviders, cs.channelProviders, snapshot.channelProviders) ||
      listChannelProviders(),
    channelAccountAvatars:
      pickPlainObject(directory.channelAccountAvatars, cs.channelAccountAvatars, snapshot.channelAccountAvatars) || {},
    channelCursors:
      pickArray(scope.channelCursors, cs.channelCursors, snapshot.channelCursors) || [],
    channelRuntimeStatus:
      pickPlainObject(scope.channelRuntimeStatus, cs.channelRuntimeStatus, snapshot.channelRuntimeStatus) || {},
    channelInboxItems,
    channelInboxSummary,
    channelPreview: scope.channelPreview ?? cs.channelPreview ?? snapshot.channelPreview ?? null,
    channelScopeGaps:
      pickPlainObject(directory.channelScopeGaps, cs.channelScopeGaps, snapshot.channelScopeGaps) || {},
    taskChannelThreads:
      pickArray(scope.taskChannelThreads, cs.taskChannelThreads, snapshot.taskChannelThreads) || [],
    pendingQuickReplyThreads:
      pickArray(scope.pendingQuickReplyThreads, cs.pendingQuickReplyThreads, snapshot.pendingQuickReplyThreads) || [],
    // Wave 1: these host-local / OAuth fields are not projected from Center and stay at safe empty defaults (no SQLite fallback).
    channelAppFactory: {},
    channelUserAuth: controlOnline
      ? pickPlainObject(directory.channelUserAuth, cs.channelUserAuth) || { slack: {} }
      : { slack: {} },
    channelOAuthStatus: null,
    localConversations: [],
    sidecar,
    sidecarPause: rawPause
      ? { paused: Boolean(rawPause.paused), lifecyclePaused: Boolean(rawPause.lifecyclePaused) }
      : { paused: false, lifecyclePaused: false },
    unconfirmedDeliveries: Number(cs.unconfirmedDeliveries ?? snapshot.unconfirmedDeliveries ?? 0),
    auth,
    githubAccountsAuth:
      pickPlainObject(directory.githubAccountsAuth, cs.githubAccountsAuth, snapshot.githubAccountsAuth) || {},
    identityMismatches:
      pickPlainObject(scope.identityMismatches, cs.identityMismatches, snapshot.identityMismatches) || {},
    syncStates: pickPlainObject(scope.syncStates, cs.syncStates, snapshot.syncStates) || {},
    tasks: pickArray(scope.tasks, cs.tasks, snapshot.tasks) || [],
    occupancies: pickArray(scope.occupancies, cs.occupancies, snapshot.occupancies) || [],
    dispatchLogs: pickArray(scope.dispatchLogs, cs.dispatchLogs, snapshot.dispatchLogs) || [],
    pendingRebinds: pickArray(scope.pendingRebinds, directory.pendingRebinds, cs.pendingRebinds, snapshot.pendingRebinds) || [],
    pendingPaneCount: Number(cs.pendingPaneCount ?? snapshot.pendingPaneCount ?? 0),
    agentStates: pickPlainObject(scope.agentStates, cs.agentStates, snapshot.agentStates) || {},
    syncSummary: pickPlainObject(scope.syncSummary, cs.syncSummary, snapshot.syncSummary) || {},
    ephemeralSpecialists,
    ephemeralReceipts,
    dependencySummary,
    repoApprovalStates: sanitizeRepoApprovalStatesMap(
      pickPlainObject(scope.repoApprovalStates, cs.repoApprovalStates, snapshot.repoApprovalStates)
    ),
    controlServer: localControlServer,
    controlRuntime: pickPlainObject(cs.controlRuntime, snapshot.controlRuntime),
    pairedPeersCount: Number(directory.pairedPeersCount ?? cs.pairedPeersCount ?? snapshot.pairedPeersCount ?? 0),
    ...(effectiveHostAdapter
      ? { hostInfo: buildHostInfo(effectiveHostAdapter) }
      : isPlainObject(snapshot.hostInfo)
        ? { hostInfo: snapshot.hostInfo }
        : {}),
    toolchain: pickPlainObject(cs.toolchain, snapshot.toolchain) || getToolchainStatus(),
  };
}

/**
 * Validate and persist a global config patch atomically under withConfigLock.
 */
export async function saveValidatedGlobalConfigPatch(patch, { nowMs = Date.now() } = {}) {
  let transitionedToThinClient = false;
  let preSnapshot = null;
  const saved = await withConfigLock(async () => {
    transitionedToThinClient = false;
    preSnapshot = null;
    const latest = loadConfig();
    const wasThinClient = isThinClientConfig(latest);
    let nextCfg = applyGlobalConfigPatch(latest, patch, { nowMs });
    if (nextCfg.controlServer?.enabled === true && hasControlClientPairing(nextCfg)) {
      throw new Error(
        'Cannot save controlClient pairing while controlServer.enabled is true; use ui_control_pair_accept or disable controlServer first.'
      );
    }
    const willBeThinClient = isThinClientConfig(nextCfg);
    if (willBeThinClient && patch?.dispatchEnabled === true) {
      throw new Error(
        'Cannot enable local dispatchEnabled while configured as a Thin Client; disconnect from Control Center first.'
      );
    }
    if (!wasThinClient && willBeThinClient) {
      transitionedToThinClient = true;
      preSnapshot = capturePreThinClientSidecarSnapshot(getDataDir());
      if (nextCfg.dispatchEnabled !== false) {
        nextCfg = applyGlobalConfigPatch(nextCfg, { dispatchEnabled: false }, { nowMs });
      }
    }
    return saveConfig(nextCfg);
  });
  return { saved, transitionedToThinClient, preSnapshot };
}

/**
 * Stop any panel-managed Sidecar after a config switch into Thin Client mode.
 */
export async function stopManagedSidecarOnThinClientTransition({
  dataDir = getDataDir(),
  expectedPairing = null,
  preSnapshot = null,
} = {}) {
  try {
    await stopPreThinClientSidecarSafely({
      dataDir,
      expectedPairing,
      preSnapshot,
    });
  } catch (err) {
    console.warn(
      '[sidecar] failed stopping managed Sidecar on Thin Client transition:',
      err?.message || err
    );
  }
}

/**
 * Persist Thin Client cluster connection changes (`controlClient` / `controlServer` only)
 * without modifying non-cluster settings or touching local SQLite.
 */
export async function saveThinClientConfigPatch({
  parsedParams,
  hostAdapter,
  currentConversationId = '',
  resolveThinClientState,
  detachActiveThinClient,
}) {
  const entries = Object.entries(isPlainObject(parsedParams) ? parsedParams : {}).filter(
    ([, val]) => val !== undefined
  );
  const disallowedKeys = entries
    .map(([key]) => key)
    .filter((key) => !ALLOWED_THIN_CLIENT_CONFIG_KEYS.has(key));
  if (disallowedKeys.length > 0) {
    throw Object.assign(
      new Error(
        `Thin Client config updates are restricted to controlClient/controlServer in Wave 1 (blocked keys: ${disallowedKeys.join(', ')})`
      ),
      { code: 'CONTROL_WRITE_PENDING', disallowedKeys }
    );
  }
  const allowedPatch = Object.fromEntries(entries);
  const nowMs = Date.now();
  const { saved, transitionedToThinClient, preSnapshot } = await saveValidatedGlobalConfigPatch(allowedPatch, { nowMs });
  if (transitionedToThinClient) {
    await stopManagedSidecarOnThinClientTransition({
      expectedPairing: saved.controlClient,
      preSnapshot,
    });
  }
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
