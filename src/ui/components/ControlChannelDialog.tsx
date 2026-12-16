import * as React from 'react';
import {
  AlertCircle,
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
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from '@/components/ui/item';
import { Label } from '@/components/ui/label';
import { RadioCard, RadioGroup } from '@/components/ui/radio-group';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Stepper } from '@/components/ui/stepper';
import { Switch } from '@/components/ui/switch';

const CHANNEL_STEPS = [
  { label: '沟通方式' },
  { label: '连接账号' },
  { label: '频道与规则' },
  { label: '完成' },
];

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
  const [step, setStep] = React.useState<0 | 1 | 2 | 3>(0);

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
    const configured = Boolean(ch?.enabled && ch?.provider && ch?.accountId && ch?.channelId);
    setStep(configured ? 3 : 0);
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

  const resolvedPollSec = clampChannelPollInterval(pollIntervalSecInput, channelPollIntervalSec);
  const triggerRuleLabel =
    triggerMode === 'keyword'
      ? '关键词或 @提及'
      : triggerMode === 'all'
        ? '全部非机器人消息'
        : '仅 @提及或私聊';
  const selectedTargetDisplay = showManualChannel
    ? manualChannelInput.trim() || '未填写'
    : channelName
      ? `#${channelName}`
      : channelId || manualChannelInput.trim() || '未选择';

  return (
    <Dialog open={Boolean(subscription)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Control 沟通渠道</DialogTitle>
          <DialogDescription>
            按需为「{subscription?.name}」配置外部协同工具，或保持仅本地对话。
          </DialogDescription>
        </DialogHeader>

        <div className="border-b border-border px-4 py-2.5">
          <Stepper steps={CHANNEL_STEPS} current={step} />
        </div>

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

          {step === 0 && (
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
              <p className="text-[11px] text-muted-foreground">
                采用统一 ChannelProvider 适配器架构，后续可平滑扩展更多协同平台。
              </p>
            </div>
          )}

          {step === 1 && selectedProvider !== 'none' && providerMeta && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">连接 {providerMeta.name} 账号</span>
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
                <div className="space-y-2">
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
                              移除后当前账号绑定将失效，如需恢复需重新填写令牌完成验证。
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
                  <p className="text-[11px] text-muted-foreground">
                    若需要接入新的机器人，可点击右上角「新增连接」。
                  </p>
                </div>
              ) : (
                <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3">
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
                          {onboardingSteps.map((guideStep, idx) => (
                            <li key={idx}>{guideStep}</li>
                          ))}
                        </ol>
                      )}
                    </div>
                  )}

                  <div className="space-y-1">
                    <Label htmlFor="channel-account-label">连接备注名称 (可选)</Label>
                    <Input
                      id="channel-account-label"
                      value={accountLabel}
                      onChange={(e) => setAccountLabel(e.target.value)}
                      placeholder={`如: 工作区 ${providerMeta.name} 机器人`}
                    />
                  </div>

                  {(providerMeta.credentialFields || [])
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
            </div>
          )}

          {step === 2 && selectedProvider !== 'none' && (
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
                    遇到 stage:blocked 或合并审批时提示 Control 同步向该渠道汇报
                  </div>
                </div>
                <Switch
                  checked={notifyOnEscalation}
                  onCheckedChange={setNotifyOnEscalation}
                />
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
                        <span>高级选项: 传输模式与轮询频率</span>
                      </span>
                      <span className="text-[10px] text-muted-foreground">
                        {transportMode === 'socket' ? 'Socket Mode' : 'HTTP 轮询'} |{' '}
                        {resolvedPollSec}s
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
                            在 Slack App 的 Basic Information -&gt; App-Level Tokens 生成，勾选 connections:write 权限。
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
                          范围 3 - 300 秒，默认 5 秒；Socket Mode 重连或异常时将自动按此频率降级轮询。
                        </p>
                      </div>
                    </div>
                  </CollapsibleContent>
                </div>
              </Collapsible>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-3">
              <div className="font-medium text-foreground">当前配置摘要</div>
              <ItemGroup>
                <Item>
                  <ItemContent>
                    <ItemTitle>沟通平台</ItemTitle>
                    <ItemDescription>
                      {selectedProvider === 'none'
                        ? '仅本地对话（不连接外部 IM）'
                        : providerMeta?.name || selectedProvider}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <Button type="button" variant="ghost" size="xs" onClick={() => setStep(0)}>
                      修改
                    </Button>
                  </ItemActions>
                </Item>

                {selectedProvider !== 'none' && (
                  <>
                    <Item>
                      <ItemContent>
                        <ItemTitle>连接账号</ItemTitle>
                        <ItemDescription>
                          {selectedAccount
                            ? `${selectedAccount.label} (${selectedAccount.tokenMask || selectedAccount.accountName})`
                            : accountId || '未选择'}
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions>
                        <Button type="button" variant="ghost" size="xs" onClick={() => setStep(1)}>
                          修改
                        </Button>
                      </ItemActions>
                    </Item>

                    <Item>
                      <ItemContent>
                        <ItemTitle>目标频道与唤醒规则</ItemTitle>
                        <ItemDescription className="truncate">
                          {selectedTargetDisplay} | {triggerRuleLabel}
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions>
                        <Button type="button" variant="ghost" size="xs" onClick={() => setStep(2)}>
                          修改
                        </Button>
                      </ItemActions>
                    </Item>

                    <Item>
                      <ItemContent>
                        <ItemTitle>传输与提醒设置</ItemTitle>
                        <ItemDescription>
                          {transportMode === 'socket' ? 'Socket Mode' : 'HTTP 轮询'} | 轮询{' '}
                          {resolvedPollSec}s | 阻塞提醒{notifyOnEscalation ? '已开启' : '已关闭'}
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions>
                        <Button type="button" variant="ghost" size="xs" onClick={() => setStep(2)}>
                          修改
                        </Button>
                      </ItemActions>
                    </Item>
                  </>
                )}
              </ItemGroup>

              {selectedProvider !== 'none' && (
                <Alert variant="info">
                  <MessageCircle />
                  <AlertDescription>
                    建议先发送一条测试消息确认机器人已进群且权限正常，再点击「保存」。
                  </AlertDescription>
                </Alert>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="justify-between">
          <div>
            {step > 0 && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setDialogError('');
                  setStep((s) => (s > 0 ? ((s - 1) as 0 | 1 | 2 | 3) : 0));
                }}
              >
                上一步
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            {step === 0 && (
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
                      setStep(1);
                    }}
                  >
                    下一步
                  </Button>
                )}
              </>
            )}

            {step === 1 && (
              <>
                <Button type="button" variant="outline" onClick={onClose}>
                  取消
                </Button>
                <Button
                  type="button"
                  disabled={!accountId || showNewAccount}
                  onClick={() => {
                    setDialogError('');
                    setStep(2);
                  }}
                >
                  下一步
                </Button>
              </>
            )}

            {step === 2 && (
              <>
                <Button type="button" variant="outline" onClick={onClose}>
                  取消
                </Button>
                <Button
                  type="button"
                  disabled={!effectiveChannelId}
                  onClick={() => {
                    setDialogError('');
                    setStep(3);
                  }}
                >
                  下一步
                </Button>
              </>
            )}

            {step === 3 && (
              <>
                {selectedProvider !== 'none' && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!effectiveChannelId || testing || saving}
                    onClick={() => void handleTestSend()}
                  >
                    <Send className="h-3 w-3" />
                    <span>{testing ? '发送中...' : '发送测试消息'}</span>
                  </Button>
                )}
                <Button disabled={!canSave} onClick={() => void handleSave()}>
                  {saving ? '保存中...' : '保存'}
                </Button>
              </>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
