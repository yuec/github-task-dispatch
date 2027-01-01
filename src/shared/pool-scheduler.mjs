import { resolveTargetScope } from './cluster/target-binding.mjs';
import { isTrustedPeerRevoked } from './db/cluster-state.mjs';
import { normalizeLabels } from './factory-protocol.mjs';
import { getPendingRebind } from './pending-rebinds-store.mjs';
import { matchesLabelCompoundRule } from './rule-engine.mjs';
import { shouldIgnoreStaleLease } from './stale-lease-guard.mjs';

function isRevokedNodeTarget(db, targetNodeId, centerNodeId = '') {
  const cleanTarget = String(targetNodeId || '').trim();
  const cleanCenter = String(centerNodeId || '').trim();
  if (!cleanTarget || (cleanCenter && cleanTarget === cleanCenter)) return false;
  if (typeof db?.isTrustedPeerRevoked === 'function') {
    return Boolean(db.isTrustedPeerRevoked(cleanTarget));
  }
  return isTrustedPeerRevoked(db?.conn, cleanTarget);
}

function buildRevokedTargetResult({ slot, routeMode, unit, memberId = '', nodeId = '', hostId = '' }) {
  return {
    status: 'failed',
    slot,
    routeMode,
    unit,
    ...(memberId ? { memberId } : {}),
    nodeId,
    hostId,
    reason: 'target_node_revoked',
  };
}

function hasPendingRebind(db, subscriptionId, memberId = '') {
  if (typeof db?.getKv !== 'function') return false;
  return Boolean(getPendingRebind(db, { subscriptionId, memberId }));
}

function buildPendingRebindDrainingResult(db, subscription, slot, routeMode, force) {
  if (force || !hasPendingRebind(db, subscription.id, '')) return null;
  return {
    targets: [
      {
        status: 'queued_busy',
        slot,
        routeMode,
        unit: subscription.unit,
        reason: 'pending_rebind_draining',
      },
    ],
  };
}

function hasRequiredCapabilities(member, requiredCaps = []) {
  if (!Array.isArray(requiredCaps) || requiredCaps.length === 0) return true;
  const memCaps = new Set((member.capabilities || []).map((c) => c.toLowerCase()));
  return requiredCaps.every((cap) => memCaps.has(cap.toLowerCase()));
}

/**
 * Determine concrete dispatch targets for a subscription on a candidate item.
 * Handles `pool`, `per-role`, `ephemeral`, `active-pane`, and `notify-only` modes,
 * respecting active `factory:lease`, `mode:best-of-2` dual slots, and `maxConcurrent` backpressure.
 */
export function selectDispatchTargets(
  db,
  subscription,
  item,
  signals,
  { nowMs = Date.now(), slotOverride = '', force = false, repoSubs = [] } = {}
) {
  const mode = subscription.routeMode || 'per-role';
  const rules = subscription.rules || {};
  const activeLeases = signals?.activeLeases || {};
  const subNodeId = String(subscription.nodeId || '').trim();
  const subHostId = String(subscription.hostId || '').trim();
  const centerNodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
  const ignoredBySlot = new Map();
  const isStaleLease = (lease) =>
    shouldIgnoreStaleLease(lease, {
      subscription,
      item,
      repoSubs,
      matchRuleFn: matchesLabelCompoundRule,
    });
  const recordIgnored = (slotName, lease) => {
    ignoredBySlot.set(slotName, {
      slot: slotName,
      unit: lease?.unit || '',
      nonce: lease?.nonce || '',
      expiresAt: lease?.expiresAt || '',
    });
  };
  const withIgnored = (result) =>
    ignoredBySlot.size > 0
      ? { ...result, ignoredStaleLeases: Array.from(ignoredBySlot.values()) }
      : result;

  // Non-pool single-target modes
  if (mode === 'notify-only' || mode === 'active-pane') {
    const slot = slotOverride || 'default';
    if (mode === 'active-pane' && isRevokedNodeTarget(db, subNodeId, centerNodeId)) {
      return {
        targets: [
          buildRevokedTargetResult({
            slot,
            routeMode: mode,
            unit: subscription.unit,
            nodeId: subNodeId,
            hostId: subHostId,
          }),
        ],
      };
    }
    const draining = buildPendingRebindDrainingResult(db, subscription, slot, mode, force);
    if (draining) return draining;
    return {
      targets: [
        {
          status: 'ready',
          slot,
          routeMode: mode,
          unit: subscription.unit,
          conversationId: '',
          memberId: '',
          nodeId: subNodeId,
          hostId: subHostId,
          model: subscription.model || 'inherit',
          fallbackModels: subscription.fallbackModels || [],
          isEphemeral: false,
        },
      ],
    };
  }

  if (mode === 'ephemeral') {
    const slot = slotOverride || 'default';
    if (!force && rules.respectLeases && activeLeases[slot]) {
      if (isStaleLease(activeLeases[slot])) {
        recordIgnored(slot, activeLeases[slot]);
      } else {
        return {
          targets: [
            {
              status: 'skipped_leased',
              slot,
              routeMode: 'ephemeral',
              unit: activeLeases[slot].unit || subscription.unit,
              reason: `leased_on_github:${activeLeases[slot].unit || 'unknown'}`,
            },
          ],
        };
      }
    }
    const scopeKey = item.scope_key || item.scopeKey || subscription.scopeKey || subscription.scope_key;
    const existingLocal = db
      .listActiveOccupancy({
        subscriptionId: subscription.id,
        scopeKey,
        number: item.number,
        nowMs,
      })
      .filter((o) => o.slot === slot);
    if (!force && existingLocal.length > 0) {
      return withIgnored({
        targets: [
          {
            status: 'skipped_occupied',
            slot,
            routeMode: 'ephemeral',
            unit: existingLocal[0].unit || subscription.unit,
            reason: `occupied_locally:${existingLocal[0].unit || existingLocal[0].member_id}`,
          },
        ],
      });
    }
    if (isRevokedNodeTarget(db, subNodeId, centerNodeId)) {
      return withIgnored({
        targets: [
          buildRevokedTargetResult({
            slot,
            routeMode: 'ephemeral',
            unit: subscription.unit,
            nodeId: subNodeId,
            hostId: subHostId,
          }),
        ],
      });
    }
    const ephemeralDraining = buildPendingRebindDrainingResult(db, subscription, slot, 'ephemeral', force);
    if (ephemeralDraining) return withIgnored(ephemeralDraining);
    const busyCount = db.countActiveOccupancyForSubscription(subscription.id, nowMs);
    const limit = Math.max(1, Number(subscription.maxConcurrent) || 1);
    if (!force && busyCount >= limit) {
      return withIgnored({
        targets: [
          {
            status: 'queued_busy',
            slot,
            routeMode: 'ephemeral',
            unit: subscription.unit,
            reason: `subscription_busy (${busyCount}/${limit})`,
          },
        ],
      });
    }
    return withIgnored({
      targets: [
        {
          status: 'ready',
          slot,
          routeMode: 'ephemeral',
          unit: subscription.unit,
          conversationId: '',
          memberId: `ephemeral:${subscription.id}`,
          nodeId: subNodeId,
          hostId: subHostId,
          model: subscription.model || 'inherit',
          fallbackModels: subscription.fallbackModels || [],
          isEphemeral: true,
        },
      ],
    });
  }

  if (mode === 'per-role') {
    const slot = slotOverride || 'default';
    if (!force && rules.respectLeases && activeLeases[slot]) {
      if (isStaleLease(activeLeases[slot])) {
        recordIgnored(slot, activeLeases[slot]);
      } else {
        return {
          targets: [
            {
              status: 'skipped_leased',
              slot,
              routeMode: 'per-role',
              unit: activeLeases[slot].unit || subscription.unit,
              reason: `leased_on_github:${activeLeases[slot].unit}`,
            },
          ],
        };
      }
    }
    const scopeKey = item.scope_key || item.scopeKey || subscription.scopeKey || subscription.scope_key;
    const existingLocal = db.listActiveOccupancy({
      subscriptionId: subscription.id,
      scopeKey,
      number: item.number,
      slot,
      nowMs,
    });
    if (!force && existingLocal.length > 0) {
      return withIgnored({
        targets: [
          {
            status: 'skipped_occupied',
            slot,
            routeMode: 'per-role',
            unit: existingLocal[0].unit || subscription.unit,
            reason: `occupied_locally:${existingLocal[0].unit}`,
          },
        ],
      });
    }
    if (isRevokedNodeTarget(db, subNodeId, centerNodeId)) {
      return withIgnored({
        targets: [
          buildRevokedTargetResult({
            slot,
            routeMode: 'per-role',
            unit: subscription.unit,
            nodeId: subNodeId,
            hostId: subHostId,
          }),
        ],
      });
    }
    const perRoleDraining = buildPendingRebindDrainingResult(db, subscription, slot, 'per-role', force);
    if (perRoleDraining) return withIgnored(perRoleDraining);
    if (!subscription.conversationId) {
      return withIgnored({
        targets: [
          {
            status: 'unconfigured',
            slot,
            routeMode: 'per-role',
            unit: subscription.unit,
            reason: 'missing_conversation_id',
          },
        ],
      });
    }
    const busyCount = db.countActiveOccupancyForSubscription(subscription.id, nowMs);
    const limit = Math.max(1, Number(subscription.maxConcurrent) || 1);
    if (!force && busyCount >= limit) {
      return withIgnored({
        targets: [
          {
            status: 'queued_busy',
            slot,
            routeMode: 'per-role',
            unit: subscription.unit,
            reason: `role_busy (${busyCount}/${limit})`,
          },
        ],
      });
    }
    return withIgnored({
      targets: [
        {
          status: 'ready',
          slot,
          routeMode: 'per-role',
          unit: subscription.unit,
          conversationId: subscription.conversationId,
          memberId: subscription.id,
          nodeId: subNodeId,
          hostId: subHostId,
          model: subscription.model || 'inherit',
          fallbackModels: subscription.fallbackModels || [],
          isEphemeral: false,
        },
      ],
    });
  }

  // `pool` mode: multi-coder pool + factory:lease + Best-of-2 + capabilities + backpressure
  const labels = normalizeLabels(item.labels ?? item.labels_json);
  const isBestOf2 = Boolean(rules.bestOf2Enabled && (signals?.isBestOf2 || labels.includes('mode:best-of-2')));
  const hasWinner = Boolean(signals?.hasWinner || labels.includes('best-of-2:winner'));
  const slots = slotOverride
    ? [slotOverride]
    : isBestOf2 && !hasWinner
      ? rules.bestOf2Slots?.length
        ? rules.bestOf2Slots
        : ['candidate-a', 'candidate-b']
      : ['default'];

  const requiredCaps = Array.isArray(signals?.requiredCaps)
    ? signals.requiredCaps
    : labels.filter((l) => l.startsWith('cap:'));

  // Track units/modelFamilies already holding another slot on this same issue (for Best-of-2 separation)
  const takenUnitsOnItem = new Set();
  const takenFamiliesOnItem = new Set();

  for (const [slotName, lease] of Object.entries(activeLeases)) {
    if (!slots.includes(slotName) && !isBestOf2) continue;
    if (!force && rules.respectLeases && isStaleLease(lease)) {
      recordIgnored(slotName, lease);
      continue;
    }
    if (lease?.unit) takenUnitsOnItem.add(String(lease.unit).toLowerCase());
    if (lease?.model) takenFamiliesOnItem.add(String(lease.model).toLowerCase());
  }

  const allMembers = Array.isArray(subscription.poolMembers) ? subscription.poolMembers : [];
  const memberById = new Map(allMembers.map((m) => [m.memberId, m]));

  const scopeKey = item.scope_key || item.scopeKey || subscription.scopeKey || subscription.scope_key;
  const allLocalForItem = db.listActiveOccupancy({
    subscriptionId: subscription.id,
    scopeKey,
    number: item.number,
    nowMs,
  });
  for (const occ of allLocalForItem) {
    if (occ.unit) takenUnitsOnItem.add(String(occ.unit).toLowerCase());
    const mem = memberById.get(occ.member_id);
    if (mem?.modelFamily) takenFamiliesOnItem.add(String(mem.modelFamily).toLowerCase());
  }
  const selectedIdsInCall = new Set();
  const lastDispatchedCache = new Map();
  for (const m of allMembers) {
    const unitName = String(m.unit || '').trim();
    const lastAt = db.getLastSentDispatchAtForMember({
      subscriptionId: subscription.id,
      conversationId: m.conversationId || '',
      unit: unitName,
    });
    lastDispatchedCache.set(m.memberId, Number(lastAt || 0));
  }

  const targets = [];

  for (const slot of slots) {
    // 1. Respect GitHub CAS lease for this slot
    if (!force && rules.respectLeases && activeLeases[slot]) {
      const lease = activeLeases[slot];
      if (isStaleLease(lease)) {
        recordIgnored(slot, lease);
      } else {
        if (lease.unit) takenUnitsOnItem.add(String(lease.unit).toLowerCase());
        targets.push({
          status: 'skipped_leased',
          slot,
          routeMode: 'pool',
          unit: lease.unit || subscription.unit,
          reason: `leased_on_github:${lease.unit || 'unknown'}`,
        });
        continue;
      }
    }

    // 2. Respect local occupancy for this (item, slot)
    const occForSlot = allLocalForItem.find((o) => o.slot === slot);
    if (!force && occForSlot) {
      targets.push({
        status: 'skipped_occupied',
        slot,
        routeMode: 'pool',
        unit: occForSlot.unit || subscription.unit,
        reason: `occupied_locally:${occForSlot.unit || occForSlot.member_id}`,
      });
      continue;
    }

    // 3. Find eligible idle pool members (either ephemeral auto-new-window or bound conversationId)
    const enabledBound = allMembers.filter(
      (m) =>
        m.enabled !== false &&
        (m.windowMode === 'ephemeral' || Boolean(m.conversationId)) &&
        hasRequiredCapabilities(m, requiredCaps)
    );

    if (enabledBound.length === 0) {
      targets.push({
        status: 'unconfigured',
        slot,
        routeMode: 'pool',
        unit: subscription.unit,
        reason:
          requiredCaps.length > 0
            ? `no_bound_member_with_caps:${requiredCaps.join(',')}`
            : 'no_bound_pool_member',
      });
      continue;
    }

    const nonRevokedMembers = enabledBound.filter(
      (m) => !isRevokedNodeTarget(db, String(m.nodeId || '').trim() || subNodeId, centerNodeId)
    );
    if (nonRevokedMembers.length === 0) {
      const firstRevoked = enabledBound[0];
      const useEph = firstRevoked.windowMode === 'ephemeral' || !firstRevoked.conversationId;
      const revokedScope = resolveTargetScope(subscription, firstRevoked);
      targets.push(
        buildRevokedTargetResult({
          slot,
          routeMode: useEph ? 'ephemeral' : 'pool',
          unit: firstRevoked.unit || subscription.unit,
          memberId: firstRevoked.memberId,
          nodeId: revokedScope.nodeId,
          hostId: revokedScope.hostId,
        })
      );
      continue;
    }

    const candidates = nonRevokedMembers
      .filter((m) => {
        if (selectedIdsInCall.has(m.memberId)) return false;
        if (slots.length > 1 && takenUnitsOnItem.has(String(m.unit).toLowerCase())) {
          return false;
        }
        if (!force) {
          if (hasPendingRebind(db, subscription.id, m.memberId)) {
            return false;
          }
          const busy = db.countActiveOccupancyForMember(m.memberId, nowMs, {
            subscriptionId: subscription.id,
          });
          if (busy >= Math.max(1, Number(m.maxConcurrent) || 1)) {
            return false;
          }
        }
        return true;
      })
      .map((m) => {
        const busy = db.countActiveOccupancyForMember(m.memberId, nowMs, {
          subscriptionId: subscription.id,
        });
        const fam = String(m.modelFamily || '').toLowerCase();
        const sameFamilyPenalty =
          slots.length > 1 && fam && takenFamiliesOnItem.has(fam) ? 1 : 0;
        const lastAt = lastDispatchedCache.get(m.memberId) || 0;
        return { member: m, busy, sameFamilyPenalty, lastAt };
      })
      .sort((a, b) => {
        if (a.sameFamilyPenalty !== b.sameFamilyPenalty) {
          return a.sameFamilyPenalty - b.sameFamilyPenalty;
        }
        if (a.busy !== b.busy) return a.busy - b.busy;
        return a.lastAt - b.lastAt;
      });

    if (candidates.length === 0) {
      targets.push({
        status: 'queued_busy',
        slot,
        routeMode: 'pool',
        unit: subscription.unit,
        reason: 'all_eligible_workers_busy',
      });
      continue;
    }

    const chosen = candidates[0].member;
    selectedIdsInCall.add(chosen.memberId);
    takenUnitsOnItem.add(String(chosen.unit).toLowerCase());
    if (chosen.modelFamily) {
      takenFamiliesOnItem.add(String(chosen.modelFamily).toLowerCase());
    }

    const useEphemeral = chosen.windowMode === 'ephemeral' || !chosen.conversationId;
    const chosenScope = resolveTargetScope(subscription, chosen);
    targets.push({
      status: 'ready',
      slot,
      routeMode: useEphemeral ? 'ephemeral' : 'pool',
      unit: chosen.unit,
      memberId: chosen.memberId,
      conversationId: useEphemeral ? '' : chosen.conversationId,
      nodeId: chosenScope.nodeId,
      hostId: chosenScope.hostId,
      model:
        chosen.model && chosen.model !== 'inherit'
          ? chosen.model
          : subscription.model || 'inherit',
      fallbackModels:
        Array.isArray(chosen.fallbackModels) && chosen.fallbackModels.length > 0
          ? chosen.fallbackModels
          : subscription.fallbackModels || [],
      isEphemeral: useEphemeral,
    });
  }

  return withIgnored({ targets });
}
