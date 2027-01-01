function normalizeLabels(rawLabels = []) {
  let list = rawLabels;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .map((l) => (typeof l === 'string' ? l : l?.name || ''))
    .map((s) => s.trim())
    .filter(Boolean);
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
 * Build a pure-leaf cross-stage lease takeover evaluation context.
 * Expects the unfiltered same-repo subscription list (retaining disabled subs
 * for conservative collision detection) and pre-filters by item scope/repo.
 */
export function buildLeaseTakeoverContext({
  item,
  repoSubs,
  matchRuleFn,
  classifyLeaseFn,
  stageLabels = [],
  nowMs = undefined,
} = {}) {
  if (!item || typeof item !== 'object' || !Array.isArray(repoSubs) || repoSubs.length === 0) {
    return null;
  }
  if (typeof matchRuleFn !== 'function' || typeof classifyLeaseFn !== 'function') {
    return null;
  }

  const normalizedItem =
    item.pull_request && item.kind !== 'pr' ? { ...item, kind: 'pr' } : item;
  const itemScope = String(normalizedItem.scope_key || normalizedItem.scopeKey || '').trim();
  const itemRepo = String(normalizedItem.repo || '').trim().toLowerCase();
  const scopedSubs = repoSubs.filter((sub) => {
    if (!sub || typeof sub !== 'object') return false;
    const subScope = String(sub.scopeKey || sub.scope_key || '').trim();
    if (itemScope && subScope && itemScope !== subScope) {
      return false;
    }
    const subRepo = String(sub.repo || '').trim().toLowerCase();
    if (itemRepo && subRepo && itemRepo !== subRepo) {
      return false;
    }
    return true;
  });
  if (scopedSubs.length === 0) {
    return null;
  }

  return {
    item: normalizedItem,
    repoSubs: scopedSubs,
    matchRuleFn,
    classifyLeaseFn,
    stageLabelSet: new Set(Array.isArray(stageLabels) ? stageLabels : []),
    nowMs: Number.isFinite(nowMs) ? nowMs : null,
  };
}

function hasCrossStageEvidence(current, candidate, targetStage, ownerSubOfCurrent) {
  const curStage = String(current?.stage || '').trim();
  const candStage = String(candidate?.stage || '').trim();
  if (curStage && candStage && curStage === candStage) return false;
  if (curStage && targetStage && curStage === targetStage) return false;
  if (!targetStage) return false;

  const ownerRules = ownerSubOfCurrent?.rules || {};
  const ownerExcludeStages = normalizeLabels(ownerRules.excludeLabels).filter((l) => l.startsWith('stage:'));
  if (ownerExcludeStages.includes(targetStage)) return true;
  const ownerAllStages = normalizeLabels(ownerRules.allLabels).filter((l) => l.startsWith('stage:'));
  if (ownerAllStages.length > 0) return !ownerAllStages.includes(targetStage);
  const ownerAnyStages = normalizeLabels(ownerRules.anyLabels).filter((l) => l.startsWith('stage:'));
  if (ownerAnyStages.length > 0) return !ownerAnyStages.includes(targetStage);
  return Boolean(curStage && curStage !== targetStage);
}

/**
 * Decide whether a downstream active lease (`candidate`) may legally supersede
 * an earlier active lease (`current`) on the same slot during CAS replay.
 * Returns `false` conservatively whenever `takeoverCtx` is absent or ownership is ambiguous.
 */
export function canCrossStageTakeOver(current, candidate, takeoverCtx, nowMs = undefined) {
  if (!takeoverCtx || typeof takeoverCtx !== 'object') {
    return false;
  }
  if (!current || typeof current !== 'object' || !candidate || typeof candidate !== 'object') {
    return false;
  }
  if (current.status !== 'active' || candidate.status !== 'active') {
    return false;
  }

  const refNowMs = Number.isFinite(nowMs)
    ? nowMs
    : Number.isFinite(takeoverCtx.nowMs)
      ? takeoverCtx.nowMs
      : Date.now();
  const curExp = Date.parse(current.expiresAt || '');
  const candExp = Date.parse(candidate.expiresAt || '');
  if (!Number.isFinite(curExp) || curExp <= refNowMs) {
    return false;
  }
  if (!Number.isFinite(candExp) || candExp <= refNowMs) {
    return false;
  }

  const candSubId = String(candidate.subscriptionId || '').trim();
  const candUnit = String(candidate.unit || '').trim();
  const curUnit = String(current.unit || '').trim();
  if (!candSubId || !candUnit || !curUnit) {
    return false;
  }

  const { item, repoSubs, matchRuleFn, classifyLeaseFn, stageLabelSet } = takeoverCtx;
  if (!item || !Array.isArray(repoSubs) || repoSubs.length === 0) {
    return false;
  }

  const itemLabels = normalizeLabels(item.labels ?? item.labels_json);
  const itemStageLabels = itemLabels.filter((l) => l.startsWith('stage:'));
  if (itemStageLabels.length > 1) {
    return false;
  }

  const matchedCand = repoSubs.filter((s) => String(s.id || '').trim() === candSubId);
  if (matchedCand.length !== 1) {
    return false;
  }
  const candidateSub = matchedCand[0];
  if (candidateSub.enabled === false) {
    return false;
  }
  const candOwnership = findUnitOwnership(candidateSub, candUnit.toLowerCase());
  if (!candOwnership || candOwnership.memberDisabled) {
    return false;
  }

  const curSubId = String(current.subscriptionId || '').trim();
  const curUnitLower = curUnit.toLowerCase();
  let ownerSubOfCurrent = null;
  if (curSubId) {
    const matchedCur = repoSubs.filter((s) => String(s.id || '').trim() === curSubId);
    if (matchedCur.length !== 1) {
      return false;
    }
    ownerSubOfCurrent = matchedCur[0];
    if (ownerSubOfCurrent.enabled === false) {
      return false;
    }
    const curOwnership = findUnitOwnership(ownerSubOfCurrent, curUnitLower);
    if (!curOwnership || curOwnership.memberDisabled) {
      return false;
    }
  } else {
    const ownerships = [];
    for (const sub of repoSubs) {
      const found = findUnitOwnership(sub, curUnitLower);
      if (found) ownerships.push(found);
    }
    if (
      ownerships.length !== 1 ||
      ownerships[0].sub.enabled === false ||
      ownerships[0].memberDisabled
    ) {
      return false;
    }
    ownerSubOfCurrent = ownerships[0].sub;
  }

  if (!isSameScopeSub(ownerSubOfCurrent, item, candidateSub)) {
    return false;
  }
  if (String(ownerSubOfCurrent.id || '').trim() === String(candidateSub.id || '').trim()) {
    return false;
  }

  // Path 1: current item stage has genuinely left owner's stage rules and matches candidate
  const itemStage = itemStageLabels.length === 1 ? itemStageLabels[0] : '';
  if (
    itemStage &&
    hasCrossStageEvidence(current, candidate, itemStage, ownerSubOfCurrent) &&
    classifyLeaseFn(current, candidateSub, item, repoSubs, matchRuleFn) === 'stale_cross_stage' &&
    matchRuleFn(item, candidateSub.rules || {}) === true
  ) {
    return true;
  }

  // Path 2: stage bounce anti-zombie check with explicit takeoverNonce and dual rule authorization
  const curNonce = String(current.nonce || '').trim();
  const candTakeoverNonce = String(candidate.takeoverNonce || '').trim();
  if (!curNonce || candTakeoverNonce !== curNonce) {
    return false;
  }
  const candStage = String(candidate.stage || '').trim();
  if (!candStage || !(stageLabelSet instanceof Set) || !stageLabelSet.has(candStage)) {
    return false;
  }
  if (!hasCrossStageEvidence(current, candidate, candStage, ownerSubOfCurrent)) {
    return false;
  }
  const nonStageLabels = itemLabels.filter((l) => !l.startsWith('stage:'));
  const synthItem = { ...item, stage: candStage, labels: [...nonStageLabels, candStage] };
  if (matchRuleFn(synthItem, candidateSub.rules || {}) !== true) {
    return false;
  }
  if (matchRuleFn(synthItem, ownerSubOfCurrent.rules || {}) !== false) {
    return false;
  }
  return true;
}

/**
 * Propagate valid same-identity takeover confirmations (`takeoverNonce`) back to
 * the lease's initial unclosed active record so CAS replay preserves first-claim order
 * across stage bounces while leaving unconfirmed or aborted claims untouched.
 */
export function promoteConfirmedTakeoverRecords(records = [], takeoverCtx = null) {
  if (!takeoverCtx || !Array.isArray(records) || records.length < 2) {
    return records;
  }
  const out = records.slice();
  const firstByKey = new Map();
  const keysBySlotNonce = new Map();

  const clearSlotNonce = (snKey) => {
    const keys = keysBySlotNonce.get(snKey);
    if (!keys) return;
    for (const k of keys) firstByKey.delete(k);
    keysBySlotNonce.delete(snKey);
  };

  for (let i = 0; i < out.length; i += 1) {
    const r = out[i];
    if (!r || typeof r !== 'object') continue;
    const slot = String(r.slot || 'default');
    const nonce = String(r.nonce || '').trim();
    if (!nonce) continue;
    const snKey = `${slot}\0${nonce}`;

    if (r.status === 'released' || r.status === 'expired') {
      clearSlotNonce(snKey);
      continue;
    }
    if (r.status !== 'active') continue;

    const subId = String(r.subscriptionId || '').trim();
    const unit = String(r.unit || '').trim();
    const stage = String(r.stage || '').trim();
    if (!subId || !unit || !stage) continue;

    const instanceId = String(r.instanceId || '').trim();
    const idKey = `${snKey}\0${subId}\0${unit}\0${instanceId}\0${stage}`;
    const firstIdx = firstByKey.get(idKey);
    if (firstIdx === undefined) {
      firstByKey.set(idKey, i);
      let keys = keysBySlotNonce.get(snKey);
      if (!keys) {
        keys = new Set();
        keysBySlotNonce.set(snKey, keys);
      }
      keys.add(idKey);
      continue;
    }

    const takeoverNonce = String(r.takeoverNonce || '').trim();
    if (!takeoverNonce || takeoverNonce === nonce) continue;
    const firstRec = out[firstIdx];
    const firstUser = String(firstRec.githubUser || '').trim().toLowerCase();
    const confirmUser = String(r.githubUser || '').trim().toLowerCase();
    if (firstUser && confirmUser && firstUser !== confirmUser) continue;
    const firstExp = Date.parse(firstRec.expiresAt || '');
    const confirmRef = Date.parse(r.acquiredAt || r.createdAt || '');
    if (!Number.isFinite(firstExp) || (Number.isFinite(confirmRef) && firstExp <= confirmRef)) {
      continue;
    }
    out[firstIdx] = { ...firstRec, takeoverNonce };
  }

  return out;
}

/**
 * Filter out released or expired lease claims that never confirmed taking over their
 * active predecessor so a failed/aborted takeover retry does not hide the underlying holder.
 */
export function selectEffectivePriorEvents(
  events = [],
  parseLeaseRecordsFn,
  nowMs = Date.now(),
  getActiveLeasesFn = null,
  takeoverOpts = null
) {
  if (!Array.isArray(events) || typeof parseLeaseRecordsFn !== 'function') return [];
  const takeoverNoncesByKey = new Map();
  const closed = new Set();
  const parsed = events.map((ev) => ({ ev, recs: parseLeaseRecordsFn([ev]) }));
  for (const { recs } of parsed) {
    for (const r of recs) {
      if (!r.nonce) continue;
      const key = `${r.slot}\0${r.nonce}`;
      if (r.status === 'released' || r.status === 'expired') closed.add(key);
      else if (r.status === 'active') {
        if (r.takeoverNonce) {
          let set = takeoverNoncesByKey.get(key);
          if (!set) {
            set = new Set();
            takeoverNoncesByKey.set(key, set);
          }
          set.add(String(r.takeoverNonce).trim());
        }
        const expMs = Date.parse(r.expiresAt || '');
        if (Number.isFinite(expMs) && expMs > nowMs) closed.delete(key);
        else closed.add(key);
      }
    }
  }
  if (typeof getActiveLeasesFn !== 'function') {
    return parsed
      .filter(({ recs }) =>
        recs.every(
          (r) =>
            !r.nonce ||
            takeoverNoncesByKey.has(`${r.slot}\0${r.nonce}`) ||
            !closed.has(`${r.slot}\0${r.nonce}`)
        )
      )
      .map(({ ev }) => ev);
  }
  const keyDecisions = new Map();
  const kept = [];
  for (const { ev, recs } of parsed) {
    let keepEv = true;
    for (const r of recs) {
      if (!r.nonce) continue;
      const key = `${r.slot}\0${r.nonce}`;
      if (!closed.has(key)) continue;
      if (!keyDecisions.has(key)) {
        const prior = getActiveLeasesFn(kept, nowMs, takeoverOpts)?.[r.slot] || null;
        keyDecisions.set(key, !prior?.nonce || Boolean(takeoverNoncesByKey.get(key)?.has(prior.nonce)));
      }
      if (!keyDecisions.get(key)) {
        keepEv = false;
        break;
      }
    }
    if (keepEv) kept.push(ev);
  }
  return kept;
}
