import { normalizeCenterHostId } from '../shared/cluster/target-binding.mjs';
import {
  VALID_CLUSTER_ROLES,
  sanitizeConflictSummary,
  sanitizeConflictText,
} from '../shared/cluster/epoch-guard.mjs';

const FENCED_RESYNC_REASONS = new Set(['fenced_standby', 'split_brain_conflict', 'control_fenced']);

export function isFencedResyncReason(reason) {
  return typeof reason === 'string' && FENCED_RESYNC_REASONS.has(reason.trim().toLowerCase());
}

export function normalizeGuardConflict(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const cleaned = sanitizeConflictSummary(raw, NaN);
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

export function normalizeFencedAt(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  const ts = Math.floor(raw);
  return ts > 0 ? ts : null;
}

export async function runFencedBackoffLoop({
  isAlive,
  isFenced,
  nextDelayMs,
  scheduleFn,
  clearScheduleFn,
  setBackoffHandle,
  onWakeup,
}) {
  while (isAlive() && isFenced()) {
    const delayMs = nextDelayMs();
    let timer = null;
    let settled = false;
    const ok = await new Promise((resolve, reject) => {
      const cancel = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) { clearScheduleFn(timer); timer = null; }
        setBackoffHandle(null);
        resolve(false);
      };
      setBackoffHandle({ cancel });
      const handle = scheduleFn(async () => {
        if (settled) return;
        timer = null;
        setBackoffHandle(null);
        if (!isAlive()) { settled = true; resolve(false); return; }
        try { await onWakeup(); settled = true; resolve(true); }
        catch (err) { settled = true; reject(err); }
      }, delayMs);
      handle?.unref?.();
      if (!settled) timer = handle;
    });
    if (!ok) return false;
  }
  return isAlive();
}

export function failWithCode(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function createInitialClientState(cleanCenterNodeId = '') {
  return {
    controlMode: 'thin-client',
    connectionState: 'control_offline',
    readonlySnapshot: true,
    lastSyncedAt: 0,
    offlineReason: 'NOT_STARTED',
    clusterId: '',
    centerNodeId: cleanCenterNodeId,
    centerHostId: '',
    controlEpoch: 0,
    saltEpoch: 0,
    instanceBootId: '',
    clusterRole: 'center',
    maxKnownEpoch: 0,
    fencedReason: '',
    conflict: null,
    fencedAt: null,
    hostRuntimes: [],
    scope: null,
    networkDiagnostics: [],
  };
}

export function validateHealthPayload(
  healthRes,
  { cleanCenterNodeId = '', currentControlEpoch = 0, activeEpoch = 0, target = null } = {}
) {
  if (healthRes.status !== 200 || !healthRes.body?.ok) {
    throw failWithCode(
      healthRes.body?.code || 'HEALTH_CHECK_FAILED',
      healthRes.body?.error || `Health check failed (${healthRes.status})`
    );
  }
  const srvCenter = String(healthRes.body.centerNodeId || '').trim();
  if (srvCenter && srvCenter !== cleanCenterNodeId) {
    throw failWithCode(
      'CENTER_NODE_MISMATCH',
      `CENTER_NODE_MISMATCH: expected ${cleanCenterNodeId}, got ${srvCenter}`
    );
  }
  const srvEpoch = Number(healthRes.body.controlEpoch || 0);
  const candEpoch = Number(target?.candidate?.controlEpoch || 0);
  const hintedEpoch =
    Number.isInteger(srvEpoch) && srvEpoch > 0
      ? srvEpoch
      : Number.isInteger(candEpoch) && candEpoch > 0
        ? candEpoch
        : 0;
  let nextActiveEpoch = activeEpoch;
  if (hintedEpoch > 0) {
    if (currentControlEpoch > 0 && hintedEpoch < currentControlEpoch) {
      throw failWithCode(
        'CONTROL_EPOCH_ROLLBACK',
        `CONTROL_EPOCH_ROLLBACK: received ${hintedEpoch} < ${currentControlEpoch}`
      );
    }
    nextActiveEpoch = hintedEpoch;
  } else if (nextActiveEpoch <= 0) {
    nextActiveEpoch = currentControlEpoch > 0 ? currentControlEpoch : 1;
  }
  return { body: healthRes.body, nextActiveEpoch };
}

export function validateStateHeaderPayload(
  body,
  { cleanCenterNodeId = '', currentControlEpoch = 0 } = {}
) {
  const srvCenter = String(body?.centerNodeId || '').trim();
  if (!srvCenter || srvCenter !== cleanCenterNodeId) {
    throw failWithCode(
      'CENTER_NODE_MISMATCH',
      `CENTER_NODE_MISMATCH: expected ${cleanCenterNodeId}, got ${srvCenter || 'empty'}`
    );
  }
  const centerHostId = normalizeCenterHostId(body?.centerHostId);
  const srvEpoch = Number(body?.controlEpoch);
  if (!Number.isInteger(srvEpoch) || srvEpoch < 1) {
    throw failWithCode('INVALID_CONTROL_EPOCH', 'INVALID_CONTROL_EPOCH');
  }
  if (currentControlEpoch > 0 && srvEpoch < currentControlEpoch) {
    throw failWithCode(
      'CONTROL_EPOCH_ROLLBACK',
      `CONTROL_EPOCH_ROLLBACK: received ${srvEpoch} < ${currentControlEpoch}`
    );
  }
  let clusterRole;
  if (body?.clusterRole !== undefined) {
    if (typeof body.clusterRole !== 'string' || !VALID_CLUSTER_ROLES.has(body.clusterRole)) {
      throw failWithCode('INVALID_CLUSTER_ROLE', 'INVALID_CLUSTER_ROLE');
    }
    clusterRole = body.clusterRole;
  }
  let maxKnownEpoch;
  if (body?.maxKnownEpoch !== undefined) {
    if (
      typeof body.maxKnownEpoch !== 'number' ||
      !Number.isSafeInteger(body.maxKnownEpoch) ||
      body.maxKnownEpoch < 0
    ) {
      throw failWithCode('INVALID_MAX_KNOWN_EPOCH', 'INVALID_MAX_KNOWN_EPOCH');
    }
    maxKnownEpoch = body.maxKnownEpoch;
  }
  const fencedReason = body?.fencedReason !== undefined ? sanitizeConflictText(body.fencedReason) : undefined;
  const conflict = body?.conflict !== undefined ? normalizeGuardConflict(body.conflict) : undefined;
  const fencedAt = body?.fencedAt !== undefined ? normalizeFencedAt(body.fencedAt) : undefined;
  return {
    srvEpoch,
    clusterId: typeof body?.clusterId === 'string' ? body.clusterId.trim() : '',
    centerHostId,
    saltEpoch: Number(body?.saltEpoch || 0),
    instanceBootId: String(body?.instanceBootId || ''),
    hostRuntimes: Array.isArray(body?.hostRuntimes) ? body.hostRuntimes : null,
    clusterRole,
    maxKnownEpoch,
    fencedReason,
    conflict,
    fencedAt,
  };
}

export function applyValidatedStateHeader(state, validated) {
  if (!state || !validated) return state?.controlEpoch || 0;
  state.controlEpoch = validated.srvEpoch;
  if (validated.clusterId) state.clusterId = validated.clusterId;
  if (validated.centerHostId !== undefined) state.centerHostId = validated.centerHostId;
  if (validated.saltEpoch !== undefined) state.saltEpoch = validated.saltEpoch;
  if (validated.instanceBootId !== undefined) state.instanceBootId = validated.instanceBootId;
  if (validated.hostRuntimes) state.hostRuntimes = validated.hostRuntimes;
  if (validated.clusterRole === 'center') {
    state.clusterRole = 'center';
    state.fencedReason = '';
    state.conflict = null;
    state.fencedAt = null;
    state.maxKnownEpoch =
      validated.maxKnownEpoch !== undefined
        ? Math.max(validated.srvEpoch, validated.maxKnownEpoch)
        : validated.srvEpoch;
  } else if (validated.clusterRole !== undefined) {
    state.clusterRole = validated.clusterRole;
    if (validated.fencedReason !== undefined) state.fencedReason = validated.fencedReason;
    if (validated.conflict !== undefined) state.conflict = validated.conflict;
    if (validated.fencedAt !== undefined) state.fencedAt = validated.fencedAt;
    const baseMax =
      validated.maxKnownEpoch !== undefined ? validated.maxKnownEpoch : Number(state.maxKnownEpoch || 0);
    state.maxKnownEpoch = Math.max(validated.srvEpoch, baseMax);
  }
  return validated.srvEpoch;
}

export function commitValidatedStateHeader(state, validated, onStateInvalidated = null) {
  const prev = [state.clusterRole, state.fencedReason, state.fencedAt];
  const nextEpoch = applyValidatedStateHeader(state, validated);
  if (state.clusterRole !== prev[0] || state.fencedReason !== prev[1] || state.fencedAt !== prev[2]) {
    onStateInvalidated?.({ type: 'cluster_guard', scopeKey: '' });
  }
  return nextEpoch;
}

export async function syncHealthWithEpochGuard({
  syncFn,
  isGuardAlive,
  getControlEpoch,
  commitActiveEpoch,
}) {
  if (!isGuardAlive()) return null;
  const { body, nextActiveEpoch } = await syncFn();
  if (!isGuardAlive()) return null;
  const currentControlEpoch = getControlEpoch();
  if (currentControlEpoch > 0 && nextActiveEpoch < currentControlEpoch) {
    throw failWithCode(
      'CONTROL_EPOCH_ROLLBACK',
      `CONTROL_EPOCH_ROLLBACK: received ${nextActiveEpoch} < ${currentControlEpoch}`
    );
  }
  commitActiveEpoch(nextActiveEpoch);
  return body;
}

export async function executeResyncWithFenceBackoff({
  resyncData,
  seqOverride,
  getLastSeq,
  resyncAndPull,
  isAlive,
  isFenced,
  onFencedResync = null,
  nextDelayMs,
  resetBackoff,
  scheduleFn,
  clearScheduleFn,
  setBackoffHandle,
  onWakeup,
  onAfterPull = null,
  notifyResync,
}) {
  const fencedReason = isFencedResyncReason(resyncData?.reason);
  if (fencedReason) onFencedResync?.();
  if (!(await resyncAndPull())) return;
  onAfterPull?.();
  if (fencedReason || isFenced()) {
    const recovered = await runFencedBackoffLoop({
      isAlive, isFenced, nextDelayMs, scheduleFn, clearScheduleFn, setBackoffHandle, onWakeup,
    });
    if (!recovered) return;
  }
  resetBackoff();
  notifyResync(seqOverride !== undefined ? seqOverride : getLastSeq());
}
