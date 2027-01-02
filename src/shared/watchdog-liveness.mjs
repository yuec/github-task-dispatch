import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LIVENESS_GRACE_MS,
  isConversationRunStateBusy,
  isConversationRunStateInactive,
  parseLivenessTimestampMs,
} from './agent-state.mjs';
import { parseLeaseRecords } from './factory-protocol.mjs';
import {
  buildWatchdogDedupKey,
  hasWatchdogHandled,
  resolveLeaseNonce,
} from './rework-watchdog.mjs';
import { resolveScopeComponents } from './scope-key.mjs';

export const DEFAULT_IDLE_LIVENESS_GRACE_MS = 600_000;
export const HARD_INACTIVE_RUN_STATE_RE = /(ERROR|FAILED|CANCELLED|TERMINATED|STOPPED)/i;
export const SOFT_IDLE_RUN_STATE_RE = /(IDLE|DONE|COMPLETED)/i;

const SAFE_CONV_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function resolveLivenessScope(itemOrConfig, fallbackRepo = null) {
  return (
    (itemOrConfig?.scope_key || itemOrConfig?.scopeKey ? resolveScopeComponents(itemOrConfig) : null) ||
    resolveScopeComponents(fallbackRepo) ||
    resolveScopeComponents(itemOrConfig)
  );
}

/**
 * Parse a strictly positive finite number; rejects null, empty strings, booleans, 0, negatives, NaN, and Infinity.
 */
function toPositiveFiniteNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/**
 * Resolve an explicit liveness grace override from runtime option or cfg.leaseLivenessGraceSec.
 * Returns undefined when neither is a valid positive finite number so soft/hard defaults apply.
 */
export function resolveExplicitLivenessGraceMs(cfg = null, explicitGraceMs = undefined) {
  const explicit = toPositiveFiniteNumber(explicitGraceMs);
  if (explicit !== null) return explicit;
  const configuredSec = toPositiveFiniteNumber(cfg?.leaseLivenessGraceSec);
  if (configuredSec !== null) return configuredSec * 1000;
  return undefined;
}

/**
 * Resolve per-session grace window: explicit override > hard termination (2m) > soft idle (10m or idleGraceSec).
 */
function resolveItemLivenessGraceMs(runState, { graceMs = undefined, idleGraceSec = undefined } = {}) {
  const explicit = toPositiveFiniteNumber(graceMs);
  if (explicit !== null) return explicit;

  const normalized = String(runState || '').trim().toUpperCase();
  if (HARD_INACTIVE_RUN_STATE_RE.test(normalized)) {
    return DEFAULT_LIVENESS_GRACE_MS;
  }
  if (SOFT_IDLE_RUN_STATE_RE.test(normalized)) {
    const configuredIdleSec = toPositiveFiniteNumber(idleGraceSec);
    return configuredIdleSec !== null ? configuredIdleSec * 1000 : DEFAULT_IDLE_LIVENESS_GRACE_MS;
  }
  return DEFAULT_LIVENESS_GRACE_MS;
}

/**
 * Sanitize conversation ID for recovery summary so invalid/path-like IDs never leak into prompts.
 */
function sanitizeRecoveryConvId(convId) {
  if (typeof convId !== 'string') return '';
  const trimmed = convId.trim();
  if (!trimmed) return '';
  return SAFE_CONV_ID_RE.test(trimmed) ? trimmed : '[redacted]';
}

/**
 * Read secondary transcript mtimeMs only for Antigravity hosts with strict convId and symlink/dir guards.
 */
function readAntigravityTranscriptActivityMs(convId) {
  if (typeof convId !== 'string' || !SAFE_CONV_ID_RE.test(convId)) {
    return 0;
  }
  const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  const convDir = path.join(brainDir, convId);
  const sysGenDir = path.join(convDir, '.system_generated');
  const logsDir = path.join(sysGenDir, 'logs');
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');
  try {
    for (const dirPath of [convDir, sysGenDir, logsDir]) {
      const dirStat = fs.lstatSync(dirPath);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 0;
    }
    const st = fs.lstatSync(transcriptPath);
    if (st.isSymbolicLink() || !st.isFile()) return 0;
    return Number.isFinite(st.mtimeMs) && st.mtimeMs > 0 ? st.mtimeMs : 0;
  } catch {
    // Missing or inaccessible Antigravity transcript; rely on primary session timestamps.
    return 0;
  }
}

function resolveSessionActivityMs({
  convId,
  conv,
  sub,
  item,
  lease,
  slot,
  hostAdapter = null,
  getSessionActivityMs = undefined,
}) {
  if (typeof getSessionActivityMs === 'function') {
    try {
      const val = Number(getSessionActivityMs(convId, { conv, sub, item, lease, slot, hostAdapter }));
      return Number.isFinite(val) && val > 0 ? val : 0;
    } catch {
      // Ignore activity probe errors so watchdog liveness remains fail-safe.
      return 0;
    }
  }
  const effectiveHostId = String(hostAdapter?.id || sub?.hostId || '').trim().toLowerCase();
  if (effectiveHostId === 'antigravity') {
    return readAntigravityTranscriptActivityMs(convId);
  }
  return 0;
}

export function buildSessionObservationKey({
  convId = '',
  nonce = '',
  subscriptionId = '',
  number = 0,
  slot = 'default',
  acquiredAt = 0,
} = {}) {
  const cleanConvId = String(convId || '').trim();
  const cleanNonce = String(nonce || '').trim();
  if (cleanNonce) {
    return `${cleanConvId}:${cleanNonce}`;
  }
  const cleanSubId = String(subscriptionId || '').trim();
  const cleanSlot = String(slot || 'default').trim() || 'default';
  return `${cleanConvId}:occ:${cleanSubId}:${Number(number || 0)}:${cleanSlot}:${Number(acquiredAt || 0)}`;
}

export function isConversationHostMatch({
  hostAdapter = null,
  occ = null,
  dispatchLog = null,
  sub = null,
  conv = null,
} = {}) {
  const probeHostId = String(hostAdapter?.id || '').trim().toLowerCase();
  if (!probeHostId) return true;
  const convHostId = String(conv?.hostId || '').trim().toLowerCase();
  if (convHostId && convHostId !== probeHostId) return false;
  const explicitTargetHostId = String(
    occ?.target_host_id || dispatchLog?.target_host_id || ''
  )
    .trim()
    .toLowerCase();
  if (explicitTargetHostId) {
    return explicitTargetHostId === probeHostId;
  }
  const subHostId = String(sub?.hostId || '').trim().toLowerCase();
  if (subHostId && hostAdapter?.capabilities) {
    return subHostId === probeHostId;
  }
  return true;
}

const ROUND_MATCH_SKEW_MS = 5_000;
const UNINJECTED_LOG_STATUSES = new Set(['pending_pane', 'pane_claimed', 'claimed']);
const INJECTED_LOG_STATUSES = new Set(['sent', 'started', 'queued', 'unconfirmed']);
export const ACTIVE_ROUND_LOG_STATUSES = Object.freeze([...UNINJECTED_LOG_STATUSES, ...INJECTED_LOG_STATUSES]);
const WAKE_OR_MENTION_PREFIXES = ['wake:', 'mention:'];

function selectByUnitPreference(rows, cleanUnit, getUnit) {
  if (!cleanUnit) return rows;
  const exact = rows.filter((r) => String(getUnit(r) || '').trim().toLowerCase() === cleanUnit);
  return exact.length > 0 ? exact : rows.filter((r) => !String(getUnit(r) || '').trim());
}

function isWakeOrMentionLog(row) {
  const rr = String(row?.rule_reason || '').trim();
  const ek = String(row?.event_key || '').trim();
  return WAKE_OR_MENTION_PREFIXES.some((p) => rr.startsWith(p) || ek.startsWith(p));
}

/**
 * Query dispatch_log for the current round via SQLite WHERE (excluding skipped/historical clutter).
 */
export function queryCurrentRoundDispatchLogs(db, opts = {}) {
  const {
    subscriptionId = '', scopeKey = '', number = 0, slot = 'default',
    leaseUnit = '', occ = null, statuses = ACTIVE_ROUND_LOG_STATUSES, wakeOrMentionOnly = false,
  } = opts || {};
  const cleanSub = String(subscriptionId || '').trim();
  const cleanScope = String(scopeKey || '').trim();
  const num = Number(number || 0);
  const statusList = Array.from(statuses || []).map((s) => String(s || '').trim()).filter(Boolean);
  if (!db || !cleanSub || !cleanScope || !Number.isFinite(num) || num <= 0 || statusList.length === 0) return [];

  const targetSlot = String(slot || 'default').trim() || 'default';
  const cleanUnit = String(leaseUnit || '').trim().toLowerCase();
  const occHostId = String(occ?.target_host_id || '').trim().toLowerCase();
  const occDelivId = String(occ?.delivery_id || '').trim();
  const occConvId = String(occ?.conversation_id || '').trim();
  const occAcquiredAt = Number(occ?.acquired_at || 0);
  const minTs = !occDelivId && Number.isFinite(occAcquiredAt) && occAcquiredAt > 0 ? occAcquiredAt - ROUND_MATCH_SKEW_MS : 0;

  let rows = [];
  if (typeof db?.conn?.prepare === 'function') {
    const where = [
      'subscription_id = ?', 'scope_key = ?', 'number = ?',
      "COALESCE(NULLIF(TRIM(slot), ''), 'default') = ?",
      `status IN (${statusList.map(() => '?').join(', ')})`,
    ];
    const params = [cleanSub, cleanScope, num, targetSlot, ...statusList];
    if (cleanUnit) { where.push("LOWER(TRIM(COALESCE(unit, ''))) IN (?, '')"); params.push(cleanUnit); }
    if (wakeOrMentionOnly) {
      where.push("(substr(TRIM(COALESCE(rule_reason, '')), 1, 5) = 'wake:' OR substr(TRIM(COALESCE(rule_reason, '')), 1, 8) = 'mention:' OR substr(TRIM(COALESCE(event_key, '')), 1, 5) = 'wake:' OR substr(TRIM(COALESCE(event_key, '')), 1, 8) = 'mention:')");
    }
    if (occ) {
      if (occHostId) { where.push("(LOWER(TRIM(COALESCE(target_host_id, ''))) = ? OR TRIM(COALESCE(target_host_id, '')) = '')"); params.push(occHostId); }
      if (occDelivId) { where.push("TRIM(COALESCE(delivery_id, '')) = ?"); params.push(occDelivId); }
      else {
        if (occConvId) { where.push("(TRIM(COALESCE(target_conversation_id, '')) = ? OR TRIM(COALESCE(target_conversation_id, '')) = '')"); params.push(occConvId); }
        if (minTs > 0) { where.push('(COALESCE(updated_at, 0) >= ? OR COALESCE(created_at, 0) >= ?)'); params.push(minTs, minTs); }
      }
    }
    rows = db.conn.prepare(`SELECT * FROM dispatch_log WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC`).all(...params);
  } else if (typeof db?.listDispatchLogs === 'function') {
    const statusSet = new Set(statusList);
    rows = db.listDispatchLogs({ subscriptionId: cleanSub, scopeKey: cleanScope, number: num, limit: 1000 }).filter((l) => {
      const unitVal = String(l?.unit || '').trim().toLowerCase();
      if (!l || (String(l.slot || 'default').trim() || 'default') !== targetSlot || !statusSet.has(String(l.status || '').trim())) return false;
      if (cleanUnit && unitVal !== cleanUnit && unitVal !== '') return false;
      if (wakeOrMentionOnly && !isWakeOrMentionLog(l)) return false;
      if (!occ) return true;
      const logHost = String(l.target_host_id || '').trim().toLowerCase();
      if (occHostId && logHost && logHost !== occHostId) return false;
      if (occDelivId) return String(l.delivery_id || '').trim() === occDelivId;
      const logConv = String(l.target_conversation_id || '').trim();
      if (occConvId && logConv && logConv !== occConvId) return false;
      return minTs <= 0 || Math.max(Number(l.updated_at || 0), Number(l.created_at || 0)) >= minTs;
    });
  }
  return selectByUnitPreference(rows, cleanUnit, (l) => l.unit);
}

/**
 * Find the current-round busy worker_occupancy row matching subscription, scope, issue, slot, host, and unit.
 */
export function findMatchingBusyOccupancy(
  db,
  {
    subscriptionId = '',
    scopeKey = '',
    number = 0,
    slot = 'default',
    unit = '',
    hostAdapter = null,
    sub = null,
    nowMs = Date.now(),
  } = {}
) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanScope = String(scopeKey || '').trim();
  const num = Number(number || 0);
  const targetSlot = String(slot || 'default').trim() || 'default';
  const cleanUnit = String(unit || '').trim().toLowerCase();
  if (!db || !cleanSub || !cleanScope || !Number.isFinite(num) || num <= 0) return null;

  let rows = [];
  if (typeof db?.conn?.prepare === 'function') {
    rows = db.conn
      .prepare(
        `SELECT * FROM worker_occupancy
         WHERE subscription_id = ? AND scope_key = ? AND number = ? AND status = 'busy'
         ORDER BY acquired_at DESC`
      )
      .all(cleanSub, cleanScope, num);
  } else if (typeof db?.listActiveOccupancy === 'function') {
    rows = db
      .listActiveOccupancy({ subscriptionId: cleanSub, scopeKey: cleanScope, number: num, nowMs })
      .sort((a, b) => Number(b?.acquired_at || 0) - Number(a?.acquired_at || 0));
  }

  const bySlot = rows.filter(
    (o) => o && (String(o.slot || 'default').trim() || 'default') === targetSlot
  );
  if (bySlot.length === 0) return null;
  const preferred = selectByUnitPreference(bySlot, cleanUnit, (o) => o.unit);
  return preferred[0] || null;
}

/**
 * Resolve current-round dispatch state across all hosts before applying local host liveness probes.
 */
export function resolveRoundDispatchLogs(
  db,
  subscriptionId,
  scopeKey,
  number,
  slot,
  leaseUnit = '',
  { occ = null } = {}
) {
  const byUnit = queryCurrentRoundDispatchLogs(db, {
    subscriptionId,
    scopeKey,
    number,
    slot,
    leaseUnit,
    occ,
    statuses: ACTIVE_ROUND_LOG_STATUSES,
  });
  if (byUnit.length === 0) return { pendingUninjected: false, dispatchLog: null };

  if (occ) {
    if (byUnit.some((l) => UNINJECTED_LOG_STATUSES.has(l.status))) {
      return { pendingUninjected: true, dispatchLog: null };
    }
    const occConvId = String(occ.conversation_id || '').trim();
    const occDelivId = String(occ.delivery_id || '').trim();
    const injected =
      byUnit.find((l) => {
        if (!INJECTED_LOG_STATUSES.has(l.status)) return false;
        const logConvId = String(l.target_conversation_id || '').trim();
        if (!logConvId) return false;
        return occDelivId || !occConvId || logConvId === occConvId;
      }) || null;
    return { pendingUninjected: false, dispatchLog: injected };
  }

  const newestActive = byUnit[0];
  if (!newestActive || UNINJECTED_LOG_STATUSES.has(newestActive.status)) {
    return {
      pendingUninjected: Boolean(newestActive && UNINJECTED_LOG_STATUSES.has(newestActive.status)),
      dispatchLog: null,
    };
  }
  return {
    pendingUninjected: false,
    dispatchLog: String(newestActive.target_conversation_id || '').trim() ? newestActive : null,
  };
}

export function evaluateConversationLiveness(
  _db,
  {
    convId = '',
    conv = null,
    convById = null,
    sub = null,
    occ = null,
    item = null,
    lease = null,
    dispatchLog = null,
    slot = 'default',
    observations = null,
    nowMs = Date.now(),
    graceMs = undefined,
    idleGraceSec = undefined,
    hostAdapter = null,
    getSessionActivityMs = undefined,
    pendingUninjected = false,
  } = {}
) {
  const effectiveConvId = String(
    convId || occ?.conversation_id || dispatchLog?.target_conversation_id || ''
  ).trim();
  if (pendingUninjected) {
    return {
      state: 'unknown',
      reason: 'pending_pane_uninjected',
      convId: effectiveConvId,
      conv: null,
      obsKey: '',
      itemGraceMs: 0,
      dispatchedAtMs: 0,
      activityMs: 0,
      inactiveSinceMs: 0,
      stalled: false,
    };
  }
  const hasConvMap = convById instanceof Map && convById.size > 0;
  if (!effectiveConvId || (!conv && !hasConvMap)) {
    return {
      state: 'unknown',
      reason: 'missing_conversation',
      convId: effectiveConvId,
      conv: null,
      obsKey: '',
      itemGraceMs: 0,
      dispatchedAtMs: 0,
      activityMs: 0,
      inactiveSinceMs: 0,
      stalled: false,
    };
  }

  if (!isConversationHostMatch({ hostAdapter, occ, dispatchLog, sub, conv })) {
    return {
      state: 'unknown',
      reason: 'host_mismatch',
      convId: effectiveConvId,
      conv: null,
      obsKey: '',
      itemGraceMs: 0,
      dispatchedAtMs: 0,
      activityMs: 0,
      inactiveSinceMs: 0,
      stalled: false,
    };
  }

  const resolvedConv = conv || convById.get(effectiveConvId) || null;
  if (!resolvedConv || !isConversationHostMatch({ hostAdapter, occ, dispatchLog, sub, conv: resolvedConv })) {
    return {
      state: 'unknown',
      reason: resolvedConv ? 'host_mismatch' : 'conversation_not_found',
      convId: effectiveConvId,
      conv: null,
      obsKey: '',
      itemGraceMs: 0,
      dispatchedAtMs: 0,
      activityMs: 0,
      inactiveSinceMs: 0,
      stalled: false,
    };
  }

  const nonce = lease ? resolveLeaseNonce(lease) : '';
  const obsKey = buildSessionObservationKey({
    convId: effectiveConvId,
    nonce,
    subscriptionId: sub?.id || occ?.subscription_id || '',
    number: item?.number || occ?.number || 0,
    slot,
    acquiredAt: occ?.acquired_at || 0,
  });

  if (isConversationRunStateBusy(resolvedConv.runState)) {
    if (observations) {
      observations[obsKey] = { lastBusyAt: nowMs, firstInactiveAt: 0, updatedAt: nowMs };
    }
    return {
      state: 'busy',
      reason: 'run_state_busy',
      convId: effectiveConvId,
      conv: resolvedConv,
      obsKey,
      itemGraceMs: 0,
      dispatchedAtMs: 0,
      activityMs: 0,
      inactiveSinceMs: 0,
      stalled: false,
    };
  }

  if (!isConversationRunStateInactive(resolvedConv.runState)) {
    return {
      state: 'unknown',
      reason: 'non_terminal_run_state',
      convId: effectiveConvId,
      conv: resolvedConv,
      obsKey,
      itemGraceMs: 0,
      dispatchedAtMs: 0,
      activityMs: 0,
      inactiveSinceMs: 0,
      stalled: false,
    };
  }

  const normalizedRunState = String(resolvedConv.runState || '').trim().toUpperCase();
  const isHardInactive = HARD_INACTIVE_RUN_STATE_RE.test(normalizedRunState);
  const isSoftIdle = !isHardInactive && SOFT_IDLE_RUN_STATE_RE.test(normalizedRunState);
  const itemGraceMs = resolveItemLivenessGraceMs(resolvedConv.runState, { graceMs, idleGraceSec });
  const leaseActivityMs = lease
    ? Math.max(Date.parse(lease.acquiredAt || '') || 0, Date.parse(lease.createdAt || '') || 0)
    : 0;
  const dispatchedAtMs = Math.max(
    Number(dispatchLog?.updated_at || 0),
    Number(occ?.acquired_at || 0),
    leaseActivityMs
  );

  const prevObs = observations?.[obsKey] || null;
  const lastBusyAt = Number(prevObs?.lastBusyAt || 0);
  const prevFirstInactiveAt = Number(prevObs?.firstInactiveAt || 0);
  const rawUpdateTimeMs = parseLivenessTimestampMs(resolvedConv.updateTime);
  const validUpdateTimeMs =
    rawUpdateTimeMs > 0 && (lastBusyAt <= 0 || rawUpdateTimeMs >= lastBusyAt)
      ? rawUpdateTimeMs
      : 0;
  const exceedsInitialGrace = dispatchedAtMs > 0 && nowMs - dispatchedAtMs >= itemGraceMs;

  let episodeInactiveAt = prevFirstInactiveAt;
  if (validUpdateTimeMs > 0) {
    episodeInactiveAt = Math.max(prevFirstInactiveAt, validUpdateTimeMs);
  } else if (episodeInactiveAt <= 0 && (lastBusyAt > 0 || exceedsInitialGrace)) {
    episodeInactiveAt = nowMs;
  }

  if (observations && (episodeInactiveAt > 0 || lastBusyAt > 0)) {
    // Persist the active episode's effective inactive start before grace early-returns so polling never regresses or double-waits.
    observations[obsKey] = {
      lastBusyAt,
      firstInactiveAt: episodeInactiveAt,
      updatedAt: nowMs,
    };
  }

  if (dispatchedAtMs <= 0 || nowMs - dispatchedAtMs < itemGraceMs) {
    return {
      state: 'grace',
      reason: 'within_dispatch_grace',
      isHardInactive,
      isSoftIdle,
      convId: effectiveConvId,
      conv: resolvedConv,
      obsKey,
      itemGraceMs,
      dispatchedAtMs,
      activityMs: 0,
      inactiveSinceMs: dispatchedAtMs,
      stalled: false,
    };
  }

  let inactiveSinceMs = dispatchedAtMs;
  if (episodeInactiveAt > 0) {
    inactiveSinceMs = Math.max(dispatchedAtMs, episodeInactiveAt);
  }

  const activityMs = resolveSessionActivityMs({
    convId: effectiveConvId,
    conv: resolvedConv,
    sub,
    item,
    lease,
    slot,
    hostAdapter,
    getSessionActivityMs,
  });
  if (activityMs > 0) {
    inactiveSinceMs = Math.max(inactiveSinceMs, activityMs);
  }

  if (nowMs - inactiveSinceMs < itemGraceMs) {
    return {
      state: 'grace',
      reason: 'within_inactive_grace',
      isHardInactive,
      isSoftIdle,
      convId: effectiveConvId,
      conv: resolvedConv,
      obsKey,
      itemGraceMs,
      dispatchedAtMs,
      activityMs,
      inactiveSinceMs,
      stalled: false,
    };
  }

  return {
    state: 'inactive_expired',
    reason: isHardInactive ? 'hard_inactive_expired' : 'soft_idle_expired',
    isHardInactive,
    isSoftIdle,
    convId: effectiveConvId,
    conv: resolvedConv,
    obsKey,
    itemGraceMs,
    dispatchedAtMs,
    activityMs,
    inactiveSinceMs,
    stalled: true,
  };
}

export function isOwnLeaseEvent(ev, nonce) {
  const body = String(ev?.body || '');
  if (!body.includes('factory:lease')) return false;
  const records = parseLeaseRecords([ev]);
  return records.some((r) => String(r?.nonce || '').trim() === nonce);
}

export function hasProgressSinceDispatch(item, events, allRepoItems, dispatchedAtMs, nonce) {
  for (const ev of Array.isArray(events) ? events : []) {
    const ts = Number(ev?.created_at_ms || 0);
    if (!Number.isFinite(ts) || ts <= dispatchedAtMs) continue;
    if (isOwnLeaseEvent(ev, nonce)) continue;
    return true;
  }
  const issueNum = Number(item?.number || 0);
  if (issueNum > 0) {
    const refRe = new RegExp(`(?:^|[^0-9])#${issueNum}(?:$|[^0-9])`);
    for (const candidate of Array.isArray(allRepoItems) ? allRepoItems : []) {
      if (!candidate || candidate.kind !== 'pr') continue;
      if (Number(candidate.number) === issueNum) continue;
      if (candidate.state !== 'open' && !candidate.is_merged) continue;
      if (Number(candidate.updated_at_ms || 0) < dispatchedAtMs) continue;
      const text = `${candidate.title || ''}\n${candidate.body || ''}`;
      if (refRe.test(text)) return true;
    }
  }
  return false;
}

export function buildWatchdogRecoverySummary({
  reason,
  lease,
  conv,
  unit,
  slot,
  nonce,
  attempt,
  maxRetries,
  totalWatchdogRetries = 0,
  maxTotalWatchdogRetries = 0,
}) {
  let detail;
  if (reason === 'session_dead') {
    const normalizedRunState = String(conv?.runState || '').trim().toUpperCase();
    const isHardStop = HARD_INACTIVE_RUN_STATE_RE.test(normalizedRunState);
    const isSoftIdle = !isHardStop && SOFT_IDLE_RUN_STATE_RE.test(normalizedRunState);
    const causeLabel = isSoftIdle ? '软空闲超时' : '会话异常终止';
    const safeConvId = sanitizeRecoveryConvId(conv?.id);
    detail = `${causeLabel} (conversation=${safeConvId}, runState=${conv?.runState || ''})`;
  } else {
    detail = `租约已过期 (expiresAt=${lease?.expiresAt || ''})`;
  }
  const visitText = `visit=${attempt}/${maxRetries}`;
  const totalAttempt = (Number(totalWatchdogRetries) || 0) + 1;
  const totalText = Number(maxTotalWatchdogRetries) > 0
    ? `, total=${totalAttempt}/${maxTotalWatchdogRetries}`
    : '';
  return `上次租约超时/中断，先检查遗留 worktree 与未提交改动 (${detail}, unit=${unit}, slot=${slot}, nonce=${nonce}, ${visitText}${totalText})`;
}

export function pruneLivenessObservations(mapObj, nowMs) {
  const out = {};
  const maxAgeMs = 24 * 60 * 60_000;
  for (const [k, v] of Object.entries(mapObj || {})) {
    if (v && Number(v.updatedAt || 0) + maxAgeMs > nowMs) {
      out[k] = v;
    }
  }
  return out;
}

export function detectStalledActiveLeasesForItem(
  db,
  sub,
  item,
  signals,
  events,
  allRepoItems,
  convById,
  observations,
  { nowMs, graceMs = undefined, idleGraceSec = undefined, hostAdapter = null, getSessionActivityMs = undefined } = {}
) {
  if (convById.size === 0) return [];
  const activeLeases = signals?.activeLeases || {};
  const stalled = [];

  for (const [slot, lease] of Object.entries(activeLeases)) {
    if (!lease) continue;
    const unit = String(lease.unit || sub.unit || '').trim() || sub.unit;
    const nonce = resolveLeaseNonce(lease);
    const itemScope = resolveLivenessScope(item, sub);
    const dedupKey = buildWatchdogDedupKey({
      scopeKey: itemScope.scopeKey,
      repo: itemScope.repo,
      number: item.number,
      subscriptionId: sub.id,
      unit,
      nonce,
    });
    if (hasWatchdogHandled(db, { dedupKey, scopeKey: itemScope.scopeKey, number: item.number, subscriptionId: sub.id, slot, nonce })) continue;

    const occ = findMatchingBusyOccupancy(db, {
      subscriptionId: sub.id,
      scopeKey: itemScope.scopeKey,
      number: item.number,
      slot,
      unit: lease.unit || '',
      hostAdapter,
      sub,
      nowMs,
    });
    const { pendingUninjected, dispatchLog } = resolveRoundDispatchLogs(
      db,
      sub.id,
      itemScope.scopeKey,
      item.number,
      slot,
      lease.unit || '',
      { occ }
    );
    if (pendingUninjected || !isConversationHostMatch({ hostAdapter, occ, dispatchLog, sub })) {
      continue;
    }
    const effectiveConvId = String(
      occ?.conversation_id || dispatchLog?.target_conversation_id || ''
    ).trim();
    if (!effectiveConvId) continue;

    const liveness = evaluateConversationLiveness(db, {
      convId: effectiveConvId,
      convById,
      sub,
      occ,
      item,
      lease,
      dispatchLog,
      slot,
      observations,
      nowMs,
      graceMs,
      idleGraceSec,
      hostAdapter,
      getSessionActivityMs,
      pendingUninjected,
    });
    if (!liveness.stalled || !liveness.conv) continue;

    if (hasProgressSinceDispatch(item, events, allRepoItems, liveness.dispatchedAtMs, nonce)) {
      continue;
    }

    stalled.push({ slot, lease, conv: liveness.conv, occ, dispatchLog });
  }

  return stalled;
}
