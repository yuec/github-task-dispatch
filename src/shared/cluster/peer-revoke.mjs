import { normalizeConversationId } from '../config.mjs';
import { resolveTargetScope } from './target-binding.mjs';

/**
 * Project sanitized bound role/pool-member descriptors owned by `targetNodeId`.
 * Never exposes `conversationId`, `nodeId`, or credential fields.
 */
export function collectBoundRolesForNode(cfg, targetNodeId) {
  const cleanNodeId = String(targetNodeId || '').trim();
  if (!cleanNodeId) return [];
  const affected = [];
  for (const sub of Array.isArray(cfg?.subscriptions) ? cfg.subscriptions : []) {
    if (!sub || typeof sub !== 'object') continue;
    const repo = String(sub.repo || '').trim();
    const role = String(sub.role || '').trim();
    if (sub.routeMode === 'pool') {
      for (const m of Array.isArray(sub.poolMembers) ? sub.poolMembers : []) {
        if (!m || typeof m !== 'object') continue;
        const scope = resolveTargetScope(sub, m);
        const convId = normalizeConversationId(m.conversationId);
        if (m.windowMode !== 'ephemeral' && scope.nodeId === cleanNodeId && Boolean(convId)) {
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
    const scope = resolveTargetScope(sub);
    const convId = normalizeConversationId(sub.conversationId);
    if (scope.nodeId === cleanNodeId && Boolean(convId)) {
      affected.push({
        repo,
        unit: String(sub.unit || '').trim(),
        role,
      });
    }
  }
  return affected;
}
