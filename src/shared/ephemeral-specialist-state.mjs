import crypto from 'node:crypto';
import { normalizeConversationId } from './config.mjs';
import {
  DEFAULT_SPECIALIST_MAX_ROUNDS,
  isEphemeralSpecialist,
  projectSpecialistConfig,
} from './ephemeral-specialist.mjs';
import {
  ALLOWED_SPECIALIST_ERROR_CODES,
  EPHEMERAL_SPECIALIST_RECEIPTS_KV,
  EPHEMERAL_SPECIALIST_ROUNDS_KV,
  EPHEMERAL_SPECIALIST_SESSIONS_KV,
  MAX_RECEIPTS_PER_SCOPE,
  collectKnownSpecialistSessionIds,
  normalizeSpecialistErrorCode,
  projectEphemeralSpecialists,
  sanitizeSpecialistReceipt,
  sanitizeSpecialistText,
} from './ephemeral-specialist-projection.mjs';
import { runImmediateKvTx } from './pending-rebinds-store.mjs';

export {
  ALLOWED_SPECIALIST_ERROR_CODES,
  EPHEMERAL_SPECIALIST_RECEIPTS_KV,
  EPHEMERAL_SPECIALIST_ROUNDS_KV,
  EPHEMERAL_SPECIALIST_SESSIONS_KV,
  collectKnownSpecialistSessionIds,
  normalizeSpecialistErrorCode,
  projectEphemeralSpecialists,
  sanitizeSpecialistReceipt,
  sanitizeSpecialistText,
};

const MAX_RECEIPTS_GLOBAL = 1000;
const MAX_ROUND_ENTRIES = 500;
const MAX_SESSION_MARKERS = 2000;
const RESET_WATERMARK_PREFIX = '__reset__:';

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function cleanStr(value) {
  return typeof value === 'string'
    ? value.trim()
    : value === undefined || value === null
      ? ''
      : String(value).trim();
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

function isProtectedRoundEntry(v) {
  if (!isPlainObject(v)) return false;
  return (
    v.status === 'in_flight' ||
    v.status === 'circuit_break_pending' ||
    Boolean(v.circuitBroken) ||
    Boolean(v.inHumanGate)
  );
}

function trimRoundsMapForAdmit(roundsMap, targetMax = MAX_ROUND_ENTRIES) {
  const entries = Object.entries(isPlainObject(roundsMap) ? roundsMap : {}).filter(([, v]) =>
    isPlainObject(v)
  );
  if (entries.length <= targetMax) {
    return { map: Object.fromEntries(entries), canAdmit: true };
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
    return { map: Object.fromEntries(entries), canAdmit: false };
  }

  const byRecency = (a, b) =>
    Number(b[1].updatedAtMs || b[1].createdAtMs || b[1].resetAtMs || 0) -
    Number(a[1].updatedAtMs || a[1].createdAtMs || a[1].resetAtMs || 0);
  watermarks.sort(byRecency);
  reclaimable.sort(byRecency);

  const kept = [...protectedEntries];
  for (const pair of watermarks) {
    if (kept.length >= targetMax) break;
    kept.push(pair);
  }
  for (const pair of reclaimable) {
    if (kept.length >= targetMax) break;
    kept.push(pair);
  }
  return { map: Object.fromEntries(kept), canAdmit: true };
}

function trimRoundsMap(roundsMap) {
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

function trimSessionsMapForAdmit(sessionsMap, db = null, targetMax = MAX_SESSION_MARKERS) {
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
    if (cleanStatus === 'deleted') {
      tier1Evictable.push(pair);
    } else if (inScanWindow.has(id) || activeRoundSessionIds.has(id)) {
      protectedEntries.push(pair);
    } else if (inDispatchLog.has(id)) {
      tier2Evictable.push(pair);
    } else {
      tier1Evictable.push(pair);
    }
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

export function buildSpecialistRoundKey(scopeKey, issueNumber, subscriptionId, headSha) {
  return `${cleanStr(scopeKey)}|${Number(issueNumber)}|${cleanStr(subscriptionId)}|${cleanStr(headSha).toLowerCase()}`;
}

function buildResetWatermarkKey(scopeKey, issueNumber, subscriptionId) {
  return `${RESET_WATERMARK_PREFIX}${cleanStr(scopeKey)}|${Number(issueNumber)}|${cleanStr(subscriptionId)}`;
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

export function appendSpecialistReceipt(
  db,
  receipt,
  { nowMs = Date.now(), knownSecretValues = [], dedupeConsecutiveSkip = false } = {}
) {
  if (!db) return null;
  const mergedSecrets = [...collectKnownSpecialistSessionIds(db), ...knownSecretValues];
  const sanitized = sanitizeSpecialistReceipt(
    { ...receipt, createdAtMs: Number(receipt?.createdAtMs || nowMs) },
    { knownSecretValues: mergedSecrets }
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

export function canAdmitSpecialistSessionOwnership(
  db,
  { excludeRoundKey = '', claimCreatedAtMs = 0, claimId = '' } = {}
) {
  if (!db) return false;
  return runImmediateKvTx(db, ({ getKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_SESSIONS_KV, {});
    const map = isPlainObject(prev) ? prev : {};
    const roundsRaw = getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    const roundsMap = isPlainObject(roundsRaw) ? roundsRaw : {};
    let reservedBefore = 0;
    for (const [rk, rv] of Object.entries(roundsMap)) {
      if (!isPlainObject(rv) || rv.__resetWatermark) continue;
      if (excludeRoundKey && rk === excludeRoundKey) continue;
      if (rv.status !== 'in_flight' || normalizeConversationId(rv.sessionId || '')) continue;
      if (claimId) {
        const rCreated = Number(rv.createdAtMs || 0);
        if (rCreated > claimCreatedAtMs) continue;
        if (rCreated === claimCreatedAtMs && String(rv.claimId || '') >= String(claimId)) continue;
      }
      reservedBefore += 1;
    }
    const targetMax = Math.max(0, MAX_SESSION_MARKERS - 1 - reservedBefore);
    return trimSessionsMapForAdmit(map, db, targetMax).canAdmit;
  });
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
  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_SESSIONS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    if (isPlainObject(map[cleanId])) {
      return map[cleanId];
    }
    const trimmed = trimSessionsMapForAdmit(map, db, MAX_SESSION_MARKERS - 1);
    if (!trimmed.canAdmit) {
      return null;
    }
    trimmed.map[cleanId] = record;
    setKv(EPHEMERAL_SPECIALIST_SESSIONS_KV, trimmed.map, nowMs);
    return record;
  });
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
  if (marker) {
    return cleanStr(marker.cleanupPolicy).toLowerCase() === 'keep' ? 'keep' : 'archive';
  }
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

export function syncSpecialistIssueReset(
  db,
  {
    scopeKey,
    issueNumber,
    subscriptionId,
    isHumanGate = false,
    hasTriggerLabel = false,
    specRev = '',
    existingEvents = [],
    nowMs = Date.now(),
  }
) {
  if (!db) return { reset: false, reason: '', clearedSessions: [], clearedEntries: [] };
  const cleanScope = cleanStr(scopeKey);
  const cleanSub = cleanStr(subscriptionId);
  const num = Number(issueNumber);
  const cleanSpecRev = cleanStr(specRev);
  const wmKey = buildResetWatermarkKey(cleanScope, num, cleanSub);
  const eventUids = collectChallengerEventUids(existingEvents);

  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    const matchingKeys = [];
    for (const [k, v] of Object.entries(map)) {
      if (!isPlainObject(v) || v.__resetWatermark) continue;
      if (
        cleanStr(v.scopeKey) === cleanScope &&
        Number(v.issueNumber) === num &&
        cleanStr(v.subscriptionId) === cleanSub
      ) {
        matchingKeys.push(k);
      }
    }
    if (matchingKeys.length === 0) {
      return { reset: false, reason: '', clearedSessions: [], clearedEntries: [] };
    }

    const exitedHumanGate =
      !isHumanGate && matchingKeys.some((k) => Boolean(map[k]?.inHumanGate));
    const specRevChanged = matchingKeys.some(
      (k) => map[k]?.specRev !== undefined && cleanStr(map[k].specRev) !== cleanSpecRev
    );

    if (exitedHumanGate || specRevChanged) {
      const clearedSessions = [];
      const clearedEntries = [];
      const priorExcluded = Array.isArray(map[wmKey]?.excludedEventUids) ? map[wmKey].excludedEventUids : [];
      const mergedUids = new Set([...priorExcluded, ...eventUids]);
      for (const k of matchingKeys) {
        const entry = map[k];
        const sid = normalizeConversationId(entry?.sessionId || '');
        if (entry?.status === 'in_flight' && sid) {
          clearedSessions.push(sid);
          clearedEntries.push({
            sessionId: sid,
            round: Number(entry.round || 0),
            headSha: cleanStr(entry.headSha).toLowerCase(),
          });
        }
        for (const uid of Array.isArray(entry?.excludedEventUids) ? entry.excludedEventUids : []) {
          mergedUids.add(uid);
        }
        delete map[k];
      }
      map[wmKey] = {
        __resetWatermark: true,
        scopeKey: cleanScope,
        issueNumber: num,
        subscriptionId: cleanSub,
        specRev: cleanSpecRev,
        resetAtMs: nowMs,
        updatedAtMs: nowMs,
        excludedEventUids: Array.from(mergedUids).slice(-200),
      };
      setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimRoundsMap(map), nowMs);
      return {
        reset: true,
        reason: exitedHumanGate ? 'human_gate_exited' : 'spec_rev_changed',
        clearedSessions,
        clearedEntries,
      };
    }

    if (isHumanGate) {
      let updated = false;
      for (const k of matchingKeys) {
        const entry = map[k];
        const realHumanGateEntry =
          Boolean(entry?.labelsTransitioned) ||
          (!hasTriggerLabel && entry?.status !== 'circuit_break_pending');
        if (realHumanGateEntry && !entry?.inHumanGate) {
          map[k] = { ...entry, inHumanGate: true, updatedAtMs: nowMs };
          updated = true;
        }
      }
      if (updated) setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, map, nowMs);
    }
    return { reset: false, reason: '', clearedSessions: [], clearedEntries: [] };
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
      if (!isPlainObject(v) || v.__resetWatermark) return false;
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
    existingEvents = [],
    deadlineMs,
    nowMs = Date.now(),
  }
) {
  const roundKey = buildSpecialistRoundKey(scopeKey, issueNumber, subscriptionId, headSha);
  const cleanScope = cleanStr(scopeKey);
  const cleanSub = cleanStr(subscriptionId);
  const cleanSha = cleanStr(headSha).toLowerCase();
  const num = Number(issueNumber);
  const wmKey = buildResetWatermarkKey(cleanScope, num, cleanSub);
  const currentEventUids = collectChallengerEventUids(existingEvents);

  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    if (isPlainObject(map[roundKey]) && !map[roundKey].__resetWatermark) {
      return { claimed: false, roundKey, entry: map[roundKey] };
    }
    let maxPrevRound = 0;
    const priorExcluded = new Set(currentEventUids);
    const wm = isPlainObject(map[wmKey]) && map[wmKey].__resetWatermark ? map[wmKey] : null;
    if (wm) {
      for (const uid of Array.isArray(wm.excludedEventUids) ? wm.excludedEventUids : []) {
        priorExcluded.add(uid);
      }
    }
    for (const v of Object.values(map)) {
      if (!isPlainObject(v) || v.__resetWatermark) continue;
      if (
        cleanStr(v.scopeKey) === cleanScope &&
        Number(v.issueNumber) === num &&
        cleanStr(v.subscriptionId) === cleanSub &&
        (v.status === 'completed' || v.status === 'in_flight' || v.status === 'circuit_break_pending')
      ) {
        maxPrevRound = Math.max(maxPrevRound, Number(v.round || 0));
      }
    }
    const nextRound = maxPrevRound + 1;
    const minCreatedAtMs = Math.max(Number(nowMs || 0), Number(wm?.resetAtMs || 0));
    const entry = {
      claimId: crypto.randomUUID(),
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
      labelsTransitioned: false,
      commentPosted: false,
      sessionCleaned: false,
      escalationToken: '',
      minCreatedAtMs,
      excludedEventUids: Array.from(priorExcluded).slice(-200),
      deadlineMs: Number(deadlineMs),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    const trimmed = trimRoundsMapForAdmit(map, MAX_ROUND_ENTRIES - 1);
    if (!trimmed.canAdmit) {
      return { claimed: false, capacityExhausted: true, roundKey, entry: null };
    }
    trimmed.map[roundKey] = entry;
    setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimmed.map, nowMs);
    return { claimed: true, roundKey, entry };
  });
}

export function transitionSpecialistRoundEntry(
  db,
  roundKey,
  { expectedClaimId, expectedRound, expectedStatus, allowedStatuses, patchOrFn } = {},
  nowMs = Date.now()
) {
  if (!db || !roundKey) return { transitioned: false, entry: null };
  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    const existing = isPlainObject(map[roundKey]) && !map[roundKey].__resetWatermark ? map[roundKey] : null;
    if (!existing) return { transitioned: false, entry: null };
    if (expectedClaimId !== undefined && existing.claimId !== expectedClaimId) {
      return { transitioned: false, entry: existing };
    }
    if (expectedRound !== undefined && Number(existing.round) !== Number(expectedRound)) {
      return { transitioned: false, entry: existing };
    }
    if (expectedStatus !== undefined && existing.status !== expectedStatus) {
      return { transitioned: false, entry: existing };
    }
    if (Array.isArray(allowedStatuses) && !allowedStatuses.includes(existing.status)) {
      return { transitioned: false, entry: existing };
    }
    const patch = typeof patchOrFn === 'function' ? patchOrFn(existing) : patchOrFn;
    if (!isPlainObject(patch)) return { transitioned: false, entry: existing };
    const updated = { ...existing, ...patch, updatedAtMs: nowMs };
    map[roundKey] = updated;
    setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimRoundsMap(map), nowMs);
    return { transitioned: true, entry: updated };
  });
}

export function updateSpecialistRoundEntry(db, roundKey, patchOrFn, nowMs = Date.now()) {
  const res = transitionSpecialistRoundEntry(db, roundKey, { patchOrFn }, nowMs);
  return res.transitioned ? res.entry : null;
}
