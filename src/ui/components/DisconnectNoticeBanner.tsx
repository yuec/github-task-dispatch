import { AlertTriangle, X } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  formatAffectedRolesSummary,
  type AffectedBoundRoleSummary,
} from '@/components/settings/affected-roles';
import {
  formatShortFp,
  sanitizeMessageSecret,
} from '@/components/settings/control-connection-helpers';

export interface DisconnectNoticeState {
  centerRevoked: boolean;
  alreadyRevoked?: boolean;
  revokeErrorCode?: string;
  warning?: string;
  affectedBoundCount: number;
  affectedRoles: AffectedBoundRoleSummary[];
  concurrentConflict?: boolean;
  oldCenterNodeId?: string;
  clearOnThinClientOnline?: boolean;
}

export interface DisconnectNoticeBannerProps {
  notice: DisconnectNoticeState | null;
  onDismiss: () => void;
}

/**
 * Persistent top-level banner rendered outside showRepoWorkspace after Thin Client disconnect,
 * surfacing honest local-only warnings, concurrent old-center revokes, and authoritative affected bound roles.
 */
export function DisconnectNoticeBanner({ notice, onDismiss }: DisconnectNoticeBannerProps) {
  if (!notice) return null;
  const affectedCount = Math.max(0, Number(notice.affectedBoundCount || 0));
  const isConcurrentOldCenterRevoked = Boolean(notice.concurrentConflict && notice.centerRevoked);
  if (notice.centerRevoked && !isConcurrentOldCenterRevoked && affectedCount <= 0) return null;

  const cleanCode = sanitizeMessageSecret(String(notice.revokeErrorCode || '').trim(), '');
  const cleanWarning = sanitizeMessageSecret(String(notice.warning || '').trim(), '');
  const cleanOldCenter = sanitizeMessageSecret(String(notice.oldCenterNodeId || '').trim(), '');
  const oldCenterShort = cleanOldCenter ? formatShortFp(cleanOldCenter) : '';
  const safeRoles: AffectedBoundRoleSummary[] = (Array.isArray(notice.affectedRoles)
    ? notice.affectedRoles
    : []
  )
    .filter((r) => r && typeof r === 'object')
    .map((r) => ({
      repo: String(r.repo || '').trim(),
      unit: String(r.unit || '').trim(),
      role: String(r.role || '').trim(),
      ...(r.memberId ? { memberId: String(r.memberId).trim() } : {}),
    }));
  const rolesSummary = formatAffectedRolesSummary(safeRoles, affectedCount);

  return (
    <Alert
      variant="warning"
      role="status"
      className="shrink-0 items-start justify-between gap-2 rounded-none border-x-0 border-t-0 py-1.5"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <AlertDescription className="min-w-0 flex-1 space-y-0.5 text-[11px] leading-snug [overflow-wrap:anywhere]">
          {isConcurrentOldCenterRevoked && (
            <div className="font-medium">
              配对已并发变更，已保留新配对；原 Center
              {oldCenterShort ? `（${oldCenterShort}）` : ''}
              {notice.alreadyRevoked ? '此前已撤销本设备' : '已撤销本设备信任'}
              （PAIRING_CHANGED_CONCURRENTLY）。
            </div>
          )}
          {!notice.centerRevoked && (
            <div className="font-medium">
              已仅在本地断开（{cleanCode || 'CONTROL_OFFLINE'}），请前往 Center 手动撤销本设备。
              {cleanWarning ? ` ${cleanWarning}` : ''}
            </div>
          )}
          {affectedCount > 0 && (
            <div className={notice.centerRevoked && !isConcurrentOldCenterRevoked ? 'font-medium' : ''}>
              {isConcurrentOldCenterRevoked ? '原 Center 侧仍有 ' : 'Center 侧仍有 '}
              {affectedCount} 个固定绑窗角色受影响
              {rolesSummary ? `（${rolesSummary}）` : ''}
              ，断开不会自动解绑角色，请前往{isConcurrentOldCenterRevoked ? '原 Center 对应' : ''}工位详情二次确认解绑。
            </div>
          )}
        </AlertDescription>
      </div>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label="关闭断开提示"
        title="关闭断开提示"
        onClick={onDismiss}
        className="shrink-0"
      >
        <X className="h-3 w-3" />
      </Button>
    </Alert>
  );
}
