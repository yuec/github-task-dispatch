import { normalizeConversationId } from './config.mjs';
import {
  DEFAULT_SPECIALIST_MAX_ROUNDS,
  evaluateHeterogeneityWarning,
  getBuiltinChallengerTemplate,
  isEphemeralSpecialist,
  projectSpecialistConfig,
} from './ephemeral-specialist.mjs';
import { redactSensitiveText } from './github-projects-helpers.mjs';
import { runImmediateKvTx } from './pending-rebinds-store.mjs';
import { parseScopeKey, resolveScopeComponents, resolveSubscriptionScopeKey } from './scope-key.mjs';

export const EPHEMERAL_SPECIALIST_RECEIPTS_KV = 'ephemeral_specialist_receipts';
export const EPHEMERAL_SPECIALIST_ROUNDS_KV = 'ephemeral_specialist_rounds';
export const EPHEMERAL_SPECIALIST_SESSIONS_KV = 'ephemeral_specialist_sessions';

const MAX_RECEIPTS_PER_SCOPE = 200;
const MAX_RECEIPTS_GLOBAL = 1000;
const MAX_ROUND_ENTRIES = 500;
const MAX_SESSION_MARKERS = 2000;

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function cleanStr(value) {
  return typeof value === 'string'
    ? value.trim()
    : value === undefined || value === null
      ? ''
      : String(value).trim();
}

export function sanitizeSpecialistText(raw = '', { extraPrefixes = [], knownSecretValues = [] } = {}) {
  let text = redactSensitiveText(String(raw || ''));
  text = text.replace(/\btok_[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_TOKEN]');
  for (const secret of Array.isArray(knownSecretValues) ? knownSecretValues : []) {
    const clean = cleanStr(secret);
    if (clean && text.includes(clean)) {
      text = text.split(clean).join('[REDACTED_CONV]');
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
  for (const convField of [src.conversationId, src.sessionId, src.targetConversationId]) {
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
    errorCode: cleanStr(src.errorCode),
    summary: sanitizeSpecialistText(src.summary || '', sanitizeOpts),
    createdAtMs: Number(src.createdAtMs || 0),
  };
}

function trimReceipts(list) {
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

function trimRoundsMap(roundsMap) {
  const entries = Object.entries(isPlainObject(roundsMap) ? roundsMap : {}).filter(([, v]) =>
    isPlainObject(v)
  );
  if (entries.length <= MAX_ROUND_ENTRIES) return Object.fromEntries(entries);
  entries.sort((a, b) => {
    const aLive = a[1].status === 'in_flight' ? 1 : 0;
    const bLive = b[1].status === 'in_flight' ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    return Number(b[1].updatedAtMs || b[1].createdAtMs || 0) - Number(a[1].updatedAtMs || a[1].createdAtMs || 0);
  });
  return Object.fromEntries(entries.slice(0, MAX_ROUND_ENTRIES));
}

function trimSessionsMap(sessionsMap) {
  const entries = Object.entries(isPlainObject(sessionsMap) ? sessionsMap : {}).filter(([, v]) =>
    isPlainObject(v)
  );
  if (entries.length <= MAX_SESSION_MARKERS) return Object.fromEntries(entries);
  entries.sort((a, b) => Number(b[1].createdAtMs || 0) - Number(a[1].createdAtMs || 0));
  return Object.fromEntries(entries.slice(0, MAX_SESSION_MARKERS));
}

export function buildSpecialistRoundKey(scopeKey, issueNumber, subscriptionId, headSha) {
  return `${cleanStr(scopeKey)}|${Number(issueNumber)}|${cleanStr(subscriptionId)}|${cleanStr(headSha).toLowerCase()}`;
}

export function appendSpecialistReceipt(
  db,
  receipt,
  { nowMs = Date.now(), knownSecretValues = [], dedupeConsecutiveSkip = false } = {}
) {
  if (!db) return null;
  const sanitized = sanitizeSpecialistReceipt(
    { ...receipt, createdAtMs: Number(receipt?.createdAtMs || nowMs) },
    { knownSecretValues }
  );
  runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_RECEIPTS_KV, []);
    const list = Array.isArray(prev) ? prev : [];
    if (dedupeConsecutiveSkip) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const last = list[i];
        if (!isPlainObject(last)) continue;
        if (
          cleanStr(last.scopeKey) === sanitized.scopeKey &&
          Number(last.issueNumber) === sanitized.issueNumber &&
          cleanStr(last.subscriptionId) === sanitized.subscriptionId
        ) {
          if (
            cleanStr(last.status) === sanitized.status &&
            cleanStr(last.errorCode) === sanitized.errorCode &&
            cleanStr(last.headSha) === sanitized.headSha
          ) {
            return;
          }
          break;
        }
      }
    }
    const next = trimReceipts([...list, sanitized]);
    setKv(EPHEMERAL_SPECIALIST_RECEIPTS_KV, next, nowMs);
  });
  return sanitized;
}

export function recordSpecialistSessionOwnership(
  db,
  { sessionId, subscriptionId, cleanupPolicy = 'archive', scopeKey = '', number = 0 },
  nowMs = Date.now()
) {
  const cleanId = normalizeConversationId(sessionId);
  if (!db || !cleanId) return null;
  const record = {
    subscriptionId: cleanStr(subscriptionId),
    cleanupPolicy: cleanStr(cleanupPolicy).toLowerCase() === 'keep' ? 'keep' : 'archive',
    scopeKey: cleanStr(scopeKey),
    number: Number(number || 0),
    createdAtMs: Number(nowMs || Date.now()),
  };
  runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_SESSIONS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    map[cleanId] = record;
    setKv(EPHEMERAL_SPECIALIST_SESSIONS_KV, trimSessionsMap(map), nowMs);
  });
  return record;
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
    if (!isPlainObject(entry)) continue;
    if (normalizeConversationId(entry.sessionId || '') === cleanId) {
      return entry;
    }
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
    if (isEphemeralSpecialist(sub)) {
      return true;
    }
  }

  if (sessionId && getSpecialistSessionMarker(db, sessionId)) {
    return true;
  }

  if (sessionId && findRoundEntryBySessionId(db, sessionId)) {
    return true;
  }

  return false;
}

export function resolveSpecialistCleanupPolicy(db, cfg, entry) {
  const sessionId = normalizeConversationId(
    typeof entry === 'string' ? entry : entry?.conversationId || entry?.sessionId || ''
  );
  const subId = cleanStr(typeof entry === 'object' && entry ? entry.subscriptionId : '');

  if (subId && Array.isArray(cfg?.subscriptions)) {
    const sub = cfg.subscriptions.find((s) => s && s.id === subId) || null;
    if (isEphemeralSpecialist(sub)) {
      return projectSpecialistConfig(sub.specialist).cleanupPolicy;
    }
  }

  const marker = sessionId ? getSpecialistSessionMarker(db, sessionId) : null;
  if (marker) {
    return cleanStr(marker.cleanupPolicy).toLowerCase() === 'keep' ? 'keep' : 'archive';
  }

  if (sessionId && findRoundEntryBySessionId(db, sessionId)) {
    return 'archive';
  }

  return '';
}

export function collectActiveSpecialistSessionIds(db, _cfg, nowMs = Date.now()) {
  if (!db || typeof db.getKv !== 'function') return [];
  const raw = db.getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
  if (!isPlainObject(raw)) return [];
  const active = new Set();
  for (const entry of Object.values(raw)) {
    if (!isPlainObject(entry)) continue;
    if (entry.status !== 'in_flight') continue;
    const deadlineMs = Number(entry.deadlineMs || 0);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= nowMs) continue;
    const sid = normalizeConversationId(entry.sessionId || '');
    if (sid) active.add(sid);
  }
  return Array.from(active);
}

export function syncSpecialistIssueReset(
  db,
  { scopeKey, issueNumber, subscriptionId, isHumanGate = false, specRev = '', nowMs = Date.now() }
) {
  if (!db) return { reset: false, reason: '' };
  const cleanScope = cleanStr(scopeKey);
  const cleanSub = cleanStr(subscriptionId);
  const num = Number(issueNumber);
  const cleanSpecRev = cleanStr(specRev);
  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    const matchingKeys = [];
    for (const [k, v] of Object.entries(map)) {
      if (!isPlainObject(v)) continue;
      if (
        cleanStr(v.scopeKey) === cleanScope &&
        Number(v.issueNumber) === num &&
        cleanStr(v.subscriptionId) === cleanSub
      ) {
        matchingKeys.push(k);
      }
    }
    if (matchingKeys.length === 0) {
      return { reset: false, reason: '' };
    }

    const exitedHumanGate =
      !isHumanGate && matchingKeys.some((k) => Boolean(map[k]?.inHumanGate));
    const specRevChanged = matchingKeys.some(
      (k) => map[k]?.specRev !== undefined && cleanStr(map[k].specRev) !== cleanSpecRev
    );

    if (exitedHumanGate || specRevChanged) {
      for (const k of matchingKeys) {
        delete map[k];
      }
      setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, map, nowMs);
      return {
        reset: true,
        reason: exitedHumanGate ? 'human_gate_exited' : 'spec_rev_changed',
      };
    }

    if (isHumanGate) {
      let updated = false;
      for (const k of matchingKeys) {
        if (!map[k]?.inHumanGate) {
          map[k] = { ...map[k], inHumanGate: true, updatedAtMs: nowMs };
          updated = true;
        }
      }
      if (updated) {
        setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, map, nowMs);
      }
    }
    return { reset: false, reason: '' };
  });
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
      if (!isPlainObject(v)) return false;
      return (
        cleanStr(v.scopeKey) === cleanScope &&
        Number(v.issueNumber) === num &&
        cleanStr(v.subscriptionId) === cleanSub
      );
    })
    .map(([key, value]) => ({ key, ...value }));
}

export function claimSpecialistRoundSlot(
  db,
  {
    scopeKey,
    issueNumber,
    subscriptionId,
    headSha,
    maxRounds = DEFAULT_SPECIALIST_MAX_ROUNDS,
    specRev = '',
    deadlineMs,
    nowMs = Date.now(),
  }
) {
  const roundKey = buildSpecialistRoundKey(scopeKey, issueNumber, subscriptionId, headSha);
  const cleanScope = cleanStr(scopeKey);
  const cleanSub = cleanStr(subscriptionId);
  const cleanSha = cleanStr(headSha).toLowerCase();
  const num = Number(issueNumber);

  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    if (isPlainObject(map[roundKey])) {
      return { claimed: false, roundKey, entry: map[roundKey] };
    }
    let maxPrevRound = 0;
    for (const v of Object.values(map)) {
      if (!isPlainObject(v)) continue;
      if (
        cleanStr(v.scopeKey) === cleanScope &&
        Number(v.issueNumber) === num &&
        cleanStr(v.subscriptionId) === cleanSub &&
        (v.status === 'completed' || v.status === 'in_flight')
      ) {
        maxPrevRound = Math.max(maxPrevRound, Number(v.round || 0));
      }
    }
    const nextRound = maxPrevRound + 1;
    const entry = {
      scopeKey: cleanScope,
      issueNumber: num,
      subscriptionId: cleanSub,
      headSha: cleanSha,
      status: 'in_flight',
      sessionId: '',
      round: nextRound,
      maxRounds: Number(maxRounds || DEFAULT_SPECIALIST_MAX_ROUNDS),
      specRev: cleanStr(specRev),
      inHumanGate: false,
      circuitBroken: false,
      deadlineMs: Number(deadlineMs),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    map[roundKey] = entry;
    setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimRoundsMap(map), nowMs);
    return { claimed: true, roundKey, entry };
  });
}

export function updateSpecialistRoundEntry(db, roundKey, patchOrFn, nowMs = Date.now()) {
  if (!db || !roundKey) return null;
  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    const existing = isPlainObject(map[roundKey]) ? map[roundKey] : null;
    if (!existing) return null;
    const patch = typeof patchOrFn === 'function' ? patchOrFn(existing) : patchOrFn;
    if (!isPlainObject(patch)) return existing;
    const updated = { ...existing, ...patch, updatedAtMs: nowMs };
    map[roundKey] = updated;
    setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimRoundsMap(map), nowMs);
    return updated;
  });
}

function buildSanitizedActiveGuest(roundsMap, scopeKey, subId, unit, nowMs) {
  let latest = null;
  for (const entry of Object.values(isPlainObject(roundsMap) ? roundsMap : {})) {
    if (!isPlainObject(entry)) continue;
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
    const sk = resolveSubscriptionScopeKey(sub);
    return sk === scopeKey;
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
  const knownConvIds = [];
  if (isPlainObject(roundsMap)) {
    for (const r of Object.values(roundsMap)) {
      if (isPlainObject(r) && cleanStr(r.sessionId)) knownConvIds.push(cleanStr(r.sessionId));
    }
  }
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
