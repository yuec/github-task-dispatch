import * as React from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  ExternalLink,
  FileCode2,
  FolderOpen,
  Info,
  Kanban,
  KeyRound,
  RefreshCw,
  Search,
  Sparkles,
  Tag,
  Trash2,
  UserCheck,
  Wrench,
} from 'lucide-react';
import type {
  AppState,
  DiscoveredGhAccount,
  EphemeralSessionCleanupMode,
  GithubAccountAuthEntry,
  GithubAccountConfig,
  HostAdapterInfo,
  IdentityMismatchEntry,
  RepoConfig,
  SubscriptionConfig,
} from '@/types';
import {
  listRepoIdentityMismatches,
  resolveEffectiveGithubAccount,
} from '@/lib/status';
import { copyTextToClipboard, getRepoModeBadge, isFactoryConfiguredSubs } from '@/lib/utils';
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { Spinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toaster';

const DEFAULT_GH_SELECT_VALUE = '__default__';

interface RepoSettingsDialogProps {
  open: boolean;
  repoConfig: RepoConfig | null;
  subscriptions: SubscriptionConfig[];
  workspaceLocalPath?: string;
  githubAccounts?: GithubAccountConfig[];
  githubAccountsAuth?: Record<string, GithubAccountAuthEntry>;
  defaultAuth?: { ok: boolean; login: string; error: string };
  identityMismatches?: Record<string, IdentityMismatchEntry>;
  ephemeralSessionCleanup?: EphemeralSessionCleanupMode;
  hostInfo?: HostAdapterInfo;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
  onClose: () => void;
  onOpenFactoryInit: (repo: string) => void;
  onDeleteRepo: (repo: string) => Promise<void>;
  onOpenExternalUrl?: (url: string) => void | Promise<boolean>;
}

export function RepoSettingsDialog({
  open,
  repoConfig,
  subscriptions,
  workspaceLocalPath = '',
  githubAccounts = [],
  githubAccountsAuth = {},
  defaultAuth,
  identityMismatches = {},
  ephemeralSessionCleanup = 'archive',
  hostInfo,
  callUiTool,
  onStateUpdated,
  onClose,
  onOpenFactoryInit,
  onDeleteRepo,
  onOpenExternalUrl,
}: RepoSettingsDialogProps) {
  const { toast } = useToast();
  const [deleting, setDeleting] = React.useState(false);
  const [localPathInput, setLocalPathInput] = React.useState('');
  const [pickingDir, setPickingDir] = React.useState(false);
  const [savingPath, setSavingPath] = React.useState(false);
  const [savingAccount, setSavingAccount] = React.useState(false);
  const [bindingDiscoveredKey, setBindingDiscoveredKey] = React.useState('');
  const [discoveringAccounts, setDiscoveringAccounts] = React.useState(false);
  const [discoveredAccounts, setDiscoveredAccounts] = React.useState<DiscoveredGhAccount[] | null>(
    null
  );
  const [verifyingAccount, setVerifyingAccount] = React.useState(false);
  const [removingAccount, setRemovingAccount] = React.useState(false);
  const [patOpen, setPatOpen] = React.useState(false);
  const [patToken, setPatToken] = React.useState('');
  const [patHost, setPatHost] = React.useState('github.com');
  const [patLabel, setPatLabel] = React.useState('');
  const [savingPat, setSavingPat] = React.useState(false);
  const [switchingSimple, setSwitchingSimple] = React.useState(false);
  const [syncingLabels, setSyncingLabels] = React.useState(false);
  const [importingFactory, setImportingFactory] = React.useState(false);
  const [loadingWorkflow, setLoadingWorkflow] = React.useState(false);
  const [workflowTemplate, setWorkflowTemplate] = React.useState<{ path: string; yaml: string } | null>(null);
  const [copiedWorkflow, setCopiedWorkflow] = React.useState(false);
  const [settingUpProject, setSettingUpProject] = React.useState(false);
  const [projectNotice, setProjectNotice] = React.useState<{ variant: 'info' | 'warning'; text: string } | null>(null);
  const [savingCleanup, setSavingCleanup] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState('');

  React.useEffect(() => {
    if (!open || !repoConfig) {
      setPatToken('');
      return;
    }
    setLocalPathInput(repoConfig.localPath || workspaceLocalPath || '');
    setDiscoveredAccounts(null);
    setPatOpen(false);
    setPatToken('');
    setPatHost('github.com');
    setPatLabel('');
    setWorkflowTemplate(null);
    setCopiedWorkflow(false);
    setSettingUpProject(false);
    setProjectNotice(null);
    setErrorMsg('');
  }, [open, repoConfig?.repo]);

  if (!repoConfig) return null;

  const cleanupCapability = hostInfo?.capabilities?.sessionCleanup;
  const isCleanupUnsupported = cleanupCapability === 'none';
  const isArchiveOnlyCleanup = cleanupCapability === 'archive-only';
  const effectiveCleanupMode: EphemeralSessionCleanupMode =
    ephemeralSessionCleanup === 'keep' || ephemeralSessionCleanup === 'delete'
      ? ephemeralSessionCleanup
      : 'archive';

  const handleChangeEphemeralCleanup = async (nextVal: string) => {
    const nextMode = nextVal as EphemeralSessionCleanupMode;
    if (nextMode === effectiveCleanupMode || isCleanupUnsupported) return;
    if (isArchiveOnlyCleanup && nextMode === 'delete') return;
    setSavingCleanup(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_save_config', {
        ephemeralSessionCleanup: nextMode,
      });
      if (res?.state) onStateUpdated(res.state);
      const labelMap: Record<EphemeralSessionCleanupMode, string> = {
        archive: '自动归档（默认）',
        keep: '保留',
        delete: '自动删除',
      };
      toast({
        title: '临时会话清理策略已更新',
        description: `已切换为「${labelMap[nextMode]}」`,
      });
    } catch (err: any) {
      const msg = err?.message || '更新临时会话清理策略失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '保存失败', description: msg });
    } finally {
      setSavingCleanup(false);
    }
  };

  const badge = getRepoModeBadge(subscriptions);
  const isSimpleMode =
    subscriptions.length > 0 &&
    !isFactoryConfiguredSubs(subscriptions) &&
    subscriptions.every((s) => s.rules.matchAllOpen);
  const trimmedInputPath = localPathInput.trim();
  const persistedPath = (repoConfig.localPath || '').trim();
  const selectedAccountId = String(repoConfig.githubAccountId || '').trim();
  const effectiveAccount = resolveEffectiveGithubAccount({
    repoConfig,
    githubAccounts,
    githubAccountsAuth,
    defaultAuth,
  });
  const repoMismatches = listRepoIdentityMismatches(identityMismatches);

  const handleChangeRepoAccount = async (nextVal: string) => {
    const nextAccountId = nextVal === DEFAULT_GH_SELECT_VALUE ? '' : nextVal;
    if (nextAccountId === selectedAccountId) return;
    setSavingAccount(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_save_repo', {
        repo: repoConfig.repo,
        githubAccountId: nextAccountId,
      });
      if (res?.state) onStateUpdated(res.state);
      const acct = githubAccounts.find((a) => a.id === nextAccountId);
      toast(
        nextAccountId
          ? `已绑定 GitHub 账户 @${acct?.login || nextAccountId}`
          : '已切换为系统默认 gh'
      );
    } catch (err: any) {
      const msg = err?.message || '更新仓库 GitHub 账户失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '切换账户失败', description: msg });
    } finally {
      setSavingAccount(false);
    }
  };

  const handleBindDiscoveredAccount = async (discovered: DiscoveredGhAccount) => {
    const key = `${discovered.host}:${discovered.login}`;
    setSavingAccount(true);
    setBindingDiscoveredKey(key);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_add_github_account', {
        source: 'gh-cli',
        host: discovered.host || 'github.com',
        login: discovered.login,
        bindRepo: repoConfig.repo,
      });
      if (res?.state) onStateUpdated(res.state);
      setDiscoveredAccounts(null);
      toast({
        title: '已绑定本机 gh 账户',
        description: `${repoConfig.repo} -> @${discovered.login}`,
      });
    } catch (err: any) {
      const msg = err?.message || '绑定本机 gh 账户失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '绑定账户失败', description: msg });
    } finally {
      setSavingAccount(false);
      setBindingDiscoveredKey('');
    }
  };

  const handleDiscoverGhAccounts = async () => {
    setDiscoveringAccounts(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_discover_github_accounts', {});
      const list: DiscoveredGhAccount[] = Array.isArray(res?.accounts) ? res.accounts : [];
      if (list.length === 1) {
        await handleBindDiscoveredAccount(list[0]);
        return;
      }
      setDiscoveredAccounts(list);
      if (list.length === 0) {
        toast('未检测到本机 gh auth 已登录账户');
      }
    } catch (err: any) {
      const msg = err?.message || '发现本机 gh 账户失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '发现账户失败', description: msg });
    } finally {
      setDiscoveringAccounts(false);
    }
  };

  const handleSubmitPat = async (e: React.FormEvent) => {
    e.preventDefault();
    const tokenValue = patToken.trim();
    if (!tokenValue) return;
    setPatToken('');
    setSavingPat(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_add_github_account', {
        source: 'token',
        host: patHost.trim() || 'github.com',
        ...(patLabel.trim() ? { label: patLabel.trim() } : {}),
        token: tokenValue,
        bindRepo: repoConfig.repo,
      });
      if (res?.state) onStateUpdated(res.state);
      setPatOpen(false);
      setPatLabel('');
      setPatHost('github.com');
      const login = res?.account?.login ? `@${res.account.login}` : 'PAT 账户';
      toast({ title: 'GitHub PAT 已验证并绑定', description: `${repoConfig.repo} -> ${login}` });
    } catch (err: any) {
      const msg = err?.message || '验证并绑定 PAT 失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: 'PAT 绑定失败', description: msg });
    } finally {
      setSavingPat(false);
    }
  };

  const handleVerifyBoundAccount = async () => {
    if (!selectedAccountId) return;
    setVerifyingAccount(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_verify_github_account', {
        accountId: selectedAccountId,
      });
      if (res?.state) onStateUpdated(res.state);
      if (res?.ok) {
        toast({
          title: 'GitHub 账户鉴权正常',
          description: `@${res?.result?.login || effectiveAccount.login || selectedAccountId}`,
        });
      } else {
        const msg = res?.result?.error || 'GitHub 账户鉴权失效';
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '鉴权失效', description: msg });
      }
    } catch (err: any) {
      const msg = err?.message || '验证账户失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '验证失败', description: msg });
    } finally {
      setVerifyingAccount(false);
    }
  };

  const handleRemoveBoundAccount = async () => {
    if (!selectedAccountId) return;
    setRemovingAccount(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_remove_github_account', {
        accountId: selectedAccountId,
        unbind: true,
      });
      if (res?.state) onStateUpdated(res.state);
      toast('已移除 GitHub 账户并解除绑定');
    } catch (err: any) {
      const msg = err?.message || '移除 GitHub 账户失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '移除失败', description: msg });
    } finally {
      setRemovingAccount(false);
    }
  };

  const handlePickDirectory = async () => {
    setPickingDir(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_pick_directory', {
        defaultPath: trimmedInputPath || undefined,
        prompt: `选择 ${repoConfig.repo} 本地仓库目录`,
      });
      if (res?.ok && res?.path) {
        setLocalPathInput(res.path);
      } else if (res?.unsupported || (res?.error && !res?.canceled)) {
        const msg = res.error || '当前系统不支持弹窗选目录，请直接输入本地绝对路径';
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '选择目录失败', description: msg });
      }
    } catch (err: any) {
      const msg = err?.message || '打开文件夹选择器失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '选择目录失败', description: msg });
    } finally {
      setPickingDir(false);
    }
  };

  const handleSaveLocalPath = async () => {
    setSavingPath(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_save_repo', {
        repo: repoConfig.repo,
        alias: repoConfig.alias,
        localPath: trimmedInputPath,
        enabled: repoConfig.enabled,
        allowSelfWakeMarkers: repoConfig.allowSelfWakeMarkers,
      });
      if (res?.state) onStateUpdated(res.state);
      toast('已更新本地目录');
    } catch (err: any) {
      const msg = err?.message || '保存本地目录失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '保存本地目录失败', description: msg });
    } finally {
      setSavingPath(false);
    }
  };

  const handleSwitchSimple = async () => {
    setSwitchingSimple(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_apply_preset', {
        repo: repoConfig.repo,
        preset: 'simple',
        replaceExisting: true,
      });
      if (res?.state) onStateUpdated(res.state);
      toast('已切换为极简模式');
    } catch (err: any) {
      const msg = err?.message || '切换极简模式失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '切换模式失败', description: msg });
    } finally {
      setSwitchingSimple(false);
    }
  };

  const handleSyncLabels = async () => {
    setSyncingLabels(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_sync_repo_labels', { repo: repoConfig.repo });
      if (res?.state) onStateUpdated(res.state);
      const r = res?.labelSyncResult;
      if (r?.failedCount > 0) {
        const firstErr = r.failed?.[0]?.error || '同步 GitHub 标签失败';
        const syncedCount = Number(r?.syncedCount ?? r?.created?.length ?? 0);
        const hasPartial = syncedCount > 0;
        const msg = hasPartial
          ? `已同步 ${syncedCount} 个标签，${r.failedCount} 个失败：${firstErr}`
          : firstErr;
        setErrorMsg(msg);
        toast({
          variant: 'destructive',
          title: hasPartial ? `同步标签部分失败（${r.failedCount} 个失败）` : '同步标签失败',
          description: msg,
        });
      } else if (r?.created?.length > 0) {
        toast({
          title: `已补齐 ${r.created.length} 个缺失标签`,
          description: r.created.join(', '),
        });
      } else {
        toast({
          title: '仓库标签已齐全',
          description: `已检查 ${r?.desiredCount ?? 0} 个工作流与角色标签（跳过 ${r?.skippedExisting?.length ?? 0} 个已有标签）`,
        });
      }
    } catch (err: any) {
      const msg = err?.message || '同步缺失标签失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '同步标签失败', description: msg });
    } finally {
      setSyncingLabels(false);
    }
  };

  const handleImportFactoryNow = async () => {
    setImportingFactory(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_import_factory', {
        repo: repoConfig.repo,
        syncMissingLabels: true,
      });
      if (res?.state) onStateUpdated(res.state);
      const count = res?.importResult?.subscriptions?.length ?? 0;
      const customCount = res?.importResult?.customRoleCount ?? 0;
      const createdLabels = res?.labelSyncResult?.created || [];
      const parts = [`已同步 ${count} 个角色${customCount > 0 ? `（含 ${customCount} 个自定义角色）` : ''}`];
      if (createdLabels.length > 0) {
        parts.push(`补齐标签: ${createdLabels.join(', ')}`);
      }
      if (res?.labelSyncWarning) {
        parts.push(`标签同步警告: ${res.labelSyncWarning}`);
      }
      toast({ title: 'Factory 配置已同步', description: parts.join(' | ') });
    } catch (err: any) {
      const msg = err?.message || '同步 Factory 配置失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '同步 Factory 配置失败', description: msg });
    } finally {
      setImportingFactory(false);
    }
  };

  const handleToggleWorkflowTemplate = async () => {
    if (workflowTemplate) {
      setWorkflowTemplate(null);
      return;
    }
    setLoadingWorkflow(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_get_label_workflow_template', { repo: repoConfig.repo });
      if (res?.yaml) {
        setWorkflowTemplate({
          path: res.path || '.github/workflows/factory-labels-sync.yml',
          yaml: res.yaml,
        });
      }
    } catch (err: any) {
      const msg = err?.message || '生成 Workflow 模板失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '生成失败', description: msg });
    } finally {
      setLoadingWorkflow(false);
    }
  };

  const handleCopyWorkflow = async () => {
    if (!workflowTemplate?.yaml) return;
    try {
      await copyTextToClipboard(workflowTemplate.yaml);
      setCopiedWorkflow(true);
      setTimeout(() => setCopiedWorkflow(false), 1800);
      toast('已复制 Workflow YAML 到剪贴板');
    } catch {
      toast({ variant: 'destructive', title: '复制失败', description: '请手动选中上方 YAML 复制' });
    }
  };

  const githubProject = repoConfig.githubProject;
  const hasLinkedProject = Boolean(githubProject?.enabled && Number(githubProject?.number) > 0);

  const handleSetupGithubProject = async () => {
    setSettingUpProject(true);
    setErrorMsg('');
    setProjectNotice(null);
    try {
      const res = await callUiTool('ui_setup_github_project', {
        repo: repoConfig.repo,
        mode: isSimpleMode ? 'simple' : 'factory-v3',
        syncItems: true,
      });
      if (res?.state) onStateUpdated(res.state);
      if (res?.ok && res?.project) {
        const syncedCount = Number(res?.importResult?.syncedCount ?? 0);
        const totalCount = Number(res?.importResult?.total ?? 0);
        const importSummary =
          totalCount > 0 ? `，已单向镜像 ${syncedCount}/${totalCount} 个任务` : '';
        const hintText = res.hint || '默认 Table 视图如需按列查看请在 GitHub 网页切换为 Board';
        setProjectNotice({
          variant: 'info',
          text: `已关联看板 #${res.project.number}${importSummary}（${hintText}）`,
        });
        toast({
          title: `GitHub 看板 #${res.project.number} 已就绪`,
          description: hintText,
        });
      } else {
        const hint = res?.hint || 'gh auth refresh -s project';
        const reason = res?.error || '缺少 project 权限或看板操作已跳过';
        setProjectNotice({
          variant: 'warning',
          text: `${reason}（请执行 ${hint} 后重试）`,
        });
        toast({
          variant: 'destructive',
          title: 'GitHub 看板未同步',
          description: `请执行 ${hint}`,
        });
      }
    } catch (err: any) {
      const msg = err?.message || '创建或同步 GitHub 看板失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '同步 GitHub 看板失败', description: msg });
    } finally {
      setSettingUpProject(false);
    }
  };

  const handleOpenGithubProject = () => {
    const url = String(githubProject?.url || '').trim();
    if (!url) return;
    if (onOpenExternalUrl) {
      void onOpenExternalUrl(url);
      return;
    }
    try {
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      // ignore in headless test environments
    }
  };

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>仓库设置</DialogTitle>
          <DialogDescription className="font-mono">{repoConfig.repo}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3.5 overflow-y-auto p-4 text-xs">
          {errorMsg && (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertDescription>{errorMsg}</AlertDescription>
            </Alert>
          )}

          <div className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">当前模式</span>
              <Badge variant={badge.variant}>{badge.label}</Badge>
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">本地目录</span>
                {!persistedPath && workspaceLocalPath && (
                  <span className="text-[10px] text-amber-600 dark:text-amber-400">
                    已预填当前工作区路径，点击保存生效
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <Input
                  value={localPathInput}
                  onChange={(e) => {
                    setLocalPathInput(e.target.value);
                    if (errorMsg) setErrorMsg('');
                  }}
                  placeholder="未记录本地路径，可输入或选择目录"
                  className="min-w-0 flex-1 font-mono text-[11px]"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pickingDir || savingPath}
                  onClick={() => void handlePickDirectory()}
                  title="选择本地目录"
                  aria-label="选择本地目录"
                  className="shrink-0"
                >
                  {pickingDir ? <Spinner className="h-3.5 w-3.5" /> : <FolderOpen className="h-3.5 w-3.5" />}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={savingPath || trimmedInputPath === persistedPath}
                  onClick={() => void handleSaveLocalPath()}
                  className="shrink-0"
                >
                  {savingPath && <Spinner className="h-3.5 w-3.5" />}
                  <span>{savingPath ? '保存中...' : '保存路径'}</span>
                </Button>
              </div>
            </div>
          </div>

          <div className="space-y-2 rounded-lg border border-border p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">GitHub 账户</span>
              {effectiveAccount.authFailed ? (
                <Badge variant="destructive" className="shrink-0">
                  {effectiveAccount.missing ? '账号缺失' : '鉴权失效'}
                </Badge>
              ) : effectiveAccount.account ? (
                <Badge variant="success" className="shrink-0 font-mono">
                  @{effectiveAccount.login} ({effectiveAccount.account.source === 'token' ? 'PAT' : 'gh-cli'})
                </Badge>
              ) : (
                <Badge variant="outline" className="shrink-0">
                  系统默认 gh{effectiveAccount.login ? ` (@${effectiveAccount.login})` : ''}
                </Badge>
              )}
            </div>

            {effectiveAccount.authFailed && (
              <Alert variant="destructive">
                <AlertCircle />
                <AlertDescription>{effectiveAccount.error}</AlertDescription>
              </Alert>
            )}

            {repoMismatches.length > 0 && (
              <Alert variant="destructive">
                <AlertCircle />
                <AlertDescription>
                  检测到 {repoMismatches.length} 条身份回读串号告警（如 #{repoMismatches[0].number} 预期 @{repoMismatches[0].expectedLogin}，实际 @{repoMismatches[0].actualLogin}），受影响任务已标记 stage:blocked。
                </AlertDescription>
              </Alert>
            )}

            <Select
              value={selectedAccountId || DEFAULT_GH_SELECT_VALUE}
              disabled={savingAccount || verifyingAccount || removingAccount}
              onValueChange={(val) => void handleChangeRepoAccount(val)}
            >
              <SelectTrigger aria-label="仓库 GitHub 账户">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT_GH_SELECT_VALUE}>
                  系统默认 gh{defaultAuth?.login ? ` (@${defaultAuth.login})` : ''}
                </SelectItem>
                {githubAccounts.map((acct) => (
                  <SelectItem key={acct.id} value={acct.id}>
                    {acct.label || acct.login} (@{acct.login} |{' '}
                    {acct.source === 'token' ? 'PAT' : 'gh-cli'}
                    {acct.host && acct.host !== 'github.com' ? ` | ${acct.host}` : ''})
                  </SelectItem>
                ))}
                {effectiveAccount.missing && selectedAccountId && (
                  <SelectItem value={selectedAccountId}>
                    缺失账号 ({selectedAccountId})
                  </SelectItem>
                )}
              </SelectContent>
            </Select>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={discoveringAccounts || savingAccount || savingPat}
                onClick={() => void handleDiscoverGhAccounts()}
              >
                {discoveringAccounts ? <Spinner className="h-3 w-3" /> : <Search className="h-3 w-3" />}
                <span>{discoveringAccounts ? '发现中...' : '一键发现并绑定 gh 账户'}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={savingPat}
                onClick={() => {
                  setPatOpen((v) => !v);
                  if (patOpen) setPatToken('');
                }}
              >
                <KeyRound className="h-3 w-3" />
                <span>{patOpen ? '收起 PAT 录入' : '录入 PAT'}</span>
              </Button>
              {selectedAccountId && (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={verifyingAccount || removingAccount}
                    onClick={() => void handleVerifyBoundAccount()}
                  >
                    {verifyingAccount ? <Spinner className="h-3 w-3" /> : <UserCheck className="h-3 w-3" />}
                    <span>{verifyingAccount ? '验证中...' : '验证'}</span>
                  </Button>
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={removingAccount || verifyingAccount}
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                      >
                        {removingAccount ? <Spinner className="h-3 w-3" /> : <Trash2 className="h-3 w-3" />}
                        <span>{removingAccount ? '移除中...' : '移除'}</span>
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>移除 GitHub 账户？</AlertDialogTitle>
                        <AlertDialogDescription>
                          将删除已保存的账户配置与本地密钥，并自动解除其在仓库和角色上的绑定。
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>取消</AlertDialogCancel>
                        <AlertDialogAction
                          variant="destructive"
                          disabled={removingAccount}
                          onClick={() => void handleRemoveBoundAccount()}
                        >
                          确认移除
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </>
              )}
            </div>

            {discoveredAccounts !== null && (
              <div className="space-y-1.5 rounded border border-border bg-muted/30 p-2">
                {discoveredAccounts.length === 0 ? (
                  <div className="text-[11px] text-muted-foreground">
                    未检测到本机 gh auth 已登录账户；可执行 <code className="font-mono">gh auth login</code> 后重试，或使用上方录入 PAT。
                  </div>
                ) : (
                  <>
                    <div className="text-[11px] text-muted-foreground">
                      发现 {discoveredAccounts.length} 个本机 gh 账户，点击即可绑定到当前仓库:
                    </div>
                    <div className="space-y-1">
                      {discoveredAccounts.map((d) => (
                        <div
                          key={`${d.host}:${d.login}`}
                          className="flex items-center justify-between gap-2 rounded bg-background px-2 py-1"
                        >
                          <span className="min-w-0 truncate font-mono text-[11px]">
                            @{d.login}
                            {d.host && d.host !== 'github.com' ? ` (${d.host})` : ''}
                            {d.active ? ' | 当前活跃' : ''}
                          </span>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={savingAccount}
                            onClick={() => void handleBindDiscoveredAccount(d)}
                          >
                            {bindingDiscoveredKey === `${d.host}:${d.login}` && (
                              <Spinner className="h-3 w-3" />
                            )}
                            <span>
                              {bindingDiscoveredKey === `${d.host}:${d.login}` ? '绑定中...' : '绑定'}
                            </span>
                          </Button>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}

            {patOpen && (
              <form
                onSubmit={(e) => void handleSubmitPat(e)}
                className="space-y-1.5 rounded border border-border bg-muted/30 p-2"
              >
                <Input
                  type="password"
                  autoComplete="off"
                  value={patToken}
                  onChange={(e) => setPatToken(e.target.value)}
                  placeholder="粘贴细粒度 PAT (提交后立即清空，永不回显)"
                  aria-label="GitHub PAT Token"
                  className="font-mono text-[11px]"
                />
                <div className="grid grid-cols-2 gap-1.5">
                  <Input
                    value={patHost}
                    onChange={(e) => setPatHost(e.target.value)}
                    placeholder="Host (默认 github.com)"
                    aria-label="GitHub Host"
                    className="font-mono text-[11px]"
                  />
                  <Input
                    value={patLabel}
                    onChange={(e) => setPatLabel(e.target.value)}
                    placeholder="备注名称 (可选)"
                    aria-label="账户备注名称"
                    className="text-[11px]"
                  />
                </div>
                <div className="flex justify-end gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={savingPat}
                    onClick={() => {
                      setPatToken('');
                      setPatOpen(false);
                    }}
                  >
                    取消
                  </Button>
                  <Button
                    type="submit"
                    size="xs"
                    disabled={savingPat || !patToken.trim()}
                  >
                    {savingPat && <Spinner className="h-3 w-3" />}
                    <span>{savingPat ? '验证中...' : '验证并绑定'}</span>
                  </Button>
                </div>
              </form>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border p-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="font-medium">Factory v3 流水线</div>
                <div className="text-[11px] text-muted-foreground">
                  同步 23 个标准标签或生成本地 factory/ 脚手架
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  onClose();
                  onOpenFactoryInit(repoConfig.repo);
                }}
                className="shrink-0"
              >
                <Wrench className="h-3.5 w-3.5" />
                <span>初始化 / 升级 Factory v3</span>
              </Button>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-lg border border-border p-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="font-medium">极简模式 (Coder + Reviewer)</div>
                <div className="text-[11px] text-muted-foreground">
                  无需标签流转，双角色直接承接全部开放 Issue 与 PR
                </div>
              </div>
              {isSimpleMode ? (
                <Badge variant="success" className="shrink-0">
                  当前已启用
                </Badge>
              ) : subscriptions.length > 0 ? (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={switchingSimple}
                      className="shrink-0"
                    >
                      {switchingSimple ? (
                        <Spinner className="h-3.5 w-3.5" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5" />
                      )}
                      <span>{switchingSimple ? '切换中...' : '切回极简模式'}</span>
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>切回极简模式？</AlertDialogTitle>
                      <AlertDialogDescription>
                        确认将 {repoConfig.repo} 切回极简模式？当前 {subscriptions.length} 个角色订阅将被替换为极简双角色（Coder + Reviewer），不影响 GitHub 仓库或本地代码。
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>取消</AlertDialogCancel>
                      <AlertDialogAction onClick={() => void handleSwitchSimple()}>
                        确认切换
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={switchingSimple}
                  onClick={() => void handleSwitchSimple()}
                  className="shrink-0"
                >
                  {switchingSimple ? (
                    <Spinner className="h-3.5 w-3.5" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  <span>{switchingSimple ? '切换中...' : '切换为极简模式'}</span>
                </Button>
              )}
            </div>

            <div className="space-y-2 rounded-lg border border-border p-3">
              <div className="space-y-0.5">
                <div className="font-medium">标签与流程同步</div>
                <div className="text-[11px] text-muted-foreground">
                  只增不删地补齐工作流与自定义角色所需标签，不覆盖仓库现有标签配色
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={syncingLabels || importingFactory}
                  onClick={() => void handleSyncLabels()}
                >
                  {syncingLabels ? <Spinner className="h-3 w-3" /> : <Tag className="h-3 w-3" />}
                  <span>{syncingLabels ? '同步中...' : '同步缺失标签'}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={importingFactory || syncingLabels}
                  onClick={() => void handleImportFactoryNow()}
                >
                  <RefreshCw className={`h-3 w-3 ${importingFactory ? 'animate-spin' : ''}`} />
                  <span>{importingFactory ? '导入中...' : '同步 Factory 配置'}</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={loadingWorkflow}
                  onClick={() => void handleToggleWorkflowTemplate()}
                >
                  {loadingWorkflow ? <Spinner className="h-3 w-3" /> : <FileCode2 className="h-3 w-3" />}
                  <span>
                    {loadingWorkflow ? '加载中...' : workflowTemplate ? '收起 CI 模板' : '导出 CI 同步模板'}
                  </span>
                </Button>
              </div>
              {workflowTemplate && (
                <div className="space-y-1.5 rounded border border-border bg-muted/30 p-2">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="truncate font-mono text-muted-foreground">
                      {workflowTemplate.path}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => void handleCopyWorkflow()}
                    >
                      {copiedWorkflow ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      <span>{copiedWorkflow ? '已复制' : '复制 YAML'}</span>
                    </Button>
                  </div>
                  <pre className="max-h-36 overflow-auto rounded bg-background p-2 font-mono text-[10px] leading-relaxed text-foreground">
                    {workflowTemplate.yaml}
                  </pre>
                </div>
              )}
            </div>

            <div className="space-y-2 rounded-lg border border-border p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-1.5 font-medium">
                    <span>GitHub Projects 看板</span>
                    {hasLinkedProject && (
                      <Badge variant="success" className="font-mono">
                        #{githubProject?.number}
                      </Badge>
                    )}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {hasLinkedProject
                      ? `${githubProject?.title || 'Projects v2'} | 单向镜像 stage:* 标签（默认 Table 视图可在 GitHub 网页切换为 Board）`
                      : '单向镜像 stage:* 与优先级到 GitHub Projects v2（需 gh auth refresh -s project）'}
                  </div>
                </div>
              </div>
              {projectNotice && (
                <Alert variant={projectNotice.variant}>
                  {projectNotice.variant === 'warning' ? <AlertCircle /> : <Info />}
                  <AlertDescription>{projectNotice.text}</AlertDescription>
                </Alert>
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={settingUpProject}
                  onClick={() => void handleSetupGithubProject()}
                >
                  {settingUpProject ? <Spinner className="h-3 w-3" /> : <Kanban className="h-3 w-3" />}
                  <span>{settingUpProject ? '同步中...' : '创建 / 同步 GitHub 看板'}</span>
                </Button>
                {hasLinkedProject && githubProject?.url && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={handleOpenGithubProject}
                  >
                    <ExternalLink className="h-3 w-3" />
                    <span>打开 GitHub 看板</span>
                  </Button>
                )}
              </div>
            </div>
            <div className="space-y-2 rounded-lg border border-border p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">临时会话结束后</span>
                <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
                  {savingCleanup && <Spinner className="h-3 w-3" />}
                  <span>{savingCleanup ? '保存中...' : '全局策略'}</span>
                </span>
              </div>
              <Select
                value={effectiveCleanupMode}
                disabled={savingCleanup || isCleanupUnsupported}
                onValueChange={(val) => void handleChangeEphemeralCleanup(val)}
              >
                <SelectTrigger
                  aria-label="临时会话结束后"
                  disabled={savingCleanup || isCleanupUnsupported}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="archive">自动归档（默认）</SelectItem>
                  <SelectItem value="keep">保留</SelectItem>
                  <SelectItem value="delete" disabled={isArchiveOnlyCleanup}>
                    自动删除
                  </SelectItem>
                </SelectContent>
              </Select>
              {isCleanupUnsupported ? (
                <div className="text-[11px] text-muted-foreground">
                  当前宿主暂不支持自动归档/删除
                </div>
              ) : isArchiveOnlyCleanup ? (
                <div className="text-[11px] text-muted-foreground">
                  当前宿主仅支持自动归档，暂不支持自动删除
                </div>
              ) : effectiveCleanupMode === 'delete' ? (
                <div className="text-[11px] text-destructive">
                  永久删除会话且无法恢复，仅作用于切换后新完结的临时会话
                </div>
              ) : (
                <div className="text-[11px] text-muted-foreground">
                  任务离开当前阶段或关闭后自动处理由插件新建的临时会话，不影响绑定窗口与手动会话
                </div>
              )}
            </div>
          </div>

          <Separator />

          <div className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 p-3">
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="font-medium text-destructive">危险操作</div>
              <div className="text-[11px] text-muted-foreground">
                仅移除插件内的配置和本地缓存，不改动 GitHub 仓库。
              </div>
            </div>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={deleting}
                  className="shrink-0 border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  {deleting ? <Spinner className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
                  <span>{deleting ? '移除中...' : '移除仓库'}</span>
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>确认移除仓库 {repoConfig.repo}？</AlertDialogTitle>
                  <AlertDialogDescription>
                    将清理该仓库下的全部角色订阅、本地缓存任务和派发记录，此操作不会修改 GitHub 仓库或本地代码。
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>取消</AlertDialogCancel>
                  <AlertDialogAction
                    variant="destructive"
                    onClick={async () => {
                      setDeleting(true);
                      setErrorMsg('');
                      try {
                        await onDeleteRepo(repoConfig.repo);
                        onClose();
                      } catch (err: any) {
                        setErrorMsg(err?.message || '移除仓库失败');
                      } finally {
                        setDeleting(false);
                      }
                    }}
                  >
                    确认移除
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
