import { pickRoleGuardErrorFields } from '../shared/role-bind-guard.mjs';
import {
  extractScopePayload,
  failWithCode,
  normalizeScopeKeyInput,
  sendSignedClientRequest,
} from './control-client-state.mjs';

export const DEFAULT_WRITE_TIMEOUT_MS = 10_000;
export const DEFAULT_REMOTE_GH_TIMEOUT_MS = 22_000;

export const STRIPPED_THIN_CLIENT_LOCAL_FIELDS = Object.freeze([
  'workspacePath',
  'hostPaths',
  'localPath',
  'factoryConfigPath',
  'hostProjectId',
  'projectId',
]);

const isPlainObject = (val) => Boolean(val && typeof val === 'object' && !Array.isArray(val));

/**
 * Remove host-local workspace/project path fields before transmitting payloads to Center.
 */
export function stripThinClientLocalFields(obj) {
  if (!isPlainObject(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (STRIPPED_THIN_CLIENT_LOCAL_FIELDS.includes(k)) continue;
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function sanitizeSubscriptionPayload(rawSub) {
  if (!isPlainObject(rawSub)) return rawSub;
  const clean = stripThinClientLocalFields(rawSub);
  if (Array.isArray(clean.poolMembers)) {
    clean.poolMembers = clean.poolMembers.map((m) => (isPlainObject(m) ? stripThinClientLocalFields(m) : m));
  }
  return clean;
}

function isOfflineTransportError(err) {
  if (!err) return true;
  if (err.code === 'CONTROL_OFFLINE') return true;
  const msg = String(err.message || err);
  if (
    /TLS pubKeyFp pin mismatch|TLS pin failed|Invalid Control URL|timed out|socket closed|aborted/i.test(msg)
  ) {
    return true;
  }
  const netCodes = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EPIPE',
    'ERR_STREAM_DESTROYED',
  ]);
  return Boolean(err.code && netCodes.has(err.code));
}

function buildErrorWithCode(code, message, extra = {}) {
  const err = failWithCode(code, message);
  err.errorCode = code;
  Object.assign(err, extra);
  return err;
}

/**
 * Validate `controlEpoch` (and optional `centerNodeId`) on a mutation response before committing state.
 */
export function validateMutationHeader(body, { cleanCenterNodeId = '', currentControlEpoch = 0 } = {}) {
  if (body?.centerNodeId) {
    const srvCenter = String(body.centerNodeId).trim();
    if (cleanCenterNodeId && srvCenter !== cleanCenterNodeId) {
      throw failWithCode('CENTER_NODE_MISMATCH', `CENTER_NODE_MISMATCH: expected ${cleanCenterNodeId}, got ${srvCenter}`);
    }
  }
  if (body?.controlEpoch === undefined) return null;
  const srvEpoch = Number(body.controlEpoch);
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
    ...(typeof body?.clusterId === 'string' && body.clusterId.trim()
      ? { clusterId: body.clusterId.trim() }
      : {}),
    ...(body?.saltEpoch !== undefined && body?.saltEpoch !== null ? { saltEpoch: Number(body.saltEpoch || 0) } : {}),
    ...(typeof body?.instanceBootId === 'string' && body.instanceBootId.trim()
      ? { instanceBootId: body.instanceBootId.trim() }
      : {}),
  };
}

const NON_RETRYABLE_SELF_REVOKE_CODES = new Set([
  'CONTROL_FENCED',
  'SPLIT_BRAIN_CONFLICT',
  'PEER_REVOKED',
]);

/**
 * Create the signed `proto: 1` Thin Client write/query methods with independent write timeout,
 * zero-retry fail-closed `STALE_CONTROL_EPOCH` handling, and race-safe scope commitment.
 */
export function createControlClientMutations({
  identity,
  cleanCenterNodeId,
  cleanExpectedFp,
  writeTimeoutMs = DEFAULT_WRITE_TIMEOUT_MS,
  getEnvelopeEpoch,
  getControlEpoch,
  requireControlTarget,
  isStopped,
  getConnectionState,
  getLifecycleEpoch = null,
  resolveHostId,
  commitMutationState,
  syncHealthFn = null,
}) {
  function commitMutationResponse(resBody, fallbackScopeKey = '', startLifecycleEpoch = null) {
    if (
      isStopped() ||
      getConnectionState() !== 'online' ||
      (startLifecycleEpoch !== null && typeof getLifecycleEpoch === 'function' && getLifecycleEpoch() !== startLifecycleEpoch)
    ) {
      return;
    }
    const validatedHeader = validateMutationHeader(resBody, {
      cleanCenterNodeId,
      currentControlEpoch: getControlEpoch(),
    });
    const targetScopeKey = normalizeScopeKeyInput(
      resBody?.scope?.scopeKey || resBody?.scopeKey || fallbackScopeKey
    );
    const hasScopeField = Boolean(resBody && Object.prototype.hasOwnProperty.call(resBody, 'scope'));
    const nextScope =
      targetScopeKey && isPlainObject(resBody?.scope) ? extractScopePayload(resBody, targetScopeKey) : null;
    const directoryHash = typeof resBody?.directoryHash === 'string' ? resBody.directoryHash.trim() : '';
    const nextDirectory = isPlainObject(resBody?.directory)
      ? typeof resBody.directory.directoryHash === 'string' && resBody.directory.directoryHash.trim()
        ? resBody.directory
        : directoryHash
          ? { ...resBody.directory, directoryHash }
          : resBody.directory
      : null;
    commitMutationState({ targetScopeKey, nextScope, hasScopeField, directoryHash, nextDirectory, validatedHeader });
  }
  async function sendSignedMutation(
    method,
    reqPath,
    bodyObj,
    fallbackErrCode,
    { timeoutMs, infer409AsStaleEpoch = true } = {}
  ) {
    if (isStopped() || getConnectionState() !== 'online') {
      throw buildErrorWithCode('CONTROL_OFFLINE', 'Control plane is offline; write actions are disabled');
    }
    const targetUrl = requireControlTarget();
    const effectiveTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : writeTimeoutMs;
    let res;
    try {
      res = await sendSignedClientRequest({
        targetUrl,
        method,
        reqPath,
        bodyObj,
        identity,
        cleanCenterNodeId,
        cleanExpectedFp,
        envelopeEpoch: getEnvelopeEpoch(),
        timeoutMs: effectiveTimeoutMs,
      });
    } catch (err) {
      if (err?.code === 'NODE_NOT_PAIRED') {
        throw buildErrorWithCode('CONTROL_OFFLINE', err.message || 'Control plane identity is not paired', {
          cause: err,
        });
      }
      if (isOfflineTransportError(err)) {
        throw buildErrorWithCode('CONTROL_OFFLINE', String(err?.message || 'Control plane is unreachable'), {
          cause: err,
        });
      }
      throw err;
    }

    if (res.status !== 200 || res.body?.ok !== true) {
      const httpFallback =
        res.status === 413
          ? 'PAYLOAD_TOO_LARGE'
          : res.status === 409 && infer409AsStaleEpoch
            ? 'STALE_CONTROL_EPOCH'
            : res.status === 403
              ? 'FORBIDDEN'
              : fallbackErrCode;
      const code =
        typeof res.body?.code === 'string' && res.body.code.trim() ? res.body.code.trim() : httpFallback;
      const message =
        typeof res.body?.error === 'string' && res.body.error.trim()
          ? res.body.error.trim()
          : `Control request failed (${res.status})`;
      throw buildErrorWithCode(code, message, {
        status: res.status,
        body: res.body,
        ...pickRoleGuardErrorFields(res.body),
      });
    }
    return res.body;
  }

  function withDefaultNodeAndHost(rawPayload, { requireHost = true } = {}) {
    const clean = stripThinClientLocalFields(rawPayload);
    if (clean.nodeId === undefined) {
      clean.nodeId = identity?.nodeId || '';
    }
    if (requireHost && (clean.hostId === undefined || clean.hostId === '')) {
      const resolvedHost = String(resolveHostId?.() || '').trim();
      if (resolvedHost) clean.hostId = resolvedHost;
    }
    return clean;
  }

  async function identifyHandshake(payload = {}) {
    const body = withDefaultNodeAndHost(payload, { requireHost: true });
    return await sendSignedMutation('POST', '/v1/handshakes/identify', body, 'IDENTIFY_FAILED');
  }

  async function bindHandshake(payload = {}) {
    const windowMode = payload?.windowMode === undefined ? 'bound' : String(payload.windowMode || '').trim();
    const body = withDefaultNodeAndHost(payload, { requireHost: windowMode === 'bound' });
    const startEpoch = typeof getLifecycleEpoch === 'function' ? getLifecycleEpoch() : null;
    const resBody = await sendSignedMutation('POST', '/v1/handshakes/bind', body, 'BIND_FAILED');
    commitMutationResponse(resBody, body.scopeKey || '', startEpoch);
    return resBody;
  }

  async function getHandshakeStatus({ action = 'identify', nonce = '', subscriptionId = '', memberId = '' } = {}) {
    const cleanAction = String(action || '').trim().toLowerCase();
    const params = new URLSearchParams();
    params.set('action', cleanAction);
    if (cleanAction === 'identify') {
      if (nonce !== undefined && nonce !== null && String(nonce).trim() !== '') {
        params.set('nonce', String(nonce).trim());
      }
    } else {
      if (subscriptionId !== undefined && subscriptionId !== null && String(subscriptionId).trim() !== '') {
        params.set('subscriptionId', String(subscriptionId).trim());
      }
      if (memberId !== undefined && memberId !== null && String(memberId).trim() !== '') {
        params.set('memberId', String(memberId).trim());
      }
    }
    return await sendSignedMutation(
      'GET',
      `/v1/handshakes/status?${params.toString()}`,
      undefined,
      'HANDSHAKE_STATUS_FAILED'
    );
  }

  async function bindRole(payload = {}) {
    const windowMode = payload?.windowMode === undefined ? 'bound' : String(payload.windowMode || '').trim();
    const body = withDefaultNodeAndHost(payload, { requireHost: windowMode === 'bound' });
    const startEpoch = typeof getLifecycleEpoch === 'function' ? getLifecycleEpoch() : null;
    const resBody = await sendSignedMutation('POST', '/v1/roles/bind', body, 'ROLE_BIND_FAILED');
    commitMutationResponse(resBody, body.scopeKey || '', startEpoch);
    return resBody;
  }

  async function saveSubscription(payload = {}) {
    const rawSub = isPlainObject(payload) && 'subscription' in payload ? payload.subscription : payload;
    const cleanSub = sanitizeSubscriptionPayload(rawSub);
    const body = { subscription: cleanSub };
    const fallbackScope = normalizeScopeKeyInput(cleanSub?.scopeKey || '');
    const startEpoch = typeof getLifecycleEpoch === 'function' ? getLifecycleEpoch() : null;
    const resBody = await sendSignedMutation('POST', '/v1/subscriptions/save', body, 'SAVE_SUBSCRIPTION_FAILED');
    commitMutationResponse(resBody, fallbackScope, startEpoch);
    return resBody;
  }

  async function deleteSubscription(payload = {}) {
    const clean = stripThinClientLocalFields(payload);
    const subscriptionId = typeof clean.subscriptionId === 'string' ? clean.subscriptionId.trim() : '';
    const startEpoch = typeof getLifecycleEpoch === 'function' ? getLifecycleEpoch() : null;
    const resBody = await sendSignedMutation(
      'POST',
      '/v1/subscriptions/delete',
      { subscriptionId },
      'DELETE_SUBSCRIPTION_FAILED'
    );
    commitMutationResponse(resBody, clean.scopeKey || '', startEpoch);
    return resBody;
  }

  async function applyPreset(payload = {}) {
    const clean = stripThinClientLocalFields(payload);
    const body = {
      scopeKey: clean.scopeKey,
      preset: clean.preset,
      ...(clean.replaceExisting !== undefined ? { replaceExisting: Boolean(clean.replaceExisting) } : {}),
    };
    const startEpoch = typeof getLifecycleEpoch === 'function' ? getLifecycleEpoch() : null;
    const resBody = await sendSignedMutation('POST', '/v1/repos/preset', body, 'APPLY_PRESET_FAILED');
    commitMutationResponse(resBody, clean.scopeKey || '', startEpoch);
    return resBody;
  }

  async function releaseSlot(payload = {}) {
    const clean = stripThinClientLocalFields(payload);
    const body = {
      scopeKey: clean.scopeKey,
      ...(clean.subscriptionId !== undefined ? { subscriptionId: clean.subscriptionId } : {}),
      ...(clean.memberId !== undefined ? { memberId: clean.memberId } : {}),
      ...(clean.number !== undefined ? { number: clean.number } : {}),
      ...(clean.slot !== undefined ? { slot: clean.slot } : {}),
    };
    const startEpoch = typeof getLifecycleEpoch === 'function' ? getLifecycleEpoch() : null;
    const resBody = await sendSignedMutation('POST', '/v1/slots/release', body, 'RELEASE_SLOT_FAILED');
    commitMutationResponse(resBody, clean.scopeKey || '', startEpoch);
    return resBody;
  }

  async function listChannelMessages(payload = {}) {
    const clean = stripThinClientLocalFields(payload);
    return await sendSignedMutation('POST', '/v1/channels/messages', clean, 'CHANNEL_LIST_FAILED');
  }

  async function sendControlChannelMessage(payload = {}) {
    const clean = stripThinClientLocalFields(payload);
    const startEpoch = typeof getLifecycleEpoch === 'function' ? getLifecycleEpoch() : null;
    try {
      const resBody = await sendSignedMutation('POST', '/v1/channels/send', clean, 'CHANNEL_SEND_FAILED');
      commitMutationResponse(resBody, clean.scopeKey || '', startEpoch);
      return resBody;
    } catch (err) {
      if (err?.body && isPlainObject(err.body)) {
        if (err.body.scope !== undefined || err.body.controlEpoch !== undefined) {
          commitMutationResponse(err.body, clean.scopeKey || '', startEpoch);
        }
        if (err.status === 200) {
          return err.body;
        }
      }
      throw err;
    }
  }

  async function resolvePendingRebind(payload = {}) {
    const clean = stripThinClientLocalFields(payload);
    const body = {
      subscriptionId: typeof clean.subscriptionId === 'string' ? clean.subscriptionId.trim() : '',
      ...(clean.memberId !== undefined ? { memberId: String(clean.memberId || '').trim() } : {}),
      action: typeof clean.action === 'string' ? clean.action.trim() : '',
      ...(clean.expectedRevision !== undefined ? { expectedRevision: clean.expectedRevision } : {}),
    };
    const startEpoch = typeof getLifecycleEpoch === 'function' ? getLifecycleEpoch() : null;
    const resBody = await sendSignedMutation(
      'POST',
      '/v1/roles/pending-rebind',
      body,
      'PENDING_REBIND_FAILED'
    );
    commitMutationResponse(resBody, clean.scopeKey || '', startEpoch);
    return resBody;
  }

  async function listGithubRepos(payload = {}, { timeoutMs = DEFAULT_REMOTE_GH_TIMEOUT_MS } = {}) {
    const clean = stripThinClientLocalFields(payload);
    const body = {
      ...(clean.accountId !== undefined ? { accountId: clean.accountId } : {}),
      ...(clean.repo !== undefined ? { repo: clean.repo } : {}),
      ...(clean.scopeKey !== undefined ? { scopeKey: clean.scopeKey } : {}),
      ...(clean.limit !== undefined ? { limit: clean.limit } : {}),
    };
    return await sendSignedMutation(
      'POST',
      '/v1/github/repos',
      body,
      'LIST_GITHUB_REPOS_FAILED',
      { timeoutMs }
    );
  }

  async function connectRepo(payload = {}, { timeoutMs = DEFAULT_REMOTE_GH_TIMEOUT_MS } = {}) {
    const clean = stripThinClientLocalFields(payload);
    const body = {
      ...(clean.repo !== undefined ? { repo: clean.repo } : {}),
      ...(clean.githubAccountId !== undefined ? { githubAccountId: clean.githubAccountId } : {}),
      ...(clean.scopeKey !== undefined ? { scopeKey: clean.scopeKey } : {}),
    };
    const fallbackScope = normalizeScopeKeyInput(clean.scopeKey || '');
    const startEpoch = typeof getLifecycleEpoch === 'function' ? getLifecycleEpoch() : null;
    const resBody = await sendSignedMutation(
      'POST',
      '/v1/repos/connect',
      body,
      'CONNECT_REPO_FAILED',
      { timeoutMs }
    );
    commitMutationResponse(resBody, fallbackScope, startEpoch);
    return resBody;
  }

  const isSelfRevokeLifecycleAlive = (startEpoch) =>
    !isStopped() &&
    getConnectionState() === 'online' &&
    (startEpoch === null || typeof getLifecycleEpoch !== 'function' || getLifecycleEpoch() === startEpoch);

  async function selfRevokePeer({ timeoutMs, beforeRetryFn = null } = {}) {
    const startEpoch = typeof getLifecycleEpoch === 'function' ? getLifecycleEpoch() : null;
    const sendRevokeOnce = () =>
      sendSignedMutation('POST', '/v1/peers/self-revoke', {}, 'SELF_REVOKE_FAILED', {
        timeoutMs,
        infer409AsStaleEpoch: false,
      });
    try {
      const resBody = await sendRevokeOnce();
      if (resBody?.ok !== true) {
        throw buildErrorWithCode('SELF_REVOKE_FAILED', 'Invalid self-revoke response payload', {
          status: 200,
          body: resBody,
        });
      }
      return resBody;
    } catch (err) {
      const errStatus = Number(err?.status || 0);
      const explicitBodyCode =
        typeof err?.body?.code === 'string' ? err.body.code.trim().toUpperCase() : '';
      const errCode = String(err?.code || '').trim().toUpperCase();
      if (
        errStatus !== 409 ||
        explicitBodyCode !== 'STALE_CONTROL_EPOCH' ||
        errCode !== 'STALE_CONTROL_EPOCH' ||
        NON_RETRYABLE_SELF_REVOKE_CODES.has(errCode) ||
        typeof syncHealthFn !== 'function' ||
        !isSelfRevokeLifecycleAlive(startEpoch)
      ) {
        throw err;
      }
      if (typeof beforeRetryFn === 'function') {
        await beforeRetryFn();
      }
      const targetUrl = requireControlTarget();
      try {
        await syncHealthFn(targetUrl);
      } catch (syncErr) {
        if (isOfflineTransportError(syncErr)) {
          throw buildErrorWithCode(
            'CONTROL_OFFLINE',
            String(syncErr?.message || 'Control plane is unreachable'),
            { cause: syncErr }
          );
        }
        throw syncErr;
      }
      if (!isSelfRevokeLifecycleAlive(startEpoch)) {
        throw err;
      }
      if (typeof beforeRetryFn === 'function') {
        await beforeRetryFn();
      }
      const retryBody = await sendRevokeOnce();
      if (retryBody?.ok !== true) {
        throw buildErrorWithCode('SELF_REVOKE_FAILED', 'Invalid self-revoke response payload', {
          status: 200,
          body: retryBody,
        });
      }
      return retryBody;
    }
  }

  return {
    identifyHandshake,
    bindHandshake,
    getHandshakeStatus,
    bindRole,
    saveSubscription,
    deleteSubscription,
    applyPreset,
    releaseSlot,
    listChannelMessages,
    sendControlChannelMessage,
    resolvePendingRebind,
    listGithubRepos,
    connectRepo,
    selfRevokePeer,
  };
}
