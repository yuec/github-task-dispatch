import { normalizeConversationId } from '../config.mjs';
import { countActiveOccupancyForMember, countActiveOccupancyForSubscription } from '../db/layer2-subscriptions.mjs';
import {
  buildRevokedTargetTxGuard,
  emitPrunedPendingRebindEvent,
  promotePendingRebind,
  promoteReadyPendingRebinds,
  pruneIfTargetNodeRevoked,
} from '../pending-rebinds-promote.mjs';
import {
  PENDING_REBINDS_KV_KEY,
  allocateNextPendingRevisionInTx,
  assertPendingRevisionMatches,
  buildPendingRebindBucketKey,
  buildScopePatchForPendingRecord,
  commitBindConfigAndKv,
  computeNormalizedBindTarget,
  deletePendingRebind,
  emitOutcomeSignalAndEvents,
  getPendingRebind,
  getPendingRebindsMap,
  isBindingTargetBusy,
  isPlainObject,
  listPendingRebindsForScope,
  loadConfigForBind,
  loadValidatedSubAndMember,
  makePendingRebindError,
  projectSanitizedPendingRebinds,
  pruneOrphanPendingRebindsForSubscription,
  recordHighWaterRevisionInTx,
  resolveBindContext,
  runImmediateKvTx,
  runWithOptionalConfigLock,
  sanitizePendingRebindRecord,
} from '../pending-rebinds-store.mjs';
import {
  assertNoPerRoleDisplacement,
  isControlProtectedFromActor,
  isControlUnbind,
  isPerRoleOverwriteBlocked,
  isResetToCenterEphemeralUnbind,
} from '../role-bind-guard.mjs';
import {
  getIdentifyNonceResult,
  normalizeHostAdapter,
  normalizeIdentifyNonce,
  recordBindEvent,
  recordIdentifyNonce,
} from './handshake-store.mjs';

export {
  PENDING_REBINDS_KV_KEY,
  buildPendingRebindBucketKey,
  deletePendingRebind,
  getPendingRebind,
  getPendingRebindsMap,
  isBindingTargetBusy,
  listPendingRebindsForScope,
  projectSanitizedPendingRebinds,
  promotePendingRebind,
  promoteReadyPendingRebinds,
  pruneOrphanPendingRebindsForSubscription,
  sanitizePendingRebindRecord,
};

/**
 * Shared CAS + SQLite BEGIN IMMEDIATE binding entry point used by Control routes,
 * UI actions, and CLI/MCP `opBindConversation`. Queues into `pending_rebinds` when busy.
 */
export async function executeBindWithPendingRebind({
  db = null,
  conn = null,
  cfg = null,
  configPath = '',
  strictConfig = false,
  subscriptionId,
  memberId = '',
  conversationId = '',
  windowMode = '',
  model,
  fallbackModels,
  hostProjectId = '',
  nodeId,
  hostId,
  host = '',
  senderNodeId = '',
  centerNodeId = '',
  centerHostId = '',
  requestedByNodeId = '',
  requestedByHostId = '',
  nonce = '',
  allowNonce = false,
  omitWorkspaceFields = true,
  livenessProbe = 'none',
  livenessAvailable = true,
  localConversations = [],
  expectedRevision = undefined,
  beforeBusyCheck = null,
  reason = '',
  events = null,
  emitSignal = true,
  dataDir = '',
} = {}) {
  const {
    dbTarget,
    sqlConn,
    kvTarget,
    cleanSubId,
    targetConfigPath,
    cleanCenterNodeId,
    actorNodeId,
  } = resolveBindContext({ db, conn, configPath, subscriptionId, centerNodeId, senderNodeId });
  if (!cleanSubId) {
    throw makePendingRebindError(400, 'INVALID_SUBSCRIPTION_ID', 'subscriptionId is required');
  }
  const cleanNonce = allowNonce ? normalizeIdentifyNonce(nonce) : '';
  const cleanHost = normalizeHostAdapter(host);
  const cleanCenterHostId = String(centerHostId || '').trim();

  const lockResult = await runWithOptionalConfigLock(targetConfigPath, () => {
    const currentCfg = loadConfigForBind(targetConfigPath, cfg, { strictConfig });
    const {
      subScopeById,
      existingSub,
      existingMember,
      resolvedMemberId,
      targetScopeKey,
    } = loadValidatedSubAndMember(currentCfg, cleanSubId, memberId, actorNodeId, cleanCenterNodeId, {
      skipControlProtection: true,
    });

    const norm = computeNormalizedBindTarget({
      existingSub,
      existingMember,
      windowMode,
      conversationId,
      nodeId,
      hostId,
      senderNodeId: actorNodeId,
      centerNodeId: cleanCenterNodeId,
      centerHostId: cleanCenterHostId,
      model,
      fallbackModels,
    });

    isPerRoleOverwriteBlocked({
      existingSub,
      existingMember,
      windowMode: norm.effectiveWindowMode,
      conversationId: norm.cleanConvId,
      targetNodeId: norm.targetNodeId,
      targetHostId: norm.targetHostId,
      callerNodeId: actorNodeId,
      centerNodeId: cleanCenterNodeId,
      centerHostId: cleanCenterHostId,
    });

    if (
      norm.effectiveWindowMode !== 'unbind' &&
      isControlProtectedFromActor(existingSub, actorNodeId, cleanCenterNodeId)
    ) {
      throw makePendingRebindError(403, 'CONTROL_ROLE_PROTECTED', 'Control role is bound to another node');
    }

    const lockNowMs = Date.now();
    const effectiveActorNode = actorNodeId || norm.targetNodeId || cleanCenterNodeId;
    const ctrlUnbind = isControlUnbind(existingSub, existingMember, norm.effectiveWindowMode);
    const resetEphemeralUnbind = isResetToCenterEphemeralUnbind(existingSub, existingMember, norm.effectiveWindowMode);
    const eventOwnerNode = ctrlUnbind ? '' : resetEphemeralUnbind ? norm.targetNodeId : norm.targetNodeId || cleanCenterNodeId;

    if (cleanNonce) {
      const existingNonce = getIdentifyNonceResult(kvTarget, cleanNonce, { nowMs: lockNowMs });
      if (existingNonce && String(existingNonce.nodeId || '').trim() !== effectiveActorNode) {
        throw makePendingRebindError(409, 'NONCE_OWNERSHIP_CONFLICT', 'Identify nonce is already owned by another node');
      }
    }

    const bucketKey = buildPendingRebindBucketKey(existingSub.id, resolvedMemberId);
    assertPendingRevisionMatches(
      getPendingRebind(dbTarget, { subscriptionId: existingSub.id, memberId: resolvedMemberId }),
      expectedRevision
    );

    if (norm.isNoop) {
      const { clearedPending, clearedPendingRevision, lastBindEvent } = runImmediateKvTx(dbTarget, ({ getKv: txGetKv, setKv: txSetKv }) => {
        const prevMap = txGetKv(PENDING_REBINDS_KV_KEY, {});
        const map = isPlainObject(prevMap) ? prevMap : {};
        const existingPending = isPlainObject(map[bucketKey]) ? map[bucketKey] : null;
        assertPendingRevisionMatches(existingPending, expectedRevision);
        let cleared = false;
        let clearedRev = 0;
        if (existingPending) {
          const nextMap = { ...map };
          delete nextMap[bucketKey];
          txSetKv(PENDING_REBINDS_KV_KEY, nextMap, lockNowMs);
          recordHighWaterRevisionInTx(txGetKv, txSetKv, bucketKey, existingPending.revision, lockNowMs);
          cleared = true;
          clearedRev = Number(existingPending.revision || 0);
        }
        const bindEvt = recordBindEvent(
          kvTarget,
          {
            subscriptionId: existingSub.id,
            memberId: resolvedMemberId,
            conversationId: norm.cleanConvId,
            windowMode: norm.effectiveWindowMode,
            host: cleanHost || normalizeHostAdapter(norm.targetHostId),
            hostId: norm.targetHostId,
            nodeId: eventOwnerNode,
            noop: true,
          },
          { nowMs: lockNowMs }
        );
        if (cleanNonce && norm.effectiveWindowMode === 'bound') {
          recordIdentifyNonce(
            kvTarget,
            cleanNonce,
            { conversationId: norm.cleanConvId, hostId: norm.targetHostId, nodeId: effectiveActorNode },
            { nowMs: lockNowMs, ownerNodeId: effectiveActorNode, enforceOwnership: true, omitWorkspaceFields }
          );
        }
        return { clearedPending: cleared, clearedPendingRevision: clearedRev, lastBindEvent: bindEvt };
      });
      return {
        pending: false,
        noop: true,
        clearedPending,
        clearedPendingRevision,
        pendingRebind: null,
        subscription: existingSub,
        member: existingMember,
        resolvedMemberId,
        targetScopeKey,
        subScopeById,
        displaced: [],
        lastBindEvent,
        nowMs: lockNowMs,
        effectiveHostId: norm.targetHostId,
        effectiveNodeId: norm.targetNodeId,
        effectiveWindowMode: norm.effectiveWindowMode,
        windowMode: norm.effectiveWindowMode,
        cleanConvId: norm.cleanConvId,
        config: currentCfg,
      };
    }

    if (!norm.isClearingMode && norm.cleanConvId) {
      assertNoPerRoleDisplacement(currentCfg.subscriptions, {
        targetSubId: existingSub.id,
        targetMemberId: resolvedMemberId,
        conversationId: norm.cleanConvId,
        nodeId: norm.targetNodeId,
        hostId: norm.targetHostId,
        centerNodeId: cleanCenterNodeId,
        centerHostId: cleanCenterHostId,
        callerNodeId: actorNodeId,
      });
    }

    const beforeBusyCheckResult =
      typeof beforeBusyCheck === 'function'
        ? beforeBusyCheck({
            scopeKey: targetScopeKey,
            subscription: existingSub,
            member: existingMember,
            nowMs: lockNowMs,
          })
        : null;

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

    const queuePendingInTx = () => {
      const pendingRecord = runImmediateKvTx(dbTarget, ({ getKv: txGetKv, setKv: txSetKv }) => {
        const prevMap = txGetKv(PENDING_REBINDS_KV_KEY, {});
        const map = isPlainObject(prevMap) ? prevMap : {};
        const existingPending = isPlainObject(map[bucketKey]) ? map[bucketKey] : null;
        assertPendingRevisionMatches(existingPending, expectedRevision);
        const revision = allocateNextPendingRevisionInTx(txGetKv, txSetKv, bucketKey, existingPending, lockNowMs);
        const rec = {
          subscriptionId: existingSub.id,
          memberId: resolvedMemberId,
          scopeKey: targetScopeKey,
          targetNodeId: norm.targetNodeId,
          targetHostId: norm.targetHostId,
          targetConversationId: norm.cleanConvId,
          windowMode: norm.effectiveWindowMode,
          ...(norm.hasModel ? { model: norm.cleanModel } : {}),
          ...(norm.hasFallbackModels ? { fallbackModels: norm.cleanFallbackModels } : {}),
          requestedByNodeId: String(requestedByNodeId || effectiveActorNode || '').trim(),
          requestedByHostId: String(requestedByHostId || norm.targetHostId || '').trim(),
          requestedAtMs: lockNowMs,
          revision,
          reason: String(reason || '').trim(),
        };
        txSetKv(PENDING_REBINDS_KV_KEY, { ...map, [bucketKey]: rec }, lockNowMs);
        if (cleanNonce && norm.effectiveWindowMode === 'bound') {
          recordIdentifyNonce(
            kvTarget,
            cleanNonce,
            { conversationId: norm.cleanConvId, hostId: norm.targetHostId, nodeId: effectiveActorNode },
            { nowMs: lockNowMs, ownerNodeId: effectiveActorNode, enforceOwnership: true, omitWorkspaceFields }
          );
        }
        return rec;
      });
      return {
        pending: true,
        noop: false,
        clearedPending: false,
        pendingRebind: pendingRecord,
        subscription: existingSub,
        member: existingMember,
        resolvedMemberId,
        targetScopeKey,
        subScopeById,
        displaced: [],
        lastBindEvent: null,
        nowMs: lockNowMs,
        effectiveHostId: norm.targetHostId,
        effectiveNodeId: norm.targetNodeId,
        effectiveWindowMode: norm.effectiveWindowMode,
        windowMode: norm.effectiveWindowMode,
        cleanConvId: norm.cleanConvId,
        config: currentCfg,
        beforeBusyCheckResult,
      };
    };

    if (isBindingTargetBusy(busyCheckArgs)) {
      return queuePendingInTx();
    }

    const committed = commitBindConfigAndKv({
      dbTarget,
      kvTarget,
      currentCfg,
      targetConfigPath,
      subscriptionId: existingSub.id,
      memberId: resolvedMemberId,
      conversationId: norm.cleanConvId,
      windowMode: norm.effectiveWindowMode,
      model: norm.hasModel ? norm.cleanModel : undefined,
      fallbackModels: norm.hasFallbackModels ? norm.cleanFallbackModels : undefined,
      hostProjectId,
      scopePatch: norm.bindScopePatch,
      cleanHost,
      fallbackNodeId: norm.targetNodeId,
      fallbackHostId: norm.targetHostId,
      cleanCenterNodeId,
      cleanCenterHostId,
      callerNodeId: actorNodeId,
      expectedPendingRevision: expectedRevision,
      recheckBusyInTx: true,
      busyCheckArgs,
      cleanNonce,
      nonceOwnerNodeId: effectiveActorNode,
      omitWorkspaceFields,
      lockNowMs,
    });

    if (committed.busyInTx) {
      return queuePendingInTx();
    }

    return {
      pending: false,
      noop: false,
      clearedPending: Boolean(committed.clearedPendingRevision > 0),
      clearedPendingRevision: committed.clearedPendingRevision || 0,
      pendingRebind: null,
      subscription: committed.nextBound.subscription,
      member: committed.nextBound.member || null,
      resolvedMemberId: committed.resolvedMemberId,
      targetScopeKey,
      subScopeById,
      displaced: committed.nextBound.displaced || [],
      lastBindEvent: committed.lastBindEvent,
      nowMs: lockNowMs,
      effectiveHostId: committed.effectiveHostId,
      effectiveNodeId: committed.effectiveNodeId,
      effectiveWindowMode: committed.effectiveWindowMode,
      windowMode: committed.effectiveWindowMode,
      cleanConvId: committed.cleanConvId,
      config: committed.savedCfg,
      beforeBusyCheckResult,
    };
  });

  if (lockResult.pending || !lockResult.noop || lockResult.clearedPending) {
    emitOutcomeSignalAndEvents({
      kvTarget,
      events,
      emitSignal,
      dataDir,
      targetConfigPath,
      scopeKey: lockResult.targetScopeKey,
      subscriptionId: lockResult.subscription.id,
      memberId: lockResult.resolvedMemberId,
      conversationId: lockResult.cleanConvId,
      nonce: cleanNonce,
      windowMode: lockResult.effectiveWindowMode,
      nodeId: lockResult.effectiveNodeId,
      hostId: lockResult.effectiveHostId,
      extra: lockResult.pending
        ? { pending: true, revision: lockResult.pendingRebind.revision }
        : lockResult.noop
          ? {
              noop: true,
              ...(lockResult.clearedPendingRevision > 0
                ? { clearedRevision: lockResult.clearedPendingRevision }
                : {}),
            }
          : lockResult.clearedPendingRevision > 0
            ? { clearedRevision: lockResult.clearedPendingRevision }
            : {},
      displaced: lockResult.pending || lockResult.noop ? [] : lockResult.displaced,
      subScopeById: lockResult.subScopeById,
    });
  }

  return { ok: true, ...lockResult };
}

export async function cancelPendingRebind({
  db = null,
  conn = null,
  cfg = null,
  configPath = '',
  strictConfig = false,
  subscriptionId,
  memberId = '',
  senderNodeId = '',
  centerNodeId = '',
  expectedRevision = undefined,
  events = null,
  emitSignal = true,
  dataDir = '',
} = {}) {
  const {
    dbTarget,
    kvTarget,
    cleanSubId,
    targetConfigPath,
    cleanCenterNodeId,
    actorNodeId,
  } = resolveBindContext({ db, conn, configPath, subscriptionId, centerNodeId, senderNodeId });
  if (!cleanSubId) {
    throw makePendingRebindError(400, 'INVALID_SUBSCRIPTION_ID', 'subscriptionId is required');
  }

  const res = await runWithOptionalConfigLock(targetConfigPath, () => {
    const currentCfg = loadConfigForBind(targetConfigPath, cfg, { strictConfig });
    const { existingSub, existingMember, resolvedMemberId, targetScopeKey } = loadValidatedSubAndMember(
      currentCfg,
      cleanSubId,
      memberId,
      actorNodeId,
      cleanCenterNodeId,
      { skipControlProtection: true }
    );
    const existingPending = getPendingRebind(dbTarget, {
      subscriptionId: existingSub.id,
      memberId: resolvedMemberId,
    });
    if (
      isControlProtectedFromActor(existingSub, actorNodeId, cleanCenterNodeId) &&
      existingPending?.windowMode !== 'unbind'
    ) {
      throw makePendingRebindError(403, 'CONTROL_ROLE_PROTECTED', 'Control role is bound to another node');
    }
    const del = deletePendingRebind(dbTarget, {
      subscriptionId: existingSub.id,
      memberId: resolvedMemberId,
      expectedRevision,
      nowMs: Date.now(),
    });
    if (del.conflict) {
      throw makePendingRebindError(409, 'PENDING_REBIND_CONFLICT', 'Pending rebind revision conflict');
    }
    return {
      subscription: existingSub,
      member: existingMember,
      resolvedMemberId,
      scopeKey: targetScopeKey,
      cancelled: del.deleted,
      previous: del.previous,
    };
  });

  if (res.cancelled) {
    emitOutcomeSignalAndEvents({
      kvTarget,
      events,
      emitSignal,
      dataDir,
      targetConfigPath,
      scopeKey: res.scopeKey,
      subscriptionId: res.subscription.id,
      memberId: res.resolvedMemberId,
      conversationId: '',
      windowMode: res.member?.windowMode || res.subscription.routeMode,
      nodeId: res.previous?.targetNodeId || cleanCenterNodeId,
      hostId: res.previous?.targetHostId || '',
      extra: {
        cancelled: true,
        ...(Number(res.previous?.revision || 0) > 0 ? { revision: Number(res.previous.revision) } : {}),
      },
    });
  }

  return {
    ok: true,
    proto: 1,
    action: 'cancel',
    cancelled: res.cancelled,
    subscriptionId: res.subscription.id,
    memberId: res.resolvedMemberId,
    role: res.subscription.role || '',
    scopeKey: res.scopeKey,
    pendingRebind: null,
  };
}

export async function applyPendingRebind({
  db = null,
  conn = null,
  cfg = null,
  configPath = '',
  strictConfig = false,
  subscriptionId,
  memberId = '',
  senderNodeId = '',
  centerNodeId = '',
  centerHostId = '',
  expectedRevision = undefined,
  livenessProbe = 'none',
  livenessAvailable = true,
  localConversations = [],
  beforeBusyCheck = null,
  events = null,
  nowMs = Date.now(),
  emitSignal = true,
  dataDir = '',
} = {}) {
  const {
    dbTarget,
    sqlConn,
    kvTarget,
    cleanSubId,
    targetConfigPath,
    cleanCenterNodeId,
    actorNodeId,
  } = resolveBindContext({ db, conn, configPath, subscriptionId, centerNodeId, senderNodeId });
  if (!cleanSubId) {
    throw makePendingRebindError(400, 'INVALID_SUBSCRIPTION_ID', 'subscriptionId is required');
  }
  const cleanCenterHostId = String(centerHostId || '').trim();

  const lockRes = await runWithOptionalConfigLock(targetConfigPath, () => {
    const currentCfg = loadConfigForBind(targetConfigPath, cfg, { strictConfig });
    const {
      subScopeById,
      existingSub,
      existingMember,
      resolvedMemberId,
      targetScopeKey,
    } = loadValidatedSubAndMember(currentCfg, cleanSubId, memberId, actorNodeId, cleanCenterNodeId, {
      skipControlProtection: true,
    });
    const pendingRebind = getPendingRebind(dbTarget, {
      subscriptionId: existingSub.id,
      memberId: resolvedMemberId,
    });
    if (
      isControlProtectedFromActor(existingSub, actorNodeId, cleanCenterNodeId) &&
      pendingRebind?.windowMode !== 'unbind'
    ) {
      throw makePendingRebindError(403, 'CONTROL_ROLE_PROTECTED', 'Control role is bound to another node');
    }
    if (!pendingRebind) {
      if (expectedRevision !== undefined && expectedRevision !== null) {
        throw makePendingRebindError(409, 'PENDING_REBIND_CONFLICT', 'Pending rebind revision conflict');
      }
      throw makePendingRebindError(404, 'PENDING_REBIND_NOT_FOUND', 'No pending rebind found for target');
    }
    assertPendingRevisionMatches(pendingRebind, expectedRevision);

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
    const pendingTargetNodeId = String(norm.targetNodeId || pendingRebind.targetNodeId || '').trim();
    const revokedPruned = pruneIfTargetNodeRevoked({
      dbTarget,
      sqlConn,
      isBoundPending,
      pendingTargetNodeId,
      cleanCenterNodeId,
      subscriptionId: existingSub.id,
      memberId: resolvedMemberId,
      expectedRevision: pendingRebind.revision,
      role: existingSub.role || '',
      scopeKey: targetScopeKey,
      windowMode: norm.effectiveWindowMode,
      hostId: norm.targetHostId,
      nowMs: Number(nowMs) || Date.now(),
    });
    if (revokedPruned) return { rejectedTargetRevoked: true, ...revokedPruned };
    isPerRoleOverwriteBlocked({
      existingSub,
      existingMember,
      windowMode: norm.effectiveWindowMode,
      conversationId: norm.cleanConvId,
      targetNodeId: norm.targetNodeId,
      targetHostId: norm.targetHostId,
      callerNodeId: actorNodeId,
      centerNodeId: cleanCenterNodeId,
      centerHostId: cleanCenterHostId,
    });
    if (!norm.isClearingMode && norm.cleanConvId) {
      assertNoPerRoleDisplacement(currentCfg.subscriptions, {
        targetSubId: existingSub.id,
        targetMemberId: resolvedMemberId,
        conversationId: norm.cleanConvId,
        nodeId: norm.targetNodeId,
        hostId: norm.targetHostId,
        centerNodeId: cleanCenterNodeId,
        centerHostId: cleanCenterHostId,
        callerNodeId: actorNodeId,
      });
    }

    const lockNowMs = Number(nowMs) || Date.now();

    const beforeBusyCheckResult =
      typeof beforeBusyCheck === 'function'
        ? beforeBusyCheck({
            scopeKey: targetScopeKey,
            subscription: existingSub,
            member: existingMember,
            nowMs: lockNowMs,
          })
        : null;
    const activeOccupancyCount = sqlConn
      ? existingSub.routeMode === 'pool'
        ? countActiveOccupancyForMember(sqlConn, resolvedMemberId, lockNowMs, {
            subscriptionId: existingSub.id,
          })
        : countActiveOccupancyForSubscription(sqlConn, existingSub.id, lockNowMs)
      : 0;
    const stillBusy =
      activeOccupancyCount > 0 ||
      isBindingTargetBusy({
        conn: sqlConn,
        subscription: existingSub,
        member: existingMember,
        centerNodeId: cleanCenterNodeId,
        nowMs: lockNowMs,
        livenessProbe,
        livenessAvailable,
        localConversations,
      });

    const isClearing = pendingRebind.windowMode === 'ephemeral' || pendingRebind.windowMode === 'unbind';
    const cleanConvId = isClearing ? '' : normalizeConversationId(pendingRebind.targetConversationId);
    const committed = commitBindConfigAndKv({
      dbTarget,
      kvTarget,
      currentCfg,
      targetConfigPath,
      subscriptionId: existingSub.id,
      memberId: resolvedMemberId,
      conversationId: cleanConvId,
      windowMode: pendingRebind.windowMode || 'bound',
      model: pendingRebind.model,
      fallbackModels: Array.isArray(pendingRebind.fallbackModels) ? pendingRebind.fallbackModels : undefined,
      scopePatch: buildScopePatchForPendingRecord(pendingRebind, existingSub, existingMember, cleanCenterNodeId, cleanCenterHostId),
      fallbackNodeId: norm.targetNodeId,
      fallbackHostId: norm.targetHostId,
      cleanCenterNodeId,
      cleanCenterHostId,
      callerNodeId: actorNodeId,
      expectedPendingRevision: pendingRebind.revision,
      beforeCommitInTx: buildRevokedTargetTxGuard({ sqlConn, isBoundPending, cleanCenterNodeId }),
      lockNowMs,
    });

    if (committed.busyInTx && committed.busyReason === 'target_node_revoked') {
      const targetPending = committed.existingPending || pendingRebind;
      return {
        rejectedTargetRevoked: true,
        ...pruneIfTargetNodeRevoked({
          dbTarget,
          sqlConn,
          isBoundPending,
          pendingTargetNodeId,
          cleanCenterNodeId,
          subscriptionId: existingSub.id,
          memberId: resolvedMemberId,
          expectedRevision: targetPending.revision,
          role: existingSub.role || '',
          scopeKey: targetScopeKey,
          windowMode: norm.effectiveWindowMode,
          hostId: norm.targetHostId,
          nowMs: lockNowMs,
          force: true,
        }),
      };
    }

    return {
      ...committed,
      appliedRevision: Number(pendingRebind.revision || committed.clearedPendingRevision || 0),
      activeOccupancyCount,
      stillBusy,
      targetScopeKey,
      subScopeById,
      beforeBusyCheckResult,
    };
  });

  if (lockRes.rejectedTargetRevoked) {
    if (lockRes.deleted) emitPrunedPendingRebindEvent({ kvTarget, events, lockRes });
    throw makePendingRebindError(409, 'TARGET_NODE_REVOKED', 'Target node has been revoked and cannot be bound', {
      pruned: Boolean(lockRes.deleted),
      subscriptionId: lockRes.subscriptionId,
      memberId: lockRes.memberId,
      targetNodeId: lockRes.nodeId,
    });
  }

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
    extra: {
      applied: true,
      ...(lockRes.appliedRevision > 0 ? { revision: lockRes.appliedRevision } : {}),
    },
    displaced: lockRes.nextBound.displaced || [],
    subScopeById: lockRes.subScopeById,
  });

  return {
    ok: true,
    proto: 1,
    action: 'apply',
    applied: true,
    activeOccupancyCount: lockRes.activeOccupancyCount,
    stillBusy: lockRes.stillBusy,
    displaced: lockRes.nextBound.displaced || [],
    lastBindEvent: lockRes.lastBindEvent,
    pendingRebind: null,
    subscriptionId: lockRes.nextBound.subscription.id,
    memberId: lockRes.resolvedMemberId,
    unit: lockRes.nextBound.member?.unit || lockRes.nextBound.subscription.unit,
    windowMode: lockRes.effectiveWindowMode,
    conversationId: lockRes.cleanConvId,
    nodeId: lockRes.effectiveNodeId,
    hostId: lockRes.effectiveHostId,
    scopeKey: lockRes.targetScopeKey,
    subscription: lockRes.nextBound.subscription,
    config: lockRes.savedCfg,
    beforeBusyCheckResult: lockRes.beforeBusyCheckResult,
  };
}
