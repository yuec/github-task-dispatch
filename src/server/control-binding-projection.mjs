import { normalizeCenterHostId, resolveEffectiveBoundHostId, resolveSubscriptionBoundHostId } from '../shared/cluster/target-binding.mjs';
import { normalizeConversationId } from '../shared/config.mjs';

function projectPoolMemberBinding(member, subNodeId, subHostId, effectiveCenterNodeId, effectiveCenterHostId) {
  const convId = normalizeConversationId(member?.conversationId);
  const windowBound = Boolean(convId);
  const mNodeId = String(member?.nodeId || '').trim();
  const mHostId = String(member?.hostId || '').trim();
  const boundNodeId = windowBound ? (mNodeId || subNodeId || effectiveCenterNodeId) : '';
  const boundHostId = resolveEffectiveBoundHostId({
    windowBound,
    boundNodeId,
    subNodeId,
    subHostId,
    memberNodeId: mNodeId,
    memberHostId: mHostId,
    centerNodeId: effectiveCenterNodeId,
    centerHostId: effectiveCenterHostId,
  });
  return {
    ...member,
    conversationId: convId,
    windowBound,
    boundNodeId,
    boundHostId,
    nodeId: mNodeId,
    hostId: mHostId,
  };
}

function projectSubscriptionBinding(sub, effectiveCenterNodeId, effectiveCenterHostId) {
  if (!sub || typeof sub !== 'object') return sub;
  const subNodeId = String(sub.nodeId || '').trim();
  const subHostId = String(sub.hostId || '').trim();
  const routeMode = String(sub.routeMode || 'per-role').trim();
  const poolMembers = Array.isArray(sub.poolMembers)
    ? sub.poolMembers.map((m) =>
        projectPoolMemberBinding(m, subNodeId, subHostId, effectiveCenterNodeId, effectiveCenterHostId)
      )
    : [];
  const subConvId = normalizeConversationId(sub.conversationId);
  const windowBound = routeMode === 'pool' ? poolMembers.some((m) => m.windowBound) : Boolean(subConvId);
  const boundNodeId = windowBound ? (subNodeId || effectiveCenterNodeId) : '';
  const boundHostId = resolveSubscriptionBoundHostId({
    routeMode,
    windowBound,
    boundNodeId,
    subNodeId,
    subHostId,
    poolMembers,
    centerNodeId: effectiveCenterNodeId,
    centerHostId: effectiveCenterHostId,
  });
  return {
    ...sub,
    conversationId: subConvId,
    windowBound,
    boundNodeId,
    boundHostId,
    nodeId: subNodeId,
    hostId: subHostId,
    poolMembers,
  };
}

/**
 * Purely clone and enrich Control UI state (`config.subscriptions`, `agentStates`, `localNodeId`,
 * `centerNodeId`, `centerHostId`) with `windowBound` / `boundNodeId` / `boundHostId` matching `state-projection.mjs`.
 */
export function applyControlBindingProjection(uiState, db = null, opts = null) {
  if (!uiState || typeof uiState !== 'object') return uiState;
  const centerNodeId = String(
    uiState.centerNodeId ||
      uiState.controlNodeId ||
      db?.getClusterState?.()?.centerNodeId ||
      uiState.controlRuntime?.nodeId ||
      ''
  ).trim();
  const validatedUiCenterHostId = normalizeCenterHostId(uiState.centerHostId);
  const centerHostId =
    opts && opts.centerHostId !== undefined
      ? normalizeCenterHostId(opts.centerHostId)
      : validatedUiCenterHostId;
  const localNodeId = String(uiState.localNodeId || centerNodeId || '').trim();

  const rawCfg = uiState.config && typeof uiState.config === 'object' ? uiState.config : {};
  const rawSubs = Array.isArray(rawCfg.subscriptions) ? rawCfg.subscriptions : [];
  const projectedSubs = rawSubs.map((sub) => projectSubscriptionBinding(sub, centerNodeId, centerHostId));
  const subById = new Map(projectedSubs.map((sub) => [sub.id, sub]));

  let nextAgentStates = uiState.agentStates;
  if (uiState.agentStates && typeof uiState.agentStates === 'object') {
    nextAgentStates = {};
    for (const [scopeKey, agents] of Object.entries(uiState.agentStates)) {
      if (!Array.isArray(agents)) {
        nextAgentStates[scopeKey] = agents;
        continue;
      }
      nextAgentStates[scopeKey] = agents.map((agent) => {
        const sub = subById.get(agent?.subscriptionId);
        if (!sub) return agent;
        const memberById = new Map((sub.poolMembers || []).map((m) => [m.memberId, m]));
        const nextMembers = Array.isArray(agent.memberStates)
          ? agent.memberStates.map((m) => {
              const pm = memberById.get(m?.memberId);
              if (!pm) return m;
              return {
                ...m,
                windowBound: pm.windowBound,
                boundNodeId: pm.boundNodeId,
                boundHostId: pm.boundHostId,
              };
            })
          : agent.memberStates;
        return {
          ...agent,
          windowBound: sub.windowBound,
          boundNodeId: sub.boundNodeId,
          boundHostId: sub.boundHostId,
          memberStates: nextMembers,
        };
      });
    }
  }

  return {
    ...uiState,
    localNodeId,
    centerNodeId,
    centerHostId,
    controlNodeId: centerNodeId,
    config: {
      ...rawCfg,
      subscriptions: projectedSubs,
    },
    agentStates: nextAgentStates,
  };
}
