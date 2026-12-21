// Optional receipt contract for hosts which acknowledge before work finishes.
// A host owns its transport and correlation IDs. The dispatcher owns persistence.
export const DELIVERY_DETAILS = Object.freeze({
  queued: '已进入目标对话队列',
  started: '目标对话正在处理',
  sent: '目标对话已完成本次处理',
  failed: '目标对话处理失败，请查看原对话',
  unconfirmed: '无法确认处理结果，请检查原对话。为避免重复投递，已暂停重发。',
});

const watching = new Set();
const RECEIPT_TIMEOUT_MS = 10 * 60_000;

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

// Run on the existing sidecar tick. No per-message timers or per-thread processes.
export async function refreshHostDeliveries(db, adapter, nowMs = Date.now()) {
  if (typeof adapter.checkDeliveries !== 'function') return;
  const pending = db.listPendingDeliveries().filter((row) => !watching.has(row.deliveryId));
  if (!pending.length) return;
  const results = await adapter.checkDeliveries(pending).catch(() => new Map());
  for (const item of pending) {
    const observed = results.get(item.deliveryId);
    const status = observed && observed !== item.status
      ? observed
      : nowMs - item.updatedAt >= RECEIPT_TIMEOUT_MS ? 'unconfirmed' : null;
    if (status) db.settleDelivery(item.deliveryId, status, DELIVERY_DETAILS[status], nowMs);
  }
}
