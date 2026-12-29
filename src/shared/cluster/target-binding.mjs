import { HOST_ID_RE, isHostRuntimeOnline } from '../db/host-runtimes.mjs';
import { getDefaultHostRegistry } from '../hosts/index.mjs';
import { assertNoPerRoleDisplacement } from '../role-bind-guard.mjs';

export { HOST_ID_RE };
export const NODE_ID_RE = /^node:[0-9a-f]{16}$/;

/**
 * Validate and normalize optional `centerHostId` (`undefined`/`null`/empty -> `""`).
 * Rejects non-strings and non-empty values not matching `HOST_ID_RE` with `INVALID_CENTER_HOST_ID`.
 */
export function normalizeCenterHostId(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('Invalid centerHostId: must be a string'), {
      code: 'INVALID_CENTER_HOST_ID',
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!HOST_ID_RE.test(trimmed)) {
    throw Object.assign(new Error(`Invalid centerHostId "${trimmed}": must match ${HOST_ID_RE}`), {
      code: 'INVALID_CENTER_HOST_ID',
    });
  }
  return trimmed;
}

/**
 * Compute projected `boundHostId` for a subscription or pool member without mutating
 * original `(nodeId, hostId)` config fields.
 */
export function resolveEffectiveBoundHostId({
  windowBound = false,
  boundNodeId = '',
  subNodeId = '',
  subHostId = '',
  memberNodeId = '',
  memberHostId = '',
  centerNodeId = '',
  centerHostId = '',
} = {}) {
  if (!windowBound) return '';
  const clean = (v) => (typeof v === 'string' ? v.trim() : '');
  const cleanBoundNode = clean(boundNodeId);
  const cleanSubNode = clean(subNodeId);
  const cleanSubHost = clean(subHostId);
  const cleanMemberNode = clean(memberNodeId);
  const cleanMemberHost = clean(memberHostId);
  const cleanCenterNode = clean(centerNodeId);
  const cleanCenterHost = clean(centerHostId);

  const explicitHost =
    cleanMemberNode && cleanMemberNode !== cleanSubNode
      ? cleanMemberHost
      : cleanMemberHost || cleanSubHost;
  if (explicitHost) return explicitHost;

  const isCenterBound = cleanCenterNode
    ? cleanBoundNode === cleanCenterNode
    : cleanBoundNode === '';
  if (isCenterBound && cleanCenterHost && HOST_ID_RE.test(cleanCenterHost)) {
    return cleanCenterHost;
  }
  return '';
}

/**
 * Compute projected `boundHostId` for a subscription, guarding `pool` parents against
 * misleading Center fallback when bound members target remote or mixed nodes.
 */
export function resolveSubscriptionBoundHostId({
  routeMode = 'per-role',
  windowBound = false,
  boundNodeId = '',
  subNodeId = '',
  subHostId = '',
  poolMembers = [],
  centerNodeId = '',
  centerHostId = '',
} = {}) {
  if (!windowBound) return '';
  const clean = (v) => (typeof v === 'string' ? v.trim() : '');
  const cleanSubNode = clean(subNodeId);
  const cleanSubHost = clean(subHostId);
  const cleanCenterNode = clean(centerNodeId);
  if (routeMode === 'pool' && !cleanSubHost) {
    const boundMembers = (Array.isArray(poolMembers) ? poolMembers : []).filter((m) => m?.windowBound);
    const allCenterBound =
      boundMembers.length > 0 &&
      boundMembers.every((m) => {
        const mBoundNode = clean(m?.boundNodeId);
        return cleanCenterNode ? mBoundNode === cleanCenterNode : mBoundNode === '';
      });
    if (!allCenterBound) return '';
  }
  return resolveEffectiveBoundHostId({
    windowBound,
    boundNodeId,
    subNodeId: cleanSubNode,
    subHostId: cleanSubHost,
    centerNodeId: cleanCenterNode,
    centerHostId,
  });
}

/**
 * Validate and normalize optional `(nodeId, hostId)` target binding fields.
 * Uses `HOST_ID_RE` without hardcoding a closed list of host IDs.
 */
export function normalizeTargetBinding(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  if (src.nodeId !== undefined && src.nodeId !== null && typeof src.nodeId !== 'string') {
    throw new Error('Invalid nodeId: must be a string');
  }
  if (src.hostId !== undefined && src.hostId !== null && typeof src.hostId !== 'string') {
    throw new Error('Invalid hostId: must be a string');
  }
  const nodeId = typeof src.nodeId === 'string' ? src.nodeId.trim() : '';
  const hostId = typeof src.hostId === 'string' ? src.hostId.trim() : '';
  if (nodeId && !NODE_ID_RE.test(nodeId)) {
    throw new Error(`Invalid nodeId "${nodeId}": expected node:<16 hex chars>`);
  }
  if (hostId && !HOST_ID_RE.test(hostId)) {
    throw new Error(`Invalid hostId "${hostId}": must match ${HOST_ID_RE}`);
  }
  return { nodeId, hostId };
}

/**
 * Return normalized target scope `{ nodeId, hostId }` for a subscription or pool member.
 * Member-level bindings take precedence over parent subscription bindings.
 */
export function resolveTargetScope(sub, member = null) {
  const subNode = typeof sub?.nodeId === 'string' ? sub.nodeId.trim() : '';
  const subHost = typeof sub?.hostId === 'string' ? sub.hostId.trim() : '';
  if (!member) {
    return { nodeId: subNode, hostId: subHost };
  }
  const memNode = typeof member.nodeId === 'string' ? member.nodeId.trim() : '';
  const memHost = typeof member.hostId === 'string' ? member.hostId.trim() : '';
  return {
    nodeId: memNode || subNode,
    hostId: memHost || (!memNode || memNode === subNode ? subHost : ''),
  };
}

/**
 * Check whether two target scopes `(nodeId, hostId)` denote the same binding scope.
 */
export function isSameTargetScope(a = {}, b = {}) {
  const aNode = typeof a?.nodeId === 'string' ? a.nodeId.trim() : '';
  const aHost = typeof a?.hostId === 'string' ? a.hostId.trim().toLowerCase() : '';
  const bNode = typeof b?.nodeId === 'string' ? b.nodeId.trim() : '';
  const bHost = typeof b?.hostId === 'string' ? b.hostId.trim().toLowerCase() : '';
  return aNode === bNode && aHost === bHost;
}

/**
 * Displace conflicting conversation bindings only within the same `(nodeId, hostId)` scope.
 */
export function displaceConflictingBindings(
  subscriptions = [],
  {
    targetSubId,
    targetMemberId = '',
    conversationId,
    nodeId = '',
    hostId = '',
    centerNodeId = '',
    centerHostId = '',
    callerNodeId = '',
  }
) {
  assertNoPerRoleDisplacement(subscriptions, {
    targetSubId,
    targetMemberId,
    conversationId,
    nodeId,
    hostId,
    centerNodeId,
    centerHostId,
    callerNodeId,
  });
  const displaced = [];
  const targetScope = { nodeId, hostId };
  for (const s of subscriptions) {
    if (s.routeMode === 'pool') {
      for (const m of s.poolMembers || []) {
        if (targetMemberId && s.id === targetSubId && m.memberId === targetMemberId) continue;
        if (
          m.conversationId === conversationId &&
          isSameTargetScope(resolveTargetScope(s, m), targetScope)
        ) {
          m.conversationId = '';
          m.windowMode = 'bound';
          displaced.push({
            subscriptionId: s.id,
            memberId: m.memberId,
            label: `${s.name} / ${m.unit}`,
          });
        }
      }
    } else if (
      (targetMemberId || s.id !== targetSubId) &&
      s.conversationId === conversationId &&
      isSameTargetScope(resolveTargetScope(s), targetScope)
    ) {
      s.conversationId = '';
      displaced.push({
        subscriptionId: s.id,
        memberId: '',
        label: s.name,
      });
    }
  }
  return displaced;
}

/**
 * Collect non-blocking warnings when a syntactically valid `(nodeId, hostId)` target is
 * neither online in `host_runtimes` nor available in the local `HostAdapterRegistry`.
 */
export function collectTargetBindingWarnings(
  subscription,
  {
    hostRuntimes = [],
    hostRegistry = getDefaultHostRegistry(),
    controlNodeId = '',
    nowMs = Date.now(),
  } = {}
) {
  if (!subscription || typeof subscription !== 'object') return [];
  const cleanControlNodeId = String(controlNodeId || '').trim();
  const onlineRuntimes = (Array.isArray(hostRuntimes) ? hostRuntimes : []).filter((r) =>
    r?.online !== undefined ? Boolean(r.online) : isHostRuntimeOnline(r, nowMs)
  );

  const entries = [
    {
      scope: 'subscription',
      memberId: '',
      unit: subscription.unit || '',
      ...resolveTargetScope(subscription),
    },
    ...(Array.isArray(subscription.poolMembers) ? subscription.poolMembers : []).map((m) => ({
      scope: 'member',
      memberId: m.memberId || '',
      unit: m.unit || '',
      ...resolveTargetScope(subscription, m),
    })),
  ];

  const warnings = [];
  for (const entry of entries) {
    const { nodeId, hostId } = entry;
    if (!nodeId && !hostId) continue;

    const inOnlineRuntimes = onlineRuntimes.some(
      (r) => (!nodeId || r.nodeId === nodeId) && (!hostId || r.hostId === hostId)
    );
    const isLocalNode = !nodeId || (Boolean(cleanControlNodeId) && nodeId === cleanControlNodeId);
    const inLocalRegistry = isLocalNode && (hostId ? Boolean(hostRegistry?.get(hostId)) : true);

    if (!inOnlineRuntimes && !inLocalRegistry) {
      warnings.push({
        code: 'TARGET_OFFLINE_OR_UNKNOWN',
        scope: entry.scope,
        subscriptionId: subscription.id || '',
        ...(entry.memberId ? { memberId: entry.memberId } : {}),
        unit: entry.unit,
        nodeId,
        hostId,
        message: `Target (${nodeId || 'any-node'}, ${hostId || 'any-host'}) is currently offline or unknown`,
      });
    }
  }
  return warnings;
}
