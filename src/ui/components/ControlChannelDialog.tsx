import * as React from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  KeyRound,
  MessageCircle,
  Plus,
  RefreshCw,
  Send,
  Settings2,
  ShieldAlert,
  Sparkles,
  Trash2,
  Unlink,
  UserPlus,
} from 'lucide-react';
import type {
  AppState,
  ChannelAccountConfig,
  ChannelCursorInfo,
  ChannelProviderMeta,
  ChannelRuntimeStatus,
  HumanChannelConfig,
  SlackAppFactorySummary,
  SlackOAuthStatus,
  SlackScopeGap,
  SubscriptionConfig,
} from '@/types';
import { getControlChannelHealth } from '@/lib/status';
import { cn, splitCsv } from '@/lib/utils';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioCard, RadioGroup } from '@/components/ui/radio-group';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const WIZARD_STEP_TITLES = [
  '选择沟通方式',
  '连接 Slack 机器人',
  '选择频道、规则与测试',
] as const;

const RESERVED_BOT_NAMES = new Set(['slack', 'slackbot', 'channel', 'here', 'everyone']);
const DEFAULT_OAUTH_REDIRECT_URI =
  'https://yuec.github.io/github-task-dispatch/oauth-callback.html';

interface TargetChannelItem {
  id: string;
  name: string;
  kind: string;
  isMember: boolean;
}

interface CreatedManualApp {
  appId: string;
  botName: string;
  socketMode: boolean;
  installPageUrl: string;
  socketTokenPageUrl: string;
}

interface UpgradeManualApp {
  appId: string;
  installPageUrl: string;
  factoryMissing?: boolean;
  addedScopes: string[];
}

interface ControlChannelDialogProps {
  subscription: SubscriptionConfig | null;
  providers: ChannelProviderMeta[];
  accounts: ChannelAccountConfig[];
  appFactory?: SlackAppFactorySummary | null;
  channelScopeGaps?: Record<string, SlackScopeGap>;
  initialOAuthStatus?: SlackOAuthStatus | null;
  channelCursors?: ChannelCursorInfo[];
  channelRuntimeStatus?: Record<string, ChannelRuntimeStatus>;
  channelPollIntervalSec?: number;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (nextState: AppState) => void;
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void;
  onClose: () => void;
  onSaved: (summary: string) => void;
}

function clampChannelPollInterval(val: string | number, fallback = 5): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return Math.max(3, Math.min(300, Math.round(fallback)));
  return Math.max(3, Math.min(300, Math.round(n)));
}

function validateBotNameLocal(raw: string): string {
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

export function ControlChannelDialog({
  subscription,
  providers,
  accounts,
  appFactory = null,
  channelScopeGaps = {},
  initialOAuthStatus = null,
  channelCursors = [],
  channelRuntimeStatus = {},
  channelPollIntervalSec = 5,
  callUiTool,
  onStateUpdated,
  onOpenExternalUrl,
  onClose,
  onSaved,
}: ControlChannelDialogProps) {
  const initialChannel = subscription?.humanChannel;

  const openHref = (e: React.MouseEvent<HTMLAnchorElement>, url: string) => {
    if (!url) return;
    e.preventDefault();
    if (onOpenExternalUrl) {
      void onOpenExternalUrl(url);
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };

  // Dual-mode state
  const [mode, setMode] = React.useState<'wizard' | 'manage'>('wizard');
  const [wizardStep, setWizardStep] = React.useState<0 | 1 | 2>(0);
  const [switchingAccount, setSwitchingAccount] = React.useState<boolean>(false);

  // Core config state
  const [selectedProvider, setSelectedProvider] = React.useState<string>('none');
  const [accountId, setAccountId] = React.useState<string>('');
  const [showNewAccount, setShowNewAccount] = React.useState<boolean>(false);
  const [connectTab, setConnectTab] = React.useState<'factory' | 'manual'>('factory');

  // Manual token connection state
  const [accountLabel, setAccountLabel] = React.useState<string>('');
  const [credValues, setCredValues] = React.useState<Record<string, string>>({});
  const [verifying, setVerifying] = React.useState<boolean>(false);

  // App Factory state (Refresh Token + Auto Create Bot + Optional OAuth)
  const [factoryTokenInput, setFactoryTokenInput] = React.useState<string>('');
  const [editingFactoryToken, setEditingFactoryToken] = React.useState<boolean>(false);
  const [savingFactory, setSavingFactory] = React.useState<boolean>(false);
  const [factoryUriInput, setFactoryUriInput] = React.useState<string>('');
  const [oauthRedirectOpen, setOauthRedirectOpen] = React.useState<boolean>(false);
  const [botNameInput, setBotNameInput] = React.useState<string>('Control');
  const [factorySocketMode, setFactorySocketMode] = React.useState<boolean>(false);
  const [creatingApp, setCreatingApp] = React.useState<boolean>(false);
  const [createdManualApp, setCreatedManualApp] = React.useState<CreatedManualApp | null>(null);
  const [createdBotTokenInput, setCreatedBotTokenInput] = React.useState<string>('');
  const [createdAppTokenInput, setCreatedAppTokenInput] = React.useState<string>('');
  const [oauthStatus, setOauthStatus] = React.useState<SlackOAuthStatus | null>(null);
  const [duplicateBotAccount, setDuplicateBotAccount] =
    React.useState<ChannelAccountConfig | null>(null);
  const [upgradingScopes, setUpgradingScopes] = React.useState<boolean>(false);
  const [upgradeManualApp, setUpgradeManualApp] = React.useState<UpgradeManualApp | null>(null);
  const [upgradeBotTokenInput, setUpgradeBotTokenInput] = React.useState<string>('');
  const [joiningChannel, setJoiningChannel] = React.useState<boolean>(false);
  const [copiedInvite, setCopiedInvite] = React.useState<boolean>(false);

  // Transport & polling state
  const [transportMode, setTransportMode] = React.useState<'polling' | 'socket'>('polling');
  const [appToken, setAppToken] = React.useState<string>('');
  const [pollIntervalSecInput, setPollIntervalSecInput] = React.useState<string>(
    String(clampChannelPollInterval(channelPollIntervalSec, 5))
  );
  const [advancedOpen, setAdvancedOpen] = React.useState<boolean>(false);
  const [manualManifestOpen, setManualManifestOpen] = React.useState<boolean>(false);

  // Target channel & trigger rules state
  const [targets, setTargets] = React.useState<TargetChannelItem[]>([]);
  const [loadingTargets, setLoadingTargets] = React.useState<boolean>(false);
  const [channelId, setChannelId] = React.useState<string>('');
  const [channelName, setChannelName] = React.useState<string>('');
  const [manualChannelInput, setManualChannelInput] = React.useState<string>('');
  const [showManualChannel, setShowManualChannel] = React.useState<boolean>(false);

  const [triggerMode, setTriggerMode] = React.useState<'mention' | 'keyword' | 'all'>('mention');
  const [keywordsCsv, setKeywordsCsv] = React.useState<string>('');
  const [notifyOnEscalation, setNotifyOnEscalation] = React.useState<boolean>(true);

  const [saving, setSaving] = React.useState<boolean>(false);
  const [testing, setTesting] = React.useState<boolean>(false);
  const [dialogError, setDialogError] = React.useState<string>('');
  const [dialogInfo, setDialogInfo] = React.useState<string>('');

  const latestAccountsRef = React.useRef(accounts);
  latestAccountsRef.current = accounts;
  const latestPollSecRef = React.useRef(channelPollIntervalSec);
  latestPollSecRef.current = channelPollIntervalSec;
  const latestAppFactoryRef = React.useRef(appFactory);
  latestAppFactoryRef.current = appFactory;
  const latestOAuthRef = React.useRef(initialOAuthStatus);
  latestOAuthRef.current = initialOAuthStatus;

  React.useEffect(() => {
    if (!subscription) return;
    const ch = subscription.humanChannel;
    const isConfigured = Boolean(ch?.enabled && ch?.provider && ch?.accountId && ch?.channelId);
    const prov = ch?.enabled && ch?.provider ? ch.provider : 'none';
    const nextAcctId = ch?.accountId || '';
    const curAccounts = latestAccountsRef.current;
    const initialAcct =
      curAccounts.find((a) => a.id === nextAcctId) ||
      (prov !== 'none' ? curAccounts.find((a) => a.provider === prov) : undefined) ||
      null;
    const initialMode = initialAcct?.transportMode === 'socket' ? 'socket' : 'polling';

    setMode(isConfigured ? 'manage' : 'wizard');
    setWizardStep(0);
    setSwitchingAccount(false);

    setSelectedProvider(prov);
    setAccountId(nextAcctId);
    setChannelId(ch?.channelId || '');
    setChannelName(ch?.channelName || '');
    setManualChannelInput(ch?.channelId || '');
    setTriggerMode(ch?.triggerMode || 'mention');
    setKeywordsCsv((ch?.triggerKeywords || []).join(', '));
    setNotifyOnEscalation(ch?.notifyOnEscalation !== false);
    setCredValues({});
    setAccountLabel('');
    setTransportMode(initialMode);
    setAppToken('');
    setPollIntervalSecInput(String(clampChannelPollInterval(latestPollSecRef.current, 5)));
    setAdvancedOpen(initialMode === 'socket');
    setShowNewAccount(false);
    setConnectTab('factory');
    setFactoryTokenInput('');
    setEditingFactoryToken(false);
    setFactoryUriInput(latestAppFactoryRef.current?.oauthRedirectUri || '');
    setOauthRedirectOpen(false);
    setBotNameInput('Control');
    setFactorySocketMode(false);
    setCreatedManualApp(null);
    setCreatedBotTokenInput('');
    setCreatedAppTokenInput('');
    setOauthStatus(latestOAuthRef.current || null);
    setDuplicateBotAccount(null);
    setUpgradeManualApp(null);
    setUpgradeBotTokenInput('');
    setJoiningChannel(false);
    setCopiedInvite(false);
    setManualManifestOpen(false);
    setShowManualChannel(false);
    setDialogError('');
    setDialogInfo('');
  }, [subscription]);

  const providerMeta = React.useMemo(
    () => providers.find((p) => p.id === selectedProvider) || providers[0] || null,
    [providers, selectedProvider]
  );

  const effectiveProviderId =
    selectedProvider !== 'none' ? selectedProvider : providerMeta?.id || 'slack';

  const providerAccounts = React.useMemo(
    () => accounts.filter((a) => a.provider === effectiveProviderId),
    [accounts, effectiveProviderId]
  );

  const selectedAccount = React.useMemo(
    () => providerAccounts.find((a) => a.id === accountId) || null,
    [providerAccounts, accountId]
  );

  React.useEffect(() => {
    if (selectedProvider === 'none') return;
    if (!accountId && providerAccounts.length > 0) {
      const firstAcct = providerAccounts[0];
      const nextMode = firstAcct.transportMode === 'socket' ? 'socket' : 'polling';
      setAccountId(firstAcct.id);
      setTransportMode(nextMode);
      setAppToken('');
      setAdvancedOpen(nextMode === 'socket');
      setShowNewAccount(false);
    } else if (providerAccounts.length === 0) {
      setShowNewAccount(true);
    }
  }, [selectedProvider, providerAccounts, accountId]);

  const loadTargets = React.useCallback(
    async (acctId: string) => {
      if (!acctId) {
        setTargets([]);
        return;
      }
      setLoadingTargets(true);
      try {
        const res = await callUiTool('ui_channel_list_targets', { accountId: acctId });
        const list = Array.isArray(res?.channels) ? res.channels : [];
        setTargets(list);
      } catch (err: any) {
        setTargets([]);
        setDialogError(err?.message || '读取频道列表失败，可先检查 Bot 权限或手动填写频道 ID');
      } finally {
        setLoadingTargets(false);
      }
    },
    [callUiTool]
  );

  React.useEffect(() => {
    if (selectedProvider !== 'none' && accountId && !showNewAccount) {
      void loadTargets(accountId);
    }
  }, [selectedProvider, accountId, showNewAccount, loadTargets]);

  // Poll local OAuth callback while waiting or exchanging
  const oauthWaiting =
    oauthStatus?.status === 'waiting' || oauthStatus?.status === 'exchanging';

  React.useEffect(() => {
    if (!subscription || !oauthWaiting) return;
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
          const updatedAcct = (res?.state?.config?.channelAccounts || []).find(
            (a: ChannelAccountConfig) => a.id === nextStatus.accountRecordId
          );
          const nextMode = updatedAcct?.transportMode === 'socket' ? 'socket' : 'polling';
          setAccountId(nextStatus.accountRecordId);
          setTransportMode(nextMode);
          setAppToken('');
          setAdvancedOpen(nextMode === 'socket');
          setShowNewAccount(false);
          setSwitchingAccount(false);
          setCreatedManualApp(null);
          setUpgradeManualApp(null);
          setUpgradeBotTokenInput('');
          setDuplicateBotAccount(null);
          setDialogError('');
          setDialogInfo(
            `授权成功: ${nextStatus.workspaceName || 'Slack'} (${nextStatus.accountName || nextStatus.botName})`
          );
          if (mode === 'wizard') {
            setWizardStep(2);
          }
        } else if (nextStatus.status === 'failed' || nextStatus.status === 'expired') {
          setDialogError(nextStatus.error || 'Slack OAuth 授权未完成，请重试');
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
  }, [subscription, oauthWaiting, callUiTool, onStateUpdated, mode]);

  const handleSelectExistingAccount = (nextAcctId: string) => {
    setAccountId(nextAcctId);
    const nextAcct = providerAccounts.find((a) => a.id === nextAcctId) || null;
    const nextMode = nextAcct?.transportMode === 'socket' ? 'socket' : 'polling';
    setTransportMode(nextMode);
    setAppToken('');
    setAdvancedOpen(nextMode === 'socket');
    setUpgradeManualApp(null);
    setUpgradeBotTokenInput('');
  };

  const handleToggleNewAccount = () => {
    setDialogError('');
    setDuplicateBotAccount(null);
    setUpgradeManualApp(null);
    setUpgradeBotTokenInput('');
    setShowNewAccount((prev) => {
      const next = !prev;
      if (next) {
        setTransportMode('polling');
        setAppToken('');
        setCreatedManualApp(null);
      } else if (selectedAccount) {
        const nextMode = selectedAccount.transportMode === 'socket' ? 'socket' : 'polling';
        setTransportMode(nextMode);
        setAppToken('');
      }
      return next;
    });
  };

  const handleSaveManualAccount = async (overrides?: {
    accountRecordId?: string;
    appId?: string;
    botToken?: string;
    appTokenOverride?: string;
    transport?: 'polling' | 'socket';
  }) => {
    if (!providerMeta) return;
    const existingForUpdate = overrides?.accountRecordId
      ? providerAccounts.find((a) => a.id === overrides.accountRecordId) || null
      : null;
    const modeToUse = overrides?.transport || transportMode;
    const rawAppToken = (overrides?.appTokenOverride ?? appToken).trim();
    if (modeToUse === 'socket') {
      if (!rawAppToken && !existingForUpdate?.hasAppToken) {
        setDialogError('Socket Mode 需要填写 App-Level Token (xapp-...)');
        return;
      }
      if (rawAppToken && !rawAppToken.startsWith('xapp-')) {
        setDialogError('App-Level Token 须以 xapp- 开头');
        return;
      }
    }

    const credsPayload: Record<string, string> = overrides?.botToken
      ? {
          botToken: overrides.botToken.trim(),
          ...(modeToUse === 'socket' && rawAppToken ? { appToken: rawAppToken } : {}),
        }
      : {
          ...credValues,
          ...(modeToUse === 'socket' && rawAppToken ? { appToken: rawAppToken } : {}),
        };

    setVerifying(true);
    setDialogError('');
    setDialogInfo('');
    try {
      const res = await callUiTool('ui_channel_save_account', {
        provider: providerMeta.id,
        ...(overrides?.accountRecordId ? { accountRecordId: overrides.accountRecordId } : {}),
        label: existingForUpdate ? existingForUpdate.label : accountLabel.trim(),
        appId: overrides?.appId || existingForUpdate?.appId || '',
        transportMode: modeToUse,
        credentials: credsPayload,
      });
      if (res?.state) onStateUpdated(res.state);
      const newAcctId = res?.account?.id || '';
      const savedMode = res?.account?.transportMode === 'socket' ? 'socket' : modeToUse;
      if (newAcctId) {
        setAccountId(newAcctId);
        setShowNewAccount(false);
        setSwitchingAccount(false);
        setCreatedManualApp(null);
        setCreatedBotTokenInput('');
        setCreatedAppTokenInput('');
        setUpgradeManualApp(null);
        setUpgradeBotTokenInput('');
        setDuplicateBotAccount(null);
        setCredValues({});
        setAppToken('');
        setAccountLabel('');
        setTransportMode(savedMode);
        setAdvancedOpen(savedMode === 'socket');
        setDialogInfo(
          `验证成功: ${res?.verifyResult?.workspaceName || ''} (${res?.verifyResult?.accountName || ''})`
        );
        if (mode === 'wizard') {
          setWizardStep(2);
        }
      }
    } catch (err: any) {
      setDialogError(err?.message || '凭证校验失败');
    } finally {
      setVerifying(false);
    }
  };

  const handleDeleteAccount = async (targetAcctId: string) => {
    setDialogError('');
    try {
      const res = await callUiTool('ui_channel_delete_account', { accountId: targetAcctId });
      if (res?.state) onStateUpdated(res.state);
      if (accountId === targetAcctId) {
        setAccountId('');
        setTargets([]);
      }
      setDialogInfo('已移除渠道凭证');
    } catch (err: any) {
      setDialogError(err?.message || '删除渠道账号失败');
    }
  };

  const handleSaveAppFactory = async (clear = false) => {
    setSavingFactory(true);
    setDialogError('');
    setDialogInfo('');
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
      setDialogInfo(
        clear
          ? '已清除 Slack App Factory 配置令牌'
          : '已验证并保存 Slack Refresh Token，可一键创建 Bot 应用'
      );
    } catch (err: any) {
      setDialogError(err?.message || '保存配置令牌失败');
    } finally {
      setSavingFactory(false);
    }
  };

  const handleSaveRedirectUri = async (overrideUri?: string) => {
    setSavingFactory(true);
    setDialogError('');
    setDialogInfo('');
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
        setDialogInfo('已切换为手动复制 Bot Token 安装模式');
      } else if (!nextUri) {
        setDialogInfo('已恢复默认一键 OAuth 授权（GitHub Pages 回调）');
      } else {
        setDialogInfo('已保存自定义 OAuth 回调地址');
      }
    } catch (err: any) {
      setDialogError(err?.message || '保存回调地址失败');
    } finally {
      setSavingFactory(false);
    }
  };

  const handleCreateSlackBotApp = async (allowDuplicate = false) => {
    const nameErr = validateBotNameLocal(botNameInput);
    if (nameErr) {
      setDialogError(nameErr);
      return;
    }
    setCreatingApp(true);
    setDialogError('');
    setDialogInfo('');
    try {
      const res = await callUiTool('ui_channel_create_slack_app', {
        botName: botNameInput.trim(),
        displayName: botNameInput.trim(),
        socketMode: factorySocketMode,
        label: accountLabel.trim(),
        allowDuplicate,
      });
      if (res?.state) onStateUpdated(res.state);
      if (res?.duplicate && res?.existingAccount) {
        setDuplicateBotAccount(res.existingAccount as ChannelAccountConfig);
        setDialogInfo('工作区中已有同名 Bot，可直接复用或继续创建新应用');
        return;
      }
      setDuplicateBotAccount(null);
      if (res?.mode === 'oauth' && res?.oauthStatus) {
        setCreatedManualApp(null);
        setOauthStatus(res.oauthStatus);
        if (res.oauthStatus.authorizeUrl && onOpenExternalUrl) {
          void onOpenExternalUrl(res.oauthStatus.authorizeUrl);
        }
        setDialogInfo(
          res?.reusedPending
            ? '已复用未完成的 Bot 应用，请在浏览器完成 Slack 授权'
            : 'Bot 应用已创建，已打开浏览器前往 Slack 授权（如未弹出请点击下方按钮）'
        );
      } else {
        setOauthStatus(null);
        setCreatedManualApp({
          appId: res?.appId || '',
          botName: res?.botName || botNameInput.trim(),
          socketMode: Boolean(res?.socketMode),
          installPageUrl: res?.installPageUrl || '',
          socketTokenPageUrl: res?.socketTokenPageUrl || '',
        });
        setCreatedBotTokenInput('');
        setCreatedAppTokenInput('');
        setDialogInfo(`Slack Bot 应用已创建 (${res?.appId || 'ok'})，安装后粘贴 Bot Token 即可完成`);
      }
    } catch (err: any) {
      setDialogError(err?.message || '自动创建 Slack Bot 失败');
    } finally {
      setCreatingApp(false);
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

  const handleUpgradeScopes = async () => {
    if (!selectedAccount) return;
    setUpgradingScopes(true);
    setDialogError('');
    setDialogInfo('');
    try {
      const res = await callUiTool('ui_channel_upgrade_slack_scopes', {
        accountId: selectedAccount.id,
      });
      if (res?.state) onStateUpdated(res.state);
      if (res?.mode === 'oauth' && res?.oauthStatus) {
        setUpgradeManualApp(null);
        setOauthStatus(res.oauthStatus);
        if (res.oauthStatus.authorizeUrl && onOpenExternalUrl) {
          void onOpenExternalUrl(res.oauthStatus.authorizeUrl);
        }
        setDialogInfo('已自动补全缺失权限，请在浏览器完成重新授权...');
      } else {
        setOauthStatus(null);
        setUpgradeManualApp({
          appId: res?.appId || selectedAccount.appId || '',
          installPageUrl: res?.installPageUrl || '',
          factoryMissing: Boolean(res?.factoryMissing),
          addedScopes: Array.isArray(res?.addedScopes) ? res.addedScopes : [],
        });
        setUpgradeBotTokenInput('');
        if (res?.installPageUrl && onOpenExternalUrl) {
          void onOpenExternalUrl(res.installPageUrl);
        }
        setDialogInfo(
          res?.factoryMissing
            ? '请在打开的 Slack 页面手动添加缺失权限并点击 Reinstall to Workspace，再粘贴新 Bot Token'
            : '已自动补全 Manifest 权限，请在打开的 Slack 页面点击 Reinstall to Workspace 后粘贴新 Bot Token'
        );
      }
    } catch (err: any) {
      setDialogError(err?.message || '自动补全权限失败');
    } finally {
      setUpgradingScopes(false);
    }
  };

  const handleJoinChannel = async () => {
    if (!accountId || !effectiveChannelId) return;
    setJoiningChannel(true);
    setDialogError('');
    try {
      await callUiTool('ui_channel_join_target', {
        accountId,
        channelId: effectiveChannelId,
      });
      await loadTargets(accountId);
      setDialogInfo(`Bot 已自动加入 #${selectedTargetObj?.name || effectiveChannelId}`);
    } catch (err: any) {
      setDialogError(err?.message || '自动加入频道失败，请尝试在 Slack 内执行 /invite');
    } finally {
      setJoiningChannel(false);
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

  const effectiveChannelId = showManualChannel
    ? manualChannelInput.trim()
    : channelId.trim() || manualChannelInput.trim();

  const buildPayload = (forceDisable = false): HumanChannelConfig => {
    const matched = targets.find((t) => t.id === effectiveChannelId);
    const active = !forceDisable && selectedProvider !== 'none' && Boolean(accountId) && Boolean(effectiveChannelId);
    return {
      enabled: active,
      provider: active ? selectedProvider : '',
      accountId: active ? accountId : '',
      channelId: active ? effectiveChannelId : '',
      channelName: active
        ? matched?.name || (effectiveChannelId === initialChannel?.channelId ? channelName : '')
        : '',
      triggerMode,
      triggerKeywords: triggerMode === 'keyword' ? splitCsv(keywordsCsv) : [],
      notifyOnEscalation,
      maxAutomatedHops: initialChannel?.maxAutomatedHops || 8,
    };
  };

  const persistConfiguration = async (forceDisable = false) => {
    if (!subscription) return null;
    const payload = buildPayload(forceDisable);
    const res = await callUiTool('ui_channel_configure_control', {
      subscriptionId: subscription.id,
      humanChannel: payload,
    });
    if (res?.state) onStateUpdated(res.state);
    return payload;
  };

  const handleSave = async () => {
    if (!subscription) return;
    const trimmedAppToken = appToken.trim();
    const editingExistingAccount =
      selectedProvider !== 'none' && !showNewAccount && Boolean(selectedAccount);
    const modeChanged =
      editingExistingAccount &&
      transportMode !== (selectedAccount?.transportMode || 'polling');
    const shouldUpdateAccount =
      editingExistingAccount && (modeChanged || trimmedAppToken.length > 0);

    if (shouldUpdateAccount) {
      if (transportMode === 'socket' && !selectedAccount?.hasAppToken && !trimmedAppToken) {
        setDialogError('切换为 Socket Mode 需要填写 App-Level Token (xapp-...)');
        return;
      }
      if (trimmedAppToken && !trimmedAppToken.startsWith('xapp-')) {
        setDialogError('App-Level Token 须以 xapp- 开头');
        return;
      }
    }

    setSaving(true);
    setDialogError('');
    try {
      if (shouldUpdateAccount && selectedAccount) {
        const acctRes = await callUiTool('ui_channel_save_account', {
          accountRecordId: selectedAccount.id,
          provider: selectedAccount.provider,
          label: selectedAccount.label,
          appId: selectedAccount.appId || '',
          transportMode,
          credentials: trimmedAppToken ? { appToken: trimmedAppToken } : {},
        });
        if (acctRes?.state) onStateUpdated(acctRes.state);
      }

      const baselinePoll = clampChannelPollInterval(channelPollIntervalSec, 5);
      const nextPollSec = clampChannelPollInterval(pollIntervalSecInput, baselinePoll);
      if (nextPollSec !== baselinePoll) {
        const toggleRes = await callUiTool('ui_toggle_dispatch', {
          channelPollIntervalSec: nextPollSec,
        });
        if (toggleRes?.state) onStateUpdated(toggleRes.state);
      }

      const payload = await persistConfiguration(false);
      if (!payload) return;
      onClose();
      onSaved(
        payload.enabled
          ? `已接入 ${payload.provider} 渠道 (${payload.channelName ? `#${payload.channelName}` : payload.channelId})`
          : 'Control 已切换为仅使用 Antigravity 本地对话'
      );
    } catch (err: any) {
      setDialogError(err?.message || '保存渠道配置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDisconnect = async () => {
    if (!subscription) return;
    setSaving(true);
    setDialogError('');
    try {
      await persistConfiguration(true);
      onClose();
      onSaved('已断开外部沟通渠道，Control 现仅在本地对话响应');
    } catch (err: any) {
      setDialogError(err?.message || '断开渠道失败');
    } finally {
      setSaving(false);
    }
  };

  const handleTestSend = async () => {
    if (!subscription) return;
    setTesting(true);
    setDialogError('');
    setDialogInfo('');
    try {
      const payload = await persistConfiguration(false);
      if (!payload?.enabled) {
        throw new Error('请先选择账号和目标频道');
      }
      const res = await callUiTool('ui_channel_test_send', {
        subscriptionId: subscription.id,
        channelId: payload.channelId,
      });
      setDialogInfo(`测试消息已发送成功 (ts: ${res?.messageId || 'ok'})`);
    } catch (err: any) {
      setDialogError(err?.message || '测试消息发送失败');
    } finally {
      setTesting(false);
    }
  };

  const canSave =
    !saving &&
    (selectedProvider === 'none' ||
      (!showNewAccount && Boolean(accountId) && Boolean(effectiveChannelId)));

  const onboarding = providerMeta?.onboarding || null;
  const onboardingUrl = onboarding
    ? transportMode === 'socket' && onboarding.socketCreateAppUrl
      ? onboarding.socketCreateAppUrl
      : onboarding.createAppUrl
    : '';
  const onboardingSteps = onboarding
    ? transportMode === 'socket' && onboarding.socketSteps?.length
      ? onboarding.socketSteps
      : onboarding.steps
    : [];

  const resolvedPollSec = clampChannelPollInterval(pollIntervalSecInput, channelPollIntervalSec);
  const selectedTargetObj = targets.find((t) => t.id === effectiveChannelId) || null;
  const selectedAccountGap = selectedAccount ? channelScopeGaps?.[selectedAccount.id] || null : null;
  const botNameError = botNameInput.trim() ? validateBotNameLocal(botNameInput) : '';

  const liveHealth = React.useMemo(
    () =>
      subscription
        ? getControlChannelHealth(subscription, channelCursors, channelRuntimeStatus, accounts)
        : null,
    [subscription, channelCursors, channelRuntimeStatus, accounts]
  );

  const renderScopeGapBanner = () => {
    if (!selectedAccount) return null;
    const showReauthWaiting = oauthWaiting && oauthStatus?.authorizeUrl && !showNewAccount;
    const showManualUpgrade =
      upgradeManualApp && (!upgradeManualApp.appId || upgradeManualApp.appId === selectedAccount.appId || !selectedAccount.appId);
    if (!selectedAccountGap && !showReauthWaiting && !showManualUpgrade) return null;

    return (
      <div className="space-y-2">
        {selectedAccountGap && (
          <Alert variant="warning">
            <ShieldAlert />
            <AlertDescription className="space-y-2">
              <div className="font-medium text-foreground">
                当前 Bot 缺少以下能力权限，可能影响部分功能：
              </div>
              {selectedAccountGap.uses.length > 0 && (
                <div className="text-[11px] leading-relaxed">
                  受影响能力: {selectedAccountGap.uses.join('、')}
                </div>
              )}
              <div className="font-mono text-[10px] text-muted-foreground">
                缺失 Scopes: {selectedAccountGap.missing.join(', ')}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <Button
                  type="button"
                  size="xs"
                  disabled={upgradingScopes}
                  onClick={() => void handleUpgradeScopes()}
                >
                  {upgradingScopes ? (
                    <>
                      <Spinner className="h-3 w-3" />
                      <span>补全中...</span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="h-3 w-3" />
                      <span>补全权限并重新授权</span>
                    </>
                  )}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        )}

        {showReauthWaiting && oauthStatus?.authorizeUrl && (
          <div className="space-y-2 rounded-md border border-indigo-500/30 bg-indigo-500/5 p-2.5">
            <div className="flex items-center gap-2 text-xs font-medium text-foreground">
              <Spinner className="h-3.5 w-3.5 text-indigo-500" />
              <span>等待你在浏览器完成重新授权...</span>
            </div>
            <div className="flex items-center gap-2">
              <a
                href={oauthStatus.authorizeUrl}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => openHref(e, oauthStatus.authorizeUrl)}
                className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span>打开 Slack 重新授权</span>
              </a>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => void handleCancelOAuth()}
              >
                取消
              </Button>
            </div>
          </div>
        )}

        {showManualUpgrade && upgradeManualApp && (
          <div className="space-y-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-2.5">
            <div className="text-[11px] font-medium text-foreground">
              {upgradeManualApp.factoryMissing
                ? '尚未配置 App Factory Refresh Token，请手动补充权限后重装：'
                : 'Manifest 权限已更新，请前往 Slack 重新安装并更新 Bot Token：'}
            </div>
            {upgradeManualApp.factoryMissing && upgradeManualApp.addedScopes.length > 0 && (
              <div className="font-mono text-[10px] text-muted-foreground">
                请补充 Bot Token Scopes: {upgradeManualApp.addedScopes.join(', ')}
              </div>
            )}
            {upgradeManualApp.installPageUrl && (
              <a
                href={upgradeManualApp.installPageUrl}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => openHref(e, upgradeManualApp.installPageUrl)}
                className="inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span>前往 Slack 点击 Reinstall to Workspace</span>
              </a>
            )}
            <div className="flex items-center gap-1.5">
              <Input
                type="password"
                value={upgradeBotTokenInput}
                onChange={(e) => setUpgradeBotTokenInput(e.target.value)}
                placeholder="粘贴重装后的新 Bot Token (xoxb-...)"
                className="flex-1 font-mono"
              />
              <Button
                type="button"
                size="xs"
                disabled={verifying || !upgradeBotTokenInput.trim()}
                onClick={() =>
                  void handleSaveManualAccount({
                    accountRecordId: selectedAccount.id,
                    appId: upgradeManualApp.appId || selectedAccount.appId,
                    botToken: upgradeBotTokenInput,
                    transport: selectedAccount.transportMode === 'socket' ? 'socket' : 'polling',
                  })
                }
              >
                {verifying ? '验证中...' : '更新'}
              </Button>
            </div>
          </div>
        )}
      </div>
    );
  };

  // Reusable Account Connect section (used by both Wizard Step 2 and Manage -> Switch Bot)
  const renderAccountConnectSection = () => {
    const showFactoryEditor = !appFactory?.configured || editingFactoryToken;

    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-foreground">
            {showNewAccount ? `新增 ${providerMeta?.name || 'Slack'} 机器人连接` : `选择已有 ${providerMeta?.name || 'Slack'} 账号`}
          </span>
          {providerAccounts.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={handleToggleNewAccount}
            >
              {showNewAccount ? (
                <>
                  <ArrowLeft className="h-3 w-3" />
                  <span>使用已有账号</span>
                </>
              ) : (
                <>
                  <Plus className="h-3 w-3" />
                  <span>连接新 Bot</span>
                </>
              )}
            </Button>
          )}
        </div>

        {!showNewAccount && providerAccounts.length > 0 ? (
          <div className="space-y-2.5">
            <div className="flex items-center gap-2">
              <Select value={accountId || undefined} onValueChange={handleSelectExistingAccount}>
                <SelectTrigger className="flex-1">
                  <SelectValue placeholder="选择已授权连接" />
                </SelectTrigger>
                <SelectContent>
                  {providerAccounts.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.label} ({a.tokenMask || a.accountName})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {accountId && (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="text-destructive"
                      title="移除该凭证"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>确认移除该渠道凭证？</AlertDialogTitle>
                      <AlertDialogDescription>
                        移除后当前账号绑定将失效，如需恢复需重新验证令牌。
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>取消</AlertDialogCancel>
                      <AlertDialogAction
                        variant="destructive"
                        onClick={() => void handleDeleteAccount(accountId)}
                      >
                        确认移除
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              )}
            </div>

            {selectedAccount && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2 text-[11px] text-muted-foreground">
                <span className="truncate">
                  工作区: <strong className="font-medium text-foreground">{selectedAccount.workspaceName || '-'}</strong> | 传输:{' '}
                  {selectedAccount.transportMode === 'socket' ? 'Socket Mode' : 'HTTP 轮询'}
                </span>
                {selectedAccount.appId && (
                  <a
                    href={`https://api.slack.com/apps/${selectedAccount.appId}/oauth`}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(e) =>
                      openHref(e, `https://api.slack.com/apps/${selectedAccount.appId}/oauth`)
                    }
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 text-primary hover:underline"
                  >
                    <span>App 设置</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            )}

            {renderScopeGapBanner()}
          </div>
        ) : (
          <Tabs
            value={connectTab}
            onValueChange={(v) => {
              setConnectTab(v as 'factory' | 'manual');
              setDialogError('');
            }}
            className="w-full"
          >
            <TabsList className="px-0">
              <TabsTrigger value="factory" className="flex-1">
                <Sparkles className="h-3 w-3" />
                <span>自动创建 Bot</span>
              </TabsTrigger>
              <TabsTrigger value="manual" className="flex-1">
                <KeyRound className="h-3 w-3" />
                <span>已有 Bot 接入</span>
              </TabsTrigger>
            </TabsList>

            <TabsContent value="factory" className="mt-3 space-y-3 overflow-visible">
              {/* Step A: App Factory Refresh Token */}
              <div className="space-y-2 rounded-lg border border-border bg-muted/25 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-medium text-foreground">
                    <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
                    <span>App Configuration Token</span>
                  </span>
                  {appFactory?.configured && !appFactory.authError && (
                    <Badge variant="success">已就绪</Badge>
                  )}
                  {appFactory?.authError && <Badge variant="destructive">已失效</Badge>}
                </div>

                {appFactory?.authError?.message && (
                  <Alert variant="destructive">
                    <AlertCircle />
                    <AlertDescription>{appFactory.authError.message}</AlertDescription>
                  </Alert>
                )}

                {showFactoryEditor ? (
                  <div className="space-y-2">
                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      配置工作区 App Configuration Refresh Token 后，即可全自动生成所需权限的 Control Bot（令牌自动轮换并加密保存于本地）。
                    </p>
                    <a
                      href={onboarding?.configTokensUrl || 'https://api.slack.com/apps'}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(e) =>
                        openHref(e, onboarding?.configTokensUrl || 'https://api.slack.com/apps')
                      }
                      className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                    >
                      <span>前往 api.slack.com/apps 页面底部 Generate Token</span>
                      <ExternalLink className="h-3 w-3" />
                    </a>
                    <Input
                      type="password"
                      value={factoryTokenInput}
                      onChange={(e) => setFactoryTokenInput(e.target.value)}
                      placeholder="粘贴 Refresh Token (xoxe-1-...)"
                      className="font-mono"
                    />
                    <div className="flex items-center justify-end gap-1.5">
                      {appFactory?.configured && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            setEditingFactoryToken(false);
                            setFactoryTokenInput('');
                          }}
                        >
                          取消
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="xs"
                        disabled={savingFactory || !factoryTokenInput.trim()}
                        onClick={() => void handleSaveAppFactory(false)}
                      >
                        {savingFactory ? '验证中...' : '验证并保存'}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="truncate font-mono text-muted-foreground">
                      Refresh Token: {appFactory?.refreshTokenMask || '已保存'}
                      {appFactory?.teamId ? ` (${appFactory.teamId})` : ''}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => setEditingFactoryToken(true)}
                      >
                        更换
                      </Button>
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            className="text-destructive"
                          >
                            清除
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>清除 App Factory 配置令牌？</AlertDialogTitle>
                            <AlertDialogDescription>
                              清除后不影响已接入的 Bot，但下次自动创建新 Bot 时需要重新填写 Refresh Token。
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>取消</AlertDialogCancel>
                            <AlertDialogAction
                              variant="destructive"
                              onClick={() => void handleSaveAppFactory(true)}
                            >
                              确认清除
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    </div>
                  </div>
                )}
              </div>

              {/* Step B: Auto-Create Slack Bot App */}
              {appFactory?.configured && (
                <div className="space-y-2.5 rounded-lg border border-border p-3">
                  <div className="space-y-1">
                    <Label htmlFor="factory-bot-name">Bot 英文名称</Label>
                    <Input
                      id="factory-bot-name"
                      value={botNameInput}
                      onChange={(e) => {
                        setBotNameInput(e.target.value);
                        setDuplicateBotAccount(null);
                      }}
                      placeholder="Control"
                    />
                    {botNameError ? (
                      <p className="text-[11px] text-destructive">{botNameError}</p>
                    ) : (
                      <p className="text-[11px] text-muted-foreground">
                        将自动写入所需 Scopes 与事件权限（支持英文、数字、-、_、.）。
                      </p>
                    )}
                  </div>

                  <div className="space-y-1">
                    <Label>接收消息方式</Label>
                    <Select
                      value={factorySocketMode ? 'socket' : 'polling'}
                      onValueChange={(v) => setFactorySocketMode(v === 'socket')}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="polling">HTTP 轮询（推荐，无需额外 App Token）</SelectItem>
                        <SelectItem value="socket">Socket Mode 实时长连接</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <Collapsible open={oauthRedirectOpen} onOpenChange={setOauthRedirectOpen}>
                    <CollapsibleTrigger asChild>
                      <button
                        type="button"
                        className="flex w-full cursor-pointer items-center justify-between rounded py-1 text-left text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        <span className="flex items-center gap-1">
                          {oauthRedirectOpen ? (
                            <ChevronDown className="h-3 w-3" />
                          ) : (
                            <ChevronRight className="h-3 w-3" />
                          )}
                          <span>
                            {appFactory.oauthRedirectUri
                              ? '授权方式: 免粘贴一键 OAuth（默认已启用）'
                              : '授权方式: 手动复制 Bot Token（已切换）'}
                          </span>
                        </span>
                        {appFactory.oauthRedirectUri ? (
                          <span className="text-[10px] text-emerald-600 dark:text-emerald-400">
                            一键授权
                          </span>
                        ) : (
                          <span className="text-[10px] text-muted-foreground">手动</span>
                        )}
                      </button>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      <div className="mt-1.5 space-y-2 rounded-md border border-border bg-muted/20 p-2.5">
                        <Input
                          value={factoryUriInput}
                          onChange={(e) => setFactoryUriInput(e.target.value)}
                          placeholder={DEFAULT_OAUTH_REDIRECT_URI}
                          className="font-mono text-[11px]"
                        />
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={savingFactory}
                            onClick={() =>
                              void handleSaveRedirectUri(appFactory.oauthRedirectUri ? 'manual' : '')
                            }
                          >
                            {appFactory.oauthRedirectUri ? '切换为手动复制安装' : '恢复默认一键授权'}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={savingFactory}
                            onClick={() => void handleSaveRedirectUri()}
                          >
                            保存地址
                          </Button>
                        </div>
                      </div>
                    </CollapsibleContent>
                  </Collapsible>

                  {duplicateBotAccount && (
                    <Alert variant="warning">
                      <AlertCircle />
                      <AlertDescription className="space-y-2">
                        <div>
                          工作区已存在同名 Bot「{duplicateBotAccount.accountName || duplicateBotAccount.label}」
                          {duplicateBotAccount.tokenMask ? ` (${duplicateBotAccount.tokenMask})` : ''}。
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            onClick={() => {
                              handleSelectExistingAccount(duplicateBotAccount.id);
                              setDuplicateBotAccount(null);
                              setShowNewAccount(false);
                              setSwitchingAccount(false);
                              setDialogInfo(
                                `已复用已有 Bot: ${duplicateBotAccount.label || duplicateBotAccount.accountName}`
                              );
                              if (mode === 'wizard') setWizardStep(2);
                            }}
                          >
                            直接复用该 Bot
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={creatingApp}
                            onClick={() => void handleCreateSlackBotApp(true)}
                          >
                            仍创建新 Bot
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => setDuplicateBotAccount(null)}
                          >
                            取消
                          </Button>
                        </div>
                      </AlertDescription>
                    </Alert>
                  )}

                  <Button
                    type="button"
                    size="sm"
                    className="w-full"
                    disabled={creatingApp || Boolean(botNameError)}
                    onClick={() => void handleCreateSlackBotApp(false)}
                  >
                    {creatingApp ? (
                      <>
                        <Spinner className="h-3.5 w-3.5" />
                        <span>正在通过 Manifest API 创建...</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>自动创建 Slack Bot</span>
                      </>
                    )}
                  </Button>

                  {/* OAuth waiting card */}
                  {oauthWaiting && oauthStatus?.authorizeUrl && (
                    <div className="space-y-2 rounded-md border border-indigo-500/30 bg-indigo-500/5 p-2.5">
                      <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                        <Spinner className="h-3.5 w-3.5 text-indigo-500" />
                        <span>Bot 应用已创建，等待你在浏览器完成授权...</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <a
                          href={oauthStatus.authorizeUrl}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(e) => openHref(e, oauthStatus.authorizeUrl)}
                          className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          <span>前往 Slack 一键授权</span>
                        </a>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => void handleCancelOAuth()}
                        >
                          取消
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Manual install follow-up after apps.manifest.create */}
                  {createdManualApp && (
                    <div className="space-y-2.5 rounded-md border border-emerald-500/30 bg-emerald-500/5 p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-foreground">
                          已创建应用: {createdManualApp.botName}
                        </span>
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {createdManualApp.appId}
                        </Badge>
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <a
                          href={createdManualApp.installPageUrl}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(e) => openHref(e, createdManualApp.installPageUrl)}
                          className="inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          <span>1. 打开 Slack 安装到工作区并复制 Bot Token</span>
                        </a>
                        {createdManualApp.socketMode && createdManualApp.socketTokenPageUrl && (
                          <a
                            href={createdManualApp.socketTokenPageUrl}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => openHref(e, createdManualApp.socketTokenPageUrl)}
                            className="inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                            <span>生成 App-Level Token (connections:write)</span>
                          </a>
                        )}
                      </div>

                      <div className="space-y-1.5">
                        <Input
                          type="password"
                          value={createdBotTokenInput}
                          onChange={(e) => setCreatedBotTokenInput(e.target.value)}
                          placeholder="2. 粘贴安装后生成的 Bot Token (xoxb-...)"
                          className="font-mono"
                        />
                        {createdManualApp.socketMode && (
                          <Input
                            type="password"
                            value={createdAppTokenInput}
                            onChange={(e) => setCreatedAppTokenInput(e.target.value)}
                            placeholder="粘贴 App-Level Token (xapp-...)"
                            className="font-mono"
                          />
                        )}
                        <div className="flex justify-end">
                          <Button
                            type="button"
                            size="xs"
                            disabled={verifying || !createdBotTokenInput.trim()}
                            onClick={() =>
                              void handleSaveManualAccount({
                                appId: createdManualApp.appId,
                                botToken: createdBotTokenInput,
                                appTokenOverride: createdManualApp.socketMode
                                  ? createdAppTokenInput
                                  : '',
                                transport: createdManualApp.socketMode ? 'socket' : 'polling',
                              })
                            }
                          >
                            {verifying ? '验证中...' : '验证并完成连接'}
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </TabsContent>

            <TabsContent value="manual" className="mt-3 space-y-3 overflow-visible">
              <div className="space-y-2.5 rounded-lg border border-border bg-muted/25 p-3">
                <div className="space-y-1">
                  <Label htmlFor="channel-account-label">连接备注名称 (可选)</Label>
                  <Input
                    id="channel-account-label"
                    value={accountLabel}
                    onChange={(e) => setAccountLabel(e.target.value)}
                    placeholder={`如: 工作区 ${providerMeta?.name || 'Slack'} 机器人`}
                  />
                </div>

                {(providerMeta?.credentialFields || [])
                  .filter((field) => field.key !== 'appToken')
                  .map((field) => (
                    <div key={field.key} className="space-y-1">
                      <Label htmlFor={`cred-${field.key}`}>{field.label}</Label>
                      <Input
                        id={`cred-${field.key}`}
                        type={field.type === 'password' ? 'password' : 'text'}
                        value={credValues[field.key] || ''}
                        onChange={(e) =>
                          setCredValues((prev) => ({ ...prev, [field.key]: e.target.value }))
                        }
                        placeholder={field.placeholder || ''}
                        className="font-mono"
                      />
                      {field.helpText && (
                        <p className="text-[11px] text-muted-foreground">{field.helpText}</p>
                      )}
                    </div>
                  ))}

                <div className="space-y-1">
                  <Label>传输模式</Label>
                  <Select
                    value={transportMode}
                    onValueChange={(v) => setTransportMode(v as 'polling' | 'socket')}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="polling">HTTP 轮询（默认）</SelectItem>
                      <SelectItem value="socket">Socket Mode 实时长连接</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {transportMode === 'socket' && (
                  <div className="space-y-1">
                    <Label htmlFor="manual-app-token">App-Level Token (xapp-...)</Label>
                    <Input
                      id="manual-app-token"
                      type="password"
                      value={appToken}
                      onChange={(e) => setAppToken(e.target.value)}
                      placeholder="xapp-..."
                      className="font-mono"
                    />
                  </div>
                )}

                {onboarding && onboardingUrl && (
                  <Collapsible open={manualManifestOpen} onOpenChange={setManualManifestOpen}>
                    <CollapsibleTrigger asChild>
                      <button
                        type="button"
                        className="flex w-full cursor-pointer items-center gap-1 py-1 text-left text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        {manualManifestOpen ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                        <span>还没有 Bot？用预设 Manifest 链接手动创建</span>
                      </button>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      <div className="mt-1.5 space-y-2 rounded-md border border-border bg-background p-2.5">
                        <a
                          href={onboardingUrl}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(e) => openHref(e, onboardingUrl)}
                          className="inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-[11px] font-medium text-foreground hover:bg-muted"
                        >
                          <ExternalLink className="h-3 w-3 shrink-0" />
                          <span>{onboarding.createAppLabel || '打开预填 Manifest 创建页'}</span>
                        </a>
                        {onboardingSteps.length > 0 && (
                          <ol className="list-decimal space-y-1 pl-4 text-[11px] leading-relaxed text-muted-foreground">
                            {onboardingSteps.map((s, idx) => (
                              <li key={idx}>{s}</li>
                            ))}
                          </ol>
                        )}
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                )}

                <div className="flex justify-end pt-1">
                  <Button
                    type="button"
                    size="sm"
                    disabled={verifying}
                    onClick={() => void handleSaveManualAccount()}
                  >
                    {verifying ? '验证中...' : '验证并连接'}
                  </Button>
                </div>
              </div>
            </TabsContent>
          </Tabs>
        )}
      </div>
    );
  };

  // Reusable Channel, Trigger Rules & Advanced Settings section
  const renderChannelAndRulesSection = () => (
    <div className="space-y-3.5">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <Label>目标频道 / 会话</Label>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="link"
              size="xs"
              className="h-auto p-0 text-[11px]"
              onClick={() => setShowManualChannel((v) => !v)}
            >
              {showManualChannel ? '改从列表选择' : '手动填写 ID'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              disabled={loadingTargets || !accountId}
              onClick={() => void loadTargets(accountId)}
              title="刷新频道列表"
            >
              <RefreshCw className={`h-3 w-3 ${loadingTargets ? 'animate-spin' : ''}`} />
            </Button>
          </div>
        </div>

        {!showManualChannel ? (
          <Select
            value={channelId || undefined}
            onValueChange={(val) => {
              setChannelId(val);
              const found = targets.find((t) => t.id === val);
              if (found) setChannelName(found.name);
            }}
            disabled={loadingTargets}
          >
            <SelectTrigger>
              <SelectValue
                placeholder={loadingTargets ? '正在拉取频道列表...' : '选择一个频道'}
              />
            </SelectTrigger>
            <SelectContent>
              {targets.map((t) => (
                <SelectItem key={t.id} value={t.id}>
                  #{t.name} {t.isMember ? '(已进群)' : '(未邀进群)'}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Input
            value={manualChannelInput}
            onChange={(e) => setManualChannelInput(e.target.value)}
            placeholder="填写频道 ID (如 C01234567)"
            className="font-mono"
          />
        )}

        {!showManualChannel && selectedTargetObj && !selectedTargetObj.isMember && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-2.5 py-2 text-[11px] text-amber-700 dark:text-amber-300">
            <span className="min-w-0 flex-1">
              {selectedTargetObj.kind === 'private_channel'
                ? `私有频道 #${selectedTargetObj.name} 需手动邀请: 在 Slack 发送 /invite @${selectedAccount?.accountName || 'Control'}`
                : `Bot 尚未加入公开频道 #${selectedTargetObj.name}，进群后方可收发消息`}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              {selectedTargetObj.kind !== 'private_channel' && (
                <Button
                  type="button"
                  size="xs"
                  disabled={joiningChannel || loadingTargets}
                  onClick={() => void handleJoinChannel()}
                >
                  <UserPlus className="h-3 w-3" />
                  <span>{joiningChannel ? '加入中...' : '一键加入频道'}</span>
                </Button>
              )}
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void handleCopyInvite(selectedAccount?.accountName || 'Control')}
              >
                {copiedInvite ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                <span>{copiedInvite ? '已复制' : '复制 /invite'}</span>
              </Button>
            </div>
          </div>
        )}
      </div>

      <div className="space-y-1.5">
        <Label>消息唤醒 Control 规则</Label>
        <Select
          value={triggerMode}
          onValueChange={(v) => setTriggerMode(v as 'mention' | 'keyword' | 'all')}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="mention">仅 @提及或私聊时唤醒（推荐）</SelectItem>
            <SelectItem value="keyword">包含关键词或 @提及时唤醒</SelectItem>
            <SelectItem value="all">频道内所有非机器人自身消息</SelectItem>
          </SelectContent>
        </Select>

        {triggerMode === 'keyword' && (
          <Input
            value={keywordsCsv}
            onChange={(e) => setKeywordsCsv(e.target.value)}
            placeholder="关键词 (逗号分隔，如: 阻塞, 审批, 发布)"
          />
        )}
      </div>

      <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5">
        <div className="space-y-0.5">
          <div className="font-medium">阻塞 / 审批提醒联动</div>
          <div className="text-[11px] text-muted-foreground">
            遇到 stage:blocked 或合并审批时提示 Control 同步向频道汇报
          </div>
        </div>
        <Switch checked={notifyOnEscalation} onCheckedChange={setNotifyOnEscalation} />
      </div>

      <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
        <div className="overflow-hidden rounded-lg border border-border bg-muted/20">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-[11px] font-medium transition-colors hover:bg-muted/40"
            >
              <span className="flex items-center gap-1.5">
                {advancedOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                )}
                <Settings2 className="h-3.5 w-3.5 text-muted-foreground" />
                <span>高级: 传输模式与轮询频率</span>
              </span>
              <span className="text-[10px] text-muted-foreground">
                {transportMode === 'socket' ? 'Socket Mode' : 'HTTP 轮询'} | {resolvedPollSec}s
              </span>
            </button>
          </CollapsibleTrigger>

          <CollapsibleContent>
            <div className="space-y-2.5 border-t border-border p-3">
              <div className="space-y-1">
                <Label>传输模式</Label>
                <Select
                  value={transportMode}
                  onValueChange={(v) => setTransportMode(v as 'polling' | 'socket')}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="polling">HTTP 轮询（默认）</SelectItem>
                    <SelectItem value="socket">Socket Mode 实时长连接</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {transportMode === 'socket' && (
                <div className="space-y-1">
                  <Label htmlFor="channel-app-token">App-Level Token (xapp-...)</Label>
                  <Input
                    id="channel-app-token"
                    type="password"
                    value={appToken}
                    onChange={(e) => setAppToken(e.target.value)}
                    placeholder={
                      !showNewAccount && selectedAccount?.hasAppToken
                        ? `已保存 (${selectedAccount.appTokenMask || 'xapp-...'})，留空保持不变`
                        : 'xapp-...'
                    }
                    className="font-mono"
                  />
                  <p className="text-[11px] text-muted-foreground">
                    在 Slack App Basic Information -&gt; App-Level Tokens 生成，勾选 connections:write。
                  </p>
                </div>
              )}

              <div className="space-y-1">
                <Label htmlFor="channel-poll-sec">Control 渠道轮询频率 (秒)</Label>
                <Input
                  id="channel-poll-sec"
                  type="number"
                  min={3}
                  max={300}
                  value={pollIntervalSecInput}
                  onChange={(e) => setPollIntervalSecInput(e.target.value)}
                  placeholder="5"
                  className="font-mono"
                />
                <p className="text-[11px] text-muted-foreground">
                  范围 3 - 300 秒，默认 5 秒；Socket Mode 异常时按此频率自动降级轮询。
                </p>
              </div>

              {mode === 'manage' && (
                <div className="flex items-center justify-between gap-2 border-t border-border pt-2.5 text-[11px]">
                  <span className="truncate text-muted-foreground">
                    App Factory 令牌:{' '}
                    <span className="font-mono text-foreground">
                      {appFactory?.configured
                        ? appFactory.authError
                          ? '已失效'
                          : appFactory.refreshTokenMask || '已配置'
                        : '未配置'}
                    </span>
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setSwitchingAccount(true);
                      setShowNewAccount(true);
                      setConnectTab('factory');
                      setEditingFactoryToken(true);
                    }}
                  >
                    管理令牌
                  </Button>
                </div>
              )}
            </div>
          </CollapsibleContent>
        </div>
      </Collapsible>
    </div>
  );

  const manageStatusBadgeVariant =
    liveHealth?.healthState === 'error'
      ? 'destructive'
      : liveHealth?.healthState === 'reconnecting'
        ? 'warning'
        : 'success';

  return (
    <Dialog open={Boolean(subscription)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-2 pr-6">
            <DialogTitle>Control 外部沟通渠道</DialogTitle>
            {mode === 'manage' && liveHealth?.enabled && (
              <Badge variant={manageStatusBadgeVariant}>{liveHealth.statusLabel}</Badge>
            )}
          </div>
          <DialogDescription>
            {mode === 'manage'
              ? `管理「${subscription?.name}」的外部频道、唤醒规则与连接状态。`
              : `按需为「${subscription?.name}」接入 Slack，或保持仅在 Antigravity 本地对话。`}
          </DialogDescription>
        </DialogHeader>

        {/* Compact Progress Strip in First-Time Wizard Mode */}
        {mode === 'wizard' && (
          <div className="border-b border-border bg-muted/20 px-4 py-2">
            <div className="mb-1.5 flex items-center justify-between text-[11px]">
              <span className="font-medium text-foreground">
                第 {wizardStep + 1}/3 步 - {WIZARD_STEP_TITLES[wizardStep]}
              </span>
              <span className="text-muted-foreground">
                {Math.round(((wizardStep + 1) / 3) * 100)}%
              </span>
            </div>
            <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-all duration-200"
                style={{ width: `${((wizardStep + 1) / 3) * 100}%` }}
              />
            </div>
          </div>
        )}

        <div className="flex-1 space-y-3.5 overflow-y-auto p-4 text-xs">
          {dialogError && (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertDescription>{dialogError}</AlertDescription>
            </Alert>
          )}

          {dialogInfo && (
            <Alert variant="success">
              <CheckCircle2 />
              <AlertDescription>{dialogInfo}</AlertDescription>
            </Alert>
          )}

          {mode === 'manage' ? (
            switchingAccount ? (
              <div className="space-y-3">
                {renderAccountConnectSection()}
              </div>
            ) : (
              <div className="space-y-4">
                {/* Connection Status Summary Card */}
                <div className="space-y-2.5 rounded-lg border border-border bg-muted/25 p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5">
                        <Badge variant="info" className="uppercase">
                          {liveHealth?.providerLabel || selectedProvider}
                        </Badge>
                        <span className="truncate font-semibold text-foreground">
                          {selectedAccount?.label || accountId}
                        </span>
                      </div>
                      <div className="truncate font-mono text-[11px] text-muted-foreground">
                        {selectedAccount?.workspaceName || 'Slack'} |{' '}
                        {selectedAccount?.tokenMask || selectedAccount?.accountName || accountId}
                      </div>
                    </div>
                  </div>

                  {liveHealth?.errorText && (
                    <div className="rounded border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
                      {liveHealth.errorText}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={!effectiveChannelId || testing || saving}
                      onClick={() => void handleTestSend()}
                    >
                      <Send className="h-3 w-3" />
                      <span>{testing ? '发送中...' : '发送测试'}</span>
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => {
                        setDialogError('');
                        setShowNewAccount(false);
                        setSwitchingAccount(true);
                      }}
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>更换 / 新建 Bot</span>
                    </Button>
                    {selectedAccount?.appId && (
                      <a
                        href={`https://api.slack.com/apps/${selectedAccount.appId}/oauth`}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) =>
                          openHref(e, `https://api.slack.com/apps/${selectedAccount.appId}/oauth`)
                        }
                        className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                      >
                        <span>App 后台</span>
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>

                {renderScopeGapBanner()}

                {renderChannelAndRulesSection()}
              </div>
            )
          ) : (
            <>
              {wizardStep === 0 && (
                <div className="space-y-2.5">
                  <div className="font-medium text-foreground">选择与 Control 沟通方式</div>
                  <RadioGroup value={selectedProvider} onValueChange={setSelectedProvider}>
                    <RadioCard value="none">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold">仅本地对话</span>
                          <Badge variant="secondary">默认</Badge>
                        </div>
                        <p className="text-[11px] leading-relaxed text-muted-foreground">
                          仅在 Antigravity 左侧对话内协作，不连接外部 IM。
                        </p>
                      </div>
                    </RadioCard>

                    {providers.map((p) => (
                      <RadioCard key={p.id} value={p.id}>
                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="flex items-center gap-1.5 text-xs font-semibold">
                              <MessageCircle className="h-3.5 w-3.5 text-indigo-500" />
                              <span>{p.name}</span>
                            </span>
                            <Badge variant="info">可用</Badge>
                          </div>
                          <p className="text-[11px] leading-relaxed text-muted-foreground">
                            {p.description}
                          </p>
                        </div>
                      </RadioCard>
                    ))}
                  </RadioGroup>
                </div>
              )}

              {wizardStep === 1 && selectedProvider !== 'none' && renderAccountConnectSection()}

              {wizardStep === 2 && selectedProvider !== 'none' && renderChannelAndRulesSection()}
            </>
          )}
        </div>

        <DialogFooter className="justify-between">
          <div>
            {mode === 'manage' && !switchingAccount && (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Unlink className="h-3.5 w-3.5" />
                    <span>断开渠道</span>
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>断开外部沟通渠道？</AlertDialogTitle>
                    <AlertDialogDescription>
                      断开后 Control 将不再监听或推送 Slack 消息（已保存的 Bot 凭证会保留，可随时重新接入）。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction
                      variant="destructive"
                      onClick={() => void handleDisconnect()}
                    >
                      确认断开
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}

            {mode === 'wizard' && wizardStep > 0 && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setDialogError('');
                  setWizardStep((s) => (s > 0 ? ((s - 1) as 0 | 1 | 2) : 0));
                }}
              >
                上一步
              </Button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {mode === 'manage' ? (
              switchingAccount ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setSwitchingAccount(false);
                      setShowNewAccount(false);
                      setDialogError('');
                    }}
                  >
                    返回
                  </Button>
                  {!showNewAccount && accountId && (
                    <Button
                      type="button"
                      onClick={() => {
                        setSwitchingAccount(false);
                        setDialogInfo('已切换接收机器人账号，点击「保存修改」生效');
                      }}
                    >
                      使用所选账号
                    </Button>
                  )}
                </>
              ) : (
                <>
                  <Button type="button" variant="outline" onClick={onClose}>
                    取消
                  </Button>
                  <Button disabled={!canSave} onClick={() => void handleSave()}>
                    {saving ? '保存中...' : '保存修改'}
                  </Button>
                </>
              )
            ) : (
              <>
                {wizardStep === 0 && (
                  <>
                    <Button type="button" variant="outline" onClick={onClose}>
                      取消
                    </Button>
                    {selectedProvider === 'none' ? (
                      <Button disabled={saving} onClick={() => void handleSave()}>
                        {saving ? '保存中...' : '保存'}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        onClick={() => {
                          setDialogError('');
                          setWizardStep(1);
                        }}
                      >
                        下一步
                      </Button>
                    )}
                  </>
                )}

                {wizardStep === 1 && (
                  <>
                    <Button type="button" variant="outline" onClick={onClose}>
                      取消
                    </Button>
                    <Button
                      type="button"
                      disabled={!accountId || showNewAccount}
                      onClick={() => {
                        setDialogError('');
                        setWizardStep(2);
                      }}
                    >
                      下一步
                    </Button>
                  </>
                )}

                {wizardStep === 2 && (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!effectiveChannelId || testing || saving}
                      onClick={() => void handleTestSend()}
                    >
                      <Send className="h-3 w-3" />
                      <span>{testing ? '发送中...' : '发送测试'}</span>
                    </Button>
                    <Button disabled={!canSave} onClick={() => void handleSave()}>
                      {saving ? '保存中...' : '保存启用'}
                    </Button>
                  </>
                )}
              </>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
