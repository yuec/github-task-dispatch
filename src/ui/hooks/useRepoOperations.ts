import * as React from 'react';
import type { AppState } from '@/types';
import type { GithubRepoSummary } from '@/components/ConnectRepoView';
import { resolveEffectiveGithubAccount } from '@/lib/status';

export interface UseRepoOperationsParams {
  state: AppState | null;
  activeRepo: string;
  activeRepoRef: React.MutableRefObject<string>;
  stateEpochRef: React.MutableRefObject<number>;
  dispatchTogglingRef: React.MutableRefObject<boolean>;
  thisWindowConvId: string;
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
  refreshState: () => Promise<any>;
  toast: (opts: any) => void;
}

export function useRepoOperations({
  state,
  activeRepo,
  activeRepoRef,
  stateEpochRef,
  dispatchTogglingRef,
  thisWindowConvId,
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
  const [repoSettingsOpen, setRepoSettingsOpen] = React.useState<boolean>(false);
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
  const showConnectView = Boolean(thisWindowConvId) && (!activeRepo || changingRepo);

  const setActiveRepoRef = React.useRef(setActiveRepo);
  setActiveRepoRef.current = setActiveRepo;
  const setErrorMsgRef = React.useRef(setErrorMsg);
  setErrorMsgRef.current = setErrorMsg;
  const onResetTransientRef = React.useRef(onResetTransientOnRepoSwitch);
  onResetTransientRef.current = onResetTransientOnRepoSwitch;

  const refreshGithubRepos = React.useCallback(async () => {
    setGhReposStatus('loading');
    setGhReposError('');
    try {
      const res = await callUiTool('ui_list_github_repos');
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
    const entering = showConnectView && !prevShowConnectRef.current;
    prevShowConnectRef.current = showConnectView;
    if (showConnectView && (ghReposStatus === 'idle' || (entering && ghReposStatus === 'error'))) {
      void refreshGithubRepos();
    }
  }, [state, showConnectView, ghReposStatus, refreshGithubRepos]);

  const handleConnectRepo = React.useCallback(
    async (repo: string, localPath?: string) => {
      setErrorMsgRef.current('');
      setConnectError('');
      setConnectingRepo(repo);
      try {
        const res = await callUiTool('ui_connect_repo', {
          repo,
          ...(localPath ? { localPath } : {}),
        });
        const targetRepo = res?.connectResult?.repo?.repo || res?.state?.sessionRepo || repo;
        if (res?.state) {
          applyNextState(res.state as AppState);
        } else {
          await refreshState();
        }
        activeRepoRef.current = targetRepo;
        setActiveRepoRef.current(targetRepo);
        setChangingRepo(false);
        toast({ title: '仓库已接入', description: targetRepo });
      } catch (err: any) {
        const msg = err?.message || '接入仓库失败';
        setConnectError(msg);
        toast({ variant: 'destructive', title: '接入失败', description: msg });
      } finally {
        setConnectingRepo('');
      }
    },
    [callUiTool, applyNextState, refreshState, toast]
  );

  const handleLinkExistingRepo = React.useCallback(
    async (repo: string) => {
      setErrorMsgRef.current('');
      setConnectError('');
      setConnectingRepo(repo);
      try {
        const res = await callUiTool('ui_bind_conversation_repo', { repo });
        const targetRepo = res?.sessionRepo || res?.state?.sessionRepo || repo;
        if (res?.state) {
          applyNextState(res.state as AppState);
        } else {
          await refreshState();
        }
        activeRepoRef.current = targetRepo;
        setActiveRepoRef.current(targetRepo);
        setChangingRepo(false);
        toast({ title: '已关联到当前对话', description: targetRepo });
      } catch (err: any) {
        const msg = err?.message || '关联仓库失败';
        setConnectError(msg);
        toast({ variant: 'destructive', title: '关联失败', description: msg });
      } finally {
        setConnectingRepo('');
      }
    },
    [callUiTool, applyNextState, refreshState, toast]
  );

  const handleChangeConversationRepo = React.useCallback(() => {
    if (!thisWindowConvId) return;
    setErrorMsgRef.current('');
    setConnectError('');
    onResetTransientRef.current();
    setRepoSettingsOpen(false);
    setChangingRepo(true);
  }, [thisWindowConvId]);

  const handleApplySimplePreset = React.useCallback(async () => {
    if (!activeRepo) return;
    setErrorMsgRef.current('');
    const opId = beginBusy('套用模板中...');
    try {
      const res = await callUiTool('ui_apply_preset', { repo: activeRepo, preset: 'simple' });
      if (res?.state) applyNextState(res.state as AppState);
      toast({ title: '已启用极简双角色模式', description: '下一步为角色绑定或设置窗口。' });
    } catch (err: any) {
      const msg = err?.message || '应用极简模式失败';
      setErrorMsgRef.current(msg);
      toast({ variant: 'destructive', title: '应用失败', description: msg });
    } finally {
      endBusy(opId);
    }
  }, [activeRepo, beginBusy, endBusy, callUiTool, applyNextState, toast]);

  const handleToggleDispatch = React.useCallback(
    async (nextVal: boolean) => {
      if (dispatchTogglingRef.current) return;
      dispatchTogglingRef.current = true;
      stateEpochRef.current += 1;
      setDispatchToggling(true);
      setErrorMsgRef.current('');
      const opId = beginBusy(nextVal ? '开启中...' : '暂停中...');
      try {
        const res = await callUiTool('ui_toggle_dispatch', { dispatchEnabled: nextVal });
        if (res?.state) applyNextState(res.state as AppState);
        toast(nextVal ? '已开启自动派发' : '已暂停自动派发');
      } catch (err: any) {
        const msg = err?.message || '切换自动派发状态失败';
        setErrorMsgRef.current(msg);
        toast({ variant: 'destructive', title: '操作失败', description: msg });
      } finally {
        endBusy(opId);
        dispatchTogglingRef.current = false;
        setDispatchToggling(false);
      }
    },
    [beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const handleSyncNow = React.useCallback(async () => {
    setErrorMsgRef.current('');
    const opId = beginBusy('同步中...');
    try {
      const res = await callUiTool('ui_sync_now', activeRepo ? { repo: activeRepo } : {});
      if (res?.state) applyNextState(res.state as AppState);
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
      const msg = err?.message || '同步仓库任务失败';
      setErrorMsgRef.current(msg);
      toast({ variant: 'destructive', title: '同步失败', description: msg });
    } finally {
      endBusy(opId);
    }
  }, [beginBusy, endBusy, callUiTool, activeRepo, applyNextState, toast]);

  const handleDeleteRepo = React.useCallback(
    async (repo: string) => {
      setErrorMsgRef.current('');
      const opId = beginBusy('移除仓库...');
      try {
        const res = await callUiTool('ui_delete_repo', { repo });
        if (res?.state) applyNextState(res.state as AppState);
        setChangingRepo(false);
        setRepoSettingsOpen(false);
        toast({ title: '已移除仓库接入', description: repo });
      } catch (err: any) {
        const msg = err?.message || '移除仓库失败';
        toast({ variant: 'destructive', title: '移除失败', description: msg });
        throw err;
      } finally {
        endBusy(opId);
      }
    },
    [beginBusy, endBusy, callUiTool, applyNextState, toast]
  );

  const canStartSidecar =
    state?.hostInfo?.capabilities?.sidecarControl === 'panel-managed' &&
    state.hostInfo.capabilities.sidecarHost === 'managed-child' &&
    !state.sidecar.running &&
    state.sidecar.status !== 'unresponsive';
  const sidecarStarting = canStartSidecar && state.sidecar.status === 'starting';
  const sidecarPaused = canStartSidecar && state.sidecar.status === 'paused';
  const sidecarOptional = canStartSidecar && !state.config.dispatchEnabled;

  const handleCheckHealth = React.useCallback(async () => {
    setCheckingHealth(true);
    setErrorMsgRef.current('');
    try {
      const res = await callUiTool(
        'ui_check_health',
        canStartSidecar ? { startSidecar: true } : {}
      );
      if (res?.state) applyNextState(res.state as AppState);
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
      const msg = err?.message || '检查运行健康状态失败';
      setErrorMsgRef.current(msg);
      toast({ variant: 'destructive', title: '检查失败', description: msg });
    } finally {
      setCheckingHealth(false);
    }
  }, [
    callUiTool,
    applyNextState,
    canStartSidecar,
    showConnectView,
    ghReposStatus,
    refreshGithubRepos,
    toast,
  ]);

  let healthIssue = '';
  if (state) {
    const activeRepoConfig = activeRepo
      ? (state.config?.repos || []).find((r) => r.repo === activeRepo) || null
      : null;
    const activeSubs = activeRepo
      ? (state.config?.subscriptions || []).filter((s) => s.repo === activeRepo && s.enabled !== false)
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

    if (sidecarStarting) healthIssue = '正在启动 Sidecar…';
    else if (sidecarPaused) healthIssue = 'Sidecar 已手动停止，自动恢复已暂停';
    else if (sidecarOptional) healthIssue = 'Sidecar 未运行，仍可手动操作';
    else if (state.sidecar.status === 'unresponsive')
      healthIssue = 'Sidecar 进程仍在，暂未收到心跳';
    else if (!state.sidecar.running) {
      healthIssue =
        state.sidecar.status === 'retrying'
          ? 'Sidecar 暂未就绪，将自动重试'
          : 'Sidecar 未运行，自动派发暂不可用';
    } else if (activeRepoConfig?.githubAccountId) {
      healthIssue = activeRepoEffective.authFailed
        ? activeRepoEffective.error
        : scopedRoleAuthError;
    } else {
      healthIssue = state.auth.ok
        ? scopedRoleAuthError
        : state.auth.error || 'GitHub CLI 登录状态待检查';
    }
  }

  return {
    changingRepo,
    setChangingRepo,
    repoSettingsOpen,
    setRepoSettingsOpen,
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
