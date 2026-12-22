import type {
  ChannelAccountConfig,
  ChannelRuntimeStatus,
  ChannelTarget,
  HumanChannelConfig,
  SlackAppFactorySummary,
  SlackOAuthStatus,
  SlackScopeGap,
  SubscriptionConfig,
} from '@/types';
import { getControlChannelHealth } from '@/lib/status';
import { splitCsv } from '@/lib/utils';
import { GLOBAL_CONFIG_LIMITS } from '../../../shared/global-config-rules.mjs';
import type {
  AccountBindingEntry,
  SlackDialogFocus,
  SlackErrorArea,
  SlackSettingsRow,
  SlackTopIssue,
  UpgradeAppMissing,
  UpgradeFactoryReauth,
  UpgradeManualApp,
} from './types';

const RESERVED_BOT_NAMES = new Set(['slack', 'slackbot', 'channel', 'here', 'everyone']);

export const DEFAULT_OAUTH_REDIRECT_URI =
  'https://yuec.github.io/github-task-dispatch/oauth-callback.html';

export const EMPTY_ERRORS: Record<SlackErrorArea, string> = {
  bot: '',
  channel: '',
  issue: '',
  advanced: '',
  factory: '',
  general: '',
};

export function clampChannelPollInterval(val: string | number, fallback = GLOBAL_CONFIG_LIMITS.channelPollIntervalSec.default): number {
  const { min, max } = GLOBAL_CONFIG_LIMITS.channelPollIntervalSec;
  const n = Number(val);
  if (!Number.isFinite(n)) return Math.max(min, Math.min(max, Math.round(fallback)));
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function previewControlChannelName(repo = ''): string {
  const raw = String(repo || '').trim();
  const shortPart = raw.includes('/') ? raw.split('/').pop() : raw;
  let slug = String(shortPart || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  if (!slug) slug = 'repo';
  const prefixed = slug.startsWith('ctrl-') && slug.length > 5 ? slug : `ctrl-${slug}`;
  return prefixed.slice(0, 80).replace(/[-_]+$/g, '') || 'ctrl-repo';
}

export function validateBotNameLocal(raw: string): string {
  const trimmed = raw.trim().replace(/^@+/, '');
  if (!trimmed) return '请输入 Bot 英文名称（如 Control、DevLead）';
  if (trimmed.length < 2 || trimmed.length > 35) return '长度需在 2 到 35 个字符之间';
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]*[A-Za-z0-9]$/.test(trimmed)) {
    return '仅支持英文字母、数字、空格、-、_ 和 .，且首尾为字母或数字';
  }
  if (!/[A-Za-z]/.test(trimmed)) return '至少包含 1 个英文字母';
  const handle = trimmed.toLowerCase().replace(/[^a-z0-9._-]/g, '');
  const compact = trimmed.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (RESERVED_BOT_NAMES.has(handle) || RESERVED_BOT_NAMES.has(compact)) {
    return `「${trimmed}」为 Slack 保留名称，请更换`;
  }
  return '';
}

export function matchesOAuthSubscription(
  status: SlackOAuthStatus | null | undefined,
  subId: string
): SlackOAuthStatus | null {
  if (!status) return null;
  const oauthSubId = String(
    (status as { subscriptionId?: string } | null | undefined)?.subscriptionId || ''
  ).trim();
  if (!oauthSubId || oauthSubId === subId) return status;
  return null;
}

export function resolveActiveFeedbackArea(
  view: 'setup' | 'manage' | 'permissions',
  setupStep: 0 | 1,
  editing: SlackSettingsRow | null
): SlackErrorArea {
  if (view === 'setup') {
    return setupStep === 1 ? 'channel' : 'bot';
  }
  if (editing === 'bot') return 'bot';
  if (editing === 'channel') return 'channel';
  return 'issue';
}

export function resolveManualAccountErrorArea(
  view: 'setup' | 'manage' | 'permissions',
  setupStep: 0 | 1,
  editing: SlackSettingsRow | null,
  hasUpgradeManualApp: boolean,
  overrideArea?: SlackErrorArea
): SlackErrorArea {
  if (overrideArea) return overrideArea;
  if (view === 'setup') return setupStep === 1 ? 'channel' : 'bot';
  if (editing === 'bot') return 'bot';
  if (editing === 'channel') return 'channel';
  if (hasUpgradeManualApp || view === 'permissions') return 'issue';
  return 'bot';
}

export function resolveInitialSlackView(
  initialFocus: SlackDialogFocus,
  nextAcctId: string,
  isConfigured: boolean
): 'setup' | 'manage' | 'permissions' {
  if (initialFocus === 'permissions' && nextAcctId) return 'permissions';
  return isConfigured ? 'manage' : 'setup';
}

export function resolveInitialEditingRow(
  isConfigured: boolean,
  initialFocus: SlackDialogFocus
): SlackSettingsRow | null {
  if (!isConfigured) return null;
  if (initialFocus === 'bot') return 'bot';
  if (initialFocus === 'channel') return 'channel';
  if (initialFocus === 'advanced') return 'advanced';
  return null;
}

export function buildAccountBindingsMap(
  allSubscriptions: SubscriptionConfig[],
  subscription: SubscriptionConfig | null
): Record<string, AccountBindingEntry[]> {
  const map: Record<string, AccountBindingEntry[]> = {};
  const sourceSubs =
    allSubscriptions.length > 0 ? allSubscriptions : subscription ? [subscription] : [];
  for (const s of sourceSubs) {
    const ch = s?.humanChannel;
    if (!s || !ch?.enabled || !ch.accountId) continue;
    const list = map[ch.accountId] || [];
    list.push({
      repo: s.repo,
      subscriptionId: s.id,
      name: s.name,
      channelId: String(ch.channelId || '').trim(),
      channelName: String(ch.channelName || '').trim(),
    });
    map[ch.accountId] = list;
  }
  return map;
}

export interface BuildHumanChannelPayloadInput {
  initialChannel?: HumanChannelConfig | null;
  accountId: string;
  stagedAccountId: string;
  channelId: string;
  channelName: string;
  manualChannelInput: string;
  showManualChannel: boolean;
  triggerMode: 'mention' | 'keyword' | 'all';
  keywordsCsv: string;
  notifyOnEscalation: boolean;
  targets: ChannelTarget[];
  forceDisable?: boolean;
  overrides?: Partial<{
    accountId: string;
    channelId: string;
    channelName: string;
    triggerMode: 'mention' | 'keyword' | 'all';
    triggerKeywords: string[];
    notifyOnEscalation: boolean;
  }>;
}

export function buildHumanChannelPayload(input: BuildHumanChannelPayloadInput): HumanChannelConfig {
  const { initialChannel, overrides, forceDisable = false } = input;
  const effAcct =
    overrides?.accountId !== undefined
      ? overrides.accountId
      : overrides?.channelId !== undefined
        ? input.accountId
        : input.stagedAccountId
          ? initialChannel?.accountId || input.accountId
          : input.accountId;
  const currentEffectiveChId = input.showManualChannel
    ? input.manualChannelInput.trim()
    : input.channelId.trim() || input.manualChannelInput.trim();
  const effChId = overrides?.channelId !== undefined ? overrides.channelId : currentEffectiveChId;
  const matched = input.targets.find((t) => t.id === effChId);
  const effName =
    overrides?.channelName !== undefined
      ? overrides.channelName
      : matched?.name || (effChId === initialChannel?.channelId ? input.channelName : '');
  const effTrigger =
    overrides?.triggerMode !== undefined ? overrides.triggerMode : input.triggerMode;
  const effKeywords =
    overrides?.triggerKeywords !== undefined
      ? overrides.triggerKeywords
      : effTrigger === 'keyword'
        ? splitCsv(input.keywordsCsv)
        : [];
  const effEsc =
    overrides?.notifyOnEscalation !== undefined
      ? overrides.notifyOnEscalation
      : input.notifyOnEscalation;
  const active = !forceDisable && Boolean(effAcct) && Boolean(effChId);

  return {
    enabled: active,
    provider: active ? 'slack' : '',
    accountId: active ? effAcct : '',
    channelId: active ? effChId : '',
    channelName: active ? effName : '',
    triggerMode: effTrigger,
    triggerKeywords: effKeywords,
    notifyOnEscalation: effEsc,
    maxAutomatedHops: initialChannel?.maxAutomatedHops || 8,
  };
}

export function resolveEffectiveScopeGap(
  selectedAccountGap: SlackScopeGap | null,
  createTargetScopeMissing: string,
  joinTargetScopeMissing: string
): SlackScopeGap | null {
  const missingExtraScopes = Array.from(
    new Set([createTargetScopeMissing, joinTargetScopeMissing].filter((s): s is string => Boolean(s)))
  );
  const extraScopeUses: string[] = [];
  if (createTargetScopeMissing) extraScopeUses.push('创建或管理专属私有频道');
  if (joinTargetScopeMissing) extraScopeUses.push('自动加入公开频道');
  return (
    selectedAccountGap ||
    (missingExtraScopes.length > 0
      ? {
          missing: missingExtraScopes,
          uses: extraScopeUses,
        }
      : null)
  );
}

export function computeTopIssue(params: {
  liveHealth: ReturnType<typeof getControlChannelHealth> | null;
  showManualChannel: boolean;
  selectedTargetObj: ChannelTarget | null;
  effectiveScopeGap: SlackScopeGap | null;
  oauthWaiting: boolean;
  oauthExistingAccountRecordId?: string;
  editing: SlackSettingsRow | null;
  view: 'setup' | 'manage' | 'permissions';
  upgradeFactoryReauth: UpgradeFactoryReauth | null;
  upgradeAppMissing: UpgradeAppMissing | null;
  upgradeManualApp: UpgradeManualApp | null;
  appFactory: SlackAppFactorySummary | null;
}): SlackTopIssue | null {
  if (params.liveHealth?.healthState === 'error') {
    return { kind: 'connection', text: params.liveHealth.errorText || '连接异常' };
  }
  if (!params.showManualChannel && params.selectedTargetObj && !params.selectedTargetObj.isMember) {
    return { kind: 'not_member', target: params.selectedTargetObj };
  }
  const isScopeOauthWaiting =
    params.oauthWaiting &&
    Boolean(params.oauthExistingAccountRecordId) &&
    params.editing !== 'bot' &&
    (params.view === 'manage' || params.view === 'permissions');
  if (
    params.effectiveScopeGap ||
    isScopeOauthWaiting ||
    params.upgradeFactoryReauth ||
    params.upgradeAppMissing ||
    params.upgradeManualApp
  ) {
    return { kind: 'scope', gap: params.effectiveScopeGap };
  }
  if (params.appFactory?.authError) {
    return {
      kind: 'factory_reauth',
      text:
        params.appFactory.authError.message ||
        'Slack 配置令牌（Refresh Token）已失效，请前往高级设置更新。',
    };
  }
  return null;
}

export function resolveSlackAccountTransportMode(
  acct: ChannelAccountConfig | null | undefined
): 'polling' | 'socket' {
  return acct?.transportMode === 'socket' ? 'socket' : 'polling';
}

export function formatTargetDisplay(
  targets: ChannelTarget[],
  payload: HumanChannelConfig
): string {
  const matchedTarget = targets.find((t) => t.id === payload.channelId);
  if (matchedTarget?.kind === 'im') {
    return `私聊 @${payload.channelName || payload.channelId}`;
  }
  return payload.channelName ? `#${payload.channelName}` : payload.channelId;
}

export type { ChannelRuntimeStatus };
