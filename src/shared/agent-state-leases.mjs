/**
 * Browser-safe readonly GitHub lease parsing and projection helpers.
 * Zero Node built-in or database dependencies.
 */

export const PIPELINE_STAGE_RANK = Object.freeze({
  'stage:spec': 0,
  'stage:plan': 1,
  'stage:sensor': 2,
  'stage:work': 3,
  'stage:judge': 4,
  'stage:human-gate': 5,
  'stage:merge-queue': 6,
  'stage:done': 7,
});

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function trimNonEmptyString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function stringOrEmpty(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * Parse timestamps used for acquiredAt, createdAt, or conversation updateTime.
 * Accepts epoch seconds, epoch milliseconds, or ISO/date strings; returns 0 on invalid inputs.
 *
 * @param {unknown} value
 * @returns {number}
 */
export function parseLivenessTimestampMs(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return 0;
    return value < 1e12 ? value * 1000 : value;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  if (typeof value !== 'string') return 0;
  const s = value.trim();
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n < 1e12 ? n * 1000 : n;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/**
 * Parse lease expiresAt strictly aligned with factory-protocol.mjs.
 * Only accepts non-empty non-numeric date strings with finite positive Date.parse().
 *
 * @param {unknown} value
 * @returns {number}
 */
export function parseStrictLeaseExpiryMs(value) {
  if (typeof value !== 'string') return 0;
  const s = value.trim();
  if (!s || /^\d+(\.\d+)?$/.test(s)) return 0;
  const ms = Date.parse(s);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/**
 * Check whether a single lease record is active and strictly unexpired (> nowMs).
 *
 * @param {unknown} lease
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function isLeaseRecordActive(lease, nowMs = Date.now()) {
  if (!isPlainObject(lease)) return false;
  if (lease.status !== 'active') return false;
  const expMs = parseStrictLeaseExpiryMs(lease.expiresAt);
  return expMs > nowMs;
}

/**
 * Check whether an active_leases map contains at least one active, unexpired lease record.
 *
 * @param {unknown} activeLeases
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function hasActiveLease(activeLeases, nowMs = Date.now()) {
  if (!isPlainObject(activeLeases)) return false;
  for (const rec of Object.values(activeLeases)) {
    if (isLeaseRecordActive(rec, nowMs)) return true;
  }
  return false;
}

/**
 * Collect enabled matching holder candidates for a lease in the same repository.
 * When lease.subscriptionId (or lease.memberId) is set, narrows strictly to exact matches.
 *
 * @param {Record<string, any> | null | undefined} lease
 * @param {Array<Record<string, any>>} allRepoSubs
 * @returns {{ poolMatches: Array<{ subscription: Record<string, any>, member: Record<string, any> | null, memberId: string, unit: string }>, nonPoolMatches: Array<{ subscription: Record<string, any>, member: Record<string, any> | null, memberId: string, unit: string }>, exactMatches: Array<{ subscription: Record<string, any>, member: Record<string, any> | null, memberId: string, unit: string }>, hasExplicitOwner: boolean }}
 */
function collectLeaseCandidates(lease, allRepoSubs) {
  if (!isPlainObject(lease)) {
    return { poolMatches: [], nonPoolMatches: [], exactMatches: [], hasExplicitOwner: false };
  }
  const unitLower = trimNonEmptyString(lease.unit).toLowerCase();
  if (!unitLower || !Array.isArray(allRepoSubs) || allRepoSubs.length === 0) {
    return { poolMatches: [], nonPoolMatches: [], exactMatches: [], hasExplicitOwner: false };
  }

  const leaseSubId = trimNonEmptyString(lease.subscriptionId);
  const leaseMemberId = trimNonEmptyString(lease.memberId);
  const hasExplicitOwner = Boolean(leaseSubId || leaseMemberId);

  /** @type {Array<{ subscription: Record<string, any>, member: Record<string, any> | null, memberId: string, unit: string }>} */
  const poolMatches = [];
  /** @type {Array<{ subscription: Record<string, any>, member: Record<string, any> | null, memberId: string, unit: string }>} */
  const nonPoolMatches = [];

  for (const sub of allRepoSubs) {
    if (!isPlainObject(sub)) continue;
    const subEnabled = sub.enabled !== false;
    const routeMode = trimNonEmptyString(sub.routeMode) || 'per-role';

    if (routeMode === 'pool') {
      if (!subEnabled || !Array.isArray(sub.poolMembers)) continue;
      for (const m of sub.poolMembers) {
        if (!isPlainObject(m) || m.enabled === false) continue;
        const mUnit = trimNonEmptyString(m.unit);
        if (mUnit.toLowerCase() !== unitLower) continue;
        poolMatches.push({
          subscription: sub,
          member: m,
          memberId: trimNonEmptyString(m.memberId),
          unit: mUnit,
        });
      }
    } else {
      if (!subEnabled) continue;
      const sUnit = trimNonEmptyString(sub.unit);
      if (sUnit.toLowerCase() !== unitLower) continue;
      nonPoolMatches.push({
        subscription: sub,
        member: null,
        memberId: '',
        unit: sUnit,
      });
    }
  }

  if (!hasExplicitOwner) {
    return { poolMatches, nonPoolMatches, exactMatches: [], hasExplicitOwner: false };
  }

  const exactMatches = [...poolMatches, ...nonPoolMatches].filter((c) => {
    if (leaseSubId && trimNonEmptyString(c.subscription?.id) !== leaseSubId) return false;
    if (leaseMemberId && c.memberId !== leaseMemberId) return false;
    return true;
  });
  return { poolMatches, nonPoolMatches, exactMatches, hasExplicitOwner: true };
}

/**
 * Resolve an active lease's unit to an enabled subscription or pool member within the same repo.
 * Never falls back to another role when only disabled matches or no exact matches exist.
 *
 * @param {Record<string, any> | null | undefined} lease
 * @param {Array<Record<string, any>>} allRepoSubs
 * @param {Record<string, any> | null} [item]
 * @param {((item: Record<string, any>, sub: Record<string, any>) => boolean) | null} [matchItemFn]
 * @returns {{ subscription: Record<string, any>, member: Record<string, any> | null, memberId: string, unit: string, stageMatched: boolean } | null}
 */
export function resolveLeaseTarget(lease, allRepoSubs, item = null, matchItemFn = null) {
  const { poolMatches, nonPoolMatches, exactMatches, hasExplicitOwner } = collectLeaseCandidates(
    lease,
    allRepoSubs
  );
  const candidates = hasExplicitOwner
    ? exactMatches
    : poolMatches.length > 0
      ? poolMatches
      : nonPoolMatches;
  if (candidates.length === 0) return null;

  if (item && typeof matchItemFn === 'function') {
    const matched = candidates.find((c) => Boolean(matchItemFn(item, c.subscription)));
    if (matched) return { ...matched, stageMatched: true };
    return { ...candidates[0], stageMatched: false };
  }
  return { ...candidates[0], stageMatched: true };
}

/**
 * @param {Record<string, any>} item
 * @returns {string[]}
 */
function extractItemLabels(item) {
  if (Array.isArray(item?.labels)) return item.labels.map(String);
  if (typeof item?.labels_json === 'string' && item.labels_json.trim()) {
    try {
      const parsed = JSON.parse(item.labels_json);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * @param {Record<string, any>} item
 * @returns {string}
 */
function resolveItemStageName(item) {
  const explicit = trimNonEmptyString(item?.stage);
  if (explicit) return explicit;
  return extractItemLabels(item).find((lbl) => lbl.startsWith('stage:')) || '';
}

/**
 * @param {string} stage
 * @param {((stage: string) => number | null | undefined) | null} stageRankFn
 * @returns {number | null}
 */
function rankForStage(stage, stageRankFn) {
  if (!stage) return null;
  if (typeof stageRankFn === 'function') {
    const custom = stageRankFn(stage);
    if (typeof custom === 'number' && Number.isFinite(custom)) return custom;
  }
  return Object.prototype.hasOwnProperty.call(PIPELINE_STAGE_RANK, stage)
    ? PIPELINE_STAGE_RANK[stage]
    : null;
}

/**
 * Resolve proven [minRank, maxRank] stage bounds solely from explicit subscription label rules.
 * Returns null whenever rules allow matching without a ranked stage (e.g. non-stage labels in
 * anyLabels or matchAllOpen) so role names or unmatched optional labels never prove stage order.
 *
 * @param {Record<string, any>} sub
 * @param {((stage: string) => number | null | undefined) | null} stageRankFn
 * @returns {{ minRank: number, maxRank: number } | null}
 */
function resolveSubStageBounds(sub, stageRankFn = null) {
  const allLabels = Array.isArray(sub?.rules?.allLabels) ? sub.rules.allLabels : [];
  let allRank = null;
  for (const lbl of allLabels) {
    const rank = rankForStage(trimNonEmptyString(lbl), stageRankFn);
    if (rank !== null && (allRank === null || rank > allRank)) {
      allRank = rank;
    }
  }
  if (allRank !== null) {
    return { minRank: allRank, maxRank: allRank };
  }

  const anyLabels = Array.isArray(sub?.rules?.anyLabels) ? sub.rules.anyLabels : [];
  let minRank = null;
  let maxRank = null;
  for (const lbl of anyLabels) {
    const label = trimNonEmptyString(lbl);
    if (!label) continue;
    const rank = rankForStage(label, stageRankFn);
    if (rank === null) {
      return null;
    }
    if (minRank === null || rank < minRank) minRank = rank;
    if (maxRank === null || rank > maxRank) maxRank = rank;
  }
  if (minRank !== null && maxRank !== null) {
    return { minRank, maxRank };
  }
  return null;
}

/**
 * Suppress stale pending items on strictly earlier pipeline stages only when there is positive
 * sync-lag evidence (an active later-stage lease acquired at or after item.updated_at_ms).
 * Never suppresses rework bounce-backs or same-stage peers.
 *
 * @param {Record<string, any>} item
 * @param {Record<string, any>} sub
 * @param {Array<Record<string, any>>} allRepoSubs
 * @param {((item: Record<string, any>, sub: Record<string, any>) => boolean) | null} [matchItemFn]
 * @param {number} [nowMs]
 * @param {((stage: string) => number | null | undefined) | null} [stageRankFn]
 * @returns {boolean}
 */
export function shouldSkipPendingDueToActiveLease(
  item,
  sub,
  allRepoSubs,
  matchItemFn = null,
  nowMs = Date.now(),
  stageRankFn = null
) {
  if (!isPlainObject(item) || !isPlainObject(sub) || !Array.isArray(allRepoSubs) || allRepoSubs.length === 0) {
    return false;
  }
  if (item.state !== undefined && item.state !== 'open') return false;
  const itemStage = resolveItemStageName(item);
  if (itemStage === 'stage:blocked') return false;

  const rawLeases = item.active_leases;
  if (!isPlainObject(rawLeases)) return false;

  const subBounds = resolveSubStageBounds(sub, stageRankFn);
  if (!subBounds) return false;

  const rawUpdated = Number(item.updated_at_ms);
  const itemUpdatedAtMs =
    Number.isFinite(rawUpdated) && rawUpdated > 0
      ? rawUpdated
      : parseLivenessTimestampMs(item.updated_at_iso);

  for (const lease of Object.values(rawLeases)) {
    if (!isLeaseRecordActive(lease, nowMs)) continue;
    const leaseAcquiredMs = parseLivenessTimestampMs(lease.acquiredAt);
    if (leaseAcquiredMs <= 0 || leaseAcquiredMs < itemUpdatedAtMs) continue;

    const { poolMatches, nonPoolMatches, exactMatches, hasExplicitOwner } = collectLeaseCandidates(
      lease,
      allRepoSubs
    );
    const possibleHolders = hasExplicitOwner
      ? exactMatches
      : [...poolMatches, ...nonPoolMatches];
    if (possibleHolders.length === 0) continue;

    // Require every verified/possible holder to prove a strictly later stage so subscription
    // ordering never hides work when ownership is ambiguous or belongs to an earlier stage.
    const allHoldersStrictlyLater = possibleHolders.every((holder) => {
      if (!holder?.subscription || holder.subscription.id === sub.id) return false;
      const holderBounds = resolveSubStageBounds(holder.subscription, stageRankFn);
      return Boolean(holderBounds && subBounds.maxRank < holderBounds.minRank);
    });
    if (allHoldersStrictlyLater) {
      return true;
    }
  }
  return false;
}

/**
 * Project active GitHub leases from open tasks onto enabled subscriptions/members (readonly).
 * Deduplicates strictly against existing local occupancy entries using dual keys:
 * (subId, number, slot) and (subId, unitLower, number).
 *
 * @param {object} params
 * @param {Array<Record<string, any>>} params.openTasks
 * @param {Array<Record<string, any>>} params.allRepoSubs
 * @param {Map<string, Array<Record<string, any>>> | Record<string, Array<Record<string, any>>>} [params.activeTasksBySubId]
 * @param {Map<number, Record<string, any>> | null} [params.taskByNumber]
 * @param {{ metaByNumber?: Map<number, Record<string, any>> } | null} [params.dag]
 * @param {((item: Record<string, any>, sub: Record<string, any>) => boolean) | null} [params.matchItemFn]
 * @param {number} [params.nowMs]
 * @param {(item: Record<string, any>) => string[]} [params.normalizeAssigneesFn]
 * @param {(item: Record<string, any>) => string} [params.resolveStageFn]
 * @param {(item: Record<string, any>) => string} [params.resolvePriorityFn]
 * @param {(item: Record<string, any>) => Record<string, any>} [params.computeProgressFn]
 * @returns {Map<string, Array<Record<string, any>>>}
 */
export function projectActiveLeasesForSubscriptions({
  openTasks = [],
  allRepoSubs = [],
  activeTasksBySubId = new Map(),
  taskByNumber = null,
  dag = null,
  matchItemFn = null,
  nowMs = Date.now(),
  normalizeAssigneesFn,
  resolveStageFn,
  resolvePriorityFn,
  computeProgressFn,
}) {
  /** @type {Map<string, Array<Record<string, any>>>} */
  const projectedBySubId = new Map();
  if (!Array.isArray(openTasks) || openTasks.length === 0) {
    return projectedBySubId;
  }

  /** @type {Set<string>} */
  const seenSubNumSlot = new Set();
  /** @type {Set<string>} */
  const seenSubUnitNum = new Set();

  const existingEntries =
    activeTasksBySubId instanceof Map
      ? activeTasksBySubId.entries()
      : Object.entries(activeTasksBySubId || {});

  for (const [subId, list] of existingEntries) {
    if (!subId || !Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry) continue;
      const num = Number(entry.number);
      if (!Number.isFinite(num) || num <= 0) continue;
      const slot = trimNonEmptyString(entry.slot) || 'default';
      seenSubNumSlot.add(`${subId}\0${num}\0${slot}`);
      const unitLower = trimNonEmptyString(entry.unit).toLowerCase();
      if (unitLower) {
        seenSubUnitNum.add(`${subId}\0${unitLower}\0${num}`);
      }
    }
  }

  for (const item of openTasks) {
    if (!item || item.state !== 'open') continue;
    const num = Number(item.number);
    if (!Number.isFinite(num) || num <= 0) continue;
    const rawLeases = item.active_leases;
    if (!isPlainObject(rawLeases)) continue;

    for (const [slotKey, lease] of Object.entries(rawLeases)) {
      if (!isLeaseRecordActive(lease, nowMs)) continue;
      const target = resolveLeaseTarget(lease, allRepoSubs, item, matchItemFn);
      const subId = trimNonEmptyString(target?.subscription?.id);
      if (!target || !subId) continue;

      const slot = trimNonEmptyString(lease.slot) || trimNonEmptyString(slotKey) || 'default';
      const unit = trimNonEmptyString(target.unit) || trimNonEmptyString(lease.unit);
      const unitLower = unit.toLowerCase();

      const slotDedupKey = `${subId}\0${num}\0${slot}`;
      if (seenSubNumSlot.has(slotDedupKey)) continue;
      const unitDedupKey = unitLower ? `${subId}\0${unitLower}\0${num}` : '';
      if (unitDedupKey && seenSubUnitNum.has(unitDedupKey)) continue;

      seenSubNumSlot.add(slotDedupKey);
      if (unitDedupKey) seenSubUnitNum.add(unitDedupKey);

      const fullItem = taskByNumber?.get(num) || item;
      const stage =
        typeof resolveStageFn === 'function'
          ? resolveStageFn(fullItem)
          : stringOrEmpty(fullItem?.stage);
      const priority =
        typeof resolvePriorityFn === 'function'
          ? resolvePriorityFn(fullItem)
          : stringOrEmpty(fullItem?.priority);
      const assignees =
        typeof normalizeAssigneesFn === 'function'
          ? normalizeAssigneesFn(fullItem)
          : Array.isArray(fullItem?.assignees)
            ? fullItem.assignees
            : [];
      const depMeta = dag?.metaByNumber?.get(num) || {
        dependencyState: fullItem?.dependencyState || 'ready',
        blockedByOpen: Array.isArray(fullItem?.blockedByOpen) ? fullItem.blockedByOpen : [],
        cyclePeers: Array.isArray(fullItem?.cyclePeers) ? fullItem.cyclePeers : [],
      };
      const progress =
        typeof computeProgressFn === 'function'
          ? computeProgressFn(fullItem)
          : {
              stepIndex: 0,
              totalSteps: 0,
              currentStage: stage,
              stageLabel: stage || '未贴阶段',
              isBlocked: false,
              steps: [],
            };

      const entry = {
        number: num,
        kind: fullItem?.kind === 'pr' ? 'pr' : 'issue',
        title: stringOrEmpty(fullItem?.title) || `#${num}`,
        htmlUrl: stringOrEmpty(fullItem?.html_url),
        stage,
        priority,
        assignees,
        slot,
        unit,
        memberId: trimNonEmptyString(target.memberId),
        conversationId: '',
        acquiredAt: parseLivenessTimestampMs(lease.acquiredAt || lease.createdAt),
        expiresAt: parseStrictLeaseExpiryMs(lease.expiresAt),
        source: 'github_lease',
        liveness: 'unknown',
        isStalled: false,
        conversationRunState: '',
        lastActiveAt: 0,
        inactiveSinceAt: 0,
        dependencyState: depMeta.dependencyState,
        blockedByOpen: depMeta.blockedByOpen,
        ...(depMeta.cyclePeers?.length ? { cyclePeers: depMeta.cyclePeers } : {}),
        ...(target.stageMatched === false ? { isStaleCrossStageLease: true } : {}),
        progress,
      };

      const list = projectedBySubId.get(subId);
      if (list) {
        list.push(entry);
      } else {
        projectedBySubId.set(subId, [entry]);
      }
    }
  }

  return projectedBySubId;
}
