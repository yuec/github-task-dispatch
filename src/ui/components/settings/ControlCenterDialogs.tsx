import * as React from 'react';
import type { PairedPeerItem } from '@/types';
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
import { Spinner } from '@/components/ui/spinner';

export interface AffectedBoundRoleSummary {
  repo: string;
  unit: string;
  role: string;
  memberId?: string;
}

export interface ControlCenterDialogsProps {
  thinClientConfirmOpen: boolean;
  onThinClientConfirmOpenChange: (open: boolean) => void;
  onConfirmThinClientStart: () => void;
  revokeTarget: PairedPeerItem | null;
  onCloseRevokeTarget: () => void;
  previewAffectedRoles: AffectedBoundRoleSummary[];
  formatAffectedRolesSummary: (roles: AffectedBoundRoleSummary[], totalCount?: number) => string;
  onConfirmRevoke: (nodeId: string) => void;
  stopConfirmOpen: boolean;
  onStopConfirmOpenChange: (open: boolean) => void;
  affectedPeersCount: number;
  activePeers: PairedPeerItem[];
  toggling: boolean;
  stopDisabled: boolean;
  stopErrorMsg: string;
  onConfirmStop: () => void;
  formatShortFp: (fp?: string) => string;
}

/**
 * Confirmation dialogs owned by ControlCenterCard (switch-from-thin-client, revoke peer, stop center).
 */
export function ControlCenterDialogs({
  thinClientConfirmOpen,
  onThinClientConfirmOpenChange,
  onConfirmThinClientStart,
  revokeTarget,
  onCloseRevokeTarget,
  previewAffectedRoles,
  formatAffectedRolesSummary,
  onConfirmRevoke,
  stopConfirmOpen,
  onStopConfirmOpenChange,
  affectedPeersCount,
  activePeers,
  toggling,
  stopDisabled,
  stopErrorMsg,
  onConfirmStop,
  formatShortFp,
}: ControlCenterDialogsProps) {
  return (
    <>
      <AlertDialog open={thinClientConfirmOpen} onOpenChange={onThinClientConfirmOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认切换为本机 Control 中心？</AlertDialogTitle>
            <AlertDialogDescription>
              启动本机 Control 中心将断开当前已接入的远程 Center，并清空本地远程连接目标地址（保留当前发现模式与 Registry 地址）。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={onConfirmThinClientStart}>
              确认断开并启动
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={Boolean(revokeTarget)} onOpenChange={(next) => !next && onCloseRevokeTarget()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认撤销已配对设备？</AlertDialogTitle>
            <AlertDialogDescription>
              撤销「{revokeTarget?.displayName || formatShortFp(revokeTarget?.nodeId)}」后，该设备将立即失去集群访问权限，且集群盐值（saltEpoch）将轮换。撤销后，对方端仍会保留原连接配置并在下次启动时提示 PEER_REVOKED，需在对方端重新配对或断开返回单机。
            </AlertDialogDescription>
            {previewAffectedRoles.length > 0 && (
              <Alert variant="warning" className="mt-2 py-2 text-left">
                <AlertDescription className="space-y-1 text-[11px] [overflow-wrap:anywhere]">
                  <div className="font-medium">
                    该设备名下仍有 {previewAffectedRoles.length} 个已绑定角色或池成员：
                    {formatAffectedRolesSummary(previewAffectedRoles)}
                  </div>
                  <div>
                    撤销不会自动解绑角色；撤销后请前往对应工位详情二次确认解绑，再改绑其他端。
                  </div>
                </AlertDescription>
              </Alert>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (revokeTarget) {
                  onConfirmRevoke(revokeTarget.nodeId);
                }
              }}
            >
              确认撤销
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={stopConfirmOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !toggling) {
            onStopConfirmOpenChange(false);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认停止 Control 中心？</AlertDialogTitle>
            <AlertDialogDescription>
              当前仍有 {affectedPeersCount} 台已配对设备接入本中心。停止后已配对设备将暂时进入离线只读态（保留信任与配对关系，不会撤销授权；重启 Center 后自动恢复连接）。
            </AlertDialogDescription>
          </AlertDialogHeader>

          {activePeers.length > 0 && (
            <div className="max-h-36 space-y-1 overflow-y-auto rounded-md border border-border bg-muted/30 p-2 text-[11px]">
              {activePeers.map((peer) => (
                <div key={peer.nodeId} className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium">
                    {peer.displayName || '未命名设备'}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {formatShortFp(peer.nodeId)}
                  </span>
                </div>
              ))}
            </div>
          )}

          {stopErrorMsg && (
            <Alert variant="destructive" className="py-2">
              <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
                {stopErrorMsg}
              </AlertDescription>
            </Alert>
          )}

          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={toggling}
              onClick={() => onStopConfirmOpenChange(false)}
            >
              取消
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={stopDisabled}
              onClick={(e) => {
                e.preventDefault();
                onConfirmStop();
              }}
            >
              {toggling && <Spinner className="h-3 w-3" />}
              <span>{toggling ? '停止中...' : '确认停止'}</span>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
