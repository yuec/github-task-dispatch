import type {
  HostAdapterInfo,
  HostRuntimeItem,
  PoolMemberConfig,
  SubscriptionConfig,
} from '@/types';
import { splitCsv } from '@/lib/utils';
import { buildEphemeralRules, normalizeEphemeralSub, resolveSpecialistConfig } from '@/lib/ephemeral-specialist';

export interface DirtyBindingsState {
  conversationId: boolean;
  routeMode: boolean;
  nodeId: boolean;
  hostId: boolean;
  poolStructure: boolean;
  memberIds: Set<string>;
}

export function createDirtyBindings(): DirtyBindingsState {
  return {
    conversationId: false,
    routeMode: false,
    nodeId: false,
    hostId: false,
    poolStructure: false,
    memberIds: new Set<string>(),
  };
}

export function resolveSelectedTargetTransport({
  nodeId = '',
  hostId = '',
  controlNodeId = '',
  hostInfo,
  hostRuntimes = [],
  availableHostAdapters = [],
}: {
  nodeId?: string;
  hostId?: string;
  controlNodeId?: string;
  hostInfo?: HostAdapterInfo;
  hostRuntimes?: HostRuntimeItem[];
  availableHostAdapters?: HostAdapterInfo[];
}): string {
  const cleanNode = String(nodeId || '').trim();
  const cleanHost = String(hostId || '').trim();

  if (!cleanNode && !cleanHost) {
    return hostInfo?.capabilities?.dispatchTransport || '';
  }

  const matchedRuntime = (hostRuntimes || []).find(
    (r) => (!cleanNode || r.nodeId === cleanNode) && (!cleanHost || r.hostId === cleanHost)
  );
  if (matchedRuntime) {
    return (
      matchedRuntime.dispatchTransport ||
      matchedRuntime.capabilities?.dispatchTransport ||
      ''
    );
  }

  const isLocalControl =
    !cleanNode || (Boolean(controlNodeId) && cleanNode === String(controlNodeId).trim());
  if (cleanHost) {
    const adapter = (availableHostAdapters || []).find((a) => a.id === cleanHost);
    if (adapter?.capabilities?.dispatchTransport) {
      return adapter.capabilities.dispatchTransport;
    }
    if (isLocalControl && hostInfo?.id === cleanHost) {
      return hostInfo.capabilities?.dispatchTransport || '';
    }
    return '';
  }

  if (isLocalControl) {
    return hostInfo?.capabilities?.dispatchTransport || '';
  }
  return '';
}

export function applyExternalSubscriptionSync({
  prevForm,
  sub,
  prevSynced,
  dirty,
}: {
  prevForm: SubscriptionConfig;
  sub: SubscriptionConfig;
  prevSynced: SubscriptionConfig;
  dirty: DirtyBindingsState;
}): SubscriptionConfig | null {
  const convChanged = (sub.conversationId || '') !== (prevSynced.conversationId || '');
  const windowBoundChanged = Boolean(sub.windowBound) !== Boolean(prevSynced.windowBound);
  const modeChanged = sub.routeMode !== prevSynced.routeMode;
  const nodeChanged = (sub.nodeId || '') !== (prevSynced.nodeId || '');
  const hostChanged = (sub.hostId || '') !== (prevSynced.hostId || '');

  const prevMembersById = new Map((prevSynced.poolMembers || []).map((m) => [m.memberId, m]));
  const nextMembersById = new Map((sub.poolMembers || []).map((m) => [m.memberId, m]));

  const changedMemberBindings = new Map<
    string,
    { conversationId: string; windowMode?: 'ephemeral' | 'bound'; windowBound?: boolean }
  >();
  for (const nextM of sub.poolMembers || []) {
    const prevM = prevMembersById.get(nextM.memberId);
    const nextMode = nextM.windowMode || (nextM.conversationId ? 'bound' : 'ephemeral');
    const prevMode = prevM
      ? prevM.windowMode || (prevM.conversationId ? 'bound' : 'ephemeral')
      : undefined;
    if (
      !prevM ||
      (prevM.conversationId || '') !== (nextM.conversationId || '') ||
      Boolean(prevM.windowBound) !== Boolean(nextM.windowBound) ||
      prevMode !== nextMode
    ) {
      if (!dirty.memberIds.has(nextM.memberId)) {
        changedMemberBindings.set(nextM.memberId, {
          conversationId: nextM.conversationId || '',
          windowMode: nextM.windowMode,
          ...(nextM.windowBound !== undefined || prevM?.windowBound !== undefined
            ? { windowBound: Boolean(nextM.windowBound) }
            : {}),
        });
      }
    }
  }

  const structureChangedExternally =
    !dirty.poolStructure &&
    ((sub.poolMembers || []).length !== (prevSynced.poolMembers || []).length ||
      (sub.poolMembers || []).some((m, idx) => prevSynced.poolMembers?.[idx]?.memberId !== m.memberId));

  if (
    !((convChanged || windowBoundChanged) && !dirty.conversationId) &&
    !(modeChanged && !dirty.routeMode) &&
    !(nodeChanged && !dirty.nodeId) &&
    !(hostChanged && !dirty.hostId) &&
    changedMemberBindings.size === 0 &&
    !structureChangedExternally
  ) {
    return null;
  }

  let updated = prevForm;
  if ((convChanged || windowBoundChanged) && !dirty.conversationId) {
    updated = {
      ...updated,
      conversationId: sub.conversationId || '',
      ...(sub.windowBound !== undefined ||
      prevSynced.windowBound !== undefined ||
      updated.windowBound !== undefined
        ? { windowBound: Boolean(sub.windowBound) }
        : {}),
    };
  }
  if (modeChanged && !dirty.routeMode) {
    updated = { ...updated, routeMode: sub.routeMode };
  }
  if (nodeChanged && !dirty.nodeId) {
    updated = { ...updated, nodeId: sub.nodeId || '' };
  }
  if (hostChanged && !dirty.hostId) {
    updated = { ...updated, hostId: sub.hostId || '' };
  }
  if (structureChangedExternally) {
    const prevFormById = new Map(prevForm.poolMembers.map((m) => [m.memberId, m]));
    const nextPool = (sub.poolMembers || []).map((sm) => {
      const existing = prevFormById.get(sm.memberId);
      if (!existing) return structuredClone(sm);
      if (dirty.memberIds.has(sm.memberId)) return existing;
      const prevSyncedMember = prevMembersById.get(sm.memberId);
      return {
        ...existing,
        windowMode: sm.windowMode,
        conversationId: sm.conversationId || '',
        ...(sm.windowBound !== undefined ||
        prevSyncedMember?.windowBound !== undefined ||
        existing.windowBound !== undefined
          ? { windowBound: Boolean(sm.windowBound) }
          : {}),
      };
    });
    updated = { ...updated, poolMembers: nextPool };
  } else if (changedMemberBindings.size > 0) {
    updated = {
      ...updated,
      poolMembers: prevForm.poolMembers.map((m) => {
        const patch = changedMemberBindings.get(m.memberId);
        if (!patch || !nextMembersById.has(m.memberId)) return m;
        return {
          ...m,
          windowMode: patch.windowMode,
          conversationId: patch.conversationId,
          ...(patch.windowBound !== undefined || m.windowBound !== undefined
            ? { windowBound: Boolean(patch.windowBound) }
            : {}),
        };
      }),
    };
  }
  return updated;
}

export function buildRoleSubmitPayload({
  form,
  sub,
  lastSyncedSub,
  dirty,
  fallbackModelsDraft,
  allLabelsDraft,
  anyLabelsDraft,
  excludeLabelsDraft,
  wakeAgentIdsDraft,
  assigneesDraft,
  memberCapsDrafts,
}: {
  form: SubscriptionConfig;
  sub: SubscriptionConfig;
  lastSyncedSub: SubscriptionConfig;
  dirty: DirtyBindingsState;
  fallbackModelsDraft: string;
  allLabelsDraft: string;
  anyLabelsDraft: string;
  excludeLabelsDraft: string;
  wakeAgentIdsDraft: string;
  assigneesDraft: string;
  memberCapsDrafts: Record<string, string>;
}): SubscriptionConfig {
  const latestMembersById = new Map((sub.poolMembers || []).map((m) => [m.memberId, m]));
  const prevSyncedMembersById = new Map(
    (lastSyncedSub.poolMembers || []).map((m) => [m.memberId, m])
  );
  const convChangedExternally =
    !dirty.conversationId &&
    ((sub.conversationId || '') !== (lastSyncedSub.conversationId || '') ||
      Boolean(sub.windowBound) !== Boolean(lastSyncedSub.windowBound));
  const modeChangedExternally =
    !dirty.routeMode && sub.routeMode !== lastSyncedSub.routeMode;
  const nodeChangedExternally =
    !dirty.nodeId && (sub.nodeId || '') !== (lastSyncedSub.nodeId || '');
  const hostChangedExternally =
    !dirty.hostId && (sub.hostId || '') !== (lastSyncedSub.hostId || '');

  return finalizeLifecyclePayload({
    ...form,
    routeMode: modeChangedExternally ? sub.routeMode : form.routeMode,
    conversationId: convChangedExternally ? sub.conversationId || '' : form.conversationId,
    ...(convChangedExternally &&
    (sub.windowBound !== undefined ||
      lastSyncedSub.windowBound !== undefined ||
      form.windowBound !== undefined)
      ? { windowBound: Boolean(sub.windowBound) }
      : {}),
    nodeId: nodeChangedExternally ? sub.nodeId || '' : form.nodeId || '',
    hostId: hostChangedExternally ? sub.hostId || '' : form.hostId || '',
    fallbackModels: splitCsv(fallbackModelsDraft),
    rules: {
      ...form.rules,
      allLabels: splitCsv(allLabelsDraft),
      anyLabels: splitCsv(anyLabelsDraft),
      excludeLabels: splitCsv(excludeLabelsDraft),
      wakeAgentIds: splitCsv(wakeAgentIdsDraft),
      assignees: splitCsv(assigneesDraft).map((s) => s.replace(/^@+/, '').toLowerCase()),
      unassignedOnly: Boolean(form.rules.unassignedOnly),
    },
    poolMembers: form.poolMembers.map((m: PoolMemberConfig) => {
      const latestMember = latestMembersById.get(m.memberId);
      const prevSyncedMember = prevSyncedMembersById.get(m.memberId);
      const latestBindingChanged =
        latestMember &&
        !dirty.memberIds.has(m.memberId) &&
        (!prevSyncedMember ||
          (prevSyncedMember.conversationId || '') !== (latestMember.conversationId || '') ||
          Boolean(prevSyncedMember.windowBound) !== Boolean(latestMember.windowBound) ||
          prevSyncedMember.windowMode !== latestMember.windowMode);
      return {
        ...m,
        ...(latestBindingChanged
          ? {
              windowMode: latestMember.windowMode,
              conversationId: latestMember.conversationId || '',
              ...(latestMember.windowBound !== undefined ||
              prevSyncedMember?.windowBound !== undefined ||
              m.windowBound !== undefined
                ? { windowBound: Boolean(latestMember.windowBound) }
                : {}),
            }
          : {}),
        capabilities: splitCsv(memberCapsDrafts[m.memberId] ?? (m.capabilities || []).join(', ')),
      };
    }),
  });
}

/** Ephemeral roles always submit routeMode "ephemeral", no conversationId and an archive|keep policy. */
function finalizeLifecyclePayload(payload: SubscriptionConfig): SubscriptionConfig {
  const { isTemplate: _omitTemplate, ...cleanPayload } = payload;
  if (cleanPayload.lifecycle !== 'ephemeral') return cleanPayload;
  const specialist = resolveSpecialistConfig(cleanPayload.specialist);
  return {
    ...normalizeEphemeralSub(cleanPayload),
    role: 'custom',
    rules: buildEphemeralRules(specialist.triggerStage),
    specialist,
  };
}
