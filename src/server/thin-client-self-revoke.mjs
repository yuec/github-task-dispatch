import { applyGlobalConfigPatch, loadConfig, saveConfig, withConfigLock } from '../shared/config.mjs';
import { getSharedDb } from '../shared/db.mjs';
import { buildClientUiState, isThinClientConfig } from './client-state.mjs';
import { buildScopedExtra, jsonToolResponse } from './mcp-utils.mjs';
import {
  detachActiveThinClient,
  getThinClientRuntimeSnapshot,
  normalizeThinClientPairing,
  restoreRemoteWorkerForClient,
  sameThinClientPairing,
  stopRemoteWorkerForClient,
  waitForActiveThinClient,
} from './thin-client-runtime.mjs';

const SELF_REVOKE_BOOT_WAIT_MS = 2000;
const SELF_REVOKE_REQUEST_TIMEOUT_MS = 5000;
const LOCAL_PAIRING_GUARD_ABORT = Symbol('LOCAL_PAIRING_GUARD_ABORT');

const KNOWN_OFFLINE_REVOKE_CODES = new Set([
  'CONTROL_FENCED',
  'SPLIT_BRAIN_CONFLICT',
  'SALT_EPOCH_MISMATCH',
  'FORBIDDEN',
  'NODE_NOT_PAIRED',
  'STALE_CONTROL_EPOCH',
]);

const KNOWN_ONLINE_REVOKE_ERROR_CODES = new Set([
  'CONTROL_FENCED',
  'SPLIT_BRAIN_CONFLICT',
  'STALE_CONTROL_EPOCH',
  'NODE_NOT_PAIRED',
  'SALT_EPOCH_MISMATCH',
  'FORBIDDEN',
  'UNTRUSTED_PEER',
  'SELF_REVOKE_FORBIDDEN',
  'CONTROL_OFFLINE',
  'SELF_REVOKE_FAILED',
]);

function formatSelfRevokeWarning(revokeErrorCode) {
  switch (revokeErrorCode) {
    case 'CONTROL_FENCED':
      return '已断开本地连接，但 Center 当前处于护栏隔离只读状态，未能通知 Center 吊销当前节点；请在主控端恢复后手动吊销。';
    case 'SPLIT_BRAIN_CONFLICT':
      return '已断开本地连接，但 Center 检测到分脑冲突并处于护栏保护状态，未能通知 Center 吊销当前节点；请在主控端处理冲突后手动吊销。';
    case 'STALE_CONTROL_EPOCH':
      return '已断开本地连接，但控制代际已过期且同步失败，未能通知 Center 吊销当前节点；如有需要请在 Center 手动吊销。';
    case 'NODE_NOT_PAIRED':
      return '已断开本地连接，但本地节点身份密钥缺失，未能向 Center 发送吊销请求；如有需要请在 Center 手动吊销。';
    case 'SALT_EPOCH_MISMATCH':
      return '已断开本地连接，但集群盐值代际不匹配，未能确认 Center 是否已吊销当前节点；请在 Center 核查或手动吊销。';
    case 'FORBIDDEN':
    case 'UNTRUSTED_PEER':
    case 'SELF_REVOKE_FORBIDDEN':
      return '已断开本地连接，但 Center 拒绝了自吊销请求；如有需要请在 Center 手动核查或吊销当前节点。';
    case 'CONTROL_OFFLINE':
      return '已断开本地连接，但当前无法连接 Center（离线或请求超时），未能通知 Center 吊销当前节点；请在 Center 手动吊销。';
    default:
      return '已断开本地连接，但通知 Center 吊销当前节点失败；如有需要请在 Center 手动吊销此节点。';
  }
}

function projectAffectedRoles(rawRoles) {
  if (!Array.isArray(rawRoles)) return [];
  return rawRoles
    .filter((role) => role && typeof role === 'object' && !Array.isArray(role))
    .map((role) => ({
      repo: String(role.repo || ''),
      unit: String(role.unit || ''),
      role: String(role.role || ''),
      ...(role.memberId ? { memberId: String(role.memberId) } : {}),
    }));
}

function projectSelfRevokePayload(res) {
  return {
    status: String(res?.status || 'revoked'),
    nodeId: String(res?.nodeId || ''),
    revokedAt: Number(res?.revokedAt || 0),
    saltEpoch: Number(res?.saltEpoch || 0),
    reconciledDispatchCount: Number(res?.reconciledDispatchCount || 0),
    promotedRebindCount: Number(res?.promotedRebindCount || 0),
    affectedBoundCount: Number(res?.affectedBoundCount || 0),
    affectedRoles: projectAffectedRoles(res?.affectedRoles),
  };
}

function classifyOnlineRevokeFailure(err) {
  const status = Number(err?.status || 0);
  const causeCode = String(err?.cause?.code || '').trim().toUpperCase();
  const rawCode = String(err?.code || err?.errorCode || '').trim().toUpperCase();
  if (status === 403 && rawCode === 'PEER_REVOKED') {
    return { centerRevoked: true, alreadyRevoked: true, revokeErrorCode: '', warning: '' };
  }
  const revokeErrorCode =
    causeCode === 'NODE_NOT_PAIRED'
      ? 'NODE_NOT_PAIRED'
      : KNOWN_ONLINE_REVOKE_ERROR_CODES.has(rawCode)
        ? rawCode
        : 'SELF_REVOKE_FAILED';
  return {
    centerRevoked: false,
    alreadyRevoked: false,
    revokeErrorCode,
    warning: formatSelfRevokeWarning(revokeErrorCode),
  };
}

function classifyOfflineRevokeStatus(clientState) {
  const offlineReason = String(clientState?.offlineReason || '').trim().toUpperCase();
  if (offlineReason === 'PEER_REVOKED') {
    return { centerRevoked: true, alreadyRevoked: true, revokeErrorCode: '', warning: '' };
  }
  const revokeErrorCode = KNOWN_OFFLINE_REVOKE_CODES.has(offlineReason)
    ? offlineReason
    : 'CONTROL_OFFLINE';
  return {
    centerRevoked: false,
    alreadyRevoked: false,
    revokeErrorCode,
    warning: formatSelfRevokeWarning(revokeErrorCode),
  };
}

async function buildConcurrentPairingChangeResponse({
  latestCfg,
  hostAdapter,
  stateRuntime,
  scopedExtra,
  args,
  centerRevoked = false,
  alreadyRevoked = false,
  revokeErrorCode = '',
  warning = '',
  selfRevoke = null,
}) {
  let state;
  if (isThinClientConfig(latestCfg)) {
    const rtSnap = getThinClientRuntimeSnapshot();
    const matchingClientState =
      rtSnap.activeClient && sameThinClientPairing(rtSnap.activePairing, latestCfg.controlClient)
        ? rtSnap.activeClient.getState?.()
        : null;
    const convId = stateRuntime.extractCallConversationId(scopedExtra, args?.conversationId);
    state = buildClientUiState({
      clientState: matchingClientState,
      cfg: latestCfg,
      hostAdapter,
      currentConversationId: convId,
    });
  } else {
    state = await stateRuntime.buildStateForCall(getSharedDb(), latestCfg, scopedExtra);
  }
  return jsonToolResponse({
    ok: false,
    code: 'PAIRING_CHANGED_CONCURRENTLY',
    errorCode: 'PAIRING_CHANGED_CONCURRENTLY',
    error: '配对配置在断开期间已并发变更，已保留新配置。',
    centerRevoked,
    alreadyRevoked,
    ...(revokeErrorCode ? { revokeErrorCode } : {}),
    ...(warning ? { warning } : {}),
    ...(selfRevoke ? { selfRevoke } : {}),
    state,
  });
}

function hasSelfRevokePairingConflict({ client, pinnedGeneration, pinnedPairing }) {
  const latest = loadConfig();
  const rt = getThinClientRuntimeSnapshot();
  const conflict =
    !isThinClientConfig(latest) ||
    !sameThinClientPairing(latest.controlClient, pinnedPairing) ||
    rt.generation !== pinnedGeneration ||
    (client !== null &&
      (rt.activeClient !== client ||
        rt.activeGeneration !== pinnedGeneration ||
        !sameThinClientPairing(rt.activePairing, pinnedPairing)));
  return { conflict, latest };
}

/**
 * Disconnect a Thin Client cleanly: pin original generation/pairing snapshot, verify instance
 * and latest disk config before stopping worker or sending signed `POST /v1/peers/self-revoke`,
 * honestly degrade on offline/timeout/guard errors, and clear local pairing under snapshot lock.
 */
export async function handleThinClientSelfRevoke({
  args,
  extra,
  cfg,
  hostAdapter,
  stateRuntime,
  ensureStandaloneLifecycleActive = null,
}) {
  const scopedExtra = buildScopedExtra(extra, args, hostAdapter);
  if (!isThinClientConfig(cfg)) {
    ensureStandaloneLifecycleActive?.();
    const db = getSharedDb();
    const state = await stateRuntime.buildStateForCall(db, cfg, scopedExtra);
    return jsonToolResponse({
      ok: true,
      alreadyLocal: true,
      centerRevoked: false,
      alreadyRevoked: false,
      state,
    });
  }

  const diskPairing = normalizeThinClientPairing(cfg?.controlClient);
  const entrySnap = getThinClientRuntimeSnapshot();
  const hasPinnedInstance = Boolean(entrySnap.activeClient || entrySnap.booting);
  const pinnedGeneration = entrySnap.activeClient
    ? entrySnap.activeGeneration
    : entrySnap.booting
      ? entrySnap.bootGeneration
      : entrySnap.generation;
  const pinnedPairing = entrySnap.activeClient
    ? entrySnap.activePairing
    : entrySnap.booting
      ? entrySnap.bootPairing
      : diskPairing;

  if (hasPinnedInstance && !sameThinClientPairing(pinnedPairing, diskPairing)) {
    return await buildConcurrentPairingChangeResponse({
      latestCfg: cfg,
      hostAdapter,
      stateRuntime,
      scopedExtra,
      args,
    });
  }

  let client = entrySnap.activeClient;
  if (!client && entrySnap.booting) {
    const waitRes = await waitForActiveThinClient({
      timeoutMs: SELF_REVOKE_BOOT_WAIT_MS,
      expectedGeneration: pinnedGeneration,
      expectedPairing: pinnedPairing,
    });
    if (waitRes.generationChanged) {
      return await buildConcurrentPairingChangeResponse({
        latestCfg: loadConfig(),
        hostAdapter,
        stateRuntime,
        scopedExtra,
        args,
      });
    }
    client = waitRes.client;
  }

  const { conflict: prePostConflict, latest: latestBeforePost } = hasSelfRevokePairingConflict({
    client,
    pinnedGeneration,
    pinnedPairing,
  });
  if (prePostConflict) {
    return await buildConcurrentPairingChangeResponse({
      latestCfg: latestBeforePost,
      hostAdapter,
      stateRuntime,
      scopedExtra,
      args,
    });
  }

  const clientState = client ? client.getState?.() : null;
  let centerRevoked = false;
  let alreadyRevoked = false;
  let revokeErrorCode = '';
  let warning = '';
  let selfRevoke = null;

  if (client && clientState?.connectionState === 'online') {
    stopRemoteWorkerForClient(client, pinnedGeneration);
    try {
      const res = await client.selfRevokePeer({
        timeoutMs: SELF_REVOKE_REQUEST_TIMEOUT_MS,
        beforeRetryFn: () => {
          const { conflict } = hasSelfRevokePairingConflict({
            client,
            pinnedGeneration,
            pinnedPairing,
          });
          if (conflict) {
            const conflictErr = new Error('Pairing configuration changed during self-revoke refresh');
            conflictErr.code = 'PAIRING_CHANGED_CONCURRENTLY';
            conflictErr[LOCAL_PAIRING_GUARD_ABORT] = true;
            throw conflictErr;
          }
        },
      });
      if (res?.ok !== true) {
        ({ centerRevoked, alreadyRevoked, revokeErrorCode, warning } = classifyOnlineRevokeFailure({
          status: 200,
          code: res?.code || 'SELF_REVOKE_FAILED',
          body: res,
        }));
      } else {
        centerRevoked = true;
        alreadyRevoked = false;
        selfRevoke = projectSelfRevokePayload(res);
      }
    } catch (err) {
      if (err?.[LOCAL_PAIRING_GUARD_ABORT] === true) {
        restoreRemoteWorkerForClient(client, pinnedGeneration);
        return await buildConcurrentPairingChangeResponse({
          latestCfg: loadConfig(),
          hostAdapter,
          stateRuntime,
          scopedExtra,
          args,
        });
      }
      ({ centerRevoked, alreadyRevoked, revokeErrorCode, warning } = classifyOnlineRevokeFailure(err));
    }
  } else {
    ({ centerRevoked, alreadyRevoked, revokeErrorCode, warning } = classifyOfflineRevokeStatus(clientState));
  }

  let clearedLocal = false;
  let localDispatchDisabled = false;
  const latestAfter = await withConfigLock(async () => {
    const latest = loadConfig();
    if (!isThinClientConfig(latest) || !sameThinClientPairing(latest.controlClient, pinnedPairing)) {
      return latest;
    }
    clearedLocal = true;
    localDispatchDisabled = latest.dispatchEnabled === true;
    const latestCc = latest.controlClient && typeof latest.controlClient === 'object' ? latest.controlClient : {};
    const patch = {
      dispatchEnabled: false,
      controlClient: {
        discoveryMode: latestCc.discoveryMode || 'lan',
        manualUrl: '',
        expectedPubKeyFp: '',
        registryUrl: latestCc.registryUrl || '',
        remoteDispatchEnabled: latestCc.remoteDispatchEnabled !== false,
        scopeMappings: Array.isArray(latestCc.scopeMappings) ? latestCc.scopeMappings : [],
      },
    };
    const saved = saveConfig(applyGlobalConfigPatch(latest, patch, { nowMs: Date.now() }));
    await detachActiveThinClient({ expectedPairing: pinnedPairing });
    return saved;
  });

  if (clearedLocal) {
    ensureStandaloneLifecycleActive?.();
    const state = await stateRuntime.buildStateForCall(getSharedDb(), latestAfter, scopedExtra);
    return jsonToolResponse({
      ok: true,
      centerRevoked,
      alreadyRevoked,
      localDispatchDisabled,
      ...(revokeErrorCode ? { revokeErrorCode } : {}),
      ...(warning ? { warning } : {}),
      ...(selfRevoke ? { selfRevoke } : {}),
      state,
    });
  }

  restoreRemoteWorkerForClient(client, pinnedGeneration);
  return await buildConcurrentPairingChangeResponse({
    latestCfg: latestAfter,
    hostAdapter,
    stateRuntime,
    scopedExtra,
    args,
    centerRevoked,
    alreadyRevoked,
    revokeErrorCode,
    warning,
    selfRevoke,
  });
}
