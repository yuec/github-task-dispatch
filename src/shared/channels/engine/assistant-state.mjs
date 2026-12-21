export const SLACK_ACTIVE_ASSISTANT_THREADS_KV = 'slack_active_assistant_threads';

/**
 * Best-effort acknowledgment emoji reaction for newly queued human messages.
 */
export async function tryAddAckReaction({
  provider,
  secret,
  account,
  subscription,
  channelId,
  messageIds = [],
  fetchFn,
  sleepFn,
}) {
  if (subscription?.humanChannel?.ackReaction === false) return [];
  if (typeof provider?.addReaction !== 'function' || !secret) return [];
  const scopes = Array.isArray(account?.scopes) ? account.scopes : [];
  if (!scopes.includes('reactions:write')) return [];

  const reactedIds = [];
  for (const mid of messageIds) {
    if (!mid) continue;
    try {
      await provider.addReaction(secret, {
        channelId,
        messageId: mid,
        reaction: 'eyes',
        fetchFn,
        sleepFn,
      });
      reactedIds.push(mid);
    } catch {
      // best-effort ack reaction must never fail delivery
    }
  }
  return reactedIds;
}

/**
 * Build the KV tracking key for an active Slack assistant thread.
 */
export function makeAssistantThreadKey({ subscriptionId, providerId, channelId, threadId }) {
  return `${String(subscriptionId || '').trim()}::${String(providerId || '').trim()}::${String(channelId || '').trim()}::${String(threadId || '').trim()}`;
}

/**
 * Record an active assistant thread key in KV storage (bounded to the 200 most recent entries).
 */
export function markAssistantThreadActive(db, threadKey, nowMs = Date.now()) {
  if (!threadKey || typeof db?.getKv !== 'function' || typeof db?.setKv !== 'function') return;
  try {
    const raw = db.getKv(SLACK_ACTIVE_ASSISTANT_THREADS_KV, {});
    const map = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
    map[threadKey] = Number(nowMs) || Date.now();
    const entries = Object.entries(map)
      .sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0))
      .slice(0, 200);
    db.setKv(SLACK_ACTIVE_ASSISTANT_THREADS_KV, Object.fromEntries(entries), nowMs);
  } catch {
    // non-fatal KV tracking
  }
}

function consumeAssistantThreadActive(db, threadKey, nowMs = Date.now()) {
  if (!threadKey || typeof db?.getKv !== 'function' || typeof db?.setKv !== 'function') {
    return false;
  }
  try {
    const raw = db.getKv(SLACK_ACTIVE_ASSISTANT_THREADS_KV, {});
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    if (!Object.prototype.hasOwnProperty.call(raw, threadKey)) return false;
    const next = { ...raw };
    delete next[threadKey];
    db.setKv(SLACK_ACTIVE_ASSISTANT_THREADS_KV, next, nowMs);
    return true;
  } catch {
    return false;
  }
}

function canAttemptAssistantWrite(account) {
  const scopes = Array.isArray(account?.scopes) ? account.scopes : [];
  return scopes.length === 0 || scopes.includes('assistant:write');
}

/**
 * Best-effort update of the provider's assistant thread status indicator.
 */
export async function trySetAssistantStatus({
  provider,
  secret,
  account,
  channelId,
  threadId = '',
  status = '',
  title = '',
  loadingMessages = [],
  fetchFn,
  sleepFn,
}) {
  if (
    typeof provider?.setAssistantStatus !== 'function' ||
    !secret ||
    !channelId ||
    !threadId ||
    !canAttemptAssistantWrite(account)
  ) {
    return { ok: false, skipped: true };
  }
  try {
    return await provider.setAssistantStatus(secret, {
      channelId,
      threadId,
      status,
      title,
      loadingMessages,
      fetchFn,
      sleepFn,
    });
  } catch {
    return { ok: false, skipped: true };
  }
}

/**
 * Clear the shared assistant activity marker and the provider-side status.
 * Keep the marker when the provider call fails so a later assistant reply can
 * retry the cleanup instead of leaving the thread permanently processing.
 */
export async function clearAssistantThreadStatus({
  db,
  threadKey,
  provider,
  secret,
  account,
  channelId,
  threadId,
  fetchFn,
  sleepFn,
  nowMs = Date.now(),
  force = false,
} = {}) {
  const active = consumeAssistantThreadActive(db, threadKey, nowMs);
  if (!active && !force) return { active: false, cleared: false };
  const result = await trySetAssistantStatus({
    provider,
    secret,
    account,
    channelId,
    threadId,
    status: '',
    fetchFn,
    sleepFn,
  });
  if (!result?.ok && active) {
    markAssistantThreadActive(db, threadKey, nowMs);
  }
  return { active, cleared: Boolean(result?.ok), result };
}

/**
 * Best-effort reaction state transition (remove old reaction, add new reaction) on target messages.
 */
export async function trySetReactionState({
  provider,
  secret,
  account,
  subscription,
  channelId,
  messageIds = [],
  addReaction = '',
  removeReaction = '',
  fetchFn,
  sleepFn,
}) {
  if (subscription?.humanChannel?.ackReaction === false) return [];
  if (!secret || !channelId || !Array.isArray(messageIds) || messageIds.length === 0) return [];
  const scopes = Array.isArray(account?.scopes) ? account.scopes : [];
  if (!scopes.includes('reactions:write')) return [];

  const updated = [];
  for (const mid of messageIds) {
    if (!mid) continue;
    if (removeReaction && typeof provider?.removeReaction === 'function') {
      try {
        await provider.removeReaction(secret, {
          channelId,
          messageId: mid,
          reaction: removeReaction,
          fetchFn,
          sleepFn,
        });
      } catch {
        // best-effort reaction removal must never fail delivery
      }
    }
    if (addReaction && typeof provider?.addReaction === 'function') {
      try {
        await provider.addReaction(secret, {
          channelId,
          messageId: mid,
          reaction: addReaction,
          fetchFn,
          sleepFn,
        });
        updated.push(mid);
      } catch {
        // best-effort reaction add must never fail delivery
      }
    }
  }
  return updated;
}

/**
 * Find the most recent human message ID in a thread for reaction updates.
 */
export function resolveThreadHumanTargetMessageIds(db, { subscriptionId, providerId, channelId, threadId }) {
  if (typeof db?.listChannelMessages !== 'function' || !subscriptionId || !channelId || !threadId) {
    return [];
  }
  const msgs = db.listChannelMessages({
    subscriptionId,
    provider: providerId,
    channelId,
    threadId,
    limit: 30,
  });
  const humanMsgs = msgs.filter((m) => !m.is_bot && m.direction !== 'outbound' && m.message_id);
  if (humanMsgs.length === 0) return [];
  return [String(humanMsgs[humanMsgs.length - 1].message_id)];
}
