import * as React from 'react';
import type { AppState } from '@/types';
import type { GithubRepoSummary } from '@/components/ConnectRepoView';
import {
  isRemoteCenterFenced,
  isStaleBusinessReceipt,
  isThinClientOfflineState,
  isUiWriteLocked,
  matchesRepoScope,
  parseScopeKeyUi,
  resolveEntryScopeKey,
  resolveStateScopeKey,
} from '@/lib/scope';
import { resolveEffectiveGithubAccount, resolveSidecarPauseReason } from '@/lib/status';
import { isControlWritePending, WAVE2_READONLY_HINT } from '@/lib/utils';

function getHealthCheckStateSig(s: AppState | null | undefined): string {
  if (!s) return '';
  return [
    s.controlMode || '',
    s.connectionState || '',
    Boolean(s.readonlySnapshot),
    s.clusterRole || '',
    Number(s.lastSyncedAt || 0),
    Number(s.controlEpoch || 0),
    Number(s.maxKnownEpoch || 0),
    s.fencedReason || '',
    s.offlineReason || '',
  ].join('|');
}

export interface UseRepoOperationsParams {
  state: AppState | null;
  stateRef?: React.MutableRefObject<AppState | null>;
  activeScopeKey?: string;
  activeScopeKeyRef?: React.MutableRefObject<string>;
  activeRepo: string;
  activeRepoRef: React.MutableRefObject<string>;
  stateEpochRef: React.MutableRefObject<number>;
  writeLockEpochRef?: React.MutableRefObject<number>;
  dispatchTogglingRef: React.MutableRefObject<boolean>;
  thisWindowConvId: string;
  setActiveScopeKey?: (scopeKey: string) => void;
  setActiveRepo: (repo: string) => void;
  setErrorMsg: (msg: string) => void;
  onResetTransientOnRepoSwitch: () => void;
  beginBusy: (label: string) => number;
  endBusy: (id: number) => void;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  applyNextState: (
    next: AppState,
    opts?: { allowClearConversationId?: boolean; resetActiveRepo?: boolean; fromPoll?: boolean }
  ) => void;
  refreshState: (opts?: { scopeKey?: string }) => Promise<any>;
  toast: (opts: any) => void;
}

export function useRepoOperations({
  state,
  stateRef,
  activeScopeKey = '',
  activeScopeKeyRef,
  activeRepo,
  activeRepoRef,
  stateEpochRef,
  writeLockEpochRef,
  dispatchTogglingRef,
  thisWindowConvId,
  setActiveScopeKey,
  setActiveRepo,
  setErrorMsg,
  onResetTransientOnRepoSwitch,
  beginBusy,
  endBusy,
  callUiTool,
  applyNextState,
  refreshState,
  toast,
}: UseRepoOperationsParams) {
  const [changingRepo, setChangingRepo] = React.useState<boolean>(false);
  const [ghRepos, setGhRepos] = React.useState<GithubRepoSummary[]>([]);
  const [ghReposStatus, setGhReposStatus] = React.useState<'idle' | 'loading' | 'done' | 'error'>(
    'idle'
  );
  const [ghReposError, setGhReposError] = React.useState<string>('');
  const [connectError, setConnectError] = React.useState<string>('');
  const [connectingRepo, setConnectingRepo] = React.useState<string>('');
  const [dispatchToggling, setDispatchToggling] = React.useState<boolean>(false);
  const [checkingHealth, setCheckingHealth] = React.useState<boolean>(false);

  const ghReposLoading = ghReposStatus === 'loading';
  const isThinClientOffline = isThinClientOfflineState(state);
  const showConnectView =
    Boolean(thisWindowConvId) && (!activeRepo || changingRepo) && !isThinClientOffline;
  const showConnectViewRef = React.useRef(showConnectView);
  showConnectViewRef.current = showConnectView;

  const stateLatestRef = React.useRef(state);
  stateLatestRef.current = state;
  const getLatestState = React.useCallback(
    () => stateRef?.current ?? stateLatestRef.current,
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
  const beginWriteGuard = React.useCallback(
    (startStateEpoch = stateEpochRef.current) => {
      const startWriteLockEpoch = getWriteLockEpoch();
      const wasWriteLockedAtStart = isWriteLockedNow();
      return (incomingState?: AppState | null) =>
        isStaleBusinessReceipt({
          startWriteLockEpoch,
          currentWriteLockEpoch: getWriteLockEpoch(),
          startStateEpoch,
          currentStateEpoch: stateEpochRef.current,
          wasWriteLockedAtStart,
          latestState: getLatestState(),
          incomingState,
        });
    },
    [getLatestState, getWriteLockEpoch, isWriteLockedNow, stateEpochRef]
  );
  const setActiveRepoRef = React.useRef(setActiveRepo);
  setActiveRepoRef.current = setActiveRepo;
  const setErrorMsgRef = React.useRef(setErrorMsg);
  setErrorMsgRef.current = setErrorMsg;
  const checkHealthReqSeqRef = React.useRef(0);
  const onResetTransientRef = React.useRef(onResetTransientOnRepoSwitch);
  onResetTransientRef.current = onResetTransientOnRepoSwitch;

  const refreshGithubRepos = React.useCallback(async () => {
    setGhReposStatus('loading');
    setGhReposError('');
    setConnectError('');
    try {
      const res = await callUiTool('ui_list_github_repos');
      if (res?.ok === false) {
        throw new Error(
          res?.error || res?.message || res?.code || res?.errorCode || '拉取 GitHub 仓库列表失败'
        );
      }
      setGhRepos(Array.isArray(res?.repos) ? res.repos : []);
      setGhReposStatus('done');
    } catch (err: any) {
      const msg = err?.message || '拉取 GitHub 仓库列表失败';
      setGhReposError(msg);
      setGhReposStatus('error');
    }
  }, [callUiTool]);

  const prevShowConnectRef = React.useRef<boolean>(false);
  React.useEffect(() => {
    if (!state) return;
    const isReadonlyOffline =
      state.connectionState === 'control_offline' || Boolean(state.readonlySnapshot);
    const isReadonlyFenced = isRemoteCenterFenced(state);
    const entering = showConnectView && !prevShowConnectRef.current;
    prevShowConnectRef.current = showConnectView;
    if (
      showConnectView &&
      !isReadonlyOffline &&
      !isReadonlyFenced &&
      (ghReposStatus === 'idle' || (entering && ghReposStatus === 'error'))
    ) {
      void refreshGithubRepos();
    }
  }, [state, showConnectView, ghReposStatus, refreshGithubRepos]);

  const handleConnectRepo = React.useCallback(
    async (repo: string, localPath?: string) => {
      if (isWriteLockedNow()) return;
      const isStaleReceipt = beginWriteGuard();
      setErrorMsgRef.current('');
      setConnectError('');
      setConnectingRepo(repo);
      try {
        const isThinClientMode = getLatestState()?.controlMode === 'thin-client';
        const res = await callUiTool('ui_connect_repo', {
          repo,
          ...(!isThinClientMode && localPath ? { localPath } : {}),
        });
        if (isStaleReceipt(res?.state)) return;
        if (isControlWritePending(res)) {
          toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
          return;
        }
        if (res?.ok === false) {
          throw new Error(res?.error || res?.message || res?.code || res?.errorCode || '接入仓库失败');
        }
        const targetRepo = res?.connectResult?.repo?.repo || res?.state?.sessionRepo || repo;
        const targetScopeKey =
          res?.connectResult?.repo?.scopeKey ||
          resolveEntryScopeKey(res?.connectResult?.repo) ||
          res?.state?.sessionScopeKey ||
          resolveStateScopeKey(res?.state as AppState | undefined, targetRepo) ||
          resolveStateScopeKey(getLatestState(), targetRepo);
        if (res?.state) {
          stateEpochRef.current += 1;
          activeRepoRef.current = targetRepo;
          if (targetScopeKey && activeScopeKeyRef) {
            activeScopeKeyRef.current = targetScopeKey;
            setActiveScopeKey?.(targetScopeKey);
          } else {
            setActiveRepoRef.current(targetRepo);
          }
          applyNextState(res.state as AppState);
          if (targetScopeKey && activeScopeKeyRef && !activeScopeKeyRef.current) {
            activeScopeKeyRef.current = targetScopeKey;
            setActiveScopeKey?.(targetScopeKey);
          }
          if (!activeRepoRef.current && targetRepo) {
            activeRepoRef.current = targetRepo;
            if (!targetScopeKey) {
              setActiveRepoRef.current(targetRepo);
            }
          }
          if (isWriteLockedNow()) return;
        } else {
          const refreshed = await refreshState(targetScopeKey ? { scopeKey: targetScopeKey } : undefined);
          if (isStaleReceipt(refreshed) || isWriteLockedNow()) return;
          stateEpochRef.current += 1;
          activeRepoRef.current = targetRepo;
          if (targetScopeKey && activeScopeKeyRef) {
            activeScopeKeyRef.current = targetScopeKey;
            setActiveScopeKey?.(targetScopeKey);
          } else {
            setActiveRepoRef.current(targetRepo);
          }
        }
        setChangingRepo(false);
        const factoryProbeError = String(res?.connectResult?.factoryProbeError || '').trim();
        if (factoryProbeError) {
          toast({
            variant: 'destructive',
            title: `${targetRepo} 已按普通仓库接入`,
            description: `Factory 配置探测异常：${factoryProbeError}`,
          });
        } else {
          toast({ title: '仓库已接入', description: targetRepo });
        }
      } catch (err: any) {
        if (isStaleReceipt()) return;
        const msg = err?.message || '接入仓库失败';
        setConnectError(msg);
        if (!showConnectViewRef.current) {
          toast({ variant: 'destructive', title: '接入失败', description: msg });
        }
      } finally {
        setConnectingRepo('');
      }
    },
    [isWriteLockedNow, beginWriteGuard, getLatestState, callUiTool, applyNextState, refreshState, toast]
  );

  const handleLinkExistingRepo = React.useCallback(
    async (repoOrScope: string, explicitScopeKey?: string) => {
      if (isWriteLockedNow()) return;
      const isStaleReceipt = beginWriteGuard();
      const parsed = parseScopeKeyUi(repoOrScope);
      const repo = parsed ? parsed.repo : repoOrScope;
      const scopeKey = explicitScopeKey || (parsed ? parsed.scopeKey : '');
      setErrorMsgRef.current('');
      setConnectError('');
      setConnectingRepo(scopeKey || repo);
      try {
        const res = await callUiTool('ui_bind_conversation_repo', {
          repo,
          ...(scopeKey ? { scopeKey } : {}),
        });
        if (isStaleReceipt(res?.state)) return;
        const writePending = isControlWritePending(res);
        if (writePending) {
          const matchedConfigured = (getLatestState()?.config?.repos || []).find((r) =>
            scopeKey
              ? resolveEntryScopeKey(r) === scopeKey
              : String(r.repo || '').toLowerCase() === repo.toLowerCase()
          );
          if (!matchedConfigured) {
            toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
            return;
          }
          const previewScope = resolveEntryScopeKey(matchedConfigured) || scopeKey;
          const refreshed = await refreshState(previewScope ? { scopeKey: previewScope } : undefined);
          if (!refreshed || isUiWriteLocked(refreshed) || isWriteLockedNow() || isStaleReceipt(refreshed)) {
            return;
          }
          stateEpochRef.current += 1;
          activeRepoRef.current = matchedConfigured.repo;
          if (previewScope && activeScopeKeyRef) {
            activeScopeKeyRef.current = previewScope;
            setActiveScopeKey?.(previewScope);
          } else {
            setActiveRepoRef.current(matchedConfigured.repo);
          }
          setChangingRepo(false);
          toast({
            title: '已切换预览仓库',
            description: `${matchedConfigured.repo}（${WAVE2_READONLY_HINT}）`,
          });
          return;
        }
        if (res?.ok === false) {
          throw new Error(res?.error || res?.message || '关联仓库失败');
        }
        const targetRepo = res?.sessionRepo || res?.state?.sessionRepo || repo;
        const targetScope =
          res?.sessionScopeKey ||
          res?.state?.sessionScopeKey ||
          scopeKey ||
          resolveStateScopeKey(getLatestState(), targetRepo);
        if (res?.state) {
          stateEpochRef.current += 1;
          if (targetScope && activeScopeKeyRef) {
            activeScopeKeyRef.current = targetScope;
            setActiveScopeKey?.(targetScope);
          }
          activeRepoRef.current = targetRepo;
          applyNextState(res.state as AppState);
          if (!targetScope || !activeScopeKeyRef) {
            setActiveRepoRef.current(targetRepo);
          }
          if (isWriteLockedNow()) return;
        } else {
          const refreshed = await refreshState(targetScope ? { scopeKey: targetScope } : undefined);
          if (isStaleReceipt(refreshed) || isWriteLockedNow()) return;
          stateEpochRef.current += 1;
          if (targetScope && activeScopeKeyRef) {
            activeScopeKeyRef.current = targetScope;
            setActiveScopeKey?.(targetScope);
          }
          activeRepoRef.current = targetRepo;
          if (!targetScope || !activeScopeKeyRef) {
            setActiveRepoRef.current(targetRepo);
          }
        }
        setChangingRepo(false);
        toast({ title: '已关联到当前对话', description: targetRepo });
      } catch (err: any) {
        if (isStaleReceipt()) return;
        const msg = err?.message || '关联仓库失败';
        setConnectError(msg);
        toast({ variant: 'destructive', title: '关联失败', description: msg });
      } finally {
        setConnectingRepo('');
      }
    },
    [isWriteLockedNow, beginWriteGuard, getLatestState, callUiTool, applyNextState, refreshState, toast]
  );

  const handleChangeConversationRepo = React.useCallback(() => {
    if (!thisWindowConvId || isWriteLockedNow()) return;
    setErrorMsgRef.current('');
    setConnectError('');
    onResetTransientRef.current();
    setChangingRepo(true);
  }, [thisWindowConvId, isWriteLockedNow]);

  const handleApplySimplePreset = React.useCallback(async () => {
    if (!activeRepo || isWriteLockedNow()) return;
    const isStaleReceipt = beginWriteGuard();
    setErrorMsgRef.current('');
    const opId = beginBusy('套用模板中...');
    try {
      const res = await callUiTool('ui_apply_preset', {
        repo: activeRepo,
        ...(activeScopeKey ? { scopeKey: activeScopeKey } : {}),
        preset: 'simple',
      });
      if (isStaleReceipt(res?.state)) return;
      if (isControlWritePending(res)) {
        toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
        return;
      }
      if (res?.ok === false) {
        throw new Error(res?.error || res?.message || '应用极简模式失败');
      }
      if (res?.state) applyNextState(res.state as AppState);
      if (isWriteLockedNow()) return;
      toast({ title: '已启用极简双角色模式', description: '下一步为角色绑定或设置窗口。' });
    } catch (err: any) {
      if (isStaleReceipt()) return;
      const msg = err?.message || '应用极简模式失败';
      setErrorMsgRef.current(msg);
      toast({ variant: 'destructive', title: '应用失败', description: msg });
    } finally {
      endBusy(opId);
    }
  }, [activeRepo, activeScopeKey, isWriteLockedNow, beginWriteGuard, beginBusy, endBusy, callUiTool, applyNextState, toast]);

  const handleToggleDispatch = React.useCallback(
    async (nextVal: boolean) => {
      if (dispatchTogglingRef.current || isWriteLockedNow()) return;
      dispatchTogglingRef.current = true;
      const reqEpoch = stateEpochRef ? ++stateEpochRef.current : 0;
      const isStaleReceipt = beginWriteGuard(reqEpoch);
      setDispatchToggling(true);
      setErrorMsgRef.current('');
      const opId = beginBusy(nextVal ? '开启中...' : '暂停中...');
      try {
        const res = await callUiTool('ui_save_config', { dispatchEnabled: nextVal });
        if (isStaleReceipt(res?.state)) return;
        if (isControlWritePending(res)) {
          const latestState = getLatestState();
          if (res?.state) {
            applyNextState(res.state as AppState);
          } else if (latestState) {
            applyNextState({
              ...latestState,
              config: { ...latestState.config, dispatchEnabled: !nextVal },
            });
          }
          toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
          return;
        }
        if (res?.ok === false) {
          const latestState = getLatestState();
          if (res?.state) {
            applyNextState(res.state as AppState);
          } else if (latestState) {
            applyNextState({
              ...latestState,
              config: { ...latestState.config, dispatchEnabled: !nextVal },
            });
          }
          throw new Error(res?.error || res?.message || '切换自动派发状态失败');
        }
        if (res?.state) applyNextState(res.state as AppState);
        if (isWriteLockedNow()) return;
        toast(nextVal ? '已开启自动派发' : '已暂停自动派发');
      } catch (err: any) {
        if (isStaleReceipt()) return;
        const msg = err?.message || '切换自动派发状态失败';
        setErrorMsgRef.current(msg);
        toast({ variant: 'destructive', title: '操作失败', description: msg });
      } finally {
        endBusy(opId);
        dispatchTogglingRef.current = false;
        setDispatchToggling(false);
      }
    },
    [isWriteLockedNow, beginWriteGuard, getLatestState, beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleSyncNow = React.useCallback(async () => {
    if (isWriteLockedNow()) return;
    setErrorMsgRef.current('');
    const reqEpoch = stateEpochRef ? ++stateEpochRef.current : 0;
    const isStaleReceipt = beginWriteGuard(reqEpoch);
    const opId = beginBusy('同步中...');
    try {
      const res = await callUiTool(
        'ui_sync_now',
        activeScopeKey
          ? { repo: activeRepo, scopeKey: activeScopeKey }
          : activeRepo
            ? { repo: activeRepo }
            : {}
      );
      if (isStaleReceipt(res?.state)) return;
      if (isControlWritePending(res)) {
        toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
        return;
      }
      if (res?.ok === false) {
        throw new Error(res?.error || res?.message || '同步仓库任务失败');
      }
      if (res?.state) applyNextState(res.state as AppState);
      if (isWriteLockedNow()) return;
      const sr = res?.syncResult;
      const syncErr =
        sr?.error ||
        sr?.lastError ||
        (Array.isArray(sr?.syncResults)
          ? sr.syncResults.find((x: any) => x?.error)?.error
          : '') ||
        '';
      if (syncErr) {
        const msg = String(syncErr);
        setErrorMsgRef.current(msg);
        toast({ variant: 'destructive', title: '同步未完全成功', description: msg });
      } else {
        toast(activeRepo ? `已同步 ${activeRepo}` : '已完成同步');
      }
    } catch (err: any) {
      if (isStaleReceipt()) return;
      const msg = err?.message || '同步仓库任务失败';
      setErrorMsgRef.current(msg);
      toast({ variant: 'destructive', title: '同步失败', description: msg });
    } finally {
      endBusy(opId);
    }
  }, [isWriteLockedNow, beginWriteGuard, beginBusy, endBusy, callUiTool, activeRepo, activeScopeKey, applyNextState, toast]);

  const handleDeleteRepo = React.useCallback(
    async (repo: string) => {
      if (isWriteLockedNow()) return;
      const isStaleReceipt = beginWriteGuard();
      setErrorMsgRef.current('');
      const opId = beginBusy('移除仓库...');
      try {
        const parsed = parseScopeKeyUi(repo);
        const repoSlug = parsed ? parsed.repo : repo;
        const targetScope = parsed ? parsed.scopeKey : activeScopeKey;
        const res = await callUiTool('ui_delete_repo', {
          repo: repoSlug,
          ...(targetScope ? { scopeKey: targetScope } : {}),
        });
        if (isStaleReceipt(res?.state)) return;
        if (isControlWritePending(res)) {
          toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
          return;
        }
        if (res?.ok === false) {
          throw new Error(res?.error || res?.message || '移除仓库失败');
        }
        if (res?.state) applyNextState(res.state as AppState);
        if (isWriteLockedNow()) return;
        setChangingRepo(false);
        toast({ title: '已移除仓库接入', description: repo });
      } catch (err: any) {
        if (isStaleReceipt()) return;
        const msg = err?.message || '移除仓库失败';
        toast({ variant: 'destructive', title: '移除失败', description: msg });
        throw err;
      } finally {
        endBusy(opId);
      }
    },
    [isWriteLockedNow, beginWriteGuard, beginBusy, endBusy, callUiTool, activeScopeKey, applyNextState, toast]
  );

  const capabilities = state?.hostInfo?.capabilities;
  const sidecar = state?.sidecar;
  const canStartSidecar =
    state?.controlMode !== 'thin-client' &&
    capabilities?.sidecarControl === 'panel-managed' &&
    capabilities?.sidecarHost === 'managed-child' &&
    !sidecar?.running &&
    sidecar?.status !== 'unresponsive';
  const sidecarStarting = canStartSidecar && sidecar?.status === 'starting';
  const sidecarPaused = canStartSidecar && sidecar?.status === 'paused';
  const sidecarOptional = canStartSidecar && !state?.config?.dispatchEnabled;

  const handleCheckHealth = React.useCallback(async () => {
    const reqSeq = ++checkHealthReqSeqRef.current;
    const startSig = getHealthCheckStateSig(getLatestState());
    setCheckingHealth(true);
    setErrorMsgRef.current('');
    const reqEpoch = stateEpochRef ? ++stateEpochRef.current : 0;
    const isStaleCheck = () =>
      reqSeq !== checkHealthReqSeqRef.current ||
      (Boolean(stateEpochRef) && reqEpoch !== stateEpochRef.current) ||
      getHealthCheckStateSig(getLatestState()) !== startSig;
    try {
      const checkScopeKey = activeScopeKeyRef?.current || activeScopeKey || '';
      const checkParams = canStartSidecar
        ? { startSidecar: true }
        : state?.controlMode === 'thin-client' && checkScopeKey
          ? { scopeKey: checkScopeKey }
          : {};
      const res = await callUiTool('ui_check_health', checkParams);
      if (isStaleCheck()) return;
      if (res?.state) applyNextState(res.state as AppState);
      const isThinClientRes =
        res?.controlMode === 'thin-client' ||
        res?.state?.controlMode === 'thin-client' ||
        state?.controlMode === 'thin-client';
      if (isThinClientRes) {
        const nextOffline =
          res?.connectionState === 'control_offline' ||
          Boolean(res?.readonlySnapshot) ||
          res?.state?.connectionState === 'control_offline' ||
          Boolean(res?.state?.readonlySnapshot);
        const nextFenced = isRemoteCenterFenced({
          controlMode: 'thin-client',
          connectionState: nextOffline ? 'control_offline' : 'online',
          readonlySnapshot: nextOffline,
          clusterRole: res?.clusterRole ?? res?.state?.clusterRole,
        });
        const nextFencedReason = String(
          res?.fencedReason || res?.state?.fencedReason || res?.clusterRole || res?.state?.clusterRole || ''
        ).trim();
        toast(
          nextOffline
            ? {
                variant: 'destructive',
                title: 'Control 仍处于离线状态',
                description:
                  res?.offlineReason ||
                  res?.state?.offlineReason ||
                  '请检查 Control 进程或手动 HTTPS 地址',
              }
            : nextFenced
              ? {
                  variant: 'destructive',
                  title: '远端 Center 处于护栏保护态',
                  description: nextFencedReason
                    ? `护栏原因：${nextFencedReason}，请在远端 Center 主机恢复`
                    : '请在远端 Center 主机排查并执行 dispatch control claim',
                }
              : { title: '连接状态正常' }
        );
        return;
      }
      const sidecarOk = Boolean(res?.sidecar?.running ?? res?.state?.sidecar?.running);
      const authOk = Boolean(res?.auth?.ok ?? res?.state?.auth?.ok);
      if (authOk && showConnectView && ghReposStatus === 'error') void refreshGithubRepos();
      if (sidecarOk && authOk) {
        toast(canStartSidecar ? 'Sidecar 已启动' : '运行状态正常');
      } else if (!sidecarOk) {
        toast({
          variant: 'destructive',
          title: 'Sidecar 仍未运行',
          description: res?.sidecar?.lastError || '自动派发暂不可用',
        });
      } else {
        toast({
          variant: 'destructive',
          title: 'GitHub 连接检查失败',
          description: res?.auth?.error || '请先执行 gh auth login',
        });
      }
    } catch (err: any) {
      if (isStaleCheck()) return;
      const msg = err?.message || '检查运行健康状态失败';
      setErrorMsgRef.current(msg);
      toast({ variant: 'destructive', title: '检查失败', description: msg });
    } finally {
      if (reqSeq === checkHealthReqSeqRef.current) setCheckingHealth(false);
    }
  }, [
    callUiTool,
    applyNextState,
    canStartSidecar,
    state?.controlMode,
    showConnectView,
    ghReposStatus,
    refreshGithubRepos,
    toast,
  ]);

  let healthIssue = '';
  if (state) {
    const activeRepoConfig = activeScopeKey
      ? (state.config?.repos || []).find((r) => resolveEntryScopeKey(r) === activeScopeKey) || null
      : activeRepo
        ? (state.config?.repos || []).find((r) => r.repo === activeRepo) || null
        : null;
    const activeSubs = activeRepo || activeScopeKey
      ? (state.config?.subscriptions || []).filter(
          (s) => s.enabled !== false && matchesRepoScope(s, activeScopeKey, activeRepo)
        )
      : [];
    const githubAccounts = state.config?.githubAccounts || [];
    const githubAccountsAuth = state.githubAccountsAuth || {};
    const activeRepoEffective = resolveEffectiveGithubAccount({
      repoConfig: activeRepoConfig,
      githubAccounts,
      githubAccountsAuth,
      defaultAuth: state.auth,
    });
    let scopedRoleAuthError = '';
    for (const sub of activeSubs) {
      const subEff = resolveEffectiveGithubAccount({
        repoConfig: activeRepoConfig,
        subscription: sub,
        githubAccounts,
        githubAccountsAuth,
        defaultAuth: state.auth,
      });
      if (sub.githubAccountId && subEff.authFailed) {
        scopedRoleAuthError = `${sub.name || sub.unit}: ${subEff.error}`;
        break;
      }
      for (const m of sub.poolMembers || []) {
        if (m.enabled === false || !m.githubAccountId) continue;
        const memEff = resolveEffectiveGithubAccount({
          repoConfig: activeRepoConfig,
          subscription: sub,
          member: m,
          githubAccounts,
          githubAccountsAuth,
          defaultAuth: state.auth,
        });
        if (memEff.authFailed) {
          scopedRoleAuthError = `${m.unit}: ${memEff.error}`;
          break;
        }
      }
      if (scopedRoleAuthError) break;
    }

    const isControlOfflineState =
      state.connectionState === 'control_offline' || Boolean(state.readonlySnapshot);
    const isThinClientMode = state.controlMode === 'thin-client';

    if (isControlOfflineState) {
      healthIssue = '';
    } else if (isThinClientMode) {
      if (activeRepoConfig?.githubAccountId) {
        healthIssue = activeRepoEffective.authFailed
          ? activeRepoEffective.error
          : scopedRoleAuthError;
      } else if (state.auth && !state.auth.ok && String(state.auth.error || '').trim()) {
        healthIssue = state.auth.error;
      } else {
        healthIssue = scopedRoleAuthError;
      }
    } else if (sidecarStarting) healthIssue = '正在启动 Sidecar…';
    else if (sidecarPaused) {
      healthIssue =
        resolveSidecarPauseReason(sidecar, state.sidecarPause) === 'lifecycle'
          ? 'Sidecar 随宿主周期暂停，重载宿主后自动恢复，也可点击手动启动'
          : 'Sidecar 已手动停止，自动恢复已暂停';
    } else if (sidecarOptional) healthIssue = 'Sidecar 未运行，仍可手动操作';
    else if (state.sidecar?.status === 'unresponsive')
      healthIssue = 'Sidecar 进程仍在，暂未收到心跳';
    else if (!state.sidecar?.running) {
      healthIssue =
        state.sidecar?.status === 'retrying'
          ? 'Sidecar 暂未就绪，将自动重试'
          : 'Sidecar 未运行，自动派发暂不可用';
    } else if (activeRepoConfig?.githubAccountId) {
      healthIssue = activeRepoEffective.authFailed
        ? activeRepoEffective.error
        : scopedRoleAuthError;
    } else {
      healthIssue = state.auth?.ok
        ? scopedRoleAuthError
        : state.auth?.error || 'GitHub CLI 登录状态待检查';
    }
  }

  return {
    changingRepo,
    setChangingRepo,
    ghRepos,
    ghReposLoading,
    ghReposError,
    setGhReposError,
    connectError,
    setConnectError,
    connectingRepo,
    dispatchToggling,
    checkingHealth,
    showConnectView,
    refreshGithubRepos,
    handleConnectRepo,
    handleLinkExistingRepo,
    handleChangeConversationRepo,
    handleApplySimplePreset,
    handleToggleDispatch,
    handleSyncNow,
    handleDeleteRepo,
    canStartSidecar,
    sidecarStarting,
    sidecarPaused,
    sidecarOptional,
    handleCheckHealth,
    healthIssue,
  };
}
