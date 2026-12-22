import { buildAgentStatesForRepo } from '../shared/agent-state.mjs';
import {
  computeSlackScopeGap,
  listChannelProviders,
  readCachedAvatarDataUrl,
  getSafeSlackAppFactorySummary,
  getSafeSlackUserAuthSummary,
} from '../shared/channels/index.mjs';
import { normalizeConversationId } from '../shared/config.mjs';
import { attachDependencyStateToTasks } from '../shared/dag.mjs';
import { getGhAuthCacheEntry } from '../shared/github-sync.mjs';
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
import { getDeskPreview } from './channel-runtime.mjs';
import {
  detectWorkspaceContext as detectWorkspaceContextBase,
  extractCallConversationId as extractCallConversationIdBase,
  findConfiguredRepoSlug,
  resolveCallConversationIdentity as resolveCallConversationIdentityBase,
  resolveLocalPathForRepo as resolveLocalPathForRepoBase,
} from './mcp-utils.mjs';

const SESSIONS_SNAPSHOT_CACHE_TTL_MS = 2_500;
const TITLE_CACHE_TTL_MS = 20_000;

export function createStateRuntime({ hostAdapter, sidecarWatch, slackOAuthManager, server }) {
  let convTitlesCacheAt = 0;
  let sessionsSnapshotCacheAt = 0;
  let sessionsSnapshotCache = [];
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
      return [];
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
        if (!res?.available) {
          sessionsSnapshotCache = [];
          return [];
        }
        sessionsSnapshotCache = list;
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
        return list;
      } catch {
        sessionsSnapshotCache = [];
        sessionsSnapshotCacheAt = Date.now();
        return [];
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
    { conversationId = '', workspaceContext = null, sessionRepo = '' } = {}
  ) {
    if (hostAdapter.capabilities.dispatchTransport !== 'pull-only') return '';
    const convId = normalizeConversationId(conversationId);
    if (!convId) return '';
    const repo = findConfiguredRepoSlug(cfg, sessionRepo || workspaceContext?.repo || '');
    if (!repo) return '';
    db.registerActivePaneOwner(repo, `conversation:${convId}`, {
      conversationId: convId,
    });
    return repo;
  }

  function buildUiState(
    db,
    cfg,
    {
      currentConversationId = '',
      workspaceContext = null,
      conversationTitles = null,
      sessionRepo = '',
      identifiedSession = null,
      localConversations = null,
      livenessProbe = hostAdapter.capabilities.livenessProbe,
      livenessObservations = null,
    } = {}
  ) {
    const nowMs = Date.now();
    registerPullOnlyPaneOwner(db, cfg, {
      conversationId: currentConversationId,
      workspaceContext,
      sessionRepo,
    });
    db.reapExpiredOccupancy(nowMs);
    const sidecar = sidecarWatch.health(db, cfg, getSidecarHealth(db, { cfg }));
    const auth = getGhAuthCacheEntry(db) || { ok: false, login: '', error: '' };
    const configuredRepos = new Set((cfg.repos || []).map((r) => r.repo));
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
      for (const repoSlug of configuredRepos) {
        if (rawIdentityMismatches[repoSlug] && typeof rawIdentityMismatches[repoSlug] === 'object') {
          identityMismatches[repoSlug] = rawIdentityMismatches[repoSlug];
        }
      }
    }
    const rawTasks = configuredRepos.size
      ? db.listRepoItems({ state: 'open', limit: 250 }).filter((t) => configuredRepos.has(t.repo))
      : [];
    const tasks = attachDependencyStateToTasks(db, rawTasks);
    const occupancies = configuredRepos.size
      ? db.listActiveOccupancy({ nowMs }).filter((o) => configuredRepos.has(o.repo))
      : [];
    const dispatchLogs = configuredRepos.size
      ? db.listDispatchLogs({ limit: 80 }).filter((l) => configuredRepos.has(l.repo))
      : [];
    const syncStates = {};
    for (const r of cfg.repos || []) {
      syncStates[r.repo] = db.getRepoSyncState(r.repo);
    }

    const pendingPaneCount = db.countPendingPaneDispatches();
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

    const rawSyncStore = db.getKv('factory_config_sync', {});
    const factoryConfigDrift = {};
    if (rawSyncStore && typeof rawSyncStore === 'object') {
      for (const repoSlug of configuredRepos) {
        if (rawSyncStore[repoSlug] && typeof rawSyncStore[repoSlug] === 'object') {
          factoryConfigDrift[repoSlug] = rawSyncStore[repoSlug];
        }
      }
    }

    const queuedBusyLogs = configuredRepos.size
      ? db.listQueuedBusyDispatches('', 200).filter((l) => configuredRepos.has(l.repo))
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
    for (const r of cfg.repos || []) {
      const res = buildAgentStatesForRepo({
        db,
        cfg,
        repo: r.repo,
        subscriptions: cfg.subscriptions || [],
        tasks,
        occupancies,
        dispatchLogs,
        queuedBusyLogs,
        channelInboxItems: inboxItemsForAgents,
        channelCursors,
        channelRuntimeStatus,
        syncState: syncStates[r.repo],
        sidecar,
        localConversations: Array.isArray(localConversations) ? localConversations : [],
        livenessProbe,
        livenessObservations: resolvedObservations,
        nowMs,
      });
      agentStates[r.repo] = res.agents;
      syncSummary[r.repo] = res.syncSummary;
    }

    return {
      version: getPluginVersion(),
      schemaVersion: readSchemaVersion(db),
      config: cfg,
      currentConversationId,
      workspaceContext,
      sessionRepo,
      identifiedSession,
      factoryConfigDrift,
      conversationTitles: conversationTitles || db.getKv('conversation_titles', {}) || {},
      lastBindEvent: db.getKv('last_bind_event', null),
      channelProviders: listChannelProviders(),
      channelAccountAvatars,
      channelCursors,
      channelRuntimeStatus,
      channelInboxSummary,
      channelPreview: getDeskPreview(db, cfg, sessionRepo),
      channelScopeGaps,
      taskChannelThreads,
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
      agentStates,
      syncSummary,
    };
  }

  async function buildStateForCall(db, cfg, extra, overrides = {}) {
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
    const sessionRepo =
      overrides.sessionRepo !== undefined
        ? overrides.sessionRepo
        : currentConversationId
          ? resolveConversationRepo(db, cfg, currentConversationId, { workspaceContext })
          : '';
    const localConversations =
      overrides.localConversations !== undefined
        ? overrides.localConversations
        : await resolveHostSessionsSnapshot(db, {
            forceRefresh: Boolean(overrides.forceRefreshSessions),
          });
    return buildUiState(db, cfg, {
      ...overrides,
      workspaceContext,
      currentConversationId,
      sessionRepo,
      identifiedSession,
      localConversations,
      livenessProbe: overrides.livenessProbe ?? hostAdapter.capabilities.livenessProbe,
    });
  }

  return {
    extractCallConversationId,
    resolveCallConversationIdentity,
    detectWorkspaceContext,
    resolveLocalPathForRepo,
    resolveHostSessionsSnapshot,
    resolveConversationTitles,
    registerPullOnlyPaneOwner,
    buildUiState,
    buildStateForCall,
  };
}
