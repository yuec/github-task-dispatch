import * as React from 'react';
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
} from '@/components/ui/alert-dialog';
import { formatAffectedRolesSummary, type AffectedBoundRoleSummary } from './affected-roles';

export interface ThinClientDisconnectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isOffline: boolean;
  offlineReason?: string;
  previewAffectedRoles: AffectedBoundRoleSummary[];
  onConfirmDisconnect: () => void;
}

/**
 * Confirmation dialog for Thin Client disconnect, distinguishing online, strict PEER_REVOKED, and generic offline states.
 */
export function ThinClientDisconnectDialog({
  open,
  onOpenChange,
  isOffline,
  offlineReason = '',
  previewAffectedRoles,
  onConfirmDisconnect,
}: ThinClientDisconnectDialogProps) {
  const isStrictPeerRevoked =
    isOffline && String(offlineReason || '').trim().toUpperCase() === 'PEER_REVOKED';

  const description = !isOffline
    ? '断开后将同步从 Center 撤销本设备信任并轮换集群盐值（下次接入需在 Center 重新生成配对码）；保留局域网自动发现模式与已保存的 Registry 地址。'
    : isStrictPeerRevoked
      ? '该设备已在 Center 被撤销，确认后将清除本地连接配置并返回单机模式。'
      : 'Center 当前离线，本次仅在本地断开；请在 Center 恢复后手动撤销本设备。';

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>确认断开并返回单机模式？</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {previewAffectedRoles.length > 0 ? (
          <Alert variant="warning" className="shrink-0 py-2 text-left">
            <AlertDescription className="space-y-1 text-[11px] [overflow-wrap:anywhere]">
              <div className="font-medium">
                当前仓库内检测到 {previewAffectedRoles.length} 个固定绑窗角色：
                {formatAffectedRolesSummary(previewAffectedRoles)}
              </div>
              <div>
                其他仓库以断开时 Center 返回为准，断开不会自动解绑角色；断开后请前往工位详情二次确认解绑。
              </div>
            </AlertDescription>
          </Alert>
        ) : (
          <div className="shrink-0 text-left text-[11px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
            当前仓库本地快照外的作用域以断开时 Center 返回为准；断开不会自动解绑角色。
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => onOpenChange(false)}>取消</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirmDisconnect}>确认断开</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
