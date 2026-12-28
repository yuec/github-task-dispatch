import type {
  HostAdapterInfo,
  HostRuntimeItem,
  PendingRebindRecord,
  PoolMemberConfig,
  SubscriptionConfig,
} from '@/types';

export const PENDING_PROBE_NONE_HINT =
  '当前宿主无实时运行探针，依赖任务占用释放或过期后自动切换';

export interface PendingRebindRoleSummary {
  count: number;
  label: string;
  items: PendingRebindRecord[];
}

export function findPendingRebind(
  pendingRebinds: PendingRebindRecord[] | null | undefined,
  subscriptionId: string,
  memberId = ''
): PendingRebindRecord | null {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanMember = String(memberId || '').trim();
  if (!cleanSub || !Array.isArray(pendingRebinds)) return null;
  return (
    pendingRebinds.find(
      (r) =>
        r &&
        String(r.subscriptionId || '').trim() === cleanSub &&
        String(r.memberId || '').trim() === cleanMember
    ) || null
  );
}

export function listPendingRebindsForSub(
  pendingRebinds: PendingRebindRecord[] | null | undefined,
  subscriptionId: string
): PendingRebindRecord[] {
  const cleanSub = String(subscriptionId || '').trim();
  if (!cleanSub || !Array.isArray(pendingRebinds)) return [];
  return pendingRebinds.filter(
    (r) => r && String(r.subscriptionId || '').trim() === cleanSub
  );
}

export function formatPendingRebindLabel(
  record: PendingRebindRecord | null | undefined
): string {
  if (!record) return '';
  if (record.windowMode === 'ephemeral') return '待生效 -> 自动新开';
  if (record.windowMode === 'unbind') return '待生效 -> 解绑';
  const target =
    String(record.targetHostId || record.targetNodeId || '').trim() || '目标节点';
  return `待生效 -> ${target}`;
}

export function summarizePendingRebindsForRole(
  pendingRebinds: PendingRebindRecord[] | null | undefined,
  subscriptionId: string
): PendingRebindRoleSummary {
  const items = listPendingRebindsForSub(pendingRebinds, subscriptionId);
  if (items.length === 0) return { count: 0, label: '', items };
  if (items.length === 1) {
    return { count: 1, label: formatPendingRebindLabel(items[0]), items };
  }
  return { count: items.length, label: `待生效 ${items.length}`, items };
}

/**
 * Resolve the active (old) host's `livenessProbe` capability before a pending rebind promotes.
 */
export function resolveOldHostLivenessProbe({
  sub,
  member,
  hostRuntimes = [],
  hostInfo,
  availableHostAdapters = [],
  centerNodeId = '',
  centerHostId = '',
}: {
  sub: SubscriptionConfig;
  member?: PoolMemberConfig | null;
  pendingRebind?: PendingRebindRecord | null;
  hostRuntimes?: HostRuntimeItem[];
  hostInfo?: HostAdapterInfo;
  availableHostAdapters?: HostAdapterInfo[];
  centerNodeId?: string;
  centerHostId?: string;
}): string {
  const cleanCenterNodeId = String(centerNodeId || '').trim();
  const cleanCenterHostId = String(centerHostId || '').trim();
  const isPool = sub.routeMode === 'pool';

  // Mirror resolveRoleHostDisplay ownership isolation: never splice member and sub node/host
  // fields across layers, and never fall back to requestedByNodeId/requestedByHostId (which track the requester/target).
  let oldNodeId = '';
  let oldHostId = '';
  if (member) {
    const mNode = String(member.boundNodeId || member.nodeId || '').trim();
    const mHost = String(member.boundHostId || member.hostId || '').trim();
    if (mNode || mHost) {
      oldNodeId = mNode;
      oldHostId = mHost;
      if (!oldHostId && oldNodeId && oldNodeId === String(sub.nodeId || '').trim()) {
        oldHostId = String(sub.hostId || '').trim();
      }
    } else if (isPool) {
      oldNodeId = String(sub.nodeId || '').trim();
      oldHostId = String(sub.hostId || '').trim();
    } else {
      oldNodeId = String(sub.boundNodeId || sub.nodeId || '').trim();
      oldHostId = String(sub.boundHostId || sub.hostId || '').trim();
    }
  } else {
    const sBoundNode = String(sub.boundNodeId || '').trim();
    const sBoundHost = String(sub.boundHostId || '').trim();
    if (sBoundNode || sBoundHost) {
      oldNodeId = sBoundNode;
      oldHostId = sBoundHost;
    } else {
      oldNodeId = String(sub.nodeId || '').trim();
      oldHostId = String(sub.hostId || '').trim();
    }
  }

  // Unpinned roles (e.g. ephemeral with empty nodeId/hostId) default to Center, matching isBindingTargetBusy.
  if (!oldNodeId && !oldHostId) {
    if (cleanCenterNodeId && Array.isArray(hostRuntimes) && hostRuntimes.length > 0) {
      const centerRuntime =
        (cleanCenterHostId
          ? hostRuntimes.find((r) => r.nodeId === cleanCenterNodeId && r.hostId === cleanCenterHostId)
          : undefined) || hostRuntimes.find((r) => r.nodeId === cleanCenterNodeId);
      const centerProbe = centerRuntime?.capabilities?.livenessProbe;
      if (centerProbe) return String(centerProbe).trim().toLowerCase();
    }
    if (cleanCenterHostId && Array.isArray(availableHostAdapters)) {
      const centerAdapter = availableHostAdapters.find((a) => a.id === cleanCenterHostId);
      if (centerAdapter?.capabilities?.livenessProbe) {
        return String(centerAdapter.capabilities.livenessProbe).trim().toLowerCase();
      }
    }
    if (hostInfo?.capabilities?.livenessProbe) {
      return String(hostInfo.capabilities.livenessProbe).trim().toLowerCase();
    }
    return '';
  }

  if (Array.isArray(hostRuntimes) && hostRuntimes.length > 0) {
    const byNodeAndHost = oldNodeId
      ? hostRuntimes.find(
          (r) => r.nodeId === oldNodeId && (!oldHostId || r.hostId === oldHostId)
        )
      : undefined;
    const byNode = oldNodeId
      ? hostRuntimes.find(
          (r) => r.nodeId === oldNodeId && (!oldHostId || !r.hostId || r.hostId === oldHostId)
        )
      : undefined;
    const byHost = oldHostId ? hostRuntimes.find((r) => r.hostId === oldHostId) : undefined;
    const probe = (byNodeAndHost || byNode || byHost)?.capabilities?.livenessProbe;
    if (probe) return String(probe).trim().toLowerCase();
  }

  if (hostInfo?.capabilities?.livenessProbe) {
    const matchesHost = !oldHostId || hostInfo.id === oldHostId;
    const matchesNode = !oldNodeId || !cleanCenterNodeId || oldNodeId === cleanCenterNodeId;
    if (matchesHost && matchesNode) {
      return String(hostInfo.capabilities.livenessProbe).trim().toLowerCase();
    }
  }

  if (oldHostId && Array.isArray(availableHostAdapters)) {
    const adapter = availableHostAdapters.find((a) => a.id === oldHostId);
    if (adapter?.capabilities?.livenessProbe) {
      return String(adapter.capabilities.livenessProbe).trim().toLowerCase();
    }
  }

  return '';
}
