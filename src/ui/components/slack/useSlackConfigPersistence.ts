import * as React from 'react';
import type {
  ChannelAccountConfig,
  ChannelTarget,
  HumanChannelConfig,
  SubscriptionConfig,
} from '@/types';
import { splitCsv } from '@/lib/utils';
import type { SlackErrorArea } from './types';
import {
  buildHumanChannelPayload,
  clampChannelPollInterval,
  formatTargetDisplay,
} from './slackHelpers';

export type ConfigOverrides = Partial<{
  accountId: string;
  channelId: string;
  channelName: string;
  triggerMode: 'mention' | 'keyword' | 'all';
  triggerKeywords: string[];
  notifyOnEscalation: boolean;
}>;

export interface UseSlackConfigPersistenceParams {
  subscriptionRef: React.MutableRefObject<SubscriptionConfig | null>;
  accountIdRef: React.MutableRefObject<string>;
  stagedAccountIdRef: React.MutableRefObject<string>;
  channelIdRef: React.MutableRefObject<string>;
  channelNameRef: React.MutableRefObject<string>;
  manualChannelInputRef: React.MutableRefObject<string>;
  showManualChannelRef: React.MutableRefObject<boolean>;
  triggerModeRef: React.MutableRefObject<'mention' | 'keyword' | 'all'>;
  keywordsCsvRef: React.MutableRefObject<string>;
  notifyOnEscalationRef: React.MutableRefObject<boolean>;
  targetsRef: React.MutableRefObject<ChannelTarget[]>;
  viewRef: React.MutableRefObject<'setup' | 'manage' | 'permissions'>;
  pendingDowngradeNoticeRef: React.MutableRefObject<string>;

  setAccountId: React.Dispatch<React.SetStateAction<string>>;
  setStagedAccountId: React.Dispatch<React.SetStateAction<string>>;
  setChannelId: React.Dispatch<React.SetStateAction<string>>;
  setChannelName: React.Dispatch<React.SetStateAction<string>>;
  setManualChannelInput: React.Dispatch<React.SetStateAction<string>>;
  setTriggerMode: React.Dispatch<React.SetStateAction<'mention' | 'keyword' | 'all'>>;
  setKeywordsCsv: React.Dispatch<React.SetStateAction<string>>;
  setNotifyOnEscalation: React.Dispatch<React.SetStateAction<boolean>>;
  setSaving: React.Dispatch<React.SetStateAction<boolean>>;
  setTesting: React.Dispatch<React.SetStateAction<boolean>>;
  setAppToken: React.Dispatch<React.SetStateAction<string>>;
  setPollIntervalSecInput: React.Dispatch<React.SetStateAction<string>>;

  selectedAccount: ChannelAccountConfig | null;
  transportMode: 'polling' | 'socket';
  appToken: string;
  pollIntervalSecInput: string;
  channelPollIntervalSec: number;
  targets: ChannelTarget[];
  effectiveChannelId: string;

  setError: (area: SlackErrorArea, msg: string) => void;
  showNotice: (area: SlackErrorArea, text: string) => void;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (nextState: any) => void;
  onOpenExternalUrl?: (url: string) => void | Promise<unknown>;
  onClose: () => void;
  onSaved: (summary: string) => void;
}

export function useSlackConfigPersistence(params: UseSlackConfigPersistenceParams) {
  const {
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
  } = params;

  const applyQueueRef = React.useRef<Promise<any>>(Promise.resolve());
  const pendingApplyCountRef = React.useRef(0);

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

  const buildPayload = (
    forceDisable = false,
    overrides?: ConfigOverrides
  ): HumanChannelConfig =>
    buildHumanChannelPayload({
      initialChannel: subscriptionRef.current?.humanChannel,
      accountId: accountIdRef.current,
      stagedAccountId: stagedAccountIdRef.current,
      channelId: channelIdRef.current,
      channelName: channelNameRef.current,
      manualChannelInput: manualChannelInputRef.current,
      showManualChannel: showManualChannelRef.current,
      triggerMode: triggerModeRef.current,
      keywordsCsv: keywordsCsvRef.current,
      notifyOnEscalation: notifyOnEscalationRef.current,
      targets: targetsRef.current,
      forceDisable,
      overrides,
    });

  const persistConfiguration = async (forceDisable = false, overrides?: ConfigOverrides) => {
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

  const applyConfig = (overrides: ConfigOverrides): Promise<boolean> => {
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
      const targetDisplay = formatTargetDisplay(targets, payload);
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

  return {
    openExternalUrl,
    openHref,
    applyConfig,
    flushPendingKeywords,
    applyTransport,
    applyPollInterval,
    handleEnable,
    handleDisconnect,
    handleTestSend,
  };
}
