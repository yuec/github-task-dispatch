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
  RefreshCw,
  Sparkles,
  Tag,
  Trash2,
  Wrench,
} from 'lucide-react';
import type { AppState, RepoApprovalStateView, RepoConfig, SubscriptionConfig } from '@/types';
import { resolveEntryScopeKey } from '@/lib/scope';
import { ApprovalModeCard } from './ApprovalModeCard';
import {
  copyTextToClipboard,
  getRepoModeBadge,
  isControlWritePending,
  isFactoryConfiguredSubs,
  WAVE2_READONLY_HINT,
} from '@/lib/utils';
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
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import { Spinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toaster';

export interface RepoGeneralTabProps {
  open: boolean;
  repoConfig: RepoConfig | null;
  repoApprovalStates?: Record<string, RepoApprovalStateView>;
  subscriptions: SubscriptionConfig[];
  workspaceLocalPath?: string;
  readonly?: boolean;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
  onClose: () => void;
  onOpenFactoryInit: (repo: string) => void;
  onDeleteRepo: (repo: string) => Promise<void>;
  onOpenExternalUrl?: (url: string) => void | Promise<boolean>;
}

export function RepoGeneralTab({
  open,
  repoConfig,
  repoApprovalStates = {},
  subscriptions,
  workspaceLocalPath = '',
  readonly = false,
  callUiTool,
  onStateUpdated,
  onClose,
  onOpenFactoryInit,
  onDeleteRepo,
  onOpenExternalUrl,
}: RepoGeneralTabProps) {
  const { toast } = useToast();
  const [deleting, setDeleting] = React.useState(false);
  const [localPathInput, setLocalPathInput] = React.useState('');
  const [pickingDir, setPickingDir] = React.useState(false);
  const [savingPath, setSavingPath] = React.useState(false);
  const [switchingSimple, setSwitchingSimple] = React.useState(false);
  const [syncingLabels, setSyncingLabels] = React.useState(false);
  const [importingFactory, setImportingFactory] = React.useState(false);
  const [loadingWorkflow, setLoadingWorkflow] = React.useState(false);
  const [workflowTemplate, setWorkflowTemplate] = React.useState<{
    path: string;
    yaml: string;
  } | null>(null);
  const [copiedWorkflow, setCopiedWorkflow] = React.useState(false);
  const [settingUpProject, setSettingUpProject] = React.useState(false);
  const [projectNotice, setProjectNotice] = React.useState<{
    variant: 'info' | 'warning';
    text: string;
  } | null>(null);
  const [errorMsg, setErrorMsg] = React.useState('');

  React.useEffect(() => {
    if (!open || !repoConfig) return;
    setLocalPathInput(repoConfig.localPath || workspaceLocalPath || '');
    setWorkflowTemplate(null);
    setCopiedWorkflow(false);
    setSettingUpProject(false);
    setProjectNotice(null);
    setErrorMsg('');
  }, [open, repoConfig?.scopeKey, repoConfig?.repo, workspaceLocalPath]);

  if (!repoConfig) {
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <Badge variant="secondary">仓库级</Badge>
          <span>作用于当前打开的仓库</span>
        </div>
        <Alert>
          <Info />
          <AlertDescription>
            当前未打开活跃仓库，仓库级设置暂不可用。请切换到「账户与渠道」或「会话与调度」管理全局设置。
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  const badge = getRepoModeBadge(subscriptions);
  const isSimpleMode =
    subscriptions.length > 0 &&
    !isFactoryConfiguredSubs(subscriptions) &&
    subscriptions.every((s) => s.rules.matchAllOpen);
  const trimmedInputPath = localPathInput.trim();
  const persistedPath = (repoConfig.localPath || '').trim();
  const githubProject = repoConfig.githubProject;
  const hasLinkedProject = Boolean(githubProject?.enabled && Number(githubProject?.number) > 0);
  const resolvedScopeKey = resolveEntryScopeKey(repoConfig);
  const approvalState =
    repoApprovalStates[String(repoConfig.scopeKey || '').trim()] ||
    repoApprovalStates[resolvedScopeKey] ||
    Object.entries(repoApprovalStates).find(
      ([key]) => key.toLowerCase() === resolvedScopeKey.toLowerCase()
    )?.[1];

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
        ...(repoConfig.scopeKey ? { scopeKey: repoConfig.scopeKey } : {}),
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
        ...(repoConfig.scopeKey ? { scopeKey: repoConfig.scopeKey } : {}),
        preset: 'simple',
        replaceExisting: true,
      });
      if (isControlWritePending(res)) {
        toast({ title: '当前为只读投影', description: res?.error || WAVE2_READONLY_HINT });
        return;
      }
      if (res?.ok === false) {
        throw new Error(res?.error || res?.message || '切换极简模式失败');
      }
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
      const res = await callUiTool('ui_sync_repo_labels', {
        repo: repoConfig.repo,
        ...(repoConfig.scopeKey ? { scopeKey: repoConfig.scopeKey } : {}),
      });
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
        ...(repoConfig.scopeKey ? { scopeKey: repoConfig.scopeKey } : {}),
        syncMissingLabels: true,
      });
      if (res?.state) onStateUpdated(res.state);
      const count = res?.importResult?.subscriptions?.length ?? 0;
      const customCount = res?.importResult?.customRoleCount ?? 0;
      const createdLabels = res?.labelSyncResult?.created || [];
      const parts = [
        `已同步 ${count} 个角色${customCount > 0 ? `（含 ${customCount} 个自定义角色）` : ''}`,
      ];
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
      const res = await callUiTool('ui_get_label_workflow_template', {
        repo: repoConfig.repo,
        ...(repoConfig.scopeKey ? { scopeKey: repoConfig.scopeKey } : {}),
      });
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

  const handleSetupGithubProject = async () => {
    setSettingUpProject(true);
    setErrorMsg('');
    setProjectNotice(null);
    try {
      const res = await callUiTool('ui_setup_github_project', {
        repo: repoConfig.repo,
        ...(repoConfig.scopeKey ? { scopeKey: repoConfig.scopeKey } : {}),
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
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <div className="flex items-center gap-1.5">
          <Badge variant="secondary">仓库级</Badge>
          <span>仅作用于当前仓库</span>
        </div>
        <span className="truncate font-mono text-foreground">{repoConfig.repo}</span>
      </div>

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
              {pickingDir ? (
                <Spinner className="h-3.5 w-3.5" />
              ) : (
                <FolderOpen className="h-3.5 w-3.5" />
              )}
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

      <ApprovalModeCard
        repoConfig={repoConfig}
        approvalState={approvalState}
        readonly={readonly}
        callUiTool={callUiTool}
        onStateUpdated={onStateUpdated}
      />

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
              onOpenFactoryInit(repoConfig.scopeKey || repoConfig.repo);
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
                    await onDeleteRepo(repoConfig.scopeKey || repoConfig.repo);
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
  );
}
