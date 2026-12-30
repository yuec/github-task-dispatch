import * as React from 'react';
import { AlertTriangle, ShieldAlert, Terminal } from 'lucide-react';
import type { AppState, ClusterConflictSummary, ClusterRole } from '@/types';
import { formatTimeAgo } from '@/lib/utils';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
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
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

export interface ClusterGuardAlertProps {
  controlMode?: string;
  clusterRole?: ClusterRole;
  centerNodeId?: string;
  controlEpoch?: number;
  maxKnownEpoch?: number;
  fencedReason?: string;
  conflict?: ClusterConflictSummary | null;
  fencedAt?: number | null;
  readonly?: boolean;
  callUiTool?: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated?: (next: AppState) => void;
}

export function ClusterGuardAlert({
  controlMode = 'control',
  clusterRole = 'center',
  centerNodeId = '',
  controlEpoch = 0,
  maxKnownEpoch = 0,
  fencedReason = '',
  conflict = null,
  fencedAt = null,
  readonly = false,
  callUiTool,
  onStateUpdated,
}: ClusterGuardAlertProps) {
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [claiming, setClaiming] = React.useState(false);
  const [claimError, setClaimError] = React.useState('');

  const isSplitBrain = clusterRole === 'split_brain_conflict';
  const isFenced = clusterRole === 'fenced_standby';
  if (!isSplitBrain && !isFenced) {
    return null;
  }

  const displayReason =
    String(fencedReason || conflict?.reason || '').trim() ||
    (isSplitBrain ? 'SPLIT_BRAIN_CONFLICT' : 'HIGHER_EPOCH');
  const observedNodeId = String(
    conflict?.remoteCenterNodeId || conflict?.remoteNodeId || centerNodeId || ''
  ).trim();
  const localEpoch = Number(conflict?.localEpoch ?? controlEpoch ?? 0);
  const observedEpoch = Math.max(
    Number(controlEpoch || 0),
    Number(maxKnownEpoch || 0),
    Number(conflict?.remoteEpoch || 0),
    Number(conflict?.maxKnownEpoch || 0)
  );
  const nextClaimEpoch = Math.max(1, observedEpoch) + 1;
  const isThinClient = controlMode === 'thin-client';
  const guardText = isSplitBrain
    ? 'text-red-900 dark:text-red-100'
    : 'text-amber-900 dark:text-amber-100';
  const fencedTimeText =
    typeof fencedAt === 'number' && Number.isFinite(fencedAt) && fencedAt > 0
      ? formatTimeAgo(fencedAt)
      : '';

  const handleConfirmTakeover = async () => {
    if (claiming || isThinClient || readonly || !callUiTool) {
      if (!claiming) setConfirmOpen(false);
      return;
    }
    setClaiming(true);
    setClaimError('');
    try {
      const res = await callUiTool('ui_control_claim_epoch', {
        reason: `ui_guard_alert_takeover:${displayReason}`,
      });
      if (res?.state && onStateUpdated) {
        onStateUpdated(res.state);
      }
      if (res?.ok === false) {
        setClaimError(String(res.error || res.code || '接管 Control 失败'));
        return;
      }
      setConfirmOpen(false);
    } catch (err: any) {
      setClaimError(String(err?.message || '接管 Control 失败'));
    } finally {
      setClaiming(false);
    }
  };

  return (
    <Alert
      variant={isSplitBrain ? 'destructive' : 'warning'}
      role="alert"
      className="shrink-0 flex-col gap-2 rounded-none border-x-0 border-t-0 py-2 sm:flex-row sm:items-start sm:justify-between"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        {isSplitBrain ? (
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        ) : (
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        )}
        <div className="min-w-0 flex-1 space-y-1 text-[11px] leading-snug [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge
              variant={isSplitBrain ? 'destructive' : 'warning'}
              className={`px-1.5 py-0 text-[10px] ${guardText}`}
            >
              {isThinClient
                ? isSplitBrain
                  ? '远端 Center 双主脑裂冲突'
                  : '远端 Center 已退让只读'
                : isSplitBrain
                  ? '双主脑裂冲突'
                  : '已退让只读'}
            </Badge>
            <Badge variant="outline" className="font-mono px-1.5 py-0 text-[10px]">
              {displayReason}
            </Badge>
            <AlertTitle className={`text-[11px] font-semibold ${guardText}`}>
              {isThinClient
                ? isSplitBrain
                  ? '检测到同代际双主冲突，远端 Center 写接口已熔断拦截'
                  : '检测到更高代际 Control 中心，远端 Center 已自动退让并锁定写入'
                : isSplitBrain
                  ? '检测到同代际双主冲突，当前 Control 写接口已熔断拦截'
                  : '检测到更高代际 Control 中心，当前节点已自动退让并锁定写入'}
            </AlertTitle>
          </div>
          <AlertDescription
            className={`space-y-0.5 text-[11px] opacity-100 [overflow-wrap:anywhere] ${guardText}`}
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {observedNodeId && (
                <span>
                  观测节点:{' '}
                  <code className="break-all font-mono text-[10px]">{observedNodeId}</code>
                </span>
              )}
              <span>
                epoch: {isThinClient ? '远端' : '本地'}{' '}
                <code className="font-mono">{localEpoch}</code> | 观测最大{' '}
                <code className="font-mono">{observedEpoch}</code>
              </span>
              {fencedTimeText && <span>触发于 {fencedTimeText}</span>}
            </div>
            {isSplitBrain && (conflict?.localBootId || conflict?.remoteBootId) && (
              <div className="font-mono text-[10px] text-red-900 dark:text-red-200">
                boot: local={conflict.localBootId || '-'} | remote={conflict.remoteBootId || '-'}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-1 text-[10px]">
              <Terminal className="h-3 w-3 shrink-0" />
              <span>{isThinClient ? '请在远端 Center 主机执行:' : '终端恢复:'}</span>
              <code className="break-all rounded bg-background/80 px-1 py-0.5 font-mono text-foreground">
                dispatch control claim
              </code>
            </div>
            {claimError && (
              <div className="font-medium text-red-800 dark:text-red-200">{claimError}</div>
            )}
          </AlertDescription>
        </div>
      </div>

      {!isThinClient && (
        <div className="flex shrink-0 items-center gap-1.5 self-start sm:self-center">
          <Button
            type="button"
            variant={isSplitBrain ? 'destructive' : 'default'}
            size="xs"
            disabled={readonly || claiming}
            onClick={() => {
              setClaimError('');
              setConfirmOpen(true);
            }}
            className="shrink-0 whitespace-nowrap"
          >
            接管为 Control (epoch+1)
          </Button>
          <AlertDialog
            open={confirmOpen}
            onOpenChange={(nextOpen) => {
              if (!claiming) setConfirmOpen(nextOpen);
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>确认接管为活跃 Control 中心？</AlertDialogTitle>
                <AlertDialogDescription>
                  将把当前节点代际推进至 epoch {nextClaimEpoch} 并清除{' '}
                  {displayReason} 护栏锁定。请确认另一台主机或重复数据目录上的原 Control
                  实例已停止，避免再次触发双主冲突。
                </AlertDialogDescription>
              </AlertDialogHeader>
              {claimError && (
                <Alert variant="destructive" className="py-2">
                  <ShieldAlert />
                  <AlertDescription className="text-[11px] opacity-100 text-red-900 dark:text-red-200 [overflow-wrap:anywhere]">
                    {claimError}
                  </AlertDescription>
                </Alert>
              )}
              <AlertDialogFooter>
                <AlertDialogCancel
                  disabled={claiming}
                  onClick={() => setConfirmOpen(false)}
                >
                  取消
                </AlertDialogCancel>
                <AlertDialogAction
                  variant={isSplitBrain ? 'destructive' : 'default'}
                  disabled={claiming}
                  onClick={(e) => {
                    e?.preventDefault?.();
                    void handleConfirmTakeover();
                  }}
                >
                  {claiming ? '接管中...' : '确认接管'}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      )}
    </Alert>
  );
}
