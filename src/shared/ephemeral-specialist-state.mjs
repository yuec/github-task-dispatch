import crypto from 'node:crypto';
import { normalizeConversationId } from './config.mjs';
import {
  DEFAULT_SPECIALIST_MAX_ROUNDS,
  projectSpecialistConfig,
} from './ephemeral-specialist.mjs';
import {
  EPHEMERAL_SPECIALIST_RECEIPTS_KV,
  EPHEMERAL_SPECIALIST_ROUNDS_KV,
  EPHEMERAL_SPECIALIST_SESSIONS_KV,
  advanceRecordSameRevTimestamp,
  collectChallengerEventUids,
  collectKnownSpecialistSessionIds,
  isSnapshotStaleAgainstRecord,
  parseSpecRevOrder,
  sanitizeSpecialistReceipt,
  sanitizeSpecialistText,
  trimSpecialistReceipts,
} from './ephemeral-specialist-projection.mjs';
import { runImmediateKvTx } from './pending-rebinds-store.mjs';

export {
  ALLOWED_SPECIALIST_ERROR_CODES,
  collectActiveSpecialistSessionIds,
  getSpecialistSessionMarker,
  hasActiveBlockingRound,
  isDeleteForbiddenForSession,
  listRoundsForIssueSub,
  normalizeSpecialistErrorCode,
  projectEphemeralSpecialists,
  resolveSpecialistCleanupPolicy,
} from './ephemeral-specialist-projection.mjs';

export {
  EPHEMERAL_SPECIALIST_RECEIPTS_KV,
  EPHEMERAL_SPECIALIST_ROUNDS_KV,
  EPHEMERAL_SPECIALIST_SESSIONS_KV,
  collectChallengerEventUids,
  collectKnownSpecialistSessionIds,
  isSnapshotStaleAgainstRecord,
  parseSpecRevOrder,
  sanitizeSpecialistReceipt,
  sanitizeSpecialistText,
};

const MAX_ROUND_ENTRIES = 500;
const MAX_SESSION_MARKERS = 2000;
const RESET_WATERMARK_PREFIX = '__reset__:';
const PR_SNAPSHOT_PREFIX = '__prSnapshot__:';

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function cleanStr(value) {
  return typeof value === 'string'
    ? value.trim()
    : value === undefined || value === null
      ? ''
      : String(value).trim();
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

function buildPrSnapshotKey(scopeKey) {
  return `${PR_SNAPSHOT_PREFIX}${cleanStr(scopeKey)}`;
}

function listIssueSubPairs(map, cleanScope, num, cleanSub) {
  const out = [];
  for (const [k, v] of Object.entries(map)) {
    if (!isPlainObject(v) || v.__resetWatermark) continue;
    if (cleanStr(v.scopeKey) === cleanScope && Number(v.issueNumber) === num && cleanStr(v.subscriptionId) === cleanSub) {
      out.push([k, v]);
    }
  }
  return out;
}

function buildResetWatermarkRecord(wm, { scopeKey, issueNumber, subscriptionId, specRev, itemUpdatedAtMs, eventUids, nowMs }) {
  const merged = new Set([...(Array.isArray(wm?.excludedEventUids) ? wm.excludedEventUids : []), ...(eventUids || [])]);
  return {
    __resetWatermark: true,
    scopeKey,
    issueNumber,
    subscriptionId,
    specRev,
    itemUpdatedAtMs,
    resetAtMs: wm ? Math.max(Number(wm.resetAtMs || 0), nowMs) : nowMs,
    updatedAtMs: nowMs,
    excludedEventUids: Array.from(merged).slice(-200),
  };
}

function isPrSnapshotCurrentInMap(map, scopeKey, seq) {
  const targetSeq = Number(seq || 0);
  if (!Number.isFinite(targetSeq) || targetSeq <= 0) return true;
  const snap = isPlainObject(map) ? map[buildPrSnapshotKey(scopeKey)] : null;
  if (!isPlainObject(snap)) return true;
  return Number(snap.latestSeq || 0) <= targetSeq;
}

export function beginPrSnapshotQuery(db, scopeKey, nowMs = Date.now()) {
  if (!db) return 0;
  const key = buildPrSnapshotKey(scopeKey);
  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    const cur = isPlainObject(map[key]) ? map[key] : {};
    const nextSeq = Number(cur.nextSeq || 0) + 1;
    map[key] = {
      __resetWatermark: true,
      __prSnapshot: true,
      scopeKey: cleanStr(scopeKey),
      nextSeq,
      latestSeq: Number(cur.latestSeq || 0),
      updatedAtMs: Number(nowMs || Date.now()),
    };
    setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimRoundsMap(map), nowMs);
    return nextSeq;
  });
}

export function commitPrSnapshotIfCurrent(db, scopeKey, seq, nowMs = Date.now()) {
  const targetSeq = Number(seq || 0);
  if (!db || !Number.isFinite(targetSeq) || targetSeq <= 0) return true;
  const key = buildPrSnapshotKey(scopeKey);
  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    const cur = isPlainObject(map[key]) ? map[key] : {};
    if (targetSeq < Number(cur.latestSeq || 0)) return false;
    map[key] = {
      __resetWatermark: true,
      __prSnapshot: true,
      scopeKey: cleanStr(scopeKey),
      nextSeq: Math.max(Number(cur.nextSeq || 0), targetSeq),
      latestSeq: targetSeq,
      updatedAtMs: Number(nowMs || Date.now()),
    };
    setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimRoundsMap(map), nowMs);
    return true;
  });
}

export function isPrSnapshotCurrent(db, scopeKey, seq) {
  const targetSeq = Number(seq || 0);
  if (!db || typeof db.getKv !== 'function' || !Number.isFinite(targetSeq) || targetSeq <= 0) return true;
  return isPrSnapshotCurrentInMap(db.getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {}), scopeKey, targetSeq);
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
    const next = trimSpecialistReceipts([...list, sanitized]);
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

function isStaleSnapshotForIssue(db, scopeKey, issueNumber, wm, pairs, snapCheck) {
  if (wm && isSnapshotStaleAgainstRecord(wm, snapCheck)) return true;
  if (pairs.some(([, v]) => isSnapshotStaleAgainstRecord(v, snapCheck))) return true;
  if (!db || typeof db.getRepoItem !== 'function') return false;
  const authItem = db.getRepoItem(scopeKey, issueNumber);
  return authItem ? isSnapshotStaleAgainstRecord({ specRev: authItem.body || '', itemUpdatedAtMs: authItem.updated_at_ms }, snapCheck) : false;
}

export function syncSpecialistIssueReset(
  db,
  { scopeKey, issueNumber, subscriptionId, isHumanGate = false, hasTriggerLabel = false, specRev = '', itemUpdatedAtMs = 0, existingEvents = [], nowMs = Date.now() }
) {
  if (!db) return { reset: false, reason: '', clearedSessions: [], clearedEntries: [] };
  const cleanScope = cleanStr(scopeKey);
  const cleanSub = cleanStr(subscriptionId);
  const num = Number(issueNumber);
  const cleanSpecRev = cleanStr(specRev);
  const incomingRevNum = parseSpecRevOrder(cleanSpecRev);
  const incomingUpdatedAt = Number(itemUpdatedAtMs || 0);
  const snapCheck = { incomingRevNum, incomingUpdatedAt };
  const wmKey = buildResetWatermarkKey(cleanScope, num, cleanSub);
  const eventUids = collectChallengerEventUids(existingEvents);

  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    const wm = isPlainObject(map[wmKey]) && map[wmKey].__resetWatermark ? map[wmKey] : null;
    const matchingPairs = listIssueSubPairs(map, cleanScope, num, cleanSub);
    if (isStaleSnapshotForIssue(db, cleanScope, num, wm, matchingPairs, snapCheck)) {
      return { reset: false, stale: true, reason: '', clearedSessions: [], clearedEntries: [] };
    }
    if (matchingPairs.length === 0) {
      if (wm && incomingRevNum > parseSpecRevOrder(wm.specRev)) {
        map[wmKey] = buildResetWatermarkRecord(wm, { scopeKey: cleanScope, issueNumber: num, subscriptionId: cleanSub, specRev: cleanSpecRev, itemUpdatedAtMs: incomingUpdatedAt, eventUids, nowMs });
        setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimRoundsMap(map), nowMs);
        return { reset: true, reason: 'spec_rev_changed', clearedSessions: [], clearedEntries: [] };
      }
      const nextWm = advanceRecordSameRevTimestamp(wm, incomingRevNum, incomingUpdatedAt, nowMs);
      if (nextWm) {
        map[wmKey] = nextWm;
        setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimRoundsMap(map), nowMs);
      }
      return { reset: false, reason: '', clearedSessions: [], clearedEntries: [] };
    }

    const exitedHumanGate = !isHumanGate && matchingPairs.some(([, v]) => Boolean(v.inHumanGate));
    const specRevChanged = matchingPairs.some(
      ([, v]) => v.specRev !== undefined && parseSpecRevOrder(v.specRev) !== incomingRevNum
    );

    if (exitedHumanGate || specRevChanged) {
      const clearedSessions = [];
      const clearedEntries = [];
      const extraUids = [...eventUids];
      let nextWmUpdatedAt = incomingUpdatedAt;
      if (!specRevChanged) {
        if (wm && parseSpecRevOrder(wm.specRev) === incomingRevNum) nextWmUpdatedAt = Math.max(nextWmUpdatedAt, Number(wm.itemUpdatedAtMs || 0));
        for (const [, v] of matchingPairs) {
          if (parseSpecRevOrder(v.specRev) === incomingRevNum) nextWmUpdatedAt = Math.max(nextWmUpdatedAt, Number(v.itemUpdatedAtMs || 0));
        }
      }
      for (const [k, entry] of matchingPairs) {
        const sid = normalizeConversationId(entry.sessionId || '');
        if (entry.status === 'in_flight' && sid) {
          clearedSessions.push(sid);
          clearedEntries.push({ sessionId: sid, round: Number(entry.round || 0), headSha: cleanStr(entry.headSha).toLowerCase() });
        }
        for (const uid of Array.isArray(entry.excludedEventUids) ? entry.excludedEventUids : []) extraUids.push(uid);
        delete map[k];
      }
      map[wmKey] = buildResetWatermarkRecord(wm, { scopeKey: cleanScope, issueNumber: num, subscriptionId: cleanSub, specRev: cleanSpecRev, itemUpdatedAtMs: nextWmUpdatedAt, eventUids: extraUids, nowMs });
      setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimRoundsMap(map), nowMs);
      return {
        reset: true,
        reason: exitedHumanGate ? 'human_gate_exited' : 'spec_rev_changed',
        clearedSessions,
        clearedEntries,
      };
    }

    let changed = false;
    const nextWm = advanceRecordSameRevTimestamp(wm, incomingRevNum, incomingUpdatedAt, nowMs);
    if (nextWm) {
      map[wmKey] = nextWm;
      changed = true;
    }
    for (const [k, entry] of matchingPairs) {
      let nextEntry = entry;
      if (isHumanGate) {
        const realHumanGateEntry = Boolean(entry.labelsTransitioned) || (!hasTriggerLabel && entry.status !== 'circuit_break_pending');
        if (realHumanGateEntry && !entry.inHumanGate) {
          nextEntry = { ...nextEntry, inHumanGate: true, updatedAtMs: nowMs };
        }
      }
      const bumped = advanceRecordSameRevTimestamp(nextEntry, incomingRevNum, incomingUpdatedAt, nowMs);
      if (bumped) nextEntry = bumped;
      if (nextEntry !== entry) {
        map[k] = nextEntry;
        changed = true;
      }
    }
    if (changed) setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimRoundsMap(map), nowMs);
    return { reset: false, reason: '', clearedSessions: [], clearedEntries: [] };
  });
}

export function expireTimedOutRoundsForIssueSub(
  db,
  { scopeKey, issueNumber, subscriptionId, nowMs = Date.now() }
) {
  if (!db) return [];
  const cleanScope = cleanStr(scopeKey);
  const cleanSub = cleanStr(subscriptionId);
  const num = Number(issueNumber);
  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    const expired = [];
    let changed = false;
    for (const [k, v] of listIssueSubPairs(map, cleanScope, num, cleanSub)) {
      if (v.status === 'in_flight' && Number(v.deadlineMs || 0) <= nowMs) {
        map[k] = { ...v, status: 'timed_out', updatedAtMs: nowMs };
        changed = true;
        expired.push({
          key: k,
          round: Number(v.round || 0),
          headSha: cleanStr(v.headSha).toLowerCase(),
          sessionId: normalizeConversationId(v.sessionId || ''),
        });
      }
    }
    if (changed) setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimRoundsMap(map), nowMs);
    return expired;
  });
}

export function supersedeStaleInFlightRounds(
  db,
  { scopeKey, issueNumber, subscriptionId, keepRoundKey = '', expectedPrSnapshotSeq = 0, expectedNowMs = 0, specRev, itemUpdatedAtMs = 0, nowMs = Date.now() }
) {
  if (!db) return { stale: false, superseded: [] };
  const cleanScope = cleanStr(scopeKey);
  const cleanSub = cleanStr(subscriptionId);
  const num = Number(issueNumber);
  const seqLimit = Number(expectedPrSnapshotSeq || 0);
  const tsLimit = Number(expectedNowMs || 0);
  const checkRev = specRev !== undefined;
  const snapCheck = {
    incomingRevNum: checkRev ? parseSpecRevOrder(specRev) : 0,
    incomingUpdatedAt: Number(itemUpdatedAtMs || 0),
    checkRev,
  };
  const wmKey = buildResetWatermarkKey(cleanScope, num, cleanSub);
  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    if (seqLimit > 0 && !isPrSnapshotCurrentInMap(map, cleanScope, seqLimit)) {
      return { stale: true, superseded: [] };
    }
    const wm = isPlainObject(map[wmKey]) && map[wmKey].__resetWatermark ? map[wmKey] : null;
    const matching = listIssueSubPairs(map, cleanScope, num, cleanSub);
    if (isStaleSnapshotForIssue(db, cleanScope, num, wm, matching, snapCheck)) {
      return { stale: true, superseded: [] };
    }
    const superseded = [];
    let changed = false;
    const nextWm = checkRev ? advanceRecordSameRevTimestamp(wm, snapCheck.incomingRevNum, snapCheck.incomingUpdatedAt, nowMs) : null;
    if (nextWm) {
      map[wmKey] = nextWm;
      changed = true;
    }
    for (const [k, v] of matching) {
      const olderSeqOrTs = (seqLimit > 0 && Number(v.querySeq || 0) > seqLimit) || (tsLimit > 0 && Number(v.createdAtMs || 0) > tsLimit);
      if (v.status !== 'in_flight' || (keepRoundKey && k === keepRoundKey) || olderSeqOrTs) {
        if (!olderSeqOrTs && checkRev) {
          const bumped = advanceRecordSameRevTimestamp(v, snapCheck.incomingRevNum, snapCheck.incomingUpdatedAt, nowMs);
          if (bumped) {
            map[k] = bumped;
            changed = true;
          }
        }
        continue;
      }
      const nextItemUpdatedAt =
        checkRev && snapCheck.incomingUpdatedAt > 0 && parseSpecRevOrder(v.specRev) === snapCheck.incomingRevNum
          ? Math.max(Number(v.itemUpdatedAtMs || 0), snapCheck.incomingUpdatedAt)
          : Number(v.itemUpdatedAtMs || 0);
      map[k] = { ...v, status: 'superseded', itemUpdatedAtMs: nextItemUpdatedAt, updatedAtMs: nowMs };
      changed = true;
      superseded.push({ key: k, ...v });
    }
    if (changed) setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimRoundsMap(map), nowMs);
    return { stale: false, superseded };
  });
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
    itemUpdatedAtMs = 0,
    expectedPrSnapshotSeq = 0,
    existingEvents = [],
    deadlineMs,
    nowMs = Date.now(),
  }
) {
  const roundKey = buildSpecialistRoundKey(scopeKey, issueNumber, subscriptionId, headSha);
  const cleanScope = cleanStr(scopeKey);
  const cleanSub = cleanStr(subscriptionId);
  const cleanSha = cleanStr(headSha).toLowerCase();
  const cleanSpecRev = cleanStr(specRev);
  const incomingRevNum = parseSpecRevOrder(cleanSpecRev);
  const incomingUpdatedAt = Number(itemUpdatedAtMs || 0);
  const snapCheck = { incomingRevNum, incomingUpdatedAt };
  const seqLimit = Number(expectedPrSnapshotSeq || 0);
  const num = Number(issueNumber);
  const wmKey = buildResetWatermarkKey(cleanScope, num, cleanSub);
  const currentEventUids = collectChallengerEventUids(existingEvents);

  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const prev = getKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, {});
    const map = isPlainObject(prev) ? { ...prev } : {};
    if (seqLimit > 0 && !isPrSnapshotCurrentInMap(map, cleanScope, seqLimit)) {
      return { claimed: false, stale: true, roundKey, entry: null };
    }
    let maxPrevRound = 0;
    const priorExcluded = new Set(currentEventUids);
    const wm = isPlainObject(map[wmKey]) && map[wmKey].__resetWatermark ? map[wmKey] : null;
    if (isStaleSnapshotForIssue(db, cleanScope, num, wm, [], snapCheck)) {
      return { claimed: false, stale: true, roundKey, entry: null };
    }
    let wmUpdated = false;
    if (wm) {
      for (const uid of Array.isArray(wm.excludedEventUids) ? wm.excludedEventUids : []) {
        priorExcluded.add(uid);
      }
      if (incomingRevNum > parseSpecRevOrder(wm.specRev)) {
        map[wmKey] = buildResetWatermarkRecord(wm, { scopeKey: cleanScope, issueNumber: num, subscriptionId: cleanSub, specRev: cleanSpecRev, itemUpdatedAtMs: incomingUpdatedAt, eventUids: currentEventUids, nowMs });
        wmUpdated = true;
      } else {
        const nextWm = advanceRecordSameRevTimestamp(wm, incomingRevNum, incomingUpdatedAt, nowMs);
        if (nextWm) {
          map[wmKey] = nextWm;
          wmUpdated = true;
        }
      }
    }
    if (isPlainObject(map[roundKey]) && !map[roundKey].__resetWatermark) {
      if (isSnapshotStaleAgainstRecord(map[roundKey], snapCheck)) {
        return { claimed: false, stale: true, roundKey, entry: null };
      }
      const bumped = advanceRecordSameRevTimestamp(map[roundKey], incomingRevNum, incomingUpdatedAt, nowMs);
      if (bumped || wmUpdated) {
        if (bumped) map[roundKey] = bumped;
        setKv(EPHEMERAL_SPECIALIST_ROUNDS_KV, trimRoundsMap(map), nowMs);
      }
      return { claimed: false, roundKey, entry: map[roundKey] };
    }
    for (const [k, v] of listIssueSubPairs(map, cleanScope, num, cleanSub)) {
      if ((seqLimit > 0 && Number(v.querySeq || 0) > seqLimit) || isSnapshotStaleAgainstRecord(v, snapCheck)) {
        return { claimed: false, stale: true, roundKey, entry: null };
      }
      const bumped = advanceRecordSameRevTimestamp(v, incomingRevNum, incomingUpdatedAt, nowMs);
      if (bumped) map[k] = bumped;
      if (v.status === 'completed' || v.status === 'in_flight' || v.status === 'circuit_break_pending') {
        maxPrevRound = Math.max(maxPrevRound, Number(v.round || 0));
      }
    }
    const nextRound = maxPrevRound + 1;
    const minCreatedAtMs = Math.max(Number(nowMs || 0), Number(wm?.resetAtMs || 0));
    const effectiveUpdatedAt = wm && parseSpecRevOrder(wm.specRev) === incomingRevNum ? Math.max(incomingUpdatedAt, Number(wm.itemUpdatedAtMs || 0)) : incomingUpdatedAt;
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
      specRev: cleanSpecRev,
      itemUpdatedAtMs: effectiveUpdatedAt,
      querySeq: seqLimit,
      inHumanGate: false,
      circuitBroken: false,
      labelsTransitioned: false,
      humanGateLabelAdded: false,
      commentPosted: false,
      commentPostAttempted: false,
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
