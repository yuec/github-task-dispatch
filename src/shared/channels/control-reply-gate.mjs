import { buildAgentStatesForRepo } from '../agent-state.mjs';
import { normalizeConversationId, normalizeRepoSlug } from '../config.mjs';
import {
  evaluateRepoDagFromDb,
  isItemClosedOrDone,
  resolveItemStageValue,
} from '../dag.mjs';
import { normalizeLabels } from '../factory-protocol.mjs';
import { resolveSubscriptionScopeKey } from '../scope-key.mjs';
import { extractLinkedIssueNumbers, listTasksAnchoredToThread, resolveTaskThreadAnchor } from './engine/anchoring.mjs';

const DELIVERY_ATTENTION_STATUSES = new Set([
  'failed',
  'waiting_target',
  'blocked_hop_limit',
  'unconfirmed',
]);

export function normalizeGateHostId(raw) {
  return String(raw || '').trim().toLowerCase();
}

/**
 * Resolve the authoritative Control subscription in the same repository scope.
 */
export function resolveScopedControlSubscription(subscriptions = [], scopeKey = '') {
  const list = Array.isArray(subscriptions) ? subscriptions : [];
  const cleanScope = String(scopeKey || '').trim();
  const inScope = (s) => {
    if (!s || s.role !== 'control') return false;
    if (!cleanScope) return true;
    const subScope = resolveSubscriptionScopeKey(s);
    return !subScope || subScope === cleanScope;
  };
  return list.find((s) => inScope(s) && s.enabled !== false) || list.find((s) => inScope(s)) || null;
}

function isClosedOrDoneTask(task) {
  if (!task || typeof task !== 'object') return false;
  if (task.is_merged) return true;
  return isItemClosedOrDone(task);
}

function isOpenBossTodoTask(
  task,
  { cycleNumbers = new Set(), mismatchNumbers = new Set(), stalledNumbers = new Set() } = {}
) {
  if (!task || isClosedOrDoneTask(task)) return false;
  const num = Number(task.number || 0);
  const labels = normalizeLabels(task.labels ?? task.labels_json);
  const stage = resolveItemStageValue(task);
  if (stage === 'stage:human-gate' || labels.includes('stage:human-gate')) return true;
  if (stage === 'stage:blocked' || labels.includes('stage:blocked') || labels.includes('叫停')) {
    return true;
  }
  if (task.dependencyState === 'cycle' || (num > 0 && cycleNumbers.has(num))) return true;
  if (num > 0 && (mismatchNumbers.has(num) || stalledNumbers.has(num))) return true;
  return false;
}

function extractMismatchNumbersForScope(identityMismatches, scopeKey = '', repoSlug = '') {
  const out = new Set();
  if (!identityMismatches || typeof identityMismatches !== 'object') return out;
  const cleanScope = String(scopeKey || '').trim();
  const cleanRepoLower = (normalizeRepoSlug(repoSlug) || String(repoSlug || '').trim()).toLowerCase();

  const collectFromBucket = (bucket) => {
    if (!bucket || typeof bucket !== 'object') return;
    for (const entry of Object.values(bucket)) {
      if (!entry || typeof entry !== 'object') continue;
      const num = Number(entry.number || 0);
      if (!Number.isFinite(num) || num <= 0) continue;
      const entryScope = String(entry.scopeKey || entry.scope_key || '').trim();
      if (cleanScope && entryScope && entryScope !== cleanScope) continue;
      const entryRepoLower = (normalizeRepoSlug(entry.repo || '') || String(entry.repo || '').trim()).toLowerCase();
      if (cleanRepoLower && entryRepoLower && entryRepoLower !== cleanRepoLower) continue;
      out.add(Math.trunc(num));
    }
  };

  if (cleanScope && identityMismatches[cleanScope]) {
    collectFromBucket(identityMismatches[cleanScope]);
    return out;
  }
  if (repoSlug && identityMismatches[repoSlug]) {
    collectFromBucket(identityMismatches[repoSlug]);
    return out;
  }
  collectFromBucket(identityMismatches);
  return out;
}

function rowMatchesScope(row, scopeKey = '', subRepoLower = '') {
  const rowScope = String(row?.scope_key || row?.scopeKey || '').trim();
  if (scopeKey && rowScope && rowScope !== scopeKey) return false;
  const rowRepoLower = (normalizeRepoSlug(row?.repo || '') || String(row?.repo || '').trim()).toLowerCase();
  if (subRepoLower && rowRepoLower && rowRepoLower !== subRepoLower) return false;
  return true;
}

/**
 * Determine from trusted same-scope records whether a non-Control `(sub, channelId, threadId)` target
 * belongs to an active Boss Todo thread (`task_channel_threads`, `pendingQuickReplyThreads`, or `channelInboxItems`).
 */
export function matchesBossTodoThread({
  sub,
  channelId = '',
  threadId = '',
  scopeKey = '',
  threads = [],
  tasks = [],
  cycleNumbers = new Set(),
  mismatchNumbers = new Set(),
  stalledNumbers = new Set(),
  pendingQuickReplyThreads = [],
  channelInboxItems = [],
} = {}) {
  if (!sub || sub.role === 'control') return false;
  const cleanThreadId = String(threadId || '').trim();
  const cleanChannelId = String(channelId || sub.humanChannel?.channelId || '').trim();
  if (!cleanThreadId || !cleanChannelId) return false;
  if (sub.humanChannel?.enabled === false) return false;
  const configuredChannelId = String(sub.humanChannel?.channelId || '').trim();
  if (configuredChannelId && configuredChannelId !== cleanChannelId) return false;

  const effectiveScopeKey = scopeKey || resolveSubscriptionScopeKey(sub);
  const subRepoLower = (normalizeRepoSlug(sub.repo || '') || String(sub.repo || '').trim()).toLowerCase();

  const taskByNum = new Map();
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t || !rowMatchesScope(t, effectiveScopeKey, subRepoLower)) continue;
    const n = Number(t.number || 0);
    if (Number.isFinite(n) && n > 0) taskByNum.set(Math.trunc(n), t);
  }

  const anchoredNumbers = new Set();
  for (const row of Array.isArray(threads) ? threads : []) {
    if (!row) continue;
    if (String(row.subscription_id || '').trim() !== sub.id) continue;
    if (String(row.channel_id || '').trim() !== cleanChannelId) continue;
    if (String(row.thread_id || '').trim() !== cleanThreadId) continue;
    if (!rowMatchesScope(row, effectiveScopeKey, subRepoLower)) continue;
    const n = Number(row.number || 0);
    if (Number.isFinite(n) && n > 0) anchoredNumbers.add(Math.trunc(n));
  }

  for (const num of anchoredNumbers) {
    const task = taskByNum.get(num);
    if (task) {
      if (isOpenBossTodoTask(task, { cycleNumbers, mismatchNumbers, stalledNumbers })) {
        return true;
      }
    } else if (cycleNumbers.has(num) || mismatchNumbers.has(num) || stalledNumbers.has(num)) {
      return true;
    }
  }

  for (const task of taskByNum.values()) {
    if (task.kind !== 'pr') continue;
    if (!isOpenBossTodoTask(task, { cycleNumbers, mismatchNumbers, stalledNumbers })) continue;
    if (extractLinkedIssueNumbers(task).some((n) => anchoredNumbers.has(n))) {
      return true;
    }
  }

  for (const entry of Array.isArray(pendingQuickReplyThreads) ? pendingQuickReplyThreads : []) {
    if (!entry) continue;
    if (String(entry.subscriptionId || '').trim() !== sub.id) continue;
    if (String(entry.channelId || '').trim() !== cleanChannelId) continue;
    if (String(entry.threadId || '').trim() !== cleanThreadId) continue;
    if (!rowMatchesScope(entry, effectiveScopeKey, subRepoLower)) continue;
    if (!Array.isArray(entry.options) || entry.options.length < 2) continue;
    const num = Number(entry.number || 0);
    if (Number.isFinite(num) && num > 0 && isClosedOrDoneTask(taskByNum.get(Math.trunc(num)))) {
      continue;
    }
    return true;
  }

  for (const item of Array.isArray(channelInboxItems) ? channelInboxItems : []) {
    if (!item) continue;
    if (String(item.subscription_id || '').trim() !== sub.id) continue;
    if (String(item.channel_id || '').trim() !== cleanChannelId) continue;
    if (String(item.thread_id || '').trim() !== cleanThreadId) continue;
    if (!rowMatchesScope(item, effectiveScopeKey, subRepoLower)) continue;
    if (DELIVERY_ATTENTION_STATUSES.has(String(item.status || '').trim())) {
      return true;
    }
  }

  return false;
}

function collectStalledTaskNumbersFromAgentStates(agents = []) {
  const stalledNumbers = new Set();
  const collectActive = (list, parentStalled) => {
    for (const at of Array.isArray(list) ? list : []) {
      if (at?.source === 'github_lease') continue;
      if (at?.isStalled || at?.liveness === 'stalled' || parentStalled) {
        const n = Number(at?.number || 0);
        if (n > 0) stalledNumbers.add(Math.trunc(n));
      }
    }
  };
  for (const a of Array.isArray(agents) ? agents : []) {
    if (!a) continue;
    collectActive(a.activeTasks, Boolean(a.isStalled));
    for (const m of Array.isArray(a.memberStates) ? a.memberStates : []) {
      if (!m) continue;
      collectActive(m.activeTasks, Boolean(m.isStalled || a.isStalled));
    }
  }
  return stalledNumbers;
}

function createScopeAnchorDb(clientState, fallbackScopeKey = '') {
  const scope = clientState?.scope && typeof clientState.scope === 'object' ? clientState.scope : {};
  const threads = Array.isArray(scope.taskChannelThreads)
    ? scope.taskChannelThreads
    : Array.isArray(clientState?.taskChannelThreads)
      ? clientState.taskChannelThreads
      : [];
  const tasks = Array.isArray(scope.tasks)
    ? scope.tasks
    : Array.isArray(clientState?.tasks)
      ? clientState.tasks
      : [];
  return {
    getTaskChannelThread({
      scopeKey = '',
      repo = '',
      number = 0,
      subscriptionId = '',
      provider = '',
      channelId = '',
    } = {}) {
      const targetScope = String(scopeKey || fallbackScopeKey || '').trim();
      const targetRepoLower = (normalizeRepoSlug(repo || '') || String(repo || '').trim()).toLowerCase();
      const num = Number(number || 0);
      const cleanSub = String(subscriptionId || '').trim();
      const cleanProvider = String(provider || '').trim();
      const cleanChannel = String(channelId || '').trim();
      if (!Number.isFinite(num) || num <= 0) return null;
      let best = null;
      let bestTs = -1;
      for (const row of threads) {
        if (!row) continue;
        if (Number(row.number || 0) !== num) continue;
        const rowScope = String(row.scope_key || row.scopeKey || '').trim();
        if (targetScope && rowScope && rowScope !== targetScope) continue;
        const rowRepoLower = (normalizeRepoSlug(row.repo || '') || String(row.repo || '').trim()).toLowerCase();
        if (targetRepoLower && rowRepoLower && rowRepoLower !== targetRepoLower) continue;
        if (cleanSub && String(row.subscription_id || '').trim() !== cleanSub) continue;
        if (cleanProvider && row.provider && String(row.provider).trim() !== cleanProvider) continue;
        if (cleanChannel && String(row.channel_id || '').trim() !== cleanChannel) continue;
        if (!String(row.thread_id || '').trim()) continue;
        const ts = Number(row.updated_at || row.created_at || 0);
        if (!best || ts > bestTs) {
          best = row;
          bestTs = ts;
        }
      }
      return best;
    },
    getRepoItem(scopeKey = '', number = 0) {
      const targetScope = String(scopeKey || fallbackScopeKey || '').trim();
      const num = Number(number || 0);
      if (!Number.isFinite(num) || num <= 0) return null;
      return (
        tasks.find((t) => {
          if (!t || Number(t.number || 0) !== num) return false;
          const tScope = String(t.scope_key || t.scopeKey || '').trim();
          return !targetScope || !tScope || tScope === targetScope;
        }) || null
      );
    },
  };
}

/**
 * Resolve the effective target thread (explicit `threadId` or anchored `issueNumber` thread)
 * from trusted subscription, scope, channel, and anchor records prior to gate authorization.
 */
export function resolveEffectiveChannelThreadTarget({
  db = null,
  clientState = null,
  sub = null,
  channelId = '',
  threadId = '',
  issueNumber = null,
  repo = '',
  ignoreExistingAnchor = false,
} = {}) {
  const cleanThreadId = String(threadId || '').trim();
  const cleanChannelId = String(channelId || sub?.humanChannel?.channelId || '').trim();
  const subRepo = normalizeRepoSlug(sub?.repo || '') || String(sub?.repo || '').trim();
  const cleanRepoInput = String(repo || '').trim();
  let repoMismatch = false;
  if (sub && cleanRepoInput) {
    const normalizedInputRepo = normalizeRepoSlug(cleanRepoInput);
    if (!normalizedInputRepo || (subRepo && normalizedInputRepo.toLowerCase() !== subRepo.toLowerCase())) {
      repoMismatch = true;
    }
  }
  if (cleanThreadId) {
    return {
      threadId: cleanThreadId,
      threadFromAnchor: false,
      anchorInherited: false,
      anchorOwnerNumber: null,
      resolvedFromAnchor: false,
      repoMismatch,
    };
  }
  const parsedNum = Number(issueNumber);
  const num = Number.isFinite(parsedNum) && parsedNum > 0 ? Math.trunc(parsedNum) : 0;
  if (!sub || !cleanChannelId || ignoreExistingAnchor || repoMismatch || num <= 0) {
    return {
      threadId: '',
      threadFromAnchor: false,
      anchorInherited: false,
      anchorOwnerNumber: null,
      resolvedFromAnchor: false,
      repoMismatch,
    };
  }
  const configuredChannelId = String(sub.humanChannel?.channelId || '').trim();
  if (sub.humanChannel?.enabled === false || (configuredChannelId && configuredChannelId !== cleanChannelId)) {
    return {
      threadId: '',
      threadFromAnchor: false,
      anchorInherited: false,
      anchorOwnerNumber: null,
      resolvedFromAnchor: false,
      repoMismatch: false,
    };
  }
  const scopeKey = String(sub.scopeKey || resolveSubscriptionScopeKey(sub) || '').trim();
  const provider = String(sub.humanChannel?.provider || '').trim();
  const anchorDb = db || (clientState ? createScopeAnchorDb(clientState, scopeKey) : null);
  const anchor = anchorDb
    ? resolveTaskThreadAnchor(anchorDb, {
        scopeKey,
        repo: subRepo,
        number: num,
        subscriptionId: sub.id,
        provider,
        channelId: cleanChannelId,
      })
    : null;
  if (!anchor?.thread_id) {
    return {
      threadId: '',
      threadFromAnchor: false,
      anchorInherited: false,
      anchorOwnerNumber: null,
      resolvedFromAnchor: false,
      repoMismatch: false,
    };
  }
  return {
    threadId: String(anchor.thread_id).trim(),
    threadFromAnchor: true,
    anchorInherited: Boolean(anchor.inherited),
    anchorOwnerNumber: Number(anchor.inheritedFromNumber || num),
    resolvedFromAnchor: true,
    repoMismatch: false,
  };
}

/**
 * Resolve the authoritative Control authorization target for a panel send from local/Center DB state.
 */
export function resolveReplyAuthTargetFromDb({
  db,
  cfg,
  sub,
  channelId = '',
  threadId = '',
  issueNumber = null,
  repo = '',
  localConversations = [],
  livenessProbe = 'none',
  nowMs = Date.now(),
} = {}) {
  if (!sub) {
    return { found: false, requiresControlGate: true, authSub: null, isBossTodoReply: false };
  }
  if (sub.role === 'control') {
    return { found: true, requiresControlGate: true, authSub: sub, isBossTodoReply: false };
  }
  const resolvedTarget = resolveEffectiveChannelThreadTarget({
    db,
    sub,
    channelId,
    threadId,
    issueNumber,
    repo,
  });
  const cleanThreadId = resolvedTarget.threadId;
  const cleanChannelId = String(channelId || sub.humanChannel?.channelId || '').trim();
  if (!cleanThreadId || !cleanChannelId || !db) {
    return { found: true, requiresControlGate: false, authSub: null, isBossTodoReply: false };
  }

  const scopeKey = resolveSubscriptionScopeKey(sub);
  const threads = listTasksAnchoredToThread(db, {
    subscriptionId: sub.id,
    providerId: sub.humanChannel?.provider || '',
    channelId: cleanChannelId,
    threadId: cleanThreadId,
  });

  const openTasks =
    typeof db.listRepoItems === 'function'
      ? db.listRepoItems({ ...(scopeKey ? { scopeKey } : {}), state: 'open', limit: 250 })
      : [];
  const taskMap = new Map(openTasks.map((t) => [Number(t.number), t]));
  for (const row of threads) {
    const num = Number(row?.number || 0);
    if (num > 0 && !taskMap.has(num) && typeof db.getRepoItem === 'function' && scopeKey) {
      const item = db.getRepoItem(scopeKey, num);
      if (item) {
        openTasks.push(item);
        taskMap.set(num, item);
      }
    }
  }

  const cycleNumbers = new Set();
  if (openTasks.length > 0 && typeof db.listIssueDependencies === 'function' && scopeKey) {
    try {
      const dag = evaluateRepoDagFromDb(db, scopeKey, openTasks);
      for (const ct of dag?.summary?.cycleTasks || []) {
        const n = Number(ct?.number || 0);
        if (n > 0) cycleNumbers.add(n);
      }
    } catch (err) {
      if (process.env.GTD_DEBUG === '1') {
        console.warn('[control-reply-gate] DAG cycle lookup skipped:', err?.message || err);
      }
    }
  }

  const rawMismatches = typeof db.getKv === 'function' ? db.getKv('github_identity_mismatches', {}) : {};
  const mismatchNumbers = extractMismatchNumbersForScope(rawMismatches, scopeKey, sub.repo || '');

  const { agents } = buildAgentStatesForRepo({
    db,
    cfg,
    scopeKey,
    repo: sub.repo || '',
    subscriptions: Array.isArray(cfg?.subscriptions) ? cfg.subscriptions : [sub],
    tasks: openTasks,
    ...(typeof db.listActiveOccupancy !== 'function' ? { occupancies: [] } : {}),
    ...(typeof db.listChannelInboxItems !== 'function' ? { channelInboxItems: [] } : {}),
    ...(typeof db.getKv !== 'function' ? { livenessObservations: {} } : {}),
    dispatchLogs: [],
    queuedBusyLogs: [],
    channelCursors: [],
    channelRuntimeStatus: {},
    syncState: { scope_key: scopeKey, repo: sub.repo || '', last_poll_at: 0 },
    sidecar: { running: false, lastTickAt: 0 },
    localConversations: Array.isArray(localConversations) ? localConversations : [],
    livenessProbe,
    nowMs,
  });
  const stalledNumbers = collectStalledTaskNumbersFromAgentStates(agents);

  const pendingQuickReplyThreads =
    typeof db.listPendingQuickReplyThreads === 'function' &&
    sub.humanChannel?.provider &&
    sub.humanChannel?.accountId &&
    sub.humanChannel?.channelId
      ? db.listPendingQuickReplyThreads({
          subscriptionSpecs: [
            {
              subscriptionId: sub.id,
              provider: sub.humanChannel.provider,
              channelId: cleanChannelId,
              channelName: sub.humanChannel.channelName || cleanChannelId,
              repo: sub.repo || '',
              scopeKey,
            },
          ],
          perChannelLimit: 100,
          limit: 100,
        })
      : [];

  const channelInboxItems =
    typeof db.listChannelInboxItems === 'function'
      ? db.listChannelInboxItems({
          subscriptionIds: [sub.id],
          ...(scopeKey ? { scopeKey } : {}),
          statuses: Array.from(DELIVERY_ATTENTION_STATUSES),
          limit: 200,
        })
      : [];

  const isTodo = matchesBossTodoThread({
    sub,
    channelId: cleanChannelId,
    threadId: cleanThreadId,
    scopeKey,
    threads,
    tasks: openTasks,
    cycleNumbers,
    mismatchNumbers,
    stalledNumbers,
    pendingQuickReplyThreads,
    channelInboxItems,
  });

  if (!isTodo) {
    return { found: true, requiresControlGate: false, authSub: null, isBossTodoReply: false };
  }
  const authSub = resolveScopedControlSubscription(cfg?.subscriptions || [], scopeKey);
  return { found: true, requiresControlGate: true, authSub, isBossTodoReply: true };
}

/**
 * Resolve the authoritative Control authorization target from Thin Client projected scope state.
 */
export function resolveReplyAuthTargetFromScope({
  clientState,
  sub,
  channelId = '',
  threadId = '',
  issueNumber = null,
  repo = '',
} = {}) {
  if (!sub) {
    return { found: false, requiresControlGate: true, authSub: null, isBossTodoReply: false };
  }
  if (sub.role === 'control') {
    return { found: true, requiresControlGate: true, authSub: sub, isBossTodoReply: false };
  }
  const resolvedTarget = resolveEffectiveChannelThreadTarget({
    clientState,
    sub,
    channelId,
    threadId,
    issueNumber,
    repo,
  });
  const cleanThreadId = resolvedTarget.threadId;
  const cleanChannelId = String(channelId || sub.humanChannel?.channelId || '').trim();
  if (!cleanThreadId || !cleanChannelId || !clientState) {
    return { found: true, requiresControlGate: false, authSub: null, isBossTodoReply: false };
  }

  const scope = clientState?.scope && typeof clientState.scope === 'object' ? clientState.scope : {};
  const scopeKey = String(sub.scopeKey || resolveSubscriptionScopeKey(sub) || scope.scopeKey || '').trim();
  const subs = Array.isArray(scope.subscriptions)
    ? scope.subscriptions
    : Array.isArray(clientState?.config?.subscriptions)
      ? clientState.config.subscriptions
      : [];
  const tasks = Array.isArray(scope.tasks)
    ? scope.tasks
    : Array.isArray(clientState?.tasks)
      ? clientState.tasks
      : [];
  const threads = Array.isArray(scope.taskChannelThreads)
    ? scope.taskChannelThreads
    : Array.isArray(clientState?.taskChannelThreads)
      ? clientState.taskChannelThreads
      : [];
  const pendingQuickReplyThreads = Array.isArray(scope.pendingQuickReplyThreads)
    ? scope.pendingQuickReplyThreads
    : Array.isArray(clientState?.pendingQuickReplyThreads)
      ? clientState.pendingQuickReplyThreads
      : [];
  const channelInboxItems = Array.isArray(scope.channelInboxItems)
    ? scope.channelInboxItems
    : Array.isArray(clientState?.channelInboxItems)
      ? clientState.channelInboxItems
      : [];

  const cycleNumbers = new Set();
  for (const t of tasks) {
    if (t?.dependencyState === 'cycle' && Number(t.number) > 0) {
      cycleNumbers.add(Math.trunc(Number(t.number)));
    }
  }
  const depSummary = scope.dependencySummary || clientState?.dependencySummary;
  for (const ct of Array.isArray(depSummary?.cycleTasks) ? depSummary.cycleTasks : []) {
    const n = Number(ct?.number || 0);
    if (n > 0) cycleNumbers.add(Math.trunc(n));
  }

  const rawMismatches = scope.identityMismatches || clientState?.identityMismatches || {};
  const mismatchNumbers = extractMismatchNumbersForScope(rawMismatches, scopeKey, sub.repo || '');

  const agentMap = scope.agentStates || clientState?.agentStates || {};
  const scopedAgents = Array.isArray(agentMap[scopeKey])
    ? agentMap[scopeKey]
    : Array.isArray(agentMap[sub.repo])
      ? agentMap[sub.repo]
      : [];
  const stalledNumbers = collectStalledTaskNumbersFromAgentStates(scopedAgents);

  const isTodo = matchesBossTodoThread({
    sub,
    channelId: cleanChannelId,
    threadId: cleanThreadId,
    scopeKey,
    threads,
    tasks,
    cycleNumbers,
    mismatchNumbers,
    stalledNumbers,
    pendingQuickReplyThreads,
    channelInboxItems,
  });

  if (!isTodo) {
    return { found: true, requiresControlGate: false, authSub: null, isBossTodoReply: false };
  }
  const authSub = resolveScopedControlSubscription(subs, scopeKey);
  return { found: true, requiresControlGate: true, authSub, isBossTodoReply: true };
}

/**
 * Evaluate Control window write permission uniformly across Local, Thin Client, and Center.
 */
export function evaluateControlReplyWindowGate({
  subFound = true,
  requiresControlGate = true,
  authSub = null,
  callerConvId = '',
  localNodeId = '',
  localHostId = '',
  callerHostId = '',
  centerNodeId = '',
  centerHostId = '',
  isClusterWrite = false,
} = {}) {
  if (!subFound) {
    return {
      allowed: false,
      code: 'CONTROL_WINDOW_REQUIRED',
      error: '未找到目标角色订阅，面板发送已拦截',
    };
  }
  if (!requiresControlGate) {
    if (isClusterWrite) {
      return {
        allowed: false,
        code: 'CONTROL_WRITE_PENDING',
        error: 'Thin Client non-Control channel writes are pending Wave 2.',
      };
    }
    return { allowed: true, code: '', error: '' };
  }
  if (!authSub) {
    return {
      allowed: false,
      code: 'CONTROL_WINDOW_REQUIRED',
      error: 'Control 尚未绑定窗口，请先绑定 Control 窗口后再回复',
    };
  }

  const boundConvId = normalizeConversationId(authSub.conversationId);
  const isBound = authSub.windowBound !== undefined ? Boolean(authSub.windowBound) : Boolean(boundConvId);
  if (!isBound) {
    return {
      allowed: false,
      code: 'CONTROL_WINDOW_REQUIRED',
      error: 'Control 尚未绑定窗口，请先绑定 Control 窗口后再回复',
    };
  }

  const cleanCenterNodeId = String(centerNodeId || '').trim();
  const boundNodeId = String(
    authSub.boundNodeId || authSub.nodeId || (isClusterWrite && cleanCenterNodeId ? cleanCenterNodeId : '')
  ).trim();
  const cleanLocalNodeId = String(localNodeId || '').trim();

  const rawBoundHost = String(
    authSub.boundHostId ||
      authSub.hostId ||
      (boundNodeId && cleanCenterNodeId && boundNodeId === cleanCenterNodeId ? centerHostId : '')
  ).trim();
  const boundHostId = normalizeGateHostId(rawBoundHost);
  const otherHint = rawBoundHost
    ? `当前为只读视图，仅 ${rawBoundHost} 的 Control 绑定窗口可回复`
    : '当前为只读视图，仅 Control 绑定窗口可回复';

  if (boundNodeId && (!cleanLocalNodeId || boundNodeId !== cleanLocalNodeId)) {
    return { allowed: false, code: 'CONTROL_WINDOW_REQUIRED', error: otherHint };
  }

  const cleanLocalHostId = normalizeGateHostId(localHostId);
  const cleanCallerHostId = normalizeGateHostId(callerHostId);
  if (
    boundHostId &&
    ((cleanLocalHostId && boundHostId !== cleanLocalHostId) ||
      (cleanCallerHostId && boundHostId !== cleanCallerHostId))
  ) {
    return { allowed: false, code: 'CONTROL_WINDOW_REQUIRED', error: otherHint };
  }

  const cleanCallerConvId = normalizeConversationId(callerConvId);
  if (!boundConvId || !cleanCallerConvId || boundConvId !== cleanCallerConvId) {
    return { allowed: false, code: 'CONTROL_WINDOW_REQUIRED', error: otherHint };
  }

  return { allowed: true, code: '', error: '' };
}
