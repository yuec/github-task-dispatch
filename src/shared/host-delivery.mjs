import { reconcileRevokedPeerDispatches } from './db/cluster-state.mjs';
import { isQuotaOrCapacityError } from './hosts/cli-runtime.mjs';

// Optional receipt contract for hosts which acknowledge before work finishes.
// A host owns its transport and correlation IDs. The dispatcher owns persistence.
export const DELIVERY_DETAILS = Object.freeze({
  queued: '已进入目标对话队列',
  started: '目标对话正在处理',
  sent: '目标对话已完成本次处理',
  failed: '目标对话处理失败，请查看原对话',
  unconfirmed: '无法确认处理结果，请检查原对话。为避免重复投递，已暂停重发。',
});

export const DELIVERY_OUTCOMES = Object.freeze({
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  UNCONFIRMED: 'unconfirmed',
  FAILED: 'failed',
});

export function formatUnconfirmedDetail(detail = '') {
  const clean = String(detail || '').trim();
  if (!clean || clean === DELIVERY_DETAILS.unconfirmed) {
    return DELIVERY_DETAILS.unconfirmed;
  }
  if (clean.startsWith(DELIVERY_DETAILS.unconfirmed)) {
    return clean;
  }
  return `${DELIVERY_DETAILS.unconfirmed} (${clean})`;
}

/**
 * Normalize an adapter return value into a delivery outcome.
 * Adapters may declare `status: 'unconfirmed'` or `ambiguous: true` even without a `deliveryId`.
 */
export function classifyDeliveryResult(res, { stdout = '', stderr = '' } = {}) {
  const explicitStatus = typeof res?.status === 'string' ? res.status.trim().toLowerCase() : '';
  const explicitOutcome =
    typeof res?.deliveryOutcome === 'string'
      ? res.deliveryOutcome.trim().toLowerCase()
      : typeof res?.classification === 'string'
        ? res.classification.trim().toLowerCase()
        : '';
  const deliveryId = String(res?.deliveryId || '').trim();
  const rawDetail = String(res?.detail || '').trim();

  if (
    res?.ambiguous === true ||
    res?.unconfirmed === true ||
    explicitStatus === 'unconfirmed' ||
    explicitStatus === 'ambiguous' ||
    explicitOutcome === 'unconfirmed' ||
    explicitOutcome === 'ambiguous'
  ) {
    return {
      outcome: DELIVERY_OUTCOMES.UNCONFIRMED,
      status: 'unconfirmed',
      accepted: false,
      hasReceipt: Boolean(deliveryId),
      deliveryId,
      detail: formatUnconfirmedDetail(rawDetail),
    };
  }

  const hasKnownStatus = Object.hasOwn(DELIVERY_DETAILS, explicitStatus);
  const status = hasKnownStatus ? explicitStatus : 'sent';
  const hasReceipt = Boolean(deliveryId && hasKnownStatus);
  const accepted = status !== 'failed';
  const detail = rawDetail || (hasKnownStatus ? DELIVERY_DETAILS[status] : stdout || stderr || 'sent');

  return {
    outcome: status === 'failed' ? DELIVERY_OUTCOMES.FAILED : DELIVERY_OUTCOMES.ACCEPTED,
    status,
    accepted,
    hasReceipt,
    deliveryId,
    detail,
  };
}

/**
 * Classify an error thrown by a host adapter into `unconfirmed` (ambiguous, never retry/fallback)
 * or `rejected` (pre-delivery failure; eligible for model fallback / retry as declared).
 */
export function classifyDeliveryError(err, errText = '') {
  const cleanText = String(errText || err?.stderr || err?.message || err || '').trim();
  const errStatus = typeof err?.status === 'string' ? err.status.trim().toLowerCase() : '';
  const errOutcome =
    typeof err?.deliveryOutcome === 'string'
      ? err.deliveryOutcome.trim().toLowerCase()
      : typeof err?.classification === 'string'
        ? err.classification.trim().toLowerCase()
        : '';

  if (
    err?.ambiguous === true ||
    err?.unconfirmed === true ||
    errStatus === 'unconfirmed' ||
    errStatus === 'ambiguous' ||
    errOutcome === 'unconfirmed' ||
    errOutcome === 'ambiguous'
  ) {
    return {
      outcome: DELIVERY_OUTCOMES.UNCONFIRMED,
      status: 'unconfirmed',
      ambiguous: true,
      rejected: false,
      allowModelFallback: false,
      retryable: false,
    };
  }

  let allowModelFallback;
  if (typeof err?.allowModelFallback === 'boolean') {
    allowModelFallback = err.allowModelFallback;
  } else if (err?.offline === true || errOutcome === 'offline') {
    allowModelFallback = false;
  } else if (errOutcome === 'model_rejected' || errOutcome === 'quota_rejected') {
    allowModelFallback = true;
  } else {
    allowModelFallback = isQuotaOrCapacityError(cleanText);
  }

  return {
    outcome: DELIVERY_OUTCOMES.REJECTED,
    status: 'failed',
    ambiguous: false,
    rejected: err?.rejected !== false,
    allowModelFallback,
    retryable: err?.retryable !== false,
  };
}

const watching = new Set();
export const RECEIPT_TIMEOUT_MS = 10 * 60_000;
export const FOREIGN_RECEIPT_TIMEOUT_MS = 45 * 60_000;

function normalizePositiveTimeoutMs(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

export function trackHostDelivery(db, receipt) {
  if (!receipt?.completion) return;
  const { deliveryId, completion } = receipt;
  watching.add(deliveryId);
  Promise.resolve(completion)
    .catch(() => 'unconfirmed')
    .then((status) => db.settleDelivery(deliveryId, status, DELIVERY_DETAILS[status]))
    .catch(() => {}) // Another process can reconcile if this DB has closed.
    .finally(() => watching.delete(deliveryId));
}

function isCenterOwnedDelivery(item, centerNodeId, adapterId) {
  const deliveryId = String(item?.deliveryId || '').trim();
  if (deliveryId.startsWith('pane-')) return false;
  const ownerNodeId = String(item?.claimedNodeId || item?.targetNodeId || '').trim();
  const isLocalNode = !ownerNodeId || (Boolean(centerNodeId) && ownerNodeId === centerNodeId);
  const ownerHostId = String(item?.claimedHostId || item?.targetHostId || '').trim();
  const isLocalHost = !ownerHostId || !adapterId || ownerHostId === adapterId;
  return isLocalNode && isLocalHost;
}

// Run on the existing sidecar tick. No per-message timers or per-thread processes.
export async function refreshHostDeliveries(db, adapter, nowMs = Date.now(), opts = {}) {
  if (typeof db?.reconcileRevokedPeerDispatches === 'function') {
    db.reconcileRevokedPeerDispatches({ nowMs });
  } else if (db?.conn && typeof db.conn.prepare === 'function') {
    reconcileRevokedPeerDispatches(db.conn, { nowMs });
  }

  const pending = db.listPendingDeliveries().filter((row) => !watching.has(row.deliveryId));
  if (!pending.length) return;

  const localTimeoutMs = normalizePositiveTimeoutMs(opts?.receiptTimeoutMs, RECEIPT_TIMEOUT_MS);
  const foreignTimeoutMs = normalizePositiveTimeoutMs(
    opts?.foreignReceiptTimeoutMs,
    FOREIGN_RECEIPT_TIMEOUT_MS
  );
  const isApiProbe =
    adapter?.capabilities?.receiptProbe === 'api' && typeof adapter?.checkDeliveries === 'function';
  const centerNodeId = String(opts?.centerNodeId || db?.getClusterState?.()?.centerNodeId || '').trim();
  const adapterId = String(adapter?.id || '').trim();
  const localIds = new Set(
    pending
      .filter((item) => isCenterOwnedDelivery(item, centerNodeId, adapterId))
      .map((item) => item.deliveryId)
  );
  const localPending = isApiProbe
    ? pending.filter((item) => localIds.has(item.deliveryId))
    : [];
  const results = localPending.length
    ? await adapter.checkDeliveries(localPending).catch(() => new Map())
    : new Map();

  for (const item of pending) {
    const isLocal = localIds.has(item.deliveryId);
    const observed = isApiProbe && isLocal ? results.get(item.deliveryId) : undefined;
    const effectiveTimeoutMs = isLocal ? localTimeoutMs : foreignTimeoutMs;
    const status = observed && observed !== item.status
      ? observed
      : nowMs - item.updatedAt >= effectiveTimeoutMs ? 'unconfirmed' : null;
    if (status) db.settleDelivery(item.deliveryId, status, DELIVERY_DETAILS[status], nowMs);
  }
}
