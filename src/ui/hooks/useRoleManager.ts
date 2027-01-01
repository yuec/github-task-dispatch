import * as React from 'react';
import type { AppState, RepoLabelInfo, SubscriptionConfig } from '@/types';
import { isStaleBusinessReceipt, isUiWriteLocked, parseScopeKeyUi, resolveEntryScopeKey } from '@/lib/scope';
import { isControlWritePending, WAVE2_READONLY_HINT } from '@/lib/utils';

export interface UseRoleManagerParams {
  state: AppState | null;
  stateRef?: React.MutableRefObject<AppState | null>;
  stateEpochRef?: React.MutableRefObject<number>;
  writeLockEpochRef?: React.MutableRefObject<number>;
  activeScopeKey?: string;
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
  stateRef,
  stateEpochRef,
  writeLockEpochRef,
  activeScopeKey = '',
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
  const [detailTemplateSub, setDetailTemplateSub] = React.useState<SubscriptionConfig | null>(null);
  const [newRoleDraft, setNewRoleDraft] = React.useState<SubscriptionConfig | null>(null);
  const [detailTab, setDetailTab] = React.useState<'overview' | 'settings'>('overview');
  const [repoLabelsMap, setRepoLabelsMap] = React.useState<Record<string, RepoLabelInfo[]>>({});
  const [loadingRepoLabels, setLoadingRepoLabels] = React.useState<boolean>(false);
  const [syncingFactoryDrift, setSyncingFactoryDrift] = React.useState<boolean>(false);

  const setErrorMsgRef = React.useRef(setErrorMsg);
  setErrorMsgRef.current = setErrorMsg;
  const latestStateRef = React.useRef<AppState | null>(state);
  latestStateRef.current = state;
  const getLatestState = React.useCallback(
    () => stateRef?.current ?? latestStateRef.current,
    [stateRef]
  );
  const isWriteLockedNow = React.useCallback(
    () => isUiWriteLocked(getLatestState()),
    [getLatestState]
  );
  const getWriteLockEpoch = React.useCallback(
    () => writeLockEpochRef?.current ?? 0,
    [writeLockEpochRef]
  );
  const beginWriteGuard = React.useCallback(() => {
    const startWriteLockEpoch = getWriteLockEpoch();
    const startStateEpoch = stateEpochRef?.current;
    const wasWriteLockedAtStart = isWriteLockedNow();
    return (incomingState?: AppState | null) =>
      isStaleBusinessReceipt({
        startWriteLockEpoch,
        currentWriteLockEpoch: getWriteLockEpoch(),
        startStateEpoch,
        currentStateEpoch: stateEpochRef?.current,
        wasWriteLockedAtStart,
        latestState: getLatestState(),
        incomingState,
      });
  }, [getLatestState, getWriteLockEpoch, isWriteLockedNow, stateEpochRef]);

  const detailSub = React.useMemo(() => {
    if (newRoleDraft) return newRoleDraft;
    if (!detailSubId) return null;
    return (
      activeSubs.find((s) => s.id === detailSubId) ||
      (detailTemplateSub?.id === detailSubId ? detailTemplateSub : null)
    );
  }, [newRoleDraft, detailSubId, activeSubs, detailTemplateSub]);

  const openRoleDetail = (sub: SubscriptionConfig) => {
    setNewRoleDraft(null);
    setDetailTemplateSub(sub.isTemplate ? sub : null);
    setDetailSubId(sub.id);
    setDetailTab('overview');
  };

  const openRoleDetailById = React.useCallback((subId: string) => {
    setNewRoleDraft(null);
    setDetailTemplateSub(null);
    setDetailSubId(subId);
    setDetailTab('overview');
  }, []);

  const closeRoleDetail = () => {
    setNewRoleDraft(null);
    setDetailTemplateSub(null);
    setDetailSubId('');
  };

  const openCreateCustomRole = React.useCallback(() => {
    setDetailTemplateSub(null);
    setDetailSubId('');
    setNewRoleDraft({
      id: '',
      repo: activeRepo,
      ...(activeScopeKey ? { scopeKey: activeScopeKey } : {}),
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
  }, [activeRepo, activeScopeKey]);

  const handleSaveSub = React.useCallback(
    async (sub: SubscriptionConfig, opts?: { syncMissingLabels?: boolean }) => {
      if (isWriteLockedNow()) return;
      const isStaleReceipt = beginWriteGuard();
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
        if (isStaleReceipt(res?.state)) return;
        if (isControlWritePending(res)) {
          toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
          return;
        }
        if (res?.ok === false) {
          throw new Error(res?.error || res?.message || '保存角色设置失败');
        }
        const nextState = res?.state as AppState | undefined;
        if (nextState) applyNextState(nextState);
        if (isWriteLockedNow()) return;
        const subScope = resolveEntryScopeKey(sub) || activeScopeKey;
        const created = !sub.id
          ? (nextState?.config?.subscriptions || []).find((s) => !prevIds.has(s.id)) ||
            (nextState?.config?.subscriptions || []).find(
              (s) =>
                (subScope ? resolveEntryScopeKey(s) === subScope : s.repo === sub.repo) &&
                s.unit === sub.unit &&
                s.name === sub.name
            )
          : null;
        const savedId = sub.id || created?.id || '';
        setNewRoleDraft(null);
        setDetailTemplateSub(null);
        if (savedId) {
          setDetailSubId(savedId);
          setDetailTab('overview');
        }
        const createdLabels: string[] = Array.isArray(res?.labelSyncResult?.created)
          ? res.labelSyncResult.created
          : [];
        if (createdLabels.length > 0) {
          const labelCacheKey = resolveEntryScopeKey(sub) || activeScopeKey || sub.repo;
          setRepoLabelsMap((prev) => {
            const existing = prev[labelCacheKey] || [];
            const seen = new Set(existing.map((l) => l.name.toLowerCase()));
            const merged = [...existing];
            for (const name of createdLabels) {
              if (!seen.has(name.toLowerCase())) {
                seen.add(name.toLowerCase());
                merged.push({ name, color: '0EA5E9', description: '' });
              }
            }
            return { ...prev, [labelCacheKey]: merged };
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
        if (isStaleReceipt()) return;
        const msg = err?.message || '保存角色设置失败';
        toast({ variant: 'destructive', title: '保存失败', description: msg });
        throw err;
      } finally {
        endBusy(opId);
      }
    },
    [isWriteLockedNow, beginWriteGuard, state, activeScopeKey, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const loadRepoLabels = React.useCallback(
    async (targetRepoOrScope: string, force = false) => {
      if (!targetRepoOrScope) return;
      const parsed = parseScopeKeyUi(targetRepoOrScope);
      const targetRepo = parsed ? parsed.repo : targetRepoOrScope;
      const targetScope = parsed ? parsed.scopeKey : activeScopeKey;
      const cacheKey = targetScope || targetRepo;
      if (!force && repoLabelsMap[cacheKey]) return;
      setLoadingRepoLabels(true);
      try {
        const res = await callUiTool('ui_list_repo_labels', {
          repo: targetRepo,
          ...(targetScope ? { scopeKey: targetScope } : {}),
        });
        if (Array.isArray(res?.labels)) {
          setRepoLabelsMap((prev) => ({ ...prev, [cacheKey]: res.labels }));
        }
      } catch {
        // non-fatal autocomplete fetch failure
      } finally {
        setLoadingRepoLabels(false);
      }
    },
    [repoLabelsMap, callUiTool, activeScopeKey]
  );

  React.useEffect(() => {
    if (detailSub?.repo && detailTab === 'settings') {
      void loadRepoLabels(resolveEntryScopeKey(detailSub) || detailSub.repo, false);
    }
  }, [detailSub?.repo, detailSub?.scopeKey, detailTab, loadRepoLabels]);

  const handleSyncFactoryDrift = React.useCallback(async () => {
    if (!activeRepo || isWriteLockedNow()) return;
    const isStaleReceipt = beginWriteGuard();
    setSyncingFactoryDrift(true);
    setErrorMsgRef.current('');
    try {
      const res = await callUiTool('ui_import_factory', {
        repo: activeRepo,
        ...(activeScopeKey ? { scopeKey: activeScopeKey } : {}),
        syncMissingLabels: true,
      });
      if (isStaleReceipt(res?.state)) return;
      if (isControlWritePending(res)) {
        toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
        return;
      }
      if (res?.ok === false) {
        throw new Error(res?.error || res?.message || '同步 Factory 配置失败');
      }
      if (res?.state) applyNextState(res.state as AppState);
      if (isWriteLockedNow()) return;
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
        void loadRepoLabels(activeScopeKey || activeRepo, true);
      }
    } catch (err: any) {
      if (isStaleReceipt()) return;
      const msg = err?.message || '同步 Factory 配置失败';
      setErrorMsgRef.current(msg);
      toast({ variant: 'destructive', title: '同步失败', description: msg });
    } finally {
      setSyncingFactoryDrift(false);
    }
  }, [isWriteLockedNow, beginWriteGuard, activeRepo, activeScopeKey, callUiTool, applyNextState, toast, loadRepoLabels]);

  const handleDismissFactoryDrift = React.useCallback(
    async (hash = '') => {
      if (!activeRepo || isWriteLockedNow()) return;
      const isStaleReceipt = beginWriteGuard();
      try {
        const res = await callUiTool('ui_dismiss_factory_drift', {
          repo: activeRepo,
          ...(activeScopeKey ? { scopeKey: activeScopeKey } : {}),
          hash,
        });
        if (isStaleReceipt(res?.state)) return;
        if (res?.state) applyNextState(res.state as AppState);
      } catch {
        // non-fatal
      }
    },
    [isWriteLockedNow, beginWriteGuard, activeRepo, activeScopeKey, callUiTool, applyNextState]
  );

  const handleDeleteSub = React.useCallback(
    async (subscriptionId: string) => {
      if (isWriteLockedNow()) return;
      const isStaleReceipt = beginWriteGuard();
      setErrorMsgRef.current('');
      const opId = beginBusy('删除中...');
      try {
        const res = await callUiTool('ui_delete_subscription', { subscriptionId });
        if (isStaleReceipt(res?.state)) return;
        if (isControlWritePending(res)) {
          toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
          return;
        }
        if (res?.ok === false) {
          throw new Error(res?.error || res?.message || '删除角色失败');
        }
        if (res?.state) applyNextState(res.state as AppState);
        if (isWriteLockedNow()) return;
        setNewRoleDraft(null);
        setDetailTemplateSub(null);
        setDetailSubId('');
        toast('已移除角色订阅');
      } catch (err: any) {
        if (isStaleReceipt()) return;
        const msg = err?.message || '删除角色失败';
        toast({ variant: 'destructive', title: '删除失败', description: msg });
        throw err;
      } finally {
        endBusy(opId);
      }
    },
    [isWriteLockedNow, beginWriteGuard, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleReleaseSlot = React.useCallback(
    async (args: {
      repo?: string;
      scopeKey?: string;
      number?: number;
      memberId?: string;
      slot?: string;
    }) => {
      if (isWriteLockedNow()) return;
      const isStaleReceipt = beginWriteGuard();
      setErrorMsgRef.current('');
      const opId = beginBusy('释放中...');
      try {
        const payload =
          !args.scopeKey && !args.repo && activeRepo
            ? {
                ...args,
                repo: activeRepo,
                ...(activeScopeKey ? { scopeKey: activeScopeKey } : {}),
              }
            : !args.scopeKey && activeScopeKey && args.repo === activeRepo
              ? { ...args, scopeKey: activeScopeKey }
              : args;
        const res = await callUiTool('ui_release_slot', payload);
        if (isStaleReceipt(res?.state)) return;
        if (isControlWritePending(res)) {
          toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
          return;
        }
        if (res?.ok === false) {
          throw new Error(res?.error || res?.message || '释放槽位失败');
        }
        if (res?.state) applyNextState(res.state as AppState);
        if (isWriteLockedNow()) return;
        toast('已释放槽位占用');
      } catch (err: any) {
        if (isStaleReceipt()) return;
        const msg = err?.message || '释放槽位失败';
        setErrorMsgRef.current(msg);
        toast({ variant: 'destructive', title: '操作失败', description: msg });
      } finally {
        endBusy(opId);
      }
    },
    [isWriteLockedNow, beginWriteGuard, activeRepo, activeScopeKey, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleRetryChannelInbox = React.useCallback(
    async (args: {
      id?: number;
      subscriptionId?: string;
      subscriptionIds?: string[];
      repo?: string;
    }) => {
      if (isWriteLockedNow()) return;
      const isStaleReceipt = beginWriteGuard();
      setErrorMsgRef.current('');
      const opId = beginBusy('重试投递...');
      try {
        const hasExplicitScope =
          args.id !== undefined ||
          Boolean(args.subscriptionId) ||
          args.subscriptionIds !== undefined;
        const payload =
          !hasExplicitScope && !args.repo && activeRepo
            ? {
                ...args,
                repo: activeRepo,
                ...(activeScopeKey ? { scopeKey: activeScopeKey } : {}),
              }
            : args;
        const res = await callUiTool('ui_channel_retry_inbox', payload);
        if (isStaleReceipt(res?.state)) return;
        if (isControlWritePending(res)) {
          toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
          return;
        }
        if (res?.ok === false) {
          throw new Error(res?.error || res?.message || '重试外部渠道消息失败');
        }
        if (res?.state) applyNextState(res.state as AppState);
        if (isWriteLockedNow()) return;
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
        if (isStaleReceipt()) return;
        const msg = err?.message || '重试外部渠道消息失败';
        setErrorMsgRef.current(msg);
        toast({ variant: 'destructive', title: '重试失败', description: msg });
      } finally {
        endBusy(opId);
      }
    },
    [isWriteLockedNow, beginWriteGuard, activeRepo, activeScopeKey, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleDismissChannelInbox = React.useCallback(
    async (id: number) => {
      if (isWriteLockedNow()) return;
      const isStaleReceipt = beginWriteGuard();
      setErrorMsgRef.current('');
      try {
        const res = await callUiTool('ui_channel_dismiss_inbox', { id });
        if (isStaleReceipt(res?.state)) return;
        if (isControlWritePending(res)) {
          toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
          return;
        }
        if (res?.ok === false) {
          throw new Error(res?.error || res?.message || '忽略告警失败');
        }
        if (res?.state) applyNextState(res.state as AppState);
        if (isWriteLockedNow()) return;
        toast('已忽略该告警消息');
      } catch (err: any) {
        if (isStaleReceipt()) return;
        const msg = err?.message || '忽略告警失败';
        setErrorMsgRef.current(msg);
        toast({ variant: 'destructive', title: '操作失败', description: msg });
      }
    },
    [isWriteLockedNow, beginWriteGuard, callUiTool, applyNextState, toast]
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
