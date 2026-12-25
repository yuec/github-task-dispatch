import { HOST_ID_RE, isHostRuntimeOnline } from '../db/host-runtimes.mjs';
import { getDefaultHostRegistry } from '../hosts/index.mjs';

export { HOST_ID_RE };
export const NODE_ID_RE = /^node:[0-9a-f]{16}$/;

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
    hostId: memHost || subHost,
  };
}

/**
 * Check whether two target scopes `(nodeId, hostId)` denote the same binding scope.
 */
export function isSameTargetScope(a = {}, b = {}) {
  const aNode = typeof a?.nodeId === 'string' ? a.nodeId.trim() : '';
  const aHost = typeof a?.hostId === 'string' ? a.hostId.trim() : '';
  const bNode = typeof b?.nodeId === 'string' ? b.nodeId.trim() : '';
  const bHost = typeof b?.hostId === 'string' ? b.hostId.trim() : '';
  return aNode === bNode && aHost === bHost;
}

/**
 * Displace conflicting conversation bindings only within the same `(nodeId, hostId)` scope.
 */
export function displaceConflictingBindings(
  subscriptions = [],
  { targetSubId, targetMemberId = '', conversationId, nodeId = '', hostId = '' }
) {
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
