import { bindConversation } from './config.mjs';
import { getConfigPath } from './paths.mjs';
import { resolveSubscriptionScopeKey } from './scope-key.mjs';
import {
  commitBindConfigAndKv,
  computeNormalizedBindTarget,
  createKvTarget,
  deletePendingRebind,
  emitOutcomeSignalAndEvents,
  getPendingRebind,
  isBindingTargetBusy,
  loadConfigForBind,
  resolveConn,
  runWithOptionalConfigLock,
} from './pending-rebinds-store.mjs';

/**
 * Attempt to promote a queued `pending_rebinds` entry to an active binding once both
 * the target and any conflicting displaced target are idle.
 */
export async function promotePendingRebind({
  db = null,
  conn = null,
  cfg = null,
  configPath = '',
  subscriptionId,
  memberId = '',
  expectedRevision = undefined,
  centerNodeId = '',
  centerHostId = '',
  livenessProbe = 'none',
  livenessAvailable = true,
  localConversations = [],
  events = null,
  nowMs = Date.now(),
  emitSignal = true,
  dataDir = '',
} = {}) {
  const dbTarget = db || conn;
  const sqlConn = resolveConn(dbTarget);
  const kvTarget = createKvTarget(dbTarget);
  const cleanSubId = String(subscriptionId || '').trim();
  const cleanMemberId = String(memberId || '').trim();
  const targetConfigPath = configPath === undefined ? getConfigPath() : String(configPath || '').trim();
  const cleanCenterNodeId =
    String(centerNodeId || '').trim() ||
    String(dbTarget?.getClusterState?.()?.centerNodeId || '').trim();
  const cleanCenterHostId = String(centerHostId || '').trim();

  const lockRes = await runWithOptionalConfigLock(targetConfigPath, () => {
    const currentCfg = loadConfigForBind(targetConfigPath, cfg, { strictConfig: false });
    const subScopeById = new Map(
      (currentCfg.subscriptions || []).map((s) => [s.id, resolveSubscriptionScopeKey(s)])
    );
    const pendingRebind = getPendingRebind(dbTarget, {
      subscriptionId: cleanSubId,
      memberId: cleanMemberId,
    });
    if (!pendingRebind) {
      return { promoted: false, deferred: false, reason: 'not_found' };
    }
    if (
      expectedRevision !== undefined &&
      expectedRevision !== null &&
      Number(pendingRebind.revision) !== Number(expectedRevision)
    ) {
      return { promoted: false, deferred: false, conflict: true, reason: 'revision_mismatch' };
    }

    const existingSub = (currentCfg.subscriptions || []).find((s) => s.id === cleanSubId) || null;
    const existingMember =
      existingSub?.routeMode === 'pool'
        ? (existingSub.poolMembers || []).find((m) => m.memberId === cleanMemberId) || null
        : null;
    if (
      !existingSub ||
      existingSub.enabled === false ||
      (existingSub.routeMode === 'pool' && (!existingMember || existingMember.enabled === false))
    ) {
      deletePendingRebind(dbTarget, {
        subscriptionId: cleanSubId,
        memberId: cleanMemberId,
        expectedRevision: pendingRebind.revision,
        nowMs,
      });
      return { promoted: false, deferred: false, pruned: true, reason: 'target_missing_or_disabled' };
    }

    const resolvedMemberId = existingMember?.memberId || '';
    const targetScopeKey = resolveSubscriptionScopeKey(existingSub);
    const lockNowMs = Number(nowMs) || Date.now();

    const isBoundPending = String(pendingRebind.windowMode || 'bound').trim() === 'bound';
    const norm = computeNormalizedBindTarget({
      existingSub,
      existingMember,
      windowMode: pendingRebind.windowMode,
      conversationId: pendingRebind.targetConversationId,
      nodeId: isBoundPending
        ? String(pendingRebind.targetNodeId || cleanCenterNodeId || '').trim()
        : pendingRebind.targetNodeId || undefined,
      hostId: isBoundPending
        ? String(pendingRebind.targetHostId || cleanCenterHostId || '').trim()
        : pendingRebind.targetHostId || undefined,
      senderNodeId: pendingRebind.targetNodeId || cleanCenterNodeId,
      centerNodeId: cleanCenterNodeId,
      centerHostId: cleanCenterHostId,
      model: pendingRebind.model,
      fallbackModels: pendingRebind.fallbackModels,
    });

    if (norm.isNoop) {
      const del = deletePendingRebind(dbTarget, {
        subscriptionId: existingSub.id,
        memberId: resolvedMemberId,
        expectedRevision: pendingRebind.revision,
        nowMs: lockNowMs,
      });
      return {
        promoted: false,
        deferred: false,
        noop: true,
        healed: del.deleted,
        pendingRebind: null,
        subscription: existingSub,
        resolvedMemberId,
        targetScopeKey,
        effectiveNodeId: norm.targetNodeId,
        effectiveHostId: norm.targetHostId,
        effectiveWindowMode: norm.effectiveWindowMode,
      };
    }

    const busyCheckArgs = {
      conn: sqlConn,
      subscription: existingSub,
      member: existingMember,
      centerNodeId: cleanCenterNodeId,
      nowMs: lockNowMs,
      livenessProbe,
      livenessAvailable,
      localConversations,
    };

    if (isBindingTargetBusy(busyCheckArgs)) {
      return { promoted: false, deferred: true, reason: 'target_busy', pendingRebind };
    }

    const dryBound = bindConversation(currentCfg, {
      subscriptionId: existingSub.id,
      memberId: resolvedMemberId,
      conversationId: norm.cleanConvId,
      windowMode: pendingRebind.windowMode || 'bound',
      ...(pendingRebind.model !== undefined ? { model: pendingRebind.model } : {}),
      ...(Array.isArray(pendingRebind.fallbackModels)
        ? { fallbackModels: pendingRebind.fallbackModels }
        : {}),
      ...norm.bindScopePatch,
    });

    const displacedBusyChecks = [];
    if (pendingRebind.windowMode === 'bound' && (dryBound.displaced || []).length > 0) {
      for (const d of dryBound.displaced) {
        const dSub = (currentCfg.subscriptions || []).find((s) => s.id === d.subscriptionId) || null;
        if (!dSub) continue;
        const dMember = d.memberId
          ? (dSub.poolMembers || []).find((m) => m.memberId === d.memberId) || null
          : null;
        const dBusyArgs = {
          conn: sqlConn,
          subscription: dSub,
          member: dMember,
          centerNodeId: cleanCenterNodeId,
          nowMs: lockNowMs,
          livenessProbe,
          livenessAvailable,
          localConversations,
        };
        if (isBindingTargetBusy(dBusyArgs)) {
          return {
            promoted: false,
            deferred: true,
            reason: 'displaced_target_busy',
            displacedTarget: d,
            pendingRebind,
          };
        }
        displacedBusyChecks.push({ target: d, busyCheckArgs: dBusyArgs });
      }
    }

    const committed = commitBindConfigAndKv({
      dbTarget,
      kvTarget,
      currentCfg,
      targetConfigPath,
      subscriptionId: existingSub.id,
      memberId: resolvedMemberId,
      conversationId: norm.cleanConvId,
      windowMode: pendingRebind.windowMode || 'bound',
      model: pendingRebind.model,
      fallbackModels: Array.isArray(pendingRebind.fallbackModels) ? pendingRebind.fallbackModels : undefined,
      scopePatch: norm.bindScopePatch,
      fallbackNodeId: String(pendingRebind.targetNodeId || '').trim(),
      fallbackHostId: String(pendingRebind.targetHostId || '').trim(),
      cleanCenterNodeId,
      cleanCenterHostId,
      expectedPendingRevision: pendingRebind.revision,
      recheckBusyInTx: true,
      busyCheckArgs,
      displacedBusyChecks,
      lockNowMs,
    });

    if (committed.busyInTx) {
      return {
        promoted: false,
        deferred: true,
        reason: committed.busyReason || 'target_busy',
        ...(committed.displacedTarget ? { displacedTarget: committed.displacedTarget } : {}),
        pendingRebind: committed.existingPending || pendingRebind,
      };
    }

    return {
      promoted: true,
      deferred: false,
      ...committed,
      targetScopeKey,
      subScopeById,
    };
  });

  if (lockRes.healed && lockRes.targetScopeKey) {
    emitOutcomeSignalAndEvents({
      kvTarget,
      events,
      emitSignal: false,
      scopeKey: lockRes.targetScopeKey,
      subscriptionId: lockRes.subscription.id,
      memberId: lockRes.resolvedMemberId,
      windowMode: lockRes.effectiveWindowMode,
      nodeId: lockRes.effectiveNodeId,
      hostId: lockRes.effectiveHostId,
      extra: { noop: true, healed: true },
    });
  } else if (lockRes.promoted) {
    emitOutcomeSignalAndEvents({
      kvTarget,
      events,
      emitSignal,
      dataDir,
      targetConfigPath,
      scopeKey: lockRes.targetScopeKey,
      subscriptionId: lockRes.nextBound.subscription.id,
      memberId: lockRes.resolvedMemberId,
      conversationId: lockRes.cleanConvId,
      windowMode: lockRes.effectiveWindowMode,
      nodeId: lockRes.effectiveNodeId,
      hostId: lockRes.effectiveHostId,
      extra: { promoted: true },
      displaced: lockRes.nextBound.displaced || [],
      subScopeById: lockRes.subScopeById,
    });
  }

  return lockRes.promoted
    ? {
        promoted: true,
        deferred: false,
        displaced: lockRes.nextBound.displaced || [],
        lastBindEvent: lockRes.lastBindEvent,
        pendingRebind: null,
        subscriptionId: lockRes.nextBound.subscription.id,
        memberId: lockRes.resolvedMemberId,
      }
    : lockRes;
}
