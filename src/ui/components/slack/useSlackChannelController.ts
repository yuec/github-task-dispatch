import * as React from 'react';
import type {
  ChannelAccountConfig,
  ChannelTarget,
  SlackOAuthStatus,
} from '@/types';
import { getControlChannelHealth } from '@/lib/status';
import { splitCsv } from '@/lib/utils';
import type {
  CreatedManualApp,
  FallbackFromChannelState,
  NameTakenState,
  SlackChannelDialogProps,
  SlackDialogFocus,
  SlackErrorArea,
  SlackSettingsRow,
  SlackTopIssue,
  SlackUserAuthGuideInfo,
  UpgradeAppMissing,
  UpgradeFactoryReauth,
  UpgradeManualApp,
  WorkspaceUserOption,
} from './types';
import {
  DEFAULT_OAUTH_REDIRECT_URI,
  EMPTY_ERRORS,
  buildAccountBindingsMap,
  clampChannelPollInterval,
  computeTopIssue,
  matchesOAuthSubscription,
  previewControlChannelName,
  resolveActiveFeedbackArea,
  resolveEffectiveScopeGap,
  resolveInitialEditingRow,
  resolveSlackAccountTransportMode,
  validateBotNameLocal,
} from './slackHelpers';
import { useSlackConfigPersistence } from './useSlackConfigPersistence';
import { useSlackChannelPicker } from './useSlackChannelPicker';
import { useSlackBotConnection } from './useSlackBotConnection';

export {
  DEFAULT_OAUTH_REDIRECT_URI,
  clampChannelPollInterval,
  previewControlChannelName,
  validateBotNameLocal,
};

export function useSlackChannelController({
  subscription,
  allSubscriptions = [],
  providers,
  accounts,
  accountAvatars = {},
  appFactory: factoryCatalog = null,
  channelScopeGaps = {},
  channelUserAuth = {},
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
  const [createTargetScopeMissing, setCreateTargetScopeMissing] = React.useState<string>('');
  const [joinTargetScopeMissing, setJoinTargetScopeMissing] = React.useState<string>('');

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

  const factoryWorkspaces = factoryCatalog?.workspaces || [];
  const creatingBot = (view === 'setup' && setupStep === 0) || (view === 'manage' && editing === 'bot');
  const accountForScope = creatingBot ? subscription?.humanChannel?.accountId : accountId;
  const boundTeam = accounts.find((a) => a.id === accountForScope)?.workspaceId?.trim().toUpperCase() || '';
  const soleTeam = factoryWorkspaces.length === 1 ? factoryWorkspaces[0].teamId : '';
  const workspaceValue = (creatingBot && workspaceChoice) || boundTeam || soleTeam;
  const workspaceRequired = factoryWorkspaces.length > 1 && !workspaceValue;
  const appFactory = factoryWorkspaces.length || workspaceValue === 'new'
    ? factoryWorkspaces.find((w) => w.teamId === workspaceValue) || null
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
    const initialMode = resolveSlackAccountTransportMode(initialAcct);
    const initialFocus = latestFocusRef.current;

    setView(
      initialFocus === 'permissions' && nextAcctId
        ? 'permissions'
        : isConfigured
          ? 'manage'
          : 'setup'
    );
    setSetupStep(initialFocus === 'channel' && nextAcctId ? 1 : 0);
    setEditing(resolveInitialEditingRow(isConfigured, initialFocus));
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

  const accountBindingsMap = React.useMemo(
    () => buildAccountBindingsMap(allSubscriptions, subscription),
    [allSubscriptions, subscription]
  );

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
      setAccountId(firstAcct.id);
      accountIdRef.current = firstAcct.id;
      setTransportMode(resolveSlackAccountTransportMode(firstAcct));
      setAppToken('');
    }
  }, [providerAccounts, accountId]);

  const effectiveChannelId = showManualChannel
    ? manualChannelInput.trim()
    : channelId.trim() || manualChannelInput.trim();

  const selectedTargetObj =
    targetsLoadedForAccount === accountId
      ? targets.find((t) => t.id === effectiveChannelId) || null
      : null;

  const {
    openExternalUrl,
    openHref,
    applyConfig,
    flushPendingKeywords,
    applyTransport,
    applyPollInterval,
    handleEnable,
    handleDisconnect,
    handleTestSend,
  } = useSlackConfigPersistence({
    subscriptionRef,
    accountIdRef,
    stagedAccountIdRef,
    channelIdRef,
    channelNameRef,
    manualChannelInputRef,
    showManualChannelRef,
    triggerModeRef,
    keywordsCsvRef,
    notifyOnEscalationRef,
    targetsRef,
    viewRef,
    pendingDowngradeNoticeRef,
    setAccountId,
    setStagedAccountId,
    setChannelId,
    setChannelName,
    setManualChannelInput,
    setTriggerMode,
    setKeywordsCsv,
    setNotifyOnEscalation,
    setSaving,
    setTesting,
    setAppToken,
    setPollIntervalSecInput,
    selectedAccount,
    transportMode,
    appToken,
    pollIntervalSecInput,
    channelPollIntervalSec,
    targets,
    effectiveChannelId,
    setError,
    showNotice,
    callUiTool,
    onStateUpdated,
    onOpenExternalUrl,
    onClose,
    onSaved,
  });

  const {
    loadTargets,
    selectChannel,
    handleCheckInvisibleChannel,
    handleJoinChannel,
    cancelInviteSelection,
    handleCreatePrivateChannel,
    handleCopyInvite,
  } = useSlackChannelPicker({
    subscriptionRef,
    accountIdRef,
    stagedAccountIdRef,
    channelIdRef,
    channelNameRef,
    manualChannelInputRef,
    showManualChannelRef,
    triggerModeRef,
    targetsRef,
    targetsLoadedForAccountRef,
    targetsInFlightRef,
    targetsGenRef,
    viewRef,
    setupStepRef,
    editingRef,
    accountId,
    effectiveChannelId,
    triggerTouched,
    pendingInviteChannelName,
    pendingInviteIsDefault,
    selectedTargetObj,
    setTargets,
    setTargetsLoadedForAccount,
    setLoadingTargets,
    setChannelId,
    setChannelName,
    setManualChannelInput,
    setShowManualChannel,
    setManualChannelConfirmed,
    setTriggerMode,
    setJoiningChannel,
    setJoinTargetScopeMissing,
    setCreateTargetScopeMissing,
    setCreatingPrivateChannel,
    setNameTakenState,
    setFallbackFromChannel,
    setNeedsInviteSelection,
    setPendingInviteChannelName,
    setPendingInviteIsDefault,
    setWorkspaceUsers,
    setSelectedInviteUserIds,
    setManualInviteUserIdsInput,
    setCopiedInvite,
    applyConfig,
    setError,
    showNotice,
    callUiTool,
    onStateUpdated,
  });

  const {
    handleSelectExistingAccount,
    switchManageAccount,
    cancelStagedAccountSwitch,
    processOAuthPollResult,
    handleSaveManualAccount,
    handleDeleteAccount,
    handleSaveAppFactory,
    handleSaveRedirectUri,
    handleCreateSlackBotApp,
    cancelCreatedManualApp,
    copyAuthLink,
    handleCancelOAuth,
    applyUpgradeScopeFallback,
  } = useSlackBotConnection({
    subscriptionRef,
    accountIdRef,
    stagedAccountIdRef,
    channelIdRef,
    channelNameRef,
    manualChannelInputRef,
    showManualChannelRef,
    targetsRef,
    targetsLoadedForAccountRef,
    viewRef,
    setupStepRef,
    editingRef,
    pendingDowngradeNoticeRef,
    providerMeta,
    providerAccounts,
    selectedAccount,
    accountLabel,
    credValues,
    transportMode,
    appFactory,
    workspaceValue,
    workspaceRequired,
    factoryTeamId,
    factoryTokenInput,
    editingFactoryToken,
    factoryUriInput,
    botNameInput,
    accountScope,
    upgradeManualApp,
    setView,
    setSetupStep,
    setEditing,
    setBotMode,
    setAccountId,
    setStagedAccountId,
    setWorkspaceChoice,
    setFactoryTokenInput,
    setEditingFactoryToken,
    setSavingFactory,
    setFactoryUriInput,
    setCreatingApp,
    setTransportMode,
    setAppToken,
    setCredValues,
    setAccountLabel,
    setVerifying,
    setCreatedManualApp,
    setCreatedBotTokenInput,
    setOauthStatus,
    setDuplicateBotAccount,
    setUpgradeManualApp,
    setUpgradeFactoryReauth,
    setUpgradeAppMissing,
    setInlineRefreshTokenInput,
    setInlineRefreshTokenError,
    setUpgradeBotTokenInput,
    setUpgradeAppTokenInput,
    setNameTakenState,
    setFallbackFromChannel,
    setNeedsInviteSelection,
    setPendingInviteChannelName,
    setPendingInviteIsDefault,
    setManualChannelConfirmed,
    setCreateTargetScopeMissing,
    setJoinTargetScopeMissing,
    setTargets,
    setTargetsLoadedForAccount,
    setChannelId,
    setChannelName,
    setManualChannelInput,
    setShowManualChannel,
    loadTargets,
    applyConfig,
    setError,
    showNotice,
    callUiTool,
    onStateUpdated,
    onOpenExternalUrl,
  });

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
        processOAuthPollResult(scopedStatus);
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

  const handleSaveInlineRefreshToken = async (targetAreaOverride?: SlackErrorArea) => {
    const cleanToken = inlineRefreshTokenInput.trim();
    if (!cleanToken) return;
    const targetArea: SlackErrorArea =
      targetAreaOverride ||
      resolveActiveFeedbackArea(viewRef.current, setupStepRef.current, editingRef.current);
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
    const targetArea: SlackErrorArea = resolveActiveFeedbackArea(
      viewRef.current,
      setupStepRef.current,
      editingRef.current
    );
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
      applyUpgradeScopeFallback(res, selectedAccount, targetArea);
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

  const savedKeywords = subscription?.humanChannel?.triggerKeywords || [];
  const keywordsDirty =
    view === 'manage' &&
    triggerMode === 'keyword' &&
    splitCsv(keywordsCsv).join('\n') !== savedKeywords.join('\n');

  const onboarding = providerMeta?.onboarding || null;
  const onboardingUrl = onboarding?.createAppUrl || '';
  const selectedAccountGap = selectedAccount ? channelScopeGaps?.[selectedAccount.id] || null : null;
  const effectiveScopeGap = resolveEffectiveScopeGap(
    selectedAccountGap,
    createTargetScopeMissing,
    joinTargetScopeMissing
  );
  const botNameError = botNameInput.trim() ? validateBotNameLocal(botNameInput) : '';
  const resolvedPollSec = clampChannelPollInterval(pollIntervalSecInput, channelPollIntervalSec);

  const liveHealth = React.useMemo(
    () =>
      subscription
        ? getControlChannelHealth(subscription, channelCursors, channelRuntimeStatus, accounts)
        : null,
    [subscription, channelCursors, channelRuntimeStatus, accounts]
  );

  const [userAuthBusy, setUserAuthBusy] = React.useState(false);
  const [userAuthGuide, setUserAuthGuide] = React.useState<SlackUserAuthGuideInfo | null>(null);
  const resolvedUserAuthTeamId =
    selectedAccount?.workspaceId?.trim().toUpperCase() || boundTeam || factoryTeamId || '';
  const workspaceUserAuth = resolvedUserAuthTeamId
    ? channelUserAuth[resolvedUserAuthTeamId] || null
    : null;

  React.useEffect(() => {
    setUserAuthGuide(null);
  }, [subscriptionId, selectedAccount?.id]);

  React.useEffect(() => {
    if (workspaceUserAuth?.authorized) {
      setUserAuthGuide(null);
    }
  }, [workspaceUserAuth?.authorized]);

  const handleStartUserOAuth = async () => {
    if (userAuthBusy) return;
    setUserAuthBusy(true);
    setError('general', '');
    setUserAuthGuide(null);
    try {
      const res = await callUiTool('ui_channel_start_user_oauth', {
        ...(subscriptionId ? { subscriptionId } : {}),
        ...(selectedAccount?.id ? { accountId: selectedAccount.id } : {}),
        ...(resolvedUserAuthTeamId ? { teamId: resolvedUserAuthTeamId } : {}),
        autoOpenBrowser: true,
      });
      if (res?.state) onStateUpdated(res.state);
      if (res?.mode === 'oauth' && res?.oauthStatus) {
        setOauthStatus(res.oauthStatus as SlackOAuthStatus);
        if (!res.browserOpened && res.oauthStatus?.authorizeUrl) {
          await openExternalUrl(String(res.oauthStatus.authorizeUrl));
        }
        return;
      }
      if (res?.ok === false && res?.mode === 'missing_credentials') {
        setUserAuthGuide({
          appId: String(res.appId || ''),
          teamId: String(res.teamId || resolvedUserAuthTeamId || ''),
          factoryConfigured: Boolean(res.factoryConfigured),
          scopesUpdated: Boolean(res.scopesUpdated),
          installPageUrl: String(res.installPageUrl || ''),
          generalPageUrl: String(res.generalPageUrl || ''),
          error: String(res.error || ''),
        });
        return;
      }
      if (res?.ok === false) {
        setError('general', String(res.error || res.errorMessage || '启动个人 Slack 授权失败'));
      }
    } catch (err: any) {
      setError('general', String(err?.message || '启动个人 Slack 授权失败'));
    } finally {
      setUserAuthBusy(false);
    }
  };

  const handleUserTokenAuthorized = (res: any) => {
    setUserAuthGuide(null);
    setError('general', '');
    showNotice(
      'general',
      res?.warning ||
        `已授权个人 Slack 身份: ${res?.displayName || res?.userId || '个人账号'}`
    );
  };

  const handleUserOAuthStarted = (nextOAuth: SlackOAuthStatus) => {
    setUserAuthGuide(null);
    setError('general', '');
    setOauthStatus(nextOAuth);
  };

  const handleDisconnectUserOAuth = async () => {
    if (userAuthBusy) return;
    setUserAuthBusy(true);
    setError('general', '');
    setUserAuthGuide(null);
    try {
      const res = await callUiTool('ui_channel_disconnect_user_oauth', {
        ...(subscriptionId ? { subscriptionId } : {}),
        ...(selectedAccount?.id ? { accountId: selectedAccount.id } : {}),
        ...(resolvedUserAuthTeamId ? { teamId: resolvedUserAuthTeamId } : {}),
      });
      if (res?.state) onStateUpdated(res.state);
      showNotice('general', '已撤销当前工作区的个人 Slack 授权');
    } catch (err: any) {
      setError('general', String(err?.message || '撤销个人 Slack 授权失败'));
    } finally {
      setUserAuthBusy(false);
    }
  };

  const topIssue: SlackTopIssue | null = React.useMemo(
    () =>
      computeTopIssue({
        liveHealth,
        showManualChannel,
        selectedTargetObj,
        effectiveScopeGap,
        oauthWaiting,
        oauthExistingAccountRecordId: oauthStatus?.existingAccountRecordId,
        editing,
        view,
        upgradeFactoryReauth,
        upgradeAppMissing,
        upgradeManualApp,
        appFactory,
      }),
    [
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
      appFactory,
    ]
  );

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
    workspaceUserAuth,
    userAuthBusy,
    userAuthGuide,
    setUserAuthGuide,
    handleStartUserOAuth,
    handleUserTokenAuthorized,
    handleUserOAuthStarted,
    handleDisconnectUserOAuth,
  };
}

export type SlackChannelController = ReturnType<typeof useSlackChannelController>;
