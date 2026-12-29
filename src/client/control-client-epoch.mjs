import { failWithCode, fetchAndValidateHealth } from './control-client-state.mjs';

export const MAX_EPOCH_PROBE_ATTEMPTS = 16;

/**
 * Probe `GET /v1/health` with TLS fingerprint pinning to synchronize `activeEpoch`
 * across arbitrary positive `controlEpoch` jumps (> MAX_EPOCH_PROBE_ATTEMPTS).
 */
export async function syncEpochViaHealth({
  targetUrl,
  cleanExpectedFp,
  timeoutMs,
  cleanCenterNodeId,
  currentControlEpoch,
  activeEpoch,
  target = null,
}) {
  return await fetchAndValidateHealth({
    targetUrl,
    cleanExpectedFp,
    timeoutMs,
    cleanCenterNodeId,
    currentControlEpoch,
    activeEpoch,
    target,
  });
}

/**
 * Execute signed `GET /v1/state` with `/v1/health` epoch jump recovery when `STALE_CONTROL_EPOCH`
 * is returned, preventing deadlock when Control advances > 16 epochs while Client was offline/idle.
 */
export async function sendStateGetWithEpochRecovery({
  targetUrl,
  statePath,
  sendSignedJson,
  getMinEpoch,
  getActiveEpoch,
  setActiveEpoch,
  syncHealthFn,
  isAlive = () => true,
  maxProbeAttempts = MAX_EPOCH_PROBE_ATTEMPTS,
}) {
  const minEpoch = Math.max(1, Number(getMinEpoch()) || 1);
  if (getActiveEpoch() < minEpoch) {
    setActiveEpoch(minEpoch);
  }
  let healthProbesUsed = 0;
  for (let attempt = 0; attempt < maxProbeAttempts; attempt += 1) {
    if (!isAlive()) return null;
    const res = await sendSignedJson(targetUrl, 'GET', statePath);
    if (!isAlive()) return null;
    if (res.status === 200 && res.body?.ok) {
      return res.body;
    }
    if (res.body?.code === 'STALE_CONTROL_EPOCH') {
      const prevEpoch = getActiveEpoch();
      if (healthProbesUsed < 3 && typeof syncHealthFn === 'function') {
        healthProbesUsed += 1;
        await syncHealthFn(targetUrl);
        if (!isAlive()) return null;
        if (getActiveEpoch() > prevEpoch) {
          continue;
        }
      }
      setActiveEpoch(prevEpoch + 1);
      continue;
    }
    throw failWithCode(
      res.body?.code || 'STATE_SYNC_FAILED',
      res.body?.error || `State sync failed (${res.status})`
    );
  }
  throw failWithCode(
    'STALE_CONTROL_EPOCH',
    minEpoch > 0
      ? `STALE_CONTROL_EPOCH: server rejected epoch in [${minEpoch}, ${minEpoch + maxProbeAttempts - 1}]`
      : `STALE_CONTROL_EPOCH: controlEpoch exceeds bounded probe window (${maxProbeAttempts})`
  );
}
