import * as React from 'react';
import type {
  ChannelAccountConfig,
  ChannelTarget,
  HumanChannelConfig,
  SlackOAuthStatus,
  SlackScopeGap,
} from '@/types';
import { getControlChannelHealth } from '@/lib/status';
import { splitCsv } from '@/lib/utils';
import type {
  CreatedManualApp,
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
  general: '',
};

export function useSlackChannelController({
  subscription,
  providers,
  accounts,
  accountAvatars = {},
  appFactory = null,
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
  const [targetsAccountId, setTargetsAccountId] = React.useState<string>('');
  const [loadingTargets, setLoadingTargets] = React.useState<boolean>(false);
  const [channelId, setChannelId] = React.useState<string>('');
  const [channelName, setChannelName] = React.useState<string>('');
  const [manualChannelInput, setManualChannelInput] = React.useState<string>('');
  const [showManualChannel, setShowManualChannel] = React.useState<boolean>(false);
  const [creatingPrivateChannel, setCreatingPrivateChannel] = React.useState<boolean>(false);
  const [needsInviteSelection, setNeedsInviteSelection] = React.useState<boolean>(false);
  const [pendingInviteChannelName, setPendingInviteChannelName] = React.useState<string>('');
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
  const latestAppFactoryRef = React.useRef(appFactory);
  latestAppFactoryRef.current = appFactory;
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
      setDuplicateBotAccount(null);
      setNeedsInviteSelection(false);
      setPendingInviteChannelName('');
      setWorkspaceUsers([]);
      setSelectedInviteUserIds([]);
      setManualInviteUserIdsInput('');
      setCreateTargetScopeMissing('');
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
      isConfigured
        ? initialFocus === 'permissions'
          ? 'permissions'
          : 'manage'
        : 'setup'
    );
    setSetupStep(initialFocus === 'channel' && nextAcctId ? 1 : 0);
    setEditing(
      isConfigured
        ? initialFocus === 'channel'
          ? 'channel'
          : initialFocus === 'advanced'
            ? 'advanced'
            : null
        : null
    );
    setBotMode('auto');
    setTriggerTouched(false);

    setAccountId(nextAcctId);
    setChannelId(nextChId);
    setChannelName(ch?.channelName || '');
    setManualChannelInput(nextChId);
    setTriggerMode(ch?.triggerMode || 'mention');
    setKeywordsCsv((ch?.triggerKeywords || []).join(', '));
    setNotifyOnEscalation(ch?.notifyOnEscalation !== false);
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
    setOauthStatus(latestOAuthRef.current || null);
    setDuplicateBotAccount(null);
    setUpgradeManualApp(null);
    setUpgradeFactoryReauth(null);
    setUpgradeAppMissing(null);
    setInlineRefreshTokenInput('');
    setInlineRefreshTokenError('');
    setUpgradeBotTokenInput('');
    setJoiningChannel(false);
    setCopiedInvite(false);
    setShowManualChannel(false);
    setCreatingPrivateChannel(false);
    setNeedsInviteSelection(false);
    setPendingInviteChannelName('');
    setWorkspaceUsers([]);
    setSelectedInviteUserIds([]);
    setManualInviteUserIdsInput('');
    setCreateTargetScopeMissing('');
    setErrors(EMPTY_ERRORS);
    setNotice(null);
  }, [subscriptionId]);

  const [createTargetScopeMissing, setCreateTargetScopeMissing] = React.useState<string>('');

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

  React.useEffect(() => {
    if (!accountId && providerAccounts.length > 0) {
      const firstAcct = providerAccounts[0];
      const nextMode = firstAcct.transportMode === 'socket' ? 'socket' : 'polling';
      setAccountId(firstAcct.id);
      setTransportMode(nextMode);
      setAppToken('');
    }
  }, [providerAccounts, accountId]);

  const loadTargets = React.useCallback(
    async (acctId: string) => {
      if (!acctId) {
        setTargets([]);
        setTargetsAccountId('');
        return;
      }
      setLoadingTargets(true);
      setTargetsAccountId('');
      try {
        const res = await callUiTool('ui_channel_list_targets', { accountId: acctId });
        const list = Array.isArray(res?.channels) ? res.channels : [];
        setTargets(list);
        setTargetsAccountId(acctId);
      } catch (err: any) {
        setTargets([]);
        setTargetsAccountId('');
        setError('channel', err?.message || '读取频道列表失败，可先检查 Bot 权限或手动填写频道 ID');
      } finally {
        setLoadingTargets(false);
      }
    },
    [callUiTool, setError]
  );

  React.useEffect(() => {
    if (accountId) {
      void loadTargets(accountId);
    } else {
      setTargets([]);
      setTargetsAccountId('');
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
    const effAcct = overrides?.accountId !== undefined ? overrides.accountId : accountId;
    const effChId = overrides?.channelId !== undefined ? overrides.channelId : effectiveChannelId;
    const matched = targets.find((t) => t.id === effChId);
    const effName =
      overrides?.channelName !== undefined
        ? overrides.channelName
        : matched?.name || (effChId === initialChannel?.channelId ? channelName : '');
    const effTrigger = overrides?.triggerMode !== undefined ? overrides.triggerMode : triggerMode;
    const effKeywords =
      overrides?.triggerKeywords !== undefined
        ? overrides.triggerKeywords
        : effTrigger === 'keyword'
          ? splitCsv(keywordsCsv)
          : [];
    const effEsc =
      overrides?.notifyOnEscalation !== undefined
        ? overrides.notifyOnEscalation
        : notifyOnEscalation;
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

  const applyConfig = async (
    overrides: Partial<{
      accountId: string;
      channelId: string;
      channelName: string;
      triggerMode: 'mention' | 'keyword' | 'all';
      triggerKeywords: string[];
      notifyOnEscalation: boolean;
    }>
  ) => {
    if (overrides.accountId !== undefined) setAccountId(overrides.accountId);
    if (overrides.channelId !== undefined) {
      setChannelId(overrides.channelId);
      setManualChannelInput(overrides.channelId);
    }
    if (overrides.channelName !== undefined) setChannelName(overrides.channelName);
    if (overrides.triggerMode !== undefined) setTriggerMode(overrides.triggerMode);
    if (overrides.triggerKeywords !== undefined) {
      setKeywordsCsv(overrides.triggerKeywords.join(', '));
    }
    if (overrides.notifyOnEscalation !== undefined) {
      setNotifyOnEscalation(overrides.notifyOnEscalation);
    }

    setSaving(true);
    setError('general', '');
    try {
      await persistConfiguration(false, overrides);
      showNotice('general', '已保存');
    } catch (err: any) {
      setError('general', err?.message || '保存配置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleSelectExistingAccount = (nextAcctId: string) => {
    setAccountId(nextAcctId);
    const nextAcct = providerAccounts.find((a) => a.id === nextAcctId) || null;
    const nextMode = nextAcct?.transportMode === 'socket' ? 'socket' : 'polling';
    setTransportMode(nextMode);
    setAppToken('');
    setUpgradeManualApp(null);
    setUpgradeFactoryReauth(null);
    setUpgradeAppMissing(null);
    setInlineRefreshTokenInput('');
    setInlineRefreshTokenError('');
    setUpgradeBotTokenInput('');
    setDuplicateBotAccount(null);
    setNeedsInviteSelection(false);
    setCreateTargetScopeMissing('');
    setError('bot', '');
  };

  const handleSelectExistingAccountRef = React.useRef(handleSelectExistingAccount);
  handleSelectExistingAccountRef.current = handleSelectExistingAccount;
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
        if (!nextStatus) return;
        setOauthStatus(nextStatus);

        if (nextStatus.status === 'succeeded' && nextStatus.accountRecordId) {
          handleSelectExistingAccountRef.current(nextStatus.accountRecordId);
          setCreatedManualApp(null);
          setCreateTargetScopeMissing('');
          if (viewRef.current === 'setup') {
            setSetupStep(1);
            showNoticeRef.current(
              'bot',
              `授权成功: ${nextStatus.workspaceName || 'Slack'} (${nextStatus.accountName || nextStatus.botName})`
            );
          } else if (editingRef.current === 'bot') {
            void applyConfigRef.current({ accountId: nextStatus.accountRecordId });
            setEditing('channel');
          } else {
            showNoticeRef.current('issue', '权限已补全并重新授权成功');
          }
        } else if (nextStatus.status === 'failed' || nextStatus.status === 'expired') {
          const area: SlackErrorArea = editingRef.current === 'bot' || viewRef.current === 'setup' ? 'bot' : 'issue';
          setErrorRef.current(area, nextStatus.error || 'Slack OAuth 授权未完成，请重试');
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
  }): Promise<string> => {
    if (!providerMeta) return '';
    const existingForUpdate = overrides?.accountRecordId
      ? providerAccounts.find((a) => a.id === overrides.accountRecordId) || null
      : null;

    const credsPayload: Record<string, string> = overrides?.botToken
      ? { botToken: overrides.botToken.trim() }
      : { ...credValues };

    setVerifying(true);
    setError('bot', '');
    try {
      const res = await callUiTool('ui_channel_save_account', {
        provider: providerMeta.id,
        ...(overrides?.accountRecordId ? { accountRecordId: overrides.accountRecordId } : {}),
        label: existingForUpdate ? existingForUpdate.label : accountLabel.trim(),
        appId: overrides?.appId || existingForUpdate?.appId || '',
        transportMode: 'polling',
        credentials: credsPayload,
      });
      if (res?.state) onStateUpdated(res.state);
      const newAcctId = String(res?.account?.id || '');
      if (newAcctId) {
        setAccountId(newAcctId);
        setBotMode('auto');
        setCreatedManualApp(null);
        setCreatedBotTokenInput('');
        setUpgradeManualApp(null);
        setUpgradeFactoryReauth(null);
        setUpgradeAppMissing(null);
        setInlineRefreshTokenInput('');
        setInlineRefreshTokenError('');
        setUpgradeBotTokenInput('');
        setDuplicateBotAccount(null);
        setCredValues({});
        setAccountLabel('');
        setTransportMode('polling');
        setAppToken('');
        setCreateTargetScopeMissing('');
        setNeedsInviteSelection(false);
        const noticeArea: SlackErrorArea =
          upgradeManualApp || viewRef.current === 'permissions' ? 'issue' : 'bot';
        showNotice(
          noticeArea,
          `已连接: ${res?.verifyResult?.workspaceName || 'Slack'} (${res?.verifyResult?.accountName || ''})`
        );
      }
      return newAcctId;
    } catch (err: any) {
      const area: SlackErrorArea =
        upgradeManualApp || viewRef.current === 'permissions' ? 'issue' : 'bot';
      setError(area, err?.message || '凭证校验失败');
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
      if (accountId === targetAcctId) {
        setAccountId('');
        setTargets([]);
        setTargetsAccountId('');
      }
      showNotice('bot', '已移除机器人凭证');
    } catch (err: any) {
      setError('bot', err?.message || '移除机器人凭证失败');
    }
  };

  const handleSaveAppFactory = async (clear = false) => {
    setSavingFactory(true);
    setError('advanced', '');
    try {
      const args: Record<string, any> = clear
        ? { provider: 'slack', clear: true }
        : {
            provider: 'slack',
            ...(factoryTokenInput.trim() ? { configRefreshToken: factoryTokenInput.trim() } : {}),
          };
      const res = await callUiTool('ui_channel_save_app_factory', args);
      if (res?.state) onStateUpdated(res.state);
      setFactoryTokenInput('');
      setEditingFactoryToken(false);
      setUpgradeFactoryReauth(null);
      setInlineRefreshTokenInput('');
      showNotice('advanced', clear ? '已清除配置令牌' : '已验证并保存配置令牌');
    } catch (err: any) {
      setError('advanced', err?.message || '保存配置令牌失败');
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
    const showTokenInput =
      !appFactory?.configured || Boolean(appFactory?.authError) || editingFactoryToken;
    const inlineToken = showTokenInput ? factoryTokenInput.trim() : '';

    setCreatingApp(true);
    setError('bot', '');
    try {
      const res = await callUiTool('ui_channel_create_slack_app', {
        botName: botNameInput.trim(),
        displayName: botNameInput.trim(),
        socketMode: false,
        label: accountLabel.trim(),
        allowDuplicate,
        autoOpenBrowser: true,
        ...(inlineToken ? { configRefreshToken: inlineToken } : {}),
      });
      if (res?.state) onStateUpdated(res.state);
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
        showNotice('bot', `Slack Bot 应用已创建 (${res?.appId || 'ok'})，请在安装后粘贴 Bot Token`);
      }
    } catch (err: any) {
      setError('bot', err?.message || '自动创建 Slack Bot 失败');
    } finally {
      setCreatingApp(false);
    }
  };

  const copyAuthLink = async (url: string) => {
    if (!url) return;
    try {
      await navigator.clipboard?.writeText(url);
      showNotice('bot', '已复制授权链接，可粘贴到浏览器打开');
    } catch {
      showNotice('bot', '请点击「未弹出？重新打开」手动打开链接');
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
    const targetArea: SlackErrorArea =
      targetAreaOverride ||
      (viewRef.current === 'setup' || editingRef.current === 'channel' ? 'channel' : 'issue');
    setSavingFactory(true);
    setInlineRefreshTokenError('');
    try {
      const res = await callUiTool('ui_channel_save_app_factory', {
        provider: 'slack',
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
    const targetArea: SlackErrorArea =
      viewRef.current === 'setup' || editingRef.current === 'channel' ? 'channel' : 'issue';
    setUpgradingScopes(true);
    setUpgradeAppMissing(null);
    setError('issue', '');
    setError('channel', '');
    try {
      const res = await callUiTool('ui_channel_upgrade_slack_scopes', {
        accountId: selectedAccount.id,
        autoOpenBrowser: true,
        ...(cleanOverride ? { configRefreshToken: cleanOverride } : {}),
      });
      if (res?.state) onStateUpdated(res.state);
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
        if (!res?.browserOpened && res?.installPageUrl && onOpenExternalUrl) {
          void onOpenExternalUrl(res.installPageUrl);
        }
        showNotice(
          targetArea,
          res?.factoryMissing
            ? '请在打开的页面手动补充权限并重装，再粘贴新 Bot Token'
            : '已更新权限配置，请在打开的页面重装后粘贴新 Bot Token'
        );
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

  const selectChannel = async (target: { id: string; name: string; kind: string }) => {
    const cleanId = String(target.id || '').trim();
    const cleanName = String(target.name || '').trim();
    const nextTrigger: 'all' | 'mention' | 'keyword' = !triggerTouched
      ? target.kind === 'private_channel' || target.kind === 'im'
        ? 'all'
        : 'mention'
      : triggerMode;

    setChannelId(cleanId);
    setChannelName(cleanName);
    setManualChannelInput(cleanId);
    setShowManualChannel(false);
    if (!triggerTouched) {
      setTriggerMode(nextTrigger);
    }

    if (viewRef.current === 'manage') {
      await applyConfig({
        channelId: cleanId,
        channelName: cleanName,
        triggerMode: nextTrigger,
      });
    }
  };

  const handleJoinChannel = async () => {
    if (!accountId || !effectiveChannelId) return;
    const area: SlackErrorArea = viewRef.current === 'manage' && editingRef.current !== 'channel' ? 'issue' : 'channel';
    setJoiningChannel(true);
    setError(area, '');
    try {
      await callUiTool('ui_channel_join_target', {
        accountId,
        channelId: effectiveChannelId,
      });
      await loadTargets(accountId);
      showNotice(area, `Bot 已加入 #${selectedTargetObj?.name || effectiveChannelId}`);
    } catch (err: any) {
      setError(area, err?.message || '自动加入频道失败，请尝试在 Slack 内执行 /invite');
    } finally {
      setJoiningChannel(false);
    }
  };

  const handleCreatePrivateChannel = async (opts?: {
    inviteUserIds?: string[];
    skipInvite?: boolean;
  }) => {
    const sub = subscriptionRef.current;
    if (!sub || !accountId) return;
    setCreatingPrivateChannel(true);
    setError('channel', '');
    setCreateTargetScopeMissing('');
    try {
      const res = await callUiTool('ui_channel_create_target', {
        accountId,
        repo: sub.repo,
        ...(pendingInviteChannelName ? { channelName: pendingInviteChannelName } : {}),
        ...(opts?.inviteUserIds ? { inviteUserIds: opts.inviteUserIds } : {}),
        ...(opts?.skipInvite ? { skipInvite: true } : {}),
      });
      if (res?.slackError === 'missing_scope') {
        setCreateTargetScopeMissing(res.needed || 'groups:write');
        setError('channel', res.error || '当前 Bot 缺少 groups:write 权限，请先补全权限');
        return;
      }
      if (res?.needsInviteSelection) {
        const users: WorkspaceUserOption[] = Array.isArray(res.users) ? res.users : [];
        setNeedsInviteSelection(true);
        setPendingInviteChannelName(res.channelName || previewControlChannelName(sub.repo));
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
            res.channelName || pendingInviteChannelName || previewControlChannelName(sub.repo)
          ),
          kind: String(res.kind || 'private_channel'),
          isMember: true,
        };
        setTargets((prev) => [nextItem, ...prev.filter((t) => t.id !== nextItem.id)]);
        setNeedsInviteSelection(false);
        setPendingInviteChannelName('');
        setManualInviteUserIdsInput('');
        await selectChannel(nextItem);
        showNotice(
          'channel',
          res.reused ? `已复用专属私有频道 #${nextItem.name}` : `已启用专属私有频道 #${nextItem.name}`
        );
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
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cmd);
      } else {
        throw new Error('clipboard_unavailable');
      }
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = cmd;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    setCopiedInvite(true);
    setTimeout(() => setCopiedInvite(false), 1800);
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
      showNotice('issue', `测试消息已发送 (${res?.messageId || 'ok'})`);
    } catch (err: any) {
      setError('issue', err?.message || '测试消息发送失败');
    } finally {
      setTesting(false);
    }
  };

  const onboarding = providerMeta?.onboarding || null;
  const onboardingUrl = onboarding?.createAppUrl || '';
  const selectedTargetObj =
    targetsAccountId === accountId
      ? targets.find((t) => t.id === effectiveChannelId) || null
      : null;
  const selectedAccountGap = selectedAccount ? channelScopeGaps?.[selectedAccount.id] || null : null;
  const effectiveScopeGap: SlackScopeGap | null =
    selectedAccountGap ||
    (createTargetScopeMissing
      ? {
          missing: [createTargetScopeMissing],
          uses: ['创建或管理专属私有频道'],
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
      oauthWaiting && editing !== 'bot' && (view === 'manage' || view === 'permissions');
    if (
      effectiveScopeGap ||
      isScopeOauthWaiting ||
      upgradeFactoryReauth ||
      upgradeAppMissing ||
      upgradeManualApp
    ) {
      return { kind: 'scope', gap: effectiveScopeGap };
    }
    return null;
  }, [
    liveHealth,
    showManualChannel,
    selectedTargetObj,
    effectiveScopeGap,
    oauthWaiting,
    editing,
    view,
    upgradeFactoryReauth,
    upgradeAppMissing,
    upgradeManualApp,
  ]);

  return {
    subscription,
    appFactory,
    providerMeta,
    providerAccounts,
    selectedAccount,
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
    loadingTargets,
    channelId,
    channelName,
    effectiveChannelId,
    selectedTargetObj,
    manualChannelInput,
    setManualChannelInput,
    showManualChannel,
    setShowManualChannel,
    creatingPrivateChannel,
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

    triggerMode,
    setTriggerMode,
    keywordsCsv,
    setKeywordsCsv,
    notifyOnEscalation,
    setNotifyOnEscalation,

    accountAvatars,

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
    selectChannel,
    handleSelectExistingAccount,
    handleSaveManualAccount,
    handleDeleteAccount,
    handleSaveAppFactory,
    handleSaveRedirectUri,
    handleCreateSlackBotApp,
    copyAuthLink,
    handleCancelOAuth,
    handleSaveInlineRefreshToken,
    handleUpgradeScopes,
    handleJoinChannel,
    handleCreatePrivateChannel,
    handleCopyInvite,
    applyTransport,
    applyPollInterval,
    handleEnable,
    handleDisconnect,
    handleTestSend,
  };
}

export type SlackChannelController = ReturnType<typeof useSlackChannelController>;
