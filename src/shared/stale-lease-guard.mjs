import { matchesLabelCompoundRule } from './rule-engine.mjs';
import { SLOT_LIFECYCLE_STATES, classifySlotLifecycle } from './slot-lifecycle.mjs';

export const STALE_LEASE_ALERT_GRACE_MS = 120_000;
export const STALE_LEASE_ALERT_KV = 'stale_cross_stage_lease_alerts';

/**
 * Resolve deterministic nonce fallback chain for a lease record.
 */
export function resolveLeaseNonce(lease) {
  return String(
    lease?.nonce || lease?.commentId || lease?.expiresAt || lease?.acquiredAt || 'no-nonce'
  ).trim();
}

function isSameScopeSub(sub, item, targetSub) {
  const expectedScope = String(
    item?.scope_key || item?.scopeKey || targetSub?.scopeKey || targetSub?.scope_key || ''
  ).trim();
  const subScope = String(sub?.scopeKey || sub?.scope_key || '').trim();
  if (expectedScope && subScope && expectedScope !== subScope) {
    return false;
  }
  const expectedRepo = String(item?.repo || targetSub?.repo || '').trim().toLowerCase();
  const subRepo = String(sub?.repo || '').trim().toLowerCase();
  if (expectedRepo && subRepo && expectedRepo !== subRepo) {
    return false;
  }
  return true;
}

function findUnitOwnership(sub, unitLower) {
  if (!sub || !unitLower) return null;
  const routeMode = String(sub.routeMode || 'per-role').trim() || 'per-role';
  if (routeMode === 'pool') {
    const members = Array.isArray(sub.poolMembers) ? sub.poolMembers : [];
    const matchingMembers = members.filter(
      (m) => String(m?.unit || '').trim().toLowerCase() === unitLower
    );
    if (matchingMembers.length === 0) return null;
    const anyDisabled = matchingMembers.some((m) => m?.enabled === false);
    const anyEnabled = matchingMembers.some((m) => m?.enabled !== false);
    return {
      sub,
      memberDisabled: !anyEnabled || (anyDisabled && matchingMembers.length > 1),
    };
  }
  if (routeMode === 'per-role' || routeMode === 'ephemeral') {
    if (String(sub.unit || '').trim().toLowerCase() === unitLower) {
      return { sub, memberDisabled: false };
    }
  }
  return null;
}

/**
 * Classify whether an active GitHub CAS lease is still owning (`'owning'`)
 * or is a stale cross-stage holdover (`'stale_cross_stage'`).
 * Empty/omitted `repoSubs`, unknown/disabled/conflicting `subscriptionId`,
 * disabled owners, and unknown/manual units stay conservatively `'owning'`.
 */
export function classifyLeaseForSubscription(
  lease,
  subscription,
  item,
  repoSubs = [],
  matchRuleFn = matchesLabelCompoundRule
) {
  if (!Array.isArray(repoSubs) || repoSubs.length === 0) {
    return 'owning';
  }
  if (!lease || typeof lease !== 'object') {
    return 'owning';
  }
  const leaseUnitLower = String(lease.unit || '').trim().toLowerCase();
  if (!leaseUnitLower) {
    return 'owning';
  }

  const scopedSubs = repoSubs.filter((s) => s && isSameScopeSub(s, item, subscription));
  const matchFn = typeof matchRuleFn === 'function' ? matchRuleFn : matchesLabelCompoundRule;
  const leaseSubId = String(lease.subscriptionId || '').trim();

  if (leaseSubId) {
    const matchedSubs = scopedSubs.filter((s) => String(s.id || '').trim() === leaseSubId);
    if (matchedSubs.length !== 1) {
      return 'owning';
    }
    const ownerSub = matchedSubs[0];
    if (ownerSub.enabled === false) {
      return 'owning';
    }
    if (subscription && String(subscription.id || '').trim() === leaseSubId) {
      return 'owning';
    }
    const ownership = findUnitOwnership(ownerSub, leaseUnitLower);
    if (!ownership || ownership.memberDisabled) {
      return 'owning';
    }
    return matchFn(item, ownerSub.rules || {}) ? 'owning' : 'stale_cross_stage';
  }

  if (subscription && findUnitOwnership(subscription, leaseUnitLower)) {
    return 'owning';
  }

  const ownerships = [];
  for (const candidate of scopedSubs) {
    const found = findUnitOwnership(candidate, leaseUnitLower);
    if (found) ownerships.push(found);
  }

  if (ownerships.length === 0) {
    return 'owning';
  }
  if (ownerships.some((o) => o.sub.enabled === false || o.memberDisabled)) {
    return 'owning';
  }

  if (ownerships.some((o) => matchFn(item, o.sub.rules || {}))) {
    return 'owning';
  }

  return 'stale_cross_stage';
}

/**
 * Return true only when a lease is classified as `'stale_cross_stage'`.
 */
export function shouldIgnoreStaleLease(lease, ctx = {}) {
  return (
    classifyLeaseForSubscription(
      lease,
      ctx?.subscription,
      ctx?.item,
      ctx?.repoSubs,
      ctx?.matchRuleFn
    ) === 'stale_cross_stage'
  );
}

function resolveLeaseOwnerIdentity(lease, item, subs = []) {
  const leaseUnitLower = String(lease?.unit || '').trim().toLowerCase();
  const leaseSubId = String(lease?.subscriptionId || '').trim();
  const scopedSubs = (Array.isArray(subs) ? subs : []).filter((s) => s && isSameScopeSub(s, item, null));
  const candidates = leaseSubId
    ? scopedSubs.filter((s) => String(s.id || '').trim() === leaseSubId)
    : scopedSubs;
  for (const sub of candidates) {
    if (String(sub.routeMode || 'per-role').trim() === 'pool') {
      const members = Array.isArray(sub.poolMembers) ? sub.poolMembers : [];
      const member = leaseUnitLower
        ? members.find((m) => String(m?.unit || '').trim().toLowerCase() === leaseUnitLower)
        : null;
      if (member) {
        return {
          subscriptionId: String(sub.id || '').trim(),
          memberId: String(member.memberId || '').trim(),
        };
      }
      if (leaseSubId) {
        return { subscriptionId: leaseSubId, memberId: '' };
      }
    } else if (
      leaseSubId ||
      (leaseUnitLower && String(sub.unit || '').trim().toLowerCase() === leaseUnitLower)
    ) {
      return {
        subscriptionId: String(sub.id || '').trim(),
        memberId: '',
      };
    }
  }
  return { subscriptionId: leaseSubId, memberId: '' };
}

function isSlotWaitingInLifecycle(lifecycleBySlot, scopeKey, number, slot, matchingSubs) {
  if (!(lifecycleBySlot instanceof Map) || lifecycleBySlot.size === 0) return false;
  const matchingSubIds = new Set(matchingSubs.map((s) => String(s.id || '').trim()).filter(Boolean));
  const prefix = `${scopeKey}#${number}:`;
  const matchedEntries = [];
  for (const [k, entry] of lifecycleBySlot.entries()) {
    if (!k.startsWith(prefix)) continue;
    const entrySlot = String(entry?.occ?.slot || 'default').trim() || 'default';
    const entrySubId = String(entry?.occ?.subscription_id || '').trim();
    if (entrySlot === slot && matchingSubIds.has(entrySubId)) {
      matchedEntries.push(entry);
    }
  }
  return (
    matchedEntries.length > 0 &&
    matchedEntries.every((entry) => entry?.state === SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL)
  );
}

/**
 * Track stale cross-stage leases in KV, emit a single alert after 2m grace, and prune cleared keys.
 */
export async function evaluateStaleCrossStageLeases({
  db,
  scopeKey = '',
  repo = '',
  items = [],
  signalsByNumber = new Map(),
  subs = [],
  lifecycleBySlot = null,
  nowMs = Date.now(),
  onAlert = null,
  matchRuleFn = matchesLabelCompoundRule,
} = {}) {
  if (!db || typeof db.getKv !== 'function' || typeof db.setKv !== 'function') {
    return [];
  }
  const matchFn = typeof matchRuleFn === 'function' ? matchRuleFn : matchesLabelCompoundRule;
  const rawStore = db.getKv(STALE_LEASE_ALERT_KV, {});
  const nextStore = rawStore && typeof rawStore === 'object' ? { ...rawStore } : {};
  const activeKeys = new Set();
  const scopePrefix = `${scopeKey}#`;
  const alertsSent = [];
  let changed = false;

  for (const item of Array.isArray(items) ? items : []) {
    if (!item || item.state !== 'open') continue;
    const num = Number(item.number);
    if (!Number.isInteger(num) || num <= 0) continue;
    const itemLifecycle = classifySlotLifecycle({
      item,
      sub: { id: 'stale-lease-guard', role: 'worker', enabled: true, rules: {} },
      nowMs,
    });
    if (itemLifecycle.state === SLOT_LIFECYCLE_STATES.WAITING_EXTERNAL) {
      continue;
    }

    const matchingSubs = (Array.isArray(subs) ? subs : []).filter(
      (s) => s && s.enabled !== false && s.rules?.respectLeases !== false && matchFn(item, s.rules || {})
    );
    if (matchingSubs.length === 0) continue;

    const signals = signalsByNumber?.get(num) || signalsByNumber?.get(item.number) || {};
    const activeLeases = signals?.activeLeases || {};

    for (const [slot, lease] of Object.entries(activeLeases)) {
      if (!lease || typeof lease !== 'object') continue;
      if (isSlotWaitingInLifecycle(lifecycleBySlot, scopeKey, num, slot, matchingSubs)) {
        continue;
      }
      const isStale = matchingSubs.some(
        (sub) => classifyLeaseForSubscription(lease, sub, item, subs, matchFn) === 'stale_cross_stage'
      );
      if (!isStale) continue;

      const nonce = resolveLeaseNonce(lease);
      const kvKey = `${scopeKey}#${num}:${slot}:${nonce}`;
      activeKeys.add(kvKey);

      const existing = nextStore[kvKey];
      const unitText = String(lease.unit || '').trim() || 'unknown';
      const expiresAtText = String(lease.expiresAt || '').trim() || 'unknown';
      const ownerIdentity = resolveLeaseOwnerIdentity(lease, item, subs);

      if (!existing || typeof existing !== 'object') {
        nextStore[kvKey] = {
          firstSeenAt: nowMs,
          alertedAt: 0,
          number: num,
          slot,
          unit: unitText,
          ...(ownerIdentity.subscriptionId ? { subscriptionId: ownerIdentity.subscriptionId } : {}),
          ...(ownerIdentity.memberId ? { memberId: ownerIdentity.memberId } : {}),
          nonce,
          expiresAt: expiresAtText,
        };
        changed = true;
        continue;
      }

      const firstSeenAt = Number(existing.firstSeenAt || nowMs);
      const alreadyAlerted = Number(existing.alertedAt || 0) > 0;
      const elapsedMs = nowMs - firstSeenAt;

      if (!alreadyAlerted && elapsedMs >= STALE_LEASE_ALERT_GRACE_MS) {
        const alertTitle = `跨阶段遗留租约提醒: ${repo}#${num}`;
        const alertText = [
          `检测到跨阶段遗留租约持续超过 2 分钟 (${repo}#${num}):`,
          `unit=${unitText} | slot=${slot} | nonce=${nonce} | expiresAt=${expiresAtText}`,
          '下游已忽略放行，但若任务退回原阶段仍须先释锁或等待过期。',
        ].join('\n');
        const payload = {
          kind: 'stale_cross_stage_lease',
          scopeKey,
          repo,
          number: num,
          item,
          slot,
          unit: unitText,
          nonce,
          expiresAt: expiresAtText,
          firstSeenAt,
          elapsedMs,
          kvKey,
          alertKey: `stale_lease:${kvKey}`,
          alertTitle,
          alertText,
        };
        let alertOk = true;
        if (typeof onAlert === 'function') {
          const alertRes = await onAlert(payload);
          alertOk =
            alertRes !== false &&
            alertRes?.ok !== false &&
            alertRes?.status !== 'failed' &&
            alertRes?.status !== 'deferred' &&
            alertRes?.status !== 'skipped_no_channel';
        }
        if (alertOk) {
          nextStore[kvKey] = { ...existing, alertedAt: nowMs };
          alertsSent.push(payload);
          changed = true;
        }
      }
    }
  }

  for (const existingKey of Object.keys(nextStore)) {
    if (existingKey.startsWith(scopePrefix) && !activeKeys.has(existingKey)) {
      delete nextStore[existingKey];
      changed = true;
    }
  }

  if (changed) {
    db.setKv(STALE_LEASE_ALERT_KV, nextStore, nowMs);
  }
  return alertsSent;
}
