import * as React from 'react';
import type {
  ChannelAccountConfig,
  ChannelTarget,
  HumanChannelConfig,
  SlackOAuthStatus,
  SlackScopeGap,
} from '@/types';
import { getControlChannelHealth } from '@/lib/status';
import { copyTextToClipboard, splitCsv } from '@/lib/utils';
import type {
  AccountBindingEntry,
  CreatedManualApp,
  FallbackFromChannelState,
  NameTakenState,
  SlackChannelDialogProps,
  SlackDialogFocus,
  SlackErrorArea,
  SlackSettingsRow,
  SlackTopIssue,
  UpgradeAppMissing,
  UpgradeFactoryReauth,
  UpgradeManualApp,
  WorkspaceUserOption,
} from './types';

function matchesOAuthSubscription(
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

const RESERVED_BOT_NAMES = new Set(['slack', 'slackbot', 'channel', 'here', 'everyone']);
export const DEFAULT_OAUTH_REDIRECT_URI =
  'https://yuec.github.io/github-task-dispatch/oauth-callback.html';

export function clampChannelPollInterval(val: string | number, fallback = 3): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return Math.max(3, Math.min(300, Math.round(fallback)));
  return Math.max(3, Math.min(300, Math.round(n)));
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

const EMPTY_ERRORS: Record<SlackErrorArea, string> = {
  bot: '',
  channel: '',
  issue: '',
  advanced: '',
  factory: '',
  general: '',
};

export function useSlackChannelController({
  subscription,
  allSubscriptions = [],
  providers,
  accounts,
  accountAvatars = {},
  appFactory: factoryCatalog = null,
  channelScopeGaps = {},
  initialOAuthStatus = null,
  channelCursors = [],
  channelRuntimeStatus = {},
  channelPollIntervalSec = 3,
  focus = '',
  callUiTool,
  onStateUpdated,
  onOpenExternalUrl,
  onClose,
  onSaved,
}: SlackChannelDialogProps) {
  const [view, setView] = React.useState<'setup' | 'manage' | 'permissions'>('setup');
  const [setupStep, setSetupStep] = React.useState<0 | 1>(0);
  const [editing, setEditing] = React.useState<SlackSettingsRow | null>(null);
  const [botMode, setBotMode] = React.useState<'auto' | 'manual'>('auto');
  const [triggerTouched, setTriggerTouched] = React.useState<boolean>(false);

  const [accountId, setAccountId] = React.useState<string>('');
  const [accountLabel, setAccountLabel] = React.useState<string>('');
  const [credValues, setCredValues] = React.useState<Record<string, string>>({});
  const [verifying, setVerifying] = React.useState<boolean>(false);

  // App Factory state
  const [workspaceChoice, setWorkspaceChoice] = React.useState('');
  const [factoryTokenInput, setFactoryTokenInput] = React.useState<string>('');
  const [editingFactoryToken, setEditingFactoryToken] = React.useState<boolean>(false);
  const [savingFactory, setSavingFactory] = React.useState<boolean>(false);
  const [factoryUriInput, setFactoryUriInput] = React.useState<string>('');
  const [botNameInput, setBotNameInput] = React.useState<string>('Control');
  const [creatingApp, setCreatingApp] = React.useState<boolean>(false);
  const [createdManualApp, setCreatedManualApp] = React.useState<CreatedManualApp | null>(null);
  const [createdBotTokenInput, setCreatedBotTokenInput] = React.useState<string>('');
  const [oauthStatus, setOauthStatus] = React.useState<SlackOAuthStatus | null>(null);
  const [duplicateBotAccount, setDuplicateBotAccount] =
    React.useState<ChannelAccountConfig | null>(null);
  const [upgradingScopes, setUpgradingScopes] = React.useState<boolean>(false);
  const [upgradeManualApp, setUpgradeManualApp] = React.useState<UpgradeManualApp | null>(null);
  const [upgradeFactoryReauth, setUpgradeFactoryReauth] =
    React.useState<UpgradeFactoryReauth | null>(null);
  const [upgradeAppMissing, setUpgradeAppMissing] = React.useState<UpgradeAppMissing | null>(null);
  const [inlineRefreshTokenInput, setInlineRefreshTokenInput] = React.useState<string>('');
  const [inlineRefreshTokenError, setInlineRefreshTokenError] = React.useState<string>('');
  const [upgradeBotTokenInput, setUpgradeBotTokenInput] = React.useState<string>('');
  const [upgradeAppTokenInput, setUpgradeAppTokenInput] = React.useState<string>('');
  const [joiningChannel, setJoiningChannel] = React.useState<boolean>(false);
  const [copiedInvite, setCopiedInvite] = React.useState<boolean>(false);

  // Advanced transport & polling state
  const [transportMode, setTransportMode] = React.useState<'polling' | 'socket'>('polling');
  const [appToken, setAppToken] = React.useState<string>('');
  const [pollIntervalSecInput, setPollIntervalSecInput] = React.useState<string>(
    String(clampChannelPollInterval(channelPollIntervalSec, 3))
  );

  // Target channel & rules state
  const [targets, setTargets] = React.useState<ChannelTarget[]>([]);
  const [targetsLoadedForAccount, setTargetsLoadedForAccount] = React.useState<string>('');
  const [loadingTargets, setLoadingTargets] = React.useState<boolean>(false);
  const [stagedAccountId, setStagedAccountId] = React.useState<string>('');
  const [channelId, setChannelId] = React.useState<string>('');
  const [channelName, setChannelName] = React.useState<string>('');
  const [manualChannelInput, setManualChannelInput] = React.useState<string>('');
  const [showManualChannel, setShowManualChannel] = React.useState<boolean>(false);
  const [manualChannelConfirmed, setManualChannelConfirmed] = React.useState<boolean>(false);
  const [creatingPrivateChannel, setCreatingPrivateChannel] = React.useState<boolean>(false);
  const [nameTakenState, setNameTakenState] = React.useState<NameTakenState | null>(null);
  const [fallbackFromChannel, setFallbackFromChannel] =
    React.useState<FallbackFromChannelState | null>(null);
  const [needsInviteSelection, setNeedsInviteSelection] = React.useState<boolean>(false);
  const [pendingInviteChannelName, setPendingInviteChannelName] = React.useState<string>('');
  const [pendingInviteIsDefault, setPendingInviteIsDefault] = React.useState<boolean>(false);
  const [workspaceUsers, setWorkspaceUsers] = React.useState<WorkspaceUserOption[]>([]);
  const [selectedInviteUserIds, setSelectedInviteUserIds] = React.useState<string[]>([]);
  const [manualInviteUserIdsInput, setManualInviteUserIdsInput] = React.useState<string>('');

  const [triggerMode, setTriggerMode] = React.useState<'mention' | 'keyword' | 'all'>('mention');
  const [keywordsCsv, setKeywordsCsv] = React.useState<string>('');
  const [notifyOnEscalation, setNotifyOnEscalation] = React.useState<boolean>(true);

  const [saving, setSaving] = React.useState<boolean>(false);
  const [testing, setTesting] = React.useState<boolean>(false);
  const [errors, setErrors] = React.useState<Record<SlackErrorArea, string>>(EMPTY_ERRORS);
  const [notice, setNotice] = React.useState<{ area: SlackErrorArea; text: string } | null>(null);

  const setError = React.useCallback((area: SlackErrorArea, msg: string) => {
    setErrors((prev) => (prev[area] === msg ? prev : { ...prev, [area]: msg }));
  }, []);

  const showNotice = React.useCallback((area: SlackErrorArea, text: string) => {
    setErrors((prev) => (prev[area] ? { ...prev, [area]: '' } : prev));
    setNotice(text ? { area, text } : null);
  }, []);

  React.useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  const subscriptionId = subscription?.id || '';
  const subscriptionRef = React.useRef(subscription);
  subscriptionRef.current = subscription;
  const latestAccountsRef = React.useRef(accounts);
  latestAccountsRef.current = accounts;
  const latestPollSecRef = React.useRef(channelPollIntervalSec);
  latestPollSecRef.current = channelPollIntervalSec;
  // Selecting an existing bot is independent of creating a new one. In
  // particular, an auto-highlighted first bot must not choose a workspace.
  const factoryWorkspaces = factoryCatalog?.workspaces || [];
  const creatingBot = (view === 'setup' && setupStep === 0) || (view === 'manage' && editing === 'bot');
  const accountForScope = creatingBot ? subscription?.humanChannel?.accountId : accountId;
  const boundTeam = accounts.find(a => a.id === accountForScope)?.workspaceId?.trim().toUpperCase() || '';
  const soleTeam = factoryWorkspaces.length === 1 ? factoryWorkspaces[0].teamId : '';
  const workspaceValue = (creatingBot && workspaceChoice) || boundTeam || soleTeam;
  const workspaceRequired = factoryWorkspaces.length > 1 && !workspaceValue;
  const appFactory = factoryWorkspaces.length || workspaceValue === 'new'
    ? factoryWorkspaces.find(w => w.teamId === workspaceValue) || null
    : factoryCatalog;
  const factoryTeamId = appFactory?.teamId || boundTeam;
  const accountScope = {
    ...(accountId ? { accountId } : {}),
    ...(boundTeam ? { teamId: boundTeam } : {}),
  };
  const chooseWorkspace = (value: string) => {
    setWorkspaceChoice(value);
    setFactoryTokenInput('');
    setEditingFactoryToken(false);
    setInlineRefreshTokenInput('');
    setInlineRefreshTokenError('');
    setDuplicateBotAccount(null);
    setError('bot', '');
    setNotice(null);
  };
  React.useEffect(() => {
    setWorkspaceChoice('');
  }, [subscriptionId, accountForScope]);
  React.useEffect(() => {
    setFactoryTokenInput('');
    setEditingFactoryToken(false);
    setInlineRefreshTokenInput('');
    setInlineRefreshTokenError('');
  }, [subscriptionId, accountForScope, workspaceValue]);
  const latestAppFactoryRef = React.useRef(factoryCatalog);
  latestAppFactoryRef.current = factoryCatalog;
  const latestOAuthRef = React.useRef(initialOAuthStatus);
  latestOAuthRef.current = initialOAuthStatus;
  const latestFocusRef = React.useRef<SlackDialogFocus>(focus);
  latestFocusRef.current = focus;

  const viewRef = React.useRef(view);
  viewRef.current = view;
  const editingRef = React.useRef(editing);
  editingRef.current = editing;
  const setupStepRef = React.useRef(setupStep);
  setupStepRef.current = setupStep;
  const accountIdRef = React.useRef(accountId);
  accountIdRef.current = accountId;
  const stagedAccountIdRef = React.useRef(stagedAccountId);
  stagedAccountIdRef.current = stagedAccountId;
  const channelIdRef = React.useRef(channelId);
  channelIdRef.current = channelId;
  const channelNameRef = React.useRef(channelName);
  channelNameRef.current = channelName;
  const manualChannelInputRef = React.useRef(manualChannelInput);
  manualChannelInputRef.current = manualChannelInput;
  const showManualChannelRef = React.useRef(showManualChannel);
  showManualChannelRef.current = showManualChannel;
  const triggerModeRef = React.useRef(triggerMode);
  triggerModeRef.current = triggerMode;
  const keywordsCsvRef = React.useRef(keywordsCsv);
  keywordsCsvRef.current = keywordsCsv;
  const notifyOnEscalationRef = React.useRef(notifyOnEscalation);
  notifyOnEscalationRef.current = notifyOnEscalation;
  const targetsRef = React.useRef(targets);
  targetsRef.current = targets;
  const targetsLoadedForAccountRef = React.useRef(targetsLoadedForAccount);
  targetsLoadedForAccountRef.current = targetsLoadedForAccount;
  const targetsInFlightRef = React.useRef<{ acctId: string; promise: Promise<ChannelTarget[]> } | null>(null);
  const targetsGenRef = React.useRef<number>(0);
  const applyQueueRef = React.useRef<Promise<any>>(Promise.resolve());
  const pendingApplyCountRef = React.useRef(0);
  const pendingDowngradeNoticeRef = React.useRef<string>('');

  React.useEffect(() => {
    const sub = subscriptionRef.current;
    if (!subscriptionId || !sub) {
      setView('setup');
      setSetupStep(0);
      setEditing(null);
      setBotMode('auto');
      setTriggerTouched(false);
      setOauthStatus(null);
      setCreatedManualApp(null);
      setUpgradeManualApp(null);
      setUpgradeFactoryReauth(null);
      setUpgradeAppMissing(null);
      setInlineRefreshTokenInput('');
      setInlineRefreshTokenError('');
      setUpgradeBotTokenInput('');
      setUpgradeAppTokenInput('');
      setDuplicateBotAccount(null);
      setStagedAccountId('');
      stagedAccountIdRef.current = '';
      setTargets([]);
      targetsRef.current = [];
      setTargetsLoadedForAccount('');
      targetsLoadedForAccountRef.current = '';
      setManualChannelConfirmed(false);
      setNameTakenState(null);
      setFallbackFromChannel(null);
      setNeedsInviteSelection(false);
      setPendingInviteChannelName('');
      setPendingInviteIsDefault(false);
      setWorkspaceUsers([]);
      setSelectedInviteUserIds([]);
      setManualInviteUserIdsInput('');
      setCreateTargetScopeMissing('');
      setJoinTargetScopeMissing('');
      pendingDowngradeNoticeRef.current = '';
      setErrors(EMPTY_ERRORS);
      setNotice(null);
      return;
    }

    const ch = sub.humanChannel;
    const nextAcctId = ch?.accountId || '';
    const nextChId = ch?.channelId || '';
    const isConfigured = Boolean(ch?.enabled && nextAcctId && nextChId);
    const curAccounts = latestAccountsRef.current;
    const initialAcct =
      curAccounts.find((a) => a.id === nextAcctId) ||
      curAccounts.find((a) => a.provider === 'slack') ||
      null;
    const initialMode = initialAcct?.transportMode === 'socket' ? 'socket' : 'polling';
    const initialFocus = latestFocusRef.current;

    setView(
      initialFocus === 'permissions' && nextAcctId
        ? 'permissions'
        : isConfigured
          ? 'manage'
          : 'setup'
    );
    setSetupStep(initialFocus === 'channel' && nextAcctId ? 1 : 0);
    setEditing(
      isConfigured
        ? initialFocus === 'bot'
          ? 'bot'
          : initialFocus === 'channel'
            ? 'channel'
            : initialFocus === 'advanced'
              ? 'advanced'
              : null
        : null
    );
    setBotMode('auto');
    setTriggerTouched(false);

    setAccountId(nextAcctId);
    accountIdRef.current = nextAcctId;
    setStagedAccountId('');
    stagedAccountIdRef.current = '';
    setChannelId(nextChId);
    channelIdRef.current = nextChId;
    const nextChName = ch?.channelName || '';
    setChannelName(nextChName);
    channelNameRef.current = nextChName;
    setManualChannelInput(nextChId);
    manualChannelInputRef.current = nextChId;
    const nextTrig = ch?.triggerMode || 'mention';
    setTriggerMode(nextTrig);
    triggerModeRef.current = nextTrig;
    const nextKw = (ch?.triggerKeywords || []).join(', ');
    setKeywordsCsv(nextKw);
    keywordsCsvRef.current = nextKw;
    const nextEsc = ch?.notifyOnEscalation !== false;
    setNotifyOnEscalation(nextEsc);
    notifyOnEscalationRef.current = nextEsc;
    setCredValues({});
    setAccountLabel('');
    setTransportMode(initialMode);
    setAppToken('');
    setPollIntervalSecInput(String(clampChannelPollInterval(latestPollSecRef.current, 3)));
    setFactoryTokenInput('');
    setEditingFactoryToken(false);
    setFactoryUriInput(latestAppFactoryRef.current?.oauthRedirectUri || '');
    setBotNameInput('Control');
    setCreatedManualApp(null);
    setCreatedBotTokenInput('');
    setOauthStatus(matchesOAuthSubscription(latestOAuthRef.current, subscriptionId));
    setDuplicateBotAccount(null);
    setUpgradeManualApp(null);
    setUpgradeFactoryReauth(null);
    setUpgradeAppMissing(null);
    setInlineRefreshTokenInput('');
    setInlineRefreshTokenError('');
    setUpgradeBotTokenInput('');
    setUpgradeAppTokenInput('');
    setJoiningChannel(false);
    setCopiedInvite(false);
    setShowManualChannel(false);
    showManualChannelRef.current = false;
    setManualChannelConfirmed(false);
    setCreatingPrivateChannel(false);
    setNameTakenState(null);
    setFallbackFromChannel(null);
    setNeedsInviteSelection(false);
    setPendingInviteChannelName('');
    setPendingInviteIsDefault(false);
    setWorkspaceUsers([]);
    setSelectedInviteUserIds([]);
    setManualInviteUserIdsInput('');
    setCreateTargetScopeMissing('');
    setJoinTargetScopeMissing('');
    pendingDowngradeNoticeRef.current = '';
    setErrors(EMPTY_ERRORS);
    setNotice(null);
  }, [subscriptionId]);

  const [createTargetScopeMissing, setCreateTargetScopeMissing] = React.useState<string>('');
  const [joinTargetScopeMissing, setJoinTargetScopeMissing] = React.useState<string>('');

  const providerMeta = React.useMemo(
    () => providers.find((p) => p.id === 'slack') || providers[0] || null,
    [providers]
  );

  const providerAccounts = React.useMemo(
    () => accounts.filter((a) => a.provider === 'slack'),
    [accounts]
  );

  const selectedAccount = React.useMemo(
    () => providerAccounts.find((a) => a.id === accountId) || null,
    [providerAccounts, accountId]
  );

  const accountBindingsMap = React.useMemo(() => {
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
  }, [allSubscriptions, subscription]);

  const selectedAccountBindings = React.useMemo(
    () => (accountId ? accountBindingsMap[accountId] || [] : []),
    [accountBindingsMap, accountId]
  );

  const selectedAccountOtherRepos = React.useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const b of selectedAccountBindings) {
      if (b.subscriptionId === subscriptionId || !b.repo || seen.has(b.repo)) continue;
      seen.add(b.repo);
      out.push(b.repo);
    }
    return out;
  }, [selectedAccountBindings, subscriptionId]);

  React.useEffect(() => {
    if (!accountId && providerAccounts.length > 0) {
      const firstAcct = providerAccounts[0];
      const nextMode = firstAcct.transportMode === 'socket' ? 'socket' : 'polling';
      setAccountId(firstAcct.id);
      accountIdRef.current = firstAcct.id;
      setTransportMode(nextMode);
      setAppToken('');
    }
  }, [providerAccounts, accountId]);

  const loadTargets = React.useCallback(
    async (acctId: string, opts?: { force?: boolean }): Promise<ChannelTarget[]> => {
      if (!acctId) {
        targetsGenRef.current += 1;
        setTargets([]);
        targetsRef.current = [];
        setTargetsLoadedForAccount('');
        targetsLoadedForAccountRef.current = '';
        return [];
      }
      if (!opts?.force && targetsInFlightRef.current?.acctId === acctId) {
        return targetsInFlightRef.current.promise;
      }
      const reqGen = ++targetsGenRef.current;
      setLoadingTargets(true);
      setTargetsLoadedForAccount('');
      targetsLoadedForAccountRef.current = '';
      const promise = (async () => {
        try {
          const res = await callUiTool('ui_channel_list_targets', {
            accountId: acctId,
            ...(subscriptionRef.current?.id ? { subscriptionId: subscriptionRef.current.id } : {}),
          });
          if (res?.state) onStateUpdated(res.state);
          const list: ChannelTarget[] = Array.isArray(res?.channels) ? res.channels : [];
          if (reqGen === targetsGenRef.current && accountIdRef.current === acctId) {
            setTargets(list);
            targetsRef.current = list;
            setTargetsLoadedForAccount(acctId);
            targetsLoadedForAccountRef.current = acctId;
          }
          return list;
        } catch (err: any) {
          if (reqGen === targetsGenRef.current && accountIdRef.current === acctId) {
            setTargets([]);
            targetsRef.current = [];
            setTargetsLoadedForAccount('');
            targetsLoadedForAccountRef.current = '';
            setError('channel', err?.message || '读取频道列表失败，可先检查 Bot 权限或手动填写频道 ID');
          }
          return [];
        } finally {
          if (reqGen === targetsGenRef.current) {
            targetsInFlightRef.current = null;
            setLoadingTargets(false);
          }
        }
      })();
      targetsInFlightRef.current = { acctId, promise };
      return promise;
    },
    [callUiTool, onStateUpdated, setError]
  );

  React.useEffect(() => {
    if (accountId) {
      void loadTargets(accountId);
    } else {
      setTargets([]);
      targetsRef.current = [];
      setTargetsLoadedForAccount('');
      targetsLoadedForAccountRef.current = '';
    }
  }, [accountId, loadTargets]);

  const openExternalUrl = React.useCallback(
    (url: string) => {
      if (!url) return;
      if (onOpenExternalUrl) {
        void onOpenExternalUrl(url);
      } else {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    },
    [onOpenExternalUrl]
  );

  const openHref = (e: React.MouseEvent<HTMLAnchorElement>, url: string) => {
    if (!url) return;
    e.preventDefault();
    openExternalUrl(url);
  };

  const effectiveChannelId = showManualChannel
    ? manualChannelInput.trim()
    : channelId.trim() || manualChannelInput.trim();

  const buildPayload = (
    forceDisable = false,
    overrides?: Partial<{
      accountId: string;
      channelId: string;
      channelName: string;
      triggerMode: 'mention' | 'keyword' | 'all';
      triggerKeywords: string[];
      notifyOnEscalation: boolean;
    }>
  ): HumanChannelConfig => {
    const initialChannel = subscriptionRef.current?.humanChannel;
    const effAcct =
      overrides?.accountId !== undefined
        ? overrides.accountId
        : overrides?.channelId !== undefined
          ? accountIdRef.current
          : stagedAccountIdRef.current
            ? initialChannel?.accountId || accountIdRef.current
            : accountIdRef.current;
    const currentEffectiveChId = showManualChannelRef.current
      ? manualChannelInputRef.current.trim()
      : channelIdRef.current.trim() || manualChannelInputRef.current.trim();
    const effChId = overrides?.channelId !== undefined ? overrides.channelId : currentEffectiveChId;
    const matched = targetsRef.current.find((t) => t.id === effChId);
    const effName =
      overrides?.channelName !== undefined
        ? overrides.channelName
        : matched?.name || (effChId === initialChannel?.channelId ? channelNameRef.current : '');
    const effTrigger =
      overrides?.triggerMode !== undefined ? overrides.triggerMode : triggerModeRef.current;
    const effKeywords =
      overrides?.triggerKeywords !== undefined
        ? overrides.triggerKeywords
        : effTrigger === 'keyword'
          ? splitCsv(keywordsCsvRef.current)
          : [];
    const effEsc =
      overrides?.notifyOnEscalation !== undefined
        ? overrides.notifyOnEscalation
        : notifyOnEscalationRef.current;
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
  };

  const persistConfiguration = async (
    forceDisable = false,
    overrides?: Partial<{
      accountId: string;
      channelId: string;
      channelName: string;
      triggerMode: 'mention' | 'keyword' | 'all';
      triggerKeywords: string[];
      notifyOnEscalation: boolean;
    }>
  ) => {
    const sub = subscriptionRef.current;
    if (!sub) return null;
    const payload = buildPayload(forceDisable, overrides);
    const res = await callUiTool('ui_channel_configure_control', {
      subscriptionId: sub.id,
      humanChannel: payload,
    });
    if (res?.state) onStateUpdated(res.state);
    return payload;
  };

  const applyConfig = (
    overrides: Partial<{
      accountId: string;
      channelId: string;
      channelName: string;
      triggerMode: 'mention' | 'keyword' | 'all';
      triggerKeywords: string[];
      notifyOnEscalation: boolean;
    }>
  ): Promise<boolean> => {
    pendingApplyCountRef.current += 1;
    setSaving(true);
    setError('general', '');

    const task = applyQueueRef.current.then(async (): Promise<boolean> => {
      const snapshot = {
        accountId: accountIdRef.current,
        stagedAccountId: stagedAccountIdRef.current,
        channelId: channelIdRef.current,
        channelName: channelNameRef.current,
        manualChannelInput: manualChannelInputRef.current,
        triggerMode: triggerModeRef.current,
        keywordsCsv: keywordsCsvRef.current,
        notifyOnEscalation: notifyOnEscalationRef.current,
      };

      if (overrides.accountId !== undefined) {
        setAccountId(overrides.accountId);
        accountIdRef.current = overrides.accountId;
      }
      if (overrides.channelId !== undefined) {
        setChannelId(overrides.channelId);
        channelIdRef.current = overrides.channelId;
        setManualChannelInput(overrides.channelId);
        manualChannelInputRef.current = overrides.channelId;
      }
      if (overrides.channelName !== undefined) {
        setChannelName(overrides.channelName);
        channelNameRef.current = overrides.channelName;
      }
      if (overrides.triggerMode !== undefined) {
        setTriggerMode(overrides.triggerMode);
        triggerModeRef.current = overrides.triggerMode;
      }
      if (overrides.triggerKeywords !== undefined) {
        const joined = overrides.triggerKeywords.join(', ');
        setKeywordsCsv(joined);
        keywordsCsvRef.current = joined;
      }
      if (overrides.notifyOnEscalation !== undefined) {
        setNotifyOnEscalation(overrides.notifyOnEscalation);
        notifyOnEscalationRef.current = overrides.notifyOnEscalation;
      }

      try {
        await persistConfiguration(false, overrides);
        if (overrides.accountId !== undefined || overrides.channelId !== undefined) {
          setStagedAccountId('');
          stagedAccountIdRef.current = '';
        }
        const downgradeMsg = pendingDowngradeNoticeRef.current;
        if (downgradeMsg) {
          pendingDowngradeNoticeRef.current = '';
          showNotice('general', downgradeMsg);
        } else {
          showNotice('general', '已保存');
        }
        return true;
      } catch (err: any) {
        if (overrides.accountId !== undefined) {
          setAccountId(snapshot.accountId);
          accountIdRef.current = snapshot.accountId;
          setStagedAccountId(snapshot.stagedAccountId);
          stagedAccountIdRef.current = snapshot.stagedAccountId;
        }
        if (overrides.channelId !== undefined) {
          setChannelId(snapshot.channelId);
          channelIdRef.current = snapshot.channelId;
          setManualChannelInput(snapshot.manualChannelInput);
          manualChannelInputRef.current = snapshot.manualChannelInput;
        }
        if (overrides.channelName !== undefined) {
          setChannelName(snapshot.channelName);
          channelNameRef.current = snapshot.channelName;
        }
        if (overrides.triggerMode !== undefined) {
          setTriggerMode(snapshot.triggerMode);
          triggerModeRef.current = snapshot.triggerMode;
        }
        if (overrides.triggerKeywords !== undefined) {
          setKeywordsCsv(snapshot.keywordsCsv);
          keywordsCsvRef.current = snapshot.keywordsCsv;
        }
        if (overrides.notifyOnEscalation !== undefined) {
          setNotifyOnEscalation(snapshot.notifyOnEscalation);
          notifyOnEscalationRef.current = snapshot.notifyOnEscalation;
        }
        setError('general', err?.message || '保存配置失败');
        return false;
      } finally {
        pendingApplyCountRef.current = Math.max(0, pendingApplyCountRef.current - 1);
        if (pendingApplyCountRef.current === 0) {
          setSaving(false);
        }
      }
    });

    applyQueueRef.current = task.catch(() => false);
    return task;
  };

  const handleSelectExistingAccount = (nextAcctId: string) => {
    setAccountId(nextAcctId);
    setWorkspaceChoice('');
    setFactoryTokenInput('');
    setEditingFactoryToken(false);
    accountIdRef.current = nextAcctId;
    const nextAcct = providerAccounts.find((a) => a.id === nextAcctId) || null;
    const nextMode = nextAcct?.transportMode === 'socket' ? 'socket' : 'polling';
    setTransportMode(nextMode);
    setAppToken('');
    setCreatedManualApp(null);
    setCreatedBotTokenInput('');
    setUpgradeManualApp(null);
    setUpgradeFactoryReauth(null);
    setUpgradeAppMissing(null);
    setInlineRefreshTokenInput('');
    setInlineRefreshTokenError('');
    setUpgradeBotTokenInput('');
    setUpgradeAppTokenInput('');
    setDuplicateBotAccount(null);
    setNameTakenState(null);
    setFallbackFromChannel(null);
    setNeedsInviteSelection(false);
    setPendingInviteChannelName('');
    setPendingInviteIsDefault(false);
    setManualChannelConfirmed(false);
    setCreateTargetScopeMissing('');
    setJoinTargetScopeMissing('');
    setError('bot', '');
  };

  const switchManageAccount = async (nextAcctId: string) => {
    const savedAcctId = subscriptionRef.current?.humanChannel?.accountId || '';
    if (
      nextAcctId === accountIdRef.current &&
      !stagedAccountIdRef.current &&
      nextAcctId === savedAcctId
    ) {
      setEditing(null);
      return;
    }

    const prevAccountId =
      savedAcctId && savedAcctId !== nextAcctId ? savedAcctId : accountIdRef.current;
    const prevAccountObj = providerAccounts.find((a) => a.id === prevAccountId) || null;
    const prevTransportMode: 'polling' | 'socket' = prevAccountObj
      ? prevAccountObj.transportMode === 'socket'
        ? 'socket'
        : 'polling'
      : transportMode;
    handleSelectExistingAccount(nextAcctId);

    const loaded = await loadTargets(nextAcctId, { force: true });
    const curChId = channelIdRef.current.trim();
    const matched = curChId ? loaded.find((t) => t.id === curChId) || null : null;

    if (curChId && matched && matched.isMember === true) {
      const ok = await applyConfig({
        accountId: nextAcctId,
        channelId: curChId,
        channelName: matched.name || channelNameRef.current,
      });
      if (ok) {
        setStagedAccountId('');
        stagedAccountIdRef.current = '';
        setEditing(null);
      } else {
        setAccountId(prevAccountId);
        accountIdRef.current = prevAccountId;
        setTransportMode(prevTransportMode);
      }
      return;
    }

    if (nextAcctId === savedAcctId) {
      setStagedAccountId('');
      stagedAccountIdRef.current = '';
    } else {
      setStagedAccountId(nextAcctId);
      stagedAccountIdRef.current = nextAcctId;
    }
    setEditing('channel');
  };

  const cancelStagedAccountSwitch = () => {
    const savedAcctId = subscriptionRef.current?.humanChannel?.accountId || '';
    setStagedAccountId('');
    stagedAccountIdRef.current = '';
    if (savedAcctId) {
      handleSelectExistingAccount(savedAcctId);
    }
    setError('general', '');
    setEditing(null);
  };

  const resolveActiveFeedbackArea = (): SlackErrorArea => {
    if (viewRef.current === 'setup') {
      return setupStepRef.current === 1 ? 'channel' : 'bot';
    }
    if (editingRef.current === 'bot') return 'bot';
    if (editingRef.current === 'channel') return 'channel';
    return 'issue';
  };

  const handleSelectExistingAccountRef = React.useRef(handleSelectExistingAccount);
  handleSelectExistingAccountRef.current = handleSelectExistingAccount;
  const switchManageAccountRef = React.useRef(switchManageAccount);
  switchManageAccountRef.current = switchManageAccount;
  const applyConfigRef = React.useRef(applyConfig);
  applyConfigRef.current = applyConfig;
  const showNoticeRef = React.useRef(showNotice);
  showNoticeRef.current = showNotice;
  const setErrorRef = React.useRef(setError);
  setErrorRef.current = setError;

  // Poll local OAuth callback while waiting or exchanging
  const oauthWaiting =
    oauthStatus?.status === 'waiting' || oauthStatus?.status === 'exchanging';

  React.useEffect(() => {
    if (!subscriptionId || !oauthWaiting) return;
    let cancelled = false;

    const tick = async () => {
      try {
        const res = await callUiTool('ui_channel_oauth_status', { action: 'status' });
        if (cancelled) return;
        if (res?.state) onStateUpdated(res.state);
        const nextStatus = res?.oauthStatus as SlackOAuthStatus | undefined;
        const scopedStatus = matchesOAuthSubscription(nextStatus, subscriptionId);
        if (!scopedStatus) {
          if (nextStatus) setOauthStatus(null);
          return;
        }
        setOauthStatus(scopedStatus);

        const isScopeUpgrade = Boolean(scopedStatus.existingAccountRecordId);
        const activeArea = resolveActiveFeedbackArea();

        if (scopedStatus.status === 'succeeded' && scopedStatus.accountRecordId) {
          setCreatedManualApp(null);
          setCreateTargetScopeMissing('');
          setJoinTargetScopeMissing('');
          setUpgradeManualApp(null);
          setUpgradeFactoryReauth(null);
          setUpgradeAppMissing(null);

          if (!isScopeUpgrade) {
            if (viewRef.current === 'setup') {
              handleSelectExistingAccountRef.current(scopedStatus.accountRecordId);
              setSetupStep(1);
              showNoticeRef.current(
                'channel',
                `授权成功: ${scopedStatus.workspaceName || 'Slack'} (${scopedStatus.accountName || scopedStatus.botName})`
              );
            } else {
              if (viewRef.current === 'permissions') {
                setView('manage');
              }
              void switchManageAccountRef.current(scopedStatus.accountRecordId);
            }
          } else {
            handleSelectExistingAccountRef.current(scopedStatus.accountRecordId);
            if (viewRef.current === 'setup' && setupStepRef.current === 0) {
              setSetupStep(1);
              showNoticeRef.current('channel', '权限已补全并重新授权成功');
            } else {
              showNoticeRef.current(activeArea, '权限已补全并重新授权成功');
            }
          }
        } else if (scopedStatus.status === 'failed' || scopedStatus.status === 'expired') {
          setErrorRef.current(activeArea, scopedStatus.error || 'Slack OAuth 授权未完成，请重试');
        }
      } catch {
        // ignore transient polling error
      }
    };

    const timer = setInterval(() => void tick(), 1500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [subscriptionId, oauthWaiting, callUiTool, onStateUpdated]);

  const handleSaveManualAccount = async (overrides?: {
    accountRecordId?: string;
    appId?: string;
    botToken?: string;
    appToken?: string;
    fromAppNotFound?: boolean;
    area?: SlackErrorArea;
  }): Promise<string> => {
    if (!providerMeta) return '';
    const existingForUpdate = overrides?.accountRecordId
      ? providerAccounts.find((a) => a.id === overrides.accountRecordId) || null
      : null;

    const credsPayload: Record<string, string> = overrides?.botToken
      ? { botToken: overrides.botToken.trim() }
      : { ...credValues };
    const incomingAppToken = String(
      overrides?.appToken !== undefined ? overrides.appToken : credValues.appToken || ''
    ).trim();
    const wasSocketBefore = Boolean(
      (existingForUpdate || selectedAccount)?.transportMode === 'socket'
    );
    const preserveSameAppSocket = Boolean(
      existingForUpdate &&
        !overrides?.fromAppNotFound &&
        existingForUpdate.transportMode === 'socket' &&
        existingForUpdate.hasAppToken
    );
    let nextTransportMode: 'polling' | 'socket';
    if (incomingAppToken) {
      nextTransportMode = 'socket';
      credsPayload.appToken = incomingAppToken;
    } else if (preserveSameAppSocket) {
      nextTransportMode = 'socket';
      delete credsPayload.appToken;
    } else {
      nextTransportMode = 'polling';
      if (overrides?.fromAppNotFound) {
        credsPayload.appToken = '';
      } else {
        delete credsPayload.appToken;
      }
    }

    const targetArea: SlackErrorArea =
      overrides?.area ||
      (viewRef.current === 'setup'
        ? setupStepRef.current === 1
          ? 'channel'
          : 'bot'
        : editingRef.current === 'bot'
          ? 'bot'
          : editingRef.current === 'channel'
            ? 'channel'
            : upgradeManualApp || viewRef.current === 'permissions'
              ? 'issue'
              : 'bot');

    setVerifying(true);
    setError(targetArea, '');
    try {
      const res = await callUiTool('ui_channel_save_account', {
        provider: providerMeta.id,
        ...(overrides?.accountRecordId ? { accountRecordId: overrides.accountRecordId } : {}),
        label: existingForUpdate ? existingForUpdate.label : accountLabel.trim(),
        appId: overrides?.appId !== undefined ? overrides.appId : existingForUpdate?.appId || '',
        transportMode: nextTransportMode,
        credentials: credsPayload,
      });
      if (res?.state) onStateUpdated(res.state);
      const newAcctId = String(res?.account?.id || '');
      if (newAcctId) {
        const savedMode: 'polling' | 'socket' =
          res?.account?.transportMode === 'socket' ? 'socket' : 'polling';
        setAccountId(newAcctId);
        accountIdRef.current = newAcctId;
        setBotMode('auto');
        setCreatedManualApp(null);
        setCreatedBotTokenInput('');
        setUpgradeManualApp(null);
        setUpgradeFactoryReauth(null);
        setUpgradeAppMissing(null);
        setInlineRefreshTokenInput('');
        setInlineRefreshTokenError('');
        setUpgradeBotTokenInput('');
        setUpgradeAppTokenInput('');
        setDuplicateBotAccount(null);
        setCredValues({});
        setAccountLabel('');
        setTransportMode(savedMode);
        setAppToken('');
        setCreateTargetScopeMissing('');
        setJoinTargetScopeMissing('');
        setNameTakenState(null);
        setFallbackFromChannel(null);
        setNeedsInviteSelection(false);
        setPendingInviteChannelName('');
        setPendingInviteIsDefault(false);
        const baseNotice = `已连接: ${res?.verifyResult?.workspaceName || 'Slack'} (${res?.verifyResult?.accountName || ''})`;
        const downgradeSuffix =
          '；已切换为 HTTP 轮询（如需恢复 Socket Mode，请在「高级」填写新 App 的 xapp-...）';
        const isDowngraded = wasSocketBefore && savedMode === 'polling';
        const finalNotice = isDowngraded ? `${baseNotice}${downgradeSuffix}` : baseNotice;
        pendingDowngradeNoticeRef.current = isDowngraded ? finalNotice : '';

        let handledBotChangedChannel = false;
        if (overrides?.accountRecordId && res?.botChanged === true && channelIdRef.current.trim()) {
          const curChId = channelIdRef.current.trim();
          const loaded = await loadTargets(newAcctId, { force: true });
          const matched = loaded.find((t) => t.id === curChId) || null;
          if (!matched || !matched.isMember) {
            setView('manage');
            setEditing('channel');
            const channelNotice =
              `新 Bot 已接入，但尚未加入原频道 #${channelNameRef.current || curChId}，请邀请该 Bot 或切换/新建频道` +
              (isDowngraded ? downgradeSuffix : '');
            showNotice('channel', channelNotice);
            pendingDowngradeNoticeRef.current = '';
            handledBotChangedChannel = true;
          }
        }
        if (!handledBotChangedChannel) {
          showNotice(targetArea, finalNotice);
        }
      }
      return newAcctId;
    } catch (err: any) {
      setError(targetArea, err?.message || '凭证校验失败');
      return '';
    } finally {
      setVerifying(false);
    }
  };

  const handleDeleteAccount = async (targetAcctId: string) => {
    setError('bot', '');
    try {
      const res = await callUiTool('ui_channel_delete_account', { accountId: targetAcctId });
      if (res?.state) onStateUpdated(res.state);
      if (accountIdRef.current === targetAcctId) {
        setAccountId('');
        accountIdRef.current = '';
        setStagedAccountId('');
        stagedAccountIdRef.current = '';
        setTargets([]);
        targetsRef.current = [];
        setTargetsLoadedForAccount('');
        targetsLoadedForAccountRef.current = '';
        setChannelId('');
        channelIdRef.current = '';
        setChannelName('');
        channelNameRef.current = '';
        setManualChannelInput('');
        manualChannelInputRef.current = '';
        setManualChannelConfirmed(false);
        setShowManualChannel(false);
        showManualChannelRef.current = false;
        if (viewRef.current === 'manage') {
          setView('setup');
          setSetupStep(0);
          setEditing(null);
        }
      }
      showNotice('bot', '已移除机器人凭证');
    } catch (err: any) {
      setError('bot', err?.message || '移除机器人凭证失败');
    }
  };

  const handleSaveAppFactory = async (clear = false) => {
    setSavingFactory(true);
    setError('factory', '');
    try {
      const args: Record<string, any> = clear
        ? { provider: 'slack', clear: true }
        : {
            provider: 'slack',
            ...(factoryTokenInput.trim() ? { configRefreshToken: factoryTokenInput.trim() } : {}),
          };
      const res = await callUiTool('ui_channel_save_app_factory', { ...args, ...accountScope });
      if (res?.state) onStateUpdated(res.state);
      setFactoryTokenInput('');
      setEditingFactoryToken(false);
      setUpgradeFactoryReauth(null);
      setInlineRefreshTokenInput('');
      showNotice('factory', clear ? '已清除配置令牌' : '已验证并保存配置令牌');
    } catch (err: any) {
      setError('factory', err?.message || '保存配置令牌失败');
    } finally {
      setSavingFactory(false);
    }
  };

  const handleSaveRedirectUri = async (overrideUri?: string) => {
    setSavingFactory(true);
    setError('advanced', '');
    try {
      const nextUri = overrideUri !== undefined ? overrideUri : factoryUriInput.trim();
      const res = await callUiTool('ui_channel_save_app_factory', {
        provider: 'slack',
        oauthRedirectUri: nextUri,
      });
      if (res?.state) {
        onStateUpdated(res.state);
        setFactoryUriInput(res.state.channelAppFactory?.slack?.oauthRedirectUri || '');
      }
      if (nextUri === 'manual') {
        showNotice('advanced', '已切换为手动复制安装模式');
      } else if (!nextUri) {
        showNotice('advanced', '已恢复默认一键 OAuth 回调');
      } else {
        showNotice('advanced', '已保存 OAuth 回调地址');
      }
    } catch (err: any) {
      setError('advanced', err?.message || '保存回调地址失败');
    } finally {
      setSavingFactory(false);
    }
  };

  const handleCreateSlackBotApp = async (allowDuplicate = false) => {
    const nameErr = validateBotNameLocal(botNameInput);
    if (nameErr) {
      setError('bot', nameErr);
      return;
    }
    if (workspaceRequired) {
      setError('bot', '请选择 Slack 工作区');
      return;
    }
    const showTokenInput =
      !appFactory?.configured || Boolean(appFactory?.authError) || editingFactoryToken;
    const inlineToken = showTokenInput ? factoryTokenInput.trim() : '';

    setCreatingApp(true);
    setError('bot', '');
    try {
      const res = await callUiTool('ui_channel_create_slack_app', {
        ...(workspaceValue === 'new' ? { newWorkspace: true }
          : factoryTeamId ? { teamId: factoryTeamId } : {}),
        botName: botNameInput.trim(),
        displayName: botNameInput.trim(),
        socketMode: false,
        label: accountLabel.trim(),
        allowDuplicate,
        autoOpenBrowser: true,
        ...(subscriptionRef.current?.id ? { subscriptionId: subscriptionRef.current.id } : {}),
        ...(inlineToken ? { configRefreshToken: inlineToken } : {}),
      });
      if (res?.state) onStateUpdated(res.state);
      if (res?.teamId) setWorkspaceChoice(res.teamId);
      const tokenAccepted = Boolean(
        res?.duplicate ||
          res?.refreshTokenSaved ||
          (res?.state?.channelAppFactory?.slack?.configured &&
            !res?.state?.channelAppFactory?.slack?.authError)
      );
      if (tokenAccepted) {
        setFactoryTokenInput('');
        setEditingFactoryToken(false);
      }
      if (res?.duplicate && res?.existingAccount) {
        setDuplicateBotAccount(res.existingAccount as ChannelAccountConfig);
        showNotice('bot', '工作区中已有同名 Bot，可直接复用或继续创建');
        return;
      }
      if (res?.mode === 'factory_reauth_required') {
        setDuplicateBotAccount(null);
        setEditingFactoryToken(true);
        setError(
          'bot',
          res?.errorMessage ||
            'Slack Refresh Token 无效或已被使用/吊销，请在 api.slack.com/apps 重新生成一对配置令牌'
        );
        return;
      }
      if (res?.mode === 'create_error') {
        setDuplicateBotAccount(null);
        setError('bot', res?.errorMessage || '自动创建 Slack Bot 失败');
        return;
      }
      setFactoryTokenInput('');
      setEditingFactoryToken(false);
      setDuplicateBotAccount(null);
      if (res?.mode === 'oauth' && res?.oauthStatus) {
        setCreatedManualApp(null);
        setOauthStatus(res.oauthStatus);
        if (!res.browserOpened && res.oauthStatus.authorizeUrl && onOpenExternalUrl) {
          void onOpenExternalUrl(res.oauthStatus.authorizeUrl);
        }
        showNotice(
          'bot',
          res?.reusedPending
            ? '已复用未完成的 Bot 应用并打开浏览器，请点击「Allow」完成授权'
            : 'Bot 应用已创建并打开浏览器，请点击「Allow」完成授权'
        );
      } else {
        setOauthStatus(null);
        setCreatedManualApp({
          appId: res?.appId || '',
          botName: res?.botName || botNameInput.trim(),
          socketMode: false,
          installPageUrl: res?.installPageUrl || '',
          socketTokenPageUrl: res?.socketTokenPageUrl || '',
        });
        setCreatedBotTokenInput('');
        if (!res?.browserOpened && res?.installPageUrl && onOpenExternalUrl) {
          void onOpenExternalUrl(res.installPageUrl);
        }
        if (res?.oauthError) {
          setError(
            'bot',
            `本地 OAuth 启动失败 (${res.oauthError})，已切换为手动安装，请在安装后粘贴 Bot Token`
          );
        } else {
          showNotice('bot', `Slack Bot 应用已创建 (${res?.appId || 'ok'})，请在安装后粘贴 Bot Token`);
        }
      }
    } catch (err: any) {
      setError('bot', err?.message || '自动创建 Slack Bot 失败');
    } finally {
      setCreatingApp(false);
    }
  };

  const cancelCreatedManualApp = () => {
    setCreatedManualApp(null);
    setCreatedBotTokenInput('');
    setError('bot', '');
  };

  const copyAuthLink = async (url: string) => {
    if (!url) return;
    const area = resolveActiveFeedbackArea();
    try {
      await copyTextToClipboard(url);
      showNotice(area, '已复制授权链接，可粘贴到浏览器打开');
    } catch {
      setError(area, '复制失败，请点击「未弹出？重新打开」手动打开链接');
    }
  };

  const handleCancelOAuth = async () => {
    try {
      const res = await callUiTool('ui_channel_oauth_status', { action: 'cancel' });
      if (res?.state) onStateUpdated(res.state);
      setOauthStatus(res?.oauthStatus || null);
    } catch {
      setOauthStatus(null);
    }
  };

  const handleSaveInlineRefreshToken = async (targetAreaOverride?: SlackErrorArea) => {
    const cleanToken = inlineRefreshTokenInput.trim();
    if (!cleanToken) return;
    const targetArea: SlackErrorArea = targetAreaOverride || resolveActiveFeedbackArea();
    setSavingFactory(true);
    setInlineRefreshTokenError('');
    try {
      const res = await callUiTool('ui_channel_save_app_factory', {
        provider: 'slack',
        ...accountScope,
        configRefreshToken: cleanToken,
      });
      if (res?.state) onStateUpdated(res.state);
      setUpgradeFactoryReauth(null);
      setInlineRefreshTokenInput('');
      setInlineRefreshTokenError('');
      setError('issue', '');
      setError('channel', '');
      showNotice(targetArea, 'Refresh Token 已更新成功');
    } catch (err: any) {
      setInlineRefreshTokenError(
        err?.message || 'Refresh Token 验证失败，请在 api.slack.com/apps 重新生成后粘贴'
      );
    } finally {
      setSavingFactory(false);
    }
  };

  const handleUpgradeScopes = async (refreshTokenOverride?: string) => {
    if (!selectedAccount) return;
    const cleanOverride = String(refreshTokenOverride || '').trim();
    const targetArea: SlackErrorArea = resolveActiveFeedbackArea();
    setUpgradingScopes(true);
    setUpgradeAppMissing(null);
    setError('issue', '');
    setError('channel', '');
    try {
      const res = await callUiTool('ui_channel_upgrade_slack_scopes', {
        accountId: selectedAccount.id,
        ...(selectedAccount.workspaceId ? { teamId: selectedAccount.workspaceId } : {}),
        autoOpenBrowser: true,
        ...(subscriptionRef.current?.id ? { subscriptionId: subscriptionRef.current.id } : {}),
        ...(cleanOverride ? { configRefreshToken: cleanOverride } : {}),
      });
      if (res?.state) onStateUpdated(res.state);
      const tokenAccepted = Boolean(
        res?.refreshTokenSaved ||
          (res?.state?.channelAppFactory?.slack?.configured &&
            !res?.state?.channelAppFactory?.slack?.authError)
      );
      if (tokenAccepted) {
        setFactoryTokenInput('');
        setEditingFactoryToken(false);
      }
      if (res?.mode === 'factory_reauth_required') {
        setOauthStatus(null);
        setUpgradeManualApp(null);
        setUpgradeAppMissing(null);
        setError(targetArea, '');
        setUpgradeFactoryReauth({
          appId: res?.appId || selectedAccount.appId || '',
          installPageUrl: res?.installPageUrl || '',
          addedScopes: Array.isArray(res?.addedScopes) ? res.addedScopes : [],
          errorMessage:
            res?.errorMessage ||
            'Slack Refresh Token 无效或已被使用/吊销，请在 api.slack.com/apps 重新生成一对配置令牌',
        });
        return;
      }
      if (res?.mode === 'app_not_found') {
        setOauthStatus(null);
        setUpgradeFactoryReauth(null);
        setInlineRefreshTokenInput('');
        setInlineRefreshTokenError('');
        setUpgradeManualApp(null);
        setError(targetArea, '');
        setUpgradeAppMissing({
          appId: res?.appId || selectedAccount.appId || '',
          installPageUrl: res?.installPageUrl || '',
          addedScopes: Array.isArray(res?.addedScopes) ? res.addedScopes : [],
          errorCode: res?.errorCode || 'app_not_found',
          errorMessage: res?.errorMessage || 'Slack 应用不存在或当前令牌无权管理',
          refreshTokenSaved: Boolean(res?.refreshTokenSaved),
        });
        if (res?.refreshTokenSaved) {
          showNotice(targetArea, 'Refresh Token 已更新成功');
        }
        return;
      }
      if (res?.mode === 'manifest_error') {
        setOauthStatus(null);
        setUpgradeFactoryReauth(null);
        setInlineRefreshTokenInput('');
        setInlineRefreshTokenError('');
        setUpgradeManualApp(null);
        setUpgradeAppMissing(null);
        if (res?.refreshTokenSaved) {
          showNotice(targetArea, 'Refresh Token 已更新成功');
        }
        setError(targetArea, res?.errorMessage || '自动补全权限失败');
        return;
      }
      if (res?.mode === 'oauth' && res?.oauthStatus) {
        setUpgradeFactoryReauth(null);
        setInlineRefreshTokenInput('');
        setInlineRefreshTokenError('');
        setUpgradeManualApp(null);
        setUpgradeAppMissing(null);
        setOauthStatus(res.oauthStatus);
        if (!res.browserOpened && res.oauthStatus.authorizeUrl && onOpenExternalUrl) {
          void onOpenExternalUrl(res.oauthStatus.authorizeUrl);
        }
        showNotice(targetArea, '已补全权限并打开浏览器，请在 Slack 点击「Allow」完成授权');
      } else {
        setUpgradeFactoryReauth(null);
        setInlineRefreshTokenInput('');
        setInlineRefreshTokenError('');
        setUpgradeManualApp(null);
        setUpgradeAppMissing(null);
        setOauthStatus(null);
        setUpgradeManualApp({
          appId: res?.appId || selectedAccount.appId || '',
          installPageUrl: res?.installPageUrl || '',
          factoryMissing: Boolean(res?.factoryMissing),
          manualReason: res?.factoryMissing ? 'factory_missing' : undefined,
          addedScopes: Array.isArray(res?.addedScopes) ? res.addedScopes : [],
        });
        setUpgradeBotTokenInput('');
        setUpgradeAppTokenInput('');
        if (!res?.browserOpened && res?.installPageUrl && onOpenExternalUrl) {
          void onOpenExternalUrl(res.installPageUrl);
        }
        if (res?.oauthError) {
          setError(
            targetArea,
            `Manifest 权限已更新但本地 OAuth 启动失败 (${res.oauthError})，请重装后粘贴新 Bot Token`
          );
        } else {
          showNotice(
            targetArea,
            res?.factoryMissing
              ? '请在打开的页面手动补充权限并重装，再粘贴新 Bot Token'
              : '已更新权限配置，请在打开的页面重装后粘贴新 Bot Token'
          );
        }
      }
    } catch (err: any) {
      const msg = err?.message || '自动补全权限失败';
      if (cleanOverride) {
        setUpgradeFactoryReauth((prev) => ({
          appId: prev?.appId || selectedAccount.appId || '',
          installPageUrl:
            prev?.installPageUrl ||
            (selectedAccount.appId
              ? `https://api.slack.com/apps/${encodeURIComponent(selectedAccount.appId)}/oauth`
              : ''),
          addedScopes: prev?.addedScopes || [],
          errorMessage: msg,
        }));
      } else {
        setError(targetArea, msg);
      }
    } finally {
      setUpgradingScopes(false);
    }
  };

  const selectChannel = async (
    target: { id: string; name: string; kind: string },
    opts?: { fromManual?: boolean; preserveFallback?: boolean }
  ): Promise<boolean> => {
    const cleanId = String(target.id || '').trim();
    const cleanName = String(target.name || '').trim();
    const fromManual = Boolean(opts?.fromManual);
    const occTarget = targetsRef.current.find((t) => t.id === cleanId);
    if (occTarget?.occupiedBySubscriptionId) {
      const occRepo = occTarget.occupiedByRepo || '其他仓库';
      setError('channel', `频道已被仓库 ${occRepo} 绑定，请选择其他频道`);
      return false;
    }
    const nextTrigger: 'all' | 'mention' | 'keyword' = !triggerTouched
      ? target.kind === 'private_channel' || target.kind === 'im'
        ? 'all'
        : 'mention'
      : triggerModeRef.current;

    if (viewRef.current === 'manage') {
      const ok = await applyConfig({
        accountId: accountIdRef.current,
        channelId: cleanId,
        channelName: cleanName,
        triggerMode: nextTrigger,
      });
      if (ok) {
        setShowManualChannel(false);
        showManualChannelRef.current = false;
        setManualChannelConfirmed(fromManual);
        setNameTakenState(null);
        if (!opts?.preserveFallback) {
          setFallbackFromChannel(null);
        }
      }
      return ok;
    }

    setChannelId(cleanId);
    channelIdRef.current = cleanId;
    setChannelName(cleanName);
    channelNameRef.current = cleanName;
    setManualChannelInput(cleanId);
    manualChannelInputRef.current = cleanId;
    setShowManualChannel(false);
    showManualChannelRef.current = false;
    setManualChannelConfirmed(fromManual);
    setNameTakenState(null);
    if (!opts?.preserveFallback) {
      setFallbackFromChannel(null);
    }
    if (!triggerTouched) {
      setTriggerMode(nextTrigger);
      triggerModeRef.current = nextTrigger;
    }
    return true;
  };

  const handleCheckInvisibleChannel = async () => {
    const curAcct = accountIdRef.current;
    const curChId = (showManualChannelRef.current
      ? manualChannelInputRef.current
      : channelIdRef.current || manualChannelInputRef.current
    ).trim();
    if (!curAcct || !curChId) return;
    setError('channel', '');
    const list = await loadTargets(curAcct, { force: true });
    const matched = list.find((t) => t.id === curChId) || null;
    if (matched && matched.isMember) {
      const ok = await selectChannel(matched);
      if (ok) {
        showNotice('channel', `已确认 Bot 已加入 #${matched.name}`);
      }
      return;
    }
    if (matched) {
      setChannelName(matched.name);
      channelNameRef.current = matched.name;
      setError(
        'channel',
        matched.kind === 'private_channel'
          ? `已找到私有频道 #${matched.name}，但 Bot 尚未加入，请在 Slack 内执行 /invite`
          : `已找到公开频道 #${matched.name}，但 Bot 尚未加入，请点击「让 Bot 加入」`
      );
      return;
    }
    setError(
      'channel',
      `仍未检测到 Bot 加入 #${channelNameRef.current || curChId}，请确认已在 Slack 内执行 /invite，或切换/新建频道`
    );
  };

  const handleJoinChannel = async () => {
    if (!accountId || !effectiveChannelId) return;
    const area: SlackErrorArea =
      viewRef.current === 'manage' && editingRef.current !== 'channel' ? 'issue' : 'channel';
    setJoiningChannel(true);
    setError(area, '');
    setJoinTargetScopeMissing('');
    try {
      const res = await callUiTool('ui_channel_join_target', {
        accountId,
        channelId: effectiveChannelId,
      });
      if (res?.state) onStateUpdated(res.state);
      if (res?.slackError === 'missing_scope' || res?.ok === false) {
        if (res?.slackError === 'missing_scope') {
          setJoinTargetScopeMissing(res.needed || 'channels:join');
        }
        setError(area, res?.error || '当前 Bot 缺少 channels:join 权限，请先补全权限或手动 /invite');
        return;
      }
      const list = await loadTargets(accountId, { force: true });
      const joinedTarget = list.find((t) => t.id === effectiveChannelId) || null;
      if (
        viewRef.current === 'manage' &&
        (stagedAccountIdRef.current ||
          accountId !== (subscriptionRef.current?.humanChannel?.accountId || ''))
      ) {
        await applyConfig({
          accountId,
          channelId: effectiveChannelId,
          channelName: joinedTarget?.name || channelNameRef.current,
        });
      }
      showNotice(area, `Bot 已加入 #${joinedTarget?.name || selectedTargetObj?.name || effectiveChannelId}`);
    } catch (err: any) {
      const msg = err?.message || '自动加入频道失败，请尝试在 Slack 内执行 /invite';
      if (err?.slackError === 'missing_scope' || /missing_scope/i.test(msg)) {
        setJoinTargetScopeMissing(err?.needed || 'channels:join');
      }
      setError(area, msg);
    } finally {
      setJoiningChannel(false);
    }
  };

  const cancelInviteSelection = () => {
    setNeedsInviteSelection(false);
    setPendingInviteChannelName('');
    setPendingInviteIsDefault(false);
  };

  const handleCreatePrivateChannel = async (
    optsOrName?:
      | string
      | {
          channelName?: string;
          inviteUserIds?: string[];
          skipInvite?: boolean;
        }
  ) => {
    const sub = subscriptionRef.current;
    if (!sub || !accountId) return;
    const isFreshDefaultCall = optsOrName === undefined;
    if (isFreshDefaultCall) {
      setNeedsInviteSelection(false);
      setPendingInviteChannelName('');
      setPendingInviteIsDefault(false);
    }
    const opts =
      typeof optsOrName === 'string'
        ? { channelName: optsOrName }
        : optsOrName || {};
    const explicitChannelName =
      typeof optsOrName === 'string'
        ? optsOrName.trim()
        : String(opts.channelName || '').trim();
    const requestedName = isFreshDefaultCall
      ? ''
      : String(explicitChannelName || pendingInviteChannelName || '').trim();
    const shouldAutoSuffix =
      isFreshDefaultCall || (!explicitChannelName && pendingInviteIsDefault);
    setCreatingPrivateChannel(true);
    setFallbackFromChannel(null);
    setError('channel', '');
    setCreateTargetScopeMissing('');
    try {
      const res = await callUiTool('ui_channel_create_target', {
        accountId,
        repo: sub.repo,
        ...(sub.id ? { subscriptionId: sub.id } : {}),
        ...(requestedName ? { channelName: requestedName } : {}),
        ...(opts.inviteUserIds ? { inviteUserIds: opts.inviteUserIds } : {}),
        ...(opts.skipInvite ? { skipInvite: true } : {}),
        autoSuffixOnNameTaken: shouldAutoSuffix,
      });
      if (res?.slackError === 'missing_scope') {
        setCreateTargetScopeMissing(res.needed || 'groups:write');
        setError('channel', res.error || '当前 Bot 缺少 groups:write 权限，请先补全权限');
        return;
      }
      if (res?.nameTaken || res?.slackError === 'name_taken') {
        const takenName = String(
          res.channelName || requestedName || previewControlChannelName(sub.repo)
        );
        const suggested = String(res.suggestedChannelName || `${takenName}-2`);
        setNeedsInviteSelection(false);
        setPendingInviteChannelName('');
        setPendingInviteIsDefault(false);
        setNameTakenState({
          channelName: takenName,
          suggestedChannelName: suggested,
          customName: suggested,
        });
        return;
      }
      if (res?.needsInviteSelection) {
        const users: WorkspaceUserOption[] = Array.isArray(res.users) ? res.users : [];
        setNameTakenState(null);
        setNeedsInviteSelection(true);
        setPendingInviteChannelName(
          res.channelName || requestedName || previewControlChannelName(sub.repo)
        );
        setPendingInviteIsDefault(shouldAutoSuffix);
        setWorkspaceUsers(users);
        setSelectedInviteUserIds(
          users.length === 1 ? [String(users[0].user_id || users[0].id || '')].filter(Boolean) : []
        );
        showNotice(
          'channel',
          users.length > 0
            ? '请选择要拉入专属私有频道的成员'
            : '未拉取到成员列表，可手动填写 User ID 或跳过邀请直接创建'
        );
        return;
      }
      if (res?.ok && res?.channelId) {
        const nextItem: ChannelTarget = {
          id: String(res.channelId),
          name: String(
            res.channelName || requestedName || previewControlChannelName(sub.repo)
          ),
          kind: String(res.kind || 'private_channel'),
          isMember: true,
        };
        targetsGenRef.current += 1;
        targetsInFlightRef.current = null;
        setLoadingTargets(false);
        setTargets((prev) => {
          const next = [nextItem, ...prev.filter((t) => t.id !== nextItem.id)];
          targetsRef.current = next;
          return next;
        });
        setTargetsLoadedForAccount(accountId);
        targetsLoadedForAccountRef.current = accountId;
        setNameTakenState(null);
        setNeedsInviteSelection(false);
        setPendingInviteChannelName('');
        setPendingInviteIsDefault(false);
        setManualInviteUserIdsInput('');

        const fallbackFromName = String(res.fallbackFromName || '').trim();
        const nextFallback: FallbackFromChannelState | null = fallbackFromName
          ? {
              originalName: fallbackFromName,
              resolvedName: nextItem.name,
              reused: Boolean(res.reused),
            }
          : null;
        const savedOk = await selectChannel(nextItem, {
          preserveFallback: Boolean(nextFallback),
        });
        if (!savedOk) return;
        setFallbackFromChannel(nextFallback);

        const inSetup = viewRef.current === 'setup';
        const noticeText = fallbackFromName
          ? inSetup
            ? `原频道 #${fallbackFromName} 已被占用，已自动${res.reused ? '复用' : '创建'}并选中 #${nextItem.name}，点击右下角「启用」即可生效`
            : `原频道 #${fallbackFromName} 已被占用，已自动${res.reused ? '复用' : '创建'}并绑定 #${nextItem.name}`
          : res.reused
            ? `已复用专属私有频道 #${nextItem.name}`
            : `已启用专属私有频道 #${nextItem.name}`;

        const inviteErrs = Array.isArray(res.inviteErrors) ? res.inviteErrors : [];
        if (inviteErrs.length > 0) {
          const failedList = inviteErrs
            .map((e: any) =>
              e?.slackError ? `${e.userId || '成员'} (${e.slackError})` : String(e?.userId || '成员')
            )
            .join(', ');
          showNotice('channel', noticeText);
          setError(
            'channel',
            `频道已创建并绑定，但自动邀请以下成员失败：${failedList}，请在 Slack 内手动 /invite`
          );
        } else {
          showNotice('channel', noticeText);
        }
      } else {
        setError('channel', String(res?.error || '创建专属私有频道失败，请重试'));
      }
    } catch (err: any) {
      const msg = err?.message || '创建专属私有频道失败';
      if (msg.includes('missing_scope')) {
        setCreateTargetScopeMissing('groups:write');
      }
      setError('channel', msg);
    } finally {
      setCreatingPrivateChannel(false);
    }
  };

  const handleCopyInvite = async (botHandle: string) => {
    const cmd = `/invite @${botHandle || 'Control'}`;
    const area = resolveActiveFeedbackArea();
    try {
      await copyTextToClipboard(cmd);
      setCopiedInvite(true);
      setTimeout(() => setCopiedInvite(false), 1800);
    } catch {
      setError(area, `复制失败，请手动复制：${cmd}`);
    }
  };

  const applyTransport = async () => {
    if (!selectedAccount) return;
    const trimmedAppToken = appToken.trim();
    if (transportMode === 'socket' && !selectedAccount.hasAppToken && !trimmedAppToken) {
      setError('advanced', '切换为长连接需要填写 App-Level Token (xapp-...)');
      return;
    }
    if (trimmedAppToken && !trimmedAppToken.startsWith('xapp-')) {
      setError('advanced', 'App-Level Token 须以 xapp- 开头');
      return;
    }
    setSaving(true);
    setError('advanced', '');
    try {
      const res = await callUiTool('ui_channel_save_account', {
        accountRecordId: selectedAccount.id,
        provider: selectedAccount.provider,
        label: selectedAccount.label,
        appId: selectedAccount.appId || '',
        transportMode,
        credentials: trimmedAppToken ? { appToken: trimmedAppToken } : {},
      });
      if (res?.state) onStateUpdated(res.state);
      setAppToken('');
      showNotice('advanced', '接收方式已更新');
    } catch (err: any) {
      setError('advanced', err?.message || '更新接收方式失败');
    } finally {
      setSaving(false);
    }
  };

  const applyPollInterval = async () => {
    const nextPollSec = clampChannelPollInterval(pollIntervalSecInput, channelPollIntervalSec);
    setPollIntervalSecInput(String(nextPollSec));
    setSaving(true);
    setError('advanced', '');
    try {
      const res = await callUiTool('ui_toggle_dispatch', {
        channelPollIntervalSec: nextPollSec,
      });
      if (res?.state) onStateUpdated(res.state);
      showNotice('advanced', `频率已设为 ${nextPollSec} 秒`);
    } catch (err: any) {
      setError('advanced', err?.message || '更新轮询频率失败');
    } finally {
      setSaving(false);
    }
  };

  const handleEnable = async () => {
    const sub = subscriptionRef.current;
    if (!sub) return;
    setSaving(true);
    setError('general', '');
    try {
      const payload = await persistConfiguration(false);
      if (!payload) return;
      let testOk = true;
      let testErr = '';
      if (payload.enabled) {
        try {
          await callUiTool('ui_channel_test_send', {
            subscriptionId: sub.id,
            channelId: payload.channelId,
          });
        } catch (err: any) {
          testOk = false;
          testErr = err?.message || '未知错误';
        }
      }
      const matchedTarget = targets.find((t) => t.id === payload.channelId);
      const targetDisplay =
        matchedTarget?.kind === 'im'
          ? `私聊 @${payload.channelName || payload.channelId}`
          : payload.channelName
            ? `#${payload.channelName}`
            : payload.channelId;
      onClose();
      onSaved(
        `已接入 Slack（${targetDisplay}），${testOk ? '已发送一条测试消息' : `测试消息发送失败：${testErr}`}`
      );
    } catch (err: any) {
      setError('general', err?.message || '保存启用失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDisconnect = async () => {
    const sub = subscriptionRef.current;
    if (!sub) return;
    setSaving(true);
    setError('general', '');
    try {
      await persistConfiguration(true);
      onClose();
      onSaved('已断开 Slack 外部渠道');
    } catch (err: any) {
      setError('general', err?.message || '断开渠道失败');
    } finally {
      setSaving(false);
    }
  };

  const handleTestSend = async () => {
    const sub = subscriptionRef.current;
    if (!sub) return;
    setTesting(true);
    setError('issue', '');
    try {
      if (!effectiveChannelId) {
        throw new Error('请先选择目标频道');
      }
      const res = await callUiTool('ui_channel_test_send', {
        subscriptionId: sub.id,
        channelId: effectiveChannelId,
      });
      if (res?.state) onStateUpdated(res.state);
      showNotice('issue', `测试消息已发送 (${res?.messageId || 'ok'})`);
    } catch (err: any) {
      setError('issue', err?.message || '测试消息发送失败');
    } finally {
      setTesting(false);
    }
  };

  const savedKeywords = subscription?.humanChannel?.triggerKeywords || [];
  const keywordsDirty =
    view === 'manage' &&
    triggerMode === 'keyword' &&
    splitCsv(keywordsCsv).join('\n') !== savedKeywords.join('\n');

  const flushPendingKeywords = async (): Promise<boolean> => {
    if (viewRef.current !== 'manage' || triggerModeRef.current !== 'keyword') {
      return true;
    }
    const saved = subscriptionRef.current?.humanChannel?.triggerKeywords || [];
    const next = splitCsv(keywordsCsvRef.current);
    if (next.join('\n') === saved.join('\n')) {
      return true;
    }
    return applyConfig({ triggerKeywords: next });
  };

  const onboarding = providerMeta?.onboarding || null;
  const onboardingUrl = onboarding?.createAppUrl || '';
  const selectedTargetObj =
    targetsLoadedForAccount === accountId
      ? targets.find((t) => t.id === effectiveChannelId) || null
      : null;
  const selectedAccountGap = selectedAccount ? channelScopeGaps?.[selectedAccount.id] || null : null;
  const missingExtraScopes = Array.from(
    new Set(
      [createTargetScopeMissing, joinTargetScopeMissing].filter((s): s is string => Boolean(s))
    )
  );
  const extraScopeUses: string[] = [];
  if (createTargetScopeMissing) extraScopeUses.push('创建或管理专属私有频道');
  if (joinTargetScopeMissing) extraScopeUses.push('自动加入公开频道');
  const effectiveScopeGap: SlackScopeGap | null =
    selectedAccountGap ||
    (missingExtraScopes.length > 0
      ? {
          missing: missingExtraScopes,
          uses: extraScopeUses,
        }
      : null);
  const botNameError = botNameInput.trim() ? validateBotNameLocal(botNameInput) : '';
  const resolvedPollSec = clampChannelPollInterval(pollIntervalSecInput, channelPollIntervalSec);

  const liveHealth = React.useMemo(
    () =>
      subscription
        ? getControlChannelHealth(subscription, channelCursors, channelRuntimeStatus, accounts)
        : null,
    [subscription, channelCursors, channelRuntimeStatus, accounts]
  );

  const topIssue: SlackTopIssue | null = React.useMemo(() => {
    if (liveHealth?.healthState === 'error') {
      return { kind: 'connection', text: liveHealth.errorText || '连接异常' };
    }
    if (!showManualChannel && selectedTargetObj && !selectedTargetObj.isMember) {
      return { kind: 'not_member', target: selectedTargetObj };
    }
    const isScopeOauthWaiting =
      oauthWaiting &&
      Boolean(oauthStatus?.existingAccountRecordId) &&
      editing !== 'bot' &&
      (view === 'manage' || view === 'permissions');
    if (
      effectiveScopeGap ||
      isScopeOauthWaiting ||
      upgradeFactoryReauth ||
      upgradeAppMissing ||
      upgradeManualApp
    ) {
      return { kind: 'scope', gap: effectiveScopeGap };
    }
    if (appFactory?.authError) {
      return {
        kind: 'factory_reauth',
        text:
          appFactory.authError.message ||
          'Slack 配置令牌（Refresh Token）已失效，请前往高级设置更新。',
      };
    }
    return null;
  }, [
    liveHealth,
    showManualChannel,
    selectedTargetObj,
    effectiveScopeGap,
    oauthWaiting,
    oauthStatus?.existingAccountRecordId,
    editing,
    view,
    upgradeFactoryReauth,
    upgradeAppMissing,
    upgradeManualApp,
    appFactory?.authError,
  ]);

  return {
    subscription,
    appFactory,
    factoryWorkspaces,
    workspaceRequired,
    workspaceValue,
    chooseWorkspace,
    providerMeta,
    providerAccounts,
    selectedAccount,
    accountBindingsMap,
    selectedAccountBindings,
    selectedAccountOtherRepos,
    onboarding,
    onboardingUrl,

    view,
    setView,
    setupStep,
    setSetupStep,
    editing,
    setEditing,
    botMode,
    setBotMode,
    triggerTouched,
    setTriggerTouched,

    accountId,
    setAccountId,
    stagedAccountId,
    accountLabel,
    setAccountLabel,
    credValues,
    setCredValues,
    verifying,

    factoryTokenInput,
    setFactoryTokenInput,
    editingFactoryToken,
    setEditingFactoryToken,
    savingFactory,
    factoryUriInput,
    setFactoryUriInput,
    botNameInput,
    setBotNameInput,
    botNameError,
    creatingApp,
    createdManualApp,
    createdBotTokenInput,
    setCreatedBotTokenInput,
    oauthStatus,
    oauthWaiting,
    duplicateBotAccount,
    setDuplicateBotAccount,
    upgradingScopes,
    upgradeManualApp,
    setUpgradeManualApp,
    upgradeFactoryReauth,
    setUpgradeFactoryReauth,
    upgradeAppMissing,
    setUpgradeAppMissing,
    inlineRefreshTokenInput,
    setInlineRefreshTokenInput,
    inlineRefreshTokenError,
    setInlineRefreshTokenError,
    upgradeBotTokenInput,
    setUpgradeBotTokenInput,
    upgradeAppTokenInput,
    setUpgradeAppTokenInput,
    joiningChannel,
    copiedInvite,

    transportMode,
    setTransportMode,
    appToken,
    setAppToken,
    pollIntervalSecInput,
    setPollIntervalSecInput,
    resolvedPollSec,

    targets,
    targetsLoadedForAccount,
    loadingTargets,
    channelId,
    channelName,
    effectiveChannelId,
    selectedTargetObj,
    manualChannelInput,
    setManualChannelInput,
    showManualChannel,
    setShowManualChannel,
    manualChannelConfirmed,
    creatingPrivateChannel,
    nameTakenState,
    setNameTakenState,
    fallbackFromChannel,
    setFallbackFromChannel,
    needsInviteSelection,
    setNeedsInviteSelection,
    pendingInviteChannelName,
    workspaceUsers,
    selectedInviteUserIds,
    setSelectedInviteUserIds,
    manualInviteUserIdsInput,
    setManualInviteUserIdsInput,
    effectiveScopeGap,
    createTargetScopeMissing,
    joinTargetScopeMissing,

    triggerMode,
    setTriggerMode,
    keywordsCsv,
    setKeywordsCsv,
    keywordsDirty,
    notifyOnEscalation,
    setNotifyOnEscalation,

    accountAvatars,
    channelRuntimeStatus,

    saving,
    testing,
    errors,
    notice,
    setError,
    showNotice,
    liveHealth,
    topIssue,

    openHref,
    openExternalUrl,
    loadTargets,
    applyConfig,
    flushPendingKeywords,
    selectChannel,
    handleCheckInvisibleChannel,
    handleSelectExistingAccount,
    switchManageAccount,
    cancelStagedAccountSwitch,
    handleSaveManualAccount,
    handleDeleteAccount,
    handleSaveAppFactory,
    handleSaveRedirectUri,
    handleCreateSlackBotApp,
    cancelCreatedManualApp,
    copyAuthLink,
    handleCancelOAuth,
    handleSaveInlineRefreshToken,
    handleUpgradeScopes,
    handleJoinChannel,
    handleCreatePrivateChannel,
    cancelInviteSelection,
    handleCopyInvite,
    applyTransport,
    applyPollInterval,
    handleEnable,
    handleDisconnect,
    handleTestSend,
  };
}

export type SlackChannelController = ReturnType<typeof useSlackChannelController>;
