import {
  normalizeLabels,
  PRIORITY_ORDER,
  STAGE_LABELS,
} from './factory-protocol.mjs';
import {
  matchesLabelCompoundRule,
  sortCandidatesByPriority,
} from './rule-engine.mjs';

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

function buildActiveTaskEntry(occ, taskByNumber) {
  const num = Number(occ.number);
  const item = taskByNumber.get(num) || null;
  const labels = item ? normalizeLabels(item.labels ?? item.labels_json) : [];
  const stage = item ? resolveItemStage(item, labels) : '';
  const priority = item ? resolveItemPriority(item, labels) : '';
  const progress = computeTaskPipelineProgress(
    item || { number: num, labels: [] }
  );

  return {
    number: num,
    kind: item?.kind === 'pr' ? 'pr' : 'issue',
    title: item?.title || `#${num}`,
    htmlUrl: item?.html_url || '',
    stage,
    priority,
    slot: String(occ.slot || 'default'),
    unit: String(occ.unit || ''),
    memberId: String(occ.member_id || ''),
    conversationId: String(occ.conversation_id || ''),
    acquiredAt: Number(occ.acquired_at || 0),
    expiresAt: Number(occ.expires_at || 0),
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
  const repo = String(opts.repo || '').trim();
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
    (opts.syncStates && repo ? opts.syncStates[repo] : null) ??
    (db && repo ? db.getRepoSyncState(repo) : null) ?? {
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

  const repoSubs = allSubs.filter((s) => {
    if (!s || typeof s !== 'object') return false;
    if (String(s.repo || '').trim().toLowerCase() !== repoLower) return false;
    if (!includeDisabled && s.enabled === false) return false;
    return true;
  });

  const rawTasks = Array.isArray(opts.tasks)
    ? opts.tasks
    : db
      ? db.listRepoItems({ repo, limit: 250 })
      : [];
  const repoTasks = rawTasks.filter(
    (t) => t && String(t.repo || '').trim().toLowerCase() === repoLower
  );
  const openTasks = repoTasks.filter((t) => t.state === 'open');
  const taskByNumber = new Map(repoTasks.map((t) => [Number(t.number), t]));

  const rawOccupancies = Array.isArray(opts.occupancies)
    ? opts.occupancies
    : db
      ? db.listActiveOccupancy({ repo, nowMs })
      : [];
  const repoOccupancies = rawOccupancies.filter((o) =>
    isActiveOccupancyRow(o, repoLower, nowMs)
  );

  const dispatchLogs = Array.isArray(opts.dispatchLogs)
    ? opts.dispatchLogs
    : db
      ? db.listDispatchLogs({ repo, limit: 120 })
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

  const repoSubIds = new Set(repoSubs.map((s) => s.id));
  const repoAccountIds = new Set(
    repoSubs
      .map((s) => String(s.humanChannel?.accountId || '').trim())
      .filter(Boolean)
  );

  const agents = repoSubs.map((sub) => {
    const routeMode = sub.routeMode || 'per-role';
    const role = sub.role || 'custom';
    const enabled = sub.enabled !== false;

    const subOccupancies = repoOccupancies
      .filter((o) => o.subscription_id === sub.id)
      .sort((a, b) => Number(a.acquired_at || 0) - Number(b.acquired_at || 0));

    const activeTasks = subOccupancies.map((occ) =>
      buildActiveTaskEntry(occ, taskByNumber)
    );
    const activeNumberSet = new Set(activeTasks.map((t) => t.number));

    const subInbox = channelInboxItems.filter(
      (i) => i && i.subscription_id === sub.id
    );
    const claimedInboxCount = subInbox.filter(
      (i) => i.status === 'claimed' || i.status === 'started'
    ).length;
    const pendingInboxCount =
      role === 'control'
        ? subInbox.filter(
            (i) => ['pending', 'waiting_target', 'queued'].includes(i.status)
          ).length
        : 0;

    let memberStates = [];
    let status = 'idle';
    let busyCount = 0;
    let idleCount = 0;
    let readyCount = 0;
    let totalMembers = 0;
    let conversationRunState = '';
    let isConversationActive = false;

    if (!enabled) {
      status = 'disabled';
      if (routeMode === 'pool') {
        const members = Array.isArray(sub.poolMembers) ? sub.poolMembers : [];
        memberStates = members.map((m) => ({
          memberId: m.memberId,
          unit: m.unit,
          windowMode: m.windowMode || 'bound',
          conversationId: m.conversationId || '',
          model: m.model || sub.model || 'inherit',
          modelFamily: m.modelFamily || '',
          capabilities: Array.isArray(m.capabilities) ? m.capabilities : [],
          maxConcurrent: Number(m.maxConcurrent || 1),
          enabled: false,
          status: 'disabled',
          conversationRunState: '',
          activeTasks: [],
        }));
        totalMembers = memberStates.length;
      }
    } else if (routeMode === 'pool') {
      const members = Array.isArray(sub.poolMembers) ? sub.poolMembers : [];
      memberStates = members.map((m) => {
        const memEnabled = m.enabled !== false;
        const memUnitLower = String(m.unit || '').trim().toLowerCase();
        const memOccs = subOccupancies.filter((o) => {
          if (o.member_id) return o.member_id === m.memberId;
          return memUnitLower && String(o.unit || '').trim().toLowerCase() === memUnitLower;
        });
        const memActiveTasks = memOccs.map((occ) =>
          buildActiveTaskEntry(occ, taskByNumber)
        );
        const memConvId = String(m.conversationId || '').trim();
        const memConv = memConvId ? convById.get(memConvId) : null;
        const memRunState = String(memConv?.runState || '');
        const memConvActive = isConversationRunStateBusy(memRunState);
        const memConfigured =
          m.windowMode === 'ephemeral' || Boolean(memConvId);

        let memStatus = 'idle';
        if (!memEnabled) {
          memStatus = 'disabled';
        } else if (memOccs.length > 0 || memConvActive) {
          memStatus = 'busy';
        } else if (!memConfigured) {
          memStatus = 'unbound';
        }

        return {
          memberId: m.memberId,
          unit: m.unit,
          windowMode: m.windowMode || 'bound',
          conversationId: memConvId,
          model: m.model || sub.model || 'inherit',
          modelFamily: m.modelFamily || '',
          capabilities: Array.isArray(m.capabilities) ? m.capabilities : [],
          maxConcurrent: Number(m.maxConcurrent || 1),
          enabled: memEnabled,
          status: memStatus,
          conversationRunState: memRunState,
          activeTasks: memActiveTasks,
        };
      });

      const enabledMembers = memberStates.filter((m) => m.enabled);
      totalMembers = enabledMembers.length;
      busyCount = enabledMembers.filter((m) => m.status === 'busy').length;
      idleCount = enabledMembers.filter((m) => m.status === 'idle').length;
      readyCount = enabledMembers.filter((m) => m.status !== 'unbound').length;

      if (busyCount > 0 || subOccupancies.length > 0) {
        status = 'busy';
      } else if (readyCount === 0) {
        status = 'unbound';
      } else {
        status = 'idle';
      }
    } else {
      const convId = String(sub.conversationId || '').trim();
      const conv = convId ? convById.get(convId) : null;
      conversationRunState = String(conv?.runState || '');
      isConversationActive = isConversationRunStateBusy(conversationRunState);
      const needsBind = routeMode === 'per-role' && !convId;
      const isBusy =
        subOccupancies.length > 0 ||
        claimedInboxCount > 0 ||
        isConversationActive;

      if (isBusy) {
        status = 'busy';
      } else if (needsBind) {
        status = 'unbound';
      } else {
        status = 'idle';
      }

      busyCount = status === 'busy' ? 1 : 0;
      idleCount = status === 'idle' ? 1 : 0;
      readyCount = status === 'unbound' ? 0 : 1;
      totalMembers = 1;
    }

    const effectiveRules = buildEffectiveRulesForAgent(sub);
    const matchedOpen = openTasks.filter(
      (item) =>
        !activeNumberSet.has(Number(item.number)) &&
        matchesItemForAgent(item, sub, effectiveRules)
    );
    const sortedCandidates = sortCandidatesByPriority(
      matchedOpen.map((item) => ({ item }))
    );
    const queuedBusyNumbers = buildQueuedBusyNumberSet(
      dispatchLogs,
      queuedBusyLogs,
      sub.id,
      repoLower
    );

    const pendingTasks = sortedCandidates.map(({ item }) => {
      const labels = normalizeLabels(item.labels ?? item.labels_json);
      const stage = resolveItemStage(item, labels);
      const priority = resolveItemPriority(item, labels);
      const priorityRank = resolveItemPriorityRank(item, priority);
      return {
        number: Number(item.number),
        kind: item.kind === 'pr' ? 'pr' : 'issue',
        title: String(item.title || ''),
        htmlUrl: String(item.html_url || ''),
        stage,
        priority,
        priorityRank,
        queuedBusy: queuedBusyNumbers.has(Number(item.number)),
        updatedAtMs: Number(item.updated_at_ms || 0),
        progress: computeTaskPipelineProgress(item),
      };
    });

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
      maxConcurrent: Number(sub.maxConcurrent || 1),
      status,
      conversationRunState,
      isConversationActive,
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

  return {
    repo,
    agents,
    syncSummary,
  };
}
