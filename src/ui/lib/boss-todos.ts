import { matchesRepoScope, resolveEntryScopeKey } from '@/lib/scope';
import { normalizeQuickReplyOptions } from '@/components/channel/quick-replies';
import type {
  AgentActiveTask,
  AgentRoleState,
  ChannelInboxItem,
  IdentityMismatchEntry,
  SubscriptionConfig,
  TaskChannelThreadItem,
  TaskItem,
} from '@/types';

export type BossTodoCategory = 'approval' | 'blocked' | 'delivery';

export type BossTodoSourceKind =
  | 'human-gate'
  | 'pending-choice'
  | 'blocked'
  | 'cycle'
  | 'stalled'
  | 'identity-mismatch'
  | 'delivery';

export interface PendingQuickReplyThread {
  subscriptionId: string;
  provider: string;
  channelId: string;
  channelName: string;
  threadId: string;
  messageId?: string;
  repo: string;
  scopeKey?: string;
  number?: number;
  kind?: 'issue' | 'pr';
  title?: string;
  priority?: string;
  priorityRank?: number;
  options: string[];
  textPreview?: string;
  createdAtMs: number;
}

export interface BossTodoThreadRef {
  subscriptionId: string;
  provider: string;
  channelId: string;
  channelName: string;
  threadId: string;
}

export interface BossTodoItem {
  id: string;
  repo: string;
  category: BossTodoCategory;
  categoryRank: number;
  sourceKinds: BossTodoSourceKind[];
  priority: string;
  priorityRank: number;
  number?: number;
  kind?: 'issue' | 'pr';
  relatedNumbers?: number[];
  title: string;
  reason: string;
  waitingSinceMs: number;
  thread: BossTodoThreadRef | null;
  subscriptionId: string;
  channelId: string;
  inboxItemId?: number;
  inboxStatus?: string;
}

export interface BuildBossTodosParams {
  repo: string;
  scopeKey?: string;
  tasks: TaskItem[];
  subscriptions: SubscriptionConfig[];
  agentStates?: AgentRoleState[];
  taskChannelThreads?: TaskChannelThreadItem[];
  pendingQuickReplyThreads?: PendingQuickReplyThread[];
  identityMismatches?:
    | Record<string, IdentityMismatchEntry>
    | Record<string, Record<string, IdentityMismatchEntry>>;
  channelInboxItems?: ChannelInboxItem[];
}

const PRIORITY_ORDER: Record<string, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

const DELIVERY_ATTENTION_STATUSES = new Set([
  'failed',
  'blocked_hop_limit',
  'waiting_target',
  'unconfirmed',
]);

const CATEGORY_RANK: Record<BossTodoCategory, number> = {
  approval: 0,
  blocked: 1,
  delivery: 2,
};

function normalizeLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((l) => (typeof l === 'string' ? l : (l as { name?: string })?.name || ''))
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveStage(task: Partial<TaskItem> | undefined, labels: string[]): string {
  const explicit = String(task?.stage || '').trim();
  if (explicit) return explicit;
  return labels.find((l) => l.startsWith('stage:')) || '';
}

function resolvePriority(
  task: Partial<TaskItem> | undefined,
  labels: string[]
): { priority: string; priorityRank: number } {
  const explicit = String(task?.priority || '').trim();
  const labelPriority = labels.find((l) => Object.prototype.hasOwnProperty.call(PRIORITY_ORDER, l)) || '';
  const priority = explicit || labelPriority;
  const rankNum = Number(task?.priority_rank);
  const priorityRank =
    Number.isFinite(rankNum) && rankNum >= 0 && rankNum < 99
      ? rankNum
      : priority && Object.prototype.hasOwnProperty.call(PRIORITY_ORDER, priority)
        ? PRIORITY_ORDER[priority]
        : 99;
  return { priority, priorityRank };
}

function resolveTaskTimestampMs(task: Partial<TaskItem> | undefined): number {
  const ms = Number(task?.updated_at_ms || 0);
  if (Number.isFinite(ms) && ms > 0) return ms;
  const iso = String(task?.updated_at_iso || '').trim();
  if (iso) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function minPositiveMs(...values: number[]): number {
  let best = 0;
  for (const v of values) {
    if (Number.isFinite(v) && v > 0 && (best === 0 || v < best)) {
      best = v;
    }
  }
  return best;
}

function isClosedOrDoneTask(task: Partial<TaskItem> | undefined): boolean {
  if (!task) return false;
  if (task.state && task.state !== 'open') return true;
  if (task.is_merged) return true;
  const labels = normalizeLabels(task.labels);
  const stage = resolveStage(task, labels);
  return stage === 'stage:done' || labels.includes('stage:done');
}

function extractMismatchesForRepo(
  raw: BuildBossTodosParams['identityMismatches'],
  repo: string,
  scopeKey = ''
): IdentityMismatchEntry[] {
  if (!raw || typeof raw !== 'object') return [];
  const rawRecord = raw as Record<string, unknown>;
  const repoLower = String(repo || '').trim().toLowerCase();
  const hasScopedForRepo =
    Boolean(scopeKey) &&
    Object.keys(rawRecord).some((k) => k.toLowerCase().endsWith(`|${repoLower}`));
  const maybeRepoBucket =
    (scopeKey && rawRecord[scopeKey]) || (!hasScopedForRepo && rawRecord[repo]) || undefined;
  if (hasScopedForRepo && !maybeRepoBucket) return [];
  const isBucketed = Boolean(
    maybeRepoBucket &&
      typeof maybeRepoBucket === 'object' &&
      !('number' in (maybeRepoBucket as Record<string, unknown>))
  );
  const entries: unknown[] = isBucketed
    ? Object.values(maybeRepoBucket as Record<string, unknown>)
    : Object.values(rawRecord);
  const cleanScopeLower = String(scopeKey || '').trim().toLowerCase();
  return entries.filter((item): item is IdentityMismatchEntry => {
    if (!item || typeof item !== 'object') return false;
    const entry = item as IdentityMismatchEntry & { scope_key?: string };
    if (!Number(entry.number)) return false;
    const explicitScope = String(entry.scopeKey || entry.scope_key || '').trim();
    if (cleanScopeLower) {
      if (explicitScope) return explicitScope.toLowerCase() === cleanScopeLower;
      if (isBucketed) return !entry.repo || entry.repo.toLowerCase() === repoLower;
      const derived = entry.repo ? resolveEntryScopeKey(entry).toLowerCase() : '';
      return Boolean(derived && derived === cleanScopeLower);
    }
    return !entry.repo || entry.repo.toLowerCase() === repoLower;
  });
}

function resolveThreadForTask(
  repo: string,
  taskNumber: number,
  threads: TaskChannelThreadItem[],
  subMap: Map<string, SubscriptionConfig>
): BossTodoThreadRef | null {
  const matches = threads
    .filter((t) => t.repo === repo && Number(t.number) === taskNumber && Boolean(t.thread_id))
    .sort((a, b) => {
      const aIsControl = subMap.get(a.subscription_id)?.role === 'control' ? 1 : 0;
      const bIsControl = subMap.get(b.subscription_id)?.role === 'control' ? 1 : 0;
      if (bIsControl !== aIsControl) return bIsControl - aIsControl;
      return Number(b.updated_at || b.created_at || 0) - Number(a.updated_at || a.created_at || 0);
    });
  if (matches.length === 0) return null;

  for (const t of matches) {
    const sub = subMap.get(t.subscription_id);
    const activeChannelId = String(sub?.humanChannel?.channelId || '').trim();
    if (sub?.humanChannel?.enabled !== false && activeChannelId && activeChannelId === t.channel_id) {
      return {
        subscriptionId: t.subscription_id,
        provider: t.provider || sub?.humanChannel?.provider || 'slack',
        channelId: t.channel_id,
        channelName: sub?.humanChannel?.channelName || t.channel_id,
        threadId: t.thread_id,
      };
    }
  }
  return null;
}

function extractReferencedIssueNumbers(task: Partial<TaskItem> | undefined): number[] {
  if (!task) return [];
  const text = `${task.title || ''}\n${task.body || ''}`;
  const out: number[] = [];
  const re = /(?:^|[^\w/])#(\d+)\b/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const num = Number(match[1]);
    if (Number.isFinite(num) && num > 0 && num !== Number(task.number) && !out.includes(num)) {
      out.push(num);
    }
  }
  return out;
}

function buildDeliveryReason(item: ChannelInboxItem): string {
  const base =
    item.status === 'failed'
      ? '消息派发失败'
      : item.status === 'blocked_hop_limit'
        ? '已拦截防循环'
        : item.status === 'waiting_target'
          ? '等待绑定接收窗口'
          : item.status === 'unconfirmed'
            ? '投递结果待确认'
            : '投递异常';
  const err = String(item.last_error || '').trim();
  return err ? `${base}: ${err}` : base;
}

interface TaskTodoDraft {
  repo: string;
  number: number;
  kind: 'issue' | 'pr';
  title: string;
  category: 'approval' | 'blocked';
  sourceKinds: BossTodoSourceKind[];
  reasons: string[];
  priority: string;
  priorityRank: number;
  waitingSinceMs: number;
  thread: BossTodoThreadRef | null;
  linkedIssueNumbers: number[];
}

function addSourceKind(list: BossTodoSourceKind[], kind: BossTodoSourceKind) {
  if (!list.includes(kind)) list.push(kind);
}

function addReason(list: string[], reason: string) {
  const clean = reason.trim();
  if (clean && !list.includes(clean)) list.push(clean);
}

export function buildBossTodos({
  repo,
  scopeKey = '',
  tasks,
  subscriptions,
  agentStates,
  taskChannelThreads = [],
  pendingQuickReplyThreads = [],
  identityMismatches,
  channelInboxItems = [],
}: BuildBossTodosParams): BossTodoItem[] {
  if (!repo && !scopeKey) return [];

  const repoSubs = (subscriptions || []).filter((s) => matchesRepoScope(s, scopeKey, repo));
  const subMap = new Map(repoSubs.map((s) => [s.id, s]));
  const subIds = new Set(repoSubs.map((s) => s.id));

  const repoTasks = (tasks || []).filter((t) => matchesRepoScope(t, scopeKey, repo));
  const taskByNumber = new Map<number, TaskItem>();
  for (const t of repoTasks) {
    taskByNumber.set(Number(t.number), t);
  }

  const repoThreads = (taskChannelThreads || []).filter((t) => matchesRepoScope(t, scopeKey, repo));

  const draftsByNumber = new Map<number, TaskTodoDraft>();

  const ensureDraft = (
    num: number,
    fallback?: {
      kind?: 'issue' | 'pr';
      title?: string;
      priority?: string;
      priorityRank?: number;
      waitingSinceMs?: number;
    }
  ): TaskTodoDraft | null => {
    const task = taskByNumber.get(num);
    if (task && isClosedOrDoneTask(task)) return null;

    const existing = draftsByNumber.get(num);
    if (existing) return existing;

    const labels = normalizeLabels(task?.labels);
    const { priority, priorityRank } = task
      ? resolvePriority(task, labels)
      : {
          priority: fallback?.priority || '',
          priorityRank:
            fallback?.priorityRank ??
            (fallback?.priority && Object.prototype.hasOwnProperty.call(PRIORITY_ORDER, fallback.priority)
              ? PRIORITY_ORDER[fallback.priority]
              : 99),
        };

    const draft: TaskTodoDraft = {
      repo,
      number: num,
      kind: task?.kind || fallback?.kind || 'issue',
      title: String(task?.title || fallback?.title || `#${num}`),
      category: 'blocked',
      sourceKinds: [],
      reasons: [],
      priority,
      priorityRank,
      waitingSinceMs: fallback?.waitingSinceMs || 0,
      thread: resolveThreadForTask(repo, num, repoThreads, subMap),
      linkedIssueNumbers: task?.kind === 'pr' ? extractReferencedIssueNumbers(task) : [],
    };
    draftsByNumber.set(num, draft);
    return draft;
  };

  // 1. Scan open tasks for stage:human-gate, stage:blocked / 叫停, and dependencyState === 'cycle'
  for (const task of repoTasks) {
    if (isClosedOrDoneTask(task)) continue;
    const labels = normalizeLabels(task.labels);
    const stage = resolveStage(task, labels);
    const hasHumanGateLabel = stage === 'stage:human-gate' || labels.includes('stage:human-gate');
    const humanGateEnteredAt = Number(task.humanGateEnteredAt || 0);
    const lastHumanReplyAt = Number(task.lastHumanReplyAt || 0);
    const isHumanGateDismissed =
      hasHumanGateLabel && humanGateEnteredAt > 0 && lastHumanReplyAt > humanGateEnteredAt;
    const isHumanGate = hasHumanGateLabel && !isHumanGateDismissed;
    const hasBlockedLabel = stage === 'stage:blocked' || labels.includes('stage:blocked');
    const hasStopLabel = labels.includes('叫停');
    const blockedEnteredAt = Number(task.blockedEnteredAt || 0);
    const isBlockedDismissed =
      hasBlockedLabel && blockedEnteredAt > 0 && lastHumanReplyAt > blockedEnteredAt;
    const isBlocked = (hasBlockedLabel && !isBlockedDismissed) || hasStopLabel;
    const isCycle = task.dependencyState === 'cycle';

    if (!isHumanGate && !isBlocked && !isCycle) continue;

    const taskTs = resolveTaskTimestampMs(task);
    const draft = ensureDraft(Number(task.number), { waitingSinceMs: taskTs });
    if (!draft) continue;
    draft.waitingSinceMs = minPositiveMs(draft.waitingSinceMs, taskTs);

    if (isHumanGate) {
      draft.category = 'approval';
      addSourceKind(draft.sourceKinds, 'human-gate');
      addReason(draft.reasons, '需要人工审批');
    }
    if (isBlocked) {
      if (!isHumanGate || stage === 'stage:blocked') {
        draft.category = isHumanGate && stage === 'stage:human-gate' ? 'approval' : 'blocked';
      }
      addSourceKind(draft.sourceKinds, 'blocked');
      addReason(draft.reasons, hasStopLabel ? '任务已叫停' : '任务处于阻塞状态');
    }
    if (isCycle) {
      addSourceKind(draft.sourceKinds, 'cycle');
      const peers = Array.isArray(task.cyclePeers)
        ? task.cyclePeers.filter((n) => Number.isFinite(Number(n)) && Number(n) > 0)
        : [];
      const cycleReason =
        peers.length > 0
          ? `存在循环依赖，需人工破环（涉及 ${peers.map((n) => `#${n}`).join('、')}）`
          : '存在循环依赖，需人工破环';
      addReason(draft.reasons, cycleReason);
    }
  }

  // 2. Scan agentStates for stalled active tasks
  const repoAgents = (agentStates || []).filter((a) => a && subIds.has(a.subscriptionId) || (a && a.repo === repo && !scopeKey));
  const handleActiveTask = (at: AgentActiveTask, unitHint: string, parentStalled: boolean) => {
    const isStalled = Boolean(at.isStalled || at.liveness === 'stalled' || parentStalled);
    if (!isStalled) return;
    const num = Number(at.number);
    if (!Number.isFinite(num) || num <= 0) return;

    const waitMs =
      Number(at.inactiveSinceAt || at.lastActiveAt || at.acquiredAt || 0) ||
      resolveTaskTimestampMs(taskByNumber.get(num));
    const draft = ensureDraft(num, {
      kind: at.kind,
      title: at.title,
      priority: at.priority,
      waitingSinceMs: waitMs,
    });
    if (!draft) return;

    draft.waitingSinceMs = minPositiveMs(draft.waitingSinceMs, waitMs);
    addSourceKind(draft.sourceKinds, 'stalled');
    const unitName = String(at.unit || unitHint || '').trim();
    addReason(draft.reasons, unitName ? `${unitName} 会话已停滞` : '会话已停滞');
  };

  for (const agent of repoAgents) {
    for (const at of agent.activeTasks || []) {
      handleActiveTask(at, agent.name || agent.unit, Boolean(agent.isStalled));
    }
    for (const member of agent.memberStates || []) {
      for (const at of member.activeTasks || []) {
        handleActiveTask(at, member.unit || agent.name, Boolean(member.isStalled || agent.isStalled));
      }
    }
  }

  // 3. Scan identityMismatches for activeScopeKey / activeRepo
  const mismatches = extractMismatchesForRepo(identityMismatches, repo, scopeKey);
  for (const m of mismatches) {
    const num = Number(m.number);
    if (!Number.isFinite(num) || num <= 0) continue;
    const waitMs = Number(m.detectedAt || 0) || resolveTaskTimestampMs(taskByNumber.get(num));
    const draft = ensureDraft(num, {
      kind: m.kind,
      waitingSinceMs: waitMs,
    });
    if (!draft) continue;

    draft.waitingSinceMs = minPositiveMs(draft.waitingSinceMs, waitMs);
    for (const refNum of m.linkedIssueNumbers || []) {
      if (Number.isFinite(refNum) && refNum > 0 && !draft.linkedIssueNumbers.includes(refNum)) {
        draft.linkedIssueNumbers.push(refNum);
      }
    }
    addSourceKind(draft.sourceKinds, 'identity-mismatch');
    const summary =
      String(m.message || '').trim() ||
      `GitHub 串号告警 (期望 @${m.expectedLogin || '?'}，实际 @${m.actualLogin || '?'})`;
    addReason(draft.reasons, summary);
  }

  // 3b. Scan pendingQuickReplyThreads (promote >= 2 valid quickReplies threads to approval / 待选择)
  const validPendingChoiceEntries: Array<{
    entry: PendingQuickReplyThread;
    sub: SubscriptionConfig;
    options: string[];
  }> = [];
  for (const entry of pendingQuickReplyThreads || []) {
    if (!entry || !entry.subscriptionId || !entry.channelId || !entry.threadId) continue;
    const sub = subMap.get(entry.subscriptionId);
    if (!sub || sub.enabled === false || sub.humanChannel?.enabled === false) continue;
    const activeChannelId = String(sub.humanChannel?.channelId || '').trim();
    if (activeChannelId && activeChannelId !== entry.channelId) continue;
    if ((entry.repo || entry.scopeKey) && !matchesRepoScope(entry, scopeKey, repo)) continue;
    const options = normalizeQuickReplyOptions(entry.options);
    if (options.length < 2) continue;
    validPendingChoiceEntries.push({ entry, sub, options });
  }

  const latestPendingChoiceMsByNumber = new Map<number, number>();
  const standalonePendingChoiceThreads = new Map<
    string,
    { entry: PendingQuickReplyThread; sub: SubscriptionConfig; options: string[] }
  >();
  for (const item of validPendingChoiceEntries) {
    const { entry, sub, options } = item;
    const num = Number(entry.number || 0);
    const entryCreatedAtMs = Number(entry.createdAtMs || 0);
    const threadRef: BossTodoThreadRef = {
      subscriptionId: entry.subscriptionId,
      provider: entry.provider || sub.humanChannel?.provider || 'slack',
      channelId: entry.channelId,
      channelName: entry.channelName || sub.humanChannel?.channelName || entry.channelId,
      threadId: entry.threadId,
    };
    if (Number.isFinite(num) && num > 0) {
      const cleanNum = Math.trunc(num);
      const task = taskByNumber.get(cleanNum);
      if (task && isClosedOrDoneTask(task)) continue;
      const draft = ensureDraft(cleanNum, {
        kind: entry.kind,
        title: entry.title || entry.textPreview || `#${cleanNum}`,
        priority: entry.priority,
        priorityRank: entry.priorityRank,
        waitingSinceMs: entryCreatedAtMs,
      });
      if (!draft) continue;
      draft.category = 'approval';
      addSourceKind(draft.sourceKinds, 'pending-choice');
      draft.waitingSinceMs = minPositiveMs(draft.waitingSinceMs, entryCreatedAtMs);
      const prevLatestMs = latestPendingChoiceMsByNumber.get(cleanNum);
      if (prevLatestMs === undefined || entryCreatedAtMs >= prevLatestMs) {
        latestPendingChoiceMsByNumber.set(cleanNum, entryCreatedAtMs);
        draft.thread = threadRef;
        draft.reasons = draft.reasons.filter((r) => !r.startsWith('待人工选择（'));
        addReason(draft.reasons, `待人工选择（${options.length} 项建议）`);
      }
    } else {
      const id = `thread:${entry.subscriptionId}:${entry.channelId}:${entry.threadId}`;
      const existing = standalonePendingChoiceThreads.get(id);
      if (!existing || entryCreatedAtMs >= Number(existing.entry.createdAtMs || 0)) {
        standalonePendingChoiceThreads.set(id, { entry, sub, options });
      }
    }
  }

  // 4. Deduplicate PR + parent Issue when both hit todos (same threadId or PR references #N)
  const threadIdsByNumber = new Map<number, Set<string>>();
  for (const t of repoThreads) {
    if (!t.thread_id) continue;
    const key = `${t.channel_id}::${t.thread_id}`;
    const num = Number(t.number);
    if (!threadIdsByNumber.has(num)) threadIdsByNumber.set(num, new Set());
    threadIdsByNumber.get(num)!.add(key);
  }

  const absorbedPrNumbers = new Set<number>();
  const relatedMap = new Map<number, number[]>();

  for (const draft of draftsByNumber.values()) {
    relatedMap.set(draft.number, [draft.number]);
  }

  for (const prDraft of draftsByNumber.values()) {
    if (prDraft.kind !== 'pr' || absorbedPrNumbers.has(prDraft.number)) continue;

    const prThreadKeys = threadIdsByNumber.get(prDraft.number);
    let targetIssue: TaskTodoDraft | null = null;

    // First prefer explicit #N reference to an open issue in todos
    for (const refNum of prDraft.linkedIssueNumbers) {
      const candidate = draftsByNumber.get(refNum);
      if (candidate && candidate.kind === 'issue' && !absorbedPrNumbers.has(candidate.number)) {
        targetIssue = candidate;
        break;
      }
    }

    // Or match same Slack threadId in taskChannelThreads
    if (!targetIssue && prThreadKeys && prThreadKeys.size > 0) {
      for (const candidate of draftsByNumber.values()) {
        if (candidate.kind !== 'issue' || absorbedPrNumbers.has(candidate.number)) continue;
        const issueThreadKeys = threadIdsByNumber.get(candidate.number);
        if (!issueThreadKeys) continue;
        for (const k of prThreadKeys) {
          if (issueThreadKeys.has(k)) {
            targetIssue = candidate;
            break;
          }
        }
        if (targetIssue) break;
      }
    }

    if (!targetIssue) continue;

    // Merge prDraft & targetIssue into 1 todo item, keeping higher urgency / thread
    const prWinsPrimary =
      CATEGORY_RANK[prDraft.category] < CATEGORY_RANK[targetIssue.category] ||
      (CATEGORY_RANK[prDraft.category] === CATEGORY_RANK[targetIssue.category] &&
        Boolean(prDraft.thread) &&
        !targetIssue.thread);

    const primary = prWinsPrimary ? prDraft : targetIssue;
    const secondary = prWinsPrimary ? targetIssue : prDraft;

    if (CATEGORY_RANK[secondary.category] < CATEGORY_RANK[primary.category]) {
      primary.category = secondary.category;
    }
    if (secondary.priorityRank < primary.priorityRank) {
      primary.priorityRank = secondary.priorityRank;
      primary.priority = secondary.priority;
    }
    primary.waitingSinceMs = minPositiveMs(primary.waitingSinceMs, secondary.waitingSinceMs);
    if (!primary.thread && secondary.thread) {
      primary.thread = secondary.thread;
    }
    for (const sk of secondary.sourceKinds) addSourceKind(primary.sourceKinds, sk);
    for (const r of secondary.reasons) addReason(primary.reasons, r);
    addReason(
      primary.reasons,
      `关联 ${secondary.kind === 'pr' ? 'PR ' : ''}#${secondary.number}`
    );

    const nums = Array.from(
      new Set([...(relatedMap.get(primary.number) || [primary.number]), ...(relatedMap.get(secondary.number) || [secondary.number])])
    ).sort((a, b) => a - b);
    relatedMap.set(primary.number, nums);

    absorbedPrNumbers.add(secondary.number);
  }

  const todos: BossTodoItem[] = [];
  const defaultControlSub = repoSubs.find((s) => s.role === 'control') || repoSubs[0];

  for (const draft of draftsByNumber.values()) {
    if (absorbedPrNumbers.has(draft.number)) continue;
    const relatedNumbers = relatedMap.get(draft.number) || [draft.number];
    todos.push({
      id: `task:${repo}#${draft.number}`,
      repo,
      category: draft.category,
      categoryRank: CATEGORY_RANK[draft.category],
      sourceKinds: draft.sourceKinds,
      priority: draft.priority,
      priorityRank: draft.priorityRank,
      number: draft.number,
      kind: draft.kind,
      relatedNumbers,
      title: draft.title,
      reason: draft.reasons.join(' | '),
      waitingSinceMs: draft.waitingSinceMs,
      thread: draft.thread,
      subscriptionId: draft.thread?.subscriptionId || defaultControlSub?.id || '',
      channelId: draft.thread?.channelId || defaultControlSub?.humanChannel?.channelId || '',
    });
  }

  // 5. Add delivery exceptions from channelInboxItems (strictly repo-scoped)
  for (const item of channelInboxItems || []) {
    if (!item || !subIds.has(item.subscription_id)) continue;
    if (!DELIVERY_ATTENTION_STATUSES.has(item.status)) continue;

    const sub = subMap.get(item.subscription_id);
    const activeChannelId = String(sub?.humanChannel?.channelId || '').trim();
    const threadId = String(item.thread_id || '').trim();
    const hasThread = Boolean(
      threadId &&
        item.channel_id &&
        sub?.humanChannel?.enabled !== false &&
        (!activeChannelId || activeChannelId === item.channel_id)
    );

    const thread: BossTodoThreadRef | null = hasThread
      ? {
          subscriptionId: item.subscription_id,
          provider: item.provider || sub?.humanChannel?.provider || 'slack',
          channelId: item.channel_id,
          channelName: sub?.humanChannel?.channelName || item.channel_id,
          threadId,
        }
      : null;

    const senderLabel = item.sender_name || item.sender_id || '频道消息';
    const preview = String(item.text_preview || '').trim();

    todos.push({
      id: `delivery:${item.id}`,
      repo,
      category: 'delivery',
      categoryRank: CATEGORY_RANK.delivery,
      sourceKinds: ['delivery'],
      priority: '',
      priorityRank: 99,
      title: preview || `${senderLabel} 的入站消息`,
      reason: buildDeliveryReason(item),
      waitingSinceMs: minPositiveMs(Number(item.created_at || 0), Number(item.updated_at || 0)),
      thread,
      subscriptionId: item.subscription_id,
      channelId: item.channel_id || activeChannelId,
      inboxItemId: item.id,
      inboxStatus: item.status,
    });
  }

  // 5b. Add standalone (unnumbered) pending-choice channel threads
  for (const [id, { entry, sub, options }] of standalonePendingChoiceThreads.entries()) {
    todos.push({
      id,
      repo: repo || entry.repo,
      category: 'approval',
      categoryRank: CATEGORY_RANK.approval,
      sourceKinds: ['pending-choice'],
      priority: '',
      priorityRank: 99,
      title: String(entry.title || entry.textPreview || 'Slack 线程待选择').trim(),
      reason: `待人工选择（${options.length} 项建议）`,
      waitingSinceMs: Number(entry.createdAtMs || 0),
      thread: {
        subscriptionId: entry.subscriptionId,
        provider: entry.provider || sub.humanChannel?.provider || 'slack',
        channelId: entry.channelId,
        channelName: entry.channelName || sub.humanChannel?.channelName || entry.channelId,
        threadId: entry.threadId,
      },
      subscriptionId: entry.subscriptionId,
      channelId: entry.channelId,
    });
  }

  // 6. Sort: approval -> blocked -> delivery; then priority P0..P3; then longest-waiting first; then stable id
  todos.sort((a, b) => {
    if (a.categoryRank !== b.categoryRank) return a.categoryRank - b.categoryRank;
    if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
    const wa = a.waitingSinceMs > 0 ? a.waitingSinceMs : Number.MAX_SAFE_INTEGER;
    const wb = b.waitingSinceMs > 0 ? b.waitingSinceMs : Number.MAX_SAFE_INTEGER;
    if (wa !== wb) return wa - wb;
    const na = a.number ?? Number.MAX_SAFE_INTEGER;
    const nb = b.number ?? Number.MAX_SAFE_INTEGER;
    if (na !== nb) return na - nb;
    return (a.inboxItemId ?? 0) - (b.inboxItemId ?? 0);
  });

  return todos;
}

export function getBossTodoStatusLabel(todo: BossTodoItem): string {
  if (todo.category === 'approval') {
    if (todo.sourceKinds.includes('pending-choice') && !todo.sourceKinds.includes('human-gate')) {
      return '待选择';
    }
    return '需人工审批';
  }
  if (todo.category === 'delivery') {
    if (todo.inboxStatus === 'waiting_target') return '待绑定窗口';
    if (todo.inboxStatus === 'blocked_hop_limit') return '防循环拦截';
    if (todo.inboxStatus === 'unconfirmed') return '投递待确认';
    return '投递异常';
  }
  if (todo.sourceKinds.includes('identity-mismatch') && !todo.sourceKinds.includes('blocked')) {
    return '串号告警';
  }
  if (todo.sourceKinds.includes('stalled') && !todo.sourceKinds.includes('blocked')) {
    return '停滞待确认';
  }
  if (
    todo.sourceKinds.includes('cycle') &&
    !todo.sourceKinds.includes('blocked') &&
    !todo.sourceKinds.includes('human-gate') &&
    !todo.sourceKinds.includes('identity-mismatch') &&
    !todo.sourceKinds.includes('stalled')
  ) {
    return '循环依赖';
  }
  return '阻塞';
}
