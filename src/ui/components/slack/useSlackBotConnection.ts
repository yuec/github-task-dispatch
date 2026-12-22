import * as React from 'react';
import type {
  ChannelAccountConfig,
  ChannelProviderMeta,
  ChannelTarget,
  SlackAppFactorySummary,
  SlackOAuthStatus,
  SubscriptionConfig,
} from '@/types';
import { copyTextToClipboard } from '@/lib/utils';
import type {
  CreatedManualApp,
  FallbackFromChannelState,
  NameTakenState,
  SlackErrorArea,
  SlackSettingsRow,
  UpgradeAppMissing,
  UpgradeFactoryReauth,
  UpgradeManualApp,
} from './types';
import type { ConfigOverrides } from './useSlackConfigPersistence';
import {
  resolveActiveFeedbackArea,
  resolveManualAccountErrorArea,
  resolveSlackAccountTransportMode,
  validateBotNameLocal,
} from './slackHelpers';

export interface UseSlackBotConnectionParams {
  subscriptionRef: React.MutableRefObject<SubscriptionConfig | null>;
  accountIdRef: React.MutableRefObject<string>;
  stagedAccountIdRef: React.MutableRefObject<string>;
  channelIdRef: React.MutableRefObject<string>;
  channelNameRef: React.MutableRefObject<string>;
  manualChannelInputRef: React.MutableRefObject<string>;
  showManualChannelRef: React.MutableRefObject<boolean>;
  targetsRef: React.MutableRefObject<ChannelTarget[]>;
  targetsLoadedForAccountRef: React.MutableRefObject<string>;
  viewRef: React.MutableRefObject<'setup' | 'manage' | 'permissions'>;
  setupStepRef: React.MutableRefObject<0 | 1>;
  editingRef: React.MutableRefObject<SlackSettingsRow | null>;
  pendingDowngradeNoticeRef: React.MutableRefObject<string>;

  providerMeta: ChannelProviderMeta | null;
  providerAccounts: ChannelAccountConfig[];
  selectedAccount: ChannelAccountConfig | null;
  accountLabel: string;
  credValues: Record<string, string>;
  transportMode: 'polling' | 'socket';
  appFactory: SlackAppFactorySummary | null;
  workspaceValue: string;
  workspaceRequired: boolean;
  factoryTeamId: string;
  factoryTokenInput: string;
  editingFactoryToken: boolean;
  factoryUriInput: string;
  botNameInput: string;
  accountScope: Record<string, string>;
  upgradeManualApp: UpgradeManualApp | null;

  setView: React.Dispatch<React.SetStateAction<'setup' | 'manage' | 'permissions'>>;
  setSetupStep: React.Dispatch<React.SetStateAction<0 | 1>>;
  setEditing: React.Dispatch<React.SetStateAction<SlackSettingsRow | null>>;
  setBotMode: React.Dispatch<React.SetStateAction<'auto' | 'manual'>>;
  setAccountId: React.Dispatch<React.SetStateAction<string>>;
  setStagedAccountId: React.Dispatch<React.SetStateAction<string>>;
  setWorkspaceChoice: React.Dispatch<React.SetStateAction<string>>;
  setFactoryTokenInput: React.Dispatch<React.SetStateAction<string>>;
  setEditingFactoryToken: React.Dispatch<React.SetStateAction<boolean>>;
  setSavingFactory: React.Dispatch<React.SetStateAction<boolean>>;
  setFactoryUriInput: React.Dispatch<React.SetStateAction<string>>;
  setCreatingApp: React.Dispatch<React.SetStateAction<boolean>>;
  setTransportMode: React.Dispatch<React.SetStateAction<'polling' | 'socket'>>;
  setAppToken: React.Dispatch<React.SetStateAction<string>>;
  setCredValues: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  setAccountLabel: React.Dispatch<React.SetStateAction<string>>;
  setVerifying: React.Dispatch<React.SetStateAction<boolean>>;
  setCreatedManualApp: React.Dispatch<React.SetStateAction<CreatedManualApp | null>>;
  setCreatedBotTokenInput: React.Dispatch<React.SetStateAction<string>>;
  setOauthStatus: React.Dispatch<React.SetStateAction<SlackOAuthStatus | null>>;
  setDuplicateBotAccount: React.Dispatch<React.SetStateAction<ChannelAccountConfig | null>>;
  setUpgradeManualApp: React.Dispatch<React.SetStateAction<UpgradeManualApp | null>>;
  setUpgradeFactoryReauth: React.Dispatch<React.SetStateAction<UpgradeFactoryReauth | null>>;
  setUpgradeAppMissing: React.Dispatch<React.SetStateAction<UpgradeAppMissing | null>>;
  setInlineRefreshTokenInput: React.Dispatch<React.SetStateAction<string>>;
  setInlineRefreshTokenError: React.Dispatch<React.SetStateAction<string>>;
  setUpgradeBotTokenInput: React.Dispatch<React.SetStateAction<string>>;
  setUpgradeAppTokenInput: React.Dispatch<React.SetStateAction<string>>;
  setNameTakenState: React.Dispatch<React.SetStateAction<NameTakenState | null>>;
  setFallbackFromChannel: React.Dispatch<React.SetStateAction<FallbackFromChannelState | null>>;
  setNeedsInviteSelection: React.Dispatch<React.SetStateAction<boolean>>;
  setPendingInviteChannelName: React.Dispatch<React.SetStateAction<string>>;
  setPendingInviteIsDefault: React.Dispatch<React.SetStateAction<boolean>>;
  setManualChannelConfirmed: React.Dispatch<React.SetStateAction<boolean>>;
  setCreateTargetScopeMissing: React.Dispatch<React.SetStateAction<string>>;
  setJoinTargetScopeMissing: React.Dispatch<React.SetStateAction<string>>;
  setTargets: React.Dispatch<React.SetStateAction<ChannelTarget[]>>;
  setTargetsLoadedForAccount: React.Dispatch<React.SetStateAction<string>>;
  setChannelId: React.Dispatch<React.SetStateAction<string>>;
  setChannelName: React.Dispatch<React.SetStateAction<string>>;
  setManualChannelInput: React.Dispatch<React.SetStateAction<string>>;
  setShowManualChannel: React.Dispatch<React.SetStateAction<boolean>>;

  loadTargets: (acctId: string, opts?: { force?: boolean }) => Promise<ChannelTarget[]>;
  applyConfig: (overrides: ConfigOverrides) => Promise<boolean>;
  setError: (area: SlackErrorArea, msg: string) => void;
  showNotice: (area: SlackErrorArea, text: string) => void;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (nextState: any) => void;
  onOpenExternalUrl?: (url: string) => void | Promise<unknown>;
}

export function useSlackBotConnection(params: UseSlackBotConnectionParams) {
  const {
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
  } = params;

  const clearDraftConnectionState = () => {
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
  };

  const handleSelectExistingAccount = (nextAcctId: string) => {
    setAccountId(nextAcctId);
    setWorkspaceChoice('');
    setFactoryTokenInput('');
    setEditingFactoryToken(false);
    accountIdRef.current = nextAcctId;
    const nextAcct = providerAccounts.find((a) => a.id === nextAcctId) || null;
    setTransportMode(resolveSlackAccountTransportMode(nextAcct));
    setAppToken('');
    clearDraftConnectionState();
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
      ? resolveSlackAccountTransportMode(prevAccountObj)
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

  const handleSelectExistingAccountRef = React.useRef(handleSelectExistingAccount);
  handleSelectExistingAccountRef.current = handleSelectExistingAccount;
  const switchManageAccountRef = React.useRef(switchManageAccount);
  switchManageAccountRef.current = switchManageAccount;
  const showNoticeRef = React.useRef(showNotice);
  showNoticeRef.current = showNotice;
  const setErrorRef = React.useRef(setError);
  setErrorRef.current = setError;

  const processOAuthPollResult = React.useCallback((scopedStatus: SlackOAuthStatus) => {
    if (scopedStatus.authKind === 'user') {
      if (scopedStatus.status === 'succeeded') {
        showNoticeRef.current(
          'general',
          `已授权个人 Slack 身份: ${scopedStatus.displayName || scopedStatus.userId || '个人账号'}`
        );
      } else if (scopedStatus.status === 'failed' || scopedStatus.status === 'expired') {
        setErrorRef.current('general', scopedStatus.error || '个人 Slack 授权未完成，请重试');
      }
      return;
    }

    const isScopeUpgrade = Boolean(scopedStatus.existingAccountRecordId);
    const activeArea = resolveActiveFeedbackArea(
      viewRef.current,
      setupStepRef.current,
      editingRef.current
    );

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
  }, []);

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

    const targetArea = resolveManualAccountErrorArea(
      viewRef.current,
      setupStepRef.current,
      editingRef.current,
      Boolean(upgradeManualApp),
      overrides?.area
    );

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
        clearDraftConnectionState();
        setCredValues({});
        setAccountLabel('');
        setTransportMode(savedMode);
        setAppToken('');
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
        ...(workspaceValue === 'new'
          ? { newWorkspace: true }
          : factoryTeamId
            ? { teamId: factoryTeamId }
            : {}),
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
    const area = resolveActiveFeedbackArea(
      viewRef.current,
      setupStepRef.current,
      editingRef.current
    );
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

  const applyUpgradeScopeFallback = (
    res: any,
    acct: ChannelAccountConfig,
    targetArea: SlackErrorArea
  ) => {
    if (res?.mode === 'factory_reauth_required') {
      setOauthStatus(null);
      setUpgradeManualApp(null);
      setUpgradeAppMissing(null);
      setError(targetArea, '');
      setUpgradeFactoryReauth({
        appId: res?.appId || acct.appId || '',
        installPageUrl: res?.installPageUrl || '',
        addedScopes: Array.isArray(res?.addedScopes) ? res.addedScopes : [],
        errorMessage:
          res?.errorMessage ||
          'Slack Refresh Token 无效或已被使用/吊销，请在 api.slack.com/apps 重新生成一对配置令牌',
      });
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
      return;
    }
    setUpgradeFactoryReauth(null);
    setInlineRefreshTokenInput('');
    setInlineRefreshTokenError('');
    setUpgradeManualApp(null);
    setUpgradeAppMissing(null);
    setOauthStatus(null);
    setUpgradeManualApp({
      appId: res?.appId || acct.appId || '',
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
  };

  return {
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
  };
}
