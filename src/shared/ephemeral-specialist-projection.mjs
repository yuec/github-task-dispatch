import { normalizeConversationId } from './config.mjs';
import {
  DEFAULT_SPECIALIST_MAX_ROUNDS,
  evaluateHeterogeneityWarning,
  getBuiltinChallengerTemplate,
  isEphemeralSpecialist,
  projectSpecialistConfig,
} from './ephemeral-specialist.mjs';
import { normalizeLabels } from './factory-protocol.mjs';
import { redactSensitiveText } from './github-projects-helpers.mjs';
import { parseScopeKey, resolveScopeComponents, resolveSubscriptionScopeKey } from './scope-key.mjs';
import { parseSpecRev } from './spec-rev.mjs';

export const EPHEMERAL_SPECIALIST_RECEIPTS_KV = 'ephemeral_specialist_receipts';
export const EPHEMERAL_SPECIALIST_ROUNDS_KV = 'ephemeral_specialist_rounds';
export const EPHEMERAL_SPECIALIST_SESSIONS_KV = 'ephemeral_specialist_sessions';
export const MAX_RECEIPTS_PER_SCOPE = 200;
const MAX_RECEIPTS_GLOBAL = 1000;
export const MAX_ROUND_ENTRIES = 500;
export const MAX_SESSION_MARKERS = 2000;

export const ALLOWED_SPECIALIST_ERROR_CODES = new Set([
  'offline',
  'model_unavailable',
  'create_session_failed',
  'timed_out',
  'no_linked_pr',
  'ambiguous_linked_prs',
  'missing_head_sha',
  'pr_list_failed',
  'pr_list_truncated',
  'github_account_auth_failed',
  'archive_failed',
  'circuit_broken',
  'human_gate_label_failed',
  'circuit_break_comment_failed',
  'session_capacity_exhausted',
  'round_capacity_exhausted',
  'stale_claim',
  'unknown_error',
]);

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function cleanStr(value) {
  return typeof value === 'string'
    ? value.trim()
    : value === undefined || value === null
      ? ''
      : String(value).trim();
}

export function normalizeSpecialistErrorCode(rawCode, fallback = 'unknown_error') {
  const clean = cleanStr(rawCode).toLowerCase();
  if (!clean) return fallback === '' ? '' : fallback;
  return ALLOWED_SPECIALIST_ERROR_CODES.has(clean) ? clean : fallback;
}

/**
 * Parse a short Spec-Rev token (`r1`, `r2`, ...) or body header into a numeric revision order.
 */
export function parseSpecRevOrder(specRev) {
  const clean = cleanStr(specRev);
  if (!clean) return 0;
  const shortMatch = /^r(\d+)$/i.exec(clean);
  if (shortMatch) {
    const num = Number(shortMatch[1]);
    return Number.isSafeInteger(num) ? num : 0;
  }
  return parseSpecRev(clean).currentRevNum;
}

/**
 * Check whether an incoming `(specRev, itemUpdatedAtMs)` snapshot is older than a persisted record.
 */
export function isSnapshotStaleAgainstRecord(
  persisted,
  { incomingRevNum = 0, incomingUpdatedAt = 0, incomingSyncedAt = 0, checkRev = true } = {}
) {
  if (!isPlainObject(persisted)) return false;
  const storedRevNum = parseSpecRevOrder(persisted.specRev);
  if (checkRev) {
    if (storedRevNum > incomingRevNum) return true;
    if (storedRevNum < incomingRevNum) return false;
  }
  const storedUpdatedAt = Number(persisted.itemUpdatedAtMs || 0);
  if (incomingUpdatedAt > 0) {
    if (storedUpdatedAt > incomingUpdatedAt) return true;
    if (storedUpdatedAt < incomingUpdatedAt) return false;
  }
  return incomingSyncedAt > 0 && Number(persisted.itemSyncedAtMs || 0) > incomingSyncedAt;
}

export function advanceRecordSameRevTimestamp(
  record,
  incomingRevNum,
  incomingUpdatedAt,
  incomingSyncedAt = 0
) {
  if (!isPlainObject(record)) return null;
  if (parseSpecRevOrder(record.specRev) !== incomingRevNum) return null;
  const prevUpdatedAt = Number(record.itemUpdatedAtMs || 0);
  const prevSyncedAt = Number(record.itemSyncedAtMs || 0);
  const nextUpdatedAt = incomingUpdatedAt > prevUpdatedAt ? incomingUpdatedAt : prevUpdatedAt;
  const nextSyncedAt =
    incomingUpdatedAt >= prevUpdatedAt && incomingSyncedAt > prevSyncedAt
      ? incomingSyncedAt
      : prevSyncedAt;
  if (nextUpdatedAt === prevUpdatedAt && nextSyncedAt === prevSyncedAt) return null;
  return { ...record, itemUpdatedAtMs: nextUpdatedAt, itemSyncedAtMs: nextSyncedAt };
}

export function isAuthoritativeItemStale(authItem, snapCheck = {}) {
  if (!isPlainObject(authItem)) return false;
  if (
    isSnapshotStaleAgainstRecord(
      {
        specRev: authItem.body || '',
        itemUpdatedAtMs: authItem.updated_at_ms,
        itemSyncedAtMs: authItem.synced_at,
      },
      snapCheck
    )
  ) {
    return true;
  }
  const {
    incomingRevNum = 0,
    incomingUpdatedAt = 0,
    checkRev = true,
    checkAuthState = false,
    isHumanGate,
    hasTriggerLabel,
    triggerStage = '',
    state = '',
    itemStage,
  } = snapCheck;
  if (!checkAuthState) return false;
  if (checkRev && parseSpecRevOrder(authItem.body || '') !== incomingRevNum) return false;
  const authUpdatedAt = Number(authItem.updated_at_ms || 0);
  if (incomingUpdatedAt > 0 && authUpdatedAt > 0 && authUpdatedAt !== incomingUpdatedAt) {
    return false;
  }
  const authLabels = new Set(normalizeLabels(authItem.labels ?? authItem.labels_json));
  const authIsHumanGate = authItem.stage === 'stage:human-gate' || authLabels.has('stage:human-gate');
  if (isHumanGate !== undefined && Boolean(isHumanGate) !== authIsHumanGate) return true;
  const authState = cleanStr(authItem.state);
  if (state && authState && cleanStr(state) !== authState) return true;
  if (triggerStage && hasTriggerLabel !== undefined) {
    const authHasTrigger = authItem.stage === triggerStage || authLabels.has(triggerStage);
    if (Boolean(hasTriggerLabel) !== authHasTrigger) return true;
  }
  if (itemStage !== undefined && cleanStr(itemStage) !== cleanStr(authItem.stage)) return true;
  return false;
}

function isProtectedRoundEntry(v) {
  if (!isPlainObject(v)) return false;
  return (
    v.status === 'in_flight' ||
    v.status === 'circuit_break_pending' ||
    Boolean(v.circuitBroken) ||
    Boolean(v.inHumanGate)
  );
}

export function trimRoundsMapForAdmit(roundsMap, targetMax = MAX_ROUND_ENTRIES) {
  const allEntries = Object.entries(isPlainObject(roundsMap) ? roundsMap : {}).filter(([, v]) =>
    isPlainObject(v)
  );
  const snapshots = [];
  const entries = [];
  for (const pair of allEntries) {
    if (pair[1].__prSnapshot) snapshots.push(pair);
    else entries.push(pair);
  }
  const keptSnapshots =
    snapshots.length <= 100
      ? snapshots
      : [...snapshots].sort((a, b) => Number(b[1].updatedAtMs || 0) - Number(a[1].updatedAtMs || 0)).slice(0, 100);
  if (entries.length <= targetMax) {
    return { map: Object.fromEntries([...keptSnapshots, ...entries]), canAdmit: true };
  }

  const protectedEntries = [];
  const watermarks = [];
  const reclaimable = [];
  for (const pair of entries) {
    const [, v] = pair;
    if (isProtectedRoundEntry(v)) protectedEntries.push(pair);
    else if (v.__resetWatermark) watermarks.push(pair);
    else reclaimable.push(pair);
  }
  if (protectedEntries.length > targetMax) {
    return { map: Object.fromEntries([...keptSnapshots, ...entries]), canAdmit: false };
  }

  const byRecency = (a, b) =>
    Number(b[1].updatedAtMs || b[1].createdAtMs || b[1].resetAtMs || 0) -
    Number(a[1].updatedAtMs || a[1].createdAtMs || a[1].resetAtMs || 0);
  watermarks.sort(byRecency);
  reclaimable.sort(byRecency);

  const kept = [...keptSnapshots, ...protectedEntries];
  const limit = keptSnapshots.length + targetMax;
  for (const pair of watermarks) {
    if (kept.length >= limit) break;
    kept.push(pair);
  }
  for (const pair of reclaimable) {
    if (kept.length >= limit) break;
    kept.push(pair);
  }
  return { map: Object.fromEntries(kept), canAdmit: true };
}

export function trimRoundsMap(roundsMap) {
  return trimRoundsMapForAdmit(roundsMap, MAX_ROUND_ENTRIES).map;
}

function collectScannableSessionIds(db, entries) {
  const inScanWindow = new Set();
  const inDispatchLog = new Set();
  const activeRoundSessionIds = new Set();
  if (!db) return { inScanWindow, inDispatchLog, activeRoundSessionIds };
  const scopeKeys = new Set(entries.map(([, v]) => cleanStr(v?.scopeKey)).filter(Boolean));
  if (db.conn && typeof db.conn.prepare === 'function') {
    try {
      const rows = db.conn
        .prepare(
          `SELECT DISTINCT TRIM(target_conversation_id) AS id, TRIM(scope_key) AS sk
           FROM dispatch_log
           WHERE route_mode = 'ephemeral' AND TRIM(target_conversation_id) != ''`
        )
        .all();
      for (const r of rows) {
        const id = normalizeConversationId(r?.id || '');
        if (id) inDispatchLog.add(id);
        const sk = cleanStr(r?.sk);
        if (sk) scopeKeys.add(sk);
      }
    } catch (err) {
      if (!/no such table/i.test(String(err?.message || ''))) {
        console.warn('[ephemeral-specialist] dispatch_log scan skipped:', err?.message || err);
      }
    }
  }
  if (typeof db.listEphemeralDispatchSessions === 'function') {
    for (const s of db.listEphemeralDispatchSessions({ limit: 500 }) || []) {
      const id = normalizeConversationId(s?.conversationId || '');
      if (id) {
        inScanWindow.add(id);
        inDispatchLog.add(id);
      }
    }
    for (const sk of scopeKeys) {
      for (const s of db.listEphemeralDispatchSessions({ scopeKey: sk, limit: 500 }) || []) {
        const id = normalizeConversationId(s?.conversationId || '');
        if (id) {
          inScanWindow.add(id);
          inDispatchLog.add(id);
        }
      }
    }
  }
  if (typeof db.getKv === 'function') {
    const roundsMap = db.getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    if (isPlainObject(roundsMap)) {
      for (const r of Object.values(roundsMap)) {
        if (!isProtectedRoundEntry(r)) continue;
        const sid = normalizeConversationId(r?.sessionId || '');
        if (sid) activeRoundSessionIds.add(sid);
      }
    }
  }
  return { inScanWindow, inDispatchLog, activeRoundSessionIds };
}

export function trimSessionsMapForAdmit(sessionsMap, db = null, targetMax = MAX_SESSION_MARKERS) {
  const entries = Object.entries(isPlainObject(sessionsMap) ? sessionsMap : {}).filter(([, v]) =>
    isPlainObject(v)
  );
  if (entries.length <= targetMax) {
    return { map: Object.fromEntries(entries), canAdmit: true };
  }
  const { inScanWindow, inDispatchLog, activeRoundSessionIds } = collectScannableSessionIds(db, entries);
  const cleanupLog =
    db && typeof db.getKv === 'function' ? db.getKv('ephemeral_session_cleanups', {}) : {};
  const cleanMap = isPlainObject(cleanupLog) ? cleanupLog : {};
  const protectedEntries = [];
  const tier2Evictable = [];
  const tier1Evictable = [];
  for (const pair of entries) {
    const [id] = pair;
    const cleanStatus = cleanStr(cleanMap[id]?.status).toLowerCase();
    if (cleanStatus === 'deleted') tier1Evictable.push(pair);
    else if (inScanWindow.has(id) || activeRoundSessionIds.has(id)) protectedEntries.push(pair);
    else if (inDispatchLog.has(id)) tier2Evictable.push(pair);
    else tier1Evictable.push(pair);
  }
  if (protectedEntries.length > targetMax) {
    return { map: Object.fromEntries(entries), canAdmit: false };
  }
  const byCreatedDesc = (a, b) => Number(b[1].createdAtMs || 0) - Number(a[1].createdAtMs || 0);
  tier2Evictable.sort(byCreatedDesc);
  tier1Evictable.sort(byCreatedDesc);
  const kept = [...protectedEntries];
  for (const pair of tier2Evictable) {
    if (kept.length >= targetMax) break;
    kept.push(pair);
  }
  for (const pair of tier1Evictable) {
    if (kept.length >= targetMax) break;
    kept.push(pair);
  }
  return { map: Object.fromEntries(kept), canAdmit: true };
}

export function trimSpecialistReceipts(list) {
  const items = (Array.isArray(list) ? list : []).filter(isPlainObject);
  const byScopeCount = new Map();
  const kept = [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    const sk = cleanStr(item.scopeKey) || '__global__';
    const count = byScopeCount.get(sk) || 0;
    if (count >= MAX_RECEIPTS_PER_SCOPE) continue;
    byScopeCount.set(sk, count + 1);
    kept.push(item);
    if (kept.length >= MAX_RECEIPTS_GLOBAL) break;
  }
  kept.reverse();
  return kept;
}

export function collectChallengerEventUids(events = []) {
  const out = [];
  for (const ev of Array.isArray(events) ? events : []) {
    const body = String(ev?.body || '');
    if (!body.includes('factory:challenger')) continue;
    const uid = cleanStr(ev?.event_uid);
    if (uid) out.push(uid);
  }
  return Array.from(new Set(out)).slice(-200);
}

export function sanitizeSpecialistText(raw = '', { extraPrefixes = [], knownSecretValues = [] } = {}) {
  let text = redactSensitiveText(String(raw || ''));
  text = text.replace(/\btok_[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_TOKEN]');
  const secrets = Array.from(
    new Set(
      (Array.isArray(knownSecretValues) ? knownSecretValues : Array.from(knownSecretValues || []))
        .map(cleanStr)
        .filter(Boolean)
    )
  ).sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    if (text.includes(secret)) {
      text = text.split(secret).join('[REDACTED_CONV]');
    }
  }
  for (const prefix of Array.isArray(extraPrefixes) ? extraPrefixes : []) {
    const clean = cleanStr(prefix);
    if (clean && text.includes(clean)) {
      text = text.split(clean).join('[REDACTED_PATH]');
    }
  }
  return text.trim();
}

function sanitizeHeterogeneityWarning(raw, opts = {}) {
  if (!isPlainObject(raw)) return null;
  return {
    sameHostModel: Boolean(raw.sameHostModel),
    matchedUnit: sanitizeSpecialistText(raw.matchedUnit || '', opts),
    hostId: cleanStr(raw.hostId),
    model: cleanStr(raw.model),
    message: sanitizeSpecialistText(raw.message || '', opts),
  };
}

export function sanitizeSpecialistReceipt(raw = {}, opts = {}) {
  const src = isPlainObject(raw) ? raw : {};
  const knownSecrets = [...(Array.isArray(opts.knownSecretValues) ? opts.knownSecretValues : [])];
  for (const convField of [src.conversationId, src.sessionId, src.targetConversationId, src.convId]) {
    const cleanConv = cleanStr(convField);
    if (cleanConv) knownSecrets.push(cleanConv);
  }
  const sanitizeOpts = { ...opts, knownSecretValues: knownSecrets };
  return {
    scopeKey: cleanStr(src.scopeKey),
    repo: cleanStr(src.repo),
    issueNumber: Number(src.issueNumber || 0),
    subscriptionId: cleanStr(src.subscriptionId),
    unit: sanitizeSpecialistText(src.unit || 'Challenger', sanitizeOpts),
    verdict: cleanStr(src.verdict).toLowerCase(),
    round: Number(src.round || 0),
    maxRounds: Number(src.maxRounds || DEFAULT_SPECIALIST_MAX_ROUNDS),
    headSha: cleanStr(src.headSha).toLowerCase(),
    heterogeneityWarning: sanitizeHeterogeneityWarning(src.heterogeneityWarning, sanitizeOpts),
    cleanupStatus: cleanStr(src.cleanupStatus),
    status: cleanStr(src.status),
    errorCode: normalizeSpecialistErrorCode(src.errorCode, ''),
    summary: sanitizeSpecialistText(src.summary || '', sanitizeOpts),
    createdAtMs: Number(src.createdAtMs || 0),
  };
}

export function collectKnownSpecialistSessionIds(db) {
  if (!db || typeof db.getKv !== 'function') return [];
  const ids = new Set();
  const roundsMap = db.getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
  if (isPlainObject(roundsMap)) {
    for (const r of Object.values(roundsMap)) {
      if (isPlainObject(r) && !r.__resetWatermark) {
        const sid = normalizeConversationId(r.sessionId || '');
        if (sid) ids.add(sid);
      }
    }
  }
  const sessionsMap = db.getKv(EPHEMERAL_SPECIALIST_SESSIONS_KV, {});
  if (isPlainObject(sessionsMap)) {
    for (const sid of Object.keys(sessionsMap)) {
      const cleanId = normalizeConversationId(sid);
      if (cleanId) ids.add(cleanId);
    }
  }
  return Array.from(ids);
}

function buildSanitizedActiveGuest(roundsMap, scopeKey, subId, unit, nowMs) {
  let latest = null;
  for (const entry of Object.values(isPlainObject(roundsMap) ? roundsMap : {})) {
    if (!isPlainObject(entry) || entry.__resetWatermark) continue;
    if (entry.status !== 'in_flight') continue;
    if (cleanStr(entry.scopeKey) !== scopeKey) continue;
    if (subId && cleanStr(entry.subscriptionId) !== subId) continue;
    if (Number(entry.deadlineMs || 0) <= nowMs) continue;
    if (!latest || Number(entry.createdAtMs || 0) >= Number(latest.createdAtMs || 0)) {
      latest = entry;
    }
  }
  if (!latest) return null;
  return {
    active: true,
    scopeKey,
    subscriptionId: cleanStr(latest.subscriptionId || subId),
    unit: cleanStr(unit || 'Challenger'),
    issueNumber: Number(latest.issueNumber || 0),
    round: Number(latest.round || 1),
    maxRounds: Number(latest.maxRounds || DEFAULT_SPECIALIST_MAX_ROUNDS),
    headSha: cleanStr(latest.headSha).toLowerCase(),
    status: 'in_flight',
    deadlineMs: Number(latest.deadlineMs || 0),
  };
}

function collectScopeSubs(allSubs, scopeKey) {
  return (Array.isArray(allSubs) ? allSubs : []).filter((sub) => {
    if (!isPlainObject(sub)) return false;
    return resolveSubscriptionScopeKey(sub) === scopeKey;
  });
}

function resolveScopeRepoName(cfg, scopeKey, scopedSubs) {
  const fromScope = parseScopeKey(scopeKey)?.repo;
  if (fromScope) return fromScope;
  const repoEntry = (Array.isArray(cfg?.repos) ? cfg.repos : []).find(
    (r) => (r?.scopeKey || resolveScopeComponents(r)?.scopeKey) === scopeKey
  );
  if (repoEntry?.repo) return cleanStr(repoEntry.repo);
  const subRepo = scopedSubs.find((s) => cleanStr(s?.repo))?.repo;
  return cleanStr(subRepo);
}

export function projectEphemeralSpecialists(
  baseState,
  { db = null, cfg = null, scopeKey = '', centerHostId = '', extraPrefixes = [], nowMs = Date.now() } = {}
) {
  if (!isPlainObject(baseState)) return baseState;
  const allSubs = [
    ...(Array.isArray(cfg?.subscriptions) ? cfg.subscriptions : []),
    ...(Array.isArray(baseState?.config?.subscriptions) ? baseState.config.subscriptions : []),
    ...(Array.isArray(baseState?.subscriptions) ? baseState.subscriptions : []),
  ];
  const dedupedSubs = [];
  const seenSubIds = new Set();
  for (const sub of allSubs) {
    if (!isPlainObject(sub)) continue;
    const id = cleanStr(sub.id);
    if (id && seenSubIds.has(id)) continue;
    if (id) seenSubIds.add(id);
    dedupedSubs.push(sub);
  }

  const ephemeralSubIds = new Set(
    dedupedSubs.filter((s) => isEphemeralSpecialist(s)).map((s) => cleanStr(s.id)).filter(Boolean)
  );

  let nextAgentStates = baseState.agentStates;
  let nextSyncSummary = baseState.syncSummary;
  if (isPlainObject(baseState.agentStates)) {
    nextAgentStates = {};
    nextSyncSummary = isPlainObject(baseState.syncSummary) ? { ...baseState.syncSummary } : null;
    for (const [sk, agents] of Object.entries(baseState.agentStates)) {
      if (!Array.isArray(agents)) {
        nextAgentStates[sk] = agents;
        continue;
      }
      const filtered = agents.filter(
        (a) =>
          a &&
          !ephemeralSubIds.has(cleanStr(a.subscriptionId)) &&
          cleanStr(a.lifecycle).toLowerCase() !== 'ephemeral'
      );
      nextAgentStates[sk] = filtered;
      if (nextSyncSummary && isPlainObject(nextSyncSummary[sk])) {
        nextSyncSummary[sk] = {
          ...nextSyncSummary[sk],
          activeAgentCount: filtered.filter((a) => a.status === 'busy').length,
          totalAgentCount: filtered.length,
        };
      }
    }
  }

  let nextPendingRebinds = baseState.pendingRebinds;
  if (isPlainObject(baseState.pendingRebinds) && Array.isArray(baseState.pendingRebinds.items)) {
    const filteredItems = baseState.pendingRebinds.items.filter(
      (item) => !ephemeralSubIds.has(cleanStr(item?.subscriptionId))
    );
    nextPendingRebinds = {
      ...baseState.pendingRebinds,
      items: filteredItems,
      totalCount: filteredItems.length,
      pendingCount: filteredItems.filter((i) => i.status === 'pending').length,
    };
  }

  const cleanScopeKey = cleanStr(scopeKey);
  const targetScopes = cleanScopeKey
    ? [cleanScopeKey]
    : Array.from(
        new Set([
          ...(Array.isArray(baseState.configuredScopeKeys) ? baseState.configuredScopeKeys : []),
          ...Object.keys(isPlainObject(nextAgentStates) ? nextAgentStates : {}),
        ])
      ).filter(Boolean);

  const roundsMap = db && typeof db.getKv === 'function' ? db.getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {}) : {};
  const rawReceipts =
    db && typeof db.getKv === 'function' ? db.getKv(EPHEMERAL_SPECIALIST_RECEIPTS_KV, []) : [];
  const knownConvIds = collectKnownSpecialistSessionIds(db);
  const sanitizeOpts = { extraPrefixes, knownSecretValues: knownConvIds };

  const ephemeralSpecialists = [];
  for (const sk of targetScopes) {
    const scopeSubs = collectScopeSubs(dedupedSubs, sk);
    const residentSubs = scopeSubs.filter((s) => !isEphemeralSpecialist(s));
    const specialistSubs = scopeSubs.filter((s) => isEphemeralSpecialist(s));
    const repo = resolveScopeRepoName(cfg || baseState.config, sk, scopeSubs);

    if (specialistSubs.length === 0) {
      const tpl = getBuiltinChallengerTemplate({ scopeKey: sk, repo, enabled: false, hostId: centerHostId });
      ephemeralSpecialists.push({
        subscriptionId: tpl.id,
        scopeKey: sk,
        repo,
        name: tpl.name,
        unit: tpl.unit,
        enabled: false,
        isTemplate: true,
        lifecycle: 'ephemeral',
        routeMode: 'ephemeral',
        hostId: tpl.hostId,
        nodeId: tpl.nodeId,
        model: tpl.model,
        fallbackModels: tpl.fallbackModels,
        specialist: tpl.specialist,
        heterogeneityWarning: evaluateHeterogeneityWarning(tpl, residentSubs, { centerHostId }),
        activeGuest: null,
      });
      continue;
    }

    for (const sub of specialistSubs) {
      const specialist = projectSpecialistConfig(sub.specialist);
      const heterogeneityWarning = sanitizeHeterogeneityWarning(
        evaluateHeterogeneityWarning(sub, residentSubs, { centerHostId }),
        sanitizeOpts
      );
      const activeGuest = buildSanitizedActiveGuest(roundsMap, sk, cleanStr(sub.id), sub.unit, nowMs);
      ephemeralSpecialists.push({
        subscriptionId: cleanStr(sub.id),
        scopeKey: sk,
        repo: cleanStr(sub.repo || repo),
        name: cleanStr(sub.name || sub.unit || 'Challenger'),
        unit: cleanStr(sub.unit || sub.name || 'Challenger'),
        enabled: sub.enabled !== false,
        isTemplate: false,
        lifecycle: 'ephemeral',
        routeMode: 'ephemeral',
        hostId: cleanStr(sub.hostId),
        nodeId: cleanStr(sub.nodeId),
        model: cleanStr(sub.model || 'pro'),
        fallbackModels: Array.isArray(sub.fallbackModels) ? sub.fallbackModels.map(cleanStr).filter(Boolean) : [],
        specialist,
        heterogeneityWarning,
        activeGuest,
      });
    }
  }

  const targetScopeSet = new Set(targetScopes);
  const receiptsList = Array.isArray(rawReceipts)
    ? rawReceipts
    : isPlainObject(rawReceipts)
      ? Object.values(rawReceipts).flatMap((v) => (Array.isArray(v) ? v : isPlainObject(v) ? [v] : []))
      : [];
  const ephemeralReceipts = receiptsList
    .filter((r) => isPlainObject(r))
    .map((r) => sanitizeSpecialistReceipt(r, sanitizeOpts))
    .filter((r) => targetScopeSet.size === 0 || !r.scopeKey || targetScopeSet.has(r.scopeKey))
    .slice(-MAX_RECEIPTS_PER_SCOPE)
    .reverse();

  return {
    ...baseState,
    agentStates: nextAgentStates,
    ...(nextSyncSummary ? { syncSummary: nextSyncSummary } : {}),
    ...(nextPendingRebinds ? { pendingRebinds: nextPendingRebinds } : {}),
    ephemeralSpecialists,
    ephemeralReceipts,
  };
}

export function getSpecialistSessionMarker(db, sessionId) {
  const cleanId = normalizeConversationId(sessionId);
  if (!db || !cleanId || typeof db.getKv !== 'function') return null;
  const raw = db.getKv(EPHEMERAL_SPECIALIST_SESSIONS_KV, {});
  const marker = isPlainObject(raw) ? raw[cleanId] : null;
  return isPlainObject(marker) ? marker : null;
}

function findRoundEntryBySessionId(db, sessionId) {
  const cleanId = normalizeConversationId(sessionId);
  if (!db || !cleanId || typeof db.getKv !== 'function') return null;
  const raw = db.getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
  if (!isPlainObject(raw)) return null;
  for (const entry of Object.values(raw)) {
    if (!isPlainObject(entry) || entry.__resetWatermark) continue;
    if (normalizeConversationId(entry.sessionId || '') === cleanId) return entry;
  }
  return null;
}

export function isDeleteForbiddenForSession(db, cfg, entry) {
  const sessionId = normalizeConversationId(
    typeof entry === 'string' ? entry : entry?.conversationId || entry?.sessionId || ''
  );
  const subId = cleanStr(typeof entry === 'object' && entry ? entry.subscriptionId : '');
  if (subId && Array.isArray(cfg?.subscriptions)) {
    const sub = cfg.subscriptions.find((s) => s && s.id === subId) || null;
    if (isEphemeralSpecialist(sub)) return true;
  }
  if (sessionId && getSpecialistSessionMarker(db, sessionId)) return true;
  if (sessionId && findRoundEntryBySessionId(db, sessionId)) return true;
  return false;
}

export function resolveSpecialistCleanupPolicy(db, cfg, entry) {
  const sessionId = normalizeConversationId(
    typeof entry === 'string' ? entry : entry?.conversationId || entry?.sessionId || ''
  );
  const subId = cleanStr(typeof entry === 'object' && entry ? entry.subscriptionId : '');
  if (subId && Array.isArray(cfg?.subscriptions)) {
    const sub = cfg.subscriptions.find((s) => s && s.id === subId) || null;
    if (isEphemeralSpecialist(sub)) return projectSpecialistConfig(sub.specialist).cleanupPolicy;
  }
  const marker = sessionId ? getSpecialistSessionMarker(db, sessionId) : null;
  if (marker) return cleanStr(marker.cleanupPolicy).toLowerCase() === 'keep' ? 'keep' : 'archive';
  if (sessionId && findRoundEntryBySessionId(db, sessionId)) return 'archive';
  return '';
}

export function collectActiveSpecialistSessionIds(db, _cfg, nowMs = Date.now()) {
  if (!db || typeof db.getKv !== 'function') return [];
  const raw = db.getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
  if (!isPlainObject(raw)) return [];
  const active = new Set();
  for (const entry of Object.values(raw)) {
    if (!isPlainObject(entry) || entry.__resetWatermark) continue;
    if (entry.status !== 'in_flight') continue;
    const deadlineMs = Number(entry.deadlineMs || 0);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= nowMs) continue;
    const sid = normalizeConversationId(entry.sessionId || '');
    if (sid) active.add(sid);
  }
  return Array.from(active);
}

export function listRoundsForIssueSub(db, scopeKey, issueNumber, subscriptionId) {
  if (!db || typeof db.getKv !== 'function') return [];
  const raw = db.getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
  if (!isPlainObject(raw)) return [];
  const cleanScope = cleanStr(scopeKey);
  const cleanSub = cleanStr(subscriptionId);
  const num = Number(issueNumber);
  return Object.entries(raw)
    .filter(([, v]) => {
      if (!isPlainObject(v) || v.__resetWatermark) return false;
      return (
        cleanStr(v.scopeKey) === cleanScope &&
        Number(v.issueNumber) === num &&
        cleanStr(v.subscriptionId) === cleanSub
      );
    })
    .map(([key, value]) => ({ key, ...value }));
}

export function hasActiveBlockingRound(db, { scopeKey, issueNumber, subscriptionId, nowMs = Date.now() }) {
  return listRoundsForIssueSub(db, scopeKey, issueNumber, subscriptionId).some(
    (r) =>
      (r.status === 'in_flight' && Number(r.deadlineMs || 0) > nowMs) ||
      r.status === 'circuit_break_pending' ||
      Boolean(r.circuitBroken)
  );
}
