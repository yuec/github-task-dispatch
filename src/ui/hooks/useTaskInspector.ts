import * as React from 'react';
import type {
  AppState,
  DispatchLogItem,
  SubscriptionConfig,
  TaskChannelThreadItem,
  TaskEvent,
  TaskItem,
} from '@/types';
import { parseScopeKeyUi, resolveEntryScopeKey } from '@/lib/scope';

export interface UseTaskInspectorParams {
  state: AppState | null;
  activeScopeKey?: string;
  activeRepo: string;
  activeTasks: TaskItem[];
  activeSubs: SubscriptionConfig[];
  activeReadyChannelSubs: SubscriptionConfig[];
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

export function useTaskInspector({
  state,
  activeScopeKey = '',
  activeRepo,
  activeTasks,
  activeSubs,
  activeReadyChannelSubs,
  setErrorMsg,
  beginBusy,
  endBusy,
  callUiTool,
  applyNextState,
  toast,
}: UseTaskInspectorParams) {
  const [inspectedTaskKey, setInspectedTaskKey] = React.useState<{
    scopeKey?: string;
    repo: string;
    number: number;
  } | null>(null);
  const [fallbackTask, setFallbackTask] = React.useState<TaskItem | null>(null);
  const [taskEvents, setTaskEvents] = React.useState<TaskEvent[]>([]);
  const [taskLogs, setTaskLogs] = React.useState<DispatchLogItem[]>([]);
  const [triggerSubId, setTriggerSubId] = React.useState<string>('');
  const [triggerSlot, setTriggerSlot] = React.useState<string>('');
  const [dryRunResult, setDryRunResult] = React.useState<any>(null);
  const [taskError, setTaskError] = React.useState<string>('');
  const [dispatchError, setDispatchError] = React.useState<string>('');
  const [taskLoading, setTaskLoading] = React.useState<boolean>(false);
  const [taskRefreshing, setTaskRefreshing] = React.useState<boolean>(false);
  const [isTaskPlaceholder, setIsTaskPlaceholder] = React.useState<boolean>(false);
  const [hasLoadedTaskDetails, setHasLoadedTaskDetails] = React.useState<boolean>(false);

  const taskReadReqIdRef = React.useRef(0);
  const inspectedTaskKeyRef = React.useRef<{ scopeKey?: string; repo: string; number: number } | null>(null);
  inspectedTaskKeyRef.current = inspectedTaskKey;
  const isTaskPlaceholderRef = React.useRef(false);
  isTaskPlaceholderRef.current = isTaskPlaceholder;
  const setErrorMsgRef = React.useRef(setErrorMsg);
  setErrorMsgRef.current = setErrorMsg;

  const matchesInspectedScope = React.useCallback(
    (entry: { scopeKey?: string; repo?: string } | null | undefined) => {
      if (!entry || !inspectedTaskKey) return false;
      if (entry.repo !== inspectedTaskKey.repo) return false;
      const targetSk = inspectedTaskKey.scopeKey || activeScopeKey;
      if (!targetSk) return true;
      const entrySk = resolveEntryScopeKey(entry);
      return !entrySk || entrySk === targetSk;
    },
    [inspectedTaskKey, activeScopeKey]
  );

  const matchedActiveTask = React.useMemo(() => {
    if (
      !inspectedTaskKey ||
      inspectedTaskKey.repo !== activeRepo ||
      (activeScopeKey && inspectedTaskKey.scopeKey && inspectedTaskKey.scopeKey !== activeScopeKey)
    ) {
      return null;
    }
    return (
      activeTasks.find(
        (t) => matchesInspectedScope(t) && t.number === inspectedTaskKey.number
      ) || null
    );
  }, [inspectedTaskKey, activeRepo, activeScopeKey, activeTasks, matchesInspectedScope]);

  const inspectedTask = React.useMemo(() => {
    if (
      !inspectedTaskKey ||
      inspectedTaskKey.repo !== activeRepo ||
      (activeScopeKey && inspectedTaskKey.scopeKey && inspectedTaskKey.scopeKey !== activeScopeKey)
    ) {
      return null;
    }
    return matchedActiveTask || fallbackTask;
  }, [inspectedTaskKey, activeRepo, activeScopeKey, matchedActiveTask, fallbackTask]);

  const effectiveIsPlaceholder = Boolean(inspectedTask && isTaskPlaceholder && !matchedActiveTask);

  const inspectedTaskThread = React.useMemo((): TaskChannelThreadItem | null => {
    if (!inspectedTask) return null;
    const targetScope =
      inspectedTaskKey?.scopeKey || resolveEntryScopeKey(inspectedTask) || activeScopeKey;
    const activeSubChannelMap = new Map(
      activeReadyChannelSubs.map((s) => [s.id, String(s.humanChannel?.channelId || '').trim()])
    );
    const matches = (state?.taskChannelThreads || []).filter((t) => {
      if (t.repo !== inspectedTask.repo || Number(t.number) !== Number(inspectedTask.number)) {
        return false;
      }
      const entryScope = resolveEntryScopeKey(t);
      return !targetScope || !entryScope || entryScope === targetScope;
    });
    const activeMatch = matches.find((t) => {
      const activeChannelId = activeSubChannelMap.get(t.subscription_id);
      return Boolean(activeChannelId && activeChannelId === t.channel_id);
    });
    if (activeMatch) return activeMatch;
    return activeReadyChannelSubs.length === 0 ? matches[0] || null : null;
  }, [inspectedTask, inspectedTaskKey?.scopeKey, activeScopeKey, state?.taskChannelThreads, activeReadyChannelSubs]);

  const loadTaskDetails = React.useCallback(
    async (task: TaskItem, refresh = false, opts?: { isPlaceholder?: boolean }) => {
      const reqId = ++taskReadReqIdRef.current;
      const prevKey = inspectedTaskKeyRef.current;
      const taskScope = resolveEntryScopeKey(task) || activeScopeKey;
      const isSameTask = Boolean(
        prevKey &&
          prevKey.repo === task.repo &&
          Number(prevKey.number) === Number(task.number) &&
          (prevKey.scopeKey || '') === taskScope
      );
      const nextIsPlaceholder =
        opts?.isPlaceholder !== undefined
          ? opts.isPlaceholder
          : isSameTask
            ? isTaskPlaceholderRef.current
            : false;

      if (!isSameTask) {
        setTaskEvents([]);
        setTaskLogs([]);
        setHasLoadedTaskDetails(false);
      }
      setIsTaskPlaceholder(nextIsPlaceholder);
      isTaskPlaceholderRef.current = nextIsPlaceholder;
      setTaskLoading(nextIsPlaceholder);
      setTaskRefreshing(!nextIsPlaceholder);
      setTaskError('');
      setDispatchError('');
      setInspectedTaskKey({ scopeKey: taskScope, repo: task.repo, number: task.number });
      setFallbackTask(task);
      setDryRunResult(null);

      const defaultSub = activeSubs.find((s) => s.enabled)?.id || activeSubs[0]?.id || '';
      setTriggerSubId((prev) => (activeSubs.some((s) => s.id === prev) ? prev : defaultSub));
      setTriggerSlot('');

      try {
        const res = await callUiTool('ui_read_task', {
          repo: task.repo,
          ...(taskScope ? { scopeKey: taskScope } : {}),
          number: task.number,
          refresh,
        });
        if (reqId !== taskReadReqIdRef.current) return;
        const nextItem = res?.item || res?.task;
        if (nextItem) setFallbackTask(nextItem);
        setIsTaskPlaceholder(false);
        isTaskPlaceholderRef.current = false;
        setHasLoadedTaskDetails(true);
        setTaskEvents(Array.isArray(res?.events) ? res.events : []);
        const nextLogs = res?.dispatchLogs || res?.logs;
        setTaskLogs(Array.isArray(nextLogs) ? nextLogs : []);
      } catch (err: any) {
        if (reqId !== taskReadReqIdRef.current) return;
        const msg = err?.message || '读取任务详情失败';
        setTaskError(msg);
        toast({ variant: 'destructive', title: '读取失败', description: msg });
      } finally {
        if (reqId === taskReadReqIdRef.current) {
          setTaskLoading(false);
          setTaskRefreshing(false);
        }
      }
    },
    [activeScopeKey, activeSubs, callUiTool, toast]
  );

  const openTaskByRepoAndNumber = React.useCallback(
    (repoSlugOrScope: string, num: number) => {
      const parsed = parseScopeKeyUi(repoSlugOrScope);
      const repoSlug = parsed ? parsed.repo : repoSlugOrScope;
      const targetScope = parsed ? parsed.scopeKey : activeScopeKey;
      const existing =
        activeTasks.find(
          (t) => Number(t.number) === Number(num) && t.repo === repoSlug && (!targetScope || !resolveEntryScopeKey(t) || resolveEntryScopeKey(t) === targetScope)
        ) ||
        (state?.tasks || []).find((t) => {
          if (t.repo !== repoSlug || Number(t.number) !== Number(num)) return false;
          const entryScope = resolveEntryScopeKey(t);
          return !targetScope || !entryScope || entryScope === targetScope;
        });
      const placeholderHost =
        parseScopeKeyUi(targetScope)?.gitHost ||
        (state?.config?.repos || []).find((r) => resolveEntryScopeKey(r) === targetScope)?.gitHost ||
        'github.com';
      const targetTask: TaskItem = existing || {
        repo: repoSlug,
        ...(targetScope ? { scopeKey: targetScope } : {}),
        number: Number(num),
        kind: 'issue',
        title: `#${num}`,
        body: '',
        state: 'open',
        is_draft: false,
        is_merged: false,
        author_login: '',
        html_url: `https://${placeholderHost}/${repoSlug}/issues/${num}`,
        labels: [],
        stage: '',
        priority: '',
        priority_rank: 99,
        track: '',
        is_best_of_2: false,
        has_winner: false,
        has_human_override: false,
        active_leases: {},
        updated_at_iso: '',
        updated_at_ms: 0,
      };
      void loadTaskDetails(targetTask, !existing, { isPlaceholder: !existing });
    },
    [activeScopeKey, activeTasks, state?.tasks, loadTaskDetails]
  );

  const handleTriggerDispatch = React.useCallback(
    async (dryRun: boolean): Promise<boolean> => {
      if (!inspectedTask || !triggerSubId) return false;
      const opId = beginBusy(dryRun ? '预演中...' : '派发中...');
      setErrorMsgRef.current('');
      setDispatchError('');
      try {
        const targetScope = resolveEntryScopeKey(inspectedTask) || activeScopeKey;
        const res = await callUiTool('ui_trigger_dispatch', {
          repo: inspectedTask.repo,
          ...(targetScope ? { scopeKey: targetScope } : {}),
          number: inspectedTask.number,
          subscriptionId: triggerSubId,
          slot: triggerSlot || undefined,
          dryRun,
        });
        if (dryRun) {
          setDryRunResult(res?.triggerResult || res);
          return false;
        }
        if (res?.state) applyNextState(res.state as AppState);
        await loadTaskDetails(inspectedTask, false);

        const tr = res?.triggerResult;
        if (tr && tr.dispatched === false) {
          const st = String(tr.status || '');
          const detail = String(tr.detail || tr.reason || st || '未触发派发');
          const title =
            st === 'unconfigured'
              ? '角色尚未绑定窗口'
              : st === 'queued_busy'
                ? '角色忙碌，未立即派发'
                : st.startsWith('skipped_')
                  ? '派发已跳过'
                  : st === 'failed'
                    ? '手动派发失败'
                    : st === 'unconfirmed'
                      ? '请检查原对话'
                      : '未触发派发';
          setDispatchError(detail);
          toast({ variant: 'destructive', title, description: detail });
          return false;
        }

        toast({
          title: tr?.deliveryId ? tr.detail : '已触发手动派发',
          description: `#${inspectedTask.number}`,
        });
        return true;
      } catch (err: any) {
        const msg = err?.message || '派发任务失败';
        setDispatchError(msg);
        toast({ variant: 'destructive', title: '派发失败', description: msg });
        return false;
      } finally {
        endBusy(opId);
      }
    },
    [
      activeScopeKey,
      inspectedTask,
      triggerSubId,
      triggerSlot,
      beginBusy,
      endBusy,
      callUiTool,
      applyNextState,
      loadTaskDetails,
      toast,
    ]
  );

  const handlePostComment = React.useCallback(
    async (body: string) => {
      if (!inspectedTask || !body.trim()) return false;
      const opId = beginBusy('发布中...');
      setErrorMsgRef.current('');
      setTaskError('');
      try {
        const targetScope = resolveEntryScopeKey(inspectedTask) || activeScopeKey;
        const res = await callUiTool('ui_post_comment', {
          repo: inspectedTask.repo,
          ...(targetScope ? { scopeKey: targetScope } : {}),
          number: inspectedTask.number,
          body,
        });
        if (res?.state) applyNextState(res.state as AppState);
        if (res?.item) {
          setFallbackTask(res.item as TaskItem);
          setIsTaskPlaceholder(false);
          isTaskPlaceholderRef.current = false;
          setHasLoadedTaskDetails(true);
        }
        if (Array.isArray(res?.events)) setTaskEvents(res.events as TaskEvent[]);
        if (Array.isArray(res?.dispatchLogs)) setTaskLogs(res.dispatchLogs as DispatchLogItem[]);
        if (res?.syncWarning) {
          toast({
            variant: 'destructive',
            title: '评论已发布，但刷新任务详情失败',
            description: String(res.syncWarning),
          });
        } else {
          toast({ title: '评论已发布', description: `#${inspectedTask.number}` });
        }
        return true;
      } catch (err: any) {
        const msg = err?.message || '发布评论失败';
        setTaskError(msg);
        toast({ variant: 'destructive', title: '发送失败', description: msg });
        return false;
      } finally {
        endBusy(opId);
      }
    },
    [activeScopeKey, inspectedTask, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const clearTaskSelectionState = () => {
    taskReadReqIdRef.current += 1;
    setInspectedTaskKey(null);
    setFallbackTask(null);
    setTaskEvents([]);
    setTaskLogs([]);
    setDryRunResult(null);
    setTaskError('');
    setDispatchError('');
    setTaskLoading(false);
    setTaskRefreshing(false);
    setIsTaskPlaceholder(false);
    isTaskPlaceholderRef.current = false;
    setHasLoadedTaskDetails(false);
  };

  const closeTaskSheet = () => {
    clearTaskSelectionState();
  };

  const resetTaskSelection = () => {
    clearTaskSelectionState();
  };

  const handleTriggerSubChange = (id: string) => {
    setTriggerSubId(id);
    setDryRunResult(null);
    setDispatchError('');
  };

  const handleTriggerSlotChange = (slot: string) => {
    setTriggerSlot(slot);
    setDryRunResult(null);
    setDispatchError('');
  };

  return {
    inspectedTask,
    inspectedTaskThread,
    taskEvents,
    taskLogs,
    triggerSubId,
    triggerSlot,
    dryRunResult,
    taskError,
    dispatchError,
    taskLoading,
    taskRefreshing,
    isTaskPlaceholder: effectiveIsPlaceholder,
    hasLoadedTaskDetails,
    setDispatchError,
    loadTaskDetails,
    openTaskByRepoAndNumber,
    handleTriggerDispatch,
    handlePostComment,
    closeTaskSheet,
    resetTaskSelection,
    handleTriggerSubChange,
    handleTriggerSlotChange,
  };
}
