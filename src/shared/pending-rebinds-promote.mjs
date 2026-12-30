import { bindConversation } from './config.mjs';
import { isTrustedPeerRevoked } from './db/cluster-state.mjs';
import { getConfigPath } from './paths.mjs';
import { assertNoPerRoleDisplacement, checkPerRoleOverwrite } from './role-bind-guard.mjs';
import { resolveSubscriptionScopeKey } from './scope-key.mjs';
import {
  buildScopePatchForPendingRecord,
  commitBindConfigAndKv,
  computeNormalizedBindTarget,
  createKvTarget,
  deletePendingRebind,
  emitOutcomeSignalAndEvents,
  getPendingRebind,
  getPendingRebindsMap,
  isBindingTargetBusy,
  isPlainObject,
  loadConfigForBind,
  resolveConn,
  runWithOptionalConfigLock,
} from './pending-rebinds-store.mjs';

/**
 * Check if a pending `bound` target points to a revoked remote peer and prune it immediately.
 */
export function pruneIfTargetNodeRevoked({
  dbTarget,
  sqlConn,
  isBoundPending,
  pendingTargetNodeId,
  cleanCenterNodeId,
  subscriptionId,
  memberId,
  expectedRevision,
  role = '',
  scopeKey = '',
  windowMode = 'bound',
  hostId = '',
  nowMs = Date.now(),
  force = false,
}) {
  if (
    !force &&
    (!isBoundPending ||
      !pendingTargetNodeId ||
      pendingTargetNodeId === cleanCenterNodeId ||
      !isTrustedPeerRevoked(sqlConn, pendingTargetNodeId))
  ) {
    return null;
  }
  const del = deletePendingRebind(dbTarget, {
    subscriptionId,
    memberId,
    expectedRevision,
    nowMs,
  });
  return {
    promoted: false,
    deferred: false,
    pruned: true,
    deleted: del.deleted,
    reason: 'target_node_revoked',
    subscriptionId,
    memberId,
    revision: Number(expectedRevision || 0),
    role,
    scopeKey,
    windowMode,
    nodeId: pendingTargetNodeId,
    hostId,
  };
}

export function buildRevokedTargetTxGuard({ sqlConn, isBoundPending, cleanCenterNodeId }) {
  if (!isBoundPending) return null;
  return ({ existing, effectiveNodeId }) =>
    effectiveNodeId &&
    effectiveNodeId !== cleanCenterNodeId &&
    isTrustedPeerRevoked(sqlConn, effectiveNodeId)
      ? { busyInTx: true, busyReason: 'target_node_revoked', existingPending: existing }
      : null;
}

export function emitPrunedPendingRebindEvent({ kvTarget, events, lockRes }) {
  if (!lockRes?.scopeKey) return;
  emitOutcomeSignalAndEvents({
    kvTarget,
    events,
    emitSignal: false,
    scopeKey: lockRes.scopeKey,
    subscriptionId: lockRes.subscriptionId,
    memberId: lockRes.memberId || '',
    windowMode: lockRes.windowMode || '',
    nodeId: lockRes.nodeId || '',
    hostId: lockRes.hostId || '',
    extra: {
      cancelled: true,
      pruned: true,
      reason: lockRes.reason || '',
      ...(lockRes.revision > 0 ? { revision: lockRes.revision } : {}),
    },
  });
}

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
  shouldAbort = null,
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
    if (typeof shouldAbort === 'function' && shouldAbort()) {
      return { promoted: false, deferred: false, aborted: true, reason: 'aborted' };
    }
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
      const del = deletePendingRebind(dbTarget, {
        subscriptionId: cleanSubId,
        memberId: cleanMemberId,
        expectedRevision: pendingRebind.revision,
        nowMs,
      });
      return {
        promoted: false,
        deferred: false,
        pruned: true,
        deleted: del.deleted,
        reason: 'target_missing_or_disabled',
        subscriptionId: cleanSubId,
        memberId: cleanMemberId,
        revision: Number(pendingRebind.revision || 0),
        role: existingSub?.role || '',
        scopeKey: existingSub ? resolveSubscriptionScopeKey(existingSub) : '',
      };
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
        healedRevision: Number(pendingRebind.revision || 0),
        pendingRebind: null,
        subscription: existingSub,
        role: existingSub.role || '',
        resolvedMemberId,
        targetScopeKey,
        scopeKey: targetScopeKey,
        effectiveNodeId: norm.targetNodeId,
        effectiveHostId: norm.targetHostId,
        effectiveWindowMode: norm.effectiveWindowMode,
      };
    }

    const overwriteCheck = checkPerRoleOverwrite({
      existingSub,
      existingMember,
      windowMode: norm.effectiveWindowMode,
      conversationId: norm.cleanConvId,
      targetNodeId: norm.targetNodeId,
      targetHostId: norm.targetHostId,
      callerNodeId: cleanCenterNodeId,
      centerNodeId: cleanCenterNodeId,
      centerHostId: cleanCenterHostId,
    });
    let blockedByPerRoleGuard = overwriteCheck.blocked;
    if (!blockedByPerRoleGuard && !norm.isClearingMode && norm.cleanConvId) {
      try {
        assertNoPerRoleDisplacement(currentCfg.subscriptions, {
          targetSubId: existingSub.id,
          targetMemberId: resolvedMemberId,
          conversationId: norm.cleanConvId,
          nodeId: norm.targetNodeId,
          hostId: norm.targetHostId,
          centerNodeId: cleanCenterNodeId,
          centerHostId: cleanCenterHostId,
          callerNodeId: cleanCenterNodeId,
        });
      } catch (err) {
        if (err?.code === 'ROLE_ALREADY_BOUND') {
          blockedByPerRoleGuard = true;
        } else {
          throw err;
        }
      }
    }
    if (blockedByPerRoleGuard) {
      const del = deletePendingRebind(dbTarget, {
        subscriptionId: existingSub.id,
        memberId: resolvedMemberId,
        expectedRevision: pendingRebind.revision,
        nowMs: lockNowMs,
      });
      return {
        promoted: false,
        deferred: false,
        pruned: true,
        deleted: del.deleted,
        reason: 'role_already_bound',
        subscriptionId: existingSub.id,
        memberId: resolvedMemberId,
        revision: Number(pendingRebind.revision || 0),
        role: existingSub.role || '',
        scopeKey: targetScopeKey,
      };
    }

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
      nowMs: lockNowMs,
    });
    if (revokedPruned) return revokedPruned;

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

    const scopePatch = buildScopePatchForPendingRecord(
      pendingRebind,
      existingSub,
      existingMember,
      cleanCenterNodeId,
      cleanCenterHostId
    );
    const dryBound = bindConversation(currentCfg, {
      subscriptionId: existingSub.id,
      memberId: resolvedMemberId,
      conversationId: norm.cleanConvId,
      windowMode: pendingRebind.windowMode || 'bound',
      ...(pendingRebind.model !== undefined ? { model: pendingRebind.model } : {}),
      ...(Array.isArray(pendingRebind.fallbackModels)
        ? { fallbackModels: pendingRebind.fallbackModels }
        : {}),
      ...scopePatch,
      centerNodeId: cleanCenterNodeId,
      centerHostId: cleanCenterHostId,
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

    if (typeof shouldAbort === 'function' && shouldAbort()) {
      return { promoted: false, deferred: false, aborted: true, reason: 'aborted' };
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
      scopePatch,
      fallbackNodeId: norm.targetNodeId,
      fallbackHostId: norm.targetHostId,
      cleanCenterNodeId,
      cleanCenterHostId,
      expectedPendingRevision: pendingRebind.revision,
      recheckBusyInTx: true,
      busyCheckArgs,
      displacedBusyChecks,
      beforeCommitInTx: buildRevokedTargetTxGuard({ sqlConn, isBoundPending, cleanCenterNodeId }),
      lockNowMs,
    });

    if (committed.busyInTx) {
      if (committed.busyReason === 'target_node_revoked') {
        const targetPending = committed.existingPending || pendingRebind;
        return pruneIfTargetNodeRevoked({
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
        });
      }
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
      promotedRevision: Number(pendingRebind.revision || committed.clearedPendingRevision || 0),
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
      extra: {
        noop: true,
        healed: true,
        ...(lockRes.healedRevision > 0 ? { revision: lockRes.healedRevision } : {}),
      },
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
      extra: {
        promoted: true,
        ...(lockRes.promotedRevision > 0 ? { revision: lockRes.promotedRevision } : {}),
      },
      displaced: lockRes.nextBound.displaced || [],
      subScopeById: lockRes.subScopeById,
    });
  } else if (lockRes.pruned && lockRes.deleted !== false && lockRes.scopeKey) {
    emitPrunedPendingRebindEvent({ kvTarget, events, lockRes });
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
        revision: lockRes.promotedRevision || 0,
        role: lockRes.nextBound.subscription.role || '',
        scopeKey: lockRes.targetScopeKey || '',
        effectiveNodeId: lockRes.effectiveNodeId,
        effectiveHostId: lockRes.effectiveHostId,
      }
    : lockRes;
}

/**
 * Sweep `pending_rebinds` and atomically promote any entry whose target and displaced
 * target are idle under the caller's liveness snapshot and SQLite occupancy state.
 */
export async function promoteReadyPendingRebinds({
  db = null,
  conn = null,
  cfg = null,
  configPath = '',
  centerNodeId = '',
  centerHostId = '',
  livenessProbe = 'none',
  livenessAvailable = true,
  localConversations = [],
  events = null,
  nowMs = Date.now(),
  emitSignal = true,
  dataDir = '',
  scopeKeys = null,
  onControlSettled = null,
  shouldAbort = null,
} = {}) {
  const dbTarget = db || conn;
  if (!dbTarget) {
    return { promoted: [], deferred: [], healed: [], pruned: [], controlSettled: false };
  }
  const map = getPendingRebindsMap(dbTarget);
  const entries = Object.values(map)
    .filter((entry) => entry && typeof entry === 'object' && entry.subscriptionId)
    .sort(
      (a, b) =>
        Number(a.requestedAtMs || 0) - Number(b.requestedAtMs || 0) ||
        String(a.subscriptionId || '').localeCompare(String(b.subscriptionId || '')) ||
        String(a.memberId || '').localeCompare(String(b.memberId || ''))
    );

  if (entries.length === 0) {
    return { promoted: [], deferred: [], healed: [], pruned: [], controlSettled: false };
  }

  const scopeFilter =
    scopeKeys instanceof Set
      ? scopeKeys
      : Array.isArray(scopeKeys)
        ? new Set(scopeKeys.map((s) => String(s || '').trim()).filter(Boolean))
        : null;

  const promoted = [];
  const deferred = [];
  const healed = [];
  const pruned = [];
  const settledControlEvents = [];

  for (const entry of entries) {
    if (typeof shouldAbort === 'function' && shouldAbort()) {
      break;
    }
    const entryScope = String(entry.scopeKey || '').trim();
    if (scopeFilter && scopeFilter.size > 0 && entryScope && !scopeFilter.has(entryScope)) {
      continue;
    }
    let res;
    try {
      res = await promotePendingRebind({
        db,
        conn,
        cfg,
        configPath,
        subscriptionId: entry.subscriptionId,
        memberId: entry.memberId || '',
        expectedRevision: entry.revision,
        centerNodeId,
        centerHostId,
        livenessProbe,
        livenessAvailable,
        localConversations,
        events,
        nowMs,
        emitSignal,
        dataDir,
        shouldAbort,
      });
    } catch (err) {
      console.warn(
        `[pending-rebinds] promotePendingRebind failed for ${entry.subscriptionId}:${entry.memberId || ''}:`,
        err?.message || err
      );
      continue;
    }
    if (res?.aborted) {
      break;
    }
    if (res?.promoted) {
      promoted.push(res);
      if (res.role === 'control') {
        settledControlEvents.push({
          action: 'promoted',
          subscriptionId: res.subscriptionId,
          memberId: res.memberId || '',
          scopeKey: res.scopeKey || entryScope,
          role: 'control',
        });
      }
    } else if (res?.healed) {
      healed.push(res);
      if (res.role === 'control') {
        settledControlEvents.push({
          action: 'healed',
          subscriptionId: entry.subscriptionId,
          memberId: res.resolvedMemberId || '',
          scopeKey: res.scopeKey || entryScope,
          role: 'control',
        });
      }
    } else if (res?.pruned && res?.deleted !== false) {
      pruned.push(res);
      if (res.role === 'control') {
        settledControlEvents.push({
          action: 'pruned',
          subscriptionId: entry.subscriptionId,
          memberId: entry.memberId || '',
          scopeKey: res.scopeKey || entryScope,
          role: 'control',
        });
      }
    } else if (res?.deferred) {
      deferred.push(res);
    }
  }

  if (
    settledControlEvents.length > 0 &&
    typeof onControlSettled === 'function' &&
    !(typeof shouldAbort === 'function' && shouldAbort())
  ) {
    for (const evt of settledControlEvents) {
      await onControlSettled(evt);
    }
  }

  return {
    promoted,
    deferred,
    healed,
    pruned,
    controlSettled: settledControlEvents.length > 0,
  };
}
