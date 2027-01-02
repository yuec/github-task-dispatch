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

function findDispatchedEphemeralLog(db, subscriptionId, scopeKey, number, slot, leaseUnit = '') {
  const logs = db.listDispatchLogs({ subscriptionId, scopeKey, number, limit: 40 });
  const targetSlot = String(slot || 'default').trim() || 'default';
  const matching = logs.filter(
    (l) =>
      l &&
      ['sent', 'started', 'queued'].includes(l.status) &&
      l.route_mode === 'ephemeral' &&
      Boolean(String(l.target_conversation_id || '').trim()) &&
      (String(l.slot || 'default').trim() || 'default') === targetSlot
  );
  if (matching.length === 0) return null;
  const cleanUnit = String(leaseUnit || '').trim().toLowerCase();
  if (cleanUnit) {
    const byUnit = matching.find(
      (l) => String(l.unit || '').trim().toLowerCase() === cleanUnit
    );
    if (byUnit) return byUnit;
    // Never cross-match a different pool member's ephemeral session to this lease unit
    return matching.find((l) => !String(l.unit || '').trim()) || null;
  }
  return matching[0];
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

    const dispatchLog = findDispatchedEphemeralLog(
      db,
      sub.id,
      itemScope.scopeKey,
      item.number,
      slot,
      lease.unit || ''
    );
    if (!dispatchLog) continue;

    const convId = String(dispatchLog.target_conversation_id || '').trim();
    const conv = convById.get(convId);
    if (!conv) continue;

    const obsKey = `${convId}:${nonce}`;
    const prevObs = observations[obsKey] || null;
    if (isConversationRunStateBusy(conv.runState)) {
      observations[obsKey] = { lastBusyAt: nowMs, firstInactiveAt: 0, updatedAt: nowMs };
      continue;
    }
    if (!isConversationRunStateInactive(conv.runState)) {
      continue;
    }

    const lastBusyAt = Number(prevObs?.lastBusyAt || 0);
    const prevFirstInactiveAt = Number(prevObs?.firstInactiveAt || 0);
    const rawUpdateTimeMs = parseLivenessTimestampMs(conv.updateTime);
    const validUpdateTimeMs =
      rawUpdateTimeMs > 0 && (lastBusyAt <= 0 || rawUpdateTimeMs >= lastBusyAt)
        ? rawUpdateTimeMs
        : 0;

    let episodeInactiveAt = prevFirstInactiveAt;
    if (validUpdateTimeMs > 0) {
      episodeInactiveAt = Math.max(prevFirstInactiveAt, validUpdateTimeMs);
    } else if (episodeInactiveAt <= 0 && lastBusyAt > 0) {
      episodeInactiveAt = nowMs;
    }

    if (episodeInactiveAt > 0 || lastBusyAt > 0) {
      // Persist the active episode's effective inactive start before grace early-returns so polling never regresses or double-waits.
      observations[obsKey] = {
        lastBusyAt,
        firstInactiveAt: episodeInactiveAt,
        updatedAt: nowMs,
      };
    }

    const itemGraceMs = resolveItemLivenessGraceMs(conv.runState, { graceMs, idleGraceSec });
    const leaseActivityMs = Math.max(
      Date.parse(lease.acquiredAt || '') || 0,
      Date.parse(lease.createdAt || '') || 0
    );
    const dispatchedAtMs = Math.max(Number(dispatchLog.updated_at || 0), leaseActivityMs);
    if (dispatchedAtMs <= 0 || nowMs - dispatchedAtMs < itemGraceMs) {
      continue;
    }

    let inactiveSinceMs = dispatchedAtMs;
    if (episodeInactiveAt > 0) {
      inactiveSinceMs = Math.max(dispatchedAtMs, episodeInactiveAt);
    }

    const activityMs = resolveSessionActivityMs({
      convId,
      conv,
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
      continue;
    }

    if (hasProgressSinceDispatch(item, events, allRepoItems, dispatchedAtMs, nonce)) {
      continue;
    }

    stalled.push({ slot, lease, conv, dispatchLog });
  }

  return stalled;
}
