import * as React from 'react';
import type { AppState, RepoLabelInfo, SubscriptionConfig } from '@/types';

export interface UseRoleManagerParams {
  state: AppState | null;
  activeRepo: string;
  activeSubs: SubscriptionConfig[];
  setErrorMsg: (msg: string) => void;
  beginBusy: (label: string) => number;
  endBusy: (id: number) => void;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  applyNextState: (
    next: AppState,
    opts?: { allowClearConversationId?: boolean; resetActiveRepo?: boolean; fromPoll?: boolean }
  ) => void;
  toast: (opts: any) => void;
}

export function useRoleManager({
  state,
  activeRepo,
  activeSubs,
  setErrorMsg,
  beginBusy,
  endBusy,
  callUiTool,
  applyNextState,
  toast,
}: UseRoleManagerParams) {
  const [detailSubId, setDetailSubId] = React.useState<string>('');
  const [newRoleDraft, setNewRoleDraft] = React.useState<SubscriptionConfig | null>(null);
  const [detailTab, setDetailTab] = React.useState<'overview' | 'settings'>('overview');
  const [repoLabelsMap, setRepoLabelsMap] = React.useState<Record<string, RepoLabelInfo[]>>({});
  const [loadingRepoLabels, setLoadingRepoLabels] = React.useState<boolean>(false);
  const [syncingFactoryDrift, setSyncingFactoryDrift] = React.useState<boolean>(false);

  const setErrorMsgRef = React.useRef(setErrorMsg);
  setErrorMsgRef.current = setErrorMsg;

  const detailSub = React.useMemo(() => {
    if (newRoleDraft) return newRoleDraft;
    if (!detailSubId) return null;
    return activeSubs.find((s) => s.id === detailSubId) || null;
  }, [newRoleDraft, detailSubId, activeSubs]);

  const openRoleDetail = (sub: SubscriptionConfig) => {
    setNewRoleDraft(null);
    setDetailSubId(sub.id);
    setDetailTab('overview');
  };

  const openRoleDetailById = React.useCallback((subId: string) => {
    setNewRoleDraft(null);
    setDetailSubId(subId);
    setDetailTab('overview');
  }, []);

  const closeRoleDetail = () => {
    setNewRoleDraft(null);
    setDetailSubId('');
  };

  const openCreateCustomRole = React.useCallback(() => {
    setDetailSubId('');
    setNewRoleDraft({
      id: '',
      repo: activeRepo,
      name: 'New Role',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: 'ephemeral',
      conversationId: '',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: ['flash'],
      playbookPath: '',
      promptTemplate: '',
      cooldownSec: 20,
      rules: {
        itemKinds: ['issue'],
        matchAllOpen: false,
        allLabels: ['stage:work'],
        anyLabels: [],
        excludeLabels: ['stage:blocked'],
        wakeAgentIds: ['worker'],
        watchMentions: [],
        allowSelfWakeMarkers: true,
        respectLeases: true,
        bestOf2Enabled: false,
        bestOf2Slots: ['candidate-a', 'candidate-b'],
        assignees: [],
        unassignedOnly: false,
      },
      poolMembers: [],
    });
    setDetailTab('settings');
  }, [activeRepo]);

  const handleSaveSub = React.useCallback(
    async (sub: SubscriptionConfig, opts?: { syncMissingLabels?: boolean }) => {
      setErrorMsgRef.current('');
      const opId = beginBusy('保存角色...');
      try {
        const prevIds = new Set((state?.config.subscriptions || []).map((s) => s.id));
        const res = await callUiTool('ui_save_subscription', {
          subscription: sub,
          ...(opts?.syncMissingLabels !== undefined
            ? { syncMissingLabels: opts.syncMissingLabels }
            : {}),
        });
        const nextState = res?.state as AppState | undefined;
        if (nextState) applyNextState(nextState);
        const created = !sub.id
          ? (nextState?.config?.subscriptions || []).find((s) => !prevIds.has(s.id)) ||
            (nextState?.config?.subscriptions || []).find(
              (s) => s.repo === sub.repo && s.unit === sub.unit && s.name === sub.name
            )
          : null;
        const savedId = sub.id || created?.id || '';
        setNewRoleDraft(null);
        if (savedId) {
          setDetailSubId(savedId);
          setDetailTab('overview');
        }
        const createdLabels: string[] = Array.isArray(res?.labelSyncResult?.created)
          ? res.labelSyncResult.created
          : [];
        if (createdLabels.length > 0) {
          setRepoLabelsMap((prev) => {
            const existing = prev[sub.repo] || [];
            const seen = new Set(existing.map((l) => l.name.toLowerCase()));
            const merged = [...existing];
            for (const name of createdLabels) {
              if (!seen.has(name.toLowerCase())) {
                seen.add(name.toLowerCase());
                merged.push({ name, color: '0EA5E9', description: '' });
              }
            }
            return { ...prev, [sub.repo]: merged };
          });
          toast({
            title: `角色设置已保存，并自动补齐 ${createdLabels.length} 个标签`,
            description: `${sub.name} (${createdLabels.join(', ')})`,
          });
        } else if (res?.labelSyncWarning) {
          toast({
            title: '角色设置已保存，但自动补齐标签失败',
            description: String(res.labelSyncWarning),
          });
        } else {
          toast({ title: '角色设置已保存', description: sub.name });
        }
      } catch (err: any) {
        const msg = err?.message || '保存角色设置失败';
        toast({ variant: 'destructive', title: '保存失败', description: msg });
        throw err;
      } finally {
        endBusy(opId);
      }
    },
    [state, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const loadRepoLabels = React.useCallback(
    async (targetRepo: string, force = false) => {
      if (!targetRepo) return;
      if (!force && repoLabelsMap[targetRepo]) return;
      setLoadingRepoLabels(true);
      try {
        const res = await callUiTool('ui_list_repo_labels', { repo: targetRepo });
        if (Array.isArray(res?.labels)) {
          setRepoLabelsMap((prev) => ({ ...prev, [targetRepo]: res.labels }));
        }
      } catch {
        // non-fatal autocomplete fetch failure
      } finally {
        setLoadingRepoLabels(false);
      }
    },
    [repoLabelsMap, callUiTool]
  );

  React.useEffect(() => {
    if (detailSub?.repo && detailTab === 'settings') {
      void loadRepoLabels(detailSub.repo, false);
    }
  }, [detailSub?.repo, detailTab, loadRepoLabels]);

  const handleSyncFactoryDrift = React.useCallback(async () => {
    if (!activeRepo) return;
    setSyncingFactoryDrift(true);
    setErrorMsgRef.current('');
    try {
      const res = await callUiTool('ui_import_factory', {
        repo: activeRepo,
        syncMissingLabels: true,
      });
      if (res?.state) applyNextState(res.state as AppState);
      const createdLabels: string[] = Array.isArray(res?.labelSyncResult?.created)
        ? res.labelSyncResult.created
        : [];
      const subCount = res?.importResult?.subscriptions?.length ?? 0;
      const customCount = res?.importResult?.customRoleCount ?? 0;
      const parts = [
        `已同步 ${subCount} 个角色${customCount > 0 ? `（含 ${customCount} 个自定义角色）` : ''}`,
      ];
      if (createdLabels.length > 0) {
        parts.push(`并补齐 ${createdLabels.length} 个标签`);
      }
      toast({ title: 'Factory 配置已同步', description: parts.join('，') });
      if (createdLabels.length > 0) {
        void loadRepoLabels(activeRepo, true);
      }
    } catch (err: any) {
      const msg = err?.message || '同步 Factory 配置失败';
      setErrorMsgRef.current(msg);
      toast({ variant: 'destructive', title: '同步失败', description: msg });
    } finally {
      setSyncingFactoryDrift(false);
    }
  }, [activeRepo, callUiTool, applyNextState, toast, loadRepoLabels]);

  const handleDismissFactoryDrift = React.useCallback(
    async (hash = '') => {
      if (!activeRepo) return;
      try {
        const res = await callUiTool('ui_dismiss_factory_drift', {
          repo: activeRepo,
          hash,
        });
        if (res?.state) applyNextState(res.state as AppState);
      } catch {
        // non-fatal
      }
    },
    [activeRepo, callUiTool, applyNextState]
  );

  const handleDeleteSub = React.useCallback(
    async (subscriptionId: string) => {
      setErrorMsgRef.current('');
      const opId = beginBusy('删除中...');
      try {
        const res = await callUiTool('ui_delete_subscription', { subscriptionId });
        if (res?.state) applyNextState(res.state as AppState);
        setNewRoleDraft(null);
        setDetailSubId('');
        toast('已移除角色订阅');
      } catch (err: any) {
        const msg = err?.message || '删除角色失败';
        toast({ variant: 'destructive', title: '删除失败', description: msg });
        throw err;
      } finally {
        endBusy(opId);
      }
    },
    [beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleReleaseSlot = React.useCallback(
    async (args: { repo?: string; number?: number; memberId?: string; slot?: string }) => {
      setErrorMsgRef.current('');
      const opId = beginBusy('释放中...');
      try {
        const res = await callUiTool('ui_release_slot', args);
        if (res?.state) applyNextState(res.state as AppState);
        toast('已释放槽位占用');
      } catch (err: any) {
        const msg = err?.message || '释放槽位失败';
        setErrorMsgRef.current(msg);
        toast({ variant: 'destructive', title: '操作失败', description: msg });
      } finally {
        endBusy(opId);
      }
    },
    [beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleRetryChannelInbox = React.useCallback(
    async (args: {
      id?: number;
      subscriptionId?: string;
      subscriptionIds?: string[];
      repo?: string;
    }) => {
      setErrorMsgRef.current('');
      const opId = beginBusy('重试投递...');
      try {
        const hasExplicitScope =
          args.id !== undefined ||
          Boolean(args.subscriptionId) ||
          args.subscriptionIds !== undefined;
        const payload =
          !hasExplicitScope && !args.repo && activeRepo
            ? { ...args, repo: activeRepo }
            : args;
        const res = await callUiTool('ui_channel_retry_inbox', payload);
        if (res?.state) applyNextState(res.state as AppState);
        const dr = res?.drainResult;
        const drainFailed = Number(dr?.failedCount || 0) > 0 || Boolean(dr?.error);
        const waitingTarget = Number(dr?.waitingTargetCount || 0) > 0;
        if (drainFailed) {
          const errDesc =
            dr?.error ||
            dr?.lastDispatchResult?.detail ||
            dr?.lastDispatchResult?.reason ||
            `仍有 ${dr.failedCount} 条消息投递失败`;
          setErrorMsgRef.current(String(errDesc));
          toast({
            variant: 'destructive',
            title:
              dr?.lastDispatchResult?.status === 'unconfirmed' ? '投递结果待确认' : '重试投递失败',
            description: String(errDesc),
          });
        } else if (
          res?.dispatchEnabled === false ||
          res?.state?.config?.dispatchEnabled === false
        ) {
          toast({
            variant: 'destructive',
            title: '已重置为待投递，但自动派发已暂停',
            description: '请先开启右上角「自动派发」开关后才会投递到窗口',
          });
        } else if (waitingTarget && Number(dr?.dispatchedCount || 0) === 0) {
          toast({
            variant: 'destructive',
            title: 'Control 窗口尚未绑定',
            description: '请先为 Control 角色绑定接收窗口后再试',
          });
        } else {
          toast('已重新入队投递');
        }
      } catch (err: any) {
        const msg = err?.message || '重试外部渠道消息失败';
        setErrorMsgRef.current(msg);
        toast({ variant: 'destructive', title: '重试失败', description: msg });
      } finally {
        endBusy(opId);
      }
    },
    [activeRepo, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleDismissChannelInbox = React.useCallback(
    async (id: number) => {
      setErrorMsgRef.current('');
      try {
        const res = await callUiTool('ui_channel_dismiss_inbox', { id });
        if (res?.state) applyNextState(res.state as AppState);
        toast('已忽略该告警消息');
      } catch (err: any) {
        const msg = err?.message || '忽略告警失败';
        setErrorMsgRef.current(msg);
        toast({ variant: 'destructive', title: '操作失败', description: msg });
      }
    },
    [callUiTool, applyNextState, toast]
  );

  return {
    detailSubId,
    setDetailSubId,
    newRoleDraft,
    setNewRoleDraft,
    detailTab,
    setDetailTab,
    detailSub,
    repoLabelsMap,
    loadingRepoLabels,
    syncingFactoryDrift,
    openRoleDetail,
    openRoleDetailById,
    closeRoleDetail,
    openCreateCustomRole,
    handleSaveSub,
    loadRepoLabels,
    handleSyncFactoryDrift,
    handleDismissFactoryDrift,
    handleDeleteSub,
    handleReleaseSlot,
    handleRetryChannelInbox,
    handleDismissChannelInbox,
  };
}
