// Align with the 45m foreign receipt window (FOREIGN_RECEIPT_TIMEOUT_MS) plus a 2m grace buffer
// so long Codex reviews without a live completion promise (queued or resumed started) are not
// prematurely evicted at 12m while truly lost deliveries still expire cleanly.
export const DEFAULT_PROBE_TTL_MS = 47 * 60_000;
export const DEFAULT_PROBE_INTERVAL_MS = 30_000;
export const DEFAULT_MAX_PENDING_PROBES = 500;

const ENQUEUEABLE_PROBE_STATUSES = new Set(['queued', 'started']);
const VALID_PROBE_STATUSES = new Set(['started', 'sent', 'failed']);
const TERMINAL_PROBE_STATUSES = new Set(['sent', 'failed']);

function normalizePositiveMs(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

/**
 * Bounded in-memory receipt probe queue for remote `queued` or `started` deliveries that
 * have no live completion promise and must be polled via `hostAdapter.checkDeliveries`.
 */
export function createRemoteDeliveryProbe({
  hostAdapter,
  env = process.env,
  isOnline,
  sendAck,
  probeIntervalMs = DEFAULT_PROBE_INTERVAL_MS,
  ttlMs,
  maxEntries = DEFAULT_MAX_PENDING_PROBES,
} = {}) {
  const canProbeAdapter =
    hostAdapter?.capabilities?.receiptProbe === 'api' &&
    typeof hostAdapter?.checkDeliveries === 'function';
  const effectiveIntervalMs = normalizePositiveMs(probeIntervalMs, DEFAULT_PROBE_INTERVAL_MS);
  const explicitTtlMs = typeof ttlMs === 'boolean' ? NaN : Number(ttlMs);
  const hasExplicitTtl =
    ttlMs !== undefined && ttlMs !== null && Number.isFinite(explicitTtlMs) && explicitTtlMs > 0;
  const effectiveTtlMs = hasExplicitTtl ? Math.floor(explicitTtlMs) : DEFAULT_PROBE_TTL_MS;
  const effectiveMaxEntries = normalizePositiveMs(maxEntries, DEFAULT_MAX_PENDING_PROBES);

  const pendingProbes = new Map();
  let generation = 0;
  let probingToken = null;

  function pruneExpired(now = Date.now()) {
    for (const [key, entry] of pendingProbes.entries()) {
      if (now - entry.ttlAnchorAt >= effectiveTtlMs) {
        pendingProbes.delete(key);
      }
    }
  }

  function enqueue({ ackBase, adapterDeliveryId, probeConvId, status } = {}) {
    if (!canProbeAdapter || !ENQUEUEABLE_PROBE_STATUSES.has(status)) return false;
    const cleanAdapterId = String(adapterDeliveryId || '').trim();
    const cleanConvId = String(probeConvId || '').trim();
    const eventKey = String(ackBase?.eventKey || '').trim();
    const deliveryId = String(ackBase?.deliveryId || '').trim();
    if (!cleanAdapterId || !cleanConvId || !eventKey || !deliveryId) return false;

    const now = Date.now();
    pruneExpired(now);
    const key = `${eventKey}\0${deliveryId}`;
    if (!pendingProbes.has(key) && pendingProbes.size >= effectiveMaxEntries) {
      const oldestKey = pendingProbes.keys().next().value;
      if (oldestKey !== undefined) pendingProbes.delete(oldestKey);
    }
    pendingProbes.set(key, {
      key,
      ackBase,
      adapterDeliveryId: cleanAdapterId,
      probeConvId: cleanConvId,
      lastStatus: status,
      createdAt: now,
      ttlAnchorAt: now,
      startedExtended: false,
      nextProbeAt: now + effectiveIntervalMs,
    });
    return true;
  }

  async function probeDue() {
    if (!canProbeAdapter || !isOnline?.() || probingToken !== null || pendingProbes.size === 0) {
      return false;
    }
    const probeStartedAt = Date.now();
    pruneExpired(probeStartedAt);
    if (pendingProbes.size === 0) return false;

    const due = [];
    for (const entry of pendingProbes.values()) {
      if (entry.nextProbeAt <= probeStartedAt) due.push(entry);
    }
    if (due.length === 0) return false;

    const myGen = generation;
    const myToken = Symbol('probe');
    probingToken = myToken;
    try {
      const batch = due.map((entry) => ({
        conversationId: entry.probeConvId,
        deliveryId: entry.adapterDeliveryId,
        status: entry.lastStatus,
        updatedAt: entry.ttlAnchorAt,
      }));
      let results;
      try {
        results = await hostAdapter.checkDeliveries(batch, { env });
      } catch (err) {
        if (process.env.GTD_DEBUG === '1') {
          console.error('[remote-delivery-probe] checkDeliveries error:', err);
        }
        if (myGen === generation) {
          for (const entry of due) {
            if (pendingProbes.get(entry.key) === entry) {
              entry.nextProbeAt = probeStartedAt + effectiveIntervalMs;
            }
          }
        }
        return false;
      }

      if (myGen !== generation || !isOnline?.()) return false;

      for (const entry of due) {
        if (myGen !== generation || !isOnline?.()) return false;
        if (pendingProbes.get(entry.key) !== entry) continue;

        const rawStatus = results instanceof Map ? results.get(entry.adapterDeliveryId) : undefined;
        const observed = VALID_PROBE_STATUSES.has(rawStatus) ? rawStatus : '';
        if (!observed || observed === entry.lastStatus) {
          if (Date.now() - entry.ttlAnchorAt >= effectiveTtlMs) {
            pendingProbes.delete(entry.key);
          } else {
            entry.nextProbeAt = probeStartedAt + effectiveIntervalMs;
          }
          continue;
        }

        if (TERMINAL_PROBE_STATUSES.has(observed)) {
          pendingProbes.delete(entry.key);
          await sendAck({
            ...entry.ackBase,
            status: observed,
            success: observed !== 'failed',
          });
          continue;
        }

        const previousStatus = entry.lastStatus;
        const outcome = await sendAck({
          ...entry.ackBase,
          status: observed,
          success: true,
        });
        if (myGen !== generation) return false;
        if (pendingProbes.get(entry.key) !== entry) continue;
        if (outcome === 'rejected') {
          pendingProbes.delete(entry.key);
        } else {
          if (
            !hasExplicitTtl &&
            !entry.startedExtended &&
            previousStatus === 'queued' &&
            observed === 'started'
          ) {
            entry.ttlAnchorAt = Date.now();
            entry.startedExtended = true;
          }
          entry.lastStatus = observed;
          entry.nextProbeAt = probeStartedAt + effectiveIntervalMs;
        }
      }
      return true;
    } finally {
      if (probingToken === myToken) probingToken = null;
    }
  }

  function drop(key) {
    return pendingProbes.delete(key);
  }

  function stop() {
    generation += 1;
    probingToken = null;
    pendingProbes.clear();
  }

  return {
    enqueue,
    drop,
    probeDue,
    stop,
    getCount: () => pendingProbes.size,
  };
}
