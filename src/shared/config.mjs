import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildScopeId,
  findScopedChannelSub,
  findScopedControlSub,
  findScopedRepoForAccount,
  normalizeGithubAccountId,
  normalizeGithubHost,
  normalizeRepoSlug,
  parseGitRemoteUrl,
  parseScopeKey,
  removeRepoInNormalizedConfig,
  resolveScopeComponents,
  selectActiveControlSubsScoped,
  upsertRepoInNormalizedConfig,
} from './scope-key.mjs';
import {
  GLOBAL_CONFIG_LIMITS,
  normalizeModelDeclaration,
  validateGlobalConfigDraft,
} from './global-config-rules.mjs';
import { normalizeRepoApprovalFields } from './approval-mode.mjs';
import { getConfigPath } from './paths.mjs';
import { createDefaultControlClientConfig, normalizeControlClientConfig } from './cluster/discovery-config.mjs';
import { displaceConflictingBindings, normalizeTargetBinding, resolveTargetScope } from './cluster/target-binding.mjs';
import { resolveUnbindModeState } from './role-bind-guard.mjs';
import {
  assertEphemeralSpecialistBindForbidden, assertEphemeralSpecialistTransition,
  assertEphemeralSpecialistValid, isEphemeralSpecialist, normalizeSpecialistConfig, resolveTargetSubscriptionId,
} from './ephemeral-specialist.mjs';

export {
  GLOBAL_CONFIG_LIMITS,
  normalizeGithubAccountId,
  normalizeGithubHost,
  normalizeModelDeclaration,
  normalizeRepoSlug,
  validateGlobalConfigDraft,
};

export const ROUTE_MODES = ['pool', 'per-role', 'ephemeral', 'active-pane', 'notify-only'];
export const ROLES = ['control', 'planner', 'sensor', 'worker', 'judge', 'custom'];
export const GITHUB_ACCOUNT_SOURCES = ['gh-cli', 'token'];
export const EPHEMERAL_SESSION_CLEANUP_MODES = ['archive', 'keep', 'delete'];
export const DEFAULT_EPHEMERAL_SESSION_CLEANUP = 'archive';

export function normalizeEphemeralSessionCleanup(
  raw,
  { fallback = DEFAULT_EPHEMERAL_SESSION_CLEANUP } = {}
) {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw !== 'string') {
    throw new Error(
      `Invalid ephemeralSessionCleanup "${String(raw)}" (must be one of: ${EPHEMERAL_SESSION_CLEANUP_MODES.join(', ')})`
    );
  }
  const normalized = raw.trim().toLowerCase();
  if (!EPHEMERAL_SESSION_CLEANUP_MODES.includes(normalized)) {
    throw new Error(
      `Invalid ephemeralSessionCleanup "${raw}" (must be one of: ${EPHEMERAL_SESSION_CLEANUP_MODES.join(', ')})`
    );
  }
  return normalized;
}

export function resolveEphemeralSessionCleanup(raw, fallback = DEFAULT_EPHEMERAL_SESSION_CLEANUP) {
  try { return normalizeEphemeralSessionCleanup(raw, { fallback }); } catch { return fallback; }
}

export function normalizeGithubLogin(raw = '') {
  const login = String(raw ?? '').trim().replace(/^@+/, '');
  if (!login) return '';
  if (login.startsWith('-') || /\s/.test(login)) return '';
  return login;
}

export function normalizeGithubAccountConfig(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = normalizeGithubAccountId(raw.id);
  const source = String(raw.source || '').trim().toLowerCase();
  if (!id || !GITHUB_ACCOUNT_SOURCES.includes(source)) return null;
  const host = normalizeGithubHost(raw.host);
  if (!host) return null;
  const rawLogin = String(raw.login || '').trim().replace(/^@+/, '');
  const login = rawLogin ? normalizeGithubLogin(rawLogin) : '';
  if (rawLogin && !login) return null;
  const defaultLabel = login ? (host !== 'github.com' ? `${login}@${host}` : login) : id;
  const label = String(raw.label || '').trim() || defaultLabel;
  const now = Date.now();
  return {
    id,
    label,
    login,
    host,
    source,
    createdAt: Number(raw.createdAt) || now,
    updatedAt: Number(raw.updatedAt) || now,
  };
}

export function normalizeConversationId(raw) {
  const val = String(raw || '').trim();
  if (!val || val.length > 128 || !/^[a-zA-Z0-9._:-]+$/.test(val)) return '';
  return val;
}

export function normalizeStringArray(arr, { lower = false } = {}) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    let val = String(item || '').trim();
    if (lower) val = val.toLowerCase();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

export function normalizeHandleArray(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const val = String(item || '').trim().replace(/^@+/, '').toLowerCase();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

export function normalizePoolMember(raw = {}, idx = 0) {
  const unit = String(raw.unit || raw.id || `Worker-${idx + 1}`).trim();
  const memberId = String(raw.memberId || unit.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')).trim();
  const convId = normalizeConversationId(raw.conversationId);
  const rawWindowMode = String(raw.windowMode || '').trim();
  const windowMode =
    rawWindowMode === 'ephemeral' || rawWindowMode === 'bound'
      ? rawWindowMode
      : 'bound';
  return {
    memberId: memberId || `worker-${idx + 1}`,
    unit,
    windowMode,
    conversationId: convId,
    model: String(raw.model || 'inherit').trim() || 'inherit',
    fallbackModels: normalizeStringArray(raw.fallbackModels),
    modelFamily: String(raw.modelFamily || '').trim(),
    capabilities: normalizeStringArray(raw.capabilities),
    maxConcurrent: Math.max(1, Math.min(10, Number(raw.maxConcurrent) || 1)),
    enabled: raw.enabled !== false,
    githubAccountId: normalizeGithubAccountId(raw.githubAccountId),
    ...normalizeTargetBinding(raw),
  };
}

export function normalizeSubscriptionRules(raw = {}) {
  const itemKindsRaw = normalizeStringArray(raw.itemKinds, { lower: true }).filter(
    (k) => k === 'issue' || k === 'pr'
  );
  const bestOf2Slots = normalizeStringArray(raw.bestOf2Slots);
  const parsedMaxRework = Number(raw.maxRework);
  const hasMaxRework =
    raw.maxRework !== undefined &&
    raw.maxRework !== null &&
    raw.maxRework !== '' &&
    Number.isInteger(parsedMaxRework) &&
    parsedMaxRework > 0;
  return {
    itemKinds: itemKindsRaw.length > 0 ? itemKindsRaw : ['issue'],
    matchAllOpen: Boolean(raw.matchAllOpen),
    allLabels: normalizeStringArray(raw.allLabels),
    anyLabels: normalizeStringArray(raw.anyLabels),
    excludeLabels: normalizeStringArray(raw.excludeLabels),
    wakeAgentIds: normalizeStringArray(raw.wakeAgentIds, { lower: true }),
    watchMentions: normalizeHandleArray(raw.watchMentions),
    allowSelfWakeMarkers: raw.allowSelfWakeMarkers !== false,
    respectLeases: raw.respectLeases !== false,
    bestOf2Enabled: Boolean(raw.bestOf2Enabled),
    bestOf2Slots: bestOf2Slots.length > 0 ? bestOf2Slots : ['candidate-a', 'candidate-b'],
    assignees: normalizeHandleArray(raw.assignees),
    unassignedOnly: Boolean(raw.unassignedOnly),
    ...(typeof raw.claimReadback === 'boolean' ? { claimReadback: raw.claimReadback } : {}),
    ...(hasMaxRework ? { maxRework: parsedMaxRework } : {}),
  };
}

export function normalizeHumanChannelConfig(raw = {}) {
  const triggerRaw = String(raw?.triggerMode || 'mention').trim().toLowerCase();
  const triggerMode = ['mention', 'keyword', 'all'].includes(triggerRaw) ? triggerRaw : 'mention';
  return {
    enabled: Boolean(raw?.enabled),
    provider: String(raw?.provider || '').trim().toLowerCase(),
    accountId: String(raw?.accountId || '').trim(),
    channelId: String(raw?.channelId || '').trim(),
    channelName: String(raw?.channelName || '').trim(),
    triggerMode,
    triggerKeywords: normalizeStringArray(raw?.triggerKeywords),
    notifyOnEscalation: raw?.notifyOnEscalation !== false,
    ackReaction: raw?.ackReaction !== false,
    maxAutomatedHops: Math.max(1, Math.min(20, Number(raw?.maxAutomatedHops ?? 8))),
  };
}

export function normalizeChannelAccountConfig(raw = {}) {
  const provider = String(raw?.provider || '').trim().toLowerCase();
  const id = String(raw?.id || '').trim();
  if (!provider || !id) return null;
  const now = Date.now();
  const rawTransport = String(raw?.transportMode || 'polling').trim().toLowerCase();
  const transportMode = rawTransport === 'socket' ? 'socket' : 'polling';
  return {
    id,
    provider,
    label: String(raw?.label || raw?.workspaceName || raw?.accountName || provider).trim(),
    appId: String(raw?.appId || '').trim(),
    workspaceId: String(raw?.workspaceId || '').trim(),
    workspaceName: String(raw?.workspaceName || '').trim(),
    accountId: String(raw?.accountId || '').trim(),
    botId: String(raw?.botId || '').trim(),
    accountName: String(raw?.accountName || '').trim(),
    installerUserId: String(raw?.installerUserId || '').trim(),
    scopes: normalizeStringArray(raw?.scopes),
    avatarUrl: String(raw?.avatarUrl || '').trim(),
    tokenMask: String(raw?.tokenMask || '').trim(),
    transportMode,
    hasAppToken: Boolean(raw?.hasAppToken),
    appTokenMask: String(raw?.appTokenMask || '').trim(),
    createdAt: Number(raw?.createdAt || now),
    updatedAt: Number(raw?.updatedAt || now),
  };
}

function normalizeStringMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim();
    const val = String(v || '').trim();
    if (key && val) {
      out[key] = val;
    }
  }
  return out;
}

export function normalizeRepoGithubProject(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawMode = String(src.mode || '').trim().toLowerCase();
  const mode = rawMode === 'simple' || rawMode === 'factory-v3' ? rawMode : '';
  const num = Number(src.number);
  return {
    enabled: Boolean(src.enabled),
    number: Number.isFinite(num) && num > 0 ? Math.floor(num) : 0,
    projectId: String(src.projectId || '').trim(),
    url: String(src.url || '').trim(),
    title: String(src.title || '').trim(),
    statusFieldId: String(src.statusFieldId || '').trim(),
    priorityFieldId: String(src.priorityFieldId || '').trim(),
    statusOptionIds: normalizeStringMap(src.statusOptionIds),
    priorityOptionIds: normalizeStringMap(src.priorityOptionIds),
    mode,
  };
}

export function normalizeRepoConfig(raw = {}) {
  const scope = resolveScopeComponents(raw);
  if (!scope) return null;
  const id = String(raw.id || `repo:${scope.scopeKey}`).trim();
  return {
    id,
    scopeKey: scope.scopeKey,
    gitHost: scope.gitHost,
    accountId: scope.accountId,
    repo: scope.repo,
    alias: String(raw.alias || scope.repo.split('/')[1] || scope.repo).trim(),
    localPath: String(raw.localPath || '').trim(),
    enabled: raw.enabled !== false,
    factoryConfigPath: String(raw.factoryConfigPath || 'factory/config.json').trim(),
    allowSelfWakeMarkers: raw.allowSelfWakeMarkers !== false,
    ...(typeof raw.strictPriorityBarrier === 'boolean'
      ? { strictPriorityBarrier: raw.strictPriorityBarrier }
      : {}),
    ...normalizeRepoApprovalFields(raw),
    githubAccountId: scope.githubAccountId,
    hostProjectId: String(raw.hostProjectId || '').trim(),
    githubProject: normalizeRepoGithubProject(raw.githubProject),
  };
}

export function normalizeSubscriptionConfig(raw = {}) {
  const scope = resolveScopeComponents(raw, { allowSubscriptionOverride: true });
  if (!scope) return null;
  const roleRaw = String(raw.role || 'custom').trim().toLowerCase();
  const role = ROLES.includes(roleRaw) ? roleRaw : 'custom';
  const unit = String(raw.unit || role || 'Agent').trim();
  const unitSlug = unit.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  const id = String(raw.id || `sub:${buildScopeId(scope.scopeKey)}:${unitSlug}`).trim();
  const ephemeral = isEphemeralSpecialist(raw);
  if (ephemeral) assertEphemeralSpecialistValid(raw);
  const routeRaw = String(raw.routeMode || (ephemeral ? 'ephemeral' : 'per-role')).trim();
  const routeMode = ROUTE_MODES.includes(routeRaw) ? routeRaw : 'per-role';
  const poolMembers = Array.isArray(raw.poolMembers)
    ? raw.poolMembers.map((m, i) => normalizePoolMember(m, i))
    : [];

  const sub = {
    id,
    scopeKey: scope.scopeKey,
    gitHost: scope.gitHost,
    accountId: scope.accountId,
    repo: scope.repo,
    name: String(raw.name || unit).trim(),
    description: String(raw.description || '').trim(),
    unit,
    role,
    enabled: raw.enabled !== false,
    routeMode,
    conversationId: normalizeConversationId(raw.conversationId),
    maxConcurrent: Math.max(1, Math.min(20, Number(raw.maxConcurrent) || 1)),
    model: String(raw.model || 'inherit').trim() || 'inherit',
    fallbackModels: normalizeStringArray(raw.fallbackModels),
    playbookPath: String(raw.playbookPath || '').trim(),
    promptTemplate: String(raw.promptTemplate || '').trim(),
    cooldownSec: Math.max(0, Math.min(3600, Number(raw.cooldownSec ?? 20))),
    rules: normalizeSubscriptionRules(raw.rules),
    poolMembers,
    humanChannel: normalizeHumanChannelConfig(raw.humanChannel),
    githubAccountId: scope.githubAccountId,
    ...normalizeTargetBinding(raw),
    ...(ephemeral ? { lifecycle: 'ephemeral', specialist: normalizeSpecialistConfig(raw.specialist) } : {}),
  };
  return sub;
}

function normalizeChannelFactoryMeta(raw = {}) {
  const slackRaw = raw?.slack && typeof raw.slack === 'object' ? raw.slack : {};
  const uri = String(slackRaw.oauthRedirectUri || '').trim();
  return {
    slack: {
      oauthRedirectUri: uri === 'manual' ? 'manual' : /^https:\/\/[^\s]+$/i.test(uri) ? uri : '',
    },
  };
}

const DEFAULT_CONTROL_SERVER_CONFIG = Object.freeze({
  enabled: false,
  host: '127.0.0.1',
  port: 0,
  displayName: '',
});

function normalizeControlServerConfig(raw, fallback = DEFAULT_CONTROL_SERVER_CONFIG) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_CONTROL_SERVER_CONFIG;
  const baseHost = typeof base.host === 'string' && base.host.trim() ? base.host.trim() : '127.0.0.1';
  const rawHost = typeof src.host === 'string' ? src.host.trim() : '';
  const rawPort = src.port !== undefined ? Number(src.port) : Number(base.port ?? 0);
  const rawName = typeof src.displayName === 'string' ? src.displayName.trim() : '';
  const baseName = typeof base.displayName === 'string' ? base.displayName.trim() : '';
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : Boolean(base.enabled),
    host: src.host !== undefined ? rawHost || '127.0.0.1' : baseHost,
    port: Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 0,
    displayName: src.displayName !== undefined ? rawName : baseName,
  };
}

export function createDefaultConfig() {
  return {
    version: 1,
    dispatchEnabled: false,
    strictPriorityBarrier: false,
    pollIntervalSec: GLOBAL_CONFIG_LIMITS.pollIntervalSec.default,
    channelPollIntervalSec: GLOBAL_CONFIG_LIMITS.channelPollIntervalSec.default,
    defaultModel: GLOBAL_CONFIG_LIMITS.defaultModel.default,
    defaultFallbackModels: [],
    notifyDesktop: true,
    defaultOccupancyTtlMin: GLOBAL_CONFIG_LIMITS.defaultOccupancyTtlMin.default,
    ephemeralSessionCleanup: DEFAULT_EPHEMERAL_SESSION_CLEANUP,
    ephemeralSessionCleanupUpdatedAt: 0,
    controlServer: normalizeControlServerConfig(),
    controlClient: createDefaultControlClientConfig(),
    repos: [],
    subscriptions: [],
    githubAccounts: [],
    channelAccounts: [],
    channelFactoryMeta: normalizeChannelFactoryMeta(),
  };
}

export function normalizeConfig(raw = {}) {
  const base = createDefaultConfig();
  const repos = [];
  const seenScopeKeys = new Set();
  const seenRepoIds = new Set();
  for (const r of Array.isArray(raw.repos) ? raw.repos : []) {
    const norm = normalizeRepoConfig(r);
    if (!norm) continue;
    if (seenScopeKeys.has(norm.scopeKey)) {
      throw new Error(`Conflicting duplicate repository scopeKey "${norm.scopeKey}" in config.repos`);
    }
    if (seenRepoIds.has(norm.id)) {
      throw new Error(`Conflicting duplicate repository id "${norm.id}" in config.repos`);
    }
    seenScopeKeys.add(norm.scopeKey);
    seenRepoIds.add(norm.id);
    repos.push(norm);
  }

  const subscriptions = [];
  const seenSubs = new Set();
  for (const s of Array.isArray(raw.subscriptions) ? raw.subscriptions : []) {
    const norm = normalizeSubscriptionConfig(s);
    if (!norm) continue;
    if (seenSubs.has(norm.id)) {
      throw new Error(`Conflicting duplicate subscription id "${norm.id}" in config.subscriptions`);
    }
    seenSubs.add(norm.id);
    subscriptions.push(norm);
  }

  const githubAccounts = [];
  const seenGithubAccounts = new Set();
  for (const g of Array.isArray(raw.githubAccounts) ? raw.githubAccounts : []) {
    const norm = normalizeGithubAccountConfig(g);
    if (!norm || seenGithubAccounts.has(norm.id)) continue;
    seenGithubAccounts.add(norm.id);
    githubAccounts.push(norm);
  }

  const channelAccounts = [];
  const seenAccounts = new Set();
  for (const a of Array.isArray(raw.channelAccounts) ? raw.channelAccounts : []) {
    const norm = normalizeChannelAccountConfig(a);
    if (!norm || seenAccounts.has(norm.id)) continue;
    seenAccounts.add(norm.id);
    channelAccounts.push(norm);
  }

  const rawPollSec =
    raw.pollIntervalSec === undefined || raw.pollIntervalSec === null || raw.pollIntervalSec === ''
      ? NaN
      : Number(raw.pollIntervalSec);
  const pollIntervalSec = Number.isFinite(rawPollSec)
    ? Math.max(
        GLOBAL_CONFIG_LIMITS.pollIntervalSec.min,
        Math.min(GLOBAL_CONFIG_LIMITS.pollIntervalSec.max, rawPollSec)
      )
    : base.pollIntervalSec;

  const rawChanSec =
    raw.channelPollIntervalSec === undefined ||
    raw.channelPollIntervalSec === null ||
    raw.channelPollIntervalSec === ''
      ? NaN
      : Number(raw.channelPollIntervalSec);
  const channelPollIntervalSec = Number.isFinite(rawChanSec)
    ? Math.max(
        GLOBAL_CONFIG_LIMITS.channelPollIntervalSec.min,
        Math.min(GLOBAL_CONFIG_LIMITS.channelPollIntervalSec.max, Math.round(rawChanSec))
      )
    : base.channelPollIntervalSec;

  const rawTtlMin = raw.defaultOccupancyTtlMin === undefined || raw.defaultOccupancyTtlMin === null || raw.defaultOccupancyTtlMin === '' ? NaN : Number(raw.defaultOccupancyTtlMin);
  const defaultOccupancyTtlMin = Number.isFinite(rawTtlMin)
    ? Math.max(
        GLOBAL_CONFIG_LIMITS.defaultOccupancyTtlMin.min,
        Math.min(GLOBAL_CONFIG_LIMITS.defaultOccupancyTtlMin.max, rawTtlMin)
      )
    : base.defaultOccupancyTtlMin;
  const rawNoProgressMin = raw.noProgressAlertMin === undefined || raw.noProgressAlertMin === null || raw.noProgressAlertMin === '' || typeof raw.noProgressAlertMin === 'boolean' || Array.isArray(raw.noProgressAlertMin) ? NaN : Number(raw.noProgressAlertMin);

  const rawCleanupUpdatedAt = Number(raw.ephemeralSessionCleanupUpdatedAt);
  const ephemeralSessionCleanupUpdatedAt =
    Number.isFinite(rawCleanupUpdatedAt) && rawCleanupUpdatedAt > 0
      ? Math.floor(rawCleanupUpdatedAt)
      : 0;

  return {
    version: 1,
    dispatchEnabled: Boolean(raw.dispatchEnabled ?? base.dispatchEnabled),
    strictPriorityBarrier: Boolean(raw.strictPriorityBarrier ?? base.strictPriorityBarrier),
    pollIntervalSec,
    channelPollIntervalSec,
    defaultModel: String(raw.defaultModel || base.defaultModel).trim() || 'inherit',
    defaultFallbackModels: normalizeStringArray(raw.defaultFallbackModels),
    notifyDesktop: raw.notifyDesktop !== false,
    defaultOccupancyTtlMin,
    ...(Number.isFinite(rawNoProgressMin) && rawNoProgressMin > 0 ? { noProgressAlertMin: rawNoProgressMin } : {}),
    ephemeralSessionCleanup: normalizeEphemeralSessionCleanup(raw.ephemeralSessionCleanup, {
      fallback: base.ephemeralSessionCleanup,
    }),
    ephemeralSessionCleanupUpdatedAt,
    controlServer: normalizeControlServerConfig(raw.controlServer, base.controlServer),
    controlClient: normalizeControlClientConfig(raw.controlClient, base.controlClient),
    repos,
    subscriptions,
    githubAccounts,
    channelAccounts,
    channelFactoryMeta: normalizeChannelFactoryMeta(raw.channelFactoryMeta),
  };
}

export function applyGlobalConfigPatch(currentCfg, patch = {}, { nowMs = Date.now() } = {}) {
  const base = currentCfg && typeof currentCfg === 'object' ? currentCfg : createDefaultConfig();

  const validation = validateGlobalConfigDraft({
    ...(patch.pollIntervalSec !== undefined ? { pollIntervalSec: patch.pollIntervalSec } : {}),
    ...(patch.defaultOccupancyTtlMin !== undefined
      ? { defaultOccupancyTtlMin: patch.defaultOccupancyTtlMin }
      : {}),
    ...(patch.defaultModel !== undefined ? { defaultModel: patch.defaultModel } : {}),
    ...(patch.defaultFallbackModels !== undefined
      ? { defaultFallbackModels: patch.defaultFallbackModels }
      : {}),
  });
  if (!validation.ok) {
    const firstErr = Object.values(validation.errors)[0] || 'Invalid global configuration';
    throw new Error(firstErr);
  }
  if (patch.channelPollIntervalSec !== undefined) {
    const chanNum =
      typeof patch.channelPollIntervalSec === 'number'
        ? patch.channelPollIntervalSec
        : Number(String(patch.channelPollIntervalSec ?? '').trim() || NaN);
    if (!Number.isFinite(chanNum)) {
      throw new Error(
        `Invalid channelPollIntervalSec (must be between ${GLOBAL_CONFIG_LIMITS.channelPollIntervalSec.min} and ${GLOBAL_CONFIG_LIMITS.channelPollIntervalSec.max})`
      );
    }
  }

  const next = {
    ...base,
    ...(patch.dispatchEnabled !== undefined ? { dispatchEnabled: Boolean(patch.dispatchEnabled) } : {}),
    ...(patch.strictPriorityBarrier !== undefined
      ? { strictPriorityBarrier: Boolean(patch.strictPriorityBarrier) }
      : {}),
    ...(patch.pollIntervalSec !== undefined
      ? { pollIntervalSec: validation.parsed.pollIntervalSec }
      : {}),
    ...(patch.channelPollIntervalSec !== undefined
      ? { channelPollIntervalSec: patch.channelPollIntervalSec }
      : {}),
    ...(patch.defaultModel !== undefined
      ? { defaultModel: validation.parsed.defaultModel }
      : {}),
    ...(patch.defaultFallbackModels !== undefined
      ? { defaultFallbackModels: validation.parsed.defaultFallbackModels }
      : {}),
    ...(patch.notifyDesktop !== undefined ? { notifyDesktop: Boolean(patch.notifyDesktop) } : {}),
    ...(patch.defaultOccupancyTtlMin !== undefined
      ? { defaultOccupancyTtlMin: validation.parsed.defaultOccupancyTtlMin }
      : {}),
    ...(patch.noProgressAlertMin !== undefined ? { noProgressAlertMin: patch.noProgressAlertMin } : {}),
    ...(patch.controlServer !== undefined
      ? {
          controlServer: normalizeControlServerConfig(
            patch.controlServer,
            normalizeControlServerConfig(base.controlServer)
          ),
        }
      : {}),
    ...(patch.controlClient !== undefined ? { controlClient: normalizeControlClientConfig(patch.controlClient, normalizeControlClientConfig(base.controlClient)) } : {}),
  };

  if (patch.ephemeralSessionCleanup !== undefined) {
    const nextMode = normalizeEphemeralSessionCleanup(patch.ephemeralSessionCleanup);
    const prevMode = normalizeEphemeralSessionCleanup(base.ephemeralSessionCleanup, {
      fallback: DEFAULT_EPHEMERAL_SESSION_CLEANUP,
    });
    const prevUpdatedAt = Number(base.ephemeralSessionCleanupUpdatedAt || 0);
    const explicitTs = Number(patch.ephemeralSessionCleanupUpdatedAt);
    next.ephemeralSessionCleanup = nextMode;
    next.ephemeralSessionCleanupUpdatedAt =
      Number.isFinite(explicitTs) && explicitTs > 0
        ? Math.floor(explicitTs)
        : nextMode !== prevMode || prevUpdatedAt <= 0
          ? Math.floor(nowMs)
          : prevUpdatedAt;
  } else if (patch.ephemeralSessionCleanupUpdatedAt !== undefined) {
    next.ephemeralSessionCleanupUpdatedAt = patch.ephemeralSessionCleanupUpdatedAt;
  }

  return normalizeConfig(next);
}

function isPidAliveForLock(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function getConfigLockPath(configPath = getConfigPath()) {
  const resolved = path.resolve(configPath || getConfigPath());
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  return base === 'config.json' ? path.join(dir, '.config.lock') : `${resolved}.lock`;
}

function tryAcquireConfigLockOnce(lockPath, nonce, staleMs) {
  const dir = path.dirname(lockPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try {
      fs.writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, nonce, startedAt: Date.now() }),
        'utf8'
      );
    } finally {
      fs.closeSync(fd);
    }
    const stat = fs.statSync(lockPath);
    return { acquired: true, ino: stat.ino };
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  let prevStat = null;
  let holder = null;
  try {
    prevStat = fs.statSync(lockPath);
    holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    holder = null;
  }
  if (!prevStat) {
    return { acquired: false, retryImmediately: true };
  }

  const now = Date.now();
  const ageMs = now - Number(holder?.startedAt || prevStat.mtimeMs || now);
  const holderAlive = holder?.pid ? isPidAliveForLock(holder.pid) : false;
  const isStale = holder?.pid ? !holderAlive || ageMs > staleMs : ageMs > Math.min(staleMs, 1000);

  if (isStale) {
    try {
      const curStat = fs.statSync(lockPath);
      if (curStat.ino === prevStat.ino) {
        fs.rmSync(lockPath, { force: true });
        return { acquired: false, retryImmediately: true };
      }
    } catch (statErr) {
      if (statErr?.code === 'ENOENT') {
        return { acquired: false, retryImmediately: true };
      }
    }
  }
  return { acquired: false, retryImmediately: false };
}

function releaseConfigLockFile(lockPath, acquiredIno) {
  try {
    const curStat = fs.statSync(lockPath);
    if (curStat.ino === acquiredIno) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {
    // ignore if already removed
  }
}

export async function withConfigLock(
  fn,
  { configPath = getConfigPath(), timeoutMs = 5000, staleMs = 30_000 } = {}
) {
  const lockPath = getConfigLockPath(configPath);
  const nonce = crypto.randomUUID().slice(0, 8);
  const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 5000);
  let acquiredIno = null;

  while (true) {
    const attempt = tryAcquireConfigLockOnce(lockPath, nonce, staleMs);
    if (attempt.acquired) {
      acquiredIno = attempt.ino;
      break;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out acquiring config lock: ${lockPath}`);
    }
    if (!attempt.retryImmediately) {
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  try {
    return await fn();
  } finally {
    releaseConfigLockFile(lockPath, acquiredIno);
  }
}

export function withConfigLockSync(
  fn,
  { configPath = getConfigPath(), timeoutMs = 5000, staleMs = 30_000 } = {}
) {
  const lockPath = getConfigLockPath(configPath);
  const nonce = crypto.randomUUID().slice(0, 8);
  const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 5000);
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  let acquiredIno = null;

  while (true) {
    const attempt = tryAcquireConfigLockOnce(lockPath, nonce, staleMs);
    if (attempt.acquired) {
      acquiredIno = attempt.ino;
      break;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out acquiring config lock: ${lockPath}`);
    }
    if (!attempt.retryImmediately) {
      Atomics.wait(sleepBuf, 0, 0, 15);
    }
  }

  try {
    return fn();
  } finally {
    releaseConfigLockFile(lockPath, acquiredIno);
  }
}

export function loadConfig(configPath = getConfigPath()) {
  let text = '';
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return createDefaultConfig();
    }
    throw err;
  }
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid config JSON object in ${configPath}`);
  }
  return normalizeConfig(raw);
}

export function saveConfig(cfg, configPath = getConfigPath()) {
  const normalized = normalizeConfig(cfg);
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${configPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, configPath);
  return normalized;
}

export function upsertRepo(cfg, repoInput) {
  return upsertRepoInNormalizedConfig(
    normalizeConfig(cfg),
    repoInput,
    normalizeRepoConfig,
    pickDefinedFields
  );
}

export function removeRepo(cfg, repoOrId) {
  return removeRepoInNormalizedConfig(normalizeConfig(cfg), repoOrId);
}

function pickDefinedFields(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function collectOccupiedChannelBindings(cfg, { accountId = '', excludeSubscriptionId = '' } = {}) {
  const cleanAccountId = String(accountId || '').trim();
  const cleanExcludeSubId = String(excludeSubscriptionId || '').trim();
  const accounts = Array.isArray(cfg?.channelAccounts) ? cfg.channelAccounts : [];
  const targetAcct = cleanAccountId
    ? accounts.find((a) => a.id === cleanAccountId) || null
    : null;
  const occupied = new Map();
  for (const sub of cfg?.subscriptions || []) {
    if (!sub || sub.id === cleanExcludeSubId) continue;
    const ch = sub.humanChannel;
    if (!ch?.enabled || ch.provider !== 'slack' || !ch.channelId) continue;
    const otherAcct = ch.accountId ? accounts.find((a) => a.id === ch.accountId) || null : null;
    const sameScope =
      !targetAcct ||
      ch.accountId === targetAcct.id ||
      (targetAcct.botId && otherAcct?.botId && targetAcct.botId === otherAcct.botId) ||
      (targetAcct.workspaceId &&
        otherAcct?.workspaceId &&
        targetAcct.workspaceId === otherAcct.workspaceId);
    if (!sameScope) continue;
    if (!occupied.has(ch.channelId)) {
      occupied.set(ch.channelId, {
        subscriptionId: sub.id,
        repo: sub.repo,
        name: sub.name,
        accountId: ch.accountId || '',
        botId: otherAcct?.botId || '',
      });
    }
  }
  return occupied;
}

export function findSameRepoControlSubscription(cfg, opts = {}) {
  return findScopedControlSub(cfg, opts);
}

export function findSameRepoChannelBinding(cfg, opts = {}) {
  return findScopedChannelSub(cfg, opts);
}

export function collectAccountBoundRepos(cfg, accountId = '') {
  const cleanAccountId = String(accountId || '').trim();
  if (!cleanAccountId) return [];
  const entries = [];
  for (const sub of cfg?.subscriptions || []) {
    const ch = sub?.humanChannel;
    if (!sub || !ch?.enabled || ch.accountId !== cleanAccountId) continue;
    entries.push({
      repo: sub.repo,
      subscriptionId: sub.id,
      name: sub.name,
      channelId: String(ch.channelId || '').trim(),
      channelName: String(ch.channelName || '').trim(),
    });
  }
  return entries;
}

export function selectActiveControlChannelSubs(cfg, opts = {}) {
  return selectActiveControlSubsScoped(cfg, opts);
}

export function validateSubscriptionChannelConstraints(
  cfg,
  candidateSub,
  { excludeSubscriptionId = '' } = {}
) {
  if (!candidateSub || typeof candidateSub !== 'object') return;
  const excludeId = String(excludeSubscriptionId || candidateSub.id || '').trim();
  const ch = candidateSub.humanChannel || {};
  const chEnabled = Boolean(ch.enabled);
  const channelId = String(ch.channelId || '').trim();
  const chLabel = String(ch.channelName || '').trim()
    ? `#${String(ch.channelName).trim()}`
    : channelId;

  if (chEnabled && candidateSub.role !== 'control') {
    throw new Error('仅 Control 角色支持绑定外部需求群');
  }

  if (candidateSub.role === 'control') {
    const otherControl = findSameRepoControlSubscription(cfg, {
      repo: candidateSub.repo,
      scopeKey: candidateSub.scopeKey,
      excludeSubscriptionId: excludeId,
    });
    if (otherControl) {
      throw new Error(
        `仓库 ${candidateSub.repo} 已存在 Control 角色「${otherControl.name}」，同一仓库仅支持一个 Control 角色和一个需求群`
      );
    }
  }

  if (chEnabled && channelId) {
    const otherRepoBinding = findSameRepoChannelBinding(cfg, {
      repo: candidateSub.repo,
      scopeKey: candidateSub.scopeKey,
      excludeSubscriptionId: excludeId,
    });
    if (otherRepoBinding) {
      const otherCh = otherRepoBinding.humanChannel || {};
      const otherLabel = otherCh.channelName ? `#${otherCh.channelName}` : otherCh.channelId;
      throw new Error(
        `仓库 ${candidateSub.repo} 已绑定需求群 ${otherLabel}，同一仓库仅支持绑定一个需求群`
      );
    }

    if (ch.provider === 'slack') {
      const conflict = collectOccupiedChannelBindings(cfg, {
        accountId: ch.accountId || '',
        excludeSubscriptionId: excludeId,
      }).get(channelId);
      if (conflict) {
        const err = new Error(
          `频道 ${chLabel} 已被仓库 ${conflict.repo} (${conflict.name}) 绑定，每个需求群仅支持绑定一个仓库，请选择其他频道`
        );
        err.code = 'CHANNEL_CONFLICT';
        err.channelConflict = conflict;
        throw err;
      }
    }
  }
}

export function upsertSubscription(
  cfg,
  subInput,
  { mergeExisting = false, ensureUniqueId = false } = {}
) {
  const next = normalizeConfig(cfg);
  const requestedId = String(subInput?.id || '').trim();
  const targetId = requestedId || (!ensureUniqueId ? resolveTargetSubscriptionId(subInput, ROLES) : '');
  const existingIdx = targetId ? next.subscriptions.findIndex((s) => s.id === targetId) : -1;
  const existing = existingIdx >= 0 ? next.subscriptions[existingIdx] : null;

  let effectiveInput = subInput;
  if (mergeExisting && existing) {
    const patch = pickDefinedFields(subInput);
    effectiveInput = {
      ...existing,
      ...patch,
      id: existing.id,
      rules:
        patch.rules && typeof patch.rules === 'object'
          ? { ...(existing.rules || {}), ...pickDefinedFields(patch.rules) }
          : existing.rules,
      humanChannel:
        patch.humanChannel && typeof patch.humanChannel === 'object'
          ? { ...(existing.humanChannel || {}), ...pickDefinedFields(patch.humanChannel) }
          : existing.humanChannel,
    };
  }

  const { lifecycle } = assertEphemeralSpecialistTransition(existing, effectiveInput);
  if (lifecycle === 'ephemeral' && !isEphemeralSpecialist(effectiveInput)) effectiveInput = { ...effectiveInput, lifecycle };
  let norm = normalizeSubscriptionConfig(effectiveInput);
  if (!norm) {
    throw new Error('Invalid subscription configuration (repo is required)');
  }

  if (ensureUniqueId && !requestedId && next.subscriptions.some((s) => s.id === norm.id)) {
    const baseId = norm.id;
    let candidateId = `${baseId}-${crypto.randomUUID().slice(0, 6)}`;
    while (next.subscriptions.some((s) => s.id === candidateId)) {
      candidateId = `${baseId}-${crypto.randomUUID().slice(0, 6)}`;
    }
    norm = { ...norm, id: candidateId };
  }

  validateSubscriptionChannelConstraints(next, norm, { excludeSubscriptionId: norm.id });

  const hasExplicitScope = Boolean(
    subInput?.scopeKey ||
      subInput?.gitHost ||
      subInput?.githubAccountId ||
      (subInput?.accountId && subInput.accountId !== 'default') ||
      parseGitRemoteUrl(String(subInput?.repo || '').trim())
  );
  if (
    !next.repos.some((r) => r.scopeKey === norm.scopeKey) &&
    (hasExplicitScope || !next.repos.some((r) => r.repo.toLowerCase() === norm.repo.toLowerCase()))
  ) {
    const repoGithubAccountId =
      norm.accountId === 'default'
        ? ''
        : norm.githubAccountId.toLowerCase() === norm.accountId
          ? norm.githubAccountId
          : norm.accountId;
    next.repos.push(
      normalizeRepoConfig({
        repo: norm.repo,
        gitHost: norm.gitHost,
        githubAccountId: repoGithubAccountId,
        scopeKey: norm.scopeKey,
      })
    );
  }

  const idx = next.subscriptions.findIndex((s) => s.id === norm.id);
  if (idx >= 0) {
    next.subscriptions[idx] = norm;
  } else {
    next.subscriptions.push(norm);
  }
  return { config: next, subscription: norm };
}

export function removeSubscription(cfg, subscriptionId) {
  const id = String(subscriptionId || '').trim();
  const next = normalizeConfig(cfg);
  const before = next.subscriptions.length;
  next.subscriptions = next.subscriptions.filter((s) => s.id !== id);
  return { config: next, removed: next.subscriptions.length < before };
}

export function bindConversation(
  cfg,
  {
    subscriptionId,
    memberId = '',
    conversationId = '',
    windowMode = '',
    model,
    fallbackModels,
    hostProjectId, nodeId, hostId, centerNodeId = '', centerHostId = '', callerNodeId = '',
  }
) {
  const next = normalizeConfig(cfg);
  const sub = next.subscriptions.find((s) => s.id === String(subscriptionId || '').trim());
  if (!sub) {
    throw new Error(`Subscription not found: ${subscriptionId}`);
  }
  assertEphemeralSpecialistBindForbidden(sub, { conversationId, windowMode });

  const targetMode = String(windowMode || '').trim();
  if (targetMode && !['bound', 'ephemeral', 'unbind'].includes(targetMode)) {
    throw new Error(`Invalid windowMode "${targetMode}"`);
  }
  const isClearingMode = targetMode === 'ephemeral' || targetMode === 'unbind';
  const cleanConvId = isClearingMode ? '' : normalizeConversationId(conversationId);
  if (!isClearingMode && !cleanConvId) {
    throw new Error('Invalid conversationId');
  }

  const cleanHostProjectId = String(hostProjectId || '').trim();
  const applyBoundHostProjectId = () => {
    if (!isClearingMode && cleanConvId && cleanHostProjectId) {
      const repoEntry = next.repos.find((r) => r.scopeKey === sub.scopeKey);
      if (repoEntry) {
        repoEntry.hostProjectId = cleanHostProjectId;
      }
    }
  };

  const hasModel = model !== undefined && model !== null;
  const cleanModel = hasModel ? normalizeModelDeclaration(model, { allowEmpty: false }) : '';
  const hasFallbackModels = Array.isArray(fallbackModels);
  const cleanFallbackModels = hasFallbackModels
    ? normalizeStringArray(fallbackModels).map((item) => normalizeModelDeclaration(item, { allowEmpty: false }))
    : [];

  if (memberId || sub.routeMode === 'pool') {
    const targetMemberId = String(memberId || '').trim();
    if (!targetMemberId) {
      const err = new Error(`memberId is required when binding pool subscription ${sub.id}`);
      err.code = 'MEMBER_ID_REQUIRED';
      throw err;
    }
    const member = sub.poolMembers.find(
      (m) => m.memberId === targetMemberId || m.unit.toLowerCase() === targetMemberId.toLowerCase()
    );
    if (!member) throw new Error(`Pool member not found: ${targetMemberId}`);
    const { resetScope } = resolveUnbindModeState(sub, member, targetMode, { centerNodeId, centerHostId });
    const nextBinding = resetScope || normalizeTargetBinding({
      nodeId: nodeId !== undefined ? nodeId : member.nodeId,
      hostId: hostId !== undefined ? hostId : member.hostId,
    });
    const effectiveScope = resolveTargetScope(sub, nextBinding);
    const displaced = !isClearingMode && cleanConvId
      ? displaceConflictingBindings(next.subscriptions, {
          targetSubId: sub.id, targetMemberId: member.memberId, conversationId: cleanConvId,
          ...effectiveScope, centerNodeId, centerHostId, callerNodeId,
        })
      : [];
    if (resetScope || nodeId !== undefined) member.nodeId = nextBinding.nodeId;
    if (resetScope || hostId !== undefined) member.hostId = nextBinding.hostId;
    if (targetMode === 'ephemeral' || resetScope) {
      member.windowMode = 'ephemeral';
      member.conversationId = '';
    } else {
      member.windowMode = 'bound';
      member.conversationId = targetMode === 'unbind' ? '' : cleanConvId;
    }
    if (hasModel) member.model = cleanModel;
    if (hasFallbackModels) member.fallbackModels = cleanFallbackModels;
    applyBoundHostProjectId();
    return { config: next, subscription: sub, member, displaced };
  }

  const { ctrlUnbind, resetScope } = resolveUnbindModeState(sub, null, targetMode, { centerNodeId, centerHostId });
  const nextBinding = ctrlUnbind
    ? { nodeId: '', hostId: '' }
    : resetScope || normalizeTargetBinding({
        nodeId: nodeId !== undefined ? nodeId : sub.nodeId,
        hostId: hostId !== undefined ? hostId : sub.hostId,
      });
  const displaced = !isClearingMode && cleanConvId
    ? displaceConflictingBindings(next.subscriptions, {
        targetSubId: sub.id, conversationId: cleanConvId, ...nextBinding, centerNodeId, centerHostId, callerNodeId,
      })
    : [];
  if (ctrlUnbind || resetScope || nodeId !== undefined) sub.nodeId = nextBinding.nodeId;
  if (ctrlUnbind || resetScope || hostId !== undefined) sub.hostId = nextBinding.hostId;
  if (targetMode === 'ephemeral' || resetScope) {
    sub.routeMode = 'ephemeral';
    sub.conversationId = '';
  } else if (targetMode === 'unbind') {
    sub.conversationId = '';
    if (ctrlUnbind) sub.routeMode = 'per-role';
  } else {
    sub.conversationId = cleanConvId;
    if (sub.routeMode === 'ephemeral') sub.routeMode = 'per-role';
  }
  if (hasModel) sub.model = cleanModel;
  if (hasFallbackModels) sub.fallbackModels = cleanFallbackModels;
  applyBoundHostProjectId();
  return { config: next, subscription: sub, member: null, displaced };
}

export function findMatchingChannelAccount(
  cfg,
  { provider = 'slack', id = '', workspaceId = '', botId = '', appId = '' } = {}
) {
  const cleanId = String(id || '').trim();
  const cleanProvider = String(provider || '').trim().toLowerCase();
  const cleanWorkspaceId = String(workspaceId || '').trim();
  const cleanBotId = String(botId || '').trim();
  const cleanAppId = String(appId || '').trim();
  const accounts = Array.isArray(cfg?.channelAccounts) ? cfg.channelAccounts : [];

  if (cleanId) {
    const byId = accounts.find((a) => a && a.id === cleanId);
    if (byId) return byId;
  }
  if (cleanProvider && cleanWorkspaceId && cleanBotId) {
    const byBot = accounts.find(
      (a) =>
        a &&
        a.provider === cleanProvider &&
        a.workspaceId === cleanWorkspaceId &&
        a.botId === cleanBotId
    );
    if (byBot) return byBot;
  }
  if (cleanProvider && cleanWorkspaceId && !cleanBotId && cleanAppId) {
    const byApp = accounts.find(
      (a) =>
        a &&
        a.provider === cleanProvider &&
        a.workspaceId === cleanWorkspaceId &&
        a.appId === cleanAppId
    );
    if (byApp) return byApp;
  }
  return null;
}

export function upsertChannelAccount(cfg, accountInput) {
  const norm = normalizeChannelAccountConfig(accountInput);
  if (!norm) {
    throw new Error('Invalid channel account configuration (id and provider are required)');
  }
  const next = normalizeConfig(cfg);
  let idx = next.channelAccounts.findIndex((a) => a.id === norm.id);
  let deduplicated = false;
  if (idx < 0) {
    const matched = findMatchingChannelAccount(next, {
      provider: norm.provider,
      workspaceId: norm.workspaceId,
      botId: norm.botId,
      appId: norm.appId,
    });
    if (matched) {
      idx = next.channelAccounts.findIndex((a) => a.id === matched.id);
      deduplicated = idx >= 0;
    }
  }
  if (idx >= 0) {
    const existing = next.channelAccounts[idx];
    next.channelAccounts[idx] = {
      ...existing,
      ...norm,
      id: existing.id,
      installerUserId:
        accountInput?.installerUserId !== undefined
          ? norm.installerUserId
          : String(existing.installerUserId || '').trim(),
      createdAt: existing.createdAt || norm.createdAt,
      updatedAt: Date.now(),
    };
    return { config: next, account: next.channelAccounts[idx], deduplicated };
  }
  next.channelAccounts.push(norm);
  return { config: next, account: norm, deduplicated: false };
}

export function removeChannelAccount(cfg, accountId) {
  const id = String(accountId || '').trim();
  const next = normalizeConfig(cfg);
  const before = next.channelAccounts.length;
  next.channelAccounts = next.channelAccounts.filter((a) => a.id !== id);
  const removed = next.channelAccounts.length < before;
  if (removed) {
    for (const sub of next.subscriptions) {
      if (sub.humanChannel?.accountId === id) {
        sub.humanChannel = {
          ...sub.humanChannel,
          enabled: false,
          accountId: '',
          channelId: '',
          channelName: '',
        };
      }
    }
  }
  return { config: next, removed };
}

export function collectGithubAccountBindings(cfg, accountId = '') {
  const cleanId = normalizeGithubAccountId(accountId);
  if (!cleanId) return [];
  const cleanIdLower = cleanId.toLowerCase();
  const bindings = [];
  for (const r of cfg?.repos || []) {
    if (normalizeGithubAccountId(r?.githubAccountId).toLowerCase() === cleanIdLower) {
      bindings.push({
        type: 'repo',
        repo: r.repo,
        id: r.id,
        label: r.alias || r.repo,
      });
    }
  }
  for (const s of cfg?.subscriptions || []) {
    if (normalizeGithubAccountId(s?.githubAccountId).toLowerCase() === cleanIdLower) {
      bindings.push({
        type: 'subscription',
        repo: s.repo,
        subscriptionId: s.id,
        unit: s.unit,
        label: `${s.repo} (${s.name || s.unit})`,
      });
    }
    for (const m of s?.poolMembers || []) {
      if (normalizeGithubAccountId(m?.githubAccountId).toLowerCase() === cleanIdLower) {
        bindings.push({
          type: 'member',
          repo: s.repo,
          subscriptionId: s.id,
          memberId: m.memberId,
          unit: m.unit,
          label: `${s.repo} (${s.name || s.unit} / ${m.unit})`,
        });
      }
    }
  }
  return bindings;
}

export function upsertGithubAccount(cfg, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid GitHub account configuration');
  }
  const source = String(input.source || '').trim().toLowerCase();
  if (!GITHUB_ACCOUNT_SOURCES.includes(source)) {
    throw new Error(`Invalid GitHub account source: ${input.source || '(empty)'}`);
  }
  const host = normalizeGithubHost(input.host);
  if (!host) {
    throw new Error(`Invalid GitHub host: ${input.host}`);
  }
  const login = normalizeGithubLogin(input.login);
  if (!login) {
    throw new Error('Valid GitHub account login is required');
  }
  const requestedId = normalizeGithubAccountId(input.id);
  const next = normalizeConfig(cfg);
  let idx = requestedId ? next.githubAccounts.findIndex((a) => a.id === requestedId) : -1;
  if (idx < 0 && !requestedId && source === 'gh-cli') {
    idx = next.githubAccounts.findIndex(
      (a) =>
        a.source === 'gh-cli' &&
        a.host === host &&
        a.login.toLowerCase() === login.toLowerCase()
    );
  }
  const now = Date.now();
  const id =
    idx >= 0
      ? next.githubAccounts[idx].id
      : requestedId || `ghacct:${crypto.randomUUID().slice(0, 8)}`;
  const existing = idx >= 0 ? next.githubAccounts[idx] : null;
  const account = normalizeGithubAccountConfig({
    id,
    label: input.label !== undefined ? input.label : existing?.label,
    login,
    host,
    source,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  });
  if (!account) {
    throw new Error('Invalid GitHub account configuration');
  }
  if (idx >= 0) {
    next.githubAccounts[idx] = account;
  } else {
    next.githubAccounts.push(account);
  }
  return { config: next, account, created: idx < 0 };
}

export function removeGithubAccount(cfg, accountId, { unbind = false } = {}) {
  const id = normalizeGithubAccountId(accountId);
  const next = normalizeConfig(cfg);
  const idLower = id.toLowerCase();
  const matchedAcct = id ? next.githubAccounts.find((a) => a.id.toLowerCase() === idLower) : null;
  if (!matchedAcct) {
    return { config: next, removed: false, bindings: [] };
  }
  const bindings = collectGithubAccountBindings(next, matchedAcct.id);
  if (bindings.length > 0 && !unbind) {
    const summary = bindings
      .slice(0, 3)
      .map((b) => b.label)
      .join(', ');
    const extra = bindings.length > 3 ? ` 等 ${bindings.length} 处` : '';
    const err = new Error(
      `GitHub 账号 ${matchedAcct.id} 仍被绑定（${summary}${extra}），请先显式解绑后再删除。`
    );
    err.code = 'GITHUB_ACCOUNT_IN_USE';
    err.accountId = matchedAcct.id;
    err.bindings = bindings;
    throw err;
  }
  if (bindings.length > 0 && unbind) {
    next.repos = next.repos.map((r) => {
      if (r.githubAccountId.toLowerCase() !== idLower && r.accountId !== idLower) return r;
      const { scopeKey: _sk, accountId: _ac, ...rest } = r;
      return normalizeRepoConfig({
        ...rest,
        id: r.id === `repo:${r.scopeKey}` ? undefined : r.id,
        githubAccountId: '',
      });
    });
    next.subscriptions = next.subscriptions.map((s) => {
      const nextMembers = (s.poolMembers || []).map((m) =>
        String(m.githubAccountId || '').toLowerCase() === idLower ? { ...m, githubAccountId: '' } : m
      );
      const subAcctMatches = String(s.githubAccountId || '').toLowerCase() === idLower;
      const scopeAcctMatches = s.accountId === idLower;
      if (!subAcctMatches && !scopeAcctMatches) return { ...s, poolMembers: nextMembers };
      const nextGithubAccountId = subAcctMatches ? '' : s.githubAccountId;
      if (!scopeAcctMatches) {
        return normalizeSubscriptionConfig({ ...s, githubAccountId: nextGithubAccountId, poolMembers: nextMembers });
      }
      const { accountId: _ac, ...rest } = s;
      return normalizeSubscriptionConfig({
        ...rest,
        scopeKey: `${s.gitHost}|default|${s.repo.toLowerCase()}`,
        githubAccountId: nextGithubAccountId,
        poolMembers: nextMembers,
      });
    });
  }
  next.githubAccounts = next.githubAccounts.filter((a) => a.id.toLowerCase() !== idLower);
  return { config: normalizeConfig(next), removed: true, bindings };
}

/**
 * Resolve the effective GitHub account for a given execution scope.
 * Strict priority: poolMember.githubAccountId -> subscription.githubAccountId -> repo.githubAccountId -> null.
 * Fails closed when an explicit githubAccountId does not exist in cfg.githubAccounts.
 */
export function resolveScopedGithubAccount(cfg, { repo = null, subscription = null, member = null } = {}) {
  const subscriptions = Array.isArray(cfg?.subscriptions) ? cfg.subscriptions : [];
  const repos = Array.isArray(cfg?.repos) ? cfg.repos : [];
  const accounts = Array.isArray(cfg?.githubAccounts) ? cfg.githubAccounts : [];

  let subObj = null;
  if (subscription && typeof subscription === 'object') {
    subObj = subscription;
  } else if (typeof subscription === 'string' && subscription.trim()) {
    const subId = subscription.trim();
    subObj = subscriptions.find((s) => s && s.id === subId) || null;
  }

  let memberObj = null;
  if (member && typeof member === 'object') {
    memberObj = member;
  } else if (typeof member === 'string' && member.trim() && subObj) {
    const target = member.trim();
    memberObj =
      (subObj.poolMembers || []).find(
        (m) => m && (m.memberId === target || String(m.unit || '').toLowerCase() === target.toLowerCase())
      ) || null;
  }

  const repoObj = findScopedRepoForAccount(repos, { repo, subObj });

  const memberAccountId = normalizeGithubAccountId(memberObj?.githubAccountId);
  const subAccountId = normalizeGithubAccountId(subObj?.githubAccountId);
  const repoAccountId = normalizeGithubAccountId(repoObj?.githubAccountId);

  const scopedAccountId = memberAccountId || subAccountId || repoAccountId || '';
  if (!scopedAccountId) {
    return null;
  }

  const account = accounts.find((a) => a && a.id === scopedAccountId) || null;
  if (!account) {
    const scope = memberAccountId ? 'member' : subAccountId ? 'subscription' : 'repo';
    const err = new Error(`配置的 GitHub 账号 "${scopedAccountId}" 不存在或已删除`);
    err.code = 'GITHUB_ACCOUNT_NOT_FOUND';
    err.accountId = scopedAccountId;
    err.scope = scope;
    throw err;
  }

  return { ...account };
}
