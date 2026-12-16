import * as React from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  MessageCircle,
  Plus,
  RefreshCw,
  Send,
  Settings2,
  Trash2,
} from 'lucide-react';
import type {
  AppState,
  ChannelAccountConfig,
  ChannelProviderMeta,
  HumanChannelConfig,
  SubscriptionConfig,
} from '@/types';
import { splitCsv } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';

interface TargetChannelItem {
  id: string;
  name: string;
  kind: string;
  isMember: boolean;
}

interface ControlChannelDialogProps {
  subscription: SubscriptionConfig | null;
  providers: ChannelProviderMeta[];
  accounts: ChannelAccountConfig[];
  channelPollIntervalSec?: number;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (nextState: AppState) => void;
  onClose: () => void;
  onSaved: (summary: string) => void;
}

function clampChannelPollInterval(val: string | number, fallback = 5): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return Math.max(3, Math.min(300, Math.round(fallback)));
  return Math.max(3, Math.min(300, Math.round(n)));
}

export function ControlChannelDialog({
  subscription,
  providers,
  accounts,
  channelPollIntervalSec = 5,
  callUiTool,
  onStateUpdated,
  onClose,
  onSaved,
}: ControlChannelDialogProps) {
  const initialChannel = subscription?.humanChannel;
  const [selectedProvider, setSelectedProvider] = React.useState<string>('none');
  const [accountId, setAccountId] = React.useState<string>('');
  const [showNewAccount, setShowNewAccount] = React.useState<boolean>(false);
  const [accountLabel, setAccountLabel] = React.useState<string>('');
  const [credValues, setCredValues] = React.useState<Record<string, string>>({});
  const [verifying, setVerifying] = React.useState<boolean>(false);

  const [transportMode, setTransportMode] = React.useState<'polling' | 'socket'>('polling');
  const [appToken, setAppToken] = React.useState<string>('');
  const [pollIntervalSecInput, setPollIntervalSecInput] = React.useState<string>(
    String(clampChannelPollInterval(channelPollIntervalSec, 5))
  );
  const [advancedOpen, setAdvancedOpen] = React.useState<boolean>(false);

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

  React.useEffect(() => {
    if (!subscription) return;
    const ch = subscription.humanChannel;
    const prov = ch?.enabled && ch?.provider ? ch.provider : 'none';
    const nextAcctId = ch?.accountId || '';
    const curAccounts = latestAccountsRef.current;
    const initialAcct =
      curAccounts.find((a) => a.id === nextAcctId) ||
      (prov !== 'none' ? curAccounts.find((a) => a.provider === prov) : undefined) ||
      null;
    const initialMode = initialAcct?.transportMode === 'socket' ? 'socket' : 'polling';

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
    setShowManualChannel(false);
    setDialogError('');
    setDialogInfo('');
  }, [subscription]);

  const providerMeta = React.useMemo(
    () => providers.find((p) => p.id === selectedProvider) || null,
    [providers, selectedProvider]
  );

  const providerAccounts = React.useMemo(
    () => accounts.filter((a) => a.provider === selectedProvider),
    [accounts, selectedProvider]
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

  const handleSelectExistingAccount = (nextAcctId: string) => {
    setAccountId(nextAcctId);
    const nextAcct = providerAccounts.find((a) => a.id === nextAcctId) || null;
    const nextMode = nextAcct?.transportMode === 'socket' ? 'socket' : 'polling';
    setTransportMode(nextMode);
    setAppToken('');
    setAdvancedOpen(nextMode === 'socket');
  };

  const handleToggleNewAccount = () => {
    setShowNewAccount((prev) => {
      const next = !prev;
      if (next) {
        setTransportMode('polling');
        setAppToken('');
        setAdvancedOpen(false);
      } else if (selectedAccount) {
        const nextMode = selectedAccount.transportMode === 'socket' ? 'socket' : 'polling';
        setTransportMode(nextMode);
        setAppToken('');
        setAdvancedOpen(nextMode === 'socket');
      }
      return next;
    });
  };

  const loadTargets = React.useCallback(
    async (acctId: string) => {
      if (!acctId) {
        setTargets([]);
        return;
      }
      setLoadingTargets(true);
      setDialogError('');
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

  const handleSaveAccount = async () => {
    if (!providerMeta) return;
    const trimmedAppToken = appToken.trim();
    if (transportMode === 'socket') {
      if (!trimmedAppToken) {
        setDialogError('Socket Mode 需要填写 App-Level Token (xapp-...)');
        return;
      }
      if (!trimmedAppToken.startsWith('xapp-')) {
        setDialogError('App-Level Token 须以 xapp- 开头');
        return;
      }
    }

    setVerifying(true);
    setDialogError('');
    setDialogInfo('');
    try {
      const credentialsPayload: Record<string, string> = {
        ...credValues,
        ...(transportMode === 'socket' && trimmedAppToken ? { appToken: trimmedAppToken } : {}),
      };
      const res = await callUiTool('ui_channel_save_account', {
        provider: providerMeta.id,
        label: accountLabel.trim(),
        transportMode,
        credentials: credentialsPayload,
      });
      if (res?.state) onStateUpdated(res.state);
      const newAcctId = res?.account?.id || '';
      const savedMode = res?.account?.transportMode === 'socket' ? 'socket' : transportMode;
      if (newAcctId) {
        setAccountId(newAcctId);
        setShowNewAccount(false);
        setCredValues({});
        setAppToken('');
        setAccountLabel('');
        setTransportMode(savedMode);
        setAdvancedOpen(savedMode === 'socket');
        setDialogInfo(
          `验证成功: ${res?.verifyResult?.workspaceName || ''} (${res?.verifyResult?.accountName || ''})`
        );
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

  const buildPayload = (): HumanChannelConfig => {
    const effectiveChannelId = showManualChannel
      ? manualChannelInput.trim()
      : channelId.trim() || manualChannelInput.trim();
    const matched = targets.find((t) => t.id === effectiveChannelId);
    return {
      enabled: selectedProvider !== 'none' && Boolean(accountId) && Boolean(effectiveChannelId),
      provider: selectedProvider === 'none' ? '' : selectedProvider,
      accountId: selectedProvider === 'none' ? '' : accountId,
      channelId: selectedProvider === 'none' ? '' : effectiveChannelId,
      channelName:
        selectedProvider === 'none'
          ? ''
          : matched?.name || (effectiveChannelId === initialChannel?.channelId ? channelName : ''),
      triggerMode,
      triggerKeywords: triggerMode === 'keyword' ? splitCsv(keywordsCsv) : [],
      notifyOnEscalation,
      maxAutomatedHops: initialChannel?.maxAutomatedHops || 8,
    };
  };

  const persistConfiguration = async () => {
    if (!subscription) return null;
    const payload = buildPayload();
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

      const payload = await persistConfiguration();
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

  const handleTestSend = async () => {
    if (!subscription) return;
    setTesting(true);
    setDialogError('');
    setDialogInfo('');
    try {
      const payload = await persistConfiguration();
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

  const effectiveChannelId = showManualChannel
    ? manualChannelInput.trim()
    : channelId.trim() || manualChannelInput.trim();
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

  return (
    <Dialog open={Boolean(subscription)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Control 人类沟通渠道</DialogTitle>
          <DialogDescription>
            按需为「{subscription?.name}」配置外部协同工具，后续可扩展更多平台适配器。
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 space-y-3.5 overflow-y-auto p-4 text-xs">
          {dialogError && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
              {dialogError}
            </div>
          )}

          {dialogInfo && (
            <div className="flex items-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>{dialogInfo}</span>
            </div>
          )}

          {/* Step 1: Select communication mode/provider */}
          <div className="space-y-2">
            <div className="font-semibold">1. 选择与 Control 沟通方式</div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setSelectedProvider('none')}
                className={`cursor-pointer rounded-md border p-2.5 text-left transition-colors ${
                  selectedProvider === 'none'
                    ? 'border-primary bg-primary/5 ring-1 ring-primary'
                    : 'border-border hover:bg-muted/40'
                }`}
              >
                <div className="flex items-center justify-between gap-1.5 font-medium">
                  <span>仅本地对话</span>
                  <Badge variant="secondary">默认</Badge>
                </div>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  仅在 Antigravity 左侧对话内协作，不连接外部 IM。
                </p>
              </button>

              {providers.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setSelectedProvider(p.id)}
                  className={`cursor-pointer rounded-md border p-2.5 text-left transition-colors ${
                    selectedProvider === p.id
                      ? 'border-primary bg-primary/5 ring-1 ring-primary'
                      : 'border-border hover:bg-muted/40'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5 font-medium">
                    <span className="flex items-center gap-1">
                      <MessageCircle className="h-3.5 w-3.5 text-indigo-500" />
                      <span>{p.name}</span>
                    </span>
                    <Badge variant="info">可用</Badge>
                  </div>
                  <p className="mt-1 line-clamp-2 text-[11px] text-muted-foreground">
                    {p.description}
                  </p>
                </button>
              ))}
            </div>
            <p className="text-[11px] text-muted-foreground">
              采用统一 ChannelProvider 适配器架构，后续可平滑扩展飞书 / 企业微信 / Discord / Telegram。
            </p>
          </div>

          {/* Step 2: Provider settings */}
          {selectedProvider !== 'none' && providerMeta && (
            <>
              <Separator />
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="font-semibold">2. 连接 {providerMeta.name}</span>
                  {providerAccounts.length > 0 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={handleToggleNewAccount}
                    >
                      <Plus className="h-3 w-3" />
                      <span>{showNewAccount ? '使用已有连接' : '新增连接'}</span>
                    </Button>
                  )}
                </div>

                {!showNewAccount && providerAccounts.length > 0 ? (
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
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="text-destructive"
                        title="移除该凭证"
                        onClick={() => void handleDeleteAccount(accountId)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2.5 rounded-md border border-border bg-muted/40 p-3">
                    {onboarding && onboardingUrl && (
                      <div className="space-y-2 rounded-md border border-indigo-500/30 bg-indigo-500/5 p-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-foreground">
                            快速创建 {providerMeta.name} 应用
                          </span>
                          <Badge variant={transportMode === 'socket' ? 'info' : 'secondary'}>
                            {transportMode === 'socket' ? 'Socket Mode' : 'HTTP 轮询'}
                          </Badge>
                        </div>
                        <a
                          href={onboardingUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground shadow-xs transition-colors hover:bg-primary/90"
                        >
                          <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                          <span>{onboarding.createAppLabel || '一键创建 Slack App（预填权限）'}</span>
                        </a>
                        {onboardingSteps.length > 0 && (
                          <ol className="list-decimal space-y-1 pl-4 text-[11px] leading-relaxed text-muted-foreground">
                            {onboardingSteps.map((step, idx) => (
                              <li key={idx}>{step}</li>
                            ))}
                          </ol>
                        )}
                      </div>
                    )}

                    <div className="space-y-1">
                      <label className="text-[11px] font-medium">连接备注名称 (可选)</label>
                      <Input
                        value={accountLabel}
                        onChange={(e) => setAccountLabel(e.target.value)}
                        placeholder={`如: 工作区 ${providerMeta.name} 机器人`}
                      />
                    </div>
                    {(providerMeta.credentialFields || [])
                      .filter((field) => field.key !== 'appToken')
                      .map((field) => (
                      <div key={field.key} className="space-y-1">
                        <label className="text-[11px] font-medium">{field.label}</label>
                        <Input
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
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="sm"
                        disabled={verifying}
                        onClick={() => void handleSaveAccount()}
                      >
                        {verifying ? '验证中...' : '验证并保存连接'}
                      </Button>
                    </div>
                  </div>
                )}

                {/* Progressive Disclosure: Advanced Transport & Polling Settings */}
                <div className="rounded-md border border-border bg-muted/20">
                  <button
                    type="button"
                    aria-expanded={advancedOpen}
                    onClick={() => setAdvancedOpen((v) => !v)}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-[11px] font-medium transition-colors hover:bg-muted/40"
                  >
                    <span className="flex items-center gap-1.5">
                      {advancedOpen ? (
                        <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                      )}
                      <Settings2 className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>高级选项: 传输模式与轮询频率</span>
                    </span>
                    <span className="text-[10px] text-muted-foreground">
                      {transportMode === 'socket' ? 'Socket Mode' : 'HTTP 轮询'} |{' '}
                      {clampChannelPollInterval(pollIntervalSecInput, channelPollIntervalSec)}s
                    </span>
                  </button>

                  {advancedOpen && (
                    <div className="space-y-2.5 border-t border-border p-3">
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium">传输模式</label>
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
                          <label className="text-[11px] font-medium">
                            App-Level Token (xapp-...)
                          </label>
                          <Input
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
                            在 Slack App 的 Basic Information -&gt; App-Level Tokens 生成，勾选 connections:write 权限。
                          </p>
                        </div>
                      )}

                      <div className="space-y-1">
                        <label className="text-[11px] font-medium">
                          Control 渠道轮询频率 (秒)
                        </label>
                        <Input
                          type="number"
                          min={3}
                          max={300}
                          value={pollIntervalSecInput}
                          onChange={(e) => setPollIntervalSecInput(e.target.value)}
                          placeholder="5"
                          className="font-mono"
                        />
                        <p className="text-[11px] text-muted-foreground">
                          范围 3 - 300 秒，默认 5 秒；Socket Mode 重连或异常时将自动按此频率降级轮询。
                        </p>
                      </div>
                    </div>
                  )}
                </div>

                {accountId && !showNewAccount && (
                  <>
                    {/* Step 3: Target channel */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label className="font-medium">目标频道 / 会话</label>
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
                            disabled={loadingTargets}
                            onClick={() => void loadTargets(accountId)}
                            title="刷新频道列表"
                          >
                            <RefreshCw
                              className={`h-3 w-3 ${loadingTargets ? 'animate-spin' : ''}`}
                            />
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
                              placeholder={
                                loadingTargets ? '正在拉取频道列表...' : '选择一个频道'
                              }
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
                    </div>

                    {/* Step 4: Trigger mode & escalation notify */}
                    <div className="space-y-1.5">
                      <label className="font-medium">消息唤醒 Control 规则</label>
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

                    <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
                      <div className="space-y-0.5">
                        <div className="font-medium">阻塞 / 审批提醒联动</div>
                        <div className="text-[11px] text-muted-foreground">
                          遇到 stage:blocked 或合并审批时提示 Control 同步向该渠道汇报
                        </div>
                      </div>
                      <Switch
                        checked={notifyOnEscalation}
                        onCheckedChange={setNotifyOnEscalation}
                      />
                    </div>

                    <div className="flex justify-end">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!effectiveChannelId || testing}
                        onClick={() => void handleTestSend()}
                      >
                        <Send className="h-3 w-3" />
                        <span>{testing ? '发送中...' : '发送测试消息'}</span>
                      </Button>
                    </div>
                  </>
                )}
              </div>
            </>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button disabled={!canSave} onClick={() => void handleSave()}>
            {saving ? '保存中...' : '保存设置'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
