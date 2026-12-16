import * as React from 'react';
import { Trash2, Wrench } from 'lucide-react';
import type { RepoConfig, SubscriptionConfig } from '@/types';
import { getRepoModeBadge } from '@/lib/utils';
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
import { Separator } from '@/components/ui/separator';

interface RepoSettingsDialogProps {
  open: boolean;
  repoConfig: RepoConfig | null;
  subscriptions: SubscriptionConfig[];
  workspaceLocalPath?: string;
  onClose: () => void;
  onOpenFactoryInit: (repo: string) => void;
  onDeleteRepo: (repo: string) => Promise<void>;
}

export function RepoSettingsDialog({
  open,
  repoConfig,
  subscriptions,
  workspaceLocalPath = '',
  onClose,
  onOpenFactoryInit,
  onDeleteRepo,
}: RepoSettingsDialogProps) {
  const [deleting, setDeleting] = React.useState(false);

  if (!repoConfig) return null;
  const badge = getRepoModeBadge(subscriptions);
  const localPath = repoConfig.localPath || workspaceLocalPath || '未记录本地路径';

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>仓库设置</DialogTitle>
          <DialogDescription className="font-mono">{repoConfig.repo}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 p-4 text-xs">
          <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">当前模式</span>
              <Badge variant={badge.variant}>{badge.label}</Badge>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="shrink-0 text-muted-foreground">本地目录</span>
              <span className="truncate font-mono text-[11px]" title={localPath}>
                {localPath}
              </span>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 rounded-lg border border-border p-3">
            <div className="space-y-0.5">
              <div className="font-medium">Factory v3 流水线</div>
              <div className="text-[11px] text-muted-foreground">
                同步 23 个标准标签或生成本地 factory/ 脚手架
              </div>
            </div>
            <Button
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
                      try {
                        await onDeleteRepo(repoConfig.repo);
                        onClose();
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
