import fs from 'node:fs';
import path from 'node:path';
import { getConfigPath } from './paths.mjs';

export const ROUTE_MODES = ['pool', 'per-role', 'ephemeral', 'active-pane', 'notify-only'];
export const ROLES = ['control', 'planner', 'sensor', 'worker', 'judge', 'custom'];

export function normalizeRepoSlug(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^git@github\.com:/i, '');
  s = s.replace(/^https?:\/\/github\.com\//i, '');
  s = s.replace(/\.git$/i, '');
  s = s.replace(/^\/+|\/+$/g, '');
  const parts = s.split('/').filter(Boolean);
  if (parts.length < 2) return '';
  return `${parts[0]}/${parts[1]}`;
}

export function normalizeConversationId(raw) {
  const val = String(raw || '').trim();
  if (!val || val.length > 128 || !/^[a-zA-Z0-9._:-]+$/.test(val)) return '';
  return val;
}

function normalizeStringArray(arr, { lower = false } = {}) {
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
  };
}

export function normalizeSubscriptionRules(raw = {}) {
  const itemKindsRaw = normalizeStringArray(raw.itemKinds, { lower: true }).filter(
    (k) => k === 'issue' || k === 'pr'
  );
  const bestOf2Slots = normalizeStringArray(raw.bestOf2Slots);
  return {
    itemKinds: itemKindsRaw.length > 0 ? itemKindsRaw : ['issue'],
    matchAllOpen: Boolean(raw.matchAllOpen),
    allLabels: normalizeStringArray(raw.allLabels),
    anyLabels: normalizeStringArray(raw.anyLabels),
    excludeLabels: normalizeStringArray(raw.excludeLabels),
    wakeAgentIds: normalizeStringArray(raw.wakeAgentIds, { lower: true }),
    watchMentions: normalizeStringArray(raw.watchMentions, { lower: true }).map((h) =>
      h.replace(/^@+/, '')
    ),
    allowSelfWakeMarkers: raw.allowSelfWakeMarkers !== false,
    respectLeases: raw.respectLeases !== false,
    bestOf2Enabled: Boolean(raw.bestOf2Enabled),
    bestOf2Slots: bestOf2Slots.length > 0 ? bestOf2Slots : ['candidate-a', 'candidate-b'],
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

export function normalizeRepoConfig(raw = {}) {
  const repo = normalizeRepoSlug(raw.repo || raw.slug);
  if (!repo) return null;
  const id = String(raw.id || `repo:${repo}`).trim();
  return {
    id,
    repo,
    alias: String(raw.alias || repo.split('/')[1] || repo).trim(),
    localPath: String(raw.localPath || '').trim(),
    enabled: raw.enabled !== false,
    factoryConfigPath: String(raw.factoryConfigPath || 'factory/config.json').trim(),
    allowSelfWakeMarkers: raw.allowSelfWakeMarkers !== false,
  };
}

export function normalizeSubscriptionConfig(raw = {}) {
  const repo = normalizeRepoSlug(raw.repo);
  if (!repo) return null;
  const roleRaw = String(raw.role || 'custom').trim().toLowerCase();
  const role = ROLES.includes(roleRaw) ? roleRaw : 'custom';
  const unit = String(raw.unit || role || 'Agent').trim();
  const id = String(
    raw.id || `sub:${repo}:${unit.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`
  ).trim();
  const routeRaw = String(raw.routeMode || 'per-role').trim();
  const routeMode = ROUTE_MODES.includes(routeRaw) ? routeRaw : 'per-role';
  const poolMembers = Array.isArray(raw.poolMembers)
    ? raw.poolMembers.map((m, i) => normalizePoolMember(m, i))
    : [];

  return {
    id,
    repo,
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
  };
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

export function createDefaultConfig() {
  return {
    version: 1,
    dispatchEnabled: false,
    pollIntervalSec: 30,
    channelPollIntervalSec: 3,
    defaultModel: 'inherit',
    defaultFallbackModels: [],
    notifyDesktop: true,
    defaultOccupancyTtlMin: 45,
    repos: [],
    subscriptions: [],
    channelAccounts: [],
    channelFactoryMeta: normalizeChannelFactoryMeta(),
  };
}

export function normalizeConfig(raw = {}) {
  const base = createDefaultConfig();
  const repos = [];
  const seenRepos = new Set();
  for (const r of Array.isArray(raw.repos) ? raw.repos : []) {
    const norm = normalizeRepoConfig(r);
    if (!norm || seenRepos.has(norm.repo)) continue;
    seenRepos.add(norm.repo);
    repos.push(norm);
  }

  const subscriptions = [];
  const seenSubs = new Set();
  for (const s of Array.isArray(raw.subscriptions) ? raw.subscriptions : []) {
    const norm = normalizeSubscriptionConfig(s);
    if (!norm || seenSubs.has(norm.id)) continue;
    seenSubs.add(norm.id);
    subscriptions.push(norm);
  }

  const channelAccounts = [];
  const seenAccounts = new Set();
  for (const a of Array.isArray(raw.channelAccounts) ? raw.channelAccounts : []) {
    const norm = normalizeChannelAccountConfig(a);
    if (!norm || seenAccounts.has(norm.id)) continue;
    seenAccounts.add(norm.id);
    channelAccounts.push(norm);
  }

  const rawChanSec =
    raw.channelPollIntervalSec === undefined ||
    raw.channelPollIntervalSec === null ||
    raw.channelPollIntervalSec === ''
      ? NaN
      : Number(raw.channelPollIntervalSec);
  const channelPollIntervalSec = Number.isFinite(rawChanSec)
    ? Math.max(3, Math.min(300, Math.round(rawChanSec)))
    : base.channelPollIntervalSec;

  return {
    version: 1,
    dispatchEnabled: Boolean(raw.dispatchEnabled ?? base.dispatchEnabled),
    pollIntervalSec: Math.max(10, Math.min(3600, Number(raw.pollIntervalSec ?? base.pollIntervalSec))),
    channelPollIntervalSec,
    defaultModel: String(raw.defaultModel || base.defaultModel).trim() || 'inherit',
    defaultFallbackModels: normalizeStringArray(raw.defaultFallbackModels),
    notifyDesktop: raw.notifyDesktop !== false,
    defaultOccupancyTtlMin: Math.max(
      5,
      Math.min(480, Number(raw.defaultOccupancyTtlMin ?? base.defaultOccupancyTtlMin))
    ),
    repos,
    subscriptions,
    channelAccounts,
    channelFactoryMeta: normalizeChannelFactoryMeta(raw.channelFactoryMeta),
  };
}

export function loadConfig(configPath = getConfigPath()) {
  try {
    if (!fs.existsSync(configPath)) {
      return createDefaultConfig();
    }
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return normalizeConfig(raw);
  } catch {
    return createDefaultConfig();
  }
}

export function saveConfig(cfg, configPath = getConfigPath()) {
  const normalized = normalizeConfig(cfg);
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${configPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, configPath);
  return normalized;
}

export function upsertRepo(cfg, repoInput) {
  const norm = normalizeRepoConfig(repoInput);
  if (!norm) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const next = normalizeConfig(cfg);
  const idx = next.repos.findIndex((r) => r.repo === norm.repo || r.id === norm.id);
  if (idx >= 0) {
    next.repos[idx] = { ...next.repos[idx], ...norm, id: next.repos[idx].id };
  } else {
    next.repos.push(norm);
  }
  return { config: next, repo: idx >= 0 ? next.repos[idx] : norm };
}

export function removeRepo(cfg, repoOrId) {
  const key = String(repoOrId || '').trim();
  const slug = normalizeRepoSlug(key);
  const next = normalizeConfig(cfg);
  const target = next.repos.find((r) => r.id === key || r.repo === slug || r.repo === key);
  if (!target) {
    return { config: next, removed: false, removedRepo: '' };
  }
  next.repos = next.repos.filter((r) => r.repo !== target.repo);
  next.subscriptions = next.subscriptions.filter((s) => s.repo !== target.repo);
  return { config: next, removed: true, removedRepo: target.repo };
}

export function upsertSubscription(cfg, subInput) {
  const norm = normalizeSubscriptionConfig(subInput);
  if (!norm) {
    throw new Error('Invalid subscription configuration (repo is required)');
  }
  const next = normalizeConfig(cfg);
  if (!next.repos.some((r) => r.repo === norm.repo)) {
    next.repos.push(normalizeRepoConfig({ repo: norm.repo }));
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
  { subscriptionId, memberId = '', conversationId = '', windowMode = '', model, fallbackModels }
) {
  const next = normalizeConfig(cfg);
  const sub = next.subscriptions.find((s) => s.id === String(subscriptionId || '').trim());
  if (!sub) {
    throw new Error(`Subscription not found: ${subscriptionId}`);
  }

  const targetMode = String(windowMode || '').trim();
  const cleanConvId = targetMode === 'ephemeral' ? '' : normalizeConversationId(conversationId);
  if (targetMode !== 'ephemeral' && !cleanConvId) {
    throw new Error('Invalid conversationId');
  }

  const displaced = [];

  if (memberId || sub.routeMode === 'pool') {
    const targetMemberId = String(memberId || '').trim();
    const member = targetMemberId
      ? sub.poolMembers.find(
          (m) =>
            m.memberId === targetMemberId ||
            m.unit.toLowerCase() === targetMemberId.toLowerCase()
        )
      : sub.poolMembers.find((m) => !m.conversationId) || sub.poolMembers[0];

    if (!member) {
      throw new Error(
        targetMemberId
          ? `Pool member not found: ${targetMemberId}`
          : `No pool member available in subscription ${sub.id}`
      );
    }
    if (targetMode !== 'ephemeral' && cleanConvId) {
      for (const s of next.subscriptions) {
        if (s.routeMode === 'pool') {
          for (const m of s.poolMembers || []) {
            if (s.id === sub.id && m.memberId === member.memberId) continue;
            if (m.conversationId === cleanConvId) {
              m.conversationId = '';
              m.windowMode = 'bound';
              displaced.push({
                subscriptionId: s.id,
                memberId: m.memberId,
                label: `${s.name} / ${m.unit}`,
              });
            }
          }
        } else if (s.conversationId === cleanConvId) {
          s.conversationId = '';
          displaced.push({
            subscriptionId: s.id,
            memberId: '',
            label: s.name,
          });
        }
      }
    }
    if (targetMode === 'ephemeral') {
      member.windowMode = 'ephemeral';
      member.conversationId = '';
    } else {
      member.windowMode = 'bound';
      member.conversationId = cleanConvId;
    }
    if (model) member.model = String(model).trim();
    if (Array.isArray(fallbackModels)) {
      member.fallbackModels = normalizeStringArray(fallbackModels);
    }
    return { config: next, subscription: sub, member, displaced };
  }

  if (targetMode !== 'ephemeral' && cleanConvId) {
    for (const s of next.subscriptions) {
      if (s.routeMode === 'pool') {
        for (const m of s.poolMembers || []) {
          if (m.conversationId === cleanConvId) {
            m.conversationId = '';
            m.windowMode = 'bound';
            displaced.push({
              subscriptionId: s.id,
              memberId: m.memberId,
              label: `${s.name} / ${m.unit}`,
            });
          }
        }
      } else if (s.id !== sub.id && s.conversationId === cleanConvId) {
        s.conversationId = '';
        displaced.push({
          subscriptionId: s.id,
          memberId: '',
          label: s.name,
        });
      }
    }
  }

  if (targetMode === 'ephemeral') {
    sub.routeMode = 'ephemeral';
    sub.conversationId = '';
  } else {
    sub.conversationId = cleanConvId;
    if (sub.routeMode === 'ephemeral') {
      sub.routeMode = 'per-role';
    }
  }
  if (model) sub.model = String(model).trim();
  if (Array.isArray(fallbackModels)) {
    sub.fallbackModels = normalizeStringArray(fallbackModels);
  }
  return { config: next, subscription: sub, member: null, displaced };
}

export function upsertChannelAccount(cfg, accountInput) {
  const norm = normalizeChannelAccountConfig(accountInput);
  if (!norm) {
    throw new Error('Invalid channel account configuration (id and provider are required)');
  }
  const next = normalizeConfig(cfg);
  const idx = next.channelAccounts.findIndex((a) => a.id === norm.id);
  if (idx >= 0) {
    const existing = next.channelAccounts[idx];
    next.channelAccounts[idx] = {
      ...existing,
      ...norm,
      installerUserId:
        accountInput?.installerUserId !== undefined
          ? norm.installerUserId
          : String(existing.installerUserId || '').trim(),
      createdAt: existing.createdAt || norm.createdAt,
      updatedAt: Date.now(),
    };
  } else {
    next.channelAccounts.push(norm);
  }
  return { config: next, account: idx >= 0 ? next.channelAccounts[idx] : norm };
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
        };
      }
    }
  }
  return { config: next, removed };
}
