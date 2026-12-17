import * as React from 'react';
import { AlertCircle, FolderOpen, Sparkles, Trash2, Wrench } from 'lucide-react';
import type { AppState, RepoConfig, SubscriptionConfig } from '@/types';
import { getRepoModeBadge, isFactoryConfiguredSubs } from '@/lib/utils';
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
import { Separator } from '@/components/ui/separator';
import { useToast } from '@/components/ui/toaster';

interface RepoSettingsDialogProps {
  open: boolean;
  repoConfig: RepoConfig | null;
  subscriptions: SubscriptionConfig[];
  workspaceLocalPath?: string;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
  onClose: () => void;
  onOpenFactoryInit: (repo: string) => void;
  onDeleteRepo: (repo: string) => Promise<void>;
}

export function RepoSettingsDialog({
  open,
  repoConfig,
  subscriptions,
  workspaceLocalPath = '',
  callUiTool,
  onStateUpdated,
  onClose,
  onOpenFactoryInit,
  onDeleteRepo,
}: RepoSettingsDialogProps) {
  const { toast } = useToast();
  const [deleting, setDeleting] = React.useState(false);
  const [localPathInput, setLocalPathInput] = React.useState('');
  const [pickingDir, setPickingDir] = React.useState(false);
  const [savingPath, setSavingPath] = React.useState(false);
  const [switchingSimple, setSwitchingSimple] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState('');

  React.useEffect(() => {
    if (!open || !repoConfig) return;
    setLocalPathInput(repoConfig.localPath || workspaceLocalPath || '');
    setErrorMsg('');
  }, [open, repoConfig?.repo]);

  if (!repoConfig) return null;

  const badge = getRepoModeBadge(subscriptions);
  const isSimpleMode =
    subscriptions.length > 0 &&
    !isFactoryConfiguredSubs(subscriptions) &&
    subscriptions.every((s) => s.rules.matchAllOpen);
  const trimmedInputPath = localPathInput.trim();
  const persistedPath = (repoConfig.localPath || '').trim();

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

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>仓库设置</DialogTitle>
          <DialogDescription className="font-mono">{repoConfig.repo}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3.5 p-4 text-xs">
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
                  className="font-mono text-[11px]"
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
                  <FolderOpen className="h-3.5 w-3.5" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={savingPath || trimmedInputPath === persistedPath}
                  onClick={() => void handleSaveLocalPath()}
                  className="shrink-0"
                >
                  {savingPath ? '保存中...' : '保存路径'}
                </Button>
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border p-3">
              <div className="space-y-0.5">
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
              <div className="space-y-0.5">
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
                      <Sparkles className="h-3.5 w-3.5" />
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
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>{switchingSimple ? '切换中...' : '切换为极简模式'}</span>
                </Button>
              )}
            </div>
          </div>

          <Separator />

          <div className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 p-3">
            <div className="space-y-0.5">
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
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>移除仓库</span>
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
