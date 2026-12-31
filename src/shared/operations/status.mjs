import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAgentStatesForRepo } from '../agent-state.mjs';
import {
  loadConfig,
  normalizeConversationId,
  normalizeRepoSlug,
} from '../config.mjs';
import { resolveScopeComponents, resolveSubscriptionScopeKey } from '../scope-key.mjs';
import { evaluateRepoDagFromDb, resolveStrictPriorityBarrier } from '../dag.mjs';
import {
  normalizeScopedGithubAuthError,
  resolveScopedGithubAccountStrict,
} from '../github-accounts.mjs';
import { redactSensitiveText } from '../github-projects-helpers.mjs';
import { checkGhAuth } from '../github-sync.mjs';
import {
  HOST_CAPABILITY_ENUMS,
  resolveActiveHostAdapter,
  sidecarLifecyclePaused,
  sidecarPaused,
} from '../hosts/index.mjs';
import { getDataDir, getToolchainStatus } from '../paths.mjs';
import {
  buildChannelRuntimeSnapshot,
  filterChannelRuntimeStatusForSubs,
} from './channels.mjs';
import {
  detectWorkspaceContext,
  resolveConfiguredRepoScope,
} from './repos.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..', '..');

function isProcessAliveSafe(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    return false;
  }
}

export function getPluginVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    return String(manifest?.version || '1.0.0');
  } catch {
    return '1.0.0';
  }
}

export function getSidecarHealth(db, { cfg = null } = {}) {
  const hb = db.getKv('sidecar_heartbeat', null);
  if (!hb) {
    return {
      running: false,
      status: 'not_started',
      lastTickAt: 0,
      lastError: '',
      updatedAt: 0,
      stale: false,
    };
  }
  let effectiveCfg = cfg;
  if (!effectiveCfg) {
    try {
      effectiveCfg = loadConfig();
    } catch {
      effectiveCfg = null;
    }
  }
  const pollSec = Number(effectiveCfg?.pollIntervalSec ?? 60);
  const ttlMs = Math.max(90_000, (Number.isFinite(pollSec) && pollSec > 0 ? pollSec : 60) * 2000);
  const ttlExpired = Date.now() - Number(hb.updatedAt || 0) > ttlMs;
  const pidAlive = hb.pid ? isProcessAliveSafe(hb.pid) : null;
  const deadPid = pidAlive === false;
  const stale = deadPid || ttlExpired;
  return {
    ...hb,
    stale,
    running: !stale && hb.status !== 'stopped',
  };
}

export function readSchemaVersion(db) {
  if (!db) return 0;
  if (typeof db.getSchemaVersion === 'function') {
    try {
      const version = Number(db.getSchemaVersion());
      return Number.isInteger(version) && version >= 0 ? version : 0;
    } catch {
      return 0;
    }
  }
  return 0;
}

export function readUnconfirmedDeliveries(db, scopeOrRepo = '') {
  if (!db) return 0;
  const cleanInput = String(scopeOrRepo || '').trim();
  if (typeof db.countUnconfirmedDeliveries === 'function') {
    try {
      let opts = {};
      if (cleanInput) {
        const scope = resolveScopeComponents(
          cleanInput.includes('|') ? { scopeKey: cleanInput } : { repo: cleanInput }
        );
        if (scope?.scopeKey) opts = { scopeKey: scope.scopeKey };
      }
      const count = Number(db.countUnconfirmedDeliveries(opts));
      return Number.isFinite(count) && count >= 0 ? count : 0;
    } catch {
      return 0;
    }
  }
  return 0;
}

function createEmptyUnconfirmedDeliveriesSummary() {
  return {
    total: 0,
    last24h: 0,
    byHost: {},
    byUnit: {},
    byRuleReason: {},
    ageBuckets: { lt1h: 0, h1To24: 0, gt24h: 0 },
    oldestAt: 0,
    latestAt: 0,
  };
}

function resolveAuditScopeFilter(scopeOrRepo) {
  if (scopeOrRepo === undefined || scopeOrRepo === null || scopeOrRepo === '') {
    return '';
  }
  if (typeof scopeOrRepo !== 'string') {
    throw new Error('Invalid unconfirmedDeliveriesSummary scope filter: expected a repository slug or scopeKey');
  }
  const cleanInput = scopeOrRepo.trim();
  if (!cleanInput) {
    throw new Error('Invalid unconfirmedDeliveriesSummary scope filter: expected a non-empty repository slug or scopeKey');
  }
  let scope = null;
  try {
    scope = resolveScopeComponents(
      cleanInput.includes('|') ? { scopeKey: cleanInput } : { repo: cleanInput }
    );
  } catch {
    scope = null;
  }
  if (!scope?.scopeKey) {
    throw new Error('Invalid unconfirmedDeliveriesSummary scope filter: expected a valid repository slug or scopeKey');
  }
  return scope.scopeKey;
}

function sanitizeUnconfirmedAuditError(err) {
  const rawMsg = String(err?.message || err || 'unknown error');
  const safeDetail = redactSensitiveText(rawMsg)
    .replace(/(^|[\s"'(=:])\/[^\s"':,;)]+(?:\/[^\s"':,;)]+)*/g, '$1[REDACTED_PATH]')
    .replace(/\b[A-Za-z]:\\[^\s"':,;)]+/g, '[REDACTED_PATH]')
    .replace(/\b[a-z0-9.-]+(?::\d+)?\|[a-z0-9._:@-]+\|[^\s"']+/gi, '[REDACTED_SCOPE]')
    .replace(/\bghacct:[A-Za-z0-9._:-]+/gi, '[REDACTED_ACCOUNT]')
    .replace(/\b[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\b/g, '[REDACTED_REPO]')
    .replace(/[A-Za-z0-9._-]+@[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(
      /\b(?:detail|prompt_preview|target_conversation_id|conversation_id|delivery_id|event_key|scope_key|repo)\s*[:=]\s*[^\s"',;)]+/gi,
      '[REDACTED]'
    )
    .replace(/'[^']*'/g, "'[REDACTED]'")
    .trim()
    .slice(0, 160);
  const code = typeof err?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(err.code) ? err.code : '';
  const suffix = code && safeDetail.startsWith(code) ? safeDetail : [code, safeDetail].filter(Boolean).join(': ');
  return new Error(
    suffix
      ? `Failed to read unconfirmedDeliveriesSummary (${suffix})`
      : 'Failed to read unconfirmedDeliveriesSummary'
  );
}

export function readUnconfirmedDeliveriesSummary(db, scopeOrRepo = '', nowMs = Date.now()) {
  const resolvedScopeKey = resolveAuditScopeFilter(scopeOrRepo);
  if (!db || typeof db.summarizeUnconfirmedDeliveries !== 'function') {
    return createEmptyUnconfirmedDeliveriesSummary();
  }
  try {
    const opts = { nowMs, ...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}) };
    const summary = db.summarizeUnconfirmedDeliveries(opts);
    if (
      !summary ||
      typeof summary !== 'object' ||
      !Number.isFinite(summary.total) ||
      summary.total < 0
    ) {
      throw new Error('invalid summary payload');
    }
    return summary;
  } catch (err) {
    throw sanitizeUnconfirmedAuditError(err);
  }
}

function readUnconfirmedDeliveriesMetrics(db, scopeOrRepo = '', nowMs = Date.now()) {
  const unconfirmedDeliveriesSummary = readUnconfirmedDeliveriesSummary(db, scopeOrRepo, nowMs);
  const unconfirmedDeliveries =
    db && typeof db.summarizeUnconfirmedDeliveries === 'function'
      ? unconfirmedDeliveriesSummary.total
      : readUnconfirmedDeliveries(db, scopeOrRepo);
  return {
    unconfirmedDeliveries,
    unconfirmedDeliveriesSummary,
  };
}

function resolveStatusDataDir(db, explicitDataDir = '') {
  const explicit = String(explicitDataDir || '').trim();
  if (explicit) return path.resolve(explicit);
  const dbPath = String(db?.dbPath || '').trim();
  if (dbPath && dbPath !== ':memory:') {
    return path.dirname(path.resolve(dbPath));
  }
  try {
    return getDataDir();
  } catch {
    return '';
  }
}

export function readSidecarPauseState(db, explicitDataDir = '') {
  const dataDir = resolveStatusDataDir(db, explicitDataDir);
  if (!dataDir) {
    return { paused: false, lifecyclePaused: false };
  }
  return {
    paused: sidecarPaused(dataDir),
    lifecyclePaused: sidecarLifecyclePaused(dataDir),
  };
}

export function buildHostInfo(hostAdapter) {
  const capabilities = {};
  const rawCaps = hostAdapter?.capabilities && typeof hostAdapter.capabilities === 'object'
    ? hostAdapter.capabilities
    : {};
  for (const key of Object.keys(HOST_CAPABILITY_ENUMS)) {
    if (Object.prototype.hasOwnProperty.call(rawCaps, key)) {
      capabilities[key] = rawCaps[key];
    }
  }
  for (const [key, value] of Object.entries(rawCaps)) {
    if (!Object.prototype.hasOwnProperty.call(capabilities, key)) {
      capabilities[key] = value;
    }
  }
  return {
    id: hostAdapter.id,
    name: hostAdapter.name,
    capabilities,
  };
}

export async function opStatus(
  db,
  cfg,
  {
    currentConversationId = '',
    workspacePath = '',
    hostPaths = [],
    repo = '',
    scopeKey = '',
    localConversations = null,
    dataDir = '',
    secretsPath = '',
    execFn = null,
    hostAdapter = null,
    env = process.env,
  } = {}
) {
  const hasScopeFilter = Boolean(String(repo || '').trim() || String(scopeKey || '').trim());
  const workspaceContext = await detectWorkspaceContext(db, { workspacePath, hostPaths });
  const nowMs = Date.now();
  db.reapExpiredOccupancy(nowMs);

  const resolvedHostAdapter = hostAdapter || resolveActiveHostAdapter(env);
  const hostInfo = buildHostInfo(resolvedHostAdapter);
  const schemaVersion = readSchemaVersion(db);
  const sidecarPause = readSidecarPauseState(db, dataDir);

  if (!hasScopeFilter) {
    const auth = await checkGhAuth({ db, nowMs, force: true, ...(execFn ? { execFn } : {}) });
    const configuredScopeKeys = new Set(
      (cfg.repos || []).map((r) => r.scopeKey || resolveScopeComponents(r)?.scopeKey).filter(Boolean)
    );
    const activeOccupancies = configuredScopeKeys.size
      ? db.listActiveOccupancy({ nowMs }).filter((o) => configuredScopeKeys.has(o.scope_key))
      : [];
    const recentDispatches = configuredScopeKeys.size
      ? db.listDispatchLogs({ limit: 80 }).filter((l) => configuredScopeKeys.has(l.scope_key)).slice(0, 15)
      : [];
    const { channelRuntimeStatus, channelInboxSummary } = buildChannelRuntimeSnapshot(db, cfg);

    const { unconfirmedDeliveries, unconfirmedDeliveriesSummary } = readUnconfirmedDeliveriesMetrics(
      db,
      '',
      nowMs
    );

    return {
      version: getPluginVersion(),
      schemaVersion,
      dispatchEnabled: cfg.dispatchEnabled,
      pollIntervalSec: cfg.pollIntervalSec,
      channelPollIntervalSec: cfg.channelPollIntervalSec,
      channelRuntimeStatus,
      channelInboxSummary,
      currentConversationId: normalizeConversationId(currentConversationId),
      workspaceContext,
      sidecar: getSidecarHealth(db, { cfg }),
      sidecarPause,
      unconfirmedDeliveries,
      unconfirmedDeliveriesSummary,
      auth,
      hostInfo,
      toolchain: getToolchainStatus({ env }),
      reposCount: cfg.repos.length,
      subscriptionsCount: cfg.subscriptions.length,
      activeOccupancies,
      recentDispatches,
    };
  }

  const resolvedScope = resolveConfiguredRepoScope(cfg, { repo, scopeKey, allowUnconfigured: true });
  const targetScopeKey = resolvedScope.scopeKey;
  const canonicalRepo = resolvedScope.repo;
  const slugLower = canonicalRepo.toLowerCase();
  const matchedRepos = resolvedScope.repoConfig ? [resolvedScope.repoConfig] : [];
  const matchedSubs = (cfg.subscriptions || []).filter(
    (s) => resolveSubscriptionScopeKey(s) === targetScopeKey
  );

  let auth;
  try {
    const scopedRepoAccount = resolveScopedGithubAccountStrict(cfg, {
      repo: matchedRepos[0] || canonicalRepo,
    });
    if (scopedRepoAccount) {
      auth = await checkGhAuth({
        db,
        cfg,
        secretsPath,
        accountId: scopedRepoAccount.id,
        nowMs,
        ...(execFn ? { execFn } : {}),
      });
    } else {
      auth = await checkGhAuth({ db, nowMs, force: true, ...(execFn ? { execFn } : {}) });
    }
  } catch (err) {
    const normErr = normalizeScopedGithubAuthError(err);
    auth = {
      ok: false,
      login: '',
      name: '',
      error: normErr.message,
      code: 'github_account_auth_failed',
      ...(normErr.accountId ? { accountId: normErr.accountId } : {}),
    };
  }

  const scopedAccounts = [];
  const checkedAccountIds = new Set();
  for (const sub of matchedSubs) {
    const targets = [
      { scope: 'subscription', subscriptionId: sub.id, unit: sub.unit, member: null },
      ...(sub.poolMembers || []).map((m) => ({
        scope: 'member',
        subscriptionId: sub.id,
        unit: m.unit,
        member: m,
      })),
    ];
    for (const t of targets) {
      const hasDirectId = t.member ? Boolean(t.member.githubAccountId) : Boolean(sub.githubAccountId);
      if (!hasDirectId) continue;
      try {
        const acct = resolveScopedGithubAccountStrict(cfg, {
          repo: matchedRepos[0] || canonicalRepo,
          subscription: sub,
          member: t.member,
        });
        if (acct && !checkedAccountIds.has(acct.id)) {
          checkedAccountIds.add(acct.id);
          const checkRes = await checkGhAuth({
            db,
            cfg,
            secretsPath,
            accountId: acct.id,
            nowMs,
            ...(execFn ? { execFn } : {}),
          });
          scopedAccounts.push({
            scope: t.scope,
            subscriptionId: t.subscriptionId,
            unit: t.unit,
            accountId: acct.id,
            ok: Boolean(checkRes.ok),
            login: checkRes.login || '',
            error: checkRes.error || '',
            ...(checkRes.code ? { code: checkRes.code } : {}),
          });
        }
      } catch (err) {
        const normErr = normalizeScopedGithubAuthError(err);
        scopedAccounts.push({
          scope: t.scope,
          subscriptionId: t.subscriptionId,
          unit: t.unit,
          accountId: normErr.accountId || '',
          ok: false,
          login: '',
          error: normErr.message,
          code: 'github_account_auth_failed',
        });
      }
    }
  }
  const scopedCfg = {
    ...cfg,
    repos: matchedRepos,
    subscriptions: matchedSubs,
  };
  const configuredScopeKeys = new Set(matchedRepos.map((r) => r.scopeKey || resolveScopeComponents(r)?.scopeKey).filter(Boolean));
  const activeOccupancies = configuredScopeKeys.size
    ? db
        .listActiveOccupancy({ scopeKey: targetScopeKey, nowMs })
        .filter((o) => configuredScopeKeys.has(o.scope_key))
    : [];
  const recentDispatches = configuredScopeKeys.size
    ? db
        .listDispatchLogs({ scopeKey: targetScopeKey, limit: 80 })
        .filter((l) => configuredScopeKeys.has(l.scope_key))
        .slice(0, 15)
    : [];
  const {
    subIds,
    channelCursors,
    channelRuntimeStatus: rawChannelRuntimeStatus,
    channelInboxSummary,
  } = buildChannelRuntimeSnapshot(db, scopedCfg);
  const channelRuntimeStatus = filterChannelRuntimeStatusForSubs(
    rawChannelRuntimeStatus,
    matchedSubs,
    subIds
  );

  const rawSidecar = getSidecarHealth(db, { cfg: scopedCfg });
  const sidecar = {
    ...rawSidecar,
    ...(Array.isArray(rawSidecar.syncedRepos)
      ? {
          syncedRepos: rawSidecar.syncedRepos.filter(
            (r) => normalizeRepoSlug(r).toLowerCase() === slugLower
          ),
        }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(rawSidecar, 'activeOccupancies')
      ? { activeOccupancies: activeOccupancies.length }
      : {}),
  };

  const scopedWorkspaceContext =
    workspaceContext &&
    workspaceContext.repo &&
    normalizeRepoSlug(workspaceContext.repo).toLowerCase() !== slugLower
      ? null
      : workspaceContext;

  const syncState = targetScopeKey ? db.getRepoSyncState(targetScopeKey) : null;
  const tasks = configuredScopeKeys.size
    ? db.listRepoItems({ scopeKey: targetScopeKey, limit: 250 })
        .filter((t) => configuredScopeKeys.has(t.scope_key))
    : [];
  const dag = configuredScopeKeys.size && targetScopeKey
    ? evaluateRepoDagFromDb(db, targetScopeKey, tasks)
    : { summary: { readyCount: 0, blockedCount: 0, cycleCount: 0, cycles: [], blockedTasks: [], cycleTasks: [] } };
  const depWarningsStore = typeof db.getKv === 'function' ? db.getKv('repo_dependency_warnings', {}) : {};
  const depWarningEntry = depWarningsStore && typeof depWarningsStore === 'object' && targetScopeKey
    ? depWarningsStore[targetScopeKey]
    : null;
  const dependencySummary = {
    ...dag.summary,
    strictPriorityBarrier: resolveStrictPriorityBarrier(cfg, matchedRepos[0] || null),
    ...(depWarningEntry?.warning ? { warning: depWarningEntry.warning } : {}),
  };
  const dispatchLogsForAgents = configuredScopeKeys.size
    ? db.listDispatchLogs({ scopeKey: targetScopeKey, limit: 120 })
        .filter((l) => configuredScopeKeys.has(l.scope_key))
    : [];
  const queuedBusyLogs =
    configuredScopeKeys.size && typeof db.listQueuedBusyDispatches === 'function'
      ? db
          .listQueuedBusyDispatches('', 200, targetScopeKey)
          .filter((l) => configuredScopeKeys.has(l.scope_key))
      : [];
  const inboxItemsForAgents = subIds.size
    ? db
        .listChannelInboxItems({
          subscriptionIds: [...subIds],
          statuses: ['pending', 'waiting_target', 'claimed', 'queued', 'started'],
          limit: 200,
        })
        .filter((i) => subIds.has(i.subscription_id))
    : [];
  let resolvedConversations = Array.isArray(localConversations) ? localConversations : [];
  if (
    !Array.isArray(localConversations) &&
    resolvedHostAdapter.capabilities.livenessProbe === 'api' &&
    typeof resolvedHostAdapter.listSessions === 'function'
  ) {
    try {
      const sRes = await resolvedHostAdapter.listSessions({ pageSize: 50, timeoutMs: 800, env });
      if (sRes?.available && Array.isArray(sRes.sessions)) {
        resolvedConversations = sRes.sessions;
      }
    } catch {
      resolvedConversations = [];
    }
  }
  const agentStateRes = buildAgentStatesForRepo({
    db,
    cfg,
    ...(targetScopeKey ? { scopeKey: targetScopeKey } : {}),
    repo: canonicalRepo,
    subscriptions: matchedSubs,
    tasks,
    occupancies: activeOccupancies,
    dispatchLogs: dispatchLogsForAgents,
    queuedBusyLogs,
    channelInboxItems: inboxItemsForAgents,
    channelCursors,
    channelRuntimeStatus,
    syncState,
    sidecar,
    localConversations: resolvedConversations,
    livenessProbe: hostInfo.capabilities.livenessProbe,
    livenessObservations: db.getKv('lease_liveness_observations', {}),
    nowMs,
  });

  const identityMismatchesStore =
    typeof db?.getKv === 'function' ? db.getKv('github_identity_mismatches', {}) : {};
  const repoIdentityMismatches =
    identityMismatchesStore &&
    typeof identityMismatchesStore === 'object' &&
    targetScopeKey &&
    identityMismatchesStore[targetScopeKey] &&
    typeof identityMismatchesStore[targetScopeKey] === 'object'
      ? Object.values(identityMismatchesStore[targetScopeKey])
      : [];

  const { unconfirmedDeliveries, unconfirmedDeliveriesSummary } = readUnconfirmedDeliveriesMetrics(
    db,
    targetScopeKey,
    nowMs
  );

  return {
    version: getPluginVersion(),
    schemaVersion,
    repo: canonicalRepo,
    dispatchEnabled: cfg.dispatchEnabled,
    pollIntervalSec: cfg.pollIntervalSec,
    channelPollIntervalSec: cfg.channelPollIntervalSec,
    channelRuntimeStatus,
    channelInboxSummary,
    currentConversationId: normalizeConversationId(currentConversationId),
    workspaceContext: scopedWorkspaceContext,
    sidecar,
    sidecarPause,
    unconfirmedDeliveries,
    unconfirmedDeliveriesSummary,
    scopeKey: targetScopeKey,
    auth,
    ...(scopedAccounts.length > 0 ? { scopedAccounts } : {}),
    ...(repoIdentityMismatches.length > 0 ? { identityMismatches: repoIdentityMismatches } : {}),
    hostInfo,
    toolchain: getToolchainStatus({ env }),
    reposCount: matchedRepos.length,
    subscriptionsCount: matchedSubs.length,
    activeOccupancies,
    recentDispatches,
    syncState,
    agentStates: agentStateRes.agents,
    syncSummary: agentStateRes.syncSummary,
    dependencySummary,
  };
}
