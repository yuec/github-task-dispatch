import { buildAgentStatesForRepo } from '../shared/agent-state.mjs';
import {
  computeSlackScopeGap,
  listChannelProviders,
  readCachedAvatarDataUrl,
  resolveTaskThreadAnchor,
  getSafeSlackAppFactorySummary,
  getSafeSlackUserAuthSummary,
  normalizeQuickReplies,
} from '../shared/channels/index.mjs';
import { normalizeConversationId } from '../shared/config.mjs';
import { parseScopeKey, resolveScopeComponents } from '../shared/scope-key.mjs';
import { attachDependencyStateToTasks } from '../shared/dag.mjs';
import { getGhAuthCacheEntry } from '../shared/github-sync.mjs';
import { matchesLabelCompoundRule } from '../shared/rule-engine.mjs';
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
  detectWorkspaceContext as detectWorkspaceContextBase,
  extractCallConversationId as extractCallConversationIdBase,
  findConfiguredRepoSlug,
  resolveCallConversationIdentity as resolveCallConversationIdentityBase,
  resolveLocalPathForRepo as resolveLocalPathForRepoBase,
} from './mcp-utils.mjs';

const SESSIONS_SNAPSHOT_CACHE_TTL_MS = 2_500;
const TITLE_CACHE_TTL_MS = 20_000;

function isTaskWithStage(task, stageLabel) {
  if (!task || task.state !== 'open' || task.is_merged) return false;
  if (String(task.stage || '').trim() === stageLabel) return true;
  return Array.isArray(task.labels) && task.labels.includes(stageLabel);
}

function pickPreferredEpochRow(rows, subMap, anchoredSubId = '') {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  if (anchoredSubId) {
    const anchored = rows.find((r) => r.subscription_id === anchoredSubId);
    if (anchored) return anchored;
  }
  const control = rows.find((r) => subMap.get(r.subscription_id)?.role === 'control');
  return control || rows[0];
}

function subscriptionStrictlyRequiresLabel(sub, task, targetLabel) {
  if (!sub || sub.enabled === false) return false;
  const rules = sub.rules;
  if (!rules || typeof rules !== 'object') return false;

  const excludeLabels = Array.isArray(rules.excludeLabels)
    ? rules.excludeLabels.map((l) => String(l || '').trim()).filter(Boolean)
    : [];
  if (excludeLabels.includes(targetLabel)) return false;

  const allLabels = Array.isArray(rules.allLabels)
    ? rules.allLabels.map((l) => String(l || '').trim()).filter(Boolean)
    : [];
  const anyLabels = Array.isArray(rules.anyLabels)
    ? rules.anyLabels.map((l) => String(l || '').trim()).filter(Boolean)
    : [];

  const requiresInAll = allLabels.includes(targetLabel);
  const requiresInAny = anyLabels.length > 0 && anyLabels.every((l) => l === targetLabel);
  if (!requiresInAll && !requiresInAny) return false;

  const baseLabels = Array.isArray(task?.labels) ? task.labels : [];
  const withTargetLabels = baseLabels.includes(targetLabel)
    ? baseLabels
    : [...baseLabels, targetLabel];
  const withoutTargetLabels = baseLabels.filter((l) => l !== targetLabel);

  return (
    matchesLabelCompoundRule({ ...task, state: 'open', labels: withTargetLabels }, rules) &&
    !matchesLabelCompoundRule({ ...task, state: 'open', labels: withoutTargetLabels }, rules)
  );
}

function isThreadBaselineOwnedByOtherStage(db, anchoredThread, stageLabel, baselineTs) {
  if (!anchoredThread?.thread_id || typeof db?.listChannelMessages !== 'function') return false;
  const msgs = db.listChannelMessages({
    subscriptionId: anchoredThread.subscription_id,
    provider: anchoredThread.provider,
    channelId: anchoredThread.channel_id,
    threadId: anchoredThread.thread_id,
    createdAtMs: baselineTs,
    limit: 100,
  });
  const taskNum = Number(anchoredThread.number || 0);
  const atBaseline = (Array.isArray(msgs) ? msgs : []).filter((m) => {
    if (!m || m.direction !== 'outbound' || Number(m.created_at_ms || 0) !== baselineTs) {
      return false;
    }
    const msgNum = Number(m.raw?.targetIssueNumber || m.raw?.issueNumber || 0);
    return !(taskNum > 0 && msgNum > 0 && msgNum !== taskNum);
  });
  if (atBaseline.length === 0) return false;
  const hasSameOrNeutral = atBaseline.some((m) => {
    const msgStage = String(m.raw?.stage || '').trim();
    return msgStage === stageLabel || (!msgStage && Boolean(m.raw?.decisionRequest));
  });
  if (hasSameOrNeutral) return false;
  return atBaseline.some((m) => {
    const msgStage = String(m.raw?.stage || '').trim();
    return Boolean(msgStage && msgStage !== stageLabel);
  });
}

function resolveStageEnteredAt(
  db,
  { task, repoSubs, subMap, anchoredSubId = '', anchoredThread = null, stageLabel }
) {
  const escRuleKey = `escalation:${stageLabel}`;
  let epochEnteredAt = 0;
  let hasActiveEsc = false;
  let lastEscExitAt = 0;

  if (typeof db?.listLabelEpochsForItem === 'function' && repoSubs.length > 0) {
    const repoSubIds = repoSubs.map((s) => s.id).filter(Boolean);
    const taskScopeKey = task.scope_key || resolveScopeComponents(task)?.scopeKey || '';
    if (repoSubIds.length > 0 && taskScopeKey) {
      const rows = db.listLabelEpochsForItem(taskScopeKey, task.number, {
        subscriptionIds: repoSubIds,
        ruleKeys: [escRuleKey, 'stage_rule'],
      });
      if (Array.isArray(rows) && rows.length > 0) {
        const escRows = rows.filter((r) => r.rule_key === escRuleKey);
        const activeEsc = pickPreferredEpochRow(
          escRows.filter((r) => Boolean(r.is_active)),
          subMap,
          anchoredSubId
        );
        if (activeEsc) {
          hasActiveEsc = true;
          const ts = Number(activeEsc.last_transition_at || 0);
          epochEnteredAt = Number.isFinite(ts) && ts > 0 ? ts : 0;
        } else {
          for (const r of escRows) {
            if (!r.is_active && Number(r.epoch || 0) > 0) {
              const ts = Number(r.last_transition_at || 0);
              if (Number.isFinite(ts) && ts > lastEscExitAt) {
                lastEscExitAt = ts;
              }
            }
          }
          const activeStageRules = rows.filter((r) => {
            if (r.rule_key !== 'stage_rule' || !r.is_active) return false;
            const ts = Number(r.last_transition_at || 0);
            if (!Number.isFinite(ts) || ts <= 0) return false;
            if (lastEscExitAt > 0 && ts <= lastEscExitAt) return false;
            const sub = subMap.get(r.subscription_id);
            return subscriptionStrictlyRequiresLabel(sub, task, stageLabel);
          });
          const chosenStageRule = pickPreferredEpochRow(activeStageRules, subMap, anchoredSubId);
          if (chosenStageRule) {
            const ts = Number(chosenStageRule.last_transition_at || 0);
            epochEnteredAt = Number.isFinite(ts) && ts > 0 ? ts : 0;
          }
        }
      }
    }
  }

  const minRoundTs = !hasActiveEsc && lastEscExitAt > 0 ? lastEscExitAt : 0;
  let threadBaselineAt = 0;
  if (
    anchoredThread &&
    !anchoredThread.inherited &&
    Number(anchoredThread.number) === Number(task.number)
  ) {
    const rawBaseline = Number(anchoredThread.decision_baseline_at || 0);
    if (
      Number.isFinite(rawBaseline) &&
      rawBaseline > 0 &&
      rawBaseline > Math.max(epochEnteredAt, minRoundTs) &&
      !isThreadBaselineOwnedByOtherStage(db, anchoredThread, stageLabel, rawBaseline)
    ) {
      threadBaselineAt = rawBaseline;
    }
  }

  let channelDecisionAt = 0;
  if (
    anchoredThread?.thread_id &&
    typeof db?.getLatestExplicitDecisionAtForThread === 'function'
  ) {
    const rawChannelDecision = db.getLatestExplicitDecisionAtForThread({
      subscriptionId: anchoredThread.subscription_id,
      provider: anchoredThread.provider,
      channelId: anchoredThread.channel_id,
      threadId: anchoredThread.thread_id,
      targetIssueNumber: task.number,
      afterMs: minRoundTs,
      allowQuickRepliesAfterMs: epochEnteredAt > 0 ? epochEnteredAt : 0,
      stage: stageLabel,
    });
    if (Number.isFinite(rawChannelDecision) && rawChannelDecision > 0) {
      channelDecisionAt = rawChannelDecision;
    }
  }

  return Math.max(epochEnteredAt, threadBaselineAt, channelDecisionAt);
}

function resolveTaskAnchoredHumanChannelThread(db, task, repoSubs) {
  const channelSubs = repoSubs.filter((s) =>
    Boolean(s?.humanChannel?.enabled !== false && s?.humanChannel?.provider && s?.humanChannel?.channelId)
  );
  const candidates = [];
  for (const sub of channelSubs) {
    const anchor = resolveTaskThreadAnchor(db, {
      item: task,
      scopeKey: task.scope_key || sub.scopeKey || '',
      repo: task.repo,
      number: task.number,
      subscriptionId: sub.id,
      provider: sub.humanChannel.provider,
      channelId: sub.humanChannel.channelId,
    });
    if (anchor?.thread_id && anchor.channel_id === sub.humanChannel.channelId) {
      candidates.push({ sub, anchor });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const roleDiff = Number(b.sub.role === 'control') - Number(a.sub.role === 'control');
    if (roleDiff !== 0) return roleDiff;
    return (
      Number(b.anchor.updated_at || b.anchor.created_at || 0) -
      Number(a.anchor.updated_at || a.anchor.created_at || 0)
    );
  });
  return candidates[0].anchor;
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

function attachDecisionStateToTasks(db, cfg, tasks = []) {
  if (!Array.isArray(tasks) || tasks.length === 0) return [];
  const subsByRepo = new Map();
  for (const sub of cfg?.subscriptions || []) {
    const key = sub?.scopeKey || resolveScopeComponents(sub)?.scopeKey || sub?.repo || '';
    if (!key) continue;
    const list = subsByRepo.get(key) || [];
    list.push(sub);
    subsByRepo.set(key, list);
  }

  return tasks.map((task) => {
    const inHumanGate = isTaskWithStage(task, 'stage:human-gate');
    const inBlocked = isTaskWithStage(task, 'stage:blocked');
    if (!inHumanGate && !inBlocked) return task;

    const taskScopeKey = task.scope_key || resolveScopeComponents(task)?.scopeKey || task.repo;
    const repoSubs = subsByRepo.get(taskScopeKey) || [];
    const subMap = new Map(repoSubs.map((s) => [s.id, s]));
    const anchoredThread = resolveTaskAnchoredHumanChannelThread(db, task, repoSubs);
    const anchoredSubId = String(anchoredThread?.subscription_id || '').trim();
    const roundCtx = { task, repoSubs, subMap, anchoredSubId, anchoredThread };

    const humanGateEnteredAt = inHumanGate
      ? resolveStageEnteredAt(db, { ...roundCtx, stageLabel: 'stage:human-gate' })
      : undefined;
    const blockedEnteredAt = inBlocked
      ? resolveStageEnteredAt(db, { ...roundCtx, stageLabel: 'stage:blocked' })
      : undefined;
    const lastHumanReplyAt =
      anchoredThread?.thread_id && typeof db?.getLatestHumanReplyAtForThread === 'function'
        ? db.getLatestHumanReplyAtForThread({
            subscriptionId: anchoredThread.subscription_id,
            provider: anchoredThread.provider,
            channelId: anchoredThread.channel_id,
            threadId: anchoredThread.thread_id,
            targetIssueNumber: task.number,
          })
        : 0;
    return {
      ...task,
      ...(inHumanGate ? { humanGateEnteredAt } : {}),
      ...(inBlocked ? { blockedEnteredAt } : {}),
      lastHumanReplyAt,
    };
  });
}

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
    const pairedPeersCount = typeof db?.listTrustedPeers === 'function' ? db.listTrustedPeers().length : 0;

    return applyControlBindingProjection({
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
      controlServer,
      controlRuntime,
      pairedPeersCount,
      hostRuntimes,
      availableHostAdapters,
      discoveryDiagnostics: resolvedDiscoveryDiagnostics,
      agentStates,
      syncSummary,
    }, db, { centerHostId: hostAdapter?.id || '' });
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
        : await resolveHostSessionsSnapshot(db, {
            forceRefresh: Boolean(overrides.forceRefreshSessions),
          });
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
