import { evaluateRepoDag, evaluateRepoDagFromDb } from './dag.mjs';
import { parseScopeKey, resolveScopeComponents } from './scope-key.mjs';
import {
  normalizeLabels,
  PRIORITY_ORDER,
  STAGE_LABELS,
} from './factory-protocol.mjs';
import {
  matchesLabelCompoundRule,
  normalizeItemAssignees,
  sortCandidatesByPriority,
} from './rule-engine.mjs';

import { parseLivenessTimestampMs, projectActiveLeasesForSubscriptions, shouldSkipPendingDueToActiveLease } from './agent-state-leases.mjs';

export { parseLivenessTimestampMs };

const STAGE_LABEL_TEXT = {
  'stage:spec': '澄清',
  'stage:plan': '规划',
  'stage:sensor': '造测',
  'stage:work': '实施',
  'stage:judge': '验收',
  'stage:human-gate': '人工门禁',
  'stage:merge-queue': '待合并',
  'stage:blocked': '阻塞',
  'stage:done': '已完成',
};

const FAST_PIPELINE_STAGES = [
  'stage:work',
  'stage:judge',
  'stage:merge-queue',
  'stage:done',
];

const FULL_PIPELINE_STAGES = [
  'stage:spec',
  'stage:plan',
  'stage:sensor',
  'stage:work',
  'stage:judge',
  'stage:merge-queue',
];

const DOWNSTREAM_ROLES = new Set(['planner', 'sensor', 'worker', 'judge']);

export const DEFAULT_LIVENESS_GRACE_MS = 120_000;

export function resolveLivenessGraceMs(cfg = null, explicitGraceMs = undefined) {
  const configuredMs = Number.isFinite(Number(cfg?.leaseLivenessGraceSec))
    ? Number(cfg.leaseLivenessGraceSec) * 1000
    : DEFAULT_LIVENESS_GRACE_MS;
  return Math.max(1000, Number(explicitGraceMs ?? configuredMs) || DEFAULT_LIVENESS_GRACE_MS);
}

function getStageLabel(stageKey = '') {
  const clean = String(stageKey || '').trim();
  if (!clean) return '未贴阶段';
  if (STAGE_LABEL_TEXT[clean]) return STAGE_LABEL_TEXT[clean];
  return clean.replace(/^stage:/i, '') || clean;
}

function resolveItemStage(item, labels) {
  const explicit = String(item?.stage || '').trim();
  if (explicit) return explicit;
  return (
    labels.find((l) => STAGE_LABELS.includes(l)) ||
    labels.find((l) => l.startsWith('stage:')) ||
    ''
  );
}

function resolveItemPriority(item, labels) {
  const explicit = String(item?.priority || '').trim();
  if (explicit) return explicit;
  return (
    labels.find((l) => Object.prototype.hasOwnProperty.call(PRIORITY_ORDER, l)) ||
    ''
  );
}

function resolveItemPriorityRank(item, priority) {
  const rank = Number(item?.priority_rank);
  if (Number.isFinite(rank) && rank >= 0 && rank <= 99) return rank;
  if (priority && Object.prototype.hasOwnProperty.call(PRIORITY_ORDER, priority)) {
    return PRIORITY_ORDER[priority];
  }
  return 99;
}

function resolveItemTrack(item, labels) {
  const explicit = String(item?.track || '').trim();
  if (explicit) return explicit;
  return labels.find((l) => l.startsWith('track:')) || '';
}

function insertBeforeOrAppend(list, key, beforeKey) {
  if (list.includes(key)) return list;
  const idx = beforeKey ? list.indexOf(beforeKey) : -1;
  if (idx >= 0) {
    return [...list.slice(0, idx), key, ...list.slice(idx)];
  }
  return [...list, key];
}

/**
 * Compute authentic discrete pipeline progress for a task item without fabricating percentages.
 */
export function computeTaskPipelineProgress(item) {
  const labels = normalizeLabels(item?.labels ?? item?.labels_json);
  const rawStage = resolveItemStage(item, labels);
  const track = resolveItemTrack(item, labels);
  const hasPauseLabel = labels.includes('叫停');
  const hasBlockedLabel =
    rawStage === 'stage:blocked' || labels.includes('stage:blocked');
  const isBlocked = hasBlockedLabel || hasPauseLabel;

  let currentStage = rawStage;
  if (!currentStage && item?.is_merged) {
    currentStage = 'stage:done';
  }
  if (hasBlockedLabel && currentStage !== 'stage:blocked') {
    currentStage = 'stage:blocked';
  }

  const isFast = track === 'track:fast';
  let pipelineKeys = isFast
    ? [...FAST_PIPELINE_STAGES]
    : [...FULL_PIPELINE_STAGES];

  // Underlying pipeline stage when both a normal stage and blocked/pause coexist
  const underlyingStage =
    currentStage === 'stage:blocked'
      ? labels.find(
          (l) =>
            l.startsWith('stage:') &&
            l !== 'stage:blocked' &&
            (STAGE_LABELS.includes(l) || pipelineKeys.includes(l))
        ) || ''
      : currentStage;

  if (isFast && underlyingStage === 'stage:spec') {
    pipelineKeys = ['stage:spec', ...pipelineKeys];
  }
  if (underlyingStage === 'stage:human-gate') {
    pipelineKeys = insertBeforeOrAppend(
      pipelineKeys,
      'stage:human-gate',
      'stage:merge-queue'
    );
  } else if (
    underlyingStage &&
    underlyingStage !== 'stage:blocked' &&
    underlyingStage !== 'stage:done' &&
    !pipelineKeys.includes(underlyingStage)
  ) {
    pipelineKeys = insertBeforeOrAppend(
      pipelineKeys,
      underlyingStage,
      'stage:merge-queue'
    );
  }

  let steps = [];
  let stepIndex = 0;

  if (underlyingStage === 'stage:done') {
    steps = pipelineKeys.map((key, idx) => ({
      key,
      label: getStageLabel(key),
      state:
        isBlocked && idx === pipelineKeys.length - 1 ? 'blocked' : 'done',
    }));
    stepIndex = pipelineKeys.length;
  } else if (underlyingStage && pipelineKeys.includes(underlyingStage)) {
    const activeIdx = pipelineKeys.indexOf(underlyingStage);
    steps = pipelineKeys.map((key, idx) => {
      if (idx < activeIdx) {
        return { key, label: getStageLabel(key), state: 'done' };
      }
      if (idx === activeIdx) {
        return {
          key,
          label: getStageLabel(key),
          state: isBlocked ? 'blocked' : 'active',
        };
      }
      return { key, label: getStageLabel(key), state: 'pending' };
    });
    stepIndex = activeIdx + 1;
  } else {
    steps = pipelineKeys.map((key) => ({
      key,
      label: getStageLabel(key),
      state: 'pending',
    }));
    if (isBlocked) {
      steps.push({
        key: 'stage:blocked',
        label: getStageLabel('stage:blocked'),
        state: 'blocked',
      });
    }
    stepIndex = 0;
  }

  let stageLabel = '未贴阶段';
  if (currentStage) {
    const baseLabel = getStageLabel(currentStage);
    stageLabel =
      hasPauseLabel && currentStage !== 'stage:blocked'
        ? `${baseLabel} (叫停)`
        : baseLabel;
  } else if (hasPauseLabel) {
    stageLabel = '已叫停';
  }

  return {
    stepIndex,
    totalSteps: steps.length,
    currentStage,
    stageLabel,
    isBlocked,
    steps,
  };
}

export function isConversationRunStateBusy(runState = '') {
  const s = String(runState || '').trim().toUpperCase();
  if (!s) return false;
  if (/IDLE|WAITING|DONE|STOPPED|COMPLETED|ERROR/.test(s)) return false;
  return /(RUNNING|BUSY|THINKING|EXECUTING|STREAMING|IN_PROGRESS|ACTIVE)/.test(
    s
  );
}

export function isConversationRunStateInactive(runState = '') {
  const s = String(runState || '').trim().toUpperCase();
  if (!s) return false;
  if (isConversationRunStateBusy(s)) return false;
  return /(IDLE|STOPPED|ERROR|DONE|COMPLETED|FAILED|CANCELLED|TERMINATED)/.test(s);
}

function isActiveOccupancyRow(occ, repoLower, nowMs) {
  if (!occ || typeof occ !== 'object') return false;
  if (String(occ.repo || '').trim().toLowerCase() !== repoLower) return false;
  if (occ.status && occ.status !== 'busy') return false;
  if (occ.expires_at !== undefined && occ.expires_at !== null) {
    const exp = Number(occ.expires_at);
    if (Number.isFinite(exp) && exp > 0 && exp <= nowMs) return false;
  }
  return true;
}

function findObservationForConv(observations, convId) {
  if (!observations || typeof observations !== 'object' || !convId) return null;
  if (observations[convId] && typeof observations[convId] === 'object') {
    return observations[convId];
  }
  const prefix = `${convId}:`;
  let best = null;
  let bestUpdated = -1;
  for (const [k, v] of Object.entries(observations)) {
    if (!k.startsWith(prefix) || !v || typeof v !== 'object') continue;
    const upd = Number(v.updatedAt || v.firstInactiveAt || v.lastBusyAt || 0);
    if (upd >= bestUpdated) {
      bestUpdated = upd;
      best = v;
    }
  }
  return best;
}

function evaluateOccupancyLiveness({
  occ,
  fallbackConvId = '',
  convById,
  observations,
  livenessEnabled,
  nowMs,
  graceMs,
}) {
  const convId = String(occ?.conversation_id || fallbackConvId || '').trim();
  if (!livenessEnabled || !convId) {
    return {
      liveness: 'unknown',
      isStalled: false,
      conversationRunState: '',
      lastActiveAt: 0,
      inactiveSinceAt: 0,
    };
  }
  const conv = convById.get(convId);
  if (!conv) {
    return {
      liveness: 'unknown',
      isStalled: false,
      conversationRunState: '',
      lastActiveAt: 0,
      inactiveSinceAt: 0,
    };
  }

  const runState = String(conv.runState || '').trim();
  const updateTimeMs = parseLivenessTimestampMs(conv.updateTime);
  if (isConversationRunStateBusy(runState)) {
    return {
      liveness: 'running',
      isStalled: false,
      conversationRunState: runState,
      lastActiveAt: updateTimeMs || nowMs,
      inactiveSinceAt: 0,
    };
  }
  if (!isConversationRunStateInactive(runState)) {
    return {
      liveness: 'unknown',
      isStalled: false,
      conversationRunState: runState,
      lastActiveAt: updateTimeMs,
      inactiveSinceAt: 0,
    };
  }

  const obs = findObservationForConv(observations, convId);
  const acquiredAtMs = Number(occ?.acquired_at || 0);
  const dispatchedAtMs =
    acquiredAtMs > 0 ? acquiredAtMs : updateTimeMs > 0 ? updateTimeMs : 0;
  if (dispatchedAtMs <= 0) {
    return {
      liveness: 'unknown',
      isStalled: false,
      conversationRunState: runState,
      lastActiveAt: updateTimeMs,
      inactiveSinceAt: 0,
    };
  }

  let inactiveSinceMs = dispatchedAtMs;
  if (updateTimeMs > 0) {
    inactiveSinceMs = Math.max(dispatchedAtMs, updateTimeMs);
  } else if (obs && Number(obs.lastBusyAt || 0) > 0) {
    const firstInactiveAt =
      Number(obs.firstInactiveAt || 0) > 0 ? Number(obs.firstInactiveAt) : nowMs;
    inactiveSinceMs = Math.max(dispatchedAtMs, firstInactiveAt);
  }

  const isStalled =
    nowMs - dispatchedAtMs >= graceMs && nowMs - inactiveSinceMs >= graceMs;
  const lastActiveAt =
    updateTimeMs || Number(obs?.lastBusyAt || 0) || acquiredAtMs || 0;

  return {
    liveness: isStalled ? 'stalled' : 'idle_grace',
    isStalled,
    conversationRunState: runState,
    lastActiveAt,
    inactiveSinceAt: inactiveSinceMs,
  };
}

function buildActiveTaskEntry(occ, taskByNumber, livenessInfo = null, dag = null) {
  const num = Number(occ.number);
  const item = taskByNumber.get(num) || null;
  const labels = item ? normalizeLabels(item.labels ?? item.labels_json) : [];
  const stage = item ? resolveItemStage(item, labels) : '';
  const priority = item ? resolveItemPriority(item, labels) : '';
  const progress = computeTaskPipelineProgress(
    item || { number: num, labels: [] }
  );

  const depMeta = dag?.metaByNumber?.get(num) || {
    dependencyState: item?.dependencyState || 'ready',
    blockedByOpen: Array.isArray(item?.blockedByOpen) ? item.blockedByOpen : [],
    cyclePeers: Array.isArray(item?.cyclePeers) ? item.cyclePeers : [],
  };

  return {
    number: num,
    kind: item?.kind === 'pr' ? 'pr' : 'issue',
    title: item?.title || `#${num}`,
    htmlUrl: item?.html_url || '',
    stage,
    priority,
    assignees: normalizeItemAssignees(item),
    slot: String(occ.slot || 'default'),
    unit: String(occ.unit || ''),
    memberId: String(occ.member_id || ''),
    conversationId: String(occ.conversation_id || ''),
    acquiredAt: Number(occ.acquired_at || 0),
    expiresAt: Number(occ.expires_at || 0),
    source: 'occupancy',
    liveness: livenessInfo?.liveness || 'unknown',
    isStalled: Boolean(livenessInfo?.isStalled),
    conversationRunState: livenessInfo?.conversationRunState || '',
    lastActiveAt: Number(livenessInfo?.lastActiveAt || 0),
    inactiveSinceAt: Number(livenessInfo?.inactiveSinceAt || 0),
    dependencyState: depMeta.dependencyState,
    blockedByOpen: depMeta.blockedByOpen,
    ...(depMeta.cyclePeers?.length ? { cyclePeers: depMeta.cyclePeers } : {}),
    progress,
  };
}

function buildEffectiveRulesForAgent(sub) {
  const rules = sub?.rules && typeof sub.rules === 'object' ? sub.rules : {};
  const role = String(sub?.role || 'custom').trim().toLowerCase();
  if (!DOWNSTREAM_ROLES.has(role)) {
    return rules;
  }

  const allLabels = Array.isArray(rules.allLabels) ? rules.allLabels : [];
  const anyLabels = Array.isArray(rules.anyLabels) ? rules.anyLabels : [];
  const explicitSet = new Set([...allLabels, ...anyLabels]);
  const baseExclude = Array.isArray(rules.excludeLabels)
    ? rules.excludeLabels
    : [];
  const excludeSet = new Set(baseExclude);
  if (!explicitSet.has('stage:blocked')) {
    excludeSet.add('stage:blocked');
  }
  if (!explicitSet.has('叫停')) {
    excludeSet.add('叫停');
  }

  return {
    ...rules,
    excludeLabels: Array.from(excludeSet),
  };
}

function matchesItemForAgent(item, sub, effectiveRules) {
  const role = String(sub?.role || 'custom').trim().toLowerCase();
  if (DOWNSTREAM_ROLES.has(role)) {
    const labels = normalizeLabels(item?.labels ?? item?.labels_json);
    const stage = resolveItemStage(item, labels);
    const explicitlyTargetsBlocked =
      (effectiveRules.allLabels || []).includes('stage:blocked') ||
      (effectiveRules.anyLabels || []).includes('stage:blocked');
    if (!explicitlyTargetsBlocked && stage === 'stage:blocked') {
      return false;
    }
  }
  return matchesLabelCompoundRule(item, effectiveRules);
}

function buildQueuedBusyNumberSet(dispatchLogs, queuedBusyLogs, subId, repoLower) {
  const latestByNumber = new Map();
  const ingest = (log) => {
    if (!log || typeof log !== 'object') return;
    if (String(log.subscription_id || '') !== subId) return;
    if (String(log.repo || '').trim().toLowerCase() !== repoLower) return;
    const num = Number(log.number);
    if (!Number.isFinite(num) || num <= 0) return;

    const ts = Number(log.updated_at || log.created_at || 0);
    const id = Number(log.id || 0);
    const prev = latestByNumber.get(num);
    if (
      !prev ||
      ts > prev.ts ||
      (ts === prev.ts && id > prev.id) ||
      (ts === prev.ts && id === prev.id && log.status === 'queued_busy')
    ) {
      latestByNumber.set(num, { status: log.status, ts, id });
    }
  };

  for (const log of dispatchLogs) ingest(log);
  for (const log of queuedBusyLogs) ingest(log);

  const queuedNumbers = new Set();
  for (const [num, entry] of latestByNumber.entries()) {
    if (entry.status === 'queued_busy') {
      queuedNumbers.add(num);
    }
  }
  return queuedNumbers;
}

function computeChannelLastPollAt(
  repoSubIds,
  repoAccountIds,
  channelCursors,
  channelRuntimeStatus
) {
  let latest = 0;

  for (const c of channelCursors) {
    if (!c || !repoSubIds.has(c.subscription_id)) continue;
    const ts = Number(c.last_poll_at || 0);
    if (ts > latest) latest = ts;
  }

  if (channelRuntimeStatus && typeof channelRuntimeStatus === 'object') {
    for (const [accountId, rt] of Object.entries(channelRuntimeStatus)) {
      if (!rt || typeof rt !== 'object') continue;
      const matchesAccount = repoAccountIds.has(accountId);
      const matchesSub =
        Array.isArray(rt.subscriptionIds) &&
        rt.subscriptionIds.some((sid) => repoSubIds.has(sid));
      if (!matchesAccount && !matchesSub) continue;

      const pollTs = Number(rt.lastPollAt || 0);
      const eventTs = Number(rt.lastEventAt || 0);
      if (pollTs > latest) latest = pollTs;
      if (eventTs > latest) latest = eventTs;
    }
  }

  return latest;
}

function resolveRoleStatus({ hasConfirmedRunning, hasStalled, hasLeaseTask, needsBind }) {
  if (hasConfirmedRunning) return 'busy';
  if (hasStalled) return 'stalled';
  if (hasLeaseTask) return 'busy';
  return needsBind ? 'unbound' : 'idle';
}

function buildPoolMemberState(m, sub, overrides = {}) {
  const memConvId = String(m.conversationId || '').trim();
  const memWindowBound = m.windowBound !== undefined ? Boolean(m.windowBound) : Boolean(memConvId);
  return {
    memberId: m.memberId,
    unit: m.unit,
    windowMode: m.windowMode || 'bound',
    conversationId: memConvId,
    windowBound: memWindowBound,
    boundNodeId: String(m.boundNodeId ?? m.nodeId ?? ''),
    boundHostId: String(m.boundHostId ?? m.hostId ?? ''),
    model: m.model || sub.model || 'inherit',
    modelFamily: m.modelFamily || '',
    capabilities: Array.isArray(m.capabilities) ? m.capabilities : [],
    maxConcurrent: Number(m.maxConcurrent || 1),
    enabled: false,
    status: 'disabled',
    conversationRunState: '',
    lastActiveAt: 0,
    isStalled: false,
    stalledCount: 0,
    activeTasks: [],
    ...overrides,
  };
}

/**
 * Aggregate runtime states for all enabled role subscriptions and pool members of a repository,
 * along with its GitHub / Sidecar / Channel sync timestamps.
 */
export function buildAgentStatesForRepo(repoOrOpts = {}, maybeOpts = {}) {
  const opts =
    typeof repoOrOpts === 'string'
      ? { ...maybeOpts, repo: repoOrOpts }
      : repoOrOpts && typeof repoOrOpts === 'object'
        ? repoOrOpts
        : {};

  const db = opts.db || null;
  const cfg = opts.cfg || null;
  const rawRepoOrScope = String(opts.scopeKey || opts.scope_key || opts.repo || '').trim();
  const parsedDirect = rawRepoOrScope ? parseScopeKey(rawRepoOrScope) : null;
  const explicitRepoSlug = String(opts.repo || parsedDirect?.repo || '').trim();
  const matchedRepos =
    !parsedDirect && explicitRepoSlug && cfg?.repos
      ? (cfg.repos || []).filter((r) => r.repo.toLowerCase() === explicitRepoSlug.toLowerCase())
      : [];
  const matchedScope =
    parsedDirect ||
    (opts.scopeKey ? resolveScopeComponents({ scopeKey: opts.scopeKey, ...(explicitRepoSlug ? { repo: explicitRepoSlug } : {}) }) : null) ||
    (matchedRepos.length === 1 ? resolveScopeComponents(matchedRepos[0]) : null) ||
    (explicitRepoSlug ? resolveScopeComponents({ repo: explicitRepoSlug }) : null);
  const scopeKey = matchedScope?.scopeKey || '';
  const repo = explicitRepoSlug || matchedScope?.repo || '';
  const repoLower = repo.toLowerCase();
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const includeDisabled = Boolean(opts.includeDisabled);

  const sidecar =
    opts.sidecar ?? (db ? db.getKv('sidecar_heartbeat', null) : null) ?? {
      running: false,
      lastTickAt: 0,
    };

  const syncState =
    opts.syncState ??
    (opts.syncStates && scopeKey ? opts.syncStates[scopeKey] : null) ??
    (opts.syncStates && repo ? opts.syncStates[repo] : null) ??
    (db && scopeKey ? db.getRepoSyncState(scopeKey) : null) ?? {
      scope_key: scopeKey,
      repo,
      last_poll_at: 0,
    };

  if (!repo) {
    return {
      repo: '',
      agents: [],
      syncSummary: {
        githubLastPollAt: Number(syncState?.last_poll_at || 0),
        sidecarLastTickAt: Number(sidecar?.lastTickAt || 0),
        sidecarRunning: Boolean(sidecar?.running),
        channelLastPollAt: 0,
        activeAgentCount: 0,
        totalAgentCount: 0,
      },
    };
  }

  const allSubs = Array.isArray(opts.subscriptions)
    ? opts.subscriptions
    : Array.isArray(cfg?.subscriptions)
      ? cfg.subscriptions
      : [];

  const allRepoSubs = allSubs.filter((s) => {
    if (!s || typeof s !== 'object') return false;
    if (scopeKey && s.scopeKey) {
      if (s.scopeKey !== scopeKey) return false;
    } else if (String(s.repo || '').trim().toLowerCase() !== repoLower) {
      return false;
    }
    return true;
  });
  const repoSubs = includeDisabled
    ? allRepoSubs
    : allRepoSubs.filter((s) => s.enabled !== false);

  const rawTasks = Array.isArray(opts.tasks)
    ? opts.tasks
    : db
      ? db.listRepoItems({ scopeKey, limit: 250 })
      : [];
  const repoTasks = rawTasks.filter((t) => {
    if (!t) return false;
    if (scopeKey && (t.scope_key || t.scopeKey)) {
      return (t.scope_key || t.scopeKey) === scopeKey;
    }
    return String(t.repo || '').trim().toLowerCase() === repoLower;
  });
  const openTasks = repoTasks.filter((t) => t.state === 'open');
  const taskByNumber = new Map(repoTasks.map((t) => [Number(t.number), t]));
  const dag = Array.isArray(opts.dependencies)
    ? evaluateRepoDag(repo, repoTasks, opts.dependencies)
    : db
      ? evaluateRepoDagFromDb(db, scopeKey || repo, repoTasks)
      : evaluateRepoDag(repo, repoTasks, []);

  const rawOccupancies = Array.isArray(opts.occupancies)
    ? opts.occupancies
    : db
      ? db.listActiveOccupancy({ scopeKey, nowMs })
      : [];
  const repoOccupancies = rawOccupancies.filter((o) =>
    isActiveOccupancyRow(o, repoLower, nowMs) && (!scopeKey || !(o.scope_key || o.scopeKey) || (o.scope_key || o.scopeKey) === scopeKey)
  );

  const dispatchLogs = Array.isArray(opts.dispatchLogs)
    ? opts.dispatchLogs
    : db
      ? db.listDispatchLogs({ scopeKey, limit: 120 })
      : [];
  const queuedBusyLogs = Array.isArray(opts.queuedBusyLogs)
    ? opts.queuedBusyLogs
    : db
      ? db.listQueuedBusyDispatches('', 200)
      : [];

  const channelInboxItems = Array.isArray(opts.channelInboxItems)
    ? opts.channelInboxItems
    : Array.isArray(opts.channelInboxSummary?.items)
      ? opts.channelInboxSummary.items
      : db
        ? db.listChannelInboxItems({
            statuses: ['pending', 'waiting_target', 'claimed', 'queued', 'started'],
            limit: 200,
          })
        : [];

  const channelCursors = Array.isArray(opts.channelCursors)
    ? opts.channelCursors
    : db
      ? db.listChannelCursors()
      : [];

  const channelRuntimeStatus =
    opts.channelRuntimeStatus ??
    (db ? db.getKv('channel_runtime_status', {}) : {}) ??
    {};

  const localConversations = Array.isArray(opts.localConversations)
    ? opts.localConversations
    : [];
  const convById = new Map();
  for (const c of localConversations) {
    const id = String(c?.id || c?.conversationId || '').trim();
    if (id) convById.set(id, c);
  }

  const rawLivenessProbe = String(opts.livenessProbe || '').trim().toLowerCase();
  const livenessEnabled =
    rawLivenessProbe === 'none'
      ? false
      : rawLivenessProbe === 'api'
        ? true
        : convById.size > 0;
  const graceMs = resolveLivenessGraceMs(cfg, opts.livenessGraceMs);
  const livenessObservations =
    opts.livenessObservations ??
    (db ? db.getKv('lease_liveness_observations', {}) : {}) ??
    {};

  const repoSubIds = new Set(repoSubs.map((s) => s.id));
  const repoAccountIds = new Set(
    repoSubs
      .map((s) => String(s.humanChannel?.accountId || '').trim())
      .filter(Boolean)
  );

  const occTasksBySubId = new Map();
  for (const sub of repoSubs) {
    if (sub.enabled === false) {
      occTasksBySubId.set(sub.id, []);
      continue;
    }
    const routeMode = sub.routeMode || 'per-role';
    const subOccupancies = repoOccupancies
      .filter((o) => o.subscription_id === sub.id)
      .sort((a, b) => Number(a.acquired_at || 0) - Number(b.acquired_at || 0));

    const poolMemberByUnitOrId = new Map();
    if (routeMode === 'pool' && Array.isArray(sub.poolMembers)) {
      for (const m of sub.poolMembers) {
        if (m.memberId) poolMemberByUnitOrId.set(`id:${m.memberId}`, m);
        const ul = String(m.unit || '').trim().toLowerCase();
        if (ul) poolMemberByUnitOrId.set(`unit:${ul}`, m);
      }
    }

    occTasksBySubId.set(
      sub.id,
      subOccupancies.map((occ) => {
        const matchedMember =
          routeMode === 'pool'
            ? (occ.member_id ? poolMemberByUnitOrId.get(`id:${occ.member_id}`) : null) ||
              poolMemberByUnitOrId.get(`unit:${String(occ.unit || '').trim().toLowerCase()}`)
            : null;
        const fallbackConvId =
          matchedMember?.conversationId || (routeMode !== 'pool' ? sub.conversationId : '') || '';
        const livenessInfo = evaluateOccupancyLiveness({
          occ,
          fallbackConvId,
          convById,
          observations: livenessObservations,
          livenessEnabled,
          nowMs,
          graceMs,
        });
        return buildActiveTaskEntry(occ, taskByNumber, livenessInfo, dag);
      })
    );
  }

  const matchLeaseItem = (item, targetSub) => matchesItemForAgent(item, targetSub, buildEffectiveRulesForAgent(targetSub));
  const projectedLeasesBySubId = projectActiveLeasesForSubscriptions({
    openTasks,
    allRepoSubs,
    activeTasksBySubId: occTasksBySubId,
    taskByNumber,
    dag,
    matchItemFn: matchLeaseItem,
    nowMs,
    normalizeAssigneesFn: (it) => normalizeItemAssignees(it),
    resolveStageFn: (it) => resolveItemStage(it, normalizeLabels(it?.labels ?? it?.labels_json)),
    resolvePriorityFn: (it) => resolveItemPriority(it, normalizeLabels(it?.labels ?? it?.labels_json)),
    computeProgressFn: (it) => computeTaskPipelineProgress(it),
  });

  const agents = repoSubs.map((sub) => {
    const routeMode = sub.routeMode || 'per-role';
    const role = sub.role || 'custom';
    const enabled = sub.enabled !== false;

    const occTasks = occTasksBySubId.get(sub.id) || [];
    const leaseTasks = enabled ? projectedLeasesBySubId.get(sub.id) || [] : [];
    const activeTasks = enabled ? [...occTasks, ...leaseTasks] : [];
    const activeNumberSet = new Set(activeTasks.map((t) => t.number));
    const subInbox = channelInboxItems.filter((i) => i && i.subscription_id === sub.id);
    const claimedInboxCount = enabled ? subInbox.filter((i) => i.status === 'claimed' || i.status === 'started').length : 0;
    const pendingInboxCount = enabled && role === 'control' ? subInbox.filter((i) => ['pending', 'waiting_target', 'queued'].includes(i.status)).length : 0;

    let memberStates = [];
    let status = 'idle';
    let busyCount = 0;
    let stalledCount = 0;
    let idleCount = 0;
    let readyCount = 0;
    let totalMembers = 0;
    let conversationRunState = '';
    let isConversationActive = false;
    let lastActiveAt = 0;
    const subBoundNodeId = String(sub.boundNodeId ?? sub.nodeId ?? '');
    const subBoundHostId = String(sub.boundHostId ?? sub.hostId ?? '');

    if (!enabled) {
      status = 'disabled';
      if (routeMode === 'pool') {
        const members = Array.isArray(sub.poolMembers) ? sub.poolMembers : [];
        memberStates = members.map((m) => buildPoolMemberState(m, sub));
        totalMembers = memberStates.length;
      }
    } else if (routeMode === 'pool') {
      const members = Array.isArray(sub.poolMembers) ? sub.poolMembers : [];
      let hasConfirmedMemberRunning = false;
      memberStates = members.map((m) => {
        const memEnabled = m.enabled !== false;
        const memUnitLower = String(m.unit || '').trim().toLowerCase();
        const memActiveTasks = memEnabled
          ? activeTasks.filter((at) => (at.memberId ? at.memberId === m.memberId : Boolean(memUnitLower && String(at.unit || '').trim().toLowerCase() === memUnitLower)))
          : [];
        const memConvId = String(m.conversationId || '').trim();
        const memConv = memConvId ? convById.get(memConvId) : null;
        const memBoundRunState = String(memConv?.runState || '');
        const memConvActive = livenessEnabled && isConversationRunStateBusy(memBoundRunState);
        const memWindowBound = m.windowBound !== undefined ? Boolean(m.windowBound) : Boolean(memConvId);
        const memConfigured = m.windowMode === 'ephemeral' || memWindowBound;
        const memHasConfirmedRunning = memActiveTasks.some((t) => !t.isStalled && t.source !== 'github_lease');
        if (memEnabled && (memHasConfirmedRunning || memConvActive)) hasConfirmedMemberRunning = true;
        const memStalledTasks = memActiveTasks.filter((t) => t.isStalled);
        const memStatus = !memEnabled
          ? 'disabled'
          : resolveRoleStatus({
              hasConfirmedRunning: memHasConfirmedRunning || memConvActive,
              hasStalled: memStalledTasks.length > 0,
              hasLeaseTask: memActiveTasks.some((t) => t.source === 'github_lease'),
              needsBind: !memConfigured,
            });

        const memLastActiveAt =
          memActiveTasks.reduce((max, t) => Math.max(max, Number(t.lastActiveAt || 0)), 0) ||
          parseLivenessTimestampMs(memConv?.updateTime);
        const memEffectiveRunState =
          memBoundRunState || memActiveTasks.find((t) => t.conversationRunState)?.conversationRunState || '';

        return buildPoolMemberState(m, sub, {
          enabled: memEnabled,
          status: memStatus,
          conversationRunState: memEffectiveRunState,
          lastActiveAt: memLastActiveAt,
          isStalled: memStatus === 'stalled',
          stalledCount: memStalledTasks.length,
          activeTasks: memActiveTasks,
        });
      });

      const enabledMembers = memberStates.filter((m) => m.enabled);
      totalMembers = enabledMembers.length;
      busyCount = enabledMembers.filter((m) => m.status === 'busy').length;
      stalledCount = enabledMembers.filter((m) => m.status === 'stalled').length;
      idleCount = enabledMembers.filter((m) => m.status === 'idle').length;
      readyCount = enabledMembers.filter((m) => m.status !== 'unbound').length;

      status = resolveRoleStatus({
        hasConfirmedRunning:
          hasConfirmedMemberRunning ||
          activeTasks.some((t) => !t.isStalled && t.source !== 'github_lease') ||
          claimedInboxCount > 0,
        hasStalled: stalledCount > 0 || activeTasks.some((t) => t.isStalled),
        hasLeaseTask: activeTasks.some((t) => t.source === 'github_lease'),
        needsBind: readyCount === 0,
      });
      lastActiveAt = Math.max(
        0,
        ...memberStates.map((m) => Number(m.lastActiveAt || 0)),
        ...activeTasks.map((t) => Number(t.lastActiveAt || 0))
      );
    } else {
      const convId = String(sub.conversationId || '').trim();
      const boundConv = convId ? convById.get(convId) : null;
      const occConvId = String(occTasks[0]?.conversationId || '').trim();
      const occConv = occConvId ? convById.get(occConvId) : null;
      const effectiveConv = boundConv || occConv;
      conversationRunState = String(effectiveConv?.runState || activeTasks.find((t) => t.conversationRunState)?.conversationRunState || '');
      isConversationActive = livenessEnabled && isConversationRunStateBusy(conversationRunState);
      const subWindowBound = sub.windowBound !== undefined ? Boolean(sub.windowBound) : Boolean(convId);
      status = resolveRoleStatus({
        hasConfirmedRunning:
          activeTasks.some((t) => !t.isStalled && t.source !== 'github_lease') ||
          claimedInboxCount > 0 ||
          isConversationActive,
        hasStalled: activeTasks.some((t) => t.isStalled),
        hasLeaseTask: activeTasks.some((t) => t.source === 'github_lease'),
        needsBind: routeMode === 'per-role' && !subWindowBound,
      });

      busyCount = status === 'busy' ? 1 : 0;
      stalledCount = status === 'stalled' ? 1 : 0;
      idleCount = status === 'idle' ? 1 : 0;
      readyCount = status === 'unbound' ? 0 : 1;
      totalMembers = 1;
      lastActiveAt =
        activeTasks.reduce((max, t) => Math.max(max, Number(t.lastActiveAt || 0)), 0) ||
        parseLivenessTimestampMs(effectiveConv?.updateTime);
    }

    const effectiveRules = buildEffectiveRulesForAgent(sub);
    const matchedOpen = openTasks.filter((item) => !activeNumberSet.has(Number(item.number)) && matchesItemForAgent(item, sub, effectiveRules) && !shouldSkipPendingDueToActiveLease(item, sub, allRepoSubs, matchLeaseItem, nowMs));
    const sortedCandidates = sortCandidatesByPriority(matchedOpen.map((item) => ({ item })));
    const queuedBusyNumbers = buildQueuedBusyNumberSet(dispatchLogs, queuedBusyLogs, sub.id, repoLower);
    const agentWindowBound = sub.windowBound !== undefined
      ? Boolean(sub.windowBound)
      : routeMode === 'pool'
        ? memberStates.some((m) => m.windowBound)
        : Boolean(String(sub.conversationId || '').trim());

    const pendingTasks = enabled
      ? sortedCandidates.map(({ item }) => {
          const labels = normalizeLabels(item.labels ?? item.labels_json);
          const stage = resolveItemStage(item, labels);
          const priority = resolveItemPriority(item, labels);
          const priorityRank = resolveItemPriorityRank(item, priority);
          const depMeta = dag.metaByNumber.get(Number(item.number)) || {
            dependencyState: item.dependencyState || 'ready',
            blockedByOpen: Array.isArray(item.blockedByOpen) ? item.blockedByOpen : [],
            cyclePeers: Array.isArray(item.cyclePeers) ? item.cyclePeers : [],
          };
          return {
            number: Number(item.number),
            kind: item.kind === 'pr' ? 'pr' : 'issue',
            title: String(item.title || ''),
            htmlUrl: String(item.html_url || ''),
            stage,
            priority,
            priorityRank,
            assignees: normalizeItemAssignees(item),
            queuedBusy: queuedBusyNumbers.has(Number(item.number)),
            updatedAtMs: Number(item.updated_at_ms || 0),
            dependencyState: depMeta.dependencyState,
            blockedByOpen: depMeta.blockedByOpen,
            ...(depMeta.cyclePeers?.length ? { cyclePeers: depMeta.cyclePeers } : {}),
            progress: computeTaskPipelineProgress(item),
          };
        })
      : [];

    return {
      subscriptionId: sub.id,
      repo: sub.repo,
      unit: sub.unit,
      name: sub.name || sub.unit,
      role,
      routeMode,
      enabled,
      model: sub.model || 'inherit',
      conversationId: sub.conversationId || '',
      windowBound: agentWindowBound,
      boundNodeId: subBoundNodeId,
      boundHostId: subBoundHostId,
      maxConcurrent: Number(sub.maxConcurrent || 1),
      status,
      conversationRunState,
      isConversationActive,
      lastActiveAt,
      isStalled: status === 'stalled',
      stalledCount,
      claimedInboxCount,
      busyCount,
      idleCount,
      readyCount,
      totalMembers,
      memberStates,
      activeTasks,
      pendingTasks,
      pendingInboxCount,
      pendingCount: pendingTasks.length + pendingInboxCount,
    };
  });

  const channelLastPollAt = computeChannelLastPollAt(
    repoSubIds,
    repoAccountIds,
    channelCursors,
    channelRuntimeStatus
  );

  const syncSummary = {
    githubLastPollAt: Number(syncState?.last_poll_at || 0),
    sidecarLastTickAt: Number(sidecar?.lastTickAt || 0),
    sidecarRunning: Boolean(sidecar?.running),
    channelLastPollAt,
    activeAgentCount: agents.filter((a) => a.status === 'busy').length,
    totalAgentCount: agents.length,
  };

  return { repo, agents, syncSummary };
}
