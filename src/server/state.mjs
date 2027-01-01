import { collectProjectionPathPrefixes, sanitizeProjectionText } from '../control/state-projection.mjs';
import { buildAgentStatesForRepo } from '../shared/agent-state.mjs';
import { projectRepoApprovalStatesMap } from '../shared/approval-mode.mjs';
import { projectEphemeralSpecialists } from '../shared/ephemeral-specialist-state.mjs';
import {
  computeSlackScopeGap,
  listChannelProviders,
  readCachedAvatarDataUrl,
  getSafeSlackAppFactorySummary,
  getSafeSlackUserAuthSummary,
  normalizeQuickReplies,
} from '../shared/channels/index.mjs';
import { CLUSTER_ROLES, sanitizeConflictSummary } from '../shared/cluster/epoch-guard.mjs';
import { normalizeConversationId } from '../shared/config.mjs';
import { parseScopeKey, resolveScopeComponents } from '../shared/scope-key.mjs';
import { attachDependencyStateToTasks } from '../shared/dag.mjs';
import { getGhAuthCacheEntry } from '../shared/github-sync.mjs';
import { projectSanitizedPendingRebinds } from '../shared/operations/pending-rebinds.mjs';
import { resolveConversationScopeKey } from '../shared/operations/session.mjs';
import {
  buildChannelRuntimeSnapshot,
  buildHostInfo,
  getIdentifyNonceResult,
  getPluginVersion,
  getSidecarHealth,
  normalizeIdentifyNonce,
  readSchemaVersion,
  readSidecarPauseState,
  readUnconfirmedDeliveries,
  resolveConversationRepo,
} from '../shared/operations.mjs';
import { getToolchainStatus } from '../shared/paths.mjs';
import { listHostAdapters } from '../shared/hosts/index.mjs';
import { getDeskPreview, safeChannelText } from './channel-runtime.mjs';
import { buildClientUiState } from './client-state.mjs';
import { applyControlBindingProjection } from './control-binding-projection.mjs';
import {
  attachDecisionStateToTasks,
  detectWorkspaceContext as detectWorkspaceContextBase,
  extractCallConversationId as extractCallConversationIdBase,
  findConfiguredRepoSlug,
  resolveCallConversationIdentity as resolveCallConversationIdentityBase,
  resolveLocalPathForRepo as resolveLocalPathForRepoBase,
} from './mcp-utils.mjs';

const SESSIONS_SNAPSHOT_CACHE_TTL_MS = 2_500;
const TITLE_CACHE_TTL_MS = 20_000;

function parseClusterConflict(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.trim() || rawJson.trim() === '{}') return null;
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) return null;
    return sanitizeConflictSummary(parsed, Number.isFinite(Number(parsed.detectedAt)) ? Number(parsed.detectedAt) : NaN);
  } catch {
    return null;
  }
}

function resolveScopeKeyForConfiguredRepo(r) {
  return r?.scopeKey || resolveScopeComponents(r)?.scopeKey || '';
}

function inferConfiguredScopeKey(cfg, { scopeKey = '', repo = '', workspaceContext = null } = {}) {
  const repos = Array.isArray(cfg?.repos) ? cfg.repos : [];
  const direct = String(scopeKey || '').trim() || (parseScopeKey(String(repo || '').trim())?.scopeKey || '');
  if (direct) {
    const matched = repos.find((r) => resolveScopeKeyForConfiguredRepo(r) === direct);
    if (matched) return resolveScopeKeyForConfiguredRepo(matched);
    return direct;
  }
  const slug = String(repo || '').trim().toLowerCase();
  if (slug) {
    const matches = repos.filter((r) => String(r?.repo || '').trim().toLowerCase() === slug);
    if (matches.length === 1) return resolveScopeKeyForConfiguredRepo(matches[0]);
    if (matches.length >= 2 && workspaceContext?.localPath) {
      const wsLocal = String(workspaceContext.localPath).trim();
      const byPath = matches.filter((r) => String(r?.localPath || '').trim() === wsLocal);
      if (byPath.length === 1) return resolveScopeKeyForConfiguredRepo(byPath[0]);
    }
  }
  return '';
}

export function createStateRuntime({ hostAdapter, sidecarWatch, slackOAuthManager, server }) {
  let convTitlesCacheAt = 0;
  let sessionsSnapshotCacheAt = 0;
  let sessionsSnapshotCache = { available: false, sessions: [] };
  let sessionsSnapshotInFlight = null;

  function extractCallConversationId(extra, argConvId = '') {
    return extractCallConversationIdBase(extra, argConvId, hostAdapter);
  }

  function resolveCallConversationIdentity(db, extra, argConvId = '') {
    return resolveCallConversationIdentityBase(db, extra, argConvId, hostAdapter);
  }

  function detectWorkspaceContext(db, opts = {}) {
    return detectWorkspaceContextBase(db, {
      ...opts,
      hostAdapter,
      server,
    });
  }

  function resolveLocalPathForRepo(db, cfg, repoSlug, opts = {}) {
    return resolveLocalPathForRepoBase(db, cfg, repoSlug, {
      ...opts,
      server,
    });
  }

  async function resolveHostSessionsSnapshot(db, { forceRefresh = false } = {}) {
    if (hostAdapter.capabilities.livenessProbe !== 'api' || typeof hostAdapter.listSessions !== 'function') {
      return { available: false, sessions: [] };
    }
    const nowMs = Date.now();
    if (!forceRefresh && sessionsSnapshotCacheAt && nowMs - sessionsSnapshotCacheAt < SESSIONS_SNAPSHOT_CACHE_TTL_MS) {
      return sessionsSnapshotCache;
    }
    if (sessionsSnapshotInFlight) {
      return sessionsSnapshotInFlight;
    }
    sessionsSnapshotInFlight = (async () => {
      try {
        const res = await hostAdapter.listSessions({
          pageSize: 50,
          timeoutMs: 800,
          env: process.env,
          background: !forceRefresh,
        });
        const fetchedAt = Date.now();
        sessionsSnapshotCacheAt = fetchedAt;
        const list = Array.isArray(res?.sessions) ? res.sessions : [];
        if (res?.available !== true) {
          const unavailableSnap = { available: false, sessions: [] };
          sessionsSnapshotCache = unavailableSnap;
          return unavailableSnap;
        }
        const okSnap = { available: true, sessions: list };
        sessionsSnapshotCache = okSnap;
        convTitlesCacheAt = fetchedAt;
        if (db && list.length > 0) {
          const persisted = db.getKv('conversation_titles', {}) || {};
          let changed = false;
          const merged = { ...persisted };
          for (const c of list) {
            if (c?.id && c?.title && merged[c.id] !== c.title) {
              merged[c.id] = c.title;
              changed = true;
            }
          }
          if (changed) {
            db.setKv('conversation_titles', merged, fetchedAt);
          }
        }
        return okSnap;
      } catch {
        const failSnap = { available: false, sessions: [] };
        sessionsSnapshotCache = failSnap;
        sessionsSnapshotCacheAt = Date.now();
        return failSnap;
      } finally {
        sessionsSnapshotInFlight = null;
      }
    })();
    return sessionsSnapshotInFlight;
  }

  async function resolveConversationTitles(db, { forceRefresh = false } = {}) {
    const persisted = db.getKv('conversation_titles', {}) || {};
    const nowMs = Date.now();
    if (!forceRefresh && convTitlesCacheAt && nowMs - convTitlesCacheAt < TITLE_CACHE_TTL_MS) {
      return persisted;
    }
    if (hostAdapter.capabilities.livenessProbe !== 'api' || typeof hostAdapter.listSessions !== 'function') {
      return persisted;
    }
    await resolveHostSessionsSnapshot(db, { forceRefresh });
    return db.getKv('conversation_titles', {}) || persisted;
  }

  function registerPullOnlyPaneOwner(
    db,
    cfg,
    { conversationId = '', workspaceContext = null, sessionRepo = '', sessionScopeKey = '' } = {}
  ) {
    const convId = normalizeConversationId(conversationId);
    if (!convId) return '';
    let scopeKey = inferConfiguredScopeKey(cfg, {
      scopeKey: sessionScopeKey,
      repo: sessionRepo || workspaceContext?.repo || '',
      workspaceContext,
    });
    if (!scopeKey) {
      try {
        const repo = findConfiguredRepoSlug(cfg, sessionScopeKey || sessionRepo || workspaceContext?.repo || '');
        if (!repo) return '';
        const repoCfg = (cfg?.repos || []).find((r) => r.repo === repo);
        scopeKey = resolveScopeKeyForConfiguredRepo(repoCfg) || resolveScopeComponents({ repo })?.scopeKey || '';
      } catch {
        return '';
      }
    }
    if (!scopeKey) return '';
    const nodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
    const hostId = String(hostAdapter?.id || '').trim();
    db.registerActivePaneOwner(scopeKey, `conversation:${convId}`, {
      nodeId,
      hostId,
      conversationId: convId,
    });
    return parseScopeKey(scopeKey)?.repo || sessionRepo || '';
  }

  function buildUiState(
    db,
    cfg,
    {
      currentConversationId = '',
      workspaceContext = null,
      conversationTitles = null,
      sessionRepo = '',
      sessionScopeKey = '',
      identifiedSession = null,
      localConversations = null,
      livenessProbe = hostAdapter.capabilities.livenessProbe,
      livenessObservations = null,
      discoveryDiagnostics = null,
    } = {}
  ) {
    const resolvedSessionScopeKey =
      String(sessionScopeKey || '').trim() ||
      inferConfiguredScopeKey(cfg, { repo: sessionRepo, workspaceContext });
    const resolvedSessionRepo =
      String(sessionRepo || '').trim() || parseScopeKey(resolvedSessionScopeKey)?.repo || '';
    const nowMs = Date.now();
    registerPullOnlyPaneOwner(db, cfg, {
      conversationId: currentConversationId,
      workspaceContext,
      sessionRepo: resolvedSessionRepo,
      sessionScopeKey: resolvedSessionScopeKey,
    });
    db.reapExpiredOccupancy(nowMs);
    const sidecar = sidecarWatch.health(db, cfg, getSidecarHealth(db, { cfg }));
    const auth = getGhAuthCacheEntry(db) || { ok: false, login: '', error: '' };
    const configuredRepoList = Array.isArray(cfg.repos) ? cfg.repos : [];
    const configuredScopeKeys = new Set(
      configuredRepoList.map((r) => resolveScopeKeyForConfiguredRepo(r)).filter(Boolean)
    );
    const configuredAccountIds = new Set((cfg.githubAccounts || []).map((a) => a.id));
    const rawGithubAccountsAuth = db.getKv('gh_auth_cache_by_account', {}) || {};
    const githubAccountsAuth = {};
    if (rawGithubAccountsAuth && typeof rawGithubAccountsAuth === 'object') {
      for (const [key, entry] of Object.entries(rawGithubAccountsAuth)) {
        if ((key === 'default' || configuredAccountIds.has(key)) && entry && typeof entry === 'object') {
          githubAccountsAuth[key] = entry;
        }
      }
    }
    const rawIdentityMismatches = db.getKv('github_identity_mismatches', {}) || {};
    const identityMismatches = {};
    if (rawIdentityMismatches && typeof rawIdentityMismatches === 'object') {
      for (const r of configuredRepoList) {
        const sk = resolveScopeKeyForConfiguredRepo(r);
        if (sk && rawIdentityMismatches[sk] && typeof rawIdentityMismatches[sk] === 'object') {
          identityMismatches[sk] = rawIdentityMismatches[sk];
        }
      }
    }
    const rawTasks = configuredScopeKeys.size
      ? db.listRepoItems({ state: 'open', limit: 250 }).filter((t) => configuredScopeKeys.has(t.scope_key))
      : [];
    const tasks = attachDecisionStateToTasks(db, cfg, attachDependencyStateToTasks(db, rawTasks));
    const occupancies = configuredScopeKeys.size
      ? db.listActiveOccupancy({ nowMs }).filter((o) => configuredScopeKeys.has(o.scope_key))
      : [];
    const dispatchLogs = configuredScopeKeys.size
      ? db.listDispatchLogs({ limit: 80 }).filter((l) => configuredScopeKeys.has(l.scope_key))
      : [];
    const syncStates = {};
    for (const r of configuredRepoList) {
      const sk = resolveScopeKeyForConfiguredRepo(r);
      if (sk) {
        syncStates[sk] = db.getRepoSyncState(sk);
      }
    }

    const controlNodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
    const isPullOnly = hostAdapter.capabilities.dispatchTransport === 'pull-only';
    const pendingPaneCount = db.countPendingPaneDispatches({
      ...(resolvedSessionScopeKey ? { scopeKey: resolvedSessionScopeKey } : {}),
      targetNodeId: controlNodeId,
      targetHostId: hostAdapter.id,
      isControlLocal: true,
      ...(isPullOnly ? {} : { routeModes: ['active-pane'] }),
    });
    const hostRuntimes = typeof db?.listHostRuntimes === 'function' ? db.listHostRuntimes({ nowMs }) : [];
    const availableHostAdapters = listHostAdapters();
    const resolvedDiscoveryDiagnostics = Array.isArray(discoveryDiagnostics) ? discoveryDiagnostics : [];
    const { subIds, channelCursors, channelRuntimeStatus, channelInboxSummary } =
      buildChannelRuntimeSnapshot(db, cfg);

    const channelScopeGaps = {};
    const channelAccountAvatars = {};
    for (const acct of cfg.channelAccounts || []) {
      if (acct.provider === 'slack') {
        const gap = computeSlackScopeGap(acct.scopes);
        if (gap) {
          channelScopeGaps[acct.id] = gap;
        }
      }
      if (acct.avatarUrl) {
        const dataUrl = readCachedAvatarDataUrl(acct.avatarUrl);
        if (dataUrl) {
          channelAccountAvatars[acct.id] = dataUrl;
        }
      }
    }

    const taskChannelThreads = subIds.size
      ? db.listTaskChannelThreads({ limit: 500 }).filter((t) => subIds.has(t.subscription_id))
      : [];

    const pendingQuickReplySpecs = (cfg.subscriptions || [])
      .filter((sub) => {
        if (!sub || sub.enabled === false) return false;
        const ch = sub.humanChannel;
        if (!ch?.enabled || !ch.provider || !ch.accountId || !ch.channelId) return false;
        const sk = sub.scopeKey || resolveScopeComponents(sub)?.scopeKey || '';
        return !configuredScopeKeys.size || !sk || configuredScopeKeys.has(sk);
      })
      .map((sub) => ({
        subscriptionId: sub.id,
        provider: sub.humanChannel.provider,
        channelId: sub.humanChannel.channelId,
        channelName: sub.humanChannel.channelName || sub.humanChannel.channelId,
        repo: sub.repo,
        scopeKey: sub.scopeKey || resolveScopeComponents(sub)?.scopeKey || '',
      }));

    const pendingQuickReplyThreads =
      pendingQuickReplySpecs.length > 0 && typeof db?.listPendingQuickReplyThreads === 'function'
        ? db
            .listPendingQuickReplyThreads({
              subscriptionSpecs: pendingQuickReplySpecs,
              perChannelLimit: 100,
              limit: 100,
            })
            .map((entry) => ({
              ...entry,
              options: normalizeQuickReplies((entry.options || []).map((opt) => safeChannelText(opt))),
              textPreview: safeChannelText(entry.textPreview || ''),
            }))
            .filter((entry) => entry.options.length >= 2)
        : [];

    const rawSyncStore = db.getKv('factory_config_sync', {});
    const factoryConfigDrift = {};
    if (rawSyncStore && typeof rawSyncStore === 'object') {
      for (const r of configuredRepoList) {
        const sk = resolveScopeKeyForConfiguredRepo(r);
        if (sk && rawSyncStore[sk] && typeof rawSyncStore[sk] === 'object') {
          factoryConfigDrift[sk] = rawSyncStore[sk];
        }
      }
    }

    const queuedBusyLogs = configuredScopeKeys.size
      ? db.listQueuedBusyDispatches('', 200).filter((l) => configuredScopeKeys.has(l.scope_key))
      : [];
    const inboxItemsForAgents = subIds.size
      ? db
          .listChannelInboxItems({
            statuses: ['pending', 'waiting_target', 'claimed', 'queued', 'started'],
            limit: 200,
          })
          .filter((i) => subIds.has(i.subscription_id))
      : [];
    const agentStates = {};
    const syncSummary = {};
    const resolvedObservations =
      livenessObservations ?? (db ? db.getKv('lease_liveness_observations', {}) : {}) ?? {};
    for (const r of configuredRepoList) {
      const sk = resolveScopeKeyForConfiguredRepo(r);
      if (!sk) continue;
      const res = buildAgentStatesForRepo({
        db,
        cfg,
        scopeKey: sk,
        repo: r.repo,
        subscriptions: cfg.subscriptions || [],
        tasks,
        occupancies,
        dispatchLogs,
        queuedBusyLogs,
        channelInboxItems: inboxItemsForAgents,
        channelCursors,
        channelRuntimeStatus,
        syncState: syncStates[sk],
        sidecar,
        localConversations: Array.isArray(localConversations) ? localConversations : [],
        livenessProbe,
        livenessObservations: resolvedObservations,
        nowMs,
      });
      agentStates[sk] = res.agents;
      syncSummary[sk] = res.syncSummary;
    }

    const rt = typeof db?.getKv === 'function' ? db.getKv('control_runtime', null) : null;
    const controlRuntime = rt && typeof rt === 'object' && !Array.isArray(rt) ? {
      listening: Boolean(rt.listening), url: String(rt.url || ''), host: String(rt.host || ''),
      port: Number(rt.port ?? 0), pid: rt.pid != null ? Number(rt.pid) : null,
      mode: String(rt.mode || ''), nodeId: String(rt.nodeId || ''),
      instanceBootId: String(rt.instanceBootId || ''), pubKeyFp: String(rt.pubKeyFp || ''),
      displayName: String(rt.displayName || ''), lastError: String(rt.lastError || ''),
      ...(rt.startedAt != null ? { startedAt: Number(rt.startedAt) } : {}),
      ...(rt.updatedAt != null ? { updatedAt: Number(rt.updatedAt) } : {}),
    } : null;
    const cs = cfg?.controlServer || {};
    const controlServer = { enabled: Boolean(cs.enabled), host: String(cs.host || '127.0.0.1'), port: Number(cs.port ?? 0), displayName: String(cs.displayName || '') };
    const clusterState = typeof db?.getClusterState === 'function' ? db.getClusterState() : null;
    const pairedPeersCount = typeof db?.listTrustedPeers === 'function' ? db.listTrustedPeers().length : 0;
    const extraPrefixes = collectProjectionPathPrefixes(db?.conn || db, '', cfg);
    const pendingRebinds = projectSanitizedPendingRebinds(db, {
      scopeKey: resolvedSessionScopeKey,
      allowedScopeKeys: configuredScopeKeys,
      centerNodeId: controlNodeId,
      senderNodeId: controlNodeId,
      allowStandaloneLocal: !controlNodeId,
      sanitizeReasonFn: (text) => sanitizeProjectionText(text, { extraPrefixes }),
    });

    return projectEphemeralSpecialists(applyControlBindingProjection({
      version: getPluginVersion(),
      schemaVersion: readSchemaVersion(db),
      config: cfg,
      configuredScopeKeys: Array.from(configuredScopeKeys),
      currentConversationId,
      workspaceContext,
      sessionRepo: resolvedSessionRepo,
      sessionScopeKey: resolvedSessionScopeKey,
      identifiedSession,
      factoryConfigDrift,
      conversationTitles: conversationTitles || db.getKv('conversation_titles', {}) || {},
      lastBindEvent: db.getKv('last_bind_event', null),
      channelProviders: listChannelProviders(),
      channelAccountAvatars,
      channelCursors,
      channelRuntimeStatus,
      channelInboxSummary,
      channelPreview: getDeskPreview(db, cfg, resolvedSessionScopeKey || resolvedSessionRepo),
      channelScopeGaps,
      taskChannelThreads,
      pendingQuickReplyThreads,
      channelAppFactory: {
        slack: getSafeSlackAppFactorySummary({ db, cfg }),
      },
      channelUserAuth: {
        slack: getSafeSlackUserAuthSummary(),
      },
      channelOAuthStatus: slackOAuthManager.getStatus(),
      sidecar,
      sidecarPause: readSidecarPauseState(db),
      unconfirmedDeliveries: readUnconfirmedDeliveries(db),
      auth,
      githubAccountsAuth,
      identityMismatches,
      hostInfo: buildHostInfo(hostAdapter),
      toolchain: getToolchainStatus(),
      syncStates,
      tasks,
      occupancies,
      dispatchLogs,
      pendingPaneCount,
      controlNodeId,
      clusterId: String(clusterState?.clusterId || ''),
      controlEpoch: clusterState ? Number(clusterState.controlEpoch || 1) : 0,
      clusterRole: String(clusterState?.clusterRole || CLUSTER_ROLES.CENTER),
      maxKnownEpoch: clusterState ? Number(clusterState.maxKnownEpoch ?? clusterState.controlEpoch ?? 1) : 0,
      fencedReason: String(clusterState?.fencedReason || ''),
      conflict: parseClusterConflict(clusterState?.conflictJson),
      fencedAt: clusterState?.fencedAt ?? null,
      controlServer,
      controlRuntime,
      pairedPeersCount,
      hostRuntimes,
      availableHostAdapters,
      discoveryDiagnostics: resolvedDiscoveryDiagnostics,
      agentStates,
      syncSummary,
      pendingRebinds,
      repoApprovalStates: projectRepoApprovalStatesMap(cfg),
    }, db, { centerHostId: hostAdapter?.id || '' }), {
      db,
      cfg,
      centerHostId: hostAdapter?.id || '',
      extraPrefixes,
      nowMs,
    });
  }

  async function buildStateForCall(db, cfg, extra, overrides = {}) {
    if (overrides.clientState) {
      return buildClientUiState({
        clientState: overrides.clientState,
        cfg,
        hostAdapter,
        currentConversationId: overrides.currentConversationId ?? extractCallConversationId(extra),
        workspaceContext: overrides.workspaceContext ?? null,
      });
    }
    const identifyNonce =
      overrides.identifyNonce !== undefined
        ? normalizeIdentifyNonce(overrides.identifyNonce)
        : normalizeIdentifyNonce(extra?._gtdIdentifyNonce || '');
    const identifiedSession =
      overrides.identifiedSession !== undefined
        ? overrides.identifiedSession
        : identifyNonce
          ? getIdentifyNonceResult(db, identifyNonce)
          : null;
    const currentConversationId =
      overrides.currentConversationId !== undefined
        ? normalizeConversationId(overrides.currentConversationId)
        : extractCallConversationId(extra) ||
          normalizeConversationId(identifiedSession?.conversationId || '');
    let workspaceContext =
      overrides.workspaceContext !== undefined
        ? overrides.workspaceContext
        : await detectWorkspaceContext(db, {
            extra,
            conversationId: currentConversationId,
            allowGlobalFallback: false,
          });
    if (!workspaceContext && identifiedSession?.localPath) {
      workspaceContext = {
        localPath: identifiedSession.localPath,
        repo: identifiedSession.repo || '',
        hasFactoryConfig: Boolean(identifiedSession.hasFactoryConfig),
        factoryConfigPath: identifiedSession.factoryConfigPath || '',
        detectedAt: Number(identifiedSession.identifiedAt || Date.now()),
      };
    }
    const sessionScopeKey =
      overrides.sessionScopeKey !== undefined
        ? String(overrides.sessionScopeKey || '').trim()
        : currentConversationId
          ? resolveConversationScopeKey(db, cfg, currentConversationId, { workspaceContext })
          : '';
    const sessionRepo =
      overrides.sessionRepo !== undefined
        ? overrides.sessionRepo
        : parseScopeKey(sessionScopeKey)?.repo ||
          (currentConversationId
            ? resolveConversationRepo(db, cfg, currentConversationId, { workspaceContext })
            : '');
    const localConversations =
      overrides.localConversations !== undefined
        ? overrides.localConversations
        : (
            await resolveHostSessionsSnapshot(db, {
              forceRefresh: Boolean(overrides.forceRefreshSessions),
            })
          ).sessions;
    return buildUiState(db, cfg, {
      ...overrides,
      workspaceContext,
      currentConversationId,
      sessionRepo,
      sessionScopeKey,
      identifiedSession,
      localConversations,
      livenessProbe: overrides.livenessProbe ?? hostAdapter.capabilities.livenessProbe,
    });
  }

  return {
    hostAdapterId: String(hostAdapter?.id || '').trim().toLowerCase(),
    livenessProbe: String(hostAdapter?.capabilities?.livenessProbe || '').trim().toLowerCase() || 'none',
    extractCallConversationId, resolveCallConversationIdentity,
    detectWorkspaceContext, resolveLocalPathForRepo,
    resolveHostSessionsSnapshot, resolveConversationTitles,
    registerPullOnlyPaneOwner, buildUiState, buildStateForCall,
  };
}
