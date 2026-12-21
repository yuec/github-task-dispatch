import * as React from 'react';
import type { ChannelTarget, SubscriptionConfig } from '@/types';
import { copyTextToClipboard } from '@/lib/utils';
import type {
  FallbackFromChannelState,
  NameTakenState,
  SlackErrorArea,
  SlackSettingsRow,
  WorkspaceUserOption,
} from './types';
import type { ConfigOverrides } from './useSlackConfigPersistence';
import { previewControlChannelName, resolveActiveFeedbackArea } from './slackHelpers';

export interface UseSlackChannelPickerParams {
  subscriptionRef: React.MutableRefObject<SubscriptionConfig | null>;
  accountIdRef: React.MutableRefObject<string>;
  stagedAccountIdRef: React.MutableRefObject<string>;
  channelIdRef: React.MutableRefObject<string>;
  channelNameRef: React.MutableRefObject<string>;
  manualChannelInputRef: React.MutableRefObject<string>;
  showManualChannelRef: React.MutableRefObject<boolean>;
  triggerModeRef: React.MutableRefObject<'mention' | 'keyword' | 'all'>;
  targetsRef: React.MutableRefObject<ChannelTarget[]>;
  targetsLoadedForAccountRef: React.MutableRefObject<string>;
  targetsInFlightRef: React.MutableRefObject<{
    acctId: string;
    promise: Promise<ChannelTarget[]>;
  } | null>;
  targetsGenRef: React.MutableRefObject<number>;
  viewRef: React.MutableRefObject<'setup' | 'manage' | 'permissions'>;
  setupStepRef: React.MutableRefObject<0 | 1>;
  editingRef: React.MutableRefObject<SlackSettingsRow | null>;

  accountId: string;
  effectiveChannelId: string;
  triggerTouched: boolean;
  pendingInviteChannelName: string;
  pendingInviteIsDefault: boolean;
  selectedTargetObj: ChannelTarget | null;

  setTargets: React.Dispatch<React.SetStateAction<ChannelTarget[]>>;
  setTargetsLoadedForAccount: React.Dispatch<React.SetStateAction<string>>;
  setLoadingTargets: React.Dispatch<React.SetStateAction<boolean>>;
  setChannelId: React.Dispatch<React.SetStateAction<string>>;
  setChannelName: React.Dispatch<React.SetStateAction<string>>;
  setManualChannelInput: React.Dispatch<React.SetStateAction<string>>;
  setShowManualChannel: React.Dispatch<React.SetStateAction<boolean>>;
  setManualChannelConfirmed: React.Dispatch<React.SetStateAction<boolean>>;
  setTriggerMode: React.Dispatch<React.SetStateAction<'mention' | 'keyword' | 'all'>>;
  setJoiningChannel: React.Dispatch<React.SetStateAction<boolean>>;
  setJoinTargetScopeMissing: React.Dispatch<React.SetStateAction<string>>;
  setCreateTargetScopeMissing: React.Dispatch<React.SetStateAction<string>>;
  setCreatingPrivateChannel: React.Dispatch<React.SetStateAction<boolean>>;
  setNameTakenState: React.Dispatch<React.SetStateAction<NameTakenState | null>>;
  setFallbackFromChannel: React.Dispatch<React.SetStateAction<FallbackFromChannelState | null>>;
  setNeedsInviteSelection: React.Dispatch<React.SetStateAction<boolean>>;
  setPendingInviteChannelName: React.Dispatch<React.SetStateAction<string>>;
  setPendingInviteIsDefault: React.Dispatch<React.SetStateAction<boolean>>;
  setWorkspaceUsers: React.Dispatch<React.SetStateAction<WorkspaceUserOption[]>>;
  setSelectedInviteUserIds: React.Dispatch<React.SetStateAction<string[]>>;
  setManualInviteUserIdsInput: React.Dispatch<React.SetStateAction<string>>;
  setCopiedInvite: React.Dispatch<React.SetStateAction<boolean>>;

  applyConfig: (overrides: ConfigOverrides) => Promise<boolean>;
  setError: (area: SlackErrorArea, msg: string) => void;
  showNotice: (area: SlackErrorArea, text: string) => void;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (nextState: any) => void;
}

export function useSlackChannelPicker(params: UseSlackChannelPickerParams) {
  const {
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
  } = params;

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
    const area = resolveActiveFeedbackArea(
      viewRef.current,
      setupStepRef.current,
      editingRef.current
    );
    try {
      await copyTextToClipboard(cmd);
      setCopiedInvite(true);
      setTimeout(() => setCopiedInvite(false), 1800);
    } catch {
      setError(area, `复制失败，请手动复制：${cmd}`);
    }
  };

  return {
    loadTargets,
    selectChannel,
    handleCheckInvisibleChannel,
    handleJoinChannel,
    cancelInviteSelection,
    handleCreatePrivateChannel,
    handleCopyInvite,
  };
}
