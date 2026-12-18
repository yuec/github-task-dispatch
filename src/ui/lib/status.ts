import type {
  AppState,
  BindingWaitState,
  BindWindowTarget,
  ChannelAccountConfig,
  ChannelCursorInfo,
  ChannelRuntimeStatus,
  PoolMemberConfig,
  SubscriptionConfig,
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
  queued_busy: { label: '排队中', variant: 'warning' },
  pending_pane: { label: '待侧栏认领', variant: 'info' },
  claimed: { label: '处理中', variant: 'info' },
  notified: { label: '已通知', variant: 'secondary' },
  cooldown: { label: '冷却中', variant: 'secondary' },
  skipped: { label: '已跳过', variant: 'secondary' },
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
