import { RefreshCw, Settings2, ShieldOff, WifiOff } from 'lucide-react';
import { isControlRevokedOfflineReason } from '@/components/ControlStatusBanner';
import { resolveEmptySubsViewMode } from '@/lib/scope';
import { cn } from '@/lib/utils';
import { ModeSetupView } from '@/components/ModeSetupView';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';

export interface ThinClientScopePlaceholderProps {
  isThinClient: boolean;
  isReadonlyOffline: boolean;
  hasScope: boolean;
  activeRepo: string;
  offlineReason?: string;
  busy: boolean;
  checkingHealth: boolean;
  onRetryHealth: () => void;
  onOpenConnectionSettings: () => void;
  onApplySimple: () => void;
  onOpenFactoryInit: () => void;
  onOpenCreateCustom: () => void;
}

export function ThinClientScopePlaceholder({
  isThinClient,
  isReadonlyOffline,
  hasScope,
  activeRepo,
  offlineReason,
  busy,
  checkingHealth,
  onRetryHealth,
  onOpenConnectionSettings,
  onApplySimple,
  onOpenFactoryInit,
  onOpenCreateCustom,
}: ThinClientScopePlaceholderProps) {
  const viewMode = resolveEmptySubsViewMode({
    isThinClient,
    isReadonlyOffline,
    hasScope,
    activeSubsCount: 0,
  });

  if (viewMode === 'thin_client_loading') {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div
          role="status"
          aria-label="正在同步仓库工作区状态"
          className="mx-auto w-full max-w-lg space-y-3 p-4"
        >
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Spinner className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">
              正在同步 {activeRepo || '仓库'} 工作区状态...
            </span>
          </div>
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      </div>
    );
  }

  if (viewMode === 'thin_client_offline') {
    const cleanOfflineReason = String(offlineReason || '').trim();
    const isRevoked = isControlRevokedOfflineReason(cleanOfflineReason);
    if (isRevoked) {
      const displayCode = cleanOfflineReason || 'PEER_REVOKED';
      return (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-lg p-4">
            <EmptyState
              icon={<ShieldOff className="h-7 w-7 text-destructive" />}
              title="当前设备已被原 Control 撤销或移除"
              description={`错误码：${displayCode}。为防止误操作已保留本地绑定配置，请前往连接诊断重新配对或断开返回单机。`}
              action={
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  onClick={onOpenConnectionSettings}
                >
                  <Settings2 className="h-3.5 w-3.5" />
                  <span>前往连接诊断</span>
                </Button>
              }
            />
          </div>
        </div>
      );
    }

    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-lg p-4">
          <EmptyState
            icon={<WifiOff className="h-7 w-7 text-amber-500" />}
            title="Control 离线，暂无可用本地缓存"
            description={
              activeRepo
                ? `当前无法连接 Control 中心，暂未缓存 ${activeRepo} 的角色与任务快照，请恢复连接后重试。`
                : '当前无法连接 Control 中心，且尚无本地工作区缓存快照，请检查连接后重试。'
            }
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={checkingHealth}
                  onClick={onRetryHealth}
                >
                  <RefreshCw className={cn('h-3.5 w-3.5', checkingHealth && 'animate-spin')} />
                  <span>{checkingHealth ? '重连中...' : '重试连接'}</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={onOpenConnectionSettings}
                >
                  <span>连接诊断</span>
                </Button>
              </div>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-lg p-3">
        <ModeSetupView
          repo={activeRepo}
          busy={busy}
          onApplySimple={onApplySimple}
          onOpenFactoryInit={onOpenFactoryInit}
          onOpenCreateCustom={onOpenCreateCustom}
        />
      </div>
    </div>
  );
}
