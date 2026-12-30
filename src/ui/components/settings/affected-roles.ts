import type { SubscriptionConfig } from '@/types';

export interface AffectedBoundRoleSummary {
  repo: string;
  unit: string;
  role: string;
  memberId?: string;
}

/**
 * Collect bound non-ephemeral roles/pool members assigned to a target node without exposing conversationId.
 */
export function collectAffectedRolesForNode(
  subscriptions: SubscriptionConfig[] = [],
  targetNodeId?: string
): AffectedBoundRoleSummary[] {
  const cleanNodeId = String(targetNodeId || '').trim();
  if (!cleanNodeId) return [];
  const affected: AffectedBoundRoleSummary[] = [];
  for (const sub of Array.isArray(subscriptions) ? subscriptions : []) {
    if (!sub || typeof sub !== 'object') continue;
    const repo = String(sub.repo || '').trim();
    const role = String(sub.role || '').trim();
    const subNodeId = String(sub.nodeId || '').trim();
    if (sub.routeMode === 'pool') {
      for (const m of Array.isArray(sub.poolMembers) ? sub.poolMembers : []) {
        if (!m || typeof m !== 'object') continue;
        const isBound = m.windowBound === true || Boolean(String(m.conversationId || '').trim());
        const effectiveNodeId = String(m.boundNodeId || m.nodeId || subNodeId).trim();
        if (m.windowMode !== 'ephemeral' && isBound && effectiveNodeId === cleanNodeId) {
          affected.push({
            repo,
            unit: String(m.unit || sub.unit || '').trim(),
            role,
            ...(m.memberId ? { memberId: String(m.memberId).trim() } : {}),
          });
        }
      }
      continue;
    }
    if (sub.routeMode === 'ephemeral') continue;
    const isBound = sub.windowBound === true || Boolean(String(sub.conversationId || '').trim());
    const effectiveNodeId = String(sub.boundNodeId || subNodeId).trim();
    if (isBound && effectiveNodeId === cleanNodeId) {
      affected.push({
        repo,
        unit: String(sub.unit || '').trim(),
        role,
      });
    }
  }
  return affected;
}

/**
 * Format up to 4 affected bound roles for compact display, appending total count when truncated.
 */
export function formatAffectedRolesSummary(
  roles: AffectedBoundRoleSummary[],
  totalCount = roles.length
): string {
  const labels = roles
    .slice(0, 4)
    .map((r) => (r.repo ? `${r.repo} / ${r.unit || r.role}` : r.unit || r.role))
    .filter(Boolean);
  if (labels.length === 0) return '';
  return `${labels.join('、')}${totalCount > 4 ? ` 等共 ${totalCount} 项` : ''}`;
}
