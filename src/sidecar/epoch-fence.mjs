import { pinnedHttpsRequest } from '../control/tls-pin.mjs';
import {
  CLUSTER_ROLES,
  FENCED_REASONS,
  evaluateEpochObservation,
} from '../shared/cluster/epoch-guard.mjs';
import { loadOrCreateNodeIdentity } from '../shared/cluster/identity.mjs';
import {
  getClusterState,
  getTrustedPeer,
  recordClusterFence,
  recordSplitBrainConflict,
} from '../shared/db/cluster-state.mjs';

function formatHttpsHost(address) {
  const clean = String(address || '').trim();
  if (!clean) return '';
  return clean.includes(':') && !clean.startsWith('[') ? `[${clean}]` : clean;
}

function getLiveConn(getDbFn) {
  if (typeof getDbFn !== 'function') return null;
  let db;
  try {
    db = getDbFn();
  } catch (err) {
    console.error('[epoch-fence] getDbFn failed:', err?.message || err);
    return null;
  }
  const conn = db?.conn || db;
  if (!conn || conn.open === false || conn.isOpen === false || typeof conn.prepare !== 'function') {
    return null;
  }
  try {
    const hasTable = conn
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'cluster_state' LIMIT 1")
      .get();
    return hasTable ? conn : null;
  } catch (err) {
    console.error('[epoch-fence] cluster_state check failed:', err?.message || err);
    return null;
  }
}

function readSnapshot(conn) {
  const row = conn
    .prepare(
      'SELECT center_node_id, control_epoch, max_known_epoch, cluster_role, fenced_reason FROM cluster_state WHERE id = 1'
    )
    .get();
  if (!row) return null;
  return {
    centerNodeId: String(row.center_node_id || ''),
    controlEpoch: Number(row.control_epoch || 1),
    maxKnownEpoch: Number(row.max_known_epoch || row.control_epoch || 1),
    clusterRole: String(row.cluster_role || CLUSTER_ROLES.CENTER),
    fencedReason: String(row.fenced_reason || ''),
  };
}

/**
 * Unified epoch-fence gate for host-managed Sidecar, standalone Control Daemon,
 * and `control-host` LAN beacon verification.
 */
export function createEpochFence({
  getDbFn = null,
  getDataDirFn = null,
  getIdentityFn = null,
  instanceBootId = '',
  onEnterFence = null,
  onRecoverCenter = null,
  onFenceChanged = null,
  onDiagnostic = null,
  pinnedRequestFn = pinnedHttpsRequest,
  probeTimeoutMs = 3_000,
  nowFn = Date.now,
} = {}) {
  let prevState = null;
  let fenced = false;
  const inFlightProbes = new Map();

  function emitDiagnostic(diag) {
    if (typeof onDiagnostic === 'function') {
      try {
        onDiagnostic({ ...diag, tsMs: nowFn() });
      } catch (err) {
        console.error('[epoch-fence] onDiagnostic failed:', err?.message || err);
      }
    }
  }

  function sync() {
    const conn = getLiveConn(getDbFn);
    if (!conn) return false;
    let snap = null;
    try {
      snap = readSnapshot(conn);
    } catch (err) {
      console.error('[epoch-fence] failed reading cluster_state:', err?.message || err);
      return fenced;
    }
    if (!snap) {
      prevState = null;
      fenced = false;
      return false;
    }

    const nextFenced = snap.clusterRole !== CLUSTER_ROLES.CENTER;
    const wasFenced = fenced;
    const prevEpoch = prevState?.controlEpoch ?? snap.controlEpoch;
    prevState = snap;
    fenced = nextFenced;

    if (nextFenced && !wasFenced) {
      try {
        onEnterFence?.(snap);
      } catch (err) {
        console.error('[epoch-fence] onEnterFence failed:', err?.message || err);
      }
    } else if (!nextFenced && (wasFenced || snap.controlEpoch > prevEpoch)) {
      try {
        onRecoverCenter?.(snap);
      } catch (err) {
        console.error('[epoch-fence] onRecoverCenter failed:', err?.message || err);
      }
    }
    return fenced;
  }

  async function probePinnedHealth(address, port, expectedPubKeyFp) {
    const host = formatHttpsHost(address);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
    const url = `https://${host}:${port}`;
    try {
      const res = await pinnedRequestFn({
        url,
        expectedPubKeyFp,
        method: 'GET',
        path: '/v1/health',
        timeoutMs: probeTimeoutMs,
      });
      if (res?.status === 200 && res?.body?.ok) {
        return res.body;
      }
      return null;
    } catch (err) {
      emitDiagnostic({ code: 'EPOCH_HEALTH_PROBE_FAILED', message: String(err?.message || err) });
      return null;
    }
  }

  async function handleBeaconImpl(beacon) {
    if (!beacon || typeof beacon !== 'object') return { action: 'ignored_invalid' };
    const conn = getLiveConn(getDbFn);
    if (!conn) return { action: 'ignored_uninitialized' };
    const localState = getClusterState(conn);
    if (!localState) return { action: 'ignored_uninitialized' };

    let localIdentity = typeof getIdentityFn === 'function' ? getIdentityFn() : null;
    if (!localIdentity && typeof getDataDirFn === 'function') {
      localIdentity = loadOrCreateNodeIdentity(getDataDirFn());
    }
    if (!localIdentity?.nodeId || !localIdentity?.pubKeyFp) {
      return { action: 'ignored_missing_identity' };
    }

    const remoteNodeId = String(beacon.nodeId || '').trim();
    const remoteFp = String(beacon.pubKeyFp || '').trim().toLowerCase();
    const remoteBootId = String(beacon.instanceBootId || '').trim();
    const localFp = String(localIdentity.pubKeyFp || '').trim().toLowerCase();
    const beaconEpoch = Number(beacon.controlEpoch);

    const readConflictRemoteBootId = (state) => {
      try {
        return String(JSON.parse(state?.conflictJson || '{}')?.remoteBootId || '');
      } catch {
        return '';
      }
    };

    if (remoteNodeId === localIdentity.nodeId) {
      if (instanceBootId && remoteBootId === instanceBootId) {
        return { action: 'ignored_self' };
      }
      if (remoteFp !== localFp) {
        emitDiagnostic({
          code: 'SPOOFED_SELF_BEACON',
          remoteNodeId,
          remotePubKeyFpPrefix: remoteFp.slice(0, 16),
        });
        return { action: 'diagnostic_spoofed_self_fp' };
      }
      if (
        localState.clusterRole === CLUSTER_ROLES.SPLIT_BRAIN_CONFLICT &&
        localState.fencedReason === FENCED_REASONS.SPLIT_BRAIN_CONFLICT &&
        remoteBootId &&
        remoteBootId === readConflictRemoteBootId(localState) &&
        (!Number.isSafeInteger(beaconEpoch) || beaconEpoch <= localState.maxKnownEpoch)
      ) {
        return { action: 'already_fenced' };
      }
      const health = await probePinnedHealth(beacon.address, Number(beacon.httpsPort), localIdentity.pubKeyFp);
      if (!health || !health.instanceBootId || health.instanceBootId === instanceBootId) {
        return { action: 'ignored_dead_self_beacon' };
      }
      const fresh = getClusterState(conn) || localState;
      const healthEpoch = Number(health.controlEpoch) || 1;
      if (
        fresh.clusterRole === CLUSTER_ROLES.SPLIT_BRAIN_CONFLICT &&
        fresh.fencedReason === FENCED_REASONS.SPLIT_BRAIN_CONFLICT &&
        String(health.instanceBootId) === readConflictRemoteBootId(fresh) &&
        healthEpoch <= fresh.maxKnownEpoch
      ) {
        return { action: 'already_fenced' };
      }
      const nowMs = nowFn();
      const updated = recordSplitBrainConflict(conn, {
        reason: FENCED_REASONS.SPLIT_BRAIN_CONFLICT,
        maxKnownEpoch: Math.max(fresh.maxKnownEpoch, healthEpoch),
        conflict: {
          reason: FENCED_REASONS.SPLIT_BRAIN_CONFLICT,
          source: 'lan_beacon_probe',
          localNodeId: localIdentity.nodeId,
          remoteNodeId,
          localCenterNodeId: fresh.centerNodeId,
          remoteCenterNodeId: String(health.centerNodeId || ''),
          localEpoch: fresh.controlEpoch,
          remoteEpoch: healthEpoch,
          localBootId: instanceBootId,
          remoteBootId: String(health.instanceBootId || ''),
          localPubKeyFp: localIdentity.pubKeyFp,
          remotePubKeyFp: remoteFp,
          httpsPort: Number(beacon.httpsPort) || 0,
        },
        nowMs,
      });
      sync();
      onFenceChanged?.({ reason: FENCED_REASONS.SPLIT_BRAIN_CONFLICT, state: updated });
      return { action: 'split_brain_conflict', state: updated };
    }

    const peer = getTrustedPeer(conn, remoteNodeId);
    if (!peer || peer.revokedAt !== null) {
      emitDiagnostic({
        code: 'UNTRUSTED_BEACON_IGNORED',
        remoteNodeId,
        remoteEpoch: Number(beacon.controlEpoch) || 0,
      });
      return { action: 'ignored_untrusted_beacon' };
    }
    const peerFp = String(peer.pubKeyFp || '').trim().toLowerCase();
    if (remoteFp !== peerFp) {
      emitDiagnostic({
        code: 'BEACON_FP_MISMATCH_IGNORED',
        remoteNodeId,
        remoteEpoch: Number(beacon.controlEpoch) || 0,
      });
      return { action: 'ignored_fp_mismatch' };
    }

    if (!Number.isSafeInteger(beaconEpoch) || beaconEpoch < 1) {
      return { action: 'ignored_invalid_epoch' };
    }
    if (beaconEpoch < localState.controlEpoch) {
      return { action: 'ignore_stale' };
    }
    if (beaconEpoch === localState.controlEpoch && String(beacon.centerNodeId || '').trim() === localState.centerNodeId) {
      return { action: 'ok' };
    }
    if (localState.clusterRole !== CLUSTER_ROLES.CENTER && beaconEpoch <= localState.maxKnownEpoch) {
      const alreadyCovered =
        localState.clusterRole === CLUSTER_ROLES.SPLIT_BRAIN_CONFLICT ||
        localState.fencedReason === FENCED_REASONS.HIGHER_EPOCH ||
        localState.fencedReason === FENCED_REASONS.SPLIT_BRAIN_CONFLICT ||
        localState.fencedReason === FENCED_REASONS.CLUSTER_IDENTITY_MISMATCH ||
        (localState.fencedReason === FENCED_REASONS.SAME_EPOCH_CENTER_CONFLICT &&
          beaconEpoch === localState.controlEpoch);
      if (alreadyCovered) {
        return { action: 'already_fenced' };
      }
    }

    const health = await probePinnedHealth(beacon.address, Number(beacon.httpsPort), peer.pubKeyFp);
    if (!health) {
      return { action: 'probe_failed' };
    }
    const freshState = getClusterState(conn) || localState;
    const nowMs = nowFn();
    const decision = evaluateEpochObservation({
      localState: freshState,
      incoming: {
        nodeId: remoteNodeId,
        pubKeyFp: peerFp,
        centerNodeId: health.centerNodeId,
        controlEpoch: health.controlEpoch,
        instanceBootId: health.instanceBootId,
      },
      localNodeId: localIdentity.nodeId,
      localPubKeyFp: localIdentity.pubKeyFp,
      localBootId: instanceBootId,
      verified: true,
      source: 'lan_beacon_probe',
      nowMs,
    });
    if (!decision.fence) {
      return { action: decision.action };
    }
    if (
      decision.fencedReason === FENCED_REASONS.SAME_EPOCH_CENTER_CONFLICT &&
      health.clusterRole &&
      health.clusterRole !== CLUSTER_ROLES.CENTER
    ) {
      return { action: 'ignored_standby_peer' };
    }

    const updated = recordClusterFence(conn, {
      reason: decision.fencedReason,
      maxKnownEpoch: decision.maxKnownEpoch,
      conflict: decision.conflict,
      nowMs,
    });
    sync();
    const stateChanged =
      updated.clusterRole !== freshState.clusterRole ||
      updated.fencedReason !== freshState.fencedReason ||
      updated.maxKnownEpoch !== freshState.maxKnownEpoch ||
      updated.fencedAt !== freshState.fencedAt;
    if (stateChanged) {
      onFenceChanged?.({ reason: updated.fencedReason || decision.fencedReason, state: updated });
    }
    return {
      action: stateChanged ? (updated.fencedReason || decision.fencedReason) : 'already_fenced',
      state: updated,
    };
  }

  function handleBeacon(beacon) {
    const key = `${String(beacon?.nodeId || '')}:${String(beacon?.address || '')}:${Number(beacon?.httpsPort || 0)}`;
    if (inFlightProbes.has(key)) {
      return inFlightProbes.get(key);
    }
    const task = Promise.resolve()
      .then(() => handleBeaconImpl(beacon))
      .finally(() => {
        if (inFlightProbes.get(key) === task) {
          inFlightProbes.delete(key);
        }
      });
    inFlightProbes.set(key, task);
    return task;
  }

  return {
    sync,
    isFenced: () => sync(),
    getState: () => {
      sync();
      return prevState ? { ...prevState } : null;
    },
    handleBeacon,
  };
}
