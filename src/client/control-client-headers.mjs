import { normalizeCenterHostId } from '../shared/cluster/target-binding.mjs';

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
  return {
    srvEpoch,
    clusterId: typeof body?.clusterId === 'string' ? body.clusterId.trim() : '',
    centerHostId,
    saltEpoch: Number(body?.saltEpoch || 0),
    instanceBootId: String(body?.instanceBootId || ''),
    hostRuntimes: Array.isArray(body?.hostRuntimes) ? body.hostRuntimes : null,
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
  return validated.srvEpoch;
}
