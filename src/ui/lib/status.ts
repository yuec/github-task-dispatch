import type {
  AgentActiveTask,
  AgentPendingTask,
  AgentRoleState,
  AppState,
  BindingWaitState,
  BindWindowTarget,
  ChannelAccountConfig,
  ChannelCursorInfo,
  ChannelInboxItem,
  ChannelRuntimeStatus,
  DispatchLogItem,
  GithubAccountAuthEntry,
  GithubAccountConfig,
  IdentityMismatchEntry,
  OccupancyItem,
  PipelineStepState,
  PoolMemberConfig,
  PoolMemberRuntimeState,
  RepoConfig,
  RepoSyncSummary,
  SidecarHealth,
  SubscriptionConfig,
  SubscriptionRulesConfig,
  TaskItem,
  TaskPipelineProgress,
  TaskPipelineStep,
} from '@/types';

export function resolveActiveRepo(
  next: Pick<
    AppState,
    'config' | 'initialFocus' | 'workspaceContext' | 'sessionRepo' | 'currentConversationId'
  >,
  currentActiveRepo = ''
): string {
  const configured = new Set((next?.config?.repos || []).map((r) => r.repo).filter(Boolean));
  if (configured.size === 0) return '';

  const convId = String(next?.currentConversationId || '').trim();
  const subRepos: string[] = [];
  if (convId) {
    for (const sub of next?.config?.subscriptions || []) {
      if (!sub?.repo || !configured.has(sub.repo)) continue;
      const matchedDirect = sub.conversationId === convId;
      const matchedPool =
        sub.routeMode === 'pool' &&
        Array.isArray(sub.poolMembers) &&
        sub.poolMembers.some((m) => m?.conversationId === convId);
      if ((matchedDirect || matchedPool) && !subRepos.includes(sub.repo)) {
        subRepos.push(sub.repo);
      }
    }
  }
  const boundSubRepo =
    subRepos.length > 0
      ? next?.workspaceContext?.repo && subRepos.includes(next.workspaceContext.repo)
        ? next.workspaceContext.repo
        : subRepos[0]
      : '';

  const candidates = [
    next?.initialFocus?.repo,
    currentActiveRepo,
    next?.sessionRepo,
    boundSubRepo,
    convId ? next?.workspaceContext?.repo : '',
  ];
  for (const candidate of candidates) {
    const slug = String(candidate || '').trim();
    if (slug && configured.has(slug)) {
      return slug;
    }
  }
  return '';
}

export type BadgeVariant = 'default' | 'secondary' | 'outline' | 'success' | 'warning' | 'info' | 'destructive';

export const DISPATCH_STATUS_META: Record<string, { label: string; variant: BadgeVariant }> = {
  sent: { label: '已送达', variant: 'success' },
  failed: { label: '失败', variant: 'destructive' },
  queued: { label: '已排队', variant: 'info' },
  started: { label: '处理中', variant: 'info' },
  unconfirmed: { label: '待确认', variant: 'warning' },
  queued_busy: { label: '排队中', variant: 'warning' },
  pending_pane: { label: '待侧栏认领', variant: 'info' },
  pane_claimed: { label: '正在注入侧栏', variant: 'info' },
  claimed: { label: '处理中', variant: 'info' },
  notified: { label: '已通知', variant: 'secondary' },
  cooldown: { label: '冷却中', variant: 'secondary' },
  skipped: { label: '已跳过', variant: 'secondary' },
  claim_backoff: { label: '认领退让', variant: 'warning' },
  circuit_broken: { label: '返工熔断', variant: 'destructive' },
};

export function getDispatchStatusMeta(status: string): { label: string; variant: BadgeVariant } {
  return DISPATCH_STATUS_META[status] || { label: status || '未知', variant: 'secondary' };
}

export interface RoleReadiness {
  state: 'ready' | 'needs_bind' | 'binding' | 'disabled' | 'other';
  label: string;
  variant: BadgeVariant;
  ready: number;
  total: number;
}

export function getRoleReadiness(
  sub: SubscriptionConfig,
  bindingWait: BindingWaitState | null
): RoleReadiness {
  if (!sub.enabled) {
    return { state: 'disabled', label: '已停用', variant: 'secondary', ready: 0, total: 0 };
  }

  if (sub.routeMode === 'per-role') {
    const isBinding = bindingWait?.subscriptionId === sub.id && !bindingWait.memberId;
    if (isBinding) {
      return { state: 'binding', label: '绑定中...', variant: 'info', ready: 0, total: 1 };
    }
    if (sub.conversationId) {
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
      (m) => Boolean(m.conversationId) || m.windowMode === 'ephemeral'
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
    if (s.routeMode === 'per-role' && !s.conversationId) {
      pendingTargets.push({ kind: 'bind_role', sub: s, label: s.name });
    } else if (s.routeMode === 'pool') {
      for (const m of s.poolMembers || []) {
        if (m.enabled !== false && m.windowMode !== 'ephemeral' && !m.conversationId) {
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
    model: sub.model || 'inherit',
    fallbackModels: [...(sub.fallbackModels || [])],
    currentMode: sub.routeMode === 'ephemeral' ? 'ephemeral' : 'bound',
    currentConvId: sub.conversationId || '',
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
    model: member.model || sub.model || 'inherit',
    fallbackModels: [...(member.fallbackModels || sub.fallbackModels || [])],
    currentMode:
      member.windowMode === 'ephemeral' && !member.conversationId ? 'ephemeral' : 'bound',
    currentConvId: member.conversationId || '',
  };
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

export function findWindowAssignments(
  subs: SubscriptionConfig[],
  convId: string
): WindowAssignment[] {
  if (!convId) return [];
  const results: WindowAssignment[] = [];
  for (const sub of subs) {
    if (sub.routeMode === 'pool') {
      for (const m of sub.poolMembers || []) {
        if (m.conversationId === convId) {
          results.push({ sub, member: m, label: `${sub.name} / ${m.unit}` });
        }
      }
    } else if (sub.conversationId === convId) {
      results.push({ sub, label: sub.name });
    }
  }
  return results;
}

export function getChannelRuntimeBadge(
  account?: ChannelAccountConfig,
  runtime?: ChannelRuntimeStatus,
  lastError = ''
): { label: string; variant: BadgeVariant; transportMode: 'polling' | 'socket' } {
  const transportMode =
    runtime?.transportMode || (account?.transportMode === 'socket' ? 'socket' : 'polling');

  if (transportMode === 'socket') {
    if (runtime?.status === 'connected') {
      return { label: 'Socket 实时已连接', variant: 'success', transportMode };
    }
    if (runtime?.status === 'reconnecting' || runtime?.status === 'fallback_polling') {
      return { label: 'Socket 重连中 (已降级轮询)', variant: 'warning', transportMode };
    }
    if (runtime?.status === 'error') {
      return { label: 'Socket 异常 (已降级轮询)', variant: 'destructive', transportMode };
    }
    if (runtime?.status === 'polling') {
      return { label: '轮询中', variant: 'secondary', transportMode };
    }
    return { label: 'Socket 连接中', variant: 'info', transportMode };
  }

  return {
    label: lastError ? '轮询异常' : '轮询中',
    variant: lastError ? 'warning' : 'success',
    transportMode,
  };
}

export interface ControlChannelHealth {
  enabled: boolean;
  provider: string;
  providerLabel: string;
  channelDisplay: string;
  transportMode: 'polling' | 'socket';
  healthState: 'unconfigured' | 'connected' | 'polling' | 'reconnecting' | 'error';
  statusLabel: string;
  errorText: string;
  account: ChannelAccountConfig | null;
}

const ACCOUNT_FATAL_OR_SCOPE_ERR_RE =
  /account_inactive|token_revoked|invalid_auth|not_authed|missing_scope/i;
const CHANNEL_SCOPED_ERR_TEXT_RE =
  /\b(channel_not_found|not_in_channel|is_archived|cant_invite|cant_invite_self|channel_not_in_workspace|restricted_action|missing_channel|thread_not_found)\b|未找到目标 Slack 频道|尚未加入目标频道|目标 Slack 频道已归档/i;

export function isChannelScopedErrorText(text = ''): boolean {
  const msg = String(text || '').trim();
  if (!msg || ACCOUNT_FATAL_OR_SCOPE_ERR_RE.test(msg)) return false;
  return CHANNEL_SCOPED_ERR_TEXT_RE.test(msg);
}

export interface ConnectionRecoveryAction {
  label: string;
  focus: '' | 'permissions' | 'bot' | 'channel' | 'advanced';
  isRecoverable: boolean;
}

export function getConnectionRecoveryAction(errorText = ''): ConnectionRecoveryAction {
  if (/account_inactive|token_revoked|invalid_auth|not_authed/i.test(errorText)) {
    return { label: '更换或新建 Bot', focus: 'bot', isRecoverable: true };
  }
  if (/missing_scope/i.test(errorText)) {
    return { label: '补齐权限', focus: 'permissions', isRecoverable: true };
  }
  if (
    /channel_not_found|not_in_channel|is_archived|未找到目标 Slack 频道|尚未加入目标频道|目标 Slack 频道已归档/i.test(
      errorText
    )
  ) {
    return { label: '切换 / 新建频道', focus: 'channel', isRecoverable: true };
  }
  return { label: '查看渠道设置', focus: '', isRecoverable: false };
}

export function getControlChannelHealth(
  sub: SubscriptionConfig | null | undefined,
  channelCursors: ChannelCursorInfo[] = [],
  channelRuntimeStatus: Record<string, ChannelRuntimeStatus> = {},
  accounts: ChannelAccountConfig[] = []
): ControlChannelHealth {
  const ch = sub?.humanChannel;
  const enabled = Boolean(ch?.enabled && ch?.provider && ch?.channelId);
  if (!enabled || !ch) {
    return {
      enabled: false,
      provider: '',
      providerLabel: '',
      channelDisplay: '',
      transportMode: 'polling',
      healthState: 'unconfigured',
      statusLabel: '未配置',
      errorText: '',
      account: null,
    };
  }

  const account = accounts.find((a) => a.id === ch.accountId) || null;
  const runtime = ch.accountId ? channelRuntimeStatus?.[ch.accountId] : undefined;
  const cursor = channelCursors.find(
    (c) =>
      c.subscription_id === sub?.id &&
      c.provider === ch.provider &&
      c.channel_id === ch.channelId
  );
  const transportMode: 'polling' | 'socket' =
    runtime?.transportMode || (account?.transportMode === 'socket' ? 'socket' : 'polling');
  const providerLabel = ch.provider === 'slack' ? 'Slack' : ch.provider.toUpperCase();
  const channelDisplay = ch.channelName ? `#${ch.channelName}` : ch.channelId;
  const runtimeErrRaw = String(runtime?.lastError || '').trim();
  const ignoreLeakedChannelErr =
    (runtime?.subscriptionIds?.length || 0) > 1 && isChannelScopedErrorText(runtimeErrRaw);
  const effectiveRuntimeErr = ignoreLeakedChannelErr ? '' : runtimeErrRaw;
  const cursorErr = String(cursor?.last_error || '').trim();
  const errorText = effectiveRuntimeErr || cursorErr;

  if ((runtime?.status === 'error' && !ignoreLeakedChannelErr) || errorText) {
    return {
      enabled: true,
      provider: ch.provider,
      providerLabel,
      channelDisplay,
      transportMode,
      healthState: 'error',
      statusLabel: transportMode === 'socket' ? 'Socket 异常' : '轮询异常',
      errorText: errorText || '连接异常',
      account,
    };
  }

  if (runtime?.status === 'reconnecting' || runtime?.status === 'fallback_polling') {
    return {
      enabled: true,
      provider: ch.provider,
      providerLabel,
      channelDisplay,
      transportMode,
      healthState: 'reconnecting',
      statusLabel: 'Socket 重连中',
      errorText: '',
      account,
    };
  }

  if (transportMode === 'socket' && runtime?.status === 'connected') {
    return {
      enabled: true,
      provider: ch.provider,
      providerLabel,
      channelDisplay,
      transportMode,
      healthState: 'connected',
      statusLabel: 'Socket 实时已连接',
      errorText: '',
      account,
    };
  }

  return {
    enabled: true,
    provider: ch.provider,
    providerLabel,
    channelDisplay,
    transportMode,
    healthState: transportMode === 'socket' ? 'connected' : 'polling',
    statusLabel: transportMode === 'socket' ? 'Socket 连接中' : 'HTTP 轮询中',
    errorText: '',
    account,
  };
}

export function resolveRoleBotAccount(
  sub: SubscriptionConfig | null | undefined,
  accounts: ChannelAccountConfig[] = []
): ChannelAccountConfig | null {
  if (!sub || sub.role !== 'control') return null;
  const ch = sub.humanChannel;
  if (!ch?.enabled || !ch.accountId) return null;
  return accounts.find((a) => a.id === ch.accountId) || null;
}

export function resolveRoleBotAvatar(
  sub: SubscriptionConfig | null | undefined,
  accountAvatars: Record<string, string> = {}
): string {
  if (!sub || sub.role !== 'control') return '';
  const ch = sub.humanChannel;
  if (!ch?.enabled || !ch.accountId) return '';
  return accountAvatars?.[ch.accountId] || '';
}

const PRIORITY_ORDER: Record<string, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

const KNOWN_STAGE_LABELS = [
  'stage:spec',
  'stage:plan',
  'stage:sensor',
  'stage:work',
  'stage:judge',
  'stage:human-gate',
  'stage:merge-queue',
  'stage:blocked',
  'stage:done',
];

const STAGE_LABEL_TEXT: Record<string, string> = {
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

function normalizeItemLabels(raw: unknown): string[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  return list
    .map((l) => (typeof l === 'string' ? l : (l as { name?: string })?.name || ''))
    .map((s) => s.trim())
    .filter(Boolean);
}

function getPipelineStageLabel(stageKey = ''): string {
  const clean = String(stageKey || '').trim();
  if (!clean) return '未贴阶段';
  if (STAGE_LABEL_TEXT[clean]) return STAGE_LABEL_TEXT[clean];
  return clean.replace(/^stage:/i, '') || clean;
}

function resolveTaskStage(item: Partial<TaskItem> | null | undefined, labels: string[]): string {
  const explicit = String(item?.stage || '').trim();
  if (explicit) return explicit;
  return (
    labels.find((l) => KNOWN_STAGE_LABELS.includes(l)) ||
    labels.find((l) => l.startsWith('stage:')) ||
    ''
  );
}

function resolveTaskPriority(item: Partial<TaskItem> | null | undefined, labels: string[]): string {
  const explicit = String(item?.priority || '').trim();
  if (explicit) return explicit;
  return labels.find((l) => Object.prototype.hasOwnProperty.call(PRIORITY_ORDER, l)) || '';
}

function resolveTaskPriorityRank(item: Partial<TaskItem> | null | undefined, priority: string): number {
  const rank = Number(item?.priority_rank);
  if (Number.isFinite(rank) && rank >= 0 && rank <= 99) return rank;
  if (priority && Object.prototype.hasOwnProperty.call(PRIORITY_ORDER, priority)) {
    return PRIORITY_ORDER[priority];
  }
  return 99;
}

function resolveTaskTrack(item: Partial<TaskItem> | null | undefined, labels: string[]): string {
  const explicit = String(item?.track || '').trim();
  if (explicit) return explicit;
  return labels.find((l) => l.startsWith('track:')) || '';
}

function insertStageBeforeOrAppend(list: string[], key: string, beforeKey: string): string[] {
  if (list.includes(key)) return list;
  const idx = beforeKey ? list.indexOf(beforeKey) : -1;
  if (idx >= 0) {
    return [...list.slice(0, idx), key, ...list.slice(idx)];
  }
  return [...list, key];
}

export function computeTaskPipelineProgress(
  item: (Partial<TaskItem> & { labels_json?: unknown }) | null | undefined
): TaskPipelineProgress {
  const labels = normalizeItemLabels(item?.labels ?? item?.labels_json);
  const rawStage = resolveTaskStage(item, labels);
  const track = resolveTaskTrack(item, labels);
  const hasPauseLabel = labels.includes('叫停');
  const hasBlockedLabel = rawStage === 'stage:blocked' || labels.includes('stage:blocked');
  const isBlocked = hasBlockedLabel || hasPauseLabel;

  let currentStage = rawStage;
  if (!currentStage && item?.is_merged) {
    currentStage = 'stage:done';
  }
  if (hasBlockedLabel && currentStage !== 'stage:blocked') {
    currentStage = 'stage:blocked';
  }

  const isFast = track === 'track:fast';
  let pipelineKeys = isFast ? [...FAST_PIPELINE_STAGES] : [...FULL_PIPELINE_STAGES];

  const underlyingStage =
    currentStage === 'stage:blocked'
      ? labels.find(
          (l) =>
            l.startsWith('stage:') &&
            l !== 'stage:blocked' &&
            (KNOWN_STAGE_LABELS.includes(l) || pipelineKeys.includes(l))
        ) || ''
      : currentStage;

  if (isFast && underlyingStage === 'stage:spec') {
    pipelineKeys = ['stage:spec', ...pipelineKeys];
  }
  if (underlyingStage === 'stage:human-gate') {
    pipelineKeys = insertStageBeforeOrAppend(pipelineKeys, 'stage:human-gate', 'stage:merge-queue');
  } else if (
    underlyingStage &&
    underlyingStage !== 'stage:blocked' &&
    underlyingStage !== 'stage:done' &&
    !pipelineKeys.includes(underlyingStage)
  ) {
    pipelineKeys = insertStageBeforeOrAppend(pipelineKeys, underlyingStage, 'stage:merge-queue');
  }

  let steps: TaskPipelineStep[] = [];
  let stepIndex = 0;

  if (underlyingStage === 'stage:done') {
    steps = pipelineKeys.map((key, idx) => ({
      key,
      label: getPipelineStageLabel(key),
      state: (isBlocked && idx === pipelineKeys.length - 1 ? 'blocked' : 'done') as PipelineStepState,
    }));
    stepIndex = pipelineKeys.length;
  } else if (underlyingStage && pipelineKeys.includes(underlyingStage)) {
    const activeIdx = pipelineKeys.indexOf(underlyingStage);
    steps = pipelineKeys.map((key, idx) => {
      if (idx < activeIdx) {
        return { key, label: getPipelineStageLabel(key), state: 'done' };
      }
      if (idx === activeIdx) {
        return {
          key,
          label: getPipelineStageLabel(key),
          state: isBlocked ? 'blocked' : 'active',
        };
      }
      return { key, label: getPipelineStageLabel(key), state: 'pending' };
    });
    stepIndex = activeIdx + 1;
  } else {
    steps = pipelineKeys.map((key) => ({
      key,
      label: getPipelineStageLabel(key),
      state: 'pending' as PipelineStepState,
    }));
    if (isBlocked) {
      steps.push({
        key: 'stage:blocked',
        label: getPipelineStageLabel('stage:blocked'),
        state: 'blocked',
      });
    }
    stepIndex = 0;
  }

  let stageLabel = '未贴阶段';
  if (currentStage) {
    const baseLabel = getPipelineStageLabel(currentStage);
    stageLabel =
      hasPauseLabel && currentStage !== 'stage:blocked' ? `${baseLabel} (叫停)` : baseLabel;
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

export function buildTaskGithubUrl(
  repo: string,
  number: number,
  kind: 'issue' | 'pr' | string = 'issue',
  htmlUrl = ''
): string {
  const cleanUrl = String(htmlUrl || '').trim();
  if (/^https?:\/\//i.test(cleanUrl)) {
    return cleanUrl;
  }
  const cleanRepo = String(repo || '').trim();
  const num = Number(number);
  if (cleanRepo && Number.isFinite(num) && num > 0) {
    return `https://github.com/${cleanRepo}/${kind === 'pr' ? 'pull' : 'issues'}/${num}`;
  }
  return '';
}

export function normalizeAssigneesFrontend(raw: unknown): string[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const login = String(typeof entry === 'string' ? entry : (entry as { login?: string })?.login || '')
      .trim()
      .replace(/^@+/, '')
      .toLowerCase();
    if (!login || seen.has(login)) continue;
    seen.add(login);
    out.push(login);
  }
  return out;
}

export function hasTerritoryFilterFrontend(
  rules: Partial<SubscriptionRulesConfig> | null | undefined
): boolean {
  if (!rules) return false;
  return (Array.isArray(rules.assignees) && rules.assignees.length > 0) || Boolean(rules.unassignedOnly);
}

export function matchesAssigneeRuleFrontend(
  item: (Partial<TaskItem> & { assignees_json?: unknown }) | null | undefined,
  rules: Partial<SubscriptionRulesConfig> = {}
): boolean {
  const assignees = normalizeAssigneesFrontend(rules.assignees);
  const unassignedOnly = Boolean(rules.unassignedOnly);
  if (assignees.length === 0 && !unassignedOnly) {
    return true;
  }
  const itemAssignees = normalizeAssigneesFrontend(item?.assignees ?? item?.assignees_json);
  if (itemAssignees.length === 0) {
    return unassignedOnly;
  }
  if (assignees.length === 0) {
    return false;
  }
  const allowed = new Set(assignees);
  return itemAssignees.some((login) => allowed.has(login));
}

export interface TaskTerritoryStatus {
  shardingActive: boolean;
  matched: boolean | null;
  matchedUnits: string[];
}

export function resolveTaskTerritoryStatus(
  item: (Partial<TaskItem> & { assignees_json?: unknown }) | null | undefined,
  subscriptions: SubscriptionConfig[] = []
): TaskTerritoryStatus {
  const shardedSubs = (subscriptions || []).filter(
    (s) => s && s.enabled !== false && hasTerritoryFilterFrontend(s.rules)
  );
  if (shardedSubs.length === 0) {
    return { shardingActive: false, matched: null, matchedUnits: [] };
  }
  const matchedSubs = shardedSubs.filter((s) => matchesAssigneeRuleFrontend(item, s.rules));
  return {
    shardingActive: true,
    matched: matchedSubs.length > 0,
    matchedUnits: matchedSubs.map((s) => s.name || s.unit),
  };
}

function matchesLabelCompoundRuleFrontend(
  item: Partial<TaskItem> | null | undefined,
  rules: Partial<SubscriptionRulesConfig> = {}
): boolean {
  if (!item || item.state !== 'open') return false;

  const itemKinds =
    Array.isArray(rules.itemKinds) && rules.itemKinds.length > 0 ? rules.itemKinds : ['issue'];
  const kind = item.kind === 'pr' ? 'pr' : 'issue';
  if (!itemKinds.includes(kind)) return false;

  if (!matchesAssigneeRuleFrontend(item, rules)) return false;

  const labels = normalizeItemLabels(item.labels);
  const labelSet = new Set(labels);

  const excludeLabels = Array.isArray(rules.excludeLabels) ? rules.excludeLabels : [];
  for (const ex of excludeLabels) {
    if (labelSet.has(ex)) return false;
  }

  const allLabels = Array.isArray(rules.allLabels) ? rules.allLabels : [];
  const anyLabels = Array.isArray(rules.anyLabels) ? rules.anyLabels : [];

  if (allLabels.length === 0 && anyLabels.length === 0) {
    return Boolean(rules.matchAllOpen);
  }

  for (const req of allLabels) {
    if (!labelSet.has(req)) return false;
  }

  if (anyLabels.length > 0 && !anyLabels.some((opt) => labelSet.has(opt))) {
    return false;
  }

  return true;
}

function buildEffectiveRulesFrontend(sub: SubscriptionConfig): Partial<SubscriptionRulesConfig> {
  const rules = sub?.rules || ({} as SubscriptionRulesConfig);
  const role = String(sub?.role || 'custom').trim().toLowerCase();
  if (!DOWNSTREAM_ROLES.has(role)) return rules;

  const allLabels = Array.isArray(rules.allLabels) ? rules.allLabels : [];
  const anyLabels = Array.isArray(rules.anyLabels) ? rules.anyLabels : [];
  const explicitSet = new Set([...allLabels, ...anyLabels]);
  const excludeSet = new Set(Array.isArray(rules.excludeLabels) ? rules.excludeLabels : []);
  if (!explicitSet.has('stage:blocked')) excludeSet.add('stage:blocked');
  if (!explicitSet.has('叫停')) excludeSet.add('叫停');

  return {
    ...rules,
    excludeLabels: Array.from(excludeSet),
  };
}

function matchesItemForAgentFrontend(
  item: TaskItem,
  sub: SubscriptionConfig,
  effectiveRules: Partial<SubscriptionRulesConfig>
): boolean {
  const role = String(sub?.role || 'custom').trim().toLowerCase();
  if (DOWNSTREAM_ROLES.has(role)) {
    const labels = normalizeItemLabels(item.labels);
    const stage = resolveTaskStage(item, labels);
    const explicitlyTargetsBlocked =
      (effectiveRules.allLabels || []).includes('stage:blocked') ||
      (effectiveRules.anyLabels || []).includes('stage:blocked');
    if (!explicitlyTargetsBlocked && stage === 'stage:blocked') {
      return false;
    }
  }
  return matchesLabelCompoundRuleFrontend(item, effectiveRules);
}

export function extractRepoAgentStates(
  state: AppState | null | undefined,
  repo: string
): AgentRoleState[] | undefined {
  if (!state || !repo) return undefined;
  const map = (state as { agentStates?: Record<string, AgentRoleState[]> })?.agentStates;
  if (!map || typeof map !== 'object') return undefined;
  const list = map[repo];
  return Array.isArray(list) ? list : undefined;
}

export function extractRepoSyncSummary(
  state: AppState | null | undefined,
  repo: string
): RepoSyncSummary | undefined {
  if (!state || !repo) return undefined;
  const map = (state as { syncSummary?: Record<string, RepoSyncSummary> })?.syncSummary;
  if (!map || typeof map !== 'object') return undefined;
  const entry = map[repo];
  return entry && typeof entry === 'object' ? entry : undefined;
}

export interface ResolveAgentStatesInput {
  repo: string;
  subscriptions: SubscriptionConfig[];
  tasks: TaskItem[];
  occupancies?: OccupancyItem[];
  dispatchLogs?: DispatchLogItem[];
  inboxItems?: ChannelInboxItem[];
  agentStates?: AgentRoleState[];
  nowMs?: number;
}

export function resolveRepoAgentStates({
  repo,
  subscriptions,
  tasks,
  occupancies = [],
  dispatchLogs = [],
  inboxItems = [],
  agentStates,
  nowMs = Date.now(),
}: ResolveAgentStatesInput): AgentRoleState[] {
  if (Array.isArray(agentStates)) {
    return agentStates;
  }

  const repoLower = String(repo || '').trim().toLowerCase();
  if (!repoLower) return [];

  const repoSubs = (subscriptions || []).filter(
    (s) => s && String(s.repo || '').trim().toLowerCase() === repoLower
  );
  const repoTasks = (tasks || []).filter(
    (t) => t && String(t.repo || '').trim().toLowerCase() === repoLower
  );
  const openTasks = repoTasks.filter((t) => t.state === 'open');
  const taskByNumber = new Map(repoTasks.map((t) => [Number(t.number), t]));

  const activeOccupancies = (occupancies || []).filter((occ) => {
    if (!occ) return false;
    if (String(occ.repo || '').trim().toLowerCase() !== repoLower) return false;
    if (occ.status && occ.status !== 'busy') return false;
    if (occ.expires_at !== undefined && occ.expires_at !== null) {
      const exp = Number(occ.expires_at);
      if (Number.isFinite(exp) && exp > 0 && exp <= nowMs) return false;
    }
    return true;
  });

  const buildActiveEntry = (occ: OccupancyItem): AgentActiveTask => {
    const num = Number(occ.number);
    const item = taskByNumber.get(num);
    const labels = item ? normalizeItemLabels(item.labels) : [];
    const stage = item ? resolveTaskStage(item, labels) : '';
    const priority = item ? resolveTaskPriority(item, labels) : '';
    return {
      number: num,
      kind: item?.kind === 'pr' ? 'pr' : 'issue',
      title: item?.title || `#${num}`,
      htmlUrl: item?.html_url || '',
      stage,
      priority,
      assignees: Array.isArray(item?.assignees) ? item.assignees : [],
      slot: String(occ.slot || 'default'),
      unit: String(occ.unit || ''),
      memberId: String(occ.member_id || ''),
      conversationId: String(occ.conversation_id || ''),
      acquiredAt: Number(occ.acquired_at || 0),
      expiresAt: Number(occ.expires_at || 0),
      dependencyState: item?.dependencyState || 'ready',
      blockedByOpen: Array.isArray(item?.blockedByOpen) ? item.blockedByOpen : [],
      ...(item?.cyclePeers?.length ? { cyclePeers: item.cyclePeers } : {}),
      progress: computeTaskPipelineProgress(item || { number: num, labels: [] }),
    };
  };

  return repoSubs.map((sub): AgentRoleState => {
    const routeMode = sub.routeMode || 'per-role';
    const role = sub.role || 'custom';
    const enabled = sub.enabled !== false;

    const subOccs = activeOccupancies
      .filter((o) => o.subscription_id === sub.id)
      .sort((a, b) => Number(a.acquired_at || 0) - Number(b.acquired_at || 0));

    const activeTasks = enabled ? subOccs.map(buildActiveEntry) : [];
    const activeNumSet = new Set(activeTasks.map((t) => t.number));

    const subInbox = (inboxItems || []).filter((i) => i && i.subscription_id === sub.id);
    const claimedInboxCount = enabled ? subInbox.filter((i) => i.status === 'claimed' || i.status === 'started').length : 0;
    const pendingInboxCount =
      enabled && role === 'control'
        ? subInbox.filter((i) => ['pending', 'waiting_target', 'queued'].includes(i.status)).length
        : 0;

    let memberStates: PoolMemberRuntimeState[] = [];
    let status: AgentRoleState['status'] = 'idle';
    let busyCount = 0;
    let stalledCount = 0;
    let idleCount = 0;
    let readyCount = 0;
    let totalMembers = 0;

    if (!enabled) {
      status = 'disabled';
      if (routeMode === 'pool') {
        memberStates = (sub.poolMembers || []).map((m) => ({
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
          activeTasks: [],
        }));
        totalMembers = memberStates.length;
      }
    } else if (routeMode === 'pool') {
      memberStates = (sub.poolMembers || []).map((m): PoolMemberRuntimeState => {
        const memEnabled = m.enabled !== false;
        const memUnitLower = String(m.unit || '').trim().toLowerCase();
        const memOccs = subOccs.filter((o) => {
          if (o.member_id) return o.member_id === m.memberId;
          return memUnitLower && String(o.unit || '').trim().toLowerCase() === memUnitLower;
        });
        const memActiveTasks = memEnabled ? memOccs.map(buildActiveEntry) : [];
        const memConvId = String(m.conversationId || '').trim();
        const memConfigured = m.windowMode === 'ephemeral' || Boolean(memConvId);

        let memStatus: PoolMemberRuntimeState['status'] = 'idle';
        if (!memEnabled) {
          memStatus = 'disabled';
        } else if (memOccs.length > 0) {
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
          activeTasks: memActiveTasks,
        };
      });

      const enabledMembers = memberStates.filter((m) => m.enabled);
      totalMembers = enabledMembers.length;
      busyCount = enabledMembers.filter((m) => m.status === 'busy').length;
      idleCount = enabledMembers.filter((m) => m.status === 'idle').length;
      readyCount = enabledMembers.filter((m) => m.status !== 'unbound').length;

      if (busyCount > 0 || subOccs.length > 0) status = 'busy';
      else if (readyCount === 0) status = 'unbound';
      else status = 'idle';
    } else {
      const convId = String(sub.conversationId || '').trim();
      const needsBind = routeMode === 'per-role' && !convId;
      const isBusy = subOccs.length > 0 || claimedInboxCount > 0;
      if (isBusy) status = 'busy';
      else if (needsBind) status = 'unbound';
      else status = 'idle';

      busyCount = status === 'busy' ? 1 : 0;
      idleCount = status === 'idle' ? 1 : 0;
      readyCount = status === 'unbound' ? 0 : 1;
      totalMembers = 1;
    }

    let pendingTasks: AgentPendingTask[] = [];
    if (enabled) {
      const effectiveRules = buildEffectiveRulesFrontend(sub);
      const matched = openTasks
        .filter((item) => !activeNumSet.has(Number(item.number)) && matchesItemForAgentFrontend(item, sub, effectiveRules))
        .sort((a, b) => {
          const pa = resolveTaskPriorityRank(a, resolveTaskPriority(a, normalizeItemLabels(a.labels)));
          const pb = resolveTaskPriorityRank(b, resolveTaskPriority(b, normalizeItemLabels(b.labels)));
          if (pa !== pb) return pa - pb;
          const ua = Number(a.updated_at_ms || 0);
          const ub = Number(b.updated_at_ms || 0);
          if (ua !== ub) return ua - ub;
          return Number(a.number || 0) - Number(b.number || 0);
        });

      const latestByNum = new Map<number, { status: string; ts: number; id: number }>();
      for (const log of dispatchLogs || []) {
        if (!log || log.subscription_id !== sub.id) continue;
        if (String(log.repo || '').trim().toLowerCase() !== repoLower) continue;
        const num = Number(log.number);
        if (!Number.isFinite(num) || num <= 0) continue;
        const ts = Number(log.updated_at || log.created_at || 0);
        const id = Number(log.id || 0);
        const prev = latestByNum.get(num);
        if (!prev || ts > prev.ts || (ts === prev.ts && id > prev.id)) {
          latestByNum.set(num, { status: log.status, ts, id });
        }
      }

      pendingTasks = matched.map((item) => {
        const labels = normalizeItemLabels(item.labels);
        const stage = resolveTaskStage(item, labels);
        const priority = resolveTaskPriority(item, labels);
        const priorityRank = resolveTaskPriorityRank(item, priority);
        const queuedBusy = latestByNum.get(Number(item.number))?.status === 'queued_busy';
        return {
          number: Number(item.number),
          kind: item.kind === 'pr' ? 'pr' : 'issue',
          title: String(item.title || ''),
          htmlUrl: String(item.html_url || ''),
          stage,
          priority,
          priorityRank,
          assignees: Array.isArray(item.assignees) ? item.assignees : [],
          queuedBusy,
          updatedAtMs: Number(item.updated_at_ms || 0),
          dependencyState: item.dependencyState || 'ready',
          blockedByOpen: Array.isArray(item.blockedByOpen) ? item.blockedByOpen : [],
          ...(item.cyclePeers?.length ? { cyclePeers: item.cyclePeers } : {}),
          progress: computeTaskPipelineProgress(item),
        };
      });
    }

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
      isStalled: false,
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
}

export function resolveUnmatchedOpenTasks(
  tasks: TaskItem[],
  agentStates: AgentRoleState[]
): TaskItem[] {
  const coveredNumbers = new Set<number>();
  for (const agent of agentStates || []) {
    for (const t of agent.activeTasks || []) coveredNumbers.add(Number(t.number));
    for (const m of agent.memberStates || []) {
      for (const t of m.activeTasks || []) coveredNumbers.add(Number(t.number));
    }
    for (const t of agent.pendingTasks || []) coveredNumbers.add(Number(t.number));
  }
  return (tasks || []).filter(
    (t) => t.state === 'open' && !coveredNumbers.has(Number(t.number))
  );
}

export interface ResolveSyncSummaryInput {
  repo: string;
  agentStates: AgentRoleState[];
  subscriptions: SubscriptionConfig[];
  syncStates?: Record<string, { repo: string; last_poll_at: number; last_error: string }>;
  sidecar?: SidecarHealth | null;
  channelCursors?: ChannelCursorInfo[];
  channelRuntimeStatus?: Record<string, ChannelRuntimeStatus>;
  syncSummary?: RepoSyncSummary;
}

export function resolveRepoSyncSummary({
  repo,
  agentStates,
  subscriptions,
  syncStates,
  sidecar,
  channelCursors = [],
  channelRuntimeStatus = {},
  syncSummary,
}: ResolveSyncSummaryInput): RepoSyncSummary {
  if (syncSummary) {
    return syncSummary;
  }

  const repoSubs = (subscriptions || []).filter(
    (s) => s && s.repo === repo && s.enabled !== false
  );
  const subIds = new Set(repoSubs.map((s) => s.id));
  const accountIds = new Set(
    repoSubs.map((s) => String(s.humanChannel?.accountId || '').trim()).filter(Boolean)
  );

  let channelLastPollAt = 0;
  for (const c of channelCursors || []) {
    if (c && subIds.has(c.subscription_id)) {
      channelLastPollAt = Math.max(channelLastPollAt, Number(c.last_poll_at || 0));
    }
  }
  for (const [accId, rt] of Object.entries(channelRuntimeStatus || {})) {
    if (!rt) continue;
    const matchAcc = accountIds.has(accId);
    const matchSub = Array.isArray(rt.subscriptionIds) && rt.subscriptionIds.some((id) => subIds.has(id));
    if (matchAcc || matchSub) {
      channelLastPollAt = Math.max(channelLastPollAt, Number(rt.lastEventAt || 0));
    }
  }

  const enabledAgents = (agentStates || []).filter((a) => a.enabled !== false && a.status !== 'disabled');

  return {
    githubLastPollAt: Number(syncStates?.[repo]?.last_poll_at || 0),
    sidecarLastTickAt: Number(sidecar?.lastTickAt || 0),
    sidecarRunning: Boolean(sidecar?.running),
    channelLastPollAt,
    activeAgentCount: enabledAgents.filter((a) => a.status === 'busy').length,
    totalAgentCount: enabledAgents.length,
  };
}

export interface EffectiveGithubAccountInfo {
  accountId: string;
  account: GithubAccountConfig | null;
  login: string;
  host: string;
  scope: 'member' | 'subscription' | 'repo' | 'default';
  missing: boolean;
  auth: GithubAccountAuthEntry | null;
  authFailed: boolean;
  error: string;
}

export function resolveEffectiveGithubAccount({
  repoConfig,
  subscription,
  member,
  githubAccounts = [],
  githubAccountsAuth = {},
  defaultAuth,
}: {
  repoConfig?: RepoConfig | null;
  subscription?: SubscriptionConfig | null;
  member?: PoolMemberConfig | null;
  githubAccounts?: GithubAccountConfig[];
  githubAccountsAuth?: Record<string, GithubAccountAuthEntry>;
  defaultAuth?: { ok: boolean; login: string; error: string } | null;
}): EffectiveGithubAccountInfo {
  const memberId = String(member?.githubAccountId || '').trim();
  const subId = String(subscription?.githubAccountId || '').trim();
  const repoId = String(repoConfig?.githubAccountId || '').trim();
  const scope: EffectiveGithubAccountInfo['scope'] = memberId
    ? 'member'
    : subId
      ? 'subscription'
      : repoId
        ? 'repo'
        : 'default';
  const accountId = memberId || subId || repoId || '';

  if (!accountId) {
    const fallbackAuth = githubAccountsAuth?.default || defaultAuth || null;
    const authFailed = Boolean(
      fallbackAuth &&
        fallbackAuth.ok === false &&
        (String(fallbackAuth.error || '').trim() || Number(fallbackAuth.checkedAt || 0) > 0)
    );
    return {
      accountId: '',
      account: null,
      login: String(fallbackAuth?.login || '').trim(),
      host: 'github.com',
      scope: 'default',
      missing: false,
      auth: fallbackAuth,
      authFailed,
      error: authFailed ? String(fallbackAuth?.error || '系统默认 gh 未登录或已失效') : '',
    };
  }

  const account = (githubAccounts || []).find((a) => a && a.id === accountId) || null;
  const auth = githubAccountsAuth?.[accountId] || null;
  const missing = !account;
  const authFailed = missing || auth?.ok === false;
  const login = String(account?.login || auth?.login || '').trim();
  const host = String(account?.host || 'github.com').trim() || 'github.com';
  const error = missing
    ? `配置的 GitHub 账号 "${accountId}" 不存在或已删除`
    : auth?.ok === false
      ? String(auth.error || `GitHub 账号 @${login || accountId} 鉴权失效`)
      : '';

  return {
    accountId,
    account,
    login,
    host,
    scope,
    missing,
    auth,
    authFailed,
    error,
  };
}

function isJudgeLikeRoleFrontend(sub: SubscriptionConfig): boolean {
  if (!sub || sub.enabled === false) return false;
  if (sub.role === 'judge') return true;
  if (sub.role === 'custom') {
    const all = Array.isArray(sub.rules?.allLabels) ? sub.rules.allLabels : [];
    const any = Array.isArray(sub.rules?.anyLabels) ? sub.rules.anyLabels : [];
    return all.includes('stage:judge') || any.includes('stage:judge');
  }
  return false;
}

function isWorkerLikeRoleFrontend(sub: SubscriptionConfig): boolean {
  if (!sub || sub.enabled === false) return false;
  return sub.role === 'worker' || sub.role === 'sensor';
}

export interface JudgeWorkerOverlapHint {
  isMultiAccountRepo: boolean;
  hasOverlap: boolean;
  overlappingLogins: string[];
  pairs: Array<{ judgeUnit: string; workerUnit: string; login: string }>;
}

export function detectJudgeWorkerSameLoginHint({
  repoConfig,
  subscriptions = [],
  githubAccounts = [],
  githubAccountsAuth = {},
  defaultAuth,
}: {
  repoConfig?: RepoConfig | null;
  subscriptions?: SubscriptionConfig[];
  githubAccounts?: GithubAccountConfig[];
  githubAccountsAuth?: Record<string, GithubAccountAuthEntry>;
  defaultAuth?: { ok: boolean; login: string; error: string } | null;
}): JudgeWorkerOverlapHint {
  const enabledSubs = (subscriptions || []).filter((s) => s && s.enabled !== false);
  const hasExplicitBinding =
    Boolean(String(repoConfig?.githubAccountId || '').trim()) ||
    enabledSubs.some(
      (s) =>
        Boolean(String(s.githubAccountId || '').trim()) ||
        (s.poolMembers || []).some(
          (m) => m && m.enabled !== false && Boolean(String(m.githubAccountId || '').trim())
        )
    );

  const distinctKnownLogins = new Set<string>();
  for (const a of githubAccounts || []) {
    const login = String(a?.login || '').trim().toLowerCase();
    if (login) distinctKnownLogins.add(login);
  }
  if (defaultAuth?.ok && defaultAuth.login) {
    distinctKnownLogins.add(String(defaultAuth.login).trim().toLowerCase());
  }

  const isMultiAccountRepo =
    hasExplicitBinding && ((githubAccounts || []).length >= 2 || distinctKnownLogins.size >= 2);
  if (!isMultiAccountRepo) {
    return {
      isMultiAccountRepo: false,
      hasOverlap: false,
      overlappingLogins: [],
      pairs: [],
    };
  }

  const resolveTargetsForSubs = (subsList: SubscriptionConfig[]) => {
    const out: Array<{ unit: string; login: string }> = [];
    for (const sub of subsList) {
      if (sub.routeMode === 'pool' && (sub.poolMembers || []).length > 0) {
        for (const m of sub.poolMembers || []) {
          if (!m || m.enabled === false) continue;
          const eff = resolveEffectiveGithubAccount({
            repoConfig,
            subscription: sub,
            member: m,
            githubAccounts,
            githubAccountsAuth,
            defaultAuth,
          });
          if (eff.login) {
            out.push({ unit: m.unit || sub.unit, login: eff.login });
          }
        }
      } else {
        const eff = resolveEffectiveGithubAccount({
          repoConfig,
          subscription: sub,
          githubAccounts,
          githubAccountsAuth,
          defaultAuth,
        });
        if (eff.login) {
          out.push({ unit: sub.unit || sub.name, login: eff.login });
        }
      }
    }
    return out;
  };

  const judgeTargets = resolveTargetsForSubs(enabledSubs.filter(isJudgeLikeRoleFrontend));
  const workerTargets = resolveTargetsForSubs(enabledSubs.filter(isWorkerLikeRoleFrontend));

  const pairs: Array<{ judgeUnit: string; workerUnit: string; login: string }> = [];
  const loginSet = new Set<string>();
  const displayLoginByLower = new Map<string, string>();

  for (const j of judgeTargets) {
    for (const w of workerTargets) {
      const jl = j.login.toLowerCase();
      if (jl && jl === w.login.toLowerCase()) {
        pairs.push({ judgeUnit: j.unit, workerUnit: w.unit, login: j.login });
        loginSet.add(jl);
        if (!displayLoginByLower.has(jl)) {
          displayLoginByLower.set(jl, j.login);
        }
      }
    }
  }

  return {
    isMultiAccountRepo: true,
    hasOverlap: pairs.length > 0,
    overlappingLogins: Array.from(loginSet).map((k) => displayLoginByLower.get(k) || k),
    pairs,
  };
}

export function listRepoIdentityMismatches(
  identityMismatches: Record<string, Record<string, IdentityMismatchEntry>> | Record<string, IdentityMismatchEntry> | undefined,
  repo = ''
): IdentityMismatchEntry[] {
  if (!identityMismatches || typeof identityMismatches !== 'object') return [];
  if (repo) {
    const repoBucket = (identityMismatches as Record<string, Record<string, IdentityMismatchEntry>>)[repo];
    if (!repoBucket || typeof repoBucket !== 'object') return [];
    return Object.values(repoBucket).filter((m): m is IdentityMismatchEntry => Boolean(m && m.number));
  }
  return Object.values(identityMismatches as Record<string, IdentityMismatchEntry>).filter(
    (m): m is IdentityMismatchEntry => Boolean(m && m.number)
  );
}

export function filterMismatchesForRole(
  mismatches: IdentityMismatchEntry[],
  sub?: SubscriptionConfig | null,
  member?: PoolMemberConfig | null
): IdentityMismatchEntry[] {
  if (!Array.isArray(mismatches) || mismatches.length === 0 || !sub) return [];
  const targetSubId = String(sub.id || '').trim();
  const targetUnit = String(member?.unit || sub.unit || '').trim().toLowerCase();
  const targetAccountId = String(member?.githubAccountId || sub.githubAccountId || '').trim();
  return mismatches.filter((m) => {
    const mUnit = String(m.unit || '').trim().toLowerCase();
    if (member) {
      if (targetUnit && mUnit && mUnit === targetUnit) return true;
      if (!mUnit && targetAccountId && m.accountId && m.accountId === targetAccountId) return true;
      return false;
    }
    if (targetSubId && m.subscriptionId && m.subscriptionId === targetSubId) return true;
    if (targetUnit && mUnit && mUnit === targetUnit) return true;
    if (!mUnit && targetAccountId && m.accountId && m.accountId === targetAccountId) return true;
    return false;
  });
}

export function filterMismatchesForTask(
  mismatches: IdentityMismatchEntry[],
  taskNumber: number
): IdentityMismatchEntry[] {
  if (!Array.isArray(mismatches) || mismatches.length === 0) return [];
  const num = Number(taskNumber);
  return mismatches.filter((m) => Number(m.number) === num);
}
