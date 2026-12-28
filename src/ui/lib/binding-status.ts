import type { BossTodoItem } from '@/lib/boss-todos';
import type {
  BindingWaitState,
  BindWindowTarget,
  HostRuntimeItem,
  PoolMemberConfig,
  SubscriptionConfig,
  TaskChannelThreadItem,
  TaskItem,
} from '@/types';

export type BadgeVariant =
  | 'default'
  | 'secondary'
  | 'outline'
  | 'success'
  | 'warning'
  | 'info'
  | 'destructive';

export interface WindowBindingLike {
  conversationId?: string;
  boundNodeId?: string;
  nodeId?: string;
  boundHostId?: string;
  hostId?: string;
  windowBound?: boolean;
}

export interface TargetHostCheckContext {
  centerNodeId?: string;
  controlOnline?: boolean;
}

export interface RoleReadiness {
  state: 'ready' | 'needs_bind' | 'binding' | 'disabled' | 'offline' | 'other';
  label: string;
  variant: BadgeVariant;
  ready: number;
  total: number;
}

export type SetupNextAction =
  | {
      kind: 'bind_role';
      sub: SubscriptionConfig;
      label: string;
      remainingCount: number;
      isBinding: boolean;
    }
  | {
      kind: 'bind_member';
      sub: SubscriptionConfig;
      member: PoolMemberConfig;
      label: string;
      remainingCount: number;
      isBinding: boolean;
    }
  | {
      kind: 'enable_dispatch';
      label: string;
      remainingCount: number;
      isBinding: boolean;
    };

export interface SetupProgress {
  isComplete: boolean;
  remainingCount: number;
  nextAction: SetupNextAction | null;
}

export interface ThisWindowInfo {
  convId: string;
  source: 'host' | 'identified' | '';
  identifiedAt: number;
}

export interface WindowAssignment {
  sub: SubscriptionConfig;
  member?: PoolMemberConfig;
  label: string;
}

export type RoleHostDisplaySource = 'explicit' | 'bound' | 'center-default' | 'none';

export interface RoleHostDisplayMemberLike {
  memberId?: string;
  unit?: string;
  windowMode?: 'ephemeral' | 'bound';
  conversationId?: string;
  windowBound?: boolean;
  boundNodeId?: string;
  boundHostId?: string;
  nodeId?: string;
  hostId?: string;
  enabled?: boolean;
}

export interface ResolveRoleHostDisplayInput {
  sub: SubscriptionConfig;
  member?: RoleHostDisplayMemberLike | null;
  centerNodeId?: string;
  centerHostId?: string;
  hostRuntimes?: HostRuntimeItem[];
  controlOnline?: boolean;
}

export interface RoleHostDisplayResult {
  label: string;
  source: RoleHostDisplaySource;
  offline: boolean;
  rawNodeId: string;
  rawHostId: string;
}

function resolveBoundHostLabel(
  boundHostId: string | undefined,
  boundNodeId: string | undefined,
  cleanCenterNodeId: string,
  cleanCenterHostId: string,
  offline: boolean,
  rawNodeId: string,
  rawHostId: string
): RoleHostDisplayResult {
  const boundHost = String(boundHostId || '').trim();
  if (boundHost) {
    return { label: boundHost, source: 'bound', offline, rawNodeId, rawHostId };
  }
  const boundNode = String(boundNodeId || '').trim();
  if ((!boundNode || (cleanCenterNodeId && boundNode === cleanCenterNodeId)) && cleanCenterHostId) {
    return { label: cleanCenterHostId, source: 'center-default', offline, rawNodeId, rawHostId };
  }
  if (boundNode) {
    return { label: boundNode, source: 'bound', offline, rawNodeId, rawHostId };
  }
  return { label: '', source: 'none', offline, rawNodeId, rawHostId };
}

/**
 * Resolve the authoritative execution/binding host badge label and offline state for a role or pool member
 * across TeamOffice, TeamSheet, and RoleDetailSheet without ever passing synthetic targets to `isTargetHostOffline`.
 */
export function resolveRoleHostDisplay({
  sub,
  member,
  centerNodeId = '',
  centerHostId = '',
  hostRuntimes,
  controlOnline,
}: ResolveRoleHostDisplayInput): RoleHostDisplayResult {
  const cleanCenterNodeId = String(centerNodeId || '').trim();
  const cleanCenterHostId = String(centerHostId || '').trim();
  const subNodeId = String(sub.nodeId || '').trim();
  const memberNodeId = String(member?.nodeId || '').trim();
  const rawNodeId = memberNodeId || subNodeId;
  const rawHostId =
    memberNodeId && memberNodeId !== subNodeId
      ? String(member?.hostId || '').trim()
      : String(member?.hostId || sub.hostId || '').trim();

  const offline = isTargetHostOffline(
    { nodeId: rawNodeId, hostId: rawHostId },
    hostRuntimes,
    { centerNodeId: cleanCenterNodeId, controlOnline }
  );

  // 1. Explicit target configuration takes precedence over inferred/bound defaults.
  if (rawHostId) {
    return { label: rawHostId, source: 'explicit', offline, rawNodeId, rawHostId };
  }
  if (rawNodeId) {
    if (cleanCenterNodeId && rawNodeId === cleanCenterNodeId && cleanCenterHostId) {
      return { label: cleanCenterHostId, source: 'center-default', offline, rawNodeId, rawHostId };
    }
    return { label: rawNodeId, source: 'explicit', offline, rawNodeId, rawHostId };
  }

  // 2. Implicit targets resolved by member or subscription mode.
  if (member) {
    if (isMemberWindowBound({ conversationId: member.conversationId || '', windowBound: member.windowBound })) {
      return resolveBoundHostLabel(
        member.boundHostId,
        member.boundNodeId || sub.boundNodeId,
        cleanCenterNodeId,
        cleanCenterHostId,
        offline,
        rawNodeId,
        rawHostId
      );
    }
    if (member.windowMode === 'ephemeral') {
      return {
        label: cleanCenterHostId,
        source: cleanCenterHostId ? 'center-default' : 'none',
        offline,
        rawNodeId,
        rawHostId,
      };
    }
    return { label: '', source: 'none', offline, rawNodeId, rawHostId };
  }

  if (sub.routeMode === 'pool') {
    const enabledMembers = (sub.poolMembers || []).filter((m) => m.enabled !== false);
    const resolvedLabels = new Set<string>();
    const resolvedSources = new Set<RoleHostDisplaySource>();
    for (const m of enabledMembers) {
      const mRes = resolveRoleHostDisplay({
        sub,
        member: m,
        centerNodeId: cleanCenterNodeId,
        centerHostId: cleanCenterHostId,
        hostRuntimes,
        controlOnline,
      });
      if (mRes.label) {
        resolvedLabels.add(mRes.label);
        resolvedSources.add(mRes.source);
      }
    }
    if (resolvedLabels.size === 1) {
      const [onlyLabel] = Array.from(resolvedLabels);
      const source = resolvedSources.size === 1 ? Array.from(resolvedSources)[0] : 'center-default';
      return { label: onlyLabel, source, offline, rawNodeId, rawHostId };
    }
    return { label: '', source: 'none', offline, rawNodeId, rawHostId };
  }

  if (isRoleWindowBound(sub)) {
    return resolveBoundHostLabel(
      sub.boundHostId,
      sub.boundNodeId,
      cleanCenterNodeId,
      cleanCenterHostId,
      offline,
      rawNodeId,
      rawHostId
    );
  }

  if (sub.routeMode === 'ephemeral' || sub.routeMode === 'notify-only') {
    return {
      label: cleanCenterHostId,
      source: cleanCenterHostId ? 'center-default' : 'none',
      offline,
      rawNodeId,
      rawHostId,
    };
  }

  return { label: '', source: 'none', offline, rawNodeId, rawHostId };
}

/**
 * Determine whether a role subscription has a bound window, preferring Center's authoritative `windowBound`
 * flag when present so Thin Clients do not treat redacted remote bindings as unbound.
 */
export function isRoleWindowBound(
  sub?: Pick<SubscriptionConfig, 'conversationId' | 'windowBound'> | null
): boolean {
  if (!sub) return false;
  if (sub.windowBound !== undefined) return Boolean(sub.windowBound);
  return Boolean(String(sub.conversationId || '').trim());
}

/**
 * Determine whether a pool member has a bound window, preferring Center's authoritative `windowBound` flag.
 */
export function isMemberWindowBound(
  member?: Pick<PoolMemberConfig, 'conversationId' | 'windowBound'> | null
): boolean {
  if (!member) return false;
  if (member.windowBound !== undefined) return Boolean(member.windowBound);
  return Boolean(String(member.conversationId || '').trim());
}

/**
 * Verify whether a role/member window binding points to the current local host window.
 */
export function isBoundToLocalWindow(
  binding: WindowBindingLike | null | undefined,
  convId = '',
  localNodeId = '',
  isThinClient = false,
  localHostId = ''
): boolean {
  const cleanConvId = String(convId || '').trim();
  const bindingConvId = String(binding?.conversationId || '').trim();
  if (!cleanConvId || !bindingConvId || bindingConvId !== cleanConvId) {
    return false;
  }
  const boundNode = String(binding?.boundNodeId || '').trim();
  const localNode = String(localNodeId || '').trim();
  if (boundNode && localNode && boundNode !== localNode) {
    return false;
  }
  if (isThinClient && boundNode && !localNode) {
    return false;
  }
  const boundHost = String(binding?.boundHostId || binding?.hostId || '').trim().toLowerCase();
  const localHost = String(localHostId || '').trim().toLowerCase();
  if (boundHost && localHost && boundHost !== localHost) {
    return false;
  }
  return true;
}

/**
 * Check whether a subscription/member target host is offline.
 * Online Center targets (`controlOnline !== false && Boolean(cleanNode) && cleanNode === centerNodeId`)
 * are treated as online even when `hostRuntimes` has no entry for Center itself;
 * legacy `nodeId: ''` targets are never exempted here so offline Thin Client targets remain flagged.
 */
export function isTargetHostOffline(
  sub: Pick<SubscriptionConfig, 'nodeId' | 'hostId'>,
  hostRuntimes?: HostRuntimeItem[],
  ctx: TargetHostCheckContext = {}
): boolean {
  const cleanNode = String(sub?.nodeId || '').trim();
  const cleanHost = String(sub?.hostId || '').trim();
  const centerNodeId = String(ctx?.centerNodeId || '').trim();
  if ((!cleanNode && !cleanHost) || !Array.isArray(hostRuntimes)) return false;
  if (ctx?.controlOnline !== false && Boolean(cleanNode) && cleanNode === centerNodeId) {
    return false;
  }
  const matched = hostRuntimes.filter(
    (r) => (!cleanNode || r.nodeId === cleanNode) && (!cleanHost || r.hostId === cleanHost)
  );
  if (matched.length > 0) {
    return !matched.some((r) => (r.online !== undefined ? Boolean(r.online) : r.status === 'online'));
  }
  return Boolean(cleanNode) || (Boolean(cleanHost) && hostRuntimes.length > 0);
}

export function getRoleReadiness(
  sub: SubscriptionConfig,
  bindingWait: BindingWaitState | null,
  hostRuntimes?: HostRuntimeItem[],
  targetCtx?: TargetHostCheckContext
): RoleReadiness {
  if (!sub.enabled) {
    return { state: 'disabled', label: '已停用', variant: 'secondary', ready: 0, total: 0 };
  }
  if (isTargetHostOffline(sub, hostRuntimes, targetCtx)) {
    return { state: 'offline', label: '目标离线', variant: 'warning', ready: 0, total: 1 };
  }

  if (sub.routeMode === 'per-role') {
    const isBinding = bindingWait?.subscriptionId === sub.id && !bindingWait.memberId;
    if (isBinding) {
      return { state: 'binding', label: '绑定中...', variant: 'info', ready: 0, total: 1 };
    }
    if (isRoleWindowBound(sub)) {
      return { state: 'ready', label: '已就绪', variant: 'success', ready: 1, total: 1 };
    }
    return { state: 'needs_bind', label: '待绑定', variant: 'warning', ready: 0, total: 1 };
  }

  if (sub.routeMode === 'ephemeral') {
    return { state: 'ready', label: '已就绪', variant: 'success', ready: 1, total: 1 };
  }

  if (sub.routeMode === 'pool') {
    const enabledMembers = (sub.poolMembers || []).filter((m) => m.enabled !== false);
    const total = enabledMembers.length;
    const ready = enabledMembers.filter(
      (m) => isMemberWindowBound(m) || m.windowMode === 'ephemeral'
    ).length;
    const isBinding = enabledMembers.some(
      (m) => bindingWait?.subscriptionId === sub.id && bindingWait.memberId === m.memberId
    );
    if (isBinding) {
      return { state: 'binding', label: `绑定中 ${ready}/${total}`, variant: 'info', ready, total };
    }
    if (ready < total) {
      return { state: 'needs_bind', label: `待绑定 ${ready}/${total}`, variant: 'warning', ready, total };
    }
    return {
      state: 'ready',
      label: total > 0 ? `已就绪 ${ready}/${total}` : '已就绪',
      variant: 'success',
      ready,
      total,
    };
  }

  if (sub.routeMode === 'active-pane') {
    return { state: 'other', label: '侧栏认领', variant: 'secondary', ready: 1, total: 1 };
  }
  if (sub.routeMode === 'notify-only') {
    return { state: 'other', label: '仅通知', variant: 'secondary', ready: 1, total: 1 };
  }
  return { state: 'other', label: sub.routeMode, variant: 'secondary', ready: 1, total: 1 };
}

export function computeSetupProgress(
  subs: SubscriptionConfig[],
  dispatchEnabled: boolean,
  bindingWait: BindingWaitState | null
): SetupProgress {
  const pendingTargets: Array<
    | { kind: 'bind_role'; sub: SubscriptionConfig; label: string }
    | { kind: 'bind_member'; sub: SubscriptionConfig; member: PoolMemberConfig; label: string }
  > = [];

  for (const s of subs) {
    if (!s.enabled) continue;
    if (s.routeMode === 'per-role' && !isRoleWindowBound(s)) {
      pendingTargets.push({ kind: 'bind_role', sub: s, label: s.name });
    } else if (s.routeMode === 'pool') {
      for (const m of s.poolMembers || []) {
        if (m.enabled !== false && m.windowMode !== 'ephemeral' && !isMemberWindowBound(m)) {
          pendingTargets.push({ kind: 'bind_member', sub: s, member: m, label: m.unit });
        }
      }
    }
  }

  if (pendingTargets.length > 0) {
    const first = pendingTargets[0];
    const remainingCount = pendingTargets.length + (dispatchEnabled ? 0 : 1);
    const isBinding = Boolean(
      bindingWait &&
        bindingWait.subscriptionId === first.sub.id &&
        (bindingWait.memberId || '') === (first.kind === 'bind_member' ? first.member.memberId : '')
    );
    return {
      isComplete: false,
      remainingCount,
      nextAction: {
        ...first,
        remainingCount,
        isBinding,
      },
    };
  }

  if (!dispatchEnabled) {
    return {
      isComplete: false,
      remainingCount: 1,
      nextAction: {
        kind: 'enable_dispatch',
        label: '开启自动派发',
        remainingCount: 1,
        isBinding: false,
      },
    };
  }

  return {
    isComplete: true,
    remainingCount: 0,
    nextAction: null,
  };
}

export function buildRoleBindTarget(sub: SubscriptionConfig): BindWindowTarget {
  return {
    subscriptionId: sub.id,
    memberId: '',
    label: sub.name,
    role: sub.role,
    routeMode: sub.routeMode,
    nodeId: sub.nodeId || '',
    hostId: sub.hostId || '',
    boundNodeId: sub.boundNodeId || '',
    boundHostId: sub.boundHostId || '',
    model: sub.model || 'inherit',
    fallbackModels: [...(sub.fallbackModels || [])],
    currentMode: sub.routeMode === 'ephemeral' ? 'ephemeral' : 'bound',
    currentConvId: sub.conversationId || '',
    ...(sub.windowBound !== undefined ? { windowBound: Boolean(sub.windowBound) } : {}),
  };
}

export function buildMemberBindTarget(
  sub: SubscriptionConfig,
  member: PoolMemberConfig
): BindWindowTarget {
  return {
    subscriptionId: sub.id,
    memberId: member.memberId,
    label: member.unit,
    role: sub.role,
    routeMode: sub.routeMode,
    nodeId: member.nodeId || sub.nodeId || '',
    hostId: member.hostId || sub.hostId || '',
    boundNodeId: member.boundNodeId || sub.boundNodeId || '',
    boundHostId: member.boundHostId || sub.boundHostId || '',
    model: member.model || sub.model || 'inherit',
    fallbackModels: [...(member.fallbackModels || sub.fallbackModels || [])],
    currentMode:
      member.windowMode === 'ephemeral' && !isMemberWindowBound(member) ? 'ephemeral' : 'bound',
    currentConvId: member.conversationId || '',
    ...(member.windowBound !== undefined ? { windowBound: Boolean(member.windowBound) } : {}),
  };
}

export function findWindowAssignments(
  subs: SubscriptionConfig[],
  convId: string,
  localNodeId = '',
  isThinClient = false,
  localHostId = ''
): WindowAssignment[] {
  if (!convId) return [];
  const results: WindowAssignment[] = [];
  for (const sub of subs) {
    if (sub.routeMode === 'pool') {
      for (const m of sub.poolMembers || []) {
        if (
          isBoundToLocalWindow(
            {
              conversationId: m.conversationId,
              boundNodeId: m.boundNodeId || sub.boundNodeId,
              boundHostId: m.boundHostId || sub.boundHostId,
              hostId: m.hostId || sub.hostId,
            },
            convId,
            localNodeId,
            isThinClient,
            localHostId
          )
        ) {
          results.push({ sub, member: m, label: `${sub.name} / ${m.unit}` });
        }
      }
    } else if (isBoundToLocalWindow(sub, convId, localNodeId, isThinClient, localHostId)) {
      results.push({ sub, label: sub.name });
    }
  }
  return results;
}

export interface ControlReplyGate {
  allowed: boolean;
  reason: 'ok' | 'unbound' | 'other_window';
  targetHostLabel: string;
  hint: string;
}

export interface ControlReplyWindowContext {
  convId?: string;
  localNodeId?: string;
  localHostId?: string;
  centerNodeId?: string;
  centerHostId?: string;
  hostRuntimes?: HostRuntimeItem[];
  controlOnline?: boolean;
  isThinClient?: boolean;
}

export interface CanReplyInControlChannelInput extends ControlReplyWindowContext {
  controlSub?: SubscriptionConfig | null;
}

/**
 * Resolve the authoritative Control subscription from a subscription list, preferring enabled Control roles.
 */
export function resolveControlAuthSubscription(
  subs: SubscriptionConfig[],
  preferredId = ''
): SubscriptionConfig | null {
  return (
    (preferredId ? subs.find((s) => s.id === preferredId) : null) ||
    subs.find((s) => s.role === 'control' && s.enabled) ||
    subs.find((s) => s.role === 'control') ||
    null
  );
}

/**
 * Determine whether the current host+conversation window may execute human reply writes
 * on a Control subscription (`isBoundToLocalWindow`), returning the localized read-only hint otherwise.
 */
export function canReplyInControlChannel({
  controlSub,
  convId = '',
  localNodeId = '',
  localHostId = '',
  centerNodeId = '',
  centerHostId = '',
  hostRuntimes,
  controlOnline,
  isThinClient = false,
}: CanReplyInControlChannelInput): ControlReplyGate {
  if (!controlSub) {
    return {
      allowed: false,
      reason: 'unbound',
      targetHostLabel: '',
      hint: 'Control 尚未绑定窗口，请先绑定 Control 窗口后再回复',
    };
  }
  const targetHostLabel = resolveRoleHostDisplay({
    sub: controlSub,
    centerNodeId,
    centerHostId,
    hostRuntimes,
    controlOnline,
  }).label;
  if (isBoundToLocalWindow(controlSub, convId, localNodeId, isThinClient, localHostId)) {
    return { allowed: true, reason: 'ok', targetHostLabel, hint: '' };
  }
  if (!isRoleWindowBound(controlSub)) {
    return {
      allowed: false,
      reason: 'unbound',
      targetHostLabel: '',
      hint: 'Control 尚未绑定窗口，请先绑定 Control 窗口后再回复',
    };
  }
  return {
    allowed: false,
    reason: 'other_window',
    targetHostLabel,
    hint: targetHostLabel
      ? `当前为只读视图，仅 ${targetHostLabel} 的 Control 绑定窗口可回复`
      : '当前为只读视图，仅 Control 绑定窗口可回复',
  };
}

const PR_ANCHOR_BODY_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)/gi;
const PR_ANCHOR_TITLE_RE = /\(#(\d+)\)/g;

function extractPrAnchorNumbers(task: Partial<TaskItem>): number[] {
  if (!task || task.kind !== 'pr') return [];
  const selfNum = Number(task.number || 0);
  const seen = new Set<number>();
  const out: number[] = [];
  const push = (raw: string) => {
    const num = Number(raw);
    if (!Number.isSafeInteger(num) || num <= 0 || num === selfNum || seen.has(num)) return;
    seen.add(num);
    out.push(num);
  };
  for (const m of String(task.body || '').matchAll(PR_ANCHOR_BODY_RE)) {
    if (m[1]) push(m[1]);
  }
  if (out.length === 0) {
    for (const m of String(task.title || '').matchAll(PR_ANCHOR_TITLE_RE)) {
      if (m[1]) push(m[1]);
    }
  }
  return out;
}

function isOpenBossTodoTaskFields(task: Partial<TaskItem>): boolean {
  if (task.state && task.state !== 'open') return false;
  if (task.is_merged) return false;
  const labels = Array.isArray(task.labels)
    ? task.labels.map((l) => (typeof l === 'string' ? l : (l as { name?: string })?.name || '').trim()).filter(Boolean)
    : [];
  const stage = String(task.stage || '').trim() || labels.find((l) => l.startsWith('stage:')) || '';
  if (stage === 'stage:done' || labels.includes('stage:done')) return false;
  if (stage === 'stage:human-gate' || labels.includes('stage:human-gate')) return true;
  if (stage === 'stage:blocked' || labels.includes('stage:blocked') || labels.includes('叫停')) return true;
  return task.dependencyState === 'cycle';
}

/**
 * Determine whether linking `linkedIssue` in a channel composer targets an existing anchored Boss Todo thread.
 */
export function doesLinkedIssueTargetBossTodoThread({
  sub,
  channelId = '',
  linkedIssue,
  taskChannelThreads = [],
  bossTodos = [],
}: {
  sub?: SubscriptionConfig | null;
  channelId?: string;
  linkedIssue?: Partial<TaskItem> | null;
  taskChannelThreads?: TaskChannelThreadItem[];
  bossTodos?: BossTodoItem[];
}): boolean {
  if (!sub || !linkedIssue) return false;
  if (sub.role === 'control') return true;
  const cleanChannelId = String(channelId || sub.humanChannel?.channelId || '').trim();
  if (!cleanChannelId || sub.humanChannel?.enabled === false) return false;
  const configuredChannelId = String(sub.humanChannel?.channelId || '').trim();
  if (configuredChannelId && configuredChannelId !== cleanChannelId) return false;
  const num = Number(linkedIssue.number || 0);
  if (!Number.isFinite(num) || num <= 0) return false;
  const cleanNum = Math.trunc(num);
  const provider = String(sub.humanChannel?.provider || '').trim();
  const candidateNumbers = [cleanNum, ...extractPrAnchorNumbers(linkedIssue)];

  let resolvedThreadId = '';
  for (const candidateNum of candidateNumbers) {
    let bestThread = '';
    let bestTs = -1;
    for (const row of taskChannelThreads || []) {
      if (!row || !row.thread_id) continue;
      if (String(row.subscription_id || '').trim() !== sub.id) continue;
      if (String(row.channel_id || '').trim() !== cleanChannelId) continue;
      if (provider && row.provider && String(row.provider).trim() !== provider) continue;
      if (Number(row.number || 0) !== candidateNum) continue;
      const ts = Number(row.updated_at || row.created_at || 0);
      if (!bestThread || ts > bestTs) {
        bestThread = String(row.thread_id).trim();
        bestTs = ts;
      }
    }
    if (bestThread) {
      resolvedThreadId = bestThread;
      break;
    }
  }
  if (!resolvedThreadId) {
    for (const candidateNum of candidateNumbers) {
      const matched = (bossTodos || []).find(
        (t) =>
          t.thread &&
          t.thread.subscriptionId === sub.id &&
          t.thread.channelId === cleanChannelId &&
          Boolean(t.thread.threadId) &&
          (!provider || !t.thread.provider || t.thread.provider === provider) &&
          (t.number === candidateNum || (Array.isArray(t.relatedNumbers) && t.relatedNumbers.includes(candidateNum)))
      );
      if (matched?.thread?.threadId) {
        resolvedThreadId = matched.thread.threadId;
        break;
      }
    }
  }
  if (!resolvedThreadId) return false;
  const hasTodo = (bossTodos || []).some(
    (t) =>
      (t.thread &&
        t.thread.subscriptionId === sub.id &&
        t.thread.channelId === cleanChannelId &&
        t.thread.threadId === resolvedThreadId) ||
      t.number === cleanNum ||
      (Array.isArray(t.relatedNumbers) && t.relatedNumbers.includes(cleanNum))
  );
  return hasTodo || isOpenBossTodoTaskFields(linkedIssue);
}

/**
 * Resolve the read-only gate hint for a channel feed composer (Control channels or linked Boss Todo threads).
 */
export function resolveChannelComposerDisabledReason({
  replyWindowContext,
  selectedSub,
  channelId = '',
  linkedIssue = null,
  taskChannelThreads = [],
  bossTodos = [],
  subscriptions = [],
  controlSubscription = null,
  controlSubscriptionId = '',
}: {
  replyWindowContext?: ControlReplyWindowContext | null;
  selectedSub?: SubscriptionConfig | null;
  channelId?: string;
  linkedIssue?: Partial<TaskItem> | null;
  taskChannelThreads?: TaskChannelThreadItem[];
  bossTodos?: BossTodoItem[];
  subscriptions?: SubscriptionConfig[];
  controlSubscription?: SubscriptionConfig | null;
  controlSubscriptionId?: string;
}): string {
  if (!replyWindowContext || !selectedSub) return '';
  const isDirectControl =
    selectedSub.role === 'control' || Boolean(controlSubscriptionId && selectedSub.id === controlSubscriptionId);
  const isLinkedTodo =
    !isDirectControl &&
    doesLinkedIssueTargetBossTodoThread({
      sub: selectedSub,
      channelId,
      linkedIssue,
      taskChannelThreads,
      bossTodos,
    });
  if (!isDirectControl && !isLinkedTodo) return '';
  const gateAuthSub = isDirectControl
    ? selectedSub
    : controlSubscription || resolveControlAuthSubscription(subscriptions, controlSubscriptionId);
  const gate = canReplyInControlChannel({ controlSub: gateAuthSub, ...replyWindowContext });
  return gate.allowed ? '' : gate.hint;
}

export {
  findPendingRebind,
  formatPendingRebindLabel,
  listPendingRebindsForSub,
  PENDING_PROBE_NONE_HINT,
  resolveOldHostLivenessProbe,
  summarizePendingRebindsForRole,
  type PendingRebindRoleSummary,
} from './pending-rebinds';
