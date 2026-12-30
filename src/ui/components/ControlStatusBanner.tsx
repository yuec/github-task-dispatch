import { AlertTriangle, RefreshCw, Settings2, WifiOff } from 'lucide-react';
import type { AppState, ClusterConflictSummary, ClusterDiagnosticItem, ClusterRole, ControlConnectionState } from '@/types';
import { formatTimeAgo } from '@/lib/utils';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ClusterGuardAlert } from '@/components/ClusterGuardAlert';

export interface ControlStatusBannerProps {
  controlMode?: string;
  connectionState?: ControlConnectionState | string;
  readonlySnapshot?: boolean;
  scopeResyncing?: boolean;
  scopeError?: string;
  lastSyncedAt?: number;
  offlineReason?: string;
  clusterRole?: ClusterRole;
  centerNodeId?: string;
  controlEpoch?: number;
  maxKnownEpoch?: number;
  fencedReason?: string;
  conflict?: ClusterConflictSummary | null;
  fencedAt?: number | null;
  diagnostics?: ClusterDiagnosticItem[];
  retrying?: boolean;
  readonly?: boolean;
  onRetryHealth?: () => void;
  onOpenSettings?: () => void;
  callUiTool?: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated?: (next: AppState) => void;
}

const DIAGNOSTIC_HINTS: Record<string, string> = {
  EPERM: '本地网络权限受限，请在系统设置授权本地网络或配置手动 HTTPS 地址',
  EACCES: '局域网发现权限被拒绝，请检查本地网络权限或改用手动地址',
  ENETUNREACH: '网络接口不可达，请检查 VPN 或局域网连接',
  salt_epoch_mismatch: '集群盐值轮换或节点配对已失效，请重新配对节点',
  ONE_WAY_UNREACHABLE: '已配对节点单向不可达，请排查 AP 隔离或改用手动 HTTPS 直连',
};

export function isControlRevokedOfflineReason(offlineReason?: string): boolean {
  const code = String(offlineReason || '').trim().toUpperCase();
  return (
    code === 'PEER_REVOKED' ||
    code === 'NODE_NOT_PAIRED' ||
    code === 'FORBIDDEN' ||
    code === 'SALT_EPOCH_MISMATCH'
  );
}

export function ControlStatusBanner({
  controlMode = 'control',
  connectionState = 'online',
  readonlySnapshot = false,
  scopeResyncing = false,
  scopeError = '',
  lastSyncedAt = 0,
  offlineReason = '',
  clusterRole = 'center',
  centerNodeId = '',
  controlEpoch = 0,
  maxKnownEpoch = 0,
  fencedReason = '',
  conflict = null,
  fencedAt = null,
  diagnostics = [],
  retrying = false,
  readonly = false,
  onRetryHealth,
  onOpenSettings,
  callUiTool,
  onStateUpdated,
}: ControlStatusBannerProps) {
  const isOffline = connectionState === 'control_offline' || Boolean(readonlySnapshot);
  const hasGuardAlert = clusterRole === 'fenced_standby' || clusterRole === 'split_brain_conflict';
  const diagList = Array.isArray(diagnostics) ? diagnostics : [];
  const primaryDiag = diagList[0];

  if (isOffline) {
    const cleanReason = String(offlineReason || '').trim();
    const isRevoked = isControlRevokedOfflineReason(cleanReason);
    const displayCode = cleanReason || 'PEER_REVOKED';
    const syncText = lastSyncedAt > 0 ? `最后同步 ${formatTimeAgo(lastSyncedAt)}` : '尚无历史同步时间';
    const reasonText = cleanReason ? ` | ${cleanReason}` : '';
    const preOfflineGuard = String(fencedReason || '').trim() || clusterRole;
    return (
      <Alert
        variant={isRevoked ? 'destructive' : 'warning'}
        role="status"
        className="shrink-0 flex-wrap items-start justify-between gap-2 rounded-none border-x-0 border-t-0 py-1.5"
      >
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <WifiOff className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div className="min-w-0 flex-1 space-y-0.5 text-[11px] leading-snug [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={isRevoked ? 'destructive' : 'warning'} className="px-1.5 py-0 text-[10px]">
                只读快照
              </Badge>
              <span className="font-medium">
                {isRevoked
                  ? `当前设备已被原 Control 撤销或移除（${displayCode}），请点击连接诊断重新配对或切换为本机 Control 中心`
                  : 'Control 离线，自动重连中'}
              </span>
            </div>
            <div className="text-[10px] text-muted-foreground">
              {isRevoked ? syncText : `${syncText}${reasonText}`}
            </div>
            {hasGuardAlert && (
              <div className="text-[10px] text-muted-foreground">
                离线前远端护栏态: <span className="font-mono">{preOfflineGuard}</span>
              </div>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1 self-center">
          {onRetryHealth && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={retrying}
              onClick={onRetryHealth}
              className="shrink-0"
            >
              <RefreshCw className={`h-3 w-3 ${retrying ? 'animate-spin' : ''}`} />
              <span>{retrying ? '重连中...' : '重试'}</span>
            </Button>
          )}
          {onOpenSettings && (
            <Button
              type="button"
              variant={isRevoked ? 'default' : 'ghost'}
              size="xs"
              onClick={onOpenSettings}
              className="shrink-0"
            >
              <Settings2 className="h-3 w-3" />
              <span>连接诊断</span>
            </Button>
          )}
        </div>
      </Alert>
    );
  }

  const showScopeResyncNotice =
    controlMode === 'thin-client' && !isOffline && Boolean(scopeResyncing) && !String(scopeError || '').trim();
  if (!hasGuardAlert && !primaryDiag && !showScopeResyncNotice) return null;

  const code = String(primaryDiag?.code || 'LAN_DIAG');
  const ifaceSuffix = primaryDiag?.iface ? ` (${primaryDiag.iface})` : '';
  const hint = primaryDiag ? DIAGNOSTIC_HINTS[code] || primaryDiag.guidance || primaryDiag.message || code : '';

  return (
    <>
      <ClusterGuardAlert
        controlMode={controlMode}
        clusterRole={clusterRole}
        centerNodeId={centerNodeId}
        controlEpoch={controlEpoch}
        maxKnownEpoch={maxKnownEpoch}
        fencedReason={fencedReason}
        conflict={conflict}
        fencedAt={fencedAt}
        readonly={readonly}
        callUiTool={callUiTool}
        onStateUpdated={onStateUpdated}
      />
      {primaryDiag && (
        <Alert
          variant="warning"
          role="status"
          className="shrink-0 flex-wrap items-center justify-between gap-2 rounded-none border-x-0 border-t-0 py-1.5"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span
              className="min-w-0 flex-1 text-[11px] leading-snug [overflow-wrap:anywhere]"
              title={primaryDiag.guidance || primaryDiag.message || code}
            >
              <span className="font-mono font-semibold">
                {code}
                {ifaceSuffix}
              </span>
              <span> | {hint}</span>
            </span>
          </div>
          {onOpenSettings && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={onOpenSettings}
              className="shrink-0"
            >
              <Settings2 className="h-3 w-3" />
              <span>排查详情</span>
            </Button>
          )}
        </Alert>
      )}
      {showScopeResyncNotice && (
        <Alert
          variant="info"
          role="status"
          aria-label="正在重新同步工作区"
          className="shrink-0 items-center gap-1.5 rounded-none border-x-0 border-t-0 py-1.5 [&>svg]:mt-0"
        >
          <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin" />
          <span className="min-w-0 flex-1 text-[11px] leading-snug">正在重新同步工作区...</span>
        </Alert>
      )}
    </>
  );
}
